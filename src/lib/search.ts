import { sql, type RawBuilder } from 'kysely';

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

/**
 * Full-text search words (My notes, plans/13-my-notes.md §c): letters, marks and digits from the
 * text, so English, Marathi and Hindi all work. Empty when there is nothing to search for.
 * Backslashes and quotes never reach the query (the words are passed as a bound parameter and
 * parsed by Postgres itself, see `prefixTsQuery`).
 */
export function searchWords(text: string): string[] {
  return (text.normalize('NFC').match(/[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}/._-]*/gu) ?? []).slice(
    0,
    10,
  );
}

/**
 * A prefix tsquery (`w1:* & w2:*`) built by Postgres from the words, using the same 'simple'
 * parser as the stored tsvector: "7/12" and Devanagari words become the same lexemes as in the
 * notes. Every word must match the start of some word in the note.
 */
export function prefixTsQuery(words: string[]): RawBuilder<unknown> {
  return sql`(select to_tsquery('simple', coalesce(string_agg(quote_literal(l.lexeme) || ':*', ' & '), ''))
    from unnest(to_tsvector('simple', ${words.join(' ')})) as l)`;
}
