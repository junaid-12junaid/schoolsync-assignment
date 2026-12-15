'use strict';
/**
 * The SQL for building one version's clean table: pure functions that turn a saved design into SQL
 * text plus parameters. No I/O, so the generated SQL is unit tested (test/unit/build-plan.test.js).
 *
 * What may appear in the SQL text:
 * - our own aliases (r0, v0, c0, ...), our own table names (clean.ct_<numeric version id>), and
 *   column names taken from the closed `meaning` list, each checked and quoted by identifiers.js;
 * - our own SQL function names (ss_cast_integer, ...).
 * What never appears in the SQL text: anything from a school's file. Source column names, empty
 * markers and date formats are bound as $n parameters.
 *
 * The build, all inside one transaction (src/services/builds.js runs it):
 *  1. build_rows (temp): per raw row and column, the raw text (rN), the value after trimming and
 *     empty markers (vN, NULL = empty) and the converted value (cN, NULL = did not convert).
 *  2. rejected_values: cannot_convert and empty_not_allowed, one row per bad value.
 *  3. Among the rows with no bad value, an ID that repeats an earlier row (source_file, source_row
 *     order) is rejected once as duplicate_id; the first keeps it.
 *  4. The remaining rows go into a staging table, which is then swapped in for clean.ct_<id>.
 */
const { cleanTable, stagingTable, cleanColumn, quoteIdentifier, CLEAN_SCHEMA } = require('../rules/identifiers');

const SQL_TYPES = Object.freeze({ text: 'text', integer: 'bigint', decimal: 'numeric', date: 'date', boolean: 'boolean' });

function sqlType(type) {
  const t = SQL_TYPES[type];
  if (!t) throw new Error(`unknown column type: ${JSON.stringify(type)}`);
  return t;
}

/** The SQL that converts value alias `v` of `column`; `fmt` is the bound date format parameter. */
function castExpr(column, v, fmt) {
  switch (column.type) {
    case 'text': return v;
    case 'integer': return `ss_cast_integer(${v})`;
    case 'decimal': return `ss_cast_decimal(${v})`;
    case 'boolean': return `ss_cast_boolean(${v})`;
    case 'date': return `ss_cast_date(${v}, ${fmt})`;
    default: throw new Error(`unknown column type: ${JSON.stringify(column.type)}`);
  }
}

/**
 * Numbered parameters, added as they are used: `bind(value, 'text')` returns "$n::text".
 * `fixed` is how many leading parameters the caller supplies at run time (tenant, dataset, job id).
 */
function binder(fixed) {
  const values = [];
  return {
    values,
    bind(value, type) {
      values.push(value);
      return `$${fixed + values.length}::${type}`;
    },
  };
}

/** A value may not be empty when the column can't be empty or is part of the ID. */
const mustHaveValue = (c) => c.can_be_empty === false || c.part_of_id === true;

/** Index names are our own: ct_<id>_page, and ct_<id>_staging_page while building. */
function pageIndex(versionId, staging) {
  return quoteIdentifier(`ct_${BigInt(versionId)}${staging ? '_staging' : ''}_page`);
}

/** The stable view a dataset's readers can query: clean.active_<datasets.id> (bonus). */
function activeView(datasetId) {
  return `${quoteIdentifier(CLEAN_SCHEMA)}.${quoteIdentifier(`active_${BigInt(datasetId)}`)}`;
}

/**
 * Every statement of a build, in order.
 * @param {string|number} versionId dataset_versions.id
 * @param {object[]} columns the saved (normalised) design
 */
function buildPlan(versionId, columns) {
  const cols = columns.map((c, i) => ({ ...c, i, r: `r${i}`, v: `v${i}`, c: `c${i}`, target: cleanColumn(c) }));
  const ids = cols.filter((c) => c.part_of_id === true);
  const staging = stagingTable(versionId);
  const order = 'source_file COLLATE "C", source_row, raw_id';

  // 1. build_rows: created empty, then filled by one INSERT ... SELECT with bound parameters.
  const createRows = `CREATE TEMP TABLE build_rows (
    raw_id bigint NOT NULL, source_file text NOT NULL, source_row integer NOT NULL,
    ${cols.map((c) => `${c.r} text, ${c.v} text, ${c.c} ${sqlType(c.type)}`).join(',\n    ')},
    ok boolean NOT NULL
  ) ON COMMIT DROP`;

  // $1 tenant, $2 dataset; then only the parameters actually used (PostgreSQL refuses unused ones).
  const rowArgs = binder(2);
  const okExpr = cols.flatMap((c) => [
    ...(c.type === 'text' ? [] : [`(${c.v} IS NULL OR ${c.c} IS NOT NULL)`]),
    ...(mustHaveValue(c) ? [`${c.v} IS NOT NULL`] : []),
  ]).join(' AND ') || 'true';
  const extract = cols.map((c) => {
    const name = rowArgs.bind(c.source_name, 'text');
    return `r.row_data ->> ${name} AS ${c.r}, ss_value(r.row_data ->> ${name}, ${rowArgs.bind(c.empty_values ?? [], 'text[]')}) AS ${c.v}`;
  });
  const casts = cols.map((c) => `${castExpr(c, c.v, c.type === 'date' ? rowArgs.bind(c.format, 'text') : null)} AS ${c.c}`);
  const fillRows = `INSERT INTO build_rows
SELECT raw_id, source_file, source_row, ${cols.map((c) => `${c.r}, ${c.v}, ${c.c}`).join(', ')}, ${okExpr}
FROM (
  SELECT s.*, ${casts.join(', ')}
  FROM (
    SELECT r.id AS raw_id, r.source_file, r.source_row,
           ${extract.join(',\n           ')}
    FROM raw_records r
    WHERE r.tenant_id = $1 AND r.dataset = $2
  ) s
) t`;
  const rowParams = (tenantId, dataset) => [tenantId, dataset, ...rowArgs.values];

  // 2. Bad values, one row each. $1 is the job id.
  const badArgs = binder(1);
  const badParts = cols.flatMap((c) => {
    const parts = [];
    const name = () => badArgs.bind(c.source_name, 'text');
    if (c.type !== 'text') {
      parts.push(`SELECT $1::uuid, raw_id, source_file, source_row, ${name()}, ${c.r}, 'cannot_convert' FROM build_rows WHERE ${c.v} IS NOT NULL AND ${c.c} IS NULL`);
    }
    if (mustHaveValue(c)) {
      parts.push(`SELECT $1::uuid, raw_id, source_file, source_row, ${name()}, ${c.r}, 'empty_not_allowed' FROM build_rows WHERE ${c.v} IS NULL`);
    }
    return parts;
  });
  const insertBad = badParts.length === 0 ? null : {
    text: `INSERT INTO rejected_values (job_id, raw_id, source_file, source_row, column_name, value, reason)\n${badParts.join('\nUNION ALL\n')}`,
    params: (jobId) => [jobId, ...badArgs.values],
  };

  // 3. Repeated IDs among the rows with no bad value: the lowest source_file, source_row keeps it.
  const ranked = ids.length === 0
    ? 'SELECT *, 1 AS rn FROM build_rows WHERE ok'
    : `SELECT *, row_number() OVER (PARTITION BY ${ids.map((c) => c.v).join(', ')} ORDER BY ${order}) AS rn FROM build_rows WHERE ok`;
  const insertDuplicates = ids.length === 0 ? null : {
    text: `INSERT INTO rejected_values (job_id, raw_id, source_file, source_row, column_name, value, reason)
SELECT $1::uuid, raw_id, source_file, source_row, NULL, NULL, 'duplicate_id' FROM (${ranked}) d WHERE rn > 1`,
    params: (jobId) => [jobId],
  };

  // 4. The staging table, filled in read order, with the index keyset paging uses.
  const createStaging = [
    `DROP TABLE IF EXISTS ${staging}`,
    `CREATE TABLE ${staging} (
    raw_id bigint NOT NULL, source_file text NOT NULL, source_row integer NOT NULL,
    ${cols.map((c) => `${c.target} ${sqlType(c.type)}`).join(',\n    ')}
  )`,
  ];
  const fillStaging = `INSERT INTO ${staging} (raw_id, source_file, source_row, ${cols.map((c) => c.target).join(', ')})
SELECT raw_id, source_file, source_row, ${cols.map((c) => c.c).join(', ')} FROM (${ranked}) d WHERE rn = 1 ORDER BY ${order}`;
  const indexStaging = `CREATE INDEX ${pageIndex(versionId, true)} ON ${staging} (${order})`;

  const counts = `SELECT (SELECT count(*) FROM build_rows) AS received, (SELECT count(*) FROM ${staging}) AS loaded`;

  // 5. The swap: the finished staging table replaces clean.ct_<id>.
  const swap = [
    `DROP TABLE IF EXISTS ${cleanTable(versionId)}`,
    `ALTER TABLE ${staging} RENAME TO ${quoteIdentifier(`ct_${BigInt(versionId)}`)}`,
    `ALTER INDEX ${quoteIdentifier(CLEAN_SCHEMA)}.${pageIndex(versionId, true)} RENAME TO ${pageIndex(versionId, false)}`,
  ];

  return { createRows, fillRows, rowParams, insertBad, insertDuplicates, createStaging, fillStaging, indexStaging, counts, swap };
}

module.exports = { SQL_TYPES, sqlType, buildPlan, activeView, mustHaveValue };
