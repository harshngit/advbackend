import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  otpauthUri,
  totpCode,
  totpCounter,
  verifyTotp,
} from './totp.js';

// RFC 6238 appendix B, SHA-1 key "12345678901234567890" (the 6 low digits of the 8-digit codes).
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));

describe('TOTP (RFC 6238)', () => {
  it('matches the RFC test vectors', () => {
    expect(totpCode(RFC_SECRET, totpCounter(59_000))).toBe('287082');
    expect(totpCode(RFC_SECRET, totpCounter(1_111_111_109_000))).toBe('081804');
    expect(totpCode(RFC_SECRET, totpCounter(1_234_567_890_000))).toBe('005924');
    expect(totpCode(RFC_SECRET, totpCounter(2_000_000_000_000))).toBe('279037');
  });

  it('base32 round-trips; secrets are 32 characters (160 bits)', () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255, 77, 9]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(base32Decode('gezdgnbv gy3tqojq')).toEqual(Buffer.from('1234567890'));
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateTotpSecret()).not.toBe(secret);
  });

  it('accepts ±1 step, refuses older / newer and wrong codes; returns the matched step', () => {
    const now = 1_700_000_000_000;
    const step = totpCounter(now);
    expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step), { nowMs: now })).toBe(step);
    expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step - 1), { nowMs: now })).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step + 1), { nowMs: now })).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step - 2), { nowMs: now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step + 2), { nowMs: now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, '12345', { nowMs: now })).toBeNull();
    expect(verifyTotp(RFC_SECRET, 'abcdef', { nowMs: now })).toBeNull();
  });

  it('builds an otpauth:// URI for authenticator apps', () => {
    const uri = otpauthUri('JBSWY3DPEHPK3PXP', 'ops@example.com', 'Advo360 Admin');
    expect(uri).toMatch(/^otpauth:\/\/totp\/Advo360%20Admin%3Aops%40example\.com\?/);
    expect(uri).toContain('issuer=Advo360%20Admin');
    const params = new URL(uri).searchParams;
    expect(params.get('secret')).toBe('JBSWY3DPEHPK3PXP');
    expect(params.get('issuer')).toBe('Advo360 Admin');
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
  });
});
