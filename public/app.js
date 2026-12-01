'use strict';
/* multipool admin dashboard (multi-pool) — vanilla JS, zero dependency, ES2022. UI: Bahasa Indonesia. */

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
  ['GET', '/admin/api/pools', 'Daftar provider (pool) + statistik 24 jam & live'],
  ['POST', '/admin/api/pools', 'Buat pool {slug, name, base_url, api_format: openai|anthropic|gemini|generic, auth_style: bearer|header|query, auth_name, routing_mode, queue_timeout_ms, failback, model_patterns, auto_cache, cache_key, sticky_wait_ms, extra_headers: {"Nama": "nilai"}}'],
  ['GET', '/admin/api/pools/:id', 'Detail satu pool'],
  ['PATCH', '/admin/api/pools/:id', 'Ubah provider (field sama seperti POST, + enabled)'],
  ['DELETE', '/admin/api/pools/:id', 'Hapus provider beserta key-nya'],
  ['POST', '/admin/api/pools/:id/models/refresh', 'Ambil ulang daftar model dari upstream'],
  ['GET', '/admin/api/pools/:id/stats', 'Statistik satu pool'],
  ['GET', '/admin/api/pools/:id/keys', 'Key upstream di pool'],
  ['POST', '/admin/api/pools/:id/keys', 'Bulk add key {keys: "k1\\nk2", label}'],
  ['GET', '/admin/api/keys?pool_id=', 'Semua key upstream (opsional filter provider)'],
  ['PATCH', '/admin/api/keys/:id', 'Ubah key {enabled, concurrency_limit, label}'],
  ['POST', '/admin/api/keys/:id/reset', 'Reset key ke aktif'],
  ['DELETE', '/admin/api/keys/:id', 'Hapus key'],
  ['GET', '/admin/api/gateway-keys', 'Daftar gateway key'],
  ['POST', '/admin/api/gateway-keys', 'Buat gateway key {name, pool_id} — pool_id null = master'],
  ['PATCH', '/admin/api/gateway-keys/:id', 'Ubah {name, enabled, pool_id}'],
  ['DELETE', '/admin/api/gateway-keys/:id', 'Hapus gateway key'],
  ['GET', '/admin/api/stats?pool_id=', 'Statistik gabungan (atau satu provider)'],
  ['GET', '/admin/api/usage?range=today|24h|7d|30d', 'Pemakaian per provider/model/gateway key + cache'],
  ['GET', '/admin/api/logs?limit=&pool_id=&errors=1', 'Log request terbaru'],
  ['GET', '/admin/api/logs/stream', 'Log live (Server-Sent Events)'],
  ['GET / POST', '/admin/api/oauth/clients', 'Daftar / buat OAuth client'],
  ['PATCH / DELETE', '/admin/api/oauth/clients/:id', 'Ubah / hapus OAuth client'],
  ['POST', '/admin/api/oauth/clients/:id/connect', 'Hubungkan akun (client credentials / refresh token) {pool_id}'],
  ['POST', '/admin/api/oauth/clients/:id/authorize', 'Mulai login browser (PKCE) → {url}'],
  ['GET', '/admin/api/oauth/accounts', 'Semua akun OAuth di semua provider'],
  ['POST', '/admin/api/keys/:id/oauth/refresh', 'Paksa refresh access token'],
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
  if (state.section === 'terminal' && name !== 'terminal') termStop();
  state.section = name;
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', (b.dataset.group || b.dataset.section).split(' ').includes(name)));
  const inSettings = ['settings', 'gateway', 'api'].includes(name);
  $('#settings-subnav').hidden = !inSettings;
  $$('#settings-subnav .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.section === name));
  $$('.section').forEach((s) => { s.hidden = s.dataset.name !== name; });
  if (name === 'terminal' && state.user) termStart();
  if (!state.user || !fetch) return;
  if (name === 'ringkasan') refreshOverview();
  else if (name === 'usage') { renderUsage(); loadUsage(); }
  else if (name === 'pools') loadPools().then(() => renderPoolSection(true));
  else if (name === 'gateway') loadGateway();
  else if (name === 'api') { loadGateway(); loadTokens(); }
  else if (name === 'settings') loadSettings();
  else if (name === 'oauth') loadOAuth();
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
  $('#stat-keys-sub').textContent = `${fmtInt(live.total_keys)} key di ${fmtInt(state.pools.length)} provider`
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
  $('#pool-count').textContent = `${state.pools.length} provider`;
  if (!state.pools.length) {
    wrap.innerHTML = '<div class="empty pool-grid-empty">Belum ada provider. Klik <b>+ Provider Baru</b> untuk mulai.</div>';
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
  const max = niceMax(Math.max(0, ...vals)); // ≥ 4 → ticks are whole numbers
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

/* ================= Pemakaian (usage per provider) ================= */

const SERIES_SLOTS = 8;
state.usage = null;
state.usageRange = store.get('mtp_usage_range') || '24h';
state.usageMetric = store.get('mtp_usage_metric') || 'requests';
state.usageModelPool = '';

/** Color follows the provider, never its rank: live pools take slots by id, the rest fold to "Lainnya". */
function providerColors(providers) {
  const map = new Map();
  const live = providers.filter((p) => !p.deleted).sort((a, b) => a.pool_id - b.pool_id);
  live.forEach((p, i) => map.set(p.pool_id, i < SERIES_SLOTS ? `var(--series-${i + 1})` : 'var(--series-other)'));
  for (const p of providers) if (!map.has(p.pool_id)) map.set(p.pool_id, 'var(--series-other)');
  return map;
}

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toLocaleString('id-ID', { maximumFractionDigits: 1 })} dtk` : `${fmtInt(ms)} ms`);

function bucketLabel(ts, bucketMs, long = false) {
  const d = new Date(ts);
  if (bucketMs < 86400000) {
    const h = `${String(d.getHours()).padStart(2, '0')}:00`;
    return long ? `${d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })}, ${h}–${String((d.getHours() + 1) % 24).padStart(2, '0')}:00` : h;
  }
  return d.toLocaleDateString('id-ID', long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' });
}

async function loadUsage() {
  try {
    if (!state.pools.length) await loadPools(); // pool settings feed the cache tips
    const u = await api(`/usage?range=${state.usageRange}&tz=${new Date().getTimezoneOffset()}`);
    state.usage = u;
    renderUsage();
  } catch (e) {
    handleErr(e);
  }
}

function renderUsage() {
  const u = state.usage;
  $$('#usage-range .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.range === state.usageRange));
  $$('#usage-metric .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.metric === state.usageMetric));
  if (!u) return;
  const t = u.totals;
  const rangeName = { today: 'hari ini', '24h': '24 jam terakhir', '7d': '7 hari terakhir', '30d': '30 hari terakhir' }[u.range];
  $('#usage-period').textContent = `${fmtTime(u.since)} – sekarang`;
  $('#u-req').textContent = fmtInt(t.requests);
  $('#u-req-sub').textContent = rangeName;
  $('#u-tok').textContent = fmtCompact(t.total_tokens);
  $('#u-tok-sub').textContent = `${fmtCompact(t.input_tokens)} in · ${fmtCompact(t.output_tokens)} out`;
  $('#u-cache').textContent = fmtPct(t.cache_hit_rate);
  $('#u-cache-sub').textContent = `${fmtCompact(t.cached_tokens)} dari cache · ${fmtCompact(t.cache_write_tokens)} ditulis`;
  $('#u-cache-meter').style.width = `${Math.min(100, (t.cache_hit_rate || 0) * 100).toFixed(1)}%`;
  $('#u-err').textContent = fmtPct(t.error_rate);
  $('#u-err-sub').textContent = `${fmtInt(t.errors)} request gagal`;
  $('#u-lat').textContent = t.requests ? fmtMs(t.avg_latency_ms) : '–';

  const colors = providerColors(u.providers);
  renderUsageChart(u, colors);
  renderCacheChart(u, colors);
  renderCacheSummary(u, colors);
  renderUsageProviders(u, colors);
  renderUsageModels(u, colors);
  renderUsageGateways(u, colors);
}

/** Series shown in the chart: providers with data, slot order; providers beyond 8 slots fold into "Lainnya". */
function chartSeries(u, colors) {
  const metric = state.usageMetric;
  const withData = u.providers.filter((p) => p.requests > 0);
  const own = [];
  const other = { key: 'other', name: 'Lainnya', color: 'var(--series-other)', values: u.buckets.map(() => 0), members: [] };
  for (const p of withData.sort((a, b) => a.pool_id - b.pool_id)) {
    const c = colors.get(p.pool_id);
    if (c === 'var(--series-other)') {
      other.members.push(p.name);
      p.series[metric].forEach((v, i) => { other.values[i] += v; });
    } else {
      own.push({ key: p.pool_id, name: p.name, slug: p.slug, color: c, values: p.series[metric] });
    }
  }
  if (other.members.length) own.push(other);
  return own;
}

function niceMax(v) {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * pow >= v) return m * pow;
  return 10 * pow;
}

function renderUsageChart(u, colors) {
  const wrap = $('#u-chart');
  const series = chartSeries(u, colors);
  const metric = state.usageMetric;
  $('#u-chart-title').textContent = metric === 'tokens' ? 'Token per Provider' : 'Requests per Provider';

  // legend (always for >= 2 series; names via textContent)
  const legend = $('#u-legend');
  legend.textContent = '';
  if (series.length >= 2) {
    for (const sr of series) {
      const it = document.createElement('span');
      it.className = 'legend-item';
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = sr.color;
      it.append(sw, document.createTextNode(sr.name));
      if (sr.members) it.title = sr.members.join(', ');
      legend.append(it);
    }
  }

  const n = u.buckets.length;
  const totals = u.buckets.map((_, i) => series.reduce((a, sr) => a + (sr.values[i] || 0), 0));
  const max = Math.max(...totals, 0);
  wrap.textContent = '';
  if (!max) {
    const e = document.createElement('div');
    e.className = 'empty-msg';
    e.textContent = 'Belum ada pemakaian di rentang ini.';
    wrap.append(e);
    renderChartTable(u, series);
    return;
  }

  const W = Math.max(280, wrap.clientWidth || 800);
  const H = 260;
  const padL = 48, padR = 8, padT = 10, padB = 26;
  const iw = W - padL - padR;
  const ih = H - padT - padB;
  const yMax = niceMax(max);
  const y = (v) => padT + ih - (v / yMax) * ih;
  const step = iw / n;
  const barW = Math.max(3, Math.min(28, step * 0.62));
  const GAP = 2;
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${$('#u-chart-title').textContent}, ${n} periode` });

  const grid = el('g', { class: 'grid axis' });
  for (let i = 0; i <= 4; i++) {
    const v = (yMax * i) / 4;
    const yy = y(v);
    grid.append(el('line', { x1: padL, x2: W - padR, y1: yy, y2: yy }));
    const tx = el('text', { x: padL - 8, y: yy + 4, 'text-anchor': 'end' });
    tx.textContent = v >= 10000 ? fmtCompact(v) : fmtInt(v);
    grid.append(tx);
  }
  svg.append(grid);

  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 64))));
  const xAxis = el('g', { class: 'axis' });
  for (let i = 0; i < n; i += every) {
    const tx = el('text', { x: padL + step * i + step / 2, y: H - 8, 'text-anchor': 'middle' });
    tx.textContent = bucketLabel(u.buckets[i], u.bucket_ms);
    xAxis.append(tx);
  }
  svg.append(xAxis);

  const roundTop = (x, yTop, w, h, r) => {
    r = Math.min(r, w / 2, h);
    return `M${x},${yTop + h}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${yTop + h}Z`;
  };

  const cols = [];
  for (let i = 0; i < n; i++) {
    const g = el('g', { class: 'col' });
    const x = padL + step * i + (step - barW) / 2;
    let base = 0;
    const segs = series.filter((sr) => sr.values[i] > 0);
    segs.forEach((sr, k) => {
      const v = sr.values[i];
      const top = y(base + v);
      const bottom = y(base);
      let h = bottom - top;
      if (k > 0) h -= GAP; // 2px surface gap between stacked segments
      if (h > 0.5) {
        const isTop = k === segs.length - 1;
        g.append(isTop
          ? el('path', { d: roundTop(x, top, barW, h, 4), fill: sr.color })
          : el('rect', { x, y: top, width: barW, height: h, fill: sr.color }));
      }
      base += v;
    });
    svg.append(g);
    cols.push(g);
  }

  // hit targets: the whole column slot, bigger than the bar; keyboard focusable
  const tip = $('#u-tip');
  const show = (i, cx, cy) => {
    cols.forEach((c, j) => c.classList.toggle('hot', j === i));
    wrap.classList.add('hovering');
    tip.textContent = '';
    const head = document.createElement('div');
    head.className = 't-head';
    head.textContent = bucketLabel(u.buckets[i], u.bucket_ms, true);
    tip.append(head);
    const rows = series.map((sr) => [sr, sr.values[i] || 0]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    for (const [sr, v] of rows) {
      const r = document.createElement('div');
      r.className = 't-row';
      const k = document.createElement('span');
      k.className = 't-key';
      k.style.background = sr.color;
      const val = document.createElement('span');
      val.className = 't-val';
      val.textContent = fmtInt(v);
      const nm = document.createElement('span');
      nm.className = 't-name';
      nm.textContent = sr.name;
      r.append(k, val, nm);
      tip.append(r);
    }
    const tot = document.createElement('div');
    tot.className = 't-total t-row';
    const blank = document.createElement('span');
    const tv = document.createElement('span');
    tv.className = 't-val';
    tv.textContent = fmtInt(totals[i]);
    const tn = document.createElement('span');
    tn.className = 't-name';
    tn.textContent = metric === 'tokens' ? 'token total' : rows.length ? 'requests total' : 'tidak ada request';
    tot.append(blank, tv, tn);
    tip.append(tot);
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = cx + 14;
    if (left + tw > window.innerWidth - 8) left = cx - tw - 14;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.min(window.innerHeight - th - 8, Math.max(8, cy - th / 2))}px`;
  };
  const hide = () => {
    tip.hidden = true;
    wrap.classList.remove('hovering');
    cols.forEach((c) => c.classList.remove('hot'));
  };
  for (let i = 0; i < n; i++) {
    const hit = el('rect', { class: 'hit', x: padL + step * i, y: padT, width: step, height: ih, tabindex: '0' });
    hit.setAttribute('aria-label', `${bucketLabel(u.buckets[i], u.bucket_ms, true)}: ${fmtInt(totals[i])}`);
    hit.addEventListener('pointermove', (ev) => show(i, ev.clientX, ev.clientY));
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('focus', () => {
      const r = hit.getBoundingClientRect();
      show(i, r.right, r.top + r.height / 2);
    });
    hit.addEventListener('blur', hide);
    svg.append(hit);
  }
  wrap.append(svg);
  renderChartTable(u, series);
}

/** Line chart: cache hit rate (%) per provider per bucket. Gaps where a provider had no input. */
function renderCacheChart(u, colors) {
  const wrap = $('#uc-chart');
  const series = u.providers
    .filter((p) => p.input_tokens > 0)
    .sort((a, b) => a.pool_id - b.pool_id)
    .map((p) => ({
      name: p.name, color: colors.get(p.pool_id),
      values: p.series.input.map((inp, i) => (inp > 0 ? p.series.cached[i] / inp : null)),
    }));
  const legend = $('#uc-legend');
  legend.textContent = '';
  if (series.length >= 2) {
    for (const sr of series) {
      const it = document.createElement('span');
      it.className = 'legend-item';
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = sr.color;
      sw.style.height = '3px';
      it.append(sw, document.createTextNode(sr.name));
      legend.append(it);
    }
  }
  wrap.textContent = '';
  if (!series.length) {
    const e = document.createElement('div');
    e.className = 'empty-msg';
    e.textContent = 'Belum ada token input di rentang ini.';
    wrap.append(e);
    return;
  }
  const n = u.buckets.length;
  const W = Math.max(280, wrap.clientWidth || 700);
  const H = 260;
  const padL = 44, padR = 12, padT = 10, padB = 26;
  const iw = W - padL - padR;
  const ih = H - padT - padB;
  const step = iw / n;
  const x = (i) => padL + step * i + step / 2;
  const y = (v) => padT + ih - v * ih;
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Cache hit rate per provider, ${n} periode` });
  const grid = el('g', { class: 'grid axis' });
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    grid.append(el('line', { x1: padL, x2: W - padR, y1: y(v), y2: y(v) }));
    const t = el('text', { x: padL - 8, y: y(v) + 4, 'text-anchor': 'end' });
    t.textContent = `${Math.round(v * 100)}%`;
    grid.append(t);
  }
  svg.append(grid);
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 64))));
  const xAxis = el('g', { class: 'axis' });
  for (let i = 0; i < n; i += every) {
    const t = el('text', { x: x(i), y: H - 8, 'text-anchor': 'middle' });
    t.textContent = bucketLabel(u.buckets[i], u.bucket_ms);
    xAxis.append(t);
  }
  svg.append(xAxis);
  for (const sr of series) {
    let d = '';
    let pen = false;
    sr.values.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    if (d) svg.append(el('path', { d, class: 'line', stroke: sr.color }));
    // lone points (no neighbours) still need a mark
    sr.values.forEach((v, i) => {
      if (v != null && sr.values[i - 1] == null && sr.values[i + 1] == null) {
        svg.append(el('circle', { cx: x(i), cy: y(v), r: 4, fill: sr.color, class: 'dot' }));
      }
    });
  }
  const cross = el('line', { class: 'crosshair', y1: padT, y2: padT + ih, x1: padL, x2: padL, visibility: 'hidden' });
  svg.append(cross);
  const dots = el('g', {});
  svg.append(dots);
  const overlay = el('rect', { class: 'overlay', x: padL, y: padT, width: iw, height: ih, tabindex: '0' });
  overlay.setAttribute('aria-label', 'Geser untuk lihat cache hit rate per periode');
  svg.append(overlay);
  const tip = $('#u-tip');
  let focusIdx = n - 1;
  const show = (i, cx, cy) => {
    focusIdx = i;
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    dots.textContent = '';
    tip.textContent = '';
    const head = document.createElement('div');
    head.className = 't-head';
    head.textContent = bucketLabel(u.buckets[i], u.bucket_ms, true);
    tip.append(head);
    const rows = series.map((sr) => [sr, sr.values[i]]).sort((a, b) => (b[1] ?? -1) - (a[1] ?? -1));
    for (const [sr, v] of rows) {
      if (v != null) dots.append(el('circle', { cx: x(i), cy: y(v), r: 4, fill: sr.color, class: 'dot' }));
      const r = document.createElement('div');
      r.className = 't-row';
      const k = document.createElement('span');
      k.className = 't-key';
      k.style.background = sr.color;
      const val = document.createElement('span');
      val.className = 't-val';
      val.textContent = v == null ? '–' : fmtPct(v);
      const nm = document.createElement('span');
      nm.className = 't-name';
      nm.textContent = sr.name;
      r.append(k, val, nm);
      tip.append(r);
    }
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = cx + 14;
    if (left + tw > window.innerWidth - 8) left = cx - tw - 14;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.min(window.innerHeight - th - 8, Math.max(8, cy - th / 2))}px`;
  };
  const hide = () => {
    tip.hidden = true;
    cross.setAttribute('visibility', 'hidden');
    dots.textContent = '';
  };
  const idxAt = (clientX) => {
    const r = svg.getBoundingClientRect();
    const px = ((clientX - r.left) / r.width) * W;
    return Math.max(0, Math.min(n - 1, Math.floor((px - padL) / step)));
  };
  overlay.addEventListener('pointermove', (ev) => show(idxAt(ev.clientX), ev.clientX, ev.clientY));
  overlay.addEventListener('pointerleave', hide);
  overlay.addEventListener('blur', hide);
  overlay.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    focusIdx = Math.max(0, Math.min(n - 1, focusIdx + (ev.key === 'ArrowRight' ? 1 : -1)));
    const r = svg.getBoundingClientRect();
    show(focusIdx, r.left + (x(focusIdx) / W) * r.width, r.top + r.height / 2);
  });
  wrap.append(svg);
}

/** Per-provider cache split (read / write / uncached) + concrete tips from each pool's settings. */
function renderCacheSummary(u, colors) {
  const rows = u.providers.filter((p) => p.input_tokens > 0).sort((a, b) => b.input_tokens - a.input_tokens);
  const box = $('#uc-summary');
  box.innerHTML = rows.length ? rows.map((p) => {
    const inp = p.input_tokens || 1;
    const read = (p.cached_tokens / inp) * 100;
    const write = (p.cache_write_tokens / inp) * 100;
    return `<div class="cache-row" title="${esc(`${p.name}: ${fmtInt(p.cached_tokens)} token dari cache, ${fmtInt(p.cache_write_tokens)} ditulis ke cache, ${fmtInt(p.uncached_input_tokens)} tanpa cache`)}">
      <div class="prov-cell"><span class="swatch" style="background:${colors.get(p.pool_id)}"></span><b>${esc(p.name)}</b></div>
      <span class="val">${fmtPct(p.cache_hit_rate)}</span>
      <div class="bar"><span style="width:${read.toFixed(2)}%;background:var(--series-1)"></span><span style="width:${write.toFixed(2)}%;background:var(--series-2)"></span></div>
    </div>`;
  }).join('') + `<div class="cache-key"><span><i style="background:var(--series-1)"></i>dibaca dari cache</span>
      <span><i style="background:var(--series-2)"></i>ditulis ke cache</span><span><i style="background:var(--panel-2);border:1px solid var(--border)"></i>tanpa cache</span></div>`
    : '<div class="empty">Belum ada token input.</div>';

  const tips = [];
  for (const up of u.providers.filter((x) => x.requests > 0 && !x.deleted)) {
    const pool = poolById(up.pool_id);
    if (!pool || pool.api_format === 'generic') continue;
    const name = esc(pool.name);
    const open = `<button class="btn tiny" type="button" data-action="open-pool-settings" data-id="${pool.id}">Atur</button>`;
    if (pool.routing_mode !== 'affinity' && pool.live.total_keys > 1) {
      tips.push(`<b>${name}</b> pakai mode <span class="mono">${esc(pool.routing_mode)}</span>: ganti ke Cache-Affinity supaya satu percakapan menempel di satu akun (cache per akun). ${open}`);
    }
    if (pool.api_format === 'anthropic' && !pool.auto_cache) {
      tips.push(`<b>${name}</b>: Auto prompt caching mati — Anthropic tidak meng-cache tanpa <span class="mono">cache_control</span>. ${open}`);
    }
    if (pool.api_format === 'openai' && !pool.cache_key && up.input_tokens > 20000 && up.cache_hit_rate < 0.1) {
      tips.push(`<b>${name}</b>: cache hit ${fmtPct(up.cache_hit_rate)}. Coba aktifkan <span class="mono">prompt_cache_key</span> (kalau provider mendukung). ${open}`);
    }
    if (pool.routing_mode === 'affinity' && !pool.sticky_wait_ms && pool.live.total_keys > 1) {
      tips.push(`<b>${name}</b>: tunggu key affinity 0 detik — request pindah akun (cache hilang) setiap key penuh. Naikkan ke ±2 detik. ${open}`);
    }
    if (pool.api_format === 'gemini' && up.cache_hit_rate < 0.05 && up.input_tokens > 20000) {
      tips.push(`<b>${name}</b>: Gemini hanya meng-cache otomatis prompt panjang dengan awalan identik — taruh system prompt & dokumen tetap di awal pesan.`);
    }
  }
  $('#uc-tips').innerHTML = tips.length ? tips.map((t) => `<li>${t}</li>`).join('')
    : '<li class="ok">Pengaturan cache semua provider sudah sesuai saran.</li>';
}

function renderChartTable(u, series) {
  const box = $('#u-chart-table');
  const table = document.createElement('table');
  table.className = 'tbl u-tbl';
  const thead = table.createTHead().insertRow();
  const th0 = document.createElement('th');
  th0.textContent = 'Periode';
  thead.append(th0);
  for (const sr of series) {
    const th = document.createElement('th');
    th.className = 'num';
    th.textContent = sr.name;
    thead.append(th);
  }
  const thT = document.createElement('th');
  thT.className = 'num';
  thT.textContent = 'Total';
  thead.append(thT);
  const tb = table.createTBody();
  u.buckets.forEach((ts, i) => {
    const row = tb.insertRow();
    row.insertCell().textContent = bucketLabel(ts, u.bucket_ms, true);
    let tot = 0;
    for (const sr of series) {
      const c = row.insertCell();
      c.className = 'num';
      c.textContent = fmtInt(sr.values[i] || 0);
      tot += sr.values[i] || 0;
    }
    const c = row.insertCell();
    c.className = 'num';
    c.textContent = fmtInt(tot);
  });
  box.textContent = '';
  box.append(table);
}

function provCell(name, slug, color, extra = '') {
  return `<div class="prov-cell"><span class="swatch" style="background:${color}"></span>
    <span><b>${esc(name)}</b> <span class="muted small mono">${esc(slug)}</span> ${extra}</span></div>`;
}

function renderUsageProviders(u, colors) {
  const total = u.totals[state.usageMetric === 'tokens' ? 'total_tokens' : 'requests'] || 0;
  const key = state.usageMetric === 'tokens' ? 'total_tokens' : 'requests';
  const rows = [...u.providers].filter((p) => !p.deleted || p.requests).sort((a, b) => b[key] - a[key] || a.pool_id - b.pool_id);
  $('#u-providers').innerHTML = rows.length ? rows.map((p) => {
    const share = total ? p[key] / total : 0;
    const color = colors.get(p.pool_id);
    const fmt = p.api_format && p.api_format !== 'openai' ? `<span class="badge violet">${esc(p.api_format)}</span>` : '';
    return `<tr class="${p.deleted ? '' : 'click'} ${p.requests ? '' : 'idle'}" ${p.deleted ? '' : `data-action="open-pool" data-id="${p.pool_id}"`}>
      <td>${provCell(p.name, p.deleted ? '' : `/${p.slug}`, color, fmt)}</td>
      <td class="num">${fmtInt(p.requests)}</td>
      <td><div class="share"><div class="share-track"><div class="share-fill" style="width:${(share * 100).toFixed(1)}%;background:${color}"></div></div>
        <span class="share-pct">${fmtPct(share)}</span></div></td>
      <td class="num">${fmtCompact(p.input_tokens)}</td>
      <td class="num">${fmtCompact(p.output_tokens)}</td>
      <td class="num">${p.input_tokens ? fmtPct(p.cache_hit_rate) : '–'}</td>
      <td class="num">${p.cache_write_tokens ? fmtCompact(p.cache_write_tokens) : '–'}</td>
      <td class="num ${p.errors ? 'bad' : ''}">${p.requests ? `${fmtPct(p.error_rate)} <span class="muted small">(${fmtInt(p.errors)})</span>` : '–'}</td>
      <td class="num">${p.requests ? fmtMs(p.avg_latency_ms) : '–'}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="9" class="empty">Belum ada provider.</td></tr>';
}

function renderUsageModels(u, colors) {
  const sel = $('#u-model-pool');
  const used = [...new Map(u.models.map((m) => [m.pool_id, m])).keys()];
  const opts = `<option value="">Semua provider</option>` + u.providers.filter((p) => used.includes(p.pool_id))
    .map((p) => `<option value="${p.pool_id}">${esc(p.name)}</option>`).join('');
  sel.innerHTML = opts;
  if (![...sel.options].some((o) => o.value === state.usageModelPool)) state.usageModelPool = '';
  sel.value = state.usageModelPool;
  const list = u.models.filter((m) => !state.usageModelPool || String(m.pool_id) === state.usageModelPool).slice(0, 50);
  $('#u-models').innerHTML = list.length ? list.map((m) => `<tr>
      <td><div class="prov-cell"><span class="swatch" style="background:${colors.get(m.pool_id)}"></span>
        <span class="mono" title="${esc(`${m.slug}/${m.model}`)}"><span class="muted">${esc(m.slug)}/</span>${esc(m.model || '(tanpa model)')}</span></div></td>
      <td class="num">${fmtInt(m.requests)}</td>
      <td class="num">${fmtCompact(m.total_tokens)}</td>
      <td class="num">${m.input_tokens ? fmtPct(m.cache_hit_rate) : '–'}</td>
      <td class="num ${m.errors ? 'bad' : ''}">${m.errors ? fmtInt(m.errors) : '–'}</td>
    </tr>`).join('') : '<tr><td colspan="5" class="empty">Belum ada data.</td></tr>';
}

function renderUsageGateways(u, colors) {
  const list = u.gateway_keys;
  $('#u-gateways').innerHTML = list.length ? list.map((g) => {
    const scope = g.scope === 'all' ? '<span class="badge blue">semua pool</span>' : g.scope ? `<span class="badge gray">${esc(g.scope)}</span>` : '';
    const mix = g.per_pool.map((pp) => `<span style="flex:${pp.requests};background:${colors.get(pp.pool_id)}" title="${esc(pp.slug)}: ${fmtInt(pp.requests)} request"></span>`).join('');
    const labels = g.per_pool.slice(0, 4).map((pp) => `${esc(pp.slug)} ${fmtInt(pp.requests)}`).join(' · ') + (g.per_pool.length > 4 ? ` · +${g.per_pool.length - 4}` : '');
    return `<tr>
      <td><b>${esc(g.name)}</b> ${scope}</td>
      <td class="num">${fmtInt(g.requests)}</td>
      <td class="num">${g.input_tokens ? fmtPct(g.cache_hit_rate) : '–'}</td>
      <td><div class="mix">${mix}</div><div class="mix-labels">${labels}</div></td>
    </tr>`;
  }).join('') : '<tr><td colspan="4" class="empty">Belum ada data.</td></tr>';
}

function usageCsv() {
  const u = state.usage;
  if (!u) return;
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['bagian', 'provider', 'model', 'requests', 'errors', 'input_tokens', 'output_tokens', 'cached_tokens', 'avg_latency_ms'].join(',')];
  for (const p of u.providers) lines.push(['provider', p.slug, '', p.requests, p.errors, p.input_tokens, p.output_tokens, p.cached_tokens, p.avg_latency_ms].map(q).join(','));
  for (const m of u.models) lines.push(['model', m.slug, m.model, m.requests, m.errors, m.input_tokens, m.output_tokens, m.cached_tokens, m.avg_latency_ms].map(q).join(','));
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pemakaian-${u.range}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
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
  $('#pool-count-side').textContent = String(state.pools.length);
  $('#pool-tabs').innerHTML = state.pools.map((p) => `
    <button type="button" role="tab" class="pool-tab ${sel === p.id ? 'active' : ''} ${p.enabled ? '' : 'off'}"
      aria-selected="${sel === p.id}" data-action="open-pool" data-id="${p.id}">
      <span class="dot ${!p.enabled ? 'gray' : p.live.active_keys ? 'green' : p.live.total_keys ? 'orange' : 'red'}"></span>
      <span class="pt-name">${esc(p.name)}</span>
      ${p.api_format && p.api_format !== 'openai' ? `<span class="pt-fmt">${esc(p.api_format)}</span>` : ''}
      <span class="muted small">${fmtInt(p.live.total_keys)}</span>
    </button>`).join('') || '<div class="empty small">Belum ada provider.</div>';
  const m = $('#pool-select-mobile');
  m.innerHTML = state.pools.map((p) => `<option value="${p.id}">${esc(p.name)} · ${fmtInt(p.live.total_keys)} key${p.enabled ? '' : ' (nonaktif)'}</option>`).join('');
  if (typeof sel === 'number') m.value = String(sel);
}

function fillPoolSelects() {
  const opts = state.pools.map((p) => `<option value="${p.id}">${esc(p.name)} (/${esc(p.slug)})</option>`).join('');
  const keep = (el, html, fallback) => {
    const v = el.value;
    el.innerHTML = html;
    el.value = [...el.options].some((o) => o.value === v) ? v : fallback;
  };
  keep($('#gw-scope'), `<option value="">Semua provider (master)</option>${opts}`, '');
  keep($('#set-default-pool'), `<option value="">— tidak ada —</option>${opts}`, String(state.settings?.default_pool_id ?? ''));
  keep($('#term-pool'), `<option value="">Semua provider</option>${state.pools.map((p) => `<option value="${p.slug}">${esc(p.name)}</option>`).join('')}`, '');
  keep($('#ep-pool-select'),
    `<option value="auto">/v1 — auto-routing / sesuai key</option>${state.pools.map((p) => `<option value="${p.id}">/p/${esc(p.slug)}/v1 — ${esc(p.name)}</option>`).join('')}`,
    'auto');
}

function renderPoolSection(fetchDetail = false) {
  if (state.selectedPoolId == null || !poolById(state.selectedPoolId)) {
    const saved = Number(store.get('mtp_pool'));
    state.selectedPoolId = poolById(saved) ? saved : state.pools[0]?.id ?? null;
  }
  renderPoolTabs();
  const p = currentPool();
  $('#pool-empty').hidden = !!state.pools.length;
  $('#pool-detail').hidden = !p;
  if (!p) return;
  renderPoolHeader();
  fillPoolForm();
  showPdSub(state.pdSub);
  if (fetchDetail) loadPoolDetail();
}

state.pdSub = store.get('mtp_pd_sub') || 'ringkasan';
function showPdSub(sub) {
  state.pdSub = sub;
  $$('#pd-subnav .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.sub === sub));
  $$('.pd-pane').forEach((el) => { el.hidden = el.dataset.sub !== sub; });
  if (sub === 'ringkasan' && state.poolStats) drawChart($('#pd-chart'), state.poolStats.hourly ?? []);
}

function selectPool(id) {
  if (id === 'new') {
    openDrawer('pool-new');
    return;
  }
  state.selectedPoolId = Number(id);
  store.set('mtp_pool', String(id));
  state.keys = [];
  state.poolStats = null;
  $('#keys-tbody').innerHTML = '<tr><td colspan="8" class="empty">Memuat…</td></tr>';
  if (state.section !== 'pools') setSection('pools', false);
  renderPoolSection(true);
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
  $('#pf-headers').value = headersToText(p.extra_headers);
  $('#pf-auto-cache').checked = !!p.auto_cache;
  $('#pf-cache-key').checked = !!p.cache_key;
  $('#pf-sticky').value = String((p.sticky_wait_ms ?? 2000) / 1000);
  syncCacheRows();
}

/** Only show the cache switches that apply to the selected API format. */
function syncCacheRows() {
  const fmt = $('#pf-format').value;
  $('#pf-auto-cache-row').hidden = fmt !== 'anthropic';
  $('#pf-cache-key-row').hidden = fmt !== 'openai';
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
  $('#pd-keys-count').textContent = state.keys.length ? `(${state.keys.length})` : '';
  if (!state.keys.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">Belum ada key di provider ini. Klik <b>+ Tambah Key</b> atau <b>Hubungkan Akun OAuth</b>.</td></tr>';
    return;
  }
  tbody.innerHTML = state.keys.map((k) => {
    const err = k.last_error
      ? `<span class="err-text" title="${esc(k.last_error)} (${fmtInt(k.error_count)} error)">${esc(trunc(k.last_error, 26))}</span>`
      : '<span class="muted">—</span>';
    return `<tr data-id="${k.id}">
      <td><div class="key-cell">
        <span class="mono">${esc(k.key_masked)}</span>
        ${k.is_oauth ? `<span class="badge blue" title="Access token ${k.oauth_expires_at > Date.now() ? 'berlaku s/d ' + fmtTime(k.oauth_expires_at) : 'akan diperbarui saat dipakai'}">OAuth</span>`
          : k.label ? `<span class="label-chip" title="${esc(k.label)}">${esc(k.label)}</span>` : ''}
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
        ${k.is_oauth ? `<button class="btn tiny" type="button" data-action="oauth-refresh" data-id="${k.id}" title="Minta access token baru sekarang">Refresh</button>`
          : `<button class="btn tiny" type="button" data-action="reset-key" data-id="${k.id}">Reset</button>`}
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
    if (state.section === 'oauth') loadOAuth();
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
  if (prefix === 'pf') syncCacheRows();
}

/** {Name: value} ⇄ "Name: value" lines for the extra-headers textarea. */
const headersToText = (o) => Object.entries(o || {}).map(([k, v]) => `${k}: ${v}`).join('\n');

const authBody = (prefix) => ({
  api_format: $(`#${prefix}-format`).value,
  auth_style: $(`#${prefix}-auth`).value,
  auth_name: $(`#${prefix}-auth-name`).value.trim(),
});

/* ================= Drawer (form saja) ================= */

let drawerReturn = null;
function openDrawer(pane, opts = {}) {
  const d = $('#drawer');
  $$('.drawer-pane', d).forEach((el) => { el.hidden = el.dataset.pane !== pane; });
  const pe = $(`.drawer-pane[data-pane="${pane}"]`, d);
  $('#drawer-title').textContent = opts.title || pe.dataset.title || '';
  drawerReturn = document.activeElement;
  d.hidden = false;
  document.body.classList.add('drawer-open');
  if (pane === 'pool-new') initNewPoolForm();
  if (pane === 'add-keys') {
    const p = currentPool();
    $('#ak-pool').textContent = p ? `${p.name} (/${p.slug})` : '—';
  }
  if (pane === 'oauth-client') initClientForm(opts.client || null);
  if (pane === 'oauth-connect') initConnectForm(opts);
  setTimeout(() => pe.querySelector('input:not([type=hidden]):not([hidden]), select, textarea')?.focus(), 40);
}

function closeDrawer() {
  if ($('#drawer').hidden) return;
  $('#drawer').hidden = true;
  document.body.classList.remove('drawer-open');
  drawerReturn?.focus?.();
}

/* ================= OAuth ================= */

state.oauth = { clients: [], accounts: [], presets: null, redirect: '', loaded: false };
const GRANT_LABEL = {
  authorization_code: 'login browser (PKCE)',
  client_credentials: 'client credentials',
  refresh_token: 'refresh token manual',
};

async function loadOAuth() {
  try {
    const [c, a] = await Promise.all([api('/oauth/clients'), api('/oauth/accounts')]);
    if (!state.oauth.presets) state.oauth.presets = (await api('/oauth/presets')).presets;
    Object.assign(state.oauth, { clients: c.clients, redirect: c.redirect_uri, accounts: a.accounts, loaded: true });
    if (!state.pools.length) await loadPools();
    renderOAuth();
  } catch (e) {
    handleErr(e);
  }
}

function renderOAuth() {
  const o = state.oauth;
  $('#oc-redirect').textContent = o.redirect;
  $('#oc-count').textContent = String(o.clients.length);
  $('#oc-list').innerHTML = o.clients.length ? o.clients.map((c) => `
    <div class="gw-item">
      <div class="gw-main">
        <div class="gw-name">${esc(c.name)} <span class="badge gray">${esc(GRANT_LABEL[c.grant_type] || c.grant_type)}</span>
          ${c.accounts ? `<span class="badge blue">${fmtInt(c.accounts)} akun</span>` : ''}</div>
        <div class="oc-meta"><span>client_id <span class="mono">${esc(trunc(c.client_id, 40))}</span></span>
          <span>secret ${c.client_secret_set ? `<span class="mono">${esc(c.client_secret_hint)}</span>` : '—'}</span>
          <span class="mono">${esc(hostOf(c.token_url))}</span></div>
      </div>
      <div class="gw-actions">
        <button class="btn tiny primary" type="button" data-action="oc-connect" data-id="${c.id}">Hubungkan akun</button>
        <button class="btn tiny" type="button" data-action="oc-edit" data-id="${c.id}">Edit</button>
        <button class="btn tiny danger" type="button" data-action="oc-del" data-id="${c.id}">Hapus</button>
      </div>
    </div>`).join('')
    : '<div class="empty">Belum ada OAuth client. Klik <b>+ Tambah Client</b> dan pilih preset (Google / Microsoft Entra / Custom).</div>';

  $('#oa-count').textContent = String(o.accounts.length);
  const now = Date.now();
  $('#oa-list').innerHTML = o.accounts.length ? o.accounts.map((a) => {
    const exp = a.oauth_expires_at > now
      ? `<span class="muted small">s/d ${esc(fmtTime(a.oauth_expires_at))}</span>`
      : '<span class="muted small">diperbarui saat dipakai</span>';
    return `<tr>
      <td><b>${esc(a.oauth_subject || a.label || `#${a.id}`)}</b>${a.oauth_subject && a.label && a.label !== a.oauth_subject ? ` <span class="label-chip">${esc(a.label)}</span>` : ''}</td>
      <td>${esc(a.client_name || '—')}</td>
      <td><button class="btn tiny" type="button" data-action="open-pool" data-id="${a.pool_id}">${esc(a.pool_name || a.pool_slug || '?')}</button></td>
      <td>${statusBadge(a)}${a.last_error ? ` <span class="err-text small" title="${esc(a.last_error)}">${esc(trunc(a.last_error, 24))}</span>` : ''}</td>
      <td>${exp}</td>
      <td class="num">${fmtInt(a.total_requests)}</td>
      <td class="actions">
        <button class="btn tiny" type="button" data-action="oauth-refresh" data-id="${a.id}">Refresh</button>
        <button class="btn tiny" type="button" data-action="toggle-key" data-id="${a.id}" data-enabled="${a.enabled ? 1 : 0}">${a.enabled ? 'Jeda' : 'Lanjut'}</button>
        <button class="btn tiny danger" type="button" data-action="del-key" data-id="${a.id}">Hapus</button>
      </td></tr>`;
  }).join('') : '<tr><td colspan="7" class="empty">Belum ada akun OAuth. Buat client, lalu <b>Hubungkan akun</b>.</td></tr>';
}

function applyOAuthPreset(id, keepName = false) {
  const pr = state.oauth.presets?.[id];
  if (!pr) return;
  if (!keepName) $('#oc-name').value = pr.name;
  $('#oc-grant').value = pr.grant_type;
  $('#oc-auth').value = pr.auth_url;
  $('#oc-token').value = pr.token_url;
  $('#oc-scopes').value = pr.scopes;
  $('#oc-extra').value = pr.extra_params;
  $('#oc-hint').textContent = pr.hint || '';
  syncGrantRows();
}

function syncGrantRows() {
  const g = $('#oc-grant').value;
  $('#oc-auth-row').hidden = g !== 'authorization_code';
  $('#oc-extra-row').hidden = g !== 'authorization_code';
}

function initClientForm(client) {
  $('#oc-err').classList.add('hidden');
  const presets = state.oauth.presets || {};
  $('#oc-preset').innerHTML = Object.entries(presets).map(([k, v]) => `<option value="${k}">${esc(v.name)}</option>`).join('');
  $('#oc-redirect-2').textContent = state.oauth.redirect;
  $('#oc-id').value = client ? client.id : '';
  $('#oc-secret').value = '';
  if (client) {
    $('#drawer-title').textContent = `Edit OAuth Client`;
    $('#oc-preset').value = client.preset;
    $('#oc-hint').textContent = presets[client.preset]?.hint || '';
    $('#oc-name').value = client.name;
    $('#oc-grant').value = client.grant_type;
    $('#oc-auth').value = client.auth_url;
    $('#oc-token').value = client.token_url;
    $('#oc-cid').value = client.client_id;
    $('#oc-scopes').value = client.scopes;
    $('#oc-extra').value = client.extra_params;
    $('#oc-secret-hint').textContent = client.client_secret_set ? `Kosongkan untuk tetap memakai secret lama (${client.client_secret_hint}).` : '';
    syncGrantRows();
  } else {
    $('#oc-cid').value = '';
    $('#oc-secret-hint').textContent = 'Disimpan di database server, tidak pernah ditampilkan lagi.';
    $('#oc-preset').value = 'google';
    applyOAuthPreset('google');
  }
}

function initConnectForm({ clientId = null, poolId = null } = {}) {
  $('#ocon-err').classList.add('hidden');
  $('#ocon-rt').value = '';
  $('#ocon-label').value = '';
  const fill = () => {
    const cs = state.oauth.clients;
    $('#ocon-empty').hidden = !!cs.length;
    $('#ocon-submit').disabled = !cs.length;
    $('#ocon-client').innerHTML = cs.map((c) => `<option value="${c.id}">${esc(c.name)} — ${esc(GRANT_LABEL[c.grant_type])}</option>`).join('');
    if (clientId) $('#ocon-client').value = String(clientId);
    $('#ocon-pool').innerHTML = state.pools.map((p) => `<option value="${p.id}">${esc(p.name)} (/${esc(p.slug)})</option>`).join('');
    const target = poolId ?? (typeof state.selectedPoolId === 'number' ? state.selectedPoolId : null);
    if (target) $('#ocon-pool').value = String(target);
    syncConnect();
  };
  if (!state.oauth.loaded) loadOAuth().then(fill);
  else fill();
}

function syncConnect() {
  const c = state.oauth.clients.find((x) => String(x.id) === $('#ocon-client').value);
  const g = c?.grant_type;
  $('#ocon-rt-row').hidden = g !== 'refresh_token';
  $('#ocon-submit').textContent = g === 'authorization_code' ? 'Login & Hubungkan' : 'Hubungkan';
  $('#ocon-hint').textContent = g === 'authorization_code'
    ? 'Jendela login provider akan terbuka. Setelah login & izinkan, akun otomatis masuk ke provider yang dipilih.'
    : g === 'client_credentials' ? 'Gateway langsung meminta token dengan client ID & secret, lalu menyimpannya sebagai akun.'
    : g === 'refresh_token' ? 'Tempel refresh token. Gateway memvalidasinya dengan meminta access token sekarang.' : '';
}

window.addEventListener('message', (ev) => {
  if (ev.origin !== window.location.origin || ev.data?.type !== 'mtp-oauth') return;
  toast(ev.data.ok ? 'Akun OAuth terhubung' : 'Login OAuth gagal — lihat jendela login', ev.data.ok ? 'ok' : 'err');
  if (ev.data.ok) closeDrawer();
  if (state.section === 'oauth') loadOAuth();
  if (state.section === 'pools') { loadPoolDetail(); loadPools(); }
});

/* ================= Terminal (log live) ================= */

const term = { es: null, buf: [], paused: false, pending: [], max: 1000 };

function setTermStatus(text, cls) {
  const el = $('#term-status');
  el.textContent = `● ${text}`;
  el.className = `term-status ${cls}`;
}

const termMatch = (l) => (!$('#term-pool').value || l.pool_slug === $('#term-pool').value) && (!$('#term-errors').checked || l.status >= 400);

function termLine(l) {
  const time = new Date(l.ts).toLocaleTimeString('id-ID', { hour12: false });
  const sc = l.status >= 500 || !l.status ? 's5' : l.status >= 400 ? 's4' : 's2';
  const cache = l.input_tokens ? `${Math.round((l.cached_tokens / l.input_tokens) * 100)}%` : '-';
  const dur = l.duration_ms >= 1000 ? `${(l.duration_ms / 1000).toFixed(1)}s` : `${l.duration_ms}ms`;
  const pad = (v, n) => String(v ?? '').padEnd(n).slice(0, Math.max(n, String(v ?? '').length));
  return `<span class="ln"><span class="t">${esc(time)}</span> <span class="${sc}">${esc(String(l.status).padStart(3))}</span> `
    + `<span class="p">${esc(pad(l.pool_slug || '?', 12))}</span> <span class="m">${esc(pad(l.model || '-', 22))}</span> `
    + `<span class="d">in ${esc(pad(fmtCompact(l.input_tokens), 6))} out ${esc(pad(fmtCompact(l.output_tokens), 6))} cache ${esc(pad(cache, 4))} ${esc(dur.padStart(6))}</span>`
    + `${l.key ? ` <span class="d">key</span> ${esc(l.key)}` : ''}${l.gw_name ? ` <span class="d">gw</span> ${esc(l.gw_name)}` : ''}`
    + `${l.error ? ` <span class="e">${esc(l.error)}</span>` : ''}</span>`;
}

function renderTerm() {
  const box = $('#term');
  const rows = term.buf.filter(termMatch);
  box.innerHTML = rows.length ? rows.map(termLine).join('') : '<span class="empty-line">Menunggu request…</span>';
  box.scrollTop = box.scrollHeight;
}

function pushTerm(l) {
  term.buf.push(l);
  if (term.buf.length > term.max) term.buf.splice(0, term.buf.length - term.max);
  if (!termMatch(l)) return;
  const box = $('#term');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.querySelector('.empty-line')?.remove();
  box.insertAdjacentHTML('beforeend', termLine(l));
  while (box.childElementCount > term.max) box.firstElementChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function termStart() {
  renderTermCmds();
  if (term.es) return;
  try {
    const { logs } = await api('/logs?limit=200');
    term.buf = logs.reverse();
    renderTerm();
  } catch (e) {
    handleErr(e);
  }
  if (state.section !== 'terminal' || term.es) return;
  const es = new EventSource('/admin/api/logs/stream');
  term.es = es;
  setTermStatus('menyambung…', 'off');
  es.addEventListener('hello', () => setTermStatus(term.paused ? 'dijeda' : 'live', term.paused ? 'off' : 'live'));
  es.addEventListener('log', (ev) => {
    const l = JSON.parse(ev.data);
    if (term.buf.length && l.id <= term.buf[term.buf.length - 1].id) return;
    if (term.paused) {
      term.pending.push(l);
      setTermStatus(`dijeda · ${term.pending.length} baru`, 'off');
      return;
    }
    pushTerm(l);
  });
  es.onerror = () => setTermStatus('terputus — menyambung ulang', 'off');
}

function termStop() {
  term.es?.close();
  term.es = null;
}

function renderTermCmds() {
  const o = window.location.origin;
  const tok = state.termToken || 'mtpa_TOKEN_ANDA';
  $('#cmd-tui').textContent = `MTP_URL=${o} MTP_TOKEN=${tok} node tools/tui.mjs`;
  $('#cmd-docker').textContent = `docker compose exec -e MTP_URL=http://127.0.0.1:3600 -e MTP_TOKEN=${tok} multipool node tools/tui.mjs`;
  $('#cmd-plain').textContent = `MTP_URL=${o} MTP_TOKEN=${tok} node tools/tui.mjs --plain --errors | tee error.log`;
  $('#cmd-curl').textContent = `curl -N ${o}/admin/api/logs/stream \\\n  -H "Authorization: Bearer ${tok}"`;
  $('#term-token-hint').textContent = state.termToken ? 'token baru sudah disisipkan — salin sekarang, tidak ditampilkan lagi' : 'token disisipkan ke perintah di bawah';
}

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
  const poolOpts = (cur) => `<option value="" ${cur == null ? 'selected' : ''}>Semua provider (master)</option>`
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
      ? `⚠️ Key ini hanya untuk provider "${key.pool_slug}" — request ke provider "${target.slug}" akan ditolak 403.`
      : `Semua request ke Base URL ini masuk ke provider "${target.name}".`;
  } else if (key.pool_id != null) {
    const kp = poolById(key.pool_id);
    model = kp?.models?.[0] ?? model;
    hint = `Key ini khusus provider "${key.pool_slug}": semua request di /v1 otomatis masuk ke provider itu.`;
  } else {
    const p0 = state.pools.find((p) => p.models?.length) || state.pools[0];
    if (p0) model = `${p0.slug}/${p0.models?.[0] ?? 'NAMA-MODEL'}`;
    hint = 'Master key: provider dipilih otomatis dari model — prefix "slug/model", pola model, daftar model provider, lalu provider default. GET /v1/models menampilkan gabungan semua provider.';
  }
  $('#ep-hint').textContent = hint;
  $('#ep-curl').textContent = curlExample(base, key ? key.key : 'mtp_GANTI_DENGAN_GATEWAY_KEY', model);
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
    `# daftar semua pool\ncurl ${o}/admin/api/pools -H "Authorization: Bearer mtpa_..."\n\n` +
    `# buat provider baru\ncurl ${o}/admin/api/pools -H "Authorization: Bearer mtpa_..." \\\n` +
    `  -H "Content-Type: application/json" \\\n` +
    `  -d '{"slug":"openrouter","name":"OpenRouter","base_url":"https://openrouter.ai/api/v1"}'\n\n` +
    `# tambah key ke provider id 2\ncurl ${o}/admin/api/pools/2/keys -H "Authorization: Bearer mtpa_..." \\\n` +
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
    case 'usage-range':
      state.usageRange = btn.dataset.range;
      store.set('mtp_usage_range', state.usageRange);
      renderUsage();
      loadUsage();
      break;
    case 'usage-metric':
      state.usageMetric = btn.dataset.metric;
      store.set('mtp_usage_metric', state.usageMetric);
      renderUsage();
      break;
    case 'usage-csv':
      usageCsv();
      break;
    case 'open-pool':
      selectPool(id);
      break;
    case 'pool-new':
      openDrawer('pool-new');
      break;
    case 'drawer':
      openDrawer(btn.dataset.pane);
      break;
    case 'drawer-close':
      closeDrawer();
      break;
    case 'pd-sub':
      store.set('mtp_pd_sub', btn.dataset.sub);
      showPdSub(btn.dataset.sub);
      break;
    case 'open-pool-settings':
      selectPool(id);
      showPdSub('settings');
      break;
    case 'oauth-client-new':
      openDrawer('oauth-client');
      break;
    case 'oc-edit':
      openDrawer('oauth-client', { client: state.oauth.clients.find((c) => c.id === id) });
      break;
    case 'oc-connect':
      openDrawer('oauth-connect', { clientId: id });
      break;
    case 'oc-del':
      armDelete(btn, () => api(`/oauth/clients/${id}`, { method: 'DELETE' })
        .then(() => { toast('OAuth client dihapus'); loadOAuth(); })
        .catch(handleErr));
      break;
    case 'oauth-refresh':
      keyAction(`/keys/${id}/oauth/refresh`, { method: 'POST' }, 'Access token diperbarui');
      break;
    case 'term-pause':
      term.paused = !term.paused;
      btn.textContent = term.paused ? 'Lanjut' : 'Jeda';
      if (!term.paused) {
        for (const l of term.pending.splice(0)) pushTerm(l);
        setTermStatus('live', 'live');
      } else setTermStatus('dijeda', 'off');
      break;
    case 'term-clear':
      term.buf = [];
      renderTerm();
      break;
    case 'term-token':
      api('/tokens', { method: 'POST', body: { name: 'tui' } })
        .then((r) => { state.termToken = r.token; renderTermCmds(); toast('Token TUI dibuat & disisipkan ke perintah'); })
        .catch(handleErr);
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

  if (el.id === 'pool-select-mobile') {
    selectPool(Number(el.value));
    return;
  }
  if (el.id === 'term-pool' || el.id === 'term-errors') {
    renderTerm();
    return;
  }
  if (el.id === 'oc-preset') {
    if (!$('#oc-id').value) applyOAuthPreset(el.value);
    else $('#oc-hint').textContent = state.oauth.presets?.[el.value]?.hint || '';
    return;
  }
  if (el.id === 'oc-grant') {
    syncGrantRows();
    return;
  }
  if (el.id === 'ocon-client') {
    syncConnect();
    return;
  }
  if (el.id === 'u-model-pool') {
    state.usageModelPool = el.value;
    if (state.usage) renderUsageModels(state.usage, providerColors(state.usage.providers));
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
        extra_headers: $('#pn-headers').value,
      },
    });
    toast(`Provider "${r.slug}" dibuat — sekarang tambahkan key`);
    form.reset();
    $('#pn-preset').value = 'custom';
    applyFormat('pn', 'openai');
    closeDrawer();
    await loadPools();
    selectPool(r.id);
    showPdSub('keys');
    openDrawer('add-keys');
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
    auto_cache: $('#pf-auto-cache').checked,
    cache_key: $('#pf-cache-key').checked,
    sticky_wait_ms: Math.round(Math.max(0, Math.min(30, Number($('#pf-sticky').value) || 0)) * 1000),
    model_patterns: $('#pf-patterns').value,
    extra_headers: $('#pf-headers').value,
  }, 'Pengaturan provider disimpan');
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
    closeDrawer();
    await Promise.all([loadPoolDetail(), loadPools()]);
  } catch (e) {
    handleErr(e);
  } finally {
    busy(form, false);
  }
});

/* ---- OAuth client & connect ---- */

$('#oc-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const err = $('#oc-err');
  err.classList.add('hidden');
  const id = $('#oc-id').value;
  const body = {
    name: $('#oc-name').value.trim(),
    preset: $('#oc-preset').value,
    grant_type: $('#oc-grant').value,
    auth_url: $('#oc-auth').value.trim(),
    token_url: $('#oc-token').value.trim(),
    client_id: $('#oc-cid').value.trim(),
    scopes: $('#oc-scopes').value.trim(),
    extra_params: $('#oc-extra').value.trim(),
  };
  if ($('#oc-secret').value) body.client_secret = $('#oc-secret').value;
  busy(form, true);
  try {
    await api(id ? `/oauth/clients/${id}` : '/oauth/clients', { method: id ? 'PATCH' : 'POST', body });
    toast(id ? 'OAuth client disimpan' : 'OAuth client dibuat — sekarang hubungkan akun');
    closeDrawer();
    await loadOAuth();
  } catch (e) {
    if (e.status === 401) return;
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    busy(form, false);
  }
});

$('#ocon-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const err = $('#ocon-err');
  err.classList.add('hidden');
  const cid = $('#ocon-client').value;
  const c = state.oauth.clients.find((x) => String(x.id) === cid);
  if (!c) return;
  const body = { pool_id: Number($('#ocon-pool').value), label: $('#ocon-label').value.trim() };
  busy(form, true);
  try {
    if (c.grant_type === 'authorization_code') {
      const r = await api(`/oauth/clients/${cid}/authorize`, { method: 'POST', body });
      const w = window.open(r.url, 'mtp-oauth', 'width=520,height=720');
      const hint = $('#ocon-hint');
      if (!w) {
        hint.innerHTML = `Pop-up diblokir browser. <a href="${esc(r.url)}" target="_blank" rel="noopener">Buka halaman login</a>, lalu kembali ke sini.`;
      } else {
        hint.textContent = 'Selesaikan login di jendela baru… dashboard otomatis diperbarui.';
      }
    } else {
      if (c.grant_type === 'refresh_token') body.refresh_token = $('#ocon-rt').value.trim();
      await api(`/oauth/clients/${cid}/connect`, { method: 'POST', body });
      toast('Akun OAuth terhubung');
      closeDrawer();
      if (state.section === 'oauth') await loadOAuth();
      if (state.section === 'pools') await Promise.all([loadPoolDetail(), loadPools()]);
    }
  } catch (e) {
    if (e.status === 401) return;
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    busy(form, false);
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('#drawer').hidden) closeDrawer();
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
  else if (state.section === 'usage' && !$('#u-chart').classList.contains('hovering')) loadUsage();
  else if (state.section === 'pools' && typeof state.selectedPoolId === 'number') {
    loadPoolDetail();
    loadPools().then(renderPoolHeader);
  } else if (state.section === 'oauth' && $('#drawer').hidden) loadOAuth();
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
    if (state.usage && state.section === 'usage') {
      const colors = providerColors(state.usage.providers);
      renderUsageChart(state.usage, colors);
      renderCacheChart(state.usage, colors);
    }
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
