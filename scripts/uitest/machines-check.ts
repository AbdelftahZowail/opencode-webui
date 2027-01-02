#!/usr/bin/env bun
/**
 * Multi-machine server contract check.
 *
 *   bun run scripts/uitest/machines-check.ts
 *
 * Starts three isolated proxies (own state/config/extension dirs, fake
 * engines, loopback ports) and exercises pairing, the authenticated link,
 * multiplexed HTTP/SSE/WebSocket streams, relay, offline/reconnect, unpair,
 * denied routes, header stripping, and event tagging.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { isFinalIntroductionDecline } from "../../server/machines/mesh";
import { checkPeerUrl } from "../../server/machines/transport";
import { createReadState } from "../../server/readState";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = mkdtempSync(join(tmpdir(), "webui-machines-check-"));
const EVIDENCE_DIR = "/tmp/opencode/evidence/machines";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs: number, stepMs = 100): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(stepMs);
  }
  return false;
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = s.port;
  s.stop(true);
  if (typeof port !== "number" || port <= 0) throw new Error("no free port");
  return port;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function rssMB(pid: number): number {
  try {
    const s = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = s.match(/VmRSS:\s+(\d+)\s+kB/);
    return m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Fake engine: unique per proxy, owns SSE, echo, streaming, cancel, upload, WS
// ---------------------------------------------------------------------------

class FakeEngine {
  name: string;
  server: ReturnType<typeof Bun.serve>;
  url: string;
  private controllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private cancelled = new Map<string, boolean>();

  constructor(name: string) {
    this.name = name;
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (req, srv) => {
        const u = new URL(req.url);
        const path = u.pathname;
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          if (srv.upgrade(req, { data: {} })) return undefined;
          return new Response("upgrade failed", { status: 400 });
        }
        if (path === "/api/plugin") return Response.json({ data: [] });
        if (path === "/api/info") return Response.json({ version: "2.0.22" });
        if (path === "/api/echo" || path === "/api/headers") {
          return Response.json({
            engine: this.name,
            method: req.method,
            path,
            query: u.search,
            headers: Object.fromEntries(req.headers.entries()),
          });
        }
        if (path === "/api/upload" && req.method === "POST") {
          const reader = req.body?.getReader();
          const hash = createHash("sha256");
          let len = 0;
          if (reader) {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                len += value.byteLength;
                hash.update(value);
              }
            }
          }
          return Response.json({ len, sha: hash.digest("hex") });
        }
        if (path === "/api/big") {
          const size = Number(u.searchParams.get("size") ?? "0");
          let offset = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull: (controller) => {
              if (offset >= size) {
                controller.close();
                return;
              }
              const n = Math.min(65536, size - offset);
              const chunk = new Uint8Array(n);
              for (let j = 0; j < n; j++) chunk[j] = (offset + j) % 251;
              offset += n;
              controller.enqueue(chunk);
            },
          });
          return new Response(stream, { headers: { "content-type": "application/octet-stream" } });
        }
        if (path === "/api/upload-stream") {
          // Slow reader: consumes the request body slowly, then reports.
          const reader = req.body?.getReader();
          const hash = createHash("sha256");
          let len = 0;
          if (reader) {
            for (;;) {
              if (req.signal.aborted) break;
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                len += value.byteLength;
                hash.update(value);
                await sleep(1);
              }
            }
          }
          return Response.json({ len, sha: hash.digest("hex") });
        }
        if (path === "/api/slow-cancel") {
          const id = u.searchParams.get("id") ?? "default";
          const encoder = new TextEncoder();
          let timer: ReturnType<typeof setInterval> | null = null;
          let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
          const mark = () => {
            if (!this.cancelled.get(id)) this.cancelled.set(id, true);
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
            try {
              controllerRef?.close();
            } catch {
              /* already closed */
            }
          };
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              controllerRef = controller;
              controller.enqueue(encoder.encode(`data: start ${id}\n\n`));
              let n = 0;
              timer = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(`data: tick ${n++}\n\n`));
                } catch {
                  /* closed */
                }
              }, 50);
            },
            cancel: mark,
          });
          req.signal.addEventListener("abort", mark, { once: true });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        if (path === "/api/sse") {
          const encoder = new TextEncoder();
          let timer: ReturnType<typeof setInterval> | null = null;
          let n = 0;
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(encoder.encode(`data: {"n":0}\n\n`));
              timer = setInterval(() => {
                n++;
                try {
                  controller.enqueue(encoder.encode(`data: {"n":${n}}\n\n`));
                } catch {
                  /* closed */
                }
              }, 30);
            },
            cancel: () => {
              if (timer) clearInterval(timer);
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        if (path === "/api/event") {
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              this.controllers.add(controller);
            },
            cancel: (controller) => {
              void controller;
            },
          });
          req.signal.addEventListener("abort", () => {
            for (const c of this.controllers) {
              try {
                c.close();
              } catch {
                /* ignore */
              }
              this.controllers.delete(c);
            }
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
      websocket: {
        message(ws, msg) {
          if (typeof msg === "string") ws.send(msg);
          else ws.send(msg);
        },
      },
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  listenerCount(): number {
    return this.controllers.size;
  }

  emit(event: Record<string, unknown>): void {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    const enc = new TextEncoder();
    for (const c of this.controllers) {
      try {
        c.enqueue(enc.encode(line));
      } catch {
        this.controllers.delete(c);
      }
    }
  }

  wasCancelled(id: string): boolean {
    return this.cancelled.get(id) === true;
  }

  markCancelled(id: string): void {
    this.cancelled.set(id, true);
  }

  stop(): void {
    try {
      this.server.stop(true);
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Isolated proxies
// ---------------------------------------------------------------------------

interface ProxyHandle {
  name: string;
  port: number;
  base: string;
  dir: string;
  env: Record<string, string>;
  stateFile: string;
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  log: string;
}

const proxies = new Map<string, ProxyHandle>();
const engines = new Map<string, FakeEngine>();

function proxyEnv(name: string, port: number, engineUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.WEBUI_PASSWORD;
  delete env.WEBUI_ALLOWED_HOSTS;
  delete env.WEBUI_TRUST_PROXY;
  delete env.WEBUI_HOST;
  delete env.WEBUI_PROXY_PORT;
  delete env.WEBUI_ENGINE_URL;
  delete env.WEBUI_ENGINE_PASSWORD;
  delete env.WEBUI_SANDBOX;
  delete env.WEBUI_NO_SETUP;
  delete env.WEBUI_EXTENSION_DIR;
  delete env.XDG_STATE_HOME;
  delete env.XDG_CONFIG_HOME;
  delete env.WEBUI_MACHINES_INVITE_TTL_MS;
  delete env.WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED;
  const dir = join(SCRATCH, name);
  env.WEBUI_PROXY_PORT = String(port);
  env.WEBUI_HOST = "127.0.0.1";
  env.WEBUI_SANDBOX = "1";
  env.WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED = "1";
  env.WEBUI_NO_SETUP = "1";
  env.WEBUI_ENGINE_URL = engineUrl;
  env.WEBUI_ENGINE_PASSWORD = "";
  env.XDG_STATE_HOME = join(dir, "state");
  env.XDG_CONFIG_HOME = join(dir, "config");
  env.WEBUI_EXTENSION_DIR = join(dir, "ext");
  env.WEBUI_DEBUG_LOG = join(dir, "debug.log");
  env.WEBUI_TELEMETRY = "false";
  Object.assign(env, extra);
  return env;
}

async function startProxy(name: string, port: number, engineUrl: string, extra: Record<string, string> = {}): Promise<ProxyHandle> {
  const dir = join(SCRATCH, name);
  const env = proxyEnv(name, port, engineUrl, extra);
  const stateFile = join(env.XDG_STATE_HOME!, "opencode-webui", `machines.sandbox-${port}.json`);
  mkdirSync(join(dir, "ext"), { recursive: true });
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  const proc = Bun.spawn(["bun", "run", "server/index.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const handle: ProxyHandle = { name, port, base: `http://127.0.0.1:${port}`, dir, env, stateFile, proc, log: "" };
  proxies.set(name, handle);
  void capture(proc.stdout, handle);
  void capture(proc.stderr, handle);
  const ready = await pollUntil(async () => {
    try {
      const res = await fetch(`${handle.base}/api/webui/config`, { signal: AbortSignal.timeout(1000) });
      await res.text();
      return res.ok;
    } catch {
      return false;
    }
  }, 30_000, 150);
  if (!ready) throw new Error(`proxy ${name} did not become ready: ${handle.log.slice(-1200)}`);
  return handle;
}

async function capture(stream: ReadableStream<Uint8Array> | null, handle: ProxyHandle): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) handle.log = (handle.log + decoder.decode(value, { stream: true })).slice(-16_000);
    }
  } catch {
    /* child gone */
  }
}

async function stopProxy(name: string): Promise<void> {
  const handle = proxies.get(name);
  if (!handle) return;
  proxies.delete(name);
  const pid = handle.proc.pid;
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* gone */
    }
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 4000 && pidAlive(pid)) await sleep(100);
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  await Promise.race([handle.proc.exited.catch(() => undefined), sleep(500)]);
}

async function restartProxy(handle: ProxyHandle): Promise<ProxyHandle> {
  await stopProxy(handle.name);
  const proc = Bun.spawn(["bun", "run", "server/index.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: handle.env,
  });
  const next: ProxyHandle = { ...handle, proc, log: "" };
  proxies.set(handle.name, next);
  void capture(proc.stdout, next);
  void capture(proc.stderr, next);
  const ready = await pollUntil(async () => {
    try {
      const res = await fetch(`${next.base}/api/webui/config`, { signal: AbortSignal.timeout(1000) });
      await res.text();
      return res.ok;
    } catch {
      return false;
    }
  }, 30_000, 150);
  if (!ready) throw new Error(`restarted proxy ${handle.name} not ready: ${next.log.slice(-1200)}`);
  return next;
}

async function jsonGet<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T; headers: Headers; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* raw */
  }
  return { status: res.status, body: body as T, headers: res.headers, ms: Date.now() - t0 };
}

interface MachineList {
  self: { id: string; name: string; version: string; platform: string; home: string };
  machines: Array<{
    id: string;
    name: string;
    online: boolean;
    via: string | null;
    encrypted: boolean;
    version: string | null;
    platform: string | null;
    home: string | null;
    lastSeen: number | null;
  }>;
  connectNotices?: Array<{
    id: string;
    machineId: string;
    machineName: string;
    at: number;
    encrypted: boolean;
    by: { kind: "you" } | { kind: "agent"; chatTitle: string | null } | null;
  }>;
}

async function machines(base: string): Promise<MachineList> {
  const r = await jsonGet<MachineList>(`${base}/api/webui/machines`);
  if (r.status !== 200) throw new Error(`GET machines -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
}

function findMachine(list: MachineList, id: string) {
  return list.machines.find((m) => m.id === id);
}

function decodeInvite(invite: string): { v: number; id: string; name: string; urls: string[]; code: string } {
  const json = Buffer.from(invite.slice("ocm1.".length), "base64url").toString("utf8");
  return JSON.parse(json) as { v: number; id: string; name: string; urls: string[]; code: string };
}

// ---------------------------------------------------------------------------
// SSE reader
// ---------------------------------------------------------------------------

interface SseReader {
  events: Array<Record<string, unknown>>;
  waitFor: (pred: (e: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown> | null>;
  close: () => void;
}

async function openSse(url: string, init?: RequestInit): Promise<SseReader> {
  const controller = new AbortController();
  const res = await fetch(url, { ...init, signal: controller.signal });
  if (!res.ok || !res.body) throw new Error(`SSE ${url} -> ${res.status}`);
  const events: Array<Record<string, unknown>> = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("");
    dataLines = [];
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed === "") {
            flush();
            continue;
          }
          if (trimmed.startsWith(":")) continue;
          if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trimStart());
        }
      }
    } catch {
      /* closed */
    }
  })();
  return {
    events,
    async waitFor(pred, timeoutMs = 8000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const found = events.find(pred);
        if (found) return found;
        await sleep(50);
      }
      return null;
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => undefined);
    },
  };
}

async function chromeExecutable(): Promise<string> {
  const candidates = [process.env.CHROME, process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const c of candidates) if (c && existsSync(c)) return c;
  try {
    return chromium.executablePath();
  } catch {
    throw new Error("no Chromium executable found for read-state browser check");
  }
}

async function runReadStateBrowserCheck(aBase: string, remoteIdB: string, updated: number): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const fixtureDir = mkdtempSync(join(ROOT, ".uitest-machines-readstate-"));
  let fixtureServer: ReturnType<typeof Bun.serve> | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    const entry = join(fixtureDir, "entry.tsx");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>read state check</title>
<style>
body{margin:0;padding:24px;font:14px system-ui,sans-serif;background:#f6f7f9;color:#111}
#row{display:flex;align-items:center;gap:10px;padding:12px 14px;border:1px solid #d4d8df;border-radius:10px;max-width:420px;background:#fff}
.session-unseen{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:999px;background:#fde8a8;color:#7a5200;font-size:10px;font-weight:700;text-transform:uppercase}
#read{margin-left:auto;padding:5px 10px;border:1px solid #c5cad3;border-radius:6px;background:#fff;cursor:pointer}
</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`;
    await Bun.write(
      entry,
      `
import { createRoot } from "react-dom/client";
import { TooltipProvider } from ${JSON.stringify(join(ROOT, "src/components/ui/tooltip.tsx"))};
import { SessionUnseenBadge } from ${JSON.stringify(join(ROOT, "src/components/SessionUnseenBadge.tsx"))};
import { useSessionUnseen, markSessionOpened } from ${JSON.stringify(join(ROOT, "src/lib/sessionActivity.ts"))};
import { handleEvent } from ${JSON.stringify(join(ROOT, "src/store.ts"))};
import { connectEvents } from ${JSON.stringify(join(ROOT, "src/api/events.ts"))};

const SESSION_ID = "ses_read_demo";
const params = new URLSearchParams(location.search);
const updated = Number(params.get("updated"));

function Demo() {
  const unseen = useSessionUnseen(SESSION_ID, updated);
  return (
    <TooltipProvider>
      <div id="row" data-state={unseen ? "unseen" : "read"}>
        <span>Demo session</span>
        {unseen ? <SessionUnseenBadge updated={updated} /> : null}
        <button id="read" onClick={() => markSessionOpened(SESSION_ID)}>open</button>
      </div>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Demo />);
(window as unknown as { __connected: boolean }).__connected = false;
void connectEvents(
  (env) => {
    try {
      handleEvent(env.data);
    } catch (err) {
      console.error("handleEvent failed", err);
    }
  },
  { onOpen: () => { (window as unknown as { __connected: boolean }).__connected = true; } },
);
`,
    );
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: fixtureDir,
      naming: "fixture.[ext]",
      target: "browser",
      format: "esm",
    });
    if (!built.success) {
      throw new Error(`read-state fixture build failed: ${built.logs.map((l) => String(l)).join("\n").slice(0, 800)}`);
    }
    if (!existsSync(join(fixtureDir, "fixture.js"))) throw new Error("read-state fixture bundle missing");

    fixtureServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname.startsWith("/api/")) {
          const headers = new Headers(req.headers);
          headers.delete("host");
          headers.delete("origin");
          headers.delete("referer");
          headers.delete("content-length");
          headers.delete("accept-encoding");
          let body: ArrayBuffer | undefined;
          if (req.method !== "GET" && req.method !== "HEAD") body = await req.arrayBuffer();
          try {
            const up = await fetch(`${aBase}${u.pathname}${u.search}`, {
              method: req.method,
              headers,
              body,
              signal: req.signal,
              redirect: "manual",
            });
            const rh = new Headers(up.headers);
            rh.delete("content-length");
            rh.delete("transfer-encoding");
            rh.delete("connection");
            return new Response(up.body, { status: up.status, statusText: up.statusText, headers: rh });
          } catch (err) {
            return Response.json({ error: String(err) }, { status: 502 });
          }
        }
        if (u.pathname === "/" || u.pathname === "/fixture") {
          return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (u.pathname === "/fixture.js") {
          const file = Bun.file(join(fixtureDir, "fixture.js"));
          if (await file.exists()) return new Response(file, { headers: { "content-type": "text/javascript" } });
          return new Response("not found", { status: 404 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const fixtureBase = `http://127.0.0.1:${fixtureServer.port}`;
    const exe = await chromeExecutable();
    browser = await chromium.launch({
      executablePath: exe,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    });
    const ctxA = await browser.newContext({ viewport: { width: 520, height: 220 } });
    const ctxB = await browser.newContext({ viewport: { width: 520, height: 220 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const errors: string[] = [];
    pageA.on("pageerror", (err) => errors.push(`A: ${err.message}`));
    pageB.on("pageerror", (err) => errors.push(`B: ${err.message}`));
    const url = `${fixtureBase}/?updated=${updated}`;
    await pageA.goto(url);
    await pageB.goto(url);
    await pageA.waitForSelector('[data-oc-session-unseen="true"]', { timeout: 10_000 });
    await pageB.waitForSelector('[data-oc-session-unseen="true"]', { timeout: 10_000 });
    await pageA.waitForFunction(() => (window as unknown as { __connected?: boolean }).__connected === true, undefined, { timeout: 10_000 });
    await pageB.waitForFunction(() => (window as unknown as { __connected?: boolean }).__connected === true, undefined, { timeout: 10_000 });
    await pageA.screenshot({ path: join(EVIDENCE_DIR, "read-state-before-A.png") });
    await pageB.screenshot({ path: join(EVIDENCE_DIR, "read-state-before-B.png") });

    // The two contexts are isolated: B has its own localStorage and still sees unread.
    const bSeenBefore = await pageB.evaluate(() => document.querySelectorAll('[data-oc-session-unseen="true"]').length);

    // Loading a paired machine's extension bundle through /api/webui/m/<id>/ in a real page.
    const extLoad = await pageA.evaluate(async (path: string) => {
      try {
        await import(path);
        return (globalThis as unknown as { __machineExtLoaded?: boolean }).__machineExtLoaded === true;
      } catch (err) {
        return `error: ${String(err)}`;
      }
    }, `/api/webui/m/${remoteIdB}/api/webui/extensions/machine-ext/bundle.js?v=${Date.now()}`);

    await pageA.click("#read");
    await pageA.waitForSelector('[data-oc-session-unseen="true"]', { state: "detached", timeout: 5000 });
    await pageB.waitForSelector('[data-oc-session-unseen="true"]', { state: "detached", timeout: 8000 });
    await pageB.waitForFunction(
      () => (localStorage.getItem("webui.sessionActivity") ?? "").includes("ses_read_demo"),
      undefined,
      { timeout: 3000 },
    );

    const stateA = await pageA.evaluate(() => ({
      state: document.getElementById("row")?.getAttribute("data-state"),
      badge: document.querySelectorAll('[data-oc-session-unseen="true"]').length,
    }));
    const stateB = await pageB.evaluate(() => ({
      state: document.getElementById("row")?.getAttribute("data-state"),
      badge: document.querySelectorAll('[data-oc-session-unseen="true"]').length,
      storage: localStorage.getItem("webui.sessionActivity"),
    }));
    await pageA.screenshot({ path: join(EVIDENCE_DIR, "read-state-after-A.png") });
    await pageB.screenshot({ path: join(EVIDENCE_DIR, "read-state-after-B.png") });

    const serverState = await jsonGet<{ markers: Record<string, number> }>(`${aBase}/api/webui/read-state`);
    check(
      "read-state UI: reading in context A clears the badge in isolated context B via server push",
      bSeenBefore === 1 &&
        stateA.state === "read" &&
        stateA.badge === 0 &&
        stateB.state === "read" &&
        stateB.badge === 0 &&
        (stateB.storage ?? "").includes("ses_read_demo") &&
        serverState.body.markers.ses_read_demo === updated &&
        errors.length === 0,
      `beforeB=${bSeenBefore} A=${JSON.stringify(stateA)} B=${JSON.stringify(stateB)} marker=${serverState.body.markers.ses_read_demo} errors=${errors.join(" | ")}`,
    );
    check(
      "extensions: paired machine bundle executes in Chromium through /api/webui/m/<id>/",
      extLoad === true,
      `extLoad=${String(extLoad)}`,
    );
    await ctxA.close();
    await ctxB.close();
  } finally {
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
    try {
      fixtureServer?.stop(true);
    } catch {
      /* ignore */
    }
    try {
      rmSync(fixtureDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const enginesList: FakeEngine[] = [];
let sseReaders: SseReader[] = [];

async function run(): Promise<void> {
  // Fixtures + engines + proxies
  const engA = new FakeEngine("engine-A");
  const engB = new FakeEngine("engine-B");
  const engC = new FakeEngine("engine-C");
  enginesList.push(engA, engB, engC);
  engines.set("A", engA);
  engines.set("B", engB);
  engines.set("C", engC);

  // Extension fixture on B (manifest + browser bundle).
  const extDirB = join(SCRATCH, "B", "ext", "machine-ext");
  mkdirSync(extDirB, { recursive: true });
  writeFileSync(
    join(extDirB, "manifest.json"),
    JSON.stringify({ id: "machine-ext", name: "Machine Ext", version: "1.0.0", description: "machine check fixture" }, null, 2),
  );
  writeFileSync(join(extDirB, "index.tsx"), `globalThis.__machineExtLoaded = true;\nexport const loaded = true;\n`);

  const portA = freePort();
  const portB = freePort();
  const portC = freePort();
  let A = await startProxy("A", portA, engA.url);
  let B = await startProxy("B", portB, engB.url);
  const C = await startProxy("C", portC, engC.url, { WEBUI_MACHINES_INVITE_TTL_MS: "400" });

  // ---- 0. transport rules ------------------------------------------------
  {
    const tls = checkPeerUrl("https://example.test");
    const loop = checkPeerUrl("http://127.0.0.1:4097");
    const loop6 = checkPeerUrl("http://[::1]:4097");
    const loopName = checkPeerUrl("http://localhost:4097");
    const ts = checkPeerUrl("http://100.64.1.2:4097");
    const ts6 = checkPeerUrl("http://[fd7a:115c:a1e0::1]:4097");
    const tsName = checkPeerUrl("http://laptop.tail1234.ts.net:4097");
    const lan = checkPeerUrl("http://192.168.1.20:4097");
    const testLoop = checkPeerUrl("http://127.0.0.1:4097", { testLoopbackEncrypted: true });
    const publicHttp = checkPeerUrl("http://example.test:4097");
    check(
      "transport: https encrypted; loopback/Tailscale-http/LAN unencrypted; test loopback switch; public http refused",
      tls.ok && tls.encrypted === true &&
        loop.ok && loop.encrypted === false &&
        loop6.ok && loop6.encrypted === false &&
        loopName.ok && loopName.encrypted === false &&
        ts.ok && ts6.ok && ts.encrypted === ts6.encrypted &&
        tsName.ok && tsName.encrypted === false &&
        lan.ok && lan.encrypted === false &&
        testLoop.ok && testLoop.encrypted === true &&
        !publicHttp.ok && /refusing plain http/i.test(publicHttp.error ?? ""),
      `public error=${publicHttp.error}`,
    );
  }

  // ---- 1. identity + state file -------------------------------------------
  {
    const ma = await machines(A.base);
    const mb = await machines(B.base);
    const mc = await machines(C.base);
    check(
      "identity: mch_ base32 ids, default hostname, version/platform/home",
      /^mch_[A-Z2-7]{16,}$/.test(ma.self.id) &&
        /^mch_[A-Z2-7]{16,}$/.test(mb.self.id) &&
        ma.self.id !== mb.self.id &&
        ma.self.name.length > 0 &&
        ma.self.version.length > 0 &&
        ma.self.platform === process.platform &&
        ma.self.home === homedir(),
      `${ma.self.id} ${mb.self.id} ${mc.self.id}`,
    );
    const mode = existsSync(A.stateFile) ? statSync(A.stateFile).mode & 0o777 : 0;
    const raw = existsSync(A.stateFile) ? readFileSync(A.stateFile, "utf8") : "";
    check("identity: 0600 JSON state file in proxy state dir", mode === 0o600 && raw.includes(ma.self.id), `mode=${mode.toString(8)}`);
    check("identity: sandbox gets its own state file", A.stateFile !== B.stateFile && !A.stateFile.endsWith("/machines.json"));
  }

  // ---- 2. pairing success + both directions -------------------------------
  let listA = await machines(A.base);
  let listB = await machines(B.base);
  const idA = listA.self.id;
  const idB = listB.self.id;
  let idC = "";
  {
    const inv = await jsonGet<{ invite: string; expiresAt: number }>(`${A.base}/api/webui/machines/invite`, { method: "POST" });
    const decoded = inv.status === 200 ? decodeInvite(inv.body.invite) : null;
    const ttl = inv.status === 200 ? inv.body.expiresAt - Date.now() : 0;
    check(
      "invite: ocm1 payload {v,id,name,urls,code}, 128-bit code, 10 min TTL",
      inv.status === 200 &&
        inv.body.invite.startsWith("ocm1.") &&
        decoded?.v === 1 &&
        decoded.id === idA &&
        decoded.name === listA.self.name &&
        /^[0-9a-f]{32}$/.test(decoded.code) &&
        decoded.urls.includes(A.base) &&
        ttl > 9 * 60_000 &&
        ttl <= 10 * 60_000 + 2000,
      `urls=${decoded?.urls.join(",")} ttl=${Math.round(ttl / 1000)}s`,
    );
    const joined = await jsonGet<{ ok?: boolean; machine?: { id: string } }>(`${B.base}/api/webui/machines/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite: inv.body.invite }),
    });
    const linksUp = await pollUntil(async () => {
      listA = await machines(A.base);
      listB = await machines(B.base);
      return findMachine(listA, idB)?.online === true && findMachine(listB, idA)?.online === true;
    }, 10_000, 100);
    listA = await machines(A.base);
    listB = await machines(B.base);
    const aViewB = findMachine(listB, idA);
    const bViewA = findMachine(listA, idB);
    check(
      "pairing: join succeeds and both sides list the other online (loopback = encrypted)",
      joined.status === 200 &&
        joined.body.ok === true &&
        linksUp &&
        aViewB?.via === null &&
        bViewA?.via === null &&
        aViewB?.encrypted === true &&
        bViewA?.encrypted === true &&
        aViewB?.version === bViewA?.version &&
        aViewB?.platform === bViewA?.platform &&
        aViewB?.home === bViewA?.home,
      `A sees ${aViewB?.id} online encrypted=${aViewB?.encrypted}; B sees ${bViewA?.id}`,
    );

    const aToB = await jsonGet<{ engine?: string; path?: string }>(`${A.base}/api/webui/m/${idB}/api/echo?x=fromA`);
    const bToA = await jsonGet<{ engine?: string; path?: string }>(`${B.base}/api/webui/m/${idA}/api/echo?x=fromB`);
    const selfLoop = await jsonGet<{ engine?: string }>(`${A.base}/api/webui/m/${idA}/api/echo?self=1`);
    const head = await fetch(`${A.base}/api/webui/m/${idB}/api/echo`, { method: "HEAD" });
    await head.text().catch(() => "");
    const unknown = await jsonGet<{ error?: string }>(`${A.base}/api/webui/m/mch_ZZZZZZZZZZZZZZZZ/api/echo`);
    check(
      "requests: A->B, B->A, self loop, HEAD, unknown -> 404",
      aToB.status === 200 && aToB.body.engine === "engine-B" &&
        bToA.status === 200 && bToA.body.engine === "engine-A" &&
        selfLoop.status === 200 && selfLoop.body.engine === "engine-A" &&
        head.status === 200 &&
        unknown.status === 404 && typeof unknown.body.error === "string",
      `${aToB.status}/${aToB.body.engine} ${bToA.status}/${bToA.body.engine} self=${selfLoop.body.engine} head=${head.status} unknown=${unknown.status}`,
    );

    const ren = await jsonGet<{ ok?: boolean; self?: { name?: string } }>(`${A.base}/api/webui/machines/self`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "A-renamed" }),
    });
    const renamed = await pollUntil(async () => {
      const lb = await machines(B.base);
      return findMachine(lb, idA)?.name === "A-renamed";
    }, 5000, 100);
    const ma2 = await machines(A.base);
    check("name: PATCH self persists and propagates over the link", ren.status === 200 && ma2.self.name === "A-renamed" && renamed);
  }

  // ---- 2b. connect notices ------------------------------------------------
  {
    const aList = await machines(A.base);
    const bList = await machines(B.base);
    const aNotices = (aList.connectNotices ?? []).filter((n) => n.machineId === idB);
    const bNotices = (bList.connectNotices ?? []).filter((n) => n.machineId === idA);
    const noticeA = aNotices[0];
    check(
      "connect notice: appears on both newly paired machines with when, encrypted and who",
      aNotices.length === 1 && bNotices.length === 1 &&
        !!noticeA && noticeA.machineName.length > 0 && noticeA.at > 0 && noticeA.at <= Date.now() &&
        noticeA.encrypted === true && noticeA.by?.kind === "you" &&
        bNotices[0]!.encrypted === true && bNotices[0]!.by?.kind === "you",
      `A=${aNotices.length} B=${bNotices.length}`,
    );
    A = await restartProxy(A);
    const survived = await pollUntil(async () => {
      const list = await machines(A.base);
      return (list.connectNotices ?? []).filter((n) => n.machineId === idB).length === 1 &&
        (list.connectNotices ?? []).some((n) => n.id === noticeA?.id);
    }, 15_000, 100);
    const reconnected = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return findMachine(la, idB)?.online === true && findMachine(lb, idA)?.online === true;
    }, 15_000, 100);
    const bAfterReconnect = await machines(B.base);
    check(
      "connect notice: survives a proxy restart and a reconnect adds no duplicate",
      survived && reconnected && (bAfterReconnect.connectNotices ?? []).filter((n) => n.machineId === idA).length === 1,
      `survived=${survived} reconnected=${reconnected} B=${(bAfterReconnect.connectNotices ?? []).length}`,
    );
    const dismissed = noticeA
      ? await jsonGet<{ ok?: boolean }>(`${A.base}/api/webui/machines/connect-notices/${encodeURIComponent(noticeA.id)}`, {
          method: "DELETE",
        })
      : null;
    const aAfterDismiss = await machines(A.base);
    const bAfterDismiss = await machines(B.base);
    A = await restartProxy(A);
    const goneAfterRestart = await pollUntil(async () => {
      const list = await machines(A.base);
      return !(list.connectNotices ?? []).some((n) => n.machineId === idB);
    }, 15_000, 100);
    const backAgain = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return findMachine(la, idB)?.online === true && findMachine(lb, idA)?.online === true;
    }, 15_000, 100);
    const finalA = await machines(A.base);
    const finalB = await machines(B.base);
    check(
      "connect notice: dismissed once, stays gone after another restart/reconnect, other machine keeps its own",
      dismissed?.status === 200 &&
        !(aAfterDismiss.connectNotices ?? []).some((n) => n.id === noticeA?.id) &&
        (bAfterDismiss.connectNotices ?? []).some((n) => n.machineId === idA) &&
        goneAfterRestart && backAgain &&
        (finalA.connectNotices ?? []).length === 0 &&
        (finalB.connectNotices ?? []).filter((n) => n.machineId === idA).length === 1,
      `del=${dismissed?.status} gone=${goneAfterRestart} back=${backAgain} A=${(finalA.connectNotices ?? []).length} B=${(finalB.connectNotices ?? []).length}`,
    );
  }

  // ---- 3. wrong / reused / expired / rate-limit ---------------------------
  {
    const idTemp = "mch_BBBBBBBBBBBBBBBB";
    const wrong = await jsonGet<{ error?: string }>(`${A.base}/api/webui/machines/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "0".repeat(32), id: idTemp, name: "temp" }),
    });
    check("pair: wrong code -> generic 403", wrong.status === 403 && wrong.body.error === "pairing failed", JSON.stringify(wrong.body));

    const inv = await jsonGet<{ invite: string }>(`${A.base}/api/webui/machines/invite`, { method: "POST" });
    const code = decodeInvite(inv.body.invite).code;
    const first = await jsonGet<{ id?: string; name?: string; secret?: string }>(`${A.base}/api/webui/machines/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, id: idTemp, name: "temp" }),
    });
    const again = await jsonGet<{ error?: string }>(`${A.base}/api/webui/machines/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, id: "mch_CCCCCCCCCCCCCCCC", name: "temp2" }),
    });
    check(
      "pair: code is single use (first ok, second generic 403)",
      first.status === 200 && first.body.id === idA && first.body.name === "A-renamed" && typeof first.body.secret === "string" && again.status === 403 && again.body.error === "pairing failed",
      `first=${first.status} again=${again.status}`,
    );
    await jsonGet(`${A.base}/api/webui/machines/${idTemp}`, { method: "DELETE" });

    // C has a 400ms invite TTL.
    const cInv = await jsonGet<{ invite: string; expiresAt: number }>(`${C.base}/api/webui/machines/invite`, { method: "POST" });
    const cCode = decodeInvite(cInv.body.invite).code;
    const cTtl = cInv.body.expiresAt - Date.now();
    await sleep(600);
    const expired = await jsonGet<{ error?: string }>(`${C.base}/api/webui/machines/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: cCode, id: "mch_DDDDDDDDDDDDDDDD", name: "expired" }),
    });
    check("pair: expired invite -> generic 403", cTtl <= 1000 && expired.status === 403 && expired.body.error === "pairing failed", `ttl=${cTtl}ms`);

    // Rate limit: one failure already recorded on C above.
    for (let i = 0; i < 4; i++) {
      await jsonGet(`${C.base}/api/webui/machines/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "f".repeat(32), id: "mch_EEEEEEEEEEEEEEEE", name: "bad" }),
      });
    }
    const limited = await jsonGet<{ error?: string }>(`${C.base}/api/webui/machines/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "f".repeat(32), id: "mch_EEEEEEEEEEEEEEEE", name: "bad" }),
    });
    check(
      "pair: failed-attempt rate limit kicks in at 5 (429 + Retry-After)",
      limited.status === 429 && Number(limited.headers.get("retry-after")) > 0 && /Too many attempts/.test(limited.body.error ?? ""),
      `status=${limited.status} retry=${limited.headers.get("retry-after")}`,
    );
  }

  // ---- 4. forged link handshake -------------------------------------------
  {
    const attack = await new Promise<{ challenge: boolean; closed: boolean }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${portA}/api/webui/machines/link`);
      let challenge = false;
      let closed = false;
      const done = () => resolve({ challenge, closed });
      const timer = setTimeout(done, 3000);
      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            t: "hello",
            v: 1,
            id: idB,
            target: idA,
            nonce: Buffer.from("attack-nonce-1234567890").toString("base64url"),
            appVersion: "0",
            name: "forged",
            platform: "x",
            home: "/",
          }),
        );
      });
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data) as { t?: string };
          if (msg.t === "challenge") {
            challenge = true;
            ws.send(JSON.stringify({ t: "auth", proof: Buffer.alloc(32, 7).toString("base64url") }));
          }
        } catch {
          /* ignore */
        }
      });
      ws.addEventListener("close", () => {
        closed = true;
        clearTimeout(timer);
        done();
      });
    });
    const unknown = await new Promise<{ unpaired: boolean; closed: boolean }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${portA}/api/webui/machines/link`);
      let unpaired = false;
      let closed = false;
      const done = () => resolve({ unpaired, closed });
      const timer = setTimeout(done, 3000);
      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            t: "hello",
            v: 1,
            id: "mch_ZZZZZZZZZZZZZZZZ",
            target: idA,
            nonce: Buffer.from("unknown-peer-nonce-1234").toString("base64url"),
            appVersion: "0",
            name: "unknown",
            platform: "x",
            home: "/",
          }),
        );
      });
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data) as { t?: string };
          if (msg.t === "unpaired") unpaired = true;
        } catch {
          /* ignore */
        }
      });
      ws.addEventListener("close", () => {
        closed = true;
        clearTimeout(timer);
        done();
      });
    });
    const stillWorks = await jsonGet<{ engine?: string }>(`${A.base}/api/webui/m/${idB}/api/echo?after=attack`);
    check(
      "link: forged auth rejected, unknown peer told unpaired, real link stays up",
      attack.challenge && attack.closed && unknown.unpaired && unknown.closed && stillWorks.status === 200 && stillWorks.body.engine === "engine-B",
      `attack(challenge=${attack.challenge},closed=${attack.closed}) unknown(unpaired=${unknown.unpaired},closed=${unknown.closed})`,
    );
  }

  // ---- 5. relay A-B / A-C -------------------------------------------------
  {
    const inv = await jsonGet<{ invite: string }>(`${A.base}/api/webui/machines/invite`, { method: "POST" });
    const joined = await jsonGet<{ ok?: boolean }>(`${C.base}/api/webui/machines/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite: inv.body.invite }),
    });
    const listCInit = await machines(C.base);
    idC = listCInit.self.id;
    const ready = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      const lc = await machines(C.base);
      return (
        findMachine(la, idC)?.online === true &&
        findMachine(lb, idC)?.online === true &&
        findMachine(lc, idB)?.online === true &&
        findMachine(la, idB)?.online === true
      );
    }, 10_000, 100);
    const la = await machines(A.base);
    const lb = await machines(B.base);
    const lc = await machines(C.base);
    const bSeesC = findMachine(lb, idC);
    const cSeesB = findMachine(lc, idB);
    const aSeesB = findMachine(la, idB);
    const aSeesC = findMachine(la, idC);
    check(
      "relay: B sees C via A, C sees B via A, A's own direct entries stay direct",
      joined.status === 200 &&
        ready &&
        bSeesC?.via === idA &&
        cSeesB?.via === idA &&
        aSeesB?.via === null &&
        aSeesC?.via === null &&
        lb.machines.filter((m) => m.id === idC).length === 1 &&
        lc.machines.filter((m) => m.id === idB).length === 1,
      `B->C via ${bSeesC?.via}; C->B via ${cSeesB?.via}`,
    );
    const bToC = await jsonGet<{ engine?: string }>(`${B.base}/api/webui/m/${idC}/api/echo?relay=1`);
    const cToB = await jsonGet<{ engine?: string }>(`${C.base}/api/webui/m/${idB}/api/echo?relay=2`);
    check(
      "relay: one-hop requests B->C and C->B work",
      bToC.status === 200 && bToC.body.engine === "engine-C" && cToB.status === 200 && cToB.body.engine === "engine-B",
      `B->C ${bToC.body.engine}, C->B ${cToB.body.engine}`,
    );
    await jsonGet(`${C.base}/api/webui/machines/self`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "C-renamed" }),
    });
    const nameProp = await pollUntil(async () => {
      const lb2 = await machines(B.base);
      const la2 = await machines(A.base);
      return findMachine(lb2, idC)?.name === "C-renamed" && findMachine(la2, idC)?.name === "C-renamed";
    }, 5000, 100);
    check("relay: name change propagates C->A->B", nameProp);
  }

  // ---- 6. event tagging, relay subscription, loop prevention ---------------
  {
    const waitListener = await pollUntil(() => engA.listenerCount() > 0 && engB.listenerCount() > 0 && engC.listenerCount() > 0, 8000, 100);
    check("events: recorder subscribed to all fake engines", waitListener);
    const sseA = await openSse(`${A.base}/api/event`);
    const sseB = await openSse(`${B.base}/api/event`);
    const sseALocal = await openSse(`${A.base}/api/event?scope=local`);
    const sseBLocal = await openSse(`${B.base}/api/event?scope=local`);
    sseReaders.push(sseA, sseB, sseALocal, sseBLocal);

    const readyA = await sseA.waitFor((e) => e.type === "server.connected" && e.machine === idB, 8000);
    const readyAC = await sseA.waitFor((e) => e.type === "server.connected" && e.machine === idC, 8000);
    const readyB = await sseB.waitFor((e) => e.type === "server.connected" && e.machine === idA, 8000);
    const readyBC = await sseB.waitFor((e) => e.type === "server.connected" && e.machine === idC, 8000);
    check(
      "events: proxies subscribe to online machines (B and relayed C) while a browser is attached",
      !!readyA && !!readyAC && !!readyB && !!readyBC,
      `A<-B=${!!readyA} A<-C=${!!readyAC} B<-A=${!!readyB} B<-C(relay)=${!!readyBC}`,
    );

    const now = Date.now();
    const localId = `evt_local_${now}`;
    const bId = `evt_b_${now}`;
    const cId = `evt_c_${now}`;
    engA.emit({ id: localId, created: now, type: "session.updated", data: { sessionID: "ses_local_evt" } });
    engB.emit({ id: bId, created: now, type: "session.updated", data: { sessionID: "ses_b_evt" } });
    engC.emit({ id: cId, created: now, type: "session.updated", data: { sessionID: "ses_c_evt" } });
    const evLocal = await sseA.waitFor((e) => e.id === localId, 8000);
    const evB = await sseA.waitFor((e) => e.id === bId, 8000);
    const evC = await sseA.waitFor((e) => e.id === cId, 8000);
    const evBOnB = await sseB.waitFor((e) => e.id === cId, 8000);
    check(
      "events: local untagged; remote tagged with machine id (incl. relayed C); no loop duplicates",
      !!evLocal &&
        !("machine" in evLocal) &&
        evB?.machine === idB &&
        evC?.machine === idC &&
        evBOnB?.machine === idC &&
        sseA.events.filter((e) => e.id === cId).length === 1 &&
        sseB.events.filter((e) => e.id === cId).length === 1,
      `local.machine=${String(evLocal?.machine)} B=${evB?.machine} C=${evC?.machine} B<-C=${evBOnB?.machine}`,
    );

    // scope=local must not contain remote/forwarded events.
    const scopeId = `evt_scope_${now}`;
    engA.emit({ id: scopeId, created: now, type: "session.updated", data: { sessionID: "ses_scope_evt" } });
    const localGotScope = await sseALocal.waitFor((e) => e.id === scopeId, 5000);
    await sleep(300);
    const localGotRemoteB = sseALocal.events.some((e) => e.id === bId || e.machine !== undefined);
    const localGotRemoteC = sseBLocal.events.some((e) => e.id === cId || e.machine !== undefined);
    check(
      "events: scope=local returns only local events (no remote forwards, no loop)",
      !!localGotScope && !localGotRemoteB && !localGotRemoteC,
      `local=${!!localGotScope} remoteLeakA=${localGotRemoteB} remoteLeakB=${localGotRemoteC}`,
    );

    // Remote events must not enter the replay recorder on A.
    const replayRemote = await jsonGet<{ data?: Array<{ id?: string }> }>(`${A.base}/api/webui/replay?sessionID=ses_b_evt`);
    const replayLocal = await jsonGet<{ data?: Array<{ id?: string }> }>(`${A.base}/api/webui/replay?sessionID=ses_local_evt`);
    check(
      "events: remote events never enter the replay buffer; local ones still do",
      !(replayRemote.body.data ?? []).some((e) => e.id === bId) && (replayLocal.body.data ?? []).some((e) => e.id === localId),
      `remoteReplay=${(replayRemote.body.data ?? []).length} localReplay=${(replayLocal.body.data ?? []).length}`,
    );

    // machines.changed emitted on rename.
    const beforeCount = sseA.events.filter((e) => e.type === "webui.machines.changed").length;
    await jsonGet(`${B.base}/api/webui/machines/self`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "B-renamed" }),
    });
    const changedSeen = await pollUntil(() => sseA.events.filter((e) => e.type === "webui.machines.changed").length > beforeCount, 5000, 100);
    check("events: webui.machines.changed emitted to browsers on a name change", changedSeen);
  }

  // ---- 7. headers, denied routes, extensions ------------------------------
  {
    const hdrs = await jsonGet<{ headers?: Record<string, string> }>(`${A.base}/api/webui/m/${idB}/api/headers`, {
      headers: {
        cookie: "leak=1",
        authorization: "Bearer leak",
        "x-forwarded-for": "203.0.113.5",
        "x-custom": "keep-me",
      },
    });
    const got = hdrs.body.headers ?? {};
    check(
      "headers: cookie/authorization/x-forwarded-* stripped across the link; benign headers pass",
      hdrs.status === 200 &&
        !("cookie" in got) &&
        !("authorization" in got) &&
        !Object.keys(got).some((k) => k.startsWith("x-forwarded-")) &&
        got["x-custom"] === "keep-me",
      `keys=${Object.keys(got).join(",")}`,
    );

    const denied: Array<[string, string, RequestInit]> = [
      ["PUT settings", `${A.base}/api/webui/m/${idB}/api/webui/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" }],
      ["settings restart", `${A.base}/api/webui/m/${idB}/api/webui/settings/restart`, { method: "POST" }],
      ["login route", `${A.base}/api/webui/m/${idB}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
      ["login page", `${A.base}/api/webui/m/${idB}/login`, { method: "GET" }],
      ["update POST", `${A.base}/api/webui/m/${idB}/api/webui/update`, { method: "POST" }],
      ["telemetry PUT", `${A.base}/api/webui/m/${idB}/api/webui/telemetry`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" }],
      ["machines route", `${A.base}/api/webui/m/${idB}/api/webui/machines`, { method: "GET" }],
    ];
    let all403 = true;
    const statuses: string[] = [];
    for (const [label, url, init] of denied) {
      const r = await jsonGet(url, init);
      statuses.push(`${label}=${r.status}`);
      if (r.status !== 403) all403 = false;
    }
    const allowed = await jsonGet<{ ok?: boolean }>(`${A.base}/api/webui/m/${idB}/api/webui/status`);
    check(
      "policy: denied over link (settings/restart/auth/update/telemetry/machines) -> 403; others allowed",
      all403 && allowed.status === 200,
      `${statuses.join(" ")} status=${allowed.status}`,
    );

    const ext = await jsonGet<{ data?: Array<{ id: string; url?: string }> }>(`${A.base}/api/webui/m/${idB}/api/webui/extensions`);
    const extItem = ext.body.data?.find((e) => e.id === "machine-ext");
    const bundleUrl = extItem?.url ? `${A.base}/api/webui/m/${idB}${extItem.url}` : "";
    const bundle = bundleUrl ? await fetch(bundleUrl) : null;
    const bundleText = bundle ? await bundle.text() : "";
    const extC = await jsonGet<{ data?: unknown[] }>(`${A.base}/api/webui/m/${idC}/api/webui/extensions`);
    console.log(
      `[machines] extensions over link: B manifest=${JSON.stringify(ext.body.data?.map((e) => ({ id: e.id, url: e.url })))} ` +
        `bundle=${bundle?.status} ${bundle?.headers.get("content-type")} ${bundleText.length}b; C entries=${extC.body.data?.length ?? "?"}`,
    );
    check(
      "extensions: GET /api/webui/extensions through /api/webui/m/<id>/ returns that machine's manifest + bundle",
      ext.status === 200 &&
        !!extItem &&
        /^\/api\/webui\/extensions\/machine-ext\/bundle\.js\?v=/.test(extItem.url ?? "") &&
        bundle?.status === 200 &&
        (bundle.headers.get("content-type") ?? "").includes("text/javascript") &&
        bundleText.includes("__machineExtLoaded"),
      `B entries=${ext.body.data?.length} bundle=${bundle?.status}`,
    );
  }

  // ---- 8. 20 MB body with slow reader (bounded) ---------------------------
  {
    const size = 20 * 1024 * 1024;
    const rssABefore = rssMB(A.proc.pid);
    const rssBBefore = rssMB(B.proc.pid);
    const res = await fetch(`${A.base}/api/webui/m/${idB}/api/big?size=${size}`, { signal: AbortSignal.timeout(60_000) });
    const reader = res.body!.getReader();
    const hash = createHash("sha256");
    let total = 0;
    const first = await reader.read();
    if (first.value) {
      total += first.value.byteLength;
      hash.update(first.value);
    }
    // Pause: a correct credit window keeps both proxies near their baseline.
    await sleep(1200);
    const rssADuring = rssMB(A.proc.pid);
    const rssBDuring = rssMB(B.proc.pid);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        hash.update(value);
      }
    }
    const expected = createHash("sha256");
    {
      let offset = 0;
      const chunk = new Uint8Array(65536);
      while (offset < size) {
        const n = Math.min(65536, size - offset);
        const view = n === 65536 ? chunk : chunk.subarray(0, n);
        for (let j = 0; j < n; j++) view[j] = (offset + j) % 251;
        expected.update(view);
        offset += n;
      }
    }
    const digest = hash.digest("hex");
    const expectedDigest = expected.digest("hex");
    check(
      "20 MB download: intact through the link with slow reader; memory bounded by flow window",
      res.status === 200 &&
        total === size &&
        digest === expectedDigest &&
        rssADuring - rssABefore < 25 &&
        rssBDuring - rssBBefore < 25,
      `len=${total} shaOK=${digest === expectedDigest} rss A ${rssABefore.toFixed(0)}->${rssADuring.toFixed(0)}MB B ${rssBBefore.toFixed(0)}->${rssBDuring.toFixed(0)}MB`,
    );

    // 20 MB upload also crosses both link directions (credit applied to request body).
    const uploadStream = new ReadableStream<Uint8Array>({
      start(controller) {
        let offset = 0;
        const chunk = new Uint8Array(65536);
        for (;;) {
          if (offset >= size) {
            controller.close();
            return;
          }
          const n = Math.min(65536, size - offset);
          const view = n === 65536 ? chunk : chunk.subarray(0, n);
          for (let j = 0; j < n; j++) view[j] = (offset + j) % 251;
          offset += n;
          controller.enqueue(view.slice());
          if (offset >= size) {
            controller.close();
            return;
          }
        }
      },
    });
    const up = await jsonGet<{ len?: number; sha?: string }>(`${A.base}/api/webui/m/${idB}/api/upload`, {
      method: "POST",
      body: uploadStream,
      headers: { "content-type": "application/octet-stream" },
    });
    check(
      "20 MB upload: streamed intact in both directions",
      up.status === 200 && up.body.len === size && up.body.sha === expectedDigest,
      `len=${up.body.len} status=${up.status}`,
    );
  }

  // ---- 9. cancel propagation, SSE, WebSocket ------------------------------
  {
    const id1 = `cancel-ab-${Date.now()}`;
    const ac = new AbortController();
    const res = await fetch(`${A.base}/api/webui/m/${idB}/api/slow-cancel?id=${id1}`, { signal: ac.signal });
    const reader = res.body!.getReader();
    const first = await reader.read();
    ac.abort();
    await reader.cancel().catch(() => undefined);
    const aborted = await pollUntil(() => engB.wasCancelled(id1), 4000, 100);
    check("cancel: browser abort A->B aborts the fetch on B", !!first.value && aborted);

    const id2 = `cancel-ba-${Date.now()}`;
    const ac2 = new AbortController();
    const res2 = await fetch(`${B.base}/api/webui/m/${idA}/api/slow-cancel?id=${id2}`, { signal: ac2.signal });
    const reader2 = res2.body!.getReader();
    const first2 = await reader2.read();
    await reader2.cancel().catch(() => undefined);
    ac2.abort();
    const aborted2 = await pollUntil(() => engA.wasCancelled(id2), 4000, 100);
    check("cancel: abort B->A aborts the fetch on A", !!first2.value && aborted2);

    // SSE over the link
    const sseRes = await fetch(`${A.base}/api/webui/m/${idB}/api/sse`);
    const sseReader = sseRes.body!.getReader();
    let sseText = "";
    const gotTwo = await pollUntil(async () => {
      const { value, done } = await sseReader.read();
      if (done) return true;
      if (value) sseText += new TextDecoder().decode(value);
      return (sseText.match(/\{"n":/g) ?? []).length >= 3;
    }, 5000, 10);
    await sseReader.cancel().catch(() => undefined);
    check(
      "SSE: events stream incrementally over the link",
      sseRes.status === 200 && (sseRes.headers.get("content-type") ?? "").includes("text/event-stream") && gotTwo && sseText.includes('{"n":0}'),
      `saw=${(sseText.match(/\{"n":/g) ?? []).length} events`,
    );

    // WebSocket echo (direct A->B and relayed B->C through A)
    const wsEcho = async (url: string, label: string) => {
      return await new Promise<{ textOk: boolean; binaryOk: boolean; opened: boolean; error: string; close: string }>((resolve) => {
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        let stage = 0;
        let textOk = false;
        let binaryOk = false;
        let opened = false;
        let error = "";
        let close = "";
        const finish = () => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          resolve({ textOk, binaryOk, opened, error, close });
        };
        const timer = setTimeout(finish, 5000);
        ws.addEventListener("open", () => {
          opened = true;
          stage = 1;
          ws.send(`${label}-hello`);
        });
        ws.addEventListener("message", (ev) => {
          if (stage === 1 && ev.data === `${label}-hello`) {
            textOk = true;
            stage = 2;
            ws.send(new Uint8Array([1, 2, 3, 255]));
          } else {
            const bytes = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
            if (stage === 2 && bytes && bytes.length === 4 && bytes[0] === 1 && bytes[3] === 255) {
              binaryOk = true;
              clearTimeout(timer);
              finish();
            }
          }
        });
        ws.addEventListener("error", (ev) => {
          error = String((ev as unknown as { message?: string }).message ?? "error");
          clearTimeout(timer);
          finish();
        });
        ws.addEventListener("close", (ev) => {
          close = `${ev.code} ${ev.reason}`;
          clearTimeout(timer);
          finish();
        });
      });
    };
    const directWs = await wsEcho(`ws://127.0.0.1:${portA}/api/webui/m/${idB}/api/ws`, "direct");
    check("WebSocket: text + binary echo through a direct link", directWs.textOk && directWs.binaryOk, JSON.stringify(directWs));
    const relayWs = await wsEcho(`ws://127.0.0.1:${portB}/api/webui/m/${idC}/api/ws`, "relay");
    check("WebSocket: text + binary echo through one relay hop", relayWs.textOk && relayWs.binaryOk, JSON.stringify(relayWs));
  }

  // ---- 9b. read-state: server API, file, browser contexts, remote ext load --
  {
    // Unit: max-merge, prune to 5000 newest, debounced atomic 0600 write.
    const unitFile = join(SCRATCH, "readstate-unit.json");
    const unit = createReadState({ stateFile: unitFile, debounceMs: 50 });
    const bulk: Record<string, number> = {};
    for (let i = 0; i < 5001; i++) bulk[`ses_${i}`] = i + 1;
    const firstApply = unit.applyMarkers(bulk);
    const kept = unit.getMarkers();
    const lower = unit.applyMarkers({ ses_5000: 1 });
    const higher = unit.applyMarkers({ ses_5000: 9000 });
    await sleep(150);
    const fileOk = existsSync(unitFile) && (statSync(unitFile).mode & 0o777) === 0o600;
    const parsed = fileOk ? (JSON.parse(readFileSync(unitFile, "utf8")) as Record<string, number>) : {};
    check(
      "read-state unit: max-merge never backwards, prune to 5000 newest, debounced 0600 JSON",
      Object.keys(kept).length === 5000 &&
        !("ses_0" in kept) &&
        kept.ses_5000 === 5001 &&
        Object.keys(firstApply.changed).length === 5001 &&
        Object.keys(lower.changed).length === 0 &&
        unit.getMarkers().ses_5000 === 9000 &&
        higher.changed.ses_5000 === 9000 &&
        parsed.ses_5000 === 9000 &&
        Object.keys(parsed).length === 5000,
      `kept=${Object.keys(kept).length} file=${fileOk}`,
    );

    const initial = await jsonGet<{ markers?: Record<string, number> }>(`${A.base}/api/webui/read-state`);
    const base = Date.now() - 60_000;
    const sseRead = await openSse(`${A.base}/api/event`);
    sseReaders.push(sseRead);
    const postHigh = await jsonGet<{ markers?: Record<string, number> }>(`${A.base}/api/webui/read-state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markers: { ses_api_read: base } }),
    });
    const pushed = await sseRead.waitFor((e) => e.type === "webui.readState" && (e.data as { markers?: Record<string, number> })?.markers?.ses_api_read === base, 5000);
    const pushesBefore = sseRead.events.filter((e) => e.type === "webui.readState").length;
    const postLower = await jsonGet<{ markers?: Record<string, number> }>(`${A.base}/api/webui/read-state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markers: { ses_api_read: base - 5000 } }),
    });
    await sleep(350);
    const pushesAfter = sseRead.events.filter((e) => e.type === "webui.readState").length;
    const postHigher = await jsonGet<{ markers?: Record<string, number> }>(`${A.base}/api/webui/read-state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markers: { ses_api_read: base + 5000 } }),
    });
    const gotAfter = await jsonGet<{ markers?: Record<string, number> }>(`${A.base}/api/webui/read-state`);
    const invalid = await jsonGet<{ error?: string }>(`${A.base}/api/webui/read-state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markers: { ses_bad: "not-a-number" } }),
    });
    const big = await jsonGet<{ error?: string }>(`${A.base}/api/webui/read-state`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ markers: { ses_big: base }, pad: "x".repeat(300 * 1024) }),
    });
    const rsFile = join(A.env.XDG_STATE_HOME!, "opencode-webui", `read-state.sandbox-${portA}.json`);
    await sleep(400);
    const rsFileMode = existsSync(rsFile) ? statSync(rsFile).mode & 0o777 : 0;
    check(
      "read-state API: GET/POST {markers}, max-merge, change-only push, validation + body cap, 0600 file",
      initial.status === 200 &&
        !!initial.body.markers &&
        Object.keys(initial.body.markers).length === 0 &&
        postHigh.status === 200 &&
        postHigh.body.markers?.ses_api_read === base &&
        !!pushed &&
        postLower.body.markers?.ses_api_read === base &&
        pushesAfter === pushesBefore &&
        postHigher.body.markers?.ses_api_read === base + 5000 &&
        gotAfter.body.markers?.ses_api_read === base + 5000 &&
        invalid.status === 400 &&
        big.status === 413 &&
        rsFileMode === 0o600,
      `initial=${initial.status} pushed=${!!pushed} noPushLower=${pushesAfter === pushesBefore} invalid=${invalid.status} big=${big.status} file=${rsFileMode.toString(8)}`,
    );

    // Real browser: two isolated contexts against A; reading in A clears B.
    const readUpdated = Date.now() - 30_000;
    await runReadStateBrowserCheck(A.base, idB, readUpdated);
  }

  // ---- 10. offline 503 + reconnect after killing either side ---------------
  {
    await stopProxy("B");
    const offlineSeen = await pollUntil(async () => {
      const la = await machines(A.base);
      return findMachine(la, idB)?.online === false;
    }, 8000, 100);
    const offline = await jsonGet<{ error?: string; offline?: boolean }>(`${A.base}/api/webui/m/${idB}/api/echo`);
    check(
      "offline: 503 {offline:true} fast (<200 ms) once the link is down",
      offlineSeen && offline.status === 503 && offline.body.offline === true && offline.ms < 200,
      `status=${offline.status} offline=${offline.body.offline} ${offline.ms}ms`,
    );
    B = await restartProxy(B);
    const backOnline = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return findMachine(la, idB)?.online === true && findMachine(lb, idA)?.online === true;
    }, 15_000, 100);
    const afterRestart = await jsonGet<{ engine?: string }>(`${A.base}/api/webui/m/${idB}/api/echo?reconnected=1`);
    check(
      "reconnect: killed joining side restarts, reconnects and serves again",
      backOnline && afterRestart.status === 200 && afterRestart.body.engine === "engine-B",
      `online=${backOnline} status=${afterRestart.status}`,
    );

    A = await restartProxy(A);
    const aBack = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return findMachine(la, idB)?.online === true && findMachine(lb, idA)?.online === true;
    }, 20_000, 100);
    const afterA = await jsonGet<{ engine?: string }>(`${B.base}/api/webui/m/${idA}/api/echo?afterA=1`);
    check(
      "reconnect: killed accepting side restarts; dialer reconnects on its own",
      aBack && afterA.status === 200 && afterA.body.engine === "engine-A",
      `online=${aBack} status=${afterA.status}`,
    );
  }

  // ---- 11. unpair: online both sides, offline forgets on next connect ------
  {
    const bNow = await machines(B.base);
    const delOnline = await jsonGet<{ ok?: boolean }>(`${A.base}/api/webui/machines/${idB}`, { method: "DELETE" });
    const onlineUnpair = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return !findMachine(la, idB) && !findMachine(lb, idA);
    }, 6000, 100);
    check(
      "unpair: DELETE online removes the peer on both sides (other side told)",
      delOnline.status === 200 && onlineUnpair && bNow.self.id !== idA,
      `A->gone${onlineUnpair} B->A=${!!findMachine(await machines(B.base), idA)}`,
    );
    await sleep(1200);
    const lbAfter = await machines(B.base);
    check("unpair: unpaired dialer stays disconnected (no reconnect)", !findMachine(lbAfter, idA));

    // Offline unpair: stop C, delete from A, restart C; A rejects and C forgets.
    await stopProxy("C");
    const cOffline = await pollUntil(async () => {
      const la = await machines(A.base);
      return findMachine(la, idC)?.online === false;
    }, 6000, 100);
    const delOffline = await jsonGet<{ ok?: boolean }>(`${A.base}/api/webui/machines/${idC}`, { method: "DELETE" });
    const cOnA = await machines(A.base);
    const C2 = await restartProxy(C);
    const forgot = await pollUntil(async () => {
      const lc2 = await machines(C2.base);
      return !findMachine(lc2, idA);
    }, 12_000, 100);
    await sleep(1200);
    const cStay = await machines(C2.base);
    const aStay = await machines(A.base);
    check(
      "unpair: offline peer is removed and forgets the pair when it next connects",
      cOffline && delOffline.status === 200 && !findMachine(cOnA, idC) && forgot && !findMachine(cStay, idA) && !findMachine(aStay, idC),
      `offline=${cOffline} forgot=${forgot}`,
    );
  }

  // ---- 12. mesh: who decides, encrypted only, kept address, replay, one-sided
  {
    check(
      "mesh intro retry: only declined and unpaired are final; busy, unavailable and already keep the backoff",
      isFinalIntroductionDecline("introduction declined: declined") &&
        isFinalIntroductionDecline("introduction declined: unpaired") &&
        !isFinalIntroductionDecline("introduction declined: busy") &&
        !isFinalIntroductionDecline("introduction declined: unavailable") &&
        !isFinalIntroductionDecline("introduction declined: already") &&
        !isFinalIntroductionDecline("introduction timed out") &&
        !isFinalIntroductionDecline(undefined),
      "declined/unpaired final; busy/unavailable/already/timeout retry",
    );
    const engX = new FakeEngine("engine-X");
    const engY = new FakeEngine("engine-Y");
    const engZ = new FakeEngine("engine-Z");
    enginesList.push(engX, engY, engZ);
    const portX = freePort();
    const portY = freePort();
    const portZ = freePort();
    let X = await startProxy("X", portX, engX.url);
    let Y = await startProxy("Y", portY, engY.url);
    let Z = await startProxy("Z", portZ, engZ.url);
    const idX = (await machines(X.base)).self.id;
    const idY = (await machines(Y.base)).self.id;
    const idZ = (await machines(Z.base)).self.id;
    const readStateFile = (h: ProxyHandle): Record<string, any> =>
      JSON.parse(readFileSync(h.stateFile, "utf8")) as Record<string, any>;
    const ownApprovals = async (h: ProxyHandle, selfId: string, kind: string): Promise<Record<string, any>[]> => {
      const r = await jsonGet<{ pending?: Record<string, any>[]; recent?: Record<string, any>[] }>(`${h.base}/api/webui/approvals`);
      if (r.status !== 200) return [];
      const all = [...(r.body.pending ?? []), ...(r.body.recent ?? [])];
      return all.filter((p) => p.kind === kind && p.decidingMachineId === selfId);
    };
    const ownPending = async (h: ProxyHandle, selfId: string, kind: string): Promise<Record<string, any>[]> =>
      (await ownApprovals(h, selfId, kind)).filter((p) => p.status === "pending");
    const pairFresh = async (a: ProxyHandle, b: ProxyHandle): Promise<boolean> => {
      const inv = await jsonGet<{ invite?: string }>(`${a.base}/api/webui/machines/invite`, { method: "POST" });
      if (inv.status !== 200 || !inv.body.invite) return false;
      const joined = await jsonGet<{ ok?: boolean }>(`${b.base}/api/webui/machines/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invite: inv.body.invite }),
      });
      return joined.status === 200 && joined.body.ok === true;
    };

    // 5. Receivers decide (ask = one approval there), introducer asks nothing.
    const pairedXY = await pairFresh(X, Y);
    const pairedYZ = await pairFresh(Y, Z);
    const pendingX = await pollUntil(async () => (await ownPending(X, idX, "machine_introduce")).length === 1, 12_000, 120);
    const pendingZ = await pollUntil(async () => (await ownPending(Z, idZ, "machine_introduce")).length === 1, 12_000, 120);
    const introPendingX = await ownPending(X, idX, "machine_introduce");
    const introPendingZ = await ownPending(Z, idZ, "machine_introduce");
    const introducerApprovals = await ownApprovals(Y, idY, "machine_introduce");
    const beforeDirect = findMachine(await machines(X.base), idZ);
    check(
      "mesh intro: each receiving machine on ask gets one approval; introducer gets none; nothing paired before approval",
      pairedXY && pairedYZ && pendingX && pendingZ &&
        introPendingX.length === 1 && introPendingZ.length === 1 &&
        introducerApprovals.length === 0 &&
        (!beforeDirect || beforeDirect.via === idY || beforeDirect.online === false),
      `pending X=${introPendingX.length} Z=${introPendingZ.length} Y=${introducerApprovals.length} before=${JSON.stringify(beforeDirect ?? null)}`,
    );
    const approveIntro = async (h: ProxyHandle, id: string): Promise<number> => {
      const r = await jsonGet<{ ok?: boolean; status?: string }>(`${h.base}/api/webui/approvals/${encodeURIComponent(id)}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      });
      return r.status;
    };
    const ax = introPendingX[0] ? await approveIntro(X, String(introPendingX[0].id)) : 0;
    await sleep(700);
    const xzBeforeZ = findMachine(await machines(X.base), idZ);
    const zxBeforeZ = findMachine(await machines(Z.base), idX);
    const stillNotDirect = (!xzBeforeZ || xzBeforeZ.via !== null || xzBeforeZ.online === false) &&
      (!zxBeforeZ || zxBeforeZ.via !== null || zxBeforeZ.online === false);
    const az = introPendingZ[0] ? await approveIntro(Z, String(introPendingZ[0].id)) : 0;
    const directMesh = await pollUntil(async () => {
      const rx = findMachine(await machines(X.base), idZ);
      const rz = findMachine(await machines(Z.base), idX);
      return !!rx && !!rz && rx.via === null && rz.via === null && rx.online === true && rz.online === true && rx.encrypted === true && rz.encrypted === true;
    }, 15_000, 120);
    const recapX = await ownApprovals(X, idX, "machine_introduce");
    const recapZ = await ownApprovals(Z, idZ, "machine_introduce");
    const recapY = await ownApprovals(Y, idY, "machine_introduce");
    check(
      "mesh intro: approving one side waits; approving the other lets the remembered introduction run; one approval each, none on introducer",
      ax === 200 && az === 200 && stillNotDirect && directMesh &&
        recapX.length === 1 && recapZ.length === 1 && recapY.length === 0,
      `ax=${ax} az=${az} notBefore=${stillNotDirect} direct=${directMesh} approvals X=${recapX.length} Z=${recapZ.length} Y=${recapY.length}`,
    );

    // 2. Announced addresses no longer overwrite the working dial address.
    const stX0 = readStateFile(X);
    const origDial = typeof stX0.peers?.[idZ]?.dialUrl === "string" ? (stX0.peers[idZ].dialUrl as string) : "";
    const zRawBeforeFake = readFileSync(Z.stateFile, "utf8");
    await stopProxy("Z");
    const fakeTailscale = `http://100.64.9.9:${portZ}`;
    const stZFake = JSON.parse(zRawBeforeFake) as Record<string, any>;
    stZFake.self.observedUrls = [fakeTailscale];
    writeFileSync(Z.stateFile, JSON.stringify(stZFake, null, 2) + "\n");
    Z = await restartProxy(Z);
    const addressesUpdated = await pollUntil(async () => {
      const st = readStateFile(X);
      const addrs = st.peers?.[idZ]?.addresses ?? [];
      return addrs.some((a: any) => a.url === fakeTailscale);
    }, 12_000, 120);
    const stXAfter = readStateFile(X);
    const xPeerZ = stXAfter.peers?.[idZ] ?? {};
    const keptDial = xPeerZ.dialUrl === origDial && origDial.length > 0 && origDial !== fakeTailscale;
    check(
      "mesh addresses: announced list updates (a better-ranked address appears) but the paired/working address stays the dial candidate",
      addressesUpdated && keptDial &&
        (xPeerZ.addresses ?? []).some((a: any) => a.url === fakeTailscale) &&
        (xPeerZ.addresses ?? []).some((a: any) => a.url === origDial),
      `dialUrl=${String(xPeerZ.dialUrl)} orig=${origDial} addrs=${JSON.stringify(xPeerZ.addresses)}`,
    );
    await stopProxy("Z");
    writeFileSync(Z.stateFile, zRawBeforeFake);
    Z = await restartProxy(Z);
    await pollUntil(async () => {
      const rx = findMachine(await machines(X.base), idZ);
      const rz = findMachine(await machines(Z.base), idX);
      return rx?.online === true && rz?.online === true;
    }, 12_000, 120);

    // 1. An introduced peer never dials a plain address, even when it ranks higher.
    const lanIp = Object.values(networkInterfaces())
      .flat()
      .find((e) => e && !e.internal && e.family === "IPv4")?.address;
    let stubHits = 0;
    let stub: ReturnType<typeof Bun.serve> | null = null;
    if (lanIp) {
      stub = Bun.serve({
        hostname: "0.0.0.0",
        port: 0,
        fetch(req, srv) {
          stubHits++;
          if ((req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
            srv.upgrade(req, { data: {} });
            return;
          }
          return new Response("plain");
        },
        websocket: {
          message() {
            /* nothing */
          },
        },
      });
    }
    try {
      const xRawBeforePlain = readFileSync(X.stateFile, "utf8");
      const zRawBeforePlain = readFileSync(Z.stateFile, "utf8");
      await stopProxy("X");
      await stopProxy("Z");
      if (lanIp && stub) {
        const plainUrl = `http://${lanIp}:${stub.port}`;
        const stXPlain = JSON.parse(xRawBeforePlain) as Record<string, any>;
        stXPlain.peers[idZ].addresses = [
          { url: plainUrl, kind: "local" },
          { url: Z.base, kind: "loopback" },
        ];
        stXPlain.peers[idZ].dialUrl = plainUrl;
        stXPlain.peers[idZ].encrypted = false;
        writeFileSync(X.stateFile, JSON.stringify(stXPlain, null, 2) + "\n");
        X = await restartProxy(X);
        await sleep(1800);
        const rowZ = findMachine(await machines(X.base), idZ);
        check(
          "mesh encrypted: an introduced peer never connects over a plain http address (encrypted candidates first)",
          stubHits === 0 && (!rowZ || rowZ.online === false),
          `plain=${plainUrl} stubHits=${stubHits} row=${JSON.stringify(rowZ ?? null)}`,
        );
      }
      await stopProxy("X");
      writeFileSync(X.stateFile, xRawBeforePlain);
      writeFileSync(Z.stateFile, zRawBeforePlain);
      X = await restartProxy(X);
      Z = await restartProxy(Z);
      await pollUntil(async () => {
        const rx = findMachine(await machines(X.base), idZ);
        const rz = findMachine(await machines(Z.base), idX);
        return rx?.online === true && rz?.online === true && rx.encrypted === true && rz.encrypted === true;
      }, 12_000, 120);
    } finally {
      try {
        stub?.stop(true);
      } catch {
        /* ignore */
      }
    }

    // 6 (one-sided). One side stored the introduced peer and never connected,
    // the other side has no peer: retry re-introduces with a fresh secret.
    const xRawBeforeOneSided = readFileSync(X.stateFile, "utf8");
    const stXOne = JSON.parse(xRawBeforeOneSided) as Record<string, any>;
    const oldSecret = String(stXOne.peers[idZ]?.secret ?? "");
    await stopProxy("X");
    await stopProxy("Y");
    await stopProxy("Z");
    stXOne.peers[idZ].lastSeen = null;
    stXOne.peers[idZ].encrypted = false;
    stXOne.peers[idZ].dialUrl = null;
    stXOne.peers[idZ].addresses = [];
    const stZOne = readStateFile(Z);
    delete stZOne.peers[idX];
    writeFileSync(X.stateFile, JSON.stringify(stXOne, null, 2) + "\n");
    writeFileSync(Z.stateFile, JSON.stringify(stZOne, null, 2) + "\n");
    X = await restartProxy(X);
    Y = await restartProxy(Y);
    Z = await restartProxy(Z);
    const oneSidedDone = await pollUntil(async () => {
      const rx = findMachine(await machines(X.base), idZ);
      const rz = findMachine(await machines(Z.base), idX);
      if (!rx || !rz || rx.via !== null || rz.via !== null || rx.online !== true || rz.online !== true) return false;
      const sx = readStateFile(X);
      const sz = readStateFile(Z);
      const newSecret = String(sx.peers?.[idZ]?.secret ?? "");
      return newSecret.length >= 16 && newSecret !== oldSecret && newSecret === String(sz.peers?.[idX]?.secret ?? "");
    }, 20_000, 150);
    const stXAfterOne = readStateFile(X);
    const stZAfterOne = readStateFile(Z);
    check(
      "mesh one-sided: an introduced peer that never connected is introduced again with a fresh secret and both sides end paired",
      oneSidedDone && !!oldSecret &&
        String(stXAfterOne.peers?.[idZ]?.secret ?? "") !== oldSecret &&
        String(stXAfterOne.peers?.[idZ]?.secret ?? "") === String(stZAfterOne.peers?.[idX]?.secret ?? "") &&
        stXAfterOne.peers?.[idZ]?.origin === "introduced",
      `old=${oldSecret.slice(0, 6)} new=${String(stXAfterOne.peers?.[idZ]?.secret ?? "").slice(0, 6)}`,
    );

    // 5b. Losing a pair through mesh/unpair is decided on that machine: ask waits.
    const delAll = await jsonGet<{ ok?: boolean; scope?: string }>(`${X.base}/api/webui/machines/${idZ}?scope=all`, {
      method: "DELETE",
    });
    const unpairPending = await pollUntil(async () => (await ownPending(Y, idY, "machine_unpair")).length === 1, 10_000, 120);
    const pendingUnpairY = await ownPending(Y, idY, "machine_unpair");
    const yStillHasZ = findMachine(await machines(Y.base), idZ)?.online === true;
    const xGoneZ = !findMachine(await machines(X.base), idZ);
    const zGoneX = !findMachine(await machines(Z.base), idX);
    check(
      "mesh unpair: the machine losing the pair on ask keeps it until one approval there",
      delAll.status === 200 && unpairPending && pendingUnpairY.length === 1 && yStillHasZ && xGoneZ && zGoneX,
      `del=${delAll.status} pending=${pendingUnpairY.length} yHasZ=${yStillHasZ} xGone=${xGoneZ} zGone=${zGoneX}`,
    );
    const approveUnpairStatus = pendingUnpairY[0] ? await approveIntro(Y, String(pendingUnpairY[0].id)) : 0;
    const yLostZ = await pollUntil(async () => {
      const ly = await machines(Y.base);
      const lz = await machines(Z.base);
      return !findMachine(ly, idZ) && !findMachine(lz, idY);
    }, 10_000, 120);
    const yStateAfterUnpair = readStateFile(Y);
    const yGlobalAfterUnpair = yStateAfterUnpair.globalUnpairs?.[idZ];
    const unpairAt = typeof yGlobalAfterUnpair?.at === "number" ? (yGlobalAfterUnpair.at as number) : 0;
    check(
      "mesh unpair: approving on that machine removes the pair there and tells the target",
      approveUnpairStatus === 200 && yLostZ && unpairAt > 0 && findMachine(await machines(Y.base), idX)?.online === true,
      `approve=${approveUnpairStatus} lost=${yLostZ} at=${unpairAt}`,
    );

    // 4. Unpair replay ignores a pair added later and stops after confirmation.
    const rePairedXZ = await pairFresh(X, Z);
    const freshXZ = await pollUntil(async () => {
      const rx = findMachine(await machines(X.base), idZ);
      const rz = findMachine(await machines(Z.base), idX);
      return rePairedXZ && !!rx && !!rz && rx.online === true && rz.online === true && rx.via === null && rz.via === null;
    }, 12_000, 120);
    const stXRepair = readStateFile(X);
    const addedAt = Number(stXRepair.peers?.[idZ]?.addedAt ?? 0);
    const yHoldsOld = !!readStateFile(Y).globalUnpairs?.[idZ];
    Y = await restartProxy(Y);
    const yLinkBack = await pollUntil(async () => findMachine(await machines(Y.base), idX)?.online === true, 12_000, 120);
    const replayIgnored = await pollUntil(async () => {
      const stY = readStateFile(Y);
      return !stY.globalUnpairs?.[idZ];
    }, 10_000, 120);
    const stXFinal = readStateFile(X);
    const rxFinal = findMachine(await machines(X.base), idZ);
    const rzFinal = findMachine(await machines(Z.base), idX);
    check(
      "mesh unpair replay: unpair sent with its time ignores a newer pair; confirmation stops replaying",
      freshXZ && addedAt > unpairAt && yHoldsOld && yLinkBack && replayIgnored &&
        !!stXFinal.peers?.[idZ] && rxFinal?.online === true && rzFinal?.online === true &&
        !readStateFile(Y).globalUnpairs?.[idZ],
      `fresh=${freshXZ} addedAt>unpairAt=${addedAt > unpairAt} yHeldOld=${yHoldsOld} link=${yLinkBack} stopped=${replayIgnored} XhasZ=${!!stXFinal.peers?.[idZ]}`,
    );
  }
}

try {
  await run();
} catch (err) {
  failed++;
  console.log(`FAIL setup/fatal — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  for (const s of sseReaders) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  sseReaders = [];
  for (const name of [...proxies.keys()]) {
    await stopProxy(name);
  }
  for (const eng of enginesList) eng.stop();
  try {
    chmodSync(SCRATCH, 0o700);
  } catch {
    /* ignore */
  }
  try {
    rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nRESULT: ${passed} pass · ${failed} fail → exit ${failed > 0 ? 1 : 0}`);
process.exit(failed > 0 ? 1 : 0);
