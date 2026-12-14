'use strict';
/**
 * Read raw rows straight from a seed/*.sql.gz file (a PostgreSQL COPY block in text format),
 * without a database. Used by scripts/analyze-seed.js and the seed-data unit tests, so the
 * checking rules can be tried on the real data before any service code exists.
 */
const fs = require('node:fs');
const zlib = require('node:zlib');

const HEADER = 'COPY raw_records (tenant_id, dataset, source_file, source_row, row_data) FROM stdin;';

/** Undo COPY text-format escaping (\\, \t, \n, \r, \b, \f, \v, octal and \x hex). */
function unescapeCopy(field) {
  if (!field.includes('\\')) return field;
  return field.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (_, esc) => {
    switch (esc[0]) {
      case 'b': return '\b';
      case 'f': return '\f';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'v': return '\v';
      case 'x': return String.fromCharCode(parseInt(esc.slice(1), 16));
      default:
        return /^[0-7]+$/.test(esc) ? String.fromCharCode(parseInt(esc, 8)) : esc;
    }
  });
}

/**
 * All rows of one seed file.
 * @returns {Array<{tenant_id: string, dataset: string, source_file: string, source_row: number, row_data: object}>}
 */
function readSeedFile(path) {
  const lines = zlib.gunzipSync(fs.readFileSync(path)).toString('utf8').split('\n');
  const start = lines.indexOf(HEADER);
  const end = lines.indexOf('\\.', start + 1);
  if (start < 0 || end < 0) throw new Error(`${path}: not a SchoolSync seed file`);
  const rows = [];
  for (let i = start + 1; i < end; i++) {
    const [tenant_id, dataset, source_file, source_row, row_data] = lines[i].split('\t').map(unescapeCopy);
    rows.push({ tenant_id, dataset, source_file, source_row: Number(source_row), row_data: JSON.parse(row_data) });
  }
  return rows;
}

/** Rows of one tenant's dataset across several seed files. */
function datasetRows(paths, tenant, dataset) {
  return paths.flatMap(readSeedFile).filter((r) => r.tenant_id === tenant && r.dataset === dataset);
}

module.exports = { readSeedFile, datasetRows, unescapeCopy };
