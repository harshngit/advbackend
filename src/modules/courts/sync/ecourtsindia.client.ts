import { readFileSync } from 'node:fs';

/**
 * eCourtsIndia partner API, court-structure endpoints ONLY (free, "No billing, metadata only").
 * Everything else on that API costs credits, so the allowlist is hard: any other path, method,
 * host or query string throws BEFORE a request is made. Never log the token or the headers.
 */
export const ECOURTSINDIA_BASE_URL = 'https://webapi.ecourtsindia.com';
const ROOT = '/api/partner/causelist/court-structure';
const SEG = '[A-Za-z0-9_-]{1,40}';

const ALLOWED_PATHS: readonly RegExp[] = [
  new RegExp(`^${ROOT}/states$`),
  new RegExp(`^${ROOT}/states/${SEG}/districts$`),
  new RegExp(`^${ROOT}/states/${SEG}/districts/${SEG}/complexes$`),
  new RegExp(`^${ROOT}/states/${SEG}/districts/${SEG}/complexes/${SEG}/courts$`),
];

export class EcourtsPathBlockedError extends Error {
  constructor() {
    super('eCourtsIndia: path is not on the free court-structure allowlist; request refused.');
    this.name = 'EcourtsPathBlockedError';
  }
}

export class EcourtsApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`eCourtsIndia: HTTP ${status} for ${path}`);
    this.name = 'EcourtsApiError';
  }
}

export function assertAllowedPath(path: string): void {
  if (!ALLOWED_PATHS.some((re) => re.test(path))) throw new EcourtsPathBlockedError();
}

export const structurePaths = {
  states: () => `${ROOT}/states`,
  districts: (state: string) => `${ROOT}/states/${state}/districts`,
  complexes: (state: string, district: string) =>
    `${ROOT}/states/${state}/districts/${district}/complexes`,
  courts: (state: string, district: string, complex: string) =>
    `${ROOT}/states/${state}/districts/${district}/complexes/${complex}/courts`,
};

/** The token from a file outside the repo. The error never contains the file's content. */
export function readTokenFile(path: string): string {
  const token = readFileSync(path, 'utf8').trim();
  if (!/^\S{20,200}$/.test(token)) {
    throw new Error('eCourtsIndia: the token file must hold one token on one line.');
  }
  return token;
}

export interface EcourtsClientOptions {
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Smallest gap between two requests (500 ms = at most 2 a second). */
  minGapMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
}

export interface EcourtsClient {
  get(path: string): Promise<unknown>;
  /** Requests sent so far, retries included. */
  readonly requests: number;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

/** One request at a time, rate-limited; 429 / 5xx / network errors are retried with backoff. */
export function createEcourtsClient(options: EcourtsClientOptions): EcourtsClient {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? wait;
  const now = options.now ?? Date.now;
  const minGap = options.minGapMs ?? 500;
  const maxRetries = options.maxRetries ?? 5;
  let nextAt = 0;
  let requests = 0;
  let queue: Promise<unknown> = Promise.resolve();

  async function send(path: string): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const gap = nextAt - now();
      if (gap > 0) await sleep(gap);
      nextAt = now() + minGap;
      requests += 1;
      let res: Response | null = null;
      try {
        res = await doFetch(`${ECOURTSINDIA_BASE_URL}${path}`, {
          method: 'GET',
          // A redirect could lead off the allowlist (and carry the token with it).
          redirect: 'error',
          headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
          signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
        });
        if (res.ok) return await res.json();
      } catch {
        res = null; // network error, timeout or a broken body: retry
      }
      const retryable = res === null || res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= maxRetries) throw new EcourtsApiError(res?.status ?? 0, path);
      const after = Number(res?.headers.get('retry-after'));
      const backoff = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** attempt);
      await sleep(
        Number.isFinite(after) && after > 0 ? Math.min(after * 1000, MAX_BACKOFF_MS) : backoff,
      );
    }
  }

  return {
    get requests() {
      return requests;
    },
    async get(path) {
      assertAllowedPath(path); // before anything is queued or sent
      const run = queue.then(() => send(path));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
