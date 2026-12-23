/**
 * Tenant identifier validation shared by storage implementations.
 *
 * Tenant IDs become path segments (SQLite) or scope keys (Postgres), so only
 * single, plain identifiers are allowed. This blocks path traversal (`../`),
 * absolute/backslash paths, and control characters from reaching storage.
 */
const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidTenantId(tenantId: string): boolean {
  return TENANT_ID_PATTERN.test(tenantId);
}
