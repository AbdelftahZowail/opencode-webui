#!/usr/bin/env bun
/**
 * Transcript scroll-smoothness regression (real Chromium, isolated engine).
 *
 *   bun run scripts/uitest/scroll-smoothness.ts
 *
 * Imports a long idle session, scrolls it bottom -> top -> bottom with real
 * touch flings at 4x CPU throttle through the production proxy, and asserts
 * the transcript window stays bounded, never jumps, never shows a blank frame,
 * and does not blow frame-time or heap budgets. Limits are deliberately loose
 * (the exact measurements live in the scroll report); the check fails on the
 * old unbounded 60-row backfill and content-visibility shifts.
 *
 * Requires a production build (`bun run build`) for dist/.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { sleep, start } from "../testkit/harness";

const REPO = join(import.meta.dir, "..", "..");
const EVIDENCE = "/tmp/opencode/evidence/scroll/smoothness";
mkdirSync(EVIDENCE, { recursive: true });

const MESSAGE_COUNT = 160; // 80 user + 80 assistant short rows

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
    } catch {
      /* wait */
    }
    await sleep(200);
  }
  throw new Error(`server never answered ${url}`);
}

function makeFixture(): unknown {
  const base = 1_700_000_000_000;
  const messages: unknown[] = [];
  const n = MESSAGE_COUNT / 2;
  for (let i = 0; i < n; i++) {
    messages.push({
      id: `msg_smooth_test_${String(i * 2).padStart(4, "0")}`,
      time: { created: base + i * 1000 },
      text: `Question ${i + 1}: how does scrolling stay steady?`,
      type: "user",
    });
    messages.push({
      id: `msg_smooth_test_${String(i * 2 + 1).padStart(4, "0")}`,
      time: { created: base + i * 1000 + 10, completed: base + i * 1000 + 40 },
      type: "assistant",
      agent: "build",
      model: { id: "scripted", providerID: "mock" },
      content: [{ type: "text", text: `Reply ${i + 1}: rows stay in a bounded window.` }],
      finish: "stop",
      rawFinish: "stop",
      cost: 0,
      tokens: { input: 100, output: 12, reasoning: 0, cache: { read: 0, write: 0 } },
    });
  }
  return {
    info: {
      id: "ses_scroll_smoothness",
      projectID: "p_scroll_smoothness",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome: "succeeded",
      time: { created: base, updated: base + n * 1000, busy: base, idle: base + n * 1000 },
      title: "scroll smoothness fixture",
      location: { directory: "/tmp" },
    },
    messages,
  };
}

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const dist = join(REPO, "dist", "index.html");
if (!existsSync(dist)) {
  console.error("FAIL dist not built — run `bun run build` before scroll-smoothness");
  process.exit(1);
}

let h: Awaited<ReturnType<typeof start>> | null = null;
let proxy: ReturnType<typeof Bun.spawn> | null = null;
let browser: any = null;

try {
  h = await start({ artifactsDir: EVIDENCE });
  if (!h.browser.available || !h.browser.chromium) {
    console.log(`SKIP scroll smoothness — ${h.browser.reason ?? "no browser"}`);
    process.exit(0);
  }
  const port = freePort();
  const penv: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of Object.keys(penv)) if (k.startsWith("WEBUI_")) delete penv[k];
  delete penv.WEBUI_PASSWORD;
  Object.assign(penv, {
    NODE_ENV: "production",
    WEBUI_SANDBOX: "1",
    WEBUI_NO_SETUP: "1",
    WEBUI_HOST: "127.0.0.1",
    WEBUI_PROXY_PORT: String(port),
    WEBUI_EXTENSION_DIR: h.paths.extensions,
    WEBUI_ENGINE_URL: h.engine.url,
    WEBUI_ENGINE_PASSWORD: h.engine.password,
    WEBUI_TELEMETRY: "0",
  });
  proxy = Bun.spawn(["bun", "run", join(REPO, "server", "index.ts")], {
    cwd: REPO,
    stdio: ["ignore", "pipe", "pipe"],
    env: penv,
  });
  const origin = `http://127.0.0.1:${port}`;
  await waitHttp(`${origin}/api/webui/status`);
  await waitHttp(`${origin}/`);

  const imported: any = await h.client.json("/api/experimental/session/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(makeFixture()),
  });
  const sid = String(imported.data.id);

  browser = await h.browser.chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    executablePath: h.browser.executablePath,
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await cdp.send("Runtime.enable");
  await cdp.send("HeapProfiler.enable");
  const pageErrors: string[] = [];
  page.on("pageerror", (e: any) => pageErrors.push(e.message));

  await page.goto(`${origin}/session/${sid}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForFunction(
    `document.querySelectorAll('[data-oc-transcript] [data-message-id]').length > 0 && !!document.querySelector('[data-oc-composer-input]')`,
    undefined,
    { timeout: 30_000 },
  );
  await page.evaluate(() => (document as any).fonts?.ready ?? null);
  await sleep(1000);
  await page.screenshot({ path: join(EVIDENCE, "1-start.png") });

  const getInfo = () =>
    page.evaluate(() => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const tr = document.querySelector("[data-oc-transcript]") as HTMLElement;
      return {
        st: Math.round(vp.scrollTop),
        sh: Math.round(vp.scrollHeight),
        ch: Math.round(vp.clientHeight),
        rows: tr.querySelectorAll("[data-message-id]").length,
        transcriptEls: tr.querySelectorAll("*").length,
        pageEls: document.getElementsByTagName("*").length,
      };
    });
  const heap = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const r: any = await cdp.send("Runtime.getHeapUsage");
    return Math.round(r.usedSize);
  };
  const startInfo = await getInfo();
  const startHeap = await heap();

  await page.evaluate(() => {
    const w = window as any;
    const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
    const transcript = document.querySelector("[data-oc-transcript]") as HTMLElement;
    if (!vp || !transcript) throw new Error("transcript missing");
    type Jump = { shift: number; dr: number; ds: number; from: number; at: number };
    const m = (w.__smooth = {
      on: false,
      frameAt: [] as number[],
      progWrites: [] as Array<{ t: number; d: number }>,
      jumps: [] as Jump[],
      blankChecks: 0,
      blankFrames: 0,
      maxRows: 0,
      maxTranscriptEls: 0,
      maxPageEls: 0,
      vpRect: vp.getBoundingClientRect(),
      anchor: null as HTMLElement | null,
      prevTop: 0,
      prevScroll: 0,
      prevFrameAt: 0,
    });
    const stDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    Object.defineProperty(vp, "scrollTop", {
      configurable: true,
      get() {
        return stDesc.get!.call(this) as number;
      },
      set(v: number) {
        const before = stDesc.get!.call(this) as number;
        const r = stDesc.set!.call(this, v);
        if (m.on) {
          const after = stDesc.get!.call(this) as number;
          if (Math.abs(after - before) > 0.01)
            m.progWrites.push({ t: performance.now(), d: Math.round((after - before) * 10) / 10 });
        }
        return r;
      },
    });
    const origScrollTo = Element.prototype.scrollTo;
    Element.prototype.scrollTo = function (this: Element, ...args: any[]) {
      const before = (this as HTMLElement).scrollTop;
      const r = origScrollTo.apply(this, args as any);
      if (this === vp && m.on) {
        const after = (this as HTMLElement).scrollTop;
        if (Math.abs(after - before) > 0.01)
          m.progWrites.push({ t: performance.now(), d: Math.round((after - before) * 10) / 10 });
      }
      return r;
    } as any;
    const rows: HTMLElement[] = [];
    let rowSignature = "";
    const refreshRows = () => {
      rows.length = 0;
      for (const el of transcript.querySelectorAll<HTMLElement>("[data-message-id]")) rows.push(el);
    };
    const pickAnchor = () => {
      const vr = m.vpRect;
      const centerY = vr.top + vr.height / 2;
      let best: HTMLElement | null = null;
      let lo = 0;
      let hi = rows.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = rows[mid]!.getBoundingClientRect();
        if (r.bottom < centerY) lo = mid + 1;
        else if (r.top > centerY) hi = mid - 1;
        else {
          best = rows[mid]!;
          break;
        }
      }
      m.anchor = best;
      if (best) {
        m.prevTop = best.getBoundingClientRect().top;
        m.prevScroll = vp.scrollTop;
      }
    };
    let tick = 0;
    const frame = () => {
      if (m.on) {
        const now = performance.now();
        const frameFrom = m.prevFrameAt || now;
        m.prevFrameAt = now;
        m.frameAt.push(now);
        const vr = m.vpRect;
        const st = vp.scrollTop;
        let a = m.anchor;
        if (!a || !a.isConnected) {
          pickAnchor();
          a = m.anchor;
        } else {
          const r = a.getBoundingClientRect();
          if (r.bottom <= vr.top + 2 || r.top >= vr.bottom - 2) {
            pickAnchor();
            a = m.anchor;
          } else {
            const dr = r.top - m.prevTop;
            const ds = st - m.prevScroll;
            const shift = dr + ds;
            if (Math.abs(shift) > 2) {
              m.jumps.push({
                shift: Math.round(shift * 10) / 10,
                dr: Math.round(dr * 10) / 10,
                ds: Math.round(ds * 10) / 10,
                from: frameFrom,
                at: performance.now(),
              });
            }
            m.prevTop = r.top;
            m.prevScroll = st;
          }
        }
        tick++;
        if (tick % 4 === 0) {
          m.blankChecks++;
          let hit = 0;
          const cx = vr.left + vr.width / 2;
          for (const frac of [0.33, 0.67]) {
            const y = vr.top + vr.height * frac;
            const el = document.elementFromPoint(cx, y) as HTMLElement | null;
            if (el?.closest?.("[data-oc-window-spacer]")) hit++;
          }
          if (hit > 0) m.blankFrames++;
        }
        if (tick % 8 === 0) {
          const ids = transcript.querySelectorAll<HTMLElement>("[data-message-id]");
          const first = ids[0]?.getAttribute("data-message-id") ?? "";
          const last = ids[ids.length - 1]?.getAttribute("data-message-id") ?? "";
          const rv = `${ids.length}:${first}:${last}`;
          if (rv !== rowSignature) {
            rowSignature = rv;
            refreshRows();
            m.maxRows = Math.max(m.maxRows, rows.length);
            m.maxTranscriptEls = Math.max(m.maxTranscriptEls, transcript.querySelectorAll("*").length);
            m.maxPageEls = Math.max(m.maxPageEls, document.getElementsByTagName("*").length);
          }
        }
      }
      requestAnimationFrame(frame);
    };
    refreshRows();
    requestAnimationFrame(frame);
  });

  const begin = () =>
    page.evaluate(() => {
      const m = (window as any).__smooth;
      m.on = false;
      m.frameAt.length = 0;
      m.progWrites.length = 0;
      m.jumps.length = 0;
      m.blankChecks = 0;
      m.blankFrames = 0;
      m.maxRows = 0;
      m.maxTranscriptEls = 0;
      m.maxPageEls = 0;
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const transcript = document.querySelector("[data-oc-transcript]") as HTMLElement;
      m.vpRect = vp.getBoundingClientRect();
      m.anchor = null;
      const rows = [...transcript.querySelectorAll<HTMLElement>("[data-message-id]")];
      const centerY = m.vpRect.top + m.vpRect.height / 2;
      let best: HTMLElement | null = null;
      for (const row of rows) {
        const r = row.getBoundingClientRect();
        if (r.top <= centerY && r.bottom >= centerY) {
          best = row;
          break;
        }
      }
      m.anchor = best;
      if (best) {
        m.prevTop = best.getBoundingClientRect().top;
        m.prevScroll = vp.scrollTop;
      }
      m.prevFrameAt = 0;
      m.on = true;
    });
  const stop = async () => {
    await page.evaluate(() => {
      (window as any).__smooth.on = false;
    });
    return page.evaluate(() => {
      const m = (window as any).__smooth;
      const fa: number[] = m.frameAt;
      const writes: Array<{ t: number; d: number }> = m.progWrites;
      return {
        frameAt: fa,
        jumpCount: m.jumps.length,
        jumps: m.jumps.slice(0, 20),
        writes,
        blankChecks: m.blankChecks,
        blankFrames: m.blankFrames,
        maxRows: m.maxRows,
        maxTranscriptEls: m.maxTranscriptEls,
        maxPageEls: m.maxPageEls,
      };
    });
  };

  const getVpBox = () =>
    page.evaluate(() => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
      const r = vp.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    });
  const touchDrag = async (dy: number, steps: number, stepDelayMs: number) => {
    const box = await getVpBox();
    const x = Math.round(box.left + box.width / 2);
    const margin = 46;
    let y0 = dy > 0 ? box.top + margin : box.bottom - margin;
    let y1 = y0 + dy;
    y0 = Math.round(y0);
    y1 = Math.round(y1);
    let ts = Date.now() / 1000;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }], timestamp: ts });
    for (let i = 1; i <= steps; i++) {
      ts += (stepDelayMs || 4) / 1000;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: Math.round(y0 + ((y1 - y0) * i) / steps) }],
        timestamp: ts,
      });
      if (stepDelayMs > 0) await sleep(stepDelayMs);
    }
    ts += Math.max(stepDelayMs, 4) / 1000;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: ts });
  };
  const fling = async (dir: "up" | "down") => {
    const box = await getVpBox();
    const dist = Math.round(Math.min(box.height - 100, 560));
    await touchDrag(dir === "up" ? dist : -dist, 2, 6);
  };
  const waitSettle = (quietMs = 120, timeoutMs = 2500) =>
    page.evaluate(
      ({ quietMs, timeoutMs }: { quietMs: number; timeoutMs: number }) =>
        new Promise<number>((res) => {
          const vp = document.querySelector('[data-slot="message-scroller-viewport"]') as HTMLElement;
          const t0 = performance.now();
          let last = vp.scrollTop;
          let lastChange = t0;
          const iv = setInterval(() => {
            const now = performance.now();
            const st = vp.scrollTop;
            if (Math.abs(st - last) > 0.5) {
              last = st;
              lastChange = now;
            }
            if (now - lastChange >= quietMs || now - t0 >= timeoutMs) {
              clearInterval(iv);
              res(Math.round(st));
            }
          }, 25);
        }),
      { quietMs, timeoutMs },
    );

  await begin();
  let gestures = 0;
  const deadline = Date.now() + 30_000;
  for (let i = 0; i < 40; i++) {
    const info = await getInfo();
    if (info.st <= 1 || Date.now() > deadline) break;
    await fling("up");
    gestures++;
    await waitSettle(120, 2500);
  }
  await waitSettle(150, 2500);
  const topInfo = await getInfo();
  await page.screenshot({ path: join(EVIDENCE, "2-top.png") });

  for (let i = 0; i < 40; i++) {
    const info = await getInfo();
    if (info.sh - info.st - info.ch <= 1 || Date.now() > deadline + 30_000) break;
    await fling("down");
    gestures++;
    await waitSettle(120, 2500);
  }
  await waitSettle(150, 2500);
  const endInfo = await getInfo();
  const metrics = await stop();
  const endHeap = await heap();
  await page.screenshot({ path: join(EVIDENCE, "3-bottom.png") });

  // Recompute visual jumps: subtract programmatic scrollTop writes that landed
  // within each jump frame (the probe records writes with the same clock).
  const fa: number[] = metrics.frameAt;
  const intervals: number[] = [];
  for (let i = 1; i < fa.length; i++) intervals.push(fa[i]! - fa[i - 1]!);
  const maxFrame = intervals.length ? Math.max(...intervals) : 0;
  const over100 = intervals.filter((x) => x > 100).length;
  const writes: Array<{ t: number; d: number }> = metrics.writes;
  let visualOver2 = 0;
  let maxVisual = 0;
  for (const j of metrics.jumps as Array<{ shift: number; from: number; at: number }>) {
    let p = 0;
    for (const w of writes) {
      if (w.t <= j.from) continue;
      if (w.t > j.at) break;
      p += w.d;
    }
    const v = Math.abs(j.shift - p);
    if (v > maxVisual) maxVisual = v;
    if (v > 2) visualOver2++;
  }

  console.log(
    `[scroll-smoothness] gestures=${gestures} top=${topInfo.st} endDist=${endInfo.sh - endInfo.st - endInfo.ch}` +
      ` rows=${startInfo.rows}->${metrics.maxRows} els=${metrics.maxTranscriptEls} pageEls=${metrics.maxPageEls}` +
      ` heapMB=${(startHeap / 1e6).toFixed(1)}->${(endHeap / 1e6).toFixed(1)} frames=${intervals.length}` +
      ` maxFrame=${maxFrame.toFixed(1)} over100=${over100} jumps=${metrics.jumps.length} visualOver2=${visualOver2} maxVisual=${maxVisual.toFixed(1)}` +
      ` blank=${metrics.blankFrames}/${metrics.blankChecks}`,
  );

  check("reached the top of the transcript", topInfo.st <= 2, `scrollTop=${topInfo.st}`);
  check("returned to the bottom of the transcript", endInfo.sh - endInfo.st - endInfo.ch <= 2, `distance=${endInfo.sh - endInfo.st - endInfo.ch}`);
  check("no visible jump over 2px", visualOver2 === 0, `raw=${metrics.jumpCount} visual=${visualOver2} maxVisual=${maxVisual}`);
  check("no blank frame", metrics.blankFrames === 0, `${metrics.blankFrames}/${metrics.blankChecks}`);
  check("mounted rows bounded", metrics.maxRows > 0 && metrics.maxRows <= 20, `maxRows=${metrics.maxRows}`);
  check("transcript elements bounded", metrics.maxTranscriptEls > 0 && metrics.maxTranscriptEls <= 700, `maxTranscriptEls=${metrics.maxTranscriptEls}`);
  check("page elements bounded", metrics.maxPageEls <= 1800, `maxPageEls=${metrics.maxPageEls}`);
  check("heap does not grow after up/down", endHeap - startHeap <= 8_000_000, `${(startHeap / 1e6).toFixed(1)}MB -> ${(endHeap / 1e6).toFixed(1)}MB`);
  check("no long frame over 250ms", maxFrame < 250, `maxFrame=${maxFrame.toFixed(1)}ms over100=${over100}`);
  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} catch (err) {
  failed++;
  console.log(`FAIL setup/run — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  try {
    await browser?.close();
  } catch {
    /* ignore */
  }
  try {
    proxy?.kill();
  } catch {
    /* ignore */
  }
  try {
    await h?.stop();
  } catch {
    /* ignore */
  }
}

if (failed > 0) {
  console.log(`scroll-smoothness: ${passed} passed, ${failed} failed`);
  process.exit(1);
}
console.log(`scroll-smoothness: ${passed} passed, 0 failed`);
process.exit(0);
