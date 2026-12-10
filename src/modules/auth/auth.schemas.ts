import { z } from 'zod';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../../lib/password.js';
import { indianMobile } from '../../lib/phone.js';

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
const opaqueToken = z.string().trim().min(16).max(512);

export const otpSendBody = z.object({
  phone: indianMobile,
  purpose: z.enum(['signup', 'login', 'verify_phone', 'change_phone']),
});

export const otpVerifyBody = z.object({
  otpRequestId: z.string().uuid(),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code.'),
  role: role.optional(),
  device: device.optional(),
});

export const googleBody = z.object({
  idToken: z.string().min(20).max(8192),
  role: role.optional(),
  device,
});

export const appleBody = z.object({
  identityToken: z.string().min(20).max(8192),
  authorizationCode: z.string().min(1).max(1024),
  fullName: z.string().trim().max(100).optional(),
  role: role.optional(),
  device,
});

export const emailSignupBody = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: emailAddress,
  password,
  role,
  device,
});

export const emailLoginBody = z.object({
  email: emailAddress,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  device,
});

export const tokenBody = z.object({ token: opaqueToken });
export const forgotPasswordBody = z.object({ email: emailAddress });
export const resetPasswordBody = z.object({ token: opaqueToken, newPassword: password });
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

export type OtpSendBody = z.infer<typeof otpSendBody>;
export type OtpVerifyBody = z.infer<typeof otpVerifyBody>;
export type GoogleBody = z.infer<typeof googleBody>;
export type AppleBody = z.infer<typeof appleBody>;
export type EmailSignupBody = z.infer<typeof emailSignupBody>;
export type EmailLoginBody = z.infer<typeof emailLoginBody>;
export type UpdateDeviceBody = z.infer<typeof updateDeviceBody>;
