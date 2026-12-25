#!/usr/bin/env bun
/**
 * Rendered-DOM check for lazy-loaded UI surfaces.
 * Boots an isolated engine + production proxy (dist/), launches a real headless
 * Chromium through dom-harness, and asserts the transcript renders plus the
 * lazy routes/dialogs load their own chunks and paint their DOM.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectPage, Cdp, launchChrome, freePort, sleep } from "./dom-harness";

const ROOT = join(import.meta.dir, "..", "..");
const EVID = join(tmpdir(), "opencode", "evidence", "perf");
mkdirSync(EVID, { recursive: true });
const scratch = join(tmpdir(), "opencode", `lazy-dom-${process.pid}-${Date.now()}`);
const dirs = {
  config: join(scratch, "config"),
  state: join(scratch, "state"),
  data: join(scratch, "data"),
  cwd: join(scratch, "cwd"),
  extensions: join(scratch, "extensions"),
};
for (const d of [join(dirs.config, "opencode"), join(dirs.state, "opencode"), dirs.data, dirs.cwd, dirs.extensions]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}
writeFileSync(join(dirs.config, "opencode", "opencode.jsonc"), JSON.stringify({ plugin: [] }));

let engine: ReturnType<typeof Bun.spawn> | null = null;
let proxy: ReturnType<typeof Bun.spawn> | null = null;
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

try {
  const engineBin = process.env.OPENCODE_ENGINE_BIN ?? Bun.which("opencode2");
  if (!engineBin || !existsSync(engineBin)) throw new Error("opencode2 engine binary not found");
  const enginePort = freePort();
  const proxyPort = freePort();
  const baseEnv = { ...(process.env as Record<string, string>) };
  for (const k of Object.keys(baseEnv)) if (k.startsWith("WEBUI_")) delete baseEnv[k];
  Object.assign(baseEnv, {
    XDG_CONFIG_HOME: dirs.config,
    XDG_STATE_HOME: dirs.state,
    XDG_DATA_HOME: dirs.data,
  });

  engine = Bun.spawn([engineBin, "serve", "--hostname", "127.0.0.1", "--port", String(enginePort), "--service"], {
    cwd: dirs.cwd,
    env: baseEnv,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const serviceFile = join(dirs.state, "opencode", "service.json");
  let service: { url: string; password?: string; pid?: number } | null = null;
  for (let i = 0; i < 200; i++) {
    try {
      const info = JSON.parse(readFileSync(serviceFile, "utf8")) as { url: string; password?: string; pid?: number };
      if (info.url && info.pid === engine.pid) {
        service = info;
        break;
      }
    } catch {
      /* wait */
    }
    await sleep(100);
  }
  if (!service) throw new Error("isolated engine did not register service.json");

  proxy = Bun.spawn([process.execPath, "run", join(ROOT, "server", "index.ts")], {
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
  const base = `http://127.0.0.1:${proxyPort}`;
  let up = false;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base + "/api/webui/status");
      if (r.ok) {
        up = true;
        break;
      }
    } catch {
      /* wait */
    }
    await sleep(150);
  }
  if (!up) throw new Error("isolated proxy did not come up");

  const sessionID = "ses_lazydom000000000001";
  const now = Date.now();
  const payload = {
    info: {
      id: sessionID,
      projectID: "proj_lazydom",
      title: "Lazy DOM check",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now, updated: now + 1000 },
      location: { directory: dirs.cwd },
    },
    messages: [
      { id: "msg_lazy_user000000000001", time: { created: now }, type: "user", text: "LAZY_DOM_USER hello" },
      {
        id: "msg_lazy_assistant000001",
        time: { created: now + 500, completed: now + 1000 },
        type: "assistant",
        agent: "build",
        model: { id: "glm-4.6", providerID: "zhipu" },
        content: [{ type: "text", text: "LAZY_DOM_ANSWER rendered through the real app" }],
      },
    ],
    location: { directory: dirs.cwd },
  };
  const imp = await fetch(base + "/api/experimental/session/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!imp.ok) throw new Error(`seed import failed: HTTP ${imp.status} ${await imp.text()}`);

  chrome = launchChrome({ debugPort: freePort(), windowSize: "1280,900" });
  cdp = new Cdp(await connectPage(chrome.debugPort));
  await cdp.open();
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Log.enable");
  await cdp.call("Network.enable");
  await cdp.call("Network.setBypassServiceWorker", { bypass: true });
  await cdp.call("Network.setCacheDisabled", { cacheDisabled: true });
  const sessionURL = `${base}/session/${sessionID}`;

  async function shot(name: string) {
    try {
      const r = await cdp!.call("Page.captureScreenshot", { format: "jpeg", quality: 60 });
      writeFileSync(join(EVID, `dom-check-${name}.jpg`), Buffer.from(String(r.data), "base64"));
    } catch {
      /* best effort */
    }
  }
  async function waitExpr(expr: string, timeoutMs = 15_000): Promise<boolean> {
    const r = await cdp!.waitFor(expr, { timeoutMs });
    return r.ok;
  }
  async function gotoSession(): Promise<void> {
    await cdp!.call("Page.navigate", { url: sessionURL });
    await waitExpr(
      `document.querySelectorAll("[data-oc-transcript] [data-message-id]").length === 2 && document.body.innerText.includes("LAZY_DOM_ANSWER") && !!document.querySelector("[data-oc-composer-input]")`,
    );
  }
  async function hasChunk(part: string): Promise<boolean> {
    return (await cdp!.evaluate(
      `performance.getEntriesByType("resource").some(e => /\\/assets\\/${part}-[A-Za-z0-9_-]+\\.js$/.test(e.name))`,
    )) as boolean;
  }

  await gotoSession();
  const initial = (await cdp.evaluate(
    `JSON.stringify({
      rows: document.querySelectorAll("[data-oc-transcript] [data-message-id]").length,
      text: document.body.innerText.includes("LAZY_DOM_ANSWER"),
      composer: !!document.querySelector("[data-oc-composer-input]"),
      sidebar: !!document.querySelector("[data-oc-sidebar], aside"),
      title: document.title
    })`,
  )) as string;
  const st = JSON.parse(initial) as { rows: number; text: boolean; composer: boolean; sidebar: boolean; title: string };
  check("transcript renders in a real Chromium", st.rows === 2 && st.text, initial);
  check("composer + sidebar render", st.composer && st.sidebar, initial);
  await shot("initial");

  // Settings dialog (static import path still works)
  await cdp.evaluate(
    `(() => { const b = [...document.querySelectorAll("button")].find(el => el.textContent.trim() === "Settings" && el.offsetParent !== null) ?? document.querySelector('button[title="Settings"]'); b?.click(); return !!b; })()`,
  );
  const settingsOk = await waitExpr(`!!document.querySelector('[role="dialog"]') && document.body.innerText.includes("Settings")`);
  check("settings dialog opens", settingsOk, String(await cdp.evaluate(`JSON.stringify({ dialogs: document.querySelectorAll('[role="dialog"]').length, btns: [...document.querySelectorAll('button[title="Settings"]')].length, text: document.body.innerText.slice(-200) })`)));
  await cdp.call("Page.navigate", { url: sessionURL });
  await waitExpr(`document.querySelectorAll("[data-oc-transcript] [data-message-id]").length === 2`);

  // Shelf route -> lazy ShelfPage chunk
  await cdp.evaluate(
    `(() => { const el = document.querySelector('a[title="File shelf"], a[title^="File shelf"], a[href="/shelf"]'); el?.click(); return !!el; })()`,
  );
  const shelfOk = await waitExpr(`location.pathname === "/shelf" && document.title === "File shelf" && document.body.innerText.includes("File shelf")`, 8000);
  await waitExpr(`performance.getEntriesByType("resource").some(e => /\\/assets\\/ShelfPage-/.test(e.name))`, 8000);
  check("shelf route renders via lazy chunk", shelfOk && (await hasChunk("ShelfPage")));
  await shot("shelf");

  // Stats route -> lazy StatsPanel chunk
  await gotoSession();
  await cdp.evaluate(
    `(() => { const el = document.querySelector('a[title^="Stats"]'); el?.click(); return !!el; })()`,
  );
  const statsOk = await waitExpr(`location.pathname === "/stats" && !!document.querySelector("[data-oc-stats]")`);
  await waitExpr(`performance.getEntriesByType("resource").some(e => /\\/assets\\/StatsPanel-/.test(e.name))`, 8000);
  check("stats route renders via lazy chunk", statsOk && (await hasChunk("StatsPanel")));
  await shot("stats");

  // Command palette -> lazy chunk + dialog DOM
  await gotoSession();
  await cdp.evaluate(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true }))`,
  );
  const palOk = await waitExpr(`!!document.querySelector('input[placeholder="Type a command or search…"], input[placeholder^="Type a command"]')`);
  await waitExpr(`performance.getEntriesByType("resource").some(e => /\\/assets\\/CommandPalette-/.test(e.name))`, 8000);
  check("command palette opens via lazy chunk", palOk && (await hasChunk("CommandPalette")));
  await shot("palette");

  // Search panel -> lazy chunk + input DOM
  await gotoSession();
  await cdp.evaluate(
    `(() => { const el = document.querySelector('button[title^="Search sessions"]'); el?.click(); return !!el; })()`,
  );
  const searchOk = await waitExpr(`!!document.querySelector('input[placeholder="Search sessions and messages"]')`);
  await waitExpr(`performance.getEntriesByType("resource").some(e => /\\/assets\\/SearchPanel-/.test(e.name))`, 8000);
  check("search panel opens via lazy chunk", searchOk && (await hasChunk("SearchPanel")));
  await shot("search");

  // Session list dialog -> lazy chunk + dialog DOM
  await gotoSession();
  await cdp.evaluate(
    `(() => { const el = document.querySelector('button[title="Session list"]'); el?.click(); return !!el; })()`,
  );
  const clickRes = await cdp.evaluate(
    `(() => { const els = [...document.querySelectorAll('button[title^="Session list"]')]; const el = els.find(x => x.offsetParent !== null) ?? els[0]; el?.click(); return JSON.stringify({ n: els.length, clicked: !!el, titles: els.map(x=>x.title) }); })()`,
  );
  const listOk = await waitExpr(`!!document.querySelector('[data-oc-session-list-dialog]')`, 8000);
  await waitExpr(`performance.getEntriesByType("resource").some(e => /\\/assets\\/SessionListDialog-/.test(e.name))`, 8000);
  check("session list dialog opens via lazy chunk", listOk && (await hasChunk("SessionListDialog")), String(clickRes) + " " + String(await cdp.evaluate(`JSON.stringify({ dialogs: document.querySelectorAll('[role="dialog"]').length, text: document.body.innerText.slice(-120) })`)));
  await shot("sessionlist");

  const errs = cdp.consoleLines.filter((l) => l.startsWith("exception:"));
  check("no uncaught page errors", errs.length === 0, errs.slice(0, 3).join(" | "));
} catch (err) {
  fail++;
  console.log(`FAIL  check crashed — ${err instanceof Error ? err.message : String(err)}`);
} finally {
  try {
    cdp?.close();
  } catch {
    /* ignore */
  }
  if (chrome) await chrome.kill().catch(() => {});
  try {
    proxy?.kill();
  } catch {
    /* ignore */
  }
  try {
    engine?.kill();
  } catch {
    /* ignore */
  }
  await sleep(150);
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nlazy-load-dom-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
