/**
 * Supabase Auth JWT verification -> StudioPrincipal (L9.4 / ADR 0005 D4-D5).
 *
 * - Server-side verification with `jose` against cached remote JWKS
 *   (`SUPABASE_URL` / `SUPABASE_JWKS_URL`) using ES256/RS256 by default.
 * - Bearer access tokens only (D5); no browser cookie session in L9.
 * - `sub` required; `user_metadata` ignored for authorization.
 * - Tenants resolved from `tenant_members` in a user-context transaction;
 *   a new user's personal tenant (`id = user_id`) is provisioned idempotently.
 * - Platform admins come only from an explicit user-id allowlist
 *   (`PLATFORM_ADMIN_USER_IDS` or `adminUserIds`).
 * - Invalid/expired token -> undefined (401); missing membership -> principal
 *   with empty tenantIds (403); database outage -> error with status 503.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey, type JWTPayload } from "jose";
import type { IncomingMessage } from "node:http";
import type { Pool, PoolClient } from "pg";
import type { StudioAuthenticator, StudioPrincipal } from "./types.js";
import { isValidTenantId } from "../agents/gmail-assistant/storage/tenant.js";

export class SupabaseAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupabaseAuthConfigError";
  }
}

export class SupabaseAuthUnavailableError extends Error {
  readonly status = 503;
  constructor(cause?: unknown) {
    super("Supabase authentication/tenant resolution is temporarily unavailable.");
    this.name = "SupabaseAuthUnavailableError";
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

export interface SupabaseUser {
  id: string;
  email?: string;
  claims: JWTPayload;
}

export interface SupabaseAuthOptions {
  /** Supabase project URL (defaults to `SUPABASE_URL`). */
  supabaseUrl?: string;
  /** Explicit JWKS URL override (defaults to `${supabaseUrl}/auth/v1/.well-known/jwks.json`). */
  jwksUrl?: string;
  /** Injectable JWKS/key resolver for hermetic tests (overrides remote JWKS). */
  jwks?: JWTVerifyGetKey;
  /** Expected issuer (defaults to `${supabaseUrl}/auth/v1`). */
  issuer?: string;
  /** Expected audience (defaults to `SUPABASE_JWT_AUDIENCE` or `authenticated`). */
  audience?: string;
  /** Accepted JWT algorithms (default ES256,RS256). */
  algorithms?: string[];
  /** Platform-admin user ids allowlist (defaults to `PLATFORM_ADMIN_USER_IDS`). */
  adminUserIds?: string[];
  /** Required tenant resolver (use `createSupabaseTenantResolver(pool)`). */
  resolveTenantIds: (user: SupabaseUser) => Promise<string[]> | string[];
}

type HeaderValue = string | string[] | undefined;

function getBearerToken(headers: IncomingMessage["headers"]): string | undefined {
  const raw: HeaderValue = headers.authorization ?? headers.Authorization;
  const value = Array.isArray(raw) ? raw.join(", ") : raw;
  if (!value) return undefined;
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

/** Extracts a Supabase Bearer token (D5: Bearer only; cookie sessions are deferred). */
export function extractSupabaseBearerToken(
  headers: IncomingMessage["headers"],
): string | undefined {
  return getBearerToken(headers);
}

function parseAdminIds(options: SupabaseAuthOptions): Set<string> {
  const configured =
    options.adminUserIds ??
    (process.env.PLATFORM_ADMIN_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
  return new Set(configured.map((id) => id.trim()).filter(Boolean));
}

export interface SupabaseVerifierOptions {
  supabaseUrl?: string;
  jwksUrl?: string;
  jwks?: JWTVerifyGetKey;
  issuer?: string;
  audience?: string;
  algorithms?: string[];
}

export function createSupabaseTokenVerifier(
  options: SupabaseVerifierOptions = {},
): (token: string) => Promise<SupabaseUser> {
  const supabaseUrl = (options.supabaseUrl ?? process.env.SUPABASE_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const configuredJwksUrl = (
    options.jwksUrl ??
    process.env.SUPABASE_JWKS_URL ??
    (supabaseUrl ? `${supabaseUrl}/auth/v1/.well-known/jwks.json` : "")
  ).trim();
  const issuer =
    (
      options.issuer ??
      process.env.SUPABASE_JWT_ISSUER ??
      (supabaseUrl ? `${supabaseUrl}/auth/v1` : "")
    ).trim() || undefined;
  const audience = (
    options.audience ??
    process.env.SUPABASE_JWT_AUDIENCE ??
    "authenticated"
  ).trim();
  const algorithms = (
    options.algorithms ??
    (process.env.SUPABASE_JWT_ALGORITHMS ?? "ES256,RS256").split(",").map((a) => a.trim())
  ).filter(Boolean);
  if (algorithms.length === 0) {
    throw new SupabaseAuthConfigError("At least one JWT algorithm must be configured.");
  }

  let keyResolver: JWTVerifyGetKey;
  if (options.jwks) {
    keyResolver = options.jwks;
  } else if (configuredJwksUrl) {
    keyResolver = createRemoteJWKSet(new URL(configuredJwksUrl));
  } else {
    throw new SupabaseAuthConfigError(
      "Supabase JWKS is not configured (set SUPABASE_URL or SUPABASE_JWKS_URL).",
    );
  }

  return async (token: string): Promise<SupabaseUser> => {
    const { payload } = await jwtVerify(token, keyResolver, {
      algorithms,
      audience,
      ...(issuer ? { issuer } : {}),
    });
    if (typeof payload.sub !== "string" || !payload.sub.trim()) {
      throw new SupabaseAuthConfigError("Supabase JWT is missing the required sub claim.");
    }
    return {
      id: payload.sub,
      email: typeof payload.email === "string" ? payload.email : undefined,
      claims: payload,
    };
  };
}

/**
 * Verifies Bearer tokens and maps the user to `StudioPrincipal`.
 * `resolveTenantIds` runs in a trusted server path (e.g. `createSupabaseTenantResolver`).
 */
export function createSupabaseStudioAuthenticator(
  options: SupabaseAuthOptions,
): StudioAuthenticator {
  if (typeof options.resolveTenantIds !== "function") {
    throw new SupabaseAuthConfigError(
      "createSupabaseStudioAuthenticator requires resolveTenantIds (e.g. createSupabaseTenantResolver(pool)).",
    );
  }
  const verify = createSupabaseTokenVerifier(options);
  const admins = parseAdminIds(options);

  return async (req: IncomingMessage): Promise<StudioPrincipal | undefined> => {
    const token = extractSupabaseBearerToken(req.headers);
    if (!token) return undefined;

    let user: SupabaseUser;
    try {
      user = await verify(token);
    } catch {
      return undefined;
    }

    let tenantIds: string[];
    try {
      tenantIds = await options.resolveTenantIds(user);
    } catch (err) {
      throw err instanceof SupabaseAuthUnavailableError
        ? err
        : new SupabaseAuthUnavailableError(err);
    }

    const validated: string[] = [];
    for (const id of tenantIds) {
      if (!isValidTenantId(id)) {
        throw new SupabaseUnavailableOrForbiddenTenant(id);
      }
      validated.push(id);
    }

    return {
      userId: user.id,
      tenantIds: validated,
      // user_metadata is intentionally ignored for authorization.
      isAdmin: admins.has(user.id),
    };
  };
}

class SupabaseUnavailableOrForbiddenTenant extends Error {
  readonly status = 403;
  constructor(id: string) {
    super(`Resolved tenant id is invalid: "${id}".`);
    this.name = "SupabaseAuthConfigError";
  }
}

export interface SupabaseTenantResolverOptions {
  /** Default plan for auto-provisioned personal tenants (default "personal"). */
  personalPlan?: string;
  /** Default max Gmail accounts for personal tenants (default 1). */
  personalMaxGmailAccounts?: number;
}

async function setUserContext(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    "SELECT set_config('app.current_user_id', $1, true), set_config('app.current_tenant_id', $2, true), set_config('app.current_account_id', $3, true)",
    [userId, userId, userId],
  );
}

/**
 * Resolves authorized tenant ids for a verified Supabase user from
 * `tenant_members` inside a transaction with `app.current_user_id` set.
 * If the user has no memberships yet, provisions personal tenant
 * (`id = user_id`, owner membership) idempotently and returns `[user_id]`.
 */
export function createSupabaseTenantResolver(
  pool: Pool,
  opts: SupabaseTenantResolverOptions = {},
): (user: SupabaseUser) => Promise<string[]> {
  return async (user: SupabaseUser): Promise<string[]> => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id)) {
      // tenant_members.user_id is UUID; treat non-UUID subjects as unauthenticated.
      return [];
    }
    const client = await pool.connect().catch((err) => {
      throw new SupabaseAuthUnavailableError(err);
    });
    try {
      await client.query("BEGIN");
      await setUserContext(client, user.id);
      const existing = await client.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM tenant_members WHERE user_id = $1::uuid ORDER BY tenant_id ASC",
        [user.id],
      );
      if (existing.rows.length === 0) {
        const plan = (opts.personalPlan ?? "personal").trim() || "personal";
        const maxAccounts = Math.max(1, opts.personalMaxGmailAccounts ?? 1);
        await client.query(
          `INSERT INTO tenants (id, name, plan, max_gmail_accounts, owner_user_id)
           VALUES ($1, $2, $3, $4, $1::uuid)
           ON CONFLICT (id) DO NOTHING`,
          [user.id, "Personal", plan, maxAccounts],
        );
        await client.query(
          `INSERT INTO tenant_members (tenant_id, user_id, role)
           VALUES ($1, $1::uuid, 'owner')
           ON CONFLICT (tenant_id, user_id) DO NOTHING`,
          [user.id],
        );
      }
      const finalRows = await client.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM tenant_members WHERE user_id = $1::uuid ORDER BY tenant_id ASC",
        [user.id],
      );
      await client.query("COMMIT");
      return finalRows.rows.map((r) => String(r.tenant_id)).filter((id) => isValidTenantId(id));
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      if (err instanceof SupabaseAuthUnavailableError) throw err;
      // RLS/validation failures are not database outages; let caller see error.
      if ((err as { code?: string }).code === "42501") {
        return [];
      }
      throw new SupabaseAuthUnavailableError(err);
    } finally {
      client.release();
    }
  };
}
