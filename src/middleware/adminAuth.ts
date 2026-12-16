import { BlockList, isIP } from 'node:net';
import type { Request, RequestHandler } from 'express';
import { env } from '../config/env.js';
import { db } from '../db/kysely.js';
import { AppError } from '../lib/errors.js';
import { verifyAdminAccessToken, type AdminRole } from '../lib/jwt.js';

export interface AdminContext {
  adminId: string;
  roles: AdminRole[];
  sessionId: string;
}

/** An admin session ends after this long without any request (idle timeout). */
export const ADMIN_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;

// ---------------------------------------------------------------------------------------------
// IP allow-list (ADMIN_IP_ALLOWLIST)

let cached: { source: string; list: BlockList } | undefined;

function allowList(entries: string[]): BlockList | null {
  if (entries.length === 0) return null;
  const source = entries.join(',');
  if (cached?.source === source) return cached.list;
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split('/') as [string, string | undefined];
    const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
    if (prefix !== undefined) list.addSubnet(address, Number(prefix), type);
    else list.addAddress(address, type);
  }
  cached = { source, list };
  return list;
}

/** Where the allow-list comes from (an object so tests can stub it; env itself is frozen). */
export const adminIpConfig = { entries: (): string[] => env.ADMIN_IP_ALLOWLIST };

/** True when `ip` may call the admin API. An empty allow-list allows every IP. */
export function adminIpAllowed(ip: string | undefined, entries = adminIpConfig.entries()): boolean {
  const list = allowList(entries);
  if (!list) return true;
  if (!ip) return false;
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
  const type = isIP(plain) === 6 ? 'ipv6' : 'ipv4';
  return list.check(plain, type);
}

/** First middleware on every /v1/admin route. */
export const adminIpAllowlist: RequestHandler = (req, _res, next) => {
  if (adminIpAllowed(req.ip)) next();
  else
    next(AppError.forbidden('The admin API is not available from this network.', 'IP_NOT_ALLOWED'));
};

// ---------------------------------------------------------------------------------------------
// Admin bearer tokens

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

const sessionEnded = () =>
  AppError.unauthenticated('Your admin session has ended. Please sign in again.');

/**
 * Requires an ADMIN access token (audience advo360-admin); app tokens are refused. Checks the
 * account (active, token version) and the session (not revoked, not expired, not idle) on every
 * request, so disabling an admin or ending a session works at once. Sets `req.admin`.
 */
/**
 * Admin access token → admin context, with the same session checks as every admin route (active
 * admin, session not revoked / expired / idle, token version). Used by the realtime gateway too.
 */
export async function resolveAdminToken(token: string): Promise<AdminContext> {
  const claims = await verifyAdminAccessToken(token);
  const row = await db
    .selectFrom('admin_sessions as s')
    .innerJoin('admin_users as a', 'a.id', 's.admin_id')
    .select([
      's.revoked_at',
      's.expires_at',
      's.last_seen_at',
      'a.status',
      'a.token_version',
      'a.roles',
    ])
    .where('s.id', '=', claims.sid)
    .where('s.admin_id', '=', claims.sub)
    .executeTakeFirst();
  const now = Date.now();
  if (
    !row ||
    row.status !== 'active' ||
    row.revoked_at !== null ||
    new Date(row.expires_at).getTime() <= now ||
    now - new Date(row.last_seen_at).getTime() > ADMIN_IDLE_TIMEOUT_MS ||
    claims.tv < row.token_version
  ) {
    throw sessionEnded();
  }
  if (now - new Date(row.last_seen_at).getTime() > TOUCH_EVERY_MS) {
    await db
      .updateTable('admin_sessions')
      .set({ last_seen_at: new Date(now) })
      .where('id', '=', claims.sid)
      .execute();
  }
  // Roles come from the database, so a role change applies at once.
  return { adminId: claims.sub, roles: row.roles as AdminRole[], sessionId: claims.sid };
}

export function authenticateAdmin(): RequestHandler {
  return (req, _res, next) => {
    const run = async () => {
      const token = bearerToken(req);
      if (!token) throw AppError.unauthenticated();
      req.admin = await resolveAdminToken(token);
    };
    run().then(() => next(), next);
  };
}

/** Role gate for admin routes; must run after `authenticateAdmin()`. */
export function allowAdmin(roles: AdminRole[]): RequestHandler {
  return (req, _res, next) => {
    const admin = req.admin;
    if (!admin) {
      next(AppError.unauthenticated());
      return;
    }
    if (!admin.roles.some((r) => roles.includes(r))) {
      next(AppError.forbidden("Your admin role can't do this."));
      return;
    }
    next();
  };
}

export function requireAdmin(req: Request): AdminContext {
  if (!req.admin) throw AppError.unauthenticated();
  return req.admin;
}
