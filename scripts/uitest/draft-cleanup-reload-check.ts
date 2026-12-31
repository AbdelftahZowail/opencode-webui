#!/usr/bin/env bun
/**
 * Failed draft cleanup across reload check (review finding 4):
 * a draft-created session whose prompt fails unconfirmed must still be
 * safely cleaned up after a page reload during the deferred recheck window
 * (two empty+inactive reads at least 5 s apart, never before the send's 10 s
 * recheck window). No empty session may remain in the session list.
 */
import { mkdirSync } from "node:fs";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/draft-cleanup-reload";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({
    mockModel: { turns: [[{ text: "REPLY_AFTER_FAILED_SEND", chunkSize: 10, chunkDelayMs: 1 }]] },
    artifactsDir: EVIDENCE,
  });
  if (!h.browser.available || !h.mockModel) throw new Error(h.browser.reason ?? "no browser/mock");
  const ui = h.ui;
  const boot = String((await h.client.createSession({ title: "boot" }) as { id: string }).id);
  await ui.goto(`/session/${boot}`);
  await ui.waitForSelector("[data-oc-composer-input]");
  const st = async <T = unknown>(expr: string): Promise<T> =>
    await ui.evaluate<T>(`(async () => { const m = await import("/src/store.ts"); ${expr} })()`);

  const idsOf = (list: unknown[]): string[] =>
    list.map((s) => String((s as { id?: unknown }).id ?? ""));
  const before = idsOf(await h.client.listSessions(200));
  await ui.evaluate(`(() => {
    const orig = window.fetch;
    window.__gate = { seen: 0 };
    window.fetch = async function(input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      const method = (init && init.method) || "GET";
      if (method === "POST" && /\\/api\\/session\\/[^/]+\\/prompt/.test(url)) {
        window.__gate.seen++;
        return new Response(JSON.stringify({ error: "simulated 502" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      }
      return orig.call(this, input, init);
    };
    return true;
  })()`);

  await st(`m.startDraftSession(null); return true;`);
  await sleep(200);
  await ui.waitForSelector("[data-oc-composer-input]");
  await ui.fill("[data-oc-composer-input]", "NEVER_ACCEPTED_502");
  await ui.press("[data-oc-composer-input]", "Enter");
  await waitFor(async () => Number(await ui.evaluate<number>(`window.__gate.seen`)) >= 1, {
    timeoutMs: 15000,
    intervalMs: 30,
    label: "prompt POST intercepted",
  });
  await sleep(600);
  const mid = idsOf(await h.client.listSessions(200));
  const created = mid.filter((id) => !before.includes(id));
  expect(created.length, "draft send created a session before failing").toBe(1);

  // Reload while the deferred cleanup is still waiting out its recheck window.
  await ui.evaluate(`(() => { setTimeout(() => location.reload(), 0); return true; })()`);
  await sleep(1200);
  await ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 20000 });
  await sleep(13000);

  const leftover: Array<{ id: string; msgs: number }> = [];
  for (const sid of created) {
    try {
      const msgs = await h.client.messages(sid, { limit: 5 });
      leftover.push({ id: sid, msgs: msgs.length });
    } catch {
      leftover.push({ id: sid, msgs: -1 });
    }
  }
  console.log("draft-cleanup-reload:", JSON.stringify({ created, leftover }));
  await rep.check("failed draft session is cleaned up after a reload during the deferred cleanup window", async () => {
    expect(leftover.filter((x) => x.msgs === 0).length, "empty sessions left behind").toBe(0);
  });
  await ui.screenshot(`${EVIDENCE}/final.png`);
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("draft-cleanup-reload-check");
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
