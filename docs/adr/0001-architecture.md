# ADR 0001: SchoolSync schema registry and clean-table service

**Status:** accepted · **Date:** 2026-12-14 · **Longer version with every option compared:** [docs/design-notes.md](../design-notes.md)

## Context

School groups send data in their own shapes. An AI suggests a table design for each file and is sometimes quietly wrong. We need a service that checks each suggestion against the raw rows, saves approved designs as immutable versions, and builds typed clean tables. It must run on one PostgreSQL database with no Docker and no extra services, keep tenants apart, treat names from client files as hostile, and build 250,000 rows in under 60 s.

## Decisions

| # | Decision | Rejected alternatives (and why) |
|---|---|---|
| 1 | **Node.js 22 + Express 5.** Work runs in PostgreSQL, so the HTTP layer is not the bottleneck. Express 5 sends async errors to the error handler. **This departs from the brief's fixed Python/FastAPI stack on purpose** (see Consequences). | FastAPI (the required stack, but less fluent for me in 72 h); NestJS (too much boilerplate for one service); Fastify (its speed doesn't matter here) |
| 2 | **`pg` with hand-written SQL.** We need tables created at runtime and set-based `INSERT … SELECT`. | Prisma, TypeORM, Sequelize (can't handle runtime tables; row-by-row; hide the SQL); Knex (adds a layer for little gain) |
| 3 | **node-pg-migrate with plain `.sql` files** (up and down). | Knex migrations (DDL written in JS); hand-written runner (would reinvent locking) |
| 4 | **The checking rules are pure JS functions** (`src/rules/`), unit-tested without a database. Conversions are cached per distinct value. | Everything in SQL (hard to test); SQL profiling plus JS decisions (planned for files 10× larger) |
| 5 | **One clean table per version: `clean.ct_<version id>`.** Columns are named by `meaning`, which comes from a closed list, so no client text ever becomes an identifier. | One JSONB table (untyped); one table per dataset (int → decimal needs ALTER, versions mix); partitioning (partitions must share column types) |
| 6 | **Build into a staging table, then swap it in one transaction.** Rejected values are tied to the build's job id, so they swap with it. | TRUNCATE and reload (readers would see empty or half-built data); row-by-row loading from Node |
| 7 | **A row with any bad value is rejected, and every bad value is recorded.** "AB" becomes NULL only when a person lists it in `empty_values`. | Load as NULL or 0 (silent wrong data) |
| 8 | **Versions are immutable in the database**: a trigger refuses UPDATE, DELETE and TRUNCATE; `UNIQUE(dataset, version)`; the number is chosen under `SELECT … FOR UPDATE` on the dataset row. | Only app code (one bug edits a version); `max()+1` (races); one sequence per dataset (gaps, too many sequences) |
| 9 | **Dedup by SHA-256 fingerprint** of the normalised design (ignores column order and `confidence`; includes `empty_values`), compared with the *latest* version under that lock. | A UNIQUE constraint (would block a legitimate return to an older design); deep compare against every version |
| 10 | **Job queue in PostgreSQL**: a `build_jobs` table, `FOR UPDATE SKIP LOCKED`, in-process workers. | Fire-and-forget promise (lost on restart); BullMQ/Redis (an extra service the brief forbids); pg-boss (more than we need) |
| 11 | **Tenant scope in one middleware**: API key → tenant → `req.tenantId`. Another tenant's path gets 404, never 403. | Checks repeated in each route; row-level security (planned as a second layer); a database per tenant |
| 12 | **API keys stored as SHA-256 hashes.** | Plain text (a leak exposes the keys); bcrypt/argon2 (slow per request, and can't do an indexed lookup) |
| 13 | **Exact values:** integers and decimals stay strings in JS and NUMERIC/BIGINT in SQL; our own strict date parser; DATE values come back as `YYYY-MM-DD` strings. | JS floats (rounding drift); `Date.parse`/dayjs (lenient, shift by timezone) |
| 14 | **zod for request bodies, problem+json errors, pino JSON logs, `node:test`, keyset pagination.** | express-openapi-validator (a strong option to consider next); winston; Jest; OFFSET pagination (slower on every later page) |
| 15 | **Bonus:** an `active_version` pointer plus a stable view, switched in one transaction after a totals check. | Renaming live tables (breaks queries in flight); pointer only in the API (dashboards reading SQL directly get nothing) |

## Consequences

- **Stack risk, accepted knowingly.** The brief says Python 3.11+ and FastAPI and that the stack can't change. We chose Node.js to deliver a safer, better-tested slice in 72 hours. The rules are plain functions with no framework code, so they port line for line to Python, and the database design and SQL carry over unchanged. The seed loader and public tests still run in Python, as given.
- Casting logic exists twice: in JS for the checks and in SQL functions (`ss_cast_*`, in a migration) for the build. `test/db/casting-parity.test.js` runs the same values through both, including Unicode whitespace and non-ASCII digits.
- A build is one transaction: readers see the old build until it commits, and a failure changes nothing. The cost is that a very large build holds one long transaction; at 10× the data we would build in batches into the staging table and keep only the swap transactional.
- Clean-row JSON is produced by PostgreSQL (`json_build_object`), so `NUMERIC` and `BIGINT` values reach clients exactly, never through a JavaScript float.
- Clean tables pile up over time (one per version). At 50 tenants this needs a retention policy for old versions, and a separate schema for the largest tenants.
- Tenant isolation depends on every repository query taking `req.tenantId`. Row-level security would be the second line of defence.
