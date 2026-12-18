import { z } from 'zod';

/** Admin side of user reports (plans/16-chat.md). */
export const REPORT_TARGETS = [
  'message',
  'job',
  'open_request',
  'proxy_request',
  'post',
  'comment',
] as const;

export const reportParams = z.object({ id: z.string().uuid() });

export const listReportsQuery = z
  .object({
    targetType: z.enum(REPORT_TARGETS).optional(),
    status: z.enum(['open', 'actioned', 'dismissed']).default('open'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type ListReportsQuery = z.infer<typeof listReportsQuery>;

export const resolveReportBody = z
  .object({
    action: z.enum(['dismiss', 'remove']),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type ResolveReportBody = z.infer<typeof resolveReportBody>;

const named = z.object({ id: z.string().uuid(), name: z.string().nullable() });

export const reportSchema = z.object({
  id: z.string().uuid(),
  targetType: z.enum(REPORT_TARGETS),
  targetId: z.string().uuid(),
  reason: z.string(),
  note: z.string().nullable(),
  status: z.enum(['open', 'actioned', 'dismissed']),
  resolution: z.string().nullable(),
  reporter: named,
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable(),
});

export const reportDetailSchema = reportSchema.extend({
  message: z
    .object({
      id: z.string().uuid(),
      chatKind: z.enum(['direct', 'consultation', 'sos', 'group']),
      kind: z.enum(['text', 'file', 'voice', 'location']),
      sender: named.extend({ role: z.enum(['client', 'advocate']) }).nullable(),
      body: z
        .string()
        .nullable()
        .describe('As it was when reported. null once the report is resolved.'),
      location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
      file: z
        .object({
          url: z.string(),
          expiresAt: z.string().datetime(),
          mime: z.string(),
          sizeBytes: z.number().int(),
        })
        .nullable()
        .describe('Short-lived link. null once the report is resolved.'),
      sentAt: z.string().datetime(),
      editedAt: z.string().datetime().nullable(),
      deletedAt: z.string().datetime().nullable(),
    })
    .nullable()
    .describe('targetType message: only the reported message, never the chat around it.'),
  job: z
    .object({
      id: z.string().uuid(),
      title: z.string(),
      orgName: z.string(),
      description: z.string(),
      status: z.enum(['pending_review', 'live', 'rejected', 'closed']),
      poster: named,
    })
    .nullable()
    .describe('targetType job: the listing as it is now (never applicants or CVs).'),
  openRequest: z
    .object({
      id: z.string().uuid(),
      matterType: z.string(),
      description: z.string(),
      areaText: z.string(),
      status: z.enum(['open', 'full', 'closed', 'expired', 'removed']),
      acceptCount: z.number().int(),
      client: named,
    })
    .nullable()
    .describe(
      'targetType open_request: the request as it is now. remove = taken down as fake; every ' +
        'advocate who accepted gets their credits back.',
    ),
  proxyRequest: z
    .object({
      id: z.string().uuid(),
      status: z.enum(['open', 'accepted', 'completed', 'cancelled', 'expired', 'no_show']),
      kind: z.enum(['pass_over', 'appearance', 'mention']),
      neededAt: z.string().datetime(),
      court: z.object({ id: z.string().uuid(), name: z.string() }),
      stage: z.string().nullable(),
      matter: z.string(),
      feePaise: z.number().int().nullable(),
      requester: named,
    })
    .nullable()
    .describe(
      'targetType proxy_request: what a matching advocate sees before accepting (never the case ' +
        'details or instructions). remove = cancelled; both sides told.',
    ),
  post: z
    .object({
      id: z.string().uuid(),
      body: z.string().nullable(),
      tags: z.array(z.string()),
      media: z.array(
        z.object({
          fileId: z.string().uuid(),
          url: z.string().nullable(),
          expiresAt: z.string().datetime().nullable(),
        }),
      ),
      status: z.enum(['published', 'hidden', 'removed']),
      deleted: z.boolean().describe('Deleted by its author.'),
      author: named,
      createdAt: z.string().datetime(),
    })
    .nullable()
    .describe(
      'targetType post: only the post (never the feed around it). hidden = 3 different users ' +
        'reported it. remove = taken down (author told); dismiss = published again.',
    ),
  comment: z
    .object({
      id: z.string().uuid(),
      postId: z.string().uuid(),
      body: z.string(),
      status: z.enum(['published', 'hidden', 'removed']),
      deleted: z.boolean(),
      author: named,
      createdAt: z.string().datetime(),
    })
    .nullable()
    .describe('targetType comment: only the comment. Same remove / dismiss as a post.'),
});
export type ReportDetail = z.infer<typeof reportDetailSchema>;
