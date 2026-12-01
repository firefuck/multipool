//! Dashboard auth: scrypt password hashes (compatible with Node's `scryptSync`),
//! HMAC-signed session cookies, admin API tokens and a tiny login rate limiter.

use crate::db::{now_ms, Db};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use hmac::{Hmac, Mac};
use rand::RngCore;
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;

pub const COOKIE_NAME: &str = "mtp_admin";
const SESSION_TTL_MS: i64 = 12 * 60 * 60 * 1000;

pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

pub fn random_b64u(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    B64U.encode(b)
}

pub fn sha256_hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

pub fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ---- password hashing (scrypt, N=16384 r=8 p=1, 64 bytes — Node defaults) ----------

fn scrypt64(password: &str, salt: &str) -> Vec<u8> {
    let params = scrypt::Params::new(14, 8, 1, 64).expect("scrypt params");
    let mut out = vec![0u8; 64];
    // Node passes the salt *string* (hex text) → its UTF-8 bytes are the salt
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out).expect("scrypt");
    out
}

pub fn hash_password(password: &str) -> String {
    let salt = random_hex(16);
    format!("scrypt:{salt}:{}", hex::encode(scrypt64(password, &salt)))
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.split(':').collect();
    if parts.len() != 3 || parts[0] != "scrypt" || parts[1].is_empty() || parts[2].is_empty() {
        return false;
    }
    let Ok(expected) = hex::decode(parts[2]) else { return false };
    constant_eq(&scrypt64(password, parts[1]), &expected)
}

// ---- signed session tokens -----------------------------------------------------------

fn session_secret(db: &Db) -> String {
    if let Some(s) = db.get_setting("session_secret") {
        return s;
    }
    let s = random_hex(32);
    db.set_setting("session_secret", &s);
    s
}

fn sign(secret: &str, payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac");
    mac.update(payload.as_bytes());
    B64U.encode(mac.finalize().into_bytes())
}

pub fn issue_session(db: &Db, user: &str) -> String {
    let payload = B64U.encode(serde_json::json!({ "u": user, "exp": now_ms() + SESSION_TTL_MS }).to_string());
    let sig = sign(&session_secret(db), &payload);
    format!("{payload}.{sig}")
}

pub fn verify_session(db: &Db, token: &str) -> Option<String> {
    let (payload, sig) = token.split_once('.')?;
    if payload.is_empty() || sig.is_empty() {
        return None;
    }
    let expected = sign(&session_secret(db), payload);
    if !constant_eq(sig.as_bytes(), expected.as_bytes()) {
        return None;
    }
    let data: serde_json::Value = serde_json::from_slice(&B64U.decode(payload).ok()?).ok()?;
    let exp = data.get("exp")?.as_i64()?;
    if exp < now_ms() {
        return None;
    }
    data.get("u")?.as_str().map(str::to_string)
}

pub fn parse_cookies(header: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for part in header.split(';') {
        if let Some((k, v)) = part.split_once('=') {
            let k = k.trim();
            if !k.is_empty() {
                out.insert(k.to_string(), url_decode(v.trim()));
            }
        }
    }
    out
}

fn url_decode(s: &str) -> String {
    url::form_urlencoded::parse(format!("x={}", s.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}

pub fn session_cookie(token: &str, secure: bool) -> String {
    format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{}",
        SESSION_TTL_MS / 1000,
        if secure { "; Secure" } else { "" }
    )
}

pub fn clear_cookie() -> String {
    format!("{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
}

// ---- admin API tokens (REST API without the dashboard cookie) ----------------------------
// mtpa_ = current prefix; zra_ = tokens issued before the rename (still valid)

pub fn is_admin_token(t: &str) -> bool {
    t.starts_with("mtpa_") || t.starts_with("zra_")
}

pub fn create_admin_token(db: &Db, name: &str) -> (i64, String) {
    let token = format!("mtpa_{}", random_hex(24));
    let hint = format!("{}...{}", &token[..8], &token[token.len() - 4..]);
    let name: String = name.chars().take(100).collect();
    let id = db
        .with(|c| {
            c.execute(
                "INSERT INTO admin_tokens (token_hash, token_hint, name, created_at) VALUES (?, ?, ?, ?)",
                params![sha256_hex(&token), hint, name, now_ms()],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap_or(0);
    (id, token)
}

fn verify_admin_token(db: &Db, token: &str) -> Option<String> {
    if !is_admin_token(token) {
        return None;
    }
    let row: Option<(i64, String, i64)> = db
        .with(|c| {
            c.prepare_cached("SELECT id, name, last_used_at FROM admin_tokens WHERE token_hash = ?")?
                .query_row([sha256_hex(token)], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()
        })
        .ok()
        .flatten();
    let (id, name, last) = row?;
    if now_ms() - last > 60_000 {
        let _ = db.with(|c| c.execute("UPDATE admin_tokens SET last_used_at = ? WHERE id = ?", params![now_ms(), id]));
    }
    Some(format!("token:{}", if name.is_empty() { id.to_string() } else { name }))
}

/// Admin identity from the dashboard cookie OR `Authorization: Bearer mtpa_...`.
pub fn read_admin_user(db: &Db, headers: &axum::http::HeaderMap) -> Option<String> {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
    if let Some(t) = auth.strip_prefix("Bearer ") {
        let t = t.trim();
        if is_admin_token(t) {
            return verify_admin_token(db, t);
        }
    }
    let cookies = parse_cookies(headers.get("cookie").and_then(|v| v.to_str().ok()).unwrap_or(""));
    verify_session(db, cookies.get(COOKIE_NAME)?)
}

// ---- tiny login rate limiter (per IP, in-memory) ----------------------------------------

#[derive(Default)]
pub struct LoginLimiter(Mutex<HashMap<String, (u32, i64)>>);

impl LoginLimiter {
    pub fn allowed(&self, ip: &str) -> bool {
        let m = self.0.lock().unwrap();
        !matches!(m.get(ip), Some((_, until)) if *until > now_ms())
    }
    pub fn failure(&self, ip: &str) {
        let mut m = self.0.lock().unwrap();
        let rec = m.entry(ip.to_string()).or_insert((0, 0));
        rec.0 += 1;
        if rec.0 >= 5 {
            rec.1 = now_ms() + 60_000;
            rec.0 = 0;
        }
    }
    pub fn clear(&self, ip: &str) {
        self.0.lock().unwrap().remove(ip);
    }
}
