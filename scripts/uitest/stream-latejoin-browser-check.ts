#!/usr/bin/env bun
/**
 * Late-join / proxy-restart stream check (review finding 1), real engine +
 * mock model + real proxy recorder + Chromium:
 *  - answer made of repeated identical lines in text/reasoning/tool input
 *  - proxy killed and restarted mid-answer with the page open (twice:
 *    during reasoning/tool and during text)
 *  - fresh pages opened after the mid-answer restart with replay delayed
 *    0 ms and 700 ms
 *  - a fresh page against a proxy that never sends streamOffset (simulated
 *    old proxy stripping offsets from SSE and replay)
 *  - every sampled live text/reasoning/tool-input is an exact prefix of the
 *    final value, never shrinks, and grows to the complete answer
 */
import { mkdirSync } from "node:fs";
import { Reporter, ROOT, expect, putSharedSetting, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/stream-latejoin-browser";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;
let extraBrowser: any = null;
const replacements: any[] = [];

// Repeated identical lines deliberately defeat any content-matching guess.
const reasoning = Array.from({ length: 90 }, (_, i) => `R${i % 5} SAME_REASONING_LINE\n`).join("");
const toolArgs = { command: "true", description: Array.from({ length: 28 }, () => "SAME_TOOL_DESCRIPTION").join(" ") };
const toolArgsText = JSON.stringify(toolArgs);
const text = Array.from({ length: 90 }, (_, i) => `L${i % 4} SAME_TEXT_LINE 0123456789\n`).join("");

const script = {
  title: "Late join safe mode",
  turns: [
    [
      { reasoning, chunkSize: 18, chunkDelayMs: 55 },
      { tool: { name: "shell", args: toolArgs, chunkSize: 18, chunkDelayMs: 45 } },
    ],
    [{ text, chunkSize: 14, chunkDelayMs: 55 }],
  ],
};

function envForProxy(h: TestkitHandle): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...h.env,
    WEBUI_PROXY_PORT: String(h.proxy.port),
    WEBUI_HOST: "127.0.0.1",
    WEBUI_SANDBOX: "1",
    WEBUI_NO_SETUP: "1",
    WEBUI_ENGINE_URL: h.engine.url,
    WEBUI_ENGINE_PASSWORD: h.engine.password,
  };
  delete env.NODE_ENV;
  delete env.WEBUI_PASSWORD;
  return env;
}

async function killProxy(h: TestkitHandle): Promise<void> {
  const pid = h.proxy.pid;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await sleep(50);
  }
}

async function waitPortUsable(url: string, timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/api/webui/status`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch {
      /* booting */
    }
    await sleep(120);
  }
  throw new Error(`replacement proxy at ${url} did not boot`);
}

async function startReplacement(h: TestkitHandle, label: string): Promise<void> {
  const port = h.proxy.port;
  const url = `http://127.0.0.1:${port}`;
  // Wait until the old listener released the port.
  const freeDeadline = Date.now() + 8000;
  while (Date.now() < freeDeadline) {
    try {
      const s = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("ok") });
      s.stop(true);
      break;
    } catch {
      await sleep(100);
    }
  }
  let lastErr = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    const proc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: envForProxy(h),
    });
    let log = "";
    const pump = async (stream: any) => {
      try {
        for await (const chunk of stream) log += new TextDecoder().decode(chunk);
      } catch {
        /* child gone */
      }
    };
    void pump(proc.stdout);
    void pump(proc.stderr);
    const rec = { proc, log: () => log, label };
    replacements.push(rec);
    try {
      await waitPortUsable(url, 8000);
      h.proxy.pid = proc.pid;
      return;
    } catch (err) {
      lastErr = String(err) + " log=" + log.slice(-300);
      try {
        process.kill(proc.pid, "SIGKILL");
      } catch {
        /* ignore */
      }
      await sleep(200);
    }
  }
  throw new Error(`replacement proxy (${label}) failed: ${lastErr}`);
}

function monitorSource(expected: { text: string; reasoning: string; tool: string }): string {
  return `(() => {
    const expected = ${JSON.stringify(expected)};
    const mon = window.__lateMon = window.__lateMon || {
      active: true,
      bad: null,
      samples: 0,
      prev: { t: 0, r: 0, u: 0 },
      growth: { t: [], r: [], u: [] },
      seen: false,
      final: { t: "", r: "", u: "" },
    };
    mon.active = true;
    const loop = async () => {
      if (!mon.active) return;
      try {
        const m = await import("/src/store.ts");
        const s = m.getState();
        // Effective user-visible transcript state: completed persisted
        // assistants plus the live overlay (a step settles from live into
        // messages[tool-calls] while the next step streams).
        const liveEntries = s.live.filter((a) => a.sessionID === SID && a.id !== "pending");
        const liveIDs = new Set(liveEntries.map((a) => a.id));
        const persisted = (s.messages[SID] || []).filter((msg) => msg.type === "assistant" && !liveIDs.has(msg.id));
        const textParts = [
          ...persisted.flatMap((msg) => msg.content.filter((p) => p.type === "text").map((p) => p.text || "")),
          ...liveEntries.flatMap((a) => a.content.filter((p) => p.type === "text").map((p) => p.text)),
        ];
        const reasoningParts = [
          ...persisted.flatMap((msg) => msg.content.filter((p) => p.type === "reasoning").map((p) => p.text || "")),
          ...liveEntries.flatMap((a) => a.content.filter((p) => p.type === "reasoning").map((p) => p.text)),
        ];
        const toolInputs = [
          ...persisted.flatMap((msg) =>
            msg.content
              .filter((p) => p.type === "tool")
              .map((p) => (p.state && p.state.status === "streaming" ? p.state.input || "" : JSON.stringify((p.state && p.state.input) || {}))),
          ),
          ...liveEntries.flatMap((a) => [...a.tools.values()].map((tool) => tool.inputText)),
        ];
        const entries = liveEntries;
        const t = textParts.join("");
        const r = reasoningParts.join("");
        const u = toolInputs.length ? toolInputs[0] : "";
        mon.samples++;
        mon.seen ||= t.length > 0 || r.length > 0 || u.length > 0;
        if (!expected.text.startsWith(t)) {
          mon.bad = mon.bad || ("text not prefix len=" + t.length + "/" + expected.text.length + " tail=" + JSON.stringify(t.slice(-30)));
        }
        if (!expected.reasoning.startsWith(r)) {
          mon.bad = mon.bad || ("reasoning not prefix len=" + r.length + "/" + expected.reasoning.length + " tail=" + JSON.stringify(r.slice(-30)));
        }
        if (!expected.tool.startsWith(u)) {
          mon.bad = mon.bad || ("tool not prefix len=" + u.length + "/" + expected.tool.length + " tail=" + JSON.stringify(u.slice(-30)));
        }
        if (t.length < mon.prev.t) mon.bad = mon.bad || ("text shrank " + mon.prev.t + "->" + t.length);
        if (r.length < mon.prev.r) mon.bad = mon.bad || ("reasoning shrank " + mon.prev.r + "->" + r.length);
        if (u.length < mon.prev.u) mon.bad = mon.bad || ("tool shrank " + mon.prev.u + "->" + u.length);
        for (const [k, v] of [["t", t], ["r", r], ["u", u]]) {
          const prev = mon.prev[k];
          if (v.length !== prev) {
            mon.growth[k].push(v.length);
            mon.prev[k] = v.length;
          }
        }
        mon.final = { t, r, u };
        if (t === expected.text && r === expected.reasoning && u === expected.tool) mon.finished = true;
      } catch (err) {
        /* page booting */
      }
      if (mon.active && !mon.finished) setTimeout(loop, 35);
    };
    loop();
    return true;
  })()`.replaceAll("SID", JSON.stringify(sidForMonitor));
}

let sidForMonitor = "";

async function installMonitor(page: any, sid: string) {
  sidForMonitor = sid;
  await page.evaluate(monitorSource({ text, reasoning, tool: toolArgsText }));
  const ok = await page.evaluate(`Boolean(window.__lateMon)`);
  if (!ok) throw new Error("late-join monitor failed to install");
}

async function readMonitor(page: any): Promise<{
  bad: string | null;
  samples: number;
  growth: { t: number[]; r: number[]; u: number[] };
  final: { t: string; r: string; u: string };
}> {
  const raw = await page.evaluate(`JSON.stringify({
    bad: window.__lateMon ? window.__lateMon.bad : "monitor missing",
    samples: window.__lateMon?.samples ?? 0,
    growth: window.__lateMon?.growth ?? { t: [], r: [], u: [] },
    final: window.__lateMon?.final ?? { t: "", r: "", u: "" },
  })`);
  return JSON.parse(String(raw));
}

const NO_OFFSET_INIT = `(() => {
  const stripObj = (v) => {
    if (Array.isArray(v)) return v.map(stripObj);
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === "streamOffset") continue;
      out[k] = stripObj(val);
    }
    return out;
  };
  const stripLine = (line) => {
    if (!line.startsWith("data:")) return line;
    const raw = line.slice(5).trim();
    try {
      const j = JSON.parse(raw);
      return "data: " + JSON.stringify(stripObj(j));
    } catch {
      return line;
    }
  };
  const transformSSE = (body) => {
    const reader = body.getReader();
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    let buf = "";
    return new ReadableStream({
      async start(ctrl) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              if (buf) ctrl.enqueue(enc.encode(stripLine(buf)));
              ctrl.close();
              break;
            }
            buf += dec.decode(value, { stream: true });
            const lines = buf.split("\\n");
            buf = lines.pop() || "";
            let out = "";
            for (const line of lines) out += stripLine(line) + "\\n";
            if (out) ctrl.enqueue(enc.encode(out));
          }
        } catch (err) {
          ctrl.error(err);
        }
      },
      cancel(reason) { return reader.cancel(reason); },
    });
  };
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const res = await orig.call(this, input, init);
    if (url.includes("/api/webui/replay")) {
      try {
        const text = await res.text();
        let body = text;
        try { body = JSON.stringify(stripObj(JSON.parse(text))); } catch {}
        const headers = new Headers(res.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        return new Response(body, { status: res.status, statusText: res.statusText, headers });
      } catch {
        return res;
      }
    }
    if (url.includes("/api/event") && res.body) {
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(transformSSE(res.body), { status: res.status, statusText: res.statusText, headers });
    }
    return res;
  };
})();`;

// A delayed replay wrapper keeps the history snapshot arriving before replay
// (the realistic slow-network ordering that exposed the duplicate suffix).
const DELAY_REPLAY_INIT = `(() => {
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    if (url.includes("/api/webui/replay")) await new Promise((r) => setTimeout(r, 700));
    return orig.call(this, input, init);
  };
})();`;

try {
  h = await start({ mockModel: script, artifactsDir: EVIDENCE });
  if (!h.browser.available || !h.mockModel || !h.browser.chromium) throw new Error(h.browser.reason ?? "no browser/mock");
  await h.ui.start();
  await h.ui.goto("/");
  await putSharedSetting(h!.proxy.url, "pref.autoAcceptPermissions", true);
  const sid = String((await h.client.createSession({ title: "late join" }) as { id: string }).id);
  await h.ui.goto(`/session/${sid}`);
  await h.ui.waitForSelector("[data-oc-composer-input]");
  await waitFor(
    async () =>
      await h!.ui.evaluate<boolean>(
        `(async () => (await import("/src/prefs.ts")).getPrefs().autoAcceptPermissions === true)()`,
      ),
    { timeoutMs: 10_000, intervalMs: 50, label: "shared auto-accept pref loaded" },
  );
  await waitFor(async () => await h!.ui.evaluate<boolean>(`(async () => (await import("/src/store.ts")).getState().connected === true)()`), {
    timeoutMs: 15000,
    intervalMs: 100,
    label: "page connected to recorder",
  });
  await installMonitor(h.ui, sid);

  await h.ui.fill("[data-oc-composer-input]", "LATE_JOIN_PROMPT");
  await h.ui.press("[data-oc-composer-input]", "Enter");
  // Start the second browser launch concurrently while the answer streams:
  // Chromium startup + app boot take seconds, and the fresh pages must still
  // join mid-text after the second proxy restart.
  const launcher = h.browser.chromium as unknown as { launch(opts: Record<string, unknown>): Promise<any> };
  const extraBrowserPromise = launcher
    .launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
    })
    .then((b) => {
      extraBrowser = b;
      return b;
    });

  const liveState = async (sidVal: string) =>
    JSON.parse(
      await h!.ui.evaluate<string>(`(async () => {
        const m = await import("/src/store.ts");
        const s = m.getState();
        const entries = s.live.filter((a) => a.sessionID === ${JSON.stringify(sidVal)} && a.id !== "pending");
        const a = entries[entries.length - 1];
        const tools = a ? [...a.tools.values()] : [];
        return JSON.stringify({
          text: a ? a.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "",
          reasoning: a ? a.content.filter((p) => p.type === "reasoning").map((p) => p.text).join("") : "",
          tool: tools.length ? tools[0].inputText : "",
          connected: s.connected,
        });
      })()`),
    ) as { text: string; reasoning: string; tool: string; connected: boolean };

  // Wait until the first proxy has streamed part of the reasoning.
  await waitFor(async () => (await liveState(sid)).reasoning.length > 220, {
    timeoutMs: 20000,
    intervalMs: 80,
    label: "reasoning streaming before restart #1",
  });

  // ---- Restart #1: kill the proxy mid-reasoning with the page open -------
  await killProxy(h);
  await startReplacement(h, "after-reasoning-start");
  await waitFor(async () => (await liveState(sid)).connected === true, {
    timeoutMs: 15000,
    intervalMs: 100,
    label: "existing page reconnected after restart #1",
  });

  // Wait until the replacement streams part of the text (it saw text.started),
  // then restart again mid-text so the next replacement joins the text part late.
  await waitFor(async () => (await liveState(sid)).text.length > 220, {
    timeoutMs: 30000,
    intervalMs: 80,
    label: "text streaming before restart #2",
  });
  await killProxy(h);
  await startReplacement(h, "after-text-start");
  await waitFor(async () => (await liveState(sid)).connected === true, {
    timeoutMs: 15000,
    intervalMs: 100,
    label: "existing page reconnected after restart #2",
  });

  // Fresh pages: one normal replay, one with a 700 ms replay delay, one
  // against a simulated old proxy that strips every streamOffset.
  const origin = h.ui.appUrl!;
  extraBrowser = await extraBrowserPromise;
  const openFresh = async (name: string, init?: string) => {
    const ctx = await extraBrowser.newContext({ viewport: { width: 1200, height: 900 } });
    if (init) await ctx.addInitScript(init);
    const page = await ctx.newPage();
    await page.goto(`${origin}/session/${sid}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
    await installMonitor(page, sid);
    await waitFor(
      async () =>
        await page.evaluate(
          `(async () => (await import("/src/prefs.ts")).getPrefs().autoAcceptPermissions === true)()`,
        ),
      { timeoutMs: 10_000, intervalMs: 50, label: `${name}: shared auto-accept pref loaded` },
    );
    return { name, page };
  };
  const fresh = await Promise.all([
    openFresh("fresh-0ms"),
    openFresh("fresh-700ms", DELAY_REPLAY_INIT),
    openFresh("old-proxy-no-offsets", NO_OFFSET_INIT),
  ]);

  // Wait for the whole answer to finish and settle on every page.
  await waitFor(
    async () => {
      const msgs = await h!.client.messages(sid, { limit: 10 });
      const assistants = msgs.filter((m: any) => m.type === "assistant") as any[];
      return assistants.length >= 2 && assistants.every((a) => a.time?.completed !== undefined);
    },
    { timeoutMs: 60000, intervalMs: 250, label: "full answer completed" },
  );
  const settleDeadline = Date.now() + 12000;
  while (Date.now() < settleDeadline) {
    const states = await Promise.all([
      h.ui.evaluate<string>(`(async () => {
        const m = await import("/src/store.ts");
        const s = m.getState();
        const a = s.live.filter((x) => x.sessionID === ${JSON.stringify(sid)} && x.id !== "pending").pop();
        return JSON.stringify({
          t: a ? a.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "",
          r: a ? a.content.filter((p) => p.type === "reasoning").map((p) => p.text).join("") : "",
          u: a && [...a.tools.values()][0] ? [...a.tools.values()][0].inputText : "",
        });
      })()`),
      ...fresh.map(({ page }) =>
        page.evaluate(`(async () => {
          const m = await import("/src/store.ts");
          const s = m.getState();
          const a = s.live.filter((x) => x.sessionID === ${JSON.stringify(sid)} && x.id !== "pending").pop();
          return JSON.stringify({
            t: a ? a.content.filter((p) => p.type === "text").map((p) => p.text).join("") : "",
            r: a ? a.content.filter((p) => p.type === "reasoning").map((p) => p.text).join("") : "",
            u: a && [...a.tools.values()][0] ? [...a.tools.values()][0].inputText : "",
          });
        })()`),
      ),
    ]);
    const allFinal = states.every((raw) => {
      const st = JSON.parse(String(raw));
      return st.t === text && st.r === reasoning && st.u === toolArgsText;
    });
    if (allFinal) break;
    await sleep(200);
  }
  await sleep(300);
  for (const page of [h.ui, ...fresh.map((f) => f.page)]) {
    await page.evaluate(`(() => { if (window.__lateMon) window.__lateMon.active = false; return true; })()`).catch(() => {});
  }

  const existingMon = await readMonitor(h.ui);
  const freshMons = [];
  for (const { name, page } of fresh) freshMons.push({ name, mon: await readMonitor(page) });

  await rep.check("existing page open across proxy restarts mid-reasoning and mid-text: every sample exact prefix, never shrinks, grows", async () => {
    expect(existingMon.bad, `prefix/shrink error: ${existingMon.bad}`).toBe(null);
    expect(existingMon.samples > 20, `samples=${existingMon.samples}`).toBe(true);
    expect(existingMon.final.t === text && existingMon.final.r === reasoning && existingMon.final.u === toolArgsText, "final live lanes complete").toBe(true);
    expect(existingMon.growth.t.length >= 2, `text growth points=${existingMon.growth.t.length}`).toBe(true);
    expect(existingMon.growth.r.length >= 1 && existingMon.growth.u.length >= 1, `reasoning/tool growth=${existingMon.growth.r.length}/${existingMon.growth.u.length}`).toBe(true);
  });

  for (const { name, mon } of freshMons) {
    await rep.check(`${name}: fresh page opened mid-answer: every sample exact prefix, never shrinks, keeps growing`, async () => {
      expect(mon.bad, `prefix/shrink error: ${mon.bad}`).toBe(null);
      expect(mon.samples > 10, `samples=${mon.samples}`).toBe(true);
      expect(mon.final.t === text && mon.final.r === reasoning && mon.final.u === toolArgsText, "final live lanes complete").toBe(true);
      // Opened mid-text after a mid-part proxy start: snapshots + ended must
      // grow the text from its first observed prefix to the full answer.
      expect(mon.growth.t.length >= 2, `text growth points=${mon.growth.t.length} (${mon.growth.t.slice(0, 8).join(",")})`).toBe(true);
    });
  }

  // Final persisted transcript is complete.
  const msgs = await h.client.messages(sid, { limit: 10 });
  const assistants = msgs.filter((m: any) => m.type === "assistant") as any[];
  const first = assistants.find((a) => (a.content ?? []).some((p: any) => p.type === "reasoning")) ?? assistants[0];
  const persistedReasoning = (first?.content ?? []).filter((p: any) => p.type === "reasoning").map((p: any) => p.text).join("");
  const persistedText = (assistants.find((a) => (a.content ?? []).some((p: any) => p.type === "text" && p.text === text))?.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("");
  const persistedTool = (first?.content ?? []).find((p: any) => p.type === "tool")?.state?.input?.description;
  await rep.check("final persisted transcript complete (repeated reasoning, text, tool input)", async () => {
    expect(persistedReasoning).toBe(reasoning);
    expect(persistedText).toBe(text);
    expect(persistedTool, "tool description persisted").toBe(toolArgs.description);
  });

  await h.ui.screenshot(`${EVIDENCE}/page-existing-final.png`).catch(() => {});
  for (const { name, page } of fresh) await page.screenshot({ path: `${EVIDENCE}/${name}-final.png` }).catch(() => {});
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("stream-latejoin-browser-check");
  try {
    if (extraBrowser) await extraBrowser.close();
  } catch {
    /* ignore */
  }
  for (const rec of replacements) {
    if (rec.proc?.pid && rec.proc.pid !== h?.proxy.pid) {
      try {
        process.kill(rec.proc.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
