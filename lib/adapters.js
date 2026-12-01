// Upstream API formats: auth, request/response translation, usage parsing.
//
//   openai    — OpenAI-compatible; everything passes through unchanged.
//   anthropic — Anthropic Messages API. OpenAI `POST /chat/completions` is
//               translated to `POST /messages` (and back, incl. SSE + tools);
//               any other path (e.g. native /messages) passes through.
//   gemini    — Google Gemini native API. OpenAI `/chat/completions` is
//               translated to `models/{m}:generateContent` / `:streamGenerateContent`.
//   generic   — any REST API (search, scrape, ...): pure passthrough with key
//               rotation + failover, no model routing.
import { Transform } from 'node:stream';
import { randomBytes } from 'node:crypto';

export const API_FORMATS = ['openai', 'anthropic', 'gemini', 'generic'];
export const AUTH_STYLES = ['bearer', 'header', 'query'];

/** Sensible auth defaults per format (used when a pool is created without explicit auth). */
export const FORMAT_AUTH_DEFAULTS = {
  openai: { auth_style: 'bearer', auth_name: '' },
  anthropic: { auth_style: 'header', auth_name: 'x-api-key' },
  gemini: { auth_style: 'header', auth_name: 'x-goog-api-key' },
  generic: { auth_style: 'bearer', auth_name: '' },
};

/** Upstream auth for one key: extra headers and/or query params. */
export function upstreamAuth(cfg, apiKey) {
  const style = cfg.auth_style === 'x-api-key' ? 'header' : cfg.auth_style; // legacy value
  const name = cfg.auth_style === 'x-api-key' ? 'x-api-key' : cfg.auth_name;
  if (style === 'header' && name) return { headers: { [name.toLowerCase()]: apiKey }, query: {} };
  if (style === 'query' && name) return { headers: {}, query: { [name]: apiKey } };
  return { headers: { authorization: `Bearer ${apiKey}` }, query: {} };
}

// ---- per-provider extra headers -------------------------------------------------
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
// hop-by-hop / framing headers the gateway controls itself
const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'keep-alive',
  'proxy-authorization', 'proxy-connection', 'content-type', 'accept-encoding', 'expect',
]);
export const MAX_EXTRA_HEADERS = 20;

/** Header name used for the upstream key of this pool (lowercase). */
export function authHeaderName(cfg) {
  if (cfg.auth_style === 'x-api-key') return 'x-api-key';
  if (cfg.auth_style === 'header' && cfg.auth_name) return cfg.auth_name.toLowerCase();
  if (cfg.auth_style === 'query') return null;
  return 'authorization';
}

/**
 * Accepts {Name: value} or "Name: value" lines → {headers} | {error}.
 * Names keep their spelling; values are trimmed and must be single-line.
 */
export function parseExtraHeaders(input, cfg) {
  let entries = [];
  if (input == null || input === '') entries = [];
  else if (typeof input === 'string') {
    for (const raw of input.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf(':');
      if (i <= 0) return { error: `header tidak valid: "${line.slice(0, 60)}" (format "Nama: nilai")` };
      entries.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    entries = Object.entries(input).map(([k, v]) => [String(k).trim(), v == null ? '' : String(v).trim()]);
  } else return { error: 'extra_headers harus objek {"Nama": "nilai"} atau teks "Nama: nilai" per baris' };

  if (entries.length > MAX_EXTRA_HEADERS) return { error: `maksimal ${MAX_EXTRA_HEADERS} header tambahan` };
  const auth = authHeaderName(cfg);
  const out = {};
  const seen = new Set();
  for (const [name, value] of entries) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME_RE.test(name)) return { error: `nama header tidak valid: "${name.slice(0, 64)}"` };
    if (RESERVED_HEADERS.has(lower)) return { error: `header "${name}" diatur gateway, tidak bisa diubah` };
    if (lower === auth) return { error: `header "${name}" dipakai untuk key upstream — atur lewat key, bukan header tambahan` };
    if (/[\r\n\0]/.test(value)) return { error: `nilai header "${name}" tidak boleh berisi baris baru` };
    if (value.length > 2000) return { error: `nilai header "${name}" terlalu panjang (maks 2000)` };
    if (seen.has(lower)) return { error: `header "${name}" ditulis lebih dari sekali` };
    seen.add(lower);
    out[name] = value;
  }
  return { headers: out };
}

/** Stored extra headers as lowercase {name: value} ready for fetch(). */
export function extraHeaders(cfg) {
  try {
    const o = JSON.parse(cfg.extra_headers || '{}');
    const out = {};
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) out[k.toLowerCase()] = String(v);
    return out;
  } catch {
    return {};
  }
}

/** Headers every request to this format needs (client may override). */
export function formatDefaultHeaders(cfg) {
  if (cfg.api_format === 'anthropic') return { 'anthropic-version': '2023-06-01' };
  return {};
}

export const usesModels = (cfg) => cfg.api_format !== 'generic';

/** Path (relative to base_url) that lists models, and how to read the answer. */
export function modelsRequest(cfg) {
  if (cfg.api_format === 'gemini') return '/models?pageSize=1000';
  if (cfg.api_format === 'anthropic') return '/models?limit=1000';
  return '/models';
}

export function parseModelList(json) {
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  return [...new Set(
    list
      .map((m) => (typeof m === 'string' ? m : m?.id || m?.name))
      .filter(Boolean)
      .map((id) => String(id).replace(/^models\//, '')),
  )];
}

// ---- usage ----------------------------------------------------------------------

/** Any provider's usage object → {input, output, cached, cacheWrite} (input includes cached + cache writes). */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  if (u.prompt_tokens != null || u.completion_tokens != null) { // OpenAI
    return { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cached: u.prompt_tokens_details?.cached_tokens || 0, cacheWrite: 0 };
  }
  if (u.input_tokens != null || u.output_tokens != null) { // Anthropic
    const cached = u.cache_read_input_tokens || 0;
    const cacheWrite = u.cache_creation_input_tokens || 0;
    return { input: (u.input_tokens || 0) + cached + cacheWrite, output: u.output_tokens || 0, cached, cacheWrite };
  }
  if (u.promptTokenCount != null || u.candidatesTokenCount != null) { // Gemini usageMetadata
    return { input: u.promptTokenCount || 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), cached: u.cachedContentTokenCount || 0, cacheWrite: 0 };
  }
  return null;
}

/** Usage from one parsed JSON payload (full response or one SSE event), any format. */
export function usageFromPayload(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return normalizeUsage(obj.usage) || normalizeUsage(obj.message?.usage) || normalizeUsage(obj.usageMetadata);
}

/** Merge partial usages (Anthropic streams split input/output across events). */
export function mergeUsage(a, b) {
  if (!a) return b;
  if (!b) return a;
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    cached: Math.max(a.cached, b.cached),
    cacheWrite: Math.max(a.cacheWrite || 0, b.cacheWrite || 0),
  };
}

const toOpenAiUsage = (u) => (u ? {
  prompt_tokens: u.input,
  completion_tokens: u.output,
  total_tokens: u.input + u.output,
  prompt_tokens_details: { cached_tokens: u.cached },
} : undefined);

// ---- failover hints ----------------------------------------------------------------

/** Some providers signal a bad key with a non-401 status (Gemini: 400 "API key not valid"). */
export function looksLikeAuthError(status, bodyText) {
  return status === 400 && /API key not valid|API_KEY_INVALID|invalid api key/i.test(bodyText || '');
}

// ---- request translation (OpenAI chat → native) ----------------------------------------

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return content == null ? '' : String(content);
};

const parseArgs = (s) => {
  if (s && typeof s === 'object') return s;
  try { return JSON.parse(s || '{}'); } catch { return { _raw: String(s) }; }
};

/** data: URL → {mime, data}; otherwise null. */
const dataUrl = (url) => {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url || ''));
  return m ? { mime: m[1], data: m[2] } : null;
};

const maxTokensOf = (b) => b.max_completion_tokens ?? b.max_tokens;
const stopsOf = (b) => (b.stop == null ? undefined : Array.isArray(b.stop) ? b.stop : [b.stop]);

function anthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return textOf(content);
  return content.map((p) => {
    if (p?.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const d = dataUrl(url);
      return d
        ? { type: 'image', source: { type: 'base64', media_type: d.mime, data: d.data } }
        : { type: 'image', source: { type: 'url', url } };
    }
    return { type: 'text', text: p?.text ?? '' };
  });
}

/** Push a message, merging consecutive same-role turns (Anthropic & Gemini require alternation). */
function pushMerged(list, role, blocks, key) {
  const last = list[list.length - 1];
  if (last && last.role === role) {
    last[key] = [...asBlocks(last[key]), ...asBlocks(blocks)];
  } else {
    list.push({ role, [key]: blocks });
  }
}
const asBlocks = (c) => (Array.isArray(c) ? c : [{ type: 'text', text: String(c ?? '') }]);

/**
 * Anthropic only caches up to explicit `cache_control` breakpoints, so an OpenAI-shaped
 * request would never hit the cache. Place up to 4 breakpoints on the stable prefix:
 * tools, system, the latest turn (writes the conversation so far) and the previous
 * user turn (reads what the last request wrote).
 */
function addAnthropicCacheBreakpoints(out) {
  const mark = (block) => {
    if (block && typeof block === 'object' && !block.cache_control) block.cache_control = { type: 'ephemeral' };
  };
  if (out.tools?.length) mark(out.tools[out.tools.length - 1]);
  if (typeof out.system === 'string' && out.system) out.system = [{ type: 'text', text: out.system }];
  if (Array.isArray(out.system) && out.system.length) mark(out.system[out.system.length - 1]);
  const lastBlock = (m) => (Array.isArray(m?.content) && m.content.length ? m.content[m.content.length - 1] : null);
  const msgs = out.messages;
  if (msgs.length) mark(lastBlock(msgs[msgs.length - 1]));
  for (let i = msgs.length - 3; i >= 0; i--) {
    if (msgs[i].role === 'user') {
      mark(lastBlock(msgs[i]));
      break;
    }
  }
  return out;
}

export function toAnthropicRequest(b, { autoCache = true } = {}) {
  const system = [];
  const messages = [];
  for (const m of b.messages || []) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') {
      system.push(textOf(m.content));
    } else if (m.role === 'tool') {
      pushMerged(messages, 'user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: textOf(m.content) }], 'content');
    } else if (m.role === 'assistant') {
      const blocks = [];
      const t = textOf(m.content);
      if (t) blocks.push({ type: 'text', text: t });
      for (const tc of m.tool_calls || []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input: parseArgs(tc.function?.arguments) });
      }
      if (blocks.length) pushMerged(messages, 'assistant', blocks, 'content'); // Anthropic rejects empty text blocks
    } else {
      const c = anthropicContent(m.content);
      const blocks = (typeof c === 'string' ? [{ type: 'text', text: c }] : c).filter((x) => x.type !== 'text' || x.text);
      if (blocks.length) pushMerged(messages, 'user', blocks, 'content');
    }
  }
  const out = {
    model: b.model,
    messages,
    max_tokens: maxTokensOf(b) ?? 4096,
  };
  if (system.length) out.system = system.join('\n\n');
  for (const k of ['temperature', 'top_p', 'top_k']) if (b[k] != null) out[k] = b[k];
  const stops = stopsOf(b);
  if (stops) out.stop_sequences = stops;
  if (b.stream) out.stream = true;
  if (b.user) out.metadata = { user_id: String(b.user) };
  if (Array.isArray(b.tools) && b.tools.length) {
    out.tools = b.tools.filter((t) => t?.type === 'function' || t?.function).map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
    const tc = b.tool_choice;
    if (tc === 'required') out.tool_choice = { type: 'any' };
    else if (tc === 'none') out.tool_choice = { type: 'none' };
    else if (tc && typeof tc === 'object' && tc.function?.name) out.tool_choice = { type: 'tool', name: tc.function.name };
    else if (tc === 'auto') out.tool_choice = { type: 'auto' };
    if (b.parallel_tool_calls === false && out.tool_choice) out.tool_choice.disable_parallel_tool_use = true;
  }
  return autoCache ? addAnthropicCacheBreakpoints(out) : out;
}

function geminiParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: textOf(content) }];
  return content.map((p) => {
    if (p?.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const d = dataUrl(url);
      return d ? { inlineData: { mimeType: d.mime, data: d.data } } : { fileData: { fileUri: url } };
    }
    return { text: p?.text ?? '' };
  });
}

/** Gemini rejects some JSON-schema keys OpenAI tools commonly carry. */
function cleanSchema(s) {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === '$schema' || k === 'additionalProperties' || k === 'strict') continue;
    out[k] = cleanSchema(v);
  }
  return out;
}

export function toGeminiRequest(b) {
  const system = [];
  const contents = [];
  const toolNames = new Map(); // tool_call_id -> function name (functionResponse needs the name)
  for (const m of b.messages || []) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') {
      system.push(textOf(m.content));
    } else if (m.role === 'tool') {
      let response = parseArgs(textOf(m.content));
      if (typeof response !== 'object' || Array.isArray(response) || response === null) response = { result: response };
      if ('_raw' in response) response = { result: response._raw };
      pushMerged(contents, 'user', [{ functionResponse: { name: toolNames.get(m.tool_call_id) || m.name || 'tool', response } }], 'parts');
    } else if (m.role === 'assistant') {
      const parts = [];
      const t = textOf(m.content);
      if (t) parts.push({ text: t });
      for (const tc of m.tool_calls || []) {
        toolNames.set(tc.id, tc.function?.name);
        parts.push({ functionCall: { name: tc.function?.name, args: parseArgs(tc.function?.arguments) } });
      }
      pushMerged(contents, 'model', parts.length ? parts : [{ text: '' }], 'parts');
    } else {
      pushMerged(contents, 'user', geminiParts(m.content), 'parts');
    }
  }
  // pushMerged builds {type:'text'} placeholders for string content — convert to Gemini parts
  for (const c of contents) c.parts = c.parts.map((p) => (p && p.type === 'text' ? { text: p.text } : p));

  const out = { contents };
  if (system.length) out.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
  const gc = {};
  if (b.temperature != null) gc.temperature = b.temperature;
  if (b.top_p != null) gc.topP = b.top_p;
  if (b.top_k != null) gc.topK = b.top_k;
  if (maxTokensOf(b) != null) gc.maxOutputTokens = maxTokensOf(b);
  const stops = stopsOf(b);
  if (stops) gc.stopSequences = stops;
  if (b.n != null) gc.candidateCount = b.n;
  if (b.response_format?.type === 'json_object' || b.response_format?.type === 'json_schema') {
    gc.responseMimeType = 'application/json';
    if (b.response_format.json_schema?.schema) gc.responseSchema = cleanSchema(b.response_format.json_schema.schema);
  }
  if (Object.keys(gc).length) out.generationConfig = gc;
  if (Array.isArray(b.tools) && b.tools.length) {
    out.tools = [{
      functionDeclarations: b.tools.filter((t) => t?.function).map((t) => ({
        name: t.function.name,
        description: t.function.description,
        ...(t.function.parameters ? { parameters: cleanSchema(t.function.parameters) } : {}),
      })),
    }];
    const tc = b.tool_choice;
    if (tc === 'required') out.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    else if (tc === 'none') out.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    else if (tc && typeof tc === 'object' && tc.function?.name) {
      out.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.function.name] } };
    }
  }
  return out;
}

/**
 * Decide whether a request must be translated for this pool.
 * `path` is relative to the pool base (no query). Returns null for passthrough, else
 * {path, query, body: Buffer, stream, includeUsage}.
 */
export function translateRequest(cfg, path, parsed) {
  if (path !== '/chat/completions' || !parsed || typeof parsed !== 'object') return null;
  const stream = parsed.stream === true;
  const includeUsage = !!parsed.stream_options?.include_usage;
  if (cfg.api_format === 'anthropic') {
    const body = toAnthropicRequest(parsed, { autoCache: cfg.auto_cache !== 0 && cfg.auto_cache !== false });
    return { path: '/messages', query: {}, body: Buffer.from(JSON.stringify(body)), stream, includeUsage };
  }
  if (cfg.api_format === 'gemini') {
    const model = String(parsed.model || '').replace(/^models\//, '');
    return {
      path: `/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent' : 'generateContent'}`,
      query: stream ? { alt: 'sse' } : {},
      body: Buffer.from(JSON.stringify(toGeminiRequest(parsed))),
      stream,
      includeUsage,
    };
  }
  return null;
}

// ---- response translation (native → OpenAI chat) ---------------------------------------

const chatId = () => `chatcmpl-${randomBytes(12).toString('hex')}`;
const now = () => Math.floor(Date.now() / 1000);

const ANTHROPIC_FINISH = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', tool_use: 'tool_calls', pause_turn: 'stop', refusal: 'content_filter' };
const GEMINI_FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter', PROHIBITED_CONTENT: 'content_filter', BLOCKLIST: 'content_filter', SPII: 'content_filter' };

export function fromAnthropicResponse(r, model) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const b of r.content || []) {
    if (b.type === 'text') text += b.text;
    else if (b.type === 'thinking') reasoning += b.thinking || '';
    else if (b.type === 'tool_use') toolCalls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
  }
  const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: r.id ? `chatcmpl-${r.id}` : chatId(),
    object: 'chat.completion',
    created: now(),
    model: r.model || model,
    choices: [{ index: 0, message, finish_reason: ANTHROPIC_FINISH[r.stop_reason] || 'stop' }],
    usage: toOpenAiUsage(normalizeUsage(r.usage)),
  };
}

function geminiCandidateToChoice(c, index) {
  let text = '';
  let reasoning = '';
  const toolCalls = [];
  for (const p of c?.content?.parts || []) {
    if (p.functionCall) {
      toolCalls.push({ id: `call_${randomBytes(8).toString('hex')}`, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) } });
    } else if (p.thought && p.text) reasoning += p.text;
    else if (p.text) text += p.text;
  }
  const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  const finish = toolCalls.length ? 'tool_calls' : GEMINI_FINISH[c?.finishReason] || 'stop';
  return { index, message, finish_reason: finish };
}

export function fromGeminiResponse(r, model) {
  const cands = r.candidates?.length ? r.candidates : [{ content: { parts: [] }, finishReason: r.promptFeedback?.blockReason ? 'SAFETY' : 'STOP' }];
  return {
    id: r.responseId ? `chatcmpl-${r.responseId}` : chatId(),
    object: 'chat.completion',
    created: now(),
    model: r.modelVersion || model,
    choices: cands.map(geminiCandidateToChoice),
    usage: toOpenAiUsage(normalizeUsage(r.usageMetadata)),
  };
}

export function translateResponse(cfg, json, model) {
  if (cfg.api_format === 'anthropic') return fromAnthropicResponse(json, model);
  if (cfg.api_format === 'gemini') return fromGeminiResponse(json, model);
  return json;
}

/** Provider error body → OpenAI-shaped error object. */
export function translateError(text, status) {
  let message = String(text || '').slice(0, 2000) || `upstream ${status}`;
  let type = 'upstream_error';
  try {
    const j = JSON.parse(text);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    if (e) {
      message = e.message || message;
      type = e.type || e.status || type;
    }
  } catch { /* not JSON */ }
  return { error: { message, type, code: status } };
}

// ---- streaming translation (native SSE → OpenAI SSE) -------------------------------------

/** Line-buffered SSE parser base: subclasses implement onEvent(eventName, dataObj). */
class SseTranslator extends Transform {
  constructor(model, includeUsage) {
    super();
    this.model = model;
    this.includeUsage = includeUsage;
    this.id = chatId();
    this.created = now();
    this.usage = null;
    this.buf = '';
    this.event = '';
    this.sentRole = false;
    this.finished = false;
  }

  _transform(chunk, _enc, cb) {
    this.buf += chunk.toString('utf8');
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      this._line(line);
    }
    if (this.buf.length > 4 * 1024 * 1024) this.buf = ''; // runaway guard
    cb();
  }

  _flush(cb) {
    if (this.buf) this._line(this.buf);
    this._finish();
    cb();
  }

  _line(line) {
    if (line.startsWith('event:')) {
      this.event = line.slice(6).trim();
      return;
    }
    if (!line.startsWith('data:')) {
      if (!line) this.event = '';
      return;
    }
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    this.onEvent(this.event || obj.type || '', obj);
  }

  emitDelta(delta, finishReason = null) {
    if (!this.sentRole) {
      this.sentRole = true;
      delta = { role: 'assistant', ...delta };
    }
    this.push(`data: ${JSON.stringify({
      id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
  }

  emitError(message, type = 'upstream_error') {
    this.push(`data: ${JSON.stringify({ error: { message, type } })}\n\n`);
  }

  _finish() {
    if (this.finished) return;
    this.finished = true;
    if (!this.sentRole) this.emitDelta({ content: '' }, 'stop');
    if (this.includeUsage && this.usage) {
      this.push(`data: ${JSON.stringify({
        id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model,
        choices: [], usage: toOpenAiUsage(this.usage),
      })}\n\n`);
    }
    this.push('data: [DONE]\n\n');
  }
}

class AnthropicToOpenAiStream extends SseTranslator {
  constructor(model, includeUsage) {
    super(model, includeUsage);
    this.toolIndex = new Map(); // content block index -> tool_calls index
    this.finishReason = null;
  }

  onEvent(type, d) {
    switch (type) {
      case 'message_start':
        if (d.message?.model) this.model = d.message.model;
        this.usage = mergeUsage(this.usage, normalizeUsage(d.message?.usage));
        this.emitDelta({ content: '' });
        break;
      case 'content_block_start':
        if (d.content_block?.type === 'tool_use') {
          const idx = this.toolIndex.size;
          this.toolIndex.set(d.index, idx);
          this.emitDelta({ tool_calls: [{ index: idx, id: d.content_block.id, type: 'function', function: { name: d.content_block.name, arguments: '' } }] });
        }
        break;
      case 'content_block_delta': {
        const delta = d.delta || {};
        if (delta.type === 'text_delta') this.emitDelta({ content: delta.text });
        else if (delta.type === 'thinking_delta') this.emitDelta({ reasoning_content: delta.thinking });
        else if (delta.type === 'input_json_delta' && this.toolIndex.has(d.index)) {
          this.emitDelta({ tool_calls: [{ index: this.toolIndex.get(d.index), function: { arguments: delta.partial_json } }] });
        }
        break;
      }
      case 'message_delta':
        this.usage = mergeUsage(this.usage, normalizeUsage(d.usage));
        if (d.delta?.stop_reason) this.finishReason = ANTHROPIC_FINISH[d.delta.stop_reason] || 'stop';
        break;
      case 'message_stop':
        this.emitDelta({}, this.finishReason || 'stop');
        this._finish();
        break;
      case 'error':
        this.emitError(d.error?.message || 'upstream stream error', d.error?.type);
        this._finish();
        break;
      default:
    }
  }
}

class GeminiToOpenAiStream extends SseTranslator {
  constructor(model, includeUsage) {
    super(model, includeUsage);
    this.toolCount = 0;
    this.lastFinish = null;
  }

  onEvent(_type, d) {
    if (d.error) {
      this.emitError(d.error.message || 'upstream stream error', d.error.status);
      return;
    }
    if (d.modelVersion) this.model = d.modelVersion;
    const u = normalizeUsage(d.usageMetadata);
    if (u) this.usage = u; // Gemini sends cumulative usage
    const c = d.candidates?.[0];
    if (!c) return;
    for (const p of c.content?.parts || []) {
      if (p.functionCall) {
        this.emitDelta({ tool_calls: [{
          index: this.toolCount++, id: `call_${randomBytes(8).toString('hex')}`, type: 'function',
          function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
        }] });
      } else if (p.thought && p.text) this.emitDelta({ reasoning_content: p.text });
      else if (p.text) this.emitDelta({ content: p.text });
    }
    if (c.finishReason) this.lastFinish = c.finishReason;
  }

  _finish() {
    if (this.finished) return;
    if (this.sentRole) this.emitDelta({}, this.toolCount ? 'tool_calls' : GEMINI_FINISH[this.lastFinish] || 'stop');
    super._finish();
  }
}

export function createStreamTranslator(cfg, model, includeUsage) {
  if (cfg.api_format === 'anthropic') return new AnthropicToOpenAiStream(model, includeUsage);
  if (cfg.api_format === 'gemini') return new GeminiToOpenAiStream(model, includeUsage);
  return null;
}

/** Passthrough usage sniffer for any SSE format (OpenAI / Anthropic native / Gemini native). */
export class SseUsageScanner extends Transform {
  constructor() {
    super();
    this.usage = null;
    this.buf = '';
  }
  _transform(chunk, _enc, cb) {
    this.buf += chunk.toString('utf8');
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    if (this.buf.length > 64 * 1024) this.buf = this.buf.slice(-1024);
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]' || !/"usage/.test(payload)) continue;
      try {
        const obj = JSON.parse(payload);
        const u = usageFromPayload(obj);
        if (u) this.usage = obj.usageMetadata ? u : mergeUsage(this.usage, u);
      } catch { /* partial/non-JSON */ }
    }
    cb(null, chunk);
  }
}
