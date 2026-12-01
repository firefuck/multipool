import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// default file: ./data/multipool.db — but keep using a database from before the rename
const LEGACY_DB = './data/zro-pool.db';
const dbPath = process.env.DB_PATH || (existsSync(LEGACY_DB) && !existsSync('./data/multipool.db') ? LEGACY_DB : './data/multipool.db');
mkdirSync(dirname(dbPath), { recursive: true });

export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pools (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL,
  auth_style TEXT NOT NULL DEFAULT 'bearer',
  auth_name TEXT NOT NULL DEFAULT '',
  api_format TEXT NOT NULL DEFAULT 'openai',
  enabled INTEGER NOT NULL DEFAULT 1,
  routing_mode TEXT NOT NULL DEFAULT 'affinity',
  queue_timeout_ms INTEGER NOT NULL DEFAULT 30000,
  failback INTEGER NOT NULL DEFAULT 1,
  model_patterns TEXT NOT NULL DEFAULT '',
  models_cache TEXT NOT NULL DEFAULT '[]',
  models_cached_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upstream_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  concurrency_limit INTEGER NOT NULL DEFAULT 5,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  error_count INTEGER NOT NULL DEFAULT 0,
  total_requests INTEGER NOT NULL DEFAULT 0,
  total_input_tokens INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_cached_tokens INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  total_requests INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  key_id INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  gw_key_id INTEGER,
  upstream_key_id INTEGER,
  model TEXT NOT NULL DEFAULT '',
  status INTEGER,
  upstream_status INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_log_ts ON request_log(ts);
CREATE INDEX IF NOT EXISTS idx_sessions_last ON sessions(last_used_at);
`);

// ---- migration from single-pool v1 ------------------------------------------
// v1 databases have no pool_id columns. Add them; existing rows belong to the
// first pool (seeded below from ZRO_BASE_URL + the old global settings), and
// existing gateway keys stay scoped to that pool so their behavior is unchanged.
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);

const migrateFromV1 = !hasColumn('upstream_keys', 'pool_id');
if (!hasColumn('upstream_keys', 'pool_id')) db.exec('ALTER TABLE upstream_keys ADD COLUMN pool_id INTEGER NOT NULL DEFAULT 1');
if (!hasColumn('request_log', 'pool_id')) db.exec('ALTER TABLE request_log ADD COLUMN pool_id INTEGER');
if (!hasColumn('gateway_keys', 'pool_id')) {
  db.exec('ALTER TABLE gateway_keys ADD COLUMN pool_id INTEGER'); // NULL = master key (all pools)
  db.exec('UPDATE gateway_keys SET pool_id = 1');
}
if (migrateFromV1) db.exec('UPDATE request_log SET pool_id = 1 WHERE pool_id IS NULL');
// v2.2 → v2.3: cache optimizations, cache-write accounting, OAuth2 upstream credentials
for (const [col, def] of [
  ['auto_cache', 'INTEGER NOT NULL DEFAULT 1'], // anthropic: inject cache_control breakpoints
  ['cache_key', 'INTEGER NOT NULL DEFAULT 0'], // openai: send prompt_cache_key = conversation hash
  ['sticky_wait_ms', 'INTEGER NOT NULL DEFAULT 2000'], // affinity: wait for a busy pinned key
  ['extra_headers', "TEXT NOT NULL DEFAULT '{}'"], // fixed headers sent with every upstream request
]) if (!hasColumn('pools', col)) db.exec(`ALTER TABLE pools ADD COLUMN ${col} ${def}`);
if (!hasColumn('request_log', 'cache_write_tokens')) db.exec('ALTER TABLE request_log ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS oauth_clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  preset TEXT NOT NULL DEFAULT 'custom',
  grant_type TEXT NOT NULL DEFAULT 'authorization_code',
  auth_url TEXT NOT NULL DEFAULT '',
  token_url TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '',
  extra_params TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);`);
for (const [col, def] of [
  ['oauth_client_id', 'INTEGER'],
  ['oauth_refresh_token', "TEXT NOT NULL DEFAULT ''"],
  ['oauth_access_token', "TEXT NOT NULL DEFAULT ''"],
  ['oauth_expires_at', 'INTEGER NOT NULL DEFAULT 0'],
  ['oauth_subject', "TEXT NOT NULL DEFAULT ''"],
]) if (!hasColumn('upstream_keys', col)) db.exec(`ALTER TABLE upstream_keys ADD COLUMN ${col} ${def}`);

// v2.0 → v2.1: non-OpenAI formats + flexible upstream auth
if (!hasColumn('pools', 'api_format')) db.exec("ALTER TABLE pools ADD COLUMN api_format TEXT NOT NULL DEFAULT 'openai'");
if (!hasColumn('pools', 'auth_name')) {
  db.exec("ALTER TABLE pools ADD COLUMN auth_name TEXT NOT NULL DEFAULT ''");
  db.exec("UPDATE pools SET auth_style = 'header', auth_name = 'x-api-key' WHERE auth_style = 'x-api-key'");
}
db.exec(`
CREATE INDEX IF NOT EXISTS idx_upstream_pool ON upstream_keys(pool_id);
CREATE INDEX IF NOT EXISTS idx_log_pool_ts ON request_log(pool_id, ts);
`);

export function getSetting(name, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(name);
  return row ? row.value : fallback;
}

export function setSetting(name, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(name, String(value));
}

/** Normalize a provider base URL: trailing slashes removed, keeps the version path. */
export function normalizeBaseUrl(raw) {
  const u = new URL(String(raw).trim());
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('base_url harus http(s)');
  u.hash = '';
  u.search = '';
  return u.toString().replace(/\/+$/, '');
}

// seed pool #1 "zro" only when upgrading a single-pool v1 database (its keys belong to it)
// or when ZRO_BASE_URL is set; a fresh install starts with no pools.
const hasV1Data = db.prepare('SELECT COUNT(*) AS n FROM upstream_keys').get().n > 0
  || db.prepare('SELECT COUNT(*) AS n FROM gateway_keys').get().n > 0;
if (db.prepare('SELECT COUNT(*) AS n FROM pools').get().n === 0 && (hasV1Data || process.env.ZRO_BASE_URL)) {
  let base = (process.env.ZRO_BASE_URL || 'https://zro.moonmath.ai').replace(/\/+$/, '');
  if (!/\/v\d+[a-z]*$/i.test(base)) base += '/v1'; // v1 env var was an origin without /v1
  db.prepare(`INSERT INTO pools (id, slug, name, base_url, routing_mode, queue_timeout_ms, failback, model_patterns, created_at)
              VALUES (1, 'zro', 'Zro', ?, ?, ?, ?, '', ?)`)
    .run(
      normalizeBaseUrl(base),
      getSetting('routing_mode', 'affinity'),
      Number(getSetting('queue_timeout_ms', '30000')),
      getSetting('failback', '1') === '1' ? 1 : 0,
      Date.now(),
    );
  if (!getSetting('default_pool_id')) setSetting('default_pool_id', '1');
}

export const stmt = {
  // pools
  listPools: db.prepare('SELECT * FROM pools ORDER BY id'),
  getPool: db.prepare('SELECT * FROM pools WHERE id = ?'),
  getPoolBySlug: db.prepare('SELECT * FROM pools WHERE slug = ?'),
  insertPool: db.prepare(`
    INSERT INTO pools (slug, name, base_url, api_format, auth_style, auth_name, enabled, routing_mode, queue_timeout_ms, failback, model_patterns,
      auto_cache, cache_key, sticky_wait_ms, extra_headers, created_at)
    VALUES (@slug, @name, @base_url, @api_format, @auth_style, @auth_name, @enabled, @routing_mode, @queue_timeout_ms, @failback, @model_patterns,
      @auto_cache, @cache_key, @sticky_wait_ms, @extra_headers, @created_at)`),
  updatePool: db.prepare(`
    UPDATE pools SET slug = @slug, name = @name, base_url = @base_url, api_format = @api_format, auth_style = @auth_style,
      auth_name = @auth_name, enabled = @enabled,
      routing_mode = @routing_mode, queue_timeout_ms = @queue_timeout_ms, failback = @failback, model_patterns = @model_patterns,
      auto_cache = @auto_cache, cache_key = @cache_key, sticky_wait_ms = @sticky_wait_ms, extra_headers = @extra_headers
    WHERE id = @id`),
  setPoolModels: db.prepare('UPDATE pools SET models_cache = ?, models_cached_at = ? WHERE id = ?'),
  deletePool: db.prepare('DELETE FROM pools WHERE id = ?'),
  deletePoolKeys: db.prepare('DELETE FROM upstream_keys WHERE pool_id = ?'),
  deletePoolGateway: db.prepare('DELETE FROM gateway_keys WHERE pool_id = ?'),

  // upstream keys
  listUpstream: db.prepare('SELECT * FROM upstream_keys ORDER BY id'),
  listUpstreamByPool: db.prepare('SELECT * FROM upstream_keys WHERE pool_id = ? ORDER BY id'),
  getUpstream: db.prepare('SELECT * FROM upstream_keys WHERE id = ?'),
  insertUpstream: db.prepare('INSERT OR IGNORE INTO upstream_keys (key, label, pool_id, created_at) VALUES (?, ?, ?, ?)'),
  updateUpstreamPatch: db.prepare(`
    UPDATE upstream_keys SET
      label = COALESCE(?, label),
      enabled = COALESCE(?, enabled),
      concurrency_limit = COALESCE(?, concurrency_limit)
    WHERE id = ?`),
  resetUpstream: db.prepare(`UPDATE upstream_keys SET status = 'active', cooldown_until = 0, last_error = '', error_count = 0 WHERE id = ?`),
  deleteUpstream: db.prepare('DELETE FROM upstream_keys WHERE id = ?'),
  bumpUpstreamUsage: db.prepare(`
    UPDATE upstream_keys SET
      total_requests = total_requests + 1,
      total_input_tokens = total_input_tokens + ?,
      total_output_tokens = total_output_tokens + ?,
      total_cached_tokens = total_cached_tokens + ?,
      last_used_at = ?
    WHERE id = ?`),

  // gateway keys
  listGateway: db.prepare(`
    SELECT g.*, p.slug AS pool_slug, p.name AS pool_name
    FROM gateway_keys g LEFT JOIN pools p ON p.id = g.pool_id ORDER BY g.id`),
  getGatewayByKey: db.prepare('SELECT * FROM gateway_keys WHERE key = ?'),
  insertGateway: db.prepare('INSERT INTO gateway_keys (key, name, pool_id, created_at) VALUES (?, ?, ?, ?)'),
  patchGateway: db.prepare('UPDATE gateway_keys SET name = COALESCE(?, name), enabled = COALESCE(?, enabled) WHERE id = ?'),
  setGatewayPool: db.prepare('UPDATE gateway_keys SET pool_id = ? WHERE id = ?'),
  deleteGateway: db.prepare('DELETE FROM gateway_keys WHERE id = ?'),
  bumpGatewayUsage: db.prepare('UPDATE gateway_keys SET total_requests = total_requests + 1 WHERE id = ?'),

  // admin API tokens
  listAdminTokens: db.prepare('SELECT id, token_hint, name, last_used_at, created_at FROM admin_tokens ORDER BY id'),
  getAdminTokenByHash: db.prepare('SELECT * FROM admin_tokens WHERE token_hash = ?'),
  insertAdminToken: db.prepare('INSERT INTO admin_tokens (token_hash, token_hint, name, created_at) VALUES (?, ?, ?, ?)'),
  touchAdminToken: db.prepare('UPDATE admin_tokens SET last_used_at = ? WHERE id = ?'),
  deleteAdminToken: db.prepare('DELETE FROM admin_tokens WHERE id = ?'),

  // affinity sessions
  getSession: db.prepare('SELECT * FROM sessions WHERE hash = ?'),
  upsertSession: db.prepare(`
    INSERT INTO sessions (hash, key_id, last_used_at, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(hash) DO UPDATE SET key_id = excluded.key_id, last_used_at = excluded.last_used_at`),
  pruneSessions: db.prepare('DELETE FROM sessions WHERE last_used_at < ?'),

  // request log
  insertLog: db.prepare(`
    INSERT INTO request_log (ts, pool_id, gw_key_id, upstream_key_id, model, status, upstream_status, input_tokens, output_tokens, cached_tokens, cache_write_tokens, duration_ms, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  recentLogs: db.prepare(`
    SELECT l.*, p.slug AS pool_slug, g.name AS gw_name, k.label AS key_label, k.key AS key_raw
    FROM request_log l
    LEFT JOIN pools p ON p.id = l.pool_id
    LEFT JOIN gateway_keys g ON g.id = l.gw_key_id
    LEFT JOIN upstream_keys k ON k.id = l.upstream_key_id
    WHERE (@pool IS NULL OR l.pool_id = @pool) AND (@errors = 0 OR l.status >= 400) AND (@before IS NULL OR l.id < @before)
    ORDER BY l.id DESC LIMIT @limit`),
  pruneLogs: db.prepare('DELETE FROM request_log WHERE ts < ?'),
};

// ---- stats aggregates ----------------------------------------------------
// Every query takes (:pool) — NULL means "all pools".
const aggCols = `COUNT(*) AS requests,
  COALESCE(SUM(input_tokens),0) AS input_tokens,
  COALESCE(SUM(output_tokens),0) AS output_tokens,
  COALESCE(SUM(cached_tokens),0) AS cached_tokens,
  COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors`;
const poolFilter = '(@pool IS NULL OR pool_id = @pool)';

export const statsQuery = {
  range: db.prepare(`SELECT ${aggCols} FROM request_log WHERE ts >= @since AND ${poolFilter}`),
  totals: db.prepare(`SELECT ${aggCols} FROM request_log WHERE ${poolFilter}`),
  hourly: db.prepare(`
    SELECT (ts / 3600000) * 3600000 AS bucket,
           COUNT(*) AS requests,
           COALESCE(SUM(input_tokens + output_tokens),0) AS tokens
    FROM request_log WHERE ts >= @since AND ${poolFilter}
    GROUP BY bucket ORDER BY bucket`),
  topModels: db.prepare(`
    SELECT model, COUNT(*) AS requests, COALESCE(SUM(input_tokens + output_tokens),0) AS tokens
    FROM request_log WHERE ts >= @since AND model != '' AND ${poolFilter}
    GROUP BY model ORDER BY requests DESC LIMIT 8`),
  perPool: db.prepare(`SELECT pool_id, ${aggCols} FROM request_log WHERE ts >= @since GROUP BY pool_id`),
};

export function startOfDayUtc() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
