# Analytics

Two different data sources, two different jobs:

1. **Gateway analytics** — the configured gateway's own aggregate views,
   consumed through the shipped diagnostics tools (`cache_dashboard`,
   `latency_report`, `list_usage`, `list_traces`, `get_trace`,
   `get_trace_by_hash`, `recall_diagnostics`, `rerank_check`).

   For the current reference gateway (a compatible gateway), these are a compatible gateway's own
   aggregate views.
2. **Run records** — what *this* harness records about its own runs, written as
   JSONL by `RunTracer` (`src/core/tracing/run-tracer.ts`).

## 1. Gateway-side analytics (via tools)

Endpoints the harness consumes (SPEC §3.1 / §9):

| Tool | Endpoint | Purpose |
| --- | --- | --- |
| `cache_dashboard` | `GET /api/v1/analytics/dashboard` | `kpis` + `cache_performance` — hit rate, rough savings |
| `latency_report` | `GET /api/v1/analytics/latency` | latency distributions per `time_range` |
| `list_usage` | `GET /api/v1/llm-usage/` | spend/historical usage rows (`start_time`, `end_time`, `limit`) |
| `list_traces` | `GET /api/v1/gateway-requests/` | filter by `routing_decision`, `min_latency_ms`, `has_error`, `evaluation_status`, `time_range`, `limit` |
| `recall_diagnostics` | `POST /api/v1/chat/completions/exact-search` | would this prompt hit the cache? (`model`, `messages`) |
| `rerank_check` | `POST /api/v1/verifier/predict/rerank` | verifier ranking/scores for a query against candidates (`query`, `candidates`) |
| `get_trace` / `get_trace_by_hash` | `.../gateway-requests/{id}` / `/by-hash/{hash}` | one trace: latency breakdown, routing decision, where time went |

Capabilities built **on** those tools (read-only): trace
forensics ("why was this request slow?"), cache performance, cost & usage
(spend by model/tenant over a window), cache-quality audit
(`evaluation_status=FAILED`, `is_false_positive`), retrieval diagnostics
(exact/semantic search for a prompt's cache outcome).

RLS note: analytics reads are **tenant-scoped** by the API key —
cross-tenant aggregation is not available without the gateway's trusted-header
mechanism (open question, SPEC §16.3).

## 2. Run records (harness-side)

### Event stream

The `onEvent` stream (`AgentEvent`) gives you, per run:
`run_started` → per step `llm.call {model, latencyMs, usage, cacheInfo,
requestId}` / `tool.call {name, ok, durationMs, error?}` → `run_finished
{ok, steps, usage, error?}`. `llm.call` payloads are sanitized: prompt-bearing
fields (`intent`, `query`, `raw`) are dropped before persistence.

### RunTracer

`RunTracer` owns run records. It writes one JSONL line per run to
`data/runs.jsonl` (override with `filePath`), capturing steps, tool timings,
token usage, `cache_info`, and estimated USD cost, and indexes runs for
`npm run inspect:runs`. Persist or export that file yourself — e.g.:

```ts
import { appendFileSync } from "node:fs";
import {
  GatewayClient,
  ToolExecutor,
  ToolRegistry,
  createGatewayDiagnosticTools,
  loadConfig,
} from "../src/index.js";

const config = loadConfig();
const client = new GatewayClient({
  baseUrl: config.GATEWAY_URL,
  apiKey: config.GATEWAY_API_KEY,
});
const registry = new ToolRegistry();
for (const tool of createGatewayDiagnosticTools(client)) registry.register(tool);

const outcome = await new ToolExecutor(registry, config.TOOL_TIMEOUT_MS).run(
  {
    id: "call-1",
    type: "function",
    function: { name: "latency_report", arguments: '{"time_range":"24h"}' },
  },
  { runId: "run-1" },
);
appendFileSync("runs.jsonl",
  JSON.stringify({ outcome, finishedAt: new Date().toISOString() }) + "\n");
```

### Correlating a run with a gateway trace

- Durable run↔trace join: `cache_info.exact_hash` →
  `/gateway-requests/by-hash/{hash}` (request-ID-only joins don't survive
  current gateway behavior; see ADR 0002).
- Estimated cost comes from local model pricing; for exact invoice numbers use
  the `list_usage` tool, which reads the gateway's `/api/v1/llm-usage/` rows.

## A note on `exact_hash` joins (M1 finding)

The gateway echoes `X-Request-ID` into its application logs and it lands as
`llm_call.requestId` on our events, but the **trace rows** under
`/gateway-requests/` do not carry the request ID (as of 2026-10-18). Upstream
fix would enable `list_traces` filtering by request ID; until then, the hash
join is the only durable path. Worth raising upstream (noted in
[ROADMAP.md](../ROADMAP.md)).
