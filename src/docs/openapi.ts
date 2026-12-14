import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  type RouteConfig,
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { ADV_STATUSES } from '../lib/jwt.js';
import * as s from '../modules/auth/auth.schemas.js';
import * as courtsSchemas from '../modules/courts/courts.schemas.js';
import { COUNCIL_CODES, PRACTICE_AREAS } from '../modules/enrolment/enrolment.config.js';
import * as enrolSchemas from '../modules/enrolment/enrolment.schemas.js';
import * as filesSchemas from '../modules/files/files.schemas.js';
import * as meSchemas from '../modules/me/me.schemas.js';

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
    403: 'Account suspended or not allowed',
    404: 'Not found',
    409: 'Conflict',
    422: 'Business rule violated',
    429: 'Rate limited (see Retry-After)',
  };
  return Object.fromEntries(codes.map((c) => [c, json(ErrorBody, text[c] ?? 'Error')]));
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
      unreadChat: z
        .number()
        .int()
        .openapi({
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
  summary: 'Edit fullName, languages, city, avatarFileId (email, phone, role etc. are locked)',
  description:
    'Send at least one field. Any other field returns 400 VALIDATION_FAILED naming it. ' +
    "`avatarFileId`: a completed upload with purpose `avatar` owned by you (someone else's or " +
    'unknown id → 404, not completed → 409 UPLOAD_NOT_COMPLETE); `null` removes the photo. ' +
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
    'note_voice audio 15 MB with durationSec 1-600. report and act are system-only (403). ' +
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
    fieldsToFix: z.array(z.string()),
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
  ...errors(400, 401, 403, 404, 429),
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
registry.registerPath({
  method: 'get',
  path: '/v1/courts',
  tags: ['Courts'],
  summary: 'Search active courts (for the primary-court picker)',
  description:
    'Any signed-in user. q matches name, district or state. Sorted by name (A→Z); page with nextCursor.',
  security: secured,
  request: { query: courtsSchemas.listCourtsQuery },
  responses: {
    200: json(z.object({ items: z.array(Court), nextCursor: z.string().nullable() }), 'Courts'),
    ...errors(400, 401, 429),
  },
});

export function buildOpenApiDocument() {
  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'AdvocateSOS API',
      version: '0.1.0',
      description:
        'Sign in with `/v1/auth/login` (or `/v1/auth/google`), copy `accessToken`, then click **Authorize** and paste it.',
    },
    servers: [
      { url: 'https://api.advsos360.com', description: 'Production server' },
      { url: 'http://localhost:4000', description: 'Local development' },
    ],
  });
}
