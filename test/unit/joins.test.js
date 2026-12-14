'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { joinStats, judgeJoin } = require('../../src/rules/joins');

const judge = (left, right) => judgeJoin(joinStats(left, right));

describe('rules 15-16: join checks decide from the data', () => {
  it('marks -> students with a unique student list is a safe many_to_one', () => {
    const r = judge(['A', 'A', 'B', 'B'], ['A', 'B', 'C']);
    assert.deepEqual(r, {
      left_rows: 4, right_rows: 3, left_unique: false, right_unique: true,
      match_rate: 1, kind: 'many_to_one', double_counts: false, decision: 'safe',
    });
  });

  it('a student listed twice makes the join double count: never safe, even at a 100% match rate', () => {
    const r = judge(['A', 'B'], ['A', 'A', 'B']);
    assert.equal(r.right_unique, false);
    assert.equal(r.double_counts, true);
    assert.equal(r.match_rate, 1);
    assert.equal(r.kind, 'one_to_many');
    assert.equal(r.decision, 'unsafe');
  });

  it('repeats on the right that no left row hits do not double count, but still clear right_unique', () => {
    const r = judge(['A', 'B'], ['A', 'B', 'Z', 'Z']);
    assert.equal(r.right_unique, false);
    assert.equal(r.double_counts, false);
    assert.equal(r.decision, 'safe');
  });

  it('classifies all four kinds from the uniqueness flags', () => {
    assert.equal(judge(['A', 'B'], ['A', 'B']).kind, 'one_to_one');
    assert.equal(judge(['A', 'A'], ['A', 'B']).kind, 'many_to_one');
    assert.equal(judge(['A', 'B'], ['A', 'A']).kind, 'one_to_many');
    assert.equal(judge(['A', 'A'], ['A', 'A']).kind, 'many_to_many');
  });

  it('needs at least 95% of non-empty left rows to match', () => {
    const left = Array.from({ length: 100 }, (_, i) => `S${i}`);
    const right95 = left.slice(0, 95);
    assert.equal(judge(left, right95).match_rate, 0.95);
    assert.equal(judge(left, right95).decision, 'safe');
    assert.equal(judge(left, left.slice(0, 94)).decision, 'unsafe');
  });

  it('empty values never match and are left out of the match rate, but count as rows', () => {
    const r = judge(['A', null, null], ['A', null]);
    assert.equal(r.left_rows, 3);
    assert.equal(r.right_rows, 2);
    assert.equal(r.match_rate, 1);
    assert.equal(r.left_unique, true); // two empties are not a repeat
    assert.equal(r.right_unique, true);
  });

  it('a left side with no values at all is unsafe (match rate 0)', () => {
    const r = judge([null], ['A']);
    assert.equal(r.match_rate, 0);
    assert.equal(r.decision, 'unsafe');
  });

  it('does not look at names: identical values decide the same way whatever the columns are called', () => {
    // judgeJoin only ever sees statistics; there is no column name to look at.
    assert.deepEqual(judge(['1', '2'], ['1', '2']), judge(['x', 'y'], ['x', 'y']));
  });
});
