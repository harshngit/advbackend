import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { db } from '../../src/db/kysely.js';
import { sms } from '../../src/lib/sms.js';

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

/** Phone sign-up end to end; returns the AuthResult body. */
export async function signUpWithPhone(
  app: Express,
  otpFor: (phone: string) => string,
  options: { role?: 'client' | 'advocate'; phone?: string; device?: Record<string, unknown> } = {},
) {
  const phone = options.phone ?? nextPhone();
  const sent = await request(app).post('/v1/auth/otp/send').send({ phone, purpose: 'signup' });
  if (sent.status !== 200) throw new Error(`otp/send ${sent.status}: ${JSON.stringify(sent.body)}`);
  const res = await request(app)
    .post('/v1/auth/otp/verify')
    .send({
      otpRequestId: sent.body.otpRequestId,
      code: otpFor(phone),
      role: options.role ?? 'advocate',
      device: options.device ?? testDevice(),
    });
  if (res.status !== 201) throw new Error(`otp/verify ${res.status}: ${JSON.stringify(res.body)}`);
  return { ...res.body, phone } as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
    phone: string;
    next: string;
  };
}

export async function setAdvocateStatus(userId: string, status: string) {
  await db.updateTable('advocate_profiles').set({ status }).where('user_id', '=', userId).execute();
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
