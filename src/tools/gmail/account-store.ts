/**
 * Multi-account Gmail OAuth credential & profile registry.
 *
 * Stores per-account OAuth2 refresh/access tokens and discovered email addresses
 * in `<baseDir>/gmail-accounts.json` (gitignored under `data/`), enabling multiple
 * personal/work Gmail accounts to share the same Google Cloud OAuth Client
 * (`GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET`).
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { GmailClient } from "./gmail-client.js";
import { createTokenCipher, isEncryptedToken, type TokenCipher } from "./token-cipher.js";

export interface GmailAccountRecord {
  /** Stable slug / tenant ID used for SQLite isolation (e.g. "personal", "work"). */
  id: string;
  /** Human-readable display label (e.g. "Personal", "Work Gmail"). */
  label: string;
  /** Verified Gmail address from Gmail `/users/me/profile` API. */
  emailAddress?: string;
  /** OAuth2 refresh token for this account (never returned by Studio APIs). */
  refreshToken?: string;
  /** Cached OAuth2 access token (never returned by Studio APIs). */
  accessToken?: string;
  /** ISO timestamp when this account entry was created or updated. */
  updatedAt: string;
}

export interface GmailAccountsFile {
  activeAccountId?: string;
  accounts: GmailAccountRecord[];
}

/** Safe public projection stripped of secret OAuth tokens. */
export interface GmailAccountSummary {
  id: string;
  label: string;
  emailAddress?: string;
  configured: boolean;
  isActive: boolean;
  source: "store" | "env" | "store+env" | "discovered";
  updatedAt?: string;
}

export interface GmailEnvFallback {
  GMAIL_REFRESH_TOKEN?: string;
  GMAIL_ACCESS_TOKEN?: string;
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
}

export interface ResolvedGmailCredentials {
  accountId: string;
  label: string;
  emailAddress?: string;
  accessToken?: string;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  configured: boolean;
}

export function sanitizeAccountId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "personal";
}

/**
 * Derives a readable, filesystem-safe account ID from an email address,
 * avoiding collisions with any existing IDs.
 */
export function deriveAccountIdFromEmail(emailAddress: string, existingIds: string[] = []): string {
  const normalized = emailAddress.trim().toLowerCase();
  const [localPart = "account", domainPart = ""] = normalized.split("@");
  const base = sanitizeAccountId(localPart);
  const used = new Set(existingIds.map((id) => id.toLowerCase()));

  if (!used.has(base)) return base;

  if (domainPart) {
    const withDomain = sanitizeAccountId(`${localPart}-${domainPart}`);
    if (!used.has(withDomain)) return withDomain;
  }

  let idx = 2;
  while (used.has(`${base}-${idx}`)) {
    idx++;
  }
  return `${base}-${idx}`;
}

export interface GmailAccountStoreOptions {
  baseDir?: string;
  filePath?: string;
  /** Inject a custom TokenCipher (e.g. KMS/secret-manager wrapper in tests/hosts). */
  tokenCipher?: TokenCipher;
  /** Explicit encryption secret; defaults to GMAIL_TOKEN_ENCRYPTION_KEY or a local key file. */
  encryptionKey?: string;
}

export class GmailAccountStore {
  public readonly baseDir: string;
  public readonly filePath: string;
  private readonly injectedCipher?: TokenCipher;
  private readonly encryptionKey?: string;
  private readonly keyFilePath: string;
  private cachedCipher?: TokenCipher;

  constructor(opts?: GmailAccountStoreOptions) {
    this.baseDir = opts?.baseDir ?? resolve(process.cwd(), "data");
    this.filePath = opts?.filePath ?? resolve(this.baseDir, "gmail-accounts.json");
    this.injectedCipher = opts?.tokenCipher;
    this.encryptionKey = opts?.encryptionKey;
    this.keyFilePath = resolve(this.baseDir, ".gmail-token.key");
  }

  private getCipher(): TokenCipher {
    if (this.injectedCipher) return this.injectedCipher;
    if (!this.cachedCipher) {
      this.cachedCipher = createTokenCipher({
        key: this.encryptionKey,
        keyFilePath: this.keyFilePath,
        requireExplicitKey: process.env.NODE_ENV === "production",
      });
    }
    return this.cachedCipher;
  }

  /**
   * Loads the accounts file, decrypting encrypted OAuth tokens and migrating
   * any legacy plaintext tokens to encrypted form on read. In-memory records
   * hold plaintext tokens; on-disk JSON holds `enc:v1:...` envelopes only.
   */
  load(): GmailAccountsFile {
    if (!existsSync(this.filePath)) {
      return { accounts: [] };
    }
    const raw = readFileSync(this.filePath, "utf8");
    let parsed: Partial<GmailAccountsFile>;
    try {
      parsed = JSON.parse(raw) as Partial<GmailAccountsFile>;
    } catch {
      return { accounts: [] };
    }

    let needsMigration = false;
    const rawAccounts = Array.isArray(parsed.accounts)
      ? (parsed.accounts as GmailAccountRecord[])
      : [];
    const accounts = rawAccounts.map((acc) => {
      const out: GmailAccountRecord = { ...acc };
      if (typeof out.refreshToken === "string" && out.refreshToken.length > 0) {
        if (isEncryptedToken(out.refreshToken)) {
          out.refreshToken = this.getCipher().decrypt(out.refreshToken);
        } else {
          needsMigration = true;
        }
      }
      if (typeof out.accessToken === "string" && out.accessToken.length > 0) {
        if (isEncryptedToken(out.accessToken)) {
          out.accessToken = this.getCipher().decrypt(out.accessToken);
        } else {
          needsMigration = true;
        }
      }
      return out;
    });

    const result: GmailAccountsFile = {
      activeAccountId:
        typeof parsed.activeAccountId === "string" && parsed.activeAccountId.trim()
          ? parsed.activeAccountId.trim()
          : undefined,
      accounts,
    };

    if (needsMigration) {
      // Rewrite legacy plaintext token fields immediately as encrypted envelopes.
      this.save(result);
    }
    return result;
  }

  save(data: GmailAccountsFile): void {
    const cipher = this.getCipher();
    const out: GmailAccountsFile = {
      activeAccountId: data.activeAccountId,
      accounts: data.accounts.map((acc) => ({
        ...acc,
        refreshToken:
          acc.refreshToken === undefined
            ? undefined
            : isEncryptedToken(acc.refreshToken)
              ? acc.refreshToken
              : cipher.encrypt(acc.refreshToken),
        accessToken:
          acc.accessToken === undefined
            ? undefined
            : isEncryptedToken(acc.accessToken)
              ? acc.accessToken
              : cipher.encrypt(acc.accessToken),
      })),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(out, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
    renameSync(tmpPath, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
  }

  private discoverDatabaseIds(): string[] {
    const candidateDirs = [this.baseDir, resolve(this.baseDir, "tenants")];
    const found: string[] = [];
    for (const dir of candidateDirs) {
      if (!existsSync(dir)) continue;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (
            entry.isDirectory() &&
            existsSync(resolve(dir, entry.name, "triage.db")) &&
            !found.includes(entry.name)
          ) {
            found.push(entry.name);
          }
        }
      } catch {
        // Ignore unreadable directory
      }
    }
    return found;
  }

  private mergeAccounts(env?: GmailEnvFallback): {
    activeAccountId: string;
    records: Array<GmailAccountRecord & { source: GmailAccountSummary["source"] }>;
  } {
    const file = this.load();
    const envRefresh =
      env !== undefined ? (env.GMAIL_REFRESH_TOKEN ?? "") : (process.env.GMAIL_REFRESH_TOKEN ?? "");
    const envAccess =
      env !== undefined ? (env.GMAIL_ACCESS_TOKEN ?? "") : (process.env.GMAIL_ACCESS_TOKEN ?? "");
    const hasEnvTokens = Boolean(envRefresh || envAccess);

    const byId = new Map<string, GmailAccountRecord & { source: GmailAccountSummary["source"] }>();

    for (const acc of file.accounts) {
      byId.set(acc.id, { ...acc, source: "store" });
    }

    // Merge .env fallback tokens under "personal" if not already assigned to a stored account
    if (hasEnvTokens) {
      const envTokenAlreadyStored = Array.from(byId.values()).some(
        (a) =>
          (envRefresh && a.refreshToken === envRefresh) ||
          (envAccess && a.accessToken === envAccess),
      );
      const personal = byId.get("personal");
      if (personal) {
        if (!personal.refreshToken && envRefresh) {
          personal.refreshToken = envRefresh;
          personal.source = "store+env";
        }
        if (!personal.accessToken && envAccess) {
          personal.accessToken = envAccess;
          personal.source = "store+env";
        }
      } else if (!envTokenAlreadyStored) {
        byId.set("personal", {
          id: "personal",
          label: "Personal",
          refreshToken: envRefresh || undefined,
          accessToken: envAccess || undefined,
          updatedAt: new Date(0).toISOString(),
          source: "env",
        });
      }
    }

    // Discover any existing SQLite tenant folders not yet listed
    for (const dbId of this.discoverDatabaseIds()) {
      if (!byId.has(dbId)) {
        byId.set(dbId, {
          id: dbId,
          label: dbId,
          updatedAt: new Date(0).toISOString(),
          source: "discovered",
        });
      }
    }

    if (byId.size === 0) {
      byId.set("personal", {
        id: "personal",
        label: "Personal",
        updatedAt: new Date(0).toISOString(),
        source: "discovered",
      });
    }

    const records = Array.from(byId.values());
    const activeValid =
      file.activeAccountId && byId.has(file.activeAccountId) ? file.activeAccountId : undefined;
    const firstConfigured = records.find((r) => Boolean(r.refreshToken || r.accessToken));
    const activeAccountId = activeValid ?? firstConfigured?.id ?? records[0]?.id ?? "personal";

    return { activeAccountId, records };
  }

  listAccounts(env?: GmailEnvFallback): GmailAccountSummary[] {
    const { activeAccountId, records } = this.mergeAccounts(env);
    return records.map((r) => ({
      id: r.id,
      label: r.label,
      emailAddress: r.emailAddress,
      configured: Boolean(r.refreshToken || r.accessToken),
      isActive: r.id === activeAccountId,
      source: r.source,
      updatedAt: r.updatedAt,
    }));
  }

  getActiveAccountId(env?: GmailEnvFallback): string {
    return this.mergeAccounts(env).activeAccountId;
  }

  setActiveAccount(accountId: string, env?: GmailEnvFallback): GmailAccountSummary {
    const resolved = this.resolveAccountId(accountId, env);
    const file = this.load();
    // Ensure the account is persisted in the file if it came from env or disk discovery
    if (!file.accounts.some((a) => a.id === resolved)) {
      const merged = this.mergeAccounts(env).records.find((r) => r.id === resolved);
      if (merged) {
        file.accounts.push({
          id: merged.id,
          label: merged.label,
          emailAddress: merged.emailAddress,
          refreshToken: merged.refreshToken,
          accessToken: merged.accessToken,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    file.activeAccountId = resolved;
    this.save(file);
    const updated = this.listAccounts(env).find((a) => a.id === resolved);
    return (
      updated ?? {
        id: resolved,
        label: resolved,
        configured: false,
        isActive: true,
        source: "store",
      }
    );
  }

  /**
   * Resolves either an account ID (e.g. "work") or an email address (e.g. "work@gmail.com")
   * to the canonical account ID.
   */
  resolveAccountId(idOrEmail: string, env?: GmailEnvFallback): string {
    const trimmed = idOrEmail.trim();
    const { records } = this.mergeAccounts(env);
    const byId = records.find((r) => r.id.toLowerCase() === trimmed.toLowerCase());
    if (byId) return byId.id;
    const byEmail = records.find(
      (r) => r.emailAddress && r.emailAddress.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byEmail) return byEmail.id;
    return sanitizeAccountId(trimmed);
  }

  upsertAccount(
    input: {
      id?: string;
      label?: string;
      emailAddress?: string;
      refreshToken?: string;
      accessToken?: string;
    },
    setAsActive = true,
  ): GmailAccountRecord {
    const file = this.load();
    const emailLower = input.emailAddress?.trim().toLowerCase();

    // Match by explicit ID first, then by email address to avoid duplicates
    let existingIdx = input.id
      ? file.accounts.findIndex(
          (a) => a.id.toLowerCase() === sanitizeAccountId(input.id!).toLowerCase(),
        )
      : -1;

    if (existingIdx === -1 && emailLower) {
      existingIdx = file.accounts.findIndex(
        (a) => a.emailAddress?.trim().toLowerCase() === emailLower,
      );
    }

    const existing = existingIdx >= 0 ? file.accounts[existingIdx] : undefined;
    const id =
      existing?.id ??
      (input.id
        ? sanitizeAccountId(input.id)
        : input.emailAddress
          ? deriveAccountIdFromEmail(
              input.emailAddress,
              file.accounts.map((a) => a.id),
            )
          : "personal");

    const record: GmailAccountRecord = {
      id,
      label:
        input.label?.trim() ||
        existing?.label ||
        (id === "personal" ? "Personal" : input.emailAddress || id),
      emailAddress: input.emailAddress?.trim() || existing?.emailAddress,
      refreshToken: input.refreshToken || existing?.refreshToken,
      accessToken: input.accessToken || existing?.accessToken,
      updatedAt: new Date().toISOString(),
    };

    if (existingIdx >= 0) {
      file.accounts[existingIdx] = record;
    } else {
      file.accounts.push(record);
    }

    if (setAsActive) {
      file.activeAccountId = record.id;
    }

    this.save(file);
    return record;
  }

  updateEmailAddress(accountId: string, emailAddress: string, env?: GmailEnvFallback): void {
    const file = this.load();
    const idx = file.accounts.findIndex((a) => a.id === accountId);
    if (idx >= 0) {
      file.accounts[idx] = {
        ...file.accounts[idx]!,
        emailAddress,
        updatedAt: new Date().toISOString(),
      };
      this.save(file);
      return;
    }

    // Account came from .env fallback; persist lightweight profile metadata without duplicating secrets if avoidable
    const merged = this.mergeAccounts(env).records.find((r) => r.id === accountId);
    file.accounts.push({
      id: accountId,
      label: merged?.label ?? (accountId === "personal" ? "Personal" : accountId),
      emailAddress,
      updatedAt: new Date().toISOString(),
    });
    this.save(file);
  }

  /**
   * Persists refreshed/rotated tokens for a stored account (encrypted at rest).
   * Returns false when the account is not in the store (e.g. env-only fallback).
   */
  updateTokens(
    accountId: string,
    tokens: { accessToken?: string; refreshToken?: string },
  ): boolean {
    const file = this.load();
    const idx = file.accounts.findIndex((a) => a.id === accountId);
    if (idx < 0) return false;
    const existing = file.accounts[idx]!;
    file.accounts[idx] = {
      ...existing,
      accessToken: tokens.accessToken ?? existing.accessToken,
      refreshToken: tokens.refreshToken ?? existing.refreshToken,
      updatedAt: new Date().toISOString(),
    };
    this.save(file);
    return true;
  }

  removeAccount(accountId: string): boolean {
    const file = this.load();
    const before = file.accounts.length;
    file.accounts = file.accounts.filter((a) => a.id !== accountId);
    if (file.activeAccountId === accountId) {
      file.activeAccountId = file.accounts[0]?.id;
    }
    this.save(file);
    return file.accounts.length < before;
  }

  resolveCredentials(idOrEmail?: string, env?: GmailEnvFallback): ResolvedGmailCredentials {
    const { activeAccountId, records } = this.mergeAccounts(env);
    const targetId = idOrEmail ? this.resolveAccountId(idOrEmail, env) : activeAccountId;
    const match = records.find((r) => r.id === targetId);

    const clientId = env !== undefined ? env.GMAIL_CLIENT_ID : process.env.GMAIL_CLIENT_ID;
    const clientSecret =
      env !== undefined ? env.GMAIL_CLIENT_SECRET : process.env.GMAIL_CLIENT_SECRET;

    if (!match) {
      return {
        accountId: targetId,
        label: targetId,
        clientId,
        clientSecret,
        configured: false,
      };
    }

    return {
      accountId: match.id,
      label: match.label,
      emailAddress: match.emailAddress,
      accessToken: match.accessToken,
      refreshToken: match.refreshToken,
      clientId,
      clientSecret,
      configured: Boolean(match.refreshToken || match.accessToken),
    };
  }
}

/**
 * Resolves credentials for the requested (or active) Gmail account, creates a
 * `GmailClient`, and lazily discovers + caches its `emailAddress` via `/profile`.
 */
export async function resolveAndVerifyGmailAccount(opts: {
  accountStore: GmailAccountStore;
  requestedAccount?: string;
  env?: GmailEnvFallback;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ creds: ResolvedGmailCredentials; client: GmailClient }> {
  const creds = opts.accountStore.resolveCredentials(opts.requestedAccount, opts.env);
  const client = new GmailClient({
    accessToken: creds.accessToken,
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    refreshToken: creds.refreshToken,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
    onTokenRefresh: (tokens) => {
      opts.accountStore.updateTokens(creds.accountId, tokens);
    },
  });

  if (creds.configured && !creds.emailAddress) {
    try {
      const profile = await client.getProfile();
      if (profile.emailAddress) {
        opts.accountStore.updateEmailAddress(creds.accountId, profile.emailAddress, opts.env);
        creds.emailAddress = profile.emailAddress;
      }
    } catch {
      // Non-fatal: continue with accountId if profile probe fails
    }
  }

  return { creds, client };
}
