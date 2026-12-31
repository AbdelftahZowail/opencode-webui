#!/usr/bin/env bun
/**
 * Draft send navigation check (review finding 5):
 * while the first prompt of a new chat is in flight, switching to another
 * conversation must not let the successful send yank the user to the newly
 * created session. The sent message still belongs to the new session.
 */
import { mkdirSync } from "node:fs";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/draft-switch";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({
    mockModel: { turns: [[{ text: "MODEL_REPLY_SWITCH", chunkSize: 12, chunkDelayMs: 1 }]] },
    artifactsDir: EVIDENCE,
  });
  if (!h.browser.available || !h.mockModel) throw new Error(h.browser.reason ?? "no browser/mock");
  const ui = h.ui;
  const boot = String((await h.client.createSession({ title: "boot" }) as { id: string }).id);
  const target = String((await h.client.createSession({ title: "target" }) as { id: string }).id);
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
  await sleep(200);
  await ui.waitForSelector("[data-oc-composer-input]");
  await ui.fill("[data-oc-composer-input]", "DRAFT_SWITCH_TEXT");
  await ui.press("[data-oc-composer-input]", "Enter");
  await waitFor(async () => Number(await ui.evaluate<number>(`window.__promptGate.seen`)) >= 1, {
    timeoutMs: 15000,
    intervalMs: 30,
    label: "prompt POST intercepted",
  });
  await st(`await m.selectSession(${JSON.stringify(target)}); return true;`);
  await sleep(250);
  const during = await st<string>(`return m.getState().currentSessionID;`);
  await sleep(1600);
  const after = await st<string>(`return m.getState().currentSessionID;`);

  const sessions = await h.client.listSessions(200);
  const created = (sessions as Array<{ id: string }>).find(
    (s) => s.id !== boot && s.id !== target,
  );
  const delivered = created
    ? (await h.client.messages(created.id, { limit: 20 })).some(
        (m: { type?: string; text?: string }) => m.type === "user" && m.text === "DRAFT_SWITCH_TEXT",
      )
    : false;

  await rep.check("draft send resolving after the user switched chats does not navigate them away", async () => {
    expect(during, "current session while send is in flight").toBe(target);
    expect(after, "current session after send resolves").toBe(target);
    expect(delivered, "new session still received the prompt").toBe(true);
  });
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("draft-switch-check");
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
