/**
 * Minimal, zero-dependency MCP Streamable HTTP client (docs/mcp-client-spec.md).
 *
 * Implements the subset required by Agent Forge agents to talk to `chain-mcp`:
 * `initialize`, `notifications/initialized`, paginated `tools/list`, `tools/call`,
 * and best-effort `DELETE` session teardown. Supports both `application/json`
 * and `text/event-stream` (SSE) responses with strict byte caps and redaction.
 */
import { redactText } from "../../core/redact.js";
import {
  McpClientError,
  type FetchLike,
  type McpClientLike,
  type McpContentBlock,
  type McpHttpClientOptions,
  type McpServerMetadata,
  type McpToolInfo,
  type McpToolResult,
} from "./types.js";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_CLIENT_NAME = "agent-forge";
const DEFAULT_CLIENT_VERSION = "0.1.0";
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
const DEFAULT_MAX_LIST_PAGES = 20;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ERROR_SNIPPET = 512;
const ALLOWED_REDIRECT_MODES = new Set(["error", "manual", "follow"]);

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface RequestScope {
  signal: AbortSignal;
  timedOut: () => boolean;
  callerAborted: () => boolean;
  cleanup: () => void;
}

export class McpHttpClient implements McpClientLike {
  private readonly url: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly protocolVersion: string;
  private readonly maxResponseBytes: number;
  private readonly maxListPages: number;
  private readonly timeoutMs: number;
  private readonly redirectMode: "error" | "manual" | "follow";
  private readonly fetchImpl: FetchLike;

  private sessionId?: string;
  private serverMetadata: McpServerMetadata = {};
  private initPromise?: Promise<McpServerMetadata>;
  private nextId = 1;
  private closed = false;

  constructor(options: McpHttpClientOptions) {
    this.url = validateEndpointUrl(options.url, options.allowInsecureHttp ?? false);
    this.clientName = options.clientName ?? DEFAULT_CLIENT_NAME;
    this.clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION;
    this.protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    this.maxResponseBytes = positiveInt(
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      "maxResponseBytes",
    );
    this.maxListPages = positiveInt(options.maxListPages ?? DEFAULT_MAX_LIST_PAGES, "maxListPages");
    this.timeoutMs = positiveInt(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs");

    const redirect = options.redirect ?? "error";
    if (!ALLOWED_REDIRECT_MODES.has(redirect)) {
      throw new McpClientError({
        kind: "config",
        message: `Invalid MCP redirect policy "${String(redirect)}"`,
      });
    }
    this.redirectMode = redirect as "error" | "manual" | "follow";

    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new McpClientError({
        kind: "config",
        message: "No fetch implementation available for McpHttpClient",
      });
    }
    // Bind global fetch so browser/WebView implementations don't throw
    // "Illegal invocation" when called as a method.
    this.fetchImpl =
      typeof options.fetchImpl === "function"
        ? options.fetchImpl
        : (globalThis.fetch.bind(globalThis) as FetchLike);

    const headerMap = new Map<string, { name: string; value: string }>();
    const setHeader = (name: string, value: string): void => {
      const key = name.toLowerCase();
      const existing = headerMap.get(key);
      headerMap.set(key, { name: existing?.name ?? name, value });
    };
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      setHeader(name, String(value));
    }
    if (options.bearerToken) {
      setHeader("Authorization", `Bearer ${options.bearerToken}`);
    }
    if (options.apiKey) {
      const apiKeyHeader = (options.apiKeyHeader ?? "X-API-Key").trim();
      if (!apiKeyHeader) {
        throw new McpClientError({ kind: "config", message: "apiKeyHeader must not be empty" });
      }
      setHeader(apiKeyHeader, options.apiKey);
    }
    this.baseHeaders = Object.fromEntries(
      Array.from(headerMap.values()).map(({ name, value }) => [name, value]),
    );
  }

  getSessionMetadata(): McpServerMetadata {
    return { ...this.serverMetadata };
  }

  /** Perform the MCP `initialize` handshake once (single-flight). */
  async initialize(signal?: AbortSignal): Promise<McpServerMetadata> {
    this.assertOpen();
    if (signal?.aborted) {
      throw new McpClientError({ kind: "aborted", message: 'MCP "initialize" aborted' });
    }
    if (this.serverMetadata.protocolVersion !== undefined) {
      return this.getSessionMetadata();
    }
    if (!this.initPromise) {
      this.initPromise = this.performInitialize().catch(async (err) => {
        const staleSession = this.sessionId;
        this.initPromise = undefined;
        this.sessionId = undefined;
        this.serverMetadata = {};
        // Tear down any session created before a failed notification handshake.
        if (staleSession) await this.sendTeardown(staleSession);
        throw err;
      });
    }
    return this.waitForInit(this.initPromise, signal);
  }

  /** List all available tools, following `nextCursor` pagination with cycle checks. */
  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    this.assertOpen();
    await this.initialize(signal);

    const tools: McpToolInfo[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < this.maxListPages; page++) {
      const params: Record<string, unknown> = cursor ? { cursor } : {};
      const result = (await this.rpcRequest("tools/list", params, signal)) as
        { tools?: unknown; nextCursor?: unknown } | undefined;

      if (!result || typeof result !== "object" || !Array.isArray(result.tools)) {
        throw new McpClientError({
          kind: "protocol",
          message: "MCP tools/list response missing 'tools' array",
        });
      }

      for (const item of result.tools) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof (item as McpToolInfo).name !== "string" ||
          (item as McpToolInfo).name.trim().length === 0
        ) {
          throw new McpClientError({
            kind: "protocol",
            message: "MCP tools/list returned an entry without a non-empty string 'name'",
          });
        }
        const tool = item as McpToolInfo;
        if (tool.description !== undefined && typeof tool.description !== "string") {
          throw new McpClientError({
            kind: "protocol",
            message: `MCP tools/list entry "${tool.name}" has a non-string description`,
          });
        }
        if (
          tool.inputSchema !== undefined &&
          (tool.inputSchema === null ||
            typeof tool.inputSchema !== "object" ||
            Array.isArray(tool.inputSchema))
        ) {
          throw new McpClientError({
            kind: "protocol",
            message: `MCP tools/list entry "${tool.name}" has a non-object inputSchema`,
          });
        }
        tools.push(tool);
      }

      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return tools;
      }

      if (seenCursors.has(result.nextCursor)) {
        throw new McpClientError({
          kind: "protocol",
          message: "MCP tools/list pagination cycle detected",
        });
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }

    throw new McpClientError({
      kind: "protocol",
      message: `MCP tools/list exceeded maxListPages (${this.maxListPages})`,
    });
  }

  /** Invoke a single MCP tool via `tools/call`. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    this.assertOpen();
    await this.initialize(signal);

    const result = (await this.rpcRequest("tools/call", { name, arguments: args }, signal)) as
      | {
          content?: unknown;
          structuredContent?: unknown;
          isError?: unknown;
        }
      | undefined;

    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new McpClientError({
        kind: "protocol",
        message: `MCP tools/call for "${name}" returned a non-object result`,
      });
    }
    if (!Array.isArray(result.content)) {
      throw new McpClientError({
        kind: "protocol",
        message: `MCP tools/call for "${name}" returned a result without a content array`,
      });
    }

    const content: McpContentBlock[] = result.content.filter(
      (b): b is McpContentBlock => !!b && typeof b === "object" && typeof b.type === "string",
    );

    const out: McpToolResult = {
      content,
      isError: result.isError === true,
    };

    if (
      result.structuredContent &&
      typeof result.structuredContent === "object" &&
      !Array.isArray(result.structuredContent)
    ) {
      out.structuredContent = result.structuredContent as Record<string, unknown>;
    }

    return out;
  }

  /** Best-effort session teardown (`DELETE` with `mcp-session-id`). Closed is terminal. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sid = this.sessionId;
    this.sessionId = undefined;
    this.initPromise = undefined;
    this.serverMetadata = {};
    if (sid) await this.sendTeardown(sid);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new McpClientError({ kind: "closed", message: "MCP client is closed" });
    }
  }

  private async waitForInit(
    promise: Promise<McpServerMetadata>,
    signal?: AbortSignal,
  ): Promise<McpServerMetadata> {
    if (!signal) return promise;
    if (signal.aborted) {
      void promise.catch(() => {});
      throw new McpClientError({ kind: "aborted", message: 'MCP "initialize" aborted' });
    }
    return new Promise((resolve, reject) => {
      const onAbort = () =>
        reject(new McpClientError({ kind: "aborted", message: 'MCP "initialize" aborted' }));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async performInitialize(): Promise<McpServerMetadata> {
    const res = (await this.rpcRequest("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: {
        name: this.clientName,
        version: this.clientVersion,
      },
    })) as
      | {
          protocolVersion?: string;
          serverInfo?: { name?: string; version?: string };
        }
      | undefined;

    const protocolVersion =
      typeof res?.protocolVersion === "string" && res.protocolVersion.length > 0
        ? res.protocolVersion
        : this.protocolVersion;

    // MCP Streamable HTTP requires `notifications/initialized` after initialize.
    // Publish session metadata only after it succeeds so a failed handshake is
    // retried instead of looking initialized.
    await this.sendNotification("notifications/initialized");
    if (this.closed) {
      throw new McpClientError({
        kind: "closed",
        message: "MCP client closed during initialize",
      });
    }

    this.serverMetadata = {
      protocolVersion,
      serverInfo: res?.serverInfo,
      sessionId: this.sessionId,
    };
    return this.getSessionMetadata();
  }

  private async sendNotification(method: string): Promise<void> {
    this.assertOpen();
    const headers: Record<string, string> = {
      ...this.baseHeaders,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;

    const scope = createRequestScope(undefined, this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method }),
        signal: scope.signal,
        redirect: this.redirectMode,
      });

      if (!res.ok && res.status !== 202 && res.status !== 204) {
        const snippet = await readSafeSnippet(res, this.maxResponseBytes);
        throw new McpClientError({
          kind: res.status === 401 || res.status === 403 ? "auth" : "http",
          status: res.status,
          message: `MCP notification "${method}" failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
        });
      }
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      throw wrapRequestError(err, method, scope, this.timeoutMs);
    } finally {
      scope.cleanup();
    }
  }

  private async rpcRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.assertOpen();
    if (signal?.aborted) {
      throw new McpClientError({ kind: "aborted", message: `MCP "${method}" aborted` });
    }

    const id = this.nextId++;
    const headers: Record<string, string> = {
      ...this.baseHeaders,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;

    const scope = createRequestScope(signal, this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: scope.signal,
        redirect: this.redirectMode,
      });

      const returnedSession = res.headers.get("mcp-session-id");
      if (this.closed) {
        if (returnedSession) await this.sendTeardown(returnedSession);
        throw new McpClientError({ kind: "closed", message: "MCP client is closed" });
      }
      if (returnedSession && !this.sessionId) {
        this.sessionId = returnedSession;
      }

      if (!res.ok) {
        const snippet = await readSafeSnippet(res, this.maxResponseBytes);
        throw new McpClientError({
          kind: res.status === 401 || res.status === 403 ? "auth" : "http",
          status: res.status,
          message: `MCP "${method}" failed with HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
        });
      }

      const body = await readBoundedText(res, this.maxResponseBytes);
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const rpc = contentType.includes("text/event-stream")
        ? parseSseJsonRpc(body, id)
        : parseJsonRpc(body, id);

      if (rpc.error) {
        throw new McpClientError({
          kind: "rpc",
          rpcCode: rpc.error.code,
          message: `MCP "${method}" RPC error${rpc.error.code !== undefined ? ` (${rpc.error.code})` : ""}: ${rpc.error.message ?? "unknown error"}`,
        });
      }

      return rpc.result;
    } catch (err) {
      throw wrapRequestError(err, method, scope, this.timeoutMs);
    } finally {
      scope.cleanup();
    }
  }

  private async sendTeardown(sessionId: string): Promise<void> {
    const scope = createRequestScope(undefined, this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url, {
        method: "DELETE",
        headers: {
          ...this.baseHeaders,
          "mcp-session-id": sessionId,
        },
        signal: scope.signal,
        redirect: this.redirectMode,
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // Teardown is best-effort; callers shouldn't crash while shutting down.
    } finally {
      scope.cleanup();
    }
  }
}

function createRequestScope(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): RequestScope {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () =>
    controller.abort(callerSignal?.reason ?? new DOMException("Aborted", "AbortError"));

  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("Timeout", "TimeoutError"));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    callerAborted: () => Boolean(callerSignal?.aborted),
    cleanup: () => {
      if (timer) clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function wrapRequestError(
  err: unknown,
  method: string,
  scope: RequestScope,
  timeoutMs: number,
): McpClientError {
  if (err instanceof McpClientError) return err;
  if (err instanceof Error && (err.name === "TimeoutError" || scope.timedOut())) {
    return new McpClientError({
      kind: "timeout",
      message: `MCP "${method}" timed out after ${timeoutMs}ms`,
      cause: err,
    });
  }
  if (scope.callerAborted() || (err instanceof Error && err.name === "AbortError")) {
    return new McpClientError({
      kind: "aborted",
      message: `MCP "${method}" aborted`,
      cause: err,
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new McpClientError({
    kind: "network",
    message: `MCP "${method}" network error: ${redactText(msg)}`,
    cause: err,
  });
}

function validateEndpointUrl(raw: string, allowInsecureHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new McpClientError({
      kind: "config",
      message: "Invalid MCP endpoint URL",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new McpClientError({
      kind: "config",
      message: `Unsupported MCP endpoint protocol "${parsed.protocol}" (expected http: or https:)`,
    });
  }
  if (parsed.username || parsed.password) {
    throw new McpClientError({
      kind: "config",
      message: "MCP endpoint URL must not include userinfo credentials; use headers/auth fields",
    });
  }
  if (parsed.hash) {
    throw new McpClientError({
      kind: "config",
      message: "MCP endpoint URL must not include a fragment",
    });
  }
  if (parsed.protocol === "http:" && !allowInsecureHttp && !isLoopbackHost(parsed.hostname)) {
    throw new McpClientError({
      kind: "config",
      message: `Refusing insecure http:// MCP endpoint "${parsed.hostname}" without allowInsecureHttp: true`,
    });
  }
  return parsed.toString();
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function positiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new McpClientError({
      kind: "config",
      message: `${field} must be a positive integer`,
    });
  }
  return value;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const declared = res.headers.get("content-length");
  if (declared) {
    const len = Number(declared);
    if (Number.isFinite(len) && len > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new McpClientError({
        kind: "response_too_large",
        message: `MCP response (${len} bytes) exceeds maxResponseBytes (${maxBytes})`,
      });
    }
  }

  if (!res.body) {
    const text = await res.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > maxBytes) {
      throw new McpClientError({
        kind: "response_too_large",
        message: `MCP response (${bytes} bytes) exceeds maxResponseBytes (${maxBytes})`,
      });
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new McpClientError({
          kind: "response_too_large",
          message: `MCP response exceeded maxResponseBytes (${maxBytes})`,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

async function readSafeSnippet(res: Response, maxBytes: number): Promise<string> {
  try {
    const raw = await readBoundedText(res, Math.min(maxBytes, 16_384));
    return raw.trim().slice(0, MAX_ERROR_SNIPPET);
  } catch {
    return "";
  }
}

function parseJsonRpcEnvelope(body: string): JsonRpcResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new McpClientError({
      kind: "protocol",
      message: "MCP response body is not valid JSON",
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpClientError({
      kind: "protocol",
      message: "MCP response must be a JSON-RPC object",
    });
  }
  const rpc = parsed as JsonRpcResponse;
  if (rpc.jsonrpc !== "2.0") {
    throw new McpClientError({
      kind: "protocol",
      message: "MCP response is not JSON-RPC 2.0",
    });
  }
  return rpc;
}

function validateMatchingResponse(
  rpc: JsonRpcResponse,
  expectedId: number | string,
): JsonRpcResponse {
  if (rpc.id !== expectedId) {
    throw new McpClientError({
      kind: "protocol",
      message: `MCP response id mismatch (expected ${expectedId}, got ${String(rpc.id)})`,
    });
  }
  if (rpc.result === undefined && rpc.error === undefined) {
    throw new McpClientError({
      kind: "protocol",
      message: "MCP response missing result/error",
    });
  }
  return rpc;
}

function parseJsonRpc(body: string, expectedId: number | string): JsonRpcResponse {
  return validateMatchingResponse(parseJsonRpcEnvelope(body), expectedId);
}

function parseSseJsonRpc(body: string, expectedId: number): JsonRpcResponse {
  const events = body.split(/\r?\n\r?\n/);
  let sawMismatchedResponse = false;

  for (const event of events) {
    const dataLines: string[] = [];
    for (const line of event.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;

    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;

    let parsed: JsonRpcResponse;
    try {
      parsed = parseJsonRpcEnvelope(payload);
    } catch {
      continue;
    }

    if (parsed.id === expectedId) {
      return validateMatchingResponse(parsed, expectedId);
    }
    // Ignore server-to-client notifications (no id, has method).
    if (parsed.id === undefined && parsed.method !== undefined) continue;
    if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
      sawMismatchedResponse = true;
    }
  }

  if (sawMismatchedResponse) {
    throw new McpClientError({
      kind: "protocol",
      message: "MCP SSE response id mismatch",
    });
  }
  throw new McpClientError({
    kind: "protocol",
    message: "MCP SSE response contained no matching JSON-RPC response",
  });
}
