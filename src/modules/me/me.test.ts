import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bearer,
  signInWithGoogle,
  signUpWithGoogle,
  testDevice,
} from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { refreshAuthState } from '../auth/auth.cache.js';

const app = createApp();
const FIVE_GB = 5_368_709_120;
const FIFTY_GB = 53_687_091_200;

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const getMe = (token: string) => request(app).get('/v1/me').set(bearer(token));
const patchMe = (token: string, body: unknown) =>
  request(app)
    .patch('/v1/me')
    .set(bearer(token))
    .send(body as object);

/** A password client account (signup route), for a role other than the Google helper's advocate. */
async function signUpClient(n = 1) {
  const res = await request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: `Client ${n}`,
      email: `client${n}@example.com`,
      phone: `98220411${String(n).padStart(2, '0')}`,
      password: 'correct horse battery',
      role: 'client',
      device: testDevice(),
    });
  if (res.status !== 201) throw new Error(`signup ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as { accessToken: string; user: { id: string } };
}

describe('auth', () => {
  it('401 without a token, for GET and PATCH', async () => {
    expect((await request(app).get('/v1/me')).status).toBe(401);
    const patch = await request(app).patch('/v1/me').send({ city: 'Pune' });
    expect(patch.status).toBe(401);
    expect(patch.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('403 ACCOUNT_SUSPENDED for a suspended account', async () => {
    const { accessToken, user } = await signUpWithGoogle(app);
    await db.updateTable('users').set({ status: 'suspended' }).where('id', '=', user.id).execute();
    await refreshAuthState(user.id);

    const res = await getMe(accessToken);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });
});

describe('GET /v1/me', () => {
  it('client: same user object as sign-in, zero counts, default storage', async () => {
    const signedUp = await signUpClient();
    const res = await getMe(signedUp.accessToken);

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual(signedUp.user);
    expect(res.body.user).toMatchObject({ avatarUrl: null, languages: [], city: null });
    expect(res.body.counts).toEqual({
      unreadChat: 0,
      notifications: 0,
      newLeads: 0,
      clientRequests: 0,
    });
    expect(res.body.storage).toEqual({ bytesUsed: 0, quotaBytes: FIVE_GB });
  });

  it('reads fresh state: an advocate approved while signed in sees "verified" with the same token', async () => {
    const { accessToken, user } = await signUpWithGoogle(app, { role: 'advocate' });
    expect((await getMe(accessToken)).body.user.advocateStatus).toBe('not_started');

    await db
      .updateTable('advocate_profiles')
      .set({ status: 'verified' })
      .where('user_id', '=', user.id)
      .execute();

    expect((await getMe(accessToken)).body.user.advocateStatus).toBe('verified');
  });

  it('counts unread notifications only', async () => {
    const { accessToken, user } = await signUpClient();
    const other = await signUpClient(2);
    await db
      .insertInto('notifications')
      .values([
        { user_id: user.id, type: 'test', title: 'unread 1' },
        { user_id: user.id, type: 'test', title: 'unread 2' },
        { user_id: user.id, type: 'test', title: 'read', read_at: new Date() },
        { user_id: other.user.id, type: 'test', title: 'someone else' },
      ])
      .execute();

    expect((await getMe(accessToken)).body.counts.notifications).toBe(2);
  });

  it('unread counts: a newer message in the same millisecond as the read marker still counts', async () => {
    const me = await signUpClient();
    const other = await signUpClient(2);
    const row = await db
      .insertInto('chat_threads')
      .values({ kind: 'group', title: 'tie', created_by: me.user.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('chat_members')
      .values([
        { thread_id: row.id, user_id: me.user.id },
        { thread_id: row.id, user_id: other.user.id },
      ])
      .execute();
    // Same millisecond in both UUIDv7 ids; the NEWER message gets the SMALLER id (as can happen).
    const ms = Date.now() - 10_000;
    const h = ms.toString(16).padStart(12, '0');
    const id = (rand: string) =>
      `${h.slice(0, 8)}-${h.slice(8)}-7${rand.slice(0, 3)}-8${rand.slice(3, 6)}-${rand.slice(6, 18)}`;
    const older = id('fff'.repeat(6));
    const newer = id('000'.repeat(6));
    expect(newer < older).toBe(true);
    const at = (us: number) => new Date(ms + us / 1000);
    await db
      .insertInto('messages')
      .values([
        {
          id: older,
          thread_id: row.id,
          sender_id: other.user.id,
          kind: 'text',
          body: 'a',
          created_at: at(200),
        },
        {
          id: newer,
          thread_id: row.id,
          sender_id: other.user.id,
          kind: 'text',
          body: 'b',
          created_at: at(700),
        },
      ])
      .execute();
    await db
      .updateTable('chat_members')
      .set({ last_read_message_id: older })
      .where('thread_id', '=', row.id)
      .where('user_id', '=', me.user.id)
      .execute();
    expect((await getMe(me.accessToken)).body.counts.unreadChat).toBe(1);
    const list = await request(app)
      .get('/v1/chats')
      .set('Authorization', `Bearer ${me.accessToken}`);
    expect(list.status).toBe(200);
    expect(list.body.items.find((x: { id: string }) => x.id === row.id)?.unreadCount).toBe(1);

    // Read up to the newer one → nothing unread.
    await db
      .updateTable('chat_members')
      .set({ last_read_message_id: newer })
      .where('thread_id', '=', row.id)
      .where('user_id', '=', me.user.id)
      .execute();
    expect((await getMe(me.accessToken)).body.counts.unreadChat).toBe(0);
    // The marker message purged → falls back to the id order (no error).
    await db.deleteFrom('messages').where('id', '=', newer).execute();
    expect((await getMe(me.accessToken)).status).toBe(200);
  });

  it('unreadChat counts threads with newer messages from others, not own messages or read ones', async () => {
    const me = await signUpClient();
    const other = await signUpClient(2);
    const thread = async () => {
      const row = await db
        .insertInto('chat_threads')
        .values({ kind: 'group', title: 't', created_by: me.user.id })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('chat_members')
        .values([
          { thread_id: row.id, user_id: me.user.id },
          { thread_id: row.id, user_id: other.user.id },
        ])
        .execute();
      return row.id;
    };
    // Messages 1 s apart with a v7 id from that time, so their order never ties (two ids made in
    // the same millisecond can sort either way).
    let at = Date.now() - 60_000;
    const v7 = (ms: number) => {
      const h = ms.toString(16).padStart(12, '0');
      const r = randomBytes(10).toString('hex');
      return `${h.slice(0, 8)}-${h.slice(8)}-7${r.slice(0, 3)}-${((parseInt(r[3]!, 16) & 3) | 8).toString(16)}${r.slice(4, 7)}-${r.slice(7, 19)}`;
    };
    const message = async (threadId: string, senderId: string) => {
      at += 1000;
      return (
        await db
          .insertInto('messages')
          .values({
            id: v7(at),
            thread_id: threadId,
            sender_id: senderId,
            kind: 'text',
            body: 'hi',
            created_at: new Date(at),
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    };

    const unread = await thread(); // other wrote, never read → counts
    await message(unread, other.user.id);
    await message(unread, other.user.id); // two messages, still one thread

    const ownOnly = await thread(); // only my own message → doesn't count
    await message(ownOnly, me.user.id);

    const read = await thread(); // read marker at the latest message → doesn't count
    const last = await message(read, other.user.id);
    await db
      .updateTable('chat_members')
      .set({ last_read_message_id: last })
      .where('thread_id', '=', read)
      .where('user_id', '=', me.user.id)
      .execute();

    const newerThanMarker = await thread(); // marker set, then a newer message → counts
    const first = await message(newerThanMarker, other.user.id);
    await db
      .updateTable('chat_members')
      .set({ last_read_message_id: first })
      .where('thread_id', '=', newerThanMarker)
      .where('user_id', '=', me.user.id)
      .execute();
    await message(newerThanMarker, other.user.id);

    const left = await thread(); // I left the thread → doesn't count
    await message(left, other.user.id);
    await db
      .updateTable('chat_members')
      .set({ left_at: new Date() })
      .where('thread_id', '=', left)
      .where('user_id', '=', me.user.id)
      .execute();

    expect((await getMe(me.accessToken)).body.counts.unreadChat).toBe(2);
  });

  it('clientRequests: pending consultations for advocates, always 0 for clients', async () => {
    const advocate = await signUpWithGoogle(app, { role: 'advocate' });
    const client = await signUpClient();
    const client2 = await signUpClient(2);
    await db
      .insertInto('consultation_requests')
      .values([
        {
          client_id: client.user.id,
          advocate_id: advocate.user.id,
          matter_type: 'civil',
          preferred_mode: 'call',
        },
        {
          client_id: client2.user.id,
          advocate_id: advocate.user.id,
          matter_type: 'civil',
          preferred_mode: 'call',
        },
        {
          client_id: client.user.id,
          advocate_id: advocate.user.id,
          matter_type: 'family',
          preferred_mode: 'chat',
          status: 'declined',
        },
      ])
      .execute();

    expect((await getMe(advocate.accessToken)).body.counts.clientRequests).toBe(2);
    expect((await getMe(client.accessToken)).body.counts.clientRequests).toBe(0);
  });

  it('storage comes from storage_usage; Premium raises the quota to 50 GB', async () => {
    const { accessToken, user } = await signUpClient();
    await db
      .updateTable('storage_usage')
      .set({ bytes_used: 1_288_490_188 })
      .where('user_id', '=', user.id)
      .execute();
    expect((await getMe(accessToken)).body.storage).toEqual({
      bytesUsed: 1_288_490_188,
      quotaBytes: FIVE_GB,
    });

    await db
      .insertInto('subscriptions')
      .values({
        user_id: user.id,
        product_id: 'premium_monthly',
        store: 'play',
        original_txn_id: randomUUID(),
        status: 'active',
        current_period_end: new Date(Date.now() + 86_400_000),
      })
      .execute();
    const premium = (await getMe(accessToken)).body;
    expect(premium.user.premium).toBe(true);
    expect(premium.storage.quotaBytes).toBe(FIFTY_GB);
  });
});

describe('PATCH /v1/me', () => {
  it('updates fullName, languages (trimmed, de-duplicated) and city; returns the GET body', async () => {
    const { accessToken } = await signUpClient();
    const res = await patchMe(accessToken, {
      fullName: '  Shivam Wadkar ',
      languages: ['English', ' Marathi', 'english', 'Hindi'],
      city: 'Pune',
    });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      fullName: 'Shivam Wadkar',
      languages: ['English', 'Marathi', 'Hindi'],
      city: 'Pune',
    });
    expect(res.body).toHaveProperty('counts');
    expect(res.body).toHaveProperty('storage');
    expect((await getMe(accessToken)).body).toEqual(res.body);
  });

  it('a partial update leaves other fields alone; city can be cleared with null', async () => {
    const { accessToken } = await signUpClient();
    await patchMe(accessToken, { languages: ['English'], city: 'Pune' });

    const res = await patchMe(accessToken, { city: null });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      fullName: 'Client 1',
      languages: ['English'],
      city: null,
    });
  });

  it('the new values show up in the next sign-in response too (shared serializer)', async () => {
    const { accessToken } = await signUpClient();
    await patchMe(accessToken, { city: 'Mumbai' });
    const login = await request(app).post('/v1/auth/login').send({
      identifier: 'client1@example.com',
      password: 'correct horse battery',
      device: testDevice(),
    });
    expect(login.body.user.city).toBe('Mumbai');
  });

  it('400 with details.fields for invalid values', async () => {
    const { accessToken } = await signUpClient();
    const cases: [unknown, string][] = [
      [{ fullName: 'A' }, 'fullName'],
      [{ fullName: 'x'.repeat(101) }, 'fullName'],
      [{ languages: Array.from({ length: 11 }, (_, i) => `L${i}`) }, 'languages'],
      [{ languages: ['English', '  '] }, 'languages.1'],
      [{ languages: 'English' }, 'languages'],
      [{ city: 'x'.repeat(101) }, 'city'],
      [{ city: '' }, 'city'],
    ];
    for (const [body, path] of cases) {
      const res = await patchMe(accessToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.fields.map((f: { path: string }) => f.path)).toContain(path);
    }
  });

  it('400 for an empty body', async () => {
    const { accessToken } = await signUpClient();
    const res = await patchMe(accessToken, {});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('400 naming each locked field: email, phone, role, advocateStatus, premium', async () => {
    const { accessToken, user } = await signUpClient();
    for (const field of ['email', 'phone', 'role', 'advocateStatus', 'premium']) {
      const res = await patchMe(accessToken, { [field]: 'x', city: 'Pune' });
      expect(res.status, field).toBe(400);
      expect(res.body.error.details.fields).toEqual([
        expect.objectContaining({ path: field, message: `${field} can't be changed here.` }),
      ]);
    }
    // Nothing was written, not even the valid `city` sent alongside.
    const after = await db
      .selectFrom('users')
      .select(['email', 'city'])
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ email: 'client1@example.com', city: null });
  });

  it('PATCH email → 400 and the email does not change', async () => {
    const { accessToken } = await signUpClient();
    const res = await patchMe(accessToken, { email: 'new@example.com' });
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('email');
    expect((await getMe(accessToken)).body.user.email).toBe('client1@example.com');
  });

  it('only ever changes the caller: another user is untouched', async () => {
    const a = await signUpClient();
    const b = await signUpClient(2);
    await patchMe(a.accessToken, { fullName: 'Changed Name', city: 'Nagpur' });

    expect((await getMe(b.accessToken)).body.user).toMatchObject({
      fullName: 'Client 2',
      city: null,
    });
  });
});

describe('bio ("About", advocates only)', () => {
  const bioOf = async (userId: string) =>
    (
      await db
        .selectFrom('advocate_profiles')
        .select('bio')
        .where('user_id', '=', userId)
        .executeTakeFirstOrThrow()
    ).bio;

  it('401 without a token', async () => {
    const res = await request(app).patch('/v1/me').send({ bio: 'Hello' });
    expect(res.status).toBe(401);
  });

  it('advocate: set, edit, shows in GET /v1/me and the next sign-in response', async () => {
    const { accessToken, user, idToken } = await signUpWithGoogle(app, { role: 'advocate' });
    expect((await getMe(accessToken)).body.user.bio).toBeNull();

    const set = await patchMe(accessToken, { bio: 'Criminal lawyer in Pune.' });
    expect(set.status).toBe(200);
    expect(set.body.user.bio).toBe('Criminal lawyer in Pune.');

    const edit = await patchMe(accessToken, { bio: 'Criminal and family law, Pune.' });
    expect(edit.body.user.bio).toBe('Criminal and family law, Pune.');
    expect(await bioOf(user.id)).toBe('Criminal and family law, Pune.');
    expect((await getMe(accessToken)).body.user.bio).toBe('Criminal and family law, Pune.');

    const again = await signInWithGoogle(app, idToken);
    expect((again.user as { bio?: string | null }).bio).toBe('Criminal and family law, Pune.');
  });

  it('null and "" both clear it; whitespace-only clears it too', async () => {
    const { accessToken, user } = await signUpWithGoogle(app, { role: 'advocate' });
    for (const empty of [null, '', '   \n\n  ']) {
      await patchMe(accessToken, { bio: 'Something' });
      const res = await patchMe(accessToken, { bio: empty });
      expect(res.status, JSON.stringify(empty)).toBe(200);
      expect(res.body.user.bio).toBeNull();
      expect(await bioOf(user.id)).toBeNull();
    }
  });

  it('trims, removes control characters (keeps line breaks), collapses 3+ line breaks to 2', async () => {
    const { accessToken } = await signUpWithGoogle(app, { role: 'advocate' });
    const res = await patchMe(accessToken, {
      bio: '  Line one\u0007\u0000\tend\r\nLine two\n\n\n\n\nLine three\n \n \nLast  ',
    });
    expect(res.status).toBe(200);
    expect(res.body.user.bio).toBe('Line oneend\nLine two\n\nLine three\n\nLast');
  });

  it('keeps HTML as plain text (no server-side processing)', async () => {
    const { accessToken } = await signUpWithGoogle(app, { role: 'advocate' });
    const res = await patchMe(accessToken, { bio: '<b>Hi</b> & welcome' });
    expect(res.body.user.bio).toBe('<b>Hi</b> & welcome');
  });

  it('500 characters ok (counted after trimming); 501 → 400 with path bio', async () => {
    const { accessToken } = await signUpWithGoogle(app, { role: 'advocate' });
    const ok = await patchMe(accessToken, { bio: `  ${'a'.repeat(500)}  ` });
    expect(ok.status).toBe(200);
    expect(ok.body.user.bio).toHaveLength(500);

    const tooLong = await patchMe(accessToken, { bio: 'a'.repeat(501) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.code).toBe('VALIDATION_FAILED');
    expect(tooLong.body.error.details.fields.map((f: { path: string }) => f.path)).toContain('bio');

    const notString = await patchMe(accessToken, { bio: 42 });
    expect(notString.status).toBe(400);
    expect(notString.body.error.details.fields[0].path).toBe('bio');
  });

  it('client: bio is always null; sending it → 403 and nothing changes', async () => {
    const { accessToken } = await signUpClient();
    expect((await getMe(accessToken)).body.user.bio).toBeNull();
    const res = await patchMe(accessToken, { bio: 'Hello', city: 'Pune' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    const after = (await getMe(accessToken)).body.user;
    expect(after.bio).toBeNull();
    expect(after.city).toBeNull();
  });

  it('only changes the caller: another advocate keeps their bio', async () => {
    const a = await signUpWithGoogle(app, { role: 'advocate' });
    const b = await signUpWithGoogle(app, { role: 'advocate' });
    await patchMe(b.accessToken, { bio: 'B bio' });
    await patchMe(a.accessToken, { bio: 'A bio' });
    expect(await bioOf(b.user.id)).toBe('B bio');
  });
});
