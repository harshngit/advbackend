/**
 * A small Markdown → HTML renderer for admin-written pages (legal pages). Safe by construction:
 * every character of the source is HTML-escaped first, then only a fixed set of tags is added
 * (h1–h6, p, ul/ol/li, blockquote, hr, strong, em, code, br, a). Links are kept only for https://
 * and mailto: and get rel="noopener noreferrer nofollow". No raw HTML, no attributes from the
 * source, so the output can never carry a script, an event handler or a javascript: link.
 *
 * Supported: # headings, paragraphs, - / * / + lists, 1. lists, > quotes, --- rules, **bold**,
 * *italic* / _italic_, `code`, [text](https://…), and a line ending with two spaces or a
 * backslash as a line break.
 */

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

const SAFE_LINK = /^(https:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+)$/i;

/** Inline formatting on ESCAPED text. */
function inline(escaped: string): string {
  // Code spans first; their content is not formatted further.
  const codes: string[] = [];
  let out = escaped.replace(/`([^`]+)`/g, (_m, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  // Link targets are held aside too, so bold / italic rules never touch a URL.
  const hrefs: string[] = [];
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, href: string) => {
    // href is escaped already (&amp; etc.); check the real value.
    const raw = href.replace(/&amp;/g, '&');
    if (!SAFE_LINK.test(raw)) return text;
    hrefs.push(href);
    return `<a href="\u0001${hrefs.length - 1}\u0001" rel="noopener noreferrer nofollow">${text}</a>`;
  });
  out = out
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)([^_]*?\S)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, '$1<em>$2</em>');
  return (
    out
      // eslint-disable-next-line no-control-regex
      .replace(/\u0001(\d+)\u0001/g, (_m, i: string) => hrefs[Number(i)]!)
      // eslint-disable-next-line no-control-regex
      .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)]!)
  );
}

/** Lines of one paragraph / list item joined; "  " or "\" at a line end is a hard break. */
function joinLines(lines: string[]): string {
  return lines
    .map((l, i) => {
      const last = i === lines.length - 1;
      const hardBreak = !last && (/ {2,}$/.test(l) || /\\$/.test(l));
      const text = inline(escapeHtml(l.replace(/\\$/, '').trim()));
      return hardBreak ? `${text}<br>` : text;
    })
    .join(' ')
    .replace(/<br> /g, '<br>');
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;

export function renderMarkdown(source: string): string {
  // The placeholder characters can never come from the source.
  const lines = source
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000\u0001]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const html: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      html.push(`<h${level}>${inline(escapeHtml(heading[2]!))}</h${level}>`);
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      html.push('<hr>');
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        quoted.push(QUOTE.exec(lines[i]!)![1]!);
        i += 1;
      }
      html.push(`<blockquote>${renderMarkdown(quoted.join('\n'))}</blockquote>`);
      continue;
    }
    const list = BULLET.test(line) ? BULLET : ORDERED.test(line) ? ORDERED : null;
    if (list) {
      const ordered = list === ORDERED;
      const items: string[][] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const m = list.exec(l);
        if (m) {
          items.push([ordered ? m[2]! : m[1]!]);
        } else if (l.trim() !== '' && /^\s{2,}\S/.test(l) && items.length > 0) {
          items.at(-1)!.push(l.trim()); // a continuation line of the item
        } else {
          break;
        }
        i += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map((it) => `<li>${joinLines(it)}</li>`).join('')}</${tag}>`);
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !HEADING.test(lines[i]!) &&
      !RULE.test(lines[i]!) &&
      !QUOTE.test(lines[i]!) &&
      !BULLET.test(lines[i]!) &&
      !ORDERED.test(lines[i]!)
    ) {
      para.push(lines[i]!);
      i += 1;
    }
    html.push(`<p>${joinLines(para)}</p>`);
  }
  return html.join('\n');
}
