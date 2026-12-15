'use strict';
/** The build's SQL generator (src/build/plan.js): no client text in SQL, parameters line up. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildPlan, activeView, sqlType } = require('../../src/build/plan');

const col = (source_name, meaning, type = 'text', extra = {}) => ({
  source_name, meaning, type, can_be_empty: false, part_of_id: false, empty_values: [], ...extra,
});

const HOSTILE = ['Roll"; DROP TABLE raw_records; --', "x'); DELETE FROM api_keys; --", '__proto__', '$1', 'a\\b', 'Ñ'];

function allSql(plan) {
  return [plan.createRows, plan.fillRows, plan.insertBad?.text, plan.insertDuplicates?.text, ...plan.createStaging,
    plan.fillStaging, plan.indexStaging, plan.counts, ...plan.swap].filter(Boolean).join('\n');
}

/** Highest $n referenced, and whether every $1..$n is referenced (PostgreSQL refuses unused ones). */
function paramsUsed(text) {
  const used = new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const max = Math.max(0, ...used);
  return { max, contiguous: Array.from({ length: max }, (_, i) => i + 1).every((n) => used.has(n)) };
}

describe('build plan', () => {
  const columns = [
    col(HOSTILE[0], 'student_id', 'text', { part_of_id: true }),
    col(HOSTILE[1], 'marks', 'integer', { can_be_empty: true, empty_values: ['ZQ_MARK'] }),
    col(HOSTILE[2], 'date', 'date', { format: 'DD/MM/YYYY', can_be_empty: true }),
    col(HOSTILE[3], 'attendance_status', 'boolean'),
    col(HOSTILE[4], 'max_marks', 'decimal'),
    col(HOSTILE[5], 'remarks', 'text', { can_be_empty: true }),
  ];
  const plan = buildPlan(42, columns);

  it('never puts a source column name, empty marker or format into the SQL text', () => {
    const sql = allSql(plan);
    for (const name of HOSTILE.filter((n) => n !== '$1')) assert.ok(!sql.includes(name), `SQL contains ${name}`);
    assert.ok(!sql.includes('ZQ_MARK'));
    assert.ok(!sql.includes('DD/MM'));
    assert.ok(!sql.includes('raw_records;'));
  });

  it('binds every client value as a parameter, numbered with no gaps', () => {
    const fill = paramsUsed(plan.fillRows);
    const values = plan.rowParams('green_valley', 'attendance');
    assert.ok(fill.contiguous);
    assert.equal(values.length, fill.max);
    assert.deepEqual(values.slice(0, 2), ['green_valley', 'attendance']);
    for (const name of HOSTILE) assert.ok(values.includes(name));
    assert.ok(values.some((v) => Array.isArray(v) && v[0] === 'ZQ_MARK'));
    assert.ok(values.includes('DD/MM/YYYY'));

    const bad = paramsUsed(plan.insertBad.text);
    assert.ok(bad.contiguous);
    assert.equal(plan.insertBad.params('job').length, bad.max);
    assert.deepEqual(plan.insertDuplicates.params('job'), ['job']);
    assert.equal(paramsUsed(plan.insertDuplicates.text).max, 1);
  });

  it('names clean tables from our numeric id and columns from the closed meaning list', () => {
    assert.match(plan.createStaging[1], /^CREATE TABLE "clean"\."ct_42_staging"/);
    assert.ok(plan.swap.includes('ALTER TABLE "clean"."ct_42_staging" RENAME TO "ct_42"'));
    for (const m of ['"student_id" text', '"marks" bigint', '"date" date', '"attendance_status" boolean', '"max_marks" numeric']) {
      assert.ok(plan.createStaging[1].includes(m), m);
    }
    assert.equal(activeView(7), '"clean"."active_7"');
    assert.throws(() => buildPlan('1; DROP TABLE x', columns));
    assert.throws(() => buildPlan(1, [col('a', 'not_a_meaning')]));
    assert.throws(() => sqlType('money'));
  });

  it('rejects empty values only where the design forbids them, and cannot_convert only for typed columns', () => {
    const bad = plan.insertBad.text;
    assert.equal((bad.match(/'empty_not_allowed'/g) ?? []).length, 3); // ID, attendance_status, max_marks
    assert.equal((bad.match(/'cannot_convert'/g) ?? []).length, 4); // marks, date, attendance_status, max_marks
  });

  it('deduplicates on the ID columns, first source_file/source_row wins', () => {
    assert.match(plan.insertDuplicates.text, /PARTITION BY v0 ORDER BY source_file COLLATE "C", source_row, raw_id/);
    const noId = buildPlan(1, [col('a', 'remarks', 'text', { can_be_empty: true })]);
    assert.equal(noId.insertDuplicates, null);
    assert.equal(noId.insertBad, null);
  });
});
