/**
 * Gmail OAuth flow helpers (P0.5): redirect URI validation, PKCE (S256), and
 * confidential vs public client token-exchange bodies.
 */
import { createHash, randomBytes } from "node:crypto";
import { gmailOAuthScopeString, type GmailScopeProfile } from "./oauth-scopes.js";

export class GmailOAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GmailOAuthConfigError";
  }
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

export type GmailOAuthClientMode = "confidential" | "public";

export function isLoopbackRedirectHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/**
 * Validates an OAuth redirect URI: absolute http/https, no fragment or
 * userinfo; non-loopback hosts must use HTTPS (localhost http is allowed for
 * local dev / installed-app loopback callbacks).
 */
export function validateGmailRedirectUri(uri: string): string {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new GmailOAuthConfigError(`Invalid Gmail OAuth redirect URI: "${uri}".`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new GmailOAuthConfigError(
      "Gmail OAuth redirect URI must use https:// (or http:// for loopback).",
    );
  }
  if (parsed.username || parsed.password) {
    throw new GmailOAuthConfigError(
      "Gmail OAuth redirect URI must not contain userinfo credentials.",
    );
  }
  if (parsed.hash) {
    throw new GmailOAuthConfigError("Gmail OAuth redirect URI must not contain a fragment.");
  }
  if (parsed.protocol === "http:" && !isLoopbackRedirectHost(parsed.hostname)) {
    throw new GmailOAuthConfigError(
      `Gmail OAuth redirect URI must use https:// for non-loopback host "${parsed.hostname}".`,
    );
  }
  return parsed.toString();
}

export function resolveGmailRedirectUri(opts: {
  /** Configured `GMAIL_REDIRECT_URI` (or StudioServerOptions.redirectUri). */
  configured?: string | null;
  /** Local fallback used by local dev Studio / CLI loopback flow. */
  defaultLocal?: string;
  /** Public deployments must provide an explicit HTTPS redirect URI. */
  requireConfigured?: boolean;
  /** When set, require this exact callback pathname. */
  requiredPath?: string;
}): string {
  const configured = (opts.configured ?? "").trim();
  let resolved: string;
  if (configured) {
    resolved = validateGmailRedirectUri(configured);
  } else if (opts.requireConfigured || !opts.defaultLocal) {
    throw new GmailOAuthConfigError(
      "GMAIL_REDIRECT_URI must be configured for a public/non-loopback Studio deployment (use an https:// callback URL such as https://app.example.com/auth/google/callback).",
    );
  } else {
    resolved = validateGmailRedirectUri(opts.defaultLocal);
  }
  if (opts.requiredPath) {
    const path = new URL(resolved).pathname;
    if (path !== opts.requiredPath) {
      throw new GmailOAuthConfigError(
        `Gmail OAuth redirect URI path must be "${opts.requiredPath}" (received "${path}").`,
      );
    }
  }
  return resolved;
}

/** Generates an RFC 7636 S256 PKCE verifier/challenge pair. */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

export function resolveOAuthClientMode(opts?: {
  clientType?: string;
  clientSecret?: string;
}): GmailOAuthClientMode {
  const explicit = (opts?.clientType ?? "").trim().toLowerCase();
  if (explicit) {
    if (explicit === "public" || explicit === "confidential") return explicit;
    throw new GmailOAuthConfigError(
      `Invalid GMAIL_OAUTH_CLIENT_TYPE "${opts?.clientType}"; expected "public" or "confidential".`,
    );
  }
  return (opts?.clientSecret ?? "").trim() ? "confidential" : "public";
}

export interface BuildGmailAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
  pkce: PkcePair;
  scopeProfile?: GmailScopeProfile;
  scopes?: readonly string[];
  loginHint?: string;
}

export function buildGmailAuthUrl(opts: BuildGmailAuthUrlOptions): string {
  if (!opts.clientId.trim()) {
    throw new GmailOAuthConfigError("GMAIL_CLIENT_ID is required to build the OAuth URL.");
  }
  if (!opts.state.trim()) {
    throw new GmailOAuthConfigError("OAuth state is required.");
  }
  const redirectUri = validateGmailRedirectUri(opts.redirectUri);
  const scopes = opts.scopes
    ? [...opts.scopes]
    : [gmailOAuthScopeString(opts.scopeProfile ?? "modify")];
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", opts.clientId.trim());
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent select_account");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("code_challenge", opts.pkce.challenge);
  url.searchParams.set("code_challenge_method", opts.pkce.method);
  if (opts.loginHint?.trim()) {
    url.searchParams.set("login_hint", opts.loginHint.trim());
  }
  return url.toString();
}

export interface BuildTokenExchangeOptions {
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  clientMode?: GmailOAuthClientMode;
  codeVerifier?: string;
}

export function buildTokenExchangeBody(opts: BuildTokenExchangeOptions): string {
  const mode = opts.clientMode ?? resolveOAuthClientMode({ clientSecret: opts.clientSecret });
  const body = new URLSearchParams({
    code: opts.code,
    client_id: opts.clientId,
    redirect_uri: validateGmailRedirectUri(opts.redirectUri),
    grant_type: "authorization_code",
  });
  if (opts.codeVerifier) {
    body.set("code_verifier", opts.codeVerifier);
  }
  if (mode === "confidential") {
    if (!opts.clientSecret?.trim()) {
      throw new GmailOAuthConfigError(
        "GMAIL_CLIENT_SECRET is required for confidential-client token exchange; use GMAIL_OAUTH_CLIENT_TYPE=public with PKCE for a public client.",
      );
    }
    body.set("client_secret", opts.clientSecret.trim());
  }
  return body.toString();
}
