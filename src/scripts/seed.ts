import dotenv from 'dotenv';
import { runSeeds } from '../db/seeder.js';

dotenv.config({ quiet: true });

const log = {
  info: (m: string) => console.log(`[seed] ${m}`),
  warn: (m: string) => console.warn(`[seed] WARN ${m}`),
};

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  await runSeeds(url, { log });
}

main().catch((err: Error) => {
  console.error(`[seed] ${err.message}`);
  process.exit(1);
});
