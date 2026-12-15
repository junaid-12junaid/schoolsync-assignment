'use strict';
/**
 * Suggestions and approvals: check a design against the raw rows, decide, and save approved
 * designs as numbered, immutable versions.
 *
 * The checks (pure functions, src/rules) run outside any transaction: they only read raw rows.
 * Choosing what changed and the version number happens inside one transaction, under the dataset
 * row lock, so concurrent requests for the same dataset are numbered 1, 2, 3 with no gaps or twins,
 * and "the same design twice" is compared against the version that is really the latest.
 */
const crypto = require('node:crypto');
const { withTransaction } = require('../db/pool');
const raw = require('../db/raw');
const registry = require('../db/registry');
const { runChecks, decide, failingDataChecks } = require('../rules/checks');
const { normalizeDesign, fingerprint, diffDesigns, applyOverrides, designProblems } = require('../rules/design');
const { parseSuggestion, parseApproval, invalid } = require('../http/validate');
const { Problem, notFound } = require('../http/problem');

/** The SuggestionResult body for a stored suggestion row. */
function toResult(row) {
  return {
    suggestion_id: row.id,
    dataset: row.dataset,
    decision: row.decision,
    version: row.version,
    change_type: row.change_type,
    checks: row.checks,
  };
}

async function checkAgainstRows(db, tenantId, dataset, columns) {
  const rows = await raw.loadRows(db, tenantId, dataset, columns.map((c) => c.source_name));
  return runChecks(columns, rows);
}

/**
 * Inside the dataset lock: is this design new, and if so which number and change does it get?
 * Identical to the latest version → that version, change_type null, nothing new saved.
 */
function planVersion(dataset, latest, columns, changeType) {
  const fp = fingerprint(columns);
  if (latest && latest.fingerprint === fp) return { version: latest.version, changeType: null, fingerprint: fp, isNew: false };
  return { version: dataset.latest_version + 1, changeType, fingerprint: fp, isNew: true };
}

/** POST /suggestions */
async function submit({ db, log }, tenantId, body) {
  const suggestion = parseSuggestion(body, tenantId);
  const columns = normalizeDesign(suggestion.columns);
  if (!(await raw.datasetHasRows(db, tenantId, suggestion.dataset))) {
    throw notFound(`Your school group has no raw rows for dataset "${suggestion.dataset}".`);
  }
  const started = Date.now();
  const checks = await checkAgainstRows(db, tenantId, suggestion.dataset, columns);
  const checkMs = Date.now() - started;

  const row = await withTransaction(db, async (client) => {
    const dataset = await registry.lockDataset(client, tenantId, suggestion.dataset);
    const latest = await registry.latestVersion(client, dataset.id);
    const diff = diffDesigns(latest?.columns ?? null, columns);
    const decision = decide(checks, { changeNeedsPerson: diff.needsPerson });
    const id = crypto.randomUUID();

    if (decision !== 'approved') {
      return registry.insertSuggestion(client, {
        id, tenantId, dataset: suggestion.dataset, submitted: suggestion.columns, columns, decision, checks,
        changeType: diff.changeType, version: null,
      });
    }
    const plan = planVersion(dataset, latest, columns, diff.changeType);
    const saved = await registry.insertSuggestion(client, {
      id, tenantId, dataset: suggestion.dataset, submitted: suggestion.columns, columns, decision, checks,
      changeType: plan.changeType, version: plan.version,
    });
    if (plan.isNew) {
      await registry.insertVersion(client, { dataset, columns, fingerprint: plan.fingerprint, changeType: plan.changeType, suggestionId: id });
    }
    return saved;
  });

  log.info({
    suggestion_id: row.id, dataset: row.dataset, decision: row.decision, version: row.version,
    change_type: row.change_type, failed_checks: checks.filter((c) => !c.passed).map((c) => `${c.check}:${c.column ?? '-'}`),
    check_ms: checkMs,
  }, 'suggestion checked');
  return toResult(row);
}

/** GET /suggestions/{id} */
async function get({ db }, tenantId, id) {
  const row = await registry.getSuggestion(db, tenantId, id);
  if (!row) throw notFound('There is no such suggestion for your school group.');
  return toResult(row);
}

function alreadyApproved(row) {
  return new Problem(409, 'already_approved', 'Already approved',
    `This suggestion was already approved and saved as version ${row.version}. Send a new suggestion to change the design.`);
}

/** POST /suggestions/{id}/approve */
async function approve({ db, log }, tenantId, id, body) {
  const approval = parseApproval(body);
  const original = await registry.getSuggestion(db, tenantId, id);
  if (!original) throw notFound('There is no such suggestion for your school group.');
  if (original.decision === 'approved') throw alreadyApproved(original);

  const { columns: merged, unknown } = applyOverrides(original.columns, approval.columns ?? []);
  const problems = [
    ...unknown.map((n) => `columns: "${n}" is not a column of this suggestion (columns are matched by source_name)`),
    ...designProblems(merged),
  ];
  if (problems.length) throw invalid('invalid_approval', 'The approval is not valid', problems);
  const columns = normalizeDesign(merged);

  const checks = await checkAgainstRows(db, tenantId, original.dataset, columns);
  const failing = failingDataChecks(checks);
  if (failing.length) {
    // Nothing is saved. The problem carries the new result so the person can see what still fails.
    const dataset = await registry.findDataset(db, tenantId, original.dataset);
    const latest = dataset ? await registry.latestVersion(db, dataset.id) : null;
    const result = {
      suggestion_id: original.id, dataset: original.dataset, decision: original.decision, version: null,
      change_type: diffDesigns(latest?.columns ?? null, columns).changeType, checks,
    };
    log.info({ suggestion_id: id, failed_checks: failing.map((c) => `${c.check}:${c.column ?? '-'}`) }, 'approval refused');
    throw new Problem(409, 'checks_failed', 'Data checks still fail',
      `The approval was not saved: ${failing.map((c) => `${c.check}${c.column ? ` on "${c.column}"` : ''} (${c.failed} of ${c.checked})`).join(', ')} still fail. A person can accept leading_zeros and date_ambiguous, but not these.`,
      { result });
  }

  const row = await withTransaction(db, async (client) => {
    const current = await registry.getSuggestion(client, tenantId, id, { forUpdate: true });
    if (current.decision === 'approved') throw alreadyApproved(current);
    const dataset = await registry.lockDataset(client, tenantId, original.dataset);
    const latest = await registry.latestVersion(client, dataset.id);
    const diff = diffDesigns(latest?.columns ?? null, columns);
    const plan = planVersion(dataset, latest, columns, diff.changeType);
    const saved = await registry.markApproved(client, {
      id, columns, checks, changeType: plan.changeType, version: plan.version, approvedBy: approval.approved_by,
    });
    if (plan.isNew) {
      await registry.insertVersion(client, { dataset, columns, fingerprint: plan.fingerprint, changeType: plan.changeType, suggestionId: id });
    }
    return saved;
  });

  log.info({ suggestion_id: id, dataset: row.dataset, version: row.version, change_type: row.change_type, approved_by: row.approved_by }, 'suggestion approved');
  return toResult(row);
}

module.exports = { submit, get, approve, toResult };
