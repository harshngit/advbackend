import type { Request, RequestHandler } from 'express';
import { AppError } from './errors.js';
import { redis } from './redis.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

/**
 * Fixed-window counter in Redis: at most `limit` hits per `windowSec` for `key`.
 * The window starts on the first hit (EXPIRE ... NX), so it never extends itself.
 */
export async function consume(
  key: string,
  limit: number,
  windowSec: number,
): Promise<RateLimitResult> {
  const fullKey = `rl:${key}`;
  const results = await redis
    .multi()
    .incr(fullKey)
    .expire(fullKey, windowSec, 'NX')
    .pttl(fullKey)
    .exec();
  const count = Number(results?.[0]?.[1] ?? 0);
  const ttlMs = Number(results?.[2]?.[1] ?? windowSec * 1000);
  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)),
  };
}

/** Throws 429 RATE_LIMITED (with Retry-After) when the limit is exceeded. */
export async function enforce(
  key: string,
  limit: number,
  windowSec: number,
  message?: string,
): Promise<void> {
  const result = await consume(key, limit, windowSec);
  if (!result.allowed) throw AppError.rateLimited(result.retryAfterSec, message);
}

/** Express middleware version; `key` derives the bucket from the request (default: client IP). */
export function rateLimit(options: {
  name: string;
  limit: number;
  windowSec: number;
  key?: (req: Request) => string | undefined;
}): RequestHandler {
  return (req, _res, next) => {
    const subject = options.key ? options.key(req) : req.ip;
    if (!subject) {
      next();
      return;
    }
    enforce(`${options.name}:${subject}`, options.limit, options.windowSec).then(
      () => next(),
      next,
    );
  };
}
