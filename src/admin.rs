//! Admin REST API (`/admin/api/*`), OAuth callback page and the embedded dashboard.

use crate::adapters::{self, API_FORMATS, AUTH_STYLES};
use crate::auth;
use crate::db::{normalize_base_url, now_ms, PoolRow, KEY_COLS};
use crate::oauth::{self, mask_token, ClientRow, GRANT_TYPES};
use crate::pool::{KeyPool, LiveSnapshot};
use crate::proxy::{self, cached_models, json_response};
use crate::AppState;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{HeaderMap, Request, Response, StatusCode};
use axum::middleware::{self, Next};
use axum::routing::{delete, get, patch, post};
use axum::Router;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

type App = Arc<AppState>;
type Resp = Response<Body>;
type Q = Query<HashMap<String, String>>;

#[derive(rust_embed::RustEmbed)]
#[folder = "public/"]
struct Assets;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

// ---- small helpers ---------------------------------------------------------------------------

fn ok() -> Resp {
    json_response(200, &json!({ "ok": true }))
}
fn bad(msg: impl Into<String>) -> Resp {
    json_response(400, &json!({ "error": msg.into() }))
}
fn not_found(what: &str) -> Resp {
    json_response(404, &json!({ "error": format!("{what} tidak ditemukan") }))
}
fn body_json(b: &Bytes) -> Map<String, Value> {
    match serde_json::from_slice::<Value>(b) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    }
}
/// Present and not null (JS `b.x != null`).
fn has(b: &Map<String, Value>, k: &str) -> bool {
    b.get(k).map(|v| !v.is_null()).unwrap_or(false)
}
fn js_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        o => o.to_string(),
    }
}
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
/// JS `Number(v)`.
fn js_num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if s.trim().is_empty() => Some(0.0),
        Value::String(s) => s.trim().parse().ok(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}
fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
fn mask_key(k: &str) -> String {
    let c: Vec<char> = k.chars().collect();
    if c.len() <= 8 {
        k.into()
    } else {
        format!("{}...{}", c[..4].iter().collect::<String>(), c[c.len() - 4..].iter().collect::<String>())
    }
}
fn ratio(a: i64, b: i64) -> f64 {
    if b > 0 {
        a as f64 / b as f64
    } else {
        0.0
    }
}
fn iso(ms: i64) -> String {
    // civil-from-days (UTC) → "YYYY-MM-DDTHH:MM:SS.mmmZ" like Date#toISOString
    let days = ms.div_euclid(DAY);
    let rem = ms.rem_euclid(DAY);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / HOUR,
        (rem % HOUR) / 60_000,
        (rem % 60_000) / 1000,
        rem % 1000
    )
}

// ---- presenters ------------------------------------------------------------------------------

fn key_view(row: &crate::db::KeyRow, inflight: i64, now: i64) -> Value {
    let status = if !row.enabled {
        "paused"
    } else if row.status == "dead" {
        "dead"
    } else if row.cooldown_until > now {
        "cooldown"
    } else {
        "active"
    };
    let masked = if row.oauth_client_id.is_some() {
        let who = [row.oauth_subject.clone(), row.label.clone()].into_iter().find(|s| !s.is_empty()).unwrap_or_else(|| format!("#{}", row.id));
        format!("OAuth · {who}")
    } else {
        mask_key(&row.key)
    };
    json!({
        "id": row.id, "pool_id": row.pool_id, "label": row.label, "key_masked": masked,
        "enabled": row.enabled, "status": status, "concurrency_limit": row.concurrency_limit,
        "inflight": inflight, "cooldown_remaining_ms": (row.cooldown_until - now).max(0),
        "last_error": row.last_error, "error_count": row.error_count, "total_requests": row.total_requests,
        "total_input_tokens": row.total_input_tokens, "total_output_tokens": row.total_output_tokens,
        "total_cached_tokens": row.total_cached_tokens,
        "cache_hit_rate": ratio(row.total_cached_tokens, row.total_input_tokens),
        "last_used_at": row.last_used_at,
        "is_oauth": row.oauth_client_id.is_some(), "oauth_client_id": row.oauth_client_id,
        "oauth_subject": row.oauth_subject, "oauth_expires_at": row.oauth_expires_at,
        "oauth_has_refresh": !row.oauth_refresh_token.is_empty(),
    })
}

#[derive(Default, Clone, Copy)]
struct Agg {
    requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cached_tokens: i64,
    errors: i64,
}

impl Agg {
    fn json(&self) -> Value {
        json!({ "requests": self.requests, "input_tokens": self.input_tokens, "output_tokens": self.output_tokens,
                "cached_tokens": self.cached_tokens, "errors": self.errors })
    }
    fn from_row(r: &rusqlite::Row, off: usize) -> rusqlite::Result<Agg> {
        Ok(Agg { requests: r.get(off)?, input_tokens: r.get(off + 1)?, output_tokens: r.get(off + 2)?, cached_tokens: r.get(off + 3)?, errors: r.get(off + 4)? })
    }
}

const AGG_COLS: &str = "COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_tokens),0), \
    COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0)";

fn per24h_by_pool(app: &AppState) -> HashMap<i64, Agg> {
    let since = now_ms() - DAY;
    app.db
        .with(|c| {
            let mut st = c.prepare_cached(&format!("SELECT pool_id, {AGG_COLS} FROM request_log WHERE ts >= ? GROUP BY pool_id"))?;
            let rows = st.query_map([since], |r| Ok((r.get::<_, Option<i64>>(0)?.unwrap_or(0), Agg::from_row(r, 1)?)))?;
            rows.collect::<rusqlite::Result<HashMap<_, _>>>()
        })
        .unwrap_or_default()
}

fn default_pool_id(app: &AppState) -> i64 {
    app.db.setting_or("default_pool_id", "0").parse().unwrap_or(0)
}

fn pool_view(app: &AppState, p: &Arc<KeyPool>, agg: Option<&Agg>) -> Value {
    let c = p.cfg();
    let l = agg.copied().unwrap_or_default();
    json!({
        "id": c.id, "slug": c.slug, "name": c.name, "base_url": c.base_url, "api_format": c.api_format,
        "auth_style": c.auth_style, "auth_name": c.auth_name, "supports_models": adapters::uses_models(&c),
        "enabled": c.enabled, "routing_mode": c.routing_mode, "queue_timeout_ms": c.queue_timeout_ms,
        "failback": c.failback, "model_patterns": c.model_patterns, "auto_cache": c.auto_cache,
        "cache_key": c.cache_key, "sticky_wait_ms": c.sticky_wait_ms, "models": cached_models(&c),
        "models_cached_at": c.models_cached_at, "is_default": default_pool_id(app) == c.id,
        "created_at": c.created_at, "live": p.live_snapshot(), "last24h": l.json(),
        "cache_hit_rate_24h": ratio(l.cached_tokens, l.input_tokens),
    })
}

fn stats_for(app: &AppState, pool: Option<i64>) -> Value {
    let now = now_ms();
    let day_ago = now - DAY;
    let start_of_day = now.div_euclid(DAY) * DAY;
    let range = |since: Option<i64>| -> Agg {
        app.db
            .with(|c| {
                let sql = format!("SELECT {AGG_COLS} FROM request_log WHERE (?1 IS NULL OR ts >= ?1) AND (?2 IS NULL OR pool_id = ?2)");
                c.prepare_cached(&sql)?.query_row(params![since, pool], |r| Agg::from_row(r, 0))
            })
            .unwrap_or_default()
    };
    let today = range(Some(start_of_day));
    let last24h = range(Some(day_ago));
    let totals = range(None);
    let buckets: HashMap<i64, (i64, i64)> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(
                "SELECT (ts / 3600000) * 3600000 AS bucket, COUNT(*), COALESCE(SUM(input_tokens + output_tokens),0)
                 FROM request_log WHERE ts >= ?1 AND (?2 IS NULL OR pool_id = ?2) GROUP BY bucket ORDER BY bucket",
            )?;
            let rows = st.query_map(params![day_ago, pool], |r| Ok((r.get::<_, i64>(0)?, (r.get(1)?, r.get(2)?))))?;
            rows.collect()
        })
        .unwrap_or_default();
    let mut hourly = vec![];
    let mut b = day_ago.div_euclid(HOUR) * HOUR;
    while b <= now {
        let (req, tok) = buckets.get(&b).copied().unwrap_or((0, 0));
        hourly.push(json!({ "hour": iso(b), "requests": req, "tokens": tok }));
        b += HOUR;
    }
    let mut live = LiveSnapshot::default();
    let pools: Vec<Arc<KeyPool>> = match pool {
        None => app.pools.all(),
        Some(id) => app.pools.get(id).into_iter().collect(),
    };
    for p in &pools {
        live.add(&p.live_snapshot());
    }
    let top_models: Vec<Value> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(
                "SELECT model, COUNT(*) AS requests, COALESCE(SUM(input_tokens + output_tokens),0) FROM request_log
                 WHERE ts >= ?1 AND model != '' AND (?2 IS NULL OR pool_id = ?2) GROUP BY model ORDER BY requests DESC LIMIT 8",
            )?;
            let rows = st.query_map(params![day_ago, pool], |r| {
                Ok(json!({ "model": r.get::<_, String>(0)?, "requests": r.get::<_, i64>(1)?, "tokens": r.get::<_, i64>(2)? }))
            })?;
            rows.collect()
        })
        .unwrap_or_default();
    json!({
        "pool_id": pool, "today": today.json(), "last24h": last24h.json(), "totals": totals.json(),
        "cache_hit_rate_24h": ratio(last24h.cached_tokens, last24h.input_tokens),
        "hourly": hourly, "live": live, "top_models": top_models,
    })
}

// ---- pool input validation -----------------------------------------------------------------------

fn valid_slug(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase() || c.is_ascii_digit())
        && s.len() <= 40
        && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn pool_input(app: &AppState, b: &Map<String, Value>, base: Option<&PoolRow>) -> Result<PoolRow, String> {
    let mut out = base.cloned().unwrap_or(PoolRow {
        api_format: "openai".into(),
        auth_style: "bearer".into(),
        enabled: true,
        routing_mode: "affinity".into(),
        queue_timeout_ms: 30000,
        failback: true,
        auto_cache: true,
        sticky_wait_ms: 2000,
        models_cache: "[]".into(),
        ..Default::default()
    });
    if has(b, "slug") {
        out.slug = js_str(&b["slug"]).trim().to_lowercase();
    }
    if !valid_slug(&out.slug) {
        return Err("slug wajib: huruf kecil/angka/-/_ (maks 40), mis. \"openrouter\"".into());
    }
    if ["v1", "admin", "api", "healthz"].contains(&out.slug.as_str()) {
        return Err(format!("slug \"{}\" tidak boleh dipakai", out.slug));
    }
    if let Some(clash) = app.db.pool_by_slug(&out.slug) {
        if base.map(|b| b.id) != Some(clash.id) {
            return Err(format!("slug \"{}\" sudah dipakai pool lain", out.slug));
        }
    }
    if has(b, "name") {
        out.name = take(js_str(&b["name"]).trim(), 100);
    }
    if out.name.is_empty() {
        out.name = out.slug.clone();
    }
    if has(b, "base_url") {
        out.base_url = normalize_base_url(&js_str(&b["base_url"])).map_err(|e| format!("base_url tidak valid: {e}"))?;
    }
    if out.base_url.is_empty() {
        return Err("base_url wajib, mis. https://openrouter.ai/api/v1".into());
    }
    if has(b, "api_format") {
        let f = js_str(&b["api_format"]);
        if !API_FORMATS.contains(&f.as_str()) {
            return Err(format!("api_format: {}", API_FORMATS.join(" | ")));
        }
        // switching format without explicit auth → that format's usual auth
        if f != out.api_format && !has(b, "auth_style") {
            let (s, n) = adapters::format_auth_default(&f);
            out.auth_style = s.into();
            out.auth_name = n.into();
        }
        out.api_format = f;
    }
    if has(b, "auth_style") {
        let mut style = js_str(&b["auth_style"]);
        if style == "x-api-key" {
            style = "header".into();
            out.auth_name = "x-api-key".into();
        }
        if !AUTH_STYLES.contains(&style.as_str()) {
            return Err(format!("auth_style: {}", AUTH_STYLES.join(" | ")));
        }
        if style == "bearer" {
            out.auth_name.clear();
        }
        out.auth_style = style;
    }
    if has(b, "auth_name") && out.auth_style != "bearer" {
        out.auth_name = js_str(&b["auth_name"]).trim().to_string();
    }
    let header_ok = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    let param_ok = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c));
    if out.auth_style == "header" && !header_ok(&out.auth_name) {
        return Err("auth_name: nama header wajib, mis. x-api-key".into());
    }
    if out.auth_style == "query" && !param_ok(&out.auth_name) {
        return Err("auth_name: nama query param wajib, mis. key".into());
    }
    if out.auth_style == "header" && ["host", "content-length", "content-type", "cookie"].contains(&out.auth_name.to_lowercase().as_str()) {
        return Err(format!("auth_name \"{}\" tidak boleh dipakai", out.auth_name));
    }
    if has(b, "routing_mode") {
        let m = js_str(&b["routing_mode"]);
        if !["affinity", "no_rotate", "round_robin"].contains(&m.as_str()) {
            return Err("routing_mode tidak valid".into());
        }
        out.routing_mode = m;
    }
    if has(b, "queue_timeout_ms") {
        match js_num(&b["queue_timeout_ms"]) {
            Some(t) if t.is_finite() && (1000.0..=300000.0).contains(&t) => out.queue_timeout_ms = t.round() as i64,
            _ => return Err("queue_timeout_ms 1000–300000".into()),
        }
    }
    if has(b, "failback") {
        out.failback = js_truthy(&b["failback"]);
    }
    if has(b, "auto_cache") {
        out.auto_cache = js_truthy(&b["auto_cache"]);
    }
    if has(b, "cache_key") {
        out.cache_key = js_truthy(&b["cache_key"]);
    }
    if has(b, "sticky_wait_ms") {
        match js_num(&b["sticky_wait_ms"]) {
            Some(w) if w.is_finite() && (0.0..=30000.0).contains(&w) => out.sticky_wait_ms = w.round() as i64,
            _ => return Err("sticky_wait_ms 0–30000".into()),
        }
    }
    if has(b, "enabled") {
        out.enabled = js_truthy(&b["enabled"]);
    }
    if has(b, "model_patterns") {
        let src = match &b["model_patterns"] {
            Value::Array(a) => a.iter().map(js_str).collect::<Vec<_>>().join("\n"),
            v => js_str(v),
        };
        out.model_patterns = src
            .split(|c| c == '\n' || c == ',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(100)
            .collect::<Vec<_>>()
            .join("\n");
    }
    Ok(out)
}

// ---- auth middleware --------------------------------------------------------------------------

async fn require_admin(State(app): State<App>, req: Request<Body>, next: Next) -> Resp {
    match auth::read_admin_user(&app.db, req.headers()) {
        Some(user) => {
            let mut req = req;
            req.extensions_mut().insert(AdminUser(user));
            next.run(req).await
        }
        None => json_response(401, &json!({ "error": "belum login" })),
    }
}

#[derive(Clone)]
struct AdminUser(String);

fn client_ip(app: &AppState, headers: &HeaderMap, peer: SocketAddr) -> String {
    if app.trust_proxy {
        if let Some(f) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            if let Some(first) = f.split(',').next().map(str::trim).filter(|s| !s.is_empty()) {
                return first.to_string();
            }
        }
    }
    peer.ip().to_string()
}

fn public_base(app: &AppState, headers: &HeaderMap) -> String {
    if let Ok(p) = std::env::var("PUBLIC_URL") {
        if !p.trim().is_empty() {
            return p.trim().trim_end_matches('/').to_string();
        }
    }
    let h = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).map(|s| s.split(',').next().unwrap_or("").trim().to_string());
    let proto = if app.trust_proxy { h("x-forwarded-proto").filter(|s| !s.is_empty()).unwrap_or("http".into()) } else { "http".into() };
    let host = if app.trust_proxy { h("x-forwarded-host").filter(|s| !s.is_empty()).or_else(|| h("host")) } else { h("host") };
    format!("{proto}://{}", host.unwrap_or_else(|| "localhost".into()))
}

fn redirect_uri(app: &AppState, headers: &HeaderMap) -> String {
    format!("{}/admin/oauth/callback", public_base(app, headers))
}

// ---- routes ------------------------------------------------------------------------------------

pub fn router(app: App) -> Router<App> {
    let open = Router::new()
        .route("/admin/api/login", post(login))
        .route("/admin/api/logout", post(logout));
    let api = Router::new()
        .route("/admin/api/session", get(session))
        .route("/admin/api/password", post(password))
        .route("/admin/api/tokens", get(tokens_list).post(tokens_create))
        .route("/admin/api/tokens/:id", delete(tokens_delete))
        .route("/admin/api/pools", get(pools_list).post(pools_create))
        .route("/admin/api/pools/:pid", get(pool_get).patch(pool_patch).delete(pool_delete))
        .route("/admin/api/pools/:pid/models/refresh", post(pool_models_refresh))
        .route("/admin/api/pools/:pid/stats", get(pool_stats))
        .route("/admin/api/pools/:pid/keys", get(pool_keys).post(pool_keys_add))
        .route("/admin/api/keys", get(keys_list).post(keys_add))
        .route("/admin/api/keys/:id", patch(key_patch).delete(key_delete))
        .route("/admin/api/keys/:id/reset", post(key_reset))
        .route("/admin/api/keys/:id/oauth/refresh", post(key_oauth_refresh))
        .route("/admin/api/gateway-keys", get(gw_list).post(gw_create))
        .route("/admin/api/gateway-keys/:id", patch(gw_patch).delete(gw_delete))
        .route("/admin/api/settings", get(settings_get).patch(settings_patch))
        .route("/admin/api/stats", get(stats))
        .route("/admin/api/usage", get(usage))
        .route("/admin/api/logs", get(logs_recent))
        .route("/admin/api/logs/stream", get(logs_stream))
        .route("/admin/api/oauth/presets", get(oauth_presets))
        .route("/admin/api/oauth/clients", get(oauth_clients).post(oauth_client_create))
        .route("/admin/api/oauth/clients/:id", patch(oauth_client_patch).delete(oauth_client_delete))
        .route("/admin/api/oauth/clients/:id/connect", post(oauth_connect))
        .route("/admin/api/oauth/clients/:id/authorize", post(oauth_authorize))
        .route("/admin/api/oauth/accounts", get(oauth_accounts))
        .route_layer(middleware::from_fn_with_state(app.clone(), require_admin));
    Router::new()
        .route("/admin", get(asset_index))
        .route("/admin/app.js", get(asset_js))
        .route("/admin/style.css", get(asset_css))
        .route("/admin/oauth/callback", get(oauth_callback))
        .merge(open)
        .merge(api)
}

fn asset(name: &str, ctype: &str) -> Resp {
    match Assets::get(name) {
        Some(f) => Response::builder()
            .header("content-type", ctype)
            .header("cache-control", "no-store")
            .body(Body::from(f.data.into_owned()))
            .unwrap(),
        None => json_response(404, &json!({ "error": "not found" })),
    }
}
async fn asset_index() -> Resp {
    asset("index.html", "text/html; charset=utf-8")
}
async fn asset_js() -> Resp {
    asset("app.js", "text/javascript; charset=utf-8")
}
async fn asset_css() -> Resp {
    asset("style.css", "text/css; charset=utf-8")
}

// ---- auth ----

async fn login(State(app): State<App>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, body: Bytes) -> Resp {
    let ip = client_ip(&app, &headers, peer);
    if !app.limiter.allowed(&ip) {
        return json_response(429, &json!({ "error": "terlalu banyak percobaan, tunggu 60 detik" }));
    }
    let b = body_json(&body);
    let user = b.get("user").map(js_str).unwrap_or_default();
    let pass = b.get("password").map(js_str).unwrap_or_default();
    let admin_user = app.db.setting_or("admin_user", "admin");
    let ok_user = user == admin_user;
    let ok_pass = auth::verify_password(&pass, &app.db.setting_or("admin_pass_hash", ""));
    if !ok_user || !ok_pass {
        app.limiter.failure(&ip);
        return json_response(401, &json!({ "error": "user atau password salah" }));
    }
    app.limiter.clear(&ip);
    let cookie = auth::session_cookie(&auth::issue_session(&app.db, &admin_user), app.trust_proxy);
    let mut r = json_response(200, &json!({ "ok": true }));
    r.headers_mut().insert("set-cookie", cookie.parse().unwrap());
    r
}

async fn logout() -> Resp {
    let mut r = ok();
    r.headers_mut().insert("set-cookie", auth::clear_cookie().parse().unwrap());
    r
}

async fn session(axum::Extension(u): axum::Extension<AdminUser>) -> Resp {
    json_response(200, &json!({ "user": u.0 }))
}

async fn password(State(app): State<App>, body: Bytes) -> Resp {
    let b = body_json(&body);
    let old = b.get("old_password").map(js_str).unwrap_or_default();
    let new = b.get("new_password").map(js_str).unwrap_or_default();
    if !auth::verify_password(&old, &app.db.setting_or("admin_pass_hash", "")) {
        return bad("password lama salah");
    }
    if new.chars().count() < 4 {
        return bad("password baru minimal 4 karakter");
    }
    app.db.set_setting("admin_pass_hash", &auth::hash_password(&new));
    ok()
}

// ---- admin API tokens ----

async fn tokens_list(State(app): State<App>) -> Resp {
    let tokens: Vec<Value> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached("SELECT id, token_hint, name, last_used_at, created_at FROM admin_tokens ORDER BY id")?;
            let rows = st.query_map([], |r| {
                Ok(json!({ "id": r.get::<_, i64>(0)?, "token_hint": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
                           "last_used_at": r.get::<_, i64>(3)?, "created_at": r.get::<_, i64>(4)? }))
            })?;
            rows.collect()
        })
        .unwrap_or_default();
    json_response(200, &json!({ "tokens": tokens }))
}

async fn tokens_create(State(app): State<App>, body: Bytes) -> Resp {
    let b = body_json(&body);
    let (id, token) = auth::create_admin_token(&app.db, &b.get("name").map(js_str).unwrap_or_default());
    json_response(200, &json!({ "id": id, "token": token }))
}

async fn tokens_delete(State(app): State<App>, Path(id): Path<String>) -> Resp {
    let n = app.db.with(|c| c.execute("DELETE FROM admin_tokens WHERE id = ?", [id.parse::<i64>().unwrap_or(-1)])).unwrap_or(0);
    if n == 0 {
        return not_found("token");
    }
    ok()
}

// ---- pools ----

fn pid(s: &str) -> i64 {
    s.parse::<i64>().unwrap_or(-1)
}

async fn pools_list(State(app): State<App>) -> Resp {
    let agg = per24h_by_pool(&app);
    let list: Vec<Value> = app.pools.all().iter().map(|p| pool_view(&app, p, agg.get(&p.id))).collect();
    json_response(200, &json!({ "pools": list }))
}

async fn pools_create(State(app): State<App>, body: Bytes) -> Resp {
    let b = body_json(&body);
    let data = match pool_input(&app, &b, None) {
        Ok(d) => d,
        Err(e) => return bad(e),
    };
    let id = app
        .db
        .with(|c| {
            c.execute(
                "INSERT INTO pools (slug, name, base_url, api_format, auth_style, auth_name, enabled, routing_mode, queue_timeout_ms, failback, model_patterns,
                   auto_cache, cache_key, sticky_wait_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![data.slug, data.name, data.base_url, data.api_format, data.auth_style, data.auth_name, data.enabled as i64, data.routing_mode,
                        data.queue_timeout_ms, data.failback as i64, data.model_patterns, data.auto_cache as i64, data.cache_key as i64,
                        data.sticky_wait_ms, now_ms()],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap_or(0);
    if app.pools.get(default_pool_id(&app)).is_none() {
        app.db.set_setting("default_pool_id", &id.to_string());
    }
    app.pools.reload();
    json_response(200, &json!({ "id": id, "slug": data.slug }))
}

async fn pool_get(State(app): State<App>, Path(p): Path<String>) -> Resp {
    match app.pools.get(pid(&p)) {
        Some(pool) => json_response(200, &pool_view(&app, &pool, per24h_by_pool(&app).get(&pool.id))),
        None => not_found("pool"),
    }
}

async fn pool_patch(State(app): State<App>, Path(p): Path<String>, body: Bytes) -> Resp {
    let Some(row) = app.db.get_pool(pid(&p)) else { return not_found("pool") };
    let data = match pool_input(&app, &body_json(&body), Some(&row)) {
        Ok(d) => d,
        Err(e) => return bad(e),
    };
    let _ = app.db.with(|c| {
        c.execute(
            "UPDATE pools SET slug=?, name=?, base_url=?, api_format=?, auth_style=?, auth_name=?, enabled=?, routing_mode=?, queue_timeout_ms=?,
               failback=?, model_patterns=?, auto_cache=?, cache_key=?, sticky_wait_ms=? WHERE id=?",
            params![data.slug, data.name, data.base_url, data.api_format, data.auth_style, data.auth_name, data.enabled as i64, data.routing_mode,
                    data.queue_timeout_ms, data.failback as i64, data.model_patterns, data.auto_cache as i64, data.cache_key as i64,
                    data.sticky_wait_ms, row.id],
        )?;
        if data.base_url != row.base_url || data.auth_style != row.auth_style {
            c.execute("UPDATE pools SET models_cache = '[]', models_cached_at = 0 WHERE id = ?", [row.id])?;
        }
        Ok(())
    });
    app.pools.reload();
    ok()
}

async fn pool_delete(State(app): State<App>, Path(p): Path<String>) -> Resp {
    let id = pid(&p);
    if app.db.get_pool(id).is_none() {
        return not_found("pool");
    }
    let _ = app.db.with(|c| {
        c.execute_batch("BEGIN")?;
        c.execute("DELETE FROM upstream_keys WHERE pool_id = ?", [id])?;
        c.execute("DELETE FROM gateway_keys WHERE pool_id = ?", [id])?; // scoped keys would be useless
        c.execute("DELETE FROM pools WHERE id = ?", [id])?;
        c.execute_batch("COMMIT")
    });
    if default_pool_id(&app) == id {
        let next = app.db.list_pools().first().map(|p| p.id.to_string()).unwrap_or_else(|| "0".into());
        app.db.set_setting("default_pool_id", &next);
    }
    app.pools.reload();
    ok()
}

async fn pool_models_refresh(State(app): State<App>, Path(p): Path<String>) -> Resp {
    let Some(pool) = app.pools.get(pid(&p)) else { return not_found("pool") };
    match proxy::refresh_models(&app, &pool).await {
        Ok(models) => json_response(200, &json!({ "models": models })),
        Err(e) => json_response(502, &json!({ "error": format!("gagal ambil daftar model: {e}") })),
    }
}

async fn pool_stats(State(app): State<App>, Path(p): Path<String>) -> Resp {
    let Some(pool) = app.pools.get(pid(&p)) else { return not_found("pool") };
    json_response(200, &stats_for(&app, Some(pool.id)))
}

// ---- upstream keys ----

fn list_keys(app: &AppState, pool_id: Option<i64>) -> Vec<Value> {
    let now = now_ms();
    let rows = match pool_id {
        Some(id) => app.db.keys_of_pool(id),
        None => app.db.all_keys(),
    };
    rows.iter()
        .map(|r| {
            let inflight = app.pools.get(r.pool_id).map(|p| p.inflight_of(r.id)).unwrap_or(0);
            key_view(r, inflight, now)
        })
        .collect()
}

fn add_keys(app: &AppState, pool_id: i64, b: &Map<String, Value>) -> Resp {
    let Some(pool) = app.pools.get(pool_id) else { return not_found("pool") };
    let src = match b.get("keys") {
        Some(Value::Array(a)) => a.iter().map(js_str).collect::<Vec<_>>().join("\n"),
        Some(v) if js_truthy(v) => js_str(v),
        _ => String::new(),
    };
    let lines: Vec<String> = src.split('\n').map(|s| s.trim_end_matches('\r').trim().to_string()).filter(|s| !s.is_empty()).collect();
    if lines.is_empty() {
        return bad("tidak ada key yang dikirim");
    }
    if lines.len() > 500 {
        return bad("maksimal 500 key sekali tambah");
    }
    let label = take(&b.get("label").map(js_str).unwrap_or_default(), 100);
    let now = now_ms();
    let added = app
        .db
        .with(|c| {
            c.execute_batch("BEGIN")?;
            let mut added = 0;
            for k in &lines {
                added += c
                    .prepare_cached("INSERT OR IGNORE INTO upstream_keys (key, label, pool_id, created_at) VALUES (?, ?, ?, ?)")?
                    .execute(params![k, label, pool.id, now])?;
            }
            c.execute_batch("COMMIT")?;
            Ok(added)
        })
        .unwrap_or(0);
    pool.reload_keys();
    json_response(200, &json!({ "added": added, "duplicates": lines.len() - added }))
}

async fn pool_keys(State(app): State<App>, Path(p): Path<String>) -> Resp {
    if app.pools.get(pid(&p)).is_none() {
        return not_found("pool");
    }
    json_response(200, &json!({ "keys": list_keys(&app, Some(pid(&p))) }))
}

async fn pool_keys_add(State(app): State<App>, Path(p): Path<String>, body: Bytes) -> Resp {
    add_keys(&app, pid(&p), &body_json(&body))
}

async fn keys_list(State(app): State<App>, Query(q): Q) -> Resp {
    let pool = q.get("pool_id").filter(|s| !s.is_empty()).map(|s| pid(s));
    json_response(200, &json!({ "keys": list_keys(&app, pool) }))
}

async fn keys_add(State(app): State<App>, body: Bytes) -> Resp {
    let b = body_json(&body);
    let pool_id = match b.get("pool_id").filter(|v| !v.is_null()) {
        Some(v) => js_num(v).map(|n| n as i64).unwrap_or(-1),
        None => default_pool_id(&app),
    };
    add_keys(&app, pool_id, &b)
}

async fn key_patch(State(app): State<App>, Path(id): Path<String>, body: Bytes) -> Resp {
    let id = pid(&id);
    let b = body_json(&body);
    let mut limit = None;
    if has(&b, "concurrency_limit") {
        match js_num(&b["concurrency_limit"]) {
            Some(n) if n.fract() == 0.0 && (1.0..=100.0).contains(&n) => limit = Some(n as i64),
            _ => return bad("concurrency_limit harus 1–100"),
        }
    }
    let label = has(&b, "label").then(|| take(&js_str(&b["label"]), 100));
    let enabled = has(&b, "enabled").then(|| js_truthy(&b["enabled"]) as i64);
    let n = app
        .db
        .with(|c| {
            c.execute(
                "UPDATE upstream_keys SET label = COALESCE(?, label), enabled = COALESCE(?, enabled), concurrency_limit = COALESCE(?, concurrency_limit) WHERE id = ?",
                params![label, enabled, limit, id],
            )
        })
        .unwrap_or(0);
    if n == 0 {
        return not_found("key");
    }
    if let Some(p) = app.pools.owner_of_key(id) {
        p.reload_keys();
    }
    ok()
}

async fn key_reset(State(app): State<App>, Path(id): Path<String>) -> Resp {
    let id = pid(&id);
    let n = app
        .db
        .with(|c| c.execute("UPDATE upstream_keys SET status = 'active', cooldown_until = 0, last_error = '', error_count = 0 WHERE id = ?", [id]))
        .unwrap_or(0);
    if n == 0 {
        return not_found("key");
    }
    if let Some(p) = app.pools.owner_of_key(id) {
        p.reload_keys();
    }
    ok()
}

async fn key_delete(State(app): State<App>, Path(id): Path<String>) -> Resp {
    let id = pid(&id);
    let owner = app.pools.owner_of_key(id);
    let n = app.db.with(|c| c.execute("DELETE FROM upstream_keys WHERE id = ?", [id])).unwrap_or(0);
    if n == 0 {
        return not_found("key");
    }
    if let Some(p) = owner {
        p.reload_keys();
    }
    ok()
}

async fn key_oauth_refresh(State(app): State<App>, Path(id): Path<String>) -> Resp {
    let id = pid(&id);
    let Some(pool) = app.pools.owner_of_key(id) else { return not_found("akun OAuth") };
    if pool.key(id).and_then(|k| k.row.oauth_client_id).is_none() {
        return not_found("akun OAuth");
    }
    match app.oauth.refresh_key(&pool, id).await {
        Ok(_) => {
            let _ = app.db.with(|c| c.execute("UPDATE upstream_keys SET status = 'active', cooldown_until = 0, last_error = '', error_count = 0 WHERE id = ?", [id]));
            pool.reload_keys();
            json_response(200, &json!({ "ok": true, "expires_at": pool.key(id).map(|k| k.row.oauth_expires_at) }))
        }
        Err(e) => bad(e.message),
    }
}

// ---- gateway keys ----

fn pool_scope(app: &AppState, v: Option<&Value>) -> Result<Option<i64>, Resp> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() || s == "all" => Ok(None),
        Some(v) => {
            let id = js_num(v).map(|n| n as i64).unwrap_or(-1);
            app.pools.get(id).map(|p| Some(p.id)).ok_or_else(|| bad("pool_id tidak ditemukan"))
        }
    }
}

async fn gw_list(State(app): State<App>) -> Resp {
    let keys: Vec<Value> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(
                "SELECT g.id, g.key, g.name, g.enabled, g.total_requests, g.created_at, g.pool_id, p.slug, p.name
                 FROM gateway_keys g LEFT JOIN pools p ON p.id = g.pool_id ORDER BY g.id",
            )?;
            let rows = st.query_map([], |r| {
                let pool_id: Option<i64> = r.get(6)?;
                Ok(json!({
                    "id": r.get::<_, i64>(0)?, "key": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?,
                    "enabled": r.get::<_, i64>(3)? != 0, "total_requests": r.get::<_, i64>(4)?, "created_at": r.get::<_, i64>(5)?,
                    "pool_id": pool_id, "pool_slug": r.get::<_, Option<String>>(7)?, "pool_name": r.get::<_, Option<String>>(8)?,
                    "scope": if pool_id.is_none() { "all" } else { "pool" },
                }))
            })?;
            rows.collect()
        })
        .unwrap_or_default();
    json_response(200, &json!({ "keys": keys }))
}

async fn gw_create(State(app): State<App>, body: Bytes) -> Resp {
    let b = body_json(&body);
    let scope = match pool_scope(&app, b.get("pool_id")) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let name = take(&b.get("name").map(js_str).unwrap_or_default(), 100);
    let key = format!("mtp_{}", auth::random_hex(24));
    let id = app
        .db
        .with(|c| {
            c.execute("INSERT INTO gateway_keys (key, name, pool_id, created_at) VALUES (?, ?, ?, ?)", params![key, name, scope, now_ms()])?;
            Ok(c.last_insert_rowid())
        })
        .unwrap_or(0);
    json_response(200, &json!({ "id": id, "key": key, "pool_id": scope }))
}

async fn gw_patch(State(app): State<App>, Path(id): Path<String>, body: Bytes) -> Resp {
    let id = pid(&id);
    let b = body_json(&body);
    let name = has(&b, "name").then(|| take(&js_str(&b["name"]), 100));
    let enabled = has(&b, "enabled").then(|| js_truthy(&b["enabled"]) as i64);
    let n = app
        .db
        .with(|c| c.execute("UPDATE gateway_keys SET name = COALESCE(?, name), enabled = COALESCE(?, enabled) WHERE id = ?", params![name, enabled, id]))
        .unwrap_or(0);
    if n == 0 {
        return not_found("key");
    }
    if b.contains_key("pool_id") {
        let scope = match pool_scope(&app, b.get("pool_id")) {
            Ok(s) => s,
            Err(r) => return r,
        };
        let _ = app.db.with(|c| c.execute("UPDATE gateway_keys SET pool_id = ? WHERE id = ?", params![scope, id]));
    }
    ok()
}

async fn gw_delete(State(app): State<App>, Path(id): Path<String>) -> Resp {
    let n = app.db.with(|c| c.execute("DELETE FROM gateway_keys WHERE id = ?", [pid(&id)])).unwrap_or(0);
    if n == 0 {
        return not_found("key");
    }
    ok()
}

// ---- settings & stats ----

async fn settings_get(State(app): State<App>) -> Resp {
    let d = default_pool_id(&app);
    json_response(200, &json!({ "default_pool_id": if d == 0 { Value::Null } else { json!(d) }, "version": app.version }))
}

async fn settings_patch(State(app): State<App>, body: Bytes) -> Resp {
    let b = body_json(&body);
    if let Some(v) = b.get("default_pool_id") {
        if v.is_null() {
            app.db.set_setting("default_pool_id", "0");
        } else {
            let id = js_num(v).map(|n| n as i64).unwrap_or(-1);
            if app.pools.get(id).is_none() {
                return bad("default_pool_id tidak ditemukan");
            }
            app.db.set_setting("default_pool_id", &id.to_string());
        }
    }
    ok()
}

async fn stats(State(app): State<App>, Query(q): Q) -> Resp {
    if let Some(p) = q.get("pool_id").filter(|s| !s.is_empty()) {
        let Some(pool) = app.pools.get(pid(p)) else { return not_found("pool") };
        return json_response(200, &stats_for(&app, Some(pool.id)));
    }
    let mut v = stats_for(&app, None);
    let agg = per24h_by_pool(&app);
    v["pools"] = Value::Array(app.pools.all().iter().map(|p| pool_view(&app, p, agg.get(&p.id))).collect());
    json_response(200, &v)
}

// ---- usage per provider ----

#[derive(Default, Clone, Copy)]
struct UsageAcc {
    requests: i64,
    errors: i64,
    input: i64,
    output: i64,
    cached: i64,
    cache_write: i64,
    duration: i64,
}

impl UsageAcc {
    fn add(&mut self, o: &UsageAcc) {
        self.requests += o.requests;
        self.errors += o.errors;
        self.input += o.input;
        self.output += o.output;
        self.cached += o.cached;
        self.cache_write += o.cache_write;
        self.duration += o.duration;
    }
    fn from_row(r: &rusqlite::Row, off: usize) -> rusqlite::Result<UsageAcc> {
        Ok(UsageAcc {
            requests: r.get(off)?,
            errors: r.get(off + 1)?,
            input: r.get(off + 2)?,
            output: r.get(off + 3)?,
            cached: r.get(off + 4)?,
            cache_write: r.get(off + 5)?,
            duration: r.get(off + 6)?,
        })
    }
    fn fields(&self) -> Map<String, Value> {
        let m = json!({
            "requests": self.requests, "errors": self.errors, "input_tokens": self.input, "output_tokens": self.output,
            "cached_tokens": self.cached, "cache_write_tokens": self.cache_write,
            "uncached_input_tokens": (self.input - self.cached - self.cache_write).max(0),
            "total_tokens": self.input + self.output, "cache_hit_rate": ratio(self.cached, self.input),
            "error_rate": ratio(self.errors, self.requests),
            "avg_latency_ms": if self.requests > 0 { (self.duration as f64 / self.requests as f64).round() as i64 } else { 0 },
        });
        match m {
            Value::Object(o) => o,
            _ => Map::new(),
        }
    }
}

const USAGE_COLS: &str = "COUNT(*), COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END),0), COALESCE(SUM(input_tokens),0), \
    COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_tokens),0), COALESCE(SUM(cache_write_tokens),0), COALESCE(SUM(duration_ms),0)";

fn usage_report(app: &AppState, range: &str, tz_minutes: i64) -> Value {
    let (span, bucket) = match range {
        "today" => (0, HOUR),
        "7d" => (7 * DAY, DAY),
        "30d" => (30 * DAY, DAY),
        _ => (DAY, HOUR),
    };
    let offset = tz_minutes * 60_000; // local = utc - offset
    let now = now_ms();
    let align = |t: i64, b: i64| (t - offset).div_euclid(b) * b + offset;
    let since = if range == "today" { align(now, DAY) } else { align(now - span, bucket) + bucket };
    let origin = since;
    let n_buckets = (((now - origin + 1) as f64) / bucket as f64).ceil().max(1.0) as usize;
    let buckets: Vec<i64> = (0..n_buckets).map(|i| origin + i as i64 * bucket).collect();

    let meta: HashMap<i64, PoolRow> = app.db.list_pools().into_iter().map(|p| (p.id, p)).collect();
    let slug = |id: i64| meta.get(&id).map(|p| p.slug.clone()).unwrap_or_else(|| format!("#{id}"));

    struct Prov {
        acc: UsageAcc,
        series: [Vec<i64>; 4],
    }
    let mut providers: std::collections::BTreeMap<i64, Prov> = Default::default();
    let new_prov = || Prov { acc: UsageAcc::default(), series: [vec![0; n_buckets], vec![0; n_buckets], vec![0; n_buckets], vec![0; n_buckets]] };
    for id in meta.keys() {
        providers.insert(*id, new_prov());
    }
    let by_pool: Vec<(i64, UsageAcc)> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(&format!("SELECT pool_id, {USAGE_COLS} FROM request_log WHERE ts >= ? GROUP BY pool_id"))?;
            let rows = st.query_map([since], |r| Ok((r.get::<_, Option<i64>>(0)?.unwrap_or(0), UsageAcc::from_row(r, 1)?)))?;
            rows.collect()
        })
        .unwrap_or_default();
    let mut totals = UsageAcc::default();
    for (id, acc) in &by_pool {
        providers.entry(*id).or_insert_with(new_prov).acc = *acc;
        totals.add(acc);
    }
    let series: Vec<(i64, i64, [i64; 4])> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(
                "SELECT pool_id, CAST((ts - ?1) / ?2 AS INTEGER) AS b, COUNT(*), COALESCE(SUM(input_tokens + output_tokens),0),
                        COALESCE(SUM(input_tokens),0), COALESCE(SUM(cached_tokens),0)
                 FROM request_log WHERE ts >= ?3 GROUP BY pool_id, b",
            )?;
            let rows = st.query_map(params![origin, bucket, since], |r| {
                Ok((r.get::<_, Option<i64>>(0)?.unwrap_or(0), r.get::<_, i64>(1)?, [r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?]))
            })?;
            rows.collect()
        })
        .unwrap_or_default();
    for (id, b, v) in series {
        if b < 0 || b as usize >= n_buckets {
            continue;
        }
        let p = providers.entry(id).or_insert_with(new_prov);
        for k in 0..4 {
            p.series[k][b as usize] = v[k];
        }
    }
    let providers_json: Vec<Value> = providers
        .iter()
        .map(|(id, p)| {
            let m = meta.get(id);
            let mut o = Map::new();
            o.insert("pool_id".into(), json!(id));
            o.insert("slug".into(), json!(slug(*id)));
            o.insert("name".into(), json!(m.map(|m| m.name.clone()).unwrap_or_else(|| "(pool dihapus)".into())));
            o.insert("api_format".into(), m.map(|m| json!(m.api_format)).unwrap_or(Value::Null));
            o.insert("deleted".into(), json!(m.is_none()));
            o.extend(p.acc.fields());
            o.insert("series".into(), json!({ "requests": p.series[0], "tokens": p.series[1], "input": p.series[2], "cached": p.series[3] }));
            Value::Object(o)
        })
        .collect();

    let models: Vec<Value> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(&format!(
                "SELECT pool_id, model, {USAGE_COLS} FROM request_log WHERE ts >= ? GROUP BY pool_id, model ORDER BY 3 DESC LIMIT 200"
            ))?;
            let rows = st.query_map([since], |r| Ok((r.get::<_, Option<i64>>(0)?.unwrap_or(0), r.get::<_, String>(1)?, UsageAcc::from_row(r, 2)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap_or_default()
        .into_iter()
        .map(|(pid, model, acc)| {
            let mut o = Map::new();
            o.insert("pool_id".into(), json!(pid));
            o.insert("slug".into(), json!(slug(pid)));
            o.insert("model".into(), json!(model));
            o.extend(acc.fields());
            Value::Object(o)
        })
        .collect();

    let gw_meta: HashMap<i64, (String, Option<i64>)> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached("SELECT id, name, pool_id FROM gateway_keys")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, (r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?))))?;
            rows.collect()
        })
        .unwrap_or_default();
    let gw_rows: Vec<(Option<i64>, i64, UsageAcc)> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(&format!("SELECT gw_key_id, pool_id, {USAGE_COLS} FROM request_log WHERE ts >= ? GROUP BY gw_key_id, pool_id"))?;
            let rows = st.query_map([since], |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0), UsageAcc::from_row(r, 2)?)))?;
            rows.collect()
        })
        .unwrap_or_default();
    let mut order: Vec<Option<i64>> = vec![];
    let mut gws: HashMap<Option<i64>, (UsageAcc, Vec<Value>)> = HashMap::new();
    for (gid, pool_id, acc) in gw_rows {
        if !gws.contains_key(&gid) {
            order.push(gid);
        }
        let e = gws.entry(gid).or_insert_with(|| (UsageAcc::default(), vec![]));
        e.0.add(&acc);
        e.1.push(json!({ "pool_id": pool_id, "slug": slug(pool_id), "requests": acc.requests, "total_tokens": acc.input + acc.output }));
    }
    let mut gateway_keys: Vec<Value> = order
        .into_iter()
        .map(|gid| {
            let (acc, mut per) = gws.remove(&gid).unwrap();
            per.sort_by(|a, b| b["requests"].as_i64().cmp(&a["requests"].as_i64()));
            let g = gid.and_then(|id| gw_meta.get(&id));
            let name = match (g, gid) {
                (Some((n, _)), _) if !n.is_empty() => n.clone(),
                (Some(_), _) => "(tanpa nama)".into(),
                (None, None) => "(tanpa key)".into(),
                (None, Some(_)) => "(key dihapus)".into(),
            };
            let scope = g.map(|(_, pid)| match pid {
                None => json!("all"),
                Some(p) => json!(slug(*p)),
            });
            let mut o = Map::new();
            o.insert("gw_key_id".into(), json!(gid));
            o.insert("name".into(), json!(name));
            o.insert("scope".into(), scope.unwrap_or(Value::Null));
            o.extend(acc.fields());
            o.insert("per_pool".into(), Value::Array(per));
            Value::Object(o)
        })
        .collect();
    gateway_keys.sort_by(|a, b| b["requests"].as_i64().cmp(&a["requests"].as_i64()));

    json!({
        "range": if ["today", "24h", "7d", "30d"].contains(&range) { range } else { "24h" },
        "since": since, "until": now, "bucket_ms": bucket, "buckets": buckets,
        "totals": Value::Object(totals.fields()), "providers": providers_json, "models": models, "gateway_keys": gateway_keys,
    })
}

async fn usage(State(app): State<App>, Query(q): Q) -> Resp {
    let range = q.get("range").cloned().unwrap_or_else(|| "24h".into());
    if !["today", "24h", "7d", "30d"].contains(&range.as_str()) {
        return bad("range: today | 24h | 7d | 30d");
    }
    let tz: f64 = match q.get("tz").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => 0.0,
        Some(s) => match s.parse::<f64>() {
            Ok(t) if t.is_finite() && t.abs() <= 840.0 => t,
            _ => return bad("tz: menit offset (-840..840)"),
        },
    };
    json_response(200, &usage_report(&app, &range, tz as i64))
}

// ---- request logs (recent + live stream) ----

fn log_filter(q: &HashMap<String, String>) -> (Option<i64>, bool) {
    let pool = q.get("pool_id").filter(|s| !s.is_empty()).map(|s| pid(s));
    let errors = matches!(q.get("errors").map(String::as_str), Some("1") | Some("true"));
    (pool, errors)
}

async fn logs_recent(State(app): State<App>, Query(q): Q) -> Resp {
    let (pool, errors) = log_filter(&q);
    let limit = q.get("limit").and_then(|s| s.parse::<i64>().ok()).filter(|n| *n > 0).unwrap_or(100).clamp(1, 500);
    let before = q.get("before").and_then(|s| s.parse::<i64>().ok()).filter(|n| *n != 0);
    let logs: Vec<Value> = app
        .db
        .with(|c| {
            let mut st = c.prepare_cached(
                "SELECT l.id, l.ts, l.pool_id, p.slug, l.gw_key_id, g.name, l.upstream_key_id, k.label, k.key, l.model, l.status, l.upstream_status,
                        l.input_tokens, l.output_tokens, l.cached_tokens, l.cache_write_tokens, l.duration_ms, l.error
                 FROM request_log l
                 LEFT JOIN pools p ON p.id = l.pool_id
                 LEFT JOIN gateway_keys g ON g.id = l.gw_key_id
                 LEFT JOIN upstream_keys k ON k.id = l.upstream_key_id
                 WHERE (?1 IS NULL OR l.pool_id = ?1) AND (?2 = 0 OR l.status >= 400) AND (?3 IS NULL OR l.id < ?3)
                 ORDER BY l.id DESC LIMIT ?4",
            )?;
            let rows = st.query_map(params![pool, errors as i64, before, limit], |r| {
                let key_id: Option<i64> = r.get(6)?;
                let label: Option<String> = r.get(7)?;
                let raw: Option<String> = r.get(8)?;
                let key = key_id.map(|_| match label.filter(|s| !s.is_empty()) {
                    Some(l) => l,
                    None => mask_key(&raw.unwrap_or_default()),
                });
                Ok(json!({
                    "id": r.get::<_, i64>(0)?, "ts": r.get::<_, i64>(1)?, "pool_id": r.get::<_, Option<i64>>(2)?,
                    "pool_slug": r.get::<_, Option<String>>(3)?, "gw_key_id": r.get::<_, Option<i64>>(4)?,
                    "gw_name": r.get::<_, Option<String>>(5)?, "key_id": key_id, "key": key,
                    "model": r.get::<_, String>(9)?, "status": r.get::<_, Option<i64>>(10)?, "upstream_status": r.get::<_, Option<i64>>(11)?,
                    "input_tokens": r.get::<_, i64>(12)?, "output_tokens": r.get::<_, i64>(13)?, "cached_tokens": r.get::<_, i64>(14)?,
                    "cache_write_tokens": r.get::<_, i64>(15)?, "duration_ms": r.get::<_, i64>(16)?, "error": r.get::<_, String>(17)?,
                }))
            })?;
            rows.collect()
        })
        .unwrap_or_default();
    json_response(200, &json!({ "logs": logs }))
}

async fn logs_stream(State(app): State<App>, Query(q): Q) -> Resp {
    let (pool, errors) = log_filter(&q);
    let mut rx = app.logbus.subscribe();
    let mut shutdown = app.shutdown.clone();
    let db = app.db.clone();
    let hello = json!({ "ts": now_ms(), "filter": { "pool": pool, "errors": errors as i64 } });
    let body = async_stream::stream! {
        yield Ok::<Bytes, std::io::Error>(Bytes::from(format!("event: hello\ndata: {hello}\n\n")));
        let mut ping = tokio::time::interval(std::time::Duration::from_secs(15));
        ping.tick().await;
        let mut names: HashMap<i64, String> = HashMap::new();
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = ping.tick() => yield Ok(Bytes::from(format!(": ping {}\n\n", now_ms()))),
                msg = rx.recv() => {
                    let e = match msg {
                        Ok(e) => e,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => break,
                    };
                    if pool.is_some() && e.get("pool_id").and_then(Value::as_i64) != pool { continue; }
                    if errors && e.get("status").and_then(Value::as_i64).unwrap_or(0) < 400 { continue; }
                    let mut e = (*e).clone();
                    if let Some(gid) = e.get("gw_key_id").and_then(Value::as_i64) {
                        if !names.contains_key(&gid) {
                            if let Ok(Some(n)) = db.with(|c| c.query_row("SELECT name FROM gateway_keys WHERE id = ?", [gid], |r| r.get::<_, String>(0)).optional()) {
                                names.insert(gid, n);
                            }
                        }
                        e["gw_name"] = names.get(&gid).map(|n| json!(n)).unwrap_or(Value::Null);
                    } else {
                        e["gw_name"] = Value::Null;
                    }
                    let id = e.get("id").and_then(Value::as_i64).unwrap_or(0);
                    yield Ok(Bytes::from(format!("event: log\nid: {id}\ndata: {e}\n\n")));
                }
            }
        }
    };
    Response::builder()
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache, no-transform")
        .header("connection", "keep-alive")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body))
        .unwrap()
}

// ---- OAuth2 upstream accounts ----

fn client_view(app: &AppState, c: &ClientRow) -> Value {
    json!({
        "id": c.id, "name": c.name, "preset": c.preset, "grant_type": c.grant_type, "auth_url": c.auth_url,
        "token_url": c.token_url, "client_id": c.client_id, "client_secret_set": !c.client_secret.is_empty(),
        "client_secret_hint": mask_token(&c.client_secret), "scopes": c.scopes, "extra_params": c.extra_params,
        "created_at": c.created_at, "accounts": app.oauth.key_count(c.id),
    })
}

fn is_http_url(u: &str) -> bool {
    url::Url::parse(u).map(|x| x.scheme() == "http" || x.scheme() == "https").unwrap_or(false)
}

fn client_input(b: &Map<String, Value>, base: Option<&ClientRow>) -> Result<ClientRow, String> {
    let mut out = base.cloned().unwrap_or(ClientRow { preset: "custom".into(), grant_type: "authorization_code".into(), ..Default::default() });
    let set = |out: &mut ClientRow, k: &str, v: String| match k {
        "name" => out.name = v,
        "preset" => out.preset = v,
        "grant_type" => out.grant_type = v,
        "auth_url" => out.auth_url = v,
        "token_url" => out.token_url = v,
        "client_id" => out.client_id = v,
        "scopes" => out.scopes = v,
        "extra_params" => out.extra_params = v,
        _ => {}
    };
    for k in ["name", "preset", "grant_type", "auth_url", "token_url", "client_id", "scopes", "extra_params"] {
        if has(b, k) {
            set(&mut out, k, js_str(&b[k]).trim().to_string());
        }
    }
    if let Some(s) = b.get("client_secret").filter(|v| !v.is_null()).map(js_str).filter(|s| !s.is_empty()) {
        out.client_secret = s.trim().to_string(); // empty = keep
    }
    if out.name.is_empty() {
        return Err("name wajib".into());
    }
    if oauth::presets().get(&out.preset).is_none() {
        return Err("preset: google | microsoft | custom".into());
    }
    if !GRANT_TYPES.contains(&out.grant_type.as_str()) {
        return Err(format!("grant_type: {}", GRANT_TYPES.join(" | ")));
    }
    if !is_http_url(&out.token_url) {
        return Err("token_url wajib (http/https)".into());
    }
    if out.grant_type == "authorization_code" && !is_http_url(&out.auth_url) {
        return Err("auth_url wajib untuk authorization_code".into());
    }
    if !out.auth_url.is_empty() && !is_http_url(&out.auth_url) {
        return Err("auth_url harus http/https".into());
    }
    if out.client_id.is_empty() {
        return Err("client_id wajib".into());
    }
    if out.grant_type == "client_credentials" && out.client_secret.is_empty() {
        return Err("client_secret wajib untuk client_credentials".into());
    }
    Ok(out)
}

async fn oauth_presets(State(app): State<App>, headers: HeaderMap) -> Resp {
    json_response(200, &json!({ "presets": oauth::presets(), "redirect_uri": redirect_uri(&app, &headers) }))
}

async fn oauth_clients(State(app): State<App>, headers: HeaderMap) -> Resp {
    let clients: Vec<Value> = app.oauth.list_clients().iter().map(|c| client_view(&app, c)).collect();
    json_response(200, &json!({ "clients": clients, "redirect_uri": redirect_uri(&app, &headers) }))
}

async fn oauth_client_create(State(app): State<App>, body: Bytes) -> Resp {
    match client_input(&body_json(&body), None) {
        Ok(c) => json_response(200, &json!({ "id": app.oauth.create_client(&c) })),
        Err(e) => bad(e),
    }
}

async fn oauth_client_patch(State(app): State<App>, Path(id): Path<String>, body: Bytes) -> Resp {
    let Some(c) = app.oauth.get_client(pid(&id)) else { return not_found("OAuth client") };
    match client_input(&body_json(&body), Some(&c)) {
        Ok(mut d) => {
            d.id = c.id;
            app.oauth.update_client(&d);
            ok()
        }
        Err(e) => bad(e),
    }
}

async fn oauth_client_delete(State(app): State<App>, Path(id): Path<String>) -> Resp {
    let Some(c) = app.oauth.get_client(pid(&id)) else { return not_found("OAuth client") };
    let n = app.oauth.key_count(c.id);
    if n > 0 {
        return bad(format!("masih dipakai {n} akun — hapus akunnya dulu dari pool"));
    }
    app.oauth.delete_client(c.id);
    ok()
}

async fn oauth_accounts(State(app): State<App>) -> Resp {
    let now = now_ms();
    let rows: Vec<(crate::db::KeyRow, Option<String>, Option<String>, Option<String>)> = app
        .db
        .with(|c| {
            let cols = KEY_COLS.split(", ").map(|s| format!("k.{}", s.trim())).collect::<Vec<_>>().join(", ");
            let mut st = c.prepare_cached(&format!(
                "SELECT {cols}, p.slug, p.name, oc.name FROM upstream_keys k LEFT JOIN pools p ON p.id = k.pool_id
                 LEFT JOIN oauth_clients oc ON oc.id = k.oauth_client_id WHERE k.oauth_client_id IS NOT NULL ORDER BY k.id"
            ))?;
            let rows = st.query_map([], |r| Ok((crate::db::KeyRow::from_row(r)?, r.get(21)?, r.get(22)?, r.get(23)?)))?;
            rows.collect()
        })
        .unwrap_or_default();
    let accounts: Vec<Value> = rows
        .iter()
        .map(|(k, slug, pname, cname)| {
            let inflight = app.pools.get(k.pool_id).map(|p| p.inflight_of(k.id)).unwrap_or(0);
            let mut v = key_view(k, inflight, now);
            v["pool_slug"] = json!(slug);
            v["pool_name"] = json!(pname);
            v["client_name"] = json!(cname);
            v
        })
        .collect();
    json_response(200, &json!({ "accounts": accounts }))
}

async fn oauth_connect(State(app): State<App>, Path(id): Path<String>, body: Bytes) -> Resp {
    let Some(c) = app.oauth.get_client(pid(&id)) else { return not_found("OAuth client") };
    let b = body_json(&body);
    let Some(pool) = b.get("pool_id").and_then(js_num).and_then(|n| app.pools.get(n as i64)) else {
        return bad("pool_id tidak ditemukan");
    };
    let rt = b.get("refresh_token").filter(|v| js_truthy(v)).map(|v| js_str(v).trim().to_string());
    if c.grant_type != "client_credentials" && rt.is_none() {
        return bad("client ini pakai login browser — gunakan /authorize, atau kirim refresh_token");
    }
    match app.oauth.connect_direct(&c, rt.as_deref()).await {
        Ok(tokens) => {
            let label = b.get("label").map(js_str).unwrap_or_default();
            let key_id = app.oauth.insert_key(pool.id, &c, &tokens, rt.as_deref(), &label);
            pool.reload_keys();
            json_response(200, &json!({ "key_id": key_id, "subject": tokens.subject, "expires_at": tokens.expires_at }))
        }
        Err(e) => bad(e.message),
    }
}

async fn oauth_authorize(State(app): State<App>, headers: HeaderMap, Path(id): Path<String>, body: Bytes) -> Resp {
    let Some(c) = app.oauth.get_client(pid(&id)) else { return not_found("OAuth client") };
    let b = body_json(&body);
    let Some(pool) = b.get("pool_id").and_then(js_num).and_then(|n| app.pools.get(n as i64)) else {
        return bad("pool_id tidak ditemukan");
    };
    let ru = redirect_uri(&app, &headers);
    match app.oauth.start_authorization(&c, pool.id, &ru, &b.get("label").map(js_str).unwrap_or_default()) {
        Ok(url) => json_response(200, &json!({ "url": url, "redirect_uri": ru })),
        Err(e) => bad(e.message),
    }
}

/// The provider redirects the admin's browser here; `state` (single use, 10 min) binds it to the flow.
async fn oauth_callback(State(app): State<App>, Query(q): Q) -> Resp {
    let (ok_flag, message);
    if let Some(err) = q.get("error") {
        ok_flag = false;
        message = format!("Login dibatalkan / ditolak: {}", q.get("error_description").unwrap_or(err));
    } else if let (Some(code), Some(state)) = (q.get("code").filter(|s| !s.is_empty()), q.get("state").filter(|s| !s.is_empty())) {
        match app.oauth.finish_authorization(state, code).await {
            Ok((_, pool_id, subject)) => {
                if let Some(p) = app.pools.get(pool_id) {
                    p.reload_keys();
                }
                ok_flag = true;
                message = format!("Akun {subject} terhubung ke pool. Jendela ini boleh ditutup.");
            }
            Err(e) => {
                ok_flag = false;
                message = e.message;
            }
        }
    } else {
        ok_flag = false;
        message = "Parameter code/state tidak ada.".into();
    }
    let safe: String = message.chars().map(|ch| if "&<>\"'".contains(ch) { format!("&#{};", ch as u32) } else { ch.to_string() }).collect();
    let (title, color) = if ok_flag { ("Berhasil", "#4ade80") } else { ("Gagal", "#fca5a5") };
    let close = if ok_flag { "setTimeout(function(){window.close()},1500);" } else { "" };
    let html = format!(
        r#"<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OAuth — multipool</title><style>body{{font:15px system-ui,sans-serif;background:#0a0e16;color:#e6eaf2;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}}
.c{{max-width:440px;background:#121a2a;border:1px solid #1f2a3c;border-radius:12px;padding:22px}}.t{{font-weight:700;color:{color};margin-bottom:8px}}a{{color:#93b8ff}}</style></head>
<body><div class="c"><div class="t">{title}</div><div>{safe}</div><p><a href="/admin">Kembali ke dashboard</a></p></div>
<script>try{{window.opener&&window.opener.postMessage({{type:'mtp-oauth',ok:{ok_flag}}},location.origin);{close}}}catch(e){{}}</script></body></html>"#
    );
    Response::builder()
        .status(if ok_flag { StatusCode::OK } else { StatusCode::BAD_REQUEST })
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .body(Body::from(html))
        .unwrap()
}
