/**
 * Notification events catalog (plans/00-architecture.md §3.2; spec-v1 §11, spec-v2 §5.5 / §6.2).
 * Modules emit these through `notify()`. Delivery (in-app row, push, SMS, email) arrives with
 * Module 9; until then `notify()` only logs. Add an event here before emitting it.
 */
export type Channel = 'push' | 'sms' | 'email';
export type Priority = 'critical' | 'high' | 'normal' | 'low';

export interface EventSpec {
  /** Who receives it, in words (for readers; the payload names the ids). */
  recipients: string;
  channels: Channel[];
  priority: Priority;
}

export const NOTIFICATION_EVENTS = {
  // Module 6 (cases). Proposed name (spec-v1 §8.1 "Invite client to Advo360" SMS). No SMS is sent
  // until client linking is decided (plans/06-cases.md Q1) and a DLT template exists.
  'case.client_invited': {
    recipients: "the case's client phone",
    channels: ['sms'],
    priority: 'normal',
  },

  // Module 7 (diary) / 8 (limitation), fired by the reminder runner (Module 9).
  'hearing.reminder': { recipients: 'advocate', channels: ['push'], priority: 'normal' },
  'diary.reminder': { recipients: 'advocate', channels: ['push'], priority: 'normal' },
  'limitation.reminder': {
    recipients: 'advocate',
    channels: ['push', 'email'],
    priority: 'normal',
  },

  // Module 12 (leads), 13 (my notes).
  'lead.new': { recipients: 'advocate', channels: ['push'], priority: 'normal' },
  'lead.follow_up': { recipients: 'advocate', channels: ['push'], priority: 'normal' },
  'note.reminder': { recipients: 'note owner', channels: ['push'], priority: 'normal' },

  // Module 11 (SOS). SOS types ignore preferences and quiet hours.
  'sos.incoming': { recipients: 'advocates in the band', channels: ['push'], priority: 'critical' },
  'sos.contact_alert': {
    recipients: 'trusted contacts',
    channels: ['push', 'sms'],
    priority: 'critical',
  },
  'sos.bar_alert': {
    recipients: 'bar association secretary / SOS number',
    channels: ['push', 'sms'],
    priority: 'critical',
  },
  'sos.update': { recipients: 'requester', channels: ['push'], priority: 'high' },
  'sos.ended': { recipients: 'responders and contacts', channels: ['push'], priority: 'high' },

  // Module 15 (consultations), 16 (chat), 17 (court data), 18–21.
  'consultation.new': { recipients: 'advocate', channels: ['push'], priority: 'normal' },
  'consultation.accepted': { recipients: 'client', channels: ['push'], priority: 'normal' },
  'consultation.declined': { recipients: 'client', channels: ['push'], priority: 'normal' },
  'chat.message': { recipients: 'thread members', channels: ['push'], priority: 'high' },
  'board.item_near': { recipients: 'advocate', channels: ['push'], priority: 'high' },
  'cnr.updated': { recipients: 'watcher', channels: ['push'], priority: 'normal' },
  'proxy.nearby': {
    recipients: 'advocates near the court',
    channels: ['push'],
    priority: 'normal',
  },
  'proxy.accepted': { recipients: 'requester', channels: ['push'], priority: 'normal' },
  'premium.changed': { recipients: 'subscriber', channels: ['push', 'email'], priority: 'normal' },
} as const satisfies Record<string, EventSpec>;

export type NotificationEvent = keyof typeof NOTIFICATION_EVENTS;
