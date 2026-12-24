import { describe, it, expect, beforeAll } from "vitest";
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet, type JWK } from "jose";
import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import {
  SupabaseAuthUnavailableError,
  createSupabaseStudioAuthenticator,
  createSupabaseTenantResolver,
  createSupabaseTokenVerifier,
  extractSupabaseBearerToken,
  type SupabaseUser,
} from "../src/server/supabase-auth.js";
import { StudioServer } from "../src/server/studio-server.js";
import { loadConfig } from "../src/core/config.js";

const ISSUER = "https://proj.supabase.co/auth/v1";
const AUDIENCE = "authenticated";
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let jwks: ReturnType<typeof createLocalJWKSet>;

async function signToken(
  sub: string | undefined,
  opts: {
    issuer?: string;
    audience?: string;
    expiresIn?: string | number;
    extra?: Record<string, unknown>;
    alg?: "ES256" | "HS256";
  } = {},
): Promise<string> {
  if (opts.alg === "HS256") {
    return new SignJWT({ ...(opts.extra ?? {}) })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(opts.issuer ?? ISSUER)
      .setAudience(opts.audience ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("symmetric-secret"));
  }
  let jwt = new SignJWT({ email: sub ? `${sub}@example.com` : undefined, ...(opts.extra ?? {}) })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" })
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setIssuedAt();
  if (sub !== undefined) jwt = jwt.setSubject(sub);
  jwt =
    opts.expiresIn === "expired"
      ? jwt.setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      : jwt.setExpirationTime(opts.expiresIn ?? "1h");
  return jwt.sign(privateKey);
}

function nodeReq(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

describe("L9.4 Supabase Auth verifier + Studio authenticator", () => {
  beforeAll(async () => {
    const pair = await generateKeyPair("ES256");
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    const publicJwk: JWK = { ...jwk, kid: "test-key", alg: "ES256", use: "sig" };
    jwks = createLocalJWKSet({ keys: [publicJwk] });
  });

  it("verifies ES256 JWTs with issuer/audience/alg/expiry checks and requires sub", async () => {
    const verify = createSupabaseTokenVerifier({
      jwks,
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["ES256", "RS256"],
    });
    const token = await signToken("user-123", {
      extra: { user_metadata: { role: "admin" } },
    });
    const user = await verify(token);
    expect(user).toMatchObject({ id: "user-123", email: "user-123@example.com" });

    await expect(
      verify(await signToken("user-123", { issuer: "https://evil/auth/v1" })),
    ).rejects.toThrow();
    await expect(verify(await signToken("user-123", { audience: "anon" }))).rejects.toThrow();
    await expect(verify(await signToken("user-123", { expiresIn: "expired" }))).rejects.toThrow();
    await expect(verify(await signToken("user-123", { alg: "HS256" }))).rejects.toThrow();
    await expect(verify(await signToken(undefined))).rejects.toThrow(/sub|claim|missing/i);
    await expect(verify("not-a-jwt")).rejects.toThrow();
  });

  it("accepts only Bearer tokens (cookies are not an L9 auth transport)", () => {
    expect(extractSupabaseBearerToken({ authorization: "Bearer abc" })).toBe("abc");
    expect(extractSupabaseBearerToken({ authorization: "bearer abc" })).toBe("abc");
    expect(
      extractSupabaseBearerToken({ cookie: "sb-proj-auth-token=base64-anything" }),
    ).toBeUndefined();
  });

  it("ignores user_metadata for authz, uses admin allowlist, maps tenants, and maps failures", async () => {
    const resolveTenantIds = (user: SupabaseUser) => [`tenant-${user.id}`];
    const authenticate = createSupabaseStudioAuthenticator({
      jwks,
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["ES256"],
      adminUserIds: ["admin-user"],
      resolveTenantIds,
    });

    const normalToken = await signToken("user-abc", {
      extra: { user_metadata: { is_admin: true, role: "admin" }, app_metadata: { role: "admin" } },
    });
    const principal = await authenticate(nodeReq({ authorization: `Bearer ${normalToken}` }));
    expect(principal).toEqual({
      userId: "user-abc",
      tenantIds: ["tenant-user-abc"],
      isAdmin: false,
    });

    const adminToken = await signToken("admin-user");
    expect((await authenticate(nodeReq({ authorization: `Bearer ${adminToken}` })))?.isAdmin).toBe(
      true,
    );

    expect(await authenticate(nodeReq({}))).toBeUndefined();
    expect(await authenticate(nodeReq({ cookie: "sb-proj-auth-token=anything" }))).toBeUndefined();
    expect(
      await authenticate(
        nodeReq({ authorization: `Bearer ${await signToken("u", { audience: "anon" })}` }),
      ),
    ).toBeUndefined();

    // Invalid resolved tenant id -> explicit 403 mapping (not silently dropped).
    const badTenant = createSupabaseStudioAuthenticator({
      jwks,
      issuer: ISSUER,
      audience: AUDIENCE,
      resolveTenantIds: () => ["../escape"],
    });
    await expect(
      badTenant(nodeReq({ authorization: `Bearer ${normalToken}` })),
    ).rejects.toMatchObject({ status: 403 });

    // Database outage -> 503-mapped error (not 401).
    const outage = createSupabaseStudioAuthenticator({
      jwks,
      issuer: ISSUER,
      audience: AUDIENCE,
      resolveTenantIds: async () => {
        throw new Error("connection refused");
      },
    });
    await expect(
      outage(nodeReq({ authorization: `Bearer ${normalToken}` })),
    ).rejects.toBeInstanceOf(SupabaseAuthUnavailableError);
  });

  it("resolves tenant_members in a user-context transaction and provisions a personal tenant idempotently", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const queries: Array<{ text: string; values?: unknown[] }> = [];
    let membership: Array<{ tenant_id: string }> = [];
    const client = {
      async query(text: string, values?: unknown[]) {
        queries.push({ text, values });
        if (text.startsWith("SELECT tenant_id FROM tenant_members")) {
          return { rows: membership, rowCount: membership.length };
        }
        if (text.startsWith("INSERT INTO tenant_members")) {
          membership = [{ tenant_id: userId }];
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const pool = {
      async connect() {
        return client;
      },
    } as unknown as Pool;

    const resolver = createSupabaseTenantResolver(pool);
    const ids = await resolver({ id: userId, claims: { sub: userId } });
    expect(ids).toEqual([userId]);

    expect(queries.some((q) => q.text.startsWith("BEGIN"))).toBe(true);
    expect(queries.some((q) => q.text.includes("set_config('app.current_user_id'"))).toBe(true);
    expect(queries.some((q) => q.text.startsWith("INSERT INTO tenants"))).toBe(true);
    expect(queries.some((q) => q.text.startsWith("INSERT INTO tenant_members"))).toBe(true);
    expect(queries.some((q) => q.text.startsWith("COMMIT"))).toBe(true);

    // Second call sees membership and does not re-insert.
    queries.length = 0;
    const second = await resolver({ id: userId, claims: { sub: userId } });
    expect(second).toEqual([userId]);
    expect(queries.some((q) => q.text.startsWith("INSERT INTO tenants"))).toBe(false);

    // Non-UUID subject returns no tenants without connecting.
    const nonUuid = await resolver({ id: "not-a-uuid", claims: { sub: "not-a-uuid" } });
    expect(nonUuid).toEqual([]);

    // Connect failure maps to 503.
    const failingPool = {
      async connect() {
        throw new Error("db down");
      },
    } as unknown as Pool;
    await expect(
      createSupabaseTenantResolver(failingPool)({ id: userId, claims: { sub: userId } }),
    ).rejects.toBeInstanceOf(SupabaseAuthUnavailableError);
  });

  it("maps authenticator outage to 503 in Studio (not 401)", async () => {
    const token = await signToken("11111111-1111-4111-8111-111111111111");
    const dir = mkdtempSync(join(tmpdir(), "agent-forge-supabase-studio-"));
    const server = new StudioServer({
      port: 0,
      config: loadConfig({ GATEWAY_URL: "http://localhost:8000" }),
      dataDir: dir,
      retentionIntervalMs: 0,
      authenticator: createSupabaseStudioAuthenticator({
        jwks,
        issuer: ISSUER,
        audience: AUDIENCE,
        resolveTenantIds: async () => {
          throw new Error("database outage");
        },
      }),
    });
    const url = (await server.start()).url;
    try {
      const res = await fetch(`${url}/api/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(503);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
