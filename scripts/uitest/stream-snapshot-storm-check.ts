#!/usr/bin/env bun
/**
 * Pending-gap snapshot storm check (review finding 2):
 * a sustained offset gap with new deltas every 25 ms must not turn into a
 * full-history request storm. One snapshot request in flight per session,
 * next at the earliest 500 ms after the last finished, backoff growing to
 * 5 s while nothing improves, new deltas never resetting it, newest page
 * only (no cursor/full-history walk), and at most 3 requests in 3 s.
 * Also exercises the same storm through the real browser page.
 */
import { mkdirSync } from "node:fs";
import { getState, handleEvent, selectSession } from "../../src/store";
import type { SessionInfo } from "../../src/api/types";
import type { V2Event } from "../../src/api/events";
import { Reporter, expect, sleep, start, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/stream-snapshot-storm";
mkdirSync(EVIDENCE, { recursive: true });

// ---- unit store harness ---------------------------------------------------
const ls = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => ls.get(k) ?? null,
  setItem: (k: string, v: string) => void ls.set(k, v),
  removeItem: (k: string) => void ls.delete(k),
  clear: () => ls.clear(),
  key: (i: number) => [...ls.keys()][i] ?? null,
  get length() {
    return ls.size;
  },
} as Storage;

let messageDelayMs = 0;
let activeMessages = 0;
let maxActiveMessages = 0;
const messageRequests: Array<{ at: number; url: string }> = [];
const sid = "ses_storm_unit";
const mid = "msg_storm_unit";
const sessionInfo = {
  id: sid,
  projectID: "p",
  title: "t",
  cost: 0,
  tokens: {},
  time: { created: 1, updated: 2 },
  location: { directory: "/tmp" },
  model: { id: "m", providerID: "prov" },
} as unknown as SessionInfo;
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  // Absolute URLs (testkit UI/proxy clients) go to the real network; relative
  // /api URLs from the unit store stay on this mock.
  if (/^https?:\/\//i.test(raw)) return realFetch(input, init);
  const u = new URL(raw, "http://test.local");
  const path = u.pathname;
  if (path === "/api/debug") return json({});
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/session") return json({ data: [sessionInfo], cursor: { previous: null, next: null } });
  if (path === "/api/session/active") return json({ data: {} });
  if (path === "/api/webui/replay") return json({ data: [] });
  let m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m) return json({ data: sessionInfo });
  m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    messageRequests.push({ at: Date.now(), url: u.pathname + u.search });
    activeMessages++;
    maxActiveMessages = Math.max(maxActiveMessages, activeMessages);
    try {
      if (messageDelayMs > 0) await sleep(messageDelayMs);
      return json({ data: [], cursor: { previous: null, next: null } });
    } finally {
      activeMessages--;
    }
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m) return json({ data: [] });
  return json({ data: [] });
}) as typeof fetch;

let seq = 0;
function emit(type: string, data: Record<string, unknown>, offset?: number) {
  handleEvent({
    id: `evt_storm_unit_${++seq}`,
    created: 1000 + seq,
    type,
    data: { sessionID: sid, ...data } as V2Event["data"],
    ...(offset !== undefined ? { streamOffset: offset } : {}),
  } as V2Event);
}

const rep = new Reporter();
let h: TestkitHandle | null = null;
let extraBrowser: any = null;

try {
  // ---- 1) Unit: continuous gap deltas + slow empty snapshots -------------
  await selectSession(sid);
  await sleep(20);
  emit("session.execution.started", { assistantMessageID: mid });
  emit("session.text.started", { assistantMessageID: mid, ordinal: 0 });
  await sleep(100);
  messageRequests.length = 0;
  activeMessages = 0;
  maxActiveMessages = 0;
  messageDelayMs = 120;
  const startAt = Date.now();
  let i = 0;
  while (Date.now() - startAt < 3200) {
    emit("session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "Z" }, 5000 + i);
    i++;
    await sleep(25);
  }
  const times = messageRequests.map((r) => r.at - startAt);
  const inWindow = messageRequests.filter((r) => r.at >= startAt && r.at <= startAt + 3000);
  const hasCursor = messageRequests.some((r) => /cursor=/.test(r.url));
  const onlyNewestPage = messageRequests.every((r) => /limit=200/.test(r.url) && !/cursor=/.test(r.url));
  const liveEntry = getState().live.find((a) => a.sessionID === sid && a.id === mid);
  const lane = liveEntry?.streams?.["text:0"];
  rep.check("unit storm: at most 3 snapshot requests in 3 s of continuous gap deltas", () => {
    expect(inWindow.length <= 3, `requests in 3s=${inWindow.length} times=${JSON.stringify(times)}`).toBe(true);
    expect(inWindow.length >= 1, "at least one snapshot was requested").toBe(true);
  });
  rep.check("unit storm: at most one snapshot request in flight per session", () => {
    expect(maxActiveMessages <= 1, `max concurrent=${maxActiveMessages}`).toBe(true);
  });
  rep.check("unit storm: newest page only (no cursor/full-history walk)", () => {
    expect(hasCursor, "no cursor request").toBe(false);
    expect(onlyNewestPage, `urls=${JSON.stringify(messageRequests.map((r) => r.url))}`).toBe(true);
  });
  rep.check("unit storm: backoff grows while nothing improves; new deltas do not reset it", () => {
    const gaps: number[] = [];
    for (let k = 1; k < times.length; k++) gaps.push(times[k]! - times[k - 1]!);
    expect(gaps.length >= 2, `request gaps=${JSON.stringify(gaps)} times=${JSON.stringify(times)}`).toBe(true);
    expect(gaps[0]! >= 500, `first gap=${gaps[0]}ms >= 500ms after finish`).toBe(true);
    expect(gaps[1]! >= 900, `second gap=${gaps[1]}ms grew while nothing improved`).toBe(true);
  });
  rep.check("unit storm: gap deltas stay pending (never appended by guess)", () => {
    expect(lane?.pending?.length ?? 0, `pending=${lane?.pending?.length ?? 0}`).toBeGreaterThan(0);
    expect(liveEntry?.content.find((p) => p.type === "text" && p.ordinal === 0), "text part exists").toBeTruthy();
  });
  messageDelayMs = 0;
  await sleep(50);

  // ---- 2) Real browser storm ---------------------------------------------
  h = await start({ artifactsDir: EVIDENCE });
  if (!h.browser.available || !h.browser.chromium) throw new Error(h.browser.reason ?? "no browser");
  const ui = h.ui;
  await ui.start();
  const appUrl = ui.appUrl;
  if (!appUrl) throw new Error("no app URL");
  const stormSid = String((await h.client.createSession({ title: "storm page" }) as { id: string }).id);
  const launcher = h.browser.chromium as unknown as { launch(opts: Record<string, unknown>): Promise<any> };
  extraBrowser = await launcher.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
  });
  const ctx = await extraBrowser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  const hits: number[] = [];
  const urls: string[] = [];
  let active = 0;
  let activeSnapshots = 0;
  let maxActiveSnapshots = 0;
  await page.route(`**/api/session/${stormSid}/message**`, async (route: any) => {
    const url = route.request().url();
    const isSnapshot = url.includes("limit=200");
    active++;
    if (isSnapshot) {
      activeSnapshots++;
      maxActiveSnapshots = Math.max(maxActiveSnapshots, activeSnapshots);
      hits.push(Date.now());
    }
    urls.push(url);
    await sleep(120);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [], cursor: { previous: null, next: null } }),
    });
    if (isSnapshot) activeSnapshots--;
    active--;
  });
  await page.route("**/api/webui/replay**", async (route: any) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: [] }) });
  });
  await page.goto(`${appUrl}/session/${stormSid}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
  // Let the page's own initial load settle before measuring the storm.
  const settleBy = Date.now() + 5000;
  while (active > 0 && Date.now() < settleBy) await sleep(20);
  await sleep(500);
  hits.length = 0;
  urls.length = 0;
  maxActiveSnapshots = 0;
  const tStart = Date.now();
  await page.evaluate(`(() => {
    let i = 0;
    window.__stormTimer = setInterval(() => {
      import("/src/store.ts").then((m) => {
        m.handleEvent({
          id: "evt_bstorm_" + i,
          created: Date.now(),
          type: "session.text.delta",
          streamOffset: 1000 + i,
          data: { sessionID: ${JSON.stringify(stormSid)}, assistantMessageID: "msg_storm", ordinal: 0, delta: "Z" },
        });
      });
      i++;
    }, 25);
    return true;
  })()`);
  await sleep(3100);
  await page.evaluate(() => clearInterval((window as any).__stormTimer));
  const elapsed = (Date.now() - tStart) / 1000;
  const during = hits.filter((t) => t >= tStart);
  const browserCursor = urls.some((u) => /cursor=/.test(u));
  rep.check("browser storm: at most 3 snapshot requests in 3 s (real page, delayed empty snapshots)", () => {
    expect(during.length / elapsed <= 1.2, `${during.length} requests in ${elapsed.toFixed(2)}s (${(during.length / elapsed).toFixed(1)}/s)`).toBe(true);
    expect(during.length <= 3, `${during.length} requests in ${elapsed.toFixed(2)}s`).toBe(true);
    expect(during.length >= 1, "snapshot requests happened").toBe(true);
  });
  rep.check("browser storm: at most one snapshot request in flight", () => {
    expect(maxActiveSnapshots <= 1, `max concurrent snapshot requests=${maxActiveSnapshots}`).toBe(true);
  });
  rep.check("browser storm: newest page only, no cursor walk", () => {
    expect(browserCursor, "no cursor request").toBe(false);
  });
  await page.screenshot({ path: `${EVIDENCE}/final.png` }).catch(() => {});
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("stream-snapshot-storm-check");
  try {
    if (extraBrowser) await extraBrowser.close();
  } catch {
    /* ignore */
  }
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
