import { Router } from 'express';
import { authRouter, jwksRouter, meAuthRouter } from './modules/auth/auth.routes.js';
import { courtsRouter } from './modules/courts/courts.routes.js';
import { enrolmentRouter } from './modules/enrolment/enrolment.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { meRouter } from './modules/me/me.routes.js';

/** Mounted at /v1. Each module registers its router here as it is built. */
export const apiRouter = Router();

apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/me', meAuthRouter);
apiRouter.use('/files', filesRouter);
apiRouter.use('/advocates/me/verification', enrolmentRouter);
apiRouter.use('/courts', courtsRouter);
apiRouter.use('/public/jwks.json', jwksRouter);
