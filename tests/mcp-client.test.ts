import { describe, expect, it, vi } from "vitest";
import { ToolExecutor } from "../src/core/tools/executor.js";
import { ToolRegistry } from "../src/core/tools/registry.js";
import {
  McpClientError,
  McpHttpClient,
  loadMcpTools,
  normalizeToolName,
  registerMcpTools,
  type McpClientLike,
  type McpToolInfo,
  type McpToolResult,
} from "../src/tools/mcp/index.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

function sseResponse(events: unknown[], init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "text/event-stream");
  const payload = events.map((e) => `event: message\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(payload, { status: 200, ...init, headers });
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
  redirect: "error" | "manual" | "follow" | undefined;
  signal: AbortSignal | null | undefined;
}

function createMockFetch(
  handler: (call: RecordedCall, req: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const recorded: RecordedCall = {
      url,
      method,
      headers,
      body,
      redirect: init?.redirect,
      signal: init?.signal,
    };
    calls.push(recorded);
    return handler(recorded, init);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function createInitializedFetch(
  handler: (call: RecordedCall, req: RequestInit | undefined) => Response | Promise<Response>,
) {
  return createMockFetch((call, req) => {
    const rpcMethod = call.body?.["method"];
    const id = call.body?.["id"];
    if (rpcMethod === "initialize") {
      return jsonResponse(
        { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } },
        { headers: { "mcp-session-id": "sess-init" } },
      );
    }
    if (rpcMethod === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    return handler(call, req);
  });
}

function createFakeMcpClient(
  tools: McpToolInfo[],
  onCall: (name: string, args: Record<string, unknown>) => McpToolResult | Promise<McpToolResult>,
): { client: McpClientLike; called: Array<{ name: string; args: Record<string, unknown> }> } {
  const called: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    called,
    client: {
      listTools: async () => tools,
      callTool: async (name, args) => {
        called.push({ name, args });
        return onCall(name, args);
      },
    },
  };
}

describe("McpHttpClient", () => {
  it("validates endpoint URL protocol and blocks non-loopback http by default", () => {
    expect(() => new McpHttpClient({ url: "ftp://example.com/mcp" })).toThrow(McpClientError);
    expect(() => new McpHttpClient({ url: "https://example.com/mcp#frag" })).toThrow(
      McpClientError,
    );
    expect(() => new McpHttpClient({ url: "http://mcp.internal.local/mcp" })).toThrow(
      /allowInsecureHttp/,
    );
    expect(() => new McpHttpClient({ url: "http://127.0.0.1:3333/mcp" })).not.toThrow();
    expect(() => new McpHttpClient({ url: "http://localhost:3333/mcp" })).not.toThrow();
    expect(
      () => new McpHttpClient({ url: "http://mcp.internal.local/mcp", allowInsecureHttp: true }),
    ).not.toThrow();
  });

  it("performs single-flight initialize handshake, sends session header, and closes cleanly", async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "DELETE") return new Response(null, { status: 204 });
      const rpcMethod = call.body?.["method"];
      const id = call.body?.["id"];
      if (rpcMethod === "initialize") {
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "chain-mcp", version: "0.12.0" },
            },
          },
          { headers: { "mcp-session-id": "sess-123" } },
        );
      }
      if (rpcMethod === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (rpcMethod === "tools/list") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { tools: [{ name: "ping" }] } });
      }
      return jsonResponse({ jsonrpc: "2.0", id, error: { code: -32601, message: "not found" } });
    });

    const client = new McpHttpClient({
      url: "https://mcp.example.com/mcp",
      bearerToken: "secret-jwt-value",
      apiKey: "eg_secretkey123456",
      fetchImpl,
    });

    const [a, b] = await Promise.all([client.initialize(), client.initialize()]);
    expect(a.sessionId).toBe("sess-123");
    expect(b.serverInfo?.name).toBe("chain-mcp");

    const tools = await client.listTools();
    expect(tools).toEqual([{ name: "ping" }]);

    // Initialize sent once, notification sent once, tools/list carries session + auth headers
    expect(calls.filter((c) => c.body?.["method"] === "initialize")).toHaveLength(1);
    expect(calls.filter((c) => c.body?.["method"] === "notifications/initialized")).toHaveLength(1);
    const listCall = calls.find((c) => c.body?.["method"] === "tools/list")!;
    expect(listCall.headers.get("mcp-session-id")).toBe("sess-123");
    expect(listCall.headers.get("authorization")).toBe("Bearer secret-jwt-value");
    expect(listCall.headers.get("x-api-key")).toBe("eg_secretkey123456");

    await client.close();
    const deleteCall = calls.find((c) => c.method === "DELETE")!;
    expect(deleteCall.headers.get("mcp-session-id")).toBe("sess-123");
  });

  it("paginates tools/list and detects pagination cycles", async () => {
    const { fetchImpl } = createMockFetch((call) => {
      const m = call.body?.["method"];
      const id = call.body?.["id"];
      if (m === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } });
      }
      if (m === "notifications/initialized") return new Response(null, { status: 202 });
      if (m === "tools/list") {
        const cursor = (call.body?.["params"] as { cursor?: string } | undefined)?.cursor;
        if (!cursor) {
          return jsonResponse({
            jsonrpc: "2.0",
            id,
            result: { tools: [{ name: "t1" }], nextCursor: "c2" },
          });
        }
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          result: { tools: [{ name: "t2" }] },
        });
      }
      return jsonResponse({ jsonrpc: "2.0", id, result: {} });
    });

    const client = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["t1", "t2"]);

    // Cycle check
    const cyclicFetch = createMockFetch((call) => {
      const m = call.body?.["method"];
      const id = call.body?.["id"];
      if (m === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } });
      }
      if (m === "notifications/initialized") return new Response(null, { status: 202 });
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: { tools: [{ name: "t1" }], nextCursor: "loop" },
      });
    });

    const cyclicClient = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      fetchImpl: cyclicFetch.fetchImpl,
    });
    await expect(cyclicClient.listTools()).rejects.toThrow(/cycle/i);
  });

  it("parses SSE responses and matches the expected JSON-RPC id", async () => {
    const { fetchImpl } = createMockFetch((call) => {
      const m = call.body?.["method"];
      const id = call.body?.["id"];
      if (m === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } });
      }
      if (m === "notifications/initialized") return new Response(null, { status: 202 });
      return sseResponse([
        { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
        {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: '{"ok":true,"count":3}' }] },
        },
      ]);
    });

    const client = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    const res = await client.callTool("count_items", {});
    expect(res.isError).toBe(false);
    expect(res.content[0]?.text).toBe('{"ok":true,"count":3}');
  });

  it("redacts secrets in HTTP and RPC errors and enforces maxResponseBytes", async () => {
    const { fetchImpl } = createMockFetch((call) => {
      const m = call.body?.["method"];
      if (m === "initialize") {
        return new Response("Denied for Authorization: Bearer super-secret-tok", { status: 401 });
      }
      return new Response("ok");
    });

    const client = new McpHttpClient({ url: "https://mcp.example.com/mcp", fetchImpl });
    await expect(client.initialize()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(McpClientError);
      const e = err as McpClientError;
      expect(e.kind).toBe("auth");
      expect(e.status).toBe(401);
      expect(e.message).not.toContain("super-secret-tok");
      expect(e.message).toContain("[REDACTED]");
      return true;
    });

    const bigFetch = createMockFetch((call) => {
      const m = call.body?.["method"];
      const id = call.body?.["id"];
      if (m === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } });
      }
      if (m === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response("x".repeat(2048), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const tinyClient = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      maxResponseBytes: 256,
      fetchImpl: bigFetch.fetchImpl,
    });
    await expect(tinyClient.listTools()).rejects.toSatisfy((err: unknown) => {
      expect((err as McpClientError).kind).toBe("response_too_large");
      return true;
    });
  });

  it("maps AbortError cleanly to McpClientError(aborted) and does not fetch for pre-aborted signals", async () => {
    const controller = new AbortController();
    controller.abort();

    const { fetchImpl, calls } = createMockFetch((_call, req) => {
      if (req?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } });
    });

    const client = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    await expect(client.initialize(controller.signal)).rejects.toSatisfy(
      (e: unknown) => (e as McpClientError).kind === "aborted",
    );
    expect(calls).toHaveLength(0);

    // Pre-aborted listTools/callTool also short-circuit before initialize fetch.
    await expect(client.listTools(controller.signal)).rejects.toSatisfy(
      (e: unknown) => (e as McpClientError).kind === "aborted",
    );
    expect(calls).toHaveLength(0);
  });

  it("validates config options, URL userinfo, redirect policy, and header precedence", async () => {
    expect(() => new McpHttpClient({ url: "not a url" })).toThrow(/Invalid MCP endpoint URL/);
    expect(() => new McpHttpClient({ url: "https://user:pass@example.com/mcp" })).toThrow(
      /userinfo/i,
    );
    expect(() => new McpHttpClient({ url: "https://example.com/mcp", timeoutMs: 0 })).toThrow(
      /timeoutMs/,
    );
    expect(() => new McpHttpClient({ url: "https://example.com/mcp", maxListPages: -1 })).toThrow(
      /maxListPages/,
    );
    expect(
      () =>
        new McpHttpClient({
          url: "https://example.com/mcp",
          redirect: "bogus" as "error",
        }),
    ).toThrow(/redirect/i);
    expect(
      () =>
        new McpHttpClient({
          url: "https://example.com/mcp",
          apiKey: "k",
          apiKeyHeader: "   ",
        }),
    ).toThrow(/apiKeyHeader/);

    const { fetchImpl, calls } = createMockFetch((call) => {
      const id = call.body?.["id"];
      if (call.body?.["method"] === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } });
      }
      return new Response(null, { status: 202 });
    });
    const client = new McpHttpClient({
      url: "https://mcp.example.com/mcp",
      headers: { authorization: "Bearer old", "x-api-key": "old-key", "X-Custom": "v" },
      bearerToken: "new-jwt",
      apiKey: "new-key",
      redirect: "manual",
      fetchImpl,
    });
    await client.initialize();
    const initCall = calls[0]!;
    expect(initCall.redirect).toBe("manual");
    expect(initCall.headers.get("authorization")).toBe("Bearer new-jwt");
    expect(initCall.headers.get("x-api-key")).toBe("new-key");
    expect(initCall.headers.get("x-custom")).toBe("v");
    // Default redirect policy is error.
    const defaultClient = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    await defaultClient.initialize();
    expect(calls[calls.length - 1]!.redirect).toBe("error");
  });

  it("validates JSON-RPC 2.0 envelopes, matching ids, and result/error presence", async () => {
    const make = (responseFactory: (id: unknown) => Response) => {
      const { fetchImpl } = createInitializedFetch((call) => responseFactory(call.body?.["id"]));
      return new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    };

    const wrongId = make((id) =>
      jsonResponse({ jsonrpc: "2.0", id: Number(id) + 999, result: {} }),
    );
    await expect(wrongId.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/id mismatch/i),
    });

    const wrongVersion = make((id) => jsonResponse({ jsonrpc: "1.0", id, result: {} }));
    await expect(wrongVersion.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/JSON-RPC 2\.0/),
    });

    const missingResult = make((id) => jsonResponse({ jsonrpc: "2.0", id }));
    await expect(missingResult.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/missing result\/error/i),
    });

    const arrayBody = make(() => jsonResponse([{ jsonrpc: "2.0", id: 1, result: {} }]));
    await expect(arrayBody.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/JSON-RPC object/),
    });

    const badJson = make(() => new Response("{not-json", { status: 200 }));
    await expect(badJson.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/not valid JSON/),
    });
  });

  it("rejects mismatched SSE ids, ignores notifications/malformed events, and requires a matching response", async () => {
    const rawSse = (lines: string[]) =>
      new Response(lines.join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const { fetchImpl } = createInitializedFetch((call) => {
      const id = call.body?.["id"];
      return rawSse([
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n',
        "data: not-json\n\n",
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: Number(id) + 1, result: { content: [] } })}\n\n`,
      ]);
    });
    const mismatch = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    await expect(mismatch.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/id mismatch/i),
    });

    const { fetchImpl: notifyOnlyFetch } = createInitializedFetch(() =>
      rawSse([
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n',
      ]),
    );
    const notifyOnly = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      fetchImpl: notifyOnlyFetch,
    });
    await expect(notifyOnly.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/no matching JSON-RPC response/i),
    });

    // Malformed SSE event is skipped; matching response still returns.
    const { fetchImpl: mixedFetch } = createInitializedFetch((call) => {
      const id = call.body?.["id"];
      return rawSse([
        "data: not-json\n\n",
        `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } })}\n\n`,
      ]);
    });
    const mixed = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl: mixedFetch });
    expect(await mixed.callTool("ping", {})).toMatchObject({
      content: [{ type: "text", text: "ok" }],
    });
  });

  it("retries initialize after notification failure, tears down stale session, and close is terminal", async () => {
    let initCount = 0;
    let notifCount = 0;
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "DELETE") return new Response(null, { status: 204 });
      const m = call.body?.["method"];
      const id = call.body?.["id"];
      if (m === "initialize") {
        initCount++;
        return jsonResponse(
          { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } },
          { headers: { "mcp-session-id": `sess-${initCount}` } },
        );
      }
      if (m === "notifications/initialized") {
        notifCount++;
        return notifCount === 1
          ? new Response("notification denied", { status: 401 })
          : new Response(null, { status: 202 });
      }
      return jsonResponse({ jsonrpc: "2.0", id, result: {} });
    });
    const client = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });

    await expect(client.initialize()).rejects.toMatchObject({ kind: "auth", status: 401 });
    expect(client.getSessionMetadata()).toEqual({});
    // Stale session from the failed handshake is torn down.
    expect(
      calls.some((c) => c.method === "DELETE" && c.headers.get("mcp-session-id") === "sess-1"),
    ).toBe(true);

    const meta = await client.initialize();
    expect(meta.sessionId).toBe("sess-2");
    expect(initCount).toBe(2);

    await client.close();
    const deletesBefore = calls.filter((c) => c.method === "DELETE").length;
    expect(deletesBefore).toBe(2);
    await client.close();
    expect(calls.filter((c) => c.method === "DELETE").length).toBe(2);

    await expect(client.initialize()).rejects.toMatchObject({ kind: "closed" });
    await expect(client.listTools()).rejects.toMatchObject({ kind: "closed" });
    await expect(client.callTool("ping", {})).rejects.toMatchObject({ kind: "closed" });
  });

  it("enforces per-request timeout and maps body read abort/network errors; cancels oversized body", async () => {
    const hangingFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    }) as unknown as typeof fetch;
    const timedOut = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      timeoutMs: 5,
      fetchImpl: hangingFetch,
    });
    await expect(timedOut.initialize()).rejects.toMatchObject({ kind: "timeout" });

    const { fetchImpl: bodyAbortFetch } = createInitializedFetch(() => {
      const stream = new ReadableStream({
        pull(controller) {
          controller.error(new DOMException("Aborted", "AbortError"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    const bodyAbort = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      fetchImpl: bodyAbortFetch,
    });
    await expect(bodyAbort.callTool("ping", {})).rejects.toMatchObject({ kind: "aborted" });

    const { fetchImpl: bodyNetFetch } = createInitializedFetch(() => {
      const stream = new ReadableStream({
        pull(controller) {
          controller.error(new Error("socket reset Bearer super-secret"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    });
    const bodyNet = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      fetchImpl: bodyNetFetch,
    });
    const netErr = await bodyNet.callTool("ping", {}).catch((err: unknown) => err);
    expect(netErr).toBeInstanceOf(McpClientError);
    expect((netErr as McpClientError).kind).toBe("network");
    expect((netErr as Error).message).not.toContain("super-secret");

    let cancelled = false;
    const declaredTooLarge = createInitializedFetch(() => {
      const stream = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json", "content-length": "99999" },
      });
    });
    const tooLarge = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      maxResponseBytes: 128,
      fetchImpl: declaredTooLarge.fetchImpl,
    });
    await expect(tooLarge.callTool("ping", {})).rejects.toMatchObject({
      kind: "response_too_large",
    });
    expect(cancelled).toBe(true);
  });

  it("validates tools/list entries, pagination cap, and tools/call result shape", async () => {
    const listWith = (result: unknown) => {
      const { fetchImpl } = createInitializedFetch((call) =>
        jsonResponse({ jsonrpc: "2.0", id: call.body?.["id"], result }),
      );
      return new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    };
    await expect(listWith({ tools: "nope" }).listTools()).rejects.toMatchObject({
      kind: "protocol",
    });
    await expect(listWith({ tools: [{ name: "" }] }).listTools()).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/non-empty string 'name'/),
    });
    await expect(
      listWith({ tools: [{ name: "t", description: 42 }] }).listTools(),
    ).rejects.toMatchObject({ kind: "protocol", message: expect.stringMatching(/description/) });
    await expect(
      listWith({ tools: [{ name: "t", inputSchema: "bad" }] }).listTools(),
    ).rejects.toMatchObject({ kind: "protocol", message: expect.stringMatching(/inputSchema/) });

    const pageCap = listWith({ tools: [{ name: "t" }], nextCursor: "next" });
    const capped = new McpHttpClient({
      url: "http://127.0.0.1:3333/mcp",
      maxListPages: 1,
      fetchImpl: (() => {
        const { fetchImpl } = createInitializedFetch((call) =>
          jsonResponse({
            jsonrpc: "2.0",
            id: call.body?.["id"],
            result: { tools: [{ name: "t" }], nextCursor: "next" },
          }),
        );
        return fetchImpl;
      })(),
    });
    await expect(capped.listTools()).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/maxListPages/),
    });
    await expect(pageCap.listTools()).rejects.toMatchObject({ kind: "protocol" }); // cycle on page 2/20? cursor next repeats -> cycle? mocked same cursor
  });

  it("rejects malformed tools/call content and redacts McpClientError messages at construction", async () => {
    const { fetchImpl } = createInitializedFetch((call) =>
      jsonResponse({
        jsonrpc: "2.0",
        id: call.body?.["id"],
        result: { content: "not-an-array" },
      }),
    );
    const client = new McpHttpClient({ url: "http://127.0.0.1:3333/mcp", fetchImpl });
    await expect(client.callTool("ping", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/content array/),
    });

    const err = new McpClientError({
      kind: "config",
      message: "Authorization: Bearer super-secret-value",
    });
    expect(err.message).not.toContain("super-secret-value");
    expect(err.message).toContain("[REDACTED]");
  });
});

describe("loadMcpTools / registerMcpTools", () => {
  it("fails closed: defaults all MCP tools to mutating: true unless explicitly allowlisted", async () => {
    const { client, called } = createFakeMcpClient(
      [
        {
          name: "list_leases",
          description: "List leases",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: "delete_lease",
          description: "Delete lease",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      ],
      () => ({ content: [{ type: "text", text: '{"leases":[]}' }] }),
    );

    const registry = new ToolRegistry();
    // Default trustServerAnnotations is false -> even readOnlyHint: true stays mutating!
    await registerMcpTools(registry, client, { prefix: "nx_" });

    expect(registry.get("nx_list_leases")?.mutating).toBe(true);
    expect(registry.get("nx_delete_lease")?.mutating).toBe(true);

    const executor = new ToolExecutor(registry); // no approvalHandler -> fail-closed
    const outcome = await executor.run(
      { id: "c1", type: "function", function: { name: "nx_list_leases", arguments: "{}" } },
      { runId: "r1" },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("approval_rejected");
    expect(called).toHaveLength(0);
  });

  it("enforces classification precedence (mutatingTools > classifyTool > readOnlyTools > annotations)", async () => {
    const { client } = createFakeMcpClient(
      [
        { name: "forced_mut", annotations: { readOnlyHint: true } },
        { name: "classified_ro", annotations: { destructiveHint: true } },
        { name: "listed_ro" },
        { name: "hint_ro", annotations: { readOnlyHint: true } },
        { name: "hint_destructive", annotations: { readOnlyHint: true, destructiveHint: true } },
        { name: "blocked" },
      ],
      () => ({ content: [{ type: "text", text: "ok" }] }),
    );

    const tools = await loadMcpTools(client, {
      denyTools: ["blocked"],
      mutatingTools: ["forced_mut"],
      readOnlyTools: ["forced_mut", "listed_ro"],
      classifyTool: (t) => (t.name === "classified_ro" ? "read_only" : undefined),
      trustServerAnnotations: true,
    });

    const byName = new Map(tools.map((t) => [t.name, t.mutating]));
    expect(byName.has("blocked")).toBe(false);
    expect(byName.get("forced_mut")).toBe(true);
    expect(byName.get("classified_ro")).toBe(false);
    expect(byName.get("listed_ro")).toBe(false);
    expect(byName.get("hint_ro")).toBe(false);
    expect(byName.get("hint_destructive")).toBe(true);
  });

  it("validates required top-level args, enforces mutation budgets, unwraps JSON/structuredContent, and redacts isError", async () => {
    const { client, called } = createFakeMcpClient(
      [
        {
          name: "get_tenant",
          description: "Fetch tenant record",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
        {
          name: "create_ticket",
          description: "Open ticket",
          inputSchema: { type: "object", properties: { title: { type: "string" } } },
        },
        {
          name: "fail_tool",
          description: "Always fails",
        },
      ],
      (name) => {
        if (name === "get_tenant") {
          return { content: [], structuredContent: { id: "t1", name: "Acme" } };
        }
        if (name === "create_ticket") {
          return { content: [{ type: "text", text: '{"ticketId":"tk-1"}' }] };
        }
        return {
          isError: true,
          content: [{ type: "text", text: "Upstream failed with key sk-1234567890abcdef" }],
        };
      },
    );

    const registry = new ToolRegistry();
    await registerMcpTools(registry, client, {
      readOnlyTools: ["get_tenant", "fail_tool"],
    });

    // OpenAI tool definition preserves server inputSchema verbatim
    const openaiTools = registry.toOpenAI();
    const getTenantDef = openaiTools.find((t) => t.function.name === "get_tenant")!;
    expect(getTenantDef.function.parameters).toEqual({
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    });

    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    // Missing required arg rejected locally
    const missing = await executor.run(
      { id: "c1", type: "function", function: { name: "get_tenant", arguments: "{}" } },
      { runId: "r1" },
    );
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe("invalid_arguments");
    expect(called).toHaveLength(0);

    // Valid read returns structuredContent
    const okRead = await executor.run(
      { id: "c2", type: "function", function: { name: "get_tenant", arguments: '{"id":"t1"}' } },
      { runId: "r1" },
    );
    expect(okRead).toMatchObject({ ok: true, result: { id: "t1", name: "Acme" } });

    // First mutating call approved and parses JSON text block
    const mut1 = await executor.run(
      {
        id: "c3",
        type: "function",
        function: { name: "create_ticket", arguments: '{"title":"Leak"}' },
      },
      { runId: "r1" },
    );
    expect(mut1).toMatchObject({ ok: true, result: { ticketId: "tk-1" } });

    // Second mutating call hits mutationBudget
    const mut2 = await executor.run(
      {
        id: "c4",
        type: "function",
        function: { name: "create_ticket", arguments: '{"title":"Leak2"}' },
      },
      { runId: "r1" },
    );
    expect(mut2.ok).toBe(false);
    expect(mut2.error?.code).toBe("mutation_budget_exceeded");

    // isError result becomes redacted tool_error without throwing
    const errCall = await executor.run(
      { id: "c5", type: "function", function: { name: "fail_tool", arguments: "{}" } },
      { runId: "r1" },
    );
    expect(errCall.ok).toBe(false);
    expect(errCall.error?.code).toBe("tool_error");
    expect(errCall.error?.message).not.toContain("sk-1234567890abcdef");
    expect(errCall.error?.message).toContain("[REDACTED]");
  });

  it("normalizes long/special tool names deterministically and throws on collisions", async () => {
    const a = normalizeToolName("namespace.very/long/tool/name/".repeat(4) + "alpha", "cm_");
    const b = normalizeToolName("namespace.very/long/tool/name/".repeat(4) + "beta", "cm_");
    expect(a.length).toBeLessThanOrEqual(64);
    expect(b.length).toBeLessThanOrEqual(64);
    expect(a).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(a).not.toBe(b);

    const { client } = createFakeMcpClient([{ name: "a.b" }, { name: "a/b" }], () => ({
      content: [],
    }));
    await expect(loadMcpTools(client)).rejects.toThrow(/collision/i);
  });

  it("supports allowTools/classifyTool deny, safe descriptions/timeouts, and strict schema validation", async () => {
    const { client } = createFakeMcpClient(
      [
        {
          name: "allowed_read",
          description: 42 as unknown as string,
          inputSchema: { type: "object" },
        },
        { name: "denied_by_classifier" },
        { name: "filtered_out" },
      ],
      () => ({ content: [{ type: "text", text: "plain result" }] }),
    );

    const tools = await loadMcpTools(client, {
      allowTools: ["allowed_read", "denied_by_classifier"],
      classifyTool: (t) => (t.name === "denied_by_classifier" ? "deny" : undefined),
      readOnlyTools: ["allowed_read"],
      timeoutMs: 1234,
    });
    expect(tools.map((t) => t.name)).toEqual(["allowed_read"]);
    expect(tools[0]!.mutating).toBe(false);
    expect(tools[0]!.description).toBe("MCP tool allowed_read");
    expect(tools[0]!.timeoutMs).toBe(1234);

    // Required keys check uses own properties (prototype keys do not satisfy it).
    const { client: protoClient } = createFakeMcpClient(
      [
        {
          name: "proto_required",
          inputSchema: {
            type: "object",
            properties: { toString: { type: "string" } },
            required: ["toString"],
          },
        },
      ],
      () => ({ content: [] }),
    );
    const registry = new ToolRegistry();
    await registerMcpTools(registry, protoClient, { readOnlyTools: ["proto_required"] });
    const executor = new ToolExecutor(registry);
    const outcome = await executor.run(
      { id: "c", type: "function", function: { name: "proto_required", arguments: "{}" } },
      { runId: "r" },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");

    // Non-object schemas are rejected; non-object raw schemas fall back safely.
    const { client: arraySchemaClient } = createFakeMcpClient(
      [
        {
          name: "array_schema",
          inputSchema: { type: "array" },
        },
      ],
      () => ({ content: [] }),
    );
    await expect(loadMcpTools(arraySchemaClient)).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/must describe an object/),
    });
    const { client: nonObjectSchemaClient } = createFakeMcpClient(
      [
        {
          name: "loose_schema",
          inputSchema: "not-an-object" as unknown as Record<string, unknown>,
        },
      ],
      () => ({ content: [] }),
    );
    const loose = await loadMcpTools(nonObjectSchemaClient);
    expect(loose[0]!.parameters).toEqual({ type: "object", properties: {} });

    // Empty/blank tool names are protocol errors.
    const { client: emptyNameClient } = createFakeMcpClient([{ name: "   " }], () => ({
      content: [],
    }));
    await expect(loadMcpTools(emptyNameClient)).rejects.toMatchObject({ kind: "protocol" });
  });

  it("preflights registry collisions atomically and handles multi-block/plain results", async () => {
    const { client } = createFakeMcpClient(
      [
        { name: "a", description: "A" },
        { name: "b", description: "B" },
      ],
      () => ({
        content: [
          { type: "text", text: "line1" },
          { type: "text", text: "line2" },
        ],
      }),
    );
    const registry = new ToolRegistry();
    await registerMcpTools(registry, client, { readOnlyTools: ["a", "b"] });

    const { client: collideClient } = createFakeMcpClient([{ name: "a" }, { name: "c" }], () => ({
      content: [],
    }));
    await expect(registerMcpTools(registry, collideClient)).rejects.toThrow(/collision/i);
    // Preflight prevented partial registration of "c".
    expect(registry.get("c")).toBeUndefined();

    const executor = new ToolExecutor(registry);
    const multi = await executor.run(
      { id: "1", type: "function", function: { name: "a", arguments: "{}" } },
      { runId: "r" },
    );
    expect(multi.ok).toBe(true);
    expect(multi.result).toEqual({
      content: [
        { type: "text", text: "line1" },
        { type: "text", text: "line2" },
      ],
    });
  });
});
