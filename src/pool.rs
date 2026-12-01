//! Key pools: one `KeyPool` per provider. Picks an upstream key per request
//! (affinity / no_rotate / round_robin), queues when every key is at its
//! concurrency cap, and tracks cooldowns / dead keys.

use crate::adapters::Usage;
use crate::db::{now_ms, Db, KeyRow, PoolRow};
use rusqlite::{params, OptionalExtension};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::sync::Notify;

pub const COOLDOWN_RATE_LIMIT: i64 = 60_000;
pub const COOLDOWN_ACCOUNT: i64 = 300_000;
pub const COOLDOWN_SERVER: i64 = 15_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailKind {
    RateLimit,
    Account,
    Auth,
    Server,
}

#[derive(Debug)]
pub struct QueueTimeout;

#[derive(Clone, Debug)]
pub struct KeyState {
    pub row: KeyRow,
    pub inflight: i64,
}

impl KeyState {
    pub fn effective_status(&self, now: i64) -> &'static str {
        if !self.row.enabled {
            "paused"
        } else if self.row.status == "dead" {
            "dead"
        } else if self.row.cooldown_until > now {
            "cooldown"
        } else {
            "active"
        }
    }
    fn usable(&self) -> bool {
        self.row.enabled && self.row.status != "dead"
    }
    fn eligible(&self, now: i64) -> bool {
        self.usable() && self.row.cooldown_until <= now && self.inflight < self.row.concurrency_limit
    }
}

#[derive(Default)]
struct Inner {
    keys: BTreeMap<i64, KeyState>,
    rr_cursor: usize,
    sticky_primary: Option<i64>,
}

pub struct KeyPool {
    pub id: i64,
    cfg: RwLock<PoolRow>,
    inner: Mutex<Inner>,
    notify: Notify,
    waiting: AtomicI64,
    db: Arc<Db>,
}

#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct LiveSnapshot {
    pub inflight: i64,
    pub queued: i64,
    pub total_keys: i64,
    pub active_keys: i64,
    pub cooldown_keys: i64,
    pub dead_keys: i64,
    pub paused_keys: i64,
}

impl LiveSnapshot {
    pub fn add(&mut self, o: &LiveSnapshot) {
        self.inflight += o.inflight;
        self.queued += o.queued;
        self.total_keys += o.total_keys;
        self.active_keys += o.active_keys;
        self.cooldown_keys += o.cooldown_keys;
        self.dead_keys += o.dead_keys;
        self.paused_keys += o.paused_keys;
    }
}

impl KeyPool {
    fn new(cfg: PoolRow, db: Arc<Db>) -> Arc<KeyPool> {
        let p = Arc::new(KeyPool {
            id: cfg.id,
            cfg: RwLock::new(cfg),
            inner: Mutex::new(Inner::default()),
            notify: Notify::new(),
            waiting: AtomicI64::new(0),
            db,
        });
        p.reload_keys();
        p
    }

    pub fn cfg(&self) -> PoolRow {
        self.cfg.read().unwrap().clone()
    }

    pub fn set_models_cache(&self, json: String, at: i64) {
        let mut c = self.cfg.write().unwrap();
        c.models_cache = json;
        c.models_cached_at = at;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Sync user edits (add/remove/patch) from the database without losing live counters.
    pub fn reload_keys(&self) {
        let rows = self.db.keys_of_pool(self.id);
        {
            let mut g = self.lock();
            let mut fresh = BTreeMap::new();
            for row in rows {
                let inflight = g.keys.get(&row.id).map(|k| k.inflight).unwrap_or(0);
                fresh.insert(row.id, KeyState { row, inflight });
            }
            g.keys = fresh;
        }
        self.notify.notify_waiters();
    }

    pub fn shutdown(&self) {
        self.lock().keys.clear();
        self.notify.notify_waiters();
    }

    pub fn any_usable(&self) -> bool {
        self.lock().keys.values().any(KeyState::usable)
    }

    pub fn usable_count(&self) -> usize {
        self.lock().keys.values().filter(|k| k.usable()).count()
    }

    pub fn key(&self, id: i64) -> Option<KeyState> {
        self.lock().keys.get(&id).cloned()
    }

    pub fn has_key(&self, id: i64) -> bool {
        self.lock().keys.contains_key(&id)
    }

    /// Any enabled, non-dead key (ignores concurrency) — for side calls like /models.
    pub fn key_for_side_call(&self) -> Option<KeyRow> {
        let now = now_ms();
        let g = self.lock();
        let usable: Vec<&KeyState> = g.keys.values().filter(|k| k.usable()).collect();
        usable.iter().find(|k| k.row.cooldown_until <= now).or(usable.first()).map(|k| k.row.clone())
    }

    fn session_pin(&self, hash: &str) -> Option<i64> {
        self.db
            .with(|c| {
                c.prepare_cached("SELECT key_id FROM sessions WHERE hash = ?")?
                    .query_row([hash], |r| r.get::<_, i64>(0))
                    .optional()
            })
            .ok()
            .flatten()
    }

    fn least_busy(g: &Inner, ids: impl Iterator<Item = i64>) -> Vec<i64> {
        let mut v: Vec<i64> = ids.collect();
        v.sort_by(|a, b| {
            let (ka, kb) = (&g.keys[a], &g.keys[b]);
            ka.inflight.cmp(&kb.inflight).then(ka.row.last_used_at.cmp(&kb.row.last_used_at))
        });
        v
    }

    /// Ordered candidate list per routing mode (eligibility is checked by the caller).
    fn candidates(&self, g: &Inner, cfg: &PoolRow, pin: Option<i64>) -> Vec<i64> {
        let all: Vec<i64> = g.keys.keys().copied().collect();
        match cfg.routing_mode.as_str() {
            "no_rotate" => {
                if let Some(sticky) = g.sticky_primary.filter(|s| !cfg.failback && g.keys.contains_key(s)) {
                    let mut v = vec![sticky];
                    v.extend(all.into_iter().filter(|id| *id != sticky));
                    v
                } else {
                    all // ascending id = primary first
                }
            }
            "round_robin" => {
                if all.is_empty() {
                    return all;
                }
                let start = g.rr_cursor % all.len();
                let mut v = all[start..].to_vec();
                v.extend_from_slice(&all[..start]);
                v
            }
            _ => {
                if let Some(p) = pin.filter(|p| g.keys.contains_key(p)) {
                    let mut v = vec![p];
                    v.extend(Self::least_busy(g, all.into_iter().filter(|id| *id != p)));
                    v
                } else {
                    Self::least_busy(g, all.into_iter())
                }
            }
        }
    }

    /// Acquire a key lease. Queues (FIFO-ish, woken on every release) up to the pool's
    /// queue timeout when every key is at its concurrency cap.
    pub async fn acquire(self: &Arc<Self>, session_hash: Option<String>) -> Result<Lease, QueueTimeout> {
        let cfg = self.cfg();
        let deadline = now_ms() + cfg.queue_timeout_ms;
        // affinity: a pinned key that is merely full is worth a short wait — switching
        // keys throws away that account's warm prompt cache.
        let sticky_until = now_ms() + cfg.sticky_wait_ms.max(0);
        let pin = if cfg.routing_mode == "affinity" { session_hash.as_deref().and_then(|h| self.session_pin(h)) } else { None };
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable(); // register before we look, so no wake-up is missed
            let wait_ms;
            {
                let mut g = self.lock();
                let now = now_ms();
                let pinned_busy = pin
                    .and_then(|p| g.keys.get(&p))
                    .map(|k| !k.eligible(now) && k.usable() && k.row.cooldown_until <= now)
                    .unwrap_or(false);
                if pinned_busy && now < sticky_until {
                    wait_ms = (sticky_until - now).min(deadline - now).max(1);
                } else {
                    for id in self.candidates(&g, &cfg, pin) {
                        if g.keys[&id].eligible(now) {
                            g.keys.get_mut(&id).unwrap().inflight += 1;
                            if cfg.routing_mode == "round_robin" {
                                let ids: Vec<i64> = g.keys.keys().copied().collect();
                                let pos = ids.iter().position(|x| *x == id).unwrap_or(0);
                                g.rr_cursor = (pos + 1) % ids.len().max(1);
                            }
                            if cfg.routing_mode == "no_rotate" && !cfg.failback {
                                g.sticky_primary = Some(id);
                            }
                            let key = g.keys[&id].clone();
                            return Ok(Lease {
                                pool: self.clone(),
                                key,
                                affinity: cfg.routing_mode == "affinity",
                                session_hash: session_hash.clone(),
                                released: false,
                            });
                        }
                    }
                    if !g.keys.values().any(KeyState::usable) {
                        return Err(QueueTimeout); // no usable key at all — fail fast
                    }
                    let remaining = deadline - now;
                    if remaining <= 0 {
                        return Err(QueueTimeout);
                    }
                    wait_ms = remaining.min(5_000);
                }
            }
            self.waiting.fetch_add(1, Ordering::SeqCst);
            let _ = tokio::time::timeout(Duration::from_millis(wait_ms as u64), notified).await;
            self.waiting.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn release(&self, key_id: i64) {
        {
            let mut g = self.lock();
            if let Some(k) = g.keys.get_mut(&key_id) {
                k.inflight = (k.inflight - 1).max(0);
            }
        }
        self.notify.notify_waiters();
    }

    pub fn mark_failure(&self, key_id: i64, kind: FailKind, message: &str, retry_after_sec: Option<i64>) {
        let msg: String = message.chars().take(300).collect();
        let persisted = {
            let mut g = self.lock();
            let Some(k) = g.keys.get_mut(&key_id) else { return };
            if kind == FailKind::Auth {
                k.row.status = "dead".into();
                k.row.cooldown_until = 0;
            } else {
                let base = match kind {
                    FailKind::RateLimit => retry_after_sec.map(|s| s * 1000).unwrap_or(COOLDOWN_RATE_LIMIT),
                    FailKind::Account => COOLDOWN_ACCOUNT,
                    _ => COOLDOWN_SERVER,
                };
                k.row.status = "active".into();
                k.row.cooldown_until = now_ms() + base;
            }
            k.row.last_error = msg.clone();
            k.row.error_count += 1;
            (k.row.status.clone(), k.row.cooldown_until)
        };
        let _ = self.db.with(|c| {
            c.execute(
                "UPDATE upstream_keys SET status = ?, cooldown_until = ?, last_error = ?, error_count = error_count + 1 WHERE id = ?",
                params![persisted.0, persisted.1, msg, key_id],
            )
        });
        self.notify.notify_waiters();
    }

    /// Keep in-memory counters fresh so least-busy/affinity sorting spreads.
    pub fn mark_success(&self, key_id: i64, usage: Option<&Usage>) {
        let mut g = self.lock();
        if let Some(k) = g.keys.get_mut(&key_id) {
            k.row.last_used_at = now_ms();
            k.row.total_requests += 1;
            if let Some(u) = usage {
                k.row.total_input_tokens += u.input;
                k.row.total_output_tokens += u.output;
                k.row.total_cached_tokens += u.cached;
            }
        }
    }

    pub fn set_oauth_tokens(&self, key_id: i64, access: &str, expires_at: i64, refresh: &str, subject: &str) {
        let mut g = self.lock();
        if let Some(k) = g.keys.get_mut(&key_id) {
            k.row.oauth_access_token = access.into();
            k.row.oauth_expires_at = expires_at;
            k.row.oauth_refresh_token = refresh.into();
            if !subject.is_empty() {
                k.row.oauth_subject = subject.into();
            }
        }
    }

    pub fn live_snapshot(&self) -> LiveSnapshot {
        let now = now_ms();
        let g = self.lock();
        let mut s = LiveSnapshot { queued: self.waiting.load(Ordering::SeqCst), total_keys: g.keys.len() as i64, ..Default::default() };
        for k in g.keys.values() {
            s.inflight += k.inflight;
            match k.effective_status(now) {
                "active" => s.active_keys += 1,
                "cooldown" => s.cooldown_keys += 1,
                "dead" => s.dead_keys += 1,
                _ => s.paused_keys += 1,
            }
        }
        s
    }

    pub fn inflight_of(&self, key_id: i64) -> i64 {
        self.lock().keys.get(&key_id).map(|k| k.inflight).unwrap_or(0)
    }
}

/// A checked-out key. Dropping it releases the slot (also when a client disconnects mid-stream).
pub struct Lease {
    pool: Arc<KeyPool>,
    pub key: KeyState,
    affinity: bool,
    session_hash: Option<String>,
    released: bool,
}

impl Lease {
    pub fn key_id(&self) -> i64 {
        self.key.row.id
    }
    pub fn commit_session(&self) {
        if let (true, Some(h)) = (self.affinity, &self.session_hash) {
            let now = now_ms();
            let _ = self.pool.db.with(|c| {
                c.execute(
                    "INSERT INTO sessions (hash, key_id, last_used_at, created_at) VALUES (?, ?, ?, ?)
                     ON CONFLICT(hash) DO UPDATE SET key_id = excluded.key_id, last_used_at = excluded.last_used_at",
                    params![h, self.key.row.id, now, now],
                )
            });
        }
    }
    pub fn release(&mut self) {
        if !self.released {
            self.released = true;
            self.pool.release(self.key.row.id);
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.release();
    }
}

/// All provider pools, keyed by id. Source of truth is the `pools` table.
pub struct PoolManager {
    db: Arc<Db>,
    pools: RwLock<BTreeMap<i64, Arc<KeyPool>>>,
}

impl PoolManager {
    pub fn new(db: Arc<Db>) -> PoolManager {
        let m = PoolManager { db, pools: RwLock::new(BTreeMap::new()) };
        m.reload();
        m
    }

    pub fn reload(&self) {
        let rows = self.db.list_pools();
        let mut map = self.pools.write().unwrap();
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            seen.insert(row.id);
            if let Some(p) = map.get(&row.id) {
                *p.cfg.write().unwrap() = row;
                p.notify.notify_waiters();
            } else {
                map.insert(row.id, KeyPool::new(row, self.db.clone()));
            }
        }
        let gone: Vec<i64> = map.keys().filter(|id| !seen.contains(id)).copied().collect();
        for id in gone {
            if let Some(p) = map.remove(&id) {
                p.shutdown();
            }
        }
    }

    pub fn get(&self, id: i64) -> Option<Arc<KeyPool>> {
        self.pools.read().unwrap().get(&id).cloned()
    }

    pub fn by_slug(&self, slug: &str) -> Option<Arc<KeyPool>> {
        self.pools.read().unwrap().values().find(|p| p.cfg.read().unwrap().slug == slug).cloned()
    }

    pub fn all(&self) -> Vec<Arc<KeyPool>> {
        self.pools.read().unwrap().values().cloned().collect()
    }

    /// Pool that owns an upstream key id.
    pub fn owner_of_key(&self, key_id: i64) -> Option<Arc<KeyPool>> {
        let row = self.db.get_key(key_id)?;
        self.get(row.pool_id)
    }

    pub fn prune_sessions(&self) {
        let cutoff = now_ms() - 24 * 60 * 60 * 1000;
        let _ = self.db.with(|c| c.execute("DELETE FROM sessions WHERE last_used_at < ?", [cutoff]));
    }
}
