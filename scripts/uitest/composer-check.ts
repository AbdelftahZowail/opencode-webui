#!/usr/bin/env bun
/**
 * Composer behaviour checks — one rendered browser check per task. Runs an
 * isolated engine/proxy/browser (testkit) and asserts on the real DOM.
 *
 * Filter during development: COMPOSER_CHECK=task1 bun scripts/uitest/composer-check.ts
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/composer/checks";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
const only = process.env.COMPOSER_CHECK ?? "";
const want = (name: string) => !only || name.includes(only);

let h: TestkitHandle | null = null;
let browser: any = null;

const GATE_INIT = `(() => {
  window.__gate = { posts: [] };
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    if (method === "POST" || method === "DELETE") {
      window.__gate.posts.push({ method, url, body: String((init && init.body) || "") });
    }
    if (method === "POST" && /\\/api\\/session\\/[^/]+\\/prompt$/.test(url)) {
      let parsed = {};
      try { parsed = JSON.parse(String((init && init.body) || "{}")); } catch {}
      const sid = (url.match(/\\/session\\/([^/]+)\\/prompt/) || [])[1] || "";
      const payload = { text: parsed.text ?? "" };
      return new Response(JSON.stringify({ data: {
        id: "msg_gate_" + Date.now(), sessionID: sid, timeCreated: Date.now(),
        type: "user", payload, delivery: parsed.delivery ?? "steer",
      }}), { status: 200, headers: { "content-type": "application/json" } });
    }
    return orig.call(this, input, init);
  };
})();`;

async function newSession(title: string) {
  return String((await h!.client.createSession({ title, location: { directory: h!.paths.cwd } }) as { id: string }).id);
}

async function openPage(ctx: any, path: string) {
  const page = await ctx.newPage();
  await page.goto(`${h!.ui.appUrl}${path}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
  return page;
}

try {
  if (!want("task1")) {
    // Still start lazily below if any check requested.
  }
  h = await start({
    mockModel: { turns: [[{ text: "OK", chunkSize: 4, chunkDelayMs: 2 }]] } as never,
    artifactsDir: EVIDENCE,
  });
  if (!h.browser.available || !h.browser.chromium) throw new Error(h.browser.reason ?? "no browser");
  await h.ui.start();
  const launcher = h.browser.chromium as unknown as { launch(opts: Record<string, unknown>): Promise<any> };
  browser = await launcher.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
  });

  // ---- Task 1: skills fill on pick, run on second Enter with trailing text; [text] marker ----
  if (want("task1")) {
    const sid = await newSession("task1");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    const skills = await h.client.json<{ data: Array<{ id: string; name: string }> }>("/api/skill");
    const report = skills.data.find((s) => s.id === "report") ?? skills.data[0]!;
    await page.fill("[data-oc-composer-input]", "/skills");
    await page.locator('[data-slot="command-item"]', { hasText: "/skills" }).first().click();
    await page.waitForSelector(`[data-oc-composer-skill="${report.id}"]`, { timeout: 10000 });
    await page.click(`[data-oc-composer-skill="${report.id}"]`);
    await sleep(250);
    const afterPick = await page.evaluate(`(() => ({
      text: document.querySelector("[data-oc-composer-input]").value,
      posts: window.__gate.posts.map((p) => p.url),
    }))()`) as { text: string; posts: string[] };
    await page.type("[data-oc-composer-input]", "TRAILING_ARGS");
    await page.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => {
      const posts = await page.evaluate(`window.__gate.posts.filter((p) => /\\/prompt$/.test(p.url)).length`) as number;
      return posts > 0;
    }, { timeoutMs: 8000, intervalMs: 50, label: "skill prompt posted" });
    const sent = await page.evaluate(`(() => window.__gate.posts.find((p) => /\\/prompt$/.test(p.url)))()`) as { url: string; body: string };
    const sentBody = JSON.parse(sent.body) as { text: string; skills?: Array<{ id: string }> };
    await page.fill("[data-oc-composer-input]", "/cd");
    await sleep(200);
    const cdRow = await page.evaluate(`(() => {
      const items = Array.from(document.querySelectorAll('[data-slot="command-item"]'));
      const item = items.find((i) => i.textContent && i.textContent.includes("/cd"));
      return item ? { text: item.textContent || "", marker: !!item.querySelector("[data-oc-slash-text]") } : null;
    })()`) as { text: string; marker: boolean } | null;
    await page.fill("[data-oc-composer-input]", "/new");
    await sleep(200);
    const newRow = await page.evaluate(`(() => {
      const items = Array.from(document.querySelectorAll('[data-slot="command-item"]'));
      const item = items.find((i) => i.textContent && i.textContent.trim().startsWith("/new"));
      return item ? { text: item.textContent || "", marker: !!item.querySelector("[data-oc-slash-text]") } : null;
    })()`) as { text: string; marker: boolean } | null;
    await page.screenshot({ path: join(EVIDENCE, "task1-skill.png") }).catch(() => {});
    await rep.check("task1: skill pick fills /name, second Enter sends skill+trailing text, slash [text] marker", async () => {
      expect(afterPick.text, "picked skill fills composer").toBe(`/${report.name} `);
      expect(afterPick.posts.some((u) => /\/skill$/.test(u)), "pick does not activate skill immediately").toBe(false);
      expect(sentBody.text, "trailing text delivered").toBe("TRAILING_ARGS");
      expect(sentBody.skills?.[0]?.id, "skill attachment delivered").toBe(report.id);
      expect(cdRow?.marker, `cd row shows [text] marker (${JSON.stringify(cdRow)})`).toBe(true);
      expect(newRow?.marker, `new row has no [text] marker (${JSON.stringify(newRow)})`).toBe(false);
    });
    await ctx.close();
  }

  await browser.close();
  browser = null;
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("composer-check");
  try { if (browser) await browser.close(); } catch {}
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
