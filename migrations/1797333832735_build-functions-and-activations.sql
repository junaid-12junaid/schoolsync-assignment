-- Up Migration

-- Day 2/3: what the clean-table build, the read endpoints and the bonus activate/rollback need.

-- ---------------------------------------------------------------------------------------------
-- The casting rules (openapi.yaml, src/rules/casting.js) as SQL, so a build converts every row in
-- one set-based statement inside PostgreSQL. Each function returns NULL when the value does not
-- convert. test/db/casting-parity.test.js runs the same values through these and through the JS
-- rules, so the two sides cannot drift apart.

-- JavaScript's String.prototype.trim() removes this exact set of characters; btrim() alone would
-- only remove spaces, and the checks (JS) and the build (SQL) must agree on what a value is.
CREATE FUNCTION ss_trim(t text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT btrim(t, E' \t\n\r\u000B\f'
        || U&'\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
$$;

-- A column's value: trimmed, or NULL when it is missing, blank, or one of the column's empty_values.
CREATE FUNCTION ss_value(raw text, empty_values text[]) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN ss_trim(raw) = '' OR ss_trim(raw) = ANY (empty_values) THEN NULL ELSE ss_trim(raw) END
$$;

-- integer: optional sign then ASCII digits; must fit BIGINT. Nested CASE, so the numeric cast only
-- ever runs on text the pattern has already accepted (AND does not guarantee evaluation order).
CREATE FUNCTION ss_cast_integer(t text) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN t ~ '^[+-]?[0-9]+$' THEN
        CASE WHEN t::numeric BETWEEN -9223372036854775808 AND 9223372036854775807 THEN t::numeric::bigint END
    END
$$;

-- decimal: optional sign, digits with an optional fractional part, or a bare fractional part.
CREATE FUNCTION ss_cast_decimal(t text) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN t ~ '^[+-]?([0-9]+(\.[0-9]+)?|\.[0-9]+)$' THEN t::numeric END
$$;

-- boolean: y/yes/true/t/1 and n/no/false/f/0, any case.
CREATE FUNCTION ss_cast_boolean(t text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT CASE WHEN lower(t) IN ('y', 'yes', 'true', 't', '1') THEN true
                WHEN lower(t) IN ('n', 'no', 'false', 'f', '0') THEN false END
$$;

-- date: must match the format exactly (two-digit day and month, four-digit year) and be a real
-- calendar date. Month names (DD-Mon-YYYY) match without regard to case. Never raises.
CREATE FUNCTION ss_cast_date(t text, fmt text) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    m  text[];
    y  integer;
    mo integer;
    d  integer;
BEGIN
    IF fmt IN ('DD/MM/YYYY', 'MM/DD/YYYY') THEN
        m := regexp_match(t, '^([0-9]{2})/([0-9]{2})/([0-9]{4})$');
    ELSIF fmt IN ('DD-MM-YYYY', 'MM-DD-YYYY') THEN
        m := regexp_match(t, '^([0-9]{2})-([0-9]{2})-([0-9]{4})$');
    ELSIF fmt = 'YYYY-MM-DD' THEN
        m := regexp_match(t, '^([0-9]{4})-([0-9]{2})-([0-9]{2})$');
    ELSIF fmt = 'DD-Mon-YYYY' THEN
        m := regexp_match(t, '^([0-9]{2})-([A-Za-z]{3})-([0-9]{4})$');
    ELSE
        RETURN NULL;
    END IF;
    IF m IS NULL THEN
        RETURN NULL;
    END IF;

    IF fmt IN ('DD/MM/YYYY', 'DD-MM-YYYY') THEN
        d := m[1]::integer; mo := m[2]::integer; y := m[3]::integer;
    ELSIF fmt IN ('MM/DD/YYYY', 'MM-DD-YYYY') THEN
        mo := m[1]::integer; d := m[2]::integer; y := m[3]::integer;
    ELSIF fmt = 'YYYY-MM-DD' THEN
        y := m[1]::integer; mo := m[2]::integer; d := m[3]::integer;
    ELSE
        d := m[1]::integer; y := m[3]::integer;
        mo := array_position(ARRAY['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
                             lower(m[2]));
    END IF;

    IF mo IS NULL OR y < 1 OR mo < 1 OR mo > 12 OR d < 1 THEN
        RETURN NULL;
    END IF;
    IF d > extract(day FROM make_date(y, mo, 1) + interval '1 month' - interval '1 day') THEN
        RETURN NULL;
    END IF;
    RETURN make_date(y, mo, d);
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Rejected values are read in the order the API promises: source_file, source_row, column. A row
-- rejected as a duplicate has no column (NULL); COALESCE(column_name, '') sorts it first and keeps
-- the keyset comparison free of NULLs. A source_name is never '' (minLength 1), so nothing clashes.
DROP INDEX rejected_values_page_idx;
CREATE INDEX rejected_values_page_idx
    ON rejected_values (job_id, source_file COLLATE "C", source_row, (COALESCE(column_name, '')) COLLATE "C", id);

-- Jobs are read by id, but always together with the caller's tenant.
CREATE INDEX build_jobs_tenant_idx ON build_jobs (tenant_id, id);

-- ---------------------------------------------------------------------------------------------
-- Bonus: activation history. Activating pushes a row; rolling back marks the current row as rolled
-- back, so the active version becomes the one activated before it. The latest row that is not
-- rolled back always names datasets.active_version.
CREATE TABLE activations (
    id              BIGSERIAL   PRIMARY KEY,
    dataset_id      BIGINT      NOT NULL REFERENCES datasets (id),
    version         INTEGER     NOT NULL CHECK (version > 0),
    previous_version INTEGER    CHECK (previous_version > 0),
    activated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    rolled_back_at  TIMESTAMPTZ
);
CREATE INDEX activations_current_idx ON activations (dataset_id, id DESC) WHERE rolled_back_at IS NULL;


-- Down Migration

DROP TABLE IF EXISTS activations;
DROP INDEX IF EXISTS build_jobs_tenant_idx;
DROP INDEX IF EXISTS rejected_values_page_idx;
CREATE INDEX rejected_values_page_idx
    ON rejected_values (job_id, source_file COLLATE "C", source_row, column_name COLLATE "C", id);
DROP FUNCTION IF EXISTS ss_cast_date(text, text);
DROP FUNCTION IF EXISTS ss_cast_boolean(text);
DROP FUNCTION IF EXISTS ss_cast_decimal(text);
DROP FUNCTION IF EXISTS ss_cast_integer(text);
DROP FUNCTION IF EXISTS ss_value(text, text[]);
DROP FUNCTION IF EXISTS ss_trim(text);
