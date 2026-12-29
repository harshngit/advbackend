/**
 * Module 17-4b: official homepages of the Supreme Court and the 25 High Courts, where the live-stream
 * discovery job looks for "Live Streaming" links. Only *.gov.in / *.nic.in homepages are used (a
 * court's own courts.website_url wins when it is one). `match` finds the court row by name among
 * our courts of that kind (principal seat: names with "bench" / " at " are skipped).
 * Copy kept for review in plans/data/court-websites.csv.
 */
export interface CourtWebsite {
  key: string;
  courtName: string;
  courtState: string;
  kind: 'supreme_court' | 'high_court';
  match: RegExp;
  homepageUrl: string;
}

export const COURT_WEBSITES: CourtWebsite[] = [
  {
    key: 'sci',
    courtName: 'Supreme Court of India',
    courtState: 'Delhi',
    kind: 'supreme_court',
    match: /supreme/i,
    homepageUrl: 'https://www.sci.gov.in',
  },
  // allahabadhighcourt.in is not on gov.in / nic.in: listed so the report shows it as skipped.
  {
    key: 'allahabad',
    courtName: 'Allahabad High Court',
    courtState: 'Uttar Pradesh',
    kind: 'high_court',
    match: /allahabad/i,
    homepageUrl: 'https://www.allahabadhighcourt.in',
  },
  {
    key: 'ap',
    courtName: 'High Court of Andhra Pradesh',
    courtState: 'Andhra Pradesh',
    kind: 'high_court',
    match: /andhra/i,
    homepageUrl: 'https://aphc.gov.in',
  },
  {
    key: 'bombay',
    courtName: 'Bombay High Court',
    courtState: 'Maharashtra',
    kind: 'high_court',
    match: /bombay/i,
    homepageUrl: 'https://bombayhighcourt.gov.in',
  },
  {
    key: 'calcutta',
    courtName: 'Calcutta High Court',
    courtState: 'West Bengal',
    kind: 'high_court',
    match: /calcutta/i,
    homepageUrl: 'https://www.calcuttahighcourt.gov.in',
  },
  {
    key: 'chhattisgarh',
    courtName: 'High Court of Chhattisgarh',
    courtState: 'Chhattisgarh',
    kind: 'high_court',
    match: /chhattisgarh/i,
    homepageUrl: 'https://highcourt.cg.gov.in',
  },
  {
    key: 'delhi',
    courtName: 'High Court of Delhi',
    courtState: 'Delhi',
    kind: 'high_court',
    match: /delhi/i,
    homepageUrl: 'https://delhihighcourt.nic.in',
  },
  {
    key: 'gauhati',
    courtName: 'Gauhati High Court',
    courtState: 'Assam',
    kind: 'high_court',
    match: /gauhati|guwahati/i,
    homepageUrl: 'https://ghconline.gov.in',
  },
  {
    key: 'gujarat',
    courtName: 'High Court of Gujarat',
    courtState: 'Gujarat',
    kind: 'high_court',
    match: /gujarat/i,
    homepageUrl: 'https://gujarathighcourt.nic.in',
  },
  {
    key: 'hp',
    courtName: 'High Court of Himachal Pradesh',
    courtState: 'Himachal Pradesh',
    kind: 'high_court',
    match: /himachal/i,
    homepageUrl: 'https://hphighcourt.nic.in',
  },
  {
    key: 'jk',
    courtName: 'High Court of Jammu & Kashmir and Ladakh',
    courtState: 'Jammu and Kashmir',
    kind: 'high_court',
    match: /jammu/i,
    homepageUrl: 'https://jkhighcourt.nic.in',
  },
  {
    key: 'jharkhand',
    courtName: 'Jharkhand High Court',
    courtState: 'Jharkhand',
    kind: 'high_court',
    match: /jharkhand/i,
    homepageUrl: 'https://jharkhandhighcourt.nic.in',
  },
  {
    key: 'karnataka',
    courtName: 'High Court of Karnataka',
    courtState: 'Karnataka',
    kind: 'high_court',
    match: /karnataka/i,
    homepageUrl: 'https://karnatakajudiciary.kar.nic.in',
  },
  {
    key: 'kerala',
    courtName: 'High Court of Kerala',
    courtState: 'Kerala',
    kind: 'high_court',
    match: /kerala/i,
    homepageUrl: 'https://highcourt.kerala.gov.in',
  },
  {
    key: 'mp',
    courtName: 'Madhya Pradesh High Court',
    courtState: 'Madhya Pradesh',
    kind: 'high_court',
    match: /madhya pradesh/i,
    homepageUrl: 'https://mphc.gov.in',
  },
  {
    key: 'madras',
    courtName: 'Madras High Court',
    courtState: 'Tamil Nadu',
    kind: 'high_court',
    match: /madras/i,
    homepageUrl: 'https://www.mhc.tn.gov.in',
  },
  {
    key: 'manipur',
    courtName: 'High Court of Manipur',
    courtState: 'Manipur',
    kind: 'high_court',
    match: /manipur/i,
    homepageUrl: 'https://hcmimphal.nic.in',
  },
  {
    key: 'meghalaya',
    courtName: 'High Court of Meghalaya',
    courtState: 'Meghalaya',
    kind: 'high_court',
    match: /meghalaya/i,
    homepageUrl: 'https://meghalayahighcourt.nic.in',
  },
  {
    key: 'orissa',
    courtName: 'Orissa High Court',
    courtState: 'Odisha',
    kind: 'high_court',
    match: /orissa|odisha/i,
    homepageUrl: 'https://www.orissahighcourt.nic.in',
  },
  {
    key: 'patna',
    courtName: 'Patna High Court',
    courtState: 'Bihar',
    kind: 'high_court',
    match: /patna/i,
    homepageUrl: 'https://patnahighcourt.gov.in',
  },
  {
    key: 'ph',
    courtName: 'High Court of Punjab and Haryana',
    courtState: 'Chandigarh',
    kind: 'high_court',
    match: /punjab/i,
    homepageUrl: 'https://www.phhc.gov.in',
  },
  {
    key: 'rajasthan',
    courtName: 'Rajasthan High Court',
    courtState: 'Rajasthan',
    kind: 'high_court',
    match: /rajasthan/i,
    homepageUrl: 'https://hcraj.nic.in',
  },
  {
    key: 'sikkim',
    courtName: 'High Court of Sikkim',
    courtState: 'Sikkim',
    kind: 'high_court',
    match: /sikkim/i,
    homepageUrl: 'https://hcs.gov.in',
  },
  {
    key: 'telangana',
    courtName: 'High Court for the State of Telangana',
    courtState: 'Telangana',
    kind: 'high_court',
    match: /telangana/i,
    homepageUrl: 'https://tshc.gov.in',
  },
  {
    key: 'tripura',
    courtName: 'High Court of Tripura',
    courtState: 'Tripura',
    kind: 'high_court',
    match: /tripura/i,
    homepageUrl: 'https://thc.nic.in',
  },
  {
    key: 'uttarakhand',
    courtName: 'High Court of Uttarakhand',
    courtState: 'Uttarakhand',
    kind: 'high_court',
    match: /uttarakhand/i,
    homepageUrl: 'https://highcourtofuttarakhand.gov.in',
  },
];

/** *.gov.in / *.nic.in: an official Indian government host. */
export const isOfficialHost = (host: string) => {
  const h = host.toLowerCase();
  return h.endsWith('.gov.in') || h.endsWith('.nic.in') || h === 'gov.in' || h === 'nic.in';
};
