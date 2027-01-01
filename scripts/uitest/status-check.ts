#!/usr/bin/env bun
/**
 * status extension end-to-end check.
 *
 * Installs webui-extensions/status through the testkit (all strata), drives
 * the real Chromium strip, and uses the engine tool module itself as the
 * engine half. Covers milestone rendering, probe (file + command), prompt
 * check-in, pending permission/form suppression, backoff, disable, user-stop
 * and end-of-work clearing.
 */

import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, start, type TestkitHandle } from "../testkit/harness";

const ROOT = join(import.meta.dir, "..", "..");
const EXT_DIR = join(ROOT, "webui-extensions", "status");
const EVIDENCE = "/tmp/opencode/evidence/ext/status";
const require = createRequire(import.meta.url);

const rep = new Reporter();
let h: TestkitHandle | null = null;

interface ToolDef {
  name: string;
  execute: (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<{ output: string }>;
}
const tools = new Map<string, ToolDef>();
const hintTexts: string[] = [];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function loadEngineTool(): Promise<void> {
  const mod = require(join(EXT_DIR, "engine", "index.js")) as {
    id?: string;
    setup: (api: unknown) => Promise<unknown>;
  };
  expect(mod.id).toBe("status");
  const api = {
    tool: {
      transform: async (cb: (editor: { add: (t: ToolDef) => void }) => void) => {
        cb({ add: (t) => tools.set(t.name, t) });
        return { dispose: async () => undefined };
      },
    },
    session: {
      hook: async (name: string, cb: (m: { system: Array<{ type?: string; text?: string }> }) => void) => {
        if (name === "context") {
          const m = { system: [] as Array<{ type?: string; text?: string }> };
          cb(m);
          for (const s of m.system) if (typeof s.text === "string") hintTexts.push(s.text);
        }
        return { dispose: async () => undefined };
      },
    },
  };
  await mod.setup(api);
}

async function statusUpdate(args: Record<string, unknown>, sessionID: string): Promise<string> {
  const tool = tools.get("status_update");
  if (!tool) throw new Error("status_update tool not registered");
  const result = await tool.execute(args, {
    sessionID,
    signal: new AbortController().signal,
    progress: async () => undefined,
  });
  return result.output;
}

async function proxyJSON<T = unknown>(path: string, init?: RequestInit): Promise<{ status: number; text: string; json: T }> {
  const res = await fetch(`${h!.proxy.url}${path}`, init);
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    /* non-json */
  }
  return { status: res.status, json: json as T, text };
}

interface PublicStatus {
  sessionID: string;
  milestones: Array<{ title: string; percent: number; current?: string; state?: string }>;
  longTask: {
    label: string;
    probe?: string;
    probeCommand?: string;
    probeApproval?: "pending" | "approved" | "denied";
    probePercent?: number;
    declaredAt: number;
    lastCheckAt: number;
    nextCheckAt: number;
    unchangedChecks: number;
    lastCheckKind?: string;
    checksStopped?: "unchanged" | "expired" | "archived";
    checksStoppedAt?: number;
  } | null;
  updatedAt: number;
}

async function getStatus(sessionID: string): Promise<PublicStatus | undefined> {
  const res = await proxyJSON<{ data?: { statuses?: PublicStatus[] } }>("/api/webui/ext/status/statuses");
  return res.json.data?.statuses?.find((s) => s.sessionID === sessionID);
}

async function createSession(title: string): Promise<string> {
  const created = (await h!.client.createSession({
    title,
    location: { directory: h!.paths.cwd },
  })) as { id?: string };
  if (!created?.id) throw new Error(`createSession(${title}) returned no id`);
  return created.id;
}

async function setConfig(enabled: boolean, intervalMinutes: number): Promise<void> {
  const res = await proxyJSON("/api/webui/ext/status/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled, intervalMinutes }),
  });
  expect(res.status).toBe(200);
}

async function approveCommand(sessionID: string, command: string, allow = true): Promise<void> {
  const res = await proxyJSON("/api/webui/ext/status/approval", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionID, command, allow }),
  });
  expect(res.status, `approval route HTTP ${res.status}: ${res.text}`).toBe(200);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function findDeadPid(start = 9_000_000): number {
  let pid = start;
  while (pid < 9_100_000 && pidAlive(pid)) pid += 1;
  return pid;
}

function statusStatePath(): string {
  return join(h!.paths.state, "opencode-webui", "status", "state.json");
}

function writeStatusState(state: unknown): void {
  const file = statusStatePath();
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  chmodSync(file, 0o600);
}

try {
  h = await start({
    extensions: [EXT_DIR],
    artifactsDir: EVIDENCE,
    mockModel: { turns: [[{ text: "STATUS_CHECK_OK", chunkDelayMs: 5 }]] },
  });
  process.env.XDG_STATE_HOME = h.paths.state;
  rep.onFailure(() => {
    void h!.dumpArtifacts();
  });
  await loadEngineTool();

  const sid = await createSession("Status UI session");
  const progressFile = join(h.paths.cwd, "status-progress.txt");
  writeFileSync(progressFile, "22%");

  await rep.check("install + manifest settings + engine tool/hint", async () => {
    const manifest = await h!.client.extensionManifest();
    const entry = manifest.find((e) => e.id === "status") as { url?: string; settings?: unknown } | undefined;
    expect(Boolean(entry?.url), "status browser bundle url").toBe(true);
    const plugins = await h!.client.plugins();
    const plugin = plugins.find((p) => (p as { id?: string }).id === "status") as
      | { state?: { status?: string } }
      | undefined;
    expect(plugin?.state?.status).toBe("active");
    expect(tools.has("status_update"), "status_update tool registered").toBe(true);
    expect(hintTexts.join("\n")).toContain("tools.status_update");
    expect(hintTexts.join("\n")).toContain("long_task");
    const localManifest = JSON.parse(await Bun.file(join(EXT_DIR, "manifest.json")).text()) as {
      settings?: Array<{ key: string }>;
    };
    const keys = (localManifest.settings ?? []).map((s) => s.key).sort().join(",");
    expect(keys).toBe("enabled,intervalMinutes");
  });

  await rep.check("package ships the proxy/engine folder and browser hides without proxy health", async () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files?: string[] };
    expect(pkg.files?.includes("webui-extensions/status"), "package.json files ships status").toBe(true);
    const health = await proxyJSON<{ ok?: boolean; id?: string }>("/api/webui/ext/status/health");
    expect(health.status, `health HTTP ${health.status}`).toBe(200);
    expect(health.json.ok).toBe(true);
    expect(health.json.id).toBe("status");

    const mod = (await import(`${join(EXT_DIR, "index.tsx")}?health-gate=${Date.now()}`)) as {
      activate: (ctx: unknown) => Promise<void>;
    };
    const registered: unknown[] = [];
    const polled: unknown[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      await mod.activate({
        register: (entry: unknown) => registered.push(entry),
        poll: (opts: unknown) => {
          polled.push(opts);
          return () => undefined;
        },
        settings: { get: () => ({}), subscribe: () => () => undefined },
        onDispose: () => undefined,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(registered.length, "browser registers nothing when proxy health is missing").toBe(0);
    expect(polled.length, "browser starts no polling when proxy health is missing").toBe(0);
  });

  await rep.check("settings shows agent tool connection (bridge calls) and how to add it", async () => {
    const initial = await proxyJSON<{ data?: { engine?: { connected?: boolean; lastCallAt?: number | null } } }>(
      "/api/webui/ext/status/statuses",
    );
    expect(initial.status).toBe(200);
    expect(initial.json.data?.engine?.connected, "no bridge call yet").toBe(false);

    await h!.ui.goto("/");
    await h!.ui.clickText("Settings", { timeoutMs: 15_000 }).catch(async () => {
      await h!.ui.evaluate(`document.querySelector('button[title="Settings"]')?.click()`);
    });
    await h!.ui.waitForSelector(
      '[data-oc-ext-index-row][data-oc-ext-id="status"] [data-oc-ext-open]',
      { timeoutMs: 15_000 },
    );
    await h!.ui.click('[data-oc-ext-index-row][data-oc-ext-id="status"] [data-oc-ext-open]');
    await h!.ui.waitFor(`document.body.innerText.includes("Status agent tool")`, { timeoutMs: 15_000 });
    await h!.ui.waitForSelector("[data-status-engine]", { timeoutMs: 10_000 });
    await h!.ui.waitFor(
      `document.querySelector("[data-status-engine]")?.getAttribute("data-status-engine-connected") === "false"`,
      { timeoutMs: 10_000 },
    );
    const disconnected = await h!.ui.text("[data-status-engine]");
    expect(disconnected, "shows not connected").toContain("Agent tool not connected");
    expect(disconnected, "explains how to add the engine plugin").toContain("opencode.jsonc");
    expect(disconnected).toContain("plugin");
    expect(disconnected).toContain("restart");

    const sidConn = await createSession("Status engine connection session");
    const out = await statusUpdate(
      { milestones: [{ title: "Connection probe", percent: 1, state: "in_progress" }] },
      sidConn,
    );
    expect(out).toContain("Status updated");
    await h!.ui.waitFor(
      `document.querySelector("[data-status-engine]")?.getAttribute("data-status-engine-connected") === "true"`,
      { timeoutMs: 10_000 },
    );
    const connected = await h!.ui.text("[data-status-engine]");
    expect(connected, "shows connected after bridge call").toContain("Agent tool connected");
    expect(connected).toContain("engine half has called");
    const cfg = await proxyJSON<{ data?: { engine?: { connected?: boolean; lastCallAt?: number | null } } }>(
      "/api/webui/ext/status/statuses",
    );
    expect(cfg.json.data?.engine?.connected).toBe(true);
    expect((cfg.json.data?.engine?.lastCallAt ?? 0) > 0, "last bridge call timestamp recorded").toBe(true);
  });

  await rep.check("milestone strip above composer, click expands all milestones (rendered evidence)", async () => {
    await h!.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 30_000 });
    const out = await statusUpdate(
      {
        milestones: [
          { title: "Scaffold", percent: 100, state: "done" },
          { title: "Implement API", percent: 40, current: "writing handlers", state: "in_progress" },
          { title: "Tests", percent: 0, state: "pending" },
        ],
      },
      sid,
    );
    expect(out).toContain("Status updated");
    await h!.ui.waitForSelector("[data-status-strip]", { timeoutMs: 15_000 });
    const stripText = (await h!.ui.text("[data-status-strip]")) ?? "";
    expect(stripText).toContain("Implement API");
    expect(stripText).toContain("40%");
    expect(stripText).toContain("writing handlers");
    const aboveComposer = await h!.ui.evaluate<boolean>(`(() => {
      const strip = document.querySelector("[data-status-strip]");
      const composer = document.querySelector("[data-oc-composer]");
      if (!strip || !composer) return false;
      return strip.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top + 1;
    })()`);
    expect(aboveComposer, "status strip renders above the composer").toBe(true);
    const shot = await h!.ui.screenshot(join(EVIDENCE, "strip-compact.png"));
    console.log(`[evidence] ${shot}`);
    await h!.ui.click("[data-status-toggle]");
    await h!.ui.waitForSelector("[data-status-all]", { timeoutMs: 10_000 });
    const allText = (await h!.ui.text("[data-status-all]")) ?? "";
    expect(allText).toContain("Scaffold");
    expect(allText).toContain("Implement API");
    expect(allText).toContain("Tests");
    const shot2 = await h!.ui.screenshot(join(EVIDENCE, "strip-expanded.png"));
    console.log(`[evidence] ${shot2}`);
    await h!.ui.click("[data-status-toggle]");
  });

  await rep.check("file probe parses % and updates the rendered strip", async () => {
    await setConfig(true, 0.02);
    await statusUpdate(
      {
        milestones: [
          { title: "Scaffold", percent: 100, state: "done" },
          { title: "Implement API", percent: 40, current: "building", state: "in_progress" },
        ],
        long_task: { label: "Long build", probe: "file:status-progress.txt" },
      },
      sid,
    );
    await h!.waitFor(async () => {
      const st = await getStatus(sid);
      return st?.longTask?.probePercent === 22 ? st : false;
    }, { timeoutMs: 15_000, label: "file probe percent 22" });
    await h!.ui.waitFor(`document.body.innerText.includes("probe 22%")`, { timeoutMs: 15_000 });
    writeFileSync(progressFile, "37%");
    await h!.waitFor(async () => {
      const st = await getStatus(sid);
      return st?.longTask?.probePercent === 37 ? st : false;
    }, { timeoutMs: 15_000, label: "file probe percent 37" });
    const shot = await h!.ui.screenshot(join(EVIDENCE, "probe-37.png"));
    console.log(`[evidence] ${shot}`);

    // File probes only read regular files up to 1 MB.
    const largeFile = join(h!.paths.cwd, "status-large.txt");
    writeFileSync(largeFile, "99%" + "x".repeat(1024 * 1024 + 16));
    await statusUpdate(
      {
        milestones: [{ title: "Large file", percent: 10, state: "in_progress" }],
        long_task: { label: "Large probe", probe: "file:status-large.txt" },
      },
      sid,
    );
    await sleep(3_000);
    const largeStatus = await getStatus(sid);
    expect(largeStatus?.longTask?.probePercent === undefined, "file probe over 1 MB is ignored").toBe(true);
    expect(statSync(largeFile).size > 1024 * 1024).toBe(true);
  });

  await rep.check("command probe requires exact approval; deny does not run; changed command needs new approval", async () => {
    const markerFile = join(h!.paths.cwd, "cmd-probe-ran.txt");
    const command = `echo 55% > ${JSON.stringify(markerFile)}; echo 55%`;
    await statusUpdate(
      {
        milestones: [{ title: "Command work", percent: 50, current: "compiling", state: "in_progress" }],
        long_task: { label: "Cmd build", probe: `cmd:${command}` },
      },
      sid,
    );
    let st = await getStatus(sid);
    expect(st?.longTask?.probeCommand, "status exposes the exact command").toBe(command);
    expect(st?.longTask?.probeApproval, "command starts pending").toBe("pending");
    await h!.ui.waitForSelector("[data-status-approval]", { timeoutMs: 15_000 });
    expect(await h!.ui.text("[data-status-probe-command]")).toBe(command);
    expect(await h!.ui.text("[data-status-allow]")).toContain("Allow this check");
    expect(await h!.ui.text("[data-status-deny]")).toContain("Don't allow");
    await h!.ui.screenshot(join(EVIDENCE, "approval-pending.png"));

    // The check interval is 1.2s; without approval the command must not run
    // and the prompt check-in path is used instead.
    await sleep(3_200);
    expect(existsSync(markerFile), "unapproved command probe never runs").toBe(false);
    st = await getStatus(sid);
    expect(st?.longTask?.probePercent === undefined, "no probe percent before approval").toBe(true);
    expect(st?.longTask?.lastCheckKind, "pending command falls back to prompt check-in").toBe("prompt");

    await h!.ui.click("[data-status-allow]");
    await h!.waitFor(async () => {
      const s = await getStatus(sid);
      return s?.longTask?.probePercent === 55 ? s : false;
    }, { timeoutMs: 15_000, label: "approved command probe percent 55" });
    expect(existsSync(markerFile), "approved command probe ran").toBe(true);
    expect((await getStatus(sid))?.longTask?.probeApproval).toBe("approved");
    await h!.ui.waitFor(`document.querySelectorAll("[data-status-approval]").length === 0`, { timeoutMs: 10_000 });

    const backedOff = await h!.waitFor(async () => {
      const s = await getStatus(sid);
      if (!s?.longTask) return false;
      if (s.longTask.unchangedChecks >= 3) {
        const gap = s.longTask.nextCheckAt - s.longTask.lastCheckAt;
        return gap >= 15 * 60_000 - 1000 ? s : false;
      }
      return false;
    }, { timeoutMs: 20_000, label: "backoff to 15 minutes after 3 unchanged checks" });
    expect(backedOff.longTask?.lastCheckKind).toBe("probe");

    // A changed command needs a new approval and a denial keeps it from running.
    const deniedCmd = "echo 66%";
    await statusUpdate(
      {
        milestones: [{ title: "Command work", percent: 60, state: "in_progress" }],
        long_task: { label: "Cmd build 2", probe: `cmd:${deniedCmd}` },
      },
      sid,
    );
    await h!.ui.waitForSelector("[data-status-approval]", { timeoutMs: 15_000 });
    st = await getStatus(sid);
    expect(st?.longTask?.probeApproval, "changed command needs new approval").toBe("pending");
    expect(st?.longTask?.probePercent === undefined, "changed command had no old percent").toBe(true);
    await h!.ui.click("[data-status-deny]");
    await h!.waitFor(async () => {
      const s = await getStatus(sid);
      return s?.longTask?.probeApproval === "denied" ? s : false;
    }, { timeoutMs: 10_000, label: "command denied" });
    await sleep(2_000);
    expect((await getStatus(sid))?.longTask?.probePercent === undefined, "denied command never runs").toBe(true);
    await h!.ui.waitForSelector('[data-status-approval][data-status-approval-state="denied"]', { timeoutMs: 10_000 });
  });

  await rep.check("unprefixed probe is treated as a file path and never executed", async () => {
    await setConfig(true, 0.02);
    writeFileSync(join(h!.paths.cwd, "bare-progress.txt"), "84%");
    const fileOut = await statusUpdate(
      {
        milestones: [{ title: "Bare file", percent: 30, state: "in_progress" }],
        long_task: { label: "Bare file task", probe: "bare-progress.txt" },
      },
      sid,
    );
    expect(fileOut, "tool explains bare probe handling").toContain("treated as a file path");
    await h!.waitFor(async () => {
      const st = await getStatus(sid);
      return st?.longTask?.probePercent === 84 ? st : false;
    }, { timeoutMs: 15_000, label: "bare path read as file probe" });

    const marker = join(h!.paths.cwd, "bare-probe-ran.txt");
    const bareCmd = "echo 77% > bare-probe-ran.txt; echo 77%";
    const cmdOut = await statusUpdate(
      {
        milestones: [{ title: "Bare command", percent: 40, state: "in_progress" }],
        long_task: { label: "Bare command task", probe: bareCmd },
      },
      sid,
    );
    expect(cmdOut, "tool explains bare command-like probe").toContain("treated as a file path");
    await sleep(2_800);
    expect(existsSync(marker), "bare probe never executed").toBe(false);
    expect((await getStatus(sid))?.longTask?.probePercent === undefined, "bare non-file probe has no percent").toBe(true);
  });

  await rep.check("command probe timeout kills its process group and caps output at 64 KB", async () => {
    const sidProc = await createSession("Status process supervision");
    await setConfig(true, 0.02);
    const pidFile = join(h!.paths.cwd, `probe-child-${Date.now()}.pid`);
    const sleepCmd = `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`;
    await statusUpdate(
      {
        milestones: [{ title: "Supervise", percent: 20, state: "in_progress" }],
        long_task: { label: "Timeout command", probe: `cmd:${sleepCmd}` },
      },
      sidProc,
    );
    await approveCommand(sidProc, sleepCmd, true);
    await h!.waitFor(() => existsSync(pidFile), { timeoutMs: 10_000, label: "probe child launched" });
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(childPid) && childPid > 0, `child pid read (${childPid})`).toBe(true);
    await h!.waitFor(async () => {
      const st = await getStatus(sidProc);
      return st?.longTask && (st.longTask.lastCheckKind === "probe" || st.longTask.unchangedChecks > 0) ? st : false;
    }, { timeoutMs: 15_000, label: "timed out probe completed" });
    await sleep(400);
    expect(pidAlive(childPid), `timed-out child ${childPid} was killed with its process group`).toBe(false);

    // A percentage after the 64 KB cap must not be parsed.
    const hugeCmd = "yes x | head -c 70000; printf 91%";
    await statusUpdate(
      {
        milestones: [{ title: "Cap output", percent: 30, state: "in_progress" }],
        long_task: { label: "Huge output command", probe: `cmd:${hugeCmd}` },
      },
      sidProc,
    );
    await approveCommand(sidProc, hugeCmd, true);
    await h!.waitFor(async () => {
      const st = await getStatus(sidProc);
      return st?.longTask && st.longTask.lastCheckKind === "probe" && st.longTask.unchangedChecks > 0 ? st : false;
    }, { timeoutMs: 15_000, label: "huge-output probe completed" });
    expect((await getStatus(sidProc))?.longTask?.probePercent === undefined, "percent past 64 KB cap is ignored").toBe(true);
  });

  await rep.check("enabled=false pauses checks; re-enable resumes", async () => {
    await setConfig(false, 0.02);
    writeFileSync(progressFile, "11%");
    await statusUpdate(
      {
        milestones: [{ title: "Paused work", percent: 20, current: "idle", state: "in_progress" }],
        long_task: { label: "Paused build", probe: "file:status-progress.txt" },
      },
      sid,
    );
    await sleep(3_500);
    const whileOff = await getStatus(sid);
    expect(whileOff?.longTask?.probePercent === undefined, "probe did not run while disabled").toBe(true);
    await setConfig(true, 0.02);
    await h!.waitFor(async () => {
      const st = await getStatus(sid);
      return st?.longTask?.probePercent === 11 ? st : false;
    }, { timeoutMs: 15_000, label: "probe resumes after enabling" });
  });

  await rep.check("no probe: synthetic check-in prompt; pending question/permission never prompted; user message and work-end stop", async () => {
    const sidPrompt = await createSession("Status prompt session");
    await setConfig(true, 0.02);
    const eventsText = () => JSON.stringify(h!.client.events.all());
    const promptHits = (): number => {
      const text = eventsText();
      return (text.match(/Status check:/g) ?? []).length;
    };
    const baselinePromptHits = promptHits();

    // Pending form suppresses the prompt.
    const formRes = await proxyJSON<{ data?: { id?: string } }>(`/api/session/${encodeURIComponent(sidPrompt)}/form`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Blocking question",
        fields: [{ key: "answer", type: "string", title: "Answer" }],
      }),
    });
    expect(formRes.status, `form create HTTP ${formRes.status}`).toBe(200);
    const formID = formRes.json.data?.id ?? "";
    expect(Boolean(formID), "pending form created").toBe(true);
    await statusUpdate(
      {
        milestones: [{ title: "Waiting", percent: 10, state: "in_progress" }],
        long_task: { label: "Long no probe" },
      },
      sidPrompt,
    );
    await sleep(3_000);
    expect(promptHits() === baselinePromptHits, "no check-in prompt while a form is pending").toBe(true);
    // Delete the form → the prompt can fire.
    const delForm = await proxyJSON(`/api/session/${encodeURIComponent(sidPrompt)}/form/${encodeURIComponent(formID)}`, {
      method: "DELETE",
    });
    expect([200, 204].includes(delForm.status), `form delete HTTP ${delForm.status}`).toBe(true);
    const firstPrompt = await h!.waitFor(async () => {
      const msgs = JSON.stringify(await h!.client.messages(sidPrompt, { limit: 100 }));
      return promptHits() > baselinePromptHits || msgs.includes("Status check") ? true : false;
    }, { timeoutMs: 15_000, label: "synthetic status check-in prompt sent" });
    expect(firstPrompt).toBe(true);

    // Pending permission suppresses another prompt (the isolated engine
    // auto-allows by default, so set a session rule that asks first).
    const patch = await proxyJSON(`/api/session/${encodeURIComponent(sidPrompt)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: [{ action: "bash", resource: "*", effect: "ask" }] }),
    });
    expect([200, 204].includes(patch.status), `session permission rule HTTP ${patch.status}`).toBe(true);
    const permRes = await proxyJSON<{ data?: { id?: string } }>(`/api/session/${encodeURIComponent(sidPrompt)}/permission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "bash", resources: ["echo hi"] }),
    });
    expect(permRes.status, `permission create HTTP ${permRes.status}`).toBe(200);
    const permID = permRes.json.data?.id ?? "";
    expect(Boolean(permID), "pending permission created").toBe(true);
    await sleep(300);
    const pendingPerms = await h!.client.sessionPermissions(sidPrompt);
    expect(pendingPerms.some((p) => (p as { id?: string }).id === permID), "permission is pending").toBe(true);
    const before = promptHits();
    const beforeMsgs = JSON.stringify(await h!.client.messages(sidPrompt, { limit: 100 }));
    const beforeCount = (beforeMsgs.match(/Status check/g) ?? []).length;
    await sleep(3_000);
    const afterMsgs = JSON.stringify(await h!.client.messages(sidPrompt, { limit: 100 }));
    const afterCount = (afterMsgs.match(/Status check/g) ?? []).length;
    expect(promptHits() === before && afterCount === beforeCount, "no check-in prompt while a permission is pending").toBe(true);
    // Clear permission by rejecting it.
    const reply = await proxyJSON(`/api/session/${encodeURIComponent(sidPrompt)}/permission/${encodeURIComponent(permID)}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "reject", message: null }),
    });
    expect([200, 204].includes(reply.status), `permission reply HTTP ${reply.status}`).toBe(true);

    // A real user message stops the long task.
    await h!.client.prompt(sidPrompt, "user takes over");
    await h!.waitFor(async () => {
      const st = await getStatus(sidPrompt);
      return st ? st.longTask === null : false;
    }, { timeoutMs: 10_000, label: "user message stopped long task" });

    // Ending the work via all milestones done clears long_task.
    await statusUpdate(
      {
        milestones: [{ title: "Done work", percent: 100, state: "done" }],
        long_task: { label: "Ending", probe: "cmd:echo 90%" },
      },
      sidPrompt,
    );
    // all-done is cleared immediately at update time.
    const doneStatus = await getStatus(sidPrompt);
    expect(doneStatus?.longTask === null, "all-done milestones clear long_task").toBe(true);

    // Omitting long_task clears it too.
    await statusUpdate(
      {
        milestones: [{ title: "Partial", percent: 50, state: "in_progress" }],
        long_task: { label: "To be cleared", probe: "cmd:echo 10%" },
      },
      sidPrompt,
    );
    expect((await getStatus(sidPrompt))?.longTask !== null, "long task declared").toBe(true);
    await statusUpdate(
      {
        milestones: [{ title: "Partial", percent: 60, state: "in_progress" }],
      },
      sidPrompt,
    );
    expect((await getStatus(sidPrompt))?.longTask === null, "omitted long_task clears probing").toBe(true);
  });

  await rep.check("checks stop after 8 unchanged checks, 24h or archive; Resume checks restarts", async () => {
    const sidStop = await createSession("Status stop session");
    await h!.ui.goto(`/session/${encodeURIComponent(sidStop)}`);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 15_000 });
    writeFileSync(progressFile, "22%");
    await statusUpdate(
      {
        milestones: [{ title: "Stop work", percent: 50, state: "in_progress" }],
        long_task: { label: "Stop build", probe: "file:status-progress.txt" },
      },
      sidStop,
    );
    // The browser half syncs manifest defaults when a page activates, which
    // reschedules the task to 5 minutes. Wait for activation/render, then set
    // the fast test interval.
    await h!.ui.waitForSelector("[data-status-strip]", { timeoutMs: 10_000 });
    await sleep(300);
    await setConfig(true, 0.02);
    await h!.waitFor(async () => {
      const st = await getStatus(sidStop);
      return st?.longTask?.probePercent === 22 ? st : false;
    }, { timeoutMs: 15_000, label: "stop-test file probe 22" });

    const stateFile = statusStatePath();
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as {
      statuses: Record<string, { longTask?: { unchangedChecks?: number; nextCheckAt?: number; declaredAt?: number; checksStopped?: string } }>;
    };
    const rec = raw.statuses[sidStop];
    expect(Boolean(rec?.longTask), "stop test long task exists").toBe(true);
    rec!.longTask!.unchangedChecks = 7;
    rec!.longTask!.nextCheckAt = Date.now() - 10;
    writeStatusState(raw);
    const stopped = await h!.waitFor(async () => {
      const st = await getStatus(sidStop);
      return st?.longTask?.checksStopped === "unchanged" ? st : false;
    }, { timeoutMs: 10_000, label: "checks stop after 8 unchanged" });
    expect((stopped.longTask?.unchangedChecks ?? 0) >= 8, "stopped at 8 unchanged checks").toBe(true);
    await h!.ui.waitForSelector("[data-status-stopped]", { timeoutMs: 10_000 });
    expect(await h!.ui.text("[data-status-stopped]")).toContain("Checks stopped");
    expect(await h!.ui.text("[data-status-resume]")).toContain("Resume checks");
    const stoppedShot = await h!.ui.screenshot(join(EVIDENCE, "checks-stopped.png"));
    console.log(`[evidence] ${stoppedShot}`);
    await h!.ui.click("[data-status-resume]");
    await h!.waitFor(async () => {
      const st = await getStatus(sidStop);
      return st?.longTask && !st.longTask.checksStopped && st.longTask.declaredAt > Date.now() - 10_000 ? st : false;
    }, { timeoutMs: 10_000, label: "Resume checks clears stopped state" });
    await h!.ui.waitFor(`!document.querySelector("[data-status-stopped]")`, { timeoutMs: 10_000 });

    // 24h limit is enforced even when nextCheckAt is in the future.
    const rawExpire = JSON.parse(readFileSync(stateFile, "utf8")) as typeof raw;
    const recExpire = rawExpire.statuses[sidStop]!.longTask!;
    recExpire.declaredAt = Date.now() - 24 * 60 * 60_000 - 1_000;
    recExpire.nextCheckAt = Date.now() + 60_000;
    writeStatusState(rawExpire);
    await h!.waitFor(async () => {
      const st = await getStatus(sidStop);
      return st?.longTask?.checksStopped === "expired" ? st : false;
    }, { timeoutMs: 10_000, label: "checks stop after 24h" });
    await h!.ui.waitForSelector('[data-status-stopped][data-status-stop-reason="expired"]', { timeoutMs: 10_000 });
    const resumeRes = await proxyJSON("/api/webui/ext/status/resume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionID: sidStop }),
    });
    expect(resumeRes.status, `resume route HTTP ${resumeRes.status}`).toBe(200);
    const resumed = await getStatus(sidStop);
    expect(resumed?.longTask?.checksStopped === undefined, "resume clears the 24h stop").toBe(true);
    expect((resumed?.longTask?.declaredAt ?? 0) > Date.now() - 10_000, "resume restarts the declaration window").toBe(true);

    // Archiving stops checks and keeps the strip state; deleting removes it.
    const sidArch = await createSession("Status archive session");
    await h!.ui.goto(`/session/${encodeURIComponent(sidArch)}`);
    await statusUpdate(
      {
        milestones: [{ title: "Archive work", percent: 30, state: "in_progress" }],
        long_task: { label: "Archive build", probe: "file:status-progress.txt" },
      },
      sidArch,
    );
    await h!.ui.waitForSelector("[data-status-strip]", { timeoutMs: 10_000 });
    // The current engine contract has no archive route (session.update accepts
    // title/metadata/permissions only). Exercise the proxy event tap with an
    // archived session.updated event from a separate extension module instance
    // sharing the same XDG_STATE_HOME.
    const serverMod = (await import(join(EXT_DIR, "server.ts"))) as {
      default: {
        onEvent: (evt: { type?: string; data?: unknown }) => void;
        dispose?: () => void;
      };
    };
    try {
      serverMod.default.onEvent({
        type: "session.updated",
        data: { sessionID: sidArch, info: { id: sidArch, time: { archived: Date.now() } } },
      });
      await h!.waitFor(async () => {
        const st = await getStatus(sidArch);
        return st?.longTask?.checksStopped === "archived" ? st : false;
      }, { timeoutMs: 10_000, label: "archive stops checks" });
      await h!.ui.waitForSelector('[data-status-stopped][data-status-stop-reason="archived"]', { timeoutMs: 10_000 });
      const archiveShot = await h!.ui.screenshot(join(EVIDENCE, "checks-stopped-archived.png"));
      console.log(`[evidence] ${archiveShot}`);
      await h!.client.deleteSession(sidArch);
      await h!.waitFor(async () => (await getStatus(sidArch)) === undefined, {
        timeoutMs: 10_000,
        label: "deleted session status removed",
      });
    } finally {
      try {
        serverMod.default.dispose?.();
      } catch {
        /* already disposed */
      }
    }
  });

  await rep.check("tick re-loads state after awaited engine checks before acting", async () => {
    const tmpRoot = `/tmp/opencode/status-race-${process.pid}-${Date.now()}`;
    const stateDir = join(tmpRoot, "opencode-webui", "status");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const stateFile = join(stateDir, "state.json");
    const marker = join(tmpRoot, "stale-command-ran.txt");
    const command = `echo 88% > ${JSON.stringify(marker)}; echo 88%`;
    const sessionID = "ses_race_status";
    const now = Date.now();
    const savedEnv = {
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      WEBUI_ENGINE_URL: process.env.WEBUI_ENGINE_URL,
      WEBUI_ENGINE_PASSWORD: process.env.WEBUI_ENGINE_PASSWORD,
      WEBUI_SANDBOX: process.env.WEBUI_SANDBOX,
    };
    writeFileSync(
      stateFile,
      JSON.stringify({
        statuses: {
          [sessionID]: {
            sessionID,
            milestones: [{ title: "Race task", percent: 10, state: "in_progress" }],
            longTask: {
              label: "Race task",
              probe: `cmd:${command}`,
              declaredAt: now,
              lastCheckAt: now,
              nextCheckAt: now - 1,
              unchangedChecks: 0,
              lastFingerprint: `Race task|10||in_progress;probe:`,
            },
            updatedAt: now,
            probeApprovals: { [command]: "approved" },
          },
        },
        config: { enabled: true, intervalMinutes: 5 },
      }),
      { mode: 0o600 },
    );
    chmodSync(stateFile, 0o600);

    let pendingStarted!: () => void;
    const pendingStartedPromise = new Promise<void>((resolve) => {
      pendingStarted = resolve;
    });
    let releasePending!: () => void;
    const releasePendingPromise = new Promise<void>((resolve) => {
      releasePending = resolve;
    });
    let syntheticCount = 0;
    const fakeEngine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/api/session/active") return Response.json({ data: {} });
        if (u.pathname === `/api/session/${sessionID}/permission`) {
          pendingStarted();
          await releasePendingPromise;
          return Response.json({ data: [] });
        }
        if (u.pathname === `/api/session/${sessionID}/form`) return Response.json({ data: [] });
        if (u.pathname === `/api/session/${sessionID}/synthetic`) {
          syntheticCount += 1;
          return Response.json({ data: {} });
        }
        if (u.pathname === `/api/session/${sessionID}`) {
          return Response.json({ data: { location: { directory: tmpRoot } } });
        }
        return Response.json({ data: [] });
      },
    });
    let disposeFn: (() => void) | undefined;
    try {
      process.env.XDG_STATE_HOME = tmpRoot;
      process.env.WEBUI_ENGINE_URL = `http://127.0.0.1:${Number(fakeEngine.port)}`;
      delete process.env.WEBUI_ENGINE_PASSWORD;
      delete process.env.WEBUI_SANDBOX;
      const imported = (await import(join(EXT_DIR, "server.ts"))) as {
        default: {
          pollers?: Array<{ id: string; run: () => unknown }>;
          dispose?: () => void;
        };
      };
      disposeFn = imported.default.dispose;
      const poller = imported.default.pollers?.find((p) => p.id === "long-task-watch");
      expect(Boolean(poller), "long-task-watch poller exists").toBe(true);
      const tickPromise = Promise.resolve(poller!.run());
      await pendingStartedPromise;
      // Clear the long task while the poller is still awaiting engine checks.
      const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
        statuses: Record<string, { longTask: unknown }>;
      };
      state.statuses[sessionID]!.longTask = null;
      writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
      chmodSync(stateFile, 0o600);
      releasePending();
      await tickPromise;
      expect(existsSync(marker), "no stale approved command runs after the task was cleared mid-check").toBe(false);
      expect(syntheticCount, "no stale check-in prompt is sent after clear").toBe(0);
    } finally {
      releasePending();
      try {
        disposeFn?.();
      } catch {
        /* already stopped */
      }
      fakeEngine.stop(true);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await rep.check("bridge recovery: sandbox owns bridge.sandbox.json, rewrites missing/dead, keeps main sentinel", async () => {
    const stateDir = join(h!.paths.state, "opencode-webui", "status");
    const sandboxFile = join(stateDir, "bridge.sandbox.json");
    const mainFile = join(stateDir, "bridge.json");
    const original = JSON.parse(readFileSync(sandboxFile, "utf8")) as { url: string; token: string; pid: number };
    expect(pidAlive(original.pid), "status sandbox bridge owner pid is alive").toBe(true);
    const sidBridge = await createSession("Status bridge recovery session");
    const mainSentinel = JSON.stringify({
      url: "http://127.0.0.1:1",
      token: "status-main-owner-sentinel",
      pid: findDeadPid(),
    });
    writeFileSync(mainFile, mainSentinel, { mode: 0o600 });
    chmodSync(mainFile, 0o600);
    try {
      const first = await statusUpdate(
        { milestones: [{ title: "Bridge sentinel", percent: 10, state: "in_progress" }] },
        sidBridge,
      );
      expect(first, "engine tool reaches sandbox bridge while main sentinel is dead").toContain("Status updated");
      await sleep(1_200);
      expect(readFileSync(mainFile, "utf8"), "sandbox never rewrites main bridge.json").toBe(mainSentinel);

      unlinkSync(sandboxFile);
      await h!.waitFor(() => existsSync(sandboxFile), { timeoutMs: 5_000, label: "status sandbox bridge rewritten after delete" });
      const rewritten = JSON.parse(readFileSync(sandboxFile, "utf8")) as { url: string; token: string; pid: number };
      expect(rewritten.pid === original.pid && rewritten.token === original.token, "rewritten with the live owner token").toBe(true);
      const afterDelete = await statusUpdate(
        { milestones: [{ title: "Bridge deleted", percent: 11, state: "in_progress" }] },
        sidBridge,
      );
      expect(afterDelete, "engine tool works after bridge file was deleted").toContain("Status updated");

      const deadPid = findDeadPid();
      writeFileSync(
        sandboxFile,
        JSON.stringify({ url: "http://127.0.0.1:1", token: "status-dead-owner", pid: deadPid }),
        { mode: 0o600 },
      );
      chmodSync(sandboxFile, 0o600);
      await h!.waitFor(() => {
        try {
          const now = JSON.parse(readFileSync(sandboxFile, "utf8")) as { token?: string; pid?: number };
          return now.token === original.token && now.pid === original.pid && pidAlive(Number(now.pid));
        } catch {
          return false;
        }
      }, { timeoutMs: 5_000, label: "status sandbox bridge rewritten after dead owner" });
      const afterDead = await statusUpdate(
        { milestones: [{ title: "Bridge dead owner", percent: 12, state: "in_progress" }] },
        sidBridge,
      );
      expect(afterDead, "engine tool works after dead-pid bridge overwrite").toContain("Status updated");
      expect(readFileSync(mainFile, "utf8"), "main bridge.json sentinel survives recovery").toBe(mainSentinel);
    } finally {
      if (existsSync(mainFile)) unlinkSync(mainFile);
    }

    const tempRoot = `/tmp/opencode/status-bridge-${process.pid}-${Date.now()}`;
    const tempDir = join(tempRoot, "opencode-webui", "status");
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const tempMain = join(tempDir, "bridge.json");
    const tempSandbox = join(tempDir, "bridge.sandbox.json");
    const tempSentinel = JSON.stringify({
      url: "http://127.0.0.1:1",
      token: "status-temp-main-owner",
      pid: findDeadPid(),
    });
    writeFileSync(tempMain, tempSentinel, { mode: 0o600 });
    chmodSync(tempMain, 0o600);
    const savedEnv = {
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      WEBUI_SANDBOX: process.env.WEBUI_SANDBOX,
      WEBUI_ENGINE_URL: process.env.WEBUI_ENGINE_URL,
      WEBUI_ENGINE_PASSWORD: process.env.WEBUI_ENGINE_PASSWORD,
    };
    let sandboxModule: { default: { dispose?: () => void } } | undefined;
    try {
      process.env.XDG_STATE_HOME = tempRoot;
      process.env.WEBUI_SANDBOX = "1";
      delete process.env.WEBUI_ENGINE_URL;
      delete process.env.WEBUI_ENGINE_PASSWORD;
      sandboxModule = (await import(`${join(EXT_DIR, "server.ts")}?sandbox-bridge=${Date.now()}`)) as typeof sandboxModule;
      expect(existsSync(tempSandbox), "sandbox start writes bridge.sandbox.json").toBe(true);
      const tempBridge = JSON.parse(readFileSync(tempSandbox, "utf8")) as { token?: string; pid?: number };
      expect(tempBridge.pid, "sandbox bridge points at this process").toBe(process.pid);
      expect(tempBridge.token === "status-temp-main-owner", "sandbox bridge has its own token").toBe(false);
      expect(readFileSync(tempMain, "utf8"), "sandbox start leaves main bridge.json alone").toBe(tempSentinel);
      sandboxModule?.default.dispose?.();
      sandboxModule = undefined;
      expect(existsSync(tempSandbox), "sandbox stop deletes its own bridge file").toBe(false);
      expect(readFileSync(tempMain, "utf8"), "sandbox stop leaves main bridge.json alone").toBe(tempSentinel);
    } finally {
      try {
        sandboxModule?.default.dispose?.();
      } catch {
        /* already stopped */
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  await rep.check("artifacts saved", async () => {
    const { dir, files } = await h!.dumpArtifacts();
    console.log(`[artifacts] ${dir}\n  ${files.join("\n  ")}`);
  });
} catch (err) {
  rep.rows.push({
    label: "SETUP/teardown (fatal)",
    status: "FAIL",
    detail: (err instanceof Error ? (err.stack ?? err.message) : String(err)).slice(0, 3_000),
  });
  if (h) await h.dumpArtifacts().catch(() => undefined);
} finally {
  await h?.stop();
}

process.exit(rep.print("status check"));
