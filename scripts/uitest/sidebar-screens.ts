#!/usr/bin/env bun
/**
 * Captures design-evidence screenshots of the new sidebar and extension
 * settings pages into /tmp/opencode/evidence/sidebar.
 *
 *   bun run scripts/uitest/sidebar-screens.ts
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { start } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/sidebar";
mkdirSync(EVIDENCE, { recursive: true });

const h = await start({
  artifactsDir: join(EVIDENCE, "screens-artifacts"),
});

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
  const active2 = await seed("Refactor session search", dirs[0]!, now + 80_000, [
    "Seach needs a this-session toggle.",
    "Added progressive results and whole-transcript scope.",
  ]);
  const active3 = await seed("Fix auth redirect bug", dirs[1]!, now + 70_000, [
    "Login redirects to the wrong route.",
    "Patched the redirect target.",
  ]);
  const pinnedID = await seed("Release checklist", dirs[2]!, now + 60_000, [
    "Run the release gates and tag.",
    "All gates are green.",
  ]);
  const active4 = await seed("Extension settings review", dirs[3]!, now + 50_000, [
    "Split the extension cards into index + page.",
    "Looks much cleaner now.",
  ]);
  await seed(
    "Inspect transcript cache",
    dirs[0]!,
    now + 45_000,
    ["Check cache invalidation.", "Invalidation lands on updated changes."],
    active1,
  );
  const settledA = await seed("Audit telemetry payload", dirs[1]!, now - 9 * 86400_000, ["Old work."]);
  const settledB = await seed("Clean up old docs", dirs[2]!, now - 10 * 86400_000, ["Old docs."]);

  // Explicitly settle two sessions through the shared flags route.
  await fetch(`${h.proxy.url}/api/webui/session-flags`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      flags: {
        [settledA]: { settledAt: now },
        [settledB]: { settledAt: now },
      },
    }),
  });

  await h.ui.goto("/");
  const appUrl = h.ui.appUrl;
  if (!appUrl) throw new Error("app URL unavailable");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
  });

  const shots: string[] = [];
  const newContext = async (width: number, height: number, mode: "dark" | "light") => {
    const context = await browser.newContext({ viewport: { width, height } });
    await context.addInitScript(
      ([pinned, themeMode]) => {
        try {
          localStorage.setItem("webui.theme.mode", themeMode as string);
          localStorage.setItem("webui.theme", "opencode");
          localStorage.setItem(
            "webui.tabs",
            JSON.stringify({ open: [], closed: [], pins: [pinned as string], enabled: true }),
          );
        } catch {
          /* ignore */
        }
      },
      [pinnedID, mode] as const,
    );
    return context;
  };

  for (const mode of ["dark", "light"] as const) {
    // Desktop
    {
      const context = await newContext(1200, 800, mode);
      const page = await context.newPage();
      await page.goto(`${appUrl}/session/${active1}`);
      await page.waitForSelector(`[data-oc-session-row][data-oc-session-id="${active2}"]`, { timeout: 25_000 });
      await page.waitForTimeout(500);
      const path = join(EVIDENCE, `sidebar-desktop-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
      await context.close();
    }
    // Narrow (240px)
    {
      const context = await newContext(1000, 800, mode);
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
      await page.waitForTimeout(300);
      const path = join(EVIDENCE, `sidebar-narrow-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
      await context.close();
    }
    // Collapsed rail (56px)
    {
      const context = await newContext(1000, 800, mode);
      const page = await context.newPage();
      await page.goto(`${appUrl}/session/${active1}`);
      await page.waitForSelector("[data-oc-sidebar]", { timeout: 25_000 });
      await page.locator('[data-oc-sidebar] button[title="Collapse sidebar"]').click();
      await page.waitForSelector("[data-oc-collapsed-rail]", { timeout: 5_000 });
      await page.waitForTimeout(300);
      const path = join(EVIDENCE, `sidebar-collapsed-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
      await context.close();
    }
    // Phone drawer (390px)
    {
      const context = await newContext(390, 800, mode);
      const page = await context.newPage();
      await page.goto(`${appUrl}/`);
      await page.waitForSelector('button[title="Open sessions"]', { timeout: 25_000 });
      await page.locator('button[title="Open sessions"]').first().click();
      await page.waitForFunction(() => {
        const el = document.querySelector("[data-oc-sidebar]");
        return !!el && el.getBoundingClientRect().left >= 0;
      });
      await page.waitForTimeout(400);
      const path = join(EVIDENCE, `sidebar-phone-${mode}.png`);
      await page.screenshot({ path });
      shots.push(path);
      await context.close();
    }
  }

  // The extension fixture supplies the index/page detail target; install it
  // only after the sidebar captures so its test buttons don't appear there.
  await h.install(join(import.meta.dir, "fixtures/sidebar-header-ext"));
  for (const mode of ["dark", "light"] as const) {
    // Extensions index + page
    {
      const context = await newContext(1200, 800, mode);
      const page = await context.newPage();
      await page.goto(appUrl);
      await page.waitForSelector("[data-oc-sidebar]", { timeout: 25_000 });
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
  void active3;
  void active4;
} finally {
  await h.stop();
}
