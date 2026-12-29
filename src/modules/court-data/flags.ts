import { env } from '../../config/env.js';

/**
 * Module 17 feature flags (COURT_ORDER_AI, COURT_FIR_PDF in .env; both off by default). Read
 * through here so tests can switch them (the env object is frozen).
 */
const overrides: { orderAi?: boolean; firPdf?: boolean } = {};

export const courtFlags = {
  orderAi: () => overrides.orderAi ?? env.COURT_ORDER_AI,
  firPdf: () => overrides.firPdf ?? env.COURT_FIR_PDF,
};

/** Tests only. undefined = back to .env. */
export function setCourtFlagsForTests(f: { orderAi?: boolean; firPdf?: boolean }): void {
  if ('orderAi' in f) overrides.orderAi = f.orderAi;
  if ('firPdf' in f) overrides.firPdf = f.firPdf;
}
