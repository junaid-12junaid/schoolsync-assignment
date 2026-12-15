'use strict';
/**
 * Reading the registry and the clean tables: versions, rows, rejected values.
 *
 * `resolveBuilt` is the one rule for "which build does a reader see", shared by rows, joins and
 * activation: the version asked for, else the active version (bonus), else the highest version
 * with a completed build.
 */
const raw = require('../db/raw');
const registry = require('../db/registry');
const jobsDb = require('../db/jobs');
const { cleanTable, cleanColumn } = require('../rules/identifiers');
const { Problem, notFound } = require('../http/problem');
const { datasetParam, versionParam, intQuery } = require('../http/validate');
const { encodeCursor, decodeCursor } = require('../http/cursor');

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const notBuilt = (detail) => new Problem(409, 'not_built', 'Not built yet', detail);

/** The dataset row, or 404. A dataset with raw rows but no saved version yet has `id` null. */
async function requireDataset(db, tenantId, name) {
  const dataset = await registry.findDataset(db, tenantId, name);
  if (dataset) return dataset;
  if (await raw.datasetHasRows(db, tenantId, name)) return { id: null, dataset: name, latest_version: 0, active_version: null };
  throw notFound(`Your school group has no dataset "${name}".`);
}

async function requireVersion(db, dataset, version) {
  const saved = dataset.id === null ? null : await registry.getVersion(db, dataset.id, version);
  if (!saved) throw notFound(`Dataset "${dataset.dataset}" has no version ${version}.`);
  return saved;
}

/**
 * The version and completed build a reader of `name` sees.
 * @param {number|undefined} version the version asked for, if any
 * @returns {Promise<{dataset: object, version: object, build: object}>}
 */
async function resolveBuilt(db, tenantId, name, version) {
  const dataset = await requireDataset(db, tenantId, name);
  if (version !== undefined) {
    const saved = await requireVersion(db, dataset, version);
    const build = await jobsDb.currentBuild(db, saved.id);
    if (!build) throw notBuilt(`Version ${version} of "${name}" has no completed build. Start one with POST /datasets/${name}/builds.`);
    return { dataset, version: saved, build };
  }
  if (dataset.active_version) {
    const saved = await requireVersion(db, dataset, dataset.active_version);
    const build = await jobsDb.currentBuild(db, saved.id);
    if (build) return { dataset, version: saved, build };
  }
  if (dataset.id !== null) {
    const { rows } = await db.query(
      `SELECT v.version FROM dataset_versions v JOIN clean_builds b ON b.version_id = v.id
       WHERE v.dataset_id = $1 ORDER BY v.version DESC LIMIT 1`,
      [dataset.id],
    );
    if (rows[0]) return resolveBuilt(db, tenantId, name, rows[0].version);
  }
  throw notBuilt(`"${name}" has no version with a completed build yet.`);
}

/** GET /datasets/{dataset}/versions */
async function listVersions({ db }, tenantId, name) {
  const dataset = await requireDataset(db, tenantId, datasetParam(name));
  const versions = dataset.id === null ? [] : await registry.listVersions(db, dataset.id);
  return {
    dataset: dataset.dataset,
    versions: versions.map((v) => ({ version: v.version, change_type: v.change_type, created_at: v.created_at.toISOString() })),
  };
}

/** GET /datasets/{dataset}/versions/{version} */
async function getVersion({ db }, tenantId, name, versionText) {
  const dataset = await requireDataset(db, tenantId, datasetParam(name));
  const saved = await requireVersion(db, dataset, versionParam(versionText));
  return {
    dataset: dataset.dataset,
    version: saved.version,
    change_type: saved.change_type,
    columns: saved.columns,
    created_at: saved.created_at.toISOString(),
  };
}

function pageLimit(query) {
  return intQuery(query, 'limit', { max: MAX_LIMIT, fallback: DEFAULT_LIMIT });
}

/**
 * A response body whose rows are JSON text produced by PostgreSQL (json_build_object), so integers
 * and decimals reach the client exactly, never through a JavaScript float.
 */
function pageBody(head, listKey, jsonItems, nextCursor) {
  return `{${Object.entries(head).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',')},`
    + `${JSON.stringify(listKey)}:[${jsonItems.join(',')}],"next_cursor":${JSON.stringify(nextCursor)}}`;
}

/** GET /datasets/{dataset}/rows → raw JSON text (see pageBody). */
async function rows({ db }, tenantId, name, query) {
  const version = intQuery(query, 'version');
  const limit = pageLimit(query);
  const after = decodeCursor(query.cursor, 'rows', ['string', 'integer', 'integer']);
  const { dataset, version: saved } = await resolveBuilt(db, tenantId, datasetParam(name), version);

  // Every identifier is ours: the table from our numeric id, the columns from the closed meaning list.
  const fields = saved.columns.map((c) => `'${c.meaning}', ${cleanColumn(c)}`).join(', ');
  const where = after ? 'WHERE (source_file COLLATE "C", source_row, raw_id) > ($2::text COLLATE "C", $3::integer, $4::bigint)' : '';
  const { rows: found } = await db.query({
    text: `SELECT json_build_object('source_file', source_file, 'source_row', source_row, ${fields})::text AS j,
                  source_file, source_row, raw_id
           FROM ${cleanTable(saved.id)} ${where}
           ORDER BY source_file COLLATE "C", source_row, raw_id LIMIT $1`,
    values: after ? [limit + 1, ...after] : [limit + 1],
  });
  const page = found.slice(0, limit);
  const last = page[page.length - 1];
  const next = found.length > limit ? encodeCursor('rows', [last.source_file, last.source_row, last.raw_id]) : null;
  return pageBody({ dataset: dataset.dataset, version: saved.version }, 'rows', page.map((r) => r.j), next);
}

/** GET /datasets/{dataset}/rejected → raw JSON text. */
async function rejected({ db }, tenantId, name, query) {
  const version = intQuery(query, 'version', { required: true });
  const limit = pageLimit(query);
  const after = decodeCursor(query.cursor, 'rejected', ['string', 'integer', 'string', 'integer']);
  const { dataset, version: saved, build } = await resolveBuilt(db, tenantId, datasetParam(name), version);

  const where = after
    ? `AND (source_file COLLATE "C", source_row, COALESCE(column_name, '') COLLATE "C", id)
           > ($3::text COLLATE "C", $4::integer, $5::text COLLATE "C", $6::bigint)`
    : '';
  const { rows: found } = await db.query({
    text: `SELECT json_build_object('source_file', source_file, 'source_row', source_row, 'column', column_name,
                                    'value', value, 'reason', reason)::text AS j,
                  source_file, source_row, COALESCE(column_name, '') AS col, id
           FROM rejected_values WHERE job_id = $1 ${where}
           ORDER BY job_id, source_file COLLATE "C", source_row, COALESCE(column_name, '') COLLATE "C", id LIMIT $2`,
    values: after ? [build.job_id, limit + 1, ...after] : [build.job_id, limit + 1],
  });
  const page = found.slice(0, limit);
  const last = page[page.length - 1];
  const next = found.length > limit ? encodeCursor('rejected', [last.source_file, last.source_row, last.col, last.id]) : null;
  return pageBody({ dataset: dataset.dataset, version: saved.version }, 'items', page.map((r) => r.j), next);
}

module.exports = { resolveBuilt, requireDataset, listVersions, getVersion, rows, rejected, notBuilt };
