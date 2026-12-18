import { env } from '../../config/env.js';
import type { PracticeArea } from '../../config/practice-areas.js';
import { db } from '../../db/kysely.js';
import { randomToken } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { findListed } from '../advocates/locations.repo.js';
import { yearsAtBar } from '../advocates/advocates.service.js';
import type { Executor } from '../auth/auth.repo.js';
import { isAttached } from '../files/files.repo.js';
import { assertOwnFile, releaseFile, signedFile } from '../files/files.service.js';
import type { MyResume, PublicResume, PutResumeBody } from './careers.schemas.js';

/**
 * My saved résumé and its public link (plans/19-careers.md). The link is OFF by default; it is a
 * long random token that dies when the visibility changes, and can be replaced at any time. The
 * public answer never holds a phone, email, address or enrolment number.
 */
const notFound = () => AppError.notFound('Résumé not found.');
export const shareUrlFor = (slug: string) => `${env.PUBLIC_VERIFY_BASE_URL}/r/${slug}`;
const newSlug = () => randomToken(32);

const find = (executor: Executor, me: string) =>
  executor
    .selectFrom('resumes')
    .selectAll()
    .where('advocate_id', '=', me)
    .forUpdate()
    .executeTakeFirst();

/** GET /v1/resume */
export async function getMine(me: string): Promise<MyResume | null> {
  const row = await db
    .selectFrom('resumes as r')
    .innerJoin('files as f', 'f.id', 'r.file_id')
    .select(['r.visibility', 'r.share_slug', 'r.updated_at', 'f.id', 'f.mime', 'f.size_bytes'])
    .where('r.advocate_id', '=', me)
    .executeTakeFirst();
  if (!row) return null;
  return {
    file: { id: row.id, mime: row.mime, sizeBytes: Number(row.size_bytes) },
    visibility: row.visibility as MyResume['visibility'],
    shareUrl: row.share_slug ? shareUrlFor(row.share_slug) : null,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** PUT /v1/resume: the replaced file is freed unless an application still uses it. */
export async function putMine(me: string, b: PutResumeBody): Promise<MyResume> {
  const file = await assertOwnFile(me, b.fileId, 'resume', 'fileId');
  await db.transaction().execute(async (trx) => {
    const old = await find(trx, me);
    const slug = b.visibility === 'everyone' ? (old?.share_slug ?? newSlug()) : null;
    const values = {
      file_id: file.id,
      visibility: b.visibility,
      share_slug: slug,
      updated_at: new Date(),
    };
    await trx
      .insertInto('resumes')
      .values({ advocate_id: me, ...values })
      .onConflict((oc) => oc.column('advocate_id').doUpdateSet(values))
      .execute();
    if (old && old.file_id !== file.id && !(await isAttached(trx, old.file_id))) {
      await releaseFile(trx, old.file_id);
    }
  });
  return (await getMine(me))!;
}

/** POST /v1/resume/link: a new link; the old one stops working at once. */
export async function newLink(me: string): Promise<MyResume> {
  const res = await db
    .updateTable('resumes')
    .set({ share_slug: newSlug(), updated_at: new Date() })
    .where('advocate_id', '=', me)
    .where('visibility', '=', 'everyone')
    .executeTakeFirst();
  if (Number(res.numUpdatedRows) === 0) {
    if (!(await getMine(me))) throw notFound();
    throw AppError.conflict('RESUME_LINK_OFF', 'Turn the public link on first.');
  }
  return (await getMine(me))!;
}

/** DELETE /v1/resume: applications already sent keep their CV. */
export async function removeMine(me: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const old = await find(trx, me);
    if (!old) throw notFound();
    await trx.deleteFrom('resumes').where('advocate_id', '=', me).execute();
    if (!(await isAttached(trx, old.file_id))) await releaseFile(trx, old.file_id);
  });
}

/** GET /v1/advocates/:id/resume (verified advocates): when its owner shares it with them. */
export async function ofAdvocate(me: string, id: string) {
  if (!(await findListed(db, me, id, null))) throw notFound();
  const row = await db
    .selectFrom('resumes')
    .select('file_id')
    .where('advocate_id', '=', id)
    .where('visibility', 'in', ['verified', 'everyone'])
    .executeTakeFirst();
  const file = row && (await signedFile(row.file_id));
  if (!file) throw notFound();
  return file;
}

/** The profile badge (verified advocates only): is there a résumé they may open? */
export async function hasSharedResume(advocateId: string): Promise<boolean> {
  const row = await db
    .selectFrom('resumes')
    .select('advocate_id')
    .where('advocate_id', '=', advocateId)
    .where('visibility', 'in', ['verified', 'everyone'])
    .executeTakeFirst();
  return row !== undefined;
}

/** GET /v1/public/resume/:slug and the page /r/:slug. No sign-in. */
export async function byLink(slug: string): Promise<PublicResume> {
  const row = await db
    .selectFrom('resumes as r')
    .innerJoin('users as u', 'u.id', 'r.advocate_id')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select(['r.file_id', 'u.full_name', 'p.roll_name', 'p.status'])
    .select(['p.enrolment_year', 'p.practice_areas'])
    .where('r.share_slug', '=', slug)
    .where('u.is_test_account', '=', false) // public page: never a test account
    .where('r.visibility', '=', 'everyone')
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('p.status', '!=', 'suspended')
    .executeTakeFirst();
  const file = row && (await signedFile(row.file_id));
  if (!row || !file) throw notFound();
  return {
    name: row.full_name ?? row.roll_name,
    verified: row.status === 'verified',
    yearsAtBar: yearsAtBar(row.enrolment_year),
    practiceAreas: row.practice_areas as PracticeArea[],
    file,
  };
}
