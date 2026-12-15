'use strict';
/**
 * Checking an AI suggestion against the real raw rows (brief rules 1-6, CheckResult in openapi.yaml).
 *
 * `runChecks(columns, rows)` is a pure function: give it the suggested columns and the dataset's raw
 * rows, and it returns every check with its numbers. No database, no HTTP, so every rule is unit
 * tested directly (test/unit/checks.test.js).
 *
 * Conversions are cached per distinct value and column: attendance has 250,000 rows but only a few
 * hundred distinct dates and a handful of statuses, so checking stays fast.
 */
const { castValue, hasLeadingZero, isAmbiguousDate, DATE_FORMATS } = require('./casting');
const { readRaw, readValue, emptyMarkers } = require('./values');

/** Above this share of failing non-empty values, a type is not trusted (rule 1: 1 in 1,000). */
const MAX_CAST_FAILURE_RATE = 0.001;
const SAMPLE_SIZE = 10;

/** Checks whose failure means the data does not fit; an approval cannot override them. */
const DATA_CHECKS = Object.freeze(['column_exists', 'type_cast', 'not_empty', 'id_present', 'id_not_empty', 'id_unique']);
/** Checks a person may accept by approving (the data cannot tell which answer is right). */
const JUDGEMENT_CHECKS = Object.freeze(['leading_zeros', 'date_ambiguous']);

/** Order rows by source_file, then source_row (code-point order, like COLLATE "C" in SQL). */
function compareRows(a, b) {
  if (a.source_file !== b.source_file) return a.source_file < b.source_file ? -1 : 1;
  return a.source_row - b.source_row;
}

function sortedRows(rows) {
  for (let i = 1; i < rows.length; i++) {
    if (compareRows(rows[i - 1], rows[i]) > 0) return [...rows].sort(compareRows);
  }
  return rows;
}

/** Collects failing rows: a count plus the first SAMPLE_SIZE rows (input is already ordered). */
class Tally {
  constructor() {
    this.failed = 0;
    this.sample = [];
  }

  add(row) {
    this.failed++;
    if (this.sample.length < SAMPLE_SIZE) this.sample.push({ source_file: row.source_file, source_row: row.source_row });
  }
}

function result(check, column, checked, tally, passed) {
  return {
    check,
    column,
    passed,
    checked,
    failed: tally.failed,
    failure_rate: checked === 0 ? 0 : tally.failed / checked,
    sample_rows: tally.sample,
  };
}

function memoize(fn) {
  const cache = new Map();
  return (text) => {
    let v = cache.get(text);
    if (v === undefined) {
      v = fn(text);
      cache.set(text, v);
    }
    return v;
  };
}

/** Every check for one column, in the order the CheckResult schema lists them. */
function checkColumn(column, rows) {
  const markers = emptyMarkers(column);
  const isNumeric = column.type === 'integer' || column.type === 'decimal';
  const isSwappableDate = column.type === 'date' && DATE_FORMATS[column.format]?.swappable === true;

  const converts = memoize((text) => castValue(text, column.type, column.format).ok);
  const ambiguous = memoize((text) => isAmbiguousDate(text, column.format));

  let present = 0;
  let nonEmpty = 0;
  let converted = 0;
  const castFails = new Tally();
  const zeroes = new Tally();
  const ambiguities = new Tally();
  const empties = new Tally();

  for (const row of rows) {
    if (readRaw(row.row_data, column.source_name) !== null) present++;
    const text = readValue(row.row_data, column, markers);
    if (text === null) {
      empties.add(row);
      continue;
    }
    nonEmpty++;
    const ok = converts(text);
    if (!ok) castFails.add(row);
    if (isNumeric && hasLeadingZero(text)) zeroes.add(row);
    if (isSwappableDate && ok) {
      converted++;
      if (ambiguous(text)) ambiguities.add(row);
    }
  }

  const name = column.source_name;
  const out = [];
  const missing = new Tally();
  if (present === 0) missing.failed = 1;
  out.push(result('column_exists', name, 1, missing, present > 0));

  if (column.type !== 'text') {
    const rate = nonEmpty === 0 ? 0 : castFails.failed / nonEmpty;
    out.push(result('type_cast', name, nonEmpty, castFails, rate <= MAX_CAST_FAILURE_RATE));
  }
  if (isNumeric) {
    out.push(result('leading_zeros', name, nonEmpty, zeroes, zeroes.failed === 0));
  }
  if (isSwappableDate) {
    // Fails only when there is data and every value reads both ways: nothing shows the right order.
    const allAmbiguous = converted > 0 && ambiguities.failed === converted;
    out.push(result('date_ambiguous', name, converted, ambiguities, !allAmbiguous));
  }
  if (column.can_be_empty === false) {
    out.push(result('not_empty', name, rows.length, empties, empties.failed === 0));
  }
  return out;
}

/** id_present, id_not_empty and id_unique (rule 5). */
function checkId(columns, rows) {
  const idColumns = columns.filter((c) => c.part_of_id === true);
  const presence = new Tally();
  if (idColumns.length === 0) presence.failed = 1;
  const out = [result('id_present', null, 1, presence, idColumns.length > 0)];
  if (idColumns.length === 0) return out;

  const readers = idColumns.map((c) => {
    const markers = emptyMarkers(c);
    return (rowData) => readValue(rowData, c, markers);
  });

  const emptyIds = new Tally();
  const repeats = new Tally();
  const seen = new Set();
  let full = 0;
  for (const row of rows) {
    const parts = readers.map((read) => read(row.row_data));
    if (parts.some((p) => p === null)) {
      emptyIds.add(row);
      continue;
    }
    full++;
    // JSON keeps the key unambiguous: ["a|b","c"] and ["a","b|c"] differ.
    const key = parts.length === 1 ? parts[0] : JSON.stringify(parts);
    if (seen.has(key)) repeats.add(row);
    else seen.add(key);
  }
  out.push(result('id_not_empty', null, rows.length, emptyIds, emptyIds.failed === 0));
  out.push(result('id_unique', null, full, repeats, repeats.failed === 0));
  return out;
}

/**
 * Run every check of a suggestion against the dataset's raw rows.
 * @param {Array<object>} columns the suggested columns (already validated)
 * @param {Array<{source_file: string, source_row: number, row_data: object}>} rows raw rows, any order
 * @returns {Array<object>} CheckResult[]: column checks in column order, then the table checks
 */
function runChecks(columns, rows) {
  const ordered = sortedRows(rows);
  const checks = [];
  for (const column of columns) checks.push(...checkColumn(column, ordered));
  checks.push(...checkId(columns, ordered));
  return checks;
}

/**
 * The decision from the checks alone (rule: rejected / needs_review / approved).
 * - rejected: a suggested column appears in no raw row
 * - needs_review: any other check fails, or the change from the latest version needs a person
 * - approved: otherwise
 */
function decide(checks, { changeNeedsPerson = false } = {}) {
  if (checks.some((c) => c.check === 'column_exists' && !c.passed)) return 'rejected';
  if (changeNeedsPerson || checks.some((c) => !c.passed)) return 'needs_review';
  return 'approved';
}

/** For an approval: data checks that still fail (each one blocks the approval with 409). */
function failingDataChecks(checks) {
  return checks.filter((c) => !c.passed && DATA_CHECKS.includes(c.check));
}

module.exports = {
  MAX_CAST_FAILURE_RATE,
  DATA_CHECKS,
  JUDGEMENT_CHECKS,
  runChecks,
  decide,
  failingDataChecks,
  compareRows,
};
