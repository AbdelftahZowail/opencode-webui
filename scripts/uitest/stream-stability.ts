#!/usr/bin/env bun
/**
 * Transcript stream-stability regression (real browser + scripted mock model).
 *
 *   bun run scripts/uitest/stream-stability.ts
 *
 * Seeds 40 persisted history messages, then streams a turn with reasoning, a
 * table, a ts fence, a mermaid fence, a ~~~svg live preview and trailing text.
 * Tags the live DOM nodes as they appear mid-stream and asserts they survive
 * later deltas and the live->persisted settle; an opened reasoning block stays
 * open; a scrolled-up user keeps the exact scrollTop; a user at the bottom
 * stays at the bottom; finished rows see zero DOM node mutations.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, putSharedSetting, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";
import type { MockModelScript } from "../testkit/mockModel";

const EVIDENCE = "/tmp/opencode/evidence/transcript/stream-stability";
mkdirSync(EVIDENCE, { recursive: true });

const HISTORY_TURNS = 20; // 20 user + 20 assistant messages = 40 history rows
const REASONING_TEXT = "Inspecting the transcript stability while streaming.";

const PRE_TEXT = [
  "Intro paragraph before the blocks.",
  "",
  "| Check | Value |",
  "| --- | --- |",
  "| Stability | yes |",
  "",
  "```ts",
  "const stableTranscript = 42;",
  "```",
  "",
  "```mermaid",
  "graph TD",
  "  A[Start] --> B[Stable]",
  "```",
  "",
  "~~~svg",
  '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="64"><rect width="180" height="64" fill="#2a6"/><text x="10" y="36" fill="white">STABLE_SVG</text></svg>',
  "~~~",
  "",
].join("\n");
// Repeated characters and tandem repeats on purpose: the old suffix/prefix
// overlap guess corrupted these ("hel"+"lo" -> "helo", "1"+"1" -> "1").
const TRAILING_TEXT = `TRAILING_START ${"hel lo hello 1111 aaaa abab ".repeat(22)}TRAILING_END`;
const BOTTOM_TEXT = `BELOW_START ${"0000 1111 hello hello aaaa abab ".repeat(24)}BELOW_END`;

const script: MockModelScript = {
  turns: [
    ...Array.from({ length: HISTORY_TURNS }, (_, i) => [
      { text: `history answer ${i + 1}`, chunkSize: 256, chunkDelayMs: 0 },
    ]),
    [
      { reasoning: REASONING_TEXT, delay: 60, chunkSize: 3, chunkDelayMs: 18 },
      // Fences/tables/repeated chars stream in small arbitrary chunks (no
      // single-delta fence workaround).
      { text: PRE_TEXT, delay: 90, chunkSize: 5, chunkDelayMs: 8 },
      { text: TRAILING_TEXT, delay: 900, chunkSize: 4, chunkDelayMs: 35 },
    ],
    [{ text: BOTTOM_TEXT, delay: 80, chunkSize: 4, chunkDelayMs: 40 }],
  ],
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

async function waitTranscriptSettled(h: TestkitHandle, sid: string, label: string): Promise<void> {
  await waitFor(
    async () => {
      const st = await h.ui.evaluate<{
        len: number;
        done: number;
        pending: number;
        live: number;
        running: boolean;
        dom: number;
      }>(`(async () => {
        const m = await import("/src/store.ts");
        const s = m.getState();
        const list = s.messages[${JSON.stringify(sid)}] ?? [];
        const as = list.filter((x) => x.type === "assistant");
        return {
          len: list.length,
          done: as.filter((x) => x.time.completed !== undefined).length,
          pending: as.filter((x) => x.time.completed === undefined).length,
          live: s.live.filter((a) => a.sessionID === ${JSON.stringify(sid)}).length,
          running: !!s.running[${JSON.stringify(sid)}],
          dom: document.querySelectorAll("[data-oc-transcript] [data-oc-message]").length,
        };
      })()`);
      return !st.running && st.live === 0 && st.pending === 0 && st.dom === st.len && st.done > 0;
    },
    { timeoutMs: 15_000, intervalMs: 100, label },
  );
}

const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({ mockModel: script, artifactsDir: EVIDENCE });
  rep.onFailure(() => {
    void h?.dumpArtifacts();
  });

  if (!h.browser.available || !h.mockModel) {
    rep.skip("stream stability", `${h.browser.reason ?? "no mock model"}`);
  } else {
    // Reasoning starts collapsed so the user's open click is a real override.
    // Attach the real page BEFORE seeding history: opening a fresh page after
    // turns already completed makes the proxy replay those finished turns,
    // reviving transient live projections that are not persisted rows.
    await h.ui.goto("/");
    await putSharedSetting(h!.proxy.url, "pref.showReasoning", false);
    const session = await h.client.createSession({});
    const sid = String((session as { id?: string }).id ?? "");
    if (!sid) throw new Error("created session has no id");
    await h.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h.ui.waitFor(`!!document.querySelector('[data-oc-composer-input]')`, { timeoutMs: 30_000 });
    await h.ui.waitFor(
      `(async () => (await import("/src/prefs.ts")).getPrefs().showReasoning === false)()`,
      { timeoutMs: 10_000 },
    );
    await waitFor(
      async () =>
        await h!.ui.evaluate<boolean>(
          `(async () => { const m = await import("/src/store.ts"); return m.getState().connected === true; })()`,
        ),
      { timeoutMs: 20_000, intervalMs: 100, label: "browser SSE connected before seeding" },
    );

    // Seed 40+ persisted history rows through the engine while the real page
    // is attached (the same path a live user would produce).
    for (let i = 0; i < HISTORY_TURNS; i++) {
      const before = sessionEvents(h, sid, "session.execution.succeeded");
      await h.client.prompt(sid, `history prompt ${i + 1}`);
      await waitTurnEnd(h, sid, before);
    }
    await waitFor(
      async () => {
        const st = await h!.ui.evaluate<{
          len: number;
          done: number;
          pending: number;
          live: number;
          running: boolean;
          dom: number;
        }>(`(async () => {
          const m = await import("/src/store.ts");
          const s = m.getState();
          const list = s.messages[${JSON.stringify(sid)}] ?? [];
          const as = list.filter((x) => x.type === "assistant");
          return {
            len: list.length,
            done: as.filter((x) => x.time.completed !== undefined).length,
            pending: as.filter((x) => x.time.completed === undefined).length,
            live: s.live.filter((a) => a.sessionID === ${JSON.stringify(sid)}).length,
            running: !!s.running[${JSON.stringify(sid)}],
            dom: document.querySelectorAll('[data-oc-transcript] [data-oc-message]').length,
          };
        })()`);
        return (
          !st.running &&
          st.live === 0 &&
          st.pending === 0 &&
          st.done >= HISTORY_TURNS &&
          st.len >= HISTORY_TURNS * 3 &&
          st.dom === st.len
        );
      },
      { timeoutMs: 30_000, intervalMs: 150, label: "seeded history settled into persisted rows" },
    );
    await sleep(500);

    await rep.check("history loads at least 40 persisted messages before streaming", async () => {
      const count = await h!.ui.evaluate<number>(
        `document.querySelectorAll('[data-oc-transcript] [data-oc-message]').length`,
      );
      expect(count, "rendered history rows").toBeGreaterThan(39);
      console.log(`[stream-stability] history rows before send: ${count}`);
    });

    // Mark existing finished rows + observe childList mutations inside them;
    // auto-tag live nodes as they first appear.
    await h.ui.evaluate(`(() => {
      const root = document.querySelector('[data-oc-transcript]');
      if (!root) throw new Error('transcript root missing');
      const historyRows = [...root.querySelectorAll('[data-oc-message]')];
      const finishedRows = new WeakSet();
      for (const row of historyRows) finishedRows.add(row);
      const state = window.__stab = {
        startedAt: performance.now(),
        finishedRowCount: historyRows.length,
        finishedMutations: [],
        tags: {},
        tagOrder: [],
        tagMeta: {},
        previewSrcdoc: null,
        mermaidErrorSeen: false,
      };
      const isInFinished = (node) => {
        let el = node && node.nodeType === 1 ? node : node && node.parentElement;
        for (let cur = el; cur && cur !== root; cur = cur.parentElement) {
          if (finishedRows.has(cur)) return cur;
        }
        return null;
      };
      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const n of [...m.addedNodes, ...m.removedNodes]) {
            const row = isInFinished(n) || (finishedRows.has(n) ? n : isInFinished(m.target));
            if (row) {
              state.finishedMutations.push({
                at: Math.round(performance.now()),
                added: m.addedNodes.length,
                removed: m.removedNodes.length,
                tag: n && n.nodeType === 1 ? n.tagName : '#text',
                rowType: row.getAttribute('data-oc-message-type'),
                rowClass: (row.className || '').toString().slice(0, 160),
                targetTag: m.target && m.target.nodeType === 1 ? m.target.tagName : '#text',
                targetClass: m.target && m.target.nodeType === 1 ? (m.target.className || '').toString().slice(0, 160) : '',
              });
            }
          }
        }
      });
      observer.observe(root, { childList: true, subtree: true });
      state.observer = observer;
      const SELECTORS = {
        reasoning: '[data-oc-reasoning-group]',
        table: '[data-oc-table]',
        pre: '[data-oc-code-block] > div > pre',
        mermaid: '[data-oc-mermaid] svg',
        preview: '[data-oc-preview="svg"] iframe',
      };
      state.tagNodes = () => {
        if (document.body.innerText.includes('Diagram unavailable')) {
          state.mermaidErrorSeen = true;
          if (!state.mermaidErrorInfo) {
            const fb = [...document.querySelectorAll('[data-oc-block-fallback]')];
            state.mermaidErrorInfo = {
              at: Math.round(performance.now()),
              fallbacks: fb.map((n) => ({ text: n.innerText.slice(0, 160), html: n.innerHTML.slice(0, 120) })),
              mermaid: !!document.querySelector('[data-oc-mermaid]'),
            };
          }
        }
        for (const [key, sel] of Object.entries(SELECTORS)) {
          if (state.tags[key]) continue;
          if (key === 'preview' && !document.body.innerText.includes('TRAILING_START')) continue;
          const el = document.querySelector(sel);
          if (!el) continue;
          // Tag code/preview only once the streamed block content is settled:
          // a highlighted pre legitimately re-highlights while its own code is
          // still arriving, and a preview frame's debounced srcdoc must reflect
          // the closed fence before we assert it stops changing.
          if (key === 'pre') {
            // The plain first-paint pre is replaced once Shiki resolves, and
            // a stale highlight can still show a previous unclosed-fence draft.
            // Tag the highlighted pre only when it shows the exact final code
            // and the trailing text has started, so later deltas are tested.
            if ((el.textContent ?? '').trim() !== 'const stableTranscript = 42;') continue;
            if (!document.querySelector('[data-oc-preview="svg"]')) continue;
            if (!document.body.innerText.includes('TRAILING_START')) continue;
          }
          if (key === 'preview') {
            // Wait until the debounced srcdoc carries the closed SVG fence:
            // the final fixture document has no fence tildes at all, so a
            // partially streamed closing fence (or still-open fence source)
            // is not mistaken for the settled preview frame.
            const doc = el.getAttribute('srcdoc') ?? '';
            if (!doc.includes('</svg>') || doc.includes('~')) continue;
          }
          el.__uitestTag = key;
          state.tags[key] = el;
          state.tagOrder.push(key);
          if (key === 'preview') state.previewSrcdoc = el.getAttribute('srcdoc');
          state.tagMeta[key] = {
            at: performance.now(),
            trailingEndPresent: document.body.innerText.includes('TRAILING_END'),
            connected: el.isConnected,
          };
        }
      };
      state.timer = setInterval(state.tagNodes, 12);
      state.tagNodes();
      return { rows: historyRows.length };
    })()`);

    const beforeSucceeded = sessionEvents(h, sid, "session.execution.succeeded");
    const promptText = `STREAM_STABILITY_${Date.now().toString(36)}`;

    // Send from the real composer; keep the default (bottom) position first.
    await h.ui.fill("[data-oc-composer-input]", promptText);
    await h.ui.press("[data-oc-composer-input]", "Enter");

    await h.ui.waitFor(`window.__stab && window.__stab.tags.reasoning !== undefined`, {
      timeoutMs: 20_000,
      intervalMs: 25,
    });

    // A reader pinned to the bottom keeps following the growing live row. Wait
    // for the smooth send scroll to settle, then sample while deltas arrive.
    await h.ui.waitFor(
      `(() => { const vp = document.querySelector('[data-slot="message-scroller-viewport"]'); return vp.scrollHeight - (vp.scrollTop + vp.clientHeight) <= 2; })()`,
      { timeoutMs: 5_000, intervalMs: 20 },
    );
    const bottomEarly = await h.ui.evaluate<number[]>(`(async () => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
      const settled = async () => {
        let d = vp.scrollHeight - (vp.scrollTop + vp.clientHeight);
        for (let i = 0; i < 12 && d > 2; i++) {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await new Promise((r) => setTimeout(r, 16));
          d = vp.scrollHeight - (vp.scrollTop + vp.clientHeight);
        }
        return Math.round(d * 10) / 10;
      };
      const out = [];
      for (let i = 0; i < 6; i++) {
        out.push(await settled());
        await new Promise((r) => setTimeout(r, 80));
      }
      return out;
    })()`);

    // Open the reasoning block while it is still streaming.
    await h.ui.click("[data-oc-reasoning-group] button");
    await h.ui.waitFor(
      `(document.querySelector('[data-oc-reasoning-group]')?.innerText ?? '').includes(${JSON.stringify(REASONING_TEXT)})`,
      { timeoutMs: 10_000, intervalMs: 25 },
    );
    // Changing an unrelated preference must not reset the user's open pin.
    await h.ui.evaluate(
      `(async () => { const p = await import("/src/prefs.ts"); p.setPref("permissionFullscreen", !p.getPrefs().permissionFullscreen); return true; })()`,
    );
    await sleep(200);
    await h.ui.screenshot(join(EVIDENCE, "1-reasoning-open.png"));

    // Wait for the later blocks/tags to appear mid-stream, then scroll up like
    // a reader reviewing history (wheel intent + a real scroll position).
    await h.ui.waitFor(
      `window.__stab && ['reasoning','table','pre','mermaid','preview'].every((k) => window.__stab.tags[k])`,
      { timeoutMs: 20_000, intervalMs: 25 },
    );
    await h.ui.waitFor(`document.body.innerText.includes('TRAILING_END') === false`, {
      timeoutMs: 5_000,
      intervalMs: 50,
    });
    const scrollUpState = await h.ui.evaluate<{ before: number; setTo: number }>(`(() => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
      const before = vp.scrollTop;
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true, cancelable: true }));
      const setTo = Math.max(0, Math.round(before - 700));
      vp.scrollTop = setTo;
      vp.dispatchEvent(new Event('scroll', { bubbles: true }));
      return { before, setTo: vp.scrollTop };
    })()`);
    await h.ui.screenshot(join(EVIDENCE, "2-midstream.png"));

    // Sample scrollTop through the remaining trailing deltas.
    const scrollSamples = await h.ui.evaluate<number[]>(`(async () => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
      const out = [];
      for (let i = 0; i < 10; i++) {
        out.push(vp.scrollTop);
        await new Promise((r) => setTimeout(r, 120));
      }
      return out;
    })()`);
    const liveMidText = await h.ui.evaluate<string>(`(async () => {
      const m = await import("/src/store.ts");
      const a = m.getState().live.find((x) => x.sessionID === ${JSON.stringify(sid)} && x.id !== "pending");
      return a ? a.text : "";
    })()`);

    await waitTurnEnd(h, sid, beforeSucceeded);
    await waitFor(
      async () => {
        const rows = await h!.client.messages(sid, { limit: 5 });
        return rows.some(
          (m) =>
            m.type === "assistant" &&
            (m as { content?: { text?: string }[] }).content?.some((p) =>
              typeof p.text === "string" && p.text.includes("TRAILING_END"),
            ),
        );
      },
      { timeoutMs: 15_000, intervalMs: 100, label: "persisted final assistant text" },
    );
    await waitTranscriptSettled(h, sid, "first turn settled into persisted rows");
    await h.ui.screenshot(join(EVIDENCE, "3-finished.png"));

    const lastAssistantText = async (sessionID: string) =>
      await h!.ui.evaluate<string>(`(async () => {
        const m = await import("/src/store.ts");
        const list = m.getState().messages[${JSON.stringify(sessionID)}] ?? [];
        const a = [...list].reverse().find((x) => x.type === "assistant" && x.time.completed !== undefined);
        if (!a) return "";
        return a.content.filter((p) => p.type === "text").map((p) => p.text).join("");
      })()`);

    await rep.check("live text mid-stream is an exact prefix of the final text", async () => {
      const expectedFull = PRE_TEXT + TRAILING_TEXT;
      console.log(`[stream-stability] live mid text len=${liveMidText.length} expected=${expectedFull.length}`);
      expect(liveMidText.length, "mid-stream live text captured").toBeGreaterThan(PRE_TEXT.length - 8);
      expect(liveMidText.includes("TRAILING_START"), "mid-stream text is into trailing prose").toBe(true);
      expect(expectedFull.startsWith(liveMidText), "live text never corrupts/drops repeated chars or fences").toBe(true);
    });

    await rep.check("streamed live text equals the exact final text (repeated chars, fences, tables)", async () => {
      const expectedFull = PRE_TEXT + TRAILING_TEXT;
      const finalText = await lastAssistantText(sid);
      console.log(`[stream-stability] final text len=${finalText.length} expected=${expectedFull.length}`);
      expect(finalText, "persisted final assistant text equals streamed source exactly").toBe(expectedFull);
    });

    await rep.check("nodes tagged mid-stream stay the same and connected through later deltas and finish", async () => {
      const result = await h!.ui.evaluate<{
        tags: Record<string, { connected: boolean; marker: string; same: boolean }>;
        meta: Record<string, { trailingEndPresent: boolean }>;
        order: string[];
        mermaidErrorSeen: boolean;
        mermaidErrorInfo: unknown;
        previewSrcdocUnchanged: boolean;
        previewConnected: boolean;
      }>(`(() => {
        const s = window.__stab;
        const tags = {};
        for (const [k, el] of Object.entries(s.tags)) {
          tags[k] = { connected: el.isConnected, marker: el.__uitestTag, same: s.tags[k] === el };
        }
        const previewEl = s.tags.preview;
        return {
          tags,
          meta: s.tagMeta,
          order: s.tagOrder,
          mermaidErrorSeen: s.mermaidErrorSeen,
          mermaidErrorInfo: s.mermaidErrorInfo ?? null,
          previewSrcdocUnchanged: !!previewEl && previewEl.getAttribute('srcdoc') === s.previewSrcdoc,
          previewConnected: !!previewEl && previewEl.isConnected,
        };
      })()`);
      console.log(`[stream-stability] tags order: ${JSON.stringify(result.order)}`);
      console.log(`[stream-stability] tags after finish: ${JSON.stringify(result.tags)}`);
      if (result.mermaidErrorInfo) console.log(`[stream-stability] mermaid error info: ${JSON.stringify(result.mermaidErrorInfo)}`);
      expect(result.order.length, "all five tag kinds appeared").toBe(5);
      for (const key of ["reasoning", "table", "pre", "mermaid", "preview"]) {
        expect(result.tags[key]?.connected, `${key} still connected after finish`).toBe(true);
        expect(result.tags[key]?.marker, `${key} keeps its JS property`).toBe(key);
        expect(result.meta[key]?.trailingEndPresent, `${key} tagged before TRAILING_END`).toBe(false);
      }
      expect(result.mermaidErrorSeen, "mermaid never flipped to an error while unclosed").toBe(false);
      expect(result.previewSrcdocUnchanged, "live preview iframe did not reload on trailing text").toBe(true);
    });

    await rep.check("opened reasoning block stays open through streaming and after finish", async () => {
      const dom = await h!.ui.evaluate<{
        present: boolean;
        open: boolean;
        text: string;
      }>(`(() => {
        const groups = [...document.querySelectorAll('[data-oc-transcript] [data-oc-reasoning-group]')];
        const last = groups[groups.length - 1];
        const text = last ? last.innerText : '';
        return {
          present: document.querySelectorAll('[data-oc-transcript] [data-oc-reasoning-group]').length,
          open: text.includes(${JSON.stringify(REASONING_TEXT)}),
          text,
        };
      })()`);
      console.log(`[stream-stability] reasoning groups=${dom.present} open=${dom.open}`);
      expect(dom.present, "reasoning groups rendered").toBeGreaterThan(0);
      expect(dom.open, "reasoning block remains expanded").toBe(true);
    });

    await rep.check("finished rows see zero DOM node mutations during streaming", async () => {
      const mut = await h!.ui.evaluate<{ count: number; rows: number; sample: unknown[] }>(`(() => {
        const s = window.__stab;
        return { count: s.finishedMutations.length, rows: s.finishedRowCount, sample: s.finishedMutations.slice(0, 5) };
      })()`);
      console.log(`[stream-stability] finished-row mutations before/after: ${mut.count} over ${mut.rows} rows`);
      if (mut.count > 0) console.log(`[stream-stability] mutation sample: ${JSON.stringify(mut.sample)}`);
      expect(mut.count, "nodes added/removed in finished rows during stream").toBe(0);
    });

    await rep.check("scrolled-up reader keeps the exact same scrollTop through streaming and stream end", async () => {
      const after = await h!.ui.evaluate<{ scrollTop: number; distance: number }>(`(() => {
        const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
        return { scrollTop: vp.scrollTop, distance: vp.scrollHeight - vp.scrollTop - vp.clientHeight };
      })()`);
      console.log(`[stream-stability] scroll-up before=${scrollUpState.before} set=${scrollUpState.setTo} samples=${JSON.stringify(scrollSamples)} after=${after.scrollTop}`);
      for (const s of scrollSamples) expect(s, "scrollTop unchanged while trailing deltas stream").toBe(scrollUpState.setTo);
      expect(after.scrollTop, "scrollTop unchanged after finish/persist").toBe(scrollUpState.setTo);
    });

    // Second turn: a reader at the bottom stays at the bottom through streaming
    // and stream end.
    const bottomPrompt = `BOTTOM_STABILITY_${Date.now().toString(36)}`;
    await h.ui.evaluate(`(() => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
      vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 900, bubbles: true, cancelable: true }));
      vp.scrollTop = vp.scrollHeight;
      vp.dispatchEvent(new Event('scroll', { bubbles: true }));
      return true;
    })()`);
    await sleep(150);
    const bottomSucceeded = sessionEvents(h, sid, "session.execution.succeeded");
    await h.ui.fill("[data-oc-composer-input]", bottomPrompt);
    await h.ui.press("[data-oc-composer-input]", "Enter");
    await h.ui.waitFor(`document.body.innerText.includes('BELOW_START')`, {
      timeoutMs: 20_000,
      intervalMs: 40,
    });
    const bottomSamples = await h.ui.evaluate<number[]>(`(async () => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
      const settled = async () => {
        let d = vp.scrollHeight - (vp.scrollTop + vp.clientHeight);
        for (let i = 0; i < 12 && d > 2; i++) {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await new Promise((r) => setTimeout(r, 16));
          d = vp.scrollHeight - (vp.scrollTop + vp.clientHeight);
        }
        return Math.round(d * 10) / 10;
      };
      const out = [];
      for (let i = 0; i < 18; i++) {
        out.push(await settled());
        await new Promise((r) => setTimeout(r, 120));
      }
      return out;
    })()`);
    await waitTurnEnd(h, sid, bottomSucceeded);
    await waitTranscriptSettled(h, sid, "bottom turn settled into persisted rows");
    const bottomFinalText = await lastAssistantText(sid);
    await h!.ui.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
    const bottomAfter = await h!.ui.evaluate<{ scrollTop: number; distance: number }>(`(() => {
      const vp = document.querySelector('[data-slot="message-scroller-viewport"]');
      return { scrollTop: vp.scrollTop, distance: vp.scrollHeight - vp.scrollTop - vp.clientHeight };
    })()`);
    await h.ui.screenshot(join(EVIDENCE, "4-bottom.png"));

    await rep.check("second turn (repeated chars) streamed text equals exact final text", async () => {
      console.log(`[stream-stability] bottom final text len=${bottomFinalText.length} expected=${BOTTOM_TEXT.length}`);
      expect(bottomFinalText, "persisted second-turn text equals streamed source exactly").toBe(BOTTOM_TEXT);
    });

    await rep.check("reader at the bottom stays at the bottom through streaming and finish", async () => {
      console.log(`[stream-stability] bottom early distances=${JSON.stringify(bottomEarly)} turn2 samples=${JSON.stringify(bottomSamples)} after=${bottomAfter.distance}`);
      // The early samples cover the bottom position before scrolling up.
      for (const d of bottomEarly) expect(d <= 2, "early bottom distance").toBe(true);
      for (const d of bottomSamples) expect(d <= 2, "bottom distance while streaming turn 2").toBe(true);
      expect(bottomAfter.distance <= 2, "bottom distance after finish").toBe(true);
    });

    // Detach observers / timer before teardown.
    await h.ui.evaluate(`(() => {
      if (window.__stab) {
        clearInterval(window.__stab.timer);
        window.__stab.observer?.disconnect();
      }
      return true;
    })()`);

    console.log(`[evidence] screenshots: ${EVIDENCE}`);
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

process.exit(rep.print("stream stability"));
