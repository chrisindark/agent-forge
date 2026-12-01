# M5 Gateway Mutating Tools — Design & Contract

**Status:** Design only. Implementation is blocked on the Echo Gate v2 request/response
shapes (see [Blocking contract](#3-blocking-contract-every-tool-must-settle) below); only
`create_api_key`'s provisioning route is documented in the repo so far. Nothing in this
document ships behavior; it records the gates a gateway write tool must pass before it
can be registered.

Related: [`limitations.md`](./limitations.md) (Deferred Capabilities), [`ROADMAP.md`](./ROADMAP.md)
(v2 mutating toolset), [`SECURITY.md`](../SECURITY.md) (approval gates), ADR
[0003](./adr/0003-tools-never-throw.md) (tools never throw).

---

## 1. Scope

The M5 catalog is four gateway tools that write or spend:

| Tool | Effect | Mutating? |
| :--- | :--- | :--- |
| `create_api_key` | Mints a gateway API key for a tenant. | Yes — creates a credential |
| `revoke_api_key` | Revokes an existing key. | Yes — irreversible |
| `queue_evaluation` | Enqueues an evaluation job (costs tokens/worker time). | Yes — spends resources |
| `calculate_costs` | Computes a cost estimate for usage rows. | **To be decided** — only mutating if it persists the estimate |

Non-goals: streaming, MCP exposure, a cross-tenant "admin" mode, and replacing Studio's
per-route approval gate. This document does not change `src/core/` semantics.

## 2. What already ships

The gate machinery exists and is tested (`tests/executor.test.ts`,
`tests/agent-loop.test.ts`, `tests/injection.test.ts`); only the tools are missing.

`ToolExecutor.run` order for a tool with `mutating: true`:

1. Resolve the tool, parse JSON, validate against the tool's zod schema.
2. Compare `mutationsExecuted` with `ctx.mutationBudget ?? this.mutationBudget`; over
   budget → `mutation_budget_exceeded`, handler never runs.
3. Call `ctx.approvalHandler ?? this.approvalHandler` with
   `ToolApprovalRequest { toolName, arguments, callId, runId, mutationsExecutedSoFar, mutationBudget }`.
   Rejection or a throwing handler → `approval_rejected`.
4. Run the handler under the per-tool timeout with a `ctx.signal` linked to the run.
5. On success, increment `mutationsExecuted`.

Guardrails that already hold and must not regress:

- `ToolExecutor.run` never throws (ADR 0003). A gateway 4xx/5xx becomes a structured
  `ToolOutcome` error, so the model can self-correct.
- Approval handlers **fail open when none is configured**. That is fine for a library,
  and unacceptable for an unattended op — see §5.
- `runAgent()` halts with `approval_rejected` / `mutation_budget_exceeded` when
  `haltOnApprovalRejection` applies; otherwise the tool error is fed back as a `role: "tool"`
  message.

## 3. Blocking contract every tool must settle

Before writing a handler, record the actual Echo Gate v2 endpoint in this table. Do not
invent paths or fields: read the gateway's OpenAPI/contract doc or the echo-gate repo.

| Tool | Method + path | Required body | Success response | Error codes | Idempotent? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `create_api_key` | `POST /api/v1/admin/api-keys/` (confirmed in [`authentication.md`](./authentication.md); admin-key auth) | tenant + user (field names unconfirmed) | one-time key with `eg_` prefix; envelope unconfirmed | _unknown_ | No |
| `revoke_api_key` | _unknown_ | _unknown_ | _unknown_ | _unknown_ | Yes |
| `queue_evaluation` | _unknown_ | _unknown_ | _unknown_ | _unknown_ | No |
| `calculate_costs` | _unknown_ | _unknown_ | _unknown_ | _unknown_ | Yes (if pure) |

### Capturing the rest

The local gateway was unreachable when this was last checked
(`echo-gate.echo-gate.orb.local` did not resolve), so the remaining rows cannot be
filled from this machine. With it running, the authoritative source is its schema:

```bash
npm run contract:gateway   # scripts/gateway-contract.mjs
```

It prints the matching paths, request-body and response schema names, and the
component schemas; the raw schema is also at `$GATEWAY_URL/openapi.json`. If that
is not exposed, read the route modules in the echo-gate repo. Record
what you find in the table above before writing any handler, and note the gateway
version/commit the shapes came from.

Questions to answer per tool:

- Is the tenant implicit from the API key, or an explicit field? (`LlmClient`
  deliberately never sends `tenant_id`/`user_id` in request bodies because the gateway
  lets them override key credentials — a write path must follow the same rule.)
- Does a successful response contain a secret (new key material)? If so, it must not be
  logged, persisted in run events, or passed to the approval handler as an argument echo.
- Is there a client-supplied idempotency key, or does a retry mint a second key?
- What does the gateway return for an already-revoked key — 404, 409, or 200?

## 4. Integration design

New file `src/tools/gateway/mutations.ts`, one factory per tool, mirroring
`analytics.ts`/`traces.ts`:

```ts
export function createRevokeApiKeyTool(client: GatewayClient): ToolDef<RevokeApiKeyArgs> {
  return {
    name: "revoke_api_key",
    description:
      "Revoke an Echo Gate API key. Irreversible. Mutating: requires approval and spends " +
      "one mutation from the run budget.",
    schema: RevokeApiKeyArgs, // zod: key id/prefix, reason?
    mutating: true,
    handler: async (args, ctx) => client.post(/* confirmed path */, /* confirmed body */, ctx.signal),
  };
}
```

Wiring stays opt-in so Echo Ops remains read-only by default:

- `createEchoOpsTools(client)` keeps returning only read tools.
- A separate `createEchoOpsMutationTools(client)` returns the v2 set; callers must opt in.
- `CreateEchoOpsOptions` gains `mutationBudget?: number` and
  `approvalHandler?: ToolApprovalHandler`; when either is set, the executor is built with
  the options-object constructor instead of the bare timeout, so both reach
  `ToolExecutor`.
- `runAgent()` already forwards `mutationBudget`/`approvalHandler` into the executor
  context; no core change is expected.

Default budgets are a policy choice, not a default: `runAgent` still has no implicit
budget, so an integrator that forgets one has unbounded writes. Recommended wiring for
unattended ops is `mutationBudget: 1` per run plus an approval handler that checks the
request against an allowlist (e.g. refuse `create_api_key` entirely; allow
`revoke_api_key` only for a key prefix the operator owns).

## 5. Guardrails specific to gateway writes

1. **`mutating: true` is mandatory** — a write tool without it bypasses both gates.
   Add a test asserting every tool in `createEchoOpsMutationTools()` sets it.
2. **No secrets in transit** — tool arguments and the approval payload are visible to the
   model, the transcript, run events, and Studio. Never ask the model for a full key;
   accept an id/prefix and return only non-secret metadata (id, created-at, last-used).
3. **Approval payloads are already sanitized** by Zod stripping: unknown fields never
   reach `ToolApprovalRequest.arguments`. Do not re-open the hole by accepting a free-form
   `metadata: z.record(z.unknown())`.
4. **Approval handler failure is a rejection**, not a bypass; keep that behavior.
5. **Dry-run parity**: `create_api_key`/`queue_evaluation` must have a preview path
   (Studio or CLI) that shows exactly what would be created/queued before approval, the
   same way Gmail approvals show proposed labels.
6. **No credentials on the wire from core** — all gateway specifics stay in
   `src/tools/gateway/`; `src/core/` remains provider-agnostic.

## 6. Rollout slices

One tool per change, each with its own hermetic suite:

1. `calculate_costs` — start here if it is pure (no persisted state). It proves the
   contract table, arg validation, error mapping, and event recording with the least risk.
2. `revoke_api_key` — the first true write; idempotent, so retries are safe to test.
3. `queue_evaluation` — introduces a spend path; assert budget consumption and that a
   rejected approval never reaches the gateway (`fetchImpl` not called).
4. `create_api_key` — last; the only tool that mints secrets. Requires redaction tests.

Each slice updates `API_REFERENCE.md` (if exported), `docs/limitations.md` (remove the
tool from the deferred list), `CHANGELOG.md`, and the README capability bullet if the
capability claim changes.

## 7. Acceptance criteria (per tool)

- Hermetic tests only: no live gateway I/O; assert with a stubbed `fetchImpl` that the
  exact method, path, and body are sent, including the `X-API-Key` header.
- `approval_rejected` when the handler returns `false` or throws, and **zero** HTTP calls.
- `mutation_budget_exceeded` at budget 0 and at budget 1 for the second call in a run.
- Gateway 4xx/5xx → structured `ToolOutcome` error, never a thrown executor.
- Timeout/abort → `timeout`/`aborted` outcome with the linked signal forwarded.
- No key material appears in the returned tool result, run events, or error messages.
- A red-team fixture showing injected text cannot smuggle `mutating`, `mutationBudget`, or
  a second tool call through the arguments (extends `tests/injection.test.ts`).

## 8. Open questions

1. Is `calculate_costs` actually mutating? If it only computes, it belongs with the read
   tools and should be shipped without the gate.
2. Should the approval handler be able to see a *diff* (current state → requested state)
   for `revoke_api_key`? That needs a read call before the gate; count it against the tool
   timeout, not the budget.
3. Is there a gateway-side per-key rate limit for key creation that the harness should
   surface instead of retrying?
4. Does `queue_evaluation` return a job id the run can poll, or is it fire-and-forget?
   If pollable, is that a new tool or a Studio view?
