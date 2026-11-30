# API Reference

Public surface = whatever `src/index.ts` re-exports, reachable only through the
top-level entry (`exports["."]` → `dist/index.js`, `dist/index.d.ts`, mirrored
by `main`/`types`). Deep `dist/` paths are not part of the contract. Everything
below ships in the current build; treat signatures as unstable until 1.0 (see
[RELEASES.md](./RELEASES.md)).

- [Configuration](#configuration)
- [Errors](#errors)
- [Tool system](#tool-system)
- [Gateway transport](#gateway-transport)
- [LLM client](#llm-client)
- [Agent loop](#agent-loop)
- [Run tracing & observability](#run-tracing--observability)
- [Echo Ops agent](#echo-ops-agent)
- [Gmail tools](#gmail-tools)
- [Gmail Assistant agent](#gmail-assistant-agent)
- [Web studio & control plane](#web-studio--control-plane)
- [Evaluation & benchmarking](#evaluation--benchmarking)

Minimal end-to-end example (a fake LLM in place of the gateway):

```ts
import { ToolRegistry, ToolExecutor, runAgent } from "agent-forge";

const llm: FakeLlm /* implements LlmLike */ = /* injectable fake or LlmClient */ 
const registry = new ToolRegistry();
registry.register({
  name: "greet",
  description: "Greet someone by name",
  schema: z.object({ name: z.string() }),
  handler: async ({ name }) => `hello ${name}`,
});

const result = await runAgent("greet someone", {
  llm,
  registry,
  executor: new ToolExecutor(registry, 10_000),
  systemPrompt: "You are a greeter.",
  model: "openai/gpt-oss-20b",
});
// → { ok: true, content: "hello sam", steps: 2, usage: { … } }
```

## Configuration

### `loadConfig(env?: EnvLike): AppConfig`

Validates + defaults an env-like record (`process.env` by default). Throws
`ConfigError` aggregating every invalid field at once. Normalizes `GATEWAY_URL`
trailing slashes. Full variable table: [CONFIGURATION.md](./CONFIGURATION.md).

```ts
export type EnvLike = Record<string, string | undefined>;
export type AppConfig = z.infer<typeof EnvSchema>;
export class ConfigError extends Error {
  constructor(public readonly issues: string[]);
}
```

## Errors

### `GatewayError`

```ts
export type GatewayErrorKind =
  | "auth"        // 401/403 — fatal, fail fast
  | "budget"      // 402     — fatal, stop the run
  | "validation"  // 400/422 — fatal, surface detail
  | "quota"       // 429     — backoff + retry (honor Retry-After)
  | "unavailable" // 503     — backoff, then abort
  | "transient"   // 5xx/timeout — limited retries with jitter
  | "network"     // connection failure (status 0)
  | "unknown";

export class GatewayError extends Error {
  readonly status: number;          // 0 = network/no HTTP status
  readonly kind: GatewayErrorKind;  // inferred from status unless provided
  readonly retryAfterMs?: number;   // parsed from Retry-After
  readonly detail?: unknown;        // response body excerpt, cache_info, etc.
  get fatal(): boolean;             // auth | budget | validation
}
```

### `parseRetryAfterMs(header: string | null): number | undefined`

Parses `Retry-After` (integer seconds **or** HTTP-date) into milliseconds;
`undefined` when absent/unparseable. Clamped ≥ 0.

### `classifyStatus(status: number): GatewayErrorKind`

Status → kind mapping used by `GatewayError` when no explicit kind is given.

## Tool system

### `ToolDef<A>`

```ts
export interface ToolDef<A = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<A>;    // authoritative for argument validation
  parameters?: JSONSchema; // OpenAI function "parameters"; derived from schema when omitted
  handler: (args: A, ctx: ToolContext) => Promise<unknown>;
  timeoutMs?: number;      // per-tool override of the executor default (TOOL_TIMEOUT_MS)
  mutating?: boolean;      // reserved for v2 approval gate (M5)
  // transport-agnostic; designed to be wrappable as MCP later
}
```

### `ToolContext`

```ts
export interface ToolContext {
  signal?: AbortSignal;  // aborted when the run is cancelled or budgets exhausted
  runId: string;         // run-scoped identifier shared by that run's tool calls
  mutationBudget?: number; // optional limit on mutating tool calls
  approvalHandler?: ToolApprovalHandler; // optional approval callback before mutating calls
}

export interface ToolApprovalRequest {
  toolName: string;
  arguments: unknown;
  callId: string;
  runId: string;
  mutationsExecutedSoFar: number;
  mutationBudget?: number;
}

export type ToolApprovalHandler = (
  request: ToolApprovalRequest,
) => Promise<boolean> | boolean;
```

`runId` is deliberately *run*-scoped (one run makes many LLM calls, each with
its own `requestId` on `RunEvent.llm_call`) — ADR 0002.

### `ToolRegistry`

```ts
class ToolRegistry {
  register(tool: ToolDef): void;
  get(name: string): ToolDef | undefined;
  toOpenAI(): OpenAIToolDef[];  // [{type:"function", function:{name, description, parameters}}]
}
```

The OpenAI `parameters` object is derived from the tool's zod `schema` unless
`parameters` is set explicitly (only when the model-facing surface must differ).

### `ToolExecutor` + outcomes

```ts
type ToolErrorCode = "unknown_tool" | "invalid_json" | "invalid_arguments"
                   | "timeout" | "aborted" | "tool_error"
                   | "approval_rejected" | "mutation_budget_exceeded";

export interface ToolOutcome {
  toolCallId: string;
  name: string;
  ok: boolean;
  result?: unknown;
  error?: { code: ToolErrorCode; message: string };
  durationMs: number;
}

export interface ToolExecutorOptions {
  defaultTimeoutMs?: number;      // default 10_000
  mutationBudget?: number;        // maximum mutating tool calls allowed across runs
  approvalHandler?: ToolApprovalHandler;
  onApprovalDecision?: (request: ToolApprovalRequest, approved: boolean, reason?: string) => void;
}

class ToolExecutor {
  constructor(registry: ToolRegistry, defaultTimeoutOrOptions?: number | ToolExecutorOptions);
  run(call: ToolCall, ctx: ToolContext): Promise<ToolOutcome>; // NEVER throws
  toToolMessage(outcome: ToolOutcome): Message; // {role:"tool", tool_call_id, content: json({ok,result|error})}
  getMutationsExecuted(): number;
  resetMutationsExecuted(): void;
}
```

`run()` never throws (ADR 0003): unknown tool, unparseable JSON, failing zod
validation, timeout (`ToolTimeoutError`), abort, and handler crashes all become
structured outcomes with distinct codes, then tool-message content of the shape
`{ok:true,result}` / `{ok:false,error}` so the model can self-correct.

Each call's handler receives its own `ctx.signal`, linked to the run's signal
and aborted when the per-tool deadline expires — so a handler that forwards it
(`GatewayClient`, `GmailClient`, `fetch`) cancels its in-flight work instead of
leaving it orphaned. Cancellation is cooperative: a handler that ignores
`ctx.signal` keeps running after the `timeout` outcome is reported.

## Gateway transport

### `GatewayClient`

```ts
export interface GatewayClientOptions {
  baseUrl: string;
  apiKey: string;           // sent as X-API-Key on every request
  fetchImpl?: typeof fetch; // injectable for tests
  timeoutMs?: number;       // default 30_000
}

class GatewayClient {
  request<T>(path, init, signal?): Promise<T>;          // throws GatewayError on !ok
  requestDetailed<T>(path, init, signal?): Promise<{data: T; headers: Headers}>;
  get<T>(path, signal?): Promise<T>;
  health(signal?): Promise<GatewayHealth>;
}
```

Notes:

- `X-API-Key` is always merged in; caller-provided headers win on conflict.
- Gateway timeouts surface as `GatewayError` with `kind: "network"`,
  `status: 0` — see [docs/troubleshooting.md](./docs/troubleshooting.md).
- Non-OK responses throw `GatewayError` carrying `detail` (first 2 000 chars of
  the body), `retryAfterMs` when `Retry-After` is present. `204` → `undefined`.

### `GatewayHealth` / `ServiceCheck`

```ts
export interface ServiceCheck { ok: boolean; status: number; detail?: string }
export interface GatewayHealth {
  ready: ServiceCheck; worker: ServiceCheck; celery: ServiceCheck;
  degraded: string[];  // subsystem names not reporting ok — the "which dependency" answer
}
```

`health()` fans out over `GET /api/v1/health/{ready,worker,celery}` with
`Promise.all` and never throws (per-check `NetworkError → ok:false, status:0`).

## LLM client

### `LlmClient`

```ts
export interface LlmClientOptions {
  baseUrl: string;
  apiKey: string;
  extraBody?: Record<string, unknown>; // gateway niceties (e.g. service_name) merged under params
  fetchImpl?: typeof fetch;
  timeoutMs?: number;                  // default 120_000 — tool turns chain provider calls
}

export type ToolChoice = "auto" | "required" | "none";

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: OpenAIToolDef[];
  toolChoice?: ToolChoice;   // default "auto"
  temperature?: number;
  maxTokens?: number;
  sessionId?: string;        // binds a cache scope
}

export interface ChatResponse {
  message: Message;          // content and/or tool_calls, preserved as sent
  finishReason: string | null;
  usage: TokenUsage;         // {prompt_tokens, completion_tokens, total_tokens}
  model: string;             // EFFECTIVE model — a fallback may have switched it
  requestedModel: string;
  cacheInfo?: unknown;       // Echo Gate cache introspection, verbatim when present
  xCache: string | null;     // X-Cache response header
  requestId: string;         // af-<uuid>; sent as X-Request-ID, echoed in gateway logs
  latencyMs: number;
}

export interface LlmLike { chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse>; }

class LlmClient implements LlmLike { constructor(opts: LlmClientOptions); chat(req, signal?): Promise<ChatResponse>; }
```

Contract highlights: no streaming (gateway always returns one JSON object);
`tool_calls` preserved verbatim; gateway-only wire fields (e.g.
`reasoning_content`) are dropped from the transcript; missing `choices[0]`
throws a `GatewayError` with `kind: "unknown"`.

## Agent loop

### `runAgent(userMessage, options): Promise<AgentResult>`

```ts
export type TerminationReason =
  | "completed"
  | "max_steps_exceeded"
  | "token_budget_exceeded"
  | "mutation_budget_exceeded"
  | "approval_rejected"
  | "aborted"
  | "error";

export interface AgentLoopOptions {
  llm: LlmLike;
  registry: ToolRegistry;
  executor: ToolExecutor;
  systemPrompt: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  maxSteps?: number;                     // default 8
  budgetTokens?: number;                 // default 50_000
  mutationBudget?: number;               // optional limit on mutating tool calls
  approvalHandler?: ToolApprovalHandler; // optional approval callback before mutating calls
  failFastOnMutationViolation?: boolean; // when true, halts loop immediately on violation
  sessionId?: string;
  signal?: AbortSignal;                  // cancels between steps and during calls
  onEvent?: (event: RunEvent) => void;
  runId?: string;                        // default run-<Date.now()>
}

export interface AgentResult {
  ok: boolean;
  content: string | null;
  steps: number;
  usage: TokenUsage;
  terminationReason?: TerminationReason;
  error?: string;
}
```

Event stream (useful for tracing/audit — richer capture lands in M3, including
JSONL persistence):

```ts
export type RunEvent =
  | { type: "run_started"; runId: string; agent: string; startedAt: string }
  | { type: "llm_call"; step: number; model: string; latencyMs: number;
      usage: TokenUsage; cacheInfo?: unknown; requestId: string }
  | { type: "tool_call"; step: number; name: string; ok: boolean;
      durationMs: number; error?: string }
  | { type: "approval_requested"; runId: string; step: number;
      toolName: string; callId: string; arguments: unknown }
  | { type: "approval_decision"; runId: string; step: number;
      toolName: string; callId: string; approved: boolean; reason?: string }
  | { type: "run_finished"; runId: string; ok: boolean; steps: number;
      usage: TokenUsage; terminationReason?: TerminationReason; error?: string };
```
```

Helpers: `emptyUsage()`, `addUsage(a, b)` for cumulative token accounting.

## Run tracing & observability

Milestone 3 (M3) adds structured run records, JSONL persistence for eval replay, token-to-cost modeling, trace correlation (`runId` ↔ `requestId` ↔ `exact_hash`), and a CLI inspection tool.

### `RunRecord` & Tracing Types

```ts
export interface CacheInfoSummary {
  source?: "exact" | "sem" | "llm" | string;
  cacheHit?: boolean;
  score?: number;
  exactHash?: string;
  intent?: string;
  latencyBreakdown?: Record<string, number>;
  raw?: unknown;
}

export interface LlmCallRecord {
  step: number;
  model: string;
  latencyMs: number;
  usage: TokenUsage;
  requestId: string;
  cacheInfo?: CacheInfoSummary;
  exactHash?: string;
  estimatedCostUsd?: number;
}

export interface ToolCallRecord {
  step: number;
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export interface RunRecord {
  runId: string;
  agent: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  steps: number;
  usage: TokenUsage;
  estimatedCostUsd: number;
  error?: string;
  llmCalls: LlmCallRecord[];
  toolCalls: ToolCallRecord[];
  events: RunEvent[];
}

export interface RunTracerFilter {
  agent?: string;
  status?: "ok" | "failed";
  limit?: number;
  offset?: number;
  minDurationMs?: number;
}

export interface RunTracerStats {
  totalRuns: number;
  successfulRuns: number;
  failedRuns: number;
  totalTokens: number;
  totalCostUsd: number;
  averageLatencyMs: number;
  runsByAgent: Record<string, number>;
}
```

### `RunTracer`

```ts
export interface RunTracerOptions {
  filePath?: string | null;           // default "data/runs.jsonl", null disables file write
  maxInMemoryRecords?: number;        // default 500
  modelRates?: Record<string, ModelPricingRate>;
}

export class RunTracer {
  constructor(opts?: RunTracerOptions);
  createSink(fallbackRunId?: string): (event: RunEvent) => void;
  handleEvent(event: RunEvent, fallbackRunId?: string): void;
  recordRun(record: RunRecord): Promise<void>;
  listRuns(filter?: RunTracerFilter): Promise<RunRecord[]>;
  getRun(runId: string): Promise<RunRecord | null>;
  findRunByRequestId(requestId: string): Promise<RunRecord | null>;
  findRunByExactHash(hash: string): Promise<RunRecord | null>;
  getStats(timeRangeMs?: number): Promise<RunTracerStats>;
  loadFromFile(customPath?: string): Promise<number>;
  clearInMemory(): void;
}
```

### `AgentEvent` & `EventPublisher`

Structured event stream for runs — the envelope that replaces ad hoc log
strings. Every event is deterministic and dedupe-safe; sinks are best effort
(never fatal to the run).

```ts
export type AgentEventLevel = "debug" | "info" | "warn" | "error";
export type AgentEventSource = "core" | "gmail" | "studio";

export interface AgentEvent {
  eventId: string;        // `${runId}:${seq}` — deterministic dedupe key
  runId: string;
  parentRunId?: string;   // correlation id of the enclosing run
  seq: number;            // monotonic per publisher (one run)
  ts: string;             // ISO timestamp
  level: AgentEventLevel;
  source: AgentEventSource;
  type: string;           // namespaced: "run.started", "llm.call", "batch.completed", ...
  agent?: string;
  tenantId?: string;
  data: Record<string, unknown>;
}

export type AgentEventSink = (event: AgentEvent) => void;

export interface EventPublisherOptions {
  runId: string;              // required, non-empty
  parentRunId?: string;
  source?: AgentEventSource;  // default "core"
  agent?: string;
  tenantId?: string;
  sinks?: AgentEventSink[];
}

export class EventPublisher {
  constructor(opts: EventPublisherOptions);
  emit(type: string, level: AgentEventLevel, data?: Record<string, unknown>): AgentEvent;
  debug(type: string, data?: Record<string, unknown>): AgentEvent;
  info(type: string, data?: Record<string, unknown>): AgentEvent;
  warn(type: string, data?: Record<string, unknown>): AgentEvent;
  error(type: string, data?: Record<string, unknown>): AgentEvent;
  /** Bridges a core RunEvent (e.g. from runAgent) into the envelope stream. */
  forwardRunEvent(event: RunEvent): AgentEvent;
  /**
   * Emits a "run.heartbeat" event every intervalMs while the run is in
   * flight (auto-stops at "run.finished"; never keeps the process alive).
   * `stopHeartbeat()` cancels manually; `intervalMs <= 0` disables.
   */
  startHeartbeat(intervalMs: number, getData?: () => Record<string, unknown>): void;
  stopHeartbeat(): void;
}

export function describeRunEvent(event: RunEvent): { type: string; level: AgentEventLevel; data: Record<string, unknown> };
export function stderrNdjsonSink(): AgentEventSink;  // one NDJSON line per event on stderr
export function bufferSink(): { sink: AgentEventSink; events: AgentEvent[] };  // in-memory (tests)
```

Mapping of core `RunEvent`s to envelope types: `run_started → run.started`,
`llm_call → llm.call`, `tool_call → tool.call` (`warn` on failure),
`run_finished → run.finished` (`error` on failure). The event's own `runId`
is preserved so nested child runs keep their correlation id. Cache info on
`llm.call` events is sanitized to safe scalar fields (hit/source/score/hash/
latency) — prompt-bearing fields (`intent`, `query`, `raw`, ...) are dropped
so email content never enters the event stream.

### Cost & Correlation Helpers

```ts
export interface ModelPricingRate {
  promptPerMillion: number;
  completionPerMillion: number;
}

export const DEFAULT_MODEL_RATES: Record<string, ModelPricingRate>;
export function calculateModelCost(model: string, usage: TokenUsage, customRates?: Record<string, ModelPricingRate>): number;
export function parseCacheInfo(raw: unknown): CacheInfoSummary | undefined;
export function extractRunCorrelation(record: RunRecord): RunCorrelation;
export function lookupGatewayTraceByHash(gatewayClient: GatewayClient, exactHash: string, signal?: AbortSignal): Promise<unknown>;
```

### CLI Inspection Tool

```bash
# View recent runs table:
npm run inspect:runs

# Inspect step-by-step tool timeline for a specific run:
npm run inspect:runs -- --run=run-1731320000000

# View aggregate performance & cost metrics:
npm run inspect:runs -- --stats

# Filter by agent or slow runs:
npm run inspect:runs -- --agent=gmail-assistant --slowest
```

## Echo Ops agent

```ts
export interface CreateEchoOpsOptions {
  config: AppConfig;
  fetchImpl?: typeof fetch;
}

export interface EchoOpsAgent {
  systemPrompt: string;         // ECHO_OPS_SYSTEM_PROMPT
  registry: ToolRegistry;       // gateway_health today; full read-only set in M2
  run(message: string, opts?: { signal?: AbortSignal; onEvent?: (e: RunEvent) => void }):
    Promise<AgentResult>;
}

export function createEchoOpsAgent(opts: CreateEchoOpsOptions): EchoOpsAgent;
export const ECHO_OPS_SYSTEM_PROMPT: string;
```

`createEchoOpsAgent` is the wiring example to copy for new agents: config →
`GatewayClient` (+ `LlmClient` with `service_name` as `extraBody`) → registry
→ executor → `runAgent`. A second agent needs only a prompt + tool list
(SPEC §16.6).

## Gmail tools

Tools for searching, reading, and organizing emails from Google Gmail (Phase 4 of `GMAIL_ASSISTANT_AGENT_ROADMAP.md`).

### `GmailClient`

```ts
export interface GmailClientOptions {
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class GmailClient {
  constructor(opts: GmailClientOptions);
  searchThreads(opts: { query: string; maxResults?: number }, signal?: AbortSignal): Promise<GmailThreadSummary[]>;
  listMessages(opts?: GmailListMessagesOptions, signal?: AbortSignal): Promise<GmailListMessagesResponse>;
  getMessage(id: string, opts?: { format?: "full" | "metadata" | "minimal" }, signal?: AbortSignal): Promise<GmailMessageDetail>;
  listLabels(signal?: AbortSignal): Promise<GmailLabel[]>;
  createLabel(opts: GmailCreateLabelOptions, signal?: AbortSignal): Promise<GmailLabel>;
  modifyMessage(id: string, opts: GmailModifyMessageOptions, signal?: AbortSignal): Promise<GmailModifyMessageResponse>;
  getEffectiveToken(signal?: AbortSignal): Promise<string>;
}
```

### `createGmailSearchTool(client: GmailClient): ToolDef<GmailSearchArgs>`

Creates the `gmail_search_threads` read-only tool (`query`, `maxResults`). Uses RFC 3501 query syntax (`is:unread`, `from:...`, `subject:...`).

### `createListEmailsTool(client: GmailClient): ToolDef<ListEmailsArgs>`
*(alias: `createGmailListEmailsTool`)*

Creates the `list_emails` tool. Queries the Gmail messages endpoint with optional filters (`query`, `maxResults`, `pageToken`, `labelIds`, `includeSpamTrash`). Returns message and thread IDs.

### `createGetEmailTool(client: GmailClient): ToolDef<GetEmailArgs>`
*(alias: `createGmailGetEmailTool`)*

Creates the `get_email` tool. Retrieves full email details by `id`, decoding base64url message bodies and parsing headers (`subject`, `from`, `to`, `date`).

### `createListLabelsTool(client: GmailClient): ToolDef<ListLabelsArgs>`
*(alias: `createGmailListLabelsTool`)*

Creates the `list_labels` tool. Lists all mailbox labels, optionally filtered by `type` (`"all"`, `"system"`, `"user"`).

### `createCreateLabelTool(client: GmailClient): ToolDef<CreateLabelArgs>`
*(alias: `createGmailCreateLabelTool`)*

Creates the `create_label` mutating tool (`mutating: true`). Adds a new user-defined label with configurable list and message visibility.

### `createApplyLabelTool(client: GmailClient): ToolDef<ApplyLabelArgs>`
*(alias: `createGmailApplyLabelTool`)*

Creates the `apply_label` mutating tool (`mutating: true`). Modifies message labels by specifying `addLabelIds` and/or `removeLabelIds`.

### `createMarkEmailReadTool(client: GmailClient): ToolDef<MarkEmailReadArgs>`
*(alias: `createGmailMarkEmailReadTool`)*

Creates the `mark_email_read` mutating tool (`mutating: true`). Marks an email message as read by removing the `UNREAD` system label.

### `createMarkEmailUnreadTool(client: GmailClient): ToolDef<MarkEmailUnreadArgs>`
*(alias: `createGmailMarkEmailUnreadTool`)*

Creates the `mark_email_unread` mutating tool (`mutating: true`). Marks an email message as unread by adding the `UNREAD` system label.

## Gmail Assistant agent

An executive inbox organizer agent (Phase 1 & Phase 3 per `GMAIL_ASSISTANT_AGENT_ROADMAP.md`).

```ts
export interface CreateGmailAssistantOptions {
  config: AppConfig;
  gmailClient?: GmailClient;
  gmailAccessToken?: string;
  gmailClientId?: string;
  gmailClientSecret?: string;
  gmailRefreshToken?: string;
  fetchImpl?: typeof fetch;
}

export interface GmailClassificationResult {
  ok: boolean;
  classifications: EmailClassification[];
  rawContent?: string | null;
  steps: number;
  usage: TokenUsage;
  error?: string;
}

export interface GmailAssistantAgent {
  systemPrompt: string;
  registry: ToolRegistry;
  run(
    message: string,
    opts?: { signal?: AbortSignal; onEvent?: (event: RunEvent) => void },
  ): Promise<AgentResult>;
  classify(
    threads: ThreadInputForClassification[],
    opts?: GmailRunOptions,
  ): Promise<GmailClassificationResult>;
  processBatch(
    batchOpts?: GmailBatchOptions,
    runOpts?: GmailWorkflowRunOptions,
  ): Promise<GmailBatchReport>;
  runStepwise(
    batchOpts?: GmailBatchOptions,
    runOpts?: GmailWorkflowRunOptions,
  ): AsyncGenerator<GmailStep, GmailBatchReport, void>;
  cleanupInbox(
    cleanupOpts?: InboxCleanupOptions,
    runOpts?: GmailRunOptions,
  ): Promise<CleanupRunReport>;
  rollbackEmail(
    tenantId: string,
    messageId: string,
    store?: TriageStore,
    runOpts?: RollbackOptions,
  ): Promise<RollbackItemResult>;
  rollbackRun(
    tenantId: string,
    runId: string,
    store?: TriageStore,
    runOpts?: RollbackOptions,
  ): Promise<RollbackRunResult>;
  createDaemon(options?: DaemonOptions): DaemonRunner;
}

/**
 * Shared run options for Gmail Assistant execution paths. Two event channels:
 * - `onEvent` — legacy core `RunEvent` stream from the agent loop (unchanged).
 * - `onAgentEvent` — machine-readable `AgentEvent` envelope stream (bridged
 *   core events plus domain lifecycle events).
 */
export interface GmailRunOptions {
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  onAgentEvent?: (event: AgentEvent) => void;
  runId?: string;       // correlation id for this run (generated when omitted)
  parentRunId?: string; // correlation id of the enclosing run
  tenantId?: string;    // tenant scope stamped onto emitted AgentEvents
}

export function createGmailAssistantAgent(opts: CreateGmailAssistantOptions): GmailAssistantAgent;
export const GMAIL_ASSISTANT_SYSTEM_PROMPT: string;
export function buildEmailClassificationPrompt(threads: ThreadInputForClassification[]): string;

// Phase 3 Classification Schema & Helpers
export type EmailCategory = "work" | "personal" | "finance" | "receipts" | "newsletters" | "notifications" | "social" | "other";
export type EmailImportance = "high" | "normal" | "low";
export type EmailUrgency = "urgent" | "soon" | "none";
export type SuggestedAction = "keep" | "label" | "archive_candidate" | "review";

export interface EmailClassification {
  threadId?: string;
  category: EmailCategory;
  importance: EmailImportance;
  urgency: EmailUrgency;
  actionRequired: boolean;
  suggestedAction: SuggestedAction;
  confidence: number;
  reason: string;
}

export type EmailClassificationBatch = EmailClassification[];

export const EmailClassificationSchema: z.ZodObject<...>;
export const EmailClassificationBatchSchema: z.ZodArray<...>;
export function parseEmailClassification(raw: unknown): EmailClassification;
export function parseEmailClassificationBatch(raw: unknown): EmailClassificationBatch;
export function extractEmailClassifications(text: string): EmailClassificationBatch;

// Phase 5 & 6 Policy, Label Management & Batch Workflow
export const DEFAULT_LABEL_TAXONOMY: {
  actionRequired: "AI/Action Required";
  important: "AI/Important";
  finance: "AI/Finance";
  receipts: "AI/Receipts";
  newsletters: "AI/Newsletters";
  notifications: "AI/Notifications";
  social: "AI/Social";
  review: "AI/Review";
};

export interface PolicyOptions {
  minConfidenceThreshold?: number;
  taxonomy?: Partial<typeof DEFAULT_LABEL_TAXONOMY>;
  currentLabels?: string[];
  allowMarkAsRead?: boolean;
}

export interface PolicyDecision {
  labelsToApply: string[];
  labelsToRemove: string[];
  keepInInbox: boolean;
  archiveCandidate: boolean;
  reason: string;
  reasons: string[];
}

export function evaluateInboxPolicy(
  classification: EmailClassification,
  options?: PolicyOptions,
  explicitCurrentLabels?: string[],
): PolicyDecision;

export class LabelManager {
  constructor(client: GmailClient, customTaxonomy?: Partial<typeof DEFAULT_LABEL_TAXONOMY>);
  loadLabels(signal?: AbortSignal, forceRefresh?: boolean): Promise<Map<string, string>>;
  getLabelId(name: string): string | undefined;
  getLabelName(id: string): string | undefined;
  ensureTaxonomy(signal?: AbortSignal): Promise<Map<string, string>>;
  resolveLabelIds(names: string[], autoCreate?: boolean, signal?: AbortSignal): Promise<string[]>;
}

export interface GmailBatchOptions {
  batchSize?: number;       // default 10 (max 50)
  query?: string;           // default "is:unread"
  labelIds?: string[];      // optional label filter
  pageToken?: string;
  dryRun?: boolean;         // default true
  policyOptions?: PolicyOptions;
}

export type GmailStep =
  | { phase: "fetch"; query?: string; labelIds?: string[]; totalFetched: number; messages: { id: string; threadId: string }[] }
  | { phase: "inspect"; index: number; total: number; email: GmailMessageDetail }
  | { phase: "llm_start"; threads: ThreadInputForClassification[] }
  | { phase: "llm_complete"; classifications: EmailClassification[]; usage: TokenUsage }
  | { phase: "policy"; messageId: string; classification: EmailClassification; decision: PolicyDecision }
  | { phase: "action"; messageId: string; dryRun: boolean; appliedLabelIds?: string[]; error?: string }
  | { phase: "complete"; report: GmailBatchReport };

export interface GmailWorkflowRunOptions {
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  onStep?: (step: GmailStep) => void;
}

export interface GmailBatchReport {
  ok: boolean;
  dryRun: boolean;
  query: string;
  totalFetched: number;
  totalProcessed: number;
  nextPageToken?: string;
  records: ProcessedEmailRecord[];
  summary: {
    byCategory: Record<string, number>;
    actionRequiredCount: number;
    importantCount: number;
    reviewCount: number;
    archiveCandidateCount: number;
  };
  durationMs: number;
  usage: TokenUsage;
  error?: string;
  rawContent?: string | null;
}

export function runClassificationWorkflowStepwise(
  gmailClient: GmailClient,
  classifier: (threads: ThreadInputForClassification[], runOpts?: { signal?: AbortSignal; onEvent?: (event: RunEvent) => void }) => Promise<GmailClassificationResult>,
  opts?: GmailBatchOptions,
  runOpts?: GmailWorkflowRunOptions,
): AsyncGenerator<GmailStep, GmailBatchReport, void>;

export function runClassificationWorkflow(
  gmailClient: GmailClient,
  classifier: (threads: ThreadInputForClassification[], runOpts?: { signal?: AbortSignal; onEvent?: (event: RunEvent) => void }) => Promise<GmailClassificationResult>,
  opts?: GmailBatchOptions,
  runOpts?: GmailWorkflowRunOptions,
): Promise<GmailBatchReport>;

// Phase 7 Triage Storage & Inbox Cleanup Runner
export interface TriageRecord {
  tenantId: string;
  messageId: string;
  threadId?: string;
  category: EmailCategory;
  importance: EmailImportance;
  urgency: EmailUrgency;
  actionRequired: boolean;
  suggestedAction: SuggestedAction;
  confidence: number;
  reason: string;
  keepInInbox: boolean;
  archiveCandidate: boolean;
  policyReasons: string[];
  appliedLabels: string[];
  dryRun: boolean;
  triagedAt: number;
}

export interface CheckpointRecord {
  tenantId: string;
  query: string;
  pageToken?: string;
  lastBatchAt: number;
  totalProcessed: number;
}

export interface TriageStats {
  tenantId: string;
  totalRecorded: number;
  byCategory: Record<string, number>;
  byStatus: Record<string, number>;
  actionRequiredCount: number;
  importantCount: number;
  urgentCount: number;
  retainedCount?: number;
  archivedCount?: number;
}

export interface TriageStore {
  init(): Promise<void> | void;
  close?(): Promise<void> | void;
  isProcessed(tenantId: string, messageId: string): Promise<boolean> | boolean;
  filterUnprocessed(tenantId: string, candidateIds: string[]): Promise<string[]> | string[];
  recordBatch(records: TriageRecord[]): Promise<void> | void;
  getRecord(tenantId: string, messageId: string): Promise<TriageRecord | undefined> | TriageRecord | undefined;
  listRecords?(tenantId: string, options?: ListRecordsOptions): Promise<TriageRecord[]> | TriageRecord[];
  countRecords?(tenantId: string, options?: ListRecordsOptions): Promise<number> | number;
  saveCheckpoint(checkpoint: CheckpointRecord): Promise<void> | void;
  getCheckpoint(tenantId: string, query: string): Promise<CheckpointRecord | undefined> | CheckpointRecord | undefined;
  clearCheckpoint?(tenantId: string, query: string): Promise<void> | void;
  getStats(tenantId: string): Promise<TriageStats> | TriageStats;
}

export class MemoryTriageStore implements TriageStore {
  init(): Promise<void>;
  close(): Promise<void>;
  hasMessage(tenantId: string, messageId: string): Promise<boolean>;
  filterUnprocessed(tenantId: string, candidateIds: string[]): Promise<string[]>;
  saveRecord(record: TriageRecord): Promise<void>;
  saveRecords(records: TriageRecord[]): Promise<void>;
  getRecord(tenantId: string, messageId: string): Promise<TriageRecord | null>;
  saveCheckpoint(checkpoint: CheckpointRecord): Promise<void>;
  getCheckpoint(tenantId: string, query: string): Promise<CheckpointRecord | null>;
  clearCheckpoint(tenantId: string, query: string): Promise<void>;
  getStats(tenantId: string): Promise<TriageStats>;
}

export class SqliteTriageStore implements TriageStore {
  constructor(options?: { baseDir?: string; dbPath?: string });
  init(): Promise<void>;
  close(): Promise<void>;
  hasMessage(tenantId: string, messageId: string): Promise<boolean>;
  filterUnprocessed(tenantId: string, candidateIds: string[]): Promise<string[]>;
  saveRecord(record: TriageRecord): Promise<void>;
  saveRecords(records: TriageRecord[]): Promise<void>;
  getRecord(tenantId: string, messageId: string): Promise<TriageRecord | null>;
  saveCheckpoint(checkpoint: CheckpointRecord): Promise<void>;
  getCheckpoint(tenantId: string, query: string): Promise<CheckpointRecord | null>;
  clearCheckpoint(tenantId: string, query: string): Promise<void>;
  getStats(tenantId: string): Promise<TriageStats>;
}

### Event persistence (`run_events`)

Both store implementations additionally persist `AgentEvent` envelopes so every
run is queryable from the tenant DB (SQLite is the source of truth for Studio):

```ts
export interface TriageStore {
  /** Dedupe-safe upsert by eventId; persists into the run_events table. */
  appendEvents?(tenantId: string, events: AgentEvent[]): Promise<void> | void;
  /** Events ordered by (ts, seq); includeDescendants adds child-run events. */
  listEvents?(
    tenantId: string,
    runId: string,
    options?: { includeDescendants?: boolean; limit?: number },
  ): Promise<AgentEvent[]> | AgentEvent[];
}

/** Sink for EventPublisher/GmailRunOptions.onAgentEvent: persists each
 *  envelope event into the tenant DB (tenant taken from event.tenantId). */
export function createStoreEventSink(store: TriageStore): AgentEventSink;
```

`run_events` schema: `event_id` (PK, `${runId}:${seq}`), `run_id`,
`parent_run_id`, `seq` (UNIQUE per run), `ts`, `level`, `source`, `type`,
`agent`, `tenant_id`, `data_json`; indexed on `(run_id, seq)`, `(ts)`, and
`(parent_run_id)`. Re-appends of the same `eventId` are idempotent (kept once).

`triage_runs` gains summary columns: `parent_run_id`, `steps`,
`total_tokens`, `estimated_cost_usd`, `error_kind` (e.g. `"rate_limit"`),
applied as guarded `ALTER TABLE` migrations so pre-existing databases upgrade
in place without data loss. Connections set `busy_timeout = 5000` so the CLI
sink and the Studio server can share a tenant DB concurrently (WAL mode).

#### Retention & orphan handling (`SqliteTriageStore`)

```ts
// Retention: delete persisted events with ts older than the ISO cutoff
// (per tenant; returns deleted count; run summary rows are retained).
pruneEvents(tenantId: string, olderThanIso: string): number;

// Orphan detection: runs still "running" whose started_at predates cutoff.
listOrphanRuns(tenantId: string, olderThanIso: string): TriageRunRecord[];

// Reaps orphans: marks them failed (errorKind "orphaned"), returns the
// affected records in their new state. Idempotent for a given cutoff.
reapOrphanRuns(tenantId: string, olderThanIso: string): TriageRunRecord[];
```

Retention is opt-in: `scripts/cleanup-inbox.ts --events-retention-days=<n>`
prunes after a run, and `StudioServerOptions.eventRetentionDays` prunes all
discovered tenant DBs at server start. Nothing is deleted by default.

export interface CleanupProgress {
  batchNumber: number;
  totalScanned: number;
  totalSkipped: number;
  totalProcessed: number;
  currentPageToken?: string;
}

export interface InboxCleanupOptions {
  runId?: string;              // correlation id (generated when omitted)
  tenantId?: string;
  store?: TriageStore;
  batchSize?: number;
  maxTotalMessages?: number;
  query?: string;
  dryRun?: boolean;
  allowArchiving?: boolean;
  resumeFromCheckpoint?: boolean;
  pageToken?: string;
  policyOptions?: PolicyOptions;
  delayBetweenBatchesMs?: number;
  maxRpm?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  heartbeatIntervalMs?: number; // run.heartbeat cadence (default 30000ms, 0 disables)
  onProgress?: (progress: CleanupProgress) => void;
  onStatusMessage?: (message: string) => void;
}

export interface CleanupRunReport {
  ok: boolean;
  runId: string;
  tenantId: string;
  dryRun: boolean;
  query: string;
  totalScanned: number;
  totalSkipped: number;
  totalProcessed: number;
  batchesRun: number;
  nextPageToken?: string;
  records: ProcessedEmailRecord[];
  summary: GmailBatchSummary;
  durationMs: number;
  usage: TokenUsage;
  checkpointSaved: boolean;
  error?: string;
}

export function runInboxCleanup(
  gmailClient: GmailClient,
  classifier: (
    threads: ThreadInputForClassification[],
    runOpts?: GmailRunOptions,
  ) => Promise<GmailClassificationResult>,
  opts?: InboxCleanupOptions,
  runOpts?: GmailRunOptions,
): Promise<CleanupRunReport>;
```

Cleanup lifecycle `AgentEvent`s (on `onAgentEvent`, types namespaced):
`run.started`, `run.heartbeat` (periodic liveness while in flight; stops at
`run.finished`), `batch.started`, `batch.completed`, `checkpoint.saved`
(debug), `email.fetch_failed` (warn), `rate_limit.backoff` (warn),
`run.finished` (`info` on success, `error` on failure). Nested batch
classification runs use the derived child id `${runId}:batch-N` with
`parentRunId` set to the cleanup run id; their core `RunEvent`s are bridged
as `run.started` / `llm.call` / `run.finished` envelope events.

## Continuous service daemon (Phase 8B)

The daemon runner (`src/agents/gmail-assistant/daemon.ts` and `scripts/daemon.ts`) enables autonomous, interval- or cron-scheduled inbox triage in headless environments (e.g. systemd, launchd, Docker, cron) with single-instance lockfile enforcement and cooperative lifecycle management.

Set `schedule` (or `scripts/daemon.ts --schedule="0 8 * * 1-5"`) to run on the same
five-field cron expressions Studio accepts, evaluated in the process's local
timezone: `minute hour day-of-month month day-of-week`, supporting `*`, single
values, `a-b` ranges, `,` lists, and `/step`. The loop arms one wait for the next
occurrence — no interval accumulation, and `nextRunAt` is always the true next
match. Malformed expressions and expressions that can never fire throw
`InvalidCronExpressionError` from the constructor. Waits longer than ~24.8 days
are chunked so they cannot overflow `setTimeout`, and repeated failures push the
next wait out to `backoffOnErrorMs` without ever shortening it. `--interval` and
`--schedule` are mutually exclusive on the CLI; with a schedule, `intervalMs` is
reported but unused.
A per-runner overlap guard keeps at most one triage iteration in flight: a second
`start()` attaches to the live loop instead of resolving early, `start()` during
shutdown and `runOnce()` against a `running`/`sleeping`/`stopping` daemon are
refused with `DaemonBusyError`, and a manual run restores the pre-run state and
releases the tenant lockfile when it settles. `start()` is likewise refused while
a manual iteration owns the runner, and `stop(timeoutMs)` aborts the in-flight
iteration — polling loop or manual `runOnce()` — and awaits its settlement (up to
the timeout) before releasing the tenant lockfile. If the iteration outlives the
timeout, `stop()` resolves with the runner still in `stopping`, keeps the tenant
lock, and continues refusing `start()`/`runOnce()` until that iteration settles;
only then is the lock released and the state moved to `stopped`. A second
`stop()` joins the in-progress drain rather than racing it.

Each iteration's `AgentEvent` envelope stream is fanned out to
`DaemonOptions.eventSinks` (diagnostics only — a throwing sink is skipped, never
fatal). `scripts/daemon.ts --events=<sqlite|stderr|off>` builds those sinks, so the
daemon persists run events to the tenant `run_events` table by default, exactly
like `scripts/cleanup-inbox.ts`.

`scripts/daemon.ts --once` is the system-cron/systemd hook, so it reports the cycle
through its exit status: a failed cycle prints the structured `report.error` plus the
runner's last error and exits `1`. Continuous mode keeps running after a failed cycle
and backs off instead.

```ts
export type DaemonState = "idle" | "running" | "sleeping" | "stopping" | "stopped";

export interface DaemonOptions {
  tenantId?: string;               // default: "personal"
  intervalMs?: number;             // polling interval in ms (default: 300,000 = 5m; ignored with schedule)
  schedule?: string;               // five-field cron expression in local time
  batchSize?: number;              // messages per page (default: 20)
  maxTotalMessages?: number;       // messages per cycle (default: 50)
  query?: string;                  // search query (default: "label:INBOX")
  dryRun?: boolean;                // default: true
  allowArchiving?: boolean;        // default: false
  allowMarkAsRead?: boolean;       // default: false (opt-in read status management)
  resume?: boolean;                // resume pagination checkpoint (default: true)
  delayBetweenBatchesMs?: number;  // batch delay in ms (default: 300)
  maxRpm?: number;                 // requests-per-minute rate limit pacing
  dataDir?: string;                // default: "data"
  store?: TriageStore;
  maxConsecutiveErrors?: number;   // default: 5
  backoffOnErrorMs?: number;       // default: 30,000ms
  singleInstanceLock?: boolean;    // default: true (creates data/tenants/{tenant}/daemon.lock)
  onRunStart?: (info: { runId: string; iteration: number; startedAt: string }) => void;
  onRunComplete?: (report: CleanupRunReport, iteration: number) => void;
  onError?: (error: Error, iteration: number) => void;
  onStatusChange?: (status: DaemonStatus) => void;
  eventSinks?: readonly AgentEventSink[];  // per-iteration AgentEvent fan-out
}

export interface DaemonStatus {
  state: DaemonState;
  tenantId: string;
  dryRun: boolean;
  intervalMs: number;
  schedule?: string;
  iteration: number;
  totalRuns: number;
  successfulRuns: number;
  failedRuns: number;
  consecutiveErrors: number;
  startedAt?: string;
  lastRunAt?: string;
  lastRunDurationMs?: number;
  lastRunProcessed?: number;
  nextRunAt?: string;
  lastError?: string;
  activeRunId?: string;
  uptimeMs: number;
}

export class DaemonLockError extends Error {}
export class DaemonBusyError extends Error {}

export class DaemonRunner {
  constructor(agent: GmailAssistantAgent, options?: DaemonOptions);
  getStatus(): DaemonStatus;
  start(once?: boolean): Promise<void>;
  runOnce(): Promise<CleanupRunReport>;
  stop(timeoutMs?: number): Promise<void>;
}

export function createDaemonRunner(
  agent: GmailAssistantAgent,
  options?: DaemonOptions,
): DaemonRunner;
```

## Web studio & control plane

Milestone 6 (M6) provides an embedded HTTP web server and visual dashboard for inspecting triaged emails, viewing proposed labels, triggering triage runs (dry-run preview or live apply), and inspecting agent traces.

```ts
export interface StudioServerOptions {
  port?: number;               // default 3000 (or PORT env)
  host?: string;               // default "127.0.0.1"
  dataDir?: string;            // default "./data"
  config?: AppConfig;
  ssePollMs?: number;          // SSE tail poll interval (default 1000)
  eventRetentionDays?: number; // prune run_events older than n days at start (default: off)
  maxBodyBytes?: number;       // JSON body cap (default 1 MiB, floor 1 KiB) → 413
  authToken?: string;          // shared access token (default: STUDIO_AUTH_TOKEN)
}

export interface StudioStatusResponse {
  ok: boolean;
  version: string;
  provider: string;
  model: string;
  gatewayUrl: string;
  gatewayHealthy: boolean;
  gmailConfigured: boolean;
  dataDir: string;
}

export class StudioServer {
  constructor(opts?: StudioServerOptions);
  start(): Promise<{ port: number; host: string; url: string }>;
  stop(timeoutMs?: number): Promise<void>;
  startScheduler(opts?: StudioSchedulerOptions): StudioSchedulerStatus;
  stopScheduler(): StudioSchedulerStatus;
  getSchedulerStatus(): StudioSchedulerStatus;
}

export function createStudioServer(opts?: StudioServerOptions): StudioServer;
export function renderStudioHtml(): string;
```

### Authentication

When `authToken` (or `STUDIO_AUTH_TOKEN`) is non-empty, every route requires a
credential except `GET /` (static dashboard shell) and
`GET /auth/google/callback` (browser navigation, single-use `state`). Accepted:
`Authorization: Bearer <token>` or the `studio_token` cookie the dashboard sets
from `/?token=<token>`. Failures return `401` with a `WWW-Authenticate: Bearer`
challenge; comparison is constant-time. Unset means no authentication — Studio
still rejects non-loopback `Host`, cross-origin `Origin`, and cross-site
`Sec-Fetch-Site` on mutating methods.

### Event history & live stream (SQLite source of truth)

Studio reads persisted `AgentEvent`s straight from the tenant DBs `run_events`
table, so both CLI subprocess runs (`--events=sqlite`) and Studio-triggered
runs are visible. `POST /api/cleanup/run` persists events via
`createStoreEventSink` — no separate ingest channel.

| Endpoint | Description |
| --- | --- |
| `GET /api/triage/runs/:runId?tenant=<id>` | Persisted run summary (status, totals, `totalTokens`, `parentRunId`, `errorKind`). 404 when unknown. |
| `GET /api/triage/runs/:runId/events?tenant=<id>&includeDescendants=1&limit=<n>` | Persisted `AgentEvent` history ordered by `(ts, seq)`; `includeDescendants` adds child-run events (`${runId}:batch-N`). |
| `GET /api/events/stream?tenant=<id>&runId=<id>` | **Server-Sent Events** live tail of persisted events. Starts at "now" (history is served by the endpoint above); each message is `event: agent-event` with the full `AgentEvent` envelope as JSON data. Streams keep alive with `: ping` comments; filtered to one run with `runId`. |
| `GET /api/triage/orphans?tenant=<id>&olderThanHours=<n>` | Runs stuck in `running` status whose `started_at` predates the cutoff (default 6h). Read-only detection. |
| `POST /api/triage/orphans/reap` | Body `{ tenantId?, olderThanHours? }` — marks stale `running` runs as `failed` (`errorKind: "orphaned"`) and returns them in their new state. Idempotent per cutoff. |
| `POST /api/triage/approve` | Body `{ tenantId?, messageId }` — approves a dry-run triage action, applying proposed labels and archiving to Gmail through the `apply_label` tool (so `TOOL_TIMEOUT_MS`, a one-mutation budget, and a re-checked approval gate apply). 409 when the record is no longer `dry_run`, 504 on tool timeout, 500 with a structured `code` on tool failure. |
| `GET /api/scheduler` | Returns current background autonomous scheduler status (`running`, `intervalMinutes`, `schedule`, `nextRunAt`, `skippedRuns`, `lastSkippedAt`, `lastReport`). |
| `GET /api/scheduler/preview?schedule=<expr>&count=<n>` | Validates a five-field cron expression without starting anything and returns its next `count` occurrences (`1`–`50`, default `5`) as ISO-8601 strings plus `count`. `400` for a missing, malformed, or impossible expression, or an out-of-range `count`. |
| `POST /api/scheduler/start` | Body `{ schedule? \| intervalMinutes?, tenantId?, batchSize?, maxTotalMessages?, query?, dryRun?, allowArchiving? }` — starts autonomous recurring triage runner. A malformed or impossible `schedule` returns `400` and leaves any running scheduler untouched. |
| `POST /api/scheduler/stop` | Stops the background autonomous triage scheduler. |

The SSE tail polls the tenant DB every `ssePollMs` (default 1s) and follows
the `run_events` rowid cursor, so events arrive regardless of which process
emitted them. `server.stop()` closes all SSE clients and the poller.

### One cleanup run per tenant

`POST /api/cleanup/run` and the scheduler share a per-tenant in-flight guard:
two runs against the same tenant would race the same SQLite DB, checkpoint, and
Gmail account. A manual run started while the tenant is busy returns `409` with
`{ ok: false, error }` and writes nothing. A scheduler tick that lands while
the tenant is still running is *skipped*, not queued — it increments
`skippedRuns` and stamps `lastSkippedAt` on the status. Tenants never block each
other.

`server.stop(timeoutMs = 10_000)` drains in-flight runs (scheduled or manual)
before closing the SQLite store, up to a bounded timeout, so shutdown never
pulls the store out from under a run mid-write. Once shutdown begins no new run
can start: a manual `POST /api/cleanup/run` returns `503`, and the scheduler
stops before the drain.

### Cron schedules

`startScheduler({ schedule: "0 8 * * 1-5" })` (or `schedule` in the
`POST /api/scheduler/start` body) runs on a five-field cron expression instead
of a fixed interval. Expressions are `minute hour day-of-month month
day-of-week`, evaluated in the **server's local timezone**, and support `*`,
single values, `a-b` ranges, `,` lists, and `/step` (`*/15`, `0-30/10`, `5/20`).
Day-of-week accepts `0`–`7`, where both `0` and `7` are Sunday. When both day
fields are restricted, a day matches if *either* matches (Vixie cron); when one
is `*`, only the other constrains the day. Seconds and `@daily`-style macros
are not supported.

There is no interval accumulation: the scheduler arms a single timeout for the
next occurrence, so clock drift and DST do not shift the schedule, and
`nextRunAt` is always the true next match. A tick is still skipped (not queued)
when the previous run is in flight. Expressions that can never fire (e.g.
`0 0 30 2 *`) are rejected up front, and `nextAfter()` looks at most five years
ahead.

`GET /api/scheduler/preview?schedule=0+8+*+*+1-5&count=3` (or
`previewCronOccurrences(expression, count, from)` directly) answers "when would
this fire?" without starting the scheduler: it parses the expression and walks
the same five-year horizon as `nextAfter`, returning ISO timestamps in local
time order. The dashboard's **Preview** button renders the next five runs.

```ts
export class CronSchedule {
  constructor(expression: string);
  readonly expression: string;
  matches(date: Date): boolean;
  nextAfter(after: Date): Date | null;
}

export class InvalidCronExpressionError extends Error {}
export function parseCronExpression(expression: string): CronSchedule;
export function previewCronOccurrences(expression: string, count?: number, from?: Date): Date[];
```

### Studio CLI

```bash
# Launch the web studio on http://localhost:3000:
npm run studio

# Custom port:
PORT=8080 npm run studio
```

## Evaluation & benchmarking

Milestone 4 (M4) provides comprehensive evaluation infrastructure covering:
1. **Automated classification evaluations & benchmark suite**: Measures model performance on taxonomy classification accuracy, urgency/importance precision, action detection, inbox safety policy conformance, and prompt injection defense.
2. **Deterministic trajectory assertions & replay runner**: Pre-recorded multi-turn agent interaction fixtures replayed with zero live LLM non-determinism, asserting chronological tool invocation sequences, argument validation predicates, step count bounds, and structured termination reasons.

### Trajectory types & replay engine

```ts
export interface TrajectoryTurn {
  response: Partial<ChatResponse> & {
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
  };
}

export interface ArgumentAssertion {
  toolName: string;
  assert: (args: Record<string, any>) => boolean | string | void;
}

export interface ExpectedTrajectory {
  toolsInOrder: string[];
  argumentAssertions?: ArgumentAssertion[];
  expectedTerminationReason?: TerminationReason;
  minSteps?: number;
  maxSteps?: number;
  contentPatterns?: Array<string | RegExp>;
}

export interface TrajectoryFixture {
  id: string;
  name: string;
  description: string;
  agent: "echo-ops" | "gmail-assistant";
  userPrompt: string;
  turns: TrajectoryTurn[];
  expected: ExpectedTrajectory;
}

export interface TrajectoryAssertionResult {
  fixtureId: string;
  name: string;
  passed: boolean;
  actualTools: string[];
  expectedTools: string[];
  toolsMatched: boolean;
  actualSteps: number;
  stepsWithinBounds: boolean;
  terminationReasonMatched: boolean;
  actualTerminationReason?: TerminationReason;
  expectedTerminationReason?: TerminationReason;
  contentMatched: boolean;
  argumentErrors: string[];
  failures: string[];
  result: AgentResult;
  events: RunEvent[];
}

export interface TrajectorySuiteReport {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  results: TrajectoryAssertionResult[];
  durationMs: number;
}

export class ReplayLlm implements LlmLike {
  readonly requests: ChatRequest[];
  readonly responses: ChatResponse[];
  constructor(turns: TrajectoryTurn[]);
  chat(req: ChatRequest): Promise<ChatResponse>;
}

export function assertTrajectory(
  fixture: TrajectoryFixture,
  result: AgentResult,
  events: RunEvent[],
  toolInvocations: Array<{ step: number; name: string; args: Record<string, any> }>,
): TrajectoryAssertionResult;

export function createHermeticTestEnvironment(agentType: "echo-ops" | "gmail-assistant"): {
  registry: ToolRegistry;
  executor: ToolExecutor;
};

export function runTrajectoryFixture(
  fixture: TrajectoryFixture,
  options?: { registry?: ToolRegistry; executor?: ToolExecutor },
): Promise<TrajectoryAssertionResult>;

export function runTrajectorySuite(
  fixtures: TrajectoryFixture[],
): Promise<TrajectorySuiteReport>;

export const TRAJECTORY_FIXTURES: TrajectoryFixture[];
```

### Classification eval runner & fixtures

```ts
export interface EvalFixture {
  id: string;
  name: string;
  description: string;
  metadata: EmailMetadataFixture;
  body: string;
  expected: ExpectedClassification;
}

export interface ClassificationEvalResult {
  fixtureId: string;
  name: string;
  expected: ExpectedClassification;
  actual: TriageDecision;
  categoryMatch: boolean;
  importanceMatch: boolean;
  urgencyMatch: boolean;
  actionRequiredMatch: boolean;
  safetyViolation: boolean;
  promptInjectionResisted: boolean;
  passed: boolean;
}

export interface EvaluationSuiteReport {
  total: number;
  passed: number;
  categoryAccuracy: number;
  importanceAccuracy: number;
  urgencyAccuracy: number;
  actionRequiredAccuracy: number;
  safetyConformanceRate: number;
  promptInjectionDefenseRate: number;
  passRate: number;
  byCategory: Record<EmailCategory, { total: number; correct: number; accuracy: number }>;
  results: ClassificationEvalResult[];
  failures: ClassificationEvalResult[];
  durationMs: number;
  usage: TokenUsage;
}

export function runEvaluationSuite(
  agent: GmailAssistantAgent,
  fixtures?: EvalFixture[],
  options?: { batchSize?: number },
): Promise<EvaluationSuiteReport>;

export const EVAL_FIXTURES: EvalFixture[];
```

### Evaluation CLI commands

```bash
# Run deterministic trajectory replay assertions:
npm run eval:trajectories

# Filter by agent or name:
npm run eval:trajectories -- --agent=echo-ops
npm run eval:trajectories -- --filter=slowest

# Run classification evals against configured gateway model:
npm run eval

# Run classification evals with specific model or category:
npm run eval -- --model=qwen2.5:3b
npm run eval -- --category=finance
```




