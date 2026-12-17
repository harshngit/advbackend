import { sql, type RawBuilder } from 'kysely';
import { db } from '../../db/kysely.js';
import { CsvError, parseCsv, type CsvRecord } from '../../lib/csv.js';
import { AppError, type FieldError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import {
  COURT_CSV_COLUMNS,
  HOLIDAY_CSV_COLUMNS,
  IMPORT_MAX_ROWS,
  SYNCED_FIELDS,
  httpsUrl,
  isOfficialHost,
  type AdminCourt,
  type AdminCourtsQuery,
  type AdminHolidaysQuery,
  type CreateCourtBody,
  type CreateHolidayBody,
  type ImportResult,
  type ImportRowResult,
  type SyncedField,
  type UpdateCourtBody,
} from './courts.admin.schemas.js';
import * as repo from './courts.repo.js';
import {
  COURT_KINDS,
  HOLIDAY_APPLIES_TO,
  HOLIDAY_KINDS,
  HOLIDAY_SCOPES,
  SATURDAY_RULES,
  isoDate,
  type CourtItem,
  type HolidayItem,
} from './courts.schemas.js';
import {
  courtTier,
  decodeCursor,
  encodeCursor,
  toCourtItem,
  toHolidayItem,
} from './courts.service.js';

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

const PG_UNIQUE_VIOLATION = '23505';
const isUniqueViolation = (err: unknown) =>
  typeof err === 'object' &&
  err !== null &&
  (err as { code?: string }).code === PG_UNIQUE_VIOLATION;

const bodyField = (path: string, message: string): FieldError => ({
  location: 'body',
  path,
  message,
  code: 'custom',
});

const courtExists = () =>
  AppError.conflict(
    'COURT_EXISTS',
    'A court with this name and state (or this eCourts code) already exists.',
  );
const holidayExists = () =>
  AppError.conflict(
    'HOLIDAY_EXISTS',
    'This scope already has an entry of this kind starting on that date. Delete it first.',
  );

const point = (lat: number, lng: number): RawBuilder<string> =>
  sql<string>`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;

const iso = (v: Date | string | null): string | null => (v ? new Date(v).toISOString() : null);

const SYNCED_KEYS = Object.keys(SYNCED_FIELDS) as SyncedField[];

export function toAdminCourt(row: repo.CourtFullRow): AdminCourt {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as AdminCourt['kind'],
    state: row.state,
    district: row.district,
    city: row.city,
    taluka: row.taluka,
    address: row.address,
    pincode: row.pincode,
    phone: row.phone,
    ecourtsCode: row.ecourts_code,
    parentCourtId: row.parent_court_id,
    location: row.lat !== null && row.lng !== null ? { lat: row.lat, lng: row.lng } : null,
    websiteUrl: row.website_url,
    ecourtsUrl: row.ecourts_url,
    causeListUrl: row.cause_list_url,
    displayBoardUrl: row.display_board_url,
    sourceUrl: row.source_url,
    saturdayRule: row.saturday_rule as AdminCourt['saturdayRule'],
    subordinateSaturdayRule: row.subordinate_saturday_rule as AdminCourt['saturdayRule'],
    linksVerifiedAt: iso(row.links_verified_at),
    isActive: row.is_active,
    source: row.source as AdminCourt['source'],
    complexName: row.complex_name,
    external: row.external_state_code
      ? {
          stateCode: row.external_state_code,
          districtCode: row.external_district_code,
          complexCode: row.external_complex_code,
        }
      : null,
    lastSyncedAt: iso(row.last_synced_at),
    lockedFields: SYNCED_KEYS.filter((k) => row.admin_locked_fields.includes(SYNCED_FIELDS[k])),
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

async function loadAdminCourt(executor: Executor, id: string): Promise<AdminCourt> {
  const row = await repo.findCourtFull(executor, id);
  if (!row) throw AppError.notFound('Court not found.');
  return toAdminCourt(row);
}

/** API field → courts column values (only the keys present). */
function courtColumns(body: Partial<CreateCourtBody>) {
  const set: Record<string, unknown> = {};
  const simple: [keyof CreateCourtBody, string][] = [
    ['name', 'name'],
    ['kind', 'kind'],
    ['state', 'state'],
    ['district', 'district'],
    ['city', 'city'],
    ['taluka', 'taluka'],
    ['address', 'address'],
    ['pincode', 'pincode'],
    ['phone', 'phone'],
    ['ecourtsCode', 'ecourts_code'],
    ['parentCourtId', 'parent_court_id'],
    ['websiteUrl', 'website_url'],
    ['ecourtsUrl', 'ecourts_url'],
    ['causeListUrl', 'cause_list_url'],
    ['displayBoardUrl', 'display_board_url'],
    ['sourceUrl', 'source_url'],
    ['saturdayRule', 'saturday_rule'],
    ['subordinateSaturdayRule', 'subordinate_saturday_rule'],
    ['isActive', 'is_active'],
  ];
  for (const [key, column] of simple) if (body[key] !== undefined) set[column] = body[key];
  if (body.location !== undefined) {
    set.location = body.location ? point(body.location.lat, body.location.lng) : null;
  }
  if (body.linksVerifiedAt !== undefined) {
    set.links_verified_at = body.linksVerifiedAt ? new Date(body.linksVerifiedAt) : null;
  }
  return set;
}

async function assertParent(executor: Executor, selfId: string | null, parentId: string) {
  if (selfId && parentId === selfId) {
    throw AppError.validation([bodyField('parentCourtId', 'A court cannot be its own parent.')]);
  }
  const chain = await repo.findChain(executor, parentId);
  if (chain.length === 0) {
    throw AppError.validation([bodyField('parentCourtId', 'Parent court not found.')]);
  }
  if (selfId && chain.some((c) => c.id === selfId)) {
    throw AppError.validation([
      bodyField('parentCourtId', 'This parent would make a loop (it sits under this court).'),
    ]);
  }
}

function audit(
  executor: Executor,
  actor: AdminActor,
  action: string,
  targetType: string,
  targetId: string | null,
  meta: Record<string, unknown>,
) {
  return insertAudit(executor, {
    actorType: 'admin',
    actorId: actor.adminId,
    action,
    targetType,
    targetId,
    ip: actor.ip,
    meta,
  });
}

// ---------------------------------------------------------------------------------------------
// Courts
// ---------------------------------------------------------------------------------------------

export async function listCourts(
  query: AdminCourtsQuery,
): Promise<{ items: (CourtItem & { isActive: boolean })[]; nextCursor: string | null }> {
  const rows = await repo.listCourts(db, {
    q: query.q || undefined,
    state: query.state,
    active: query.active === 'all' ? undefined : query.active === 'true',
    after: query.cursor ? decodeCursor(query.cursor) : undefined,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({ ...toCourtItem(r), isActive: r.is_active })),
    nextCursor: rows.length > query.limit && last ? encodeCursor(last) : null,
  };
}

export const getCourt = (id: string) => loadAdminCourt(db, id);

/** Runs a write that may hit the (name, state) / eCourts code keys; turns that into COURT_EXISTS. */
export async function guardCourtExists<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isUniqueViolation(err)) throw courtExists();
    throw err;
  }
}

/** Creates a court inside the caller's transaction (also used to approve a court request). */
export async function createCourtTx(
  trx: Executor,
  body: CreateCourtBody,
  actor: AdminActor,
): Promise<AdminCourt> {
  if (body.parentCourtId) await assertParent(trx, null, body.parentCourtId);
  const values = courtColumns(body) as { name: string; kind: string; state: string };
  const { id } = await trx
    .insertInto('courts')
    .values(values)
    .returning('id')
    .executeTakeFirstOrThrow();
  const after = await loadAdminCourt(trx, id);
  await audit(trx, actor, 'court.create', 'court', id, { after });
  return after;
}

export const createCourt = (body: CreateCourtBody, actor: AdminActor): Promise<AdminCourt> =>
  guardCourtExists(() => db.transaction().execute((trx) => createCourtTx(trx, body, actor)));

export async function updateCourt(
  id: string,
  body: UpdateCourtBody,
  actor: AdminActor,
): Promise<AdminCourt> {
  return guardCourtExists(() =>
    db.transaction().execute(async (trx) => {
      const before = await loadAdminCourt(trx, id);
      if (body.parentCourtId) await assertParent(trx, id, body.parentCourtId);
      // What an admin changes by hand stays: the court sync never writes a locked field.
      const locked =
        body.lockedFields ??
        SYNCED_KEYS.filter(
          (k) =>
            before.lockedFields.includes(k) || (body[k] !== undefined && body[k] !== before[k]),
        );
      await trx
        .updateTable('courts')
        .set({
          ...courtColumns(body),
          admin_locked_fields: [...new Set(locked)].map((k) => SYNCED_FIELDS[k]),
          ...(body.isActive !== undefined && { deactivated_by_sync: false }),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      const after = await loadAdminCourt(trx, id);
      await audit(trx, actor, 'court.update', 'court', id, { before, after });
      return after;
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Holidays
// ---------------------------------------------------------------------------------------------

export async function listHolidays(
  query: AdminHolidaysQuery,
): Promise<{ items: HolidayItem[]; nextCursor: null }> {
  let filter: repo.HolidayFilter = { all: true };
  if (query.courtId) {
    const court = await repo.findCourtFull(db, query.courtId);
    if (!court) throw AppError.notFound('Court not found.');
    filter = { court: { id: court.id, state: court.state, tier: courtTier(court.kind) } };
  } else if (query.state) {
    filter = { state: query.state };
  }
  const rows = await repo.listHolidays(db, query.from, query.to, filter);
  return { items: rows.map(toHolidayItem), nextCursor: null };
}

interface HolidayInput {
  date: string;
  endDate: string | null;
  kind: string;
  scope: string;
  state: string | null;
  courtId: string | null;
  appliesTo: string;
  filingOpen: boolean | null;
}

/** Scope / kind rules shared by the API and the CSV import. Returns field → message. */
function holidayRuleErrors(h: HolidayInput): { field: string; message: string }[] {
  const errors: { field: string; message: string }[] = [];
  if (h.endDate && h.endDate < h.date) {
    errors.push({ field: 'endDate', message: 'endDate must be on or after date.' });
  }
  if (h.scope === 'national' && (h.state || h.courtId)) {
    errors.push({ field: 'scope', message: 'A national entry has no state or court.' });
  }
  if (h.scope === 'state') {
    if (!h.state) errors.push({ field: 'state', message: 'A state entry needs the state.' });
    if (h.courtId) errors.push({ field: 'courtId', message: 'A state entry has no court.' });
  }
  if (h.scope === 'court') {
    if (!h.courtId) errors.push({ field: 'courtId', message: 'A court entry needs the court.' });
    if (h.state) errors.push({ field: 'state', message: 'A court entry has no state.' });
    if (h.appliesTo !== 'all') {
      errors.push({
        field: 'appliesTo',
        message: 'A court entry applies to that court only: use all.',
      });
    }
  }
  if (h.filingOpen !== null && h.kind !== 'vacation') {
    errors.push({ field: 'filingOpen', message: 'filingOpen is only for vacations.' });
  }
  return errors;
}

export async function createHoliday(
  body: CreateHolidayBody,
  actor: AdminActor,
): Promise<HolidayItem> {
  const input: HolidayInput = {
    date: body.date,
    endDate: body.endDate ?? null,
    kind: body.kind,
    scope: body.scope,
    state: body.state ?? null,
    courtId: body.courtId ?? null,
    appliesTo: body.appliesTo,
    filingOpen: body.filingOpen ?? null,
  };
  const errors = holidayRuleErrors(input);
  if (errors.length) throw AppError.validation(errors.map((e) => bodyField(e.field, e.message)));
  if (input.courtId && !(await repo.findCourtFull(db, input.courtId))) {
    throw AppError.validation([bodyField('courtId', 'Court not found.')]);
  }
  try {
    return await db.transaction().execute(async (trx) => {
      const { id } = await trx
        .insertInto('court_holidays')
        .values({
          date: input.date,
          end_date: input.endDate,
          name: body.name,
          kind: input.kind,
          state: input.state,
          court_id: input.courtId,
          applies_to: input.appliesTo,
          filing_open: input.filingOpen,
          source_url: body.sourceUrl ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const after = toHolidayItem((await repo.findHoliday(trx, id)) as repo.HolidayRow);
      await audit(trx, actor, 'court_holiday.create', 'court_holiday', id, { after });
      return after;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw holidayExists();
    throw err;
  }
}

export async function deleteHoliday(id: string, actor: AdminActor): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findHoliday(trx, id);
    if (!row) throw AppError.notFound('Holiday not found.');
    await trx.deleteFrom('court_holidays').where('id', '=', id).execute();
    await audit(trx, actor, 'court_holiday.delete', 'court_holiday', id, {
      before: toHolidayItem(row),
    });
  });
}

// ---------------------------------------------------------------------------------------------
// CSV import (preview by default, apply on request). Blank cell = leave unchanged (default on a
// new row); the word NULL = clear the value.
// ---------------------------------------------------------------------------------------------

type Cell = string | null | undefined;

function cell(values: Record<string, string>, column: string): Cell {
  const v = values[column];
  if (v === undefined || v === '') return undefined;
  return v.toUpperCase() === 'NULL' ? null : v;
}

interface RowWork {
  result: ImportRowResult;
  err: (field: string, message: string) => void;
}

function newRow(record: CsvRecord, key: string): RowWork {
  const result: ImportRowResult = {
    row: record.row,
    action: 'unchanged',
    key,
    changes: [],
    errors: [],
    warnings: [],
  };
  return { result, err: (field, message) => result.errors.push({ field, message }) };
}

function finish(rows: ImportRowResult[], applied: boolean): ImportResult {
  for (const r of rows) if (r.errors.length) r.action = 'error';
  const count = (a: ImportRowResult['action']) => rows.filter((r) => r.action === a).length;
  return {
    applied,
    summary: {
      rows: rows.length,
      create: count('create'),
      update: count('update'),
      unchanged: count('unchanged'),
      errors: count('error'),
    },
    rows,
  };
}

function csvFailure(err: unknown): never {
  if (err instanceof CsvError) throw AppError.validation([bodyField('body', err.message)]);
  throw err;
}

function rowErrorsToFields(rows: ImportRowResult[]): FieldError[] {
  return rows.flatMap((r) => r.errors.map((e) => bodyField(`rows.${r.row}.${e.field}`, e.message)));
}

/** Validates a text cell; returns the value or reports the error. */
function textCell(w: RowWork, v: Cell, field: string, max: number): Cell {
  if (typeof v === 'string' && v.length > max) {
    w.err(field, `At most ${max} characters.`);
    return undefined;
  }
  return v;
}

function urlCell(w: RowWork, v: Cell, field: string): Cell {
  if (typeof v !== 'string') return v;
  const parsed = httpsUrl.safeParse(v);
  if (!parsed.success) {
    w.err(field, parsed.error.issues[0]?.message ?? 'Invalid link.');
    return undefined;
  }
  if (!isOfficialHost(v)) w.result.warnings.push(`${field} is not on a .gov.in / .nic.in domain.`);
  return v;
}

function enumCell<T extends string>(w: RowWork, v: Cell, field: string, allowed: readonly T[]) {
  if (typeof v !== 'string') return v as T | null | undefined;
  if (!(allowed as readonly string[]).includes(v)) {
    w.err(field, `One of: ${allowed.join(', ')}.`);
    return undefined;
  }
  return v as T;
}

function boolCell(w: RowWork, v: Cell, field: string): boolean | null | undefined {
  if (typeof v !== 'string') return v;
  const lower = v.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  w.err(field, 'true or false.');
  return undefined;
}

function dateCell(w: RowWork, v: Cell, field: string): Cell {
  if (typeof v !== 'string') return v;
  if (!isoDate.safeParse(v).success) {
    w.err(field, 'A real date as YYYY-MM-DD.');
    return undefined;
  }
  return v;
}

/** An import is an edit by hand too: the synced columns it changed are locked. */
function lockedAfterImport(row: repo.CourtFullRow, changes: string[]): string[] {
  const columns = changes.map((c) => (c === 'parent' ? 'parent_court_id' : c));
  const synced: readonly string[] = Object.values(SYNCED_FIELDS);
  return [...new Set([...row.admin_locked_fields, ...columns.filter((c) => synced.includes(c))])];
}

const nameStateKey = (name: string, state: string) => `${name}\u0000${state}`;

interface CourtPlan {
  work: RowWork;
  name: string;
  state: string;
  match?: repo.CourtFullRow;
  /** Column values to write (blank cells left out). */
  set: Record<string, unknown>;
  /** Parent: undefined = unchanged, null = clear, otherwise the (name, state) key. */
  parentKey?: string | null;
}

/** POST /v1/admin/courts/import. Match by ecourts_code first, then by (name, state). */
export async function importCourts(
  csvText: string,
  apply: boolean,
  actor: AdminActor,
): Promise<ImportResult> {
  let records: CsvRecord[];
  try {
    records = parseCsv(csvText, {
      required: ['name', 'kind', 'state'],
      allowed: [...COURT_CSV_COLUMNS],
      maxRows: IMPORT_MAX_ROWS,
    }).records;
  } catch (err) {
    csvFailure(err);
  }

  const all = await repo.listAllCourtsFull(db);
  const byCode = new Map(all.filter((r) => r.ecourts_code).map((r) => [r.ecourts_code, r]));
  const byNameState = new Map(all.map((r) => [nameStateKey(r.name, r.state), r]));

  const plans: CourtPlan[] = [];
  const fileKeys = new Map<string, number>();
  const fileCodes = new Map<string, number>();

  for (const record of records) {
    const v = record.values;
    const name = v.name ?? '';
    const state = v.state ?? '';
    const work = newRow(record, `${name}, ${state}`);
    if (!name || name.toUpperCase() === 'NULL') work.err('name', 'Required.');
    if (!state || state.toUpperCase() === 'NULL') work.err('state', 'Required.');
    textCell(work, name, 'name', 200);
    textCell(work, state, 'state', 100);

    const set: Record<string, unknown> = { name, state };
    const kind = enumCell(work, cell(v, 'kind'), 'kind', COURT_KINDS);
    if (kind === null) work.err('kind', 'Required.');
    else if (kind !== undefined) set.kind = kind;
    for (const [col, max] of [
      ['district', 100],
      ['city', 100],
      ['address', 500],
      ['phone', 50],
      ['ecourts_code', 50],
    ] as const) {
      const value = textCell(work, cell(v, col), col, max);
      if (value !== undefined) set[col] = value;
    }
    const pin = cell(v, 'pincode');
    if (typeof pin === 'string' && !/^\d{6}$/.test(pin)) work.err('pincode', 'A 6-digit PIN code.');
    else if (pin !== undefined) set.pincode = pin;

    const lat = cell(v, 'lat');
    const lng = cell(v, 'lng');
    if (lat === null && lng === null) set.location = null;
    else if (typeof lat === 'string' || typeof lng === 'string') {
      const la = Number(lat);
      const ln = Number(lng);
      if (
        typeof lat !== 'string' ||
        typeof lng !== 'string' ||
        !Number.isFinite(la) ||
        !Number.isFinite(ln) ||
        Math.abs(la) > 90 ||
        Math.abs(ln) > 180
      ) {
        work.err('lat', 'lat and lng must both be numbers (or both blank / NULL).');
      } else {
        set.location = { lat: la, lng: ln };
      }
    } else if (lat !== lng) {
      work.err('lat', 'lat and lng must both be numbers (or both blank / NULL).');
    }

    for (const col of [
      'website_url',
      'ecourts_url',
      'cause_list_url',
      'display_board_url',
      'source_url',
    ] as const) {
      const value = urlCell(work, cell(v, col), col);
      if (value !== undefined) set[col] = value;
    }
    const rule = enumCell(work, cell(v, 'saturday_rule'), 'saturday_rule', SATURDAY_RULES);
    if (rule === null) set.saturday_rule = 'unknown';
    else if (rule !== undefined) set.saturday_rule = rule;
    const subRule = enumCell(
      work,
      cell(v, 'subordinate_saturday_rule'),
      'subordinate_saturday_rule',
      SATURDAY_RULES,
    );
    if (subRule === null) set.subordinate_saturday_rule = 'unknown';
    else if (subRule !== undefined) set.subordinate_saturday_rule = subRule;
    const active = boolCell(work, cell(v, 'is_active'), 'is_active');
    if (active === null) work.err('is_active', 'true or false.');
    else if (active !== undefined) set.is_active = active;
    const verified = dateCell(work, cell(v, 'links_verified_on'), 'links_verified_on');
    if (verified !== undefined) {
      set.links_verified_at = verified ? new Date(`${verified}T00:00:00Z`) : null;
    }

    const parentName = cell(v, 'parent_name');
    let parentKey: string | null | undefined;
    if (parentName === null) parentKey = null;
    else if (parentName !== undefined) {
      parentKey = nameStateKey(parentName, cell(v, 'parent_state') ?? state);
      if (parentKey === nameStateKey(name, state)) {
        work.err('parent_name', 'A court cannot be its own parent.');
      }
    }

    // Duplicates inside the file.
    const key = nameStateKey(name, state);
    if (fileKeys.has(key)) work.err('name', `Same name and state as row ${fileKeys.get(key)}.`);
    else fileKeys.set(key, record.row);
    const code = typeof set.ecourts_code === 'string' ? set.ecourts_code : undefined;
    if (code) {
      if (fileCodes.has(code)) work.err('ecourts_code', `Same code as row ${fileCodes.get(code)}.`);
      else fileCodes.set(code, record.row);
    }

    const match = (code && byCode.get(code)) || byNameState.get(key);
    if (match) {
      const clash = byNameState.get(key);
      if (clash && clash.id !== match.id) {
        work.err('name', 'Another court already has this name and state.');
      }
    } else if (set.kind === undefined) {
      work.err('kind', 'Required for a new court.');
    }
    plans.push({ work, name, state, match, set, parentKey });
  }

  // Parents: a row in this file or an existing court.
  const fileByKey = new Map(plans.map((p) => [nameStateKey(p.name, p.state), p]));
  for (const p of plans) {
    if (typeof p.parentKey === 'string') {
      const inFile = fileByKey.get(p.parentKey);
      const inDb = byNameState.get(p.parentKey);
      if (!inFile && !inDb)
        p.work.err('parent_name', 'Parent court not found (in the file or the directory).');
      if (p.match && inDb && !inFile && inDb.id === p.match.id) {
        p.work.err('parent_name', 'A court cannot be its own parent.');
      }
    }
  }

  // Changes against the existing row.
  for (const p of plans) {
    const r = p.work.result;
    if (!p.match) {
      r.action = 'create';
      r.changes = Object.keys(p.set);
      if (p.parentKey) r.changes.push('parent');
      continue;
    }
    const m = p.match;
    const current: Record<string, unknown> = {
      name: m.name,
      state: m.state,
      kind: m.kind,
      district: m.district,
      city: m.city,
      address: m.address,
      pincode: m.pincode,
      phone: m.phone,
      ecourts_code: m.ecourts_code,
      website_url: m.website_url,
      ecourts_url: m.ecourts_url,
      cause_list_url: m.cause_list_url,
      display_board_url: m.display_board_url,
      source_url: m.source_url,
      saturday_rule: m.saturday_rule,
      subordinate_saturday_rule: m.subordinate_saturday_rule,
      is_active: m.is_active,
      links_verified_at: iso(m.links_verified_at),
      location: m.lat !== null && m.lng !== null ? { lat: m.lat, lng: m.lng } : null,
    };
    for (const [col, value] of Object.entries(p.set)) {
      const next = value instanceof Date ? value.toISOString() : value;
      if (JSON.stringify(next) !== JSON.stringify(current[col])) r.changes.push(col);
    }
    if (p.parentKey !== undefined) {
      const parent = p.parentKey === null ? null : (byNameState.get(p.parentKey)?.id ?? 'new');
      if (parent !== m.parent_court_id) r.changes.push('parent');
    }
    r.action = r.changes.length ? 'update' : 'unchanged';
  }

  const rows = plans.map((p) => p.work.result);
  if (!apply) return finish(rows, false);
  const checked = finish(rows, false);
  if (checked.summary.errors > 0) {
    throw AppError.validation(
      rowErrorsToFields(rows),
      'Fix the rows with errors, then apply again.',
    );
  }

  try {
    await db.transaction().execute(async (trx) => {
      const ids = new Map<string, string>();
      const created: string[] = [];
      const updated: string[] = [];
      for (const p of plans) {
        const values = { ...p.set } as Record<string, unknown>;
        const loc = values.location as { lat: number; lng: number } | null | undefined;
        if (loc !== undefined) values.location = loc ? point(loc.lat, loc.lng) : null;
        if (p.match) {
          if (p.work.result.action === 'update') {
            await trx
              .updateTable('courts')
              .set({
                ...values,
                admin_locked_fields: lockedAfterImport(p.match, p.work.result.changes),
                updated_at: new Date(),
              })
              .where('id', '=', p.match.id)
              .execute();
            updated.push(p.match.id);
          }
          ids.set(nameStateKey(p.name, p.state), p.match.id);
        } else {
          const { id } = await trx
            .insertInto('courts')
            .values(values as { name: string; kind: string; state: string })
            .returning('id')
            .executeTakeFirstOrThrow();
          created.push(id);
          ids.set(nameStateKey(p.name, p.state), id);
        }
      }
      for (const p of plans) {
        if (p.parentKey === undefined) continue;
        const selfId = ids.get(nameStateKey(p.name, p.state)) as string;
        const parentId =
          p.parentKey === null ? null : (ids.get(p.parentKey) ?? byNameState.get(p.parentKey)?.id);
        await trx
          .updateTable('courts')
          .set({ parent_court_id: parentId ?? null })
          .where('id', '=', selfId)
          .execute();
      }
      // No loops: every touched court's chain must not come back to itself.
      for (const id of ids.values()) {
        const chain = await repo.findChain(trx, id);
        if (chain.slice(1).some((c) => c.id === id)) {
          throw AppError.validation([
            bodyField('body', 'The parent links in this file make a loop.'),
          ]);
        }
      }
      await audit(trx, actor, 'court.import', 'court', null, {
        rows: rows.length,
        created,
        updated,
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw courtExists();
    throw err;
  }
  return finish(rows, true);
}

interface HolidayPlan {
  work: RowWork;
  key: string;
  match?: repo.HolidayRow;
  values: {
    date: string;
    kind: string;
    state: string | null;
    court_id: string | null;
    applies_to: string;
  };
  set: Record<string, unknown>;
}

/** POST /v1/admin/court-holidays/import. Match by (court, state, date, applies_to, kind). */
export async function importHolidays(
  csvText: string,
  apply: boolean,
  actor: AdminActor,
): Promise<ImportResult> {
  let records: CsvRecord[];
  try {
    records = parseCsv(csvText, {
      required: ['date', 'name', 'scope'],
      allowed: [...HOLIDAY_CSV_COLUMNS],
      maxRows: IMPORT_MAX_ROWS,
    }).records;
  } catch (err) {
    csvFailure(err);
  }

  const courts = await db.selectFrom('courts').select(['id', 'name', 'state']).execute();
  const courtByKey = new Map(courts.map((c) => [nameStateKey(c.name, c.state), c.id]));
  const knownStates = new Set(courts.map((c) => c.state.toLowerCase()));

  const plans: HolidayPlan[] = [];
  const fileKeys = new Map<string, number>();
  for (const record of records) {
    const v = record.values;
    const work = newRow(record, `${v.date ?? ''} ${v.name ?? ''}`.trim());
    const date = dateCell(work, cell(v, 'date'), 'date');
    if (!date) work.err('date', 'Required (YYYY-MM-DD).');
    const name = textCell(work, cell(v, 'name'), 'name', 200);
    const endDate = dateCell(work, cell(v, 'end_date'), 'end_date');
    const kind = enumCell(work, cell(v, 'kind'), 'kind', HOLIDAY_KINDS) ?? 'holiday';
    const scope = enumCell(work, cell(v, 'scope'), 'scope', HOLIDAY_SCOPES);
    if (!scope) work.err('scope', 'Required: national, state or court.');
    const appliesTo =
      enumCell(work, cell(v, 'applies_to'), 'applies_to', HOLIDAY_APPLIES_TO) ?? 'all';
    const filingOpen = boolCell(work, cell(v, 'filing_open'), 'filing_open');
    const sourceUrl = urlCell(work, cell(v, 'source_url'), 'source_url');
    const state = cell(v, 'state') ?? null;
    if (state && !knownStates.has(state.toLowerCase())) {
      work.result.warnings.push(`No court in the directory has state "${state}".`);
    }

    let courtId: string | null = null;
    const courtName = cell(v, 'court_name');
    if (courtName) {
      const courtState = cell(v, 'court_state');
      if (!courtState) work.err('court_state', 'Required with court_name.');
      else {
        courtId = courtByKey.get(nameStateKey(courtName, courtState)) ?? null;
        if (!courtId)
          work.err('court_name', 'Court not found in the directory (import courts first).');
      }
    }
    for (const e of holidayRuleErrors({
      date: date ?? '',
      endDate: endDate ?? null,
      kind,
      scope: scope ?? '',
      state,
      courtId: courtId ?? (courtName ? 'pending' : null),
      appliesTo,
      filingOpen: filingOpen ?? null,
    })) {
      const map: Record<string, string> = {
        endDate: 'end_date',
        courtId: 'court_name',
        appliesTo: 'applies_to',
        filingOpen: 'filing_open',
      };
      work.err(map[e.field] ?? e.field, e.message);
    }

    const values = {
      date: date ?? '',
      kind,
      state,
      court_id: courtId,
      applies_to: appliesTo,
    };
    const key = [courtId ?? '', state ?? '', values.date, appliesTo, kind].join('|');
    if (fileKeys.has(key))
      work.err('date', `Same scope, kind and date as row ${fileKeys.get(key)}.`);
    else fileKeys.set(key, record.row);

    const set: Record<string, unknown> = {};
    if (name !== undefined) set.name = name;
    if (endDate !== undefined) set.end_date = endDate;
    if (filingOpen !== undefined) set.filing_open = filingOpen;
    if (sourceUrl !== undefined) set.source_url = sourceUrl;
    plans.push({ work, key, values, set });
  }

  const dates = plans
    .map((p) => p.values.date)
    .filter(Boolean)
    .sort();
  const existing =
    dates.length > 0
      ? await db
          .selectFrom('court_holidays')
          .select([
            'id',
            'date',
            'end_date',
            'name',
            'kind',
            'state',
            'court_id',
            'applies_to',
            'filing_open',
            'source_url',
          ])
          .where('date', '>=', dates[0] as string)
          .where('date', '<=', dates[dates.length - 1] as string)
          .execute()
      : [];
  const existingByKey = new Map(
    existing.map((h) => [
      [h.court_id ?? '', h.state ?? '', String(h.date), h.applies_to, h.kind].join('|'),
      h,
    ]),
  );

  for (const p of plans) {
    const r = p.work.result;
    p.match = existingByKey.get(p.key);
    if (!p.match) {
      if (p.set.name === undefined || p.set.name === null)
        r.errors.push({ field: 'name', message: 'Required.' });
      r.action = 'create';
      r.changes = ['date', 'kind', 'scope', ...Object.keys(p.set)];
      continue;
    }
    if (p.set.name === null) r.errors.push({ field: 'name', message: 'A name cannot be cleared.' });
    const current: Record<string, unknown> = {
      name: p.match.name,
      end_date: p.match.end_date ? String(p.match.end_date) : null,
      filing_open: p.match.filing_open,
      source_url: p.match.source_url,
    };
    for (const [col, value] of Object.entries(p.set)) {
      if (value !== current[col]) r.changes.push(col);
    }
    r.action = r.changes.length ? 'update' : 'unchanged';
  }

  const rows = plans.map((p) => p.work.result);
  if (!apply) return finish(rows, false);
  if (finish(rows, false).summary.errors > 0) {
    throw AppError.validation(
      rowErrorsToFields(rows),
      'Fix the rows with errors, then apply again.',
    );
  }

  try {
    await db.transaction().execute(async (trx) => {
      const created: string[] = [];
      const updated: string[] = [];
      for (const p of plans) {
        if (p.match) {
          if (p.work.result.action !== 'update') continue;
          await trx
            .updateTable('court_holidays')
            .set({ ...p.set, updated_at: new Date() })
            .where('id', '=', p.match.id)
            .execute();
          updated.push(p.match.id);
        } else {
          const { id } = await trx
            .insertInto('court_holidays')
            .values({ ...p.values, ...p.set } as typeof p.values & { name: string })
            .returning('id')
            .executeTakeFirstOrThrow();
          created.push(id);
        }
      }
      await audit(trx, actor, 'court_holiday.import', 'court_holiday', null, {
        rows: rows.length,
        created,
        updated,
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw holidayExists();
    throw err;
  }
  return finish(rows, true);
}
