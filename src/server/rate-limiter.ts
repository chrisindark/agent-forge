/**
 * In-process sliding-window rate limiter for Studio public-safety defaults.
 *
 * Studio is single-process (local/local-admin or hosted handler); hosted
 * multi-instance deployments should back the same interface with Redis/
 * Postgres in Phase 2.
 */
export interface RateLimitRule {
  /** Maximum requests allowed within the window. */
  limit: number;
  /** Window size in milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Milliseconds until the oldest counted request leaves the window. */
  retryAfterMs: number;
  remaining: number;
}

export type StudioRateLimitAction =
  | "read"
  | "auth"
  | "mutation"
  | "accounts"
  | "connect"
  | "cleanup"
  | "approve"
  | "rollback"
  | "scheduler"
  | "reap";

export const DEFAULT_STUDIO_RATE_LIMITS: Record<StudioRateLimitAction, RateLimitRule> = {
  read: { limit: 600, windowMs: 60_000 },
  auth: { limit: 600, windowMs: 60_000 },
  mutation: { limit: 120, windowMs: 60_000 },
  accounts: { limit: 60, windowMs: 60_000 },
  connect: { limit: 20, windowMs: 15 * 60_000 },
  cleanup: { limit: 30, windowMs: 10 * 60_000 },
  approve: { limit: 60, windowMs: 60_000 },
  rollback: { limit: 30, windowMs: 60_000 },
  scheduler: { limit: 30, windowMs: 60_000 },
  reap: { limit: 30, windowMs: 60_000 },
};

export function studioRateLimitAction(method: string, pathname: string): StudioRateLimitAction {
  if (method === "GET" || method === "HEAD") {
    if (pathname === "/auth/google/callback") return "connect";
    return "read";
  }
  if (pathname === "/api/accounts/connect") return "connect";
  if (
    pathname === "/api/accounts/select" ||
    pathname === "/api/accounts/remove" ||
    /^\/api\/accounts\/[^/]+$/.test(pathname)
  ) {
    return "accounts";
  }
  if (pathname === "/api/cleanup/run") return "cleanup";
  if (pathname === "/api/triage/approve") return "approve";
  if (pathname === "/api/rollback") return "rollback";
  if (pathname.startsWith("/api/scheduler")) return "scheduler";
  if (pathname === "/api/triage/orphans/reap") return "reap";
  return "mutation";
}

export class RateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweep = 0;

  constructor(private readonly now: () => number = Date.now) {}

  consume(key: string, rule: RateLimitRule): RateLimitResult {
    const now = this.now();
    if (now - this.lastSweep > 60_000) {
      this.sweep(now);
      this.lastSweep = now;
    }
    const windowStart = now - rule.windowMs;
    const timestamps = (this.buckets.get(key) ?? []).filter((t) => t > windowStart);
    if (timestamps.length >= rule.limit) {
      const retryAfterMs = Math.max(1, timestamps[0]! + rule.windowMs - now);
      this.buckets.set(key, timestamps);
      return { allowed: false, retryAfterMs, remaining: 0 };
    }
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return { allowed: true, retryAfterMs: 0, remaining: rule.limit - timestamps.length };
  }

  reset(): void {
    this.buckets.clear();
    this.lastSweep = 0;
  }

  private sweep(now: number): void {
    // Keep entries that could still be relevant to any configured window (cap at 24h).
    const horizon = now - Math.max(24 * 3_600_000, 15 * 60_000);
    for (const [key, timestamps] of this.buckets) {
      const fresh = timestamps.filter((t) => t > horizon);
      if (fresh.length === 0) this.buckets.delete(key);
      else this.buckets.set(key, fresh);
    }
  }
}
