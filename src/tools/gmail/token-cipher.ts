/**
 * Envelope-style token encryption for Gmail OAuth credentials at rest.
 *
 * Tokens are encrypted with AES-256-GCM and stored as:
 *   `enc:v1:<iv_b64>:<auth_tag_b64>:<ciphertext_b64>`
 *
 * Key resolution:
 * 1. Explicit `key` (tests / host-provided KMS/secret wrapper).
 * 2. `GMAIL_TOKEN_ENCRYPTION_KEY` env var (base64-32, hex-64, or passphrase
 *    hashed to 32 bytes with SHA-256).
 * 3. Local key file `<baseDir>/.gmail-token.key` (0600) for local development.
 *
 * Production (`NODE_ENV=production`) requires an explicit key
 * (`GMAIL_TOKEN_ENCRYPTION_KEY` or injected cipher) — the local auto-generated
 * key file is refused so tokens are never protected by a key sitting beside
 * them in a deployed filesystem.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const PREFIX = "enc:v1:";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;

export interface TokenCipher {
  encrypt(plaintext: string): string;
  decrypt(payload: string): string;
}

export function isEncryptedToken(value: string): boolean {
  return value.startsWith(PREFIX);
}

function deriveKey(secret: string): Buffer {
  const trimmed = secret.trim();
  if (!trimmed) {
    throw new Error("Gmail token encryption key is empty.");
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === KEY_BYTES) {
    return b64;
  }
  return createHash("sha256").update(trimmed, "utf8").digest();
}

export class AesGcmTokenCipher implements TokenCipher {
  private readonly key: Buffer;

  constructor(key: Buffer | string) {
    const keyBuf = typeof key === "string" ? deriveKey(key) : key;
    if (keyBuf.length !== KEY_BYTES) {
      throw new Error(`Gmail token encryption key must be ${KEY_BYTES} bytes.`);
    }
    this.key = Buffer.from(keyBuf);
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
  }

  decrypt(payload: string): string {
    if (!isEncryptedToken(payload)) {
      throw new Error("Token payload is not encrypted with the expected envelope format.");
    }
    const parts = payload.slice(PREFIX.length).split(":");
    if (parts.length !== 3) {
      throw new Error("Malformed encrypted token payload.");
    }
    const [ivB64, tagB64, dataB64] = parts as [string, string, string];
    try {
      const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(ivB64, "base64"));
      decipher.setAuthTag(Buffer.from(tagB64, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(dataB64, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new Error(
        "Failed to decrypt Gmail OAuth token (wrong GMAIL_TOKEN_ENCRYPTION_KEY or corrupted store).",
      );
    }
  }
}

export interface CreateTokenCipherOptions {
  /** Explicit key (takes precedence over env/key file). */
  key?: string;
  /** Local key file path used when no explicit key is available. */
  keyFilePath: string;
  /** Refuse local auto-generated key file (production mode). */
  requireExplicitKey?: boolean;
}

export function createTokenCipher(opts: CreateTokenCipherOptions): TokenCipher {
  const envKey = (opts.key ?? process.env.GMAIL_TOKEN_ENCRYPTION_KEY ?? "").trim();
  if (envKey) {
    return new AesGcmTokenCipher(envKey);
  }
  if (opts.requireExplicitKey) {
    throw new Error(
      "GMAIL_TOKEN_ENCRYPTION_KEY is required to encrypt Gmail OAuth tokens in production mode.",
    );
  }

  let rawKey: string;
  if (existsSync(opts.keyFilePath)) {
    rawKey = readFileSync(opts.keyFilePath, "utf8").trim();
    try {
      chmodSync(opts.keyFilePath, 0o600);
    } catch {
      // Best-effort permission tightening on existing key files.
    }
  } else {
    rawKey = randomBytes(KEY_BYTES).toString("base64");
    mkdirSync(dirname(opts.keyFilePath), { recursive: true });
    writeFileSync(opts.keyFilePath, `${rawKey}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(opts.keyFilePath, 0o600);
    } catch {
      // Best-effort on filesystems that do not support chmod.
    }
  }
  return new AesGcmTokenCipher(rawKey);
}
