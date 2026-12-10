import type { Request, Response } from 'express';
import { sendResource } from '../../lib/http.js';
import { getHealth } from './health.service.js';

/** Readiness: checks Postgres and Redis. 503 if either is down (used by the load balancer / monitors). */
export async function readiness(_req: Request, res: Response): Promise<void> {
  const report = await getHealth();
  res.setHeader('Cache-Control', 'no-store');
  sendResource(res, report, report.status === 'ok' ? 200 : 503);
}

/** Liveness: the process is up and the event loop responds. No dependency checks. */
export async function liveness(_req: Request, res: Response): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  sendResource(res, { status: 'ok' });
}
