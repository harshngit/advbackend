import { z } from 'zod';
import { CASE_TYPES } from '../cases/cases.schemas.js';

/**
 * Module 15c: what a CLIENT sees of a case shared with them (plans/15-consultations.md, privacy).
 * These are whitelists: every response is built field by field from these shapes, never from an
 * advocate object minus fields. Never: client phone/name fields, share flags, internal notes,
 * unshared fees, private / evidence documents, the advocate's private fields, other clients' data.
 */
export const clientCaseParams = z.object({ id: z.string().uuid() });

export const listClientCasesQuery = z
  .object({
    status: z.enum(['active', 'disposed', 'all']).default('all'),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type ListClientCasesQuery = z.infer<typeof listClientCasesQuery>;

export const listClientDocumentsQuery = z
  .object({
    caseId: z.string().uuid().optional(),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type ListClientDocumentsQuery = z.infer<typeof listClientDocumentsQuery>;

export const listDocsOfCaseQuery = listClientDocumentsQuery.omit({ caseId: true });

const personRef = z.object({
  id: z.string().uuid(),
  name: z.string(),
  photoUrl: z.string().url().nullable(),
});

export const clientCaseSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  caseNo: z.string().nullable(),
  cnr: z.string().nullable(),
  caseType: z.enum(CASE_TYPES).nullable(),
  stage: z.string().nullable(),
  court: z
    .object({ id: z.string().uuid(), name: z.string(), district: z.string().nullable() })
    .nullable(),
  courtroom: z.string().nullable(),
  judge: z.string().nullable(),
  opponent: z.string().nullable(),
  filedOn: z.string().nullable(),
  nextHearingOn: z.string().nullable(),
  disposed: z.boolean(),
  advocate: personRef,
});
export type ClientCase = z.infer<typeof clientCaseSchema>;

export const clientHearingSchema = z.object({
  id: z.string().uuid(),
  date: z.string(),
  purpose: z.string().nullable(),
  outcome: z.string().nullable(),
  courtroom: z.string().nullable(),
  itemNo: z.number().int().nullable(),
});

export const clientNoteSchema = z.object({
  id: z.string().uuid(),
  body: z.string(),
  author: z.object({ name: z.string() }),
  createdAt: z.string().datetime(),
});

export const clientFeesSchema = z.object({
  items: z.array(
    z.object({
      date: z.string(),
      label: z.string(),
      amountPaise: z.number().int(),
      received: z.boolean(),
    }),
  ),
  totalPaise: z.number().int(),
  receivedPaise: z.number().int(),
});

export const clientCaseDetailSchema = clientCaseSchema.extend({
  hearings: z.array(clientHearingSchema),
  notes: z.array(clientNoteSchema),
  /** null unless the advocate shares fees with the client. */
  fees: clientFeesSchema.nullable(),
  documentCount: z.number().int(),
});
export type ClientCaseDetail = z.infer<typeof clientCaseDetailSchema>;

export const clientDocumentSchema = z.object({
  id: z.string().uuid(),
  caseId: z.string().uuid(),
  name: z.string(),
  kind: z.string(),
  folder: z.string(),
  sizeBytes: z.number().int(),
  pages: z.number().int().nullable(),
  fileId: z.string().uuid(),
  createdAt: z.string().datetime(),
});
export type ClientDocument = z.infer<typeof clientDocumentSchema>;

export const clientHomeSchema = z.object({
  nextHearing: z
    .object({
      caseId: z.string().uuid(),
      caseTitle: z.string(),
      date: z.string(),
      purpose: z.string().nullable(),
      courtroom: z.string().nullable(),
      court: z.object({ name: z.string() }).nullable(),
      reachBy: z.null(),
    })
    .nullable(),
  advocates: z.array(personRef.extend({ chatThreadId: z.string().uuid().nullable() })),
  sharedDocuments: z.object({ count: z.number().int(), latest: z.array(clientDocumentSchema) }),
  openRequests: z.number().int(),
});
export type ClientHome = z.infer<typeof clientHomeSchema>;

/** Keys the client view may ever return (tests compare against these). */
export const CLIENT_KEYS = {
  case: Object.keys(clientCaseSchema.shape).sort(),
  detail: Object.keys(clientCaseDetailSchema.shape).sort(),
  hearing: Object.keys(clientHearingSchema.shape).sort(),
  note: Object.keys(clientNoteSchema.shape).sort(),
  fees: Object.keys(clientFeesSchema.shape).sort(),
  document: Object.keys(clientDocumentSchema.shape).sort(),
};
