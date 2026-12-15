'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { freshDatabase, migrate, testDatabaseUrl } = require('./helpers');
const { upsertKeys, tenantForKey, hashKey } = require('../../src/db/apiKeys');

let db;

before(async () => {
  db = await freshDatabase();
});
after(async () => {
  await db?.end();
});

/** A tenant, a dataset row, a suggestion and version 1, the way the service will save them. */
async function seedVersion(tenant = 'green_valley', dataset = 'exam_marks') {
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING', [tenant]);
  const { rows: [ds] } = await db.query(
    `INSERT INTO datasets (tenant_id, dataset, latest_version) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, dataset) DO UPDATE SET latest_version = datasets.latest_version RETURNING id`,
    [tenant, dataset],
  );
  const columns = JSON.stringify([{ source_name: 'Roll_No', meaning: 'student_id', type: 'text', can_be_empty: false, part_of_id: true }]);
  const { rows: [s] } = await db.query(
    `INSERT INTO suggestions (tenant_id, dataset, submitted, columns, decision, checks, change_type, version)
     VALUES ($1, $2, $3, $3, 'approved', '[]', 'first_version', 1) RETURNING id`,
    [tenant, dataset, columns],
  );
  const { rows: [v] } = await db.query(
    `INSERT INTO dataset_versions (dataset_id, version, columns, fingerprint, change_type, suggestion_id)
     VALUES ($1, 1, $2, $3, 'first_version', $4) RETURNING id`,
    [ds.id, columns, 'a'.repeat(64), s.id],
  );
  return { datasetId: ds.id, suggestionId: s.id, versionId: v.id };
}

const rejects = (promise, pattern) => assert.rejects(promise, (err) => {
  assert.match(err.message, pattern);
  return true;
});

describe('migrations', () => {
  it('create every table on an empty database, and can be undone and redone', async () => {
    const tables = async () => (await db.query(
      `SELECT table_schema || '.' || table_name AS t FROM information_schema.tables
       WHERE table_schema IN ('public', 'clean') ORDER BY 1`,
    )).rows.map((r) => r.t);
    const first = ['public.api_keys', 'public.build_jobs', 'public.clean_builds', 'public.dataset_versions',
      'public.datasets', 'public.pgmigrations', 'public.raw_records', 'public.rejected_values',
      'public.suggestions', 'public.tenants'];
    const expected = [...first, 'public.activations'].sort();
    const functions = async () => (await db.query(
      "SELECT proname FROM pg_proc WHERE proname LIKE 'ss\\_%' ORDER BY 1",
    )).rows.map((r) => r.proname);
    const castFunctions = ['ss_cast_boolean', 'ss_cast_date', 'ss_cast_decimal', 'ss_cast_integer', 'ss_trim', 'ss_value'];
    assert.deepEqual(await tables(), expected);
    assert.deepEqual(await functions(), castFunctions);
    await migrate(testDatabaseUrl(), 'down');
    assert.deepEqual(await tables(), first);
    assert.deepEqual(await functions(), []);
    await migrate(testDatabaseUrl(), 'down');
    assert.deepEqual(await tables(), ['public.pgmigrations', 'public.raw_records']);
    await migrate(testDatabaseUrl(), 'up');
    assert.deepEqual(await tables(), expected);
    assert.deepEqual(await functions(), castFunctions);
  });

  it('create raw_records exactly as the seed loader does, so the loader still works afterwards', async () => {
    const { rows } = await db.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'raw_records' ORDER BY ordinal_position`,
    );
    assert.deepEqual(rows.map((r) => `${r.column_name}:${r.data_type}:${r.is_nullable}`), [
      'id:bigint:NO', 'tenant_id:text:NO', 'dataset:text:NO', 'source_file:text:NO',
      'source_row:integer:NO', 'row_data:jsonb:NO', 'received_at:timestamp with time zone:NO',
    ]);
  });
});

describe('rule 7: saved versions can never be changed', () => {
  it('refuses UPDATE, DELETE and TRUNCATE on dataset_versions', async () => {
    const { versionId } = await seedVersion();
    await rejects(db.query('UPDATE dataset_versions SET change_type = $1 WHERE id = $2', ['other', versionId]), /can never be changed \(UPDATE refused\)/);
    await rejects(db.query('DELETE FROM dataset_versions WHERE id = $1', [versionId]), /DELETE refused/);
    await rejects(db.query('TRUNCATE dataset_versions CASCADE'), /TRUNCATE refused/);
    const { rows } = await db.query('SELECT change_type FROM dataset_versions WHERE id = $1', [versionId]);
    assert.equal(rows[0].change_type, 'first_version');
  });

  it('allows only one version with a given number per dataset', async () => {
    const { datasetId, suggestionId } = await seedVersion('sunrise', 'students');
    await rejects(db.query(
      `INSERT INTO dataset_versions (dataset_id, version, columns, fingerprint, change_type, suggestion_id)
       VALUES ($1, 1, '[{"source_name":"x"}]', $2, 'first_version', $3)`,
      [datasetId, 'b'.repeat(64), suggestionId],
    ), /duplicate key value violates unique constraint/);
  });

  it('only version 1 is a first_version', async () => {
    const { datasetId, suggestionId } = await seedVersion('sunrise', 'classes');
    await rejects(db.query(
      `INSERT INTO dataset_versions (dataset_id, version, columns, fingerprint, change_type, suggestion_id)
       VALUES ($1, 2, '[{"source_name":"x"}]', $2, 'first_version', $3)`,
      [datasetId, 'c'.repeat(64), suggestionId],
    ), /check constraint/);
  });

  it('a suggestion is approved exactly when it has a version', async () => {
    await rejects(db.query(
      `INSERT INTO suggestions (tenant_id, dataset, submitted, columns, decision, checks) VALUES ('green_valley', 'x', '[]', '[]', 'approved', '[]')`,
    ), /check constraint/);
  });
});

describe('rule 11: the database refuses row counts that do not add up', () => {
  it('a completed build must have rows received = loaded + rejected', async () => {
    const { versionId } = await seedVersion('green_valley', 'attendance');
    const { rows: [job] } = await db.query(
      `INSERT INTO build_jobs (tenant_id, version_id) VALUES ('green_valley', $1) RETURNING id`, [versionId],
    );
    await rejects(db.query(
      `INSERT INTO clean_builds (version_id, job_id, rows_received, rows_loaded, rows_rejected) VALUES ($1, $2, 10, 8, 1)`,
      [versionId, job.id],
    ), /check constraint/);
    await rejects(db.query(
      `UPDATE build_jobs SET status = 'succeeded', rows_received = 10, rows_loaded = 8, rows_rejected = 1 WHERE id = $1`, [job.id],
    ), /check constraint/);
    await db.query(
      `INSERT INTO clean_builds (version_id, job_id, rows_received, rows_loaded, rows_rejected) VALUES ($1, $2, 10, 9, 1)`,
      [versionId, job.id],
    );
  });

  it('a rejected value has a known reason, and a column unless it is a duplicate ID', async () => {
    const { versionId } = await seedVersion('green_valley', 'classes');
    const { rows: [job] } = await db.query(
      `INSERT INTO build_jobs (tenant_id, version_id) VALUES ('green_valley', $1) RETURNING id`, [versionId],
    );
    const insert = (column, reason) => db.query(
      `INSERT INTO rejected_values (job_id, raw_id, source_file, source_row, column_name, value, reason)
       VALUES ($1, 1, 'f.csv', 1, $2, 'x', $3)`, [job.id, column, reason],
    );
    await insert('Marks', 'cannot_convert');
    await insert(null, 'duplicate_id');
    await rejects(insert('Marks', 'looked_wrong'), /check constraint/);
    await rejects(insert(null, 'cannot_convert'), /check constraint/);
    await rejects(insert('Marks', 'duplicate_id'), /check constraint/);
  });
});

describe('API keys', () => {
  it('are stored only as hashes and map to their school group', async () => {
    await upsertKeys(db, { gv_live_test: 'green_valley', sr_live_test: 'sunrise' });
    assert.equal(await tenantForKey(db, 'gv_live_test'), 'green_valley');
    assert.equal(await tenantForKey(db, 'sr_live_test'), 'sunrise');
    assert.equal(await tenantForKey(db, 'nope'), null);
    const { rows } = await db.query('SELECT key_hash FROM api_keys');
    assert.ok(rows.every((r) => r.key_hash.length === 32));
    assert.ok(rows.some((r) => r.key_hash.equals(hashKey('gv_live_test'))));
    const plain = await db.query("SELECT 1 FROM api_keys WHERE encode(key_hash, 'escape') LIKE '%live_test%'");
    assert.equal(plain.rowCount, 0);
  });

  it('stop working once revoked, and a re-run of the loader is idempotent', async () => {
    await db.query('UPDATE api_keys SET revoked_at = now() WHERE key_hash = $1', [hashKey('sr_live_test')]);
    assert.equal(await tenantForKey(db, 'sr_live_test'), null);
    await upsertKeys(db, { gv_live_test: 'green_valley' });
    assert.equal((await db.query('SELECT count(*)::int AS n FROM api_keys')).rows[0].n, 2);
  });

  it('refuse tenant ids that are not safe names', async () => {
    await rejects(db.query("INSERT INTO tenants (tenant_id) VALUES ('x; DROP TABLE raw_records')"), /check constraint/);
  });
});
