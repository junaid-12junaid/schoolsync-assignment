'use strict';
/**
 * Reading one column's value out of a raw row, and deciding whether it is "empty".
 *
 * openapi.yaml: "Empty" means a value that is missing from the row, is only whitespace, or (after
 * trimming) equals one of the column's `empty_values`. Text values are trimmed.
 */

/**
 * The trimmed text of `sourceName` in a raw row, or null when the key is absent.
 *
 * `Object.hasOwn` matters: a column named "constructor" or "__proto__" must read the row's own
 * key, never something inherited from Object.prototype.
 */
function readRaw(rowData, sourceName) {
  if (rowData === null || typeof rowData !== 'object' || !Object.hasOwn(rowData, sourceName)) return null;
  const v = rowData[sourceName];
  if (v === null || v === undefined) return null;
  // The seed stores every value as a string; be defensive about numbers/booleans from other sources.
  return (typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v)).trim();
}

/** A Set of trimmed empty markers for a column (e.g. {"AB"}). Comparison is exact, case-sensitive. */
function emptyMarkers(column) {
  return new Set((column.empty_values ?? []).map((s) => String(s).trim()));
}

/**
 * The value of a column in a row: `null` when empty, otherwise the trimmed text.
 * @param {object} rowData raw row_data
 * @param {{source_name: string}} column
 * @param {Set<string>} markers result of emptyMarkers(column)
 */
function readValue(rowData, column, markers) {
  const text = readRaw(rowData, column.source_name);
  if (text === null || text === '' || markers.has(text)) return null;
  return text;
}

module.exports = { readRaw, readValue, emptyMarkers };
