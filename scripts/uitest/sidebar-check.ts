#!/usr/bin/env bun
/**
 * Rendered checks for the sidebar, composer, settings and search work.
 *
 *   bun run scripts/uitest/sidebar-check.ts
 *
 * Boots an isolated testkit engine + proxy (mock model, own XDG/ports) and
 * drives the real app in Chromium; every assertion reads the rendered DOM.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, putSharedSetting, start, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/sidebar";
mkdirSync(EVIDENCE, { recursive: true });

const rep = new Reporter();
async function launchChromium(
  executablePath: string | undefined,
  timeout = 20_000,
): Promise<import("playwright-core").Browser> {
  const { chromium } = await import("playwright-core");
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await chromium.launch({
        headless: true,
        timeout,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
        ...(executablePath ? { executablePath } : {}),
      });
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError;
}

let h: TestkitHandle | null = null;
let sharedBrowser: import("playwright-core").Browser | null = null;
async function getSharedBrowser(): Promise<import("playwright-core").Browser> {
  if (!sharedBrowser) sharedBrowser = await launchChromium(h?.browser.executablePath, 20_000);
  return sharedBrowser;
}
async function closeSharedBrowser(): Promise<void> {
  const browser = sharedBrowser;
  sharedBrowser = null;
  if (browser) await browser.close().catch(() => undefined);
}

try {
  const streamText = "streaming output line ".repeat(120);
  h = await start({
    mockModel: {
      turns: Array.from({ length: 8 }, () => [{ text: streamText }]),
      chunkSize: 8,
      chunkDelayMs: 35,
    },
    artifactsDir: EVIDENCE,
    extensions: [join(import.meta.dir, "fixtures/sidebar-header-ext")],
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

    const postFlags = async (id: string, patch: Record<string, number | null>) => {
      const res = await fetch(`${h!.proxy.url}/api/webui/session-flags`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flags: { [id]: patch } }),
      });
      expect(res.ok, "post session flags status").toBe(true);
      return (await res.json()) as { flags?: Record<string, { settledAt?: number; keptAt?: number }> };
    };

    // --- task 4: sidebar sessions layout ------------------------------------
    await rep.check("settled derivation: explicit, idle auto-settle, keep and blocked", async () => {
      const mod = await import("../../src/components/sidebar/sessionFlags");
      const { isSessionSettled, DAY_MS } = mod;
      const now = 100 * DAY_MS;
      const updated = now - 8 * DAY_MS;
      const session = { id: "ses_synthetic", time: { created: updated, updated } } as unknown as import("../../src/api/types").SessionInfo;
      expect(isSessionSettled(session, undefined, { autoSettleDays: 7, blocked: false, now }), "8 days idle settles at 7").toBe(true);
      expect(isSessionSettled(session, undefined, { autoSettleDays: 14, blocked: false, now }), "not at 14").toBe(false);
      expect(isSessionSettled(session, undefined, { autoSettleDays: null, blocked: false, now }), "never").toBe(false);
      expect(isSessionSettled(session, undefined, { autoSettleDays: 7, blocked: true, now }), "blocked").toBe(false);
      expect(
        isSessionSettled(session, { keptAt: updated + 8 * DAY_MS }, { autoSettleDays: 7, blocked: false, now }),
        "kept past auto-settle",
      ).toBe(false);
      expect(
        isSessionSettled(session, { settledAt: updated + 1 }, { autoSettleDays: null, blocked: false, now }),
        "explicit settle",
      ).toBe(true);
      expect(
        isSessionSettled(
          { ...session, time: { created: updated, updated: updated + 10 } },
          { settledAt: updated + 1 },
          { autoSettleDays: null, blocked: false, now },
        ),
        "new message reactivates",
      ).toBe(false);
    });

    await rep.check("sessions layout: sections, settle/undo, palette, pin, settings, menu", async () => {
      const rowSel = (id: string) => `[data-oc-session-row][data-oc-session-id="${id}"]`;
      const p = await create({ title: "Task 4 settle target" });
      await h!.ui.goto("/");
      await h!.ui.waitForSelector(rowSel(p.id as string), { timeoutMs: 25_000 });

      // No workspace headers; row carries muted folder name + relative time.
      expect(await h!.ui.count("[data-oc-workspace]"), "no workspace headers").toBe(0);
      const folderText = await h!.ui.text(`${rowSel(p.id as string)} [data-oc-session-folder]`);
      expect(folderText, "folder label").toBe(dir.split("/").filter(Boolean).pop()!);
      const timeText = await h!.ui.text(`${rowSel(p.id as string)} [data-oc-session-time]`);
      expect(!!timeText && timeText.length > 0, "relative time rendered").toBe(true);

      // Settle from the hover button -> moves to collapsed Settled with Undo toast.
      await h!.ui.evaluate(
        `document.querySelector('${rowSel(p.id as string)} [data-oc-session-settle]').click()`,
      );
      await h!.ui.waitFor(
        `!!document.querySelector('[data-oc-settled-count]') && document.querySelector('[data-oc-settled-count]').textContent === '1' && !document.querySelector('[data-oc-section-active] ${rowSel(p.id as string)}')`,
        { timeoutMs: 15_000 },
      );
      expect(await h!.ui.count("[data-oc-settled-list]"), "settled starts collapsed").toBe(0);
      const stored = await fetch(`${h!.proxy.url}/api/webui/session-flags`).then((r) => r.json()) as {
        flags?: Record<string, { settledAt?: number }>;
      };
      expect((stored.flags?.[p.id as string]?.settledAt ?? 0) > 0, "server stored settledAt").toBe(true);
      const toastText = await h!.ui.text('[role="status"]');
      expect(toastText ?? "", "settle toast").toContain("Settled");
      // Expand and assert Un-settle affordance.
      await h!.ui.click("[data-oc-settled-toggle]");
      await h!.ui.waitForSelector(`[data-oc-settled-list] ${rowSel(p.id as string)}`, { timeoutMs: 10_000 });
      expect(
        await h!.ui.evaluate(`document.querySelector('[data-oc-settled-list] ${rowSel(p.id as string)}').getAttribute('data-oc-settled')`),
        "settled row marked",
      ).toBe("true");
      // Undo brings it back to Active.
      await h!.ui.evaluate(
        `(() => { const b = Array.from(document.querySelectorAll('[role="status"] button')).find((x) => x.textContent.trim() === 'Undo'); if (!b) throw new Error('no Undo'); b.click(); })()`,
      );
      await h!.ui.waitFor(
        `!!document.querySelector('[data-oc-section-active] ${rowSel(p.id as string)}') && !document.querySelector('[data-oc-settled-count]')`,
        { timeoutMs: 15_000 },
      );

      // Context menu offers Settle; palette command settles the focused session.
      await h!.ui.evaluate(
        `document.querySelector('${rowSel(p.id as string)}').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }))`,
      );
      await h!.ui.waitFor(`!!document.querySelector('[data-oc-context-settle]')`, { timeoutMs: 10_000 });
      await h!.ui.evaluate(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      // Select the session, then run the palette command.
      await h!.ui.evaluate(`document.querySelector('${rowSel(p.id as string)} a').click()`);
      await h!.ui.waitFor(`location.pathname === '/session/${p.id}'`, { timeoutMs: 15_000 });
      await h!.ui.evaluate(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }))`,
      );
      await h!.ui.waitFor(
        `document.body.innerText.includes('Settle / un-settle current session')`,
        { timeoutMs: 15_000 },
      );
      await h!.ui.clickText("Settle / un-settle current session");
      await h!.ui.waitFor(
        `document.querySelector('[data-oc-settled-count]')?.textContent === '1'`,
        { timeoutMs: 15_000 },
      );
      // Clean up: unsettle directly so later checks start from a clean slate.
      await postFlags(p.id as string, { settledAt: null, keptAt: null });
      await h!.ui.waitFor(
        `!!document.querySelector('[data-oc-section-active] ${rowSel(p.id as string)}') && !document.querySelector('[data-oc-settled-count]')`,
        { timeoutMs: 15_000 },
      );

      // Pinned uses the existing session pins model.
      const pinned = await create({ title: "Task 4 pinned target" });
      await h!.ui.waitForSelector(rowSel(pinned.id as string), { timeoutMs: 15_000 });
      await h!.ui.evaluate(
        `document.querySelector('${rowSel(pinned.id as string)} [data-oc-session-pin-toggle]').click()`,
      );
      await h!.ui.waitForSelector(`[data-oc-session-pins] [data-oc-pin-id="${pinned.id}"]`, {
        timeoutMs: 15_000,
      });
      expect(
        await h!.ui.count(`[data-oc-section-active] ${rowSel(pinned.id as string)}`),
        "pinned row leaves Active",
      ).toBe(0);
      await h!.ui.evaluate(
        `document.querySelector('[data-oc-session-pins] [data-oc-pin-id="${pinned.id}"] [role="button"]').click()`,
      );
      await h!.ui.waitFor(`!document.querySelector('[data-oc-session-pins] [data-oc-pin-id="${pinned.id}"]')`, {
        timeoutMs: 15_000,
      });
      expect(
        await h!.ui.count(`[data-oc-section-active] ${rowSel(pinned.id as string)}`),
        "unpinned row returns to Active",
      ).toBe(1);

      // New-session split button shows the folder and opens the one folder picker.
      expect(
        await h!.ui.evaluate(
          `document.querySelector('[data-oc-new-session-folder-label]')?.getAttribute('data-oc-new-session-folder-label')`,
        ),
        "new-session folder label shows the folder",
      ).toBe(dir);
      await h!.ui.click("[data-oc-new-session-workspace-trigger]");
      await h!.ui.waitForSelector("[data-oc-folder-picker]", { timeoutMs: 10_000 });
      await h!.ui.evaluate(`document.querySelector('[data-oc-folder-picker] button[aria-label="Close"]').click()`);

      // Appearance settings: layout switch + auto-settle option.
      await h!.ui.evaluate(
        `(() => { const b = Array.from(document.querySelectorAll('[data-oc-sidebar] button')).find((x) => x.textContent.trim() === 'Settings'); if (!b) throw new Error('no Settings button'); b.click(); })()`,
      );
      await h!.ui.waitForSelector('[role="dialog"]', { timeoutMs: 10_000 });
      await h!.ui.click('[role="tab"]:has-text("Appearance")');
      await h!.ui.waitForSelector("[data-oc-appearance-sidebar]", { timeoutMs: 10_000 });
      expect(
        await h!.ui.evaluate(
          `document.querySelector('[data-oc-sidebar-layout-option="sessions"]').getAttribute('aria-checked')`,
        ),
        "sessions layout default",
      ).toBe("true");
      await h!.ui.click('[data-oc-sidebar-layout-option="workspaces"]');
      await h!.ui.waitFor(`document.querySelectorAll('[data-oc-workspace]').length > 0`, { timeoutMs: 10_000 });
      await h!.ui.click('[data-oc-sidebar-layout-option="sessions"]');
      await h!.ui.waitFor(`document.querySelectorAll('[data-oc-workspace]').length === 0`, { timeoutMs: 10_000 });
      await h!.ui.click('[data-oc-auto-settle-option="14"]');
      expect(
        await h!.ui.evaluate(
          `document.querySelector('[data-oc-auto-settle-option="14"]').getAttribute('aria-checked')`,
        ),
        "auto-settle 14 selected",
      ).toBe("true");
      await h!.ui.click('[data-oc-auto-settle-option="7"]');
      await h!.ui.evaluate(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await h!.ui.waitFor(`!document.querySelector('[role="dialog"]')`, { timeoutMs: 10_000 });
    });

    await rep.check("sessions layout: subagents, settled paging, running block, collapsed rail", async () => {
      const rowSel = (id: string) => `[data-oc-session-row][data-oc-session-id="${id}"]`;
      const parent = await create({ title: "Task 4 subagent parent" });
      const finished = await create({ parentID: parent.id, title: "Task 4 finished child" });
      const running = await create({ parentID: parent.id, title: "Task 4 running child" });
      await h!.client.prompt(running.id as string, "run child");
      await h!.ui.waitForSelector(`[data-oc-subagent-running="${running.id}"]`, { timeoutMs: 25_000 });
      expect(await h!.ui.count(rowSel(finished.id as string)), "finished child hidden").toBe(0);
      await h!.ui.evaluate(
        `document.querySelector('[data-oc-session-group="${parent.id}"] [data-oc-subagents-finished]').click()`,
      );
      await h!.ui.waitForSelector(rowSel(finished.id as string), { timeoutMs: 10_000 });
      // running child appears indented under the parent row.
      const order = await h!.ui.evaluate<string[]>(
        `Array.from(document.querySelectorAll('[data-oc-session-group="${parent.id}"] [data-oc-session-row]')).map((el) => el.getAttribute('data-oc-session-id'))`,
      );
      expect(JSON.stringify(order.slice(0, 3)), "parent then running then finished child").toBe(
        JSON.stringify([parent.id, running.id, finished.id]),
      );
      const depth = await h!.ui.evaluate(
        `document.querySelector('[data-oc-subagent-running="${running.id}"] [data-oc-session-row]').getAttribute('data-oc-session-depth')`,
      );
      expect(depth, "subagent indented depth").toBe("1");

      // A running session is never settled even when flagged.
      const runningBlocked = await create({ title: "Task 4 blocked running" });
      await h!.client.prompt(runningBlocked.id as string, "run blocked");
      await h!.ui.waitForSelector(`${rowSel(runningBlocked.id as string)} [data-oc-session-run-state="running"]`, {
        timeoutMs: 25_000,
      });
      await postFlags(runningBlocked.id as string, { settledAt: Date.now() + 60_000 });
      await new Promise((r) => setTimeout(r, 500));
      expect(
        await h!.ui.count(`[data-oc-section-active] ${rowSel(runningBlocked.id as string)}`),
        "running session stays Active",
      ).toBe(1);

      // 22 settled sessions: collapsed count + 20 rows + Show more (+20).
      const bulk: string[] = [];
      for (let i = 0; i < 22; i++) {
        const s = await create({ title: `Task 4 bulk ${String(i).padStart(2, "0")}` });
        bulk.push(s.id as string);
      }
      const stamp = Date.now() + 60_000;
      for (const id of bulk) await postFlags(id, { settledAt: stamp });
      await h!.ui.waitFor(`document.querySelector('[data-oc-settled-count]')?.textContent === '22'`, {
        timeoutMs: 20_000,
      });
      expect(await h!.ui.count("[data-oc-settled-list]"), "settled list still collapsed").toBe(0);
      await h!.ui.click("[data-oc-settled-toggle]");
      await h!.ui.waitForSelector("[data-oc-settled-list]", { timeoutMs: 10_000 });
      const firstPage = await h!.ui.count("[data-oc-settled-list] [data-oc-session-row]");
      expect(firstPage, "first page capped at 20").toBe(20);
      await h!.ui.click("[data-oc-settled-more]");
      await h!.ui.waitFor(
        `document.querySelectorAll('[data-oc-settled-list] [data-oc-session-row]').length === 22`,
        { timeoutMs: 10_000 },
      );

      // Collapsed rail shows Active sessions (settled ones stay out).
      await h!.ui.click('[data-oc-sidebar] button[title="Collapse sidebar"]');
      await h!.ui.waitForSelector("[data-oc-collapsed-rail]", { timeoutMs: 10_000 });
      expect(
        await h!.ui.count(`[data-oc-collapsed-rail] [data-oc-collapsed-session="${parent.id}"]`),
        "collapsed rail lists active session",
      ).toBe(1);
      expect(
        await h!.ui.count(`[data-oc-collapsed-rail] [data-oc-collapsed-session="${bulk[0]}"]`),
        "settled session not in collapsed rail",
      ).toBe(0);
      await h!.ui.click('[data-oc-sidebar] button[title="Expand sidebar"]');

      for (const id of bulk) await postFlags(id, { settledAt: null, keptAt: null });
      await h!.ui.waitFor(`!document.querySelector('[data-oc-settled-count]')`, { timeoutMs: 15_000 });
    });

    // --- task 5: compact sidebar footer -------------------------------------
    await rep.check("footer shows Settings/Files/Shelf and a More menu opening upward", async () => {
      await h!.ui.goto("/");
      await h!.ui.waitForSelector("[data-oc-footer]", { timeoutMs: 20_000 });
      const visible = await h!.ui.evaluate<string[]>(
        `Array.from(document.querySelectorAll('[data-oc-footer] [data-oc-footer-action]')).map((el) => el.getAttribute('data-oc-footer-action'))`,
      );
      expect(JSON.stringify(visible), "footer visible actions").toBe(
        JSON.stringify(["settings", "files", "shelf"]),
      );
      expect(
        await h!.ui.evaluate(
          `!!document.querySelector('[data-oc-footer]') && /\\b(Stats|Debug|Pair)\\b/.test(Array.from(document.querySelectorAll('[data-oc-footer] button, [data-oc-footer] a')).map((el) => el.textContent).join(' '))`,
        ),
        "Stats/Debug/Pair not loose in footer",
      ).toBe(false);
      await h!.ui.click("[data-oc-footer-more]");
      await h!.ui.waitForSelector('[role="menu"]', { timeoutMs: 10_000 });
      for (const item of ["stats", "debug", "pair"]) {
        expect(await h!.ui.count(`[data-oc-more-item="${item}"]`), `more menu has ${item}`).toBe(1);
      }
      expect(await h!.ui.count("[data-oc-more-version]"), "version in More").toBe(1);
      const morePageNames = await h!.ui.evaluate<string[]>(
        `Array.from(document.querySelectorAll('[data-oc-more-item^="page-"]')).map((el) => el.textContent.trim())`,
      );
      expect(morePageNames.includes("Fixture page"), "fixture page listed in More").toBe(true);
      const geometry = await h!.ui.evaluate<{ menuBottom: number; triggerTop: number; side: string }>(
        `(() => {
          const menu = document.querySelector('[role="menu"]').getBoundingClientRect();
          const trigger = document.querySelector('[data-oc-footer-more]').getBoundingClientRect();
          return { menuBottom: menu.bottom, triggerTop: trigger.top, side: document.querySelector('[role="menu"]').getAttribute('data-side') || '' };
        })()`,
      );
      expect(geometry.menuBottom <= geometry.triggerTop + 4, "More menu opens upward").toBe(true);

      // Keyboard open/close.
      await h!.ui.press('[data-oc-footer-more]', "Escape");
      await h!.ui.waitFor(`!document.querySelector('[role="menu"]')`, { timeoutMs: 10_000 });
      await h!.ui.evaluate(`document.querySelector('[data-oc-footer-more]').focus()`);
      await h!.ui.press('[data-oc-footer-more]', "Enter");
      await h!.ui.waitForSelector('[role="menu"]', { timeoutMs: 10_000 });
      await h!.ui.press('[role="menu"]', "Escape");
      await h!.ui.waitFor(`!document.querySelector('[role="menu"]')`, { timeoutMs: 10_000 });

      // Stats is reachable from More.
      await h!.ui.click("[data-oc-footer-more]");
      await h!.ui.waitForSelector('[data-oc-more-item="stats"]', { timeoutMs: 10_000 });
      await h!.ui.click('[data-oc-more-item="stats"]');
      await h!.ui.waitFor(`location.pathname === '/stats'`, { timeoutMs: 10_000 });
      await h!.ui.goto("/");
    });

    // --- task 6: header buttons stay visible at narrow widths ----------------
    await rep.check("narrow sidebar headers fit every button with and without extension actions", async () => {
      const base = h!.ui.appUrl;
      if (!base) throw new Error("app URL unavailable");
      const browser = await getSharedBrowser();
      const measure = async (page: import("playwright-core").Page) =>
        page.evaluate(() => {
          const aside = document.querySelector("[data-oc-sidebar]") as HTMLElement;
          const ar = aside.getBoundingClientRect();
          const items = Array.from(
            document.querySelectorAll(
              '[data-oc-sidebar-header] button, [data-oc-sidebar-header] a[data-oc-new-session], [data-oc-sidebar-header] [data-oc-ext-header]',
            ),
          ) as HTMLElement[];
          const bad: Record<string, unknown>[] = [];
          for (const el of items) {
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            const visible =
              r.width > 0 &&
              r.height > 0 &&
              r.left >= ar.left - 0.5 &&
              r.right <= ar.right + 0.5 &&
              r.top >= ar.top - 0.5 &&
              r.bottom <= ar.bottom + 0.5 &&
              r.left >= -0.5 &&
              r.right <= window.innerWidth + 0.5 &&
              r.top >= -0.5 &&
              r.bottom <= window.innerHeight + 0.5;
            const clickable = !!hit && (hit === el || el.contains(hit));
            if (!visible || !clickable) {
              bad.push({
                label: el.getAttribute("title") || el.textContent?.trim() || el.tagName,
                rect: [r.left, r.top, r.right, r.bottom],
                aside: [ar.left, ar.top, ar.right, ar.bottom],
                visible,
                clickable,
              });
            }
          }
          return { count: items.length, bad };
        });
      const checkHeader = async (page: import("playwright-core").Page, label: string) => {
        const withExt = await measure(page);
        expect(withExt.count > 4, `${label}: header buttons found`).toBe(true);
        expect(JSON.stringify(withExt.bad), `${label} with extension actions`).toBe("[]");
        const extCount = await page.locator("[data-oc-ext-header]").count();
        expect(extCount, `${label}: fixture extension buttons present`).toBe(2);
        await page.locator('[data-oc-ext-header="A"]').click({ timeout: 2_000 });
        if (extCount > 0) {
          await page.evaluate(() => {
            for (const el of Array.from(document.querySelectorAll("[data-oc-ext-header]"))) el.remove();
          });
          const withoutExt = await measure(page);
          expect(JSON.stringify(withoutExt.bad), `${label} without extension actions`).toBe("[]");
        }
      };
      {
        for (const target of [240, 260, 288]) {
          const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
          const page = await context.newPage();
          await page.goto(base);
          await page.waitForSelector("[data-oc-sidebar]", { timeout: 20_000 });
          const sep = await page.locator('[role="separator"][aria-label="Resize sidebar"]').boundingBox();
          if (!sep) throw new Error("resize handle missing");
          await page.mouse.move(sep.x + sep.width / 2, sep.y + 120);
          await page.mouse.down();
          await page.mouse.move(target, sep.y + 120, { steps: 5 });
          await page.mouse.up();
          await page.waitForFunction(
            (w) => { const el = document.querySelector("[data-oc-sidebar]"); return !!el && Math.abs(el.getBoundingClientRect().width - w) < 1.5; },
            target,
            { timeout: 5_000 },
          );
          await checkHeader(page, `sidebar ${target}px`);
          await context.close();
        }
        // Collapsed 56px rail.
        {
          const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
          const page = await context.newPage();
          await page.goto(base);
          await page.waitForSelector("[data-oc-sidebar]", { timeout: 20_000 });
          await page.locator('[data-oc-sidebar] button[title="Collapse sidebar"]').click();
          await page.waitForFunction(
            () => { const el = document.querySelector("[data-oc-sidebar]"); return !!el && Math.abs(el.getBoundingClientRect().width - 56) < 1.5; },
            undefined,
            { timeout: 5_000 },
          );
          await checkHeader(page, "collapsed rail 56px");
          await context.close();
        }
        // Phone drawer at 320 and 390 viewport widths.
        for (const vw of [320, 390]) {
          const context = await browser.newContext({ viewport: { width: vw, height: 800 } });
          const page = await context.newPage();
          await page.goto(base);
          await page.waitForSelector('button[title="Open sessions"]', { timeout: 20_000 });
          await page.locator('button[title="Open sessions"]').first().click();
          await page.waitForFunction(
            () => {
              const aside = document.querySelector("[data-oc-sidebar]");
              if (!aside) return false;
              const r = aside.getBoundingClientRect();
              return r.left >= 0 && r.width > 200;
            },
            undefined,
            { timeout: 5_000 },
          );
          await checkHeader(page, `phone drawer ${vw}px`);
          await context.close();
        }
      }
    });

    // --- task 7: extensions index and per-extension page --------------------
    await rep.check("extensions settings index and pages work with 15 extensions", async () => {
      const extRoot = h!.env.WEBUI_EXTENSION_DIR ?? "";
      if (!extRoot) throw new Error("isolated extension dir unavailable");
      const ids = Array.from({ length: 15 }, (_, i) => `t7-ext-${String(i).padStart(2, "0")}`);
      const settingsID = "t7-ext-00";
      const pausedID = "t7-ext-01";
      const plainID = "t7-ext-02";
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!;
        const dir = join(extRoot, id);
        mkdirSync(dir, { recursive: true });
        const manifest: Record<string, unknown> = {
          id,
          name: `Task Seven ${String(i).padStart(2, "0")}`,
          version: "1.0.0",
          description: `Fixture extension number ${i}`,
          requires: { api: 3 },
        };
        if (i === 1) manifest.disabled = true;
        writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
        if (i !== 1) writeFileSync(join(dir, "index.tsx"), `export const id = ${JSON.stringify(id)};\n`);
      }
      {
        const deadline = Date.now() + 20_000;
        let ready = false;
        while (Date.now() < deadline && !ready) {
          const res = await fetch(`${h!.proxy.url}/api/webui/extensions`);
          const json = (await res.json()) as { data?: { id?: string }[] };
          ready = ids.every((id) => (json.data ?? []).some((e) => e.id === id));
          if (!ready) await new Promise((r) => setTimeout(r, 200));
        }
        expect(ready, "15 fixture extensions listed").toBe(true);
      }
      await h!.ui.goto("/");
      await h!.ui.evaluate(
        `(() => { const b = Array.from(document.querySelectorAll('[data-oc-sidebar] button')).find((x) => x.textContent.trim() === 'Settings'); if (!b) throw new Error('no Settings button'); b.click(); })()`,
      );
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 15_000 });
      const rows = await h!.ui.evaluate<number>(`document.querySelectorAll('[data-oc-ext-index-row]').length`);
      expect(rows >= 15, "index lists 15 extensions").toBe(true);
      const rowShape = await h!.ui.evaluate<{ id: string; name: string; desc: string; origin: string; chevron: boolean; sw: boolean; paused: boolean }[]>(
        `Array.from(document.querySelectorAll('[data-oc-ext-index-row]')).map((row) => ({
          id: row.getAttribute('data-oc-ext-id'),
          name: !!row.querySelector('[data-oc-ext-name]'),
          desc: !!row.querySelector('[data-oc-ext-desc]'),
          origin: !!row.querySelector('[data-oc-ext-origin]'),
          chevron: !!row.querySelector('[data-oc-ext-chevron]'),
          sw: !!row.querySelector('[role="switch"]'),
          paused: !!row.querySelector('[data-oc-ext-paused]'),
        }))`,
      );
      const badShape = rowShape.filter((r) => !r.name || !r.desc || !r.origin || !r.chevron || !r.sw);
      expect(JSON.stringify(badShape), "every index row has name/desc/origin/switch/chevron").toBe("[]");
      expect(rowShape.find((r) => r.id === pausedID)?.paused, "paused extension marked in index").toBe(true);
      expect(await h!.ui.count("[data-oc-ext-page]"), "index is not a detail page").toBe(0);
      expect(await h!.ui.count("[data-oc-ext-no-settings]"), "settings only on page").toBe(0);

      // Extension with settings: details, contract and its settings section.
      await h!.ui.click(`[data-oc-ext-index-row][data-oc-ext-id="sidebar-header-ext"] [data-oc-ext-open]`);
      await h!.ui.waitForSelector('[data-oc-ext-page][data-oc-ext-id="sidebar-header-ext"]', { timeoutMs: 10_000 });
      expect(await h!.ui.count("[data-oc-ext-details]"), "page details").toBe(1);
      expect(await h!.ui.count("[data-oc-ext-contract]"), "page contract").toBe(1);
      expect(await h!.ui.count("[data-oc-fixture-settings]"), "contributed settings section").toBe(1);
      expect(await h!.ui.count("[data-oc-ext-no-settings]"), "settings shown, not empty message").toBe(0);
      // Esc goes back to the index, leaving the dialog open.
      await h!.ui.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 10_000 });
      expect(await h!.ui.count('[role="dialog"]'), "Esc on page keeps dialog open").toBe(1);

      // Paused and settings-less extensions still have a page.
      await h!.ui.click(`[data-oc-ext-index-row][data-oc-ext-id="${pausedID}"] [data-oc-ext-open]`);
      await h!.ui.waitForSelector(`[data-oc-ext-page][data-oc-ext-id="${pausedID}"]`, { timeoutMs: 10_000 });
      expect(await h!.ui.count('[data-oc-ext-page] [data-oc-ext-paused]'), "paused detail page").toBe(1);
      expect(await h!.ui.count("[data-oc-ext-no-settings]"), "paused extension settings-less message").toBe(1);
      await h!.ui.click("[data-oc-ext-back]");
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 10_000 });

      await h!.ui.click(`[data-oc-ext-index-row][data-oc-ext-id="${plainID}"] [data-oc-ext-open]`);
      await h!.ui.waitForSelector(`[data-oc-ext-page][data-oc-ext-id="${plainID}"]`, { timeoutMs: 10_000 });
      expect(await h!.ui.count("[data-oc-ext-details]"), "settings-less detail page").toBe(1);
      expect(await h!.ui.count("[data-oc-ext-no-settings]"), "settings-less message").toBe(1);
      await h!.ui.click("[data-oc-ext-back]");
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 10_000 });

      // Deep link from openSettings("extensions", id) opens that extension's page.
      await h!.ui.evaluate(
        `import('/src/components/settings/SettingsDialog.tsx').then((m) => m.openSettings('extensions', ${JSON.stringify(settingsID)}))`,
      );
      await h!.ui.waitForSelector(`[data-oc-ext-page][data-oc-ext-id="${settingsID}"]`, { timeoutMs: 10_000 });
      await h!.ui.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 10_000 });
      // close dialog via its close button
      await h!.ui.evaluate(
        `(() => { const btn = Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent.includes('Close')); if (btn) btn.click(); })()`,
      );
      await h!.ui.waitFor(`!document.querySelector('[role="dialog"]')`, { timeoutMs: 10_000 });
    });

    // --- task 8: search results, scope toggle, truncation and cache ----------
    await rep.check("search shows 20 hits per session, all matching sessions, this-session scope and truncation", async () => {
      const base = Date.now() + 20_000;
      let counter = 0;
      const importSession = async (
        id: string,
        title: string,
        texts: string[],
        updated: number,
      ): Promise<void> => {
        const messages = texts.map((text, i) => ({
          id: `msg_t8_${String(counter).padStart(4, "0")}_${String(i).padStart(5, "0")}`,
          time: { created: base + i },
          type: "user",
          text,
        }));
        const res = await fetch(`${h!.proxy.url}/api/experimental/session/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            info: {
              id,
              projectID: "proj_sidebar_check",
              title,
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              model: { id: "echo", providerID: "stub" },
              time: { created: base, updated },
              location: { directory: dir },
            },
            messages,
            location: { directory: dir },
          }),
        });
        expect(res.ok, `import ${title}`).toBe(true);
        counter++;
      };

      const hitsID = `ses_t8hits${Date.now().toString(36)}0001`;
      const otherID = `ses_t8other${Date.now().toString(36)}0002`;
      const deepID = `ses_t8deep${Date.now().toString(36)}0003`;
      await importSession(
        hitsID,
        "T8 many hits",
        Array.from({ length: 45 }, (_, i) => `hitsneedle row ${i}`),
        base + 50_000,
      );
      await importSession(otherID, "T8 other session", ["hitsneedle other"], base + 40_000);
      const deepTexts = Array.from({ length: 1050 }, (_, i) => (i === 0 ? "needledeep oldest target" : `filler row ${i}`));
      await importSession(deepID, "T8 deep session", deepTexts, base + 60_000);
      for (let i = 0; i < 25; i++) {
        await importSession(
          `ses_t8fan${Date.now().toString(36)}${String(i).padStart(4, "0")}`,
          `T8 fanout ${i}`,
          [`fanoutneedle session ${i}`],
          base + 70_000 + i,
        );
      }

      await h!.ui.goto("/");
      await h!.ui.waitForSelector("[data-oc-sidebar]", { timeoutMs: 20_000 });
      // Wait for session list refresh to include the seeded sessions.
      await h!.ui.waitFor(`document.querySelector('[data-oc-sidebar]')?.innerText.includes('T8 many hits')`, {
        timeoutMs: 20_000,
      });
      await h!.ui.click('[data-oc-sidebar] [data-oc-find-chat]');
      await h!.ui.waitForSelector("[data-oc-finder-search]", { timeoutMs: 10_000 });
      await h!.ui.fill("[data-oc-finder-search]", "hitsneedle");
      await h!.ui.waitForSelector(`[data-oc-search-session="${hitsID}"]`, { timeoutMs: 20_000 });
      expect(await h!.ui.count(`[data-oc-search-session="${otherID}"]`), "other matching session shown").toBe(1);
      await h!.ui.waitFor(
        `document.querySelectorAll('[data-oc-search-session="${hitsID}"] [data-oc-search-hit]').length === 20`,
        { timeoutMs: 15_000 },
      );
      await h!.ui.click(`[data-oc-search-session="${hitsID}"] [data-oc-search-more]`);
      await h!.ui.waitFor(
        `document.querySelectorAll('[data-oc-search-session="${hitsID}"] [data-oc-search-hit]').length === 40`,
        { timeoutMs: 10_000 },
      );
      await h!.ui.click(`[data-oc-search-session="${hitsID}"] [data-oc-search-more]`);
      await h!.ui.waitFor(
        `document.querySelectorAll('[data-oc-search-session="${hitsID}"] [data-oc-search-hit]').length === 45`,
        { timeoutMs: 10_000 },
      );
      expect(
        await h!.ui.count(`[data-oc-search-session="${hitsID}"] [data-oc-search-more]`),
        "no more button at end",
      ).toBe(0);

      // "This session" restricts to the current session and stays on while open.
      await h!.ui.goto(`/session/${hitsID}`);
      await h!.ui.waitFor(`location.pathname === '/session/${hitsID}'`, { timeoutMs: 15_000 });
      await h!.ui.click('[data-oc-sidebar] [data-oc-find-chat]');
      await h!.ui.waitForSelector("[data-oc-finder-search]", { timeoutMs: 10_000 });
      await h!.ui.fill("[data-oc-finder-search]", "hitsneedle");
      await h!.ui.waitForSelector(`[data-oc-search-session="${hitsID}"]`, { timeoutMs: 20_000 });
      await h!.ui.click("[data-oc-search-this-session]");
      await h!.ui.waitFor(
        `!document.querySelector('[data-oc-search-session="${otherID}"]') && !!document.querySelector('[data-oc-search-session="${hitsID}"]')`,
        { timeoutMs: 15_000 },
      );
      await h!.ui.fill("[data-oc-finder-search]", "hitsneedle row 4");
      await h!.ui.waitFor(`!!document.querySelector('[data-oc-search-session="${hitsID}"]')`, { timeoutMs: 15_000 });
      expect(
        await h!.ui.evaluate(`document.querySelector('[data-oc-search-this-session]').getAttribute('aria-pressed')`),
        "This session remembered while open",
      ).toBe("true");
      await h!.ui.click('[data-oc-chat-finder] button[aria-label="Close"]');

      // Deep transcript: normal search reports truncation; This session reads all pages.
      await h!.ui.goto(`/session/${deepID}`);
      await h!.ui.waitFor(`location.pathname === '/session/${deepID}'`, { timeoutMs: 15_000 });
      await h!.ui.click('[data-oc-sidebar] [data-oc-find-chat]');
      await h!.ui.waitForSelector("[data-oc-finder-search]", { timeoutMs: 10_000 });
      await h!.ui.fill("[data-oc-finder-search]", "needledeep");
      await h!.ui.waitForSelector("[data-oc-search-truncated-global]", { timeoutMs: 25_000 });
      expect(
        await h!.ui.count(`[data-oc-search-session="${deepID}"]`),
        "oldest hit not in normal preview",
      ).toBe(0);
      await h!.ui.click("[data-oc-search-this-session]");
      await h!.ui.waitForSelector(`[data-oc-search-session="${deepID}"] [data-oc-search-hit]`, {
        timeoutMs: 25_000,
      });
      expect(
        await h!.ui.count("[data-oc-search-truncated-global]"),
        "whole transcript search is not truncated",
      ).toBe(0);
      await h!.ui.click('[data-oc-chat-finder] button[aria-label="Close"]');

      // Every session with a match is listed (more than the old 20 cap).
      await h!.ui.goto("/");
      await h!.ui.waitForSelector("[data-oc-sidebar]", { timeoutMs: 20_000 });
      await h!.ui.click('[data-oc-sidebar] [data-oc-find-chat]');
      await h!.ui.waitForSelector("[data-oc-finder-search]", { timeoutMs: 10_000 });
      await h!.ui.fill("[data-oc-finder-search]", "fanoutneedle");
      await h!.ui.waitFor(
        `document.querySelectorAll('[role="dialog"] [data-oc-search-session]').length >= 25`,
        { timeoutMs: 30_000 },
      );
      expect(
        await h!.ui.evaluate<number>(`document.querySelectorAll('[role="dialog"] [data-oc-search-session]').length`),
        "no cap on matching sessions",
      ).toBeGreaterThan(24);
      await h!.ui.screenshot(join(EVIDENCE, "task8-search.png"));
      await h!.ui.click('[data-oc-chat-finder] button[aria-label="Close"]');
    });

    await rep.check("search index invalidates a transcript when session updated changes", async () => {
      const sid = `ses_t8cache${Date.now().toString(36)}0004`;
      const res = await fetch(`${h!.proxy.url}/api/experimental/session/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          info: {
            id: sid,
            projectID: "proj_sidebar_check",
            title: "T8 cache",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            model: { id: "echo", providerID: "stub" },
            time: { created: Date.now(), updated: Date.now() },
            location: { directory: dir },
          },
          messages: [
            { id: "msg_t8cache_user0001", time: { created: Date.now() }, type: "user", text: "cacheneedle alpha" },
          ],
          location: { directory: dir },
        }),
      });
      expect(res.ok, "seed cache session").toBe(true);
      const originalFetch = globalThis.fetch;
      let messageFetches = 0;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (raw.includes(`/api/session/${sid}/message`)) messageFetches++;
        const url = typeof input === "string" && input.startsWith("/") ? `${h!.proxy.url}${input}` : input;
        return originalFetch(url, init);
      }) as typeof fetch;
      try {
        const mod = await import("../../src/lib/searchIndex");
        const first = (await h!.client.getSession(sid)) as unknown as import("../../src/api/types").SessionInfo;
        const firstHits = await mod.searchContent("cacheneedle", [first]);
        expect(firstHits.get(sid)?.length ?? 0, "first search hit").toBe(1);
        expect(messageFetches > 0, "first search fetched transcript").toBe(true);
        messageFetches = 0;
        await mod.searchContent("cacheneedle", [first]);
        expect(messageFetches, "unchanged session served from cache").toBe(0);
        const patch = await fetch(`${h!.proxy.url}/api/session/${sid}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "T8 cache renamed" }),
        });
        expect(patch.status, "rename status").toBe(204);
        const updated = (await h!.client.getSession(sid)) as unknown as import("../../src/api/types").SessionInfo;
        expect(updated.time.updated > first.time.updated, "updated timestamp moved").toBe(true);
        await mod.searchContent("cacheneedle", [updated]);
        expect(messageFetches > 0, "updated session re-indexed").toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    // --- review item 1: recent-session order in palette + Workspaces --------
    await rep.check("palette and Workspaces layout show the most recently updated session first", async () => {
      const dirs = ["order-old", "order-mid", "order-recent"].map((name) => {
        const d = join(h!.paths.root, name);
        mkdirSync(d, { recursive: true });
        return d;
      });
      const now = Date.now();
      const seedOrder = async (id: string, title: string, directory: string, created: number, updated: number) => {
        const res = await fetch(`${h!.proxy.url}/api/experimental/session/import`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            info: {
              id,
              projectID: "proj_sidebar_order",
              title,
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              model: { id: "echo", providerID: "stub" },
              time: { created, updated },
              location: { directory },
            },
            messages: [],
            location: { directory },
          }),
        });
        expect(res.ok, `seed order ${title}`).toBe(true);
      };
      const tag = now.toString(36);
      const oldID = `ses_orderA${tag}001`;
      const midID = `ses_orderB${tag}002`;
      const recentID = `ses_orderR${tag}003`;
      await seedOrder(oldID, "Order old workspace session", dirs[0]!, now + 1, now + 10);
      await seedOrder(midID, "Order mid workspace session", dirs[1]!, now + 2, now + 20);
      await seedOrder(recentID, "Order recent workspace session", dirs[2]!, now + 3, now + 5_000_000);

      await putSharedSetting(h!.proxy.url, "sidebar.layout", "sessions");
      await putSharedSetting(h!.proxy.url, "sidebar.autoSettleDays", 7);
      await h!.ui.goto("/");
      await h!.ui.waitFor(`document.querySelector('[data-oc-sidebar]')?.innerText.includes('Order recent workspace session')`, {
        timeoutMs: 20_000,
      });
      // Palette: most recently updated session is first among session items.
      let paletteOpen = false;
      for (let attempt = 0; attempt < 10 && !paletteOpen; attempt++) {
        await h!.ui.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }))`);
        paletteOpen = await h!.ui
          .waitForSelector('[data-slot="command-item"]', { timeoutMs: 1_000 })
          .then(() => true)
          .catch(() => false);
      }
      expect(paletteOpen, "palette opened").toBe(true);
      const paletteItems = await h!.ui.evaluate<string[]>(
        `Array.from(document.querySelectorAll('[data-slot="command-item"]')).map((el) => el.textContent || '')`,
      );
      const paletteOrder = paletteItems.filter((t) => /Order (old|mid|recent) workspace session/.test(t));
      expect(paletteOrder[0] ?? "", `palette newest session first (items: ${JSON.stringify(paletteItems.slice(-12))})`).toContain(
        "Order recent workspace session",
      );
      await h!.ui.evaluate(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await h!.ui.waitFor(`!document.querySelector('[data-slot="command-dialog"]') && !document.body.innerText.includes('Type a command')`, {
        timeoutMs: 10_000,
      }).catch(() => undefined);

      // Workspaces layout: first session row belongs to the most recent session.
      await putSharedSetting(h!.proxy.url, "sidebar.layout", "workspaces");
      await h!.ui.goto("/");
      await h!.ui.waitForSelector(`[data-oc-workspace]`, { timeoutMs: 20_000 });
      const firstWorkspaceRow = await h!.ui.evaluate<string>(
        `document.querySelector('[data-oc-sidebar] [data-oc-session-row]')?.getAttribute('data-oc-session-id') || ''`,
      );
      expect(firstWorkspaceRow, "Workspaces newest session first").toBe(recentID);
      await putSharedSetting(h!.proxy.url, "sidebar.layout", "sessions");
    });

    // --- review item 2: manifest settings/requires/capabilities reach pages --
    await rep.check("user-installed enabled and paused extensions deliver manifest settings and contract", async () => {
      const extRoot = h!.env.WEBUI_EXTENSION_DIR ?? "";
      if (!extRoot) throw new Error("isolated extension dir unavailable");
      const enabledID = "review2-manifest-enabled";
      const pausedID = "review2-manifest-paused";
      mkdirSync(join(extRoot, enabledID), { recursive: true });
      writeFileSync(
        join(extRoot, enabledID, "manifest.json"),
        JSON.stringify(
          {
            id: enabledID,
            name: "Review2 Manifest Enabled",
            version: "1.0.0",
            description: "User-installed extension with declared settings.",
            settings: [
              { key: "enabled", type: "boolean", title: "Enabled fixture", description: "Boolean fixture", default: true },
              { key: "threshold", type: "number", title: "Threshold fixture", default: 3, min: 1, max: 9 },
            ],
            requires: { api: 3, slots: ["sidebar.header.actions"] },
            capabilities: ["notify"],
          },
          null,
          2,
        ),
      );
      writeFileSync(join(extRoot, enabledID, "index.tsx"), `export const id = ${JSON.stringify(enabledID)};\n`);
      mkdirSync(join(extRoot, pausedID), { recursive: true });
      writeFileSync(
        join(extRoot, pausedID, "manifest.json"),
        JSON.stringify(
          {
            id: pausedID,
            name: "Review2 Manifest Paused",
            version: "1.0.0",
            description: "Paused extension that still declares settings.",
            disabled: true,
            settings: [{ key: "mode", type: "enum", title: "Mode fixture", options: ["fast", "slow"], default: "fast" }],
            requires: { api: 3, targets: ["sidebar.sessionRow"] },
            capabilities: ["notify"],
          },
          null,
          2,
        ),
      );
      {
        const deadline = Date.now() + 20_000;
        let ready = false;
        while (Date.now() < deadline && !ready) {
          const res = await fetch(`${h!.proxy.url}/api/webui/extensions`);
          const json = (await res.json()) as { data?: { id?: string; settings?: unknown }[] };
          ready = [enabledID, pausedID].every((id) => (json.data ?? []).some((e) => e.id === id && Array.isArray(e.settings)));
          if (!ready) await new Promise((r) => setTimeout(r, 250));
        }
        expect(ready, "manifest fields delivered by /api/webui/extensions").toBe(true);
      }
      await h!.ui.goto("/");
      await h!.ui.waitForSelector("[data-oc-sidebar]", { timeoutMs: 20_000 });
      await h!.ui.evaluate(
        `(() => { const b = Array.from(document.querySelectorAll('[data-oc-sidebar] button')).find((x) => x.textContent.trim() === 'Settings'); if (!b) throw new Error('no Settings button'); b.click(); })()`,
      );
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 15_000 });

      await h!.ui.click(`[data-oc-ext-index-row][data-oc-ext-id="${enabledID}"] [data-oc-ext-open]`);
      await h!.ui.waitForSelector(`[data-oc-ext-page][data-oc-ext-id="${enabledID}"]`, { timeoutMs: 10_000 });
      const enabledPage = await h!.ui.evaluate<string>(`document.querySelector('[data-oc-ext-page]').innerText`);
      expect(enabledPage, "enabled page has declared boolean switch").toContain("Enabled fixture");
      expect(enabledPage, "enabled page has declared number field").toContain("Threshold fixture");
      expect(await h!.ui.count('[data-oc-ext-settings] [role="switch"]'), "boolean control rendered").toBe(1);
      expect(await h!.ui.count('[data-oc-ext-settings] input[type="number"]'), "number control rendered").toBe(1);
      expect(enabledPage, "enabled contract shows api").toContain("api v3");
      expect(enabledPage, "enabled contract shows slot").toContain("sidebar.header.actions");
      expect(enabledPage, "enabled capabilities shown").toContain("notify");
      expect(await h!.ui.count("[data-oc-ext-no-settings]"), "enabled page not settings-less").toBe(0);
      await h!.ui.click("[data-oc-ext-back]");
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 10_000 });

      await h!.ui.click(`[data-oc-ext-index-row][data-oc-ext-id="${pausedID}"] [data-oc-ext-open]`);
      await h!.ui.waitForSelector(`[data-oc-ext-page][data-oc-ext-id="${pausedID}"]`, { timeoutMs: 10_000 });
      const pausedPage = await h!.ui.evaluate<string>(`document.querySelector('[data-oc-ext-page]').innerText`);
      expect(await h!.ui.count('[data-oc-ext-page] [data-oc-ext-paused]'), "paused page marked").toBe(1);
      expect(pausedPage, "paused page has declared enum field").toContain("Mode fixture");
      expect(await h!.ui.count('[data-oc-ext-settings] select'), "enum control rendered").toBe(1);
      expect(pausedPage, "paused contract shows target").toContain("sidebar.sessionRow");
      expect(await h!.ui.count("[data-oc-ext-no-settings]"), "paused page not settings-less").toBe(0);
      await h!.ui.click("[data-oc-ext-back]");
      await h!.ui.waitForSelector("[data-oc-ext-index]", { timeoutMs: 10_000 });
      await h!.ui.evaluate(
        `(() => { const btn = Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent.includes('Close')); if (btn) btn.click(); })()`,
      );
      await h!.ui.waitFor(`!document.querySelector('[role="dialog"]')`, { timeoutMs: 10_000 });
    });

    // --- review item 3: update dot + machine badge target --------------------
    await rep.check("More update dot appears for an available update; machine badge renders only when registered", async () => {
      const base = h!.ui.appUrl;
      if (!base) throw new Error("app URL unavailable");
      const machineSession = await h!.client.createSession({
        title: "Review3 machine session",
        location: { directory: dir },
      });
      const machineID = machineSession.id as string;
      const browser = await getSharedBrowser();
      {
        const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
        let updateCheckCalled = false;
        await context.route(/\/api\/webui\/update\/check$/, async (route) => {
          updateCheckCalled = true;
          await route.fulfill({
            json: { current: "3.4.2", latest: "9.9.9", updateAvailable: true, channel: "published" },
          });
        });
        await context.route(/\/api\/session(\?.*)?$/, async (route) => {
          const response = await route.fetch();
          const json = (await response.json()) as { data?: Record<string, unknown>[] };
          if (Array.isArray(json.data)) {
            for (const session of json.data) if (session.id === machineID) session.machine = "laptop-two";
          }
          await route.fulfill({ response, json });
        });
        const page = await context.newPage();
        await page.goto(base);
        await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${machineID}"]`, { timeout: 20_000 });
        expect(await page.locator("[data-oc-footer-more] [data-oc-footer-update-dot]").count(), "update dot on More").toBe(1);
        await page.locator("[data-oc-footer-more]").click();
        await page.waitForSelector("[data-oc-more-update]", { timeout: 10_000 });
        await page.keyboard.press("Escape");
        expect(updateCheckCalled, "stubbed update check hit").toBe(true);

        // Target not registered yet: the row suppresses the machine badge.
        expect(
          await page.locator(`[data-oc-session-row][data-oc-session-id="${machineID}"] [data-oc-test-machine-badge]`).count(),
          "machine badge hidden before target registration",
        ).toBe(0);

        await h!.install(join(import.meta.dir, "fixtures/machine-badge-ext"));
        await page.reload();
        await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${machineID}"]`, { timeout: 20_000 });
        await page.waitForSelector(
          `[data-oc-session-row][data-oc-session-id="${machineID}"] [data-oc-test-machine-badge]`,
          { timeout: 15_000 },
        );
        expect(
          await page.locator(`[data-oc-session-row][data-oc-session-id="${machineID}"] [data-oc-test-machine-badge]`).innerText(),
          "machine badge shows machineID",
        ).toBe("laptop-two");
        await context.close();

        // No update: no dot and no update item in More.
        const quietContext = await browser.newContext({ viewport: { width: 1200, height: 800 } });
        let quietCalled = false;
        await quietContext.route(/\/api\/webui\/update\/check$/, async (route) => {
          quietCalled = true;
          await route.fulfill({
            json: { current: "3.4.2", updateAvailable: false, channel: "published" },
          });
        });
        const quietPage = await quietContext.newPage();
        await quietPage.goto(base);
        await quietPage.waitForSelector("[data-oc-footer-more]", { timeout: 20_000 });
        for (let i = 0; i < 30 && !quietCalled; i++) await quietPage.waitForTimeout(100);
        await quietPage.waitForTimeout(200);
        expect(await quietPage.locator("[data-oc-footer-update-dot]").count(), "no dot when current").toBe(0);
        await quietPage.locator("[data-oc-footer-more]").click();
        await quietPage.waitForSelector('[role="menu"]', { timeout: 10_000 });
        expect(await quietPage.locator("[data-oc-more-update]").count(), "no update menu item when current").toBe(0);
        await quietContext.close();
      }
    });

    // --- review item 4: screenshot review fixes ------------------------------
    await rep.check("phone sidebar targets are at least 40px and narrow footer fits without overlap", async () => {
      const base = h!.ui.appUrl;
      if (!base) throw new Error("app URL unavailable");
      const browser = await getSharedBrowser();
      {
        // Phone drawer at 390: every visible interactive control in the sidebar
        // must offer a >= 40x40 touch target.
        {
          const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
          const page = await context.newPage();
          await page.goto(base);
          await page.waitForSelector('button[title="Open sessions"]', { timeout: 20_000 });
          await page.locator('button[title="Open sessions"]').first().click();
          await page.waitForFunction(
            () => {
              const el = document.querySelector("[data-oc-sidebar]");
              return !!el && el.getBoundingClientRect().left >= 0;
            },
            undefined,
            { timeout: 5_000 },
          );
          await page.waitForSelector("[data-oc-session-row]", { timeout: 15_000 });
          const small = await page.evaluate(() => {
            const els = Array.from(
              document.querySelectorAll(
                '[data-oc-sidebar] button, [data-oc-sidebar] a[href], [data-oc-sidebar] [role="button"]',
              ),
            ) as HTMLElement[];
            const bad: { label: string; w: number; h: number }[] = [];
            for (const el of els) {
              const cs = getComputedStyle(el);
              if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              if (r.width < 39.5 || r.height < 39.5) {
                bad.push({
                  label: el.getAttribute("aria-label") || el.getAttribute("title") || (el.textContent || "").trim().slice(0, 30),
                  w: Math.round(r.width * 10) / 10,
                  h: Math.round(r.height * 10) / 10,
                });
              }
            }
            return bad;
          });
          expect(JSON.stringify(small), "phone touch targets >= 40px").toBe("[]");
          await context.close();
        }
        // Narrow 240px sidebar: footer actions compact without clipping/overlap.
        {
          const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
          const page = await context.newPage();
          await page.goto(base);
          await page.waitForSelector("[data-oc-footer]", { timeout: 20_000 });
          const sep = await page.locator('[role="separator"][aria-label="Resize sidebar"]').boundingBox();
          if (!sep) throw new Error("resize handle missing");
          await page.mouse.move(sep.x + sep.width / 2, sep.y + 120);
          await page.mouse.down();
          await page.mouse.move(240, sep.y + 120, { steps: 5 });
          await page.mouse.up();
          await page.waitForFunction(
            () => {
              const el = document.querySelector("[data-oc-sidebar]");
              return !!el && Math.abs(el.getBoundingClientRect().width - 240) < 1.5;
            },
            undefined,
            { timeout: 5_000 },
          );
          await page.waitForTimeout(100);
          const footer = await page.evaluate(() => {
            const el = document.querySelector("[data-oc-footer]") as HTMLElement;
            const fr = el.getBoundingClientRect();
            const items = Array.from(
              el.querySelectorAll("[data-oc-footer-action], [data-oc-footer-more]"),
            ) as HTMLElement[];
            const rects = items.map((item) => {
              const r = item.getBoundingClientRect();
              return {
                id: item.getAttribute("data-oc-footer-action") || "more",
                left: r.left,
                right: r.right,
                top: r.top,
                bottom: r.bottom,
                label: item.getAttribute("aria-label") || "",
                title: item.getAttribute("title") || "",
              };
            });
            const outside = rects.filter(
              (r) =>
                r.left < fr.left - 0.5 ||
                r.right > fr.right + 0.5 ||
                r.top < fr.top - 0.5 ||
                r.bottom > fr.bottom + 0.5,
            );
            const overlaps: string[] = [];
            for (let i = 0; i < rects.length; i++) {
              for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i]!;
                const b = rects[j]!;
                if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
                  overlaps.push(`${a.id}/${b.id}`);
                }
              }
            }
            const unlabeled = rects.filter((r) => !r.label || !r.title).map((r) => r.id);
            return {
              overflow: el.scrollWidth - el.clientWidth,
              outside,
              overlaps,
              unlabeled,
              count: rects.length,
            };
          });
          expect(footer.count, "footer items found").toBe(4);
          expect(footer.overflow <= 1, `footer horizontal overflow ${footer.overflow}px`).toBe(true);
          expect(JSON.stringify(footer.outside), "footer items inside footer").toBe("[]");
          expect(JSON.stringify(footer.overlaps), "footer items do not overlap").toBe("[]");
          expect(JSON.stringify(footer.unlabeled), "compact footer items labelled").toBe("[]");
            await context.close();
        }
      }
    });

    await rep.check("light-mode secondary text meets contrast and Pinned label is sentence case", async () => {
      const base = h!.ui.appUrl;
      if (!base) throw new Error("app URL unavailable");
      const browser = await getSharedBrowser();
      {
        const sessionListRes = await fetch(`${h!.proxy.url}/api/session`);
        const sessionListJson = (await sessionListRes.json()) as { data?: { id?: string }[] };
        const pinnedID = sessionListJson.data?.find((s) => typeof s.id === "string")?.id ?? "";
        if (!pinnedID) throw new Error("no session available to pin");
        await putSharedSetting(h!.proxy.url, "theme.id", "opencode");
        await putSharedSetting(h!.proxy.url, "theme.mode", "light");
        const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
        await context.addInitScript(
          ([pinID]) => {
            try {
              localStorage.setItem(
                "webui.tabs",
                JSON.stringify({ open: [], closed: [], pins: [pinID], enabled: true }),
              );
            } catch {
              /* ignore */
            }
          },
          [pinnedID] as const,
        );
        const page = await context.newPage();
        await page.goto(base);
        await page.waitForSelector("[data-oc-session-row]", { timeout: 20_000 });
        await page.waitForSelector("[data-oc-footer]", { timeout: 10_000 });
        await page.waitForFunction(
          () => getComputedStyle(document.body).backgroundColor === "rgb(255, 255, 255)",
          undefined,
          { timeout: 20_000 },
        );
        const contrast = async () =>
          page.evaluate(() => {
            const parse = (value: string) => {
              const m = value.match(/rgba?\(([^)]+)\)/);
              if (!m) return null;
              const parts = m[1]!.split(",").map((x) => Number(x.trim()));
              return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
            };
            const lin = (c: number) => {
              const s = c / 255;
              return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            };
            const lum = (c: { r: number; g: number; b: number }) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
            const ratio = (fg: { r: number; g: number; b: number; a: number }, bg: { r: number; g: number; b: number }) => {
              const composed = {
                r: fg.r * fg.a + bg.r * (1 - fg.a),
                g: fg.g * fg.a + bg.g * (1 - fg.a),
                b: fg.b * fg.a + bg.b * (1 - fg.a),
              };
              const l1 = lum(composed);
              const l2 = lum(bg);
              return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            };
            const bg = parse(getComputedStyle(document.body).backgroundColor) ?? { r: 255, g: 255, b: 255, a: 1 };
            const samples = [
              ["folder", document.querySelector("[data-oc-session-folder]")],
              ["time", document.querySelector("[data-oc-session-time]")],
              ["footer", document.querySelector('[data-oc-footer-action="settings"]')],
              ["active label", document.querySelector("[data-oc-section-active] > div")],
            ] as const;
            const out: Record<string, number> = {};
            for (const [name, el] of samples) {
              if (!el) continue;
              const fg = parse(getComputedStyle(el).color);
              if (!fg) continue;
              out[name] = Math.round(ratio(fg, bg) * 100) / 100;
            }
            const pinnedLabel = document.querySelector("[data-oc-session-pins] span");
            return {
              out,
              bodyBg: getComputedStyle(document.body).backgroundColor,
              pinnedText: pinnedLabel?.textContent?.trim() ?? "",
              pinnedTransform: pinnedLabel ? getComputedStyle(pinnedLabel).textTransform : "",
            };
          });
        const sidebar = await contrast();
        expect(sidebar.bodyBg, "light theme applied").toBe("rgb(255, 255, 255)");
        for (const name of ["folder", "time", "footer", "active label"]) {
          expect((sidebar.out[name] ?? 0) >= 4.5, `${name} contrast ${sidebar.out[name]} >= 4.5`).toBe(true);
        }
        expect(sidebar.pinnedText, "Pinned label present").toBe("Pinned");
        expect(sidebar.pinnedTransform, "Pinned label not uppercase").toBe("none");

        // Extension index/page secondary text in light mode.
        await page.evaluate(() => {
          const b = Array.from(document.querySelectorAll("[data-oc-sidebar] button")).find(
            (x) => x.textContent?.trim() === "Settings",
          ) as HTMLButtonElement | undefined;
          b?.click();
        });
        await page.waitForSelector("[data-oc-ext-index]", { timeout: 15_000 });
        const extContrast = await page.evaluate(() => {
          const parse = (value: string) => {
            const m = value.match(/rgba?\(([^)]+)\)/);
            if (!m) return null;
            const parts = m[1]!.split(",").map((x) => Number(x.trim()));
            return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
          };
          const lin = (c: number) => {
            const s = c / 255;
            return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          const lum = (c: { r: number; g: number; b: number }) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
          const cardBg = { r: 245, g: 245, b: 245 };
          const out: Record<string, number> = {};
          for (const [name, sel] of [
            ["ext desc", "[data-oc-ext-desc]"],
            ["ext origin", "[data-oc-ext-origin]"],
          ] as const) {
            const el = document.querySelector(sel);
            if (!el) continue;
            const fg = parse(getComputedStyle(el).color);
            if (!fg) continue;
            const composed = {
              r: fg.r * fg.a + cardBg.r * (1 - fg.a),
              g: fg.g * fg.a + cardBg.g * (1 - fg.a),
              b: fg.b * fg.a + cardBg.b * (1 - fg.a),
            };
            const l1 = lum(composed);
            const l2 = lum(cardBg);
            out[name] = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
          }
          return out;
        });
        for (const name of ["ext desc", "ext origin"]) {
          expect((extContrast[name] ?? 0) >= 4.5, `${name} contrast ${extContrast[name]} >= 4.5`).toBe(true);
        }
        await context.close();
        await putSharedSetting(h!.proxy.url, "theme.mode", "dark");
      }
    });

    // --- review item 5: real-run Active order --------------------------------
    await rep.check("Active order stays stable while agents stream and survives reload + second browser", async () => {
      const base = h!.ui.appUrl;
      if (!base) throw new Error("app URL unavailable");
      const browser = await getSharedBrowser();
      const runDir = join(h!.paths.root, `run-order-${Date.now().toString(36)}`);
      mkdirSync(runDir, { recursive: true });
      const a = await h!.client.createSession({ title: "Run order A", location: { directory: runDir } });
      const aID = a.id as string;
      await new Promise((r) => setTimeout(r, 30));
      const b = await h!.client.createSession({ title: "Run order B", location: { directory: runDir } });
      const bID = b.id as string;
      const sidebarIds = (page: import("playwright-core").Page) =>
        page.evaluate<string[]>(
          `Array.from(document.querySelectorAll('[data-oc-session-row][data-oc-session-depth="0"]')).map((el) => el.getAttribute('data-oc-session-id') || '')`,
        );
      const same = (got: string[], want: string[]) => JSON.stringify(got) === JSON.stringify(want);
      try {
        const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
        const page = await context.newPage();
        await page.goto(base);
        await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${bID}"]`, { timeout: 20_000 });
        await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${aID}"]`, { timeout: 10_000 });
        const fresh = await sidebarIds(page);
        expect(fresh.indexOf(bID) >= 0 && fresh.indexOf(bID) < fresh.indexOf(aID), "newer session B above A").toBe(true);

        // A new user message brings A to the top while its agent streams.
        await h!.client.prompt(aID, "real run on A");
        await page.waitForSelector(
          `[data-oc-session-row][data-oc-session-id="${aID}"] [data-oc-session-run-state="running"]`,
          { timeout: 20_000 },
        );
        await page.waitForFunction(
          (id) =>
            (document.querySelector('[data-oc-session-row][data-oc-session-depth="0"]'))?.getAttribute("data-oc-session-id") === id,
          aID,
          { timeout: 10_000 },
        );
        const aTop = await sidebarIds(page);
        expect(aTop[0], "A at top after new user message").toBe(aID);
        const aSamples: string[][] = [];
        for (let i = 0; i < 6; i++) {
          await page.waitForTimeout(300);
          aSamples.push(await sidebarIds(page));
        }
        expect(aSamples.every((sample) => same(sample, aTop)), "full Active order stable while A streams").toBe(true);
        expect(
          await page.locator(`[data-oc-session-row][data-oc-session-id="${aID}"] [data-oc-session-run-state="running"]`).count(),
          "A still streaming",
        ).toBe(1);

        // A new user message on B lifts B above A while A still streams.
        await h!.client.prompt(bID, "real run on B");
        await page.waitForSelector(
          `[data-oc-session-row][data-oc-session-id="${bID}"] [data-oc-session-run-state="running"]`,
          { timeout: 20_000 },
        );
        await page.waitForFunction(
          (id) =>
            (document.querySelector('[data-oc-session-row][data-oc-session-depth="0"]'))?.getAttribute("data-oc-session-id") === id,
          bID,
          { timeout: 10_000 },
        );
        const bothTop = await sidebarIds(page);
        expect(bothTop[0], "B at top after new user message").toBe(bID);
        expect(bothTop.indexOf(bID) < bothTop.indexOf(aID), "B above A").toBe(true);
        const bothSamples: string[][] = [];
        for (let i = 0; i < 5; i++) {
          await page.waitForTimeout(300);
          bothSamples.push(await sidebarIds(page));
        }
        expect(bothSamples.every((sample) => same(sample, bothTop)), "full Active order stable while both stream").toBe(true);
        expect(
          await page.locator(`[data-oc-session-row][data-oc-session-id="${bID}"] [data-oc-session-run-state="running"]`).count(),
          "B still streaming",
        ).toBe(1);

        // Reload: the same order comes back from the server list.
        await page.reload();
        await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${bID}"]`, { timeout: 20_000 });
        await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${aID}"]`, { timeout: 10_000 });
        await page.waitForTimeout(300);
        const reloaded = await sidebarIds(page);
        expect(JSON.stringify(reloaded), "same Active order after reload").toBe(JSON.stringify(bothTop));

        // A second browser sees the same order.
        const context2 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
        const page2 = await context2.newPage();
        await page2.goto(base);
        await page2.waitForSelector(`[data-oc-session-row][data-oc-session-id="${bID}"]`, { timeout: 20_000 });
        await page2.waitForSelector(`[data-oc-session-row][data-oc-session-id="${aID}"]`, { timeout: 10_000 });
        await page2.waitForTimeout(300);
        const secondBrowser = await sidebarIds(page2);
        expect(JSON.stringify(secondBrowser), "same Active order in second browser").toBe(JSON.stringify(bothTop));
        await context2.close();
        await context.close();
      } finally {
        await h!.client.interrupt(aID).catch(() => undefined);
        await h!.client.interrupt(bID).catch(() => undefined);
      }
    });
  }
} finally {
  await closeSharedBrowser().catch(() => undefined);
  await h?.stop();
}

process.exit(rep.print("sidebar check"));
