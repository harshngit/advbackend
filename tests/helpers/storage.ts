import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { storagePath } from '../../src/lib/storage.js';
import { TEST_STORAGE_DIR } from '../test-env.js';

/**
 * File links point at API_BASE_URL (http://api.test in tests), so they're replayed in-process
 * through supertest.
 */
export interface BytesResponse {
  status: number;
  ok: boolean;
  body: Buffer;
  headers: Record<string, string>;
}

export const pathOf = (url: string) => {
  const u = new URL(url);
  return u.pathname + u.search;
};

type ParserCallback = (err: Error | null, body: unknown) => void;

/** supertest/superagent parser that keeps the raw bytes. */
export const binaryParser = (res: unknown, cb: ParserCallback) => {
  const stream = res as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  stream.on('end', () => cb(null, Buffer.concat(chunks)));
};

const asBytes = (res: request.Response, body: Buffer): BytesResponse => ({
  status: res.status,
  ok: res.status >= 200 && res.status < 300,
  body,
  headers: res.headers as Record<string, string>,
});

/** PUT like the app: the returned headers (supertest sets Content-Length itself). */
export async function putBytes(
  app: Express,
  url: string,
  headers: Record<string, string>,
  bytes: Buffer,
): Promise<BytesResponse> {
  const h = { ...headers };
  delete h['Content-Length'];
  const res = await request(app).put(pathOf(url)).set(h).send(bytes);
  return asBytes(res, Buffer.from(res.text ?? ''));
}

export async function getBytes(
  app: Express,
  url: string,
  headers: Record<string, string> = {},
): Promise<BytesResponse> {
  const res = await request(app).get(pathOf(url)).set(headers).buffer(true).parse(binaryParser);
  return asBytes(res, Buffer.isBuffer(res.body) ? res.body : Buffer.alloc(0));
}

export const storedPath = (row: { bucket: string; key: string }) =>
  storagePath(TEST_STORAGE_DIR, row);

/** Writes bytes straight into storage, bypassing the API (to simulate a changed file). */
export async function writeRawObject(row: { bucket: string; key: string }, bytes: Buffer) {
  const path = storedPath(row);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}

export async function objectExists(row: { bucket: string; key: string }): Promise<boolean> {
  return stat(storedPath(row)).then(
    () => true,
    () => false,
  );
}
