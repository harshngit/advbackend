import { z } from 'zod';
import { PRACTICE_AREAS } from '../../config/practice-areas.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';
import { optionalLine, plainTextField, requiredLine, requiredText } from '../../lib/plainText.js';
import { courtItem, isoDate } from '../courts/courts.schemas.js';
import { CAREERS } from './careers.config.js';

/** Module 19 careers (plans/19-careers.md). */
export const JOB_KINDS = ['full_time', 'internship', 'associate'] as const;
export const WORK_MODES = ['on_site', 'remote', 'hybrid'] as const;
export const JOB_STATUSES = ['pending_review', 'live', 'rejected', 'closed'] as const;
export const CLOSED_REASONS = ['poster', 'filled', 'expired', 'removed'] as const;
export const APPLICATION_STATUSES = [
  'submitted',
  'shortlisted',
  'rejected',
  'hired',
  'withdrawn',
] as const;

export const jobParams = z.object({ id: z.string().uuid() });

const atLeast = (min: number, label: string) => (v: string) =>
  Array.from(v).length >= min ? true : `${label} must have at least ${min} characters.`;
const line = (min: number, max: number, label: string) =>
  requiredLine(max, label).superRefine((v, ctx) => {
    const ok = atLeast(min, label)(v);
    if (ok !== true) ctx.addIssue({ code: z.ZodIssueCode.custom, message: ok });
  });

/** Today to +90 days, India time. */
const applyBy = isoDate.superRefine((v, ctx) => {
  const today = todayIst();
  if (v < today || v > addCalendarDays(today, CAREERS.maxApplyByDays)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Choose a date from today to ${CAREERS.maxApplyByDays} days from now.`,
    });
  }
});

const fields = {
  title: line(3, 120, 'Title'),
  orgName: line(2, 120, 'Organisation'),
  kind: z.enum(JOB_KINDS),
  description: requiredText(5000, 'Description').superRefine((v, ctx) => {
    const ok = atLeast(30, 'Description')(v);
    if (ok !== true) ctx.addIssue({ code: z.ZodIssueCode.custom, message: ok });
  }),
  practiceAreas: z
    .array(z.enum(PRACTICE_AREAS))
    .max(6)
    .transform((v) => [...new Set(v)]),
  payText: optionalLine(80, 'Pay'),
  experienceText: optionalLine(80, 'Experience'),
  location: optionalLine(120, 'Location'),
  city: optionalLine(80, 'City'),
  courtId: z.string().uuid().nullable(),
  workMode: z.enum(WORK_MODES),
  applyBy: applyBy.nullable(),
};

export const createJobBody = z
  .object({
    title: fields.title,
    orgName: fields.orgName,
    kind: fields.kind,
    description: fields.description,
    practiceAreas: fields.practiceAreas.default([]),
    payText: fields.payText.optional(),
    experienceText: fields.experienceText.optional(),
    location: fields.location.optional(),
    city: fields.city.optional(),
    courtId: fields.courtId.optional(),
    workMode: fields.workMode.default('on_site'),
    applyBy: fields.applyBy.optional(),
  })
  .strict();
export type CreateJobBody = z.infer<typeof createJobBody>;

export const updateJobBody = z
  .object(fields)
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one field.' });
export type UpdateJobBody = z.infer<typeof updateJobBody>;

export const closeJobBody = z.object({ reason: z.enum(['poster', 'filled']) }).strict();
export const reopenJobBody = z.object({ applyBy: applyBy.nullable().optional() }).strict();

const page = {
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};

/** One or more practice areas, repeated or comma separated. */
const areasQuery = z.preprocess(
  (v) =>
    (Array.isArray(v) ? v : [v])
      .flatMap((x) => (typeof x === 'string' ? x.split(',') : [x]))
      .map((x) => (typeof x === 'string' ? x.trim() : x))
      .filter((x) => x !== ''),
  z.array(z.enum(PRACTICE_AREAS)).min(1).max(PRACTICE_AREAS.length),
);

export const listJobsQuery = z
  .object({
    kind: z.enum(JOB_KINDS).optional(),
    practiceArea: areasQuery.optional(),
    city: z.string().trim().min(2).max(80).optional(),
    courtId: z.string().uuid().optional(),
    workMode: z.enum(WORK_MODES).optional(),
    q: z.string().trim().min(2).max(80).optional(),
    ...page,
  })
  .strict();
export type ListJobsQuery = z.infer<typeof listJobsQuery>;

export const myJobsQuery = z.object({ status: z.enum(JOB_STATUSES).optional(), ...page }).strict();
export type MyJobsQuery = z.infer<typeof myJobsQuery>;

export const reportJobBody = z
  .object({
    reason: z.enum(['spam', 'fake', 'offensive', 'discrimination', 'other']),
    note: plainTextField(500, 'Note').optional(),
  })
  .strict();
export type ReportJobBody = z.infer<typeof reportJobBody>;

// --- admin ----------------------------------------------------------------------------------------
export const adminJobsQuery = z
  .object({
    status: z.enum(JOB_STATUSES).default('pending_review'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminJobsQuery = z.infer<typeof adminJobsQuery>;
export const jobReasonBody = z.object({ reason: z.string().trim().min(10).max(300) }).strict();

// --- responses ------------------------------------------------------------------------------------
/** The poster or an applicant. Never phone, email, address or enrolment number. */
export const careerPerson = z.object({
  id: z.string().uuid(),
  name: z.string().nullable(),
  photoUrl: z.string().nullable(),
  verified: z.boolean(),
  yearsAtBar: z.number().int().nullable(),
});
export type CareerPerson = z.infer<typeof careerPerson>;

export const jobCard = z.object({
  id: z.string().uuid(),
  title: z.string(),
  orgName: z.string(),
  kind: z.enum(JOB_KINDS),
  city: z.string().nullable(),
  location: z.string().nullable(),
  workMode: z.enum(WORK_MODES),
  practiceAreas: z.array(z.enum(PRACTICE_AREAS)),
  payText: z.string().nullable(),
  experienceText: z.string().nullable(),
  applyBy: z
    .string()
    .nullable()
    .describe('Last day to apply (India time). null: 30 days after it goes live.'),
  publishedAt: z.string().datetime().nullable(),
  status: z.enum(JOB_STATUSES),
  closedReason: z.enum(CLOSED_REASONS).nullable(),
  isMine: z.boolean(),
  myApplicationStatus: z.enum(APPLICATION_STATUSES).nullable(),
  poster: careerPerson,
});
export type JobCard = z.infer<typeof jobCard>;

export const jobDetail = jobCard.extend({
  description: z.string(),
  court: courtItem.nullable(),
  createdAt: z.string().datetime(),
  rejectReason: z
    .string()
    .nullable()
    .describe('Poster only: why a moderator rejected or removed it.'),
  applicantCount: z.number().int().nullable().describe('Poster only. Withdrawn ones not counted.'),
});
export type JobDetail = z.infer<typeof jobDetail>;

export const adminJobDetail = jobDetail
  .omit({ isMine: true, myApplicationStatus: true, applicantCount: true })
  .extend({ openReports: z.number().int() });
export type AdminJobDetail = z.infer<typeof adminJobDetail>;
