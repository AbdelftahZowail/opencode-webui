#!/usr/bin/env bun
/**
 * Composer send-ownership check (review round 3, findings 1/2/3/5):
 * sends record exactly what they consumed; cleanup lives outside the mounted
 * Composer and runs on direct success or later unconfirmed-delivery
 * confirmation (including prepared-draft late commit). In-flight additions
 * stay, sent placeholders never remain in retained text, busy-queue sends
 * clean only their own items, and shell sends do not consume staged items.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, sleep, start, waitFor, type TestkitHandle } from "../testkit/harness";

const EVIDENCE = "/tmp/opencode/evidence/checks/composer-send-ownership";
mkdirSync(EVIDENCE, { recursive: true });
const rep = new Reporter();
let h: TestkitHandle | null = null;
let browser: any = null;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const script = { title: "composer ownership", turns: [[{ text: "OK_REPLY", chunkSize: 4, chunkDelayMs: 2 }]] };

const INIT = `(() => {
  window.__gate = { delayMs: 0, seen: 0, done: 0, bodies: [], failAfterSend: false, failStatus: 502 };
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || "GET";
    if (method === "POST" && /\\/api\\/session\\/[^/]+\\/(prompt|shell)$/.test(url)) {
      const g = window.__gate;
      g.seen++; g.bodies.push(String(init && init.body || ""));
      const d = g.delayMs;
      if (d > 0) await new Promise((r) => setTimeout(r, d));
      const res = await orig.call(this, input, init);
      g.done++;
      if (g.failAfterSend) {
        g.failAfterSend = false;
        return new Response(JSON.stringify({ error: "simulated post-accept 502" }), {
          status: g.failStatus,
          headers: { "content-type": "application/json" },
        });
      }
      return res;
    }
    return orig.call(this, input, init);
  };
})();`;

const STATE = `(() => {
  const input = document.querySelector("[data-oc-composer-input]");
  const atts = Array.from(document.querySelectorAll("[data-oc-composer-attachments] img")).map((i) => i.getAttribute("alt"));
  const pastes = Array.from(document.querySelectorAll("[data-oc-composer-paste] button[title]")).map((b) => b.textContent || "").filter(Boolean);
  const blocks = JSON.parse(localStorage.getItem("webui.pasteBlocks") || "{}");
  const drafts = JSON.parse(localStorage.getItem("webui.drafts") || "{}");
  const g = window.__gate;
  const s = window.__opencodeUI.advanced.store.getState();
  const sid = s.currentSessionID;
  return JSON.stringify({
    cur: sid,
    text: input ? input.value : null,
    atts, pastes,
    blocks: sid ? (blocks[sid] || []) : [],
    draft: sid ? (drafts[sid]?.text ?? null) : null,
    err: sid ? (s.sendErrors[sid] ?? null) : null,
    gate: g ? { seen: g.seen, done: g.done, bodies: g.bodies } : null,
  });
})()`;

interface UiState {
  cur: string | null;
  text: string | null;
  atts: string[];
  pastes: string[];
  blocks: Array<{ id: string; lines: number }>;
  draft: string | null;
  err: { type: string; message: string } | null;
  gate: { seen: number; done: number; bodies: string[] } | null;
}

async function state(page: any): Promise<UiState> {
  return JSON.parse(String(await page.evaluate(STATE)));
}
async function gate(page: any, patch: Record<string, unknown>) {
  await page.evaluate(`Object.assign(window.__gate, ${JSON.stringify(patch)})`);
}
async function stageImage(page: any, name: string) {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer: PNG });
  await waitFor(async () => (await state(page)).atts.includes(name), { timeoutMs: 5000, intervalMs: 30, label: `image ${name}` });
}
async function stagePaste(page: any, lines: number, tag = "") {
  await page.evaluate(({ n, tag }: { n: number; tag: string }) => {
    const el = document.querySelector("[data-oc-composer-input]") as HTMLTextAreaElement;
    const text = Array.from({ length: n }, (_, i) => `line-${i}-${tag}xxxxxxxxxxxxxxxx`).join("\n");
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
    return true;
  }, { n: lines, tag });
  await waitFor(async () => (await state(page)).pastes.some((p) => p.includes(`~${lines} lines`)), {
    timeoutMs: 5000,
    intervalMs: 30,
    label: `paste ${lines} lines`,
  });
}
async function pickFile(page: any, name: string) {
  await page.fill("[data-oc-composer-input]", "@pickfile");
  await page.locator('[data-slot="command-item"]', { hasText: name }).first().click({ timeout: 8000 });
  await sleep(100);
}
async function openSession(page: any, appUrl: string, sid: string) {
  await page.goto(`${appUrl}/session/${sid}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("[data-oc-composer-input]", { timeout: 20000 });
  await sleep(150);
}
async function waitSeen(page: any, n: number, label: string) {
  await waitFor(async () => (await state(page)).gate!.seen >= n, { timeoutMs: 10000, intervalMs: 25, label });
}
async function waitDone(page: any, n: number) {
  await waitFor(async () => (await state(page)).gate!.done >= n, { timeoutMs: 15000, intervalMs: 30, label: "prompt done" });
  await sleep(300);
}
function countLabel(text: string, label: string): number {
  return text.split(label).length - 1;
}

try {
  h = await start({ mockModel: script as never, artifactsDir: EVIDENCE });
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
  await ctx.addInitScript(INIT);
  const page = await ctx.newPage();
  const newSession = async (title: string) =>
    String(
      (await h!.client.createSession({ title, location: { directory: cwd } }) as { id: string }).id,
    );

  // ---- A) duplicates before + during, normal send ------------------------
  {
    const sid = await newSession("ownership dup");
    await openSession(page, appUrl, sid);
    await pickFile(page, "pickfile.txt");
    await pickFile(page, "pickfile.txt");
    await page.fill("[data-oc-composer-input]", (await state(page)).text! + "DUP_BODY");
    await stageImage(page, "dup.png");
    await stageImage(page, "dup.png");
    await stagePaste(page, 12, "a");
    await stagePaste(page, 12, "b");
    await gate(page, { delayMs: 1400, seen: 0, done: 0, bodies: [], failAfterSend: false });
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "dup send seen");
    await stageImage(page, "dup.png");
    await stagePaste(page, 12, "c");
    await page.fill("[data-oc-composer-input]", (await state(page)).text! + " TYPED_LATER");
    await waitDone(page, 1);
    const after = await state(page);
    const body = JSON.parse(after.gate!.bodies[0] || "{}");
    await rep.check("A duplicates: sent copies (picked/images/pastes) removed, during-flight copies kept, no stale placeholders", async () => {
      expect(after.atts.length, `atts=${JSON.stringify(after.atts)}`).toBe(1);
      expect(after.pastes.length, `pastes=${JSON.stringify(after.pastes)}`).toBe(1);
      expect(after.text ?? "", "typed during flight kept").toContain("TYPED_LATER");
      expect(((after.text ?? "").match(/\[Pasted[^\]]*~12 lines\]/g) || []).length, "remaining placeholder matches staged block").toBe(1);
      expect((body.files || []).filter((f: any) => f.name === "dup.png").length, "sent two images").toBe(2);
      expect(after.blocks.length, "one paste block still persisted").toBe(1);
    });
  }

  // ---- B) unconfirmed 502 normal send: later confirmation cleans sent -----
  {
    const sid = await newSession("ownership unconf");
    await openSession(page, appUrl, sid);
    await page.fill("[data-oc-composer-input]", "UNCONF_NORMAL ");
    await stageImage(page, "sent.png");
    await stagePaste(page, 14);
    await gate(page, { delayMs: 900, seen: 0, done: 0, bodies: [], failAfterSend: true });
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "unconf normal seen");
    await stageImage(page, "during.png");
    await waitDone(page, 1);
    await sleep(2200);
    const after = await state(page);
    const msgs = await h.client.messages(sid, { limit: 10 });
    const delivered = msgs.filter((m: any) => m.type === "user" && String(m.text || "").includes("UNCONF_NORMAL")).length;
    await rep.check("B unconfirmed normal: delivered message confirms and error clears", async () => {
      expect(delivered, "one delivered user turn").toBe(1);
      expect(after.err, "send error cleared").toBe(null);
    });
    await rep.check("B unconfirmed normal: sent attachment/paste removed after late confirmation, during-flight attachment kept", async () => {
      expect(after.atts.includes("sent.png"), `sent att still staged=${JSON.stringify(after.atts)}`).toBe(false);
      expect(after.atts.includes("during.png"), `during att kept=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.pastes.length, `pastes=${JSON.stringify(after.pastes)}`).toBe(0);
      expect(after.text ?? "", `text=${JSON.stringify(after.text)}`).toBe("");
    });
  }

  // ---- C) unconfirmed 502 draft first send: late commit carries staged items
  {
    await page.goto(`${appUrl}/new-session`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-oc-composer-input]");
    await page.evaluate(`(() => { window.__opencodeUI.store.newSession(); return true; })()`);
    await sleep(250);
    await gate(page, { delayMs: 1300, seen: 0, done: 0, bodies: [], failAfterSend: true });
    await page.fill("[data-oc-composer-input]", "UNCONF_DRAFT");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "unconf draft seen");
    await stageImage(page, "draft_during.png");
    const mid = await state(page);
    await waitDone(page, 1);
    let committedSid = null as string | null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const st = await state(page);
      if (st.cur && !st.cur.startsWith("__")) {
        committedSid = st.cur;
        break;
      }
      await sleep(150);
    }
    await sleep(500);
    const after = await state(page);
    await rep.check("C unconfirmed draft: late confirmation switches to real session, clears sent text, carries during-flight attachment", async () => {
      expect(mid.cur, "still on draft during POST").toBe("__draft__");
      expect(committedSid && !committedSid.startsWith("__"), `committed sid=${committedSid} cur=${after.cur}`).toBe(true);
      expect(after.atts.includes("draft_during.png"), `atts=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.text ?? "", `text=${JSON.stringify(after.text)}`).toBe("");
    });
  }

  // ---- D) normal send + session switch during flight ---------------------
  {
    const sid = await newSession("ownership switch");
    const other = await newSession("ownership other");
    await openSession(page, appUrl, sid);
    await page.fill("[data-oc-composer-input]", "SWITCH_SENT_TEXT ");
    await stagePaste(page, 16);
    await waitFor(async () => {
      const st = await state(page);
      return (st.draft ?? "").includes("SWITCH_SENT_TEXT") && st.blocks.length === 1;
    }, { timeoutMs: 5000, intervalMs: 30, label: "switch-send draft persisted" });
    await gate(page, { delayMs: 1400, seen: 0, done: 0, bodies: [], failAfterSend: false });
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "switch send seen");
    await page.evaluate(async (s: string) => {
      await (window as any).__opencodeUI.store.selectSession(s);
      return true;
    }, other);
    await sleep(300);
    await waitDone(page, 1);
    await page.evaluate(async (s: string) => {
      await (window as any).__opencodeUI.store.selectSession(s);
      return true;
    }, sid);
    await sleep(700);
    const back = await state(page);
    const msgs = await h.client.messages(sid, { limit: 10 });
    const delivered = msgs.filter((m: any) => m.type === "user" && String(m.text || "").includes("SWITCH_SENT_TEXT")).length;
    await rep.check("D session switch during normal send: sent text and collapsed paste do not resurrect", async () => {
      expect(delivered, "sent once").toBe(1);
      expect(back.text ?? "", `text=${JSON.stringify(back.text)}`).toBe("");
      expect(back.pastes.length, `pastes=${JSON.stringify(back.pastes)}`).toBe(0);
      expect(back.blocks.length, "paste store cleared").toBe(0);
    });
  }

  // ---- E) busy queue send: only sent items removed, no stale placeholder --
  {
    const sid = await newSession("ownership queue");
    await openSession(page, appUrl, sid);
    await page.evaluate((s: string) => {
      const store = (window as any).__opencodeUI.advanced.store;
      store.handleEvent({
        id: "evt_busy_q",
        created: Date.now(),
        type: "session.execution.started",
        data: { sessionID: s, assistantMessageID: "msg_busy_q" },
      });
      return true;
    }, sid);
    await page.fill("[data-oc-composer-input]", "QUEUED_BODY ");
    await stageImage(page, "sentq.png");
    await stagePaste(page, 12);
    await gate(page, { delayMs: 1400, seen: 0, done: 0, bodies: [], failAfterSend: false });
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "busy queue send seen");
    await stageImage(page, "duringq.png");
    await stagePaste(page, 14);
    await waitDone(page, 1);
    const after = await state(page);
    await rep.check("E busy queue: sent items removed, during-flight items kept, sent placeholder gone", async () => {
      expect(after.atts.join(","), `atts=${JSON.stringify(after.atts)}`).toBe("duringq.png");
      expect(after.pastes.length, `pastes=${JSON.stringify(after.pastes)}`).toBe(1);
      expect(after.pastes.some((p) => p.includes("~14 lines")), `pastes=${JSON.stringify(after.pastes)}`).toBe(true);
      expect(countLabel(after.text ?? "", "~12 lines"), `text=${JSON.stringify(after.text)}`).toBe(0);
      expect(countLabel(after.text ?? "", "~14 lines"), `text=${JSON.stringify(after.text)}`).toBe(1);
    });
  }

  // ---- F) shell send does not consume staged attachments/pastes ----------
  {
    const sid = await newSession("ownership shell");
    await openSession(page, appUrl, sid);
    await page.fill("[data-oc-composer-input]", "!echo SHELL_TEST");
    await stageImage(page, "shellkeep.png");
    await stagePaste(page, 14);
    await gate(page, { delayMs: 0, seen: 0, done: 0, bodies: [], failAfterSend: false });
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "shell send seen");
    await waitDone(page, 1);
    const after = await state(page);
    await rep.check("F shell send leaves staged attachments and pastes intact", async () => {
      expect(String(after.gate!.bodies[0] || "").includes("SHELL_TEST"), "shell command sent").toBe(true);
      expect(after.atts.includes("shellkeep.png"), `atts=${JSON.stringify(after.atts)}`).toBe(true);
      expect(after.pastes.length, `pastes=${JSON.stringify(after.pastes)}`).toBe(1);
    });
  }

  await page.screenshot({ path: `${EVIDENCE}/final.png` }).catch(() => {});
} catch (err) {
  rep.rows.push({ label: "runner", status: "FAIL", detail: (err as Error).stack ?? String(err) });
} finally {
  rep.print("composer-send-ownership-check");
  try {
    if (browser) await browser.close();
  } catch {
    /* ignore */
  }
  if (h) await h.stop().catch(() => {});
}
process.exit(rep.failed ? 1 : 0);
