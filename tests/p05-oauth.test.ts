import { describe, it, expect, afterAll, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGmailAuthUrl,
  buildTokenExchangeBody,
  createPkcePair,
  GmailOAuthConfigError,
  resolveGmailRedirectUri,
  resolveOAuthClientMode,
  validateGmailRedirectUri,
} from "../src/tools/gmail/oauth.js";
import {
  GMAIL_OAUTH_SCOPE_MODIFY,
  GMAIL_OAUTH_SCOPE_READONLY,
  GMAIL_OAUTH_SCOPE_REASONS,
  resolveGmailOAuthScopes,
} from "../src/tools/gmail/oauth-scopes.js";
import { StudioServer } from "../src/server/studio-server.js";
import { loadConfig } from "../src/core/config.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("P0.5 OAuth primitives (redirects, PKCE, client modes, scopes)", () => {
  it("generates valid PKCE S256 pairs", () => {
    const pair = createPkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toBe(createHash("sha256").update(pair.verifier).digest("base64url"));
    expect(pair.method).toBe("S256");
    const second = createPkcePair();
    expect(second.verifier).not.toBe(pair.verifier);
    expect(second.challenge).not.toBe(pair.challenge);
  });

  it("validates redirect URIs: HTTPS for remote hosts, loopback http allowed, no fragments/userinfo", () => {
    expect(validateGmailRedirectUri("https://app.example.com/auth/google/callback")).toBe(
      "https://app.example.com/auth/google/callback",
    );
    expect(validateGmailRedirectUri("http://localhost:3833/auth/google/callback")).toBe(
      "http://localhost:3833/auth/google/callback",
    );
    expect(validateGmailRedirectUri("http://127.0.0.1:3000/auth/google/callback")).toBe(
      "http://127.0.0.1:3000/auth/google/callback",
    );
    expect(validateGmailRedirectUri("http://[::1]:3000/auth/google/callback")).toBe(
      "http://[::1]:3000/auth/google/callback",
    );

    expect(() => validateGmailRedirectUri("http://app.example.com/auth/google/callback")).toThrow(
      /https:\/\//i,
    );
    expect(() => validateGmailRedirectUri("https://app.example.com/cb#frag")).toThrow(/fragment/i);
    expect(() => validateGmailRedirectUri("https://user:pass@app.example.com/cb")).toThrow(
      /userinfo/i,
    );
    expect(() => validateGmailRedirectUri("not a url")).toThrow(/Invalid Gmail OAuth redirect/i);
  });

  it("resolves configured/local redirect URIs and enforces required path and public config", () => {
    expect(
      resolveGmailRedirectUri({
        configured: "https://app.example.com/auth/google/callback",
        defaultLocal: "http://localhost:3000/auth/google/callback",
        requireConfigured: true,
        requiredPath: "/auth/google/callback",
      }),
    ).toBe("https://app.example.com/auth/google/callback");

    expect(() =>
      resolveGmailRedirectUri({
        configured: "",
        defaultLocal: "http://localhost:3000/auth/google/callback",
        requireConfigured: true,
      }),
    ).toThrow(/GMAIL_REDIRECT_URI must be configured/i);

    expect(
      resolveGmailRedirectUri({
        configured: "",
        defaultLocal: "http://localhost:3833/auth/google/callback",
        requiredPath: "/auth/google/callback",
      }),
    ).toBe("http://localhost:3833/auth/google/callback");

    expect(() =>
      resolveGmailRedirectUri({
        configured: "https://app.example.com/oauth/callback",
        requiredPath: "/auth/google/callback",
      }),
    ).toThrow(/path must be "\/auth\/google\/callback"/);
  });

  it("supports confidential backend and public PKCE-only client token exchange bodies", () => {
    expect(resolveOAuthClientMode({ clientSecret: "secret" })).toBe("confidential");
    expect(resolveOAuthClientMode({})).toBe("public");
    expect(resolveOAuthClientMode({ clientType: "public", clientSecret: "secret" })).toBe("public");
    expect(resolveOAuthClientMode({ clientType: "confidential" })).toBe("confidential");
    expect(() => resolveOAuthClientMode({ clientType: "bogus" })).toThrow(GmailOAuthConfigError);

    const pkce = createPkcePair();
    const publicBody = new URLSearchParams(
      buildTokenExchangeBody({
        code: "abc",
        redirectUri: "https://app.example.com/auth/google/callback",
        clientId: "cid",
        clientMode: "public",
        codeVerifier: pkce.verifier,
      }),
    );
    expect(publicBody.get("code_verifier")).toBe(pkce.verifier);
    expect(publicBody.has("client_secret")).toBe(false);
    expect(publicBody.get("redirect_uri")).toBe("https://app.example.com/auth/google/callback");

    const confidentialBody = new URLSearchParams(
      buildTokenExchangeBody({
        code: "abc",
        redirectUri: "https://app.example.com/auth/google/callback",
        clientId: "cid",
        clientSecret: "server-secret",
        clientMode: "confidential",
        codeVerifier: pkce.verifier,
      }),
    );
    expect(confidentialBody.get("client_secret")).toBe("server-secret");
    expect(confidentialBody.get("code_verifier")).toBe(pkce.verifier);

    expect(() =>
      buildTokenExchangeBody({
        code: "abc",
        redirectUri: "https://app.example.com/auth/google/callback",
        clientId: "cid",
        clientMode: "confidential",
        codeVerifier: pkce.verifier,
      }),
    ).toThrow(/GMAIL_CLIENT_SECRET is required/i);
  });

  it("builds auth URLs with PKCE, state, and the selected minimal scope profile", () => {
    const pkce = createPkcePair();
    const modifyUrl = new URL(
      buildGmailAuthUrl({
        clientId: "cid",
        redirectUri: "https://app.example.com/auth/google/callback",
        state: "state-1",
        pkce,
        scopeProfile: "modify",
      }),
    );
    expect(modifyUrl.searchParams.get("redirect_uri")).toBe(
      "https://app.example.com/auth/google/callback",
    );
    expect(modifyUrl.searchParams.get("scope")).toBe(GMAIL_OAUTH_SCOPE_MODIFY);
    expect(modifyUrl.searchParams.get("scope")).not.toContain("gmail.labels");
    expect(modifyUrl.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(modifyUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(modifyUrl.searchParams.get("state")).toBe("state-1");
    expect(modifyUrl.searchParams.get("access_type")).toBe("offline");
    expect(modifyUrl.searchParams.get("prompt")).toContain("consent");
    expect(modifyUrl.searchParams.get("prompt")).toContain("select_account");
    expect(modifyUrl.searchParams.has("client_secret")).toBe(false);

    const readonlyUrl = new URL(
      buildGmailAuthUrl({
        clientId: "cid",
        redirectUri: "http://localhost:3000/auth/google/callback",
        state: "state-2",
        pkce,
        scopeProfile: "readonly",
        loginHint: "user@example.com",
      }),
    );
    expect(readonlyUrl.searchParams.get("scope")).toBe(GMAIL_OAUTH_SCOPE_READONLY);
    expect(readonlyUrl.searchParams.get("login_hint")).toBe("user@example.com");

    expect(resolveGmailOAuthScopes("modify")).toEqual([GMAIL_OAUTH_SCOPE_MODIFY]);
    expect(resolveGmailOAuthScopes("readonly")).toEqual([GMAIL_OAUTH_SCOPE_READONLY]);
  });

  it("requests only triage-needed scopes and documents every scope (L5)", () => {
    const modifyScopes = resolveGmailOAuthScopes("modify");
    const readonlyScopes = resolveGmailOAuthScopes("readonly");
    expect(modifyScopes).toEqual([GMAIL_OAUTH_SCOPE_MODIFY]);
    expect(readonlyScopes).toEqual([GMAIL_OAUTH_SCOPE_READONLY]);

    const doc = readFileSync(new URL("../docs/oauth-setup.md", import.meta.url), "utf8");
    expect(doc).toMatch(/why it is required/i);
    expect(doc).toMatch(/approve and undo/i);
    expect(doc).not.toMatch(/gmail\.labels.*requested/i);

    const allScopes = [...new Set([...modifyScopes, ...readonlyScopes])];
    expect(allScopes).toHaveLength(2);
    for (const scope of allScopes) {
      expect(GMAIL_OAUTH_SCOPE_REASONS[scope]).toMatch(/\S+/);
      expect(doc).toContain(scope);
      expect(scope).not.toMatch(
        /gmail\.labels|gmail\.send|gmail\.compose|gmail\.insert|gmail\.settings|mail\.google\.com|userinfo|contacts/,
      );
    }
  });
});

describe("P0.5 Studio OAuth readiness integration", () => {
  const origClientId = process.env.GMAIL_CLIENT_ID;
  const origClientSecret = process.env.GMAIL_CLIENT_SECRET;

  afterAll(() => {
    if (origClientId === undefined) delete process.env.GMAIL_CLIENT_ID;
    else process.env.GMAIL_CLIENT_ID = origClientId;
    if (origClientSecret === undefined) delete process.env.GMAIL_CLIENT_SECRET;
    else process.env.GMAIL_CLIENT_SECRET = origClientSecret;
  });

  it("rejects invalid configured redirect URIs at Studio construction", () => {
    const dir = makeTempDir("agent-forge-p05-bad-uri-");
    expect(
      () =>
        new StudioServer({
          port: 0,
          config: loadConfig({
            GATEWAY_URL: "http://localhost:8000",
            GMAIL_REDIRECT_URI: "http://app.example.com/auth/google/callback",
          }),
          dataDir: dir,
          retentionIntervalMs: 0,
        }),
    ).toThrow(/https:\/\//i);

    expect(
      () =>
        new StudioServer({
          port: 0,
          config: loadConfig({
            GATEWAY_URL: "http://localhost:8000",
            GMAIL_REDIRECT_URI: "https://app.example.com/not-the-callback",
          }),
          dataDir: dir,
          retentionIntervalMs: 0,
        }),
    ).toThrow(/path must be "\/auth\/google\/callback"/);
  });

  it("uses configured HTTPS redirect + PKCE + confidential token exchange and enforces read-only profile", async () => {
    process.env.GMAIL_CLIENT_ID = "ro-client-id";
    process.env.GMAIL_CLIENT_SECRET = "ro-client-secret";
    const dir = makeTempDir("agent-forge-p05-studio-");

    const tokenBodies: URLSearchParams[] = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenBodies.push(new URLSearchParams(String(init?.body ?? "")));
        return new Response(JSON.stringify({ access_token: "tok-ro", refresh_token: "ref-ro" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/profile")) {
        return new Response(JSON.stringify({ emailAddress: "readonly@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/messages")) {
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const server = new StudioServer({
      port: 0,
      config: loadConfig({
        GATEWAY_URL: "http://localhost:8000",
        GMAIL_REDIRECT_URI: "https://app.example.com/auth/google/callback",
        GMAIL_OAUTH_SCOPE_PROFILE: "readonly",
        GMAIL_OAUTH_CLIENT_TYPE: "confidential",
      }),
      dataDir: dir,
      fetchImpl: fetchMock,
      retentionIntervalMs: 0,
    });
    const url = (await server.start()).url;
    try {
      const connectRes = await fetch(`${url}/api/accounts/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "work", label: "Work", reason: "p05-test" }),
      });
      expect(connectRes.status).toBe(200);
      const connectData = (await connectRes.json()) as any;
      expect(connectData.ok).toBe(true);
      expect(connectData.redirectUri).toBe("https://app.example.com/auth/google/callback");
      expect(connectData.scopeProfile).toBe("readonly");

      const authUrl = new URL(connectData.authUrl);
      expect(authUrl.searchParams.get("redirect_uri")).toBe(
        "https://app.example.com/auth/google/callback",
      );
      expect(authUrl.searchParams.get("scope")).toBe(GMAIL_OAUTH_SCOPE_READONLY);
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authUrl.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(authUrl.searchParams.has("client_secret")).toBe(false);
      const state = authUrl.searchParams.get("state")!;

      const cbRes = await fetch(
        `${url}/auth/google/callback?code=ro-code&state=${encodeURIComponent(state)}`,
      );
      expect(cbRes.status).toBe(200);
      expect(tokenBodies).toHaveLength(1);
      const body = tokenBodies[0]!;
      expect(body.get("redirect_uri")).toBe("https://app.example.com/auth/google/callback");
      expect(body.get("client_secret")).toBe("ro-client-secret");
      expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.get("code")).toBe("ro-code");

      // Read-only profile allows dry-run cleanup but rejects all mutations.
      const dryRun = await fetch(`${url}/api/cleanup/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", dryRun: true }),
      });
      expect(dryRun.status).toBe(200);
      expect(((await dryRun.json()) as any).ok).toBe(true);

      const liveRun = await fetch(`${url}/api/cleanup/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", dryRun: false }),
      });
      expect(liveRun.status).toBe(400);
      expect(((await liveRun.json()) as any).error).toMatch(/readonly/i);

      const approve = await fetch(`${url}/api/triage/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", messageId: "missing" }),
      });
      expect(approve.status).toBe(400);
      expect(((await approve.json()) as any).error).toMatch(/readonly/i);

      const rollback = await fetch(`${url}/api/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", messageId: "missing" }),
      });
      expect(rollback.status).toBe(400);
      expect(((await rollback.json()) as any).error).toMatch(/readonly/i);

      const scheduler = await fetch(`${url}/api/scheduler/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "work", dryRun: false, intervalMinutes: 60 }),
      });
      expect(scheduler.status).toBe(400);
      expect(((await scheduler.json()) as any).error).toMatch(/readonly/i);
    } finally {
      await server.stop();
    }
  });
});
