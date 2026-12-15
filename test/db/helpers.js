'use strict';
/**
 * Database test helpers. Tests run against TEST_DATABASE_URL, which they wipe and re-migrate:
 * never point it at a database you care about. It must differ from DATABASE_URL.
 */
const path = require('node:path');
const { runner } = require('node-pg-migrate');
const { createPool } = require('../../src/db/pool');

function testDatabaseUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set; database tests need their own PostgreSQL database');
  if (url === process.env.DATABASE_URL) throw new Error('TEST_DATABASE_URL must differ from DATABASE_URL: the tests wipe it');
  return url;
}

const silent = { debug() {}, info() {}, warn: console.warn, error: console.error };

function migrate(databaseUrl, direction = 'up') {
  return runner({
    databaseUrl,
    dir: path.resolve(__dirname, '../../migrations'),
    migrationsTable: 'pgmigrations',
    direction,
    count: direction === 'up' ? Infinity : 1,
    checkOrder: true,
    logger: silent,
  });
}

/** Drop everything in the test database and run every migration from scratch. */
async function freshDatabase() {
  const url = testDatabaseUrl();
  const pool = createPool({ databaseUrl: url, dbPoolSize: 4 });
  await pool.query('DROP SCHEMA IF EXISTS clean CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(url);
  return pool;
}

module.exports = { testDatabaseUrl, migrate, freshDatabase };
