'use strict';
/**
 * Reading raw_records. Every query is filtered by the caller's tenant.
 */

/** "A dataset exists for a tenant when it has at least one row in raw_records." */
async function datasetHasRows(db, tenantId, dataset) {
  const { rows } = await db.query(
    'SELECT EXISTS (SELECT 1 FROM raw_records WHERE tenant_id = $1 AND dataset = $2) AS found',
    [tenantId, dataset],
  );
  return rows[0].found;
}

/**
 * The raw rows of a dataset, ordered by source_file (code-point order) then source_row, with only
 * the source columns a suggestion names. Values are read with ->>, exactly as the SQL build reads
 * them, so the checks and the build see the same text.
 *
 * Source names are client text: they travel only as a $3 array parameter, never inside the SQL.
 * Rows come back as own-property objects (Object.fromEntries), so a column called "__proto__" is
 * an ordinary key.
 *
 * @returns {Promise<Array<{source_file: string, source_row: number, row_data: object}>>}
 */
async function loadRows(db, tenantId, dataset, sourceNames) {
  const names = [...new Set(sourceNames)];
  const { rows } = await db.query({
    text: `SELECT source_file, source_row, ARRAY(SELECT row_data ->> k FROM unnest($3::text[]) WITH ORDINALITY AS u(k, n) ORDER BY n) AS v
           FROM raw_records WHERE tenant_id = $1 AND dataset = $2
           ORDER BY source_file COLLATE "C", source_row, id`,
    values: [tenantId, dataset, names],
  });
  return rows.map((r) => ({
    source_file: r.source_file,
    source_row: r.source_row,
    row_data: Object.fromEntries(names.map((name, i) => [name, r.v[i]]).filter(([, v]) => v !== null)),
  }));
}

module.exports = { datasetHasRows, loadRows };
