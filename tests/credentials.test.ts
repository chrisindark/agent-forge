import { describe, it, expect, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AesGcmTokenCipher, createTokenCipher } from "../src/tools/gmail/token-cipher.js";
import { GmailAccountStore } from "../src/tools/gmail/account-store.js";
import { GmailClient, GmailError } from "../src/tools/gmail/gmail-client.js";
import { GMAIL_OAUTH_SCOPE_STRING } from "../src/tools/gmail/oauth-scopes.js";
import { redactText, redactValue } from "../src/core/redact.js";
import { EventPublisher, type AgentEvent } from "../src/core/tracing/events.js";
import { RunTracer } from "../src/core/tracing/run-tracer.js";
import { emptyUsage } from "../src/core/types.js";

describe("P0.3 credential protection", () => {
  it("encrypts Gmail tokens with AES-256-GCM and rejects wrong keys", () => {
    const cipher = new AesGcmTokenCipher("unit-test-secret-key");
    const first = cipher.encrypt("refresh-token-123");
    const second = cipher.encrypt("refresh-token-123");

    expect(first).toMatch(/^enc:v1:/);
    expect(first).not.toContain("refresh-token-123");
    expect(first).not.toBe(second);
    expect(cipher.decrypt(first)).toBe("refresh-token-123");
    expect(() => new AesGcmTokenCipher("different-secret-key").decrypt(first)).toThrow(/decrypt/i);
  });

  it("requires an explicit key in production and uses a 0600 local key file otherwise", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-forge-cipher-"));
    const savedKey = process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
    delete process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
    try {
      const keyFilePath = join(dir, ".gmail-token.key");
      expect(() => createTokenCipher({ keyFilePath, requireExplicitKey: true })).toThrow(
        /GMAIL_TOKEN_ENCRYPTION_KEY/,
      );

      const cipher = createTokenCipher({ keyFilePath });
      expect(existsSync(keyFilePath)).toBe(true);
      expect(statSync(keyFilePath).mode & 0o777).toBe(0o600);
      const encrypted = cipher.encrypt("local-secret");

      const reloaded = createTokenCipher({ keyFilePath });
      expect(reloaded.decrypt(encrypted)).toBe("local-secret");
    } finally {
      if (savedKey === undefined) delete process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
      else process.env.GMAIL_TOKEN_ENCRYPTION_KEY = savedKey;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores Gmail OAuth tokens encrypted at rest, migrates legacy plaintext, and persists rotations", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-forge-accounts-enc-"));
    try {
      const key = "test-account-store-key";
      const filePath = join(dir, "gmail-accounts.json");
      const store = new GmailAccountStore({ baseDir: dir, encryptionKey: key });
      store.upsertAccount(
        {
          id: "work",
          label: "Work",
          refreshToken: "refresh-secret-1",
          accessToken: "access-secret-1",
        },
        true,
      );

      const raw = readFileSync(filePath, "utf8");
      expect(raw).not.toContain("refresh-secret-1");
      expect(raw).not.toContain("access-secret-1");
      expect(raw).toContain("enc:v1:");
      expect(statSync(filePath).mode & 0o777).toBe(0o600);

      const reopened = new GmailAccountStore({ baseDir: dir, encryptionKey: key });
      expect(reopened.resolveCredentials("work").refreshToken).toBe("refresh-secret-1");
      expect(reopened.resolveCredentials("work").accessToken).toBe("access-secret-1");

      expect(
        reopened.updateTokens("work", {
          accessToken: "access-secret-2",
          refreshToken: "refresh-secret-2",
        }),
      ).toBe(true);
      const rawAfter = readFileSync(filePath, "utf8");
      expect(rawAfter).not.toContain("access-secret-2");
      expect(rawAfter).not.toContain("refresh-secret-2");
      expect(reopened.resolveCredentials("work").refreshToken).toBe("refresh-secret-2");

      // Legacy plaintext file is transparently migrated on load.
      const legacyDir = join(dir, "legacy");
      mkdirSync(legacyDir, { recursive: true });
      const legacyPath = join(legacyDir, "gmail-accounts.json");
      writeFileSync(
        legacyPath,
        JSON.stringify({
          activeAccountId: "personal",
          accounts: [
            {
              id: "personal",
              label: "Personal",
              refreshToken: "legacy-refresh",
              accessToken: "legacy-access",
              updatedAt: new Date().toISOString(),
            },
          ],
        }),
      );
      const legacyStore = new GmailAccountStore({ baseDir: legacyDir, encryptionKey: key });
      expect(legacyStore.resolveCredentials("personal").refreshToken).toBe("legacy-refresh");
      const legacyRaw = readFileSync(legacyPath, "utf8");
      expect(legacyRaw).not.toContain("legacy-refresh");
      expect(legacyRaw).not.toContain("legacy-access");
      expect(legacyRaw).toContain("enc:v1:");

      const wrongKey = new GmailAccountStore({ baseDir: dir, encryptionKey: "wrong-key" });
      expect(() => wrongKey.load()).toThrow(/decrypt/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses plaintext token storage in production without an explicit key", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-forge-accounts-prod-"));
    const savedNodeEnv = process.env.NODE_ENV;
    const savedKey = process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GMAIL_TOKEN_ENCRYPTION_KEY;

      const store = new GmailAccountStore({ baseDir: dir });
      expect(() => store.upsertAccount({ id: "work", refreshToken: "prod-ref" })).toThrow(
        /GMAIL_TOKEN_ENCRYPTION_KEY/,
      );
      expect(existsSync(join(dir, "gmail-accounts.json"))).toBe(false);

      process.env.GMAIL_TOKEN_ENCRYPTION_KEY = "explicit-production-key";
      const configured = new GmailAccountStore({ baseDir: dir });
      configured.upsertAccount({ id: "work", refreshToken: "prod-ref" });
      const raw = readFileSync(join(dir, "gmail-accounts.json"), "utf8");
      expect(raw).not.toContain("prod-ref");
      expect(raw).toContain("enc:v1:");
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedKey === undefined) delete process.env.GMAIL_TOKEN_ENCRYPTION_KEY;
      else process.env.GMAIL_TOKEN_ENCRYPTION_KEY = savedKey;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists refreshed tokens, surfaces invalid_grant as fatal, and revokes tokens", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/profile")) {
        const auth = new Headers(init?.headers).get("Authorization");
        return new Response(
          JSON.stringify({ emailAddress: auth === "Bearer new-access" ? "ok@example.com" : "bad" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://oauth2.googleapis.com/revoke") {
        return new Response("", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const refreshed: Array<{ accessToken: string; refreshToken?: string }> = [];
    const client = new GmailClient({
      refreshToken: "old-refresh",
      clientId: "cid",
      clientSecret: "csecret",
      fetchImpl,
      onTokenRefresh: (tokens) => {
        refreshed.push(tokens);
      },
    });

    const profile = await client.getProfile();
    expect(profile.emailAddress).toBe("ok@example.com");
    expect(refreshed).toEqual([{ accessToken: "new-access", refreshToken: "new-refresh" }]);
    const tokenCall = calls.find((c) => c.url.endsWith("/token"))!;
    expect(String(tokenCall.init?.body)).toContain("refresh_token=old-refresh");

    await client.revokeToken("new-refresh");
    const revokeCall = calls.find((c) => c.url.endsWith("/revoke"))!;
    expect(revokeCall.init?.method).toBe("POST");
    expect(String(revokeCall.init?.body)).toBe("token=new-refresh");

    const invalidGrantFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    ) as unknown as typeof fetch;
    const badClient = new GmailClient({
      refreshToken: "revoked-refresh",
      clientId: "cid",
      clientSecret: "csecret",
      fetchImpl: invalidGrantFetch,
    });
    let caught: unknown;
    try {
      await badClient.getProfile();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GmailError);
    expect((caught as GmailError).fatal).toBe(true);
    expect((caught as Error).message).toMatch(/invalid_grant|revoked/i);
  });

  it("uses only the least-privilege gmail.modify scope", () => {
    expect(GMAIL_OAUTH_SCOPE_STRING).toBe("https://www.googleapis.com/auth/gmail.modify");
    expect(GMAIL_OAUTH_SCOPE_STRING).not.toContain("gmail.labels");
  });

  it("redacts credential-shaped strings, object fields, events, and run records", async () => {
    const redactedText = redactText(
      'Authorization: Bearer abc123 ya29.abcdef 1//refreshvalue {"refresh_token":"secret-refresh","access_token":"secret-access"} sk-1234567890',
    );
    expect(redactedText).not.toContain("abc123");
    expect(redactedText).not.toContain("ya29.abcdef");
    expect(redactedText).not.toContain("refreshvalue");
    expect(redactedText).not.toContain("secret-refresh");
    expect(redactedText).not.toContain("secret-access");
    expect(redactedText).not.toContain("sk-1234567890");

    const redactedValue = redactValue({
      user: "alice",
      refreshToken: "r-secret",
      nested: { authorization: "Bearer t-secret", apiKey: "k-secret" },
      note: "token=ya29.value",
    });
    expect(redactedValue.user).toBe("alice");
    expect(redactedValue.refreshToken).toBe("[REDACTED]");
    expect(redactedValue.nested.authorization).toBe("[REDACTED]");
    expect(redactedValue.nested.apiKey).toBe("[REDACTED]");
    expect(redactedValue.note).not.toContain("ya29.value");

    const received: AgentEvent[] = [];
    const publisher = new EventPublisher({
      runId: "redact-run",
      sinks: [(event) => received.push(event)],
    });
    publisher.info("llm.call", {
      error: "Bearer super-secret-token",
      nested: { refreshToken: "r-value", accessToken: "a-value" },
      safe: "hello",
    });
    const serializedEvent = JSON.stringify(received);
    expect(serializedEvent).not.toContain("super-secret-token");
    expect(serializedEvent).not.toContain("r-value");
    expect(serializedEvent).not.toContain("a-value");
    expect(received[0]!.data.safe).toBe("hello");

    const dir = mkdtempSync(join(tmpdir(), "agent-forge-tracer-redact-"));
    try {
      const tracer = new RunTracer({ filePath: join(dir, "runs.jsonl") });
      const now = new Date().toISOString();
      await tracer.recordRun({
        runId: "run-secret",
        agent: "test",
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        ok: false,
        steps: 1,
        usage: emptyUsage(),
        estimatedCostUsd: 0,
        error: "Gmail API Error (401): Authorization: Bearer ya29.super-secret-value",
        llmCalls: [],
        toolCalls: [
          {
            step: 1,
            name: "apply_label",
            ok: false,
            durationMs: 1,
            error: "refresh_token=refresh-secret-value",
          },
        ],
        events: [],
      });
      const raw = readFileSync(join(dir, "runs.jsonl"), "utf8");
      expect(raw).not.toContain("super-secret-value");
      expect(raw).not.toContain("refresh-secret-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
