/**
 * Search helpers shared by list routes (plans/00-architecture.md §3.5).
 * ILIKE + the pg_trgm indexes for names/titles; Postgres full-text (tsvector) only where the spec
 * asks for it (My notes, Module 13).
 */

/** Escapes LIKE / ILIKE wildcards so user text is matched literally. */
export function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** `%text%` for a "contains" match (any case with ILIKE); wildcards in `text` are escaped. */
export function containsPattern(text: string): string {
  return `%${likeEscape(text.trim())}%`;
}
