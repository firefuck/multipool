//! `multipool tui` — live provider stats + request log in the terminal.
//!
//!   MTP_URL=https://pool.example.com MTP_TOKEN=mtpa_... multipool tui
//!   multipool tui --url http://127.0.0.1:3600 --token mtpa_... [--pool zro] [--errors] [--plain]
//!
//! Keys: q quit · p next provider · e errors only · space pause · c clear · ↑/↓ PgUp/PgDn scroll · r reconnect
//! `--plain` (or when stdout is not a terminal): one line per request, good for `grep` or a file.

use crossterm::event::{Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::{cursor, execute, terminal};
use futures_util::StreamExt;
use serde_json::Value;
use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const HELP: &str = "multipool TUI

Pemakaian:
  MTP_URL=<url gateway> MTP_TOKEN=<token admin mtpa_...> multipool tui [opsi]

Opsi:
  --url <url>        URL gateway (default: $MTP_URL atau http://127.0.0.1:3600)
  --token <mtpa_..>  token admin REST API (default: $MTP_TOKEN) — buat di Setting → API & Token
  --pool <slug>      filter awal per provider
  --errors           hanya tampilkan request gagal
  --history <n>      jumlah log awal yang dimuat (default 200)
  --plain            mode baris (otomatis kalau output bukan terminal)

Tombol: q keluar · p ganti provider · e hanya error · spasi jeda · c bersihkan · ↑↓ PgUp PgDn gulir · r sambung ulang";

struct Opts {
    base: String,
    token: String,
    pool: Option<String>,
    errors: bool,
    history: usize,
    plain: bool,
    color: bool,
}

#[derive(Default)]
struct State {
    pools: Vec<Value>,
    logs: Vec<Value>, // chronological
    pool_filter: Option<String>,
    errors_only: bool,
    paused: bool,
    pending: Vec<Value>,
    scroll: usize,
    conn: String,
    last_error: String,
    last_id: i64,
}

fn parse_opts(args: &[String]) -> Result<Opts, String> {
    let flag = |n: &str| args.iter().any(|a| a == &format!("--{n}"));
    let opt = |n: &str| -> Option<String> {
        let i = args.iter().position(|a| a == &format!("--{n}"))?;
        args.get(i + 1).filter(|v| !v.starts_with("--")).cloned()
    };
    if flag("help") || flag("h") {
        return Err(HELP.into());
    }
    let env = |a: &str, b: &str| std::env::var(a).ok().filter(|s| !s.is_empty()).or_else(|| std::env::var(b).ok().filter(|s| !s.is_empty()));
    let base = opt("url").or_else(|| env("MTP_URL", "ZRP_URL")).unwrap_or_else(|| "http://127.0.0.1:3600".into());
    let token = opt("token").or_else(|| env("MTP_TOKEN", "ZRP_TOKEN")).unwrap_or_default();
    if !(token.starts_with("mtpa_") || token.starts_with("zra_")) {
        return Err("Token admin wajib: set MTP_TOKEN=mtpa_... atau --token mtpa_... (buat di dashboard: Setting → API & Token).".into());
    }
    let plain = flag("plain") || !std::io::stdout().is_terminal();
    Ok(Opts {
        base: base.trim_end_matches('/').to_string(),
        token,
        pool: opt("pool"),
        errors: flag("errors"),
        history: opt("history").and_then(|s| s.parse().ok()).unwrap_or(200).min(500),
        plain,
        color: !plain && std::env::var("NO_COLOR").is_err(),
    })
}

pub fn run(args: &[String]) -> anyhow::Result<()> {
    let opts = match parse_opts(args) {
        Ok(o) => o,
        Err(msg) => {
            let help = msg.starts_with("multipool TUI");
            if help {
                println!("{msg}");
                return Ok(());
            }
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?.block_on(main_async(opts))
}

// ---- formatting ---------------------------------------------------------------------------

struct Paint(bool);
impl Paint {
    fn c(&self, code: &str, s: &str) -> String {
        if self.0 {
            format!("\x1b[{code}m{s}\x1b[0m")
        } else {
            s.to_string()
        }
    }
}

fn fit(s: &str, w: usize, right: bool) -> String {
    let n = s.chars().count();
    if n > w {
        if w <= 1 {
            return s.chars().take(w).collect();
        }
        return format!("{}…", s.chars().take(w - 1).collect::<String>());
    }
    let pad = " ".repeat(w - n);
    if right {
        format!("{pad}{s}")
    } else {
        format!("{s}{pad}")
    }
}

fn compact(n: i64) -> String {
    let f = n as f64;
    if f >= 1e9 {
        format!("{:.1}G", f / 1e9)
    } else if f >= 1e6 {
        format!("{:.1}M", f / 1e6)
    } else if f >= 1e3 {
        format!("{:.1}k", f / 1e3)
    } else {
        n.to_string()
    }
}

fn pct(x: f64) -> String {
    format!("{}%", (x * 100.0).round() as i64)
}

fn hhmmss(ts_ms: i64) -> String {
    use chrono::TimeZone;
    chrono::Local.timestamp_millis_opt(ts_ms).single().map(|t| t.format("%H:%M:%S").to_string()).unwrap_or_default()
}

fn ms(v: i64) -> String {
    if v >= 1000 {
        format!("{:.1}s", v as f64 / 1000.0)
    } else {
        format!("{v}ms")
    }
}

fn i(v: &Value, k: &str) -> i64 {
    v.get(k).and_then(Value::as_i64).unwrap_or(0)
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn status_color(st: i64) -> &'static str {
    if st >= 500 || st == 0 {
        "31"
    } else if st >= 400 {
        "33"
    } else {
        "32"
    }
}

fn log_line(p: &Paint, l: &Value, width: usize) -> String {
    let inp = i(l, "input_tokens");
    let cache = if inp > 0 { pct(i(l, "cached_tokens") as f64 / inp as f64) } else { "-".into() };
    let key = if s(l, "key").is_empty() { String::new() } else { format!("key {}", s(l, "key")) };
    let gw = if s(l, "gw_name").is_empty() { String::new() } else { format!("gw {}", s(l, "gw_name")) };
    let st = i(l, "status");
    let cols: Vec<(String, usize, bool, Option<&str>)> = vec![
        (hhmmss(i(l, "ts")), 8, false, None),
        (st.to_string(), 3, true, Some(status_color(st))),
        (if s(l, "pool_slug").is_empty() { "?".into() } else { s(l, "pool_slug").into() }, 12, false, None),
        (if s(l, "model").is_empty() { "-".into() } else { s(l, "model").into() }, 22, false, None),
        (format!("in {}", compact(inp)), 9, false, None),
        (format!("out {}", compact(i(l, "output_tokens"))), 9, false, None),
        (format!("cache {cache}"), 10, false, None),
        (ms(i(l, "duration_ms")), 7, true, None),
        (key, 18, false, None),
        (gw, 16, false, None),
    ];
    let mut out = String::new();
    let mut used = 0;
    for (v, w, right, color) in cols {
        if used + w + 1 > width {
            break;
        }
        let cell = fit(&v, w, right);
        out.push_str(&match color {
            Some(c) => p.c(c, &cell),
            None => cell,
        });
        out.push(' ');
        used += w + 1;
    }
    let err = s(l, "error");
    if !err.is_empty() && used + 8 < width {
        out.push_str(&p.c("31", &fit(err, width - used - 1, false)));
    }
    out
}

fn plain_line(l: &Value) -> String {
    let mut parts = vec![
        hhmmss(i(l, "ts")),
        i(l, "status").to_string(),
        if s(l, "pool_slug").is_empty() { "?".into() } else { s(l, "pool_slug").into() },
        if s(l, "model").is_empty() { "-".into() } else { s(l, "model").into() },
        format!("in={}", i(l, "input_tokens")),
        format!("out={}", i(l, "output_tokens")),
        format!("cached={}", i(l, "cached_tokens")),
        format!("ms={}", i(l, "duration_ms")),
    ];
    if !s(l, "key").is_empty() {
        parts.push(format!("key={}", s(l, "key")));
    }
    if !s(l, "gw_name").is_empty() {
        parts.push(format!("gw={}", s(l, "gw_name")));
    }
    if !s(l, "error").is_empty() {
        parts.push(format!("err=\"{}\"", s(l, "error")));
    }
    parts.join(" ")
}

fn matches(st: &State, l: &Value) -> bool {
    st.pool_filter.as_deref().map(|f| s(l, "pool_slug") == f).unwrap_or(true) && (!st.errors_only || i(l, "status") >= 400)
}

fn render(o: &Opts, st: &State) {
    let p = Paint(o.color);
    let (w, h) = terminal::size().map(|(w, h)| (w as usize, h as usize)).unwrap_or((100, 30));
    let mut lines: Vec<String> = vec![];
    let live = if st.conn == "live" { p.c("32", "● live") } else { p.c("33", &format!("● {}", st.conn)) };
    let now = crate::db::now_ms();
    lines.push(format!("{} {}  {}", p.c("7", &fit(&format!(" MULTIPOOL  {}", o.base), w.saturating_sub(22), false)), live, p.c("2", &hhmmss(now))));
    let head = format!(
        "{} {} {} {} {} {} {} {}",
        fit("PROVIDER", 14, false),
        fit("FORMAT", 9, false),
        fit("KEY a/c/d", 10, false),
        fit("LIVE", 7, false),
        fit("REQ 24J", 8, true),
        fit("ERR", 5, true),
        fit("CACHE", 6, true),
        fit("TOKEN", 8, true)
    );
    lines.push(p.c("2", &fit(&head, w, false)));
    let max_rows = st.pools.len().min((h / 3).max(1));
    for pool in st.pools.iter().take(max_rows) {
        let slug = s(pool, "slug");
        let enabled = pool.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        let sel = st.pool_filter.as_deref() == Some(slug);
        let name = fit(&format!("{} {slug}", if sel { "▶" } else if enabled { "●" } else { "○" }), 14, false);
        let name = if sel { p.c("36", &name) } else if enabled { name } else { p.c("2", &name) };
        let l = &pool["last24h"];
        let lv = &pool["live"];
        let errs = i(l, "errors");
        let err_cell = fit(&errs.to_string(), 5, true);
        lines.push(format!(
            "{name} {} {}/{}/{}  {} {} {} {} {}",
            fit(if s(pool, "api_format").is_empty() { "openai" } else { s(pool, "api_format") }, 9, false),
            p.c("32", &fit(&i(lv, "active_keys").to_string(), 2, true)),
            p.c("33", &fit(&i(lv, "cooldown_keys").to_string(), 2, true)),
            p.c("31", &fit(&i(lv, "dead_keys").to_string(), 2, true)),
            fit(&format!("{}/{}", i(lv, "inflight"), i(lv, "queued")), 7, false),
            fit(&i(l, "requests").to_string(), 8, true),
            if errs > 0 { p.c("31", &err_cell) } else { err_cell },
            fit(&pct(pool.get("cache_hit_rate_24h").and_then(Value::as_f64).unwrap_or(0.0)), 6, true),
            fit(&compact(i(l, "input_tokens") + i(l, "output_tokens")), 8, true),
        ));
    }
    if st.pools.len() > max_rows {
        lines.push(p.c("2", &format!("  +{} provider lain", st.pools.len() - max_rows)));
    }
    let mut filt = vec![
        format!("provider: {}", st.pool_filter.as_deref().unwrap_or("semua")),
        format!("error saja: {}", if st.errors_only { "ya" } else { "tidak" }),
    ];
    if st.paused {
        filt.push(p.c("33", &format!("DIJEDA ({} baru)", st.pending.len())));
    }
    if st.scroll > 0 {
        filt.push(p.c("33", &format!("↑ {}", st.scroll)));
    }
    lines.push(p.c("2", &"─".repeat(w)));
    lines.push(format!("{}  {}", p.c("1", "LOG"), filt.join("  ·  ")));
    let footer = p.c("2", &fit(" q keluar · p provider · e error · spasi jeda · c bersihkan · ↑↓ gulir · r sambung ulang", w, false));
    let room = h.saturating_sub(lines.len() + 1 + usize::from(!st.last_error.is_empty())).max(1);
    let vis: Vec<&Value> = st.logs.iter().filter(|l| matches(st, l)).collect();
    let end = vis.len().saturating_sub(st.scroll);
    let start = end.saturating_sub(room);
    let slice = &vis[start..end];
    for l in slice {
        lines.push(log_line(&p, l, w));
    }
    for k in slice.len()..room {
        lines.push(if k == 0 && vis.is_empty() { p.c("2", "  menunggu request…") } else { String::new() });
    }
    if !st.last_error.is_empty() {
        lines.push(p.c("31", &fit(&st.last_error, w, false)));
    }
    lines.push(footer);
    let mut out = std::io::stdout().lock();
    let _ = write!(out, "\x1b[H{}\x1b[J", lines.iter().map(|l| format!("{l}\x1b[K")).collect::<Vec<_>>().join("\r\n"));
    let _ = out.flush();
}

// ---- data ---------------------------------------------------------------------------------------

async fn get_json(http: &reqwest::Client, o: &Opts, path: &str) -> Result<Value, String> {
    let res = http
        .get(format!("{}{path}", o.base))
        .bearer_auth(&o.token)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if res.status().as_u16() == 401 {
        return Err("401: token admin ditolak (cek MTP_TOKEN)".into());
    }
    if !res.status().is_success() {
        return Err(format!("{path}: HTTP {}", res.status().as_u16()));
    }
    res.json::<Value>().await.map_err(|e| e.to_string())
}

fn add_log(o: &Opts, st: &mut State, l: Value) {
    if o.plain && matches(st, &l) {
        println!("{}", plain_line(&l));
    }
    if st.paused {
        st.pending.push(l);
    } else {
        st.logs.push(l);
        let n = st.logs.len();
        if n > 2000 {
            st.logs.drain(..n - 2000);
        }
        if st.scroll > 0 {
            st.scroll += 1; // keep the viewport still while scrolled up
        }
    }
}

async fn stream_loop(http: reqwest::Client, o: Arc<Opts>, st: Arc<Mutex<State>>, dirty: Arc<tokio::sync::Notify>, reconnect: Arc<tokio::sync::Notify>) {
    let mut backoff = 1000u64;
    loop {
        let res = http.get(format!("{}/admin/api/logs/stream", o.base)).bearer_auth(&o.token).header("accept", "text/event-stream").send().await;
        let err = match res {
            Ok(r) if r.status().as_u16() == 401 => "401: token admin ditolak (cek MTP_TOKEN)".to_string(),
            Ok(r) if !r.status().is_success() => format!("stream HTTP {}", r.status().as_u16()),
            Ok(r) => {
                {
                    let mut s = st.lock().unwrap();
                    s.conn = "live".into();
                    s.last_error.clear();
                }
                backoff = 1000;
                dirty.notify_one();
                let mut body = r.bytes_stream();
                let mut buf: Vec<u8> = vec![];
                let end_reason = loop {
                    tokio::select! {
                        _ = reconnect.notified() => break "sambung ulang".to_string(),
                        chunk = body.next() => match chunk {
                            None => break "stream ditutup server".to_string(),
                            Some(Err(e)) => break e.to_string(),
                            Some(Ok(c)) => {
                                buf.extend_from_slice(&c);
                                while let Some(pos) = buf.windows(2).position(|w| w == b"\n\n") {
                                    let block: Vec<u8> = buf.drain(..pos + 2).collect();
                                    let text = String::from_utf8_lossy(&block);
                                    let ev = text.lines().find_map(|l| l.strip_prefix("event: ")).unwrap_or("");
                                    let data = text.lines().find_map(|l| l.strip_prefix("data: "));
                                    if ev == "log" {
                                        if let Some(Ok(v)) = data.map(serde_json::from_str::<Value>) {
                                            let mut s = st.lock().unwrap();
                                            let id = i(&v, "id");
                                            if id > s.last_id {
                                                s.last_id = id;
                                                add_log(&o, &mut s, v);
                                            }
                                        }
                                        dirty.notify_one();
                                    }
                                }
                            }
                        }
                    }
                };
                end_reason
            }
            Err(e) => e.to_string(),
        };
        {
            let mut s = st.lock().unwrap();
            s.conn = "terputus".into();
            s.last_error = format!("stream: {err} — coba lagi {} dtk", backoff / 1000);
            if o.plain {
                eprintln!("{}", s.last_error);
            }
        }
        if o.plain && err.contains("401") {
            std::process::exit(1);
        }
        dirty.notify_one();
        tokio::time::sleep(Duration::from_millis(backoff)).await;
        backoff = (backoff * 2).min(15_000);
        st.lock().unwrap().conn = "menyambung…".into();
    }
}

struct Screen;
impl Screen {
    fn enter() -> Screen {
        let _ = terminal::enable_raw_mode();
        let _ = execute!(std::io::stdout(), terminal::EnterAlternateScreen, cursor::Hide);
        Screen
    }
}
impl Drop for Screen {
    fn drop(&mut self) {
        let _ = execute!(std::io::stdout(), cursor::Show, terminal::LeaveAlternateScreen);
        let _ = terminal::disable_raw_mode();
    }
}

async fn main_async(o: Opts) -> anyhow::Result<()> {
    let http = reqwest::Client::builder().build()?;
    let o = Arc::new(o);
    let st = Arc::new(Mutex::new(State {
        pool_filter: o.pool.clone(),
        errors_only: o.errors,
        conn: "menyambung…".into(),
        ..Default::default()
    }));

    // initial load
    let pools = get_json(&http, &o, "/admin/api/pools").await;
    let pools = match pools {
        Ok(v) => v,
        Err(e) => {
            eprintln!("Gagal terhubung ke {}: {e}", o.base);
            std::process::exit(1);
        }
    };
    st.lock().unwrap().pools = pools["pools"].as_array().cloned().unwrap_or_default();
    if o.history > 0 {
        if let Ok(v) = get_json(&http, &o, &format!("/admin/api/logs?limit={}", o.history)).await {
            let mut logs = v["logs"].as_array().cloned().unwrap_or_default();
            logs.reverse();
            let mut s = st.lock().unwrap();
            s.last_id = logs.last().map(|l| i(l, "id")).unwrap_or(0);
            if o.plain {
                for l in logs.iter().filter(|l| matches(&s, l)) {
                    println!("{}", plain_line(l));
                }
            }
            s.logs = logs;
        }
    }

    let dirty = Arc::new(tokio::sync::Notify::new());
    let reconnect = Arc::new(tokio::sync::Notify::new());
    tokio::spawn(stream_loop(http.clone(), o.clone(), st.clone(), dirty.clone(), reconnect.clone()));
    {
        let (http, o, st, dirty) = (http.clone(), o.clone(), st.clone(), dirty.clone());
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(3));
            loop {
                t.tick().await;
                match get_json(&http, &o, "/admin/api/pools").await {
                    Ok(v) => {
                        let mut s = st.lock().unwrap();
                        s.pools = v["pools"].as_array().cloned().unwrap_or_default();
                        if s.last_error.starts_with("pools") {
                            s.last_error.clear();
                        }
                    }
                    Err(e) => st.lock().unwrap().last_error = format!("pools: {e}"),
                }
                dirty.notify_one();
            }
        });
    }

    if o.plain {
        tokio::signal::ctrl_c().await?;
        return Ok(());
    }

    let _screen = Screen::enter();
    let mut events = EventStream::new();
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        render(&o, &st.lock().unwrap());
        tokio::select! {
            _ = tick.tick() => {}
            _ = dirty.notified() => { tokio::time::sleep(Duration::from_millis(60)).await; }
            ev = events.next() => {
                let Some(Ok(ev)) = ev else { break };
                if let Event::Key(KeyEvent { code, modifiers, kind, .. }) = ev {
                    if kind == KeyEventKind::Release { continue; }
                    let page = terminal::size().map(|(_, h)| h as usize).unwrap_or(30).saturating_sub(10).max(1);
                    let mut s = st.lock().unwrap();
                    let vis = s.logs.iter().filter(|l| matches(&s, l)).count();
                    match code {
                        KeyCode::Char('q') => break,
                        KeyCode::Char('c') if modifiers.contains(KeyModifiers::CONTROL) => break,
                        KeyCode::Char('p') => {
                            let mut slugs: Vec<Option<String>> = vec![None];
                            slugs.extend(s.pools.iter().map(|p| Some(s_owned(p, "slug"))));
                            let idx = slugs.iter().position(|x| *x == s.pool_filter).unwrap_or(0);
                            s.pool_filter = slugs[(idx + 1) % slugs.len()].clone();
                            s.scroll = 0;
                        }
                        KeyCode::Char('e') => { s.errors_only = !s.errors_only; s.scroll = 0; }
                        KeyCode::Char(' ') => {
                            s.paused = !s.paused;
                            if !s.paused {
                                let pending: Vec<Value> = s.pending.drain(..).collect();
                                s.logs.extend(pending);
                            }
                        }
                        KeyCode::Char('c') => { s.logs.clear(); s.scroll = 0; }
                        KeyCode::Char('r') => reconnect.notify_one(),
                        KeyCode::Char('g') => s.scroll = 0,
                        KeyCode::Up => s.scroll = (s.scroll + 1).min(vis),
                        KeyCode::Down => s.scroll = s.scroll.saturating_sub(1),
                        KeyCode::PageUp => s.scroll = (s.scroll + page).min(vis),
                        KeyCode::PageDown => s.scroll = s.scroll.saturating_sub(page),
                        _ => {}
                    }
                }
            }
        }
    }
    Ok(())
}

fn s_owned(v: &Value, k: &str) -> String {
    s(v, k).to_string()
}
