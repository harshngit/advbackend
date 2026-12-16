import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { redis } from '../../lib/redis.js';

const app = createApp();

describe('GET /health', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 200 with database and redis up', async () => {
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      status: 'ok',
      checks: { database: { status: 'up' }, redis: { status: 'up' } },
      // No Firebase keys in tests: log provider, a warning only (still 200).
      notifications: { push: { provider: 'log' } },
    });
    expect(typeof res.body.uptimeSec).toBe('number');
  });

  it('returns 503 when a dependency is down', async () => {
    vi.spyOn(redis, 'ping').mockRejectedValueOnce(new Error('connection refused'));

    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.redis).toMatchObject({ status: 'down' });
    // The dependency's error text is internal: hidden unless EXPOSE_ERROR_DETAILS=true.
    expect(res.body.checks.redis).not.toHaveProperty('error');
    expect(res.body.checks.database.status).toBe('up');
  });
});

describe('GET /health/live', () => {
  it('returns 200 without touching dependencies', async () => {
    const ping = vi.spyOn(redis, 'ping');

    const res = await request(app).get('/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(ping).not.toHaveBeenCalled();
  });
});
