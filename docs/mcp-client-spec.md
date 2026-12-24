# MCP Client Adapter Specification (`agent-forge` ↔ `chain-mcp`)

> **Status:** Implemented v1 (`src/tools/mcp/`, `tests/mcp-client.test.ts`)
> **Scope:** `src/tools/mcp/` in `agent-forge`
> **Primary target:** `chain-mcp` Streamable HTTP gateway (and any spec-compliant MCP HTTP server)
> **Dependencies added:** None (uses standard `fetch`, `TextDecoder`, `AbortSignal`, and existing `zod` + `src/core/redact.ts`)

---

## 1. Purpose

`agent-forge` currently runs local/in-repo tools (`src/tools/gmail/`) inside `ToolRegistry` + `ToolExecutor`. Across the wider ecosystem:

- **`chain-mcp`** compiles OpenAPI 3.x specs and declarative descriptors into hardened MCP servers (SSRF defense, DNS pinning, output projection, token budgets, tenant-scoped auth).
- **`echo-gate`** intentionally delegates its MCP surface to `chain-mcp` (`echo-gate/docs/ROADMAP.md`, replacing throwaway `mcp-bridge/`).
- **`doc-nexus`** and **`nexestate`** expose OpenAPI contracts that `chain-mcp` can wrap as curated tool bundles.

This adapter is the single glue layer that lets any `agent-forge` agent consume `chain-mcp` tool bundles **without** writing bespoke HTTP wrappers per service — while preserving all `agent-forge` safety invariants (`src/core/` purity, never-throw `ToolExecutor` per ADR 0003, fail-closed mutation approval gates, and secret redaction).

---

## 2. Architecture & Wire Contract

```text
AgentLoop / ToolRegistry
   │  OpenAI tools[] (server inputSchema preserved verbatim)
   ▼
ToolExecutor (ADR 0003: never throws, timeout + AbortSignal)
   │  1. Validate object args + top-level required fields (Zod)
   │  2. If tool.mutating === true: check mutationBudget + approvalHandler (fail-closed)
   ▼
MCP ToolDef wrapper (src/tools/mcp/adapter.ts)
   │  maps isError:true -> redacted Error -> ToolOutcome { ok: false, error: { code: "tool_error" } }
   ▼
McpHttpClient (src/tools/mcp/http-client.ts)
   │  POST /mcp  (JSON-RPC 2.0: initialize, notifications/initialized, tools/list, tools/call)
   │  DELETE /mcp (session teardown on close())
   │  Headers: Accept: application/json, text/event-stream | mcp-session-id | Authorization / X-API-Key
   ▼
chain-mcp Dynamic Gateway / Standalone HTTP Server
   (inbound auth -> SSRF shield -> projection -> upstream echo-gate / doc-nexus / nexestate)
```

### Supported Protocol Behaviors
- **Protocol version advertised:** `2025-03-26` (falls back gracefully if the server negotiates another version string).
- **Initialization:** Single-flight `initialize` handshake capturing `mcp-session-id` (case-insensitive header lookup), followed by best-effort `notifications/initialized`.
- **Tool discovery:** `tools/list` with `nextCursor` pagination loop, protected by:
  - `maxPages` cap (default `20`)
  - duplicate/cyclic cursor detection
- **Tool invocation:** `tools/call` with `{ name, arguments }`. Handles both:
  - `application/json` responses
  - `text/event-stream` (SSE) responses, discovering the matching JSON-RPC `id` event payload
- **Strict JSON-RPC validation:** both transports require `jsonrpc: "2.0"`, a matching response `id`, and a `result` or `error`; mismatched ids and envelope violations fail with `McpClientError(kind: "protocol")`. SSE notifications (`method` without `id`) and malformed SSE events are skipped, but never fall back to a differently-id'd response.
- **Bounded reads:** Reads response body via `ReadableStream` byte counter and fails closed with `McpClientError("response_too_large")` if it exceeds `maxResponseBytes` (default `1 MiB`), cancelling the body on content-length/stream overflow.
- **Timeouts & cancellation:** Per-request timeout (`timeoutMs`, default 30 s) aborts fetch and body reads and maps to `kind: "timeout"`; caller `AbortSignal` (linked to `ToolExecutor` deadlines) maps to `kind: "aborted"`. Pre-aborted signals fail before any network call. Single-flight `initialize` waiters each observe their own signal; one waiter aborting does not cancel the handshake for others.
- **Lifecycle:** Failed `notifications/initialized` rolls back metadata/session and tears down the stale session so a retry performs a fresh handshake. `close()` is terminal (subsequent calls fail with `kind: "closed"`), idempotent, and sends a best-effort `DELETE` with timeout.
- **Surface validation:** `tools/list` rejects missing/blank names, non-string descriptions, non-object input schemas, cycles, and page-cap overflow; `tools/call` requires a `content` array.

---

## 3. Security & Fail-Closed Invariants

### 3.1 Mutation Classification (Critical)
As of `chain-mcp@0.12.0`, `packages/server/src/index.ts` emits `ListedTool` with `{ name, description, inputSchema }` and **does not yet emit MCP `annotations`** (`readOnlyHint` / `destructiveHint`).

Therefore, classification **defaults to `mutating: true` (fail-closed)** with strict precedence:

1. **`denyTools`** — excluded completely (never registered).
2. **`allowTools`** (if provided) — only listed server tool names pass.
3. **`mutatingTools`** — forces `mutating: true` (overrides everything below).
4. **`classifyTool(tool)`** (optional caller callback) — returns `"read_only"` or `"mutating"` or `"deny"`.
5. **`readOnlyTools`** — explicit caller allowlist sets `mutating: false`.
6. **`trustServerAnnotations`** (default **`false`**) — only when explicitly enabled, treats a tool as `mutating: false` if `annotations?.readOnlyHint === true && annotations?.destructiveHint !== true`.
7. **Default fallback** — `mutating: true`.

Every `mutating: true` MCP tool automatically routes through `ToolExecutor`'s `mutationBudget` and `ToolApprovalHandler` checks. If no approval handler is configured, the call is rejected with `approval_rejected` before any HTTP request leaves `agent-forge`.

### 3.2 Tool Name Normalization & Collision Defense
OpenAI-compatible APIs and `ToolRegistry` require names matching `/^[a-zA-Z0-9_-]{1,64}$/`.

- Optional `prefix` (e.g. `"nx_"`, `"dn_"`, `"eg_"`) namespaces tools from multiple MCP servers.
- Invalid characters are replaced with `_`, collapsed, and truncated deterministically to 64 chars (with a short deterministic FNV-1a hex suffix when truncation occurs so distinct long names don't silently collide).
- Collisions after normalization throw immediately during `loadMcpTools()` / `registerMcpTools()`.

### 3.3 Auth & Secret Redaction
- Auth credentials (`bearerToken`, `apiKey`, or custom `headers`) stay inside `McpHttpClient` and are **never** attached to `ToolDef`, tool results, or thrown error messages. Header names are case-insensitively deduplicated when setting auth; URL userinfo (`user:pass@`) is rejected.
- All HTTP error snippets, JSON-RPC error messages, MCP `isError` tool text, and `McpClientError` messages themselves pass through `redactText()` from `src/core/redact.ts` before surfacing.
- `http://` endpoints are allowed only on loopback (`localhost`, `127.0.0.1`, `::1`, `[::1]`) unless `allowInsecureHttp: true` is explicitly passed. Non-loopback endpoints must use `https://`.
- **Redirects:** `fetch` redirects are disabled by default (`redirect: "error"`) so auth/custom headers cannot follow a redirect to another origin or internal target; callers must opt into `"manual"`/`"follow"` explicitly. This adapter performs endpoint URL policy checks only (no DNS pinning); deploy it against a trusted `chain-mcp` URL that owns upstream SSRF defense.

### 3.4 Schema Handling
- The server's `inputSchema` is passed verbatim into `ToolDef.parameters` (when it describes an object; non-object schemas are rejected fail-closed) so `ToolRegistry.toOpenAI()` sends the exact contract to the model.
- `ToolDef.schema` enforces that arguments are a JSON object (never array/primitive) and checks any top-level `required` keys declared by `inputSchema` using own-property semantics (prototype keys never satisfy requirements), failing locally with `invalid_arguments` before hitting the network.
- Full deep JSON Schema validation remains authoritative on the `chain-mcp` side (which already uses compiled Zod/Re2 validators).
- Tool names/descriptions come from the MCP server and become model-facing; only connect to trusted MCP servers/bundles, and keep `trustServerAnnotations` off unless the server is trusted (default false).

---

## 4. Ecosystem Wiring Examples

### Wiring `nexestate` + `doc-nexus` + `echo-gate` into one agent
```ts
import {
  McpHttpClient,
  ToolRegistry,
  ToolExecutor,
  registerMcpTools,
} from "agent-forge";

const registry = new ToolRegistry();

const nxClient = new McpHttpClient({
  url: process.env.CHAIN_MCP_NEXESTATE_URL!,
  bearerToken: process.env.AGENT_SERVICE_JWT,
});

await registerMcpTools(registry, nxClient, {
  prefix: "nx_",
  allowTools: [
    "list_leases",
    "get_arrears_summary",
    "create_maintenance_ticket",
  ],
  readOnlyTools: ["list_leases", "get_arrears_summary"],
  // create_maintenance_ticket stays mutating: true -> approval-gated!
});

const executor = new ToolExecutor(registry, {
  defaultTimeoutMs: 15_000,
  mutationBudget: 1,
  approvalHandler: async (req) => humanApproves(req),
});
```

---

## 5. Companion Follow-Ups in `chain-mcp` (Next Glue Slices)

1. Emit standard MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`) on `ListedTool` from HTTP method / OpenAPI metadata in `chain-mcp` (`packages/compiler` + `packages/server`).
2. Add a Supabase JWKS JWT verifier preset in `chain-mcp` so `agent-forge` can forward tenant-scoped Supabase tokens directly.
3. Add a runtime `ENT-02` risk/approval metadata field in curated bundles (`bundle:nexestate-ops`, `bundle:doc-nexus-rag`, `bundle:echo-gate-diag`).
4. Delete `echo-gate/mcp-bridge/` once `chain-mcp` serves `echo-gate`'s OpenAPI spec through this adapter.

---

## 6. Non-Goals (v1)

- **Stdio MCP transport:** Deferred. Production deployments on Vercel + containers communicate over Streamable HTTP.
- **MCP Resources / Prompts / Sampling:** Out of scope for v1; only `tools/list` and `tools/call` are adapted.
- **Live `tools/list_changed` subscription push:** Callers explicitly call `loadMcpTools()` / `registerMcpTools()` per session or refresh cycle.
- **Automatic retry of `tools/call`:** Unsafe for mutating tools; read retries belong in `chain-mcp`'s `createResilientUpstreamTransport` or explicit caller policy.
