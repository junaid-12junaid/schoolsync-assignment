'use strict';
/**
 * Building clean tables (POST /builds, GET /jobs/{id}).
 *
 * A build runs entirely inside PostgreSQL, in ONE transaction: convert every raw row with set-based
 * SQL, record every bad value, load the rest into a staging table, then swap the staging table in
 * and point clean_builds at this job. Until that transaction commits, readers keep seeing the
 * previous complete build; if anything fails, nothing at all changes.
 */
const { withTransaction } = require('../db/pool');
const registry = require('../db/registry');
const jobsDb = require('../db/jobs');
const { buildPlan, activeView } = require('../build/plan');
const { cleanTable } = require('../rules/identifiers');
const { parseBuildRequest, datasetParam } = require('../http/validate');
const { notFound } = require('../http/problem');

/** Advisory-lock namespace for "one build of a version at a time". */
const BUILD_LOCK_NS = 4242;
const HEARTBEAT_MS = 5000;

class BuildError extends Error {}

/** The saved version a job builds, checked against the job's tenant. */
async function versionForJob(db, job) {
  const { rows } = await db.query(
    `SELECT v.id, v.version, v.columns, d.id AS dataset_id, d.dataset, d.tenant_id
     FROM dataset_versions v JOIN datasets d ON d.id = v.dataset_id
     WHERE v.id = $1 AND d.tenant_id = $2`,
    [job.version_id, job.tenant_id],
  );
  if (!rows[0]) throw new BuildError('The version to build no longer exists.');
  return rows[0];
}

/**
 * Run one build job to the end: succeeded (with counts) or failed (with a reason).
 * @returns {Promise<{status: string, rows_received?: number, rows_loaded?: number, rows_rejected?: number}>}
 */
async function runBuild({ db, log }, job) {
  const started = Date.now();
  const jobLog = log.child({ job_id: job.id, tenant: job.tenant_id });
  const beat = setInterval(() => jobsDb.heartbeat(db, job.id).catch(() => {}), HEARTBEAT_MS);
  beat.unref?.();
  try {
    const version = await versionForJob(db, job);
    const plan = buildPlan(version.id, version.columns);
    jobLog.info({ dataset: version.dataset, version: version.version }, 'build started');

    const counts = await withTransaction(db, async (c) => {
      await c.query("SET LOCAL work_mem = '128MB'");
      // One build of a version at a time; a second one waits, then replaces the first's result.
      await c.query('SELECT pg_advisory_xact_lock($1::int, ($2::bigint % 2147483647)::int)', [BUILD_LOCK_NS, version.id]);

      await c.query(plan.createRows);
      await c.query({ text: plan.fillRows, values: plan.rowParams(version.tenant_id, version.dataset) });
      if (plan.insertBad) await c.query({ text: plan.insertBad.text, values: plan.insertBad.params(job.id) });
      if (plan.insertDuplicates) await c.query({ text: plan.insertDuplicates.text, values: plan.insertDuplicates.params(job.id) });
      for (const sql of plan.createStaging) await c.query(sql);
      await c.query(plan.fillStaging);
      await c.query(plan.indexStaging);

      const { rows: [n] } = await c.query(plan.counts);
      const received = Number(n.received);
      const loaded = Number(n.loaded);
      const rejected = received - loaded;
      // Rule 11, checked before anything becomes visible: every row is loaded or rejected, once.
      const { rows: [r] } = await c.query('SELECT count(DISTINCT raw_id) AS rows FROM rejected_values WHERE job_id = $1', [job.id]);
      if (Number(r.rows) !== rejected) {
        throw new BuildError(`Row counts do not add up (${received} received, ${loaded} loaded, ${r.rows} rejected); nothing was changed.`);
      }

      // The swap. The dataset lock keeps it apart from an activation switching the stable view.
      const dataset = await registry.lockDatasetById(c, version.dataset_id);
      const isActive = dataset.active_version === version.version;
      if (isActive) await c.query(`DROP VIEW IF EXISTS ${activeView(dataset.id)}`);
      for (const sql of plan.swap) await c.query(sql);
      if (isActive) await c.query(`CREATE VIEW ${activeView(dataset.id)} AS SELECT * FROM ${cleanTable(version.id)}`);
      await c.query(`ANALYZE ${cleanTable(version.id)}`);

      const { rows: old } = await c.query('SELECT job_id FROM clean_builds WHERE version_id = $1 FOR UPDATE', [version.id]);
      await c.query(
        `INSERT INTO clean_builds (version_id, job_id, rows_received, rows_loaded, rows_rejected)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (version_id) DO UPDATE SET job_id = EXCLUDED.job_id, rows_received = EXCLUDED.rows_received,
           rows_loaded = EXCLUDED.rows_loaded, rows_rejected = EXCLUDED.rows_rejected, built_at = now()`,
        [version.id, job.id, received, loaded, rejected],
      );
      // The previous build's rejected values are replaced, not added to.
      if (old[0]) await c.query('DELETE FROM rejected_values WHERE job_id = $1', [old[0].job_id]);
      await c.query(
        `UPDATE build_jobs SET status = 'succeeded', rows_received = $2, rows_loaded = $3, rows_rejected = $4,
                error = NULL, finished_at = now() WHERE id = $1`,
        [job.id, received, loaded, rejected],
      );
      return { rows_received: received, rows_loaded: loaded, rows_rejected: rejected };
    });

    jobLog.info({ dataset: version.dataset, version: version.version, ...counts, ms: Date.now() - started }, 'build succeeded');
    return { status: 'succeeded', ...counts };
  } catch (err) {
    const message = err instanceof BuildError ? err.message
      : `The build failed unexpectedly and nothing was changed. Quote job id ${job.id} when you report it.`;
    jobLog.error({ err, ms: Date.now() - started }, 'build failed');
    await jobsDb.markFailed(db, job.id, message).catch((e) => jobLog.error({ err: e }, 'could not mark the job failed'));
    return { status: 'failed', error: message };
  } finally {
    clearInterval(beat);
  }
}

/** POST /datasets/{dataset}/builds */
async function requestBuild({ db, jobs, log }, tenantId, datasetName, body) {
  const name = datasetParam(datasetName);
  const { version } = parseBuildRequest(body);
  const dataset = await registry.findDataset(db, tenantId, name);
  if (!dataset) throw notFound(`Dataset "${name}" has no saved versions for your school group.`);
  const saved = await registry.getVersion(db, dataset.id, version);
  if (!saved) throw notFound(`Dataset "${name}" has no version ${version}.`);
  const jobId = await jobsDb.enqueue(db, { tenantId, versionId: saved.id });
  log.info({ job_id: jobId, dataset: name, version }, 'build queued');
  jobs?.kick();
  return { job_id: jobId };
}

const count = (v) => (v === null || v === undefined ? null : Number(v));

/** GET /jobs/{job_id} */
async function getJob({ db }, tenantId, jobId) {
  const job = await jobsDb.getJob(db, tenantId, jobId);
  if (!job) throw notFound('There is no such job for your school group.');
  return {
    job_id: job.id,
    dataset: job.dataset,
    version: job.version,
    status: job.status,
    rows_received: count(job.rows_received),
    rows_loaded: count(job.rows_loaded),
    rows_rejected: count(job.rows_rejected),
    error: job.error,
  };
}

module.exports = { runBuild, requestBuild, getJob, BuildError };
