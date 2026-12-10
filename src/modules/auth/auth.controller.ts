import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { getJwks } from '../../lib/jwt.js';
import { requireAuth } from '../../middleware/auth.js';
import type {
  AppleBody,
  EmailLoginBody,
  EmailSignupBody,
  GoogleBody,
  OtpSendBody,
  OtpVerifyBody,
  UpdateDeviceBody,
} from './auth.schemas.js';
import * as emailAuth from './email-auth.service.js';
import * as otp from './otp.service.js';
import * as sessions from './session.service.js';
import type { AuthResult, RequestMeta } from './session.service.js';
import * as social from './social-auth.service.js';

type Body<T> = Request<Record<string, string>, unknown, T>;

const meta = (req: Request): RequestMeta => ({ ip: req.ip ?? null });

/** New accounts get 201, sign-ins 200. */
const sendAuthResult = (res: Response, result: AuthResult) =>
  sendResource(res, result, result.isNewUser ? 201 : 200);

export async function sendOtp(req: Body<OtpSendBody>, res: Response) {
  sendResource(res, await otp.sendOtp(req.body, req.auth, meta(req)));
}

export async function verifyOtp(req: Body<OtpVerifyBody>, res: Response) {
  sendAuthResult(res, await otp.verifyOtp(req.body, req.auth, meta(req)));
}

export async function google(req: Body<GoogleBody>, res: Response) {
  sendAuthResult(res, await social.googleSignIn(req.body, meta(req)));
}

export async function apple(req: Body<AppleBody>, res: Response) {
  sendAuthResult(res, await social.appleSignIn(req.body, meta(req)));
}

export async function emailSignup(req: Body<EmailSignupBody>, res: Response) {
  sendAuthResult(res, await emailAuth.signup(req.body, meta(req)));
}

export async function emailLogin(req: Body<EmailLoginBody>, res: Response) {
  sendAuthResult(res, await emailAuth.login(req.body, meta(req)));
}

export async function verifyEmail(req: Body<{ token: string }>, res: Response) {
  await emailAuth.verifyEmail(req.body.token);
  sendNoContent(res);
}

export async function forgotPassword(req: Body<{ email: string }>, res: Response) {
  await emailAuth.forgotPassword(req.body.email);
  sendNoContent(res);
}

export async function resetPassword(
  req: Body<{ token: string; newPassword: string }>,
  res: Response,
) {
  await emailAuth.resetPassword(req.body.token, req.body.newPassword);
  sendNoContent(res);
}

export async function refresh(req: Body<{ refreshToken: string }>, res: Response) {
  sendResource(res, await sessions.refresh(req.body.refreshToken));
}

export async function logout(req: Body<{ refreshToken: string }>, res: Response) {
  await sessions.logout(req.body.refreshToken);
  sendNoContent(res);
}

export async function listSessions(req: Request, res: Response) {
  const auth = requireAuth(req);
  sendList(res, await sessions.listSessions(auth.userId, auth.sessionId), null);
}

export async function revokeSession(req: Request<{ id: string }>, res: Response) {
  await sessions.revokeSession(requireAuth(req).userId, req.params.id);
  sendNoContent(res);
}

export async function deleteMe(req: Body<{ reason?: string }>, res: Response) {
  await sessions.requestAccountDeletion(requireAuth(req).userId, req.body.reason);
  sendNoContent(res, 202);
}

export async function updateDevice(
  req: Request<{ deviceId: string }, unknown, UpdateDeviceBody>,
  res: Response,
) {
  sendResource(
    res,
    await sessions.updateDevice(requireAuth(req).userId, req.params.deviceId, req.body),
  );
}

export async function jwks(_req: Request, res: Response) {
  res.setHeader('Cache-Control', 'public, max-age=300');
  sendResource(res, await getJwks());
}
