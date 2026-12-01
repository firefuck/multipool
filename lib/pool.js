import { stmt, db } from './db.js';
import { queuePin } from './writer.js';

// Failover classification for upstream statuses.
export const COOLDOWN_MS = { rate_limit: 60_000, account: 300_000, server: 15_000 };

export class QueueTimeoutError extends Error {
  constructor() {
    super('semua key upstream sedang sibuk (antrean timeout)');
    this.name = 'QueueTimeoutError';
  }
}

class KeyState {
  constructor(row) {
    Object.assign(this, row);
    this.inflight = 0; // live in-memory counter
  }
  get effectiveStatus() {
    const now = Date.now();
    if (!this.enabled) return 'paused';
    if (this.status === 'dead') return 'dead';
    if (this.cooldown_until > now) return 'cooldown';
    return 'active';
  }
  isEligible() {
    const now = Date.now();
    return this.enabled && this.status !== 'dead' && this.cooldown_until <= now && this.inflight < this.concurrency_limit;
  }
}

const persistFailure = db.prepare(`
  UPDATE upstream_keys SET status = ?, cooldown_until = ?, last_error = ?, error_count = error_count + 1 WHERE id = ?`);

/** Key pool for ONE provider pool (pools row). */
export class KeyPool {
  constructor(cfg) {
    this.cfg = cfg; // pools row; replaced in place by PoolManager.reload()
    this.keys = new Map(); // id -> KeyState
    this.rrCursor = 0; // next start index for round_robin
    this.stickyPrimaryId = null; // no_rotate + failback=false
    this.waiters = []; // FIFO: {resolve, timer}
    this.pins = new Map(); // affinity: session hash -> {keyId, at}; db is the durable copy
    this.reloadKeys();
  }

  /** Pinned key for a session hash (memory first, db for pins from before a restart). */
  pinOf(sessionHash) {
    const hit = this.pins.get(sessionHash);
    if (hit) return hit.keyId;
    const row = stmt.getSession.get(sessionHash);
    if (!row) return null;
    this.pins.set(sessionHash, { keyId: row.key_id, at: Date.now() });
    return row.key_id;
  }

  prunePins(cutoff) {
    for (const [h, p] of this.pins) if (p.at < cutoff) this.pins.delete(h);
  }

  /** OAuth keys whose access token expires within `withinMs`. */
  oauthDue(withinMs) {
    const now = Date.now();
    return [...this.keys.values()].filter((k) => k.enabled && k.status !== 'dead' && k.oauth_client_id != null
      && k.oauth_refresh_token && k.oauth_expires_at > 0 && k.oauth_expires_at - withinMs <= now);
  }

  get id() {
    return this.cfg.id;
  }

  _notify() {
    // Wake FIFO waiters; each re-checks eligibility itself.
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  _wait(timeoutMs) {
    return new Promise((resolve, reject) => {
      const w = { resolve, timer: setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new QueueTimeoutError());
      }, timeoutMs) };
      this.waiters.push(w);
    });
  }

  /** Wait for a release/failure notification or the timeout, whichever comes first (never throws). */
  async _nap(ms) {
    try {
      await this._wait(ms);
    } catch (e) {
      if (!(e instanceof QueueTimeoutError)) throw e;
    }
  }

  get orderedIds() {
    return [...this.keys.keys()].sort((a, b) => a - b);
  }

  /** True when at least one key is enabled and not dead (cooldown is fine). */
  anyUsable() {
    for (const k of this.keys.values()) {
      if (k.enabled && k.status !== 'dead') return true;
    }
    return false;
  }

  usableCount() {
    let n = 0;
    for (const k of this.keys.values()) if (k.enabled && k.status !== 'dead') n++;
    return n;
  }

  /** Any enabled, non-dead key (ignores concurrency) — for side calls like /models. */
  anyKeyForSideCall() {
    const now = Date.now();
    const usable = this.orderedIds.map((id) => this.keys.get(id)).filter((k) => k.enabled && k.status !== 'dead');
    return usable.find((k) => k.cooldown_until <= now) || usable[0] || null;
  }

  /** Ordered candidate list per routing mode (eligible check happens later). */
  _candidates(mode, sessionHash) {
    const all = this.orderedIds.map((id) => this.keys.get(id));

    if (mode === 'no_rotate') {
      // sticky primary only applies when auto-failback is disabled
      if (!this.cfg.failback && this.stickyPrimaryId != null && this.keys.has(this.stickyPrimaryId)) {
        const sticky = this.keys.get(this.stickyPrimaryId);
        return [sticky, ...all.filter((k) => k.id !== sticky.id)];
      }
      return all; // ascending id = primary first
    }

    if (mode === 'round_robin') {
      const n = all.length;
      if (!n) return [];
      const start = ((this.rrCursor % n) + n) % n;
      return all.slice(start).concat(all.slice(0, start));
    }

    // affinity: pinned key first, then least-busy / oldest-used
    if (sessionHash) {
      const pinId = this.pinOf(sessionHash);
      if (pinId != null && this.keys.has(pinId)) {
        const pinned = this.keys.get(pinId);
        const rest = this._leastBusy(all.filter((k) => k.id !== pinned.id));
        return [pinned, ...rest];
      }
    }
    return this._leastBusy(all);
  }

  _leastBusy(list) {
    return [...list].sort((a, b) => (a.inflight - b.inflight) || (a.last_used_at - b.last_used_at));
  }

  /**
   * Acquire a key lease. FIFO-queues up to the pool's queue timeout when every
   * key is at its concurrency cap. Throws QueueTimeoutError on timeout.
   */
  async acquire({ sessionHash = null } = {}) {
    const mode = this.cfg.routing_mode;
    const deadline = Date.now() + this.cfg.queue_timeout_ms;
    // affinity: a pinned key that is merely full (healthy, at its concurrency cap) is worth a
    // short wait — switching keys throws away that account's warm prompt cache.
    const stickyUntil = Date.now() + Math.max(0, Number(this.cfg.sticky_wait_ms) || 0);
    let pinnedId = null;
    if (mode === 'affinity' && sessionHash) pinnedId = this.pinOf(sessionHash);
    for (;;) {
      const candidates = this._candidates(mode, sessionHash);
      const pinned = pinnedId != null ? this.keys.get(pinnedId) : null;
      if (pinned && !pinned.isEligible() && pinned.enabled && pinned.status !== 'dead'
          && pinned.cooldown_until <= Date.now() && Date.now() < stickyUntil) {
        this.stickyWaits = (this.stickyWaits || 0) + 1;
        await this._nap(Math.max(1, Math.min(stickyUntil - Date.now(), deadline - Date.now())));
        continue;
      }
      for (const key of candidates) {
        if (key.isEligible()) {
          key.inflight += 1;
          if (mode === 'round_robin') {
            const ids = this.orderedIds;
            this.rrCursor = (ids.indexOf(key.id) + 1) % Math.max(1, ids.length);
          }
          if (mode === 'no_rotate' && !this.cfg.failback) this.stickyPrimaryId = key.id;
          return this._lease(key, mode, sessionHash);
        }
      }
      if (!this.anyUsable()) throw new QueueTimeoutError(); // no usable key at all — fail fast
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new QueueTimeoutError();
      await this._nap(Math.min(remaining, 5_000));
    }
  }

  _lease(key, mode, sessionHash) {
    let released = false;
    const self = this;
    return {
      key,
      release() {
        if (released) return;
        released = true;
        key.inflight = Math.max(0, key.inflight - 1);
        self._notify();
      },
      commitSession() {
        if (mode === 'affinity' && sessionHash) {
          const now = Date.now();
          const prev = self.pins.get(sessionHash);
          self.pins.set(sessionHash, { keyId: key.id, at: now });
          // same pin touched within a minute: skip the write, the 24h prune has slack
          if (!prev || prev.keyId !== key.id || now - prev.at > 60_000) queuePin(sessionHash, key.id, now);
        }
      },
    };
  }

  /** kind: 'rate_limit' | 'account' (409/402) | 'auth' (401/403) | 'server' (5xx/network) */
  markFailure(keyId, kind, message, retryAfterSec = null) {
    const key = this.keys.get(keyId);
    if (!key) return;
    const msg = String(message || kind).slice(0, 300);
    if (kind === 'auth') {
      key.status = 'dead';
      key.cooldown_until = 0;
    } else {
      const base = kind === 'rate_limit'
        ? (retryAfterSec ? retryAfterSec * 1000 : COOLDOWN_MS.rate_limit)
        : (COOLDOWN_MS[kind] ?? COOLDOWN_MS.server);
      key.status = 'active';
      key.cooldown_until = Date.now() + base;
    }
    key.last_error = msg;
    key.error_count += 1;
    persistFailure.run(key.status, key.cooldown_until, msg, keyId);
    this._notify();
  }

  /** Keep in-memory counters fresh so least-busy/affinity sorting spreads. */
  markSuccess(keyId, usage) {
    const key = this.keys.get(keyId);
    if (!key) return;
    key.last_used_at = Date.now();
    key.total_requests += 1;
    if (usage) {
      key.total_input_tokens += usage.input || 0;
      key.total_output_tokens += usage.output || 0;
      key.total_cached_tokens += usage.cached || 0;
    }
  }

  liveSnapshot() {
    let active = 0, cooldown = 0, dead = 0, paused = 0, inflight = 0;
    for (const k of this.keys.values()) {
      inflight += k.inflight;
      const s = k.effectiveStatus;
      if (s === 'active') active++;
      else if (s === 'cooldown') cooldown++;
      else if (s === 'dead') dead++;
      else paused++;
    }
    return {
      inflight, queued: this.waiters.length, total_keys: this.keys.size,
      active_keys: active, cooldown_keys: cooldown, dead_keys: dead, paused_keys: paused,
    };
  }

  /** Sync user edits (add/remove/patch) from db without losing live counters. */
  reloadKeys() {
    const seen = new Set();
    for (const row of stmt.listUpstreamByPool.all(this.cfg.id)) {
      seen.add(row.id);
      const existing = this.keys.get(row.id);
      if (existing) Object.assign(existing, row, { inflight: existing.inflight });
      else this.keys.set(row.id, new KeyState(row));
    }
    for (const id of [...this.keys.keys()]) if (!seen.has(id)) this.keys.delete(id);
    this._notify();
  }

  /** Reject everyone waiting (pool deleted). */
  shutdown() {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve(); // they re-check, find no keys, and fail fast
    }
    this.keys.clear();
  }
}

/** All provider pools, keyed by id. Source of truth is the `pools` table. */
class PoolManager {
  constructor() {
    this.byId = new Map();
    this.reload();
  }

  reload() {
    const seen = new Set();
    for (const row of stmt.listPools.all()) {
      const cfg = { ...row, enabled: !!row.enabled, failback: !!row.failback, auto_cache: !!row.auto_cache, cache_key: !!row.cache_key };
      seen.add(cfg.id);
      const existing = this.byId.get(cfg.id);
      if (existing) {
        existing.cfg = cfg;
        existing._notify();
      } else {
        this.byId.set(cfg.id, new KeyPool(cfg));
      }
    }
    for (const [id, p] of [...this.byId]) {
      if (!seen.has(id)) {
        p.shutdown();
        this.byId.delete(id);
      }
    }
  }

  get(id) {
    return this.byId.get(Number(id)) || null;
  }

  bySlug(slug) {
    for (const p of this.byId.values()) if (p.cfg.slug === slug) return p;
    return null;
  }

  all() {
    return [...this.byId.values()].sort((a, b) => a.id - b.id);
  }

  /** Pool that owns an upstream key id. */
  ownerOfKey(keyId) {
    const row = stmt.getUpstream.get(Number(keyId));
    return row ? this.get(row.pool_id) : null;
  }

  pruneSessions() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const p of this.byId.values()) p.prunePins(cutoff);
    stmt.pruneSessions.run(cutoff);
  }
}

export const pools = new PoolManager();
