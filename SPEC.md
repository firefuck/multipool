# multipool — Specification (kontrak internal)

Gateway proxy multi-pool: banyak provider OpenAI-compatible (Zro, OpenRouter, Groq, ...), tiap pool punya key upstream sendiri. Satu service Node.js (ESM, tanpa build step).
Bahasa UI dashboard: **Indonesia**. Komentar kode: Inggris ringkas.

## Stack & runtime
- Node.js >= 20 (di mesin dev: v24). ESM (`"type":"module"`).
- Dependencies HANYA: `fastify`, `better-sqlite3`. Mock upstream & e2e test: **node builtins saja** (http, child_process, assert). Dashboard: **zero dependency** (vanilla HTML/CSS/JS, tanpa CDN).
- Storage: SQLite di `DB_PATH` (default `./data/multipool.db`).

## Environment variables
| Var | Default | Keterangan |
|---|---|---|
| PORT | 3600 | Port HTTP |
| ADMIN_USER | admin | Username dashboard |
| ADMIN_PASSWORD | admin | Password awal (di-seed kalau settings kosong) |
| ZRO_BASE_URL | (kosong) | Opsional: seed pool `zro` saat database kosong. Tanpa path versi → `/v1` ditambahkan |
| DB_PATH | ./data/multipool.db | Lokasi file SQLite |
| TRUST_PROXY | (kosong) | Set `1` kalau di belakang reverse proxy |
| LOG_LEVEL | info | Log level pino |
| LOG_RETENTION_DAYS | 30 | Retensi request_log (hari) |
| STREAM_FIRST_BYTE_TIMEOUT_MS | 30000 | Batas tunggu header respons upstream untuk request stream; lewat → `server` failure + failover (0 = mati) |
| UPSTREAM_CONNECT_TIMEOUT_MS | 5000 | Batas connect TCP/TLS ke upstream |
| WARMUP_INTERVAL_MS | 20000 | Interval warmup koneksi upstream (0 = mati) |
| PUBLIC_URL | (otomatis) | URL publik untuk redirect URI OAuth |

## Semantik inti
- **Pool** (tabel `pools`): `slug` (`^[a-z0-9][a-z0-9_-]{0,39}$`, bukan `v1/admin/api/healthz`), `name`, `base_url` (termasuk path versi, mis. `https://openrouter.ai/api/v1`; target = base_url + bagian path setelah `/v1`), `api_format` (`openai` | `anthropic` | `gemini` | `generic`), `auth_style` (`bearer` | `header` | `query`) + `auth_name` (nama header / query param; default per format: anthropic `header x-api-key`, gemini `header x-goog-api-key`, lainnya `bearer`), `enabled`, `routing_mode`, `queue_timeout_ms`, `failback`, `model_patterns` (glob `*`/`?`, per baris/koma, case-insensitive), cache daftar model. Semua setting routing di bawah berlaku **per pool**. Key upstream, sesi affinity (hash termasuk pool id), dan `request_log` terikat ke pool (`pool_id`).
- **Routing mode** (per pool `routing_mode`): `affinity` (default) | `no_rotate` | `round_robin`.
  - `affinity`: hash sesi (sha256 dari `model` + `messages[0]` (biasanya system) + isi pesan non-system pertama, max 2000 char) dipin ke satu key upstream; kalau key pin lagi cooldown/penuh → pilih key eligible lain & re-pin. Sesi idle > 24 jam di-prune.
  - `no_rotate`: pakai key dengan id terkecil yang eligible (primary). Failover ke berikutnya kalau error. Setting `failback` (default `true`): otomatis balik ke primary setelah cooldown habis; kalau `false`, tetap di key pengganti sampai key itu error.
  - `round_robin`: kursor berputar, pilih eligible berikutnya.
- **Eligible** = enabled && status != dead && now >= cooldown_until && inflight < concurrency_limit.
- **Failover triggers** dari upstream: HTTP 429 (cooldown = `Retry-After` detik atau 60s), 409 & 402 (cooldown 300s), 401/403 (status = dead, hanya bisa di-revive manual), 5xx/network error (cooldown 15s). Semua → langsung coba key berikutnya (maks percobaan = jumlah key aktif).
- **Concurrency per key**: `concurrency_limit` 1–100, default 5. Kalau SEMUA key penuh → request **antre FIFO maksimal `queue_timeout_ms`** (default 30000) → lewat itu ditolak 429 JSON.
- **Streaming**: SSE di-passthrough byte-per-byte; inflight dilepas & usage dicatat saat stream selesai (scan best-effort field `usage` di chunk SSE).
- Gateway key format: `mtp_` + 48 hex (key lama `mtp_` tetap diterima). Disimpan plaintext (perlu ditampilkan lagi di dashboard).
- Retensi `request_log`: `LOG_RETENTION_DAYS` hari, default 30 (prune tiap 10 menit).

## Endpoint client (OpenAI-compatible)
- `METHOD /v1/*` dan `METHOD /p/:slug/v1/*` → diteruskan ke `pool.base_url` + path setelah `/v1`, dengan auth upstream sesuai `auth_style`. Path yang keluar dari base path → 400.
- Pemilihan pool:
  1. `/p/:slug/v1` → pool itu (404 kalau tidak ada; 403 kalau gateway key khusus pool lain).
  2. `/v1` + gateway key ber-`pool_id` → pool milik key.
  3. `/v1` + master key (`pool_id` NULL): `GET /v1/models` → gabungan semua pool aktif `{id:"slug/model", owned_by:slug}`; selain itu dari `model` di body: prefix `slug/` → `model_patterns` (tepat 1 pool cocok; >1 = ambigu) → daftar model pool (semua daftar basi di-refresh dulu; tepat 1 pool = pakai, >1 = ambigu) → pool default (`settings.default_pool_id`) → 400. Ambigu → 400 `{error:{message, type:"invalid_request_error", code:"ambiguous_model", candidates:["slug/model", ...]}}`.
- Kalau `model` diawali `slug/` milik pool terpilih, prefix dibuang dan body di-serialize ulang; selain itu body diteruskan **byte-identik** (penting untuk prefix cache).
- Pool nonaktif → 503 `pool_disabled`; pool tanpa key aktif → 503 `no_upstream_key`.
- Header response `x-multipool: {slug}`.
- `GET /healthz` → `{ok:true, uptime}` (tanpa auth).
- Auth: `Authorization: Bearer mtp_...` (atau `x-api-key: mtp_...`), cek enabled.
- Error JSON client: 401 key invalid; 403 beda pool; 429 `{error:{message, type:"rate_limit_error"}}` (antrean timeout); 502 semua upstream gagal.

## Format API (lib/adapters.js)
- `openai`: passthrough.
- `anthropic`: `POST …/chat/completions` → `POST {base}/messages` + header `anthropic-version: 2023-06-01` (klien boleh override). system/developer → `system`; turn berurutan dengan role sama digabung; `tool` → `tool_result`; `assistant.tool_calls` → `tool_use`; `image_url` (data: atau URL) → `image`; `max_tokens`/`max_completion_tokens` (default 4096), `stop` → `stop_sequences`, `tools`/`tool_choice`. Response & SSE (`message_start`, `content_block_*`, `message_delta`, `message_stop`) → format OpenAI; `stop_reason` → `finish_reason`; usage: `prompt_tokens` = input + cache_read + cache_creation, `cached_tokens` = cache_read. Chunk usage dikirim kalau `stream_options.include_usage`.
- `gemini`: `POST …/chat/completions` → `{base}/models/{model}:generateContent` atau `:streamGenerateContent?alt=sse`. system → `systemInstruction`; `assistant` → role `model`; `tool` → `functionResponse` (nama dari tool_call sebelumnya); `generationConfig` dari temperature/top_p/top_k/max_tokens/stop/n/response_format; schema tool dibersihkan dari `additionalProperties`/`$schema`. 400 berisi "API key not valid" = key mati (failover).
- `generic`: passthrough, tidak ikut auto-routing by model/daftar model; hanya via `/p/{slug}`, prefix `slug/`, atau pool default.
- Error non-failover dari request yang diterjemahkan → `{error:{message, type, code}}` dengan status asli.
- Daftar model: openai `GET /models`, anthropic `GET /models?limit=1000`, gemini `GET /models?pageSize=1000` (prefix `models/` dibuang). Refresh mencoba sampai 3 key; key yang gagal karena auth/limit ditandai seperti request biasa.
- Gateway key diterima dari `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, atau query `key`/`api_key`; query gateway key dibuang sebelum ke upstream.

## Admin API (semua JSON)
Auth: cookie `mtp_admin` (dashboard) **atau** `Authorization: Bearer mtpa_...` (token admin). Kecuali `login`/`logout`, semua butuh salah satunya (401 kalau tidak). Gateway key `mtp_` tidak berlaku di sini.

- `POST /admin/api/login` `{user, password}` → 200 + Set-Cookie; salah → 401. Rate limit 5 gagal per IP → kunci 60s (429).
- `POST /admin/api/logout`, `GET /admin/api/session` → `{user}`, `POST /admin/api/password` `{old_password, new_password}` (min 4).
- Token admin: `GET /admin/api/tokens` → `{tokens:[{id, token_hint, name, last_used_at, created_at}]}` (token hanya disimpan sebagai sha256); `POST /admin/api/tokens` `{name}` → `{id, token}` (`mtpa_`+48hex, tampil sekali; token lama `mtpa_` tetap diterima); `DELETE /admin/api/tokens/:id`.
- Pool:
  - `GET /admin/api/pools` → `{pools:[{id, slug, name, base_url, api_format, auth_style, auth_name, supports_models, enabled, routing_mode, queue_timeout_ms, failback, model_patterns, models, models_cached_at, is_default, created_at, live, last24h, cache_hit_rate_24h}]}`
  - `POST /admin/api/pools` `{slug, base_url, name?, api_format?, auth_style?, auth_name?, routing_mode?, queue_timeout_ms?, failback?, model_patterns?, enabled?}` → `{id, slug}` (pool pertama otomatis jadi default; ganti `api_format` tanpa `auth_style` → auth default format itu)
  - `GET|PATCH|DELETE /admin/api/pools/:id` (DELETE ikut menghapus key upstream & gateway key khusus pool itu)
  - `POST /admin/api/pools/:id/models/refresh` → `{models}` (502 kalau upstream gagal)
  - `GET /admin/api/pools/:id/stats` (bentuk sama dengan `/stats`)
  - `GET /admin/api/pools/:id/keys` → `{keys}`; `POST /admin/api/pools/:id/keys` `{keys:"baris1\nbaris2"|[...], label}` → `{added, duplicates}` (key unik global)
- Key upstream: `GET /admin/api/keys[?pool_id=]` → `{keys:[{id, pool_id, label, key_masked, enabled, status, concurrency_limit, inflight, cooldown_remaining_ms, last_error, error_count, total_requests, total_input_tokens, total_output_tokens, total_cached_tokens, cache_hit_rate, last_used_at}]}`; `POST /admin/api/keys` `{keys, label, pool_id?}` (default pool kalau kosong); `PATCH /admin/api/keys/:id` `{concurrency_limit?, enabled?, label?}`; `DELETE /admin/api/keys/:id`; `POST /admin/api/keys/:id/reset`.
- Gateway key: `GET /admin/api/gateway-keys` → `{keys:[{id, key, name, enabled, pool_id, pool_slug, pool_name, scope:"all"|"pool", total_requests, created_at}]}`; `POST` `{name, pool_id: null|id}` → `{id, key, pool_id}`; `PATCH /:id` `{enabled?, name?, pool_id?}`; `DELETE /:id`.
- `GET /admin/api/settings` → `{default_pool_id, version}`; `PATCH` `{default_pool_id: id|null}`.
- `GET /admin/api/usage?range=today|24h|7d|30d&tz=<menit Date#getTimezoneOffset>` → `{range, since, until, bucket_ms, buckets:[ts], totals, providers:[{pool_id, slug, name, api_format, deleted, requests, errors, input_tokens, output_tokens, cached_tokens, total_tokens, cache_hit_rate, error_rate, avg_latency_ms, series:{requests:[], tokens:[]}}], models:[{pool_id, slug, model, ...angka sama}], gateway_keys:[{gw_key_id, name, scope:"all"|slug, ...angka, per_pool:[{pool_id, slug, requests, total_tokens}]}]}`. Bucket per jam (today/24h) atau per hari (7d/30d), sejajar zona waktu klien.
- `GET /admin/api/stats[?pool_id=]` →
```json
{
  "pool_id": null,
  "today":   {"requests":0,"input_tokens":0,"output_tokens":0,"cached_tokens":0,"errors":0},
  "last24h": {"requests":0,"input_tokens":0,"output_tokens":0,"cached_tokens":0,"errors":0},
  "totals":  {"requests":0,"input_tokens":0,"output_tokens":0,"cached_tokens":0,"errors":0},
  "cache_hit_rate_24h": 0.0,
  "hourly":  [{"hour":"2026-11-03T14:00:00.000Z","requests":0,"tokens":0}],
  "live":    {"inflight":0,"queued":0,"total_keys":0,"active_keys":0,"cooldown_keys":0,"dead_keys":0,"paused_keys":0},
  "top_models": [{"model":"glm-5.3","requests":0,"tokens":0}],
  "pools": ["... hanya tanpa pool_id: sama seperti GET /pools ..."]
}
```

## v2.3 — cache, log live, OAuth
- **Pool**: `auto_cache` (bool, default true; anthropic: sisipkan `cache_control: {type:"ephemeral"}` pada tool terakhir, blok system terakhir, blok terakhir turn terakhir, dan blok terakhir user turn sebelumnya — maks 4), `cache_key` (bool, default false; openai: set `prompt_cache_key = "mtp-" + 32 hex hash kepala percakapan` pada `/chat/completions` & `/responses` bila klien tidak mengirimnya), `sticky_wait_ms` (0–30000, default 2000; affinity: key yang dipin & sehat tapi penuh ditunggu sampai batas ini sebelum memilih key lain).
- Antrean: menunggu notifikasi atau timeout tanpa melempar error; batas akhir tetap `queue_timeout_ms`.
- `request_log.cache_write_tokens` (Anthropic `cache_creation_input_tokens`). Usage: `cache_write_tokens`, `uncached_input_tokens`, `series.input` & `series.cached` per bucket.
- **Log**: `GET /admin/api/logs?limit=1..500&pool_id=&errors=1&before=<id>` → `{logs:[{id, ts, pool_id, pool_slug, gw_key_id, gw_name, key_id, key, model, status, upstream_status, input_tokens, output_tokens, cached_tokens, cache_write_tokens, duration_ms, error}]}` (terbaru dulu). `GET /admin/api/logs/stream?pool_id=&errors=1` → SSE: `event: hello`, lalu `event: log` + `id:` + `data:` (bentuk sama + `method`, `path`, `stream`), komentar ping tiap 15 dtk.
- **OAuth**: tabel `oauth_clients {name, preset: google|microsoft|custom, grant_type: authorization_code|client_credentials|refresh_token, auth_url, token_url, client_id, client_secret, scopes, extra_params}`; kolom `upstream_keys.oauth_client_id, oauth_refresh_token, oauth_access_token, oauth_expires_at, oauth_subject` (key OAuth: `key` = placeholder unik `oauth:<client>:<hex>`).
  - Access token dibuat ulang bila tersisa < 60 dtk (satu refresh per key sekaligus). Upstream 401/403 pada key OAuth → paksa refresh sekali dalam request itu lalu ulang; refresh ditolak (`invalid_grant`/`invalid_client`/401) → key `dead`.
  - `GET /admin/api/oauth/presets` · `GET|POST /admin/api/oauth/clients` (secret tidak pernah dikembalikan; `client_secret_set`, `client_secret_hint`) · `PATCH|DELETE /admin/api/oauth/clients/:id` (DELETE ditolak 400 bila masih ada akun) · `POST /admin/api/oauth/clients/:id/connect {pool_id, label?, refresh_token?}` · `POST /admin/api/oauth/clients/:id/authorize {pool_id, label?}` → `{url, redirect_uri}` (PKCE S256, state acak sekali pakai, 10 menit) · `GET /admin/oauth/callback?code&state` (HTML, `postMessage({type:'mtp-oauth', ok})` ke opener) · `GET /admin/api/oauth/accounts` · `POST /admin/api/keys/:id/oauth/refresh`.
  - Redirect URI = `PUBLIC_URL` atau `{protocol}://{host}` request + `/admin/oauth/callback`.
- **TUI** `tools/tui.mjs` (node builtins saja): `MTP_URL`, `MTP_TOKEN` (mtpa_), `--pool`, `--errors`, `--history`, `--plain`.

## Performa & latensi
- Klien HTTP upstream: keep-alive (pool idle ≥ 60 dtk), TCP_NODELAY, `UPSTREAM_CONNECT_TIMEOUT_MS`. Warmup tiap `WARMUP_INTERVAL_MS` ke origin setiap pool aktif yang punya key usable.
- Request dengan `stream: true`: header respons upstream harus datang dalam `STREAM_FIRST_BYTE_TIMEOUT_MS`; kalau tidak → `mark_failure(server, "upstream tidak merespons dalam Xs")` (cooldown 15 dtk) lalu failover ke key berikutnya.
- Daftar model: `models_cached_at = 0` → diambil dan ditunggu; basi (> 10 menit) → cache lama dipakai, refresh di background (dedupe per pool); refresher berkala tiap 60 dtk.
- OAuth: token yang kedaluwarsa ≤ 5 menit lagi diperbarui di background tiap 30 dtk.
- `request_log`, counter `upstream_keys`/`gateway_keys` dan `sessions` ditulis asinkron per batch (satu transaksi). Event log live dipublikasikan setelah baris tertulis (dengan `id`). Setiap request `/admin/api/*` yang terautentikasi menunggu antrean kosong dulu; antrean juga ditulis saat shutdown.
- Cache gateway key di memori (TTL 30 dtk, hanya key yang ditemukan); dikosongkan setiap request admin non-GET. Pin affinity dicache di memori (sumber permanen tetap tabel `sessions`, prune 24 jam).
- Respons stream membawa `X-Accel-Buffering: no`.

## Header tambahan per provider
- Kolom `pools.extra_headers` (JSON objek, default `{}`); `GET /admin/api/pools*` → `extra_headers: {"Nama": "nilai"}`.
- `POST`/`PATCH /admin/api/pools` menerima `extra_headers` sebagai objek atau teks `Nama: nilai` per baris (baris kosong & `#komentar` diabaikan; `""`/`{}` = hapus semua; tidak dikirim = tetap).
- Validasi: nama token HTTP (maks 64), maks 20 header, nilai ≤ 2000 karakter tanpa CR/LF/NUL, tanpa duplikat (case-insensitive); ditolak: `host`, `content-length`, `transfer-encoding`, `connection`, `upgrade`, `te`, `trailer`, `keep-alive`, `proxy-authorization`, `proxy-connection`, `content-type`, `accept-encoding`, `expect`, dan header key provider itu (`authorization` untuk bearer, `auth_name` untuk header). Divalidasi ulang setiap PATCH (ganti auth ke header yang bentrok → 400).
- Dikirim di setiap request upstream dan saat refresh daftar model. Prioritas: default format < extra_headers < header klien yang diteruskan < header key.

## Migrasi dari v1
Database v2.0 → v2.1: kolom `api_format` (default `openai`) & `auth_name` ditambah; `auth_style = 'x-api-key'` → `header` + `x-api-key`.

Database v1 (tanpa kolom `pool_id`) dimigrasi otomatis saat start: kolom ditambah, semua key/log lama → pool id 1 (`zro`, base URL dari `ZRO_BASE_URL`, routing dari settings lama), gateway key lama tetap khusus pool 1.

## Static dashboard
- `GET /admin` → `public/index.html`; `GET /admin/app.js`, `/admin/style.css` (content-type benar, no-cache). 404 kalau file lain.

## Mock upstream (`test/mock-upstream.js`) — node:http ONLY, port `MOCK_PORT` (default 3700)
`POST /v1/chat/completions`, Bearer key (perilaku berdasarkan isi key):
- mengandung `ratelimit` → 429 + header `Retry-After: 1`, body `{"error":{"message":"rate limited"}}`
- mengandung `unauth` → 401
- mengandung `flaky` → 500 pada hit ke-1,2; 200 pada hit ke-3 dst (counter global per key)
- mengandung `slow` → delay 1200ms lalu 200
- mengandung `warm` → 200 dengan `usage.prompt_tokens_details.cached_tokens = 80`
- lainnya → 200 `{"id":"chatcmpl-mock","choices":[{"message":{"role":"assistant","content":"halo dari <4 char akhir key>"}}],"usage":{"prompt_tokens":100,"completion_tokens":20}}`
- `stream:true` (dari body JSON) → `text/event-stream`: beberapa chunk `data: {"choices":[{"delta":{"content:"..."}}]}` lalu `data: {"usage":{...}}` (shape OpenAI) lalu `data: [DONE]`
- `GET /v1/models` → `{"object":"list","data":[{"id":"glm-5.3"},{"id":"glm-5.3-air"}]}`

## E2E test (`test/e2e.mjs`) — node builtins ONLY
Spawn `node test/mock-upstream.js` (MOCK_PORT=3701) + `node server.js` (PORT=3601, ZRO_BASE_URL=http://127.0.0.1:3701, DB_PATH=./data/test-e2e.db — hapus dulu file db lama, ADMIN_PASSWORD=admin), jalankan skenario, kill children di akhir (exit code 0 = semua pass):
1. Login salah → 401; `admin/admin` → 200 + cookie
2. Bulk add 5 key mock: `sk-normal-aaa`, `sk-normal-bbb`, `sk-ratelimit-ccc`, `sk-unauth-ddd`, `sk-warm-eee` → added 5
3. Create gateway key → mulai `mtp_`
4. 8x POST /v1/chat/completions non-stream → semua 200; tidak pernah konten dari key `unauth`/`ratelimit`
5. GET /admin/api/keys: key unauth status `dead`; ratelimit pernah cooldown; distribution: normal-aaa & normal-bbb keduanya dapat request
6. 1x stream (curl-style fetch, baca sampai `[DONE]`) → dapet SSE + setelah itu stats last24h.requests bertambah & token tercatat
7. Set concurrency `sk-normal-aaa` = 1 dan `sk-normal-bbb` = 1; POST 6x paralel dengan body `slow` key? (buat key `sk-slow-fff` dulu, limit 2) → semua selesai < 10s, dan saat berjalan `/admin/api/stats` live.queued >= 1 minimal sekali
8. PATCH settings routing_mode → `round_robin` lalu balik `affinity` → ok
9. POST /admin/api/password (admin→baru123) → password lama gagal login, baru sukses; kembalikan ke admin
10. GET /healthz → 200

## Kepemilikan file (jangan sentuh milik orang lain!)
- Backend (ditulis pemilik proyek): `server.js`, `lib/*.js`, `routes/*.js`, `package.json`, `.gitignore`
- Subagent A: `public/index.html`, `public/app.js`, `public/style.css`
- Subagent B: `test/mock-upstream.js`, `test/e2e.mjs`
- Subagent C: `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `.env.example`, `README.md`, `deploy/multipool.service`, `deploy/Caddyfile`
