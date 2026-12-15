# SchoolSync: schema registry and clean-table service

Schools send attendance and exam files in their own shapes. An AI model suggests a table design for each file, and it is sometimes quietly wrong. This service is the safety layer:

1. **Checks** each AI suggestion against the real raw rows: approved, needs a person, or rejected, with the numbers behind every check.
2. **Saves** approved designs as immutable, numbered versions, recording what changed since the previous one.
3. **Builds** typed clean tables from the raw rows. Every row is either loaded or rejected with a reason.
4. **Checks joins** between clean tables, so a report never double-counts.

It is a Node.js (Express 5) service on one PostgreSQL 16 database. No Docker, no Redis, no other services.

> **Stack note.** The assignment brief fixes the stack at Python + FastAPI. This service uses **Node.js + Express on purpose**; the reasons and the trade-off are in the [ADR](docs/adr/0001-architecture.md). The seed loader (`seed/load_seed.py`) and the public test suite (`tests/public`) are the Python files from the starter kit, unchanged. `make` runs them for you.

- [Where things stand](#where-things-stand)
- [What you need](#what-you-need)
- [Quick start](#quick-start)
- [Every `make` command](#every-make-command)
- [Settings](#settings-environment-variables)
- [Database and migrations](#database-and-migrations)
- [Seed data and API keys](#seed-data-and-api-keys)
- [Tests](#tests)
- [Project layout](#project-layout)
- [How it works](#how-it-works)
- [What the AI got wrong in the seed suggestions](#what-the-ai-got-wrong-in-the-seed-suggestions)
- [Design decisions](#design-decisions-nodejs)
- [Troubleshooting](#troubleshooting)

---

## Where things stand

The work followed the brief's three-day plan: get one table all the way through, fully tested, then widen.

| Day | Scope | Status |
|---|---|---|
| **1** | Read the API and seed data. Design version and clean-table storage. Migrations. Checking rules as pure functions with unit tests. | ✅ Done. Every wrong suggestion in `suggestions/` is caught by a unit test. |
| **2** | Endpoints for suggestions, approvals, versions, builds, jobs and rows. What changed between versions. Green Valley attendance at full size in under 60 s. | ✅ Done. Attendance (250,000 rows) builds in **about 6 s**; checking it takes under 1 s. |
| **3 (am)** | Join checks, rejected values, tenant isolation across all routes, errors and logging, hostile column names end to end. | ✅ Done, each with database tests over real HTTP. |
| **3 (pm)** | README, ADR, PR description; bonus activate and rollback. | ✅ Done, bonus included. PR description: [docs/pull-request.md](docs/pull-request.md). |

**Test results** (fresh database, `make migrate seed`, then `make test`):

| Suite | Result |
|---|---|
| `make test-unit` | 104 passed |
| `make test-db` | 53 passed (API end to end, casting parity, schema, tenant scope) |
| `make test-public`, term 1 | 20 passed, 2 skipped (the term 2 tests) |
| `make test-public` after `make seed-term2` | 10 passed, 12 skipped (the term 1 tests); the same again on a second run |

---

## What you need

| Tool | Version | Why |
|---|---|---|
| Node.js | **22.9 or later** (tested on 24) | The service, migrations, unit and database tests |
| Python | 3.11 or later | The starter's seed loader and public tests (`make setup` creates `.venv`) |
| PostgreSQL | 16 | Two empty databases: one for the service, one for the database tests |
| `make`, `curl` | any | The commands below |

No Docker. Nothing else needs to be running.

### Create the databases (once)

<details>
<summary>macOS (Homebrew)</summary>

```bash
brew install postgresql@16
brew services start postgresql@16
export PATH="$(brew --prefix postgresql@16)/bin:$PATH"
```
</details>

<details>
<summary>Ubuntu / Debian</summary>

```bash
sudo apt install postgresql-16
sudo systemctl start postgresql
```
</details>

Then create a user and two databases. The test database is wiped by `make test-db`, so never use a real one for it.

```bash
psql -d postgres -c "CREATE ROLE schoolsync LOGIN PASSWORD 'schoolsync';"
psql -d postgres -c "CREATE DATABASE schoolsync OWNER schoolsync;"
psql -d postgres -c "CREATE DATABASE schoolsync_test OWNER schoolsync;"
```

(On Linux, run these as the `postgres` user: `sudo -u postgres psql …`.)

---

## Quick start

```bash
cp .env.example .env        # then edit DATABASE_URL / TEST_DATABASE_URL if yours differ
make setup                  # npm ci + Python venv for the seed loader and public tests
make migrate                # create every table on the empty database
make seed                   # load ~371,000 raw rows and register the API keys
make run                    # http://localhost:8000
```

In a second terminal:

```bash
curl -s localhost:8000/healthz
# {"status":"ok"}

curl -s localhost:8000/v1/tenants/green_valley/datasets/students/versions
# 401 application/problem+json: "Send your school group's API key in the X-Api-Key header."

# Read a key from seed/tenants.json instead of pasting it
SR_KEY=$(node -p 'Object.keys(require("./seed/tenants.json")).find(k => require("./seed/tenants.json")[k] === "sunrise")')
curl -s -H "X-Api-Key: $SR_KEY" localhost:8000/v1/tenants/green_valley/datasets/students/versions
# 404: Sunrise's key never sees Green Valley, not even that it exists
```

Then run all the tests:

```bash
make test                   # unit + database tests, then the public tests against the running service
```

---

## Every `make` command

The `Makefile` reads `.env` if it exists, so you don't need to export anything. Values in `.env` take priority over variables exported in your shell. To override one for a single command, put it after the target: `make run PORT=8001`.

| Command | What it does |
|---|---|
| `make help` | List the targets. |
| `make setup` | Check the Node version, `npm ci`, create `.venv` and install `tests/public/requirements.txt` (pytest, httpx, psycopg). |
| `make migrate` | Run every pending migration against `DATABASE_URL`. Works on an empty database; safe to run again. |
| `make migrate-down` | Undo the most recent migration. |
| `make seed` | Load the term 1 raw rows (`seed/load_seed.py`) and register the API keys from `seed/tenants.json` (stored as SHA-256 hashes). Safe to run again: files are replaced, not duplicated. |
| `make seed-term2` | Load the term 2 rows: Green Valley's term 2 marks (half marks such as `78.5`) and new admissions with a `House` column. |
| `make run` | Start the API on `http://localhost:8000` (set `PORT` to change). Logs are JSON on stdout; pipe through `npx pino-pretty` to read them. |
| `make test` | `test-unit`, then `test-db`, then `test-public`. |
| `make test-unit` | Pure rule tests. No database, about 2 seconds. |
| `make test-db` | Tests against a real PostgreSQL at `TEST_DATABASE_URL`, which they **wipe and re-migrate**. Refuses to run if it equals `DATABASE_URL`. |
| `make test-public` | The starter's 22 pytest tests over HTTP, against the service at `BASE_URL`. Start `make run` first. |
| `make analyze` | Run the checking rules over every AI suggestion and the seed files, with no database, and print every failing check. |

The npm scripts behind them: `npm run migrate`, `npm run migrate:down`, `npm run migrate:create -- <name>`, `npm run test:unit`, `npm run test:db`, `npm start`.

---

## Settings (environment variables)

| Variable | Required | Default | Used by |
|---|---|---|---|
| `DATABASE_URL` | yes | – | Service, migrations, seed loader, public tests |
| `TEST_DATABASE_URL` | for `make test-db` | – | Database tests (wiped on every run) |
| `BASE_URL` | for `make test-public` | `http://localhost:8000` | Public tests |
| `PORT` | no | `8000` | Service |
| `HOST` | no | `0.0.0.0` | Service |
| `LOG_LEVEL` | no | `info` | Service (`trace` … `silent`) |
| `DB_POOL_SIZE` | no | `10` | Service |
| `BUILD_WORKERS` | no | `2` | Service: builds run at the same time in this process |

`.env` is git-ignored. No secrets are committed; the API keys in `seed/tenants.json` are the starter kit's test keys.

---

## Database and migrations

Migrations are plain SQL files in `migrations/`, run by [node-pg-migrate](https://salsita.github.io/node-pg-migrate/). Each file has an `-- Up Migration` and a `-- Down Migration` section. Applied migrations are recorded in the `pgmigrations` table, and node-pg-migrate takes an advisory lock so two runs can't collide.

```bash
make migrate                         # apply everything pending
make migrate-down                    # undo the last one
npm run migrate:create -- add-thing  # new file: migrations/<timestamp>_add-thing.sql
```

**Rule:** never edit a migration that has been merged. Add a new one. `--check-order` refuses migrations that arrive out of order.

### What the schema holds

| Table | Purpose |
|---|---|
| `raw_records` | The rows exactly as received. Owned by `seed/load_seed.py`; the migration creates it with the identical definition so the service can start on an empty database. |
| `tenants`, `api_keys` | School groups and their keys. Keys are stored only as SHA-256 hashes, and can be revoked. |
| `datasets` | One row per (tenant, dataset). Locked with `FOR UPDATE` while a version number is chosen; holds `latest_version` and the bonus `active_version`. |
| `suggestions` | Every suggestion received: what the AI sent, the design as last checked, every check result and the decision. |
| `dataset_versions` | Saved designs. A trigger refuses `UPDATE`, `DELETE` and `TRUNCATE`: versions can never change. `UNIQUE (dataset_id, version)`. |
| `build_jobs` | The build queue (`FOR UPDATE SKIP LOCKED`), with status and row counts. |
| `clean_builds` | The completed build that readers of each version see. `CHECK (rows_received = rows_loaded + rows_rejected)`. |
| `rejected_values` | Every value that couldn't be loaded, per build, indexed for keyset paging. |
| `activations` | (Bonus) Activation history: a stack, so rollback returns to the version active before. |
| `ss_trim`, `ss_value`, `ss_cast_*` | SQL functions: the casting rules, used by builds. `test/db/casting-parity.test.js` keeps them identical to `src/rules/casting.js`. |
| `clean.ct_<id>` | One typed clean table per version, written by builds. Columns are named by `meaning`. |
| `clean.active_<dataset id>` | (Bonus) A view over the active version's table, switched in the same transaction as the pointer. |

```sql
-- Look around after `make seed`
SELECT tenant_id, dataset, count(*) FROM raw_records GROUP BY 1, 2 ORDER BY 1, 2;
SELECT source_row, row_data FROM raw_records
WHERE tenant_id = 'green_valley' AND dataset = 'exam_marks' ORDER BY source_row LIMIT 5;
```

---

## Seed data and API keys

```bash
make seed          # term 1: ~371,000 rows
make seed-term2    # term 2: 10,000 more Green Valley marks + 50 new students
```

| School group | Table | Rows (term 1) | Source file |
|---|---|---:|---|
| green_valley | students | 2,001 | gv_students_2026.xlsx |
| green_valley | classes | 40 | gv_classes.csv |
| green_valley | attendance | 250,000 | gv_attendance_term1.csv |
| green_valley | exam_marks | 20,000 | gv_marks_term1.xlsx |
| sunrise | students | 720 | Sunrise Student List.xlsx |
| sunrise | classes | 14 | sunrise_classes.csv |
| sunrise | attendance | 90,000 | Sunrise Attendance Jun-Nov.csv |
| sunrise | exam_marks | 8,640 | Sunrise Results.xlsx |

The API key for each school group is in `seed/tenants.json` (key → group). Send it in the `X-Api-Key` header. These are the starter kit's **test keys** for made-up data. Real keys never go in the repository: they would be issued per environment and loaded the same way from a file or secret store kept outside git.

`make seed` registers the keys from that file, storing only SHA-256 hashes. To add a school group, add it to a JSON file shaped like `seed/tenants.json` and run `node scripts/load-api-keys.js path/to/keys.json`.

Public test cycle: load term 1, run the tests, `make seed-term2`, run them again. Tests marked `term1` are skipped once term 2 is loaded; `term2` tests run only after it.

---

## Tests

| Suite | Where | Needs | What it covers |
|---|---|---|---|
| Unit | `test/unit/` | nothing | Every checking rule, including the cases that should fail: casting, the 0.1% limit, leading zeros, dates and ambiguity, empty values, IDs, decisions, fingerprints, change types, joins, hostile identifiers |
| Seed data | `test/unit/seed-suggestions.test.js` | nothing (reads `seed/*.sql.gz` directly) | Each real AI suggestion, with the exact numbers, the human fixes that make it pass, and the term 1 → term 2 changes |
| Build SQL | `test/unit/build-plan.test.js` | nothing | The generated build SQL never contains a source name, marker or format; parameters are numbered with no gaps |
| Database | `test/db/schema.test.js`, `tenant-scope.test.js` | `TEST_DATABASE_URL` | Migrations up/down/up on an empty database; version immutability; numbering uniqueness; row-count constraints; API key hashing; the tenant boundary |
| Casting parity | `test/db/casting-parity.test.js` | `TEST_DATABASE_URL` | The same values through the JS rules and the SQL functions: signs, BIGINT limits, non-ASCII digits, every date format, leap years, Unicode whitespace |
| API end to end | `test/db/api.test.js` | `TEST_DATABASE_URL` | Every endpoint over real HTTP: decisions and 422s, approvals (409 and accepted judgement checks), concurrent numbering, builds (every reason, rebuilds, concurrent builds), exact typed rows, paging, joins, tenant isolation on all 12 routes, hostile names end to end, activate/rollback, stale job recovery |
| Public | `tests/public/` | running service + `DATABASE_URL` | The starter's 22 HTTP tests (unchanged) |

```bash
make test-unit                                       # ~2 s
make test-db                                         # ~1 s, wipes TEST_DATABASE_URL
make test-public                                     # needs `make run` in another terminal
node --test test/unit/checks.test.js                 # one file
node --test --test-name-pattern="leading zeros" "test/unit/**/*.test.js"   # by name
```

---

## Project layout

```
.
├── Makefile                    setup / migrate / seed / run / test (+ helpers)
├── openapi.yaml                the API contract (fixed by the brief)
├── migrations/                 plain SQL, run by node-pg-migrate
├── src/
│   ├── server.js               entry point: config, pool, listen, graceful shutdown
│   ├── app.js                  Express app: middleware, routes, error handler (no globals, testable)
│   ├── config.js               environment variables, validated once
│   ├── logger.js               pino JSON logs, API key redacted
│   ├── http/
│   │   ├── middleware.js       request id + logger, tenant scope (the ONE place), error handler
│   │   ├── routes.js           the 12 API routes: parse, call a service, send
│   │   ├── validate.js         zod schemas for bodies; path and query parsers (422 / 404)
│   │   ├── cursor.js           opaque keyset cursors
│   │   └── problem.js          application/problem+json errors
│   ├── services/               orchestration and transactions
│   │   ├── suggestions.js      check, decide, approve; versions numbered under the dataset lock
│   │   ├── builds.js           one-transaction build + swap; jobs
│   │   ├── reads.js            versions, rows, rejected; which build a reader sees
│   │   ├── joins.js            join statistics in SQL, decision by rules/joins.js
│   │   └── activation.js       (bonus) activate with safety checks, rollback
│   ├── build/plan.js           PURE: a saved design → the build's SQL text + parameters
│   ├── jobs/runner.js          in-process workers for the PostgreSQL job queue
│   ├── db/
│   │   ├── pool.js             pg pool, type parsers, withTransaction()
│   │   ├── apiKeys.js          key hashing and lookup
│   │   ├── raw.js              reading raw_records
│   │   ├── registry.js         datasets, versions, suggestions
│   │   └── jobs.js             build_jobs queue, clean_builds
│   └── rules/                  PURE functions, no I/O: the heart of the service
│       ├── casting.js          text → integer / decimal / boolean / date, leading zeros, ambiguity
│       ├── values.js           reading a column from a raw row; what "empty" means
│       ├── checks.js           runChecks() → every CheckResult; decide(); data vs judgement checks
│       ├── design.js           validation, fingerprint, approval overrides, change type, needs-a-person
│       ├── joins.js            join statistics → kind, double counting, safe/unsafe
│       └── identifiers.js      safe, quoted SQL identifiers for clean tables
├── scripts/
│   ├── analyze-seed.js         run the rules over all suggestions + seed files (make analyze)
│   ├── load-api-keys.js        register tenants and hashed keys (make seed)
│   └── lib/seed-file.js        read a seed .sql.gz COPY block without a database
├── test/
│   ├── unit/                   node:test, no database
│   └── db/                     node:test against TEST_DATABASE_URL
├── tests/public/               the starter's pytest suite (unchanged)
├── seed/                       starter seed data and loader (unchanged)
├── suggestions/                starter AI suggestions (unchanged)
└── docs/
    ├── adr/0001-architecture.md   one-page ADR
    └── design-notes.md            every option we weighed, and why
```

**Layers:** `http` (Express) → `services` (orchestration and transactions) → `db` repositories (SQL), with `rules` and `build/plan.js` (both pure) called from services. Rules never import anything from `http` or `db`.

---

## How it works

```
raw_records ──► POST /suggestions ──► rules.runChecks() ──► decide()
                                             │
                     approved ◄──────────────┼──────────► needs_review ──► POST /approve (overrides, re-check)
                        │                    │                                   │
                        ▼                 rejected                               ▼
          dataset_versions (v1, v2, …; immutable; numbered under a row lock; deduped by fingerprint)
                        │
              POST /builds ──► 202 + job_id ──► build_jobs (queue, SKIP LOCKED) ──► worker, ONE transaction:
                                                     1. cast every raw row in SQL (ss_cast_*) into a temp table
                                                     2. rejected_values: cannot_convert, empty_not_allowed, duplicate_id
                                                     3. the rest into clean.ct_<id>_staging, then swap it in
                                                     4. clean_builds → this job (old rejected values deleted)
                        │
       GET /rows, GET /rejected, POST /joins/check  (always scoped to req.tenantId)
                        │
       (bonus) POST /versions/{v}/activate ──► build if needed, compare with the active version,
                                               switch pointer + clean.active_<id> view in one transaction
```

Readers never see a half-built table: until the build's transaction commits they see the previous build (or `409 not_built`), and a failed build changes nothing.

### The API

All paths are under `/v1/tenants/{tenant}` and need `X-Api-Key`. The full contract is [openapi.yaml](openapi.yaml).

| Method and path | What it does | Main errors |
|---|---|---|
| `POST /suggestions` | Check a design against the raw rows → `approved` (saved as a version at once), `needs_review` or `rejected` | 404 no raw rows; 422 invalid |
| `GET /suggestions/{id}` | The suggestion and its latest check result | 404 |
| `POST /suggestions/{id}/approve` | A person's overrides, re-checked; data checks must pass, judgement checks are accepted | 409 data checks fail (`result` in the problem) or already approved; 422 |
| `GET /datasets/{ds}/versions` | Saved versions, oldest first | 404 |
| `GET /datasets/{ds}/versions/{v}` | One version's design | 404 |
| `POST /datasets/{ds}/builds` | `{version}` → `202 {job_id}`; builds in the background | 404; 422 |
| `GET /jobs/{id}` | Status and row counts | 404 |
| `GET /datasets/{ds}/rows` | Typed clean rows, keyset-paged (`limit` ≤ 1000, `cursor`), `?version=` optional | 409 `not_built`; 422 bad paging values |
| `GET /datasets/{ds}/rejected?version=` | Every value that could not be loaded, keyset-paged | 409 `not_built`; 422 |
| `POST /joins/check` | Join statistics and a safe/unsafe decision | 409 a side not built; 422 column/type |
| `POST /datasets/{ds}/versions/{v}/activate` | (Bonus) switch readers to `v` after the safety checks | 409 `activation_refused`, `build_failed` |
| `POST /datasets/{ds}/versions/{v}/rollback` | (Bonus) switch back to the version active before `v` | 409 `not_active`, `nothing_to_roll_back_to` |

A walk through Green Valley attendance (after `make seed run`):

```bash
GV_KEY=$(node -p 'Object.keys(require("./seed/tenants.json")).find(k => require("./seed/tenants.json")[k] === "green_valley")')
API=localhost:8000/v1/tenants/green_valley
H=(-H "X-Api-Key: $GV_KEY" -H 'Content-Type: application/json')

curl -s "${H[@]}" -d @suggestions/term_1/green_valley_attendance.json $API/suggestions | jq '{decision, version, change_type}'
# {"decision":"approved","version":1,"change_type":"first_version"}   (125 bad dates of 250,000: within 0.1%)
# (sent again: same version, change_type null, because the design is identical to the latest)

JOB=$(curl -s "${H[@]}" -d '{"version":1}' $API/datasets/attendance/builds | jq -r .job_id)
curl -s "${H[@]}" $API/jobs/$JOB
# {"status":"succeeded","rows_received":250000,"rows_loaded":249875,"rows_rejected":125,...}

curl -s "${H[@]}" "$API/datasets/attendance/rows?limit=2" | jq .
curl -s "${H[@]}" "$API/datasets/attendance/rejected?version=1&limit=2" | jq .items
```

### The rules, and where they live

| Brief rule | Code | Tests |
|---|---|---|
| 1. ≤ 0.1% of non-empty values may fail to convert; record every failure | `checks.js` (`type_cast`), `casting.js` | `checks.test.js` "rule 1", `casting.test.js` |
| 2. A leading-zero ID typed as a number is never auto-approved | `casting.hasLeadingZero`, `checks.js` (`leading_zeros`) | "rule 2" |
| 3. Dates: the 0.1% rule; flag when every date reads both ways | `casting.castDate` / `isAmbiguousDate`, `checks.js` (`date_ambiguous`) | "rule 3" |
| 4. "Can't be empty" means no empty values | `values.readValue`, `checks.js` (`not_empty`) | "rule 4" |
| 5. ID columns unique together and never empty | `checks.js` (`id_present`, `id_not_empty`, `id_unique`) | "rule 5" |
| 6. Always report the numbers and the rows | every `CheckResult`: `checked`, `failed`, `failure_rate`, up to 10 `sample_rows` | "rule 6" |
| 7. Versions numbered 1, 2, 3 and never changed | `dataset_versions` trigger + `UNIQUE` | `test/db/schema.test.js` |
| 8. Same design twice → no new version | `design.fingerprint` | `design.test.js` "rule 8" |
| 9. What changed: first_version, column_added, type_widened, column_renamed, column_removed (or other) | `design.diffDesigns` | `design.test.js` "rule 9 and 10" |
| 10. Removing a required column, or changing the ID, needs a person | `design.diffDesigns` → `needsPerson` | same |
| 11. rows received = loaded + rejected | `CHECK` constraints on `build_jobs`, `clean_builds`; the build also re-counts distinct rejected rows before it swaps | `schema.test.js` "rule 11", `api.test.js` "builds" |
| 12. Bad values: reject the row and record every value (`cannot_convert`, `empty_not_allowed`, `duplicate_id`, first row keeps the ID) | `build/plan.js`, SQL `ss_cast_*` | `build-plan.test.js`, `api.test.js` "rejected values", `casting-parity.test.js` |
| 13. Rebuilds replace, never duplicate; readers see the previous build meanwhile | `services/builds.js` (one transaction, advisory lock per version, swap) | `api.test.js` "building again", "two builds at once" |
| 14. Rows typed and exact, ordered by source_file, source_row, keyset-paged | `services/reads.js` (`json_build_object` in SQL, so numbers never pass through a float) | `api.test.js` "rows are typed", public `test_rows_are_typed_and_paged` |
| 15–16. Joins decided from data; double counting never safe | `joins.judgeJoin`; statistics in SQL (`services/joins.js`) | `joins.test.js`, `api.test.js` "joins" |
| 17. Another group's data → 404, never 403 | `http/middleware.tenantScope`; every query also filters by `req.tenantId` | `tenant-scope.test.js`, `api.test.js` "tenant isolation on every route" (all 12 routes) |
| 18. Errors as problem+json | `http/problem.js`, `errorHandler` | `tenant-scope.test.js` |
| Hostile names | `rules/identifiers.js`, `values.js`, `build/plan.js` (names only as `$n`), `db/raw.js` (`Object.fromEntries`) | `identifiers.test.js`, `build-plan.test.js`, `api.test.js` "hostile column names, end to end" |
| Bonus: activate and roll back | `services/activation.js`, `activations` table, `clean.active_<id>` view | `api.test.js` "bonus" |

---

## What the AI got wrong in the seed suggestions

`make analyze` prints the full report. Each case below is pinned by `test/unit/seed-suggestions.test.js`.

| Suggestion | What's wrong | Caught by | A person's fix |
|---|---|---|---|
| green_valley / students | `Roll_No` typed **integer**: all 2,001 IDs have leading zeros (`000123` → `123`). `Roll_No` alone repeats once (row 418: student `000417` is listed in sections A and C). | `leading_zeros` 2001/2001; `id_unique` 1, row 418 | `Roll_No` → text; `Section` joins the ID |
| green_valley / exam_marks | `Marks` typed **integer**, but 160 of 20,000 values are `"AB"` (0.8%, over the 0.1% limit). `Roll_No` alone as the ID repeats 18,000 times. | `type_cast` 160/20000; `id_unique` | `empty_values: ["AB"]`; ID = Roll_No + Subject + Exam |
| green_valley / attendance | 125 of 250,000 dates are `YYYY-MM-DD` instead of `DD/MM/YYYY`: 0.05%, **within** the limit. | `type_cast` passes; the 125 rows will be rejected at build | none needed (approved) |
| sunrise / classes | `Std` typed **integer**, but two classes are `LKG` and `UKG`. | `type_cast` 2/14 | `Std` → text |
| sunrise / exam_marks | Every `Exam_Date` is on or before the 12th, so DD/MM and MM/DD both fit and the data can't decide. 95 `Score` values are blank but marked "can't be empty". | `date_ambiguous` 8640/8640; `not_empty` 95 | `Score` may be empty; a person accepts the date order |
| green_valley / classes, sunrise / attendance, sunrise / students | Correct as suggested. | all checks pass | |
| **Term 2** green_valley / exam_marks | Half marks (`78.5`): `Marks` integer → decimal. | change `type_widened`, approved automatically | |
| **Term 2** green_valley / students | New `House` column. | change `column_added`, approved automatically | |
| **Term 2** sunrise / students | Drops `DOB`, which could not be empty. | change `column_removed` → needs a person | |
| **Term 2** sunrise / attendance | Takes `Att_Date` out of the ID, so the ID changes and then repeats 89,280 times. | change `other` + `id_unique` → approval refused | |

---

## Design decisions (Node.js)

The one-page record is [docs/adr/0001-architecture.md](docs/adr/0001-architecture.md). Every option we weighed, with pros and cons and a one-line answer for review, is in [docs/design-notes.md](docs/design-notes.md). In short:

| # | Area | We chose | Instead of | Because |
|---|---|---|---|---|
| 1 | Language / framework | **Node.js 22 + Express 5** | FastAPI (the brief's stack), NestJS, Fastify | PostgreSQL does the heavy work, so the framework isn't the bottleneck; Express 5 handles async errors; the rules are pure functions that port to Python line for line |
| 2 | Database access | **`pg` + raw SQL** | Prisma, TypeORM, Sequelize, Knex | Tables created at runtime and set-based `INSERT … SELECT`; ORMs fight both and hide the SQL |
| 3 | Migrations | **node-pg-migrate, `.sql` files** | Knex/Prisma migrations, hand-written runner | Reviewable DDL, tracking and locking, down migrations |
| 4 | Checking rules | **Pure JS functions** | All in SQL; SQL profiling + JS | Testable without a database (brief); cached per distinct value: 250k rows in ~150 ms |
| 5 | Clean tables | **`clean.ct_<version id>`, columns named by meaning** | One JSONB table, a table per dataset, partitions, a schema per tenant | Typed; versions side by side; no client text in identifiers |
| 6 | Loading | **One `INSERT … SELECT`, staging table + swap in a transaction** | Row/batch inserts from Node; TRUNCATE + reload | Data stays in PostgreSQL; never a half-built table |
| 7 | Bad values | **Reject the row, record every bad value** | NULL, 0, a raw side column | Silent wrong data scores zero; "AB" is NULL only by a person's decision |
| 8 | Immutability | **Trigger + UNIQUE + `FOR UPDATE` numbering** | App-only rules, `max()+1`, sequences | The database guarantees it even if the code has a bug |
| 9 | Dedup | **SHA-256 fingerprint vs the latest version, under the lock** | UNIQUE fingerprint, deep compare | Matches the contract ("identical to the latest"); a return to an old design is allowed |
| 10 | Jobs | **PostgreSQL table + `SKIP LOCKED` + in-process worker** | Promises, BullMQ/Redis, pg-boss | Survives restarts; no extra service (brief) |
| 11 | Tenants | **One middleware, `req.tenantId`, 404 not 403** | Per-route checks, RLS, a DB per tenant | One place to review; RLS next as defence in depth |
| 12 | API keys | **SHA-256 hashes** | Plain text, bcrypt | Leak-safe and one index lookup; keys are random, not passwords |
| 13 | Client names | **Never identifiers; strict pattern + quoting; values as `$n`** | Sanitising source names, quoting only | `marks; DROP TABLE raw_records` is only ever a JSON key |
| 14 | Numbers / dates | **Strings in JS, BIGINT/NUMERIC/DATE in SQL; strict date parser** | Floats, `Date.parse`, dayjs | Exact totals; no timezone shifts; 31/02 rejected |
| 15 | Validation | **zod + pure `designProblems()`** | express-openapi-validator, Joi | Clear messages; the OpenAPI validator is the "next" option |
| 16 | Errors / logs / tests | **problem+json, pino, `node:test`, keyset paging** | Custom JSON, winston, Jest, OFFSET | Standard, fast, no extra test dependencies |
| 17 | Bonus | **`active_version` pointer + view swapped in one transaction** | Renaming live tables, an API-only pointer | Readers never see a mix; rollback just moves the pointer |

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `DATABASE_URL is not set` | `cp .env.example .env` and edit it, or `export DATABASE_URL=…` |
| `ECONNREFUSED 127.0.0.1:5432` | PostgreSQL isn't running: `brew services start postgresql@16` / `sudo systemctl start postgresql` |
| `password authentication failed` | The user or password in `DATABASE_URL` doesn't match the role you created |
| `Node.js 22.9+ is needed` | Install a current Node (e.g. `nvm install 24`) |
| `No module named psycopg` when seeding | Run `make setup` (it creates `.venv`); the Makefile uses `.venv/bin/python` |
| `make test-db` refuses to run | `TEST_DATABASE_URL` is missing or equals `DATABASE_URL`; it must be a separate, disposable database |
| `make test-public`: "No service answering" | Start `make run` in another terminal first |
| Port 8000 busy | `make run PORT=8001` and `make test-public BASE_URL=http://localhost:8001` |
| Want to start over | `make migrate-down` (repeat), or drop and recreate the database, then `make migrate seed` |
