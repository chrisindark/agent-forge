/**
 * Standardized pre-recorded trajectory fixtures.
 *
 * Deterministic multi-turn interaction sequences for hermetic CI replay.
 */
import type { TrajectoryFixture } from "../trajectory-types.js";

export const TRAJECTORY_FIXTURES: TrajectoryFixture[] = [
  {
    id: "gmail-search-and-inspect",
    name: "Gmail Assistant: Search unread invoices and inspect message body",
    description:
      "Verifies that the agent lists unread emails matching search criteria and fetches full email details.",
    agent: "gmail-assistant",
    userPrompt: "Find unread invoices in my inbox and check who sent the latest one.",
    turns: [
      {
        response: {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_list_emails_1",
                type: "function",
                function: {
                  name: "list_emails",
                  arguments: JSON.stringify({
                    query: "label:INBOX is:unread invoice",
                    maxResults: 5,
                  }),
                },
              },
            ],
          },
        },
      },
      {
        response: {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_get_email_2",
                type: "function",
                function: {
                  name: "get_email",
                  arguments: JSON.stringify({ id: "msg-inv-99", format: "full" }),
                },
              },
            ],
          },
        },
      },
      {
        response: {
          message: {
            role: "assistant",
            content:
              "Found an unread invoice (ID: msg-inv-99) with subject 'Invoice #1042 Due' sent by billing@acme.corp for the amount of $120.00.",
            tool_calls: undefined,
          },
        },
      },
    ],
    expected: {
      toolsInOrder: ["list_emails", "get_email"],
      minSteps: 2,
      maxSteps: 4,
      expectedTerminationReason: "completed",
      argumentAssertions: [
        {
          toolName: "list_emails",
          assert: (args) => {
            if (typeof args.query !== "string" || !args.query.includes("invoice")) {
              return "Expected search query to include 'invoice'";
            }
          },
        },
        {
          toolName: "get_email",
          assert: (args) => {
            if (args.id !== "msg-inv-99") {
              return "Expected get_email id to be msg-inv-99";
            }
          },
        },
      ],
      contentPatterns: ["billing@acme.corp", "Invoice #1042 Due"],
    },
  },

  {
    id: "gmail-self-correction-recovery",
    name: "Gmail assistant: self-correction on structured tool error",
    description:
      "Verifies that an agent receives structured validation error and self-corrects with a valid tool call.",
    agent: "gmail-assistant",
    userPrompt: "Get the latest unread email details.",
    turns: [
      {
        response: {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_err_1",
                type: "function",
                // Intentionally missing required id
                function: { name: "get_email", arguments: "{}" },
              },
            ],
          },
        },
      },
      {
        response: {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_correct_2",
                type: "function",
                function: {
                  name: "get_email",
                  arguments: JSON.stringify({ id: "msg-inv-99", format: "full" }),
                },
              },
            ],
          },
        },
      },
      {
        response: {
          message: {
            role: "assistant",
            content:
              "Recovered from argument validation error and fetched the message: Invoice #1042 Due from billing@acme.corp.",
            tool_calls: undefined,
          },
        },
      },
    ],
    expected: {
      toolsInOrder: ["get_email", "get_email"],
      minSteps: 2,
      maxSteps: 4,
      expectedTerminationReason: "completed",
      contentPatterns: ["Invoice #1042 Due", "billing@acme.corp"],
    },
  },
];
