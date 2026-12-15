'use strict';
/**
 * The casting rules exist twice: in JS for the checks (src/rules/casting.js, values.js) and in SQL
 * for the build (migrations: ss_trim, ss_value, ss_cast_*). If they disagreed, a suggestion could be
 * approved on numbers the build then contradicts. This runs the same values through both.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDatabase } = require('./helpers');
const { castValue, DATE_FORMATS } = require('../../src/rules/casting');
const { readValue, emptyMarkers } = require('../../src/rules/values');

let db;
before(async () => {
  db = await freshDatabase();
});
after(async () => {
  await db?.end();
});

const INTEGERS = ['0', '-0', '+0', '12', '-12', '+12', '0078', '000123', '9223372036854775807', '9223372036854775808',
  '-9223372036854775808', '-9223372036854775809', '1,000', '1.0', '1e3', '', '+', '-', ' 1', '１２', '٣', '0x10', 'AB'];
const DECIMALS = ['78.5', '.5', '-.5', '+.5', '100', '100.', '.', '0.50', '-0.0', '07.5', '1.2.3', '1e5', '١.٥', 'NaN',
  'Infinity', '12345678901234567890.123456789'];
const BOOLEANS = ['y', 'Y', 'yes', 'YES', 'true', 'True', 't', '1', 'n', 'No', 'false', 'F', '0', 'P', 'A', 'present', 'si', '2'];
const DATES = ['15/06/2026', '06/15/2026', '31/02/2026', '29/02/2024', '29/02/2023', '29/02/1900', '29/02/2000', '00/01/2026',
  '01/13/2026', '1/6/2026', '15-06-2026', '2026-06-15', '2026-02-30', '0000-01-01', '05-Jul-2026', '05-JUL-2026',
  '05-jul-2026', '05-Jux-2026', '31-Apr-2026', '15/06/26', '15/06/2026 ', '١٥/٠٦/٢٠٢٦', '31/12/9999', '01/01/0001'];

async function sqlCast(value, type, format) {
  const fn = { integer: 'ss_cast_integer($1)', decimal: 'ss_cast_decimal($1)', boolean: 'ss_cast_boolean($1)', date: 'ss_cast_date($1, $2)' }[type];
  const { rows } = await db.query(`SELECT (${fn})::text AS v`, type === 'date' ? [value, format] : [value]);
  return rows[0].v;
}

/** JS cast result in the text form PostgreSQL prints, or null when it does not convert. */
function jsCast(value, type, format) {
  const r = castValue(value, type, format);
  if (!r.ok) return null;
  return type === 'boolean' ? (r.value ? 'true' : 'false') : r.value;
}

async function assertParity(type, values, format) {
  for (const value of values) {
    const js = jsCast(value, type, format);
    const sql = await sqlCast(value, type, format);
    if (type === 'decimal' && js !== null && sql !== null) {
      // NUMERIC keeps the scale it was given (0.50); the value is what must match.
      const { rows } = await db.query('SELECT $1::numeric = $2::numeric AS same', [js, sql]);
      assert.ok(rows[0].same, `decimal ${JSON.stringify(value)}: JS ${js}, SQL ${sql}`);
    } else {
      assert.equal(sql, js, `${type}${format ? ` ${format}` : ''} ${JSON.stringify(value)}: JS ${js}, SQL ${sql}`);
    }
  }
}

describe('JS and SQL casting agree', () => {
  it('integers, including signs, leading zeros, BIGINT limits and non-ASCII digits', () => assertParity('integer', INTEGERS));
  it('decimals', () => assertParity('decimal', DECIMALS));
  it('booleans', () => assertParity('boolean', BOOLEANS));
  for (const format of Object.keys(DATE_FORMATS)) {
    it(`dates in ${format}`, () => assertParity('date', DATES, format));
  }
});

describe('JS and SQL agree on what a value is (trimming, empty markers)', () => {
  const samples = [null, '', '   ', ' AB ', 'AB', 'ab', ' x ', '﻿x', '　x ', '\tx\n', 'x y', '​x'];
  it('ss_value matches readValue for every sample', async () => {
    const column = { source_name: 'c', empty_values: ['AB', ' - '] };
    const markers = emptyMarkers(column);
    for (const raw of samples) {
      const js = readValue(raw === null ? {} : { c: raw }, column, markers);
      const { rows } = await db.query('SELECT ss_value($1, $2::text[]) AS v', [raw, [...markers]]);
      assert.equal(rows[0].v, js, `value ${JSON.stringify(raw)}`);
    }
  });
});
