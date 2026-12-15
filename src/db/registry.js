'use strict';
/**
 * The schema registry: datasets, saved versions and suggestions. Plain SQL; every query is scoped
 * by tenant (datasets.tenant_id, suggestions.tenant_id), so one school group never reads another's.
 */

const DATASET_COLUMNS = 'id, tenant_id, dataset, latest_version, active_version';

async function findDataset(db, tenantId, dataset) {
  const { rows } = await db.query(
    `SELECT ${DATASET_COLUMNS} FROM datasets WHERE tenant_id = $1 AND dataset = $2`,
    [tenantId, dataset],
  );
  return rows[0] ?? null;
}

/**
 * The dataset row, created if needed and locked (FOR UPDATE) until the transaction ends. Every
 * version number is chosen while holding this lock, so two requests never both make "version 3".
 */
async function lockDataset(client, tenantId, dataset) {
  await client.query(
    'INSERT INTO datasets (tenant_id, dataset) VALUES ($1, $2) ON CONFLICT (tenant_id, dataset) DO NOTHING',
    [tenantId, dataset],
  );
  const { rows } = await client.query(
    `SELECT ${DATASET_COLUMNS} FROM datasets WHERE tenant_id = $1 AND dataset = $2 FOR UPDATE`,
    [tenantId, dataset],
  );
  return rows[0];
}

/** Lock an existing dataset row by id (activation, build swap). */
async function lockDatasetById(client, datasetId) {
  const { rows } = await client.query(`SELECT ${DATASET_COLUMNS} FROM datasets WHERE id = $1 FOR UPDATE`, [datasetId]);
  return rows[0] ?? null;
}

const VERSION_COLUMNS = 'id, dataset_id, version, columns, fingerprint, change_type, created_at';

async function getVersion(db, datasetId, version) {
  const { rows } = await db.query(
    `SELECT ${VERSION_COLUMNS} FROM dataset_versions WHERE dataset_id = $1 AND version = $2`,
    [datasetId, version],
  );
  return rows[0] ?? null;
}

async function latestVersion(db, datasetId) {
  const { rows } = await db.query(
    `SELECT ${VERSION_COLUMNS} FROM dataset_versions WHERE dataset_id = $1 ORDER BY version DESC LIMIT 1`,
    [datasetId],
  );
  return rows[0] ?? null;
}

async function listVersions(db, datasetId) {
  const { rows } = await db.query(
    'SELECT version, change_type, created_at FROM dataset_versions WHERE dataset_id = $1 ORDER BY version',
    [datasetId],
  );
  return rows;
}

/** Save the next version. The caller holds the dataset lock and has checked the fingerprint. */
async function insertVersion(client, { dataset, columns, fingerprint, changeType, suggestionId }) {
  const version = dataset.latest_version + 1;
  const { rows } = await client.query(
    `INSERT INTO dataset_versions (dataset_id, version, columns, fingerprint, change_type, suggestion_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${VERSION_COLUMNS}`,
    [dataset.id, version, JSON.stringify(columns), fingerprint, changeType, suggestionId],
  );
  await client.query('UPDATE datasets SET latest_version = $2 WHERE id = $1', [dataset.id, version]);
  return rows[0];
}

const SUGGESTION_COLUMNS = 'id, tenant_id, dataset, submitted, columns, decision, checks, change_type, version, approved_by, approved_at, created_at';

async function insertSuggestion(client, { id, tenantId, dataset, submitted, columns, decision, checks, changeType, version }) {
  const { rows } = await client.query(
    `INSERT INTO suggestions (id, tenant_id, dataset, submitted, columns, decision, checks, change_type, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${SUGGESTION_COLUMNS}`,
    [id, tenantId, dataset, JSON.stringify(submitted), JSON.stringify(columns), decision,
      JSON.stringify(checks), changeType, version],
  );
  return rows[0];
}

async function getSuggestion(db, tenantId, id, { forUpdate = false } = {}) {
  const { rows } = await db.query(
    `SELECT ${SUGGESTION_COLUMNS} FROM suggestions WHERE tenant_id = $1 AND id = $2${forUpdate ? ' FOR UPDATE' : ''}`,
    [tenantId, id],
  );
  return rows[0] ?? null;
}

async function markApproved(client, { id, columns, checks, changeType, version, approvedBy }) {
  const { rows } = await client.query(
    `UPDATE suggestions
     SET columns = $2, checks = $3, change_type = $4, version = $5, decision = 'approved',
         approved_by = $6, approved_at = now()
     WHERE id = $1 RETURNING ${SUGGESTION_COLUMNS}`,
    [id, JSON.stringify(columns), JSON.stringify(checks), changeType, version, approvedBy ?? null],
  );
  return rows[0];
}

module.exports = {
  findDataset,
  lockDataset,
  lockDatasetById,
  getVersion,
  latestVersion,
  listVersions,
  insertVersion,
  insertSuggestion,
  getSuggestion,
  markApproved,
};
