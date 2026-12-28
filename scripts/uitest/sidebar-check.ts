#!/usr/bin/env bun
/**
 * Rendered checks for the sidebar, composer, settings and search work.
 *
 *   bun run scripts/uitest/sidebar-check.ts
 *
 * Boots an isolated testkit engine + proxy (mock model, own XDG/ports) and
 * drives the real app in Chromium; every assertion reads the rendered DOM.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, start, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/sidebar";
mkdirSync(EVIDENCE, { recursive: true });

const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  const streamText = "streaming output line ".repeat(120);
  h = await start({
    mockModel: { turns: [[{ text: streamText }], [{ text: streamText }]], chunkSize: 8, chunkDelayMs: 35 },
    artifactsDir: EVIDENCE,
  });
  rep.onFailure(() => {
    void h?.dumpArtifacts();
  });

  if (!h.browser.available) {
    rep.skip("sidebar rendered checks", h.browser.reason ?? "no browser");
  } else {
    const dir = h.paths.cwd;
    const create = (body: Record<string, unknown>) => h!.client.createSession({ location: { directory: dir }, ...body });

    // --- task 1: subagents keep creation order, not latest-update order -----
    await rep.check("subagent strip lists children by creation time (id tiebreak)", async () => {
      const parent = await create({ title: "Order parent" });
      const a = await create({ title: "First child", parentID: parent.id });
      await new Promise((r) => setTimeout(r, 30));
      const b = await create({ title: "Second child", parentID: parent.id });
      await new Promise((r) => setTimeout(r, 30));
      const c = await create({ title: "Third child", parentID: parent.id });
      // Touch A last so updated-descending ordering would put it before C/B.
      const res = await fetch(`${h!.proxy.url}/api/session/${a.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "First child (edited)" }),
      });
      expect(res.status, "rename status").toBe(204);

      await h!.ui.goto(`/session/${parent.id}`);
      await h!.ui.waitForSelector("[data-oc-subagent-strip]", { timeoutMs: 25_000 });
      const titles = await h!.ui.evaluate<string[]>(
        `Array.from(document.querySelectorAll('[data-oc-subagent-strip] button[title^="Open "]')).map((b) => b.getAttribute("title")).filter((t) => t !== "Open session").map((t) => t.replace(/^Open /, ""))`,
      );
      expect(JSON.stringify(titles), "children dialog order").toBe(
        JSON.stringify(["First child (edited)", "Second child", "Third child"]),
      );
      await h!.ui.screenshot(join(EVIDENCE, "task1-subagent-order.png"));
      void b;
      void c;
    });

    // --- task 2: running rows keep their place (start order, no auto-switch) --
    await rep.check("running agents keep start order while they stream", async () => {
      const a = await create({ title: "Run A" });
      const b = await create({ title: "Run B" });
      await h!.ui.goto("/");
      await h!.ui.waitForSelector("[data-oc-sidebar]", { timeoutMs: 20_000 });
      await h!.client.prompt(a.id as string, "stream A");
      await h!.ui.waitFor(
        `!!document.querySelector('[data-oc-activity-row="${a.id}"]')`,
        { timeoutMs: 20_000 },
      );
      await new Promise((r) => setTimeout(r, 300));
      await h!.client.prompt(b.id as string, "stream B");
      await h!.ui.waitFor(
        `!!document.querySelector('[data-oc-activity-row="${b.id}"]')`,
        { timeoutMs: 20_000 },
      );
      const snapshot = () =>
        h!.ui.evaluate<{ activity: string[]; sidebar: string[] }>(
          `(() => {
            const ids = new Set([${JSON.stringify(a.id)}, ${JSON.stringify(b.id)}]);
            const activity = Array.from(document.querySelectorAll('[data-oc-activity-group]')).map((el) => el.getAttribute('data-oc-activity-group')).filter((id) => ids.has(id));
            const sidebar = Array.from(document.querySelectorAll('[data-oc-sidebar] a[href^="/session/"]')).map((el) => el.getAttribute('href').slice('/session/'.length)).filter((id) => ids.has(id));
            return { activity, sidebar };
          })()`,
        );
      const before = await snapshot();
      expect(JSON.stringify(before.activity), "activity order before update").toBe(
        JSON.stringify([b.id, a.id]),
      );
      expect(JSON.stringify(before.sidebar), "sidebar live order before update").toBe(
        JSON.stringify([b.id, a.id]),
      );
      // A later activity update on the older run must not pull it to the front.
      const res = await fetch(`${h!.proxy.url}/api/session/${a.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Run A (updated)" }),
      });
      expect(res.status, "touch older run").toBe(204);
      await new Promise((r) => setTimeout(r, 500));
      const after = await snapshot();
      expect(JSON.stringify(after.activity), "activity order after update").toBe(
        JSON.stringify(before.activity),
      );
      expect(JSON.stringify(after.sidebar), "sidebar live order after update").toBe(
        JSON.stringify(before.sidebar),
      );
      await h!.ui.screenshot(join(EVIDENCE, "task2-stable-running.png"));
    });
  }
} finally {
  await h?.stop();
}

process.exit(rep.print("sidebar check"));
