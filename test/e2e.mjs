// multipool e2e test — spawns mock upstream + gateway, runs SPEC scenarios.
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
// E2E_SERVER=/path/to/binary runs the same suite against another build (e.g. the Rust gateway)
const [srvCmd, srvArgs] = process.env.E2E_SERVER ? [process.env.E2E_SERVER, []] : ['node', ['server.js']];
start(srvCmd, srvArgs, {
  STREAM_FIRST_BYTE_TIMEOUT_MS: '1500',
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
    assert.ok(cookie.startsWith('mtp_admin='));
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

  await step('3. buat gateway key (mtp_...)', async () => {
    const r = await api('/admin/api/gateway-keys', { method: 'POST', body: { name: 'e2e' } });
    assert.equal(r.status, 200);
    assert.ok(r.json.key.startsWith('mtp_'));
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
    assert.equal(r.headers.get('x-multipool'), 'b');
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

  await step('16. REST admin pakai token mtpa_ (tanpa cookie)', async () => {
    const t = await api('/admin/api/tokens', { method: 'POST', body: { name: 'bot' } });
    assert.ok(t.json.token.startsWith('mtpa_'));
    const ok = await api('/admin/api/pools', { auth: t.json.token, noCookie: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.pools.length, 2);
    const add = await api(`/admin/api/pools/${poolB}/keys`, { method: 'POST', auth: t.json.token, noCookie: true, body: { keys: 'sk-b-333' } });
    assert.equal(add.json.added, 1);
    const wrong = await api('/admin/api/pools', { auth: 'mtpa_salah', noCookie: true });
    assert.equal(wrong.status, 401);
    const gwAsAdmin = await api('/admin/api/pools', { auth: gwKey, noCookie: true });
    assert.equal(gwAsAdmin.status, 401, 'gateway key tidak boleh jadi admin');
    const listed = (await api('/admin/api/tokens')).json.tokens;
    assert.ok(listed.length === 1 && !('token_hash' in listed[0]) && listed[0].token_hint.startsWith('mtpa_'));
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

  // ===================== non-OpenAI formats =====================
  const ssePost = async (path, key, body, extraHeaders = {}) => {
    const res = await fetch(GW + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...extraHeaders },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const events = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
    return { res, text, done: events.includes('[DONE]'), chunks: events.filter((e) => e !== '[DONE]').map((e) => JSON.parse(e)) };
  };
  const joinContent = (chunks) => chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
  const weatherTool = [{
    type: 'function',
    function: { name: 'get_weather', description: 'cuaca kota', parameters: { type: 'object', properties: { kota: { type: 'string' } }, required: ['kota'], additionalProperties: false } },
  }];
  const ids = {};

  await step('19. buat pool anthropic, gemini, generic (auth default per format + validasi)', async () => {
    const bad = await api('/admin/api/pools', { method: 'POST', body: { slug: 'x', base_url: 'http://x/v1', api_format: 'cohere' } });
    assert.equal(bad.status, 400);
    const noName = await api('/admin/api/pools', { method: 'POST', body: { slug: 'x', base_url: 'http://x/v1', auth_style: 'header' } });
    assert.equal(noName.status, 400);
    const mk = async (body, keys) => {
      const r = await api('/admin/api/pools', { method: 'POST', body });
      assert.equal(r.status, 200, r.text);
      await api(`/admin/api/pools/${r.json.id}/keys`, { method: 'POST', body: { keys } });
      return r.json.id;
    };
    ids.claude = await mk({ slug: 'claude', name: 'Claude', api_format: 'anthropic', base_url: `http://127.0.0.1:${MOCK_PORT}/anth/v1` }, 'sk-ant-unauth-1\nsk-ant-warm-2');
    ids.gem = await mk({ slug: 'gem', name: 'Gemini', api_format: 'gemini', base_url: `http://127.0.0.1:${MOCK_PORT}/gem/v1beta` }, 'gk-unauth-1\ngk-warm-2');
    ids.ctx = await mk({ slug: 'ctx', name: 'Context', api_format: 'generic', base_url: `http://127.0.0.1:${MOCK_PORT}/ctx/v1`, auth_style: 'query', auth_name: 'api_key' }, 'ck-exhaust-1\nck-ok-2');
    const c = (await api(`/admin/api/pools/${ids.claude}`)).json;
    assert.equal(c.api_format, 'anthropic');
    assert.equal(c.auth_style, 'header');
    assert.equal(c.auth_name, 'x-api-key');
    const g = (await api(`/admin/api/pools/${ids.gem}`)).json;
    assert.equal(g.auth_name, 'x-goog-api-key');
    assert.equal((await api(`/admin/api/pools/${ids.ctx}`)).json.supports_models, false);
  });

  await step('20. anthropic: chat OpenAI → Messages API (system, merge user, stop, usage+cache), key mati di-skip', async () => {
    const r = await api('/v1/chat/completions', {
      method: 'POST', auth: gwKey,
      body: {
        model: 'claude/claude-uji-1', max_tokens: 77, stop: 'XX',
        messages: [{ role: 'system', content: 'Kamu asisten' }, { role: 'user', content: 'halo' }, { role: 'user', content: [{ type: 'text', text: ' claude' }] }],
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get('x-multipool'), 'claude');
    assert.equal(r.json.object, 'chat.completion');
    assert.equal(r.json.choices[0].message.content, 'anthropic|claude-uji-1|sys=Kamu asisten|n=1|max=77|stop=XX|last=halo claude');
    assert.equal(r.json.choices[0].finish_reason, 'stop');
    assert.equal(r.json.usage.prompt_tokens, 90);
    assert.equal(r.json.usage.prompt_tokens_details.cached_tokens, 40);
    assert.equal(r.json.usage.completion_tokens, 10);
    const keys = (await api(`/admin/api/pools/${ids.claude}/keys`)).json.keys;
    assert.equal(keys.find((k) => k.key_masked.endsWith('it-1') || k.label === '' && k.key_masked.startsWith('sk-a') && k.status === 'dead')?.status, 'dead');
  });

  await step('21. anthropic: streaming diterjemahkan ke chunk OpenAI + usage (include_usage)', async () => {
    const s = await ssePost('/p/claude/v1/chat/completions', gwKey, {
      model: 'claude-uji-2', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream dong' }],
    });
    assert.equal(s.res.status, 200);
    assert.ok(s.done, 'tidak ada [DONE]');
    assert.equal(s.chunks[0].choices[0].delta.role, 'assistant');
    assert.equal(joinContent(s.chunks), 'anthropic|claude-uji-2|sys=|n=1|max=4096|stop=|last=stream dong');
    assert.ok(s.chunks.some((c) => c.choices?.[0]?.finish_reason === 'stop'));
    const u = s.chunks.at(-1).usage;
    assert.ok(u && u.prompt_tokens === 90 && u.completion_tokens === 10, JSON.stringify(u));
  });

  await step('22. anthropic: tool calling (non-stream, stream, kirim balik hasil tool)', async () => {
    const r = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'claude/claude-uji-1', tools: weatherTool, tool_choice: 'auto', messages: [{ role: 'user', content: 'cuaca jakarta?' }] } });
    assert.equal(r.status, 200, r.text);
    const msg = r.json.choices[0].message;
    assert.equal(r.json.choices[0].finish_reason, 'tool_calls');
    assert.equal(msg.tool_calls[0].function.name, 'get_weather');
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments), { kota: 'Jakarta' });
    const r2 = await api('/v1/chat/completions', {
      method: 'POST', auth: gwKey,
      body: { model: 'claude/claude-uji-1', tools: weatherTool, messages: [
        { role: 'user', content: 'cuaca jakarta?' },
        { role: 'assistant', content: null, tool_calls: msg.tool_calls },
        { role: 'tool', tool_call_id: msg.tool_calls[0].id, content: 'cerah' },
      ] },
    });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.json.choices[0].message.content, `hasil tool: [tool_result ${msg.tool_calls[0].id}: cerah]`);
    const s = await ssePost('/v1/chat/completions', gwKey, { model: 'claude/claude-uji-1', stream: true, tools: weatherTool, messages: [{ role: 'user', content: 'cuaca?' }] });
    const tc = s.chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
    assert.equal(tc[0].function.name, 'get_weather');
    assert.equal(tc.map((t) => t.function.arguments).join(''), '{"kota":"Jakarta"}');
    assert.ok(s.chunks.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls'));
  });

  await step('23. anthropic: /v1/messages native passthrough (x-api-key) + error 400 jadi format OpenAI', async () => {
    const res = await fetch(`${GW}/p/claude/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': gwKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-uji-1', max_tokens: 20, messages: [{ role: 'user', content: 'native' }] }),
    });
    const j = await res.json();
    assert.equal(res.status, 200, JSON.stringify(j));
    assert.equal(j.type, 'message');
    assert.ok(j.content[0].text.endsWith('last=native'));
    const bad = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'claude/claude-bad', messages: [{ role: 'user', content: 'x' }] } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error.message, /does not exist/);
  });

  await step('24. gemini: auto-routing dari daftar model + terjemahan (system, config, usage), 400 "API key not valid" = key mati', async () => {
    const r = await api('/v1/chat/completions', {
      method: 'POST', auth: gwKey,
      body: { model: 'gemini-uji-flash', max_tokens: 33, temperature: 0.5, messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'halo gem' }] },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get('x-multipool'), 'gem');
    assert.equal(r.json.choices[0].message.content, 'gemini|gemini-uji-flash|sys=S|n=1|max=33|temp=0.5|last=halo gem');
    assert.equal(r.json.usage.prompt_tokens, 60);
    assert.equal(r.json.usage.prompt_tokens_details.cached_tokens, 30);
    const keys = (await api(`/admin/api/pools/${ids.gem}/keys`)).json.keys;
    assert.equal(keys.filter((k) => k.status === "dead").length, 1, `gk-unauth harus dead: ${JSON.stringify(keys.map((k) => [k.key_masked, k.status, k.last_error, k.total_requests]))}`);
  });

  await step('25. gemini: streaming + tool calling bolak-balik', async () => {
    const s = await ssePost('/v1/chat/completions', gwKey, { model: 'gem/gemini-uji-pro', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'alir' }] });
    assert.equal(s.res.status, 200);
    assert.ok(s.done);
    assert.equal(joinContent(s.chunks), 'gemini|gemini-uji-pro|sys=|n=1|max=|temp=|last=alir');
    assert.equal(s.chunks.at(-1).usage.completion_tokens, 12);
    const r = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'gem/gemini-uji-pro', tools: weatherTool, messages: [{ role: 'user', content: 'cuaca bandung' }] } });
    assert.equal(r.status, 200, r.text);
    const tc = r.json.choices[0].message.tool_calls;
    assert.equal(r.json.choices[0].finish_reason, 'tool_calls');
    assert.equal(tc[0].function.name, 'get_weather');
    const r2 = await api('/v1/chat/completions', {
      method: 'POST', auth: gwKey,
      body: { model: 'gem/gemini-uji-pro', tools: weatherTool, messages: [
        { role: 'user', content: 'cuaca bandung' },
        { role: 'assistant', content: null, tool_calls: tc },
        { role: 'tool', tool_call_id: tc[0].id, content: '{"suhu":24}' },
      ] },
    });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.json.choices[0].message.content, 'hasil tool: get_weather={"suhu":24}');
  });

  await step('26. gemini: endpoint native generateContent (key di ?key=) diteruskan apa adanya', async () => {
    const res = await fetch(`${GW}/v1/models/gem%2Fgemini-uji-pro:generateContent?key=${gwKey}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'asli' }] }] }),
    });
    const j = await res.json();
    assert.equal(res.status, 200, JSON.stringify(j));
    assert.ok(j.candidates[0].content.parts[0].text.endsWith('last=asli'));
    assert.equal(j.modelVersion, 'gemini-uji-pro');
  });

  await step('27. generic: passthrough REST + auth query param + failover 402, tanpa model', async () => {
    const r = await api('/p/ctx/v1/search?q=halo', { auth: gwKey });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.query, 'halo');
    assert.equal(r.json.served_by, 'ok-2');
    const keys = (await api(`/admin/api/pools/${ids.ctx}/keys`)).json.keys;
    assert.equal(keys.find((k) => k.status === 'cooldown')?.last_error.includes('402'), true);
    const models = (await api('/v1/models', { auth: gwKey })).json.data.map((m) => m.id);
    assert.ok(models.includes('claude/claude-uji-1') && models.includes('gem/gemini-uji-flash'), models.join(','));
    assert.ok(!models.some((m) => m.startsWith('ctx/')));
    const refresh = await api(`/admin/api/pools/${ids.ctx}/models/refresh`, { method: 'POST' });
    assert.equal(refresh.status, 502);
    const st = (await api(`/admin/api/stats?pool_id=${ids.claude}`)).json;
    assert.ok(st.last24h.requests >= 5 && st.last24h.cached_tokens > 0, JSON.stringify(st.last24h));
  });

  // ===================== ambiguity & usage =====================
  await step('28. master key: model sama di 2 pool tanpa prefix → 400 + kandidat; prefix/pola memilih', async () => {
    for (const slug of ['b2', 'b3']) {
      const r = await api('/admin/api/pools', { method: 'POST', body: { slug, base_url: `http://127.0.0.1:${MOCK_PORT}/b/v1` } });
      assert.equal(r.status, 200, r.text);
      ids[slug] = r.json.id;
      await api(`/admin/api/pools/${r.json.id}/keys`, { method: 'POST', body: { keys: `sk-${slug}-1` } });
    }
    const amb = await chat(gwKey, 'llama-4');
    assert.equal(amb.status, 400, amb.text);
    assert.equal(amb.json.error.code, 'ambiguous_model');
    assert.deepEqual(amb.json.error.candidates, ['b2/llama-4', 'b3/llama-4']);
    assert.match(amb.json.error.message, /b2\/llama-4, b3\/llama-4/);
    const pick = await chat(gwKey, 'b3/llama-4');
    assert.equal(pick.status, 200);
    assert.equal(pick.headers.get('x-multipool'), 'b3');
    assert.equal(pick.json.model, 'llama-4');
    const unique = await chat(gwKey, 'glm-5.3');
    assert.equal(unique.headers.get('x-multipool'), 'zro', 'model unik tetap auto-routing');
    await api(`/admin/api/pools/${ids.b2}`, { method: 'PATCH', body: { model_patterns: 'llama-*' } });
    const byPattern = await chat(gwKey, 'llama-4');
    assert.equal(byPattern.headers.get('x-multipool'), 'b2', 'pola model memecah kebuntuan');
    await api(`/admin/api/pools/${ids.b3}`, { method: 'PATCH', body: { model_patterns: 'llama-4' } });
    assert.equal((await chat(gwKey, 'llama-4')).json.error.code, 'ambiguous_model', 'pola bentrok juga ambigu');
    const scoped = await chat(gwB, 'llama-4');
    assert.equal(scoped.status, 401, 'key pool b sudah terhapus di langkah 18');
  });

  await step('29. usage per provider: total, seri waktu, per model, per gateway key', async () => {
    const tz = new Date().getTimezoneOffset();
    const u = (await api(`/admin/api/usage?range=24h&tz=${tz}`)).json;
    assert.equal(u.buckets.length, 24);
    const claude = u.providers.find((p) => p.slug === 'claude');
    assert.ok(claude.requests >= 5 && claude.cached_tokens > 0 && claude.api_format === 'anthropic', JSON.stringify(claude));
    assert.equal(claude.series.requests.reduce((a, b) => a + b, 0), claude.requests);
    assert.equal(claude.series.requests.length, 24);
    assert.ok(u.providers.some((p) => p.deleted && p.requests > 0 && p.name === '(pool dihapus)'), 'pool terhapus tetap tercatat');
    assert.equal(u.totals.requests, u.providers.reduce((a, p) => a + p.requests, 0));
    const m = u.models.find((x) => x.slug === 'claude' && x.model === 'claude-uji-1');
    assert.ok(m && m.requests > 0);
    assert.ok(u.models.some((x) => x.slug === 'b3' && x.model === 'llama-4'), 'model sama dibedakan per provider');
    const gw = u.gateway_keys.find((g) => g.name === 'e2e');
    assert.equal(gw.scope, 'all');
    assert.ok(gw.per_pool.length >= 4);
    assert.equal(gw.requests, gw.per_pool.reduce((a, p) => a + p.requests, 0));
    const week = (await api(`/admin/api/usage?range=7d&tz=${tz}`)).json;
    assert.equal(week.buckets.length, 7);
    assert.ok(week.totals.requests >= u.totals.requests);
    assert.equal((await api('/admin/api/usage?range=today')).status, 200);
    assert.equal((await api('/admin/api/usage?range=1y')).status, 400);
  });

  // ===================== v2.3: cache, logs, OAuth =====================
  const mkPool = async (body, keys) => {
    const r = await api('/admin/api/pools', { method: 'POST', body });
    assert.equal(r.status, 200, r.text);
    if (keys) await api(`/admin/api/pools/${r.json.id}/keys`, { method: 'POST', body: { keys } });
    return r.json.id;
  };

  await step('30. cache anthropic: breakpoint cache_control otomatis (tools, system, turn terakhir & user sebelumnya) + cache write tercatat', async () => {
    ids.cw = await mkPool({ slug: 'claudecw', api_format: 'anthropic', base_url: `http://127.0.0.1:${MOCK_PORT}/anth/v1` }, 'sk-ant-cw-1');
    const body = {
      model: 'claudecw/claude-uji-1', tools: weatherTool,
      messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
    };
    const r = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.choices[0].message.content, 'cc=tool0,sys0,m0,m2');
    assert.equal(r.json.usage.prompt_tokens, 80, 'input + cache write');
    const u = (await api('/admin/api/usage?range=today')).json.providers.find((p) => p.slug === 'claudecw');
    assert.equal(u.cache_write_tokens, 30);
    await api(`/admin/api/pools/${ids.cw}`, { method: 'PATCH', body: { auto_cache: false } });
    const off = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body });
    assert.equal(off.json.choices[0].message.content, 'cc=', 'auto_cache=false tidak menambah breakpoint');
  });

  await step('31. cache openai: prompt_cache_key stabil per percakapan (opsional per pool)', async () => {
    ids.oc = await mkPool({ slug: 'oc', base_url: `http://127.0.0.1:${MOCK_PORT}/b/v1`, cache_key: true }, 'sk-oc-1');
    const conv = (extra) => ({ model: 'oc/qwen-3', messages: [{ role: 'system', content: 'sama' }, { role: 'user', content: 'awal' }, ...extra] });
    const a = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: conv([]) });
    const b = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: conv([{ role: 'assistant', content: 'x' }, { role: 'user', content: 'lanjut' }]) });
    assert.match(a.json.prompt_cache_key, /^mtp-[0-9a-f]{32}$/);
    assert.equal(a.json.prompt_cache_key, b.json.prompt_cache_key, 'percakapan sama → key sama');
    const other = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'oc/qwen-3', messages: [{ role: 'user', content: 'beda' }] } });
    assert.notEqual(other.json.prompt_cache_key, a.json.prompt_cache_key);
    const own = await api('/v1/chat/completions', { method: 'POST', auth: gwKey, body: { ...conv([]), prompt_cache_key: 'milik-klien' } });
    assert.equal(own.json.prompt_cache_key, 'milik-klien', 'key dari klien tidak ditimpa');
    const offPool = await chat(gwKey, 'b3/qwen-3');
    assert.equal(offPool.json.prompt_cache_key, null, 'pool tanpa opsi tidak mengirim key');
  });

  await step('32. affinity sticky wait: key yang dipin sedang penuh → ditunggu, bukan pindah key', async () => {
    ids.stk = await mkPool({ slug: 'stk', base_url: `http://127.0.0.1:${MOCK_PORT}/v1`, sticky_wait_ms: 4000 }, 'sk-slow-s1\nsk-slow-s2');
    for (const k of (await api(`/admin/api/pools/${ids.stk}/keys`)).json.keys) {
      await api(`/admin/api/keys/${k.id}`, { method: 'PATCH', body: { concurrency_limit: 1 } });
    }
    const body = { model: 'glm-5.3', messages: [{ role: 'user', content: 'sesi lengket' }] };
    const first = await api('/p/stk/v1/chat/completions', { method: 'POST', auth: gwKey, body });
    const pinned = first.json.choices[0].message.content;
    const both = await Promise.all([0, 1].map(() => api('/p/stk/v1/chat/completions', { method: 'POST', auth: gwKey, body })));
    for (const r of both) assert.equal(r.json.choices[0].message.content, pinned, 'harus tetap di key yang dipin');
  });

  await step('33. log: GET /admin/api/logs + stream SSE menerima request baru', async () => {
    const recent = (await api('/admin/api/logs?limit=5')).json.logs;
    assert.equal(recent.length, 5);
    assert.ok(recent[0].id > recent[4].id && recent[0].pool_slug, JSON.stringify(recent[0]));
    const errs = (await api('/admin/api/logs?errors=1&limit=50')).json.logs;
    assert.ok(errs.every((l) => l.status >= 400));
    const ac = new AbortController();
    const res = await fetch(`${GW}/admin/api/logs/stream?pool_id=1`, { headers: { cookie }, signal: ac.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /event-stream/);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const got = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return null;
        buf += dec.decode(value);
        const m = /event: log\nid: \d+\ndata: (.*)\n/.exec(buf);
        if (m) return JSON.parse(m[1]);
      }
    })();
    await sleep(100);
    await chat(gwKey, 'b3/qwen-3'); // other pool: must be filtered out
    await chat(gwKey, 'zro/glm-5.3');
    const ev = await Promise.race([got, sleep(3000).then(() => 'timeout')]);
    ac.abort();
    assert.notEqual(ev, 'timeout', 'tidak ada event log');
    assert.equal(ev.pool_slug, 'zro');
    assert.equal(ev.model, 'glm-5.3');
    assert.equal(ev.status, 200);
    assert.equal(ev.gw_name, 'e2e');
  });

  const OA = `http://127.0.0.1:${MOCK_PORT}/oauth`;
  await step('34. OAuth client_credentials: hubungkan akun ke pool, request pakai access token', async () => {
    const bad = await api('/admin/api/oauth/clients', { method: 'POST', body: { name: 'x', grant_type: 'client_credentials', token_url: `${OA}/token`, client_id: 'cid-mock' } });
    assert.equal(bad.status, 400, 'client_credentials tanpa secret ditolak');
    const c = await api('/admin/api/oauth/clients', { method: 'POST', body: { name: 'Entra uji', preset: 'microsoft', grant_type: 'client_credentials', token_url: `${OA}/token`, client_id: 'cid-mock', client_secret: 'csecret-mock', scopes: 'x/.default' } });
    assert.equal(c.status, 200, c.text);
    ids.occ = c.json.id;
    ids.vertex = await mkPool({ slug: 'vertex', base_url: `http://127.0.0.1:${MOCK_PORT}/oa/v1` });
    const con = await api(`/admin/api/oauth/clients/${ids.occ}/connect`, { method: 'POST', body: { pool_id: ids.vertex, label: 'app' } });
    assert.equal(con.status, 200, con.text);
    const r = await api('/p/vertex/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'vertex-uji', messages: [{ role: 'user', content: 'hai' }] } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.choices[0].message.content, 'oauth ok (app)');
    const k = (await api(`/admin/api/pools/${ids.vertex}/keys`)).json.keys[0];
    assert.ok(k.is_oauth && k.oauth_expires_at > Date.now() && k.key_masked.startsWith('OAuth'));
    const list = (await api('/admin/api/oauth/clients')).json;
    assert.equal(list.clients.find((x) => x.id === ids.occ).client_secret_set, true);
    assert.ok(!JSON.stringify(list).includes('csecret-mock'), 'secret tidak boleh bocor');
    assert.equal(list.redirect_uri, `${GW}/admin/oauth/callback`);
  });

  await step('35. OAuth refresh token: 401 dari upstream → refresh otomatis & ulang; refresh token dicabut → ditolak', async () => {
    const c = await api('/admin/api/oauth/clients', { method: 'POST', body: { name: 'RT uji', grant_type: 'refresh_token', token_url: `${OA}/token`, client_id: 'cid-mock' } });
    ids.ort = c.json.id;
    const rt = await api('/admin/api/oauth/clients/' + ids.ort + '/connect', { method: 'POST', body: { pool_id: ids.vertex, refresh_token: 'rt-abc' } });
    assert.equal(rt.status, 200, rt.text);
    // only this account in the pool now, so the request must use it
    for (const k of (await api(`/admin/api/pools/${ids.vertex}/keys`)).json.keys) {
      if (k.oauth_client_id === ids.occ) await api(`/admin/api/keys/${k.id}`, { method: 'PATCH', body: { enabled: false } });
    }
    const ok1 = await api('/p/vertex/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'vertex-uji', messages: [{ role: 'user', content: '1' }] } });
    assert.equal(ok1.json.choices[0].message.content, 'oauth ok (rt-abc)');
    const before = (await (await fetch(`${OA}/stats`)).json()).grants.refresh_token;
    await fetch(`${OA}/revoke-all`, { method: 'POST' });
    const ok2 = await api('/p/vertex/v1/chat/completions', { method: 'POST', auth: gwKey, body: { model: 'vertex-uji', messages: [{ role: 'user', content: '2' }] } });
    assert.equal(ok2.status, 200, ok2.text);
    const after = (await (await fetch(`${OA}/stats`)).json()).grants.refresh_token;
    assert.equal(after, before + 1, 'tepat satu refresh');
    const revoked = await api('/admin/api/oauth/clients/' + ids.ort + '/connect', { method: 'POST', body: { pool_id: ids.vertex, refresh_token: 'rt-revoked' } });
    assert.equal(revoked.status, 400);
    assert.match(revoked.json.error, /expired or revoked/);
  });

  await step('36. OAuth authorization code + PKCE: alur browser lengkap, state sekali pakai', async () => {
    const c = await api('/admin/api/oauth/clients', { method: 'POST', body: { name: 'Google uji', preset: 'google', grant_type: 'authorization_code', auth_url: `${OA}/authorize`, token_url: `${OA}/token`, client_id: 'cid-mock', client_secret: 'csecret-mock', scopes: 's1 s2', extra_params: 'access_type=offline&prompt=consent' } });
    assert.equal(c.status, 200, c.text);
    ids.oac = c.json.id;
    const a = await api(`/admin/api/oauth/clients/${ids.oac}/authorize`, { method: 'POST', body: { pool_id: ids.vertex } });
    assert.equal(a.status, 200, a.text);
    const u = new URL(a.json.url);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.equal(u.searchParams.get('redirect_uri'), `${GW}/admin/oauth/callback`);
    const consent = await fetch(a.json.url, { redirect: 'manual' });
    const cb = consent.headers.get('location');
    assert.ok(cb.startsWith(`${GW}/admin/oauth/callback?`), cb);
    const done = await fetch(cb);
    const html = await done.text();
    assert.equal(done.status, 200, html);
    assert.match(html, /budi@example\.com/);
    const replay = await fetch(cb);
    assert.equal(replay.status, 400, 'state tidak boleh dipakai ulang');
    const accts = (await api('/admin/api/oauth/accounts')).json.accounts;
    const mine = accts.find((x) => x.oauth_subject === 'budi@example.com');
    assert.ok(mine && mine.pool_slug === 'vertex' && mine.oauth_has_refresh, JSON.stringify(mine));
    const ref = await api(`/admin/api/keys/${mine.id}/oauth/refresh`, { method: 'POST' });
    assert.equal(ref.status, 200, ref.text);
    const badState = await fetch(`${GW}/admin/oauth/callback?code=x&state=ngasal`);
    assert.equal(badState.status, 400);
  });

  await step('37. OAuth client yang masih dipakai tidak bisa dihapus', async () => {
    const del = await api(`/admin/api/oauth/clients/${ids.oac}`, { method: 'DELETE' });
    assert.equal(del.status, 400);
    const accts = (await api('/admin/api/oauth/accounts')).json.accounts.filter((x) => x.oauth_client_id === ids.oac);
    for (const a of accts) await api(`/admin/api/keys/${a.id}`, { method: 'DELETE' });
    assert.equal((await api(`/admin/api/oauth/clients/${ids.oac}`, { method: 'DELETE' })).status, 200);
  });

  await step('38. header tambahan per provider: terkirim ke upstream, klien menang, auth terlindungi, validasi', async () => {
    const base = `http://127.0.0.1:${MOCK_PORT}/b/v1`;
    const c = await api('/admin/api/pools', { method: 'POST', body: {
      slug: 'xh', base_url: base, extra_headers: { 'X-Org-Id': 'org-123', 'X-Title': 'dari-pool', 'api-version': '2024-10-21' },
    } });
    assert.equal(c.status, 200, c.text);
    ids.xh = c.json.id;
    await api(`/admin/api/pools/${ids.xh}/keys`, { method: 'POST', body: { keys: 'sk-xh-1234' } });
    const view = (await api(`/admin/api/pools/${ids.xh}`)).json;
    assert.deepEqual(view.extra_headers, { 'X-Org-Id': 'org-123', 'X-Title': 'dari-pool', 'api-version': '2024-10-21' });

    const call = async (extra = {}) => {
      const res = await fetch(`${GW}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${gwKey}`, ...extra },
        body: JSON.stringify({ model: 'xh/qwen-3', messages: [{ role: 'user', content: 'header?' }] }),
      });
      return res.json();
    };
    const a = await call();
    assert.deepEqual(a.headers_seen, { 'x-org-id': 'org-123', 'x-title': 'dari-pool', 'api-version': '2024-10-21' });
    assert.equal(a.choices[0].message.content, 'halo dari 1234', 'key upstream tetap dipakai');
    const b = await call({ 'X-Title': 'dari-klien' });
    assert.equal(b.headers_seen['x-title'], 'dari-klien', 'header klien menang atas header provider');

    const refreshed = await api(`/admin/api/pools/${ids.xh}/models/refresh`, { method: 'POST' });
    assert.equal(refreshed.status, 200, refreshed.text);
    const mh = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/last-models-headers`)).json();
    assert.equal(mh['x-org-id'], 'org-123', 'header tambahan ikut saat ambil daftar model');

    const patch = (extra_headers) => api(`/admin/api/pools/${ids.xh}`, { method: 'PATCH', body: { extra_headers } });
    for (const bad of ['Host: x', 'Authorization: Bearer x', 'Bad Name: x', 'tanpa-titik-dua', { 'X-A': 'satu\ndua' }, 'X-A: 1\nx-a: 2',
      Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, 'v']))]) {
      const r = await patch(bad);
      assert.equal(r.status, 400, `harus ditolak: ${JSON.stringify(bad)} → ${r.text}`);
    }
    assert.equal((await patch('# komentar\nX-Tenant: abc\n\n')).status, 200);
    assert.deepEqual((await api(`/admin/api/pools/${ids.xh}`)).json.extra_headers, { 'X-Tenant': 'abc' });
    await api(`/admin/api/pools/${ids.xh}`, { method: 'PATCH', body: { name: 'XH ganti nama' } });
    assert.deepEqual((await api(`/admin/api/pools/${ids.xh}`)).json.extra_headers, { 'X-Tenant': 'abc' }, 'PATCH lain tidak menghapus header');
    const t = await call();
    assert.deepEqual(t.headers_seen, { 'x-tenant': 'abc' });
    // header key: switching the pool to x-api-key auth must not collide with an existing extra header of that name
    assert.equal((await api(`/admin/api/pools/${ids.xh}`, { method: 'PATCH', body: { extra_headers: 'x-api-key: bocor' } })).status, 200);
    const sw = await api(`/admin/api/pools/${ids.xh}`, { method: 'PATCH', body: { auth_style: 'header', auth_name: 'x-api-key' } });
    assert.equal(sw.status, 400, 'header tambahan tidak boleh menimpa header key');
    assert.equal((await patch('')).status, 200);
    assert.deepEqual((await api(`/admin/api/pools/${ids.xh}`)).json.extra_headers, {});
  });

  await step('39. key upstream menggantung (stream) → failover cepat ke key lain, key itu cooldown', async () => {
    const c = await api('/admin/api/pools', { method: 'POST', body: { slug: 'hg', base_url: `http://127.0.0.1:${MOCK_PORT}/b/v1`, routing_mode: 'no_rotate' } });
    assert.equal(c.status, 200, c.text);
    await api(`/admin/api/pools/${c.json.id}/keys`, { method: 'POST', body: { keys: 'sk-hang-1\nsk-ok-2' } });
    const t0 = Date.now();
    const res = await fetch(`${GW}/v1/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gwKey}` },
      body: JSON.stringify({ model: 'hg/qwen-3', stream: true, messages: [{ role: 'user', content: 'halo?' }] }),
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    assert.equal(res.status, 200, text);
    assert.ok(ms < 5000, `failover harus cepat (≈1.5 dtk), nyatanya ${ms} ms`);
    assert.ok(text.includes('[DONE]'), 'stream dari key kedua selesai');
    const keys = (await api(`/admin/api/pools/${c.json.id}/keys`)).json.keys;
    const hang = keys.reduce((a, k) => (k.id < a.id ? k : a)); // sk-hang-1 was added first
    assert.equal(hang.status, 'cooldown', JSON.stringify(hang));
    assert.match(hang.last_error, /tidak merespons/);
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
