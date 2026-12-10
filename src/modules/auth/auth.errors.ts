import pg from 'pg';

/** True for a Postgres unique violation, optionally on a specific constraint. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  return (
    err instanceof pg.DatabaseError &&
    err.code === '23505' &&
    (constraint === undefined || err.constraint === constraint)
  );
}
