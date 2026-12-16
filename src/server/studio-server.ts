/**
 * Agent Forge Studio Server — Milestone 6 (M6).
 *
 * Provides a lightweight HTTP server serving:
 * - Embedded Web UI Dashboard at `GET /`
 * - REST API for triage records, statistics, agent runs, and status
 * - Mailbox triage runner trigger at `POST /api/cleanup/run`
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { URL } from "node:url";
import { resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { loadConfig, type AppConfig } from "../core/config.js";
import { GatewayClient } from "../core/gateway/gateway-client.js";
import { RunTracer } from "../core/tracing/run-tracer.js";
import {
  createStoreEventSink,
  SqliteTriageStore,
} from "../agents/gmail-assistant/storage/sqlite-store.js";
import { GmailClient } from "../tools/gmail/gmail-client.js";
import { createApplyLabelTool } from "../tools/gmail/labels.js";
import { ToolRegistry } from "../core/tools/registry.js";
import { ToolExecutor, type ToolOutcome } from "../core/tools/executor.js";
import type { ToolCall } from "../core/types.js";
import {
  GmailAccountStore,
  type GmailEnvFallback,
  type ResolvedGmailCredentials,
} from "../tools/gmail/account-store.js";
import { LabelManager } from "../agents/gmail-assistant/label-manager.js";
import {
  createGmailAssistantAgent,
  type GmailAssistantAgent,
} from "../agents/gmail-assistant/agent.js";
import { renderStudioHtml } from "./dashboard-html.js";
import {
  InvalidCronExpressionError,
  parseCronExpression,
  previewCronOccurrences,
  type CronSchedule,
} from "../core/cron.js";
import type {
  StudioServerOptions,
  StudioStatusResponse,
  StudioTenantSummary,
  StudioAccountSummary,
  CleanupRunRequest,
  StudioSchedulerOptions,
  StudioSchedulerStatus,
} from "./types.js";

/** Loopback hostnames Studio may be addressed as (IPv4, IPv6, name). */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Cookie the dashboard sets from `/?token=…` (SSE cannot send headers). */
const AUTH_COOKIE_NAME = "studio_token";

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

/**
 * Constant-time token comparison. Hashing first normalizes length, so the
 * comparison itself cannot leak the secret's size through timing.
 */
function tokensMatch(presented: string, expected: string): boolean {
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Extracts `studio_token` from a request's Cookie header, if present. */
function cookieToken(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName !== AUTH_COOKIE_NAME) continue;
    const rawValue = rest.join("=").trim();
    if (!rawValue) return undefined;
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return undefined;
}

/** An HTTP error whose status is surfaced to the client instead of a 500. */
class StudioHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "StudioHttpError";
  }
}

export class StudioServer {
  private readonly config: AppConfig;
  private readonly port: number;
  private readonly host: string;
  private readonly dataDir: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly ssePollMs: number;
  private readonly eventRetentionDays: number;
  /** True when bound to a loopback address: requests must be local too. */
  private readonly localOnly: boolean;
  private readonly maxBodyBytes: number;
  /** When set, every control-plane route requires this bearer token. */
  private readonly authToken?: string;
  private readonly tracer: RunTracer;
  private readonly store: SqliteTriageStore;
  private readonly accountStore: GmailAccountStore;
  private server?: Server;
  private actualPort?: number;
  private sseClients = new Set<SseClient>();
  private sseTimer?: NodeJS.Timeout;
  private schedulerTimer?: NodeJS.Timeout;
  /**
   * Tenants with a cleanup run in flight, and which surface started it. Both
   * the scheduler and `POST /api/cleanup/run` share it: two runs against one
   * tenant would race the same SQLite DB, checkpoint, and Gmail account.
   */
  private readonly activeRuns = new Map<string, "scheduler" | "manual">();
  /** Runs still executing; `stop()` drains these before closing the store. */
  private readonly inFlightRuns = new Set<Promise<unknown>>();
  /** Set once shutdown starts: no new cleanup run may begin. */
  private stopping = false;
  /** Active cron expression; when set the scheduler arms timeouts, not an interval. */
  private cronSchedule?: CronSchedule;
  private pendingOAuthStates = new Map<
    string,
    { accountId?: string; label?: string; redirectUri: string; createdAt: number }
  >();
  private profileProbeAttempted = new Set<string>();
  private schedulerStatus: StudioSchedulerStatus = {
    running: false,
    intervalMinutes: 15,
    skippedRuns: 0,
    tenantId: "personal",
    accountId: "personal",
    batchSize: 10,
    maxTotalMessages: 20,
    query: "label:INBOX",
    dryRun: true,
    allowArchiving: false,
  };

  constructor(opts?: StudioServerOptions) {
    this.config = opts?.config ?? loadConfig();
    this.port = opts?.port ?? (process.env.PORT ? parseInt(process.env.PORT, 10) : 3000);
    this.host = opts?.host ?? "127.0.0.1";
    this.dataDir = opts?.dataDir ?? resolve(process.cwd(), "data");
    this.fetchImpl = opts?.fetchImpl;
    this.ssePollMs = Math.max(10, opts?.ssePollMs ?? 1000);
    this.eventRetentionDays = opts?.eventRetentionDays ?? 0;
    this.localOnly = isLoopbackHostname(this.host);
    this.maxBodyBytes = Math.max(1024, opts?.maxBodyBytes ?? 1024 * 1024);
    const authToken = (opts?.authToken ?? this.config.STUDIO_AUTH_TOKEN).trim();
    this.authToken = authToken.length > 0 ? authToken : undefined;

    this.tracer = new RunTracer({
      filePath: resolve(this.dataDir, "runs.jsonl"),
    });

    this.store = new SqliteTriageStore({
      baseDir: this.dataDir,
    });

    this.accountStore = new GmailAccountStore({
      baseDir: this.dataDir,
    });
  }

  async start(): Promise<{ port: number; host: string; url: string }> {
    this.store.init();
    await this.tracer.loadFromFile();

    // Retention (opt-in): prune persisted events older than the configured
    // window from every tenant DB discovered under dataDir.
    if (this.eventRetentionDays > 0) {
      const cutoff = new Date(Date.now() - this.eventRetentionDays * 86_400_000).toISOString();
      for (const tenantId of this.discoverTenantIds()) {
        try {
          this.store.pruneEvents(tenantId, cutoff);
        } catch {
          // Retention is maintenance, never a startup blocker.
        }
      }
    }

    return new Promise((resolvePromise, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          const status = err instanceof StudioHttpError ? err.status : 500;
          // Client errors (bad origin, oversized body, malformed JSON) are
          // expected traffic; only unexpected failures deserve a stack trace.
          if (status >= 500) console.error("[Studio Server Error]:", err);
          if (!res.headersSent) {
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (status === 401) headers["WWW-Authenticate"] = `Bearer realm="agent-forge-studio"`;
            res.writeHead(status, headers);
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
          }
        });
      });

      this.server.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          console.warn(`Port ${this.port} is in use, trying ${this.port + 1}...`);
          this.server?.listen(this.port + 1, this.host);
        } else {
          reject(err);
        }
      });

      this.server.listen(this.port, this.host, () => {
        const address = this.server?.address();
        const actualPort = typeof address === "object" && address ? address.port : this.port;
        this.actualPort = actualPort;
        const url = `http://${this.host}:${actualPort}`;
        resolvePromise({ port: actualPort, host: this.host, url });
      });
    });
  }

  /**
   * Stops the scheduler, ends live SSE streams, waits up to `timeoutMs` for
   * in-flight cleanup runs to settle, then closes the store and the listener.
   * Runs are drained first because they write to the SQLite store: closing it
   * under a running cleanup would fail its writes and leave a partial run.
   */
  async stop(timeoutMs = 10_000): Promise<void> {
    this.stopping = true;
    this.stopScheduler();
    // Close SSE clients and stop the tail poller before shutting down.
    if (this.sseTimer) {
      clearInterval(this.sseTimer);
      this.sseTimer = undefined;
    }
    for (const client of this.sseClients) {
      try {
        client.res.end();
      } catch {
        // Already disconnected
      }
    }
    this.sseClients.clear();

    await this.awaitInFlightRuns(timeoutMs);

    this.store.close();
    return new Promise((resolvePromise) => {
      if (this.server) {
        this.server.close(() => resolvePromise());
      } else {
        resolvePromise();
      }
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = parsedUrl.pathname;
    const method = req.method ?? "GET";

    // Request hardening runs before any route: reject DNS-rebinding hosts and
    // cross-site browser requests against this control plane.
    this.guardRequest(req, parsedUrl, method);

    // Defense-in-depth headers. CORS is deliberately not granted: the embedded
    // dashboard is same-origin, so no cross-origin caller has any business
    // reading (or, given mutating routes, sending) these responses.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

    if (method === "OPTIONS") {
      res.writeHead(204, { Allow: "GET, POST, DELETE, OPTIONS" });
      res.end();
      return;
    }

    // Authentication (opt-in via STUDIO_AUTH_TOKEN / StudioServerOptions.authToken).
    // Only two routes stay open: the static dashboard shell, which carries no
    // data, and the Google OAuth callback, which a browser must reach by
    // navigation and which is bound to a single-use `state` minted by an
    // already-authenticated request.
    const authExempt =
      (method === "GET" && pathname === "/") ||
      (method === "GET" && pathname === "/auth/google/callback");
    if (!authExempt) this.authorize(req);

    // 1. Static HTML Dashboard
    if (method === "GET" && pathname === "/") {
      const html = renderStudioHtml();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // 1a. Google OAuth2 callback for adding additional Gmail accounts via Studio
    if (method === "GET" && pathname === "/auth/google/callback") {
      await this.handleGoogleOAuthCallback(req, res, parsedUrl);
      return;
    }

    // 2. GET /api/status
    if (method === "GET" && pathname === "/api/status") {
      const gateway = new GatewayClient({
        baseUrl: this.config.GATEWAY_URL,
        apiKey: this.config.GATEWAY_API_KEY,
        timeoutMs: 1500,
        fetchImpl: this.fetchImpl,
      });

      const health = await gateway.health().catch(() => null);
      const gatewayHealthy = Boolean(health && health.ready.ok);

      const env = this.envFallback();
      const activeAccountId = this.accountStore.getActiveAccountId(env);
      await this.ensureAccountProfile(activeAccountId);
      const accounts = this.accountStore.listAccounts(env);
      const activeAccount = accounts.find((a) => a.id === activeAccountId);

      const status: StudioStatusResponse = {
        ok: true,
        version: "0.1.0",
        provider: this.config.AGENT_PROVIDER,
        model: this.config.AGENT_MODEL,
        gatewayUrl: this.config.GATEWAY_URL,
        gatewayHealthy,
        gmailConfigured: Boolean(activeAccount?.configured),
        oauthClientConfigured: Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
        activeAccountId,
        activeAccountLabel: activeAccount?.label ?? activeAccountId,
        activeEmailAddress: activeAccount?.emailAddress,
        accountCount: accounts.length,
        dataDir: this.dataDir,
      };

      this.sendJson(res, 200, status);
      return;
    }

    // 2a. GET /api/accounts — list all configured/discovered Gmail accounts (tokens stripped)
    if (method === "GET" && pathname === "/api/accounts") {
      const env = this.envFallback();
      const accounts = await this.buildAccountList();
      const activeAccountId = this.accountStore.getActiveAccountId(env);
      this.sendJson(res, 200, {
        activeAccountId,
        oauthClientConfigured: Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
        accounts,
      });
      return;
    }

    // 2b. POST /api/accounts/select — switch active Gmail account
    if (method === "POST" && pathname === "/api/accounts/select") {
      const body = (await this.readJsonBody(req)) as { accountId?: string };
      if (!body.accountId || !body.accountId.trim()) {
        this.sendJson(res, 400, { ok: false, error: "accountId is required." });
        return;
      }
      const env = this.envFallback();
      const selected = this.accountStore.setActiveAccount(body.accountId, env);
      await this.ensureAccountProfile(selected.id);
      const refreshed =
        this.accountStore.listAccounts(env).find((a) => a.id === selected.id) ?? selected;
      this.sendJson(res, 200, {
        ok: true,
        activeAccountId: refreshed.id,
        account: refreshed,
      });
      return;
    }

    // 2c. POST /api/accounts/connect — generate Google OAuth URL for adding another Gmail account
    if (method === "POST" && pathname === "/api/accounts/connect") {
      const body = (await this.readJsonBody(req)) as { accountId?: string; label?: string };
      const env = this.envFallback();
      if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
        this.sendJson(res, 400, {
          ok: false,
          error:
            "GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET must be configured in .env before connecting additional Gmail accounts.",
        });
        return;
      }

      const now = Date.now();
      for (const [k, v] of this.pendingOAuthStates) {
        if (now - v.createdAt > 15 * 60_000) this.pendingOAuthStates.delete(k);
      }

      const state = randomUUID();
      const port = this.actualPort ?? this.port;
      const redirectUri = `http://localhost:${port}/auth/google/callback`;
      this.pendingOAuthStates.set(state, {
        accountId: body.accountId?.trim() || undefined,
        label: body.label?.trim() || undefined,
        redirectUri,
        createdAt: now,
      });

      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", env.GMAIL_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set(
        "scope",
        "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.labels",
      );
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent select_account");
      authUrl.searchParams.set("state", state);

      this.sendJson(res, 200, {
        ok: true,
        authUrl: authUrl.toString(),
        redirectUri,
      });
      return;
    }

    // 2d. POST /api/accounts/remove or DELETE /api/accounts/:id
    if (method === "POST" && pathname === "/api/accounts/remove") {
      const body = (await this.readJsonBody(req)) as { accountId?: string };
      const accountId = body.accountId?.trim();
      if (!accountId) {
        this.sendJson(res, 400, { ok: false, error: "accountId is required." });
        return;
      }
      const removed = this.accountStore.removeAccount(accountId);
      const env = this.envFallback();
      const activeAccountId = this.accountStore.getActiveAccountId(env);
      this.sendJson(res, 200, { ok: removed, removed, activeAccountId });
      return;
    }

    const deleteAccountMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (method === "DELETE" && deleteAccountMatch) {
      const accountId = decodeURIComponent(deleteAccountMatch[1]!);
      const removed = this.accountStore.removeAccount(accountId);
      const env = this.envFallback();
      const activeAccountId = this.accountStore.getActiveAccountId(env);
      this.sendJson(res, 200, { ok: removed, removed, activeAccountId });
      return;
    }

    // 3. GET /api/tenants (backward-compatible alias enriched with account metadata)
    if (method === "GET" && pathname === "/api/tenants") {
      const accounts = await this.buildAccountList();
      const tenants: StudioTenantSummary[] = accounts.map((a) => ({
        id: a.id,
        label: a.label,
        emailAddress: a.emailAddress,
        configured: a.configured,
        isActive: a.isActive,
        dbPath: a.dbPath,
        recordCount: a.recordCount,
      }));

      this.sendJson(res, 200, { tenants });
      return;
    }

    // 4. GET /api/triage/records
    if (method === "GET" && pathname === "/api/triage/records") {
      const tenant = parsedUrl.searchParams.get("tenant") || "personal";
      const limit = parseInt(parsedUrl.searchParams.get("limit") || "50", 10);
      const offset = parseInt(parsedUrl.searchParams.get("offset") || "0", 10);
      const category = parsedUrl.searchParams.get("category") || undefined;
      const status = parsedUrl.searchParams.get("status") || undefined;
      const search = parsedUrl.searchParams.get("search") || undefined;

      const records = this.store.listRecords(tenant, {
        limit,
        offset,
        category,
        status,
        search,
      });

      const total = this.store.countRecords
        ? this.store.countRecords(tenant, { category, status, search })
        : records.length;

      this.sendJson(res, 200, { tenant, records, total, limit, offset });
      return;
    }

    // 5. GET /api/triage/stats
    if (method === "GET" && pathname === "/api/triage/stats") {
      const tenant = parsedUrl.searchParams.get("tenant") || "personal";
      const stats = this.store.getStats(tenant);
      this.sendJson(res, 200, { tenant, stats });
      return;
    }

    // 6. GET /api/runs
    if (method === "GET" && pathname === "/api/runs") {
      const agent = parsedUrl.searchParams.get("agent") || undefined;
      const statusParam = parsedUrl.searchParams.get("status");
      const status = statusParam === "ok" || statusParam === "failed" ? statusParam : undefined;
      const limit = parseInt(parsedUrl.searchParams.get("limit") || "50", 10);

      const runs = await this.tracer.listRuns({ agent, status, limit });
      this.sendJson(res, 200, { runs });
      return;
    }

    // 7. GET /api/runs/:runId
    if (method === "GET" && pathname.startsWith("/api/runs/")) {
      const runId = pathname.slice("/api/runs/".length).trim();
      const run = await this.tracer.getRun(runId);
      if (!run) {
        this.sendJson(res, 404, { error: `Run with ID "${runId}" not found` });
        return;
      }
      this.sendJson(res, 200, { run });
      return;
    }

    // 8. POST /api/cleanup/run
    if (method === "POST" && pathname === "/api/cleanup/run") {
      const body = (await this.readJsonBody(req)) as CleanupRunRequest;
      const env = this.envFallback();
      const rawAccount =
        body.accountId || body.tenantId || this.accountStore.getActiveAccountId(env);
      const tenantId = this.accountStore.resolveAccountId(rawAccount, env);
      const batchSize = Math.max(1, Math.min(body.batchSize || 10, 50));
      const maxTotalMessages = body.maxTotalMessages || 10;
      const query = body.query || "label:INBOX";
      const dryRun = body.dryRun ?? true;
      const resume = body.resume ?? true;
      const delayMs = body.delayMs ?? 200;
      const allowArchiving = body.allowArchiving ?? false;

      const { agent, creds } = this.createAgentForAccount(tenantId);
      if (!creds.configured) {
        this.sendJson(res, 400, {
          ok: false,
          error: `No Gmail OAuth tokens configured for account "${tenantId}". Connect this account in Studio or via "npm run auth:gmail -- --account=${tenantId}".`,
        });
        return;
      }

      // Shutdown has begun: the store is about to close, so refuse new work.
      if (this.stopping) {
        this.sendJson(res, 503, { ok: false, error: "Studio is shutting down." });
        return;
      }

      // One run per tenant: a second concurrent run would double-write the same
      // records and Gmail labels. Ask the caller to retry when it finishes.
      if (this.activeRuns.has(tenantId)) {
        this.sendJson(res, 409, {
          ok: false,
          error: `A cleanup run for tenant "${tenantId}" is already in progress (${this.activeRuns.get(tenantId)}).`,
        });
        return;
      }
      const traceSink = this.tracer.createSink(`studio-${Date.now()}`);
      this.activeRuns.set(tenantId, "manual");

      try {
        const report = await this.trackRun(
          agent.cleanupInbox(
            {
              tenantId,
              store: this.store,
              batchSize,
              maxTotalMessages,
              query,
              dryRun,
              allowArchiving,
              resumeFromCheckpoint: resume,
              delayBetweenBatchesMs: delayMs,
              // Local/operator Studio: explicit non-dry-run request is treated as an approved batch action.
              // Mutations still go through ToolExecutor approval+budget.
              approvalHandler: dryRun ? undefined : async () => true,
              mutationBudget: dryRun ? 0 : Math.max(1, maxTotalMessages * 5),
              toolTimeoutMs: this.config.TOOL_TIMEOUT_MS,
            },
            {
              onEvent: (event) => {
                traceSink(event);
              },
              // Persist the run's AgentEvents so they appear in Studio history
              // and on the SSE stream (SQLite is the single event source of truth).
              onAgentEvent: createStoreEventSink(this.store),
              tenantId,
            },
          ),
        );

        this.sendJson(res, 200, { ok: report.ok, report });
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.activeRuns.delete(tenantId);
      }
      return;
    }

    // 9. GET /api/triage/runs
    if (method === "GET" && pathname === "/api/triage/runs") {
      const tenantId = parsedUrl.searchParams.get("tenant") || "personal";
      const limit = parseInt(parsedUrl.searchParams.get("limit") || "50", 10);
      const runs = this.store.listRuns ? this.store.listRuns(tenantId, limit) : [];
      this.sendJson(res, 200, { tenant: tenantId, runs });
      return;
    }

    // 9a. GET /api/triage/runs/:runId — persisted run summary
    const triageRunMatch = pathname.match(/^\/api\/triage\/runs\/([^/]+)$/);
    if (method === "GET" && triageRunMatch) {
      const tenantId = parsedUrl.searchParams.get("tenant") || "personal";
      const runId = decodeURIComponent(triageRunMatch[1]!);
      const run = this.store.getRun?.(tenantId, runId);
      if (!run) {
        this.sendJson(res, 404, {
          error: `Triage run "${runId}" not found for tenant "${tenantId}"`,
        });
        return;
      }
      this.sendJson(res, 200, { tenant: tenantId, run });
      return;
    }

    // 9b. GET /api/triage/runs/:runId/events — persisted AgentEvent history
    const triageRunEventsMatch = pathname.match(/^\/api\/triage\/runs\/([^/]+)\/events$/);
    if (method === "GET" && triageRunEventsMatch) {
      const tenantId = parsedUrl.searchParams.get("tenant") || "personal";
      const runId = decodeURIComponent(triageRunEventsMatch[1]!);
      if (!this.store.listEvents) {
        this.sendJson(res, 404, { error: "Event history is not available for this store" });
        return;
      }
      const includeDescendants =
        parsedUrl.searchParams.get("includeDescendants") === "true" ||
        parsedUrl.searchParams.get("includeDescendants") === "1";
      const limit = parseInt(parsedUrl.searchParams.get("limit") || "1000", 10);
      const events = this.store.listEvents(tenantId, runId, { includeDescendants, limit });
      this.sendJson(res, 200, { tenant: tenantId, runId, includeDescendants, events });
      return;
    }

    // 9c. GET /api/events/stream — SSE live tail of persisted AgentEvents
    if (method === "GET" && pathname === "/api/events/stream") {
      this.handleEventsStream(req, res, parsedUrl);
      return;
    }

    // 9d. GET /api/triage/orphans — runs stuck in "running" past the cutoff
    if (method === "GET" && pathname === "/api/triage/orphans") {
      this.handleListOrphans(res, parsedUrl);
      return;
    }

    // 9e. POST /api/triage/orphans/reap — mark stale running runs as failed
    if (method === "POST" && pathname === "/api/triage/orphans/reap") {
      const body = (await this.readJsonBody(req)) as unknown;
      this.handleReapOrphans(res, body);
      return;
    }

    // 10. POST /api/rollback
    if (method === "POST" && pathname === "/api/rollback") {
      const body = (await this.readJsonBody(req)) as {
        accountId?: string;
        tenantId?: string;
        runId?: string;
        messageId?: string;
      };
      const env = this.envFallback();
      const rawAccount =
        body.accountId || body.tenantId || this.accountStore.getActiveAccountId(env);
      const tenantId = this.accountStore.resolveAccountId(rawAccount, env);
      const { agent } = this.createAgentForAccount(tenantId);

      try {
        if (body.runId) {
          const result = await agent.rollbackRun(tenantId, body.runId, this.store);
          this.sendJson(res, 200, { ok: true, result });
          return;
        } else if (body.messageId) {
          const result = await agent.rollbackEmail(tenantId, body.messageId, this.store);
          this.sendJson(res, 200, { ok: result.success, result });
          return;
        } else {
          this.sendJson(res, 400, {
            ok: false,
            error: "Must provide either runId or messageId to execute rollback.",
          });
          return;
        }
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    // 11. POST /api/triage/approve — Human-in-the-Loop single action approval
    if (method === "POST" && pathname === "/api/triage/approve") {
      await this.handleApproveAction(req, res);
      return;
    }

    // 12. Scheduler endpoints (GET /api/scheduler, POST /api/scheduler/start, POST /api/scheduler/stop)
    if (method === "GET" && pathname === "/api/scheduler") {
      this.sendJson(res, 200, { ok: true, status: this.schedulerStatus });
      return;
    }

    // 12a. GET /api/scheduler/preview?schedule=…&count=… — upcoming cron occurrences
    if (method === "GET" && pathname === "/api/scheduler/preview") {
      const schedule = (parsedUrl.searchParams.get("schedule") ?? "").trim();
      if (!schedule) {
        this.sendJson(res, 400, {
          ok: false,
          error: "Missing schedule query parameter (a five-field cron expression).",
        });
        return;
      }

      const rawCount = parsedUrl.searchParams.get("count");
      const count = rawCount === null ? 5 : Number(rawCount);
      if (!Number.isInteger(count) || count < 1 || count > 50) {
        this.sendJson(res, 400, { ok: false, error: "count must be an integer between 1 and 50." });
        return;
      }

      try {
        const occurrences = previewCronOccurrences(schedule, count).map((date) =>
          date.toISOString(),
        );
        this.sendJson(res, 200, { ok: true, schedule, count: occurrences.length, occurrences });
      } catch (err) {
        if (err instanceof InvalidCronExpressionError) {
          this.sendJson(res, 400, { ok: false, error: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === "POST" && pathname === "/api/scheduler/start") {
      const body = (await this.readJsonBody(req)) as StudioSchedulerOptions;
      try {
        const status = this.startScheduler(body);
        this.sendJson(res, 200, { ok: true, status });
      } catch (err) {
        if (err instanceof InvalidCronExpressionError) {
          this.sendJson(res, 400, { ok: false, error: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === "POST" && pathname === "/api/scheduler/stop") {
      const status = this.stopScheduler();
      this.sendJson(res, 200, { ok: true, status });
      return;
    }

    // 404 Fallback
    this.sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  }

  /**
   * Local control-plane guard.
   *
   * - A loopback-bound server only answers requests addressed to a loopback
   *   name, which defeats DNS-rebinding attacks (`Host: attacker.example`).
   * - A browser `Origin` must match the origin the request was addressed to.
   *   That blocks cross-site forms/fetches from mutating Gmail behind the
   *   user's back, even though no authentication token exists yet.
   * - `Sec-Fetch-Site: cross-site` is rejected outright as a second signal.
   *
   * These guards are transport-level; caller identity is only established when
   * `STUDIO_AUTH_TOKEN` is configured (see `authorize`).
   */
  private guardRequest(req: IncomingMessage, parsedUrl: URL, method: string): void {
    if (this.localOnly && !isLoopbackHostname(parsedUrl.hostname)) {
      throw new StudioHttpError(
        403,
        `Studio is local-only; requests must target localhost (received "${parsedUrl.hostname}").`,
      );
    }

    // Safe navigations (GET/HEAD) may legitimately originate elsewhere — the
    // Google OAuth callback is one — so only mutating methods are checked. The
    // OAuth callback is additionally protected by its single-use `state`.
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite === "cross-site" && method !== "GET" && method !== "HEAD") {
      throw new StudioHttpError(403, "Cross-site requests are not allowed.");
    }

    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (origin === "null") {
      throw new StudioHttpError(403, 'Origin "null" is not allowed.');
    }

    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      throw new StudioHttpError(403, `Malformed Origin header: ${origin}`);
    }

    const sameOrigin =
      originUrl.host === parsedUrl.host &&
      (originUrl.protocol === "http:" || originUrl.protocol === "https:");
    if (!sameOrigin) {
      throw new StudioHttpError(
        403,
        `Cross-origin request from ${originUrl.origin} to ${parsedUrl.origin} is not allowed.`,
      );
    }
  }

  /**
   * Enforces the shared Studio token when one is configured. Accepts either
   * `Authorization: Bearer <token>` (CLI, curl, tests) or the `studio_token`
   * cookie the dashboard installs from `/?token=…` (EventSource cannot set
   * headers, so the cookie is the browser credential). SameSite=Strict plus
   * the same-origin `Origin` guard keep the cookie from being replayed
   * cross-site.
   */
  private authorize(req: IncomingMessage): void {
    if (!this.authToken) return;

    const header = req.headers.authorization ?? "";
    const bearerMatch = header.match(/^Bearer\s+(.+)$/i);
    const presented = bearerMatch?.[1]?.trim() || cookieToken(req);

    if (!presented || !tokensMatch(presented, this.authToken)) {
      throw new StudioHttpError(
        401,
        "Studio requires a valid access token (Authorization: Bearer <STUDIO_AUTH_TOKEN>).",
      );
    }
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }

  /** Tenant directories that hold a triage.db (both known layouts). */
  private discoverTenantIds(): string[] {
    const candidateDirs = [this.dataDir, resolve(this.dataDir, "tenants")];
    const tenantIds: string[] = [];
    for (const dir of candidateDirs) {
      if (!existsSync(dir)) continue;
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && existsSync(resolve(dir, entry.name, "triage.db"))) {
          if (!tenantIds.includes(entry.name)) tenantIds.push(entry.name);
        }
      }
    }
    return tenantIds;
  }

  private tenantDbPath(tenantId: string): string {
    const layout = resolve(this.dataDir, tenantId, "triage.db");
    return existsSync(layout) ? layout : resolve(this.dataDir, "tenants", tenantId, "triage.db");
  }

  /** Parses the shared `olderThanHours` query/body parameter (default 6h). */
  private olderThanIsoFromHours(raw: string | null): string {
    const hours = raw ? parseInt(raw, 10) : NaN;
    const effective = Number.isFinite(hours) && hours > 0 ? hours : 6;
    return new Date(Date.now() - effective * 3_600_000).toISOString();
  }

  /**
   * Orphan detection: `triage_runs` rows stuck in `running` status whose
   * `started_at` predates the cutoff (their process died mid-run).
   * Read-only.
   */
  private handleListOrphans(res: ServerResponse, parsedUrl: URL): void {
    const tenantId = parsedUrl.searchParams.get("tenant") || "personal";
    const olderThanIso = this.olderThanIsoFromHours(parsedUrl.searchParams.get("olderThanHours"));
    const runs = this.store.listOrphanRuns(tenantId, olderThanIso);
    this.sendJson(res, 200, { tenant: tenantId, olderThanIso, runs });
  }

  /**
   * Reaps orphans: marks stale `running` runs as `failed` with
   * `errorKind: "orphaned"` and returns them in their new state.
   */
  private handleReapOrphans(res: ServerResponse, body: unknown): void {
    const opts = (body ?? {}) as { tenantId?: string; olderThanHours?: number };
    const tenantId = opts.tenantId || "personal";
    const olderThanIso = this.olderThanIsoFromHours(
      opts.olderThanHours === undefined ? null : String(opts.olderThanHours),
    );
    const reaped = this.store.reapOrphanRuns(tenantId, olderThanIso);
    this.sendJson(res, 200, { ok: true, tenant: tenantId, olderThanIso, reaped });
  }

  /**
   * Starts the autonomous runner. Pass either `intervalMinutes` (fixed delay,
   * the default) or `schedule` (a five-field cron expression in local time).
   * Throws {@link InvalidCronExpressionError} for a malformed `schedule`, or
   * when a cron expression can never fire.
   */
  startScheduler(opts?: StudioSchedulerOptions): StudioSchedulerStatus {
    const cron = opts?.schedule?.trim() ? parseCronExpression(opts.schedule) : undefined;
    if (cron && !cron.nextAfter(new Date())) {
      throw new InvalidCronExpressionError(
        `Invalid cron expression "${cron.expression}": it can never fire`,
      );
    }

    this.stopScheduler();
    const env = this.envFallback();
    const rawAccount =
      opts?.accountId ||
      opts?.tenantId ||
      this.schedulerStatus.accountId ||
      this.accountStore.getActiveAccountId(env);
    const tenantId = this.accountStore.resolveAccountId(rawAccount, env);
    const creds = this.accountStore.resolveCredentials(tenantId, env);

    this.schedulerStatus = {
      running: true,
      intervalMinutes: Math.max(1, opts?.intervalMinutes ?? this.schedulerStatus.intervalMinutes),
      skippedRuns: this.schedulerStatus.skippedRuns,
      lastSkippedAt: this.schedulerStatus.lastSkippedAt,
      tenantId,
      accountId: tenantId,
      emailAddress: creds.emailAddress,
      batchSize: opts?.batchSize || this.schedulerStatus.batchSize,
      maxTotalMessages: opts?.maxTotalMessages || this.schedulerStatus.maxTotalMessages,
      query: opts?.query || this.schedulerStatus.query,
      dryRun: opts?.dryRun ?? this.schedulerStatus.dryRun,
      allowArchiving: opts?.allowArchiving ?? this.schedulerStatus.allowArchiving,
      lastRunAt: this.schedulerStatus.lastRunAt,
      schedule: cron?.expression,
      nextRunAt: cron
        ? (cron.nextAfter(new Date())?.toISOString() ?? undefined)
        : new Date(Date.now() + (opts?.intervalMinutes ?? 15) * 60_000).toISOString(),
    };

    if (cron) {
      this.cronSchedule = cron;
      this.scheduleCronTick();
    } else {
      this.cronSchedule = undefined;
      const intervalMs = this.schedulerStatus.intervalMinutes * 60_000;
      this.schedulerTimer = setInterval(() => {
        this.executeScheduledRun().catch((err) => {
          console.error("[Studio Scheduler Error]:", err);
        });
      }, intervalMs);
    }

    return this.schedulerStatus;
  }

  /**
   * Arms one timer for the next cron occurrence (no interval accumulation, so
   * clock drift and DST do not shift the schedule). Fires, then re-arms — even
   * if the triggered run is still executing: the per-tenant guard skips that
   * tick rather than stacking it.
   */
  private scheduleCronTick(): void {
    const cron = this.cronSchedule;
    if (!cron || !this.schedulerStatus.running) return;

    const next = cron.nextAfter(new Date());
    if (!next) {
      this.schedulerStatus.nextRunAt = undefined;
      this.schedulerStatus.running = false;
      this.cronSchedule = undefined;
      return;
    }

    this.schedulerStatus.nextRunAt = next.toISOString();
    const delayMs = Math.max(0, next.getTime() - Date.now());
    this.schedulerTimer = setTimeout(() => {
      this.schedulerTimer = undefined;
      if (this.schedulerStatus.running) {
        this.executeScheduledRun().catch((err) => {
          console.error("[Studio Scheduler Error]:", err);
        });
        this.scheduleCronTick();
      }
    }, delayMs);
  }

  stopScheduler(): StudioSchedulerStatus {
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
    this.cronSchedule = undefined;
    this.schedulerStatus.running = false;
    this.schedulerStatus.nextRunAt = undefined;
    return this.schedulerStatus;
  }

  getSchedulerStatus(): StudioSchedulerStatus {
    return { ...this.schedulerStatus };
  }

  /**
   * Registers a cleanup run so `stop()` can drain it. The entry is removed as
   * soon as the run settles, so the set only ever holds live work.
   */
  private trackRun<T>(run: Promise<T>): Promise<T> {
    const tracked = run.finally(() => {
      this.inFlightRuns.delete(tracked);
    });
    this.inFlightRuns.add(tracked);
    return tracked;
  }

  /** Waits for tracked runs to settle, giving up after `timeoutMs`. */
  private async awaitInFlightRuns(timeoutMs: number): Promise<void> {
    if (this.inFlightRuns.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolveTimeout) => {
      timer = setTimeout(resolveTimeout, timeoutMs);
      timer.unref();
    });
    try {
      // allSettled: a failed run is reported through its own surface, not by
      // making shutdown throw. The snapshot is taken now; the scheduler is
      // already stopped, so no new run can join.
      await Promise.race([Promise.allSettled([...this.inFlightRuns]), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async executeScheduledRun(): Promise<void> {
    if (!this.schedulerStatus.running || this.stopping) return;
    const tenantId = this.schedulerStatus.tenantId;

    // A run that outlives its interval must not stack on itself (or on a manual
    // Studio run for the same tenant): skip this tick and record it.
    if (this.activeRuns.has(tenantId)) {
      this.schedulerStatus.skippedRuns += 1;
      this.schedulerStatus.lastSkippedAt = new Date().toISOString();
      return;
    }
    this.activeRuns.set(tenantId, "scheduler");

    this.schedulerStatus.lastRunAt = new Date().toISOString();
    // A cron schedule owns `nextRunAt` (recomputed by scheduleCronTick); only
    // the fixed-interval mode advances it from the run itself.
    if (!this.cronSchedule) {
      this.schedulerStatus.nextRunAt = new Date(
        Date.now() + this.schedulerStatus.intervalMinutes * 60_000,
      ).toISOString();
    }

    await this.trackRun(this.runScheduledCleanup(tenantId));
  }

  /** Executes one scheduled cleanup. The caller has already claimed `activeRuns`. */
  private async runScheduledCleanup(tenantId: string): Promise<void> {
    const { agent, creds } = this.createAgentForAccount(tenantId);
    if (creds.emailAddress) {
      this.schedulerStatus.emailAddress = creds.emailAddress;
    }
    const traceSink = this.tracer.createSink(`scheduler-${Date.now()}`);

    try {
      const report = await agent.cleanupInbox(
        {
          tenantId,
          store: this.store,
          batchSize: this.schedulerStatus.batchSize,
          maxTotalMessages: this.schedulerStatus.maxTotalMessages,
          query: this.schedulerStatus.query,
          dryRun: this.schedulerStatus.dryRun,
          allowArchiving: this.schedulerStatus.allowArchiving,
          resumeFromCheckpoint: true,
          // Scheduler is an operator-configured local action; non-dry-run requires explicit approval+budget.
          approvalHandler: this.schedulerStatus.dryRun ? undefined : async () => true,
          mutationBudget: this.schedulerStatus.dryRun
            ? 0
            : Math.max(1, this.schedulerStatus.maxTotalMessages * 5),
          toolTimeoutMs: this.config.TOOL_TIMEOUT_MS,
        },
        {
          onEvent: (event) => traceSink(event),
          onAgentEvent: createStoreEventSink(this.store),
          tenantId,
        },
      );
      this.schedulerStatus.lastReport = report;
      this.schedulerStatus.lastError = undefined;
    } catch (err) {
      this.schedulerStatus.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.activeRuns.delete(tenantId);
    }
  }

  private async handleApproveAction(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await this.readJsonBody(req)) as {
      accountId?: string;
      tenantId?: string;
      messageId?: string;
    };
    const env = this.envFallback();
    const rawAccount = body.accountId || body.tenantId || this.accountStore.getActiveAccountId(env);
    const tenantId = this.accountStore.resolveAccountId(rawAccount, env);
    const messageId = body.messageId;

    if (!messageId) {
      this.sendJson(res, 400, { ok: false, error: "Must provide messageId to approve." });
      return;
    }

    const record = this.store.getRecord(tenantId, messageId);
    if (!record) {
      this.sendJson(res, 404, {
        ok: false,
        error: `Record for message ${messageId} not found in tenant ${tenantId}.`,
      });
      return;
    }

    if (record.status !== "dry_run") {
      this.sendJson(res, 400, {
        ok: false,
        error: `Cannot approve message with status '${record.status}'. Only dry-run records can be approved.`,
      });
      return;
    }

    const { client: gmailClient } = this.createGmailClientForAccount(tenantId);

    const labelManager = new LabelManager(gmailClient);
    await labelManager.loadLabels().catch(() => {});

    const labelsToApply = record.labelsApplied || [];
    const addLabelIds = labelsToApply.length
      ? await labelManager.resolveLabelIds(labelsToApply, true).catch(() => [])
      : [];

    const labelsToRemove: string[] = [];
    const removeLabelIds: string[] = [];
    if (!record.retainedInInbox) {
      labelsToRemove.push("INBOX");
      removeLabelIds.push("INBOX");
    }

    try {
      if (addLabelIds.length > 0 || removeLabelIds.length > 0) {
        const outcome = await this.runApprovedMutation(gmailClient, tenantId, messageId, {
          addLabelIds,
          removeLabelIds,
        });
        if (!outcome.ok) {
          const code = outcome.error?.code;
          const status = code === "approval_rejected" ? 409 : code === "timeout" ? 504 : 500;
          this.sendJson(res, status, {
            ok: false,
            error: outcome.error?.message ?? "Approved action failed.",
            code,
          });
          return;
        }
      }

      if (this.store.applyRecordAction) {
        this.store.applyRecordAction(tenantId, messageId, labelsToRemove);
      } else {
        this.store.updateRecordStatus(tenantId, messageId, "applied");
      }

      this.sendJson(res, 200, {
        ok: true,
        messageId,
        labelsApplied: labelsToApply,
        labelsRemoved: labelsToRemove,
      });
    } catch (err) {
      this.sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Applies an approved triage action through the shared `ToolExecutor` rather
   * than calling `GmailClient` directly, so Studio-initiated mutations inherit
   * the same timeout, mutation budget, and approval-gate semantics as
   * agent-issued tool calls.
   *
   * The authenticated `POST /api/triage/approve` *is* the human approval, so
   * the tool-level gate does not ask again: it re-reads the record and only
   * permits a still-pending (`dry_run`) record, which turns a concurrent second
   * approval into `approval_rejected` instead of a duplicate Gmail write.
   */
  private async runApprovedMutation(
    gmailClient: GmailClient,
    tenantId: string,
    messageId: string,
    labels: { addLabelIds: string[]; removeLabelIds: string[] },
  ): Promise<ToolOutcome> {
    const registry = new ToolRegistry().register(createApplyLabelTool(gmailClient));
    const executor = new ToolExecutor(registry, {
      defaultTimeoutMs: this.config.TOOL_TIMEOUT_MS,
      mutationBudget: 1,
      approvalHandler: () => this.store.getRecord(tenantId, messageId)?.status === "dry_run",
    });

    const call: ToolCall = {
      id: `studio-approve-${randomUUID()}`,
      type: "function",
      function: {
        name: "apply_label",
        arguments: JSON.stringify({ messageId, ...labels }),
      },
    };

    return executor.run(call, { runId: `studio-approve-${messageId}` });
  }

  /**
   * Server-Sent Events stream tailing the tenant DB's persisted
   * `AgentEvent`s (`run_events` table). Because the tail reads SQLite, it
   * sees events from every source: CLI subprocess runs (`--events=sqlite`),
   * Studio-triggered runs, and future in-process runs.
   *
   * Query params: `tenant` (default "personal"), optional `runId` filter.
   * The stream starts at "now"; history is served by
   * `GET /api/triage/runs/:runId/events`.
   */
  private handleEventsStream(req: IncomingMessage, res: ServerResponse, parsedUrl: URL): void {
    const tenant = parsedUrl.searchParams.get("tenant") || "personal";
    const runId = parsedUrl.searchParams.get("runId") || undefined;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");

    const client: SseClient = {
      res,
      tenant,
      runId,
      lastRowid: this.store.maxEventRowid(tenant),
      lastWriteAt: Date.now(),
    };
    this.sseClients.add(client);
    res.on("close", () => {
      this.sseClients.delete(client);
      if (this.sseClients.size === 0 && this.sseTimer) {
        clearInterval(this.sseTimer);
        this.sseTimer = undefined;
      }
    });

    if (!this.sseTimer) {
      this.sseTimer = setInterval(() => this.pollSseClients(), this.ssePollMs);
    }
  }

  private pollSseClients(): void {
    for (const client of this.sseClients) {
      try {
        if (client.res.destroyed || client.res.writableEnded) {
          this.sseClients.delete(client);
          continue;
        }

        const { events, nextRowid } = this.store.tailEvents(client.tenant, client.lastRowid, {
          runId: client.runId,
        });
        if (events.length > 0) {
          client.lastRowid = nextRowid;
          client.lastWriteAt = Date.now();
          for (const event of events) {
            client.res.write(`event: agent-event\ndata: ${JSON.stringify(event)}\n\n`);
          }
        } else if (Date.now() - client.lastWriteAt > 15_000) {
          // Keep-alive comment so proxies don't close idle streams
          client.res.write(": ping\n\n");
          client.lastWriteAt = Date.now();
        }
      } catch {
        // Diagnostics-only: a tail failure drops this poll cycle, never the run.
        this.sseClients.delete(client);
      }
    }
  }

  /**
   * Reads a JSON request body with a hard byte cap. Oversized payloads are
   * discarded as they arrive (keeping memory bounded) and answered with 413.
   */
  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolvePromise, reject) => {
      let body = "";
      let received = 0;
      let tooLarge = false;

      req.on("data", (chunk: Buffer | string) => {
        if (tooLarge) return;
        received += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        if (received > this.maxBodyBytes) {
          tooLarge = true;
          body = "";
          return;
        }
        body += chunk;
      });
      req.on("end", () => {
        if (tooLarge) {
          reject(
            new StudioHttpError(413, `Request body exceeds the ${this.maxBodyBytes} byte limit.`),
          );
          return;
        }
        if (!body.trim()) {
          resolvePromise({});
          return;
        }
        try {
          resolvePromise(JSON.parse(body));
        } catch (err) {
          reject(
            new StudioHttpError(
              400,
              `Malformed JSON body: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
      req.on("error", reject);
    });
  }

  private envFallback(): GmailEnvFallback {
    return {
      GMAIL_REFRESH_TOKEN: this.config.GMAIL_REFRESH_TOKEN,
      GMAIL_ACCESS_TOKEN: this.config.GMAIL_ACCESS_TOKEN,
      GMAIL_CLIENT_ID: process.env.GMAIL_CLIENT_ID,
      GMAIL_CLIENT_SECRET: process.env.GMAIL_CLIENT_SECRET,
    };
  }

  private createGmailClientForAccount(accountId: string): {
    client: GmailClient;
    creds: ResolvedGmailCredentials;
  } {
    const creds = this.accountStore.resolveCredentials(accountId, this.envFallback());
    const client = new GmailClient({
      accessToken: creds.accessToken,
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      refreshToken: creds.refreshToken,
      timeoutMs: this.config.TOOL_TIMEOUT_MS,
      fetchImpl: this.fetchImpl,
    });
    return { client, creds };
  }

  private createAgentForAccount(accountId: string): {
    agent: GmailAssistantAgent;
    creds: ResolvedGmailCredentials;
  } {
    const { client, creds } = this.createGmailClientForAccount(accountId);
    const agent = createGmailAssistantAgent({
      config: this.config,
      gmailClient: client,
      fetchImpl: this.fetchImpl,
    });
    return { agent, creds };
  }

  private async ensureAccountProfile(accountId: string): Promise<string | undefined> {
    const env = this.envFallback();
    const existing = this.accountStore.listAccounts(env).find((a) => a.id === accountId);
    if (existing?.emailAddress) return existing.emailAddress;
    if (!existing?.configured) return undefined;
    if (this.profileProbeAttempted.has(accountId)) return undefined;

    this.profileProbeAttempted.add(accountId);
    try {
      const creds = this.accountStore.resolveCredentials(accountId, env);
      const probeClient = new GmailClient({
        accessToken: creds.accessToken,
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        refreshToken: creds.refreshToken,
        timeoutMs: 2500,
        fetchImpl: this.fetchImpl,
      });
      const profile = await probeClient.getProfile();
      if (profile.emailAddress) {
        this.accountStore.updateEmailAddress(accountId, profile.emailAddress, env);
        return profile.emailAddress;
      }
    } catch {
      // Non-fatal: profile discovery falls back to account ID until Gmail is reachable
    }
    return undefined;
  }

  private async buildAccountList(): Promise<StudioAccountSummary[]> {
    const env = this.envFallback();
    const initial = this.accountStore.listAccounts(env);
    for (const acc of initial) {
      if (acc.configured && !acc.emailAddress) {
        await this.ensureAccountProfile(acc.id);
      }
    }
    return this.accountStore.listAccounts(env).map((acc) => ({
      ...acc,
      dbPath: this.tenantDbPath(acc.id),
      recordCount: this.store.getStats(acc.id).totalRecorded,
    }));
  }

  private async handleGoogleOAuthCallback(
    _req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
  ): Promise<void> {
    const escHtml = (s: string): string =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    const error = parsedUrl.searchParams.get("error");
    const code = parsedUrl.searchParams.get("code");
    const state = parsedUrl.searchParams.get("state") || "";

    if (error) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#020617;color:#f8fafc;padding:2rem">
        <h2>Authorization Cancelled or Failed</h2><p>${escHtml(error)}</p></body></html>`);
      return;
    }

    const pending = this.pendingOAuthStates.get(state);
    this.pendingOAuthStates.delete(state);
    if (!pending) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#020617;color:#f8fafc;padding:2rem">
        <h2>Invalid or Expired OAuth State</h2>
        <p>Please close this window and click <strong>Add Gmail Account</strong> in Agent Forge Studio again.</p></body></html>`);
      return;
    }

    if (!code) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing authorization code.");
      return;
    }

    const env = this.envFallback();
    if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET not configured.");
      return;
    }

    const fetchFn = this.fetchImpl ?? fetch;
    const tokenRes = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GMAIL_CLIENT_ID,
        client_secret: env.GMAIL_CLIENT_SECRET,
        redirect_uri: pending.redirectUri,
        grant_type: "authorization_code",
      }).toString(),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => tokenRes.statusText);
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#020617;color:#f8fafc;padding:2rem">
        <h2>Token Exchange Failed</h2><pre>${escHtml(errText)}</pre></body></html>`);
      return;
    }

    const tokenData = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
    };

    let emailAddress: string | undefined;
    if (tokenData.access_token) {
      try {
        const profile = await new GmailClient({
          accessToken: tokenData.access_token,
          fetchImpl: this.fetchImpl,
        }).getProfile();
        emailAddress = profile.emailAddress;
      } catch {
        // Proceed with account storage even if profile lookup failed
      }
    }

    const saved = this.accountStore.upsertAccount(
      {
        id: pending.accountId,
        label: pending.label,
        emailAddress,
        refreshToken: tokenData.refresh_token,
        accessToken: tokenData.access_token,
      },
      true,
    );
    // Ensure SQLite DB is initialized for this account
    this.store.getStats(saved.id);

    const payloadJson = JSON.stringify({
      type: "gmail-account-connected",
      accountId: saved.id,
      label: saved.label,
      emailAddress: saved.emailAddress,
    });

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#020617;color:#f8fafc;padding:2rem;text-align:center">
      <h2 style="color:#34d399">Gmail Account Connected!</h2>
      <p>Account: <strong>${escHtml(saved.emailAddress || saved.id)}</strong> (${escHtml(saved.id)})</p>
      <p style="color:#94a3b8;font-size:14px">You can close this window and return to Agent Forge Studio.</p>
      <script>
        if (window.opener) {
          window.opener.postMessage(${payloadJson}, window.location.origin);
          setTimeout(() => window.close(), 1200);
        }
      </script>
    </body></html>`);
  }
}

export function createStudioServer(opts?: StudioServerOptions): StudioServer {
  return new StudioServer(opts);
}

/** One connected SSE client tailing persisted AgentEvents. */
interface SseClient {
  res: ServerResponse;
  tenant: string;
  runId?: string;
  /** Last `run_events` rowid streamed to this client. */
  lastRowid: number;
  lastWriteAt: number;
}
