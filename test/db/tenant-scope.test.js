'use strict';
/** Rule 17-18 over real HTTP: the one middleware that ties a request to a school group. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDatabase } = require('./helpers');
const { upsertKeys } = require('../../src/db/apiKeys');
const { createApp } = require('../../src/app');
const { createLogger } = require('../../src/logger');

let db;
let server;
let base;

before(async () => {
  db = await freshDatabase();
  await upsertKeys(db, { gv_key: 'green_valley', sr_key: 'sunrise' });
  const app = createApp({ db, logger: createLogger('silent') });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.end();
});

const get = (path, key) => fetch(base + path, { headers: key === undefined ? {} : { 'X-Api-Key': key } });

async function expectProblem(res, status) {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type'), /^application\/problem\+json/);
  const body = await res.json();
  assert.deepEqual(['detail', 'status', 'title', 'type'].filter((k) => k in body), ['detail', 'status', 'title', 'type']);
  assert.equal(body.status, status);
  assert.ok(!/at .*\.js:\d+/.test(JSON.stringify(body)), 'no stack trace in a response');
  return body;
}

describe('keeping school groups apart', () => {
  it('a missing key is 401', async () => {
    const body = await expectProblem(await get('/v1/tenants/green_valley/datasets/students/versions'), 401);
    assert.match(body.detail, /X-Api-Key/);
  });

  it('an empty or unknown key is 401', async () => {
    await expectProblem(await get('/v1/tenants/green_valley/datasets/students/versions', ''), 401);
    await expectProblem(await get('/v1/tenants/green_valley/datasets/students/versions', 'gv_key_wrong'), 401);
  });

  it('another group\'s path is 404, never 403, and looks exactly like a group that does not exist', async () => {
    const other = await expectProblem(await get('/v1/tenants/sunrise/datasets/students/versions', 'gv_key'), 404);
    const missing = await expectProblem(await get('/v1/tenants/no_such_group/datasets/students/versions', 'gv_key'), 404);
    assert.deepEqual(other, missing);
  });

  it('a hostile tenant in the path is just a 404', async () => {
    const res = await get(`/v1/tenants/${encodeURIComponent("x'; DROP TABLE raw_records; --")}/datasets/a/versions`, 'gv_key');
    await expectProblem(res, 404);
    assert.equal((await db.query("SELECT to_regclass('public.raw_records') IS NOT NULL AS ok")).rows[0].ok, true);
  });

  it('unknown endpoints are problem+json too, and every response has a request id', async () => {
    const res = await get('/nope');
    await expectProblem(res, 404);
    assert.ok(res.headers.get('x-request-id'));
  });

  it('health check answers when the database does', async () => {
    const res = await get('/healthz');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});
