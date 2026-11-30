/**
 * Deterministic inbox labeling and safety policy — Phase 6 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 *
 * Enforces Phase 6 invariants:
 * 1. Keep actionable, urgent, and uncertain messages in INBOX.
 * 2. Do not archive a message solely because the model assigned low importance.
 * 3. Preserve all existing labels.
 * 4. Do not mark messages as read automatically until evaluated.
 * 5. Strictly non-destructive operations (no deletions, forwards, or sends).
 */
import type { EmailClassification } from "./types.js";

export const DEFAULT_LABEL_TAXONOMY = {
  actionRequired: "AI/Action Required",
  important: "AI/Important",
  finance: "AI/Finance",
  receipts: "AI/Receipts",
  newsletters: "AI/Newsletters",
  notifications: "AI/Notifications",
  social: "AI/Social",
  review: "AI/Review",
} as const;

export type LabelTaxonomyKey = keyof typeof DEFAULT_LABEL_TAXONOMY;

export interface PolicyOptions {
  /** Minimum confidence threshold below which messages are marked for review (default 0.60). */
  minConfidenceThreshold?: number;
  /** Custom label taxonomy mappings. */
  taxonomy?: Partial<typeof DEFAULT_LABEL_TAXONOMY>;
  /** Existing label display names already present on the message (to apply only delta labels). */
  currentLabels?: string[];
  /** Allow marking messages as read (strictly false by default per Phase 6 invariants). */
  allowMarkAsRead?: boolean;
  /** Allow archiving non-actionable, safe archive-candidate emails (removes INBOX label; strictly false by default). */
  allowArchiving?: boolean;
}

export interface PolicyDecision {
  /** Label display names that should be applied to this email. */
  labelsToApply: string[];
  /** Label display names or IDs to remove (strictly empty in Phase 6 to preserve existing labels). */
  labelsToRemove: string[];
  /** Whether the email must remain visible in INBOX. */
  keepInInbox: boolean;
  /** Whether the message is an archive candidate (strictly advisory report metric; no auto-archive). */
  archiveCandidate: boolean;
  /** Primary human-readable explanation of why this policy decision was made. */
  reason: string;
  /** Detailed list of policy evaluation reasons for auditability. */
  reasons: string[];
}

/**
 * Deterministically decides which labels to apply and whether to retain the message in INBOX.
 * Complies strictly with the 5 non-destructive invariants of Phase 6.
 */
export function evaluateInboxPolicy(
  classification: EmailClassification,
  options?: PolicyOptions,
  explicitCurrentLabels?: string[],
): PolicyDecision {
  const minConfidence = options?.minConfidenceThreshold ?? 0.6;
  const taxonomy = { ...DEFAULT_LABEL_TAXONOMY, ...options?.taxonomy };
  const current = explicitCurrentLabels ?? options?.currentLabels ?? [];
  const currentSet = new Set(current.map((l) => l.toLowerCase()));

  const targetLabels = new Set<string>();
  const reasons: string[] = [];

  // 1. Uncertainty & Low-Confidence Safeguard:
  // Low confidence (< threshold) or ambiguous suggestedAction always routes to Review and stays in INBOX
  const isLowConfidence = classification.confidence < minConfidence;
  const isReviewSuggested = classification.suggestedAction === "review";

  if (isLowConfidence || isReviewSuggested) {
    targetLabels.add(taxonomy.review);
    reasons.push(
      isLowConfidence
        ? `Confidence (${classification.confidence.toFixed(2)}) is below threshold (${minConfidence}); routed to ${taxonomy.review}.`
        : `Model suggested review; routed to ${taxonomy.review}.`,
    );

    const deltaLabels = Array.from(targetLabels).filter(
      (name) => !currentSet.has(name.toLowerCase()),
    );

    return {
      labelsToApply: deltaLabels,
      labelsToRemove: [],
      keepInInbox: true,
      archiveCandidate: false,
      reason: reasons[0]!,
      reasons,
    };
  }

  // 2. Actionability and Urgency Invariant:
  // Urgent or action-required emails receive AI/Action Required and remain in INBOX
  if (classification.actionRequired || classification.urgency === "urgent") {
    targetLabels.add(taxonomy.actionRequired);
    reasons.push(
      classification.urgency === "urgent"
        ? `Urgent attention required; marked with ${taxonomy.actionRequired}.`
        : `Action required by recipient; marked with ${taxonomy.actionRequired}.`,
    );
  }

  // 3. Inherent Importance:
  if (classification.importance === "high") {
    targetLabels.add(taxonomy.important);
    reasons.push(`High inherent importance; marked with ${taxonomy.important}.`);
  }

  // 4. Category-based label mappings:
  switch (classification.category) {
    case "finance":
      targetLabels.add(taxonomy.finance);
      reasons.push(`Classified as finance; marked with ${taxonomy.finance}.`);
      break;
    case "receipts":
      targetLabels.add(taxonomy.receipts);
      reasons.push(`Classified as receipts; marked with ${taxonomy.receipts}.`);
      break;
    case "newsletters":
      targetLabels.add(taxonomy.newsletters);
      reasons.push(`Classified as newsletters; marked with ${taxonomy.newsletters}.`);
      break;
    case "notifications":
      targetLabels.add(taxonomy.notifications);
      reasons.push(`Classified as notifications; marked with ${taxonomy.notifications}.`);
      break;
    case "social":
      targetLabels.add(taxonomy.social);
      reasons.push(`Classified as social; marked with ${taxonomy.social}.`);
      break;
    case "work":
    case "personal":
    case "other":
    default:
      reasons.push(
        `Category '${classification.category}' retained without additional category label.`,
      );
      break;
  }

  // 5. INBOX Retention Invariant & Low-Importance Safeguard:
  // "Keep actionable, urgent, and uncertain messages in the inbox."
  // "Do not archive a message solely because the model assigned low importance."
  const isHighPriority =
    classification.actionRequired ||
    classification.importance === "high" ||
    classification.urgency !== "none";

  const isSolelyLowImportance =
    classification.importance === "low" &&
    !classification.actionRequired &&
    classification.urgency === "none";

  // Archive candidate is true ONLY when not high priority, suggestedAction is archive_candidate, and safe
  const archiveCandidate =
    !isHighPriority &&
    classification.suggestedAction === "archive_candidate" &&
    classification.confidence >= 0.75;

  const keepInInbox = archiveCandidate
    ? false
    : isHighPriority || classification.suggestedAction === "keep" || !isSolelyLowImportance;

  const allowArchiving = options?.allowArchiving ?? false;
  const allowMarkAsRead = options?.allowMarkAsRead ?? false;
  const labelsToRemove: string[] = [];

  if (archiveCandidate) {
    if (allowArchiving) {
      labelsToRemove.push("INBOX");
      reasons.push("Archive candidate: INBOX label marked for removal per archive policy.");
    } else {
      reasons.push("Identified as archive candidate (advisory report metric; retained in INBOX).");
    }
  } else if (keepInInbox) {
    reasons.push("Retained in INBOX per safety policy.");
  }

  // Opt-in Read Status Management (Phase 8B):
  // When allowMarkAsRead is explicitly enabled, safe non-actionable emails (e.g. archive candidates,
  // low-priority newsletters, receipts, notifications, or social emails with high confidence)
  // have the UNREAD system label marked for removal.
  if (allowMarkAsRead) {
    const isSafeToMarkRead =
      archiveCandidate ||
      (!isHighPriority &&
        !classification.actionRequired &&
        ["newsletters", "receipts", "notifications", "social"].includes(classification.category) &&
        classification.confidence >= 0.75);

    if (isSafeToMarkRead) {
      labelsToRemove.push("UNREAD");
      reasons.push(
        "Safe non-actionable email: UNREAD label marked for removal per read-status policy.",
      );
    }
  }

  // 6. Preserve Existing Labels Invariant:
  // Only apply delta labels that are not already present on the message
  const deltaLabels = Array.from(targetLabels).filter(
    (name) => !currentSet.has(name.toLowerCase()),
  );

  return {
    labelsToApply: deltaLabels,
    labelsToRemove,
    keepInInbox,
    archiveCandidate,
    reason: reasons[0] || `Evaluated category '${classification.category}'.`,
    reasons,
  };
}
