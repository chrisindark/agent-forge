import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../src/core/tools/registry.js";
import { ToolExecutor } from "../src/core/tools/executor.js";
import type { ToolCall, ToolDef } from "../src/core/types.js";

const ctx = { runId: "test-run" };

function call(name: string, args: unknown): ToolCall {
  return {
    id: `call_${name}`,
    type: "function",
    function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  };
}

function addTool(overrides: Partial<ToolDef<{ a: number; b: number }>> = {}) {
  return {
    name: "add",
    description: "Add two numbers",
    schema: z.object({ a: z.number(), b: z.number() }),
    handler: async ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
    ...overrides,
  } satisfies ToolDef<{ a: number; b: number }>;
}

describe("ToolExecutor", () => {
  it("runs a valid tool call and returns the result", async () => {
    const executor = new ToolExecutor(new ToolRegistry().register(addTool()));
    const outcome = await executor.run(call("add", { a: 2, b: 3 }), ctx);
    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({ sum: 5 });
    expect(outcome.toolCallId).toBe("call_add");
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("returns the tool message with ok:true and JSON content", async () => {
    const executor = new ToolExecutor(new ToolRegistry().register(addTool()));
    const outcome = await executor.run(call("add", { a: 1, b: 1 }), ctx);
    const msg = executor.toToolMessage(outcome);
    expect(msg.role).toBe("tool");
    expect(msg.tool_call_id).toBe("call_add");
    expect(JSON.parse(msg.content!)).toEqual({ ok: true, result: { sum: 2 } });
  });

  it("captures unknown tools without throwing", async () => {
    const executor = new ToolExecutor(new ToolRegistry());
    const outcome = await executor.run(call("nope", {}), ctx);
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("unknown_tool");
  });

  it("captures malformed JSON arguments", async () => {
    const executor = new ToolExecutor(new ToolRegistry().register(addTool()));
    const outcome = await executor.run(call("add", "{not json"), ctx);
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_json");
  });

  it("validates arguments with zod and reports field-level errors", async () => {
    const executor = new ToolExecutor(new ToolRegistry().register(addTool()));
    const outcome = await executor.run(call("add", { a: "two", b: 3 }), ctx);
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");
    expect(outcome.error?.message).toMatch(/a:/);
  });

  it("captures handler exceptions as {ok:false,error}", async () => {
    const executor = new ToolExecutor(
      new ToolRegistry().register(
        addTool({
          handler: async () => {
            throw new Error("boom");
          },
        }),
      ),
    );
    const outcome = await executor.run(call("add", { a: 1, b: 2 }), ctx);
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toEqual({ code: "tool_error", message: "boom" });
    const msg = executor.toToolMessage(outcome);
    expect(JSON.parse(msg.content!)).toEqual({
      ok: false,
      error: { code: "tool_error", message: "boom" },
    });
  });

  it("enforces the per-tool timeout", async () => {
    const executor = new ToolExecutor(
      new ToolRegistry().register(
        addTool({
          timeoutMs: 25,
          handler: () => new Promise((resolve) => setTimeout(() => resolve({ sum: 0 }), 200)),
        }),
      ),
    );
    const outcome = await executor.run(call("add", { a: 1, b: 1 }), ctx);
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("timeout");
    expect(outcome.error?.message).toMatch(/25ms/);
  }, 1_000);

  it("aborts the handler signal when the per-tool timeout fires", async () => {
    let handlerSignal: AbortSignal | undefined;
    let abortedAt: number | undefined;
    const executor = new ToolExecutor(
      new ToolRegistry().register(
        addTool({
          timeoutMs: 25,
          handler: (_args, toolCtx) =>
            new Promise((resolve, reject) => {
              handlerSignal = toolCtx.signal;
              toolCtx.signal?.addEventListener(
                "abort",
                () => {
                  abortedAt = Date.now();
                  reject(new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
              setTimeout(() => resolve({ sum: 0 }), 200);
            }),
        }),
      ),
    );
    const outcome = await executor.run(call("add", { a: 1, b: 1 }), ctx);
    expect(outcome.error?.code).toBe("timeout");
    expect(handlerSignal?.aborted).toBe(true);
    expect(abortedAt).toBeTypeOf("number");
  }, 1_000);

  it("links the run signal into the handler and reports aborted", async () => {
    const controller = new AbortController();
    let handlerSignal: AbortSignal | undefined;
    const executor = new ToolExecutor(
      new ToolRegistry().register(
        addTool({
          handler: async (_args, toolCtx) => {
            handlerSignal = toolCtx.signal;
            await new Promise((resolve) => setTimeout(resolve, 200));
            return { sum: 0 };
          },
        }),
      ),
    );
    const pending = executor.run(call("add", { a: 1, b: 1 }), {
      ...ctx,
      signal: controller.signal,
    });
    controller.abort();
    const outcome = await pending;
    expect(outcome.error?.code).toBe("aborted");
    expect(handlerSignal?.aborted).toBe(true);
  }, 1_000);

  it("does not invoke the handler when the run signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const handler = vi.fn(async () => ({ sum: 3 }));
    const executor = new ToolExecutor(new ToolRegistry().register(addTool({ handler })));

    const outcome = await executor.run(call("add", { a: 1, b: 2 }), {
      ...ctx,
      signal: controller.signal,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("aborted");
    expect(handler).not.toHaveBeenCalled();
  });

  it("uses the executor default timeout when the tool has none", async () => {
    const registry = new ToolRegistry().register(
      addTool({
        handler: () => new Promise((resolve) => setTimeout(() => resolve({ sum: 0 }), 60)),
      }),
    );
    const executor = new ToolExecutor(registry, 10);
    const outcome = await executor.run(call("add", { a: 1, b: 1 }), ctx);
    expect(outcome.error?.code).toBe("timeout");
  }, 1_000);

  describe("M5 Hardening: Mutation Budget & Approval Gates", () => {
    function mutatingTool() {
      return {
        name: "delete_item",
        description: "Mutating delete action",
        mutating: true,
        schema: z.object({ id: z.string() }),
        handler: async ({ id }: { id: string }) => ({ deleted: id }),
      } satisfies ToolDef<{ id: string }>;
    }

    it("enforces mutation budget and rejects when budget is exceeded", async () => {
      const registry = new ToolRegistry().register(mutatingTool());
      const executor = new ToolExecutor(registry, {
        mutationBudget: 1,
        approvalHandler: async () => true,
      });

      // First mutating call succeeds
      const outcome1 = await executor.run(call("delete_item", { id: "item-1" }), ctx);
      expect(outcome1.ok).toBe(true);
      expect(outcome1.result).toEqual({ deleted: "item-1" });
      expect(executor.getMutationsExecuted()).toBe(1);

      // Second mutating call exceeds budget
      const outcome2 = await executor.run(call("delete_item", { id: "item-2" }), ctx);
      expect(outcome2.ok).toBe(false);
      expect(outcome2.error?.code).toBe("mutation_budget_exceeded");
      expect(outcome2.error?.message).toMatch(/Mutation budget exceeded/);
      expect(executor.getMutationsExecuted()).toBe(1);
    });

    it("allows non-mutating tools even when mutation budget is 0", async () => {
      const registry = new ToolRegistry().register(addTool()).register(mutatingTool());
      const executor = new ToolExecutor(registry, { mutationBudget: 0 });

      // Non-mutating tool succeeds
      const outcomeRead = await executor.run(call("add", { a: 2, b: 2 }), ctx);
      expect(outcomeRead.ok).toBe(true);
      expect(outcomeRead.result).toEqual({ sum: 4 });

      // Mutating tool rejected
      const outcomeMut = await executor.run(call("delete_item", { id: "item-1" }), ctx);
      expect(outcomeMut.ok).toBe(false);
      expect(outcomeMut.error?.code).toBe("mutation_budget_exceeded");
    });

    it("rejects mutating calls when approval handler denies approval", async () => {
      const registry = new ToolRegistry().register(mutatingTool());
      const onDecision = vi.fn();
      const executor = new ToolExecutor(registry, {
        approvalHandler: async (req) => {
          expect(req.toolName).toBe("delete_item");
          expect(req.arguments).toEqual({ id: "protected-item" });
          return false; // Denied
        },
        onApprovalDecision: onDecision,
      });

      const outcome = await executor.run(call("delete_item", { id: "protected-item" }), ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error?.code).toBe("approval_rejected");
      expect(outcome.error?.message).toMatch(/Approval denied/);
      expect(onDecision).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "delete_item" }),
        false,
        expect.any(String),
      );
      expect(executor.getMutationsExecuted()).toBe(0);
    });

    it("allows mutating calls when approval handler grants approval", async () => {
      const registry = new ToolRegistry().register(mutatingTool());
      const executor = new ToolExecutor(registry, {
        approvalHandler: async () => true, // Approved
      });

      const outcome = await executor.run(call("delete_item", { id: "approved-item" }), ctx);
      expect(outcome.ok).toBe(true);
      expect(outcome.result).toEqual({ deleted: "approved-item" });
      expect(executor.getMutationsExecuted()).toBe(1);
    });

    it("denies mutating calls by default when no approval handler is configured (fail closed)", async () => {
      const registry = new ToolRegistry().register(mutatingTool());
      const onDecision = vi.fn();
      const executor = new ToolExecutor(registry, {
        mutationBudget: 5,
        onApprovalDecision: onDecision,
      });

      const outcome = await executor.run(call("delete_item", { id: "no-handler" }), ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error?.code).toBe("approval_rejected");
      expect(outcome.error?.message).toMatch(/no approval handler configured/);
      expect(onDecision).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "delete_item" }),
        false,
        expect.stringMatching(/fail-closed/),
      );
      expect(executor.getMutationsExecuted()).toBe(0);
    });

    it("supports per-call context overrides for budget and approval", async () => {
      const registry = new ToolRegistry().register(mutatingTool());
      const executor = new ToolExecutor(registry); // no constructor budget

      // Disallow mutation via ctx
      const outcomeDenied = await executor.run(call("delete_item", { id: "1" }), {
        ...ctx,
        mutationBudget: 0,
      });
      expect(outcomeDenied.ok).toBe(false);
      expect(outcomeDenied.error?.code).toBe("mutation_budget_exceeded");

      // Approve via ctx
      const outcomeApproved = await executor.run(call("delete_item", { id: "2" }), {
        ...ctx,
        mutationBudget: 5,
        approvalHandler: async () => true,
      });
      expect(outcomeApproved.ok).toBe(true);
    });
  });
});
