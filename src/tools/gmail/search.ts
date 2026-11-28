/**
 * `gmail_search_threads` tool — searches email threads in the user's Gmail inbox.
 *
 * Strictly read-only (RFC 3501 query syntax: `is:unread`, `from:someone`, `newer_than:2d`).
 */
import { z } from "zod";
import type { ToolDef } from "../../core/types.js";
import type { GmailClient, GmailThreadSummary } from "./gmail-client.js";

const SearchArgsSchema = z.object({
  query: z
    .string()
    .describe(
      "Gmail search query string, using standard Gmail search operators (e.g. 'is:unread', 'from:alice@example.com', 'subject:invoice', 'label:INBOX newer_than:7d')",
    ),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(5)
    .describe("Maximum number of thread summaries to return (between 1 and 20, default 5)"),
});

export type GmailSearchArgs = z.infer<typeof SearchArgsSchema>;

export interface GmailSearchResult {
  query: string;
  count: number;
  threads: GmailThreadSummary[];
}

export function createGmailSearchTool(client: GmailClient): ToolDef<GmailSearchArgs> {
  return {
    name: "gmail_search_threads",
    description:
      "Search the user's Gmail inbox for email threads matching a query. " +
      "Returns a list of threads with their IDs and text preview snippets in descending order of received date. " +
      "Use this to find unread emails (e.g. query: 'is:unread'), emails from specific senders, or emails about specific topics.",
    schema: SearchArgsSchema,
    handler: async (args, ctx): Promise<GmailSearchResult> => {
      const threads = await client.searchThreads(
        { query: args.query, maxResults: args.maxResults },
        ctx.signal,
      );
      return {
        query: args.query,
        count: threads.length,
        threads,
      };
    },
  };
}
