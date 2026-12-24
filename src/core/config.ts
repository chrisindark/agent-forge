/**
 * Environment-driven configuration (SPEC §10).
 *
 * Secrets come from the environment or a local `.env` — never committed.
 */
import { z } from "zod";

const EnvSchema = z.object({
  // LLM endpoint (OpenAI-compatible). Works with Ollama, Hugging Face, OpenAI,
  // vLLM, LM Studio, or any compatible gateway.
  LLM_BASE_URL: z.string().default("http://127.0.0.1:11434"),
  LLM_API_KEY: z.string().default(""),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  LLM_CHAT_COMPLETIONS_PATH: z.string().default("/v1/chat/completions"),
  LLM_AUTH_TYPE: z.enum(["x-api-key", "bearer", "none"]).default("none"),
  /** Send AGENT_PROVIDER as `service_name` in chat body for gateways that require it. */
  LLM_SEND_SERVICE_NAME: z.enum(["true", "false", "auto"]).default("auto"),

  // Backward-compat aliases (used only when LLM_* not explicitly set).
  GATEWAY_URL: z.string().default(""),
  GATEWAY_API_KEY: z.string().default(""),

  GMAIL_REFRESH_TOKEN: z.string().default(""),
  GMAIL_ACCESS_TOKEN: z.string().default(""),
  /** Explicit OAuth redirect URI; non-loopback hosts must be https://. */
  GMAIL_REDIRECT_URI: z.string().default(""),
  /** OAuth scope profile: "modify" (default triage) or "readonly" (beta preview). */
  GMAIL_OAUTH_SCOPE_PROFILE: z.enum(["modify", "readonly"]).default("modify"),
  /** Public PKCE-only clients omit the secret; confidential backends send it. */
  GMAIL_OAUTH_CLIENT_TYPE: z.enum(["confidential", "public"]).default("confidential"),
  /** Key for encrypting Gmail OAuth tokens at rest (required in production). */
  GMAIL_TOKEN_ENCRYPTION_KEY: z.string().default(""),

  AGENT_PROVIDER: z.string().default("ollama"),
  AGENT_MODEL: z.string().default("qwen2.5:3b"),
  AGENT_TENANT_ID: z.string().optional(),
  AGENT_USER_ID: z.string().default("ops-agent"),
  /** Optional; binds a cache scope. */
  AGENT_SESSION_ID: z.string().optional(),

  MAX_STEPS: z.coerce.number().int().positive().default(8),
  TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  MAX_TOKENS: z.coerce.number().int().positive().default(1024),
  TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /**
   * Optional shared secret for the Studio control plane. When empty (default),
   * Studio keeps relying on its local-only transport guards alone.
   */
  STUDIO_AUTH_TOKEN: z.string().default(""),
  /** Optional hard stop on total run tokens. */
  RUN_BUDGET_TOKENS: z.coerce.number().int().positive().default(50_000),

  // Phase 2 / L9 Supabase Postgres + Auth (server-only secrets; never in clients).
  /** Runtime Postgres connection (Supabase transaction pooler, agent_forge_app role). */
  DATABASE_URL: z.string().default(""),
  /** Migration/direct connection (Supabase session pooler/direct port 5432). */
  MIGRATION_DATABASE_URL: z.string().default(""),
  /** Vercel/Neon-style direct URL fallback when MIGRATION_DATABASE_URL is unset. */
  DIRECT_URL: z.string().default(""),
  APP_DB_ROLE: z.string().default("agent_forge_app"),
  APP_DB_PASSWORD: z.string().default(""),
  DATABASE_SSL: z.enum(["disable", "require", "verify-full"]).default("require"),
  DATABASE_SSL_REJECT_UNAUTHORIZED: z.enum(["true", "false"]).default("true"),
  DATABASE_SSL_ROOT_CERT: z.string().default(""),
  PG_POOL_MAX: z.coerce.number().int().positive().default(5),
  PG_POOL_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  SUPABASE_URL: z.string().default(""),
  SUPABASE_JWKS_URL: z.string().default(""),
  SUPABASE_JWT_ISSUER: z.string().default(""),
  SUPABASE_JWT_AUDIENCE: z.string().default("authenticated"),
  SUPABASE_JWT_ALGORITHMS: z.string().default("ES256,RS256"),
  SUPABASE_AUTH_ENABLED: z.enum(["true", "false"]).default("false"),
  /** Server-only Supabase admin key (never exposed to clients/bundles). */
  SUPABASE_SECRET_KEY: z.string().default(""),
  /** Legacy service-role key alias (server-only). */
  SUPABASE_SERVICE_ROLE_KEY: z.string().default(""),
  /** Comma-separated Supabase user ids allowed platform-admin access. */
  PLATFORM_ADMIN_USER_IDS: z.string().default(""),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export type EnvLike = Record<string, string | undefined>;

/**
 * Load and validate config from an env-like record (defaults to `process.env`).
 * Throws a readable `ConfigError` listing every invalid field at once.
 */
export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join("\n  - ")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: EnvLike = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => {
      const key = i.path.join(".") || "(root)";
      return `${key}: ${i.message}`;
    });
    throw new ConfigError(issues);
  }
  const cfg = parsed.data;
  // Normalize so path joins in the client are predictable.
  cfg.GATEWAY_URL = cfg.GATEWAY_URL.replace(/\/+$/, "");
  const explicitLlmBase = (env.LLM_BASE_URL ?? "").trim();
  const legacyGateway = (env.GATEWAY_URL ?? "").trim();
  cfg.LLM_BASE_URL = (explicitLlmBase || legacyGateway || cfg.LLM_BASE_URL).replace(/\/+$/, "");
  const explicitLlmKey = (env.LLM_API_KEY ?? "").trim();
  const legacyGatewayKey = (env.GATEWAY_API_KEY ?? "").trim();
  cfg.LLM_API_KEY = explicitLlmKey || legacyGatewayKey || cfg.LLM_API_KEY;
  if (!cfg.LLM_CHAT_COMPLETIONS_PATH.startsWith("/")) {
    cfg.LLM_CHAT_COMPLETIONS_PATH = `/${cfg.LLM_CHAT_COMPLETIONS_PATH}`;
  }
  if (cfg.LLM_SEND_SERVICE_NAME === "auto") {
    (cfg as unknown as Record<string, string>).LLM_SEND_SERVICE_NAME =
      cfg.LLM_AUTH_TYPE === "x-api-key" ? "true" : "false";
  }

  const effectiveKey = cfg.LLM_API_KEY;
  if (cfg.LLM_AUTH_TYPE !== "none" && !effectiveKey) {
    throw new ConfigError([
      "LLM_API_KEY: required unless LLM_AUTH_TYPE=none (GATEWAY_API_KEY accepted as legacy alias)",
    ]);
  }
  return cfg;
}
