/**
 * Notification events catalog (plans/09-notifications.md §7; spec-v1 §11, spec-v2 §5.5 / §6.2).
 * Modules emit these through `notify()`. Add an event here before emitting it.
 *
 * PUSH ONLY for now: `sms` and `email` are listed where the event will use them, but they are in
 * DISABLED_CHANNELS: no delivery attempt and no delivery row until a provider is built.
 *
 * Text rules (decided 16 Dec):
 *  - push title/body are GENERIC by default ("You have a hearing tomorrow"); the case title is added
 *    only when the user turns on `showDetailsOnLockScreen`;
 *  - the in-app list (inside the signed-in app) shows the case title;
 *  - never case note text, SOS location/details, rejection reasons, fees or document names;
 *  - push `data` = ids + deep link only.
 */
export type Channel = 'push' | 'sms' | 'email';
export type Priority = 'critical' | 'high' | 'normal' | 'low';
export type PrefGroup = 'reminders' | 'account' | 'sos' | 'work' | 'social' | 'billing';
type Role = 'client' | 'advocate';

/** Channels with no provider yet: skipped entirely (no delivery rows). */
export const DISABLED_CHANNELS: readonly Channel[] = ['sms', 'email'];

/** Ids for the deep link and push data. */
export type NotifyData = Record<string, string | number | boolean | null | undefined>;
/** Display text used to build titles; never stored in `data` or sent as push data. */
export type NotifyContext = Record<string, string | number | null | undefined>;

export interface Rendered {
  title: string;
  body: string | null;
}

export interface EventSpec {
  /** Who receives it, in words (the payload names the ids). */
  recipients: string;
  channels: readonly Channel[];
  priority: Priority;
  /**
   * Show it in the bell list. false: no bell row; with a push channel the push is still sent (its row
   * has `in_list = false`, e.g. chat messages), without one nothing happens in the app.
   */
  inApp: boolean;
  /** Shown on the prefs screen. */
  label: string;
  group: PrefGroup;
  /** Roles that can receive it (prefs list). Empty = nobody in the app (ops / phone-only). */
  roles: readonly Role[];
  /** false = the user can't turn it off (SOS, account and verification messages). */
  prefsEditable: boolean;
  /** Push before the user chose: on unless this says false (legal updates: off until turned on). */
  defaultPush?: boolean;
  /** Emitted today (the rest are defined for later modules). */
  live: boolean;
  deepLink: (data: NotifyData) => string | null;
  /** In-app row text (may name the case). */
  inAppText: (data: NotifyData, ctx: NotifyContext) => Rendered;
  /** Push text: generic unless `details` (user opted in to details on the lock screen). */
  pushText: (data: NotifyData, ctx: NotifyContext, details: boolean) => Rendered;
}

const link = (path: string) => `advo360://${path}`;
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const join = (...parts: unknown[]) => parts.map(str).filter(Boolean).join(' · ') || null;
const same = (r: Rendered) => () => r;

function plural(n: unknown, word: string) {
  return Number(n) === 1 ? `1 ${word}` : `${str(n)} ${word}s`;
}

function sosUpdateText(d: NotifyData): Rendered {
  if (d.kind === 'on_the_way') return { title: 'Advocate on the way', body: 'Help is on the way.' };
  if (d.kind === 'reached')
    return { title: 'Advocate has reached', body: 'Your advocate is here.' };
  return { title: 'An advocate accepted', body: 'Help is on the way.' };
}

function sosEndedText(d: NotifyData): Rendered {
  if (d.resolution === 'marked_safe') return { title: 'SOS ended', body: 'Marked safe.' };
  return { title: 'SOS ended', body: 'This SOS is closed.' };
}

const hearingTitle = (data: NotifyData) =>
  data.slot === 'morning_of' ? 'Hearing today' : 'Hearing tomorrow';

export const NOTIFICATION_EVENTS = {
  // --- Reminders (Module 7 / 8), sent by the reminder runner ----------------------------------
  'hearing.reminder': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Hearing reminders',
    group: 'reminders',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.caseId ? link(`cases/${str(d.caseId)}`) : null),
    inAppText: (d, c) => ({ title: hearingTitle(d), body: join(c.caseTitle, c.courtName) }),
    pushText: (d, c, details) => ({
      title: hearingTitle(d),
      body: details
        ? join(c.caseTitle, c.courtName)
        : d.slot === 'morning_of'
          ? 'You have a hearing today.'
          : 'You have a hearing tomorrow.',
    }),
  },
  'diary.reminder': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Diary reminders',
    group: 'reminders',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) =>
      d.eventId ? link(`diary/${str(d.date)}?event=${str(d.eventId)}`) : link('diary'),
    inAppText: (d, c) => ({
      title: d.kind === 'appointment' ? `Appointment at ${str(c.time)}` : 'Reminder',
      body: join(c.eventTitle, c.caseTitle),
    }),
    pushText: (d, c, details) => ({
      title: d.kind === 'appointment' ? `Appointment at ${str(c.time)}` : 'Diary reminder',
      body: details
        ? join(c.caseTitle ?? c.eventTitle)
        : d.kind === 'appointment'
          ? 'You have an appointment coming up.'
          : 'You have a reminder in your diary.',
    }),
  },
  'limitation.reminder': {
    recipients: 'advocate',
    channels: ['push', 'email'],
    priority: 'normal',
    inApp: true,
    label: 'Limitation deadlines',
    group: 'reminders',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.calcId ? link(`limitation/${str(d.calcId)}`) : null),
    inAppText: (d, c) => ({
      title: `Limitation deadline in ${plural(d.daysBefore, 'day')}`,
      body: join(c.caseTitle ?? c.calcTitle, `Last date ${str(d.lastDate)}`),
    }),
    pushText: (d, c, details) => ({
      title: `Limitation deadline in ${plural(d.daysBefore, 'day')}`,
      body: details
        ? join(c.caseTitle ?? c.calcTitle, `Last date ${str(d.lastDate)}`)
        : 'A limitation deadline is coming up. Open Advo360 to check.',
    }),
  },

  // --- Verification / account (Module 4, admin) ------------------------------------------------
  'verification.submitted': {
    recipients: 'admins (admin_notifications via admin-notify.ts), nothing in the app',
    channels: [],
    priority: 'normal',
    inApp: false,
    label: 'Verification submitted',
    group: 'account',
    roles: [],
    prefsEditable: false,
    live: true,
    deepLink: () => null,
    inAppText: same({ title: 'Verification submitted', body: null }),
    pushText: same({ title: 'Verification submitted', body: null }),
  },
  'verification.in_review': {
    recipients: 'advocate',
    channels: [],
    priority: 'normal',
    inApp: true,
    label: 'Verification in review',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('profile/verification'),
    inAppText: same({
      title: 'Your verification is in review',
      body: 'We are checking your enrolment details.',
    }),
    pushText: same({ title: 'Your verification is in review', body: null }),
  },
  'verification.approved': {
    recipients: 'advocate',
    channels: ['push', 'email'],
    priority: 'high',
    inApp: true,
    label: 'Verification approved',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('digital-id'),
    inAppText: same({
      title: 'Your verification was approved',
      body: 'Welcome to the Bar. Your Digital ID is ready.',
    }),
    pushText: same({
      title: 'Your verification was approved',
      body: 'Your Digital ID is ready.',
    }),
  },
  'verification.rejected': {
    recipients: 'advocate',
    channels: ['push', 'email'],
    priority: 'high',
    inApp: true,
    label: 'Verification needs changes',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('profile/verification'),
    // Never the reason: the app loads it over REST.
    inAppText: same({
      title: 'Your verification needs changes',
      body: 'Open your verification to see what to fix.',
    }),
    pushText: same({
      title: 'Your verification needs changes',
      body: 'Open Advo360 to see what to fix.',
    }),
  },
  'advocate.suspended': {
    recipients: 'advocate',
    channels: ['push', 'email'],
    priority: 'high',
    inApp: true,
    label: 'Account suspended',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => null,
    inAppText: same({ title: 'Your Advo360 account was suspended', body: null }),
    pushText: same({ title: 'Your Advo360 account was suspended', body: null }),
  },
  'advocate.reinstated': {
    recipients: 'advocate',
    channels: ['push', 'email'],
    priority: 'high',
    inApp: true,
    label: 'Account reinstated',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('home'),
    inAppText: same({ title: 'Your account is active again', body: null }),
    pushText: same({ title: 'Your account is active again', body: null }),
  },
  'account.deleted': {
    recipients: 'user (email; the account is signed out)',
    channels: ['email'],
    priority: 'normal',
    inApp: false,
    label: 'Account deleted',
    group: 'account',
    roles: [],
    prefsEditable: false,
    live: true,
    deepLink: () => null,
    inAppText: same({ title: 'Your account will be deleted', body: null }),
    pushText: same({ title: 'Your account will be deleted', body: null }),
  },
  'account.restored': {
    recipients: 'user',
    channels: ['email'],
    priority: 'normal',
    inApp: true,
    label: 'Account restored',
    group: 'account',
    roles: [],
    prefsEditable: false,
    live: true,
    deepLink: () => link('home'),
    inAppText: same({ title: 'Your account was restored', body: null }),
    pushText: same({ title: 'Your account was restored', body: null }),
  },
  'system.test': {
    recipients: 'one user (super admin test route)',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Test notification',
    group: 'account',
    roles: [],
    prefsEditable: false,
    live: true,
    deepLink: () => link('notifications'),
    inAppText: same({ title: 'Test notification', body: 'Push notifications are working.' }),
    pushText: same({ title: 'Test notification', body: 'Push notifications are working.' }),
  },

  // --- Cases (Module 6) ------------------------------------------------------------------------
  // SMS to the client's phone; no SMS provider yet → nothing is sent (logged only).
  'case.client_invited': {
    recipients: "the case's client phone",
    channels: ['sms'],
    priority: 'normal',
    inApp: false,
    label: 'Client invited',
    group: 'work',
    roles: [],
    prefsEditable: false,
    live: true,
    deepLink: () => null,
    inAppText: same({ title: 'You were invited to Advo360', body: null }),
    pushText: same({ title: 'You were invited to Advo360', body: null }),
  },

  // --- Module 12: Leads (advocate only; generic text, never the person's name or matter) --------
  'lead.new': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'New enquiries',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.leadId ? link(`leads/${str(d.leadId)}`) : link('leads')),
    inAppText: same({ title: 'New enquiry', body: null }),
    pushText: same({ title: 'New enquiry', body: 'Open Advo360 to see it.' }),
  },
  'lead.follow_up': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Lead follow-ups',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.leadId ? link(`leads/${str(d.leadId)}`) : link('leads')),
    inAppText: same({ title: 'Follow up today', body: null }),
    pushText: same({ title: 'Follow up today', body: 'You have a lead to follow up.' }),
  },

  // --- Module 13: My notes (advocate only; generic text, never the note's title or body) --------
  'note.reminder': {
    recipients: 'note owner',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Note reminders',
    group: 'reminders',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.noteId ? link(`notes/${str(d.noteId)}`) : null),
    // Never the note text.
    inAppText: same({ title: 'Note reminder', body: null }),
    pushText: same({ title: 'Note reminder', body: 'Open Advo360 to see your note.' }),
  },

  // --- Later modules (defined now, emitted when built) -----------------------------------------
  'sos.incoming': {
    recipients: 'advocates in the band',
    channels: ['push'],
    priority: 'critical',
    inApp: true,
    label: 'SOS nearby',
    group: 'sos',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: (d) => (d.incidentId ? link(`sos/${str(d.incidentId)}/incoming`) : null),
    // No name, no place: the app loads the brief after the responder opens it.
    inAppText: (d) => ({
      title: 'SOS nearby',
      body: join(
        `Category ${str(d.category)}`,
        d.distanceKm ? `${str(d.distanceKm)} km away` : null,
      ),
    }),
    // A colleague's SOS says so in the title; still no name, no place (plans/11a-advocate-sos.md).
    pushText: (d) => ({
      title: d.requesterType === 'advocate' ? 'SOS nearby · Advocate' : 'SOS nearby',
      body: join(
        `Category ${str(d.category)}`,
        d.distanceKm ? `${str(d.distanceKm)} km away` : null,
      ),
    }),
  },
  'sos.contact_alert': {
    recipients: 'trusted contacts (confirmed app link)',
    channels: ['push', 'sms'],
    priority: 'critical',
    inApp: true,
    label: 'SOS from a contact',
    group: 'sos',
    roles: ['advocate', 'client'],
    prefsEditable: false,
    live: true,
    deepLink: (d) => (d.incidentId ? link(`sos/${str(d.incidentId)}`) : null),
    inAppText: same({ title: 'Someone you know needs help', body: 'Open to see live location.' }),
    pushText: same({ title: 'Someone you know needs help', body: 'Open Advo360 now.' }),
  },
  'sos.contact_invite': {
    recipients: 'the app account matched to a trusted contact',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Trusted contact requests',
    group: 'sos',
    roles: ['advocate', 'client'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('sos/contact-invites'),
    inAppText: (_d, c) => ({
      title: 'Trusted contact request',
      body: c.requesterName ? `${str(c.requesterName)} added you as a trusted contact.` : null,
    }),
    pushText: same({
      title: 'Trusted contact request',
      body: 'Someone added you as a trusted contact for SOS.',
    }),
  },
  'sos.bar_alert': {
    recipients: 'bar association secretary / SOS number',
    channels: ['push', 'sms'],
    priority: 'critical',
    inApp: true,
    label: 'SOS raised by a member',
    group: 'sos',
    roles: ['advocate'],
    prefsEditable: false,
    live: false,
    deepLink: (d) => (d.incidentId ? link(`sos/${str(d.incidentId)}`) : null),
    inAppText: same({ title: 'SOS raised by a member', body: null }),
    pushText: same({ title: 'SOS raised by a member', body: 'Open Advo360 now.' }),
  },
  'sos.update': {
    recipients: 'requester',
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'SOS updates',
    group: 'sos',
    roles: ['advocate', 'client'],
    prefsEditable: false,
    live: true,
    deepLink: (d) => (d.incidentId ? link(`sos/${str(d.incidentId)}`) : null),
    inAppText: (d) => sosUpdateText(d),
    pushText: (d) => sosUpdateText(d),
  },
  'sos.message': {
    recipients: 'advocates who accepted the SOS',
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'SOS message',
    group: 'sos',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: (d) => (d.incidentId ? link(`sos/${str(d.incidentId)}`) : null),
    // Never the message itself: the app loads it from GET /v1/sos/:id/message.
    inAppText: () => ({ title: 'New SOS message', body: null }),
    pushText: () => ({ title: 'New SOS message', body: null }),
  },
  'sos.call': {
    recipients: 'the other party of an SOS call (when not connected)',
    channels: ['push'],
    priority: 'critical',
    inApp: true,
    label: 'SOS calls',
    group: 'sos',
    roles: ['advocate', 'client'],
    prefsEditable: false,
    live: true,
    deepLink: (d) =>
      d.incidentId ? link(`sos/${str(d.incidentId)}/calls/${str(d.callId)}`) : null,
    inAppText: same({ title: 'Incoming SOS call', body: 'Open Advo360 to answer.' }),
    pushText: same({ title: 'Incoming SOS call', body: 'Open Advo360 to answer.' }),
  },
  'sos.ended': {
    recipients: 'responders and contacts',
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'SOS ended',
    group: 'sos',
    roles: ['advocate', 'client'],
    prefsEditable: false,
    live: true,
    deepLink: (d) => (d.incidentId ? link(`sos/${str(d.incidentId)}`) : null),
    inAppText: (d) => sosEndedText(d),
    pushText: (d) => sosEndedText(d),
  },
  'consultation.new': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation requests',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'New consultation request', body: null }),
    pushText: same({ title: 'New consultation request', body: 'Open Advo360 to reply.' }),
  },
  'consultation.accepted': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation accepted',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Your consultation was accepted', body: null }),
    pushText: same({ title: 'Your consultation was accepted', body: null }),
  },
  'consultation.declined': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation declined',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Your consultation was declined', body: null }),
    pushText: same({ title: 'Your consultation was declined', body: null }),
  },
  'consultation.proposed': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation time proposed',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'A time was proposed for your consultation', body: null }),
    pushText: same({
      title: 'A time was proposed for your consultation',
      body: 'Open Advo360 to confirm.',
    }),
  },
  'consultation.confirmed': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation confirmed',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Consultation confirmed', body: null }),
    pushText: same({ title: 'Consultation confirmed', body: 'Open Advo360 to see it.' }),
  },
  'consultation.expired': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation request expired',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Consultation request expired', body: null }),
    pushText: same({
      title: 'Consultation request expired',
      body: 'You can ask another advocate.',
    }),
  },
  'consultation.reschedule_proposed': {
    recipients: 'the other party',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'New consultation time proposed',
    group: 'work',
    roles: ['client', 'advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'A new consultation time was proposed', body: null }),
    pushText: same({
      title: 'A new consultation time was proposed',
      body: 'Open Advo360 to reply.',
    }),
  },
  'consultation.rescheduled': {
    recipients: 'the party who proposed',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation time changed',
    group: 'work',
    roles: ['client', 'advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Consultation time changed', body: null }),
    pushText: same({ title: 'Consultation time changed', body: 'Open Advo360 to see it.' }),
  },
  'consultation.reschedule_rejected': {
    recipients: 'the party who proposed',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'New time not accepted',
    group: 'work',
    roles: ['client', 'advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'The new time was not accepted', body: null }),
    pushText: same({
      title: 'The new time was not accepted',
      body: 'Your consultation keeps its time.',
    }),
  },
  'consultation.cancelled': {
    recipients: 'the other party',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation cancelled',
    group: 'work',
    roles: ['client', 'advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Consultation cancelled', body: null }),
    pushText: same({ title: 'Consultation cancelled', body: 'Open Advo360 to see it.' }),
  },
  'consultation.completed': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation completed',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Consultation completed', body: null }),
    pushText: same({ title: 'Consultation completed', body: null }),
  },
  'consultation.no_show': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Consultation missed',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: same({ title: 'Consultation marked as missed', body: null }),
    pushText: same({ title: 'Consultation marked as missed', body: 'Open Advo360 to see it.' }),
  },
  'consultation.reminder': {
    recipients: 'client',
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'Consultation reminders',
    group: 'reminders',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.consultationId ? link(`consultations/${str(d.consultationId)}`) : null),
    inAppText: (d, ctx) => ({
      title: d.slot === 'evening_before' ? 'Consultation tomorrow' : 'Consultation soon',
      body: ctx.time ? `At ${str(ctx.time)}` : null,
    }),
    pushText: (d) => ({
      title: d.slot === 'evening_before' ? 'Consultation tomorrow' : 'Consultation soon',
      body: 'Open Advo360 to see it.',
    }),
  },
  'case.shared': {
    recipients: 'client',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Cases shared with you',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.caseId ? link(`client/cases/${str(d.caseId)}`) : null),
    inAppText: same({ title: 'A case was shared with you', body: null }),
    pushText: same({ title: 'A case was shared with you', body: 'Open Advo360 to see it.' }),
  },
  // --- Careers (Module 19): never a title, firm, name or reason ------------------------------------
  'job.approved': {
    recipients: 'poster',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'My job listings',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.jobId ? link(`jobs/${str(d.jobId)}`) : null),
    inAppText: same({ title: 'Your job listing is live', body: null }),
    pushText: same({ title: 'Your job listing is live', body: null }),
  },
  'job.rejected': {
    recipients: 'poster',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'Job listing needs changes',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.jobId ? link(`jobs/${str(d.jobId)}`) : null),
    inAppText: same({ title: 'Your job listing needs changes', body: 'Open it to see why.' }),
    pushText: same({ title: 'Your job listing needs changes', body: null }),
  },
  'job.removed': {
    recipients: 'poster',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'Job listing removed',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.jobId ? link(`jobs/${str(d.jobId)}`) : null),
    inAppText: same({ title: 'Your job listing was removed', body: 'Open it to see why.' }),
    pushText: same({ title: 'Your job listing was removed', body: null }),
  },
  'job.application_received': {
    recipients: 'poster',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'New job applications',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.jobId ? link(`jobs/${str(d.jobId)}/applications`) : null),
    inAppText: same({ title: 'You have new applications', body: null }),
    pushText: same({ title: 'You have new applications', body: null }),
  },
  'job.application_updated': {
    recipients: 'applicant',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'My job applications',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.applicationId ? link(`applications/${str(d.applicationId)}`) : null),
    // Never says which way: the app shows it.
    inAppText: same({ title: 'Your application was updated', body: null }),
    pushText: same({ title: 'Your application was updated', body: null }),
  },
  'credits.added': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Credits',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('credits'),
    inAppText: same({ title: 'Credits added', body: null }),
    pushText: same({ title: 'Credits added', body: 'Open Advo360 to see your credits.' }),
  },
  'open_request.nearby': {
    recipients: 'available advocates near a new client request',
    channels: ['push'],
    priority: 'normal',
    inApp: false,
    label: 'Client requests near me',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.requestId ? link(`open-requests/${str(d.requestId)}`) : null),
    inAppText: same({ title: 'New client request near you', body: null }),
    pushText: same({ title: 'New client request near you', body: 'Open Advo360 to see it.' }),
  },
  'open_request.accepted': {
    recipients: 'client',
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'My requests',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.requestId ? link(`open-requests/mine/${str(d.requestId)}`) : null),
    inAppText: same({ title: 'An advocate accepted your request', body: null }),
    pushText: same({ title: 'An advocate accepted your request', body: 'You can chat now.' }),
  },
  'open_request.expired': {
    recipients: 'client',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'My requests',
    group: 'work',
    roles: ['client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.requestId ? link(`open-requests/mine/${str(d.requestId)}`) : null),
    inAppText: same({ title: 'Your request has expired', body: null }),
    pushText: same({ title: 'Your request has expired', body: 'You can post a new one.' }),
  },
  'credits.refunded': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Credits',
    group: 'account',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: () => link('credits'),
    inAppText: same({ title: 'Credits returned', body: null }),
    pushText: same({ title: 'Credits returned', body: 'Open Advo360 to see your credits.' }),
  },
  'updates.new': {
    recipients: 'users who turned it on',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'New legal updates',
    group: 'social',
    roles: ['advocate', 'client'],
    prefsEditable: true,
    defaultPush: false,
    live: true,
    deepLink: (d) => (d.updateId ? link(`updates/${str(d.updateId)}`) : null),
    inAppText: same({ title: 'New legal update', body: null }),
    pushText: same({ title: 'New legal update', body: 'Open Advo360 to read it.' }),
  },
  'chat.message': {
    recipients: 'thread members',
    channels: ['push'],
    priority: 'normal',
    inApp: false,
    label: 'Chat messages',
    group: 'social',
    roles: ['advocate', 'client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.threadId ? link(`chat/${str(d.threadId)}`) : null),
    inAppText: same({ title: 'New message', body: null }),
    // Never the message text (push texts are stored in plain text; messages are encrypted).
    pushText: (_d, ctx, details) => ({
      title: details && ctx.senderName ? `New message from ${ctx.senderName}` : 'New message',
      body: null,
    }),
  },
  'board.item_near': {
    recipients: 'advocate',
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'Display board alerts',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: false,
    deepLink: (d) => (d.caseId ? link(`cases/${str(d.caseId)}`) : null),
    inAppText: same({ title: 'Your item is near', body: null }),
    pushText: same({ title: 'Your item is near', body: 'Check the display board.' }),
  },
  'cnr.updated': {
    recipients: 'advocates linked to the CNR (Module 17)',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Case status updates',
    group: 'work',
    roles: ['advocate', 'client'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.caseId ? link(`cases/${str(d.caseId)}`) : null),
    inAppText: same({ title: 'Case updated', body: null }),
    pushText: same({ title: 'Case updated', body: 'Open Advo360 to see what changed.' }),
  },
  'court.listed_today': {
    recipients: "advocates linked to a CNR listed in today's cause list (Module 17-3, 06:30 IST)",
    channels: ['push'],
    priority: 'high',
    inApp: true,
    label: 'Cases listed today',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.caseId ? link(`cases/${str(d.caseId)}`) : null),
    inAppText: (_d, c) => ({
      title: 'Listed today',
      body: join(
        c.courtNo ? `Court room ${str(c.courtNo)}` : null,
        c.listingNo !== null && c.listingNo !== undefined ? `Item ${str(c.listingNo)}` : null,
        c.judge,
        c.listType,
      ),
    }),
    // Court room / item / judge only when the user shows details on the lock screen.
    pushText: (_d, c, details) => ({
      title: 'Your case is listed today',
      body: details
        ? join(
            c.caseTitle,
            c.courtNo ? `Court room ${str(c.courtNo)}` : null,
            c.listingNo !== null && c.listingNo !== undefined ? `Item ${str(c.listingNo)}` : null,
            c.judge,
            c.listType,
          )
        : 'Open Advo360 for the court room and item number.',
    }),
  },
  'court.order_ai_ready': {
    recipients: 'advocates who asked for an AI summary of a court order (Module 17-8)',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'AI order summaries',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) =>
      d.orderId
        ? link(`court-orders/${str(d.orderId)}`)
        : d.caseId
          ? link(`cases/${str(d.caseId)}`)
          : null,
    inAppText: same({ title: 'AI summary ready', body: 'May contain mistakes: read the order.' }),
    pushText: same({ title: 'AI summary ready', body: 'Open Advo360 to read it.' }),
  },
  'court.fir_ready': {
    recipients: 'advocates who asked for an FIR copy fetched from the police portal (Module 17-9)',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'FIR copies',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.caseId ? link(`cases/${str(d.caseId)}`) : null),
    inAppText: same({ title: 'FIR copy ready', body: 'The FIR copy for your case is ready.' }),
    pushText: same({ title: 'FIR copy ready', body: 'Open Advo360 to read it.' }),
  },
  'proxy.nearby': {
    recipients: 'advocates near the court',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Proxy requests nearby',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.proxyId ? link(`proxy/${str(d.proxyId)}`) : null),
    inAppText: same({ title: 'Proxy request nearby', body: null }),
    pushText: same({ title: 'Proxy request nearby', body: 'Open Advo360 to see it.' }),
  },
  'proxy.accepted': {
    recipients: 'requester',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Proxy accepted',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.proxyId ? link(`proxy/${str(d.proxyId)}`) : null),
    inAppText: same({ title: 'Your proxy request was accepted', body: null }),
    pushText: same({ title: 'Your proxy request was accepted', body: null }),
  },
  'proxy.updated': {
    recipients: 'the other side of a proxy request (released, withdrawn, cancelled, no-show)',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Proxy request changes',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.proxyId ? link(`proxy/${str(d.proxyId)}`) : null),
    inAppText: same({ title: 'A proxy request changed', body: null }),
    pushText: same({ title: 'A proxy request changed', body: 'Open Advo360 to see it.' }),
  },
  'proxy.expired': {
    recipients: 'requester',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Proxy request expired',
    group: 'work',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: (d) => (d.proxyId ? link(`proxy/${str(d.proxyId)}`) : null),
    inAppText: same({ title: 'Your proxy request expired', body: null }),
    pushText: same({ title: 'Your proxy request expired', body: null }),
  },
  // Module 18b: network feed. Batched (one push per type per hour, counts only, never post text).
  'network.likes': {
    recipients: 'post author (hourly digest)',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'Likes on my posts',
    group: 'social',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: () => link('network/activity'),
    inAppText: (d) => ({ title: `${plural(d.count, 'new like')} on your posts`, body: null }),
    pushText: (d) => ({ title: `${plural(d.count, 'new like')} on your posts`, body: null }),
  },
  'network.comments': {
    recipients: 'post author (hourly digest)',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'Comments on my posts',
    group: 'social',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: () => link('network/activity'),
    inAppText: (d) => ({ title: `${plural(d.count, 'new comment')} on your posts`, body: null }),
    pushText: (d) => ({ title: `${plural(d.count, 'new comment')} on your posts`, body: null }),
  },
  // Module 18c: connections (immediate, generic) and new followers (hourly digest, count only).
  'network.connection_request': {
    recipients: 'the advocate asked to connect',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'Connection requests',
    group: 'social',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: () => link('connections'),
    inAppText: same({ title: 'New connection request', body: null }),
    pushText: same({ title: 'New connection request', body: null }),
  },
  'network.connection_accepted': {
    recipients: 'the advocate who asked',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'Accepted connections',
    group: 'social',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: () => link('connections'),
    inAppText: same({ title: 'Your connection request was accepted', body: null }),
    pushText: same({ title: 'Your connection request was accepted', body: null }),
  },
  'network.follow': {
    recipients: 'the advocate followed (hourly digest)',
    channels: ['push'],
    priority: 'low',
    inApp: true,
    label: 'New followers',
    group: 'social',
    roles: ['advocate'],
    prefsEditable: true,
    live: true,
    deepLink: () => link('network/followers'),
    inAppText: (d) => ({ title: `${plural(d.count, 'new follower')}`, body: null }),
    pushText: (d) => ({ title: `${plural(d.count, 'new follower')}`, body: null }),
  },
  'post.removed': {
    recipients: 'author of a removed post or comment',
    channels: ['push'],
    priority: 'normal',
    inApp: true,
    label: 'Removed posts',
    group: 'social',
    roles: ['advocate'],
    prefsEditable: false,
    live: true,
    deepLink: (d) => (d.postId ? link(`post/${str(d.postId)}`) : null),
    inAppText: (d) => ({
      title: `Your ${d.kind === 'comment' ? 'comment' : 'post'} was removed`,
      body: 'It broke the community guidelines.',
    }),
    pushText: (d) => ({
      title: `Your ${d.kind === 'comment' ? 'comment' : 'post'} was removed`,
      body: 'It broke the community guidelines.',
    }),
  },
  'premium.changed': {
    recipients: 'subscriber',
    channels: ['push', 'email'],
    priority: 'normal',
    inApp: true,
    label: 'Premium',
    group: 'billing',
    roles: ['advocate', 'client'],
    prefsEditable: false,
    live: false,
    deepLink: () => link('premium'),
    inAppText: same({ title: 'Your Premium plan changed', body: null }),
    pushText: same({ title: 'Your Premium plan changed', body: null }),
  },
} as const satisfies Record<string, EventSpec>;

export type NotificationEvent = keyof typeof NOTIFICATION_EVENTS;

export function eventSpec(event: string): EventSpec | undefined {
  return (NOTIFICATION_EVENTS as Record<string, EventSpec>)[event];
}

/** Types shown on the prefs screen for a role. */
export function prefTypesFor(role: Role): NotificationEvent[] {
  return (Object.keys(NOTIFICATION_EVENTS) as NotificationEvent[]).filter((t) => {
    const spec: EventSpec = NOTIFICATION_EVENTS[t];
    return spec.roles.includes(role) && spec.channels.includes('push');
  });
}
