import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { renderMarkdown } from '../../lib/markdown.js';
import { insertAudit } from '../audit/audit.repo.js';
import type {
  CreateLegalBody,
  LegalAdminDetail,
  LegalAdminItem,
  SaveLegalBody,
} from './website.schemas.js';

/**
 * Legal pages by slug (terms, privacy-policy, …). The row holds the working draft; each publish
 * adds a row to legal_page_versions (every version is kept). The public reads only the latest
 * published version. Moderators edit drafts; only a super admin publishes. All changes audited.
 */
export interface Actor {
  adminId: string;
  ip: string | null;
}

const iso = (d: Date | string) => new Date(d).toISOString();
const pageNotFound = () => AppError.notFound('Legal page not found.');

const audit = (trx: Executor, actor: Actor, action: string, id: string, meta = {}) =>
  insertAudit(trx, {
    actorType: 'admin',
    actorId: actor.adminId,
    action,
    targetType: 'legal_page',
    targetId: id,
    ip: actor.ip,
    meta,
  });

// ------------------------------------------------------------------------------------- public

/** Latest published version of each page. */
function published() {
  return db
    .selectFrom('legal_pages as p')
    .innerJoin('legal_page_versions as v', (j) =>
      j.onRef('v.page_id', '=', 'p.id').onRef('v.version', '=', 'p.version'),
    )
    .where('p.status', '=', 'published')
    .where('p.version', '>', 0);
}

/** GET /v1/public/legal */
export async function listPublished() {
  const rows = await published()
    .select(['p.slug', 'v.title', 'v.published_at'])
    .orderBy('p.slug')
    .execute();
  return rows.map((r) => ({ slug: r.slug, title: r.title, updatedAt: iso(r.published_at) }));
}

/** GET /v1/public/legal/:slug: 404 unless published. */
export async function getPublished(slug: string) {
  const r = await published()
    .select(['p.slug', 'v.title', 'v.content', 'v.version', 'v.published_at'])
    .where('p.slug', '=', slug)
    .executeTakeFirst();
  if (!r) throw pageNotFound();
  return {
    slug: r.slug,
    title: r.title,
    content: r.content,
    contentHtml: renderMarkdown(r.content),
    version: r.version,
    updatedAt: iso(r.published_at),
  };
}

// -------------------------------------------------------------------------------------- admin

function pages(ex: Executor = db) {
  return ex
    .selectFrom('legal_pages as p')
    .leftJoin('admin_users as a', 'a.id', 'p.updated_by')
    .leftJoin('legal_page_versions as v', (j) =>
      j.onRef('v.page_id', '=', 'p.id').onRef('v.version', '=', 'p.version'),
    )
    .select([
      'p.id',
      'p.slug',
      'p.title',
      'p.content',
      'p.status',
      'p.version',
      'p.published_at',
      'p.updated_at',
      'p.updated_by',
      'a.name as updated_by_name',
      'v.title as live_title',
      'v.content as live_content',
    ]);
}
type PageRow = Awaited<ReturnType<ReturnType<typeof pages>['executeTakeFirstOrThrow']>>;

function toItem(r: PageRow): LegalAdminItem {
  return {
    slug: r.slug,
    title: r.title,
    status: r.status as LegalAdminItem['status'],
    version: r.version,
    hasUnpublishedChanges:
      r.version === 0 || r.live_title !== r.title || r.live_content !== r.content,
    publishedAt: r.published_at ? iso(r.published_at) : null,
    updatedAt: iso(r.updated_at),
    updatedBy: r.updated_by ? { id: r.updated_by, name: r.updated_by_name ?? '' } : null,
  };
}

async function findPage(ex: Executor, slug: string, lock = false) {
  const q = ex.selectFrom('legal_pages').selectAll().where('slug', '=', slug);
  const r = await (lock ? q.forUpdate() : q).executeTakeFirst();
  if (!r) throw pageNotFound();
  return r;
}

/** GET /v1/admin/legal-pages: every page, A → Z by slug. */
export async function adminList(): Promise<LegalAdminItem[]> {
  const rows = await pages().orderBy('p.slug').execute();
  return rows.map(toItem);
}

/** GET /v1/admin/legal-pages/:slug: the draft + every published version (newest first). */
export async function adminGet(slug: string): Promise<LegalAdminDetail> {
  const r = await pages().where('p.slug', '=', slug).executeTakeFirst();
  if (!r) throw pageNotFound();
  const versions = await db
    .selectFrom('legal_page_versions as v')
    .leftJoin('admin_users as a', 'a.id', 'v.published_by')
    .select(['v.version', 'v.title', 'v.published_at', 'v.published_by', 'a.name as by_name'])
    .where('v.page_id', '=', r.id)
    .orderBy('v.version', 'desc')
    .execute();
  return {
    ...toItem(r),
    content: r.content,
    versions: versions.map((v) => ({
      version: v.version,
      title: v.title,
      publishedAt: iso(v.published_at),
      publishedBy: v.published_by ? { id: v.published_by, name: v.by_name ?? '' } : null,
    })),
  };
}

/** GET /v1/admin/legal-pages/:slug/versions/:version: one published version in full. */
export async function adminGetVersion(slug: string, version: number) {
  const page = await findPage(db, slug);
  const v = await db
    .selectFrom('legal_page_versions as v')
    .leftJoin('admin_users as a', 'a.id', 'v.published_by')
    .select([
      'v.version',
      'v.title',
      'v.content',
      'v.published_at',
      'v.published_by',
      'a.name as by_name',
    ])
    .where('v.page_id', '=', page.id)
    .where('v.version', '=', version)
    .executeTakeFirst();
  if (!v) throw AppError.notFound('That version of the page was not found.');
  return {
    slug: page.slug,
    version: v.version,
    title: v.title,
    content: v.content,
    contentHtml: renderMarkdown(v.content),
    publishedAt: iso(v.published_at),
    publishedBy: v.published_by ? { id: v.published_by, name: v.by_name ?? '' } : null,
  };
}

/** POST /v1/admin/legal-pages: a new page, as a draft. 409 SLUG_TAKEN. */
export async function createPage(b: CreateLegalBody, actor: Actor): Promise<LegalAdminDetail> {
  await db.transaction().execute(async (trx) => {
    const row = await trx
      .insertInto('legal_pages')
      .values({ slug: b.slug, title: b.title, content: b.content ?? '', updated_by: actor.adminId })
      .onConflict((oc) => oc.column('slug').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!row) {
      throw AppError.conflict('SLUG_TAKEN', 'A legal page with this slug already exists.');
    }
    await audit(trx, actor, 'legal_page.create', row.id, { slug: b.slug });
  });
  return adminGet(b.slug);
}

/** PUT /v1/admin/legal-pages/:slug: saves the draft. A published page stays live as it was. */
export async function saveDraft(
  slug: string,
  b: SaveLegalBody,
  actor: Actor,
): Promise<LegalAdminDetail> {
  await db.transaction().execute(async (trx) => {
    const page = await findPage(trx, slug, true);
    await trx
      .updateTable('legal_pages')
      .set({
        title: b.title,
        content: b.content,
        updated_by: actor.adminId,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', page.id)
      .execute();
    await audit(trx, actor, 'legal_page.update', page.id, {
      slug,
      titleChanged: page.title !== b.title,
      contentChanged: page.content !== b.content,
    });
  });
  return adminGet(slug);
}

/**
 * POST /v1/admin/legal-pages/:slug/publish (super only): the draft becomes version N+1 and goes
 * live. 422 EMPTY_CONTENT when the draft has no content; 409 NOTHING_TO_PUBLISH when the draft is
 * the same as the live version.
 */
export async function publishPage(slug: string, actor: Actor): Promise<LegalAdminDetail> {
  await db.transaction().execute(async (trx) => {
    const page = await findPage(trx, slug, true);
    if (page.content.trim() === '') {
      throw AppError.businessRule('EMPTY_CONTENT', 'Write the page content before publishing.');
    }
    if (page.version > 0) {
      const live = await trx
        .selectFrom('legal_page_versions')
        .select(['title', 'content'])
        .where('page_id', '=', page.id)
        .where('version', '=', page.version)
        .executeTakeFirst();
      if (live && live.title === page.title && live.content === page.content) {
        throw AppError.conflict(
          'NOTHING_TO_PUBLISH',
          'The draft is the same as the live version. Edit it first.',
        );
      }
    }
    const version = page.version + 1;
    await trx
      .insertInto('legal_page_versions')
      .values({
        page_id: page.id,
        version,
        title: page.title,
        content: page.content,
        published_by: actor.adminId,
      })
      .execute();
    await trx
      .updateTable('legal_pages')
      .set({
        status: 'published',
        version,
        published_at: sql<Date>`now()`,
        updated_by: actor.adminId,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', page.id)
      .execute();
    await audit(trx, actor, 'legal_page.publish', page.id, { slug, version });
  });
  return adminGet(slug);
}

/** DELETE /v1/admin/legal-pages/:slug: only a draft that was never published. 409 otherwise. */
export async function deletePage(slug: string, actor: Actor): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const page = await findPage(trx, slug, true);
    if (page.version > 0 || page.status !== 'draft') {
      throw AppError.conflict(
        'PAGE_PUBLISHED',
        'A page that was published cannot be deleted. Edit it and publish a new version instead.',
      );
    }
    await trx.deleteFrom('legal_pages').where('id', '=', page.id).execute();
    await audit(trx, actor, 'legal_page.delete', page.id, { slug });
  });
}
