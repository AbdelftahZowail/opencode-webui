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
    mockModel: {
      turns: Array.from({ length: 8 }, () => [{ text: streamText }]),
      chunkSize: 8,
      chunkDelayMs: 35,
    },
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

    // --- task 3: agents and shells are coloured individually ---------------
    await rep.check("composer colours agents and shells independently when running", async () => {
      const parent = await create({ title: "Composer parent" });
      const child = await create({ parentID: parent.id, title: "Composer agent" });
      const createShell = async (command: string) => {
        const res = await fetch(
          `${h!.proxy.url}/api/shell?location%5Bdirectory%5D=${encodeURIComponent(dir)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ command, cwd: dir }),
          },
        );
        expect(res.ok, `shell create ${command} status`).toBe(true);
        return ((await res.json()) as { data?: { id?: string } }).data?.id;
      };
      const sleepID = await createShell("sleep 30");
      await h!.ui.goto(`/session/${parent.id}`);
      // Child idle, shell running: shells highlighted, agents not.
      await h!.ui.waitFor(
        `(() => { const a = document.querySelector('[data-oc-runs-agents]'); const s = document.querySelector('[data-oc-runs-shells]'); return !!a && !!s && a.getAttribute('data-active') === 'false' && s.getAttribute('data-active') === 'true'; })()`,
        { timeoutMs: 25_000 },
      );
      const first = await h!.ui.evaluate<{ agents: string; shells: string }>(
        `(() => { const a = document.querySelector('[data-oc-runs-agents]'); const s = document.querySelector('[data-oc-runs-shells]'); return { agents: a.className, shells: s.className }; })()`,
      );
      expect(first.agents.includes("surface-brand-base"), "idle agents not highlighted").toBe(false);
      expect(first.shells, "running shells highlighted").toContain("surface-brand-base");

      // Prompting the child activates the agents colour too.
      await h!.client.prompt(child.id as string, "run child");
      await h!.ui.waitFor(`!!document.querySelector('[data-oc-runs-agents][data-active="true"]')`, {
        timeoutMs: 25_000,
      });
      const both = await h!.ui.evaluate<{ agents: string; shells: string; agentsText: string; shellsText: string }>(
        `(() => {
          const a = document.querySelector('[data-oc-runs-agents]');
          const s = document.querySelector('[data-oc-runs-shells]');
          return { agents: a.className, shells: s.className, agentsText: a.textContent, shellsText: s.textContent };
        })()`,
      );
      expect(both.agents, "agents active").toContain("surface-brand-base");
      expect(both.shells, "shells active").toContain("surface-brand-base");
      expect(both.agentsText, "agents text").toContain("agents");
      expect(both.shellsText, "shells text").toContain("shells");
      await h!.ui.screenshot(join(EVIDENCE, "task3-runs-colours.png"));

      // Remove the running shell; a retained exited PTY keeps the shells label
      // present but inactive while the agents stay active.
      if (sleepID) {
        await fetch(`${h!.proxy.url}/api/shell/${sleepID}?location%5Bdirectory%5D=${encodeURIComponent(dir)}`, {
          method: "DELETE",
        });
      }
      const ptyRes = await fetch(
        `${h!.proxy.url}/api/pty?location%5Bdirectory%5D=${encodeURIComponent(dir)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: "true", cwd: dir }),
        },
      );
      expect(ptyRes.ok, "pty create status").toBe(true);
      const pty = ((await ptyRes.json()) as { data?: { id?: string } }).data;
      await h!.ui.waitFor(
        `(() => { const a = document.querySelector('[data-oc-runs-agents]'); const s = document.querySelector('[data-oc-runs-shells]'); return !!a && !!s && a.getAttribute('data-active') === 'true' && s.getAttribute('data-active') === 'false'; })()`,
        { timeoutMs: 30_000 },
      );
      const second = await h!.ui.evaluate<{ agents: string; shells: string }>(
        `(() => { const a = document.querySelector('[data-oc-runs-agents]'); const s = document.querySelector('[data-oc-runs-shells]'); return { agents: a.className, shells: s.className }; })()`,
      );
      expect(second.agents, "agents still highlighted").toContain("surface-brand-base");
      expect(second.shells.includes("surface-brand-base"), "inactive shells not highlighted").toBe(false);
      if (pty?.id) {
        await fetch(`${h!.proxy.url}/api/pty/${encodeURIComponent(pty.id)}?location%5Bdirectory%5D=${encodeURIComponent(dir)}`, {
          method: "DELETE",
        });
      }
    });
  }
} finally {
  await h?.stop();
}

process.exit(rep.print("sidebar check"));
