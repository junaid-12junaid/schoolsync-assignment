'use strict';
/**
 * Table designs (a list of columns): validating, normalising, fingerprinting, merging a person's
 * overrides, and working out what changed from the previous version (brief rules 7-10).
 *
 * Pure functions. The database layer stores what these return.
 */
const crypto = require('node:crypto');
const { COLUMN_TYPES, DATE_FORMATS } = require('./casting');

const MEANINGS = Object.freeze([
  'student_id', 'student_name', 'class', 'section', 'date_of_birth', 'admission_date', 'house',
  'class_teacher', 'room', 'class_strength', 'date', 'attendance_status', 'subject', 'exam', 'exam_date',
  'marks', 'max_marks', 'remarks', 'other',
]);

const CHANGE_TYPES = Object.freeze([
  'first_version', 'column_added', 'column_removed', 'column_renamed', 'type_widened', 'other',
]);

/** Fields that make up a column's design. `confidence` is the AI's opinion, not part of the design. */
const DESIGN_FIELDS = Object.freeze(['source_name', 'meaning', 'type', 'format', 'can_be_empty', 'part_of_id', 'empty_values']);

/**
 * The canonical form of one column: only design fields, `format` only for dates, `empty_values`
 * trimmed, de-duplicated and sorted. Two columns are the same design exactly when their normal
 * forms are deep-equal.
 */
function normalizeColumn(column) {
  const out = {
    source_name: column.source_name,
    meaning: column.meaning,
    type: column.type,
    can_be_empty: column.can_be_empty,
    part_of_id: column.part_of_id,
    empty_values: [...new Set((column.empty_values ?? []).map((s) => String(s).trim()))].sort(),
  };
  if (column.type === 'date') out.format = column.format;
  return out;
}

/** Normalised columns, keeping the order they were suggested in (checks are reported in that order). */
function normalizeDesign(columns) {
  return columns.map(normalizeColumn);
}

/** Stable JSON: object keys sorted, so equal designs always serialise identically. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 of the normalised design with columns sorted by source_name: column order and confidence
 * do not change it; `empty_values` does (marking "AB" as empty is a different design).
 */
function fingerprint(columns) {
  const sorted = normalizeDesign(columns).sort((a, b) => (a.source_name < b.source_name ? -1 : a.source_name > b.source_name ? 1 : 0));
  return crypto.createHash('sha256').update(canonicalJson(sorted)).digest('hex');
}

/**
 * Semantic validation that a JSON schema cannot express (openapi Suggestion: 422 cases).
 * @returns {string[]} human-readable problems; empty when the design is valid
 */
function designProblems(columns) {
  const problems = [];
  const names = new Set();
  const meanings = new Set();
  for (const c of columns) {
    if (names.has(c.source_name)) problems.push(`two columns share the source_name "${c.source_name}"`);
    names.add(c.source_name);
    if (meanings.has(c.meaning)) problems.push(`two columns share the meaning "${c.meaning}"`);
    meanings.add(c.meaning);
    if (!MEANINGS.includes(c.meaning)) problems.push(`column "${c.source_name}": unknown meaning "${c.meaning}"`);
    if (!COLUMN_TYPES.includes(c.type)) problems.push(`column "${c.source_name}": unknown type "${c.type}"`);
    if (c.type === 'date' && !Object.hasOwn(DATE_FORMATS, c.format ?? '')) {
      problems.push(`column "${c.source_name}": a date needs a format, one of ${Object.keys(DATE_FORMATS).join(', ')}`);
    }
  }
  return problems;
}

/**
 * Apply a person's overrides (matched by source_name; only the fields given change).
 * @returns {{columns: object[], unknown: string[]}} merged columns, and override names that match no column
 */
function applyOverrides(columns, overrides = []) {
  const byName = new Map(overrides.map((o) => [o.source_name, o]));
  const merged = columns.map((c) => {
    const o = byName.get(c.source_name);
    if (!o) return { ...c };
    const next = { ...c };
    for (const field of DESIGN_FIELDS) {
      if (field !== 'source_name' && Object.hasOwn(o, field) && o[field] !== undefined) next[field] = o[field];
    }
    return next;
  });
  const known = new Set(columns.map((c) => c.source_name));
  return { columns: merged, unknown: overrides.map((o) => o.source_name).filter((n) => !known.has(n)) };
}

function sameColumn(a, b) {
  return canonicalJson(normalizeColumn(a)) === canonicalJson(normalizeColumn(b));
}

/** True when the only difference between two columns of the same name is integer -> decimal. */
function onlyWidened(prev, next) {
  if (!(prev.type === 'integer' && next.type === 'decimal')) return false;
  return sameColumn({ ...prev, type: 'decimal' }, next);
}

/**
 * What changed from the latest version (openapi ChangeType), and whether a person must approve it.
 *
 * Columns are matched by source_name.
 * @param {object[]|null} previous the latest saved version's columns, or null for the first version
 * @param {object[]} next the new design
 * @returns {{changeType: string|null, needsPerson: boolean, reasons: string[]}} changeType is null when nothing changed
 */
function diffDesigns(previous, next) {
  if (!previous) return { changeType: 'first_version', needsPerson: false, reasons: [] };

  const prevBy = new Map(previous.map((c) => [c.source_name, c]));
  const nextBy = new Map(next.map((c) => [c.source_name, c]));
  const added = next.filter((c) => !prevBy.has(c.source_name));
  const removed = previous.filter((c) => !nextBy.has(c.source_name));
  const changed = next.filter((c) => prevBy.has(c.source_name) && !sameColumn(prevBy.get(c.source_name), c));

  let changeType;
  if (!added.length && !removed.length && !changed.length) changeType = null;
  else if (added.length && !removed.length && !changed.length) changeType = 'column_added';
  else if (!added.length && removed.length && !changed.length) changeType = 'column_removed';
  else if (added.length === 1 && removed.length === 1 && !changed.length
    && added[0].meaning === removed[0].meaning && added[0].type === removed[0].type) changeType = 'column_renamed';
  else if (!added.length && !removed.length && changed.every((c) => onlyWidened(prevBy.get(c.source_name), c))) changeType = 'type_widened';
  else changeType = 'other';

  // The ID, with a renamed ID column counted under its new name (a rename keeps the ID unchanged).
  const renamedTo = changeType === 'column_renamed' ? new Map([[removed[0].source_name, added[0].source_name]]) : new Map();
  const prevId = new Set(previous.filter((c) => c.part_of_id).map((c) => renamedTo.get(c.source_name) ?? c.source_name));
  const nextId = new Set(next.filter((c) => c.part_of_id).map((c) => c.source_name));
  const idChanged = prevId.size !== nextId.size || [...prevId].some((n) => !nextId.has(n));

  const reasons = [];
  if (changeType === 'other') reasons.push('the change is not one of the safe kinds (added, removed, renamed, widened)');
  if (changeType === 'column_removed') {
    for (const c of removed.filter((r) => r.can_be_empty === false)) reasons.push(`removes "${c.source_name}", which can't be empty`);
  }
  if (idChanged) reasons.push('changes which columns make up the ID');
  return { changeType, needsPerson: reasons.length > 0, reasons };
}

module.exports = {
  MEANINGS,
  CHANGE_TYPES,
  normalizeColumn,
  normalizeDesign,
  fingerprint,
  designProblems,
  applyOverrides,
  diffDesigns,
};
