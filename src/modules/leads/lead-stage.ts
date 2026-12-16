/**
 * The lead pipeline (spec-v2 §5.1, plans/12-leads.md). Pure functions, no I/O.
 *
 * Forward through new → contacted → consultation → quoted → retained, skipping steps allowed;
 * any open stage → closed; closed → contacted (reopen). retained is final.
 */
export const LEAD_STAGES = [
  'new',
  'contacted',
  'consultation',
  'quoted',
  'retained',
  'closed',
] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

/** The forward order of the open pipeline (retained is its end). */
const FORWARD: LeadStage[] = ['new', 'contacted', 'consultation', 'quoted', 'retained'];

export const OPEN_STAGES: LeadStage[] = ['new', 'contacted', 'consultation', 'quoted'];
export const isOpen = (stage: LeadStage) => OPEN_STAGES.includes(stage);

/**
 * Whether `from → to` is a pipeline move. A move to the same stage is not a move (callers that
 * allow a repeat, e.g. rescheduling a consultation, check that themselves).
 */
export function canMove(from: LeadStage, to: LeadStage): boolean {
  if (from === to) return false;
  if (from === 'retained') return false;
  if (from === 'closed') return to === 'contacted';
  if (to === 'closed') return true;
  return FORWARD.indexOf(to) > FORWARD.indexOf(from);
}

/** Every stage `from` may move to (for the 422 details). */
export const allowedFrom = (from: LeadStage): LeadStage[] =>
  LEAD_STAGES.filter((to) => canMove(from, to));

/** Stages that POST /v1/leads/:id/stage may set; the others need their own route (and data). */
export const STAGE_ROUTE_TARGETS = ['contacted', 'closed'] as const;

/** Which route sets the other stages. */
export const ROUTE_FOR_STAGE: Partial<Record<LeadStage, string>> = {
  consultation: 'POST /v1/leads/{id}/consultation',
  quoted: 'POST /v1/leads/{id}/quote',
  retained: 'POST /v1/leads/{id}/convert',
};

export const CLOSED_REASONS = ['not_a_fit', 'lost', 'referred', 'duplicate', 'other'] as const;
export type ClosedReason = (typeof CLOSED_REASONS)[number];

const CLOSED_LABEL: Record<ClosedReason, string> = {
  not_a_fit: 'not a fit',
  lost: 'lost',
  referred: 'referred',
  duplicate: 'duplicate',
  other: 'other',
};

/** "Fri 15 Dec, 5:00 PM" in IST. */
export function istWhen(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('weekday')} ${get('day')} ${get('month')}, ${get('hour')}:${get('minute')} ${get(
    'dayPeriod',
  ).toUpperCase()}`;
}

/** The "next step" line the app shows under a lead (spec-v2 §5.1, §5.4). */
export function nextStep(lead: {
  stage: LeadStage;
  followUpAt: Date | null;
  consultationAt: Date | null;
  closedReason: ClosedReason | null;
}): string {
  switch (lead.stage) {
    case 'new':
      return 'Call back today';
    case 'contacted':
      return lead.followUpAt ? `Follow up ${istWhen(lead.followUpAt)}` : 'Book a consultation';
    case 'consultation':
      return lead.consultationAt
        ? `Consultation ${istWhen(lead.consultationAt)}`
        : 'Book a consultation time';
    case 'quoted':
      return 'Waiting for the client';
    case 'retained':
      return 'Case opened';
    case 'closed':
      return lead.closedReason ? `Closed: ${CLOSED_LABEL[lead.closedReason]}` : 'Closed';
  }
}

/**
 * "Adv. <name>" for a referral's sourceDetail. Advocates often store their name with the title
 * already ("Adv. Rohit Gokhale"), so any leading "Adv." / "Adv" / "Advocate" is dropped first:
 * exactly one prefix, whatever was stored. "Advait" is a name, not a title, and stays.
 */
export function advocateLabel(name: string): string {
  const bare = name.replace(/^\s*(?:(?:adv(?:ocate)?)(?:\.\s*|\s+))+/i, '').trim();
  return `Adv. ${bare || name.trim()}`;
}
