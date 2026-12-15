'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runChecks, decide, failingDataChecks } = require('../../src/rules/checks');
const { readValue, emptyMarkers } = require('../../src/rules/values');

/** A suggested column with sensible defaults. */
const col = (source_name, meaning, type = 'text', extra = {}) => ({
  source_name, meaning, type, can_be_empty: true, part_of_id: false, ...extra,
});
/** Raw rows from plain objects, numbered from 1 in test.csv. */
const rows = (...data) => data.map((row_data, i) => ({ source_file: 'test.csv', source_row: i + 1, row_data }));
const find = (checks, check, column = null) => checks.find((c) => c.check === check && c.column === column);

describe('empty values', () => {
  it('missing, whitespace and listed markers are empty; other values are trimmed', () => {
    const c = col('Marks', 'marks', 'integer', { empty_values: [' AB '] });
    const m = emptyMarkers(c);
    assert.equal(readValue({}, c, m), null);
    assert.equal(readValue({ Marks: '   ' }, c, m), null);
    assert.equal(readValue({ Marks: 'AB' }, c, m), null);
    assert.equal(readValue({ Marks: ' AB ' }, c, m), null);
    assert.equal(readValue({ Marks: 'ab' }, c, m), 'ab'); // markers are exact
    assert.equal(readValue({ Marks: ' 78 ' }, c, m), '78');
    assert.equal(readValue({ Marks: null }, c, m), null);
  });

  it('never reads inherited properties: "constructor" and "__proto__" are ordinary keys', () => {
    const c = col('constructor', 'other');
    assert.equal(readValue({}, c, emptyMarkers(c)), null);
    const p = col('__proto__', 'other');
    assert.equal(readValue(JSON.parse('{"__proto__": "x"}'), p, emptyMarkers(p)), 'x');
    assert.equal(readValue({}, p, emptyMarkers(p)), null);
  });
});

describe('rule 1: type_cast and the 0.1% limit', () => {
  const marks = (n, bad) => rows(...Array.from({ length: n }, (_, i) => ({ Code: `S${i}`, Marks: i < bad ? 'x' : String(i) })));

  it('passes with exactly 1 failure in 1,000 non-empty values, and still records it', () => {
    const c = find(runChecks([col('Marks', 'marks', 'integer')], marks(1000, 1)), 'type_cast', 'Marks');
    assert.equal(c.passed, true);
    assert.equal(c.failed, 1);
    assert.equal(c.checked, 1000);
    assert.equal(c.failure_rate, 0.001);
    assert.deepEqual(c.sample_rows, [{ source_file: 'test.csv', source_row: 1 }]);
  });

  it('fails with 2 failures in 1,000', () => {
    const c = find(runChecks([col('Marks', 'marks', 'integer')], marks(1000, 2)), 'type_cast', 'Marks');
    assert.equal(c.passed, false);
    assert.equal(c.failed, 2);
  });

  it('counts only non-empty values, so empty markers lower the denominator', () => {
    const data = rows({ Marks: '10' }, { Marks: 'AB' }, { Marks: '' }, { Marks: 'AB' });
    const asIs = find(runChecks([col('Marks', 'marks', 'integer')], data), 'type_cast', 'Marks');
    assert.equal(asIs.checked, 3);
    assert.equal(asIs.failed, 2);
    const fixed = find(runChecks([col('Marks', 'marks', 'integer', { empty_values: ['AB'] })], data), 'type_cast', 'Marks');
    assert.equal(fixed.checked, 1);
    assert.equal(fixed.failed, 0);
    assert.equal(fixed.passed, true);
  });

  it('reports at most 10 sample rows, lowest first, even when rows arrive out of order', () => {
    const data = rows(...Array.from({ length: 30 }, () => ({ Marks: 'x' }))).reverse();
    const c = find(runChecks([col('Marks', 'marks', 'integer')], data), 'type_cast', 'Marks');
    assert.equal(c.failed, 30);
    assert.deepEqual(c.sample_rows.map((r) => r.source_row), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('orders rows by source_file before source_row', () => {
    const data = [
      { source_file: 'b.csv', source_row: 1, row_data: { Marks: 'x' } },
      { source_file: 'a.csv', source_row: 9, row_data: { Marks: 'x' } },
    ];
    const c = find(runChecks([col('Marks', 'marks', 'integer')], data), 'type_cast', 'Marks');
    assert.deepEqual(c.sample_rows, [{ source_file: 'a.csv', source_row: 9 }, { source_file: 'b.csv', source_row: 1 }]);
  });

  it('has no type_cast check for text, and a failure rate of 0 with nothing to check', () => {
    assert.equal(find(runChecks([col('Name', 'student_name')], rows({ Name: 'A' })), 'type_cast', 'Name'), undefined);
    const c = find(runChecks([col('Marks', 'marks', 'integer')], rows({ Marks: '' })), 'type_cast', 'Marks');
    assert.equal(c.checked, 0);
    assert.equal(c.failure_rate, 0);
    assert.equal(c.passed, true);
  });
});

describe('rule 2: leading zeros on numeric types', () => {
  it('fails an ID like 000123 typed as integer, even though every value converts', () => {
    const checks = runChecks([col('Roll_No', 'student_id', 'integer', { part_of_id: true, can_be_empty: false })],
      rows({ Roll_No: '000123' }, { Roll_No: '000124' }, { Roll_No: '125' }));
    assert.equal(find(checks, 'type_cast', 'Roll_No').passed, true);
    const z = find(checks, 'leading_zeros', 'Roll_No');
    assert.equal(z.passed, false);
    assert.equal(z.failed, 2);
    assert.equal(z.checked, 3);
    assert.equal(decide(checks), 'needs_review');
  });

  it('applies to decimals too, but never to text', () => {
    assert.equal(find(runChecks([col('Marks', 'marks', 'decimal')], rows({ Marks: '07.5' })), 'leading_zeros', 'Marks').passed, false);
    assert.equal(find(runChecks([col('Roll_No', 'student_id')], rows({ Roll_No: '000123' })), 'leading_zeros', 'Roll_No'), undefined);
  });

  it('passes "0" and "0.5"', () => {
    assert.equal(find(runChecks([col('Marks', 'marks', 'decimal')], rows({ Marks: '0' }, { Marks: '0.5' })), 'leading_zeros', 'Marks').passed, true);
  });
});

describe('rule 3: dates', () => {
  const dates = (...values) => rows(...values.map((d) => ({ Date: d })));
  const dateCol = (format) => col('Date', 'date', 'date', { format });

  it('a format that fits most rows passes under the 0.1% rule; the misfits are counted', () => {
    const values = Array.from({ length: 1000 }, (_, i) => `${String((i % 28) + 1).padStart(2, '0')}/06/2026`);
    values[500] = '2026-06-16';
    const c = find(runChecks([dateCol('DD/MM/YYYY')], dates(...values)), 'type_cast', 'Date');
    assert.equal(c.passed, true);
    assert.equal(c.failed, 1);
    assert.deepEqual(c.sample_rows, [{ source_file: 'test.csv', source_row: 501 }]);
  });

  it('the wrong order fails type_cast when some days are past the 12th', () => {
    const c = find(runChecks([dateCol('MM/DD/YYYY')], dates('25/08/2026', '13/01/2026')), 'type_cast', 'Date');
    assert.equal(c.passed, false);
    assert.equal(c.failed, 2);
  });

  it('flags the column when every converted date also reads the other way round', () => {
    const checks = runChecks([dateCol('DD/MM/YYYY')], dates('05/07/2026', '06/07/2026', '10/12/2026'));
    const a = find(checks, 'date_ambiguous', 'Date');
    assert.equal(a.passed, false);
    assert.equal(a.checked, 3);
    assert.equal(a.failed, 3);
    assert.equal(a.failure_rate, 1);
    assert.equal(decide(checks), 'needs_review');
  });

  it('one date past the 12th is enough evidence; the ambiguous ones are still counted', () => {
    const a = find(runChecks([dateCol('DD/MM/YYYY')], dates('05/07/2026', '25/07/2026')), 'date_ambiguous', 'Date');
    assert.equal(a.passed, true);
    assert.equal(a.checked, 2);
    assert.equal(a.failed, 1);
  });

  it('looks only at values that convert, and passes when none do', () => {
    const a = find(runChecks([dateCol('DD/MM/YYYY')], dates('05/07/2026', 'not a date')), 'date_ambiguous', 'Date');
    assert.equal(a.checked, 1);
    assert.equal(a.passed, false);
    const none = find(runChecks([dateCol('DD/MM/YYYY')], dates('', 'xx')), 'date_ambiguous', 'Date');
    assert.equal(none.checked, 0);
    assert.equal(none.passed, true);
  });

  it('is not reported for formats that cannot be swapped', () => {
    assert.equal(find(runChecks([dateCol('YYYY-MM-DD')], dates('2026-07-05')), 'date_ambiguous', 'Date'), undefined);
    assert.equal(find(runChecks([dateCol('DD-Mon-YYYY')], dates('05-Jul-2026')), 'date_ambiguous', 'Date'), undefined);
  });
});

describe('rule 4: not_empty', () => {
  it('counts missing, blank and marker values in a column that can not be empty', () => {
    const c = col('Score', 'marks', 'integer', { can_be_empty: false, empty_values: ['AB'] });
    const n = find(runChecks([c], rows({ Score: '5' }, { Score: '' }, {}, { Score: 'AB' }, { Score: '  ' })), 'not_empty', 'Score');
    assert.equal(n.passed, false);
    assert.equal(n.checked, 5);
    assert.equal(n.failed, 4);
    assert.deepEqual(n.sample_rows.map((r) => r.source_row), [2, 3, 4, 5]);
  });

  it('is not reported when the column may be empty', () => {
    assert.equal(find(runChecks([col('Score', 'marks', 'integer')], rows({ Score: '' })), 'not_empty', 'Score'), undefined);
  });
});

describe('rule 5: the ID', () => {
  const idCols = [col('Roll', 'student_id', 'text', { part_of_id: true }), col('Subject', 'subject', 'text', { part_of_id: true })];

  it('id_present fails when nothing is marked as the ID, and the other ID checks are left out', () => {
    const checks = runChecks([col('Roll', 'student_id')], rows({ Roll: '1' }));
    assert.equal(find(checks, 'id_present').passed, false);
    assert.equal(find(checks, 'id_not_empty'), undefined);
    assert.equal(find(checks, 'id_unique'), undefined);
    assert.equal(decide(checks), 'needs_review');
  });

  it('a column that repeats can not be the ID on its own', () => {
    const data = rows({ Roll: '1', Subject: 'Maths' }, { Roll: '1', Subject: 'Hindi' }, { Roll: '2', Subject: 'Maths' });
    const alone = find(runChecks([idCols[0], col('Subject', 'subject')], data), 'id_unique');
    assert.equal(alone.passed, false);
    assert.equal(alone.failed, 1);
    assert.deepEqual(alone.sample_rows, [{ source_file: 'test.csv', source_row: 2 }]);
    assert.equal(find(runChecks(idCols, data), 'id_unique').passed, true);
  });

  it('counts each repeat after the first occurrence, comparing trimmed values', () => {
    const data = rows({ Roll: '1', Subject: 'Maths' }, { Roll: ' 1', Subject: 'Maths ' }, { Roll: '1', Subject: 'Maths' });
    const u = find(runChecks(idCols, data), 'id_unique');
    assert.equal(u.failed, 2);
    assert.equal(u.checked, 3);
    assert.deepEqual(u.sample_rows.map((r) => r.source_row), [2, 3]);
  });

  it('does not confuse values that contain a separator', () => {
    const data = rows({ Roll: 'a|b', Subject: 'c' }, { Roll: 'a', Subject: 'b|c' });
    assert.equal(find(runChecks(idCols, data), 'id_unique').passed, true);
  });

  it('rows with an empty ID part fail id_not_empty and are left out of id_unique', () => {
    const data = rows({ Roll: '1', Subject: '' }, { Roll: '1', Subject: '' }, { Roll: '1', Subject: 'Maths' });
    const checks = runChecks(idCols, data);
    const e = find(checks, 'id_not_empty');
    assert.equal(e.passed, false);
    assert.equal(e.failed, 2);
    assert.equal(e.checked, 3);
    const u = find(checks, 'id_unique');
    assert.equal(u.checked, 1);
    assert.equal(u.passed, true);
  });
});

describe('rule 6 and ordering: every check carries its numbers', () => {
  it('lists column checks in column order, then the table checks', () => {
    const checks = runChecks([
      col('Marks', 'marks', 'integer', { can_be_empty: false }),
      col('Date', 'date', 'date', { format: 'DD/MM/YYYY' }),
      col('Roll', 'student_id', 'text', { part_of_id: true }),
    ], rows({ Marks: '1', Date: '25/01/2026', Roll: 'A' }));
    assert.deepEqual(checks.map((c) => [c.check, c.column]), [
      ['column_exists', 'Marks'], ['type_cast', 'Marks'], ['leading_zeros', 'Marks'], ['not_empty', 'Marks'],
      ['column_exists', 'Date'], ['type_cast', 'Date'], ['date_ambiguous', 'Date'],
      ['column_exists', 'Roll'],
      ['id_present', null], ['id_not_empty', null], ['id_unique', null],
    ]);
    for (const c of checks) {
      assert.deepEqual(Object.keys(c).sort(), ['check', 'checked', 'column', 'failed', 'failure_rate', 'passed', 'sample_rows']);
    }
  });
});

describe('decision', () => {
  it('rejects a suggestion with a column that is in no raw row', () => {
    const checks = runChecks([col('Roll', 'student_id', 'text', { part_of_id: true }), col('Ghost', 'other')], rows({ Roll: '1' }));
    const e = find(checks, 'column_exists', 'Ghost');
    assert.equal(e.passed, false);
    assert.equal(e.checked, 1);
    assert.equal(e.failed, 1);
    assert.equal(decide(checks), 'rejected');
  });

  it('a column present in only some rows exists', () => {
    const checks = runChecks([col('Roll', 'student_id', 'text', { part_of_id: true }), col('House', 'house')],
      rows({ Roll: '1' }, { Roll: '2', House: 'Red' }));
    assert.equal(find(checks, 'column_exists', 'House').passed, true);
    assert.equal(decide(checks), 'approved');
  });

  it('a change that needs a person turns an otherwise clean result into needs_review', () => {
    const checks = runChecks([col('Roll', 'student_id', 'text', { part_of_id: true })], rows({ Roll: '1' }));
    assert.equal(decide(checks), 'approved');
    assert.equal(decide(checks, { changeNeedsPerson: true }), 'needs_review');
  });

  it('an approval is blocked by data checks, not by judgement checks', () => {
    const checks = runChecks([
      col('Roll', 'student_id', 'integer', { part_of_id: true }),
      col('Date', 'date', 'date', { format: 'DD/MM/YYYY' }),
    ], rows({ Roll: '0001', Date: '05/07/2026' }, { Roll: '0002', Date: '06/07/2026' }));
    assert.equal(decide(checks), 'needs_review');
    assert.deepEqual(failingDataChecks(checks), []);
    const broken = runChecks([col('Roll', 'student_id', 'text', { part_of_id: true })], rows({ Roll: '1' }, { Roll: '1' }));
    assert.deepEqual(failingDataChecks(broken).map((c) => c.check), ['id_unique']);
  });
});
