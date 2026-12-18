import { db } from '../../db/kysely.js';
import { avatarUrlFor } from '../files/files.service.js';
import type { Author } from './feed.schemas.js';

/** Author / person cards for the feed and the network (never phone, email, chamber or location). */
export async function personCards(ids: string[]): Promise<Map<string, Author>> {
  const wanted = [...new Set(ids)];
  const out = new Map<string, Author>();
  if (wanted.length === 0) return out;
  const rows = await db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .leftJoin('courts as pc', 'pc.id', 'p.primary_court_id')
    .select(['u.id', 'u.full_name', 'u.avatar_file_id', 'p.roll_name', 'p.enrolment_year'])
    .select(['p.status as adv_status', 'pc.id as court_id', 'pc.name as court_name'])
    .where('u.id', 'in', wanted)
    .execute();
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      name: r.full_name ?? r.roll_name,
      photoUrl: await avatarUrlFor(r.avatar_file_id),
      verified: r.adv_status === 'verified',
      enrolmentYear: r.enrolment_year,
      primaryCourt: r.court_id ? { id: r.court_id, name: r.court_name! } : null,
    });
  }
  return out;
}

export const unknownPerson = (id: string): Author => ({
  id,
  name: null,
  photoUrl: null,
  verified: false,
  enrolmentYear: null,
  primaryCourt: null,
});
