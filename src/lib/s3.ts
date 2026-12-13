import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';

/**
 * Object storage (spec-v1 §1, §12): private buckets, every upload and download through a
 * short-lived presigned URL. AWS S3 in production; any S3-compatible server locally
 * (S3_ENDPOINT + S3_FORCE_PATH_STYLE). With no access key set, the SDK uses the instance role.
 *
 * Encryption at rest is the bucket's default encryption (SSE-S3), configured on the bucket,
 * so uploads don't need an extra signed header.
 */
let client: S3Client | undefined;

export function s3Client(): S3Client {
  client ??= new S3Client({
    region: env.S3_REGION,
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials:
      env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY
        ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY }
        : undefined,
    // Only add checksums we ask for: SDK-default CRC32 headers would break presigned PUTs.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return client;
}

export type BucketKind = 'main' | 'verification';

/** The bucket name for a kind, or undefined when storage isn't configured. */
export function bucketName(kind: BucketKind): string | undefined {
  return kind === 'verification' ? env.S3_VERIFICATION_BUCKET : env.S3_BUCKET;
}

/** Throws 503 when the bucket for this kind isn't configured (e.g. before production setup). */
export function requireBucket(kind: BucketKind): string {
  const bucket = bucketName(kind);
  if (!bucket) throw AppError.serviceUnavailable('File uploads are not available yet.');
  return bucket;
}

/** S3 error names that mean "storage is misconfigured" (credentials, permissions, bucket). */
const MISCONFIGURED = new Set([
  'CredentialsProviderError',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'AccessDenied',
  'NoSuchBucket',
  'InvalidBucketName',
]);

/**
 * Storage misconfiguration (no or wrong credentials, missing bucket) becomes 503
 * SERVICE_UNAVAILABLE for the app instead of a 500, and is logged for the operator.
 * Any other error is passed through unchanged.
 */
export function toStorageError(err: unknown): unknown {
  const name = (err as { name?: string } | null)?.name;
  const message = err instanceof Error ? err.message : '';
  if ((name && MISCONFIGURED.has(name)) || /could not load credentials/i.test(message)) {
    logger.error({ err }, 's3: storage is misconfigured');
    return AppError.serviceUnavailable('File storage is not available right now.');
  }
  return err;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toStorageError(err);
  }
}

/** Hex SHA-256 (what the API accepts) → base64 (what S3 checksum headers use). */
export function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}

export interface PresignedPut {
  url: string;
  /** Headers the app must send with the PUT, exactly as given. */
  headers: Record<string, string>;
  expiresAt: Date;
}

/**
 * Presigned PUT that only accepts exactly these bytes: Content-Type, Content-Length and
 * x-amz-checksum-sha256 are signed, so S3 rejects any other type, size or content.
 */
export async function presignPut(input: {
  bucket: string;
  key: string;
  mime: string;
  sizeBytes: number;
  sha256Hex: string;
  ttlSec?: number;
}): Promise<PresignedPut> {
  const ttlSec = input.ttlSec ?? env.S3_UPLOAD_URL_TTL_SEC;
  const checksum = hexToBase64(input.sha256Hex);
  const url = await guarded(() =>
    getSignedUrl(
      s3Client(),
      new PutObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        ContentType: input.mime,
        ContentLength: input.sizeBytes,
        ChecksumSHA256: checksum,
      }),
      {
        expiresIn: ttlSec,
        signableHeaders: new Set(['content-type', 'content-length']),
        unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
      },
    ),
  );
  return {
    url,
    headers: {
      'Content-Type': input.mime,
      'Content-Length': String(input.sizeBytes),
      'x-amz-checksum-sha256': checksum,
    },
    expiresAt: new Date(Date.now() + ttlSec * 1000),
  };
}

/** Presigned GET. Computed locally (no network call), so it is cheap to call per request. */
export async function presignGet(input: {
  bucket: string;
  key: string;
  ttlSec: number;
}): Promise<{ url: string; expiresAt: Date }> {
  const url = await guarded(() =>
    getSignedUrl(s3Client(), new GetObjectCommand({ Bucket: input.bucket, Key: input.key }), {
      expiresIn: input.ttlSec,
    }),
  );
  return { url, expiresAt: new Date(Date.now() + input.ttlSec * 1000) };
}

export interface ObjectInfo {
  sizeBytes: number;
  mime: string | undefined;
  /** base64, when the server stored one. */
  sha256: string | undefined;
}

/** Object metadata, or null when the object doesn't exist (yet). */
export async function headObject(bucket: string, key: string): Promise<ObjectInfo | null> {
  try {
    const head = await s3Client().send(
      new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' }),
    );
    return {
      sizeBytes: Number(head.ContentLength ?? 0),
      mime: head.ContentType,
      sha256: head.ChecksumSHA256,
    };
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404) return null;
    throw toStorageError(err);
  }
}

/** Deletes an object; deleting a missing object is not an error. */
export async function deleteObject(bucket: string, key: string): Promise<void> {
  await guarded(() => s3Client().send(new DeleteObjectCommand({ Bucket: bucket, Key: key })));
}
