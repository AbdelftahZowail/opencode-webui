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
  window.__gate = { delayMs: 0, seen: 0, done: 0, bodies: [], failAfterSend: false, failStatus: 502, failShellOnce: false, failCommandOnce: false, addCommand: "", commandGets: 0 };
  const orig = window.fetch;
  window.fetch = async function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || "GET";
    if (method === "GET" && /\\/api\\/command(\\?|$)/.test(url)) {
      const g = window.__gate;
      g.commandGets++;
      const res = await orig.call(this, input, init);
      if (!g.addCommand) return res;
      try {
        const j = await res.clone().json();
        if (j && Array.isArray(j.data)) {
          j.data = [...j.data, { name: g.addCommand, description: "Gate test command" }];
          return new Response(JSON.stringify(j), { status: res.status, headers: { "content-type": "application/json" } });
        }
      } catch {}
      return res;
    }
    if (method === "POST" && /\\/api\\/session\\/[^/]+\\/(prompt|shell|command)$/.test(url)) {
      const g = window.__gate;
      g.seen++; g.bodies.push(String(init && init.body || ""));
      if (/\\/shell$/.test(url) && g.failShellOnce) {
        g.failShellOnce = false;
        return new Response(JSON.stringify({ message: "simulated shell 400" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      if (/\\/command$/.test(url) && g.failCommandOnce) {
        g.failCommandOnce = false;
        return new Response(JSON.stringify({ message: "simulated command 400" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      if (/\\/shell$/.test(url) || /\\/command$/.test(url)) {
        g.done++;
        return new Response(JSON.stringify({ data: { id: "msg_gate_cmd_" + g.seen } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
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


  // ---- G) shell/engine command success clears the box; failure keeps text --
  {
    const sid = await newSession("ownership shellcmd");
    await openSession(page, appUrl, sid);
    const beforeCmdGets = Number(await page.evaluate(`window.__gate.commandGets`));
    await page.evaluate(`(() => { window.__gate.addCommand = "gatecmd"; return true; })()`);
    await page.evaluate(`(async () => {
      const m = await import("/src/store.ts");
      m.handleEvent({ id: "evt_cmd_add_" + Date.now(), created: Date.now(), type: "command.updated", data: {} });
      return true;
    })()`);
    await waitFor(async () => Number(await page.evaluate(`window.__gate.commandGets`)) > beforeCmdGets, {
      timeoutMs: 8000,
      intervalMs: 50,
      label: "command catalog refetched with gate command",
    });
    await sleep(250);
    await gate(page, { delayMs: 0, seen: 0, done: 0, bodies: [], failAfterSend: false, failShellOnce: false, failCommandOnce: false });
    await page.fill("[data-oc-composer-input]", "!echo G_SHELL_OK");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => (await state(page)).text === "", {
      timeoutMs: 8000,
      intervalMs: 40,
      label: "shell success clears box",
    });
    const shellOk = await state(page);
    await gate(page, { failShellOnce: true, failAfterSend: false });
    await page.fill("[data-oc-composer-input]", "!echo G_SHELL_FAIL");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => (await state(page)).err?.message.includes("simulated shell 400") === true, {
      timeoutMs: 8000,
      intervalMs: 40,
      label: "shell failure recorded",
    });
    const shellFail = await state(page);
    await gate(page, { failShellOnce: false, failCommandOnce: false, seen: 0, done: 0, bodies: [] });
    await page.fill("[data-oc-composer-input]", "/gatecmd G_CMD_OK");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => (await state(page)).text === "", {
      timeoutMs: 8000,
      intervalMs: 40,
      label: "command success clears box",
    });
    const cmdOk = await state(page);
    await gate(page, { failCommandOnce: true });
    await page.fill("[data-oc-composer-input]", "/gatecmd G_CMD_FAIL");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => (await state(page)).err?.message.includes("simulated command 400") === true, {
      timeoutMs: 8000,
      intervalMs: 40,
      label: "command failure recorded",
    });
    const cmdFail = await state(page);
    await rep.check("G shell/engine command: success clears the box, failure keeps the typed text", async () => {
      expect(shellOk.text ?? "", `shell ok text=${JSON.stringify(shellOk.text)}`).toBe("");
      expect(shellOk.gate!.bodies.some((b) => b.includes("G_SHELL_OK")), "shell request sent").toBe(true);
      expect(shellFail.text ?? "", `shell fail text=${JSON.stringify(shellFail.text)}`).toBe("!echo G_SHELL_FAIL");
      expect(cmdOk.text ?? "", `cmd ok text=${JSON.stringify(cmdOk.text)}`).toBe("");
      expect(cmdOk.gate!.bodies.some((b) => b.includes("G_CMD_OK")), "command request sent").toBe(true);
      expect(cmdFail.text ?? "", `cmd fail text=${JSON.stringify(cmdFail.text)}`).toBe("/gatecmd G_CMD_FAIL");
    });
  }

  // ---- H) storage blocked/full: memory draft is the truth during send ------
  {
    const sid = await newSession("ownership blocked");
    const ctx2 = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx2.addInitScript(() => {
      const blocked = (k: unknown) =>
        typeof k === "string" && (k === "webui.drafts" || k === "webui.pasteBlocks");
      const get = Storage.prototype.getItem;
      const set = Storage.prototype.setItem;
      const remove = Storage.prototype.removeItem;
      Storage.prototype.getItem = function (key: string) {
        if (blocked(key)) throw new DOMException("blocked", "SecurityError");
        return get.call(this, key);
      };
      Storage.prototype.setItem = function (key: string, value: string) {
        if (blocked(key)) throw new DOMException("quota", "QuotaExceededError");
        return set.call(this, key, value);
      };
      Storage.prototype.removeItem = function (key: string) {
        if (blocked(key)) throw new DOMException("blocked", "SecurityError");
        return remove.call(this, key);
      };
    });
    await ctx2.addInitScript(INIT);
    const page2 = await ctx2.newPage();
    const pageErrors: string[] = [];
    page2.on("pageerror", (e: Error) => pageErrors.push(String(e)));
    await openSession(page2, appUrl, sid);
    await gate(page2, { delayMs: 1200, seen: 0, done: 0, bodies: [], failAfterSend: false });
    await page2.fill("[data-oc-composer-input]", "BLOCK_SENT");
    await page2.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => Number(await page2.evaluate(`window.__gate.seen`)) >= 1, {
      timeoutMs: 8000,
      intervalMs: 25,
      label: "blocked-storage send seen",
    });
    await page2.evaluate(`(() => {
      const el = document.querySelector("[data-oc-composer-input]");
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      return true;
    })()`);
    await page2.keyboard.type(" TYPED_BLOCKED");
    await waitFor(async () => Number(await page2.evaluate(`window.__gate.done`)) >= 1, {
      timeoutMs: 12000,
      intervalMs: 30,
      label: "blocked-storage prompt done",
    });
    await sleep(300);
    const out = (await page2.evaluate(`(async () => {
      const m = await import("/src/lib/draftStore.ts");
      const input = document.querySelector("[data-oc-composer-input]");
      return {
        value: input ? input.value : "",
        text: m.getDraft(${JSON.stringify(sid)}).text,
      };
    })()`)) as { value: string; text: string };
    await rep.check("H storage blocked: text typed during send survives from memory", async () => {
      expect(out.value, "composer value after confirm").toBe(" TYPED_BLOCKED");
      expect(out.text, "draft store memory value").toBe(" TYPED_BLOCKED");
      expect(pageErrors.length, `page errors=${JSON.stringify(pageErrors)}`).toBe(0);
    });
    await ctx2.close();
  }

  // ---- I) cleanupText never eats user edits made during the send -----------
  {
    const sid = await newSession("ownership edits");
    await openSession(page, appUrl, sid);
    await gate(page, { delayMs: 1200, seen: 0, done: 0, bodies: [], failAfterSend: false, failShellOnce: false, failCommandOnce: false });
    await page.fill("[data-oc-composer-input]", "TYPED_AGAIN");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "edit1 send seen");
    await page.fill("[data-oc-composer-input]", "TYPED_AGAINTYPED_AGAIN");
    await waitDone(page, 1);
    await sleep(150);
    const dup = await state(page);
    const sid2 = await newSession("ownership middle");
    await openSession(page, appUrl, sid2);
    await gate(page, { delayMs: 1200, seen: 0, done: 0, bodies: [], failAfterSend: false });
    await page.fill("[data-oc-composer-input]", "MIDDLE_SENTENCE");
    await page.locator("[data-oc-composer-input]").press("Enter");
    await waitSeen(page, 1, "edit2 send seen");
    await page.fill("[data-oc-composer-input]", "MIDDLE_USER_EDITSENTENCE");
    await waitDone(page, 1);
    await sleep(150);
    const mid = await state(page);
    await rep.check("I cleanupText preserves text typed again or edited mid-sentence during send", async () => {
      expect(dup.text ?? "", `duplicate typed copy=${JSON.stringify(dup.text)}`).toBe("TYPED_AGAIN");
      expect(mid.text ?? "", `middle edit kept=${JSON.stringify(mid.text)}`).toBe("USER_EDIT");
    });
  }

  // ---- J) second tab + handoff share the draft store, no stale copy --------
  {
    const sid = await newSession("ownership tabs");
    const ctxTabs = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await ctxTabs.addInitScript(INIT);
    const pageA = await ctxTabs.newPage();
    const pageB = await ctxTabs.newPage();
    await openSession(pageA, appUrl, sid);
    await pageA.fill("[data-oc-composer-input]", "TAB_A_TEXT");
    await openSession(pageB, appUrl, sid);
    await waitFor(async () => (await pageB.inputValue("[data-oc-composer-input]")) === "TAB_A_TEXT", {
      timeoutMs: 6000,
      intervalMs: 40,
      label: "second tab loads persisted draft",
    });
    await pageB.fill("[data-oc-composer-input]", "TAB_A_TEXT TAB_B");
    await waitFor(async () => (await pageA.inputValue("[data-oc-composer-input]")) === "TAB_A_TEXT TAB_B", {
      timeoutMs: 6000,
      intervalMs: 40,
      label: "first tab receives storage event update",
    });
    // Handoff typing while the composer is not focused goes through the store.
    await pageA.evaluate(`(() => {
      const el = document.querySelector("[data-oc-composer-input]");
      el.setSelectionRange(el.value.length, el.value.length);
      el.blur();
      document.body.focus();
      return true;
    })()`);
    await pageA.keyboard.type("H");
    await waitFor(async () => (await pageB.inputValue("[data-oc-composer-input]")) === "TAB_A_TEXT TAB_BH", {
      timeoutMs: 6000,
      intervalMs: 40,
      label: "handoff char reaches other tab draft",
    });
    await pageB.evaluate(`(() => { Object.assign(window.__gate, { delayMs: 1200, seen: 0, done: 0 }); return true; })()`);
    await pageB.locator("[data-oc-composer-input]").press("Enter");
    await waitFor(async () => (await state(pageB)).gate!.seen >= 1, {
      timeoutMs: 8000,
      intervalMs: 25,
      label: "tab B send seen",
    });
    await waitDone(pageB, 1);
    await waitFor(async () => (await pageA.inputValue("[data-oc-composer-input]")) === "", {
      timeoutMs: 6000,
      intervalMs: 40,
      label: "first tab clears after other tab sends",
    });
    await waitFor(async () => (await pageB.inputValue("[data-oc-composer-input]")) === "", {
      timeoutMs: 6000,
      intervalMs: 40,
      label: "sending tab clears",
    });
    const persisted = (await pageA.evaluate(
      `(() => { const m = JSON.parse(localStorage.getItem("webui.drafts") || "{}"); return m[${JSON.stringify(sid)}]?.text ?? ""; })()`,
    )) as string;
    await rep.check("J two tabs + handoff: storage sync shows edits and clears with no stale draft copy", async () => {
      expect(persisted, "persisted draft after send").toBe("");
    });
    await ctxTabs.close();
  }

  // ---- K) idle memory: closed/deleted sessions drop staged attachments -----
  {
    const sid = await newSession("ownership close");
    await openSession(page, appUrl, sid);
    await page.fill("[data-oc-composer-input]", "KEEP_DRAFT");
    await stageImage(page, "closed.png");
    await page.evaluate((s: string) => {
      (window as any).__opencodeUI.advanced.store.openSessionTab(s);
      return true;
    }, sid);
    const before = (await page.evaluate(`(async () => {
      const m = await import("/src/lib/draftStore.ts");
      return { atts: m.getDraft(${JSON.stringify(sid)}).attachments.length };
    })()`)) as { atts: number };
    await page.evaluate((s: string) => {
      (window as any).__opencodeUI.advanced.store.closeSessionTab(s);
      return true;
    }, sid);
    const afterClose = (await page.evaluate(`(async () => {
      const m = await import("/src/lib/draftStore.ts");
      const d = m.getDraft(${JSON.stringify(sid)});
      const persisted = JSON.parse(localStorage.getItem("webui.drafts") || "{}");
      return { atts: d.attachments.length, text: d.text, persisted: persisted[${JSON.stringify(sid)}]?.text ?? "" };
    })()`)) as { atts: number; text: string; persisted: string };
    const sid2 = await newSession("ownership delete");
    await openSession(page, appUrl, sid2);
    await page.fill("[data-oc-composer-input]", "DELETE_DRAFT");
    await stageImage(page, "deleted.png");
    await page.evaluate(async (s: string) => {
      await (window as any).__opencodeUI.advanced.store.deleteSession(s);
      return true;
    }, sid2);
    await sleep(250);
    const afterDelete = (await page.evaluate(`(async () => {
      const m = await import("/src/lib/draftStore.ts");
      const d = m.getDraft(${JSON.stringify(sid2)});
      const persisted = JSON.parse(localStorage.getItem("webui.drafts") || "{}");
      return { atts: d.attachments.length, text: d.text, persisted: persisted[${JSON.stringify(sid2)}]?.text ?? null };
    })()`)) as { atts: number; text: string; persisted: string | null };
    await rep.check("K closed/deleted sessions release attachments (and deleted clears draft)", async () => {
      expect(before.atts, "attachment staged before close").toBe(1);
      expect(afterClose.atts, "closed tab attachments released").toBe(0);
      expect(afterClose.text, "closed tab text draft kept").toBe("KEEP_DRAFT");
      expect(afterDelete.atts, "deleted session attachments released").toBe(0);
      expect(afterDelete.text, "deleted session draft cleared").toBe("");
      expect(afterDelete.persisted, "deleted session storage cleared").toBe(null);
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
