# SchoolSync: the full API (Days 2 and 3), with activate and rollback

## What this adds

Day 1 delivered the schema, the checking rules (pure functions) and the tenant boundary. This change adds every endpoint in `openapi.yaml`, built on that base:

- **Suggestions and approvals.** Checks run against the real raw rows. The decision, what changed, and the version number are worked out in one transaction under the dataset lock. Identical designs reuse the latest version. An approval re-runs the checks: data checks must pass (otherwise `409`, with the new result in the problem body), and judgement checks are accepted.
- **Builds.** A PostgreSQL job queue (`SKIP LOCKED`) with in-process workers, a heartbeat, and recovery for jobs left running by a stopped worker. Each build is **one transaction**: cast every row in SQL, record every bad value, load the rest into a staging table, swap it in. Readers see the previous build until the commit; a failure changes nothing.
- **Reads.** Typed, exact rows: the JSON is made by PostgreSQL, so decimals never pass through a float. Rows and rejected values are keyset-paged.
- **Join checks.** Statistics are computed in SQL; the decision comes from the pure `judgeJoin` rule.
- **Bonus: activate and rollback.** Activation builds the version if needed, then refuses if a row the active version loaded would be rejected, or if any shared numeric total would change. The pointer and a stable view (`clean.active_<id>`) switch in one transaction. Rollback walks an activation stack.

## How to review it

1. `migrations/1797333832735_build-functions-and-activations.sql`: the casting rules as SQL functions, and the activation table.
2. `src/build/plan.js`: a pure function from a saved design to the build's SQL. No client text reaches the SQL; `test/unit/build-plan.test.js` asserts it.
3. `src/services/builds.js`: the transaction, the swap, and the rule 11 re-count.
4. `src/services/suggestions.js`: the lock and numbering.
5. `src/http/routes.js` and `validate.js`: thin handlers, with 422 and 404 decided before any SQL runs.

## Evidence

From a fresh database: `make migrate seed`, `make run`, `make test`.

| Suite | Result |
|---|---|
| Unit (`make test-unit`) | 104 passed |
| Database (`make test-db`) | 53 passed: the API end to end, JS↔SQL casting parity, schema, tenant scope |
| Public, term 1 | 20 passed, 2 skipped (term 2 tests) |
| Public, after `make seed-term2` | 10 passed, 12 skipped (term 1 tests); same on a second run |

- **Speed:** Green Valley attendance (250,000 rows) builds in about **6 s**, against the 60 s target. The checks run in under 1 s.
- **Counts:** 250,000 received, 249,875 loaded, 125 rejected (`YYYY-MM-DD` dates in a `DD/MM/YYYY` column).
- **Tenant isolation:** each of the 12 routes, called with another group's key, returns a 404 that is byte-for-byte the same as for a group that doesn't exist. A group's own path can't reach another group's suggestion, job, dataset or table.
- **Hostile names:** source columns named `Roll"; DROP TABLE raw_records; --`, `__proto__`, `constructor` and others are checked, built, read and reported exactly, and nothing else is touched.

## Decisions worth a second look

- **One transaction per build.** It is simple and all-or-nothing. At 10× the data I would batch the load into staging and keep only the swap transactional (see the ADR).
- **Duplicate IDs at build time are compared as trimmed text**, exactly like the `id_unique` check, so a suggestion's numbers and its build agree.
- **The stack is Node.js + Express instead of FastAPI.** This is deliberate and recorded in `docs/adr/0001-architecture.md`, with the mitigation: the rules are framework-free and port line for line.

## Not in this change

- Row-level security as a second tenant guard. Today every query filters by `req.tenantId`, enforced in one middleware and tested on all routes.
- A retention policy for old `clean.ct_<id>` tables.
- Validating requests straight from `openapi.yaml`. zod mirrors the contract by hand.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
