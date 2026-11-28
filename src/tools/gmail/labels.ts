/**
 * `list_labels`, `create_label`, and `apply_label` tools — manage Gmail labels.
 *
 * Implements Phase 4 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 * `list_labels` is read-only; `create_label` and `apply_label` are marked mutating: true.
 */
import { z } from "zod";
import type { ToolDef } from "../../core/types.js";
import type {
  GmailClient,
  GmailLabel,
  GmailModifyMessageResponse,
} from "./gmail-client.js";

// ============================================================================
// 1. list_labels
// ============================================================================

export const ListLabelsArgsSchema = z.object({
  type: z
    .enum(["all", "system", "user"])
    .optional()
    .default("all")
    .describe("Filter labels by type: 'system', 'user', or 'all' (default 'all')"),
});

export type ListLabelsArgs = z.infer<typeof ListLabelsArgsSchema>;

export interface ListLabelsResult {
  labels: GmailLabel[];
  count: number;
}

export function createListLabelsTool(client: GmailClient): ToolDef<ListLabelsArgs> {
  return {
    name: "list_labels",
    description:
      "List all labels in the user's Gmail mailbox, including system labels (INBOX, UNREAD, STARRED, SENT) " +
      "and custom user-defined labels.",
    schema: ListLabelsArgsSchema,
    mutating: false,
    handler: async (args, ctx): Promise<ListLabelsResult> => {
      const all = await client.listLabels(ctx.signal);
      const filtered =
        args.type === "all"
          ? all
          : all.filter((l) => (l.type ? l.type.toLowerCase() === args.type : true));
      return {
        labels: filtered,
        count: filtered.length,
      };
    },
  };
}

export const createGmailListLabelsTool = createListLabelsTool;

// ============================================================================
// 2. create_label
// ============================================================================

export const CreateLabelArgsSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .describe("Display name for the new Gmail label (e.g. 'AI/Action Required', 'AI/Important', 'Finance')"),
  labelListVisibility: z
    .enum(["labelShow", "labelShowIfUnread", "labelHide"])
    .optional()
    .default("labelShow")
    .describe("Visibility of the label in the label list in the Gmail web interface"),
  messageListVisibility: z
    .enum(["show", "hide"])
    .optional()
    .default("show")
    .describe("Visibility of the label in the message list in the Gmail web interface"),
});

export type CreateLabelArgs = z.infer<typeof CreateLabelArgsSchema>;

export interface CreateLabelResult extends GmailLabel {}

export function createCreateLabelTool(client: GmailClient): ToolDef<CreateLabelArgs> {
  return {
    name: "create_label",
    description:
      "Create a new user label in the user's Gmail mailbox. " +
      "Useful for setting up classification categories (e.g. 'AI/Action Required', 'AI/Important').",
    schema: CreateLabelArgsSchema,
    mutating: true,
    handler: async (args, ctx): Promise<CreateLabelResult> => {
      return client.createLabel(
        {
          name: args.name,
          labelListVisibility: args.labelListVisibility,
          messageListVisibility: args.messageListVisibility,
        },
        ctx.signal,
      );
    },
  };
}

export const createGmailCreateLabelTool = createCreateLabelTool;

// ============================================================================
// 3. apply_label
// ============================================================================

export const ApplyLabelArgsSchema = z.object({
  messageId: z
    .string()
    .min(1)
    .describe("The unique ID of the Gmail email message to modify"),
  addLabelIds: z
    .array(z.string())
    .optional()
    .default([])
    .describe("List of Gmail label IDs to add to the message (e.g. ['Label_1', 'STARRED'])"),
  removeLabelIds: z
    .array(z.string())
    .optional()
    .default([])
    .describe("List of Gmail label IDs to remove from the message (e.g. ['UNREAD', 'INBOX'])"),
});

export type ApplyLabelArgs = z.infer<typeof ApplyLabelArgsSchema>;

export interface ApplyLabelResult extends GmailModifyMessageResponse {}

export function createApplyLabelTool(client: GmailClient): ToolDef<ApplyLabelArgs> {
  return {
    name: "apply_label",
    description:
      "Apply or remove labels on an email message in the user's Gmail mailbox by adding or removing label IDs.",
    schema: ApplyLabelArgsSchema,
    mutating: true,
    handler: async (args, ctx): Promise<ApplyLabelResult> => {
      return client.modifyMessage(
        args.messageId,
        {
          addLabelIds: args.addLabelIds,
          removeLabelIds: args.removeLabelIds,
        },
        ctx.signal,
      );
    },
  };
}

export const createGmailApplyLabelTool = createApplyLabelTool;
