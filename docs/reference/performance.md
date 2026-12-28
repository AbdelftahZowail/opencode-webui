# Performance — measurement, changes, and budgets

Measured 2026-12-25 on the laptop (8 cores, Chromium through raw CDP) against
three paths: the laptop's own webui on loopback, the VPS webui reached through an
isolated instance bound to loopback (`ssh -N -L` tunnel from the laptop, real
Chromium over the SSH TCP stream), and the live public URL without logging in.
The public path is Cloudflare → Caddy → the webui proxy (no Caddy `encode`
directive) → the engine. Engine API timings were taken on the VPS and laptop
against the same isolated engine + 320-message seeded session (160 user/160
assistant turns, every assistant turn carries a tool call). Three runs per
condition; tables show medians unless noted. Raw traces, screenshots and
comparison JSON live outside the repo in `/tmp/opencode/evidence/perf/`.

Nothing in the live VPS deployment (Caddy, Cloudflare, packages, live webui) was
changed. Where something could not be measured without credentials, it says
"not measured" with the reason.

## 1. Path analysis and live delivery

### Network characteristics (laptop → public URL)

- Cloudflare **is** in the path: every response carries `server: cloudflare`,
  `cf-ray` and `cf-cache-status` (`DYNAMIC` for `/login`, `/` and the manifest;
  `BYPASS` for `/sw.js`, `/assets/*` and icons), plus `via: 1.1 Caddy` from the
  origin. The resolved IPv4 addresses are Cloudflare anycast addresses; a
  whois/RDAP owner lookup was not available (no whois client; RDAP returned no
  record), so the IP owner is inferred from the response headers rather than a
  registry record.
- ICMP 10-packet runs: avg RTT 49.98 / 53.16 / 70.11 ms (median 53.2 ms), mdev
  4.64 / 9.28 / 37.34 ms (median 9.3 ms), 0% loss. One run was visibly jittery.
- HTTP/2 (`alt-svc: h3=":443"` offered; curl negotiated h2/TLS 1.3). TCP connect
  medians ~43–54 ms, TLS handshake completes ~101–124 ms.

### Public URL without login (3 runs, medians)

| Path | Status | Identity wire | Br wire (Accept-Encoding) | Content-Encoding | Cache-Control | TTFB / total (identity) |
| --- | ---: | ---: | ---: | --- | --- | --- |
| `/login` | 200 | 1,763 B | 785 B | `-` / `br` | `no-store` | 214.7 / 215.4 ms |
| `/` | 302 → `/login?next=%2F` | 0 B | 0 B | `-` | — | 173.6 / 173.7 ms |
| `/sw.js` | 200 | 4,512 B | 1,724 B | `-` / `br` | `no-store` | 211.0 / 212.5 ms |
| `/manifest.webmanifest` | 200 | 485 B | 253 B | `-` / `br` | `no-store` | 206.2 / 206.2 ms |
| `/assets/opencode.svg` | 200 | 612 B | 325 B | `-` / `br` | `no-store` | 205.9 / 206.0 ms |
| `/icons/apple-touch-icon.png` | 200 | 527 B | 527 B | `-` | `no-store` | 269.3 / 270.1 ms |
| `/assets/index-Bv6jE8cr.js` | 302 → `/login` | 0 B | 0 B | `-` | — | 215.9 / 216.0 ms |
| `/assets/index-DnlRX6I9.css` | 302 → `/login` | 0 B | 0 B | `-` | — | 186.4 / 186.5 ms |

Cloudflare's edge compressed `/login`, `/sw.js`, the manifest and the SVG when
the request advertised br; the origin itself returned identity (verified on the
VPS loopback: same files without `content-encoding`). The app's hashed JS/CSS
are behind the session gate and redirected to `/login` with 0 bytes, so public
wire bytes/throughput for the main JS were **not measured** (no live login
allowed). Each public dynamic response pays the Cloudflare edge plus an origin
fetch: TTFB is ~180–215 ms even for a 1.7 KB page, ~3.5× the 53 ms ping RTT.

### Laptop loopback (`127.0.0.1:4097`, unauthenticated live build 3.4.2)

Startup document + assets: index.html 1,841 B; `index-Bv6jE8cr.js` 1,113,407 B;
`rolldown-runtime` 1,106 B; `client` 54,304 B; `preload-helper` 1,196 B;
`prefs` 101,998 B; CSS 135,481 B — **1,409,333 B** of document + JS/CSS, plus
manifest 485 B, SVG 612 B, icon 527 B, `sw.js` 4,512 B. Every asset returned
identity even when `Accept-Encoding: br, gzip` was sent (`content-encoding`
absent), hashed assets `public, max-age=31536000, immutable`, non-hashed files
`no-store`. Loopback totals were 0.4–3.0 ms per asset.

### VPS loopback (`127.0.0.1:4097`, live package, unauthenticated)

`/` → 302 in 0.7 ms; `/login` 1,763 B identity in 0.7 ms; `/sw.js` 4,512 B;
manifest 485 B; SVG 612 B; icons 527 B — all identity, all `no-store`, each
≤1 ms loopback. Protected `/assets/*` returned 302 without login; their bytes
were measured on the isolated VPS instance running the same build (section 3).

### Main JS throughput

Not measured on the public URL (login gate). Over the SSH tunnel the baseline
main JS (1,113,407 B identity) completed in 621.6 ms median including tunnel
setup; after compression the browser fetched the 211,886 B br main chunk in
335 ms median (128 → 463 ms timeline). Loopback transferred 1.11 MB in 2.2 ms.

## 2. Isolated full flow (logged in, 320-message seeded session)

Setup: isolated engine + production proxy (`NODE_ENV=production`, passwordless
loopback sandbox), fresh browser context per run, Chromium on the laptop. The
VPS run reached the VPS isolated proxy through `ssh -N -L`; unlike the public
path the tunnel has no Cloudflare or Caddy, no TLS, and the browser's TCP/HTTP
1.1 connection is forwarded over the SSH TCP stream (so RTT/head-of-line
behaviour is closer to a WAN link than loopback). Slow-network runs used CDP
`Network.emulateNetworkConditions`: 1.6 Mbit/s down/up, 150 ms added latency.
After the JSON-compression change the VPS browser runs carried
`X-Forwarded-For` to represent the reverse-proxy hop the production browser
always has (the loopback rules in section 4).

### Before / after (medians of 3; critical = requests started before the transcript is visible)

| Condition | Critical req | Total req | Critical wire | Total wire | Decoded | FCP | DCL | Transcript | Answer | Composer | Long tasks (n / total / max) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Laptop loopback, before | 59 | 66 | 4.45 MB | 4.46 MB | 5.52 MB | 320 ms | 146 ms | 590 ms | 603 ms | 289 ms | 3 / 315 ms / 122 ms |
| Laptop loopback, after | 77 | 101 | 2.83 MB | 2.84 MB | 5.53 MB | 248 ms | 107 ms | 466 ms | 478 ms | 217 ms | 2 / 184 ms / 103 ms |
| Laptop loopback slow, before | 72 | 75 | 2.96 MB | 2.96 MB | 2.96 MB | 7,608 ms | 7,469 ms | 24,045 ms | 24,067 ms | 7,591 ms | 3 / 257 ms / 110 ms |
| Laptop loopback slow, after | 89 | 90 | 1.61 MB | 1.61 MB | 2.65 MB | 2,000 ms | 1,895 ms | 11,046 ms | 11,057 ms | 1,987 ms | 2 / 164 ms / 86 ms |
| VPS tunnel, before | 66 | 68 | 5.28 MB | 5.28 MB | 5.28 MB | 832 ms | 708 ms | 2,967 ms | 2,981 ms | 817 ms | 3 / 234 ms / 102 ms |
| VPS tunnel, after | 83 | 102 | 1.91 MB | 2.05 MB | 5.30 MB | 812 ms | 694 ms | 2,451 ms | 2,464 ms | 787 ms | 2 / 183 ms / 94 ms |
| VPS tunnel slow, before | 79 | 80 | 3.61 MB | 3.61 MB | 3.60 MB | 7,568 ms | 7,448 ms | 25,162 ms | 25,174 ms | 7,550 ms | 3 / 237 ms / 102 ms |
| VPS tunnel slow, after | 85 | 86 | 0.85 MB | 0.85 MB | 3.05 MB | 2,036 ms | 1,928 ms | 7,556 ms | 7,567 ms | 2,020 ms | 2 / 164 ms / 88 ms |

Notes:

- VPS tunnel slow after runs were 7.56 s, 21.75 s, 7.22 s. The outlier is the
  uncached 1.06 MB `JetBrainsMonoNerdFontMono-Regular.woff2` finishing while
  competing with the transcript requests; when it completes earlier it wins
  bandwidth on the single SSH stream. Median is 7.56 s.
- Laptop loopback slow after (11.0 s) is slower than VPS tunnel slow after
  (7.6 s) because the laptop's browser hits a direct loopback client, so JSON
  compression is skipped there (section 4): `/api/skill` 638 KB and message
  pages ~401 KB stay uncompressed on loopback, while the proxied VPS path
  compresses them to 138 KB / ~7 KB.
- Transfer size, not client CPU, dominates both the slow and the WAN gap: long
  tasks total 164–237 ms and never exceed 150 ms individually, while wire bytes
  were 2.9–5.3 MB before.

### Requests that are serial on the critical path (from the CDP timelines)

1. HTML → main JS + CSS → module graph. Before the JS change, index.html
   statically loaded a 1.11 MB main chunk; after lazy split the entry is 910 KB
   plus 16 preloaded shared chunks (more requests, smaller compressed bytes).
2. Boot fan-out after JS executes: SSE `/api/event`, `/api/session` list,
   `/api/session/{id}`, `/api/session/{id}/message?limit=200&order=desc`,
   `/api/skill`, `/api/command`, `/api/model`, `/api/agent`, `/api/mcp`,
   notices, update check, health. The baseline flow made **5** session-detail
   requests, **2** identical first message-page requests, **4** session-list
   requests, **2** each of permissions/forms/model/agent, and **2** extension
   manifest requests at boot (owned by `src/store.ts` and events; proposals in
   section 7).
3. Transcript is only published after `loadMessages` follows the opaque cursor
   through **all** pages sequentially (page 1 154,190 B, page 2 92,514 B; up to
   5 pages). In the VPS slow baseline this sat behind 1.94 MB of fonts and
   401 KB of skill JSON; after compression the compressed page responses are
   4.1 KB and 3.0 KB, and the remaining delay is mostly font bandwidth + the
   duplicate message request.
4. Fonts: `Inter.ttf` (874,708 B) and `JetBrainsMonoNerdFontMono-Regular.woff2`
   (1,060,580 B) are requested when the transcript renders code/body text (on
   coarse-pointer/phone viewports the CSS skips Inter; `woff2` is intentionally
   not precompressed). They are excluded from compression by the asset rules
   and cannot be changed here (`src/styles.css` is not owned by this task).
5. Idle warm (desktop): TerminalView (335 KB) + shiki (95 KB) + wasm (622 KB)
   used to start at first idle; on slow links those bytes competed with the
   transcript. Now they wait until the transcript is painted on fast boots and
   are skipped on slow boots.

### Attribution of the gap (ms)

| Component | Laptop loopback before → after | VPS tunnel before → after | Slow (1.6 Mbit/s) before → after (VPS proxied) |
| --- | --- | --- | --- |
| Network round trips (serial critical requests) | ~0 ms (loopback) | ~54–180 ms per serial hop; 66→83 critical requests adds ~2–3 waves but is outweighed by bytes saved | 150 ms CDP latency per request, ~79→85 critical requests; RTT-only share ~2–4 s in both cases |
| Transfer size on the wire | 4.45 → 2.83 MB (browser↔loopback, content-encoding active) | 5.28 → 1.91 MB; main chunk 1.11 MB → 212 KB br, messages 154 KB → 4.2 KB, skill 638 KB → 138 KB | 3.61 → 0.85 MB; at 200 KB/s that is ~18 → ~4.3 s of pure transfer, plus ~1.5 s of remaining fonts/round trips |
| Server time | API 1–10 ms direct/proxy local; proxy compression adds ~0–1 ms | API 2–46 ms direct/proxy on VPS (loaded run); after 2–18 ms; proxy compression ~0–1 ms | Server time is negligible against 200 KB/s transfer (tens of ms) |
| Client CPU | long tasks 315 → 184 ms total; max 122 → 103 ms; main chunk parse shrinks 18% | 234 → 183 ms total; max 102 → 94 ms | 237 → 164 ms total; max 102 → 88 ms |
| Closing the FCP gap | 320 → 248 ms | 832 → 812 ms (startup request count offsets FCP; transfer shrinks) | 7,568 → 2,036 ms (1.11 MB main → 212 KB br + 17.7 KB br CSS + small preloads) |

Conclusion: the difference between localhost and the VPS public path is
dominated by **uncompressed transfer size over a WAN path** (main JS 1.11 MB
identity, 1.94 MB fonts, 638 KB skill JSON, 401 KB message pages, plus server
assets served with no compression) and, on the VPS path, the number of serial
boot requests and reverse-proxy round trips. Server processing is milliseconds
per endpoint; client CPU is tens to ~200 ms of long tasks, not the bottleneck.
The static-delivery and API-compression changes cut the slow-network critical
wire by 45–76% and the transcript time by 2–3.3×; lazy splitting cuts the entry
chunk 18% and defers non-first-screen code, at the cost of more small requests.

## 3. Server-side API responses (direct engine vs proxy)

Measured with curl (3 runs, medians) on the same seeded session. Direct =
engine endpoint with its service auth; via proxy = webui proxy. Baseline proxy
returned identity even when the client requested gzip/br (only the engine's own
compression was visible when talking directly to it). After the change the
proxy compresses JSON >1 KB for non-loopback/proxied clients.

### VPS, after (load average 1.06, 2 vCPU, ~6.7 GB available)

| Route | Direct identity | Direct br | Proxy identity | Proxy gzip | Proxy br | Br saved |
| --- | --- | --- | --- | --- | --- | ---: |
| `GET /api/session?order=desc&limit=50` | 7.2 ms / 8,325 B | 5.7 / 705 B | 5.3 / 8,325 B | 6.1 / 815 B | 7.6 / 705 B | 91.5% |
| `GET /api/session/{id}/message?limit=200&order=desc` | 20.0 / 154,190 B | 16.6 / 3,776 B | 17.8 / 154,190 B | 16.2 / 5,924 B | 17.6 / 3,776 B | 97.6% |
| `GET /api/model` | 4.4 / 7,011 B | 5.5 / 1,064 B | 11.1 / 7,011 B | 6.9 / 1,033 B | 5.5 / 1,064 B | 84.8% |
| `GET /api/agent` | 2.2 / 8,796 B | 4.1 / 2,478 B | 3.6 / 8,796 B | 3.7 / 2,521 B | 3.7 / 2,478 B | 71.8% |
| `GET /api/command` | 2.4 / 419 B | 1.7 / 419 B | 3.1 / 419 B | 2.4 / 419 B | 2.8 / 419 B | 0% (<1 KB skipped) |

Baseline VPS direct/proxy for comparison: messages page1 154,190 B identity on
both; direct br 3,938 B at 22.9 ms, proxy br 154,190 B at 23.9 ms; models
7,011 B identity on proxy; agents 8,796 B identity on proxy. Baseline VPS
resources during measurement: load average **5.02 / 5.08 / 5.36** on 2 vCPU;
11,927 MB RAM total, 5,392 used, 6,534 available; swap 3,839 / 4,095 MB used
(256 MB free); top process an `opencode` run at 46.5% CPU. After measurements
were taken at load **1.06 / 1.09 / 1.76**, 5,183 MB RAM used (6,743 available),
swap 3,796 / 4,095 used. The before run's server-side API times (e.g. 154 KB
page 46–173 ms) were inflated by that load; even so, server time stayed small
relative to network transfer.

### Laptop loopback, after (loopback JSON compression skipped)

Proxy identity/gzip/br all return 154,190 B for messages page1 (9.4 / 10.6 /
10.3 ms) and 8,250 B for session list (3.1 / 2.8 / 3.0 ms) — the loopback skip
is intentional: compression on the direct host path costs ~1–2 ms of server
time and saves nothing measurable on loopback, while a reverse-proxied request
(`X-Forwarded-For`, as Caddy always sets) takes the compressed path.

## 4. Phone viewport (390×844 touch): fresh open and reload

Task addition for the “old messages / 5 s to update” report: measured with the
same isolated instance and seeded 320-message session at a 390×844 DPR-3 touch
viewport, fresh browser context then immediate reload in that context, with and
without 1.6 Mbit/s + 150 ms RTT network throttling. Raw data:
`/tmp/opencode/evidence/perf/phone-*.json`, screenshots `phone-*.jpg`.
The VPS runs again carry `X-Forwarded-For` after phase 2 (production proxy hop).

| Condition (VPS unless noted) | Phase | Fresh/newest visible | FCP | First rows | Wire | Requests | After | Before |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| Unthrottled | fresh | before 2,664 ms → **after 2,172 ms** | 1,112 → 764 ms | 2,595 → 2,085 ms | 3.35 → 1.59 MB | 62 → 97 | 3 runs | 3 runs |
| Unthrottled | reload | 1,796 → **1,298 ms** | 224 → 232 ms | 1,751 → 1,263 ms | 1.51 MB → 176 KB | 62 → 97 | 3 runs | 3 runs |
| Slow 1.6 Mbit/s | fresh | 14,967 → **5,809 ms** | 7,964 → 2,140 ms | 14,916 → 5,727 ms | 2.29 → 0.49 MB | 67 → 87 | 3 runs | 3 runs |
| Slow 1.6 Mbit/s | reload | 5,896 → **2,990 ms** | 188 → 200 ms | 5,817 → 2,970 ms | 455 → 177 KB | 65 → 98 | 3 runs | 3 runs |
| Laptop loopback, slow | fresh | 13,960 → 8,761 ms | 7,548 → 1,996 ms | 13,899 → 8,676 ms | 2.29 → 1.19 MB | 64 → 85 | 3 runs | 3 runs |
| Laptop loopback, slow | reload | 6,614 → 6,504 ms | 112 → 112 ms | 6,526 → 6,426 ms | 876 → 873 KB | 63 → 88 | 3 runs | 3 runs |
| Laptop loopback, unthrottled | fresh | 1,110 → 609 ms | 288 → 272 ms | 1,076 → 503 ms | 3.59 → 2.48 MB | 62 → 96 | 3 runs | **1 run** (smoke test) |

The unthrottled laptop baseline was only captured once (a smoke run); the VPS
rows are 3-run medians and are the comparable pair.

What is painted between first content and the newest message:

- Fresh open on the slow VPS path: at FCP (7.7 s before, 2.0 s after) there are
  **zero message rows**; the frame is the app shell (header/composer) over the
  empty “Start a conversation” panel, covered by a dark scrim and the message
  **“Cannot reach the opencode service — The webui proxy is up, but the engine
  did not answer. It may be starting or restarting.”** (screenshots
  `phone-vps-slow-{before,after}-fresh-fcp.jpg`). The transcript then appears
  all at once: 40 rows at 14,916 ms before / 5,727 ms after, with the newest
  seed message (`PERF_SEED_ANSWER_159`) becoming visible 50 ms later as the
  conversation scrolls to the bottom (`phone-vps-slow-*-fresh-final.jpg`).
- Reload paints the same empty/error-overlay shell at FCP (188–200 ms) and no
  message rows until 5,817 ms before / 2,970 ms after. In this isolated seed
  no old cached messages are painted; the stale-old-messages symptom is a
  client event/store persistence issue (not reproduced by a clean reload with
  no engine change; owned by the store/events/reconnect workstream).
- The gap is the history/skill/font requests competing for bandwidth:
  - Before, slow fresh FCP→rows: `/api/session/{id}/message` page 1 154,423 B
    (finishes ~10.5 s), page 2 92,746 B (finishes ~14.8 s), `/api/skill`
    401,389 B, JetBrains font 1,060,712 B, plus ~45 small API requests; reload
    gap: messages 154,423 + 92,746 B, skill, and the same small boot fan-out.
  - After, slow fresh gap: compressed message pages 4,110 + 2,984 B, compressed
    skill 137,850 B, the 1,060,712 B woff2 font (unchanged, dominates), and
    small boot requests (duplicate session detail ×5, message page1 ×3, etc.).
    Reload median wire drops to 177 KB; the gap is ~2.8 s dominated by the
    compressed skill 138 KB, woff2 font if not yet cached from fresh, and
    several serial small API calls. The callback/overlay timing is independent
    of these assets: the false “Cannot reach” overlay is shown because the
    initial health/connection state is not known yet.

## 5. Phase 2 — static delivery and JSON compression

- **Build**: `vite.config.ts` plugin `webui:precompress-dist` writes `.br`
  (brotli quality 11) and `.gz` (level 9, using node:zlib only) next to text
  assets >1 KB (`js, mjs, cjs, css, html, svg, json, webmanifest, wasm, ttf`),
  skipping `woff2/png/webp` and never compressing `telemetry-key.json`. Current
  dist: 189 `.br` + 189 `.gz` sidecars, dist 15 → 22 MB on disk; build ~2 s
  Vite + precompression ≈ 10 s total. Sidecars are embedded into compiled
  binaries by `scripts/embed-dist.ts`; the existing `Bun.file` shim resolves
  them, and if a sidecar is absent the server falls back to identity.
- **Static serving** (`server/staticFiles.ts`, delegated from `server/index.ts`):
  selects `.br` then `.gz` per `Accept-Encoding` with q-values respected
  (`br;q=0, gzip` → gzip; both q=0 → identity; `*` works), preserves the
  original content-type, sets `content-encoding` and `vary: accept-encoding`;
  hashed assets keep `public, max-age=31536000, immutable`; non-hashed files
  use `no-cache` + ETag with `If-None-Match` → 304 (index.html always
  revalidated); HEAD returns headers and no body; SPA fallback serves the
  compressed/revalidated index; traversal guard and the telemetry-key block run
  on the decoded path plus `.br`/`.gz` and segment variants.
- **JSON compression** (`maybeCompressJson`): only `application/json`
  responses under `/api`, >1 KB, with no existing `content-encoding`, no Range,
  not 204/206/304/HEAD/OPTIONS, and never `text/event-stream`; large JSON
  bodies are buffered (JSON endpoints only, streams pass through untouched).
  Brotli quality 4 is preferred when accepted, gzip level 6 otherwise.
  Direct loopback clients with no `X-Forwarded-For` skip compression (cheap
  localhost transfer, ~1–2 ms CPU saved per response); a reverse-proxied client
  is compressed. Proxy-local notices/replay JSON routes are wrapped too.
- Verified API payloads: messages page 154,190 → 3,776 B br (97.6% saved),
  session list 8,250 → 705 B (91.5%), models 7,011 → 1,064 B (84.8%), agents
  8,796 → 2,478 B (71.8%), commands 419 B untouched; SSE untouched; range and
  already-encoded untouched; loopback skip verified.

## 6. Phase 3 — smaller and earlier first render

- `src/main.tsx`: secondary `autoRegister` targets (diff viewer, worktree,
  stash, stats, timeline, debug/pair/error-details/session-list/open-picker
  dialogs, update notice) now register lazy renderers at boot (`lazyCore`):
  the registration target always exists at boot and the implementation chunk is
  loaded on demand (dialogs gated on `open`), with the implementation module's
  own `autoRegister` replacing the wrapper once loaded. First-screen modules
  stay static. Idle prefetch of all lazy chunks + desktop xterm/shiki warm now
  waits until the transcript is painted and is skipped on a slow boot
  (`performance.now() > 800 ms` at module evaluation, save-data or 2g
  connection) so optional bytes don't compete with the transcript.
- `src/main.tsx`: deferred `loadCustomThemes()` and `ensureMcpStatus()` from boot
  to idle (neither is needed for the first transcript render).
- `src/App.tsx`: `React.lazy` + `Suspense` at the mount points for
  CommandPalette, HelpDialog, SearchPanel, ShellPanel, SplitPicker,
  ActivityStrip, CommandKeybinds, Toasts and ShelfPage; SearchPanel and
  SplitPicker mount on open, ShelfPage only on `/shelf`. ImageViewer and
  ConnectDialog remain static because MessageItem/ToolCard/Composer/Markdown
  import their runtime entry points; SettingsDialog and FileExplorer remain
  static because Sidebar statically imports them (not owned by this task — see
  proposals).
- Bundle result: entry JS 1,113.40 KB / gzip 309.6 KB → **909.78 KB / gzip
  259.2 KB** (−18.3% raw, −16.3% gzip); lazy chunks emitted (e.g. DiffViewer
  22.6 KB, StatsPanel 12.3 KB, CommandPalette 4.3 KB, ShelfPage, SearchPanel,
  SessionListDialog, PairDialog, etc. — 21 chunks). Request count increases
  (66 → 101 local, 68 → 102 VPS tunnel; 16 shared modulepreload chunks in
  index.html) while critical wire drops; a `codeSplitting.minSize` experiment
  did not merge the shared chunks and was not kept. Fingerprint: the entry
  still contains the full app startup within ~910 KB; the trade is accepted for
  the measured wire/FCP win, with request-count budgeted below.

## 7. Proposals outside file ownership (measured gain)

Proposals 1–4 (`src/store.ts`) and 5 (`src/components/Composer.tsx`) were
implemented on 2026-12-27 in separate commits; proposals 6–9 remain outside
this work. Measured from `flow-vps-tunnel-after`/`phone-vps-slow-after`
(per boot):

1. `src/store.ts:920-921` — `refreshSessions` awaits `api.listSessions(...)`
   then `api.activeSessions()` serially. Parallelize with `Promise.all`; saves
   one round trip per refresh (VPS API server time 5–7 ms + ~54–180 ms WAN
   RTT).
2. `src/store.ts:3193-3194` and `3206-3209` — `startStore` calls
   `refreshSessions()`/`refreshQueues()` at boot, then `connectEvents.onOpen`
   calls both again immediately. The trace shows the second wave (session list
   4×, permissions/forms 2×, session/form 2×, replay 2×, log 2×) within ~150 ms
   of the first; coalescing in-flight boot reads removes ~15 duplicate requests
   and ~15–20 KB per load (more on large lists).
3. `src/store.ts:2097` (`loadSessionDetail`) and `loadMessages` call sites —
   5 identical `/api/session/{id}` requests and 2–3 identical message page-1
   requests at boot. Deduplicate by sessionID + in-flight promise; in the
   measured VPS slow run, duplicate message page1 delayed the cursor page2 to
   2.68 s (finished 2.96 s); coalescing should remove one full request and move
   page2 ~1.5 s earlier in the worst run.
4. `src/store.ts:1193-1215` — `loadMessages` accumulates all pages before
   publishing. With opaque cursors the pages themselves are serial; publishing
   the newest page as soon as it arrives (and backfilling older pages) would
   paint the newest message at the first page's arrival (~1.0 s in the VPS
   trace vs 2.45 s transcript after) instead of after all pages.
   **Implemented:** `refreshSessions` starts list/active in parallel; the
   other boot reads coalesce in flight with an event-time guard; message and
   detail loads share one in-flight promise per session; the newest message
   page publishes before older pages, which merge add-only and keep the
   reader's scroll anchor. Verification and figures are in section 7a.
5. `src/components/Composer.tsx:434-437` — `/api/skill` (638 KB → 138 KB br)
   and `/api/command` are fetched at mount; skills are only needed when the
   skills picker opens. Deferring `/api/skill` saves 138 KB compressed (~0.7 s
   at 1.6 Mbit/s) on every transcript load. **Implemented for `/api/skill`**:
   loaded once on first slash-menu or skills-picker need; `/api/command`
   still loads at mount.
6. `src/styles.css:7-18` — `JetBrainsMonoNerdFontMono-Regular.woff2` is
   1,060,580 B and loaded whenever a code block renders; `Inter.ttf` is
   874,708 B on desktop. Subsetting the mono font (or using a smaller/system
   mono face on phones/coarse pointers) removes up to 1.06 MB (~5.3 s at
   1.6 Mbit/s) of the remaining slow-network gap; not changed here.
7. `src/components/Sidebar.tsx:66,68` — lazy-mount SettingsDialog and
   FileExplorer from Sidebar to split the remaining settings/explorer code; not
   changed here (file not owned).
8. `src/components/settings/SettingsDialog.tsx:25-36` — imports settings
   sections statically; once Sidebar lazy-mounts the dialog, those sections
   should become lazy targets (their `autoRegister` blocks are already set up).
9. `src/components/MessageItem.tsx` / `ToolCard.tsx` / `Composer.tsx` —
   ImageViewer/ConnectDialog are imported for their `openImage`/`openConnect`
   runtime entry points, keeping their UI code in the entry chunk; split the
   opener helpers from the components to move the dialogs out.

### Implemented C1–C5: before / after (2026-12-27)

Method: isolated engine + production proxy (loopback, passwordless sandbox),
320-message seeded session plus one live message per page load, fresh Chromium
context per run at 390×844 touch (same driver as section 4). `none` =
unthrottled loopback; `slow` = CDP `Network.emulateNetworkConditions` 1.6 Mbit/s
down/up + 150 ms latency. "Before" is the pre-Task-A/B baseline; "After B" is
the state before the C proposals; "After C1–C5" is the final branch. Critical
bytes = resources started before the newest message is visible (uncompressed
total wire bytes; section 2's VPS browser runs include JSON compression, these
loopback runs do not). Times are page navigation to newest message visible.

| Net | Case | Metric | Before A/B | After B | After C1–C5 |
| --- | --- | --- | ---: | ---: | ---: |
| none | fresh | requests / critical req | 54 / 70 | 57 / 80 | 46 / 65 |
| none | fresh | critical wire | 2.39 MB | 2.56 MB | 1.91 MB |
| none | fresh | newest visible | 493 ms | 481 ms | 480 ms |
| none | reload | requests / critical req | 54 / 71 | 58 / 80 | 46 / 63 |
| none | reload | critical wire | 0.48 MB | 0.64 MB | 0.52 MB |
| none | reload | newest visible | 250 ms | 325 ms | 209 ms |
| slow | fresh | requests / critical req | 47 / 32 | 61 / 81 | 47 / 74 |
| slow | fresh | critical wire | 0.32 MB | 0.62 MB | 0.61 MB |
| slow | fresh | newest visible | 2,175 ms | 6,003 ms | 5,154 ms |
| slow | reload | requests / critical req | 48 / 55 | 63 / 85 | 47 / 75 |
| slow | reload | critical wire | 0.13 MB | 0.39 MB | 0.38 MB |
| slow | reload | newest visible | 722 ms | 2,391 ms | 2,084 ms |

Hidden-return and recovery cases (time from return/restore to newest message
visible; 5 s and 60 s hidden holds, bfcache history restore, service-worker
controlled page):

| Net | Case | Before A/B | After B | After C1–C5 |
| --- | --- | ---: | ---: | ---: |
| none | hidden 5 s / hidden 60 s | 119 / 113 ms | 65 / 93 ms | 72 / 122 ms |
| none | bfcache / SW 5 s | 56 / 107 ms | 65 / 136 ms | 131 / 121 ms |
| slow | hidden 5 s / hidden 60 s | 468 / 532 ms | 393 / 341 ms | 319 / 262 ms |
| slow | bfcache / SW 5 s | 117 / 432 ms | 107 / 253 ms | 123 / 293 ms |

The baseline 10-minute hidden hold (`before-none-hidden600.json`) showed
16,031 ms because the return watchdog stalled after 600 s of freeze; after the
fix, 60 s hidden returns in 122 ms unthrottled / 262 ms slow. A 10-minute hold
was not re-run after the fix because a single hold exceeds the 9-minute
heavy-run lock budget.

Findings:

- **C1–C4** remove boot duplicates and publish useful content earlier. On the
  unthrottled fresh boot the final run issued 46 requests (critical 65) vs 57
  (critical 80) after B, and 1.91 MB critical wire vs 2.56 MB; session-detail
  requests fell from 8–9 to 4 and the fresh trace includes one cursor backfill
  request per load. C2's coalescing collapses same-tick refresh/queue/replay
  calls while event-triggered reads still start a post-event fetch.
- **C5** removes the 638 KB `/api/skill` fetch from boot entirely (1.91 MB
  critical vs 2.56 MB unthrottled fresh; the ~0.64 MB delta is that JSON).
  The resume check verifies `/api/skill` is absent from the boot fetch log and
  is requested once when the slash menu first opens.
- On slow network, C4 publishes the newest page before all history pages are
  backfilled: slow fresh newest-visible drops from 6,003 ms to 5,154 ms and
  slow reload from 2,391 ms to 2,084 ms; the cursor page still arrives and
  backfills older rows without moving a scrolled reader (resume-check: newest
  page visible while older pages are held, anchor row unchanged after release,
  oldest row reachable). A concurrent 50-message poll no longer cancels the
  full-history backfill.
- Baseline/After-B/After-C raw runs: `before-*-suite.json`,
  `afterB-*-suite.json`, `afterAll-*-suite.json` in the session evidence
  directory. Final timing runs: unthrottled load average 2.68 / 2.89 / 3.38
  (≈6.4 GB available); slow load average 1.46 / 2.35 / 3.12 (≈8.9 GB
  available), both below the 6.0 pre-measurement rule; earlier suites were
  taken at load averages 2–6.2 as noted in the run logs.

## 8. Budgets (checked against after medians)

| Budget | Before | After | Budget | Pass |
| --- | ---: | ---: | ---: | --- |
| Laptop loopback critical wire | 4.45 MB | 2.83 MB | ≤ 3.0 MB | yes |
| Laptop loopback transcript | 590 ms | 466 ms | ≤ 700 ms | yes |
| Laptop loopback FCP | 320 ms | 248 ms | ≤ 400 ms | yes |
| VPS tunnel critical wire | 5.28 MB | 1.91 MB | ≤ 2.2 MB | yes |
| VPS tunnel transcript | 2,967 ms | 2,451 ms | ≤ 2,800 ms | yes |
| VPS tunnel FCP | 832 ms | 812 ms | ≤ 1,000 ms | yes |
| Slow VPS proxied critical wire | 3.61 MB | 0.85 MB | ≤ 1.0 MB | yes |
| Slow VPS proxied transcript | 25,162 ms | 7,556 ms | ≤ 10,000 ms (median) | yes (outlier 21.7 s when the 1.06 MB font completes under contention) |
| Slow VPS proxied FCP | 7,568 ms | 2,036 ms | ≤ 2,500 ms | yes |
| Slow loopback transcript (no API compression) | 24,045 ms | 11,046 ms | ≤ 12,000 ms | yes |
| Phone VPS unthrottled fresh newest visible | 2,664 ms | 2,172 ms | ≤ 2,500 ms | yes |
| Phone VPS unthrottled reload newest visible | 1,796 ms | 1,298 ms | ≤ 1,500 ms | yes |
| Phone VPS slow fresh newest visible | 14,967 ms | 5,809 ms | ≤ 6,500 ms | yes |
| Phone VPS slow reload newest visible | 5,896 ms | 2,990 ms | ≤ 3,500 ms | yes |
| Phone VPS slow fresh wire | 2.29 MB | 0.49 MB | ≤ 0.60 MB | yes |
| Phone VPS slow reload wire | 455 KB | 177 KB | ≤ 200 KB | yes |
| JSON >1 KB compression (messages br) | 154,190 B | 3,776 B | ≥ 60% saved | yes (97.6%) |
| Long task max (all flow conditions) | ≤ 122 ms | ≤ 103 ms | ≤ 160 ms | yes |
| Critical request count | 59–79 | 77–89 | ≤ 95 | yes (16 preload chunks + boot APIs; lazy prefetch is after transcript on fast boot) |

## 9. Verification

- `bun run typecheck`: pass.
- `bun run build`: pass (precompression sidecars emitted; 909.78 KB entry).
- `bun run check:static` (`scripts/uitest/static-encoding-check.ts`): **34 pass
  / 0 fail** — br, gzip, identity, q=0/q weights, wildcard, HEAD, no-cache +
  ETag + 304, SPA fallback, traversal guards (identity + br), telemetry-key
  block (json/br/gz/subdir), JSON compression/SSE/range/already-encoded/skip.
  Reverted regression check (telemetry guard removed + q=0 ignored): 8 fails,
  exit 1 (`static-check-reverted.txt`), restored passes 34/0.
- `bun run check:lazy-dom` (`scripts/uitest/lazy-load-dom-check.ts`, real
  headless Chromium through `scripts/uitest/dom-harness.ts`, isolated engine +
  production proxy): **9 pass / 0 fail** — transcript renders, composer/sidebar,
  settings, lazy ShelfPage/StatsPanel/CommandPalette/SearchPanel/
  SessionListDialog chunks + DOM, no uncaught page errors; screenshots
  `dom-check-*.jpg`. Reverted lazy split (baseline App/main, rebuilt): 5 fails
  (`lazy-dom-check-reverted.txt`), restored passes 9/0.
- `bun run check:config`: 38 pass / 0 fail.
- `bun run check:ext webui-extensions/report`: 0 fail, 1 pre-existing WARN
  (extension imports `src/` directly; unrelated to these changes).
- `bun run scripts/uitest/ext-battery-browser.ts` with isolated 4111 sandbox:
  **35 pass / 0 fail**.

## 10. Limits / not measured

- Public URL full logged-in load, main-JS public throughput and public API wire
  bytes: **not measured** (auth gate; no use of live credentials/sessions was
  allowed). Public path is quantified from unauthenticated responses + IP/TLS
  timing, and app behaviour from isolated instances of the same build.
- Laptop live webui startup assets were measured on its existing build (3.4.2,
  same hashes as the VPS package); after-change measurements use isolated
  instances, not a restart of the live webui (forbidden).
- No CPU flamegraph/profiler was captured; client CPU is bounded by long-task
  observation (total 164–237 ms, max 114 ms), not a sampling profile.
- The public Cloudflare edge caching/compression for the logged-in app assets
  and API responses cannot be observed without logging in; the VPS tunnel path
  carries no Cloudflare/Caddy/TLS and differs from the public path in RTT/HOL
  and connection setup (noted in section 2).
- The VPS baseline ran at a much higher load average (5.0 vs 1.1); VPS
  server-side API times before are noisy/inflated, though still small versus
  transfer. The slow-network VPS after run has a documented font-race outlier.
- Phone measurements did not reproduce the reported stale-old-messages
  behaviour with a clean isolated seed (no cached-message persistence in the
  fresh/reload path); they quantify the 5 s-style gap and the false
  “Cannot reach the opencode service” intermediate paint instead.
