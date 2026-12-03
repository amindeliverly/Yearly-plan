import { redis } from "./redis.js";

/**
 * Token-bucket rate limiter backed by Redis.
 * Used per-admin-impersonation-email to stay under Google's 10 req/sec limit.
 */
export class RateLimiter {
  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {}

  async acquire(key: string): Promise<void> {
    const bucketKey = `ratelimit:${key}`;
    const lastRefillKey = `ratelimit:${key}:refill`;

    while (true) {
      // Read the clock on every pass: a wait must count towards the refill, or an
      // empty bucket never refills until its keys expire.
      const now = Date.now();
      const tokens = parseFloat((await redis.get(bucketKey)) ?? String(this.capacity));
      const lastRefill = parseInt((await redis.get(lastRefillKey)) ?? String(now), 10);
      const elapsed = Math.max(0, now - lastRefill) / 1000;
      const newTokens = Math.min(this.capacity, tokens + elapsed * this.refillPerSecond);

      if (newTokens >= 1) {
        await redis
          .multi()
          .set(bucketKey, String(newTokens - 1), "EX", 60)
          .set(lastRefillKey, String(now), "EX", 60)
          .exec();
        return;
      }

      // Sleep for time-to-token + small jitter
      const waitMs = ((1 - newTokens) / this.refillPerSecond) * 1000 + 50;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

export const googleApiLimiter = new RateLimiter(8, 8);
