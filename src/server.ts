import http from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { db } from './db/kysely.js';
import { startRunner, stopRunner } from './jobs/runner.js';
import { logger } from './lib/logger.js';
import { logProviderWarnings } from './lib/providers/index.js';
import { redis } from './lib/redis.js';
import { registerShutdown } from './lib/shutdown.js';
import { attachRealtime } from './realtime/server.js';

const app = createApp();
const server = http.createServer(app);

// Must exceed nginx's upstream keepalive timeout so the proxy never reuses a socket we've closed.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

const realtime = env.REALTIME_ENABLED ? attachRealtime(server) : null;

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'api listening');
  logProviderWarnings();
  startRunner();
});

registerShutdown('api', [
  () => stopRunner(),
  () => realtime?.close(),
  () => new Promise<void>((resolve) => server.close(() => resolve())),
  () => db.destroy(),
  () => redis.quit(),
]);
