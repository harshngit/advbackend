/**
 * Minimal RFC 4180 CSV parser: comma separated, fields may be "quoted" with "" as an escaped
 * quote, quoted fields may contain commas and line breaks, CRLF or LF line ends, optional BOM.
 * Returns the header (trimmed, lower-cased) and one object per non-empty data line.
 */
export interface CsvRecord {
  /** 1-based data row number (the header is row 0). */
  row: number;
  values: Record<string, string>;
}

export class CsvError extends Error {}

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  for (; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field.length > 0) throw new CsvError(`Line ${rows.length + 1}: stray quote.`);
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (quoted) throw new CsvError('A quoted field is not closed.');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function parseCsv(
  text: string,
  opts: { required: string[]; allowed: string[]; maxRows: number },
): { header: string[]; records: CsvRecord[] } {
  const rows = parseCsvRows(text);
  const headerRow = rows.shift();
  if (!headerRow) throw new CsvError('The file is empty.');
  const header = headerRow.map((h) => h.trim().toLowerCase());

  const unknown = header.filter((h) => !opts.allowed.includes(h));
  if (unknown.length) throw new CsvError(`Unknown column(s): ${unknown.join(', ')}.`);
  const missing = opts.required.filter((r) => !header.includes(r));
  if (missing.length) throw new CsvError(`Missing column(s): ${missing.join(', ')}.`);
  const dupes = header.filter((h, i) => header.indexOf(h) !== i);
  if (dupes.length) throw new CsvError(`Duplicate column(s): ${dupes.join(', ')}.`);

  const records: CsvRecord[] = [];
  rows.forEach((cells, i) => {
    if (cells.every((c) => c.trim() === '')) return; // blank line
    if (cells.length !== header.length) {
      throw new CsvError(
        `Row ${i + 1}: ${cells.length} values, but the header has ${header.length} columns.`,
      );
    }
    const values: Record<string, string> = {};
    header.forEach((h, j) => (values[h] = (cells[j] as string).trim()));
    records.push({ row: i + 1, values });
  });
  if (records.length === 0) throw new CsvError('The file has no data rows.');
  if (records.length > opts.maxRows) {
    throw new CsvError(`Too many rows (${records.length}); at most ${opts.maxRows} per file.`);
  }
  return { header, records };
}
