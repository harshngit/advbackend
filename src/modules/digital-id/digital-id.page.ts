import type { PublicVerification } from './digital-id.service.js';

/**
 * The public verify page (QR target): plain server-rendered HTML, no scripts, no external assets
 * except the photo. Every value is escaped.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STATUS_TEXT: Record<
  PublicVerification['status'],
  { title: string; note: string; color: string }
> = {
  verified: {
    title: 'Verified advocate',
    note: 'This advocate’s enrolment was checked by Advo360 against the State Bar Council roll.',
    color: '#0a7d32',
  },
  suspended: {
    title: 'Suspended',
    note: 'This Advo360 Digital ID is suspended and is not valid at the moment.',
    color: '#b26a00',
  },
  revoked: {
    title: 'Not valid',
    note: 'This Advo360 Digital ID is no longer valid.',
    color: '#b3261e',
  },
};

const STYLE = `
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f5f7;color:#1c1c1e}
main{max-width:420px;margin:32px auto;padding:24px;background:#fff;border-radius:16px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
h1{font-size:14px;letter-spacing:.08em;text-transform:uppercase;color:#6b6b70;margin:0 0 16px}
.status{font-size:22px;font-weight:700;margin:0 0 4px}
.note{font-size:14px;color:#4a4a4f;margin:0 0 20px}
img{display:block;width:120px;height:120px;object-fit:cover;border-radius:12px;margin:0 0 16px;background:#eee}
dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:8px 16px;font-size:15px}
dt{color:#6b6b70}dd{margin:0;font-weight:600;word-break:break-word}
footer{max-width:420px;margin:0 auto 32px;padding:0 24px;font-size:12px;color:#6b6b70}
`;

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
<footer>Advo360 Digital ID check. This page shows only what is printed on the ID.</footer>
</body>
</html>`;
}

const dateOnly = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'Asia/Kolkata',
      })
    : null;

export function renderVerifyPage(v: PublicVerification): string {
  const status = STATUS_TEXT[v.status];
  const rows: [string, string | null][] = [
    ['Name', v.name || null],
    ['Enrolment no.', v.enrolmentNo],
    ['State Bar Council', v.stateBarCouncil],
    ['Digital ID', v.idNumber],
    ['Verified since', v.status === 'verified' ? dateOnly(v.verifiedSince) : null],
  ];
  const list = rows
    .filter((r): r is [string, string] => Boolean(r[1]))
    .map(([k, val]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd>`)
    .join('');
  const photo = v.photoUrl
    ? `<img src="${escapeHtml(v.photoUrl)}" alt="Photo of the advocate">`
    : '';
  return layout(
    `${status.title} – Advo360 Digital ID`,
    `<main>
<h1>Advo360 Digital ID</h1>
<p class="status" style="color:${status.color}">${escapeHtml(status.title)}</p>
<p class="note">${escapeHtml(status.note)}</p>
${photo}
<dl>${list}</dl>
</main>`,
  );
}

export function renderMessagePage(title: string, message: string): string {
  return layout(
    `${title} – Advo360 Digital ID`,
    `<main>
<h1>Advo360 Digital ID</h1>
<p class="status">${escapeHtml(title)}</p>
<p class="note">${escapeHtml(message)}</p>
</main>`,
  );
}
