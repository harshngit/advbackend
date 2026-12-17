import { escapeHtml } from '../digital-id/digital-id.page.js';
import type { PublicResume } from './careers.schemas.js';

/** The page a public résumé link opens (/r/:slug): plain HTML, no scripts, every value escaped. */
const STYLE = `
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f5f7;color:#1c1c1e}
main{max-width:420px;margin:32px auto;padding:24px;background:#fff;border-radius:16px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
h1{font-size:22px;margin:0 0 4px}
p{font-size:15px;color:#4a4a4f;margin:0 0 16px}
a{display:inline-block;padding:12px 20px;border-radius:10px;background:#1c1c1e;color:#fff;text-decoration:none;font-weight:600}
`;

const layout = (title: string, body: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>
${body}
</main></body>
</html>`;

const words = (slug: string) => slug.replace(/_/g, ' ');

export function renderResumePage(r: PublicResume): string {
  const name = r.name ?? 'Advocate';
  const facts = [
    r.verified ? 'Verified advocate on Advo360' : null,
    r.yearsAtBar !== null ? `${r.yearsAtBar} years at the Bar` : null,
    r.practiceAreas.length > 0 ? r.practiceAreas.map(words).join(', ') : null,
  ].filter((f): f is string => f !== null);
  return layout(
    `${name} – Résumé`,
    `<h1>${escapeHtml(name)}</h1>
<p>${facts.map(escapeHtml).join('<br>')}</p>
<a href="${escapeHtml(r.file.url)}" rel="noreferrer">Open résumé</a>`,
  );
}

export const renderResumeGone = () =>
  layout(
    'Résumé not available',
    '<h1>Not available</h1>\n<p>This link is not valid, or its owner turned it off.</p>',
  );
