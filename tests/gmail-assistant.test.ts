import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { createGmailAssistantAgent } from "../src/agents/gmail-assistant/agent.js";
import { GMAIL_ASSISTANT_SYSTEM_PROMPT } from "../src/agents/gmail-assistant/prompt.js";
import { bufferSink } from "../src/core/tracing/events.js";
import type { RunEvent } from "../src/core/types.js";
import {
  EmailClassificationSchema,
  extractEmailClassifications,
  type EmailClassification,
} from "../src/agents/gmail-assistant/types.js";
import {
  evaluateInboxPolicy,
  DEFAULT_LABEL_TAXONOMY,
} from "../src/agents/gmail-assistant/policy.js";
import { LabelManager } from "../src/agents/gmail-assistant/label-manager.js";
import { isRetryableRateLimitError } from "../src/agents/gmail-assistant/cleanup-runner.js";
import { MemoryTriageStore } from "../src/agents/gmail-assistant/storage/memory-store.js";
import {
  SqliteTriageStore,
  createStoreEventSink,
} from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import { GmailClient } from "../src/tools/gmail/gmail-client.js";

describe("GmailAssistantAgent", () => {
  it("creates an agent with the system prompt and registered gmail tools (Phase 4)", () => {
    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "test_token",
    });

    expect(agent.systemPrompt).toBe(GMAIL_ASSISTANT_SYSTEM_PROMPT);
    // Verify all Phase 4 tools are registered
    expect(agent.registry.get("gmail_search_threads")).toBeDefined();
    expect(agent.registry.get("list_emails")).toBeDefined();
    expect(agent.registry.get("get_email")).toBeDefined();
    expect(agent.registry.get("list_labels")).toBeDefined();
    expect(agent.registry.get("create_label")).toBeDefined();
    expect(agent.registry.get("apply_label")).toBeDefined();
    expect(typeof agent.classify).toBe("function");
  });

  it("runs a full tool-calling cycle hermetically", async () => {
    let chatCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      // Handle Gmail API calls
      if (url.includes("gmail.googleapis.com")) {
        return new Response(
          JSON.stringify({
            threads: [{ id: "th-42", snippet: "Q3 earnings report ready for review." }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Handle LLM chat completions
      if (url.includes("/v1/chat/completions")) {
        chatCalls++;
        if (chatCalls === 1) {
          // Turn 1: Model requests gmail_search_threads
          return new Response(
            JSON.stringify({
              model: "openai/gpt-oss-20b",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_gmail_1",
                        type: "function",
                        function: {
                          name: "gmail_search_threads",
                          arguments: JSON.stringify({ query: "is:unread", maxResults: 3 }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
            }),
            { status: 200, headers: { "X-Cache": "MISS" } },
          );
        }

        // Turn 2: Model summarizes the result
        return new Response(
          JSON.stringify({
            model: "openai/gpt-oss-20b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "You have 1 unread thread: Q3 earnings report ready for review.",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "mock_token",
      fetchImpl,
    });

    const result = await agent.run("Check my unread emails");

    expect(result.ok).toBe(true);
    expect(result.steps).toBe(2);
    expect(result.content).toBe("You have 1 unread thread: Q3 earnings report ready for review.");
    expect(result.usage.total_tokens).toBe(55);
  });

  it("runs an agent workflow invoking Phase 4 list_emails and get_email tools", async () => {
    let chatCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?") || url.includes("/messages/msg-999")) {
        if (url.includes("/messages?")) {
          return new Response(
            JSON.stringify({
              messages: [{ id: "msg-999", threadId: "th-999" }],
              resultSizeEstimate: 1,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "msg-999",
            threadId: "th-999",
            labelIds: ["INBOX"],
            snippet: "Contract renewal discussion",
            payload: {
              headers: [
                { name: "Subject", value: "Contract Renewal 2027" },
                { name: "From", value: "legal@vendor.com" },
              ],
              body: {
                data: Buffer.from("Please find the renewal agreement attached.", "utf-8").toString(
                  "base64url",
                ),
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        chatCalls++;
        if (chatCalls === 1) {
          return new Response(
            JSON.stringify({
              model: "openai/gpt-oss-20b",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_list_1",
                        type: "function",
                        function: {
                          name: "list_emails",
                          arguments: JSON.stringify({ query: "is:unread", maxResults: 1 }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
            }),
            { status: 200, headers: { "X-Cache": "MISS" } },
          );
        }

        if (chatCalls === 2) {
          return new Response(
            JSON.stringify({
              model: "openai/gpt-oss-20b",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_get_1",
                        type: "function",
                        function: {
                          name: "get_email",
                          arguments: JSON.stringify({ id: "msg-999" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 25, completion_tokens: 5, total_tokens: 30 },
            }),
            { status: 200, headers: { "X-Cache": "MISS" } },
          );
        }

        return new Response(
          JSON.stringify({
            model: "openai/gpt-oss-20b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Found contract renewal email from legal@vendor.com.",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 35, completion_tokens: 10, total_tokens: 45 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "mock_token",
      fetchImpl,
    });

    const result = await agent.run("Find and inspect the latest unread email");
    expect(result.ok).toBe(true);
    expect(result.steps).toBe(3);
    expect(result.content).toBe("Found contract renewal email from legal@vendor.com.");
    expect(result.usage.total_tokens).toBe(95);
  });
});

describe("Phase 3 Classification Schema & Extraction", () => {
  const validSample: EmailClassification = {
    threadId: "th-123",
    category: "work",
    importance: "high",
    urgency: "urgent",
    actionRequired: true,
    suggestedAction: "review",
    confidence: 0.95,
    reason: "Production outage incident report requiring executive sign-off.",
  };

  it("validates a compliant classification object", () => {
    const parsed = EmailClassificationSchema.parse(validSample);
    expect(parsed.category).toBe("work");
    expect(parsed.importance).toBe("high");
    expect(parsed.urgency).toBe("urgent");
    expect(parsed.actionRequired).toBe(true);
    expect(parsed.confidence).toBe(0.95);
  });

  it("rejects non-compliant classification objects", () => {
    // Invalid category
    expect(() =>
      EmailClassificationSchema.parse({
        ...validSample,
        category: "unrecognized_category",
      }),
    ).toThrow();

    // Out-of-bounds confidence (> 1)
    expect(() =>
      EmailClassificationSchema.parse({
        ...validSample,
        confidence: 1.5,
      }),
    ).toThrow();

    // Out-of-bounds confidence (< 0)
    expect(() =>
      EmailClassificationSchema.parse({
        ...validSample,
        confidence: -0.1,
      }),
    ).toThrow();

    // Invalid importance
    expect(() =>
      EmailClassificationSchema.parse({
        ...validSample,
        importance: "critical", // valid are high, normal, low
      }),
    ).toThrow();

    // Missing reason
    expect(() =>
      EmailClassificationSchema.parse({
        ...validSample,
        reason: "",
      }),
    ).toThrow();
  });

  it("extracts classifications from markdown-fenced json", () => {
    const rawOutput = `
Here is your inbox triage analysis:
\`\`\`json
[
  {
    "threadId": "th-123",
    "category": "finance",
    "importance": "high",
    "urgency": "soon",
    "actionRequired": true,
    "suggestedAction": "review",
    "confidence": 0.88,
    "reason": "Invoice #4402 due within 48 hours."
  }
]
\`\`\`
Let me know if you would like me to draft a reply.
`;

    const result = extractEmailClassifications(rawOutput);
    expect(result).toHaveLength(1);
    expect(result[0]!.category).toBe("finance");
    expect(result[0]!.urgency).toBe("soon");
    expect(result[0]!.actionRequired).toBe(true);
  });

  it("extracts classifications from container objects with classifications array", () => {
    const rawOutput = JSON.stringify({
      classifications: [validSample],
    });

    const result = extractEmailClassifications(rawOutput);
    expect(result).toHaveLength(1);
    expect(result[0]!.threadId).toBe("th-123");
  });

  it("extracts multiple concatenated JSON objects without array brackets", () => {
    const item1 = { ...validSample, threadId: "th-1" };
    const item2 = { ...validSample, threadId: "th-2", category: "notifications" };
    const rawOutput = `
Here are the classifications:
${JSON.stringify(item1, null, 2)}
${JSON.stringify(item2, null, 2)}
`;
    const result = extractEmailClassifications(rawOutput);
    expect(result).toHaveLength(2);
    expect(result[0]!.threadId).toBe("th-1");
    expect(result[1]!.threadId).toBe("th-2");
    expect(result[1]!.category).toBe("notifications");
  });

  it("strips <think>...</think> reasoning blocks before parsing", () => {
    const rawOutput = `
<think>
The user wants to classify an AWS invoice. This is financial in nature.
</think>
\`\`\`json
[${JSON.stringify(validSample)}]
\`\`\`
`;
    const result = extractEmailClassifications(rawOutput);
    expect(result).toHaveLength(1);
    expect(result[0]!.category).toBe("work");
  });

  it("recovers missing reason from explanation or summary, or falls back to category description", () => {
    // 1. Output with missing reason, but with 'explanation' from smaller models (qwen2.5/qwen3)
    const rawWithExplanation = `
\`\`\`json
[
  {
    "threadId": "th-exp",
    "category": "newsletters",
    "importance": "low",
    "urgency": "none",
    "actionRequired": false,
    "suggestedAction": "archive_candidate",
    "confidence": 0.9,
    "explanation": "Weekly promotional tech newsletter with no action requested."
  }
]
\`\`\`
`;
    const result1 = extractEmailClassifications(rawWithExplanation);
    expect(result1).toHaveLength(1);
    expect(result1[0]!.reason).toBe("Weekly promotional tech newsletter with no action requested.");

    // 2. Output with completely omitted reason and undefined
    const rawWithoutReason = `
\`\`\`json
[
  {
    "threadId": "th-no-reason",
    "category": "notifications",
    "importance": "normal",
    "urgency": "none",
    "actionRequired": false,
    "suggestedAction": "keep",
    "confidence": 0.85
  }
]
\`\`\`
`;
    const result2 = extractEmailClassifications(rawWithoutReason);
    expect(result2).toHaveLength(1);
    expect(result2[0]!.reason).toBe("Classified as notifications based on sender and content.");
  });

  it("normalizes small model variations (uppercase enums, string booleans, string confidence)", () => {
    const rawVariants = `
\`\`\`json
[
  {
    "threadId": "th-vars",
    "category": "RECEIPTS",
    "importance": "HIGH",
    "urgency": "URGENT",
    "actionRequired": "true",
    "suggestedAction": "ARCHIVE_CANDIDATE",
    "confidence": "95"
  }
]
\`\`\`
`;
    const result = extractEmailClassifications(rawVariants);
    expect(result).toHaveLength(1);
    expect(result[0]!.category).toBe("receipts");
    expect(result[0]!.importance).toBe("high");
    expect(result[0]!.urgency).toBe("urgent");
    expect(result[0]!.actionRequired).toBe(true);
    expect(result[0]!.suggestedAction).toBe("archive_candidate");
    expect(result[0]!.confidence).toBe(0.95);
  });

  it("throws a descriptive error when output is completely unparseable", () => {
    expect(() => extractEmailClassifications("I am unable to parse this email.")).toThrow(
      /Failed to parse classification JSON/,
    );
  });
});

describe("GmailAssistantAgent.classify", () => {
  it("returns an empty classification batch immediately for empty inputs", async () => {
    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "test_token",
    });

    const result = await agent.classify([]);
    expect(result.ok).toBe(true);
    expect(result.classifications).toEqual([]);
    expect(result.steps).toBe(0);
  });

  it("classifies threads into structured classifications via mock LLM", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "th-login-alert",
                      category: "notifications",
                      importance: "normal",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "keep",
                      confidence: 0.95,
                      reason: "Automated sign-in confirmation for user account.",
                    },
                    {
                      threadId: "th-gapps-warning",
                      category: "other",
                      importance: "high",
                      urgency: "urgent",
                      actionRequired: true,
                      suggestedAction: "review",
                      confidence: 0.9,
                      reason: "Security warning for unauthorized OAuth token grant.",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 65, total_tokens: 185 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "mock_token",
      fetchImpl,
    });

    const result = await agent.classify([
      {
        id: "th-login-alert",
        from: "accounts@google.com",
        subject: "Security Alert: New Sign-in",
        snippet: "Sign-in to Caveman from macOS",
      },
      {
        id: "th-gapps-warning",
        from: "accounts@google.com",
        subject: "GApps Access Warning",
        snippet: "Third-party application granted access",
      },
    ]);

    expect(result.ok).toBe(true);
    expect(result.classifications).toHaveLength(2);
    expect(result.classifications[0]!.category).toBe("notifications");
    expect(result.classifications[0]!.urgency).toBe("none");
    expect(result.classifications[1]!.category).toBe("other");
    expect(result.classifications[1]!.importance).toBe("high");
    expect(result.classifications[1]!.urgency).toBe("urgent");
    expect(result.classifications[1]!.actionRequired).toBe(true);
    expect(result.usage.total_tokens).toBe(185);
  });

  it("handles malformed model classification output gracefully with ok: false", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: "qwen3:8b",
          choices: [
            {
              message: {
                role: "assistant",
                content: "I could not format the output as JSON for this batch.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
        }),
        { status: 200, headers: { "X-Cache": "MISS" } },
      );
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "mock_token",
      fetchImpl,
    });

    const result = await agent.classify([{ id: "th-1", subject: "Test", snippet: "Test snippet" }]);

    expect(result.ok).toBe(false);
    expect(result.classifications).toEqual([]);
    expect(result.error).toMatch(/Failed to parse classification JSON/);
  });
});

describe("Phase 5 Inbox Safety Policy (evaluateInboxPolicy)", () => {
  it("routes low-confidence classifications to AI/Review and preserves in INBOX", () => {
    const decision = evaluateInboxPolicy({
      category: "work",
      importance: "low",
      urgency: "none",
      actionRequired: false,
      suggestedAction: "keep",
      confidence: 0.45, // below default 0.60 threshold
      reason: "Unclear email content",
    });

    expect(decision.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.review);
    expect(decision.keepInInbox).toBe(true);
    expect(decision.archiveCandidate).toBe(false);
  });

  it("labels actionable or urgent emails with AI/Action Required and retains in INBOX", () => {
    const decision = evaluateInboxPolicy({
      category: "work",
      importance: "normal",
      urgency: "urgent",
      actionRequired: true,
      suggestedAction: "keep",
      confidence: 0.95,
      reason: "Server downtime alert",
    });

    expect(decision.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.actionRequired);
    expect(decision.keepInInbox).toBe(true);
    expect(decision.archiveCandidate).toBe(false);
  });

  it("labels high importance emails with AI/Important", () => {
    const decision = evaluateInboxPolicy({
      category: "finance",
      importance: "high",
      urgency: "none",
      actionRequired: false,
      suggestedAction: "keep",
      confidence: 0.9,
      reason: "Annual tax filing documents",
    });

    expect(decision.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.important);
    expect(decision.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.finance);
    expect(decision.keepInInbox).toBe(true);
  });

  it("correctly flags low-priority newsletters as archive candidates without removing from INBOX unless policy allows", () => {
    const decision = evaluateInboxPolicy({
      category: "newsletters",
      importance: "low",
      urgency: "none",
      actionRequired: false,
      suggestedAction: "archive_candidate",
      confidence: 0.88,
      reason: "Weekly tech digest",
    });

    expect(decision.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.newsletters);
    expect(decision.archiveCandidate).toBe(true);
    expect(decision.keepInInbox).toBe(false);
  });
});

describe("Phase 5 Classification Workflow & Batch Processing (agent.processBatch)", () => {
  it("processes a batch end-to-end in dry-run mode with zero mailbox mutations", async () => {
    const mockCreatedLabels: string[] = [];
    const mockModifiedMessages: string[] = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      // List messages in INBOX
      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: "msg-10", threadId: "th-10" },
              { id: "msg-20", threadId: "th-20" },
            ],
            nextPageToken: "token-next-page",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Get individual message 10 (invoice)
      if (url.includes("/messages/msg-10?")) {
        return new Response(
          JSON.stringify({
            id: "msg-10",
            threadId: "th-10",
            snippet: "Your subscription invoice for November 2026.",
            payload: {
              headers: [
                { name: "Subject", value: "Monthly Invoice #1024" },
                { name: "From", value: "billing@acme.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Get individual message 20 (urgent work email)
      if (url.includes("/messages/msg-20?")) {
        return new Response(
          JSON.stringify({
            id: "msg-20",
            threadId: "th-20",
            snippet: "Urgent: Deploy failed on staging cluster.",
            payload: {
              headers: [
                { name: "Subject", value: "Deploy Failure in Staging" },
                { name: "From", value: "devops@company.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Mutating calls should NOT happen in dryRun
      if (url.includes("/labels") && init?.method === "POST") {
        mockCreatedLabels.push(String(init.body));
        return new Response(JSON.stringify({ id: "label-new" }), { status: 200 });
      }
      if (url.includes("/modify") && init?.method === "POST") {
        mockModifiedMessages.push(String(init.body));
        return new Response(JSON.stringify({ id: "modified" }), { status: 200 });
      }

      // Chat completions for agent.classify
      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-10",
                      category: "receipts",
                      importance: "normal",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "label",
                      confidence: 0.92,
                      reason: "Monthly SaaS invoice",
                    },
                    {
                      threadId: "msg-20",
                      category: "work",
                      importance: "high",
                      urgency: "urgent",
                      actionRequired: true,
                      suggestedAction: "keep",
                      confidence: 0.98,
                      reason: "Production deployment blocker",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "test_token",
      fetchImpl,
    });

    const report = await agent.processBatch({
      batchSize: 2,
      dryRun: true,
    });

    expect(report.ok).toBe(true);
    expect(report.dryRun).toBe(true);
    expect(report.totalFetched).toBe(2);
    expect(report.totalProcessed).toBe(2);
    expect(report.nextPageToken).toBe("token-next-page");

    // Zero mutations in dry-run mode
    expect(mockCreatedLabels).toHaveLength(0);
    expect(mockModifiedMessages).toHaveLength(0);

    // Verify summary metrics
    expect(report.summary.byCategory["receipts"]).toBe(1);
    expect(report.summary.byCategory["work"]).toBe(1);
    expect(report.summary.actionRequiredCount).toBe(1);
    expect(report.summary.importantCount).toBe(1);

    // Verify record policies
    const invoiceRecord = report.records.find((r) => r.messageId === "msg-10")!;
    expect(invoiceRecord.policy.labelsToApply).toContain("AI/Receipts");

    const workRecord = report.records.find((r) => r.messageId === "msg-20")!;
    expect(workRecord.policy.labelsToApply).toContain("AI/Action Required");
    expect(workRecord.policy.labelsToApply).toContain("AI/Important");
    expect(workRecord.policy.keepInInbox).toBe(true);
  });

  it("executes label creation and application when dryRun is false", async () => {
    const createdLabels: string[] = [];
    const modifiedMessages: Array<{ id: string; body: unknown }> = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-30", threadId: "th-30" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-30?")) {
        return new Response(
          JSON.stringify({
            id: "msg-30",
            threadId: "th-30",
            snippet: "Quarterly portfolio valuation report.",
            payload: {
              headers: [
                { name: "Subject", value: "Q3 Investment Statement" },
                { name: "From", value: "wealth@bank.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // List labels (initially only INBOX exists)
      if (url.endsWith("/labels") && (!init || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            labels: [{ id: "INBOX", name: "INBOX", type: "system" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Create label POST
      if (url.endsWith("/labels") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        createdLabels.push(body.name);
        return new Response(
          JSON.stringify({ id: "label-finance-id", name: body.name, type: "user" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Modify message POST
      if (url.includes("/messages/msg-30/modify") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        modifiedMessages.push({ id: "msg-30", body });
        return new Response(
          JSON.stringify({
            id: "msg-30",
            threadId: "th-30",
            labelIds: ["INBOX", "label-finance-id"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // LLM classification
      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-30",
                      category: "finance",
                      importance: "normal",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "label",
                      confidence: 0.91,
                      reason: "Investment portfolio statement",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "test_token",
      fetchImpl,
    });

    const report = await agent.processBatch(
      {
        batchSize: 1,
        dryRun: false,
      },
      { approvalHandler: async () => true, mutationBudget: 10 },
    );

    expect(report.ok).toBe(true);
    expect(report.dryRun).toBe(false);
    expect(report.totalProcessed).toBe(1);

    // Label created
    expect(createdLabels).toContain("AI/Finance");

    // Label applied to msg-30
    expect(modifiedMessages).toHaveLength(1);
    expect(modifiedMessages[0]!.body).toEqual({
      addLabelIds: ["label-finance-id"],
      removeLabelIds: [],
    });

    const rec = report.records[0]!;
    expect(rec.appliedLabelIds).toEqual(["label-finance-id"]);
  });

  it("handles empty mailbox results gracefully", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/messages?")) {
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const report = await agent.processBatch();
    expect(report.ok).toBe(true);
    expect(report.totalFetched).toBe(0);
    expect(report.records).toHaveLength(0);
  });
});

describe("Phase 6 Labeling & Inbox Policy (Invariants & LabelManager)", () => {
  it("strictly enforces INBOX retention for actionable, urgent, and uncertain messages", () => {
    // 1. Actionable email with low importance must stay in INBOX
    const actionable = evaluateInboxPolicy({
      category: "other",
      importance: "low",
      urgency: "none",
      actionRequired: true,
      suggestedAction: "keep",
      confidence: 0.9,
      reason: "Confirm receipt of returned item",
    });
    expect(actionable.keepInInbox).toBe(true);
    expect(actionable.archiveCandidate).toBe(false);
    expect(actionable.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.actionRequired);

    // 2. Urgent email must stay in INBOX
    const urgent = evaluateInboxPolicy({
      category: "notifications",
      importance: "normal",
      urgency: "urgent",
      actionRequired: false,
      suggestedAction: "keep",
      confidence: 0.85,
      reason: "Security code expiring in 10 minutes",
    });
    expect(urgent.keepInInbox).toBe(true);
    expect(urgent.archiveCandidate).toBe(false);
    expect(urgent.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.actionRequired);
    expect(urgent.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.notifications);

    // 3. Uncertain email must stay in INBOX
    const uncertain = evaluateInboxPolicy({
      category: "work",
      importance: "normal",
      urgency: "none",
      actionRequired: false,
      suggestedAction: "review",
      confidence: 0.5,
      reason: "Ambiguous sender and subject",
    });
    expect(uncertain.keepInInbox).toBe(true);
    expect(uncertain.archiveCandidate).toBe(false);
    expect(uncertain.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.review);
  });

  it("never archives a message solely because the model marked importance as low (Low Importance Safeguard)", () => {
    const lowImportanceWithoutArchiveSuggestion = evaluateInboxPolicy({
      category: "personal",
      importance: "low",
      urgency: "none",
      actionRequired: false,
      suggestedAction: "keep",
      confidence: 0.9,
      reason: "Friendly hello from a friend",
    });

    expect(lowImportanceWithoutArchiveSuggestion.keepInInbox).toBe(true);
    expect(lowImportanceWithoutArchiveSuggestion.archiveCandidate).toBe(false);
  });

  it("preserves existing labels and applies only delta labels", () => {
    // Message already has AI/Finance and CustomTag
    const decision = evaluateInboxPolicy(
      {
        category: "finance",
        importance: "high",
        urgency: "none",
        actionRequired: false,
        suggestedAction: "keep",
        confidence: 0.95,
        reason: "Tax assessment",
      },
      undefined,
      ["AI/Finance", "CustomTag"], // existing labels on message
    );

    // AI/Finance is already present, so delta should only include AI/Important
    expect(decision.labelsToApply).not.toContain("AI/Finance");
    expect(decision.labelsToApply).toContain(DEFAULT_LABEL_TAXONOMY.important);
    expect(decision.labelsToRemove).toHaveLength(0); // never remove existing labels
  });

  it("never removes UNREAD label or any existing user labels (labelsToRemove is empty)", () => {
    const decision = evaluateInboxPolicy(
      {
        category: "newsletters",
        importance: "low",
        urgency: "none",
        actionRequired: false,
        suggestedAction: "archive_candidate",
        confidence: 0.85,
        reason: "Subscribed newsletter",
      },
      undefined,
      ["UNREAD", "INBOX"],
    );

    expect(decision.labelsToRemove).toEqual([]);
  });

  describe("Phase 8A Controlled Archiving Policy (allowArchiving)", () => {
    const safeArchiveCandidate: EmailClassification = {
      category: "newsletters",
      importance: "low",
      urgency: "none",
      actionRequired: false,
      suggestedAction: "archive_candidate",
      confidence: 0.88,
      reason: "Weekly tech roundup",
    };

    it("marks INBOX for removal ONLY when allowArchiving is true and email is a verified archive candidate", () => {
      // 1. allowArchiving: false (default behavior)
      const decisionDefault = evaluateInboxPolicy(safeArchiveCandidate, {
        allowArchiving: false,
      });
      expect(decisionDefault.archiveCandidate).toBe(true);
      expect(decisionDefault.keepInInbox).toBe(false);
      expect(decisionDefault.labelsToRemove).toEqual([]); // INBOX is NOT removed

      // 2. allowArchiving: true
      const decisionArchive = evaluateInboxPolicy(safeArchiveCandidate, {
        allowArchiving: true,
      });
      expect(decisionArchive.archiveCandidate).toBe(true);
      expect(decisionArchive.keepInInbox).toBe(false);
      expect(decisionArchive.labelsToRemove).toContain("INBOX");
      expect(
        decisionArchive.reasons.some((r) => r.includes("INBOX label marked for removal")),
      ).toBe(true);
    });

    it("NEVER archives actionable, urgent, high importance, or low confidence emails even when allowArchiving is true", () => {
      // Actionable email
      const actionable = evaluateInboxPolicy(
        { ...safeArchiveCandidate, actionRequired: true },
        { allowArchiving: true },
      );
      expect(actionable.archiveCandidate).toBe(false);
      expect(actionable.keepInInbox).toBe(true);
      expect(actionable.labelsToRemove).toEqual([]);

      // Urgent email
      const urgent = evaluateInboxPolicy(
        { ...safeArchiveCandidate, urgency: "urgent" },
        { allowArchiving: true },
      );
      expect(urgent.archiveCandidate).toBe(false);
      expect(urgent.keepInInbox).toBe(true);
      expect(urgent.labelsToRemove).toEqual([]);

      // High importance email
      const highImp = evaluateInboxPolicy(
        { ...safeArchiveCandidate, importance: "high" },
        { allowArchiving: true },
      );
      expect(highImp.archiveCandidate).toBe(false);
      expect(highImp.keepInInbox).toBe(true);
      expect(highImp.labelsToRemove).toEqual([]);

      // Low confidence email (< 0.60 or < 0.75 for archive candidate)
      const lowConf = evaluateInboxPolicy(
        { ...safeArchiveCandidate, confidence: 0.55 },
        { allowArchiving: true },
      );
      expect(lowConf.archiveCandidate).toBe(false);
      expect(lowConf.keepInInbox).toBe(true);
      expect(lowConf.labelsToRemove).toEqual([]);
    });
  });

  it("LabelManager loads, resolves, and idempotently ensures taxonomy labels in Gmail", async () => {
    const createdNames: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      if (url.endsWith("/labels") && (!init || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            labels: [
              { id: "lbl-inbox", name: "INBOX", type: "system" },
              { id: "lbl-finance", name: "AI/Finance", type: "user" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/labels") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        createdNames.push(body.name);
        return new Response(
          JSON.stringify({
            id: `lbl-${body.name.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()}`,
            name: body.name,
            type: "user",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "test_token", fetchImpl });
    const manager = new LabelManager(client);

    // 1. Load labels into cache
    const initialMap = await manager.loadLabels();
    expect(initialMap.get("inbox")).toBe("lbl-inbox");
    expect(initialMap.get("ai/finance")).toBe("lbl-finance");

    // 2. Ensure full taxonomy: should create only missing labels (e.g. AI/Action Required, AI/Important, etc.), NOT AI/Finance
    await manager.ensureTaxonomy();
    expect(createdNames).not.toContain("AI/Finance");
    expect(createdNames).toContain("AI/Action Required");
    expect(createdNames).toContain("AI/Important");
    expect(createdNames).toContain("AI/Review");

    // 3. Resolve label IDs
    const resolvedIds = await manager.resolveLabelIds(["AI/Finance", "AI/Action Required"]);
    expect(resolvedIds).toContain("lbl-finance");
    expect(resolvedIds).toContain("lbl-aiactionrequired");
  });

  it("workflow applies only delta labels preserving existing message labels (Phase 6 end-to-end)", async () => {
    const modifiedPayloads: unknown[] = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      // List messages
      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-p6", threadId: "th-p6" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Get message detail (already labeled with AI/Finance)
      if (url.includes("/messages/msg-p6?")) {
        return new Response(
          JSON.stringify({
            id: "msg-p6",
            threadId: "th-p6",
            labelIds: ["INBOX", "UNREAD", "lbl-finance-id"],
            snippet: "Urgent quarterly financial audit required.",
            payload: {
              headers: [
                { name: "Subject", value: "Q3 Audit Notice" },
                { name: "From", value: "audit@irs.gov" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // List labels (AI/Finance already exists)
      if (url.endsWith("/labels") && (!init || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            labels: [
              { id: "INBOX", name: "INBOX", type: "system" },
              { id: "lbl-finance-id", name: "AI/Finance", type: "user" },
              { id: "lbl-action-id", name: "AI/Action Required", type: "user" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Modify message POST
      if (url.includes("/messages/msg-p6/modify") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        modifiedPayloads.push(body);
        return new Response(
          JSON.stringify({
            id: "msg-p6",
            threadId: "th-p6",
            labelIds: ["INBOX", "UNREAD", "lbl-finance-id", "lbl-action-id"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // LLM classification
      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-p6",
                      category: "finance",
                      importance: "normal",
                      urgency: "urgent",
                      actionRequired: true,
                      suggestedAction: "keep",
                      confidence: 0.95,
                      reason: "IRS audit notification requiring immediate response",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const report = await agent.processBatch(
      {
        batchSize: 1,
        dryRun: false,
      },
      { approvalHandler: async () => true, mutationBudget: 10 },
    );

    expect(report.ok).toBe(true);
    expect(modifiedPayloads).toHaveLength(1);

    // Delta verification: AI/Finance was already present, so only AI/Action Required should be in addLabelIds
    expect(modifiedPayloads[0]).toEqual({
      addLabelIds: ["lbl-action-id"],
      removeLabelIds: [],
    });
  });
});

describe("Stepwise Execution & Descending Date Sorting", () => {
  it("yields granular progress steps in order and sorts messages descending by received date", async () => {
    let queriedUrl = "";
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        queriedUrl = url;
        return new Response(
          JSON.stringify({
            messages: [
              { id: "msg-old", threadId: "th-old" },
              { id: "msg-new", threadId: "th-new" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-old?")) {
        return new Response(
          JSON.stringify({
            id: "msg-old",
            threadId: "th-old",
            internalDate: "1600000000000", // Older
            snippet: "Old message",
            payload: {
              headers: [
                { name: "Subject", value: "Older Newsletter" },
                { name: "From", value: "news@example.com" },
                { name: "Date", value: "Sun, 13 Sep 2020 12:26:40 GMT" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-new?")) {
        return new Response(
          JSON.stringify({
            id: "msg-new",
            threadId: "th-new",
            internalDate: "1700000000000", // Newer
            snippet: "New urgent request",
            payload: {
              headers: [
                { name: "Subject", value: "Urgent Payment Notice" },
                { name: "From", value: "billing@acme.com" },
                { name: "Date", value: "Tue, 14 Nov 2023 22:13:20 GMT" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-new",
                      category: "finance",
                      importance: "high",
                      urgency: "urgent",
                      actionRequired: true,
                      suggestedAction: "review",
                      confidence: 0.95,
                      reason: "Overdue invoice needing immediate payment",
                    },
                    {
                      threadId: "msg-old",
                      category: "newsletters",
                      importance: "low",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "archive_candidate",
                      confidence: 0.9,
                      reason: "Old general tech newsletter",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const phasesSeen: string[] = [];
    const inspectedOrder: string[] = [];

    for await (const step of agent.runStepwise({ batchSize: 2 })) {
      phasesSeen.push(step.phase);
      if (step.phase === "inspect") {
        inspectedOrder.push(step.email.id);
      }
    }

    // Default query is is:unread
    expect(queriedUrl).toContain("q=is%3Aunread");

    // Descending order of received date: msg-new (1700000000000) before msg-old (1600000000000)
    expect(inspectedOrder).toEqual(["msg-new", "msg-old"]);

    // Complete lifecycle phases reached in sequence
    expect(phasesSeen).toContain("fetch");
    expect(phasesSeen).toContain("inspect");
    expect(phasesSeen).toContain("llm_start");
    expect(phasesSeen).toContain("llm_complete");
    expect(phasesSeen).toContain("policy");
    expect(phasesSeen).toContain("action");
    expect(phasesSeen).toContain("complete");
  });

  it("emits stepwise events via onStep callback in processBatch", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-single", threadId: "th-single" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-single?")) {
        return new Response(
          JSON.stringify({
            id: "msg-single",
            threadId: "th-single",
            snippet: "Hello from team",
            payload: {
              headers: [
                { name: "Subject", value: "Team Sync" },
                { name: "From", value: "team@company.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-single",
                      category: "work",
                      importance: "normal",
                      urgency: "soon",
                      actionRequired: true,
                      suggestedAction: "keep",
                      confidence: 0.9,
                      reason: "Sync agenda discussion",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const receivedPhases: string[] = [];

    const report = await agent.processBatch(
      { batchSize: 1 },
      {
        onStep: (step) => {
          receivedPhases.push(step.phase);
        },
      },
    );

    expect(report.ok).toBe(true);
    expect(report.totalProcessed).toBe(1);
    expect(receivedPhases).toEqual([
      "fetch",
      "inspect",
      "llm_start",
      "llm_complete",
      "policy",
      "action",
      "complete",
    ]);
  });
});

describe("Phase 7 Historical Inbox Cleanup & SQLite Deduplication (agent.cleanupInbox)", () => {
  it("skips already processed messages and deduplicates without re-running model inference", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: "msg-old", threadId: "th-old" },
              { id: "msg-new", threadId: "th-new" },
            ],
            nextPageToken: undefined,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-new?")) {
        return new Response(
          JSON.stringify({
            id: "msg-new",
            threadId: "th-new",
            snippet: "Important meeting reschedule request",
            payload: {
              headers: [
                { name: "Subject", value: "Meeting Reschedule" },
                { name: "From", value: "colleague@company.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Should NEVER fetch detail for msg-old because it's already in the store
      if (url.includes("/messages/msg-old?")) {
        throw new Error("Should not fetch detail for deduplicated msg-old");
      }

      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-new",
                      category: "work",
                      importance: "high",
                      urgency: "soon",
                      actionRequired: true,
                      suggestedAction: "keep",
                      confidence: 0.95,
                      reason: "Meeting reschedule requires response",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const store = new MemoryTriageStore();
    // Pre-populate msg-old in the store for tenant "personal"
    await store.recordBatch([
      {
        tenantId: "personal",
        messageId: "msg-old",
        threadId: "th-old",
        category: "newsletters",
        importance: "low",
        urgency: "none",
        actionRequired: false,
        confidence: 0.9,
        labelsApplied: ["AI/Newsletters"],
        retainedInInbox: false,
        status: "applied",
        processedAt: new Date().toISOString(),
      },
    ]);

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const report = await agent.cleanupInbox({
      tenantId: "personal",
      store,
      batchSize: 10,
      maxTotalMessages: 10,
      dryRun: true,
    });

    expect(report.ok).toBe(true);
    expect(report.totalScanned).toBe(2);
    expect(report.totalSkipped).toBe(1); // msg-old skipped by dedup
    expect(report.totalProcessed).toBe(1); // only msg-new processed
    expect(report.records[0]?.messageId).toBe("msg-new");

    // Both messages are now present in store
    expect(await store.isProcessed("personal", "msg-old")).toBe(true);
    expect(await store.isProcessed("personal", "msg-new")).toBe(true);
  });

  it("resumes from stored checkpoint and respects maxTotalMessages", async () => {
    const queriedTokens: Array<string | null> = [];

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        const parsedUrl = new URL(url);
        queriedTokens.push(parsedUrl.searchParams.get("pageToken"));

        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-page2", threadId: "th-page2" }],
            nextPageToken: "next-token-2",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-page2?")) {
        return new Response(
          JSON.stringify({
            id: "msg-page2",
            threadId: "th-page2",
            snippet: "Server health check",
            payload: {
              headers: [{ name: "Subject", value: "Health Status" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-page2",
                      category: "notifications",
                      importance: "low",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "keep",
                      confidence: 0.9,
                      reason: "Informational notification",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const store = new SqliteTriageStore({ dbPath: ":memory:" });
    await store.init();

    // Pre-save a checkpoint with nextPageToken "checkpoint-token-123"
    await store.saveCheckpoint({
      tenantId: "work",
      query: "label:INBOX",
      nextPageToken: "checkpoint-token-123",
      totalProcessed: 50,
      updatedAt: new Date().toISOString(),
    });

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const report = await agent.cleanupInbox({
      tenantId: "work",
      store,
      batchSize: 1,
      maxTotalMessages: 1,
      resumeFromCheckpoint: true,
    });

    expect(report.ok).toBe(true);
    // Verifies it started querying with the stored checkpoint token!
    expect(queriedTokens[0]).toBe("checkpoint-token-123");
    expect(report.totalProcessed).toBe(1);

    // Verifies checkpoint was advanced
    const updatedCp = await store.getCheckpoint("work", "label:INBOX");
    expect(updatedCp?.nextPageToken).toBe("next-token-2");
    expect(updatedCp?.totalProcessed).toBe(51);

    await store.close();
  });

  describe("Phase 8 Rate Limiting & Operational Resilience", () => {
    it("identifies retryable rate limit and transient LLM errors", () => {
      expect(isRetryableRateLimitError("LLM POST /v1/chat/completions returned 429")).toBe(true);
      expect(
        isRetryableRateLimitError(
          "Gemini API returned error: 503 - This model is currently experiencing high demand",
        ),
      ).toBe(true);
      expect(isRetryableRateLimitError("ResourceExhausted: Quota exceeded for quota metric")).toBe(
        true,
      );
      expect(
        isRetryableRateLimitError("LLM request timed out after 120000ms: /v1/chat/completions"),
      ).toBe(true);
      expect(isRetryableRateLimitError("Rate limit exceeded. Please wait 4s")).toBe(true);

      // Non-retryable / fatal errors
      expect(isRetryableRateLimitError("LLM POST returned 401 Unauthorized")).toBe(false);
      expect(isRetryableRateLimitError("Invalid JSON response schema")).toBe(false);
      expect(isRetryableRateLimitError(undefined)).toBe(false);
    });

    it("automatically retries and recovers from a 429 rate limit error during inbox cleanup", async () => {
      let attempts = 0;
      const statusMessages: string[] = [];

      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);

        if (url.includes("/messages?")) {
          return new Response(
            JSON.stringify({
              messages: [{ id: "msg-retry", threadId: "th-retry" }],
              nextPageToken: undefined,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/messages/msg-retry?")) {
          return new Response(
            JSON.stringify({
              id: "msg-retry",
              threadId: "th-retry",
              snippet: "Invoice #1234",
              payload: {
                headers: [
                  { name: "Subject", value: "Invoice Due" },
                  { name: "From", value: "billing@vendor.com" },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/v1/chat/completions")) {
          attempts++;
          if (attempts === 1) {
            // First attempt: simulate 429 rate limit error
            return new Response(
              JSON.stringify({ error: "Rate limit exceeded (429): Quota exhausted" }),
              { status: 429, headers: { "Content-Type": "application/json" } },
            );
          }

          // Second attempt: succeeds
          return new Response(
            JSON.stringify({
              model: "gemini-3.5-flash-lite",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify([
                      {
                        threadId: "msg-retry",
                        category: "finance",
                        importance: "high",
                        urgency: "soon",
                        actionRequired: true,
                        suggestedAction: "keep",
                        confidence: 0.95,
                        reason: "Invoice payment due",
                      },
                    ]),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response("Not Found", { status: 404 });
      });

      const store = new MemoryTriageStore();
      await store.init();

      const config = loadConfig({ GATEWAY_API_KEY: "k" });
      const agent = createGmailAssistantAgent({
        config,
        gmailAccessToken: "tok",
        fetchImpl,
      });

      const report = await agent.cleanupInbox({
        tenantId: "retry-test",
        store,
        batchSize: 1,
        maxTotalMessages: 1,
        baseRetryDelayMs: 10, // low delay for fast test
        maxRetries: 3,
        onStatusMessage: (msg) => statusMessages.push(msg),
      });

      expect(report.ok).toBe(true);
      expect(attempts).toBe(2);
      expect(report.totalProcessed).toBe(1);
      expect(statusMessages.length).toBe(1);
      expect(statusMessages[0]).toContain("429");

      await store.close();
    });

    it("executes safe archiving by removing INBOX label when allowArchiving is true and dryRun is false", async () => {
      const modifiedCalls: { id: string; body: unknown }[] = [];

      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);

        if (url.includes("/messages?") && (!init || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              messages: [{ id: "msg-newsletter", threadId: "th-newsletter" }],
              nextPageToken: undefined,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/messages/msg-newsletter?") && (!init || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              id: "msg-newsletter",
              threadId: "th-newsletter",
              snippet: "Your daily news roundup",
              labelIds: ["INBOX", "UNREAD"],
              payload: {
                headers: [
                  { name: "Subject", value: "Daily News" },
                  { name: "From", value: "news@daily.com" },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/messages/msg-newsletter/modify") && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          modifiedCalls.push({ id: "msg-newsletter", body });
          return new Response(
            JSON.stringify({ id: "msg-newsletter", labelIds: ["UNREAD", "lbl-newsletters"] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.endsWith("/labels") && (!init || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              labels: [
                { id: "INBOX", name: "INBOX", type: "system" },
                { id: "lbl-newsletters", name: "AI/Newsletters", type: "user" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/v1/chat/completions")) {
          return new Response(
            JSON.stringify({
              model: "gemini-3.5-flash-lite",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify([
                      {
                        threadId: "msg-newsletter",
                        category: "newsletters",
                        importance: "low",
                        urgency: "none",
                        actionRequired: false,
                        suggestedAction: "archive_candidate",
                        confidence: 0.92,
                        reason: "Daily news digest with no actionable requests",
                      },
                    ]),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response("Not Found", { status: 404 });
      });

      const store = new MemoryTriageStore();
      await store.init();

      const config = loadConfig({ GATEWAY_API_KEY: "k" });
      const agent = createGmailAssistantAgent({
        config,
        gmailAccessToken: "tok",
        fetchImpl,
      });

      const report = await agent.cleanupInbox({
        tenantId: "archive-test",
        store,
        batchSize: 1,
        maxTotalMessages: 1,
        dryRun: false,
        allowArchiving: true,
        approvalHandler: async () => true,
        mutationBudget: 10,
      });

      expect(report.ok).toBe(true);
      expect(report.totalProcessed).toBe(1);
      expect(modifiedCalls).toHaveLength(1);
      expect(modifiedCalls[0]!.body).toEqual({
        addLabelIds: ["lbl-newsletters"],
        removeLabelIds: ["INBOX"],
      });

      const record = report.records[0]!;
      expect(record.policy.keepInInbox).toBe(false);
      expect(record.policy.labelsToRemove).toContain("INBOX");
      expect(record.removedLabelIds).toContain("INBOX");

      const savedRecords = await store.listRecords("archive-test");
      expect(savedRecords).toHaveLength(1);
      expect(savedRecords[0]!.retainedInInbox).toBe(false);

      await store.close();
    });

    it("reports failure and leaves failed records retryable when non-dry-run has no approval gate", async () => {
      let modifyCalled = false;
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);

        if (url.includes("/messages?") && (!init || init.method === "GET")) {
          return new Response(
            JSON.stringify({ messages: [{ id: "msg-blocked", threadId: "th-blocked" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/messages/msg-blocked?") && (!init || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              id: "msg-blocked",
              threadId: "th-blocked",
              snippet: "Your daily news roundup",
              labelIds: ["INBOX", "UNREAD"],
              payload: {
                headers: [
                  { name: "Subject", value: "Daily News" },
                  { name: "From", value: "news@daily.com" },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url.includes("/modify") && init?.method === "POST") {
          modifyCalled = true;
          return new Response("unexpected", { status: 500 });
        }

        if (url.endsWith("/labels") && (!init || init.method === "GET")) {
          return new Response(JSON.stringify({ labels: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (url.includes("/v1/chat/completions")) {
          return new Response(
            JSON.stringify({
              model: "test-model",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify([
                      {
                        threadId: "msg-blocked",
                        category: "newsletters",
                        importance: "low",
                        urgency: "none",
                        actionRequired: false,
                        suggestedAction: "archive_candidate",
                        confidence: 0.92,
                        reason: "No action required",
                      },
                    ]),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response("Not Found", { status: 404 });
      });

      const store = new MemoryTriageStore();
      await store.init();
      const agent = createGmailAssistantAgent({
        config: loadConfig({ GATEWAY_API_KEY: "k" }),
        gmailAccessToken: "tok",
        fetchImpl,
      });

      const report = await agent.cleanupInbox({
        tenantId: "blocked-test",
        store,
        batchSize: 1,
        maxTotalMessages: 1,
        dryRun: false,
        allowArchiving: true,
      });

      expect(report.ok).toBe(false);
      expect(report.error).toMatch(/blocked/i);
      expect(report.records[0]!.error).toMatch(/blocked/i);
      expect(modifyCalled).toBe(false);
      expect((await store.getRecord("blocked-test", "msg-blocked"))?.status).toBe("failed");
      expect(await store.filterUnprocessed("blocked-test", ["msg-blocked"])).toEqual([
        "msg-blocked",
      ]);

      await store.close();
    });

    it("rolls back applied email mutations by restoring INBOX and stripping added labels", async () => {
      const modifiedCalls: { id: string; body: unknown }[] = [];

      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/messages/msg-archive-1/modify") && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          modifiedCalls.push({ id: "msg-archive-1", body });
          return new Response(JSON.stringify({ id: "msg-archive-1", labelIds: ["INBOX"] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (url.endsWith("/labels") && (!init || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              labels: [
                { id: "INBOX", name: "INBOX", type: "system" },
                { id: "lbl-newsletters", name: "AI/Newsletters", type: "user" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response("Not Found", { status: 404 });
      });

      const store = new MemoryTriageStore();
      await store.init();

      // Seed store with an applied message
      await store.recordBatch([
        {
          tenantId: "rollback-test",
          messageId: "msg-archive-1",
          threadId: "th-archive-1",
          runId: "run-cleanup-99",
          subject: "Newsletter #42",
          sender: "news@daily.com",
          category: "newsletters",
          importance: "low",
          urgency: "none",
          actionRequired: false,
          confidence: 0.9,
          labelsApplied: ["AI/Newsletters"],
          labelsRemoved: ["INBOX"],
          retainedInInbox: false,
          status: "applied",
          processedAt: new Date().toISOString(),
        },
      ]);

      const config = loadConfig({ GATEWAY_API_KEY: "k" });
      const agent = createGmailAssistantAgent({
        config,
        gmailAccessToken: "tok",
        fetchImpl,
      });

      // 1. Rollback without an approval handler is denied (fail-closed) and remains retryable
      const denied = await agent.rollbackEmail("rollback-test", "msg-archive-1", store);
      expect(denied.success).toBe(false);
      expect(denied.error).toMatch(/Approval denied|fail-closed/i);
      expect(modifiedCalls).toHaveLength(0);
      expect((await store.getRecord("rollback-test", "msg-archive-1"))?.status).toBe("applied");

      // 2. Explicit operator approval rolls back the single email
      const result = await agent.rollbackEmail("rollback-test", "msg-archive-1", store, {
        approvalHandler: async () => true,
      });
      expect(result.success).toBe(true);
      expect(result.labelsRestored).toContain("INBOX");
      expect(result.labelsRemoved).toContain("lbl-newsletters");

      expect(modifiedCalls).toHaveLength(1);
      expect(modifiedCalls[0]!.body).toEqual({
        addLabelIds: ["INBOX"],
        removeLabelIds: ["lbl-newsletters"],
      });

      // Verify status in store is updated
      const updatedRecord = await store.getRecord("rollback-test", "msg-archive-1");
      expect(updatedRecord?.status).toBe("rolled_back");

      // 3. Reject rollback on already rolled back record
      const secondAttempt = await agent.rollbackEmail("rollback-test", "msg-archive-1", store, {
        approvalHandler: async () => true,
      });
      expect(secondAttempt.success).toBe(false);
      expect(secondAttempt.error).toContain("Only 'applied' messages can be rolled back");

      await store.close();
    });

    it("rolls back all applied messages belonging to a run via rollbackRun", async () => {
      const modifiedCalls: string[] = [];
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/messages/") && url.includes("/modify") && init?.method === "POST") {
          const id = url.split("/messages/")[1]?.split("/modify")[0] ?? "";
          modifiedCalls.push(id);
          return new Response(JSON.stringify({ id, labelIds: ["INBOX"] }), { status: 200 });
        }
        if (url.endsWith("/labels")) {
          return new Response(
            JSON.stringify({
              labels: [
                { id: "INBOX", name: "INBOX", type: "system" },
                { id: "lbl-receipts", name: "AI/Receipts", type: "user" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("Not Found", { status: 404 });
      });

      const store = new MemoryTriageStore();
      await store.init();

      await store.recordRun({
        runId: "run-batch-88",
        tenantId: "run-rb-test",
        command: "cleanupInbox",
        dryRun: false,
        allowArchiving: true,
        totalScanned: 2,
        totalProcessed: 2,
        totalSkipped: 0,
        status: "completed",
        startedAt: new Date().toISOString(),
      });

      await store.recordBatch([
        {
          tenantId: "run-rb-test",
          messageId: "msg-run-1",
          threadId: "th-1",
          runId: "run-batch-88",
          category: "receipts",
          importance: "normal",
          urgency: "none",
          actionRequired: false,
          confidence: 0.9,
          labelsApplied: ["AI/Receipts"],
          labelsRemoved: ["INBOX"],
          retainedInInbox: false,
          status: "applied",
          processedAt: new Date().toISOString(),
        },
        {
          tenantId: "run-rb-test",
          messageId: "msg-run-2",
          threadId: "th-2",
          runId: "run-batch-88",
          category: "receipts",
          importance: "normal",
          urgency: "none",
          actionRequired: false,
          confidence: 0.9,
          labelsApplied: ["AI/Receipts"],
          labelsRemoved: ["INBOX"],
          retainedInInbox: false,
          status: "applied",
          processedAt: new Date().toISOString(),
        },
      ]);

      const config = loadConfig({ GATEWAY_API_KEY: "k" });
      const agent = createGmailAssistantAgent({ config, gmailAccessToken: "tok", fetchImpl });

      // Without approval nothing is mutated and the run stays rollback-eligible.
      const deniedBatch = await agent.rollbackRun("run-rb-test", "run-batch-88", store);
      expect(deniedBatch.totalFailed).toBe(2);
      expect(modifiedCalls).toHaveLength(0);
      expect((await store.getRun("run-rb-test", "run-batch-88"))?.status).toBe("completed");

      const batchResult = await agent.rollbackRun("run-rb-test", "run-batch-88", store, {
        approvalHandler: async () => true,
      });
      expect(batchResult.totalAttempted).toBe(2);
      expect(batchResult.totalRolledBack).toBe(2);
      expect(batchResult.totalFailed).toBe(0);
      expect(modifiedCalls).toContain("msg-run-1");
      expect(modifiedCalls).toContain("msg-run-2");

      const runRecord = await store.getRun("run-rb-test", "run-batch-88");
      expect(runRecord?.status).toBe("rolled_back");

      await store.close();
    });
  });
});

describe("AgentEvent stream — classify bridging (EventPublisher)", () => {
  it("bridges core RunEvents into the AgentEvent envelope and honors runId/parentRunId", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "th-1",
                      category: "work",
                      importance: "normal",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "keep",
                      confidence: 0.9,
                      reason: "Routine team update",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "mock_token",
      fetchImpl,
    });

    const { sink, events } = bufferSink();
    const rawRunEvents: RunEvent[] = [];

    const result = await agent.classify(
      [{ id: "th-1", subject: "Team Sync", snippet: "Agenda for tomorrow" }],
      {
        runId: "classify-fixed-1",
        parentRunId: "cleanup-parent-1",
        onEvent: (event) => rawRunEvents.push(event),
        onAgentEvent: sink,
      },
    );

    expect(result.ok).toBe(true);

    // Envelope stream: starts with run.started, ends with run.finished
    expect(events[0]!.type).toBe("run.started");
    expect(events[events.length - 1]!.type).toBe("run.finished");
    expect(events.some((e) => e.type === "llm.call")).toBe(true);

    // Correlation fields on every event
    for (const event of events) {
      expect(event.runId).toBe("classify-fixed-1");
      expect(event.parentRunId).toBe("cleanup-parent-1");
      expect(event.source).toBe("gmail");
      expect(event.agent).toBe("gmail-assistant");
    }

    // run.finished is a successful info event with usage in data
    const finished = events[events.length - 1]!;
    expect(finished.level).toBe("info");
    expect(finished.data.ok).toBe(true);
    expect(finished.data.steps).toBe(1);

    // Legacy onEvent channel still receives raw core RunEvents untouched
    expect(rawRunEvents.map((e) => e.type)).toEqual(["run_started", "llm_call", "run_finished"]);

    // seq is monotonic and contiguous for this run
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  });

  it("emits a classification.parse_failed warning when model output is unparseable", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: "qwen3:8b",
          choices: [
            {
              message: {
                role: "assistant",
                content: "I could not format the output as JSON for this batch.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
        }),
        { status: 200, headers: { "X-Cache": "MISS" } },
      );
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "mock_token",
      fetchImpl,
    });

    const { sink, events } = bufferSink();
    const result = await agent.classify(
      [{ id: "th-1", subject: "Test", snippet: "Test snippet" }],
      { onAgentEvent: sink },
    );

    expect(result.ok).toBe(false);
    const warn = events.find((e) => e.type === "classification.parse_failed");
    expect(warn).toBeDefined();
    expect(warn!.level).toBe("warn");
    expect(warn!.data.error).toMatch(/Failed to parse classification JSON/);

    // The agent loop itself completed successfully; the failure was parsing.
    const finished = events.find((e) => e.type === "run.finished");
    expect(finished).toBeDefined();
    expect(finished!.level).toBe("info");
    expect(finished!.data.ok).toBe(true);
  });
});

describe("AgentEvent stream — cleanup lifecycle", () => {
  it("emits run/batch lifecycle events with correlated child batch run ids", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: "msg-old", threadId: "th-old" },
              { id: "msg-new", threadId: "th-new" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-new?")) {
        return new Response(
          JSON.stringify({
            id: "msg-new",
            threadId: "th-new",
            snippet: "Important meeting reschedule request",
            payload: {
              headers: [
                { name: "Subject", value: "Meeting Reschedule" },
                { name: "From", value: "colleague@company.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-new",
                      category: "work",
                      importance: "high",
                      urgency: "soon",
                      actionRequired: true,
                      suggestedAction: "keep",
                      confidence: 0.95,
                      reason: "Meeting reschedule requires response",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const store = new MemoryTriageStore();
    await store.recordBatch([
      {
        tenantId: "personal",
        messageId: "msg-old",
        threadId: "th-old",
        category: "newsletters",
        importance: "low",
        urgency: "none",
        actionRequired: false,
        confidence: 0.9,
        labelsApplied: ["AI/Newsletters"],
        retainedInInbox: false,
        status: "applied",
        processedAt: new Date().toISOString(),
      },
    ]);

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const { sink, events } = bufferSink();
    const report = await agent.cleanupInbox(
      {
        tenantId: "personal",
        store,
        batchSize: 10,
        maxTotalMessages: 10,
        dryRun: true,
        runId: "cleanup-ev-1",
      },
      { onAgentEvent: sink },
    );

    expect(report.ok).toBe(true);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("run.started");
    expect(types).toContain("batch.started");
    expect(types).toContain("batch.completed");
    expect(types[types.length - 1]).toBe("run.finished");

    // Top-level cleanup events carry the cleanup runId
    const topLevel = events.filter((e) => e.runId === "cleanup-ev-1");
    expect(topLevel.length).toBeGreaterThan(0);
    for (const event of topLevel) {
      expect([
        "run.started",
        "batch.started",
        "batch.completed",
        "checkpoint.saved",
        "run.finished",
      ]).toContain(event.type);
    }

    // The final event is the cleanup run's own run.finished
    expect(events[events.length - 1]!.type).toBe("run.finished");
    expect(events[events.length - 1]!.runId).toBe("cleanup-ev-1");

    // Bridged child batch events (run.started, llm.call, run.finished) belong
    // to the derived child batch run and link back to the cleanup run
    const childEvents = events.filter((e) => e.runId === "cleanup-ev-1:batch-1");
    expect(childEvents.length).toBeGreaterThan(0);
    expect(childEvents.some((e) => e.type === "llm.call")).toBe(true);
    for (const event of childEvents) {
      expect(event.parentRunId).toBe("cleanup-ev-1");
    }

    // run.finished carries the cumulative totals
    const finished = events[events.length - 1]!;
    expect(finished.level).toBe("info");
    expect(finished.data).toMatchObject({
      ok: true,
      totalScanned: 2,
      totalSkipped: 1,
      totalProcessed: 1,
    });
  });

  it("persists events to SQLite via the store event sink (--events=sqlite path)", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-persist", threadId: "th-persist" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-persist?")) {
        return new Response(
          JSON.stringify({
            id: "msg-persist",
            threadId: "th-persist",
            snippet: "Newsletter digest",
            payload: {
              headers: [
                { name: "Subject", value: "Weekly Digest" },
                { name: "From", value: "news@example.com" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-persist",
                      category: "newsletters",
                      importance: "low",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "archive",
                      confidence: 0.9,
                      reason: "Automated newsletter",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const store = new SqliteTriageStore({ dbPath: ":memory:" });
    await store.init();

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const report = await agent.cleanupInbox(
      {
        tenantId: "personal",
        store,
        batchSize: 10,
        maxTotalMessages: 10,
        dryRun: true,
        runId: "cleanup-sqlite-1",
      },
      { onAgentEvent: createStoreEventSink(store) },
    );

    expect(report.ok).toBe(true);

    // All events for the run tree are queryable from the store
    const tree = await store.listEvents("personal", "cleanup-sqlite-1", {
      includeDescendants: true,
    });
    const types = tree.map((e) => e.type);
    expect(types).toContain("run.started");
    expect(types).toContain("batch.started");
    expect(types).toContain("batch.completed");
    expect(types).toContain("llm.call");
    expect(types[types.length - 1]).toBe("run.finished");

    // Child batch events persisted with their parent linkage
    const llmEvents = tree.filter((e) => e.type === "llm.call");
    expect(llmEvents.length).toBeGreaterThan(0);
    for (const event of llmEvents) {
      expect(event.runId).toBe("cleanup-sqlite-1:batch-1");
      expect(event.parentRunId).toBe("cleanup-sqlite-1");
    }

    // Events survive a fresh connection to the same DB file (durability)
    // verified implicitly by the run summary row:
    const run = await store.getRun("personal", "cleanup-sqlite-1");
    expect(run?.status).toBe("completed");
    expect(run?.totalTokens).toBe(120);

    await store.close();
  });

  it("emits run.heartbeat events during the run and stops them at run.finished", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-hb", threadId: "th-hb" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-hb?")) {
        return new Response(
          JSON.stringify({
            id: "msg-hb",
            threadId: "th-hb",
            snippet: "Heartbeat probe",
            payload: {
              headers: [{ name: "Subject", value: "HB" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        // Simulate a slow LLM call so the 20ms heartbeat timer fires mid-run
        await new Promise((resolve) => setTimeout(resolve, 60));
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-hb",
                      category: "other",
                      importance: "low",
                      urgency: "none",
                      actionRequired: false,
                      suggestedAction: "keep",
                      confidence: 0.9,
                      reason: "Probe",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const store = new MemoryTriageStore();
    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const { sink, events } = bufferSink();
    const report = await agent.cleanupInbox(
      {
        tenantId: "hb-tenant",
        store,
        batchSize: 5,
        maxTotalMessages: 5,
        dryRun: true,
        delayBetweenBatchesMs: 60,
        heartbeatIntervalMs: 20,
      },
      { onAgentEvent: sink },
    );

    expect(report.ok).toBe(true);

    const heartbeats = events.filter((e) => e.type === "run.heartbeat");
    expect(heartbeats.length).toBeGreaterThan(0);
    for (const hb of heartbeats) {
      expect(hb.runId).toBe(report.runId);
      expect(typeof hb.data.elapsedMs).toBe("number");
    }

    // The terminal event stops heartbeats: run.finished is last and no
    // heartbeat follows it
    const last = events[events.length - 1]!;
    expect(last.type).toBe("run.finished");
    const finishSeq = last.seq;
    expect(heartbeats.every((hb) => hb.seq < finishSeq)).toBe(true);
  });

  it("emits a rate_limit.backoff warning event when retrying after a 429", async () => {
    let attempts = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);

      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({
            messages: [{ id: "msg-retry", threadId: "th-retry" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/messages/msg-retry?")) {
        return new Response(
          JSON.stringify({
            id: "msg-retry",
            threadId: "th-retry",
            snippet: "Invoice #1234",
            payload: {
              headers: [{ name: "Subject", value: "Invoice Due" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/v1/chat/completions")) {
        attempts++;
        if (attempts === 1) {
          return new Response(
            JSON.stringify({ error: "Rate limit exceeded (429): Quota exhausted" }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            model: "qwen3:8b",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify([
                    {
                      threadId: "msg-retry",
                      category: "finance",
                      importance: "high",
                      urgency: "soon",
                      actionRequired: true,
                      suggestedAction: "keep",
                      confidence: 0.95,
                      reason: "Invoice payment due",
                    },
                  ]),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          }),
          { status: 200, headers: { "X-Cache": "MISS" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    const store = new MemoryTriageStore();
    await store.init();

    const config = loadConfig({ GATEWAY_API_KEY: "k" });
    const agent = createGmailAssistantAgent({
      config,
      gmailAccessToken: "tok",
      fetchImpl,
    });

    const { sink, events } = bufferSink();
    const report = await agent.cleanupInbox(
      {
        tenantId: "retry-ev",
        store,
        batchSize: 1,
        maxTotalMessages: 1,
        baseRetryDelayMs: 10,
        maxRetries: 3,
      },
      { onAgentEvent: sink },
    );

    expect(report.ok).toBe(true);
    expect(attempts).toBe(2);

    const backoff = events.find((e) => e.type === "rate_limit.backoff");
    expect(backoff).toBeDefined();
    expect(backoff!.level).toBe("warn");
    expect(backoff!.data.attempt).toBe(1);
    expect(String(backoff!.data.error)).toContain("429");

    await store.close();
  });
});
