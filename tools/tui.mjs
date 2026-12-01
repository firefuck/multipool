#!/usr/bin/env node
// multipool TUI — live provider stats + request log in your terminal. Zero dependencies.
//
//   MTP_URL=https://pool.example.com MTP_TOKEN=mtpa_... node tools/tui.mjs
//   node tools/tui.mjs --url http://127.0.0.1:3600 --token mtpa_... [--pool zro] [--errors] [--plain]
//
// Keys: q quit · p next provider · e errors only · space pause · c clear · ↑/↓ PgUp/PgDn scroll · r reconnect
// --plain (or when stdout is not a TTY): one line per request, good for `| grep` or `> file.log`.

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
if (flag('help') || flag('h')) {
  console.log(`multipool TUI

Pemakaian:
  MTP_URL=<url gateway> MTP_TOKEN=<token admin mtpa_...> node tools/tui.mjs [opsi]

Opsi:
  --url <url>       URL gateway (default: $MTP_URL atau http://127.0.0.1:3600)
  --token <mtpa_..>  token admin REST API (default: $MTP_TOKEN) — buat di Setting → API & Token
  --pool <slug>     filter awal per provider
  --errors          hanya tampilkan request gagal
  --history <n>     jumlah log awal yang dimuat (default 200)
  --plain           mode baris (otomatis kalau output bukan terminal)

Tombol: q keluar · p ganti provider · e hanya error · spasi jeda · c bersihkan · ↑↓ PgUp PgDn gulir · r sambung ulang`);
  process.exit(0);
}

const BASE = String(opt('url', process.env.MTP_URL || process.env.ZRP_URL || 'http://127.0.0.1:3600')).replace(/\/+$/, '');
const TOKEN = opt('token', process.env.MTP_TOKEN || process.env.ZRP_TOKEN || '');
const PLAIN = flag('plain') || !process.stdout.isTTY;
const COLOR = !PLAIN && !process.env.NO_COLOR;
const HISTORY = Math.min(500, Math.max(0, Number(opt('history', 200)) || 0));

if (!TOKEN.startsWith('mtpa_') && !TOKEN.startsWith('zra_')) {
  console.error('Token admin wajib: set MTP_TOKEN=mtpa_... atau --token mtpa_... (buat di dashboard: Setting → API & Token).');
  process.exit(2);
}

const headers = { authorization: `Bearer ${TOKEN}`, accept: 'application/json' };
const state = {
  pools: [],
  logs: [], // chronological
  poolFilter: opt('pool', null),
  errorsOnly: flag('errors'),
  paused: false,
  pending: [], // arrived while paused
  scroll: 0, // lines from bottom
  conn: 'menyambung…',
  lastError: '',
};

// ---- formatting -----------------------------------------------------------------
const esc = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { dim: esc('2'), bold: esc('1'), red: esc('31'), green: esc('32'), yellow: esc('33'), blue: esc('34'), cyan: esc('36'), inv: esc('7') };
const fit = (s, w, right = false) => {
  s = String(s ?? '');
  if (s.length > w) return w <= 1 ? s.slice(0, w) : `${s.slice(0, w - 1)}…`;
  return right ? s.padStart(w) : s.padEnd(w);
};
const compact = (n) => {
  n = Number(n) || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}G`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
};
const pct = (x) => `${Math.round((Number(x) || 0) * 100)}%`;
const hhmmss = (ts) => new Date(ts).toTimeString().slice(0, 8);
const ms = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v}ms`);
const statusColor = (s) => (s >= 500 || s === 0 ? c.red : s >= 400 ? c.yellow : c.green);

function logLine(l, width) {
  const cache = l.input_tokens ? pct(l.cached_tokens / l.input_tokens) : '-';
  const cols = [
    [hhmmss(l.ts), 8],
    [l.status, 3, true, statusColor(l.status)],
    [l.pool_slug || '?', 12],
    [l.model || '-', 22],
    [`in ${compact(l.input_tokens)}`, 9],
    [`out ${compact(l.output_tokens)}`, 9],
    [`cache ${cache}`, 10],
    [ms(l.duration_ms), 7, true],
    [l.key ? `key ${l.key}` : '', 18],
    [l.gw_name ? `gw ${l.gw_name}` : '', 16],
  ];
  let out = '';
  let used = 0;
  for (const [v, w, right, color] of cols) {
    if (used + w + 1 > width) break;
    const cell = fit(v, w, right);
    out += (color ? color(cell) : cell) + ' ';
    used += w + 1;
  }
  if (l.error && used + 8 < width) out += c.red(fit(l.error, width - used - 1));
  return out;
}

function plainLine(l) {
  return [hhmmss(l.ts), l.status, l.pool_slug || '?', l.model || '-', `in=${l.input_tokens}`, `out=${l.output_tokens}`,
    `cached=${l.cached_tokens}`, `ms=${l.duration_ms}`, l.key ? `key=${l.key}` : '', l.gw_name ? `gw=${l.gw_name}` : '', l.error ? `err="${l.error}"` : '']
    .filter(Boolean).join(' ');
}

const visible = () => state.logs.filter((l) => (!state.poolFilter || l.pool_slug === state.poolFilter) && (!state.errorsOnly || l.status >= 400));

// ---- screen ---------------------------------------------------------------------------
let renderTimer = null;
const scheduleRender = () => {
  if (PLAIN || renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render();
  }, 60);
};

function render() {
  const W = process.stdout.columns || 100;
  const H = process.stdout.rows || 30;
  const lines = [];
  const live = state.conn === 'live' ? c.green('● live') : c.yellow(`● ${state.conn}`);
  lines.push(c.inv(fit(` MULTIPOOL  ${BASE}`, W - 22)) + ' ' + live + '  ' + c.dim(hhmmss(Date.now())));

  // provider table
  const head = `${fit('PROVIDER', 14)} ${fit('FORMAT', 9)} ${fit('KEY a/c/d', 10)} ${fit('LIVE', 7)} ${fit('REQ 24J', 8, true)} ${fit('ERR', 5, true)} ${fit('CACHE', 6, true)} ${fit('TOKEN', 8, true)}`;
  lines.push(c.dim(fit(head, W)));
  const maxRows = Math.max(1, Math.min(state.pools.length, Math.floor(H / 3)));
  for (const p of state.pools.slice(0, maxRows)) {
    const l = p.last24h || {};
    const lv = p.live || {};
    const sel = state.poolFilter === p.slug;
    const name = fit(`${sel ? '▶' : p.enabled ? '●' : '○'} ${p.slug}`, 14);
    const row = `${sel ? c.cyan(name) : p.enabled ? name : c.dim(name)} ${fit(p.api_format || 'openai', 9)} `
      + `${c.green(fit(lv.active_keys, 2, true))}/${c.yellow(fit(lv.cooldown_keys, 2, true))}/${c.red(fit(lv.dead_keys, 2, true))}  `
      + `${fit(`${lv.inflight}/${lv.queued}`, 7)} ${fit(l.requests, 8, true)} ${(l.errors ? c.red : (x) => x)(fit(l.errors, 5, true))} `
      + `${fit(pct(p.cache_hit_rate_24h), 6, true)} ${fit(compact((l.input_tokens || 0) + (l.output_tokens || 0)), 8, true)}`;
    lines.push(row);
  }
  if (state.pools.length > maxRows) lines.push(c.dim(`  +${state.pools.length - maxRows} provider lain`));

  // log header
  const filt = [
    `provider: ${state.poolFilter || 'semua'}`,
    `error saja: ${state.errorsOnly ? 'ya' : 'tidak'}`,
    state.paused ? c.yellow(`DIJEDA (${state.pending.length} baru)`) : '',
    state.scroll ? c.yellow(`↑ ${state.scroll}`) : '',
  ].filter(Boolean).join('  ·  ');
  lines.push(c.dim('─'.repeat(Math.max(0, W))));
  lines.push(`${c.bold('LOG')}  ${filt}`);

  const footer = c.dim(fit(' q keluar · p provider · e error · spasi jeda · c bersihkan · ↑↓ gulir · r sambung ulang', W));
  const room = Math.max(1, H - lines.length - 1 - (state.lastError ? 1 : 0));
  const vis = visible();
  const end = Math.max(0, vis.length - state.scroll);
  const slice = vis.slice(Math.max(0, end - room), end);
  for (const l of slice) lines.push(logLine(l, W));
  for (let i = slice.length; i < room; i++) lines.push(i === 0 && !vis.length ? c.dim('  menunggu request…') : '');
  if (state.lastError) lines.push(c.red(fit(state.lastError, W)));
  lines.push(footer);

  process.stdout.write('\x1b[H' + lines.map((l) => `${l}\x1b[K`).join('\n') + '\x1b[J');
}

// ---- data ------------------------------------------------------------------------------
async function getJson(path) {
  const res = await fetch(BASE + path, { headers, signal: AbortSignal.timeout(10_000) });
  if (res.status === 401) throw new Error('401: token admin ditolak (cek MTP_TOKEN)');
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

async function pollPools() {
  try {
    state.pools = (await getJson('/admin/api/pools')).pools;
    if (state.lastError.startsWith('pools')) state.lastError = '';
  } catch (e) {
    state.lastError = `pools: ${e.message}`;
  }
  scheduleRender();
}

function addLog(l) {
  if (state.paused) {
    state.pending.push(l);
  } else {
    state.logs.push(l);
    if (state.logs.length > 2000) state.logs.splice(0, state.logs.length - 2000);
    if (state.scroll) state.scroll++; // keep the viewport still while scrolled up
  }
  if (PLAIN && (!state.poolFilter || l.pool_slug === state.poolFilter) && (!state.errorsOnly || l.status >= 400)) {
    process.stdout.write(plainLine(l) + '\n');
  }
  scheduleRender();
}

let streamAbort = null;
let lastId = 0;
async function stream() {
  let backoff = 1000;
  for (;;) {
    streamAbort = new AbortController();
    try {
      const res = await fetch(`${BASE}/admin/api/logs/stream`, { headers: { ...headers, accept: 'text/event-stream' }, signal: streamAbort.signal });
      if (res.status === 401) throw new Error('401: token admin ditolak (cek MTP_TOKEN)');
      if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`);
      state.conn = 'live';
      state.lastError = '';
      backoff = 1000;
      scheduleRender();
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev === 'log' && data) {
            const l = JSON.parse(data);
            if (l.id > lastId) {
              lastId = l.id;
              addLog(l);
            }
          }
        }
      }
      throw new Error('stream ditutup server');
    } catch (e) {
      if (e.name === 'AbortError' && quitting) return;
      state.conn = 'terputus';
      state.lastError = `stream: ${e.message} — coba lagi ${Math.round(backoff / 1000)} dtk`;
      scheduleRender();
      if (PLAIN) process.stderr.write(state.lastError + '\n');
      if (/401/.test(e.message) && PLAIN) process.exit(1);
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(15_000, backoff * 2);
      state.conn = 'menyambung…';
    }
  }
}

// ---- input & lifecycle ------------------------------------------------------------------
let quitting = false;
function quit(code = 0) {
  quitting = true;
  streamAbort?.abort();
  if (!PLAIN) process.stdout.write('\x1b[?25h\x1b[?1049l');
  process.exit(code);
}

function cyclePool() {
  const slugs = [null, ...state.pools.map((p) => p.slug)];
  const i = slugs.indexOf(state.poolFilter);
  state.poolFilter = slugs[(i + 1) % slugs.length];
  state.scroll = 0;
}

function onKey(k) {
  const page = Math.max(1, (process.stdout.rows || 30) - 10);
  if (k === 'q' || k === '\u0003') return quit(0);
  if (k === 'p') cyclePool();
  else if (k === 'e') { state.errorsOnly = !state.errorsOnly; state.scroll = 0; }
  else if (k === ' ') {
    state.paused = !state.paused;
    if (!state.paused) {
      for (const l of state.pending.splice(0)) state.logs.push(l);
    }
  } else if (k === 'c') { state.logs = []; state.scroll = 0; }
  else if (k === 'r') streamAbort?.abort();
  else if (k === '\x1b[A') state.scroll = Math.min(visible().length, state.scroll + 1);
  else if (k === '\x1b[B') state.scroll = Math.max(0, state.scroll - 1);
  else if (k === '\x1b[5~') state.scroll = Math.min(visible().length, state.scroll + page);
  else if (k === '\x1b[6~') state.scroll = Math.max(0, state.scroll - page);
  else if (k === 'g') state.scroll = 0;
  render();
}

async function main() {
  try {
    await pollPools();
    if (state.lastError.includes('401')) throw new Error(state.lastError);
    if (HISTORY) {
      const { logs } = await getJson(`/admin/api/logs?limit=${HISTORY}`);
      state.logs = logs.reverse();
      lastId = state.logs.at(-1)?.id || 0;
      if (PLAIN) for (const l of state.logs) if ((!state.poolFilter || l.pool_slug === state.poolFilter) && (!state.errorsOnly || l.status >= 400)) process.stdout.write(plainLine(l) + '\n');
    }
  } catch (e) {
    console.error(`Gagal terhubung ke ${BASE}: ${e.message}`);
    process.exit(1);
  }

  if (!PLAIN) {
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J');
    process.stdout.on('resize', () => render());
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', onKey);
    }
    setInterval(render, 1000).unref(); // clock + cooldown freshness
    render();
  }
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => quit(0));
  process.on('uncaughtException', (e) => {
    if (!PLAIN) process.stdout.write('\x1b[?25h\x1b[?1049l');
    console.error(e);
    process.exit(1);
  });
  setInterval(pollPools, 3000);
  stream();
}

main();
