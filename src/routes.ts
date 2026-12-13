import { Router } from 'express';
import { authRouter, jwksRouter, meAuthRouter } from './modules/auth/auth.routes.js';
import { meRouter } from './modules/me/me.routes.js';

/** Mounted at /v1. Each module registers its router here as it is built. */
export const apiRouter = Router();

apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/me', meAuthRouter);
apiRouter.use('/public/jwks.json', jwksRouter);
