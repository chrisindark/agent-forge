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
 */
import { createServer } from "node:http";
import { URL } from "node:url";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import dotenv from "dotenv";
import { resolve } from "node:path";
import { GmailClient } from "../src/tools/gmail/gmail-client.js";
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

const clientId = process.env.GMAIL_CLIENT_ID;
const clientSecret = process.env.GMAIL_CLIENT_SECRET;
const port = 3000;
const redirectUri = `http://localhost:${port}/auth/google/callback`;
const scopes = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.labels",
];
const scope = scopes.join(" ");

if (!clientId || !clientSecret) {
  console.error(
    "❌ Error: GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET must be set in .env or environment.",
  );
  console.error("Example:");
  console.error(
    "  GMAIL_CLIENT_ID=your-id.apps.googleusercontent.com GMAIL_CLIENT_SECRET=your-secret npm run auth:gmail\n",
  );
  process.exit(1);
}

const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
authUrl.searchParams.set("client_id", clientId);
authUrl.searchParams.set("redirect_uri", redirectUri);
authUrl.searchParams.set("response_type", "code");
authUrl.searchParams.set("scope", scope);
authUrl.searchParams.set("access_type", "offline");
authUrl.searchParams.set("prompt", "consent select_account");

console.log("\n=======================================================");
console.log("          GMAIL MULTI-ACCOUNT OAUTH2 SETUP             ");
console.log("=======================================================\n");
if (opts.accountId) {
  console.log(`Target Account ID: ${opts.accountId}${opts.label ? ` (${opts.label})` : ""}`);
}
console.log("1. Open the following URL in your browser:\n");
console.log(authUrl.toString());
console.log("\n2. Choose the Google account you want to connect and grant Gmail permissions.");
console.log(`3. Waiting for Google callback on ${redirectUri}...\n`);

const server = createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url ?? "/", `http://localhost:${port}`);
    if (reqUrl.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Gmail OAuth Helper Ready");
    } else if (reqUrl.pathname === "/auth/google/callback" && req.method === "GET") {
      const code = reqUrl.searchParams.get("code");
      const error = reqUrl.searchParams.get("error");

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

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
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
      console.log(`💾 Saved credentials to ${accountStore.filePath}`);

      // Sync .env only for the primary "personal" account or if .env has no refresh token yet
      const envPath = resolve(import.meta.dirname, "../.env");
      if (
        existsSync(envPath) &&
        tokenData.refresh_token &&
        (saved.id === "personal" || !process.env.GMAIL_REFRESH_TOKEN)
      ) {
        let envContent = readFileSync(envPath, "utf8");
        if (envContent.includes("GMAIL_REFRESH_TOKEN=")) {
          envContent = envContent.replace(
            /GMAIL_REFRESH_TOKEN=.*$/m,
            `GMAIL_REFRESH_TOKEN=${tokenData.refresh_token}`,
          );
        } else {
          envContent += `\nGMAIL_REFRESH_TOKEN=${tokenData.refresh_token}`;
        }
        if (tokenData.access_token) {
          if (envContent.includes("GMAIL_ACCESS_TOKEN=")) {
            envContent = envContent.replace(
              /GMAIL_ACCESS_TOKEN=.*$/m,
              `GMAIL_ACCESS_TOKEN=${tokenData.access_token}`,
            );
          } else {
            envContent += `\nGMAIL_ACCESS_TOKEN=${tokenData.access_token}`;
          }
        }
        writeFileSync(envPath, envContent, "utf8");
        console.log("💾 Synced primary tokens in .env!");
      }

      server.close();
      process.exit(0);
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Page Not Found");
    }
  } catch (err) {
    console.error("❌ Unexpected error:", err);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal server error.");
    server.close();
    process.exit(1);
  }
});

server.listen(port, () => {
  console.log(`OAuth callback server listening on http://localhost:${port}`);
});
