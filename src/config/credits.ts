/**
 * Credits (plans/15d-open-requests.md, decided 17 Dec). Changing a value needs a deploy.
 *
 * NO CREDIT SALES until a lawyer confirms Bar Council rules allow it: `packs` are placeholders that
 * no route returns, and nothing in the API can buy credits.
 */
export const CREDITS = {
  /** Given once per enrolment number when the advocate is verified. */
  starting: 5,
  /** Credits to accept one open client request (copied onto the request when it is created). */
  costPerAccept: 1,
  /** Largest single change by a super admin. */
  maxAdjust: 500,
  /** Placeholders (paise). Hidden in the API: see above. */
  packs: [
    { credits: 10, pricePaise: 49_900 },
    { credits: 25, pricePaise: 99_900 },
    { credits: 50, pricePaise: 179_900 },
  ],
} as const;
