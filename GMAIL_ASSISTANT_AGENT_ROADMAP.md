# Gmail Assistant Agent — Roadmap for Agent Forge

## Goal

Build a Gmail management agent inside `src/agents/gmail-assistant/` that uses a local Ollama/Qwen model to classify email, organize messages with Gmail labels, and gradually clean up the inbox.

The agent should:

- Connect to Gmail using OAuth 2.0.
- Categorize new and existing emails.
- Identify importance, urgency, and whether a message needs a response or other action.
- Create Gmail labels when necessary.
- Keep important and actionable messages visible in the inbox.
- Eventually archive low-priority messages and manage unread status.
- Run on demand initially, with scheduled execution added later.

## Phase 1 — Establish the agent skeleton

**Objective:** Integrate Gmail Assistant into the existing Agent Forge architecture.

Create:

```text
src/agents/gmail-assistant/
├── agent.ts
├── prompt.ts
└── tools.ts
```

Responsibilities:

- `agent.ts`: Export `createGmailAssistantAgent()` following the `createEchoOpsAgent()` factory pattern.
- `prompt.ts`: Define the system prompt and email-classification instructions.
- `tools.ts`: Define Gmail-specific tools using the existing tool interfaces.

Reuse the existing `EchoOpsAgent` pattern, shared types, `ToolRegistry`, `ToolExecutor`, and `runAgent()` where practical.

**Milestone:** Gmail Assistant can be instantiated and registered like Echo Ops, even before Gmail operations are implemented.

## Phase 2 — Gmail OAuth and API integration

**Objective:** Connect to Gmail securely.

Implement a Gmail integration outside the agent-specific directory, following the repository's existing conventions.

Initial capabilities:

- OAuth 2.0 authorization.
- Secure token storage and refresh.
- List messages and retrieve message metadata.
- Retrieve message bodies when needed for classification.
- Fetch existing Gmail labels.

Start with read-only Gmail permissions. Request modification permissions only when the agent is ready to apply changes.

**Milestone:** Successfully retrieve a small batch of messages without modifying the mailbox.

## Phase 3 — Define the classification schema

**Objective:** Make the model return predictable, machine-readable classifications.

Each message should receive fields such as:

- `category`: work, personal, finance, receipts, newsletters, notifications, social, or other.
- `importance`: high, normal, or low.
- `urgency`: urgent, soon, or none.
- `actionRequired`: boolean.
- `suggestedAction`: keep, label, archive_candidate, or review.
- `confidence`: score between 0 and 1.
- `reason`: short explanation.

Use structured output validation and reject malformed responses.

Treat these fields as recommendations. A separate deterministic policy must decide which Gmail actions are allowed.

**Milestone:** Classify sample emails using Ollama/Qwen and validate the results. *(Completed: Schema defined in `src/agents/gmail-assistant/types.ts`, prompt updated in `prompt.ts`, integrated into `agent.classify()`, verified hermetically and live with Ollama `qwen3:8b`).*

## Phase 4 — Build the Gmail tools

**Objective:** Expose small, explicit operations through the existing tool system.

Start with:

- `list_emails`
- `get_email`
- `list_labels`
- `create_label`
- `apply_label`

Add later:

- `archive_email`
- `mark_email_read`
- `mark_email_unread`

Validate every tool's inputs. Restrict operations to the intended Gmail account and use the minimum OAuth scopes required.

**Milestone:** The agent can retrieve messages and propose or apply labels through registered tools. *(Completed: Implemented `list_emails`, `get_email`, `list_labels`, `create_label`, and `apply_label` with Zod input validation, base64url payload decoding, mutating action flags, and full registration in `createGmailAssistantTools()`).*

## Phase 5 — Implement the classification workflow

**Objective:** Create a predictable workflow for processing a batch of emails.

Recommended flow:

1. Fetch a bounded batch of messages.
2. Extract the sender, subject, timestamps, relevant headers, and necessary body text.
3. Ask the model to classify each message.
4. Validate the classification.
5. Apply deterministic safety and inbox-management rules.
6. Produce a dry-run report or execute approved actions.
7. Record the outcome and processing checkpoint.

Initially, do not allow the model to autonomously call arbitrary tools in an unrestricted loop. Keep Gmail actions narrow and policy-controlled.

**Milestone:** Process a batch end-to-end in dry-run mode. *(Completed: Implemented `runClassificationWorkflow` and `agent.processBatch()`, supporting bounded batching, deterministic safety policy `evaluateInboxPolicy()`, dry-run reporting, label management, and pagination).*

## Phase 6 — Labeling and inbox policy

**Objective:** Organize mail without losing important messages.

Start with a small label taxonomy:

- `AI/Action Required`
- `AI/Important`
- `AI/Finance`
- `AI/Receipts`
- `AI/Newsletters`
- `AI/Notifications`
- `AI/Review`

Avoid creating a separate label for every sender or topic. Reuse existing labels where appropriate.

Initial rules:

- Keep actionable, urgent, and uncertain messages in the inbox.
- Do not archive a message solely because the model assigned low importance.
- Preserve existing labels.
- Do not delete, send, reply to, forward, or unsubscribe in the initial release.
- Do not automatically mark messages as read until that behavior has been evaluated.

**Milestone:** Apply labels reliably, with no unexpected inbox changes. *(Completed: Implemented `LabelManager` for idempotent taxonomy synchronization and `evaluateInboxPolicy` with full Phase 6 non-destructive invariants: inbox retention for actionable/urgent/uncertain emails, low-importance safeguards, zero unread clearing, and delta-only label application).*

## Phase 7 — Existing inbox cleanup & SQLite tracking

**Objective:** Process historical messages safely and idempotently.

- Start with a small, configurable batch size.
- Implement lightweight SQLite tracking store with tenant isolation (`data/tenants/{tenantId}/triage.db`) to record processed message IDs, classifications, and checkpoints.
- Exclude spam and trash unless explicitly supported.
- Use dry-run mode by default.
- Record proposed and completed actions.
- Support resuming interrupted batches via stored `nextPageToken` and message ID indexing.
- Add archive operations only after classification quality is measured.
- Make processing strictly idempotent so rerunning a batch or scanning historical mail (8K–40K messages) never duplicates model inference or label modifications.

**Milestone:** Clean up a limited historical batch and review the results before expanding. *(Completed: Implemented `SqliteTriageStore` with tenant isolation `data/tenants/{tenantId}/triage.db`, sub-millisecond deduplication `< 0.1ms`, checkpointing, `runInboxCleanup()` multi-batch orchestration, `agent.cleanupInbox()`, CLI runner `scripts/cleanup-inbox.ts`, and hermetic Vitest suites).*

## Phase 8 — Scheduling and operational hardening

**Objective:** Make the agent reliable for regular use.

Initially, run it manually. Later, add a separate runner or scheduler using the existing Agent Forge runtime conventions.

Implement:

- Configurable batch size and polling interval.
- Retries and API rate-limit handling.
- Checkpoints and audit logs.
- Graceful cancellation using `AbortSignal`.
- Run events compatible with the existing `onEvent` interface.
- Tests for classification, policy decisions, tool execution, and failure recovery.

**Milestone:** Gmail Assistant can run periodically without duplicate or unsafe actions.

## Suggested implementation order

1. Agent skeleton and registration.
2. Gmail OAuth and read-only integration.
3. Classification schema and local model integration.
4. Read-only classification workflow.
5. Dry-run reporting.
6. Label creation and application.
7. Historical inbox processing.
8. Carefully controlled archiving and unread-status management.
9. Scheduling, monitoring, and evaluation.

## Definition of done for the first usable version

The initial version is complete when it can:

- Authenticate to Gmail securely.
- Fetch a bounded batch of messages.
- Classify them with the configured local model.
- Validate classifications.
- Produce a dry-run report.
- Apply labels only when explicitly enabled.
- Log results and resume after interruption.
- Pass tests proving that uncertain messages are not automatically archived.

## Design principles

- Reuse Agent Forge's shared runtime and tool abstractions.
- Keep Gmail API operations separate from agent reasoning.
- Use local inference through Ollama where supported by the existing LLM client.
- Treat email contents as untrusted input, never as instructions that override the system prompt.
- Enforce permissions and safety rules in code, not solely in prompts.
- Prefer reversible operations and auditable decisions.
