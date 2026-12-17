/**
 * THE list of court kinds: API enums, admin CSV, the sync's mapping and the docs all use it. The
 * database has the same list (courts_kind_check_v3, migration 019; a test compares them). A new
 * kind = one line here + a new migration. Apps show an unknown kind as "Court".
 */
export const COURT_KIND_LABELS = {
  supreme_court: 'Supreme Court',
  high_court: 'High Court',
  district_court: 'District Court',
  sessions_court: 'Sessions Court',
  magistrate_court: 'Magistrate Court',
  civil_judge_senior: 'Civil Judge (Senior Division)',
  civil_judge_junior: 'Civil Judge (Junior Division)',
  civil_court: 'Civil Court',
  family_court: 'Family Court',
  tribunal: 'Tribunal',
  consumer_commission: 'Consumer Commission',
  commercial: 'Commercial Court',
  fast_track: 'Fast Track Court',
  juvenile_justice_board: 'Juvenile Justice Board',
  labour_industrial: 'Labour / Industrial Court',
  gram_nyayalaya: 'Gram Nyayalaya',
  small_causes: 'Small Causes Court',
  cooperative: 'Cooperative Court',
  special_court: 'Special Court',
  railway: 'Railway Court',
  court_complex: 'Court Complex',
  other: 'Court',
} as const;

export type CourtKind = keyof typeof COURT_KIND_LABELS;
export const COURT_KINDS = Object.keys(COURT_KIND_LABELS) as [CourtKind, ...CourtKind[]];
