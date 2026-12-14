'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  castValue, castInteger, castDecimal, castBoolean, castDate, isAmbiguousDate, hasLeadingZero,
} = require('../../src/rules/casting');

const ok = (value) => ({ ok: true, value });
const FAIL = { ok: false };

describe('integer', () => {
  it('accepts an optional sign and leading zeros, returning an exact string', () => {
    assert.deepEqual(castInteger('-12'), ok('-12'));
    assert.deepEqual(castInteger('+7'), ok('7'));
    assert.deepEqual(castInteger('0078'), ok('78'));
    assert.deepEqual(castInteger('0'), ok('0'));
  });

  it('rejects decimals, commas, words, spaces inside and "AB"', () => {
    for (const bad of ['78.5', '1,000', 'AB', '1 000', '', '-', '+', '1e3', '0x10', '١٢']) {
      assert.deepEqual(castInteger(bad), FAIL, bad);
    }
  });

  it('rejects values that do not fit a PostgreSQL BIGINT', () => {
    assert.deepEqual(castInteger('9223372036854775807'), ok('9223372036854775807'));
    assert.deepEqual(castInteger('9223372036854775808'), FAIL);
    assert.deepEqual(castInteger('-9223372036854775808'), ok('-9223372036854775808'));
    assert.deepEqual(castInteger('-9223372036854775809'), FAIL);
  });
});

describe('decimal', () => {
  it('accepts whole numbers, fractions and a bare fractional part', () => {
    assert.deepEqual(castDecimal('78.5'), ok('78.5'));
    assert.deepEqual(castDecimal('.5'), ok('0.5'));
    assert.deepEqual(castDecimal('100'), ok('100'));
    assert.deepEqual(castDecimal('-0.50'), ok('-0.5'));
    assert.deepEqual(castDecimal('-0.0'), ok('0'));
    assert.deepEqual(castDecimal('007.50'), ok('7.5'));
  });

  it('keeps exact digits: no float rounding', () => {
    assert.deepEqual(castDecimal('0.1000000000000000055511151231257827'), ok('0.1000000000000000055511151231257827'));
    assert.deepEqual(castDecimal('12345678901234567890.25'), ok('12345678901234567890.25'));
  });

  it('rejects anything else', () => {
    for (const bad of ['AB', '78,5', '1.2.3', '100.', '.', '', 'NaN', 'Infinity', '1e5', '½']) {
      assert.deepEqual(castDecimal(bad), FAIL, bad);
    }
  });
});

describe('boolean', () => {
  it('accepts the listed words in any case', () => {
    for (const t of ['y', 'Y', 'yes', 'YES', 'true', 'True', 't', '1']) assert.deepEqual(castBoolean(t), ok(true), t);
    for (const f of ['n', 'N', 'no', 'No', 'false', 'FALSE', 'f', '0']) assert.deepEqual(castBoolean(f), ok(false), f);
  });

  it('rejects other words', () => {
    for (const bad of ['P', 'A', 'present', '2', 'on', 'off', '']) assert.deepEqual(castBoolean(bad), FAIL, bad);
  });
});

describe('date', () => {
  it('reads every supported format into YYYY-MM-DD', () => {
    assert.deepEqual(castDate('25/08/2018', 'DD/MM/YYYY'), ok('2018-08-25'));
    assert.deepEqual(castDate('08/25/2018', 'MM/DD/YYYY'), ok('2018-08-25'));
    assert.deepEqual(castDate('25-08-2018', 'DD-MM-YYYY'), ok('2018-08-25'));
    assert.deepEqual(castDate('08-25-2018', 'MM-DD-YYYY'), ok('2018-08-25'));
    assert.deepEqual(castDate('2018-08-25', 'YYYY-MM-DD'), ok('2018-08-25'));
    assert.deepEqual(castDate('05-Jul-2026', 'DD-Mon-YYYY'), ok('2026-07-05'));
    assert.deepEqual(castDate('05-JUL-2026', 'DD-Mon-YYYY'), ok('2026-07-05'));
  });

  it('rejects dates that are not on the calendar', () => {
    assert.deepEqual(castDate('31/02/2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('29/02/2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('29/02/2024', 'DD/MM/YYYY'), ok('2024-02-29'));
    assert.deepEqual(castDate('29/02/1900', 'DD/MM/YYYY'), FAIL); // divisible by 100, not 400
    assert.deepEqual(castDate('29/02/2000', 'DD/MM/YYYY'), ok('2000-02-29'));
    assert.deepEqual(castDate('31/04/2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('00/01/2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('01/13/2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('01/01/0000', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('05-Jux-2026', 'DD-Mon-YYYY'), FAIL);
  });

  it('must match the format exactly', () => {
    assert.deepEqual(castDate('2026-06-16', 'DD/MM/YYYY'), FAIL); // the Green Valley stray rows
    assert.deepEqual(castDate('5/7/2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('05-07-2026', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('05/07/26', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('05/07/2026 10:00', 'DD/MM/YYYY'), FAIL);
    assert.deepEqual(castDate('05/07/2026', 'no-such-format'), FAIL);
  });

  it('is ambiguous only when day and month can swap', () => {
    assert.equal(isAmbiguousDate('05/07/2026', 'DD/MM/YYYY'), true);
    assert.equal(isAmbiguousDate('07/07/2026', 'DD/MM/YYYY'), true); // same either way, still no evidence
    assert.equal(isAmbiguousDate('13/07/2026', 'DD/MM/YYYY'), false);
    assert.equal(isAmbiguousDate('07/13/2026', 'MM/DD/YYYY'), false);
    assert.equal(isAmbiguousDate('31/02/2026', 'DD/MM/YYYY'), false); // not a date at all
    assert.equal(isAmbiguousDate('2026-07-05', 'YYYY-MM-DD'), false); // unambiguous format
    assert.equal(isAmbiguousDate('05-Jul-2026', 'DD-Mon-YYYY'), false);
  });
});

describe('castValue', () => {
  it('text always converts', () => {
    assert.deepEqual(castValue('marks; DROP TABLE raw_records', 'text'), ok('marks; DROP TABLE raw_records'));
  });

  it('refuses an unknown type loudly instead of guessing', () => {
    assert.throws(() => castValue('1', 'number'), /unknown column type/);
  });
});

describe('leading zeros', () => {
  it('flags a zero followed by a digit', () => {
    for (const v of ['000123', '07.5', '-01', '+00', '00']) assert.equal(hasLeadingZero(v), true, v);
  });

  it('does not flag zero itself or zero-point values', () => {
    for (const v of ['0', '0.5', '-0', '-0.5', '10', '123', 'SA-0123']) assert.equal(hasLeadingZero(v), false, v);
  });
});
