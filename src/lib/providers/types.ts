/**
 * Outside delivery services sit behind these interfaces (plans/09-notifications.md §4). Each kind
 * has a `log` provider (records, sends nothing) that is used whenever keys are missing, so the app
 * starts and works with no keys set.
 *
 * Built now: push (`log`, `fcm`). SMS and email are NOT built yet: their interfaces are here so a
 * provider can be added later without touching notify(); until then those channels are disabled
 * in the event catalog (no delivery attempts, no delivery rows).
 */

export type PushPriority = 'critical' | 'high' | 'normal' | 'low';

export interface PushMessage {
  token: string;
  platform: 'android' | 'ios';
  title: string;
  body: string | null;
  /** String values only (FCM `data`): ids and the deep link, never sensitive text. */
  data: Record<string, string>;
  priority: PushPriority;
  /** Replaces an earlier push with the same key on the device (e.g. one per chat thread). */
  collapseKey?: string;
}

export type PushResult =
  | { ok: true; messageId: string }
  /** The token is no longer valid (app uninstalled, token rotated): clear it, never retry. */
  | { ok: false; deadToken: true; error: string }
  /** `retry: true` for temporary failures (429, 5xx, network). */
  | { ok: false; deadToken?: false; retry: boolean; error: string };

export interface PushProvider {
  readonly name: 'log' | 'fcm';
  send(message: PushMessage): Promise<PushResult>;
}

/** Not built yet (SMS via MSG91 + DLT templates comes later). */
export interface SmsProvider {
  readonly name: string;
  send(message: { phone: string; templateKey: string; vars: Record<string, string> }): Promise<{
    messageId: string;
  }>;
}

/** Not built yet (email via SMTP comes later). */
export interface EmailProvider {
  readonly name: string;
  send(message: { to: string; subject: string; text: string; html?: string }): Promise<{
    messageId: string;
  }>;
}
