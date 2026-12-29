import { Router, type Request, type Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import { asyncHandler, sendList } from '../../lib/http.js';
import { likeEscape } from '../../lib/search.js';
import { allowAdmin, authenticateAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import {
  LIVE_LINK_TYPES,
  liveLink,
  liveLinksByType,
  type LiveLink,
  type LiveLinksByType,
} from '../courts/courts.schemas.js';

/**
 * Module 17-4d: the active official links of courts, grouped by type, for every app court list
 * (court search / picker, court detail, judges directory, cases, bar directory). One query a page.
 */
export const OTP_NOTE =
  "Opens the court's own page. Some courts ask for your mobile number (OTP) there: that is the court's login, not Advo360's.";
export const VC_NOTE =
  "Joining a hearing by video needs the court's permission (follow the court's VC rules).";

export const emptyLinks = (): LiveLinksByType => ({
  live_stream: [],
  vc_link: [],
  display_board: [],
});

export function noteFor(type: string, youtube: boolean): string | null {
  if (type === 'vc_link') return VC_NOTE;
  return youtube ? null : OTP_NOTE;
}

export function lightLink(r: {
  title: string;
  url: string;
  kind: string;
  link_type: string;
}): LiveLink {
  const youtube = r.kind === 'youtube';
  return {
    title: r.title,
    url: r.url,
    type: r.link_type as LiveLink['type'],
    platform: youtube ? 'youtube' : 'website',
    note: noteFor(r.link_type, youtube),
  };
}

/** court id → links by type (only courts with at least one active link are in the map). */
export async function liveLinksFor(courtIds: string[]): Promise<Map<string, LiveLinksByType>> {
  const out = new Map<string, LiveLinksByType>();
  const ids = [...new Set(courtIds)];
  if (ids.length === 0) return out;
  const rows = await db
    .selectFrom('court_live_streams')
    .select(['court_id', 'title', 'url', 'kind', 'link_type'])
    .where('court_id', 'in', ids)
    .where('is_active', '=', true)
    .where('status', '=', 'active')
    .where('deleted_at', 'is', null)
    .orderBy('sort_order')
    .orderBy('created_at')
    .execute();
  for (const r of rows) {
    const g = out.get(r.court_id) ?? emptyLinks();
    const t = r.link_type as keyof LiveLinksByType;
    if (g[t]) g[t].push(lightLink(r));
    out.set(r.court_id, g);
  }
  return out;
}

export const liveFieldsOf = (m: Map<string, LiveLinksByType>, courtId: string) => {
  const g = m.get(courtId);
  return { hasLiveStream: !!g, liveStreams: g ?? emptyLinks() };
};

/** Adds hasLiveStream + liveStreams to each court item. */
export async function withLiveLinks<T extends { id: string }>(items: T[]) {
  const m = await liveLinksFor(items.map((i) => i.id));
  return items.map((i) => ({ ...i, ...liveFieldsOf(m, i.id) }));
}

// --- GET /v1/live-streams (app) and GET /v1/admin/live-streams (admin) ----------------------------
const courtOrder = (kind: string) => (kind === 'supreme_court' ? 0 : kind === 'high_court' ? 1 : 2);
type CourtRow = { id: string; name: string; state: string; kind: string };
const byCourt = (a: CourtRow, b: CourtRow) =>
  courtOrder(a.kind) - courtOrder(b.kind) || a.name.localeCompare(b.name, 'en');
const courtRef = (c: CourtRow) => ({ id: c.id, name: c.name, state: c.state, type: c.kind });

export const liveListQuery = z
  .object({
    type: z.enum(LIVE_LINK_TYPES).optional(),
    state: z.string().trim().min(1).max(100).optional(),
    q: z.string().trim().min(2).max(100).optional().describe('Part of the court name'),
  })
  .strict();
export const LINK_STATUSES = ['active', 'broken', 'hidden'] as const;
export const adminLiveListQuery = liveListQuery
  .extend({
    status: z
      .enum(LINK_STATUSES)
      .optional()
      .describe(
        'active = shown in the app; broken = failed 2 checks; hidden = turned off by an admin',
      ),
  })
  .strict();

const courtRefSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  state: z.string(),
  type: z.string().describe('courts.kind: supreme_court, high_court, …'),
});
export const liveCourtItem = z.object({ court: courtRefSchema, links: liveLinksByType });

const adminLink = liveLink.extend({
  id: z.string().uuid(),
  kind: z.enum(['gov', 'nic', 'youtube', 'web']),
  source: z.enum(['admin', 'discovered']),
  status: z.enum(LINK_STATUSES),
  failCount: z.number().int(),
  lastCheckedAt: z.string().nullable(),
  foundAt: z.string().nullable(),
  sortOrder: z.number().int(),
});
type AdminLink = z.infer<typeof adminLink>;
export const adminLiveCourtItem = z.object({
  court: courtRefSchema,
  links: z.object({
    live_stream: z.array(adminLink),
    vc_link: z.array(adminLink),
    display_board: z.array(adminLink),
  }),
  discovery: z
    .object({
      status: z.enum(['found', 'not_found', 'blocked', 'error', 'skipped']),
      error: z.string().nullable(),
      homepageUrl: z.string().nullable(),
      lastRunAt: z.string().nullable(),
    })
    .nullable()
    .describe('Last automatic search of the court website; null = never searched.'),
});

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const nameLike = (q: string) => `%${likeEscape(q.toLowerCase())}%`;

async function linkRows(opts: { type?: string; state?: string; q?: string; admin: boolean }) {
  return db
    .selectFrom('court_live_streams as s')
    .innerJoin('courts as c', 'c.id', 's.court_id')
    .select([
      's.id',
      's.court_id',
      's.title',
      's.url',
      's.kind',
      's.link_type',
      's.source',
      's.is_active',
      's.status',
      's.fail_count',
      's.last_checked_at',
      's.found_at',
      's.sort_order',
      'c.name as court_name',
      'c.state as court_state',
      'c.kind as court_kind',
    ])
    .where('s.deleted_at', 'is', null)
    .where('c.is_active', '=', true)
    .$if(!opts.admin, (b) => b.where('s.is_active', '=', true).where('s.status', '=', 'active'))
    .$if(!!opts.type, (b) => b.where('s.link_type', '=', opts.type!))
    .$if(!!opts.state, (b) => b.where(sql<boolean>`lower(c.state) = ${opts.state!.toLowerCase()}`))
    .$if(!!opts.q, (b) => b.where(sql<boolean>`lower(c.name) like ${nameLike(opts.q!)}`))
    .orderBy('s.sort_order')
    .orderBy('s.created_at')
    .execute();
}

export async function listLiveCourts(q: z.infer<typeof liveListQuery>) {
  const rows = await linkRows({ ...q, admin: false });
  const courts = new Map<string, { court: CourtRow; links: LiveLinksByType }>();
  for (const r of rows) {
    const c = courts.get(r.court_id) ?? {
      court: { id: r.court_id, name: r.court_name, state: r.court_state, kind: r.court_kind },
      links: emptyLinks(),
    };
    c.links[r.link_type as keyof LiveLinksByType]?.push(lightLink(r));
    courts.set(r.court_id, c);
  }
  return [...courts.values()]
    .sort((a, b) => byCourt(a.court, b.court))
    .map((c) => ({ court: courtRef(c.court), links: c.links }));
}

const linkStatus = (r: { is_active: boolean; status: string }) =>
  !r.is_active ? 'hidden' : r.status === 'broken' ? 'broken' : 'active';

export async function listAdminLiveCourts(q: z.infer<typeof adminLiveListQuery>) {
  const rows = (await linkRows({ ...q, admin: true })).filter(
    (r) => !q.status || linkStatus(r) === q.status,
  );
  // Courts the finder searched also show (with no links), unless a link filter is set.
  const disc = await db
    .selectFrom('court_stream_discovery as d')
    .innerJoin('courts as c', 'c.id', 'd.court_id')
    .select([
      'd.court_id',
      'd.status',
      'd.error',
      'd.homepage_url',
      'd.last_run_at',
      'c.name',
      'c.state',
      'c.kind',
    ])
    .where('c.is_active', '=', true)
    .$if(!!q.state, (b) => b.where(sql<boolean>`lower(c.state) = ${q.state!.toLowerCase()}`))
    .$if(!!q.q, (b) => b.where(sql<boolean>`lower(c.name) like ${nameLike(q.q!)}`))
    .execute();
  type Group = { live_stream: AdminLink[]; vc_link: AdminLink[]; display_board: AdminLink[] };
  const courts = new Map<string, { court: CourtRow; links: Group }>();
  const ensure = (c: CourtRow) => {
    let g = courts.get(c.id);
    if (!g) {
      g = { court: c, links: { live_stream: [], vc_link: [], display_board: [] } };
      courts.set(c.id, g);
    }
    return g;
  };
  for (const r of rows) {
    const g = ensure({
      id: r.court_id,
      name: r.court_name,
      state: r.court_state,
      kind: r.court_kind,
    });
    g.links[r.link_type as keyof Group]?.push({
      ...lightLink(r),
      id: r.id,
      kind: r.kind as AdminLink['kind'],
      source: r.source as AdminLink['source'],
      status: linkStatus(r),
      failCount: r.fail_count,
      lastCheckedAt: iso(r.last_checked_at),
      foundAt: iso(r.found_at),
      sortOrder: r.sort_order,
    });
  }
  const discBy = new Map(disc.map((d) => [d.court_id, d]));
  if (!q.type && !q.status) {
    for (const d of disc) ensure({ id: d.court_id, name: d.name, state: d.state, kind: d.kind });
  }
  return [...courts.values()]
    .sort((a, b) => byCourt(a.court, b.court))
    .map((c) => {
      const d = discBy.get(c.court.id);
      return {
        court: courtRef(c.court),
        links: c.links,
        discovery: d
          ? {
              status: d.status as 'found',
              error: d.error,
              homepageUrl: d.homepage_url,
              lastRunAt: iso(d.last_run_at),
            }
          : null,
      };
    });
}

/** Mounted at /v1/live-streams. Any signed-in user (same as the court list, which carries the links). */
export const liveStreamsRouter = Router();
liveStreamsRouter.get(
  '/',
  authenticate(),
  allow('any'),
  validate({ query: liveListQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'private, max-age=300');
    sendList(res, await listLiveCourts(req.query as z.infer<typeof liveListQuery>), null);
  }),
);

/** Mounted on the admin router: GET /v1/admin/live-streams (verifier, moderator, super). */
export const adminLiveListRouter = Router();
adminLiveListRouter.get(
  '/live-streams',
  authenticateAdmin(),
  allowAdmin(['verifier', 'moderator', 'super']),
  validate({ query: adminLiveListQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    sendList(
      res,
      await listAdminLiveCourts(req.query as unknown as z.infer<typeof adminLiveListQuery>),
      null,
    );
  }),
);
