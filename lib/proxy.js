import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { stmt, getSetting } from './db.js';
import { pools, QueueTimeoutError } from './pool.js';
import { queueLog } from './writer.js';
import { Agent, fetch } from 'undici';
import { credentialFor } from './oauth.js';
import {
  upstreamAuth, formatDefaultHeaders, extraHeaders, usesModels, modelsRequest, parseModelList, usageFromPayload,
  looksLikeAuthError, translateRequest, translateResponse, translateError, createStreamTranslator, SseUsageScanner,
} from './adapters.js';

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
const envMs = (k, d) => {
  const v = Number(process.env[k]);
  return process.env[k] != null && process.env[k] !== '' && Number.isFinite(v) && v >= 0 ? v : d;
};
// stream requests: max wait for upstream response headers before failing over to another key (0 = off)
const STREAM_FIRST_BYTE_TIMEOUT_MS = envMs('STREAM_FIRST_BYTE_TIMEOUT_MS', 30_000);
// shared upstream connection pool: long keep-alive, fast connect failure, no Nagle
export const upstreamAgent = new Agent({
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 10 * 60_000,
  connect: { timeout: Math.max(100, envMs('UPSTREAM_CONNECT_TIMEOUT_MS', 5000)), noDelay: true, keepAlive: true },
  headersTimeout: 0, // our own timers decide (first byte for streams, hard timeout for all)
  bodyTimeout: 0,
});
// client headers worth forwarding verbatim to the upstream
const FORWARD_HEADERS = ['x-request-id', 'anthropic-version', 'anthropic-beta', 'http-referer', 'x-title', 'openai-beta'];
// model list cache lifetime (auto-routing + aggregated /v1/models)
const MODELS_TTL_MS = 10 * 60 * 1000;
const MODELS_FETCH_TIMEOUT_MS = 8_000;
// gateway credentials that must never reach an upstream as a query param
const GATEWAY_QUERY_PARAMS = ['key', 'api_key', 'apikey'];
// mtp_ = current gateway key prefix; zrp_ = keys issued before the rename (still valid)
export const isGatewayKey = (t) => typeof t === 'string' && (t.startsWith('mtp_') || t.startsWith('zrp_'));

// statuses that trigger failover to the next key
const kindForStatus = (s) => {
  if (s === 429) return 'rate_limit';
  if (s === 409 || s === 402) return 'account';
  if (s === 401 || s === 403) return 'auth';
  if (s >= 500) return 'server';
  return null;
};

export function sessionHashFromBody(body, poolId) {
  // Stable hash of the conversation head: model + system + first two turns.
  // Later turns resend the head unchanged, so the hash stays stable across a
  // session — that's what affinity pins on. Works for OpenAI `messages`,
  // Anthropic `system`+`messages` and Gemini `systemInstruction`+`contents`.
  if (!body || typeof body !== 'object') return null;
  const turns = Array.isArray(body.messages) ? body.messages : Array.isArray(body.contents) ? body.contents : null;
  if (!turns) return null;
  const text = (m) => {
    const c = m?.content ?? m?.parts ?? '';
    return (typeof c === 'string' ? c : JSON.stringify(c)).slice(0, 2000);
  };
  const sys = body.system ?? body.systemInstruction ?? '';
  const first = turns[0] || {};
  const head2 = turns[1] || {};
  const firstUser = turns.find((m) => m && m.role !== 'system') || {};
  return createHash('sha256')
    .update(String(poolId))
    .update('\x00')
    .update(String(body.model || ''))
    .update('\x00')
    .update((typeof sys === 'string' ? sys : JSON.stringify(sys)).slice(0, 2000))
    .update('\x00')
    .update(String(first.role || '') + ':' + text(first))
    .update('\x00')
    .update(String(head2.role || '') + ':' + text(head2).slice(0, 500))
    .update('\x00')
    .update(text(firstUser))
    .digest('hex');
}

function usageFromText(text) {
  try {
    return usageFromPayload(JSON.parse(text));
  } catch {
    return null;
  }
}

const maskSecret = (k) => (!k ? '' : k.length <= 8 ? k : `${k.slice(0, 4)}...${k.slice(-4)}`);

function recordLog({ poolId, gwKeyId, keyId, model, status, upstreamStatus, usage, durationMs, error, path, method, stream }) {
  try {
    const ts = Date.now();
    const err = String(error || '').slice(0, 300);
    const pool = poolId != null ? pools.get(poolId) : null;
    const key = keyId != null && pool ? pool.keys.get(keyId) : null;
    // written in a batch off the request path; the writer fills in "id" and publishes it
    queueLog({
      ts, poolId: poolId ?? null, gwKeyId: gwKeyId ?? null, keyId: keyId ?? null, model: model || '',
      status: status ?? 0, upstreamStatus: upstreamStatus ?? 0, input: usage?.input || 0, output: usage?.output || 0,
      cached: usage?.cached || 0, cacheWrite: usage?.cacheWrite || 0, durationMs: durationMs || 0, error: err,
    }, {
      id: 0, ts, pool_id: poolId ?? null, pool_slug: pool?.cfg.slug ?? null,
      gw_key_id: gwKeyId ?? null, key_id: keyId ?? null, key: key ? key.label || maskSecret(key.key) : null,
      method: method || null, path: path || null, stream: !!stream, model: model || '',
      status: status ?? 0, upstream_status: upstreamStatus ?? 0,
      input_tokens: usage?.input || 0, output_tokens: usage?.output || 0,
      cached_tokens: usage?.cached || 0, cache_write_tokens: usage?.cacheWrite || 0,
      duration_ms: durationMs || 0, error: err,
    });
  } catch {
    /* never let accounting break the response */
  }
}

function errorJson(reply, status, message, type = 'api_error') {
  return reply.code(status).send({ error: { message, type } });
}

/** Build the upstream URL: pool base path + relative path + merged query. Null if it escapes the base. */
function buildTarget(cfg, relPath, clientQuery, extraQuery) {
  const base = new URL(cfg.base_url);
  const basePath = base.pathname.replace(/\/+$/, '');
  const target = new URL(basePath + relPath, base.origin);
  if (target.origin !== base.origin || !(target.pathname + '/').startsWith(basePath + '/')) return null;
  const qs = new URLSearchParams(clientQuery);
  for (const p of GATEWAY_QUERY_PARAMS) if (isGatewayKey(qs.get(p) || '')) qs.delete(p);
  for (const [k, v] of Object.entries(extraQuery)) qs.set(k, v);
  target.search = qs.toString();
  return target;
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

/** Fetch the pool's model list with any usable key; caches in db. Returns model ids. */
export function refreshModels(pool) {
  if (!usesModels(pool.cfg)) return Promise.reject(new Error('pool format generic tidak punya daftar model'));
  if (modelFetches.has(pool.id)) return modelFetches.get(pool.id);
  const p = (async () => {
    const [path, query = ''] = modelsRequest(pool.cfg).split('?');
    let res = null;
    let lastErr = 'pool belum punya key upstream aktif';
    // try a few keys: a dead/limited key must not hide the model list (same failover as requests)
    for (let attempt = 0; attempt < 3; attempt++) {
      const key = pool.anyKeyForSideCall();
      if (!key) break;
      let secret;
      try {
        secret = await credentialFor(key);
      } catch (e) {
        lastErr = `oauth: ${e.message}`;
        pool.markFailure(key.id, e.kind || 'server', lastErr);
        continue;
      }
      const auth = upstreamAuth(pool.cfg, secret);
      const r = await fetch(buildTarget(pool.cfg, path, query, auth.query), {
        dispatcher: upstreamAgent,
        headers: { accept: 'application/json', ...formatDefaultHeaders(pool.cfg), ...extraHeaders(pool.cfg), ...auth.headers },
        signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
      });
      if (r.ok) {
        res = r;
        break;
      }
      const body = await r.text().catch(() => '');
      lastErr = `upstream ${r.status}`;
      const kind = kindForStatus(r.status) || (looksLikeAuthError(r.status, body) ? 'auth' : null);
      if (!kind) break; // not a key problem — another key won't help
      pool.markFailure(key.id, kind, `models: ${lastErr}: ${body.slice(0, 200)}`, Number(r.headers.get('retry-after')) || null);
    }
    if (!res) throw new Error(lastErr);
    const ids = parseModelList(await res.json());
    const now = Date.now();
    stmt.setPoolModels.run(JSON.stringify(ids), now, pool.id);
    pool.cfg.models_cache = JSON.stringify(ids);
    pool.cfg.models_cached_at = now;
    return ids;
  })().finally(() => modelFetches.delete(pool.id));
  modelFetches.set(pool.id, p);
  return p;
}

/** Stale (but present) list: refresh in the background, callers keep using the old one. */
export function refreshModelsIfStale(pool) {
  const c = pool.cfg;
  if (!c.enabled || !usesModels(c) || Date.now() - (c.models_cached_at || 0) < MODELS_TTL_MS || !pool.anyUsable()) return;
  refreshModels(pool).catch(() => {}); // deduped per pool
}

/** Model list for routing: a never-fetched list is awaited once; stale ones are served and refreshed in background. */
async function modelsFresh(pool) {
  if (!pool.cfg.models_cached_at && pool.anyUsable()) {
    try {
      return await refreshModels(pool);
    } catch {
      return cachedModels(pool);
    }
  }
  refreshModelsIfStale(pool);
  return cachedModels(pool);
}

function defaultPool() {
  const p = pools.get(Number(getSetting('default_pool_id', '0')));
  return p && p.cfg.enabled ? p : null;
}

/**
 * Pick a pool for a master-key request by model name:
 *   1. "slug/model" prefix
 *   2. pool model_patterns (explicit admin choice — also breaks ties between providers)
 *   3. pool model lists
 *   4. default pool (only when no pool lists the model)
 * Returns {pool} or {error, candidates} when the model is ambiguous across pools.
 * Generic pools have no models, so only the prefix (or default) reaches them.
 */
export async function resolvePoolForModel(model) {
  const modelPools = pools.all().filter((p) => p.cfg.enabled && usesModels(p.cfg));
  if (!model) return { pool: defaultPool() };

  const slash = model.indexOf('/');
  if (slash > 0) {
    const p = pools.bySlug(model.slice(0, slash));
    if (p && p.cfg.enabled) return { pool: p };
  }
  const ambiguous = (list) => ({ error: 'ambiguous', candidates: list.map((p) => `${p.cfg.slug}/${model}`) });

  const byPattern = modelPools.filter((p) => matchesPatterns(p.cfg.model_patterns, model));
  if (byPattern.length === 1) return { pool: byPattern[0] };
  if (byPattern.length > 1) return ambiguous(byPattern);

  // every list is needed to know whether the model is unique (stale ones refresh in background)
  const lists = await Promise.all(modelPools.map((p) => modelsFresh(p)));
  const byList = modelPools.filter((_, i) => lists[i].includes(model));
  if (byList.length === 1) return { pool: byList[0] };
  if (byList.length > 1) return ambiguous(byList);
  return { pool: defaultPool() };
}

// ---- routes ------------------------------------------------------------------

// gateway key → row, so the hot path skips SQLite (only hits cached; cleared on every admin change)
const gwCache = new Map();
const GW_CACHE_TTL_MS = 30_000;
function gatewayByKey(token) {
  const hit = gwCache.get(token);
  if (hit && Date.now() - hit.at < GW_CACHE_TTL_MS) return hit.row;
  const row = stmt.getGatewayByKey.get(token);
  if (row) {
    if (gwCache.size >= 10_000) gwCache.clear();
    gwCache.set(token, { row, at: Date.now() });
  }
  return row;
}
export function clearGatewayCache() {
  gwCache.clear();
}

const PATH_RE = /^\/(?:p\/([a-z0-9][a-z0-9_-]{0,39})\/)?v1(\/[^]*)?$/;
// Gemini-native style model in the path: /models/{model}:generateContent
const PATH_MODEL_RE = /^\/models\/([^/:]+):/;

export function registerProxyRoutes(app) {
  // auth hook for /v1/* and /p/:slug/v1/*
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/v1/') && !request.url.startsWith('/p/')) return;
    const auth = request.headers.authorization || '';
    let token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    // native SDKs put the key elsewhere: Anthropic x-api-key, Gemini x-goog-api-key / ?key=
    if (!token) token = String(request.headers['x-api-key'] || request.headers['x-goog-api-key'] || '').trim();
    if (!token) {
      const q = request.query || {};
      token = String(q.key || q.api_key || '').trim();
    }
    if (!isGatewayKey(token)) return errorJson(reply, 401, 'API key gateway tidak valid (format mtp_...)', 'invalid_request_error');
    const gw = gatewayByKey(token);
    if (!gw || !gw.enabled) return errorJson(reply, 401, 'API key gateway tidak dikenal atau nonaktif', 'invalid_request_error');
    request.gw = gw;
  });

  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
  app.route({ method: methods, url: '/v1/*', handler: proxyHandler });
  app.route({ method: methods, url: '/p/:slug/v1/*', handler: proxyHandler });
}

async function aggregatedModels(reply) {
  const enabled = pools.all().filter((p) => p.cfg.enabled && usesModels(p.cfg));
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

  const qIdx = request.url.indexOf('?');
  const urlPath = qIdx >= 0 ? request.url.slice(0, qIdx) : request.url;
  const clientQuery = qIdx >= 0 ? request.url.slice(qIdx + 1) : '';
  const m = PATH_RE.exec(urlPath);
  if (!m) return errorJson(reply, 404, 'Path tidak dikenal', 'invalid_request_error');
  const pathSlug = m[1] || null;
  const rest = m[2] || '/'; // part after ".../v1", no query

  let parsed = null;
  try {
    if (rawBody && rawBody.length) parsed = JSON.parse(rawBody.toString('utf8'));
  } catch { /* non-JSON body, fine */ }
  let model = parsed && typeof parsed === 'object' && parsed.model != null ? String(parsed.model) : '';
  const pathModel = PATH_MODEL_RE.exec(rest)?.[1];
  if (!model && pathModel) model = decodeURIComponent(pathModel);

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
    if (request.method === 'GET' && rest === '/models') return aggregatedModels(reply);
    const resolved = await resolvePoolForModel(model);
    if (resolved.error === 'ambiguous') {
      return reply.code(400).send({ error: {
        message: `Model "${model}" ada di beberapa pool: ${resolved.candidates.join(', ')}. Pakai salah satu nama itu (format "slug/model").`,
        type: 'invalid_request_error',
        code: 'ambiguous_model',
        candidates: resolved.candidates,
      } });
    }
    pool = resolved.pool;
    if (!pool) {
      return errorJson(reply, 400,
        model ? `Tidak ada pool untuk model "${model}". Pakai format "slug/model" atau atur pola model di pool.`
          : 'Tidak ada pool default. Pakai /p/{slug}/v1 atau set pool default.',
        'invalid_request_error');
    }
  }
  const cfg = pool.cfg;
  if (!cfg.enabled) return errorJson(reply, 503, `Pool "${cfg.slug}" sedang nonaktif`, 'pool_disabled');

  // "slug/model" → "model" for the upstream (only rewrite the body when needed)
  let relPath = rest;
  const prefix = `${cfg.slug}/`;
  if (model.startsWith(prefix)) {
    model = model.slice(prefix.length);
    if (parsed && typeof parsed === 'object' && typeof parsed.model === 'string') {
      parsed.model = model;
      rawBody = Buffer.from(JSON.stringify(parsed));
    }
    if (pathModel && decodeURIComponent(pathModel).startsWith(prefix)) {
      relPath = rest.replace(pathModel, encodeURIComponent(model));
    }
  }

  // OpenAI-compatible: a stable prompt_cache_key per conversation steers the provider's
  // cache routing to the same machine (opt-in per pool; some providers reject unknown params)
  if (cfg.cache_key && cfg.api_format === 'openai' && parsed && typeof parsed === 'object'
      && !Array.isArray(parsed) && parsed.prompt_cache_key == null
      && (relPath === '/chat/completions' || relPath === '/responses')) {
    const h = sessionHashFromBody(parsed, pool.id) || sessionHashFromBody({ messages: [{ content: parsed.input ?? '' }], model: parsed.model }, pool.id);
    if (h) {
      parsed.prompt_cache_key = `mtp-${h.slice(0, 32)}`;
      rawBody = Buffer.from(JSON.stringify(parsed));
    }
  }

  // OpenAI chat → native format (anthropic / gemini); null = passthrough
  const tr = translateRequest(cfg, relPath, parsed);
  if (tr) {
    relPath = tr.path;
    rawBody = tr.body;
  }

  if (!pool.anyUsable()) {
    return errorJson(reply, 503, `Pool "${cfg.slug}" belum punya key upstream aktif. Tambahkan lewat dashboard.`, 'no_upstream_key');
  }

  // session hash on what the upstream sees (translated body for translated requests)
  const sessionHash = cfg.routing_mode === 'affinity'
    ? sessionHashFromBody(tr ? JSON.parse(rawBody.toString('utf8')) : parsed, pool.id)
    : null;
  const log = (o) => recordLog({
    poolId: pool.id, gwKeyId: gw.id, model, durationMs: Date.now() - started,
    method: request.method, path: `${urlPath}`, stream: !!(tr ? tr.stream : parsed?.stream), ...o,
  });

  // count only keys that can actually serve: failover must end, not orbit
  const attemptsMax = Math.max(1, Math.min(50, pool.usableCount()));
  let lastError = null;
  let lastUpstreamStatus = 0;
  const oauthRetried = new Set(); // OAuth keys already force-refreshed once in this request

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
    let secret;
    try {
      secret = await credentialFor(key);
    } catch (e) {
      lastError = `oauth: ${e.message}`;
      lastUpstreamStatus = 0;
      pool.markFailure(key.id, e.kind || 'server', lastError);
      lease.release();
      continue;
    }
    const auth = upstreamAuth(cfg, secret);
    const target = buildTarget(cfg, relPath, clientQuery, { ...(tr?.query || {}), ...auth.query });
    if (!target) {
      lease.release();
      return errorJson(reply, 400, 'Path harus di bawah /v1/', 'invalid_request_error');
    }
    const headers = {
      'content-type': request.headers['content-type'] || 'application/json',
      accept: tr ? (tr.stream ? 'text/event-stream' : 'application/json') : request.headers.accept || '*/*',
      'accept-encoding': 'identity',
      ...formatDefaultHeaders(cfg),
      ...extraHeaders(cfg), // per-provider fixed headers
    };
    for (const h of FORWARD_HEADERS) {
      if (request.headers[h]) headers[h] = request.headers[h];
    }
    Object.assign(headers, auth.headers);

    // hard timeout so a hung upstream can never leak the lease forever
    const ac = new AbortController();
    const hardTimer = setTimeout(() => ac.abort(new Error('upstream timeout')), UPSTREAM_HARD_TIMEOUT_MS);
    // streams: an upstream that accepts the request but never answers fails over fast
    const wantsStream = !!(tr ? tr.stream : parsed?.stream);
    let firstByteHit = false;
    const firstByteTimer = wantsStream && STREAM_FIRST_BYTE_TIMEOUT_MS > 0
      ? setTimeout(() => { firstByteHit = true; ac.abort(new Error('first byte timeout')); }, STREAM_FIRST_BYTE_TIMEOUT_MS)
      : null;

    let res;
    try {
      res = await fetch(target, {
        dispatcher: upstreamAgent,
        method: request.method,
        headers,
        redirect: 'manual',
        signal: ac.signal,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : rawBody,
      });
    } catch (e) {
      clearTimeout(hardTimer);
      clearTimeout(firstByteTimer);
      lastError = firstByteHit
        ? `upstream tidak merespons dalam ${STREAM_FIRST_BYTE_TIMEOUT_MS / 1000}s`
        : `network: ${e.cause?.code || e.message}`;
      lastUpstreamStatus = 0;
      pool.markFailure(key.id, 'server', lastError);
      lease.release();
      continue;
    }

    clearTimeout(firstByteTimer);

    // 400 can hide a bad key (Gemini) — peek at it before deciding
    let preread = null;
    let kind = kindForStatus(res.status);
    if (!kind && res.status === 400) {
      try { preread = await res.text(); } catch { preread = ''; }
      if (looksLikeAuthError(400, preread)) kind = 'auth';
    }
    // OAuth: a 401 usually means the access token was revoked/rotated early — refresh once, retry
    if (kind === 'auth' && key.oauth_client_id != null && !oauthRetried.has(key.id)) {
      clearTimeout(hardTimer);
      oauthRetried.add(key.id);
      try { await res.text(); } catch { /* drain */ }
      lease.release();
      try {
        await credentialFor(key, { force: true });
        attempt--; // the refresh is a retry of the same key, not a failover
      } catch (e) {
        lastError = `oauth: ${e.message}`;
        pool.markFailure(key.id, e.kind || 'server', lastError);
      }
      continue;
    }
    if (kind) {
      clearTimeout(hardTimer);
      const retryAfter = Number(res.headers.get('retry-after')) || null;
      let detail = preread ?? '';
      if (preread == null) { try { detail = await res.text(); } catch { /* ignore */ } }
      lastError = `upstream ${res.status}: ${detail.slice(0, 200)}`;
      lastUpstreamStatus = res.status;
      pool.markFailure(key.id, kind, lastError, retryAfter);
      lease.release();
      continue; // failover to next key
    }

    // success path (or a client error the next key can't fix) — forward to client
    lease.commitSession();
    const upstreamType = res.headers.get('content-type') || 'application/json';
    const isStream = preread == null && upstreamType.includes('event-stream');
    const outHeaders = { 'content-type': upstreamType, 'x-multipool': cfg.slug };
    for (const h of ['x-request-id', 'request-id', 'location', 'retry-after']) {
      const v = res.headers.get(h);
      if (v) outHeaders[h] = v;
    }

    if (isStream) {
      const translator = tr && res.ok ? createStreamTranslator(cfg, model, tr.includeUsage) : null;
      const scanner = translator ? null : new SseUsageScanner();
      if (translator) outHeaders['content-type'] = 'text/event-stream; charset=utf-8';
      reply.hijack();
      reply.raw.writeHead(res.status, { ...outHeaders, 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
      const body = res.body ? Readable.fromWeb(res.body) : Readable.from([]);
      let streamError = null;
      try {
        await pipeline(body, translator || scanner, reply.raw, { end: true, signal: ac.signal });
      } catch (e) {
        streamError = `stream: ${e.message}`;
        try { reply.raw.end(); } catch { /* already closed */ }
      } finally {
        clearTimeout(hardTimer);
      }
      lease.release();
      const usage = (translator || scanner).usage;
      pool.markSuccess(key.id, usage);
      log({ keyId: key.id, status: res.status, upstreamStatus: res.status, usage, error: streamError });
      return reply;
    }

    let text = preread;
    if (text == null) {
      try {
        text = await res.text();
      } catch (e) {
        clearTimeout(hardTimer);
        lastError = `body: ${e.message}`;
        pool.markFailure(key.id, 'server', lastError);
        lease.release();
        continue;
      }
    }
    clearTimeout(hardTimer);
    lease.release();

    let usage = null;
    let respError = null;
    if (tr) {
      // translated: always answer in OpenAI shape
      reply.code(res.status).header('x-multipool', cfg.slug).type('application/json');
      if (!res.ok) {
        respError = `upstream ${res.status}: ${text.slice(0, 200)}`;
        reply.send(translateError(text, res.status));
      } else {
        try {
          const native = JSON.parse(text);
          usage = usageFromPayload(native);
          reply.send(translateResponse(cfg, native, model));
        } catch {
          respError = 'non-JSON upstream body';
          reply.code(502).send({ error: { message: 'respons upstream bukan JSON', type: 'upstream_error' } });
        }
      }
    } else {
      reply.code(res.status);
      for (const [h, v] of Object.entries(outHeaders)) if (v) reply.header(h, v);
      reply.send(text);
      usage = usageFromText(text);
      if (!res.ok) respError = `upstream ${res.status}: ${text.slice(0, 200)}`;
    }
    pool.markSuccess(key.id, usage);
    log({ keyId: key.id, status: reply.statusCode, upstreamStatus: res.status, usage, error: respError });
    return reply;
  }

  // every attempt failed
  log({ keyId: null, status: 502, upstreamStatus: lastUpstreamStatus, usage: null, error: lastError || 'all upstream failed' });
  return errorJson(reply, 502, `Semua key upstream gagal. Terakhir: ${lastError || 'unknown'}`, 'upstream_error');
}
