#!/usr/bin/env bun
/**
 * Captures design-evidence screenshots of the new sidebar and extension
 * settings pages into /tmp/opencode/evidence/sidebar.
 *
 *   bun run scripts/uitest/sidebar-screens.ts
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { putSharedSetting, start } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/sidebar";
mkdirSync(EVIDENCE, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const h = await start({
  artifactsDir: join(EVIDENCE, "screens-artifacts"),
  mockModel: {
    chunkSize: 16,
    chunkDelayMs: 100,
    turns: [
      [{ text: "streaming output line ".repeat(400) }],
      [{ tool: { name: "shell", args: { command: "echo WAITING_FOR_PERMISSION" } } }],
    ],
  },
});

async function waitForPermission(id: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const body = await h.client.json<{ data?: unknown[] }>(`/api/session/${id}/permission`);
    if (Array.isArray(body.data) && body.data.length > 0) return;
    await sleep(150);
  }
  throw new Error("waiting-for-you permission request never appeared");
}

try {
  // Seed representative sessions in a few workspaces.
  const dirs = ["web-dashboard", "api-server", "docs", "mobile-app"].map((name) => {
    const d = join(h.paths.root, "projects", name);
    mkdirSync(d, { recursive: true });
    return d;
  });
  const now = Date.now();
  let n = 0;
  const seed = async (title: string, dir: string, updated: number, texts: string[], parentID?: string) => {
    const id = `ses_shot${String(++n).padStart(4, "0")}${Math.random().toString(36).slice(2, 8)}`;
    const res = await fetch(`${h.proxy.url}/api/experimental/session/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        info: {
          id,
          ...(parentID ? { parentID } : {}),
          projectID: "proj_sidebar_screens",
          title,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          model: { id: "echo", providerID: "stub" },
          time: { created: updated, updated },
          location: { directory: dir },
        },
        messages: texts.map((text, i) => ({
          id: `msg_shot${String(n).padStart(4, "0")}${String(i).padStart(5, "0")}`,
          time: { created: updated + i },
          type: i % 2 === 0 ? "user" : "assistant",
          ...(i % 2 === 0
            ? { text }
            : {
                agent: "build",
                model: { id: "echo", providerID: "stub" },
                content: [{ type: "text", text }],
              }),
        })),
        location: { directory: dir },
      }),
    });
    if (!res.ok) throw new Error(`seed failed: ${res.status} ${await res.text()}`);
    return id;
  };

  const active1 = await seed("Polish sidebar design", dirs[0]!, now + 90_000, [
    "Let's simplify the sidebar sections.",
    "Pinned, Active and Settled are in place now.",
  ]);
  const unseenID = await seed("Review deployment notes", dirs[2]!, now + 80_000, [
    "Check the release notes before tagging.",
    "Deployment notes are ready for review.",
  ]);
  const longTitleID = await seed(
    "Investigate intermittent gateway retry failures across the workspace",
    dirs[1]!,
    now + 70_000,
    ["Why do retries fail intermittently?", "Tracing the gateway backoff path."],
  );
  const pinnedID = await seed("Release checklist", dirs[2]!, now + 60_000, [
    "Run the release gates and tag.",
    "All gates are green.",
  ]);
  const refactorID = await seed("Refactor session search", dirs[0]!, now + 50_000, [
    "Search needs a this-session toggle.",
    "Added progressive results and whole-transcript scope.",
  ]);
  const settledA = await seed("Audit telemetry payload", dirs[1]!, now - 9 * 86400_000, ["Old work."]);
  const settledB = await seed("Clean up old docs", dirs[2]!, now - 10 * 86400_000, ["Old docs."]);

  // Explicitly settle two sessions through the shared flags route. The engine
  // normalizes imported timestamps, so stamp in the near future.
  const stamp = Date.now() + 60_000;
  await fetch(`${h.proxy.url}/api/webui/session-flags`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      flags: {
        [settledA]: { settledAt: stamp },
        [settledB]: { settledAt: stamp },
      },
    }),
  });

  // Running session (mock model streaming turn 0).
  const runningSession = await h.client.createSession({
    title: "Deploy preview build",
    location: { directory: dirs[0] },
  });
  const runningID = runningSession.id as string;
  // Waiting-for-you session (mock model tool call turn 1 asks for permission).
  const waitingSession = await h.client.createSession({
    title: "Approve production credential rotation",
    location: { directory: dirs[1] },
  });
  const waitingID = waitingSession.id as string;
  const permissionPatch = await h.client.request(`/api/session/${waitingID}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissions: [{ action: "shell", resource: "*", effect: "ask" }] }),
  });
  if (![200, 204].includes(permissionPatch.status)) {
    throw new Error(`permission rules PATCH failed: ${permissionPatch.status}`);
  }

  // Unseen: mark every session read except the target, with the baseline
  // already recorded so baselineOpened() leaves the target badge on.
  const sessions = await h.client.listSessions(100);
  const opened: Record<string, number> = {};
  const openedAt = Date.now() + 120_000;
  for (const s of sessions) {
    const id = typeof s.id === "string" ? s.id : "";
    if (id && id !== unseenID) opened[id] = openedAt;
  }

  await h.ui.start();
  const appUrl = h.ui.appUrl;
  if (!appUrl) throw new Error("app URL unavailable");
  // Theme is a shared setting now: set it through the item API, never via a
  // localStorage mirror (the server snapshot wins on boot).
  await putSharedSetting(h.proxy.url, "theme.id", "opencode");
  await putSharedSetting(h.proxy.url, "theme.mode", "dark");
  const setSharedTheme = (mode: "dark" | "light") => putSharedSetting(h.proxy.url, "theme.mode", mode);
  const waitForTheme = (page: import("playwright-core").Page, mode: "dark" | "light") =>
    page.waitForFunction(
      (dark) => document.documentElement.classList.contains("dark") === dark,
      mode === "dark",
      { timeout: 20_000 },
    );
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
  });

  const shots: string[] = [];
  const newContext = async (width: number, height: number) => {
    const context = await browser.newContext({ viewport: { width, height } });
    await context.addInitScript(
      ([pinned, readState]) => {
        try {
          localStorage.setItem(
            "webui.tabs",
            JSON.stringify({ open: [], closed: [], pins: [pinned as string], enabled: true }),
          );
          localStorage.setItem(
            "webui.sessionActivity",
            JSON.stringify({ opened: readState as Record<string, number>, baselined: Date.now() }),
          );
        } catch {
          /* ignore */
        }
      },
      [pinnedID, opened] as const,
    );
    return context;
  };

  // Open every sidebar page BEFORE starting the runs: the waiting-for-you
  // permission arrives as an SSE event, and these pages must be listening.
  type SidebarPageSet = {
    desktop: import("playwright-core").Page;
    narrow: import("playwright-core").Page;
    collapsed: import("playwright-core").Page;
    phone: import("playwright-core").Page;
    hover: import("playwright-core").Page;
    contexts: import("playwright-core").BrowserContext[];
  };
  const pages = {} as Record<"dark" | "light", SidebarPageSet>;
  for (const mode of ["dark", "light"] as const) {
    const entry = { contexts: [] as import("playwright-core").BrowserContext[] } as unknown as SidebarPageSet;
    // Desktop base + states.
    {
      const context = await newContext(1200, 800);
      entry.contexts.push(context);
      const page = await context.newPage();
      await page.goto(`${appUrl}/session/${active1}`);
      await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${active1}"]`, { timeout: 25_000 });
      entry.desktop = page;
    }
    // Narrow (240px)
    {
      const context = await newContext(1000, 800);
      entry.contexts.push(context);
      const page = await context.newPage();
      await page.goto(`${appUrl}/session/${active1}`);
      await page.waitForSelector("[data-oc-sidebar]", { timeout: 25_000 });
      const sep = await page.locator('[role="separator"][aria-label="Resize sidebar"]').boundingBox();
      if (sep) {
        await page.mouse.move(sep.x + sep.width / 2, sep.y + 120);
        await page.mouse.down();
        await page.mouse.move(240, sep.y + 120, { steps: 5 });
        await page.mouse.up();
        await page.waitForFunction(() => {
          const el = document.querySelector("[data-oc-sidebar]");
          return !!el && Math.abs(el.getBoundingClientRect().width - 240) < 1.5;
        });
      }
      entry.narrow = page;
    }
    // Collapsed rail (56px)
    {
      const context = await newContext(1000, 800);
      entry.contexts.push(context);
      const page = await context.newPage();
      await page.goto(`${appUrl}/session/${active1}`);
      await page.waitForSelector("[data-oc-sidebar]", { timeout: 25_000 });
      entry.collapsed = page;
    }
    // Phone drawer (390px) base + states.
    {
      const context = await newContext(390, 800);
      entry.contexts.push(context);
      const page = await context.newPage();
      await page.goto(`${appUrl}/`);
      await page.waitForSelector('button[title="Open sessions"]', { timeout: 25_000 });
      await page.locator('button[title="Open sessions"]').first().click();
      await page.waitForFunction(() => {
        const el = document.querySelector("[data-oc-sidebar]");
        return !!el && el.getBoundingClientRect().left >= 0;
      });
      entry.phone = page;
    }
    // Desktop hover state.
    {
      const context = await newContext(1200, 800);
      entry.contexts.push(context);
      const page = await context.newPage();
      await page.goto(`${appUrl}/session/${active1}`);
      await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${refactorID}"]`, { timeout: 25_000 });
      entry.hover = page;
    }
    pages[mode] = entry;
  }

  // Start the real run and the tool call that waits for permission.
  await h.client.prompt(runningID, "Start the preview build");
  {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (h.mockModel?.requests().some((r) => !r.auxiliary)) break;
      await sleep(100);
    }
    if (!h.mockModel?.requests().some((r) => !r.auxiliary)) {
      throw new Error("running session never reached the mock model");
    }
  }
  await h.client.prompt(waitingID, "Rotate the production credentials");
  await waitForPermission(waitingID);

  const waitStates = async (page: import("playwright-core").Page, mode: "dark" | "light") => {
    await waitForTheme(page, mode);
    await page.waitForSelector(
      `[data-oc-session-row][data-oc-session-id="${runningID}"] [data-oc-session-run-state="running"]`,
      { timeout: 25_000 },
    );
    await page.waitForSelector(
      `[data-oc-session-row][data-oc-session-id="${waitingID}"] [data-oc-session-waiting="true"]`,
      { timeout: 25_000 },
    );
    await page.waitForSelector(
      `[data-oc-session-row][data-oc-session-id="${unseenID}"] [data-oc-session-unseen="true"]`,
      { timeout: 25_000 },
    );
    await page.waitForSelector(
      `[data-oc-session-row][data-oc-session-id="${longTitleID}"]`,
      { timeout: 10_000 },
    );
    await page.waitForFunction(
      `document.querySelector('[data-oc-settled-count]')?.textContent === '2'`,
      undefined,
      { timeout: 15_000 },
    );
  };

  for (const mode of ["dark", "light"] as const) {
    if (mode === "light") await setSharedTheme("light");
    const entry = pages[mode];
    // Desktop base + states (settled-open).
    {
      const page = entry.desktop;
      await waitStates(page, mode);
      await page.waitForTimeout(500);
      const path = join(EVIDENCE, `sidebar-desktop-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);

      await page.click("[data-oc-settled-toggle]");
      await page.waitForSelector("[data-oc-settled-list]", { timeout: 10_000 });
      await page.waitForTimeout(250);
      const statePath = join(EVIDENCE, `sidebar-states-desktop-${mode}.png`);
      await page.screenshot({ path: statePath });
      shots.push(statePath);
    }
    // Narrow (240px)
    {
      const page = entry.narrow;
      await waitStates(page, mode);
      await page.waitForTimeout(300);
      const path = join(EVIDENCE, `sidebar-narrow-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
    }
    // Collapsed rail (56px)
    {
      const page = entry.collapsed;
      await waitStates(page, mode);
      await page.locator('[data-oc-sidebar] button[title="Collapse sidebar"]').click();
      await page.waitForSelector("[data-oc-collapsed-rail]", { timeout: 5_000 });
      await page.waitForTimeout(300);
      const path = join(EVIDENCE, `sidebar-collapsed-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
    }
    // Phone drawer (390px) base + states (settled-open).
    {
      const page = entry.phone;
      await waitStates(page, mode);
      await page.waitForTimeout(400);
      const path = join(EVIDENCE, `sidebar-phone-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);

      await page.click("[data-oc-settled-toggle]");
      await page.waitForSelector("[data-oc-settled-list]", { timeout: 10_000 });
      await page.waitForTimeout(250);
      const statePath = join(EVIDENCE, `sidebar-states-phone-${mode}.png`);
      await page.screenshot({ path: statePath });
      shots.push(statePath);
    }
    // Desktop hover state: action buttons replace the time on the title line.
    {
      const page = entry.hover;
      await waitStates(page, mode);
      const row = page.locator(`[data-oc-session-row][data-oc-session-id="${refactorID}"]`);
      await row.hover();
      await page.waitForSelector(
        `[data-oc-session-row][data-oc-session-id="${refactorID}"] [data-oc-session-settle]`,
        { state: "visible", timeout: 5_000 },
      );
      await page.waitForTimeout(200);
      const path = join(EVIDENCE, `sidebar-hover-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
    }
    for (const context of entry.contexts) await context.close();
  }

  // The extension fixture supplies the index/page detail target; install it
  // only after the sidebar captures so its test buttons don't appear there.
  await h.install(join(import.meta.dir, "fixtures/sidebar-header-ext"));
  for (const mode of ["dark", "light"] as const) {
    await setSharedTheme(mode);
    // Extensions index + page
    {
      const context = await newContext(1200, 800);
      const page = await context.newPage();
      await page.goto(appUrl);
      await page.waitForSelector("[data-oc-sidebar]", { timeout: 25_000 });
      await waitForTheme(page, mode);
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll("[data-oc-sidebar] button")).find(
          (x) => x.textContent?.trim() === "Settings",
        ) as HTMLButtonElement | undefined;
        b?.click();
      });
      await page.waitForSelector("[data-oc-ext-index]", { timeout: 15_000 });
      await page.waitForTimeout(300);
      const indexPath = join(EVIDENCE, `extensions-index-${mode}.png`);
      await page.screenshot({ path: indexPath });
      shots.push(indexPath);
      await page
        .locator('[data-oc-ext-index-row][data-oc-ext-id="sidebar-header-ext"] [data-oc-ext-open]')
        .click();
      await page.waitForSelector('[data-oc-ext-page][data-oc-ext-id="sidebar-header-ext"]', { timeout: 10_000 });
      await page.waitForTimeout(300);
      const pagePath = join(EVIDENCE, `extensions-page-${mode}.png`);
      await page.screenshot({ path: pagePath });
      shots.push(pagePath);
      await context.close();
    }
  }

  await browser.close();
  writeFileSync(join(EVIDENCE, "screens.txt"), shots.join("\n") + "\n");
  console.log(`saved ${shots.length} screenshots:\n${shots.join("\n")}`);
} finally {
  await h.stop();
}
