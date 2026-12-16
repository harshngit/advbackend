import { db } from '../db/kysely.js';

/**
 * Rooms a socket may join on request (plans/10-realtime.md §3). `user:<id>` / `session:<id>` /
 * `admin:<id>` are joined automatically at connect and can't be requested. A refused or unknown
 * room answers NOT_FOUND (same rule as REST 404: never reveal that it exists). Checked on every
 * join; leaving is always allowed.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Authorizer = (userId: string, id: string) => Promise<boolean>;

const ENDED_SOS = ['resolved', 'cancelled', 'false_alert'];

export const ROOM_AUTHORIZERS: Record<'sos' | 'chat', Authorizer> = {
  /** Requester, a responder who accepted, or a CONFIRMED trusted contact; incident not ended. */
  sos: async (userId, incidentId) => {
    const incident = await db
      .selectFrom('sos_incidents')
      .select(['raised_by', 'status'])
      .where('id', '=', incidentId)
      .executeTakeFirst();
    if (!incident || ENDED_SOS.includes(incident.status)) return false;
    if (incident.raised_by === userId) return true;
    const responder = await db
      .selectFrom('sos_responders')
      .select('incident_id')
      .where('incident_id', '=', incidentId)
      .where('advocate_id', '=', userId)
      .where('status', 'in', ['accepted', 'on_the_way', 'reached'])
      .executeTakeFirst();
    if (responder) return true;
    const contact = await db
      .selectFrom('trusted_contacts')
      .select('id')
      .where('user_id', '=', incident.raised_by)
      .where('linked_user_id', '=', userId)
      .where('link_status', '=', 'confirmed') // option A: invite → accept → confirm
      .executeTakeFirst();
    return contact !== undefined;
  },
  /** A current member of the thread. */
  chat: async (userId, threadId) => {
    const member = await db
      .selectFrom('chat_members')
      .select('thread_id')
      .where('thread_id', '=', threadId)
      .where('user_id', '=', userId)
      .where('left_at', 'is', null)
      .executeTakeFirst();
    return member !== undefined;
  },
};

export async function canJoin(kind: 'sos' | 'chat', userId: string, id: unknown): Promise<boolean> {
  if (typeof id !== 'string' || !UUID.test(id)) return false;
  try {
    return await ROOM_AUTHORIZERS[kind](userId, id);
  } catch {
    return false;
  }
}
