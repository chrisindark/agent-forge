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
import { redactText } from "../core/redact.js";
import { DEFAULT_USAGE_LIMITS, UsageLedger, type UsageLimits } from "../core/usage-ledger.js";
import { calculateModelCost } from "../core/tracing/cost-calculator.js";
import { AuditLog, type AuditEntry } from "../core/tracing/audit-log.js";
import { RunTracer } from "../core/tracing/run-tracer.js";
import {
  DEFAULT_STUDIO_RATE_LIMITS,
  RateLimiter,
  studioRateLimitAction,
  type RateLimitRule,
  type StudioRateLimitAction,
} from "./rate-limiter.js";
import {
  createStoreEventSink,
  isValidTenantId,
  SqliteTriageStore,
} from "../agents/gmail-assistant/storage/sqlite-store.js";
import { GmailClient, GmailError } from "../tools/gmail/gmail-client.js";
import {
  buildGmailAuthUrl,
  buildTokenExchangeBody,
  createPkcePair,
  resolveGmailRedirectUri,
} from "../tools/gmail/oauth.js";
import { resolveGmailOAuthScopes } from "../tools/gmail/oauth-scopes.js";
import { createApplyLabelTool, createCreateLabelTool } from "../tools/gmail/labels.js";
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
  StudioAuthenticator,
  StudioPrincipal,
  StudioUsageState,
  CleanupRunRequest,
  StudioSchedulerOptions,
  StudioSchedulerStatus,
} from "./types.js";

/** Loopback hostnames Studio may be addressed as (IPv4, IPv6, name). */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Cookie the dashboard sets from `/?token=…` (SSE cannot send headers). */
const AUTH_COOKIE_NAME = "studio_token";

/** Gmail system label IDs that are addressable by name without label lookup. */
const SYSTEM_LABEL_NAMES = new Set(["INBOX", "UNREAD", "STARRED", "IMPORTANT", "SPAM", "TRASH"]);

/** Validates a tenant identifier before it reaches storage-backed routes. */
function parseTenantParam(raw: string | null | undefined): string {
  const tenant = (raw ?? "personal").trim() || "personal";
  if (!isValidTenantId(tenant)) {
    throw new StudioHttpError(400, `Invalid tenant identifier: "${tenant}"`);
  }
  return tenant;
}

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
    readonly retryAfterSec?: number,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "StudioHttpError";
  }
}

interface StudioAuditContext {
  method: string;
  pathname: string;
  ip?: string;
  session?: StudioPrincipal;
  target?: {
    action?: string;
    tenantId?: string;
    accountId?: string;
    reason?: string;
    details?: Record<string, unknown>;
  };
  recorded: boolean;
}

interface RetentionJobResult {
  eventsPruned: number;
  runsPruned: number;
  traceRunsPruned: number;
  eventRetentionDays: number;
  runRetentionDays: number;
  ranAt: string;
}

function clientIp(req: IncomingMessage): string | undefined {
  const addr = req.socket.remoteAddress;
  if (!addr) return undefined;
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

function auditActionForRequest(method: string, pathname: string): string {
  if (pathname === "/auth/google/callback") return "gmail_account.connect";
  if (pathname === "/api/accounts/connect") return "account.connect.start";
  if (pathname === "/api/accounts/select") return "account.select";
  if (
    pathname === "/api/accounts/remove" ||
    (method === "DELETE" && /^\/api\/accounts\/[^/]+$/.test(pathname))
  ) {
    return "gmail_account.disconnect";
  }
  if (pathname === "/api/cleanup/run") return "cleanup.run";
  if (pathname === "/api/triage/approve") return "triage.approve";
  if (pathname === "/api/rollback") return "triage.rollback";
  if (pathname === "/api/triage/orphans/reap") return "triage.orphans.reap";
  if (pathname === "/api/scheduler/start") return "scheduler.start";
  if (pathname === "/api/scheduler/stop") return "scheduler.stop";
  if (pathname === "/api/maintenance/retention") return "maintenance.retention";
  return "http.mutation";
}

function isMutatingRequest(method: string, pathname: string): boolean {
  if (pathname === "/auth/google/callback") return true;
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

export class StudioServer {
  private readonly config: AppConfig;
  private readonly port: number;
  private readonly host: string;
  private readonly dataDir: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly ssePollMs: number;
  private readonly eventRetentionDays: number;
  private readonly runRetentionDays: number;
  private readonly retentionIntervalMs: number;
  private readonly rateLimiter: RateLimiter;
  private readonly rateLimitRules: Record<StudioRateLimitAction, RateLimitRule>;
  private readonly usageLedger: UsageLedger;
  private readonly usageLimits: Required<UsageLimits>;
  /** True when bound to a loopback address: requests must be local too. */
  private readonly localOnly: boolean;
  private readonly maxBodyBytes: number;
  /** When set, every control-plane route requires this bearer token (local-admin mode). */
  private readonly authToken?: string;
  /** Per-request authenticator for public multi-user mode. */
  private readonly authenticator?: StudioAuthenticator;
  /** Explicit OAuth redirect URI; non-loopback hosts must be https://. */
  private readonly configuredRedirectUri?: string;
  private readonly tracer: RunTracer;
  private readonly store: SqliteTriageStore;
  private readonly accountStore: GmailAccountStore;
  private readonly auditLog: AuditLog;
  private server?: Server;
  private actualPort?: number;
  private sseClients = new Set<SseClient>();
  private sseTimer?: NodeJS.Timeout;
  private schedulerTimer?: NodeJS.Timeout;
  private retentionTimer?: NodeJS.Timeout;
  /** Request-scoped audit context (WeakMap keyed by response object). */
  private readonly auditContexts = new WeakMap<ServerResponse, StudioAuditContext>();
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
    {
      accountId?: string;
      label?: string;
      userId?: string;
      redirectUri: string;
      codeVerifier: string;
      createdAt: number;
    }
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
    this.eventRetentionDays = Math.max(0, opts?.eventRetentionDays ?? 30);
    this.runRetentionDays = Math.max(0, opts?.runRetentionDays ?? 90);
    this.retentionIntervalMs = Math.max(0, opts?.retentionIntervalMs ?? 6 * 3_600_000);
    this.localOnly = isLoopbackHostname(this.host);
    this.maxBodyBytes = Math.max(1024, opts?.maxBodyBytes ?? 1024 * 1024);
    this.rateLimiter = new RateLimiter();
    this.rateLimitRules = { ...DEFAULT_STUDIO_RATE_LIMITS };
    for (const [action, rule] of Object.entries(opts?.rateLimits ?? {})) {
      if (rule && typeof rule.limit === "number" && typeof rule.windowMs === "number") {
        this.rateLimitRules[action as StudioRateLimitAction] = {
          limit: Math.max(1, rule.limit),
          windowMs: Math.max(1, rule.windowMs),
        };
      }
    }
    const mergedUsageLimits: Required<UsageLimits> = { ...DEFAULT_USAGE_LIMITS };
    for (const [key, value] of Object.entries(opts?.usageLimits ?? {})) {
      if (typeof value === "number" && value >= 0) {
        mergedUsageLimits[key as keyof UsageLimits] = value;
      }
    }
    this.usageLimits = mergedUsageLimits;
    this.usageLedger = new UsageLedger(resolve(this.dataDir, "usage.json"));
    const authToken = (opts?.authToken ?? this.config.STUDIO_AUTH_TOKEN).trim();
    this.authToken = authToken.length > 0 ? authToken : undefined;
    this.authenticator = opts?.authenticator;

    this.tracer = new RunTracer({
      filePath: resolve(this.dataDir, "runs.jsonl"),
    });

    this.store = new SqliteTriageStore({
      baseDir: this.dataDir,
    });

    this.accountStore = new GmailAccountStore({
      baseDir: this.dataDir,
      encryptionKey: this.config.GMAIL_TOKEN_ENCRYPTION_KEY || undefined,
    });
    const configuredRedirect = (opts?.redirectUri ?? this.config.GMAIL_REDIRECT_URI ?? "").trim();
    if (configuredRedirect) {
      this.configuredRedirectUri = resolveGmailRedirectUri({
        configured: configuredRedirect,
        requiredPath: "/auth/google/callback",
      });
    }
    this.auditLog = new AuditLog(resolve(this.dataDir, "audit.jsonl"));
  }

  async start(): Promise<{ port: number; host: string; url: string }> {
    this.store.init();
    await this.tracer.loadFromFile();

    // Retention is on by default (30d events, 90d runs) and runs immediately
    // on startup plus on the periodic deletion timer below.
    await this.runRetentionJob({ actor: "system", reason: "startup_retention" });
    if (this.retentionIntervalMs > 0 && !this.retentionTimer) {
      this.retentionTimer = setInterval(() => {
        void this.runRetentionJob({ actor: "system", reason: "scheduled_retention" }).catch(
          (err) => {
            console.warn(
              "[Studio Retention Error]:",
              redactText(err instanceof Error ? err.message : String(err)),
            );
          },
        );
      }, this.retentionIntervalMs);
      this.retentionTimer.unref?.();
    }

    return new Promise((resolvePromise, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          const status = err instanceof StudioHttpError ? err.status : 500;
          const message = redactText(err instanceof Error ? err.message : String(err));
          this.recordAutoAudit(res, status, { error: message });
          // Client errors (bad origin, oversized body, malformed JSON) are
          // expected traffic; only unexpected failures deserve a stack trace.
          if (status >= 500) {
            console.error("[Studio Server Error]:", message);
          }
          if (!res.headersSent) {
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (status === 401) headers["WWW-Authenticate"] = `Bearer realm="agent-forge-studio"`;
            if (err instanceof StudioHttpError && err.retryAfterSec) {
              headers["Retry-After"] = String(err.retryAfterSec);
            }
            res.writeHead(status, headers);
            res.end(
              JSON.stringify({
                ...(err instanceof StudioHttpError && err.body ? err.body : {}),
                error: message,
              }),
            );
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
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = undefined;
    }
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

    // 1. Static HTML Dashboard (no data; stays open)
    if (method === "GET" && pathname === "/") {
      const html = renderStudioHtml();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // Request-scoped audit context + per-IP rate limiting (auth/connect abuse
    // guard) for every non-static request.
    const action = studioRateLimitAction(method, pathname);
    const ip = clientIp(req);
    const auditCtx: StudioAuditContext = { method, pathname, ip, recorded: false };
    this.auditContexts.set(res, auditCtx);
    this.enforceRateLimit(`ip:${ip ?? "unknown"}:${action}`, action);

    // 1a. Google OAuth2 callback for adding additional Gmail accounts via Studio.
    // Reached by browser navigation, so auth is bound to the single-use
    // `state` minted by an already-authenticated `/api/accounts/connect` call.
    if (method === "GET" && pathname === "/auth/google/callback") {
      await this.handleGoogleOAuthCallback(req, res, parsedUrl);
      return;
    }

    // Every remaining route requires an authenticated principal. Tenant access
    // is derived from / checked against this principal, never trusted from the
    // client-supplied tenantId/accountId.
    this.enforceRateLimit(`ip:${ip ?? "unknown"}:auth`, "auth");
    const session = await this.authenticateRequest(req);
    auditCtx.session = session;
    this.enforceRateLimit(`user:${session.userId}:${action}`, action);

    // 2. GET /api/status
    if (method === "GET" && pathname === "/api/status") {
      const env = this.envFallback();
      const globalActive = this.accountStore.getActiveAccountId(env);
      const activeAccountId = this.canAccessTenant(session, globalActive)
        ? globalActive
        : this.defaultTenantForSession(session);
      await this.ensureAccountProfile(activeAccountId);
      const accounts = this.accountStore
        .listAccounts(env)
        .filter((acc) => this.canAccessTenant(session, acc.id));
      const activeAccount = accounts.find((a) => a.id === activeAccountId);

      const status: StudioStatusResponse = {
        ok: true,
        version: "0.1.0",
        provider: this.config.AGENT_PROVIDER,
        model: this.config.AGENT_MODEL,
        llmBaseUrl: this.config.LLM_BASE_URL,
        llmConfigured: Boolean(this.config.LLM_BASE_URL),
        gmailConfigured: Boolean(activeAccount?.configured),
        oauthClientConfigured: Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
        activeAccountId,
        activeAccountLabel: activeAccount?.label ?? activeAccountId,
        activeEmailAddress: activeAccount?.emailAddress,
        accountCount: accounts.length,
        dataDir: session.isAdmin ? this.dataDir : "",
        usage: this.usageState(session.userId),
      };

      this.sendJson(res, 200, status);
      return;
    }

    // 2.1 GET /api/usage — current user's daily/monthly usage and budget state
    if (method === "GET" && pathname === "/api/usage") {
      this.sendJson(res, 200, { ok: true, ...this.usageState(session.userId) });
      return;
    }

    // 2a. GET /api/accounts — list authorized Gmail accounts (tokens stripped)
    if (method === "GET" && pathname === "/api/accounts") {
      const env = this.envFallback();
      const accounts = await this.buildAccountList(session);
      const globalActive = this.accountStore.getActiveAccountId(env);
      const activeAccountId = this.canAccessTenant(session, globalActive)
        ? globalActive
        : this.defaultTenantForSession(session);
      this.sendJson(res, 200, {
        activeAccountId,
        oauthClientConfigured: Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
        accounts,
      });
      return;
    }

    // 2b. POST /api/accounts/select — switch active Gmail account
    if (method === "POST" && pathname === "/api/accounts/select") {
      const body = ((await this.readJsonBody(req)) ?? {}) as {
        accountId?: string;
        reason?: string;
      };
      if (!body.accountId || !body.accountId.trim()) {
        this.sendJson(res, 400, { ok: false, error: "accountId is required." });
        return;
      }
      const env = this.envFallback();
      const targetId = this.accountStore.resolveAccountId(body.accountId, env);
      this.assertTenantAuthorized(session, targetId);
      this.setAuditTarget(res, {
        tenantId: targetId,
        accountId: targetId,
        reason: body.reason,
        details: { operation: "select_account" },
      });
      this.enforceAccountRateLimit(targetId, "accounts");
      const selected = this.accountStore.setActiveAccount(targetId, env);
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
      const body = ((await this.readJsonBody(req)) ?? {}) as {
        accountId?: string;
        label?: string;
        reason?: string;
      };
      const env = this.envFallback();

      let targetAccountId: string | undefined;
      if (body.accountId?.trim()) {
        const resolved = this.accountStore.resolveAccountId(body.accountId, env);
        this.assertTenantAuthorized(session, resolved);
        targetAccountId = resolved;
      } else if (session.tenantIds !== "*") {
        targetAccountId = this.defaultTenantForSession(session);
      }
      this.setAuditTarget(res, {
        tenantId: targetAccountId,
        accountId: targetAccountId,
        reason: body.reason,
        details: { label: body.label },
      });
      if (targetAccountId) this.enforceAccountRateLimit(targetAccountId, "connect");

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

      let redirectUri: string;
      try {
        redirectUri = resolveGmailRedirectUri({
          configured: this.configuredRedirectUri,
          defaultLocal: `http://localhost:${this.actualPort ?? this.port}/auth/google/callback`,
          requireConfigured: !this.localOnly,
          requiredPath: "/auth/google/callback",
        });
      } catch (err) {
        this.sendJson(res, 400, {
          ok: false,
          error: redactText(err instanceof Error ? err.message : String(err)),
        });
        return;
      }

      const state = randomUUID();
      const pkce = createPkcePair();
      this.pendingOAuthStates.set(state, {
        accountId: targetAccountId,
        label: body.label?.trim() || undefined,
        userId: session.userId,
        redirectUri,
        codeVerifier: pkce.verifier,
        createdAt: now,
      });

      const authUrl = buildGmailAuthUrl({
        clientId: env.GMAIL_CLIENT_ID,
        redirectUri,
        state,
        pkce,
        scopes: resolveGmailOAuthScopes(this.config.GMAIL_OAUTH_SCOPE_PROFILE),
      });

      this.sendJson(res, 200, {
        ok: true,
        authUrl,
        redirectUri,
        scopeProfile: this.config.GMAIL_OAUTH_SCOPE_PROFILE,
      });
      return;
    }

    // 2d. POST /api/accounts/remove or DELETE /api/accounts/:id — disconnect
    if (method === "POST" && pathname === "/api/accounts/remove") {
      const body = ((await this.readJsonBody(req)) ?? {}) as {
        accountId?: string;
        reason?: string;
      };
      const accountId = body.accountId?.trim();
      if (!accountId) {
        this.sendJson(res, 400, { ok: false, error: "accountId is required." });
        return;
      }
      const targetId = parseTenantParam(accountId);
      this.assertTenantAuthorized(session, targetId);
      this.setAuditTarget(res, { tenantId: targetId, accountId: targetId, reason: body.reason });
      this.enforceAccountRateLimit(targetId, "accounts");
      await this.handleDisconnectAccount(session, targetId, res);
      return;
    }

    const deleteAccountMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (method === "DELETE" && deleteAccountMatch) {
      const accountId = parseTenantParam(decodeURIComponent(deleteAccountMatch[1]!));
      this.assertTenantAuthorized(session, accountId);
      this.setAuditTarget(res, { tenantId: accountId, accountId });
      this.enforceAccountRateLimit(accountId, "accounts");
      await this.handleDisconnectAccount(session, accountId, res);
      return;
    }

    // 3. GET /api/tenants (backward-compatible alias enriched with account metadata)
    if (method === "GET" && pathname === "/api/tenants") {
      const accounts = await this.buildAccountList(session);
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
      const tenant = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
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
      const tenant = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
      const stats = this.store.getStats(tenant);
      this.sendJson(res, 200, { tenant, stats });
      return;
    }

    // 6. GET /api/runs (global trace index; local-admin only)
    if (method === "GET" && pathname === "/api/runs") {
      this.assertAdmin(session, "run traces");
      const agent = parsedUrl.searchParams.get("agent") || undefined;
      const statusParam = parsedUrl.searchParams.get("status");
      const status = statusParam === "ok" || statusParam === "failed" ? statusParam : undefined;
      const limit = parseInt(parsedUrl.searchParams.get("limit") || "50", 10);

      const runs = await this.tracer.listRuns({ agent, status, limit });
      this.sendJson(res, 200, { runs });
      return;
    }

    // 7. GET /api/runs/:runId (global trace record; local-admin only)
    if (method === "GET" && pathname.startsWith("/api/runs/")) {
      this.assertAdmin(session, "run traces");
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
      const body = ((await this.readJsonBody(req)) ?? {}) as CleanupRunRequest;
      const tenantId = this.resolveBodyTenant(session, body.accountId || body.tenantId);
      const batchSize = Math.max(1, Math.min(body.batchSize || 10, 50));
      const maxTotalMessages = body.maxTotalMessages || 10;
      const query = body.query || "label:INBOX";
      const dryRun = body.dryRun ?? true;
      const resume = body.resume ?? true;
      const delayMs = body.delayMs ?? 200;
      const allowArchiving = body.allowArchiving ?? false;

      this.setAuditTarget(res, {
        action: "cleanup.run",
        tenantId,
        accountId: tenantId,
        reason: body.reason,
        details: { dryRun, batchSize, maxTotalMessages, query, resume, allowArchiving },
      });
      if (this.config.GMAIL_OAUTH_SCOPE_PROFILE === "readonly" && !dryRun) {
        this.sendJson(res, 400, {
          ok: false,
          error:
            "GMAIL_OAUTH_SCOPE_PROFILE=readonly disables non-dry-run cleanup. Set the profile to modify and reconnect the account to enable Gmail changes.",
        });
        return;
      }
      this.enforceAccountRateLimit(tenantId, "cleanup");
      // Hard stop before spending any tokens/Gmail calls if the user's budget is exhausted.
      this.enforceBudgetOrThrow(session.userId);

      const { agent, creds } = this.createAgentForAccount(tenantId, session.userId);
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
              onUsage: async (usage) => {
                const costUsd = calculateModelCost(this.config.AGENT_MODEL, usage);
                this.usageLedger.add(session.userId, {
                  llmTokens: usage.total_tokens,
                  costUsd,
                  tenantId,
                });
              },
              checkBudget: () => {
                const check = this.usageLedger.checkLimits(session.userId, this.usageLimits);
                return check.allowed ? undefined : check.error;
              },
            },
          ),
        );

        this.audit(res, "cleanup.run", {
          result: report.ok ? "ok" : "error",
          tenantId,
          accountId: tenantId,
          reason: body.reason ?? "operator_requested",
          dryRun,
          batchSize,
          maxTotalMessages,
          query,
          runId: report.runId,
          processed: report.totalProcessed,
          scanned: report.totalScanned,
          skipped: report.totalSkipped,
          tokens: report.usage.total_tokens,
          ...(report.error ? { error: redactText(report.error) } : {}),
        });
        this.sendJson(res, 200, { ok: report.ok, report });
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: redactText(err instanceof Error ? err.message : String(err)),
        });
      } finally {
        this.activeRuns.delete(tenantId);
      }
      return;
    }

    // 9. GET /api/triage/runs
    if (method === "GET" && pathname === "/api/triage/runs") {
      const tenantId = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
      const limit = parseInt(parsedUrl.searchParams.get("limit") || "50", 10);
      const runs = this.store.listRuns ? this.store.listRuns(tenantId, limit) : [];
      this.sendJson(res, 200, { tenant: tenantId, runs });
      return;
    }

    // 9a. GET /api/triage/runs/:runId — persisted run summary
    const triageRunMatch = pathname.match(/^\/api\/triage\/runs\/([^/]+)$/);
    if (method === "GET" && triageRunMatch) {
      const tenantId = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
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
      const tenantId = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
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
      this.handleEventsStream(req, res, parsedUrl, session);
      return;
    }

    // 9d. GET /api/triage/orphans — runs stuck in "running" past the cutoff
    if (method === "GET" && pathname === "/api/triage/orphans") {
      this.handleListOrphans(res, parsedUrl, session);
      return;
    }

    // 9e. POST /api/triage/orphans/reap — mark stale running runs as failed
    if (method === "POST" && pathname === "/api/triage/orphans/reap") {
      const body = (await this.readJsonBody(req)) as unknown;
      this.handleReapOrphans(res, body, session);
      return;
    }

    // 10. POST /api/rollback
    if (method === "POST" && pathname === "/api/rollback") {
      const body = ((await this.readJsonBody(req)) ?? {}) as {
        accountId?: string;
        tenantId?: string;
        runId?: string;
        messageId?: string;
        reason?: string;
      };
      const tenantId = this.resolveBodyTenant(session, body.accountId || body.tenantId);
      this.setAuditTarget(res, {
        action: "triage.rollback",
        tenantId,
        accountId: tenantId,
        reason: body.reason,
        details: { runId: body.runId, messageId: body.messageId },
      });
      if (this.config.GMAIL_OAUTH_SCOPE_PROFILE === "readonly") {
        this.sendJson(res, 400, {
          ok: false,
          error:
            "GMAIL_OAUTH_SCOPE_PROFILE=readonly disables rollback mutations. Set the profile to modify and reconnect the account.",
        });
        return;
      }
      this.enforceAccountRateLimit(tenantId, "rollback");
      this.enforceBudgetOrThrow(session.userId);
      const { agent } = this.createAgentForAccount(tenantId, session.userId);

      // Explicit local operator action: the rollback button is the approval.
      const rollbackOpts = { approvalHandler: async () => true };
      try {
        if (body.runId) {
          const result = await agent.rollbackRun(tenantId, body.runId, this.store, rollbackOpts);
          this.audit(res, "triage.rollback", {
            result: result.totalFailed === 0 ? "ok" : "error",
            tenantId,
            accountId: tenantId,
            reason: body.reason ?? "operator_requested",
            runId: body.runId,
            rolledBack: result.totalRolledBack,
            failed: result.totalFailed,
          });
          this.sendJson(res, 200, { ok: true, result });
          return;
        } else if (body.messageId) {
          const result = await agent.rollbackEmail(
            tenantId,
            body.messageId,
            this.store,
            rollbackOpts,
          );
          this.audit(res, "triage.rollback", {
            result: result.success ? "ok" : "error",
            tenantId,
            accountId: tenantId,
            reason: body.reason ?? "operator_requested",
            messageId: body.messageId,
            ...(result.error ? { error: redactText(result.error) } : {}),
          });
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
          error: redactText(err instanceof Error ? err.message : String(err)),
        });
        return;
      }
    }

    // 11. POST /api/triage/approve — Human-in-the-Loop single action approval
    if (method === "POST" && pathname === "/api/triage/approve") {
      await this.handleApproveAction(req, res, session);
      return;
    }

    // 12. Scheduler endpoints (process-global loop; local-admin only)
    if (method === "GET" && pathname === "/api/scheduler") {
      this.assertAdmin(session, "the scheduler");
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
      this.assertAdmin(session, "the scheduler");
      const body = ((await this.readJsonBody(req)) ?? {}) as StudioSchedulerOptions;
      const tenantId = this.resolveBodyTenant(session, body.accountId || body.tenantId);
      this.setAuditTarget(res, {
        action: "scheduler.start",
        tenantId,
        accountId: tenantId,
        reason: body.reason,
        details: {
          intervalMinutes: body.intervalMinutes,
          schedule: body.schedule,
          dryRun: body.dryRun,
          allowArchiving: body.allowArchiving,
        },
      });
      const effectiveSchedulerDryRun = body.dryRun ?? this.schedulerStatus.dryRun;
      if (this.config.GMAIL_OAUTH_SCOPE_PROFILE === "readonly" && !effectiveSchedulerDryRun) {
        this.sendJson(res, 400, {
          ok: false,
          error:
            "GMAIL_OAUTH_SCOPE_PROFILE=readonly disables non-dry-run scheduler mutations. Set the profile to modify and reconnect the account.",
        });
        return;
      }
      this.enforceAccountRateLimit(tenantId, "scheduler");
      try {
        const status = this.startScheduler({ ...body, tenantId, accountId: tenantId });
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
      this.assertAdmin(session, "the scheduler");
      this.setAuditTarget(res, {
        action: "scheduler.stop",
        tenantId: this.schedulerStatus.tenantId,
        accountId: this.schedulerStatus.accountId,
      });
      const status = this.stopScheduler();
      this.sendJson(res, 200, { ok: true, status });
      return;
    }

    // 13. POST /api/maintenance/retention — run the deletion job on demand (admin)
    if (method === "POST" && pathname === "/api/maintenance/retention") {
      const body = ((await this.readJsonBody(req)) ?? {}) as { reason?: string };
      this.setAuditTarget(res, { reason: body.reason });
      this.assertAdmin(session, "retention maintenance");
      const result = await this.runRetentionJob({ audit: false });
      this.audit(res, "maintenance.retention", {
        result: "ok",
        reason: body.reason ?? "operator_requested",
        ...result,
      });
      this.sendJson(res, 200, { ok: true, result });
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

  private async runRetentionJob(opts?: {
    actor?: string;
    reason?: string;
    audit?: boolean;
  }): Promise<RetentionJobResult> {
    const now = new Date();
    let eventsPruned = 0;
    let runsPruned = 0;
    let traceRunsPruned = 0;
    const tenantIds = this.discoverTenantIds();

    if (this.eventRetentionDays > 0) {
      const cutoff = new Date(now.getTime() - this.eventRetentionDays * 86_400_000).toISOString();
      for (const tenantId of tenantIds) {
        try {
          eventsPruned += this.store.pruneEvents(tenantId, cutoff);
        } catch {
          // Per-tenant retention failure never blocks the rest of the job.
        }
      }
    }
    if (this.runRetentionDays > 0) {
      const cutoff = new Date(now.getTime() - this.runRetentionDays * 86_400_000).toISOString();
      for (const tenantId of tenantIds) {
        try {
          runsPruned += this.store.pruneRuns(tenantId, cutoff);
        } catch {
          // Per-tenant retention failure never blocks the rest of the job.
        }
      }
      traceRunsPruned = await this.tracer.pruneOlderThan(cutoff);
    }

    const result: RetentionJobResult = {
      eventsPruned,
      runsPruned,
      traceRunsPruned,
      eventRetentionDays: this.eventRetentionDays,
      runRetentionDays: this.runRetentionDays,
      ranAt: now.toISOString(),
    };
    const totalPruned = eventsPruned + runsPruned + traceRunsPruned;
    if (opts?.audit !== false && totalPruned > 0) {
      this.auditLog.record({
        action: "maintenance.retention",
        actor: opts?.actor ?? "system",
        reason: opts?.reason ?? "scheduled_retention",
        result: "ok",
        ...result,
      });
    }
    return result;
  }

  private enforceRateLimit(key: string, action: StudioRateLimitAction): void {
    const rule = this.rateLimitRules[action];
    const result = this.rateLimiter.consume(key, rule);
    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
      throw new StudioHttpError(
        429,
        `Rate limit exceeded for ${action}. Retry after ${retryAfterSec}s.`,
        retryAfterSec,
      );
    }
  }

  private enforceAccountRateLimit(tenantId: string, action: StudioRateLimitAction): void {
    this.enforceRateLimit(`account:${tenantId}:${action}`, action);
  }

  private setAuditTarget(
    res: ServerResponse,
    patch: {
      action?: string;
      tenantId?: string;
      accountId?: string;
      reason?: string;
      details?: Record<string, unknown>;
    },
  ): void {
    const ctx = this.auditContexts.get(res);
    if (!ctx) return;
    const target = (ctx.target ??= {});
    if (patch.action) target.action = patch.action;
    if (patch.tenantId) target.tenantId = patch.tenantId;
    if (patch.accountId) target.accountId = patch.accountId;
    if (patch.reason !== undefined) target.reason = patch.reason;
    if (patch.details) target.details = { ...(target.details ?? {}), ...patch.details };
  }

  /** Explicitly records one audit entry for the current request and marks it recorded. */
  private audit(
    res: ServerResponse,
    action: string,
    entry: Omit<AuditEntry, "ts" | "action" | "actor"> & { actor?: string },
  ): AuditEntry {
    const ctx = this.auditContexts.get(res);
    const ts = new Date().toISOString();
    const { reason: entryReason, ...rest } = entry;
    const reason =
      typeof entryReason === "string" ? entryReason : (ctx?.target?.reason ?? "operator_requested");
    const safe = this.auditLog.record({
      ts,
      action,
      actor: entry.actor ?? ctx?.session?.userId ?? "anonymous",
      ...(ctx?.ip ? { ip: ctx.ip } : {}),
      ...(ctx?.target?.tenantId ? { tenantId: ctx.target.tenantId } : {}),
      ...(ctx?.target?.accountId ? { accountId: ctx.target.accountId } : {}),
      ...(ctx?.target?.details ?? {}),
      ...rest,
      reason,
    });
    if (ctx) ctx.recorded = true;
    return safe;
  }

  private recordAutoAudit(res: ServerResponse, status: number, data?: unknown): void {
    const ctx = this.auditContexts.get(res);
    if (!ctx || ctx.recorded || !isMutatingRequest(ctx.method, ctx.pathname)) return;
    ctx.recorded = true;
    const result =
      status < 400
        ? "ok"
        : status === 429
          ? "rate_limited"
          : status === 401 || status === 403
            ? "denied"
            : "error";
    const action = ctx.target?.action ?? auditActionForRequest(ctx.method, ctx.pathname);
    const errorMessage =
      data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
        ? redactText((data as { error: string }).error)
        : undefined;
    this.auditLog.record({
      action,
      actor: ctx.session?.userId ?? "anonymous",
      ...(ctx.ip ? { ip: ctx.ip } : {}),
      ...(ctx.target?.tenantId ? { tenantId: ctx.target.tenantId } : {}),
      ...(ctx.target?.accountId ? { accountId: ctx.target.accountId } : {}),
      reason: ctx.target?.reason ?? "operator_requested",
      result,
      status,
      ...(ctx.target?.details ?? {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    });
  }

  private usageState(userId: string): StudioUsageState {
    const check = this.usageLedger.checkLimits(userId, this.usageLimits);
    return {
      ...check.snapshot,
      limits: this.usageLimits,
      allowed: check.allowed,
      violations: check.violations,
    };
  }

  private enforceBudgetOrThrow(userId: string): void {
    const check = this.usageLedger.checkLimits(userId, this.usageLimits);
    if (check.allowed) return;
    const snapshot = check.snapshot;
    throw new StudioHttpError(402, check.error ?? "Usage budget exceeded.", undefined, {
      ok: false,
      code: "budget_exceeded",
      userId,
      usage: {
        day: snapshot.day,
        month: snapshot.month,
        daily: snapshot.daily,
        monthly: snapshot.monthly,
      },
      limits: this.usageLimits,
      violations: check.violations,
    });
  }

  private guardGmailQuota(userId: string): void {
    const check = this.usageLedger.checkLimits(userId, this.usageLimits);
    if (!check.allowed) {
      throw new GmailError(
        429,
        `${check.error ?? "Usage budget exceeded."} (Gmail request blocked)`,
        true,
      );
    }
    this.usageLedger.add(userId, { gmailCalls: 1 });
  }

  /**
   * Resolves the authenticated principal for a request.
   *
   * - With `StudioAuthenticator` (public/multi-user mode): the authenticator
   *   returns the user identity and its authorized tenant IDs; a missing
   *   principal yields `401`.
   * - Without it, only loopback local-admin mode is allowed: the optional
   *   shared token (bearer or `studio_token` cookie) gates access to a single
   *   wildcard local-admin principal. Non-loopback binds fail closed and
   *   require the per-user authenticator.
   */
  private async authenticateRequest(req: IncomingMessage): Promise<StudioPrincipal> {
    if (this.authenticator) {
      let principal: StudioPrincipal | undefined;
      try {
        principal = await this.authenticator(req);
      } catch {
        principal = undefined;
      }
      if (!principal || typeof principal.userId !== "string" || !principal.userId.trim()) {
        throw new StudioHttpError(401, "Studio session is missing or invalid.");
      }
      if (principal.tenantIds !== "*" && principal.tenantIds.length === 0) {
        throw new StudioHttpError(403, "Studio session is not authorized for any tenant.");
      }
      if (principal.tenantIds === "*" && principal.isAdmin !== true) {
        throw new StudioHttpError(
          403,
          'Wildcard tenant scope ("*") is reserved for local-admin sessions.',
        );
      }
      return principal;
    }

    if (!this.localOnly) {
      throw new StudioHttpError(
        401,
        "Public Studio requires a per-user authenticator; shared-token mode is local-admin only.",
      );
    }

    if (this.authToken) {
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

    return { userId: "local-admin", tenantIds: "*", isAdmin: true };
  }

  private canAccessTenant(session: StudioPrincipal, tenantId: string): boolean {
    return session.tenantIds === "*" || session.tenantIds.includes(tenantId);
  }

  private assertTenantAuthorized(session: StudioPrincipal, tenantId: string): void {
    if (!this.canAccessTenant(session, tenantId)) {
      throw new StudioHttpError(
        403,
        `Forbidden: session "${session.userId}" may not access tenant "${tenantId}".`,
      );
    }
  }

  private assertAdmin(session: StudioPrincipal, resource: string): void {
    if (session.tenantIds !== "*" || session.isAdmin !== true) {
      throw new StudioHttpError(403, `Forbidden: ${resource} requires a local-admin session.`);
    }
  }

  /** Default tenant for a session when the request omitted a tenant selector. */
  private defaultTenantForSession(session: StudioPrincipal): string {
    if (session.tenantIds === "*") return "personal";
    const first = session.tenantIds[0];
    if (!first) {
      throw new StudioHttpError(403, "Studio session is not authorized for any tenant.");
    }
    const tenant = parseTenantParam(first);
    this.assertTenantAuthorized(session, tenant);
    return tenant;
  }

  /**
   * Resolves a tenant query/body id and authorizes it against the session.
   * Client-supplied ids are only a selector — never an authorization grant.
   */
  private resolveQueryTenant(session: StudioPrincipal, raw: string | null | undefined): string {
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      const tenant = parseTenantParam(String(raw));
      this.assertTenantAuthorized(session, tenant);
      return tenant;
    }
    return this.defaultTenantForSession(session);
  }

  /**
   * Resolves an account/tenant reference from a request body (id or email) and
   * authorizes it against the session. Missing values fall back to the
   * local-admin active account or the session's primary tenant.
   */
  private resolveBodyTenant(session: StudioPrincipal, raw: string | null | undefined): string {
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      const resolved = this.accountStore.resolveAccountId(String(raw), this.envFallback());
      this.assertTenantAuthorized(session, resolved);
      return resolved;
    }
    if (session.tenantIds === "*") {
      const active = parseTenantParam(this.accountStore.getActiveAccountId(this.envFallback()));
      this.assertTenantAuthorized(session, active);
      return active;
    }
    return this.defaultTenantForSession(session);
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    this.recordAutoAudit(res, status, data);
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
  private handleListOrphans(res: ServerResponse, parsedUrl: URL, session: StudioPrincipal): void {
    const tenantId = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
    const olderThanIso = this.olderThanIsoFromHours(parsedUrl.searchParams.get("olderThanHours"));
    const runs = this.store.listOrphanRuns(tenantId, olderThanIso);
    this.sendJson(res, 200, { tenant: tenantId, olderThanIso, runs });
  }

  /**
   * Reaps orphans: marks stale `running` runs as `failed` with
   * `errorKind: "orphaned"` and returns them in their new state.
   */
  private handleReapOrphans(res: ServerResponse, body: unknown, session: StudioPrincipal): void {
    const opts = (body ?? {}) as { tenantId?: string; olderThanHours?: number; reason?: string };
    const tenantId = this.resolveQueryTenant(
      session,
      typeof opts.tenantId === "string" ? opts.tenantId : null,
    );
    this.setAuditTarget(res, {
      action: "triage.orphans.reap",
      tenantId,
      accountId: tenantId,
      reason: opts.reason,
      details: { olderThanHours: opts.olderThanHours ?? 6 },
    });
    this.enforceAccountRateLimit(tenantId, "reap");
    const olderThanIso = this.olderThanIsoFromHours(
      opts.olderThanHours === undefined ? null : String(opts.olderThanHours),
    );
    const reaped = this.store.reapOrphanRuns(tenantId, olderThanIso);
    this.audit(res, "triage.orphans.reap", {
      result: "ok",
      status: 200,
      tenantId,
      accountId: tenantId,
      reason: opts.reason ?? "operator_requested",
      reaped: reaped.map((r) => r.runId),
    });
    this.sendJson(res, 200, { ok: true, tenant: tenantId, olderThanIso, reaped });
  }

  /**
   * Starts the autonomous runner. Pass either `intervalMinutes` (fixed delay,
   * the default) or `schedule` (a five-field cron expression in local time).
   * Throws {@link InvalidCronExpressionError} for a malformed `schedule`, or
   * when a cron expression can never fire.
   */
  startScheduler(opts?: StudioSchedulerOptions): StudioSchedulerStatus {
    if (
      this.config.GMAIL_OAUTH_SCOPE_PROFILE === "readonly" &&
      (opts?.dryRun ?? this.schedulerStatus.dryRun) === false
    ) {
      throw new Error(
        "GMAIL_OAUTH_SCOPE_PROFILE=readonly disables non-dry-run scheduler mutations.",
      );
    }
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
          console.error(
            "[Studio Scheduler Error]:",
            redactText(err instanceof Error ? err.message : String(err)),
          );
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
          console.error(
            "[Studio Scheduler Error]:",
            redactText(err instanceof Error ? err.message : String(err)),
          );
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
    const scheduledUserId = "local-admin";
    const { agent, creds } = this.createAgentForAccount(tenantId, scheduledUserId);
    if (creds.emailAddress) {
      this.schedulerStatus.emailAddress = creds.emailAddress;
    }
    const traceSink = this.tracer.createSink(`scheduler-${Date.now()}`);

    try {
      const preBudget = this.usageLedger.checkLimits(scheduledUserId, this.usageLimits);
      if (!preBudget.allowed) {
        this.schedulerStatus.lastError = preBudget.error;
        this.auditLog.record({
          action: "scheduler.run",
          actor: scheduledUserId,
          tenantId,
          accountId: tenantId,
          reason: "usage_budget_exceeded",
          result: "denied",
          error: redactText(preBudget.error ?? "Usage budget exceeded"),
        });
        return;
      }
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
          onUsage: async (usage) => {
            const costUsd = calculateModelCost(this.config.AGENT_MODEL, usage);
            this.usageLedger.add(scheduledUserId, {
              llmTokens: usage.total_tokens,
              costUsd,
              tenantId,
            });
          },
          checkBudget: () => {
            const check = this.usageLedger.checkLimits(scheduledUserId, this.usageLimits);
            return check.allowed ? undefined : check.error;
          },
        },
      );
      this.schedulerStatus.lastReport = report;
      this.schedulerStatus.lastError = report.ok
        ? undefined
        : (report.error ?? "Scheduled cleanup failed");
    } catch (err) {
      this.schedulerStatus.lastError = redactText(err instanceof Error ? err.message : String(err));
    } finally {
      this.activeRuns.delete(tenantId);
    }
  }

  private async handleApproveAction(
    req: IncomingMessage,
    res: ServerResponse,
    session: StudioPrincipal,
  ): Promise<void> {
    const body = ((await this.readJsonBody(req)) ?? {}) as {
      accountId?: string;
      tenantId?: string;
      messageId?: string;
      reason?: string;
    };
    const tenantId = this.resolveBodyTenant(session, body.accountId || body.tenantId);
    const messageId = body.messageId;

    this.setAuditTarget(res, {
      action: "triage.approve",
      tenantId,
      accountId: tenantId,
      reason: body.reason,
      details: { messageId },
    });
    if (!messageId) {
      this.sendJson(res, 400, { ok: false, error: "Must provide messageId to approve." });
      return;
    }
    if (this.config.GMAIL_OAUTH_SCOPE_PROFILE === "readonly") {
      this.sendJson(res, 400, {
        ok: false,
        error:
          "GMAIL_OAUTH_SCOPE_PROFILE=readonly disables action approval. Set the profile to modify and reconnect the account.",
      });
      return;
    }
    this.enforceAccountRateLimit(tenantId, "approve");
    this.enforceBudgetOrThrow(session.userId);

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

    const { client: gmailClient } = this.createGmailClientForAccount(tenantId, session.userId);

    const labelManager = new LabelManager(gmailClient);
    await labelManager.loadLabels().catch(() => {});

    // Apply the action that was proposed and recorded during the dry run.
    // `retainedInInbox` only describes the policy decision (and is false for
    // archive candidates even when archiving was not opted in); the concrete
    // label removals are persisted in `record.labelsRemoved`.
    const labelsToApply = record.labelsApplied || [];
    const labelsToRemove = record.labelsRemoved ?? [];

    const resolveIds = async (
      names: string[],
      autoCreate: boolean,
    ): Promise<{ ids: string[]; failed?: ToolOutcome }> => {
      const ids: string[] = [];
      for (const name of names) {
        const upper = name.toUpperCase();
        let id = labelManager.getLabelId(name);
        if (!id && SYSTEM_LABEL_NAMES.has(upper)) id = upper;
        if (!id && autoCreate) {
          const outcome = await this.runApprovedLabelCreation(
            gmailClient,
            tenantId,
            messageId,
            name,
          );
          if (!outcome.ok) return { ids, failed: outcome };
          await labelManager.loadLabels(undefined, true).catch(() => {});
          const result = outcome.result as { id?: string } | null;
          id = labelManager.getLabelId(name) ?? result?.id;
        }
        if (id) ids.push(id);
      }
      return { ids };
    };

    const addResolved = await resolveIds(labelsToApply, true);
    if (addResolved.failed) {
      this.sendToolOutcomeError(res, addResolved.failed);
      return;
    }
    const removeResolved = await resolveIds(labelsToRemove, false);
    if (removeResolved.failed) {
      this.sendToolOutcomeError(res, removeResolved.failed);
      return;
    }
    const addLabelIds = addResolved.ids;
    const removeLabelIds = removeResolved.ids;

    try {
      if (addLabelIds.length > 0 || removeLabelIds.length > 0) {
        const outcome = await this.runApprovedMutation(gmailClient, tenantId, messageId, {
          addLabelIds,
          removeLabelIds,
        });
        if (!outcome.ok) {
          this.sendToolOutcomeError(res, outcome);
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
        error: redactText(err instanceof Error ? err.message : String(err)),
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

  private sendToolOutcomeError(res: ServerResponse, outcome: ToolOutcome): void {
    const code = outcome.error?.code;
    const status = code === "approval_rejected" ? 409 : code === "timeout" ? 504 : 500;
    this.sendJson(res, status, {
      ok: false,
      error: redactText(outcome.error?.message ?? "Approved action failed."),
      code,
    });
  }

  /**
   * Creates a missing label as part of an approved action, through the same
   * ToolExecutor gate as `apply_label` (budget, timeout, pending-record re-check).
   */
  private async runApprovedLabelCreation(
    gmailClient: GmailClient,
    tenantId: string,
    messageId: string,
    name: string,
  ): Promise<ToolOutcome> {
    const registry = new ToolRegistry().register(createCreateLabelTool(gmailClient));
    const executor = new ToolExecutor(registry, {
      defaultTimeoutMs: this.config.TOOL_TIMEOUT_MS,
      mutationBudget: 1,
      approvalHandler: () => this.store.getRecord(tenantId, messageId)?.status === "dry_run",
    });

    const call: ToolCall = {
      id: `studio-create-label-${randomUUID()}`,
      type: "function",
      function: {
        name: "create_label",
        arguments: JSON.stringify({ name }),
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
  private handleEventsStream(
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
    session: StudioPrincipal,
  ): void {
    const tenant = this.resolveQueryTenant(session, parsedUrl.searchParams.get("tenant"));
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

  /**
   * Full disconnect: revoke the OAuth grant (best-effort), delete the stored
   * credentials, purge the tenant database (records, runs, checkpoints,
   * persisted events), drop cached profile/SSE state, and write an audit record.
   */
  private async handleDisconnectAccount(
    session: StudioPrincipal,
    accountId: string,
    res: ServerResponse,
  ): Promise<void> {
    if (this.activeRuns.has(accountId)) {
      this.sendJson(res, 409, {
        ok: false,
        error: `Cannot disconnect account "${accountId}" while a cleanup run is in progress.`,
      });
      return;
    }
    if (this.schedulerStatus.running && this.schedulerStatus.tenantId === accountId) {
      this.sendJson(res, 409, {
        ok: false,
        error: `Stop the scheduler for account "${accountId}" before disconnecting it.`,
      });
      return;
    }

    const env = this.envFallback();
    const creds = this.accountStore.resolveCredentials(accountId, env);
    const tokenToRevoke = creds.refreshToken || creds.accessToken;
    let revoked = false;
    let revokeError: string | undefined;
    if (tokenToRevoke) {
      try {
        const revokeClient = new GmailClient({
          fetchImpl: this.fetchImpl,
          timeoutMs: this.config.TOOL_TIMEOUT_MS,
        });
        await revokeClient.revokeToken(tokenToRevoke);
        revoked = true;
      } catch (err) {
        revokeError = redactText(err instanceof Error ? err.message : String(err));
      }
    }

    const removed = this.accountStore.removeAccount(accountId);

    try {
      await this.store.dropTenant?.(accountId);
    } catch (err) {
      const purgeError = redactText(err instanceof Error ? err.message : String(err));
      this.audit(res, "gmail_account.disconnect", {
        actor: session.userId,
        tenantId: accountId,
        accountId,
        revoked,
        removed,
        purgeError,
        result: "error",
      });
      this.sendJson(res, 500, {
        ok: false,
        removed,
        revoked,
        error: `Failed to purge tenant data for "${accountId}": ${purgeError}`,
      });
      return;
    }

    this.profileProbeAttempted.delete(accountId);
    for (const client of Array.from(this.sseClients)) {
      if (client.tenant === accountId) {
        try {
          client.res.end();
        } catch {
          // Client already disconnected.
        }
        this.sseClients.delete(client);
      }
    }

    const envFallbackRemains = Boolean(
      (env.GMAIL_REFRESH_TOKEN && creds.refreshToken === env.GMAIL_REFRESH_TOKEN) ||
      (env.GMAIL_ACCESS_TOKEN && creds.accessToken === env.GMAIL_ACCESS_TOKEN),
    );
    const auditEntry = this.audit(res, "gmail_account.disconnect", {
      actor: session.userId,
      tenantId: accountId,
      accountId,
      revoked,
      ...(revokeError ? { revokeError } : {}),
      removed,
      purged: true,
      envFallbackRemains,
      result: "ok",
    });

    const activeAccountId = this.resolveBodyTenant(session, null);
    this.sendJson(res, 200, {
      ok: removed || revoked,
      removed,
      revoked,
      ...(revokeError ? { revokeError } : {}),
      purged: true,
      envFallbackRemains,
      activeAccountId,
      auditTs: auditEntry.ts,
    });
  }

  private createGmailClientForAccount(
    accountId: string,
    userId?: string,
  ): {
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
      onTokenRefresh: (tokens) => {
        this.accountStore.updateTokens(creds.accountId, tokens);
      },
      ...(userId
        ? {
            onRequest: () => {
              this.guardGmailQuota(userId);
            },
          }
        : {}),
    });
    return { client, creds };
  }

  private createAgentForAccount(
    accountId: string,
    userId?: string,
  ): {
    agent: GmailAssistantAgent;
    creds: ResolvedGmailCredentials;
  } {
    const { client, creds } = this.createGmailClientForAccount(accountId, userId);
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
        onTokenRefresh: (tokens) => {
          this.accountStore.updateTokens(accountId, tokens);
        },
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

  private async buildAccountList(session: StudioPrincipal): Promise<StudioAccountSummary[]> {
    const env = this.envFallback();
    const initial = this.accountStore
      .listAccounts(env)
      .filter((acc) => this.canAccessTenant(session, acc.id));
    for (const acc of initial) {
      if (acc.configured && !acc.emailAddress) {
        await this.ensureAccountProfile(acc.id);
      }
    }
    return this.accountStore
      .listAccounts(env)
      .filter((acc) => this.canAccessTenant(session, acc.id))
      .map((acc) => ({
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
      this.audit(res, "gmail_account.connect", {
        actor: "anonymous",
        reason: "oauth_error",
        result: "cancelled",
        error: redactText(error),
      });
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#020617;color:#f8fafc;padding:2rem">
        <h2>Authorization Cancelled or Failed</h2><p>${escHtml(error)}</p></body></html>`);
      return;
    }

    const pending = this.pendingOAuthStates.get(state);
    this.pendingOAuthStates.delete(state);
    if (!pending) {
      this.audit(res, "gmail_account.connect", {
        actor: "anonymous",
        reason: "invalid_state",
        result: "denied",
      });
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#020617;color:#f8fafc;padding:2rem">
        <h2>Invalid or Expired OAuth State</h2>
        <p>Please close this window and click <strong>Add Gmail Account</strong> in Agent Forge Studio again.</p></body></html>`);
      return;
    }
    this.setAuditTarget(res, {
      action: "gmail_account.connect",
      tenantId: pending.accountId,
      accountId: pending.accountId,
      reason: "oauth_connect",
      details: { label: pending.label },
    });

    if (!code) {
      this.audit(res, "gmail_account.connect", {
        actor: pending.userId ?? "anonymous",
        result: "error",
        error: "Missing authorization code.",
      });
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing authorization code.");
      return;
    }

    const env = this.envFallback();
    if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
      this.audit(res, "gmail_account.connect", {
        actor: pending.userId ?? "anonymous",
        result: "error",
        error: "GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET not configured.",
      });
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET not configured.");
      return;
    }

    const fetchFn = this.fetchImpl ?? fetch;
    let tokenBody: string;
    try {
      tokenBody = buildTokenExchangeBody({
        code,
        redirectUri: pending.redirectUri,
        clientId: env.GMAIL_CLIENT_ID,
        clientSecret: env.GMAIL_CLIENT_SECRET,
        clientMode: "confidential",
        codeVerifier: pending.codeVerifier,
      });
    } catch (err) {
      const message = redactText(err instanceof Error ? err.message : String(err));
      this.audit(res, "gmail_account.connect", {
        actor: pending.userId ?? "anonymous",
        result: "error",
        error: message,
      });
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(message);
      return;
    }
    const tokenRes = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody,
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => tokenRes.statusText);
      const safeError = redactText(errText);
      this.audit(res, "gmail_account.connect", {
        actor: pending.userId ?? "anonymous",
        result: "error",
        error: safeError,
      });
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#020617;color:#f8fafc;padding:2rem">
        <h2>Token Exchange Failed</h2><pre>${escHtml(safeError)}</pre></body></html>`);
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

    this.audit(res, "gmail_account.connect", {
      actor: pending.userId ?? "anonymous",
      tenantId: saved.id,
      accountId: saved.id,
      reason: "oauth_connect",
      result: "ok",
      connectedAccountId: saved.id,
    });

    const payloadJson = JSON.stringify({
      type: "gmail-account-connected",
      accountId: saved.id,
      label: saved.label,
      emailAddress: saved.emailAddress,
    }).replace(/</g, "\\u003c");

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
