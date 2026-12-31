#!/usr/bin/env bun
/**
 * Composer behaviour checks — one rendered browser check per task. Runs an
 * isolated engine/proxy/browser (testkit) and asserts on the real DOM.
 *
 * Filter during development: COMPOSER_CHECK=task1 bun scripts/uitest/composer-check.ts
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/composer/checks";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
const only = process.env.COMPOSER_CHECK ?? "";
const want = (name: string) => !only || name.includes(only);

let h: TestkitHandle | null = null;
let browser: any = null;

const GATE_INIT = `(() => {
  window.__gate = { posts: [], gets: [], delayCommandGet: 0, btwDelay: 0, failBtw: false, passthroughPrompt: false, promptDelayMs: 0 };
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
    if (method === "POST" || method === "DELETE") {
      window.__gate.posts.push({ method, url, body: String((init && init.body) || "") });
    }
    if (method === "GET" && /\\/api\\/(command|agent|model|skill|reference|mcp)/.test(url)) {
      window.__gate.gets.push(url);
      if (window.__gate.delayCommandGet > 0 && /\\/api\\/command/.test(url)) {
        await new Promise((r) => setTimeout(r, window.__gate.delayCommandGet));
      }
    }
    if (method === "POST" && /\\/api\\/session\\/[^/]+\\/generate$/.test(url)) {
      window.__gate.posts.push({ method, url, body: String((init && init.body) || "") });
      if (window.__gate.btwDelay > 0) await new Promise((r) => setTimeout(r, window.__gate.btwDelay));
      if (window.__gate.failBtw) {
        window.__gate.failBtw = false;
        return new Response(JSON.stringify({ message: "btw boom" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ data: { text: "**BTW_ANSWER_42**" } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && /\\/api\\/session\\/[^/]+\\/prompt$/.test(url)) {
      if (window.__gate.promptDelayMs > 0) {
        await new Promise((r) => setTimeout(r, window.__gate.promptDelayMs));
      }
      if (window.__gate.passthroughPrompt) return orig.call(this, input, init);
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
    // Lowered upload cap for the edge-case check (instead of a real 300 MB file).
    env: { WEBUI_UPLOAD_MAX_BYTES: String(32 * 1024) },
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

  // ---- Task 2: shared stale-while-revalidate catalog cache ----
  if (want("task2")) {
    const sid = await newSession("task2");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    const getCount = async (re: string) =>
      (await page.evaluate(`window.__gate.gets.filter((u) => new RegExp(${JSON.stringify(re)}).test(u)).length`)) as number;
    await waitFor(async () => (await getCount("/api/command")) >= 1 && (await getCount("/api/model")) >= 1 && (await getCount("/api/agent")) >= 1, {
      timeoutMs: 10000, intervalMs: 50, label: "eager catalogs loaded",
    });
    // Engine startup emits catalog/config events that legitimately refetch
    // catalogs; let them settle so the throttle assertions below only measure
    // refreshes triggered by the menu/focus/event steps of this check.
    let lastTotal = (await page.evaluate(`window.__gate.gets.length`)) as number;
    let quietSince = Date.now();
    while (Date.now() - quietSince < 1000) {
      await sleep(100);
      const total = (await page.evaluate(`window.__gate.gets.length`)) as number;
      if (total !== lastTotal) {
        lastTotal = total;
        quietSince = Date.now();
      }
    }
    const skillLoadedAtStart = await getCount("/api/skill");
    await page.evaluate(`(() => { window.__gate.gets = []; return true; })()`);
    const commandBase = await getCount("/api/command");
    await page.fill("[data-oc-composer-input]", "/");
    await page.waitForSelector('[data-slot="command-item"]', { timeout: 8000 });
    await sleep(300);
    const commandAfterQuickOpen = await getCount("/api/command");
    await sleep(5100);
    await page.fill("[data-oc-composer-input]", "");
    await sleep(120);
    await page.fill("[data-oc-composer-input]", "/");
    await waitFor(async () => (await getCount("/api/command")) > commandAfterQuickOpen, {
      timeoutMs: 5000, intervalMs: 50, label: "command catalog refetched on reopen after 5s",
    });
    const commandAfterReopen = await getCount("/api/command");
    await page.fill("[data-oc-composer-input]", "");
    // Focus/event refreshes obey the same 5 s throttle as menu opens.
    await sleep(5100);
    await page.evaluate(`(() => { window.__gate.delayCommandGet = 900; window.dispatchEvent(new Event("focus")); return true; })()`);
    await page.fill("[data-oc-composer-input]", "/");
    await page.waitForSelector('[data-slot="command-item"]', { timeout: 3000 });
    const cachedVisible = await page.evaluate(`Array.from(document.querySelectorAll('[data-slot="command-item"]')).some((el) => (el.textContent || "").includes("/agents"))`);
    await waitFor(async () => (await getCount("/api/command")) > commandAfterReopen, {
      timeoutMs: 5000, intervalMs: 50, label: "focus refetch started",
    });
    await sleep(1000);
    const commandAfterFocus = await getCount("/api/command");
    await page.evaluate(`(() => { window.__gate.delayCommandGet = 0; return true; })()`);
    await sleep(5100);
    await page.evaluate(`(async () => {
      const m = await import("/src/store.ts");
      m.handleEvent({ id: "evt_catalog_check_" + Date.now(), created: Date.now(), type: "command.updated", data: {} });
      return true;
    })()`);
    await waitFor(async () => (await getCount("/api/command")) > commandAfterFocus, {
      timeoutMs: 5000, intervalMs: 50, label: "command.updated event refetched catalog",
    });
    const commandAfterEvent = await getCount("/api/command");
    await page.fill("[data-oc-composer-input]", "");
    await page.screenshot({ path: join(EVIDENCE, "task2-catalog.png") }).catch(() => {});
    await rep.check("task2: catalogs are cached, throttled 5s on menu open, refetched on focus and engine event", async () => {
      expect(skillLoadedAtStart, "large skill catalog stays lazy until needed").toBe(0);
      expect(commandAfterQuickOpen, "menu open inside 5s uses cache").toBe(commandBase);
      expect(commandAfterReopen, "menu open after 5s refetches").toBeGreaterThan(commandAfterQuickOpen);
      expect(cachedVisible, "cached rows show immediately while refresh is in flight").toBe(true);
      expect(commandAfterFocus, "window focus refetches").toBeGreaterThan(commandAfterReopen);
      expect(commandAfterEvent, "catalog event refetches").toBeGreaterThan(commandAfterFocus);
    });
    await ctx.close();
  }

  // ---- Task 3: /btw answer card + slash command parity ----
  if (want("task3")) {
    const sid = await newSession("task3");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    const messageCount = async () =>
      (await page.locator("[data-oc-message]").count());
    const beforeCount = await messageCount();
    await page.evaluate(`(() => { window.__gate.btwDelay = 350; return true; })()`);
    await page.fill("[data-oc-composer-input]", "/btw WHAT IS 2+2");
    await page.press("[data-oc-composer-input]", "Enter");
    await page.waitForSelector("[data-oc-btw-card]", { timeout: 5000 });
    const loadingVisible = await page.evaluate(`document.body.innerText.includes("Thinking")`);
    await page.waitForSelector("[data-oc-btw-answer]", { timeout: 5000 });
    const answerText = await page.locator("[data-oc-btw-answer]").innerText();
    const answerHtml = await page.locator("[data-oc-btw-answer]").innerHTML();
    const btwReq = await page.evaluate(`(() => window.__gate.posts.find((p) => p.url.endsWith("/generate")))()`) as { body: string };
    const afterCount = await messageCount();
    const promptPosts = await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length`) as number;
    // Error state
    await page.evaluate(`(() => { window.__gate.failBtw = true; return true; })()`);
    await page.fill("[data-oc-composer-input]", "/btw FAIL ONCE");
    await page.press("[data-oc-composer-input]", "Enter");
    await page.waitForSelector("[data-oc-btw-error]", { timeout: 5000 });
    const errorText = await page.locator("[data-oc-btw-error]").innerText();
    // Dismiss
    await page.click("[data-oc-btw-close]");
    const cardGone = (await page.locator("[data-oc-btw-card]").count()) === 0;
    // A few newly-added slash actions must be present and registered.
    await page.fill("[data-oc-composer-input]", "/mcps");
    await sleep(150);
    const mcpsRow = await page.evaluate(`Array.from(document.querySelectorAll('[data-slot="command-item"]')).some((el) => (el.textContent || "").includes("/mcps"))`);
    await page.fill("[data-oc-composer-input]", "/find");
    await sleep(150);
    const findRow = await page.evaluate(`Array.from(document.querySelectorAll('[data-slot="command-item"]')).some((el) => (el.textContent || "").includes("/find"))`);
    await page.fill("[data-oc-composer-input]", "");
    await page.screenshot({ path: join(EVIDENCE, "task3-btw.png") }).catch(() => {});
    await rep.check("task3: /btw shows a dismissible markdown answer card with loading/error and never touches the transcript", async () => {
      expect(loadingVisible, "loading state visible while generating").toBe(true);
      expect(answerText.includes("BTW_ANSWER_42"), `answer rendered=${answerText}`).toBe(true);
      expect(answerHtml.includes("<strong>"), "answer rendered as markdown").toBe(true);
      const reqBody = JSON.parse(btwReq.body) as { prompt: string };
      expect(reqBody.prompt.includes("WHAT IS 2+2"), "question sent to generate route").toBe(true);
      expect(promptPosts, "btw never posts a prompt").toBe(0);
      expect(afterCount, "transcript message count unchanged").toBe(beforeCount);
      expect(errorText.includes("btw boom"), `error state shown=${errorText}`).toBe(true);
      expect(cardGone, "card dismisses").toBe(true);
      expect(mcpsRow, "/mcps slash action registered").toBe(true);
      expect(findRow, "/find slash action registered").toBe(true);
    });
    await ctx.close();
  }

  // ---- Task 4: long paste blocks + collapsed sent messages + expanded slash args ----
  if (want("task4")) {
    const linesA = Array.from({ length: 12 }, (_, i) => `A-line-${i}`).join("\n");
    const linesB = Array.from({ length: 12 }, (_, i) => `B-line-${i}`).join("\n");
    const pasteInto = async (page: any, text: string) => {
      await page.evaluate((t: string) => {
        const el = document.querySelector("[data-oc-composer-input]") as HTMLTextAreaElement;
        const dt = new DataTransfer();
        dt.setData("text/plain", t);
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
        el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
        return true;
      }, text);
      await sleep(150);
    };
    const pasteState = async (page: any) =>
      (await page.evaluate(`(() => ({
        value: document.querySelector("[data-oc-composer-input]").value,
        chips: Array.from(document.querySelectorAll("[data-oc-composer-paste] button[title='Click to expand into the composer']")).map((b) => b.textContent || ""),
        previews: Array.from(document.querySelectorAll("[data-oc-composer-paste-preview]")).map((s) => s.textContent || ""),
      }))()`)) as { value: string; chips: string[]; previews: string[] };

    const sid = await newSession("task4-labels");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    await pasteInto(page, linesA);
    await waitFor(async () => (await pasteState(page)).chips.length === 1, { timeoutMs: 5000, intervalMs: 40, label: "first paste collapsed" });
    const first = await pasteState(page);
    await pasteInto(page, linesA);
    await waitFor(async () => (await pasteState(page)).value.includes("A-line-11"), { timeoutMs: 5000, intervalMs: 40, label: "identical paste expands block" });
    const expandedState = await pasteState(page);
    await page.fill("[data-oc-composer-input]", "");
    await sleep(120);
    await pasteInto(page, linesA);
    await pasteInto(page, linesB);
    await waitFor(async () => (await pasteState(page)).chips.length === 2, { timeoutMs: 5000, intervalMs: 40, label: "two pastes collapsed" });
    const two = await pasteState(page);
    await page.screenshot({ path: join(EVIDENCE, "task4-pastes.png") }).catch(() => {});
    await rep.check("task4: same paste expands, same line counts get unique placeholders, chips preview text", async () => {
      expect(first.value, "first placeholder").toBe("[Pasted ~12 lines]");
      expect(first.chips[0], "first chip label").toContain("~12 lines");
      expect(first.previews[0], `chip preview=${JSON.stringify(first.previews)}`).toContain("A-line-0");
      expect(first.previews[0]).toContain("A-line-1");
      expect(expandedState.chips.length, "same paste did not add a second block").toBe(0);
      expect(expandedState.value.includes("A-line-0") && expandedState.value.includes("A-line-11"), "same paste expanded its text").toBe(true);
      expect(two.chips[0], `first of two=${JSON.stringify(two.chips)}`).toContain("~12 lines");
      expect(two.chips[1], `second of two=${JSON.stringify(two.chips)}`).toContain("#2 ~12 lines");
      expect(two.value, "placeholders unique in buffer").toContain("[Pasted #2 ~12 lines]");
    });
    await ctx.close();

    const sid2 = await newSession("task4-send");
    const ctx2 = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx2.addInitScript(GATE_INIT);
    const page2 = await openPage(ctx2, `/session/${sid2}`);
    await page2.evaluate(`(() => { window.__gate.passthroughPrompt = true; return true; })()`);
    await pasteInto(page2, linesA);
    await page2.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => {
      const n = await page2.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length`) as number;
      return n >= 1;
    }, { timeoutMs: 10000, intervalMs: 50, label: "collapsed paste prompt sent" });
    await sleep(500);
    const userMsg = await page2.evaluate(`(() => {
      const el = document.querySelector('[data-oc-message-type="user"]');
      if (!el) return null;
      return {
        text: el.textContent || "",
        hasPreview: !!el.querySelector("[data-oc-message-preview]"),
        toggle: el.querySelector("[data-oc-message-collapse-toggle]")?.textContent || "",
        full: !!el.querySelector("[data-oc-message-full-text]"),
      };
    })()`) as { text: string; hasPreview: boolean; toggle: string; full: boolean } | null;
    // Expand the sent message.
    await page2.locator("[data-oc-message-collapse-toggle]").first().click();
    const expandedMsg = await page2.evaluate(`(() => {
      const el = document.querySelector('[data-oc-message-type="user"]');
      return { toggle: el?.querySelector("[data-oc-message-collapse-toggle]")?.textContent || "", text: el?.textContent || "" };
    })()`) as { toggle: string; text: string };
    await page2.locator("[data-oc-message-collapse-toggle]").first().click();
    // Send the same text expanded directly.
    await page2.fill("[data-oc-composer-input]", linesA);
    await page2.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => {
      const n = await page2.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length`) as number;
      return n >= 2;
    }, { timeoutMs: 10000, intervalMs: 50, label: "expanded prompt sent" });
    const promptBodies = await page2.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).map((p) => p.body)`) as string[];
    // Slash command arguments from a collapsed paste must be expanded too.
    await page2.fill("[data-oc-composer-input]", "/btw ");
    await pasteInto(page2, linesB);
    await page2.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => {
      const n = await page2.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/generate")).length`) as number;
      return n >= 1;
    }, { timeoutMs: 8000, intervalMs: 50, label: "btw collapsed paste sent" });
    const btwBody = await page2.evaluate(`window.__gate.posts.find((p) => p.url.endsWith("/generate")).body`) as string;
    await page2.screenshot({ path: join(EVIDENCE, "task4-sent.png") }).catch(() => {});
    await rep.check("task4: sent long user messages collapse with preview, payload bytes identical to expanded text, slash args expand", async () => {
      expect(userMsg?.hasPreview, "long sent user message rendered collapsed preview").toBe(true);
      expect(userMsg?.toggle, "Show more control shown").toBe("Show more");
      expect(userMsg?.full, "full text present in DOM").toBe(true);
      expect(userMsg?.text.includes("A-line-11"), "full text in DOM model").toBe(true);
      expect(expandedMsg.toggle, "Show less after expanding").toBe("Show less");
      expect(promptBodies.length, "two prompts sent").toBe(2);
      expect(promptBodies[0], "collapsed paste expands to identical payload bytes as expanded text").toBe(promptBodies[1]);
      expect(btwBody.includes("B-line-11"), `slash args expanded=${btwBody.slice(0, 200)}`).toBe(true);
    });
    await ctx2.close();
  }

  // ---- Task 5: paste-anywhere handoff compacts like a direct paste ----
  if (want("task5")) {
    const sid = await newSession("task5");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    const text = Array.from({ length: 14 }, (_, i) => `handoff-line-${i}-xxxxxxxx`).join("\n");
    await page.evaluate((t: string) => {
      const input = document.querySelector("[data-oc-composer-input]") as HTMLTextAreaElement;
      input.blur();
      const dt = new DataTransfer();
      dt.setData("text/plain", t);
      document.body.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }),
      );
      return true;
    }, text);
    await waitFor(async () => {
      const state = await page.evaluate(`(() => ({
        value: document.querySelector("[data-oc-composer-input]").value,
        chips: document.querySelectorAll("[data-oc-composer-paste]").length,
      }))()`) as { value: string; chips: number };
      return state.chips === 1;
    }, { timeoutMs: 5000, intervalMs: 40, label: "handoff paste collapsed into block" });
    const state = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      chips: document.querySelectorAll("[data-oc-composer-paste]").length,
    }))()`) as { value: string; chips: number };
    await page.screenshot({ path: join(EVIDENCE, "task5-handoff.png") }).catch(() => {});
    await rep.check("task5: paste without composer focus goes through the composer paste path and collapses", async () => {
      expect(state.value, "placeholder inserted").toBe("[Pasted ~14 lines]");
      expect(state.value.includes("handoff-line-13"), "raw long paste not inserted").toBe(false);
      expect(state.chips, "paste chip shown").toBe(1);
    });
    await ctx.close();
  }

  // ---- Task 6: editing / undo restores message images and files ----
  if (want("task6")) {
    const sid = await newSession("task6");
    writeFileSync(join(h.paths.cwd, "note.txt"), "NOTE_CONTENT\n");
    const promptRes = await fetch(`${h.proxy.url}/api/session/${sid}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "EDITABLE_MSG",
        files: [
          { uri: `data:image/png;base64,${PNG.toString("base64")}`, name: "pic.png" },
          { uri: `file://${encodeURI(join(h.paths.cwd, "note.txt"))}`, name: "note.txt" },
        ],
      }),
    });
    if (!promptRes.ok) throw new Error(`task6 seed prompt failed: ${promptRes.status} ${await promptRes.text()}`);
    await waitFor(async () => {
      const msgs = await h!.client.messages(sid);
      return msgs.some((m: any) => m.type === "user" && m.text === "EDITABLE_MSG");
    }, { timeoutMs: 10000, intervalMs: 100, label: "seeded user message" });
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    await page.evaluate(`(() => { window.__gate.passthroughPrompt = true; return true; })()`);
    await waitFor(async () => (await page.locator('[data-oc-message-type="user"]').count()) > 0, {
      timeoutMs: 10000, intervalMs: 100, label: "user message rendered",
    });
    const row = page.locator('[data-oc-message-type="user"]').first();
    await row.hover();
    await page.locator('button[title="Edit from here"]').first().click();
    await waitFor(async () => {
      const st = await page.evaluate(`(() => ({
        value: document.querySelector("[data-oc-composer-input]").value,
        img: !!document.querySelector('[data-oc-composer-attachments] img[alt="pic.png"]'),
        removeImg: !!document.querySelector('[data-oc-composer-attachments] button[title="Remove attachment"]'),
        picked: Array.from(document.querySelectorAll("[data-oc-composer-picked-item]")).map((e) => e.textContent || ""),
      }))()`) as { value: string; img: boolean; removeImg: boolean; picked: string[] };
      return st.img && st.picked.some((p) => p.includes("note.txt"));
    }, { timeoutMs: 10000, intervalMs: 50, label: "edit restored files into composer" });
    const restored = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      img: !!document.querySelector('[data-oc-composer-attachments] img[alt="pic.png"]'),
      removeImg: !!document.querySelector('[data-oc-composer-attachments] button[title="Remove attachment"]'),
      picked: Array.from(document.querySelectorAll("[data-oc-composer-picked-item]")).map((e) => e.textContent || ""),
    }))()`) as { value: string; img: boolean; removeImg: boolean; picked: string[] };
    await page.fill("[data-oc-composer-input]", "EDITABLE_MSG EDITED");
    await page.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => {
      const n = await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length`) as number;
      return n >= 1;
    }, { timeoutMs: 12000, intervalMs: 50, label: "edited prompt sent" });
    const editedBody = await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).map((p) => p.body)`);
    const edited = JSON.parse((editedBody as string[])[0]!) as { text: string; files?: Array<{ uri: string; name?: string }> };
    // /undo restores the last message's text and files again.
    await page.fill("[data-oc-composer-input]", "/undo");
    await page.locator('[data-slot="command-item"]', { hasText: "/undo" }).first().click();
    await waitFor(async () => {
      const st = await page.evaluate(`(() => ({
        value: document.querySelector("[data-oc-composer-input]").value,
        img: !!document.querySelector('[data-oc-composer-attachments] img[alt="pic.png"]'),
        picked: Array.from(document.querySelectorAll("[data-oc-composer-picked-item]")).map((e) => e.textContent || ""),
      }))()`) as { value: string; img: boolean; picked: string[] };
      return st.value.includes("EDITABLE_MSG EDITED") && st.img && st.picked.some((p) => p.includes("note.txt"));
    }, { timeoutMs: 12000, intervalMs: 50, label: "undo restored files into composer" });
    const undone = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      img: !!document.querySelector('[data-oc-composer-attachments] img[alt="pic.png"]'),
      picked: Array.from(document.querySelectorAll("[data-oc-composer-picked-item]")).map((e) => e.textContent || ""),
    }))()`) as { value: string; img: boolean; picked: string[] };
    await page.screenshot({ path: join(EVIDENCE, "task6-edit-undo.png") }).catch(() => {});
    await rep.check("task6: editing/undo restores image attachments and file chips and sends them", async () => {
      expect(restored.value, "restored text").toBe("EDITABLE_MSG");
      expect(restored.img && restored.removeImg, "image restored as removable attachment").toBe(true);
      expect(restored.picked.some((p) => p.includes("note.txt")), "other file restored as chip").toBe(true);
      expect(edited.text, "edited text sent").toBe("EDITABLE_MSG EDITED");
      const files = edited.files ?? [];
      expect(files.some((f) => f.name === "pic.png" && f.uri.startsWith("data:image/png;base64,")), "image sent with edit").toBe(true);
      expect(files.some((f) => f.name === "note.txt" && f.uri.startsWith("file://")), "other file sent with edit").toBe(true);
      expect(undone.img && undone.picked.some((p) => p.includes("note.txt")), "/undo restores image and file").toBe(true);
    });
    await ctx.close();
  }

  // ---- Task 7: phone soft keyboard Enter inserts a newline, button sends ----
  if (want("task7")) {
    const sid = await newSession("task7");
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 840 },
      hasTouch: true,
      isMobile: true,
    });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    const media = await page.evaluate(`(() => ({
      coarse: matchMedia("(pointer: coarse)").matches,
      fine: matchMedia("(pointer: fine)").matches,
      anyFine: matchMedia("(any-pointer: fine)").matches,
      hint: document.querySelector("[data-oc-composer-input]").getAttribute("enterkeyhint"),
    }))()`) as { coarse: boolean; fine: boolean; anyFine: boolean; hint: string | null };
    await page.fill("[data-oc-composer-input]", "LINE1");
    await page.locator("[data-oc-composer-input]").focus();
    await page.evaluate(`(() => {
      const el = document.querySelector("[data-oc-composer-input]");
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "", keyCode: 229, bubbles: true, cancelable: true }));
      // Android-style 229 is ignored as composition/soft Enter (no send, no synthetic newline).
      return true;
    })()`);
    await sleep(150);
    await page.evaluate(`(() => {
      const el = document.querySelector("[data-oc-composer-input]");
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(200);
    const afterSoftEnter = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      prompts: window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length,
    }))()`) as { value: string; prompts: number };
    await page.type("[data-oc-composer-input]", "LINE2");
    await page.click("[data-oc-composer-send]");
    await waitFor(async () => {
      const n = await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length`) as number;
      return n >= 1;
    }, { timeoutMs: 8000, intervalMs: 50, label: "phone send button posted prompt" });
    const sentBodies = await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).map((p) => p.body)`) as string[];
    const firstSent = JSON.parse(sentBodies[0]!) as { text: string };
    // iOS-style soft Enter carries a real code but is still not hardware proof.
    await page.fill("[data-oc-composer-input]", "IOS_SOFT_ENTER");
    await page.locator("[data-oc-composer-input]").focus();
    await page.evaluate(`(() => {
      const el = document.querySelector("[data-oc-composer-input]");
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(200);
    const afterIosSoftEnter = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      prompts: window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length,
    }))()`) as { value: string; prompts: number };
    // A key soft keyboards never send (arrow) proves a hardware keyboard;
    // Enter then sends again on the phone.
    await page.fill("[data-oc-composer-input]", "HARDWARE_SEND");
    await page.locator("[data-oc-composer-input]").focus();
    await page.evaluate(`(() => {
      const el = document.querySelector("[data-oc-composer-input]");
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await waitFor(async () => {
      const n = await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).length`) as number;
      return n >= 2;
    }, { timeoutMs: 8000, intervalMs: 50, label: "hardware Enter on phone sends" });
    const secondSent = JSON.parse(
      (await page.evaluate(`window.__gate.posts.filter((p) => p.url.endsWith("/prompt")).map((p) => p.body)`))[1]!,
    ) as { text: string };
    await page.screenshot({ path: join(EVIDENCE, "task7-phone.png") }).catch(() => {});
    await rep.check("task7: phone soft Enter inserts newline, Enter keyhint set, send button sends, hardware proof then Enter sends", async () => {
      expect(media.coarse, "phone context matches coarse pointer").toBe(true);
      expect(media.fine || media.anyFine, "phone context has no fine pointer").toBe(false);
      expect(media.hint, "enterkeyhint").toBe("enter");
      expect(afterSoftEnter.value, "soft Enter inserted newline").toBe("LINE1\n");
      expect(afterSoftEnter.prompts, "soft Enter did not send").toBe(0);
      expect(firstSent.text, "send button sent both lines").toBe("LINE1\nLINE2");
      expect(afterIosSoftEnter.value, "iOS-code Enter inserted newline").toBe("IOS_SOFT_ENTER\n");
      expect(afterIosSoftEnter.prompts, "iOS-code Enter did not send").toBe(1);
      expect(secondSent.text, "hardware proof then Enter sent").toBe("HARDWARE_SEND");
    });
    await ctx.close();
  }

  // ---- Task 8a: paste/drop/attach any file (text inline, others upload) ----
  if (want("task8a")) {
    const sid = await newSession("task8a");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    // Text file paste -> collapsed paste block named after the file.
    await page.evaluate(() => {
      const el = document.querySelector("[data-oc-composer-input]") as HTMLTextAreaElement;
      const dt = new DataTransfer();
      dt.items.add(new File(["text-line-1\ntext-line-2\ntext-line-3\n"], "notes.txt", { type: "text/plain" }));
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      return true;
    });
    await waitFor(async () => (await page.locator("[data-oc-composer-paste]").count()) === 1, {
      timeoutMs: 5000, intervalMs: 40, label: "text file became paste block",
    });
    const textFileState = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      chip: document.querySelector("[data-oc-composer-paste] button[title]")?.textContent || "",
      preview: document.querySelector("[data-oc-composer-paste-preview]")?.textContent || "",
    }))()`) as { value: string; chip: string; preview: string };
    // Binary file paste -> real upload landing on disk + automatic mention.
    const bytes = Array.from({ length: 64 }, (_, i) => i + 1);
    await page.evaluate((arr: number[]) => {
      const el = document.querySelector("[data-oc-composer-input]") as HTMLTextAreaElement;
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(arr)], "data.bin", { type: "application/octet-stream" }));
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      return true;
    }, bytes);
    await waitFor(async () => (await page.locator('[data-oc-composer-upload][data-status="done"]').count()) === 1, {
      timeoutMs: 10000, intervalMs: 50, label: "binary paste uploaded",
    });
    const uploadState = await page.evaluate(`(() => ({
      value: document.querySelector("[data-oc-composer-input]").value,
      path: document.querySelector("[data-oc-composer-upload]")?.textContent || "",
      picked: Array.from(document.querySelectorAll("[data-oc-composer-picked-item]")).map((e) => e.textContent || ""),
    }))()`) as { value: string; path: string; picked: string[] };
    const uploadPath = join(h.paths.state, "opencode-webui", "uploads", sid, "data.bin");
    const disk = await Bun.file(uploadPath).bytes().catch(() => null);
    const diskMatches = !!disk && disk.length === bytes.length && bytes.every((b, i) => disk[i] === b);
    const mode = await Bun.spawnSync(["stat", "-c", "%a", uploadPath]).stdout.toString().trim();
    // Paperclip accepts any file type (not only images).
    await page.locator('input[type="file"]').setInputFiles({
      name: "attach.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([9, 8, 7, 6]),
    });
    await waitFor(async () => (await page.locator('[data-oc-composer-upload][data-status="done"]').count()) === 2, {
      timeoutMs: 10000, intervalMs: 50, label: "paperclip file uploaded",
    });
    const attachPath = join(h.paths.state, "opencode-webui", "uploads", sid, "attach.bin");
    const attachExists = await Bun.file(attachPath).exists();
    await page.screenshot({ path: join(EVIDENCE, "task8a-files.png") }).catch(() => {});
    await rep.check("task8a: text files inline as named paste blocks, other files upload to disk and are mentioned", async () => {
      expect(textFileState.value, "text file placeholder").toContain("notes.txt");
      expect(textFileState.chip, "paste chip label includes file name").toContain("notes.txt");
      expect(textFileState.preview, "paste preview shows text line").toContain("text-line-1");
      expect(uploadState.value.includes(`@${uploadPath}`), `mention inserted=${uploadState.value}`).toBe(true);
      expect(uploadState.picked.some((p) => p.includes(uploadPath)), "mention chip present").toBe(true);
      expect(diskMatches, `uploaded file bytes on disk at ${uploadPath}`).toBe(true);
      expect(mode, "uploaded file mode 0600").toBe("600");
      expect(attachExists, "paperclip accepts non-image file").toBe(true);
    });
    await ctx.close();
  }

  // ---- Task 8b: uploads UX (progress, wait on send, error/retry, remove deletes) ----
  if (want("task8b")) {
    const sid = await newSession("task8b");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    let uploadPosts = 0;
    await ctx.route(/\/api\/webui\/uploads/, async (route: any) => {
      const req = route.request();
      if (req.method() !== "POST") return route.continue();
      uploadPosts += 1;
      if (uploadPosts === 1) {
        await sleep(1200);
        return route.continue();
      }
      if (uploadPosts === 2) {
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "simulated upload failure" }),
        });
      }
      return route.continue();
    });
    const page = await openPage(ctx, `/session/${sid}`);
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: "delayed.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(24 * 1024, 3),
    });
    await page.fill("[data-oc-composer-input]", "SENT_DURING_UPLOAD");
    await page.press("[data-oc-composer-input]", "Enter");
    await sleep(350);
    const mid = (await page.evaluate(`(() => ({
      status: document.querySelector("[data-oc-composer-upload]")?.getAttribute("data-status"),
      prompts: window.__gate.posts.filter((p) => /\\/prompt$/.test(p.url)).length,
    }))()`)) as { status: string | null; prompts: number };
    await waitFor(async () => {
      const n = (await page.evaluate(`window.__gate.posts.filter((p) => /\\/prompt$/.test(p.url)).length`)) as number;
      return n >= 1;
    }, { timeoutMs: 10000, intervalMs: 50, label: "send resumed after upload" });
    await waitFor(async () => (await page.locator('[data-oc-composer-upload][data-status="done"]').count()) === 1, {
      timeoutMs: 5000, intervalMs: 40, label: "first upload done",
    });
    const doneState = (await page.evaluate(`(() => {
      const chip = document.querySelector("[data-oc-composer-upload]");
      return {
        text: chip?.textContent || "",
        path: chip?.querySelector("[data-oc-upload-path]")?.textContent || "",
      };
    })()`)) as { text: string; path: string };
    const promptBody = JSON.parse(
      (await page.evaluate(`window.__gate.posts.find((p) => /\\/prompt$/.test(p.url)).body`)) as string,
    ) as { text: string; files?: Array<{ uri: string; name?: string }> };
    const delayedPath = join(h.paths.state, "opencode-webui", "uploads", sid, "delayed.bin");
    const delayedExists = await Bun.file(delayedPath).exists();
    // Error + retry.
    await fileInput.setInputFiles({
      name: "retry.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([5, 4, 3, 2, 1]),
    });
    await waitFor(async () => (await page.locator('[data-oc-composer-upload][data-status="error"]').count()) === 1, {
      timeoutMs: 8000, intervalMs: 40, label: "second upload errored",
    });
    const errorState = (await page.evaluate(`(() => {
      const chip = document.querySelector('[data-oc-composer-upload][data-status="error"]');
      return {
        text: chip?.textContent || "",
        retry: !!chip?.querySelector("[data-oc-upload-retry]"),
      };
    })()`)) as { text: string; retry: boolean };
    await page.locator('[data-oc-composer-upload][data-status="error"] [data-oc-upload-retry]').click();
    await waitFor(async () => (await page.locator('[data-oc-composer-upload][data-status="done"]').count()) === 2, {
      timeoutMs: 8000, intervalMs: 40, label: "retry finished",
    });
    const retryPath = join(h.paths.state, "opencode-webui", "uploads", sid, "retry.bin");
    const retryExists = await Bun.file(retryPath).exists();
    const retryMentioned = (await page.evaluate(
      `(document.querySelector("[data-oc-composer-input]").value || "").includes(${JSON.stringify(`@${retryPath}`)})`,
    )) as boolean;
    await page.screenshot({ path: join(EVIDENCE, "task8b-uploads.png") }).catch(() => {});
    // Remove the first upload: deletes its file from disk and drops the chip.
    await page.locator("[data-oc-composer-upload]").first().locator("[data-oc-upload-remove]").click();
    await waitFor(async () => !(await Bun.file(delayedPath).exists()), {
      timeoutMs: 5000, intervalMs: 50, label: "removed upload deleted from disk",
    });
    const afterRemove = (await page.evaluate(`(() => ({
      chips: document.querySelectorAll("[data-oc-composer-upload]").length,
      value: document.querySelector("[data-oc-composer-input]").value,
    }))()`)) as { chips: number; value: string };
    await rep.check("task8b: uploads show progress/path, send waits for upload, retry recovers, remove deletes, uploads persist after send", async () => {
      expect(mid.status, "uploading while send pressed").toBe("uploading");
      expect(mid.prompts, "prompt waited for upload").toBe(0);
      expect(promptBody.text.includes(`@${delayedPath}`), `sent prompt mentions landed path=${promptBody.text}`).toBe(true);
      expect(
        (promptBody.files ?? []).some((f) => f.uri === `file://${encodeURI(delayedPath)}`),
        "sent files include uploaded path",
      ).toBe(true);
      expect(doneState.path, "chip shows landed path").toBe(delayedPath);
      expect(doneState.text.includes("delayed.bin"), "chip shows name").toBe(true);
      expect(delayedExists, "upload stays on disk after send").toBe(true);
      expect(
        errorState.retry && errorState.text.includes("simulated upload failure"),
        "error chip shows message and retry",
      ).toBe(true);
      expect(retryExists && retryMentioned, "retry uploaded and mentioned").toBe(true);
      expect(afterRemove.chips, "removed chip gone while sent upload chip stays").toBe(1);
      expect(!afterRemove.value.includes(delayedPath), "removed path dropped from mention text").toBe(true);
    });
    await ctx.close();
  }

  // ---- Task 8 upload edge cases ----
  if (want("task8edge")) {
    const sid = await newSession("task8edge");
    const uploadDir = join(h.paths.state, "opencode-webui", "uploads", sid);
    const uploadsRoot = join(h.paths.state, "opencode-webui", "uploads");
    const ctxEdge = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctxEdge.addInitScript(GATE_INIT);
    const page = await openPage(ctxEdge, `/session/${sid}`);
    const fileInput = page.locator('input[type="file"]');
    const chipState = async () =>
      (await page.evaluate(`(() => Array.from(document.querySelectorAll("[data-oc-composer-upload]")).map((el) => ({
        name: el.querySelector("[data-oc-upload-name]")?.textContent || "",
        status: el.getAttribute("data-status") || "",
        path: el.querySelector("[data-oc-upload-path]")?.textContent || "",
        error: el.querySelector("[data-oc-upload-error]")?.textContent || "",
      })))()`)) as Array<{ name: string; status: string; path: string; error: string }>;
    const waitDone = async (n: number) =>
      waitFor(async () => {
        const chips = await chipState();
        return chips.filter((c) => c.status === "done").length >= n;
      }, { timeoutMs: 10000, intervalMs: 50, label: `upload chips done=${n}` });
    // Same filename uploaded twice gets collision-safe distinct names.
    await fileInput.setInputFiles({
      name: "same.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([1, 2, 3]),
    });
    await waitDone(1);
    await fileInput.setInputFiles({
      name: "same.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([9, 9]),
    });
    await waitDone(2);
    const dupChips = await chipState();
    const dupPaths = dupChips.filter((c) => c.name === "same.bin").map((c) => c.path).sort();
    const dupA = dupPaths[0] ? new Uint8Array(await Bun.file(dupPaths[0]).bytes().catch(() => new ArrayBuffer(0))) : new Uint8Array();
    const dupB = dupPaths[1] ? new Uint8Array(await Bun.file(dupPaths[1]).bytes().catch(() => new ArrayBuffer(0))) : new Uint8Array();
    const dupBytesOk =
      dupPaths.length === 2 &&
      dupA.length === 2 && dupA[0] === 9 && dupA[1] === 9 &&
      dupB.length === 3 && dupB[0] === 1 && dupB[1] === 2 && dupB[2] === 3;
    // Spaces, Arabic, emoji, zero-byte files.
    await fileInput.setInputFiles([
      { name: "my file.bin", mimeType: "application/octet-stream", buffer: Buffer.from("SPACE") },
      { name: "ملف.bin", mimeType: "application/octet-stream", buffer: Buffer.from("ARABIC") },
      { name: "📄.bin", mimeType: "application/octet-stream", buffer: Buffer.from("EMOJI") },
      { name: "zero.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(0) },
    ]);
    await waitDone(6);
    const specialChips = await chipState();
    const findChip = (name: string) => specialChips.find((c) => c.name === name);
    const spacePath = findChip("my file.bin")?.path ?? "";
    const arabicPath = findChip("ملف.bin")?.path ?? "";
    const emojiPath = findChip("📄.bin")?.path ?? "";
    const zeroPath = findChip("zero.bin")?.path ?? "";
    const specialOk =
      spacePath === join(uploadDir, "my file.bin") &&
      arabicPath === join(uploadDir, "ملف.bin") &&
      emojiPath === join(uploadDir, "📄.bin") &&
      zeroPath === join(uploadDir, "zero.bin") &&
      (await Bun.file(spacePath).text().catch(() => "")) === "SPACE" &&
      (await Bun.file(arabicPath).text().catch(() => "")) === "ARABIC" &&
      (await Bun.file(emojiPath).text().catch(() => "")) === "EMOJI" &&
      (await Bun.file(zeroPath).exists().catch(() => false)) &&
      (await Bun.file(zeroPath).size === 0);
    // Traversal-shaped filename stays inside the session upload directory.
    const trav = (await page.evaluate(`(async () => {
      const res = await fetch("/api/webui/uploads?name=" + encodeURIComponent("../evil-r2.bin") + "&session=" + encodeURIComponent(${JSON.stringify(sid)}), {
        method: "POST",
        body: new Blob(["EVIL"]),
      });
      return { status: res.status, body: await res.json() };
    })()`)) as { status: number; body: { path?: string } };
    const travPath = trav.body.path ?? "";
    const travOk =
      trav.status === 200 &&
      travPath === join(uploadDir, "evil-r2.bin") &&
      (await Bun.file(travPath).text().catch(() => "")) === "EVIL" &&
      !existsSync(join(uploadsRoot, "evil-r2.bin"));
    // Lowered cap returns a clear 413 error and leaves no file.
    await fileInput.setInputFiles({
      name: "big.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.alloc(64 * 1024, 7),
    });
    await waitFor(async () => (await chipState()).some((c) => c.status === "error"), {
      timeoutMs: 10000,
      intervalMs: 50,
      label: "upload over cap errored",
    });
    const bigChip = (await chipState()).find((c) => c.name === "big.bin");
    const bigOk =
      !!bigChip &&
      /too large/i.test(bigChip.error) &&
      /32 KB/.test(bigChip.error) &&
      !existsSync(join(uploadDir, "big.bin"));
    // Remove the error chip before continuing.
    await page.locator('[data-oc-composer-upload][data-status="error"] [data-oc-upload-remove]').click();
    await waitFor(async () => (await chipState()).every((c) => c.status !== "error"), {
      timeoutMs: 4000,
      intervalMs: 50,
      label: "error chip removed",
    });
    // Aborted/interrupted streaming upload leaves no partial file behind.
    const interrupted = (await page.evaluate(`(async () => {
      let sent = false;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1024).fill(3));
          sent = true;
          setTimeout(() => {
            try { controller.error(new Error("client interrupted")); } catch {}
          }, 60);
        },
      });
      try {
        const res = await fetch("/api/webui/uploads?name=" + encodeURIComponent("partial.bin") + "&session=" + encodeURIComponent(${JSON.stringify(sid)}), {
          method: "POST",
          body: stream,
          duplex: "half",
        });
        return { resolved: true, status: res.status, ok: res.ok };
      } catch (err) {
        return { resolved: false, error: String(err) };
      }
    })()`)) as { resolved?: boolean; status?: number; ok?: boolean; error?: string };
    await sleep(500);
    const leftovers = existsSync(uploadDir)
      ? readdirSync(uploadDir).filter((n) => n.includes("partial"))
      : [];
    const interruptedOk = leftovers.length === 0 && (interrupted.resolved === false || interrupted.ok === false);
    await page.screenshot({ path: join(EVIDENCE, "task8edge-uploads.png") }).catch(() => {});
    await rep.check("task8edge: duplicate/spaced/Arabic/emoji/traversal/zero-byte/413/interrupted uploads are safe", async () => {
      expect(dupPaths, `dup paths=${JSON.stringify(dupPaths)}`).toEqual([
        join(uploadDir, "same-1.bin"),
        join(uploadDir, "same.bin"),
      ]);
      expect(dupBytesOk, "both duplicate uploads have their own bytes").toBe(true);
      expect(!!(spacePath && arabicPath && emojiPath && zeroPath), "special-name chips show landed paths").toBe(true);
      expect(specialOk, `special files on disk=${JSON.stringify({ spacePath, arabicPath, emojiPath, zeroPath })}`).toBe(true);
      expect(travOk, `traversal sanitized=${JSON.stringify(trav)}`).toBe(true);
      expect(bigOk, `over-cap error=${JSON.stringify(bigChip)}`).toBe(true);
      expect(interruptedOk, `interrupted upload leftovers=${JSON.stringify(leftovers)} result=${JSON.stringify(interrupted)}`).toBe(true);
    });

    // Upload while the first message of a new chat is being sent (upload
    // outlives the draft -> real-session switch), then keep the file after
    // sending and delete only on explicit remove.
    const ctxDraft = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctxDraft.addInitScript(GATE_INIT);
    await ctxDraft.route(/\/api\/webui\/uploads/, async (route: any) => {
      if (route.request().method() !== "POST") return route.continue();
      await sleep(1500);
      return route.continue();
    });
    const pd = await ctxDraft.newPage();
    await pd.goto(`${h.ui.appUrl}/new-session`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await pd.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
    await pd.evaluate(`(() => { window.__opencodeUI.store.newSession(); return true; })()`);
    await sleep(250);
    await pd.evaluate(`(() => { Object.assign(window.__gate, { promptDelayMs: 600, posts: [] }); return true; })()`);
    await pd.fill("[data-oc-composer-input]", "DRAFT_FIRST_MESSAGE");
    await pd.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => Boolean(await pd.evaluate(`window.__gate.posts.some((p) => p.url.endsWith("/prompt"))`)), {
      timeoutMs: 8000,
      intervalMs: 25,
      label: "draft prompt in flight",
    });
    await pd.locator('input[type="file"]').setInputFiles({
      name: "draftupload.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("DRAFT_UPLOAD"),
    });
    const draftSid = await waitFor(async () => {
      const cur = (await pd.evaluate(`window.__opencodeUI.advanced.store.getState().currentSessionID`)) as string;
      return cur && !cur.startsWith("__") ? cur : false;
    }, { timeoutMs: 10000, intervalMs: 50, label: "draft committed to real session" });
    const uploadedChip = await waitFor(async () => {
      const info = (await pd.evaluate(`(() => {
        const chip = document.querySelector("[data-oc-composer-upload]");
        return { status: chip?.getAttribute("data-status") || "", path: chip?.querySelector("[data-oc-upload-path]")?.textContent || "" };
      })()`)) as { status: string; path: string };
      return info.status === "done" && info.path ? info : false;
    }, { timeoutMs: 8000, intervalMs: 50, label: "draft upload landed after commit" });
    const uploadPath = uploadedChip.path;
    const mentionAfterCommit = (await pd.inputValue("[data-oc-composer-input]")) as string;
    const draftUploadDisk = join(uploadsRoot, "new", "draftupload.bin");
    const draftUploadOk =
      uploadPath === draftUploadDisk &&
      mentionAfterCommit.includes(`@${uploadPath}`) &&
      (await Bun.file(uploadPath).text().catch(() => "")) === "DRAFT_UPLOAD";
    // Send a prompt that mentions the file: file must stay on disk and chip stays.
    await pd.evaluate(`(() => { Object.assign(window.__gate, { promptDelayMs: 0, posts: [] }); return true; })()`);
    await pd.fill("[data-oc-composer-input]", `KEEP_ME @${uploadPath}`);
    await pd.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => (await pd.inputValue("[data-oc-composer-input]")) === "", {
      timeoutMs: 8000,
      intervalMs: 40,
      label: "sent mention cleared",
    });
    await sleep(250);
    const afterSendExists = (await Bun.file(uploadPath).exists()) && (await pd.locator("[data-oc-composer-upload]").count()) === 1;
    await pd.locator("[data-oc-composer-upload] [data-oc-upload-remove]").click();
    await waitFor(async () => !(await Bun.file(uploadPath).exists()), {
      timeoutMs: 5000,
      intervalMs: 50,
      label: "explicit remove deleted sent upload file",
    });
    const afterRemoveGone = (await pd.locator("[data-oc-composer-upload]").count()) === 0;
    await rep.check("task8edge: upload during first draft send lands in committed session, stays after send, deletes only on remove", async () => {
      expect(draftSid && !draftSid.startsWith("__"), `committed sid=${draftSid}`).toBe(true);
      expect(draftUploadOk, `uploadPath=${uploadPath} mention=${JSON.stringify(mentionAfterCommit)}`).toBe(true);
      expect(afterSendExists, "file and chip kept after a send mentioning it").toBe(true);
      expect(afterRemoveGone, "chip removed and file deleted after explicit remove").toBe(true);
    });
    await ctxDraft.close();
    await ctxEdge.close();
  }

  // ---- Task 9: model picker shows provider below the model name ----
  if (want("task9")) {
    const sid = await newSession("task9");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    await page.locator('button[title="Switch model"]').first().click();
    await page.waitForSelector("#menu-models [role='option']", { timeout: 8000 });
    const row = (await page.evaluate(`(() => {
      const option = document.querySelector("#menu-models [role='option']");
      if (!option) return null;
      const nameEl = option.querySelector("[data-oc-model-name]");
      const provEl = option.querySelector("[data-oc-model-provider]");
      if (!nameEl || !provEl) return { missing: true, text: option.textContent || "" };
      const nr = nameEl.getBoundingClientRect();
      const pr = provEl.getBoundingClientRect();
      return {
        text: option.textContent || "",
        name: nameEl.textContent || "",
        provider: provEl.textContent || "",
        nameSize: parseFloat(getComputedStyle(nameEl).fontSize),
        providerSize: parseFloat(getComputedStyle(provEl).fontSize),
        providerBelow: pr.top >= nr.bottom - 1,
        providerMuted: provEl.className.includes("text-weaker"),
        missing: false,
      };
    })()`)) as any;
    await page.screenshot({ path: join(EVIDENCE, "task9-model-picker.png") }).catch(() => {});
    await rep.check("task9: model picker shows provider below the model name, small and muted", async () => {
      expect(row?.missing, "model row has name and provider elements").toBe(false);
      expect(row?.name?.length > 0 && row?.provider?.length > 0, `name/provider present=${row?.text}`).toBe(true);
      expect(row.providerBelow, "provider is below the model name").toBe(true);
      expect(row.providerSize < row.nameSize, `provider smaller (${row.providerSize} < ${row.nameSize})`).toBe(true);
      expect(row.providerMuted, "provider uses muted text color").toBe(true);
    });
    await ctx.close();
  }

  // ---- Task 10: question option descriptions visible under labels ----
  if (want("task10")) {
    const sid = await newSession("task10");
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx.addInitScript(GATE_INIT);
    const page = await openPage(ctx, `/session/${sid}`);
    const created = await h.client.json<{ data: { id: string } }>(`/api/session/${sid}/form`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Question",
        metadata: { kind: "question", tool: { id: "question" } },
        fields: [
          {
            key: "choice",
            type: "string",
            title: "Pick one",
            description: "Which option do you want?",
            required: true,
            options: [
              { value: "a", label: "Alpha", description: "First option detailed explanation" },
              { value: "b", label: "Beta", description: "Second option detailed explanation" },
            ],
          },
        ],
      }),
    });
    if (!created?.data?.id) throw new Error(`task10 form create failed: ${JSON.stringify(created)}`);
    await page.waitForSelector("[data-oc-question-option]", { timeout: 10000 });
    const options = (await page.evaluate(`(() => {
      const container = document.querySelector("[data-oc-question-option]")?.parentElement;
      const cr = container?.getBoundingClientRect();
      return Array.from(document.querySelectorAll("[data-oc-question-option]")).map((el) => {
        const label = el.querySelector("[data-oc-question-option-label]");
        const desc = el.querySelector("[data-oc-question-option-description]");
        const r = el.getBoundingClientRect();
        const lr = label?.getBoundingClientRect();
        const dr = desc?.getBoundingClientRect();
        return {
          label: label?.textContent || "",
          description: desc?.textContent || "",
          descBelow: !!(lr && dr) && dr.top >= lr.bottom - 1,
          fullWidth: !!cr && r.width >= cr.width * 0.98,
          stacked: true,
          muted: !!desc && desc.className.includes("text-weak"),
          title: el.getAttribute("title") || "",
          top: r.top,
          bottom: r.bottom,
        };
      });
    })()`)) as Array<{
      label: string;
      description: string;
      descBelow: boolean;
      fullWidth: boolean;
      muted: boolean;
      title: string;
      top: number;
      bottom: number;
    }>;
    await page.screenshot({ path: join(EVIDENCE, "task10-question.png") }).catch(() => {});
    await rep.check("task10: question option descriptions render visibly under labels in full-width rows", async () => {
      expect(options.length, "two question options rendered").toBe(2);
      expect(options[0]?.label, "first label").toBe("Alpha");
      expect(options[0]?.description, "first description visible").toBe("First option detailed explanation");
      expect(options[1]?.description, "second description visible").toBe("Second option detailed explanation");
      expect(options.every((o) => o.descBelow), "descriptions sit below their labels").toBe(true);
      expect(options.every((o) => o.fullWidth), "options are full-width rows").toBe(true);
      expect(options[1]!.top >= options[0]!.bottom - 1, "rows stack vertically").toBe(true);
      expect(options.every((o) => o.muted), "description text is muted").toBe(true);
      expect(options.every((o) => o.title !== o.description), "descriptions are not hidden behind tooltips").toBe(true);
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
