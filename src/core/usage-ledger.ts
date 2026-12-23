/**
 * Per-user usage ledger and daily/monthly budget checks (P0.4).
 *
 * Stores aggregated LLM token usage, estimated cost (USD) and Gmail API call
 * counts per user per UTC day/month in a small atomic JSON file (0600). The
 * ledger is intentionally simple/local for Studio; hosted deployments will
 * replace it with a Postgres/Supabase-backed implementation in Phase 2.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface UsageAmounts {
  llmTokens: number;
  gmailCalls: number;
  costUsd: number;
}

export interface UsageSnapshot {
  userId: string;
  day: string;
  month: string;
  daily: UsageAmounts;
  monthly: UsageAmounts;
}

export interface UsageLimits {
  dailyLlmTokens?: number;
  monthlyLlmTokens?: number;
  dailyCostUsd?: number;
  monthlyCostUsd?: number;
  dailyGmailCalls?: number;
  monthlyGmailCalls?: number;
}

export type UsageViolationKind = "llm_tokens" | "cost_usd" | "gmail_calls";

export interface UsageViolation {
  kind: UsageViolationKind;
  period: "daily" | "monthly";
  used: number;
  limit: number;
}

export interface BudgetCheckResult {
  allowed: boolean;
  violations: UsageViolation[];
  error?: string;
  snapshot: UsageSnapshot;
}

export const DEFAULT_USAGE_LIMITS: Required<UsageLimits> = {
  dailyLlmTokens: 500_000,
  monthlyLlmTokens: 5_000_000,
  dailyCostUsd: 5,
  monthlyCostUsd: 50,
  dailyGmailCalls: 10_000,
  monthlyGmailCalls: 100_000,
};

interface LedgerFile {
  daily: Record<string, UsageAmounts>;
  monthly: Record<string, UsageAmounts>;
}

function emptyAmounts(): UsageAmounts {
  return { llmTokens: 0, gmailCalls: 0, costUsd: 0 };
}

function dayKey(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function monthKey(at: Date): string {
  return at.toISOString().slice(0, 7);
}

function bucketKey(userId: string, periodKey: string): string {
  return `${userId}|${periodKey}`;
}

function roundCost(cost: number): number {
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function formatUsageViolations(
  violations: UsageViolation[],
  snapshot?: UsageSnapshot,
): string {
  if (violations.length === 0) return "";
  const parts = violations.map((v) => {
    const label =
      v.kind === "llm_tokens"
        ? "LLM tokens"
        : v.kind === "gmail_calls"
          ? "Gmail API calls"
          : "cost USD";
    return `${v.period} ${label} ${v.used} reached limit ${v.limit}`;
  });
  const suffix = snapshot ? ` (user ${snapshot.userId})` : "";
  return `Usage budget exceeded: ${parts.join("; ")}${suffix}. Raise the budget or wait for the period to reset.`;
}

export function evaluateUsageLimits(
  snapshot: UsageSnapshot,
  limits: UsageLimits,
): { allowed: boolean; violations: UsageViolation[]; error?: string } {
  const violations: UsageViolation[] = [];
  const check = (
    kind: UsageViolationKind,
    period: "daily" | "monthly",
    used: number,
    limit: number | undefined,
  ): void => {
    if (limit !== undefined && limit >= 0 && used >= limit) {
      violations.push({ kind, period, used, limit });
    }
  };
  check("llm_tokens", "daily", snapshot.daily.llmTokens, limits.dailyLlmTokens);
  check("llm_tokens", "monthly", snapshot.monthly.llmTokens, limits.monthlyLlmTokens);
  check("cost_usd", "daily", snapshot.daily.costUsd, limits.dailyCostUsd);
  check("cost_usd", "monthly", snapshot.monthly.costUsd, limits.monthlyCostUsd);
  check("gmail_calls", "daily", snapshot.daily.gmailCalls, limits.dailyGmailCalls);
  check("gmail_calls", "monthly", snapshot.monthly.gmailCalls, limits.monthlyGmailCalls);
  return {
    allowed: violations.length === 0,
    violations,
    ...(violations.length > 0 ? { error: formatUsageViolations(violations, snapshot) } : {}),
  };
}

export class UsageLedger {
  constructor(public readonly filePath: string) {}

  private load(): LedgerFile {
    if (!existsSync(this.filePath)) return { daily: {}, monthly: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<LedgerFile>;
      return {
        daily: parsed.daily && typeof parsed.daily === "object" ? parsed.daily : {},
        monthly: parsed.monthly && typeof parsed.monthly === "object" ? parsed.monthly : {},
      };
    } catch {
      return { daily: {}, monthly: {} };
    }
  }

  private save(data: LedgerFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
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

  private prune(data: LedgerFile, at: Date): void {
    const dayCutoff = dayKey(new Date(at.getTime() - 40 * 86_400_000));
    const monthCutoff = monthKey(new Date(at.getTime() - 366 * 86_400_000));
    for (const key of Object.keys(data.daily)) {
      const day = key.split("|")[1] ?? "";
      if (day && day < dayCutoff) delete data.daily[key];
    }
    for (const key of Object.keys(data.monthly)) {
      const month = key.split("|")[1] ?? "";
      if (month && month < monthCutoff) delete data.monthly[key];
    }
  }

  add(
    userId: string,
    amounts: { llmTokens?: number; gmailCalls?: number; costUsd?: number; tenantId?: string },
    at: Date = new Date(),
  ): UsageSnapshot {
    const data = this.load();
    const day = dayKey(at);
    const month = monthKey(at);
    const dk = bucketKey(userId, day);
    const mk = bucketKey(userId, month);
    const daily = data.daily[dk] ?? emptyAmounts();
    const monthly = data.monthly[mk] ?? emptyAmounts();
    const addTokens = Math.max(0, amounts.llmTokens ?? 0);
    const addCalls = Math.max(0, amounts.gmailCalls ?? 0);
    const addCost = Math.max(0, amounts.costUsd ?? 0);
    daily.llmTokens += addTokens;
    daily.gmailCalls += addCalls;
    daily.costUsd = roundCost(daily.costUsd + addCost);
    monthly.llmTokens += addTokens;
    monthly.gmailCalls += addCalls;
    monthly.costUsd = roundCost(monthly.costUsd + addCost);
    data.daily[dk] = daily;
    data.monthly[mk] = monthly;
    this.prune(data, at);
    this.save(data);
    return {
      userId,
      day,
      month,
      daily: { ...daily },
      monthly: { ...monthly },
    };
  }

  getSnapshot(userId: string, at: Date = new Date()): UsageSnapshot {
    const data = this.load();
    const day = dayKey(at);
    const month = monthKey(at);
    return {
      userId,
      day,
      month,
      daily: { ...(data.daily[bucketKey(userId, day)] ?? emptyAmounts()) },
      monthly: { ...(data.monthly[bucketKey(userId, month)] ?? emptyAmounts()) },
    };
  }

  checkLimits(userId: string, limits: UsageLimits, at: Date = new Date()): BudgetCheckResult {
    const snapshot = this.getSnapshot(userId, at);
    const evaluation = evaluateUsageLimits(snapshot, limits);
    return { ...evaluation, snapshot };
  }
}
