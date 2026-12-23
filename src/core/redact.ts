/**
 * Secret redaction helpers for logs, run records, events, persisted errors and
 * API error responses.
 *
 * Two layers of defense:
 * 1. Key-based redaction for object fields that commonly hold credentials
 *    (`accessToken`, `refreshToken`, `apiKey`, `clientSecret`, `authorization`,
 *    `password`, ...).
 * 2. Pattern redaction for credential-shaped strings (Google OAuth tokens,
 *    Bearer headers, key=value / JSON token fields, common API key prefixes).
 */

const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_RE =
  /^(?:access_?token|refresh_?token|id_?token|token|api_?key|client_?secret|secret|password|passwd|authorization|cookie|set-cookie|session_?token|auth_?token|code)$/i;

const STRING_PATTERNS: Array<[RegExp, string]> = [
  // Authorization: Bearer <token>
  [/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]"],
  // Google OAuth access tokens (ya29...) and refresh tokens (1//...)
  [/\bya29\.[A-Za-z0-9._~+/-]+/g, REDACTED],
  [/\b1\/\/[A-Za-z0-9._~+/-]+/g, REDACTED],
  // token=value / token":"value" style fields
  [
    /((?:access_?token|refresh_?token|id_?token|client_?secret|api_?key|password|token)["']?\s*[:=]\s*["']?)([^"'&\s,}]+)/gi,
    "$1[REDACTED]",
  ],
  // Common provider key prefixes
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\bhf_[A-Za-z0-9]{8,}\b/g, REDACTED],
  [/\beg_[A-Za-z0-9_-]{8,}\b/g, REDACTED],
];

/** Redacts credential-shaped substrings from a text message. */
export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of STRING_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function redactPrimitiveOrString(value: string, key?: string): string {
  if (key && SENSITIVE_KEY_RE.test(key)) return REDACTED;
  return redactText(value);
}

/**
 * Recursively returns a redacted copy of a value. Sensitive object keys are
 * replaced wholesale; all strings are passed through `redactText`.
 */
export function redactValue<T>(value: T, key?: string, seen = new WeakSet<object>(), depth = 0): T {
  if (key && SENSITIVE_KEY_RE.test(key)) {
    return (value === undefined || value === null ? value : REDACTED) as T;
  }
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactPrimitiveOrString(value, key) as T;
  if (typeof value !== "object") return value;
  if (depth > 12) return value;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (seen.has(value as object)) return value;
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, undefined, seen, depth + 1)) as T;
  }

  if (value instanceof Error) {
    return new Error(redactText(value.message)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactValue(v, k, seen, depth + 1);
  }
  return out as T;
}
