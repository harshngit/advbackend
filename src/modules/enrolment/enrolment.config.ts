/**
 * Enrolment rules in ONE place: State Bar Councils, practice areas and the enrolment-number
 * format. Change them here.
 *
 * The API value for a council is its `code`; `advocate_profiles.state_bar_council` stores the
 * `name` (as in spec-v1 §5.2, e.g. 'Maharashtra & Goa').
 */
export const STATE_BAR_COUNCILS = [
  { code: 'AP', name: 'Andhra Pradesh' },
  { code: 'ASM', name: 'Assam, Nagaland, Mizoram & Arunachal Pradesh' },
  { code: 'BIH', name: 'Bihar' },
  { code: 'CG', name: 'Chhattisgarh' },
  { code: 'DEL', name: 'Delhi' },
  { code: 'GUJ', name: 'Gujarat' },
  { code: 'HP', name: 'Himachal Pradesh' },
  { code: 'JK', name: 'Jammu & Kashmir and Ladakh' },
  { code: 'JH', name: 'Jharkhand' },
  { code: 'KAR', name: 'Karnataka' },
  { code: 'KER', name: 'Kerala' },
  { code: 'MP', name: 'Madhya Pradesh' },
  { code: 'MAH', name: 'Maharashtra & Goa' },
  { code: 'MN', name: 'Manipur' },
  { code: 'ML', name: 'Meghalaya' },
  { code: 'OR', name: 'Odisha' },
  { code: 'PH', name: 'Punjab & Haryana' },
  { code: 'RAJ', name: 'Rajasthan' },
  { code: 'SK', name: 'Sikkim' },
  { code: 'TN', name: 'Tamil Nadu & Puducherry' },
  { code: 'TS', name: 'Telangana' },
  { code: 'TR', name: 'Tripura' },
  { code: 'UP', name: 'Uttar Pradesh' },
  { code: 'UK', name: 'Uttarakhand' },
  { code: 'WB', name: 'West Bengal' },
] as const;

export type StateBarCouncilCode = (typeof STATE_BAR_COUNCILS)[number]['code'];
export const COUNCIL_CODES = STATE_BAR_COUNCILS.map((c) => c.code) as [
  StateBarCouncilCode,
  ...StateBarCouncilCode[],
];
export const councilName = (code: string): string | undefined =>
  STATE_BAR_COUNCILS.find((c) => c.code === code)?.name;

/** spec-v1 §5.2. */
export const PRACTICE_AREAS = [
  'criminal',
  'civil',
  'family',
  'property',
  'consumer',
  'labour',
] as const;
export type PracticeArea = (typeof PRACTICE_AREAS)[number];

/**
 * One lenient format for every council (the real check is the verifier's manual roll check):
 * letters / number (+ optional letter) / 2- or 4-digit year, e.g. MAH/2318/2014, D/1234/09.
 */
export const ENROLMENT_NUMBER_PATTERN = /^[A-Z]{1,6}\/\d{1,6}[A-Z]?\/(\d{2}|\d{4})$/;

/**
 * Trim, upper-case, collapse spaces, and turn any separator (space - . \ _ |) into "/".
 * "mah 2318-2014" → "MAH/2318/2014".
 */
export function normaliseEnrolmentNumber(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*[\s\-.\\_|/]\s*/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/|\/$/g, '');
}

/**
 * The enrolment year from the last part of a normalised number, or null when it isn't a plausible
 * year (1950 … this year). Two-digit years: ≤ this year's two digits → 20xx, else 19xx.
 */
export function enrolmentYearOf(normalised: string, now = new Date()): number | null {
  const last = normalised.split('/').pop() ?? '';
  const current = now.getUTCFullYear();
  let year: number;
  if (/^\d{4}$/.test(last)) year = Number(last);
  else if (/^\d{2}$/.test(last)) {
    const yy = Number(last);
    year = yy <= current % 100 ? 2000 + yy : 1900 + yy;
  } else return null;
  return year >= 1950 && year <= current ? year : null;
}
