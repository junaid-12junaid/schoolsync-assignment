'use strict';
/**
 * Opaque keyset cursors for paged reads. A cursor is base64url JSON of the last row's sort key,
 * tagged with what it pages over, so a cursor from one listing is refused by another.
 */
const { invalid } = require('./validate');

function encodeCursor(kind, key) {
  return Buffer.from(JSON.stringify([kind, ...key]), 'utf8').toString('base64url');
}

/**
 * @param {string|undefined} raw the ?cursor= value
 * @param {string} kind what the cursor pages over ('rows' or 'rejected')
 * @param {Array<'string'|'integer'>} shape the type of each key part
 * @returns {Array|null} the key parts, or null for the first page
 */
function decodeCursor(raw, kind, shape) {
  if (raw === undefined || raw === '') return null;
  const bad = () => invalid('invalid_cursor', 'The cursor is not valid',
    ['cursor: use the next_cursor value from the previous page, unchanged']);
  if (typeof raw !== 'string' || raw.length > 2000) throw bad();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw bad();
  }
  if (!Array.isArray(parsed) || parsed[0] !== kind || parsed.length !== shape.length + 1) throw bad();
  const key = parsed.slice(1);
  const ok = shape.every((type, i) => (type === 'string'
    ? typeof key[i] === 'string'
    : typeof key[i] === 'string' ? /^-?[0-9]{1,19}$/.test(key[i]) : Number.isSafeInteger(key[i])));
  if (!ok) throw bad();
  return key;
}

module.exports = { encodeCursor, decodeCursor };
