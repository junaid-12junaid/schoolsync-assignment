'use strict';
/**
 * Day 1 "done when": every wrong AI suggestion in suggestions/ is caught by a unit test.
 *
 * Runs the pure rules over the real seed rows, read straight from seed/*.sql.gz (no database),
 * and pins the exact numbers, the human fixes that make each suggestion pass, and what changes
 * between term 1 and term 2.
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runChecks, decide, failingDataChecks } = require('../../src/rules/checks');
const { applyOverrides, diffDesigns, designProblems } = require('../../src/rules/design');
const { readSeedFile } = require('../../scripts/lib/seed-file');

const ROOT = path.resolve(__dirname, '../..');
const GV = 'green_valley';
const SR = 'sunrise';

/** The fixes a person makes to the term 1 suggestions that need review (as in tests/public/conftest.py). */
const TERM1_FIXES = {
  [`${GV}/students`]: [{ source_name: 'Roll_No', type: 'text' }, { source_name: 'Section', part_of_id: true }],
  [`${GV}/exam_marks`]: [
    { source_name: 'Marks', empty_values: ['AB'] },
    { source_name: 'Subject', part_of_id: true },
    { source_name: 'Exam', part_of_id: true },
  ],
  [`${SR}/classes`]: [{ source_name: 'Std', type: 'text' }],
  [`${SR}/exam_marks`]: [{ source_name: 'Score', can_be_empty: true }],
};

const suggestion = (term, tenant, dataset) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'suggestions', `term_${term}`, `${tenant}_${dataset}.json`), 'utf8'));
const find = (checks, check, column = null) => checks.find((c) => c.check === check && c.column === column);
const failing = (checks) => checks.filter((c) => !c.passed).map((c) => `${c.check}:${c.column ?? ''}`).sort();

let term1;
let term2;

/** Rows grouped by tenant/dataset. */
function group(files) {
  const out = new Map();
  for (const row of files.flatMap((f) => readSeedFile(path.join(ROOT, f)))) {
    const key = `${row.tenant_id}/${row.dataset}`;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(row);
  }
  return out;
}

before(() => {
  term1 = group(['seed/green_valley.sql.gz', 'seed/sunrise.sql.gz']);
  term2 = group(['seed/green_valley.sql.gz', 'seed/sunrise.sql.gz', 'seed/term_2/green_valley.sql.gz']);
});

function check1(tenant, dataset, overrides = []) {
  const columns = applyOverrides(suggestion(1, tenant, dataset).columns, overrides).columns;
  return runChecks(columns, term1.get(`${tenant}/${dataset}`));
}

/** The design saved as version 1 for each term 1 table (after a person's fixes, where needed). */
function term1Design(tenant, dataset) {
  return applyOverrides(suggestion(1, tenant, dataset).columns, TERM1_FIXES[`${tenant}/${dataset}`] ?? []).columns;
}

describe('term 1 suggestions', () => {
  it('every suggestion file is a valid design', () => {
    for (const dir of ['term_1', 'term_2']) {
      for (const f of fs.readdirSync(path.join(ROOT, 'suggestions', dir))) {
        const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'suggestions', dir, f), 'utf8'));
        assert.deepEqual(designProblems(s.columns), [], f);
      }
    }
  });

  it('Green Valley students: Roll_No typed as integer loses leading zeros, and Roll_No alone repeats', () => {
    const checks = check1(GV, 'students');
    assert.equal(decide(checks), 'needs_review');
    assert.deepEqual(failing(checks), ['id_unique:', 'leading_zeros:Roll_No']);
    const zeros = find(checks, 'leading_zeros', 'Roll_No');
    assert.equal(zeros.failed, 2001);
    assert.equal(zeros.checked, 2001);
    // The values all convert to integers: type_cast alone would have let "000123" become 123.
    assert.equal(find(checks, 'type_cast', 'Roll_No').passed, true);
    const dup = find(checks, 'id_unique');
    assert.equal(dup.failed, 1);
    assert.deepEqual(dup.sample_rows, [{ source_file: 'gv_students_2026.xlsx', source_row: 418 }]);
  });

  it('Green Valley students: fixing only the type still leaves the repeated ID, which blocks approval', () => {
    const checks = check1(GV, 'students', [{ source_name: 'Roll_No', type: 'text' }]);
    assert.deepEqual(failingDataChecks(checks).map((c) => c.check), ['id_unique']);
  });

  it('Green Valley students: with Roll_No as text and Section in the ID, every check passes', () => {
    const checks = check1(GV, 'students', TERM1_FIXES[`${GV}/students`]);
    assert.equal(decide(checks), 'approved');
  });

  it('Green Valley attendance: 125 dates in another format are within the 0.1% limit; approved', () => {
    const checks = check1(GV, 'attendance');
    assert.equal(decide(checks), 'approved');
    const cast = find(checks, 'type_cast', 'Date');
    assert.equal(cast.passed, true);
    assert.equal(cast.failed, 125);
    assert.equal(cast.checked, 250000);
    assert.equal(cast.sample_rows.length, 10);
    // Plenty of days after the 12th prove the order is day-first.
    assert.equal(find(checks, 'date_ambiguous', 'Date').passed, true);
  });

  it('Green Valley exam marks: "AB" makes 0.8% of Marks fail as integers, and Roll_No alone is not an ID', () => {
    const checks = check1(GV, 'exam_marks');
    assert.equal(decide(checks), 'needs_review');
    assert.deepEqual(failing(checks), ['id_unique:', 'type_cast:Marks']);
    const cast = find(checks, 'type_cast', 'Marks');
    assert.equal(cast.failed, 160);
    assert.equal(cast.checked, 20000);
    assert.equal(cast.failure_rate, 0.008);
    assert.equal(find(checks, 'id_unique').failed, 18000);
  });

  it('Green Valley exam marks: "AB" as empty and a three-column ID pass every check', () => {
    const checks = check1(GV, 'exam_marks', TERM1_FIXES[`${GV}/exam_marks`]);
    assert.equal(decide(checks), 'approved');
    assert.equal(find(checks, 'type_cast', 'Marks').checked, 20000 - 160);
  });

  it('Green Valley classes: correct as suggested', () => {
    assert.equal(decide(check1(GV, 'classes')), 'approved');
  });

  it('Sunrise classes: Std as integer fails on LKG and UKG', () => {
    const checks = check1(SR, 'classes');
    assert.deepEqual(failing(checks), ['type_cast:Std']);
    const cast = find(checks, 'type_cast', 'Std');
    assert.equal(cast.failed, 2);
    assert.equal(cast.checked, 14);
    assert.equal(decide(check1(SR, 'classes', TERM1_FIXES[`${SR}/classes`])), 'approved');
  });

  it('Sunrise exam marks: every exam date reads both ways, and 95 scores are blank', () => {
    const checks = check1(SR, 'exam_marks');
    assert.equal(decide(checks), 'needs_review');
    assert.deepEqual(failing(checks), ['date_ambiguous:Exam_Date', 'not_empty:Score']);
    const amb = find(checks, 'date_ambiguous', 'Exam_Date');
    assert.equal(amb.failed, 8640);
    assert.equal(amb.checked, 8640);
    assert.equal(find(checks, 'not_empty', 'Score').failed, 95);
  });

  it('Sunrise exam marks: allowing blank scores leaves only the judgement call on dates, which a person may accept', () => {
    const checks = check1(SR, 'exam_marks', TERM1_FIXES[`${SR}/exam_marks`]);
    assert.equal(decide(checks), 'needs_review');
    assert.deepEqual(failing(checks), ['date_ambiguous:Exam_Date']);
    assert.deepEqual(failingDataChecks(checks), []);
  });

  it('Sunrise attendance and students: correct as suggested', () => {
    const att = check1(SR, 'attendance');
    assert.equal(decide(att), 'approved');
    assert.equal(find(att, 'type_cast', 'Present?').failed, 0);
    assert.equal(decide(check1(SR, 'students')), 'approved');
  });
});

describe('term 2 suggestions, against term 1 + term 2 rows and the term 1 versions', () => {
  function term2Result(tenant, dataset) {
    const columns = suggestion(2, tenant, dataset).columns;
    const checks = runChecks(columns, term2.get(`${tenant}/${dataset}`));
    const diff = diffDesigns(term1Design(tenant, dataset), columns);
    return { checks, diff, decision: decide(checks, { changeNeedsPerson: diff.needsPerson }) };
  }

  it('Green Valley exam marks: half marks widen Marks from integer to decimal; approved automatically', () => {
    const { checks, diff, decision } = term2Result(GV, 'exam_marks');
    assert.equal(diff.changeType, 'type_widened');
    assert.equal(decision, 'approved');
    assert.equal(find(checks, 'type_cast', 'Marks').failed, 0);
  });

  it('Green Valley students: the new House column is an addition; approved automatically', () => {
    const { diff, decision } = term2Result(GV, 'students');
    assert.equal(diff.changeType, 'column_added');
    assert.equal(decision, 'approved');
  });

  it('Sunrise students: dropping DOB, which could not be empty, needs a person', () => {
    const { checks, diff, decision } = term2Result(SR, 'students');
    assert.deepEqual(failing(checks), []);
    assert.equal(diff.changeType, 'column_removed');
    assert.equal(diff.needsPerson, true);
    assert.equal(decision, 'needs_review');
  });

  it('Sunrise attendance: taking the date out of the ID changes the ID, and the ID then repeats', () => {
    const { checks, diff, decision } = term2Result(SR, 'attendance');
    assert.equal(diff.changeType, 'other');
    assert.equal(diff.needsPerson, true);
    assert.equal(decision, 'needs_review');
    const dup = find(checks, 'id_unique');
    assert.equal(dup.failed, 89280);
    assert.deepEqual(failingDataChecks(checks).map((c) => c.check), ['id_unique']); // so approval must refuse
  });
});
