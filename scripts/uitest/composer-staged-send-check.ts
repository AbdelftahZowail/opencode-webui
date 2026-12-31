#!/usr/bin/env bun
/**
 * Composer staged-items cleanup check (review finding 3):
 * a successful send removes only the staged picked files / attachments /
 * collapsed pastes that the prompt actually sent. Items added while the
 * request is in flight survive (normal sends and the first-send draft commit),
 * a failed send keeps everything, and a picked @file selected during a send
 * remains and is sent with the next prompt.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/composer-staged-send";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;
let browser: any = null;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const GATE_INIT = `(() => {
  window.__promptGate = { delayMs: 0, seen: 0, done: 0, failNext: false, bodies: [] };
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || "GET";
    if (method === "POST" && /\\/api\\/session\\/[^/]+\\/prompt$/.test(url)) {
      const g = window.__promptGate;
      g.seen++;
      g.bodies.push(String((init && init.body) || ""));
      const delay = g.delayMs;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (g.failNext) {
        g.failNext = false;
        g.done++;
        return new Response(JSON.stringify({ error: "simulated bad request" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      const res = await orig.call(this, input, init);
      g.done++;
      return res;
    }
    return orig.call(this, input, init);
  };
})();`;

const STATE_EXPR = `(() => {
  const input = document.querySelector("[data-oc-composer-input]");
  const atts = Array.from(document.querySelectorAll("[data-oc-composer-attachments] img")).map((i) => i.getAttribute("alt"));
  const pastes = Array.from(document.querySelectorAll("[data-oc-composer-paste] button[title]")).map((b) => b.textContent || "");
  const blocks = JSON.parse(localStorage.getItem("webui.pasteBlocks") || "{}");
  const g = window.__promptGate;
  return JSON.stringify({
    text: input ? input.value : null,
    atts,
    pastes,
    pasteStore: blocks,
    busy: !!document.querySelector("[data-oc-composer-send] .animate-spin, [data-oc-composer-send] svg.animate-spin"),
    gate: g ? { seen: g.seen, done: g.done, bodies: g.bodies } : null,
  });
})()`;

interface UiState {
  text: string | null;
  atts: string[];
  pastes: string[];
  pasteStore: Record<string, Array<{ id: string; lines: number }>>;
  busy: boolean;
  gate: { seen: number; done: number; bodies: string[] } | null;
}

async function readState(page: any): Promise<UiState> {
  return JSON.parse(String(await page.evaluate(STATE_EXPR)));
}

async function setGate(page: any, patch: Record<string, unknown>) {
  await page.evaluate(`(() => { Object.assign(window.__promptGate, ${JSON.stringify(patch)}); return true; })()`);
}

async function stageAttachment(page: any, name: string) {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer: PNG });
  await waitFor(async () => (await readState(page)).atts.includes(name), {
    timeoutMs: 8000,
    intervalMs: 40,
    label: `attachment ${name} staged`,
  });
}

async function stagePaste(page: any, lines: number) {
  await page.evaluate((n: number) => {
    const el = document.querySelector("[data-oc-composer-input]") as HTMLTextAreaElement;
    const text = Array.from({ length: n }, (_, i) => `line-${i}-xxxxxxxxxxxxxxxx`).join("\n");
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
    el.dispatchEvent(ev);
    return true;
  }, lines);
  await waitFor(async () => (await readState(page)).pastes.some((p) => p.includes(`~${lines} lines`)), {
    timeoutMs: 5000,
    intervalMs: 40,
    label: `paste ${lines} lines staged`,
  });
}

async function openSession(page: any, appUrl: string, sid: string) {
  await page.goto(`${appUrl}/session/${sid}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
  await page.waitForFunction(() => Boolean((window as any).__promptGate), undefined, { timeout: 10000 });
  await sleep(150);
}

async function sendSlow(page: any, text: string, delayMs: number) {
  const before = await readState(page);
  await setGate(page, { delayMs });
  await page.fill("[data-oc-composer-input]", text);
  await page.press("[data-oc-composer-input]", "Enter");
  await waitFor(async () => (await readState(page)).gate!.seen > before.gate!.seen, {
    timeoutMs: 10000,
    intervalMs: 25,
    label: "prompt POST intercepted",
  });
}

async function waitPromptDone(page: any, doneAt: number) {
  await waitFor(async () => (await readState(page)).gate!.done >= doneAt, {
    timeoutMs: 12000,
    intervalMs: 30,
    label: "prompt POST finished",
  });
  await sleep(250);
}

try {
  h = await start({
    mockModel: { turns: [[{ text: "OK", chunkSize: 4, chunkDelayMs: 2 }]] } as never,
    artifactsDir: EVIDENCE,
  });
  if (!h.browser.available || !h.mockModel || !h.browser.chromium) throw new Error(h.browser.reason ?? "no browser/mock");
  await h.ui.start();
  const appUrl = h.ui.appUrl!;
  const cwd = h.paths.cwd;
  writeFileSync(join(cwd, "pickfile.txt"), "PICKFILE_CONTENT\n");
  const launcher = h.browser.chromium as unknown as { launch(opts: Record<string, unknown>): Promise<any> };
  browser = await launcher.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    ...(h.browser.executablePath ? { executablePath: h.browser.executablePath } : {}),
  });
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await ctx.addInitScript(GATE_INIT);
  const page = await ctx.newPage();
  const newSession = async (title: string) =>
    String(
      (await h!.client.createSession({ title, location: { directory: cwd } }) as { id: string }).id,
    );

  // ---- A) normal send with staged items: only what was sent is removed ----
  {
    const sid = await newSession("composer A");
    await openSession(page, appUrl, sid);
    await page.fill("[data-oc-composer-input]", "SENT_WITH_STAGED_ITEMS ");
    await stageAttachment(page, "sent.png");
    await stagePaste(page, 30);
    const before = await readState(page);
    await setGate(page, { delayMs: 900 });
    await page.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => (await readState(page)).gate!.seen > before.gate!.seen, {
      timeoutMs: 8000,
      intervalMs: 25,
      label: "normal send intercepted",
    });
    const mid = await readState(page);
    await waitPromptDone(page, before.gate!.done + 1);
    const after = await readState(page);
    await rep.check("normal send: sent attachment and collapsed paste are removed after success", async () => {
      expect(before.pastes.some((p) => p.includes("~30 lines")), "paste staged before send").toBe(true);
      expect(before.atts.includes("sent.png"), "attachment staged before send").toBe(true);
      expect(mid.atts.length, "still staged while POST in flight").toBe(1);
      expect(after.atts.length, `attachments after success=${JSON.stringify(after.atts)}`).toBe(0);
      expect(after.pastes.length, `pastes after success=${JSON.stringify(after.pastes)}`).toBe(0);
      expect(after.text ?? "", "composer text cleared after unchanged send").toBe("");
      const store = after.pasteStore[sid] ?? [];
      expect(store.length, `persisted paste blocks=${JSON.stringify(store)}`).toBe(0);
      const body = JSON.parse(String(after.gate!.bodies[before.gate!.bodies.length] ?? "{}"));
      expect(String(body.text ?? "").includes("line-29-"), `sent prompt carried expanded paste text body=${JSON.stringify(body)}`).toBe(true);
      expect(String(body.text ?? "").includes("[Pasted"), "sent prompt did not carry literal placeholder").toBe(false);
    });
  }

  // ---- B) normal send: items added in flight survive success --------------
  {
    const sid = await newSession("composer B");
    await openSession(page, appUrl, sid);
    await sendSlow(page, "NORMAL_INFLIGHT_SEND", 1400);
    const before = await readState(page);
    const doneAt = before.gate!.done + 1;
    await stageAttachment(page, "during.png");
    await stagePaste(page, 14);
    const mid = await readState(page);
    await waitPromptDone(page, doneAt);
    const after = await readState(page);
    await rep.check("normal send: attachment and collapsed paste staged during the POST survive success", async () => {
      expect(mid.atts.includes("during.png"), "new attachment staged mid-flight").toBe(true);
      expect(mid.pastes.some((p) => p.includes("~14 lines")), "new paste staged mid-flight").toBe(true);
      expect(after.atts.includes("during.png"), `attachments after success=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.pastes.some((p) => p.includes("~14 lines")), `pastes after success=${JSON.stringify(after.pastes)}`).toBe(true);
      expect(after.text ?? "", "composer text with new paste placeholder preserved").toContain("[Pasted ~14 lines]");
      expect((after.pasteStore[sid] ?? []).length, "new paste block still persisted").toBe(1);
    });
  }

  // ---- C) picked @file selected during a send survives and is sent next ---
  {
    const sid = await newSession("composer C");
    await openSession(page, appUrl, sid);
    await sendSlow(page, "PICK_FIRST_SEND", 1500);
    const before = await readState(page);
    const doneAt = before.gate!.done + 1;
    await page.fill("[data-oc-composer-input]", "@pickfile");
    await page.locator('[data-slot="command-item"]', { hasText: "pickfile.txt" }).first().click({ timeout: 10000 });
    await waitFor(async () => ((await readState(page)).text ?? "").includes("@pickfile.txt"), {
      timeoutMs: 6000,
      intervalMs: 40,
      label: "mention picked",
    });
    const mid = await readState(page);
    await waitPromptDone(page, doneAt);
    const afterFirst = await readState(page);
    await setGate(page, { delayMs: 0 });
    await page.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => {
      const st = await readState(page);
      return st.gate!.seen > mid.gate!.seen;
    }, { timeoutMs: 8000, intervalMs: 30, label: "second prompt after picked file sent" });
    await waitPromptDone(page, afterFirst.gate!.done + 1);
    const afterSecond = await readState(page);
    await rep.check("picked @file staged during the POST survives success and is sent by the next prompt", async () => {
      expect(afterFirst.text ?? "", "picked mention text preserved after first send").toContain("@pickfile.txt");
      expect(afterFirst.gate!.seen, "first send only").toBe(1);
      const bodies = afterSecond.gate!.bodies;
      expect(bodies.length, "second prompt posted").toBe(2);
      const second = JSON.parse(bodies[1]!);
      const files = Array.isArray(second.files) ? second.files : [];
      expect(files.length, `files in second prompt body=${JSON.stringify(files)}`).toBeGreaterThan(0);
      expect(files[0]?.name, "picked file name sent").toBe("pickfile.txt");
      expect(files[0]?.mention?.text, "picked file mention sent").toBe("@pickfile.txt");
    });
  }

  // ---- D) first-send draft commit: in-flight items survive ----------------
  {
    const draftUrl = `${appUrl}/new-session`;
    await page.goto(draftUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
    await page.evaluate(`(async () => { const m = await import("/src/store.ts"); m.startDraftSession(null); return true; })()`);
    await page.waitForSelector("[data-oc-composer-input]");
    await sleep(250);
    const before = await readState(page);
    await setGate(page, { delayMs: 1500 });
    await page.fill("[data-oc-composer-input]", "FIRST_DRAFT_SEND");
    await page.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => (await readState(page)).gate!.seen > before.gate!.seen, {
      timeoutMs: 10000,
      intervalMs: 25,
      label: "first draft send intercepted",
    });
    const mid = await readState(page);
    await stageAttachment(page, "draft.png");
    await stagePaste(page, 20);
    await waitPromptDone(page, before.gate!.done + 1);
    const realSid = await waitFor(async () => {
      const cur = await page.evaluate(`(async () => (await import("/src/store.ts")).getState().currentSessionID)()`) as string;
      return cur && !cur.startsWith("__") ? cur : false;
    }, { timeoutMs: 10000, intervalMs: 50, label: "draft committed to real session" });
    await sleep(300);
    const after = await readState(page);
    await rep.check("first-send draft commit: attachment and paste staged while sending survive on the new session", async () => {
      expect(mid.gate!.seen >= 1, "draft prompt sent").toBe(true);
      expect(after.atts.includes("draft.png"), `attachments after commit=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.pastes.some((p) => p.includes("~20 lines")), `pastes after commit=${JSON.stringify(after.pastes)}`).toBe(true);
      expect(after.text ?? "", "composer text with new paste placeholder preserved").toContain("[Pasted ~20 lines]");
      expect((after.pasteStore[realSid] ?? []).length, "unsent paste transferred to real session storage").toBe(1);
    });
  }

  // ---- E) failed send keeps sent + in-flight staged items -----------------
  {
    const sid = await newSession("composer E");
    await openSession(page, appUrl, sid);
    await page.fill("[data-oc-composer-input]", "FAIL_WITH_STAGED ");
    await stageAttachment(page, "fail_sent.png");
    await stagePaste(page, 30);
    const before = await readState(page);
    await setGate(page, { delayMs: 900, failNext: true });
    await page.press("[data-oc-composer-input]", "Enter");
    await waitFor(async () => (await readState(page)).gate!.seen > before.gate!.seen, {
      timeoutMs: 8000,
      intervalMs: 25,
      label: "failing send intercepted",
    });
    const mid = await readState(page);
    await stageAttachment(page, "fail_new.png");
    await stagePaste(page, 12);
    await waitPromptDone(page, before.gate!.done + 1);
    const after = await readState(page);
    await rep.check("failed send: sent and newly staged attachments/pastes are all kept", async () => {
      expect(mid.gate!.seen > before.gate!.seen, "failure request went out").toBe(true);
      expect(after.atts.includes("fail_sent.png"), `sent attachment kept=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.atts.includes("fail_new.png"), `in-flight attachment kept=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.pastes.some((p) => p.includes("~30 lines")), `sent paste kept=${JSON.stringify(after.pastes)}`).toBe(true);
      expect(after.pastes.some((p) => p.includes("~12 lines")), `in-flight paste kept=${JSON.stringify(after.pastes)}`).toBe(true);
      expect(after.text ?? "", "text with staged paste placeholders kept").toContain("[Pasted #2 ~12 lines]");
      expect((after.pasteStore[sid] ?? []).length, "both paste blocks still persisted").toBe(2);
    });
  }

  await page.screenshot({ path: `${EVIDENCE}/final.png` }).catch(() => {});
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("composer-staged-send-check");
  try {
    if (browser) await browser.close();
  } catch {
    /* ignore */
  }
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
