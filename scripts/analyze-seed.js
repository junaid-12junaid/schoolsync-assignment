#!/usr/bin/env node
'use strict';
/**
 * Run the checking rules over every AI suggestion and the real seed data, without a database.
 *
 *   node scripts/analyze-seed.js           # term 1 suggestions against term 1 rows
 *   node scripts/analyze-seed.js --term 2  # term 2 suggestions against term 1 + term 2 rows
 *
 * Prints each suggestion's decision and every failing check with its numbers. Day 1 tool for
 * finding which suggestions are wrong, and how, before writing the unit tests that pin them.
 */
const path = require('node:path');
const fs = require('node:fs');
const { runChecks, decide } = require('../src/rules/checks');
const { designProblems } = require('../src/rules/design');
const { readSeedFile } = require('./lib/seed-file');

const ROOT = path.resolve(__dirname, '..');
const term = process.argv.includes('--term') ? Number(process.argv[process.argv.indexOf('--term') + 1]) : 1;

const seedFiles = [path.join(ROOT, 'seed/green_valley.sql.gz'), path.join(ROOT, 'seed/sunrise.sql.gz')];
if (term === 2) seedFiles.push(path.join(ROOT, 'seed/term_2/green_valley.sql.gz'));

const byDataset = new Map();
for (const row of seedFiles.flatMap(readSeedFile)) {
  const key = `${row.tenant_id}/${row.dataset}`;
  if (!byDataset.has(key)) byDataset.set(key, []);
  byDataset.get(key).push(row);
}

const dir = path.join(ROOT, 'suggestions', `term_${term}`);
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
  const s = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const rows = byDataset.get(`${s.tenant_id}/${s.dataset}`) ?? [];
  const problems = designProblems(s.columns);
  const t0 = process.hrtime.bigint();
  const checks = runChecks(s.columns, rows);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`\n${s.tenant_id}/${s.dataset}: ${rows.length.toLocaleString()} rows, checked in ${ms.toFixed(0)} ms`);
  console.log(`  decision (data only): ${decide(checks)}${problems.length ? `  INVALID: ${problems.join('; ')}` : ''}`);
  for (const c of checks.filter((x) => !x.passed)) {
    const sample = c.sample_rows.slice(0, 3).map((r) => r.source_row).join(', ');
    console.log(`  FAIL ${c.check.padEnd(14)} ${String(c.column ?? '(table)').padEnd(16)} ${c.failed}/${c.checked}`
      + ` (${(c.failure_rate * 100).toFixed(2)}%)  rows ${sample}`);
  }
  for (const c of checks.filter((x) => x.passed && x.failed > 0)) {
    console.log(`  pass ${c.check.padEnd(14)} ${String(c.column ?? '(table)').padEnd(16)} ${c.failed}/${c.checked} within the limit`);
  }
}
