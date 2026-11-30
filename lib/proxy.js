import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { stmt, getSetting } from './db.js';
import { pools, QueueTimeoutError } from './pool.js';

export const VERSION = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// how long a single upstream call may hang before we abort (lease-leak guard)
const UPSTREAM_HARD_TIMEOUT_MS = 10 * 60 * 1000;
// client headers worth forwarding verbatim to the upstream
const FORWARD_HEADERS = ['x-request-id', 'anthropic-version', 'anthropic-beta', 'http-referer', 'x-title'];
// model list cache lifetime (auto-routing + aggregated /v1/models)
const MODELS_TTL_MS = 10 * 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 8_000;

// statuses that trigger failover to the next key
const kindForStatus = (s) => {
  if (s === 429) return 'rate_limit';
  if (s === 409 || s === 402) return 'account';
  if (s === 401 || s === 403) return 'auth';
  if (s >= 500) return 'server';
  return null;
};

/** Upstream auth headers for a pool's auth style. */
export function authHeaders(cfg, apiKey) {
  if (cfg.auth_style === 'x-api-key') return { 'x-api-key': apiKey };
  return { authorization: `Bearer ${apiKey}` };
}

export function sessionHashFromBody(body, poolId) {
  // Stable hash of the conversation head: model + system-ish first message +
  // first non-system message content. Later turns resend the head unchanged,
  // so the hash stays stable across a session — that's what affinity pins on.
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) return null;
  const model = String(body.model || '');
  const first = body.messages[0] || {};
  const head2 = body.messages[1] || {};
  const firstUser = body.messages.find((m) => m && m.role !== 'system') || {};
  const text = (m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).slice(0, 2000);
  return createHash('sha256')
    .update(String(poolId))
    .update('\x00')
    .update(model)
    .update('\x00')
    .update(String(first.role || '') + ':' + text(first))
    .update('\x00')
    .update(String(head2.role || '') + ':' + text(head2).slice(0, 500))
    .update('\x00')
    .update(text(firstUser))
    .digest('hex');
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  // OpenAI shape
  if (usage.prompt_tokens != null || usage.completion_tokens != null) {
    return {
      input: usage.prompt_tokens || 0,
      output: usage.completion_tokens || 0,
      cached: usage.prompt_tokens_details?.cached_tokens || 0,
    };
  }
  // Anthropic shape
  if (usage.input_tokens != null || usage.output_tokens != null) {
    return { input: usage.input_tokens || 0, output: usage.output_tokens || 0, cached: usage.cache_read_input_tokens || 0 };
  }
  return null;
}

function extractUsageFromJsonText(text) {
  try {
    return normalizeUsage(JSON.parse(text).usage);
  } catch {
    return null;
  }
}

/** Best-effort SSE usage scanner: pass-through bytes, sniff `usage` in data lines. */
class SseUsageScanner extends Transform {
  constructor() {
    super();
    this.usage = null;
    this.buf = '';
  }
  _transform(chunk, enc, cb) {
    this.buf += chunk.toString('utf8');
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    // cap the pending buffer so a headerless garbage stream can't grow memory
    if (this.buf.length > 64 * 1024) this.buf = this.buf.slice(-1024);
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      if (!payload.includes('"usage"')) continue;
      try {
        const u = normalizeUsage(JSON.parse(payload).usage);
        if (u) this.usage = u;
      } catch { /* partial/non-JSON, ignore */ }
    }
    cb(null, chunk);
  }
}

function recordLog({ poolId, gwKeyId, keyId, model, status, upstreamStatus, usage, durationMs, error }) {
  try {
    stmt.insertLog.run(
      Date.now(), poolId ?? null, gwKeyId ?? null, keyId ?? null, model || '', status ?? 0, upstreamStatus ?? 0,
      usage?.input || 0, usage?.output || 0, usage?.cached || 0, durationMs || 0, String(error || '').slice(0, 300),
    );
    if (keyId != null) {
      stmt.bumpUpstreamUsage.run(usage?.input || 0, usage?.output || 0, usage?.cached || 0, Date.now(), keyId);
    }
    if (gwKeyId != null) stmt.bumpGatewayUsage.run(gwKeyId);
  } catch {
    /* never let accounting break the response */
  }
}

function errorJson(reply, status, message, type = 'api_error') {
  return reply.code(status).send({ error: { message, type } });
}

// ---- model lists & auto-routing --------------------------------------------

/** "glm-*, llama*\nqwen-?" → RegExp list (case-insensitive, * and ? wildcards). */
function compilePatterns(src) {
  return String(src || '')
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i'));
}

export function matchesPatterns(src, model) {
  return compilePatterns(src).some((re) => re.test(model));
}

export function cachedModels(pool) {
  try {
    const list = JSON.parse(pool.cfg.models_cache || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const modelFetches = new Map(); // poolId -> in-flight promise (dedupe)

/** Fetch GET {base_url}/models with any usable key; caches in db. Returns model ids. */
export function refreshModels(pool) {
  if (modelFetches.has(pool.id)) return modelFetches.get(pool.id);
  const p = (async () => {
    const key = pool.anyKeyForSideCall();
    if (!key) throw new Error('pool belum punya key upstream aktif');
    const res = await fetch(`${pool.cfg.base_url}/models`, {
      headers: { accept: 'application/json', ...authHeaders(pool.cfg, key.key) },
      signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const ids = [...new Set(list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name)).filter(Boolean).map(String))];
    const now = Date.now();
    stmt.setPoolModels.run(JSON.stringify(ids), now, pool.id);
    pool.cfg.models_cache = JSON.stringify(ids);
    pool.cfg.models_cached_at = now;
    return ids;
  })().finally(() => modelFetches.delete(pool.id));
  modelFetches.set(pool.id, p);
  return p;
}

async function modelsFresh(pool) {
  if (Date.now() - (pool.cfg.models_cached_at || 0) < MODELS_TTL_MS) return cachedModels(pool);
  try {
    return await refreshModels(pool);
  } catch {
    return cachedModels(pool);
  }
}

function defaultPool() {
  const p = pools.get(Number(getSetting('default_pool_id', '0')));
  return p && p.cfg.enabled ? p : null;
}

/**
 * Pick a pool for a master-key request by model name:
 *   1. "slug/model" prefix   2. pool model_patterns   3. pool model list   4. default pool
 */
export async function resolvePoolForModel(model) {
  const enabled = pools.all().filter((p) => p.cfg.enabled);
  if (model) {
    const slash = model.indexOf('/');
    if (slash > 0) {
      const p = pools.bySlug(model.slice(0, slash));
      if (p && p.cfg.enabled) return p;
    }
    for (const p of enabled) if (matchesPatterns(p.cfg.model_patterns, model)) return p;
    for (const p of enabled) if (cachedModels(p).includes(model)) return p;
    // refresh stale lists (deduped, bounded by MODELS_FETCH_TIMEOUT_MS) and retry
    const stale = enabled.filter((p) => Date.now() - (p.cfg.models_cached_at || 0) >= MODELS_TTL_MS && p.anyUsable());
    if (stale.length) {
      await Promise.allSettled(stale.map((p) => refreshModels(p)));
      for (const p of enabled) if (cachedModels(p).includes(model)) return p;
    }
  }
  return defaultPool();
}

// ---- routes ------------------------------------------------------------------

const PATH_RE = /^\/(?:p\/([a-z0-9][a-z0-9_-]{0,39})\/)?v1(\/[^]*)?$/;

export function registerProxyRoutes(app) {
  // auth hook for /v1/* and /p/:slug/v1/*
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/v1/') && !request.url.startsWith('/p/')) return;
    const auth = request.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(request.headers['x-api-key'] || '').trim();
    if (!token.startsWith('zrp_')) return errorJson(reply, 401, 'API key gateway tidak valid (format zrp_...)', 'invalid_request_error');
    const gw = stmt.getGatewayByKey.get(token);
    if (!gw || !gw.enabled) return errorJson(reply, 401, 'API key gateway tidak dikenal atau nonaktif', 'invalid_request_error');
    request.gw = gw;
  });

  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
  app.route({ method: methods, url: '/v1/*', handler: proxyHandler });
  app.route({ method: methods, url: '/p/:slug/v1/*', handler: proxyHandler });
}

async function aggregatedModels(reply) {
  const enabled = pools.all().filter((p) => p.cfg.enabled);
  const lists = await Promise.all(enabled.map((p) => modelsFresh(p)));
  const data = [];
  enabled.forEach((p, i) => {
    for (const id of lists[i]) data.push({ id: `${p.cfg.slug}/${id}`, object: 'model', owned_by: p.cfg.slug, created: 0 });
  });
  reply.send({ object: 'list', data });
}

async function proxyHandler(request, reply) {
  const started = Date.now();
  const gw = request.gw;
  let rawBody = Buffer.isBuffer(request.body)
    ? request.body
    : request.body != null ? Buffer.from(JSON.stringify(request.body)) : undefined;

  const m = PATH_RE.exec(request.url.split('?')[0]);
  if (!m) return errorJson(reply, 404, 'Path tidak dikenal', 'invalid_request_error');
  const pathSlug = m[1] || null;
  const qs = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
  const rest = (m[2] || '/') + qs; // part after ".../v1"

  let parsed = null;
  try {
    if (rawBody && rawBody.length) parsed = JSON.parse(rawBody.toString('utf8'));
  } catch { /* non-JSON body, fine */ }
  let model = parsed && typeof parsed === 'object' && parsed.model != null ? String(parsed.model) : '';

  // ---- pick the pool -------------------------------------------------------
  let pool;
  if (pathSlug) {
    pool = pools.bySlug(pathSlug);
    if (!pool) return errorJson(reply, 404, `Pool "${pathSlug}" tidak ditemukan`, 'invalid_request_error');
    if (gw.pool_id != null && gw.pool_id !== pool.id) {
      return errorJson(reply, 403, `Gateway key ini tidak punya akses ke pool "${pathSlug}"`, 'permission_error');
    }
  } else if (gw.pool_id != null) {
    pool = pools.get(gw.pool_id);
    if (!pool) return errorJson(reply, 403, 'Pool milik gateway key ini sudah dihapus', 'permission_error');
  } else {
    // master key on /v1: aggregated model list, or auto-route by model
    if (request.method === 'GET' && rest.split('?')[0] === '/models') return aggregatedModels(reply);
    pool = await resolvePoolForModel(model);
    if (!pool) {
      return errorJson(reply, 400,
        model ? `Tidak ada pool untuk model "${model}". Pakai format "slug/model" atau atur pola model di pool.`
          : 'Tidak ada pool default. Pakai /p/{slug}/v1 atau set pool default.',
        'invalid_request_error');
    }
  }
  if (!pool.cfg.enabled) return errorJson(reply, 503, `Pool "${pool.cfg.slug}" sedang nonaktif`, 'pool_disabled');

  // "slug/model" → "model" for the upstream (only rewrite the body when needed)
  if (model.startsWith(`${pool.cfg.slug}/`)) {
    model = model.slice(pool.cfg.slug.length + 1);
    parsed.model = model;
    rawBody = Buffer.from(JSON.stringify(parsed));
  }

  // resolve target URL and refuse anything that escapes the pool's base path
  let target;
  try {
    const base = new URL(pool.cfg.base_url);
    const basePath = base.pathname.replace(/\/+$/, '');
    target = new URL(basePath + rest, base.origin);
    if (target.origin !== base.origin || !(target.pathname + '/').startsWith(basePath + '/')) {
      return errorJson(reply, 400, 'Path harus di bawah /v1/', 'invalid_request_error');
    }
  } catch {
    return errorJson(reply, 400, 'URL tidak valid', 'invalid_request_error');
  }

  if (!pool.anyUsable()) {
    return errorJson(reply, 503, `Pool "${pool.cfg.slug}" belum punya key upstream aktif. Tambahkan lewat dashboard.`, 'no_upstream_key');
  }

  const sessionHash = pool.cfg.routing_mode === 'affinity' ? sessionHashFromBody(parsed, pool.id) : null;
  const log = (o) => recordLog({ poolId: pool.id, gwKeyId: gw.id, model, durationMs: Date.now() - started, ...o });

  // count only keys that can actually serve: failover must end, not orbit
  const attemptsMax = Math.max(1, Math.min(50, pool.usableCount()));
  let lastError = null;
  let lastUpstreamStatus = 0;

  for (let attempt = 0; attempt < attemptsMax; attempt++) {
    let lease;
    try {
      lease = await pool.acquire({ sessionHash });
    } catch (e) {
      if (e instanceof QueueTimeoutError) {
        if (attempt === 0) {
          // first try: the queue timeout is the designed behavior (all keys busy)
          log({ keyId: null, status: 429, upstreamStatus: 0, usage: null, error: 'queue timeout' });
          return errorJson(reply, 429, 'Semua key upstream sedang sibuk, coba lagi sebentar lagi.', 'rate_limit_error');
        }
        break; // later attempts: every usable key already failed us — stop fast
      }
      throw e;
    }

    const key = lease.key;
    const headers = {
      'content-type': request.headers['content-type'] || 'application/json',
      accept: request.headers.accept || '*/*',
      'accept-encoding': 'identity',
      ...authHeaders(pool.cfg, key.key),
    };
    for (const h of FORWARD_HEADERS) {
      if (request.headers[h]) headers[h] = request.headers[h];
    }

    // hard timeout so a hung upstream can never leak the lease forever
    const ac = new AbortController();
    const hardTimer = setTimeout(() => ac.abort(new Error('upstream timeout')), UPSTREAM_HARD_TIMEOUT_MS);

    let res;
    try {
      res = await fetch(target, {
        method: request.method,
        headers,
        redirect: 'manual',
        signal: ac.signal,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : rawBody,
      });
    } catch (e) {
      clearTimeout(hardTimer);
      lastError = `network: ${e.cause?.code || e.message}`;
      lastUpstreamStatus = 0;
      pool.markFailure(key.id, 'server', lastError);
      lease.release();
      continue;
    }

    const kind = kindForStatus(res.status);
    if (kind) {
      clearTimeout(hardTimer);
      const retryAfter = Number(res.headers.get('retry-after')) || null;
      let detail = '';
      try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
      lastError = `upstream ${res.status}: ${detail}`;
      lastUpstreamStatus = res.status;
      pool.markFailure(key.id, kind, lastError, retryAfter);
      lease.release();
      continue; // failover to next key
    }

    // success path — forward to client
    lease.commitSession();
    const outHeaders = { 'content-type': res.headers.get('content-type') || 'application/json', 'x-zro-pool': pool.cfg.slug };
    for (const h of ['x-request-id', 'location', 'retry-after']) {
      const v = res.headers.get(h);
      if (v) outHeaders[h] = v;
    }
    const isStream = (outHeaders['content-type'] || '').includes('event-stream');

    if (isStream) {
      const scanner = new SseUsageScanner();
      reply.hijack();
      reply.raw.writeHead(res.status, outHeaders);
      const body = res.body ? Readable.fromWeb(res.body) : Readable.from([]);
      try {
        await pipeline(body, scanner, reply.raw, { end: true, signal: ac.signal });
      } catch (e) {
        lastError = `stream: ${e.message}`;
        try { reply.raw.end(); } catch { /* already closed */ }
      } finally {
        clearTimeout(hardTimer);
      }
      lease.release();
      pool.markSuccess(key.id, scanner.usage);
      log({ keyId: key.id, status: res.status, upstreamStatus: res.status, usage: scanner.usage, error: lastError });
      return reply;
    }

    let text;
    try {
      text = await res.text();
    } catch (e) {
      clearTimeout(hardTimer);
      lastError = `body: ${e.message}`;
      pool.markFailure(key.id, 'server', lastError);
      lease.release();
      continue;
    }
    clearTimeout(hardTimer);
    reply.code(res.status);
    for (const [h, v] of Object.entries(outHeaders)) if (v) reply.header(h, v);
    reply.send(text);
    lease.release();
    const usage = extractUsageFromJsonText(text);
    pool.markSuccess(key.id, usage);
    log({ keyId: key.id, status: res.status, upstreamStatus: res.status, usage });
    return;
  }

  // every attempt failed
  log({ keyId: null, status: 502, upstreamStatus: lastUpstreamStatus, usage: null, error: lastError || 'all upstream failed' });
  return errorJson(reply, 502, `Semua key upstream gagal. Terakhir: ${lastError || 'unknown'}`, 'upstream_error');
}
