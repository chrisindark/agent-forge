/**
 * Gmail Assistant agent definition — system prompt + tool set + runtime wiring.
 *
 * Implements Phase 1 & Phase 3 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 * Follows the createEchoOpsAgent factory pattern, reusing the provider-agnostic
 * agent runtime (runAgent, ToolRegistry, ToolExecutor, LlmClient).
 */
import type { AppConfig } from "../../core/config.js";
import { runAgent } from "../../core/agent-loop.js";
import { LlmClient } from "../../core/llm-client.js";
import { EventPublisher } from "../../core/tracing/events.js";
import { ToolExecutor } from "../../core/tools/executor.js";
import { ToolRegistry } from "../../core/tools/registry.js";
import {
  type AgentResult,
  type RunEvent,
  type TokenUsage,
  emptyUsage,
} from "../../core/types.js";
import { GmailClient } from "../../tools/gmail/gmail-client.js";
import {
  GMAIL_ASSISTANT_SYSTEM_PROMPT,
  type ThreadInputForClassification,
  buildEmailClassificationPrompt,
} from "./prompt.js";
import { createGmailAssistantTools } from "./tools.js";
import {
  type EmailClassification,
  type GmailRunOptions,
  extractEmailClassifications,
} from "./types.js";
import {
  type GmailBatchOptions,
  type GmailBatchReport,
  type GmailStep,
  type GmailWorkflowRunOptions,
  runClassificationWorkflow,
  runClassificationWorkflowStepwise,
} from "./workflow.js";
import {
  type InboxCleanupOptions,
  type CleanupRunReport,
  runInboxCleanup,
} from "./cleanup-runner.js";
import {
  rollbackEmail as execRollbackEmail,
  rollbackRun as execRollbackRun,
  type RollbackOptions,
} from "./rollback.js";
import {
  DaemonRunner,
  createDaemonRunner,
  type DaemonOptions,
} from "./daemon.js";
import type {
  RollbackItemResult,
  RollbackRunResult,
  TriageStore,
} from "./storage/types.js";
import { SqliteTriageStore } from "./storage/sqlite-store.js";

export interface CreateGmailAssistantOptions {
  config: AppConfig;
  /** Custom GmailClient, or one will be created from the options below. */
  gmailClient?: GmailClient;
  gmailAccessToken?: string;
  gmailClientId?: string;
  gmailClientSecret?: string;
  gmailRefreshToken?: string;
  /** Injectable fetch for tests. */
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

export function createGmailAssistantAgent(opts: CreateGmailAssistantOptions): GmailAssistantAgent {
  const { config } = opts;

  const gmailClient =
    opts.gmailClient ??
    new GmailClient({
      accessToken: opts.gmailAccessToken ?? process.env.GMAIL_ACCESS_TOKEN,
      clientId: opts.gmailClientId ?? process.env.GMAIL_CLIENT_ID,
      clientSecret: opts.gmailClientSecret ?? process.env.GMAIL_CLIENT_SECRET,
      refreshToken: opts.gmailRefreshToken ?? process.env.GMAIL_REFRESH_TOKEN,
      fetchImpl: opts.fetchImpl,
      timeoutMs: config.TOOL_TIMEOUT_MS,
    });

  const registry = new ToolRegistry();
  for (const tool of createGmailAssistantTools(gmailClient)) {
    registry.register(tool);
  }
  const executor = new ToolExecutor(registry, config.TOOL_TIMEOUT_MS);

  const llm = new LlmClient({
    baseUrl: config.GATEWAY_URL,
    apiKey: config.GATEWAY_API_KEY,
    extraBody: { service_name: config.AGENT_PROVIDER },
    fetchImpl: opts.fetchImpl,
  });

  const agent: GmailAssistantAgent = {
    systemPrompt: GMAIL_ASSISTANT_SYSTEM_PROMPT,
    registry,
    run: (message, runOpts) =>
      runAgent(message, {
        llm,
        registry,
        executor,
        systemPrompt: GMAIL_ASSISTANT_SYSTEM_PROMPT,
        model: config.AGENT_MODEL,
        temperature: config.TEMPERATURE,
        maxTokens: Math.max(config.MAX_TOKENS, 4096),
        maxSteps: config.MAX_STEPS,
        budgetTokens: config.RUN_BUDGET_TOKENS,
        sessionId: config.AGENT_SESSION_ID || undefined,
        signal: runOpts?.signal,
        onEvent: runOpts?.onEvent,
      }),
    classify: async (threads, runOpts) => {
      if (threads.length === 0) {
        return {
          ok: true,
          classifications: [],
          rawContent: "",
          steps: 0,
          usage: emptyUsage(),
        };
      }
      // Each classify call is one correlated run: its events flow through an
      // EventPublisher as `AgentEvent`s (bridged core events included), while
      // the legacy `onEvent` channel keeps receiving raw core `RunEvent`s.
      const publisher = new EventPublisher({
        runId:
          runOpts?.runId ?? `classify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        parentRunId: runOpts?.parentRunId,
        source: "gmail",
        agent: "gmail-assistant",
        tenantId: runOpts?.tenantId,
        sinks: runOpts?.onAgentEvent ? [runOpts.onAgentEvent] : [],
      });
      const prompt = buildEmailClassificationPrompt(threads);
      const res = await runAgent(prompt, {
        llm,
        registry,
        executor,
        systemPrompt: GMAIL_ASSISTANT_SYSTEM_PROMPT,
        model: config.AGENT_MODEL,
        temperature: config.TEMPERATURE,
        maxTokens: Math.max(config.MAX_TOKENS, 4096),
        maxSteps: config.MAX_STEPS,
        budgetTokens: config.RUN_BUDGET_TOKENS,
        sessionId: config.AGENT_SESSION_ID || undefined,
        runId: publisher.runId,
        signal: runOpts?.signal,
        onEvent: (event) => {
          runOpts?.onEvent?.(event);
          publisher.forwardRunEvent(event);
        },
      });

      if (!res.ok || !res.content) {
        return {
          ok: false,
          classifications: [],
          rawContent: res.content,
          steps: res.steps,
          usage: res.usage,
          error: res.error || "Agent execution failed during email classification",
        };
      }

      try {
        const classifications = extractEmailClassifications(res.content);
        return {
          ok: true,
          classifications,
          rawContent: res.content,
          steps: res.steps,
          usage: res.usage,
        };
      } catch (err) {
        publisher.warn("classification.parse_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          ok: false,
          classifications: [],
          rawContent: res.content,
          steps: res.steps,
          usage: res.usage,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    processBatch: (batchOpts, runOpts) =>
      runClassificationWorkflow(
        gmailClient,
        (threads, ro) => agent.classify(threads, ro),
        batchOpts,
        runOpts,
      ),
    runStepwise: (batchOpts, runOpts) =>
      runClassificationWorkflowStepwise(
        gmailClient,
        (threads, ro) => agent.classify(threads, ro),
        batchOpts,
        runOpts,
      ),
    cleanupInbox: (cleanupOpts, runOpts) =>
      runInboxCleanup(
        gmailClient,
        (threads, ro) => agent.classify(threads, ro),
        cleanupOpts,
        runOpts,
      ),
    rollbackEmail: (tenantId, messageId, store, runOpts) => {
      const activeStore = store ?? new SqliteTriageStore();
      return execRollbackEmail(gmailClient, activeStore, tenantId, messageId, runOpts);
    },
    rollbackRun: (tenantId, runId, store, runOpts) => {
      const activeStore = store ?? new SqliteTriageStore();
      return execRollbackRun(gmailClient, activeStore, tenantId, runId, runOpts);
    },
    createDaemon: (daemonOpts) => createDaemonRunner(agent, daemonOpts),
  };

  return agent;
}
