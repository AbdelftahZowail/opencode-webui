#!/usr/bin/env bun
/**
 * Connection-state regression check (Task A):
 * - optimistic start: no reconnect strip while healthy, no extra health polls
 * - a transient SSE drop that heals at once shows nothing
 * - engine stop/start: strip appears only after a real failed probe, clears
 *   without refresh; failed sends keep text/attachments/pastes, remove the
 *   optimistic turn, start unconfirmed ("Checking…"), and only after a clean
 *   >=10 s recheck say "Not sent" — never resent later
 * - every send kind fails cleanly (prompt, files, command, shell, draft)
 * - proxy stop/start: strip is a thin non-blocking status line, page stays
 *   usable, recovery clears without reload
 * - boot with the engine down: strip shows, shell is usable, engine start
 *   recovers and loads the transcript without reload
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectPage, Cdp, launchChrome, freePort, sleep } from "./dom-harness";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = join(tmpdir(), "opencode", `conn-check-${process.pid}-${Date.now()}`);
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
writeFileSync(join(dirs.config, "opencode", "opencode.jsonc"), JSON.stringify({ plugin: [] }));
const pngPath = join(SCRATCH, "attach.png");
writeFileSync(
  pngPath,
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  ),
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
  } catch {
    /* already gone */
  }
  for (let i = 0; i < 50 && pidAlive(pid); i++) await sleep(100);
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(100);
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
let service: { url: string; password?: string; pid?: number } | null = null;

async function startEngine(): Promise<{ url: string; password?: string; pid?: number }> {
  const engineBin = process.env.OPENCODE_ENGINE_BIN ?? Bun.which("opencode2");
  if (!engineBin || !existsSync(engineBin)) throw new Error("opencode2 engine binary not found");
  engineProc = Bun.spawn(
    [engineBin, "serve", "--hostname", "127.0.0.1", "--port", String(enginePort), "--service"],
    { cwd: dirs.cwd, env: baseEnv, stdio: ["ignore", "ignore", "ignore"] },
  );
  const serviceFile = join(dirs.state, "opencode", "service.json");
  let info: { url: string; password?: string; pid?: number } | null = null;
  for (let i = 0; i < 240; i++) {
    try {
      const parsed = JSON.parse(readFileSync(serviceFile, "utf8")) as { url: string; password?: string; pid?: number };
      if (parsed.url && parsed.pid === engineProc.pid) {
        info = parsed;
        break;
      }
    } catch {
      /* wait */
    }
    await sleep(100);
  }
  if (!info) throw new Error("isolated engine did not register service.json");
  return info;
}

async function startProxy(): Promise<void> {
  if (!service) throw new Error("no engine service");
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
      if (r.ok) return;
    } catch {
      /* wait */
    }
    await sleep(100);
  }
  throw new Error("isolated proxy did not come up");
}

const ev = async (expr: string): Promise<unknown> => cdp!.evaluate(expr);
const evJson = async <T = Record<string, unknown>>(expr: string): Promise<T> =>
  JSON.parse(String(await ev(expr))) as T;

async function waitExpr(expr: string, timeoutMs = 15000, intervalMs = 120): Promise<boolean> {
  const r = await cdp!.waitFor(expr, { timeoutMs, intervalMs });
  return r.ok;
}

async function stripInfo() {
  return evJson<{
    present: boolean;
    role?: string;
    live?: string;
    state?: string;
    text?: string;
    height?: number;
    position?: string;
    pointerEvents?: string;
    buttons?: string[];
    fullscreen?: boolean;
  }>(`(() => {
    const el = document.querySelector("[data-oc-reconnect]");
    if (!el) return JSON.stringify({ present: false });
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return JSON.stringify({
      present: true,
      role: el.getAttribute("role"),
      live: el.getAttribute("aria-live"),
      state: el.getAttribute("data-oc-reconnect-state"),
      text: (el.innerText || "").replace(/\\s+/g, " ").trim(),
      height: Math.round(r.height),
      position: cs.position,
      pointerEvents: cs.pointerEvents,
      buttons: [...el.querySelectorAll("button")].map((b) => (b.innerText || "").trim()),
      fullscreen: r.height >= innerHeight - 1 || r.width >= innerWidth && r.height >= innerHeight * 0.5,
    });
  })()`);
}

async function sendErrorText(): Promise<string> {
  return String(await ev(`(document.querySelector("[data-oc-send-error]")?.innerText || "")`));
}

async function setComposer(value: string): Promise<void> {
  await ev(`(() => {
    const ta = document.querySelector("[data-oc-composer-input]");
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(value)});
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(80);
}

async function clickSend(): Promise<void> {
  await ev(`(() => { const b = document.querySelector("[data-oc-composer-send]"); if (b && !b.disabled) b.click(); return !!b; })()`);
}

async function rowCount(): Promise<number> {
  return Number(await ev(`document.querySelectorAll("[data-oc-transcript] [data-message-id]").length`));
}

async function composerValue(): Promise<string> {
  return String(await ev(`document.querySelector("[data-oc-composer-input]")?.value ?? ""`));
}

async function attachImage(): Promise<boolean> {
  await cdp!.call("DOM.enable");
  const doc = (await cdp!.call("DOM.getDocument", { depth: 0 })) as { root: { nodeId: number } };
  const q = (await cdp!.call("DOM.querySelector", {
    nodeId: doc.root.nodeId,
    selector: "[data-oc-composer-attach-input]",
  })) as { nodeId: number };
  if (!q.nodeId) return false;
  await cdp!.call("DOM.setFileInputFiles", { nodeId: q.nodeId, files: [pngPath] });
  return waitExpr(`!!document.querySelector("[data-oc-composer-attachments] img")`, 8000);
}

async function stripStatusCount(): Promise<number> {
  return Number(await ev(`window.__statusFetches || 0`));
}

const INIT_SCRIPT = `(() => {
  window.__stripSeen = false;
  window.__stripStates = [];
  window.__statusFetches = 0;
  const tick = () => {
    const el = document.querySelector("[data-oc-reconnect]");
    if (el) {
      window.__stripSeen = true;
      const s = el.getAttribute("data-oc-reconnect-state") || "";
      if (s && !window.__stripStates.includes(s)) window.__stripStates.push(s);
    }
  };
  new MutationObserver(tick).observe(document, { childList: true, subtree: true, attributes: true });
  document.addEventListener("DOMContentLoaded", tick);
  const origFetch = window.fetch;
  const streams = new Set();
  window.fetch = function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    if (url.includes("/api/webui/status")) window.__statusFetches++;
    const c = new AbortController();
    if (init && init.signal) {
      if (init.signal.aborted) c.abort();
      else init.signal.addEventListener("abort", () => { try { c.abort(); } catch {} }, { once: true });
    }
    const rec = { url, c };
    if (url.includes("/api/event")) streams.add(rec);
    const p = origFetch.call(this, input, Object.assign({}, init || {}, { signal: c.signal }));
    if (!url.includes("/api/event")) p.finally(() => streams.delete(rec)).catch(() => undefined);
    return p;
  };
  window.__dropEventStream = () => {
    let n = 0;
    for (const r of [...streams]) { try { r.c.abort(); n++; } catch {} }
    streams.clear();
    return n;
  };
})();`;

try {
  service = await startEngine();
  await startProxy();

  // Seed a two-message session.
  const sessionID = "ses_conncheck00000000001";
  const now = Date.now();
  const seed = await fetch(`${proxyUrl}/api/experimental/session/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      info: {
        id: sessionID,
        projectID: "proj_conncheck",
        title: "Connection check",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, updated: now + 1000 },
        location: { directory: dirs.cwd },
      },
      messages: [
        { id: "msg_conn000000000001", time: { created: now }, type: "user", text: "CONN_SEED_USER" },
        {
          id: "msg_conn000000000002",
          time: { created: now + 500, completed: now + 1000 },
          type: "assistant",
          agent: "build",
          model: { id: "test", providerID: "test" },
          content: [{ type: "text", text: "CONN_SEED_ANSWER" }],
        },
      ],
      location: { directory: dirs.cwd },
    }),
  });
  if (!seed.ok) throw new Error(`seed import failed: ${seed.status} ${await seed.text()}`);

  const cmdRes = await fetch(`${proxyUrl}/api/command`).then((r) => r.json() as Promise<{ data?: Array<{ name?: string }> }>);
  const builtin = new Set([
    "new", "sessions", "cd", "move", "undo", "redo", "thinking", "timestamps", "streaming", "rename",
    "fork", "export", "copy", "compact", "connect", "models", "variants", "agents", "themes", "skills",
    "diff", "timeline", "stats",
  ]);
  const commandName = (cmdRes.data ?? []).map((c) => c.name ?? "").find((n) => n && !builtin.has(n)) ?? "init";

  chrome = launchChrome({ debugPort: freePort(), windowSize: "1280,900" });
  cdp = new Cdp(await connectPage(chrome.debugPort));
  await cdp.open();
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Network.enable");
  await cdp.call("DOM.enable");
  await cdp.call("Log.enable");
  await cdp.call("Emulation.setDeviceMetricsOverride", {
    width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844,
  });
  await cdp.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });

  const sessionUrl = `${proxyUrl}/session/${sessionID}`;
  await cdp.call("Page.navigate", { url: sessionUrl });
  const loaded = await waitExpr(
    `document.querySelectorAll("[data-oc-transcript] [data-message-id]").length >= 2 && document.body.innerText.includes("CONN_SEED_ANSWER")`,
    20000,
  );
  check("healthy boot renders transcript", loaded);
  await sleep(600);
  const bootStrip = await stripInfo();
  const bootSeen = (await ev("!!window.__stripSeen")) as boolean;
  const statusBoot = await stripStatusCount();
  check("optimistic start: no strip ever shown while healthy", !bootSeen && !bootStrip.present);
  await sleep(2600);
  check("no extra health traffic while healthy", (await stripStatusCount()) === statusBoot, `${statusBoot} -> ${await stripStatusCount()}`);

  // A transient stream drop that heals at once shows nothing.
  const dropped = Number(await ev("window.__dropEventStream()"));
  await sleep(1400);
  const healSeen = (await ev("!!window.__stripSeen")) as boolean;
  check("transient SSE drop heals without showing the strip", dropped > 0 && !healSeen, `dropped=${dropped} seen=${healSeen}`);

  // Stage a collapsed paste + an image attachment + text on the healthy page.
  await ev(`(() => {
    const ta = document.querySelector("[data-oc-composer-input]");
    const lines = Array.from({ length: 20 }, (_, i) => "pasted line " + (i + 1)).join("\\n");
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { getData: (t) => (t === "text/plain" ? lines : ""), items: [], files: [] } });
    ta.dispatchEvent(e);
    return true;
  })()`);
  const pasteStaged = await waitExpr(`!!document.querySelector("[data-oc-composer-paste]")`, 4000);
  const attached = await attachImage();
  await setComposer("[Pasted ~20 lines] hello");
  check("collapsed paste + attachment staged before failed send", pasteStaged && attached);

  const rowsBefore = await rowCount();
  const sessionsBefore = await fetch(`${proxyUrl}/api/session?limit=50`).then((r) => r.json() as Promise<{ data?: unknown[] }>);
  const sessionCountBefore = sessionsBefore.data?.length ?? 0;

  // Stop the engine: a send fails, the failed probe shows the strip.
  await killProc(engineProc);
  engineProc = null;
  await sleep(250);
  await clickSend();
  const failedPrompt = await waitExpr(
    `!!document.querySelector("[data-oc-send-error]") && /checking whether this message was delivered/i.test(document.querySelector("[data-oc-send-error]").innerText)`,
    10000,
  );
  const stripShown = await waitExpr(`!!document.querySelector("[data-oc-reconnect]")`, 10000);
  check("engine down: failed prompt is unconfirmed (Checking…), not falsely Not sent", failedPrompt, await sendErrorText());
  check("engine down: strip appears after failed probe", stripShown && (await stripInfo()).state === "service", JSON.stringify(await stripInfo()));

  const st = await stripInfo();
  const geomOk =
    st.present &&
    st.role === "status" &&
    st.live === "polite" &&
    typeof st.height === "number" &&
    st.height <= 48 &&
    st.position === "fixed" &&
    st.pointerEvents === "none" &&
    !st.fullscreen;
  check("strip is a thin non-blocking status line", geomOk, JSON.stringify(st));
  const retryShown = (st.buttons ?? []).some((b) => b === "Retry now");
  check('strip has a "Retry now" button', retryShown, JSON.stringify(st.buttons));

  const composerAfter = await composerValue();
  const pasteKept = (await ev(`document.querySelectorAll("[data-oc-composer-paste]").length`)) as number;
  const attachKept = (await ev(`document.querySelectorAll("[data-oc-composer-attachments] img").length`)) as number;
  const rowsAfter = await rowCount();
  const localRows = (await ev(`document.querySelectorAll("[data-message-id^='msg_local_'], [data-oc-message-id^='msg_local_']").length`)) as number;
  check("failed send keeps compact text in composer", composerAfter === "[Pasted ~20 lines] hello", composerAfter);
  check("failed send keeps collapsed paste and attachments", pasteKept === 1 && attachKept === 1, `paste=${pasteKept} attach=${attachKept}`);
  check("failed send leaves no optimistic transcript row", rowsAfter === rowsBefore && localRows === 0, `rows ${rowsBefore}->${rowsAfter}`);

  // Controls remain clickable / typable while the strip shows.
  const controlsOk = (await ev(`(() => {
    const ta = document.querySelector("[data-oc-composer-input]");
    const r = ta.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === ta || ta.contains(hit));
  })()`)) as boolean;
  check("strip covers no control (composer hit-test)", controlsOk);
  await ev(`document.querySelector("[data-oc-composer-input]").focus()`);
  await cdp.call("Input.insertText", { text: "!" });
  const typed = await waitExpr(`document.querySelector("[data-oc-composer-input]")?.value.endsWith("!")`, 3000);
  check("typing works while the strip shows", typed, await composerValue());

  const statusBeforeRetry = await stripStatusCount();
  await ev(`[...document.querySelectorAll("[data-oc-reconnect] button")].find((b) => b.innerText.includes("Retry now"))?.click()`);
  await sleep(400);
  check("Retry now triggers a probe and stays visible while down", (await stripStatusCount()) > statusBeforeRetry && (await stripInfo()).present);

  // Clear the composer for the next send kind.
  await ev(`document.querySelector("[data-oc-composer-paste] button[title='Remove pasted text']")?.click()`);
  await ev(`document.querySelector("[data-oc-composer-attachments] button[title='Remove attachment']")?.click()`);
  await setComposer("");

  // Plain prompt kind.
  await setComposer("plain prompt while down");
  await clickSend();
  await sleep(500);
  check("plain prompt: text restored + Checking (not Not sent)", (await composerValue()) === "plain prompt while down" && (await rowCount()) === rowsBefore && /checking whether this message was delivered/i.test(await sendErrorText()), `${await composerValue()} err=${await sendErrorText()}`);

  // Engine command kind.
  await setComposer(`/${commandName} arg`);
  await clickSend();
  await sleep(500);
  check("command: text restored + Checking + no optimistic row", (await composerValue()) === `/${commandName} arg` && (await rowCount()) === rowsBefore && /checking whether this message was delivered/i.test(await sendErrorText()), `${await composerValue()} rows=${await rowCount()} err=${await sendErrorText()}`);

  // Shell kind.
  await setComposer("!echo hi");
  await clickSend();
  await sleep(500);
  check("shell: text restored + Checking + no optimistic row", (await composerValue()) === "!echo hi" && (await rowCount()) === rowsBefore && /checking whether this message was delivered/i.test(await sendErrorText()), `${await composerValue()} err=${await sendErrorText()}`);

  // New draft session kind: must not leave an empty session behind.
  await ev(`(() => { history.pushState({}, "", "/new-session"); window.dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await waitExpr(`location.pathname === "/new-session" && !!document.querySelector("[data-oc-composer-input]")`, 5000);
  await setComposer("draft message while down");
  await clickSend();
  const draftFailed = await waitExpr(`/not sent/i.test(document.querySelector("[data-oc-send-error]")?.innerText || "")`, 6000);
  await sleep(300);
  check("draft send fails without losing text or creating an optimistic row", draftFailed && (await composerValue()) === "draft message while down" && (await rowCount()) === 0, await composerValue());

  // Restart the engine: strip clears by itself, nothing is resent, no empty session.
  const engineBefore = service;
  service = await startEngine();
  engineProc = engineProc;
  check("restarted engine registered", !!service.pid);
  if (engineBefore && engineBefore.password && service.password && engineBefore.password !== service.password) {
    console.log("NOTE  engine password rotated across restart; proxy still uses pinned password");
  }
  const cleared = await waitExpr(`!document.querySelector("[data-oc-reconnect]")`, 12000);
  check("engine restart clears the strip without refresh", cleared, JSON.stringify(await stripInfo()));
  await sleep(1500);
  const afterSessions = await fetch(`${proxyUrl}/api/session?limit=50`).then((r) => r.json() as Promise<{ data?: Array<{ id: string }> }>);
  const afterSessionCount = afterSessions.data?.length ?? 0;
  check("draft failure left no empty session behind", afterSessionCount === sessionCountBefore, `${sessionCountBefore} -> ${afterSessionCount}`);
  const msgsAfter = await fetch(`${proxyUrl}/api/session/${sessionID}/message?limit=20&order=desc`).then((r) => r.json() as Promise<{ data?: Array<{ text?: string }> }>);
  const leaked = (msgsAfter.data ?? []).some((m) =>
    ["plain prompt while down", `/${commandName} arg`, "!echo hi", "[Pasted ~20 lines] hello"].includes(m.text ?? ""),
  );
  check("failed sends are never sent later", !leaked);
  check("draft text survives recovery in the composer", (await composerValue()) === "draft message while down", await composerValue());

  // Back to the seeded session; reload its transcript fresh.
  await ev(`(() => { history.pushState({}, "", ${JSON.stringify(`/session/${sessionID}`)}); window.dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await waitExpr(`document.querySelectorAll("[data-oc-transcript] [data-message-id]").length >= 2`, 10000);
  const settledNotSent = await waitExpr(
    `/not sent/i.test(document.querySelector("[data-oc-send-error]")?.innerText || "")`,
    15000,
  );
  check("unconfirmed engine-down sends settle to Not sent after 10 s recheck + engine return", settledNotSent, await sendErrorText());
  await ev(`window.__persistCheck = "still-here"`);

  // Proxy stop/start: strip appears, page stays usable, recovery needs no reload.
  await killProc(proxyProc);
  proxyProc = null;
  const proxyStrip = await waitExpr(`!!document.querySelector("[data-oc-reconnect]")`, 12000);
  check("proxy down: strip appears (failed stream + probe)", proxyStrip, JSON.stringify(await stripInfo()));
  check("proxy down: transcript still rendered", (await rowCount()) >= 2);
  await setComposer("typed while proxy down");
  const typedProxy = await waitExpr(`document.querySelector("[data-oc-composer-input]")?.value === "typed while proxy down"`, 3000);
  check("proxy down: still typable", typedProxy);
  await startProxy();
  const proxyCleared = await waitExpr(`!document.querySelector("[data-oc-reconnect]")`, 12000);
  check("proxy restart clears the strip without reload", proxyCleared, JSON.stringify(await stripInfo()));
  check("proxy recovery did not reload the page", (await ev(`window.__persistCheck`)) === "still-here");
  await setComposer("");

  // Boot with the engine down (and one failed probe followed by success).
  await killProc(engineProc);
  engineProc = null;
  await cdp.call("Page.navigate", { url: sessionUrl });
  await waitExpr(`!!document.querySelector("[data-oc-composer-input]")`, 12000);
  const bootDownStrip = await waitExpr(`!!document.querySelector("[data-oc-reconnect]")`, 10000);
  const downSt = await stripInfo();
  check("boot with engine down shows the strip after its failed probe", bootDownStrip && downSt.state === "service" && (downSt.height ?? 999) <= 48, JSON.stringify(downSt));
  check("boot with engine down keeps the UI usable", !!(await ev(`!!document.querySelector("[data-oc-composer-input]")`)));
  await setComposer("typed while boot engine down");
  check("boot down: composer accepts typing", (await composerValue()) === "typed while boot engine down");
  await ev(`window.__bootPersist = "no-reload"`);
  service = await startEngine();
  const bootCleared = await waitExpr(`!document.querySelector("[data-oc-reconnect]")`, 12000);
  const bootLoaded = await waitExpr(`document.querySelectorAll("[data-oc-transcript] [data-message-id]").length >= 2`, 12000);
  check("engine start after boot-down clears strip and loads transcript without reload", bootCleared && bootLoaded && (await ev(`window.__bootPersist`)) === "no-reload");
  check("boot-down typing survives recovery", (await composerValue()) === "typed while boot engine down", await composerValue());

  const errs = cdp.consoleLines.filter(
    (l) => l.startsWith("exception:") && !/\bas (commands|skills)\b/.test(l),
  );
  check("no uncaught connection-related page errors", errs.length === 0, errs.slice(0, 3).join(" | "));
} catch (err) {
  fail++;
  console.log(`FAIL  check crashed — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  try { cdp?.close(); } catch {}
  if (chrome) await chrome.kill().catch(() => {});
  await killProc(proxyProc).catch(() => {});
  await killProc(engineProc).catch(() => {});
  await sleep(150);
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch {}
}

console.log(`\nconnection-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
