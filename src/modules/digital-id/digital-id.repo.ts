import type { Executor } from '../auth/auth.repo.js';

const COLUMNS = [
  'id',
  'advocate_id',
  'id_number',
  'qr_token',
  'issued_at',
  'revoked_at',
  'photo_file_id',
] as const;

/** The advocate's latest Digital ID (active or revoked). */
export async function findLatest(
  db: Executor,
  advocateId: string,
  options: { forUpdate?: boolean } = {},
) {
  let q = db
    .selectFrom('digital_ids')
    .select(COLUMNS)
    .where('advocate_id', '=', advocateId)
    .orderBy('issued_at', 'desc')
    .limit(1);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export async function idNumberExists(db: Executor, idNumber: string): Promise<boolean> {
  const row = await db
    .selectFrom('digital_ids')
    .select('id')
    .where('id_number', '=', idNumber)
    .executeTakeFirst();
  return Boolean(row);
}

export async function insertDigitalId(
  db: Executor,
  row: { advocateId: string; idNumber: string; qrToken: string; photoFileId: string | null },
) {
  return db
    .insertInto('digital_ids')
    .values({
      advocate_id: row.advocateId,
      id_number: row.idNumber,
      qr_token: row.qrToken,
      photo_file_id: row.photoFileId,
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
}

export async function updateDigitalId(
  db: Executor,
  id: string,
  patch: { revoked_at?: Date | null; photo_file_id?: string | null },
) {
  return db
    .updateTable('digital_ids')
    .set({ ...patch, updated_at: new Date() })
    .where('id', '=', id)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
}

/** Everything the public verify page needs, by QR token. */
export async function findPublicByQrToken(db: Executor, qrToken: string) {
  return (
    db
      .selectFrom('digital_ids as d')
      .innerJoin('advocate_profiles as p', 'p.user_id', 'd.advocate_id')
      .innerJoin('users as u', 'u.id', 'd.advocate_id')
      .select([
        'd.id_number',
        'd.issued_at',
        'd.revoked_at',
        'd.photo_file_id',
        'p.status',
        'p.roll_name',
        'p.enrolment_no',
        'p.state_bar_council',
        'p.verified_at',
        'u.full_name',
      ])
      .where('d.qr_token', '=', qrToken)
      // No sign-in here, so the viewer counts as real: test accounts are never shown.
      .where('u.is_test_account', '=', false)
      .executeTakeFirst()
  );
}
