import { Redis, type RedisOptions } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/** Creates a named Redis connection. BullMQ and Socket.io adapters need their own connections. */
export function createRedis(name: string, options: RedisOptions = {}): Redis {
  const client = new Redis(env.REDIS_URL, { connectionName: name, ...options });
  client.on('error', (err) => logger.error({ err, redis: name }, 'redis connection error'));
  return client;
}

/** Shared connection for caching, throttles and rate limiting. */
export const redis = createRedis('advocatesos:main');

/** Options BullMQ requires on its connections (blocking commands must not be retried). */
export const bullConnectionOptions: RedisOptions = { maxRetriesPerRequest: null };
