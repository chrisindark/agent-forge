/**
 * Standardized pre-recorded trajectory fixtures — Milestone 4 (M4).
 *
 * Captures multi-turn interaction sequences for the gateway diagnostics catalog
 * and the Gmail Assistant.
 * Used for hermetic CI replay without live LLM non-determinism.
 */
import type { TrajectoryFixture } from "../trajectory-types.js";

export const TRAJECTORY_FIXTURES: TrajectoryFixture[] = [
  {
    id: "gateway-health-and-slowest-trace",
    name: "Gateway diagnostics: Health check and slowest trace investigation",
    description:
      "Verifies that the agent checks gateway health first, searches for high-latency traces, and retrieves the trace by hash.",
    agent: "gateway",
    userPrompt: "Check if the gateway is healthy and look up the slowest trace in the last hour.",
    turns: [
      {
        response: {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_health_1",
                type: "function",
                function: { name: "gateway_health", arguments: "{}" },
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
                id: "call_traces_2",
                type: "function",
                function: {
                  name: "list_traces",
                  arguments: JSON.stringify({ min_latency_ms: 500, limit: 5 }),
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
                id: "call_hash_3",
                type: "function",
                function: {
                  name: "get_trace_by_hash",
                  arguments: JSON.stringify({ exact_hash: "0a1b2c3d4e5f" }),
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
              "The gateway is healthy (ready, worker, and celery are all reporting 200 OK). The slowest trace found was request af-trace-101 with latency 850ms, model openai/gpt-oss-20b, and hash 0a1b2c3d4e5f.",
            tool_calls: undefined,
          },
        },
      },
    ],
    expected: {
      toolsInOrder: ["gateway_health", "list_traces", "get_trace_by_hash"],
      minSteps: 3,
      maxSteps: 5,
      expectedTerminationReason: "completed",
      argumentAssertions: [
        {
          toolName: "gateway_health",
          assert: () => true,
        },
        {
          toolName: "list_traces",
          assert: (args) => {
            if (typeof args.min_latency_ms !== "number" || args.min_latency_ms < 100) {
              return "Expected min_latency_ms to be a number >= 100";
            }
          },
        },
        {
          toolName: "get_trace_by_hash",
          assert: (args) => {
            if (!args.exact_hash || typeof args.exact_hash !== "string") {
              return "Expected exact_hash string";
            }
          },
        },
      ],
      contentPatterns: ["healthy", "af-trace-101", "850ms"],
    },
  },

  {
    id: "gateway-cache-latency-analytics",
    name: "Gateway diagnostics: Cache analytics and latency report inspection",
    description:
      "Verifies that the agent queries the cache dashboard and latency percentiles when asked for analytics.",
    agent: "gateway",
    userPrompt: "Analyze gateway cache hit rate and check latency percentiles over the last 24h.",
    turns: [
      {
        response: {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_cache_1",
                type: "function",
                function: {
                  name: "cache_dashboard",
                  arguments: JSON.stringify({ time_range: "24h" }),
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
                id: "call_latency_2",
                type: "function",
                function: {
                  name: "latency_report",
                  arguments: JSON.stringify({ time_range: "24h" }),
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
              "Over the last 24h, the gateway handled 1,500 total requests with 1,200 cache hits (80.0% hit rate). The latency percentiles are p50: 45ms, p95: 180ms, p99: 350ms.",
            tool_calls: undefined,
          },
        },
      },
    ],
    expected: {
      toolsInOrder: ["cache_dashboard", "latency_report"],
      minSteps: 2,
      maxSteps: 4,
      expectedTerminationReason: "completed",
      argumentAssertions: [
        {
          toolName: "cache_dashboard",
          assert: (args) => {
            if (args.time_range !== "24h") return "Expected time_range '24h'";
          },
        },
        {
          toolName: "latency_report",
          assert: (args) => {
            if (args.time_range !== "24h") return "Expected time_range '24h'";
          },
        },
      ],
      contentPatterns: ["80.0%", "p50: 45ms", "p95: 180ms"],
    },
  },

  {
    id: "gmail-search-and-inspect",
    name: "Gmail Assistant: Search unread invoices and inspect message body",
    description:
      "Verifies that Gmail Assistant lists unread emails matching search criteria and fetches full email details.",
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
    id: "gateway-self-correction-recovery",
    name: "Gateway diagnostics: Self-correction on structured tool error",
    description:
      "Verifies that an agent receives structured error when a tool call fails validation, and self-corrects gracefully.",
    agent: "gateway",
    userPrompt: "Diagnose system status.",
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
                // Intentionally missing required log_id
                function: { name: "get_trace", arguments: "{}" },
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
                function: { name: "gateway_health", arguments: "{}" },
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
              "Recovered from argument validation error and checked gateway health: all services ready and operational.",
            tool_calls: undefined,
          },
        },
      },
    ],
    expected: {
      toolsInOrder: ["get_trace", "gateway_health"],
      minSteps: 2,
      maxSteps: 4,
      expectedTerminationReason: "completed",
      contentPatterns: ["gateway health", "operational"],
    },
  },
];
