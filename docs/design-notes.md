# Design notes: the options for each decision, and why we picked one

The brief limits the ADR to one page, so [docs/adr/0001-architecture.md](adr/0001-architecture.md) is the compact version. This file is the long version. For every decision it lists the options, what is good and bad about each, what we chose, and a one-line answer for the review call, where the question will be "why this and not that?".

Every decision has the same shape: the options, what we chose (✅), where it lives in the code, and **Say in the review**.

---

### 1. Language and framework

| Option | Good | Bad |
|---|---|---|
| **Node.js 22 + Express 5** ✅ | I know it well; huge ecosystem; small and easy to read | Few built-in conventions, so structure is up to us. **Not the brief's stack** |
| Python + FastAPI | The brief's required stack and the team's stack; Pydantic validation; auto docs | Less fluent for me under a 72-hour deadline |
| NestJS | Strong structure, dependency injection | Heavy for one small service; lots of boilerplate |
| Fastify | Faster routing, built-in schemas | Speed doesn't matter here: the time is spent in PostgreSQL |

**Why Express:** the slow work (checking and building tables) happens in SQL, not in HTTP handling. Express is simple, and Express 5 passes errors from async handlers to the error handler automatically, so there is no `try/catch` in every route.

**The honest trade-off:** the brief fixes the stack at Python 3.11+ and FastAPI, and its FAQ says the language can't change. Choosing Node.js is a deliberate, known risk. We reduce it in three ways:
- the rules in `src/rules/` are plain functions with no framework code, so they port line for line to Python;
- the database design and all of the SQL carry over unchanged;
- the seed loader and public tests are still the Python files we were given, run from the Makefile.

**Say in the review:** "The framework isn't the bottleneck; PostgreSQL is. I picked what I could deliver safely, and the rules are pure functions that port line for line to FastAPI."

---

### 2. How we talk to the database

| Option | Good | Bad |
|---|---|---|
| **node-postgres (`pg`) + raw SQL** ✅ | Full control; `INSERT … SELECT`; COPY; parameters for every value | We write the SQL ourselves |
| Prisma | Type-safe, nice developer experience | Can't handle tables created at runtime (one per version); hides SQL |
| TypeORM / Sequelize | Familiar ORM pattern | Row-by-row style; slow for 250k rows; hidden queries |
| Knex / Kysely | Query builder, safe composition | An extra layer for little gain in such a SQL-heavy service |

**Why `pg`:** our clean tables are created at runtime, with names known only at runtime, and the build must run as a single set-based SQL statement. ORMs fight both.
**In the code:** `src/db/`. `pool.js` also keeps PostgreSQL `DATE` values as `YYYY-MM-DD` strings and `NUMERIC` as strings.
**Say:** "An ORM would hide exactly the SQL that makes the 60-second target possible."

---

### 3. Migrations

| Option | Good | Bad |
|---|---|---|
| **node-pg-migrate with `.sql` files** ✅ | Plain DDL that's easy to review; tracks what has run; takes a lock; supports down migrations | One more dependency |
| Knex migrations | Mature | DDL written in JavaScript, which is harder to review |
| Prisma Migrate | Generates migrations automatically | Needs Prisma (rejected above) |
| Hand-written runner | No dependency | Reinventing locking and tracking; easy to get wrong |

**Why:** reviewers read SQL faster than JavaScript that generates SQL. `make migrate` works on an empty database, and `test/db/schema.test.js` proves up → down → up works.
**In the code:** `migrations/*.sql`, with `-- Up Migration` / `-- Down Migration` sections.

---

### 4. Where the checking rules run

| Option | Good | Bad |
|---|---|---|
| **Pure JavaScript functions, with rows read from the DB** ✅ | Unit-testable without a database (the brief requires this); clear code | All rows have to come into Node |
| Everything in SQL | Very fast, no data transfer | Hard to unit-test; logic spread across SQL strings |
| Hybrid: SQL builds a profile, JS decides | Fast and testable | More moving parts, so it comes later |

**Why:** the brief says "the checking rules are plain functions you can test without a database." Conversions are cached by distinct value: attendance has 250,000 rows but only a few hundred distinct dates and three statuses. Checking all 250,000 rows of Green Valley attendance takes about 150 ms in `make analyze`.
**In the code:** `src/rules/checks.js` (`runChecks`, `decide`), `casting.js`, `values.js`.
**Say:** "At 10× the data, I'd push the profiling (distinct values and counts) into SQL and keep the decisions in JavaScript."

---

### 5. Where the clean tables live

| Option | Good | Bad |
|---|---|---|
| **One table per version: `clean.ct_<version id>`** ✅ | Real column types; versions side by side; the name is never client text | Many tables over time |
| One big JSONB table | Simple, one table | Untyped, slow to aggregate; dashboards can't trust it |
| One table per dataset, with a `version` column | Fewer tables | A type change (int → decimal) needs `ALTER`, and versions get mixed |
| Schema per tenant | Strong isolation | Catalog bloat at 50 tenants × many versions |
| Partitioned table | Good for big data | Partitions must share column types, so int → decimal breaks it |

**Why:** rule 13 needs version 1 to stay readable after version 2 is built, and bonus rule 2 needs reads that never mix versions. Separate tables give both for free. `<version id>` is `dataset_versions.id`, a number we generate.
**Column names:** each clean column is named by its `meaning` (`student_id`, `marks`, …). That list is closed and defined in `openapi.yaml`, and the API returns rows keyed by meaning anyway. So we never need to turn a client's column name into an identifier, and we need no `column_map`.
**Say:** "For 50 tenants I'd add a retention policy for old versions, and move the biggest tenants to their own schema."

---

### 6. How the build loads rows

| Option | Good | Bad |
|---|---|---|
| **One `INSERT … SELECT` with SQL cast expressions** ✅ | Data never leaves PostgreSQL; 250k rows in seconds | Conversion logic exists in both JS and SQL |
| Row-by-row inserts from Node | Simple | 250k round trips: minutes, not seconds |
| Batch inserts from Node | Better | Still moves all the data twice |
| COPY from Node | Fast loading | The data still travels DB → Node → DB |

**Plus, how it becomes visible:**

| Option | Good | Bad |
|---|---|---|
| **Build into a staging table, then rename it in one transaction** ✅ | Nobody ever sees a half-built table | Needs twice the space while building |
| TRUNCATE and reload in place | Simple | Readers see empty or half-built data |

**Why:** the brief says to work on whole sets of rows in SQL and never show a half-built table. Rejected values are stored per build (`rejected_values.job_id`), and readers join through `clean_builds.job_id`. Switching that pointer in the same transaction swaps the rejected list together with the table.
**Say:** "A parity test runs the same values through the JS rules and the SQL casts so they can't drift apart."

---

### 7. What happens to a value that can't be converted

| Option | Good | Bad |
|---|---|---|
| **Reject the whole row and record every bad value** ✅ | Nothing wrong reaches dashboards; every row is accounted for | The row is missing until someone fixes it |
| Load the row with NULL | Keeps the row | Silent wrong data (the brief's biggest penalty) |
| Load it as 0 | Simple | Drags averages down, which is exactly the "AB" trap |
| Keep the raw text in a side column | Nothing is lost | Dashboards still read a wrong typed value |

**Why:** the brief scores "silent wrong data" as zero. Values a person explicitly marked as empty (such as "AB") are different: they load as NULL by decision, not by accident. The database refuses a build whose counts don't add up: `CHECK (rows_received = rows_loaded + rows_rejected)`.

---

### 8. Keeping versions immutable and numbered correctly

| Option | Good | Bad |
|---|---|---|
| **DB trigger blocks UPDATE/DELETE/TRUNCATE + unique constraints + row lock while numbering** ✅ | The database guarantees it even if the code has a bug | Slightly more SQL |
| Only "don't do that" in application code | Simple | One bug and a version gets edited |
| `SELECT max(version) + 1` | Easy | Two requests at once both create "version 3" |
| One sequence per dataset | No race | Hundreds of sequences, and gaps in the numbers |

**Why:** rule 7 says versions "can never be changed," so we enforce it where it can't be bypassed. The numbering lock is the `datasets` row (`SELECT … FOR UPDATE`): one row per tenant and dataset, which also holds `latest_version` and the bonus `active_version`.
**In the code:** `migrations/…_initial-schema.sql` (`refuse_change()` trigger); tested in `test/db/schema.test.js`.

---

### 9. "Same design twice doesn't create a new version"

| Option | Good | Bad |
|---|---|---|
| **SHA-256 fingerprint of the normalised design, compared with the latest version under the dataset lock** ✅ | One indexed lookup; safe under concurrent requests | Must decide carefully what counts as "design" |
| Fingerprint + UNIQUE constraint | The database enforces it | Wrong for this API: a return to an older design (v1 → v2 → v1's design) is a real new version, and a UNIQUE constraint would refuse it |
| Deep-compare with every old version | No hashing | Slow, and races between requests |
| No dedup check | — | Breaks rule 8 |

**Why:** the fingerprint ignores column order and the AI's `confidence` score. It includes `empty_values` (trimmed, de-duplicated, sorted), because marking "AB" as empty really is a different design. `format` only counts on date columns. `openapi.yaml` says "identical to the latest version", so we compare against the latest version, under the same lock that picks version numbers, which makes concurrent identical requests safe.
**In the code:** `src/rules/design.js` (`normalizeColumn`, `fingerprint`, `diffDesigns`).

---

### 10. Background build jobs

| Option | Good | Bad |
|---|---|---|
| **A PostgreSQL table + `FOR UPDATE SKIP LOCKED` + in-process workers** ✅ | Survives restarts; progress is visible; no extra service | We write about 60 lines ourselves |
| Fire-and-forget promise | Trivial | Lost on restart; no real job status |
| BullMQ + Redis | Feature-rich | Redis is an extra service, which the brief forbids |
| pg-boss (a queue library on PostgreSQL) | Allowed, mature | An extra dependency with its own schema; more than we need |

**Why:** the brief says that if you need a queue, build it on PostgreSQL. `build_jobs` has a `heartbeat_at` column, so a job left `running` by a crashed process can be found and retried.
**Say:** "In production I'd run separate worker processes on the same table, or use pg-boss or a managed queue like SQS."

---

### 11. Keeping school groups apart

| Option | Good | Bad |
|---|---|---|
| **One Express middleware: API key → tenant; every query takes `req.tenantId`** ✅ | One place to review; the URL value is never trusted | Relies on repositories always filtering by tenant |
| A manual check in every route | — | One forgotten route leaks data |
| PostgreSQL row-level security (RLS) | The database enforces it | Per-request session setup; harder with a connection pool |
| A database per tenant | Strongest isolation | Heavy to run at 50 tenants |

**Why:** the brief says to enforce it "in one place." A request for another group's data gets **404, not 403**, because a 403 confirms the data exists. The 404 for another group's path is byte-for-byte the same as for a group that doesn't exist (tested).
**In the code:** `src/http/middleware.js` (`tenantScope`); tested in `test/db/tenant-scope.test.js`.
**Say:** "Next step is RLS as a second layer of defence."

---

### 12. Storing API keys

| Option | Good | Bad |
|---|---|---|
| **SHA-256 hash** ✅ | A database leak doesn't expose keys; fast indexed lookup | — |
| Plain text | Simple | A leak exposes every key |
| bcrypt / argon2 | Best for passwords | Deliberately slow, so 100 ms+ per request; can't do an indexed lookup |

**Why:** API keys are long random strings, not human passwords, so a fast hash is safe. Slow hashing exists to protect weak passwords. Keys can be revoked (`revoked_at`), and the logger redacts the `X-Api-Key` header.
**In the code:** `src/db/apiKeys.js`, `scripts/load-api-keys.js` (run by `make seed`).

---

### 13. Names that come from client data (security)

| Option | Good | Bad |
|---|---|---|
| **No client text ever becomes an identifier: tables are named from our own ids, columns from the closed `meaning` list; every identifier is checked against `^[a-z_][a-z0-9_]{0,62}$` and quoted; every value, including source column names, is a `$n` parameter** ✅ | Three layers of protection; no name mapping to maintain | — |
| Sanitise source names to `[a-z0-9_]`, de-duplicate, quote | Readable physical names | Needs a `column_map`; collisions after sanitising (`Roll No` vs `roll_no`) |
| Quoting only | Usually safe | One missed spot is an injection |
| Using client names as-is | Readable | `marks; DROP TABLE raw_records` |

**Also:** JSON values are read with `Object.hasOwn`, so a column called `constructor` or `__proto__` can't reach JavaScript internals. Tenant and dataset names are limited by `CHECK` constraints in the database as well as by validation.
**Why:** an unsafe name caps the code review score at half. Defence in depth is cheap.
**In the code:** `src/rules/identifiers.js`, `src/rules/values.js`; hostile names tested in `test/unit/identifiers.test.js` and `test/db/tenant-scope.test.js`.

---

### 14. Numbers and dates

| Option | Good | Bad |
|---|---|---|
| **Keep integers and decimals as strings in JS, `BIGINT`/`NUMERIC` in PostgreSQL** ✅ | Exact; totals match | Can't do maths in JS (we don't need to) |
| JavaScript `number` (float) | Easy | Rounding drift, which breaks the bonus "totals must not change" check |

| Option | Good | Bad |
|---|---|---|
| **Our own strict date parser per format** ✅ | Rejects 31/02; detects ambiguous DD/MM vs MM/DD | We maintain it |
| `Date.parse` / `new Date()` | Built in | Guesses formats and shifts dates by timezone |
| dayjs / moment | Popular | Still lenient by default; another dependency |

Integers are range-checked against BIGINT (via `BigInt`), so a 30-digit "integer" is a conversion failure, not an overflow at build time. PostgreSQL `DATE` values stay as `"YYYY-MM-DD"` strings in Node, so they never shift by timezone.
**In the code:** `src/rules/casting.js`, `src/db/pool.js`.

---

### 15. Request validation

| Option | Good | Bad |
|---|---|---|
| **zod** ✅ | Clear error messages; parsed, typed output | The schema is written by hand next to `openapi.yaml` |
| express-openapi-validator | Validates straight from `openapi.yaml`, a single source of truth | Less control over error wording |
| Joi | Mature | No advantage over zod |

Rules a JSON schema can't express (two columns sharing a `source_name` or a `meaning`, a date without a valid `format`) are a pure function, `designProblems()` in `src/rules/design.js`, and unit-tested.
**Honest trade-off:** validating directly from `openapi.yaml` is a strong alternative. Mention it as "what I'd consider next."

---

### 16. Errors, logs and tests

| Area | Chose | Instead of | Because |
|---|---|---|---|
| Error format | `application/problem+json` | Custom JSON | Required by the brief; a standard format (RFC 9457) |
| Logger | **pino** | winston, `console.log` | JSON by default, fast, can redact the API-key header |
| Tests | **`node:test`** | Jest, Vitest | Built into Node, no dependencies, quick to start |
| Pagination | **Keyset** (`WHERE (source_file, source_row) > (…)`) | OFFSET | OFFSET gets slower page by page on 250k rows |

Every response carries `X-Request-Id`; every log line carries `req_id` and, once known, `tenant`. Unexpected errors return a 500 problem that quotes the request id and never a stack trace.

---

### 17. Bonus: switching versions without downtime

| Option | Good | Bad |
|---|---|---|
| **An `active_version` pointer + a stable view, replaced in one transaction** ✅ | All-or-nothing switch; readers never see a mix; rollback is just moving the pointer back | Briefly locks the view during the swap (readers wait, they don't fail) |
| Renaming live tables | Fast | Queries in flight can break |
| Pointer only in the API | No locks at all | External dashboards reading SQL directly don't benefit |

**Why:** the totals check runs first (every student's total marks must be the same), and only then does the transaction switch the view. The pointer is `datasets.active_version`, already in the first migration.

---

### 18. How the Day 2 and Day 3 pieces were built

| Area | Chose | Instead of | Because |
|---|---|---|---|
| Build | **One transaction**: temp table of casts → `rejected_values` → staging table → swap → `clean_builds` | Several transactions with a "building" flag | All-or-nothing for free; readers keep the old build until commit |
| Two builds of one version | **`pg_advisory_xact_lock` per version**, inside the build transaction | Refusing the second build; a unique "running" job | The second simply waits, then replaces the first's result: still exactly one copy |
| Rule 11 | **Re-count distinct rejected rows before the swap**, on top of the `CHECK` constraints | Trusting the arithmetic | A mismatch rolls the build back instead of publishing wrong numbers |
| Reading raw rows for checks | **Only the suggested keys**, read with `->>` (as the build does), ordered in SQL | `SELECT row_data` whole | Less data over the wire; checks and build read exactly the same text |
| Version numbering | **Checks outside the transaction; diff, dedup and numbering inside it, under the dataset lock** | Everything under the lock | The lock is held for milliseconds, not for the 1 s it takes to check 250k rows |
| Typed rows | **`json_build_object` in SQL** | Converting in Node | Decimals such as `12345678901234567890.25` stay exact; dates come out as `YYYY-MM-DD` whatever the server's settings |
| Paging | **Opaque base64url cursor** of the last key (`source_file`, `source_row`, `raw_id`), tagged with the listing it belongs to | OFFSET; exposing raw ids | Stable and fast on page 2,500; a cursor from `rows` is refused by `rejected` |
| Rejected order | **`COALESCE(column_name, '')`** in the index and the keyset | NULLs in a row comparison | A `duplicate_id` row (column NULL) still sorts and pages correctly |
| Job runner | **In-process workers, `kick()` on enqueue + a 2 s poll; heartbeat every 5 s; stale jobs re-queued (3 attempts)** | A separate worker process | No extra process to run for the brief; the same table works with separate workers later |
| Activation history | **A stack** (`activations`, rolled-back rows marked) | `previous_version` on the dataset only | Rollback after several activations still returns to the right version |
| Stable view name | **`clean.active_<datasets.id>`** | `clean.<tenant>__<dataset>` | Built only from our own id, like the tables; school names can't reach an identifier |

**Say:** "Everything a school sends stays a value: names go in as `$n` parameters, tables are named from our ids, and columns from the closed meaning list. The build SQL is generated by a pure function, and a unit test asserts that no client text appears in it."

---

## Assumptions we made where the brief is silent

| Topic | Assumption |
|---|---|
| Month names in `DD-Mon-YYYY` | Matched without regard to case (`Jul`, `JUL`, `jul`). Day and month are always two digits and the year four. |
| `empty_values` | Compared exactly (case-sensitive) after trimming both sides. |
| Decimal `100.` | Not a decimal (the contract says "digits with an optional fractional part"); `.5` is. |
| Integer range | Must fit BIGINT (−2⁶³ … 2⁶³−1), otherwise it fails to convert. |
| Ordering by `source_file` | Code-point order (`COLLATE "C"` in SQL, `<` in JS), so JS checks and SQL builds agree whatever the database's locale. |
| `date_ambiguous` when day = month | Counts as ambiguous (it is "also a valid date with day and month swapped"). |
| A dataset with raw rows but no saved version | `GET versions` returns an empty list; `GET rows` is `409 not_built`. |
| IDs when deduplicating at build time | Compared as trimmed text, exactly as the `id_unique` check does, so checks and builds agree (`0078` and `78` are different IDs). |
| Activation: "rows loaded by both" | Matched by `source_file` and `source_row` (raw ids change when a file is re-sent). |
| Rollback of a version that is not active | `409 not_active`; rolling back the first activation is `409 nothing_to_roll_back_to`. |
| Path values that cannot name anything (`/versions/abc`, a non-UUID job id) | `404`, like any other missing resource. Bad query or body values are `422`. |
| Leading zeros | Counted over every non-empty value, converted or not; a sign is allowed before the zero (`-01`). |
