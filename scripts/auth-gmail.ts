/**
 * Multi-account Google OAuth2 helper for Gmail Assistant.
 *
 * Uses the shared OAuth client (`GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET`) to authorize
 * one or more of your Gmail accounts and saves them to `data/gmail-accounts.json`.
 *
 * Usage:
 *   npm run auth:gmail
 *   npm run auth:gmail -- --account=work --label="Work Gmail"
 *   npm run auth:gmail -- --list
 *   npm run auth:gmail -- --use=work
 *   npm run auth:gmail -- --disconnect=work
 */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { URL } from "node:url";
import dotenv from "dotenv";
import { resolve } from "node:path";
import { AuditLog } from "../src/core/tracing/audit-log.js";
import { disconnectLocalGmailAccount } from "../src/agents/gmail-assistant/local-data.js";
import { GmailClient } from "../src/tools/gmail/gmail-client.js";
import {
  buildGmailAuthUrl,
  buildTokenExchangeBody,
  createPkcePair,
  isLoopbackRedirectHost,
  resolveGmailRedirectUri,
  resolveOAuthClientMode,
} from "../src/tools/gmail/oauth.js";
import {
  resolveGmailOAuthScopes,
  type GmailScopeProfile,
} from "../src/tools/gmail/oauth-scopes.js";
import { redactText } from "../src/core/redact.js";
import {
  GmailAccountStore,
  deriveAccountIdFromEmail,
  sanitizeAccountId,
} from "../src/tools/gmail/account-store.js";

dotenv.config({ path: resolve(import.meta.dirname, "../.env") });

interface AuthCliOptions {
  accountId?: string;
  label?: string;
  useAccount?: string;
  disconnectAccount?: string;
  list: boolean;
  help: boolean;
}

function parseArgs(args: string[]): AuthCliOptions {
  const opts: AuthCliOptions = { list: false, help: false };
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg.startsWith("--account=")) {
      opts.accountId = sanitizeAccountId(arg.slice("--account=".length));
    } else if (arg.startsWith("--label=")) {
      opts.label = arg.slice("--label=".length).trim();
    } else if (arg.startsWith("--use=")) {
      opts.useAccount = arg.slice("--use=".length).trim();
    } else if (arg.startsWith("--disconnect=")) {
      opts.disconnectAccount = arg.slice("--disconnect=".length).trim();
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const dataDir = resolve(import.meta.dirname, "../data");
const accountStore = new GmailAccountStore({ baseDir: dataDir });

if (opts.help) {
  console.log(`
Gmail Assistant — Multi-Account OAuth2 Manager

Usage:
  npm run auth:gmail [options]

Options:
  --account=<id>     Short slug/ID for this account (e.g. "personal", "work").
                     If omitted, auto-derived from the signed-in email address.
  --label=<name>     Display label shown in Studio (e.g. "Work Gmail")
  --list             List all connected Gmail accounts
  --use=<id|email>   Switch the active default Gmail account
  --disconnect=<id|email>
                     Revoke the OAuth grant (best-effort), delete stored
                     credentials, purge the tenant SQLite DB (records, runs,
                     events, checkpoints), and write an audit entry
  --help, -h         Show this help message
`);
  process.exit(0);
}

if (opts.list) {
  const accounts = accountStore.listAccounts();
  console.log("\n=== Connected Gmail Accounts ===\n");
  for (const acc of accounts) {
    const marker = acc.isActive ? "* (active)" : " ";
    const email = acc.emailAddress ?? "(email pending profile probe)";
    const status = acc.configured ? "connected" : "needs OAuth";
    console.log(
      ` ${marker} ${acc.id.padEnd(18)} | ${email.padEnd(32)} | ${status} [${acc.source}]`,
    );
  }
  console.log("");
  process.exit(0);
}

if (opts.useAccount) {
  const selected = accountStore.setActiveAccount(opts.useAccount);
  console.log(
    `✅ Active Gmail account switched to: ${selected.emailAddress ?? selected.id} (id: "${selected.id}")`,
  );
  process.exit(0);
}

if (opts.disconnectAccount) {
  const raw = opts.disconnectAccount;
  const accounts = accountStore.listAccounts();
  const match = accounts.find(
    (a) =>
      a.id.toLowerCase() === raw.toLowerCase() ||
      (a.emailAddress && a.emailAddress.toLowerCase() === raw.toLowerCase()),
  );
  if (!match) {
    console.error(`❌ No Gmail account found for "${raw}". Use --list to see connected accounts.`);
    process.exit(1);
  }
  const auditLog = new AuditLog(resolve(dataDir, "audit.jsonl"));
  const result = await disconnectLocalGmailAccount({
    accountId: match.id,
    dataDir,
    accountStore,
    actor: "cli",
    reason: "cli_disconnect",
    auditLog,
  });
  console.log(`\n🗑 Disconnecting Gmail account "${result.accountId}"...`);
  console.log(`  Credentials removed from store: ${result.removed ? "yes" : "no"}`);
  console.log(
    `  OAuth grant revoked:            ${result.revoked ? "yes" : result.revokeError ? `failed (${result.revokeError})` : "no token to revoke"}`,
  );
  console.log(
    `  Tenant data purged:             ${result.purged ? "yes (records, runs, events, checkpoints)" : `failed (${result.purgeError ?? "unknown"})`}`,
  );
  console.log(`  Audit log:                      ${auditLog.filePath}`);
  if (result.envFallbackRemains) {
    console.warn(
      "⚠️ Legacy GMAIL_REFRESH_TOKEN / GMAIL_ACCESS_TOKEN values still exist in .env/env; remove them manually (env fallback is not deletable from here).",
    );
  }
  if (result.purgeError) {
    process.exit(1);
  }
  process.exit(0);
}

const clientId = process.env.GMAIL_CLIENT_ID?.trim();
const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();
const clientMode = resolveOAuthClientMode({
  clientType: process.env.GMAIL_OAUTH_CLIENT_TYPE,
  clientSecret,
});
const defaultPort = 3000;
const scopeProfile: GmailScopeProfile =
  process.env.GMAIL_OAUTH_SCOPE_PROFILE === "readonly" ? "readonly" : "modify";

if (!clientId || (clientMode === "confidential" && !clientSecret)) {
  console.error(
    clientMode === "confidential"
      ? "❌ Error: GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET must be set in .env or environment (or set GMAIL_OAUTH_CLIENT_TYPE=public for a PKCE-only public client)."
      : "❌ Error: GMAIL_CLIENT_ID must be set in .env or environment.",
  );
  console.error("Example:");
  console.error(
    "  GMAIL_CLIENT_ID=your-id.apps.googleusercontent.com GMAIL_CLIENT_SECRET=your-secret npm run auth:gmail\n",
  );
  process.exit(1);
}

let redirectUri = "";
try {
  redirectUri = resolveGmailRedirectUri({
    configured: process.env.GMAIL_REDIRECT_URI,
    defaultLocal: `http://localhost:${defaultPort}/auth/google/callback`,
    requiredPath: "/auth/google/callback",
  });
  const parsed = new URL(redirectUri);
  if (!isLoopbackRedirectHost(parsed.hostname) || parsed.protocol !== "http:") {
    throw new Error(
      "The CLI helper only listens on a loopback http callback. Use hosted Studio with GMAIL_REDIRECT_URI on your HTTPS domain for real-domain redirects (see docs/oauth-setup.md).",
    );
  }
} catch (err) {
  console.error(`❌ ${redactText(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
}
const redirectUrl = new URL(redirectUri);
const port = Number(redirectUrl.port || 80);
const callbackPath = redirectUrl.pathname;
const pkce = createPkcePair();
const oauthState = randomUUID();
const authUrl = buildGmailAuthUrl({
  clientId,
  redirectUri,
  state: oauthState,
  pkce,
  scopes: resolveGmailOAuthScopes(scopeProfile),
});

console.log("\n=======================================================");
console.log("          GMAIL MULTI-ACCOUNT OAUTH2 SETUP             ");
console.log("=======================================================\n");
if (opts.accountId) {
  console.log(`Target Account ID: ${opts.accountId}${opts.label ? ` (${opts.label})` : ""}`);
}
console.log("1. Open the following URL in your browser:\n");
console.log(authUrl.toString());
console.log("\n2. Choose the Google account you want to connect and grant Gmail permissions.");
console.log(
  `   Client mode: ${clientMode}${clientMode === "confidential" ? " (backend secret)" : " (PKCE-only, no secret)"}; scope profile: ${scopeProfile}`,
);
console.log(`3. Waiting for Google callback on ${redirectUri}...\n`);

const server = createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url ?? "/", `http://localhost:${port}`);
    if (reqUrl.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Gmail OAuth Helper Ready");
    } else if (reqUrl.pathname === callbackPath && req.method === "GET") {
      const code = reqUrl.searchParams.get("code");
      const error = reqUrl.searchParams.get("error");
      const returnedState = reqUrl.searchParams.get("state") || "";

      if (returnedState !== oauthState) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Invalid or missing OAuth state. Restart the auth command and try again.");
        console.error("❌ OAuth state mismatch; refusing token exchange.");
        return;
      }

      if (error) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(`<h1>Authentication Failed</h1><p>${error}</p>`);
        console.error(`❌ Authentication error from Google: ${error}`);
        server.close();
        process.exit(1);
      }

      if (!code) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("No code provided.");
        return;
      }

      const tokenBody = buildTokenExchangeBody({
        code,
        redirectUri,
        clientId,
        clientSecret: clientMode === "confidential" ? clientSecret : undefined,
        clientMode,
        codeVerifier: pkce.verifier,
      });
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody,
      });

      if (!tokenRes.ok) {
        const errText = redactText(await tokenRes.text());
        res.writeHead(500, { "Content-Type": "text/html" });
        res.end(`<h1>Token Exchange Failed</h1><pre>${errText}</pre>`);
        console.error(`❌ Failed to exchange code for tokens: ${errText}`);
        server.close();
        process.exit(1);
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
          }).getProfile();
          emailAddress = profile.emailAddress;
        } catch {
          // Non-fatal
        }
      }

      const existing = accountStore.load().accounts;
      const targetId =
        opts.accountId ??
        (emailAddress
          ? (existing.find((a) => a.emailAddress?.toLowerCase() === emailAddress.toLowerCase())
              ?.id ??
            deriveAccountIdFromEmail(
              emailAddress,
              existing.map((a) => a.id),
            ))
          : "personal");

      const saved = accountStore.upsertAccount(
        {
          id: targetId,
          label: opts.label,
          emailAddress,
          refreshToken: tokenData.refresh_token,
          accessToken: tokenData.access_token,
        },
        true,
      );

      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`
        <h1>Success!</h1>
        <p>Connected <strong>${saved.emailAddress ?? saved.id}</strong> (account id: <code>${saved.id}</code>).</p>
        <p>You can close this window and return to your terminal.</p>
      `);

      console.log(
        `✅ Connected Gmail account: ${saved.emailAddress ?? "(unknown)"} (id: "${saved.id}")`,
      );
      console.log(`💾 Saved encrypted credentials to ${accountStore.filePath}`);
      console.log(
        "   Tokens are encrypted at rest (see docs/local-data-safety.md). Legacy GMAIL_REFRESH_TOKEN/GMAIL_ACCESS_TOKEN in .env are no longer written automatically.",
      );
      if (process.env.GMAIL_REFRESH_TOKEN || process.env.GMAIL_ACCESS_TOKEN) {
        console.warn(
          "⚠️ Legacy GMAIL_REFRESH_TOKEN/GMAIL_ACCESS_TOKEN are still set in .env/env; remove them to avoid plaintext token copies and duplicate env-fallback credentials.",
        );
      }

      server.close();
      process.exit(0);
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Page Not Found");
    }
  } catch (err) {
    const message = redactText(err instanceof Error ? err.message : String(err));
    console.error("❌ Unexpected error:", message);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal server error.");
    server.close();
    process.exit(1);
  }
});

server.listen(port, () => {
  console.log(`OAuth callback server listening on http://localhost:${port}`);
});
