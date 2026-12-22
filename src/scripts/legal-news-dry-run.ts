// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { env } from '../config/env.js';
import { LEGAL_NEWS } from '../config/legal-news.js';
import { db } from '../db/kysely.js';
import { createNewsdataProvider } from '../lib/providers/legal-news-newsdata.js';
import {
  alreadyStored,
  creditsUsedToday,
  dailyCreditCap,
  prepareItem,
  runSearch,
} from '../modules/library/news.import.js';

/**
 * Module 20c dry run: each configured search ONCE against NewsData (≈ 5 credits, counted in the
 * daily credit counter like every other call). Writes nothing else. Prints only counts, titles,
 * publishers and dates; never the key, request URLs, descriptions or image links.
 *   npm run news:dry-run            (local, tsx)
 *   node dist/scripts/legal-news-dry-run.js   (server)
 * Works whatever LEGAL_NEWS_PROVIDER says: it needs only NEWSDATA_API_KEY.
 * Options: --searches=supreme_court,bombay_hc   --titles=10
 */
const args = process.argv.slice(2);
const value = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const bad = args.filter((a) => !/^--(searches=[a-z_,]+|titles=\d{1,2})$/.test(a));

async function main() {
  if (bad.length) {
    console.error(`Unknown options: ${bad.join(' ')}`);
    process.exitCode = 2;
    return;
  }
  if (!env.NEWSDATA_API_KEY) {
    console.error('NEWSDATA_API_KEY is not set: nothing to do.');
    process.exitCode = 2;
    return;
  }
  const wanted = value('searches')?.split(',');
  const searches = LEGAL_NEWS.searches.filter((s) => !wanted || wanted.includes(s.key));
  const titles = Number(value('titles') ?? 10);
  const provider = createNewsdataProvider({ apiKey: env.NEWSDATA_API_KEY });
  console.log(
    `legal news dry run: ${searches.length} search(es), credits today before: ${await creditsUsedToday()} / cap ${dailyCreditCap()}`,
  );
  let credits = 0;
  for (const search of searches) {
    const out = await runSearch(provider, search.q);
    credits += out.credits;
    console.log(`\n== ${search.key}  (q: ${search.q})`);
    if (out.status !== 'ok') {
      console.log(`   ${out.status}${out.status === 'failed' ? `: ${out.error}` : ''}`);
      if (out.status === 'cap_reached' || out.status === 'rate_limited') break;
      continue;
    }
    let wouldInsert = 0;
    let duplicates = 0;
    const skipped: Record<string, number> = {};
    const lines: string[] = [];
    for (const item of out.items) {
      const p = prepareItem(item, search);
      if ('skip' in p) {
        skipped[p.skip] = (skipped[p.skip] ?? 0) + 1;
        continue;
      }
      if (await alreadyStored(provider.name, p.row)) duplicates += 1;
      else wouldInsert += 1;
      if (lines.length < titles) {
        lines.push(
          `   - ${p.row.title}  [${p.row.publisher}, ${p.row.publishedAt.toISOString().slice(0, 10)}, ${p.row.category}]`,
        );
      }
    }
    console.log(
      `   results ${out.items.length}, total ${out.totalResults ?? '?'}, would insert ${wouldInsert}, already stored ${duplicates}, skipped ${JSON.stringify(skipped)}`,
    );
    for (const l of lines) console.log(l);
  }
  console.log(
    `\ncredits used now: ${credits}; credits today: ${await creditsUsedToday()} / cap ${dailyCreditCap()}`,
  );
}

main()
  .catch((err: unknown) => {
    console.error(`dry run failed: ${(err as Error).name}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.destroy();
  });
