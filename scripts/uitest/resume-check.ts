#!/usr/bin/env bun
/**
 * Resume/fresh-open regression check (Task B):
 * - fresh open + reload show a loading state, keep the composer draft, never
 *   present an older local snapshot as current
 * - loading failure shows an error + retry (not old content), retry recovers
 * - hidden-page return (frozen lifecycle, dropped sockets) and bfcache restore
 *   reconnect the stream and refetch mounted messages/session list/queues/replay
 *   in parallel at once; content stays, scrolled-up position keeps, newest
 *   message arrives without reloading
 * - with a service worker controlling the page the same return path works
 * - an older message response never overwrites a newer one
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectPage, Cdp, launchChrome, freePort, sleep } from "./dom-harness";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = join(tmpdir(), "opencode", `resume-check-${process.pid}-${Date.now()}`);
const dirs = {
  config: join(SCRATCH, "config"),
  state: join(SCRATCH, "state"),
  data: join(SCRATCH, "data"),
  cwd: join(SCRATCH, "cwd"),
  extensions: join(SCRATCH, "extensions"),
};
for (const d of [join(dirs.config, "opencode"), join(dirs.state, "opencode"), dirs.data, dirs.cwd, dirs.extensions]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}

// ---- tiny scripted OpenAI-compatible stub model (isolated loopback) ------
const encoder = new TextEncoder();
let stubSeq = 0;
const stub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "stub/echo", object: "model" }] });
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return new Response("not found", { status: 404 });
    }
    const body = (await req.json().catch(() => ({}))) as { messages?: unknown[]; model?: string; tools?: unknown[] };
    const messages = Array.isArray(body.messages) ? body.messages : [];
    let lastUser = "";
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { role?: string; content?: unknown };
      if (m?.role !== "user") continue;
      if (typeof m.content === "string") lastUser = m.content;
      else if (Array.isArray(m.content)) {
        lastUser = m.content
          .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
          .join("");
      }
      break;
    }
    const match = lastUser.match(/RESUME_LIVE_USER_(\d+)/);
    const idx = match ? match[1] : String(++stubSeq);
    const marker = match ? `RESUME_LIVE_ANSWER_${idx}` : "RESUME_STUB_AUX";
    const model = typeof body.model === "string" ? body.model : "stub/echo";
    const id = `chatcmpl-stub-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (obj: unknown) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
          } catch {
            /* closed */
          }
        };
        const chunk = (content: string, finish: string | null = null) =>
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
          });
        chunk(marker);
        chunk("");
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    });
  },
});
const stubUrl = `http://127.0.0.1:${stub.port}/v1`;
writeFileSync(
  join(dirs.config, "opencode", "opencode.jsonc"),
  JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    plugin: [],
    model: "stub/echo",
    provider: {
      stub: {
        name: "Resume Check Stub",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: stubUrl, apiKey: "stub-key" },
        models: { echo: { name: "Stub Echo", limit: { context: 128000, output: 8192 }, options: {} } },
      },
    },
  }),
);

let engineProc: ReturnType<typeof Bun.spawn> | null = null;
let proxyProc: ReturnType<typeof Bun.spawn> | null = null;
let chrome: ReturnType<typeof launchChrome> | null = null;
let cdp: Cdp | null = null;
let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? " — " + detail : ""}`);
  }
}

const baseEnv = { ...(process.env as Record<string, string>) };
for (const k of Object.keys(baseEnv)) if (k.startsWith("WEBUI_")) delete baseEnv[k];
Object.assign(baseEnv, {
  XDG_CONFIG_HOME: dirs.config,
  XDG_STATE_HOME: dirs.state,
  XDG_DATA_HOME: dirs.data,
});
const enginePort = freePort();
const proxyPort = freePort();
const proxyUrl = `http://127.0.0.1:${proxyPort}`;
const sid = "ses_resumecheck0000000001";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function killProc(proc: ReturnType<typeof Bun.spawn> | null): Promise<void> {
  if (!proc) return;
  const pid = proc.pid;
  try {
    proc.kill("SIGTERM");
  } catch {}
  for (let i = 0; i < 50 && pidAlive(pid); i++) await sleep(100);
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

const ev = async (expr: string): Promise<unknown> => cdp!.evaluate(expr);
const evJson = async <T = Record<string, unknown>>(expr: string): Promise<T> =>
  JSON.parse(String(await ev(expr))) as T;
async function waitExpr(expr: string, timeoutMs = 15000, intervalMs = 120): Promise<boolean> {
  return (await cdp!.waitFor(expr, { timeoutMs, intervalMs })).ok;
}

const INIT = `(() => {
  const rc = window.__rc = {
    failMessages: false,
    delayMessageMs: 0,
    holdNextMessage: false,
    heldCaptured: false,
    releaseHeldMessage: null,
    messageRequests: 0,
    messageResponses: 0,
    olderMessageRequests: 0,
    olderMessageResponses: 0,
    holdOlderMessage: false,
    olderHeld: false,
    olderResolvers: [],
    holdEventOpenMs: 0,
    anchorQueries: 0,
    fetchLog: [],
    events: [],
    active: new Set(),
  };
  const origQS = Element.prototype.querySelector;
  Element.prototype.querySelector = function(selector) {
    try {
      if (typeof selector === "string" && selector.startsWith("[data-oc-transcript] [data-message-id=")) rc.anchorQueries++;
    } catch {}
    return origQS.call(this, selector);
  };
  window.__rcDropSockets = () => {
    let n = 0;
    for (const rec of [...rc.active]) { try { rec.c.abort(); n++; } catch {} }
    rc.active.clear();
    return n;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const origFetch = window.fetch;
  window.fetch = function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || "GET";
    const isMessages = method === "GET" && /\\/api\\/session\\/[^/]+\\/message\\?limit=200&order=desc/.test(url);
    const isOlderMessages = method === "GET" && /\\/api\\/session\\/[^/]+\\/message\\?/.test(url) && /[?&]cursor=/.test(url);
    const entry = { url, method, wall: Date.now(), t: Math.round(performance.now()) };
    rc.fetchLog.push(entry);
    if (rc.fetchLog.length > 1200) rc.fetchLog.splice(0, 400);
    if (isMessages) rc.messageRequests++;
    if (isOlderMessages) rc.olderMessageRequests++;
    const c = new AbortController();
    if (init && init.signal) {
      if (init.signal.aborted) c.abort();
      else init.signal.addEventListener("abort", () => { try { c.abort(); } catch {} }, { once: true });
    }
    const nextInit = Object.assign({}, init || {}, { signal: c.signal });
    const rec = { c, url };
    if (url.includes("/api/event") || isMessages) rc.active.add(rec);
    const run = async () => {
      try {
        if (url.includes("/api/event") && rc.holdEventOpenMs > 0) {
          const holdMs = rc.holdEventOpenMs;
          rc.holdEventOpenMs = 0;
          await sleep(holdMs);
        }
        if (isMessages) {
          if (rc.failMessages) {
            return new Response(JSON.stringify({ error: "simulated offline" }), {
              status: 502, headers: { "content-type": "application/json" },
            });
          }
          if (rc.delayMessageMs > 0) await sleep(rc.delayMessageMs);
          if (rc.holdNextMessage) {
            rc.holdNextMessage = false;
            const res = await origFetch.call(window, input, nextInit);
            rc.heldCaptured = true;
            await new Promise((resolve) => { rc.releaseHeldMessage = resolve; });
            return res;
          }
        }
        if (isOlderMessages && rc.holdOlderMessage) {
          rc.olderHeld = true;
          await new Promise((resolve) => { rc.olderResolvers.push(resolve); });
        }
        return await origFetch.call(window, input, nextInit);
      } finally {
        if (!url.includes("/api/event") && !isMessages && !isOlderMessages) rc.active.delete(rec);
        if (isMessages) {
          rc.messageResponses++;
          rc.active.delete(rec);
        }
        if (isOlderMessages) {
          rc.olderMessageResponses++;
          rc.active.delete(rec);
        }
      }
    };
    return run();
  };
  document.addEventListener("visibilitychange", () => rc.events.push({ wall: Date.now(), ev: "visibility:" + document.visibilityState }));
  window.addEventListener("online", () => rc.events.push({ wall: Date.now(), ev: "online" }));
  window.addEventListener("online", () => rc.events.push({ wall: Date.now(), ev: "online" }));
  window.addEventListener("pageshow", (e) => rc.events.push({ wall: Date.now(), ev: "pageshow:" + e.persisted }));
  window.addEventListener("pagehide", (e) => rc.events.push({ wall: Date.now(), ev: "pagehide:" + e.persisted }));
})();`;

async function snap() {
  return evJson<{
    rows: number;
    marker: string | null;
    markerVisible: boolean;
    loading: boolean;
    error: string | null;
    composer: string;
    scrollTop: number | null;
    strip: boolean;
  }>(`(() => {
    const rows = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")];
    let marker = null, row = null;
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 8); i--) {
      const m = (rows[i].innerText || "").match(/RESUME_(?:SEED|LIVE)_ANSWER_\\d+/g);
      if (m) { marker = m[m.length - 1]; row = rows[i]; break; }
    }
    let markerVisible = false;
    if (row) {
      const r = row.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight) markerVisible = true;
      if (!markerVisible) {
        for (const k of row.querySelectorAll("*")) {
          const kr = k.getBoundingClientRect();
          if (kr.width > 0 && kr.height > 0 && kr.bottom > 0 && kr.top < innerHeight) { markerVisible = true; break; }
        }
      }
    }
    const err = document.querySelector("[data-oc-messages-error]");
    const scroller = document.querySelector('[data-slot="message-scroller-viewport"]');
    const ta = document.querySelector("[data-oc-composer-input]");
    return JSON.stringify({
      rows: rows.length,
      marker,
      markerVisible,
      loading: !!document.querySelector("[data-oc-messages-loading]"),
      error: err ? (err.innerText || "").replace(/\\s+/g, " ").trim() : null,
      composer: ta ? ta.value : "",
      scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
      strip: !!document.querySelector("[data-oc-reconnect]"),
    });
  })()`);
}

async function waitMarker(expected: string, timeoutMs = 12000, visible = true): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const s = await snap();
      if (s.marker === expected && (!visible || s.markerVisible) && s.rows > 0) return true;
    } catch {}
    await sleep(120);
  }
  return false;
}

async function scrollToBottom(): Promise<void> {
  await ev(`(() => {
    const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
    if (vp) {
      vp.scrollTop = vp.scrollHeight;
      vp.dispatchEvent(new Event("scroll", { bubbles: true }));
    }
    return true;
  })()`);
  await sleep(250);
}

async function reachMarkerBottom(expected: string, timeoutMs = 8000): Promise<boolean> {
  if (await waitMarker(expected, 1500, false)) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await scrollToBottom();
    if (await waitMarker(expected, 600, false)) return true;
  }
  return false;
}

let liveSeq = 0;
async function addLiveMessage(): Promise<{ idx: number; expected: string; userText: string }> {
  const idx = liveSeq++;
  const pad = String(idx).padStart(3, "0");
  const userText = `RESUME_LIVE_USER_${pad}`;
  const expected = `RESUME_LIVE_ANSWER_${pad}`;
  const res = await fetch(`${proxyUrl}/api/session/${sid}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: userText }),
  });
  if (!res.ok) throw new Error(`prompt failed: ${res.status} ${await res.text()}`);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await fetch(`${proxyUrl}/api/session/${sid}/message?limit=6&order=desc`);
    const j = (await r.json().catch(() => ({}))) as { data?: Array<{ type?: string }> };
    if ((j.data ?? []).some((m) => m.type === "assistant" && JSON.stringify(m).includes(expected))) {
      await sleep(200);
      return { idx, expected, userText };
    }
    await sleep(120);
  }
  throw new Error(`live message did not persist: ${expected}`);
}

async function addConfigScript(code: string): Promise<string> {
  const r = (await cdp!.call("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => { const rc = window.__rc; if (!rc) return; ${code} })();`,
  })) as { identifier: string };
  return r.identifier;
}
async function removeConfigScript(id: string): Promise<void> {
  await cdp!.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: id }).catch(() => {});
}

async function waitSwController(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ok = await waitExpr(`!!(navigator.serviceWorker && navigator.serviceWorker.controller)`, 6000);
    if (ok) return true;
    await ev(`location.reload()`);
    await sleep(500);
    await waitExpr(`!!document.querySelector("[data-oc-composer-input]")`, 10000);
  }
  return false;
}

try {
  const engineBin = process.env.OPENCODE_ENGINE_BIN ?? Bun.which("opencode2");
  if (!engineBin || !existsSync(engineBin)) throw new Error("opencode2 engine binary not found");
  engineProc = Bun.spawn(
    [engineBin, "serve", "--hostname", "127.0.0.1", "--port", String(enginePort), "--service"],
    { cwd: dirs.cwd, env: baseEnv, stdio: ["ignore", "ignore", "ignore"] },
  );
  const serviceFile = join(dirs.state, "opencode", "service.json");
  let service: { url: string; password?: string; pid?: number } | null = null;
  for (let i = 0; i < 240; i++) {
    try {
      const info = JSON.parse(readFileSync(serviceFile, "utf8")) as { url: string; password?: string; pid?: number };
      if (info.url && info.pid === engineProc.pid) {
        service = info;
        break;
      }
    } catch {}
    await sleep(100);
  }
  if (!service) throw new Error("isolated engine did not register service.json");
  proxyProc = Bun.spawn([process.execPath, "run", join(ROOT, "server", "index.ts")], {
    cwd: ROOT,
    env: {
      ...baseEnv,
      NODE_ENV: "production",
      WEBUI_SANDBOX: "1",
      WEBUI_HOST: "127.0.0.1",
      WEBUI_PROXY_PORT: String(proxyPort),
      WEBUI_NO_SETUP: "1",
      WEBUI_EXTENSION_DIR: dirs.extensions,
      WEBUI_ENGINE_URL: service.url,
      WEBUI_ENGINE_PASSWORD: service.password ?? "",
      WEBUI_TELEMETRY: "0",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`${proxyUrl}/api/webui/config`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) break;
    } catch {}
    await sleep(100);
  }

  // Seed 320 messages (160 user/assistant pairs) on the stub model.
  const now = Date.now() - 320 * 60_000;
  let t = now;
  const pad12 = (n: number) => String(n).padStart(12, "0");
  const messages: Record<string, unknown>[] = [];
  for (let i = 0; i < 160; i++) {
    messages.push({
      id: `msg_res_u${pad12(i)}`,
      time: { created: (t += 1000) },
      type: "user",
      text: `RESUME_SEED_USER_${String(i).padStart(3, "0")} — a long session message about connection resume behaviour and payload size.`,
    });
    const created = (t += 1000);
    messages.push({
      id: `msg_res_a${pad12(i)}`,
      time: { created, completed: created + 500 },
      type: "assistant",
      agent: "build",
      model: { id: "echo", providerID: "stub" },
      content: [
        {
          type: "text",
          text:
            `RESUME_SEED_ANSWER_${String(i).padStart(3, "0")} — resume payload check.\n\n` +
            "The transcript must refresh on return without presenting stale messages as current, while keeping a scrolled-up reader's position. " +
            "```ts\nconst resumed = true;\n```\n" +
            "| item | bytes |\n| --- | ---: |\n| messages | 150000 |\n".repeat(2),
        },
      ],
    });
  }
  const seeded = await fetch(`${proxyUrl}/api/experimental/session/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      info: {
        id: sid,
        projectID: "proj_resumecheck",
        title: "Resume check — long session",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        model: { id: "echo", providerID: "stub" },
        time: { created: now, updated: now + 320 * 60_000 },
        location: { directory: dirs.cwd },
      },
      messages,
      location: { directory: dirs.cwd },
    }),
  });
  if (!seeded.ok) throw new Error(`seed import failed: ${seeded.status} ${await seeded.text()}`);

  chrome = launchChrome({ debugPort: freePort(), windowSize: "1280,900" });
  cdp = new Cdp(await connectPage(chrome.debugPort));
  await cdp.open();
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Network.enable");
  await cdp.call("Log.enable");
  await cdp.call("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844,
  });
  await cdp.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: INIT });
  const sessionUrl = `${proxyUrl}/session/${sid}`;

  // Seed a draft + a stale local live snapshot for the fresh-open checks.
  await cdp.call("Page.navigate", { url: `${proxyUrl}/` });
  await waitExpr(`!!document.querySelector("[data-oc-composer-input]")`, 15000);
  await ev(`(() => {
    localStorage.setItem("webui.drafts", JSON.stringify({ ${JSON.stringify(sid)}: { text: "draft survives fresh load", at: Date.now() } }));
    const stale = [{ id: "msg_stale_local_1", sessionID: ${JSON.stringify(sid)}, agent: "build", model: { id: "echo", providerID: "stub" },
      started: Date.now() - 120000, completed: undefined,
      content: [{ type: "text", ordinal: 0, text: "RESUME_STALE_LOCAL_SNAPSHOT" }] }];
    localStorage.setItem("webui.live." + ${JSON.stringify(sid)}, JSON.stringify(stale));
    return true;
  })()`);

  // ---- 1. fresh open: loading state, draft available, no stale snapshot ---
  let cfg = await addConfigScript("rc.delayMessageMs = 1200;");
  await cdp.call("Page.navigate", { url: sessionUrl });
  const loadingSeen = await waitExpr(`!!document.querySelector("[data-oc-messages-loading]")`, 5000);
  const duringLoad = await snap();
  const draftDuringLoad = duringLoad.composer;
  const staleHiddenDuringLoad = !(await ev(`document.body.innerText.includes("RESUME_STALE_LOCAL_SNAPSHOT")`));
  check("fresh open shows loading state before messages arrive", loadingSeen && duringLoad.rows === 0, JSON.stringify(duringLoad));
  check("fresh open keeps composer draft during loading", draftDuringLoad === "draft survives fresh load", draftDuringLoad);
  check("fresh open does not present stale local snapshot while loading", staleHiddenDuringLoad);
  await removeConfigScript(cfg);
  const freshLoaded = await waitMarker("RESUME_SEED_ANSWER_159", 15000, false);
  const staleGone = !(await ev(`document.body.innerText.includes("RESUME_STALE_LOCAL_SNAPSHOT")`));
  const freshSnap = await snap();
  check("fresh open shows current messages after load", freshLoaded && !freshSnap.loading && freshSnap.rows > 0, JSON.stringify(freshSnap));
  check("fresh open never shows the stale local snapshot as current", staleGone);
  check("fresh open draft survives load", (await ev(`document.querySelector("[data-oc-composer-input]").value`)) === "draft survives fresh load");
  {
    const skillCount = async () =>
      (await evJson<{ count: number }>(
        `JSON.stringify({ count: window.__rc.fetchLog.filter((f) => f.url.includes("/api/skill")).length })`,
      )).count;
    check("boot does not fetch the skill catalog", (await skillCount()) === 0, `count=${await skillCount()}`);
    await ev(`(() => {
      const ta = document.querySelector("[data-oc-composer-input]");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, "/");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    const skillsLoaded = await waitExpr(
      `window.__rc.fetchLog.filter((f) => f.url.includes("/api/skill")).length === 1`,
      6000,
    );
    check("skills load on first slash-menu need", skillsLoaded, `count=${await skillCount()}`);
    await ev(`(() => {
      const ta = document.querySelector("[data-oc-composer-input]");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, "draft survives fresh load");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await sleep(100);
  }

  // ---- 2. loading failure -> error + retry (not old content) ------------
  cfg = await addConfigScript("rc.failMessages = true;");
  await cdp.call("Page.navigate", { url: sessionUrl });
  const errSeen = await waitExpr(`!!document.querySelector("[data-oc-messages-error]")`, 8000);
  const errSnap = await snap();
  check("loading failure shows an error state (not content)", errSeen && errSnap.rows === 0 && !errSnap.loading, JSON.stringify(errSnap));
  check("loading failure draft still available", errSnap.composer === "draft survives fresh load", errSnap.composer);
  const retryShown = await ev(`!!document.querySelector("[data-oc-messages-retry]")`);
  await removeConfigScript(cfg);
  await ev(`window.__rc.failMessages = false; document.querySelector("[data-oc-messages-retry]")?.click()`);
  const retried = await waitMarker("RESUME_SEED_ANSWER_159", 15000, false);
  check("Retry after failed load recovers current messages", !!retryShown && retried, JSON.stringify(await snap()));

  // ---- 3. reload: loading state + draft survives reload ------------------
  await ev(`(() => {
    const ta = document.querySelector("[data-oc-composer-input]");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "draft survives reload");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(120);
  cfg = await addConfigScript("rc.delayMessageMs = 900;");
  await cdp.call("Page.reload", { ignoreCache: false });
  const reloadLoading = await waitExpr(`!!document.querySelector("[data-oc-messages-loading]")`, 5000);
  const reloadSnap = await snap();
  await removeConfigScript(cfg);
  const reloadLoaded = await waitMarker("RESUME_SEED_ANSWER_159", 15000, false);
  check("reload shows loading state before current messages", reloadLoading && reloadSnap.rows === 0, JSON.stringify(reloadSnap));
  check("reload keeps composer draft during loading", reloadSnap.composer === "draft survives reload", reloadSnap.composer);
  check("reload loads current messages", reloadLoaded, JSON.stringify(await snap()));
  await ev(`(() => { const raw = JSON.parse(localStorage.getItem("webui.drafts") || "{}"); delete raw[${JSON.stringify(sid)}]; localStorage.setItem("webui.drafts", JSON.stringify(raw)); return true; })()`);

  // ---- 3b. steady-state scrolling does no transcript layout reads --------
  {
    // Let any older-page backfill finish first, then scroll within the loaded
    // transcript with no backfill pending: captureAnchor must not run.
    await waitExpr(`window.__rc.olderMessageResponses > 0`, 8000);
    await sleep(500);
    await ev(`(() => { const vp = document.querySelector('[data-slot="message-scroller-viewport"]'); if (vp) vp.scrollTop = Math.round(vp.scrollHeight * 0.55); return true; })()`);
    await sleep(150);
    await ev(`window.__rc.anchorQueries = 0`);
    for (let i = 0; i < 12; i++) {
      await ev(`(() => { const vp = document.querySelector('[data-slot="message-scroller-viewport"]'); if (!vp) return; vp.scrollTop = Math.round(vp.scrollHeight * ${0.45 + (i % 4) * 0.05}); vp.dispatchEvent(new Event("scroll", { bubbles: true })); return true; })()`);
      await sleep(35);
    }
    await sleep(150);
    const steadyAnchorQueries = Number(await ev(`window.__rc.anchorQueries`));
    check("point 9: steady-state scrolling does not capture anchors (no anchor layout reads)", steadyAnchorQueries === 0, `anchorQueries=${steadyAnchorQueries}`);
    await scrollToBottom();
  }

  // ---- 4. hidden return (frozen lifecycle, sockets dropped) --------------
  await sleep(400);
  await ev(`(() => {
    const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
    vp.scrollTop = Math.round(vp.scrollHeight * 0.3);
    window.__rc.persistTag = "no-reload";
    const row = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")].find((r) => {
      const b = r.getBoundingClientRect();
      return b.width > 0 && b.height > 0 && b.top >= 0 && b.bottom <= innerHeight;
    });
    window.__rc.taggedRow = row || null;
    window.__rc.taggedId = row ? row.getAttribute("data-message-id") : null;
    return true;
  })()`);
  await sleep(250);
  const beforeHidden = await snap();
  const tagIdBefore = String(await ev(`window.__rc.taggedId`));
  const tagNodeBefore = await ev(`(() => { const r = window.__rc.taggedRow; return r ? !!r.isConnected : false; })()`);
  // Hide: offline + drop SSE sockets + frozen page lifecycle.
  await cdp.call("Network.emulateNetworkConditions", {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: "none",
  });
  await sleep(60);
  await ev(`window.__rcDropSockets()`);
  await cdp.call("Page.setWebLifecycleState", { state: "frozen" });
  const live1 = await addLiveMessage();
  await sleep(5000);
  const returnAt = Date.now();
  await cdp.call("Network.emulateNetworkConditions", {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: "wifi",
  });
  await cdp.call("Page.setWebLifecycleState", { state: "active" });
  await cdp.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await sleep(700);
  const afterReturn = await snap();
  const log = await evJson<{ fetchLog: Array<{ url: string; wall: number; method?: string }> }>(
    `JSON.stringify({ fetchLog: window.__rc.fetchLog })`,
  );
  const after = log.fetchLog.filter((f) => f.wall >= returnAt - 30);
  const startedQuick = (needle: string) =>
    after.some((f) => f.url.includes(needle) && f.wall - returnAt < 600);
  const parallel =
    startedQuick("/api/event") &&
    startedQuick("/api/session?") &&
    startedQuick("/api/permission/request") &&
    startedQuick(`/api/session/${sid}/message?limit=200&order=desc`) &&
    startedQuick(`/api/webui/replay?sessionID=${sid}`);
  check(
    "hidden return: stream + session list + queues + mounted messages + replay start at once (parallel)",
    parallel,
    after.slice(0, 20).map((f) => `${f.wall - returnAt}ms ${f.url.replace(proxyUrl, "")}`).join("\n"),
  );
  check("hidden return: page did not reload", (await ev(`window.__rc.persistTag`)) === "no-reload");
  check(
    "hidden return: scrolled-up reader keeps position and existing rows",
    afterReturn.scrollTop !== null &&
      beforeHidden.scrollTop !== null &&
      Math.abs(afterReturn.scrollTop - beforeHidden.scrollTop) <= 3 &&
      tagNodeBefore === true &&
      tagIdBefore.length > 0,
    `scroll ${beforeHidden.scrollTop}->${afterReturn.scrollTop} tag=${tagIdBefore}`,
  );
  const hiddenLoaded = await reachMarkerBottom(live1.expected, 6000);
  check("hidden return: newest message arrives without reload", hiddenLoaded, JSON.stringify(await snap()));

  // ---- 5. bfcache restore ------------------------------------------------
  await scrollToBottom();
  await sleep(300);
  const historyEntries = (await cdp.call("Page.getNavigationHistory")) as {
    currentIndex: number;
    entries: Array<{ id: number; url: string }>;
  };
  const sessionEntryId = historyEntries.entries[historyEntries.currentIndex]!.id;
  await cdp.call("Page.navigate", { url: "about:blank" });
  await sleep(500);
  const live2 = await addLiveMessage();
  await sleep(300);
  const bfReturnAt = Date.now();
  await cdp.call("Page.navigateToHistoryEntry", { entryId: sessionEntryId });
  await sleep(400);
  const bfLoaded = await reachMarkerBottom(live2.expected, 8000);
  await sleep(300);
  const bfEvents = await evJson<{ events: Array<{ wall: number; ev: string }> }>(
    `JSON.stringify({ events: window.__rc.events })`,
  );
  const bfPersisted = bfEvents.events.some((e) => e.ev === "pageshow:true");
  const bfLog = await evJson<{ fetchLog: Array<{ url: string; wall: number }> }>(
    `JSON.stringify({ fetchLog: window.__rc.fetchLog })`,
  );
  const bfAfter = bfLog.fetchLog.filter((f) => f.wall >= bfReturnAt - 50);
  const bfQuick = (needle: string) => bfAfter.some((f) => f.url.includes(needle) && f.wall - bfReturnAt < 800);
  check("bfcache restore: pageshow persisted + newest message arrives", bfPersisted && bfLoaded, `persisted=${bfPersisted} loaded=${bfLoaded}`);
  check(
    "bfcache restore: recent stream kept + session list + queues + messages + replay refetched",
    !bfQuick("/api/event") &&
      bfQuick("/api/session?") &&
      bfQuick("/api/permission/request") &&
      bfQuick(`/api/session/${sid}/message?limit=200&order=desc`) &&
      bfQuick(`/api/webui/replay?sessionID=${sid}`),
    bfAfter.slice(0, 20).map((f) => `${f.wall - bfReturnAt}ms ${f.url.replace(proxyUrl, "")}`).join("\n"),
  );
  check("bfcache restore: same JS state (no reload)", (await ev(`window.__rc.persistTag`)) === "no-reload");

  // ---- 6. service worker controlling the page ---------------------------
  const swControlled = await waitSwController();
  await waitExpr(`document.querySelectorAll("[data-oc-transcript] [data-message-id]").length > 0`, 10000);
  if (swControlled) {
    await scrollToBottom();
    await cdp.call("Network.emulateNetworkConditions", {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0, connectionType: "none",
    });
    await sleep(60);
    await ev(`window.__rcDropSockets()`);
    await cdp.call("Page.setWebLifecycleState", { state: "frozen" });
    const live3 = await addLiveMessage();
    await sleep(1200);
    await cdp.call("Network.emulateNetworkConditions", {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: "wifi",
    });
    await cdp.call("Page.setWebLifecycleState", { state: "active" });
    await cdp.call("Emulation.setFocusEmulationEnabled", { enabled: true });
    await sleep(500);
    const swLoaded = await reachMarkerBottom(live3.expected, 8000);
    check("service worker control: return resumes and shows newest message", swLoaded, JSON.stringify(await snap()));
  } else {
    check("service worker control available", false, "navigator.serviceWorker.controller never became active");
  }

  // ---- 7. older response never overwrites a newer one -------------------
  await sleep(1200);
  await ev(`window.__rc.holdNextMessage = true;`);
  const seqAReturn = Date.now();
  await ev(`window.dispatchEvent(new Event("online"))`);
  const heldDeadline = Date.now() + 6000;
  while (Date.now() < heldDeadline && !(await ev(`window.__rc.heldCaptured === true`))) await sleep(100);
  const held = (await ev(`window.__rc.heldCaptured === true`)) as boolean;
  const live4 = await addLiveMessage();
  await sleep(1150);
  await ev(`window.dispatchEvent(new Event("online"))`);
  const newestApplied = await reachMarkerBottom(live4.expected, 8000);
  await ev(`window.__rc.releaseHeldMessage?.()`);
  await sleep(700);
  await scrollToBottom();
  const afterStale = await snap();
  check(
    "older message response never overwrites newer transcript state",
    held && newestApplied && afterStale.marker === live4.expected && afterStale.rows > 0,
    `held=${held} applied=${newestApplied} marker=${afterStale.marker} wanted=${live4.expected} seqA=${seqAReturn}`,
  );

  // ---- 7b. replay still fetched after a late stream open (within 2s) ---
  {
    await sleep(500);
    const dropAt = Date.now();
    await ev(`window.__rc.holdEventOpenMs = 900; window.__rcDropSockets();`);
    const openedRequest = await waitExpr(
      `window.__rc.fetchLog.some((f) => f.url.includes("/api/event") && f.wall >= ${dropAt})`,
      5000,
    );
    const requestLoggedAt = Date.now();
    const resumeAt = Date.now();
    await ev(`window.dispatchEvent(new Event("online"))`);
    await sleep(1_300);
    const replayLog = await evJson<{ fetchLog: Array<{ url: string; wall: number }> }>(
      `JSON.stringify({ fetchLog: window.__rc.fetchLog })`,
    );
    const replays = replayLog.fetchLog.filter(
      (f) => f.wall >= resumeAt - 10 && f.url.includes(`/api/webui/replay?sessionID=${sid}`),
    );
    check(
      "point 8: replay is fetched again when the stream opens after a resume (<2s window)",
      openedRequest && replays.length >= 2 && replays[1]!.wall - resumeAt >= 500 && replays[1]!.wall - resumeAt < 2_000,
      JSON.stringify({ openedRequest, resumeAt, requestLoggedAt, replays: replays.map((f) => ({ dt: f.wall - resumeAt, url: f.url.replace(proxyUrl, "") })) }),
    );
  }

  // ---- 8. newest page publishes first; older backfill keeps scroll ------
  {
    const holdScript = await cdp.call("Page.addScriptToEvaluateOnNewDocument", {
      source: "if (window.__rc) window.__rc.holdOlderMessage = true;",
    });
    try {
      await cdp.call("Page.navigate", { url: sessionUrl });
      await waitExpr(`!!window.__rc`, 8000);
      // Newest page is published while the older cursor page is still held.
      const newestVisible = await waitExpr(
        `(() => {
          const rows = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")];
          return rows.some((r) => (r.innerText || "").includes("RESUME_SEED_ANSWER_159"));
        })()`,
        12000,
      );
      await sleep(300);
      const state = await evJson<{
        olderHeld: boolean;
        olderResponses: number;
        olderRequests: number;
        loading: boolean;
      }>(`JSON.stringify({
        olderHeld: !!(window.__rc && window.__rc.olderHeld),
        olderResponses: window.__rc ? window.__rc.olderMessageResponses : -1,
        olderRequests: window.__rc ? window.__rc.olderMessageRequests : -1,
        loading: !!document.querySelector("[data-oc-messages-loading]"),
      })`);
      check(
        "newest page shows before older history pages arrive",
        newestVisible && state.olderHeld && state.olderResponses === 0 && state.olderRequests > 0 && !state.loading,
        JSON.stringify(state),
      );

      // Scroll to the top of the newest page (reader not at the bottom), so
      // the backfill prepends older rows above the mounted window.
      for (let i = 0; i < 10; i++) {
        const atNewestTop = await ev(`(() => {
          const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
          if (!vp) return false;
          vp.scrollTop = 0;
          vp.dispatchEvent(new Event("scroll", { bubbles: true }));
          const rows = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")];
          return rows.some((r) => (r.innerText || "").includes("RESUME_SEED_USER_060")) && vp.scrollTop < 4;
        })()`);
        await sleep(200);
        if (atNewestTop && i >= 2) break;
      }
      const anchorBefore = await evJson<{ id: string; top: number; rectTop: number } | null>(
        `(() => {
          const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
          if (!vp) return null;
          const vr = vp.getBoundingClientRect();
          for (const r of document.querySelectorAll("[data-oc-transcript] [data-message-id]")) {
            const rr = r.getBoundingClientRect();
            if (rr.bottom > vr.top && rr.top < vr.bottom) {
              return JSON.stringify({ id: r.getAttribute("data-message-id"), top: Math.round(rr.top), rectTop: Math.round(rr.top - vr.top) });
            }
          }
          return null;
        })()`,
      );
      await ev(`(() => {
        window.__rc.holdOlderMessage = false;
        for (const resolve of window.__rc.olderResolvers.splice(0)) resolve();
      })()`);
      const olderDone = await waitExpr(
        `window.__rc && window.__rc.olderMessageResponses > 0`,
        10000,
      );
      await sleep(500);
      const anchorAfter = await evJson<{ id: string; top: number; rectTop: number } | null>(
        anchorBefore
          ? `(() => {
              const row = document.querySelector('[data-oc-transcript] [data-message-id="${anchorBefore.id}"]');
              const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
              if (!row || !vp) return null;
              const rr = row.getBoundingClientRect();
              const vr = vp.getBoundingClientRect();
              return JSON.stringify({ id: row.getAttribute("data-message-id"), top: Math.round(rr.top), rectTop: Math.round(rr.top - vr.top) });
            })()`
          : "null",
      );
      check(
        "older history backfill does not move what the reader sees",
        olderDone &&
          !!anchorBefore &&
          !!anchorAfter &&
          anchorBefore.id === anchorAfter.id &&
          Math.abs(anchorBefore.rectTop - anchorAfter.rectTop) <= 3,
        `before=${JSON.stringify(anchorBefore)} after=${JSON.stringify(anchorAfter)} done=${olderDone}`,
      );

      // Older rows are reachable after backfill.
      let oldestSeen = false;
      for (let i = 0; i < 8 && !oldestSeen; i++) {
        await ev(`(() => {
          const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
          if (!vp) return;
          vp.scrollTop = 0;
          vp.dispatchEvent(new Event("scroll", { bubbles: true }));
        })()`);
        await sleep(160);
        oldestSeen = (await ev(
          `!![...document.querySelectorAll("[data-oc-transcript] [data-message-id]")].find((r) => (r.innerText || "").includes("RESUME_SEED_USER_000"))`,
        )) === true;
      }
      check("older history pages are backfilled into the transcript", oldestSeen, `rows=${(await snap()).rows}`);
    } finally {
      await cdp.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: holdScript.identifier }).catch(() => {});
    }
  }

  // ---- 3c. return keeps a stream with bytes in the last 16 s ------------
  {
    await sleep(300);
    const eventCountBefore = Number(await ev(
      `window.__rc.fetchLog.filter((f) => f.url.includes("/api/event")).length`,
    ));
    // Age the current attempt past the 15 s nudge threshold while a fresh SSE
    // byte (the live message below) keeps its byte age under 16 s.
    await ev(`(() => {
      const realNow = Date.now;
      window.__realNow = realNow;
      Date.now = () => realNow() + 20_000;
      return true;
    })()`);
    await addLiveMessage();
    await sleep(450);
    await ev(`window.dispatchEvent(new Event("online"))`);
    await sleep(1_700);
    const eventCountAfter = Number(await ev(
      `window.__rc.fetchLog.filter((f) => f.url.includes("/api/event")).length`,
    ));
    await ev(`(() => { if (window.__realNow) { Date.now = window.__realNow; delete window.__realNow; } return true; })()`);
    check("point 8: return does not tear down a stream that received bytes in the last 16 s",
      eventCountAfter === eventCountBefore,
      `eventStreamFetches ${eventCountBefore} -> ${eventCountAfter}`);
  }

  // ---- 9. one request sequence per session detail (out-of-order) --------
  check(
    "no uncaught page errors",
    cdp.consoleLines.filter((l) => l.startsWith("exception:") && !/AbortError/.test(l)).length === 0,
    cdp.consoleTail(3),
  );
} catch (err) {
  fail++;
  console.log(`FAIL  check crashed — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  try { cdp?.close(); } catch {}
  if (chrome) await chrome.kill().catch(() => {});
  await killProc(proxyProc).catch(() => {});
  await killProc(engineProc).catch(() => {});
  try { stub.stop(true); } catch {}
  await sleep(150);
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch {}
}

console.log(`\nresume-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
