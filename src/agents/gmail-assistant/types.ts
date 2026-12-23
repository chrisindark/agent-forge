/**
 * Email classification types and validation schemas — Phase 3 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 *
 * Provides structured, machine-readable validation for model triage recommendations.
 * Rejecting malformed model responses ensures deterministic policy layers (Phase 5/6)
 * can safely evaluate and enforce inbox actions.
 */
import { z } from "zod";
import type { RunEvent, TokenUsage, ToolApprovalHandler } from "../../core/types.js";
import type { AgentEvent } from "../../core/tracing/events.js";

export const EMAIL_CATEGORIES = [
  "work",
  "personal",
  "finance",
  "receipts",
  "newsletters",
  "notifications",
  "social",
  "other",
] as const;

export type EmailCategory = (typeof EMAIL_CATEGORIES)[number];
export const EmailCategorySchema = z.enum(EMAIL_CATEGORIES);

/**
 * Shared run options for Gmail Assistant execution paths (classify, batch
 * workflow, inbox cleanup).
 *
 * Two event channels:
 * - `onEvent` — legacy core `RunEvent` stream from the agent loop (unchanged).
 * - `onAgentEvent` — machine-readable `AgentEvent` envelope stream: bridged
 *   core events plus domain lifecycle events ("run.started",
 *   "batch.completed", "rate_limit.backoff", ...).
 *
 * `runId` pins the correlation id for this run (generated when omitted);
 * nested batch runs receive a derived child id (`${runId}:batch-N`) and
 * propagate this run's id as their `parentRunId`.
 */
export interface GmailRunOptions {
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  onAgentEvent?: (event: AgentEvent) => void;
  runId?: string;
  parentRunId?: string;
  /** Tenant scope stamped onto emitted AgentEvents (e.g. for SQLite sinks). */
  tenantId?: string;
  /** Approval gate for mutating tools. Omit to fail closed (mutations denied). */
  approvalHandler?: ToolApprovalHandler;
  /** Max mutating tool calls for this run. Defaults to 0 (read-only). */
  mutationBudget?: number;
  /** When true, approval/budget violations halt the run immediately. */
  failFastOnMutationViolation?: boolean;
  /** Called after each LLM classification batch with that batch's token usage. */
  onUsage?: (
    usage: TokenUsage,
    context: { runId: string; tenantId?: string },
  ) => void | Promise<void>;
  /** Called between batches; a returned string is a fatal hard-stop reason. */
  checkBudget?: () => string | undefined | Promise<string | undefined>;
}

export const EMAIL_IMPORTANCE = ["high", "normal", "low"] as const;
export type EmailImportance = (typeof EMAIL_IMPORTANCE)[number];
export const EmailImportanceSchema = z.enum(EMAIL_IMPORTANCE);

export const EMAIL_URGENCY = ["urgent", "soon", "none"] as const;
export type EmailUrgency = (typeof EMAIL_URGENCY)[number];
export const EmailUrgencySchema = z.enum(EMAIL_URGENCY);

export const SUGGESTED_ACTIONS = ["keep", "label", "archive_candidate", "review"] as const;

export type SuggestedAction = (typeof SUGGESTED_ACTIONS)[number];
export const SuggestedActionSchema = z.enum(SUGGESTED_ACTIONS);

export const EmailClassificationSchema = z.object({
  threadId: z.string().describe("Gmail thread ID being classified").optional(),
  category: EmailCategorySchema.describe(
    "Primary category: work, personal, finance, receipts, newsletters, notifications, social, or other",
  ),
  importance: EmailImportanceSchema.describe("Inherent priority: high, normal, or low"),
  urgency: EmailUrgencySchema.describe(
    "Action time sensitivity: urgent (immediate), soon (next 24-48h), or none",
  ),
  actionRequired: z.boolean().describe("Whether a follow-up or reply is required by the user"),
  suggestedAction: SuggestedActionSchema.describe(
    "Recommended triage action: keep, label, archive_candidate, or review",
  ),
  confidence: z.number().min(0).max(1).describe("Model confidence score between 0.0 and 1.0"),
  reason: z.string().min(1).describe("Short concise rationale for the classification and urgency"),
});

export type EmailClassification = z.infer<typeof EmailClassificationSchema>;

export const EmailClassificationBatchSchema = z.array(EmailClassificationSchema);
export type EmailClassificationBatch = z.infer<typeof EmailClassificationBatchSchema>;

/**
 * Normalizes raw model output for a single classification object before schema parsing.
 * Gracefully handles missing reason fields, case differences, string booleans/numbers,
 * or alternate field names from smaller models (e.g. qwen2.5:3b, qwen3:8b).
 */
export function normalizeClassificationRaw(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const obj = { ...(raw as Record<string, unknown>) };

  // 1. Normalize reason (handles missing, null, undefined, or alternate keys)
  if (typeof obj.reason !== "string" || !obj.reason.trim()) {
    const candidateReason =
      (typeof obj.explanation === "string" && obj.explanation.trim()) ||
      (typeof obj.summary === "string" && obj.summary.trim()) ||
      (typeof obj.rationale === "string" && obj.rationale.trim()) ||
      (typeof obj.notes === "string" && obj.notes.trim()) ||
      (typeof obj.description === "string" && obj.description.trim()) ||
      (typeof obj.justification === "string" && obj.justification.trim());

    if (candidateReason) {
      obj.reason = candidateReason;
    } else {
      const cat = typeof obj.category === "string" ? obj.category.trim() : "email";
      obj.reason = `Classified as ${cat} based on sender and content.`;
    }
  } else {
    obj.reason = obj.reason.trim();
  }

  // 2. Normalize category (case-insensitive and singular forms)
  if (typeof obj.category === "string") {
    let cat = obj.category.trim().toLowerCase();
    if (cat === "newsletter") cat = "newsletters";
    if (cat === "receipt") cat = "receipts";
    if (cat === "notification") cat = "notifications";
    if (EMAIL_CATEGORIES.includes(cat as EmailCategory)) {
      obj.category = cat;
    } else {
      obj.category = "other";
    }
  }

  // 3. Normalize importance
  if (typeof obj.importance === "string") {
    const imp = obj.importance.trim().toLowerCase();
    if (EMAIL_IMPORTANCE.includes(imp as EmailImportance)) {
      obj.importance = imp;
    } else if (imp.includes("high") || imp.includes("urgent")) {
      obj.importance = "high";
    } else if (imp.includes("low")) {
      obj.importance = "low";
    } else {
      obj.importance = "normal";
    }
  }

  // 4. Normalize urgency
  if (typeof obj.urgency === "string") {
    const urg = obj.urgency.trim().toLowerCase();
    if (EMAIL_URGENCY.includes(urg as EmailUrgency)) {
      obj.urgency = urg;
    } else if (urg.includes("urgent") || urg.includes("immediate")) {
      obj.urgency = "urgent";
    } else if (urg.includes("soon") || urg.includes("medium")) {
      obj.urgency = "soon";
    } else {
      obj.urgency = "none";
    }
  }

  // 5. Normalize actionRequired (handle string booleans)
  if (typeof obj.actionRequired === "string") {
    const val = obj.actionRequired.trim().toLowerCase();
    obj.actionRequired = val === "true" || val === "yes" || val === "1";
  } else if (typeof obj.actionRequired !== "boolean") {
    obj.actionRequired = false;
  }

  // 6. Normalize suggestedAction
  if (typeof obj.suggestedAction === "string") {
    const act = obj.suggestedAction.trim().toLowerCase();
    if (SUGGESTED_ACTIONS.includes(act as SuggestedAction)) {
      obj.suggestedAction = act;
    } else if (act.includes("archive")) {
      obj.suggestedAction = "archive_candidate";
    } else if (act.includes("label")) {
      obj.suggestedAction = "label";
    } else if (act.includes("review")) {
      obj.suggestedAction = "review";
    } else {
      // Unknown/unsupported model suggestions (e.g. delete_candidate) must not
      // be silently treated as safe "keep"; route them to human review.
      obj.suggestedAction = "review";
    }
  }

  // 7. Normalize confidence
  if (typeof obj.confidence === "string") {
    const num = parseFloat(obj.confidence);
    obj.confidence = isNaN(num) ? 0.75 : num;
  }
  if (typeof obj.confidence === "number") {
    let conf = obj.confidence;
    if (conf > 1 && conf <= 100) {
      conf = conf / 100;
    }
    obj.confidence = Math.max(0, Math.min(1, conf));
  } else if (obj.confidence === undefined || obj.confidence === null) {
    obj.confidence = 0.75;
  }

  return obj;
}

/**
 * Validates a single raw classification object against EmailClassificationSchema.
 */
export function parseEmailClassification(raw: unknown): EmailClassification {
  return EmailClassificationSchema.parse(normalizeClassificationRaw(raw));
}

/**
 * Validates an array of classification objects against EmailClassificationBatchSchema.
 */
export function parseEmailClassificationBatch(raw: unknown): EmailClassificationBatch {
  const normalized = Array.isArray(raw) ? raw.map((item) => normalizeClassificationRaw(item)) : raw;
  return EmailClassificationBatchSchema.parse(normalized);
}

/**
 * Stateful helper to extract balanced top-level JSON objects from text.
 * Handles concatenated JSON objects (JSON Lines or multiple code blocks)
 * and safely recovers completed objects even if generation was truncated.
 */
function extractJsonObjects(str: string): unknown[] {
  const objects: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escape = false;
  let start = -1;

  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (char === "\\") {
      escape = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (char === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (char === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          const candidate = str.slice(start, i + 1);
          try {
            objects.push(JSON.parse(candidate));
          } catch {
            // Ignore malformed candidate slice
          }
          start = -1;
        }
      }
    }
  }
  return objects;
}

/**
 * Extracts and validates an array of email classifications from model text output.
 * Handles bare JSON arrays, markdown-fenced ```json blocks, concatenated JSON objects,
 * thinking tags (<think>...</think>), or JSON embedded in explanatory text.
 * Throws a descriptive Error if no valid classifications can be parsed.
 */
export function extractEmailClassifications(text: string): EmailClassificationBatch {
  // 1. Strip reasoning/thinking tokens (e.g. Qwen / DeepSeek <think>...</think>)
  const cleanText = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  // 2. Try stripping markdown code fences (```json ... ``` or ``` ...)
  const fenceMatch = cleanText.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const candidateText = fenceMatch && fenceMatch[1] ? fenceMatch[1].trim() : cleanText;

  // 3. Locate outermost bracketed JSON structure if candidate is wrapped in prose
  let jsonStr = candidateText;
  const startIdx = jsonStr.indexOf("[");
  const endIdx = jsonStr.lastIndexOf("]");

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    jsonStr = jsonStr.slice(startIdx, endIdx + 1);
  } else {
    // If no array brackets found, test if it's a single JSON object wrapped in { ... }
    const objStart = jsonStr.indexOf("{");
    const objEnd = jsonStr.lastIndexOf("}");
    if (objStart !== -1 && objEnd !== -1 && objEnd > objStart) {
      jsonStr = jsonStr.slice(objStart, objEnd + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (err) {
    // Fallback: extract individual top-level JSON objects (handles multiple objects like {...}\n{...})
    const extracted = extractJsonObjects(candidateText);
    if (extracted.length > 0) {
      parsed = extracted;
    } else {
      throw new Error(
        `Failed to parse classification JSON from model output: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  // Handle single object returned when an array was expected
  if (!Array.isArray(parsed) && typeof parsed === "object" && parsed !== null) {
    const container = parsed as Record<string, unknown>;
    if (Array.isArray(container.classifications)) {
      parsed = container.classifications;
    } else if (Array.isArray(container.items)) {
      parsed = container.items;
    } else {
      parsed = [parsed];
    }
  }

  if (Array.isArray(parsed)) {
    // Flatten any nested containers or filter valid classification objects
    const items: unknown[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object") {
        const container = item as Record<string, unknown>;
        if (Array.isArray(container.classifications)) {
          items.push(...container.classifications.map(normalizeClassificationRaw));
        } else if (Array.isArray(container.items)) {
          items.push(...container.items.map(normalizeClassificationRaw));
        } else {
          items.push(normalizeClassificationRaw(item));
        }
      }
    }
    return EmailClassificationBatchSchema.parse(items);
  }

  return EmailClassificationBatchSchema.parse(
    Array.isArray(parsed)
      ? parsed.map(normalizeClassificationRaw)
      : [normalizeClassificationRaw(parsed)],
  );
}
