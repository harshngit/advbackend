import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import * as authRepo from '../auth/auth.repo.js';
import { toAuthUser, type AuthResult } from '../auth/session.service.js';
import * as repo from './me.repo.js';
import type { PatchMeBody } from './me.schemas.js';

export interface MeResponse {
  user: AuthResult['user'];
  counts: { unreadChat: number; notifications: number; newLeads: number; clientRequests: number };
  storage: { bytesUsed: number; quotaBytes: number };
}

/**
 * GET /v1/me (spec-v2 §4.3). Everything is read fresh from the database, not from the access
 * token, so e.g. an advocate approved while signed in sees "verified" on the next call.
 */
export async function getMe(userId: string): Promise<MeResponse> {
  const subject = await authRepo.loadAuthSubject(db, userId);
  // The auth middleware already rejects deleted / suspended accounts; this covers a race.
  if (!subject || subject.status !== 'active') throw AppError.unauthenticated();

  const [notifications, unreadChat, clientRequests, storage] = await Promise.all([
    repo.countUnreadNotifications(db, userId),
    repo.countUnreadChatThreads(db, userId),
    subject.role === 'advocate' ? repo.countPendingConsultations(db, userId) : Promise.resolve(0),
    repo.getStorage(db, userId),
  ]);

  return {
    user: toAuthUser(subject),
    counts: {
      unreadChat,
      notifications,
      newLeads: 0, // TODO(Module 12, Leads): count leads in stage 'new' once the leads table exists
      clientRequests,
    },
    storage: {
      bytesUsed: storage.bytesUsed,
      quotaBytes: subject.premium
        ? Math.max(storage.quotaBytes, repo.PREMIUM_QUOTA_BYTES)
        : storage.quotaBytes,
    },
  };
}

/** PATCH /v1/me: fullName, languages, city. Returns the same body as GET. */
export async function updateMe(userId: string, patch: PatchMeBody): Promise<MeResponse> {
  await repo.updateProfile(db, userId, patch);
  return getMe(userId);
}
