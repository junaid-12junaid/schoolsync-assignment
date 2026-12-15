'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  quoteIdentifier, assertSafeIdentifier, cleanTable, stagingTable, cleanColumn, SYSTEM_COLUMNS,
} = require('../../src/rules/identifiers');
const { MEANINGS } = require('../../src/rules/design');

const HOSTILE = [
  'marks; DROP TABLE raw_records', 'marks"; DROP TABLE raw_records; --', 'Robert\'); DROP TABLE students;--',
  'Marks', 'a b', '', '1abc', 'x'.repeat(64), '__proto__; select', 'ct_1"', 'é', null, undefined, 42,
];

describe('names from client data never become SQL', () => {
  it('rejects every hostile or unusual identifier', () => {
    for (const name of HOSTILE) assert.throws(() => assertSafeIdentifier(name), /unsafe SQL identifier/, String(name));
  });

  it('quotes safe identifiers', () => {
    assert.equal(quoteIdentifier('marks'), '"marks"');
    assert.equal(quoteIdentifier('_x9'), '"_x9"');
  });

  it('builds table names only from our own numeric version id', () => {
    assert.equal(cleanTable(17), '"clean"."ct_17"');
    assert.equal(cleanTable('17'), '"clean"."ct_17"');
    assert.equal(stagingTable(17n), '"clean"."ct_17_staging"');
    for (const bad of ['1; DROP TABLE raw_records', 'abc', '1.5', 0, -3]) {
      assert.throws(() => cleanTable(bad), undefined, String(bad));
    }
  });

  it('names clean columns by meaning, a closed list, never by source_name', () => {
    assert.equal(cleanColumn({ source_name: 'marks; DROP TABLE raw_records', meaning: 'marks' }), '"marks"');
    assert.throws(() => cleanColumn({ source_name: 'x', meaning: 'marks; DROP TABLE raw_records' }), /unknown meaning/);
  });

  it('every meaning is itself a safe identifier and none clashes with a system column', () => {
    for (const m of MEANINGS) {
      assert.doesNotThrow(() => assertSafeIdentifier(m), m);
      assert.ok(!SYSTEM_COLUMNS.includes(m), m);
    }
  });
});
