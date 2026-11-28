/**
 * `list_emails` and `get_email` tools — retrieve email messages and details from Gmail.
 *
 * Implements Phase 4 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 * Strictly read-only tools adhering to ToolDef<TArgs, TResult>.
 */
import { z } from "zod";
import type { ToolDef } from "../../core/types.js";
import type {
  GmailClient,
  GmailListMessagesResponse,
  GmailMessageDetail,
} from "./gmail-client.js";

// ============================================================================
// 1. list_emails
// ============================================================================

export const ListEmailsArgsSchema = z.object({
  query: z
    .string()
    .optional()
    .describe(
      "Gmail search query filter using standard Gmail search operators (e.g. 'is:unread', 'from:alice@example.com', 'subject:invoice', 'label:INBOX newer_than:7d'). To list all unread emails, pass 'is:unread'.",
    ),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(10)
    .describe("Maximum number of email messages to list (between 1 and 50, default 10)"),
  pageToken: z
    .string()
    .optional()
    .describe("Page token to retrieve a specific page of results in the list"),
  labelIds: z
    .array(z.string())
    .optional()
    .describe("Only return messages matching these label IDs (e.g. ['INBOX', 'UNREAD'])"),
  includeSpamTrash: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include messages from SPAM and TRASH in the results (default false)"),
});

export type ListEmailsArgs = z.infer<typeof ListEmailsArgsSchema>;

export interface ListEmailsResult extends GmailListMessagesResponse {}

export function createListEmailsTool(client: GmailClient): ToolDef<ListEmailsArgs> {
  return {
    name: "list_emails",
    description:
      "List email messages from the user's Gmail mailbox matching optional query filters or label IDs. " +
      "Returns message IDs and thread IDs in descending order of received date. To find unread emails, pass query: 'is:unread'. Use get_email to inspect individual message contents.",
    schema: ListEmailsArgsSchema,
    mutating: false,
    handler: async (args, ctx): Promise<ListEmailsResult> => {
      return client.listMessages(
        {
          query: args.query,
          maxResults: args.maxResults,
          pageToken: args.pageToken,
          labelIds: args.labelIds,
          includeSpamTrash: args.includeSpamTrash,
        },
        ctx.signal,
      );
    },
  };
}

export const createGmailListEmailsTool = createListEmailsTool;

// ============================================================================
// 2. get_email
// ============================================================================

export const GetEmailArgsSchema = z.object({
  id: z
    .string()
    .min(1)
    .describe("The unique ID of the Gmail email message to retrieve"),
  format: z
    .enum(["full", "metadata", "minimal"])
    .optional()
    .default("full")
    .describe("Format of the message representation: 'full' (parsed headers and body text), 'metadata' (headers only), or 'minimal'"),
});

export type GetEmailArgs = z.infer<typeof GetEmailArgsSchema>;

export interface GetEmailResult extends GmailMessageDetail {}

export function createGetEmailTool(client: GmailClient): ToolDef<GetEmailArgs> {
  return {
    name: "get_email",
    description:
      "Retrieve details of a specific Gmail email message by its ID. " +
      "Returns parsed sender, recipient, subject, date, snippet, label IDs, and decoded body text.",
    schema: GetEmailArgsSchema,
    mutating: false,
    handler: async (args, ctx): Promise<GetEmailResult> => {
      return client.getMessage(
        args.id,
        { format: args.format },
        ctx.signal,
      );
    },
  };
}

export const createGmailGetEmailTool = createGetEmailTool;
