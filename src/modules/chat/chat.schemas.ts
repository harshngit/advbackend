import { z } from 'zod';
import { normalizePlainText, plainTextField } from '../../lib/plainText.js';
import { CHAT } from './chat.config.js';

/** Module 16 chat (plans/16-chat.md). */
export const THREAD_KINDS = ['direct', 'consultation', 'sos'] as const;
export type ThreadKind = (typeof THREAD_KINDS)[number] | 'group';

export const threadParams = z.object({ id: z.string().uuid() });

export const listThreadsQuery = z
  .object({
    kind: z.enum(THREAD_KINDS).optional(),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type ListThreadsQuery = z.infer<typeof listThreadsQuery>;

export const startThreadBody = z
  .object({
    memberIds: z
      .array(z.string().uuid())
      .length(1, 'Send exactly one person (group chats are not available yet).'),
  })
  .strict();
export type StartThreadBody = z.infer<typeof startThreadBody>;

export const listMessagesQuery = z
  .object({
    before: z.string().uuid().optional(),
    after: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
  .refine((q) => !(q.before && q.after), {
    message: 'Send before or after, not both.',
    path: ['after'],
  });
export type ListMessagesQuery = z.infer<typeof listMessagesQuery>;

/** Cleaned text; like case notes, control characters go and it must not be empty. */
export const messageText = z
  .string()
  .max(CHAT.maxTextChars * 4)
  .transform(normalizePlainText)
  .pipe(
    z.string().refine((v) => v.length > 0 && Array.from(v).length <= CHAT.maxTextChars, {
      message: `Write a message of 1 to ${CHAT.maxTextChars} characters.`,
    }),
  );

const common = {
  /** Made by the app per message; the same id again returns the first message. */
  clientMsgId: z.string().trim().min(1).max(64),
  replyTo: z.string().uuid().nullish(),
};

export const sendMessageBody = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('text'), body: messageText }).strict(),
  z
    .object({
      ...common,
      kind: z.literal('file'),
      /** A finished upload of mine with purpose `chat` (image, PDF or DOCX). */
      fileId: z.string().uuid(),
      /** Caption. */
      body: plainTextField(CHAT.maxCaptionChars, 'Caption').optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal('voice'),
      /** A finished upload of mine with purpose `chat_voice`. */
      fileId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal('location'),
      location: z
        .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
        .strict(),
    })
    .strict(),
]);
export type SendMessageBody = z.infer<typeof sendMessageBody>;

export const messageParams = threadParams.extend({ messageId: z.string().uuid() });
export const editMessageBody = z.object({ body: messageText }).strict();
export const reportBody = z
  .object({
    reason: z.enum(['spam', 'abuse', 'harassment', 'other']),
    note: plainTextField(500, 'Note').optional(),
  })
  .strict();
export type ReportBody = z.infer<typeof reportBody>;

export const readBody = z.object({ upToMessageId: z.string().uuid() }).strict();
export const muteBody = z
  .object({ until: z.string().datetime({ offset: true }).nullable() })
  .strict();

// --- responses ---------------------------------------------------------------------------------
const person = z.object({
  id: z.string().uuid(),
  name: z.string().nullable(),
  photoUrl: z.string().nullable(),
  role: z.enum(['client', 'advocate']),
});

export const messageSchema = z.object({
  id: z.string().uuid(),
  threadId: z.string().uuid(),
  kind: z.enum(['text', 'file', 'voice', 'location', 'system']),
  senderId: z.string().uuid().nullable().describe('null: a system line, or a deleted account.'),
  body: z.string().nullable().describe('Text, or the caption of a file.'),
  file: z
    .object({ id: z.string().uuid(), mime: z.string(), sizeBytes: z.number().int() })
    .nullable()
    .describe('file / voice: open it with GET /v1/files/{id}/url.'),
  location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  durationSec: z.number().int().nullable().describe('voice only.'),
  replyTo: z.string().uuid().nullable(),
  editedAt: z.string().datetime().nullable(),
  deletedAt: z.string().datetime().nullable(),
  deletedReason: z
    .enum(['sender', 'account_deleted', 'moderator'])
    .nullable()
    .describe('account_deleted → show "Deleted user · message removed".'),
  createdAt: z.string().datetime(),
  clientMsgId: z.string().nullable().describe('Own messages only.'),
  readBy: z
    .object({ count: z.number().int(), all: z.boolean() })
    .nullable()
    .describe('Own messages only: how many of the others have read it.'),
});
export type Message = z.infer<typeof messageSchema>;

export const threadSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum([...THREAD_KINDS, 'group']),
  title: z.string(),
  subtitle: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  sosIncidentId: z.string().uuid().nullable(),
  consultationId: z.string().uuid().nullable().describe("The pair's latest consultation."),
  otherMember: person.nullable(),
  lastMessage: z
    .object({
      id: z.string().uuid(),
      kind: messageSchema.shape.kind,
      preview: z.string(),
      senderId: z.string().uuid().nullable(),
      createdAt: z.string().datetime(),
    })
    .nullable(),
  lastMessageAt: z.string().datetime().nullable(),
  unreadCount: z.number().int().describe('0–100 (100 = 100 or more). System lines never count.'),
  mutedUntil: z.string().datetime().nullable(),
  readOnly: z.boolean(),
  blockedByMe: z.boolean(),
  pinned: z.boolean().describe('An SOS that is still active.'),
});
export type Thread = z.infer<typeof threadSchema>;

export const threadDetailSchema = threadSchema.extend({
  members: z.array(
    person.extend({
      lastReadMessageId: z.string().uuid().nullable(),
      left: z.boolean(),
    }),
  ),
});
export type ThreadDetail = z.infer<typeof threadDetailSchema>;
