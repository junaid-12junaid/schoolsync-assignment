'use strict';
/**
 * POST /joins/check: can two clean tables be joined safely? (brief rules 15-16)
 *
 * The statistics are computed in SQL over the two clean tables (values grouped and counted once,
 * never a row-by-row join); the decision comes from the pure rule `judgeJoin`, which unit tests
 * pin. Column names in the request are meanings from the closed list, so they are safe identifiers.
 */
const { resolveBuilt } = require('./reads');
const { judgeJoin } = require('../rules/joins');
const { cleanTable, cleanColumn } = require('../rules/identifiers');
const { parseJoinRequest, invalid } = require('../http/validate');

function columnOf(side, resolved, label) {
  const column = resolved.version.columns.find((c) => c.meaning === side.column);
  if (!column) {
    throw invalid('invalid_join', 'The join check is not valid', [
      `${label}.column: version ${resolved.version.version} of "${side.dataset}" has no column with meaning "${side.column}" `
      + `(it has: ${resolved.version.columns.map((c) => c.meaning).join(', ')})`,
    ]);
  }
  return column;
}

async function check({ db, log }, tenantId, body) {
  const request = parseJoinRequest(body);
  const left = await resolveBuilt(db, tenantId, request.left.dataset, request.left.version);
  const right = await resolveBuilt(db, tenantId, request.right.dataset, request.right.version);
  const lc = columnOf(request.left, left, 'left');
  const rc = columnOf(request.right, right, 'right');
  if (lc.type !== rc.type) {
    throw invalid('invalid_join', 'The join check is not valid', [
      `the columns have different types: left "${lc.meaning}" is ${lc.type}, right "${rc.meaning}" is ${rc.type}`,
    ]);
  }

  const { rows: [s] } = await db.query(`
    WITH l AS (SELECT ${cleanColumn(lc)} AS v FROM ${cleanTable(left.version.id)}),
         r AS (SELECT ${cleanColumn(rc)} AS v FROM ${cleanTable(right.version.id)}),
         lc AS (SELECT v, count(*) AS n FROM l WHERE v IS NOT NULL GROUP BY v),
         rc AS (SELECT v, count(*) AS n FROM r WHERE v IS NOT NULL GROUP BY v),
         m AS (SELECT lc.n AS ln, rc.n AS rn FROM lc JOIN rc ON rc.v = lc.v)
    SELECT (SELECT count(*) FROM l) AS left_rows,
           (SELECT count(*) FROM r) AS right_rows,
           EXISTS (SELECT 1 FROM lc WHERE n > 1) AS left_repeats,
           EXISTS (SELECT 1 FROM rc WHERE n > 1) AS right_repeats,
           (SELECT coalesce(sum(n), 0) FROM lc) AS left_non_empty,
           (SELECT coalesce(sum(ln), 0) FROM m) AS left_matched,
           (SELECT coalesce(sum(ln), 0) FROM m WHERE rn > 1) AS left_matching_many`);

  const result = judgeJoin({
    leftRows: Number(s.left_rows),
    rightRows: Number(s.right_rows),
    leftRepeats: s.left_repeats,
    rightRepeats: s.right_repeats,
    leftNonEmpty: Number(s.left_non_empty),
    leftMatched: Number(s.left_matched),
    leftMatchingMany: Number(s.left_matching_many),
  });
  log.info({
    left: `${request.left.dataset}.${lc.meaning}@v${left.version.version}`,
    right: `${request.right.dataset}.${rc.meaning}@v${right.version.version}`,
    kind: result.kind, match_rate: result.match_rate, decision: result.decision,
  }, 'join checked');
  return result;
}

module.exports = { check };
