import { env } from './env.js';

type RaiseRole = 'client' | 'advocate';

function raiseRoles(value: string | undefined): RaiseRole[] {
  const roles = (value ?? '')
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter((r): r is RaiseRole => r === 'client' || r === 'advocate');
  return roles.length > 0 ? [...new Set(roles)] : ['client', 'advocate'];
}

/**
 * SOS rules: a client urgently needs an advocate (not a police / medical emergency) (plans/11-sos.md §2; spec-v1 §7 values). Change values here only.
 */
export const SOS = {
  /** Who may press SOS (env SOS_RAISE_ROLES, default client,advocate; plans/11a-advocate-sos.md). */
  raiseRoles: raiseRoles(env.SOS_RAISE_ROLES),
  countdown: { minSec: 3, maxSec: 15, defaultSec: 5 },
  /** Search rings (env SOS_RINGS_KM, default 1..7 km). The last one is the widest; it stays there. */
  ringsKm: env.SOS_RINGS_KM as readonly number[],
  /** No acceptance for this long in a ring → the next ring (env SOS_RING_STEP_SECONDS, 15–20 s). */
  ringStepSec: env.SOS_RING_STEP_SECONDS,
  /** Stop widening once this many accepted. */
  stopWideningAt: 2,
  /** At most this many accepted responders; the next accept → 409 SOS_ALREADY_ACCEPTED. */
  maxResponders: 5,
  /** At most this many advocates alerted per wave. */
  waveCap: 50,
  /** At the widest ring, look again for newly eligible advocates this often. */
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
  /** Anonymous summary kept after an account purge. */
  summaryKeepYears: 7,
  /** sos_location_points kept this long. */
  locationPointsDays: 90,
} as const;

const defaultRings = SOS.ringsKm;
/** Tests only: use other rings (null = back to SOS_RINGS_KM). */
export function setSosRingsForTests(rings: readonly number[] | null): void {
  (SOS as { ringsKm: readonly number[] }).ringsKm = rings ?? defaultRings;
}

export type SosCategory = 'A' | 'B';
export const OPEN_STATUSES = ['countdown', 'active', 'responding'] as const;
export const LIVE_STATUSES = ['active', 'responding'] as const;
export const ACCEPTED_STATUSES = ['accepted', 'on_the_way', 'reached'] as const;
