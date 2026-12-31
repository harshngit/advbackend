import { Router } from 'express';
import { adminRouter } from './modules/admin/admin.routes.js';
import { advocateMeRouter, advocatesRouter } from './modules/advocates/advocates.routes.js';
import { blocksMeRouter, usersRouter } from './modules/blocks/blocks.routes.js';
import {
  commentsRouter,
  feedRouter,
  postsRouter,
  savedPostsRouter,
  userPostsRouter,
} from './modules/feed/feed.routes.js';
import { connectionsRouter, followsRouter } from './modules/network/network.routes.js';
import { authRouter, jwksRouter, meAuthRouter } from './modules/auth/auth.routes.js';
import { casesRouter } from './modules/cases/cases.routes.js';
import {
  caseCourtRouter,
  courtCasesRouter,
  courtOrdersRouter,
} from './modules/court-data/court-data.routes.js';
import { courtLiveRouter } from './modules/court-data/live-streams.js';
import { liveStreamsRouter } from './modules/court-data/live-links.js';
import { caseJudgesRouter, courtJudgesRouter } from './modules/court-data/judges.js';
import { actsRouter, caseProvisionsRouter } from './modules/court-data/acts.js';
import { orderAiRouter } from './modules/court-data/order-ai.js';
import { caseFirRouter } from './modules/court-data/fir.js';
import {
  advocateResumeRouter,
  jobsRouter,
  publicResumeRouter,
  resumeRouter,
} from './modules/careers/careers.routes.js';
import { chatsRouter } from './modules/chat/chat.routes.js';
import { creditsRouter } from './modules/credits/credits.routes.js';
import { courtRequestsRouter } from './modules/courts/court-requests.routes.js';
import { courtsRouter, holidaysRouter } from './modules/courts/courts.routes.js';
import { myDigitalIdRouter, publicVerifyRouter } from './modules/digital-id/digital-id.routes.js';
import { diaryRouter } from './modules/diary/diary.routes.js';
import { documentsRouter } from './modules/documents/documents.routes.js';
import { clientRouter } from './modules/client/client.routes.js';
import { consultationsRouter } from './modules/consultations/consultations.routes.js';
import { openRequestsRouter } from './modules/open-requests/open-requests.routes.js';
import { barDirectoryRouter } from './modules/bar-directory/bar-directory.routes.js';
import { proxyRouter } from './modules/proxy/proxy.routes.js';
import { paymentsRouter, plansRouter } from './modules/billing/plans.routes.js';
import { bookmarksRouter, updatesRouter } from './modules/library/library.routes.js';
import { legalNewsRouter } from './modules/library/news.routes.js';
import { leadsRouter } from './modules/leads/leads.routes.js';
import { notesRouter } from './modules/my-notes/notes.routes.js';
import { limitationRouter } from './modules/limitation/limitation.routes.js';
import { enrolmentRouter } from './modules/enrolment/enrolment.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { meRouter } from './modules/me/me.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { sosRouter } from './modules/sos/sos.routes.js';
import { publicContactRouter, publicLegalRouter } from './modules/website/website.routes.js';

/** Mounted at /v1. Each module registers its router here as it is built. */
export const apiRouter = Router();

apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/me', meAuthRouter);
apiRouter.use('/me/blocks', blocksMeRouter);
apiRouter.use('/me/saved-posts', savedPostsRouter);
apiRouter.use('/users', usersRouter);
apiRouter.use('/users', userPostsRouter);
apiRouter.use('/users', followsRouter);
apiRouter.use('/files', filesRouter);
apiRouter.use('/advocates/me/verification', enrolmentRouter);
apiRouter.use('/advocates/me/digital-id', myDigitalIdRouter);
apiRouter.use('/advocates/me', advocateMeRouter);
apiRouter.use('/advocates', advocatesRouter);
apiRouter.use('/courts', courtsRouter);
apiRouter.use('/courts', courtLiveRouter);
apiRouter.use('/courts', courtJudgesRouter);
apiRouter.use('/live-streams', liveStreamsRouter);
apiRouter.use('/court-requests', courtRequestsRouter);
apiRouter.use('/holidays', holidaysRouter);
apiRouter.use('/cases', casesRouter);
// Module 17: court data (eCourtsIndia via the one gate).
apiRouter.use('/cases', caseCourtRouter);
apiRouter.use('/cases', caseJudgesRouter);
apiRouter.use('/cases', caseProvisionsRouter);
apiRouter.use('/acts', actsRouter);
apiRouter.use('/court-cases', courtCasesRouter);
apiRouter.use('/court/orders', courtOrdersRouter);
apiRouter.use('/court/orders', orderAiRouter);
apiRouter.use('/cases', caseFirRouter);
apiRouter.use('/documents', documentsRouter);
apiRouter.use('/diary', diaryRouter);
apiRouter.use('/limitation', limitationRouter);
apiRouter.use('/leads', leadsRouter);
apiRouter.use('/consultations', consultationsRouter);
apiRouter.use('/client', clientRouter);
apiRouter.use('/credits', creditsRouter);
apiRouter.use('/open-requests', openRequestsRouter);
apiRouter.use('/updates', updatesRouter);
apiRouter.use('/legal-news', legalNewsRouter);
apiRouter.use('/bookmarks', bookmarksRouter);
apiRouter.use('/bar-directory', barDirectoryRouter);
apiRouter.use('/chats', chatsRouter);
apiRouter.use('/proxy-requests', proxyRouter);
apiRouter.use('/plans', plansRouter);
apiRouter.use('/payments', paymentsRouter);
// Module 18b: network feed (FEED_MODE gates every route).
apiRouter.use('/feed', feedRouter);
apiRouter.use('/posts', postsRouter);
apiRouter.use('/comments', commentsRouter);
// Module 18c: follows + connections (same FEED_MODE gate).
apiRouter.use('/connections', connectionsRouter);
apiRouter.use('/jobs', jobsRouter);
apiRouter.use('/resume', resumeRouter);
apiRouter.use('/advocates', advocateResumeRouter);
apiRouter.use('/public/resume', publicResumeRouter);
apiRouter.use('/notes', notesRouter);
apiRouter.use('/notifications', notificationsRouter);
apiRouter.use('/sos', sosRouter);
apiRouter.use('/public/verify', publicVerifyRouter);
// Website (landing page): contact form + legal pages (CONTACT_ALLOWED_ORIGINS only).
apiRouter.use('/public/contact', publicContactRouter);
apiRouter.use('/public/legal', publicLegalRouter);
apiRouter.use('/admin', adminRouter);
apiRouter.use('/public/jwks.json', jwksRouter);
