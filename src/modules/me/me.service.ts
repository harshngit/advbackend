import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import * as authRepo from '../auth/auth.repo.js';
import * as filesRepo from '../files/files.repo.js';
import { assertOwnFile } from '../files/files.service.js';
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

  const [notifications, unreadChat, clientRequests, newLeads, storage] = await Promise.all([
    repo.countUnreadNotifications(db, userId),
    repo.countUnreadChatThreads(db, userId),
    subject.role === 'advocate' ? repo.countPendingConsultations(db, userId) : Promise.resolve(0),
    subject.role === 'advocate' ? repo.countNewLeads(db, userId) : Promise.resolve(0),
    repo.getStorage(db, userId),
  ]);

  return {
    user: await toAuthUser(subject),
    counts: {
      unreadChat,
      notifications,
      newLeads,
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

/**
 * PATCH /v1/me: fullName, languages, city, avatarFileId, bio (advocates only; a client sending
 * bio gets 403). Returns the same body as GET.
 * A new avatar must be the caller's own uploaded avatar file; the previous one is soft-deleted
 * (avatars don't count toward the storage quota, so there is no space to give back).
 */
export async function updateMe(
  auth: { userId: string; role: 'client' | 'advocate' },
  patch: PatchMeBody,
): Promise<MeResponse> {
  const { userId } = auth;
  if (patch.bio !== undefined && auth.role !== 'advocate') {
    throw AppError.forbidden('Only advocates have an About section.');
  }
  if (patch.avatarFileId) {
    await assertOwnFile(userId, patch.avatarFileId, 'avatar', 'avatarFileId');
  }

  await db.transaction().execute(async (trx) => {
    let previousAvatar: string | null = null;
    if (patch.avatarFileId !== undefined) {
      const row = await trx
        .selectFrom('users')
        .select('avatar_file_id')
        .where('id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      previousAvatar = row?.avatar_file_id ?? null;
    }
    await repo.updateProfile(trx, userId, patch);
    if (patch.bio !== undefined) await repo.updateAdvocateBio(trx, userId, patch.bio);
    if (previousAvatar && previousAvatar !== patch.avatarFileId) {
      await filesRepo.softDelete(trx, previousAvatar);
    }
  });
  return getMe(userId);
}
