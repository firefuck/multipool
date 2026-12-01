import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, stmt, getSetting, setSetting, statsQuery, startOfDayUtc, normalizeBaseUrl } from '../lib/db.js';
import {
  hashPassword, verifyPassword, issueSession, sessionCookie, clearCookie,
  readAdminUser, loginAllowed, recordLoginFailure, clearLoginFailures, createAdminToken,
} from '../lib/auth.js';
import { pools } from '../lib/pool.js';
import { VERSION, refreshModels, cachedModels } from '../lib/proxy.js';
import { API_FORMATS, AUTH_STYLES, FORMAT_AUTH_DEFAULTS, usesModels } from '../lib/adapters.js';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

const ROUTING_MODES = new Set(['affinity', 'no_rotate', 'round_robin']);
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const PARAM_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const RESERVED_SLUGS = new Set(['v1', 'admin', 'api', 'healthz']);
const maskKey = (k) => (k.length <= 8 ? k : `${k.slice(0, 4)}...${k.slice(-4)}`);

// Bodies arrive as raw Buffers (see server.js content parsers) — parse once.
function jsonBody(request) {
  if (request.parsedJsonBody) return request.parsedJsonBody;
  let b = request.body;
  if (b == null) b = {};
  else if (Buffer.isBuffer(b)) {
    try { b = JSON.parse(b.toString('utf8')); } catch { b = {}; }
  }
  if (!b || typeof b !== 'object') b = {};
  request.parsedJsonBody = b;
  return b;
}

function seedAdminCredentials() {
  if (!getSetting('admin_user')) setSetting('admin_user', process.env.ADMIN_USER || 'admin');
  if (!getSetting('admin_pass_hash')) setSetting('admin_pass_hash', hashPassword(process.env.ADMIN_PASSWORD || 'admin'));
}
seedAdminCredentials();

// ---- presenters ---------------------------------------------------------------

function keyView(row, mem, now = Date.now()) {
  const status = !row.enabled ? 'paused'
    : row.status === 'dead' ? 'dead'
    : row.cooldown_until > now ? 'cooldown' : 'active';
  return {
    id: row.id,
    pool_id: row.pool_id,
    label: row.label,
    key_masked: maskKey(row.key),
    enabled: !!row.enabled,
    status,
    concurrency_limit: row.concurrency_limit,
    inflight: mem ? mem.inflight : 0,
    cooldown_remaining_ms: Math.max(0, row.cooldown_until - now),
    last_error: row.last_error,
    error_count: row.error_count,
    total_requests: row.total_requests,
    total_input_tokens: row.total_input_tokens,
    total_output_tokens: row.total_output_tokens,
    total_cached_tokens: row.total_cached_tokens,
    cache_hit_rate: row.total_input_tokens > 0 ? row.total_cached_tokens / row.total_input_tokens : 0,
    last_used_at: row.last_used_at,
  };
}

const emptyAgg = { requests: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, errors: 0 };

function poolView(p, last24h) {
  const c = p.cfg;
  const l = last24h || emptyAgg;
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    base_url: c.base_url,
    api_format: c.api_format,
    auth_style: c.auth_style,
    auth_name: c.auth_name,
    supports_models: usesModels(c),
    enabled: c.enabled,
    routing_mode: c.routing_mode,
    queue_timeout_ms: c.queue_timeout_ms,
    failback: c.failback,
    model_patterns: c.model_patterns,
    models: cachedModels(p),
    models_cached_at: c.models_cached_at,
    is_default: Number(getSetting('default_pool_id', '0')) === c.id,
    created_at: c.created_at,
    live: p.liveSnapshot(),
    last24h: { ...emptyAgg, ...l },
    cache_hit_rate_24h: l.input_tokens > 0 ? l.cached_tokens / l.input_tokens : 0,
  };
}

function per24hByPool() {
  const map = new Map();
  for (const r of statsQuery.perPool.all({ since: Date.now() - 24 * 60 * 60 * 1000 })) map.set(r.pool_id, r);
  return map;
}

/** Validate + normalize pool fields. `base` = existing row for PATCH. Returns {data} | {error}. */
function poolInput(b, base = null) {
  const out = base
    ? { slug: base.slug, name: base.name, base_url: base.base_url, api_format: base.api_format, auth_style: base.auth_style,
        auth_name: base.auth_name, enabled: base.enabled ? 1 : 0,
        routing_mode: base.routing_mode, queue_timeout_ms: base.queue_timeout_ms, failback: base.failback ? 1 : 0,
        model_patterns: base.model_patterns }
    : { slug: '', name: '', base_url: '', api_format: 'openai', auth_style: 'bearer', auth_name: '', enabled: 1, routing_mode: 'affinity', queue_timeout_ms: 30000,
        failback: 1, model_patterns: '' };

  if (b.slug != null) out.slug = String(b.slug).trim().toLowerCase();
  if (!SLUG_RE.test(out.slug)) return { error: 'slug wajib: huruf kecil/angka/-/_ (maks 40), mis. "openrouter"' };
  if (RESERVED_SLUGS.has(out.slug)) return { error: `slug "${out.slug}" tidak boleh dipakai` };
  const clash = stmt.getPoolBySlug.get(out.slug);
  if (clash && (!base || clash.id !== base.id)) return { error: `slug "${out.slug}" sudah dipakai pool lain` };

  if (b.name != null) out.name = String(b.name).trim().slice(0, 100);
  if (!out.name) out.name = out.slug;

  if (b.base_url != null) {
    try { out.base_url = normalizeBaseUrl(b.base_url); } catch (e) { return { error: `base_url tidak valid: ${e.message}` }; }
  }
  if (!out.base_url) return { error: 'base_url wajib, mis. https://openrouter.ai/api/v1' };

  if (b.api_format != null) {
    if (!API_FORMATS.includes(b.api_format)) return { error: `api_format: ${API_FORMATS.join(' | ')}` };
    // switching format without explicit auth → that format's usual auth
    if (b.api_format !== out.api_format && b.auth_style == null) Object.assign(out, FORMAT_AUTH_DEFAULTS[b.api_format]);
    out.api_format = b.api_format;
  }
  if (b.auth_style != null) {
    let style = b.auth_style;
    if (style === 'x-api-key') { style = 'header'; out.auth_name = 'x-api-key'; } // v2.0 value
    if (!AUTH_STYLES.includes(style)) return { error: `auth_style: ${AUTH_STYLES.join(' | ')}` };
    out.auth_style = style;
    if (style === 'bearer') out.auth_name = '';
  }
  if (b.auth_name != null && out.auth_style !== 'bearer') out.auth_name = String(b.auth_name).trim();
  if (out.auth_style === 'header' && !HEADER_NAME_RE.test(out.auth_name)) return { error: 'auth_name: nama header wajib, mis. x-api-key' };
  if (out.auth_style === 'query' && !PARAM_NAME_RE.test(out.auth_name)) return { error: 'auth_name: nama query param wajib, mis. key' };
  if (out.auth_style === 'header' && ['host', 'content-length', 'content-type', 'cookie'].includes(out.auth_name.toLowerCase())) {
    return { error: `auth_name "${out.auth_name}" tidak boleh dipakai` };
  }
  if (b.routing_mode != null) {
    if (!ROUTING_MODES.has(b.routing_mode)) return { error: 'routing_mode tidak valid' };
    out.routing_mode = b.routing_mode;
  }
  if (b.queue_timeout_ms != null) {
    const t = Number(b.queue_timeout_ms);
    if (!Number.isFinite(t) || t < 1000 || t > 300000) return { error: 'queue_timeout_ms 1000–300000' };
    out.queue_timeout_ms = Math.round(t);
  }
  if (b.failback != null) out.failback = b.failback ? 1 : 0;
  if (b.enabled != null) out.enabled = b.enabled ? 1 : 0;
  if (b.model_patterns != null) {
    const src = Array.isArray(b.model_patterns) ? b.model_patterns.join('\n') : String(b.model_patterns);
    out.model_patterns = src.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean).slice(0, 100).join('\n');
  }
  return { data: out };
}

function statsFor(poolId) {
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const pool = poolId ?? null;
  const today = statsQuery.range.get({ since: startOfDayUtc(), pool });
  const last24h = statsQuery.range.get({ since: dayAgo, pool });
  const totals = statsQuery.totals.get({ pool });
  const byBucket = new Map(statsQuery.hourly.all({ since: dayAgo, pool }).map((r) => [Number(r.bucket), r]));

  const hourly = [];
  const firstBucket = Math.floor(dayAgo / 3600000) * 3600000;
  for (let b = firstBucket; b <= now; b += 3600000) {
    const row = byBucket.get(b);
    hourly.push({ hour: new Date(b).toISOString(), requests: row ? row.requests : 0, tokens: row ? row.tokens : 0 });
  }

  const live = { inflight: 0, queued: 0, total_keys: 0, active_keys: 0, cooldown_keys: 0, dead_keys: 0, paused_keys: 0 };
  for (const p of pool == null ? pools.all() : [pools.get(pool)].filter(Boolean)) {
    const s = p.liveSnapshot();
    for (const k of Object.keys(live)) live[k] += s[k];
  }

  return {
    pool_id: pool,
    today,
    last24h,
    totals,
    cache_hit_rate_24h: last24h.input_tokens > 0 ? last24h.cached_tokens / last24h.input_tokens : 0,
    hourly,
    live,
    top_models: statsQuery.topModels.all({ since: dayAgo, pool }),
  };
}


// ---- usage per provider -----------------------------------------------------------
// Buckets are aligned to the viewer's local time (tz = minutes from Date#getTimezoneOffset).
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const USAGE_RANGES = {
  today: { bucket: HOUR },
  '24h': { span: DAY, bucket: HOUR },
  '7d': { span: 7 * DAY, bucket: DAY },
  '30d': { span: 30 * DAY, bucket: DAY },
};
const usageCols = `COUNT(*) AS requests,
  COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0) AS errors,
  COALESCE(SUM(input_tokens),0) AS input_tokens,
  COALESCE(SUM(output_tokens),0) AS output_tokens,
  COALESCE(SUM(cached_tokens),0) AS cached_tokens,
  COALESCE(SUM(duration_ms),0) AS duration_ms`;
const usageQuery = {
  byPool: db.prepare(`SELECT pool_id, ${usageCols} FROM request_log WHERE ts >= @since GROUP BY pool_id`),
  series: db.prepare(`
    SELECT pool_id, CAST((ts - @origin) / @bucket AS INTEGER) AS b, COUNT(*) AS requests,
           COALESCE(SUM(input_tokens + output_tokens),0) AS tokens
    FROM request_log WHERE ts >= @since GROUP BY pool_id, b`),
  byModel: db.prepare(`SELECT pool_id, model, ${usageCols} FROM request_log WHERE ts >= @since GROUP BY pool_id, model ORDER BY requests DESC LIMIT 200`),
  byGateway: db.prepare(`SELECT gw_key_id, pool_id, ${usageCols} FROM request_log WHERE ts >= @since GROUP BY gw_key_id, pool_id`),
};

function usageRow(r) {
  const input = r.input_tokens || 0;
  return {
    requests: r.requests || 0,
    errors: r.errors || 0,
    input_tokens: input,
    output_tokens: r.output_tokens || 0,
    cached_tokens: r.cached_tokens || 0,
    total_tokens: input + (r.output_tokens || 0),
    cache_hit_rate: input > 0 ? (r.cached_tokens || 0) / input : 0,
    error_rate: r.requests ? (r.errors || 0) / r.requests : 0,
    avg_latency_ms: r.requests ? Math.round((r.duration_ms || 0) / r.requests) : 0,
  };
}

export function usageReport(range, tzMinutes) {
  const cfg = USAGE_RANGES[range] || USAGE_RANGES['24h'];
  const offset = (Number(tzMinutes) || 0) * 60_000; // local = utc - offset
  const now = Date.now();
  const startOfLocalDay = Math.floor((now - offset) / DAY) * DAY + offset;
  const alignTo = (t, b) => Math.floor((t - offset) / b) * b + offset;
  const since = range === 'today' ? startOfLocalDay : alignTo(now - cfg.span, cfg.bucket) + cfg.bucket;
  const origin = since;
  const bucket = cfg.bucket;
  const nBuckets = Math.max(1, Math.ceil((now - origin + 1) / bucket));
  const buckets = Array.from({ length: nBuckets }, (_, i) => origin + i * bucket);

  const meta = new Map(stmt.listPools.all().map((p) => [p.id, p]));
  const name = (id) => meta.get(id)?.name ?? '(pool dihapus)';
  const slug = (id) => meta.get(id)?.slug ?? `#${id}`;

  const providers = new Map();
  const ensure = (id) => {
    if (!providers.has(id)) {
      const m = meta.get(id);
      providers.set(id, {
        pool_id: id, slug: slug(id), name: name(id), api_format: m?.api_format ?? null, deleted: !m,
        ...usageRow({}), series: { requests: Array(nBuckets).fill(0), tokens: Array(nBuckets).fill(0) },
      });
    }
    return providers.get(id);
  };
  for (const p of meta.values()) ensure(p.id); // show every pool, even idle ones
  for (const r of usageQuery.byPool.all({ since })) Object.assign(ensure(r.pool_id), usageRow(r));
  for (const r of usageQuery.series.all({ since, origin, bucket })) {
    const i = Number(r.b);
    if (i < 0 || i >= nBuckets) continue;
    const p = ensure(r.pool_id);
    p.series.requests[i] = r.requests;
    p.series.tokens[i] = r.tokens;
  }

  const totals = usageRow(usageQuery.byPool.all({ since }).reduce((a, r) => {
    for (const k of ['requests', 'errors', 'input_tokens', 'output_tokens', 'cached_tokens', 'duration_ms']) a[k] = (a[k] || 0) + (r[k] || 0);
    return a;
  }, {}));

  const gwNames = new Map(stmt.listGateway.all().map((g) => [g.id, g]));
  const gateways = new Map();
  for (const r of usageQuery.byGateway.all({ since })) {
    const id = r.gw_key_id;
    if (!gateways.has(id)) {
      const g = gwNames.get(id);
      gateways.set(id, {
        gw_key_id: id,
        name: g ? g.name || '(tanpa nama)' : id == null ? '(tanpa key)' : '(key dihapus)',
        scope: g ? (g.pool_id == null ? 'all' : slug(g.pool_id)) : null,
        ...usageRow({}),
        _acc: {},
        per_pool: [],
      });
    }
    const g = gateways.get(id);
    for (const k of ['requests', 'errors', 'input_tokens', 'output_tokens', 'cached_tokens', 'duration_ms']) g._acc[k] = (g._acc[k] || 0) + (r[k] || 0);
    g.per_pool.push({ pool_id: r.pool_id, slug: slug(r.pool_id), requests: r.requests, total_tokens: (r.input_tokens || 0) + (r.output_tokens || 0) });
  }
  const gatewayList = [...gateways.values()].map(({ _acc, ...g }) => ({
    ...g, ...usageRow(_acc), per_pool: g.per_pool.sort((a, b) => b.requests - a.requests),
  })).sort((a, b) => b.requests - a.requests);

  return {
    range: USAGE_RANGES[range] ? range : '24h',
    since,
    until: now,
    bucket_ms: bucket,
    buckets,
    totals,
    providers: [...providers.values()].sort((a, b) => a.pool_id - b.pool_id),
    models: usageQuery.byModel.all({ since }).map((r) => ({ pool_id: r.pool_id, slug: slug(r.pool_id), model: r.model, ...usageRow(r) })),
    gateway_keys: gatewayList,
  };
}

// ---- routes -------------------------------------------------------------------

export function registerAdminRoutes(app) {
  // ---- static dashboard ---------------------------------------------------
  const assets = { 'app.js': 'text/javascript', 'style.css': 'text/css' };
  app.get('/admin', async (_req, reply) => {
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    return readFile(join(publicDir, 'index.html'));
  });
  for (const [file, type] of Object.entries(assets)) {
    app.get(`/admin/${file}`, async (_req, reply) => {
      reply.type(`${type}; charset=utf-8`).header('cache-control', 'no-store');
      return readFile(join(publicDir, file));
    });
  }

  // every /admin/api/* route except login/logout requires an admin (cookie or zra_ token)
  const OPEN = new Set(['/admin/api/login', '/admin/api/logout']);
  app.addHook('preHandler', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (!path.startsWith('/admin/api/') || OPEN.has(path)) return;
    const user = readAdminUser(request);
    if (!user) return reply.code(401).send({ error: 'belum login' });
    request.adminUser = user;
  });

  const notFound = (reply, what = 'data') => reply.code(404).send({ error: `${what} tidak ditemukan` });
  const bad = (reply, error) => reply.code(400).send({ error });

  // ---- auth ---------------------------------------------------------------
  app.post('/admin/api/login', async (request, reply) => {
    const ip = request.ip;
    if (!loginAllowed(ip)) return reply.code(429).send({ error: 'terlalu banyak percobaan, tunggu 60 detik' });
    const { user, password } = jsonBody(request);
    const okUser = String(user || '') === getSetting('admin_user');
    const okPass = verifyPassword(String(password || ''), getSetting('admin_pass_hash'));
    if (!okUser || !okPass) {
      recordLoginFailure(ip);
      return reply.code(401).send({ error: 'user atau password salah' });
    }
    clearLoginFailures(ip);
    reply.header('set-cookie', sessionCookie(issueSession(getSetting('admin_user'))));
    return { ok: true };
  });

  app.post('/admin/api/logout', async (_req, reply) => {
    reply.header('set-cookie', clearCookie());
    return { ok: true };
  });

  app.get('/admin/api/session', async (request) => ({ user: request.adminUser }));

  app.post('/admin/api/password', async (request, reply) => {
    const { old_password, new_password } = jsonBody(request);
    if (!verifyPassword(String(old_password || ''), getSetting('admin_pass_hash'))) return bad(reply, 'password lama salah');
    if (String(new_password || '').length < 4) return bad(reply, 'password baru minimal 4 karakter');
    setSetting('admin_pass_hash', hashPassword(new_password));
    return { ok: true };
  });

  // ---- admin API tokens -----------------------------------------------------
  app.get('/admin/api/tokens', async () => ({ tokens: stmt.listAdminTokens.all() }));

  app.post('/admin/api/tokens', async (request) => createAdminToken(jsonBody(request).name));

  app.delete('/admin/api/tokens/:id', async (request, reply) => {
    const r = stmt.deleteAdminToken.run(Number(request.params.id));
    if (!r.changes) return notFound(reply, 'token');
    return { ok: true };
  });

  // ---- pools ------------------------------------------------------------------
  app.get('/admin/api/pools', async () => {
    const agg = per24hByPool();
    return { pools: pools.all().map((p) => poolView(p, agg.get(p.id))) };
  });

  app.post('/admin/api/pools', async (request, reply) => {
    const { data, error } = poolInput(jsonBody(request));
    if (error) return bad(reply, error);
    const r = stmt.insertPool.run({ ...data, created_at: Date.now() });
    const id = Number(r.lastInsertRowid);
    if (!pools.get(Number(getSetting('default_pool_id', '0')))) setSetting('default_pool_id', String(id));
    pools.reload();
    return { id, slug: data.slug };
  });

  app.get('/admin/api/pools/:pid', async (request, reply) => {
    const p = pools.get(request.params.pid);
    if (!p) return notFound(reply, 'pool');
    return poolView(p, per24hByPool().get(p.id));
  });

  app.patch('/admin/api/pools/:pid', async (request, reply) => {
    const row = stmt.getPool.get(Number(request.params.pid));
    if (!row) return notFound(reply, 'pool');
    const { data, error } = poolInput(jsonBody(request), row);
    if (error) return bad(reply, error);
    stmt.updatePool.run({ ...data, id: row.id });
    if (data.base_url !== row.base_url || data.auth_style !== row.auth_style) stmt.setPoolModels.run('[]', 0, row.id);
    pools.reload();
    return { ok: true };
  });

  app.delete('/admin/api/pools/:pid', async (request, reply) => {
    const id = Number(request.params.pid);
    if (!stmt.getPool.get(id)) return notFound(reply, 'pool');
    db.transaction(() => {
      stmt.deletePoolKeys.run(id);
      stmt.deletePoolGateway.run(id); // scoped keys would be useless; master keys untouched
      stmt.deletePool.run(id);
    })();
    if (Number(getSetting('default_pool_id', '0')) === id) {
      const next = stmt.listPools.all()[0];
      setSetting('default_pool_id', next ? String(next.id) : '0');
    }
    pools.reload();
    return { ok: true };
  });

  app.post('/admin/api/pools/:pid/models/refresh', async (request, reply) => {
    const p = pools.get(request.params.pid);
    if (!p) return notFound(reply, 'pool');
    try {
      return { models: await refreshModels(p) };
    } catch (e) {
      return reply.code(502).send({ error: `gagal ambil daftar model: ${e.message}` });
    }
  });

  app.get('/admin/api/pools/:pid/stats', async (request, reply) => {
    const p = pools.get(request.params.pid);
    if (!p) return notFound(reply, 'pool');
    return statsFor(p.id);
  });

  // ---- upstream keys --------------------------------------------------------
  function listKeys(poolId) {
    const now = Date.now();
    const rows = poolId == null ? stmt.listUpstream.all() : stmt.listUpstreamByPool.all(poolId);
    return rows.map((row) => keyView(row, pools.get(row.pool_id)?.keys.get(row.id), now));
  }

  function addKeys(poolId, b, reply) {
    const p = pools.get(poolId);
    if (!p) return notFound(reply, 'pool');
    const lines = String(Array.isArray(b.keys) ? b.keys.join('\n') : b.keys || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!lines.length) return bad(reply, 'tidak ada key yang dikirim');
    if (lines.length > 500) return bad(reply, 'maksimal 500 key sekali tambah');
    const now = Date.now();
    let added = 0;
    db.transaction(() => {
      for (const k of lines) if (stmt.insertUpstream.run(k, String(b.label || '').slice(0, 100), p.id, now).changes) added++;
    })();
    p.reloadKeys();
    return { added, duplicates: lines.length - added };
  }

  app.get('/admin/api/pools/:pid/keys', async (request, reply) => {
    if (!pools.get(request.params.pid)) return notFound(reply, 'pool');
    return { keys: listKeys(Number(request.params.pid)) };
  });

  app.post('/admin/api/pools/:pid/keys', async (request, reply) => addKeys(Number(request.params.pid), jsonBody(request), reply));

  // all keys (optionally ?pool_id=) / bulk add with pool_id in body (default pool when omitted)
  app.get('/admin/api/keys', async (request) => {
    const q = request.query?.pool_id;
    return { keys: listKeys(q != null && q !== '' ? Number(q) : null) };
  });

  app.post('/admin/api/keys', async (request, reply) => {
    const b = jsonBody(request);
    return addKeys(Number(b.pool_id ?? getSetting('default_pool_id', '0')), b, reply);
  });

  app.patch('/admin/api/keys/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const b = jsonBody(request);
    let limit;
    if (b.concurrency_limit != null) {
      limit = Number(b.concurrency_limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return bad(reply, 'concurrency_limit harus 1–100');
    }
    const r = stmt.updateUpstreamPatch.run(
      b.label != null ? String(b.label).slice(0, 100) : null,
      b.enabled != null ? (b.enabled ? 1 : 0) : null,
      limit ?? null,
      id,
    );
    if (!r.changes) return notFound(reply, 'key');
    pools.ownerOfKey(id)?.reloadKeys();
    return { ok: true };
  });

  app.post('/admin/api/keys/:id/reset', async (request, reply) => {
    const id = Number(request.params.id);
    const r = stmt.resetUpstream.run(id);
    if (!r.changes) return notFound(reply, 'key');
    pools.ownerOfKey(id)?.reloadKeys();
    return { ok: true };
  });

  app.delete('/admin/api/keys/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const owner = pools.ownerOfKey(id);
    const r = stmt.deleteUpstream.run(id);
    if (!r.changes) return notFound(reply, 'key');
    owner?.reloadKeys();
    return { ok: true };
  });

  // ---- gateway keys ---------------------------------------------------------
  // pool_id: null = master key (all pools, auto-routing), number = scoped to one pool
  function parsePoolScope(v, reply) {
    if (v === null || v === '' || v === 'all') return { scope: null };
    const p = pools.get(Number(v));
    if (!p) {
      bad(reply, 'pool_id tidak ditemukan');
      return null;
    }
    return { scope: p.id };
  }

  app.get('/admin/api/gateway-keys', async () => ({
    keys: stmt.listGateway.all().map((k) => ({ ...k, enabled: !!k.enabled, scope: k.pool_id == null ? 'all' : 'pool' })),
  }));

  app.post('/admin/api/gateway-keys', async (request, reply) => {
    const b = jsonBody(request);
    const s = parsePoolScope(b.pool_id ?? null, reply);
    if (!s) return reply;
    const name = String(b.name || '').slice(0, 100);
    const key = `zrp_${randomBytes(24).toString('hex')}`;
    const r = stmt.insertGateway.run(key, name, s.scope, Date.now());
    return { id: Number(r.lastInsertRowid), key, pool_id: s.scope };
  });

  app.patch('/admin/api/gateway-keys/:id', async (request, reply) => {
    const id = Number(request.params.id);
    const b = jsonBody(request);
    const r = stmt.patchGateway.run(
      b.name != null ? String(b.name).slice(0, 100) : null,
      b.enabled != null ? (b.enabled ? 1 : 0) : null,
      id,
    );
    if (!r.changes) return notFound(reply, 'key');
    if (b.pool_id !== undefined) {
      const s = parsePoolScope(b.pool_id, reply);
      if (!s) return reply;
      stmt.setGatewayPool.run(s.scope, id);
    }
    return { ok: true };
  });

  app.delete('/admin/api/gateway-keys/:id', async (request, reply) => {
    const r = stmt.deleteGateway.run(Number(request.params.id));
    if (!r.changes) return notFound(reply, 'key');
    return { ok: true };
  });

  // ---- global settings -------------------------------------------------------
  app.get('/admin/api/settings', async () => ({
    default_pool_id: Number(getSetting('default_pool_id', '0')) || null,
    version: VERSION,
  }));

  app.patch('/admin/api/settings', async (request, reply) => {
    const b = jsonBody(request);
    if (b.default_pool_id !== undefined) {
      if (b.default_pool_id === null) setSetting('default_pool_id', '0');
      else if (!pools.get(b.default_pool_id)) return bad(reply, 'default_pool_id tidak ditemukan');
      else setSetting('default_pool_id', String(Number(b.default_pool_id)));
    }
    return { ok: true };
  });

  // ---- usage per provider ---------------------------------------------------------
  // GET /admin/api/usage?range=today|24h|7d|30d&tz=<minutes, Date#getTimezoneOffset>
  app.get('/admin/api/usage', async (request, reply) => {
    const { range = '24h', tz = '0' } = request.query || {};
    if (!USAGE_RANGES[range]) return bad(reply, 'range: today | 24h | 7d | 30d');
    const t = Number(tz);
    if (!Number.isFinite(t) || Math.abs(t) > 14 * 60) return bad(reply, 'tz: menit offset (-840..840)');
    return usageReport(range, t);
  });

  // ---- stats -------------------------------------------------------------------
  // GET /admin/api/stats            → all pools combined (+ per-pool summary)
  // GET /admin/api/stats?pool_id=N  → one pool
  app.get('/admin/api/stats', async (request, reply) => {
    const q = request.query?.pool_id;
    if (q != null && q !== '') {
      if (!pools.get(q)) return notFound(reply, 'pool');
      return statsFor(Number(q));
    }
    const agg = per24hByPool();
    return { ...statsFor(null), pools: pools.all().map((p) => poolView(p, agg.get(p.id))) };
  });
}
