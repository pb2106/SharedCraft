import { Ratelimit } from "@upstash/ratelimit";
import { getUpstashClient } from "./redis";

export type RateLimitBucket =
  | "status"
  | "join"
  | "heartbeat"
  | "commit"
  | "release"
  | "members"
  | "drive"
  | "ticket"
  | "unauth";

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number; // unix epoch ms
}

export interface RateLimiter {
  limit(bucket: RateLimitBucket, identifier: string): Promise<RateLimitResult>;
}

const BUCKET_CONFIG: Record<RateLimitBucket, { max: number; windowMs: number; windowStr: `${number} s` }> = {
  status: { max: 60, windowMs: 60_000, windowStr: "60 s" },
  join: { max: 15, windowMs: 60_000, windowStr: "60 s" },
  heartbeat: { max: 30, windowMs: 60_000, windowStr: "60 s" },
  commit: { max: 20, windowMs: 60_000, windowStr: "60 s" },
  release: { max: 15, windowMs: 60_000, windowStr: "60 s" },
  members: { max: 30, windowMs: 60_000, windowStr: "60 s" },
  drive: { max: 20, windowMs: 60_000, windowStr: "60 s" },
  ticket: { max: 60, windowMs: 60_000, windowStr: "60 s" },
  unauth: { max: 60, windowMs: 60_000, windowStr: "60 s" },
};

const ephemeralCache = new Map();
let cachedUpstashLimiter: RateLimiter | null = null;

export function getUpstashRateLimiter(): RateLimiter {
  if (cachedUpstashLimiter) return cachedUpstashLimiter;

  const redis = getUpstashClient();
  const limiters = new Map<RateLimitBucket, Ratelimit>();

  for (const [bucket, cfg] of Object.entries(BUCKET_CONFIG) as [
    RateLimitBucket,
    (typeof BUCKET_CONFIG)[RateLimitBucket],
  ][]) {
    limiters.set(
      bucket,
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(cfg.max, cfg.windowStr),
        prefix: `sharedcraft:rl:${bucket}`,
        ephemeralCache,
      })
    );
  }

  cachedUpstashLimiter = {
    async limit(bucket, identifier) {
      const rl = limiters.get(bucket)!;
      const res = await rl.limit(identifier);
      return {
        success: res.success,
        limit: res.limit,
        remaining: res.remaining,
        reset: res.reset,
      };
    },
  };

  return cachedUpstashLimiter;
}

/**
 * In-memory sliding window rate limiter for unit/integration tests.
 */
export function createMemoryRateLimiter(
  overrides?: Partial<Record<RateLimitBucket, { max: number; windowMs: number }>>,
  now: () => number = () => Date.now()
): RateLimiter {
  const hits = new Map<string, number[]>();

  return {
    async limit(bucket, identifier) {
      const cfg = overrides?.[bucket] ?? BUCKET_CONFIG[bucket];
      const currentTime = now();
      const windowStart = currentTime - cfg.windowMs;
      const key = `${bucket}:${identifier}`;
      const timestamps = (hits.get(key) ?? []).filter((t) => t > windowStart);

      if (timestamps.length >= cfg.max) {
        const oldest = timestamps[0] ?? currentTime;
        hits.set(key, timestamps);
        return {
          success: false,
          limit: cfg.max,
          remaining: 0,
          reset: oldest + cfg.windowMs,
        };
      }

      timestamps.push(currentTime);
      hits.set(key, timestamps);
      return {
        success: true,
        limit: cfg.max,
        remaining: Math.max(0, cfg.max - timestamps.length),
        reset: currentTime + cfg.windowMs,
      };
    },
  };
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "127.0.0.1";
}

export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const retryAfterSec = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
  return {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(result.reset),
    ...(result.success ? {} : { "Retry-After": String(retryAfterSec) }),
  };
}
