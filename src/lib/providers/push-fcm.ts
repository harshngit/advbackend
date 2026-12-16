import { importPKCS8, SignJWT } from 'jose';
import { withTimeout } from '../timeout.js';
import type { PushMessage, PushProvider, PushResult } from './types.js';

/**
 * Firebase Cloud Messaging, HTTP v1 API (no firebase-admin dependency). The OAuth access token is
 * made from the service-account JSON (signed with `jose`) and cached until 5 minutes before it
 * expires.
 *
 * Errors: UNREGISTERED / SENDER_ID_MISMATCH / an invalid registration token → `deadToken` (the
 * caller clears that token from every session); 429 / 5xx / network → `retry`; other 4xx → final.
 */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

type FetchFn = typeof fetch;

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 10_000;

export function parseServiceAccount(text: string): ServiceAccount {
  const value = JSON.parse(text) as Partial<ServiceAccount>;
  if (typeof value.client_email !== 'string' || typeof value.private_key !== 'string') {
    throw new Error('service account JSON needs client_email and private_key');
  }
  return {
    client_email: value.client_email,
    private_key: value.private_key,
    token_uri: typeof value.token_uri === 'string' ? value.token_uri : undefined,
  };
}

interface FcmErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: { '@type'?: string; errorCode?: string }[];
  };
}

function fcmErrorCode(body: FcmErrorBody): string | undefined {
  return body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status;
}

function toFcmMessage(m: PushMessage) {
  const urgent = m.priority === 'critical' || m.priority === 'high';
  return {
    token: m.token,
    notification: { title: m.title, ...(m.body ? { body: m.body } : {}) },
    data: m.data,
    android: {
      priority: urgent ? 'HIGH' : 'NORMAL',
      ...(m.collapseKey ? { collapse_key: m.collapseKey } : {}),
      notification: {
        ...(m.priority === 'critical' ? { channel_id: 'sos_alarm' } : {}),
      },
    },
    apns: {
      headers: {
        'apns-priority': urgent ? '10' : '5',
        ...(m.collapseKey ? { 'apns-collapse-id': m.collapseKey.slice(0, 64) } : {}),
      },
      payload: {
        aps: {
          sound: 'default',
          ...(m.priority === 'critical' ? { 'interruption-level': 'time-sensitive' } : {}),
        },
      },
    },
  };
}

export function createFcmProvider(options: {
  projectId: string;
  serviceAccount: ServiceAccount;
  fetch?: FetchFn;
}): PushProvider {
  const doFetch: FetchFn = options.fetch ?? fetch;
  const sa = options.serviceAccount;
  let cached: { token: string; expiresAt: number } | null = null;

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 5 * 60_000 > Date.now()) return cached.token;
    const tokenUri = sa.token_uri ?? DEFAULT_TOKEN_URI;
    const key = await importPKCS8(sa.private_key, 'RS256');
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(sa.client_email)
      .setSubject(sa.client_email)
      .setAudience(tokenUri)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key);
    const res = await withTimeout(
      doFetch(tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      }),
      TIMEOUT_MS,
      'FCM OAuth token',
    );
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!res.ok || !body.access_token) {
      throw new Error(`FCM OAuth token request failed (${res.status})`);
    }
    cached = {
      token: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return cached.token;
  }

  return {
    name: 'fcm',
    async send(message): Promise<PushResult> {
      let res: Response;
      try {
        const token = await accessToken();
        res = await withTimeout(
          doFetch(
            `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(options.projectId)}/messages:send`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ message: toFcmMessage(message) }),
            },
          ),
          TIMEOUT_MS,
          'FCM send',
        );
      } catch (err) {
        return { ok: false, retry: true, error: (err as Error).message.slice(0, 300) };
      }
      const body = (await res.json().catch(() => ({}))) as FcmErrorBody & { name?: string };
      if (res.ok) return { ok: true, messageId: body.name ?? 'fcm' };

      if (res.status === 401) cached = null; // token revoked / clock skew: fetch a new one next time
      const code = fcmErrorCode(body) ?? `HTTP_${res.status}`;
      const text = `${code}: ${body.error?.message ?? ''}`.slice(0, 300);
      const invalidToken =
        code === 'UNREGISTERED' ||
        code === 'SENDER_ID_MISMATCH' ||
        (code === 'INVALID_ARGUMENT' && /registration token/i.test(body.error?.message ?? ''));
      if (invalidToken) return { ok: false, deadToken: true, error: text };
      const retry = res.status === 401 || res.status === 429 || res.status >= 500;
      return { ok: false, retry, error: text };
    },
  };
}
