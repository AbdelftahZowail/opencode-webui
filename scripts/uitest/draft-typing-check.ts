#!/usr/bin/env bun
/**
 * First-send draft persistence check (review finding 1):
 * typing in a new-chat draft while its first prompt POST is in flight must
 * survive the commit to the created session. The draft entry must not be
 * cleared by the send before the commit compares/carries the edited text.
 */
import { mkdirSync } from "node:fs";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/draft-typing";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({
    mockModel: { turns: [[{ text: "MODEL_REPLY_DONE", chunkSize: 12, chunkDelayMs: 1 }]] },
    artifactsDir: EVIDENCE,
  });
  if (!h.browser.available || !h.mockModel) throw new Error(h.browser.reason ?? "no browser/mock");
  const ui = h.ui;
  const boot = String((await h.client.createSession({ title: "boot" }) as { id: string }).id);
  await ui.goto(`/session/${boot}`);
  await ui.waitForSelector("[data-oc-composer-input]");
  const st = async <T = unknown>(expr: string): Promise<T> =>
    await ui.evaluate<T>(`(async () => { const m = await import("/src/store.ts"); ${expr} })()`);

  await ui.evaluate(`(() => {
    const orig = window.fetch;
    window.__promptGate = { delayMs: 1200, seen: 0 };
    window.fetch = async function(input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      const method = (init && init.method) || "GET";
      if (method === "POST" && /\\/api\\/session\\/[^/]+\\/prompt/.test(url)) {
        window.__promptGate.seen++;
        await new Promise((r) => setTimeout(r, window.__promptGate.delayMs));
      }
      return orig.call(this, input, init);
    };
    return true;
  })()`);

  await st(`m.startDraftSession(null); return true;`);
  await ui.waitForSelector("[data-oc-composer-input]");
  await ui.fill("[data-oc-composer-input]", "FIRST_MSG_S1");
  await ui.press("[data-oc-composer-input]", "Enter");
  await waitFor(async () => Number(await ui.evaluate<number>(`window.__promptGate.seen`)) >= 1, {
    timeoutMs: 15000,
    intervalMs: 30,
    label: "prompt POST intercepted",
  });
  // The user edits the draft while the first send is in flight.
  await ui.fill("[data-oc-composer-input]", "SECOND_TYPED_WHILE_SENDING");
  await sleep(150);
  const draftWhileSending = await ui.evaluate<string>(
    `(() => { const m = JSON.parse(localStorage.getItem("webui.drafts") || "{}"); return m["__draft__"]?.text ?? ""; })()`,
  );
  const sid = await waitFor(
    async () => {
      const cur = await st<string>(`return m.getState().currentSessionID;`);
      return cur && !cur.startsWith("__") ? cur : false;
    },
    { timeoutMs: 15000, intervalMs: 50, label: "commit to new session" },
  );
  await sleep(400);
  const composerVal = await ui.evaluate<string>(`document.querySelector("[data-oc-composer-input]").value`);
  const drafts = await ui.evaluate<string>(`localStorage.getItem("webui.drafts") || ""`);

  await rep.check("text typed in a new-chat draft while the first send is in flight survives commit", async () => {
    expect(draftWhileSending, "draft saved during send").toBe("SECOND_TYPED_WHILE_SENDING");
    expect(sid !== boot, "new session id differs from boot").toBe(true);
    expect(composerVal, "composer after commit").toBe("SECOND_TYPED_WHILE_SENDING");
    expect(drafts.includes("SECOND_TYPED_WHILE_SENDING"), "draft persisted for the new session").toBe(true);
  });
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("draft-typing-check");
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
