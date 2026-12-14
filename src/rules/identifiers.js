'use strict';
/**
 * SQL identifiers for clean tables. Names that came from a school's file never become identifiers:
 *
 * - Table names are built from our own numeric version id: clean.ct_<id> (and a staging twin).
 * - Column names are the column's `meaning`, which comes from a closed list (design.MEANINGS),
 *   so a source column called `marks; DROP TABLE raw_records` is only ever a JSON key, passed to
 *   SQL as a $n parameter (row_data ->> $1).
 * - Every identifier is still checked against a strict pattern and quoted (defence in depth).
 */
const { MEANINGS } = require('./design');

const CLEAN_SCHEMA = 'clean';
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** Columns every clean table has, besides one per design column. Cannot clash: no meaning has these names. */
const SYSTEM_COLUMNS = Object.freeze(['raw_id', 'source_file', 'source_row']);

function assertSafeIdentifier(name) {
  if (typeof name !== 'string' || !SAFE_IDENTIFIER.test(name)) {
    throw new Error(`unsafe SQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

/** Double-quote an identifier after checking it (same quoting as pg's escapeIdentifier). */
function quoteIdentifier(name) {
  assertSafeIdentifier(name);
  return `"${name.replace(/"/g, '""')}"`;
}

function versionIdOf(versionId) {
  const id = typeof versionId === 'bigint' ? versionId : BigInt(versionId);
  if (id <= 0n) throw new Error(`invalid version id: ${versionId}`);
  return id.toString();
}

/** clean.ct_<id>: the clean table readers see for one saved version. */
function cleanTable(versionId) {
  return `${quoteIdentifier(CLEAN_SCHEMA)}.${quoteIdentifier(`ct_${versionIdOf(versionId)}`)}`;
}

/** The side table a build writes into before it is swapped in. */
function stagingTable(versionId) {
  return `${quoteIdentifier(CLEAN_SCHEMA)}.${quoteIdentifier(`ct_${versionIdOf(versionId)}_staging`)}`;
}

/** The physical column for a design column: its meaning (closed list), quoted. */
function cleanColumn(column) {
  if (!MEANINGS.includes(column.meaning)) throw new Error(`unknown meaning: ${JSON.stringify(column.meaning)}`);
  return quoteIdentifier(column.meaning);
}

module.exports = {
  CLEAN_SCHEMA,
  SYSTEM_COLUMNS,
  assertSafeIdentifier,
  quoteIdentifier,
  cleanTable,
  stagingTable,
  cleanColumn,
};
