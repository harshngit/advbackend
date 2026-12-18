import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import type { ConsultationStatus } from './consultations.schemas.js';

/** Module 15a data access (plans/15-consultations.md). */

export async function insertRequest(
  db: Executor,
  values: {
    client_id: string;
    advocate_id: string;
    matter_type: string;
    description: string;
    preferred_mode: string;
    preferred_at: Date | null;
    distance_km: number | null;
    expires_at: Date;
  },
): Promise<string> {
  const row = await db
    .insertInto('consultation_requests')
    .values(values)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

const viewQuery = (db: Executor) =>
  db
    .selectFrom('consultation_requests as cr')
    .innerJoin('users as cu', 'cu.id', 'cr.client_id')
    .innerJoin('users as au', 'au.id', 'cr.advocate_id')
    .leftJoin('advocate_profiles as ap', 'ap.user_id', 'cr.advocate_id')
    .leftJoin('leads as l', (j) =>
      j.onRef('l.consultation_request_id', '=', 'cr.id').on('l.deleted_at', 'is', null),
    )
    .selectAll('cr')
    .select([
      'cu.full_name as client_name',
      'cu.avatar_file_id as client_avatar_file_id',
      'au.full_name as advocate_full_name',
      'ap.roll_name as advocate_roll_name',
      'au.avatar_file_id as advocate_avatar_file_id',
      'ap.chamber_area',
      'ap.chamber_city',
      'l.id as lead_id',
    ]);

export type ConsultationRow = NonNullable<
  Awaited<ReturnType<ReturnType<typeof viewQuery>['executeTakeFirst']>>
>;

/** One request as seen by one side (client or advocate), else undefined. */
export async function findView(
  db: Executor,
  id: string,
  side: { role: 'client' | 'advocate'; userId: string },
): Promise<ConsultationRow | undefined> {
  return viewQuery(db)
    .where('cr.id', '=', id)
    .where(side.role === 'client' ? 'cr.client_id' : 'cr.advocate_id', '=', side.userId)
    .executeTakeFirst();
}

export async function listViews(
  db: Executor,
  f: {
    role: 'client' | 'advocate';
    userId: string;
    statuses: readonly ConsultationStatus[] | null;
    after?: { createdAt: string; id: string };
    limit: number;
  },
): Promise<ConsultationRow[]> {
  return viewQuery(db)
    .where(f.role === 'client' ? 'cr.client_id' : 'cr.advocate_id', '=', f.userId)
    .$if(f.statuses !== null, (q) => q.where('cr.status', 'in', [...f.statuses!]))
    .$if(f.after !== undefined, (q) =>
      q.where(
        sql<boolean>`(cr.created_at, cr.id) < (${f.after!.createdAt}::timestamptz, ${f.after!.id}::uuid)`,
      ),
    )
    .orderBy('cr.created_at', 'desc')
    .orderBy('cr.id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

/** The raw row, locked (state changes). */
export async function lockRequest(db: Executor, id: string) {
  return db
    .selectFrom('consultation_requests')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}
export type RequestRow = NonNullable<Awaited<ReturnType<typeof lockRequest>>>;

export async function updateRequest(
  db: Executor,
  id: string,
  set: Partial<{
    status: ConsultationStatus;
    starts_at: Date | null;
    duration_min: number | null;
    booked_mode: string | null;
    place: string | null;
    expires_at: Date | null;
    responded_at: Date;
    decline_reason: string | null;
    ended_at: Date;
    ended_by: 'client' | 'advocate' | 'system';
    end_reason: string | null;
    reschedule_starts_at: Date | null;
    reschedule_duration_min: number | null;
    reschedule_mode: string | null;
    reschedule_place: string | null;
    reschedule_by: 'client' | 'advocate' | null;
    reschedule_at: Date | null;
  }>,
): Promise<void> {
  await db.updateTable('consultation_requests').set(set).where('id', '=', id).execute();
}

/** Serialises creates per client (limits are checked inside the lock). */
export async function lockClient(db: Executor, clientId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`consultations:${clientId}`}, 0))`.execute(
    db,
  );
}

export async function findOpenPair(db: Executor, clientId: string, advocateId: string) {
  return db
    .selectFrom('consultation_requests')
    .select(['id', 'status'])
    .where('client_id', '=', clientId)
    .where('advocate_id', '=', advocateId)
    .where('status', 'in', ['pending', 'proposed'])
    .executeTakeFirst();
}

/** The latest decline of this client by this advocate since `since`. */
export async function findDeclineSince(
  db: Executor,
  clientId: string,
  advocateId: string,
  since: Date,
) {
  return db
    .selectFrom('consultation_requests')
    .select(['responded_at'])
    .where('client_id', '=', clientId)
    .where('advocate_id', '=', advocateId)
    .where('status', '=', 'declined')
    .where('responded_at', '>', since)
    .orderBy('responded_at', 'desc')
    .executeTakeFirst();
}

export async function countOpen(db: Executor, clientId: string): Promise<number> {
  const row = await db
    .selectFrom('consultation_requests')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('client_id', '=', clientId)
    .where('status', 'in', ['pending', 'proposed'])
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * Requests made since `since`, oldest first (the first one tells when a slot frees up). Those an
 * accepted open request created (Module 15d) are not the client's own and don't count.
 */
export async function createdSince(db: Executor, clientId: string, since: Date) {
  return db
    .selectFrom('consultation_requests')
    .select(['created_at'])
    .where('client_id', '=', clientId)
    .where('created_at', '>', since)
    .where('open_request_id', 'is', null)
    .orderBy('created_at', 'asc')
    .execute();
}

/** Open requests past their expiry (the job and the lazy check). */
export async function findDueIds(db: Executor, limit: number, id?: string): Promise<string[]> {
  const rows = await db
    .selectFrom('consultation_requests')
    .select('id')
    .where('status', 'in', ['pending', 'proposed'])
    .where('expires_at', '<=', sql<Date>`now()`)
    .$if(id !== undefined, (q) => q.where('id', '=', id!))
    .orderBy('expires_at')
    .limit(limit)
    .execute();
  return rows.map((r) => r.id);
}

const endedBefore = (months: number) => sql<Date>`now() - make_interval(months => ${months})`;

export async function countEndedToPurge(db: Executor, months: number): Promise<number> {
  const row = await db
    .selectFrom('consultation_requests')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('ended_at', 'is not', null)
    .where('ended_at', '<=', endedBefore(months))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export async function purgeEnded(db: Executor, months: number): Promise<number> {
  const res = await db
    .deleteFrom('consultation_requests')
    .where('ended_at', 'is not', null)
    .where('ended_at', '<=', endedBefore(months))
    .executeTakeFirst();
  return Number(res.numDeletedRows);
}
