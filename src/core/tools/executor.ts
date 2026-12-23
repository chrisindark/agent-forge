/**
 * Tool executor (SPEC §8): JSON-parse + zod-validate arguments, enforce a
 * per-tool timeout, and capture thrown errors as structured results so the
 * model can self-correct instead of aborting the run (SPEC §7).
 */
import type {
  Message,
  ToolCall,
  ToolContext,
  ToolApprovalRequest,
  ToolApprovalHandler,
} from "../types.js";
import type { ToolRegistry } from "./registry.js";

export type ToolErrorCode =
  | "unknown_tool"
  | "invalid_json"
  | "invalid_arguments"
  | "timeout"
  | "aborted"
  | "tool_error"
  | "approval_rejected"
  | "mutation_budget_exceeded";

export interface ToolOutcome {
  toolCallId: string;
  name: string;
  ok: boolean;
  result?: unknown;
  error?: { code: ToolErrorCode; message: string };
  durationMs: number;
}

export interface ToolExecutorOptions {
  defaultTimeoutMs?: number;
  /** Maximum number of mutating tool calls allowed across this executor's lifetime or runs. */
  mutationBudget?: number;
  /** Approval callback evaluated before executing any tool with mutating: true. */
  approvalHandler?: ToolApprovalHandler;
  /** Callback fired whenever approval decisions are evaluated. */
  onApprovalDecision?: (request: ToolApprovalRequest, approved: boolean, reason?: string) => void;
}

export class ToolExecutor {
  private readonly defaultTimeoutMs: number;
  private readonly mutationBudget?: number;
  private readonly approvalHandler?: ToolApprovalHandler;
  private readonly onApprovalDecision?: (
    request: ToolApprovalRequest,
    approved: boolean,
    reason?: string,
  ) => void;
  private mutationsExecuted = 0;

  constructor(
    private readonly registry: ToolRegistry,
    defaultTimeoutOrOptions: number | ToolExecutorOptions = 10_000,
  ) {
    if (typeof defaultTimeoutOrOptions === "number") {
      this.defaultTimeoutMs = defaultTimeoutOrOptions;
    } else {
      this.defaultTimeoutMs = defaultTimeoutOrOptions.defaultTimeoutMs ?? 10_000;
      this.mutationBudget = defaultTimeoutOrOptions.mutationBudget;
      this.approvalHandler = defaultTimeoutOrOptions.approvalHandler;
      this.onApprovalDecision = defaultTimeoutOrOptions.onApprovalDecision;
    }
  }

  getMutationsExecuted(): number {
    return this.mutationsExecuted;
  }

  resetMutationsExecuted(): void {
    this.mutationsExecuted = 0;
  }

  /**
   * Execute one tool call. Never throws — every failure mode (unknown tool,
   * malformed args, validation error, timeout, handler crash) is returned as
   * a structured `ToolOutcome`.
   */
  async run(call: ToolCall, ctx: ToolContext): Promise<ToolOutcome> {
    const startedAt = Date.now();
    const finish = (
      partial: Omit<ToolOutcome, "toolCallId" | "name" | "durationMs">,
    ): ToolOutcome => ({
      toolCallId: call.id,
      name: call.function.name,
      durationMs: Date.now() - startedAt,
      ...partial,
    });

    const tool = this.registry.get(call.function.name);
    if (!tool) {
      return finish({
        ok: false,
        error: { code: "unknown_tool", message: `Unknown tool: ${call.function.name}` },
      });
    }

    let args: unknown;
    try {
      args = JSON.parse(call.function.arguments || "{}");
    } catch (err) {
      return finish({
        ok: false,
        error: {
          code: "invalid_json",
          message: `Arguments for "${tool.name}" are not valid JSON: ${(err as Error).message}`,
        },
      });
    }

    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) {
      return finish({
        ok: false,
        error: {
          code: "invalid_arguments",
          message: `Invalid arguments for "${tool.name}": ${parsed.error.issues
            .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
            .join("; ")}`,
        },
      });
    }

    if (ctx.signal?.aborted) {
      return finish({
        ok: false,
        error: { code: "aborted", message: "Tool execution was aborted" },
      });
    }

    // M5 Mutation Budget & Approval Gate Checks for mutating tools
    if (tool.mutating) {
      const effectiveBudget = ctx.mutationBudget ?? this.mutationBudget;
      if (effectiveBudget !== undefined && this.mutationsExecuted >= effectiveBudget) {
        return finish({
          ok: false,
          error: {
            code: "mutation_budget_exceeded",
            message: `Mutation budget exceeded: cannot execute mutating tool "${tool.name}" (budget: ${effectiveBudget}, already executed: ${this.mutationsExecuted})`,
          },
        });
      }

      const effectiveApprovalHandler = ctx.approvalHandler ?? this.approvalHandler;
      const approvalReq: ToolApprovalRequest = {
        toolName: tool.name,
        arguments: parsed.data,
        callId: call.id,
        runId: ctx.runId,
        mutationsExecutedSoFar: this.mutationsExecuted,
        mutationBudget: effectiveBudget,
      };

      if (!effectiveApprovalHandler) {
        const decisionReason = `Approval denied for mutating tool "${tool.name}": no approval handler configured (fail-closed).`;
        this.onApprovalDecision?.(approvalReq, false, decisionReason);
        return finish({
          ok: false,
          error: {
            code: "approval_rejected",
            message: decisionReason,
          },
        });
      }

      let approved: boolean;
      try {
        approved = await effectiveApprovalHandler(approvalReq);
      } catch {
        approved = false;
      }

      const decisionReason = approved
        ? undefined
        : `Approval denied for mutating tool "${tool.name}".`;
      this.onApprovalDecision?.(approvalReq, approved, decisionReason);

      if (!approved) {
        return finish({
          ok: false,
          error: {
            code: "approval_rejected",
            message: decisionReason || `Approval denied for mutating tool "${tool.name}".`,
          },
        });
      }
    }

    const timeoutMs = tool.timeoutMs ?? this.defaultTimeoutMs;
    // The handler gets its own signal, linked to the run's: it fires when the
    // run is cancelled *and* when this call's deadline expires, so in-flight
    // I/O (fetch, gateway/gmail clients) is actually cancelled, not orphaned.
    const linked = createLinkedSignal(ctx.signal);
    try {
      const result = await withTimeout(
        (async () => {
          if (linked.signal.aborted) throw new DOMException("Aborted", "AbortError");
          return tool.handler(parsed.data as never, { ...ctx, signal: linked.signal });
        })(),
        timeoutMs,
        linked.signal,
      );
      if (tool.mutating) {
        this.mutationsExecuted++;
      }
      return finish({ ok: true, result });
    } catch (err) {
      if (err instanceof ToolTimeoutError) {
        linked.abort(err);
      }
      return finish({ ok: false, error: classifyThrown(err, timeoutMs) });
    } finally {
      linked.dispose();
    }
  }

  /** Tool message for the transcript, per SPEC §7: `{ok:true,result}` / `{ok:false,error}`. */
  toToolMessage(outcome: ToolOutcome): Message {
    const payload = outcome.ok
      ? { ok: true, result: outcome.result ?? null }
      : { ok: false, error: outcome.error };
    return {
      role: "tool",
      tool_call_id: outcome.toolCallId,
      content: JSON.stringify(payload),
    };
  }
}

function classifyThrown(err: unknown, timeoutMs: number): { code: ToolErrorCode; message: string } {
  if (err instanceof ToolTimeoutError) {
    return { code: "timeout", message: `Tool timed out after ${timeoutMs}ms` };
  }
  if (err instanceof Error && err.name === "AbortError") {
    return { code: "aborted", message: "Tool execution was aborted" };
  }
  return {
    code: "tool_error",
    message: err instanceof Error ? err.message : String(err),
  };
}

export class ToolTimeoutError extends Error {
  constructor(ms: number) {
    super(`Tool execution exceeded ${ms}ms`);
    this.name = "ToolTimeoutError";
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolTimeoutError(timeoutMs)), timeoutMs);
  });

  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });

  // A handler that settles *after* the race is decided must not surface as an
  // unhandled rejection — the outcome was already reported.
  void promise.catch(() => {});

  try {
    return await Promise.race([promise, timeout, abort]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

interface LinkedSignal {
  /** Passed to the tool handler as `ctx.signal`. */
  signal: AbortSignal;
  /** Cancel the handler's signal (deadline expiry) with an optional reason. */
  abort(reason?: unknown): void;
  /** Detach from the parent signal; call once the call is settled. */
  dispose(): void;
}

/**
 * Child signal that fires when the parent aborts or when the caller aborts it
 * (tool deadline). Kept local to the executor so no tool can cancel the run.
 */
function createLinkedSignal(parent?: AbortSignal): LinkedSignal {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    dispose: () => parent?.removeEventListener("abort", onAbort),
  };
}
