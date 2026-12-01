//! OAuth2 credentials for upstream pools: an upstream "key" may be an OAuth account. The
//! gateway stores its refresh token (or uses client_credentials) and mints short-lived
//! access tokens on demand — before expiry, and once more when the upstream answers 401.

use crate::auth::{random_b64u, random_hex};
use crate::db::{now_ms, Db};
use crate::pool::{FailKind, KeyPool};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const GRANT_TYPES: [&str; 3] = ["authorization_code", "client_credentials", "refresh_token"];
const EARLY_REFRESH_MS: i64 = 60_000;
const STATE_TTL_MS: i64 = 10 * 60 * 1000;

pub fn presets() -> Value {
    json!({
        "google": {
            "name": "Google (Vertex AI / Gemini API)",
            "grant_type": "authorization_code",
            "auth_url": "https://accounts.google.com/o/oauth2/v2/auth",
            "token_url": "https://oauth2.googleapis.com/token",
            "scopes": "https://www.googleapis.com/auth/cloud-platform",
            "extra_params": "access_type=offline&prompt=consent",
            "hint": "Buat OAuth client (Web application) di Google Cloud Console → APIs & Services → Credentials, tambahkan redirect URI di bawah. Pool: base URL Vertex OpenAI-compatible, mis. https://us-central1-aiplatform.googleapis.com/v1/projects/PROJECT/locations/us-central1/endpoints/openapi"
        },
        "microsoft": {
            "name": "Microsoft Entra ID (Azure OpenAI)",
            "grant_type": "client_credentials",
            "auth_url": "",
            "token_url": "https://login.microsoftonline.com/TENANT_ID/oauth2/v2.0/token",
            "scopes": "https://cognitiveservices.azure.com/.default",
            "extra_params": "",
            "hint": "Daftarkan app di Entra ID, buat client secret, beri role \"Cognitive Services OpenAI User\" di resource Azure OpenAI. Ganti TENANT_ID. Pool: https://RESOURCE.openai.azure.com/openai/v1"
        },
        "custom": {
            "name": "Custom OAuth2",
            "grant_type": "authorization_code",
            "auth_url": "",
            "token_url": "",
            "scopes": "",
            "extra_params": "",
            "hint": "Isi endpoint OAuth2 dari provider yang resmi mendukung OAuth untuk API-nya."
        }
    })
}

#[derive(Debug, Clone)]
pub struct OAuthError {
    pub message: String,
    pub kind: FailKind, // Auth → refresh token rejected (key is dead); Server → try later
}

impl OAuthError {
    fn new(message: impl Into<String>, kind: FailKind) -> Self {
        OAuthError { message: message.into(), kind }
    }
}

impl std::fmt::Display for OAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

#[derive(Clone, Debug, Default)]
pub struct ClientRow {
    pub id: i64,
    pub name: String,
    pub preset: String,
    pub grant_type: String,
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    pub client_secret: String,
    pub scopes: String,
    pub extra_params: String,
    pub created_at: i64,
}

const CLIENT_COLS: &str = "id, name, preset, grant_type, auth_url, token_url, client_id, client_secret, scopes, extra_params, created_at";

fn client_from_row(r: &rusqlite::Row) -> rusqlite::Result<ClientRow> {
    Ok(ClientRow {
        id: r.get(0)?,
        name: r.get(1)?,
        preset: r.get(2)?,
        grant_type: r.get(3)?,
        auth_url: r.get(4)?,
        token_url: r.get(5)?,
        client_id: r.get(6)?,
        client_secret: r.get(7)?,
        scopes: r.get(8)?,
        extra_params: r.get(9)?,
        created_at: r.get(10)?,
    })
}

pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: i64,
    pub subject: String,
}

struct Pending {
    client_id: i64,
    pool_id: i64,
    verifier: String,
    redirect_uri: String,
    label: String,
    exp: i64,
}

pub struct OAuth {
    db: Arc<Db>,
    http: reqwest::Client,
    pending: Mutex<HashMap<String, Pending>>,
    locks: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
}

pub fn mask_token(t: &str) -> String {
    let chars: Vec<char> = t.chars().collect();
    if chars.is_empty() {
        String::new()
    } else if chars.len() <= 12 {
        "•••".into()
    } else {
        format!("{}…{}", chars[..6].iter().collect::<String>(), chars[chars.len() - 4..].iter().collect::<String>())
    }
}

/// Display info from an id_token (not verified — label only, never used for auth).
fn subject_from_id_token(id_token: Option<&str>) -> String {
    let Some(t) = id_token else { return String::new() };
    let Some(mid) = t.split('.').nth(1) else { return String::new() };
    let Ok(raw) = B64U.decode(mid.trim_end_matches('=')) else { return String::new() };
    let Ok(p) = serde_json::from_slice::<Value>(&raw) else { return String::new() };
    for k in ["email", "preferred_username", "upn", "sub"] {
        if let Some(s) = p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            return s.chars().take(200).collect();
        }
    }
    String::new()
}

impl OAuth {
    pub fn new(db: Arc<Db>, http: reqwest::Client) -> OAuth {
        OAuth { db, http, pending: Mutex::new(HashMap::new()), locks: Mutex::new(HashMap::new()) }
    }

    pub fn list_clients(&self) -> Vec<ClientRow> {
        self.db
            .with(|c| {
                let mut st = c.prepare_cached(&format!("SELECT {CLIENT_COLS} FROM oauth_clients ORDER BY id"))?;
                let v = st.query_map([], client_from_row)?.collect();
                v
            })
            .unwrap_or_default()
    }

    pub fn get_client(&self, id: i64) -> Option<ClientRow> {
        self.db
            .with(|c| c.prepare_cached(&format!("SELECT {CLIENT_COLS} FROM oauth_clients WHERE id = ?"))?.query_row([id], client_from_row).optional())
            .ok()
            .flatten()
    }

    pub fn key_count(&self, client_id: i64) -> i64 {
        self.db
            .with(|c| c.query_row("SELECT COUNT(*) FROM upstream_keys WHERE oauth_client_id = ?", [client_id], |r| r.get(0)))
            .unwrap_or(0)
    }

    pub fn create_client(&self, c: &ClientRow) -> i64 {
        self.db
            .with(|db| {
                db.execute(
                    "INSERT INTO oauth_clients (name, preset, grant_type, auth_url, token_url, client_id, client_secret, scopes, extra_params, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![c.name, c.preset, c.grant_type, c.auth_url, c.token_url, c.client_id, c.client_secret, c.scopes, c.extra_params, now_ms()],
                )?;
                Ok(db.last_insert_rowid())
            })
            .unwrap_or(0)
    }

    pub fn update_client(&self, c: &ClientRow) {
        let _ = self.db.with(|db| {
            db.execute(
                "UPDATE oauth_clients SET name=?, preset=?, grant_type=?, auth_url=?, token_url=?, client_id=?, client_secret=?, scopes=?, extra_params=? WHERE id=?",
                params![c.name, c.preset, c.grant_type, c.auth_url, c.token_url, c.client_id, c.client_secret, c.scopes, c.extra_params, c.id],
            )
        });
    }

    pub fn delete_client(&self, id: i64) {
        let _ = self.db.with(|db| db.execute("DELETE FROM oauth_clients WHERE id = ?", [id]));
    }

    async fn token_request(&self, client: &ClientRow, mut form: Vec<(String, String)>) -> Result<Tokens, OAuthError> {
        form.push(("client_id".into(), client.client_id.clone()));
        if !client.client_secret.is_empty() {
            form.push(("client_secret".into(), client.client_secret.clone()));
        }
        let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form.iter()).finish();
        let res = self
            .http
            .post(&client.token_url)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("accept", "application/json")
            .body(body)
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| OAuthError::new(format!("token endpoint tidak bisa dihubungi: {e}"), FailKind::Server))?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        let j: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
            // some servers answer form-encoded
            let m: serde_json::Map<String, Value> =
                url::form_urlencoded::parse(text.as_bytes()).map(|(k, v)| (k.into_owned(), Value::String(v.into_owned()))).collect();
            Value::Object(m)
        });
        let access = j.get("access_token").and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_i64().map(|n| n.to_string())));
        if !(200..300).contains(&status) || access.as_deref().map(str::is_empty).unwrap_or(true) {
            let s = |k: &str| j.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
            let reason = s("error_description")
                .or_else(|| s("error"))
                .or_else(|| Some(text.chars().take(200).collect::<String>()).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| format!("HTTP {status}"));
            let err = s("error").unwrap_or_default();
            let fatal = ["invalid_grant", "invalid_client", "unauthorized_client"].iter().any(|e| err.contains(e)) || status == 401;
            return Err(OAuthError::new(format!("token ditolak: {reason}"), if fatal { FailKind::Auth } else { FailKind::Server }));
        }
        let expires_in = j.get("expires_in").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).filter(|n| *n > 0.0).unwrap_or(3600.0);
        Ok(Tokens {
            access_token: access.unwrap(),
            refresh_token: j.get("refresh_token").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
            expires_at: now_ms() + (expires_in.max(30.0) * 1000.0) as i64,
            subject: subject_from_id_token(j.get("id_token").and_then(Value::as_str)),
        })
    }

    fn grant_for(client: &ClientRow, refresh_token: Option<&str>) -> Result<Vec<(String, String)>, OAuthError> {
        let rt = refresh_token.filter(|s| !s.is_empty());
        if client.grant_type == "client_credentials" && rt.is_none() {
            let mut p = vec![("grant_type".to_string(), "client_credentials".to_string())];
            if !client.scopes.is_empty() {
                p.push(("scope".into(), client.scopes.clone()));
            }
            return Ok(p);
        }
        let rt = rt.ok_or_else(|| OAuthError::new("akun OAuth ini belum punya refresh token", FailKind::Auth))?;
        Ok(vec![("grant_type".into(), "refresh_token".into()), ("refresh_token".into(), rt.into())])
    }

    fn lock_for(&self, key_id: i64) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().unwrap().entry(key_id).or_default().clone()
    }

    /// The secret to send upstream for this key: the API key itself, or a valid OAuth access token.
    /// One refresh per key at a time; concurrent callers reuse the fresh token.
    pub async fn credential_for(&self, pool: &Arc<KeyPool>, key_id: i64, force: bool) -> Result<String, OAuthError> {
        let Some(k) = pool.key(key_id) else { return Err(OAuthError::new("key tidak ditemukan", FailKind::Server)) };
        if k.row.oauth_client_id.is_none() {
            return Ok(k.row.key);
        }
        let seen = k.row.oauth_access_token.clone();
        if !force && !seen.is_empty() && k.row.oauth_expires_at - EARLY_REFRESH_MS > now_ms() {
            return Ok(seen);
        }
        let lock = self.lock_for(key_id);
        let _g = lock.lock().await;
        // someone else may have refreshed while we waited
        if let Some(k2) = pool.key(key_id) {
            let fresh = k2.row.oauth_expires_at - EARLY_REFRESH_MS > now_ms() && !k2.row.oauth_access_token.is_empty();
            if fresh && (!force || k2.row.oauth_access_token != seen) {
                return Ok(k2.row.oauth_access_token);
            }
        }
        self.refresh_key(pool, key_id).await
    }

    /// Mint a fresh access token for an OAuth key and persist it (DB + in-memory state).
    pub async fn refresh_key(&self, pool: &Arc<KeyPool>, key_id: i64) -> Result<String, OAuthError> {
        let k = pool.key(key_id).ok_or_else(|| OAuthError::new("key tidak ditemukan", FailKind::Server))?;
        let client = k
            .row
            .oauth_client_id
            .and_then(|id| self.get_client(id))
            .ok_or_else(|| OAuthError::new("OAuth client sudah dihapus", FailKind::Auth))?;
        let t = self.token_request(&client, Self::grant_for(&client, Some(&k.row.oauth_refresh_token))?).await?;
        let refresh = t.refresh_token.clone().unwrap_or(k.row.oauth_refresh_token.clone());
        let _ = self.db.with(|c| {
            c.execute(
                "UPDATE upstream_keys SET oauth_access_token = ?, oauth_expires_at = ?, oauth_refresh_token = ?,
                   oauth_subject = CASE WHEN ? != '' THEN ? ELSE oauth_subject END WHERE id = ?",
                params![t.access_token, t.expires_at, refresh, t.subject, t.subject, key_id],
            )
        });
        pool.set_oauth_tokens(key_id, &t.access_token, t.expires_at, &refresh, &t.subject);
        Ok(t.access_token)
    }

    /// Create an OAuth-backed upstream key in a pool from freshly obtained tokens.
    pub fn insert_key(&self, pool_id: i64, client: &ClientRow, tokens: &Tokens, refresh_token: Option<&str>, label: &str) -> i64 {
        let placeholder = format!("oauth:{}:{}", client.id, random_hex(9)); // keeps upstream_keys.key unique
        let label = [label, tokens.subject.as_str(), client.name.as_str()].into_iter().find(|s| !s.is_empty()).unwrap_or("");
        let label: String = label.chars().take(100).collect();
        let refresh = refresh_token.filter(|s| !s.is_empty()).map(str::to_string).or(tokens.refresh_token.clone()).unwrap_or_default();
        self.db
            .with(|c| {
                c.execute(
                    "INSERT INTO upstream_keys (key, label, pool_id, created_at, oauth_client_id, oauth_refresh_token, oauth_access_token, oauth_expires_at, oauth_subject)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![placeholder, label, pool_id, now_ms(), client.id, refresh, tokens.access_token, tokens.expires_at, tokens.subject],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap_or(0)
    }

    /// Connect without a browser: client_credentials, or a pasted refresh token.
    pub async fn connect_direct(&self, client: &ClientRow, refresh_token: Option<&str>) -> Result<Tokens, OAuthError> {
        self.token_request(client, Self::grant_for(client, refresh_token)?).await
    }

    pub fn start_authorization(&self, client: &ClientRow, pool_id: i64, redirect_uri: &str, label: &str) -> Result<String, OAuthError> {
        if client.auth_url.is_empty() {
            return Err(OAuthError::new("OAuth client ini tidak punya authorization URL", FailKind::Server));
        }
        let mut url = url::Url::parse(&client.auth_url).map_err(|e| OAuthError::new(e.to_string(), FailKind::Server))?;
        let state = random_b64u(24);
        let verifier = random_b64u(48);
        let challenge = B64U.encode(Sha256::digest(verifier.as_bytes()));
        {
            let mut p = self.pending.lock().unwrap();
            p.retain(|_, v| v.exp >= now_ms());
            p.insert(
                state.clone(),
                Pending { client_id: client.id, pool_id, verifier, redirect_uri: redirect_uri.into(), label: label.into(), exp: now_ms() + STATE_TTL_MS },
            );
        }
        let mut set: Vec<(String, String)> = vec![
            ("response_type".into(), "code".into()),
            ("client_id".into(), client.client_id.clone()),
            ("redirect_uri".into(), redirect_uri.into()),
            ("state".into(), state),
            ("code_challenge".into(), challenge),
            ("code_challenge_method".into(), "S256".into()),
        ];
        if !client.scopes.is_empty() {
            set.push(("scope".into(), client.scopes.clone()));
        }
        for (k, v) in url::form_urlencoded::parse(client.extra_params.as_bytes()) {
            set.push((k.into_owned(), v.into_owned()));
        }
        // URLSearchParams.set semantics: later values replace earlier ones with the same name
        let mut pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        for (k, v) in set {
            pairs.retain(|(pk, _)| *pk != k);
            pairs.push((k, v));
        }
        url.query_pairs_mut().clear().extend_pairs(pairs.iter());
        Ok(url.to_string())
    }

    /// Finish the browser flow: exchange the code and store the account as a key in the pool.
    pub async fn finish_authorization(&self, state: &str, code: &str) -> Result<(i64, i64, String), OAuthError> {
        let p = self.pending.lock().unwrap().remove(state); // single use
        let p = p
            .filter(|p| p.exp >= now_ms())
            .ok_or_else(|| OAuthError::new("state tidak dikenal atau sudah kedaluwarsa, ulangi dari dashboard", FailKind::Auth))?;
        let client = self.get_client(p.client_id).ok_or_else(|| OAuthError::new("OAuth client sudah dihapus", FailKind::Auth))?;
        let tokens = self
            .token_request(
                &client,
                vec![
                    ("grant_type".into(), "authorization_code".into()),
                    ("code".into(), code.into()),
                    ("redirect_uri".into(), p.redirect_uri.clone()),
                    ("code_verifier".into(), p.verifier.clone()),
                ],
            )
            .await?;
        if tokens.refresh_token.is_none() {
            return Err(OAuthError::new(
                "provider tidak memberi refresh token (Google: pastikan access_type=offline&prompt=consent)",
                FailKind::Server,
            ));
        }
        let id = self.insert_key(p.pool_id, &client, &tokens, None, &p.label);
        Ok((id, p.pool_id, tokens.subject))
    }
}
