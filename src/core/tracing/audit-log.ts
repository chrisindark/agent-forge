/**
 * Minimal append-only JSONL audit log (P0.3; expanded into full audit coverage
 * in P0.4). Records are redacted before writing and the file is created 0600.
 */
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redactValue } from "../redact.js";

export interface AuditEntry {
  ts: string;
  action: string;
  actor?: string;
  tenantId?: string;
  accountId?: string;
  result?: string;
  [key: string]: unknown;
}

export class AuditLog {
  constructor(public readonly filePath: string) {}

  /** Appends one redacted audit entry and returns the persisted shape. */
  record(entry: Omit<AuditEntry, "ts"> & { ts?: string }): AuditEntry {
    const safe = redactValue({
      ts: entry.ts ?? new Date().toISOString(),
      ...entry,
    }) as AuditEntry;
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, `${JSON.stringify(safe)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort permission tightening.
    }
    return safe;
  }
}
