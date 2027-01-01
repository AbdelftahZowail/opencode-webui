#!/usr/bin/env bun
/**
 * Browser-level stream / recorder-ring resilience check (review finding 2):
 * a real engine + mock model streams >400 events (reasoning, a long text
 * answer, streamed shell-tool input, then a final text turn) through the real
 * proxy recorder and Chromium. Verifies:
 *  - session switch and two panes keep the live text exact
 *  - reload mid-stream resumes from snapshot + replay with exact text
 *  - a 30 s network gap (event SSE + snapshot polls blocked) catches up on
 *    reconnect via replay + stored snapshot
 *  - a fresh second browser context (empty localStorage) opened mid-stream
 *    from the truncated 400-event ring reconstructs the exact live prefix
 *  - every sampled live text is a prefix of the final text; the longest
 *    normal streaming freeze is under 300 ms; final persisted text is exact
 */
import { mkdirSync } from "node:fs";
import { Reporter, expect, putSharedSetting, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/stream-truncation-browser";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;
let browser2: { close(): Promise<void> } | null = null;
let page2: any = null;

const reasoning = "STREAM_REASONING_START " + "r1111aaaa ".repeat(4) + "STREAM_REASONING_END";
const text =
  "STREAM_LONG_TEXT_START " +
  Array.from({ length: 80 }, (_, i) => `S${String(i).padStart(4, "0")}`).join(" ") +
  " STREAM_LONG_TEXT_END";
const toolArgs = { command: "echo STREAM_LONG_TOOL_OK", description: "Print a marker for the stream check" };
const toolArgsText = JSON.stringify(toolArgs);
const finalTurn = "FINAL_AFTER_TOOL_TEXT";

const script = {
  title: "Stream resilience",
  chunkSize: 1,
  chunkDelayMs: 100,
  turns: [
    [
      { reasoning, chunkSize: 1, chunkDelayMs: 100 },
      { text, chunkSize: 1, chunkDelayMs: 100 },
      {
        tool: {
          name: "shell",
          args: toolArgs,
          chunkSize: 1,
          chunkDelayMs: 100,
        },
      },
    ],
    [{ text: finalTurn, chunkSize: 4, chunkDelayMs: 2 }],
  ],
};

function monitorExpr(sid: string): string {
  return `(() => {
    if (window.__mon) return true;
    const expected = ${JSON.stringify({ text, reasoning, tool: toolArgsText })};
    const sid = ${JSON.stringify(sid)};
    const mon = window.__mon = {
      active: true,
      gap: false,
      maxFreeze: 0,
      lastChange: performance.now(),
      lastKey: "",
      hadLive: false,
      changes: 0,
      bad: null,
      done: false,
      maxTextLen: 0,
      longGaps: [],
    };
    window.__monSetGap = (g) => {
      mon.gap = g;
      mon.hadLive = false;
      mon.lastKey = "";
    };
    const loop = async () => {
      try {
        const m = await import("/src/store.ts");
        const s = m.getState();
        const entries = s.live.filter((a) => a.sessionID === sid && a.id !== "pending");
        const a = entries[entries.length - 1];
        if (a) {
          const t = a.content.filter((p) => p.type === "text").map((p) => p.text).join("");
          const r = a.content.filter((p) => p.type === "reasoning").map((p) => p.text).join("");
          const tools = [...a.tools.values()];
          const u = tools.length ? tools[0].inputText : "";
          if (!mon.done && (t !== "" || r !== "" || u !== "")) {
            // Freeze is measured on live text growth while the text part is
            // streaming; reasoning/tool prefixes are checked on every tick too.
            if (t !== "") {
              const key = t.length + "|" + t.slice(-4);
              if (t.length > mon.maxTextLen) mon.maxTextLen = t.length;
              if (!mon.hadLive) {
                mon.hadLive = true;
                mon.lastChange = performance.now();
                mon.lastKey = key;
                mon.changes = 1;
              } else if (key !== mon.lastKey) {
                const now = performance.now();
                if (!mon.gap && mon.changes > 1) {
                  const elapsed = now - mon.lastChange;
                  if (elapsed > mon.maxFreeze) mon.maxFreeze = elapsed;
                  if (elapsed > 200) mon.longGaps.push({ ms: Math.round(elapsed), tLen: t.length, rLen: r.length, uLen: u.length });
                }
                mon.changes++;
                mon.lastChange = now;
                mon.lastKey = key;
              }
            }
            if (!expected.reasoning.startsWith(r)) {
              mon.bad = mon.bad || ("reasoning " + r.length + "/" + expected.reasoning.length);
            }
            if (u && !expected.tool.startsWith(u) && u !== expected.tool) {
              mon.bad = mon.bad || ("tool " + u.length + "/" + expected.tool.length + " " + u.slice(0, 40));
            }
            if (!expected.text.startsWith(t)) {
              mon.bad = mon.bad || ("text " + t.length + "/" + expected.text.length + " " + t.slice(Math.max(0, t.length - 30)));
            }
            if (t === expected.text) mon.done = true;
          }
        }
      } catch {
        /* page booting / module loading */
      }
      if (mon.done) return;
      setTimeout(loop, 20);
    };
    loop();
    return true;
  })()`;
}

function liveStateExpr(sid: string): string {
  return `(async () => {
    const m = await import("/src/store.ts");
    const s = m.getState();
    const entries = s.live.filter((a) => a.sessionID === ${JSON.stringify(sid)} && a.id !== "pending");
    const a = entries[entries.length - 1];
    if (!a) return JSON.stringify({ text: "", reasoning: "", tool: "", entries: entries.length });
    const tools = [...a.tools.values()];
    return JSON.stringify({
      text: a.content.filter((p) => p.type === "text").map((p) => p.text).join(""),
      reasoning: a.content.filter((p) => p.type === "reasoning").map((p) => p.text).join(""),
      tool: tools.length ? tools[0].inputText : "",
      entries: entries.length,
    });
  })()`;
}

async function readLive(sid: string, page?: any): Promise<{ text: string; reasoning: string; tool: string; entries: number }> {
  const raw = page
    ? await page.evaluate(liveStateExpr(sid))
    : await h!.ui.evaluate<string>(liveStateExpr(sid));
  return JSON.parse(String(raw));
}

async function readMonitor(page?: any): Promise<{
  maxFreeze: number;
  changes: number;
  bad: string | null;
  done: boolean;
  maxTextLen: number;
  longGaps?: Array<Record<string, number>>;
}> {
  const raw = page
    ? await page.evaluate(`JSON.stringify({ maxFreeze: window.__mon.maxFreeze, changes: window.__mon.changes, bad: window.__mon.bad, done: window.__mon.done, maxTextLen: window.__mon.maxTextLen, longGaps: window.__mon.longGaps })`)
    : await h!.ui.evaluate<string>(`JSON.stringify({ maxFreeze: window.__mon.maxFreeze, changes: window.__mon.changes, bad: window.__mon.bad, done: window.__mon.done, maxTextLen: window.__mon.maxTextLen, longGaps: window.__mon.longGaps })`);
  return JSON.parse(String(raw));
}

try {
  h = await start({ mockModel: script, artifactsDir: EVIDENCE });
  if (!h.browser.available || !h.mockModel || !h.browser.chromium) {
    throw new Error(h.browser.reason ?? "no browser/mock");
  }
  await h!.ui.start();
  await h!.ui.goto("/");
  await putSharedSetting(h!.proxy.url, "pref.autoAcceptPermissions", true);
  const sid = String((await h!.client.createSession({ title: "long stream" }) as { id: string }).id);
  const otherSid = String((await h!.client.createSession({ title: "switch target" }) as { id: string }).id);
  await h!.ui.goto(`/session/${sid}`);
  await h!.ui.waitForSelector("[data-oc-composer-input]");
  await waitFor(
    async () =>
      await h!.ui.evaluate<boolean>(
        `(async () => (await import("/src/prefs.ts")).getPrefs().autoAcceptPermissions === true)()`,
      ),
    { timeoutMs: 10_000, intervalMs: 50, label: "shared auto-accept pref loaded" },
  );
  await h!.ui.evaluate(monitorExpr(sid));
  await h!.ui.fill("[data-oc-composer-input]", "STREAM_RESILIENCE_PROMPT");
  await h!.ui.press("[data-oc-composer-input]", "Enter");

  // Wait for the first live content (reasoning/text).
  await waitFor(async () => Object.values(await readLive(sid)).some((v) => typeof v === "string" && v.length > 0), {
    timeoutMs: 20_000,
    intervalMs: 50,
    label: "first live content",
  });

  // ---- session switch away/back and two panes while streaming -----------
  {
    const before = await readLive(sid);
    await h!.ui.evaluate(`(async () => { const m = await import("/src/store.ts"); await m.selectSession(${JSON.stringify(otherSid)}); return true; })()`);
    await sleep(450);
    await h!.ui.evaluate(`(async () => { const m = await import("/src/store.ts"); await m.selectSession(${JSON.stringify(sid)}); return true; })()`);
    await sleep(350);
    const back = await readLive(sid);
    await h!.ui.evaluate(`(async () => { const m = await import("/src/store.ts"); await m.addSplitPane(${JSON.stringify(otherSid)}); return true; })()`);
    await sleep(450);
    await h!.ui.evaluate(`(async () => { const m = await import("/src/store.ts"); await m.focusPane("main"); return true; })()`);
    await sleep(350);
    const paned = await readLive(sid);
    // Reset to a single pane on the streaming session while still running
    // (also clears the persisted split layout so a reload reopens it cleanly).
    await h!.ui.evaluate(`(async () => {
      const m = await import("/src/store.ts");
      const sp = m.getState().panes.find((p) => p.id !== "main");
      if (sp) await m.removeSplitPane(sp.id);
      await m.selectSession(${JSON.stringify(sid)});
      return true;
    })()`);
    await sleep(250);
    await rep.check("session switch and two panes keep the live stream growing as an exact prefix", async () => {
      expect(before.text.length + before.reasoning.length > 0, "live content existed before switch").toBe(true);
      expect(back.text.startsWith(before.text) || before.text.startsWith(back.text), "switch did not corrupt text").toBe(true);
      expect(paned.text.length >= back.text.length, "split-pane focus kept live text advancing").toBe(true);
      const mon = await readMonitor();
      expect(mon.bad, "monitor prefix errors before reload").toBe(null);
    });
  }

  // ---- reload mid-stream -------------------------------------------------
  {
    const beforeReload = await readLive(sid);
    const monBeforeReload = await readMonitor();
    await h!.ui.evaluate(`(() => { setTimeout(() => location.reload(), 0); return true; })()`);
    await sleep(300);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 25_000 });
    await waitFor(
      async () =>
        await h!.ui.evaluate<boolean>(
          `(async () => { const m = await import("/src/store.ts"); return m.getState().currentSessionID === ${JSON.stringify(sid)} && m.getState().connected === true; })()`,
        ),
      { timeoutMs: 20_000, intervalMs: 100, label: "reload reconnect" },
    );
    await h!.ui.evaluate(monitorExpr(sid));
    await waitFor(async () => (await readLive(sid)).text.length > 0, {
      timeoutMs: 10_000,
      intervalMs: 50,
      label: "live text restored after reload",
    });
    const afterReload = await readLive(sid);
    expect(text.startsWith(afterReload.text), "text restored after reload is an exact prefix").toBe(true);
    await sleep(800);
    await rep.check("reload mid-stream restores an exact live prefix and keeps streaming", async () => {
      expect(beforeReload.text.length + beforeReload.reasoning.length > 0, "had live content before reload").toBe(true);
      expect(monBeforeReload.bad, "monitor before reload had no prefix error").toBe(null);
      expect(afterReload.text.length > 0, "restored live text non-empty").toBe(true);
      expect(monBeforeReload.maxFreeze < 300, `pre-reload max freeze ${monBeforeReload.maxFreeze.toFixed(1)}ms < 300ms`).toBe(true);
      const now = await readLive(sid);
      expect(text.startsWith(now.text) && now.text.length >= afterReload.text.length, "live text continues after reload").toBe(true);
    });
  }

  // ---- 30 s network gap --------------------------------------------------
  {
    const preGap = await readLive(sid);
    // Close the event stream and make all event/replay/snapshot poll calls
    // unavailable for 30 s (message polls hang, so they cannot update state).
    await h!.ui.evaluate(`(() => {
      if (!window.__origFetch) window.__origFetch = window.fetch;
      window.__gap = { active: false };
      window.fetch = function(input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || String(input);
        const method = (init && init.method) || "GET";
        if (window.__gap.active) {
          if (url.includes("/api/event") || url.includes("/api/webui/replay")) {
            return Promise.reject(new TypeError("simulated network gap"));
          }
          if (method === "GET" && /\\/api\\/session\\/[^/]+\\/message/.test(url)) {
            return new Promise(() => {});
          }
        }
        return window.__origFetch(input, init);
      };
      window.__gap.active = true;
      window.__monSetGap(true);
      return true;
    })()`);
    await h!.ui.evaluate(`(async () => { const e = await import("/src/api/events.ts"); e.reconnectEventsNow({ force: true }); return true; })()`);
    await sleep(30_000);
    const persistedBeforeUnblock = (await h!.client.messages(sid, { limit: 5 }))
      .filter((m: any) => m.type === "assistant")
      .map((m: any) => (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text ?? "").join(""))
      .join("");
    const targetLen = persistedBeforeUnblock.length;
    await h!.ui.evaluate(`(() => {
      window.__gapTest = { targetLen: ${JSON.stringify(targetLen)}, start: 0, caughtMs: -1 };
      const check = async () => {
        if (window.__gapTest.start === 0) { setTimeout(check, 5); return; }
        if (window.__gapTest.caughtMs >= 0) return;
        const m = await import("/src/store.ts");
        const s = m.getState();
        const a = s.live.filter((x) => x.sessionID === ${JSON.stringify(sid)} && x.id !== "pending").pop();
        const t = a ? a.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "";
        if (window.__gapTest.targetLen === 0 || t.length >= window.__gapTest.targetLen) {
          window.__gapTest.caughtMs = performance.now() - window.__gapTest.start;
          return;
        }
        setTimeout(check, 5);
      };
      check();
      return true;
    })()`);
    await h!.ui.evaluate(`(async () => {
      window.__gapTest.start = performance.now();
      window.__gap.active = false;
      window.__monSetGap(false);
      const e = await import("/src/api/events.ts");
      e.reconnectEventsNow({ force: true });
      return true;
    })()`);
    let caughtUpMs = -1;
    if (targetLen > 0) {
      const ok = await waitFor(
        async () => {
          const ms = await h!.ui.evaluate<number>(`window.__gapTest.caughtMs`);
          if (ms >= 0) caughtUpMs = ms;
          return ms >= 0;
        },
        { timeoutMs: 5_000, intervalMs: 10, label: "gap catch-up" },
      );
      expect(ok, "gap catch-up reached persisted text").toBe(true);
    }
    // Resume a valid freeze baseline after the intentional 30 s outage.
    await h!.ui.evaluate(`(() => { window.__monSetGap(false); return true; })()`);
    await sleep(700);
    await rep.check("30 s network gap catches up on reconnect within 300 ms from replay + snapshot", async () => {
      expect(targetLen > preGap.text.length, "engine advanced while offline").toBe(true);
      expect(caughtUpMs >= 0 && caughtUpMs < 300, `catch-up ${caughtUpMs}ms from ${preGap.text.length} to ${targetLen} chars`).toBe(true);
      const live = await readLive(sid);
      expect(text.startsWith(live.text), "live text after gap is an exact prefix").toBe(true);
    });
  }

  // ---- fresh second device mid-stream (truncated recorder ring) ----------
  {
    // Wait until the recorder ring is truncated (>400 events) while the long
    // text is still streaming.
    await waitFor(
      async () => {
        const replay = await h!.client.json<{ data: unknown[] }>(`/api/webui/replay?sessionID=${sid}`);
        const msgs = await h!.client.messages(sid, { limit: 5 });
        const asst = msgs.find((m: any) => m.type === "assistant") as any;
        const done = asst?.time?.completed !== undefined;
        return replay.data.length >= 400 && !done;
      },
      { timeoutMs: 60_000, intervalMs: 200, label: "recorder ring truncated mid-stream" },
    );
    const replayNow = await h!.client.json<{ data: unknown[] }>(`/api/webui/replay?sessionID=${sid}`);
    const launcher = h.browser.chromium as unknown as {
      launch(opts: Record<string, unknown>): Promise<any>;
    };
    const b2 = await launcher.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
    });
    browser2 = b2;
    const ctx2 = await b2.newContext({ viewport: { width: 1440, height: 900 } });
    page2 = await ctx2.newPage();
    const appUrl = h!.ui.appUrl;
    if (!appUrl) throw new Error("no app URL");
    await page2.goto(`${appUrl}/session/${sid}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page2.waitForSelector("[data-oc-composer-input]", { timeout: 20_000 });
    await waitFor(
      async () =>
        await page2.evaluate(
          `(async () => (await import("/src/prefs.ts")).getPrefs().autoAcceptPermissions === true)()`,
        ),
      { timeoutMs: 10_000, intervalMs: 50, label: "fresh device shared auto-accept pref loaded" },
    );
    await page2.evaluate(monitorExpr(sid));
    await waitFor(
      async () => {
        const live = await readLive(sid, page2);
        return live.text.length > 0;
      },
      { timeoutMs: 20_000, intervalMs: 50, label: "fresh device live prefix" },
    );
    const firstB = await readLive(sid, page2);
    expect(text.startsWith(firstB.text), "fresh device initial live text is an exact prefix").toBe(true);
    await rep.check("fresh second device opens mid-stream on a truncated 400-event ring with exact live prefix", async () => {
      expect(replayNow.data.length >= 400, "replay ring was at cap (truncated)").toBe(true);
      expect(firstB.text.length > 100, `fresh device recovered a substantial prefix (${firstB.text.length} chars)`).toBe(true);
      const mon = await readMonitor(page2);
      expect(mon.bad, "fresh device prefix monitor clean").toBe(null);
    });
    // Keep monitoring page 2 through the rest of the text, tool and final turn.
    await waitFor(
      async () => {
        const mon = await readMonitor(page2);
        return mon.done === true;
      },
      { timeoutMs: 60_000, intervalMs: 150, label: "fresh device live text completes" },
    );
    const mon2 = await readMonitor(page2);
    await rep.check("fresh second device longest streaming freeze stays under 300 ms", async () => {
      expect(mon2.bad, "fresh device no non-prefix state").toBe(null);
      expect(mon2.done, "fresh device observed full live text").toBe(true);
      expect(mon2.maxFreeze < 300, `fresh device max freeze ${mon2.maxFreeze.toFixed(1)}ms < 300ms`).toBe(true);
    });
  }

  // ---- wait for the whole turn to finish; compare final texts -------------
  await waitFor(
    async () => {
      const msgs = await h!.client.messages(sid, { limit: 10 });
      const assistants = msgs.filter((m: any) => m.type === "assistant") as any[];
      return (
        assistants.length >= 2 &&
        assistants.every((a) => a.time?.completed !== undefined) &&
        assistants.some((a) => (a.content ?? []).some((p: any) => p.type === "text" && p.text === finalTurn))
      );
    },
    { timeoutMs: 60_000, intervalMs: 200, label: "full turn completed" },
  );
  const msgs = await h!.client.messages(sid, { limit: 10 });
  const assistants = msgs.filter((m: any) => m.type === "assistant") as any[];
  const longAssistant =
    assistants.find((a) =>
      (a.content ?? []).some((p: any) => p.type === "text" && p.text === text),
    ) ?? assistants[0]!;
  const firstText = (longAssistant.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text ?? "").join("");
  const firstReasoning = (longAssistant.content ?? []).filter((p: any) => p.type === "reasoning").map((p: any) => p.text ?? "").join("");
  const toolPart = (longAssistant.content ?? []).find((p: any) => p.type === "tool");
  const finalAssistant = assistants.find((a) => (a.content ?? []).some((p: any) => p.type === "text" && p.text === finalTurn));
  await rep.check("final persisted transcript carries the full reasoning, long text, tool input and final turn", async () => {
    expect(firstReasoning, "persisted reasoning").toBe(reasoning);
    expect(firstText, "persisted long text").toBe(text);
    expect(toolPart?.state?.input?.command, "persisted tool input command").toBe(toolArgs.command);
    expect(!!finalAssistant, "final text turn persisted").toBe(true);
  });
  // Both monitors also saw the full live text and no prefix errors.
  await h!.ui.evaluate(`(() => { window.__monSetGap(false); return true; })()`);
  const monBeforeGap = await readMonitor();
  const monB = page2 ? await readMonitor(page2) : { maxFreeze: 0, changes: 0, bad: "no page 2", done: false, maxTextLen: 0 };

  await rep.check("both browser pages end with exact live text and sub-300 ms freezes", async () => {
    expect(monBeforeGap.bad, "page A prefix monitor clean at end").toBe(null);
    expect(monBeforeGap.maxFreeze < 300, `page A max freeze ${monBeforeGap.maxFreeze.toFixed(1)}ms < 300ms`).toBe(true);
    expect(monBeforeGap.done, "page A observed completion of the long text").toBe(true);
    expect(monB.bad, "page B prefix monitor clean at end").toBe(null);
    expect(monB.maxFreeze < 300, `page B max freeze ${monB.maxFreeze.toFixed(1)}ms < 300ms`).toBe(true);
  });
  await h!.ui.screenshot(`${EVIDENCE}/page-a-final.png`);
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("stream-truncation-browser-check");
  if (browser2) await browser2.close().catch(() => {});
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
