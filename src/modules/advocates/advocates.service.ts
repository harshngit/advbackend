import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import type { AdvStatus } from '../../lib/jwt.js';
import type { PracticeArea } from '../../config/practice-areas.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { CourtItem } from '../courts/courts.schemas.js';
import { findActiveCourt } from '../enrolment/enrolment.repo.js';
import * as repo from './advocates.repo.js';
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
    primaryCourt:
      row.primary_court_id && row.court_name && row.court_state
        ? {
            id: row.primary_court_id,
            name: row.court_name,
            kind: row.court_kind as CourtItem['kind'],
            district: row.court_district,
            state: row.court_state,
          }
        : null,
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
    stats: {
      cases: 0, // TODO(cases module): count the advocate's open matters
      sosResponded: 0, // TODO(SOS module): count SOS incidents responded to
      connections: 0, // TODO(network module): count accepted connections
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
