# Advo360 Backend

Node.js 22 + TypeScript (ESM) REST API, realtime gateway and job workers for the Advo360 Flutter app
(Android and iOS) and admin console. Express 4, Kysely on PostgreSQL 16 + PostGIS, Redis + BullMQ, Socket.IO.

The contract is **Advo360 — Backend Specification v1**. Deployment instructions are added in the final step.

## Local development

Prerequisites: Node 22+, Docker.

```bash
cp .env.example .env          # defaults work with docker-compose
npm install
docker compose up -d --wait   # postgis on :5433, redis on :6380
npm run db:setup              # migrate + seed + regenerate src/db/types.ts
npm run dev                   # http://localhost:4000
curl http://localhost:4000/health
```

Postgres and Redis are published on **5433** and **6380** so they don't clash with local installs.
The first `docker compose up` also creates the `advocatesos_test` database used by tests.

## Scripts

| Script                       | What it does                                                         |
| ---------------------------- | -------------------------------------------------------------------- |
| `npm run dev`                | API with reload (tsx watch)                                          |
| `npm run build` / `start`    | Compile to `dist/` / run compiled API                                |
| `npm run migrate`            | Apply pending `db/migrations/*.sql`                                  |
| `npm run migrate:status`     | List applied / pending / missing migrations                          |
| `npm run seed`               | Run every `db/seeds/*.sql` (must be idempotent)                      |
| `npm run db:codegen`         | Regenerate `src/db/types.ts` from the live database (kysely-codegen) |
| `npm test`                   | Vitest + Supertest against the docker-compose Postgres/Redis         |
| `npm run test:docker`        | Same suite inside a Linux Node 22 container                          |
| `npm run lint` / `typecheck` | ESLint / tsc                                                         |

## Migrations

- Files are `NNN_description.sql`, run in lexical order, each in a transaction, once.
  Applied files are recorded with a checksum in `schema_migrations`.
- **Never edit an applied migration** once it has been deployed; the runner refuses to continue if a
  checksum changes. Add a new file.
- Add `-- migrate:no-transaction` near the top of a file that can't run in a transaction.
- After any schema change, run `npm run db:codegen` and commit `src/db/types.ts`.

## API conventions (spec §2)

- Base path `/v1`. JSON over HTTPS. `camelCase` in JSON, `snake_case` in the database.
- A single resource is returned directly (`200` / `201`). Lists are `{ "items": [...], "nextCursor": "..." }`
  (`null` at the end, max `limit` 100).
- Errors: `{ "error": { "code", "message", "details"?, "requestId" } }`. `message` is safe to show users.
  Validation failures are `400 VALIDATION_FAILED` with `details.fields`; business rules are `422`;
  `429 RATE_LIMITED` carries `Retry-After`.
- `X-Request-Id` is echoed (or generated) and appears on every log line.
- IDs are UUID v7 (`uuid_generate_v7()` in Postgres). Money is integer paise. Date-only values are
  `YYYY-MM-DD` strings; timestamps are ISO 8601 UTC. DB sessions run in UTC; IST is applied in app code.
- Throw `AppError` (src/lib/errors.ts) from services; the central error handler maps everything else.
- Modules live in `src/modules/<name>/` as `routes → controller → service → repo`, with Zod schemas and tests.

## Windows notes

- In PowerShell, `curl` is an alias for `Invoke-WebRequest`; use `curl.exe` for the curl examples.
- If Windows Smart App Control or WDAC blocks unsigned native `.node` binaries, Vitest fails to start with
  `Cannot find native binding` (rolldown). Use `npm run test:docker` instead.
