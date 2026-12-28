import { env } from '../../../config/env.js';
import { readTokenFile } from '../../courts/sync/ecourtsindia.client.js';
import { fakeResponse } from './fake.js';

/**
 * How a request reaches eCourtsIndia. ONLY gate.ts uses this (a test checks no other module
 * imports it). One attempt per send(); retries, limits and budget live in the gate.
 * The token is read from ECOURTSINDIA_API_KEY_FILE and never logged, returned or put in an error.
 */
export const ECOURTSINDIA_ORIGIN = 'https://webapi.ecourtsindia.com';

export interface TransportRequest {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutSec: number;
}

export interface TransportResponse {
  /** HTTP status; 0 = network error / timeout (never charged). */
  status: number;
  json: unknown;
  /** Raw bytes when the answer is a PDF (FIR PDF). */
  bytes?: Buffer;
  retryAfterSec?: number;
}

export interface CourtTransport {
  readonly name: 'ecourtsindia' | 'log' | 'test';
  send(req: TransportRequest): Promise<TransportResponse>;
}

export function buildUrl(path: string, query?: TransportRequest['query']): string {
  const url = new URL(path, ECOURTSINDIA_ORIGIN);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  return url.toString();
}

function ecourtsTransport(): CourtTransport {
  let token: string | null = null;
  return {
    name: 'ecourtsindia',
    async send(req) {
      if (!env.ECOURTSINDIA_API_KEY_FILE) {
        throw new Error('ECOURTSINDIA_API_KEY_FILE is not set: no court data provider.');
      }
      token ??= readTokenFile(env.ECOURTSINDIA_API_KEY_FILE);
      let res: Response;
      try {
        res = await fetch(buildUrl(req.path, req.query), {
          method: req.method,
          // A redirect could leave the allowlist (and carry the token with it).
          redirect: 'error',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json, application/pdf',
            ...(req.body !== undefined && { 'content-type': 'application/json' }),
          },
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
          signal: AbortSignal.timeout(req.timeoutSec * 1000),
        });
      } catch {
        return { status: 0, json: null };
      }
      const after = Number(res.headers.get('retry-after'));
      const retryAfterSec = Number.isFinite(after) && after > 0 ? after : undefined;
      const type = res.headers.get('content-type') ?? '';
      try {
        if (type.includes('application/pdf')) {
          return { status: res.status, json: null, bytes: Buffer.from(await res.arrayBuffer()) };
        }
        return { status: res.status, json: await res.json().catch(() => null), retryAfterSec };
      } catch {
        return { status: 0, json: null };
      }
    },
  };
}

/** COURT_DATA_PROVIDER=log: made-up answers (no network, nothing charged). */
const logTransport: CourtTransport = {
  name: 'log',
  send: async (req) => fakeResponse(req),
};

let override: CourtTransport | null = null;
let real: CourtTransport | null = null;

/** The transport for the configured provider; null when COURT_DATA_PROVIDER=none. */
export function courtTransport(): CourtTransport | null {
  if (override) return override;
  if (env.COURT_DATA_PROVIDER === 'log') return logTransport;
  if (env.COURT_DATA_PROVIDER === 'ecourtsindia') {
    // Never a real (paid) call from the test suite.
    if (env.NODE_ENV === 'test') throw new Error('ecourtsindia transport refused in tests');
    real ??= ecourtsTransport();
    return real;
  }
  return null;
}

/** Tests only: a mock transport (null = back to the configured one). */
export function setCourtTransportForTests(t: CourtTransport | null): void {
  override = t;
}
