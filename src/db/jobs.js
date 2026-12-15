'use strict';
/**
 * The build queue (build_jobs) and the completed builds readers see (clean_builds).
 *
 * The queue lives in PostgreSQL: workers claim the oldest queued job with FOR UPDATE SKIP LOCKED,
 * so two workers never take the same job, and nothing is lost on a restart.
 */

const JOB_COLUMNS = `j.id, j.tenant_id, j.version_id, j.status, j.rows_received, j.rows_loaded, j.rows_rejected,
  j.error, j.attempts, j.created_at, j.started_at, j.finished_at`;

/** Queue a build. `status` 'running' is used by activation, which runs the build itself. */
async function enqueue(db, { tenantId, versionId, status = 'queued' }) {
  const { rows } = await db.query(
    `INSERT INTO build_jobs (tenant_id, version_id, status, started_at, heartbeat_at, attempts)
     VALUES ($1, $2, $3, CASE WHEN $3 = 'running' THEN now() END, CASE WHEN $3 = 'running' THEN now() END,
             CASE WHEN $3 = 'running' THEN 1 ELSE 0 END)
     RETURNING id`,
    [tenantId, versionId, status],
  );
  return rows[0].id;
}

/** Claim the oldest queued job, or null. */
async function claimNext(db) {
  const { rows } = await db.query(
    `UPDATE build_jobs SET status = 'running', started_at = now(), heartbeat_at = now(), attempts = attempts + 1
     WHERE id = (SELECT id FROM build_jobs WHERE status = 'queued' ORDER BY created_at, id
                 FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id, tenant_id, version_id, attempts`,
  );
  return rows[0] ?? null;
}

async function heartbeat(db, jobId) {
  await db.query("UPDATE build_jobs SET heartbeat_at = now() WHERE id = $1 AND status = 'running'", [jobId]);
}

async function markFailed(db, jobId, message) {
  await db.query(
    `UPDATE build_jobs SET status = 'failed', error = $2, finished_at = now(),
            rows_received = NULL, rows_loaded = NULL, rows_rejected = NULL
     WHERE id = $1`,
    [jobId, message],
  );
}

/**
 * Jobs left 'running' by a process that stopped (no heartbeat for `staleSeconds`): queue them again,
 * or fail them after `maxAttempts`, so a crash never leaves a job running forever.
 */
async function recoverStale(db, { staleSeconds = 60, maxAttempts = 3 } = {}) {
  const { rows } = await db.query(
    `UPDATE build_jobs
     SET status = CASE WHEN attempts < $2 THEN 'queued' ELSE 'failed' END,
         error = CASE WHEN attempts < $2 THEN NULL ELSE 'The build stopped responding and was retried too many times.' END,
         finished_at = CASE WHEN attempts < $2 THEN NULL ELSE now() END
     WHERE status = 'running' AND heartbeat_at < now() - make_interval(secs => $1)
     RETURNING id, status`,
    [staleSeconds, maxAttempts],
  );
  return rows;
}

/** One job, with its dataset name and version number, for the caller's tenant only. */
async function getJob(db, tenantId, jobId) {
  const { rows } = await db.query(
    `SELECT ${JOB_COLUMNS}, d.dataset, v.version
     FROM build_jobs j JOIN dataset_versions v ON v.id = j.version_id JOIN datasets d ON d.id = v.dataset_id
     WHERE j.tenant_id = $1 AND j.id = $2 AND d.tenant_id = $1`,
    [tenantId, jobId],
  );
  return rows[0] ?? null;
}

/** The completed build readers see for a version, or null. */
async function currentBuild(db, versionId) {
  const { rows } = await db.query(
    'SELECT version_id, job_id, rows_received, rows_loaded, rows_rejected, built_at FROM clean_builds WHERE version_id = $1',
    [versionId],
  );
  return rows[0] ?? null;
}

module.exports = { enqueue, claimNext, heartbeat, markFailed, recoverStale, getJob, currentBuild };
