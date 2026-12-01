//! SQLite storage: schema, migrations (v1 → v3), settings and row types.
//! The schema is byte-for-byte compatible with the Node.js version, so an existing
//! database file keeps working after switching binaries.

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::path::Path;
use std::sync::Mutex;

pub struct Db(Mutex<Connection>);

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `./data/multipool.db` by default — but keep using a database from before the rename.
pub fn default_db_path() -> String {
    if let Ok(p) = std::env::var("DB_PATH") {
        if !p.trim().is_empty() {
            return p;
        }
    }
    let legacy = "./data/zro-pool.db";
    let current = "./data/multipool.db";
    if Path::new(legacy).exists() && !Path::new(current).exists() {
        legacy.into()
    } else {
        current.into()
    }
}

const SCHEMA: &str = r#"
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
"#;

fn has_column(c: &Connection, table: &str, col: &str) -> Result<bool> {
    let mut st = c.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = st.query_map([], |r| r.get::<_, String>(1))?.collect::<Result<Vec<_>, _>>()?;
    Ok(names.iter().any(|n| n == col))
}

/// Normalize a provider base URL: trailing slashes removed, keeps the version path.
pub fn normalize_base_url(raw: &str) -> Result<String> {
    let mut u = url::Url::parse(raw.trim()).map_err(|e| anyhow!("{e}"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(anyhow!("base_url harus http(s)"));
    }
    u.set_fragment(None);
    u.set_query(None);
    Ok(u.to_string().trim_end_matches('/').to_string())
}

impl Db {
    pub fn open(path: &str) -> Result<Db> {
        if let Some(dir) = Path::new(path).parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir)?;
            }
        }
        let c = Connection::open(path)?;
        c.pragma_update(None, "journal_mode", "WAL")?;
        c.pragma_update(None, "busy_timeout", 5000)?;
        // WAL + NORMAL: same durability trade-off as better-sqlite3 (the Node build) — no fsync per commit
        c.pragma_update(None, "synchronous", "NORMAL")?;
        c.execute_batch(SCHEMA)?;
        migrate(&c)?;
        Ok(Db(Mutex::new(c)))
    }

    /// Run a closure with the connection. Never hold this across an `.await`.
    pub fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let c = self.0.lock().unwrap_or_else(|e| e.into_inner());
        f(&c)
    }

    pub fn get_setting(&self, name: &str) -> Option<String> {
        self.with(|c| {
            c.prepare_cached("SELECT value FROM settings WHERE key = ?")?
                .query_row([name], |r| r.get::<_, String>(0))
                .optional()
        })
        .ok()
        .flatten()
    }

    pub fn setting_or(&self, name: &str, fallback: &str) -> String {
        self.get_setting(name).unwrap_or_else(|| fallback.to_string())
    }

    pub fn set_setting(&self, name: &str, value: &str) {
        let _ = self.with(|c| {
            c.prepare_cached("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")?
                .execute(params![name, value])
        });
    }

    pub fn close(&self) {
        let _ = self.with(|c| c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
    }
}

fn migrate(c: &Connection) -> Result<()> {
    // ---- v1 (single pool) → v2: pool_id columns; existing rows belong to pool #1
    let from_v1 = !has_column(c, "upstream_keys", "pool_id")?;
    if from_v1 {
        c.execute_batch("ALTER TABLE upstream_keys ADD COLUMN pool_id INTEGER NOT NULL DEFAULT 1")?;
    }
    if !has_column(c, "request_log", "pool_id")? {
        c.execute_batch("ALTER TABLE request_log ADD COLUMN pool_id INTEGER")?;
    }
    if !has_column(c, "gateway_keys", "pool_id")? {
        c.execute_batch("ALTER TABLE gateway_keys ADD COLUMN pool_id INTEGER; UPDATE gateway_keys SET pool_id = 1;")?;
    }
    if from_v1 {
        c.execute_batch("UPDATE request_log SET pool_id = 1 WHERE pool_id IS NULL")?;
    }
    // ---- v2.3: cache options, cache-write accounting, OAuth2 credentials
    for (col, def) in [
        ("auto_cache", "INTEGER NOT NULL DEFAULT 1"),
        ("cache_key", "INTEGER NOT NULL DEFAULT 0"),
        ("sticky_wait_ms", "INTEGER NOT NULL DEFAULT 2000"),
    ] {
        if !has_column(c, "pools", col)? {
            c.execute_batch(&format!("ALTER TABLE pools ADD COLUMN {col} {def}"))?;
        }
    }
    if !has_column(c, "request_log", "cache_write_tokens")? {
        c.execute_batch("ALTER TABLE request_log ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0")?;
    }
    c.execute_batch(
        r#"CREATE TABLE IF NOT EXISTS oauth_clients (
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
);"#,
    )?;
    for (col, def) in [
        ("oauth_client_id", "INTEGER"),
        ("oauth_refresh_token", "TEXT NOT NULL DEFAULT ''"),
        ("oauth_access_token", "TEXT NOT NULL DEFAULT ''"),
        ("oauth_expires_at", "INTEGER NOT NULL DEFAULT 0"),
        ("oauth_subject", "TEXT NOT NULL DEFAULT ''"),
    ] {
        if !has_column(c, "upstream_keys", col)? {
            c.execute_batch(&format!("ALTER TABLE upstream_keys ADD COLUMN {col} {def}"))?;
        }
    }
    // ---- v2.0 → v2.1: API formats + flexible upstream auth
    if !has_column(c, "pools", "api_format")? {
        c.execute_batch("ALTER TABLE pools ADD COLUMN api_format TEXT NOT NULL DEFAULT 'openai'")?;
    }
    if !has_column(c, "pools", "auth_name")? {
        c.execute_batch(
            "ALTER TABLE pools ADD COLUMN auth_name TEXT NOT NULL DEFAULT ''; \
             UPDATE pools SET auth_style = 'header', auth_name = 'x-api-key' WHERE auth_style = 'x-api-key';",
        )?;
    }
    c.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_upstream_pool ON upstream_keys(pool_id);
         CREATE INDEX IF NOT EXISTS idx_log_pool_ts ON request_log(pool_id, ts);",
    )?;

    // seed pool #1 "zro" only when upgrading a v1 database (its keys belong to it) or when
    // ZRO_BASE_URL is set; a fresh install starts with no pools.
    let count = |sql: &str| -> Result<i64> { Ok(c.query_row(sql, [], |r| r.get(0))?) };
    let has_v1_data = count("SELECT COUNT(*) FROM upstream_keys")? > 0 || count("SELECT COUNT(*) FROM gateway_keys")? > 0;
    let env_base = std::env::var("ZRO_BASE_URL").ok().filter(|s| !s.trim().is_empty());
    if count("SELECT COUNT(*) FROM pools")? == 0 && (has_v1_data || env_base.is_some()) {
        let mut base = env_base.unwrap_or_else(|| "https://zro.moonmath.ai".into()).trim_end_matches('/').to_string();
        let versioned = regex::Regex::new(r"(?i)/v\d+[a-z]*$").unwrap();
        if !versioned.is_match(&base) {
            base.push_str("/v1");
        }
        let setting = |k: &str, d: &str| -> String {
            c.query_row("SELECT value FROM settings WHERE key = ?", [k], |r| r.get::<_, String>(0))
                .unwrap_or_else(|_| d.to_string())
        };
        c.execute(
            "INSERT INTO pools (id, slug, name, base_url, routing_mode, queue_timeout_ms, failback, model_patterns, created_at)
             VALUES (1, 'zro', 'Zro', ?, ?, ?, ?, '', ?)",
            params![
                normalize_base_url(&base)?,
                setting("routing_mode", "affinity"),
                setting("queue_timeout_ms", "30000").parse::<i64>().unwrap_or(30000),
                if setting("failback", "1") == "1" { 1 } else { 0 },
                now_ms()
            ],
        )?;
        let has_default: Option<String> = c
            .query_row("SELECT value FROM settings WHERE key = 'default_pool_id'", [], |r| r.get(0))
            .optional()?;
        if has_default.is_none() {
            c.execute("INSERT INTO settings (key, value) VALUES ('default_pool_id', '1')", [])?;
        }
    }
    Ok(())
}

// ---- row types ----------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct PoolRow {
    pub id: i64,
    pub slug: String,
    pub name: String,
    pub base_url: String,
    pub api_format: String,
    pub auth_style: String,
    pub auth_name: String,
    pub enabled: bool,
    pub routing_mode: String,
    pub queue_timeout_ms: i64,
    pub failback: bool,
    pub model_patterns: String,
    pub models_cache: String,
    pub models_cached_at: i64,
    pub auto_cache: bool,
    pub cache_key: bool,
    pub sticky_wait_ms: i64,
    pub created_at: i64,
}

pub const POOL_COLS: &str = "id, slug, name, base_url, api_format, auth_style, auth_name, enabled, routing_mode, queue_timeout_ms, \
    failback, model_patterns, models_cache, models_cached_at, auto_cache, cache_key, sticky_wait_ms, created_at";

impl PoolRow {
    pub fn from_row(r: &Row) -> rusqlite::Result<PoolRow> {
        Ok(PoolRow {
            id: r.get(0)?,
            slug: r.get(1)?,
            name: r.get(2)?,
            base_url: r.get(3)?,
            api_format: r.get(4)?,
            auth_style: r.get(5)?,
            auth_name: r.get(6)?,
            enabled: r.get::<_, i64>(7)? != 0,
            routing_mode: r.get(8)?,
            queue_timeout_ms: r.get(9)?,
            failback: r.get::<_, i64>(10)? != 0,
            model_patterns: r.get(11)?,
            models_cache: r.get(12)?,
            models_cached_at: r.get(13)?,
            auto_cache: r.get::<_, i64>(14)? != 0,
            cache_key: r.get::<_, i64>(15)? != 0,
            sticky_wait_ms: r.get(16)?,
            created_at: r.get(17)?,
        })
    }
}

#[derive(Clone, Debug, Default)]
pub struct KeyRow {
    pub id: i64,
    pub pool_id: i64,
    pub key: String,
    pub label: String,
    pub enabled: bool,
    pub status: String,
    pub concurrency_limit: i64,
    pub cooldown_until: i64,
    pub last_error: String,
    pub error_count: i64,
    pub total_requests: i64,
    pub total_input_tokens: i64,
    pub total_output_tokens: i64,
    pub total_cached_tokens: i64,
    pub last_used_at: i64,
    pub created_at: i64,
    pub oauth_client_id: Option<i64>,
    pub oauth_refresh_token: String,
    pub oauth_access_token: String,
    pub oauth_expires_at: i64,
    pub oauth_subject: String,
}

pub const KEY_COLS: &str = "id, pool_id, key, label, enabled, status, concurrency_limit, cooldown_until, last_error, error_count, \
    total_requests, total_input_tokens, total_output_tokens, total_cached_tokens, last_used_at, created_at, \
    oauth_client_id, oauth_refresh_token, oauth_access_token, oauth_expires_at, oauth_subject";

impl KeyRow {
    pub fn from_row(r: &Row) -> rusqlite::Result<KeyRow> {
        Ok(KeyRow {
            id: r.get(0)?,
            pool_id: r.get(1)?,
            key: r.get(2)?,
            label: r.get(3)?,
            enabled: r.get::<_, i64>(4)? != 0,
            status: r.get(5)?,
            concurrency_limit: r.get(6)?,
            cooldown_until: r.get(7)?,
            last_error: r.get(8)?,
            error_count: r.get(9)?,
            total_requests: r.get(10)?,
            total_input_tokens: r.get(11)?,
            total_output_tokens: r.get(12)?,
            total_cached_tokens: r.get(13)?,
            last_used_at: r.get(14)?,
            created_at: r.get(15)?,
            oauth_client_id: r.get(16)?,
            oauth_refresh_token: r.get(17)?,
            oauth_access_token: r.get(18)?,
            oauth_expires_at: r.get(19)?,
            oauth_subject: r.get(20)?,
        })
    }
}

#[derive(Clone, Debug)]
pub struct GatewayRow {
    pub id: i64,
    pub key: String,
    pub name: String,
    pub enabled: bool,
    pub total_requests: i64,
    pub created_at: i64,
    pub pool_id: Option<i64>,
}

impl Db {
    pub fn list_pools(&self) -> Vec<PoolRow> {
        self.with(|c| {
            let mut st = c.prepare_cached(&format!("SELECT {POOL_COLS} FROM pools ORDER BY id"))?;
            let rows = st.query_map([], PoolRow::from_row)?.collect();
            rows
        })
        .unwrap_or_default()
    }

    pub fn get_pool(&self, id: i64) -> Option<PoolRow> {
        self.with(|c| {
            c.prepare_cached(&format!("SELECT {POOL_COLS} FROM pools WHERE id = ?"))?
                .query_row([id], PoolRow::from_row)
                .optional()
        })
        .ok()
        .flatten()
    }

    pub fn pool_by_slug(&self, slug: &str) -> Option<PoolRow> {
        self.with(|c| {
            c.prepare_cached(&format!("SELECT {POOL_COLS} FROM pools WHERE slug = ?"))?
                .query_row([slug], PoolRow::from_row)
                .optional()
        })
        .ok()
        .flatten()
    }

    pub fn keys_of_pool(&self, pool_id: i64) -> Vec<KeyRow> {
        self.with(|c| {
            let mut st = c.prepare_cached(&format!("SELECT {KEY_COLS} FROM upstream_keys WHERE pool_id = ? ORDER BY id"))?;
            let rows = st.query_map([pool_id], KeyRow::from_row)?.collect();
            rows
        })
        .unwrap_or_default()
    }

    pub fn all_keys(&self) -> Vec<KeyRow> {
        self.with(|c| {
            let mut st = c.prepare_cached(&format!("SELECT {KEY_COLS} FROM upstream_keys ORDER BY id"))?;
            let rows = st.query_map([], KeyRow::from_row)?.collect();
            rows
        })
        .unwrap_or_default()
    }

    pub fn get_key(&self, id: i64) -> Option<KeyRow> {
        self.with(|c| {
            c.prepare_cached(&format!("SELECT {KEY_COLS} FROM upstream_keys WHERE id = ?"))?
                .query_row([id], KeyRow::from_row)
                .optional()
        })
        .ok()
        .flatten()
    }

    pub fn gateway_by_key(&self, key: &str) -> Option<GatewayRow> {
        self.with(|c| {
            c.prepare_cached("SELECT id, key, name, enabled, total_requests, created_at, pool_id FROM gateway_keys WHERE key = ?")?
                .query_row([key], |r| {
                    Ok(GatewayRow {
                        id: r.get(0)?,
                        key: r.get(1)?,
                        name: r.get(2)?,
                        enabled: r.get::<_, i64>(3)? != 0,
                        total_requests: r.get(4)?,
                        created_at: r.get(5)?,
                        pool_id: r.get(6)?,
                    })
                })
                .optional()
        })
        .ok()
        .flatten()
    }
}
