interface RateLimitBucket {
  timestamps: number[];
}

const store = new Map<string, RateLimitBucket>();
const MAX_BUCKETS = 5000;
let lastPruneAt = 0;

function pruneExpiredBuckets(now: number, windowMs: number) {
  if (store.size < MAX_BUCKETS && now - lastPruneAt < 60_000) return;
  lastPruneAt = now;
  const cutoff = now - windowMs;
  for (const [k, b] of store.entries()) {
    const active = b.timestamps.filter((ts) => ts > cutoff);
    if (active.length === 0) store.delete(k);
    else b.timestamps = active;
  }
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * Sliding-window in-memory rate limiter for Next.js API routes.
 * Keyed by IP + route/user identifier. Periodically prunes expired buckets to avoid unbounded growth.
 */
export function checkRateLimit(
  key: string,
  limit = 60,
  windowMs = 60_000
): RateLimitResult {
  const now = Date.now();
  pruneExpiredBuckets(now, windowMs);
  const windowStart = now - windowMs;

  const bucket = store.get(key) ?? { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

  if (bucket.timestamps.length >= limit) {
    const oldest = bucket.timestamps[0] ?? now;
    store.set(key, bucket);
    return {
      allowed: false,
      remaining: 0,
      resetAt: oldest + windowMs,
    };
  }

  bucket.timestamps.push(now);
  store.set(key, bucket);

  return {
    allowed: true,
    remaining: Math.max(0, limit - bucket.timestamps.length),
    resetAt: now + windowMs,
  };
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return request.headers.get("x-real-ip") || "unknown";
}

export function clearRateLimitStoreForTests(): void {
  store.clear();
}
