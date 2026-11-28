/**
 * `mark_email_read` and `mark_email_unread` tools — modify the UNREAD label on Gmail messages.
 *
 * Implements opt-in read status management for Phase 8B of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 * Mutating tools adhering to ToolDef<TArgs, TResult>.
 */
import { z } from "zod";
import type { ToolDef } from "../../core/types.js";
import type {
  GmailClient,
  GmailModifyMessageResponse,
} from "./gmail-client.js";

// ============================================================================
// 1. mark_email_read
// ============================================================================

export const MarkEmailReadArgsSchema = z.object({
  messageId: z
    .string()
    .min(1)
    .describe("The unique ID of the Gmail email message to mark as read"),
});

export type MarkEmailReadArgs = z.infer<typeof MarkEmailReadArgsSchema>;

export interface MarkEmailReadResult extends GmailModifyMessageResponse {}

export function createMarkEmailReadTool(client: GmailClient): ToolDef<MarkEmailReadArgs> {
  return {
    name: "mark_email_read",
    description:
      "Mark an email message in the user's Gmail mailbox as read by removing the UNREAD system label.",
    schema: MarkEmailReadArgsSchema,
    mutating: true,
    handler: async (args, ctx): Promise<MarkEmailReadResult> => {
      return client.modifyMessage(
        args.messageId,
        {
          removeLabelIds: ["UNREAD"],
        },
        ctx.signal,
      );
    },
  };
}

export const createGmailMarkEmailReadTool = createMarkEmailReadTool;

// ============================================================================
// 2. mark_email_unread
// ============================================================================

export const MarkEmailUnreadArgsSchema = z.object({
  messageId: z
    .string()
    .min(1)
    .describe("The unique ID of the Gmail email message to mark as unread"),
});

export type MarkEmailUnreadArgs = z.infer<typeof MarkEmailUnreadArgsSchema>;

export interface MarkEmailUnreadResult extends GmailModifyMessageResponse {}

export function createMarkEmailUnreadTool(client: GmailClient): ToolDef<MarkEmailUnreadArgs> {
  return {
    name: "mark_email_unread",
    description:
      "Mark an email message in the user's Gmail mailbox as unread by adding the UNREAD system label.",
    schema: MarkEmailUnreadArgsSchema,
    mutating: true,
    handler: async (args, ctx): Promise<MarkEmailUnreadResult> => {
      return client.modifyMessage(
        args.messageId,
        {
          addLabelIds: ["UNREAD"],
        },
        ctx.signal,
      );
    },
  };
}

export const createGmailMarkEmailUnreadTool = createMarkEmailUnreadTool;
