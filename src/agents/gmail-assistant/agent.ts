/**
 * Gmail Assistant agent definition — system prompt + tool set + runtime wiring.
 *
 * Implements Phase 1 & Phase 3 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 * Follows the provider-agnostic agent factory pattern (config → clients →
 * registry → runAgent) shared by every agent in this repo.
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
  type ToolApprovalHandler,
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
import { type DaemonRunner, createDaemonRunner, type DaemonOptions } from "./daemon.js";
import type { RollbackItemResult, RollbackRunResult, TriageStore } from "./storage/types.js";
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
  /**
   * Approval gate for mutating tool calls. Default: deny-all (fail closed).
   * Pass an explicit handler only when a human/operator has approved the action.
   */
  approvalHandler?: ToolApprovalHandler;
  /** Max mutating tool calls per run. Default: 0 (read-only / no mutations). */
  mutationBudget?: number;
  /**
   * Allow mutating Gmail tools in free-form run(). Default: false.
   * When false, run() exposes only read-only tools.
   */
  allowMutatingToolsInRun?: boolean;
}

export interface GmailClassificationResult {
  ok: boolean;
  classifications: EmailClassification[];
  rawContent?: string | null;
  steps: number;
  usage: TokenUsage;
  error?: string;
}

export interface GmailRunAgentOptions {
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  approvalHandler?: ToolApprovalHandler;
  mutationBudget?: number;
  failFastOnMutationViolation?: boolean;
}

export interface GmailAssistantAgent {
  systemPrompt: string;
  registry: ToolRegistry;
  /** Read-only registry used by run() unless mutating tools are explicitly enabled. */
  readOnlyRegistry: ToolRegistry;
  run(message: string, opts?: GmailRunAgentOptions): Promise<AgentResult>;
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

const DENY_ALL_MUTATIONS: ToolApprovalHandler = () => false;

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

  const scopeProfile = config.GMAIL_OAUTH_SCOPE_PROFILE;
  const allTools = createGmailAssistantTools(gmailClient).filter((tool) =>
    scopeProfile === "readonly" ? !tool.mutating : true,
  );
  const readOnlyTools = allTools.filter((tool) => !tool.mutating);

  const registry = new ToolRegistry();
  for (const tool of allTools) registry.register(tool);

  const readOnlyRegistry = new ToolRegistry();
  for (const tool of readOnlyTools) readOnlyRegistry.register(tool);

  const defaultApprovalHandler = opts.approvalHandler ?? DENY_ALL_MUTATIONS;
  const defaultMutationBudget = opts.mutationBudget ?? 0;
  const allowMutatingToolsInRun = opts.allowMutatingToolsInRun ?? false;

  const createExecutor = (activeRegistry: ToolRegistry): ToolExecutor =>
    new ToolExecutor(activeRegistry, {
      defaultTimeoutMs: config.TOOL_TIMEOUT_MS,
      mutationBudget: defaultMutationBudget,
      approvalHandler: defaultApprovalHandler,
    });

  const sendServiceName = config.LLM_SEND_SERVICE_NAME === "true";
  const llm = new LlmClient({
    baseUrl: config.LLM_BASE_URL,
    apiKey: config.LLM_API_KEY,
    authType: config.LLM_AUTH_TYPE,
    chatCompletionsPath: config.LLM_CHAT_COMPLETIONS_PATH,
    timeoutMs: config.LLM_TIMEOUT_MS,
    // Some gateways require service_name; disabled by default for generic OpenAI-compatible providers.
    extraBody:
      sendServiceName && config.AGENT_PROVIDER
        ? { service_name: config.AGENT_PROVIDER }
        : undefined,
    fetchImpl: opts.fetchImpl,
  });

  const agent: GmailAssistantAgent = {
    systemPrompt: GMAIL_ASSISTANT_SYSTEM_PROMPT,
    registry,
    readOnlyRegistry,
    run: (message, runOpts) => {
      const activeRegistry = allowMutatingToolsInRun ? registry : readOnlyRegistry;
      return runAgent(message, {
        llm,
        registry: activeRegistry,
        executor: createExecutor(activeRegistry),
        systemPrompt: GMAIL_ASSISTANT_SYSTEM_PROMPT,
        model: config.AGENT_MODEL,
        temperature: config.TEMPERATURE,
        maxTokens: Math.max(config.MAX_TOKENS, 4096),
        maxSteps: config.MAX_STEPS,
        budgetTokens: config.RUN_BUDGET_TOKENS,
        sessionId: config.AGENT_SESSION_ID || undefined,
        signal: runOpts?.signal,
        onEvent: runOpts?.onEvent,
        mutationBudget: runOpts?.mutationBudget ?? defaultMutationBudget,
        approvalHandler: runOpts?.approvalHandler ?? defaultApprovalHandler,
        failFastOnMutationViolation: runOpts?.failFastOnMutationViolation,
      });
    },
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
        runId: runOpts?.runId ?? `classify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        parentRunId: runOpts?.parentRunId,
        source: "gmail",
        agent: "gmail-assistant",
        tenantId: runOpts?.tenantId,
        sinks: runOpts?.onAgentEvent ? [runOpts.onAgentEvent] : [],
      });
      const prompt = buildEmailClassificationPrompt(threads);
      const res = await runAgent(prompt, {
        llm,
        registry: readOnlyRegistry,
        executor: createExecutor(readOnlyRegistry),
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
        mutationBudget: runOpts?.mutationBudget ?? 0,
        approvalHandler: runOpts?.approvalHandler ?? DENY_ALL_MUTATIONS,
        failFastOnMutationViolation: runOpts?.failFastOnMutationViolation ?? false,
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
