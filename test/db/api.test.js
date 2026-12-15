'use strict';
/**
 * The whole API over real HTTP, against TEST_DATABASE_URL: suggestions, approvals, versions,
 * builds, jobs, rows, rejected values, joins, activation, plus the cross-cutting rules: tenant
 * isolation on every route, hostile column names end to end, concurrent numbering, problem+json.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDatabase } = require('./helpers');
const { upsertKeys } = require('../../src/db/apiKeys');
const { createApp } = require('../../src/app');
const { createLogger } = require('../../src/logger');
const { createJobRunner } = require('../../src/jobs/runner');
const jobsDb = require('../../src/db/jobs');

let db;
let server;
let jobs;
let base;
const KEYS = { green_valley: 'gv_key', sunrise: 'sr_key' };

before(async () => {
  db = await freshDatabase();
  await upsertKeys(db, { gv_key: 'green_valley', sr_key: 'sunrise' });
  const logger = createLogger('silent');
  jobs = createJobRunner({ db, logger, pollMs: 200 });
  jobs.start();
  const app = createApp({ db, logger, jobs });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await jobs.stop();
  await new Promise((resolve) => server.close(resolve));
  await db.end();
});

// ------------------------------------------------------------------------------------- helpers

let counter = 0;
const name = (prefix = 'ds') => `${prefix}_${process.pid}_${++counter}`;

async function call(method, tenant, path, body, { key = KEYS[tenant] } = {}) {
  const res = await fetch(`${base}/v1/tenants/${tenant}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key === null ? {} : { 'X-Api-Key': key }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, type: res.headers.get('content-type'), body: text ? JSON.parse(text) : null, text };
}
const get = (tenant, path, opts) => call('GET', tenant, path, undefined, opts);
const post = (tenant, path, body, opts) => call('POST', tenant, path, body, opts);

function expectProblem(res, status, code) {
  assert.equal(res.status, status, res.text);
  assert.match(res.type, /^application\/problem\+json/);
  for (const k of ['type', 'title', 'status', 'detail']) assert.ok(k in res.body, `problem has ${k}`);
  if (code) assert.ok(res.body.type.endsWith(code), `${res.body.type} ends with ${code}`);
  return res.body;
}

/** Insert raw rows: plain objects (file test.csv, rows 1..n) or [file, row, data]. */
async function addRows(tenant, dataset, rows) {
  const values = rows.map((r, i) => (Array.isArray(r) ? r : ['test.csv', i + 1, r]));
  await db.query(
    `INSERT INTO raw_records (tenant_id, dataset, source_file, source_row, row_data)
     SELECT $1, $2, f, n, d FROM unnest($3::text[], $4::int[], $5::jsonb[]) AS u(f, n, d)`,
    [tenant, dataset, values.map((v) => v[0]), values.map((v) => v[1]), values.map((v) => JSON.stringify(v[2]))],
  );
}

const col = (source, meaning, type = 'text', extra = {}) => ({
  source_name: source, meaning, type, can_be_empty: false, part_of_id: false, ...extra,
});

async function suggest(tenant, dataset, columns, expect = 201) {
  const res = await post(tenant, '/suggestions', { dataset, columns });
  assert.equal(res.status, expect, res.text);
  return res.body;
}

async function build(tenant, dataset, version) {
  const res = await post(tenant, `/datasets/${dataset}/builds`, { version });
  assert.equal(res.status, 202, res.text);
  for (let i = 0; i < 300; i++) {
    const job = (await get(tenant, `/jobs/${res.body.job_id}`)).body;
    if (job.status === 'succeeded' || job.status === 'failed') return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('build did not finish');
}

async function allPages(tenant, path, key) {
  const out = [];
  let cursor = null;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(tenant, `${path}${sep}limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(res.status, 200, res.text);
    out.push(...res.body[key]);
    cursor = res.body.next_cursor;
  } while (cursor);
  return out;
}

const check = (result, name, column = null) => result.checks.find((c) => c.check === name && c.column === column);

// ------------------------------------------------------------------------------------- suggestions

describe('suggestions', () => {
  it('returns every check with its numbers, and saves an approved design as version 1', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ Code: 'S1', Marks: '10' }, { Code: 'S2', Marks: '20' }]);
    const res = await suggest('green_valley', ds, [col('Code', 'student_id', 'text', { part_of_id: true }), col('Marks', 'marks', 'integer')]);
    assert.equal(res.decision, 'approved');
    assert.equal(res.version, 1);
    assert.equal(res.change_type, 'first_version');
    assert.deepEqual(res.checks.map((c) => `${c.check}:${c.column}`), [
      'column_exists:Code', 'not_empty:Code', 'column_exists:Marks', 'type_cast:Marks', 'leading_zeros:Marks',
      'not_empty:Marks', 'id_present:null', 'id_not_empty:null', 'id_unique:null',
    ]);
    const again = await get('green_valley', `/suggestions/${res.suggestion_id}`);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, res);
  });

  it('rejects a design whose column is in no raw row (201, decision rejected, nothing saved)', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ Code: 'S1' }]);
    const res = await suggest('green_valley', ds, [col('Code', 'student_id', 'text', { part_of_id: true }), col('Nope', 'marks')]);
    assert.equal(res.decision, 'rejected');
    assert.equal(res.version, null);
    assert.equal(check(res, 'column_exists', 'Nope').passed, false);
    assert.deepEqual((await get('green_valley', `/datasets/${ds}/versions`)).body.versions, []);
  });

  it('refuses invalid suggestions with 422 problem+json', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ A: '1', B: '2' }]);
    const bad = [
      { dataset: ds, columns: [col('A', 'student_id'), col('A', 'marks')] }, // same source_name
      { dataset: ds, columns: [col('A', 'marks'), col('B', 'marks')] }, // same meaning
      { dataset: ds, columns: [col('A', 'date', 'date')] }, // date without format
      { dataset: ds, columns: [col('A', 'date', 'date', { format: 'YYYY/MM/DD' })] }, // unknown format
      { dataset: ds, columns: [col('A', 'nickname')] }, // unknown meaning
      { dataset: ds, columns: [] },
      { dataset: 'Bad-Name', columns: [col('A', 'other')] },
      { dataset: ds, columns: [{ source_name: 'A', meaning: 'other', type: 'text' }] }, // missing fields
      { dataset: ds, tenant_id: 'sunrise', columns: [col('A', 'other')] },
      { columns: [col('A', 'other')] },
    ];
    for (const body of bad) expectProblem(await post('green_valley', '/suggestions', body), 422, 'invalid_suggestion');
    expectProblem(await post('green_valley', '/suggestions', ['not', 'an', 'object']), 422);
  });

  it('a body that is not JSON is a 400 problem', async () => {
    const res = await fetch(`${base}/v1/tenants/green_valley/suggestions`, {
      method: 'POST', headers: { 'X-Api-Key': 'gv_key', 'Content-Type': 'application/json' }, body: '{nope',
    });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /problem\+json/);
  });

  it('same design twice → one version, change_type null the second time; column order and confidence do not matter', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ A: 'x', B: '1' }]);
    const a = await suggest('green_valley', ds, [col('A', 'student_id', 'text', { part_of_id: true, confidence: 0.3 }), col('B', 'marks', 'integer')]);
    const b = await suggest('green_valley', ds, [col('B', 'marks', 'integer'), col('A', 'student_id', 'text', { part_of_id: true, confidence: 0.9 })]);
    assert.equal(a.version, 1);
    assert.equal(b.version, 1);
    assert.equal(b.change_type, null);
    assert.equal((await get('green_valley', `/datasets/${ds}/versions`)).body.versions.length, 1);
  });

  it('numbers versions 1..n with no gaps or twins under concurrent requests', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ A: 'x', B: '1', C: '2', D: '3', E: '4', F: '5' }]);
    const id = col('A', 'student_id', 'text', { part_of_id: true });
    const extras = ['B', 'C', 'D', 'E', 'F'];
    // Five different designs at once, plus five copies of one design.
    const designs = extras.map((x, i) => [id, col(x, ['marks', 'max_marks', 'room', 'remarks', 'other'][i], 'text', { can_be_empty: true })]);
    const results = await Promise.all([
      ...designs.map((d) => suggest('green_valley', ds, d)),
      ...Array.from({ length: 5 }, () => suggest('green_valley', ds, [id])),
    ]);
    // Which designs need a person depends on which one landed first (each is compared with the
    // latest version), but the numbering must always be 1..n, with every approval pointing at one.
    const versions = (await get('green_valley', `/datasets/${ds}/versions`)).body.versions.map((v) => v.version);
    assert.ok(versions.length >= 1);
    assert.deepEqual(versions, Array.from({ length: versions.length }, (_, i) => i + 1));
    const approved = results.filter((r) => r.decision === 'approved');
    assert.ok(approved.length >= 1);
    for (const r of approved) assert.ok(versions.includes(r.version));
    // "Same design twice" is compared with the latest version under the lock, so no version ever
    // repeats the one just before it (going back to an older design, A → B → A, is a real change).
    const { rows: [f] } = await db.query(
      `SELECT count(*)::int AS repeats FROM (
         SELECT fingerprint = lag(fingerprint) OVER (ORDER BY version) AS same
         FROM dataset_versions v JOIN datasets d ON d.id = v.dataset_id WHERE d.dataset = $1) x
       WHERE same`, [ds]);
    assert.equal(f.repeats, 0);
  });

  it('a change that needs a person is needs_review even when every check passes', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ A: 'x', B: 'y' }, { A: 'z', B: 'y' }]);
    await suggest('green_valley', ds, [col('A', 'student_id', 'text', { part_of_id: true }), col('B', 'remarks')]);
    const removed = await suggest('green_valley', ds, [col('A', 'student_id', 'text', { part_of_id: true })]);
    assert.equal(removed.decision, 'needs_review');
    assert.equal(removed.change_type, 'column_removed');
    assert.ok(removed.checks.every((c) => c.passed));
    const done = await post('green_valley', `/suggestions/${removed.suggestion_id}/approve`, { approved_by: 'tests' });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.body.decision, 'approved');
    assert.equal(done.body.version, 2);
    assert.equal(done.body.change_type, 'column_removed');
  });
});

// ------------------------------------------------------------------------------------- approvals

describe('approvals', () => {
  it('a person can accept judgement checks (leading zeros) but not data checks', async () => {
    const ds = name();
    await addRows('green_valley', ds, [{ Roll: '001', Sec: 'A' }, { Roll: '002', Sec: 'A' }, { Roll: '002', Sec: 'B' }]);
    const res = await suggest('green_valley', ds, [col('Roll', 'student_id', 'integer', { part_of_id: true }), col('Sec', 'section')]);
    assert.equal(res.decision, 'needs_review');
    assert.equal(check(res, 'leading_zeros', 'Roll').failed, 3);
    assert.equal(check(res, 'id_unique').failed, 1);

    // Unknown column in the overrides: 422, nothing saved.
    expectProblem(await post('green_valley', `/suggestions/${res.suggestion_id}/approve`, { columns: [{ source_name: 'Nope', type: 'text' }] }), 422);
    // The ID still repeats: 409 with the new result, nothing saved.
    const refused = expectProblem(await post('green_valley', `/suggestions/${res.suggestion_id}/approve`, {}), 409, 'checks_failed');
    assert.equal(refused.result.suggestion_id, res.suggestion_id);
    assert.equal(check(refused.result, 'id_unique').passed, false);
    assert.deepEqual((await get('green_valley', `/datasets/${ds}/versions`)).body.versions, []);
    assert.equal((await get('green_valley', `/suggestions/${res.suggestion_id}`)).body.decision, 'needs_review');

    // Section joins the ID; leading zeros are accepted by the approval.
    const ok = await post('green_valley', `/suggestions/${res.suggestion_id}/approve`, { columns: [{ source_name: 'Sec', part_of_id: true }] });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.decision, 'approved');
    assert.equal(ok.body.version, 1);
    const saved = (await get('green_valley', `/datasets/${ds}/versions/1`)).body;
    assert.deepEqual(saved.columns.filter((c) => c.part_of_id).map((c) => c.source_name), ['Roll', 'Sec']);

    expectProblem(await post('green_valley', `/suggestions/${res.suggestion_id}/approve`, {}), 409, 'already_approved');
  });
});

// ------------------------------------------------------------------------------------- builds and reads

describe('builds, rows and rejected values', () => {
  let ds;
  let version;
  let job;
  const rows = [
    ['b.csv', 1, { Id: 'S1', Marks: '78.5', Present: 'Y', When: '15/06/2026', Big: '12345678901234567890.25', Note: ' hi ' }],
    ['b.csv', 2, { Id: 'S2', Marks: 'AB', Present: 'n', When: '16/06/2026', Big: '1' }], // AB → empty (marker)
    ['b.csv', 3, { Id: 'S3', Marks: 'x', Present: 'Y', When: '17/06/2026', Big: '2' }], // cannot_convert Marks
    ['b.csv', 4, { Id: 'S1', Marks: '50', Present: 'Y', When: '18/06/2026', Big: '3' }], // duplicate of row 1
    ['b.csv', 5, { Id: '', Marks: '60', Present: 'maybe', When: '2026-06-19', Big: '4' }], // empty ID + 2 bad values
    ['a.csv', 9, { Id: 'S9', Marks: '1', Present: 'yes', When: '01/01/2026', Big: '-0.5' }], // a.csv sorts first
  ];

  before(async () => {
    ds = name();
    await addRows('green_valley', ds, rows);
    const res = await suggest('green_valley', ds, [
      col('Id', 'student_id', 'text', { part_of_id: true }),
      col('Marks', 'marks', 'decimal', { can_be_empty: true, empty_values: ['AB'] }),
      col('Present', 'attendance_status', 'boolean'),
      col('When', 'date', 'date', { format: 'DD/MM/YYYY' }),
      col('Big', 'max_marks', 'decimal'),
      col('Note', 'remarks', 'text', { can_be_empty: true }),
    ]);
    // With 6 rows every bad value is over the 0.1% limit, and the ID is empty once and repeats once,
    // so no one can approve this design. A design approved on earlier data can still meet such rows
    // at build time (new rows arrive); save it directly to test exactly that.
    const ok = await post('green_valley', `/suggestions/${res.suggestion_id}/approve`, {});
    assert.equal(ok.status, 409);
    // Save the strict design directly so the build has something to reject.
    const { rows: [d] } = await db.query("INSERT INTO datasets (tenant_id, dataset) VALUES ('green_valley', $1) ON CONFLICT (tenant_id, dataset) DO UPDATE SET dataset = EXCLUDED.dataset RETURNING id, latest_version", [ds]);
    const { rows: [s] } = await db.query(
      `INSERT INTO suggestions (tenant_id, dataset, submitted, columns, decision, checks, change_type, version)
       SELECT 'green_valley', $1, columns, columns, 'approved', '[]', 'first_version', $2 FROM suggestions WHERE id = $3 RETURNING id, columns`,
      [ds, d.latest_version + 1, res.suggestion_id],
    );
    await db.query(
      `INSERT INTO dataset_versions (dataset_id, version, columns, fingerprint, change_type, suggestion_id)
       VALUES ($1, $2, $3, repeat('b', 64), $4, $5)`,
      [d.id, d.latest_version + 1, JSON.stringify(s.columns), d.latest_version === 0 ? 'first_version' : 'other', s.id],
    );
    await db.query('UPDATE datasets SET latest_version = latest_version + 1 WHERE id = $1', [d.id]);
    version = d.latest_version + 1;
    job = await build('green_valley', ds, version);
  });

  it('counts every row once: received = loaded + rejected', () => {
    assert.equal(job.status, 'succeeded');
    assert.deepEqual([job.rows_received, job.rows_loaded, job.rows_rejected], [6, 3, 3]);
    assert.equal(job.dataset, ds);
    assert.equal(job.version, version);
    assert.equal(job.error, null);
  });

  it('rows are typed, exact, named by meaning, ordered by source_file then source_row, and paged', async () => {
    const all = await allPages('green_valley', `/datasets/${ds}/rows?version=${version}`, 'rows');
    assert.deepEqual(all.map((r) => `${r.source_file}:${r.source_row}`), ['a.csv:9', 'b.csv:1', 'b.csv:2']);
    assert.deepEqual(all[1], {
      source_file: 'b.csv', source_row: 1, student_id: 'S1', marks: 78.5, attendance_status: true,
      date: '2026-06-15', max_marks: 12345678901234567890.25, remarks: 'hi',
    });
    assert.equal(all[2].marks, null); // "AB" is empty by the column's empty_values
    assert.equal(all[2].remarks, null); // missing from the row
    // Decimals reach the client exactly: check the JSON text, not a parsed float.
    const page = await get('green_valley', `/datasets/${ds}/rows?version=${version}&limit=2`);
    assert.match(page.text, /"max_marks" : 12345678901234567890\.25|"max_marks":12345678901234567890\.25/);
  });

  it('rejected values: every bad value, ordered by source_file, source_row, column; duplicates once with column null', async () => {
    const items = await allPages('green_valley', `/datasets/${ds}/rejected?version=${version}`, 'items');
    assert.deepEqual(items, [
      { source_file: 'b.csv', source_row: 3, column: 'Marks', value: 'x', reason: 'cannot_convert' },
      { source_file: 'b.csv', source_row: 4, column: null, value: null, reason: 'duplicate_id' },
      { source_file: 'b.csv', source_row: 5, column: 'Id', value: '', reason: 'empty_not_allowed' },
      { source_file: 'b.csv', source_row: 5, column: 'Present', value: 'maybe', reason: 'cannot_convert' },
      { source_file: 'b.csv', source_row: 5, column: 'When', value: '2026-06-19', reason: 'cannot_convert' },
    ]);
  });

  it('building again replaces the table and the rejected values instead of adding to them', async () => {
    const again = await build('green_valley', ds, version);
    assert.deepEqual([again.rows_received, again.rows_loaded, again.rows_rejected], [6, 3, 3]);
    assert.equal((await allPages('green_valley', `/datasets/${ds}/rows?version=${version}`, 'rows')).length, 3);
    assert.equal((await allPages('green_valley', `/datasets/${ds}/rejected?version=${version}`, 'items')).length, 5);
    const { rows: [n] } = await db.query(
      `SELECT count(*)::int AS n FROM rejected_values r JOIN build_jobs j ON j.id = r.job_id
       JOIN dataset_versions v ON v.id = j.version_id JOIN datasets d ON d.id = v.dataset_id WHERE d.dataset = $1`, [ds]);
    assert.equal(n.n, 5);
  });

  it('two builds of one version at once both finish, and leave one copy', async () => {
    const [a, b] = await Promise.all([build('green_valley', ds, version), build('green_valley', ds, version)]);
    assert.equal(a.status, 'succeeded');
    assert.equal(b.status, 'succeeded');
    assert.equal((await allPages('green_valley', `/datasets/${ds}/rows?version=${version}`, 'rows')).length, 3);
    assert.equal((await allPages('green_valley', `/datasets/${ds}/rejected?version=${version}`, 'items')).length, 5);
  });

  it('read errors: 409 not_built, 404 unknown version, 422 bad paging values', async () => {
    const other = name();
    await addRows('green_valley', other, [{ A: '1' }]);
    const v = (await suggest('green_valley', other, [col('A', 'student_id', 'text', { part_of_id: true })])).version;
    expectProblem(await get('green_valley', `/datasets/${other}/rows?version=${v}`), 409, 'not_built');
    expectProblem(await get('green_valley', `/datasets/${other}/rows`), 409, 'not_built');
    expectProblem(await get('green_valley', `/datasets/${other}/rejected?version=${v}`), 409, 'not_built');
    expectProblem(await get('green_valley', `/datasets/${ds}/rows?version=99`), 404);
    expectProblem(await get('green_valley', `/datasets/${ds}/rejected`), 422);
    expectProblem(await get('green_valley', `/datasets/${ds}/rows?limit=0`), 422);
    expectProblem(await get('green_valley', `/datasets/${ds}/rows?limit=1001`), 422);
    expectProblem(await get('green_valley', `/datasets/${ds}/rows?cursor=bm9wZQ`), 422, 'invalid_cursor');
    expectProblem(await post('green_valley', `/datasets/${ds}/builds`, { version: 99 }), 404);
    expectProblem(await post('green_valley', `/datasets/${ds}/builds`, { version: '1' }), 422);
    expectProblem(await get('green_valley', '/jobs/00000000-0000-0000-0000-000000000000'), 404);
    expectProblem(await get('green_valley', '/datasets/no_such_ds/versions'), 404);
  });

  it('without ?version, rows come from the highest version with a completed build', async () => {
    const res = await get('green_valley', `/datasets/${ds}/rows`);
    assert.equal(res.status, 200);
    assert.equal(res.body.version, version);
  });

  it('a version whose columns are in no raw row still builds: a missing value is empty', async () => {
    const gone = name();
    await addRows('green_valley', gone, [{ A: 'a1', B: 'b' }, { A: 'a2', B: 'b' }]);
    const v = await suggest('green_valley', gone, [col('A', 'student_id', 'text', { part_of_id: true }), col('B', 'remarks', 'text', { can_be_empty: true })]);
    await db.query('UPDATE raw_records SET row_data = row_data - $2 WHERE dataset = $1', [gone, 'B']);
    const j = await build('green_valley', gone, v.version);
    assert.deepEqual([j.rows_received, j.rows_loaded, j.rows_rejected], [2, 2, 0]);
    const rowsOut = await allPages('green_valley', `/datasets/${gone}/rows`, 'rows');
    assert.deepEqual(rowsOut.map((r) => r.remarks), [null, null]);
  });
});

// ------------------------------------------------------------------------------------- hostile names

describe('hostile column names, end to end', () => {
  it('are only ever values: checked, built, read and reported exactly, and nothing else is touched', async () => {
    const ds = name();
    const hostile = {
      id: 'Roll"; DROP TABLE raw_records; --',
      marks: "marks'); DELETE FROM api_keys; --",
      proto: '__proto__',
      ctor: 'constructor',
      unicode: 'Ñame 名前 \u0000?'.replace('\u0000', ''),
    };
    await addRows('green_valley', ds, [
      { [hostile.id]: 'S1', [hostile.marks]: '10', [hostile.proto]: 'p1', [hostile.ctor]: 'c1', [hostile.unicode]: 'n1' },
      { [hostile.id]: 'S2', [hostile.marks]: 'bad', [hostile.proto]: 'p2', [hostile.ctor]: 'c2', [hostile.unicode]: 'n2' },
      ...Array.from({ length: 2000 }, (_, i) => ({ [hostile.id]: `T${i}`, [hostile.marks]: String(i), [hostile.proto]: 'p', [hostile.ctor]: 'c', [hostile.unicode]: 'n' })),
    ]);
    const res = await suggest('green_valley', ds, [
      col(hostile.id, 'student_id', 'text', { part_of_id: true }),
      col(hostile.marks, 'marks', 'integer'),
      col(hostile.proto, 'remarks'),
      col(hostile.ctor, 'class'),
      col(hostile.unicode, 'student_name'),
    ]);
    assert.equal(res.decision, 'approved', JSON.stringify(res.checks.filter((c) => !c.passed)));
    assert.equal(check(res, 'column_exists', '__proto__').passed, true);
    assert.equal(check(res, 'type_cast', hostile.marks).failed, 1);

    const job = await build('green_valley', ds, res.version);
    assert.deepEqual([job.rows_received, job.rows_loaded, job.rows_rejected], [2002, 2001, 1]);
    const page = (await get('green_valley', `/datasets/${ds}/rows?limit=1`)).body;
    assert.deepEqual(page.rows[0], { source_file: 'test.csv', source_row: 1, student_id: 'S1', marks: 10, remarks: 'p1', class: 'c1', student_name: 'n1' });
    const items = await allPages('green_valley', `/datasets/${ds}/rejected?version=${res.version}`, 'items');
    assert.deepEqual(items, [{ source_file: 'test.csv', source_row: 2, column: hostile.marks, value: 'bad', reason: 'cannot_convert' }]);

    const { rows } = await db.query("SELECT to_regclass('public.raw_records') IS NOT NULL AS raw, (SELECT count(*)::int FROM api_keys) AS keys");
    assert.deepEqual(rows[0], { raw: true, keys: 2 });
    // The clean table's columns are the meanings, never the source names.
    const { rows: cols } = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'clean' AND table_name LIKE 'ct\\_%' AND table_name NOT LIKE '%staging%'
       GROUP BY column_name ORDER BY column_name`);
    for (const c of cols) assert.match(c.column_name, /^[a-z_]+$/);
  });
});

// ------------------------------------------------------------------------------------- joins

describe('joins', () => {
  let students;
  let marks;
  before(async () => {
    students = name('students');
    marks = name('marks');
    await addRows('sunrise', students, [{ Id: 'S1' }, { Id: 'S2' }, { Id: 'S3' }]);
    await addRows('sunrise', marks, [
      { Id: 'S1', Sub: 'm' }, { Id: 'S1', Sub: 'e' }, { Id: 'S2', Sub: 'm' }, { Id: 'S3', Sub: 'm' },
    ]);
    const s = await suggest('sunrise', students, [col('Id', 'student_id', 'text', { part_of_id: true })]);
    const m = await suggest('sunrise', marks, [col('Id', 'student_id', 'text', { part_of_id: true }), col('Sub', 'subject', 'text', { part_of_id: true })]);
    await build('sunrise', students, s.version);
    await build('sunrise', marks, m.version);
  });

  const join = (l, r) => post('sunrise', '/joins/check', { left: l, right: r });

  it('many marks to one student: safe', async () => {
    const res = await join({ dataset: marks, column: 'student_id' }, { dataset: students, column: 'student_id' });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, {
      left_rows: 4, right_rows: 3, left_unique: false, right_unique: true, match_rate: 1,
      kind: 'many_to_one', double_counts: false, decision: 'safe',
    });
  });

  it('student to many marks: double counts, never safe', async () => {
    const res = await join({ dataset: students, column: 'student_id' }, { dataset: marks, column: 'student_id', version: 1 });
    assert.equal(res.body.kind, 'one_to_many');
    assert.equal(res.body.double_counts, true);
    assert.equal(res.body.decision, 'unsafe');
  });

  it('low match rate is unsafe; empty values never match', async () => {
    const few = name('few');
    await addRows('sunrise', few, [{ Id: 'S1', K: '' }, { Id: 'X1', K: '' }, { Id: 'X2', K: '' }]);
    const v = await suggest('sunrise', few, [col('Id', 'student_id', 'text', { part_of_id: true }), col('K', 'remarks', 'text', { can_be_empty: true })]);
    await build('sunrise', few, v.version);
    const res = (await join({ dataset: few, column: 'student_id' }, { dataset: students, column: 'student_id' })).body;
    assert.equal(res.match_rate, 1 / 3);
    assert.equal(res.decision, 'unsafe');
    const empty = (await join({ dataset: few, column: 'remarks' }, { dataset: few, column: 'remarks' })).body;
    assert.equal(empty.match_rate, 0);
    assert.equal(empty.left_unique, true);
  });

  it('422 for a column not in the version or different types; 409 when a side is not built; 404 for an unknown dataset', async () => {
    expectProblem(await join({ dataset: marks, column: 'marks' }, { dataset: students, column: 'student_id' }), 422);
    const unbuilt = name('unbuilt');
    await addRows('sunrise', unbuilt, [{ Id: 'S1' }]);
    await suggest('sunrise', unbuilt, [col('Id', 'student_id', 'text', { part_of_id: true })]);
    expectProblem(await join({ dataset: unbuilt, column: 'student_id' }, { dataset: students, column: 'student_id' }), 409, 'not_built');
    expectProblem(await join({ dataset: 'nope', column: 'student_id' }, { dataset: students, column: 'student_id' }), 404);
    expectProblem(await post('sunrise', '/joins/check', { left: { dataset: marks } }), 422);
  });
});

// ------------------------------------------------------------------------------------- tenant isolation

describe('tenant isolation on every route', () => {
  let ds;
  let suggestionId;
  let jobId;
  before(async () => {
    ds = name('private');
    await addRows('green_valley', ds, [{ A: 'g1' }, { A: 'g2' }]);
    const s = await suggest('green_valley', ds, [col('A', 'student_id', 'text', { part_of_id: true })]);
    suggestionId = s.suggestion_id;
    jobId = (await post('green_valley', `/datasets/${ds}/builds`, { version: 1 })).body.job_id;
    await build('green_valley', ds, 1);
  });

  it('Sunrise\'s key on any Green Valley path is 404, identical to a path that does not exist', async () => {
    const routes = [
      ['POST', '/suggestions', { dataset: ds, columns: [col('A', 'student_id', 'text', { part_of_id: true })] }],
      ['GET', `/suggestions/${suggestionId}`],
      ['POST', `/suggestions/${suggestionId}/approve`, {}],
      ['GET', `/datasets/${ds}/versions`],
      ['GET', `/datasets/${ds}/versions/1`],
      ['POST', `/datasets/${ds}/builds`, { version: 1 }],
      ['GET', `/jobs/${jobId}`],
      ['GET', `/datasets/${ds}/rows?version=1`],
      ['GET', `/datasets/${ds}/rejected?version=1`],
      ['POST', '/joins/check', { left: { dataset: ds, column: 'student_id' }, right: { dataset: ds, column: 'student_id' } }],
      ['POST', `/datasets/${ds}/versions/1/activate`],
      ['POST', `/datasets/${ds}/versions/1/rollback`],
    ];
    const reference = expectProblem(await get('no_such_group', '/datasets/x/versions', { key: 'sr_key' }), 404);
    for (const [method, path, body] of routes) {
      const res = await call(method, 'green_valley', path, body, { key: 'sr_key' });
      assert.deepEqual(expectProblem(res, 404), reference, `${method} ${path}`);
    }
  });

  it('Sunrise using its own path cannot reach Green Valley\'s suggestion, job, dataset or tables', async () => {
    expectProblem(await get('sunrise', `/suggestions/${suggestionId}`), 404);
    expectProblem(await post('sunrise', `/suggestions/${suggestionId}/approve`, {}), 404);
    expectProblem(await get('sunrise', `/jobs/${jobId}`), 404);
    expectProblem(await get('sunrise', `/datasets/${ds}/versions`), 404);
    expectProblem(await get('sunrise', `/datasets/${ds}/rows`), 404);
    expectProblem(await post('sunrise', `/datasets/${ds}/builds`, { version: 1 }), 404);
    expectProblem(await post('sunrise', '/suggestions', { dataset: ds, columns: [col('A', 'student_id')] }), 404);
    expectProblem(await post('sunrise', '/joins/check', { left: { dataset: ds, column: 'student_id' }, right: { dataset: ds, column: 'student_id' } }), 404);
  });

  it('no key is 401 on every route', async () => {
    for (const path of [`/datasets/${ds}/rows`, `/jobs/${jobId}`, `/suggestions/${suggestionId}`]) {
      expectProblem(await get('green_valley', path, { key: null }), 401);
    }
    expectProblem(await post('green_valley', '/joins/check', {}, { key: null }), 401);
  });
});

// ------------------------------------------------------------------------------------- bonus

describe('bonus: activate and roll back', () => {
  let ds;
  const id = col('Id', 'student_id', 'text', { part_of_id: true });

  /** Suggest, and approve as a person if the change needs one. */
  async function save(columns) {
    const res = await suggest('green_valley', ds, columns);
    if (res.decision === 'approved') return res;
    const done = await post('green_valley', `/suggestions/${res.suggestion_id}/approve`, { approved_by: 'tests' });
    assert.equal(done.status, 200, done.text);
    return done.body;
  }

  before(async () => {
    ds = name('act');
    // 1,000 rows; row 3 holds a half mark. One bad value in 1,000 is within the 0.1% limit.
    await addRows('green_valley', ds, Array.from({ length: 1000 }, (_, i) => ({ Id: `S${i + 1}`, M: i === 2 ? '30.5' : String(i + 1) })));
  });

  it('activates, refuses a version that rejects active rows or changes totals, and rolls back', async () => {
    const v1 = await save([id, col('M', 'marks', 'decimal')]);
    assert.equal(v1.version, 1);
    let res = await post('green_valley', `/datasets/${ds}/versions/1/activate`);
    assert.equal(res.status, 200, res.text); // built on the way
    assert.deepEqual(res.body, { dataset: ds, active_version: 1 });
    res = await post('green_valley', `/datasets/${ds}/versions/1/activate`);
    assert.deepEqual(res.body, { dataset: ds, active_version: 1 }); // already active: a no-op

    // v2 types M as integer: row 3 ("30.5") would be rejected, but version 1 loads it → refused.
    const v2 = await save([id, col('M', 'marks', 'integer')]);
    let body = expectProblem(await post('green_valley', `/datasets/${ds}/versions/${v2.version}/activate`), 409, 'activation_refused');
    assert.match(body.detail, /rejected by version 2 \(test\.csv:3\)/);

    // v3 counts "20" as empty: the same rows load, but the total of marks changes → refused.
    const v3 = await save([id, col('M', 'marks', 'decimal', { can_be_empty: true, empty_values: ['20'] })]);
    body = expectProblem(await post('green_valley', `/datasets/${ds}/versions/${v3.version}/activate`), 409, 'activation_refused');
    assert.match(body.detail, /total of "marks" would change/);
    assert.equal((await get('green_valley', `/datasets/${ds}/rows?limit=1`)).body.version, 1); // readers stayed

    // v4 adds a column and keeps the totals → activates; readers and the stable view move together.
    await db.query("UPDATE raw_records SET row_data = row_data || '{\"N\": \"x\"}' WHERE dataset = $1", [ds]);
    const v4 = await save([id, col('M', 'marks', 'decimal'), col('N', 'remarks', 'text', { can_be_empty: true })]);
    res = await post('green_valley', `/datasets/${ds}/versions/${v4.version}/activate`);
    assert.equal(res.status, 200, res.text);
    assert.equal((await get('green_valley', `/datasets/${ds}/rows?limit=1`)).body.version, v4.version);
    const { rows: [d] } = await db.query('SELECT id FROM datasets WHERE dataset = $1', [ds]);
    const { rows: [view] } = await db.query(`SELECT count(*)::int AS n, sum(marks)::text AS total, min(remarks) AS r FROM clean.active_${d.id}`);
    assert.deepEqual(view, { n: 1000, total: '500527.5', r: 'x' }); // 1 + ... + 1000, with 3 read as 30.5

    // Roll back: only the active version, back to the one active before it, then no further.
    expectProblem(await post('green_valley', `/datasets/${ds}/versions/1/rollback`), 409, 'not_active');
    res = await post('green_valley', `/datasets/${ds}/versions/${v4.version}/rollback`);
    assert.deepEqual(res.body, { dataset: ds, active_version: 1 });
    assert.equal((await get('green_valley', `/datasets/${ds}/rows?limit=1`)).body.version, 1);
    const { rows: back } = await db.query(`SELECT * FROM clean.active_${d.id} LIMIT 1`);
    assert.equal('remarks' in back[0], false);
    expectProblem(await post('green_valley', `/datasets/${ds}/versions/1/rollback`), 409, 'nothing_to_roll_back_to');

    // Rebuilding the active version keeps the stable view working.
    await build('green_valley', ds, 1);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM clean.active_${d.id}`)).rows[0].n, 1000);
  });
});

// ------------------------------------------------------------------------------------- job queue

describe('job queue', () => {
  it('a job left running by a stopped worker is queued again, then failed after too many attempts', async () => {
    const ds = name('stale');
    await addRows('green_valley', ds, [{ A: 'x' }]);
    await suggest('green_valley', ds, [col('A', 'student_id', 'text', { part_of_id: true })]);
    const { rows: [v] } = await db.query(
      'SELECT v.id FROM dataset_versions v JOIN datasets d ON d.id = v.dataset_id WHERE d.dataset = $1', [ds]);
    const { rows: [j] } = await db.query(
      `INSERT INTO build_jobs (tenant_id, version_id, status, attempts, started_at, heartbeat_at)
       VALUES ('green_valley', $1, 'running', 3, now(), now() - interval '10 minutes'),
              ('green_valley', $1, 'running', 1, now(), now() - interval '10 minutes') RETURNING id`, [v.id]);
    const recovered = await jobsDb.recoverStale(db, { staleSeconds: 60, maxAttempts: 3 });
    const mine = recovered.filter((r) => r.id === j.id);
    assert.deepEqual(mine.map((r) => r.status), ['failed']);
    assert.ok(recovered.some((r) => r.status === 'queued'));
  });
});
