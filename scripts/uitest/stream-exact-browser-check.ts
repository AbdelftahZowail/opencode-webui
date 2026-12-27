#!/usr/bin/env bun
/**
 * Browser-level exact streaming regression (review point 11):
 * real engine + proxy + mock model + real Chromium. Exercises the live path
 * across the actions the unit reducer check cannot: reload mid-stream,
 * session switch and back mid-stream, and SSE reconnect mid-stream. Each turn
 * streams repeated characters, fences and tables in small deltas; sampled live
 * text must stay an exact prefix of the expected answer and the settled final
 * text must equal it exactly.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";
import type { MockModelScript } from "../testkit/mockModel";

const EVIDENCE = "/tmp/opencode/evidence/transcript/stream-exact-browser";
mkdirSync(EVIDENCE, { recursive: true });

function makeText(tag: string): string {
  return [
    `EXACT_${tag}_START`,
    "hel lo hello 1111 aaaa abab ".repeat(14),
    "",
    "```ts",
    "const exact = 111111; // hello hello aaaa",
    "```",
    "",
    "| Check | Value |",
    "| --- | ---: |",
    "| Repeat | 111111 |",
    "| Text | aaaa bbbb |",
    `EXACT_${tag}_END`,
  ].join("\n");
}
const TEXTS = [makeText("RELOAD"), makeText("SWITCH"), makeText("RECONNECT")];
const script: MockModelScript = {
  turns: TEXTS.map((text) => [{ text, chunkSize: 4, chunkDelayMs: 30 }]),
};

function sessionEvents(h: TestkitHandle, sid: string, type: string) {
  return h.client.events
    .ofType(type)
    .filter((e) => (e.data as { sessionID?: string } | undefined)?.sessionID === sid).length;
}

async function waitTurnEnd(h: TestkitHandle, sid: string, previousSucceeded: number): Promise<void> {
  await waitFor(() => sessionEvents(h, sid, "session.execution.succeeded") > previousSucceeded, {
    timeoutMs: 30_000,
    intervalMs: 40,
    label: `turn succeeded for ${sid}`,
  });
}

async function waitSettled(h: TestkitHandle, sid: string, minDone: number): Promise<void> {
  await waitFor(
    async () => {
      const st = await h.ui.evaluate<{ done: number; pending: number; live: number; running: boolean }>(`(async () => {
        const m = await import("/src/store.ts");
        const s = m.getState();
        const list = s.messages[${JSON.stringify(sid)}] ?? [];
        const as = list.filter((x) => x.type === "assistant");
        return {
          done: as.filter((x) => x.time.completed !== undefined).length,
          pending: as.filter((x) => x.time.completed === undefined).length,
          live: s.live.filter((a) => a.sessionID === ${JSON.stringify(sid)}).length,
          running: !!s.running[${JSON.stringify(sid)}],
        };
      })()`);
      return !st.running && st.live === 0 && st.pending === 0 && st.done >= minDone;
    },
    { timeoutMs: 20_000, intervalMs: 100, label: `settled (done>=${minDone})` },
  );
}

async function liveText(h: TestkitHandle, sid: string): Promise<string> {
  return await h.ui.evaluate<string>(`(async () => {
    const m = await import("/src/store.ts");
    const a = m.getState().live.find((x) => x.sessionID === ${JSON.stringify(sid)} && x.id !== "pending");
    return a ? a.text : "";
  })()`);
}

async function finalText(h: TestkitHandle, sid: string): Promise<string> {
  return await h.ui.evaluate<string>(`(async () => {
    const m = await import("/src/store.ts");
    const list = m.getState().messages[${JSON.stringify(sid)}] ?? [];
    const a = [...list].reverse().find((x) => x.type === "assistant" && x.time.completed !== undefined);
    if (!a) return "";
    return a.content.filter((p) => p.type === "text").map((p) => p.text).join("");
  })()`);
}

const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({ mockModel: script, artifactsDir: EVIDENCE });
  rep.onFailure(() => {
    void h?.dumpArtifacts();
  });
  if (!h.browser.available || !h.mockModel) {
    rep.skip("stream exact browser", `${h.browser.reason ?? "no mock model"}`);
  } else {
    await h.ui.goto("/");
    const session = await h.client.createSession({});
    const sid = String((session as { id?: string }).id ?? "");
    if (!sid) throw new Error("created session has no id");
    const other = await h.client.createSession({ title: "other" });
    const otherSid = String((other as { id?: string }).id ?? "");
    if (!otherSid) throw new Error("created other session has no id");
    await h.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h.ui.waitForSelector("[data-oc-composer-input]");
    await waitFor(
      async () =>
        await h!.ui.evaluate<boolean>(
          `(async () => { const m = await import("/src/store.ts"); const s = m.getState(); return s.connected === true && s.currentSessionID === ${JSON.stringify(sid)}; })()`,
        ),
      { timeoutMs: 20_000, intervalMs: 100, label: "page connected on session" },
    );

    // ---- turn 1: reload in the middle of a live stream ------------------
    {
      const before = sessionEvents(h, sid, "session.execution.succeeded");
      await h.ui.fill("[data-oc-composer-input]", "EXACT_RELOAD_PROMPT");
      await h.ui.press("[data-oc-composer-input]", "Enter");
      await waitFor(
        async () => {
          const t = await liveText(h!, sid);
          const snap = await h!.ui.evaluate<string>(`localStorage.getItem(${JSON.stringify(`webui.live.${sid}`)}) || ""`);
          return t.length >= 70 && snap.includes('"streams"') && snap.length > 200;
        },
        { timeoutMs: 20_000, intervalMs: 80, label: "reload: live prefix + persisted snapshot" },
      );
      const mid = await liveText(h, sid);
      expect(TEXTS[0]!.startsWith(mid), "pre-reload live text is an exact prefix").toBe(true);
      await h.ui.evaluate(`(() => { setTimeout(() => location.reload(), 0); return true; })()`);
      await sleep(150);
      await h.ui.waitForSelector("[data-oc-composer-input]");
      await waitFor(
        async () =>
          await h!.ui.evaluate<boolean>(
            `(async () => { const m = await import("/src/store.ts"); const s = m.getState(); return s.currentSessionID === ${JSON.stringify(sid)} && s.connected === true; })()`,
          ),
        { timeoutMs: 20_000, intervalMs: 100, label: "reload: page reconnect" },
      );
      // The restored live projection must still be an exact prefix (possibly
      // the whole text if the run finished during reload).
      await waitFor(
        async () => {
          const t = await liveText(h!, sid);
          const done = await h!.ui.evaluate<number>(`(async () => { const m = await import("/src/store.ts"); return (m.getState().messages[${JSON.stringify(sid)}] ?? []).filter((x) => x.type === "assistant" && x.time.completed !== undefined).length; })()`);
          return (t.length > 0 && TEXTS[0]!.startsWith(t)) || done >= 1;
        },
        { timeoutMs: 10_000, intervalMs: 80, label: "reload: restored live prefix" },
      );
      const afterReload = await liveText(h, sid);
      if (afterReload) expect(TEXTS[0]!.startsWith(afterReload), "restored live text is an exact prefix").toBe(true);
      await waitTurnEnd(h, sid, before);
      await waitSettled(h, sid, 1);
      await rep.check("reload mid-stream: live text stays exact prefix and final text equals source", async () => {
        expect(await finalText(h!, sid), "final text after reload").toBe(TEXTS[0]!);
      });
      await h.ui.screenshot(join(EVIDENCE, "1-reload-final.png"));
    }

    // ---- turn 2: session switch away and back in the middle of a stream --
    {
      const before = sessionEvents(h, sid, "session.execution.succeeded");
      await h.ui.fill("[data-oc-composer-input]", "EXACT_SWITCH_PROMPT");
      await h.ui.press("[data-oc-composer-input]", "Enter");
      await waitFor(async () => (await liveText(h!, sid)).length >= 70, {
        timeoutMs: 20_000,
        intervalMs: 60,
        label: "switch: live prefix started",
      });
      const beforeSwitch = await liveText(h, sid);
      expect(TEXTS[1]!.startsWith(beforeSwitch), "pre-switch live text is an exact prefix").toBe(true);
      await h.ui.evaluate(
        `(async () => { const m = await import("/src/store.ts"); await m.selectSession(${JSON.stringify(otherSid)}); return true; })()`,
      );
      await sleep(700);
      await h.ui.evaluate(
        `(async () => { const m = await import("/src/store.ts"); await m.selectSession(${JSON.stringify(sid)}); return true; })()`,
      );
      await waitFor(
        async () => {
          const t = await liveText(h!, sid);
          return t.length >= beforeSwitch.length && TEXTS[1]!.startsWith(t);
        },
        { timeoutMs: 10_000, intervalMs: 80, label: "switch back: live text prefix continues" },
      );
      const afterBack = await liveText(h, sid);
      expect(TEXTS[1]!.startsWith(afterBack), "live text after switching back is an exact prefix").toBe(true);
      await waitTurnEnd(h, sid, before);
      await waitSettled(h, sid, 2);
      await rep.check("session switch mid-stream: live text stays exact prefix and final text equals source", async () => {
        expect(await finalText(h!, sid), "final text after session switch").toBe(TEXTS[1]!);
      });
      await h.ui.screenshot(join(EVIDENCE, "2-switch-final.png"));
    }

    // ---- turn 3: SSE reconnect in the middle of a stream ----------------
    {
      const before = sessionEvents(h, sid, "session.execution.succeeded");
      await h.ui.fill("[data-oc-composer-input]", "EXACT_RECONNECT_PROMPT");
      await h.ui.press("[data-oc-composer-input]", "Enter");
      await waitFor(async () => (await liveText(h!, sid)).length >= 70, {
        timeoutMs: 20_000,
        intervalMs: 60,
        label: "reconnect: live prefix started",
      });
      const beforeDrop = await liveText(h, sid);
      expect(TEXTS[2]!.startsWith(beforeDrop), "pre-reconnect live text is an exact prefix").toBe(true);
      await h.ui.evaluate(
        `(async () => { const e = await import("/src/api/events.ts"); e.reconnectEventsNow({ force: true }); return true; })()`,
      );
      await sleep(1_200);
      const afterReconnect = await liveText(h, sid);
      if (afterReconnect) expect(TEXTS[2]!.startsWith(afterReconnect), "live text after reconnect is an exact prefix").toBe(true);
      await waitTurnEnd(h, sid, before);
      await waitSettled(h, sid, 3);
      await rep.check("SSE reconnect mid-stream: live text stays exact prefix and final text equals source", async () => {
        expect(await finalText(h!, sid), "final text after reconnect").toBe(TEXTS[2]!);
      });
      await h.ui.screenshot(join(EVIDENCE, "3-reconnect-final.png"));
    }

    await rep.check("no uncaught page errors", async () => {
      const lines = h!.ui.consoleTail(40);
      expect(lines.includes("Uncaught"), "uncaught error in page console").toBe(false);
    });
  }
} catch (err) {
  rep.rows.push({
    label: "SETUP/teardown (fatal)",
    status: "FAIL",
    detail: (err instanceof Error ? (err.stack ?? err.message) : String(err)).slice(0, 2_000),
  });
  if (h) await h.dumpArtifacts().catch(() => {});
} finally {
  await h?.stop();
}

process.exit(rep.print("stream exact browser"));
