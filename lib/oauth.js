// OAuth2 credentials for upstream pools.
//
// An upstream "key" may be an OAuth account instead of a static API key: it stores a
// refresh token (or relies on client_credentials) and the gateway mints short-lived
// access tokens on demand, refreshing them before they expire and once more when the
// upstream answers 401. Works with any API that officially accepts OAuth2 bearer
// tokens (e.g. Google Vertex AI / Gemini API, Azure OpenAI via Microsoft Entra ID).
import { createHash, randomBytes } from 'node:crypto';
import { db } from './db.js';

export const GRANT_TYPES = ['authorization_code', 'client_credentials', 'refresh_token'];

/** Starting points for the dashboard form — every field stays editable. */
export const OAUTH_PRESETS = {
  google: {
    name: 'Google (Vertex AI / Gemini API)',
    grant_type: 'authorization_code',
    auth_url: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_url: 'https://oauth2.googleapis.com/token',
    scopes: 'https://www.googleapis.com/auth/cloud-platform',
    extra_params: 'access_type=offline&prompt=consent',
    hint: 'Buat OAuth client (Web application) di Google Cloud Console → APIs & Services → Credentials, tambahkan redirect URI di bawah. Pool: base URL Vertex OpenAI-compatible, mis. https://us-central1-aiplatform.googleapis.com/v1/projects/PROJECT/locations/us-central1/endpoints/openapi',
  },
  microsoft: {
    name: 'Microsoft Entra ID (Azure OpenAI)',
    grant_type: 'client_credentials',
    auth_url: '',
    token_url: 'https://login.microsoftonline.com/TENANT_ID/oauth2/v2.0/token',
    scopes: 'https://cognitiveservices.azure.com/.default',
    extra_params: '',
    hint: 'Daftarkan app di Entra ID, buat client secret, beri role "Cognitive Services OpenAI User" di resource Azure OpenAI. Ganti TENANT_ID. Pool: https://RESOURCE.openai.azure.com/openai/v1',
  },
  custom: {
    name: 'Custom OAuth2',
    grant_type: 'authorization_code',
    auth_url: '',
    token_url: '',
    scopes: '',
    extra_params: '',
    hint: 'Isi endpoint OAuth2 dari provider yang resmi mendukung OAuth untuk API-nya.',
  },
};

export class OAuthError extends Error {
  constructor(message, kind = 'server') {
    super(message);
    this.name = 'OAuthError';
    this.kind = kind; // 'auth' → refresh token rejected (key is dead); 'server' → try later
  }
}

const q = {
  list: db.prepare('SELECT * FROM oauth_clients ORDER BY id'),
  get: db.prepare('SELECT * FROM oauth_clients WHERE id = ?'),
  insert: db.prepare(`INSERT INTO oauth_clients (name, preset, grant_type, auth_url, token_url, client_id, client_secret, scopes, extra_params, created_at)
    VALUES (@name, @preset, @grant_type, @auth_url, @token_url, @client_id, @client_secret, @scopes, @extra_params, @created_at)`),
  update: db.prepare(`UPDATE oauth_clients SET name=@name, preset=@preset, grant_type=@grant_type, auth_url=@auth_url, token_url=@token_url,
    client_id=@client_id, client_secret=@client_secret, scopes=@scopes, extra_params=@extra_params WHERE id=@id`),
  delete: db.prepare('DELETE FROM oauth_clients WHERE id = ?'),
  keysOf: db.prepare('SELECT COUNT(*) AS n FROM upstream_keys WHERE oauth_client_id = ?'),
  accounts: db.prepare(`SELECT k.*, p.slug AS pool_slug, p.name AS pool_name, c.name AS client_name
    FROM upstream_keys k LEFT JOIN pools p ON p.id = k.pool_id LEFT JOIN oauth_clients c ON c.id = k.oauth_client_id
    WHERE k.oauth_client_id IS NOT NULL ORDER BY k.id`),
  saveTokens: db.prepare(`UPDATE upstream_keys SET oauth_access_token = ?, oauth_expires_at = ?, oauth_refresh_token = ?,
    oauth_subject = CASE WHEN ? != '' THEN ? ELSE oauth_subject END WHERE id = ?`),
  insertKey: db.prepare(`INSERT INTO upstream_keys (key, label, pool_id, created_at, oauth_client_id, oauth_refresh_token, oauth_access_token, oauth_expires_at, oauth_subject)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
};

export const listClients = () => q.list.all();
export const getClient = (id) => q.get.get(Number(id)) || null;
export const clientKeyCount = (id) => q.keysOf.get(Number(id)).n;
export const listAccounts = () => q.accounts.all();
export const createClientRow = (row) => Number(q.insert.run({ ...row, created_at: Date.now() }).lastInsertRowid);
export const updateClientRow = (row) => q.update.run(row);
export const deleteClientRow = (id) => q.delete.run(Number(id));

/** Display info from an id_token (not verified — label only, never used for auth). */
function subjectFromIdToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return String(payload.email || payload.preferred_username || payload.upn || payload.sub || '').slice(0, 200);
  } catch {
    return '';
  }
}

async function tokenRequest(client, params) {
  const body = new URLSearchParams({ ...params, client_id: client.client_id });
  if (client.client_secret) body.set('client_secret', client.client_secret);
  let res;
  try {
    res = await fetch(client.token_url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new OAuthError(`token endpoint tidak bisa dihubungi: ${e.cause?.code || e.message}`);
  }
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* some servers answer form-encoded */ json = Object.fromEntries(new URLSearchParams(text)); }
  if (!res.ok || !json.access_token) {
    const reason = json.error_description || json.error || text.slice(0, 200) || `HTTP ${res.status}`;
    // invalid_grant / invalid_client = credentials are bad until a human fixes them
    const fatal = /invalid_grant|invalid_client|unauthorized_client/.test(String(json.error || '')) || res.status === 401;
    throw new OAuthError(`token ditolak: ${reason}`, fatal ? 'auth' : 'server');
  }
  return {
    access_token: String(json.access_token),
    refresh_token: json.refresh_token ? String(json.refresh_token) : null,
    expires_at: Date.now() + Math.max(30, Number(json.expires_in) || 3600) * 1000,
    subject: subjectFromIdToken(json.id_token),
  };
}

function grantFor(client, refreshToken) {
  if (client.grant_type === 'client_credentials' && !refreshToken) {
    const p = { grant_type: 'client_credentials' };
    if (client.scopes) p.scope = client.scopes;
    return p;
  }
  if (!refreshToken) throw new OAuthError('akun OAuth ini belum punya refresh token', 'auth');
  return { grant_type: 'refresh_token', refresh_token: refreshToken };
}

const EARLY_REFRESH_MS = 60_000; // refresh a minute before expiry
const inflight = new Map(); // key id -> refresh promise (one refresh per key at a time)

/** Mint a fresh access token for an OAuth key and persist it (also onto the in-memory KeyState). */
export function refreshKey(keyState) {
  if (inflight.has(keyState.id)) return inflight.get(keyState.id);
  const p = (async () => {
    const client = getClient(keyState.oauth_client_id);
    if (!client) throw new OAuthError('OAuth client sudah dihapus', 'auth');
    const t = await tokenRequest(client, grantFor(client, keyState.oauth_refresh_token));
    const refresh = t.refresh_token || keyState.oauth_refresh_token || '';
    q.saveTokens.run(t.access_token, t.expires_at, refresh, t.subject, t.subject, keyState.id);
    Object.assign(keyState, { oauth_access_token: t.access_token, oauth_expires_at: t.expires_at, oauth_refresh_token: refresh });
    if (t.subject) keyState.oauth_subject = t.subject;
    return t.access_token;
  })().finally(() => inflight.delete(keyState.id));
  inflight.set(keyState.id, p);
  return p;
}

/** The secret to send upstream for this key: the API key itself, or a valid OAuth access token. */
export async function credentialFor(keyState, { force = false } = {}) {
  if (keyState.oauth_client_id == null) return keyState.key;
  if (!force && keyState.oauth_access_token && keyState.oauth_expires_at - EARLY_REFRESH_MS > Date.now()) {
    return keyState.oauth_access_token;
  }
  return refreshKey(keyState);
}

/** Create an OAuth-backed upstream key in a pool from freshly obtained tokens. */
export function insertOAuthKey({ poolId, client, tokens, refreshToken, label }) {
  const placeholder = `oauth:${client.id}:${randomBytes(9).toString('hex')}`; // keeps upstream_keys.key unique
  const subject = tokens?.subject || '';
  const r = q.insertKey.run(
    placeholder, String(label || subject || client.name).slice(0, 100), poolId, Date.now(), client.id,
    refreshToken || tokens?.refresh_token || '', tokens?.access_token || '', tokens?.expires_at || 0, subject,
  );
  return Number(r.lastInsertRowid);
}

/** Connect without a browser: client_credentials, or a pasted refresh token. Validates by minting a token. */
export async function connectDirect(client, { refreshToken } = {}) {
  return tokenRequest(client, grantFor(client, refreshToken || null));
}

// ---- authorization code + PKCE ------------------------------------------------------
const pending = new Map(); // state -> {clientId, poolId, verifier, redirectUri, label, exp}
const STATE_TTL_MS = 10 * 60 * 1000;

export function startAuthorization(client, { poolId, redirectUri, label }) {
  if (!client.auth_url) throw new OAuthError('OAuth client ini tidak punya authorization URL');
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  pending.set(state, { clientId: client.id, poolId, verifier, redirectUri, label, exp: Date.now() + STATE_TTL_MS });
  const url = new URL(client.auth_url);
  const params = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
  if (client.scopes) params.scope = client.scopes;
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (const [k, v] of new URLSearchParams(client.extra_params || '')) url.searchParams.set(k, v);
  return { url: url.toString(), state };
}

/** Finish the browser flow: exchange the code and store the account as a key in the pool. */
export async function finishAuthorization(state, code) {
  const p = pending.get(state);
  pending.delete(state); // single use
  if (!p || p.exp < Date.now()) throw new OAuthError('state tidak dikenal atau sudah kedaluwarsa, ulangi dari dashboard', 'auth');
  const client = getClient(p.clientId);
  if (!client) throw new OAuthError('OAuth client sudah dihapus', 'auth');
  const tokens = await tokenRequest(client, {
    grant_type: 'authorization_code', code, redirect_uri: p.redirectUri, code_verifier: p.verifier,
  });
  if (!tokens.refresh_token) {
    throw new OAuthError('provider tidak memberi refresh token (Google: pastikan access_type=offline&prompt=consent)');
  }
  const id = insertOAuthKey({ poolId: p.poolId, client, tokens, label: p.label });
  return { keyId: id, poolId: p.poolId, subject: tokens.subject };
}

export const maskToken = (t) => (!t ? '' : t.length <= 12 ? '•••' : `${t.slice(0, 6)}…${t.slice(-4)}`);
