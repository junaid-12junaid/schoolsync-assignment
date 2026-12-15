'use strict';
/**
 * Can two clean tables be joined safely? (brief rules 15-16, POST /joins/check)
 *
 * The decision comes only from statistics about the values, never from column names.
 * In the service the statistics are computed in SQL over the clean tables; `joinStats` computes the
 * same numbers in memory so the rules can be unit tested, and is the reference for the SQL.
 */

/** Minimum share of left rows that must find a partner for a join to be called safe. */
const MIN_MATCH_RATE = 0.95;

/**
 * Statistics for a join from two lists of values (null = empty; empty values never match).
 * @param {Array<string|number|null>} left
 * @param {Array<string|number|null>} right
 */
function joinStats(left, right) {
  const count = (values) => {
    const m = new Map();
    for (const v of values) if (v !== null && v !== undefined) m.set(v, (m.get(v) ?? 0) + 1);
    return m;
  };
  const l = count(left);
  const r = count(right);
  let leftNonEmpty = 0;
  let leftMatched = 0;
  let leftMatchingMany = 0;
  for (const [v, n] of l) {
    leftNonEmpty += n;
    const partners = r.get(v) ?? 0;
    if (partners >= 1) leftMatched += n;
    if (partners > 1) leftMatchingMany += n;
  }
  return {
    leftRows: left.length,
    rightRows: right.length,
    leftRepeats: [...l.values()].some((n) => n > 1),
    rightRepeats: [...r.values()].some((n) => n > 1),
    leftNonEmpty,
    leftMatched,
    leftMatchingMany,
  };
}

/** The response body of POST /joins/check from the statistics. */
function judgeJoin(stats) {
  const leftUnique = !stats.leftRepeats;
  const rightUnique = !stats.rightRepeats;
  const matchRate = stats.leftNonEmpty === 0 ? 0 : stats.leftMatched / stats.leftNonEmpty;
  const kind = leftUnique && rightUnique ? 'one_to_one'
    : !leftUnique && rightUnique ? 'many_to_one'
      : leftUnique && !rightUnique ? 'one_to_many'
        : 'many_to_many';
  // A left row matching two right rows is counted twice: never safe, whatever the match rate.
  const doubleCounts = stats.leftMatchingMany > 0;
  return {
    left_rows: stats.leftRows,
    right_rows: stats.rightRows,
    left_unique: leftUnique,
    right_unique: rightUnique,
    match_rate: matchRate,
    kind,
    double_counts: doubleCounts,
    decision: !doubleCounts && matchRate >= MIN_MATCH_RATE ? 'safe' : 'unsafe',
  };
}

module.exports = { MIN_MATCH_RATE, joinStats, judgeJoin };
