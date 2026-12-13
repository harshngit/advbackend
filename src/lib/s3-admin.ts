import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';

/**
 * Creates buckets on a LOCAL S3-compatible server (RustFS/MinIO) for development and tests.
 * Deliberately independent of config/env.ts so the test global setup can use it.
 * Never used against AWS: production buckets are created and configured by hand.
 */
export async function createLocalBuckets(
  config: { endpoint: string; accessKeyId: string; secretAccessKey: string },
  buckets: string[],
): Promise<void> {
  const clientConfig: S3ClientConfig = {
    // Local servers reject a LocationConstraint; us-east-1 sends none.
    region: 'us-east-1',
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    maxAttempts: 1,
  };
  const client = new S3Client(clientConfig);
  try {
    for (const bucket of buckets) {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
      } catch {
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
      }
    }
  } finally {
    client.destroy();
  }
}
