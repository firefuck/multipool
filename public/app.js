'use strict';
/* zro-pool admin dashboard (multi-pool) — vanilla JS, zero dependency, ES2022. UI: Bahasa Indonesia. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  user: null,
  section: 'ringkasan',
  stats: null, // global stats (+ pools)
  pools: [],
  selectedPoolId: null, // number | 'new'
  poolStats: null,
  keys: [],
  gatewayKeys: [],
  tokens: [],
  settings: null,
  ep: { gwId: null, pool: 'auto' },
};

// [id, label, base_url, api_format, auth_style, auth_name]
const PRESETS = [
  ['custom', 'Custom…', '', 'openai', 'bearer', ''],
  ['zro', 'Zro (moonmath)', 'https://zro.moonmath.ai/v1', 'openai', 'bearer', ''],
  ['openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai', 'bearer', ''],
  ['groq', 'Groq', 'https://api.groq.com/openai/v1', 'openai', 'bearer', ''],
  ['openai', 'OpenAI', 'https://api.openai.com/v1', 'openai', 'bearer', ''],
  ['deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', 'openai', 'bearer', ''],
  ['mistral', 'Mistral', 'https://api.mistral.ai/v1', 'openai', 'bearer', ''],
  ['together', 'Together AI', 'https://api.together.xyz/v1', 'openai', 'bearer', ''],
  ['cerebras', 'Cerebras', 'https://api.cerebras.ai/v1', 'openai', 'bearer', ''],
  ['fireworks', 'Fireworks', 'https://api.fireworks.ai/inference/v1', 'openai', 'bearer', ''],
  ['anthropic', 'Anthropic Claude (native)', 'https://api.anthropic.com/v1', 'anthropic', 'header', 'x-api-key'],
  ['gemini', 'Google Gemini (native)', 'https://generativelanguage.googleapis.com/v1beta', 'gemini', 'header', 'x-goog-api-key'],
  ['gemini-oai', 'Google Gemini (OpenAI-compat)', 'https://generativelanguage.googleapis.com/v1beta/openai', 'openai', 'bearer', ''],
  ['context', 'Context.dev (search & scrape)', 'https://api.context.dev/v1', 'generic', 'bearer', ''],
];

const FORMATS = {
  openai: ['OpenAI-compatible', 'Semua request diteruskan apa adanya.'],
  anthropic: ['Anthropic (Messages API)', 'Klien OpenAI (/chat/completions) diterjemahkan otomatis ke /messages, termasuk streaming & tool calling. /messages native juga bisa.'],
  gemini: ['Google Gemini (native)', 'Klien OpenAI (/chat/completions) diterjemahkan otomatis ke generateContent, termasuk streaming & tool calling. Endpoint native juga bisa.'],
  generic: ['Generic REST (non-LLM)', 'Passthrough murni dengan rotasi & failover key, mis. API search/scrape. Tanpa daftar model; akses via /p/{slug}/v1/... atau prefix.'],
};
const FORMAT_AUTH = {
  openai: ['bearer', ''], anthropic: ['header', 'x-api-key'], gemini: ['header', 'x-goog-api-key'], generic: ['bearer', ''],
};

const ROUTING_DESC = {
  affinity: 'Cache-Affinity — sesi nempel di satu key agar prompt cache panas (cache per-akun).',
  no_rotate: 'No-Rotate — pakai key utama, failover kalau error.',
  round_robin: 'Round-Robin — putar merata semua key.',
};

const API_REF = [
  ['GET', '/admin/api/pools', 'Daftar pool + statistik 24 jam & live'],
  ['POST', '/admin/api/pools', 'Buat pool {slug, name, base_url, api_format: openai|anthropic|gemini|generic, auth_style: bearer|header|query, auth_name, routing_mode, queue_timeout_ms, failback, model_patterns}'],
  ['GET', '/admin/api/pools/:id', 'Detail satu pool'],
  ['PATCH', '/admin/api/pools/:id', 'Ubah pool (field sama seperti POST, + enabled)'],
  ['DELETE', '/admin/api/pools/:id', 'Hapus pool beserta key-nya'],
  ['POST', '/admin/api/pools/:id/models/refresh', 'Ambil ulang daftar model dari upstream'],
  ['GET', '/admin/api/pools/:id/stats', 'Statistik satu pool'],
  ['GET', '/admin/api/pools/:id/keys', 'Key upstream di pool'],
  ['POST', '/admin/api/pools/:id/keys', 'Bulk add key {keys: "k1\\nk2", label}'],
  ['GET', '/admin/api/keys?pool_id=', 'Semua key upstream (opsional filter pool)'],
  ['PATCH', '/admin/api/keys/:id', 'Ubah key {enabled, concurrency_limit, label}'],
  ['POST', '/admin/api/keys/:id/reset', 'Reset key ke aktif'],
  ['DELETE', '/admin/api/keys/:id', 'Hapus key'],
  ['GET', '/admin/api/gateway-keys', 'Daftar gateway key'],
  ['POST', '/admin/api/gateway-keys', 'Buat gateway key {name, pool_id} — pool_id null = master'],
  ['PATCH', '/admin/api/gateway-keys/:id', 'Ubah {name, enabled, pool_id}'],
  ['DELETE', '/admin/api/gateway-keys/:id', 'Hapus gateway key'],
  ['GET', '/admin/api/stats?pool_id=', 'Statistik gabungan (atau satu pool)'],
  ['GET / PATCH', '/admin/api/settings', 'Pengaturan global {default_pool_id}'],
  ['GET / POST', '/admin/api/tokens', 'Daftar / buat token admin'],
  ['DELETE', '/admin/api/tokens/:id', 'Cabut token admin'],
];

/* ================= helpers ================= */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

const nfInt = new Intl.NumberFormat('id-ID');
const nfCompact = new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 });
const nfPct = new Intl.NumberFormat('id-ID', { style: 'percent', maximumFractionDigits: 1 });

const fmtInt = (n) => nfInt.format(Number(n) || 0);
const fmtCompact = (n) => nfCompact.format(Number(n) || 0);
const fmtPct = (x) => nfPct.format(Number(x) || 0);
const fmtTime = (ts) =>
  ts ? new Date(ts).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const trunc = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };

function busy(form, on) {
  const btn = form.querySelector('button[type="submit"]');
  if (btn) btn.disabled = on;
}

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

const poolById = (id) => state.pools.find((p) => p.id === Number(id)) || null;
const currentPool = () => (typeof state.selectedPoolId === 'number' ? poolById(state.selectedPoolId) : null);

/* ================= API ================= */

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`/admin/api${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Tidak dapat terhubung ke server');
  }
  let data = null;
  try { data = await res.json(); } catch { /* body kosong */ }
  if (res.status === 401 && path !== '/login') {
    if (state.user) toast('Sesi berakhir, silakan login lagi', 'err');
    state.user = null;
    showLogin();
    throw new ApiError(401, data?.error || 'belum login');
  }
  if (!res.ok) throw new ApiError(res.status, data?.error || `HTTP ${res.status}`);
  return data;
}

function handleErr(e) {
  if (e instanceof ApiError && e.status === 401) return; // sudah ditangani api()
  toast(e?.message || 'Terjadi kesalahan', 'err');
}

/* ================= toast & clipboard ================= */

function toast(msg, type = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 350);
  }, 3500);
}

async function copyText(btn, text) {
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    // fallback untuk konteks non-secure / clipboard API tidak tersedia
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
  }
  if (ok) flashBtn(btn);
  else toast('Gagal menyalin ke clipboard', 'err');
}

function flashBtn(btn, msg = 'Tersalin!') {
  if (btn.dataset.origText == null) {
    btn.dataset.origText = btn.textContent;
    btn.textContent = msg;
    btn.classList.add('ok-flash');
    setTimeout(() => {
      btn.textContent = btn.dataset.origText;
      delete btn.dataset.origText;
      btn.classList.remove('ok-flash');
    }, 1500);
  }
}

/* konfirmasi dua langkah (tanpa dialog native) */
function armDelete(btn, fn, label = 'Yakin?') {
  if (btn.dataset.armed === '1') {
    delete btn.dataset.armed;
    btn.textContent = btn.dataset.armText;
    btn.classList.remove('armed');
    fn();
    return;
  }
  btn.dataset.armed = '1';
  btn.dataset.armText = btn.textContent;
  btn.textContent = label;
  btn.classList.add('armed');
  setTimeout(() => {
    if (btn.dataset.armed === '1') {
      delete btn.dataset.armed;
      btn.textContent = btn.dataset.armText;
      btn.classList.remove('armed');
    }
  }, 3000);
}

/* ================= views & navigasi ================= */

function show(el, on) {
  el.classList.toggle('hidden', !on);
}

function showLogin() {
  show($('#view-app'), false);
  show($('#view-login'), true);
  $('#login-err').classList.add('hidden');
  $('#login-pass').value = '';
  $('#login-user').focus();
}

function showApp() {
  show($('#view-login'), false);
  show($('#view-app'), true);
  $('#user-chip').textContent = state.user || '';
  setSection(state.section || 'ringkasan', false);
}

function setSection(name, fetch = true) {
  state.section = name;
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.section === name));
  $$('.section').forEach((s) => { s.hidden = s.dataset.name !== name; });
  if (!state.user || !fetch) return;
  if (name === 'ringkasan') refreshOverview();
  else if (name === 'pools') loadPools().then(() => renderPoolSection(true));
  else if (name === 'gateway') loadGateway();
  else if (name === 'api') { loadGateway(); loadTokens(); }
  else if (name === 'settings') loadSettings();
}

/* ================= status helpers ================= */

function keyPills(live) {
  const pills = [
    ['green', `${fmtInt(live.active_keys)} aktif`],
    ['orange', `${fmtInt(live.cooldown_keys)} cooldown`],
    ['red', `${fmtInt(live.dead_keys)} dead`],
  ];
  return pills.map(([c, t]) => `<span class="pill"><span class="dot ${c}"></span>${t}</span>`).join('');
}

function poolBadges(p) {
  return [
    p.enabled ? '<span class="badge green">aktif</span>' : '<span class="badge gray">nonaktif</span>',
    p.api_format && p.api_format !== 'openai' ? `<span class="badge violet">${esc(p.api_format)}</span>` : '',
    p.is_default ? '<span class="badge blue">default</span>' : '',
  ].join(' ');
}

/* ================= Ringkasan ================= */

async function refreshOverview() {
  try {
    state.stats = await api('/stats');
    state.pools = state.stats.pools ?? [];
    renderStats();
    renderPoolGrid();
    renderPoolTabs();
    fillPoolSelects();
  } catch (e) {
    handleErr(e);
  }
}

function renderStats() {
  const s = state.stats;
  if (!s) return;
  const l = s.last24h ?? {};
  const live = s.live ?? {};

  $('#stat-req').textContent = fmtInt(l.requests);
  $('#stat-req-sub').textContent = `${fmtInt(l.errors)} error`;
  $('#stat-tok-in').textContent = fmtCompact(l.input_tokens);
  $('#stat-tok-in-sub').textContent = `${fmtInt(l.input_tokens)} token`;
  $('#stat-tok-out').textContent = fmtCompact(l.output_tokens);
  $('#stat-tok-out-sub').textContent = `${fmtInt(l.output_tokens)} token`;
  $('#stat-cache').textContent = fmtPct(s.cache_hit_rate_24h);
  $('#stat-cache-sub').textContent = `${fmtCompact(l.cached_tokens)} token dari cache`;
  $('#stat-keys').innerHTML = keyPills(live);
  $('#stat-keys-sub').textContent = `${fmtInt(live.total_keys)} key di ${fmtInt(state.pools.length)} pool`
    + (live.paused_keys ? ` · ${fmtInt(live.paused_keys)} dijeda` : '');
  $('#stat-live').textContent = `${fmtInt(live.inflight)} / ${fmtInt(live.queued)}`;

  renderTopModels($('#top-models'), s.top_models);
  drawChart($('#chart'), s.hourly ?? []);
}

function renderTopModels(el, list) {
  const tm = (list ?? []).slice(0, 8);
  el.innerHTML = tm.length
    ? `<div class="table-scroll"><table class="tbl">
        <thead><tr><th>Model</th><th>Requests</th><th>Token</th></tr></thead>
        <tbody>${tm.map((m) => `<tr>
          <td class="mono">${esc(m.model) || '—'}</td>
          <td>${fmtInt(m.requests)}</td>
          <td>${fmtCompact(m.tokens)}</td></tr>`).join('')}
        </tbody></table></div>`
    : '<div class="empty">Belum ada data model 24 jam terakhir.</div>';
}

function renderPoolGrid() {
  const wrap = $('#pool-grid');
  $('#pool-count').textContent = `${state.pools.length} pool`;
  if (!state.pools.length) {
    wrap.innerHTML = '<div class="empty">Belum ada pool. Klik <b>+ Pool Baru</b> untuk mulai.</div>';
    return;
  }
  wrap.innerHTML = state.pools.map((p) => {
    const l = p.last24h ?? {};
    return `<button type="button" class="pool-card ${p.enabled ? '' : 'disabled'}" data-action="open-pool" data-id="${p.id}">
      <div class="pool-card-head">
        <span class="pool-card-name">${esc(p.name)}</span>
        <span>${poolBadges(p)}</span>
      </div>
      <div class="muted small mono">/${esc(p.slug)} · ${esc(hostOf(p.base_url))}</div>
      <div class="stat-pills">${keyPills(p.live)}</div>
      <div class="pool-card-stats">
        <div><span class="muted small">Req 24j</span><b>${fmtInt(l.requests)}</b></div>
        <div><span class="muted small">Token</span><b>${fmtCompact((l.input_tokens || 0) + (l.output_tokens || 0))}</b></div>
        <div><span class="muted small">Cache</span><b>${fmtPct(p.cache_hit_rate_24h)}</b></div>
        <div><span class="muted small">Live</span><b>${fmtInt(p.live.inflight)}/${fmtInt(p.live.queued)}</b></div>
      </div>
      ${l.errors ? `<div class="small err-text">${fmtInt(l.errors)} error 24 jam</div>` : ''}
    </button>`;
  }).join('');
}

const CHART_FONT = '11px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

function drawChart(canvas, hourly) {
  if (!canvas || !canvas.offsetParent) return; // tersembunyi
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(120, canvas.clientWidth || 600);
  const h = Math.max(80, canvas.clientHeight || 240);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const padL = 46;
  const padR = 6;
  const padT = 8;
  const padB = 22;
  const iw = w - padL - padR;
  const ih = h - padT - padB;
  const vals = hourly.map((b) => Number(b.requests) || 0);
  const max = Math.max(1, ...vals);
  const steps = 4;

  ctx.font = CHART_FONT;
  for (let i = 0; i <= steps; i++) {
    const y = padT + ih - (ih * i) / steps;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillStyle = 'rgba(139, 152, 173, 0.9)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(nfCompact.format(Math.round((max * i) / steps)), padL - 6, y);
  }

  if (!vals.length) {
    ctx.fillStyle = 'rgba(139, 152, 173, 0.9)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Belum ada data', padL + iw / 2, padT + ih / 2);
    return;
  }

  const n = vals.length;
  const bw = iw / n;
  const now = Date.now();
  const labelEvery = Math.max(1, Math.ceil(n / 6));
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    const bh = v > 0 ? Math.max(2, (v / max) * ih) : 0;
    const x = padL + i * bw;
    const y = padT + ih - bh;
    const bucketEnd = new Date(hourly[i].hour).getTime() + 3600000;
    ctx.fillStyle = bucketEnd > now ? 'rgba(96, 165, 250, 0.95)' : 'rgba(96, 165, 250, 0.5)';
    ctx.fillRect(x + 1, y, Math.max(1, bw - 2), bh);
    if (i % labelEvery === 0) {
      const d = new Date(hourly[i].hour);
      ctx.fillStyle = 'rgba(139, 152, 173, 0.9)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${String(d.getHours()).padStart(2, '0')}:00`, x + bw / 2, padT + ih + 5);
    }
  }
}

/* ================= Pool ================= */

async function loadPools() {
  try {
    const { pools } = await api('/pools');
    state.pools = pools;
    renderPoolTabs();
    renderPoolGrid();
    fillPoolSelects();
  } catch (e) {
    handleErr(e);
  }
}

function renderPoolTabs() {
  const sel = state.selectedPoolId;
  $('#pool-tabs').innerHTML = state.pools.map((p) => `
    <button type="button" role="tab" class="pool-tab ${sel === p.id ? 'active' : ''} ${p.enabled ? '' : 'off'}"
      aria-selected="${sel === p.id}" data-action="open-pool" data-id="${p.id}">
      <span class="dot ${!p.enabled ? 'gray' : p.live.active_keys ? 'green' : p.live.total_keys ? 'orange' : 'red'}"></span>
      ${esc(p.name)}<span class="muted small">${fmtInt(p.live.total_keys)}</span>
    </button>`).join('')
    + `<button type="button" role="tab" class="pool-tab new ${sel === 'new' ? 'active' : ''}" data-action="pool-new">+ Pool Baru</button>`;
}

function fillPoolSelects() {
  const opts = state.pools.map((p) => `<option value="${p.id}">${esc(p.name)} (/${esc(p.slug)})</option>`).join('');
  const keep = (el, html, fallback) => {
    const v = el.value;
    el.innerHTML = html;
    el.value = [...el.options].some((o) => o.value === v) ? v : fallback;
  };
  keep($('#gw-scope'), `<option value="">Semua pool (master)</option>${opts}`, '');
  keep($('#set-default-pool'), `<option value="">— tidak ada —</option>${opts}`, String(state.settings?.default_pool_id ?? ''));
  keep($('#ep-pool-select'),
    `<option value="auto">/v1 — auto-routing / sesuai key</option>${state.pools.map((p) => `<option value="${p.id}">/p/${esc(p.slug)}/v1 — ${esc(p.name)}</option>`).join('')}`,
    'auto');
}

function renderPoolSection(fetchDetail = false) {
  if (state.selectedPoolId == null || (typeof state.selectedPoolId === 'number' && !poolById(state.selectedPoolId))) {
    const saved = Number(store.get('zrp_pool'));
    state.selectedPoolId = poolById(saved) ? saved : state.pools[0]?.id ?? 'new';
  }
  renderPoolTabs();
  const isNew = state.selectedPoolId === 'new';
  $('#pool-new').hidden = !isNew;
  $('#pool-detail').hidden = isNew;
  if (isNew) return;
  renderPoolHeader();
  fillPoolForm();
  if (fetchDetail) loadPoolDetail();
}

function selectPool(id) {
  state.selectedPoolId = id === 'new' ? 'new' : Number(id);
  if (id !== 'new') store.set('zrp_pool', String(id));
  state.keys = [];
  state.poolStats = null;
  $('#keys-tbody').innerHTML = '<tr><td colspan="8" class="empty">Memuat…</td></tr>';
  if (state.section !== 'pools') setSection('pools', false);
  renderPoolSection(true);
  if (id === 'new') initNewPoolForm();
}

function renderPoolHeader() {
  const p = currentPool();
  if (!p) return;
  $('#pd-name').textContent = p.name;
  $('#pd-badges').innerHTML = poolBadges(p);
  $('#pd-sub').textContent = `/p/${p.slug}/v1 → ${p.base_url}`;
  $('#pd-default-btn').hidden = p.is_default;
  $('#pd-toggle-btn').textContent = p.enabled ? 'Nonaktifkan' : 'Aktifkan';
  $('#pd-models-btn').hidden = !p.supports_models;
  renderModels(p);
}

function renderModels(p) {
  if (!p.supports_models) {
    $('#pd-models-count').textContent = '';
    $('#pd-models').innerHTML = `<div class="empty">Pool generic tidak memakai daftar model. Panggil lewat <span class="mono">/p/${esc(p.slug)}/v1/&lt;path&gt;</span>.</div>`;
    $('#pd-models-at').textContent = '';
    return;
  }
  const list = p.models ?? [];
  $('#pd-models-count').textContent = `${list.length} model`;
  $('#pd-models').innerHTML = list.length
    ? list.slice(0, 300).map((m) => `<button type="button" class="model-chip mono" data-action="copy-model" data-model="${esc(`${p.slug}/${m}`)}" title="Salin ${esc(`${p.slug}/${m}`)}">${esc(m)}</button>`).join('')
      + (list.length > 300 ? `<span class="muted small">+${fmtInt(list.length - 300)} lagi</span>` : '')
    : '<div class="empty">Belum ada daftar model. Klik "Ambil dari Upstream".</div>';
  $('#pd-models-at').textContent = p.models_cached_at ? `Diperbarui ${fmtTime(p.models_cached_at)} · klik model untuk salin "slug/model"` : '';
}

function fillPoolForm() {
  const p = currentPool();
  if (!p) return;
  $('#pf-slug').value = p.slug;
  $('#pf-name').value = p.name;
  $('#pf-base').value = p.base_url;
  $('#pf-format').value = p.api_format || 'openai';
  $('#pf-format-desc').textContent = FORMATS[p.api_format || 'openai']?.[1] ?? '';
  $('#pf-auth').value = p.auth_style === 'x-api-key' ? 'header' : p.auth_style;
  $('#pf-auth-name').value = p.auth_style === 'x-api-key' ? 'x-api-key' : p.auth_name || '';
  syncAuthName('pf');
  $('#pf-timeout').value = String(p.queue_timeout_ms / 1000);
  $('#pf-routing').value = p.routing_mode;
  $('#routing-desc').textContent = ROUTING_DESC[p.routing_mode] ?? '';
  $('#pf-failback').checked = !!p.failback;
  $('#pf-patterns').value = p.model_patterns;
}

async function loadPoolDetail() {
  const id = state.selectedPoolId;
  if (typeof id !== 'number') return;
  try {
    const [stats, { keys }] = await Promise.all([api(`/pools/${id}/stats`), api(`/pools/${id}/keys`)]);
    if (state.selectedPoolId !== id) return; // user pindah pool
    state.poolStats = stats;
    state.keys = keys;
    renderPoolStats();
    const tbody = $('#keys-tbody');
    const focused = tbody.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    if (focused) $('#keys-count').textContent = `${keys.length} key`; // jangan ganggu input yang sedang diedit
    else renderKeys();
  } catch (e) {
    handleErr(e);
  }
}

function renderPoolStats() {
  const s = state.poolStats;
  if (!s) return;
  const l = s.last24h ?? {};
  const live = s.live ?? {};
  $('#pd-req').textContent = fmtInt(l.requests);
  $('#pd-req-sub').textContent = `${fmtInt(l.errors)} error · hari ini ${fmtInt(s.today?.requests)}`;
  $('#pd-tok').textContent = `${fmtCompact(l.input_tokens)} / ${fmtCompact(l.output_tokens)}`;
  $('#pd-tok-sub').textContent = `total ${fmtCompact((s.totals?.input_tokens || 0) + (s.totals?.output_tokens || 0))} token`;
  $('#pd-cache').textContent = fmtPct(s.cache_hit_rate_24h);
  $('#pd-cache-sub').textContent = `${fmtCompact(l.cached_tokens)} token dari cache`;
  $('#pd-keys').innerHTML = keyPills(live);
  $('#pd-live').textContent = `${fmtInt(live.inflight)} inflight / ${fmtInt(live.queued)} antre`;
  drawChart($('#pd-chart'), s.hourly ?? []);
}

function statusBadge(k) {
  if (k.status === 'cooldown') {
    const until = Date.now() + (Number(k.cooldown_remaining_ms) || 0);
    const secs = Math.max(0, Math.ceil((Number(k.cooldown_remaining_ms) || 0) / 1000));
    return `<span class="badge orange" data-cd="${until}">cooldown&nbsp;<span class="cd-s">${secs}</span>s</span>`;
  }
  if (k.status === 'dead') return '<span class="badge red">dead</span>';
  if (k.status === 'paused') return '<span class="badge gray">dijeda</span>';
  return '<span class="badge green">aktif</span>';
}

function renderKeys() {
  const tbody = $('#keys-tbody');
  $('#keys-count').textContent = `${state.keys.length} key`;
  if (!state.keys.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">Belum ada key upstream di pool ini. Tambahkan lewat form di bawah.</td></tr>';
    return;
  }
  tbody.innerHTML = state.keys.map((k) => {
    const err = k.last_error
      ? `<span class="err-text" title="${esc(k.last_error)} (${fmtInt(k.error_count)} error)">${esc(trunc(k.last_error, 26))}</span>`
      : '<span class="muted">—</span>';
    return `<tr data-id="${k.id}">
      <td><div class="key-cell">
        <span class="mono">${esc(k.key_masked)}</span>
        ${k.label ? `<span class="label-chip" title="${esc(k.label)}">${esc(k.label)}</span>` : ''}
      </div></td>
      <td>${statusBadge(k)}</td>
      <td class="conc-cell"><span class="inflight">${fmtInt(k.inflight)}</span> /
        <input class="conc-input" type="number" min="1" max="100" step="1"
          value="${k.concurrency_limit}" data-prev="${k.concurrency_limit}" data-id="${k.id}"
          title="Concurrency limit (1–100), ubah lalu tekan Enter">
      </td>
      <td>${fmtPct(k.cache_hit_rate)}</td>
      <td>${fmtInt(k.total_requests)}</td>
      <td class="mono small" title="input / output / cached">
        ${fmtCompact(k.total_input_tokens)} / ${fmtCompact(k.total_output_tokens)} / ${fmtCompact(k.total_cached_tokens)}
      </td>
      <td class="small">${err}</td>
      <td class="actions">
        <button class="btn tiny" type="button" data-action="toggle-key" data-id="${k.id}" data-enabled="${k.enabled ? 1 : 0}">${k.enabled ? 'Jeda' : 'Lanjut'}</button>
        <button class="btn tiny" type="button" data-action="reset-key" data-id="${k.id}">Reset</button>
        <button class="btn tiny danger" type="button" data-action="del-key" data-id="${k.id}">Hapus</button>
      </td>
    </tr>`;
  }).join('');
}

async function keyAction(path, opts, msg) {
  try {
    await api(path, opts);
    toast(msg);
    await Promise.all([loadPoolDetail(), loadPools()]);
    renderPoolHeader();
  } catch (e) {
    handleErr(e);
  }
}

async function poolPatch(body, msg) {
  const p = currentPool();
  if (!p) return;
  try {
    await api(`/pools/${p.id}`, { method: 'PATCH', body });
    toast(msg);
    await loadPools();
    renderPoolSection(false);
  } catch (e) {
    handleErr(e);
  }
}

function initNewPoolForm() {
  const sel = $('#pn-preset');
  if (!sel.options.length) {
    sel.innerHTML = PRESETS.map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join('');
  }
  applyFormat('pn', $('#pn-format').value || 'openai', false);
  $('#pn-err').classList.add('hidden');
  $('#pn-slug').focus();
}

function fillFormatSelects() {
  const html = Object.entries(FORMATS).map(([k, [label]]) => `<option value="${k}">${esc(label)}</option>`).join('');
  for (const id of ['#pn-format', '#pf-format']) if (!$(id).options.length) $(id).innerHTML = html;
}

/** Show the header/param name input only when the auth style needs one. */
function syncAuthName(prefix) {
  const style = $(`#${prefix}-auth`).value;
  const input = $(`#${prefix}-auth-name`);
  input.hidden = style === 'bearer';
  input.placeholder = style === 'query' ? 'key' : 'x-api-key';
}

function applyFormat(prefix, fmt, setAuth = true) {
  $(`#${prefix}-format`).value = fmt;
  $(`#${prefix}-format-desc`).textContent = FORMATS[fmt]?.[1] ?? '';
  if (setAuth) {
    const [style, name] = FORMAT_AUTH[fmt] ?? ['bearer', ''];
    $(`#${prefix}-auth`).value = style;
    $(`#${prefix}-auth-name`).value = name;
  }
  syncAuthName(prefix);
}

const authBody = (prefix) => ({
  api_format: $(`#${prefix}-format`).value,
  auth_style: $(`#${prefix}-auth`).value,
  auth_name: $(`#${prefix}-auth-name`).value.trim(),
});

/* ================= Key Gateway ================= */

async function loadGateway() {
  try {
    const { keys } = await api('/gateway-keys');
    state.gatewayKeys = keys;
    if (!state.pools.length) await loadPools();
    renderGateway();
    renderEndpoint();
  } catch (e) {
    handleErr(e);
  }
}

function scopeLabel(k) {
  return k.pool_id == null ? '<span class="badge blue">semua pool</span>' : `<span class="badge gray">pool: ${esc(k.pool_slug || k.pool_id)}</span>`;
}

function renderGateway() {
  const wrap = $('#gw-list');
  $('#gw-count').textContent = `${state.gatewayKeys.length} key`;
  if (!state.gatewayKeys.length) {
    wrap.innerHTML = '<div class="empty">Belum ada gateway key. Buat lewat form di atas.</div>';
    return;
  }
  const poolOpts = (cur) => `<option value="" ${cur == null ? 'selected' : ''}>Semua pool (master)</option>`
    + state.pools.map((p) => `<option value="${p.id}" ${cur === p.id ? 'selected' : ''}>${esc(p.name)} (/${esc(p.slug)})</option>`).join('');
  wrap.innerHTML = state.gatewayKeys.map((k) => `
    <div class="gw-item ${k.enabled ? '' : 'disabled'}" data-id="${k.id}">
      <div class="gw-main">
        <div class="gw-name">
          ${esc(k.name) || '<span class="muted">(tanpa nama)</span>'}
          ${k.enabled ? '<span class="badge green">aktif</span>' : '<span class="badge gray">nonaktif</span>'}
          ${scopeLabel(k)}
        </div>
        <div class="gw-key-row">
          <code class="mono small">${esc(k.key)}</code>
          <button class="btn tiny" type="button" data-action="copy-key" data-key="${esc(k.key)}">Salin</button>
        </div>
        <div class="muted small">${fmtInt(k.total_requests)} request · dibuat ${fmtTime(k.created_at)}</div>
      </div>
      <div class="gw-actions">
        <select class="scope-select small" data-gw-scope="${k.id}" aria-label="Akses pool">${poolOpts(k.pool_id)}</select>
        <button class="btn tiny" type="button" data-action="gw-toggle" data-id="${k.id}" data-enabled="${k.enabled ? 1 : 0}">${k.enabled ? 'Nonaktifkan' : 'Aktifkan'}</button>
        <button class="btn tiny danger" type="button" data-action="gw-del" data-id="${k.id}">Hapus</button>
      </div>
    </div>`).join('');
}

async function gwAction(path, opts, msg) {
  try {
    await api(path, opts);
    toast(msg);
    await loadGateway();
  } catch (e) {
    handleErr(e);
  }
}

/* ================= API & Endpoint ================= */

function curlExample(base, key, model) {
  return `curl ${base}/chat/completions \\\n` +
    `  -H "Authorization: Bearer ${key}" \\\n` +
    `  -H "Content-Type: application/json" \\\n` +
    `  -d '{"model":"${model}","messages":[{"role":"user","content":"halo"}]}'`;
}

function renderEndpoint() {
  const origin = window.location.origin;
  const keys = state.gatewayKeys;
  const sel = $('#ep-key-select');

  if (!keys.length) {
    sel.innerHTML = '<option value="">— belum ada gateway key —</option>';
    state.ep.gwId = null;
  } else {
    sel.innerHTML = keys
      .map((k) => `<option value="${k.id}">${esc(k.name || 'tanpa nama')} — ${k.pool_id == null ? 'semua pool' : `pool ${esc(k.pool_slug)}`}${k.enabled ? '' : ' (nonaktif)'}</option>`)
      .join('');
    if (!keys.some((k) => k.id === state.ep.gwId)) state.ep.gwId = keys[0].id;
    sel.value = String(state.ep.gwId);
  }
  const key = keys.find((k) => k.id === state.ep.gwId) || null;
  $('#ep-key-code').textContent = key ? key.key : '—';

  const poolSel = $('#ep-pool-select');
  if (state.ep.pool !== 'auto' && !poolById(state.ep.pool)) state.ep.pool = 'auto';
  poolSel.value = String(state.ep.pool);

  const target = state.ep.pool === 'auto' ? null : poolById(state.ep.pool);
  const base = target ? `${origin}/p/${target.slug}/v1` : `${origin}/v1`;
  $('#ep-base').textContent = base;

  // model contoh
  let model = 'NAMA-MODEL';
  let hint;
  if (!key) {
    hint = 'Buat gateway key dulu di tab "Key Gateway".';
  } else if (target && target.api_format === 'generic') {
    $('#ep-hint').textContent = `Pool generic "${target.name}": path apa pun di bawah Base URL diteruskan ke ${target.base_url}.`;
    $('#ep-curl').textContent = `curl "${base}/search?q=halo" \\\n  -H "Authorization: Bearer ${key.key}"`;
    return;
  } else if (target) {
    model = target.models?.[0] ?? model;
    hint = key.pool_id != null && key.pool_id !== target.id
      ? `⚠️ Key ini hanya untuk pool "${key.pool_slug}" — request ke pool "${target.slug}" akan ditolak 403.`
      : `Semua request ke Base URL ini masuk ke pool "${target.name}".`;
  } else if (key.pool_id != null) {
    const kp = poolById(key.pool_id);
    model = kp?.models?.[0] ?? model;
    hint = `Key ini khusus pool "${key.pool_slug}": semua request di /v1 otomatis masuk ke pool itu.`;
  } else {
    const p0 = state.pools.find((p) => p.models?.length) || state.pools[0];
    if (p0) model = `${p0.slug}/${p0.models?.[0] ?? 'NAMA-MODEL'}`;
    hint = 'Master key: pool dipilih otomatis dari model — prefix "slug/model", pola model pool, daftar model pool, lalu pool default. GET /v1/models menampilkan gabungan semua pool.';
  }
  $('#ep-hint').textContent = hint;
  $('#ep-curl').textContent = curlExample(base, key ? key.key : 'zrp_GANTI_DENGAN_GATEWAY_KEY', model);
}

async function loadTokens() {
  try {
    const { tokens } = await api('/tokens');
    state.tokens = tokens;
    renderTokens();
  } catch (e) {
    handleErr(e);
  }
}

function renderTokens() {
  $('#tok-count').textContent = `${state.tokens.length} token`;
  $('#tok-list').innerHTML = state.tokens.length
    ? state.tokens.map((t) => `
      <div class="gw-item">
        <div class="gw-main">
          <div class="gw-name">${esc(t.name) || '<span class="muted">(tanpa nama)</span>'}</div>
          <div class="muted small"><span class="mono">${esc(t.token_hint)}</span> · dibuat ${fmtTime(t.created_at)} · terakhir dipakai ${fmtTime(t.last_used_at)}</div>
        </div>
        <div class="gw-actions">
          <button class="btn tiny danger" type="button" data-action="tok-del" data-id="${t.id}">Cabut</button>
        </div>
      </div>`).join('')
    : '<div class="empty">Belum ada token admin.</div>';

  $('#api-ref').innerHTML = API_REF.map(([m, p, d]) => `<tr>
    <td class="mono small">${esc(m)}</td><td class="mono small">${esc(p)}</td><td class="small">${esc(d)}</td></tr>`).join('');
  const o = window.location.origin;
  $('#api-ref-curl').textContent =
    `# daftar semua pool\ncurl ${o}/admin/api/pools -H "Authorization: Bearer zra_..."\n\n` +
    `# buat pool baru\ncurl ${o}/admin/api/pools -H "Authorization: Bearer zra_..." \\\n` +
    `  -H "Content-Type: application/json" \\\n` +
    `  -d '{"slug":"openrouter","name":"OpenRouter","base_url":"https://openrouter.ai/api/v1"}'\n\n` +
    `# tambah key ke pool id 2\ncurl ${o}/admin/api/pools/2/keys -H "Authorization: Bearer zra_..." \\\n` +
    `  -H "Content-Type: application/json" -d '{"keys":"sk-or-1\\nsk-or-2"}'`;
}

/* ================= Pengaturan ================= */

async function loadSettings() {
  try {
    const s = await api('/settings');
    state.settings = s;
    if (!state.pools.length) await loadPools();
    fillPoolSelects();
    $('#set-default-pool').value = String(s.default_pool_id ?? '');
    $('#settings-info').textContent = `Versi: ${s.version}`;
  } catch (e) {
    handleErr(e);
  }
}

/* ================= event handlers ================= */

document.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const act = btn.dataset.action;
  const id = Number(btn.dataset.id);
  switch (act) {
    case 'nav':
      btn.blur();
      setSection(btn.dataset.section);
      break;
    case 'copy': {
      const target = document.getElementById(btn.dataset.target);
      if (target) copyText(btn, target.textContent);
      break;
    }
    case 'copy-key':
      copyText(btn, btn.dataset.key);
      break;
    case 'copy-model':
      copyText(btn, btn.dataset.model);
      break;
    case 'open-pool':
      selectPool(id);
      break;
    case 'pool-new':
      selectPool('new');
      break;
    case 'pool-new-cancel':
      selectPool(state.pools[0]?.id ?? 'new');
      break;
    case 'pool-default':
      api('/settings', { method: 'PATCH', body: { default_pool_id: state.selectedPoolId } })
        .then(async () => { toast('Pool default diubah'); await loadPools(); renderPoolSection(false); })
        .catch(handleErr);
      break;
    case 'pool-toggle': {
      const p = currentPool();
      if (p) poolPatch({ enabled: !p.enabled }, p.enabled ? 'Pool dinonaktifkan' : 'Pool diaktifkan');
      break;
    }
    case 'pool-models-refresh': {
      const p = currentPool();
      if (!p) break;
      btn.disabled = true;
      api(`/pools/${p.id}/models/refresh`, { method: 'POST' })
        .then(async (r) => { toast(`${r.models.length} model ditemukan`); await loadPools(); renderPoolHeader(); })
        .catch(handleErr)
        .finally(() => { btn.disabled = false; });
      break;
    }
    case 'pool-delete': {
      const p = currentPool();
      if (!p) break;
      armDelete(btn, async () => {
        try {
          await api(`/pools/${p.id}`, { method: 'DELETE' });
          toast(`Pool "${p.name}" dihapus`);
          state.selectedPoolId = null;
          await loadPools();
          renderPoolSection(true);
        } catch (e) {
          handleErr(e);
        }
      }, `Yakin hapus "${p.slug}"?`);
      break;
    }
    case 'toggle-key': {
      const enabled = btn.dataset.enabled === '1';
      keyAction(`/keys/${id}`, { method: 'PATCH', body: { enabled: !enabled } }, enabled ? 'Key dijeda' : 'Key dilanjutkan');
      break;
    }
    case 'reset-key':
      keyAction(`/keys/${id}/reset`, { method: 'POST' }, 'Key direset ke aktif');
      break;
    case 'del-key':
      armDelete(btn, () => keyAction(`/keys/${id}`, { method: 'DELETE' }, 'Key dihapus'));
      break;
    case 'gw-toggle': {
      const enabled = btn.dataset.enabled === '1';
      gwAction(`/gateway-keys/${id}`, { method: 'PATCH', body: { enabled: !enabled } }, enabled ? 'Gateway key dinonaktifkan' : 'Gateway key diaktifkan');
      break;
    }
    case 'gw-del':
      armDelete(btn, () => {
        if (state.ep.gwId === id) state.ep.gwId = null;
        gwAction(`/gateway-keys/${id}`, { method: 'DELETE' }, 'Gateway key dihapus');
      });
      break;
    case 'tok-del':
      armDelete(btn, () => api(`/tokens/${id}`, { method: 'DELETE' })
        .then(() => { toast('Token dicabut'); loadTokens(); })
        .catch(handleErr));
      break;
    default:
  }
});

document.addEventListener('change', (ev) => {
  const el = ev.target;

  // edit concurrency inline pada tabel key upstream
  if (el.classList.contains('conc-input')) {
    const v = Number(el.value);
    if (!Number.isInteger(v) || v < 1 || v > 100) {
      toast('Concurrency harus bilangan bulat 1–100', 'err');
      el.value = el.dataset.prev ?? 5;
      return;
    }
    el.disabled = true;
    api(`/keys/${el.dataset.id}`, { method: 'PATCH', body: { concurrency_limit: v } })
      .then(() => {
        el.dataset.prev = v;
        toast(`Concurrency diubah ke ${v}`);
      })
      .catch((e) => {
        handleErr(e);
        el.value = el.dataset.prev ?? 5;
      })
      .finally(() => { el.disabled = false; });
    return;
  }

  if (el.dataset.gwScope) {
    const v = el.value === '' ? null : Number(el.value);
    gwAction(`/gateway-keys/${el.dataset.gwScope}`, { method: 'PATCH', body: { pool_id: v } }, 'Akses gateway key diubah');
    return;
  }

  if (el.id === 'ep-key-select') {
    state.ep.gwId = Number(el.value) || null;
    renderEndpoint();
  } else if (el.id === 'ep-pool-select') {
    state.ep.pool = el.value === 'auto' ? 'auto' : Number(el.value);
    renderEndpoint();
  } else if (el.dataset.formatFor) {
    applyFormat(el.dataset.formatFor, el.value);
  } else if (el.dataset.authFor) {
    syncAuthName(el.dataset.authFor);
  } else if (el.id === 'pf-routing') {
    $('#routing-desc').textContent = ROUTING_DESC[el.value] ?? '';
  } else if (el.id === 'pn-preset') {
    const preset = PRESETS.find((p) => p[0] === el.value);
    if (preset && preset[0] !== 'custom') {
      $('#pn-base').value = preset[2];
      applyFormat('pn', preset[3], false);
      $('#pn-auth').value = preset[4];
      $('#pn-auth-name').value = preset[5];
      syncAuthName('pn');
      if (!$('#pn-slug').value || $('#pn-slug').dataset.auto === '1') {
        $('#pn-slug').value = preset[0];
        $('#pn-slug').dataset.auto = '1';
      }
      if (!$('#pn-name').value || $('#pn-name').dataset.auto === '1') {
        $('#pn-name').value = preset[1].replace(/ \(.*\)$/, '');
        $('#pn-name').dataset.auto = '1';
      }
    }
  }
});

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'pn-slug' || ev.target.id === 'pn-name') delete ev.target.dataset.auto;
});

/* ---- login ---- */

$('#login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const errEl = $('#login-err');
  errEl.classList.add('hidden');
  const user = $('#login-user').value.trim();
  const password = $('#login-pass').value;
  busy(form, true);
  try {
    await api('/login', { method: 'POST', body: { user, password } });
    state.user = user;
    showApp();
    bootData();
    toast(`Selamat datang, ${user}`);
  } catch (e) {
    errEl.textContent = e.message || 'Login gagal';
    errEl.classList.remove('hidden');
  } finally {
    busy(form, false);
  }
});

/* ---- pool baru ---- */

$('#pool-new-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const errEl = $('#pn-err');
  errEl.classList.add('hidden');
  busy(form, true);
  try {
    const r = await api('/pools', {
      method: 'POST',
      body: {
        slug: $('#pn-slug').value.trim().toLowerCase(),
        name: $('#pn-name').value.trim(),
        base_url: $('#pn-base').value.trim(),
        ...authBody('pn'),
        routing_mode: $('#pn-routing').value,
        model_patterns: $('#pn-patterns').value,
      },
    });
    toast(`Pool "${r.slug}" dibuat — sekarang tambahkan key upstream`);
    form.reset();
    $('#pn-preset').value = 'custom';
    applyFormat('pn', 'openai');
    await loadPools();
    selectPool(r.id);
    $('#add-keys-text').focus();
  } catch (e) {
    if (e.status === 401) return;
    errEl.textContent = e.message;
    errEl.classList.remove('hidden');
  } finally {
    busy(form, false);
  }
});

/* ---- pengaturan pool ---- */

$('#pool-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const seconds = Number($('#pf-timeout').value);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 300) {
    toast('Queue timeout harus 1–300 detik', 'err');
    return;
  }
  busy(form, true);
  await poolPatch({
    slug: $('#pf-slug').value.trim().toLowerCase(),
    name: $('#pf-name').value.trim(),
    base_url: $('#pf-base').value.trim(),
    ...authBody('pf'),
    routing_mode: $('#pf-routing').value,
    queue_timeout_ms: Math.round(seconds * 1000),
    failback: $('#pf-failback').checked,
    model_patterns: $('#pf-patterns').value,
  }, 'Pengaturan pool disimpan');
  busy(form, false);
});

/* ---- tambah key upstream ---- */

$('#add-key-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const p = currentPool();
  if (!p) return;
  busy(form, true);
  try {
    const r = await api(`/pools/${p.id}/keys`, {
      method: 'POST',
      body: { keys: $('#add-keys-text').value, label: $('#add-key-label').value.trim() },
    });
    toast(`${r.added} key ditambahkan ke ${p.name}, ${r.duplicates} duplikat`);
    $('#add-keys-text').value = '';
    $('#add-key-label').value = '';
    await Promise.all([loadPoolDetail(), loadPools()]);
  } catch (e) {
    handleErr(e);
  } finally {
    busy(form, false);
  }
});

/* ---- buat gateway key ---- */

$('#gw-create-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form, true);
  try {
    const scope = $('#gw-scope').value;
    const r = await api('/gateway-keys', {
      method: 'POST',
      body: { name: $('#gw-name').value.trim(), pool_id: scope === '' ? null : Number(scope) },
    });
    state.ep.gwId = r.id;
    toast('Gateway key baru dibuat');
    $('#gw-name').value = '';
    await loadGateway();
  } catch (e) {
    handleErr(e);
  } finally {
    busy(form, false);
  }
});

/* ---- token admin ---- */

$('#tok-create-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form, true);
  try {
    const r = await api('/tokens', { method: 'POST', body: { name: $('#tok-name').value.trim() } });
    $('#tok-new-code').textContent = r.token;
    $('#tok-new').hidden = false;
    $('#tok-name').value = '';
    toast('Token dibuat — salin sekarang');
    await loadTokens();
  } catch (e) {
    handleErr(e);
  } finally {
    busy(form, false);
  }
});

/* ---- pengaturan global ---- */

$('#settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  busy(form, true);
  try {
    const v = $('#set-default-pool').value;
    await api('/settings', { method: 'PATCH', body: { default_pool_id: v === '' ? null : Number(v) } });
    toast('Pengaturan disimpan');
    await loadSettings();
    await loadPools();
  } catch (e) {
    handleErr(e);
  } finally {
    busy(form, false);
  }
});

/* ---- ganti password ---- */

function pwErr(msg) {
  const el = $('#pw-err');
  el.textContent = msg;
  el.classList.remove('hidden');
}

$('#password-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  $('#pw-err').classList.add('hidden');
  const oldPassword = $('#pw-old').value;
  const newPassword = $('#pw-new').value;
  const confirmPassword = $('#pw-confirm').value;
  if (newPassword.length < 4) {
    pwErr('Password baru minimal 4 karakter');
    return;
  }
  if (newPassword !== confirmPassword) {
    pwErr('Konfirmasi password tidak cocok');
    return;
  }
  busy(form, true);
  try {
    await api('/password', { method: 'POST', body: { old_password: oldPassword, new_password: newPassword } });
    toast('Password berhasil diganti');
    form.reset();
  } catch (e) {
    if (e.status !== 401) pwErr(e.message);
  } finally {
    busy(form, false);
  }
});

/* ---- logout ---- */

$('#logout-btn').addEventListener('click', async () => {
  try {
    await api('/logout', { method: 'POST' });
  } catch {
    /* lanjut keluar meskipun gagal */
  }
  state.user = null;
  showLogin();
  toast('Anda telah keluar');
});

/* ================= polling & tickers ================= */

fillFormatSelects();

function bootData() {
  loadSettings();
  setSection(state.section);
}

function poll() {
  if (!state.user || document.visibilityState !== 'visible') return;
  if (state.section === 'ringkasan') refreshOverview();
  else if (state.section === 'pools' && typeof state.selectedPoolId === 'number') {
    loadPoolDetail();
    loadPools().then(renderPoolHeader);
  }
}

// auto-refresh tiap 10 detik (hanya saat tab terlihat & sudah login)
setInterval(poll, 10000);
document.addEventListener('visibilitychange', poll);

// countdown badge "cooldown Ns" tiap detik
setInterval(() => {
  const now = Date.now();
  $$('[data-cd]').forEach((el) => {
    const s = el.querySelector('.cd-s');
    if (s) s.textContent = String(Math.max(0, Math.ceil((Number(el.dataset.cd) - now) / 1000)));
  });
}, 1000);

// gambar ulang chart saat ukuran berubah
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.stats) drawChart($('#chart'), state.stats.hourly ?? []);
    if (state.poolStats) drawChart($('#pd-chart'), state.poolStats.hourly ?? []);
  }, 150);
});

/* ================= boot ================= */

(async () => {
  try {
    const s = await api('/session');
    state.user = s.user;
    showApp();
    bootData();
  } catch {
    showLogin();
  }
})();
