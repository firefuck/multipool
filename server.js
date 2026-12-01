import Fastify from 'fastify';
import { registerAdminRoutes } from './routes/admin.js';
import { registerProxyRoutes } from './lib/proxy.js';
import { stmt, db } from './lib/db.js';
import { pools } from './lib/pool.js';
import { refreshModelsIfStale, upstreamAgent } from './lib/proxy.js';
import { credentialFor } from './lib/oauth.js';
import { flush as flushWrites } from './lib/writer.js';
import { fetch } from 'undici';

const PORT = Number(process.env.PORT || 3600);
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
// request_log retention (usage charts look back up to 30 days)
const LOG_RETENTION_DAYS = Math.max(1, Number(process.env.LOG_RETENTION_DAYS) || 30);

const app = Fastify({
  logger: { level: LOG_LEVEL },
  trustProxy: process.env.TRUST_PROXY === '1',
  bodyLimit: 64 * 1024 * 1024, // coding agents send big contexts
});

// Buffer pass-through for every content type: /v1/* needs the raw bytes
// (byte-identical forwarding for prefix caching), admin parses JSON itself.
for (const type of ['application/json', 'text/plain', '*']) {
  app.addContentTypeParser(type, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
}

app.get('/healthz', async () => ({ ok: true, uptime: process.uptime() }));

registerAdminRoutes(app);
registerProxyRoutes(app);

// retention: request_log LOG_RETENTION_DAYS (every 10 min), sessions idle 24h (hourly)
setInterval(() => {
  try {
    stmt.pruneLogs.run(Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  } catch { /* best effort */ }
}, 10 * 60 * 1000).unref();

setInterval(() => {
  try {
    pools.pruneSessions();
  } catch { /* best effort */ }
}, 60 * 60 * 1000).unref();

// model lists: refresh stale caches in the background so routing never waits on /models
setInterval(() => {
  for (const p of pools.all()) refreshModelsIfStale(p);
}, 60 * 1000).unref();

// OAuth: renew access tokens a few minutes before they expire, off the request path
setInterval(async () => {
  for (const p of pools.all()) {
    if (!p.cfg.enabled) continue;
    for (const k of p.oauthDue(5 * 60 * 1000)) {
      try { await credentialFor(k, { force: true }); } catch (e) { app.log.warn(`oauth refresh key ${k.id}: ${e.message}`); }
    }
  }
}, 30 * 1000).unref();

// warm upstream connections: a cheap OPTIONS per provider origin keeps a connection open
// (not HEAD: undici never reuses a socket after a HEAD response)
const WARMUP_INTERVAL_MS = process.env.WARMUP_INTERVAL_MS != null && process.env.WARMUP_INTERVAL_MS !== ''
  ? Number(process.env.WARMUP_INTERVAL_MS) || 0 : 20_000;
if (WARMUP_INTERVAL_MS > 0) {
  setInterval(() => {
    const origins = new Set();
    for (const p of pools.all()) {
      if (!p.cfg.enabled || !p.anyUsable()) continue;
      try { origins.add(new URL(p.cfg.base_url).origin); } catch { /* bad url */ }
    }
    for (const o of origins) {
      fetch(`${o}/`, { method: 'OPTIONS', dispatcher: upstreamAgent, signal: AbortSignal.timeout(5000) })
        .then((r) => r.arrayBuffer()) // drain so the socket goes back to the pool
        .catch(() => {});
    }
  }, Math.max(1000, WARMUP_INTERVAL_MS)).unref();
}

app.server.on('connection', (s) => s.setNoDelay(true));

try {
  await app.listen({ port: PORT, host: '0.0.0.0' });
  app.log.info(`multipool listening on :${PORT} (dashboard: /admin, api: /v1 & /p/{slug}/v1)`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// graceful shutdown (docker stop / systemd restart) — finish in-flight, close db
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    const timeout = setTimeout(() => process.exit(0), 8000).unref();
    try {
      await app.close();
      flushWrites();
      db.close();
    } catch { /* best effort */ }
    clearTimeout(timeout);
    process.exit(0);
  });
}
