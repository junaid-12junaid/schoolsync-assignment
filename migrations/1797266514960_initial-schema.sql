-- Up Migration

-- SchoolSync schema registry and clean-table service: every table the service needs.
-- Runs on an empty PostgreSQL 16 database (`make migrate`), before or after the seed is loaded.

-- ---------------------------------------------------------------------------------------------
-- raw_records is owned by seed/load_seed.py. We create it with the loader's exact definition (the
-- loader uses CREATE ... IF NOT EXISTS too) so the service can start on an empty database.
-- Its index (tenant_id, dataset, source_file, source_row) serves every read we make from it.
CREATE TABLE IF NOT EXISTS raw_records (
    id           BIGSERIAL PRIMARY KEY,
    tenant_id    TEXT        NOT NULL,
    dataset      TEXT        NOT NULL,
    source_file  TEXT        NOT NULL,
    source_row   INTEGER     NOT NULL,
    row_data     JSONB       NOT NULL,
    received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS raw_records_tenant_dataset_idx
    ON raw_records (tenant_id, dataset, source_file, source_row);

-- ---------------------------------------------------------------------------------------------
-- School groups and their API keys. Keys are stored only as SHA-256 hashes: a database leak does
-- not reveal a usable key, and lookup stays one index probe per request.
CREATE TABLE tenants (
    tenant_id   TEXT        PRIMARY KEY CHECK (tenant_id ~ '^[a-z][a-z0-9_]{0,62}$'),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
    key_hash    BYTEA       PRIMARY KEY CHECK (octet_length(key_hash) = 32),
    tenant_id   TEXT        NOT NULL REFERENCES tenants (tenant_id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at  TIMESTAMPTZ
);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id);

-- ---------------------------------------------------------------------------------------------
-- One row per (school group, dataset) that has a saved design. It is the lock taken while a new
-- version number is chosen (SELECT ... FOR UPDATE), and it holds the bonus "active version" pointer.
CREATE TABLE datasets (
    id              BIGSERIAL   PRIMARY KEY,
    tenant_id       TEXT        NOT NULL REFERENCES tenants (tenant_id),
    dataset         TEXT        NOT NULL CHECK (dataset ~ '^[a-z][a-z0-9_]{0,62}$'),
    latest_version  INTEGER     NOT NULL DEFAULT 0 CHECK (latest_version >= 0),
    active_version  INTEGER     CHECK (active_version > 0 AND active_version <= latest_version),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, dataset)
);

-- ---------------------------------------------------------------------------------------------
-- Every suggestion received, with the design as checked (after any person's overrides) and the
-- full check results, so GET /suggestions/{id} and approvals can replay the decision.
CREATE TABLE suggestions (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       TEXT        NOT NULL REFERENCES tenants (tenant_id),
    dataset         TEXT        NOT NULL CHECK (dataset ~ '^[a-z][a-z0-9_]{0,62}$'),
    submitted       JSONB       NOT NULL,             -- columns exactly as the AI suggested them
    columns         JSONB       NOT NULL,             -- the design as last checked
    decision        TEXT        NOT NULL CHECK (decision IN ('approved', 'needs_review', 'rejected')),
    checks          JSONB       NOT NULL,
    change_type     TEXT        CHECK (change_type IN ('first_version', 'column_added', 'column_removed',
                                                      'column_renamed', 'type_widened', 'other')),
    version         INTEGER,                          -- set once approved
    approved_by     TEXT,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((decision = 'approved') = (version IS NOT NULL))
);
CREATE INDEX suggestions_tenant_dataset_idx ON suggestions (tenant_id, dataset, created_at);

-- ---------------------------------------------------------------------------------------------
-- Saved versions (brief rules 7-9). Numbered 1, 2, 3 per dataset and never changed: the trigger
-- below refuses UPDATE, DELETE and TRUNCATE, so even a bug in the service cannot edit a version.
-- `id` is our own number and the only thing a clean table's name is built from (clean.ct_<id>).
CREATE TABLE dataset_versions (
    id              BIGSERIAL   PRIMARY KEY,
    dataset_id      BIGINT      NOT NULL REFERENCES datasets (id),
    version         INTEGER     NOT NULL CHECK (version > 0),
    columns         JSONB       NOT NULL CHECK (jsonb_typeof(columns) = 'array' AND jsonb_array_length(columns) > 0),
    fingerprint     TEXT        NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    change_type     TEXT        NOT NULL CHECK (change_type IN ('first_version', 'column_added', 'column_removed',
                                                               'column_renamed', 'type_widened', 'other')),
    suggestion_id   UUID        NOT NULL REFERENCES suggestions (id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, version),
    CHECK ((version = 1) = (change_type = 'first_version'))
);
-- "Same design twice" is answered by comparing with the latest version's fingerprint under the
-- dataset lock, not by a UNIQUE constraint: going back to an older design is a legitimate new version.
CREATE INDEX dataset_versions_fingerprint_idx ON dataset_versions (dataset_id, fingerprint);

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% rows can never be changed (% refused)', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER dataset_versions_immutable
    BEFORE UPDATE OR DELETE ON dataset_versions
    FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER dataset_versions_no_truncate
    BEFORE TRUNCATE ON dataset_versions
    FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

-- ---------------------------------------------------------------------------------------------
-- Build jobs: a queue in PostgreSQL. Workers claim the oldest queued job with
-- FOR UPDATE SKIP LOCKED, so two workers never take the same job and a restart loses nothing.
CREATE TABLE build_jobs (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       TEXT        NOT NULL REFERENCES tenants (tenant_id),
    version_id      BIGINT      NOT NULL REFERENCES dataset_versions (id),
    status          TEXT        NOT NULL DEFAULT 'queued'
                                CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    rows_received   BIGINT,
    rows_loaded     BIGINT,
    rows_rejected   BIGINT,
    error           TEXT,
    attempts        INTEGER     NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    heartbeat_at    TIMESTAMPTZ,
    finished_at     TIMESTAMPTZ,
    CHECK (status <> 'succeeded' OR rows_received = rows_loaded + rows_rejected)
);
CREATE INDEX build_jobs_queued_idx ON build_jobs (created_at) WHERE status = 'queued';
CREATE INDEX build_jobs_running_idx ON build_jobs (heartbeat_at) WHERE status = 'running';

-- ---------------------------------------------------------------------------------------------
-- The completed build each version's readers see. A rebuild writes a staging table and new
-- rejected values, then swaps both in by updating this row inside one transaction.
-- Rule 11 (rows received = loaded + rejected) is enforced by the database itself.
CREATE TABLE clean_builds (
    version_id      BIGINT      PRIMARY KEY REFERENCES dataset_versions (id),
    job_id          UUID        NOT NULL UNIQUE REFERENCES build_jobs (id),
    rows_received   BIGINT      NOT NULL,
    rows_loaded     BIGINT      NOT NULL,
    rows_rejected   BIGINT      NOT NULL,
    built_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (rows_received = rows_loaded + rows_rejected)
);

-- Every value that could not be loaded, per build. Readers join through clean_builds.job_id, so
-- they only ever see the rejected values of the build that is currently swapped in.
CREATE TABLE rejected_values (
    id              BIGSERIAL   PRIMARY KEY,
    job_id          UUID        NOT NULL REFERENCES build_jobs (id) ON DELETE CASCADE,
    raw_id          BIGINT      NOT NULL,
    source_file     TEXT        NOT NULL,
    source_row      INTEGER     NOT NULL,
    column_name     TEXT,                              -- source column; NULL for duplicate_id
    value           TEXT,
    reason          TEXT        NOT NULL CHECK (reason IN ('cannot_convert', 'empty_not_allowed', 'duplicate_id')),
    CHECK ((reason = 'duplicate_id') = (column_name IS NULL))
);
-- Keyset pagination in the order the API promises: source_file, source_row, column.
CREATE INDEX rejected_values_page_idx
    ON rejected_values (job_id, source_file COLLATE "C", source_row, column_name COLLATE "C", id);

-- Clean tables live in their own schema, one table per version: clean.ct_<dataset_versions.id>.
CREATE SCHEMA IF NOT EXISTS clean;


-- Down Migration

DROP SCHEMA IF EXISTS clean CASCADE;
DROP TABLE IF EXISTS rejected_values;
DROP TABLE IF EXISTS clean_builds;
DROP TABLE IF EXISTS build_jobs;
DROP TABLE IF EXISTS dataset_versions;
DROP FUNCTION IF EXISTS refuse_change();
DROP TABLE IF EXISTS suggestions;
DROP TABLE IF EXISTS datasets;
DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS tenants;
-- raw_records belongs to the seed loader and is left in place.
