import { z } from 'zod';
import { ADMIN_ROLES } from '../../lib/jwt.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../../lib/password.js';

export const ADMIN_PASSWORD_MIN_LENGTH = 12;

export const adminLoginBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

const mfaToken = z.string().min(20).max(2048);

export const mfaSetupBody = z.object({ mfaToken }).strict();
export const mfaVerifyBody = z
  .object({
    mfaToken,
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'Enter the 6-digit code.'),
  })
  .strict();

export const adminRefreshBody = z.object({ refreshToken: z.string().min(1).max(512) }).strict();

export const changePasswordBody = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: z
      .string()
      .min(ADMIN_PASSWORD_MIN_LENGTH, `Use at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`)
      .max(PASSWORD_MAX_LENGTH),
  })
  .strict();

/** POST /v1/admin/auth/password/forgot */
/** Same shape and rules as the app's POST /v1/auth/password/forgot: `identifier` = the admin email. */
export const adminForgotPasswordBody = z.object({
  identifier: z.string().trim().toLowerCase().min(1).max(254),
});

/** POST /v1/admin/auth/password/reset */
/** Same rules as the app's POST /v1/auth/password/reset. */
export const adminResetPasswordBody = z.object({
  resetToken: z
    .string()
    .trim()
    .min(16, 'Paste the full resetToken from /v1/admin/auth/password/forgot.')
    .max(512),
  newPassword: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
    .max(PASSWORD_MAX_LENGTH),
});

export const adminRole = z.enum(ADMIN_ROLES);

const adminRoles = z
  .array(adminRole)
  .min(1)
  .max(3)
  .refine((r) => new Set(r).size === r.length, 'Roles must not repeat.');

export const createAdminBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    name: z.string().trim().min(2).max(100),
    roles: adminRoles,
  })
  .strict();

/** PATCH /v1/admin/admins/:id (super only): replace the admin's roles. */
export const updateAdminRolesBody = z.object({ roles: adminRoles }).strict();

export const adminIdParams = z.object({ id: z.string().uuid() });

export type AdminLoginBody = z.infer<typeof adminLoginBody>;
export type CreateAdminBody = z.infer<typeof createAdminBody>;
export type UpdateAdminRolesBody = z.infer<typeof updateAdminRolesBody>;
