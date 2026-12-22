import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import { createNewsdataProvider } from './legal-news-newsdata.js';
import type { LegalNewsProvider } from './legal-news.types.js';

export * from './legal-news.types.js';

export const noneNewsProvider: LegalNewsProvider = {
  name: 'none',
  search: async () => ({ items: [], totalResults: 0 }),
};

let current: LegalNewsProvider | null = null;

export function legalNewsProvider(): LegalNewsProvider {
  if (current) return current;
  if (env.LEGAL_NEWS_PROVIDER === 'newsdata') {
    if (!env.NEWSDATA_API_KEY) {
      logger.warn(
        'LEGAL_NEWS_PROVIDER=newsdata but NEWSDATA_API_KEY is missing: news import is off',
      );
      current = noneNewsProvider;
    } else {
      current = createNewsdataProvider({ apiKey: env.NEWSDATA_API_KEY });
    }
  } else {
    current = noneNewsProvider;
  }
  return current;
}

/** Tests only. */
export function setLegalNewsProviderForTests(provider: LegalNewsProvider | null): void {
  current = provider;
}
