/**
 * One shape for append-only activity timelines (plans/00-architecture.md §3.4): lead activities
 * now, other domains later. Each domain keeps its own table; this only serialises a row.
 */
export interface TimelineRow {
  id: string;
  kind: string;
  text: string | null;
  data: unknown;
  actor_id: string | null;
  at: Date | string;
}

export interface TimelineEntry<K extends string = string> {
  id: string;
  kind: K;
  text: string | null;
  data: Record<string, unknown>;
  actorId: string | null;
  at: string;
}

export function toTimelineEntry<K extends string>(row: TimelineRow): TimelineEntry<K> {
  const data =
    row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : {};
  return {
    id: row.id,
    kind: row.kind as K,
    text: row.text,
    data,
    actorId: row.actor_id,
    at: new Date(row.at).toISOString(),
  };
}
