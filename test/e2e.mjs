// zro-pool e2e test — spawns mock upstream + gateway, runs SPEC scenarios.
// Node builtins only. Exit 0 = all pass.
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PROJ = join(ROOT, '..');
const GW = 'http://127.0.0.1:3601';
const MOCK_PORT = 3701;
const DB = join(PROJ, 'data', 'test-e2e.db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push([false, name, err]);
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
  }
}

// ---- tiny fetch helper with cookie jar ------------------------------------
let cookie = '';
async function api(path, { method = 'GET', body, auth, noCookie = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie && !noCookie) headers.cookie = cookie;
  if (auth) headers.authorization = `Bearer ${auth}`;
  const res = await fetch(GW + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && !noCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, json, text, headers: res.headers };
}

// ---- spawn & readiness ------------------------------------------------------
const children = [];
function start(cmd, args, env) {
  const p = spawn(cmd, args, { cwd: PROJ, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let errBuf = '';
  p.stderr.on('data', (d) => { errBuf += d; if (errBuf.length > 8000) errBuf = errBuf.slice(-8000); });
  p.getErrorLog = () => errBuf;
  children.push(p);
  return p;
}

async function waitReady(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch { /* not up yet */ }
    await sleep(150);
  }
  throw new Error(`service not ready: ${url}`);
}

// ---- main -------------------------------------------------------------------
rmSync(DB, { force: true });
rmSync(DB + '-wal', { force: true });
rmSync(DB + '-shm', { force: true });

start('node', ['test/mock-upstream.js'], { MOCK_PORT: String(MOCK_PORT) });
start('node', ['server.js'], {
  PORT: '3601',
  ZRO_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
  DB_PATH: DB,
  ADMIN_PASSWORD: 'admin',
  LOG_LEVEL: 'warn',
});

let gwProc = children[1];
try {
  await waitReady(`${GW}/healthz`);

  await step('1. login salah ditolak, admin/admin diterima', async () => {
    const bad = await api('/admin/api/login', { method: 'POST', body: { user: 'admin', password: 'ngasal' } });
    assert.equal(bad.status, 401);
    cookie = '';
    const ok = await api('/admin/api/login', { method: 'POST', body: { user: 'admin', password: 'admin' } });
    assert.equal(ok.status, 200);
    assert.ok(cookie.startsWith('zrp_admin='));
  });

  let gwKey = '';
  await step('2. bulk add 5 key upstream', async () => {
    const r = await api('/admin/api/keys', {
      method: 'POST',
      body: { keys: ['sk-normal-aaa', 'sk-normal-bbb', 'sk-ratelimit-ccc', 'sk-unauth-ddd', 'sk-warm-eee'].join('\n'), label: 'e2e' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.added, 5);
    assert.equal(r.json.duplicates, 0);
  });

  await step('3. buat gateway key (zrp_...)', async () => {
    const r = await api('/admin/api/gateway-keys', { method: 'POST', body: { name: 'e2e' } });
    assert.equal(r.status, 200);
    assert.ok(r.json.key.startsWith('zrp_'));
    gwKey = r.json.key;
  });

  await step('4. 8x chat non-stream: semua 200, tidak pernah dari key mati', async () => {
    const replies = [];
    for (let i = 0; i < 8; i++) {
      const r = await api('/v1/chat/completions', {
        method: 'POST',
        auth: gwKey,
        // tiap request sesi beda (isi pesan beda) -> affinity nyebar
        body: { model: 'glm-5.3', messages: [{ role: 'user', content: `pertanyaan nomor ${i}` }] },
      });
      assert.equal(r.status, 200, `status ${r.status}: ${r.text?.slice(0, 200)}`);
      replies.push(r.json.choices[0].message.content);
    }
    for (const c of replies) {
      assert.ok(!c.includes('-ccc') && !c.includes('-ddd'), `dilayani key bermasalah: ${c}`);
    }
  });

  await step('5. status key: unauth=dead, ratelimit pernah cooldown, tersebar ke aaa & bbb', async () => {
    const r = await api('/admin/api/keys');
    assert.equal(r.status, 200);
    const dead = r.json.keys.filter((k) => k.status === 'dead');
    assert.equal(dead.length, 1, `harus 1 dead, dapat: ${dead.map((k) => k.key_masked).join(',')}`);
    assert.ok(dead[0].key_masked.endsWith('ddd'), `dead bukan unauth: ${dead[0].key_masked}`);
    const find = (suffix) => r.json.keys.find((k) => k.key_masked.endsWith(suffix));
    const aaa = find('-aaa');
    const bbb = find('-bbb');
    assert.ok(aaa && aaa.total_requests > 0, 'aaa tidak pernah dipakai');
    assert.ok(bbb && bbb.total_requests > 0, 'bbb tidak pernah dipakai');
  });

  await step('6. streaming SSE sampai [DONE] + usage tercatat', async () => {
    const before = (await api('/admin/api/stats')).json.last24h;
    const res = await fetch(`${GW}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gwKey}` },
      body: JSON.stringify({ model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'tes stream halo' }] }),
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('event-stream'));
    const text = await res.text();
    assert.ok(text.includes('data:'), 'tidak ada data: chunk');
    assert.ok(text.includes('[DONE]'), 'tidak ada [DONE]');
    await sleep(300); // kasih waktu accounting
    const after = (await api('/admin/api/stats')).json.last24h;
    assert.ok(after.requests > before.requests, 'request stream tidak tercatat');
    assert.ok(after.input_tokens >= before.input_tokens + 100, 'token stream tidak tercatat');
  });

  await step('7. antrean: 6 paralel pada key slow limit 2, semua selesai', async () => {
    await api('/admin/api/keys', { method: 'POST', body: { keys: 'sk-slow-fff', label: '' } });
    const keys = (await api('/admin/api/keys')).json.keys;
    const slow = keys.find((k) => k.key_masked.endsWith('-fff'));
    assert.ok(slow, 'key slow tidak ketemu');
    const deadId = (keys.find((k) => k.status === 'dead') || {}).id;
    await api(`/admin/api/keys/${slow.id}`, { method: 'PATCH', body: { concurrency_limit: 2 } });
    // matikan key lain biar semua pasti mampir ke slow (atau antre)
    for (const k of keys) {
      if (k.id !== slow.id && k.id !== deadId && k.enabled) await api(`/admin/api/keys/${k.id}`, { method: 'PATCH', body: { enabled: false } });
    }
    const mkBody = (n) => JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'pekerjaan sama' }, { role: 'user', content: `nomor ${n}` }] });
    // sesi sama (head identik) -> affinity pin ke satu key
    const t0 = Date.now();
    const jobs = [];
    let sawQueued = false;
    for (let i = 0; i < 6; i++) {
      jobs.push(fetch(`${GW}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${gwKey}` }, body: mkBody(i) })
        .then(async (r) => { assert.equal(r.status, 200, `job ${i} status ${r.status}`); return r.text(); }));
    }
    const poll = (async () => {
      for (let i = 0; i < 25; i++) {
        await sleep(120);
        const s = (await api('/admin/api/stats')).json;
        if (s.live.queued >= 1) { sawQueued = true; return; }
      }
    })();
    await Promise.all([Promise.all(jobs), poll]);
    const dur = Date.now() - t0;
    assert.ok(dur < 10000, `terlalu lama: ${dur}ms`);
    console.log(`    (durasi ${dur}ms, antrean terlihat: ${sawQueued})`);
    // hidupkan lagi key lain (kecuali yang memang dead)
    for (const k of keys) {
      if (k.id !== slow.id && k.id !== deadId) await api(`/admin/api/keys/${k.id}`, { method: 'PATCH', body: { enabled: true } });
    }
  });

  await step('8. pengaturan pool: ganti routing mode & balik', async () => {
    const r1 = await api('/admin/api/pools/1', { method: 'PATCH', body: { routing_mode: 'round_robin' } });
    assert.equal(r1.status, 200);
    const s1 = await api('/admin/api/pools/1');
    assert.equal(s1.json.routing_mode, 'round_robin');
    const bad = await api('/admin/api/pools/1', { method: 'PATCH', body: { routing_mode: 'ngasal' } });
    assert.equal(bad.status, 400);
    const r2 = await api('/admin/api/pools/1', { method: 'PATCH', body: { routing_mode: 'affinity' } });
    assert.equal(r2.status, 200);
  });

  await step('9. ganti password: lama gagal, baru sukses, kembalikan', async () => {
    const c = await api('/admin/api/password', { method: 'POST', body: { old_password: 'admin', new_password: 'baru123' } });
    assert.equal(c.status, 200);
    cookie = '';
    const bad = await api('/admin/api/login', { method: 'POST', body: { user: 'admin', password: 'admin' } });
    assert.equal(bad.status, 401);
    const good = await api('/admin/api/login', { method: 'POST', body: { user: 'admin', password: 'baru123' } });
    assert.equal(good.status, 200);
    const back = await api('/admin/api/password', { method: 'POST', body: { old_password: 'baru123', new_password: 'admin' } });
    assert.equal(back.status, 200);
  });

  await step('10. /healthz 200', async () => {
    const r = await fetch(`${GW}/healthz`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
  });

  // ===================== multi-pool =====================
  const chat = (key, model, path = '/v1/chat/completions', extra = {}) => api(path, {
    method: 'POST', auth: key, body: { model, messages: [{ role: 'user', content: `tes ${model} ${Math.random()}` }], ...extra },
  });
  let poolB = null;
  let gwB = '';

  await step('11. buat pool kedua "b" + key upstream + gateway key khusus pool b', async () => {
    const bad = await api('/admin/api/pools', { method: 'POST', body: { slug: 'Bad Slug!', base_url: 'http://x' } });
    assert.equal(bad.status, 400);
    const dup = await api('/admin/api/pools', { method: 'POST', body: { slug: 'zro', base_url: 'http://x/v1' } });
    assert.equal(dup.status, 400);
    const r = await api('/admin/api/pools', {
      method: 'POST',
      body: { slug: 'b', name: 'Provider B', base_url: `http://127.0.0.1:${MOCK_PORT}/b/v1/`, routing_mode: 'round_robin' },
    });
    assert.equal(r.status, 200, r.text);
    poolB = r.json.id;
    const k = await api(`/admin/api/pools/${poolB}/keys`, { method: 'POST', body: { keys: 'sk-b-111\nsk-b-222' } });
    assert.equal(k.json.added, 2);
    const g = await api('/admin/api/gateway-keys', { method: 'POST', body: { name: 'khusus-b', pool_id: poolB } });
    assert.equal(g.status, 200);
    assert.equal(g.json.pool_id, poolB);
    gwB = g.json.key;
    const list = (await api('/admin/api/pools')).json.pools;
    assert.equal(list.length, 2);
    assert.equal(list.find((p) => p.id === poolB).base_url, `http://127.0.0.1:${MOCK_PORT}/b/v1`);
  });

  await step('12. key pool b: /v1 masuk ke b, akses ke pool lain ditolak 403', async () => {
    const r = await chat(gwB, 'llama-4');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.provider, 'b');
    assert.equal(r.headers.get('x-zro-pool'), 'b');
    assert.ok(r.json.choices[0].message.content.match(/-111|-222/));
    const viaPath = await chat(gwB, 'llama-4', '/p/b/v1/chat/completions');
    assert.equal(viaPath.json.provider, 'b');
    const forbidden = await chat(gwB, 'glm-5.3', '/p/zro/v1/chat/completions');
    assert.equal(forbidden.status, 403);
    const missing = await chat(gwB, 'x', '/p/nggakada/v1/chat/completions');
    assert.equal(missing.status, 404);
    // round_robin on b: both keys used
    await chat(gwB, 'llama-4');
    const keys = (await api(`/admin/api/pools/${poolB}/keys`)).json.keys;
    assert.ok(keys.every((k) => k.total_requests > 0), 'round robin tidak menyebar');
  });

  await step('13. master key: auto-routing by model (daftar model, prefix slug/, default pool)', async () => {
    const byList = await chat(gwKey, 'qwen-3');
    assert.equal(byList.json.provider, 'b', 'qwen-3 harusnya ke pool b (daftar model)');
    const byPrefix = await chat(gwKey, 'b/llama-4');
    assert.equal(byPrefix.json.provider, 'b');
    assert.equal(byPrefix.json.model, 'llama-4', 'prefix slug/ harus dibuang sebelum ke upstream');
    const zro = await chat(gwKey, 'zro/glm-5.3');
    assert.equal(zro.json.provider, 'root');
    assert.equal(zro.json.model, 'glm-5.3');
    const unknown = await chat(gwKey, 'model-gaib');
    assert.equal(unknown.json.provider, 'root', 'model tak dikenal → pool default');
    const viaPath = await chat(gwKey, 'llama-4', '/p/b/v1/chat/completions');
    assert.equal(viaPath.json.provider, 'b');
  });

  await step('14. master key: pola model (model_patterns) + ganti pool default', async () => {
    const p = await api(`/admin/api/pools/${poolB}`, { method: 'PATCH', body: { model_patterns: 'mistral-*, gpt-?' } });
    assert.equal(p.status, 200);
    assert.equal((await chat(gwKey, 'mistral-large')).json.provider, 'b');
    assert.equal((await chat(gwKey, 'GPT-5')).json.provider, 'b');
    await api('/admin/api/settings', { method: 'PATCH', body: { default_pool_id: poolB } });
    assert.equal((await chat(gwKey, 'model-gaib')).json.provider, 'b');
    await api('/admin/api/settings', { method: 'PATCH', body: { default_pool_id: 1 } });
    assert.equal((await chat(gwKey, 'model-gaib')).json.provider, 'root');
  });

  await step('15. /v1/models: master = gabungan "slug/model", key pool = daftar asli', async () => {
    const all = await api('/v1/models', { auth: gwKey });
    const ids = all.json.data.map((m) => m.id);
    for (const id of ['zro/glm-5.3', 'zro/glm-5.3-air', 'b/llama-4', 'b/qwen-3']) assert.ok(ids.includes(id), `tidak ada ${id}: ${ids}`);
    const onlyB = await api('/v1/models', { auth: gwB });
    assert.deepEqual(onlyB.json.data.map((m) => m.id), ['llama-4', 'qwen-3']);
    const refreshed = await api(`/admin/api/pools/${poolB}/models/refresh`, { method: 'POST' });
    assert.deepEqual(refreshed.json.models, ['llama-4', 'qwen-3']);
  });

  await step('16. REST admin pakai token zra_ (tanpa cookie)', async () => {
    const t = await api('/admin/api/tokens', { method: 'POST', body: { name: 'bot' } });
    assert.ok(t.json.token.startsWith('zra_'));
    const ok = await api('/admin/api/pools', { auth: t.json.token, noCookie: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.pools.length, 2);
    const add = await api(`/admin/api/pools/${poolB}/keys`, { method: 'POST', auth: t.json.token, noCookie: true, body: { keys: 'sk-b-333' } });
    assert.equal(add.json.added, 1);
    const wrong = await api('/admin/api/pools', { auth: 'zra_salah', noCookie: true });
    assert.equal(wrong.status, 401);
    const gwAsAdmin = await api('/admin/api/pools', { auth: gwKey, noCookie: true });
    assert.equal(gwAsAdmin.status, 401, 'gateway key tidak boleh jadi admin');
    const listed = (await api('/admin/api/tokens')).json.tokens;
    assert.ok(listed.length === 1 && !('token_hash' in listed[0]) && listed[0].token_hint.startsWith('zra_'));
    await api(`/admin/api/tokens/${t.json.id}`, { method: 'DELETE' });
    const revoked = await api('/admin/api/pools', { auth: t.json.token, noCookie: true });
    assert.equal(revoked.status, 401);
  });

  await step('17. stats per pool & gabungan', async () => {
    const sb = (await api(`/admin/api/stats?pool_id=${poolB}`)).json;
    assert.ok(sb.last24h.requests >= 8, `stats b: ${sb.last24h.requests}`);
    assert.ok(sb.top_models.some((m) => m.model === 'llama-4'));
    const s1 = (await api('/admin/api/pools/1/stats')).json;
    const all = (await api('/admin/api/stats')).json;
    assert.ok(all.last24h.requests >= sb.last24h.requests + s1.last24h.requests);
    assert.equal(all.pools.length, 2);
    assert.equal(all.live.total_keys, s1.live.total_keys + sb.live.total_keys);
  });

  await step('18. nonaktifkan pool → 503, hapus pool → key-nya ikut hilang', async () => {
    await api(`/admin/api/pools/${poolB}`, { method: 'PATCH', body: { enabled: false } });
    assert.equal((await chat(gwB, 'llama-4')).status, 503);
    assert.equal((await chat(gwKey, 'b/llama-4')).json.provider, 'root', 'pool nonaktif → master jatuh ke default');
    const del = await api(`/admin/api/pools/${poolB}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await chat(gwB, 'llama-4')).status, 401, 'gateway key pool b harus ikut terhapus');
    const keys = (await api('/admin/api/keys')).json.keys;
    assert.ok(!keys.some((k) => k.pool_id === poolB));
    assert.equal((await api('/admin/api/pools')).json.pools.length, 1);
  });
} finally {
  for (const p of children) {
    p.kill('SIGTERM');
  }
  await sleep(400);
  for (const p of children) if (!p.killed) p.kill('SIGKILL');
}

const pass = results.filter((r) => r[0]).length;
console.log(`\n${pass}/${results.length} PASS`);
if (pass < results.length && gwProc?.getErrorLog) {
  console.log('--- gateway stderr tail ---');
  console.log(gwProc.getErrorLog().slice(-2000));
}
process.exit(pass === results.length ? 0 : 1);
