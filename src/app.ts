import cors, { type CorsOptions } from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env, isProduction } from './config/env.js';
import { isWebsiteOrigin, isWebsitePath } from './config/website.js';
import { logger } from './lib/logger.js';
import { buildOpenApiDocument } from './docs/openapi.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { requestLogger } from './middleware/requestLogger.js';
import { jwksRouter } from './modules/auth/auth.routes.js';
import { resumePageRouter } from './modules/careers/careers.routes.js';
import { verifyPageRouter } from './modules/digital-id/digital-id.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { razorpayWebhookRouter } from './modules/billing/payments.webhook.js';
import { livekitWebhookRouter } from './modules/sos/sos.webhook.js';
import { apiRouter } from './routes.js';

/** Any port on localhost / 127.0.0.1: allowed outside production so local frontends just work. */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function isAllowedOrigin(origin: string): boolean {
  const normalised = origin.replace(/\/$/, '');
  if (env.CORS_ORIGINS.some((allowed) => allowed.replace(/\/$/, '') === normalised)) return true;
  return !isProduction && LOCAL_ORIGIN.test(normalised);
}

const corsOptions: CorsOptions = {
  // Requests without an Origin header (the Flutter app, curl, server-to-server) are not subject to
  // CORS. Browser origins (admin console, public pages) must be in CORS_ORIGINS.
  origin: (origin, callback) => {
    if (!origin || isAllowedOrigin(origin)) {
      callback(null, true);
      return;
    }
    logger.warn({ origin }, 'CORS: origin not allowed; add it to CORS_ORIGINS');
    callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // allowedHeaders is left unset on purpose: the headers the browser asks for in the preflight are
  // allowed. Access is controlled by the origin list above and by the bearer token.
  exposedHeaders: ['X-Request-Id', 'Retry-After'],
  maxAge: 600,
};

/** Website routes (contact form, legal pages): only CONTACT_ALLOWED_ORIGINS, not CORS_ORIGINS. */
const websiteCorsOptions: CorsOptions = {
  ...corsOptions,
  origin: (origin, callback) => {
    if (!origin || isWebsiteOrigin(origin)) {
      callback(null, true);
      return;
    }
    logger.warn({ origin }, 'CORS: website origin not allowed; add it to CONTACT_ALLOWED_ORIGINS');
    callback(null, false);
  },
};

export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestLogger);
  app.use(helmet());
  app.use(
    cors((req, callback) =>
      callback(null, isWebsitePath(req.url ?? '') ? websiteCorsOptions : corsOptions),
    ),
  );
  // LiveKit webhooks need the raw body for the signature check: mounted before express.json.
  app.use('/v1/webhooks/livekit', livekitWebhookRouter);
  app.use('/v1/webhooks/razorpay', razorpayWebhookRouter);
  app.use(express.json({ limit: '1mb' }));

  const openApiDocument = buildOpenApiDocument();
  app.get('/docs/openapi.json', (_req, res) => res.json(openApiDocument));
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiDocument, {
      customSiteTitle: 'AdvocateSOS API Docs',
      swaggerOptions: { persistAuthorization: true },
    }),
  );

  app.use('/health', healthRouter);
  app.use('/.well-known/jwks.json', jwksRouter);
  app.use('/v1', apiRouter);
  // Public Digital ID page (the QR code target): PUBLIC_VERIFY_BASE_URL + /v/<qrToken>
  app.use('/v', verifyPageRouter);
  app.use('/r', resumePageRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
