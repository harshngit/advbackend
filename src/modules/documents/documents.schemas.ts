import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { requiredLine } from '../../lib/plainText.js';

/** documents CHECK values (001_schema.sql). */
export const DOCUMENT_FOLDERS = ['Pleadings', 'Orders', 'Evidence', 'Receipts', 'Other'] as const;
export const DOCUMENT_ACCESS = ['private', 'client', 'evidence'] as const;
export const DOCUMENT_KINDS = ['pdf', 'img', 'docx', 'audio', 'video', 'other'] as const;
export type DocumentFolder = (typeof DOCUMENT_FOLDERS)[number];
export type DocumentAccess = (typeof DOCUMENT_ACCESS)[number];
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

const name = requiredLine(200, 'Name');

/** POST /v1/documents (spec-v1 §8.4). folder defaults to Pleadings, access to private. */
export const createDocumentBody = exactObject({
  fileId: z.string().uuid(),
  caseId: z.string().uuid().nullable().optional(),
  name,
  folder: z.enum(DOCUMENT_FOLDERS).optional(),
  access: z.enum(DOCUMENT_ACCESS).optional(),
});
export type CreateDocumentBody = z.infer<typeof createDocumentBody>;

/** PATCH /v1/documents/:id: rename, move (folder / case), change access. */
export const patchDocumentBody = exactObject(
  {
    name: name.optional(),
    folder: z.enum(DOCUMENT_FOLDERS).optional(),
    access: z.enum(DOCUMENT_ACCESS).optional(),
    caseId: z.string().uuid().nullable().optional(),
  },
  { atLeastOne: true },
);
export type PatchDocumentBody = z.infer<typeof patchDocumentBody>;

export const listDocumentsQuery = z
  .object({
    caseId: z.string().uuid().optional(),
    folder: z.enum(DOCUMENT_FOLDERS).optional(),
    access: z.enum(DOCUMENT_ACCESS).optional(),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuery>;

export const documentParams = z.object({ id: z.string().uuid() }).strict();

// --- Responses --------------------------------------------------------------------------------
export const documentItem = z.object({
  id: z.string().uuid(),
  fileId: z.string().uuid(),
  caseId: z.string().uuid().nullable(),
  name: z.string(),
  kind: z.enum(DOCUMENT_KINDS),
  folder: z.enum(DOCUMENT_FOLDERS),
  access: z.enum(DOCUMENT_ACCESS),
  pages: z.number().int().nullable(),
  sizeBytes: z.number().int(),
  mime: z.string(),
  scanStatus: z.enum(['pending', 'clean', 'infected']),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DocumentItem = z.infer<typeof documentItem>;

export const documentFolderCounts = z.object(
  Object.fromEntries(DOCUMENT_FOLDERS.map((f) => [f, z.number().int()])) as Record<
    DocumentFolder,
    z.ZodNumber
  >,
);
export type DocumentFolderCounts = z.infer<typeof documentFolderCounts>;

export const documentStorage = z.object({
  usedBytes: z.number().int(),
  quotaBytes: z.number().int(),
});
