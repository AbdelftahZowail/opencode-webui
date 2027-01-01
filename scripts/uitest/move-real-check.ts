#!/usr/bin/env bun
/**
 * Real-engine move check: two isolated OpenCode v2 engines + proxies from
 * scripts/testkit/harness.ts, scripted mock models from scripts/testkit/mockModel.ts.
 *
 * Covers: real session export/import shape, an engine rejecting import of an
 * existing id (409), moving a git session with turns/tool calls/subagent child
 * between machines, notes and continuation on the destination, moving back to
 * update the same session, and loading server/machineEnginePlugin.ts in the
 * real engines with all three tools executing.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { start, type TestkitHandle } from "../testkit/harness";
import type { MockModelScript } from "../testkit/mockModel";
import {
  MACHINE_ENGINE_PLUGIN_ID,
  MACHINE_ENGINE_PLUGIN_PACKAGE_JSON,
  MACHINE_ENGINE_PLUGIN_SOURCE,
} from "../../server/machineEnginePlugin";

const EVIDENCE_DIR = "/tmp/opencode/evidence/move-real";
const SCRATCH = `/tmp/opencode/webui-move-real-check-${process.pid}`;
const A_ROOT = join(SCRATCH, "A");
const B_ROOT = join(SCRATCH, "B");
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
};

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    const line = `FAIL ${name}${detail ? ` — ${detail}` : ""}`;
    failures.push(line);
    console.log(line);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs: number, stepMs = 150): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(stepMs);
  }
  return false;
}

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Move Real Test", "-c", "user.email=move-real@example.test", ...args],
    { cwd, env: { ...process.env, ...GIT_ENV }, stdout: "pipe", stderr: "pipe" },
  );
  const out = new TextDecoder().decode(proc.stdout);
  const err = new TextDecoder().decode(proc.stderr);
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${err.slice(0, 400)}`);
  return out.replace(/\s+$/, "");
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-q", "-b", "main"]);
  runGit(dir, ["config", "core.fileMode", "true"]);
  runGit(dir, ["remote", "add", "origin", "https://example.test/org/realapp.git"]);
}

function commitAll(dir: string, msg: string): string {
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-q", "-m", msg]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

function cloneAtBase(dest: string, source: string, base: string): void {
  initRepo(dest);
  runGit(dest, ["fetch", "-q", source, base]);
  runGit(dest, ["checkout", "-q", "-B", "main", "FETCH_HEAD"]);
}

interface Json {
  [key: string]: unknown;
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: Json; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: Json = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Json;
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text };
}

async function postJson(url: string, body: unknown): Promise<{ status: number; body: Json; text: string }> {
  return fetchJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function startIsolated(root: string, artifactsDir: string, mockModel: MockModelScript): Promise<TestkitHandle> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  try {
    return await start({
      root,
      artifactsDir,
      env: { HOME: root },
      mockModel,
      timeouts: { engineMs: 90_000, proxyMs: 60_000 },
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

async function installMachinePlugin(h: TestkitHandle, root: string): Promise<boolean> {
  const cfgFile = join(h.paths.config, "opencode", "opencode.jsonc");
  const cfg = JSON.parse(readFileSync(cfgFile, "utf8")) as Record<string, unknown>;
  const pluginDir = join(root, "managed-plugins", MACHINE_ENGINE_PLUGIN_ID);
  mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(pluginDir, "index.js"), MACHINE_ENGINE_PLUGIN_SOURCE);
  writeFileSync(join(pluginDir, "package.json"), MACHINE_ENGINE_PLUGIN_PACKAGE_JSON);
  cfg.plugin = [pluginDir];
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  await h.restartEngine();
  return await pollUntil(async () => {
    const plugins = (await h.client.plugins()) as Array<{ id?: string; state?: { status?: string } }>;
    return plugins.some((p) => p.id === MACHINE_ENGINE_PLUGIN_ID && p.state?.status === "active");
  }, 40_000, 400);
}

async function pairProxies(a: TestkitHandle, b: TestkitHandle): Promise<{ idA: string; idB: string }> {
  const ma = await fetchJson(`${a.proxy.url}/api/webui/machines`);
  const mb = await fetchJson(`${b.proxy.url}/api/webui/machines`);
  const idA = String(((ma.body.self as Json | undefined)?.id) ?? "");
  const idB = String(((mb.body.self as Json | undefined)?.id) ?? "");
  const inv = await postJson(`${a.proxy.url}/api/webui/machines/invite`, {});
  const join = await postJson(`${b.proxy.url}/api/webui/machines/join`, { invite: String(inv.body.invite ?? "") });
  const online = await pollUntil(async () => {
    const x = await fetchJson(`${a.proxy.url}/api/webui/machines`);
    const y = await fetchJson(`${b.proxy.url}/api/webui/machines`);
    const xm = Array.isArray(x.body.machines) ? (x.body.machines as Array<Record<string, unknown>>) : [];
    const ym = Array.isArray(y.body.machines) ? (y.body.machines as Array<Record<string, unknown>>) : [];
    return (
      xm.some((m) => m.id === idB && m.online === true) &&
      ym.some((m) => m.id === idA && m.online === true)
    );
  }, 20_000, 150);
  if (inv.status !== 200 || join.status !== 200 || !online) {
    throw new Error(`pairing failed inv=${inv.status} join=${join.status} online=${online}`);
  }
  return { idA, idB };
}

interface ExportShape {
  info: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
}

async function getExport(proxyUrl: string, sessionID: string): Promise<{ status: number; data: ExportShape | null; raw: unknown }> {
  const r = await fetchJson(`${proxyUrl}/api/experimental/session/${encodeURIComponent(sessionID)}/export`);
  const outer = r.body.data && typeof r.body.data === "object" ? (r.body.data as Json) : null;
  if (!outer || !outer.info || !Array.isArray(outer.messages)) return { status: r.status, data: null, raw: r.body };
  return {
    status: r.status,
    data: { info: outer.info as Record<string, unknown>, messages: outer.messages as Array<Record<string, unknown>> },
    raw: outer,
  };
}

function hasMessageText(messages: Array<Record<string, unknown>>, needle: string): boolean {
  return JSON.stringify(messages).includes(needle);
}

function syntheticTexts(messages: Array<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type === "synthetic" && typeof m.text === "string") out.push(m.text);
  }
  return out;
}

function toolNames(messages: Array<Record<string, unknown>>): string[] {
  const names: string[] = [];
  for (const m of messages) {
    if (m.type === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content as Array<Record<string, unknown>>) {
        if (c.type === "tool" && typeof c.name === "string") names.push(c.name);
      }
    }
  }
  return names;
}

async function waitMoveDone(
  source: TestkitHandle,
  sourceSessionID: string,
  expectedBy: "user" | "agent",
  timeoutMs = 60_000,
): Promise<Record<string, unknown> | null> {
  let found: Record<string, unknown> | null = null;
  await pollUntil(async () => {
    const r = await fetchJson(`${source.proxy.url}/api/webui/machines/moves`);
    const moves = Array.isArray(r.body.moves) ? (r.body.moves as Array<Record<string, unknown>>) : [];
    const m = moves.find((x) => x.sessionID === sourceSessionID);
    if (m && (m.step === "done" || m.step === "failed" || m.step === "cancelled")) {
      found = m;
      return true;
    }
    return false;
  }, timeoutMs, 250);
  if (found && (found as Record<string, unknown>).by !== expectedBy) return found;
  return found;
}

let hA: TestkitHandle | null = null;
let hB: TestkitHandle | null = null;

try {
  // A's scripted turns (global per engine request stream).
  const A_SCRIPT: MockModelScript = {
    chunkSize: 64,
    chunkDelayMs: 1,
    turns: [
      // main session P1: machines_list plugin tool
      [{ tool: { name: "machines_list", args: {} } }],
      [{ text: "A_MACHINES_LISTED" }],
      // main session P2: shell tool call
      [{ tool: { name: "shell", args: { command: "echo REAL_SHELL_OK" } } }],
      [{ text: "A_SHELL_DONE" }],
      // main session P3: subagent child (background) + parent after child
      [{ tool: { name: "subagent", args: { agent: "general", description: "child work", prompt: "Child does real work" } } }],
      [{ text: "A_SUBAGENT_PHASE" }],
      [{ text: "A_SUBAGENT_PHASE" }],
      [{ text: "A_AFTER_SUBAGENT_RESULT" }],
      // main session move back continuation
      [{ text: "A_MOVED_BACK_CONTINUED" }],
      // plugin session_move continuation on A
      [{ text: "A_PLUGIN_MOVE_CONTINUED" }],
      // focused move-limits scenario: one turn for its fresh session
      [{ text: "A_LIMITS_WORK" }],
    ],
  };

  hA = await startIsolated(A_ROOT, join(EVIDENCE_DIR, "artifacts-A"), A_SCRIPT);
  check("real A engine+proxy boot isolated", (await hA.client.ready()).ok === true, hA.proxy.url);
  const pluginA = await installMachinePlugin(hA, A_ROOT);
  check("real A engine loads server/machineEnginePlugin.ts plugin active", pluginA);
  const aMachines = await fetchJson(`${hA.proxy.url}/api/webui/machines`);
  const aSelf = (aMachines.body.self ?? {}) as Json;
  const idA = String(aSelf.id ?? "");
  check(
    "real A machines self uses isolated HOME and machine id",
    idA.startsWith("mch_") && aSelf.home === A_ROOT,
    `id=${idA} home=${String(aSelf.home)}`,
  );

  // Build B's script now that A's machine id is known.
  const extraSourcePath = join(A_ROOT, "extra-source.txt");
  mkdirSync(A_ROOT, { recursive: true });
  writeFileSync(extraSourcePath, "extra fetched content\n");
  const B_SCRIPT: MockModelScript = {
    chunkSize: 64,
    chunkDelayMs: 1,
    turns: [
      // main session continuation after move A -> B
      [{ text: "B_MAIN_CONTINUED" }],
      // explicit prompt on B: machine_get_files plugin tool
      [{ tool: { name: "machine_get_files", args: { from: idA, paths: [extraSourcePath], destination: "fetched-from-a" } } }],
      [{ text: "B_GET_FILES_DONE" }],
      // plugin session_move tool moves a fresh session to A
      [{ tool: { name: "session_move", args: { to: idA, instruction: "PLUGIN_MOVE_CONTINUATION" } } }],
      [{ text: "B_PLUGIN_MOVE_SCHEDULED" }],
    ],
  };

  hB = await startIsolated(B_ROOT, join(EVIDENCE_DIR, "artifacts-B"), B_SCRIPT);
  check("real B engine+proxy boot isolated", (await hB.client.ready()).ok === true, hB.proxy.url);
  const pluginB = await installMachinePlugin(hB, B_ROOT);
  check("real B engine loads server/machineEnginePlugin.ts plugin active", pluginB);
  const { idB } = await pairProxies(hA, hB);
  check("real proxies pair and see each other online", idA !== idB && idB.startsWith("mch_"));

  // Real repo fixture on A, cloned base on B.
  const repoA = join(A_ROOT, "work", "realapp");
  const repoB = join(B_ROOT, "work", "realapp");
  initRepo(repoA);
  writeFileSync(join(repoA, "app.txt"), "base\n");
  writeFileSync(join(repoA, ".gitignore"), ".env\n");
  const base = commitAll(repoA, "base");
  cloneAtBase(repoB, repoA, base);
  writeFileSync(join(repoA, "app.txt"), "dirty on A\n");
  writeFileSync(join(repoA, "new file.txt"), "untracked from A\n");
  writeFileSync(join(repoA, ".env"), "REAL_SECRET=1\n");

  // Main real session on A. P1: plugin machines_list tool (real model turn).
  const created = await hA!.client.createSession({ location: { directory: repoA }, title: "Real move session" });
  const sessionID = String(created.id);
  const mainA1 = await postJson(`${hA!.proxy.url}/api/session/${sessionID}/prompt`, { text: "P1 list machines" });
  check("real session P1 prompt accepted", mainA1.status === 200, `status=${mainA1.status} ${mainA1.text.slice(0, 120)}`);
  await hA!.client.waitIdle(sessionID, { requireRunning: true, timeoutMs: 60_000 });
  const expBeforeP2 = await getExport(hA!.proxy.url, sessionID);
  check(
    "real engine exported shape {data:{info,messages}} and machines_list tool ran",
    expBeforeP2.status === 200 &&
      expBeforeP2.data !== null &&
      expBeforeP2.data.info.id === sessionID &&
      expBeforeP2.data.messages.length > 0 &&
      hasMessageText(expBeforeP2.data.messages, "A_MACHINES_LISTED") &&
      toolNames(expBeforeP2.data.messages).includes("machines_list") &&
      hasMessageText(expBeforeP2.data.messages, idA) &&
      hasMessageText(expBeforeP2.data.messages, idB),
    `msgs=${expBeforeP2.data?.messages.length} tools=${toolNames(expBeforeP2.data?.messages ?? []).join(",")}`,
  );

  // P2: real shell tool call in a second turn.
  await postJson(`${hA!.proxy.url}/api/session/${sessionID}/prompt`, { text: "P2 run shell" });
  await hA!.client.waitIdle(sessionID, { requireRunning: true, timeoutMs: 60_000 });
  const expBeforeP3 = await getExport(hA!.proxy.url, sessionID);
  check(
    "real session second turn ran shell tool and returned output",
    expBeforeP3.data !== null &&
      toolNames(expBeforeP3.data.messages).includes("shell") &&
      hasMessageText(expBeforeP3.data.messages, "REAL_SHELL_OK") &&
      hasMessageText(expBeforeP3.data.messages, "A_SHELL_DONE"),
    toolNames(expBeforeP3.data?.messages ?? []).join(","),
  );

  // P3: subagent child created by real engine, child answers, parent gets result.
  await postJson(`${hA!.proxy.url}/api/session/${sessionID}/prompt`, { text: "P3 start a subagent" });
  await hA!.client.waitIdle(sessionID, { requireRunning: true, timeoutMs: 60_000 });
  const childFound = await pollUntil(async () => {
    const kids = await fetchJson(`${hA!.proxy.url}/api/session?parentID=${encodeURIComponent(sessionID)}&limit=1000`);
    const list = Array.isArray(kids.body.data) ? (kids.body.data as Array<Record<string, unknown>>) : [];
    return list.some((k) => typeof k.id === "string" && k.parentID === sessionID);
  }, 20_000, 250);
  const kidsRes = await fetchJson(`${hA!.proxy.url}/api/session?parentID=${encodeURIComponent(sessionID)}&limit=1000`);
  const child = (Array.isArray(kidsRes.body.data) ? (kidsRes.body.data as Array<Record<string, unknown>>) : []).find(
    (k) => k.parentID === sessionID,
  );
  const childID = String(child?.id ?? "");
  // Wait for the child answer and the parent's background-result continuation to finish.
  await pollUntil(async () => {
    const exp = await getExport(hA!.proxy.url, sessionID);
    return exp.data !== null && hasMessageText(exp.data.messages, "A_AFTER_SUBAGENT_RESULT");
  }, 30_000, 250);
  await hA!.client.waitIdle(sessionID, { requireRunning: false, timeoutMs: 30_000 });
  const preMove = await getExport(hA!.proxy.url, sessionID);
  const childPre = childID ? await getExport(hA!.proxy.url, childID) : { status: 0, data: null, raw: null };
  const childFlags = {
    childFound,
    childID: childID !== "",
    preHasChildAnswer: preMove.data !== null && hasMessageText(preMove.data.messages, "A_SUBAGENT_PHASE"),
    preHasAfter: preMove.data !== null && hasMessageText(preMove.data.messages, "A_AFTER_SUBAGENT_RESULT"),
    childPre: childPre.data !== null,
    childParent: childPre.data?.info.parentID === sessionID,
    childHasAnswer: childPre.data !== null && hasMessageText(childPre.data.messages, "A_SUBAGENT_PHASE"),
  };
  check(
    "real main session has several turns, tool calls and a subagent child",
    Object.values(childFlags).every(Boolean),
    `flags=${JSON.stringify(childFlags)} childMsgs=${JSON.stringify(childPre.data?.messages ?? []).slice(0, 400)} mainTail=${JSON.stringify((preMove.data?.messages ?? []).slice(-4)).slice(0, 500)}`,
  );

  // Move A -> B with continuation.
  const moveAB = await postJson(`${hA!.proxy.url}/api/webui/machines/move`, {
    sessionID,
    to: idB,
    continue: true,
    instruction: "Continue on B",
    by: "user",
  });
  const moveABId = String(moveAB.body.moveID ?? "");
  const doneAB = moveABId ? await waitMoveDone(hA!, sessionID, "user") : null;
  check(
    "real move A->B completes",
    moveAB.status === 200 && doneAB?.step === "done" && doneAB?.error === undefined,
    JSON.stringify(doneAB ?? moveAB.body).slice(0, 400),
  );

  // Verify destination files and real session/messages.
  const movedDone = await pollUntil(async () => {
    const exp = await getExport(hB!.proxy.url, sessionID);
    return exp.data !== null && hasMessageText(exp.data.messages, "B_MAIN_CONTINUED");
  }, 40_000, 250);
  await hB!.client.waitIdle(sessionID, { requireRunning: false, timeoutMs: 60_000 });
  const expB1 = await getExport(hB!.proxy.url, sessionID);
  const childB1 = childID ? await getExport(hB!.proxy.url, childID) : { status: 0, data: null, raw: null };
  const preIds = preMove.data?.messages.map((m) => String(m.id)) ?? [];
  const bIds = new Set(expB1.data?.messages.map((m) => String(m.id)) ?? []);
  const samePreserved = preIds.length > 0 && preIds.every((id) => bIds.has(id));
  const destLoc = String((expB1.data?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
  check(
    "real move A->B: destination files (tracked, untracked, ignored .env) match A work tree",
    runGit(repoB, ["rev-parse", "HEAD"]) === base &&
      readFileSync(join(repoB, "app.txt"), "utf8") === "dirty on A\n" &&
      readFileSync(join(repoB, "new file.txt"), "utf8") === "untracked from A\n" &&
      readFileSync(join(repoB, ".env"), "utf8") === "REAL_SECRET=1\n",
    runGit(repoB, ["status", "--porcelain", "--ignored"]).replace(/\n/g, " | "),
  );
  check(
    "real move A->B: session rehomed to B repo, same messages, continuation ran",
    movedDone &&
      expB1.data !== null &&
      destLoc === repoB &&
      samePreserved &&
      hasMessageText(expB1.data.messages, "A_SUBAGENT_PHASE") &&
      hasMessageText(expB1.data.messages, "B_MAIN_CONTINUED") &&
      childB1.data !== null &&
      String((childB1.data.info.location as Record<string, unknown> | undefined)?.directory ?? "") === repoB,
    `loc=${destLoc} pre=${preIds.length} b=${expB1.data?.messages.length} preserved=${samePreserved} child=${childB1.data?.messages.length}`,
  );
  const destNotes = syntheticTexts(expB1.data?.messages ?? []);
  check(
    "real move A->B: destination synthetic notice records from/to/by/new dir/missing/machine_get_files",
    destNotes.some(
      (t) =>
        t.includes("⟦webui-move⟧") &&
        t.includes("Moved from") &&
        t.includes(idA) &&
        t.includes(idB) &&
        t.includes("by user") &&
        t.includes(repoB) &&
        t.includes("you are now on") &&
        (t.includes("Not here:") || t.includes("All files came along")) &&
        t.includes("machine_get_files"),
    ),
    destNotes.join(" || ").slice(0, 400),
  );
  const destNoticeMsg = (expB1.data?.messages ?? []).find(
    (m) =>
      m.type === "synthetic" &&
      typeof m.text === "string" &&
      m.text.includes("⟦webui-move⟧"),
  );
  const destNoticeMeta = destNoticeMsg?.metadata as Record<string, unknown> | undefined;
  check(
    "real move A->B: destination notice carries webui-move metadata for the chat divider",
    destNoticeMeta?.kind === "webui-move" &&
      destNoticeMeta.role === "destination" &&
      destNoticeMeta.fromId === idA &&
      destNoticeMeta.toId === idB &&
      typeof destNoticeMeta.at === "number" &&
      Array.isArray(destNoticeMeta.leftBehind),
    JSON.stringify(destNoticeMeta ?? null).slice(0, 300),
  );
  const srcInbox = await fetchJson(`${hA!.proxy.url}/api/session/${sessionID}/inbox`);
  check(
    "real move A->B: source notice is durable pending inbox synthetic input on A (real engine doesn't drain without a turn)",
    srcInbox.status === 200 &&
      srcInbox.text.includes("⟦webui-move⟧") &&
      srcInbox.text.includes("source copy on") &&
      srcInbox.text.includes(repoA) &&
      srcInbox.text.includes(idB),
    srcInbox.text.slice(0, 300),
  );

  // Real engine rejects importing an existing id with 409 and keeps messages.
  const existing = preMove.data!;
  const beforeConflict = JSON.stringify(expB1.data?.messages ?? []);
  const conflict = await postJson(`${hB!.proxy.url}/api/experimental/session/import`, {
    info: { ...existing.info, location: { directory: destLoc } },
    messages: existing.messages,
    location: { directory: destLoc },
  });
  const afterConflict = await getExport(hB!.proxy.url, sessionID);
  check(
    "real engine rejects import of an existing session id (409) without altering it",
    conflict.status === 409 &&
      conflict.text.includes("ConflictError") &&
      afterConflict.data !== null &&
      JSON.stringify(afterConflict.data.messages) === beforeConflict,
    `status=${conflict.status} body=${conflict.text.slice(0, 160)}`,
  );

  // Explicit prompt on B: machine_get_files plugin tool runs in real engine.
  const p4 = await postJson(`${hB!.proxy.url}/api/session/${sessionID}/prompt`, { text: "P4 fetch extra file from A" });
  await hB!.client.waitIdle(sessionID, { requireRunning: true, timeoutMs: 60_000 });
  const expB2 = await getExport(hB!.proxy.url, sessionID);
  const fetchedPath = join(repoB, "fetched-from-a");
  check(
    "real engine plugin tool machine_get_files copied a single file from A into B session dir",
    p4.status === 200 &&
      toolNames(expB2.data?.messages ?? []).includes("machine_get_files") &&
      hasMessageText(expB2.data?.messages ?? [], "B_GET_FILES_DONE") &&
      existsSync(fetchedPath) &&
      readFileSync(fetchedPath, "utf8") === "extra fetched content\n" &&
      hasMessageText(expB2.data?.messages ?? [], "Copied"),
    `exists=${existsSync(fetchedPath)} tools=${toolNames(expB2.data?.messages ?? []).join(",")}`,
  );

  // Move back B -> A updates the SAME session id; continuation uses A's next scripted turn.
  const moveBA = await postJson(`${hB!.proxy.url}/api/webui/machines/move`, {
    sessionID,
    to: idA,
    continue: true,
    instruction: "Back on A",
    by: "user",
  });
  const moveBAId = String(moveBA.body.moveID ?? "");
  const doneBA = moveBAId ? await waitMoveDone(hB!, sessionID, "user") : null;
  const backVisible = await pollUntil(async () => {
    const exp = await getExport(hA!.proxy.url, sessionID);
    return exp.data !== null && hasMessageText(exp.data.messages, "A_MOVED_BACK_CONTINUED");
  }, 40_000, 250);
  await hA!.client.waitIdle(sessionID, { requireRunning: false, timeoutMs: 60_000 });
  const expBackA = await getExport(hA!.proxy.url, sessionID);
  const childBackA = childID ? await getExport(hA!.proxy.url, childID) : { status: 0, data: null, raw: null };
  check(
    "real move B->A updates the same session id with all messages and A continuation",
    moveBA.status === 200 &&
      doneBA?.step === "done" &&
      backVisible &&
      expBackA.data !== null &&
      expBackA.data.info.id === sessionID &&
      hasMessageText(expBackA.data.messages, "B_MAIN_CONTINUED") &&
      hasMessageText(expBackA.data.messages, "A_MOVED_BACK_CONTINUED") &&
      childBackA.data !== null &&
      childBackA.data.info.parentID === sessionID,
    `step=${String(doneBA?.step)} msgs=${expBackA.data?.messages.length} child=${childBackA.data?.messages.length}`,
  );
  check(
    "real move B->A: destination notice from B records from/to/by",
    syntheticTexts(expBackA.data?.messages ?? []).some(
      (t) => t.includes("Moved from") && t.includes(idB) && t.includes(idA) && t.includes("by user"),
    ),
    syntheticTexts(expBackA.data?.messages ?? []).join(" || ").slice(0, 300),
  );

  // Plugin session_move tool: fresh B session moved to A by the agent.
  const pluginDirB = join(B_ROOT, "work", "plugin-session");
  mkdirSync(pluginDirB, { recursive: true });
  writeFileSync(join(pluginDirB, "keep.txt"), "plugin session file\n");
  const pluginSession = await hB!.client.createSession({ location: { directory: pluginDirB }, title: "Plugin moved session" });
  const pluginSessionID = String(pluginSession.id);
  const pMove = await postJson(`${hB!.proxy.url}/api/session/${pluginSessionID}/prompt`, { text: "P5 move this session with session_move tool" });
  check("real plugin session prompt accepted", pMove.status === 200, `status=${pMove.status}`);
  const pluginMoveDone = await waitMoveDone(hB!, pluginSessionID, "agent", 60_000);
  const pluginOnA = await pollUntil(async () => {
    const exp = await getExport(hA!.proxy.url, pluginSessionID);
    return exp.data !== null && hasMessageText(exp.data.messages, "A_PLUGIN_MOVE_CONTINUED");
  }, 40_000, 250);
  const pluginExpA = await getExport(hA!.proxy.url, pluginSessionID);
  const pluginExpB = await getExport(hB!.proxy.url, pluginSessionID);
  const pluginLocA = String((pluginExpA.data?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
  check(
    "real engine plugin tool session_move moved a session to A and continued it (by agent)",
    pluginMoveDone?.step === "done" &&
      pluginMoveDone?.by === "agent" &&
      pluginMoveDone?.continue === true &&
      pluginOnA &&
      pluginExpA.data !== null &&
      pluginLocA === join(A_ROOT, "work", "plugin-session") &&
      readFileSync(join(pluginLocA, "keep.txt"), "utf8") === "plugin session file\n" &&
      hasMessageText(pluginExpA.data.messages, "B_PLUGIN_MOVE_SCHEDULED") &&
      hasMessageText(pluginExpA.data.messages, "A_PLUGIN_MOVE_CONTINUED") &&
      pluginExpB.data !== null &&
      toolNames(pluginExpB.data.messages).includes("session_move") &&
      hasMessageText(pluginExpB.data.messages, "scheduled"),
    `step=${String(pluginMoveDone?.step)} by=${String(pluginMoveDone?.by)} loc=${pluginLocA} aMsgs=${pluginExpA.data?.messages.length} bTools=${toolNames(pluginExpB.data?.messages ?? []).join(",")}`,
  );

  // Focused case: optional limits on a real git move, then bring it back home.
  const limitRepoA = join(A_ROOT, "work", "limitrepo");
  initRepo(limitRepoA);
  writeFileSync(join(limitRepoA, ".gitignore"), ".env\nignored*.bin\nignored*.png\n");
  writeFileSync(join(limitRepoA, "modified.txt"), "base\n");
  writeFileSync(join(limitRepoA, "tracked-big.txt"), "base-big\n");
  commitAll(limitRepoA, "base");
  const limitSession = await hA!.client.createSession({
    location: { directory: limitRepoA },
    title: "Limits session",
  });
  const limitSessionID = String(limitSession.id);
  const limitPrompt = await postJson(`${hA!.proxy.url}/api/session/${limitSessionID}/prompt`, {
    text: "A_LIMITS_WORK",
  });
  await hA!.client.waitIdle(limitSessionID, { requireRunning: true, timeoutMs: 60_000 });
  await hA!.client.waitIdle(limitSessionID, { requireRunning: false, timeoutMs: 60_000 });
  writeFileSync(join(limitRepoA, "modified.txt"), "dirty on A\n");
  writeFileSync(join(limitRepoA, "tracked-big.txt"), Buffer.alloc(2 * 1024 * 1024, 5));
  writeFileSync(join(limitRepoA, "small.txt"), "small kept\n");
  writeFileSync(join(limitRepoA, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
  writeFileSync(join(limitRepoA, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(limitRepoA, "ignored-big.bin"), Buffer.alloc(2 * 1024 * 1024, 9));
  writeFileSync(join(limitRepoA, "ignored-pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5]));
  const limitMove = await postJson(`${hA!.proxy.url}/api/webui/machines/move`, {
    sessionID: limitSessionID,
    to: idB,
    by: "user",
    limits: { maxFileBytes: 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024, excludeImages: true },
  });
  const limitDone = await waitMoveDone(hA!, limitSessionID, "user", 60_000);
  const limitExpB = await getExport(hB!.proxy.url, limitSessionID);
  const limitLocB = String(
    (limitExpB.data?.info.location as Record<string, unknown> | undefined)?.directory ?? "",
  );
  const limitInboxB = await fetchJson(`${hB!.proxy.url}/api/session/${limitSessionID}/inbox`);
  const limitSummary = Array.isArray(limitDone?.notTransferredSummary)
    ? (limitDone?.notTransferredSummary as unknown[]).join(" | ")
    : "";
  check(
    "real limited move A->B leaves large/image files on A, lists them, and keeps the notice",
    limitPrompt.status === 200 &&
      limitMove.status === 200 &&
      limitDone?.step === "done" &&
      limitLocB.length > 0 &&
      existsSync(join(limitLocB, "small.txt")) &&
      readFileSync(join(limitLocB, "small.txt"), "utf8") === "small kept\n" &&
      readFileSync(join(limitLocB, "modified.txt"), "utf8") === "dirty on A\n" &&
      readFileSync(join(limitLocB, "tracked-big.txt"), "utf8") === "base-big\n" &&
      !existsSync(join(limitLocB, "big.bin")) &&
      !existsSync(join(limitLocB, "photo.png")) &&
      !existsSync(join(limitLocB, "ignored-big.bin")) &&
      !existsSync(join(limitLocB, "ignored-pic.png")) &&
      existsSync(join(limitRepoA, "big.bin")) &&
      existsSync(join(limitRepoA, "photo.png")) &&
      existsSync(join(limitRepoA, "ignored-big.bin")) &&
      existsSync(join(limitRepoA, "ignored-pic.png")) &&
      limitSummary.includes("image files left out") &&
      limitSummary.includes("single-file limit") &&
      limitInboxB.status === 200 &&
      limitInboxB.text.includes("⟦webui-move⟧") &&
      limitInboxB.text.includes("Not here:") &&
      limitInboxB.text.includes("webui-move"),
    `step=${String(limitDone?.step)} err=${String(limitDone?.error ?? "")} loc=${limitLocB} summary=${limitSummary.slice(0, 240)} inbox=${limitInboxB.text.slice(0, 200)}`,
  );
  const limitBack = await postJson(`${hB!.proxy.url}/api/webui/machines/move`, {
    sessionID: limitSessionID,
    to: idA,
    by: "user",
  });
  const limitBackDone = await waitMoveDone(hB!, limitSessionID, "user", 60_000);
  const limitExpA2 = await getExport(hA!.proxy.url, limitSessionID);
  const limitLocA2 = String(
    (limitExpA2.data?.info.location as Record<string, unknown> | undefined)?.directory ?? "",
  );
  check(
    "real limited move B->A comes home without overwriting the complete original (left-out files still there)",
    limitBack.status === 200 &&
      limitBackDone?.step === "done" &&
      limitLocA2.length > 0 &&
      existsSync(join(limitRepoA, "big.bin")) &&
      readFileSync(join(limitRepoA, "big.bin")).length === 2 * 1024 * 1024 &&
      readFileSync(join(limitRepoA, "tracked-big.txt")).length === 2 * 1024 * 1024 &&
      existsSync(join(limitRepoA, "photo.png")) &&
      existsSync(join(limitRepoA, "ignored-big.bin")) &&
      existsSync(join(limitRepoA, "ignored-pic.png")) &&
      existsSync(join(limitLocA2, "small.txt")) &&
      readFileSync(join(limitLocA2, "small.txt"), "utf8") === "small kept\n",
    `step=${String(limitBackDone?.step)} err=${String(limitBackDone?.error ?? "")} locA=${limitLocA2} original=${limitRepoA}`,
  );
} catch (err) {
  failed++;
  const msg = `FAIL setup/fatal — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
  failures.push(msg);
  console.log(msg);
} finally {
  try {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(join(EVIDENCE_DIR, "move-real-check-last.txt"), `passed=${passed} failed=${failed}\n${failures.join("\n")}\n`);
    if (hA) await hA.dumpArtifacts().catch(() => undefined);
    if (hB) await hB.dumpArtifacts().catch(() => undefined);
  } catch {
    /* best effort */
  }
  try {
    await hA?.stop();
  } catch {
    /* ignore */
  }
  try {
    await hB?.stop();
  } catch {
    /* ignore */
  }
  try {
    rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
console.log(`move-real-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
