// multipool — mock upstream (test/mock-upstream.js)
// Standalone node:http server mimicking OpenAI-compatible and native provider APIs for e2e tests.
// Behavior is selected by substring of the Bearer key, per SPEC.md section
// "Mock upstream". Node builtins only, ESM, no dependencies.

import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 3700);

// Global per-key hit counter for "flaky" keys (hits 1-2 -> 500, 3+ -> 200).
const flakyHits = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const last4 = (key) => key.slice(-4);

function usageForKey(key) {
  const usage = { prompt_tokens: 100, completion_tokens: 20 };
  if (key.includes('warm')) {
    usage.prompt_tokens_details = { cached_tokens: 80 };
  }
  return usage;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

// Optional path prefix simulates a second provider: /b/v1/... → provider "b".
const MODELS = { root: ['glm-5.3', 'glm-5.3-air'], b: ['llama-4', 'qwen-3'] };
// headers echoed back so tests can check per-provider extra headers
const MODELS_DELAY_MS = Number(process.env.MOCK_MODELS_DELAY_MS || 0);
const ECHO_HEADERS = ['x-org-id', 'x-title', 'http-referer', 'api-version', 'x-tenant'];
const pickHeaders = (req) => Object.fromEntries(ECHO_HEADERS.filter((h) => req.headers[h] != null).map((h) => [h, req.headers[h]]));
let lastModelsHeaders = {};

async function handleChat(req, res, raw, provider = 'root') {
  const text = raw.toString('utf8').trim();
  if (!text) {
    return sendJson(res, 400, { error: { message: 'empty body' } });
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return sendJson(res, 400, { error: { message: 'invalid JSON body' } });
  }

  const auth = req.headers.authorization || '';
  const key = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : auth.trim();

  // Error behaviors by key substring (take precedence over success paths).
  if (key.includes('ratelimit')) {
    return sendJson(res, 429, { error: { message: 'rate limited' } }, { 'Retry-After': '1' });
  }
  if (key.includes('unauth')) {
    return sendJson(res, 401, { error: { message: 'invalid api key' } });
  }
  if (key.includes('flaky')) {
    const n = (flakyHits.get(key) || 0) + 1;
    flakyHits.set(key, n);
    if (n <= 2) {
      return sendJson(res, 500, { error: { message: `flaky failure #${n}` } });
    }
  }
  if (key.includes('hang')) return new Promise(() => {}); // never answers (tests fast failover)
  if (key.includes('slow')) {
    await sleep(1200);
  }

  const usage = usageForKey(key);
  const content = `halo dari ${last4(key)}`;

  if (body.stream === true) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    // >= 2 delta chunks, then a usage chunk (OpenAI shape), then [DONE].
    for (const piece of ['halo ', 'dari ', last4(key)]) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      await sleep(15);
    }
    res.write(`data: ${JSON.stringify({ usage })}\n\n`);
    await sleep(15);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  return sendJson(res, 200, {
    id: 'chatcmpl-mock',
    model: body.model ?? null, // echo so tests can check "slug/model" stripping
    prompt_cache_key: body.prompt_cache_key ?? null,
    headers_seen: pickHeaders(req),
    provider,
    choices: [{ message: { role: 'assistant', content } }],
    usage,
  });
}


// ---------------------------------------------------------------------------
// Native (non-OpenAI) providers, strict enough to catch translation bugs.
//   /anth/v1/...     Anthropic Messages API   (x-api-key + anthropic-version)
//   /gem/v1beta/...  Gemini generateContent   (x-goog-api-key)
//   /ctx/v1/...      generic REST search API  (?api_key=)
// Every response echoes what the mock understood so tests can assert on it.
// ---------------------------------------------------------------------------

const sse = (res) => res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
const anthErr = (res, status, message, type = 'invalid_request_error') =>
  sendJson(res, status, { type: 'error', error: { type, message } });

function lastText(blocks) {
  if (typeof blocks === 'string') return blocks;
  return (blocks || []).map((b) => b.text ?? (b.type === 'tool_result' ? `[tool_result ${b.tool_use_id}: ${b.content}]` : `[${b.type}]`)).join('');
}

async function handleAnthropic(req, res, pathname, raw) {
  const key = String(req.headers['x-api-key'] || '');
  if (!key) return anthErr(res, 401, 'missing x-api-key', 'authentication_error');
  if (req.headers.authorization) return anthErr(res, 400, 'unexpected Authorization header');
  if (!req.headers['anthropic-version']) return anthErr(res, 400, 'anthropic-version header is required');
  if (key.includes('unauth')) return anthErr(res, 401, 'invalid x-api-key', 'authentication_error');
  if (key.includes('ratelimit')) return sendJson(res, 429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { 'Retry-After': '1' });
  if (key.includes('overload')) return anthErr(res, 529, 'Overloaded', 'overloaded_error');

  if (req.method === 'GET' && pathname === '/v1/models') {
    return sendJson(res, 200, { data: [{ id: 'claude-uji-1', type: 'model' }, { id: 'claude-uji-2', type: 'model' }], has_more: false });
  }
  if (req.method !== 'POST' || pathname !== '/v1/messages') return anthErr(res, 404, `no route ${pathname}`, 'not_found_error');

  let b;
  try { b = JSON.parse(raw.toString('utf8')); } catch { return anthErr(res, 400, 'invalid JSON'); }
  if (typeof b.model !== 'string' || !b.model) return anthErr(res, 400, 'model: required');
  if (b.model === 'claude-bad') return anthErr(res, 400, 'model: claude-bad does not exist');
  if (typeof b.max_tokens !== 'number') return anthErr(res, 400, 'max_tokens: required');
  if (!Array.isArray(b.messages) || !b.messages.length) return anthErr(res, 400, 'messages: required');
  if ('messages' in b && b.messages.some((m) => !['user', 'assistant'].includes(m.role))) return anthErr(res, 400, 'messages: roles must be user/assistant');
  for (let i = 1; i < b.messages.length; i++) {
    if (b.messages[i].role === b.messages[i - 1].role) return anthErr(res, 400, 'messages: roles must alternate');
  }
  for (const m of b.messages) {
    for (const blk of Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]) {
      if (blk.type === 'text' && !blk.text) return anthErr(res, 400, 'text content blocks must be non-empty');
    }
  }
  for (const k of ['stream_options', 'n', 'max_completion_tokens', 'tool_choice_openai']) if (k in b) return anthErr(res, 400, `${k}: unexpected`);

  // prompt caching: Anthropic allows at most 4 cache_control breakpoints
  const marks = [];
  (b.tools || []).forEach((t, i) => t.cache_control && marks.push(`tool${i}`));
  const sysBlocks = Array.isArray(b.system) ? b.system : [];
  sysBlocks.forEach((x, i) => x.cache_control && marks.push(`sys${i}`));
  b.messages.forEach((m, i) => Array.isArray(m.content) && m.content.forEach((x) => x.cache_control && marks.push(`m${i}`)));
  if (marks.length > 4) return anthErr(res, 400, 'A maximum of 4 blocks with cache_control may be provided');
  const sysText = typeof b.system === 'string' ? b.system : sysBlocks.map((x) => x.text).join('');

  const last = b.messages[b.messages.length - 1];
  const hasToolResult = Array.isArray(last.content) && last.content.some((x) => x.type === 'tool_result');
  const wantsTool = Array.isArray(b.tools) && b.tools.length && /cuaca/.test(lastText(last.content)) && !hasToolResult;
  const usage = { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: key.includes('warm') ? 40 : 0 };
  if (key.includes('cw') && marks.length) usage.cache_creation_input_tokens = 30;
  const text = hasToolResult
    ? `hasil tool: ${lastText(last.content)}`
    : key.includes('cw') ? `cc=${marks.join(',')}`
    : `anthropic|${b.model}|sys=${sysText}|n=${b.messages.length}|max=${b.max_tokens}|stop=${(b.stop_sequences || []).join(',')}|last=${lastText(last.content)}`;
  const tool = wantsTool ? { type: 'tool_use', id: 'toolu_mock1', name: b.tools[0].name, input: { kota: 'Jakarta' } } : null;

  if (!b.stream) {
    return sendJson(res, 200, {
      id: 'msg_mock', type: 'message', role: 'assistant', model: b.model,
      content: tool ? [{ type: 'text', text: 'cek dulu' }, tool] : [{ type: 'text', text }],
      stop_reason: tool ? 'tool_use' : 'end_turn', usage,
    });
  }
  sse(res);
  const ev = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  ev('message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model: b.model, content: [], usage: { ...usage, output_tokens: 1 } } });
  ev('ping', {});
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  for (const piece of (tool ? ['cek dulu'] : [text.slice(0, 10), text.slice(10)])) {
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } });
    await sleep(5);
  }
  ev('content_block_stop', { index: 0 });
  if (tool) {
    ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } });
    for (const piece of ['{"kota":', '"Jakarta"}']) ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: piece } });
    ev('content_block_stop', { index: 1 });
  }
  ev('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 10 } });
  ev('message_stop', {});
  res.end();
}

const gemErr = (res, status, message, st = 'INVALID_ARGUMENT') => sendJson(res, status, { error: { code: status, message, status: st } });

async function handleGemini(req, res, pathname, raw, search) {
  const key = String(req.headers['x-goog-api-key'] || '');
  if (!key) return gemErr(res, 403, 'missing key', 'PERMISSION_DENIED');
  if (req.headers.authorization) return gemErr(res, 400, 'unexpected Authorization header');
  if (key.includes('unauth')) return gemErr(res, 400, 'API key not valid. Please pass a valid API key.');
  if (key.includes('ratelimit')) return gemErr(res, 429, 'quota', 'RESOURCE_EXHAUSTED');

  if (req.method === 'GET' && pathname === '/v1beta/models') {
    return sendJson(res, 200, { models: [{ name: 'models/gemini-uji-flash' }, { name: 'models/gemini-uji-pro' }] });
  }
  const m = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(pathname);
  if (req.method !== 'POST' || !m) return gemErr(res, 404, `no route ${pathname}`, 'NOT_FOUND');
  const model = decodeURIComponent(m[1]);
  const stream = m[2] === 'streamGenerateContent';
  if (stream && search.get('alt') !== 'sse') return gemErr(res, 400, 'alt=sse required for this mock');

  let b;
  try { b = JSON.parse(raw.toString('utf8')); } catch { return gemErr(res, 400, 'invalid JSON'); }
  if ('model' in b || 'messages' in b) return gemErr(res, 400, 'unknown field model/messages');
  if (!Array.isArray(b.contents) || !b.contents.length) return gemErr(res, 400, 'contents: required');
  for (let i = 0; i < b.contents.length; i++) {
    const c = b.contents[i];
    if (!['user', 'model'].includes(c.role)) return gemErr(res, 400, `contents[${i}].role invalid: ${c.role}`);
    if (i && c.role === b.contents[i - 1].role) return gemErr(res, 400, 'contents: roles must alternate');
    if (!Array.isArray(c.parts) || !c.parts.length) return gemErr(res, 400, 'parts: required');
    for (const p of c.parts) {
      if (p.functionResponse && !p.functionResponse.name) return gemErr(res, 400, 'functionResponse.name required');
      if ('type' in p) return gemErr(res, 400, 'part has unknown field type');
    }
  }
  const decls = b.tools?.[0]?.functionDeclarations || [];
  if (decls.some((d) => JSON.stringify(d.parameters || {}).includes('additionalProperties'))) return gemErr(res, 400, 'additionalProperties not supported');

  const last = b.contents[b.contents.length - 1];
  const fr = last.parts.find((p) => p.functionResponse);
  const lastTxt = last.parts.map((p) => p.text ?? '').join('');
  const wantsTool = decls.length && /cuaca/.test(lastTxt) && !fr;
  const sys = b.systemInstruction?.parts?.map((p) => p.text).join('') ?? '';
  const gc = b.generationConfig || {};
  const text = fr
    ? `hasil tool: ${fr.functionResponse.name}=${JSON.stringify(fr.functionResponse.response)}`
    : `gemini|${model}|sys=${sys}|n=${b.contents.length}|max=${gc.maxOutputTokens ?? ''}|temp=${gc.temperature ?? ''}|last=${lastTxt}`;
  const usageMetadata = { promptTokenCount: 60, candidatesTokenCount: 12, totalTokenCount: 72, cachedContentTokenCount: key.includes('warm') ? 30 : 0 };
  const parts = wantsTool ? [{ functionCall: { name: decls[0].name, args: { kota: 'Jakarta' } } }] : [{ text }];

  if (!stream) {
    return sendJson(res, 200, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }], usageMetadata, modelVersion: model, responseId: 'gemresp1' });
  }
  sse(res);
  const chunk = (o) => res.write(`data: ${JSON.stringify(o)}\r\n\r\n`); // Gemini uses CRLF
  if (wantsTool) {
    chunk({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata, modelVersion: model });
  } else {
    chunk({ candidates: [{ content: { role: 'model', parts: [{ text: text.slice(0, 8) }] } }], usageMetadata: { promptTokenCount: 60 }, modelVersion: model });
    await sleep(5);
    chunk({ candidates: [{ content: { role: 'model', parts: [{ text: text.slice(8) }] }, finishReason: 'STOP' }], usageMetadata, modelVersion: model });
  }
  res.end();
}

function handleGeneric(req, res, pathname, search) {
  const key = search.get('api_key') || '';
  if (!key) return sendJson(res, 401, { error: 'missing api_key' });
  if (req.headers.authorization || req.headers['x-api-key']) return sendJson(res, 400, { error: 'unexpected auth header' });
  if (search.get('key')) return sendJson(res, 400, { error: 'gateway key leaked upstream' });
  if (key.includes('exhaust')) return sendJson(res, 402, { error: 'credits exhausted' });
  if (req.method === 'GET' && pathname === '/v1/search') {
    return sendJson(res, 200, { query: search.get('q'), results: [{ title: 'hasil 1' }], served_by: last4(key) });
  }
  return sendJson(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------------------
// Mock OAuth2 server + an upstream that only accepts its access tokens.
//   POST /oauth/token        client_credentials | refresh_token | authorization_code (PKCE S256)
//   GET  /oauth/authorize    "consents" instantly, 302 → redirect_uri?code&state
//   POST /oauth/revoke-all   invalidates every issued access token (forces 401 → refresh)
//   GET  /oauth/stats        counters for tests
//   /oa/v1/chat/completions, /oa/v1/models  require Authorization: Bearer <valid access token>
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';

const oauth = { tokens: new Map(), codes: new Map(), seq: 0, grants: { client_credentials: 0, refresh_token: 0, authorization_code: 0 } };
const CLIENT = { id: 'cid-mock', secret: 'csecret-mock' };
const issue = (sub) => {
  const t = `at-${++oauth.seq}-${sub}`;
  oauth.tokens.set(t, { sub, exp: Date.now() + 3600_000 });
  return t;
};
const fakeIdToken = (email) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

function handleOAuthToken(req, res, raw) {
  const f = new URLSearchParams(raw.toString('utf8'));
  if (f.get('client_id') !== CLIENT.id) return sendJson(res, 401, { error: 'invalid_client' });
  const grant = f.get('grant_type');
  if (grant === 'client_credentials') {
    if (f.get('client_secret') !== CLIENT.secret) return sendJson(res, 401, { error: 'invalid_client' });
    oauth.grants.client_credentials++;
    return sendJson(res, 200, { access_token: issue('app'), token_type: 'Bearer', expires_in: 3600 });
  }
  if (grant === 'refresh_token') {
    const rt = f.get('refresh_token') || '';
    if (!rt.startsWith('rt-') || rt.includes('revoked')) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
    oauth.grants.refresh_token++;
    return sendJson(res, 200, { access_token: issue(rt), token_type: 'Bearer', expires_in: 3600 });
  }
  if (grant === 'authorization_code') {
    const c = oauth.codes.get(f.get('code'));
    oauth.codes.delete(f.get('code'));
    if (!c) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'bad code' });
    const challenge = createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
    if (challenge !== c.challenge) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verifier mismatch' });
    if (f.get('redirect_uri') !== c.redirect) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    oauth.grants.authorization_code++;
    return sendJson(res, 200, { access_token: issue('user'), refresh_token: 'rt-from-code', expires_in: 3600, id_token: fakeIdToken('budi@example.com') });
  }
  return sendJson(res, 400, { error: 'unsupported_grant_type' });
}

function handleOAuthUpstream(req, res, pathname, raw) {
  const auth = String(req.headers.authorization || '');
  const t = oauth.tokens.get(auth.slice(7));
  if (!auth.startsWith('Bearer ') || !t || t.exp < Date.now()) return sendJson(res, 401, { error: { message: 'invalid or expired access token' } });
  if (req.method === 'GET' && pathname === '/v1/models') return sendJson(res, 200, { object: 'list', data: [{ id: 'vertex-uji' }] });
  if (req.method === 'POST' && pathname === '/v1/chat/completions') {
    const b = JSON.parse(raw.toString('utf8') || '{}');
    return sendJson(res, 200, { id: 'x', model: b.model, choices: [{ message: { role: 'assistant', content: `oauth ok (${t.sub})` } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
  }
  return sendJson(res, 404, { error: 'not found' });
}

const CONN_DELAY_MS = Number(process.env.MOCK_CONN_DELAY_MS || 0);
const seenSockets = new WeakSet();

const server = http.createServer(async (req, res) => {
  if (CONN_DELAY_MS && !seenSockets.has(req.socket)) {
    seenSockets.add(req.socket);
    await sleep(CONN_DELAY_MS);
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('error', () => {});
  req.on('end', async () => {
    const raw = Buffer.concat(chunks);
    try {
      let { pathname, searchParams } = new URL(req.url, `http://127.0.0.1:${PORT}`);
      if (pathname === '/oauth/token' && req.method === 'POST') return handleOAuthToken(req, res, raw);
      if (pathname === '/oauth/authorize') {
        const code = `code-${++oauth.seq}`;
        oauth.codes.set(code, { challenge: searchParams.get('code_challenge'), redirect: searchParams.get('redirect_uri') });
        const to = new URL(searchParams.get('redirect_uri'));
        to.searchParams.set('code', code);
        to.searchParams.set('state', searchParams.get('state'));
        res.writeHead(302, { Location: to.toString() });
        return res.end();
      }
      if (pathname === '/oauth/revoke-all') { oauth.tokens.clear(); return sendJson(res, 200, { ok: true }); }
      if (pathname === '/oauth/stats') return sendJson(res, 200, { grants: oauth.grants, live_tokens: oauth.tokens.size });
      if (pathname.startsWith('/oa/')) return handleOAuthUpstream(req, res, pathname.slice(3), raw);
      if (pathname.startsWith('/anth/')) return await handleAnthropic(req, res, pathname.slice(5), raw);
      if (pathname.startsWith('/gem/')) return await handleGemini(req, res, pathname.slice(4), raw, searchParams);
      if (pathname.startsWith('/ctx/')) return handleGeneric(req, res, pathname.slice(4), searchParams);
      let provider = 'root';
      if (pathname.startsWith('/b/')) {
        provider = 'b';
        pathname = pathname.slice(2);
      }
      if (pathname === '/mock/last-models-headers') return sendJson(res, 200, lastModelsHeaders);
      if (pathname === '/mock/connections') return sendJson(res, 200, { connections });
      if (req.method === 'GET' && pathname === '/v1/models') {
        lastModelsHeaders = pickHeaders(req);
        if (MODELS_DELAY_MS) await sleep(MODELS_DELAY_MS);
        return sendJson(res, 200, {
          object: 'list',
          data: MODELS[provider].map((id) => ({ id })),
        });
      }
      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        return await handleChat(req, res, raw, provider);
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      const detail = String((err && err.message) || err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'mock internal error', detail });
      } else {
        res.end();
      }
    }
  });
});

// MOCK_CONN_DELAY_MS simulates TCP+TLS setup cost: the first request on every *new*
// connection waits that long (reused keep-alive connections answer immediately)
let connections = 0;
server.on('connection', () => { connections++; });

server.listen(PORT, () => {
  console.log(`mock-upstream listening on ${PORT}`);
});
