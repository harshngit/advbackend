import { env } from './env.js';

type RaiseRole = 'client' | 'advocate';

function raiseRoles(value: string | undefined): RaiseRole[] {
  const roles = (value ?? '')
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter((r): r is RaiseRole => r === 'client' || r === 'advocate');
  return roles.length > 0 ? [...new Set(roles)] : ['client'];
}

/**
 * Emergency SOS rules (plans/11-sos.md §2; spec-v1 §7 values). Change values here only.
 */
export const SOS = {
  /** Who may press SOS (env SOS_RAISE_ROLES, default client). */
  raiseRoles: raiseRoles(env.SOS_RAISE_ROLES),
  countdown: { minSec: 3, maxSec: 15, defaultSec: 5 },
  bandsKm: [2, 5, 10] as const,
  /** No acceptance for this long in a band → next band. */
  widenAfterSec: { A: 90, B: 180 } as const,
  /** Fewer eligible advocates than this reached so far → widen at once. */
  minReach: 3,
  /** Stop widening once this many accepted. */
  stopWideningAt: 2,
  /** At most this many accepted responders; the next accept → 409 SOS_ALREADY_ACCEPTED. */
  maxResponders: 5,
  /** At most this many advocates alerted per wave. */
  waveCap: 50,
  /** At 10 km, look again for newly eligible advocates this often. */
  recheckAtMaxBandSec: 60,
  /** sos.incoming repeats until seen: every 30 s, 3 pushes in total. */
  repeatPushEverySec: 30,
  maxPushes: 3,
  /** "Reached" is confirmed within this distance of the requester's last point. */
  reachConfirmM: 150,
  /** No activity this long → resolved / timed_out. */
  idleCloseHours: 6,
  /** Category A with no acceptance after this → admin notification sos.unanswered (once). */
  unansweredAfterMin: 10,
  /** Abuse: SOS per user per 24 h (countdown cancels don't count). */
  perDayLimit: 3,
  /** After an admin-confirmed false alert. */
  cooldownHours: 24,
  /** Confirmed false alerts in this window → SOS suspended. */
  falseAlertsToSuspend: 2,
  falseAlertWindowDays: 90,
  /** Admin "lift the limit" lasts this long. */
  limitLiftHours: 24,
  /** Calls ring this long, then become missed. */
  callRingSec: 45,
  /** Socket sos:location: at most one per this many ms per socket. */
  socketLocationMinMs: 2000,
  /** iOS Critical Alerts need Apple's entitlement: off until granted (pushes are time-sensitive). */
  iosCriticalAlerts: false,
  /** Shown on every SOS screen and in 429 details. */
  emergencyNumbers: { police: '112', women: '1091', ambulance: '108' },
  /** Anonymous summary kept after an account purge. */
  summaryKeepYears: 7,
  /** sos_location_points kept this long. */
  locationPointsDays: 90,
} as const;

export type SosCategory = 'A' | 'B';
export const OPEN_STATUSES = ['countdown', 'active', 'responding'] as const;
export const LIVE_STATUSES = ['active', 'responding'] as const;
export const ACCEPTED_STATUSES = ['accepted', 'on_the_way', 'reached'] as const;
