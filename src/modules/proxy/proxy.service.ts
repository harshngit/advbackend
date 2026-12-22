import { checkEntitlement } from '../billing/entitlements.js';
import { sql } from 'kysely';
import { PROXY } from '../../config/proxy.js';
import { db } from '../../db/kysely.js';
import { notBlockedSql } from '../../lib/blocks.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue, type CursorValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { istDateOf, istDateTimeToUtc } from '../../lib/istDate.js';
import { enforce } from '../../lib/rateLimit.js';
import { publish } from '../../realtime/publish.js';
import {
  proxyDistanceSql,
  proxyMatchSql,
  findProxyCandidates,
} from '../advocates/locations.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { createDirectThread, findDirectThreadId, systemMessage } from '../chat/chat.threads.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { notify } from '../notifications/notify.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import { syncEventReminders } from '../reminders/reminders.sync.js';
import { insertReport } from '../reports/reports.repo.js';
import type {
  CreateProxyBody,
  ListProxyQuery,
  PatchProxyBody,
  ProxyItem,
  ReportProxyBody,
} from './proxy.schemas.js';

/**
 * Module 18a: proxy counsel (plans/18-feed-proxy.md, FINAL DECISIONS). Verified advocates only
 * (the route checks). First accept wins (row lock); the requester can release. Not visible → 404.
 */
const notFound = () => AppError.notFound('Proxy request not found.');
const state = (code: string, message: string) => AppError.conflict(code, message);
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const isTime = (v: CursorValue) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const H = 3600_000;

const COLUMNS = [
  'r.id',
  'r.requested_by',
  'r.accepted_by',
  'r.status',
  'r.kind',
  'r.needed_at',
  'r.matter',
  'r.stage',
  'r.case_type',
  'r.courtroom',
  'r.item_no',
  'r.instructions',
  'r.fee_paise',
  'r.case_no_enc',
  'r.case_title_enc',
  'r.hearing_id',
  'r.court_id',
  'r.accepted_at',
  'r.created_at',
  'c.name as court_name',
  'c.kind as court_kind',
  'c.district as court_district',
] as const;

/** Open requests I may see and accept (aliases r, c, ap = me, al = my live point). */
function nearQuery(executor: Executor, me: string) {
  return executor
    .selectFrom('proxy_requests as r')
    .innerJoin('courts as c', 'c.id', 'r.court_id')
    .innerJoin('users as ru', 'ru.id', 'r.requested_by')
    .innerJoin('advocate_profiles as ap', (j) => j.on('ap.user_id', '=', me))
    .leftJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
    .select(COLUMNS)
    .select(proxyDistanceSql.as('distance_km'))
    .where('ap.status', '=', 'verified')
    .where('r.requested_by', '!=', me)
    .where('ru.status', '=', 'active')
    .where('ru.deleted_at', 'is', null)
    .where('ru.deletion_requested_at', 'is', null)
    .where(notBlockedSql(me, 'r.requested_by'))
    .where(proxyMatchSql(PROXY.radiusKm));
}

/** Requests I made or accepted. */
function mineQuery(executor: Executor, me: string) {
  return executor
    .selectFrom('proxy_requests as r')
    .innerJoin('courts as c', 'c.id', 'r.court_id')
    .select(COLUMNS)
    .select(sql<number | null>`null::int`.as('distance_km'))
    .where((eb) => eb.or([eb('r.requested_by', '=', me), eb('r.accepted_by', '=', me)]));
}

type Row = Awaited<ReturnType<ReturnType<typeof mineQuery>['executeTakeFirstOrThrow']>>;

async function cards(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => x !== null))];
  const out = new Map<string, ProxyItem['requester']>();
  if (wanted.length === 0) return out;
  const rows = await db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .leftJoin('courts as pc', 'pc.id', 'p.primary_court_id')
    .select(['u.id', 'u.full_name', 'p.roll_name', 'u.avatar_file_id', 'p.enrolment_year'])
    .select(['pc.id as court_id', 'pc.name as court_name'])
    .where('u.id', 'in', wanted)
    .execute();
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      name: r.full_name ?? r.roll_name,
      photoUrl: await avatarUrlFor(r.avatar_file_id),
      enrolmentYear: r.enrolment_year,
      primaryCourt: r.court_id ? { id: r.court_id, name: r.court_name! } : null,
    });
  }
  return out;
}
const deleted = { id: null, name: null, photoUrl: null, enrolmentYear: null, primaryCourt: null };
const open = (enc: string | null) => (enc === null ? null : decrypt(enc));

async function toItems(me: string, rows: Row[]): Promise<ProxyItem[]> {
  const people = await cards(rows.flatMap((r) => [r.requested_by, r.accepted_by]));
  const out: ProxyItem[] = [];
  for (const r of rows) {
    const myRole =
      r.requested_by === me ? 'requester' : r.accepted_by === me ? 'responder' : 'viewer';
    const insider = myRole === 'requester' || (myRole === 'responder' && r.status !== 'open');
    const thread =
      insider && r.accepted_by ? await findDirectThreadId(db, r.requested_by, r.accepted_by) : null;
    out.push({
      id: r.id,
      status: r.status as ProxyItem['status'],
      kind: r.kind as ProxyItem['kind'],
      neededAt: iso(r.needed_at)!,
      court: { id: r.court_id, name: r.court_name, kind: r.court_kind, district: r.court_district },
      distanceKm: r.distance_km === null ? null : Number(r.distance_km),
      stage: r.stage,
      caseType: r.case_type as ProxyItem['caseType'],
      matter: r.matter,
      feePaise: r.fee_paise === null ? null : Number(r.fee_paise),
      requester: people.get(r.requested_by) ?? deleted,
      responder: insider && r.accepted_by ? (people.get(r.accepted_by) ?? deleted) : null,
      myRole,
      details: insider
        ? {
            caseNo: open(r.case_no_enc),
            caseTitle: open(r.case_title_enc),
            courtroom: r.courtroom,
            itemNo: r.item_no,
            instructions: open(r.instructions),
            hearingId: myRole === 'requester' ? r.hearing_id : null,
            chatThreadId: thread,
          }
        : null,
      acceptedAt: insider ? iso(r.accepted_at) : null,
      createdAt: iso(r.created_at)!,
    });
  }
  return out;
}

/** The row for someone who may see it (requester, responder, or a matching advocate while open). */
async function findVisible(executor: Executor, me: string, id: string): Promise<Row> {
  const mine = await mineQuery(executor, me).where('r.id', '=', id).executeTakeFirst();
  if (mine) return mine;
  const near = await nearQuery(executor, me)
    .where('r.id', '=', id)
    .where('r.status', '=', 'open')
    .where('r.needed_at', '>', new Date())
    .executeTakeFirst();
  if (!near) throw notFound();
  return near as Row;
}

export async function getProxy(me: string, id: string): Promise<ProxyItem> {
  const [item] = await toItems(me, [await findVisible(db, me, id)]);
  return item!;
}

/** GET /v1/proxy-requests: near = open ones I can take, soonest first; mine = newest first. */
export async function listProxy(me: string, q: ListProxyQuery) {
  if (q.scope === 'near') {
    const after = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : null;
    const rows = await nearQuery(db, me)
      .where('r.status', '=', 'open')
      .where('r.needed_at', '>', new Date())
      .$if(after !== null, (b) =>
        b.where(
          sql<boolean>`(r.needed_at, r.id) > (${after![0]}::timestamptz, ${after![1]}::uuid)`,
        ),
      )
      .orderBy('r.needed_at')
      .orderBy('r.id')
      .limit(q.limit + 1)
      .execute();
    const page = rows.slice(0, q.limit) as Row[];
    const last = page[page.length - 1];
    const located = await db
      .selectFrom('advocate_profiles as ap')
      .leftJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
      .select(['ap.primary_court_id', 'ap.chamber_location', 'al.advocate_id'])
      .where('ap.user_id', '=', me)
      .executeTakeFirst();
    return {
      items: await toItems(me, page),
      nextCursor:
        rows.length > q.limit && last ? encodeCursor([iso(last.needed_at), last.id]) : null,
      locationNeeded:
        !located?.primary_court_id && !located?.chamber_location && !located?.advocate_id,
    };
  }
  const after = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : null;
  const rows = await mineQuery(db, me)
    .$if(q.role === 'requested', (b) => b.where('r.requested_by', '=', me))
    .$if(q.role === 'accepted', (b) => b.where('r.accepted_by', '=', me))
    .$if(q.status !== undefined, (b) => b.where('r.status', '=', q.status!))
    .$if(after !== null, (b) =>
      b.where(sql<boolean>`(r.created_at, r.id) < (${after![0]}::timestamptz, ${after![1]}::uuid)`),
    )
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: await toItems(me, page),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
    locationNeeded: false,
  };
}

function checkTime(neededAt: Date) {
  const now = Date.now();
  if (
    neededAt.getTime() < now + PROXY.minLeadMinutes * 60_000 ||
    neededAt.getTime() > now + PROXY.maxAheadDays * 24 * H
  ) {
    throw AppError.businessRule(
      'NEEDED_AT_OUT_OF_RANGE',
      `Pick a time at least ${PROXY.minLeadMinutes} minutes from now and within ${PROXY.maxAheadDays} days.`,
    );
  }
}
const field = (path: string, message: string) =>
  AppError.validation([{ location: 'body', path, message, code: 'custom' }]);

/** POST /v1/proxy-requests (from a hearing or by hand). */
export async function createProxy(me: string, b: CreateProxyBody): Promise<ProxyItem> {
  const running = await db
    .selectFrom('proxy_requests')
    .select(sql<string>`count(*)`.as('n'))
    .where('requested_by', '=', me)
    .where('status', 'in', ['open', 'accepted'])
    .executeTakeFirstOrThrow();
  if (Number(running.n) >= PROXY.maxRunning) {
    throw AppError.businessRule(
      'TOO_MANY_PROXY_REQUESTS',
      `You can have at most ${PROXY.maxRunning} proxy requests running at once.`,
    );
  }
  let courtId = b.courtId ?? null;
  let neededAt = b.neededAt ? new Date(b.neededAt) : null;
  const fill = {
    stage: b.stage ?? null,
    caseType: b.caseType ?? null,
    courtroom: b.courtroom ?? null,
    itemNo: b.itemNo ?? null,
    caseNo: null as string | null,
    caseTitle: null as string | null,
  };
  if (b.hearingId) {
    const h = await db
      .selectFrom('hearings as h')
      .innerJoin('cases as k', 'k.id', 'h.case_id')
      .select(['h.date', 'h.purpose', 'h.courtroom', 'h.item_no'])
      .select([
        'k.court_id',
        'k.case_no',
        'k.title',
        'k.case_type',
        'k.stage',
        'k.courtroom as kroom',
      ])
      .where('h.id', '=', b.hearingId)
      .where('k.advocate_id', '=', me)
      .where('k.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!h) throw AppError.notFound('Hearing not found.');
    courtId ??= h.court_id;
    if (!courtId) {
      throw AppError.businessRule(
        'CASE_HAS_NO_COURT',
        'This case has no court yet. Pick the court for the proxy request.',
      );
    }
    neededAt ??= istDateTimeToUtc(String(h.date).slice(0, 10), PROXY.defaultHearingTime);
    fill.stage = b.stage !== undefined ? b.stage : (h.purpose ?? h.stage);
    fill.caseType = b.caseType !== undefined ? b.caseType : (h.case_type as typeof fill.caseType);
    fill.courtroom = b.courtroom !== undefined ? b.courtroom : (h.courtroom ?? h.kroom);
    fill.itemNo = b.itemNo !== undefined ? b.itemNo : h.item_no;
    if (b.shareCaseDetails) {
      fill.caseNo = h.case_no;
      fill.caseTitle = h.title;
    }
  }
  if (!courtId) throw field('courtId', 'Pick the court.');
  if (!neededAt) throw field('neededAt', 'Pick the date and time.');
  const court = await db
    .selectFrom('courts')
    .select('id')
    .where('id', '=', courtId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!court) throw field('courtId', 'This court is not in the list.');
  checkTime(neededAt);
  await checkEntitlement(me, 'proxyRequestsPerMonth');
  await enforce(
    `proxy-create:${me}`,
    PROXY.createsPerDay,
    24 * 3600,
    'Too many proxy requests today. Please try again tomorrow.',
  );
  const row = await db
    .insertInto('proxy_requests')
    .values({
      requested_by: me,
      court_id: courtId,
      hearing_id: b.hearingId ?? null,
      needed_at: neededAt,
      kind: b.kind,
      matter: b.matter,
      stage: fill.stage,
      case_type: fill.caseType,
      courtroom: fill.courtroom,
      item_no: fill.itemNo,
      instructions: b.instructions ? encrypt(b.instructions) : null,
      fee_paise: b.feePaise ?? null,
      case_no_enc: fill.caseNo ? encrypt(fill.caseNo) : null,
      case_title_enc: fill.caseTitle ? encrypt(fill.caseTitle) : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await pushNearby(row.id, me);
  return getProxy(me, row.id);
}

/** `proxy.nearby` to the nearest matching available advocates not told before (max 30 new). */
export async function pushNearby(id: string, requester: string): Promise<number> {
  const candidates = await findProxyCandidates(db, {
    requestId: id,
    requester,
    km: PROXY.radiusKm,
    limit: PROXY.pushMax * 2,
  });
  let told = 0;
  for (const advocateId of candidates) {
    if (told >= PROXY.pushMax) break;
    const out = await notify('proxy.nearby', {
      recipients: [advocateId],
      data: { proxyId: id },
      dedupeKey: `proxy.nearby:${id}`,
    });
    told += out.filter((o) => o.created).length;
  }
  if (told > 0) {
    await db
      .updateTable('proxy_requests')
      .set({ notified_count: sql`notified_count + ${told}` })
      .where('id', '=', id)
      .execute();
  }
  return told;
}

/** PATCH /v1/proxy-requests/:id: requester, while open. */
export async function patchProxy(me: string, id: string, b: PatchProxyBody): Promise<ProxyItem> {
  await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    if (!r || r.requested_by !== me) throw notFound();
    if (r.status !== 'open' || new Date(r.needed_at) <= new Date()) {
      throw state('PROXY_NOT_OPEN', 'Only an open request can be changed. Release it first.');
    }
    if (b.neededAt !== undefined) checkTime(new Date(b.neededAt));
    await trx
      .updateTable('proxy_requests')
      .set({
        ...(b.neededAt !== undefined && { needed_at: new Date(b.neededAt) }),
        ...(b.matter !== undefined && { matter: b.matter }),
        ...(b.stage !== undefined && { stage: b.stage }),
        ...(b.courtroom !== undefined && { courtroom: b.courtroom }),
        ...(b.itemNo !== undefined && { item_no: b.itemNo }),
        ...(b.instructions !== undefined && {
          instructions: b.instructions ? encrypt(b.instructions) : null,
        }),
        ...(b.feePaise !== undefined && { fee_paise: b.feePaise }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  });
  return getProxy(me, id);
}

const lock = (trx: Executor, id: string) =>
  trx.selectFrom('proxy_requests').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();

/** The responder's diary entry and its reminders go (release, withdraw, cancel, removal). */
async function dropDiaryEntry(trx: Executor, id: string) {
  const ev = await trx
    .selectFrom('diary_events')
    .select('id')
    .where('proxy_request_id', '=', id)
    .executeTakeFirst();
  if (!ev) return;
  await cancelReminders(trx, 'diary_event', ev.id);
  await trx.deleteFrom('diary_events').where('id', '=', ev.id).execute();
}

const when = (d: Date | string) => {
  const t = new Date(d);
  const time = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(t);
  return `${istDateOf(t)} ${time}`;
};

async function chatLine(trx: Executor, a: string, b: string, text: string, open: boolean) {
  let thread = await findDirectThreadId(trx, a, b);
  if (!thread && open) {
    const key = `chat:pair:${[a, b].sort().join(':')}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
    thread = (await createDirectThread(trx, b, a)).id;
  }
  if (thread) await systemMessage(trx, thread, text);
  return thread;
}

function announce(id: string, status: string, people: (string | null)[]) {
  for (const u of new Set(people)) if (u) publish(`user:${u}`, 'proxy:updated', { id, status });
}

/** POST /:id/accept: first accept wins (row lock). Diary entry + reminder; chat with the requester. */
export async function acceptProxy(me: string, id: string): Promise<ProxyItem> {
  await enforce(
    `proxy-accept:${me}`,
    PROXY.acceptsPerDay,
    24 * 3600,
    'Too many accepts today. Please try again tomorrow.',
  );
  const done = await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    if (!r) throw notFound();
    if (r.requested_by === me) {
      throw AppError.businessRule('CANNOT_ACCEPT_OWN', "You can't accept your own request.");
    }
    if (r.accepted_by === me && r.status === 'accepted') return null; // already mine
    // Visible to me at all? (court match, not blocked, same world) — ignoring the status.
    const ok = await nearQuery(trx, me).where('r.id', '=', id).executeTakeFirst();
    if (!ok) throw notFound();
    if (r.status === 'accepted') {
      throw state('PROXY_TAKEN', 'Another advocate has already accepted this request.');
    }
    if (r.status !== 'open' || new Date(r.needed_at) <= new Date()) {
      throw state('PROXY_NOT_OPEN', 'This request is no longer open.');
    }
    const now = new Date();
    await trx
      .updateTable('proxy_requests')
      .set({ status: 'accepted', accepted_by: me, accepted_at: now, updated_at: now })
      .where('id', '=', id)
      .execute();
    const ev = await trx
      .insertInto('diary_events')
      .values({
        advocate_id: me,
        kind: 'appointment',
        title: `Proxy: ${ok.court_name}`.slice(0, 200),
        starts_at: r.needed_at,
        duration_min: null,
        place: ok.court_name,
        note: 'Proxy counsel. Details in Diary → Proxy.',
        case_id: null,
        remind_before_min: [...PROXY.reminderBeforeMin],
        proxy_request_id: id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await syncEventReminders(trx, ev.id);
    const thread = await chatLine(
      trx,
      me,
      r.requested_by,
      `Proxy accepted: ${ok.court_name}, ${when(r.needed_at)}`,
      true,
    );
    return { requester: r.requested_by, thread, at: now };
  });
  if (done) {
    await notify('proxy.accepted', {
      recipients: [done.requester],
      data: { proxyId: id },
      dedupeKey: `proxy.accepted:${id}:${done.at.getTime()}`,
    });
    announce(id, 'accepted', [done.requester, me]);
    for (const u of [done.requester, me])
      publish(`user:${u}`, 'chat:thread', { threadId: done.thread });
  }
  return getProxy(me, id);
}

type Ending = 'release' | 'withdraw' | 'cancel' | 'complete' | 'no_show';

/** release / withdraw / cancel / complete / no-show. */
export async function endProxy(me: string, id: string, action: Ending): Promise<ProxyItem> {
  if (action === 'release' || action === 'withdraw') {
    await enforce(
      `proxy-release:${me}`,
      PROXY.releasesPerDay,
      24 * 3600,
      'Too many releases today. Please try again tomorrow.',
    );
  }
  const done = await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    const mine = action === 'withdraw' ? r?.accepted_by === me : r?.requested_by === me;
    if (!r || !mine) throw notFound();
    const now = Date.now();
    const at = new Date(r.needed_at).getTime();
    const bad = (msg: string) => state('PROXY_STATE', msg);
    const other = action === 'withdraw' ? r.requested_by : r.accepted_by;
    const set: Record<string, unknown> = { updated_at: new Date() };
    let next: string;
    if (action === 'release' || action === 'withdraw') {
      if (r.status !== 'accepted' || at <= now)
        throw bad('Only an accepted request before its time.');
      if (action === 'withdraw' && at - now < PROXY.withdrawCutoffHours * H) {
        throw state(
          'TOO_LATE_TO_WITHDRAW',
          `You can withdraw until ${PROXY.withdrawCutoffHours} hours before. Please talk to the requester.`,
        );
      }
      next = 'open';
      Object.assign(set, {
        status: next,
        accepted_by: null,
        accepted_at: null,
        released_count: sql`released_count + 1`,
      });
    } else if (action === 'cancel') {
      if (!['open', 'accepted'].includes(r.status) || at <= now) {
        throw bad('Only an open or accepted request before its time can be cancelled.');
      }
      next = 'cancelled';
      Object.assign(set, { status: next, cancelled_at: new Date() });
    } else if (action === 'complete') {
      if (r.status !== 'accepted' || at > now) throw bad('Mark it done after the hearing time.');
      next = 'completed';
      Object.assign(set, { status: next, completed_at: new Date() });
    } else {
      if (r.status !== 'accepted' || at > now || now > at + PROXY.noShowWindowHours * H) {
        throw bad(
          `A no-show can be marked within ${PROXY.noShowWindowHours} hours after the hearing time.`,
        );
      }
      next = 'no_show';
      Object.assign(set, { status: next, no_show_at: new Date() });
    }
    await trx.updateTable('proxy_requests').set(set).where('id', '=', id).execute();
    if (['release', 'withdraw', 'cancel'].includes(action)) await dropDiaryEntry(trx, id);
    if (other && action !== 'complete') {
      const text = {
        release: 'The proxy request was released.',
        withdraw: 'The proxy request was withdrawn by the responder.',
        cancel: 'The proxy request was cancelled.',
        no_show: 'The requester marked the proxy as not attended.',
      }[action as Exclude<Ending, 'complete'>];
      await chatLine(trx, r.requested_by, other, text, false);
    }
    return { next, other, requester: r.requested_by, responder: r.accepted_by };
  });
  if (done.other && action !== 'complete') {
    await notify('proxy.updated', {
      recipients: [done.other],
      data: { proxyId: id },
      dedupeKey: `proxy.updated:${id}:${Date.now()}`,
    });
  }
  announce(id, done.next, [done.requester, done.responder]);
  if (done.next === 'open') await pushNearby(id, done.requester);
  return getProxy(me, id);
}

/** POST /:id/report: an advocate who can see it (not the requester). */
export async function reportProxy(me: string, id: string, b: ReportProxyBody) {
  const r = await findVisible(db, me, id);
  if (r.requested_by === me) {
    throw AppError.businessRule('CANNOT_REPORT_OWN', "You can't report your own request.");
  }
  await enforce(
    `proxy-report:${me}`,
    PROXY.reportsPerDay,
    24 * 3600,
    'Too many reports today. Please try again tomorrow.',
  );
  const out = await insertReport(db, {
    reporterId: me,
    targetType: 'proxy_request',
    targetId: id,
    reason: b.reason,
    note: b.note ?? null,
  });
  if (out.created) {
    await notifyAdmins('content.reported', {
      data: { reportId: out.id, proxyId: id },
      dedupeKey: `content.reported:${out.id}`,
    });
  }
  return { reportId: out.id, created: out.created };
}

/** Runner, every 5 min: open past their time → expired; accepted 48 h past → completed. */
export async function runProxyTick(): Promise<{ expired: number; completed: number }> {
  const expired = await db
    .updateTable('proxy_requests')
    .set({ status: 'expired', updated_at: new Date() })
    .where('status', '=', 'open')
    .where('needed_at', '<=', new Date())
    .returning(['id', 'requested_by'])
    .execute();
  for (const r of expired) {
    await notify('proxy.expired', {
      recipients: [r.requested_by],
      data: { proxyId: r.id },
      dedupeKey: `proxy.expired:${r.id}`,
    });
    announce(r.id, 'expired', [r.requested_by]);
  }
  const completed = await db
    .updateTable('proxy_requests')
    .set({ status: 'completed', completed_at: new Date(), updated_at: new Date() })
    .where('status', '=', 'accepted')
    .where('needed_at', '<=', new Date(Date.now() - PROXY.autoCompleteHours * H))
    .returning('id')
    .execute();
  return { expired: expired.length, completed: completed.length };
}

// --- moderation, retention, account purge ----------------------------------------------------

/** For the admin report view: the request as a matching advocate sees it before accepting. */
export async function reportedProxy(id: string) {
  const r = await db
    .selectFrom('proxy_requests as r')
    .innerJoin('courts as c', 'c.id', 'r.court_id')
    .select(COLUMNS)
    .where('r.id', '=', id)
    .executeTakeFirst();
  if (!r) return null;
  const people = await cards([r.requested_by]);
  const p = people.get(r.requested_by);
  return {
    id: r.id,
    status: r.status as ProxyItem['status'],
    kind: r.kind as ProxyItem['kind'],
    neededAt: iso(r.needed_at)!,
    court: { id: r.court_id, name: r.court_name },
    stage: r.stage,
    matter: r.matter,
    feePaise: r.fee_paise === null ? null : Number(r.fee_paise),
    requester: { id: r.requested_by, name: p?.name ?? null },
  };
}

/** Resolving a report with `remove`: cancelled, diary entry gone, both sides told. Audited by caller. */
export async function removeProxyTx(trx: Executor, id: string) {
  const r = await lock(trx, id);
  if (!r) return null;
  if (['open', 'accepted'].includes(r.status)) {
    await trx
      .updateTable('proxy_requests')
      .set({
        status: 'cancelled',
        cancelled_at: new Date(),
        removed_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await dropDiaryEntry(trx, id);
  }
  return { id, people: [r.requested_by, r.accepted_by] };
}
export async function announceProxyRemoved(out: { id: string; people: (string | null)[] }) {
  for (const u of out.people) {
    if (u) {
      await notify('proxy.updated', {
        recipients: [u],
        data: { proxyId: out.id },
        dedupeKey: `proxy.updated:${out.id}:removed`,
      });
    }
  }
  announce(out.id, 'cancelled', out.people);
}

const ENDED = ['cancelled', 'expired', 'completed', 'no_show'];
const purgeCutoff = sql<Date>`now() - make_interval(days => 180)`;
export async function countProxyToPurge() {
  const row = await db
    .selectFrom('proxy_requests')
    .select(sql<string>`count(*)`.as('n'))
    .where('status', 'in', ENDED)
    .where('needed_at', '<', purgeCutoff)
    .executeTakeFirstOrThrow();
  return { wouldDelete: Number(row.n) };
}
export async function purgeProxy() {
  const res = await db
    .deleteFrom('proxy_requests')
    .where('status', 'in', ENDED)
    .where('needed_at', '<', purgeCutoff)
    .executeTakeFirst();
  return { deleted: Number(res.numDeletedRows) };
}

/** Account purge, before the user row goes: their accepted requests reopen (or count as done). */
export async function releaseAcceptedBy(trx: Executor, userId: string): Promise<void> {
  await trx
    .updateTable('proxy_requests')
    .set({
      status: sql`case when needed_at > now() then 'open' else 'completed' end`,
      completed_at: sql`case when needed_at > now() then null else now() end`,
      accepted_by: null,
      accepted_at: null,
      updated_at: new Date(),
    })
    .where('accepted_by', '=', userId)
    .where('status', '=', 'accepted')
    .execute();
}
