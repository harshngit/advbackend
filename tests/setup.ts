import { afterAll } from 'vitest';
import { db } from '../src/db/kysely.js';
import { redis } from '../src/lib/redis.js';

// Each test file runs in its own worker; release its connections so the worker can exit.
afterAll(async () => {
  await db.destroy();
  redis.disconnect();
});
