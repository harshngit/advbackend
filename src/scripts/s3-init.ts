import dotenv from 'dotenv';
import { createLocalBuckets } from '../lib/s3-admin.js';

/**
 * `npm run s3:init`: creates S3_BUCKET and S3_VERIFICATION_BUCKET on the local S3 server from
 * docker-compose (service `s3`). Refuses to run without S3_ENDPOINT, so it never touches AWS.
 */
dotenv.config({ quiet: true });

async function main(): Promise<void> {
  const endpoint = process.env.S3_ENDPOINT?.trim();
  if (!endpoint)
    throw new Error('S3_ENDPOINT is not set; this script is for the local S3 server only');
  const buckets = [process.env.S3_BUCKET, process.env.S3_VERIFICATION_BUCKET]
    .map((b) => b?.trim())
    .filter((b): b is string => Boolean(b));
  if (buckets.length === 0) throw new Error('Set S3_BUCKET and S3_VERIFICATION_BUCKET');

  await createLocalBuckets(
    {
      endpoint,
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    },
    buckets,
  );
  console.log(`[s3:init] ready: ${buckets.join(', ')} on ${endpoint}`);
}

main().catch((err: Error) => {
  console.error(`[s3:init] ${err.message}`);
  process.exit(1);
});
