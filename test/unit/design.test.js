'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { fingerprint, designProblems, applyOverrides, diffDesigns, normalizeColumn } = require('../../src/rules/design');

const col = (source_name, meaning, type = 'text', extra = {}) => ({
  source_name, meaning, type, can_be_empty: true, part_of_id: false, ...extra,
});
const v1 = [
  col('Code', 'student_id', 'text', { part_of_id: true, can_be_empty: false }),
  col('Marks', 'marks', 'integer', { empty_values: ['AB'] }),
];

describe('rule 8: same design, same fingerprint', () => {
  it('ignores column order and the AI confidence score', () => {
    const a = [{ ...v1[0], confidence: 0.4 }, v1[1]];
    const b = [v1[1], { ...v1[0], confidence: 0.99 }];
    assert.equal(fingerprint(a), fingerprint(b));
  });

  it('treats empty_values as a set of trimmed strings', () => {
    const a = [col('M', 'marks', 'integer', { empty_values: ['AB', 'NA'] })];
    const b = [col('M', 'marks', 'integer', { empty_values: [' NA', 'AB', 'AB'] })];
    const none = [col('M', 'marks', 'integer')];
    const emptyList = [col('M', 'marks', 'integer', { empty_values: [] })];
    assert.equal(fingerprint(a), fingerprint(b));
    assert.equal(fingerprint(none), fingerprint(emptyList));
  });

  it('changes when any design field changes, including empty_values', () => {
    const base = fingerprint(v1);
    assert.notEqual(fingerprint([v1[0], { ...v1[1], empty_values: [] }]), base);
    assert.notEqual(fingerprint([v1[0], { ...v1[1], type: 'decimal' }]), base);
    assert.notEqual(fingerprint([v1[0], { ...v1[1], part_of_id: true }]), base);
    assert.notEqual(fingerprint([v1[0], { ...v1[1], meaning: 'max_marks' }]), base);
  });

  it('ignores a format on a non-date column, but not on a date', () => {
    assert.equal(fingerprint([col('M', 'marks', 'integer', { format: 'DD/MM/YYYY' })]), fingerprint([col('M', 'marks', 'integer')]));
    assert.notEqual(
      fingerprint([col('D', 'date', 'date', { format: 'DD/MM/YYYY' })]),
      fingerprint([col('D', 'date', 'date', { format: 'MM/DD/YYYY' })]),
    );
  });

  it('a source name with SQL in it is just data', () => {
    const n = normalizeColumn(col('marks; DROP TABLE raw_records', 'marks', 'integer'));
    assert.equal(n.source_name, 'marks; DROP TABLE raw_records');
  });
});

describe('design validation (422 cases)', () => {
  it('accepts a valid design', () => {
    assert.deepEqual(designProblems(v1), []);
  });

  it('rejects two columns with the same source_name or meaning', () => {
    assert.match(designProblems([col('A', 'marks'), col('A', 'other')]).join(), /share the source_name "A"/);
    assert.match(designProblems([col('A', 'marks'), col('B', 'marks')]).join(), /share the meaning "marks"/);
  });

  it('rejects unknown meanings and types', () => {
    assert.match(designProblems([col('A', 'grade')]).join(), /unknown meaning/);
    assert.match(designProblems([col('A', 'marks', 'number')]).join(), /unknown type/);
  });

  it('rejects a date without a valid format', () => {
    assert.match(designProblems([col('D', 'date', 'date')]).join(), /needs a format/);
    assert.match(designProblems([col('D', 'date', 'date', { format: 'YYYY/MM/DD' })]).join(), /needs a format/);
    assert.match(designProblems([col('D', 'date', 'date', { format: 'toString' })]).join(), /needs a format/);
    assert.deepEqual(designProblems([col('D', 'date', 'date', { format: 'DD-Mon-YYYY' })]), []);
  });
});

describe('approval overrides', () => {
  it('change only the fields given, matched by source_name', () => {
    const { columns, unknown } = applyOverrides(v1, [{ source_name: 'Marks', type: 'decimal' }]);
    assert.deepEqual(columns[1], { ...v1[1], type: 'decimal' });
    assert.deepEqual(columns[0], v1[0]);
    assert.deepEqual(unknown, []);
  });

  it('report overrides for columns that do not exist', () => {
    assert.deepEqual(applyOverrides(v1, [{ source_name: 'Nope', type: 'text' }]).unknown, ['Nope']);
  });

  it('can not rename a column, and do not change the input', () => {
    const before = structuredClone(v1);
    const { columns } = applyOverrides(v1, [{ source_name: 'Code', part_of_id: false }]);
    assert.equal(columns[0].source_name, 'Code');
    assert.equal(columns[0].part_of_id, false);
    assert.deepEqual(v1, before);
  });
});

describe('rule 9 and 10: what changed, and whether a person must look', () => {
  it('first_version when there is no earlier version', () => {
    assert.deepEqual(diffDesigns(null, v1), { changeType: 'first_version', needsPerson: false, reasons: [] });
  });

  it('null when nothing changed (confidence and order do not count)', () => {
    const same = [{ ...v1[1], confidence: 0.1 }, v1[0]];
    assert.equal(diffDesigns(v1, same).changeType, null);
  });

  it('column_added for new columns only', () => {
    const d = diffDesigns(v1, [...v1, col('House', 'house')]);
    assert.equal(d.changeType, 'column_added');
    assert.equal(d.needsPerson, false);
  });

  it('column_added that adds a column to the ID needs a person', () => {
    const d = diffDesigns(v1, [...v1, col('Subject', 'subject', 'text', { part_of_id: true })]);
    assert.equal(d.changeType, 'column_added');
    assert.equal(d.needsPerson, true);
  });

  it('column_removed of an optional column is fine; of a required column needs a person', () => {
    const withHouse = [...v1, col('House', 'house'), col('DOB', 'date_of_birth', 'date', { format: 'DD-MM-YYYY', can_be_empty: false })];
    const optional = diffDesigns(withHouse, withHouse.filter((c) => c.source_name !== 'House'));
    assert.equal(optional.changeType, 'column_removed');
    assert.equal(optional.needsPerson, false);
    const required = diffDesigns(withHouse, withHouse.filter((c) => c.source_name !== 'DOB'));
    assert.equal(required.changeType, 'column_removed');
    assert.equal(required.needsPerson, true);
    assert.match(required.reasons.join(), /removes "DOB"/);
  });

  it('removing an ID column changes the ID and needs a person', () => {
    const d = diffDesigns(v1, [v1[1]]);
    assert.equal(d.changeType, 'column_removed');
    assert.equal(d.needsPerson, true);
  });

  it('column_renamed: one out, one in, same meaning and type', () => {
    const d = diffDesigns(v1, [v1[0], { ...v1[1], source_name: 'Score' }]);
    assert.equal(d.changeType, 'column_renamed');
    assert.equal(d.needsPerson, false);
  });

  it('renaming an ID column keeps the ID unchanged', () => {
    const d = diffDesigns(v1, [{ ...v1[0], source_name: 'Admission No' }, v1[1]]);
    assert.equal(d.changeType, 'column_renamed');
    assert.equal(d.needsPerson, false);
  });

  it('one out and one in with a different type is other', () => {
    const d = diffDesigns(v1, [v1[0], { ...v1[1], source_name: 'Score', type: 'decimal' }]);
    assert.equal(d.changeType, 'other');
    assert.equal(d.needsPerson, true);
  });

  it('type_widened only for integer -> decimal with nothing else changed', () => {
    const widened = diffDesigns(v1, [v1[0], { ...v1[1], type: 'decimal' }]);
    assert.equal(widened.changeType, 'type_widened');
    assert.equal(widened.needsPerson, false);
    assert.equal(diffDesigns(v1, [v1[0], { ...v1[1], type: 'decimal', empty_values: [] }]).changeType, 'other');
    const narrowed = [v1[0], { ...v1[1], type: 'decimal' }];
    assert.equal(diffDesigns(narrowed, v1).changeType, 'other'); // decimal -> integer loses data
    assert.equal(diffDesigns(v1, [v1[0], { ...v1[1], type: 'text' }]).changeType, 'other');
  });

  it('other for any other field change, which always needs a person', () => {
    const d = diffDesigns(v1, [v1[0], { ...v1[1], can_be_empty: false }]);
    assert.equal(d.changeType, 'other');
    assert.equal(d.needsPerson, true);
  });

  it('changing which columns form the ID needs a person', () => {
    const d = diffDesigns(v1, [{ ...v1[0], part_of_id: false }, { ...v1[1], part_of_id: true }]);
    assert.equal(d.changeType, 'other');
    assert.equal(d.needsPerson, true);
    assert.match(d.reasons.join(), /ID/);
  });

  it('added and removed together is other', () => {
    const d = diffDesigns(v1, [v1[0], col('House', 'house'), col('Room', 'room')]);
    assert.equal(d.changeType, 'other');
  });
});
