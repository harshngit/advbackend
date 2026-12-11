import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { db } from '../../src/db/kysely.js';
import { sms } from '../../src/lib/sms.js';
import { socialAuth } from '../../src/lib/social.js';

let phoneCounter = 0;

/** A fresh valid Indian mobile number per call. */
export function nextPhone(): string {
  phoneCounter += 1;
  return `+9198${String(10_000_000 + phoneCounter).slice(-8)}`;
}

export function testDevice(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: `device-${randomUUID()}`,
    platform: 'android' as const,
    model: 'Pixel 8',
    appVersion: '1.0.0',
    ...overrides,
  };
}

/** Captures OTP codes instead of sending SMS. Returns a getter for the latest code per phone. */
export function captureOtps() {
  const codes = new Map<string, string>();
  vi.spyOn(sms, 'sendOtp').mockImplementation(async (phone, code) => {
    codes.set(phone, code);
  });
  return (phone: string) => {
    const code = codes.get(phone);
    if (!code) throw new Error(`no OTP captured for ${phone}`);
    return code;
  };
}

const GOOGLE_TEST_PREFIX = 'google-test-token:';
let googleCounter = 0;

/** A fresh Google ID token; with `mockGoogleSignIn` it verifies as a new Google account. */
export function nextGoogleIdToken(): string {
  googleCounter += 1;
  return `${GOOGLE_TEST_PREFIX}user${googleCounter}-${randomUUID()}`;
}

/**
 * Stubs Google token verification: a token from `nextGoogleIdToken` verifies as its own Google
 * account (sub = the part after the prefix, email = <sub>@gmail.com).
 */
export function mockGoogleSignIn() {
  vi.spyOn(socialAuth, 'verifyGoogle').mockImplementation(async (idToken: string) => {
    const sub = idToken.slice(GOOGLE_TEST_PREFIX.length);
    return {
      provider: 'google',
      sub,
      email: `${sub}@gmail.com`,
      emailVerified: true,
      isPrivateEmail: false,
      name: 'Test User',
    };
  });
}

interface TestAuthResult {
  accessToken: string;
  refreshToken: string;
  user: { id: string };
  next: string;
  idToken: string;
}

/** Google sign-up end to end (with a stubbed Google token); returns the AuthResult body. */
export async function signUpWithGoogle(
  app: Express,
  options: {
    role?: 'client' | 'advocate';
    idToken?: string;
    device?: Record<string, unknown>;
  } = {},
): Promise<TestAuthResult> {
  mockGoogleSignIn();
  const idToken = options.idToken ?? nextGoogleIdToken();
  const res = await request(app)
    .post('/v1/auth/google')
    .send({ idToken, role: options.role ?? 'advocate', device: options.device ?? testDevice() });
  if (res.status !== 201) throw new Error(`google ${res.status}: ${JSON.stringify(res.body)}`);
  return { ...res.body, idToken };
}

/** Signs an existing Google account in again (e.g. on another device). */
export async function signInWithGoogle(
  app: Express,
  idToken: string,
  device: Record<string, unknown> = testDevice(),
): Promise<TestAuthResult> {
  mockGoogleSignIn();
  const res = await request(app).post('/v1/auth/google').send({ idToken, device });
  if (res.status !== 200) throw new Error(`google ${res.status}: ${JSON.stringify(res.body)}`);
  return { ...res.body, idToken };
}

export async function setAdvocateStatus(userId: string, status: string) {
  await db.updateTable('advocate_profiles').set({ status }).where('user_id', '=', userId).execute();
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
