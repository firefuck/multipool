//! Upstream API formats: auth, request/response translation, usage parsing.
//!
//!   openai    — OpenAI-compatible; everything passes through unchanged.
//!   anthropic — Anthropic Messages API. OpenAI `POST /chat/completions` is translated
//!               to `POST /messages` (and back, incl. SSE + tools); other paths pass through.
//!   gemini    — Google Gemini native API. OpenAI `/chat/completions` is translated to
//!               `models/{m}:generateContent` / `:streamGenerateContent`.
//!   generic   — any REST API (search, scrape, ...): pure passthrough, no model routing.

use crate::db::PoolRow;
use rand::RngCore;
use serde_json::{json, Map, Value};

pub const API_FORMATS: [&str; 4] = ["openai", "anthropic", "gemini", "generic"];
pub const AUTH_STYLES: [&str; 3] = ["bearer", "header", "query"];

pub fn format_auth_default(fmt: &str) -> (&'static str, &'static str) {
    match fmt {
        "anthropic" => ("header", "x-api-key"),
        "gemini" => ("header", "x-goog-api-key"),
        _ => ("bearer", ""),
    }
}

/// Upstream auth for one key: extra headers and/or query params.
pub struct UpstreamAuth {
    pub headers: Vec<(String, String)>,
    pub query: Vec<(String, String)>,
}

pub fn upstream_auth(cfg: &PoolRow, secret: &str) -> UpstreamAuth {
    let legacy = cfg.auth_style == "x-api-key";
    let style = if legacy { "header" } else { cfg.auth_style.as_str() };
    let name = if legacy { "x-api-key" } else { cfg.auth_name.as_str() };
    if style == "header" && !name.is_empty() {
        return UpstreamAuth { headers: vec![(name.to_lowercase(), secret.into())], query: vec![] };
    }
    if style == "query" && !name.is_empty() {
        return UpstreamAuth { headers: vec![], query: vec![(name.into(), secret.into())] };
    }
    UpstreamAuth { headers: vec![("authorization".into(), format!("Bearer {secret}"))], query: vec![] }
}

/// Headers every request to this format needs (client may override).
pub fn format_default_headers(cfg: &PoolRow) -> Vec<(String, String)> {
    if cfg.api_format == "anthropic" {
        vec![("anthropic-version".into(), "2023-06-01".into())]
    } else {
        vec![]
    }
}

pub fn uses_models(cfg: &PoolRow) -> bool {
    cfg.api_format != "generic"
}

/// Path (relative to base_url) that lists models.
pub fn models_request(cfg: &PoolRow) -> (&'static str, &'static str) {
    match cfg.api_format.as_str() {
        "gemini" => ("/models", "pageSize=1000"),
        "anthropic" => ("/models", "limit=1000"),
        _ => ("/models", ""),
    }
}

pub fn parse_model_list(j: &Value) -> Vec<String> {
    let list = j.get("data").and_then(Value::as_array).or_else(|| j.get("models").and_then(Value::as_array));
    let mut out: Vec<String> = Vec::new();
    for m in list.into_iter().flatten() {
        let id = match m {
            Value::String(s) => Some(s.clone()),
            _ => m
                .get("id")
                .and_then(|v| v.as_str().filter(|s| !s.is_empty()))
                .or_else(|| m.get("name").and_then(Value::as_str))
                .map(str::to_string),
        };
        if let Some(id) = id.filter(|s| !s.is_empty()) {
            let id = id.strip_prefix("models/").unwrap_or(&id).to_string();
            if !out.contains(&id) {
                out.push(id);
            }
        }
    }
    out
}

// ---- usage ----------------------------------------------------------------------------

/// Normalized usage: `input` includes cached reads and cache writes.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Usage {
    pub input: i64,
    pub output: i64,
    pub cached: i64,
    pub cache_write: i64,
}

fn n(v: Option<&Value>) -> i64 {
    v.and_then(|x| x.as_i64().or_else(|| x.as_f64().map(|f| f as i64))).unwrap_or(0)
}
fn present(u: &Value, k: &str) -> bool {
    u.get(k).map(|v| !v.is_null()).unwrap_or(false)
}

pub fn normalize_usage(u: Option<&Value>) -> Option<Usage> {
    let u = u.filter(|u| u.is_object())?;
    if present(u, "prompt_tokens") || present(u, "completion_tokens") {
        return Some(Usage {
            input: n(u.get("prompt_tokens")),
            output: n(u.get("completion_tokens")),
            cached: n(u.pointer("/prompt_tokens_details/cached_tokens")),
            cache_write: 0,
        });
    }
    if present(u, "input_tokens") || present(u, "output_tokens") {
        let cached = n(u.get("cache_read_input_tokens"));
        let cache_write = n(u.get("cache_creation_input_tokens"));
        return Some(Usage { input: n(u.get("input_tokens")) + cached + cache_write, output: n(u.get("output_tokens")), cached, cache_write });
    }
    if present(u, "promptTokenCount") || present(u, "candidatesTokenCount") {
        return Some(Usage {
            input: n(u.get("promptTokenCount")),
            output: n(u.get("candidatesTokenCount")) + n(u.get("thoughtsTokenCount")),
            cached: n(u.get("cachedContentTokenCount")),
            cache_write: 0,
        });
    }
    None
}

/// Usage from one parsed JSON payload (full response or one SSE event), any format.
pub fn usage_from_payload(obj: &Value) -> Option<Usage> {
    if !obj.is_object() {
        return None;
    }
    normalize_usage(obj.get("usage"))
        .or_else(|| normalize_usage(obj.pointer("/message/usage")))
        .or_else(|| normalize_usage(obj.get("usageMetadata")))
}

/// Merge partial usages (Anthropic streams split input/output across events).
pub fn merge_usage(a: Option<Usage>, b: Option<Usage>) -> Option<Usage> {
    match (a, b) {
        (None, b) => b,
        (a, None) => a,
        (Some(a), Some(b)) => Some(Usage {
            input: a.input.max(b.input),
            output: a.output.max(b.output),
            cached: a.cached.max(b.cached),
            cache_write: a.cache_write.max(b.cache_write),
        }),
    }
}

fn to_openai_usage(u: Option<Usage>) -> Value {
    match u {
        Some(u) => json!({
            "prompt_tokens": u.input,
            "completion_tokens": u.output,
            "total_tokens": u.input + u.output,
            "prompt_tokens_details": { "cached_tokens": u.cached },
        }),
        None => Value::Null,
    }
}

/// Some providers signal a bad key with a non-401 status (Gemini: 400 "API key not valid").
pub fn looks_like_auth_error(status: u16, body: &str) -> bool {
    if status != 400 {
        return false;
    }
    let b = body.to_lowercase();
    b.contains("api key not valid") || b.contains("api_key_invalid") || b.contains("invalid api key")
}

// ---- request translation (OpenAI chat → native) -------------------------------------------

fn text_of(c: Option<&Value>) -> String {
    match c {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|p| match p {
                Value::String(s) => s.clone(),
                _ => p.get("text").map(js_string).unwrap_or_default(),
            })
            .collect(),
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}

/// JS `String(v)`-ish for scalars.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        Some(_) => true,
    }
}

fn not_null(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null())
}

fn parse_args(s: Option<&Value>) -> Value {
    match s {
        Some(v @ Value::Object(_)) | Some(v @ Value::Array(_)) => v.clone(),
        _ => {
            let raw = s.map(js_string).unwrap_or_default();
            let src = if raw.is_empty() { "{}".to_string() } else { raw.clone() };
            serde_json::from_str(&src).unwrap_or_else(|_| json!({ "_raw": raw }))
        }
    }
}

fn data_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (mime, data) = rest.split_once(";base64,")?;
    if mime.is_empty() || mime.contains(',') {
        return None;
    }
    Some((mime.to_string(), data.to_string()))
}

fn image_url_of(p: &Value) -> String {
    match p.get("image_url") {
        Some(Value::String(s)) => s.clone(),
        Some(o) => o.get("url").map(js_string).unwrap_or_default(),
        None => String::new(),
    }
}

fn max_tokens_of(b: &Value) -> Option<Value> {
    not_null(b.get("max_completion_tokens")).or_else(|| not_null(b.get("max_tokens"))).cloned()
}

fn stops_of(b: &Value) -> Option<Value> {
    match not_null(b.get("stop"))? {
        Value::Array(a) => Some(Value::Array(a.clone())),
        v => Some(json!([v])),
    }
}

fn as_blocks(c: &Value) -> Vec<Value> {
    match c {
        Value::Array(a) => a.clone(),
        v => vec![json!({ "type": "text", "text": js_string(v) })],
    }
}

/// Push a message, merging consecutive same-role turns (Anthropic & Gemini require alternation).
fn push_merged(list: &mut Vec<Value>, role: &str, blocks: Vec<Value>, key: &str) {
    if let Some(last) = list.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some(role) {
            let mut merged = as_blocks(last.get(key).unwrap_or(&Value::Null));
            merged.extend(blocks);
            last[key] = Value::Array(merged);
            return;
        }
    }
    let mut m = Map::new();
    m.insert("role".into(), json!(role));
    m.insert(key.into(), Value::Array(blocks));
    list.push(Value::Object(m));
}

fn anthropic_content(c: Option<&Value>) -> Vec<Value> {
    match c {
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| {
                if p.get("type").and_then(Value::as_str) == Some("image_url") {
                    let url = image_url_of(p);
                    match data_url(&url) {
                        Some((mime, data)) => json!({ "type": "image", "source": { "type": "base64", "media_type": mime, "data": data } }),
                        None => json!({ "type": "image", "source": { "type": "url", "url": url } }),
                    }
                } else {
                    json!({ "type": "text", "text": p.get("text").map(js_string).unwrap_or_default() })
                }
            })
            .collect(),
        other => vec![json!({ "type": "text", "text": text_of(other) })],
    }
}

/// Anthropic only caches up to explicit `cache_control` breakpoints. Place up to 4 on the
/// stable prefix: tools, system, the latest turn and the previous user turn.
fn add_anthropic_cache_breakpoints(out: &mut Map<String, Value>) {
    fn mark(block: Option<&mut Value>) {
        if let Some(Value::Object(b)) = block {
            if !b.contains_key("cache_control") || b["cache_control"].is_null() {
                b.insert("cache_control".into(), json!({ "type": "ephemeral" }));
            }
        }
    }
    if let Some(Value::Array(t)) = out.get_mut("tools") {
        mark(t.last_mut());
    }
    if let Some(Value::String(s)) = out.get("system") {
        if !s.is_empty() {
            let s = s.clone();
            out.insert("system".into(), json!([{ "type": "text", "text": s }]));
        }
    }
    if let Some(Value::Array(sys)) = out.get_mut("system") {
        mark(sys.last_mut());
    }
    if let Some(Value::Array(msgs)) = out.get_mut("messages") {
        let n = msgs.len();
        if n > 0 {
            if let Some(Value::Array(c)) = msgs[n - 1].get_mut("content") {
                mark(c.last_mut());
            }
        }
        if n >= 3 {
            for i in (0..=n - 3).rev() {
                if msgs[i].get("role").and_then(Value::as_str) == Some("user") {
                    if let Some(Value::Array(c)) = msgs[i].get_mut("content") {
                        mark(c.last_mut());
                    }
                    break;
                }
            }
        }
    }
}

pub fn to_anthropic_request(b: &Value, auto_cache: bool) -> Value {
    let mut system: Vec<String> = vec![];
    let mut messages: Vec<Value> = vec![];
    for m in b.get("messages").and_then(Value::as_array).into_iter().flatten() {
        if m.is_null() {
            continue;
        }
        let role = m.get("role").and_then(Value::as_str).unwrap_or("");
        match role {
            "system" | "developer" => system.push(text_of(m.get("content"))),
            "tool" => push_merged(
                &mut messages,
                "user",
                vec![json!({ "type": "tool_result", "tool_use_id": m.get("tool_call_id").cloned().unwrap_or(Value::Null), "content": text_of(m.get("content")) })],
                "content",
            ),
            "assistant" => {
                let mut blocks = vec![];
                let t = text_of(m.get("content"));
                if !t.is_empty() {
                    blocks.push(json!({ "type": "text", "text": t }));
                }
                for tc in m.get("tool_calls").and_then(Value::as_array).into_iter().flatten() {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": tc.get("id").cloned().unwrap_or(Value::Null),
                        "name": tc.pointer("/function/name").cloned().unwrap_or(Value::Null),
                        "input": parse_args(tc.pointer("/function/arguments")),
                    }));
                }
                if !blocks.is_empty() {
                    push_merged(&mut messages, "assistant", blocks, "content"); // Anthropic rejects empty text blocks
                }
            }
            _ => {
                let blocks: Vec<Value> = anthropic_content(m.get("content"))
                    .into_iter()
                    .filter(|x| x.get("type").and_then(Value::as_str) != Some("text") || truthy(x.get("text")))
                    .collect();
                if !blocks.is_empty() {
                    push_merged(&mut messages, "user", blocks, "content");
                }
            }
        }
    }
    let mut out = Map::new();
    out.insert("model".into(), b.get("model").cloned().unwrap_or(Value::Null));
    out.insert("messages".into(), Value::Array(messages));
    out.insert("max_tokens".into(), max_tokens_of(b).unwrap_or(json!(4096)));
    if !system.is_empty() {
        out.insert("system".into(), json!(system.join("\n\n")));
    }
    for k in ["temperature", "top_p", "top_k"] {
        if let Some(v) = not_null(b.get(k)) {
            out.insert(k.into(), v.clone());
        }
    }
    if let Some(s) = stops_of(b) {
        out.insert("stop_sequences".into(), s);
    }
    if truthy(b.get("stream")) {
        out.insert("stream".into(), json!(true));
    }
    if truthy(b.get("user")) {
        out.insert("metadata".into(), json!({ "user_id": js_string(&b["user"]) }));
    }
    if let Some(tools) = b.get("tools").and_then(Value::as_array).filter(|t| !t.is_empty()) {
        let list: Vec<Value> = tools
            .iter()
            .filter(|t| t.get("type").and_then(Value::as_str) == Some("function") || truthy(t.get("function")))
            .map(|t| {
                let f = t.get("function").cloned().unwrap_or(json!({}));
                let mut o = Map::new();
                o.insert("name".into(), f.get("name").cloned().unwrap_or(Value::Null));
                if let Some(d) = f.get("description") {
                    o.insert("description".into(), d.clone());
                }
                o.insert("input_schema".into(), not_null(f.get("parameters")).cloned().unwrap_or(json!({ "type": "object", "properties": {} })));
                Value::Object(o)
            })
            .collect();
        out.insert("tools".into(), Value::Array(list));
        let tc = b.get("tool_choice");
        let choice = match tc {
            Some(Value::String(s)) if s == "required" => Some(json!({ "type": "any" })),
            Some(Value::String(s)) if s == "none" => Some(json!({ "type": "none" })),
            Some(Value::String(s)) if s == "auto" => Some(json!({ "type": "auto" })),
            Some(o @ Value::Object(_)) if truthy(o.pointer("/function/name")) => Some(json!({ "type": "tool", "name": o.pointer("/function/name").unwrap() })),
            _ => None,
        };
        if let Some(mut c) = choice {
            if b.get("parallel_tool_calls") == Some(&Value::Bool(false)) {
                c["disable_parallel_tool_use"] = json!(true);
            }
            out.insert("tool_choice".into(), c);
        }
    }
    if auto_cache {
        add_anthropic_cache_breakpoints(&mut out);
    }
    Value::Object(out)
}

fn gemini_parts(c: Option<&Value>) -> Vec<Value> {
    match c {
        Some(Value::String(s)) => vec![json!({ "text": s })],
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| {
                if p.get("type").and_then(Value::as_str) == Some("image_url") {
                    let url = image_url_of(p);
                    match data_url(&url) {
                        Some((mime, data)) => json!({ "inlineData": { "mimeType": mime, "data": data } }),
                        None => json!({ "fileData": { "fileUri": url } }),
                    }
                } else {
                    json!({ "text": p.get("text").map(js_string).unwrap_or_default() })
                }
            })
            .collect(),
        other => vec![json!({ "text": text_of(other) })],
    }
}

/// Gemini rejects some JSON-schema keys OpenAI tools commonly carry.
fn clean_schema(s: &Value) -> Value {
    match s {
        Value::Array(a) => Value::Array(a.iter().map(clean_schema).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .filter(|(k, _)| !matches!(k.as_str(), "$schema" | "additionalProperties" | "strict"))
                .map(|(k, v)| (k.clone(), clean_schema(v)))
                .collect(),
        ),
        v => v.clone(),
    }
}

pub fn to_gemini_request(b: &Value) -> Value {
    let mut system: Vec<String> = vec![];
    let mut contents: Vec<Value> = vec![];
    let mut tool_names: std::collections::HashMap<String, Value> = Default::default();
    for m in b.get("messages").and_then(Value::as_array).into_iter().flatten() {
        if m.is_null() {
            continue;
        }
        match m.get("role").and_then(Value::as_str).unwrap_or("") {
            "system" | "developer" => system.push(text_of(m.get("content"))),
            "tool" => {
                let mut response = parse_args(Some(&json!(text_of(m.get("content")))));
                if !response.is_object() {
                    response = json!({ "result": response });
                }
                if let Some(raw) = response.get("_raw").cloned() {
                    response = json!({ "result": raw });
                }
                let id = m.get("tool_call_id").map(js_string).unwrap_or_default();
                let name = tool_names
                    .get(&id)
                    .filter(|v| truthy(Some(v)))
                    .cloned()
                    .or_else(|| not_null(m.get("name")).cloned())
                    .unwrap_or(json!("tool"));
                push_merged(&mut contents, "user", vec![json!({ "functionResponse": { "name": name, "response": response } })], "parts");
            }
            "assistant" => {
                let mut parts = vec![];
                let t = text_of(m.get("content"));
                if !t.is_empty() {
                    parts.push(json!({ "text": t }));
                }
                for tc in m.get("tool_calls").and_then(Value::as_array).into_iter().flatten() {
                    let name = tc.pointer("/function/name").cloned().unwrap_or(Value::Null);
                    tool_names.insert(tc.get("id").map(js_string).unwrap_or_default(), name.clone());
                    parts.push(json!({ "functionCall": { "name": name, "args": parse_args(tc.pointer("/function/arguments")) } }));
                }
                if parts.is_empty() {
                    parts.push(json!({ "text": "" }));
                }
                push_merged(&mut contents, "model", parts, "parts");
            }
            _ => push_merged(&mut contents, "user", gemini_parts(m.get("content")), "parts"),
        }
    }
    // push_merged builds {type:'text'} placeholders for string content — convert to Gemini parts
    for c in contents.iter_mut() {
        if let Some(Value::Array(parts)) = c.get_mut("parts") {
            for p in parts.iter_mut() {
                if p.get("type").and_then(Value::as_str) == Some("text") {
                    *p = json!({ "text": p.get("text").cloned().unwrap_or(json!("")) });
                }
            }
        }
    }
    let mut out = Map::new();
    out.insert("contents".into(), Value::Array(contents));
    if !system.is_empty() {
        out.insert("systemInstruction".into(), json!({ "parts": [{ "text": system.join("\n\n") }] }));
    }
    let mut gc = Map::new();
    for (from, to) in [("temperature", "temperature"), ("top_p", "topP"), ("top_k", "topK")] {
        if let Some(v) = not_null(b.get(from)) {
            gc.insert(to.into(), v.clone());
        }
    }
    if let Some(v) = max_tokens_of(b) {
        gc.insert("maxOutputTokens".into(), v);
    }
    if let Some(s) = stops_of(b) {
        gc.insert("stopSequences".into(), s);
    }
    if let Some(v) = not_null(b.get("n")) {
        gc.insert("candidateCount".into(), v.clone());
    }
    let rf = b.pointer("/response_format/type").and_then(Value::as_str);
    if rf == Some("json_object") || rf == Some("json_schema") {
        gc.insert("responseMimeType".into(), json!("application/json"));
        if let Some(schema) = b.pointer("/response_format/json_schema/schema").filter(|v| truthy(Some(v))) {
            gc.insert("responseSchema".into(), clean_schema(schema));
        }
    }
    if !gc.is_empty() {
        out.insert("generationConfig".into(), Value::Object(gc));
    }
    if let Some(tools) = b.get("tools").and_then(Value::as_array).filter(|t| !t.is_empty()) {
        let decls: Vec<Value> = tools
            .iter()
            .filter(|t| truthy(t.get("function")))
            .map(|t| {
                let f = &t["function"];
                let mut o = Map::new();
                o.insert("name".into(), f.get("name").cloned().unwrap_or(Value::Null));
                if let Some(d) = f.get("description") {
                    o.insert("description".into(), d.clone());
                }
                if let Some(p) = f.get("parameters").filter(|v| truthy(Some(v))) {
                    o.insert("parameters".into(), clean_schema(p));
                }
                Value::Object(o)
            })
            .collect();
        out.insert("tools".into(), json!([{ "functionDeclarations": decls }]));
        match b.get("tool_choice") {
            Some(Value::String(s)) if s == "required" => {
                out.insert("toolConfig".into(), json!({ "functionCallingConfig": { "mode": "ANY" } }));
            }
            Some(Value::String(s)) if s == "none" => {
                out.insert("toolConfig".into(), json!({ "functionCallingConfig": { "mode": "NONE" } }));
            }
            Some(o @ Value::Object(_)) if truthy(o.pointer("/function/name")) => {
                out.insert(
                    "toolConfig".into(),
                    json!({ "functionCallingConfig": { "mode": "ANY", "allowedFunctionNames": [o.pointer("/function/name").unwrap()] } }),
                );
            }
            _ => {}
        }
    }
    Value::Object(out)
}

pub struct Translated {
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub stream: bool,
    pub include_usage: bool,
}

/// Decide whether a request must be translated for this pool (`path` is relative to the
/// pool base, no query). `None` = passthrough.
pub fn translate_request(cfg: &PoolRow, path: &str, parsed: Option<&Value>) -> Option<Translated> {
    let parsed = parsed.filter(|p| p.is_object())?;
    if path != "/chat/completions" {
        return None;
    }
    let stream = parsed.get("stream") == Some(&Value::Bool(true));
    let include_usage = truthy(parsed.pointer("/stream_options/include_usage"));
    match cfg.api_format.as_str() {
        "anthropic" => Some(Translated {
            path: "/messages".into(),
            query: vec![],
            body: serde_json::to_vec(&to_anthropic_request(parsed, cfg.auto_cache)).unwrap_or_default(),
            stream,
            include_usage,
        }),
        "gemini" => {
            let model = parsed.get("model").map(js_string).unwrap_or_default();
            let model = model.strip_prefix("models/").unwrap_or(&model).to_string();
            Some(Translated {
                path: format!("/models/{}:{}", encode_uri_component(&model), if stream { "streamGenerateContent" } else { "generateContent" }),
                query: if stream { vec![("alt".into(), "sse".into())] } else { vec![] },
                body: serde_json::to_vec(&to_gemini_request(parsed)).unwrap_or_default(),
                stream,
                include_usage,
            })
        }
        _ => None,
    }
}

/// JS `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

// ---- response translation (native → OpenAI chat) --------------------------------------------

fn rand_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}
fn chat_id() -> String {
    format!("chatcmpl-{}", rand_hex(12))
}
fn now_s() -> i64 {
    crate::db::now_ms() / 1000
}

fn anthropic_finish(r: &str) -> &'static str {
    match r {
        "max_tokens" => "length",
        "tool_use" => "tool_calls",
        "refusal" => "content_filter",
        _ => "stop",
    }
}

fn gemini_finish(r: &str) -> &'static str {
    match r {
        "MAX_TOKENS" => "length",
        "SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "BLOCKLIST" | "SPII" => "content_filter",
        _ => "stop",
    }
}

fn message_value(text: String, reasoning: String, tool_calls: Vec<Value>) -> Value {
    let mut m = Map::new();
    m.insert("role".into(), json!("assistant"));
    m.insert(
        "content".into(),
        if !text.is_empty() { json!(text) } else if !tool_calls.is_empty() { Value::Null } else { json!("") },
    );
    if !reasoning.is_empty() {
        m.insert("reasoning_content".into(), json!(reasoning));
    }
    if !tool_calls.is_empty() {
        m.insert("tool_calls".into(), Value::Array(tool_calls));
    }
    Value::Object(m)
}

fn completion(id: String, model: Value, choices: Vec<Value>, usage: Option<Usage>) -> Value {
    let mut o = Map::new();
    o.insert("id".into(), json!(id));
    o.insert("object".into(), json!("chat.completion"));
    o.insert("created".into(), json!(now_s()));
    o.insert("model".into(), model);
    o.insert("choices".into(), Value::Array(choices));
    if usage.is_some() {
        o.insert("usage".into(), to_openai_usage(usage));
    }
    Value::Object(o)
}

pub fn from_anthropic_response(r: &Value, model: &str) -> Value {
    let (mut text, mut reasoning, mut tool_calls) = (String::new(), String::new(), vec![]);
    for b in r.get("content").and_then(Value::as_array).into_iter().flatten() {
        match b.get("type").and_then(Value::as_str) {
            Some("text") => text.push_str(&b.get("text").map(js_string).unwrap_or_default()),
            Some("thinking") => reasoning.push_str(&b.get("thinking").map(js_string).unwrap_or_default()),
            Some("tool_use") => tool_calls.push(json!({
                "id": b.get("id").cloned().unwrap_or(Value::Null),
                "type": "function",
                "function": { "name": b.get("name").cloned().unwrap_or(Value::Null), "arguments": not_null(b.get("input")).cloned().unwrap_or(json!({})).to_string() },
            })),
            _ => {}
        }
    }
    let id = r.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| format!("chatcmpl-{s}")).unwrap_or_else(chat_id);
    let model_v = r.get("model").filter(|v| truthy(Some(v))).cloned().unwrap_or(json!(model));
    let finish = anthropic_finish(r.get("stop_reason").and_then(Value::as_str).unwrap_or(""));
    let choice = json!({ "index": 0, "message": message_value(text, reasoning, tool_calls), "finish_reason": finish });
    completion(id, model_v, vec![choice], normalize_usage(r.get("usage")))
}

fn gemini_candidate_to_choice(c: &Value, index: usize) -> Value {
    let (mut text, mut reasoning, mut tool_calls) = (String::new(), String::new(), vec![]);
    for p in c.pointer("/content/parts").and_then(Value::as_array).into_iter().flatten() {
        if let Some(fc) = p.get("functionCall").filter(|v| truthy(Some(v))) {
            tool_calls.push(json!({
                "id": format!("call_{}", rand_hex(8)),
                "type": "function",
                "function": { "name": fc.get("name").cloned().unwrap_or(Value::Null), "arguments": not_null(fc.get("args")).cloned().unwrap_or(json!({})).to_string() },
            }));
        } else if truthy(p.get("thought")) && truthy(p.get("text")) {
            reasoning.push_str(&js_string(&p["text"]));
        } else if truthy(p.get("text")) {
            text.push_str(&js_string(&p["text"]));
        }
    }
    let finish = if !tool_calls.is_empty() { "tool_calls" } else { gemini_finish(c.get("finishReason").and_then(Value::as_str).unwrap_or("")) };
    json!({ "index": index, "message": message_value(text, reasoning, tool_calls), "finish_reason": finish })
}

pub fn from_gemini_response(r: &Value, model: &str) -> Value {
    let fallback = json!([{ "content": { "parts": [] }, "finishReason": if truthy(r.pointer("/promptFeedback/blockReason")) { "SAFETY" } else { "STOP" } }]);
    let cands = r.get("candidates").and_then(Value::as_array).filter(|a| !a.is_empty()).cloned().unwrap_or_else(|| fallback.as_array().unwrap().clone());
    let id = r.get("responseId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| format!("chatcmpl-{s}")).unwrap_or_else(chat_id);
    let model_v = r.get("modelVersion").filter(|v| truthy(Some(v))).cloned().unwrap_or(json!(model));
    let choices = cands.iter().enumerate().map(|(i, c)| gemini_candidate_to_choice(c, i)).collect();
    completion(id, model_v, choices, normalize_usage(r.get("usageMetadata")))
}

pub fn translate_response(cfg: &PoolRow, j: &Value, model: &str) -> Value {
    match cfg.api_format.as_str() {
        "anthropic" => from_anthropic_response(j, model),
        "gemini" => from_gemini_response(j, model),
        _ => j.clone(),
    }
}

/// Provider error body → OpenAI-shaped error object.
pub fn translate_error(text: &str, status: u16) -> Value {
    let mut message: String = text.chars().take(2000).collect();
    if message.is_empty() {
        message = format!("upstream {status}");
    }
    let mut kind = "upstream_error".to_string();
    if let Ok(j) = serde_json::from_str::<Value>(text) {
        let e = if let Value::Array(a) = &j { a.first().and_then(|x| x.get("error")).cloned() } else { j.get("error").cloned() };
        if let Some(e) = e.filter(|e| truthy(Some(e))) {
            if let Some(m) = e.get("message").filter(|v| truthy(Some(v))) {
                message = js_string(m);
            }
            if let Some(t) = e.get("type").filter(|v| truthy(Some(v))).or_else(|| e.get("status").filter(|v| truthy(Some(v)))) {
                kind = js_string(t);
            }
        }
    }
    json!({ "error": { "message": message, "type": kind, "code": status } })
}

// ---- streaming translation (native SSE → OpenAI SSE) ------------------------------------------

/// Byte-buffered SSE line splitter (handles multi-byte characters split across chunks).
#[derive(Default)]
struct LineBuf {
    buf: Vec<u8>,
}

impl LineBuf {
    fn push(&mut self, chunk: &[u8], mut on_line: impl FnMut(&str)) {
        self.buf.extend_from_slice(chunk);
        while let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=i).collect();
            let s = String::from_utf8_lossy(&line[..line.len() - 1]);
            on_line(s.strip_suffix('\r').unwrap_or(&s));
        }
        if self.buf.len() > 4 * 1024 * 1024 {
            self.buf.clear(); // runaway guard
        }
    }
    fn take_rest(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            return None;
        }
        let s = String::from_utf8_lossy(&self.buf).to_string();
        self.buf.clear();
        Some(s)
    }
}

enum Flavor {
    Anthropic { tool_index: std::collections::HashMap<i64, usize>, finish: Option<&'static str> },
    Gemini { tool_count: usize, last_finish: Option<String> },
}

/// Converts a native SSE stream into OpenAI `chat.completion.chunk` events.
pub struct StreamTranslator {
    model: String,
    include_usage: bool,
    id: String,
    created: i64,
    pub usage: Option<Usage>,
    lines: LineBuf,
    event: String,
    sent_role: bool,
    finished: bool,
    out: Vec<u8>,
    flavor: Flavor,
}

pub fn create_stream_translator(cfg: &PoolRow, model: &str, include_usage: bool) -> Option<StreamTranslator> {
    let flavor = match cfg.api_format.as_str() {
        "anthropic" => Flavor::Anthropic { tool_index: Default::default(), finish: None },
        "gemini" => Flavor::Gemini { tool_count: 0, last_finish: None },
        _ => return None,
    };
    Some(StreamTranslator {
        model: model.into(),
        include_usage,
        id: chat_id(),
        created: now_s(),
        usage: None,
        lines: LineBuf::default(),
        event: String::new(),
        sent_role: false,
        finished: false,
        out: vec![],
        flavor,
    })
}

impl StreamTranslator {
    /// Feed upstream bytes; returns translated bytes to forward (may be empty).
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<u8> {
        let mut lines = std::mem::take(&mut self.lines);
        lines.push(chunk, |l| self.line(l));
        self.lines = lines;
        std::mem::take(&mut self.out)
    }

    /// Upstream ended: flush and terminate the OpenAI stream.
    pub fn finish(&mut self) -> Vec<u8> {
        if let Some(rest) = self.lines.take_rest() {
            self.line(&rest);
        }
        self.finish_inner();
        std::mem::take(&mut self.out)
    }

    fn line(&mut self, line: &str) {
        if let Some(ev) = line.strip_prefix("event:") {
            self.event = ev.trim().to_string();
            return;
        }
        let Some(payload) = line.strip_prefix("data:") else {
            if line.is_empty() {
                self.event.clear();
            }
            return;
        };
        let payload = payload.trim();
        if payload.is_empty() || payload == "[DONE]" {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(payload) else { return };
        let ev = if self.event.is_empty() { obj.get("type").and_then(Value::as_str).unwrap_or("").to_string() } else { self.event.clone() };
        self.on_event(&ev, &obj);
    }

    fn emit_delta(&mut self, delta: Value, finish: Option<&str>) {
        let mut delta = delta;
        if !self.sent_role {
            self.sent_role = true;
            let mut m = Map::new();
            m.insert("role".into(), json!("assistant"));
            if let Value::Object(d) = delta {
                m.extend(d);
            }
            delta = Value::Object(m);
        }
        let chunk = json!({
            "id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model,
            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }],
        });
        self.out.extend_from_slice(format!("data: {chunk}\n\n").as_bytes());
    }

    fn emit_error(&mut self, message: &str, kind: &str) {
        let e = json!({ "error": { "message": message, "type": kind } });
        self.out.extend_from_slice(format!("data: {e}\n\n").as_bytes());
    }

    fn finish_inner(&mut self) {
        if self.finished {
            return;
        }
        if let Flavor::Gemini { tool_count, last_finish } = &self.flavor {
            if self.sent_role {
                let f = if *tool_count > 0 { "tool_calls" } else { gemini_finish(last_finish.as_deref().unwrap_or("")) };
                self.emit_delta(json!({}), Some(f));
            }
        }
        self.finished = true;
        if !self.sent_role {
            self.emit_delta(json!({ "content": "" }), Some("stop"));
        }
        if self.include_usage && self.usage.is_some() {
            let chunk = json!({
                "id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model,
                "choices": [], "usage": to_openai_usage(self.usage),
            });
            self.out.extend_from_slice(format!("data: {chunk}\n\n").as_bytes());
        }
        self.out.extend_from_slice(b"data: [DONE]\n\n");
    }

    fn on_event(&mut self, kind: &str, d: &Value) {
        match &mut self.flavor {
            Flavor::Anthropic { .. } => self.on_anthropic(kind, d),
            Flavor::Gemini { .. } => self.on_gemini(d),
        }
    }

    fn on_anthropic(&mut self, kind: &str, d: &Value) {
        match kind {
            "message_start" => {
                if let Some(m) = d.pointer("/message/model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    self.model = m.to_string();
                }
                self.usage = merge_usage(self.usage, normalize_usage(d.pointer("/message/usage")));
                self.emit_delta(json!({ "content": "" }), None);
            }
            "content_block_start" => {
                if d.pointer("/content_block/type").and_then(Value::as_str) == Some("tool_use") {
                    let block_index = n(d.get("index"));
                    let idx = if let Flavor::Anthropic { tool_index, .. } = &mut self.flavor {
                        let idx = tool_index.len();
                        tool_index.insert(block_index, idx);
                        idx
                    } else {
                        0
                    };
                    let cb = &d["content_block"];
                    self.emit_delta(
                        json!({ "tool_calls": [{ "index": idx, "id": cb.get("id").cloned().unwrap_or(Value::Null), "type": "function",
                                "function": { "name": cb.get("name").cloned().unwrap_or(Value::Null), "arguments": "" } }] }),
                        None,
                    );
                }
            }
            "content_block_delta" => {
                let delta = d.get("delta").cloned().unwrap_or(json!({}));
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => self.emit_delta(json!({ "content": delta.get("text").cloned().unwrap_or(json!("")) }), None),
                    Some("thinking_delta") => self.emit_delta(json!({ "reasoning_content": delta.get("thinking").cloned().unwrap_or(json!("")) }), None),
                    Some("input_json_delta") => {
                        let block_index = n(d.get("index"));
                        let idx = if let Flavor::Anthropic { tool_index, .. } = &self.flavor { tool_index.get(&block_index).copied() } else { None };
                        if let Some(idx) = idx {
                            self.emit_delta(
                                json!({ "tool_calls": [{ "index": idx, "function": { "arguments": delta.get("partial_json").cloned().unwrap_or(json!("")) } }] }),
                                None,
                            );
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                self.usage = merge_usage(self.usage, normalize_usage(d.get("usage")));
                if let Some(r) = d.pointer("/delta/stop_reason").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    if let Flavor::Anthropic { finish, .. } = &mut self.flavor {
                        *finish = Some(anthropic_finish(r));
                    }
                }
            }
            "message_stop" => {
                let f = if let Flavor::Anthropic { finish, .. } = &self.flavor { finish.unwrap_or("stop") } else { "stop" };
                self.emit_delta(json!({}), Some(f));
                self.finish_inner();
            }
            "error" => {
                let msg = d.pointer("/error/message").map(js_string).unwrap_or_else(|| "upstream stream error".into());
                let kind = d.pointer("/error/type").map(js_string).unwrap_or_else(|| "upstream_error".into());
                self.emit_error(&msg, &kind);
                self.finish_inner();
            }
            _ => {}
        }
    }

    fn on_gemini(&mut self, d: &Value) {
        if let Some(e) = d.get("error").filter(|v| truthy(Some(v))) {
            let msg = e.get("message").map(js_string).unwrap_or_else(|| "upstream stream error".into());
            let kind = e.get("status").map(js_string).unwrap_or_else(|| "upstream_error".into());
            self.emit_error(&msg, &kind);
            return;
        }
        if let Some(m) = d.get("modelVersion").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            self.model = m.to_string();
        }
        if let Some(u) = normalize_usage(d.get("usageMetadata")) {
            self.usage = Some(u); // Gemini sends cumulative usage
        }
        let Some(c) = d.pointer("/candidates/0").cloned() else { return };
        for p in c.pointer("/content/parts").and_then(Value::as_array).cloned().unwrap_or_default() {
            if let Some(fc) = p.get("functionCall").filter(|v| truthy(Some(v))) {
                let idx = if let Flavor::Gemini { tool_count, .. } = &mut self.flavor {
                    *tool_count += 1;
                    *tool_count - 1
                } else {
                    0
                };
                self.emit_delta(
                    json!({ "tool_calls": [{ "index": idx, "id": format!("call_{}", rand_hex(8)), "type": "function",
                            "function": { "name": fc.get("name").cloned().unwrap_or(Value::Null),
                                          "arguments": not_null(fc.get("args")).cloned().unwrap_or(json!({})).to_string() } }] }),
                    None,
                );
            } else if truthy(p.get("thought")) && truthy(p.get("text")) {
                self.emit_delta(json!({ "reasoning_content": p["text"] }), None);
            } else if truthy(p.get("text")) {
                self.emit_delta(json!({ "content": p["text"] }), None);
            }
        }
        if let Some(f) = c.get("finishReason").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            if let Flavor::Gemini { last_finish, .. } = &mut self.flavor {
                *last_finish = Some(f.to_string());
            }
        }
    }
}

/// Passthrough usage sniffer for any SSE format (OpenAI / Anthropic native / Gemini native).
#[derive(Default)]
pub struct SseUsageScanner {
    pub usage: Option<Usage>,
    buf: Vec<u8>,
}

impl SseUsageScanner {
    pub fn feed(&mut self, chunk: &[u8]) {
        self.buf.extend_from_slice(chunk);
        while let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=i).collect();
            let text = String::from_utf8_lossy(&line);
            let t = text.trim();
            let Some(payload) = t.strip_prefix("data:") else { continue };
            let payload = payload.trim();
            if payload.is_empty() || payload == "[DONE]" || !payload.contains("\"usage") {
                continue;
            }
            if let Ok(obj) = serde_json::from_str::<Value>(payload) {
                if let Some(u) = usage_from_payload(&obj) {
                    self.usage = if obj.get("usageMetadata").is_some() { Some(u) } else { merge_usage(self.usage, Some(u)) };
                }
            }
        }
        if self.buf.len() > 64 * 1024 {
            let keep = self.buf.split_off(self.buf.len() - 1024);
            self.buf = keep;
        }
    }
}
