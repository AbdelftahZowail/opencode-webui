#!/usr/bin/env bun
/**
 * Initial-history vs live-poll race check (review finding 3):
 * with a delayed first GET /message?limit=200 and a restored local live
 * snapshot, the 2 s live poll must not cut the full history down to its
 * newest 50 rows or leave messageLoad stuck loading, and the stale snapshot
 * must never be presented as current history while loading or after.
 */
import { mkdirSync } from "node:fs";
import { Reporter, expect, sleep, start, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/poll-load-race";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({ artifactsDir: EVIDENCE });
  if (!h.browser.available) throw new Error(h.browser.reason ?? "no browser");
  const ui = h.ui;
  const sid = "ses_pollrace000000000001";
  const now = Date.now() - 320 * 60_000;
  let t = now;
  const pad12 = (n: number) => String(n).padStart(12, "0");
  const messages: Record<string, unknown>[] = [];
  for (let i = 0; i < 160; i++) {
    messages.push({ id: `msg_pr_u${pad12(i)}`, time: { created: (t += 1000) }, type: "user", text: `POLLRACE_USER_${i}` });
    const created = (t += 1000);
    messages.push({
      id: `msg_pr_a${pad12(i)}`,
      time: { created, completed: created + 500 },
      type: "assistant",
      agent: "build",
      model: { id: "echo", providerID: "stub" },
      content: [{ type: "text", text: `POLLRACE_ANSWER_${i}` }],
    });
  }
  const imp = await fetch(`${h.proxy.url}/api/experimental/session/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      info: {
        id: sid,
        projectID: "proj_pr",
        title: "poll race",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        model: { id: "echo", providerID: "stub" },
        time: { created: now, updated: now + 320 * 60_000 },
        location: { directory: h.paths.cwd },
      },
      messages,
      location: { directory: h.paths.cwd },
    }),
  });
  if (!imp.ok) throw new Error(`import failed ${imp.status} ${await imp.text()}`);
  const boot = String((await h.client.createSession({ title: "boot" }) as { id: string }).id);
  await ui.goto(`/session/${boot}`);
  await ui.waitForSelector("[data-oc-composer-input]");

  const run = async (label: string, startedAgoMs: number) => {
    await ui.goto(`/session/${boot}`);
    await ui.waitForSelector("[data-oc-composer-input]");
    await ui.evaluate(`(async () => {
      const m = await import("/src/store.ts");
      const orig = window.fetch;
      window.fetch = async function(input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || String(input);
        if (((init && init.method) || "GET") === "GET" && /\\/api\\/session\\/[^/]+\\/message\\?limit=200&order=desc/.test(url)) {
          await new Promise((r) => setTimeout(r, 4000));
        }
        return orig.call(this, input, init);
      };
      const stale = [{
        id: "msg_stale_pr",
        sessionID: ${JSON.stringify(sid)},
        agent: "build",
        model: { id: "echo", providerID: "stub" },
        started: Date.now() - ${startedAgoMs},
        content: [{ type: "text", ordinal: 0, text: "POLLRACE_STALE_SNAPSHOT" }],
        text: "POLLRACE_STALE_SNAPSHOT",
        reasoning: "",
        tools: [],
      }];
      localStorage.setItem("webui.live." + ${JSON.stringify(sid)}, JSON.stringify(stale));
      void m.selectSession(${JSON.stringify(sid)});
      return true;
    })()`);
    const sample = async () =>
      JSON.parse(
        await ui.evaluate<string>(`(async () => {
          const m = await import("/src/store.ts");
          const s = m.getState();
          return JSON.stringify({
            count: (s.messages[${JSON.stringify(sid)}] ?? []).length,
            load: s.messageLoad[${JSON.stringify(sid)}] ?? null,
            live: s.live.filter((a) => a.sessionID === ${JSON.stringify(sid)}).map((a) => a.id),
            staleText: (document.querySelector("[data-oc-transcript]")?.innerText || "").includes("POLLRACE_STALE_SNAPSHOT"),
            bodyStale: document.body.innerText.includes("POLLRACE_STALE_SNAPSHOT"),
          });
        })()`),
      ) as { count: number; load?: { status?: string; loaded?: boolean }; live: string[]; staleText: boolean; bodyStale: boolean };
    await sleep(2600);
    const mid = await sample();
    await sleep(2600);
    const after = await sample();
    console.log(label, JSON.stringify({ mid, after }));
    return { mid, after };
  };

  const oldRes = await run("OLD_STALE", 120000);
  await rep.check("slow initial load with a local live snapshot keeps the full 320-message history (not only 50)", async () => {
    expect(oldRes.after.count, "messages loaded after initial 200-page fetch").toBe(320);
  });
  await rep.check("messageLoad reaches ready after the initial load", async () => {
    expect(oldRes.after.load?.loaded, "messageLoad.loaded").toBe(true);
  });
  await rep.check("old stale local snapshot is never presented as current", async () => {
    expect(oldRes.mid.staleText, "stale text mid-load").toBe(false);
    expect(oldRes.after.staleText, "stale text after load").toBe(false);
  });

  const recentRes = await run("RECENT_STALE", 2000);
  await rep.check("recent stale local snapshot is hidden while loading and retired after full history loads", async () => {
    expect(recentRes.mid.staleText, "stale text mid-load").toBe(false);
    expect(recentRes.after.count, "full history count").toBe(320);
    expect(recentRes.after.load?.loaded, "messageLoad.loaded").toBe(true);
    expect(recentRes.after.staleText, "stale text in transcript after load").toBe(false);
    expect(recentRes.after.bodyStale, "stale text anywhere after load").toBe(false);
    expect(recentRes.after.live.includes("msg_stale_pr"), "stale live projection retired").toBe(false);
  });
  await ui.screenshot(`${EVIDENCE}/final.png`);
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("poll-load-race-check");
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
