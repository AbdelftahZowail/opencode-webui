#!/usr/bin/env bun
/**
 * Interactive scroll scenario checks (real Chromium, isolated engine):
 * rail jump, search jump, browser find + selection, two panes, tool/reasoning
 * expansion above the viewport, and phone rotation.
 *
 *   bun run scripts/uitest/scroll-scenarios.ts
 *
 * Self-contained: builds a short-message fixture and a tool-heavy fixture in
 * memory (no external fixture files). Requires a production build for dist/.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { start, sleep } from "../testkit/harness";

const REPO = join(import.meta.dir, "..", "..");
const EVID = "/tmp/opencode/evidence/scroll/scenarios";
mkdirSync(EVID, { recursive: true });

const BASE_TIME = 1_700_000_000_000;

function assistantMessage(id: string, created: number, content: unknown[]) {
  return {
    id,
    time: { created, completed: created + 30 },
    type: "assistant",
    agent: "build",
    model: { id: "scripted", providerID: "mock" },
    content,
    finish: "stop",
    rawFinish: "stop",
    cost: 0,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

/** 400 short user/assistant messages: enough history for rail/search/panes. */
function fixtureC(): unknown {
  const messages: unknown[] = [];
  for (let i = 0; i < 200; i++) {
    const created = BASE_TIME + i * 1000;
    messages.push({
      id: `msg_sc_c_user_${String(i).padStart(4, "0")}`,
      time: { created },
      text: `Short question ${i + 1}?`,
      type: "user",
    });
    messages.push(
      assistantMessage(`msg_sc_c_asst_${String(i).padStart(4, "0")}`, created + 10, [
        { type: "text", text: `Short reply ${i + 1}: acknowledged.` },
      ]),
    );
  }
  return {
    info: {
      id: "ses_scroll_scenarios_c",
      projectID: "p_scroll_scenarios",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome: "succeeded",
      time: { created: BASE_TIME, updated: BASE_TIME + 200_000, busy: BASE_TIME },
      title: "scroll-fixture-c",
      location: { directory: "/tmp" },
    },
    messages,
  };
}

/** Tool-heavy turns with reasoning + expandable shell cards and text blocks. */
function fixtureA(): unknown {
  const messages: unknown[] = [];
  for (let i = 0; i < 30; i++) {
    const created = BASE_TIME + i * 2000;
    messages.push({
      id: `msg_sc_a_user_${String(i).padStart(3, "0")}`,
      time: { created },
      text: `Run the full check suite for item ${i + 1} and summarize what you found.`,
      type: "user",
    });
    const content: unknown[] = [];
    if (i % 3 === 0) {
      content.push({
        type: "reasoning",
        text: `Inspecting request ${i + 1} and planning the checks.`,
        time: { created: created + 10, completed: created + 20 },
      });
    }
    content.push({
      type: "text",
      text:
        `Working on item ${i + 1}.\n\n` +
        "```ts\nexport function measure(rows: { height: number }[]): number {\n  return rows.reduce((total, row) => total + row.height, 0);\n}\n```\n\n" +
        "| Column A | Column B |\n| --- | --- |\n| alpha | **one** |\n| beta | **two** |\n",
    });
    for (let t = 0; t < 8; t++) {
      content.push({
        type: "tool",
        id: `call_${i}_${t}`,
        name: "shell",
        executed: false,
        time: { created: created + 40 + t, ran: created + 45 + t, completed: created + 50 + t },
        state: {
          status: "completed",
          input: { command: `echo "item ${i + 1} probe ${t}"`, description: `probe ${t}` },
          content: [{ type: "text", text: `item ${i + 1} probe ${t}\nline two\nline three` }],
          metadata: { status: "completed", truncated: false, exit: 0 },
        },
      });
    }
    messages.push(assistantMessage(`msg_sc_a_asst_${String(i).padStart(3, "0")}`, created + 30, content));
    messages.push(
      assistantMessage(`msg_sc_a_end_${String(i).padStart(3, "0")}`, created + 60, [
        {
          type: "text",
          text:
            `Finished item ${i + 1}.\n\n` +
            "Section: the transcript contains prose, code, tables and tool output. Scrolling through it should stay calm and the visible content must not move when rows above are realized. ".repeat(2),
        },
      ]),
    );
  }
  return {
    info: {
      id: "ses_scroll_scenarios_a",
      projectID: "p_scroll_scenarios",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome: "succeeded",
      time: { created: BASE_TIME, updated: BASE_TIME + 100_000, busy: BASE_TIME },
      title: "scroll-fixture-a",
      location: { directory: "/tmp" },
    },
    messages,
  };
}

const dist = join(REPO, "dist", "index.html");
if (!existsSync(dist)) {
  console.error("FAIL dist not built — run `bun run build` before scroll-scenarios");
  process.exit(1);
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const p = s.port!;
  s.stop(true);
  return p;
}
async function waitHttp(url: string): Promise<void> {
  const end = Date.now() + 40_000;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok || r.status < 500) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`never served ${url}`);
}

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

async function viewportRows(page: any) {
  return page.evaluate(() => {
    const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
    const rows = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")].map((el) => {
      const r = el.getBoundingClientRect();
      const vr = vp.getBoundingClientRect();
      return {
        id: el.getAttribute("data-message-id"),
        top: Math.round(r.top - vr.top),
        bottom: Math.round(r.bottom - vr.top),
        visible: r.bottom > vr.top && r.top < vr.bottom,
        height: Math.round(r.height),
      };
    });
    return { st: Math.round(vp.scrollTop), sh: Math.round(vp.scrollHeight), ch: Math.round(vp.clientHeight), rows };
  });
}

const h: Awaited<ReturnType<typeof start>> = await start({ artifactsDir: EVID });
const workspace: any = { h, browser: null, prodProxy: null };
let browser: any = null;
try {
  const port = freePort();
  const penv: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of Object.keys(penv)) if (k.startsWith("WEBUI_")) delete penv[k];
  delete penv.WEBUI_PASSWORD;
  Object.assign(penv, {
    NODE_ENV: "production", WEBUI_SANDBOX: "1", WEBUI_NO_SETUP: "1", WEBUI_HOST: "127.0.0.1",
    WEBUI_PROXY_PORT: String(port), WEBUI_EXTENSION_DIR: h.paths.extensions,
    WEBUI_ENGINE_URL: h.engine.url, WEBUI_ENGINE_PASSWORD: h.engine.password, WEBUI_TELEMETRY: "0",
  });
  workspace.prodProxy = Bun.spawn(["bun", "run", join(REPO, "server", "index.ts")], {
    cwd: REPO, stdio: ["ignore", "pipe", "pipe"], env: penv,
  });
  const origin = `http://127.0.0.1:${port}`;
  await waitHttp(`${origin}/api/webui/status`);
  await waitHttp(`${origin}/`);

  const fixtureCData = fixtureC();
  const impC: any = await h.client.json("/api/experimental/session/import", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fixtureCData),
  });
  const sidC = String(impC.data.id);
  const fixtureAData = fixtureA();
  const impA: any = await h.client.json("/api/experimental/session/import", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fixtureAData),
  });
  const sidA = String(impA.data.id);

  const chromium = h.browser.chromium as any;
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"], executablePath: h.browser.executablePath });
  workspace.browser = browser;

  const userMsgs = (fixtureCData as { messages: Array<{ id: string; type: string; text?: string }> }).messages.filter((m) => m.type === "user") as Array<{ id: string; text: string }>;

  // ---------- Desktop: rail, search, find, selection, panes ----------
  const dctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await dctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e: any) => errors.push(e.message));

  await page.goto(`${origin}/session/${sidC}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForFunction(`document.querySelectorAll('[data-oc-transcript] [data-message-id]').length > 0 && !!document.querySelector('[data-oc-composer-input]')`, undefined, { timeout: 30_000 });
  await sleep(900);

  // Rail jump: click the dot for a user turn deep in history.
  const targetRail = userMsgs[Math.floor(userMsgs.length * 0.35)]!;
  const dots = await page.evaluate(() => document.querySelectorAll("[data-rail-id]").length);
  const hasDot = await page.evaluate((id: string) => !!document.querySelector(`[data-rail-id="${CSS.escape(id)}"]`), targetRail.id);
  if (hasDot) {
    await page.locator(`[data-rail-id="${targetRail.id}"]`).click({ force: true });
  }
  let railOk = false;
  for (let i = 0; i < 60 && hasDot; i++) {
    await sleep(100);
    const v = await viewportRows(page);
    const r = v.rows.find((x: any) => x.id === targetRail.id);
    if (r && r.visible && r.top >= -5 && r.top < 220) { railOk = true; break; }

  }

  check("rail dot jumps to the message", hasDot && railOk, `dots=${dots} target=${targetRail.id.slice(-6)}`);

  // Search jump: open global search, query a unique message, click the hit.
  const targetSearch = userMsgs[60]!;
  const q = targetSearch.text.trim();
  await page.evaluate(() => window.dispatchEvent(new Event("webui:open-search")));
  await page.waitForSelector("#session-search", { timeout: 5000 });
  await page.fill("#session-search", q);
  await page.waitForFunction(
    (needle: string) => [...document.querySelectorAll('[role="dialog"][aria-label="Search sessions and messages"] button')].some((b) => (b.textContent || "").includes(needle)),
    q.slice(0, Math.min(18, q.length)),
    { timeout: 8000 },
  );
  const hitCount = await page.evaluate((needle: string) => [...document.querySelectorAll('[role="dialog"][aria-label="Search sessions and messages"] button')].filter((b) => (b.textContent || "").includes(needle)).length, q.slice(0, Math.min(18, q.length)));
  const clicked = await page.evaluate((needle: string) => {
    const b = [...document.querySelectorAll('[role="dialog"][aria-label="Search sessions and messages"] button')].find((x) => (x.textContent || "").includes(needle)) as HTMLElement | undefined;
    if (b) { b.click(); return true; }
    return false;
  }, q.slice(0, Math.min(18, q.length)));
  let searchOk = false;
  for (let i = 0; i < 50 && clicked; i++) {
    await sleep(100);
    const v = await viewportRows(page);
    const r = v.rows.find((x: any) => x.id === targetSearch.id);
    if (r && r.visible && r.top >= -5 && r.top < 420) { searchOk = true; break; }
  }

  check("search hit jumps to the message", clicked && searchOk, `hits=${hitCount} target=${targetSearch.id.slice(-6)}`);

  // Browser find in the mounted window + text selection.
  const cdpFind = await dctx.newCDPSession(page);
  await cdpFind.send("DOM.enable");
  const findWord = await page.evaluate(() => {
    const row = document.querySelector("[data-oc-transcript] [data-message-id]") as HTMLElement | null;
    return (row?.innerText || "").trim().split(/\s+/)[0] || "";
  });
  const findRes: any = await cdpFind.send("DOM.performSearch", { query: findWord });
  await cdpFind.send("DOM.discardSearchResults", { searchId: findRes.searchId });
  const rangeSel = await page.evaluate(() => {
    const row = document.querySelector("[data-oc-transcript] [data-message-id]") as HTMLElement | null;
    if (!row) return "";
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const t = walker.nextNode();
    if (!t || !t.textContent) return "";
    const r = document.createRange();
    r.setStart(t, 0);
    r.setEnd(t, Math.min(t.textContent.length, 6));
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    const s = sel.toString();
    sel.removeAllRanges();
    return s;
  });
  check("find in page locates mounted text and text selection works", findRes.resultCount > 0 && rangeSel.length > 0, JSON.stringify({ findWord, resultCount: findRes.resultCount, rangeSel }));
  await cdpFind.detach().catch(() => {});

  // Two panes: open split picker, pick fixture-a session, scroll one independently.
  let twoOk = false;
  let twoDetail = "";
  {
    await page.locator('button[title^="Split view"]').click({ force: true });
    await sleep(400);

    const picked = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[role="dialog"] button')].filter((b) => (b.textContent || "").includes("scroll-fixture-a"));
      const b = rows[rows.length - 1] as HTMLElement | undefined;
      if (b) { b.click(); return true; }
      return false;
    });
    void picked;

    for (let i = 0; i < 60; i++) {
      await sleep(100);
      const panes = await page.evaluate(() => [...document.querySelectorAll('[data-slot="message-scroller-viewport"]')].filter((v) => (v as HTMLElement).offsetParent !== null).map((vp: any) => {
        const p = vp.closest(".pane-surface") ?? vp;
        return { rows: p.querySelectorAll("[data-oc-transcript] [data-message-id]").length, st: Math.round((vp as HTMLElement).scrollTop) };
      }));
      if (panes.length >= 2 && panes.every((p: any) => p.rows > 0)) {
        await sleep(900);
        const settled = await page.evaluate(() => [...document.querySelectorAll('[data-slot="message-scroller-viewport"]')].filter((v) => (v as HTMLElement).offsetParent !== null).map((vp) => ({ rows: (vp.closest(".pane-surface") ?? vp).querySelectorAll("[data-oc-transcript] [data-message-id]").length, st: Math.round((vp as HTMLElement).scrollTop) })));
        const before = settled.map((p: any) => p.st);
        await page.evaluate(() => {
          const vps = [...document.querySelectorAll('[data-slot="message-scroller-viewport"]')].filter((v) => (v as HTMLElement).offsetParent !== null) as HTMLElement[];
          vps[0]!.scrollTop = Math.round(vps[0]!.scrollHeight * 0.4);
        });
        await sleep(700);
        const after = await page.evaluate(() => [...document.querySelectorAll('[data-slot="message-scroller-viewport"]')].filter((v) => (v as HTMLElement).offsetParent !== null).map((vp: any) => {
          const el = vp as HTMLElement;
          const p = el.closest(".pane-surface") ?? el;
          const rows = p.querySelectorAll("[data-oc-transcript] [data-message-id]").length;
          const vr = el.getBoundingClientRect();
          const hit = [-30, 0, 30].some((d) =>
            document.elementFromPoint(vr.left + vr.width / 2, vr.top + vr.height / 2 + d)?.closest?.("[data-message-id]"),
          );
          return { st: Math.round(el.scrollTop), rows, hit };
        }));
        const secondUnchanged = after[1] && Math.abs(after[1].st - before[1]!) <= 2;
        const firstMoved = after[0] && Math.abs(after[0].st - before[0]!) > 100;
        const bothHaveRows = after.every((p: any) => p.rows > 0 && p.rows <= 20);
        const noBlank = after.every((p: any) => p.hit);
        twoOk = !!(secondUnchanged && firstMoved && bothHaveRows && noBlank);
        twoDetail = JSON.stringify({ before, after });
        break;
      }
      if (i === 59) twoDetail = "panes never both populated";
    }
  }
  check("two panes render and scroll independently", twoOk, twoDetail);

  await page.screenshot({ path: join(EVID, "desktop-after.png") });
  check("desktop scenario page has no errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await dctx.close();

  // ---------- Tool / reasoning expansion above the viewport (fixture a) ----------
  const actx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const apage = await actx.newPage();
  const aerrors: string[] = [];
  apage.on("pageerror", (e: any) => aerrors.push(e.message));
  await apage.goto(`${origin}/session/${sidA}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await apage.waitForFunction(`document.querySelectorAll('[data-oc-transcript] [data-message-id]').length > 0 && !!document.querySelector('[data-oc-composer-input]')`, undefined, { timeout: 30_000 });
  await sleep(1200);

  // Find a mounted row with a tool button or reasoning group near mid-history.
  let expandOk = false;
  let expandDetail = "";
  for (const frac of [0.55, 0.5, 0.6, 0.45, 0.65, 0.4, 0.7]) {
    await apage.evaluate((f: number) => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      vp.scrollTop = Math.round(vp.scrollHeight * f);
    }, frac);
    await sleep(700);
    // Find a mounted tool/reasoning row with an expand button.
    const found = await apage.evaluate(() => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const vr = vp.getBoundingClientRect();
      const rowEls = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")] as HTMLElement[];
      for (const row of rowEls) {
        const rr = row.getBoundingClientRect();
        if (rr.bottom <= vr.top || rr.top >= vr.bottom) continue;
        const btn = (row.querySelector("[data-oc-reasoning-group] button") || row.querySelector("[data-oc-tool-card] button")) as HTMLElement | null;
        if (btn) return { id: row.getAttribute("data-message-id"), kind: row.querySelector("[data-oc-reasoning-group] button") ? "reasoning" : "tool", rowHeight: Math.round(rr.height) };
      }
      return null;
    });
    if (!found) continue;
    // Place that row just above the viewport (still mounted in the buffer).
    const placed = await apage.evaluate((id: string) => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const row = document.querySelector(`[data-oc-transcript] [data-message-id="${CSS.escape(id)}"]`) as HTMLElement;
      if (!row) return false;
      const vr = vp.getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      const delta = rr.bottom - vr.top + 24; // move row 24px above the top edge
      vp.scrollTop = vp.scrollTop + delta;
      return true;
    }, found.id);
    await sleep(500);
    void placed;
    const layout = await apage.evaluate((id: string) => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const vr = vp.getBoundingClientRect();
      const row = document.querySelector(`[data-oc-transcript] [data-message-id="${CSS.escape(id)}"]`) as HTMLElement | null;
      const anchorRow = [...document.querySelectorAll("[data-oc-transcript] [data-message-id]")].find((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= vr.top && r.top < vr.top + 240;
      }) as HTMLElement | undefined;
      if (!row || !anchorRow) return null;
      const rr = row.getBoundingClientRect();
      const ar = anchorRow.getBoundingClientRect();
      return {
        rowBottomAbove: rr.bottom <= vr.top,
        rowHeight: Math.round(rr.height),
        anchorId: anchorRow.getAttribute("data-message-id"),
        anchorOffset: Math.round(ar.top - vr.top),
        centerHit: [-30, 0, 30].some((d) =>
          !!document.elementFromPoint(vr.left + vr.width / 2, vr.top + vr.height / 2 + d)?.closest?.("[data-message-id]"),
        ),
      };
    }, found.id);
    if (!layout || !layout.rowBottomAbove) continue;
    // Click the expand control on the row above the viewport.
    await apage.evaluate((id: string) => {
      const row = document.querySelector(`[data-oc-transcript] [data-message-id="${CSS.escape(id)}"]`) as HTMLElement | null;
      const btn = (row?.querySelector("[data-oc-reasoning-group] button") || row?.querySelector("[data-oc-tool-card] button")) as HTMLElement | null;
      btn?.click();
    }, found.id);
    await sleep(600);
    const after = await apage.evaluate(({ id, anchorId }: { id: string; anchorId: string }) => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const vr = vp.getBoundingClientRect();
      const row = document.querySelector(`[data-oc-transcript] [data-message-id="${CSS.escape(id)}"]`) as HTMLElement | null;
      const anchorRow = document.querySelector(`[data-oc-transcript] [data-message-id="${CSS.escape(anchorId)}"]`) as HTMLElement | null;
      if (!row || !anchorRow) return null;
      const ar = anchorRow.getBoundingClientRect();
      return {
        rowHeight: Math.round(row.getBoundingClientRect().height),
        anchorOffset: Math.round(ar.top - vr.top),
        centerHit: [-30, 0, 30].some((d) =>
          !!document.elementFromPoint(vr.left + vr.width / 2, vr.top + vr.height / 2 + d)?.closest?.("[data-message-id]"),
        ),
      };
    }, { id: found.id, anchorId: layout.anchorId! });
    const grew = !!after && after.rowHeight > layout.rowHeight + 4;
    const held = !!after && Math.abs(after.anchorOffset - layout.anchorOffset) <= 2;
    const noBlank = !!after && after.centerHit;
    expandOk = grew && held && noBlank;
    expandDetail = JSON.stringify({ kind: found.kind, id: found.id.slice(-6), before: layout, after });
    if (expandOk) break;
  }
  check("opening a tool/thinking block above the viewport keeps the anchor", expandOk, expandDetail);
  await apage.screenshot({ path: join(EVID, "expanded-above.png") });
  check("fixture-a scenario page has no errors", aerrors.length === 0, aerrors.slice(0, 2).join(" | "));
  await actx.close();

  // ---------- Phone rotate ----------
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const mpage = await mctx.newPage();
  const merrors: string[] = [];
  mpage.on("pageerror", (e: any) => merrors.push(e.message));
  await mpage.goto(`${origin}/session/${sidC}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await mpage.waitForFunction(`document.querySelectorAll('[data-oc-transcript] [data-message-id]').length > 0 && !!document.querySelector('[data-oc-composer-input]')`, undefined, { timeout: 30_000 });
  await sleep(800);
  const beforeRotate = await viewportRows(mpage);
  await mpage.setViewportSize({ width: 844, height: 390 });
  await sleep(900);
  const afterRotate = await viewportRows(mpage);
  const visibleAfter = afterRotate.rows.filter((r: any) => r.visible).length;
  const rotateHit = await mpage.evaluate(() => {
    const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
    const vr = vp.getBoundingClientRect();
    return [-30, 0, 30].some((d) =>
      !!document.elementFromPoint(vr.left + vr.width / 2, vr.top + vr.height / 2 + d)?.closest?.("[data-message-id]"),
    );
  });
  check("rotating the phone reflows and keeps rows covering the viewport", visibleAfter >= 1 && rotateHit && afterRotate.rows.length <= 20, JSON.stringify({ beforeRows: beforeRotate.rows.length, afterRows: afterRotate.rows.length, visibleAfter, rotateHit, st: afterRotate.st }));
  await mpage.screenshot({ path: join(EVID, "phone-landscape.png") });
  await mctx.close();
  check("phone scenario page has no errors", merrors.length === 0, merrors.slice(0, 2).join(" | "));
} catch (err) {
  fail++;
  console.log("FAIL scenarios crashed —", err instanceof Error ? (err.stack ?? err.message) : String(err));
} finally {
  try { await workspace.browser?.close(); } catch {}
  try { workspace.prodProxy?.kill(); } catch {}
  try { await workspace.h?.stop(); } catch {}
}
console.log(`scenarios: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
