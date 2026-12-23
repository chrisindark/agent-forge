import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { request, type IncomingMessage } from "node:http";
import { StudioServer } from "../src/server/studio-server.js";
import { loadConfig } from "../src/core/config.js";
import { EventPublisher } from "../src/core/tracing/events.js";
import { SqliteTriageStore } from "../src/agents/gmail-assistant/storage/sqlite-store.js";
import { MemoryTriageStore } from "../src/agents/gmail-assistant/storage/memory-store.js";
import { GmailAccountStore } from "../src/tools/gmail/account-store.js";

describe("Milestone 6 (M6) — Studio Server & Control Plane", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-m6-"));
    // Start on a dynamic ephemeral port with hermetic test config
    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
    });
    server = new StudioServer({
      port: 3829,
      config: testConfig,
      dataDir,
      retentionIntervalMs: 0,
    });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("serves the embedded HTML dashboard at GET /", async () => {
    const res = await fetch(`${serverUrl}/`);
    expect(res.status).toBe(200);
    const contentType = res.headers.get("content-type");
    expect(contentType).toContain("text/html");

    const html = await res.text();
    expect(html).toContain("Agent Forge Studio");
    expect(html).toContain("Inbox Triage & Review");
    expect(html).toContain("Observability & Traces");
    expect(html).toContain("form-archive");
    expect(html).toContain("Archive Safe Non-Actionable Candidates");
    // Event-logging dashboard wiring: run history, event viewer, live SSE feed
    expect(html).toContain("/api/events/stream");
    expect(html).toContain("/api/triage/runs");
    expect(html).toContain("loadTriageRuns");
    expect(html).toContain("viewRunEvents");
    expect(html).toContain("startEventStream");
    expect(html).toContain("onTenantChange");
    expect(html).toContain("event-viewer");
    expect(html).toContain("triage-runs-table-body");
    expect(html).toContain("live-event-feed");
    // Orphan panel: read-only detection + explicit reap
    expect(html).toContain("/api/triage/orphans");
    expect(html).toContain("loadOrphans");
    expect(html).toContain("reapOrphans");
    expect(html).toContain("orphans-table-body");
    expect(html).toContain("orphan-cutoff");
    // New Studio improvements: dynamic tenants, pagination, rollback run, native dialogs
    expect(html).toContain("loadTenants");
    expect(html).toContain("triage-pagination");
    expect(html).toContain("Rollback Run");
    expect(html).toContain("email-detail-dialog");
    expect(html).toContain("trace-detail-dialog");
    expect(html).toContain("confirm-dialog");
    expect(html).toContain("alert-dialog");
    // Multi-account UI: active email banner, switcher, and add-account modal
    expect(html).toContain("Running Classifier On Email Account");
    expect(html).toContain("active-account-email");
    expect(html).toContain("btn-add-account");
    expect(html).toContain("add-account-dialog");
    expect(html).toContain("openAddAccountDialog");
    expect(html).toContain("/api/accounts");
    // Cron preview: button, output slot, and its fetch wiring
    expect(html).toContain("previewCron");
    expect(html).toContain("cron-preview");
  });

  it("serves HTML with zero syntax errors in all embedded script blocks", async () => {
    const { Script } = await import("node:vm");
    const res = await fetch(`${serverUrl}/`);
    const html = await res.text();
    const scriptRegex = /<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = scriptRegex.exec(html)) !== null) {
      count++;
      const code = match[1] ?? "";
      expect(() => new Script(code)).not.toThrow();
    }
    expect(count).toBeGreaterThanOrEqual(2);
  });

  it("returns server and agent status at GET /api/status", async () => {
    const res = await fetch(`${serverUrl}/api/status`);
    expect(res.status).toBe(200);

    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.version).toBe("0.1.0");
    expect(typeof data.provider).toBe("string");
    expect(typeof data.model).toBe("string");
    expect(typeof data.dataDir).toBe("string");
  });

  it("returns tenant listing at GET /api/tenants", async () => {
    const res = await fetch(`${serverUrl}/api/tenants`);
    expect(res.status).toBe(200);

    const data = (await res.json()) as any;
    expect(Array.isArray(data.tenants)).toBe(true);
    expect(data.tenants.length).toBeGreaterThan(0);
    expect(data.tenants[0].id).toBeDefined();
  });

  it("returns triage records with filtering at GET /api/triage/records", async () => {
    const res = await fetch(`${serverUrl}/api/triage/records?tenant=personal&limit=5&offset=0`);
    expect(res.status).toBe(200);

    const data = (await res.json()) as any;
    expect(data.tenant).toBe("personal");
    expect(Array.isArray(data.records)).toBe(true);
    expect(typeof data.total).toBe("number");
    expect(data.limit).toBe(5);
    expect(data.offset).toBe(0);
  });

  it("rejects path traversal tenant identifiers with 400", async () => {
    const res = await fetch(
      `${serverUrl}/api/triage/records?tenant=${encodeURIComponent("../escape")}`,
    );
    expect(res.status).toBe(400);
    const data = (await res.json()) as any;
    expect(data.error).toContain("Invalid tenant identifier");

    const statsRes = await fetch(`${serverUrl}/api/triage/stats?tenant=..%2Fescape`);
    expect(statsRes.status).toBe(400);

    const eventsRes = await fetch(
      `${serverUrl}/api/triage/runs/some-run/events?tenant=${encodeURIComponent("../../x")}`,
    );
    expect(eventsRes.status).toBe(400);
  });

  it("returns triage distribution stats at GET /api/triage/stats", async () => {
    const res = await fetch(`${serverUrl}/api/triage/stats?tenant=personal`);
    expect(res.status).toBe(200);

    const data = (await res.json()) as any;
    expect(data.tenant).toBe("personal");
    expect(data.stats).toBeDefined();
    expect(typeof data.stats.totalRecorded).toBe("number");
    expect(typeof data.stats.retainedCount).toBe("number");
    expect(typeof data.stats.archivedCount).toBe("number");
    expect(data.stats.byCategory).toBeDefined();
  });

  it("returns recent agent run traces at GET /api/runs", async () => {
    const res = await fetch(`${serverUrl}/api/runs`);
    expect(res.status).toBe(200);

    const data = (await res.json()) as any;
    expect(Array.isArray(data.runs)).toBe(true);
  });

  it("returns recent triage execution runs at GET /api/triage/runs", async () => {
    const res = await fetch(`${serverUrl}/api/triage/runs?tenant=personal`);
    expect(res.status).toBe(200);

    const data = (await res.json()) as any;
    expect(data.tenant).toBe("personal");
    expect(Array.isArray(data.runs)).toBe(true);
  });

  it("handles rollback requests at POST /api/rollback gracefully", async () => {
    // Missing parameters returns 400
    const invalidRes = await fetch(`${serverUrl}/api/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal" }),
    });
    expect(invalidRes.status).toBe(400);

    // Non-existent message returns ok: false
    const nonExistentRes = await fetch(`${serverUrl}/api/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "non-existent-msg" }),
    });
    expect(nonExistentRes.status).toBe(200);
    const nonExistentData = (await nonExistentRes.json()) as any;
    expect(nonExistentData.ok).toBe(false);
  });

  it("provides background scheduler controls at /api/scheduler endpoints", async () => {
    // 1. Initial status
    const getRes = await fetch(`${serverUrl}/api/scheduler`);
    expect(getRes.status).toBe(200);
    const getData = (await getRes.json()) as any;
    expect(getData.ok).toBe(true);
    expect(getData.status).toBeDefined();
    expect(typeof getData.status.running).toBe("boolean");

    // 2. Start scheduler
    const startRes = await fetch(`${serverUrl}/api/scheduler/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intervalMinutes: 30, dryRun: true }),
    });
    expect(startRes.status).toBe(200);
    const startData = (await startRes.json()) as any;
    expect(startData.ok).toBe(true);
    expect(startData.status.running).toBe(true);
    expect(startData.status.intervalMinutes).toBe(30);

    // 3. Stop scheduler
    const stopRes = await fetch(`${serverUrl}/api/scheduler/stop`, {
      method: "POST",
    });
    expect(stopRes.status).toBe(200);
    const stopData = (await stopRes.json()) as any;
    expect(stopData.ok).toBe(true);
    expect(stopData.status.running).toBe(false);
  });

  it("handles human-in-the-loop action approval at POST /api/triage/approve", async () => {
    // Missing parameters returns 400
    const invalidRes = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal" }),
    });
    expect(invalidRes.status).toBe(400);

    // Non-existent message returns 404
    const nonExistentRes = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "missing-msg-id" }),
    });
    expect(nonExistentRes.status).toBe(404);
  });

  it("returns 404 for unknown routes", async () => {
    const res = await fetch(`${serverUrl}/api/unknown-endpoint`);
    expect(res.status).toBe(404);

    const data = (await res.json()) as any;
    expect(data.error).toContain("Not found");
  });
});

describe("Slice 5 — Studio event history & SSE stream", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;
  let seedStore: SqliteTriageStore;

  function publisherFor(runId: string, parentRunId?: string): EventPublisher {
    return new EventPublisher({
      runId,
      parentRunId,
      source: "gmail",
      agent: "gmail-assistant",
      tenantId: "personal",
    });
  }

  beforeAll(async () => {
    // Hermetic: dedicated temp dataDir so tests never touch the real data DB
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-ev-"));
    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
    });
    server = new StudioServer({ port: 3831, config: testConfig, dataDir, ssePollMs: 20 });
    const info = await server.start();
    serverUrl = info.url;

    seedStore = new SqliteTriageStore({ baseDir: dataDir });
    seedStore.init();
  });

  afterAll(async () => {
    await server.stop();
    seedStore.close();
  });

  it("serves persisted run summaries at GET /api/triage/runs/:runId", async () => {
    const parent = publisherFor("studio-run-hist-1");
    seedStore.appendEvents("personal", [parent.info("run.started", { query: "q" })]);
    seedStore.recordRun({
      runId: "studio-run-hist-1",
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 3,
      totalProcessed: 1,
      totalSkipped: 2,
      status: "completed",
      startedAt: "2026-11-13T10:00:00Z",
      finishedAt: "2026-11-13T10:00:05Z",
      durationMs: 5000,
      totalTokens: 900,
    });

    const res = await fetch(`${serverUrl}/api/triage/runs/studio-run-hist-1?tenant=personal`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.tenant).toBe("personal");
    expect(data.run).toMatchObject({
      runId: "studio-run-hist-1",
      status: "completed",
      totalTokens: 900,
    });

    const missing = await fetch(`${serverUrl}/api/triage/runs/nope?tenant=personal`);
    expect(missing.status).toBe(404);
  });

  it("serves persisted event history at GET /api/triage/runs/:runId/events", async () => {
    const parent = publisherFor("studio-run-hist-2");
    const child = publisherFor("studio-run-hist-2:batch-1", "studio-run-hist-2");
    seedStore.appendEvents("personal", [
      parent.info("run.started", { query: "label:INBOX" }),
      child.info("llm.call", { step: 1, model: "qwen3:8b" }),
      parent.info("run.finished", { ok: true }),
    ]);

    // Default: only events of the exact run
    const res = await fetch(
      `${serverUrl}/api/triage/runs/studio-run-hist-2/events?tenant=personal`,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.events.map((e: any) => e.type)).toEqual(["run.started", "run.finished"]);

    // includeDescendants pulls in child batch events
    const treeRes = await fetch(
      `${serverUrl}/api/triage/runs/studio-run-hist-2/events?tenant=personal&includeDescendants=1`,
    );
    const treeData = (await treeRes.json()) as any;
    expect(treeData.events.map((e: any) => e.type)).toEqual([
      "run.started",
      "llm.call",
      "run.finished",
    ]);
    expect(treeData.events[1].runId).toBe("studio-run-hist-2:batch-1");
    expect(treeData.events[1].parentRunId).toBe("studio-run-hist-2");

    // Tenant isolation
    const otherRes = await fetch(
      `${serverUrl}/api/triage/runs/studio-run-hist-2/events?tenant=work`,
    );
    const otherData = (await otherRes.json()) as any;
    expect(otherData.events).toEqual([]);
  });

  it("streams newly persisted events over the SSE endpoint", async () => {
    const controller = new AbortController();
    const received: string[] = [];
    try {
      const res = await fetch(`${serverUrl}/api/events/stream?tenant=personal`, {
        signal: controller.signal,
        headers: { Accept: "text/event-stream" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");

      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();

      // Concurrently: append events for two different runs while reading
      const appendPromise = (async () => {
        await new Promise((r) => setTimeout(r, 50));
        const matching = publisherFor("studio-run-sse-1");
        const other = publisherFor("studio-run-sse-2");
        seedStore.appendEvents("personal", [
          other.info("run.started", { query: "other" }),
          matching.info("run.started", { query: "matching" }),
          matching.info("batch.started", { batchNumber: 1 }),
        ]);
      })();

      // Read until we have seen a data event for the target run
      const deadline = Date.now() + 5000;
      let buffer = "";
      while (Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 1000)),
        ]);
        if (chunk === "timeout") continue;
        buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: true });
        if (buffer.includes("data: ")) {
          for (const line of buffer.split("\n")) {
            if (line.startsWith("data: ")) received.push(line.slice(6));
          }
          if (received.some((d) => d.includes("studio-run-sse-1"))) break;
        }
      }
      await appendPromise;
    } finally {
      controller.abort();
    }

    expect(received.length).toBeGreaterThan(0);
    const events = received.map((d) => JSON.parse(d) as any);
    // Stream starts at "now": seeded events from earlier tests are NOT replayed
    expect(events.every((e) => e.eventId.includes("studio-run-sse"))).toBe(true);
    // The target run's events arrived (the unrelated run's may interleave)
    const targetEvents = events.filter((e) => e.runId === "studio-run-sse-1");
    expect(targetEvents.map((e) => e.type)).toEqual(["run.started", "batch.started"]);
  });

  it("filters SSE streams to a single run when runId is provided", async () => {
    const controller = new AbortController();
    const received: any[] = [];
    try {
      const res = await fetch(
        `${serverUrl}/api/events/stream?tenant=personal&runId=studio-run-sse-3`,
        { signal: controller.signal },
      );
      expect(res.status).toBe(200);

      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();

      const appendPromise = (async () => {
        await new Promise((r) => setTimeout(r, 50));
        const p = publisherFor("studio-run-sse-3");
        seedStore.appendEvents("personal", [p.info("run.started", { query: "filtered" })]);
      })();

      const deadline = Date.now() + 5000;
      let buffer = "";
      while (Date.now() < deadline && received.length === 0) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 1000)),
        ]);
        if (chunk === "timeout") continue;
        buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: true });
        for (const line of buffer.split("\n")) {
          if (line.startsWith("data: ")) {
            buffer = "";
            received.push(JSON.parse(line.slice(6)));
          }
        }
      }
      await appendPromise;
    } finally {
      controller.abort();
    }

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      runId: "studio-run-sse-3",
      type: "run.started",
      tenantId: "personal",
    });
  });

  it("detects and reaps orphaned runs at the /api/triage/orphans endpoints", async () => {
    const staleStarted = new Date(Date.now() - 24 * 3_600_000).toISOString();
    seedStore.recordRun({
      runId: "studio-orphan-1",
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status: "running",
      startedAt: staleStarted,
    });
    seedStore.recordRun({
      runId: "studio-orphan-fresh",
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status: "running",
      startedAt: new Date().toISOString(),
    });

    // Detect (read-only)
    const listRes = await fetch(`${serverUrl}/api/triage/orphans?tenant=personal&olderThanHours=6`);
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as any;
    expect(listData.tenant).toBe("personal");
    expect(listData.runs.map((r: any) => r.runId)).toContain("studio-orphan-1");
    expect(listData.runs.map((r: any) => r.runId)).not.toContain("studio-orphan-fresh");

    // Reap (explicit action)
    const reapRes = await fetch(`${serverUrl}/api/triage/orphans/reap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", olderThanHours: 6 }),
    });
    expect(reapRes.status).toBe(200);
    const reapData = (await reapRes.json()) as any;
    expect(reapData.ok).toBe(true);
    const reaped = reapData.reaped as any[];
    expect(reaped.map((r) => r.runId)).toContain("studio-orphan-1");
    for (const run of reaped) {
      expect(run.status).toBe("failed");
      expect(run.errorKind).toBe("orphaned");
    }

    // Fresh run untouched; reaping is idempotent
    const after = await fetch(`${serverUrl}/api/triage/orphans?tenant=personal&olderThanHours=6`);
    const afterData = (await after.json()) as any;
    expect(afterData.runs).toEqual([]);
  });
});

describe("Studio request hardening", () => {
  let server: StudioServer;
  let port: number;
  let dataDir: string;

  /** Raw HTTP request so tests can set hop-by-hop headers (Host/Origin). */
  function rawRequest(opts: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    text: string;
  }> {
    return new Promise((resolvePromise, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method: opts.method ?? "GET",
          path: opts.path,
          headers: opts.headers,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => {
            text += c;
          });
          res.on("end", () =>
            resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text }),
          );
        },
      );
      req.on("error", reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-guard-"));
    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
    });
    server = new StudioServer({
      port: 3835,
      config: testConfig,
      dataDir,
      maxBodyBytes: 1024,
    });
    const info = await server.start();
    port = info.port;
  });

  afterAll(async () => {
    await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects cross-origin browser requests to mutating routes", async () => {
    const res = await rawRequest({
      method: "POST",
      path: "/api/triage/approve",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://evil.example",
      },
      body: JSON.stringify({ tenantId: "personal", messageId: "m-1" }),
    });
    expect(res.status).toBe(403);
    expect(res.text).toContain("Cross-origin");

    // Browser fetch metadata is honoured as an independent signal.
    const crossSite = await rawRequest({
      method: "POST",
      path: "/api/scheduler/stop",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.text).toContain("Cross-site");
  });

  it("rejects DNS-rebinding requests whose Host is not loopback", async () => {
    const res = await rawRequest({
      path: "/api/triage/stats?tenant=personal",
      headers: { Host: "attacker.example" },
    });
    expect(res.status).toBe(403);
    expect(res.text).toContain("local-only");
  });

  it("accepts same-origin requests and never grants wildcard CORS", async () => {
    const res = await rawRequest({
      path: "/api/triage/stats?tenant=personal",
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
  });

  it("caps request body size with 413 and rejects malformed JSON with 400", async () => {
    const oversized = await rawRequest({
      method: "POST",
      path: "/api/scheduler/start",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(4096),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.text).toContain("byte limit");

    const malformed = await rawRequest({
      method: "POST",
      path: "/api/scheduler/start",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.text).toContain("Malformed JSON");
  });

  it("answers preflight OPTIONS without echoing a permissive origin", async () => {
    const res = await rawRequest({
      method: "OPTIONS",
      path: "/api/status",
      headers: { Origin: `http://127.0.0.1:${port}`, "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("Studio access-token authentication", () => {
  const TOKEN = "studio-test-token-9f2c";
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-auth-"));
    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      STUDIO_AUTH_TOKEN: TOKEN,
    });
    // No explicit authToken: the config value (from STUDIO_AUTH_TOKEN) applies.
    server = new StudioServer({ port: 3837, config: testConfig, dataDir });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("rejects unauthenticated API calls with 401 and a Bearer challenge", async () => {
    const res = await fetch(`${serverUrl}/api/status`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    const data = (await res.json()) as any;
    expect(data.error).toContain("access token");

    // Mutating routes are gated before any handler logic runs.
    const stop = await fetch(`${serverUrl}/api/scheduler/stop`, { method: "POST" });
    expect(stop.status).toBe(401);
  });

  it("rejects a wrong token", async () => {
    const res = await fetch(`${serverUrl}/api/status`, {
      headers: { Authorization: "Bearer not-the-token" },
    });
    expect(res.status).toBe(401);
  });

  it("accepts the bearer token on read and mutating routes", async () => {
    const status = await fetch(`${serverUrl}/api/status`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(status.status).toBe(200);

    const stop = await fetch(`${serverUrl}/api/scheduler/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(stop.status).toBe(200);

    // Authentication is orthogonal to routing.
    const missing = await fetch(`${serverUrl}/api/unknown-endpoint`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(missing.status).toBe(404);
  });

  it("accepts the dashboard cookie credential", async () => {
    const res = await fetch(`${serverUrl}/api/status`, {
      headers: { Cookie: `studio_token=${encodeURIComponent(TOKEN)}` },
    });
    expect(res.status).toBe(200);

    const bogus = await fetch(`${serverUrl}/api/status`, {
      headers: { Cookie: "studio_token=wrong" },
    });
    expect(bogus.status).toBe(401);
  });

  it("keeps the dashboard shell and OAuth callback reachable without a token", async () => {
    const shell = await fetch(`${serverUrl}/`);
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).toContain("studio_token");

    // Browser navigation from Google cannot carry a bearer header; the state
    // check still rejects the request, so it is not a bypass.
    const callback = await fetch(`${serverUrl}/auth/google/callback?code=x&state=bogus`);
    expect(callback.status).toBe(400);
  });
});

describe("Multi-Account Gmail Support in StudioServer", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;
  let seenAuthHeaders: string[] = [];

  const origClientId = process.env.GMAIL_CLIENT_ID;
  const origClientSecret = process.env.GMAIL_CLIENT_SECRET;

  beforeAll(async () => {
    const { vi } = await import("vitest");
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-accounts-"));
    process.env.GMAIL_CLIENT_ID = "mock-client-id";
    process.env.GMAIL_CLIENT_SECRET = "mock-client-secret";

    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      GMAIL_ACCESS_TOKEN: "tok-personal",
      GMAIL_REFRESH_TOKEN: "ref-personal",
    });

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);

      if (url.includes("/api/v1/health/")) {
        return new Response(JSON.stringify({ status: "healthy" }), { status: 200 });
      }

      if (url === "https://oauth2.googleapis.com/token") {
        const body = String(init?.body ?? "");
        if (body.includes("code=work-auth-code")) {
          return new Response(
            JSON.stringify({ access_token: "tok-work", refresh_token: "ref-work" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ access_token: "tok-refreshed" }), { status: 200 });
      }

      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        const email = auth.includes("tok-work") ? "work.user@gmail.com" : "personal.user@gmail.com";
        return new Response(JSON.stringify({ emailAddress: email }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("gmail.googleapis.com/gmail/v1/users/me/messages")) {
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        seenAuthHeaders.push(auth);
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    server = new StudioServer({
      port: 3833,
      config: testConfig,
      dataDir,
      fetchImpl: mockFetch,
    });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    if (origClientId === undefined) delete process.env.GMAIL_CLIENT_ID;
    else process.env.GMAIL_CLIENT_ID = origClientId;
    if (origClientSecret === undefined) delete process.env.GMAIL_CLIENT_SECRET;
    else process.env.GMAIL_CLIENT_SECRET = origClientSecret;
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("discovers active email address, connects a 2nd account via OAuth, switches accounts, and strips secret tokens", async () => {
    // 1. Initial status resolves personal account's email address
    const statusRes = await fetch(`${serverUrl}/api/status`);
    expect(statusRes.status).toBe(200);
    const statusData = (await statusRes.json()) as any;
    expect(statusData.gmailConfigured).toBe(true);
    expect(statusData.oauthClientConfigured).toBe(true);
    expect(statusData.activeAccountId).toBe("personal");
    expect(statusData.activeEmailAddress).toBe("personal.user@gmail.com");

    // 2. GET /api/accounts never exposes refreshToken or accessToken
    const accRes = await fetch(`${serverUrl}/api/accounts`);
    const accJsonText = await accRes.text();
    expect(accJsonText).not.toContain("tok-personal");
    expect(accJsonText).not.toContain("ref-personal");
    const accData = JSON.parse(accJsonText) as any;
    expect(accData.accounts).toHaveLength(1);
    expect(accData.accounts[0].emailAddress).toBe("personal.user@gmail.com");

    // 3. Connect a 2nd account using the same OAuth client
    const connectRes = await fetch(`${serverUrl}/api/accounts/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work", label: "Work Gmail" }),
    });
    expect(connectRes.status).toBe(200);
    const connectData = (await connectRes.json()) as any;
    expect(connectData.ok).toBe(true);
    const authUrl = new URL(connectData.authUrl);
    expect(authUrl.searchParams.get("prompt")).toContain("select_account");
    expect(authUrl.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.modify");
    const state = authUrl.searchParams.get("state")!;

    // 4. Simulate Google OAuth callback redirecting back to Studio
    const cbRes = await fetch(
      `${serverUrl}/auth/google/callback?code=work-auth-code&state=${encodeURIComponent(state)}`,
    );
    expect(cbRes.status).toBe(200);
    const cbHtml = await cbRes.text();
    expect(cbHtml).toContain("work.user@gmail.com");

    // 5. Verify both accounts exist and "work" is now active
    const listAfter = (await (await fetch(`${serverUrl}/api/accounts`)).json()) as any;
    expect(listAfter.activeAccountId).toBe("work");
    expect(listAfter.accounts.map((a: any) => a.emailAddress)).toContain("work.user@gmail.com");

    // 6. Triggering cleanup on "work" vs "personal" routes the right account token!
    seenAuthHeaders = [];
    const runWork = await fetch(`${serverUrl}/api/cleanup/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work", maxTotalMessages: 1 }),
    });
    expect(runWork.status).toBe(200);
    expect(seenAuthHeaders.some((h) => h.includes("tok-work"))).toBe(true);

    // Switch back to personal and run cleanup
    const selectRes = await fetch(`${serverUrl}/api/accounts/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "personal" }),
    });
    expect(selectRes.status).toBe(200);
    const selectData = (await selectRes.json()) as any;
    expect(selectData.activeAccountId).toBe("personal");

    seenAuthHeaders = [];
    const runPersonal = await fetch(`${serverUrl}/api/cleanup/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "personal", maxTotalMessages: 1 }),
    });
    expect(runPersonal.status).toBe(200);
    expect(seenAuthHeaders.some((h) => h.includes("tok-personal"))).toBe(true);

    // 7. Disconnect "work" account
    const rmRes = await fetch(`${serverUrl}/api/accounts/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work" }),
    });
    expect(rmRes.status).toBe(200);
    const rmData = (await rmRes.json()) as any;
    expect(rmData.removed).toBe(true);
  });
});

describe("Gmail disconnect revokes tokens, purges tenant data, and audits (P0.3)", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;
  const revokeBodies: string[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-disconnect-"));

    const accountStore = new GmailAccountStore({ baseDir: dataDir });
    accountStore.upsertAccount(
      {
        id: "work",
        label: "Work",
        emailAddress: "work@example.com",
        refreshToken: "ref-work-secret",
        accessToken: "tok-work-secret",
      },
      true,
    );
    accountStore.upsertAccount(
      {
        id: "backup",
        label: "Backup",
        emailAddress: "backup@example.com",
        refreshToken: "ref-backup-secret",
        accessToken: "tok-backup-secret",
      },
      false,
    );

    const seedStore = new SqliteTriageStore({ baseDir: dataDir });
    seedStore.init();
    const now = new Date().toISOString();
    for (const tenantId of ["work", "backup"]) {
      seedStore.recordBatch([
        {
          tenantId,
          messageId: `msg-${tenantId}`,
          threadId: `th-${tenantId}`,
          category: "work",
          importance: "normal",
          urgency: "none",
          actionRequired: false,
          confidence: 0.9,
          labelsApplied: [],
          retainedInInbox: true,
          status: "dry_run",
          processedAt: now,
        },
      ]);
      seedStore.saveCheckpoint({
        tenantId,
        query: "label:INBOX",
        totalProcessed: 1,
        updatedAt: now,
      });
      seedStore.recordRun({
        runId: `run-${tenantId}`,
        tenantId,
        command: "cleanupInbox",
        dryRun: true,
        allowArchiving: false,
        totalScanned: 1,
        totalProcessed: 1,
        totalSkipped: 0,
        status: "completed",
        startedAt: now,
      });
      seedStore.appendEvents?.(tenantId, [
        {
          eventId: `run-${tenantId}:0`,
          runId: `run-${tenantId}`,
          seq: 0,
          ts: now,
          level: "info",
          source: "gmail",
          type: "run.started",
          tenantId,
          data: {},
        },
      ]);
    }
    seedStore.close();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/revoke") {
        const body = String(init?.body ?? "");
        revokeBodies.push(body);
        if (body.includes("ref-backup-secret")) {
          return new Response("revocation unavailable", { status: 503 });
        }
        return new Response("", { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const config = loadConfig({ GATEWAY_URL: "http://localhost:8000" });
    server = new StudioServer({ port: 0, config, dataDir, fetchImpl: mockFetch });
    serverUrl = (await server.start()).url;
  });

  afterAll(async () => {
    await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("revokes, deletes credentials, purges SQLite/checkpoints/events, and writes a redacted audit entry", async () => {
    const before = await fetch(`${serverUrl}/api/triage/records?tenant=work`);
    expect(before.status).toBe(200);
    expect(((await before.json()) as any).records).toHaveLength(1);

    const dbPaths = [
      resolve(dataDir, "work", "triage.db"),
      resolve(dataDir, "tenants", "work", "triage.db"),
    ];
    expect(dbPaths.some((p) => existsSync(p))).toBe(true);

    const res = await fetch(`${serverUrl}/api/accounts/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.removed).toBe(true);
    expect(data.revoked).toBe(true);
    expect(data.purged).toBe(true);

    expect(revokeBodies).toEqual(["token=ref-work-secret"]);
    expect(dbPaths.every((p) => !existsSync(p))).toBe(true);

    const accountsRaw = readFileSync(join(dataDir, "gmail-accounts.json"), "utf8");
    expect(accountsRaw).not.toContain("ref-work-secret");
    expect(accountsRaw).not.toContain("tok-work-secret");
    expect(accountsRaw).not.toContain('"work"');

    const auditRaw = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    expect(auditRaw).not.toContain("ref-work-secret");
    const entries = auditRaw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as any);
    const entry = entries.find((e) => e.action === "gmail_account.disconnect");
    expect(entry).toBeDefined();
    expect(entry.actor).toBe("local-admin");
    expect(entry.accountId).toBe("work");
    expect(entry.revoked).toBe(true);
    expect(entry.purged).toBe(true);
    expect(entry.result).toBe("ok");
  });

  it("still deletes and purges when remote revocation fails, recording the redacted failure", async () => {
    const dbPath = resolve(dataDir, "backup", "triage.db");
    expect(existsSync(dbPath)).toBe(true);

    const res = await fetch(`${serverUrl}/api/accounts/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "backup" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.removed).toBe(true);
    expect(data.revoked).toBe(false);
    expect(data.revokeError).toMatch(/revocation unavailable/i);
    expect(data.purged).toBe(true);
    expect(existsSync(dbPath)).toBe(false);

    const auditRaw = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
    expect(auditRaw).not.toContain("ref-backup-secret");
    const entry = auditRaw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as any)
      .filter((e) => e.action === "gmail_account.disconnect")
      .find((e) => e.accountId === "backup");
    expect(entry).toBeDefined();
    expect(entry.revoked).toBe(false);
    expect(entry.purged).toBe(true);
  });
});

describe("Studio approval executes through the ToolExecutor", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;
  let seedStore: SqliteTriageStore;
  let modifyCalls: {
    messageId: string;
    body: { addLabelIds?: string[]; removeLabelIds?: string[] };
  }[] = [];
  const createdLabels: { id: string; name: string; type: string }[] = [];
  let failModify = false;

  beforeAll(async () => {
    const { vi } = await import("vitest");
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-approve-"));

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/gmail/v1/users/me/labels") && method === "GET") {
        return new Response(
          JSON.stringify({
            labels: [
              { id: "Label_ai_important", name: "AI/Important", type: "user" },
              { id: "Label_bills", name: "Bills", type: "user" },
              ...createdLabels,
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/gmail/v1/users/me/labels") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const created = {
          id:
            "Label_" +
            String(body.name)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "_"),
          name: String(body.name),
          type: "user",
        };
        createdLabels.push(created);
        return new Response(JSON.stringify(created), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("/gmail/v1/users/me/messages/") && url.endsWith("/modify")) {
        const messageId = decodeURIComponent(url.split("/messages/")[1]!.replace("/modify", ""));
        if (failModify) {
          return new Response(JSON.stringify({ error: { message: "Backend Error" } }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        modifyCalls.push({ messageId, body });
        return new Response(JSON.stringify({ id: messageId, labelIds: body.addLabelIds ?? [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      GMAIL_ACCESS_TOKEN: "tok-approve",
      GMAIL_REFRESH_TOKEN: "ref-approve",
    });

    seedStore = new SqliteTriageStore({ baseDir: dataDir });
    seedStore.init();
    seedStore.recordBatch([
      {
        tenantId: "personal",
        messageId: "approve-ok",
        threadId: "t-1",
        category: "action_required",
        importance: "high",
        urgency: "today",
        actionRequired: true,
        confidence: 0.9,
        labelsApplied: ["AI/Important"],
        labelsRemoved: ["INBOX"],
        retainedInInbox: false,
        status: "dry_run",
        processedAt: new Date().toISOString(),
      },
      {
        tenantId: "personal",
        messageId: "approve-fail",
        threadId: "t-2",
        category: "action_required",
        importance: "high",
        urgency: "today",
        actionRequired: true,
        confidence: 0.8,
        labelsApplied: ["Bills"],
        retainedInInbox: true,
        status: "dry_run",
        processedAt: new Date().toISOString(),
      },
      {
        tenantId: "personal",
        messageId: "approve-no-archive",
        threadId: "t-3",
        category: "newsletters",
        importance: "low",
        urgency: "none",
        actionRequired: false,
        confidence: 0.9,
        labelsApplied: ["AI/Important"],
        labelsRemoved: [],
        retainedInInbox: false,
        status: "dry_run",
        processedAt: new Date().toISOString(),
      },
      {
        tenantId: "personal",
        messageId: "approve-unread",
        threadId: "t-4",
        category: "receipts",
        importance: "normal",
        urgency: "none",
        actionRequired: false,
        confidence: 0.9,
        labelsApplied: [],
        labelsRemoved: ["UNREAD"],
        retainedInInbox: true,
        status: "dry_run",
        processedAt: new Date().toISOString(),
      },
      {
        tenantId: "personal",
        messageId: "approve-create-label",
        threadId: "t-5",
        category: "work",
        importance: "normal",
        urgency: "none",
        actionRequired: false,
        confidence: 0.9,
        labelsApplied: ["AI/New Topic"],
        labelsRemoved: [],
        retainedInInbox: true,
        status: "dry_run",
        processedAt: new Date().toISOString(),
      },
    ]);

    server = new StudioServer({
      port: 3839,
      config: testConfig,
      dataDir,
      fetchImpl: mockFetch,
    });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    seedStore.close();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("applies the approved labels and records the action as applied", async () => {
    const res = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "approve-ok" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.labelsApplied).toEqual(["AI/Important"]);
    expect(data.labelsRemoved).toEqual(["INBOX"]);

    // The mutation ran through the `apply_label` tool handler.
    expect(modifyCalls).toHaveLength(1);
    expect(modifyCalls[0]!.messageId).toBe("approve-ok");
    expect(modifyCalls[0]!.body.addLabelIds).toEqual(["Label_ai_important"]);
    expect(modifyCalls[0]!.body.removeLabelIds).toEqual(["INBOX"]);

    expect((await seedStore.getRecord("personal", "approve-ok"))?.status).toBe("applied");
  });

  it("does not archive when the recorded action has no INBOX removal (archive opt-in)", async () => {
    modifyCalls = [];

    const res = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "approve-no-archive" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.labelsRemoved).toEqual([]);

    expect(modifyCalls).toHaveLength(1);
    expect(modifyCalls[0]!.body.addLabelIds).toEqual(["Label_ai_important"]);
    expect(modifyCalls[0]!.body.removeLabelIds).toEqual([]);
    expect((await seedStore.getRecord("personal", "approve-no-archive"))?.status).toBe("applied");
  });

  it("applies a recorded UNREAD removal", async () => {
    modifyCalls = [];

    const res = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "approve-unread" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.labelsRemoved).toEqual(["UNREAD"]);

    expect(modifyCalls).toHaveLength(1);
    expect(modifyCalls[0]!.body.addLabelIds).toEqual([]);
    expect(modifyCalls[0]!.body.removeLabelIds).toEqual(["UNREAD"]);
  });

  it("creates a missing label through the gated executor before applying it", async () => {
    modifyCalls = [];

    const res = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "approve-create-label" }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(createdLabels.some((l) => l.name === "AI/New Topic")).toBe(true);

    expect(modifyCalls).toHaveLength(1);
    expect(modifyCalls[0]!.body.addLabelIds).toEqual(["Label_ai_new_topic"]);
    expect(modifyCalls[0]!.body.removeLabelIds).toEqual([]);
    expect((await seedStore.getRecord("personal", "approve-create-label"))?.status).toBe("applied");
  });

  it("surfaces tool errors and leaves the record pending when Gmail fails", async () => {
    modifyCalls = [];
    failModify = true;

    const res = await fetch(`${serverUrl}/api/triage/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId: "personal", messageId: "approve-fail" }),
    });
    expect(res.status).toBe(500);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(false);
    expect(data.code).toBe("tool_error");
    expect(String(data.error)).toContain("Backend Error");
    expect((await seedStore.getRecord("personal", "approve-fail"))?.status).toBe("dry_run");

    failModify = false;
  });
});

describe("Studio per-tenant run guard", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;
  /** When set, the Gmail message list call blocks until released. */
  let holdMessages = false;
  let onMessagesStarted: (() => void) | null = null;
  let releaseMessages: (() => void) | null = null;

  const runBody = JSON.stringify({ tenantId: "personal", maxTotalMessages: 1 });

  beforeAll(async () => {
    const { vi } = await import("vitest");
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-guard-"));

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });

      if (url.includes("/api/v1/health/")) return json({ status: "healthy" });
      if (url.endsWith("/gmail/v1/users/me/profile")) {
        return json({ emailAddress: "guard.user@gmail.com" });
      }
      if (url.includes("/gmail/v1/users/me/messages")) {
        if (holdMessages) {
          onMessagesStarted?.();
          await new Promise<void>((resolve) => {
            releaseMessages = resolve;
          });
        }
        return json({ messages: [] });
      }
      return json({ ok: true });
    }) as unknown as typeof fetch;

    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      GMAIL_ACCESS_TOKEN: "tok-guard",
      GMAIL_REFRESH_TOKEN: "ref-guard",
    });

    server = new StudioServer({ port: 3841, config: testConfig, dataDir, fetchImpl: mockFetch });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("refuses a second cleanup run for the same tenant while one is in flight", async () => {
    holdMessages = true;
    const started = new Promise<void>((resolve) => {
      onMessagesStarted = resolve;
    });

    const first = fetch(`${serverUrl}/api/cleanup/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: runBody,
    });
    await started;

    const second = await fetch(`${serverUrl}/api/cleanup/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: runBody,
    });
    expect(second.status).toBe(409);
    const payload = (await second.json()) as any;
    expect(payload.ok).toBe(false);
    expect(String(payload.error)).toContain("already in progress");

    holdMessages = false;
    releaseMessages?.();
    onMessagesStarted = null;
    releaseMessages = null;

    expect((await first).status).toBe(200);

    // The guard is released once the run settles.
    const third = await fetch(`${serverUrl}/api/cleanup/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: runBody,
    });
    expect(third.status).toBe(200);
  }, 10_000);

  it("skips a scheduler tick while a run is executing and records the skip", async () => {
    server.startScheduler({ intervalMinutes: 60, tenantId: "personal" });
    const internals = server as unknown as { executeScheduledRun(): Promise<void> };

    holdMessages = true;
    const started = new Promise<void>((resolve) => {
      onMessagesStarted = resolve;
    });
    const firstRun = internals.executeScheduledRun();
    await started;

    const before = server.getSchedulerStatus().skippedRuns;
    await internals.executeScheduledRun();
    const status = server.getSchedulerStatus();
    expect(status.skippedRuns).toBe(before + 1);
    expect(status.lastSkippedAt).toBeTypeOf("string");

    // The skipped tick did not touch Gmail: the same tenancy is still busy, so a
    // manual run is refused rather than racing the scheduled one.
    const manual = await fetch(`${serverUrl}/api/cleanup/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: runBody,
    });
    expect(manual.status).toBe(409);

    holdMessages = false;
    releaseMessages?.();
    onMessagesStarted = null;
    releaseMessages = null;
    await firstRun;
    server.stopScheduler();
  }, 10_000);
});

describe("Studio cron scheduler", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-cron-"));
    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
    });
    server = new StudioServer({ port: 3845, config: testConfig, dataDir });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  const startScheduler = (body: unknown) =>
    fetch(`${serverUrl}/api/scheduler/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("starts on a cron expression and computes the next occurrence", async () => {
    const res = await startScheduler({ schedule: "*/5 * * * *", tenantId: "personal" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.status.schedule).toBe("*/5 * * * *");
    expect(data.status.running).toBe(true);

    const next = new Date(data.status.nextRunAt);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(next.getSeconds()).toBe(0);
    expect(next.getMinutes() % 5).toBe(0);

    server.stopScheduler();
    expect(server.getSchedulerStatus().nextRunAt).toBeUndefined();
  });

  it("rejects a malformed cron expression without disturbing the running scheduler", async () => {
    server.startScheduler({ intervalMinutes: 30, tenantId: "personal" });

    const res = await startScheduler({ schedule: "not a cron" });
    expect(res.status).toBe(400);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(false);
    expect(String(data.error)).toContain("Invalid cron expression");

    // The rejected request left the interval scheduler untouched.
    const status = server.getSchedulerStatus();
    expect(status.running).toBe(true);
    expect(status.schedule).toBeUndefined();
    expect(status.intervalMinutes).toBe(30);

    server.stopScheduler();
  });
});

describe("Studio cron preview", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-cron-preview-"));
    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
    });
    server = new StudioServer({ port: 3847, config: testConfig, dataDir });
    const info = await server.start();
    serverUrl = info.url;
  });

  afterAll(async () => {
    await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  const preview = (query: string) => fetch(`${serverUrl}/api/scheduler/preview?${query}`);

  it("returns upcoming occurrences for a valid expression", async () => {
    const res = await preview(`schedule=${encodeURIComponent("*/5 * * * *")}&count=3`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.ok).toBe(true);
    expect(data.schedule).toBe("*/5 * * * *");
    expect(data.count).toBe(3);
    expect(data.occurrences).toHaveLength(3);

    const times = (data.occurrences as string[]).map((iso) => new Date(iso).getTime());
    expect(times[0]).toBeGreaterThan(Date.now());
    for (const time of times) expect(new Date(time).getMinutes() % 5).toBe(0);
    expect(times[1]).toBeGreaterThan(times[0]!);
    expect(times[2]).toBeGreaterThan(times[1]!);

    // Previewing must not start the scheduler.
    expect(server.getSchedulerStatus().running).toBe(false);
  });

  it("rejects a missing or malformed expression with 400", async () => {
    const missing = await preview("count=3");
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error).toContain("schedule");

    const malformed = await preview(`schedule=${encodeURIComponent("not a cron")}`);
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as any).error).toContain("Invalid cron expression");
  });

  it("validates the requested count", async () => {
    for (const count of ["0", "-2", "1.5", "51", "many"]) {
      const res = await preview(`schedule=${encodeURIComponent("* * * * *")}&count=${count}`);
      expect(res.status, count).toBe(400);
      expect(((await res.json()) as any).error).toContain("count");
    }
  });
});

describe("Studio shutdown drains in-flight runs", () => {
  let server: StudioServer;
  let dataDir: string;
  let stopped = false;
  /** When set, the Gmail message list call blocks until released. */
  let onMessagesStarted: (() => void) | null = null;
  let releaseMessages: (() => void) | null = null;

  beforeAll(async () => {
    const { vi } = await import("vitest");
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-drain-"));

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });

      if (url.includes("/api/v1/health/")) return json({ status: "healthy" });
      if (url.endsWith("/gmail/v1/users/me/profile")) {
        return json({ emailAddress: "drain.user@gmail.com" });
      }
      if (url.includes("/gmail/v1/users/me/messages")) {
        onMessagesStarted?.();
        await new Promise<void>((resolve) => {
          releaseMessages = resolve;
        });
        return json({ messages: [] });
      }
      return json({ ok: true });
    }) as unknown as typeof fetch;

    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      GMAIL_ACCESS_TOKEN: "tok-drain",
      GMAIL_REFRESH_TOKEN: "ref-drain",
    });

    server = new StudioServer({ port: 3843, config: testConfig, dataDir, fetchImpl: mockFetch });
    await server.start();
  });

  afterAll(async () => {
    if (!stopped) await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("waits for an in-flight scheduled run before closing the store", async () => {
    server.startScheduler({ intervalMinutes: 60, tenantId: "personal" });
    const internals = server as unknown as { executeScheduledRun(): Promise<void> };

    const started = new Promise<void>((resolve) => {
      onMessagesStarted = resolve;
    });
    const run = internals.executeScheduledRun();
    await started;

    let shutdownFinished = false;
    const shutdown = server.stop().then(() => {
      shutdownFinished = true;
    });
    stopped = true;

    // The run is parked inside Gmail, so shutdown must still be waiting on it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shutdownFinished).toBe(false);

    onMessagesStarted = null;
    releaseMessages?.();
    releaseMessages = null;

    await run;
    await shutdown;

    // The run completed against a live store rather than failing on a closed one.
    expect(shutdownFinished).toBe(true);
    expect(server.getSchedulerStatus().lastError).toBeUndefined();
    expect(server.getSchedulerStatus().lastReport).toBeDefined();
  }, 10_000);
});

describe("Studio shutdown gives up on a run that outlives the drain timeout", () => {
  let server: StudioServer;
  let dataDir: string;
  let stopped = false;
  let onMessagesStarted: (() => void) | null = null;
  let releaseMessages: (() => void) | null = null;

  beforeAll(async () => {
    const { vi } = await import("vitest");
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-drain-timeout-"));

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });

      if (url.includes("/api/v1/health/")) return json({ status: "healthy" });
      if (url.endsWith("/gmail/v1/users/me/profile")) {
        return json({ emailAddress: "timeout.user@gmail.com" });
      }
      if (url.includes("/gmail/v1/users/me/messages")) {
        onMessagesStarted?.();
        await new Promise<void>((resolve) => {
          releaseMessages = resolve;
        });
        return json({ messages: [] });
      }
      return json({ ok: true });
    }) as unknown as typeof fetch;

    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      GMAIL_ACCESS_TOKEN: "tok-drain-timeout",
      GMAIL_REFRESH_TOKEN: "ref-drain-timeout",
    });

    server = new StudioServer({ port: 3849, config: testConfig, dataDir, fetchImpl: mockFetch });
    await server.start();
  });

  afterAll(async () => {
    releaseMessages?.();
    if (!stopped) await server.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns after timeoutMs and the abandoned run fails against the closed store", async () => {
    server.startScheduler({ intervalMinutes: 60, tenantId: "personal" });
    const internals = server as unknown as { executeScheduledRun(): Promise<void> };

    const started = new Promise<void>((resolve) => {
      onMessagesStarted = resolve;
    });
    const run = internals.executeScheduledRun();
    await started;

    const startedAt = Date.now();
    await server.stop(50);
    stopped = true;
    const elapsed = Date.now() - startedAt;

    // Shutdown was bounded rather than waiting on a run that never yields.
    expect(elapsed).toBeLessThan(2_000);
    expect(server.getSchedulerStatus().lastError).toBeUndefined();

    // Releasing the parked call resumes a run whose store has just been closed.
    onMessagesStarted = null;
    releaseMessages?.();
    releaseMessages = null;
    await run;

    // `executeScheduledRun` never rejects; the failure lands on scheduler status.
    expect(server.getSchedulerStatus().lastError).toContain("closed");
    expect(server.getSchedulerStatus().lastReport).toBeUndefined();
  }, 10_000);
});

describe("Studio session tenant binding & authorization (P0.2)", () => {
  let server: StudioServer;
  let serverUrl: string;
  let dataDir: string;
  let seedStore: SqliteTriageStore;
  const modifyCalls: { messageId: string; body: Record<string, unknown> }[] = [];

  const authenticator = (req: IncomingMessage) => {
    const user = req.headers["x-test-user"];
    if (user === "alice") return { userId: "user-alice", tenantIds: ["tenant-a"] };
    if (user === "bob") return { userId: "user-bob", tenantIds: ["tenant-b"] };
    if (user === "admin") return { userId: "local-admin", tenantIds: "*" as const, isAdmin: true };
    if (user === "wild") return { userId: "misconfigured", tenantIds: "*" as const };
    return undefined;
  };

  async function api(
    path: string,
    init: RequestInit = {},
    user?: string,
  ): Promise<{ status: number; data: any }> {
    const headers: Record<string, string> = {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(user ? { "x-test-user": user } : {}),
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    };
    const res = await fetch(`${serverUrl}${path}`, { ...init, headers });
    const text = await res.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-auth-"));

    const accountStore = new GmailAccountStore({ baseDir: dataDir });
    accountStore.upsertAccount({ id: "tenant-a", label: "Tenant A", accessToken: "tok-a" }, true);
    accountStore.upsertAccount({ id: "tenant-b", label: "Tenant B", accessToken: "tok-b" }, false);

    seedStore = new SqliteTriageStore({ baseDir: dataDir });
    seedStore.init();
    const now = new Date().toISOString();
    const baseRecord = {
      threadId: "t",
      category: "work",
      importance: "normal",
      urgency: "none",
      actionRequired: false,
      confidence: 0.9,
      labelsApplied: ["AI/Important"],
      labelsRemoved: ["INBOX"],
      retainedInInbox: false,
      status: "dry_run" as const,
      processedAt: now,
    };
    seedStore.recordBatch([
      { ...baseRecord, tenantId: "tenant-a", messageId: "msg-a1" },
      { ...baseRecord, tenantId: "tenant-b", messageId: "msg-b1" },
      { ...baseRecord, tenantId: "tenant-b", messageId: "msg-b2" },
    ]);
    seedStore.recordRun({
      runId: "run-a",
      tenantId: "tenant-a",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 1,
      totalProcessed: 1,
      totalSkipped: 0,
      status: "completed",
      startedAt: now,
    });
    seedStore.recordRun({
      runId: "run-b-orphan",
      tenantId: "tenant-b",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 0,
      totalProcessed: 0,
      totalSkipped: 0,
      status: "running",
      startedAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
    });

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/gmail/v1/users/me/labels") && method === "GET") {
        return new Response(
          JSON.stringify({
            labels: [{ id: "Label_ai_important", name: "AI/Important", type: "user" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/gmail/v1/users/me/messages/") && url.endsWith("/modify")) {
        const messageId = decodeURIComponent(url.split("/messages/")[1]!.replace("/modify", ""));
        const body = JSON.parse(String(init?.body ?? "{}"));
        modifyCalls.push({ messageId, body });
        return new Response(JSON.stringify({ id: messageId, labelIds: body.addLabelIds ?? [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const testConfig = loadConfig({
      GATEWAY_URL: "http://localhost:8000",
      GMAIL_ACCESS_TOKEN: "tok-a",
    });

    server = new StudioServer({
      port: 0,
      config: testConfig,
      dataDir,
      fetchImpl: mockFetch,
      authenticator,
    });
    serverUrl = (await server.start()).url;
  });

  afterAll(async () => {
    await server.stop();
    seedStore.close();
    const { rmSync } = await import("node:fs");
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("requires an authenticated principal and rejects wildcard non-admin sessions", async () => {
    const shell = await fetch(`${serverUrl}/`);
    expect(shell.status).toBe(200);

    const anon = await api("/api/triage/records");
    expect(anon.status).toBe(401);

    const invalid = await api("/api/triage/records", {}, "unknown-user");
    expect(invalid.status).toBe(401);

    const wild = await api("/api/triage/records", {}, "wild");
    expect(wild.status).toBe(403);
    expect(wild.data.error).toMatch(/wildcard/i);
  });

  it("derives the default tenant from the session and filters account listings", async () => {
    const alice = await api("/api/triage/records", {}, "alice");
    expect(alice.status).toBe(200);
    expect(alice.data.tenant).toBe("tenant-a");
    expect(alice.data.records.map((r: any) => r.messageId)).toEqual(["msg-a1"]);

    const bob = await api("/api/triage/records", {}, "bob");
    expect(bob.status).toBe(200);
    expect(bob.data.tenant).toBe("tenant-b");
    expect(bob.data.records.map((r: any) => r.messageId).sort()).toEqual(["msg-b1", "msg-b2"]);

    const aliceAccounts = await api("/api/accounts", {}, "alice");
    expect(aliceAccounts.status).toBe(200);
    expect(aliceAccounts.data.accounts.map((a: any) => a.id)).toEqual(["tenant-a"]);

    const bobAccounts = await api("/api/accounts", {}, "bob");
    expect(bobAccounts.status).toBe(200);
    expect(bobAccounts.data.accounts.map((a: any) => a.id)).toEqual(["tenant-b"]);

    const status = await api("/api/status", {}, "alice");
    expect(status.status).toBe(200);
    expect(status.data.activeAccountId).toBe("tenant-a");
    expect(status.data.accountCount).toBe(1);
    expect(status.data.dataDir).toBe("");
  });

  it("denies cross-tenant reads across every tenant-scoped endpoint", async () => {
    expect((await api("/api/triage/records?tenant=tenant-b", {}, "alice")).status).toBe(403);
    expect((await api("/api/triage/stats?tenant=tenant-b", {}, "alice")).status).toBe(403);
    expect((await api("/api/triage/runs?tenant=tenant-b", {}, "alice")).status).toBe(403);
    expect((await api("/api/triage/runs/run-b-orphan?tenant=tenant-b", {}, "alice")).status).toBe(
      403,
    );
    expect(
      (await api("/api/triage/runs/run-b-orphan/events?tenant=tenant-b", {}, "alice")).status,
    ).toBe(403);
    expect((await api("/api/triage/orphans?tenant=tenant-b", {}, "alice")).status).toBe(403);
    expect((await api("/api/events/stream?tenant=tenant-b", {}, "alice")).status).toBe(403);

    // Owner can read their own tenant.
    const bobOrphans = await api("/api/triage/orphans?tenant=tenant-b", {}, "bob");
    expect(bobOrphans.status).toBe(200);
    expect(bobOrphans.data.runs.map((r: any) => r.runId)).toEqual(["run-b-orphan"]);
    const bobRuns = await api("/api/triage/runs?tenant=tenant-b", {}, "bob");
    expect(bobRuns.status).toBe(200);
    expect(bobRuns.data.runs.map((r: any) => r.runId)).toContain("run-b-orphan");
  });

  it("denies cross-tenant mutations, approvals, rollbacks, account actions and reaps", async () => {
    const before = modifyCalls.length;

    expect(
      (
        await api(
          "/api/triage/approve",
          {
            method: "POST",
            body: JSON.stringify({ tenantId: "tenant-b", messageId: "msg-b1" }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);
    expect(modifyCalls.length).toBe(before);
    expect((await seedStore.getRecord("tenant-b", "msg-b1"))?.status).toBe("dry_run");

    expect(
      (
        await api(
          "/api/rollback",
          {
            method: "POST",
            body: JSON.stringify({ tenantId: "tenant-b", messageId: "msg-b1" }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await api(
          "/api/cleanup/run",
          {
            method: "POST",
            body: JSON.stringify({ tenantId: "tenant-b", dryRun: true }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await api(
          "/api/triage/orphans/reap",
          {
            method: "POST",
            body: JSON.stringify({ tenantId: "tenant-b" }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await api(
          "/api/accounts/select",
          {
            method: "POST",
            body: JSON.stringify({ accountId: "tenant-b" }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await api(
          "/api/accounts/connect",
          {
            method: "POST",
            body: JSON.stringify({ accountId: "tenant-b" }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await api(
          "/api/accounts/remove",
          {
            method: "POST",
            body: JSON.stringify({ accountId: "tenant-b" }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);

    expect((await api("/api/accounts/tenant-b", { method: "DELETE" }, "alice")).status).toBe(403);

    // Global trace and scheduler endpoints are local-admin only.
    expect((await api("/api/runs", {}, "alice")).status).toBe(403);
    expect((await api("/api/scheduler", {}, "alice")).status).toBe(403);
    expect(
      (
        await api(
          "/api/scheduler/start",
          {
            method: "POST",
            body: JSON.stringify({ tenantId: "tenant-a", intervalMinutes: 5 }),
          },
          "alice",
        )
      ).status,
    ).toBe(403);
    expect((await api("/api/scheduler", {}, "admin")).status).toBe(200);
    expect((await api("/api/runs", {}, "admin")).status).toBe(200);
  });

  it("allows the owner to approve their own tenant's record", async () => {
    const res = await api(
      "/api/triage/approve",
      {
        method: "POST",
        body: JSON.stringify({ tenantId: "tenant-b", messageId: "msg-b2" }),
      },
      "bob",
    );
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(modifyCalls).toHaveLength(1);
    expect(modifyCalls[0]!.messageId).toBe("msg-b2");
    expect(modifyCalls[0]!.body).toEqual({
      addLabelIds: ["Label_ai_important"],
      removeLabelIds: ["INBOX"],
    });
    expect((await seedStore.getRecord("tenant-b", "msg-b2"))?.status).toBe("applied");
  });
});

describe("Studio L7 store boundary (injected TriageStore)", () => {
  it("runs against an injected MemoryTriageStore without SQLite, including retention", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "agent-forge-studio-memory-store-"));
    const store = new MemoryTriageStore();
    await store.init();
    const now = new Date().toISOString();
    await store.recordBatch([
      {
        tenantId: "personal",
        messageId: "mem-msg-1",
        threadId: "mem-t1",
        subject: "Injected store test",
        sender: "test@example.com",
        category: "work",
        importance: "normal",
        urgency: "none",
        actionRequired: false,
        confidence: 0.9,
        labelsApplied: [],
        labelsRemoved: [],
        retainedInInbox: true,
        status: "dry_run",
        processedAt: now,
      },
    ]);
    await store.recordRun({
      runId: "mem-run",
      tenantId: "personal",
      command: "cleanupInbox",
      dryRun: true,
      allowArchiving: false,
      totalScanned: 1,
      totalProcessed: 1,
      totalSkipped: 0,
      status: "completed",
      startedAt: now,
    });
    const oldEvent = {
      eventId: "mem-old:0",
      runId: "mem-old",
      seq: 0,
      ts: "2020-01-01T00:00:00.000Z",
      level: "info" as const,
      source: "gmail" as const,
      type: "run.started",
      tenantId: "personal",
      data: {},
    };
    const freshEvent = {
      ...oldEvent,
      eventId: "mem-fresh:0",
      runId: "mem-fresh",
      ts: now,
    };
    await store.appendEvents("personal", [oldEvent, freshEvent]);

    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir,
      store,
      retentionIntervalMs: 0,
    });
    const url = (await server.start()).url;
    try {
      // Default retention job used store.listTenantIds()/pruneEvents() directly.
      const oldEvents = (await (
        await fetch(`${url}/api/triage/runs/mem-old/events`)
      ).json()) as any;
      expect(oldEvents.events).toEqual([]);
      const freshEvents = (await (
        await fetch(`${url}/api/triage/runs/mem-fresh/events`)
      ).json()) as any;
      expect(freshEvents.events).toHaveLength(1);

      const records = (await (await fetch(`${url}/api/triage/records`)).json()) as any;
      expect(records.tenant).toBe("personal");
      expect(records.records.map((r: any) => r.messageId)).toEqual(["mem-msg-1"]);
      expect(records.total).toBe(1);

      const runs = (await (await fetch(`${url}/api/triage/runs`)).json()) as any;
      expect(runs.runs.map((r: any) => r.runId)).toEqual(["mem-run"]);

      const stats = (await (await fetch(`${url}/api/triage/stats`)).json()) as any;
      expect(stats.stats.totalRecorded).toBe(1);
    } finally {
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
