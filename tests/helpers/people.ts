import type { Express } from 'express';
import { sql } from 'kysely';
import request from 'supertest';
import { db } from '../../src/db/kysely.js';
import { redis } from '../../src/lib/redis.js';
import { bearer, setAdvocateStatus, signUpWithGoogle, testDevice } from './auth.js';

/** Test people with names, phones, push tokens and (for advocates) a live location. */
let seq = 0;
const nextPhone = () => `+9197${String(++seq).padStart(8, '0')}`;

export type Person = { id: string; token: string; refresh: string; phone: string; name: string };

/** A grid point in Pune; ~1.11 km per 0.01° of latitude. */
export const PUNE = { lat: 18.52, lng: 73.86 };
export const northKm = (km: number) => ({
  lat: +(PUNE.lat + km / 111.2).toFixed(6),
  lng: PUNE.lng,
});

export async function person(
  app: Express,
  role: 'client' | 'advocate',
  name = role === 'client' ? 'Client Person' : 'Adv Person',
): Promise<Person> {
  // many sign-ups per test: keep the per-IP auth limiter out of the way
  const keys = await redis.keys('rl:auth-ip*');
  if (keys.length) await redis.del(...keys);
  const r = await signUpWithGoogle(app, {
    role,
    device: testDevice({ pushToken: `push-${role}-${seq + 1}-${Date.now()}` }),
  });
  const phone = nextPhone();
  await db
    .updateTable('users')
    .set({ full_name: name, phone_e164: phone })
    .where('id', '=', r.user.id)
    .execute();
  return { id: r.user.id, token: r.accessToken, refresh: r.refreshToken, phone, name };
}

export async function setLive(id: string, at: { lat: number; lng: number }, minutesAgo = 0) {
  await db.transaction().execute(async (trx) => {
    await sql`set local session_replication_role = replica`.execute(trx);
    await sql`
      INSERT INTO advocate_locations (advocate_id, location, accuracy_m, updated_at)
      VALUES (${id}, ST_SetSRID(ST_MakePoint(${at.lng}::float8, ${at.lat}::float8), 4326)::geography,
              15, now() - make_interval(mins => ${minutesAgo}))
      ON CONFLICT (advocate_id) DO UPDATE
        SET location = EXCLUDED.location, accuracy_m = EXCLUDED.accuracy_m,
            updated_at = EXCLUDED.updated_at`.execute(trx);
  });
}

/** A verified advocate (available unless told otherwise) with a fresh live location. */
export async function responder(
  app: Express,
  at: { lat: number; lng: number } | null,
  opts: { name?: string; status?: string; available?: boolean; radiusKm?: number } = {},
): Promise<Person> {
  const p = await person(app, 'advocate', opts.name ?? 'Adv Responder');
  await db
    .updateTable('advocate_profiles')
    .set({
      roll_name: p.name,
      enrolment_year: 2015,
      practice_areas: ['criminal'],
      available: opts.available ?? true,
      sos_responder: opts.available ?? true,
      ...(opts.radiusKm !== undefined && { sos_radius_km: opts.radiusKm }),
    })
    .where('user_id', '=', p.id)
    .execute();
  await setAdvocateStatus(p.id, opts.status ?? 'verified');
  if (at) await setLive(p.id, at);
  return p;
}

export const call = (app: Express, token: string) => ({
  get: (path: string) => request(app).get(path).set(bearer(token)),
  post: (path: string, body?: object) =>
    request(app)
      .post(path)
      .set(bearer(token))
      .send(body ?? {}),
  put: (path: string, body: object) => request(app).put(path).set(bearer(token)).send(body),
  patch: (path: string, body: object) => request(app).patch(path).set(bearer(token)).send(body),
  del: (path: string) => request(app).delete(path).set(bearer(token)),
});
