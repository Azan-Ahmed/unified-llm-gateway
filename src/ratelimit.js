'use strict';
/**
 * Token-bucket rate limiter (in-memory).
 *
 * Interface (the contract a Redis adapter must implement for multi-instance
 * deployments — see src/ratelimit-redis.js and docs/RESEARCH.md):
 *   tryConsume(id, rpm) -> { allowed, remaining, retryAfterMs }
 * Capacity = rpm (burst), refill = rpm/60 tokens per second, continuous.
 * Clock is injectable for deterministic tests.
 */
class TokenBucketLimiter {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.buckets = new Map();
  }
  tryConsume(id, rpm) {
    if (!rpm || rpm <= 0) return { allowed: true, remaining: Infinity, retryAfterMs: 0 };
    const t = this.now();
    let b = this.buckets.get(id);
    if (!b) { b = { tokens: rpm, last: t }; this.buckets.set(id, b); }
    const elapsedSec = Math.max(0, (t - b.last) / 1000);
    b.tokens = Math.min(rpm, b.tokens + elapsedSec * (rpm / 60));
    b.last = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { allowed: true, remaining: Math.floor(b.tokens), retryAfterMs: 0 };
    }
    const deficit = 1 - b.tokens;
    return { allowed: false, remaining: 0, retryAfterMs: Math.ceil((deficit / (rpm / 60)) * 1000) };
  }
  reset(id) { if (id) this.buckets.delete(id); else this.buckets.clear(); }
}
module.exports = { TokenBucketLimiter };
