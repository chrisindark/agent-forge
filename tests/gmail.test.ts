import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GmailClient,
  GmailError,
  extractBodyFromPayload,
  parseHeaders,
} from "../src/tools/gmail/gmail-client.js";
import {
  GmailAccountStore,
  deriveAccountIdFromEmail,
  resolveAndVerifyGmailAccount,
  sanitizeAccountId,
} from "../src/tools/gmail/account-store.js";
import { createGmailSearchTool } from "../src/tools/gmail/search.js";
import { createListEmailsTool, createGetEmailTool } from "../src/tools/gmail/messages.js";
import {
  createListLabelsTool,
  createCreateLabelTool,
  createApplyLabelTool,
} from "../src/tools/gmail/labels.js";
import {
  createMarkEmailReadTool,
  createMarkEmailUnreadTool,
} from "../src/tools/gmail/read-status.js";
import { evaluateInboxPolicy } from "../src/agents/gmail-assistant/policy.js";
import { ToolRegistry } from "../src/core/tools/registry.js";
import { ToolExecutor } from "../src/core/tools/executor.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("GmailClient", () => {
  it("sends Bearer token in Authorization header", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        threads: [{ id: "th-123", snippet: "Hello world" }],
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({
      accessToken: "mock_access_token",
      fetchImpl,
    });

    const threads = await client.searchThreads({ query: "is:unread", maxResults: 5 });
    expect(threads).toHaveLength(1);
    expect(threads[0]).toEqual({ id: "th-123", snippet: "Hello world" });

    const [url, init] = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]!;
    expect(String(url)).toContain("https://gmail.googleapis.com/gmail/v1/users/me/threads?");
    expect(String(url)).toContain("q=is%3Aunread");
    expect(String(url)).toContain("maxResults=5");
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer mock_access_token",
    });
  });

  it("returns empty array when no threads match query", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, {})) as unknown as typeof fetch;
    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const threads = await client.searchThreads({ query: "from:nonexistent" });
    expect(threads).toEqual([]);
  });

  it("refreshes access token when refresh credentials are provided", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return jsonResponse(200, { access_token: "refreshed_access_token" });
      }
      return jsonResponse(200, { threads: [{ id: "t1", snippet: "refreshed call" }] });
    }) as unknown as typeof fetch;

    const client = new GmailClient({
      clientId: "my_client_id",
      clientSecret: "my_client_secret",
      refreshToken: "my_refresh_token",
      fetchImpl,
    });

    const threads = await client.searchThreads({ query: "label:INBOX" });
    expect(threads).toHaveLength(1);
    expect(threads[0]?.snippet).toBe("refreshed call");

    const calls = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls).toHaveLength(2);
    expect(String(calls[0]![0])).toContain("oauth2.googleapis.com/token");
    expect((calls[1]![1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer refreshed_access_token",
    });
  });

  it("throws GmailError with fatal=true for 401 unauthorized", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("Unauthorized", { status: 401 }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "bad_token", fetchImpl });
    const err = await client.searchThreads({ query: "is:unread" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GmailError);
    expect((err as GmailError).status).toBe(401);
    expect((err as GmailError).fatal).toBe(true);
  });

  it("listMessages sends query, maxResults, pageToken, and labelIds parameters", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toContain("/messages?");
      expect(url).toContain("q=label%3AINBOX");
      expect(url).toContain("maxResults=15");
      expect(url).toContain("pageToken=page-2");
      expect(url).toContain("labelIds=INBOX");
      expect(url).toContain("labelIds=UNREAD");
      expect(url).toContain("includeSpamTrash=true");

      return jsonResponse(200, {
        messages: [
          { id: "msg-1", threadId: "th-1" },
          { id: "msg-2", threadId: "th-2" },
        ],
        nextPageToken: "page-3",
        resultSizeEstimate: 42,
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const res = await client.listMessages({
      query: "label:INBOX",
      maxResults: 15,
      pageToken: "page-2",
      labelIds: ["INBOX", "UNREAD"],
      includeSpamTrash: true,
    });

    expect(res.messages).toHaveLength(2);
    expect(res.messages?.[0]).toEqual({ id: "msg-1", threadId: "th-1" });
    expect(res.nextPageToken).toBe("page-3");
    expect(res.resultSizeEstimate).toBe(42);
  });

  it("getMessage parses headers and decodes base64url plain text body", async () => {
    const encodedBody = Buffer.from("Hello from test suite!", "utf-8").toString("base64url");
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toContain("/messages/msg-101?format=full");

      return jsonResponse(200, {
        id: "msg-101",
        threadId: "th-101",
        labelIds: ["INBOX", "UNREAD"],
        snippet: "Hello from test...",
        internalDate: "1698000000000",
        sizeEstimate: 512,
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "Subject", value: "Q3 Financial Summary" },
            { name: "From", value: "cfo@example.com" },
            { name: "To", value: "ceo@example.com" },
            { name: "Date", value: "Fri, 6 Nov 2026 12:00:00 GMT" },
          ],
          body: {
            size: 22,
            data: encodedBody,
          },
        },
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const msg = await client.getMessage("msg-101");

    expect(msg.id).toBe("msg-101");
    expect(msg.subject).toBe("Q3 Financial Summary");
    expect(msg.from).toBe("cfo@example.com");
    expect(msg.to).toBe("ceo@example.com");
    expect(msg.body).toBe("Hello from test suite!");
    expect(msg.labelIds).toEqual(["INBOX", "UNREAD"]);
  });

  it("getMessage handles multipart payloads preferring text/plain", async () => {
    const plainText = Buffer.from("Plain text content", "utf-8").toString("base64url");
    const htmlText = Buffer.from("<p>HTML content</p>", "utf-8").toString("base64url");

    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        id: "msg-102",
        threadId: "th-102",
        labelIds: ["INBOX"],
        snippet: "Plain text content",
        payload: {
          mimeType: "multipart/alternative",
          headers: [
            { name: "Subject", value: "Multipart Test" },
            { name: "From", value: "alice@example.com" },
          ],
          parts: [
            {
              mimeType: "text/html",
              body: { size: 19, data: htmlText },
            },
            {
              mimeType: "text/plain",
              body: { size: 18, data: plainText },
            },
          ],
        },
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const msg = await client.getMessage("msg-102");

    expect(msg.subject).toBe("Multipart Test");
    expect(msg.body).toBe("Plain text content");
  });

  it("listLabels retrieves mailbox labels", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toContain("/labels");
      return jsonResponse(200, {
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "UNREAD", name: "UNREAD", type: "system" },
          { id: "Label_1", name: "AI/Action Required", type: "user" },
        ],
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const labels = await client.listLabels();

    expect(labels).toHaveLength(3);
    expect(labels[2]).toEqual({ id: "Label_1", name: "AI/Action Required", type: "user" });
  });

  it("createLabel sends POST with name and visibility options", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toContain("/labels");
      expect(init?.method).toBe("POST");
      const parsedBody = JSON.parse(String(init?.body));
      expect(parsedBody).toEqual({
        name: "AI/Important",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      });

      return jsonResponse(200, {
        id: "Label_99",
        name: "AI/Important",
        type: "user",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const created = await client.createLabel({
      name: "AI/Important",
      labelListVisibility: "labelShow",
      messageListVisibility: "show",
    });

    expect(created.id).toBe("Label_99");
    expect(created.name).toBe("AI/Important");
  });

  it("modifyMessage sends POST to /messages/{id}/modify with addLabelIds and removeLabelIds", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toContain("/messages/msg-55/modify");
      expect(init?.method).toBe("POST");
      const parsedBody = JSON.parse(String(init?.body));
      expect(parsedBody).toEqual({
        addLabelIds: ["Label_1"],
        removeLabelIds: ["UNREAD"],
      });

      return jsonResponse(200, {
        id: "msg-55",
        threadId: "th-55",
        labelIds: ["INBOX", "Label_1"],
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const result = await client.modifyMessage("msg-55", {
      addLabelIds: ["Label_1"],
      removeLabelIds: ["UNREAD"],
    });

    expect(result.id).toBe("msg-55");
    expect(result.labelIds).toEqual(["INBOX", "Label_1"]);
  });
});

describe("Gmail utility helpers", () => {
  it("parseHeaders extracts standard email fields case-insensitively", () => {
    const { subject, from, to, date, headerMap } = parseHeaders([
      { name: "SUBJECT", value: "Meeting at 3" },
      { name: "From", value: "alice@test.com" },
      { name: "To", value: "bob@test.com" },
      { name: "date", value: "Today" },
    ]);
    expect(subject).toBe("Meeting at 3");
    expect(from).toBe("alice@test.com");
    expect(to).toBe("bob@test.com");
    expect(date).toBe("Today");
    expect(headerMap["subject"]).toBe("Meeting at 3");
  });

  it("extractBodyFromPayload falls back to stripped HTML when plain text is absent", () => {
    const htmlText = Buffer.from("<p>Hello <b>World</b>!</p>", "utf-8").toString("base64url");
    const body = extractBodyFromPayload({
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/html",
          body: { size: 26, data: htmlText },
        },
      ],
    });
    expect(body).toBe("Hello World !");
  });
});

describe("gmail_search_threads tool", () => {
  it("successfully searches threads via ToolExecutor", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        threads: [
          { id: "t100", snippet: "Urgent meeting notes" },
          { id: "t101", snippet: "Weekly invoice attached" },
        ],
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const registry = new ToolRegistry().register(createGmailSearchTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-gmail-1",
        type: "function",
        function: {
          name: "gmail_search_threads",
          arguments: JSON.stringify({ query: "is:unread", maxResults: 2 }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      query: "is:unread",
      count: 2,
      threads: [
        { id: "t100", snippet: "Urgent meeting notes" },
        { id: "t101", snippet: "Weekly invoice attached" },
      ],
    });
  });

  it("never throws on invalid arguments — returns structured outcome (ADR 0003)", async () => {
    const client = new GmailClient({ accessToken: "tok" });
    const registry = new ToolRegistry().register(createGmailSearchTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-gmail-2",
        type: "function",
        function: {
          name: "gmail_search_threads",
          arguments: JSON.stringify({ maxResults: "not-a-number" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");
  });

  it("never throws on client network failure — returns structured tool_error outcome", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("Network offline");
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const registry = new ToolRegistry().register(createGmailSearchTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-gmail-3",
        type: "function",
        function: {
          name: "gmail_search_threads",
          arguments: JSON.stringify({ query: "label:INBOX" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("tool_error");
    expect(outcome.error?.message).toContain("Network offline");
  });
});

describe("list_emails tool", () => {
  it("successfully lists emails via ToolExecutor", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        messages: [
          { id: "msg-10", threadId: "th-10" },
          { id: "msg-11", threadId: "th-11" },
        ],
        nextPageToken: "token-abc",
        resultSizeEstimate: 12,
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const registry = new ToolRegistry().register(createListEmailsTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-list-1",
        type: "function",
        function: {
          name: "list_emails",
          arguments: JSON.stringify({ query: "label:INBOX", maxResults: 10 }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      messages: [
        { id: "msg-10", threadId: "th-10" },
        { id: "msg-11", threadId: "th-11" },
      ],
      nextPageToken: "token-abc",
      resultSizeEstimate: 12,
    });
  });

  it("rejects maxResults out of bounds (> 50)", async () => {
    const client = new GmailClient({ accessToken: "tok" });
    const registry = new ToolRegistry().register(createListEmailsTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-list-invalid",
        type: "function",
        function: {
          name: "list_emails",
          arguments: JSON.stringify({ maxResults: 100 }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");
  });
});

describe("get_email tool", () => {
  it("successfully retrieves message details via ToolExecutor", async () => {
    const encoded = Buffer.from("Meeting agenda content", "utf-8").toString("base64url");
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        id: "msg-77",
        threadId: "th-77",
        labelIds: ["INBOX"],
        snippet: "Meeting agenda...",
        payload: {
          headers: [
            { name: "Subject", value: "Team Sync Agenda" },
            { name: "From", value: "lead@example.com" },
          ],
          body: { data: encoded },
        },
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const registry = new ToolRegistry().register(createGetEmailTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-get-1",
        type: "function",
        function: {
          name: "get_email",
          arguments: JSON.stringify({ id: "msg-77" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    const email = outcome.result as { id: string; subject: string; body: string };
    expect(email.id).toBe("msg-77");
    expect(email.subject).toBe("Team Sync Agenda");
    expect(email.body).toBe("Meeting agenda content");
  });

  it("fails with invalid_arguments if id is missing", async () => {
    const client = new GmailClient({ accessToken: "tok" });
    const registry = new ToolRegistry().register(createGetEmailTool(client));
    const executor = new ToolExecutor(registry);

    const outcome = await executor.run(
      {
        id: "call-get-missing-id",
        type: "function",
        function: {
          name: "get_email",
          arguments: JSON.stringify({}),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");
  });
});

describe("list_labels tool", () => {
  it("successfully retrieves and filters labels by type", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "Label_1", name: "AI/Action Required", type: "user" },
          { id: "Label_2", name: "Finance", type: "user" },
        ],
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const registry = new ToolRegistry().register(createListLabelsTool(client));
    const executor = new ToolExecutor(registry);

    // Filter by type: user
    const outcome = await executor.run(
      {
        id: "call-labels-user",
        type: "function",
        function: {
          name: "list_labels",
          arguments: JSON.stringify({ type: "user" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      count: 2,
      labels: [
        { id: "Label_1", name: "AI/Action Required", type: "user" },
        { id: "Label_2", name: "Finance", type: "user" },
      ],
    });
  });
});

describe("create_label tool", () => {
  it("has mutating: true flag and creates label via ToolExecutor (explicit approval)", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        id: "Label_new",
        name: "AI/Review",
        type: "user",
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const tool = createCreateLabelTool(client);
    expect(tool.mutating).toBe(true);

    const registry = new ToolRegistry().register(tool);
    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    const outcome = await executor.run(
      {
        id: "call-create-label",
        type: "function",
        function: {
          name: "create_label",
          arguments: JSON.stringify({ name: "AI/Review" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      id: "Label_new",
      name: "AI/Review",
      type: "user",
    });
  });

  it("rejects empty name with invalid_arguments", async () => {
    const client = new GmailClient({ accessToken: "tok" });
    const registry = new ToolRegistry().register(createCreateLabelTool(client));
    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    const outcome = await executor.run(
      {
        id: "call-create-empty-name",
        type: "function",
        function: {
          name: "create_label",
          arguments: JSON.stringify({ name: "" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");
  });
});

describe("apply_label tool", () => {
  it("has mutating: true flag and modifies message labels via ToolExecutor", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        id: "msg-33",
        threadId: "th-33",
        labelIds: ["INBOX", "Label_Important"],
      }),
    ) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const tool = createApplyLabelTool(client);
    expect(tool.mutating).toBe(true);

    const registry = new ToolRegistry().register(tool);
    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    const outcome = await executor.run(
      {
        id: "call-apply-label",
        type: "function",
        function: {
          name: "apply_label",
          arguments: JSON.stringify({
            messageId: "msg-33",
            addLabelIds: ["Label_Important"],
            removeLabelIds: ["UNREAD"],
          }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      id: "msg-33",
      threadId: "th-33",
      labelIds: ["INBOX", "Label_Important"],
    });
  });

  it("rejects missing messageId with invalid_arguments", async () => {
    const client = new GmailClient({ accessToken: "tok" });
    const registry = new ToolRegistry().register(createApplyLabelTool(client));
    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    const outcome = await executor.run(
      {
        id: "call-apply-missing-id",
        type: "function",
        function: {
          name: "apply_label",
          arguments: JSON.stringify({ addLabelIds: ["Label_1"] }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.error?.code).toBe("invalid_arguments");
  });
});

describe("Gmail Read Status Tools (Phase 8B)", () => {
  it("mark_email_read modifies message by removing UNREAD label", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      const parsedBody = JSON.parse((init as RequestInit).body as string);
      expect(parsedBody.removeLabelIds).toEqual(["UNREAD"]);
      return jsonResponse(200, {
        id: "msg-read-1",
        threadId: "th-read-1",
        labelIds: ["INBOX"],
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const tool = createMarkEmailReadTool(client);
    expect(tool.mutating).toBe(true);
    const registry = new ToolRegistry().register(tool);
    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    const outcome = await executor.run(
      {
        id: "call-mark-read",
        type: "function",
        function: {
          name: "mark_email_read",
          arguments: JSON.stringify({ messageId: "msg-read-1" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      id: "msg-read-1",
      threadId: "th-read-1",
      labelIds: ["INBOX"],
    });
  });

  it("mark_email_unread modifies message by adding UNREAD label", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      const parsedBody = JSON.parse((init as RequestInit).body as string);
      expect(parsedBody.addLabelIds).toEqual(["UNREAD"]);
      return jsonResponse(200, {
        id: "msg-unread-1",
        threadId: "th-unread-1",
        labelIds: ["INBOX", "UNREAD"],
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "tok", fetchImpl });
    const tool = createMarkEmailUnreadTool(client);
    expect(tool.mutating).toBe(true);
    const registry = new ToolRegistry().register(tool);
    const executor = new ToolExecutor(registry, {
      mutationBudget: 1,
      approvalHandler: async () => true,
    });

    const outcome = await executor.run(
      {
        id: "call-mark-unread",
        type: "function",
        function: {
          name: "mark_email_unread",
          arguments: JSON.stringify({ messageId: "msg-unread-1" }),
        },
      },
      { runId: "test-run" },
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.result).toEqual({
      id: "msg-unread-1",
      threadId: "th-unread-1",
      labelIds: ["INBOX", "UNREAD"],
    });
  });

  it("evaluateInboxPolicy removes UNREAD label only when allowMarkAsRead is explicitly enabled", () => {
    const safeNewsletter = {
      category: "newsletters" as const,
      importance: "low" as const,
      urgency: "none" as const,
      actionRequired: false,
      suggestedAction: "archive_candidate" as const,
      confidence: 0.95,
      reason: "Marketing blast",
    };

    // Default: allowMarkAsRead is false
    const decisionDefault = evaluateInboxPolicy(safeNewsletter);
    expect(decisionDefault.labelsToRemove).not.toContain("UNREAD");

    // Opt-in: allowMarkAsRead is true
    const decisionOptIn = evaluateInboxPolicy(safeNewsletter, { allowMarkAsRead: true });
    expect(decisionOptIn.labelsToRemove).toContain("UNREAD");

    // Urgent / action-required email should NEVER have UNREAD removed even if allowMarkAsRead is true
    const urgentEmail = {
      category: "work" as const,
      importance: "high" as const,
      urgency: "urgent" as const,
      actionRequired: true,
      suggestedAction: "keep" as const,
      confidence: 0.95,
      reason: "Urgent client escalation",
    };
    const decisionUrgent = evaluateInboxPolicy(urgentEmail, { allowMarkAsRead: true });
    expect(decisionUrgent.labelsToRemove).not.toContain("UNREAD");
  });

  it("retrieves authenticated user profile via GmailClient.getProfile()", async () => {
    const fetchImpl = vi.fn(async (url: unknown) => {
      expect(String(url)).toBe("https://gmail.googleapis.com/gmail/v1/users/me/profile");
      return jsonResponse(200, {
        emailAddress: "alice@gmail.com",
        messagesTotal: 1200,
        threadsTotal: 800,
        historyId: "99999",
      });
    }) as unknown as typeof fetch;

    const client = new GmailClient({ accessToken: "mock-access-token", fetchImpl });
    const profile = await client.getProfile();
    expect(profile.emailAddress).toBe("alice@gmail.com");
    expect(profile.messagesTotal).toBe(1200);
  });

  it("manages multiple Gmail accounts, derives slugs, switches active account, and resolves credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-forge-accounts-"));
    try {
      expect(sanitizeAccountId(" Work.Email+1 ")).toBe("work-email-1");
      expect(deriveAccountIdFromEmail("alice@gmail.com", [])).toBe("alice");
      expect(deriveAccountIdFromEmail("alice@company.com", ["alice"])).toBe("alice-company-com");

      const store = new GmailAccountStore({ baseDir: dir });

      // .env fallback synthesizes "personal" when store is empty
      const initial = store.listAccounts({
        GMAIL_REFRESH_TOKEN: "mock-refresh-personal",
      });
      expect(initial).toHaveLength(1);
      expect(initial[0]?.id).toBe("personal");
      expect(initial[0]?.configured).toBe(true);
      expect(initial[0]?.source).toBe("env");

      // Add second account using shared client credentials
      store.upsertAccount({
        id: "work",
        label: "Work Gmail",
        emailAddress: "alice@company.com",
        refreshToken: "mock-refresh-work",
      });

      const list = store.listAccounts({
        GMAIL_REFRESH_TOKEN: "mock-refresh-personal",
      });
      expect(list.map((a) => a.id)).toEqual(["work", "personal"]);
      expect(store.getActiveAccountId()).toBe("work");

      // Resolve credentials by email or ID
      const workCreds = store.resolveCredentials("alice@company.com", {
        GMAIL_CLIENT_ID: "shared-client-id",
        GMAIL_CLIENT_SECRET: "shared-client-secret",
        GMAIL_REFRESH_TOKEN: "mock-refresh-personal",
      });
      expect(workCreds.accountId).toBe("work");
      expect(workCreds.refreshToken).toBe("mock-refresh-work");
      expect(workCreds.clientId).toBe("shared-client-id");

      const personalCreds = store.resolveCredentials("personal", {
        GMAIL_CLIENT_ID: "shared-client-id",
        GMAIL_CLIENT_SECRET: "shared-client-secret",
        GMAIL_REFRESH_TOKEN: "mock-refresh-personal",
      });
      expect(personalCreds.accountId).toBe("personal");
      expect(personalCreds.refreshToken).toBe("mock-refresh-personal");

      // Lazy profile discovery via resolveAndVerifyGmailAccount caches emailAddress
      const fetchImpl = vi.fn(async () =>
        jsonResponse(200, { emailAddress: "alice.personal@gmail.com" }),
      ) as unknown as typeof fetch;

      const resolved = await resolveAndVerifyGmailAccount({
        accountStore: store,
        requestedAccount: "personal",
        env: {
          GMAIL_ACCESS_TOKEN: "mock-access-token",
          GMAIL_REFRESH_TOKEN: "mock-refresh-personal",
        },
        fetchImpl,
      });
      expect(resolved.creds.emailAddress).toBe("alice.personal@gmail.com");
      expect(
        store
          .listAccounts({ GMAIL_REFRESH_TOKEN: "mock-refresh-personal" })
          .find((a) => a.id === "personal")?.emailAddress,
      ).toBe("alice.personal@gmail.com");

      // Switch back and remove
      store.setActiveAccount("personal");
      expect(store.getActiveAccountId()).toBe("personal");
      expect(store.removeAccount("work")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
