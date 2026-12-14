import cors, { type CorsOptions } from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { buildOpenApiDocument } from './docs/openapi.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { requestLogger } from './middleware/requestLogger.js';
import { jwksRouter } from './modules/auth/auth.routes.js';
import { verifyPageRouter } from './modules/digital-id/digital-id.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { apiRouter } from './routes.js';

const corsOptions: CorsOptions = {
  // Requests without an Origin header (the Flutter app, curl, server-to-server) are not subject to
  // CORS. Browser origins (admin console, public pages) must be in CORS_ORIGINS.
  origin: (origin, callback) => callback(null, !origin || env.CORS_ORIGINS.includes(origin)),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Authorization',
    'Content-Type',
    'X-Request-Id',
    'Idempotency-Key',
    'X-Refresh-Token',
    'X-App-Version',
    'X-Platform',
  ],
  exposedHeaders: ['X-Request-Id', 'Retry-After'],
  maxAge: 600,
};

export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestLogger);
  app.use(helmet());
  app.use(cors(corsOptions));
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

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
