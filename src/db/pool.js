'use strict';
const pg = require('pg');

// Keep PostgreSQL DATE values as 'YYYY-MM-DD' strings: a JS Date would shift them by timezone.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);
// NUMERIC stays a string (pg's default) so decimals are never rounded through a float.
// BIGINT (int8) also stays a string by default; callers convert where the API wants a number.

function createPool({ databaseUrl, dbPoolSize = 10 }) {
  return new pg.Pool({ connectionString: databaseUrl, max: dbPoolSize, application_name: 'schoolsync' });
}

/** Run `fn(client)` inside one transaction; commit on success, roll back on any error. */
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createPool, withTransaction };
