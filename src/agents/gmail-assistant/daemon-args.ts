/**
 * Flag parsing for the Gmail Assistant daemon CLI (`scripts/daemon.ts`).
 *
 * Kept out of the executable so the flag surface is unit-testable without
 * loading dotenv, config, or credentials.
 */

export type DaemonEventSinkName = "sqlite" | "stderr";

export interface DaemonCliOptions {
  tenantId?: string;
  intervalSec: number;
  intervalExplicit: boolean;
  schedule?: string;
  batchSize: number;
  maxTotalMessages: number;
  query: string;
  dryRun: boolean;
  archive: boolean;
  markRead: boolean;
  once: boolean;
  delayMs: number;
  rpm?: number;
  events: DaemonEventSinkName[];
  eventsExplicit: boolean;
  help: boolean;
}

/**
 * Parses `process.argv.slice(2)` into daemon options. Unknown flags are ignored
 * so future additions stay backward-compatible; a contradictory pair
 * (`--interval` with `--schedule`) or an unknown `--events` value throws.
 */
export function parseDaemonArgs(args: readonly string[]): DaemonCliOptions {
  const options: DaemonCliOptions = {
    intervalSec: 300,
    intervalExplicit: false,
    batchSize: 20,
    maxTotalMessages: 50,
    query: "label:INBOX",
    dryRun: true,
    archive: false,
    markRead: false,
    once: false,
    delayMs: 300,
    events: [],
    eventsExplicit: false,
    help: false,
  };

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--apply") {
      options.dryRun = false;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--archive") {
      options.archive = true;
    } else if (arg === "--no-archive") {
      options.archive = false;
    } else if (arg === "--mark-read") {
      options.markRead = true;
    } else if (arg === "--no-mark-read") {
      options.markRead = false;
    } else if (arg === "--once") {
      options.once = true;
    } else if (arg.startsWith("--interval=")) {
      const val = parseInt(arg.slice("--interval=".length), 10);
      if (!isNaN(val) && val >= 1) {
        options.intervalSec = val;
        options.intervalExplicit = true;
      }
    } else if (arg.startsWith("--schedule=")) {
      options.schedule = arg.slice("--schedule=".length).trim() || undefined;
    } else if (arg.startsWith("--account=")) {
      options.tenantId = arg.slice("--account=".length).trim() || undefined;
    } else if (arg.startsWith("--tenant=")) {
      options.tenantId = arg.slice("--tenant=".length).trim() || undefined;
    } else if (arg.startsWith("--batch=")) {
      const val = parseInt(arg.slice("--batch=".length), 10);
      if (!isNaN(val) && val > 0) options.batchSize = Math.min(50, Math.max(1, val));
    } else if (arg.startsWith("--limit=")) {
      const val = parseInt(arg.slice("--limit=".length), 10);
      if (!isNaN(val) && val > 0) options.maxTotalMessages = val;
    } else if (arg.startsWith("--query=")) {
      options.query = arg.slice("--query=".length).trim();
    } else if (arg.startsWith("--delay=")) {
      const val = parseInt(arg.slice("--delay=".length), 10);
      if (!isNaN(val) && val >= 0) options.delayMs = val;
    } else if (arg.startsWith("--rpm=")) {
      const val = parseInt(arg.slice("--rpm=".length), 10);
      if (!isNaN(val) && val > 0) options.rpm = val;
    } else if (arg.startsWith("--events=")) {
      const val = arg.slice("--events=".length).trim().toLowerCase();
      if (val === "off") {
        options.events = [];
      } else {
        const sinks: DaemonEventSinkName[] = [];
        for (const token of val
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)) {
          if (token !== "sqlite" && token !== "stderr") {
            throw new Error(
              `Unsupported --events value "${token}". Supported: sqlite, stderr, off.`,
            );
          }
          if (!sinks.includes(token)) sinks.push(token);
        }
        options.events = sinks;
      }
      options.eventsExplicit = true;
    }
  }

  if (!options.eventsExplicit) {
    options.events = ["sqlite"];
  }

  if (options.schedule && options.intervalExplicit) {
    throw new Error("Use either --interval or --schedule, not both.");
  }

  return options;
}
