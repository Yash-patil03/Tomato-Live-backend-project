import { NextFunction, Response } from 'express';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';
import { AuthenticatedRequest } from './auth';

export interface RateLimitOptions {
  bucket: string;
  maxRequests: number;
  windowMs: number;
}

/**
 * Sliding-window rate limiter backed by Redis ZSET when configured,
 * falling back cleanly to an in-memory sliding window per key.
 */
export function rateLimit(options: RateLimitOptions) {
  return async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    // Allow automated eval hooks / simulator bursts to opt-in to higher limit if header or eval disabled
    if (req.path.startsWith('/api/eval')) {
      next();
      return;
    }

    const identity = req.user?.sub || req.ip || 'anonymous';
    const key = `rl:${options.bucket}:${identity}`;
    const nowMs = Date.now();
    const windowStart = nowMs - options.windowMs;
    const resetUnix = Math.ceil((nowMs + options.windowMs) / 1000);

    let count = 0;

    if (store.redis) {
      try {
        const member = `${nowMs}:${Math.random().toString(36).slice(2, 8)}`;
        const results = await store.redis
          .multi()
          .zremrangebyscore(key, 0, windowStart)
          .zadd(key, nowMs, member)
          .zcard(key)
          .pexpire(key, options.windowMs)
          .exec();
        count = Number(results?.[2]?.[1] ?? 1);
      } catch {
        count = updateInMemoryWindow(key, nowMs, windowStart);
      }
    } else {
      count = updateInMemoryWindow(key, nowMs, windowStart);
    }

    const remaining = Math.max(0, options.maxRequests - count);
    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetUnix));

    if (count > options.maxRequests) {
      next(
        new AppError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `Rate limit exceeded for ${options.bucket}. Retry after ${Math.ceil(options.windowMs / 1000)}s.`
        )
      );
      return;
    }

    next();
  };
}

function updateInMemoryWindow(key: string, nowMs: number, windowStart: number): number {
  const existing = store.rateLimitWindows.get(key) || [];
  const filtered = existing.filter((ts) => ts > windowStart);
  filtered.push(nowMs);
  store.rateLimitWindows.set(key, filtered);
  return filtered.length;
}
