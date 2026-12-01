//! Client endpoints `/v1/*` and `/p/{slug}/v1/*`: gateway-key auth, pool selection
//! (prefix / patterns / model lists / default), format translation, key failover,
//! streaming passthrough, usage accounting and the live log feed.

use crate::adapters::{self, Usage};
use crate::db::{now_ms, PoolRow};
use crate::pool::{FailKind, KeyPool, Lease};
use crate::AppState;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use futures_util::StreamExt;
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;

const UPSTREAM_HARD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const FORWARD_HEADERS: [&str; 6] = ["x-request-id", "anthropic-version", "anthropic-beta", "http-referer", "x-title", "openai-beta"];
const MODELS_TTL_MS: i64 = 10 * 60 * 1000;
const MODELS_FETCH_TIMEOUT: Duration = Duration::from_secs(8);
const GATEWAY_QUERY_PARAMS: [&str; 3] = ["key", "api_key", "apikey"];
pub const BODY_LIMIT: usize = 64 * 1024 * 1024;

/// mtp_ = current gateway key prefix; zrp_ = keys issued before the rename (still valid).
pub fn is_gateway_key(t: &str) -> bool {
    t.starts_with("mtp_") || t.starts_with("zrp_")
}

fn kind_for_status(s: u16) -> Option<FailKind> {
    match s {
        429 => Some(FailKind::RateLimit),
        409 | 402 => Some(FailKind::Account),
        401 | 403 => Some(FailKind::Auth),
        s if s >= 500 => Some(FailKind::Server),
        _ => None,
    }
}

pub fn error_json(status: u16, message: &str, kind: &str) -> Response<Body> {
    json_response(status, &json!({ "error": { "message": message, "type": kind } }))
}

pub fn json_response(status: u16, v: &Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .body(Body::from(v.to_string()))
        .unwrap()
}

fn chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Stable hash of the conversation head: model + system + first two turns. Later turns resend
/// the head unchanged, so the hash stays stable across a session — that's what affinity pins on.
pub fn session_hash(body: Option<&Value>, pool_id: i64) -> Option<String> {
    let body = body.filter(|b| b.is_object())?;
    let turns = body.get("messages").and_then(Value::as_array).or_else(|| body.get("contents").and_then(Value::as_array))?;
    let text = |m: Option<&Value>| -> String {
        let c = m.and_then(|m| m.get("content").filter(|v| !v.is_null()).or_else(|| m.get("parts").filter(|v| !v.is_null())));
        let s = match c {
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
            None => "\"\"".to_string(),
        };
        chars(&s, 2000)
    };
    let role = |m: Option<&Value>| m.and_then(|m| m.get("role")).and_then(Value::as_str).unwrap_or("").to_string();
    let sys = body.get("system").filter(|v| !v.is_null()).or_else(|| body.get("systemInstruction").filter(|v| !v.is_null()));
    let sys = match sys {
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
        None => String::new(),
    };
    let first = turns.first();
    let head2 = turns.get(1);
    let first_user = turns.iter().find(|m| !m.is_null() && m.get("role").and_then(Value::as_str) != Some("system"));
    let mut h = Sha256::new();
    h.update(pool_id.to_string());
    h.update("\0");
    h.update(body.get("model").map(|v| match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        o => o.to_string(),
    }).unwrap_or_default());
    h.update("\0");
    h.update(chars(&sys, 2000));
    h.update("\0");
    h.update(format!("{}:{}", role(first), text(first)));
    h.update("\0");
    h.update(format!("{}:{}", role(head2), chars(&text(head2), 500)));
    h.update("\0");
    h.update(text(first_user));
    Some(hex::encode(h.finalize()))
}

fn mask_secret(k: &str) -> String {
    if k.chars().count() <= 8 {
        k.to_string()
    } else {
        let c: Vec<char> = k.chars().collect();
        format!("{}...{}", c[..4].iter().collect::<String>(), c[c.len() - 4..].iter().collect::<String>())
    }
}

pub struct LogCtx {
    pub pool_id: i64,
    pub gw_key_id: i64,
    pub model: String,
    pub started: i64,
    pub method: String,
    pub path: String,
    pub stream: bool,
}

pub fn record_log(app: &AppState, ctx: &LogCtx, key_id: Option<i64>, status: u16, upstream_status: u16, usage: Option<Usage>, error: Option<&str>) {
    let ts = now_ms();
    let err = chars(error.unwrap_or(""), 300);
    let u = usage.unwrap_or_default();
    let duration = ts - ctx.started;
    let id = app
        .db
        .with(|c| {
            let tx = c.unchecked_transaction()?; // one commit for the log row + counters
            tx.prepare_cached(
                "INSERT INTO request_log (ts, pool_id, gw_key_id, upstream_key_id, model, status, upstream_status, input_tokens, output_tokens, cached_tokens, cache_write_tokens, duration_ms, error)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )?
            .execute(params![ts, ctx.pool_id, ctx.gw_key_id, key_id, ctx.model, status, upstream_status, u.input, u.output, u.cached, u.cache_write, duration, err])?;
            let id = tx.last_insert_rowid();
            if let Some(k) = key_id {
                tx.prepare_cached(
                    "UPDATE upstream_keys SET total_requests = total_requests + 1, total_input_tokens = total_input_tokens + ?,
                       total_output_tokens = total_output_tokens + ?, total_cached_tokens = total_cached_tokens + ?, last_used_at = ? WHERE id = ?",
                )?
                .execute(params![u.input, u.output, u.cached, ts, k])?;
            }
            tx.prepare_cached("UPDATE gateway_keys SET total_requests = total_requests + 1 WHERE id = ?")?.execute([ctx.gw_key_id])?;
            tx.commit()?;
            Ok(id)
        })
        .unwrap_or(0);
    let pool = app.pools.get(ctx.pool_id);
    let key = key_id.and_then(|k| pool.as_ref().and_then(|p| p.key(k)));
    app.logbus.publish(json!({
        "id": id, "ts": ts, "pool_id": ctx.pool_id, "pool_slug": pool.as_ref().map(|p| p.cfg().slug),
        "gw_key_id": ctx.gw_key_id, "key_id": key_id,
        "key": key.map(|k| if k.row.label.is_empty() { mask_secret(&k.row.key) } else { k.row.label }),
        "method": ctx.method, "path": ctx.path, "stream": ctx.stream, "model": ctx.model,
        "status": status, "upstream_status": upstream_status,
        "input_tokens": u.input, "output_tokens": u.output, "cached_tokens": u.cached, "cache_write_tokens": u.cache_write,
        "duration_ms": duration, "error": err,
    }));
}

/// Build the upstream URL: pool base path + relative path + merged query. `None` if it escapes the base.
fn build_target(cfg: &PoolRow, rel_path: &str, client_query: &str, extra: &[(String, String)]) -> Option<url::Url> {
    let base = url::Url::parse(&cfg.base_url).ok()?;
    let base_path = base.path().trim_end_matches('/').to_string();
    let origin = base.origin().ascii_serialization();
    let mut target = url::Url::parse(&format!("{origin}{base_path}{rel_path}")).ok()?;
    if target.origin() != base.origin() || !format!("{}/", target.path()).starts_with(&format!("{base_path}/")) {
        return None;
    }
    let mut pairs: Vec<(String, String)> = url::form_urlencoded::parse(client_query.as_bytes()).into_owned().collect();
    pairs.retain(|(k, v)| !(GATEWAY_QUERY_PARAMS.contains(&k.as_str()) && is_gateway_key(v)));
    for (k, v) in extra {
        pairs.retain(|(pk, _)| pk != k);
        pairs.push((k.clone(), v.clone()));
    }
    if pairs.is_empty() {
        target.set_query(None);
    } else {
        target.query_pairs_mut().clear().extend_pairs(pairs.iter());
    }
    Some(target)
}

// ---- model lists & auto-routing ------------------------------------------------------------

/// "glm-*, llama*\nqwen-?" → case-insensitive regexes (* and ? wildcards).
fn compile_patterns(src: &str) -> Vec<regex::Regex> {
    src.split(|c| c == '\n' || c == ',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|p| {
            let mut re = String::from("(?i)^");
            for ch in p.chars() {
                match ch {
                    '*' => re.push_str(".*"),
                    '?' => re.push('.'),
                    c => re.push_str(&regex::escape(&c.to_string())),
                }
            }
            re.push('$');
            regex::Regex::new(&re).ok()
        })
        .collect()
}

pub fn matches_patterns(src: &str, model: &str) -> bool {
    compile_patterns(src).iter().any(|re| re.is_match(model))
}

pub fn cached_models(cfg: &PoolRow) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(&cfg.models_cache).unwrap_or_default()
}

/// Fetch the pool's model list (tries up to 3 keys; failing keys are marked like requests).
pub async fn refresh_models(app: &AppState, pool: &Arc<KeyPool>) -> Result<Vec<String>, String> {
    let cfg = pool.cfg();
    if !adapters::uses_models(&cfg) {
        return Err("pool format generic tidak punya daftar model".into());
    }
    let started = now_ms();
    let lock = app.model_lock(pool.id);
    let _g = lock.lock().await;
    let cfg = pool.cfg();
    if cfg.models_cached_at >= started {
        return Ok(cached_models(&cfg)); // a concurrent caller just refreshed it
    }
    let (path, query) = adapters::models_request(&cfg);
    let mut last_err = "pool belum punya key upstream aktif".to_string();
    let mut body: Option<Value> = None;
    for _ in 0..3 {
        let Some(key) = pool.key_for_side_call() else { break };
        let secret = match app.oauth.credential_for(pool, key.id, false).await {
            Ok(s) => s,
            Err(e) => {
                last_err = format!("oauth: {}", e.message);
                pool.mark_failure(key.id, e.kind, &last_err, None);
                continue;
            }
        };
        let auth = adapters::upstream_auth(&cfg, &secret);
        let Some(target) = build_target(&cfg, path, query, &auth.query) else { break };
        let mut req = app.http.get(target).header("accept", "application/json").timeout(MODELS_FETCH_TIMEOUT);
        for (k, v) in adapters::format_default_headers(&cfg).into_iter().chain(auth.headers) {
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(res) if res.status().is_success() => {
                body = res.json::<Value>().await.ok();
                if body.is_none() {
                    last_err = "respons /models bukan JSON".into();
                }
                break;
            }
            Ok(res) => {
                let status = res.status().as_u16();
                let retry = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|s| s.parse().ok());
                let text = res.text().await.unwrap_or_default();
                last_err = format!("upstream {status}");
                let kind = kind_for_status(status).or_else(|| adapters::looks_like_auth_error(status, &text).then_some(FailKind::Auth));
                match kind {
                    Some(k) => pool.mark_failure(key.id, k, &format!("models: {last_err}: {}", chars(&text, 200)), retry),
                    None => break, // not a key problem — another key won't help
                }
            }
            Err(e) => {
                last_err = format!("network: {e}");
                break;
            }
        }
    }
    let body = body.ok_or(last_err)?;
    let ids = adapters::parse_model_list(&body);
    let json = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into());
    let at = now_ms();
    let _ = app.db.with(|c| c.execute("UPDATE pools SET models_cache = ?, models_cached_at = ? WHERE id = ?", params![json, at, pool.id]));
    pool.set_models_cache(json, at);
    Ok(ids)
}

async fn models_fresh(app: &AppState, pool: &Arc<KeyPool>) -> Vec<String> {
    let cfg = pool.cfg();
    if now_ms() - cfg.models_cached_at < MODELS_TTL_MS {
        return cached_models(&cfg);
    }
    refresh_models(app, pool).await.unwrap_or_else(|_| cached_models(&pool.cfg()))
}

fn default_pool(app: &AppState) -> Option<Arc<KeyPool>> {
    let id: i64 = app.db.setting_or("default_pool_id", "0").parse().unwrap_or(0);
    app.pools.get(id).filter(|p| p.cfg().enabled)
}

pub enum Resolved {
    Pool(Option<Arc<KeyPool>>),
    Ambiguous(Vec<String>),
}

/// Pick a pool for a master-key request by model name: "slug/model" prefix → pool
/// model_patterns → pool model lists → default pool. Ambiguous matches are reported.
pub async fn resolve_pool_for_model(app: &AppState, model: &str) -> Resolved {
    let model_pools: Vec<Arc<KeyPool>> = app.pools.all().into_iter().filter(|p| {
        let c = p.cfg();
        c.enabled && adapters::uses_models(&c)
    }).collect();
    if model.is_empty() {
        return Resolved::Pool(default_pool(app));
    }
    if let Some(slash) = model.find('/').filter(|i| *i > 0) {
        if let Some(p) = app.pools.by_slug(&model[..slash]).filter(|p| p.cfg().enabled) {
            return Resolved::Pool(Some(p));
        }
    }
    let ambiguous = |list: &[Arc<KeyPool>]| Resolved::Ambiguous(list.iter().map(|p| format!("{}/{model}", p.cfg().slug)).collect());
    let by_pattern: Vec<Arc<KeyPool>> = model_pools.iter().filter(|p| matches_patterns(&p.cfg().model_patterns, model)).cloned().collect();
    if by_pattern.len() == 1 {
        return Resolved::Pool(by_pattern.into_iter().next());
    }
    if by_pattern.len() > 1 {
        return ambiguous(&by_pattern);
    }
    // every list must be fresh to know whether the model is unique
    let stale: Vec<Arc<KeyPool>> = model_pools
        .iter()
        .filter(|p| now_ms() - p.cfg().models_cached_at >= MODELS_TTL_MS && p.any_usable())
        .cloned()
        .collect();
    if !stale.is_empty() {
        futures_util::future::join_all(stale.iter().map(|p| refresh_models(app, p))).await;
    }
    let by_list: Vec<Arc<KeyPool>> = model_pools.iter().filter(|p| cached_models(&p.cfg()).iter().any(|m| m == model)).cloned().collect();
    match by_list.len() {
        1 => Resolved::Pool(by_list.into_iter().next()),
        0 => Resolved::Pool(default_pool(app)),
        _ => ambiguous(&by_list),
    }
}

async fn aggregated_models(app: &AppState) -> Response<Body> {
    let enabled: Vec<Arc<KeyPool>> = app.pools.all().into_iter().filter(|p| {
        let c = p.cfg();
        c.enabled && adapters::uses_models(&c)
    }).collect();
    let lists = futures_util::future::join_all(enabled.iter().map(|p| models_fresh(app, p))).await;
    let mut data = vec![];
    for (p, list) in enabled.iter().zip(lists) {
        let slug = p.cfg().slug;
        for id in list {
            data.push(json!({ "id": format!("{slug}/{id}"), "object": "model", "owned_by": slug, "created": 0 }));
        }
    }
    json_response(200, &json!({ "object": "list", "data": data }))
}

// ---- handler ----------------------------------------------------------------------------------

fn path_parts(path: &str) -> Option<(Option<String>, String)> {
    if let Some(rest) = path.strip_prefix("/v1/") {
        return Some((None, format!("/{rest}")));
    }
    let after = path.strip_prefix("/p/")?;
    let (slug, rest) = after.split_once('/')?;
    let valid = !slug.is_empty()
        && slug.len() <= 40
        && slug.chars().next().map(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).unwrap_or(false)
        && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    let rest = rest.strip_prefix("v1/")?;
    if !valid {
        return None;
    }
    Some((Some(slug.to_string()), format!("/{rest}")))
}

fn gateway_token(headers: &HeaderMap, query: &str) -> String {
    let h = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_string();
    let auth = h("authorization");
    if let Some(t) = auth.strip_prefix("Bearer ") {
        let t = t.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    // native SDKs put the key elsewhere: Anthropic x-api-key, Gemini x-goog-api-key / ?key=
    for k in ["x-api-key", "x-goog-api-key"] {
        let v = h(k);
        if !v.is_empty() {
            return v;
        }
    }
    let q: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
    for name in ["key", "api_key"] {
        if let Some((_, v)) = q.iter().find(|(k, v)| k == name && !v.trim().is_empty()) {
            return v.trim().to_string();
        }
    }
    String::new()
}

/// Settles a streamed response exactly once: on normal end, or when the client disconnects.
struct StreamEnd {
    app: Arc<AppState>,
    ctx: LogCtx,
    pool: Arc<KeyPool>,
    lease: Option<Lease>,
    status: u16,
    usage: Option<Usage>,
    error: Option<String>,
    done: bool,
}

impl StreamEnd {
    fn finish(&mut self) {
        if self.done {
            return;
        }
        self.done = true;
        let key_id = self.lease.as_ref().map(Lease::key_id);
        drop(self.lease.take()); // release the slot first
        if let Some(k) = key_id {
            self.pool.mark_success(k, self.usage.as_ref());
        }
        record_log(&self.app, &self.ctx, key_id, self.status, self.status, self.usage, self.error.as_deref());
    }
}

impl Drop for StreamEnd {
    fn drop(&mut self) {
        if !self.done && self.error.is_none() {
            self.error = Some("stream: klien memutus koneksi".into());
        }
        self.finish();
    }
}

pub async fn handle(app: Arc<AppState>, req: Request<Body>) -> Response<Body> {
    let started = now_ms();
    let method = req.method().clone();
    let uri = req.uri().clone();
    let url_path = uri.path().to_string();
    let client_query = uri.query().unwrap_or("").to_string();
    let headers = req.headers().clone();

    let Some((path_slug, rest)) = path_parts(&url_path) else {
        return error_json(404, "Path tidak dikenal", "invalid_request_error");
    };

    // ---- gateway key
    let token = gateway_token(&headers, &client_query);
    if !is_gateway_key(&token) {
        return error_json(401, "API key gateway tidak valid (format mtp_...)", "invalid_request_error");
    }
    let Some(gw) = app.db.gateway_by_key(&token).filter(|g| g.enabled) else {
        return error_json(401, "API key gateway tidak dikenal atau nonaktif", "invalid_request_error");
    };

    let mut raw_body: Vec<u8> = match axum::body::to_bytes(req.into_body(), BODY_LIMIT).await {
        Ok(b) => b.to_vec(),
        Err(_) => return error_json(413, "Body terlalu besar", "invalid_request_error"),
    };
    let mut parsed: Option<Value> = if raw_body.is_empty() { None } else { serde_json::from_slice(&raw_body).ok() };
    let mut model = parsed
        .as_ref()
        .and_then(|p| p.get("model"))
        .filter(|v| !v.is_null())
        .map(|v| match v {
            Value::String(s) => s.clone(),
            o => o.to_string(),
        })
        .unwrap_or_default();
    let path_model = rest.strip_prefix("/models/").and_then(|r| {
        let end = r.find(':')?;
        let m = &r[..end];
        (!m.is_empty() && !m.contains('/')).then(|| m.to_string())
    });
    let decode = |s: &str| url::form_urlencoded::parse(format!("x={}", s.replace('+', "%2B")).as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default();
    if model.is_empty() {
        if let Some(pm) = &path_model {
            model = decode(pm);
        }
    }

    // ---- pick the pool
    let pool: Arc<KeyPool> = if let Some(slug) = &path_slug {
        let Some(p) = app.pools.by_slug(slug) else {
            return error_json(404, &format!("Pool \"{slug}\" tidak ditemukan"), "invalid_request_error");
        };
        if gw.pool_id.is_some_and(|pid| pid != p.id) {
            return error_json(403, &format!("Gateway key ini tidak punya akses ke pool \"{slug}\""), "permission_error");
        }
        p
    } else if let Some(pid) = gw.pool_id {
        match app.pools.get(pid) {
            Some(p) => p,
            None => return error_json(403, "Pool milik gateway key ini sudah dihapus", "permission_error"),
        }
    } else {
        // master key on /v1: aggregated model list, or auto-route by model
        if method == Method::GET && rest == "/models" {
            return aggregated_models(&app).await;
        }
        match resolve_pool_for_model(&app, &model).await {
            Resolved::Ambiguous(candidates) => {
                return json_response(400, &json!({ "error": {
                    "message": format!("Model \"{model}\" ada di beberapa pool: {}. Pakai salah satu nama itu (format \"slug/model\").", candidates.join(", ")),
                    "type": "invalid_request_error",
                    "code": "ambiguous_model",
                    "candidates": candidates,
                }}));
            }
            Resolved::Pool(Some(p)) => p,
            Resolved::Pool(None) => {
                let msg = if model.is_empty() {
                    "Tidak ada pool default. Pakai /p/{slug}/v1 atau set pool default.".to_string()
                } else {
                    format!("Tidak ada pool untuk model \"{model}\". Pakai format \"slug/model\" atau atur pola model di pool.")
                };
                return error_json(400, &msg, "invalid_request_error");
            }
        }
    };
    let cfg = pool.cfg();
    if !cfg.enabled {
        return error_json(503, &format!("Pool \"{}\" sedang nonaktif", cfg.slug), "pool_disabled");
    }

    // "slug/model" → "model" for the upstream (only rewrite the body when needed)
    let mut rel_path = rest.clone();
    let prefix = format!("{}/", cfg.slug);
    if let Some(stripped) = model.strip_prefix(&prefix).map(str::to_string) {
        model = stripped;
        if let Some(Value::Object(o)) = parsed.as_mut() {
            if o.get("model").map(Value::is_string).unwrap_or(false) {
                o.insert("model".into(), json!(model));
                raw_body = serde_json::to_vec(&parsed).unwrap_or_default();
            }
        }
        if let Some(pm) = &path_model {
            if decode(pm).starts_with(&prefix) {
                rel_path = rest.replacen(pm.as_str(), &adapters::encode_uri_component(&model), 1);
            }
        }
    }

    // OpenAI-compatible: a stable prompt_cache_key per conversation (opt-in per pool)
    if cfg.cache_key && cfg.api_format == "openai" && (rel_path == "/chat/completions" || rel_path == "/responses") {
        if let Some(Value::Object(o)) = parsed.as_mut() {
            if o.get("prompt_cache_key").map(Value::is_null).unwrap_or(true) {
                let fallback = json!({ "messages": [{ "content": o.get("input").cloned().unwrap_or(json!("")) }], "model": o.get("model").cloned().unwrap_or(Value::Null) });
                let h = session_hash(Some(&Value::Object(o.clone())), pool.id).or_else(|| session_hash(Some(&fallback), pool.id));
                if let Some(h) = h {
                    o.insert("prompt_cache_key".into(), json!(format!("mtp-{}", &h[..32])));
                    raw_body = serde_json::to_vec(&parsed).unwrap_or_default();
                }
            }
        }
    }

    // OpenAI chat → native format (anthropic / gemini); None = passthrough
    let tr = adapters::translate_request(&cfg, &rel_path, parsed.as_ref());
    if let Some(t) = &tr {
        rel_path = t.path.clone();
        raw_body = t.body.clone();
    }

    if !pool.any_usable() {
        return error_json(503, &format!("Pool \"{}\" belum punya key upstream aktif. Tambahkan lewat dashboard.", cfg.slug), "no_upstream_key");
    }

    let s_hash = if cfg.routing_mode == "affinity" {
        if tr.is_some() { session_hash(serde_json::from_slice::<Value>(&raw_body).ok().as_ref(), pool.id) } else { session_hash(parsed.as_ref(), pool.id) }
    } else {
        None
    };
    let ctx = LogCtx {
        pool_id: pool.id,
        gw_key_id: gw.id,
        model: model.clone(),
        started,
        method: method.to_string(),
        path: url_path.clone(),
        stream: tr.as_ref().map(|t| t.stream).unwrap_or_else(|| parsed.as_ref().and_then(|p| p.get("stream")).and_then(Value::as_bool).unwrap_or(false)),
    };

    let attempts_max = pool.usable_count().clamp(1, 50);
    let mut last_error: Option<String> = None;
    let mut last_upstream_status: u16 = 0;
    let mut oauth_retried: std::collections::HashSet<i64> = Default::default();
    let mut attempt = 0usize;

    while attempt < attempts_max {
        attempt += 1;
        let mut lease = match pool.acquire(s_hash.clone()).await {
            Ok(l) => l,
            Err(_) => {
                if attempt == 1 {
                    record_log(&app, &ctx, None, 429, 0, None, Some("queue timeout"));
                    return error_json(429, "Semua key upstream sedang sibuk, coba lagi sebentar lagi.", "rate_limit_error");
                }
                break; // every usable key already failed us — stop fast
            }
        };
        let key_id = lease.key_id();
        let secret = match app.oauth.credential_for(&pool, key_id, false).await {
            Ok(s) => s,
            Err(e) => {
                let msg = format!("oauth: {}", e.message);
                pool.mark_failure(key_id, e.kind, &msg, None);
                last_error = Some(msg);
                last_upstream_status = 0;
                lease.release();
                continue;
            }
        };
        let auth = adapters::upstream_auth(&cfg, &secret);
        let mut extra: Vec<(String, String)> = tr.as_ref().map(|t| t.query.clone()).unwrap_or_default();
        extra.extend(auth.query.clone());
        let Some(target) = build_target(&cfg, &rel_path, &client_query, &extra) else {
            lease.release();
            return error_json(400, "Path harus di bawah /v1/", "invalid_request_error");
        };

        let mut rb = app
            .http
            .request(reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET), target)
            .timeout(UPSTREAM_HARD_TIMEOUT)
            .header("content-type", headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/json"))
            .header(
                "accept",
                match &tr {
                    Some(t) if t.stream => "text/event-stream",
                    Some(_) => "application/json",
                    None => headers.get("accept").and_then(|v| v.to_str().ok()).unwrap_or("*/*"),
                },
            )
            .header("accept-encoding", "identity");
        let mut hmap: Vec<(String, String)> = adapters::format_default_headers(&cfg);
        for h in FORWARD_HEADERS {
            if let Some(v) = headers.get(h).and_then(|v| v.to_str().ok()) {
                hmap.retain(|(k, _)| k != h);
                hmap.push((h.into(), v.into()));
            }
        }
        for (k, v) in &auth.headers {
            hmap.retain(|(hk, _)| hk != k);
            hmap.push((k.clone(), v.clone()));
        }
        for (k, v) in hmap {
            rb = rb.header(k, v);
        }
        if method != Method::GET && method != Method::HEAD {
            rb = rb.body(raw_body.clone());
        }

        let res = match rb.send().await {
            Ok(r) => r,
            Err(e) => {
                let msg = format!("network: {}", e.source_chain());
                pool.mark_failure(key_id, FailKind::Server, &msg, None);
                last_error = Some(msg);
                last_upstream_status = 0;
                lease.release();
                continue;
            }
        };
        let status = res.status().as_u16();
        let res_headers = res.headers().clone();

        // 400 can hide a bad key (Gemini) — peek at it before deciding
        let mut res = Some(res);
        let mut preread: Option<Bytes> = None;
        let mut kind = kind_for_status(status);
        if kind.is_none() && status == 400 {
            let b = res.take().unwrap().bytes().await.unwrap_or_default();
            if adapters::looks_like_auth_error(400, &String::from_utf8_lossy(&b)) {
                kind = Some(FailKind::Auth);
            }
            preread = Some(b);
        }

        // OAuth: a 401 usually means the access token was revoked/rotated — refresh once, retry
        if kind == Some(FailKind::Auth) && lease.key.row.oauth_client_id.is_some() && !oauth_retried.contains(&key_id) {
            oauth_retried.insert(key_id);
            drop(res.take());
            lease.release();
            match app.oauth.credential_for(&pool, key_id, true).await {
                Ok(_) => attempt -= 1, // the refresh is a retry of the same key, not a failover
                Err(e) => {
                    let msg = format!("oauth: {}", e.message);
                    pool.mark_failure(key_id, e.kind, &msg, None);
                    last_error = Some(msg);
                }
            }
            continue;
        }
        if let Some(k) = kind {
            let retry = res_headers.get("retry-after").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<i64>().ok()).filter(|n| *n > 0);
            let detail = match preread.take() {
                Some(b) => String::from_utf8_lossy(&b).to_string(),
                None => match res.take() {
                    Some(r) => r.text().await.unwrap_or_default(),
                    None => String::new(),
                },
            };
            let msg = format!("upstream {status}: {}", chars(&detail, 200));
            pool.mark_failure(key_id, k, &msg, retry);
            last_error = Some(msg);
            last_upstream_status = status;
            lease.release();
            continue; // failover to next key
        }

        // success path (or a client error the next key can't fix) — forward to the client
        lease.commit_session();
        let upstream_type = res_headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/json").to_string();
        let is_stream = preread.is_none() && upstream_type.contains("event-stream");
        let mut out = Response::builder().status(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY));
        let copy_hdrs = |mut b: axum::http::response::Builder| {
            for h in ["x-request-id", "request-id", "location", "retry-after"] {
                if let Some(v) = res_headers.get(h) {
                    b = b.header(h, v.clone());
                }
            }
            b
        };

        if is_stream {
            let translator = if tr.is_some() && (200..300).contains(&status) {
                adapters::create_stream_translator(&cfg, &model, tr.as_ref().map(|t| t.include_usage).unwrap_or(false))
            } else {
                None
            };
            let ct = if translator.is_some() { "text/event-stream; charset=utf-8".to_string() } else { upstream_type.clone() };
            out = copy_hdrs(out.header("content-type", ct).header("x-multipool", cfg.slug.clone()).header("cache-control", "no-cache"));
            let mut end = StreamEnd { app: app.clone(), ctx, pool: pool.clone(), lease: Some(lease), status, usage: None, error: None, done: false };
            let upstream = res.take().unwrap().bytes_stream();
            let body = async_stream::stream! {
                let mut upstream = upstream;
                let mut translator = translator;
                let mut scanner = adapters::SseUsageScanner::default();
                while let Some(item) = upstream.next().await {
                    match item {
                        Ok(chunk) => {
                            if let Some(t) = translator.as_mut() {
                                let o = t.feed(&chunk);
                                end.usage = t.usage;
                                if !o.is_empty() { yield Ok::<Bytes, std::io::Error>(Bytes::from(o)); }
                            } else {
                                scanner.feed(&chunk);
                                end.usage = scanner.usage;
                                yield Ok(chunk);
                            }
                        }
                        Err(e) => { end.error = Some(format!("stream: {e}")); break; }
                    }
                }
                if let Some(t) = translator.as_mut() {
                    let o = t.finish();
                    end.usage = t.usage;
                    if !o.is_empty() { yield Ok(Bytes::from(o)); }
                }
                end.finish();
            };
            return out.body(Body::from_stream(body)).unwrap();
        }

        let bytes = match preread.take() {
            Some(b) => b,
            None => match res.take().unwrap().bytes().await {
                Ok(b) => b,
                Err(e) => {
                    let msg = format!("body: {e}");
                    pool.mark_failure(key_id, FailKind::Server, &msg, None);
                    last_error = Some(msg);
                    lease.release();
                    continue;
                }
            },
        };
        lease.release();
        let ok = (200..300).contains(&status);
        let (resp, usage, resp_error, final_status) = if tr.is_some() {
            // translated: always answer in OpenAI shape
            let text = String::from_utf8_lossy(&bytes).to_string();
            if !ok {
                let v = adapters::translate_error(&text, status);
                (json_response(status, &v), None, Some(format!("upstream {status}: {}", chars(&text, 200))), status)
            } else {
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(native) => {
                        let usage = adapters::usage_from_payload(&native);
                        (json_response(status, &adapters::translate_response(&cfg, &native, &model)), usage, None, status)
                    }
                    Err(_) => (error_json(502, "respons upstream bukan JSON", "upstream_error"), None, Some("non-JSON upstream body".to_string()), 502),
                }
            }
        } else {
            let usage = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| adapters::usage_from_payload(&v));
            let err = (!ok).then(|| format!("upstream {status}: {}", chars(&String::from_utf8_lossy(&bytes), 200)));
            let r = copy_hdrs(out.header("content-type", upstream_type.clone())).body(Body::from(bytes)).unwrap();
            (r, usage, err, status)
        };
        let mut resp = resp;
        resp.headers_mut().insert("x-multipool", HeaderValue::from_str(&cfg.slug).unwrap_or(HeaderValue::from_static("?")));
        pool.mark_success(key_id, usage.as_ref());
        record_log(&app, &ctx, Some(key_id), final_status, status, usage, resp_error.as_deref());
        return resp;
    }

    // every attempt failed
    let le = last_error.unwrap_or_else(|| "all upstream failed".into());
    record_log(&app, &ctx, None, 502, last_upstream_status, None, Some(&le));
    error_json(502, &format!("Semua key upstream gagal. Terakhir: {le}"), "upstream_error")
}

trait SourceChain {
    fn source_chain(&self) -> String;
}

impl SourceChain for reqwest::Error {
    fn source_chain(&self) -> String {
        let mut s = self.to_string();
        let mut cur: Option<&dyn std::error::Error> = std::error::Error::source(self);
        while let Some(e) = cur {
            s.push_str(": ");
            s.push_str(&e.to_string());
            cur = e.source();
        }
        s
    }
}
