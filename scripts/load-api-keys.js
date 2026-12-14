#!/usr/bin/env node
'use strict';
/**
 * Register the school groups and their API keys from seed/tenants.json (or a path given as the
 * first argument). Stores only SHA-256 hashes of the keys. Safe to run again.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createPool } = require('../src/db/pool');
const { upsertKeys } = require('../src/db/apiKeys');

async function main() {
  const file = process.argv[2] ?? path.join(__dirname, '..', 'seed', 'tenants.json');
  const keys = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const pool = createPool({ databaseUrl: process.env.DATABASE_URL, dbPoolSize: 1 });
  try {
    await upsertKeys(pool, keys);
    console.log(`Registered ${Object.keys(keys).length} API keys for: ${[...new Set(Object.values(keys))].join(', ')}`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
