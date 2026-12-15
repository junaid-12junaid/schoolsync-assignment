'use strict';
/**
 * Settings, read once from the environment (see .env.example). No secrets live in the repository.
 */

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env, or export it.`);
  return value;
}

function integer(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, got ${JSON.stringify(raw)}`);
  return n;
}

function load() {
  return Object.freeze({
    databaseUrl: required('DATABASE_URL'),
    port: integer('PORT', 8000),
    host: process.env.HOST || '0.0.0.0',
    logLevel: process.env.LOG_LEVEL || 'info',
    dbPoolSize: integer('DB_POOL_SIZE', 10),
    buildWorkers: integer('BUILD_WORKERS', 2),
  });
}

module.exports = { load };
