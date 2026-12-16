import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay } from '../../lib/blocks.js';
import { decrypt, encrypt, hmacHex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { CONTACTS_MAX, type ContactBody, type PatchContactBody } from './sos.schemas.js';

/**
 * Trusted contacts (plans/11-sos.md §3.1) with the app link = OPTION A. Phones are not verified, so
 * a number match alone never links anyone:
 *   1. requester: POST /contacts/:id/invite → the account with that number gets an invite;
 *   2. contact:   POST /sos/contact-invites/:id/accept (or decline);
 *   3. requester: POST /contacts/:id/confirm-link { confirm } after seeing the account's name + photo.
 * Only `confirmed` contacts get SOS pushes and the live location. The rest are stored ("SMS later").
 */

const phoneHash = (e164: string) => hmacHex('trusted-contact-phone', e164);

type ContactRow = {
  id: string;
  name: string;
  relation: string | null;
  phone_e164: string;
  contact_group: string | null;
  sort: number;
  link_status: string;
  invited_user_id: string | null;
  linked_user_id: string | null;
  created_at: Date;
};

const columns = [
  'id',
  'name',
  'relation',
  'phone_e164',
  'contact_group',
  'sort',
  'link_status',
  'invited_user_id',
  'linked_user_id',
  'created_at',
] as const;

async function candidate(userId: string | null) {
  if (!userId) return null;
  const u = await db
    .selectFrom('users')
    .select(['id', 'full_name', 'avatar_file_id'])
    .where('id', '=', userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return u ? { id: u.id, name: u.full_name, photoUrl: await avatarUrlFor(u.avatar_file_id) } : null;
}

async function toView(c: ContactRow) {
  let phone: string | null = null;
  try {
    phone = decrypt(c.phone_e164);
  } catch {
    phone = null;
  }
  const showAccount = c.link_status === 'accepted' || c.link_status === 'confirmed';
  return {
    id: c.id,
    name: c.name,
    relation: c.relation,
    phone,
    group: c.contact_group,
    sort: c.sort,
    appUser: c.link_status === 'confirmed' && c.linked_user_id !== null,
    link: {
      status: c.link_status,
      // The matched account is shown only after the contact accepted the invite.
      account: showAccount ? await candidate(c.linked_user_id ?? c.invited_user_id) : null,
    },
    sms: 'later' as const,
    createdAt: c.created_at.toISOString(),
  };
}

async function own(userId: string, id: string): Promise<ContactRow> {
  const c = await db
    .selectFrom('trusted_contacts')
    .select(columns)
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!c) throw AppError.notFound('Contact not found.');
  return c;
}

export async function list(userId: string) {
  const rows = await db
    .selectFrom('trusted_contacts')
    .select(columns)
    .where('user_id', '=', userId)
    .orderBy('sort')
    .orderBy('created_at')
    .execute();
  return { items: await Promise.all(rows.map(toView)), nextCursor: null };
}

const duplicate = () =>
  AppError.conflict('CONTACT_EXISTS', 'This number is already one of your trusted contacts.');

export async function create(userId: string, body: ContactBody) {
  const n = await db
    .selectFrom('trusted_contacts')
    .select(sql<string>`count(*)`.as('n'))
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();
  if (Number(n.n) >= CONTACTS_MAX) {
    throw AppError.businessRule('CONTACTS_LIMIT', `You can add up to ${CONTACTS_MAX} contacts.`);
  }
  const me = await db
    .selectFrom('users')
    .select('phone_e164')
    .where('id', '=', userId)
    .executeTakeFirst();
  if (me?.phone_e164 === body.phone) {
    throw AppError.validation([
      { location: 'body', path: 'phone', message: "That's your own number.", code: 'custom' },
    ]);
  }
  const row = await db
    .insertInto('trusted_contacts')
    .values({
      user_id: userId,
      name: body.name,
      relation: body.relation ?? null,
      phone_e164: encrypt(body.phone),
      phone_hash: phoneHash(body.phone),
      contact_group: body.group ?? null,
      sort: Number(n.n),
    })
    .onConflict((oc) => oc.columns(['user_id', 'phone_hash']).doNothing())
    .returning(columns)
    .executeTakeFirst();
  if (!row) throw duplicate();
  return toView(row);
}

export async function patch(userId: string, id: string, body: PatchContactBody) {
  const current = await own(userId, id);
  const phoneChanged =
    body.phone !== undefined &&
    phoneHash(body.phone) !== phoneHash(decryptSafe(current.phone_e164));
  try {
    await db
      .updateTable('trusted_contacts')
      .set({
        ...(body.name !== undefined && { name: body.name }),
        ...(body.relation !== undefined && { relation: body.relation ?? null }),
        ...(body.group !== undefined && { contact_group: body.group ?? null }),
        ...(phoneChanged && {
          phone_e164: encrypt(body.phone!),
          phone_hash: phoneHash(body.phone!),
          // A new number is a new person: the app link starts over.
          link_status: 'none',
          invited_user_id: null,
          linked_user_id: null,
          link_invited_at: null,
          link_accepted_at: null,
          link_confirmed_at: null,
        }),
      })
      .where('id', '=', id)
      .execute();
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw duplicate();
    throw err;
  }
  return toView(await own(userId, id));
}

function decryptSafe(v: string): string {
  try {
    return decrypt(v);
  } catch {
    return '';
  }
}

export async function remove(userId: string, id: string) {
  await own(userId, id);
  await db.deleteFrom('trusted_contacts').where('id', '=', id).execute();
}

export async function reorder(userId: string, ids: string[]) {
  const rows = await db
    .selectFrom('trusted_contacts')
    .select('id')
    .where('user_id', '=', userId)
    .execute();
  const mine = new Set(rows.map((r) => r.id));
  if (ids.length !== mine.size || !ids.every((id) => mine.has(id))) {
    throw AppError.validation([
      { location: 'body', path: 'ids', message: 'Send every contact id once.', code: 'custom' },
    ]);
  }
  await db.transaction().execute(async (trx) => {
    for (const [i, id] of ids.entries()) {
      await trx.updateTable('trusted_contacts').set({ sort: i }).where('id', '=', id).execute();
    }
  });
  return list(userId);
}

/** Step 1: invite the account that has this number (if any). */
export async function invite(userId: string, id: string) {
  const c = await own(userId, id);
  if (c.link_status === 'confirmed') {
    throw AppError.conflict('CONTACT_LINK_CONFLICT', 'This contact is already linked.');
  }
  const phone = decryptSafe(c.phone_e164);
  const account = await db
    .selectFrom('users')
    .select('id')
    .where('phone_e164', '=', phone)
    .where('status', '=', 'active')
    .where('deleted_at', 'is', null)
    .where('id', '!=', userId)
    .executeTakeFirst();
  if (!account || (await isBlockedEitherWay(db, userId, account.id))) {
    throw AppError.businessRule(
      'CONTACT_NOT_ON_APP',
      'This contact is not on Advo360 yet. They will get SMS alerts once SMS is available.',
    );
  }
  await db
    .updateTable('trusted_contacts')
    .set({
      link_status: 'invited',
      invited_user_id: account.id,
      linked_user_id: null,
      link_invited_at: new Date(),
      link_accepted_at: null,
      link_confirmed_at: null,
    })
    .where('id', '=', id)
    .execute();
  const me = await db
    .selectFrom('users')
    .select('full_name')
    .where('id', '=', userId)
    .executeTakeFirst();
  void notify('sos.contact_invite', {
    recipients: [account.id],
    data: { contactId: id },
    context: { requesterName: me?.full_name ?? null },
    dedupeKey: `sos.contact_invite:${id}:${Date.now()}`,
  });
  return toView(await own(userId, id));
}

/** Step 3: the requester confirms (or rejects) the account that accepted. */
export async function confirmLink(userId: string, id: string, confirm: boolean) {
  const c = await own(userId, id);
  if (c.link_status !== 'accepted' || !c.invited_user_id) {
    throw AppError.conflict(
      'CONTACT_LINK_CONFLICT',
      'The contact has to accept your invite first.',
    );
  }
  await db
    .updateTable('trusted_contacts')
    .set(
      confirm
        ? {
            link_status: 'confirmed',
            linked_user_id: c.invited_user_id,
            link_confirmed_at: new Date(),
          }
        : { link_status: 'none', invited_user_id: null, link_accepted_at: null },
    )
    .where('id', '=', id)
    .execute();
  return toView(await own(userId, id));
}

// ---------------------------------------------------------------------------
// The invited person's side
// ---------------------------------------------------------------------------

/** GET /v1/sos/contact-invites: who added me (pending, accepted or linked). */
export async function myInvites(userId: string) {
  const rows = await db
    .selectFrom('trusted_contacts as c')
    .innerJoin('users as u', 'u.id', 'c.user_id')
    .select([
      'c.id',
      'c.link_status',
      'c.link_invited_at',
      'u.id as from_id',
      'u.full_name',
      'u.avatar_file_id',
    ])
    .where('c.invited_user_id', '=', userId)
    .where('c.link_status', 'in', ['invited', 'accepted', 'confirmed'])
    .where('u.deleted_at', 'is', null)
    .orderBy('c.link_invited_at', 'desc')
    .execute();
  return {
    items: await Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        status: r.link_status,
        from: { id: r.from_id, name: r.full_name, photoUrl: await avatarUrlFor(r.avatar_file_id) },
        invitedAt: r.link_invited_at?.toISOString() ?? null,
      })),
    ),
    nextCursor: null,
  };
}

async function inviteFor(userId: string, id: string) {
  const c = await db
    .selectFrom('trusted_contacts')
    .select(['id', 'link_status'])
    .where('id', '=', id)
    .where('invited_user_id', '=', userId)
    .executeTakeFirst();
  if (!c || c.link_status === 'none' || c.link_status === 'declined') {
    throw AppError.notFound('Invite not found.');
  }
  return c;
}

/** Step 2: accept. */
export async function acceptInvite(userId: string, id: string) {
  const c = await inviteFor(userId, id);
  if (c.link_status === 'invited') {
    await db
      .updateTable('trusted_contacts')
      .set({ link_status: 'accepted', link_accepted_at: new Date() })
      .where('id', '=', id)
      .execute();
  }
  return (await myInvites(userId)).items.find((i) => i.id === id)!;
}

/** Decline an invite, or leave a confirmed link (no more SOS alerts from that person). */
export async function declineInvite(userId: string, id: string) {
  await inviteFor(userId, id);
  await db
    .updateTable('trusted_contacts')
    .set({ link_status: 'declined', linked_user_id: null, invited_user_id: null })
    .where('id', '=', id)
    .execute();
}
