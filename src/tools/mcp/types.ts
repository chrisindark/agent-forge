/**
 * MCP client adapter types (docs/mcp-client-spec.md).
 *
 * Provider- and gateway-agnostic: adapts any Streamable HTTP MCP server
 * (primary target: chain-mcp) into Agent Forge `ToolDef` entries with
 * fail-closed mutation classification.
 */
import { redactText } from "../../core/redact.js";

export type McpErrorKind =
  | "config"
  | "auth"
  | "timeout"
  | "aborted"
  | "closed"
  | "response_too_large"
  | "protocol"
  | "rpc"
  | "http"
  | "network";

/** Structured error raised by `McpHttpClient` (all messages redacted). */
export class McpClientError extends Error {
  readonly kind: McpErrorKind;
  readonly status?: number;
  readonly rpcCode?: number;

  constructor(opts: {
    message: string;
    kind: McpErrorKind;
    status?: number;
    rpcCode?: number;
    cause?: unknown;
  }) {
    super(redactText(opts.message), opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "McpClientError";
    this.kind = opts.kind;
    this.status = opts.status;
    this.rpcCode = opts.rpcCode;
  }
}

/** Standard MCP tool annotations (optional; chain-mcp does not emit these yet). */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Raw tool descriptor returned by MCP `tools/list`. */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

/** Raw result returned by MCP `tools/call`. */
export interface McpToolResult {
  content: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpServerMetadata {
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  sessionId?: string;
}

/** Minimal transport-agnostic interface consumed by `loadMcpTools`. */
export interface McpClientLike {
  listTools(signal?: AbortSignal): Promise<McpToolInfo[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult>;
  close?(): Promise<void>;
}

export type FetchLike = typeof fetch;

export interface McpHttpClientOptions {
  /** Full Streamable HTTP MCP endpoint URL (e.g. `https://mcp.example.com/mcp`). */
  url: string;
  /** Optional Bearer token sent in `Authorization: Bearer <token>`. */
  bearerToken?: string;
  /** Optional API key sent in `apiKeyHeader` (default `X-API-Key`). */
  apiKey?: string;
  apiKeyHeader?: string;
  /** Additional static headers (never logged or echoed in errors). */
  headers?: Record<string, string>;
  /** Client identifier advertised during `initialize`. */
  clientName?: string;
  clientVersion?: string;
  /** MCP protocol version advertised during `initialize`. */
  protocolVersion?: string;
  /** Max response body bytes read from any single MCP HTTP call (default 1 MiB). */
  maxResponseBytes?: number;
  /** Max `tools/list` pages followed during pagination (default 20). */
  maxListPages?: number;
  /**
   * Allow plain `http://` for non-loopback hosts. Defaults to `false`:
   * loopback (`localhost`, `127.0.0.1`, `::1`) is always allowed for local dev.
   */
  allowInsecureHttp?: boolean;
  /** Per-request timeout in ms (default 30s) covering setup calls outside ToolExecutor. */
  timeoutMs?: number;
  /** Fetch redirect policy (default `"error"` to block redirect SSRF/header leaks). */
  redirect?: "error" | "manual" | "follow";
  /** Injectable fetch implementation for hermetic tests. */
  fetchImpl?: FetchLike;
}

export type McpToolClassification = "read_only" | "mutating" | "deny";

export interface McpToolAdapterOptions {
  /** Optional namespace prefix prepended to registered tool names (e.g. `"nx_"`). */
  prefix?: string;
  /** When set, only server tool names in this list are considered. */
  allowTools?: readonly string[];
  /** Server tool names always excluded (takes precedence over `allowTools`). */
  denyTools?: readonly string[];
  /**
   * Explicit allowlist of read-only server tool names (`mutating: false`).
   * Anything not listed defaults to `mutating: true` (fail-closed).
   */
  readOnlyTools?: readonly string[];
  /**
   * Explicit list of mutating server tool names (`mutating: true`).
   * Always overrides `readOnlyTools`, `classifyTool`, and server annotations.
   */
  mutatingTools?: readonly string[];
  /**
   * Optional classification hook evaluated after `mutatingTools` and before
   * `readOnlyTools` / annotations.
   */
  classifyTool?: (tool: McpToolInfo) => McpToolClassification | undefined;
  /**
   * Trust MCP `annotations.readOnlyHint` (only when `destructiveHint !== true`).
   * Defaults to `false` so untrusted MCP servers cannot bypass approval gates.
   */
  trustServerAnnotations?: boolean;
  /** Optional per-tool timeout override passed to `ToolDef.timeoutMs`. */
  timeoutMs?: number;
}
