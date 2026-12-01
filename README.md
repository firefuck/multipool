# multipool — Gateway API Key Multi-Provider

**multipool** menggabungkan banyak API key dari banyak provider (Zro, OpenRouter, Groq, Anthropic, Gemini, Context.dev, dan API lain) ke dalam **pool per provider**, lalu menyajikannya lewat **satu endpoint OpenAI-compatible** dengan **gateway key** (`mtp_...`) — satu key per provider, atau satu **master key** untuk semua provider. Key upstream dirotasi, dijaga dari rate limit, dipantau lewat **dashboard admin** berbahasa Indonesia, dan bisa dikelola lewat **REST API**. Default routing-nya *Cache-Affinity* karena **prompt cache umumnya per akun**: sesi yang menempel ke satu key mendapat cache hit jauh lebih tinggi (lebih murah & cepat).

> ⚠️ **Peringatan penting:** pooling / multi-akun key berpotensi melanggar Terms of Service provider. Lihat bagian [Keamanan & Catatan](#-keamanan--catatan).

## 🔁 Upgrade dari zro-pool

Nama proyek berubah dari *zro-pool* menjadi **multipool**. Yang lama tetap jalan:

- Gateway key `zrp_...` dan token admin `zra_...` lama tetap diterima; key baru berprefix **`mtp_`** dan **`mtpa_`**.
- Tanpa `DB_PATH`, file lama `./data/zro-pool.db` tetap dipakai kalau ada.
- Header response sekarang `x-multipool`; TUI membaca `MTP_URL` / `MTP_TOKEN` (fallback `ZRP_*`).
- Login dashboard perlu diulang sekali (nama cookie berubah).
- **Docker:** service & volume berganti nama (`multipool`, `multipool_data`). Salin data lama sebelum `docker compose up`:
  ```bash
  docker compose down   # dengan compose lama
  docker volume create multipool_data
  docker run --rm -v zro_data:/from -v multipool_data:/to alpine sh -c 'cp -a /from/. /to/ && mv /to/zro-pool.db /to/multipool.db 2>/dev/null; mv /to/zro-pool.db-wal /to/multipool.db-wal 2>/dev/null; mv /to/zro-pool.db-shm /to/multipool.db-shm 2>/dev/null; true'
  ```
- **systemd:** unit sekarang `deploy/multipool.service` (user & folder `multipool`).

## 🧩 Multi-Pool (v2)

Satu instance multipool bisa menampung **banyak pool sekaligus** (mis. 10 pool: Zro, OpenRouter, Groq, DeepSeek, Gemini, ...), semuanya diatur dari **satu dashboard**. Tiap pool punya **base URL, format API, key upstream, routing mode, antrean, dan statistik sendiri**.

| Endpoint | Siapa | Masuk ke pool |
|---|---|---|
| `/p/{slug}/v1/*` | master key, atau key pool itu | pool `{slug}` |
| `/v1/*` + **key pool** | gateway key khusus satu pool | pool milik key itu |
| `/v1/*` + **master key** | gateway key "semua pool" | otomatis dari `model`: ① prefix `slug/model` (prefix dibuang sebelum ke upstream) → ② pola model pool (`glm-*`) → ③ daftar model pool (`GET /models` upstream, cache 10 menit) → ④ pool default |

- `GET /v1/models` dengan master key → gabungan semua pool, id berformat `slug/model` (langsung bisa dipakai), `owned_by` = slug pool.
- **Model sama di beberapa provider:** tanpa prefix → **ditolak 400** (`code: "ambiguous_model"`) dengan daftar pilihan, mis. `groq/llama-4, openrouter/llama-4`. Pakai prefix, atau isi **pola model** di satu pool untuk menjadikannya pilihan default model itu.
- Response sukses membawa header `x-multipool: {slug}` supaya kelihatan pool mana yang melayani.
- **REST API admin** (`/admin/api/*`) bisa dipakai tanpa dashboard pakai **token admin** `mtpa_...` (`Authorization: Bearer mtpa_...`), dibuat di tab **API & Endpoint**. Daftar endpoint lengkap ada di [SPEC.md](SPEC.md) dan di dashboard.
- Upgrade dari v1 otomatis: data lama jadi pool `zro` (id 1), gateway key lama tetap khusus pool itu.

```bash
# buat pool OpenRouter lewat REST API
curl http://localhost:3600/admin/api/pools -H "Authorization: Bearer mtpa_..." \
  -H "Content-Type: application/json" \
  -d '{"slug":"openrouter","name":"OpenRouter","base_url":"https://openrouter.ai/api/v1"}'

# tambah key ke pool tsb (id dari response di atas)
curl http://localhost:3600/admin/api/pools/2/keys -H "Authorization: Bearer mtpa_..." \
  -H "Content-Type: application/json" -d '{"keys":"sk-or-1\nsk-or-2"}'

# pakai: master key + prefix slug
curl http://localhost:3600/v1/chat/completions -H "Authorization: Bearer mtp_MASTER" \
  -H "Content-Type: application/json" \
  -d '{"model":"openrouter/openai/gpt-4o-mini","messages":[{"role":"user","content":"halo"}]}'
```

## 🔀 Provider Non-OpenAI (v2.1)

Tiap pool punya **format API** sendiri:

| `api_format` | Contoh | Yang terjadi |
|---|---|---|
| `openai` (default) | Zro, OpenRouter, Groq, DeepSeek, ... | Request diteruskan apa adanya |
| `anthropic` | `https://api.anthropic.com/v1` | `POST /chat/completions` (format OpenAI) **diterjemahkan** ke Messages API dan balik lagi, termasuk **streaming**, **tool calling**, gambar, dan usage + cache. Path lain (mis. `/messages` native untuk Claude Code / SDK Anthropic) diteruskan apa adanya |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `POST /chat/completions` diterjemahkan ke `models/{m}:generateContent` / `:streamGenerateContent`, termasuk streaming & tool calling. Endpoint native (`/models/{m}:generateContent`) juga bisa |
| `generic` | Context.dev `https://api.context.dev/v1`, API REST lain | Passthrough murni + rotasi & failover key (402/429/401/5xx). Tanpa daftar model, panggil via `/p/{slug}/v1/<path>` |

**Auth key upstream** per pool (`auth_style` + `auth_name`): `bearer` (`Authorization: Bearer`), `header` (header custom, mis. `x-api-key`, `x-goog-api-key`), atau `query` (mis. `?key=`). Kalau tidak diisi, dipilih otomatis sesuai format.

Klien juga boleh mengirim gateway key dengan cara native SDK: `x-api-key: mtp_...` (SDK Anthropic), `x-goog-api-key: mtp_...` atau `?key=mtp_...` (SDK Gemini). Gateway key tidak pernah diteruskan ke upstream.

```bash
# satu klien OpenAI, tiga provider berbeda (master key)
curl http://localhost:3600/v1/chat/completions -H "Authorization: Bearer mtp_MASTER" -H "Content-Type: application/json" \
  -d '{"model":"claude/claude-sonnet-4-5","messages":[{"role":"user","content":"halo"}]}'
curl http://localhost:3600/v1/chat/completions -H "Authorization: Bearer mtp_MASTER" -H "Content-Type: application/json" \
  -d '{"model":"gemini/gemini-2.5-flash","stream":true,"messages":[{"role":"user","content":"halo"}]}'

# pool generic (Context.dev)
curl "http://localhost:3600/p/context/v1/scrape?url=https://example.com" -H "Authorization: Bearer mtp_MASTER"
```

Fitur yang **tidak** diterjemahkan: `n > 1` untuk Anthropic, `logprobs`, audio, dan endpoint selain chat (`/embeddings`, `/images`, ...) — untuk itu pakai pool `openai` atau endpoint native provider.

## 📊 Pemakaian per Provider (v2.2)

Tab **Pemakaian** di dashboard (dan `GET /admin/api/usage?range=today|24h|7d|30d&tz=<menit>`):

- Ringkasan rentang: requests, token in/out, cache hit, error rate, rata-rata latency.
- Grafik batang bertumpuk per jam/hari, satu warna tetap per provider (hover untuk rincian, ada juga versi tabel).
- Tabel **per provider**: requests, porsi, token, cache, error, latency — klik baris untuk buka pool.
- **Per model** (dipisah per provider, mis. `groq/llama-4` vs `openrouter/llama-4`) dan **per gateway key** (key mana memakai provider apa).
- Ekspor CSV. Log request disimpan `LOG_RETENTION_DAYS` hari (default 30).

## 🗂️ Dashboard (v2.3)

Tab di atas: **Dashboard** · **Provider** · **Usage** · **Terminal** · **OAuth** · **Setting**.

- **Provider** — daftar provider di sidebar kiri (di HP jadi dropdown), detail di kanan dengan sub-tab *Ringkasan · Key & Akun · Model · Pengaturan*. Form tambah provider / tambah key / OAuth dibuka di **drawer** samping, jadi daftar tidak hilang dari layar.
- **Usage** — pemakaian per provider, plus **rasio cache**: tren cache hit per provider, pembagian token *dibaca dari cache / ditulis ke cache / tanpa cache*, cache hit per model & per gateway key, dan **saran** otomatis dari pengaturan tiap provider.
- **Terminal** — log request live di browser (SSE) + perintah siap-salin untuk TUI.
- **OAuth** — OAuth client & akun yang terhubung (lihat di bawah).
- **Setting** — sub-tab *Umum · Gateway Key · API & Token*.

## ⚡ Optimasi Cache Hit (v2.3)

| Fitur | Berlaku untuk | Default | Efek |
|---|---|---|---|
| **Auto prompt caching** | pool `anthropic` | nyala | Menaruh `cache_control` di tools, system, turn terakhir & user sebelumnya (maks 4). Tanpa ini Anthropic **tidak meng-cache** request yang datang lewat format OpenAI. |
| **Sticky wait** | mode Cache-Affinity | 2 detik | Kalau key yang dipin sedang penuh (bukan error), tunggu sebentar daripada pindah akun — cache per akun tidak hilang. |
| **`prompt_cache_key`** | pool `openai` | mati | Kirim kunci stabil per percakapan supaya provider mengarahkan ke mesin cache yang sama. Nyalakan hanya kalau provider mendukung. |
| **Cache write** | semua | — | Token yang *ditulis* ke cache (Anthropic `cache_creation_input_tokens`) dicatat terpisah dari yang *dibaca*. |

Diatur per provider di *Provider → Pengaturan → Optimasi cache*, atau `PATCH /admin/api/pools/:id {auto_cache, cache_key, sticky_wait_ms}`.

## 🖥️ Terminal & TUI (v2.3)

```bash
# buat token admin (Setting → API & Token, atau tombol "Buat token TUI" di tab Terminal)
MTP_URL=https://pool.example.com MTP_TOKEN=mtpa_... node tools/tui.mjs
docker compose exec -e MTP_URL=http://127.0.0.1:3600 -e MTP_TOKEN=mtpa_... multipool node tools/tui.mjs
node tools/tui.mjs --plain --errors | tee error.log      # mode baris, untuk grep / file
curl -N https://pool.example.com/admin/api/logs/stream -H "Authorization: Bearer mtpa_..."
```

TUI (tanpa dependency) menampilkan tabel provider (key aktif/cooldown/dead, inflight/antre, request & error 24 jam, cache, token) dan log live. Tombol: `q` keluar · `p` ganti provider · `e` error saja · `spasi` jeda · `c` bersihkan · `↑↓ PgUp PgDn` gulir · `r` sambung ulang.

## 🔐 OAuth Upstream (v2.3)

Untuk API yang **resmi** menerima token OAuth2 — mis. **Google Vertex AI / Gemini API** (akun Google) dan **Azure OpenAI** (Microsoft Entra ID). Di tab **OAuth**: buat client (preset Google / Microsoft Entra / Custom), lalu **Hubungkan akun** ke sebuah provider:

- **Login browser (authorization code + PKCE)** — jendela login provider terbuka, akun otomatis masuk. Daftarkan *Redirect URI* yang tampil di dashboard (`https://domain-anda/admin/oauth/callback`; set `PUBLIC_URL` kalau di belakang proxy).
- **Client credentials** — akun aplikasi / service principal, tanpa browser.
- **Refresh token** — tempel manual.

Gateway menyimpan refresh token, membuat access token sebelum kedaluwarsa, dan sekali lagi bila upstream membalas 401. Akun OAuth ikut rotasi, failover, affinity, dan statistik seperti API key biasa. Tidak ada preset yang meminjam client ID aplikasi lain untuk memakai kuota langganan konsumen.

## ⚡ Performa & Latensi

Gateway menambah overhead sesedikit mungkin di jalur request:

- **Koneksi upstream selalu hangat**: koneksi keep-alive dipakai ulang (idle 60–90 dtk), TCP_NODELAY, dan tiap `WARMUP_INTERVAL_MS` gateway mengirim `OPTIONS` ringan ke origin tiap provider aktif, supaya request pertama setelah sepi tidak bayar handshake TCP+TLS lagi.
- **Daftar model tidak pernah menahan request**: cache yang basi dipakai langsung lalu diperbarui di background (plus refresher tiap 60 dtk). Hanya pool yang belum pernah punya daftar model yang ditunggu sekali.
- **Key macet cepat ditinggal**: request stream yang tidak dapat header respons dalam `STREAM_FIRST_BYTE_TIMEOUT_MS` → key di-cooldown dan request pindah ke key lain. Connect yang gagal dibatasi `UPSTREAM_CONNECT_TIMEOUT_MS`.
- **Token OAuth diperbarui sebelum habis** (≤ 5 menit sebelum kedaluwarsa), di background.
- **Tulis database di luar jalur request**: log request, counter pemakaian dan pin affinity dikumpulkan lalu ditulis per batch dalam satu transaksi. Endpoint admin selalu menunggu antrean tertulis dulu, jadi dashboard tetap akurat.
- **Lookup gateway key & pin affinity dari memori** (cache gateway key 30 dtk, dibersihkan setiap ada perubahan di admin).
- **Streaming tanpa buffer**: respons stream membawa `X-Accel-Buffering: no` (nginx) — untuk Caddy pakai `flush_interval -1` (lihat `deploy/Caddyfile`).

## 🧷 Provider Custom & Header Tambahan

Provider apa pun bisa ditambahkan lewat preset **Custom…** (tab Provider → **+ Baru**): isi slug, nama, base URL, format API (`openai` / `anthropic` / `gemini` / `generic`), dan cara kirim key (Bearer, header custom, atau query param).

Kalau provider butuh **header tetap** di setiap request (mis. `HTTP-Referer`/`X-Title` untuk OpenRouter, `api-version` untuk Azure, `X-Org-Id`, tenant ID), isi kolom **Header tambahan** — satu per baris, format `Nama: nilai`. Header ini ikut di semua request ke provider itu, termasuk saat mengambil daftar model.

- Urutan prioritas: default format < **header tambahan** < header dari klien (mis. `X-Title`, `anthropic-version`) < header key upstream.
- Ditolak: header yang dipakai untuk key provider itu, header yang diatur gateway (`Host`, `Content-Length`, `Content-Type`, `Connection`, `Transfer-Encoding`, dll.), nilai berisi baris baru, lebih dari 20 header.

```bash
curl https://domain-anda/admin/api/pools -H "Authorization: Bearer mtpa_..." -H "Content-Type: application/json" \
  -d '{"slug":"kantor","base_url":"https://llm.kantor.co.id/v1","api_format":"openai",
       "auth_style":"header","auth_name":"x-api-key",
       "extra_headers":{"X-Org-Id":"org-123","api-version":"2024-10-21"}}'
```

## ✨ Fitur

- 🔄 **Rotasi & failover otomatis** — key kena 429/409/402/5xx langsung di-cooldown dan request dicoba ke key berikutnya; 401/403 menandai key `dead` (revive manual dari dashboard).
- 🔢 **Concurrency limit per key** 1–100 (default 5) — jaga kuota tiap akun.
- ⏳ **Antrean FIFO** kalau semua key penuh (timeout default 30 detik → 429), bukan langsung error.
- 🧲 **Affinity hashing** — sesi (model + system prompt + pesan pertama) dipin ke satu key; cache-friendly, sesi idle > 24 jam otomatis di-prune.
- 🌊 **Streaming SSE passthrough** byte-per-byte (`stream: true` tetap mulus).
- 📊 **Dashboard** `/admin` — login, ganti password, bulk add key, atur concurrency/enable, lihat stats harian, grafik per jam, dan **cache hit rate** per key.
- 🔑 **Bulk add keys** — tempel banyak key sekaligus (baris per key), duplikat otomatis dilewati.
- 📈 **Stats & usage** — requests, token input/output/cached, error, top models, live inflight/queued.
- 🐳 **Docker & systemd** siap pakai (`docker-compose.yml`, `deploy/multipool.service`, `deploy/Caddyfile`).

## 🚀 Quickstart (lokal)

Prasyarat: **Node.js >= 20**.

```bash
node -v          # harus >= 20
npm install
npm start
```

Lalu:

1. Buka dashboard: **http://localhost:3600/admin**
2. Login `admin` / `admin` → **WAJIB ganti password segera** (menu ganti password di dashboard).
3. Tab **Keys** → bulk add API key Zro Anda (satu key per baris).
4. Tab **Gateway Keys** → buat gateway key baru (format `mtp_...`).
5. Point klien/tool Anda ke endpoint (lihat bawah). Selesai.

Cek kesehatan service: `curl http://localhost:3600/healthz` → `{"ok":true,...}`.

## 🔌 Cara Pakai Endpoint

Endpoint client kompatibel OpenAI: semua `METHOD /v1/*` diteruskan ke `ZRO_BASE_URL` dengan key upstream yang dipilih pool. Auth pakai **gateway key** (`Authorization: Bearer mtp_...`).

```bash
# Chat completion (non-stream)
curl http://localhost:3600/v1/chat/completions \
  -H "Authorization: Bearer mtp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "glm-5.3",
    "messages": [{"role": "user", "content": "Halo, apa kabar?"}]
  }'

# Streaming (SSE)
curl http://localhost:3600/v1/chat/completions \
  -H "Authorization: Bearer mtp_..." \
  -H "Content-Type: application/json" \
  -d '{"model":"glm-5.3","stream":true,"messages":[{"role":"user","content":"Halo"}]}'

# Daftar model
curl http://localhost:3600/v1/models -H "Authorization: Bearer mtp_..."
```

Di VPS, ganti `localhost` dengan IP VPS. Contoh lewat OpenAI SDK (Node.js):

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://VPS-IP:3600/v1",   // titik akhir multipool
  apiKey: "mtp_xxxxxxxxxxxxxxxx",      // gateway key, BUKAN key Zro
});

const res = await client.chat.completions.create({
  model: "glm-5.3",
  messages: [{ role: "user", content: "Halo!" }],
});
console.log(res.choices[0].message.content);
```

Di tool lain (LibreChat, Cherry Studio, SillyTavern, dsb.) isikan:

| Setting | Nilai |
|---|---|
| Base URL | `http://VPS-IP:3600/v1` (atau `https://your-domain.com/v1` jika pakai Caddy) |
| API Key | `mtp_...` (gateway key) |
| Model | mis. `glm-5.3` |

## 🖥️ Deploy di VPS

### Docker (rekomendasi)

```bash
git clone <repo-anda> multipool && cd multipool   # atau rsync kode ke VPS
cp .env.example .env
nano .env                # WAJIB: ganti ADMIN_PASSWORD
docker compose up -d --build
```

- Dashboard: `http://VPS-IP:3600/admin` (login `admin`/`admin` — **GANTI SEGERA**).
- Database SQLite tersimpan di named volume `multipool_data`, aman walau container di-rebuild.
- Lihat log: `docker compose logs -f`.

### systemd + Caddy (HTTPS otomatis)

1. Ikuti langkah install di komentar atas [`deploy/multipool.service`](deploy/multipool.service) (ringkas: install Node 20, taruh kode di `/opt/multipool`, `npm install --omit=dev`, buat user `multipool`, salin `.env`, `systemctl enable --now multipool`).
2. Pasang Caddy, arahkan DNS domain ke VPS, lalu pakai [`deploy/Caddyfile`](deploy/Caddyfile):

   ```bash
   sudo apt install -y caddy
   sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # ganti your-domain.com
   sudo systemctl reload caddy
   ```

3. Pastikan `TRUST_PROXY=1` di `.env`, lalu `sudo systemctl restart multipool`.
4. Dashboard jadi `https://your-domain.com/admin` — Caddy mengurus sertifikat HTTPS otomatis.

## ⚙️ Environment Variables

| Var | Default | Keterangan |
|---|---|---|
| `PORT` | `3600` | Port HTTP |
| `ADMIN_USER` | `admin` | Username dashboard |
| `ADMIN_PASSWORD` | `admin` | Password awal (di-seed kalau settings kosong) |
| `ZRO_BASE_URL` | (kosong) | Opsional: buat pool pertama `zro` otomatis saat database kosong. Tanpa ini, install baru mulai tanpa provider |
| `DB_PATH` | `./data/multipool.db` | Lokasi file SQLite |
| `TRUST_PROXY` | (kosong) | Set `1` kalau di belakang reverse proxy |
| `LOG_LEVEL` | `info` | Log level pino |
| `LOG_RETENTION_DAYS` | `30` | Lama `request_log` disimpan (dipakai grafik pemakaian) |
| `STREAM_FIRST_BYTE_TIMEOUT_MS` | `30000` | Request stream: kalau upstream belum mengirim header respons selama ini, key dianggap macet → cooldown & pindah ke key lain. `0` = mati |
| `UPSTREAM_CONNECT_TIMEOUT_MS` | `5000` | Batas waktu membuka koneksi TCP/TLS ke upstream (gagal → failover) |
| `WARMUP_INTERVAL_MS` | `20000` | Interval menjaga koneksi ke tiap provider tetap hangat. `0` = mati |
| `PUBLIC_URL` | (otomatis) | URL publik dashboard untuk redirect URI OAuth, mis. `https://pool.example.com` |

Lihat [`.env.example`](.env.example) untuk contoh + komentar lengkap.

## 🧭 Mode Routing

Diatur **per pool** dari dashboard (tab **Pool → Pengaturan Pool**) atau `PATCH /admin/api/pools/:id`.

| Mode | Cara kerja | Kapan dipakai |
|---|---|---|
| **`affinity`** (default) | Hash sesi (`model` + `messages[0]`/system + pesan non-system pertama, max 2000 char) dipin ke satu key upstream. Kalau key pin sedang cooldown/penuh → pilih key eligible lain & re-pin. | Workload chat/conversational yang berulang dengan prompt serupa. **Maksimalkan prompt cache** Zro (cache per akun) → token lebih murah & TTFB lebih cepat. Cocok untuk mayoritas pemakaian. |
| **`no_rotate`** | Selalu pakai key dengan id terkecil yang eligible (key "primary"). Kalau error → failover ke berikutnya; opsi `failback` (default on) otomatis balik ke primary setelah cooldown habis. | Mau "menguras" key satu per satu: jaga cache tetap hangat di satu akun selama mungkin, key lain hanya cadangan. |
| **`round_robin`** | Kursor berputar, tiap request ke key eligible berikutnya. | Mau sebar beban & kuota setara ke semua key, dan tidak peduli cache hit. |

Definisi **eligible**: enabled, status tidak `dead`, tidak sedang cooldown, dan `inflight < concurrency_limit`.

## 🧪 Testing

```bash
npm test
```

Suite e2e ini **spawn mock upstream sendiri** (`test/mock-upstream.js`, pure `node:http`) plus instance server sungguhan — **tanpa key asli, tanpa internet**. Skenario mencakup: login, bulk add, distribusi request, 429/401 handling (cooldown & dead), streaming SSE + pencatatan usage, antrean saat concurrency penuh, ganti mode routing, ganti password, `/healthz`, plus multi-pool: pool kedua, key khusus pool (403 ke pool lain), auto-routing master key (prefix/pola/daftar model/default), `/v1/models` gabungan, token admin `mtpa_`, stats per pool, nonaktif & hapus pool, plus non-OpenAI: terjemahan Anthropic & Gemini (non-stream, streaming, tool calling bolak-balik, usage/cache, error), passthrough native (`/messages`, `generateContent`), key Gemini mati via 400, dan pool generic dengan auth query param + failover 402; v2.3: breakpoint `cache_control` otomatis + cache write, `prompt_cache_key`, sticky wait affinity, log terbaru & stream SSE, OAuth client credentials / refresh token (401 → refresh & ulang) / authorization code + PKCE, header tambahan per provider, dan key yang menggantung saat stream (failover dalam `STREAM_FIRST_BYTE_TIMEOUT_MS`). Exit code `0` = semua pass.

Suite yang sama bisa dijalankan terhadap build lain, mis. binary Rust dari [`firefuck/MTP`](https://github.com/firefuck/MTP): `E2E_SERVER=/path/ke/MTP/target/release/multipool npm test`.

## 🔐 Keamanan & Catatan

- **Ganti password default segera.** `admin`/`admin` hanya untuk setup pertama. Login dibatasi 5 percobaan gagal per IP (kunci 60 detik).
- **Database berisi rahasia**: API key upstream, client secret & refresh token OAuth disimpan apa adanya di SQLite — batasi akses file `DB_PATH` dan backup-nya.
- **Gateway key adalah rahasia** — perlakukan seperti password. Revoked/disable kapan saja dari dashboard.
- **Selalu pakai HTTPS di produksi** (contoh Caddy disertakan, sertifikat otomatis). Jangan expose `3600` polos ke internet kalau bisa; set `TRUST_PROXY=1` di belakang proxy.
- **Backup = salin file SQLite** di `DB_PATH` (default `./data/multipool.db`; volume `multipool_data` di Docker). Request log di-prune otomatis setelah `LOG_RETENTION_DAYS` hari (default 30).
- ⚠️ **PERINGATAN ToS:** penggunaan banyak akun / pooling key **berpotensi melanggar Terms of Service** provider. Risiko terburuk: **semua akun di-banned massal** sekaligus. Pakai dengan sadar dan tanggung jawab resikonya.
- 📊 Semua **data usage per key** (total request, token input/output/cached, cache hit rate, jumlah error) kelihatan transparan di dashboard — berguna untuk memantau akun mana yang boros/mendekati batas.

---

License: MIT · Lihat [SPEC.md](SPEC.md) untuk kontrak teknis lengkap.
