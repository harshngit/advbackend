import { logger } from './logger.js';

type Cleanup = () => Promise<unknown> | unknown;

const FORCE_EXIT_MS = 15_000;

/**
 * Runs cleanups in order on SIGTERM/SIGINT (docker stop, Ctrl+C), then exits.
 * Also logs unhandled rejections and exits on uncaught exceptions.
 */
export function registerShutdown(name: string, cleanups: Cleanup[]): void {
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, `${name} shutting down`);

    const force = setTimeout(() => {
      logger.error(`${name} did not shut down within ${FORCE_EXIT_MS}ms, forcing exit`);
      process.exit(1);
    }, FORCE_EXIT_MS);
    force.unref();

    for (const cleanup of cleanups) {
      try {
        await cleanup();
      } catch (err) {
        logger.error({ err }, 'cleanup failed during shutdown');
      }
    }
    logger.info(`${name} stopped`);
    process.exit(exitCode);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });
}
