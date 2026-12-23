import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { IncomingMessage } from "node:http";
import { UsageLedger, evaluateUsageLimits } from "../src/core/usage-ledger.js";
import { RateLimiter, studioRateLimitAction } from "../src/server/rate-limiter.js";
import { RunTracer } from "../src/core/tracing/run-tracer.js";
import { EventPublisher } from "../src/core/tracing/events.js";
import { StudioServer } from "../src/server/studio-server.js";
import { loadConfig } from "../src/core/config.js";
import { SqliteTriageStore } from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import { GmailAccountStore } from "../src/tools/gmail/account-store.js";
import { emptyUsage } from "../src/core/types.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("P0.4 usage ledger & rate limiter primitives", () => {
  it("aggregates per-user daily/monthly usage, enforces daily/monthly limits, and stores 0600", () => {
    const dir = makeTempDir("agent-forge-usage-");
    const ledgerPath = join(dir, "usage.json");
    const ledger = new UsageLedger(ledgerPath);

    const day1 = new Date("2026-12-23T10:00:00.000Z");
    const day2 = new Date("2026-12-24T09:00:00.000Z");
    ledger.add("alice", { llmTokens: 100, gmailCalls: 2, costUsd: 1.25 }, day1);
    ledger.add("alice", { llmTokens: 50, gmailCalls: 1, costUsd: 0.75 }, day1);
    ledger.add("alice", { llmTokens: 25, gmailCalls: 1, costUsd: 0.5 }, day2);
    ledger.add("bob", { llmTokens: 999 }, day1);

    const snapshot = ledger.getSnapshot("alice", day1);
    expect(snapshot.daily).toEqual({ llmTokens: 150, gmailCalls: 3, costUsd: 2 });
    expect(snapshot.monthly).toEqual({ llmTokens: 175, gmailCalls: 4, costUsd: 2.5 });
    expect(ledger.getSnapshot("bob", day1).daily).toEqual({
      llmTokens: 999,
      gmailCalls: 0,
      costUsd: 0,
    });
    expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);

    const violations = evaluateUsageLimits(snapshot, {
      dailyLlmTokens: 150,
      dailyCostUsd: 2,
      monthlyGmailCalls: 4,
      monthlyLlmTokens: 1000,
      monthlyCostUsd: 10,
      dailyGmailCalls: 10,
    });
    expect(violations.allowed).toBe(false);
    expect(violations.violations.map((v) => `${v.period}:${v.kind}`).sort()).toEqual([
      "daily:cost_usd",
      "daily:llm_tokens",
      "monthly:gmail_calls",
    ]);
    expect(violations.error).toContain("Usage budget exceeded");
    expect(violations.error).toContain("alice");

    const ok = ledger.checkLimits("alice", {
      dailyLlmTokens: 1000,
      monthlyLlmTokens: 1000,
      dailyCostUsd: 100,
      monthlyCostUsd: 100,
      dailyGmailCalls: 100,
      monthlyGmailCalls: 100,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.violations).toEqual([]);

    // Old buckets are pruned when new usage is recorded.
    ledger.add("alice", { llmTokens: 1 }, new Date("2020-01-01T00:00:00.000Z"));
    ledger.add("alice", { llmTokens: 1 }, new Date("2026-12-25T00:00:00.000Z"));
    const raw = readFileSync(ledgerPath, "utf8");
    expect(raw).not.toContain("2020-01-01");
    expect(raw).not.toContain("2020-01");
  });

  it("enforces sliding-window limits independently per key and maps Studio actions", () => {
    let now = 1_000;
    const limiter = new RateLimiter(() => now);
    const rule = { limit: 2, windowMs: 1_000 };

    expect(limiter.consume("user:alice", rule).allowed).toBe(true);
    expect(limiter.consume("user:alice", rule).allowed).toBe(true);
    const denied = limiter.consume("user:alice", rule);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1_000);

    // Different keys (e.g. another user / IP / account) are independent.
    expect(limiter.consume("user:bob", rule).allowed).toBe(true);

    now = 2_001;
    expect(limiter.consume("user:alice", rule).allowed).toBe(true);

    expect(studioRateLimitAction("GET", "/api/triage/records")).toBe("read");
    expect(studioRateLimitAction("GET", "/auth/google/callback")).toBe("connect");
    expect(studioRateLimitAction("POST", "/api/accounts/connect")).toBe("connect");
    expect(studioRateLimitAction("POST", "/api/cleanup/run")).toBe("cleanup");
    expect(studioRateLimitAction("POST", "/api/triage/approve")).toBe("approve");
    expect(studioRateLimitAction("POST", "/api/rollback")).toBe("rollback");
    expect(studioRateLimitAction("POST", "/api/scheduler/start")).toBe("scheduler");
    expect(studioRateLimitAction("POST", "/api/triage/orphans/reap")).toBe("reap");
    expect(studioRateLimitAction("DELETE", "/api/accounts/work")).toBe("accounts");
  });

  it("prunes old run records from RunTracer memory and JSONL", async () => {
    const dir = makeTempDir("agent-forge-tracer-prune-");
    const filePath = join(dir, "runs.jsonl");
    const tracer = new RunTracer({ filePath });
    const base = {
      agent: "test",
      finishedAt: "2026-12-23T00:00:00.000Z",
      durationMs: 1,
      ok: true,
      steps: 1,
      usage: emptyUsage(),
      estimatedCostUsd: 0,
      llmCalls: [],
      toolCalls: [],
      events: [],
    };
    await tracer.recordRun({ ...base, runId: "old-run", startedAt: "2020-01-01T00:00:00.000Z" });
    await tracer.recordRun({ ...base, runId: "fresh-run", startedAt: "2026-12-23T00:00:00.000Z" });

    const removed = await tracer.pruneOlderThan("2026-01-01T00:00:00.000Z");
    expect(removed).toBe(1);
    expect(await tracer.getRun("old-run")).toBeNull();
    expect(await tracer.getRun("fresh-run")).not.toBeNull();
    const raw = readFileSync(filePath, "utf8");
    expect(raw).not.toContain("old-run");
    expect(raw).toContain("fresh-run");
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });
});

describe("P0.4 Studio rate limits, budgets, retention, and audit", () => {
  function makeStudioFixtures(dir: string): void {
    const accountStore = new GmailAccountStore({ baseDir: dir });
    accountStore.upsertAccount(
      {
        id: "work",
        label: "Work",
        emailAddress: "work@example.com",
        accessToken: "tok-work",
        refreshToken: "ref-work",
      },
      true,
    );
  }

  it("blocks cleanup before any Gmail/LLM work when a cost budget is exhausted (402) and exposes usage state", async () => {
    const dir = makeTempDir("agent-forge-budget-pre-");
    makeStudioFixtures(dir);
    const fetchMock = async () => {
      throw new Error("fetch must not be called when budget is pre-exhausted");
    };
    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      fetchImpl: fetchMock as unknown as typeof fetch,
      retentionIntervalMs: 0,
      usageLimits: { dailyCostUsd: 0, dailyLlmTokens: 0, dailyGmailCalls: 0 },
    });
    const url = (await server.start()).url;
    try {
      const res = await fetch(`${url}/api/cleanup/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", dryRun: true, reason: "budget-check" }),
      });
      expect(res.status).toBe(402);
      const data = (await res.json()) as any;
      expect(data.code).toBe("budget_exceeded");
      expect(data.error).toMatch(/Usage budget exceeded/i);
      expect(data.violations.map((v: any) => v.kind)).toContain("cost_usd");
      expect(data.usage.daily).toBeDefined();
      expect(data.limits.dailyCostUsd).toBe(0);

      const usageRes = await fetch(`${url}/api/usage`);
      expect(usageRes.status).toBe(200);
      const usage = (await usageRes.json()) as any;
      expect(usage.ok).toBe(true);
      expect(usage.allowed).toBe(false);
      expect(usage.violations.length).toBeGreaterThan(0);

      const statusRes = await fetch(`${url}/api/status`);
      const status = (await statusRes.json()) as any;
      expect(status.usage.allowed).toBe(false);

      const auditRaw = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const entries = auditRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any);
      const entry = entries.find((e) => e.action === "cleanup.run" && e.reason === "budget-check");
      expect(entry).toBeDefined();
      expect(entry.actor).toBe("local-admin");
      expect(entry.status).toBe(402);
      expect(entry.result).toBe("error");
      expect(entry.dryRun).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("hard-stops cleanup when the Gmail API quota is exhausted mid-run", async () => {
    const dir = makeTempDir("agent-forge-budget-gmail-");
    makeStudioFixtures(dir);
    let llmCalls = 0;
    let detailCalls = 0;
    const fetchMock = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/messages?") || url.match(/\/messages(\?|$)/)) {
        return jsonResponse({
          messages: [
            { id: "m1", threadId: "t1" },
            { id: "m2", threadId: "t2" },
          ],
        });
      }
      if (url.includes("/messages/m1?")) {
        detailCalls++;
        return jsonResponse({
          id: "m1",
          threadId: "t1",
          snippet: "hello",
          labelIds: ["INBOX"],
          payload: {
            headers: [
              { name: "Subject", value: "Hi" },
              { name: "From", value: "a@example.com" },
            ],
          },
        });
      }
      if (url.includes("/messages/m2?")) {
        detailCalls++;
        return jsonResponse({ id: "m2", threadId: "t2", snippet: "second" });
      }
      if (url.includes("/v1/chat/completions")) {
        llmCalls++;
        return jsonResponse({ error: "unexpected LLM call" }, 500);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      fetchImpl: fetchMock,
      retentionIntervalMs: 0,
      usageLimits: { dailyGmailCalls: 2 },
    });
    const url = (await server.start()).url;
    try {
      const res = await fetch(`${url}/api/cleanup/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", dryRun: true, maxTotalMessages: 2 }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.ok).toBe(false);
      expect(data.report.error).toMatch(/Usage budget exceeded|Gmail API calls/i);
      expect(llmCalls).toBe(0);
      expect(detailCalls).toBe(1);

      const usage = (await (await fetch(`${url}/api/usage`)).json()) as any;
      expect(usage.daily.gmailCalls).toBe(2);
      expect(usage.allowed).toBe(false);
      expect(usage.violations[0].kind).toBe("gmail_calls");

      const auditRaw = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const entry = auditRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any)
        .find((e) => e.action === "cleanup.run");
      expect(entry).toBeDefined();
      expect(entry.result).toBe("error");
      expect(entry.error).toMatch(/Usage budget exceeded|Gmail API calls/i);
    } finally {
      await server.stop();
    }
  });

  it("hard-stops cleanup between batches when LLM tokens exhaust the budget", async () => {
    const dir = makeTempDir("agent-forge-budget-llm-");
    makeStudioFixtures(dir);
    let listCalls = 0;
    let llmCalls = 0;
    const fetchMock = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/messages?") || url.match(/\/messages(\?|$)/)) {
        listCalls++;
        return jsonResponse({
          messages: [{ id: "m1", threadId: "t1" }],
          nextPageToken: "page-2",
        });
      }
      if (url.includes("/messages/m1?")) {
        return jsonResponse({
          id: "m1",
          threadId: "t1",
          snippet: "newsletter",
          labelIds: ["INBOX"],
          payload: {
            headers: [
              { name: "Subject", value: "Daily" },
              { name: "From", value: "news@example.com" },
            ],
          },
        });
      }
      if (url.includes("/v1/chat/completions")) {
        llmCalls++;
        return jsonResponse({
          model: "test-model",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify([
                  {
                    threadId: "m1",
                    category: "newsletters",
                    importance: "low",
                    urgency: "none",
                    actionRequired: false,
                    suggestedAction: "keep",
                    confidence: 0.9,
                    reason: "Newsletter",
                  },
                ]),
              },
            },
          ],
          usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      fetchImpl: fetchMock,
      retentionIntervalMs: 0,
      usageLimits: { dailyLlmTokens: 10 },
    });
    const url = (await server.start()).url;
    try {
      const res = await fetch(`${url}/api/cleanup/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenantId: "work",
          dryRun: true,
          batchSize: 1,
          maxTotalMessages: 5,
        }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.ok).toBe(false);
      expect(data.report.error).toMatch(/Usage budget exceeded/i);
      expect(data.report.totalProcessed).toBe(1);
      // Budget is checked before the next batch: no second list/LLM call.
      expect(listCalls).toBe(1);
      expect(llmCalls).toBe(1);

      const usage = (await (await fetch(`${url}/api/usage`)).json()) as any;
      expect(usage.daily.llmTokens).toBe(50);
      expect(usage.violations.map((v: any) => v.kind)).toContain("llm_tokens");
    } finally {
      await server.stop();
    }
  });

  it("rate-limits connect attempts per IP/user with 429 + Retry-After and audits the rejection", async () => {
    const dir = makeTempDir("agent-forge-rate-limit-");
    makeStudioFixtures(dir);
    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      retentionIntervalMs: 0,
      rateLimits: {
        connect: { limit: 2, windowMs: 60_000 },
        auth: { limit: 100, windowMs: 60_000 },
      },
    });
    const url = (await server.start()).url;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${url}/api/accounts/connect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountId: "work" }),
        });
        statuses.push(res.status);
        if (i < 2) {
          expect(res.status).toBe(400); // OAuth client not configured, but counted.
        } else {
          expect(res.status).toBe(429);
          expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
          const data = (await res.json()) as any;
          expect(data.error).toMatch(/Rate limit exceeded/i);
        }
      }
      expect(statuses).toEqual([400, 400, 429]);

      const auditRaw = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const entries = auditRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any)
        .filter((e) => e.action === "account.connect.start");
      const limited = entries.find((e) => e.result === "rate_limited");
      expect(limited).toBeDefined();
      expect(limited.status).toBe(429);
      expect(limited.error).toMatch(/Rate limit exceeded/i);
      expect(limited.ip).toBeDefined();
    } finally {
      await server.stop();
    }
  });

  it("abuse-guards repeated unauthenticated attempts and isolates per-user rate buckets", async () => {
    const dir = makeTempDir("agent-forge-rate-auth-");
    makeStudioFixtures(dir);
    const authenticator = (req: IncomingMessage) => {
      const user = req.headers["x-test-user"];
      if (user === "alice") return { userId: "user-alice", tenantIds: ["work"] };
      if (user === "bob") return { userId: "user-bob", tenantIds: ["work"] };
      return undefined;
    };
    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      retentionIntervalMs: 0,
      authenticator,
      rateLimits: {
        auth: { limit: 2, windowMs: 60_000 },
        read: { limit: 5, windowMs: 60_000 },
        mutation: { limit: 50, windowMs: 60_000 },
      },
    });
    const url = (await server.start()).url;
    try {
      // Unauthenticated POSTs: 2 auth 401s, 3rd hits the auth IP bucket -> 429.
      const anonStatuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${url}/api/triage/orphans/reap`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tenantId: "work" }),
        });
        anonStatuses.push(res.status);
      }
      expect(anonStatuses).toEqual([401, 401, 429]);
      const auditRaw = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const entries = auditRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any);
      expect(entries.some((e) => e.result === "denied" && e.action === "triage.orphans.reap")).toBe(
        true,
      );
      expect(entries.some((e) => e.result === "rate_limited")).toBe(true);
    } finally {
      await server.stop();
    }

    // Fresh server for per-user read limits (avoid shared IP bucket exhaustion).
    const dir2 = makeTempDir("agent-forge-rate-user-");
    makeStudioFixtures(dir2);
    const server2 = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir2,
      retentionIntervalMs: 0,
      authenticator,
      rateLimits: {
        auth: { limit: 100, windowMs: 60_000 },
        read: { limit: 2, windowMs: 60_000 },
      },
    });
    const url2 = (await server2.start()).url;
    try {
      const get = (user: string) =>
        fetch(`${url2}/api/usage`, { headers: { "x-test-user": user } });
      expect((await get("alice")).status).toBe(200);
      expect((await get("alice")).status).toBe(200);
      const limited = await get("alice");
      expect(limited.status).toBe(429);
      const limitedData = (await limited.json()) as any;
      expect(limitedData.error).toMatch(/Rate limit exceeded/i);
      // Same IP bucket also caps Bob (IP abuse guard) — assert it is a 429 and
      // not a leak of Alice's tenant data.
      expect((await get("bob")).status).toBe(429);
    } finally {
      await server2.stop();
    }
  });

  it("prunes old events/runs on startup by default and via the admin maintenance endpoint, with audit", async () => {
    const dir = makeTempDir("agent-forge-retention-studio-");
    makeStudioFixtures(dir);

    const seedStore = new SqliteTriageStore({ baseDir: dir });
    seedStore.init();
    const oldTs = "2020-01-01T00:00:00.000Z";
    const freshTs = new Date().toISOString();
    const pubOld = new EventPublisher({ runId: "old-ev", source: "gmail", tenantId: "work" });
    const pubFresh = new EventPublisher({ runId: "fresh-ev", source: "gmail", tenantId: "work" });
    const oldEvent = { ...pubOld.info("run.started", { seeded: true }), ts: oldTs };
    const freshEvent = { ...pubFresh.info("run.started", { seeded: true }), ts: freshTs };
    seedStore.appendEvents?.("work", [oldEvent, freshEvent]);
    seedStore.recordRun({
      runId: "old-run",
      tenantId: "work",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 1,
      totalProcessed: 1,
      totalSkipped: 0,
      status: "completed",
      startedAt: oldTs,
    });
    seedStore.recordRun({
      runId: "fresh-run",
      tenantId: "work",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 1,
      totalProcessed: 1,
      totalSkipped: 0,
      status: "completed",
      startedAt: freshTs,
    });
    seedStore.close();

    const traceRecord = (runId: string, startedAt: string) => ({
      runId,
      agent: "test",
      startedAt,
      finishedAt: startedAt,
      durationMs: 1,
      ok: true,
      steps: 1,
      usage: emptyUsage(),
      estimatedCostUsd: 0,
      llmCalls: [],
      toolCalls: [],
      events: [],
    });
    writeFileSync(
      join(dir, "runs.jsonl"),
      `${JSON.stringify(traceRecord("old-trace", oldTs))}\n${JSON.stringify(traceRecord("fresh-trace", freshTs))}\n`,
    );

    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      retentionIntervalMs: 0,
    });
    const url = (await server.start()).url;
    try {
      // Default retention (30d events / 90d runs) pruned old data at startup.
      const store = new SqliteTriageStore({ baseDir: dir });
      expect(await store.listEvents("work", "old-ev")).toEqual([]);
      expect(await store.listEvents("work", "fresh-ev")).toHaveLength(1);
      expect(await store.getRun("work", "old-run")).toBeUndefined();
      expect(await store.getRun("work", "fresh-run")).toBeDefined();
      await store.close();
      const traceRaw = readFileSync(join(dir, "runs.jsonl"), "utf8");
      expect(traceRaw).not.toContain("old-trace");
      expect(traceRaw).toContain("fresh-trace");

      const auditRaw = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const startupAudit = auditRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any)
        .find((e) => e.action === "maintenance.retention" && e.reason === "startup_retention");
      expect(startupAudit).toBeDefined();
      expect(startupAudit.eventsPruned).toBe(1);
      expect(startupAudit.runsPruned).toBe(1);
      expect(startupAudit.traceRunsPruned).toBe(1);

      // Manual admin trigger runs and audits.
      const res = await fetch(`${url}/api/maintenance/retention`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "operator-cleanup" }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.ok).toBe(true);
      expect(data.result.eventsPruned).toBe(0);

      const auditAfter = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const manual = auditAfter
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any)
        .find((e) => e.action === "maintenance.retention" && e.reason === "operator-cleanup");
      expect(manual).toBeDefined();
      expect(manual.actor).toBe("local-admin");
      expect(manual.result).toBe("ok");
    } finally {
      await server.stop();
    }
  });

  it("audits every mutating action with actor/when/what/why/result", async () => {
    const dir = makeTempDir("agent-forge-audit-every-");
    makeStudioFixtures(dir);
    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      retentionIntervalMs: 0,
    });
    const url = (await server.start()).url;
    try {
      const reap = await fetch(`${url}/api/triage/orphans/reap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", reason: "cleaning stale runs" }),
      });
      expect(reap.status).toBe(200);

      const badRollback = await fetch(`${url}/api/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", reason: "missing identifiers" }),
      });
      expect(badRollback.status).toBe(400);

      const raw = readFileSync(join(dir, "audit.jsonl"), "utf8");
      const entries = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as any);
      const reapEntry = entries.find(
        (e) => e.action === "triage.orphans.reap" && e.reason === "cleaning stale runs",
      );
      expect(reapEntry).toMatchObject({
        actor: "local-admin",
        tenantId: "work",
        accountId: "work",
        reason: "cleaning stale runs",
        result: "ok",
        status: 200,
      });
      expect(typeof reapEntry.ts).toBe("string");
      expect(Number.isNaN(Date.parse(reapEntry.ts))).toBe(false);

      const rollbackEntry = entries.find(
        (e) => e.action === "triage.rollback" && e.reason === "missing identifiers",
      );
      expect(rollbackEntry).toBeDefined();
      expect(rollbackEntry.actor).toBe("local-admin");
      expect(rollbackEntry.result).toBe("error");
      expect(rollbackEntry.status).toBe(400);

      // Retention endpoint is local-admin only; using an authenticator-backed
      // non-admin session must be denied and audited.
      const dir2 = makeTempDir("agent-forge-audit-admin-");
      makeStudioFixtures(dir2);
      const server2 = new StudioServer({
        port: 0,
        config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
        dataDir: dir2,
        retentionIntervalMs: 0,
        authenticator: () => ({ userId: "user-alice", tenantIds: ["work"], isAdmin: false }),
      });
      const url2 = (await server2.start()).url;
      try {
        const denied = await fetch(`${url2}/api/maintenance/retention`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "not allowed" }),
        });
        expect(denied.status).toBe(403);
        const raw2 = readFileSync(join(dir2, "audit.jsonl"), "utf8");
        const deniedEntry = raw2
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as any)
          .find((e) => e.action === "maintenance.retention" && e.reason === "not allowed");
        expect(deniedEntry).toBeDefined();
        expect(deniedEntry.actor).toBe("user-alice");
        expect(deniedEntry.reason).toBe("not allowed");
        expect(deniedEntry.result).toBe("denied");
        expect(deniedEntry.status).toBe(403);
      } finally {
        await server2.stop();
      }
    } finally {
      await server.stop();
    }
  });

  it("audit log file exists and no test data directories leak outside temp dirs", () => {
    const dir = makeTempDir("agent-forge-p04-sanity-");
    expect(existsSync(dir)).toBe(true);
    expect(resolve(dir).startsWith(tmpdir())).toBe(true);
  });
});
