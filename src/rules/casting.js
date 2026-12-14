'use strict';
/**
 * Converting raw text values to typed values (the casting rules in openapi.yaml).
 *
 * Pure functions, no I/O. The same rules are used by the suggestion checks and, as SQL, by the
 * clean-table build; test/unit/casting.test.js pins the behaviour of both sides.
 *
 * Every cast returns `{ ok: true, value }` or `{ ok: false }`. Values are trimmed first.
 * - integers are returned as canonical decimal strings ("0078" -> "78") so nothing passes through
 *   a JavaScript float; they must fit PostgreSQL BIGINT.
 * - decimals are returned as canonical strings too (PostgreSQL NUMERIC keeps them exact).
 * - dates are returned as "YYYY-MM-DD" strings, never as Date objects, so no timezone can shift them.
 */

const COLUMN_TYPES = Object.freeze(['text', 'integer', 'decimal', 'date', 'boolean']);

const INTEGER_RE = /^[+-]?\d+$/;
// Digits with an optional fractional part, or a bare fractional part: 78.5, .5, 100. Not "100." or ".".
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

const BIGINT_MIN = -(2n ** 63n);
const BIGINT_MAX = 2n ** 63n - 1n;

const TRUE_WORDS = new Set(['y', 'yes', 'true', 't', '1']);
const FALSE_WORDS = new Set(['n', 'no', 'false', 'f', '0']);

const FAIL = Object.freeze({ ok: false });

function castInteger(text) {
  if (!INTEGER_RE.test(text)) return FAIL;
  const n = BigInt(text); // BigInt accepts a leading "+" or "-" and leading zeros
  if (n < BIGINT_MIN || n > BIGINT_MAX) return FAIL;
  return { ok: true, value: n.toString() };
}

function castDecimal(text) {
  if (!DECIMAL_RE.test(text)) return FAIL;
  let sign = '';
  let body = text;
  if (body[0] === '+' || body[0] === '-') {
    sign = body[0] === '-' ? '-' : '';
    body = body.slice(1);
  }
  let [whole, frac = ''] = body.split('.');
  whole = whole.replace(/^0+(?=\d)/, '') || '0';
  frac = frac.replace(/0+$/, '');
  const canonical = frac ? `${whole}.${frac}` : whole;
  return { ok: true, value: canonical === '0' ? '0' : sign + canonical };
}

function castBoolean(text) {
  const word = text.toLowerCase();
  if (TRUE_WORDS.has(word)) return { ok: true, value: true };
  if (FALSE_WORDS.has(word)) return { ok: true, value: false };
  return FAIL;
}

// ---------------------------------------------------------------------------- dates

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Each format is a strict pattern plus the order of its parts. Day and month are always two digits
 * and the year four, so "5/7/2026" does not match DD/MM/YYYY.
 * Month names (DD-Mon-YYYY) are matched without regard to case: "Jul", "JUL" and "jul" all work.
 */
const DATE_FORMATS = Object.freeze({
  'DD/MM/YYYY': { re: /^(\d{2})\/(\d{2})\/(\d{4})$/, order: ['d', 'm', 'y'], swappable: true },
  'MM/DD/YYYY': { re: /^(\d{2})\/(\d{2})\/(\d{4})$/, order: ['m', 'd', 'y'], swappable: true },
  'DD-MM-YYYY': { re: /^(\d{2})-(\d{2})-(\d{4})$/, order: ['d', 'm', 'y'], swappable: true },
  'MM-DD-YYYY': { re: /^(\d{2})-(\d{2})-(\d{4})$/, order: ['m', 'd', 'y'], swappable: true },
  'YYYY-MM-DD': { re: /^(\d{4})-(\d{2})-(\d{2})$/, order: ['y', 'm', 'd'], swappable: false },
  'DD-Mon-YYYY': { re: /^(\d{2})-([A-Za-z]{3})-(\d{4})$/, order: ['d', 'mon', 'y'], swappable: false },
});

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  if (m === 2) return isLeapYear(y) ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

/** A real calendar date: year 1..9999, month 1..12, day within the month. */
function isRealDate(y, m, d) {
  return y >= 1 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

function isoDate(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Split a date string into numeric {y, m, d} using a format, or null if it does not match. */
function dateParts(text, format) {
  const spec = DATE_FORMATS[format];
  if (!spec) return null;
  const match = spec.re.exec(text);
  if (!match) return null;
  const parts = {};
  spec.order.forEach((key, i) => {
    if (key === 'mon') {
      const idx = MONTHS.indexOf(match[i + 1].toLowerCase());
      parts.m = idx + 1; // 0 when the name is unknown, which isRealDate rejects
    } else {
      parts[key] = Number(match[i + 1]);
    }
  });
  return parts;
}

function castDate(text, format) {
  const p = dateParts(text, format);
  if (!p || !isRealDate(p.y, p.m, p.d)) return FAIL;
  return { ok: true, value: isoDate(p.y, p.m, p.d) };
}

/**
 * True when `text` is a valid date in `format` AND would also be a valid date with day and month
 * swapped (e.g. 05/07/2026 under DD/MM/YYYY). Only meaningful for the four swappable formats.
 */
function isAmbiguousDate(text, format) {
  const spec = DATE_FORMATS[format];
  if (!spec || !spec.swappable) return false;
  const p = dateParts(text, format);
  if (!p || !isRealDate(p.y, p.m, p.d)) return false;
  return isRealDate(p.y, p.d, p.m);
}

// ---------------------------------------------------------------------------- dispatch

/**
 * Cast one already-trimmed, non-empty text value to `type`.
 * @param {string} text
 * @param {'text'|'integer'|'decimal'|'date'|'boolean'} type
 * @param {string} [format] required for dates
 */
function castValue(text, type, format) {
  switch (type) {
    case 'text':
      return { ok: true, value: text };
    case 'integer':
      return castInteger(text);
    case 'decimal':
      return castDecimal(text);
    case 'boolean':
      return castBoolean(text);
    case 'date':
      return castDate(text, format);
    default:
      throw new TypeError(`unknown column type: ${type}`);
  }
}

/**
 * Leading zero followed by a digit, after an optional sign: "000123", "07.5", "-01".
 * Not "0", "0.5" or "-0". Such values lose information when stored as a number.
 */
function hasLeadingZero(text) {
  return /^[+-]?0\d/.test(text);
}

module.exports = {
  COLUMN_TYPES,
  DATE_FORMATS,
  castValue,
  castInteger,
  castDecimal,
  castBoolean,
  castDate,
  isAmbiguousDate,
  isRealDate,
  hasLeadingZero,
};
