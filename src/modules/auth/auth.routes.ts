import { Router, type Request } from 'express';
import { env } from '../../config/env.js';
import { asyncHandler } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { authenticate, optionalAuthenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './auth.controller.js';
import * as s from './auth.schemas.js';

/** Spec §12: auth 10 / min / IP on the credential-checking steps. */
const authIpLimit = rateLimit({ name: 'auth-ip', limit: env.AUTH_IP_LIMIT_PER_MIN, windowSec: 60 });
/** Refresh is called often by every device behind the same carrier NAT; limit per token instead. */
const refreshLimit = rateLimit({
  name: 'refresh',
  limit: 30,
  windowSec: 60,
  key: (req: Request) =>
    typeof req.body?.refreshToken === 'string' ? req.body.refreshToken.slice(0, 40) : undefined,
});

/** Mounted at /v1/auth. */
export const authRouter = Router();

// verify_phone / change_phone need the caller's session; signup / login are anonymous.
authRouter.post(
  '/otp/send',
  authIpLimit,
  optionalAuthenticate,
  validate({ body: s.otpSendBody }),
  asyncHandler(c.sendOtp),
);
authRouter.post(
  '/otp/verify',
  authIpLimit,
  optionalAuthenticate,
  validate({ body: s.otpVerifyBody }),
  asyncHandler(c.verifyOtp),
);

authRouter.post('/google', authIpLimit, validate({ body: s.googleBody }), asyncHandler(c.google));
authRouter.post('/apple', authIpLimit, validate({ body: s.appleBody }), asyncHandler(c.apple));

authRouter.post(
  '/email/signup',
  authIpLimit,
  validate({ body: s.emailSignupBody }),
  asyncHandler(c.emailSignup),
);
authRouter.post(
  '/email/login',
  authIpLimit,
  validate({ body: s.emailLoginBody }),
  asyncHandler(c.emailLogin),
);
authRouter.post(
  '/email/verify',
  authIpLimit,
  validate({ body: s.tokenBody }),
  asyncHandler(c.verifyEmail),
);
authRouter.post(
  '/password/forgot',
  authIpLimit,
  validate({ body: s.forgotPasswordBody }),
  asyncHandler(c.forgotPassword),
);
authRouter.post(
  '/password/reset',
  authIpLimit,
  validate({ body: s.resetPasswordBody }),
  asyncHandler(c.resetPassword),
);

authRouter.post(
  '/refresh',
  validate({ body: s.refreshBody }),
  refreshLimit,
  asyncHandler(c.refresh),
);
authRouter.post('/logout', validate({ body: s.refreshBody }), asyncHandler(c.logout));

authRouter.get('/sessions', authenticate(), asyncHandler(c.listSessions));
authRouter.delete(
  '/sessions/:id',
  authenticate(),
  validate({ params: s.sessionParams }),
  asyncHandler(c.revokeSession),
);

/** Mounted at /v1/me: account-level routes that belong with sessions. */
export const meAuthRouter = Router();

meAuthRouter.delete(
  '/',
  authenticate(),
  validate({ body: s.deleteMeBody }),
  asyncHandler(c.deleteMe),
);
meAuthRouter.put(
  '/devices/:deviceId',
  authenticate(),
  validate({ params: s.deviceParams, body: s.updateDeviceBody }),
  asyncHandler(c.updateDevice),
);

/** Public key set for verifying access tokens. */
export const jwksRouter = Router();
jwksRouter.get('/', asyncHandler(c.jwks));
