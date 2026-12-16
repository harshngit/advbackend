import { Router } from 'express';
import { adminRouter } from './modules/admin/admin.routes.js';
import { advocateMeRouter, advocatesRouter } from './modules/advocates/advocates.routes.js';
import { blocksMeRouter, usersRouter } from './modules/blocks/blocks.routes.js';
import { authRouter, jwksRouter, meAuthRouter } from './modules/auth/auth.routes.js';
import { casesRouter } from './modules/cases/cases.routes.js';
import { courtsRouter, holidaysRouter } from './modules/courts/courts.routes.js';
import { myDigitalIdRouter, publicVerifyRouter } from './modules/digital-id/digital-id.routes.js';
import { diaryRouter } from './modules/diary/diary.routes.js';
import { documentsRouter } from './modules/documents/documents.routes.js';
import { limitationRouter } from './modules/limitation/limitation.routes.js';
import { enrolmentRouter } from './modules/enrolment/enrolment.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { meRouter } from './modules/me/me.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';

/** Mounted at /v1. Each module registers its router here as it is built. */
export const apiRouter = Router();

apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/me', meAuthRouter);
apiRouter.use('/me/blocks', blocksMeRouter);
apiRouter.use('/users', usersRouter);
apiRouter.use('/files', filesRouter);
apiRouter.use('/advocates/me/verification', enrolmentRouter);
apiRouter.use('/advocates/me/digital-id', myDigitalIdRouter);
apiRouter.use('/advocates/me', advocateMeRouter);
apiRouter.use('/advocates', advocatesRouter);
apiRouter.use('/courts', courtsRouter);
apiRouter.use('/holidays', holidaysRouter);
apiRouter.use('/cases', casesRouter);
apiRouter.use('/documents', documentsRouter);
apiRouter.use('/diary', diaryRouter);
apiRouter.use('/limitation', limitationRouter);
apiRouter.use('/notifications', notificationsRouter);
apiRouter.use('/public/verify', publicVerifyRouter);
apiRouter.use('/admin', adminRouter);
apiRouter.use('/public/jwks.json', jwksRouter);
