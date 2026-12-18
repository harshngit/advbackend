import type { RequestHandler } from 'express';
import { env } from '../../config/env.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';

/**
 * FEED_MODE (Module 18b/18c): off → every feed / follow / connection route 404; test → only test
 * accounts (everyone else 404); on → everyone. Runs after authenticate(), before the role check,
 * so a feed that is off looks like it does not exist at all.
 */
export type FeedMode = 'off' | 'test' | 'on';
let override: FeedMode | null = null;

export const feedMode = (): FeedMode => override ?? env.FEED_MODE;

/** Tests only. */
export function setFeedModeForTests(mode: FeedMode | null): void {
  override = mode;
}

const hidden = () => AppError.notFound('Not found.');

export async function feedOpenFor(userId: string): Promise<boolean> {
  const mode = feedMode();
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  const row = await db
    .selectFrom('users')
    .select('is_test_account')
    .where('id', '=', userId)
    .executeTakeFirst();
  return row?.is_test_account === true;
}

export function feedGate(): RequestHandler {
  return (req, _res, next) => {
    const userId = req.auth?.userId;
    if (!userId) {
      next(AppError.unauthenticated());
      return;
    }
    feedOpenFor(userId).then(
      (open) => next(open ? undefined : hidden()),
      (err: unknown) => next(err),
    );
  };
}
