import type { RequestHandler, Response } from 'express';
import { sql } from 'kysely';
import { db } from '../db/kysely.js';
import { sha256Hex } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const TTL_MS = 24 * 60 * 60 * 1000;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,255}$/;

type Scope = 'user' | 'admin';

/**
 * `Idempotency-Key` support for create routes (spec-v1 §2): a repeat of the same request with the
 * same key within 24 h returns the first response (header `Idempotent-Replayed: true`) instead of
 * creating something again.
 *
 * - Optional: requests without the header run normally.
 * - Same key, different method / path / body → 422 IDEMPOTENCY_KEY_REUSED.
 * - Same key while the first request is still running → 409 IDEMPOTENCY_IN_PROGRESS.
 * - Only successful (2xx) responses are stored; after an error the key is freed so the app can
 *   retry with it.
 *
 * Put it after `authenticate()` / `authenticateAdmin()` and `validate()` (keys are per caller; the
 * parsed body is hashed). `scope: 'admin'` keys belong to admin accounts (admin routes).
 */
export function idempotency(options: { scope?: Scope } = {}): RequestHandler {
  const scope: Scope = options.scope ?? 'user';
  return (req, res, next) => {
    const run = async () => {
      const header = req.headers['idempotency-key'];
      if (header === undefined) return true;
      const key = Array.isArray(header) ? header[0] : header;
      if (!key || !KEY_PATTERN.test(key)) {
        throw AppError.validation([
          {
            location: 'headers',
            path: 'Idempotency-Key',
            message: 'Use 1-255 letters, digits or - _ . : (a UUID works).',
            code: 'custom',
          },
        ]);
      }
      const userId = scope === 'admin' ? req.admin?.adminId : req.auth?.userId;
      if (!userId) throw AppError.unauthenticated();

      const path = req.baseUrl + req.path;
      // The query string is part of the request (e.g. an import's ?apply=true vs a preview).
      const requestHash = sha256Hex(
        JSON.stringify([req.method, req.originalUrl, req.body ?? null]),
      );
      const expiresAt = new Date(Date.now() + TTL_MS);

      // Claim the key. An expired row is taken over as if it weren't there.
      const claimed = await db
        .insertInto('idempotency_keys')
        .values({
          scope,
          user_id: userId,
          key,
          method: req.method,
          path,
          request_hash: requestHash,
          expires_at: expiresAt,
        })
        .onConflict((oc) =>
          oc
            .columns(['scope', 'user_id', 'key'])
            .doUpdateSet({
              method: req.method,
              path,
              request_hash: requestHash,
              response_status: null,
              response_body: null,
              expires_at: expiresAt,
              created_at: new Date(),
            })
            .where(sql<boolean>`idempotency_keys.expires_at <= now()`),
        )
        .returning('key')
        .executeTakeFirst();

      if (!claimed) {
        const existing = await db
          .selectFrom('idempotency_keys')
          .select(['request_hash', 'response_status', 'response_body'])
          .where('scope', '=', scope)
          .where('user_id', '=', userId)
          .where('key', '=', key)
          .executeTakeFirst();
        if (!existing) return true; // freed in the meantime; just run the request
        if (existing.request_hash !== requestHash) {
          throw AppError.businessRule(
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used for a different request.',
          );
        }
        if (existing.response_status === null) {
          throw AppError.conflict(
            'IDEMPOTENCY_IN_PROGRESS',
            'The first request with this Idempotency-Key is still being processed.',
          );
        }
        res.setHeader('Idempotent-Replayed', 'true');
        res.status(existing.response_status).json(existing.response_body);
        return false;
      }

      captureResponse(res, scope, userId, key);
      return true;
    };
    run().then((proceed) => {
      if (proceed) next();
    }, next);
  };
}

/** Stores a 2xx JSON response before it is sent; frees the key for any other outcome. */
function captureResponse(res: Response, scope: Scope, userId: string, key: string): void {
  const originalJson = res.json.bind(res);
  let settled = false;

  const release = () => {
    if (settled) return;
    settled = true;
    db.deleteFrom('idempotency_keys')
      .where('scope', '=', scope)
      .where('user_id', '=', userId)
      .where('key', '=', key)
      .where('response_status', 'is', null)
      .execute()
      .catch((err: unknown) => logger.warn({ err }, 'idempotency: failed to release key'));
  };

  res.json = (body?: unknown) => {
    if (settled || res.statusCode < 200 || res.statusCode >= 300) {
      release();
      return originalJson(body);
    }
    settled = true;
    db.updateTable('idempotency_keys')
      .set({ response_status: res.statusCode, response_body: JSON.stringify(body ?? null) })
      .where('scope', '=', scope)
      .where('user_id', '=', userId)
      .where('key', '=', key)
      .execute()
      .catch((err: unknown) => logger.warn({ err }, 'idempotency: failed to store response'))
      .finally(() => originalJson(body));
    return res;
  };

  // Responses that never go through res.json (errors handled elsewhere, aborted requests).
  res.on('close', release);
}
