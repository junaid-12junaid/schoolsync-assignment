'use strict';
/**
 * API keys -> school group. Only SHA-256 hashes are stored (see migrations, ADR decision 12).
 */
const crypto = require('node:crypto');

function hashKey(key) {
  return crypto.createHash('sha256').update(key, 'utf8').digest();
}

/** The tenant for a key, or null when the key is unknown or revoked. */
async function tenantForKey(db, key) {
  const { rows } = await db.query(
    'SELECT tenant_id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL',
    [hashKey(key)],
  );
  return rows[0]?.tenant_id ?? null;
}

/** Register school groups and their keys (idempotent). `keys` maps API key -> tenant id. */
async function upsertKeys(db, keys) {
  for (const [key, tenant] of Object.entries(keys)) {
    await db.query('INSERT INTO tenants (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING', [tenant]);
    await db.query(
      `INSERT INTO api_keys (key_hash, tenant_id) VALUES ($1, $2)
       ON CONFLICT (key_hash) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, revoked_at = NULL`,
      [hashKey(key), tenant],
    );
  }
}

module.exports = { hashKey, tenantForKey, upsertKeys };
