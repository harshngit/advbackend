import { z } from 'zod';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../../lib/password.js';
import { tenDigitMobile } from '../../lib/phone.js';

export const role = z.enum(['client', 'advocate']);

/** The `device` object sent with every sign-in (spec §3). */
export const device = z.object({
  deviceId: z.string().trim().min(8).max(128),
  platform: z.enum(['android', 'ios']),
  model: z.string().trim().max(100).optional(),
  appVersion: z.string().trim().max(32).optional(),
  pushToken: z.string().trim().min(1).max(4096).optional(),
});

const emailAddress = z.string().trim().toLowerCase().email().max(254);
const password = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
  .max(PASSWORD_MAX_LENGTH);

export const googleBody = z.object({
  idToken: z.string().min(20).max(8192),
  role: role.optional(),
  device,
});

// Apple sign-in is disabled for now (see auth.routes.ts).
// export const appleBody = z.object({
//   identityToken: z.string().min(20).max(8192),
//   authorizationCode: z.string().min(1).max(1024),
//   fullName: z.string().trim().max(100).optional(),
//   role: role.optional(),
//   device,
// });

export const signupBody = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: emailAddress,
  phone: tenDigitMobile,
  password,
  role,
  device,
});

/** Log in with either the email or the 10-digit phone number of the account. */
const identifier = z
  .string()
  .trim()
  .min(3, 'Enter your email or phone number.')
  .max(254);

export const loginBody = z.object({
  identifier,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  device,
});

export const forgotPasswordBody = z.object({ identifier });
export const resetPasswordBody = z.object({
  resetToken: z
    .string()
    .trim()
    .min(16, 'Paste the full resetToken from /v1/auth/password/forgot.')
    .max(512),
  newPassword: password,
});

export const refreshBody = z.object({ refreshToken: z.string().min(1).max(512) });

export const sessionParams = z.object({ id: z.string().uuid() });

export const deleteMeBody = z.object({ reason: z.string().trim().max(500).optional() });

export const deviceParams = z.object({ deviceId: z.string().trim().min(8).max(128) });
export const updateDeviceBody = z
  .object({
    platform: z.enum(['android', 'ios']).optional(),
    pushToken: z.string().trim().min(1).max(4096).nullable().optional(),
    criticalAlertsGranted: z.boolean().optional(),
    locationPermission: z.enum(['denied', 'while_in_use', 'always']).optional(),
    appVersion: z.string().trim().max(32).optional(),
    model: z.string().trim().max(100).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field.');

export type GoogleBody = z.infer<typeof googleBody>;
// export type AppleBody = z.infer<typeof appleBody>;
export type SignupBody = z.infer<typeof signupBody>;
export type LoginBody = z.infer<typeof loginBody>;
export type UpdateDeviceBody = z.infer<typeof updateDeviceBody>;
