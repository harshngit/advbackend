import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './test-env.js';

/**
 * The deploy must not break production: with NODE_ENV=production and NO file storage settings
 * the server still starts, /health is 200 and storage shows "not_configured".
 * Runs the real server (src/server.ts) in a child process from an empty folder, so no .env is read.
 */
const ROOT = resolve(import.meta.dirname, '..');
const PORT = 4791;

let child: ChildProcess | undefined;
let workDir: string | undefined;
let output = '';

afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((done) => child?.once('exit', done));
    child.kill();
    await exited;
  }
  if (workDir) await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('production start without storage settings', () => {
  it('starts, /health 200 with storage not_configured', async () => {
    workDir = await mkdtemp(join(tmpdir(), 'advo-prod-start-'));
    const keyPath = join(workDir, 'jwt.pem');
    const { privateKey } = generateKeyPairSync('ed25519');
    await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const dummyFile = join(workDir, 'dummy.json');
    await writeFile(dummyFile, '{}');

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(LOCAL_STORAGE_|FILE_|API_BASE_URL|VITEST|TEST_)/.test(key)) delete env[key];
    }
    Object.assign(env, {
      NODE_ENV: 'production',
      PORT: String(PORT),
      LOG_LEVEL: 'warn',
      DATABASE_URL: TEST_DATABASE_URL,
      REDIS_URL: TEST_REDIS_URL,
      JWT_PRIVATE_KEY_PATH: keyPath,
      DATA_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
      HMAC_KEY: 'prod-start-test-hmac-key-0000000000000000',
      PASSWORD_BREACH_CHECK: 'hibp',
      SMS_PRIMARY_PROVIDER: 'msg91',
      MSG91_AUTH_KEY: 'x',
      MSG91_SENDER_ID: 'x',
      MSG91_TEMPLATE_OTP: 'x',
      EMAIL_PROVIDER: 'postmark',
      POSTMARK_SERVER_TOKEN: 'x',
      FCM_PROJECT_ID: 'x',
      FCM_SERVICE_ACCOUNT_PATH: dummyFile,
      GOOGLE_MAPS_API_KEY: 'x',
      APPLE_IAP_ISSUER_ID: 'x',
      APPLE_IAP_KEY_ID: 'x',
      APPLE_IAP_PRIVATE_KEY_PATH: dummyFile,
      APPLE_BUNDLE_ID: 'x',
      APPLE_APP_APPLE_ID: 'x',
      GOOGLE_PLAY_PACKAGE_NAME: 'x',
      GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: dummyFile,
      GOOGLE_OAUTH_CLIENT_IDS: 'x.apps.googleusercontent.com',
    });

    child = spawn(
      process.execPath,
      // One process (no tsx CLI wrapper), so killing it frees the port and the folder.
      [
        '--import',
        pathToFileURL(join(ROOT, 'node_modules/tsx/dist/esm/index.mjs')).href,
        join(ROOT, 'src/server.ts'),
      ],
      { cwd: workDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout?.on('data', (c: Buffer) => (output += c.toString()));
    child.stderr?.on('data', (c: Buffer) => (output += c.toString()));

    let res: Response | undefined;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        res = await fetch(`http://127.0.0.1:${PORT}/health`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    expect(child.exitCode, output).toBeNull();
    expect(res?.status, output).toBe(200);
    const body = (await res!.json()) as { status: string; checks: { storage: unknown } };
    expect(body.status).toBe('ok');
    expect(body.checks.storage).toEqual({ status: 'not_configured' });
    expect(output).toContain('file storage is not configured');
  }, 40_000);
});
