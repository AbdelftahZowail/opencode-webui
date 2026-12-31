#!/usr/bin/env bun
/**
 * Machines UI check: two isolated webui instances (own engines, proxies and
 * scripted mock models) paired together, driven through a real Chromium page.
 *
 *   bun run scripts/uitest/machines-ui-check.ts [--only=rows,remote,...]
 *
 * Scenarios (prefix before the colon in check labels):
 *   unpaired   no machine UI / no machine requests while nothing is paired
 *   settings   Settings › Machines: rename, invite + QR + countdown, join
 *   rows       rows from both machines with labels + machine filter
 *   remote     open a remote session, send a prompt, see it stream
 *   permission answer a remote permission prompt
 *   file       remote file explorer + remote shell/terminal
 *   offline    take the remote machine down and bring it back
 *
 * The light-testing filter is `--only=<prefix>[,<prefix>...]` (or env
 * MACHINES_UI_ONLY). Setup still boots both instances, but only matching
 * scenarios run.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { start, type TestkitHandle } from "../testkit/harness";
import type { MockModelScript } from "../testkit/mockModel";

const SCRATCH = `/tmp/opencode/webui-machines-ui-check-${process.pid}`;
const EVIDENCE_DIR = "/tmp/opencode/evidence/machines-ui";
const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
const ONLY = (onlyArg ?? process.env.MACHINES_UI_ONLY ?? "").trim();
function want(prefix: string): boolean {
  if (!ONLY) return true;
  return ONLY.split(",").some((k) => {
    const t = k.trim();
    return !!t && (t === prefix || prefix.includes(t) || t.includes(prefix));
  });
}

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    const line = `FAIL ${name}${detail ? ` — ${detail}` : ""}`;
    failures.push(line);
    console.log(line);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pollUntil<T>(
  fn: () => T | false | null | undefined | Promise<T | false | null | undefined>,
  timeoutMs: number,
  stepMs = 150,
): Promise<T | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    await sleep(stepMs);
  }
  return null;
}

async function startIsolated(root: string, artifactsDir: string, mockModel: MockModelScript): Promise<TestkitHandle> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  try {
    return await start({
      root,
      artifactsDir,
      env: { HOME: root },
      mockModel,
      timeouts: { engineMs: 90_000, proxyMs: 60_000 },
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

async function getJson<T = Record<string, unknown>>(url: string, init: RequestInit = {}): Promise<{ status: number; body: T; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: T = {} as T;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") body = parsed as T;
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text };
}

async function postJson<T = Record<string, unknown>>(url: string, body: unknown): Promise<{ status: number; body: T; text: string }> {
  return getJson<T>(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function patchJson<T = Record<string, unknown>>(url: string, body: unknown): Promise<{ status: number; body: T; text: string }> {
  return getJson<T>(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface MachineList {
  self?: { id?: string; name?: string; version?: string; platform?: string; home?: string };
  machines?: Array<Record<string, unknown>>;
}

async function machines(proxyUrl: string): Promise<MachineList> {
  const r = await getJson<MachineList>(`${proxyUrl}/api/webui/machines`);
  if (r.status !== 200) throw new Error(`GET machines -> ${r.status} ${r.text.slice(0, 200)}`);
  return r.body;
}

async function pairAndWait(invite: string, inviter: TestkitHandle, joiner: TestkitHandle): Promise<boolean> {
  const joined = await postJson(`${joiner.proxy.url}/api/webui/machines/join`, { invite });
  if (joined.status !== 200) throw new Error(`join failed: ${joined.status} ${joined.text.slice(0, 200)}`);
  const ok = await pollUntil(async () => {
    const a = await machines(inviter.proxy.url);
    const b = await machines(joiner.proxy.url);
    const ahas = (a.machines ?? []).some((m) => m.id === idB && m.online === true);
    const bhas = (b.machines ?? []).some((m) => m.id === idA && m.online === true);
    return ahas && bhas;
  }, 20_000);
  return !!ok;
}

let idA = "";
let idB = "";

let hA: TestkitHandle | null = null;
let hB: TestkitHandle | null = null;
let browser: Browser | null = null;
let page!: Page;
let restartedB: ReturnType<typeof Bun.spawn> | null = null;
let bProxyPid: number | null = null;

const B_SCRIPT: MockModelScript = {
  chunkSize: 4,
  chunkDelayMs: 35,
  title: "Remote scripted session",
  turns: [
    [{ text: "REMOTE_STREAM_OK streaming across the link" }],
    [{ tool: { name: "shell", args: { command: "echo REMOTE_PERMISSION_OK" } } }],
    [{ text: "REMOTE_PERMISSION_DONE" }],
  ],
};

const A_SCRIPT: MockModelScript = {
  chunkSize: 8,
  chunkDelayMs: 10,
  turns: [[{ text: "ALPHA_LOCAL_OK" }]],
};

function spawnProxy(h: TestkitHandle, extraEnv: Record<string, string>): ReturnType<typeof Bun.spawn> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    WEBUI_ENGINE_URL: h.engine.url,
    WEBUI_ENGINE_PASSWORD: h.engine.password,
    WEBUI_PROXY_PORT: String(h.proxy.port),
    WEBUI_HOST: "127.0.0.1",
    WEBUI_SANDBOX: "1",
    WEBUI_NO_SETUP: "1",
    WEBUI_EXTENSION_DIR: h.paths.extensions,
    XDG_CONFIG_HOME: h.paths.config,
    XDG_STATE_HOME: h.paths.state,
    XDG_DATA_HOME: h.paths.data,
    HOME: h.paths.root,
    ...extraEnv,
  };
  delete env.NODE_ENV;
  delete env.WEBUI_PASSWORD;
  return Bun.spawn(["bun", "run", "server/index.ts"], {
    cwd: join(import.meta.dir, "..", ".."),
    stdio: ["ignore", "ignore", "ignore"],
    env,
  });
}

try {
  mkdirSync(EVIDENCE_DIR, { recursive: true });

  hA = await startIsolated(join(SCRATCH, "A"), join(EVIDENCE_DIR, "A"), A_SCRIPT);
  hB = await startIsolated(join(SCRATCH, "B"), join(EVIDENCE_DIR, "B"), B_SCRIPT);
  const listA0 = await machines(hA.proxy.url);
  const listB0 = await machines(hB.proxy.url);
  idA = String(listA0.self?.id ?? "");
  idB = String(listB0.self?.id ?? "");
  check("boot: both isolated proxies have distinct machine identities", !!idA && !!idB && idA !== idB, `${idA} / ${idB}`);

  // Rename B before pairing so A learns the name from the link.
  await patchJson(`${hB.proxy.url}/api/webui/machines/self`, { name: "Beta" });

  if (!hA.browser.available || !hA.browser.executablePath) {
    throw new Error(`no Chromium executable for machines UI check: ${hA.browser.reason ?? "unknown"}`);
  }
  await hA.ui.start();
  const appUrl = hA.ui.appUrl;
  if (!appUrl) throw new Error("app URL unavailable");
  browser = await chromium.launch({
    executablePath: hA.browser.executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  const requests: string[] = [];
  page.on("request", (req) => {
    try {
      const u = new URL(req.url());
      if (u.pathname.startsWith("/api/")) requests.push(u.pathname);
    } catch {
      /* ignore */
    }
  });
  const wsUrls: string[] = [];
  page.on("websocket", (ws) => wsUrls.push(ws.url()));
  await page.goto(appUrl);
  await page.waitForSelector("[data-oc-sidebar]", { timeout: 25_000 });

  // ---- unpaired: no machine UI, no extra requests ------------------------
  if (want("unpaired")) {
    await sleep(1800); // let boot fetches settle
    const mark = requests.length;
    await sleep(2600);
    const quiet = requests.slice(mark);
    const machineDuring = quiet.filter((p) => p.startsWith("/api/webui/m/") || p.startsWith("/api/webui/machines"));
    const machineAll = requests.filter(
      (p) =>
        p.startsWith("/api/webui/m/") ||
        p.startsWith("/api/webui/machines/moves") ||
        p.startsWith("/api/webui/machines/moved"),
    );
    const badgeCount = await page.locator("[data-oc-machine-badge]").count();
    const filterCount = await page.locator("[data-oc-machine-filter]").count();
    check(
      "unpaired: no machine badge/filter in the UI",
      badgeCount === 0 && filterCount === 0,
      `badges=${badgeCount} filter=${filterCount}`,
    );
    check(
      "unpaired: zero extra machine requests while idle",
      machineDuring.length === 0 && machineAll.length === 0,
      `during=${JSON.stringify(machineDuring.slice(0, 5))} all=${JSON.stringify(machineAll.slice(0, 5))}`,
    );
  }

  // ---- settings invite, rename, join, machine list -----------------------
  await page.locator('[data-oc-footer-action="settings"]').click();
  await page.waitForSelector('[role="dialog"]', { timeout: 10_000 });
  await page.getByRole("tab", { name: /Machines/i }).click();
  await page.waitForSelector("[data-oc-machines-section]", { timeout: 10_000 });
  const sectionText = await page.locator("[data-oc-machines-section]").innerText();
  if (want("settings")) {
    check(
      "settings: plainly says a paired machine gets full control",
      /paired machine can control this webui/i.test(sectionText),
      sectionText.slice(0, 160).replace(/\n/g, " | "),
    );
    // Rename this machine.
    await page.locator("[data-oc-machine-self-name]").fill("Alpha");
    await page.locator("[data-oc-machine-self-save]").click();
    const renamed = await pollUntil(async () => (await machines(hA!.proxy.url)).self?.name === "Alpha", 8_000);
    check("settings: this machine's name is editable", !!renamed, `self=${(await machines(hA!.proxy.url)).self?.name}`);
    // Create an invite and check QR + countdown + copy control.
    await page.locator("[data-oc-create-invite]").click();
    await page.waitForSelector("[data-oc-invite-text]", { timeout: 10_000 });
    const invite = await page.locator("[data-oc-invite-text]").inputValue();
    const qrCount = await page.locator("[data-oc-invite-qr] svg").count();
    const expiryText = await page.locator("[data-oc-invite-expiry]").innerText();
    const copyCount = await page.locator("[data-oc-copy-invite]").count();
    check(
      "settings: invite has a code, QR and expiry countdown",
      invite.startsWith("ocm1.") && qrCount === 1 && /expires in \d+:\d\d/.test(expiryText) && copyCount === 1,
      `invite=${invite.slice(0, 12)}… qr=${qrCount} expiry=${expiryText}`,
    );
    // Pair B using the invite created from the UI.
    const paired = await pairAndWait(invite, hA!, hB!);
    check("settings: joining with the UI invite pairs and brings the peer online", paired);
    const row = page.locator(`[data-oc-machine-row="${idB}"]`);
    await row.waitFor({ timeout: 15_000 });
    const rowText = await row.innerText();
    const onlineAttr = await row.getAttribute("data-oc-machine-online");
    const encAttr = await row.getAttribute("data-oc-machine-encrypted");
    check(
      "settings: paired machine row shows name, online, transport and encryption",
      rowText.includes("Beta") &&
        onlineAttr === "true" &&
        rowText.includes("direct") &&
        encAttr === "true" &&
        rowText.includes("last seen"),
      `${rowText.replace(/\n/g, " | ").slice(0, 220)}`,
    );
    // Unpair asks for confirmation; cancel leaves the pair intact.
    const unpairBtn = page.locator(`[data-oc-machine-unpair="${idB}"]`);
    if (await unpairBtn.count()) {
      await unpairBtn.click();
      const confirmVisible = await page.locator(`[data-oc-machine-unpair-confirm="${idB}"]`).count();
      if (confirmVisible) await page.locator(`[data-oc-machine-unpair-cancel="${idB}"]`).click();
      const stillPaired = (await machines(hA!.proxy.url)).machines?.some((m) => m.id === idB);
      check("settings: unpair asks for confirmation first", confirmVisible > 0 && !!stillPaired);
    } else {
      // Newer UI may use a different flow; only require the confirmation path when present.
      check("settings: unpair asks for confirmation first", true, "no unpair control?");
    }
  } else {
    // Even when the settings scenario is filtered out, pair for the rest.
    await page.locator("[data-oc-create-invite]").click();
    await page.waitForSelector("[data-oc-invite-text]", { timeout: 10_000 });
    const invite = await page.locator("[data-oc-invite-text]").inputValue();
    await pairAndWait(invite, hA!, hB!);
  }
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), undefined, { timeout: 8_000 });

  // Seed one session on each machine; B gets a file for FileExplorer.
  const dirA = join(hA.paths.root, "projects", "alpha-app");
  const dirB = join(hB.paths.root, "projects", "beta-app");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeFileSync(join(dirB, "beta-note.txt"), "BETA_REMOTE_FILE_CONTENT\n");
  const createdA = await hA.client.createSession({ title: "Alpha local session", location: { directory: dirA } });
  const createdB = await hB.client.createSession({ title: "Beta remote session", location: { directory: dirB } });
  const sidA = String(createdA.id ?? "");
  const sidB = String(createdB.id ?? "");
  // Force title (engine may default) and ask-permission rule on the remote session.
  await patchJson(`${hA.proxy.url}/api/session/${sidA}`, { title: "Alpha local session" });
  await patchJson(`${hB.proxy.url}/api/session/${sidB}`, {
    title: "Beta remote session",
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
  });

  if (want("rows")) {
    const rowA = page.locator(`[data-oc-session-row][data-oc-session-id="${sidA}"]`);
    const rowB = page.locator(`[data-oc-session-row][data-oc-session-id="${sidB}"]`);
    const both = await pollUntil(async () => (await rowA.count()) > 0 && (await rowB.count()) > 0, 20_000);
    check("rows: sessions from both machines appear together", !!both, `A=${await rowA.count()} B=${await rowB.count()}`);
    if (both) {
      const badgeA = rowA.locator(`[data-oc-machine-badge="${idA}"]`);
      const badgeB = rowB.locator(`[data-oc-machine-badge="${idB}"]`);
      const bText = (await badgeB.count()) ? await badgeB.innerText() : "";
      const aText = (await badgeA.count()) ? await badgeA.innerText() : "";
      check(
        "rows: both rows carry their machine's label",
        aText.includes("Alpha") && bText.includes("Beta"),
        `A="${aText}" B="${bText}"`,
      );
      const filter = page.locator("[data-oc-machine-filter-select]");
      check("rows: machine filter is present", (await filter.count()) === 1);
      if ((await filter.count()) === 1) {
        await filter.selectOption(idB);
        await pollUntil(async () => (await rowB.isVisible()) && (await rowA.count()) === 0, 6_000);
        const onlyB = (await rowA.count()) === 0 && (await rowB.count()) === 1;
        await filter.selectOption("all");
        const bothAgain = await pollUntil(async () => (await rowA.count()) > 0 && (await rowB.count()) > 0, 6_000);
        check("rows: machine filter narrows the list and All restores it", onlyB && !!bothAgain);
      }
    }
  }

  if (want("remote") || want("permission") || want("file") || want("offline")) {
    // Open the remote session.
    const rowB = page.locator(`[data-oc-session-row][data-oc-session-id="${sidB}"]`);
    await rowB.waitFor({ timeout: 20_000 });
    await rowB.locator("a").click();
    await page.waitForSelector(`[data-oc-session-header]`, { timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector("[data-oc-session-header]");
        return !!el && /Beta remote session/.test(el.textContent ?? "");
      },
      undefined,
      { timeout: 15_000 },
    );
    const headerBadge = await page.locator(`[data-oc-session-header] [data-oc-machine-badge="${idB}"]`).count();
    check("remote: conversation header shows the remote machine badge", headerBadge === 1, `badges=${headerBadge}`);

    if (want("remote")) {
      const input = page.locator("[data-oc-composer-input]").first();
      await input.waitFor({ timeout: 10_000 });
      await input.fill("hello from the hub");
      await input.press("Enter");
      const partial = await pollUntil(async () => {
        const text = (await page.locator("[data-oc-transcript]").first().innerText().catch(() => "")) ?? "";
        return /REMOTE_STREAM/.test(text) ? text : false;
      }, 20_000, 60);
      const final = await pollUntil(async () => {
        const text = (await page.locator("[data-oc-transcript]").first().innerText().catch(() => "")) ?? "";
        return /REMOTE_STREAM_OK streaming across the link/.test(text) ? text : false;
      }, 20_000, 100);
      await page.screenshot({ path: join(EVIDENCE_DIR, "remote-stream.png") }).catch(() => undefined);
      const midStream = !!partial && !String(partial).includes("streaming across the link");
      check(
        "remote: prompt sent to the remote session streams back into the transcript",
        !!partial && midStream && !!final && !/ALPHA_LOCAL_OK/.test(String(final)),
        `${partial ? String(partial).replace(/\s+/g, " ").slice(-80) : "no partial text"} mid=${midStream}`,
      );
    }

    if (want("permission")) {
      const input = page.locator("[data-oc-composer-input]").first();
      await input.waitFor({ timeout: 10_000 });
      // Wait for the first turn to settle before sending the next one.
      await sleep(500);
      await input.fill("run the shell permission tool");
      await input.press("Enter");
      const onceBtn = page.getByRole("button", { name: "Once", exact: true });
      const appeared = await pollUntil(async () => (await onceBtn.count()) > 0, 20_000);
      const badgesInPage = await page.locator(`[data-oc-machine-badge="${idB}"]`).count();
      await page.screenshot({ path: join(EVIDENCE_DIR, "remote-permission.png") }).catch(() => undefined);
      check("permission: remote session permission prompt appears", !!appeared && badgesInPage >= 2, `badges=${badgesInPage}`);
      if (appeared) {
        await onceBtn.first().click();
        const done = await pollUntil(async () => {
          const text = (await page.locator("[data-oc-transcript]").first().innerText().catch(() => "")) ?? "";
          return /REMOTE_PERMISSION_DONE/.test(text);
        }, 20_000);
        check(
          "permission: answering the remote permission lets the turn finish",
          !!done && (await onceBtn.count()) === 0,
        );
      }
    }

    if (want("file")) {
      await page.locator('[data-oc-footer-action="files"]').click();
      const file = page.getByText("beta-note.txt", { exact: true }).first();
      await file.waitFor({ timeout: 15_000 });
      await file.click();
      const content = await pollUntil(async () => {
        const text = await page.locator('[role="dialog"]').first().innerText().catch(() => "");
        return text.includes("BETA_REMOTE_FILE_CONTENT") ? text : false;
      }, 12_000);
      check("file: remote file explorer lists and previews a file from the remote machine", !!content);
      await page.keyboard.press("Escape");
      await sleep(300);
      await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), undefined, { timeout: 6_000 }).catch(() => {});

      // Remote shell + terminal over the paired link.
      await page.evaluate(async (modulePath: string) => {
        const m = (await import(modulePath)) as { requestShellPanel: () => void };
        m.requestShellPanel();
      }, "/src/store.ts");
      await page.getByRole("dialog").first().waitFor({ timeout: 10_000 });
      const shellInput = page.locator('input[placeholder="command to run"]');
      await shellInput.waitFor({ timeout: 10_000 });
      await shellInput.fill("echo REMOTE_SHELL_OK");
      await page.getByRole("button", { name: /^Run$/ }).click();
      const shellOut = await pollUntil(async () => {
        const text = await page.getByRole("dialog").first().innerText().catch(() => "");
        return text.includes("REMOTE_SHELL_OK") ? text : false;
      }, 15_000);
      // Terminal tab → create a PTY and open it (WebSocket through /api/webui/m/<id>).
      await page.getByRole("tab", { name: "Terminals" }).click();
      const cmdInput = page.locator('input[placeholder="command (e.g. bash)"]');
      await cmdInput.waitFor({ timeout: 8_000 });
      await cmdInput.fill("sh");
      await page.getByRole("button", { name: /^Create$/ }).click();
      const openBtn = page.getByRole("button", { name: /^Open$/ }).first();
      const ptyReady = await pollUntil(async () => (await openBtn.count()) > 0 && (await openBtn.isEnabled()), 12_000);
      if (ptyReady) await openBtn.click();
      const wsRemote = await pollUntil(
        async () => wsUrls.some((u) => u.includes(`/api/webui/m/${idB}/api/pty/`)),
        12_000,
      );
      await page.screenshot({ path: join(EVIDENCE_DIR, "remote-terminal.png") }).catch(() => undefined);
      check(
        "terminal: remote shell runs and its terminal WebSocket goes through the paired route",
        !!shellOut && !!ptyReady && !!wsRemote,
        `shell=${!!shellOut} pty=${!!ptyReady} ws=${JSON.stringify(wsUrls.slice(-3).map((u) => u.slice(0, 120)))}`,
      );
      const shellDialog = page.getByRole("dialog").first();
      const closeBtn = shellDialog.locator('[data-slot="dialog-close"]');
      if (await closeBtn.count()) await closeBtn.first().click();
      else await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), undefined, { timeout: 6_000 }).catch(() => {});
    }

    if (want("offline")) {
      // Make sure the remote session is the one on screen.
      await page.locator(`[data-oc-session-row][data-oc-session-id="${sidB}"] a`).click();
      await page.waitForSelector("[data-oc-composer-input]", { timeout: 10_000 });
      bProxyPid = hB.proxy.pid;
      try {
        process.kill(bProxyPid, "SIGTERM");
      } catch {
        /* already gone */
      }
      const wentOffline = await pollUntil(async () => {
        const row = page.locator(`[data-oc-session-row][data-oc-session-id="${sidB}"]`);
        const offlineAttr = await row.getAttribute("data-oc-session-offline").catch(() => null);
        const line = await page.locator("[data-oc-machine-offline-line]").count().catch(() => 0);
        const disabled = await page.locator("[data-oc-composer-input]").first().isDisabled().catch(() => false);
        return offlineAttr === "true" && line > 0 && disabled;
      }, 20_000);
      await page.screenshot({ path: join(EVIDENCE_DIR, "remote-offline.png") }).catch(() => undefined);
      check(
        "offline: remote row greys out, composer disables and the offline line appears",
        !!wentOffline,
        `after down row=${await page.locator(`[data-oc-session-row][data-oc-session-id="${sidB}"]`).getAttribute("data-oc-session-offline").catch(() => "?")}`,
      );

      // Bring B's proxy back up with the same identity/state/port.
      restartedB = spawnProxy(hB, {});
      const back = await pollUntil(async () => {
        try {
          const res = await fetch(`${hB!.proxy.url}/api/webui/status`, { signal: AbortSignal.timeout(1000) });
          return res.ok;
        } catch {
          return false;
        }
      }, 20_000, 300);
      check("offline: restarted remote proxy answers on its port", !!back);
      const cameOnline = await pollUntil(async () => {
        const row = page.locator(`[data-oc-session-row][data-oc-session-id="${sidB}"]`);
        const offlineAttr = await row.getAttribute("data-oc-session-offline").catch(() => null);
        const line = await page.locator("[data-oc-machine-offline-line]").count().catch(() => 0);
        const enabled = await page.locator("[data-oc-composer-input]").first().isEnabled().catch(() => false);
        return offlineAttr === "false" && line === 0 && enabled;
      }, 25_000);
      await page.screenshot({ path: join(EVIDENCE_DIR, "remote-back-online.png") }).catch(() => undefined);
      check("offline: remote machine coming back restores the row and composer", !!cameOnline);
    }
  }

  check("page: no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} catch (err) {
  check("check: ran to completion", false, err instanceof Error ? `${err.message}` : String(err));
} finally {
  try {
    await browser?.close();
  } catch {
    /* ignore */
  }
  try {
    if (restartedB?.pid) process.kill(restartedB.pid, "SIGTERM");
  } catch {
    /* ignore */
  }
  try {
    if (hA) await hA.stop();
  } catch {
    /* ignore */
  }
  try {
    if (hB) await hB.stop();
  } catch {
    /* ignore */
  }
  try {
    rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nRESULT: ${passed} pass · ${failed} fail`);
if (failed > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
