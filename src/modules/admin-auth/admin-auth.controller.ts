import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAdmin } from '../../middleware/adminAuth.js';
import * as service from './admin-auth.service.js';
import type { AdminMeta } from './admin-auth.service.js';
import type {
  AdminLoginBody,
  CreateAdminBody,
  UpdateAdminRolesBody,
} from './admin-auth.schemas.js';

type Body<T> = Request<Record<string, string>, unknown, T>;

export const adminMeta = (req: Request): AdminMeta => ({
  ip: req.ip ?? null,
  userAgent: req.get('user-agent')?.slice(0, 500) ?? null,
});

export async function login(req: Body<AdminLoginBody>, res: Response) {
  sendResource(res, await service.login(req.body.email, req.body.password, adminMeta(req)));
}

export async function mfaSetup(req: Body<{ mfaToken: string }>, res: Response) {
  sendResource(res, await service.setupMfa(req.body.mfaToken));
}

export async function mfaVerify(req: Body<{ mfaToken: string; code: string }>, res: Response) {
  sendResource(res, await service.verifyMfa(req.body.mfaToken, req.body.code, adminMeta(req)));
}

export async function refresh(req: Body<{ refreshToken: string }>, res: Response) {
  sendResource(res, await service.refresh(req.body.refreshToken));
}

export async function logout(req: Body<{ refreshToken: string }>, res: Response) {
  await service.logout(req.body.refreshToken, adminMeta(req));
  sendNoContent(res);
}

export async function me(req: Request, res: Response) {
  sendResource(res, await service.me(requireAdmin(req).adminId));
}

export async function changePassword(
  req: Body<{ currentPassword: string; newPassword: string }>,
  res: Response,
) {
  const admin = requireAdmin(req);
  await service.changePassword(admin.adminId, admin.sessionId, req.body, adminMeta(req));
  sendNoContent(res);
}

export async function listAdmins(_req: Request, res: Response) {
  sendList(res, await service.listAdmins(), null);
}

export async function createAdmin(req: Body<CreateAdminBody>, res: Response) {
  const admin = requireAdmin(req);
  sendResource(
    res,
    await service.createAdmin(req.body, { adminId: admin.adminId, ip: req.ip ?? null }),
    201,
  );
}

export async function disableAdmin(req: Request<{ id: string }>, res: Response) {
  const admin = requireAdmin(req);
  sendResource(
    res,
    await service.disableAdmin(req.params.id, { adminId: admin.adminId, ip: req.ip ?? null }),
  );
}

export async function forgotPassword(req: Body<{ identifier: string }>, res: Response) {
  sendResource(res, await service.forgotAdminPassword(req.body.identifier, adminMeta(req)));
}

export async function resetPassword(
  req: Body<{ resetToken: string; newPassword: string }>,
  res: Response,
) {
  await service.resetAdminPasswordWithToken(
    req.body.resetToken,
    req.body.newPassword,
    adminMeta(req),
  );
  sendNoContent(res);
}

export async function updateAdminRoles(
  req: Request<{ id: string }, unknown, UpdateAdminRolesBody>,
  res: Response,
) {
  const admin = requireAdmin(req);
  sendResource(
    res,
    await service.updateAdminRoles(req.params.id, req.body, {
      adminId: admin.adminId,
      ip: req.ip ?? null,
    }),
  );
}

export async function resetMfa(req: Request<{ id: string }>, res: Response) {
  const admin = requireAdmin(req);
  sendResource(
    res,
    await service.resetMfa(req.params.id, { adminId: admin.adminId, ip: req.ip ?? null }),
  );
}
