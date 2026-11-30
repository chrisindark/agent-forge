import { describe, it, expect } from "vitest";
import { parseDaemonArgs } from "../src/agents/gmail-assistant/daemon-args.js";

describe("daemon CLI argument parsing", () => {
  it("applies the documented defaults", () => {
    expect(parseDaemonArgs([])).toEqual({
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
      events: ["sqlite"],
      eventsExplicit: false,
      help: false,
    });
  });

  it("toggles run mode and policy flags", () => {
    const applied = parseDaemonArgs(["--apply", "--archive", "--mark-read", "--once"]);
    expect(applied.dryRun).toBe(false);
    expect(applied.archive).toBe(true);
    expect(applied.markRead).toBe(true);
    expect(applied.once).toBe(true);

    const reverted = parseDaemonArgs([
      "--apply",
      "--dry-run",
      "--archive",
      "--no-archive",
      "--mark-read",
      "--no-mark-read",
    ]);
    expect(reverted.dryRun).toBe(true);
    expect(reverted.archive).toBe(false);
    expect(reverted.markRead).toBe(false);
  });

  it("accepts --help and -h", () => {
    expect(parseDaemonArgs(["--help"]).help).toBe(true);
    expect(parseDaemonArgs(["-h"]).help).toBe(true);
  });

  it("reads the tenant from --account or --tenant", () => {
    expect(parseDaemonArgs(["--account=work@example.com"]).tenantId).toBe("work@example.com");
    expect(parseDaemonArgs(["--tenant=work"]).tenantId).toBe("work");
    expect(parseDaemonArgs(["--tenant="]).tenantId).toBeUndefined();
  });

  it("parses an explicit interval and ignores invalid durations", () => {
    const parsed = parseDaemonArgs(["--interval=30"]);
    expect(parsed.intervalSec).toBe(30);
    expect(parsed.intervalExplicit).toBe(true);

    for (const arg of ["--interval=0", "--interval=-5", "--interval=nope"]) {
      const fallback = parseDaemonArgs([arg]);
      expect(fallback.intervalSec).toBe(300);
      expect(fallback.intervalExplicit).toBe(false);
    }
  });

  it("parses a cron schedule and rejects pairing it with --interval", () => {
    expect(parseDaemonArgs(["--schedule=0 8 * * 1-5"]).schedule).toBe("0 8 * * 1-5");
    expect(parseDaemonArgs(["--schedule=   "]).schedule).toBeUndefined();

    expect(() => parseDaemonArgs(["--interval=60", "--schedule=0 8 * * *"])).toThrow(
      /either --interval or --schedule/,
    );
  });

  it("clamps batch size and keeps other numeric limits", () => {
    expect(parseDaemonArgs(["--batch=5"]).batchSize).toBe(5);
    expect(parseDaemonArgs(["--batch=500"]).batchSize).toBe(50);
    expect(parseDaemonArgs(["--batch=0"]).batchSize).toBe(20);

    expect(parseDaemonArgs(["--limit=120"]).maxTotalMessages).toBe(120);
    expect(parseDaemonArgs(["--delay=0"]).delayMs).toBe(0);
    expect(parseDaemonArgs(["--rpm=15"]).rpm).toBe(15);
    expect(parseDaemonArgs(["--rpm=-1"]).rpm).toBeUndefined();
  });

  it("keeps the query verbatim apart from trimming", () => {
    expect(parseDaemonArgs(["--query= label:INBOX -from:me "]).query).toBe("label:INBOX -from:me");
  });

  it("parses event sinks, de-duplicates them, and supports off", () => {
    const both = parseDaemonArgs(["--events=stderr,sqlite,stderr"]);
    expect(both.events).toEqual(["stderr", "sqlite"]);
    expect(both.eventsExplicit).toBe(true);

    const off = parseDaemonArgs(["--events=off"]);
    expect(off.events).toEqual([]);
    expect(off.eventsExplicit).toBe(true);

    expect(() => parseDaemonArgs(["--events=sqlite,webhook"])).toThrow(
      /Unsupported --events value "webhook"/,
    );
  });

  it("ignores unknown flags so newer scripts stay compatible", () => {
    const parsed = parseDaemonArgs(["--future-flag=x", "positional"]);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.once).toBe(false);
  });
});
