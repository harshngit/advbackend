import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  type RouteConfig,
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { ADV_STATUSES } from '../lib/jwt.js';
import * as adminSchemas from '../modules/admin-auth/admin-auth.schemas.js';
import * as adminReviewSchemas from '../modules/admin/admin.schemas.js';
import * as advocatesSchemas from '../modules/advocates/advocates.schemas.js';
import * as nearbySchemas from '../modules/advocates/nearby.schemas.js';
import * as blocksSchemas from '../modules/blocks/blocks.schemas.js';
import * as s from '../modules/auth/auth.schemas.js';
import * as casesSchemas from '../modules/cases/cases.schemas.js';
import * as courtsAdminSchemas from '../modules/courts/courts.admin.schemas.js';
import * as courtRequestSchemas from '../modules/courts/court-requests.schemas.js';
import * as courtsSchemas from '../modules/courts/courts.schemas.js';
import * as diarySchemas from '../modules/diary/diary.schemas.js';
import * as digitalIdSchemas from '../modules/digital-id/digital-id.schemas.js';
import { COUNCIL_CODES, PRACTICE_AREAS } from '../modules/enrolment/enrolment.config.js';
import * as documentsSchemas from '../modules/documents/documents.schemas.js';
import * as enrolSchemas from '../modules/enrolment/enrolment.schemas.js';
import * as filesSchemas from '../modules/files/files.schemas.js';
import * as careersSchemas from '../modules/careers/careers.schemas.js';
import * as chatSchemas from '../modules/chat/chat.schemas.js';
import * as feedSchemas from '../modules/feed/feed.schemas.js';
import * as networkSchemas from '../modules/network/network.schemas.js';
import * as proxySchemas from '../modules/proxy/proxy.schemas.js';
import * as clientSchemas from '../modules/client/client.schemas.js';
import * as consultationsSchemas from '../modules/consultations/consultations.schemas.js';
import * as leadsSchemas from '../modules/leads/leads.schemas.js';
import * as notesSchemas from '../modules/my-notes/notes.schemas.js';
import * as limitationSchemas from '../modules/limitation/limitation.schemas.js';
import * as meSchemas from '../modules/me/me.schemas.js';
import * as notifAdmin from '../modules/notifications/notifications.admin.js';
import * as notifSchemas from '../modules/notifications/notifications.schemas.js';
import * as creditsSchemas from '../modules/credits/credits.schemas.js';
import * as plansSchemas from '../modules/billing/plans.schemas.js';
import * as openReqSchemas from '../modules/open-requests/open-requests.schemas.js';
import * as barDirSchemas from '../modules/bar-directory/bar-directory.schemas.js';
import * as librarySchemas from '../modules/library/library.schemas.js';
import * as newsSchemas from '../modules/library/news.routes.js';
import * as reportsSchemas from '../modules/reports/reports.schemas.js';
import * as sosSchemas from '../modules/sos/sos.schemas.js';
import * as courtDataSchemas from '../modules/court-data/court-data.schemas.js';
import * as websiteSchemas from '../modules/website/website.schemas.js';
import * as courtDataAdmin from '../modules/court-data/court-data.admin.js';
import { todayQuery as listingsQuery } from '../modules/court-data/listings.js';
import * as liveStreams from '../modules/court-data/live-streams.js';
import * as streamDiscovery from '../modules/court-data/stream-discovery.js';
import * as liveLinks from '../modules/court-data/live-links.js';
import * as courtSearch from '../modules/court-data/search.js';
import * as courtJudges from '../modules/court-data/judges.js';
import * as courtActs from '../modules/court-data/acts.js';
import * as orderAi from '../modules/court-data/order-ai.js';
import * as fir from '../modules/court-data/fir.js';

extendZodWithOpenApi(z);

/**
 * OpenAPI spec served at /docs. Request schemas are the same Zod schemas the routes validate with,
 * so they cannot drift; response schemas mirror the service return types and must be kept in step.
 * When a module adds routes, register them here.
 */
const registry = new OpenAPIRegistry();

const bearerAuth = registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});
const secured = [{ [bearerAuth.name]: [] }];

// ---------------------------------------------------------------------------
// Shared response schemas
// ---------------------------------------------------------------------------
const ErrorBody = registry.register(
  'Error',
  z.object({
    error: z.object({
      code: z.string().openapi({ example: 'VALIDATION_FAILED' }),
      message: z.string(),
      details: z.record(z.unknown()).optional(),
      requestId: z.string(),
    }),
  }),
);

const AuthUser = registry.register(
  'AuthUser',
  z.object({
    id: z.string().uuid(),
    role: s.role,
    fullName: z.string().nullable(),
    email: z.string().nullable(),
    emailVerified: z.boolean(),
    phone: z.string().nullable(),
    phoneVerified: z.boolean(),
    advocateStatus: z.enum(ADV_STATUSES).nullable(),
    premium: z.boolean(),
    avatarUrl: z
      .string()
      .nullable()
      .openapi({
        description:
          'Signed link to the profile photo (expiry rounded to the hour, at least 1 hour left); null when none is set. ' +
          'Do not store it: get a fresh one from GET /v1/me.',
      }),
    languages: z.array(z.string()),
    city: z.string().nullable(),
    bio: z.string().nullable().openapi({
      description:
        'Advocate "About" text, plain text with line breaks (max 500 characters). Always null for clients.',
    }),
  }),
);

const AuthResult = registry.register(
  'AuthResult',
  z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    expiresIn: z.number().int().openapi({ description: 'Access token lifetime in seconds.' }),
    isNewUser: z.boolean(),
    next: z.enum(['enrolment', 'permissions', 'home']),
    user: AuthUser,
  }),
);

const TokenPair = registry.register(
  'TokenPair',
  z.object({ accessToken: z.string(), refreshToken: z.string(), expiresIn: z.number().int() }),
);

const Session = registry.register(
  'Session',
  z.object({
    id: z.string().uuid(),
    deviceId: z.string(),
    platform: z.enum(['android', 'ios']),
    model: z.string().nullable(),
    appVersion: z.string().nullable(),
    lastSeenAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    current: z.boolean(),
  }),
);

const Device = registry.register(
  'Device',
  z.object({
    sessionId: z.string().uuid(),
    deviceId: z.string(),
    platform: z.enum(['android', 'ios']),
    model: z.string().nullable(),
    appVersion: z.string().nullable(),
    hasPushToken: z.boolean(),
    criticalAlertsGranted: z.boolean(),
    locationPermission: z.enum(['denied', 'while_in_use', 'always']).nullable(),
    lastSeenAt: z.string().datetime(),
  }),
);

const HealthBody = z.object({
  status: z.enum(['ok', 'degraded']),
  uptimeSec: z.number(),
  timestamp: z.string().datetime(),
  checks: z
    .record(
      z.object({
        status: z.string(),
        latencyMs: z.number().optional(),
        freeBytes: z.number().optional(),
      }),
    )
    .openapi({
      description:
        'database, redis, storage. storage.status: up | low (uploads refused) | down | not_configured; ' +
        'only down makes /health 503.',
    }),
  notifications: z
    .object({
      push: z.object({ provider: z.enum(['log', 'fcm']), warning: z.string().optional() }),
    })
    .openapi({
      description:
        'Push provider in use. `log` (no Firebase keys) = pushes are recorded, not sent: a warning only, never 503.',
    }),
  realtime: z.object({ enabled: z.boolean(), connections: z.number().int() }).openapi({
    description: 'Socket.IO gateway at /v1/realtime: attached + sockets on this process.',
  }),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const errors = (...codes: number[]): RouteConfig['responses'] => {
  const text: Record<number, string> = {
    400: 'Validation failed',
    401: 'Missing or invalid credentials / access token',
    402: 'Plan limit reached (PLAN_LIMIT_REACHED)',
    403: 'Account suspended or not allowed',
    404: 'Not found',
    409: 'Conflict',
    422: 'Business rule violated',
    429: 'Rate limited (see Retry-After)',
  };
  return Object.fromEntries(codes.map((c) => [c, json(ErrorBody, text[c] ?? 'Error')]));
};
const idempotencyHeader = {
  headers: z.object({
    'Idempotency-Key': z
      .string()
      .optional()
      .openapi({ description: 'Optional; a UUID. Replays the first response for 24 h.' }),
  }),
};
const body = <T extends z.ZodTypeAny>(schema: T) => ({
  body: { content: { 'application/json': { schema } } },
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
registry.registerPath({
  method: 'get',
  path: '/health',
  tags: ['Health'],
  summary: 'Readiness: checks database and Redis',
  responses: { 200: json(HealthBody, 'Healthy'), 503: json(HealthBody, 'A dependency is down') },
});
registry.registerPath({
  method: 'get',
  path: '/health/live',
  tags: ['Health'],
  summary: 'Liveness: the process is up',
  responses: { 200: { description: 'Alive' } },
});

registry.registerPath({
  method: 'post',
  path: '/v1/auth/google',
  tags: ['Auth'],
  summary: 'Sign in or sign up with a Google ID token',
  request: body(s.googleBody),
  responses: {
    200: json(AuthResult, 'Signed in'),
    201: json(AuthResult, 'Account created'),
    ...errors(400, 401, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/auth/signup',
  tags: ['Auth'],
  summary: 'Create an account with name, email, 10-digit phone and password',
  description:
    'Email and phone must both be unused. `phone` is exactly 10 digits starting 6-9 ' +
    '(e.g. 9876543210); it is returned as +919876543210. No email / phone verification yet.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: s.signupBody,
          example: {
            fullName: 'Test User',
            email: 'testuser1@example.com',
            phone: '9876543210',
            password: 'MyStrongPass@2026',
            role: 'client',
            device: { deviceId: 'swagger-device-001', platform: 'android' },
          },
        },
      },
    },
  },
  responses: {
    201: json(AuthResult, 'Account created'),
    409: json(ErrorBody, 'ACCOUNT_EXISTS (email taken) or PHONE_IN_USE (phone taken)'),
    ...errors(400, 422, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/auth/login',
  tags: ['Auth'],
  summary: 'Log in with email OR 10-digit phone number, and password',
  request: {
    body: {
      content: {
        'application/json': {
          schema: s.loginBody,
          example: {
            identifier: '9876543210',
            password: 'MyStrongPass@2026',
            device: { deviceId: 'swagger-device-001', platform: 'android' },
          },
        },
      },
    },
  },
  responses: { 200: json(AuthResult, 'Logged in'), ...errors(400, 401, 403, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/auth/password/forgot',
  tags: ['Auth'],
  summary: 'Step 1 of reset: does an account exist for this email / phone?',
  description:
    'Yes → 200 with a `resetToken` (valid 10 minutes); the app then shows the new-password ' +
    'screen. No → 404 ACCOUNT_NOT_FOUND. No email or SMS is sent.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: s.forgotPasswordBody,
          example: { identifier: 'testuser1@example.com' },
        },
      },
    },
  },
  responses: {
    200: json(
      z.object({
        accountFound: z.literal(true),
        resetToken: z.string(),
        expiresAt: z.string().datetime(),
      }),
      'Account found',
    ),
    404: json(ErrorBody, 'ACCOUNT_NOT_FOUND'),
    ...errors(400, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/auth/password/reset',
  tags: ['Auth'],
  summary: 'Step 2 of reset: set the new password (signs out every device; then log in)',
  description:
    'Replace the example `resetToken` with the one returned by /v1/auth/password/forgot ' +
    '(valid 10 minutes, single use; only the newest one works). Password: at least 8 characters.',
  request: {
    body: {
      content: {
        'application/json': {
          schema: s.resetPasswordBody,
          example: {
            resetToken: 'REPLACE_WITH_resetToken_FROM_STEP_1',
            newPassword: 'MyNewPass@2026',
          },
        },
      },
    },
  },
  responses: { 204: { description: 'Password changed' }, ...errors(400, 422, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/auth/refresh',
  tags: ['Auth'],
  summary: 'Exchange a refresh token for a new token pair (rotates the refresh token)',
  request: body(s.refreshBody),
  responses: { 200: json(TokenPair, 'New tokens'), ...errors(400, 401, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/auth/logout',
  tags: ['Auth'],
  summary: 'Revoke the session that owns this refresh token',
  request: body(s.refreshBody),
  responses: { 204: { description: 'Logged out' }, ...errors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/auth/sessions',
  tags: ['Sessions'],
  summary: "List the signed-in user's active sessions",
  security: secured,
  responses: {
    200: json(z.object({ items: z.array(Session), nextCursor: z.string().nullable() }), 'Sessions'),
    ...errors(401),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/auth/sessions/{id}',
  tags: ['Sessions'],
  summary: 'Revoke one session',
  security: secured,
  request: { params: s.sessionParams },
  responses: { 204: { description: 'Revoked' }, ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/me',
  tags: ['Account'],
  summary: 'Request deletion of the signed-in account',
  security: secured,
  request: body(s.deleteMeBody),
  responses: { 202: { description: 'Deletion requested' }, ...errors(400, 401) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/me/devices/{deviceId}',
  tags: ['Account'],
  summary: "Update this device's push token and permissions",
  security: secured,
  request: { params: s.deviceParams, ...body(s.updateDeviceBody) },
  responses: { 200: json(Device, 'Updated device'), ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/.well-known/jwks.json',
  tags: ['Public'],
  summary: 'Public keys for verifying access tokens',
  responses: { 200: { description: 'JWK set' } },
});
registry.registerPath({
  method: 'get',
  path: '/v1/public/jwks.json',
  tags: ['Public'],
  summary: 'Same public keys as /.well-known/jwks.json, under the /v1 prefix',
  responses: { 200: { description: 'JWK set' } },
});

const MeResponse = registry.register(
  'MeResponse',
  z.object({
    user: AuthUser,
    counts: z.object({
      unreadChat: z.number().int().openapi({
        description: 'Chat threads with messages from others newer than your read marker',
      }),
      notifications: z.number().int().openapi({ description: 'Unread notifications' }),
      newLeads: z.number().int().openapi({ description: 'Always 0 until the Leads module' }),
      clientRequests: z
        .number()
        .int()
        .openapi({ description: 'Advocates: pending consultation requests. Clients: 0' }),
    }),
    storage: z.object({
      bytesUsed: z.number().int(),
      quotaBytes: z.number().int().openapi({ description: '5 GB, or 50 GB with Premium' }),
    }),
  }),
);
registry.registerPath({
  method: 'get',
  path: '/v1/me',
  tags: ['Account'],
  summary: 'Current account, badge counts and storage (call on app start)',
  security: secured,
  responses: { 200: json(MeResponse, 'Account'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/me',
  tags: ['Account'],
  summary: 'Edit fullName, languages, city, avatarFileId, bio (email, phone, role etc. are locked)',
  description:
    'Send at least one field. Any other field returns 400 VALIDATION_FAILED naming it. ' +
    "`avatarFileId`: a completed upload with purpose `avatar` owned by you (someone else's or " +
    'unknown id → 404, not completed → 409 UPLOAD_NOT_COMPLETE); `null` removes the photo. ' +
    '`bio` (advocates only; a client gets 403 FORBIDDEN): plain text, trimmed, control characters ' +
    'removed except line breaks, 3+ line breaks in a row become 2, max 500 characters (else 400 ' +
    'with path `bio`); `null` or `""` clears it. ' +
    'Returns the same body as GET /v1/me.',
  security: secured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: meSchemas.patchMeBody,
          example: { fullName: 'Shivam Wadkar', languages: ['English', 'Marathi'], city: 'Pune' },
        },
      },
    },
  },
  responses: { 200: json(MeResponse, 'Updated account'), ...errors(400, 401, 403, 404, 409) },
});

// ---------------------------------------------------------------------------
// Files (Module 2): uploads to the server's disk through signed links
// ---------------------------------------------------------------------------
const UploadTicket = registry.register(
  'UploadTicket',
  z.object({
    fileId: z.string().uuid(),
    uploadUrl: z.string().url().openapi({
      description:
        'PUT the raw file bytes here: our own PUT /v1/files/{id}/content?token=… (the token is the credential; no bearer token).',
    }),
    method: z.literal('PUT'),
    headers: z.record(z.string()).openapi({
      description: 'Send exactly these headers with the PUT (Content-Type, Content-Length).',
    }),
    expiresAt: z
      .string()
      .datetime()
      .openapi({ description: 'uploadUrl stops working after this (10 min).' }),
  }),
);
const FileBody = registry.register(
  'File',
  z.object({
    id: z.string().uuid(),
    purpose: z.enum(filesSchemas.createUploadBody.shape.purpose.options),
    mime: z.string(),
    sizeBytes: z.number().int(),
    sha256: z.string().nullable(),
    durationSec: z.number().int().nullable(),
    uploadStatus: z.enum(['pending', 'uploaded']),
    scanStatus: z.enum(['pending', 'clean', 'infected']),
    createdAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
  }),
);
const filesDescription =
  'Flow: 1) POST /v1/files/uploads → 2) PUT the bytes to uploadUrl with the returned headers → ' +
  '3) POST /v1/files/{id}/complete → 4) send fileId to the feature route (e.g. PATCH /v1/me).';

registry.registerPath({
  method: 'post',
  path: '/v1/files/uploads',
  tags: ['Files'],
  summary: 'Step 1: get a signed upload URL',
  description:
    filesDescription +
    ' Limits per purpose: avatar images 5 MB; verification images/PDF 10 MB; resume PDF/DOCX 10 MB; ' +
    'document, chat, broadcast images/PDF/DOCX 25 MB; post_media images 25 MB, MP4/MOV 100 MB (Premium); ' +
    'note_voice and chat_voice audio 15 MB with durationSec 1-600. feed_video: video/mp4 only, 50 MB, ' +
    'durationSec 1-60 (advocates; plan videoPostsPerMonth, else 402 PLAN_LIMIT_REACHED; low server disk → ' +
    '503 STORAGE_TEMPORARILY_UNAVAILABLE); feed_video_thumb: JPEG/PNG/WebP 5 MB. ' +
    'SOS message (clients + advocates, encrypted, not counted in storage): sos_audio 25 MB; sos_image JPEG/PNG/WebP/HEIC 15 MB ' +
    '(GPS / device metadata blanked on upload; a file that is not a real image → 422 IMAGE_INVALID on the PUT); ' +
    'sos_video MP4/MOV/3GP 100 MB, any length (low server disk → 507 SOS_MEDIA_STORAGE_LOW); sos_video_thumb JPEG/PNG/WebP 5 MB. ' +
    'report and act are system-only (403). ' +
    'sha256 = hex SHA-256 of the file. Accepts Idempotency-Key.',
  security: secured,
  request: {
    headers: z.object({
      'Idempotency-Key': z
        .string()
        .optional()
        .openapi({ description: 'Optional; a UUID. Replays the first response for 24 h.' }),
    }),
    body: {
      content: {
        'application/json': {
          schema: filesSchemas.createUploadBody,
          example: {
            purpose: 'avatar',
            mime: 'image/jpeg',
            sizeBytes: 182044,
            sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          },
        },
      },
    },
  },
  responses: {
    402: json(ErrorBody, 'Plan limit reached (PLAN_LIMIT_REACHED)'),
    507: json(ErrorBody, 'SOS_MEDIA_STORAGE_LOW: sos_video refused while the server disk is low'),
    201: json(UploadTicket, 'Upload URL issued'),
    403: json(ErrorBody, 'FORBIDDEN (role / system purpose) or PREMIUM_REQUIRED (video)'),
    409: json(ErrorBody, 'IDEMPOTENCY_IN_PROGRESS'),
    422: json(
      ErrorBody,
      'STORAGE_QUOTA_EXCEEDED (details: bytesUsed, quotaBytes) or IDEMPOTENCY_KEY_REUSED',
    ),
    503: json(
      ErrorBody,
      'STORAGE_UNAVAILABLE: storage not configured, disk almost full, or encryption key missing',
    ),
    ...errors(400, 401, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/files/{id}/complete',
  tags: ['Files'],
  summary: 'Step 3: confirm the upload after the PUT',
  description:
    'Checks the object in storage matches the declared size, type and checksum and counts it ' +
    'toward your storage. Calling it again returns the same file.',
  security: secured,
  request: { params: filesSchemas.fileParams },
  responses: {
    200: json(FileBody, 'File uploaded'),
    409: json(ErrorBody, 'UPLOAD_NOT_FOUND: nothing was PUT yet'),
    422: json(ErrorBody, 'UPLOAD_MISMATCH (start again) or STORAGE_QUOTA_EXCEEDED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/files/{id}/url',
  tags: ['Files'],
  summary: 'Short-lived download link (5 min; avatars 1 hour)',
  description: 'Your own files; avatars can be read by any signed-in user. Others get 404.',
  security: secured,
  request: { params: filesSchemas.fileParams },
  responses: {
    200: json(
      z.object({ url: z.string().url(), expiresAt: z.string().datetime() }),
      'Download link',
    ),
    403: json(ErrorBody, 'FILE_INFECTED'),
    409: json(ErrorBody, 'UPLOAD_NOT_COMPLETE'),
    ...errors(400, 401, 404),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/files/{id}',
  tags: ['Files'],
  summary: 'Delete one of your files that is not used anywhere',
  description:
    'Frees its storage. A file still in use (avatar, document, message, ...) → 409 FILE_IN_USE.',
  security: secured,
  request: { params: filesSchemas.fileParams },
  responses: {
    204: { description: 'Deleted' },
    409: json(ErrorBody, 'FILE_IN_USE'),
    ...errors(400, 401, 403, 404),
  },
});

const contentRequest = {
  params: filesSchemas.fileParams,
  query: filesSchemas.contentQuery,
};
registry.registerPath({
  method: 'put',
  path: '/v1/files/{id}/content',
  tags: ['Files'],
  summary: 'Step 2: upload the raw bytes to the signed uploadUrl',
  description:
    'Use the exact uploadUrl and headers from POST /v1/files/uploads. No Authorization header: the ' +
    'signed token is the credential (valid 10 min). Body = the file bytes (not JSON, not multipart). ' +
    'The server checks size and SHA-256 while streaming. Can be retried until /complete.',
  request: {
    ...contentRequest,
    body: {
      content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } },
    },
  },
  responses: {
    200: { description: 'Stored' },
    400: json(ErrorBody, 'Content-Type or Content-Length differs from what was declared'),
    403: json(ErrorBody, 'LINK_INVALID: token expired, tampered or for another file'),
    404: json(ErrorBody, 'File not found'),
    409: json(ErrorBody, 'UPLOAD_ALREADY_COMPLETE'),
    413: json(ErrorBody, 'PAYLOAD_TOO_LARGE: more bytes than declared'),
    422: json(ErrorBody, 'UPLOAD_MISMATCH: size or SHA-256 differs'),
    503: json(ErrorBody, 'STORAGE_UNAVAILABLE'),
    ...errors(429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/files/{id}/content',
  tags: ['Files'],
  summary: 'Download through a signed link',
  description:
    'The url from GET /v1/files/{id}/url or user.avatarUrl. Supports Range requests (206), except ' +
    'for encrypted verification documents.',
  request: contentRequest,
  responses: {
    200: { description: 'File bytes' },
    206: { description: 'Partial content (Range)' },
    403: json(ErrorBody, 'LINK_INVALID or FILE_INFECTED'),
    404: json(ErrorBody, 'File not found'),
    416: { description: 'Range not satisfiable' },
    500: json(ErrorBody, 'FILE_INTEGRITY_FAILED: an encrypted file failed its integrity check'),
    503: json(ErrorBody, 'STORAGE_UNAVAILABLE'),
    ...errors(429),
  },
});

// ---------------------------------------------------------------------------
// Advocate enrolment (verification) and courts
// ---------------------------------------------------------------------------
const Verification = registry.register(
  'Verification',
  z.object({
    status: z.enum(ADV_STATUSES).openapi({ description: 'Same value as user.advocateStatus.' }),
    submissionStatus: z
      .enum(['draft', 'submitted', 'in_review', 'approved', 'rejected'])
      .nullable()
      .openapi({
        description: 'Status of the current (or latest) submission; null before any step is saved.',
      }),
    completedSteps: z.number().int().min(0).max(4),
    totalSteps: z.literal(4),
    steps: z.object({
      photo: z.object({ complete: z.boolean(), fileId: z.string().uuid().nullable() }),
      details: z.object({
        complete: z.boolean(),
        rollName: z.string().nullable(),
        stateBarCouncil: z.enum(COUNCIL_CODES).nullable(),
        enrolmentNo: z
          .string()
          .nullable()
          .openapi({ description: 'Normalised, e.g. MAH/1234/2015.' }),
        enrolmentYear: z.number().int().nullable(),
        primaryCourtId: z.string().uuid().nullable(),
        barAssociation: z.string().nullable(),
        practiceAreas: z.array(z.enum(PRACTICE_AREAS)).nullable(),
      }),
      certificate: z.object({ complete: z.boolean(), fileId: z.string().uuid().nullable() }),
      idCard: z.object({
        complete: z.boolean(),
        frontFileId: z.string().uuid().nullable(),
        backFileId: z.string().uuid().nullable(),
      }),
    }),
    submittedAt: z.string().datetime().nullable(),
    reviewedAt: z.string().datetime().nullable(),
    rejectReason: z.string().nullable(),
    fieldsToFix: z.array(z.string()).openapi({
      description:
        'From the last rejection; still shown on the new draft while the advocate fixes it.',
    }),
    lastDecision: z
      .object({ status: z.enum(['approved', 'rejected']), reviewedAt: z.string().datetime() })
      .nullable()
      .openapi({ description: 'The last admin decision; null before the first one.' }),
    timeline: z.array(
      z.object({
        key: z.enum([
          'account_created',
          'documents_submitted',
          'roll_checked',
          'digital_id_issued',
        ]),
        label: z.string(),
        at: z.string().datetime().nullable().openapi({ description: 'null = not reached yet.' }),
      }),
    ),
  }),
);

const verificationDescription =
  'Advocates only (clients → 403). Flow: upload each file with POST /v1/files/uploads ' +
  '(purpose "verification"; the photo must be an image) → save each step with its PUT → POST submit. ' +
  'Steps can be saved in any order and saved again while the status is not_started or rejected. ' +
  'While pending → 409 VERIFICATION_PENDING; verified → 409 ALREADY_VERIFIED; suspended → 409 VERIFICATION_LOCKED.';
const stepErrors = (extra: RouteConfig['responses'] = {}): RouteConfig['responses'] => ({
  409: json(
    ErrorBody,
    'VERIFICATION_PENDING / ALREADY_VERIFIED / VERIFICATION_LOCKED / UPLOAD_NOT_COMPLETE',
  ),
  ...errors(400, 401, 403, 404),
  ...extra,
});

registry.registerPath({
  method: 'get',
  path: '/v1/advocates/me/verification',
  tags: ['Advocate verification'],
  summary: 'Your enrolment steps, status and timeline',
  description: verificationDescription,
  security: secured,
  responses: { 200: json(Verification, 'Verification state'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/advocates/me/verification/photo',
  tags: ['Advocate verification'],
  summary: 'Step 1: profile photo (an image file, purpose verification)',
  description: verificationDescription,
  security: secured,
  request: body(enrolSchemas.photoBody),
  responses: { 200: json(Verification, 'Saved'), ...stepErrors() },
});
registry.registerPath({
  method: 'put',
  path: '/v1/advocates/me/verification/details',
  tags: ['Advocate verification'],
  summary: 'Step 2: enrolment details',
  description:
    verificationDescription +
    ' enrolmentNo is normalised (upper case, separators → "/") and must look like MAH/1234/2015 → ' +
    'else 422 ENROLMENT_NUMBER_INVALID. Number used by another account → 409 ENROLMENT_NUMBER_IN_USE. ' +
    'primaryCourtId must be an active court from GET /v1/courts.',
  security: secured,
  request: body(enrolSchemas.detailsBody),
  responses: {
    200: json(Verification, 'Saved'),
    ...stepErrors({
      409: json(
        ErrorBody,
        'ENROLMENT_NUMBER_IN_USE / VERIFICATION_PENDING / ALREADY_VERIFIED / VERIFICATION_LOCKED',
      ),
      422: json(ErrorBody, 'ENROLMENT_NUMBER_INVALID'),
    }),
  },
});
registry.registerPath({
  method: 'put',
  path: '/v1/advocates/me/verification/certificate',
  tags: ['Advocate verification'],
  summary: 'Step 3: enrolment certificate (image or PDF, purpose verification)',
  description: verificationDescription,
  security: secured,
  request: body(enrolSchemas.certificateBody),
  responses: { 200: json(Verification, 'Saved'), ...stepErrors() },
});
registry.registerPath({
  method: 'put',
  path: '/v1/advocates/me/verification/id-card',
  tags: ['Advocate verification'],
  summary: 'Step 4: Bar Council ID card, front and back (two different files)',
  description: verificationDescription,
  security: secured,
  request: body(enrolSchemas.idCardBody),
  responses: { 200: json(Verification, 'Saved'), ...stepErrors() },
});
registry.registerPath({
  method: 'post',
  path: '/v1/advocates/me/verification/submit',
  tags: ['Advocate verification'],
  summary: 'Submit all 4 steps for review',
  description:
    verificationDescription +
    ' Missing steps → 422 VERIFICATION_INCOMPLETE (details.missingSteps). On success the status ' +
    'becomes pending at once (GET /v1/me shows it with the same token). Accepts Idempotency-Key.',
  security: secured,
  request: {
    headers: z.object({
      'Idempotency-Key': z
        .string()
        .optional()
        .openapi({ description: 'Optional; a UUID. Replays the first response for 24 h.' }),
    }),
  },
  responses: {
    200: json(Verification, 'Submitted (status pending)'),
    ...stepErrors({
      409: json(
        ErrorBody,
        'ENROLMENT_NUMBER_IN_USE / VERIFICATION_PENDING / ALREADY_VERIFIED / VERIFICATION_LOCKED / UPLOAD_NOT_COMPLETE',
      ),
      422: json(ErrorBody, 'VERIFICATION_INCOMPLETE / ENROLMENT_NUMBER_INVALID'),
    }),
  },
});

const Court = registry.register('Court', courtsSchemas.courtItem);
const CourtDetail = registry.register('CourtDetail', courtsSchemas.courtDetail);
const Holiday = registry.register('CourtHoliday', courtsSchemas.holidayItem);
const courtCacheNote =
  ' Cache-Control: private, max-age=300, with an ETag (send If-None-Match to get 304).';
registry.registerPath({
  method: 'get',
  path: '/v1/courts',
  tags: ['Courts'],
  summary: 'Search active courts (court picker and Courts screen)',
  description:
    'Any signed-in user. q: at least 2 characters; every word must appear in the name, district, ' +
    'taluka, city or state (any order, any case). state, ' +
    'district: exact, any case. kind: one or more (kind=a&kind=b or kind=a,b). highCourtId: that ' +
    'court plus the courts directly under it. hasLiveStream=true: only courts with an official ' +
    'live-stream link (the Live stream picker). Sorted by name (A→Z); page with nextCursor.' +
    courtCacheNote,
  security: secured,
  request: { query: courtsSchemas.listCourtsQuery },
  responses: {
    200: json(
      z.object({
        items: z.array(
          Court.extend({
            ...courtsSchemas.liveFields,
            hasJudgeData: z
              .boolean()
              .describe('Courtroom judges are listed (GET /v1/courts/{id}/judges; advocates)'),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      'Courts',
    ),
    ...errors(400, 401),
  },
});
const CourtRequest = registry.register('CourtRequest', courtRequestSchemas.courtRequestItem);
registry.registerPath({
  method: 'post',
  path: '/v1/court-requests',
  tags: ['Courts'],
  summary: 'Court not listed: ask for it to be added',
  description:
    'Any signed-in user, at most 10 new requests in 24 hours (429). The same court asked again ' +
    'while the first request is pending → 409 COURT_REQUEST_EXISTS. Admins are notified. Accepts ' +
    'Idempotency-Key.',
  security: secured,
  request: { ...idempotencyHeader, ...body(courtRequestSchemas.createCourtRequestBody) },
  responses: { 201: json(CourtRequest, 'Requested'), ...errors(400, 401, 409, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/court-requests/mine',
  tags: ['Courts'],
  summary: 'My court requests, newest first',
  description:
    'status approved / merged: court is the court to pick. rejected: rejectReason says why. No ' +
    'push is sent when a request is decided; refresh this list.',
  security: secured,
  request: { query: courtRequestSchemas.myCourtRequestsQuery },
  responses: {
    200: json(
      z.object({ items: z.array(CourtRequest), nextCursor: z.string().nullable() }),
      'My requests',
    ),
    ...errors(400, 401),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/courts/{id}',
  tags: ['Courts'],
  summary: 'One court: address, location and official links (court, High Court, Supreme Court)',
  description:
    'Any signed-in user. Unknown or inactive court → 404. Links are official pages only; a link ' +
    'not known is null (hide the button). links.highCourt = the nearest High Court above this ' +
    'court; links.supremeCourt = the Supreme Court (null on the Supreme Court itself).' +
    courtCacheNote,
  security: secured,
  request: { params: courtsSchemas.courtIdParams },
  responses: { 200: json(CourtDetail, 'Court'), ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/courts/{id}/holidays',
  tags: ['Courts'],
  summary: 'Holidays and vacations that apply to this court in a year',
  description:
    'Any signed-in user. year defaults to the current year (IST). Includes national rows, the ' +
    "court's state rows for its tier (appliesTo all / high_court / subordinate) and its own rows. " +
    'Sorted by date (earliest first); vacations are ranges (endDate). nextCursor is always null. ' +
    'Cache-Control: private, max-age=3600 + ETag. Unknown or inactive court → 404.',
  security: secured,
  request: { params: courtsSchemas.courtIdParams, query: courtsSchemas.courtHolidaysQuery },
  responses: {
    200: json(z.object({ items: z.array(Holiday), nextCursor: z.null() }), 'Holidays'),
    ...errors(400, 401, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/holidays',
  tags: ['Courts'],
  summary: 'Court holidays in a date range',
  description:
    'Any signed-in user. from/to: YYYY-MM-DD, at most 366 days. With courtId: what applies to ' +
    'that court (as GET /v1/courts/{id}/holidays). Without courtId: national rows, plus the rows ' +
    'of state when given (all tiers: check appliesTo). Rows overlapping the range, earliest first. ' +
    'Cache-Control: private, max-age=3600 + ETag.',
  security: secured,
  request: { query: courtsSchemas.holidaysQuery },
  responses: {
    200: json(z.object({ items: z.array(Holiday), nextCursor: z.null() }), 'Holidays'),
    ...errors(400, 401, 404),
  },
});

// ---------------------------------------------------------------------------
// Advocate profile (own)
// ---------------------------------------------------------------------------
const AdvocateProfile = registry.register(
  'AdvocateProfile',
  z.object({
    bio: z.string().nullable().openapi({ description: '"About" text, plain text (max 500).' }),
    practiceAreas: z.array(z.enum(PRACTICE_AREAS)),
    primaryCourt: Court.nullable(),
    chamberAddress: z.string().nullable(),
    languages: z.array(z.string()),
    barAssociation: z.string().nullable(),
    rollName: z.string().nullable(),
    stateBarCouncil: z
      .string()
      .nullable()
      .openapi({ description: "Council name, e.g. 'Maharashtra & Goa'." }),
    enrolmentNo: z.string().nullable(),
    enrolmentYear: z.number().int().nullable(),
    yearsAtBar: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Current year (IST) minus enrolmentYear; null without a year.' }),
    advocateStatus: z.enum(ADV_STATUSES),
    available: z
      .boolean()
      .openapi({ description: 'Read-only here; change with PUT /v1/advocates/me/availability.' }),
    openToWork: z.boolean(),
    chamberLocation: z
      .object({
        lat: z.number(),
        lng: z.number(),
        area: z.string().nullable(),
        city: z.string().nullable(),
        placeId: z.string().nullable(),
      })
      .nullable()
      .openapi({
        description:
          'Your chamber point (from Google Places). Only you see the coordinates; others see `area`.',
      }),
    locationSharing: z.boolean(),
    sosRadiusKm: z.number().int(),
    liveLocationFreshUntil: z.string().datetime().nullable().openapi({
      description: 'Your live location counts until this time (30 min after the last update).',
    }),
    stats: z
      .object({
        cases: z.number().int(),
        sosResponded: z.number().int(),
        connections: z.number().int().describe('Accepted connections (Module 18c).'),
      })
      .openapi({
        description:
          'Read-only. cases = your cases that are not deleted and not disposed. sosResponded = SOS ' +
          'incidents you accepted (accepted, on the way or reached). connections stays 0 until the ' +
          'network module ships.',
      }),
  }),
);
registry.registerPath({
  method: 'get',
  path: '/v1/advocates/me',
  tags: ['Advocate profile'],
  summary: 'Your advocate profile (profile card), in any verification status',
  description: 'Advocates only (client → 403 FORBIDDEN).',
  security: secured,
  responses: { 200: json(AdvocateProfile, 'Advocate profile'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/advocates/me',
  tags: ['Advocate profile'],
  summary:
    'Edit bio, chamberAddress, chamberLocation, practiceAreas, languages, openToWork, primaryCourtId',
  description:
    'Advocates only (client → 403). Send at least one field. Roll fields (rollName, stateBarCouncil, ' +
    'enrolmentNo, enrolmentYear) and unknown fields → 400 naming each. `bio` (max 500) and ' +
    '`chamberAddress` (max 200): plain text, trimmed, control characters removed except line breaks, ' +
    '3+ line breaks → 2; `null` or `""` clears. `practiceAreas`: 1–6 distinct values. `languages` ' +
    'replaces the account languages (same as PATCH /v1/me). `primaryCourtId`: an active court from ' +
    'GET /v1/courts (else 400 path primaryCourtId); changes are audited and do not reset verification. ' +
    'While the enrolment is under review (advocateStatus pending), practiceAreas / primaryCourtId → ' +
    '409 VERIFICATION_PENDING; other fields are editable in any status. `chamberLocation` ' +
    '{ lat, lng, area, city?, placeId } comes from Google Places in the app (inside India; area 2–120 ' +
    'chars); `null` clears it. It is the Nearby fallback when there is no fresh live location ' +
    '(never used for SOS). Returns the same body as GET.',
  security: secured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: advocatesSchemas.patchAdvocateMeBody,
          example: {
            bio: 'Practising at the Pune District Court since 2014.',
            chamberAddress: 'Shivajinagar, Pune',
            practiceAreas: ['criminal', 'property', 'civil'],
          },
        },
      },
    },
  },
  responses: { 200: json(AdvocateProfile, 'Updated profile'), ...errors(400, 401, 403, 409) },
});

// ---------------------------------------------------------------------------
// Digital ID (advocate) and public verify
// ---------------------------------------------------------------------------
const MyDigitalId = registry.register('MyDigitalId', digitalIdSchemas.myDigitalIdResponse);
const PublicVerification = registry.register(
  'PublicVerification',
  digitalIdSchemas.publicVerificationResponse.extend({
    photoUrl: z.string().url().nullable().openapi({
      description: 'Public copy of the verified photo; only while status is verified.',
    }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/v1/advocates/me/digital-id',
  tags: ['Advocate verification'],
  summary: 'Your Digital ID (verified advocates)',
  description:
    'Issued when an admin approves the enrolment. Not verified → 403 ADVOCATE_NOT_VERIFIED; ' +
    'clients → 403 FORBIDDEN; no ID → 404. qrUrl opens the public verify page. walletPassUrl is ' +
    'null for now.',
  security: secured,
  responses: { 200: json(MyDigitalId, 'Digital ID'), ...errors(401, 403, 404) },
});
const qrParams = { params: digitalIdSchemas.qrTokenParams };
registry.registerPath({
  method: 'get',
  path: '/v1/public/verify/{qrToken}',
  tags: ['Public'],
  summary: 'Check a Digital ID (JSON, no sign-in)',
  description:
    'What the QR page shows, as JSON: name on the roll, enrolment no., State Bar Council, ID number, ' +
    'status verified | suspended | revoked. Never phone, email, documents or ids. 60 / min / IP. ' +
    'Header X-Robots-Tag: noindex.',
  request: qrParams,
  responses: { 200: json(PublicVerification, 'Verification'), ...errors(404, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v/{qrToken}',
  tags: ['Public'],
  summary: 'Digital ID verify page (HTML; the QR code target)',
  description:
    'Plain HTML page, no scripts, not indexed. The QR code on the Digital ID is ' +
    'PUBLIC_VERIFY_BASE_URL + /v/{qrToken}. 404 and 429 are HTML pages too.',
  request: qrParams,
  responses: {
    200: { description: 'HTML page', content: { 'text/html': { schema: z.string() } } },
    404: {
      description: 'HTML "ID not found" page',
      content: { 'text/html': { schema: z.string() } },
    },
    429: {
      description: 'HTML "Too many checks" page',
      content: { 'text/html': { schema: z.string() } },
    },
  },
});

// ---------------------------------------------------------------------------
// Admin API (/v1/admin): admin tokens only (Authorize → adminBearer)
// ---------------------------------------------------------------------------
const adminBearer = registry.registerComponent('securitySchemes', 'adminBearer', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
  description:
    'Admin access token from POST /v1/admin/auth/login (audience advo360-admin). App tokens are refused.',
});
const adminSecured = [{ [adminBearer.name]: [] }];
const ADMIN = ['Admin'];
const adminNote = ' Every /v1/admin route checks the IP allow-list first (403 IP_NOT_ALLOWED).';
const adminErrors = (...codes: number[]) => errors(401, 403, ...codes);

const AdminView = registry.register(
  'Admin',
  z.object({
    id: z.string().uuid(),
    email: z.string(),
    name: z.string(),
    roles: z.array(adminSchemas.adminRole),
    status: z.enum(['active', 'disabled']),
    mfaEnabled: z.boolean(),
    lastLoginAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
  }),
);
const AdminAuthResult = registry.register(
  'AdminAuthResult',
  z.object({
    accessToken: z.string(),
    refreshToken: z.string(),
    expiresIn: z.number().int(),
    admin: AdminView,
  }),
);

registry.registerPath({
  method: 'post',
  path: '/v1/admin/auth/login',
  tags: ADMIN,
  summary: 'Admin sign-in: email + password → tokens',
  description:
    'Wrong email or password → 401 INVALID_CREDENTIALS (same for both). 5 wrong passwords → locked ' +
    '15 min (429). 10 / min / IP. Access token 15 min; the refresh token rotates; the session ends ' +
    'after 30 min idle or 8 h. Two-step verification is off for now.' +
    adminNote,
  request: body(adminSchemas.adminLoginBody),
  responses: {
    200: json(AdminAuthResult, 'Signed in'),
    ...errors(400, 401, 403, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/auth/refresh',
  tags: ADMIN,
  summary: 'New admin tokens (rotates the refresh token)',
  description: 'Re-use of an old refresh token ends the session.' + adminNote,
  request: body(adminSchemas.adminRefreshBody),
  responses: { 200: json(TokenPair, 'New tokens'), ...errors(400, 401, 403, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/auth/logout',
  tags: ADMIN,
  summary: 'End this admin session',
  description: adminNote.trim(),
  request: body(adminSchemas.adminRefreshBody),
  responses: { 204: { description: 'Signed out' }, ...errors(400, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/auth/password',
  tags: ADMIN,
  summary: 'Change your admin password (min 12 characters)',
  description: 'Other admin sessions end; this one stays.' + adminNote,
  security: adminSecured,
  request: body(adminSchemas.changePasswordBody),
  responses: { 204: { description: 'Changed' }, ...adminErrors(400, 422, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/auth/password/forgot',
  tags: ADMIN,
  summary: 'Forgot password: get a reset token (temporary, no email/OTP yet)',
  description:
    'TEMPORARY like the app: the resetToken is returned in the response (10 minutes, only the newest ' +
    'works). Same as POST /v1/auth/password/forgot: body { identifier: admin email }. Unknown or disabled admin → 404 ACCOUNT_NOT_FOUND. 10 per hour. Audited.' +
    adminNote,
  request: body(adminSchemas.adminForgotPasswordBody),
  responses: {
    200: json(
      z.object({
        accountFound: z.literal(true),
        resetToken: z.string(),
        expiresAt: z.string().datetime(),
      }),
      'Reset token',
    ),
    ...errors(400, 403, 404, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/auth/password/reset',
  tags: ADMIN,
  summary: 'Set a new password with the reset token',
  description:
    'Same as POST /v1/auth/password/reset. newPassword: at least 8 characters. Wrong, used or expired token → 422 TOKEN_INVALID. Clears a ' +
    'lockout and ends every session; then sign in with the new password. Audited.' +
    adminNote,
  request: body(adminSchemas.adminResetPasswordBody),
  responses: { 204: { description: 'Password changed' }, ...errors(400, 403, 422, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/me',
  tags: ADMIN,
  summary: 'The signed-in admin and roles',
  description: 'Any admin role.' + adminNote,
  security: adminSecured,
  responses: { 200: json(AdminView, 'Admin'), ...adminErrors() },
});

const Reviewer = z.object({ id: z.string().uuid(), name: z.string().nullable() }).nullable();
const QueueItem = registry.register(
  'VerificationQueueItem',
  z.object({
    id: z.string().uuid(),
    advocateId: z.string().uuid(),
    status: z.enum(['submitted', 'in_review', 'approved', 'rejected']),
    name: z.string().nullable(),
    rollName: z.string().nullable(),
    stateBarCouncil: z.string().nullable(),
    enrolmentNo: z.string().nullable(),
    court: z
      .object({ name: z.string(), district: z.string().nullable(), state: z.string() })
      .nullable(),
    submittedAt: z.string().datetime(),
    waitingSec: z.number().int(),
    overdue: z.boolean().openapi({ description: 'Waiting longer than the 24 h SLA.' }),
    reviewer: Reviewer,
    claimedAt: z.string().datetime().nullable(),
    reviewedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: 'When it was approved / rejected (null while open).' }),
    rejectReason: z.string().nullable(),
  }),
);
const DocumentLink = z
  .object({
    fileId: z.string().uuid(),
    mime: z.string(),
    sizeBytes: z.number().int(),
    sha256: z.string().nullable(),
    url: z.string().url(),
    expiresAt: z.string().datetime(),
  })
  .openapi('AdminDocumentLink', {
    description: '5-minute signed link (the link is the credential).',
  });
const AdminDigitalId = z
  .object({
    id: z.string().uuid(),
    idNumber: z.string(),
    status: z.enum(['active', 'revoked']),
    issuedAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    qrUrl: z.string().url(),
    hasPublicPhoto: z.boolean(),
  })
  .nullable();
const SubmissionDetail = registry.register(
  'AdminVerification',
  z.object({
    id: z.string().uuid(),
    advocateId: z.string().uuid(),
    status: z.enum(['submitted', 'in_review', 'approved', 'rejected']),
    submittedAt: z.string().datetime().nullable(),
    waitingSec: z.number().int().nullable(),
    overdue: z.boolean(),
    reviewer: Reviewer,
    reviewedAt: z.string().datetime().nullable(),
    details: z.record(z.unknown()).nullable(),
    court: courtsSchemas.courtItem.nullable(),
    rollCheck: z.record(z.unknown()).nullable(),
    rejectReason: z.string().nullable(),
    fieldsToFix: z.array(z.string()),
    documents: z.object({
      photo: DocumentLink.nullable(),
      certificate: DocumentLink.nullable(),
      idFront: DocumentLink.nullable(),
      idBack: DocumentLink.nullable(),
    }),
    documentsPurgedAt: z.string().datetime().nullable(),
    account: z
      .object({
        id: z.string().uuid(),
        fullName: z.string().nullable(),
        email: z.string().nullable(),
        phone: z.string().nullable(),
        accountStatus: z.string(),
        advocateStatus: z.string().nullable(),
        createdAt: z.string().datetime().nullable(),
      })
      .nullable(),
    history: z.array(
      z.object({
        id: z.string().uuid(),
        status: z.string(),
        submittedAt: z.string().datetime().nullable(),
        reviewedAt: z.string().datetime().nullable(),
        rejectReason: z.string().nullable(),
        fieldsToFix: z.array(z.string()),
        reviewer: Reviewer,
      }),
    ),
    digitalId: AdminDigitalId,
  }),
);
const DecisionResult = registry.register(
  'AdminDecisionResult',
  z.object({
    id: z.string().uuid(),
    advocateId: z.string().uuid(),
    status: z.enum(['submitted', 'in_review', 'approved', 'rejected']),
    advocateStatus: z.string().nullable(),
    reviewerId: z.string().uuid().nullable(),
    reviewedAt: z.string().datetime().nullable(),
    rejectReason: z.string().nullable(),
    fieldsToFix: z.array(z.string()),
    digitalId: AdminDigitalId,
  }),
);
const AdminAdvocate = registry.register(
  'AdminAdvocate',
  z.object({
    id: z.string().uuid(),
    fullName: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    accountStatus: z.string(),
    advocateStatus: z.enum(ADV_STATUSES),
    rollName: z.string().nullable(),
    enrolmentNo: z.string().nullable(),
    stateBarCouncil: z.string().nullable(),
    verifiedAt: z.string().datetime().nullable(),
    suspendedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime().nullable(),
    digitalId: AdminDigitalId,
    submissions: z.array(
      z.object({
        id: z.string().uuid(),
        status: z.string(),
        submittedAt: z.string().datetime().nullable(),
        reviewedAt: z.string().datetime().nullable(),
      }),
    ),
  }),
);
const AuditLogItem = registry.register(
  'AuditLog',
  z.object({
    id: z.string().uuid(),
    actorType: z.enum(['user', 'admin', 'system']),
    actorId: z.string().uuid().nullable(),
    action: z.string(),
    targetType: z.string(),
    targetId: z.string().uuid().nullable(),
    ip: z.string().nullable(),
    meta: z.record(z.unknown()),
    createdAt: z.string().datetime(),
  }),
);

const verifierNote = ' Roles: verifier, super (moderator → 403).' + adminNote;
const superNote = ' Role: super.' + adminNote;
const idParam = { params: adminReviewSchemas.idParams };

registry.registerPath({
  method: 'get',
  path: '/v1/admin/verifications',
  tags: ADMIN,
  summary: 'Review queue (open) and decided enrolments',
  description:
    'status = open (default: submitted + in_review, oldest first), submitted, in_review, approved, ' +
    'rejected, done (approved + rejected, newest decision first) or all (newest submission first). ' +
    'For decided items waitingSec = time until the decision and overdue is false. Other filters: council ' +
    '(code, e.g. MAH), state / district of the primary court. Page with nextCursor (use it with the ' +
    'same status).' +
    verifierNote,
  security: adminSecured,
  request: { query: adminReviewSchemas.verificationsQuery },
  responses: {
    200: json(z.object({ items: z.array(QueueItem), nextCursor: z.string().nullable() }), 'Queue'),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/verifications/{id}',
  tags: ADMIN,
  summary: 'One submission: details, account, 4 document links, history',
  description:
    'Writes audit rows (verification.view + one verification.file_link per link). Links last 5 min.' +
    verifierNote,
  security: adminSecured,
  request: idParam,
  responses: { 200: json(SubmissionDetail, 'Submission'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/verifications/{id}/files/{fileId}/url',
  tags: ADMIN,
  summary: 'A fresh 5-minute link for one document (audited)',
  description: "fileId must be one of the submission's 4 documents." + verifierNote,
  security: adminSecured,
  request: { params: adminReviewSchemas.fileLinkParams },
  responses: { 200: json(DocumentLink, 'Link'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/verifications/{id}/start-review',
  tags: ADMIN,
  summary: 'Claim a submission (submitted → in_review)',
  description:
    "Again on your own claim: no change. Someone else's claim → 409 VERIFICATION_STATE_CONFLICT " +
    '(details.reviewer); after 2 h send {"takeover": true} to take it over (audited).' +
    verifierNote,
  security: adminSecured,
  request: { ...idParam, ...body(adminReviewSchemas.startReviewBody) },
  responses: { 200: json(DecisionResult, 'In review'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/verifications/{id}/approve',
  tags: ADMIN,
  summary: 'Approve: advocate verified, Digital ID issued',
  description:
    'After checking the roll. Claimed by another verifier → 409 REVIEW_CLAIMED (super may override). ' +
    'Not submitted / in review → 409 VERIFICATION_STATE_CONFLICT. Accepts Idempotency-Key.' +
    verifierNote,
  security: adminSecured,
  request: { ...idParam, ...idempotencyHeader, ...body(adminReviewSchemas.approveBody) },
  responses: { 200: json(DecisionResult, 'Approved'), ...adminErrors(400, 404, 409, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/verifications/{id}/reject',
  tags: ADMIN,
  summary: 'Reject with a reason (the advocate fixes and resubmits)',
  description:
    'reason 10–500 characters; fieldsToFix ⊆ photo, details, certificate, idCard. Same claim rules as ' +
    'approve. Accepts Idempotency-Key.' +
    verifierNote,
  security: adminSecured,
  request: { ...idParam, ...idempotencyHeader, ...body(adminReviewSchemas.rejectBody) },
  responses: { 200: json(DecisionResult, 'Rejected'), ...adminErrors(400, 404, 409, 422) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/advocates/{id}',
  tags: ADMIN,
  summary: 'One advocate: status, Digital ID, submissions (audited)',
  description: verifierNote.trim(),
  security: adminSecured,
  request: idParam,
  responses: { 200: json(AdminAdvocate, 'Advocate'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/advocates/{id}/suspend',
  tags: ADMIN,
  summary: 'Suspend a verified advocate',
  description:
    'Signs the advocate out everywhere, revokes the Digital ID (public page shows "suspended", no ' +
    'photo). reason 10–500 characters. Accepts Idempotency-Key.' +
    superNote,
  security: adminSecured,
  request: { ...idParam, ...idempotencyHeader, ...body(adminReviewSchemas.suspendBody) },
  responses: { 200: json(AdminAdvocate, 'Suspended'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/advocates/{id}/reinstate',
  tags: ADMIN,
  summary: 'Lift a suspension (the same Digital ID works again)',
  description: 'Accepts Idempotency-Key.' + superNote,
  security: adminSecured,
  request: { ...idParam, ...idempotencyHeader },
  responses: { 200: json(AdminAdvocate, 'Reinstated'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/audit-logs',
  tags: ADMIN,
  summary: 'Audit log (newest first)',
  description: 'Filters: actorType, actorId, action, targetType, targetId.' + superNote,
  security: adminSecured,
  request: { query: adminReviewSchemas.auditLogsQuery },
  responses: {
    200: json(
      z.object({ items: z.array(AuditLogItem), nextCursor: z.string().nullable() }),
      'Audit log',
    ),
    ...adminErrors(400),
  },
});
const AdminUserItem = registry.register(
  'AdminUserItem',
  z.object({
    id: z.string().uuid(),
    role: z.enum(['client', 'advocate']),
    fullName: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    city: z.string().nullable(),
    status: z.enum(['active', 'suspended', 'deleted']),
    deletionRequestedAt: z.string().datetime().nullable().openapi({
      description: 'Set when the account was marked for deletion (by the user or an admin).',
    }),
    isTestAccount: z.boolean().openapi({
      description:
        'A QA test account, made only by the server script test-account-create. Matched only with ' +
        'other test accounts; never gets starting credits.',
    }),
    deletedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: 'Set when an admin deleted the account (status deleted).' }),
    restorableUntil: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: 'An admin delete can be undone until this time (30 days).' }),
    advocate: z
      .object({
        status: z.enum(adminReviewSchemas.ADVOCATE_STATUSES),
        enrolmentNo: z.string().nullable(),
        stateBarCouncil: z.string().nullable(),
        verifiedAt: z.string().datetime().nullable(),
        primaryCourt: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
      })
      .nullable(),
    lastSeenAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
  }),
);
registry.registerPath({
  method: 'get',
  path: '/v1/admin/users',
  tags: ADMIN,
  summary: 'List app users (clients and advocates)',
  description:
    'Newest first (page with nextCursor). Filters: role, status, advocateStatus, deletionRequested ' +
    '(true/false), testAccount (true/false), q (name, email, phone digits or enrolment number). Read-only; every call is audited ' +
    '(user.list). Any admin role.' +
    adminNote,
  security: adminSecured,
  request: { query: adminReviewSchemas.usersQuery },
  responses: {
    200: json(
      z.object({ items: z.array(AdminUserItem), nextCursor: z.string().nullable() }),
      'Users',
    ),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/admin/users/{id}',
  tags: ADMIN,
  summary: 'Delete an app user (client or advocate)',
  description:
    'Any admin role. No request body. The account gets status deleted at once: every session ends, ' +
    "sign-in is refused (a new login does not cancel it), an advocate's Digital ID is revoked. The " +
    'data is erased after 30 days; until then POST /v1/admin/users/{id}/restore undoes it. Already ' +
    'deleted → 409 USER_ALREADY_DELETED. Audited (user.delete).' +
    adminNote,
  security: adminSecured,
  request: { ...idParam },
  responses: { 200: json(AdminUserItem, 'Deleted'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/users/bulk-delete',
  tags: ADMIN,
  summary: 'Delete several app users at once',
  description:
    'Any admin role. Body: { ids } with 1–100 user ids, each once. Each user is deleted on its own, ' +
    'exactly as DELETE /v1/admin/users/{id} does, so an unknown or already-deleted id is reported ' +
    'and skipped without stopping the rest. Each deleted user is restorable for 30 days and ' +
    'audited (user.delete, meta.bulk = true).' +
    adminNote,
  security: adminSecured,
  request: { ...body(adminReviewSchemas.bulkDeleteUsersBody) },
  responses: {
    200: json(
      z.object({
        deleted: z.number().int(),
        skipped: z.number().int(),
        results: z.array(
          z.object({
            id: z.string().uuid(),
            result: z.enum(['deleted', 'already_deleted', 'not_found']),
          }),
        ),
      }),
      'Outcome per user',
    ),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/users/{id}/restore',
  tags: ADMIN,
  summary: 'Restore an app user deleted by an admin (within 30 days)',
  description:
    'Any admin role. The user can sign in again; a verified advocate gets the same Digital ID back. ' +
    'Not deleted → 409 USER_NOT_DELETED; after 30 days → 409 RESTORE_WINDOW_PASSED. Accepts ' +
    'Idempotency-Key. Audited (user.restore).' +
    adminNote,
  security: adminSecured,
  request: { ...idParam, ...idempotencyHeader },
  responses: { 200: json(AdminUserItem, 'Restored'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/admins',
  tags: ADMIN,
  summary: 'List admin accounts',
  description: superNote.trim(),
  security: adminSecured,
  responses: {
    200: json(z.object({ items: z.array(AdminView), nextCursor: z.null() }), 'Admins'),
    ...adminErrors(),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/admins',
  tags: ADMIN,
  summary: 'Create an admin (returns a one-time password)',
  description:
    'The temporary password is shown once; the new admin signs in and then changes it. Email taken → 409 ADMIN_EXISTS. No Idempotency-Key (the response holds ' +
    'a password and is never stored); the unique email makes a retry safe.' +
    superNote,
  security: adminSecured,
  request: body(adminSchemas.createAdminBody),
  responses: {
    201: json(z.object({ admin: AdminView, temporaryPassword: z.string() }), 'Created'),
    ...adminErrors(400, 409),
  },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/admins/{id}',
  tags: ADMIN,
  summary: "Change an admin's roles",
  description:
    'Replaces the roles (1–3 of verifier, moderator, super). Applies at once (no sign-out). Allowed on ' +
    'yourself, but at least one active super admin must remain → 409 LAST_SUPER_ADMIN. Audited ' +
    '(admin.roles_change).' +
    superNote,
  security: adminSecured,
  request: { params: adminSchemas.adminIdParams, ...body(adminSchemas.updateAdminRolesBody) },
  responses: { 200: json(AdminView, 'Updated'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/admins/{id}/disable',
  tags: ADMIN,
  summary: 'Disable an admin (all their sessions end)',
  description:
    'Not yourself → 409 CANNOT_DISABLE_SELF. The last active super admin → 409 LAST_SUPER_ADMIN.' +
    superNote,
  security: adminSecured,
  request: { params: adminSchemas.adminIdParams },
  responses: { 200: json(AdminView, 'Disabled'), ...adminErrors(400, 404, 409) },
});

// ---------------------------------------------------------------------------
// Cases, hearings, case notes, fees (Module 6, spec-v1 §8.1) and documents (§8.4)
// ---------------------------------------------------------------------------
const CaseItemSchema = registry.register(
  'Case',
  casesSchemas.caseItem.extend({ court: courtsSchemas.courtItemLive.nullable() }).openapi({
    description:
      'nextHearingOn = the earliest hearing without an outcome (null if none). hearingStatus: ' +
      'upcoming | today | overdue (date passed, outcome not recorded yet: prompt for it) | none ' +
      '(no pending hearing, or disposed), computed with today in India (IST). client.linked is ' +
      'always false for now (no client account is linked yet). deletedAt is set only in ' +
      'status=deleted lists.',
  }),
);
const HearingSchema = registry.register('Hearing', casesSchemas.hearingItem);
const CaseNoteSchema = registry.register('CaseNote', casesSchemas.caseNoteItem);
const FeeEntrySchema = registry.register('FeeEntry', casesSchemas.feeEntryItem);
const FeeTotalsSchema = registry.register('FeeTotals', casesSchemas.feeTotals);
const CaseDetailSchema = registry.register(
  'CaseDetail',
  CaseItemSchema.extend({
    client: casesSchemas.caseDetailClient.nullable().openapi({
      description:
        'account: the linked Advo360 client (id, name, photo), null when no account is linked. ' +
        'phone is what the advocate typed, never taken from the account. Whether the client can ' +
        'see the case: sharedWithClient.',
    }),
    hearings: z.array(HearingSchema).openapi({
      description: 'Upcoming hearings (earliest first, up to 50), then the 10 latest past ones.',
    }),
    notes: z.array(CaseNoteSchema).openapi({ description: 'The 5 latest notes.' }),
    fees: FeeTotalsSchema,
    documentCount: z.number().int(),
  }),
);
const DocumentSchema = registry.register('Document', documentsSchemas.documentItem);

const CASES = ['Cases'];
const caseNote =
  ' Advocates only, verified or not (client → 403 FORBIDDEN). Another advocate’s case or a ' +
  'deleted case → 404.';
const page = <T extends z.ZodTypeAny>(item: T, extra: z.ZodRawShape = {}) =>
  z.object({ ...extra, items: z.array(item), nextCursor: z.string().nullable() });

registry.registerPath({
  method: 'get',
  path: '/v1/cases',
  tags: CASES,
  summary: 'List your cases',
  description:
    'status: active (default, not disposed) | disposed | all | deleted (deleted in the last 30 ' +
    'days, can be restored). q: part of title, case number, CNR, client name or opponent (any ' +
    'case). courtId, type: exact. sort: -createdAt (default, newest first) | nextHearing ' +
    '(earliest next hearing first, cases without one last). Page with nextCursor.' +
    caseNote,
  security: secured,
  request: { query: casesSchemas.listCasesQuery },
  responses: { 200: json(page(CaseItemSchema), 'Cases'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases',
  tags: CASES,
  summary: 'Add a case',
  description:
    'Required: title, type. cnr: 16 letters/digits (spaces/dashes removed, upper-cased); a CNR ' +
    'you already use → 409 CASE_CNR_EXISTS. courtId: an active court (else 400 path courtId). ' +
    'nextHearingOn adds a hearing on that date. client: { name, phone? } (phone: Indian mobile, ' +
    'stored +91…). inviteClient: true needs client.phone; it records the invite only (no SMS is ' +
    'sent yet, no account is linked). sharedWithClient defaults to true, feesSharedWithClient ' +
    'to false. Unknown fields → 400 naming each. Accepts Idempotency-Key.' +
    caseNote,
  security: secured,
  request: {
    ...idempotencyHeader,
    body: {
      content: {
        'application/json': {
          schema: casesSchemas.createCaseBody,
          example: {
            title: 'Deshpande v. Kale',
            type: 'property',
            caseNo: 'RCS 412/2024',
            cnr: 'MHPU010011872025',
            stage: 'Evidence',
            filedOn: '2024-03-01',
            nextHearingOn: '2026-12-18',
            client: { name: 'Suresh Deshpande', phone: '9822012345' },
          },
        },
      },
    },
  },
  responses: {
    402: json(ErrorBody, 'Plan limit reached (PLAN_LIMIT_REACHED)'),
    201: json(CaseItemSchema, 'Created'),
    409: json(ErrorBody, 'CASE_CNR_EXISTS or IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 403),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}',
  tags: CASES,
  summary: 'Case detail: hearings, latest notes, fee totals, document count',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.caseParams },
  responses: { 200: json(CaseDetailSchema, 'Case'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/cases/{id}',
  tags: CASES,
  summary: 'Edit a case; disposed: true closes it, false reopens it',
  description:
    'Any create field plus disposed. Send at least one field; null clears an optional field. ' +
    'client: null removes the client; client: {...} replaces it. nextHearingOn adds a hearing ' +
    'on that date if there is none (closed case → 409 CASE_DISPOSED). Changes to ' +
    'sharedWithClient / feesSharedWithClient and invites are audited.' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.caseParams, ...body(casesSchemas.patchCaseBody) },
  responses: {
    200: json(CaseItemSchema, 'Updated case'),
    409: json(ErrorBody, 'CASE_CNR_EXISTS or CASE_DISPOSED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/cases/{id}',
  tags: CASES,
  summary: 'Delete a case (restorable for 30 days)',
  description:
    'The case disappears from lists and detail (404), and is listed under status=deleted. ' +
    'After 30 days it is removed for good; its documents stay in the vault without a case.' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.caseParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/cases/{id}/client-link',
  tags: CASES,
  summary: "Unlink the client's account (Module 15c)",
  description:
    'Removes the link to the client account: the client loses the view at once (404). Audited ' +
    '(case.client_unlink). Re-linking needs a new consultation request. To hide the case but keep ' +
    'the link, PATCH sharedWithClient: false instead (turning it on again pushes case.shared). No ' +
    'client linked → 404.' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.caseParams },
  responses: { 204: { description: 'Unlinked' }, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/restore',
  tags: CASES,
  summary: 'Restore a deleted case (within 30 days)',
  description:
    'Not deleted, or deleted more than 30 days ago → 404. Its CNR now used by another case → ' +
    '409 CASE_CNR_EXISTS.' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.caseParams },
  responses: {
    200: json(CaseItemSchema, 'Restored case'),
    409: json(ErrorBody, 'CASE_CNR_EXISTS'),
    ...errors(400, 401, 403, 404),
  },
});

registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/hearings',
  tags: CASES,
  summary: 'Hearings of a case',
  description:
    'when=upcoming: today (IST) and later, earliest first. when=past: before today, latest ' +
    'first. No when: all, latest first.' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.caseParams, query: casesSchemas.listHearingsQuery },
  responses: { 200: json(page(HearingSchema), 'Hearings'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/hearings',
  tags: CASES,
  summary: 'Add a hearing (updates the case’s next hearing)',
  description:
    'date: YYYY-MM-DD (court date, no time). Closed case → 409 CASE_DISPOSED. Accepts ' +
    'Idempotency-Key.' +
    caseNote,
  security: secured,
  request: {
    params: casesSchemas.caseParams,
    ...idempotencyHeader,
    body: {
      content: {
        'application/json': {
          schema: casesSchemas.createHearingBody,
          example: { date: '2026-12-18', purpose: 'Evidence', courtroom: '12', itemNo: 18 },
        },
      },
    },
  },
  responses: {
    201: json(HearingSchema, 'Created'),
    409: json(ErrorBody, 'CASE_DISPOSED or IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/cases/{id}/hearings/{hid}',
  tags: CASES,
  summary: 'Edit a hearing or record its outcome',
  description:
    'outcome can be set on or after the hearing date (IST), else 422 HEARING_NOT_HELD_YET; ' +
    'outcome: null re-opens it. After recording an outcome, ask for the next date and POST it.' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.hearingParams, ...body(casesSchemas.patchHearingBody) },
  responses: { 200: json(HearingSchema, 'Updated'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/cases/{id}/hearings/{hid}',
  tags: CASES,
  summary: 'Delete a hearing entered by mistake',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.hearingParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});

registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/notes',
  tags: CASES,
  summary: 'Case notes, newest first',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.caseParams, query: casesSchemas.pageQuery },
  responses: { 200: json(page(CaseNoteSchema), 'Notes'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/notes',
  tags: CASES,
  summary: 'Add a case note',
  description:
    'body: plain text, max 5000. internal (default true): internal notes are never shown to the ' +
    'client; internal: false = shown to the client once client sharing ships. Stored encrypted. ' +
    'Accepts Idempotency-Key.' +
    caseNote,
  security: secured,
  request: {
    params: casesSchemas.caseParams,
    ...idempotencyHeader,
    body: {
      content: {
        'application/json': {
          schema: casesSchemas.createNoteBody,
          example: { body: 'Ask client for the 7/12 extract.', internal: true },
        },
      },
    },
  },
  responses: {
    201: json(CaseNoteSchema, 'Created'),
    409: json(ErrorBody, 'IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/cases/{id}/notes/{nid}',
  tags: CASES,
  summary: 'Edit a case note (author only)',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.noteParams, ...body(casesSchemas.patchNoteBody) },
  responses: { 200: json(CaseNoteSchema, 'Updated'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/cases/{id}/notes/{nid}',
  tags: CASES,
  summary: 'Delete a case note (author only)',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.noteParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});

registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/fees',
  tags: CASES,
  summary: 'Fee entries (latest first) with the case totals',
  description:
    'feeTotalPaise = all entries, feeReceivedPaise = entries marked received, feeBalancePaise = ' +
    'the difference. Money in paise (₹1 = 100).' +
    caseNote,
  security: secured,
  request: { params: casesSchemas.caseParams, query: casesSchemas.pageQuery },
  responses: {
    200: json(
      page(FeeEntrySchema, {
        feeTotalPaise: z.number().int(),
        feeReceivedPaise: z.number().int(),
        feeBalancePaise: z.number().int(),
      }),
      'Fees',
    ),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/fees',
  tags: CASES,
  summary: 'Add a fee entry',
  description:
    'amountPaise: whole paise, 1 to 100,000,000,000 (₹100 crore). received defaults to false. ' +
    'Accepts Idempotency-Key.' +
    caseNote,
  security: secured,
  request: {
    params: casesSchemas.caseParams,
    ...idempotencyHeader,
    body: {
      content: {
        'application/json': {
          schema: casesSchemas.createFeeBody,
          example: { date: '2026-12-10', label: 'Drafting', amountPaise: 1500000, received: true },
        },
      },
    },
  },
  responses: {
    201: json(FeeEntrySchema, 'Created'),
    409: json(ErrorBody, 'IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/cases/{id}/fees/{fid}',
  tags: CASES,
  summary: 'Edit a fee entry (e.g. mark received)',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.feeParams, ...body(casesSchemas.patchFeeBody) },
  responses: { 200: json(FeeEntrySchema, 'Updated'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/cases/{id}/fees/{fid}',
  tags: CASES,
  summary: 'Delete a fee entry',
  description: caseNote.trim(),
  security: secured,
  request: { params: casesSchemas.feeParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});

const DOCS = ['Documents'];
const docNote =
  ' Advocates only (client → 403). Another advocate’s document → 404. Download with ' +
  'GET /v1/files/{fileId}/url.';
registry.registerPath({
  method: 'get',
  path: '/v1/documents',
  tags: DOCS,
  summary: 'Vault: your documents, folder counts and storage use',
  description:
    'Newest first. Filters caseId, folder, access. folders = count per folder for the same ' +
    'filters without folder. storage = { usedBytes, quotaBytes } ("214 MB of 5 GB used").' +
    docNote,
  security: secured,
  request: { query: documentsSchemas.listDocumentsQuery },
  responses: {
    200: json(
      page(DocumentSchema, {
        folders: documentsSchemas.documentFolderCounts,
        storage: documentsSchemas.documentStorage,
      }),
      'Documents',
    ),
    ...errors(400, 401, 403),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/documents',
  tags: DOCS,
  summary: 'Add an uploaded file to the vault',
  description:
    'First upload with purpose document (POST /v1/files/uploads → PUT → complete). fileId: your ' +
    'own uploaded document file (other purpose → 400, unfinished → 409 UPLOAD_NOT_COMPLETE, ' +
    'already used → 409 FILE_IN_USE). caseId: one of your cases (else 404). folder: default ' +
    'Pleadings. access: private (default) | client (needs a caseId, else 422 ' +
    'DOCUMENT_NEEDS_CASE) | evidence. kind comes from the file type. Accepts Idempotency-Key.' +
    docNote,
  security: secured,
  request: {
    ...idempotencyHeader,
    body: {
      content: {
        'application/json': {
          schema: documentsSchemas.createDocumentBody,
          example: {
            fileId: '0193c4a2-1111-7000-8000-000000000001',
            caseId: '0193c4a2-2222-7000-8000-000000000002',
            name: 'Plaint.pdf',
            folder: 'Pleadings',
            access: 'private',
          },
        },
      },
    },
  },
  responses: {
    201: json(DocumentSchema, 'Created'),
    403: json(ErrorBody, 'FORBIDDEN (client) or FILE_INFECTED'),
    409: json(ErrorBody, 'FILE_IN_USE, UPLOAD_NOT_COMPLETE or IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'DOCUMENT_NEEDS_CASE or IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 404),
  },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/documents/{id}',
  tags: DOCS,
  summary: 'Rename, move (folder / case) or change access',
  description:
    'caseId: null unlinks it (not while access is client → 422 DOCUMENT_NEEDS_CASE). Changes ' +
    'to or from access client are audited.' +
    docNote,
  security: secured,
  request: { params: documentsSchemas.documentParams, ...body(documentsSchemas.patchDocumentBody) },
  responses: { 200: json(DocumentSchema, 'Updated'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/documents/{id}',
  tags: DOCS,
  summary: 'Delete a document and its file (storage is given back)',
  description: 'No restore.' + docNote,
  security: secured,
  request: { params: documentsSchemas.documentParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});

// ---------------------------------------------------------------------------
// Module 7: Digital Diary (/v1/diary)
// ---------------------------------------------------------------------------
const DiaryItemSchema = registry.register('DiaryItem', diarySchemas.diaryItem);
const DiaryEventSchema = registry.register('DiaryEvent', diarySchemas.diaryEvent);
const DiaryTodaySchema = registry.register(
  'DiaryToday',
  diarySchemas.diaryToday.extend({
    hearings: z.array(DiaryItemSchema),
    events: z.array(DiaryItemSchema),
    holidays: z.array(DiaryItemSchema),
  }),
);
const DIARY = ['Diary'];
const diaryNote =
  ' Advocates only, verified or not (client → 403 FORBIDDEN). Another advocate’s entry → 404.';

registry.registerPath({
  method: 'get',
  path: '/v1/diary',
  tags: DIARY,
  summary: 'Diary: hearings, appointments, reminders and court holidays in one list',
  description:
    'from / to: India calendar days (YYYY-MM-DD), both included, at most 92 days. kind: any of ' +
    'hearing, appointment, reminder, holiday (repeat or comma list). caseId: only that case ' +
    '(no holidays). Sorted by startsAt; hearings and holidays are all-day items (startsAt = IST ' +
    'midnight, allDay true) and come first on their day. Hearings: from cases that are not ' +
    'deleted (disposed included), hearing.status done | overdue | today | upcoming. Holidays: ' +
    'for your primary court and the courts of your open cases, each listed once with the courts ' +
    'it applies to (holiday.courts); a vacation overlapping the range is listed once with ' +
    'endDate. Not paged: nextCursor is always null.' +
    diaryNote,
  security: secured,
  request: { query: diarySchemas.diaryQuery },
  responses: {
    200: json(page(DiaryItemSchema), 'Diary items'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/diary/today',
  tags: DIARY,
  summary: 'Home screen: today (IST) hearings, appointments / reminders and holidays',
  description:
    'Hearings sorted by court name, then item number. hearing.board is null until display ' +
    'boards are built.' +
    diaryNote,
  security: secured,
  responses: { 200: json(DiaryTodaySchema, 'Today'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/diary/events',
  tags: DIARY,
  summary: 'Add an appointment or a reminder',
  description:
    'kind: appointment | reminder (hearings are added with POST /v1/cases/{id}/hearings). ' +
    'startsAt: ISO 8601 with Z or an offset, stored as UTC. durationMin (appointments only, ' +
    '1–1440). caseId: one of your cases (else 404). remindBeforeMin: up to 3 distinct minutes ' +
    'before startsAt (0–10080); default reminder [0], appointment [60]. Each reminder is sent as a ' +
    'push + in-app notification (GET /v1/notifications). Accepts Idempotency-Key.' +
    diaryNote,
  security: secured,
  request: {
    ...idempotencyHeader,
    body: {
      content: {
        'application/json': {
          schema: diarySchemas.createEventBody,
          example: {
            kind: 'appointment',
            title: 'Client meeting: Deshpande',
            startsAt: '2027-01-20T10:30:00+05:30',
            durationMin: 30,
            place: 'Chamber',
            remindBeforeMin: [60],
          },
        },
      },
    },
  },
  responses: {
    201: json(DiaryEventSchema, 'Created'),
    409: json(ErrorBody, 'IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/diary/events/{id}',
  tags: DIARY,
  summary: 'One appointment / reminder',
  description: diaryNote.trim(),
  security: secured,
  request: { params: diarySchemas.eventParams },
  responses: { 200: json(DiaryEventSchema, 'Entry'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/diary/events/{id}',
  tags: DIARY,
  summary: 'Edit an appointment / reminder',
  description:
    'Any field but kind; at least one; null clears an optional field. A new startsAt or ' +
    'remindBeforeMin moves the reminders.' +
    diaryNote,
  security: secured,
  request: { params: diarySchemas.eventParams, ...body(diarySchemas.patchEventBody) },
  responses: { 200: json(DiaryEventSchema, 'Updated'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/diary/events/{id}',
  tags: DIARY,
  summary: 'Delete an appointment / reminder (its reminders are cancelled)',
  description: diaryNote.trim(),
  security: secured,
  request: { params: diarySchemas.eventParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});

// ---------------------------------------------------------------------------
// Module 8: Limitation calculator (/v1/limitation)
// ---------------------------------------------------------------------------
const LimitationRuleSchema = registry.register('LimitationRule', limitationSchemas.limitationRule);
const LimitationResultSchema = registry.register('LimitationResult', limitationSchemas.calcResult);
const LimitationCalcSchema = registry.register(
  'LimitationCalculation',
  limitationSchemas.savedCalc,
);
const LIMITATION = ['Limitation'];
const limNote =
  ' Advocates only, verified or not (client → 403 FORBIDDEN). For reference only: every result ' +
  'carries a disclaimer.';
const calcRules =
  'Exactly one of ruleCode (an approved rule) or custom ({ days | months | years, label?, ' +
  'copyTimeExcludable? }). orderDate: the start date (YYYY-MM-DD). copyAppliedOn / ' +
  'copyReceivedOn: s.12(2) copy time, only if the rule allows it. courtId: an active court; ' +
  'without it s.4 (court closed → next working day) is skipped with a warning. Steps: s.12(1) ' +
  'start day not counted; months end on the same date or the month’s last day; s.12(2) excluded ' +
  'days = received − applied; s.4 with the court calendar. Uncertain days (vacation with filing ' +
  'not known, Saturday rule unknown) are never guessed: adjustedDeadline is the earliest possible ' +
  'date, latestPossibleDeadline the latest, certain false, with warnings. assumptions always ' +
  'lists the s.12(2) counting method. Unknown / draft / inactive rule → 422 ' +
  'LIMITATION_RULE_UNKNOWN (details.fields path ruleCode).';

registry.registerPath({
  method: 'get',
  path: '/v1/limitation/rules',
  tags: LIMITATION,
  summary: 'Limitation rules the calculator can use (approved + active), by code',
  description: 'q: part of the code, title or statute reference. Not paged.' + limNote,
  security: secured,
  request: { query: limitationSchemas.rulesQuery },
  responses: { 200: json(page(LimitationRuleSchema), 'Rules'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/limitation/calculate',
  tags: LIMITATION,
  summary: 'Calculate a last date (nothing is saved)',
  description: calcRules + limNote,
  security: secured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: limitationSchemas.calculateBody,
          example: {
            custom: { days: 30, label: 'Appeal (30 days)', copyTimeExcludable: true },
            orderDate: '2027-01-15',
            copyAppliedOn: '2027-01-18',
            copyReceivedOn: '2027-01-28',
            courtId: '0193c4a2-0000-7000-8000-000000000001',
          },
        },
      },
    },
  },
  responses: {
    200: json(LimitationResultSchema, 'Result'),
    422: json(ErrorBody, 'LIMITATION_RULE_UNKNOWN'),
    ...errors(400, 401, 403),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/limitation/calculations',
  tags: LIMITATION,
  summary: 'Save a calculation (diary entry + reminders 15 / 7 / 2 days before)',
  description:
    'The calculate body plus reviewedAck: true (required; anything else → 400), title?, ' +
    'caseId? (one of your cases, else 404), addToDiary (default true: a reminder entry at 10:00 ' +
    'IST on the last date). Recomputed on the server. Reminders at 09:00 IST 15, 7 and 2 days ' +
    'before the (earliest) last date; past ones are skipped. Accepts Idempotency-Key. ' +
    calcRules +
    limNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(limitationSchemas.saveCalcBody) },
  responses: {
    201: json(LimitationCalcSchema, 'Saved'),
    409: json(ErrorBody, 'IDEMPOTENCY_IN_PROGRESS'),
    422: json(ErrorBody, 'LIMITATION_RULE_UNKNOWN or IDEMPOTENCY_KEY_REUSED'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/limitation/calculations',
  tags: LIMITATION,
  summary: 'Your saved calculations, newest first',
  description:
    'caseId: only that case. daysRemaining is recalculated on every read. Calculations linked ' +
    'to a deleted case are hidden.' +
    limNote,
  security: secured,
  request: { query: limitationSchemas.listCalcsQuery },
  responses: { 200: json(page(LimitationCalcSchema), 'Calculations'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/limitation/calculations/{id}',
  tags: LIMITATION,
  summary: 'One saved calculation',
  description: 'Another advocate’s → 404.' + limNote,
  security: secured,
  request: { params: limitationSchemas.calcParams },
  responses: { 200: json(LimitationCalcSchema, 'Calculation'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/limitation/calculations/{id}',
  tags: LIMITATION,
  summary: 'Link / unlink a case or rename (the diary entry follows)',
  description: 'caseId (null unlinks), title. To recalculate, save a new one.' + limNote,
  security: secured,
  request: { params: limitationSchemas.calcParams, ...body(limitationSchemas.patchCalcBody) },
  responses: { 200: json(LimitationCalcSchema, 'Updated'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/limitation/calculations/{id}',
  tags: LIMITATION,
  summary: 'Delete a calculation, its diary entry and its reminders',
  description: limNote.trim(),
  security: secured,
  request: { params: limitationSchemas.calcParams },
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});

/**
 * 9c: every app-bearer route can answer 403 ACCOUNT_SUSPENDED (authenticate() checks the account on
 * each request), so it is added to all of them here instead of route by route.
 */
function addSuspendedResponses(doc: ReturnType<OpenApiGeneratorV3['generateDocument']>) {
  for (const item of Object.values(doc.paths ?? {})) {
    for (const op of Object.values(item as Record<string, unknown>)) {
      const operation = op as {
        security?: Record<string, unknown>[];
        responses?: Record<string, { description: string; content?: unknown }>;
      };
      if (!operation?.responses || !operation.security?.some((s) => 'bearerAuth' in s)) continue;
      const current = operation.responses['403'];
      if (!current) {
        operation.responses['403'] = {
          description: 'ACCOUNT_SUSPENDED',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
        };
      } else if (!current.description.includes('ACCOUNT_SUSPENDED')) {
        current.description += ' / ACCOUNT_SUSPENDED';
      }
    }
  }
  return doc;
}

// ---------------------------------------------------------------------------
// Admin: court directory + holidays (moderator, super)
// ---------------------------------------------------------------------------
const editorNote = ' Roles: moderator, super (verifier → 403).' + adminNote;
const AdminCourt = registry.register('AdminCourt', courtsAdminSchemas.adminCourt);
const ImportResult = registry.register('ImportResult', courtsAdminSchemas.importResult);
const csvImportBody = (example: string) => ({
  body: {
    required: true,
    content: { 'text/csv': { schema: z.string(), example } },
  },
});
const csvRules =
  ' Body: the CSV file, Content-Type text/csv (max 2 MB, 2000 rows). ?apply=true writes, ' +
  'anything else is a preview (nothing saved). Blank cell = leave unchanged (default on a new ' +
  'row); the word NULL = clear. Preview: 200 with per-row action (create / update / unchanged / ' +
  'error), changes, errors and warnings (non-.gov.in/.nic.in links). Apply with any row error → ' +
  '400 VALIDATION_FAILED, details.fields path rows.<row>.<column>, nothing saved. Accepts ' +
  'Idempotency-Key (use a new key for apply). Audited.';
registry.registerPath({
  method: 'get',
  path: '/v1/admin/courts',
  tags: ADMIN,
  summary: 'Court directory incl. inactive courts (A→Z)',
  description: 'active: true / false / all (default all).' + editorNote,
  security: adminSecured,
  request: { query: courtsAdminSchemas.adminCourtsQuery },
  responses: {
    200: json(
      z.object({
        items: z.array(courtsSchemas.courtItem.extend({ isActive: z.boolean() })),
        nextCursor: z.string().nullable(),
      }),
      'Courts',
    ),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/courts',
  tags: ADMIN,
  summary: 'Add a court',
  description:
    'name, kind, state required. Links must be https (official domains only, never guessed). ' +
    'parentCourtId: the High Court (or principal seat for a bench). Same name + state, or the ' +
    'same ecourtsCode → 409 COURT_EXISTS. Audited (court.create). Accepts Idempotency-Key.' +
    editorNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(courtsAdminSchemas.createCourtBody) },
  responses: { 201: json(AdminCourt, 'Created'), ...adminErrors(400, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/courts/import',
  tags: ADMIN,
  summary: 'Import courts from CSV (preview, or apply with ?apply=true)',
  description:
    'Columns (header row, any order; name, kind, state required): ' +
    courtsAdminSchemas.COURT_CSV_COLUMNS.join(', ') +
    '. Rows match an existing court by ecourts_code, else by (name, state). parent_name + ' +
    'parent_state (default: the row state) name the parent, in the file or the directory. ' +
    'lat/lng both or neither. links_verified_on: YYYY-MM-DD.' +
    csvRules +
    editorNote,
  security: adminSecured,
  request: {
    ...idempotencyHeader,
    query: courtsAdminSchemas.importQuery,
    ...csvImportBody(
      'name,kind,state,district,city,parent_name,parent_state,website_url,saturday_rule,subordinate_saturday_rule,source_url\n' +
        'Supreme Court of India,supreme_court,Delhi,New Delhi,New Delhi,,,https://www.sci.gov.in/,unknown,unknown,https://www.sci.gov.in/\n' +
        '"District and Sessions Court, Pune",district_court,Maharashtra,Pune,Pune,Bombay High Court,,https://pune.dcourts.gov.in/,,,https://pune.dcourts.gov.in/',
    ),
  },
  responses: { 200: json(ImportResult, 'Preview or result'), ...adminErrors(400, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/courts/{id}',
  tags: ADMIN,
  summary: 'One court, every field (any status)',
  description: editorNote.trim(),
  security: adminSecured,
  request: { params: courtsSchemas.courtIdParams },
  responses: { 200: json(AdminCourt, 'Court'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/courts/{id}',
  tags: ADMIN,
  summary: 'Edit a court (isActive=false hides it everywhere; courts are never deleted)',
  description:
    'Any subset of the create fields; null clears an optional field. A parent that would make a ' +
    'loop → 400. Audited with before/after (court.update). A field changed here is locked: the ' +
    'court sync never writes it again (lockedFields; send lockedFields to change the list).' +
    editorNote,
  security: adminSecured,
  request: { params: courtsSchemas.courtIdParams, ...body(courtsAdminSchemas.updateCourtBody) },
  responses: { 200: json(AdminCourt, 'Updated'), ...adminErrors(400, 404, 409) },
});
const AdminCourtRequest = registry.register(
  'AdminCourtRequest',
  courtRequestSchemas.adminCourtRequestItem,
);
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-requests',
  tags: ADMIN,
  summary: 'Court not listed: requests from users (newest first)',
  description: 'status: pending (default), approved, merged, rejected or all.' + editorNote,
  security: adminSecured,
  request: { query: courtRequestSchemas.adminCourtRequestsQuery },
  responses: {
    200: json(
      z.object({ items: z.array(AdminCourtRequest), nextCursor: z.string().nullable() }),
      'Requests',
    ),
    ...adminErrors(400),
  },
});
const courtRequestActions = [
  {
    action: 'approve',
    summary: 'Approve: create the court',
    description:
      'kind required; any other court field overrides what the user wrote. A court with that ' +
      'name and state already exists → 409 COURT_EXISTS (merge instead).',
    schema: courtRequestSchemas.approveCourtRequestBody,
  },
  {
    action: 'merge',
    summary: 'Merge: the court was already listed',
    description: 'courtId: the active court the user should pick.',
    schema: courtRequestSchemas.mergeCourtRequestBody,
  },
  {
    action: 'reject',
    summary: 'Reject with a reason (the user sees it)',
    description: 'The reason is shown to the user.',
    schema: courtRequestSchemas.rejectCourtRequestBody,
  },
] as const;
for (const a of courtRequestActions) {
  registry.registerPath({
    method: 'post',
    path: `/v1/admin/court-requests/{id}/${a.action}`,
    tags: ADMIN,
    summary: a.summary,
    description:
      `${a.description} Already decided → 409 COURT_REQUEST_DECIDED. Audited ` +
      `(court_request.${a.action}). Accepts Idempotency-Key.` +
      editorNote,
    security: adminSecured,
    request: {
      ...idempotencyHeader,
      params: courtRequestSchemas.courtRequestIdParams,
      ...body(a.schema),
    },
    responses: { 200: json(AdminCourtRequest, 'Decided'), ...adminErrors(400, 404, 409) },
  });
}
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-holidays',
  tags: ADMIN,
  summary: 'Holidays in a range (with ids, for editing)',
  description:
    'from/to ≤ 366 days. courtId: what applies to that court; state: national + that state; ' +
    'neither: every row in the range.' +
    editorNote,
  security: adminSecured,
  request: { query: courtsAdminSchemas.adminHolidaysQuery },
  responses: {
    200: json(z.object({ items: z.array(Holiday), nextCursor: z.null() }), 'Holidays'),
    ...adminErrors(400, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/court-holidays',
  tags: ADMIN,
  summary: 'Add a holiday or vacation',
  description:
    'scope national (no state, no court) / state (state) / court (courtId, appliesTo all). ' +
    'appliesTo all / high_court / subordinate. endDate for ranges. filingOpen only on vacations ' +
    '(null = unknown). The same scope + appliesTo + kind + date → 409 HOLIDAY_EXISTS. Audited ' +
    '(court_holiday.create). Accepts Idempotency-Key.' +
    editorNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(courtsAdminSchemas.createHolidayBody) },
  responses: { 201: json(Holiday, 'Created'), ...adminErrors(400, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/court-holidays/import',
  tags: ADMIN,
  summary: 'Import holidays from CSV (preview, or apply with ?apply=true)',
  description:
    'Columns (date, name, scope required): ' +
    courtsAdminSchemas.HOLIDAY_CSV_COLUMNS.join(', ') +
    '. kind defaults to holiday, applies_to to all. Court rows name the court by court_name + ' +
    'court_state (import courts first). Rows match by (court, state, date, applies_to, kind); ' +
    'name, end_date, filing_open and source_url are updated.' +
    csvRules +
    editorNote,
  security: adminSecured,
  request: {
    ...idempotencyHeader,
    query: courtsAdminSchemas.importQuery,
    ...csvImportBody(
      'date,end_date,name,kind,scope,state,applies_to,filing_open,source_url\n' +
        '2027-01-26,,Republic Day,holiday,national,,all,,\n' +
        '2027-05-10,2027-06-06,Summer vacation (example dates),vacation,state,Maharashtra,high_court,,',
    ),
  },
  responses: { 200: json(ImportResult, 'Preview or result'), ...adminErrors(400, 409) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/admin/court-holidays/{id}',
  tags: ADMIN,
  summary: 'Delete a holiday (edit = delete + add)',
  description: 'Audited with the deleted row (court_holiday.delete).' + editorNote,
  security: adminSecured,
  request: { params: courtsAdminSchemas.holidayIdParams },
  responses: { 204: { description: 'Deleted' }, ...adminErrors(400, 404) },
});

// ---------------------------------------------------------------------------
// Admin: limitation rules (moderator, super; approve: super only)
// ---------------------------------------------------------------------------
const AdminLimitationRule = registry.register(
  'AdminLimitationRule',
  limitationSchemas.adminLimitationRule,
);
const ruleNote =
  ' Roles: moderator, super (verifier → 403). New and imported rules are drafts; the app only ' +
  'uses approved, active rules. Changing days / months / startEvent / copyTimeExcludable on an ' +
  'approved rule sends it back to draft. Audited.' +
  adminNote;
registry.registerPath({
  method: 'get',
  path: '/v1/admin/limitation-rules',
  tags: ADMIN,
  summary: 'Limitation rules, draft and approved (by code)',
  description: 'status: draft | approved. q: part of code, title or statute reference.' + ruleNote,
  security: adminSecured,
  request: { query: limitationSchemas.adminRulesQuery },
  responses: { 200: json(page(AdminLimitationRule), 'Rules'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/limitation-rules',
  tags: ADMIN,
  summary: 'Add a limitation rule (draft)',
  description:
    'code (upper-cased), title, statuteRef and exactly one of days / months / years required. ' +
    'Same code → 409 LIMITATION_RULE_EXISTS. Accepts Idempotency-Key.' +
    ruleNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(limitationSchemas.createRuleBody) },
  responses: {
    201: json(AdminLimitationRule, 'Created'),
    409: json(ErrorBody, 'LIMITATION_RULE_EXISTS'),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/limitation-rules/import',
  tags: ADMIN,
  summary: 'Import limitation rules from CSV (preview, or apply with ?apply=true)',
  description:
    'Columns (code, title, statute_ref required): ' +
    limitationSchemas.RULE_CSV_COLUMNS.join(', ') +
    '. Exactly one of period_days / period_months per row (years as months, 3 years = 36). ' +
    'Matched on code. Body: the CSV, Content-Type text/csv. Apply with any row error → 400, ' +
    'details.fields path rows.<row>.<column>, nothing saved. Accepts Idempotency-Key.' +
    ruleNote,
  security: adminSecured,
  request: {
    ...idempotencyHeader,
    query: courtsAdminSchemas.importQuery,
    ...csvImportBody(
      'code,title,statute_ref,period_days,period_months,start_event,copy_time_excludable,notes,source\n' +
        'LA-ART-116A,Appeal under the CPC to a High Court,"Limitation Act 1963, Sch., Art. 116(a)",90,,Date of the decree or order,true,,Limitation Act 1963',
    ),
  },
  responses: { 200: json(ImportResult, 'Preview or result'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/limitation-rules/{id}',
  tags: ADMIN,
  summary: 'One limitation rule',
  description: ruleNote.trim(),
  security: adminSecured,
  request: { params: limitationSchemas.ruleParams },
  responses: { 200: json(AdminLimitationRule, 'Rule'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/limitation-rules/{id}',
  tags: ADMIN,
  summary: 'Edit a limitation rule',
  description:
    'Any field, at least one. isActive: false hides it from the app (rules are never deleted). ' +
    'A code already used → 409 LIMITATION_RULE_EXISTS.' +
    ruleNote,
  security: adminSecured,
  request: { params: limitationSchemas.ruleParams, ...body(limitationSchemas.patchRuleBody) },
  responses: {
    200: json(AdminLimitationRule, 'Updated'),
    409: json(ErrorBody, 'LIMITATION_RULE_EXISTS'),
    ...adminErrors(400, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/limitation-rules/{id}/approve',
  tags: ADMIN,
  summary: 'Approve a limitation rule (super only)',
  description:
    'draft → approved; already approved → no change. Role: super only (moderator → 403). ' +
    'Audited.' +
    adminNote,
  security: adminSecured,
  request: { params: limitationSchemas.ruleParams },
  responses: { 200: json(AdminLimitationRule, 'Approved'), ...adminErrors(400, 404) },
});

// ---------------------------------------------------------------------------
// Module 12: Leads (/v1/leads) — spec-v2 §5
// ---------------------------------------------------------------------------
const LEADS = ['Leads'];
const LeadSchema = registry.register('Lead', leadsSchemas.leadSchema);
const LeadDetailSchema = registry.register('LeadDetail', leadsSchemas.leadDetailSchema);
const LeadActivitySchema = registry.register('LeadActivity', leadsSchemas.activitySchema);
const LeadSummarySchema = registry.register('LeadSummary', leadsSchemas.leadSummarySchema);
const leadNote =
  ' Verified advocates only (client → 403 FORBIDDEN, unverified → 403 ADVOCATE_NOT_VERIFIED). ' +
  "Owner only: another advocate's lead, a deleted one or a missing one → 404.";
const stageNote =
  ' Pipeline: new → contacted → consultation → quoted → retained (forward, skipping allowed); ' +
  'any open stage → closed; closed → contacted (reopen); retained is final. Anything else → 422 ' +
  'LEAD_STAGE_INVALID with details { from, to, allowed[], route? }.';
const leadId = { params: leadsSchemas.leadParams };
const leadOk = (description: string) => json(LeadSchema, description);

registry.registerPath({
  method: 'get',
  path: '/v1/leads',
  tags: LEADS,
  summary: 'List your leads',
  description:
    'stage: open (default: new, contacted, consultation, quoted) | all | one stage. q (2–80): part ' +
    'of the name, enquiry, area or source detail; with 4+ digits also the phone. source, ' +
    'matterType: exact. Newest received first; page with nextCursor. **deleted=true**: ' +
    '"Recently deleted": your leads deleted in the last 30 days (restorable with POST ' +
    '/v1/leads/{id}/restore), newest delete first, each with deletedAt; stage then defaults to ' +
    'all. deletedAt is null everywhere else.' +
    leadNote,
  security: secured,
  request: { query: leadsSchemas.listLeadsQuery },
  responses: { 200: json(page(LeadSchema), 'Leads'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/leads/summary',
  tags: LEADS,
  summary: 'Stats card + pipeline bar',
  description:
    'open = leads in open stages; retained = all retained leads; feesQuotedPaise = sum of fees of ' +
    'leads now in `quoted`; byStage = counts per stage. Deleted leads are not counted.' +
    leadNote,
  security: secured,
  responses: { 200: json(LeadSummarySchema, 'Summary'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads',
  tags: LEADS,
  summary: 'Add a lead (manual)',
  description:
    'Required: name, source (referral | walk_in | phone_call | network | other; client_app is set ' +
    'by the server only). phone: Indian mobile, stored +91…. Unknown fields → 400 naming each. ' +
    'Starts in stage new (counts in GET /v1/me counts.newLeads). Accepts Idempotency-Key.' +
    leadNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(leadsSchemas.createLeadBody) },
  responses: { 201: leadOk('Created'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/leads/{id}',
  tags: LEADS,
  summary: 'A lead with its timeline',
  description: 'activities: newest first (up to 100).' + leadNote,
  security: secured,
  request: leadId,
  responses: { 200: json(LeadDetailSchema, 'Lead'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/leads/{id}',
  tags: LEADS,
  summary: 'Edit contact or enquiry fields',
  description:
    'Any of name, phone, email, matterType, area, sourceDetail, enquiry (null clears an optional ' +
    'one). Any stage.' +
    leadNote,
  security: secured,
  request: { ...leadId, ...body(leadsSchemas.patchLeadBody) },
  responses: { 200: leadOk('Updated'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/leads/{id}',
  tags: LEADS,
  summary: 'Delete a lead (restorable for 30 days)',
  description:
    'Soft delete. Its follow-up reminder and any future consultation appointment are removed from ' +
    'the diary. Purged 30 days later. A live consultation request of the client is ended like ' +
    'closing the lead (see /stage); restoring the lead does not bring it back.' +
    leadNote,
  security: secured,
  request: leadId,
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/restore',
  tags: LEADS,
  summary: 'Restore a deleted lead (within 30 days)',
  description:
    'Not deleted, or deleted more than 30 days ago → 404. Diary entries removed by the delete ' +
    'are not brought back.' +
    leadNote,
  security: secured,
  request: leadId,
  responses: { 200: leadOk('Restored'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/stage',
  tags: LEADS,
  summary: 'Mark contacted, close (Not a fit / lost / ...) or reopen',
  description:
    'stage: contacted | closed. closed needs reason (not_a_fit | lost | duplicate | other; use ' +
    '/refer for referred) and removes the follow-up and any future consultation from the diary. ' +
    'Closing also ends the client’s live consultation request: pending / proposed → declined, ' +
    'booked → cancelled (push to the client without the reason; diary and reminders removed). A ' +
    'booked time that has already started is left for complete / no-show. ' +
    'contacted on a closed lead reopens it (not the request). consultation / quoted / retained have their own routes.' +
    stageNote +
    leadNote,
  security: secured,
  request: { ...leadId, ...body(leadsSchemas.stageBody) },
  responses: { 200: leadOk('Lead'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/activities',
  tags: LEADS,
  summary: 'Log a Call / WhatsApp / Chat tap or a note',
  description:
    'kind: called | whatsapp | chat | note (note needs text). A call/WhatsApp/chat on a new lead ' +
    'moves it to contacted.' +
    leadNote,
  security: secured,
  request: { ...leadId, ...body(leadsSchemas.activityBody) },
  responses: { 201: json(LeadActivitySchema, 'Logged'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/consultation',
  tags: LEADS,
  summary: 'Book (or move) the consultation',
  description:
    'startsAt (future, within a year), durationMin 5–480, mode in_person | call | video, place?. ' +
    'Creates a diary appointment "Consultation: <name>" (reminder 60 min before) or moves it; ' +
    'stage consultation. Allowed from new, contacted, consultation. Accepts Idempotency-Key. A ' +
    'client_app lead whose consultation request is still live (pending, proposed, accepted) → 409 ' +
    'LEAD_HAS_CONSULTATION { consultationId, status, route }: the time is set through the request.' +
    stageNote +
    leadNote,
  security: secured,
  request: { ...leadId, ...idempotencyHeader, ...body(leadsSchemas.consultationBody) },
  responses: { 200: leadOk('Lead'), ...errors(400, 401, 403, 404, 409, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/quote',
  tags: LEADS,
  summary: 'Fee quoted',
  description:
    'amountPaise (≥ 0), note?. Stage quoted; again while quoted updates the amount.' +
    stageNote +
    leadNote,
  security: secured,
  request: { ...leadId, ...body(leadsSchemas.quoteBody) },
  responses: { 200: leadOk('Lead'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/convert',
  tags: LEADS,
  summary: 'Convert to a case (retained)',
  description:
    'Creates a case: title (default: the lead name), caseType (default: the matter type, else ' +
    'other), courtId (an active court, else 400). The lead name + phone become the case client ' +
    '(no invite). Module 15c: a client_app lead whose request the advocate agreed to (accepted, ' +
    'completed, no-show or later cancelled), from an active client account not blocked either way, ' +
    'links the case to that client and shares it (clientLinked: true; audited case.client_link; ' +
    'case.shared push to the client). Every other lead: no link (clientLinked: false); never by ' +
    'phone or email. The enquiry is added as an internal case note. The lead ' +
    'becomes retained (final) with caseId; its follow-up reminder is removed. Audited ' +
    '(lead.convert). Accepts Idempotency-Key.' +
    stageNote +
    leadNote,
  security: secured,
  request: { ...leadId, ...idempotencyHeader, ...body(leadsSchemas.convertBody) },
  responses: {
    201: json(leadsSchemas.convertResponse, '{ caseId, lead }'),
    ...errors(400, 401, 403, 404, 422),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/reminder',
  tags: LEADS,
  summary: 'Follow-up reminder (diary + push)',
  description:
    'at: a future time within a year, or null to remove it. Creates or moves a diary reminder ' +
    '"Follow up: <name>"; at that time a lead.follow_up push (generic text) is sent. Moving or ' +
    'deleting it in the diary updates followUpAt. Open leads only (else 422 LEAD_STAGE_INVALID).' +
    leadNote,
  security: secured,
  request: { ...leadId, ...body(leadsSchemas.reminderBody) },
  responses: { 200: leadOk('Lead'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/leads/{id}/refer',
  tags: LEADS,
  summary: 'Refer the lead to another advocate',
  description:
    'advocateId: a verified advocate, active, not deleted, not blocked either way (else 422 ' +
    'LEAD_REFER_TARGET_INVALID); yourself → 422 LEAD_REFER_SELF. They get a copy (source ' +
    'referral, sourceDetail "Adv. <your name>", stage new) and a lead.new push (generic text). ' +
    'This lead is closed with reason referred. Open leads only. A live consultation request from ' +
    'the client → 409 LEAD_HAS_CONSULTATION { consultationId, status }: end it first. Audited (lead.refer). Accepts ' +
    'Idempotency-Key.' +
    leadNote,
  security: secured,
  request: { ...leadId, ...idempotencyHeader, ...body(leadsSchemas.referBody) },
  responses: { 200: leadOk('This lead, now closed'), ...errors(400, 401, 403, 404, 409, 422) },
});

// ---------------------------------------------------------------------------
// Module 15a: Consultation requests (/v1/consultations) — plans/15-consultations.md
// ---------------------------------------------------------------------------
const CONSULTATIONS = ['Consultations'];
const ConsultationSchema = registry.register(
  'Consultation',
  consultationsSchemas.consultationSchema,
);
const consultationNote =
  ' Not yours, or blocked either way with the other side → 404. chatThreadId: the chat with the ' +
  'other side, from the moment the request is accepted (null before); videoAvailable is false (no video yet). leadId: the advocate only.';
const stateNote =
  ' From any other status → 409 CONSULTATION_STATE_CONFLICT with details { status, allowed[] } ' +
  '(allowed = the actions this side may take now). An open request past expiresAt is expired first.';
const consultationId = { params: consultationsSchemas.consultationParams };
const consultationOk = (description: string) => json(ConsultationSchema, description);
const advocateOnly =
  ' Verified advocate who received the request (client → 403 FORBIDDEN, unverified → 403 ' +
  'ADVOCATE_NOT_VERIFIED, another advocate → 404).';
const clientOnly = ' The client who sent the request (advocate → 403 FORBIDDEN).';

registry.registerPath({
  method: 'post',
  path: '/v1/consultations',
  tags: CONSULTATIONS,
  summary: 'Request a consultation (client)',
  description:
    'Clients only. advocateId: an advocate Nearby / search would show (verified, active, not ' +
    'blocked either way; availability not needed), else 404. description: 10–2000 characters. ' +
    "preferredAt: one optional time the client proposes. lat/lng (together, optional): the client's " +
    'position, used only for distanceKm (rounded), not stored. Starts pending; expires after 72 h ' +
    "with no reply. Creates the advocate's lead (source client_app, no phone/email) in the same " +
    'transaction and pushes consultation.new { consultationId, leadId } to the advocate. Limits: ' +
    'one open request per advocate (409 CONSULTATION_ALREADY_OPEN, details.consultation { id, ' +
    'status }); at most 5 open requests (429 CONSULTATION_LIMIT_REACHED, details { scope: "open", ' +
    'limit }); at most 10 new requests in 24 h (429 CONSULTATION_LIMIT_REACHED, details { scope: ' +
    '"day", limit, retryAt }); 7 days after this advocate declined you (429 CONSULTATION_COOLDOWN, ' +
    'details { days, retryAt }). 429s send Retry-After when a time is known. Accepts Idempotency-Key.',
  security: secured,
  request: { ...idempotencyHeader, ...body(consultationsSchemas.createConsultationBody) },
  responses: {
    402: json(ErrorBody, 'Plan limit reached (PLAN_LIMIT_REACHED)'),
    201: consultationOk('Created (pending)'),
    ...errors(400, 401, 403, 404, 409, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/consultations',
  tags: CONSULTATIONS,
  summary: 'My requests (client) / Client requests (advocate)',
  description:
    'A client sees the requests they sent; an advocate the requests they received. status: open ' +
    '(default: pending + proposed) | pending | proposed | accepted | ended (declined, withdrawn, ' +
    'expired) | all. Newest first; page with nextCursor.' +
    consultationNote,
  security: secured,
  request: { query: consultationsSchemas.listConsultationsQuery },
  responses: { 200: json(page(ConsultationSchema), 'Requests'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/consultations/{id}',
  tags: CONSULTATIONS,
  summary: 'One request',
  description: 'The client who sent it or the advocate who received it.' + consultationNote,
  security: secured,
  request: consultationId,
  responses: { 200: consultationOk('Request'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/accept',
  tags: CONSULTATIONS,
  summary: 'Accept (advocate), with or without a time',
  description:
    'pending → accepted. With startsAt (+ durationMin 5–480, mode in_person | call | video, place ' +
    'optional): booked at once; the lead moves to consultation with a diary appointment. With no ' +
    'time: talk first; the lead moves new → contacted. Pushes consultation.accepted to the client.' +
    advocateOnly +
    stateNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.acceptBody) },
  responses: { 200: consultationOk('Accepted'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/propose',
  tags: CONSULTATIONS,
  summary: 'Propose one time (advocate)',
  description:
    'pending | proposed → proposed (proposing again replaces the time). The client confirms it. ' +
    'expiresAt = 72 h from now or startsAt, whichever is first. Lead new → contacted. Pushes ' +
    'consultation.proposed to the client.' +
    advocateOnly +
    stateNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.proposeBody) },
  responses: { 200: consultationOk('Proposed'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/decline',
  tags: CONSULTATIONS,
  summary: 'Decline (advocate)',
  description:
    'pending → declined (reason optional, ≤ 300; shown to the client in the app, never in the ' +
    'push). The lead is closed (not_a_fit). The client can ask this advocate again after 7 days. ' +
    'Pushes consultation.declined to the client.' +
    advocateOnly +
    stateNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.declineBody) },
  responses: { 200: consultationOk('Declined'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/confirm',
  tags: CONSULTATIONS,
  summary: 'Confirm the proposed time (client)',
  description:
    'proposed → accepted at the proposed time; the lead moves to consultation with a diary ' +
    'appointment. Confirming an already accepted request returns it unchanged (200). Pushes ' +
    'consultation.confirmed { consultationId, leadId } to the advocate.' +
    clientOnly +
    stateNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.confirmBody) },
  responses: { 200: consultationOk('Accepted'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/withdraw',
  tags: CONSULTATIONS,
  summary: 'Withdraw (client)',
  description:
    'pending | proposed → withdrawn (reason optional, ≤ 300). The lead is closed (lost). No push ' +
    '(realtime consultation:updated only).' +
    clientOnly +
    stateNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.withdrawBody) },
  responses: { 200: consultationOk('Withdrawn'), ...errors(400, 401, 403, 404, 409) },
});

// Module 15b: booked consultations
const bookedNote =
  ' Accepted consultations only (else 409 CONSULTATION_STATE_CONFLICT { status, allowed[] }).';
const partyNote =
  ' The client of the consultation, or its advocate (verified; unverified → 403 ' +
  'ADVOCATE_NOT_VERIFIED). Anyone else → 404.';
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/reschedule',
  tags: CONSULTATIONS,
  summary: 'Propose a new time (client or advocate)',
  description:
    'Proposes a new time for a booked consultation; the other side confirms or rejects. The booked ' +
    'time stays until confirmed (`reschedule` in the response shows the open proposal). durationMin / ' +
    'mode / place default to the booked ones. Before the start only (409 CONSULTATION_STARTED). One ' +
    'open proposal at a time (409 CONSULTATION_RESCHEDULE_PENDING). Pushes ' +
    'consultation.reschedule_proposed to the other side.' +
    partyNote +
    bookedNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.rescheduleBody) },
  responses: { 200: consultationOk('Proposed'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/reschedule/confirm',
  tags: CONSULTATIONS,
  summary: 'Confirm the proposed new time (the other side)',
  description:
    'The new time is booked: the diary appointment moves, the client reminders move. No proposal → ' +
    '409 CONSULTATION_NO_RESCHEDULE; your own proposal → 409 CONSULTATION_RESCHEDULE_OWN; the proposed ' +
    'time has passed → 409 CONSULTATION_RESCHEDULE_PAST. Pushes consultation.rescheduled to the side ' +
    'that proposed.' +
    partyNote +
    bookedNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.emptyBody) },
  responses: { 200: consultationOk('Rescheduled'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/reschedule/reject',
  tags: CONSULTATIONS,
  summary: 'Reject the proposed new time (the other side)',
  description:
    'The booked time stays. Same 409 codes as confirm. Pushes consultation.reschedule_rejected to the ' +
    'side that proposed.' +
    partyNote +
    bookedNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.emptyBody) },
  responses: { 200: consultationOk('Rejected'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/cancel',
  tags: CONSULTATIONS,
  summary: 'Cancel a booked consultation (client or advocate)',
  description:
    'accepted → cancelled (reason optional, ≤ 200). Before the start only (409 CONSULTATION_STARTED); ' +
    'any time when no time is set. The diary appointment and the client reminders are removed; the ' +
    'lead stays open (a timeline line is added). Pushes consultation.cancelled to the other side.' +
    partyNote +
    bookedNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.cancelBody) },
  responses: { 200: consultationOk('Cancelled'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/complete',
  tags: CONSULTATIONS,
  summary: 'Mark completed (advocate)',
  description:
    'accepted → completed, after the start (409 CONSULTATION_NOT_STARTED before it; any time when no ' +
    'time is set). The lead keeps its stage (quote / convert as usual). Pushes consultation.completed ' +
    'to the client.' +
    advocateOnly +
    bookedNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.emptyBody) },
  responses: { 200: consultationOk('Completed'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/consultations/{id}/no-show',
  tags: CONSULTATIONS,
  summary: 'Mark the client as not attending (advocate)',
  description:
    'accepted → no_show, after the start only (409 CONSULTATION_NOT_STARTED). The lead stays open. ' +
    'Pushes consultation.no_show to the client.' +
    advocateOnly +
    bookedNote,
  security: secured,
  request: { ...consultationId, ...body(consultationsSchemas.emptyBody) },
  responses: { 200: consultationOk('No-show'), ...errors(400, 401, 403, 404, 409) },
});

// ---------------------------------------------------------------------------
// Module 15c: Client view (/v1/client) + case link / unlink — plans/15-consultations.md
// ---------------------------------------------------------------------------
const CLIENT_VIEW = ['Client view'];
const ClientCaseSchema = registry.register('ClientCase', clientSchemas.clientCaseSchema);
const ClientCaseDetailSchema = registry.register(
  'ClientCaseDetail',
  clientSchemas.clientCaseDetailSchema,
);
const ClientDocumentSchema = registry.register(
  'ClientDocument',
  clientSchemas.clientDocumentSchema,
);
const clientViewNote =
  ' Clients only (advocate → 403). A case is visible only when it is linked to you (the advocate ' +
  'converted the lead from your own consultation request), shared with you, not deleted, and you ' +
  'and the advocate have not blocked each other; anything else → 404. Whitelisted fields only: ' +
  'never internal notes, unshared fees, private / evidence documents.';
const clientCaseId = { params: clientSchemas.clientCaseParams };

registry.registerPath({
  method: 'get',
  path: '/v1/client/home',
  tags: CLIENT_VIEW,
  summary: 'Client home',
  description:
    'nextHearing (earliest open hearing from today on a visible, not-disposed case; reachBy is always ' +
    'null), advocates of my visible cases (chatThreadId: the consultation chat thread with that advocate, ' +
    'null if there is none yet), shared documents ' +
    '(count + latest 5), openRequests (pending + proposed consultation requests).' +
    clientViewNote,
  security: secured,
  responses: { 200: json(clientSchemas.clientHomeSchema, 'Home'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/client/cases',
  tags: CLIENT_VIEW,
  summary: 'My cases (shared with me)',
  description:
    'status: all (default) | active | disposed. Newest first; page with nextCursor.' +
    clientViewNote,
  security: secured,
  request: { query: clientSchemas.listClientCasesQuery },
  responses: { 200: json(page(ClientCaseSchema), 'Cases'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/client/cases/{id}',
  tags: CLIENT_VIEW,
  summary: 'A shared case',
  description:
    'Adds every hearing (newest first), notes with internal = false (newest first), fees only when ' +
    'the advocate shares fees (else fees: null), and the number of client documents.' +
    clientViewNote,
  security: secured,
  request: clientCaseId,
  responses: { 200: json(ClientCaseDetailSchema, 'Case'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/client/cases/{id}/documents',
  tags: CLIENT_VIEW,
  summary: 'Documents of a shared case',
  description:
    'Documents with access = client, not deleted, newest first. Download with GET ' +
    '/v1/files/{fileId}/url (works only for these).' +
    clientViewNote,
  security: secured,
  request: { ...clientCaseId, query: clientSchemas.listDocsOfCaseQuery },
  responses: { 200: json(page(ClientDocumentSchema), 'Documents'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/client/documents',
  tags: CLIENT_VIEW,
  summary: 'All documents shared with me',
  description:
    'access = client documents across my visible cases, newest first; caseId narrows to one ' +
    '(a case I cannot see → 404).' +
    clientViewNote,
  security: secured,
  request: { query: clientSchemas.listClientDocumentsQuery },
  responses: { 200: json(page(ClientDocumentSchema), 'Documents'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/client/cases/{id}/link',
  tags: CLIENT_VIEW,
  summary: 'Leave a case (client)',
  description:
    'Removes my link to the case (shared or not): I lose the view at once; the advocate keeps the ' +
    'case. Audited (case.client_leave). Not linked to me / deleted → 404.' +
    clientViewNote,
  security: secured,
  request: clientCaseId,
  responses: { 204: { description: 'Left' }, ...errors(400, 401, 403, 404) },
});

// ---------------------------------------------------------------------------
// Module 13: My notes (/v1/notes) — spec-v2 §6
// ---------------------------------------------------------------------------
const NOTES = ['My notes'];
const NoteSchema = registry.register('Note', notesSchemas.noteSchema);
const noteAccess =
  " Advocates only, verified or not (client → 403 FORBIDDEN). Owner only: another advocate's " +
  'note, a deleted one or a missing one → 404. Private: never shown to clients or admins, never ' +
  'in push text or logs.';
const conflictNote =
  ' ifEditedAt = the editedAt you last received; if the note changed since → 409 NOTE_CONFLICT ' +
  'with details.note = the current note (show "Changed on another device").';
const noteId = { params: notesSchemas.noteParams };
const noteOk = (description: string) => json(NoteSchema, description);

registry.registerPath({
  method: 'get',
  path: '/v1/notes',
  tags: NOTES,
  summary: 'List your notes (pinned first, then most recently edited)',
  description:
    'Filters: tag, caseId (only while that case is live), pinned (true|false). q: full-text prefix ' +
    'search over the title, body and checklist items (every word must match the start of a word; ' +
    'English, Marathi, Hindi). deleted=true → "Recently deleted" (deleted within 30 days, newest ' +
    'delete first, with deletedAt). Page with nextCursor.' +
    noteAccess,
  security: secured,
  request: { query: notesSchemas.listNotesQuery },
  responses: { 200: json(page(NoteSchema), 'Notes'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/notes',
  tags: NOTES,
  summary: 'Create a note (text and/or checklist)',
  description:
    'At least a title, some body text or one checklist item. tag: general (default) | arguments | ' +
    'todo | client_call | court | research. checklist: up to 200 items { id (1–40, unique, made by ' +
    'the app), text (1–500), done }. caseId: your own live case (else 404). Accepts ' +
    'Idempotency-Key.' +
    noteAccess,
  security: secured,
  request: { ...idempotencyHeader, ...body(notesSchemas.createNoteBody) },
  responses: { 201: noteOk('Created'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/notes/{id}',
  tags: NOTES,
  summary: 'A note',
  description:
    'case is null while the linked case is deleted (it shows again if the case is restored). ' +
    'voice has no URL: GET /v1/files/{fileId}/url.' +
    noteAccess,
  security: secured,
  request: noteId,
  responses: { 200: noteOk('Note'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/notes/{id}',
  tags: NOTES,
  summary: 'Edit a note, or pin / unpin it',
  description:
    'Content fields: title, body, tag, caseId (null clears), checklist (the whole array). They need ' +
    'ifEditedAt (missing → 400) and move editedAt.' +
    conflictNote +
    ' pinned alone needs no ifEditedAt and does not change editedAt.' +
    noteAccess,
  security: secured,
  request: { ...noteId, ...body(notesSchemas.patchNoteBody) },
  responses: {
    200: noteOk('Updated'),
    409: json(ErrorBody, 'NOTE_CONFLICT (details.note = the current note)'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/notes/{id}',
  tags: NOTES,
  summary: 'Delete a note (restorable for 30 days)',
  description:
    'Soft delete; its reminder is removed from the diary (no push). Purged 30 days later with its ' +
    'voice recording.' +
    noteAccess,
  security: secured,
  request: noteId,
  responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/notes/{id}/restore',
  tags: NOTES,
  summary: 'Restore a deleted note (within 30 days)',
  description:
    'Not deleted, or deleted more than 30 days ago → 404. A reminder still in the future comes ' +
    'back; one whose time has passed does not.' +
    noteAccess,
  security: secured,
  request: noteId,
  responses: { 200: noteOk('Restored'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/notes/{id}/reminder',
  tags: NOTES,
  summary: 'Set, move or remove the note reminder',
  description:
    'at: a future time within a year, or null to remove. One reminder per note: a diary reminder ' +
    '(event.noteId set) with a note.reminder push at that time; the push text is always generic. ' +
    'Moving or deleting it in the Diary updates reminderAt. Needs no ifEditedAt; editedAt does not ' +
    'change.' +
    noteAccess,
  security: secured,
  request: { ...noteId, ...body(notesSchemas.reminderBody) },
  responses: { 200: noteOk('Updated'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/notes/{id}/voice',
  tags: NOTES,
  summary: 'Attach, replace or remove the voice note',
  description:
    'fileId: a finished upload of yours with purpose note_voice (m4a/aac/mp3, up to 10 min and ' +
    '15 MB; send durationSec when uploading), or null to remove. Wrong purpose → 400; not yours → ' +
    '404; upload not finished → 409 UPLOAD_NOT_COMPLETE; attached to another note → 409 ' +
    'FILE_IN_USE. A replaced or removed recording is deleted and its space returned. No ' +
    'transcription.' +
    conflictNote +
    noteAccess,
  security: secured,
  request: { ...noteId, ...body(notesSchemas.voiceBody) },
  responses: {
    200: noteOk('Updated'),
    409: json(ErrorBody, 'NOTE_CONFLICT / UPLOAD_NOT_COMPLETE / FILE_IN_USE'),
    ...errors(400, 401, 403, 404),
  },
});

// ---------------------------------------------------------------------------
// Module 9: Notifications (/v1/notifications) — push only for now
// ---------------------------------------------------------------------------
const NOTIFICATIONS = ['Notifications'];
const NotificationItem = registry.register('NotificationItem', notifSchemas.notificationItem);
const NotificationPrefs = registry.register('NotificationPrefs', notifSchemas.prefsResponse);
const notifNote =
  ' Any signed-in app user (client or advocate); only your own notifications. Rows are written by ' +
  'the server (reminders, verification, account changes). The push token is sent with PUT ' +
  '/v1/me/devices/{deviceId} { pushToken }. Push text is generic unless showDetailsOnLockScreen is ' +
  'on (then the case title is added); push data = { notificationId, type, deepLink, …ids }.';

registry.registerPath({
  method: 'get',
  path: '/v1/notifications',
  tags: NOTIFICATIONS,
  summary: 'My notifications (newest first)',
  description:
    'Cursor list { items, nextCursor }. unread=true → only unread. Each item: type, title, body ' +
    '(may name the case; never note text), data (ids for the screen to open), deepLink ' +
    '(advo360://…), readAt.' +
    notifNote,
  security: secured,
  request: { query: notifSchemas.listQuery },
  responses: {
    200: json(
      z.object({ items: z.array(NotificationItem), nextCursor: z.string().nullable() }),
      'Page',
    ),
    ...errors(400, 401, 403),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/notifications/unread-count',
  tags: NOTIFICATIONS,
  summary: 'Unread count (badge)',
  description: 'Same number as GET /v1/me counts.notifications.' + notifNote,
  security: secured,
  responses: {
    200: json(notifSchemas.unreadCountResponse, 'Count'),
    ...errors(401, 403),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/notifications/read',
  tags: NOTIFICATIONS,
  summary: 'Mark notifications read',
  description:
    '{ ids: [...] } (1–100) or { all: true }, exactly one. Ids that are not yours or already read ' +
    'are ignored (no error, never revealed). Returns how many changed. Safe to repeat.' +
    notifNote,
  security: secured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            ids: z.array(z.string().uuid()).optional(),
            all: z.literal(true).optional(),
          }),
          example: { all: true },
        },
      },
    },
  },
  responses: { 200: json(notifSchemas.readResponse, 'Updated'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/notifications/prefs',
  tags: NOTIFICATIONS,
  summary: 'My notification settings',
  description:
    'showDetailsOnLockScreen (default false) + one row per push type your role can get. ' +
    'editable: false = cannot be turned off (SOS, account and verification messages). ' +
    'SMS and email are not built yet, so only push is listed.' +
    notifNote,
  security: secured,
  responses: { 200: json(NotificationPrefs, 'Settings'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/notifications/prefs',
  tags: NOTIFICATIONS,
  summary: 'Change notification settings',
  description:
    'Send showDetailsOnLockScreen and/or items [{ type, push }] (only the types you change). ' +
    'Unknown type, a type your role does not get, or a type that cannot be turned off → 400 at ' +
    'items.<i>.type. Turning push off keeps the in-app notification. Returns the full settings.' +
    notifNote,
  security: secured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: notifSchemas.prefsBody,
          example: {
            showDetailsOnLockScreen: true,
            items: [{ type: 'diary.reminder', push: false }],
          },
        },
      },
    },
  },
  responses: { 200: json(NotificationPrefs, 'Settings'), ...errors(400, 401, 403) },
});
const AdminNotificationItem = registry.register(
  'AdminNotificationItem',
  notifAdmin.adminNotificationItem,
);
const adminNotifNote =
  ' Admin console list (admins have no app / push). Any admin role; you only ever see your own. ' +
  'Now: verification.submitted (verifier + super, when an advocate submits) and ' +
  'verification.overdue (same roles, once per submission waiting > 24 h). data = ids for links ' +
  '(e.g. submissionId → GET /v1/admin/verifications/{id}). Disabled admins get nothing new; a new ' +
  'admin sees only notifications created after their account.';
registry.registerPath({
  method: 'get',
  path: '/v1/admin/notifications',
  tags: ADMIN,
  summary: 'My admin notifications (newest first)',
  description:
    'Cursor list { items, nextCursor }. unread=true → only unread.' + adminNotifNote + adminNote,
  security: adminSecured,
  request: { query: notifSchemas.listQuery },
  responses: {
    200: json(
      z.object({ items: z.array(AdminNotificationItem), nextCursor: z.string().nullable() }),
      'Page',
    ),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/notifications/unread-count',
  tags: ADMIN,
  summary: 'My unread admin notifications (badge)',
  description: adminNotifNote.trim() + adminNote,
  security: adminSecured,
  responses: { 200: json(notifSchemas.unreadCountResponse, 'Count'), ...adminErrors() },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/notifications/read',
  tags: ADMIN,
  summary: 'Mark my admin notifications read',
  description:
    '{ ids: [...] } (1–100) or { all: true }. Ids that are not yours are ignored.' +
    adminNotifNote +
    adminNote,
  security: adminSecured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            ids: z.array(z.string().uuid()).optional(),
            all: z.literal(true).optional(),
          }),
          example: { all: true },
        },
      },
    },
  },
  responses: { 200: json(notifSchemas.readResponse, 'Updated'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/jobs',
  tags: ADMIN,
  summary: 'Background jobs: last run + report (super only)',
  description:
    'Reminders runner and periodic jobs (account purge, case purge, verification retention, ' +
    'notification retention, file cleanup, weekly courts sync (off by default)). purgeMode report = purge ' +
    'jobs only record what they WOULD delete (lastReport.wouldDelete…).' +
    adminNote,
  security: adminSecured,
  responses: { 200: json(notifAdmin.jobsResponse, 'Jobs'), ...adminErrors() },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/notifications/test',
  tags: ADMIN,
  summary: 'Send a test push to one app user (super only)',
  description:
    'Writes a "Test notification" in-app row and one push per signed-in device of that user. ' +
    'provider log = recorded, not sent (no Firebase keys); fcm = really sent. Each delivery shows ' +
    'its status (sent | failed | skipped) and the last 6 characters of the token. Unknown or ' +
    'deleted user → 404. Audited (notification.test). Accepts Idempotency-Key.' +
    adminNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(notifAdmin.testPushBody) },
  responses: {
    201: json(notifAdmin.testPushResponse, 'Sent'),
    ...adminErrors(400, 404),
  },
});

// ---------------------------------------------------------------------------
// Nearby advocates, live location, availability (Module 14)
// ---------------------------------------------------------------------------
const NEARBY_TAGS = ['Nearby advocates'];
const AdvocateCard = registry.register('AdvocateCard', nearbySchemas.advocateCard);
const PublicAdvocateProfile = registry.register(
  'PublicAdvocateProfile',
  nearbySchemas.publicProfile,
);
const Availability = registry.register('Availability', nearbySchemas.availabilityResponse);
const verifiedOnly =
  ' Verified advocates only (client → 403 FORBIDDEN; not verified → 403 ADVOCATE_NOT_VERIFIED).';
const listingNote =
  ' Only verified, active advocates appear; never anyone blocked either way, never you. Distance ' +
  'uses the advocate’s live location (snapped to ~1 km, if shared and under 30 min old), else ' +
  'their chamber location; it is rounded UP to 0.5 km. Coordinates, phone and email are never ' +
  'returned. Any signed-in user (client or advocate). 30 requests/min per user (429).';
const directoryPage = page(AdvocateCard, {
  total: z
    .number()
    .int()
    .optional()
    .openapi({ description: 'Matches (capped at 500); first page only.' }),
});

registry.registerPath({
  method: 'put',
  path: '/v1/advocates/me/location',
  tags: NEARBY_TAGS,
  summary: 'Send your live location',
  description:
    'Send on app foreground, every 5 min while available, and on significant moves in the ' +
    'background. Inside India only. Freshness (30 min) counts from when the server receives the ' +
    'point; `recordedAt` is optional and informational. While locationSharing is off nothing is stored: `{ stored: false, freshUntil: null }`. ' +
    'Points with accuracyM > 1000 are stored but never used for SOS. 12/min per user.' +
    verifiedOnly,
  security: secured,
  request: {
    body: {
      content: {
        'application/json': {
          schema: nearbySchemas.putLocationBody,
          example: { lat: 18.5308, lng: 73.8475, accuracyM: 25 },
        },
      },
    },
  },
  responses: {
    200: json(nearbySchemas.locationResponse, 'Stored (or not, while sharing is off)'),
    ...errors(400, 401, 403, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/advocates/me/availability',
  tags: NEARBY_TAGS,
  summary: 'Your availability toggles',
  description: verifiedOnly.trim(),
  security: secured,
  responses: { 200: json(Availability, 'Availability'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/advocates/me/availability',
  tags: NEARBY_TAGS,
  summary: 'Set available / SOS radius / location sharing',
  description:
    'Any subset, at least one field. `available` is THE one toggle: it controls both Nearby and ' +
    'SOS alerts. `sosRadiusKm` 1–10. `locationSharing: false` deletes your live location at once ' +
    '(Nearby then uses your chamber location; you get no SOS alerts).' +
    verifiedOnly,
  security: secured,
  request: body(nearbySchemas.putAvailabilityBody),
  responses: { 200: json(Availability, 'Availability'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/advocates/nearby',
  tags: NEARBY_TAGS,
  summary: 'Available advocates near a point, nearest first',
  description:
    '`lat`,`lng` = any point: the device GPS or a place picked with Google Places autocomplete ' +
    '(not stored). `origin` = gps | place, logging only. radiusKm one of 2, 5, 10, 25 (default ' +
    '10). Optional, combinable filters: q (name, partial), practiceArea (one or more: repeat the ' +
    'param or comma-separate), courtId, language, area (chamber area / city text, partial, case ' +
    'insensitive). Only advocates with available = true. Sorted by distance only (no ranking), ' +
    'ties by id. Without lat/lng, `area` is required: matching advocates come A → Z by name with ' +
    '`distanceKm: null`. 400 when neither lat/lng nor area is sent, or radiusKm is not allowed.' +
    listingNote,
  security: secured,
  request: { query: nearbySchemas.nearbyQuery },
  responses: { 200: json(directoryPage, 'Advocates'), ...errors(400, 401, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/advocates/search',
  tags: NEARBY_TAGS,
  summary: 'Search verified advocates by name (available or not)',
  description:
    '`q` (2–80 chars) matches the name. Filters: practiceArea (one or more), courtId, language, ' +
    'area (chamber area / city text), available. Every verified ' +
    'advocate is included with `available: true/false` (show a badge). Sorted A → Z by name. ' +
    'Send `lat`,`lng` (together) to get distanceKm.' +
    listingNote,
  security: secured,
  request: { query: nearbySchemas.searchQuery },
  responses: { 200: json(directoryPage, 'Advocates'), ...errors(400, 401, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/advocates/{id}',
  tags: NEARBY_TAGS,
  summary: 'Public advocate profile',
  description:
    'Name, photo, bio, practice areas, court, years at Bar, area, languages, verified, available, ' +
    'stats.sosResponded; distanceKm only when lat,lng are sent. Never phone, email or coordinates. ' +
    'openToWork + hasResume are there only when the caller is a verified advocate. ' +
    '404 if the advocate is not verified, suspended, deleted, blocked either way, or is you. Any ' +
    'signed-in user.',
  security: secured,
  request: { params: nearbySchemas.idParams, query: nearbySchemas.profileQuery },
  responses: { 200: json(PublicAdvocateProfile, 'Profile'), ...errors(400, 401, 404) },
});

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------
const BLOCKS = ['Blocks'];
const BlockItem = registry.register('BlockItem', blocksSchemas.blockItem);
registry.registerPath({
  method: 'get',
  path: '/v1/me/blocks',
  tags: BLOCKS,
  summary: 'People you blocked, newest first',
  security: secured,
  request: { query: blocksSchemas.listBlocksQuery },
  responses: { 200: json(page(BlockItem), 'Blocked users'), ...errors(400, 401) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/users/{id}/block',
  tags: BLOCKS,
  summary: 'Block a user',
  description:
    'Silent: they are not told. Each of you stops seeing the other in Nearby, search, profiles and ' +
    'SOS alerts. 201 when new, 200 when already blocked. Yourself → 422 CANNOT_BLOCK_SELF; ' +
    'unknown/deleted → 404. Accepts Idempotency-Key.',
  security: secured,
  request: { params: blocksSchemas.userIdParams, headers: idempotencyHeader.headers },
  responses: {
    201: json(BlockItem, 'Blocked'),
    200: json(BlockItem, 'Already blocked'),
    ...errors(400, 401, 404, 422),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/users/{id}/block',
  tags: BLOCKS,
  summary: 'Unblock a user',
  description: 'Not blocked → 404.',
  security: secured,
  request: { params: blocksSchemas.userIdParams },
  responses: { 204: { description: 'Unblocked' }, ...errors(400, 401, 404) },
});

// ---------------------------------------------------------------------------
// SOS: urgent need for an advocate (Module 11)
// ---------------------------------------------------------------------------
const SOS_TAGS = ['SOS'];
const SOS_CONTACT_TAGS = ['SOS trusted contacts'];
const SOS_CALL_TAGS = ['SOS calls'];
const sosId = { params: sosSchemas.idParams };
const raiserNote =
  ' Requester routes: roles in SOS_RAISE_ROLES (default client,advocate: any signed-in advocate, ' +
  'verified or not; others → 403 FORBIDDEN).';
const responderNote =
  ' Verified advocates who were alerted to this SOS (client → 403 FORBIDDEN; not verified → 403 ' +
  'ADVOCATE_NOT_VERIFIED; not alerted → 404).';
const SosCounts = z.object({
  notified: z.number().int(),
  seen: z.number().int(),
  accepted: z.number().int(),
  reached: z.number().int(),
});
const SosResponder = registry.register(
  'SosResponder',
  z.object({
    id: z.string().uuid(),
    name: z.string().nullable(),
    photoUrl: z.string().nullable(),
    status: z.enum(['accepted', 'on_the_way', 'reached']),
    distanceKm: z.number().nullable(),
    etaSec: z.number().int().nullable(),
    reachConfirmed: z.boolean(),
  }),
);
const SosRingFields = {
  currentRingKm: z.number().int().nullable().openapi({
    description: 'Current search ring in km (1 → 7, SOS_RINGS_KM). null during the countdown.',
  }),
  nextRingAt: z.string().datetime().nullable().openapi({
    description:
      'When the search widens to the next ring (every SOS_RING_STEP_SECONDS, default 15 s). null at the widest ring, once enough advocates accepted, or when not live.',
  }),
};
const SosMessageMeta = {
  hasMessage: z.boolean().openapi({ description: 'The requester added an SOS message.' }),
  messageType: z
    .enum(['text', 'audio', 'both'])
    .nullable()
    .openapi({ description: 'Text / audio only; photos and video: imageCount, hasVideo.' }),
  imageCount: z.number().int().min(0).max(5),
  hasVideo: z.boolean(),
};
const SosLink = {
  url: z
    .string()
    .openapi({
      description: 'Signed link, valid 5 minutes. GET the message again for fresh links.',
    }),
  expiresAt: z.string().datetime(),
  mime: z.string(),
};
const SosMessage = registry.register(
  'SosMessage',
  z.object({
    ...SosMessageMeta,
    text: z.string().nullable(),
    audio: z
      .object({
        url: z.string().openapi({ description: 'Signed link, valid 5 minutes.' }),
        expiresAt: z.string().datetime(),
        mime: z.string(),
        durationSec: z.number().int().nullable(),
      })
      .nullable(),
    images: z.array(z.object({ fileId: z.string().uuid(), ...SosLink })),
    video: z
      .object({
        fileId: z.string().uuid(),
        ...SosLink,
        sizeBytes: z.number().int(),
        durationSec: z.number().int().nullable(),
        thumbnail: z.object(SosLink).nullable(),
      })
      .nullable()
      .openapi({
        description:
          'No byte ranges (encrypted at rest): download the file, then play it from the device.',
      }),
    updatedAt: z.string().datetime().nullable(),
  }),
);
const SosIncident = registry.register(
  'SosIncident',
  z.object({
    id: z.string().uuid(),
    code: z.string().openapi({ example: 'SOS-2026-000001' }),
    status: z.enum(['countdown', 'active', 'responding', 'resolved', 'cancelled', 'false_alert']),
    category: z.enum(['A', 'B']),
    requesterType: z
      .enum(['client', 'advocate'])
      .openapi({ description: 'advocate = a colleague raised it. Never a name or a place.' }),
    band: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Same as currentRingKm (kept for older apps).' }),
    ...SosRingFields,
    myRole: z.enum(['requester', 'responder', 'contact']),
    countdownEndsAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    activatedAt: z.string().datetime().nullable(),
    endedAt: z.string().datetime().nullable(),
    resolution: z.enum(['marked_safe', 'timed_out', 'admin_closed']).nullable(),
    counts: SosCounts,
    responders: z.array(SosResponder),
    participants: z
      .array(z.string().uuid())
      .openapi({ description: 'Requester first, then accepted responders (video call parties).' }),
    chatThreadId: z.string().uuid().nullable(),
    lastLocation: z
      .object({ lat: z.number(), lng: z.number(), at: z.string().datetime().nullable() })
      .nullable(),
    addressText: z.string().nullable(),
    note: z.string().nullable().openapi({ description: 'Requester and accepted responders only.' }),
    ...SosMessageMeta,
    message: SosMessage.nullable().openapi({
      description: 'The SOS message: requester and accepted responders only (others null). Alerted advocates read it with GET /v1/sos/{id}/message.',
    }),
    videoAvailable: z.boolean().openapi({ description: 'false → hide the video button.' }),
  }),
);
const SosIncidentBody = z.object({ incident: SosIncident });
const SosBrief = registry.register(
  'SosBrief',
  z.object({
    incidentId: z.string().uuid(),
    category: z.enum(['A', 'B']),
    requesterType: z
      .enum(['client', 'advocate'])
      .openapi({ description: 'advocate = a colleague raised it. Never a name or a place.' }),
    distanceKm: z.number().nullable().openapi({ description: 'Rounded up to 0.5 km.' }),
    raisedAt: z.string().datetime(),
    status: z.string(),
    acceptedCount: z.number().int(),
    ...SosMessageMeta,
    myStatus: z.enum([
      'notified',
      'seen',
      'accepted',
      'declined',
      'on_the_way',
      'reached',
      'withdrawn',
    ]),
  }),
);
const SosCall = registry.register(
  'SosCall',
  z.object({
    callId: z.string().uuid(),
    incidentId: z.string().uuid(),
    callerId: z.string().uuid().nullable(),
    calleeId: z.string().uuid().nullable(),
    participants: z.array(z.string().uuid()),
    status: z.enum(['ringing', 'active', 'declined', 'missed', 'ended']),
    startedAt: z.string().datetime(),
    answeredAt: z.string().datetime().nullable(),
    endedAt: z.string().datetime().nullable(),
    endReason: z.string().nullable().openapi({
      description:
        'hung_up, cancelled, declined, missed, incident_ended, withdrawn, media_ended, join_failed.',
    }),
    mediaStartedAt: z.string().datetime().nullable().openapi({
      description: 'Both people joined the video room (from LiveKit).',
    }),
    durationSec: z.number().int().nullable().openapi({
      description: 'Set when an answered call ends: from mediaStartedAt, else answeredAt.',
    }),
    provider: z.string().openapi({ example: 'livekit' }),
    videoAvailable: z.boolean().openapi({
      description: 'false → show "Video unavailable"; chat and Call 112 stay.',
    }),
    providerData: z
      .object({
        url: z.string().openapi({ example: 'wss://livekit.advsos360.com' }),
        token: z.string().openapi({ description: 'Join token for YOU and this room only.' }),
        room: z.string(),
      })
      .nullable()
      .openapi({
        description:
          'Only in the answer response (callee) and GET call (while active). null at start, ' +
          'after the call ended, or when video is unavailable. Connect with livekit_client; the ' +
          'token is valid 10 min for the first connect.',
      }),
  }),
);
const SosContact = registry.register(
  'SosContact',
  z.object({
    id: z.string().uuid(),
    name: z.string(),
    relation: z.string().nullable(),
    phone: z.string().nullable().openapi({ example: '+919822041187' }),
    group: z.string().nullable(),
    sort: z.number().int(),
    appUser: z
      .boolean()
      .openapi({ description: 'true only after the link is confirmed (option A).' }),
    link: z.object({
      status: z.enum(['none', 'invited', 'accepted', 'confirmed', 'declined']),
      account: z
        .object({
          id: z.string().uuid(),
          name: z.string().nullable(),
          photoUrl: z.string().nullable(),
        })
        .nullable()
        .openapi({
          description: 'Shown once the contact accepted, so you can confirm it is them.',
        }),
    }),
    sms: z.literal('later'),
    createdAt: z.string().datetime(),
  }),
);
const SosInvite = registry.register(
  'SosContactInvite',
  z.object({
    id: z.string().uuid(),
    status: z.enum(['invited', 'accepted', 'confirmed']),
    from: z.object({
      id: z.string().uuid(),
      name: z.string().nullable(),
      photoUrl: z.string().nullable(),
    }),
    invitedAt: z.string().datetime().nullable(),
  }),
);
const SosSettings = registry.register(
  'SosSettings',
  z.object({
    countdownSec: z.number().int(),
    defaultCategory: z.enum(['A', 'B']),
    shareLiveLocation: z.boolean(),
    smsFallback: z.boolean().openapi({ description: 'Stored; no effect until SMS exists.' }),
    criticalAlerts: z.boolean().openapi({ description: 'Stored; iOS Critical Alerts come later.' }),
    notifyBarAssociation: z.boolean().openapi({ description: 'Stored; no effect yet.' }),
    suspended: z.boolean(),
    cooldownUntil: z.string().datetime().nullable(),
  }),
);
const Timeline = z.array(
  z.object({ kind: z.string(), text: z.string(), at: z.string().datetime() }),
);
const SosReport = registry.register(
  'SosReport',
  z.object({
    summary: z.object({
      code: z.string(),
      category: z.string(),
      status: z.string(),
      raisedAt: z.string(),
      activatedAt: z.string().nullable(),
      firstAcceptAt: z.string().nullable(),
      firstReachAt: z.string().nullable(),
      endedAt: z.string().nullable(),
      resolution: z.string().nullable(),
      maxBand: z.number().int().nullable(),
    }),
    timeline: Timeline,
    responders: z.array(z.record(z.unknown())),
    calls: z.array(z.record(z.unknown())),
    location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
    pdf: z.null().openapi({ description: 'PDF comes later.' }),
  }),
);
const AdminSosDetail = registry.register('AdminSosDetail', z.record(z.unknown()));
const AdminSosUserState = z.object({
  userId: z.string().uuid(),
  sosSuspendedAt: z.string().nullable(),
  cooldownUntil: z.string().nullable(),
  limitLiftedUntil: z.string().nullable(),
});
const noContent = { 204: { description: 'Done' } };

registry.registerPath({
  method: 'post',
  path: '/v1/sos',
  tags: SOS_TAGS,
  summary: 'Raise an SOS (starts the countdown)',
  description:
    'Starts a countdown (countdownSec, else your setting, default 5 s; 3–15). When it ends (or ' +
    'send-now) verified + AVAILABLE advocates with a fresh live location within 1 km get a push ' +
    '(high priority, normal notification sound, prefs ignored) and realtime sos:incoming; the search widens one ring at a time, 1 → 2 → … → 7 km, ' +
    'every SOS_RING_STEP_SECONDS (default 15 s), alerting only advocates not alerted yet, until enough accept (then it stays at 7 km). ' +
    'Optional message {text, fileId}: same rules as POST /v1/sos/{id}/message. Confirmed trusted contacts ' +
    'get a push. **X-Refresh-Token:** when the access token is missing/expired, send the refresh ' +
    'token in this header and the SOS still goes through (not rotated). Errors: 409 ' +
    'SOS_ALREADY_ACTIVE (details.incident), 429 SOS_LIMIT_REACHED (3 per 24 h; countdown cancels ' +
    'do not count) or SOS_COOLDOWN (24 h after a confirmed false alert), ' +
    '403 SOS_SUSPENDED. Accepts Idempotency-Key. An advocate who raises an SOS is never alerted ' +
    'to it, and gets no other SOS alerts while it is open. Never limited by plans.' +
    raiserNote,
  security: secured,
  request: {
    headers: z.object({
      'Idempotency-Key': z.string().optional(),
      'X-Refresh-Token': z
        .string()
        .optional()
        .openapi({ description: 'Only when the access token has expired.' }),
    }),
    body: {
      content: {
        'application/json': {
          schema: sosSchemas.createSosBody,
          example: {
            category: 'A',
            location: { lat: 18.5308, lng: 73.8475, accuracyM: 20 },
            addressText: 'Near FC Road',
            note: 'Being threatened outside the court',
          },
        },
      },
    },
  },
  responses: {
    201: json(
      z.object({
        incident: SosIncident,
        preview: z.object({ advocatesInRange: z.number().int(), contacts: z.number().int() }),
      }),
      'Countdown started',
    ),
    ...errors(400, 401, 403, 409, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/active',
  tags: SOS_TAGS,
  summary: 'Your open SOS (restores the screen after a restart)',
  description: '204 when none.' + raiserNote,
  security: secured,
  responses: {
    200: json(SosIncidentBody, 'Open SOS'),
    204: { description: 'None' },
    ...errors(401, 403),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/incoming',
  tags: SOS_TAGS,
  summary: 'Open SOS alerts sent to me (not answered yet)',
  description:
    'Brief only: category, requesterType, distance, time. No name, place or coordinates. Empty ' +
    'while you have your own open SOS (you get no SOS alerts until it ends).' +
    responderNote,
  security: secured,
  responses: { 200: json(page(SosBrief), 'Alerts'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/history',
  tags: SOS_TAGS,
  summary: 'SOS you raised (role=raised) or accepted (role=responded), newest first',
  security: secured,
  request: { query: sosSchemas.historyQuery },
  responses: {
    200: json(
      page(z.record(z.unknown()), {
        stats: z.object({
          raised: z.number().int(),
          responded: z.number().int(),
          avgArrivalMin: z.number().int().nullable(),
        }),
      }),
      'History',
    ),
    ...errors(400, 401),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/settings',
  tags: SOS_TAGS,
  summary: 'Your SOS settings',
  description: raiserNote.trim(),
  security: secured,
  responses: { 200: json(SosSettings, 'Settings'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/sos/settings',
  tags: SOS_TAGS,
  summary: 'Change SOS settings (any subset)',
  description:
    'countdownSec 3–15. Advocates set availability on PUT /v1/advocates/me/availability.' +
    raiserNote,
  security: secured,
  request: body(sosSchemas.settingsBody),
  responses: { 200: json(SosSettings, 'Settings'), ...errors(400, 401, 403) },
});

// Trusted contacts
const contactNote =
  ' Max 10. The phone is stored encrypted. App link = option A: invite → the contact accepts → you ' +
  'confirm the account (name + photo). Only confirmed contacts get SOS pushes and the live ' +
  'location; others are kept for SMS (later).' +
  raiserNote;
registry.registerPath({
  method: 'get',
  path: '/v1/sos/contacts',
  tags: SOS_CONTACT_TAGS,
  summary: 'Your trusted contacts (in order)',
  description: contactNote.trim(),
  security: secured,
  responses: { 200: json(page(SosContact), 'Contacts'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/contacts',
  tags: SOS_CONTACT_TAGS,
  summary: 'Add a trusted contact',
  description:
    'Same number twice → 409 CONTACT_EXISTS; 11th → 422 CONTACTS_LIMIT; your own number → 400. ' +
    'Accepts Idempotency-Key.' +
    contactNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(sosSchemas.contactBody) },
  responses: { 201: json(SosContact, 'Added'), ...errors(400, 401, 403, 409, 422) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/sos/contacts/order',
  tags: SOS_CONTACT_TAGS,
  summary: 'Reorder contacts (send every id once)',
  security: secured,
  request: body(sosSchemas.orderBody),
  responses: { 200: json(page(SosContact), 'Contacts'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/sos/contacts/{id}',
  tags: SOS_CONTACT_TAGS,
  summary: 'Edit a contact',
  description: 'A new phone number resets the app link.' + raiserNote,
  security: secured,
  request: { ...sosId, ...body(sosSchemas.patchContactBody) },
  responses: { 200: json(SosContact, 'Contact'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/sos/contacts/{id}',
  tags: SOS_CONTACT_TAGS,
  summary: 'Remove a contact',
  security: secured,
  request: sosId,
  responses: { ...noContent, ...errors(401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/contacts/{id}/invite',
  tags: SOS_CONTACT_TAGS,
  summary: 'Step 1: invite the app account with this number',
  description:
    'The account gets a push + in-app invite. No account → 422 CONTACT_NOT_ON_APP (they get SMS ' +
    'later). Already confirmed → 409 CONTACT_LINK_CONFLICT.' +
    raiserNote,
  security: secured,
  request: sosId,
  responses: { 200: json(SosContact, 'Invited'), ...errors(401, 403, 404, 409, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/contacts/{id}/confirm-link',
  tags: SOS_CONTACT_TAGS,
  summary: 'Step 3: confirm (or reject) the account that accepted',
  description: 'Only when link.status is accepted (else 409 CONTACT_LINK_CONFLICT).' + raiserNote,
  security: secured,
  request: { ...sosId, ...body(sosSchemas.confirmLinkBody) },
  responses: { 200: json(SosContact, 'Contact'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/contact-invites',
  tags: SOS_CONTACT_TAGS,
  summary: 'People who added you as a trusted contact',
  description: 'Any role.',
  security: secured,
  responses: { 200: json(page(SosInvite), 'Invites'), ...errors(401) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/contact-invites/{id}/accept',
  tags: SOS_CONTACT_TAGS,
  summary: 'Step 2: accept an invite',
  description: 'Then the requester confirms. Not yours → 404.',
  security: secured,
  request: sosId,
  responses: { 200: json(SosInvite, 'Accepted'), ...errors(401, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/contact-invites/{id}/decline',
  tags: SOS_CONTACT_TAGS,
  summary: 'Decline an invite, or leave a confirmed link',
  security: secured,
  request: sosId,
  responses: { ...noContent, ...errors(401, 404) },
});

// One incident
registry.registerPath({
  method: 'get',
  path: '/v1/sos/{id}',
  tags: SOS_TAGS,
  summary: 'The incident (requester, accepted responders, confirmed contacts)',
  description:
    'Anyone else → 404 (an alerted advocate uses /brief until they accept). lastLocation is the ' +
    'requester’s exact point. Refetch after a socket reconnect (events are not replayed).',
  security: secured,
  request: sosId,
  responses: { 200: json(SosIncidentBody, 'Incident'), ...errors(401, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/{id}/report',
  tags: SOS_TAGS,
  summary: 'Incident report: summary + timeline + responders + calls',
  description: 'Requester; accepted responders get it without the location. PDF later.',
  security: secured,
  request: sosId,
  responses: { 200: json(SosReport, 'Report'), ...errors(401, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/send-now',
  tags: SOS_TAGS,
  summary: 'Skip the rest of the countdown',
  description: 'Ended → 409 SOS_STATE_CONFLICT.' + raiserNote,
  security: secured,
  request: sosId,
  responses: { 200: json(SosIncidentBody, 'Active'), ...errors(401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/cancel',
  tags: SOS_TAGS,
  summary: 'Cancel during the countdown (nobody alerted yet)',
  description: 'After activation → 409 SOS_STATE_CONFLICT (use resolve).' + raiserNote,
  security: secured,
  request: { ...sosId, ...body(sosSchemas.cancelBody) },
  responses: { ...noContent, ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/resolve',
  tags: SOS_TAGS,
  summary: '"I am safe": end the SOS',
  description:
    'Ends active calls, tells responders and contacts (sos:ended + push). The app re-checks with ' +
    'PIN / biometrics before calling.' +
    raiserNote,
  security: secured,
  request: { ...sosId, ...body(sosSchemas.resolveBody) },
  responses: { 200: json(SosIncidentBody, 'Resolved'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/location',
  tags: SOS_TAGS,
  summary: 'Location points (REST fallback; normally socket sos:location)',
  description:
    '1–20 points. Requester → room `sos:<id>` (accepted responders + contacts). Accepted ' +
    'responder → the requester only. Points kept 90 days. 60/min.',
  security: secured,
  request: { ...sosId, ...body(sosSchemas.locationBody) },
  responses: { ...noContent, ...errors(400, 401, 404, 409, 429) },
});

// SOS message
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/message',
  tags: SOS_TAGS,
  summary: 'Add or replace parts of the SOS message (text, audio, photos, video)',
  description:
    'Requester only, while the SOS is open (else 409 SOS_STATE_CONFLICT). Parts not sent stay as they are. text 1–500 characters and/or audioFileId (or the older fileId) of an uploaded sos_audio file (no time limit, ≤ 25 MB, m4a/aac/ogg/mp3): either one replaces both. imageFileIds: up to 5 sos_image files (jpeg/png/webp/heic, ≤ 15 MB each; GPS / device metadata is blanked on upload), replaces the list ([] removes them). videoFileId: one sos_video (mp4/mov/3gp, no time limit, ≤ 100 MB), null removes it; videoThumbFileId: its sos_video_thumb still image. Replaced files are deleted. Create the SOS first and attach files when their uploads finish: uploads never delay the alert. Accepted responders get the socket event sos:message and a push "New SOS message" (no content); alerted advocates who have not answered yet get sos:message on their user room (no push).' +
    raiserNote,
  security: secured,
  request: { ...sosId, ...body(sosSchemas.sosMessageBody) },
  responses: { 200: json(SosMessage, 'Saved'), ...errors(400, 401, 403, 404, 409, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/message/images',
  tags: SOS_TAGS,
  summary: 'Add one photo to the SOS message',
  description:
    'Requester only, while the SOS is open. fileId of an uploaded sos_image. At most 5 photos (422 SOS_MESSAGE_IMAGE_LIMIT). Adding the same photo again changes nothing. Same delivery as POST /message.' +
    raiserNote,
  security: secured,
  request: { ...sosId, ...body(sosSchemas.sosImageBody) },
  responses: { 200: json(SosMessage, 'Saved'), ...errors(400, 401, 403, 404, 409, 422, 429) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/sos/{id}/message/images/{fileId}',
  tags: SOS_TAGS,
  summary: 'Remove one photo from the SOS message',
  description:
    'Requester only, while the SOS is open. The photo file is deleted. Not in the message → 404.' +
    raiserNote,
  security: secured,
  request: { params: sosSchemas.sosImageParams },
  responses: { 200: json(SosMessage, 'Saved'), ...errors(401, 403, 404, 409, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/{id}/message',
  tags: SOS_TAGS,
  summary: 'Read the SOS message',
  description:
    'The requester and advocates who accepted (also after the SOS ended), and advocates who were alerted and have not answered yet while the SOS is active / responding (so they can decide before accepting). Declined or withdrawn advocates, alerted advocates after the end, and anyone else → 404. The audio, photo and video links last 5 minutes: call again for fresh ones.',
  security: secured,
  request: sosId,
  responses: { 200: json(SosMessage, 'Message'), ...errors(401, 404) },
});

// Responder
registry.registerPath({
  method: 'get',
  path: '/v1/sos/{id}/brief',
  tags: SOS_TAGS,
  summary: 'Before accepting: category, distance, time only',
  description: responderNote.trim(),
  security: secured,
  request: sosId,
  responses: { 200: json(SosBrief, 'Brief'), ...errors(401, 403, 404) },
});
const responderRoute = (
  path: string,
  summary: string,
  description: string,
  reqBody: z.ZodTypeAny | null,
  ok: RouteConfig['responses'],
) =>
  registry.registerPath({
    method: 'post',
    path: `/v1/sos/{id}/${path}`,
    tags: SOS_TAGS,
    summary,
    description: description + responderNote,
    security: secured,
    request: reqBody ? { ...sosId, ...body(reqBody) } : sosId,
    responses: { ...ok, ...errors(400, 401, 403, 404, 409) },
  });
responderRoute('seen', 'Mark the alert seen (stops repeat pushes)', '', null, noContent);
responderRoute(
  'accept',
  'Accept: get the exact location, note, chat',
  'Max 5 responders (6th → 409 SOS_ALREADY_ACCEPTED). Ended → 409 SOS_STATE_CONFLICT. Your own SOS ' +
    'is open → 409 SOS_OWN_ACTIVE. Joins the SOS ' +
    'chat and room; the requester gets sos:responder.',
  null,
  {
    200: json(
      z.object({
        responder: SosResponder,
        requester: z.object({
          id: z.string().uuid(),
          name: z.string().nullable(),
          photoUrl: z.string().nullable(),
        }),
        exactLocation: z.object({ lat: z.number(), lng: z.number(), at: z.string().datetime() }),
        addressText: z.string().nullable(),
        note: z.string().nullable(),
        message: SosMessage.nullable(),
        chatThreadId: z.string().uuid().nullable(),
        participants: z.array(z.string().uuid()),
      }),
      'Accepted',
    ),
  },
);
responderRoute('decline', 'Decline the alert', '', sosSchemas.reasonBody, noContent);
responderRoute(
  'status',
  'on_the_way / reached',
  'reached with a location within 150 m of the requester → reachConfirmed true. The requester gets ' +
    'sos:responder and your sos:location.',
  sosSchemas.statusBody,
  { 200: json(z.object({ responder: SosResponder }), 'Updated') },
);
responderRoute(
  'withdraw',
  'Withdraw after accepting',
  'Ends your calls; if nobody accepted is left the SOS goes back to active and widening resumes.',
  sosSchemas.reasonBody,
  noContent,
);
responderRoute(
  'false-alert',
  'Report a false alert',
  'Opens a moderation report and admin notification sos.false_alert; takes you off this SOS. ' +
    'Nothing happens to the requester until an admin confirms.',
  sosSchemas.falseAlertBody,
  noContent,
);

// Calls
const callNote =
  ' Between the requester and ONE accepted responder; anyone else → 404. Video goes app ↔ ' +
  'LiveKit; nothing is recorded. videoAvailable false → "Video unavailable" (chat + Call 112 stay).';
registry.registerPath({
  method: 'post',
  path: '/v1/sos/{id}/calls',
  tags: SOS_CALL_TAGS,
  summary: 'Start a call (either side)',
  description:
    'Requester: calleeId = an accepted responder (optional when only one accepted). Responder: ' +
    'always calls the requester. The callee gets sos:call:ringing (push sos.call if offline). ' +
    'Rings 45 s, then missed. Same pair already in a call → 409 SOS_CALL_IN_PROGRESS. Ended SOS → ' +
    '409 SOS_STATE_CONFLICT. Accepts Idempotency-Key.' +
    callNote,
  security: secured,
  request: { ...sosId, ...idempotencyHeader, ...body(sosSchemas.startCallBody) },
  responses: { 201: json(SosCall, 'Ringing'), ...errors(400, 401, 404, 409) },
});
for (const [action, summary, who] of [
  [
    'answer',
    'Answer (callee)',
    'Creates the video room. The response carries YOUR providerData; the caller gets theirs in ' +
      'sos:call:answered { callId, incidentId, videoAvailable, providerData } (own socket only).',
  ],
  ['decline', 'Decline (callee)', 'Caller gets sos:call:declined.'],
  [
    'end',
    'End / cancel (either side)',
    'Both get sos:call:ended { callId, incidentId, reason, durationSec }; the video room is ' +
      'closed. Ending a ringing call = missed.',
  ],
] as const) {
  registry.registerPath({
    method: 'post',
    path: `/v1/sos/{id}/calls/{callId}/${action}`,
    tags: SOS_CALL_TAGS,
    summary,
    description: who + ' Wrong state → 409 SOS_CALL_STATE_CONFLICT.' + callNote,
    security: secured,
    request: { params: sosSchemas.callParams },
    responses: { 200: json(SosCall, 'Call'), ...errors(400, 401, 404, 409) },
  });
}
registry.registerPath({
  method: 'post',
  path: '/v1/webhooks/livekit',
  tags: SOS_CALL_TAGS,
  summary: 'LiveKit webhook (server to server, not for apps)',
  description:
    'Signed by LiveKit (Authorization header, JWT over the body hash); missing / bad → 401 ' +
    'WEBHOOK_SIGNATURE_INVALID. participant_joined (both joined → sos:call:media connected), ' +
    'participant_left (→ peer_left to the other), room_finished (active call ends media_ended). ' +
    'Events deduped by id; unknown rooms ignored.',
  request: {
    headers: z.object({ authorization: z.string() }),
    body: {
      content: { 'application/webhook+json': { schema: z.record(z.unknown()) } },
    },
  },
  responses: {
    200: json(z.object({ ok: z.literal(true) }), 'Accepted'),
    ...errors(401),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/sos/{id}/calls/{callId}',
  tags: SOS_CALL_TAGS,
  summary: 'Call state + a fresh join token (caller / callee)',
  description:
    'For reconnects (app killed, socket event missed). While active: providerData with a NEW ' +
    'token for you. Otherwise providerData null.' +
    callNote,
  security: secured,
  request: { params: sosSchemas.callParams },
  responses: { 200: json(SosCall, 'Call'), ...errors(400, 401, 404) },
});

// Admin
const modNote = ' Roles: moderator, super (verifier → 403).' + adminNote;
registry.registerPath({
  method: 'get',
  path: '/v1/admin/sos',
  tags: ADMIN,
  summary: 'SOS incidents, newest first',
  description:
    'status (or open), category, requesterType (client / advocate), from/to (createdAt), ' +
    'falseAlertReported. Items carry requesterType.' +
    modNote,
  security: adminSecured,
  request: { query: sosSchemas.adminListQuery },
  responses: { 200: json(page(z.record(z.unknown())), 'Incidents'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/sos/{id}',
  tags: ADMIN,
  summary: 'Full incident: requester, location, note, responders, calls, reports, timeline',
  description:
    'Audited (sos.view). Includes currentRingKm, nextRingAt, hasMessage and messageType; never the SOS message content.' +
    modNote,
  security: adminSecured,
  request: sosId,
  responses: { 200: json(AdminSosDetail, 'Incident'), ...adminErrors(404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/sos/{id}/close',
  tags: ADMIN,
  summary: 'Close an open SOS (resolved / admin_closed)',
  description: 'Already ended → 409. Audited.' + modNote,
  security: adminSecured,
  request: { ...sosId, ...body(sosSchemas.adminReasonBody) },
  responses: { 200: json(AdminSosDetail, 'Closed'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/sos/{id}/false-alert/review',
  tags: ADMIN,
  summary: 'Confirm or dismiss a false alert',
  description:
    'confirm → status false_alert (ended if open), 24 h SOS cooldown for the requester, and 2 ' +
    'confirmed in 90 days suspend their SOS (requesterSuspended). dismiss → reports closed only. ' +
    'Audited.' +
    modNote,
  security: adminSecured,
  request: { ...sosId, ...body(sosSchemas.reviewBody) },
  responses: { 200: json(AdminSosDetail, 'Reviewed'), ...adminErrors(400, 404, 409) },
});
for (const [path, summary] of [
  ['sos-suspend', 'Suspend SOS for a user (they get 403 SOS_SUSPENDED)'],
  ['sos-unsuspend', 'Lift an SOS suspension (and any cooldown)'],
] as const) {
  registry.registerPath({
    method: 'post',
    path: `/v1/admin/users/{id}/${path}`,
    tags: ADMIN,
    summary,
    description: 'Audited.' + modNote,
    security: adminSecured,
    request: { params: sosSchemas.userIdParams, ...body(sosSchemas.adminReasonBody) },
    responses: { 200: json(AdminSosUserState, 'User SOS state'), ...adminErrors(400, 404) },
  });
}
registry.registerPath({
  method: 'post',
  path: '/v1/admin/users/{id}/sos-limit-lift',
  tags: ADMIN,
  summary: 'Lift the 3-per-24 h SOS limit for 24 h',
  description: 'Audited.' + modNote,
  security: adminSecured,
  request: { params: sosSchemas.userIdParams },
  responses: { 200: json(AdminSosUserState, 'User SOS state'), ...adminErrors(404) },
});

// ---------------------------------------------------------------------------
// Module 16: Chat (/v1/chats) — plans/16-chat.md
// ---------------------------------------------------------------------------
const CHAT_TAGS = ['Chat'];
const ChatThread = registry.register('ChatThread', chatSchemas.threadSchema);
const ChatThreadDetail = registry.register('ChatThreadDetail', chatSchemas.threadDetailSchema);
const ChatMessage = registry.register('ChatMessage', chatSchemas.messageSchema);
const chatNote = ' Not a member of the chat → 404.';
const chatId = { params: chatSchemas.threadParams };
registry.registerPath({
  method: 'get',
  path: '/v1/chats',
  tags: CHAT_TAGS,
  summary: 'My chats',
  description:
    'Active SOS chats first (pinned), then the latest message. kind: direct (two advocates) | ' +
    'consultation (client + advocate, one per pair) | sos. readOnly: hide the message box; the ' +
    'reason is not given. blockedByMe: offer "Unblock". The app badge is counts.unreadChat in ' +
    'GET /v1/me (chats with unread messages; system lines never count).',
  security: secured,
  request: { query: chatSchemas.listThreadsQuery },
  responses: { 200: json(page(ChatThread), 'Chats'), ...errors(400, 401) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/chats',
  tags: CHAT_TAGS,
  summary: 'Open a chat with one person',
  description:
    'memberIds: exactly one user id. Client ↔ advocate: returns the chat opened when their ' +
    'consultation was accepted; none → 404. Advocate ↔ advocate: the existing chat, else a new one ' +
    '(verified advocates only: 403 ADVOCATE_NOT_VERIFIED; an unverified advocate can reply in a ' +
    'chat someone started with them). At most 10 new chats in 24 h (429 CHAT_LIMIT_REACHED, ' +
    'details { limit, retryAt }). Not available or blocked either way → 404. 201 new, 200 existing. ' +
    'Accepts Idempotency-Key.',
  security: secured,
  request: { ...idempotencyHeader, ...body(chatSchemas.startThreadBody) },
  responses: {
    200: json(ChatThreadDetail, 'Existing chat'),
    201: json(ChatThreadDetail, 'New chat'),
    ...errors(400, 401, 403, 404, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/chats/{id}',
  tags: CHAT_TAGS,
  summary: 'One chat with its members',
  description: 'An SOS responder who withdrew can still read up to then (readOnly).' + chatNote,
  security: secured,
  request: chatId,
  responses: { 200: json(ChatThreadDetail, 'Chat'), ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/chats/{id}/messages',
  tags: CHAT_TAGS,
  summary: 'Messages',
  description:
    'Newest first; older ones with before=<nextCursor>. After a reconnect: after=<last message id> ' +
    'returns what was missed, oldest first (more with after=<nextCursor>). Not both. deletedReason ' +
    'account_deleted → show "Deleted user · message removed".' +
    chatNote,
  security: secured,
  request: { ...chatId, query: chatSchemas.listMessagesQuery },
  responses: { 200: json(page(ChatMessage), 'Messages'), ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/chats/{id}/messages',
  tags: CHAT_TAGS,
  summary: 'Send a message',
  description:
    'Same as socket chat:send. kind text: body. file: fileId (purpose chat) + optional caption in ' +
    'body. voice: fileId (purpose chat_voice). location: one point, not live. An upload can be sent ' +
    'once (422 FILE_ALREADY_USED). clientMsgId: made by the app; the same one again returns the first ' +
    'message (200). 409 CHAT_READ_ONLY: show the message as is. 409 CHAT_WAIT_FOR_REPLY: at most 5 ' +
    'messages in a direct chat until the other person replies. 30 messages a minute (429). Each ' +
    'member gets chat:message; members who do not have the chat open and have not muted it get the ' +
    'push chat.message { threadId, messageId } (never the text).' +
    chatNote,
  security: secured,
  request: { ...chatId, ...body(chatSchemas.sendMessageBody) },
  responses: {
    200: json(ChatMessage, 'Already sent'),
    201: json(ChatMessage, 'Sent'),
    ...errors(400, 401, 404, 409, 422, 429),
  },
});
// ---------------------------------------------------------------------------------------------
// Module 16c: advocate group chats (plans/16-chat.md)
// ---------------------------------------------------------------------------------------------
const groupNote =
  ' Advocates only (client → 403). Not a member of the group (or not a group) → 404.';
const groupRoleNote = ' Not allowed for your role → 403 GROUP_ROLE_REQUIRED.';
const groupMember = { params: chatSchemas.memberParams };
registry.registerPath({
  method: 'post',
  path: '/v1/chats/groups',
  tags: CHAT_TAGS,
  summary: 'Create a group (16c)',
  description:
    'Verified advocates only (403 ADVOCATE_NOT_VERIFIED). memberIds: 1–20 verified advocates; you ' +
    "become the owner. Max 50 members (422 GROUP_FULL). Anyone who can't be added (not a " +
    'verified advocate, unavailable, or blocked either way) → 422 MEMBERS_NOT_AVAILABLE ' +
    '{ userIds } without saying why. 5 new groups in 24 h (429 GROUP_LIMIT_REACHED, details ' +
    '{ limit, retryAt }). photoFileId: an upload with purpose chat_group_photo. A system line ' +
    '"… created the group" is added. Members get socket chat:group. Accepts Idempotency-Key.' +
    groupNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(chatSchemas.createGroupBody) },
  responses: { 201: json(ChatThreadDetail, 'New group'), ...errors(400, 401, 403, 422, 429) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/chats/{id}/group',
  tags: CHAT_TAGS,
  summary: 'Edit name, description or photo (owner / admin)',
  description:
    'A new name or photo adds a system line. photoFileId null removes the photo. Members get ' +
    'socket chat:group.' +
    groupRoleNote +
    groupNote,
  security: secured,
  request: { ...chatId, ...body(chatSchemas.updateGroupBody) },
  responses: { 200: json(ChatThreadDetail, 'Group'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/chats/{id}/members',
  tags: CHAT_TAGS,
  summary: 'Add members (owner / admin)',
  description:
    'userIds: 1–20 verified advocates; already in → skipped. Same rules as create (422 ' +
    'MEMBERS_NOT_AVAILABLE, 422 GROUP_FULL at 50). A system line per person. New members see ' +
    'messages from when they were added on, as well as earlier ones.' +
    groupRoleNote +
    groupNote,
  security: secured,
  request: { ...chatId, ...body(chatSchemas.addMembersBody) },
  responses: { 200: json(ChatThreadDetail, 'Group'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/chats/{id}/members/{userId}',
  tags: CHAT_TAGS,
  summary: 'Remove a member (owner: anyone; admin: members)',
  description:
    'The removed person loses the chat at once: 404 on it and its messages and files, no more ' +
    'pushes or socket events (they get chat:group { removed: true }). Your own id = leave.' +
    groupRoleNote +
    groupNote,
  security: secured,
  request: groupMember,
  responses: { ...noContent, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/chats/{id}/members/{userId}/role',
  tags: CHAT_TAGS,
  summary: 'Make or remove an admin (owner only)',
  description:
    "role: admin | member. The owner's role can't be changed (422 CANNOT_CHANGE_OWNER). A system " +
    'line is added.' +
    groupRoleNote +
    groupNote,
  security: secured,
  request: { ...groupMember, ...body(chatSchemas.roleBody) },
  responses: { 200: json(ChatThreadDetail, 'Group'), ...errors(400, 401, 403, 404, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/chats/{id}/leave',
  tags: CHAT_TAGS,
  summary: 'Leave a group',
  description:
    'You lose the chat at once (404 afterwards). The owner leaving makes the oldest admin the ' +
    'owner, else the oldest member. The last one leaving deletes the group.' +
    groupNote,
  security: secured,
  request: chatId,
  responses: { ...noContent, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/chats/{id}',
  tags: CHAT_TAGS,
  summary: 'Delete a group (owner only)',
  description:
    'Deleted for everyone with its messages; members get chat:group { removed: true }. Audited. ' +
    'Only groups can be deleted (other chats → 404).' +
    groupRoleNote +
    groupNote,
  security: secured,
  request: chatId,
  responses: { ...noContent, ...errors(400, 401, 403, 404) },
});
// --- Module 18a: proxy counsel -------------------------------------------------------------
const PROXY_TAGS = ['Proxy counsel'];
const proxyId = { params: proxySchemas.proxyParams };
const proxyNote =
  ' Verified advocates only (client 403, unverified 403 ADVOCATE_NOT_VERIFIED). Not visible → 404.';
const ProxyItem = registry.register('ProxyRequest', proxySchemas.proxySchema);
registry.registerPath({
  method: 'get',
  path: '/v1/proxy-requests',
  tags: PROXY_TAGS,
  summary: 'Proxy requests: near (open ones I can take) or mine',
  description:
    'scope=near: open requests whose court matches me (my primary court, within 10 km of the ' +
    'court, or the same district when the court has no point), not blocked either way; soonest ' +
    'first. locationNeeded: true when I have neither a primary court nor a location. scope=mine: ' +
    'requested or accepted by me (role=), newest first. Before accepting, details is null (no case ' +
    'number, title, courtroom, item or instructions).' +
    proxyNote,
  security: secured,
  request: { query: proxySchemas.listProxyQuery },
  responses: {
    200: json(
      z.object({
        items: z.array(ProxyItem),
        nextCursor: z.string().nullable(),
        locationNeeded: z.boolean(),
      }),
      'Proxy requests',
    ),
    ...errors(400, 401, 403),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/proxy-requests',
  tags: PROXY_TAGS,
  summary: 'Request a proxy (from a hearing or by hand)',
  description:
    'hearingId (one of my hearings) prefills court, date (11:00 India time unless neededAt is ' +
    'sent), stage, case type, courtroom, item no. and, with shareCaseDetails (default true), the ' +
    'case number and title (encrypted; shown to the responder only after accepting). Otherwise ' +
    'courtId and neededAt are required. neededAt: 30 min to 60 days ahead (422 ' +
    'NEEDED_AT_OUT_OF_RANGE). Case without a court → 422 CASE_HAS_NO_COURT. Max 10 running (422 ' +
    'TOO_MANY_PROXY_REQUESTS), 10 a day (429). feePaise: display only, null = mutual favour. ' +
    'Matching available advocates (max 30) get push proxy.nearby (generic). Accepts ' +
    'Idempotency-Key.' +
    proxyNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(proxySchemas.createProxyBody) },
  responses: {
    402: json(ErrorBody, 'Plan limit reached (PLAN_LIMIT_REACHED)'),
    201: json(ProxyItem, 'New request'),
    ...errors(400, 401, 403, 404, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/proxy-requests/{id}',
  tags: PROXY_TAGS,
  summary: 'One proxy request',
  description:
    'Requester and responder see details (case number, title, courtroom, item, instructions, ' +
    'chatThreadId); a matching advocate sees the open request without details.' +
    proxyNote,
  security: secured,
  request: proxyId,
  responses: { 200: json(ProxyItem, 'Proxy request'), ...errors(401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/proxy-requests/{id}',
  tags: PROXY_TAGS,
  summary: 'Edit an open request (requester)',
  description: 'Only while open (409 PROXY_NOT_OPEN: release it first).' + proxyNote,
  security: secured,
  request: { ...proxyId, ...body(proxySchemas.patchProxyBody) },
  responses: { 200: json(ProxyItem, 'Proxy request'), ...errors(400, 401, 403, 404, 409, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/proxy-requests/{id}/accept',
  tags: PROXY_TAGS,
  summary: 'Accept (first accept wins)',
  description:
    'Row-locked: a second accept → 409 PROXY_TAKEN; not open → 409 PROXY_NOT_OPEN; own → 422 ' +
    'CANNOT_ACCEPT_OWN. Adds a diary appointment with a reminder 60 min before, opens (or reuses) ' +
    'the direct chat with the requester with a system line, pushes proxy.accepted to the requester, ' +
    'socket proxy:updated { id, status } to both. 10 a day (429). Accepts Idempotency-Key.' +
    proxyNote,
  security: secured,
  request: { ...proxyId, ...idempotencyHeader },
  responses: { 200: json(ProxyItem, 'Accepted'), ...errors(401, 403, 404, 409, 422, 429) },
});
for (const [path, summary, description] of [
  [
    'release',
    'Release the responder (requester): back to open',
    'Accepted and before its time. The responder’s diary entry and reminder go; they get push ' +
      'proxy.updated; the request is pushed again to matching advocates not told before. 5 a day.',
  ],
  [
    'withdraw',
    'Withdraw (responder): back to open',
    'Until 2 h before (409 TOO_LATE_TO_WITHDRAW). Diary entry and reminder go; the requester gets ' +
      'proxy.updated. 5 a day.',
  ],
  [
    'cancel',
    'Cancel (requester)',
    'Open or accepted, before its time. The responder’s diary entry and reminder go; the chat stays.',
  ],
  [
    'complete',
    'Mark done (requester)',
    'Accepted, after its time. Otherwise done automatically 48 h after.',
  ],
  [
    'no-show',
    'Mark not attended (requester)',
    'Accepted, within 48 h after its time. Recorded only (no rating, no penalty).',
  ],
] as const) {
  registry.registerPath({
    method: 'post',
    path: `/v1/proxy-requests/{id}/${path}`,
    tags: PROXY_TAGS,
    summary,
    description: `${description} Wrong state → 409 PROXY_STATE; not yours → 404.${proxyNote}`,
    security: secured,
    request: proxyId,
    responses: { 200: json(ProxyItem, 'Proxy request'), ...errors(401, 403, 404, 409, 429) },
  });
}
registry.registerPath({
  method: 'post',
  path: '/v1/proxy-requests/{id}/report',
  tags: PROXY_TAGS,
  summary: 'Report a proxy request',
  description:
    'Anyone who can see it except the requester (422 CANNOT_REPORT_OWN). Reasons include ' +
    'solicitation. Moderators see only the pre-accept fields. Reporting again returns the first ' +
    'report (200). 20 a day.' +
    proxyNote,
  security: secured,
  request: { ...proxyId, ...body(proxySchemas.reportProxyBody) },
  responses: {
    201: json(z.object({ reportId: z.string().uuid() }), 'Reported'),
    200: json(z.object({ reportId: z.string().uuid() }), 'Already reported'),
    ...errors(400, 401, 403, 404, 422, 429),
  },
});

// --- Module 18b: network feed ------------------------------------------------------------------
const FEED_TAGS = ['Network feed'];
const feedId = { params: feedSchemas.idParams };
const feedGateNote =
  ' FEED_MODE: off → 404; test → test accounts only (others 404); on → everyone. Clients 403.';
const feedRead = ' Any advocate (verified or not).' + feedGateNote;
const feedAct = ' Verified advocates only (403 ADVOCATE_NOT_VERIFIED).' + feedGateNote;
const PostItem = registry.register('Post', feedSchemas.postSchema);
const CommentItem = registry.register('PostComment', feedSchemas.commentSchema);
const PersonItem = registry.register('NetworkPerson', feedSchemas.personSchema);
const listOf = (item: z.ZodTypeAny, d: string) =>
  json(z.object({ items: z.array(item), nextCursor: z.string().nullable() }), d);
const reported = {
  201: json(z.object({ reportId: z.string().uuid() }), 'Reported'),
  200: json(z.object({ reportId: z.string().uuid() }), 'Already reported'),
};
registry.registerPath({
  method: 'get',
  path: '/v1/feed',
  tags: FEED_TAGS,
  summary: 'Feed: for_you / following / district_court, newest first',
  description:
    'for_you: every visible post. following: people I follow. district_court: posts made from ' +
    "courts in my primary court's district (empty without a primary court). ?tag= filters. Blocked " +
    'either way and the other world (test / real) are left out. Hidden posts show only to their ' +
    'author (underReview).' +
    feedRead,
  security: secured,
  request: { query: feedSchemas.feedQuery },
  responses: { 200: listOf(PostItem, 'Posts'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/feed/guidelines',
  tags: FEED_TAGS,
  summary: 'Community guidelines (placeholder text) + the version I accepted',
  description: feedRead,
  security: secured,
  responses: {
    200: json(feedSchemas.guidelinesSchema, 'Guidelines'),
    ...errors(401, 403, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/posts',
  tags: FEED_TAGS,
  summary: 'Post (text, up to 4 photos OR 1 video, tags)',
  description:
    'No editing, no reposts. body ≤ 3,000 or at least one photo (post_media upload of mine; ' +
    'old isVideo / post_media videos → 403 PREMIUM_REQUIRED). Video post: videoFileId (feed_video) + ' +
    "thumbnailFileId (feed_video_thumb), both required, never with mediaFileIds (400); needs the plan's " +
    'videoPostsPerMonth (0 / missing = off) → else 402 PLAN_LIMIT_REACHED { feature, limit, used, ' +
    'resetsAt, plan, upgrade }. The response has video { url, thumbnail } (short-lived links) and ' +
    'media []. The first post (and the first after the guidelines change) ' +
    'needs guidelinesAccepted: true, else 422 GUIDELINES_NOT_ACCEPTED { version }. Refused (422): ' +
    'CONTACT_DETAILS_NOT_ALLOWED (phone, email), ID_NUMBERS_NOT_ALLOWED (Aadhaar, PAN), ' +
    'LANGUAGE_NOT_ALLOWED, FEES_NOT_ALLOWED_IN_POSTS. 10 a day (429). Stored as plain text. ' +
    'Accepts Idempotency-Key.' +
    feedAct,
  security: secured,
  request: { ...idempotencyHeader, ...body(feedSchemas.createPostBody) },
  responses: {
    201: json(PostItem, 'New post'),
    ...errors(400, 401, 402, 403, 404, 409, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/posts/{id}',
  tags: FEED_TAGS,
  summary: 'One post',
  description: 'Not visible (blocked, deleted, removed, hidden unless mine) → 404.' + feedRead,
  security: secured,
  request: feedId,
  responses: { 200: json(PostItem, 'Post'), ...errors(401, 403, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/posts/{id}',
  tags: FEED_TAGS,
  summary: 'Delete my post',
  description: 'Author only (else 404).' + feedAct,
  security: secured,
  request: feedId,
  responses: { ...noContent, ...errors(401, 403, 404) },
});
for (const [method, path, summary, description] of [
  ['post', 'like', 'Like (idempotent)', 'Published posts only. 200 a hour (429).'],
  ['delete', 'like', 'Unlike (idempotent)', ''],
  ['post', 'save', 'Save (idempotent)', ''],
  ['delete', 'save', 'Unsave (idempotent)', ''],
] as const) {
  registry.registerPath({
    method,
    path: `/v1/posts/{id}/${path}`,
    tags: FEED_TAGS,
    summary,
    description: description + feedAct,
    security: secured,
    request: feedId,
    responses: { ...noContent, ...errors(401, 403, 404, 429) },
  });
}
registry.registerPath({
  method: 'get',
  path: '/v1/posts/{id}/likes',
  tags: FEED_TAGS,
  summary: 'Who liked it (newest first; blocked people left out)',
  description: feedRead,
  security: secured,
  request: { ...feedId, query: feedSchemas.pageQuery },
  responses: { 200: listOf(PersonItem, 'People'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/posts/{id}/comments',
  tags: FEED_TAGS,
  summary: 'Comments (flat, oldest first)',
  description: 'Comments by people blocked either way are left out.' + feedRead,
  security: secured,
  request: { ...feedId, query: feedSchemas.pageQuery },
  responses: { 200: listOf(CommentItem, 'Comments'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/posts/{id}/comments',
  tags: FEED_TAGS,
  summary: 'Comment',
  description:
    'Text ≤ 1,000. Same 422 checks as posts. 30 an hour (429). The post author gets the hourly ' +
    'network.comments digest. Accepts Idempotency-Key.' +
    feedAct,
  security: secured,
  request: { ...feedId, ...idempotencyHeader, ...body(feedSchemas.createCommentBody) },
  responses: { 201: json(CommentItem, 'New comment'), ...errors(400, 401, 403, 404, 422, 429) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/comments/{id}',
  tags: FEED_TAGS,
  summary: 'Delete a comment (mine, or one on my post)',
  description: feedAct,
  security: secured,
  request: feedId,
  responses: { ...noContent, ...errors(401, 403, 404) },
});
for (const what of ['posts', 'comments'] as const) {
  registry.registerPath({
    method: 'post',
    path: `/v1/${what}/{id}/report`,
    tags: FEED_TAGS,
    summary: `Report a ${what.slice(0, -1)}`,
    description:
      'Reasons: spam, abuse, harassment, misinformation, solicitation, other. Own → 422 ' +
      'CANNOT_REPORT_OWN. 3 different reporters hide it until a moderator decides. 20 a day.' +
      feedAct,
    security: secured,
    request: { ...feedId, ...body(feedSchemas.reportBody) },
    responses: { ...reported, ...errors(400, 401, 403, 404, 422, 429) },
  });
}
registry.registerPath({
  method: 'get',
  path: '/v1/users/{id}/posts',
  tags: FEED_TAGS,
  summary: "An advocate's posts (profile tab)",
  description: 'Blocked either way or not an advocate → 404.' + feedRead,
  security: secured,
  request: { ...feedId, query: feedSchemas.pageQuery },
  responses: { 200: listOf(PostItem, 'Posts'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/me/saved-posts',
  tags: FEED_TAGS,
  summary: 'My saved posts (newest save first)',
  description: feedAct,
  security: secured,
  request: { query: feedSchemas.pageQuery },
  responses: { 200: listOf(PostItem, 'Posts'), ...errors(400, 401, 403, 404) },
});

// --- Module 18c: follows, connections, suggestions ----------------------------------------------
const NET_TAGS = ['Network connections'];
const ConnectionItem = registry.register('Connection', networkSchemas.connectionSchema);
const netReach =
  ' The other person must be a verified advocate I can see (blocked either way, the other world ' +
  'or not found → 404).';
for (const [method, summary, description] of [
  [
    'post',
    'Follow (idempotent)',
    'One-way, no approval. Yourself → 422 CANNOT_FOLLOW_SELF. 50 a day (429). They get the ' +
      'hourly network.follow digest (count only).' +
      netReach,
  ],
  ['delete', 'Unfollow (idempotent)', ''],
] as const) {
  registry.registerPath({
    method,
    path: '/v1/users/{id}/follow',
    tags: NET_TAGS,
    summary,
    description: description + feedAct,
    security: secured,
    request: feedId,
    responses: { ...noContent, ...errors(401, 403, 404, 422, 429) },
  });
}
for (const which of ['followers', 'following'] as const) {
  registry.registerPath({
    method: 'get',
    path: `/v1/users/{id}/${which}`,
    tags: NET_TAGS,
    summary: `An advocate's ${which} (newest first)`,
    description: 'People blocked either way are left out.' + feedRead,
    security: secured,
    request: { ...feedId, query: networkSchemas.pageQuery },
    responses: { 200: listOf(PersonItem, 'People'), ...errors(400, 401, 403, 404) },
  });
}
registry.registerPath({
  method: 'get',
  path: '/v1/connections',
  tags: NET_TAGS,
  summary: 'My connections: accepted / incoming / outgoing requests',
  description:
    'accepted: newest first by accept time. incoming / outgoing: pending requests.' + feedAct,
  security: secured,
  request: { query: networkSchemas.listConnectionsQuery },
  responses: { 200: listOf(ConnectionItem, 'Connections'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/connections',
  tags: NET_TAGS,
  summary: 'Ask to connect',
  description:
    '201 pending; they get push network.connection_request (generic). 409 ALREADY_CONNECTED / ' +
    'REQUEST_PENDING { connectionId, direction }; 422 RECENTLY_DECLINED { retryAt } (30 days), ' +
    'TOO_MANY_PENDING_REQUESTS (200), CANNOT_CONNECT_SELF; 30 a day (429). Socket ' +
    'connection:updated { id, status } to both. Accepts Idempotency-Key.' +
    netReach +
    feedAct,
  security: secured,
  request: { ...idempotencyHeader, ...body(networkSchemas.connectBody) },
  responses: {
    201: json(ConnectionItem, 'Pending request'),
    ...errors(400, 401, 403, 404, 409, 422, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/connections/{id}/accept',
  tags: NET_TAGS,
  summary: 'Accept (the person asked)',
  description:
    'Connected, and both now follow each other. stats.connections counts it. The asker gets push ' +
    'network.connection_accepted (generic).' +
    feedAct,
  security: secured,
  request: feedId,
  responses: { 200: json(ConnectionItem, 'Connected'), ...errors(401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/connections/{id}/decline',
  tags: NET_TAGS,
  summary: 'Decline (the person asked)',
  description: 'No push. The asker can ask again after 30 days.' + feedAct,
  security: secured,
  request: feedId,
  responses: {
    200: json(z.object({ id: z.string().uuid(), status: z.literal('declined') }), 'Declined'),
    ...errors(401, 403, 404),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/connections/{id}',
  tags: NET_TAGS,
  summary: 'Withdraw / ignore a request, or remove a connection',
  description: 'Either side. Removing a connection does not unfollow.' + feedAct,
  security: secured,
  request: feedId,
  responses: { ...noContent, ...errors(401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/connections/suggestions',
  tags: NET_TAGS,
  summary: 'Advocates near your courts (max 20)',
  description:
    'Verified advocates with my primary court or in its district; not connected or requested; most ' +
    'mutual connections first, then name. Empty without a primary court.' +
    feedAct,
  security: secured,
  responses: {
    200: json(z.object({ items: z.array(networkSchemas.suggestionSchema) }), 'Suggestions'),
    ...errors(401, 403, 404),
  },
});

const chatMessageId = { params: chatSchemas.messageParams };
registry.registerPath({
  method: 'patch',
  path: '/v1/chats/{id}/messages/{messageId}',
  tags: CHAT_TAGS,
  summary: 'Edit my text message (15 minutes)',
  description:
    'Not mine or deleted → 404. 422 MESSAGE_EDIT_EXPIRED, MESSAGE_NOT_EDITABLE (not a text). ' +
    '409 CHAT_READ_ONLY. Members get chat:updated.' +
    chatNote,
  security: secured,
  request: { ...chatMessageId, ...body(chatSchemas.editMessageBody) },
  responses: { 200: json(ChatMessage, 'Edited'), ...errors(400, 401, 404, 409, 422) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/chats/{id}/messages/{messageId}',
  tags: CHAT_TAGS,
  summary: 'Delete my message for everyone (1 hour)',
  description:
    'Text and file are erased; members get chat:updated with deletedAt. 422 MESSAGE_DELETE_EXPIRED. ' +
    "In a group (16c) the owner or an admin can also delete anyone's message, any time " +
    '(deletedReason group_admin; audited).' +
    chatNote,
  security: secured,
  request: chatMessageId,
  responses: { ...noContent, ...errors(400, 401, 404, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/chats/{id}/messages/{messageId}/report',
  tags: CHAT_TAGS,
  summary: 'Report a message',
  description:
    'A moderator sees only this message. One report per person and message (again → 200 with the ' +
    'first one). Own message → 422 CANNOT_REPORT_OWN. 20 reports an hour.' +
    chatNote,
  security: secured,
  request: { ...chatMessageId, ...body(chatSchemas.reportBody) },
  responses: {
    200: json(z.object({ reportId: z.string().uuid() }), 'Already reported'),
    201: json(z.object({ reportId: z.string().uuid() }), 'Reported'),
    ...errors(400, 401, 404, 422, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/chats/{id}/read',
  tags: CHAT_TAGS,
  summary: 'Mark read up to a message',
  description: 'Only moves forward. The others with the chat open get chat:read.' + chatNote,
  security: secured,
  request: { ...chatId, ...body(chatSchemas.readBody) },
  responses: { ...noContent, ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/chats/{id}/mute',
  tags: CHAT_TAGS,
  summary: 'Mute pushes',
  description: 'until: a time, or null to unmute. Messages and unread counts go on.' + chatNote,
  security: secured,
  request: { ...chatId, ...body(chatSchemas.muteBody) },
  responses: {
    200: json(z.object({ mutedUntil: z.string().datetime().nullable() }), 'Saved'),
    ...errors(400, 401, 404),
  },
});

// --- Admin: user reports ---
const AdminReport = registry.register('AdminReport', reportsSchemas.reportSchema);
const AdminReportDetail = registry.register('AdminReportDetail', reportsSchemas.reportDetailSchema);
registry.registerPath({
  method: 'get',
  path: '/v1/admin/reports',
  tags: ADMIN,
  summary: 'User reports, newest first',
  description:
    'status defaults to open. No content in the list. SOS false alerts are under /v1/admin/sos.' +
    modNote,
  security: adminSecured,
  request: { query: reportsSchemas.listReportsQuery },
  responses: { 200: json(page(AdminReport), 'Reports'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/reports/{id}',
  tags: ADMIN,
  summary: 'One report with the reported item',
  description:
    'Only the reported message as it was when reported, never the chat around it. Audited ' +
    '(report.view).' +
    modNote,
  security: adminSecured,
  request: { params: reportsSchemas.reportParams },
  responses: { 200: json(AdminReportDetail, 'Report'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/reports/{id}/resolve',
  tags: ADMIN,
  summary: 'Dismiss a report, or remove the reported item',
  description:
    'remove: deletes the message for everyone (or takes the job listing down for good; note is then ' +
    'shown to the poster) and closes all open reports on it. dismiss: closes ' +
    'this one. Already resolved → 409 REPORT_ALREADY_RESOLVED. Audited. Accepts Idempotency-Key.' +
    modNote,
  security: adminSecured,
  request: {
    ...idempotencyHeader,
    params: reportsSchemas.reportParams,
    ...body(reportsSchemas.resolveReportBody),
  },
  responses: { 200: json(AdminReportDetail, 'Resolved'), ...adminErrors(400, 404, 409) },
});

// ---------------------------------------------------------------------------
// Module 19: Careers (/v1/jobs) — plans/19-careers.md
// ---------------------------------------------------------------------------
const CAREERS_TAGS = ['Careers'];
const JobCard = registry.register('JobCard', careersSchemas.jobCard);
const JobDetail = registry.register('JobDetail', careersSchemas.jobDetail);
const MyApplication = registry.register('MyJobApplication', careersSchemas.myApplication);
const Applicant = registry.register('JobApplicant', careersSchemas.applicant);
const MyResume = registry.register('MyResume', careersSchemas.myResume);
const AdminJobDetail = registry.register('AdminJobDetail', careersSchemas.adminJobDetail);
const careersNote = ' Advocates only, verified or not (clients → 403).';
const postNote = ' Verified advocates (else 403 ADVOCATE_NOT_VERIFIED).';
const jobId = { params: careersSchemas.jobParams };
registry.registerPath({
  method: 'get',
  path: '/v1/jobs',
  tags: CAREERS_TAGS,
  summary: 'Open listings',
  description:
    'Latest approval first. Filters: kind, practiceArea (repeat or comma separated), city (part of ' +
    'the name), courtId, workMode, q (title, organisation, city).' +
    careersNote,
  security: secured,
  request: { query: careersSchemas.listJobsQuery },
  responses: { 200: json(page(JobCard), 'Listings'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs',
  tags: CAREERS_TAGS,
  summary: 'Post a listing (goes to review)',
  description:
    'status is pending_review until a moderator approves. applyBy: today to 90 days; without it the ' +
    'listing closes 30 days after it goes live. At most 5 new a day and 10 open or in review ' +
    '(429 JOB_LIMIT_REACHED). Accepts Idempotency-Key.' +
    postNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(careersSchemas.createJobBody) },
  responses: {
    402: json(ErrorBody, 'Plan limit reached (PLAN_LIMIT_REACHED)'),
    201: json(JobDetail, 'Sent for review'),
    ...errors(400, 401, 403, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/jobs/mine',
  tags: CAREERS_TAGS,
  summary: 'Listings I posted',
  description: 'Every status, newest first, with rejectReason and applicantCount.' + careersNote,
  security: secured,
  request: { query: careersSchemas.myJobsQuery },
  responses: { 200: json(page(JobDetail), 'My listings'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/jobs/{id}',
  tags: CAREERS_TAGS,
  summary: 'One listing',
  description:
    'Open listings, my own in any status, and ones I applied to; anything else → 404.' +
    careersNote,
  security: secured,
  request: jobId,
  responses: { 200: json(JobDetail, 'Listing'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/jobs/{id}',
  tags: CAREERS_TAGS,
  summary: 'Edit my listing',
  description:
    'Editing a live or rejected listing sends it back to review (hidden until approved); changing ' +
    'only applyBy of a live one does not. Closed → 409 JOB_STATE_CONFLICT.' +
    postNote,
  security: secured,
  request: { ...jobId, ...body(careersSchemas.updateJobBody) },
  responses: { 200: json(JobDetail, 'Saved'), ...errors(400, 401, 403, 404, 409, 422) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/jobs/{id}',
  tags: CAREERS_TAGS,
  summary: 'Delete my listing',
  description: 'Hidden at once; cannot be restored.' + careersNote,
  security: secured,
  request: jobId,
  responses: { ...noContent, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/{id}/close',
  tags: CAREERS_TAGS,
  summary: 'Close my live listing',
  description: 'reason: filled, or poster (other). Not live → 409.' + careersNote,
  security: secured,
  request: { ...jobId, ...body(careersSchemas.closeJobBody) },
  responses: { 200: json(JobDetail, 'Closed'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/{id}/reopen',
  tags: CAREERS_TAGS,
  summary: 'Reopen my closed listing (goes to review)',
  description: 'Not for one a moderator removed (409).' + postNote,
  security: secured,
  request: { ...jobId, ...body(careersSchemas.reopenJobBody) },
  responses: { 200: json(JobDetail, 'Sent for review'), ...errors(400, 401, 403, 404, 409, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/{id}/report',
  tags: CAREERS_TAGS,
  summary: 'Report a listing',
  description:
    'One per person and listing (again → 200 with the first one). Own → 422 CANNOT_REPORT_OWN. ' +
    '20 a day. Accepts Idempotency-Key.' +
    careersNote,
  security: secured,
  request: { ...jobId, ...idempotencyHeader, ...body(careersSchemas.reportJobBody) },
  responses: {
    200: json(z.object({ reportId: z.string().uuid() }), 'Already reported'),
    201: json(z.object({ reportId: z.string().uuid() }), 'Reported'),
    ...errors(400, 401, 403, 404, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/jobs/applications/mine',
  tags: CAREERS_TAGS,
  summary: 'Listings I applied to',
  description: 'Newest first, with the listing (also when it is closed).' + careersNote,
  security: secured,
  request: { query: careersSchemas.myApplicationsQuery },
  responses: { 200: json(page(MyApplication), 'My applications'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/{id}/apply',
  tags: CAREERS_TAGS,
  summary: 'Apply to a listing',
  description:
    'resumeFileId: a finished upload with purpose resume; without it my saved résumé is sent (none → ' +
    '422 RESUME_REQUIRED). The poster will see the CV and the note. 409 ALREADY_APPLIED, JOB_CLOSED; ' +
    '422 CANNOT_APPLY_TO_OWN_JOB; 20 a day (429 APPLICATION_LIMIT_REACHED); suspended → 403 ' +
    'ADVOCATE_SUSPENDED. After withdrawing you can apply again. Accepts Idempotency-Key.' +
    careersNote,
  security: secured,
  request: { ...jobId, ...idempotencyHeader, ...body(careersSchemas.applyBody) },
  responses: {
    201: json(MyApplication, 'Applied'),
    ...errors(400, 401, 403, 404, 409, 422, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/applications/{id}/withdraw',
  tags: CAREERS_TAGS,
  summary: 'Withdraw my application',
  description:
    'The poster loses the CV and the note at once. Already rejected, hired or withdrawn → 409 ' +
    'APPLICATION_STATE_CONFLICT.' +
    careersNote,
  security: secured,
  request: jobId,
  responses: { 200: json(MyApplication, 'Withdrawn'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/jobs/{id}/applications',
  tags: CAREERS_TAGS,
  summary: 'Applicants of my listing',
  description:
    'The poster only (else 404). Withdrawn ones are left out. Never phone or email. Open a CV with ' +
    'GET /v1/files/{id}/url.' +
    careersNote,
  security: secured,
  request: { ...jobId, query: careersSchemas.applicantsQuery },
  responses: { 200: json(page(Applicant), 'Applicants'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/applications/{id}/status',
  tags: CAREERS_TAGS,
  summary: 'Shortlist, reject or hire an applicant',
  description:
    'The poster only. rejected and hired are final (409 APPLICATION_STATE_CONFLICT). The applicant ' +
    'gets a push that says only "Your application was updated".' +
    careersNote,
  security: secured,
  request: { ...jobId, ...body(careersSchemas.applicationStatusBody) },
  responses: { 200: json(Applicant, 'Saved'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/jobs/applications/{id}/chat',
  tags: CAREERS_TAGS,
  summary: 'Message an applicant',
  description:
    'The poster opens the normal chat with the applicant (verified or not), who can reply there. Not ' +
    'counted in the 10 new chats a day. The applicant cannot open it.' +
    postNote,
  security: secured,
  request: jobId,
  responses: {
    200: json(ChatThreadDetail, 'Existing chat'),
    201: json(ChatThreadDetail, 'New chat'),
    ...errors(400, 401, 403, 404),
  },
});

// Résumé
const resumeBody = z.object({ resume: MyResume });
registry.registerPath({
  method: 'get',
  path: '/v1/resume',
  tags: CAREERS_TAGS,
  summary: 'My saved résumé',
  description: 'resume is null when there is none.' + careersNote,
  security: secured,
  responses: {
    200: json(z.object({ resume: MyResume.nullable() }), 'Résumé'),
    ...errors(401, 403),
  },
});
registry.registerPath({
  method: 'put',
  path: '/v1/resume',
  tags: CAREERS_TAGS,
  summary: 'Save or replace my résumé',
  description:
    'fileId: a finished upload with purpose resume. visibility: only_me (default), verified (verified ' +
    'advocates can open it from my profile), everyone (also a public link, shareUrl: warn first). ' +
    'Leaving everyone kills the link for good. Applications already sent keep their CV.' +
    careersNote,
  security: secured,
  request: body(careersSchemas.putResumeBody),
  responses: { 200: json(resumeBody, 'Saved'), ...errors(400, 401, 403, 404, 409) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/resume',
  tags: CAREERS_TAGS,
  summary: 'Delete my résumé',
  description: 'Applications already sent keep their CV.' + careersNote,
  security: secured,
  responses: { ...noContent, ...errors(401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/resume/link',
  tags: CAREERS_TAGS,
  summary: 'Replace my public link',
  description: 'The old link stops working at once. Link off → 409 RESUME_LINK_OFF.' + careersNote,
  security: secured,
  responses: { 200: json(resumeBody, 'New link'), ...errors(401, 403, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/advocates/{id}/resume',
  tags: CAREERS_TAGS,
  summary: "Another advocate's résumé",
  description:
    'Only when its owner shares it (visibility verified or everyone), else 404. Short-lived link.' +
    postNote,
  security: secured,
  request: jobId,
  responses: { 200: json(careersSchemas.resumeFile, 'File link'), ...errors(400, 401, 403, 404) },
});
const resumeSlug = { params: careersSchemas.resumeSlugParams };
registry.registerPath({
  method: 'get',
  path: '/v1/public/resume/{slug}',
  tags: ['Public'],
  summary: 'A public résumé link (JSON, no sign-in)',
  description:
    'Never phone, email, address or enrolment number. 30 / min / IP. Header X-Robots-Tag: noindex.',
  request: resumeSlug,
  responses: { 200: json(careersSchemas.publicResume, 'Résumé'), ...errors(400, 404, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/r/{slug}',
  tags: ['Public'],
  summary: 'A public résumé link (HTML page; this is shareUrl)',
  description: 'Plain page with a button that opens the file. Not indexed. 404 is a page too.',
  request: resumeSlug,
  responses: {
    200: { description: 'HTML page', content: { 'text/html': { schema: z.string() } } },
    404: { description: 'HTML page', content: { 'text/html': { schema: z.string() } } },
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/careers/jobs',
  tags: ADMIN,
  summary: 'Job listings for review',
  description:
    'status defaults to live. Listings go live when posted (no approval step); pending_review / rejected only hold older listings. pending_review is oldest first, others newest first. (/v1/admin/jobs is the ' +
    'background jobs page.) Never applicants or CVs.' +
    modNote,
  security: adminSecured,
  request: { query: careersSchemas.adminJobsQuery },
  responses: { 200: json(page(AdminJobDetail), 'Listings'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/careers/jobs/{id}',
  tags: ADMIN,
  summary: 'One job listing',
  description: 'Audited (job.view). Never applicants or CVs.' + modNote,
  security: adminSecured,
  request: jobId,
  responses: { 200: json(AdminJobDetail, 'Listing'), ...adminErrors(400, 404) },
});
for (const [action, summary] of [['remove', 'Take a listing down for good']] as const) {
  registry.registerPath({
    method: 'post',
    path: `/v1/admin/careers/jobs/{id}/${action}`,
    tags: ADMIN,
    summary,
    description:
      'reason: 10 to 300 characters, shown to the poster in the app (not in the push). Audited.' +
      (action === 'remove' ? ' Closes its open reports.' : '') +
      modNote,
    security: adminSecured,
    request: { ...jobId, ...body(careersSchemas.jobReasonBody) },
    responses: { 200: json(AdminJobDetail, 'Saved'), ...adminErrors(400, 404, 409) },
  });
}

// ---------------------------------------------------------------------------
// Module 15d: Credits (/v1/credits) — plans/15d-open-requests.md
// ---------------------------------------------------------------------------
const CREDITS_TAGS = ['Credits'];
const CreditWallet = registry.register('CreditWallet', creditsSchemas.walletSchema);
const CreditLedgerItem = registry.register('CreditLedgerItem', creditsSchemas.ledgerItem);
const AdminCredits = registry.register('AdminCredits', creditsSchemas.adminCredits);
const creditsNote = ' Verified advocates (else 403 ADVOCATE_NOT_VERIFIED; clients 403).';
registry.registerPath({
  method: 'get',
  path: '/v1/credits',
  tags: CREDITS_TAGS,
  summary: 'My credits',
  description:
    'Credits are used to accept open client requests. Every advocate gets 5 when they are verified ' +
    '(once per enrolment number). They cannot be bought: show no price and no buy button.' +
    creditsNote,
  security: secured,
  responses: { 200: json(CreditWallet, 'Wallet'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/credits/ledger',
  tags: CREDITS_TAGS,
  summary: 'My credit history',
  description: 'Newest first.' + creditsNote,
  security: secured,
  request: { query: creditsSchemas.ledgerQuery },
  responses: { 200: json(page(CreditLedgerItem), 'History'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/advocates/{id}/credits',
  tags: ADMIN,
  summary: 'An advocate’s credits',
  description: 'Balance and history with notes, newest first. super only. Audited.',
  security: adminSecured,
  request: { params: creditsSchemas.adjustParams, query: creditsSchemas.ledgerQuery },
  responses: { 200: json(AdminCredits, 'Credits'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/advocates/{id}/credits',
  tags: ADMIN,
  summary: 'Add or take away credits',
  description:
    'super only. Idempotency-Key is required. Below zero → 409 CREDITS_INSUFFICIENT. Audited.',
  security: adminSecured,
  request: {
    params: creditsSchemas.adjustParams,
    ...idempotencyHeader,
    ...body(creditsSchemas.adjustBody),
  },
  responses: { 200: json(AdminCredits, 'Credits'), ...adminErrors(400, 404, 409) },
});

// ---------------------------------------------------------------------------
// Module 15d: Open client requests (/v1/open-requests) — plans/15d-open-requests.md
// ---------------------------------------------------------------------------
const OPENREQ_TAGS = ['Open requests'];
const MyOpenRequest = registry.register('MyOpenRequest', openReqSchemas.myRequest);
const MyOpenRequestDetail = registry.register(
  'MyOpenRequestDetail',
  openReqSchemas.myRequestDetail,
);
const OpenRequestCard = registry.register('OpenRequestCard', openReqSchemas.requestCard);
const UnlockedRequest = registry.register('UnlockedRequest', openReqSchemas.unlockedRequest);
const OpenRequestFeed = registry.register('OpenRequestFeed', openReqSchemas.feedResponse);
const OpenRequestHome = registry.register('OpenRequestHome', openReqSchemas.homeResponse);
const openReqId = { params: openReqSchemas.requestParams };
const orClientOnly = ' Clients only (advocates → 403).';
const advOnly = ' Verified advocates only (else 403 ADVOCATE_NOT_VERIFIED; clients 403).';
registry.registerPath({
  method: 'post',
  path: '/v1/open-requests',
  tags: OPENREQ_TAGS,
  summary: 'Ask for an advocate',
  description:
    'Live at once for verified advocates nearby. Open for 24 hours (today), 3 days (this_week) or ' +
    '7 days (flexible). lat / lng are rounded to about 1 km before saving and never shown. A phone ' +
    'number, email or link in the text → 422 CONTACT_IN_TEXT. At most 2 open and 3 new a day (429 ' +
    'OPEN_REQUEST_LIMIT_REACHED, details.scope open | day). After 2 requests removed by a moderator ' +
    '→ 403 OPEN_REQUESTS_PAUSED with details.until. Accepts Idempotency-Key.' +
    orClientOnly,
  security: secured,
  request: { ...idempotencyHeader, ...body(openReqSchemas.createRequestBody) },
  responses: {
    402: json(ErrorBody, 'Plan limit reached (PLAN_LIMIT_REACHED)'),
    201: json(MyOpenRequestDetail, 'Posted'),
    ...errors(400, 401, 403, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/open-requests/mine',
  tags: OPENREQ_TAGS,
  summary: 'My requests',
  description: 'Newest first. status: active, ended or all.' + orClientOnly,
  security: secured,
  request: { query: openReqSchemas.mineQuery },
  responses: { 200: json(page(MyOpenRequest), 'Requests'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/open-requests/mine/{id}',
  tags: OPENREQ_TAGS,
  summary: 'One of my requests, with the advocates who accepted',
  description:
    'Each has a chatThreadId: the client can chat with every one of them.' + orClientOnly,
  security: secured,
  request: openReqId,
  responses: { 200: json(MyOpenRequestDetail, 'Request'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/open-requests/{id}',
  tags: OPENREQ_TAGS,
  summary: 'Change my request',
  description: 'Until the first advocate accepts; then 409 OPEN_REQUEST_LOCKED.' + orClientOnly,
  security: secured,
  request: { ...openReqId, ...body(openReqSchemas.updateRequestBody) },
  responses: { 200: json(MyOpenRequestDetail, 'Saved'), ...errors(400, 401, 403, 404, 409, 422) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/open-requests/{id}/close',
  tags: OPENREQ_TAGS,
  summary: 'Close my request',
  description:
    'advocateId is optional, only with found_advocate, and must have accepted (else 422 ' +
    'ADVOCATE_NOT_IN_REQUEST). The chats stay open.' +
    orClientOnly,
  security: secured,
  request: { ...openReqId, ...body(openReqSchemas.closeRequestBody) },
  responses: { 200: json(MyOpenRequestDetail, 'Closed'), ...errors(400, 401, 403, 404, 409, 422) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/open-requests/feed',
  tags: OPENREQ_TAGS,
  summary: 'Open client requests near me',
  description:
    'Matched from my live location (sharing on, under 30 minutes old), else my chamber; with neither, ' +
    'locationNeeded is true. matterType: several, comma separated. Ones I accepted or dismissed, full ' +
    'ones and clients I already talk to are left out. hidden=true lists only what I hid.' +
    advOnly,
  security: secured,
  request: { query: openReqSchemas.feedQuery },
  responses: { 200: json(OpenRequestFeed, 'Requests'), ...errors(400, 401, 403, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/open-requests/home',
  tags: OPENREQ_TAGS,
  summary: 'Home carousel',
  description: 'The newest 10 within 10 km, how many there are, and my credits.' + advOnly,
  security: secured,
  responses: { 200: json(OpenRequestHome, 'Carousel'), ...errors(401, 403, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/open-requests/accepted',
  tags: OPENREQ_TAGS,
  summary: 'Requests I accepted',
  description: 'Latest first, also after they ended.' + advOnly,
  security: secured,
  request: { query: openReqSchemas.acceptedQuery },
  responses: { 200: json(page(UnlockedRequest), 'Accepted'), ...errors(400, 401, 403, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/open-requests/{id}',
  tags: OPENREQ_TAGS,
  summary: 'One request',
  description:
    'Before accepting: no client name, no exact place. After accepting: also client, chatThreadId, ' +
    'leadId and consultationId. Never a phone or email. Not open for me any more → 404.' +
    advOnly,
  security: secured,
  request: openReqId,
  responses: {
    200: json(z.union([OpenRequestCard, UnlockedRequest]), 'Request'),
    ...errors(400, 401, 403, 404, 429),
  },
});
for (const [method, path, summary, note, ok] of [
  [
    'post',
    'hide',
    'Hide a request',
    'Leaves the main list; still listed with hidden=true and can still be accepted.',
    200,
  ],
  ['delete', 'hide', 'Unhide a request', 'Back in the main list.', 200],
  [
    'post',
    'dismiss',
    'Not interested',
    'Gone for good: 404 from now on, it can’t be accepted.',
    204,
  ],
] as const) {
  registry.registerPath({
    method,
    path: `/v1/open-requests/{id}/${path}`,
    tags: OPENREQ_TAGS,
    summary,
    description: note + ' Already accepted → 409 OPEN_REQUEST_STATE_CONFLICT.' + advOnly,
    security: secured,
    request: openReqId,
    responses: {
      ...(ok === 200 ? { 200: json(OpenRequestCard, 'Saved') } : { 204: { description: 'Done' } }),
      ...errors(400, 401, 403, 404, 409),
    },
  });
}
registry.registerPath({
  method: 'post',
  path: '/v1/open-requests/{id}/report',
  tags: OPENREQ_TAGS,
  summary: 'Report a request (fake, spam…)',
  description:
    'One per advocate and request (again → 200 with the same reportId). A moderator who removes it ' +
    'gives every advocate who accepted their credits back. At most 20 a day. Accepts Idempotency-Key.' +
    advOnly,
  security: secured,
  request: { ...openReqId, ...idempotencyHeader, ...body(openReqSchemas.reportRequestBody) },
  responses: {
    201: json(z.object({ reportId: z.string().uuid(), created: z.boolean() }), 'Reported'),
    200: json(z.object({ reportId: z.string().uuid(), created: z.boolean() }), 'Already reported'),
    ...errors(400, 401, 403, 404, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/open-requests/{id}/accept',
  tags: OPENREQ_TAGS,
  summary: 'Accept: use credits, unlock the client, open the chat',
  description:
    'credits = the costCredits the app showed. One step: credits used, client unlocked, lead and ' +
    'chat created. Accepting again costs nothing (200). 409: OPEN_REQUEST_FULL (3 already accepted, ' +
    'not charged), CREDITS_INSUFFICIENT, PRICE_CHANGED, ALREADY_IN_CONTACT, ' +
    'OPEN_REQUEST_STATE_CONFLICT (ended). Accepts Idempotency-Key.' +
    advOnly,
  security: secured,
  request: { ...openReqId, ...idempotencyHeader, ...body(openReqSchemas.acceptBody) },
  responses: {
    201: json(UnlockedRequest, 'Accepted'),
    200: json(UnlockedRequest, 'Already accepted'),
    ...errors(400, 401, 403, 404, 409, 429),
  },
});

// ---------------------------------------------------------------------------
// Module 20a: Legal updates + bookmarks — plans/20-library.md (reduced scope)
// ---------------------------------------------------------------------------
const LIB_TAGS = ['Legal updates'];
const UpdateCard = registry.register('LegalUpdateCard', librarySchemas.updateCard);
const UpdateDetail = registry.register('LegalUpdate', librarySchemas.updateDetail);
const AdminLegalUpdate = registry.register('AdminLegalUpdate', librarySchemas.adminUpdate);
const BookmarkItem = registry.register('Bookmark', librarySchemas.bookmarkItem);
const libId = { params: librarySchemas.idParams };
const anyApp = ' Any signed-in app user.';
const libEditorNote = ' moderator or super (verifier → 403). Audited.';
const libWriterNote =
  " Any admin role. A blog (sourceType editorial) is its author's: only they (and super) see and " +
  "change it, someone else's → 404. Imported news: moderator or super (verifier → 403). Audited.";
registry.registerPath({
  method: 'get',
  path: '/v1/updates',
  tags: LIB_TAGS,
  summary: 'Legal updates',
  description:
    'Published, newest first. q searches title, excerpt and court. sourceType: editorial = the ' +
    "Blogs tab (admins' blogs: author, coverImage), news = the News tab; leave out for both." +
    anyApp,
  security: secured,
  request: { query: librarySchemas.listUpdatesQuery },
  responses: { 200: json(page(UpdateCard), 'Updates'), ...errors(400, 401) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/updates/home',
  tags: LIB_TAGS,
  summary: 'The newest 3, for the home page',
  description: 'See all: GET /v1/updates.' + anyApp,
  security: secured,
  responses: { 200: json(z.object({ items: z.array(UpdateCard) }), 'Updates'), ...errors(401) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/updates/{id}',
  tags: LIB_TAGS,
  summary: 'One legal update',
  description: 'bodyMd is Markdown (no HTML). A draft or archived one → 404.' + anyApp,
  security: secured,
  request: libId,
  responses: { 200: json(UpdateDetail, 'Update'), ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/bookmarks',
  tags: LIB_TAGS,
  summary: 'My saved items',
  description: 'Newest first. Items no longer published are left out.' + anyApp,
  security: secured,
  request: { query: librarySchemas.bookmarksQuery },
  responses: { 200: json(page(BookmarkItem), 'Saved'), ...errors(400, 401) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/bookmarks',
  tags: LIB_TAGS,
  summary: 'Save an item',
  description: 'targetType legal_update. Saved already → 200.' + anyApp,
  security: secured,
  request: body(librarySchemas.bookmarkBody),
  responses: {
    201: json(BookmarkItem, 'Saved'),
    200: json(BookmarkItem, 'Already saved'),
    ...errors(400, 401, 404),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/bookmarks',
  tags: LIB_TAGS,
  summary: 'Remove a saved item',
  description: 'Same body as saving.' + anyApp,
  security: secured,
  request: body(librarySchemas.bookmarkBody),
  responses: { 204: { description: 'Removed' }, ...errors(400, 401, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/updates',
  tags: ADMIN,
  summary: 'Legal updates (every status)',
  description:
    'Newest first. Filters: status (draft, published, archived, pending, rejected) and sourceType ' +
    '(editorial, news); the review queue is ?sourceType=news&status=pending.' +
    libWriterNote,
  security: adminSecured,
  request: { query: librarySchemas.adminUpdatesQuery },
  responses: { 200: json(page(AdminLegalUpdate), 'Updates'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/updates',
  tags: ADMIN,
  summary: 'New blog / legal update (draft)',
  description:
    'Our own words only: no copied articles, no scraping. Markdown without HTML; links https. ' +
    'fileId: a PDF, coverFileId: a cover image (purpose blog_cover), both from ' +
    '/v1/admin/files/uploads; sourceUrl: an optional https link. The author is the signed-in admin. ' +
    'SEO (optional, admin only, never in the app): metaTitle ≤ 70, metaDescription ≤ 160, ' +
    'canonicalUrl (https), metaLinks: up to 10 { label ≤ 80, url https }. ' +
    'Accepts Idempotency-Key.' +
    libWriterNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(librarySchemas.createUpdateBody) },
  responses: { 201: json(AdminLegalUpdate, 'Draft'), ...adminErrors(400, 422) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/updates/{id}',
  tags: ADMIN,
  summary: 'One legal update',
  description: libWriterNote.trim(),
  security: adminSecured,
  request: libId,
  responses: { 200: json(AdminLegalUpdate, 'Update'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/updates/{id}',
  tags: ADMIN,
  summary: 'Edit (a new version)',
  description:
    'Send the version you edited; another save meanwhile → 409 VERSION_CONFLICT. The old content ' +
    'is kept (GET …/revisions). coverFileId / fileId / metaTitle / metaDescription / canonicalUrl: ' +
    'null removes it; metaLinks: send the whole list ([] clears). Imported news is never edited: ' +
    '422 NEWS_FIELD_READ_ONLY (archive, unpublish or delete it instead).' +
    libWriterNote,
  security: adminSecured,
  request: { ...libId, ...body(librarySchemas.updateUpdateBody) },
  responses: { 200: json(AdminLegalUpdate, 'Saved'), ...adminErrors(400, 404, 409, 422) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/admin/updates/{id}',
  tags: ADMIN,
  summary: 'Delete a draft or archived update',
  description:
    'Published → 409 (archive first). Its bookmarks, revisions, PDF and cover go too.' +
    libWriterNote,
  security: adminSecured,
  request: libId,
  responses: { 204: { description: 'Deleted' }, ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/updates/{id}/revisions',
  tags: ADMIN,
  summary: 'Earlier versions',
  description: 'Newest first, the content as it was before each edit.' + libWriterNote,
  security: adminSecured,
  request: libId,
  responses: {
    200: json(z.object({ items: z.array(librarySchemas.revision) }), 'Revisions'),
    ...adminErrors(400, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/updates/{id}/publish',
  tags: ADMIN,
  summary: 'Publish',
  description:
    'originalContent must be true (our own words). notify (default true): push "New legal update" ' +
    'to users who turned it on, at most one a day each. Already published → 409. Imported news → 422 ' +
    'NEWS_USE_APPROVE.' +
    libWriterNote,
  security: adminSecured,
  request: { ...libId, ...body(librarySchemas.publishBody) },
  responses: { 200: json(AdminLegalUpdate, 'Published'), ...adminErrors(400, 404, 409) },
});
for (const [path, summary] of [
  ['archive', 'Archive (hidden in the app)'],
  ['unpublish', 'Back to draft'],
] as const) {
  registry.registerPath({
    method: 'post',
    path: `/v1/admin/updates/{id}/${path}`,
    tags: ADMIN,
    summary,
    description: libWriterNote.trim(),
    security: adminSecured,
    request: libId,
    responses: { 200: json(AdminLegalUpdate, 'Saved'), ...adminErrors(400, 404) },
  });
}
const newsNote =
  ' Imported news (sourceType news) arrives as pending: only metadata (title, a short description, ' +
  'publisher, date, link, image link), never the article text. It never sends the update push.';
registry.registerPath({
  method: 'post',
  path: '/v1/admin/updates/{id}/approve',
  tags: ADMIN,
  summary: 'Approve imported news (pending → published)',
  description:
    'Optional category to replace the guessed one. Not pending → 409.' + newsNote + libEditorNote,
  security: adminSecured,
  request: { ...libId, ...body(librarySchemas.approveBody) },
  responses: { 200: json(AdminLegalUpdate, 'Approved'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/updates/{id}/reject',
  tags: ADMIN,
  summary: 'Reject imported news (pending → rejected)',
  description: 'Optional reason (≤ 200). Deleted 30 days later.' + newsNote + libEditorNote,
  security: adminSecured,
  request: { ...libId, ...body(librarySchemas.rejectBody) },
  responses: { 200: json(AdminLegalUpdate, 'Rejected'), ...adminErrors(400, 404, 409) },
});
// --- Legal news (GNews) -----------------------------------------------------------------------
const NewsCredit = z
  .object({
    sourceName: z.string(),
    sourceUrl: z.string().nullable(),
    originalUrl: z.string().nullable(),
    publishedAt: z.string().nullable(),
    creditText: z.string().openapi({ example: 'Originally published by LiveLaw' }),
  })
  .openapi('NewsCredit');
const NewsCard = z
  .object({
    id: z.string().uuid(),
    title: z.string(),
    summary: z.string().nullable(),
    imageUrl: z
      .string()
      .nullable()
      .openapi({ description: "The publisher's image link (never copied)." }),
    sourceName: z.string(),
    sourceUrl: z.string().nullable(),
    originalUrl: z.string().nullable(),
    publishedAt: z.string().nullable(),
    category: z.enum(['court', 'legislation', 'profession', 'sports', 'politics', 'policy']),
    bodyAvailable: z
      .boolean()
      .openapi({ description: 'Always true: only items with the complete body are returned.' }),
    content: z.string().openapi({
      description:
        'The complete article: plain text, paragraphs split by a blank line. In the list and the detail.',
    }),
    readMins: z.number().int().nullable(),
    provider: z.string().nullable(),
    credit: NewsCredit,
    attribution: z.string().nullable().openapi({ example: 'Powered by GNews' }),
  })
  .openapi('NewsCard');
const NewsDetail = NewsCard.openapi('NewsDetail');
const NEWS_TAGS = ['Legal news'];
const newsId = { params: newsSchemas.newsIdParams };
registry.registerPath({
  method: 'get',
  path: '/v1/legal-news',
  tags: NEWS_TAGS,
  summary: 'Legal news list',
  description:
    'Published news (GNews + older NewsData items), newest first; never from a blocked publisher. ' +
    'Show the credit line under the title and "Powered by GNews" when attribution is set.' +
    anyApp,
  security: secured,
  request: { query: newsSchemas.listNewsQuery },
  responses: { 200: json(page(NewsCard), 'News'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/legal-news/{id}',
  tags: NEWS_TAGS,
  summary: 'One news article (full text when available)',
  description:
    'content only while LEGAL_NEWS_SHOW_FULL_CONTENT=true and the item has it (bodyAvailable); ' +
    'else the summary only. Always the source credit.' +
    anyApp,
  security: secured,
  request: newsId,
  responses: { 200: json(NewsDetail, 'Article'), ...errors(400, 401, 403, 404) },
});
const newsAdminNote = ' Moderator or super; audited.';
registry.registerPath({
  method: 'get',
  path: '/v1/admin/legal-news/status',
  tags: ADMIN,
  summary: 'News import status',
  description:
    'Provider, key set (yes/no only), switch, calls today / cap (UTC day), stop reason, last run report.' +
    newsAdminNote,
  security: adminSecured,
  responses: { 200: json(z.record(z.unknown()), 'Status'), ...adminErrors() },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/legal-news/import',
  tags: ADMIN,
  summary: 'Run one GNews import now',
  description:
    'Super only. Uses up to 8 GNews calls (counted in the daily cap). Returns the run report. Accepts Idempotency-Key.',
  security: adminSecured,
  request: idempotencyHeader,
  responses: { 200: json(z.record(z.unknown()), 'Report'), ...adminErrors() },
});
const NewsFilters = z
  .object({
    keywords: z.array(z.string()),
    politicsKeywords: z.array(z.string()),
    sportsKeywords: z.array(z.string()),
    blockedWords: z.array(z.string()),
    allowedPhrases: z.array(z.string()),
    trustedPublishers: z.array(z.string()),
  })
  .openapi('NewsFilters');
registry.registerPath({
  method: 'get',
  path: '/v1/admin/legal-news/filters',
  tags: ADMIN,
  summary: 'News filter lists',
  description:
    'Keep only with ≥ 1 legal, politics or sports keyword (everything from the sports headlines counts as sports), and no blocked word (whole word, plurals too; allowedPhrases such as "corporate affairs" are ignored for the blocklist); trusted publishers win duplicates.' +
    newsAdminNote,
  security: adminSecured,
  responses: { 200: json(NewsFilters, 'Lists'), ...adminErrors() },
});
registry.registerPath({
  method: 'put',
  path: '/v1/admin/legal-news/filters',
  tags: ADMIN,
  summary: 'Change news filter lists',
  description:
    'Each list sent replaces the stored one (lower case). Used from the next import, no deploy.' +
    newsAdminNote,
  security: adminSecured,
  request: body(newsSchemas.newsFiltersBody),
  responses: { 200: json(NewsFilters, 'Lists'), ...adminErrors(400) },
});
const BlockedPublisher = z
  .object({
    host: z.string(),
    reason: z.string().nullable(),
    createdAt: z.string(),
    hiddenItems: z.number().int(),
  })
  .openapi('BlockedPublisher');
registry.registerPath({
  method: 'get',
  path: '/v1/admin/legal-news/publishers/blocked',
  tags: ADMIN,
  summary: 'Blocked news publishers',
  description: 'hiddenItems = published items of that publisher now hidden.' + newsAdminNote,
  security: adminSecured,
  responses: {
    200: json(z.object({ items: z.array(BlockedPublisher) }), 'Blocked'),
    ...adminErrors(),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/legal-news/publishers/blocked',
  tags: ADMIN,
  summary: 'Block a news publisher',
  description:
    'host = site name (example.com; a link works too). All its items are hidden at once and future imports skip it. ' +
    'Accepts Idempotency-Key.' +
    newsAdminNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(newsSchemas.blockPublisherBody) },
  responses: {
    201: json(
      z.object({ host: z.string(), reason: z.string().nullable(), hiddenItems: z.number().int() }),
      'Blocked',
    ),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/admin/legal-news/publishers/blocked',
  tags: ADMIN,
  summary: 'Unblock a news publisher',
  description: 'Its items show again (unless taken down one by one).' + newsAdminNote,
  security: adminSecured,
  request: { query: newsSchemas.unblockPublisherQuery },
  responses: { 204: { description: 'Unblocked' }, ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/legal-news/{id}/takedown',
  tags: ADMIN,
  summary: 'Take one news item down',
  description:
    'reason e.g. "publisher request". Hidden at once; a later import never brings it back.' +
    newsAdminNote,
  security: adminSecured,
  request: { ...newsId, ...body(newsSchemas.takedownBody) },
  responses: {
    200: json(
      z.object({ id: z.string().uuid(), status: z.literal('rejected'), reason: z.string() }),
      'Taken down',
    ),
    ...adminErrors(400, 404, 409),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/updates/approve-bulk',
  tags: ADMIN,
  summary: 'Approve up to 100 pending news items',
  description:
    'Each id on its own: unknown / editorial → skipped not_found, not pending → skipped not_pending. ' +
    'Accepts Idempotency-Key.' +
    newsNote +
    libEditorNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(librarySchemas.approveBulkBody) },
  responses: { 200: json(librarySchemas.bulkResult, 'Result'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/updates/reject-bulk',
  tags: ADMIN,
  summary: 'Reject up to 100 pending news items',
  description: 'Same rules as approve-bulk. Accepts Idempotency-Key.' + newsNote + libEditorNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(librarySchemas.rejectBulkBody) },
  responses: { 200: json(librarySchemas.bulkResult, 'Result'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/files/uploads',
  tags: ADMIN,
  summary: 'Upload a PDF or a blog cover image',
  description:
    'purpose legal_update: a PDF ≤ 20 MB (use as fileId). purpose blog_cover: JPEG / PNG / WebP ' +
    '≤ 5 MB (use as coverFileId). PUT the bytes to uploadUrl, then POST /v1/admin/files/{id}/complete.' +
    libWriterNote,
  security: adminSecured,
  request: body(librarySchemas.adminUploadBody),
  responses: { 201: json(librarySchemas.uploadTicket, 'Ticket'), ...adminErrors(400, 503) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/files/{id}/complete',
  tags: ADMIN,
  summary: 'Confirm the PDF upload',
  description: libWriterNote.trim(),
  security: adminSecured,
  request: libId,
  responses: {
    200: json(
      z.object({ id: z.string().uuid(), sizeBytes: z.number().int(), sha256: z.string() }),
      'Done',
    ),
    ...adminErrors(400, 404, 409, 422),
  },
});

// ---------------------------------------------------------------------------
// Module 20b: Bar directory by court (Digital Diary) — plans/20-library.md
// ---------------------------------------------------------------------------
const BAR_TAGS = ['Bar directory'];
const DirectoryCourt = registry.register('DirectoryCourt', barDirSchemas.directoryCourt);
const DirectoryAdvocate = registry.register('DirectoryAdvocate', barDirSchemas.directoryAdvocate);
const barNote =
  ' Advocates only (client → 403). Lists app-verified advocates by their primary court; blocked ' +
  'either way, suspended or being deleted → left out; you are included. Public card fields only ' +
  '(never phone, email, address or enrolment number).';
registry.registerPath({
  method: 'get',
  path: '/v1/bar-directory/courts',
  tags: BAR_TAGS,
  summary: 'Courts with listed advocates',
  description: 'Your own primary court first (first page), then A → Z.' + barNote,
  security: secured,
  request: { query: barDirSchemas.courtsQuery },
  responses: { 200: json(page(DirectoryCourt), 'Courts'), ...errors(400, 401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/bar-directory/courts/{courtId}/advocates',
  tags: BAR_TAGS,
  summary: "A court's advocates",
  description:
    'A → Z, no ranking. distanceKm is always null here. Open a card with GET /v1/advocates/{id}.' +
    barNote,
  security: secured,
  request: { params: barDirSchemas.courtParams, query: barDirSchemas.advocatesQuery },
  responses: { 200: json(page(DirectoryAdvocate), 'Advocates'), ...errors(400, 401, 403, 404) },
});

// ---------------------------------------------------------------------------
// Module 22: plans, coupons, payments — plans/22-monetisation-recording.md
// ---------------------------------------------------------------------------
const PLANS_TAGS = ['Plans & payments'];
const PlanItem = registry.register('Plan', plansSchemas.planSchema);
const AdminPlanItem = registry.register('AdminPlan', plansSchemas.adminPlanSchema);
const MySubscription = registry.register('MySubscription', plansSchemas.mySubscriptionSchema);
const CouponItem = registry.register('Coupon', plansSchemas.couponSchema);
const CouponQuote = registry.register('CouponQuote', plansSchemas.quoteSchema);
const PaymentOrder = registry.register('PaymentOrder', plansSchemas.orderSchema);
const CreateOrderResult = registry.register('CreateOrderResult', plansSchemas.createOrderResult);
const plansNote =
  ' Clients and advocates (test accounts too); each sees only plans of their own role.';
const requiredKey = {
  headers: z.object({
    'Idempotency-Key': z.string().openapi({ description: 'Required; a UUID. Replays for 24 h.' }),
  }),
};
const planLimitNote =
  'Plan limits: actions that a plan limits (consultation requests, open requests, uploads, new ' +
  'cases, job posts, proxy requests) answer 402 PLAN_LIMIT_REACHED with details { feature, limit, ' +
  'used, resetsAt, plan, upgrade: { plansPath: "/v1/plans" } }. SOS and Call 112 are never limited.';
registry.registerPath({
  method: 'get',
  path: '/v1/plans',
  tags: PLANS_TAGS,
  summary: 'Plans I can choose',
  description:
    'Active plans for your role in display order, FREE plan included (isFree). Prices in paise, ' +
    'INR; one-time purchase per period, no auto-renew. ' +
    planLimitNote +
    plansNote,
  security: secured,
  responses: { 200: listOf(PlanItem, 'Plans (nextCursor always null)'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/plans/me',
  tags: PLANS_TAGS,
  summary: 'My plan',
  description:
    'Current plan (FREE when subscription is null), valid until, and each limit with what is ' +
    'used. Limits always come from the plan as the admin set it now.' +
    plansNote,
  security: secured,
  responses: { 200: json(MySubscription, 'My plan'), ...errors(401, 403) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/plans/{id}/coupon-check',
  tags: PLANS_TAGS,
  summary: 'Check a coupon for a plan',
  description:
    'Server-calculated original, discount and final price. Nothing is counted (a use counts only ' +
    'after a successful payment). Code ignores case. 422: COUPON_INVALID | COUPON_NOT_STARTED | ' +
    'COUPON_EXPIRED | COUPON_NOT_FOR_PLAN | COUPON_USED_UP | COUPON_ALREADY_USED | ' +
    'PLAN_NOT_FOR_SALE (FREE plan). Another role’s or an inactive plan → 404. 20 a minute.' +
    plansNote,
  security: secured,
  request: { params: plansSchemas.planParams, ...body(plansSchemas.couponCheckBody) },
  responses: { 200: json(CouponQuote, 'Prices'), ...errors(400, 401, 403, 404, 422, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/payments/orders',
  tags: PLANS_TAGS,
  summary: 'Start buying a plan',
  description:
    'Idempotency-Key is required. The server sets the amount. Final price 0 (100% coupon) → the ' +
    'plan is granted at once: order.status granted, checkout null. Anything to pay while online ' +
    'payments are off → 422 PAYMENTS_NOT_ENABLED. Otherwise status created + checkout (open ' +
    'Razorpay Checkout with keyId + orderId; the order expires after 30 min). Already on an active ' +
    'paid plan → 409 SUBSCRIPTION_ACTIVE. Coupon errors as in coupon-check. 10 a minute.' +
    plansNote,
  security: secured,
  request: { ...requiredKey, ...body(plansSchemas.createOrderBody) },
  responses: {
    201: json(CreateOrderResult, 'Order'),
    ...errors(400, 401, 403, 404, 409, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/payments/orders/{id}',
  tags: PLANS_TAGS,
  summary: 'One of my orders',
  description:
    'Poll after checkout until status is granted. Another user’s order → 404.' + plansNote,
  security: secured,
  request: { params: plansSchemas.orderParams },
  responses: { 200: json(PaymentOrder, 'Order'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/plans',
  tags: ADMIN,
  summary: 'Plans',
  description: 'All plans with active subscriber counts. super only.',
  security: adminSecured,
  request: { query: plansSchemas.adminPlansQuery },
  responses: { 200: listOf(AdminPlanItem, 'Plans'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/plans',
  tags: ADMIN,
  summary: 'Create a plan',
  description:
    'super only. Audited. entitlements: only catalog keys of the audience (client: ' +
    'consultationRequestsPerMonth, openRequestsPerMonth, storageMb; advocate: storageMb, ' +
    'activeCasesMax, jobPostsPerMonth, proxyRequestsPerMonth, creditsIncluded). Integer or null ' +
    '(unlimited); a missing key = null. creditsIncluded must be 0 (else 400 on ' +
    'entitlements.creditsIncluded). Unknown key → 400.',
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(plansSchemas.createPlanBody) },
  responses: { 201: json(AdminPlanItem, 'Created'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/plans/reorder',
  tags: ADMIN,
  summary: 'Reorder plans',
  description: 'ids in display order. super only. Audited.',
  security: adminSecured,
  request: body(plansSchemas.reorderPlansBody),
  responses: { 200: listOf(AdminPlanItem, 'Plans'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/plans/{id}',
  tags: ADMIN,
  summary: 'Edit a plan',
  description:
    'super only. Audited. New limits apply at once to everyone on the plan; a new price only to ' +
    'new orders (orders keep a price snapshot). The FREE plan stays at price 0 and active ' +
    '(409 PLAN_FREE_LOCKED). Archived → 409 PLAN_ARCHIVED. audience never changes.',
  security: adminSecured,
  request: { params: plansSchemas.planParams, ...body(plansSchemas.updatePlanBody) },
  responses: { 200: json(AdminPlanItem, 'Plan'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/plans/{id}/archive',
  tags: ADMIN,
  summary: 'Archive a plan',
  description:
    'Hidden and not for sale; current buyers keep it until it ends. FREE → 409 PLAN_FREE_LOCKED. ' +
    'super only. Audited.',
  security: adminSecured,
  request: { params: plansSchemas.planParams },
  responses: { 200: json(AdminPlanItem, 'Plan'), ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/coupons',
  tags: ADMIN,
  summary: 'Coupons (List 1)',
  description:
    'Filters: assignedTo (advocate id), assigned, active, q (part of the code). sort newest (default) ' +
    'or most_used; cursor paging. Items carry usedCount, remainingUses (null = unlimited), ' +
    'totalDiscountGivenPaise, lastUsedAt and assignedTo { id, name, enrolmentNo } or null. super only ' +
    '(moderator / verifier → 403). Audited (coupon.list).',
  security: adminSecured,
  request: { query: plansSchemas.adminCouponsQuery },
  responses: { 200: listOf(CouponItem, 'Coupons'), ...adminErrors(400) },
});
const RedemptionItem = registry.register('AdminCouponRedemption', plansSchemas.redemptionSchema);
const redemptionsNote =
  ' Newest first, cursor paging. Every row is a final use (paid or granted by a 100% coupon); a ' +
  'refunded order shows paymentStatus refunded and still counts (same as usedCount). Phone and ' +
  'email are masked. super only (moderator / verifier → 403). Audited (coupon.redemptions.list).';
registry.registerPath({
  method: 'get',
  path: '/v1/admin/coupons/{id}/redemptions',
  tags: ADMIN,
  summary: 'Who used this coupon (List 2)',
  description: 'Filters: from / to (usedAt).' + redemptionsNote,
  security: adminSecured,
  request: { params: plansSchemas.couponParams, query: plansSchemas.couponRedemptionsQuery },
  responses: { 200: listOf(RedemptionItem, 'Redemptions'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/coupon-redemptions',
  tags: ADMIN,
  summary: 'Redemptions across coupons (List 2), e.g. all coupons given to one advocate',
  description:
    'Filters: assignedTo (advocate id), couponId, from / to. With assignedTo the body also has ' +
    'summary { couponsGiven, totalRedemptions, uniqueUsers, totalDiscountGivenPaise } (same filters, ' +
    'all pages).' +
    redemptionsNote,
  security: adminSecured,
  request: { query: plansSchemas.adminRedemptionsQuery },
  responses: {
    200: json(
      z.object({
        summary: plansSchemas.redemptionSummarySchema.optional(),
        items: z.array(RedemptionItem),
        nextCursor: z.string().nullable(),
      }),
      'Redemptions',
    ),
    ...adminErrors(400, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/coupons',
  tags: ADMIN,
  summary: 'Create a coupon',
  description:
    'super only. Audited. Code unique ignoring case (409 COUPON_CODE_TAKEN). percent 1–100 (with ' +
    'optional maxDiscountPaise) or fixed paise. planIds null = all plans. assignedToUserId: an ' +
    'advocate account (else 422 COUPON_ASSIGNEE_NOT_ADVOCATE).',
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(plansSchemas.createCouponBody) },
  responses: { 201: json(CouponItem, 'Created'), ...adminErrors(400, 409) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/coupons/{id}',
  tags: ADMIN,
  summary: 'Edit a coupon',
  description:
    'Code and kind never change. Deactivate with isActive false. assignedToUserId sets / changes ' +
    '(advocate only, else 422 COUPON_ASSIGNEE_NOT_ADVOCATE) or clears (null) the assignee. super only. ' +
    'Audited.',
  security: adminSecured,
  request: { params: plansSchemas.couponParams, ...body(plansSchemas.updateCouponBody) },
  responses: { 200: json(CouponItem, 'Coupon'), ...adminErrors(400, 404) },
});

const AdminPaymentItem = registry.register('AdminPayment', plansSchemas.adminOrderSchema);
registry.registerPath({
  method: 'post',
  path: '/v1/payments/orders/{id}/verify',
  tags: PLANS_TAGS,
  summary: 'Confirm a Razorpay payment',
  description:
    'After Razorpay Checkout succeeds, send razorpay_order_id, razorpay_payment_id and ' +
    'razorpay_signature exactly as the SDK returns them. The server checks the signature and grants ' +
    'the plan (status granted); show success only after this answer. Safe to repeat. Bad signature ' +
    'or another order id → 422 PAYMENT_SIGNATURE_INVALID. Payments off → 422 PAYMENTS_NOT_ENABLED. ' +
    'Another user’s order → 404. 20 a minute.' +
    plansNote,
  security: secured,
  request: { params: plansSchemas.orderParams, ...body(plansSchemas.verifyBody) },
  responses: { 200: json(PaymentOrder, 'Order'), ...errors(400, 401, 403, 404, 422, 429) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/webhooks/razorpay',
  tags: PLANS_TAGS,
  summary: 'Razorpay webhook (server to server)',
  description:
    'Not for the app. Events payment.captured (grants the plan if verify has not), payment.failed, ' +
    'refund.processed (ends access). X-Razorpay-Signature = HMAC-SHA256 of the raw body with the ' +
    'webhook secret; missing / bad, or payments off → 401 WEBHOOK_SIGNATURE_INVALID. Deduped on ' +
    'x-razorpay-event-id (duplicate → 200 { duplicate: true }). Unknown orders and events → 200.',
  request: {
    headers: z.object({
      'X-Razorpay-Signature': z.string(),
      'X-Razorpay-Event-Id': z.string().optional(),
    }),
    body: { content: { 'application/json': { schema: z.object({}).passthrough() } } },
  },
  responses: {
    200: json(z.object({ ok: z.literal(true), duplicate: z.boolean() }), 'Received'),
    ...errors(400, 401),
  },
});
const paymentsNote =
  ' Razorpay ids masked to the last 6 (****abc123); buyer phone / email masked. super only ' +
  '(moderator / verifier → 403). Audited.';
registry.registerPath({
  method: 'get',
  path: '/v1/admin/payments',
  tags: ADMIN,
  summary: 'Payments (orders), with summary',
  description:
    'Newest first, cursor. Filters: status, from / to (createdAt, UTC ISO), planId, couponId or ' +
    'couponCode, q (buyer name / email part, or phone digits), audience (buyer role), provider ' +
    '(razorpay | coupon-100), userId. Each item: buyer, plan snapshot, coupon, amounts, the plan it ' +
    'granted (subscription) and refund info. summary = the whole filter (all pages): byStatus, ' +
    'successful (paid + granted + refunded), gross / discount / collected / refunded / net paise.' +
    paymentsNote,
  security: adminSecured,
  request: { query: plansSchemas.adminPaymentsQuery },
  responses: {
    200: json(
      z.object({
        summary: plansSchemas.paymentsSummarySchema,
        items: z.array(AdminPaymentItem),
        nextCursor: z.string().nullable(),
      }),
      'Payments',
    ),
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/payments/export.csv',
  tags: ADMIN,
  summary: 'Payments as CSV',
  description:
    'Same filters as the list (cursor / limit ignored), newest first, up to 5000 rows. Amounts in ' +
    'paise, times UTC.' +
    paymentsNote,
  security: adminSecured,
  request: { query: plansSchemas.adminPaymentsQuery },
  responses: {
    200: {
      description: 'CSV file',
      content: { 'text/csv': { schema: z.string() } },
    },
    ...adminErrors(400),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/payments/{id}',
  tags: ADMIN,
  summary: 'One payment with its ledger',
  description:
    'The list item plus every event of the order (ledger rows never change; providerRef masked).' +
    paymentsNote,
  security: adminSecured,
  request: { params: plansSchemas.orderParams },
  responses: { 200: json(AdminPaymentItem, 'Payment'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/users/{id}/subscriptions',
  tags: ADMIN,
  summary: "A user's plan history",
  description:
    'Every plan this user got, newest first: plan, status, active, validFrom / validUntil, and the ' +
    'source order (coupon, paidVia). Unknown user → 404. super only. Audited.',
  security: adminSecured,
  request: { params: plansSchemas.userParams, query: plansSchemas.userSubscriptionsQuery },
  responses: {
    200: json(
      page(registry.register('AdminUserSubscription', plansSchemas.userSubscriptionSchema)),
      'Plan history',
    ),
    ...adminErrors(400, 404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/payments/{id}/refund',
  tags: ADMIN,
  summary: 'Refund a payment (full)',
  description:
    'Full refund through Razorpay; plan access ends at once. A 100% coupon order just ends access. ' +
    'Only granted orders (else 409 ORDER_NOT_REFUNDABLE). Payments off → 422 PAYMENTS_NOT_ENABLED; ' +
    'Razorpay error → 502 PAYMENT_PROVIDER_ERROR (nothing changes). super only. Audited.',
  security: adminSecured,
  request: {
    params: plansSchemas.orderParams,
    ...idempotencyHeader,
    ...body(plansSchemas.refundBody),
  },
  responses: { 200: json(AdminPaymentItem, 'Refunded'), ...adminErrors(400, 404, 409, 422) },
});

// ---------------------------------------------------------------------------
// Module 17: court data (eCourtsIndia, through the one gate; plans/17-court-data.md)
// ---------------------------------------------------------------------------
const COURT_DATA = ['Court data'];
const courtNote =
  ' Verified advocates only (client → 403, unverified → 403 ADVOCATE_NOT_VERIFIED). Court data ' +
  'is shown apart from what the advocate typed, with `source` "eCourts (via eCourtsIndia)". ' +
  'Paid live data can be paused for the day: 503 COURT_DATA_BUDGET_REACHED `details.resetsAt` ' +
  '(saved court data is still served). 503 COURT_DATA_BUSY = try again in a minute; 502 ' +
  'COURT_DATA_PROVIDER_ERROR; 422 COURT_DATA_NOT_ENABLED when court data is off.';
const CourtDataView = registry.register('CourtDataView', courtDataSchemas.courtDataView);
const courtErrors = (...codes: number[]) => ({
  ...errors(400, 401, 403, ...codes),
  502: json(ErrorBody, 'COURT_DATA_PROVIDER_ERROR'),
  503: json(ErrorBody, 'COURT_DATA_BUDGET_REACHED (details.resetsAt) or COURT_DATA_BUSY'),
});
registry.registerPath({
  method: 'post',
  path: '/v1/court-cases/lookup',
  tags: COURT_DATA,
  summary: 'Look up a case by CNR (preview + court match) before linking',
  description:
    'cnr: 4 letters + 12 digits (e.g. DLND020047882015; spaces / dashes removed). Served from the ' +
    'shared copy when it is under 24 h old (no cost); else one live call. court.status = matched ' +
    '(court) or needed (pick one of candidates, then send courtId to link). 422 CNR_NOT_FOUND; ' +
    '402 PLAN_LIMIT_REACHED (linkedCourtCasesMax).' +
    courtNote,
  security: secured,
  request: body(courtDataSchemas.lookupBody),
  responses: {
    200: json(courtDataSchemas.lookupResponse, 'Court data preview'),
    ...courtErrors(402, 422, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/court-cases/link',
  tags: COURT_DATA,
  summary: 'Create a new case from court data and link it',
  description:
    'Creates a Module 6 case (title "Petitioner vs Respondent", case no., court, judge, opponent, ' +
    'filed on, stage, act from the court) and links it; the next court date becomes a hearing ' +
    '(source court) with its diary entry + reminders. 409 COURT_MATCH_NEEDED details.candidates ' +
    '→ send courtId; 409 CASE_CNR_EXISTS; 402 PLAN_LIMIT_REACHED (linkedCourtCasesMax / ' +
    'activeCasesMax). Accepts Idempotency-Key.' +
    courtNote,
  security: secured,
  request: { ...idempotencyHeader, ...body(courtDataSchemas.linkBody) },
  responses: {
    201: json(courtDataSchemas.linkResponse, 'Linked'),
    ...courtErrors(402, 409, 422, 429),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/court-link',
  tags: COURT_DATA,
  summary: 'Link an existing case to court data by CNR',
  description:
    'Only EMPTY case fields are filled from the court; nothing the advocate typed is changed. ' +
    "The case's own court is kept (the matcher runs only when it has none). 409 COURT_LINK_EXISTS " +
    '(already linked, or the case has a different CNR); 409 COURT_MATCH_NEEDED; 404 another ' +
    "advocate's case. Accepts Idempotency-Key." +
    courtNote,
  security: secured,
  request: {
    params: courtDataSchemas.caseIdParams,
    ...idempotencyHeader,
    ...body(courtDataSchemas.attachBody),
  },
  responses: {
    201: json(courtDataSchemas.linkResponse, 'Linked'),
    ...courtErrors(402, 404, 409, 422, 429),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/cases/{id}/court-link',
  tags: COURT_DATA,
  summary: 'Unlink court data (the case, its notes and hearings stay)',
  description: '404 when the case is not linked.' + courtNote,
  security: secured,
  request: { params: courtDataSchemas.caseIdParams },
  responses: { 204: { description: 'Unlinked' }, ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/court-data',
  tags: COURT_DATA,
  summary: '"From court" data of a linked case',
  description:
    'Always from our shared copy (no cost). lastSyncedAt = when we last got it; nextSyncAt = ' +
    'next automatic check (more often near a hearing).' +
    courtNote,
  security: secured,
  request: { params: courtDataSchemas.caseIdParams },
  responses: { 200: json(CourtDataView, 'Court data'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/court-data/refresh',
  tags: COURT_DATA,
  summary: 'Refresh now (at most once per case every few hours, shared)',
  description:
    'refresh = queued (asked the court; the new data arrives within about a minute, refetch ' +
    'court-data), cooldown (refreshed recently by anyone: no cost, see nextRefreshAt), pending ' +
    '(already running) or unavailable. Counts to courtRefreshesPerMonth only when it costs ' +
    'money (402 PLAN_LIMIT_REACHED).' +
    courtNote,
  security: secured,
  request: { params: courtDataSchemas.caseIdParams },
  responses: {
    200: json(courtDataSchemas.refreshResponse, 'Refresh result + current data'),
    ...courtErrors(402, 404, 422),
  },
});

// Admin
const usageSpend = z.object({
  spentPaise: z.number(),
  cacheHitPct: z.number().nullable(),
  byEndpoint: z.array(
    z.object({
      endpoint: z.string(),
      calls: z.number(),
      providerCalls: z.number(),
      cacheHits: z.number(),
      chargedCalls: z.number(),
      paise: z.number(),
    }),
  ),
  byTrigger: z.record(z.object({ calls: z.number(), paise: z.number() })),
});
const settingsNumbers = z.object({
  dailyBudgetPaise: z.number().nullable(),
  jobSharePct: z.number().nullable(),
  refreshCooldownHours: z.number().nullable(),
  snapshotFreshHours: z.number().nullable(),
  syncHearingSoonDays: z.number().nullable(),
  syncWeekDays: z.number().nullable(),
  syncDefaultDays: z.number().nullable(),
  syncDisposedDays: z.number().nullable(),
  disposedSyncMonths: z.number().nullable(),
  orderPdfSource: z.enum(['order-md', 'order']).nullable(),
});
const courtSettingsView = z.object({
  effective: settingsNumbers,
  overrides: settingsNumbers,
  envDefaults: settingsNumbers,
  priceTier: z.enum(['payg', 'subscription']),
  provider: z.enum(['none', 'log', 'ecourtsindia']),
  flags: z.object({ orderAi: z.boolean(), firPdf: z.boolean() }),
  updatedAt: z.string().nullable(),
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-data/usage',
  tags: ADMIN,
  summary: 'Court data usage + budget dashboard (super)',
  description:
    'budget = today (India day): cap, job share, committed (reserved + charged), left, alerts. ' +
    'today / month: spend by endpoint and by trigger (job vs user), cache hit % (paid endpoints). ' +
    'topUsers: most paid taps this month. All money in paise. Compare month.spentPaise with the ' +
    'eCourtsIndia balance (each call has its request_id in our log).',
  security: adminSecured,
  responses: {
    200: json(
      z.object({
        budget: z.object({
          day: z.string(),
          capPaise: z.number(),
          jobSharePct: z.number(),
          jobCapPaise: z.number(),
          committedPaise: z.number(),
          jobCommittedPaise: z.number(),
          chargedPaise: z.number(),
          leftPaise: z.number(),
          calls: z.number(),
          chargedCalls: z.number(),
          refusedCalls: z.number(),
          alerted80At: z.string().nullable(),
          alerted100At: z.string().nullable(),
          resetsAt: z.string(),
        }),
        today: usageSpend,
        month: usageSpend.extend({ from: z.string() }),
        topUsers: z.array(
          z.object({
            userId: z.string().uuid().nullable(),
            name: z.string().nullable(),
            paidTaps: z.number(),
            paise: z.number(),
          }),
        ),
        links: z.object({
          activeLinks: z.number(),
          linkedCnrs: z.number(),
          snapshots: z.number(),
          pendingRefreshes: z.number(),
        }),
      }),
      'Usage',
    ),
    ...adminErrors(),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-data/settings',
  tags: ADMIN,
  summary: 'Court data settings (super): effective values, DB overrides, .env defaults',
  security: adminSecured,
  responses: { 200: json(courtSettingsView, 'Settings'), ...adminErrors() },
});
registry.registerPath({
  method: 'put',
  path: '/v1/admin/court-data/settings',
  tags: ADMIN,
  summary: 'Change court data settings without a deploy (super, audited)',
  description: 'Send only the keys to change; null = back to the .env default.',
  security: adminSecured,
  request: body(courtDataAdmin.settingsBody),
  responses: { 200: json(courtSettingsView, 'Settings'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-establishments',
  tags: ADMIN,
  summary: 'CNR prefix → court mappings (super, moderator), newest first',
  description:
    'source: auto (name match), advocate (picked after COURT_MATCH_NEEDED), admin (set here; ' +
    'never overwritten). Check auto / advocate rows and fix wrong ones with PUT.',
  security: adminSecured,
  request: { query: courtDataAdmin.establishmentsQuery },
  responses: { 200: json(page(courtDataAdmin.establishmentItem), 'Mappings'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/admin/court-establishments/{code}',
  tags: ADMIN,
  summary: 'Set the court for a CNR prefix (super, moderator; audited; wins over auto / advocate)',
  security: adminSecured,
  request: {
    params: courtDataAdmin.establishmentParams,
    ...body(courtDataAdmin.establishmentBody),
  },
  responses: {
    200: json(courtDataAdmin.establishmentItem, 'Saved'),
    ...adminErrors(400, 404),
  },
});

// 17-2 court orders
registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/court-orders',
  tags: COURT_DATA,
  summary: 'Court orders of a linked case (newest first)',
  description:
    'From the shared court record (no cost). pdf.stored = the certified copy is already with us ' +
    '(opening it is free). 404 when the case is not linked or not yours.' +
    courtNote,
  security: secured,
  request: { params: courtDataSchemas.caseIdParams },
  responses: {
    200: json(courtDataSchemas.courtOrderList, 'Orders'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/court/orders/{id}',
  tags: COURT_DATA,
  summary: 'One court order with its full text (free)',
  description:
    'Only advocates with an active link to this CNR (else 404). text = the order text from the ' +
    'court record (markdown), null if the court has not published it.' +
    courtNote,
  security: secured,
  request: { params: courtDataSchemas.orderIdParams },
  responses: {
    200: json(courtDataSchemas.courtOrderDetail, 'Order'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/court/orders/{id}/pdf',
  tags: COURT_DATA,
  summary: 'Certified copy (PDF) of a court order: a 5-minute signed link',
  description:
    'First tap by anyone: fetched once from the court (counts to courtOrderDownloadsPerMonth, ' +
    '402 PLAN_LIMIT_REACHED) and stored; every later tap by any linked advocate is served from ' +
    'our storage at no cost and is not counted. Open `url` (GET, no auth header) before ' +
    'expiresAt. 422 COURT_ORDER_UNAVAILABLE (no copy published); 503 COURT_ORDER_PREPARING ' +
    '(retry after 60 s, not charged).' +
    courtNote,
  security: secured,
  request: { params: courtDataSchemas.orderIdParams },
  responses: {
    200: json(courtDataSchemas.courtOrderPdf, 'Signed link'),
    ...courtErrors(402, 404, 422, 429),
  },
});

// 17-3 my cases today
registry.registerPath({
  method: 'get',
  path: '/v1/court-cases/today',
  tags: COURT_DATA,
  summary: 'My linked cases in the cause list today (court room, item no., judge)',
  description:
    'Filled every morning at 06:30 IST from the court cause lists for linked cases with a ' +
    'hearing today or tomorrow (a push "Your case is listed today" goes out at the same time). ' +
    'No cost per request. date = YYYY-MM-DD, today .. today + 7 (default today, India date). ' +
    'Sorted by court room, then item number.' +
    courtNote,
  security: secured,
  request: { query: listingsQuery },
  responses: { 200: json(courtDataSchemas.listingList, 'Listings'), ...errors(400, 401, 403) },
});

// 17-4 official live-stream links
const liveNote =
  " Only official links: https on *.gov.in / *.nic.in, the court's official YouTube channel " +
  '(the admin confirms it with officialYoutube: true), or *.allahabadhighcourt.in for the ' +
  'Allahabad High Court courts only (any type); anything else → 400 on url.';
registry.registerPath({
  method: 'get',
  path: '/v1/courts/{id}/live-streams',
  tags: COURT_DATA,
  summary: "A court's official live-stream links (any signed-in user)",
  description:
    'Active links in admin order. type: live_stream → "Watch live", vc_link → "Join hearing ' +
    '(VC)", display_board → "Live case status"; filter with ?type=. platform youtube → YouTube ' +
    'app, website → browser. Show label + note. Any signed-in user (public court information, ' +
    'same as GET /v1/live-streams). 404 unknown court.' +
    liveNote,
  security: secured,
  request: { params: liveStreams.courtParams, query: liveStreams.courtStreamsQuery },
  responses: {
    200: json(page(liveStreams.liveStreamItem), 'Links'),
    ...errors(400, 401, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-live-streams',
  tags: ADMIN,
  summary: 'Court live-stream links (super, moderator), newest first',
  security: adminSecured,
  request: { query: liveStreams.adminStreamsQuery },
  responses: { 200: json(page(liveStreams.adminLiveStreamItem), 'Links'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/court-live-streams',
  tags: ADMIN,
  summary: 'Add an official live-stream link to a court (super, moderator; audited)',
  description: 'Accepts Idempotency-Key.' + liveNote,
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(liveStreams.createStreamBody) },
  responses: { 201: json(liveStreams.adminLiveStreamItem, 'Added'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/live-streams',
  tags: ['Courts'],
  summary: 'Live Streams screen: every court with official links, grouped by type',
  description:
    'Any signed-in user. Only active links. Sorted: Supreme Court first, then High Courts A→Z, ' +
    'then other courts A→Z (not paged). links.live_stream = "Watch live", links.vc_link = ' +
    '"Join hearing (VC)", links.display_board = "Live case status" (empty arrays when none). ' +
    'type: only courts with that type (and only those links). state: exact, any case. q: part ' +
    'of the court name (2+ characters). The same links come on every court list as ' +
    'hasLiveStream + liveStreams. Cache-Control: private, max-age=300.',
  security: secured,
  request: { query: liveLinks.liveListQuery },
  responses: { 200: json(page(liveLinks.liveCourtItem), 'Courts with links'), ...errors(400, 401) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/live-streams',
  tags: ADMIN,
  summary: 'Live Streams page: all courts with their links + status + discovery (any admin)',
  description:
    'Same order and grouping as GET /v1/live-streams, plus hidden (isActive=false) and broken ' +
    'links, each with id (for PATCH / DELETE /v1/admin/court-live-streams/{id}), source, status, ' +
    'failCount and lastCheckedAt, and the last automatic search of the court website ' +
    '(discovery; null = never). Without type/status, courts the finder searched show even with ' +
    'no links. status: active | broken | hidden.',
  security: adminSecured,
  request: { query: liveLinks.adminLiveListQuery },
  responses: { 200: json(page(liveLinks.adminLiveCourtItem), 'Courts'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-live-streams/discovery',
  tags: ADMIN,
  summary:
    'Live-stream discovery results per court (Supreme Court + High Courts; super, moderator)',
  description:
    'status found | not_found (add by hand with POST /v1/admin/court-live-streams) | blocked | ' +
    'error | skipped | not_run | missing_court. Each link shows the official page it was found ' +
    'on. Hide a link with PATCH /v1/admin/court-live-streams/{id} isActive=false (kept hidden).',
  security: adminSecured,
  responses: { 200: json(page(streamDiscovery.discoveryItem), 'Courts'), ...adminErrors() },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/court-live-streams/discovery/{courtId}/run',
  tags: ADMIN,
  summary: 'Re-run live-stream discovery for one court now (its official website; ₹0)',
  description: 'Takes up to about a minute (one request every 3 s to the court site). Audited.',
  security: adminSecured,
  request: { params: streamDiscovery.discoveryCourtParams },
  responses: { 200: json(streamDiscovery.discoveryItem, 'Result'), ...adminErrors(404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/court-live-streams/{id}',
  tags: ADMIN,
  summary: 'Change a live-stream link (super, moderator; audited)',
  description: 'Send only what changes. A new url is checked again.' + liveNote,
  security: adminSecured,
  request: { params: liveStreams.streamParams, ...body(liveStreams.updateStreamBody) },
  responses: {
    200: json(liveStreams.adminLiveStreamItem, 'Saved'),
    ...adminErrors(400, 404),
  },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/admin/court-live-streams/{id}',
  tags: ADMIN,
  summary: 'Remove a live-stream link (soft delete; super, moderator; audited)',
  security: adminSecured,
  request: { params: liveStreams.streamParams },
  responses: { 204: { description: 'Removed' }, ...adminErrors(404) },
});

// 17-5 find my cases
registry.registerPath({
  method: 'get',
  path: '/v1/court-cases/search',
  tags: COURT_DATA,
  summary: 'Find my cases in the court records (advocate / party name + filters)',
  description:
    'advocate and / or party (2+ letters) required; stateCode, districtCode, courtCode are exact ' +
    'values from /v1/court-cases/search/filters (a wrong code finds nothing). filingYear, status ' +
    'PENDING | DISPOSED. 20 results a page (cursor, up to 10 pages). The same search by anyone ' +
    'in the last 24 h is served from our copy (cached: true, no cost, not counted); otherwise it ' +
    'counts to courtCaseSearchesPerMonth (402 PLAN_LIMIT_REACHED). "Add" a result with POST ' +
    '/v1/court-cases/link {cnr}.' +
    courtNote,
  security: secured,
  request: { query: courtSearch.searchQuery },
  responses: {
    200: json(courtDataSchemas.searchResponse, 'Results'),
    ...courtErrors(402, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/court-cases/search/filters',
  tags: COURT_DATA,
  summary: 'Court / state / district names → exact search filter values (free)',
  description:
    'q = 2+ letters of a name (e.g. "pune", "delhi high"); field narrows to courtCode, ' +
    'stateCode or districtCode; stateCode narrows districts. Send `value` as that filter on ' +
    '/v1/court-cases/search. No cost.' +
    courtNote,
  security: secured,
  request: { query: courtSearch.filtersQuery },
  responses: { 200: json(courtDataSchemas.filterList, 'Options'), ...courtErrors(422) },
});

// 17-6 judges + court directory
registry.registerPath({
  method: 'get',
  path: '/v1/courts/{id}/judges',
  tags: COURT_DATA,
  summary: "Judges of a court's courtrooms (benches → courtrooms by court no.)",
  description:
    'From the court directory (public court-structure data, refreshed weekly and when older than ' +
    '24 h; no cost). judge = 2+ letters to find a judge. An empty courtroom shows judgeLabel ' +
    '"Judge not listed". No ratings. 404 unknown court.' +
    courtNote,
  security: secured,
  request: { params: courtJudges.courtParams, query: courtJudges.judgesQuery },
  responses: {
    200: json(courtJudges.courtJudgesResponse, 'Judges'),
    ...errors(400, 401, 403, 404),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/court-judges',
  tags: COURT_DATA,
  summary: "Judges on a linked case (court record) + its courtroom's current judge",
  description:
    'caseJudges = the judges in the court record; hearingJudges = who heard each date (newest ' +
    "first); courtroom = the room (court no.) in the case's court with its current judge from the " +
    'court directory (null when unknown). No cost. 404 not linked / not yours.' +
    courtNote,
  security: secured,
  request: { params: courtJudges.courtParams },
  responses: { 200: json(courtJudges.caseJudgesResponse, 'Judges'), ...errors(400, 401, 403, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-directory/complexes',
  tags: ADMIN,
  summary: 'Court directory complexes and their mapping to our courts (super, moderator)',
  description:
    'mapped = true | false; state = provider state code; q = name or complex code. mappingSource ' +
    'auto (matched by code) or admin (set by PUT; never overwritten by the walk).',
  security: adminSecured,
  request: { query: courtJudges.complexesQuery },
  responses: { 200: json(page(courtJudges.complexItem), 'Complexes'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/admin/court-directory/complexes/{id}/court',
  tags: ADMIN,
  summary: 'Link a directory complex to our court (null = none); wins over auto (audited)',
  security: adminSecured,
  request: { params: courtJudges.complexParams, ...body(courtJudges.mappingBody) },
  responses: { 200: json(courtJudges.complexItem, 'Saved'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/court-directory/complexes/{id}/refresh',
  tags: ADMIN,
  summary: "Refresh one complex's courtrooms + judges now (free call; super, moderator)",
  description: '422 COURT_DATA_NOT_ENABLED when court data is off; 502 provider error.',
  security: adminSecured,
  request: { params: courtJudges.complexParams },
  responses: {
    200: json(courtJudges.complexItem, 'Refreshed'),
    ...adminErrors(404, 422),
    502: json(ErrorBody, 'COURT_DATA_PROVIDER_ERROR'),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-directory/complexes/{id}/courtrooms',
  tags: ADMIN,
  summary: "One complex's courtrooms with judge names + judge history (super, moderator)",
  description:
    'Read-only, no cost (from our saved directory). includeInactive=true also lists courtrooms ' +
    'no longer on eCourts. history: newest first, to = null means sitting now.',
  security: adminSecured,
  request: { params: courtJudges.complexParams, query: courtJudges.courtroomsQuery },
  responses: {
    200: json(courtJudges.adminCourtroomsResponse, 'Courtrooms'),
    ...adminErrors(404),
  },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/court-directory/sync',
  tags: ADMIN,
  summary: 'Start a court directory walk now (super); it also runs every Sunday 02:00 IST',
  description:
    'Runs in steps of ≤ 30 free requests a minute. 409 COURT_DIRECTORY_RUNNING; 422 ' +
    'COURT_DATA_NOT_ENABLED.',
  security: adminSecured,
  responses: {
    202: json(courtJudges.directoryStatusResponse, 'Started'),
    ...adminErrors(409, 422),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/court-directory/status',
  tags: ADMIN,
  summary: 'Court directory sync status (super, moderator)',
  security: adminSecured,
  responses: { 200: json(courtJudges.directoryStatusResponse, 'Status'), ...adminErrors() },
});

// 17-7 sections + bare acts
const actsNote =
  ' Source "India Code (via eCourtsIndia)". Stored and shared: an answer anyone got before is ' +
  'free and not counted; otherwise it counts to actSectionLookupsPerMonth (402 ' +
  'PLAN_LIMIT_REACHED). 404 = not in India Code (free).' +
  courtNote;
registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/court-provisions',
  tags: COURT_DATA,
  summary: 'Sections in a linked case: text, offence (cognizable, bailable, punishment), old ↔ new',
  description:
    'citations = what the court record cites (always free); provisions = each with its India ' +
    'Code section (null when the corpus has none). Fetched once per case per court update.' +
    actsNote,
  security: secured,
  request: { params: courtActs.caseIdParams },
  responses: {
    200: json(courtActs.caseProvisionsResponse, 'Provisions'),
    ...courtErrors(402, 404, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/acts/resolve',
  tags: COURT_DATA,
  summary: 'Act name ("IPC", "Code of Criminal Procedure") → act key',
  description: 'match is set only when the name is clear; else pick from candidates.' + actsNote,
  security: secured,
  request: { query: courtActs.resolveQuery },
  responses: { 200: json(courtActs.resolveResponse, 'Resolved'), ...courtErrors(402, 422, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/acts/search',
  tags: COURT_DATA,
  summary: 'Search all sections of India Code (bare acts)',
  description:
    'Ranked hits (act, section, heading; no text: open one with /v1/acts/section).' + actsNote,
  security: secured,
  request: { query: courtActs.actSearchQuery },
  responses: { 200: json(courtActs.actSearchResponse, 'Hits'), ...courtErrors(402, 422, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/acts/section',
  tags: COURT_DATA,
  summary: 'One section of an act (bare act text + offence + old ↔ new equivalents)',
  description:
    'key = act key (1860/45 IPC, 2023/45 BNS); number = 420, 498A; unit = s (default).' + actsNote,
  security: secured,
  request: { query: courtActs.sectionQuery },
  responses: {
    200: json(courtActs.sectionResponse, 'Section'),
    ...courtErrors(402, 404, 422, 429),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/acts/section/equivalents',
  tags: COURT_DATA,
  summary: 'Only the old ↔ new mapping of a section ("now BNS 318" badge)',
  description: 'Empty equivalents = no mapping (free).' + actsNote,
  security: secured,
  request: { query: courtActs.sectionQuery },
  responses: {
    200: json(courtActs.equivalentsResponse, 'Equivalents'),
    ...courtErrors(402, 422, 429),
  },
});

// 17-8 AI order summary (COURT_ORDER_AI)
const aiNote =
  ' Only while AI summaries are switched on (else 422 COURT_DATA_NOT_ENABLED). Always show `label` ' +
  '("AI summary — may contain mistakes, read the order") with the summary.' +
  courtNote;
registry.registerPath({
  method: 'post',
  path: '/v1/court/orders/{id}/ai-summary',
  tags: COURT_DATA,
  summary: 'Ask for the AI summary of a court order',
  description:
    '200 when it is ready (made once, shared by every linked advocate, free after that); else ' +
    '202 status pending: it takes up to a few minutes and a push "AI summary ready" follows. ' +
    'Counts to orderAiSummariesPerMonth only when it is made for you (402 PLAN_LIMIT_REACHED).' +
    aiNote,
  security: secured,
  request: { params: orderAi.orderParams },
  responses: {
    200: json(orderAi.aiSummaryResponse, 'Ready'),
    202: json(orderAi.aiSummaryResponse, 'Queued'),
    ...courtErrors(402, 404, 422),
  },
});
registry.registerPath({
  method: 'get',
  path: '/v1/court/orders/{id}/ai-summary',
  tags: COURT_DATA,
  summary: 'The AI summary of a court order (status none | pending | ready | failed)',
  description: 'No cost.' + aiNote,
  security: secured,
  request: { params: orderAi.orderParams },
  responses: { 200: json(orderAi.aiSummaryResponse, 'Summary'), ...errors(400, 401, 403, 404) },
});
const firNote =
  ' Advocates only (verified), only for a case linked to court data whose court record has FIR ' +
  'details. Off unless COURT_FIR_PDF=on (422 COURT_DATA_NOT_ENABLED). Show the label.';
registry.registerPath({
  method: 'post',
  path: '/v1/cases/{id}/fir/lookup',
  tags: COURT_DATA,
  summary: 'Check whether an FIR copy exists (free)',
  description:
    'Uses the FIR number / police station / year from the court record; send station, ' +
    'stationCode or district to correct them (422 AMBIGUOUS_STATION | UNKNOWN_STATION with ' +
    'details.candidates). No cost.' +
    firNote,
  security: secured,
  request: {
    params: fir.caseParams,
    body: { content: { 'application/json': { schema: fir.firBody } } },
  },
  responses: { 200: json(fir.firView, 'FIR'), ...courtErrors(404, 422, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/cases/{id}/fir/pdf',
  tags: COURT_DATA,
  summary: 'Get the FIR copy (stored once, 5-minute link)',
  description:
    '200 with a signed link. If not stored yet it is bought once (counts to ' +
    'firPdfDownloadsPerMonth, 402 PLAN_LIMIT_REACHED). 202 status fetching: it is being fetched ' +
    'from the police portal; a push "FIR copy ready" follows. 422 FIR_NOT_IN_CASE | ' +
    'FIR_UNAVAILABLE; 503 FIR_DAILY_LIMIT.' +
    firNote,
  security: secured,
  request: { params: fir.caseParams },
  responses: {
    200: json(fir.firPdfResponse, 'Link'),
    202: json(fir.firFetchingResponse, 'Being fetched'),
    ...courtErrors(402, 404, 422, 429),
  },
});

// ---------------------------------------------------------------------------
// Website: contact form + legal pages
const W = websiteSchemas;
registry.registerPath({
  method: 'post',
  path: '/v1/public/contact',
  tags: ['Public'],
  summary: 'Website contact form (no login)',
  description:
    'Saves a contact message. Rate limit 5/IP/hour and 20/IP/day. Browser calls are allowed only from CONTACT_ALLOWED_ORIGINS (403 ORIGIN_NOT_ALLOWED). The `website` field is a honeypot: leave it empty. Never echoes data back.',
  request: body(W.contactBody),
  responses: { 201: json(W.contactOk, 'Received'), ...errors(400, 403, 429) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/public/legal',
  tags: ['Public'],
  summary: 'Published legal pages',
  responses: { 200: json(page(W.publicLegalItem), 'Published pages') },
});
registry.registerPath({
  method: 'get',
  path: '/v1/public/legal/{slug}',
  tags: ['Public'],
  summary: 'One published legal page (cached 5 min)',
  request: { params: W.publicSlugParams },
  responses: { 200: json(W.publicLegalPage, 'Page'), ...errors(404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/contact-submissions',
  tags: ADMIN,
  summary: 'List website contact messages (moderator, super)',
  security: adminSecured,
  request: { query: W.adminContactQuery },
  responses: { 200: json(page(W.contactListItem), 'Messages, newest first'), ...adminErrors(400) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/contact-submissions/{id}',
  tags: ADMIN,
  summary: 'One contact message',
  security: adminSecured,
  request: { params: W.idParams },
  responses: { 200: json(W.contactDetail, 'Message'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'patch',
  path: '/v1/admin/contact-submissions/{id}',
  tags: ADMIN,
  summary: 'Set status and/or internal note (audited)',
  security: adminSecured,
  request: { params: W.idParams, ...body(W.updateContactBody) },
  responses: { 200: json(W.contactDetail, 'Updated'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/legal-pages',
  tags: ADMIN,
  summary: 'List legal pages (moderator, super)',
  security: adminSecured,
  responses: { 200: json(page(W.legalAdminItem), 'Pages') },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/legal-pages',
  tags: ADMIN,
  summary: 'Create a legal page as a draft (audited)',
  security: adminSecured,
  request: { ...idempotencyHeader, ...body(W.createLegalBody) },
  responses: { 201: json(W.legalAdminDetail, 'Created'), ...adminErrors(400, 409) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/legal-pages/{slug}',
  tags: ADMIN,
  summary: 'One legal page with its draft and published versions',
  security: adminSecured,
  request: { params: W.slugParams },
  responses: { 200: json(W.legalAdminDetail, 'Page'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'put',
  path: '/v1/admin/legal-pages/{slug}',
  tags: ADMIN,
  summary: 'Save the draft (live version stays until publish; audited)',
  security: adminSecured,
  request: { params: W.slugParams, ...body(W.saveLegalBody) },
  responses: { 200: json(W.legalAdminDetail, 'Saved'), ...adminErrors(400, 404) },
});
registry.registerPath({
  method: 'delete',
  path: '/v1/admin/legal-pages/{slug}',
  tags: ADMIN,
  summary: 'Delete a never-published draft (audited)',
  security: adminSecured,
  request: { params: W.slugParams },
  responses: { 204: { description: 'Deleted' }, ...adminErrors(400, 404, 409) },
});
registry.registerPath({
  method: 'post',
  path: '/v1/admin/legal-pages/{slug}/publish',
  tags: ADMIN,
  summary: 'Publish the draft as a new version (super only; audited)',
  security: adminSecured,
  request: { params: W.slugParams },
  responses: { 200: json(W.legalAdminDetail, 'Published'), ...adminErrors(400, 404, 409, 422) },
});
registry.registerPath({
  method: 'get',
  path: '/v1/admin/legal-pages/{slug}/versions/{version}',
  tags: ADMIN,
  summary: 'One published version',
  security: adminSecured,
  request: { params: W.versionParams },
  responses: { 200: json(W.legalVersionDetail, 'Version'), ...adminErrors(400, 404) },
});

export function buildOpenApiDocument() {
  return addSuspendedResponses(
    new OpenApiGeneratorV3(registry.definitions).generateDocument({
      openapi: '3.0.3',
      info: {
        title: 'AdvocateSOS API',
        version: '0.1.0',
        description:
          'App: sign in with `/v1/auth/login` (or `/v1/auth/google`), copy `accessToken`, click **Authorize** and paste it under bearerAuth. ' +
          'Admin: `/v1/admin/auth/login`, then paste the admin `accessToken` under adminBearer.\n\n' +
          '**Realtime (not a REST route):** Socket.IO v4 at `wss://api.advsos360.com`, path `/v1/realtime`, ' +
          'transport websocket, handshake `auth: { token: <accessToken> }` (app or admin token). ' +
          'Refused: connect_error `data.code` TOKEN_EXPIRED | UNAUTHENTICATED | ACCOUNT_SUSPENDED. ' +
          'Server events: `notification:new`, `me:changed`, `session:expired`, `session:ended` (app); ' +
          'SOS: `sos:incoming`, `sos:closed` (alerted advocates), `sos:status`, `sos:responder`, ' +
          '`sos:location`, `sos:ended`, `sos:call:ringing|answered|declined|ended`, ' +
          '`sos:call:media { callId, incidentId, state: connected | peer_left }` (video room, from LiveKit); ' +
          'consultations: `consultation:updated { consultationId, status }` (client + advocate; refetch the request); ' +
          'chat: `chat:message` (a Message, to every member, also without joining), `chat:updated` (the same ' +
          'Message after an edit or a delete: replace it by id), `chat:thread { threadId }` ' +
          '(refetch that chat), and after `chat:join`: `chat:read { threadId, userId, upToMessageId }`, ' +
          '`chat:typing { threadId, userId, typing }`; ' +
          'open requests: `open_request:updated { requestId, status }` (the client and the advocates who ' +
          'accepted); `me:changed { fields: ["credits"] }` (the advocate’s credits changed); ' +
          'careers: `jobs:updated { jobId }` (to the poster: approved, rejected, removed, expired, or an ' +
          'application came in / was withdrawn), `application:updated { applicationId, jobId, status }` (to ' +
          'the applicant); ' +
          '`admin:notification:new` (admin). Client: `chat:join { threadId }`, `sos:join { incidentId }` ' +
          '(ack `{ ok }` or `{ ok: false, code: "NOT_FOUND" }`), `sos:location { incidentId, lat, lng, accuracyM, at }` ' +
          '(requester or accepted responder; max 1 per 2 s; ack `{ ok }`), `chat:send { threadId, ...the POST ' +
          'message body }` (ack `{ ok, id, createdAt }`), `chat:read { threadId, upToMessageId }` (ack `{ ok }`), ' +
          '`chat:typing { threadId, typing }` (no ack). Errors: ack `{ ok: false, code }` with the REST codes.',
      },
      servers: [
        { url: 'https://api.advsos360.com', description: 'Production server' },
        { url: 'http://localhost:4000', description: 'Local development' },
      ],
    }),
  );
}
