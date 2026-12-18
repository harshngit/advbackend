import { db } from '../../db/kysely.js';
import { countConnections } from '../network/network.service.js';
import { AppError } from '../../lib/errors.js';
import type { AdvStatus } from '../../lib/jwt.js';
import type { PracticeArea } from '../../config/practice-areas.js';
import { insertAudit } from '../audit/audit.repo.js';
import { countOpenCases } from '../cases/cases.service.js';
import type { CourtItem } from '../courts/courts.schemas.js';
import { findActiveCourt, getCourtItem } from '../courts/courts.service.js';
import { NEARBY } from '../../config/nearby.js';
import * as repo from './advocates.repo.js';
import { liveLocationUpdatedAt } from './locations.repo.js';
import { countSosResponded } from './sos-stats.js';

async function liveFreshUntilFor(userId: string): Promise<string | null> {
  const at = await liveLocationUpdatedAt(db, userId);
  if (!at) return null;
  const until = at.getTime() + NEARBY.liveFreshMinutes * 60_000;
  return until > Date.now() ? new Date(until).toISOString() : null;
}
import type { PatchAdvocateMeBody } from './advocates.schemas.js';

export interface AdvocateProfile {
  bio: string | null;
  practiceAreas: PracticeArea[];
  primaryCourt: CourtItem | null;
  chamberAddress: string | null;
  languages: string[];
  barAssociation: string | null;
  rollName: string | null;
  stateBarCouncil: string | null;
  enrolmentNo: string | null;
  enrolmentYear: number | null;
  yearsAtBar: number | null;
  advocateStatus: AdvStatus;
  available: boolean;
  openToWork: boolean;
  /** Your own chamber point (only you see the coordinates; others see `area`). */
  chamberLocation: {
    lat: number;
    lng: number;
    area: string | null;
    city: string | null;
    placeId: string | null;
  } | null;
  locationSharing: boolean;
  sosRadiusKm: number;
  liveLocationFreshUntil: string | null;
  stats: { cases: number; sosResponded: number; connections: number };
}

/** Current year in India (IST), so the count turns over on 1 January IST. */
function currentYearIst(now = Date.now()): number {
  return new Date(now + 5.5 * 60 * 60 * 1000).getUTCFullYear();
}

export function yearsAtBar(enrolmentYear: number | null, now = Date.now()): number | null {
  return enrolmentYear === null ? null : Math.max(0, currentYearIst(now) - enrolmentYear);
}

/** GET /v1/advocates/me (spec-v1 §6.2): the caller's own profile, in any verification status. */
export async function getMyProfile(userId: string): Promise<AdvocateProfile> {
  const row = await repo.loadOwnProfile(db, userId);
  // Every advocate gets a profile row at sign-up; a missing one is a data error, not the caller's.
  if (!row) throw AppError.notFound('Advocate profile not found.');
  return {
    bio: row.bio,
    practiceAreas: row.practice_areas as PracticeArea[],
    // Shared court serializer; shown even if the court was deactivated after it was picked.
    primaryCourt: row.primary_court_id ? await getCourtItem(db, row.primary_court_id) : null,
    chamberAddress: row.chamber_address,
    languages: row.languages,
    barAssociation: row.bar_association,
    rollName: row.roll_name,
    stateBarCouncil: row.state_bar_council,
    enrolmentNo: row.enrolment_no,
    enrolmentYear: row.enrolment_year,
    yearsAtBar: yearsAtBar(row.enrolment_year),
    advocateStatus: row.status as AdvStatus,
    available: row.available,
    openToWork: row.open_to_work,
    chamberLocation:
      row.chamber_lat !== null && row.chamber_lng !== null
        ? {
            lat: row.chamber_lat,
            lng: row.chamber_lng,
            area: row.chamber_area,
            city: row.chamber_city,
            placeId: row.chamber_place_id,
          }
        : null,
    locationSharing: row.location_sharing,
    sosRadiusKm: row.sos_radius_km,
    liveLocationFreshUntil: row.location_sharing ? await liveFreshUntilFor(userId) : null,
    stats: {
      cases: await countOpenCases(userId), // live, not disposed
      sosResponded: (await countSosResponded(db, [userId])).get(userId) ?? 0,
      connections: await countConnections(db, userId), // accepted connections (Module 18c)
    },
  };
}

/**
 * PATCH /v1/advocates/me. Roll fields are locked by the schema. practiceAreas / primaryCourtId are
 * part of the enrolment submission, so they can't change while it is under review (409
 * VERIFICATION_PENDING); everything else is editable in any status. A court change is audited and
 * does not reset verification.
 */
export async function updateMyProfile(
  userId: string,
  patch: PatchAdvocateMeBody,
  ip: string | null,
): Promise<AdvocateProfile> {
  await db.transaction().execute(async (trx) => {
    const current = await repo.lockProfile(trx, userId);
    if (!current) throw AppError.notFound('Advocate profile not found.');

    if (
      current.status === 'pending' &&
      (patch.practiceAreas !== undefined || patch.primaryCourtId !== undefined)
    ) {
      throw AppError.conflict(
        'VERIFICATION_PENDING',
        'Your enrolment is being reviewed. Practice areas and court can be changed after the review.',
      );
    }
    if (patch.primaryCourtId !== undefined && !(await findActiveCourt(trx, patch.primaryCourtId))) {
      throw AppError.validation([
        {
          location: 'body',
          path: 'primaryCourtId',
          message: 'Pick a court from the list.',
          code: 'custom',
        },
      ]);
    }

    await repo.updateProfile(trx, userId, {
      ...(patch.bio !== undefined && { bio: patch.bio }),
      ...(patch.chamberAddress !== undefined && { chamber_address: patch.chamberAddress }),
      ...(patch.practiceAreas !== undefined && { practice_areas: patch.practiceAreas }),
      ...(patch.openToWork !== undefined && { open_to_work: patch.openToWork }),
      ...(patch.primaryCourtId !== undefined && { primary_court_id: patch.primaryCourtId }),
      ...(patch.chamberLocation !== undefined && {
        chamber: patch.chamberLocation && {
          lat: patch.chamberLocation.lat,
          lng: patch.chamberLocation.lng,
          area: patch.chamberLocation.area,
          city: patch.chamberLocation.city ?? null,
          placeId: patch.chamberLocation.placeId ?? null,
        },
      }),
    });
    if (patch.languages !== undefined) await repo.updateLanguages(trx, userId, patch.languages);

    if (patch.primaryCourtId !== undefined && patch.primaryCourtId !== current.primary_court_id) {
      await insertAudit(trx, {
        actorType: 'user',
        actorId: userId,
        action: 'advocate.primary_court_change',
        targetType: 'advocate_profile',
        targetId: userId,
        ip,
        meta: { before: current.primary_court_id, after: patch.primaryCourtId },
      });
    }
  });
  return getMyProfile(userId);
}
