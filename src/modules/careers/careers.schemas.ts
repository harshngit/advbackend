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

export const applyBody = z
  .object({
    /** A finished upload of mine with purpose `resume`; default: my saved résumé. */
    resumeFileId: z.string().uuid().optional(),
    note: plainTextField(1000, 'Note').optional(),
  })
  .strict();
export type ApplyBody = z.infer<typeof applyBody>;

export const myApplicationsQuery = z
  .object({ status: z.enum(APPLICATION_STATUSES).optional(), ...page })
  .strict();
export type MyApplicationsQuery = z.infer<typeof myApplicationsQuery>;

const POSTER_STATUSES = ['submitted', 'shortlisted', 'rejected', 'hired'] as const;
export const applicantsQuery = z
  .object({ status: z.enum(POSTER_STATUSES).optional(), ...page })
  .strict();
export type ApplicantsQuery = z.infer<typeof applicantsQuery>;
export const applicationStatusBody = z
  .object({ status: z.enum(['shortlisted', 'rejected', 'hired']) })
  .strict();

export const VISIBILITIES = ['only_me', 'verified', 'everyone'] as const;
export const putResumeBody = z
  .object({
    fileId: z.string().uuid(),
    visibility: z.enum(VISIBILITIES).default('only_me'),
  })
  .strict();
export type PutResumeBody = z.infer<typeof putResumeBody>;
export const resumeSlugParams = z.object({ slug: z.string().min(20).max(100) });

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

const cv = z.object({ id: z.string().uuid(), mime: z.string(), sizeBytes: z.number().int() });
export const myApplication = z.object({
  id: z.string().uuid(),
  status: z.enum(APPLICATION_STATUSES),
  note: z.string().nullable(),
  resume: cv.nullable().describe('null once erased (withdrawn, or 180 days after closing).'),
  appliedAt: z.string().datetime(),
  statusAt: z.string().datetime(),
  job: jobCard,
});
export type MyApplication = z.infer<typeof myApplication>;

export const applicant = z.object({
  id: z.string().uuid().describe('The application id.'),
  jobId: z.string().uuid(),
  status: z.enum(POSTER_STATUSES),
  note: z.string().nullable(),
  resume: cv.nullable().describe('Open it with GET /v1/files/{id}/url. null once erased.'),
  appliedAt: z.string().datetime(),
  statusAt: z.string().datetime(),
  applicant: careerPerson.extend({
    practiceAreas: z.array(z.enum(PRACTICE_AREAS)),
    primaryCourt: courtItem.nullable(),
  }),
});
export type Applicant = z.infer<typeof applicant>;

export const myResume = z.object({
  file: cv,
  visibility: z.enum(VISIBILITIES),
  shareUrl: z.string().url().nullable().describe('Only while visibility is everyone.'),
  updatedAt: z.string().datetime(),
});
export type MyResume = z.infer<typeof myResume>;

export const resumeFile = z.object({
  url: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int(),
  expiresAt: z.string().datetime(),
});
/** Never phone, email, address or enrolment number. */
export const publicResume = z.object({
  name: z.string().nullable(),
  verified: z.boolean(),
  yearsAtBar: z.number().int().nullable(),
  practiceAreas: z.array(z.enum(PRACTICE_AREAS)),
  file: resumeFile,
});
export type PublicResume = z.infer<typeof publicResume>;

export const adminJobDetail = jobDetail
  .omit({ isMine: true, myApplicationStatus: true, applicantCount: true })
  .extend({ openReports: z.number().int() });
export type AdminJobDetail = z.infer<typeof adminJobDetail>;
