'use strict';
/**
 * Bonus: activate a version without downtime, and roll back.
 *
 * Readers who do not name a version (GET /rows, joins, and SQL users of the stable view
 * clean.active_<dataset id>) see the active version. Switching happens in one transaction under
 * the dataset lock: the view is replaced and the pointer moved together, so nobody sees a mix.
 *
 * Before switching, the new version must not lose or change what readers already rely on:
 * - no row loaded by the active version may be rejected by the new one;
 * - over rows loaded by both, every integer/decimal column present in both (same meaning) must
 *   have the same total.
 */
const { withTransaction } = require('../db/pool');
const registry = require('../db/registry');
const jobsDb = require('../db/jobs');
const { runBuild } = require('./builds');
const { requireDataset } = require('./reads');
const { activeView } = require('../build/plan');
const { cleanTable, cleanColumn } = require('../rules/identifiers');
const { Problem, notFound } = require('../http/problem');
const { datasetParam, versionParam } = require('../http/validate');

const NUMERIC = new Set(['integer', 'decimal']);
const SAMPLE = 10;

async function requireSaved(db, tenantId, name, versionText) {
  const dataset = await requireDataset(db, tenantId, datasetParam(name));
  const version = versionParam(versionText);
  const saved = dataset.id === null ? null : await registry.getVersion(db, dataset.id, version);
  if (!saved) throw notFound(`Dataset "${name}" has no version ${version}.`);
  return { dataset, saved };
}

async function pointViewAt(c, datasetId, versionId) {
  await c.query(`DROP VIEW IF EXISTS ${activeView(datasetId)}`);
  await c.query(`CREATE VIEW ${activeView(datasetId)} AS SELECT * FROM ${cleanTable(versionId)}`);
}

/** Why the switch from `current` to `next` would change what readers see, or [] if it is safe. */
async function compareBuilds(c, current, currentBuild, next, nextBuild) {
  const reasons = [];
  const cur = cleanTable(current.id);
  const nxt = cleanTable(next.id);

  const { rows: lost } = await c.query(
    `SELECT a.source_file, a.source_row FROM ${cur} a
     WHERE EXISTS (SELECT 1 FROM rejected_values r WHERE r.job_id = $1
                   AND r.source_file = a.source_file COLLATE "C" AND r.source_row = a.source_row)
     ORDER BY a.source_file COLLATE "C", a.source_row LIMIT ${SAMPLE + 1}`,
    [nextBuild.job_id],
  );
  if (lost.length) {
    const list = lost.slice(0, SAMPLE).map((r) => `${r.source_file}:${r.source_row}`).join(', ');
    reasons.push(`rows loaded by version ${current.version} are rejected by version ${next.version} (${list}${lost.length > SAMPLE ? ', …' : ''})`);
  }

  const shared = next.columns.filter((n) => NUMERIC.has(n.type)
    && current.columns.some((o) => o.meaning === n.meaning && NUMERIC.has(o.type)));
  if (shared.length) {
    // Compared in SQL as NUMERIC, so totals are exact (never through a JavaScript float).
    const sums = shared.map((col, i) => {
      const name = cleanColumn(col);
      return `sum(a.${name})::text AS a${i}, sum(b.${name})::text AS b${i}, sum(a.${name}) IS DISTINCT FROM sum(b.${name}) AS d${i}`;
    }).join(', ');
    const { rows: [s] } = await c.query(
      `SELECT ${sums} FROM ${cur} a JOIN ${nxt} b ON b.source_file = a.source_file AND b.source_row = a.source_row`,
    );
    shared.forEach((col, i) => {
      if (s[`d${i}`]) reasons.push(`the total of "${col.meaning}" would change from ${s[`a${i}`]} to ${s[`b${i}`]}`);
    });
  }
  return reasons;
}

/** POST /datasets/{dataset}/versions/{version}/activate */
async function activate({ db, log }, tenantId, name, versionText) {
  const { dataset, saved } = await requireSaved(db, tenantId, name, versionText);
  const body = { dataset: dataset.dataset, active_version: saved.version };
  if (dataset.active_version === saved.version) return body;

  // Build first if the version has never been built (outside the switch transaction).
  if (!(await jobsDb.currentBuild(db, saved.id))) {
    const jobId = await jobsDb.enqueue(db, { tenantId, versionId: saved.id, status: 'running' });
    const outcome = await runBuild({ db, log }, { id: jobId, tenant_id: tenantId, version_id: saved.id });
    if (outcome.status !== 'succeeded') {
      throw new Problem(409, 'build_failed', 'The version could not be built', `${outcome.error} (job ${jobId})`);
    }
  }

  const switched = await withTransaction(db, async (c) => {
    const locked = await registry.lockDatasetById(c, dataset.id);
    if (locked.active_version === saved.version) return false;
    const nextBuild = await jobsDb.currentBuild(c, saved.id);
    if (locked.active_version) {
      const current = await registry.getVersion(c, locked.id, locked.active_version);
      const currentBuild = await jobsDb.currentBuild(c, current.id);
      const reasons = currentBuild ? await compareBuilds(c, current, currentBuild, saved, nextBuild) : [];
      if (reasons.length) {
        throw new Problem(409, 'activation_refused', 'Activation refused',
          `Version ${saved.version} was not activated; readers stay on version ${current.version}: ${reasons.join('; ')}.`);
      }
    }
    await pointViewAt(c, locked.id, saved.id);
    await c.query('UPDATE datasets SET active_version = $2 WHERE id = $1', [locked.id, saved.version]);
    await c.query('INSERT INTO activations (dataset_id, version, previous_version) VALUES ($1, $2, $3)',
      [locked.id, saved.version, locked.active_version]);
    return true;
  });
  if (switched) log.info({ dataset: dataset.dataset, active_version: saved.version, previous: dataset.active_version }, 'version activated');
  return body;
}

/** POST /datasets/{dataset}/versions/{version}/rollback */
async function rollback({ db, log }, tenantId, name, versionText) {
  const { dataset, saved } = await requireSaved(db, tenantId, name, versionText);
  const previous = await withTransaction(db, async (c) => {
    const locked = await registry.lockDatasetById(c, dataset.id);
    if (locked.active_version !== saved.version) {
      throw new Problem(409, 'not_active', 'Not the active version',
        `Version ${saved.version} is not the active version${locked.active_version ? ` (version ${locked.active_version} is)` : ''}, so there is nothing to roll back.`);
    }
    const { rows: stack } = await c.query(
      `SELECT id, version FROM activations WHERE dataset_id = $1 AND rolled_back_at IS NULL ORDER BY id DESC LIMIT 2`,
      [locked.id],
    );
    const before = stack[1];
    if (!before) {
      throw new Problem(409, 'nothing_to_roll_back_to', 'Nothing to roll back to',
        `Version ${saved.version} is the first version activated for "${dataset.dataset}"; there is no earlier one to switch back to.`);
    }
    const target = await registry.getVersion(c, locked.id, before.version);
    if (!(await jobsDb.currentBuild(c, target.id))) {
      throw new Problem(409, 'not_built', 'Not built', `Version ${before.version} has no completed build to switch back to.`);
    }
    await c.query('UPDATE activations SET rolled_back_at = now() WHERE id = $1', [stack[0].id]);
    await pointViewAt(c, locked.id, target.id);
    await c.query('UPDATE datasets SET active_version = $2 WHERE id = $1', [locked.id, before.version]);
    return before.version;
  });
  log.info({ dataset: dataset.dataset, from: saved.version, active_version: previous }, 'version rolled back');
  return { dataset: dataset.dataset, active_version: previous };
}

module.exports = { activate, rollback, compareBuilds };
