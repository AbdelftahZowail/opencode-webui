#!/usr/bin/env bun
/**
 * Lasting remote-agents check: two isolated proxies + engines with the mock
 * model, paired over the real link. Covers the focused happy path and every
 * review finding/probe: B1 remote permission vs auto-accept, B2 proxy-held
 * config confirmations, B3 plugin source contract, B4 deleted/moved caller,
 * B5 moved helper (paired + unpaired), result cap/limits/auto/burst, and the
 * browser look (helper row + confirmation, desktop and phone).
 *
 * Isolated: throwaway HOME/XDG under /tmp/opencode; never touches live 4097,
 * the real engine, or ~/.config/opencode.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, SERVER_ENTRY, start, type TestkitHandle } from "../testkit/harness";
import type { MockModelScript, MockTurn } from "../testkit/mockModel";
import {
  MACHINE_ENGINE_PLUGIN_ID,
  MACHINE_ENGINE_PLUGIN_PACKAGE_JSON,
  MACHINE_ENGINE_PLUGIN_SOURCE,
} from "../../server/machineEnginePlugin";
import { AGENT_MEMORY_COST_BYTES } from "../../server/machines/load";
import { APPROVAL_TTL_MS, createApprovals } from "../../server/machines/approvals";
import {
  ANSWERED_TOGETHER_TEXT,
  createRemoteAgentPeer,
  PROMPT_GONE_CONFIRM_GAP_MS,
  PROMPT_GONE_MIN_AGE_MS,
  PROMPT_GONE_NOTE,
  STATUS_LOOK_TIME_MS,
} from "../../server/machines/remoteAgentPeer";
import { capResultText, MAX_RESULT_CHARS } from "../../server/machines/remoteAgentState";

const EVIDENCE_DIR = process.env.REMOTE_AGENTS_EVIDENCE ?? join(ROOT, ".uitest-remote-agents");
const SCRATCH = `/tmp/opencode/webui-remote-agents-check-${process.pid}`;
const A_ROOT = join(SCRATCH, "A");
const B_ROOT = join(SCRATCH, "B");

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
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs: number, stepMs = 200): Promise<boolean> {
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

interface Json {
  [key: string]: unknown;
}
async function j(url: string, init: RequestInit = {}): Promise<{ status: number; body: Json; text: string }> {
  const r = await fetch(url, init);
  const text = await r.text();
  let body: Json = {};
  try {
    const p = JSON.parse(text) as unknown;
    if (p && typeof p === "object" && !Array.isArray(p)) body = p as Json;
  } catch {
    /* non-json */
  }
  return { status: r.status, body, text };
}
async function post(url: string, body: unknown): Promise<{ status: number; body: Json; text: string }> {
  return j(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Remote Agents Test", "-c", "user.email=ra@example.test", ...args],
    { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" },
  );
  const err = new TextDecoder().decode(proc.stderr);
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${err.slice(0, 400)}`);
  return new TextDecoder().decode(proc.stdout).replace(/\s+$/, "");
}
function initRepo(dir: string, remote: string): void {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-q", "-b", "main"]);
  runGit(dir, ["config", "core.fileMode", "true"]);
  runGit(dir, ["remote", "add", "origin", remote]);
}
function fakeProc(root: string, memAvailable: string): string {
  const p = join(root, "proc");
  mkdirSync(join(p, "pressure"), { recursive: true });
  writeFileSync(join(p, "stat"), "cpu  100 0 100 800 0 0 0 0 0 0\n");
  writeFileSync(
    join(p, "meminfo"),
    `MemTotal:       8388608 kB\nMemFree:        4194304 kB\nMemAvailable:   ${memAvailable}\nSwapTotal:             0 kB\nSwapFree:              0 kB\n`,
  );
  writeFileSync(join(p, "loadavg"), "0.10 0.10 0.10 1/100 100\n");
  for (const kind of ["cpu", "memory", "io"]) {
    writeFileSync(
      join(p, "pressure", kind),
      "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
    );
  }
  return p;
}
async function startIsolated(root: string, artifactsDir: string, mockModel: MockModelScript, procRoot: string): Promise<TestkitHandle> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  try {
    return await start({
      root,
      artifactsDir,
      env: { HOME: root, WEBUI_LOAD_PROC_ROOT: procRoot, WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED: "1" },
      mockModel,
      timeouts: { engineMs: 90_000, proxyMs: 60_000 },
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}
function bridgePath(root: string, port: number): string {
  return join(root, "state", "opencode-webui", `move-agent.sandbox-${port}.json`);
}
function writeNormalBridge(root: string, port: number): void {
  const sandbox = bridgePath(root, port);
  const normal = join(root, "state", "opencode-webui", "move-agent.json");
  if (existsSync(sandbox)) writeFileSync(normal, readFileSync(sandbox, "utf8"));
}
function bridgeInfo(root: string, port: number): { url: string; token: string; stateFile?: string } {
  return JSON.parse(readFileSync(bridgePath(root, port), "utf8")) as { url: string; token: string; stateFile?: string };
}
async function agentCall(
  root: string,
  port: number,
  method: string,
  route: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: Json; text: string }> {
  const bridge = bridgeInfo(root, port);
  const res = await fetch(bridge.url + route, {
    method,
    headers: {
      authorization: "Bearer " + bridge.token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: Json = {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Json;
  } catch {
    /* non-json */
  }
  return { status: res.status, body: parsed, text };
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
  return pollUntil(async () => {
    const plugins = (await h.client.plugins()) as Array<{ id?: string; state?: { status?: string } }>;
    return plugins.some((p) => p.id === MACHINE_ENGINE_PLUGIN_ID && p.state?.status === "active");
  }, 40_000, 400);
}
async function pairProxies(a: TestkitHandle, b: TestkitHandle): Promise<{ idA: string; idB: string }> {
  const ma = await j(`${a.proxy.url}/api/webui/machines`);
  const mb = await j(`${b.proxy.url}/api/webui/machines`);
  const idA = String(((ma.body.self as Json | undefined)?.id) ?? "");
  const idB = String(((mb.body.self as Json | undefined)?.id) ?? "");
  const inv = await post(`${a.proxy.url}/api/webui/machines/invite`, {});
  const join = await post(`${b.proxy.url}/api/webui/machines/join`, { invite: String(inv.body.invite ?? "") });
  const online = await pollUntil(async () => {
    const x = await j(`${a.proxy.url}/api/webui/machines`);
    const y = await j(`${b.proxy.url}/api/webui/machines`);
    const xm = Array.isArray(x.body.machines) ? (x.body.machines as Array<Record<string, unknown>>) : [];
    const ym = Array.isArray(y.body.machines) ? (y.body.machines as Array<Record<string, unknown>>) : [];
    return (
      xm.some((m) => m.id === idB && m.online === true) &&
      ym.some((m) => m.id === idA && m.online === true)
    );
  }, 25_000, 150);
  if (inv.status !== 200 || join.status !== 200 || !online) {
    throw new Error(`pairing failed inv=${inv.status} join=${join.status} online=${online}`);
  }
  return { idA, idB };
}
async function getExport(h: TestkitHandle, sessionID: string): Promise<{ status: number; info: Json | null; messages: Array<Record<string, unknown>> }> {
  const r = await j(`${h.proxy.url}/api/experimental/session/${encodeURIComponent(sessionID)}/export`);
  const data = r.body.data && typeof r.body.data === "object" ? (r.body.data as Json) : null;
  if (!data) return { status: r.status, info: null, messages: [] };
  return {
    status: r.status,
    info: (data.info as Json) ?? null,
    messages: Array.isArray(data.messages) ? (data.messages as Array<Record<string, unknown>>) : [],
  };
}
function remoteResults(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return messages.filter((m) => {
    if (m.type !== "synthetic") return false;
    const meta = m.metadata;
    return !!meta && typeof meta === "object" && !Array.isArray(meta) && (meta as Json).source === "webui-remote-agent";
  });
}
function assistantTexts(messages: Array<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.type !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c && typeof c === "object" && (c as Json).type === "text" && typeof (c as Json).text === "string") {
        out.push((c as Json).text as string);
      }
    }
  }
  return out;
}
async function remoteSessionList(h: TestkitHandle): Promise<Array<Record<string, unknown>>> {
  const r = await j(`${h.proxy.url}/api/session?limit=100&order=desc`);
  return Array.isArray(r.body.data) ? (r.body.data as Array<Record<string, unknown>>) : [];
}
function childByRequest(sessions: Array<Record<string, unknown>>, requestId: string): Record<string, unknown> | null {
  for (const s of sessions) {
    const meta = s.metadata;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) continue;
    const ra = (meta as Json).webuiRemoteAgent;
    if (ra && typeof ra === "object" && !Array.isArray(ra) && (ra as Json).requestId === requestId) return s;
  }
  return null;
}
async function messageList(h: TestkitHandle, sessionID: string): Promise<Array<Record<string, unknown>>> {
  const r = await j(`${h.proxy.url}/api/session/${encodeURIComponent(sessionID)}/message?limit=100&order=asc`);
  return Array.isArray(r.body.data) ? (r.body.data as Array<Record<string, unknown>>) : [];
}
async function injectSynth(h: TestkitHandle, sessionID: string, tag: string, count: number): Promise<number> {
  const batch = 16;
  let ok = 0;
  for (let start = 0; start < count; start += batch) {
    const ps: Array<Promise<{ status: number }>> = [];
    for (let i = start; i < Math.min(count, start + batch); i++) {
      ps.push(
        post(`${h.proxy.url}/api/session/${encodeURIComponent(sessionID)}/synthetic`, {
          id: `msg_ra_fill_${tag}_${i}`,
          text: `fill ${tag} ${i}`,
          description: "fill",
          metadata: { fill: tag, i },
          resume: false,
        }),
      );
    }
    const rs = await Promise.all(ps);
    ok += rs.filter((r) => r.status === 200 || r.status === 201).length;
  }
  return ok;
}
function requestMessages(req: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  const raw = req?.messages;
  return Array.isArray(raw)
    ? raw.filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
    : [];
}
function systemPromptText(req: Record<string, unknown> | undefined): string {
  return requestMessages(req)
    .filter((m) => m.role === "system")
    .map((m) => JSON.stringify(m))
    .join("\n");
}
function latestSystemUpdateText(req: Record<string, unknown> | undefined): string {
  const msgs = requestMessages(req);
  for (let i = msgs.length - 1; i >= 0; i--) {
    const text = JSON.stringify(msgs[i]);
    if (text.includes("<system-update>")) return text;
  }
  return "";
}

const extraProcs = new Set<number>();
const extraLogs = new Map<number, string>();
async function stopPid(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* gone */
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      extraProcs.delete(pid);
      return;
    }
    await sleep(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
  extraProcs.delete(pid);
}
async function spawnProxyFor(h: TestkitHandle, root: string, procRoot: string): Promise<void> {
  const port = h.proxy.port;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: root,
    XDG_CONFIG_HOME: h.paths.config,
    XDG_STATE_HOME: h.paths.state,
    XDG_DATA_HOME: h.paths.data,
    WEBUI_PROXY_PORT: String(port),
    WEBUI_HOST: "127.0.0.1",
    WEBUI_SANDBOX: "1",
    WEBUI_NO_SETUP: "1",
    WEBUI_EXTENSION_DIR: h.paths.extensions,
    WEBUI_ENGINE_URL: h.engine.url,
    WEBUI_ENGINE_PASSWORD: h.engine.password,
    WEBUI_LOAD_PROC_ROOT: procRoot,
  };
  delete env.NODE_ENV;
  delete env.WEBUI_PASSWORD;
  const proc = Bun.spawn(["bun", "run", SERVER_ENTRY], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const pid = proc.pid;
  extraProcs.add(pid);
  let log = "";
  extraLogs.set(pid, log);
  const pump = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
    if (!stream) return;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          log += dec.decode(value, { stream: true });
          extraLogs.set(pid, log);
        }
      }
    } catch {
      /* killed */
    }
  };
  void pump(proc.stdout);
  void pump(proc.stderr);
  const ready = await pollUntil(async () => {
    try {
      const res = await fetch(`${h.proxy.url}/api/webui/status`, { signal: AbortSignal.timeout(1000) });
      return res.ok;
    } catch {
      return false;
    }
  }, 20_000, 200);
  if (!ready) throw new Error(`restarted proxy on ${port} did not become ready: ${log.slice(-1000)}`);
  writeNormalBridge(root, port);
}

let hA: TestkitHandle | null = null;
let hB: TestkitHandle | null = null;
const procA = fakeProc(A_ROOT, "1433600 kB");
const procB = fakeProc(B_ROOT, "2202009 kB");

try {
  mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
  // Source contract checks (B2/B3/short).
  check("plugin: no sandbox bridge scan, no permission.assert/installAskRules, no lookup route, no timer",
    !MACHINE_ENGINE_PLUGIN_SOURCE.includes("sandbox-") &&
      !MACHINE_ENGINE_PLUGIN_SOURCE.includes("permission.assert") &&
      !MACHINE_ENGINE_PLUGIN_SOURCE.includes("installAskRules") &&
      !MACHINE_ENGINE_PLUGIN_SOURCE.includes("/agent/lookup") &&
      !MACHINE_ENGINE_PLUGIN_SOURCE.includes("setInterval"),);
  check("plugin: exactly one fs.watch on the state folder and no polling timer",
    (MACHINE_ENGINE_PLUGIN_SOURCE.match(/fs\.watch\(/g) ?? []).length === 1 &&
      !MACHINE_ENGINE_PLUGIN_SOURCE.includes("setInterval"),);
  check("capacity: helper cost is 300 MB", AGENT_MEMORY_COST_BYTES === 300 * 1024 * 1024, String(AGENT_MEMORY_COST_BYTES));
  const approvalsDeps = (dir: string) => ({
    stateFile: join(dir, "machines.json"),
    port: 0,
    self: () => ({ id: "mch_A", name: "A", home: dir }),
    configInvite: () => Response.json({}),
    configJoin: async () => Response.json({}),
    configRename: async () => Response.json({}),
    configUnpair: async () => Response.json({}),
  });
  const approvalAsk = (sessionID: string, name: string) => ({
    kind: "machine_rename" as const,
    summary: "Rename this machine to " + name,
    params: { name },
    requesterMachineId: "mch_A",
    requesterMachineName: "A",
    sessionID,
    chatTitle: "chat",
    chatMachineId: "mch_A",
    chatMachineName: "A",
  });
  // Approval expiry unit (10 min, expired cannot be approved).
  {
    const dir = join(SCRATCH, "confirm-unit");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "machines.json");
    const store = createApprovals(approvalsDeps(dir));
    const asked = await store.request(approvalAsk("ses_x", "x"));
    const rec = asked.record;
    const saved = JSON.parse(readFileSync(join(dir, "approvals.json"), "utf8")) as {
      records: Record<string, { expiresAt: number; createdAt: number }>;
    };
    saved.records[rec.id]!.expiresAt = Date.now() - 1;
    writeFileSync(join(dir, "approvals.json"), JSON.stringify(saved));
    const reloaded = createApprovals(approvalsDeps(dir));
    const got = reloaded.get(rec.id);
    const decided = await reloaded.decide(rec.id, "approve");
    check("approvals: TTL is 10 minutes and expired ones cannot be approved",
      APPROVAL_TTL_MS === 10 * 60 * 1000 &&
        got?.status === "expired" &&
        reloaded.listPending().length === 0 &&
        !decided.ok &&
        decided.status === 410,
      `ttl=${APPROVAL_TTL_MS} got=${String(got?.status)}`,);
    void file;
  }
  // Result cap unit: bytes, UTF-8 safe, no marker bypass.
  {
    const outs = [capResultText("A".repeat(MAX_RESULT_CHARS + 500), "X", "ses_x"), capResultText("😀".repeat(100000), "X", "ses_x"), capResultText("汉".repeat(150000), "X", "ses_x"), capResultText("head\n\n[Result truncated at 200 KB" + "Z".repeat(300000), "X", "ses_x")];
    check("cap: UTF-8 bytes <= 200 KiB, UTF-8 safe, no marker bypass",
      outs.every((o) => Buffer.byteLength(o, "utf8") <= MAX_RESULT_CHARS && o.includes("Result truncated at 200 KB") && o.includes("read the chat on X") && !o.includes("\uFFFD")),
      outs.map((o) => Buffer.byteLength(o, "utf8")).join(","));
  }
  // Approval rules unit: crash unclear, limits 10/chat + 30 total, same open request dedupes.
  {
    const dir = join(SCRATCH, "confirm-rules");
    mkdirSync(dir, { recursive: true });
    const store = createApprovals(approvalsDeps(dir));
    const mk = (sessionID: string, name: string) => approvalAsk(sessionID, name);
    const first = (await store.request(mk("ses_a", "N0"))).record;
    const again = (await store.request(mk("ses_a", "N0"))).record;
    let perChatRefusal = "";
    for (let i = 1; i <= 10; i++) { try { await store.request(mk("ses_a", "N" + i)); } catch (err) { perChatRefusal = String((err as { message?: string }).message ?? err); } }
    for (const sid of ["ses_b", "ses_c"]) for (let i = 0; i < 10; i++) await store.request(mk(sid, "T" + sid + "-" + i));
    let totalRefusal = "";
    try { await store.request(mk("ses_d", "D0")); } catch (err) { totalRefusal = String((err as { message?: string }).message ?? err); }
    check("approvals: same open request returns existing; max 10 per chat and 30 total with clear refusal",
      first.id === again.id && store.listPending().length === 30 && perChatRefusal.includes("max 10") && totalRefusal.includes("max 30"),
      `same=${first.id === again.id} pending=${store.listPending().length} chat=${perChatRefusal.slice(0, 40)} total=${totalRefusal.slice(0, 40)}`);
    const execDir = join(SCRATCH, "confirm-exec");
    mkdirSync(execDir, { recursive: true });
    let releaseExec: () => void = () => {};
    const execGate = new Promise<void>((resolve) => { releaseExec = resolve; });
    let execStarted = false;
    const execStore = createApprovals({
      ...approvalsDeps(execDir),
      configRename: async () => {
        execStarted = true;
        await execGate;
        return Response.json({ ok: true, self: { name: "EXEC" } });
      },
    });
    const execFirst = (await execStore.request(mk("ses_exec", "EXEC"))).record;
    const execDeciding = await execStore.decide(execFirst.id, "approve");
    await pollUntil(() => execStarted, 1000, 5);
    const execDuring = execStore.get(execFirst.id);
    const execDuringStatus = execDuring?.status;
    const execDuringExecuting = execDuring?.executing === true;
    const execAgain = (await execStore.request(mk("ses_exec", "EXEC"))).record;
    const execPending = execStore.listPending().length;
    const execRaw = JSON.parse(readFileSync(join(execDir, "approvals.json"), "utf8")) as { records: Record<string, unknown> };
    releaseExec();
    await pollUntil(() => {
      const r = execStore.get(execFirst.id);
      return !!r && !r.executing;
    }, 1000, 10);
    check("approvals: same request while first is approved+executing returns existing",
      execAgain.id === execFirst.id && execDeciding.ok && execDuringStatus === "approved" && execDuringExecuting &&
        execPending === 0 && Object.keys(execRaw.records).length === 1 && execStarted,
      `same=${execAgain.id === execFirst.id} pending=${execPending} records=${Object.keys(execRaw.records).length}`);
    const crashDir = join(SCRATCH, "confirm-crash");
    mkdirSync(crashDir, { recursive: true });
    const crashFile = join(crashDir, "machines.json"), crashJson = join(crashDir, "approvals.json");
    const rec = (await createApprovals(approvalsDeps(crashDir)).request(mk("ses_x", "Stuck"))).record;
    const saved = JSON.parse(readFileSync(crashJson, "utf8")) as { records: Record<string, { status: string; executing?: boolean; expiresAt: number }> };
    Object.assign(saved.records[rec.id]!, { status: "approved", executing: true, expiresAt: Date.now() - 1000 });
    writeFileSync(crashJson, JSON.stringify(saved));
    const reloaded = createApprovals(approvalsDeps(crashDir)), got = reloaded.get(rec.id);
    let executed = 0;
    const replay = await reloaded.decide(rec.id, "approve");
    check("approvals: crash during approval reloads as unclear, never pending, never runs again",
      got?.status === "unclear" && got?.executing !== true && String(got?.error).includes("unclear, please check") &&
        reloaded.listPending().length === 0 && reloaded.listRecent().length === 1 && !replay.ok && replay.status === 409 && executed === 0,
      `status=${String(got?.status)} pending=${reloaded.listPending().length} executed=${executed}`);
    void crashFile;
  }
  // L1 unit: >250 messages, newest-backwards cursors, complete window; gone prompt needs two looks 10s apart.
  {
    const asc = Array.from({ length: 260 }, (_, i) => ({ id: i === 0 ? "msg_prompt" : "msg_" + i, type: i === 1 || i === 259 ? "assistant" : "user", ...(i === 1 ? { text: "EARLY" } : i === 259 ? { text: "FINAL" } : { text: "fill" }) }));
    let pages = 0, cut = false;
    const mkRec = (requestId: string, promptMessageId: string, sessionID: string, createdAt = 1) => ({ requestId, callerId: "mch_C", sessionID, agent: "general", description: "d", model: "m", folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1, turns: { start: { promptMessageId, posted: true, createdAt } }, createdAt, updatedAt: createdAt });
    const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req1": mkRec("req1", "msg_prompt", "ses_long"), "mch_C:req2": mkRec("req2", "msg_never", "ses_cut") } };
    const peer = createRemoteAgentPeer({
      deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
      engine: {
        sessionInfo: async (sid: string) => ({ id: sid }), activeIds: async () => new Set<string>(),
        inbox: async () => ({ ok: true, items: [] }),
        messagePage: async (_sid: string, cursor?: string | null) => {
          pages++;
          if (cut) return { ok: true, messages: asc.slice(-200).reverse(), next: null };
          const end = cursor ? Number(cursor) : asc.length, start = Math.max(0, end - 200);
          return { ok: true, messages: asc.slice(start, end).reverse(), next: start > 0 ? String(start) : null };
        },
      } as never,
      state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
    });
    const full = await peer.status("mch_C", { callerId: "mch_C", requestId: "req1", helperSessionID: "ses_long", turns: ["start"] });
    const turn1 = (full.body.turns as Json).start as Json, fullPages = pages;
    cut = true;
    const realNow = Date.now;
    const base = realNow();
    let fakeNow = base;
    Date.now = () => fakeNow;
    try {
      const firstGone = await peer.status("mch_C", { callerId: "mch_C", requestId: "req2", helperSessionID: "ses_cut", turns: ["start"] });
      const turn2a = (firstGone.body.turns as Json).start as Json;
      fakeNow += PROMPT_GONE_CONFIRM_GAP_MS;
      const truncated = await peer.status("mch_C", { callerId: "mch_C", requestId: "req2", helperSessionID: "ses_cut", turns: ["start"] });
      const turn2 = (truncated.body.turns as Json).start as Json;
      check("L1: newest-backwards pages past 200 messages to prompt; final text from complete window; gone prompt waits then delivers with note",
        full.status === 200 && fullPages === 2 && turn1.state === "completed" && turn1.finalText === "FINAL" &&
          turn2a.state === "running" && turn2.state === "completed" && String(turn2.finalText ?? "").includes("FINAL") &&
          String(turn2.finalText ?? "").includes(PROMPT_GONE_NOTE),
        `pages=${fullPages} final=${String(turn1.finalText)} firstGone=${String(turn2a.state)} gone=${String(turn2.finalText)}`);
    } finally {
      Date.now = realNow;
    }
  }
  // L1b unit: active status reads no messages; idle scan is time-limited and resumes the saved cursor.
  {
    const long = Array.from({ length: 1600 }, (_, i) => ({
      id: i === 0 ? "msg_prompt" : i === 1599 ? "msg_final" : "msg_" + i,
      type: i === 0 ? "user" : i === 1599 ? "assistant" : "synthetic",
      ...(i === 1599 ? { text: "BIG_FINAL" } : {}),
    }));
    const req = (id: string, prompt: string) => ({
      requestId: id, callerId: "mch_C", sessionID: "ses_big", agent: "general", description: "d", model: "m",
      folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
      turns: { start: { promptMessageId: prompt, posted: true, createdAt: 1 } }, createdAt: 1, updatedAt: 1,
    });
    const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req_big": req("req_big", "msg_prompt") } };
    let active = true;
    const cursors: Array<string | null> = [];
    const peer = createRemoteAgentPeer({
      deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
      engine: {
        sessionInfo: async (sid: string) => ({ id: sid }),
        inbox: async () => ({ ok: true, items: [] }),
        activeIds: async () => (active ? new Set(["ses_big"]) : new Set<string>()),
        messagePage: async (_sid: string, cursor?: string | null) => {
          cursors.push(cursor ?? null);
          await sleep(150);
          const end = cursor ? Number(cursor) : long.length;
          const start = Math.max(0, end - 200);
          return { ok: true, messages: long.slice(start, end).reverse(), next: start > 0 ? String(start) : null };
        },
      } as never,
      state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
    });
    const activeRes = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_big", helperSessionID: "ses_big", turns: ["start"] });
    const activeTurn = (activeRes.body.turns as Json).start as Json;
    const activePages = cursors.length;
    active = false;
    const firstIdle = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_big", helperSessionID: "ses_big", turns: ["start"] });
    const firstTurn = (firstIdle.body.turns as Json).start as Json;
    const firstPages = cursors.length;
    const savedCursor = (state.inbound["mch_C:req_big"] as unknown as { scanCursor?: string }).scanCursor;
    const callsBeforeSecond = cursors.length;
    const secondIdle = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_big", helperSessionID: "ses_big", turns: ["start"] });
    const secondTurn = (secondIdle.body.turns as Json).start as Json;
    const secondFirstCursor = cursors[callsBeforeSecond] ?? null;
    const totalPages = cursors.length;
    const uniquePages = new Set(cursors.map((c) => String(c))).size;
    check("L1: active status reads no messages; idle scan is time-limited, resumes saved cursor and finishes",
      activeTurn.state === "running" && activePages === 0 &&
        firstTurn.state === "running" && firstPages > 0 && firstPages < 8 &&
        typeof savedCursor === "string" && secondFirstCursor === savedCursor &&
        secondTurn.state === "completed" && String(secondTurn.finalText ?? "").includes("BIG_FINAL") &&
        totalPages >= 8 && uniquePages === 8,
      `activePages=${activePages} first=${String(firstTurn.state)}/${firstPages} total=${totalPages} unique=${uniquePages} saved=${String(savedCursor)} next=${String(secondFirstCursor)} budget=${STATUS_LOOK_TIME_MS}`);
  }
  // Fault 1 unit: a 1,000 ms page still completes one page per look (no livelock).
  {
    const asc = Array.from({ length: 600 }, (_, i) => ({
      id: i === 0 ? "msg_prompt" : i === 599 ? "msg_final" : "msg_" + i,
      type: i === 0 ? "user" : i === 599 ? "assistant" : "synthetic",
      ...(i === 599 ? { content: [{ type: "text", text: "SLOW_FINAL" }] } : {}),
    }));
    const rec = {
      requestId: "req_slow", callerId: "mch_C", sessionID: "ses_slow", agent: "general", description: "d",
      model: "m", folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
      turns: { start: { promptMessageId: "msg_prompt", posted: true, createdAt: 1 } }, createdAt: 1, updatedAt: 1,
    };
    const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req_slow": rec } };
    const cursors: Array<string | null> = [];
    const durations: number[] = [];
    const peer = createRemoteAgentPeer({
      deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
      engine: {
        sessionInfo: async (sid: string) => ({ id: sid }),
        inbox: async () => ({ ok: true, items: [] }),
        activeIds: async () => new Set<string>(),
        messagePage: async (_sid: string, cursor?: string | null) => {
          cursors.push(cursor ?? null);
          await sleep(1000);
          const end = cursor ? Number(cursor) : asc.length;
          const start = Math.max(0, end - 200);
          return { ok: true, messages: asc.slice(start, end).reverse(), next: start > 0 ? String(start) : null };
        },
      } as never,
      state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
    });
    let last: { body: Json } | null = null;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      last = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_slow", helperSessionID: "ses_slow", turns: ["start"] });
      durations.push(Date.now() - t0);
    }
    const slowTurn = (last!.body.turns as Json).start as Json;
    check("L1: every 1,000 ms page still makes progress (one page per look, budget between pages) and finishes",
      cursors.length === 3 && new Set(cursors.map((c) => String(c))).size === 3 &&
        durations.every((d) => d >= 950 && d < 1800) &&
        slowTurn.state === "completed" && String(slowTurn.finalText ?? "").includes("SLOW_FINAL"),
      `cursors=${cursors.map(String).join(",")} durations=${durations.join(",")} state=${String(slowTurn.state)}`);
  }
  // Fault 1 unit: failed page is visible, retried (never silent), and recovers.
  {
    const rec = {
      requestId: "req_fail", callerId: "mch_C", sessionID: "ses_fail", agent: "general", description: "d",
      model: "m", folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
      turns: { start: { promptMessageId: "msg_prompt", posted: true, createdAt: 1 } }, createdAt: 1, updatedAt: 1,
    };
    const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req_fail": rec } };
    let calls = 0;
    let fail = true;
    const peer = createRemoteAgentPeer({
      deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
      engine: {
        sessionInfo: async (sid: string) => ({ id: sid }),
        inbox: async () => ({ ok: true, items: [] }),
        activeIds: async () => new Set<string>(),
        messagePage: async () => {
          calls++;
          if (fail) return { ok: false, messages: [], next: null };
          return {
            ok: true,
            messages: [
              { id: "msg_a", type: "assistant", content: [{ type: "text", text: "RECOVERED" }] },
              { id: "msg_prompt", type: "user" },
            ],
            next: null,
          };
        },
      } as never,
      state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
    });
    const r1 = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_fail", helperSessionID: "ses_fail", turns: ["start"] });
    const r2 = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_fail", helperSessionID: "ses_fail", turns: ["start"] });
    const failCalls = calls;
    fail = false;
    const r3 = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_fail", helperSessionID: "ses_fail", turns: ["start"] });
    const t1 = (r1.body.turns as Json).start as Json;
    const t3 = (r3.body.turns as Json).start as Json;
    check("L1: a failed page shows 'cannot read the chat on X', stays retried, and later recovers",
      r1.body.readError === "cannot read the chat on X" && t1.state === "running" && t1.error === "cannot read the chat on X" &&
        r2.body.readError === "cannot read the chat on X" && failCalls === 2 &&
        r3.body.readError === null && t3.state === "completed" && String(t3.finalText ?? "").includes("RECOVERED"),
      `r1=${String(r1.body.readError)} r2=${String(r2.body.readError)} failCalls=${failCalls} r3=${String(t3.state)}/${String(r3.body.readError)}`);
  }
  // Fault 2 unit: delayed follow-up prompt (appears 5 s later) is not pre-empted by the previous answer.
  {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const oldMsgs = [
        { id: "msg_start", type: "user" },
        { id: "msg_old", type: "assistant", content: [{ type: "text", text: "OLD_ANSWER" }] },
      ];
      let messages = oldMsgs.slice();
      const rec = {
        requestId: "req_late", callerId: "mch_C", sessionID: "ses_late", agent: "general", description: "d",
        model: "m", folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
        turns: {
          start: { promptMessageId: "msg_start", posted: true, createdAt: fakeNow - 5_000, finalState: "completed", finalText: "OLD_ANSWER", finalAt: fakeNow - 4_000 },
          f1: { promptMessageId: "msg_f1", posted: true, createdAt: fakeNow },
        },
        createdAt: fakeNow - 5_000, updatedAt: fakeNow,
      };
      const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req_late": rec } };
      const peer = createRemoteAgentPeer({
        deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
        engine: {
          sessionInfo: async (sid: string) => ({ id: sid }),
          inbox: async () => ({ ok: true, items: [] }),
          activeIds: async () => new Set<string>(),
          messagePage: async () => ({ ok: true, messages: messages.slice().reverse(), next: null }),
        } as never,
        state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
      });
      const first = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_late", helperSessionID: "ses_late", turns: ["start", "f1"] });
      const f1a = (first.body.turns as Json).f1 as Json;
      fakeNow += 5_000;
      messages = [
        ...oldMsgs,
        { id: "msg_f1", type: "user" },
        { id: "msg_new", type: "assistant", content: [{ type: "text", text: "NEW_ANSWER" }] },
      ];
      const second = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_late", helperSessionID: "ses_late", turns: ["start", "f1"] });
      const f1b = (second.body.turns as Json).f1 as Json;
      check("L1: follow-up prompt admitted 5 s later never delivers the previous answer; only the new answer is delivered",
        f1a.state === "running" && f1b.state === "completed" && f1b.finalText === "NEW_ANSWER" &&
          !String(f1b.finalText).includes("OLD_ANSWER") && !String(f1b.finalText).includes(PROMPT_GONE_NOTE),
        `first=${String(f1a.state)} second=${String(f1b.state)} final=${String(f1b.finalText)}`);
    } finally {
      Date.now = realNow;
    }
  }
  // Fault 2 unit: fallback needs >60 s turn, two exhausted looks >=10 s apart, and empty engine inbox.
  {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      let inboxItems: Array<Record<string, unknown>> = [];
      const rec = {
        requestId: "req_gone", callerId: "mch_C", sessionID: "ses_gone", agent: "general", description: "d",
        model: "m", folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
        turns: { f1: { promptMessageId: "msg_missing", posted: true, createdAt: fakeNow - PROMPT_GONE_MIN_AGE_MS - 1000 } },
        createdAt: fakeNow - PROMPT_GONE_MIN_AGE_MS - 1000, updatedAt: fakeNow,
      };
      const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req_gone": rec } };
      const peer = createRemoteAgentPeer({
        deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
        engine: {
          sessionInfo: async (sid: string) => ({ id: sid }),
          inbox: async () => ({ ok: true, items: inboxItems.slice() }),
          activeIds: async () => new Set<string>(),
          messagePage: async () => ({
            ok: true,
            messages: [{ id: "msg_old", type: "assistant", content: [{ type: "text", text: "OLD_ANSWER" }] }],
            next: null,
          }),
        } as never,
        state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
      });
      const call = () => peer.status("mch_C", { callerId: "mch_C", requestId: "req_gone", helperSessionID: "ses_gone", turns: ["f1"] });
      const stateOf = (r: { body: Json }) => String(((r.body.turns as Json).f1 as Json).state);
      const finalOf = (r: { body: Json }) => String(((r.body.turns as Json).f1 as Json).finalText ?? "");
      const r1 = await call();
      fakeNow += 5_000;
      const r2 = await call();
      inboxItems = [{ id: "msg_inbox", type: "user", payload: { text: "pending" } }];
      fakeNow += 10_000;
      const r3 = await call();
      inboxItems = [];
      const r4 = await call();
      fakeNow += PROMPT_GONE_CONFIRM_GAP_MS;
      const r5 = await call();
      check("L1: prompt-gone fallback requires >60 s, two exhausted looks >=10 s apart, and no pending inbox input",
        stateOf(r1) === "running" && stateOf(r2) === "running" && stateOf(r3) === "running" &&
          stateOf(r4) === "running" && stateOf(r5) === "completed" &&
          finalOf(r5).includes("OLD_ANSWER") && finalOf(r5).includes(PROMPT_GONE_NOTE),
        `states=${[r1, r2, r3, r4, r5].map(stateOf).join(",")}`);
    } finally {
      Date.now = realNow;
    }
  }
  // Fault 2 unit: two open follow-ups that ran one after the other each get their own answer.
  {
    const messages = [
      { id: "msg_start", type: "user" },
      { id: "msg_start_answer", type: "assistant", content: [{ type: "text", text: "START_ANSWER" }] },
      { id: "msg_f1", type: "user" },
      { id: "msg_f1_answer", type: "assistant", content: [{ type: "text", text: "FIRST_FOLLOWUP_ANSWER" }] },
      { id: "msg_f2", type: "user" },
      { id: "msg_f2_answer", type: "assistant", content: [{ type: "text", text: "SECOND_FOLLOWUP_ANSWER" }] },
    ];
    const now = Date.now();
    const rec = {
      requestId: "req_two", callerId: "mch_C", sessionID: "ses_two", agent: "general", description: "d",
      model: "m", folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
      turns: {
        start: { promptMessageId: "msg_start", posted: true, createdAt: now - 3000, finalState: "completed", finalText: "START_ANSWER", finalAt: now - 2000 },
        f1: { promptMessageId: "msg_f1", posted: true, createdAt: now - 1500 },
        f2: { promptMessageId: "msg_f2", posted: true, createdAt: now - 500 },
      },
      createdAt: now - 3000, updatedAt: now,
    };
    const state = { version: 1 as const, outbound: {}, inbound: { "mch_C:req_two": rec } };
    const peer = createRemoteAgentPeer({
      deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
      engine: {
        sessionInfo: async (sid: string) => ({ id: sid }),
        inbox: async () => ({ ok: true, items: [] }),
        activeIds: async () => new Set<string>(),
        messagePage: async () => ({ ok: true, messages: messages.slice().reverse(), next: null }),
      } as never,
      state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
    });
    const res = await peer.status("mch_C", { callerId: "mch_C", requestId: "req_two", helperSessionID: "ses_two", turns: ["f1", "f2"] });
    const turns = res.body.turns as Json;
    const f1 = turns.f1 as Json, f2 = turns.f2 as Json;
    check("L1: two open follow-ups that ran one after the other each get their own answer (no cross-answer)",
      f1.state === "completed" && f1.finalText === "FIRST_FOLLOWUP_ANSWER" &&
        f2.state === "completed" && f2.finalText === "SECOND_FOLLOWUP_ANSWER",
      `f1=${String(f1.finalText)} f2=${String(f2.finalText)}`);
  }

  // L1 unit: two prompts answered together ([prompt1, prompt2, assistant]) finalize prompt1 with the newer state marker.
  {
    const longAnswer = "LONG_TOGETHER_ANSWER";
    const mkPeer = (sessionID: string, requestId: string, messages: Array<Record<string, unknown>>, turns: Record<string, Record<string, unknown>>) => {
      const now = Date.now();
      const rec = {
        requestId, callerId: "mch_C", sessionID, agent: "general", description: "d", model: "m",
        folder: "/tmp", parentRemoteLevel: 0, remoteLevel: 1,
        turns: Object.fromEntries(Object.entries(turns).map(([id, t]) => [id, { posted: true, createdAt: now, ...t }])),
        createdAt: now, updatedAt: now,
      };
      const state = { version: 1 as const, outbound: {}, inbound: { [`mch_C:${requestId}`]: rec } };
      return {
        peer: createRemoteAgentPeer({
          deps: { self: () => ({ id: "mch_X", name: "X", home: "/tmp" }) } as never,
          engine: {
            sessionInfo: async (sid: string) => ({ id: sid }),
            inbox: async () => ({ ok: true, items: [] }),
            activeIds: async () => new Set<string>(),
            messagePage: async () => ({ ok: true, messages: messages.slice().reverse(), next: null }),
          } as never,
          state: state as never, save: () => {}, inboundBySession: new Map(), markOf: () => null,
        }),
        rec,
      };
    };
    const pair = mkPeer(
      "ses_together2", "req_together2",
      [
        { id: "msg_p1", type: "user" },
        { id: "msg_p2", type: "user" },
        { id: "msg_a", type: "assistant", content: [{ type: "text", text: longAnswer }] },
      ],
      { f1: { promptMessageId: "msg_p1" }, f2: { promptMessageId: "msg_p2" } },
    );
    const pairRes = await pair.peer.status("mch_C", { callerId: "mch_C", requestId: "req_together2", helperSessionID: "ses_together2", turns: ["f1", "f2"] });
    const pairTurns = pairRes.body.turns as Json;
    const p1 = pairTurns.f1 as Json, p2 = pairTurns.f2 as Json;
    check("L1: [prompt1, prompt2, assistant] gives prompt2 the answer and prompt1 the newer-state marker",
      p1.state === "completed" && p1.finalText === ANSWERED_TOGETHER_TEXT &&
        p2.state === "completed" && p2.finalText === longAnswer &&
        !String(p1.finalText).includes(longAnswer),
      `p1=${String(p1.state)}/${String(p1.finalText)} p2=${String(p2.state)}/${String(p2.finalText)}`);
    const triple = mkPeer(
      "ses_together3", "req_together3",
      [
        { id: "msg_p1", type: "user" },
        { id: "msg_p2", type: "user" },
        { id: "msg_p3", type: "user" },
        { id: "msg_a", type: "assistant", content: [{ type: "text", text: longAnswer }] },
      ],
      { f1: { promptMessageId: "msg_p1" }, f2: { promptMessageId: "msg_p2" }, f3: { promptMessageId: "msg_p3" } },
    );
    const tripleRes = await triple.peer.status("mch_C", { callerId: "mch_C", requestId: "req_together3", helperSessionID: "ses_together3", turns: ["f1", "f2", "f3"] });
    const tripleTurns = tripleRes.body.turns as Json;
    const t1 = tripleTurns.f1 as Json, t2 = tripleTurns.f2 as Json, t3 = tripleTurns.f3 as Json;
    check("L1: [prompt1, prompt2, prompt3, assistant] gives prompt3 the answer and both older prompts the marker",
      t1.state === "completed" && t1.finalText === ANSWERED_TOGETHER_TEXT &&
        t2.state === "completed" && t2.finalText === ANSWERED_TOGETHER_TEXT &&
        t3.state === "completed" && t3.finalText === longAnswer &&
        !String(t1.finalText).includes(longAnswer) && !String(t2.finalText).includes(longAnswer),
      `t1=${String(t1.state)}/${String(t1.finalText)} t2=${String(t2.state)}/${String(t2.finalText)} t3=${String(t3.state)}/${String(t3.finalText)}`);
    const lone = mkPeer(
      "ses_lone", "req_lone",
      [{ id: "msg_p1", type: "user" }],
      { f1: { promptMessageId: "msg_p1" } },
    );
    const loneRes = await lone.peer.status("mch_C", { callerId: "mch_C", requestId: "req_lone", helperSessionID: "ses_lone", turns: ["f1"] });
    check("L1: a prompt found with an empty region and no newer final prompt keeps waiting",
      String((loneRes.body.turns as Json).f1 && ((loneRes.body.turns as Json).f1 as Json).state) === "running");
  }

  // Bounded records unit.
  {
    const { pruneState, MAX_RECORDS } = await import("../../server/machines/remoteAgentState");
    const now = Date.now();
    const state = { version: 1 as const, outbound: {} as Record<string, unknown>, inbound: {} as Record<string, unknown> };
    for (let i = 0; i < 420; i++) {
      state.outbound[`r${i}`] = {
        requestId: `r${i}`,
        parentSessionID: "ses_p",
        machineId: "mch_B",
        machineName: "B",
        agent: "general",
        description: "d",
        parentRemoteLevel: 0,
        state: "completed",
        turns: { start: { id: "start", kind: "start", sent: true, state: "completed", delivered: true, createdAt: now + i, updatedAt: now + i } },
        createdAt: now + i,
        updatedAt: now + i,
      };
    }
    pruneState(state as never);
    check("state: records stay bounded", Object.keys(state.outbound).length <= MAX_RECORDS, String(Object.keys(state.outbound).length));
  }

  // Script sequencing: A tool calls first, then idle repeated for extra turns.
  const { idBHolder } = { idBHolder: { id: "" } };
  const A_SCRIPT: MockModelScript = {
    chunkSize: 64,
    chunkDelayMs: 0,
    turns: [
      [{ tool: { name: "subagent", args: { agent: "general", description: "child one", prompt: "First task", machine: "__MACHINE__" }, id: "call_remote_1" } }],
      [{ text: "A_AFTER_CHILD1" }],
      [{ text: "A_SAW_CHILD1_RESULT" }],
      [{ tool: { name: "subagent", args: { agent: "general", description: "follow up", prompt: "Second task", sessionID: "__CHILD__" }, id: "call_remote_follow_1" } }],
      [{ text: "A_AFTER_FOLLOWUP_TOOL" }],
      [{ text: "A_SAW_FOLLOWUP_RESULT" }],
      [{ tool: { name: "machine_rename", args: { name: "A-CONFIRMED-NAME" }, id: "call_rename_confirm_1" } }],
      [{ text: "A_CONFIG_APPROVED" }],
      [{ tool: { name: "subagent", args: { agent: "general", description: "local child", prompt: "do local work" }, id: "call_local_1" } }],
      [{ text: "A_AFTER_LOCAL_TOOL" }],
      [{ text: "A_HELPER_MOVED_DONE" }],
    ],
  };
  const slow = (marker: string, repeat: number, delay = 90): MockTurn => [
    { text: marker + " " + "z".repeat(repeat), chunkSize: 10, chunkDelayMs: delay },
  ];
  const B_SCRIPT: MockModelScript = {
    chunkSize: 64,
    chunkDelayMs: 0,
    turns: [
      [{ text: "B_TOOL_PAIR_EXISTING_DONE" }],
      [{ text: "B_TOOL_PAIR_NEW_DONE" }],
      [{ text: "B_CHILD_ONE_DONE" }],
      [{ text: "B_CHILD_FOLLOWUP_DONE" }],
      [{ text: "B_IDEM_DONE" }],
      [{ text: "B_CAP_HEAD " + "C".repeat(210 * 1024), chunkSize: 65536, chunkDelayMs: 0 }],
      slow("B_STOP_ME", 420, 90),
      slow("B_DELETE_DONE", 360, 90),
      slow("B_MOVE_CALLER_DONE", 420, 90),
      [{ text: "B_PARENT_SYNTH_IDLE" }],
      [{ text: "B_HELPER_FIRST_DONE" }],
      [{ text: "B_UNPAIRED_DONE" }],
      [{ text: "B_AUTO_DONE" }],
      slow("B_BURST_DONE", 520, 90),
    ],
  };

  hA = await startIsolated(A_ROOT, join(EVIDENCE_DIR, "artifacts-A"), A_SCRIPT, procA);
  hB = await startIsolated(B_ROOT, join(EVIDENCE_DIR, "artifacts-B"), B_SCRIPT, procB);
  const a = hA;
  const b = hB;
  const nonAuxB = () =>
    ((b.mockModel?.requests() ?? []) as unknown as Array<Record<string, unknown>>).filter((r) => r.auxiliary !== true);
  const setBTurnsFromNow = (...turns: MockTurn[]): void => {
    const at = nonAuxB().length;
    const filler: MockTurn = [{ text: "B_FILLER" }];
    const next: MockTurn[] = Array.from({ length: at }, () => filler);
    next.push(...turns);
    B_SCRIPT.turns.splice(0, B_SCRIPT.turns.length, ...next);
  };
  const waitBIdle = async (sessionID: string): Promise<boolean> =>
    pollUntil(async () => {
      const act = await j(`${b.proxy.url}/api/session/active`);
      const data = act.body.data && typeof act.body.data === "object" ? (act.body.data as Json) : {};
      return typeof data[sessionID] === "undefined";
    }, 20_000, 100);
  check("two isolated proxies and engines boot", (await a.client.ready()).ok === true && (await b.client.ready()).ok === true);

  writeNormalBridge(A_ROOT, a.proxy.port);
  writeNormalBridge(B_ROOT, b.proxy.port);
  const pluginA = await installMachinePlugin(a, A_ROOT);
  const pluginB = await installMachinePlugin(b, B_ROOT);
  check("machine plugin active on both engines", pluginA && pluginB);
  mkdirSync(join(B_ROOT, "work", "app"), { recursive: true });
  const pairProbeExistingSid = String(
    (await b.client.createSession({ location: { directory: join(B_ROOT, "work", "app") }, title: "tool probe existing" })).id,
  );

  const { idA, idB } = await pairProxies(a, b);
  idBHolder.id = idB;
  check("two isolated proxies pair and link both ways", idA.startsWith("mch_") && idB.startsWith("mch_"), `${idA} ${idB}`);
  await sleep(1200);

  // ---- B6: plugin activated unpaired, paired later (real engine) -----------
  const pairedTools = ["machines_list", "session_move", "machine_notes", "machine_get_files"];
  const beforePairExisting = nonAuxB().length;
  const pairExistingPrompt = await post(`${b.proxy.url}/api/session/${encodeURIComponent(pairProbeExistingSid)}/prompt`, { text: "B_TOOL_PROBE_PAIR" });
  const pairExistingSeen = await pollUntil(() => nonAuxB().length > beforePairExisting, 15_000, 100);
  await sleep(150);
  const pairExistingUpdate = latestSystemUpdateText(nonAuxB().at(-1) as Record<string, unknown> | undefined);
  const pairExistingAdded = pairedTools.every((n) => pairExistingUpdate.includes("- tools." + n));
  await waitBIdle(pairProbeExistingSid);
  const pairNewSession = await b.client.createSession({ location: { directory: join(B_ROOT, "work", "app") }, title: "tool probe new" });
  const pairNewSid = String(pairNewSession.id);
  const beforePairNew = nonAuxB().length;
  const pairNewPrompt = await post(`${b.proxy.url}/api/session/${encodeURIComponent(pairNewSid)}/prompt`, { text: "B_TOOL_PROBE_NEW" });
  const pairNewSeen = await pollUntil(() => nonAuxB().length > beforePairNew, 15_000, 100);
  await sleep(150);
  const pairNewSystem = systemPromptText(nonAuxB().at(-1) as Record<string, unknown> | undefined);
  const pairNewHas = pairedTools.every((n) => pairNewSystem.includes("- tools." + n));
  await waitBIdle(pairNewSid);
  check("B6: pairing after plugin activation adds paired tools to an existing and a new chat (real engine)",
    pluginA && pluginB && pairExistingPrompt.status === 200 && pairExistingSeen && pairExistingAdded &&
      pairNewPrompt.status === 200 && pairNewSeen && pairNewHas,
    `existing=${pairExistingAdded} new=${pairNewHas} statuses=${pairExistingPrompt.status}/${pairNewPrompt.status}`);

  for (const turn of A_SCRIPT.turns) {
    for (const step of turn) {
      if (step.tool?.args?.machine === "__MACHINE__") step.tool.args.machine = idB;
    }
  }
  const repoA = join(A_ROOT, "work", "app");
  const repoB = join(B_ROOT, "work", "app");
  const remoteUrl = "https://example.test/org/remoteagents.git";
  initRepo(repoA, remoteUrl);
  writeFileSync(join(repoA, "a.txt"), "base\n");
  runGit(repoA, ["add", "-A"]);
  runGit(repoA, ["commit", "-q", "-m", "base"]);
  initRepo(repoB, remoteUrl);
  runGit(repoB, ["fetch", "-q", repoA, "main"]);
  runGit(repoB, ["checkout", "-q", "-B", "main", "FETCH_HEAD"]);

  // ---- Browser up with auto-accept ON (B1/B2 must ignore it) ---------------
  let browserOK = a.ui.available;
  if (browserOK) {
    await a.ui.goto("/");
    await sleep(1200);
    await a.ui.evaluate(
      `localStorage.setItem("webui.prefs", JSON.stringify({ ...(JSON.parse(localStorage.getItem("webui.prefs") || "{}")), autoAcceptPermissions: true }))`,
    );
    await a.ui.goto("/");
    await sleep(1500);
    const prefNow = String(await a.ui.evaluate(`localStorage.getItem("webui.prefs")`));
    browserOK = prefNow.includes('"autoAcceptPermissions":true');
  }
  check("browser available with auto-accept ON on A", browserOK);

  // ---- 1. Remote start via normal subagent tool + result once ---------------
  const mainParent = await a.client.createSession({ location: { directory: repoA }, title: "remote parent" });
  const mainID = String(mainParent.id);
  await post(`${a.proxy.url}/api/session/${mainID}/prompt`, { text: "start remote child" });
  const mainDone = await pollUntil(async () => {
    const exp = await getExport(a, mainID);
    return assistantTexts(exp.messages).includes("A_AFTER_CHILD1") && assistantTexts(exp.messages).includes("A_SAW_CHILD1_RESULT");
  }, 45_000, 250);
  const mainExp = await getExport(a, mainID);
  const mainResults = remoteResults(mainExp.messages);
  const mainResultText = typeof mainResults[0]?.text === "string" ? (mainResults[0]!.text as string) : "";
  const startTool = mainExp.messages
    .flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : []))
    .find((c) => c.type === "tool" && c.name === "subagent" && !JSON.stringify(c).includes("Second task"));
  const startToolMeta =
    startTool && startTool.state && typeof startTool.state === "object"
      ? ((startTool.state as Json).metadata as Json | undefined)
      : undefined;
  const mainChild = childByRequest(await remoteSessionList(b), `${mainID}:call_remote_1`);
  const mainChildID = String(mainChild?.id ?? "");
  check("normal subagent tool with machine started helper on X in same project folder",
    mainDone &&
      mainResults.length === 1 &&
      mainResultText.includes("B_CHILD_ONE_DONE") &&
      mainResultText.includes(idB) &&
      mainResultText.includes(repoB) &&
      mainResultText.includes("Git: branch main, 0 changed file(s)") &&
      String(startToolMeta?.sessionID ?? "") === mainChildID &&
      mainChildID.startsWith("ses_"),
    `child=${mainChildID} results=${mainResults.length} meta=${JSON.stringify(startToolMeta)}`,);
  check("remote helper has parent metadata and no foreign parentID",
    !!mainChild &&
      mainChild.parentID === undefined &&
      (() => {
        const meta = mainChild.metadata as Json | undefined;
        const ra = meta && typeof meta === "object" ? (meta.webuiRemoteAgent as Json | undefined) : undefined;
        return ra?.parentSessionID === mainID && ra?.callerId === idA;
      })(),
    JSON.stringify(mainChild?.metadata ?? null).slice(0, 260),);

  // ---- 2. Follow-up via subagent sessionID (plugin knows it is remote) ------
  for (const turn of A_SCRIPT.turns) {
    for (const step of turn) {
      if (step.tool?.args?.sessionID === "__CHILD__") step.tool.args.sessionID = mainChildID;
    }
  }
  await post(`${a.proxy.url}/api/session/${mainID}/prompt`, { text: "please follow up" });
  const followDone = await pollUntil(async () => {
    const exp = await getExport(a, mainID);
    return assistantTexts(exp.messages).includes("A_SAW_FOLLOWUP_RESULT");
  }, 45_000, 250);
  const followExp = await getExport(a, mainID);
  const followResults = remoteResults(followExp.messages);
  const followResult = followResults.find((m) => String(m.text ?? "").includes("B_CHILD_FOLLOWUP_DONE"));
  const followChildMsgs = mainChildID ? await messageList(b, mainChildID) : [];
  check("follow-up through the tool reaches the remote helper and result arrives once",
    followDone &&
      followResults.length === 2 &&
      !!followResult &&
      JSON.stringify(followChildMsgs).includes("Second task") &&
      JSON.stringify(followChildMsgs).includes("B_CHILD_FOLLOWUP_DONE"),
    `results=${followResults.length}`,);

  // ---- 3. B2 confirmation: tool waits for logged-in browser, not permission --
  const configSession = await a.client.createSession({ location: { directory: repoA }, title: "config gate" });
  const configID = String(configSession.id);
  const beforeName = String(((await j(`${a.proxy.url}/api/webui/machines`)).body.self as Json | undefined)?.name ?? "");
  const cfgPrompt = await post(`${a.proxy.url}/api/session/${configID}/prompt`, { text: "rename this machine" });
  check("config tool prompt accepted", cfgPrompt.status === 200);
  const pendingListed = await pollUntil(async () => {
    const r = await j(`${a.proxy.url}/api/webui/approvals`);
    const list = Array.isArray(r.body.pending) ? (r.body.pending as Array<Record<string, unknown>>) : [];
    return list.some((c) => c.kind === "machine_rename" && c.sessionID === configID && c.summary === "Rename this machine to A-CONFIRMED-NAME");
  }, 20_000, 200);
  const pendingRes = await j(`${a.proxy.url}/api/webui/approvals`);
  const confirmations = (Array.isArray(pendingRes.body.pending) ? pendingRes.body.pending : []) as Array<Record<string, unknown>>;
  const pendingConfirm = confirmations.find((c) => c.kind === "machine_rename" && c.sessionID === configID);
  const confirmID = String(pendingConfirm?.id ?? "");
  const permsNow = (await a.client.sessionPermissions(configID)) as Array<Record<string, unknown>>;
  const nameWaiting = String(((await j(`${a.proxy.url}/api/webui/machines`)).body.self as Json | undefined)?.name ?? "");
  check("machine_rename is a proxy-held pending approval with what/machine/chat, no engine permission, no rename yet",
    pendingListed &&
      !!confirmID &&
      confirmations.some((c) => c.decidingMachineId === idA && c.decidingMachineName === beforeName && c.chatTitle === "config gate") &&
      !permsNow.some((p) => String(p.action ?? "").startsWith("machine_")) &&
      nameWaiting === beforeName &&
      typeof pendingConfirm?.expiresAt === "number",
    `id=${confirmID} pending=${confirmations.length} perms=${permsNow.length}`,);
  // Agent token can only ask/read: it cannot list or decide browser approvals.
  const tokenList = await agentCall(A_ROOT, a.proxy.port, "GET", "/api/webui/approvals");
  const tokenConfirm = await agentCall(A_ROOT, a.proxy.port, "POST", `/api/webui/approvals/${encodeURIComponent(confirmID)}/decide`, { decision: "approve", machineId: idA, });
  const tokenMode = await agentCall(A_ROOT, a.proxy.port, "PUT", "/api/webui/approvals/mode", { mode: "full" });
  const oldConfigRoute = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/config/rename", { name: "OldRoute" });
  check("agent token cannot list/decide/change mode via the browser route and old config routes are gone",
    tokenList.status === 403 && tokenConfirm.status === 403 && tokenMode.status === 403 && oldConfigRoute.status === 404,
    `list=${tokenList.status} confirm=${tokenConfirm.status} mode=${tokenMode.status} old=${oldConfigRoute.status}`,);

  // ---- Browser look: helper row + confirmation (desktop and phone) ---------
  let shots: string[] = [];
  if (browserOK) {
    await a.ui.goto(`/session/${configID}`);
    await sleep(800);
    const body = await a.ui.bodyText();
    if (body.includes("finished") && (await a.ui.count("[data-oc-subagents-finished]")) > 0) {
      await a.ui.click("[data-oc-subagents-finished]").catch(() => undefined);
      await sleep(300);
    }
    await a.ui.waitFor(`document.body.innerText.includes("A-CONFIRMED-NAME")`, { timeoutMs: 15_000 }).catch(() => undefined);
    const desktopShot = await a.ui.screenshot(join(EVIDENCE_DIR, "remote-agents-desktop.png"));
    shots.push(desktopShot);
    const desktopText = await a.ui.bodyText();
    const helperRowVisible = desktopText.includes("child one (@general subagent)") || desktopText.includes("child one");
    check("browser desktop: confirmation panel and helper row visible",
      desktopText.includes("Rename this machine to A-CONFIRMED-NAME") && helperRowVisible,
      `helperRow=${helperRowVisible}`,);
    // Forged remote metadata must not reparent under a foreign/local chat.
    const forged = await b.client.createSession({ location: { directory: repoB }, title: "FORGED_CHILD" });
    const forgedID = String(forged.id);
    await b.client.json(`/api/session/${forgedID}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        metadata: { webuiRemoteAgent: { callerId: "mch_FOREIGN_FOREIGN_FOREIGN_FA", parentSessionID: mainID, requestId: "forged" } },
      }),
    }).catch(() => undefined);
    await sleep(800);
    await a.ui.goto(`/session/${configID}`);
    await sleep(800);
    const forgedNested = String(
      await a.ui.evaluate(
        `(document.querySelector('[data-oc-session-group="${mainID}"]')?.textContent || "").includes("FORGED_CHILD")`,
      ),
    );
    check("nesting: forged parent metadata from another caller is not nested under the chat", forgedNested !== "true", forgedNested);
    // Phone viewport (confirmation, then sidebar helper row).
    if (a.browser.chromium && a.ui.appUrl) {
      const launched = (await a.browser.chromium.launch({
        executablePath: a.browser.executablePath,
        headless: true,
        args: ["--no-sandbox"],
      })) as {
        newContext(o: Record<string, unknown>): Promise<{ newPage(): Promise<{ goto(u: string, o?: Record<string, unknown>): Promise<unknown>; waitForFunction(fn: () => boolean, a: null, o?: Record<string, unknown>): Promise<unknown>; evaluate(fn: () => unknown): Promise<unknown>; click(s: string): Promise<void>; screenshot(o: Record<string, unknown>): Promise<unknown> }> }>;
        close(): Promise<void>;
      };
      const ctx = await launched.newContext({ viewport: { width: 390, height: 844 } });
      const page = await ctx.newPage();
      await page.goto(`${a.ui.appUrl}/session/${configID}`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.body.innerText.includes("A-CONFIRMED-NAME"), null, { timeout: 20_000 });
      await page.screenshot({ path: join(EVIDENCE_DIR, "remote-agents-phone.png") });
      shots.push(join(EVIDENCE_DIR, "remote-agents-phone.png"));
      const phoneText = String(await page.evaluate(() => document.body.innerText));
      check("browser phone: confirmation panel visible", phoneText.includes("Rename this machine to A-CONFIRMED-NAME"), phoneText.slice(0, 100));
      // Also capture the mobile sidebar with the helper row (if the drawer opens).
      await page.click('[aria-label="Open sessions"]').catch(() => undefined);
      await sleep(400);
      const finishBtn = `[data-oc-subagents-finished]`;
      await page.click(finishBtn).catch(() => undefined);
      await sleep(300);
      const rowText = String(await page.evaluate(() => document.body.innerText));
      if (rowText.includes("child one")) {
        await page.screenshot({ path: join(EVIDENCE_DIR, "remote-agents-phone-helper-row.png") });
        shots.push(join(EVIDENCE_DIR, "remote-agents-phone-helper-row.png"));
      }
      await launched.close().catch(() => undefined);
    }
    // Approve through the real browser click: chat notification opens Settings › Security › Approvals.
    await a.ui.goto(`/session/${configID}`);
    await sleep(500);
    await a.ui.waitForSelector("[data-oc-confirmation-open]", { timeoutMs: 15_000 });
    await a.ui.click("[data-oc-confirmation-open]");
    await a.ui.waitForSelector("[data-oc-approval-approve]", { timeoutMs: 15_000 });
    await a.ui.screenshot(join(EVIDENCE_DIR, "remote-agents-approvals-desktop.png"));
    await a.ui.click("[data-oc-approval-approve]");
  } else {
    const res = confirmID ? await post(`${a.proxy.url}/api/webui/approvals/${encodeURIComponent(confirmID)}/decide`, { decision: "approve", machineId: idA }) : { status: 0 };
    check("confirmation approve fallback (no browser)", res.status === 200, String(res.status));
  }
  const cfgDone = await pollUntil(async () => {
    const exp = await getExport(a, configID);
    return assistantTexts(exp.messages).includes("A_CONFIG_APPROVED");
  }, 25_000, 250);
  const renamed = String(((await j(`${a.proxy.url}/api/webui/machines`)).body.self as Json | undefined)?.name ?? "");
  check("approved machine_rename runs once and renames this machine", cfgDone && renamed === "A-CONFIRMED-NAME", `name=${renamed}`);
  // Deny path via direct ask by name: the machine id is fixed at ask time.
  const bName = String(((await j(`${b.proxy.url}/api/webui/machines`)).body.self as Json | undefined)?.name ?? "");
  const askDeny = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/approval/ask", {
    action: "machine_unpair",
    sessionID: configID,
    params: { machine: bName },
  });
  const denyRecs = JSON.parse(readFileSync(join(A_ROOT, "state", "opencode-webui", `approvals.sandbox-${a.proxy.port}.json`), "utf8")) as {
    records: Record<string, { params?: { machine?: string } }>;
  };
  const fixedId = denyRecs.records[String(askDeny.body.id ?? "")]?.params?.machine === idB;
  const parseDeny = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/approval/${encodeURIComponent(String(askDeny.body.id ?? ""))}`);
  const denyPending = parseDeny.status === 200 && parseDeny.body.status === "pending";
  const denyDecide = await post(`${a.proxy.url}/api/webui/approvals/${encodeURIComponent(String(askDeny.body.id ?? ""))}/decide`, { decision: "deny", machineId: idA });
  const parseDenied = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/approval/${encodeURIComponent(String(askDeny.body.id ?? ""))}`);
  const stillPaired = ((await j(`${a.proxy.url}/api/webui/machines`)).body.machines as Array<Record<string, unknown>> | undefined)?.some((m) => m.id === idB);
  check("denied approval does not unpair and the agent reads the denial",
    denyPending && fixedId && denyDecide.status === 200 && parseDenied.status === 403 && parseDenied.body.status === "denied" && !!stillPaired,
    `decide=${denyDecide.status} agent=${parseDenied.status}:${String(parseDenied.body.status)} fixedId=${fixedId}`,);

  // ---- 3b. Local subagent on a paired machine still uses the local path ----
  const localParent = await a.client.createSession({ location: { directory: repoA }, title: "local parent" });
  const localParentID = String(localParent.id);
  const bBefore = (await remoteSessionList(b)).length;
  await post(`${a.proxy.url}/api/session/${localParentID}/prompt`, { text: "start local child" });
  await pollUntil(async () => {
    const sessions = await remoteSessionList(a);
    return sessions.some((s) => s.parentID === localParentID);
  }, 25_000, 250);
  const localSessions = await remoteSessionList(a);
  const localChildRow = localSessions.find((s) => s.parentID === localParentID);
  const localExp = await getExport(a, localParentID);
  const localTool = localExp.messages
    .flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : []))
    .find((c) => c.type === "tool" && c.name === "subagent");
  const localToolText = JSON.stringify(localTool ?? {});
  const bAfter = (await remoteSessionList(b)).length;
  check("local subagent call creates a local child with parentID, no remote metadata, no touch on B",
    !!localChildRow && bAfter === bBefore && !localToolText.includes('"remote":true'),
    `child=${String(localChildRow?.id ?? "")} bDelta=${bAfter - bBefore}`,);

  // ---- 4. B1: remote permission not auto-accepted, and shown in the page ----
  if (browserOK) {
    const permSession = await b.client.createSession({ location: { directory: repoB }, title: "REMOTE_PERM_TARGET" });
    const permSID = String(permSession.id);
    await a.ui.goto(`/session/${permSID}`);
    const active = await pollUntil(async () => {
      const r = await b.client.activeSessions();
      return r[permSID] !== undefined || true;
    }, 2000, 100);
    await b.client.json(`/api/session/${encodeURIComponent(permSID)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: [{ action: "shell", resource: "*", effect: "ask" }] }),
    });
    const mk = await post(`${b.proxy.url}/api/session/${encodeURIComponent(permSID)}/permission`, {
      action: "shell",
      resources: ["echo AUTO_REMOTE_ON"],
    });
    const permID = String((mk.body.data as Json | undefined)?.id ?? "");
    check("remote permission created on B", active && mk.status === 200 && !!permID, `id=${permID}`);
    const shown = await pollUntil(async () => {
      const body = await a.ui.bodyText();
      return body.includes("echo AUTO_REMOTE_ON") && body.includes("Permission required");
    }, 15_000, 300);
    await sleep(1800);
    const pendingB = await j(`${b.proxy.url}/api/session/${encodeURIComponent(permSID)}/permission`);
    const listB = Array.isArray(pendingB.body.data) ? (pendingB.body.data as Array<Record<string, unknown>>) : [];
    const stillPending = listB.some((p) => p.id === permID);
    const repliedEv = b.client.events.all().filter((e) => e.type === "permission.replied" && JSON.stringify(e.data ?? {}).includes(permID));
    const savedB = await j(`${b.proxy.url}/api/permission/saved`);
    check("B1: page shows remote permission and auto-accept ON at A does NOT answer it (X decides)",
      shown && stillPending && repliedEv.length === 0 && !JSON.stringify(savedB.body).includes("AUTO_REMOTE_ON"),
      `shown=${shown} pending=${stillPending} replied=${repliedEv.length}`,);
    if (permID) {
      await post(`${b.proxy.url}/api/session/${encodeURIComponent(permSID)}/permission/${permID}/reply`, { decision: "reject", message: null });
    }
  } else {
    check("B1 browser check skipped (no browser)", false);
  }

  // ---- 5. Idempotent start, missing model, folder required -------------------
  const idemParent = await a.client.createSession({ location: { directory: repoA }, title: "idem parent" });
  const idemID = String(idemParent.id);
  const idemReq = "idem-request-1";
  const idemStart1 = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: idemID, requestId: idemReq, machine: idB, agent: "general", description: "idem child", prompt: "Idempotent task", model: "mock/scripted", });
  const idemStart2 = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: idemID, requestId: idemReq, machine: idB, agent: "general", description: "idem child", prompt: "Idempotent task", model: "mock/scripted", });
  const idemChildID = String(idemStart1.body.sessionID ?? "");
  const idemResult = await pollUntil(async () => {
    const exp = await getExport(a, idemID);
    return remoteResults(exp.messages).some((m) => String(m.text ?? "").includes("B_IDEM_DONE"));
  }, 30_000, 250);
  const idemChildMsgs = idemChildID ? await messageList(b, idemChildID) : [];
  const idemUserPrompts = idemChildMsgs.filter((m) => m.type === "user").length;
  const idemBMatches = (await remoteSessionList(b)).filter((s) => JSON.stringify(s.metadata ?? {}).includes(idemReq)).length;
  check("same request id twice returns the same helper session and starts/prompts only once",
    idemStart1.status === 200 && idemStart2.status === 200 && !!idemChildID &&
      idemStart2.body.sessionID === idemStart1.body.sessionID && idemBMatches === 1 && idemUserPrompts === 1 &&
      idemResult && remoteResults((await getExport(a, idemID)).messages).length === 1,
    `sessions=${idemBMatches} prompts=${idemUserPrompts}`,);
  const missParent = await a.client.createSession({ location: { directory: repoA }, title: "missing model parent" });
  const sessionsBeforeMiss = (await remoteSessionList(b)).length;
  const missRes = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: String(missParent.id), requestId: "missing-model-request-1", machine: idB, agent: "general", description: "missing model child", prompt: "Should not start", model: "mock/does-not-exist", });
  const sessionsAfterMiss = (await remoteSessionList(b)).length;
  const missError = String(missRes.body.error ?? "");
  check("missing model is refused before start with X's available models",
    missRes.status === 409 && missError.includes("mock/does-not-exist") && missError.includes("mock/scripted") && sessionsAfterMiss === sessionsBeforeMiss,
    `status=${missRes.status}`,);
  const noProjectDir = join(A_ROOT, "work", "plain");
  mkdirSync(noProjectDir, { recursive: true });
  const plainParent = await a.client.createSession({ location: { directory: noProjectDir }, title: "plain parent" });
  const plainRes = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: String(plainParent.id), requestId: "no-directory-request-1", machine: idB, agent: "general", description: "plain child", prompt: "Should not start without a directory", model: "mock/scripted", });
  check("folder is never guessed: non-git parent without directory is refused",
    plainRes.status === 409 && String(plainRes.body.code ?? "") === "folder_required",
    `code=${String(plainRes.body.code)}`,);

  // ---- 6. Result cap 200 KB ---------------------------------------------------
  const capParent = await a.client.createSession({ location: { directory: repoA }, title: "cap parent" });
  const capID = String(capParent.id);
  const capStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: capID, requestId: "cap-request-1", machine: idB, agent: "general", description: "cap child", prompt: "long answer", model: "mock/scripted", });
  const capChildID = String(capStart.body.sessionID ?? "");
  const capDelivered = await pollUntil(async () => {
    const exp = await getExport(a, capID);
    return remoteResults(exp.messages).some((m) => String(m.text ?? "").includes("read the chat on"));
  }, 30_000, 300);
  const capExp = await getExport(a, capID);
  const capMsg = remoteResults(capExp.messages).find((m) => String(m.text ?? "").includes("read the chat on"));
  const capText = typeof capMsg?.text === "string" ? (capMsg.text as string) : "";
  const capStatus = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(capChildID)}`);
  const capFinal = String((((capStatus.body.helper as Json | undefined)?.turns as Array<Record<string, unknown>> | undefined)?.[0]?.finalText) ?? "");
  check("huge result is capped at 200 KB with read-the-chat-on-X pointer",
    capDelivered && capText.includes("Result truncated at 200 KB") && capText.includes("read the chat on") &&
      capText.includes("laptop") && capText.length < 200 * 1024 + 800 &&
      capFinal.length <= 200 * 1024 + 300 && capFinal.includes("Result truncated at 200 KB"),
    `len=${capText.length} final=${capFinal.length}`,);

  // ---- 7. Stop -----------------------------------------------------------------
  const stopParent = await a.client.createSession({ location: { directory: repoA }, title: "stop parent" });
  const stopParentID = String(stopParent.id);
  const stopStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: stopParentID, requestId: "stop-request-1", machine: idB, agent: "general", description: "slow stop child", prompt: "Stop me", model: "mock/scripted", });
  const stopChildID = String(stopStart.body.sessionID ?? "");
  const stopActive = await pollUntil(async () => {
    const act = await j(`${b.proxy.url}/api/session/active`);
    return typeof (act.body.data as Json | undefined)?.[stopChildID] !== "undefined";
  }, 15_000, 100);
  const stopCall = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/stop", { sessionID: stopChildID });
  const stopSettled = await pollUntil(async () => {
    const exp = await getExport(a, stopParentID);
    return remoteResults(exp.messages).some((m) => {
      const t = String(m.text ?? "");
      return t.includes("interrupted") || t.includes("stopped") || t.includes("Stop");
    });
  }, 20_000, 200);
  const stopActiveAfter = await j(`${b.proxy.url}/api/session/active`);
  check("stop interrupts the remote helper and result arrives once",
    stopStart.status === 200 && stopActive && stopCall.status === 200 && stopCall.body.ok === true &&
      stopSettled && remoteResults((await getExport(a, stopParentID)).messages).length === 1 &&
      typeof (stopActiveAfter.body.data as Json | undefined)?.[stopChildID] === "undefined",
    `results=${remoteResults((await getExport(a, stopParentID)).messages).length}`,);

  // ---- 8. Caller deleted: end, status keeps result, no more attempts ---------
  const delParent = await a.client.createSession({ location: { directory: repoA }, title: "caller delete parent" });
  const delParentID = String(delParent.id);
  const delStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: delParentID, requestId: "delete-parent-1", machine: idB, agent: "general", description: "delete caller helper", prompt: "long delete task", model: "mock/scripted", });
  const delChildID = String(delStart.body.sessionID ?? "");
  await pollUntil(async () => {
    const act = await j(`${b.proxy.url}/api/session/active`);
    return typeof (act.body.data as Json | undefined)?.[delChildID] !== "undefined";
  }, 15_000, 100);
  const del = await j(`${a.proxy.url}/api/session/${encodeURIComponent(delParentID)}`, { method: "DELETE" });
  await pollUntil(async () => JSON.stringify((await getExport(b, delChildID)).messages).includes("B_DELETE_DONE"), 20_000, 250);
  await sleep(3500);
  const delStatus = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(delChildID)}`);
  const delTurn = ((delStatus.body.helper as Json | undefined)?.turns as Array<Record<string, unknown>> | undefined)?.[0];
  const delExp = await getExport(a, delParentID);
  const delStatus2 = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(delChildID)}`);
  const delOutput = String(delStatus.body.output ?? "");
  check("B4 caller deleted: terminal, result readable via status, no retries",
    del.status === 204 && delExp.status === 404 && delTurn?.state === "completed" && delTurn?.delivered === false &&
      delTurn?.delivery === "parent_deleted" && delOutput.includes("B_DELETE_DONE") &&
      delOutput.includes("calling chat was deleted") &&
      JSON.stringify((delStatus2.body.helper as Json).turns) === JSON.stringify((delStatus.body.helper as Json).turns),
    `state=${String(delTurn?.state)} delivery=${String(delTurn?.delivery)}`,);

  // ---- 9. Caller moved: deliver to the destination exactly once -------------
  const moveParent = await a.client.createSession({ location: { directory: repoA }, title: "caller move parent" });
  const moveParentID = String(moveParent.id);
  const moveStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: moveParentID, requestId: "move-parent-1", machine: idB, agent: "general", description: "move caller helper", prompt: "long move task", model: "mock/scripted", });
  const moveChildID = String(moveStart.body.sessionID ?? "");
  await pollUntil(async () => {
    const act = await j(`${b.proxy.url}/api/session/active`);
    return typeof (act.body.data as Json | undefined)?.[moveChildID] !== "undefined";
  }, 15_000, 100);
  const moveReq = await post(`${a.proxy.url}/api/webui/machines/move`, { sessionID: moveParentID, to: idB, continue: false });
  const moveDone = await pollUntil(async () => {
    const marks = await j(`${a.proxy.url}/api/webui/machines/moved`);
    return !!(marks.body.moved as Json | undefined)?.[moveParentID] && ((marks.body.moved as Json)[moveParentID] as Json).movedTo === idB;
  }, 25_000, 250);
  await pollUntil(async () => JSON.stringify((await getExport(b, moveChildID)).messages).includes("B_MOVE_CALLER_DONE"), 25_000, 250);
  await sleep(3500);
  const moveStatus = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(moveChildID)}`);
  const moveTurn = ((moveStatus.body.helper as Json | undefined)?.turns as Array<Record<string, unknown>> | undefined)?.[0];
  const destExp = await getExport(b, moveParentID);
  const srcExp = await getExport(a, moveParentID);
  const destResults = remoteResults(destExp.messages).filter((m) => String(m.text ?? "").includes("B_MOVE_CALLER_DONE"));
  const srcResults = remoteResults(srcExp.messages).filter((m) => String(m.text ?? "").includes("B_MOVE_CALLER_DONE"));
  check("B4 caller moved: result delivered to the machine where the chat is now, exactly once",
    moveReq.status === 200 && moveDone && moveTurn?.delivered === true && moveTurn?.deliveredTo === idB &&
      destResults.length === 1 && srcResults.length === 0,
    `deliveredTo=${String(moveTurn?.deliveredTo)} dest=${destResults.length} src=${srcResults.length}`,);

  // ---- 10. Helper moved to caller: status/follow-up follow the mark ---------
  const hmParent = await a.client.createSession({ location: { directory: repoA }, title: "helper move parent" });
  const hmParentID = String(hmParent.id);
  const hmStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: hmParentID, requestId: "helper-move-1", machine: idB, agent: "general", description: "movable helper", prompt: "first task", model: "mock/scripted", });
  const hmChildID = String(hmStart.body.sessionID ?? "");
  const hmFirst = await pollUntil(async () => JSON.stringify((await getExport(a, hmParentID)).messages).includes("B_HELPER_FIRST_DONE"), 20_000, 200);
  const hmMove = await post(`${b.proxy.url}/api/webui/machines/move`, { sessionID: hmChildID, to: idA, continue: false });
  const hmMoved = await pollUntil(async () => {
    const marks = await j(`${b.proxy.url}/api/webui/machines/moved`);
    return !!(marks.body.moved as Json | undefined)?.[hmChildID] && ((marks.body.moved as Json)[hmChildID] as Json).movedTo === idA;
  }, 25_000, 200);
  await sleep(800);
  const hmStatus = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(hmChildID)}`);
  const hmHelper = (hmStatus.body.helper ?? {}) as Json;
  const hmOutput = String(hmStatus.body.output ?? "");
  const hmFollow = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/followup", { parentSessionID: hmParentID, helperSessionID: hmChildID, text: "FOLLOWUP_AFTER_MOVE", });
  const hmDestPrompt = await pollUntil(async () => JSON.stringify((await getExport(a, hmChildID)).messages).includes("FOLLOWUP_AFTER_MOVE"), 12_000, 200);
  const hmParentResult = await pollUntil(async () => {
    const exp = await getExport(a, hmParentID);
    return remoteResults(exp.messages).some(
      (m) => String(m.text ?? "").includes("A_HELPER_MOVED_DONE") && String(m.text ?? "").includes("Follow-up:"),
    );
  }, 15_000, 200);
  const hmSourceMsgs = JSON.stringify((await getExport(b, hmChildID)).messages);
  const hmDestMsgs = await getExport(a, hmChildID);
  check("B5 helper moved: status says where it is now; follow-up reaches the destination and result arrives",
    hmMove.status === 200 && hmFirst && hmMoved && hmStatus.status === 200 &&
      hmHelper.machineId === idA && hmHelper.movedFromMachineId === idB &&
      hmOutput.includes("moved from") && hmFollow.status === 200 &&
      hmDestPrompt && hmParentResult && assistantTexts(hmDestMsgs.messages).includes("A_HELPER_MOVED_DONE") &&
      !hmSourceMsgs.includes("FOLLOWUP_AFTER_MOVE"),
    `machine=${String(hmHelper.machineId)} from=${String(hmHelper.movedFromMachineId)}`,);

  // ---- 11. Helper moved to a machine not paired with the caller -------------
  const upParent = await a.client.createSession({ location: { directory: repoA }, title: "unpaired move parent" });
  const upParentID = String(upParent.id);
  const upStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: upParentID, requestId: "helper-unpaired-1", machine: idB, agent: "general", description: "unpaired helper", prompt: "unpaired task", model: "mock/scripted", });
  const upChildID = String(upStart.body.sessionID ?? "");
  await pollUntil(async () => JSON.stringify((await getExport(a, upParentID)).messages).includes("B_UNPAIRED_DONE"), 20_000, 200);
  // Runtime mark fixture: the helper's source machine says it moved to a machine
  // the caller does not have paired.
  const movedFileB = join(B_ROOT, "state", "opencode-webui", `moved.sandbox-${b.proxy.port}.json`);
  let movedState: { version: number; marks: Record<string, unknown> } = { version: 1, marks: {} };
  try {
    if (existsSync(movedFileB)) movedState = JSON.parse(readFileSync(movedFileB, "utf8")) as typeof movedState;
  } catch {
    /* fresh */
  }
  const fakeDest = "mch_FAKEUNPAIRED000000000000000";
  movedState.marks[upChildID] = { movedTo: fakeDest, at: Date.now() };
  writeFileSync(movedFileB, JSON.stringify(movedState));
  const upStatus = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(upChildID)}`);
  const upOutput = String(upStatus.body.output ?? "");
  const upFollow = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/followup", { parentSessionID: upParentID, helperSessionID: upChildID, text: "cannot follow", });
  const upErr = String(upFollow.body.error ?? upFollow.body.output ?? "");
  check("B5 helper moved to a machine not paired with the caller: clear message on status and follow-up",
    upStatus.status === 200 && upOutput.includes(fakeDest) && upOutput.includes("not paired with this machine") &&
      upFollow.status === 409 && upErr.includes("not paired with this machine"),
    `status=${upStatus.status} follow=${upFollow.status}`,);

  // ---- 12. Auto: preflight project/model on candidates, mine + fallback -----
  const autoParent = await a.client.createSession({ location: { directory: repoA }, title: "auto parent" });
  const autoID = String(autoParent.id);
  const autoRes = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: autoID, requestId: "auto-ok-1", machine: "auto", agent: "general", description: "auto child", prompt: "auto task", model: "mock/scripted", });
  const autoChildID = String(autoRes.body.sessionID ?? "");
  const autoDone = await pollUntil(async () => JSON.stringify((await getExport(a, autoID)).messages).includes("B_AUTO_DONE"), 25_000, 250);
  check("auto: skips the busy caller machine, preflights the project/model and starts on the peer",
    autoRes.status === 200 && autoRes.body.local === false && String(autoRes.body.machineId ?? "") === idB &&
      autoDone && !!autoChildID,
    `status=${autoRes.status} machine=${String(autoRes.body.machineId)}`,);
  const noMatch = join(A_ROOT, "work", "nomatch");
  initRepo(noMatch, "https://example.test/org/nomatch.git");
  writeFileSync(join(noMatch, "n.txt"), "x\n");
  runGit(noMatch, ["add", "-A"]);
  runGit(noMatch, ["commit", "-q", "-m", "x"]);
  const autoBadParent = await a.client.createSession({ location: { directory: noMatch }, title: "auto missing project" });
  const sessionsBeforeAutoBad = (await remoteSessionList(b)).length;
  const autoBad = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", { sessionID: String(autoBadParent.id), requestId: "auto-missing-project-1", machine: "auto", agent: "general", description: "auto bad", prompt: "auto task", model: "mock/scripted", });
  const sessionsAfterAutoBad = (await remoteSessionList(b)).length;
  check("auto: preflight refusal (no matching project) is returned clearly and starts no helper",
    autoBad.status === 409 && String(autoBad.body.code ?? "") === "project_not_found" &&
      String(autoBad.body.error ?? "").includes("no matching project") && sessionsAfterAutoBad === sessionsBeforeAutoBad,
    `status=${autoBad.status} code=${String(autoBad.body.code)}`,);

  // ---- 13. Burst starts wait in line (capacity 2 at 300 MB/helper) ----------
  const burstParent = await a.client.createSession({ location: { directory: repoA }, title: "burst parent" });
  const burstID = String(burstParent.id);
  const starts = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", {
        sessionID: burstID, requestId: `burst-${i + 1}`, machine: idB, agent: "general",
        description: `burst helper ${i + 1}`, prompt: `burst task ${i + 1}`, model: "mock/scripted",
      }),
    ),
  );
  const burstSessions = (await remoteSessionList(b)).filter((s) => JSON.stringify(s.metadata ?? {}).includes("burst-"));
  check("burst of starts waits in line instead of being refused (4/4 admitted, no machine_busy)",
    starts.every((r) => r.status === 200 && r.body.ok === true && String(r.body.sessionID ?? "").startsWith("ses_")) &&
      starts.every((r) => String(r.body.code ?? "") !== "machine_busy") && burstSessions.length === 4,
    `statuses=${starts.map((r) => r.status).join(",")} created=${burstSessions.length}`,);
  const burstDone = await pollUntil(async () => {
    const exp = await getExport(a, burstID);
    return remoteResults(exp.messages).filter((m) => String(m.text ?? "").includes("B_BURST_DONE")).length >= 4;
  }, 40_000, 300);
  check("burst helpers all complete and deliver results", burstDone);


  // ---- 15. Kill A proxy mid-run; restart; result once -----------------------
  const killAParent = await a.client.createSession({ location: { directory: repoA }, title: "kill A parent" });
  const killAParentID = String(killAParent.id);
  const killAStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", {
    sessionID: killAParentID, requestId: "kill-a-request-1", machine: idB, agent: "general",
    description: "kill A child", prompt: "Survive A restart", model: "mock/scripted",
  });
  const killAChildID = String(killAStart.body.sessionID ?? "");
  await pollUntil(async () => {
    const act = await j(`${b.proxy.url}/api/session/active`);
    return typeof (act.body.data as Json | undefined)?.[killAChildID] !== "undefined";
  }, 15_000, 100);
  await stopPid(a.proxy.pid);
  await sleep(400);
  // Simulate a proxy crash while a confirmation was executing; restart must mark it unclear and tell the chat.
  const crashId = "apr_crashcheck00000000001";
  const crashFile = join(A_ROOT, "state", "opencode-webui", `approvals.sandbox-${a.proxy.port}.json`);
  let crashStore: { version: number; mode?: string; rules?: unknown[]; records: Record<string, unknown>; jobs?: unknown; watches?: unknown } = { version: 2, mode: "ask", rules: [], records: {}, jobs: {}, watches: {} };
  try { crashStore = JSON.parse(readFileSync(crashFile, "utf8")); } catch { /* fresh */ }
  crashStore.records[crashId] = { id: crashId, kind: "machine_rename", params: { name: "SHOULD_NOT_RENAME" }, summary: "Rename this machine to SHOULD_NOT_RENAME", requesterMachineId: idA, requesterMachineName: "A", sessionID: configID, chatTitle: "config gate", chatMachineId: idA, chatMachineName: "A", status: "approved", executing: true, createdAt: Date.now() - 5000, expiresAt: Date.now() - 1000, decidedAt: Date.now() - 4000 };
  writeFileSync(crashFile, JSON.stringify(crashStore));
  await spawnProxyFor(a, A_ROOT, procA);
  const crashAgent = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/approval/${crashId}`);
  const crashDecide = await post(`${a.proxy.url}/api/webui/approvals/${crashId}/decide`, { decision: "approve", machineId: idA });
  const crashNoticed = await pollUntil(async () => JSON.stringify((await getExport(a, configID)).messages).includes("unclear, please check"), 10_000, 200);
  const crashName = String(((await j(`${a.proxy.url}/api/webui/machines`)).body.self as Json | undefined)?.name ?? "");
  check("crash during approval: restarted proxy answers unclear, gives the chat a line, and never runs the action",
    crashAgent.status === 409 && crashAgent.body.status === "unclear" && String(crashAgent.body.error ?? "").includes("unclear, please check") && crashDecide.status === 409 && crashNoticed && crashName === "A-CONFIRMED-NAME",
    `agent=${crashAgent.status}:${String(crashAgent.body.status)} line=${crashNoticed} name=${crashName}`);
  const killADone = await pollUntil(async () => {
    const exp = await getExport(a, killAParentID);
    return remoteResults(exp.messages).some((m) => String(m.text ?? "").includes("B_BURST_DONE"));
  }, 45_000, 300);
  await sleep(1200);
  const killAResults = remoteResults((await getExport(a, killAParentID)).messages);
  check("kill A proxy mid-run: after restart the result arrives exactly once", killADone && killAResults.length === 1, `results=${killAResults.length}`);

  // ---- 16. Kill B proxy (offline): visible waiting notice, no duplicate -----
  const killBParent = await a.client.createSession({ location: { directory: repoA }, title: "kill B parent" });
  const killBParentID = String(killBParent.id);
  const killBStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", {
    sessionID: killBParentID, requestId: "kill-b-request-1", machine: idB, agent: "general",
    description: "kill B child", prompt: "Survive B offline", model: "mock/scripted",
  });
  const killBChildID = String(killBStart.body.sessionID ?? "");
  await pollUntil(async () => {
    const act = await j(`${b.proxy.url}/api/session/active`);
    return typeof (act.body.data as Json | undefined)?.[killBChildID] !== "undefined";
  }, 15_000, 100);
  await stopPid(b.proxy.pid);
  await sleep(300);
  const offlineSeen = await pollUntil(async () => {
    const st = await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(killBChildID)}`);
    const helper = (st.body.helper ?? {}) as Json;
    return st.body.ok === true && helper.online === false;
  }, 15_000, 250);
  const waitingVisible = await pollUntil(async () => {
    const exp = await getExport(a, killBParentID);
    return JSON.stringify(exp.messages).includes("Waiting for");
  }, 8_000, 250);
  await sleep(3500);
  await spawnProxyFor(b, B_ROOT, procB);
  const linkBack = await pollUntil(async () => {
    const mA = await j(`${a.proxy.url}/api/webui/machines`);
    return Array.isArray(mA.body.machines) && (mA.body.machines as Array<Record<string, unknown>>).some((m) => m.id === idB && m.online === true);
  }, 25_000, 250);
  const killBDone = await pollUntil(async () => {
    const exp = await getExport(a, killBParentID);
    return remoteResults(exp.messages).some((m) => String(m.text ?? "").includes("B_BURST_DONE"));
  }, 45_000, 300);
  await sleep(1200);
  const killBResults = remoteResults((await getExport(a, killBParentID)).messages).filter((m) => String(m.text ?? "").includes("B_BURST_DONE"));
  const killBChildren = (await remoteSessionList(b)).filter((s) => JSON.stringify(s.metadata ?? {}).includes("kill-b-request-1"));
  check("kill B proxy: offline wait notice is visible in the idle chat; no duplicate; result once on return",
    killBStart.status === 200 && offlineSeen && waitingVisible && linkBack && killBDone &&
      killBResults.length === 1 && killBChildren.length === 1,
    `offline=${offlineSeen} notice=${waitingVisible} results=${killBResults.length} children=${killBChildren.length}`,);

  // ---- 17. Omitted agent uses X's default (brother patch must not hardcode build)
  const defParent = await a.client.createSession({ location: { directory: repoA }, title: "default agent parent" });
  const defParentID = String(defParent.id);
  const beforeDefB = nonAuxB().length;
  const defStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", {
    sessionID: defParentID, requestId: "default-agent-1", machine: idB,
    description: "default agent child", prompt: "default agent task", model: "mock/scripted",
  });
  check("remote start without an agent argument uses X's default agent",
    defStart.status === 200 && String(defStart.body.sessionID ?? "").startsWith("ses_") && String(defStart.body.machineId ?? "") === idB,
    `status=${defStart.status}`,);
  const defSid = String(defStart.body.sessionID ?? "");
  await pollUntil(() => nonAuxB().length > beforeDefB, 15_000, 100);
  if (defSid) await waitBIdle(defSid);

  // ---- 18. >2,000 messages after the prompt (real engine) -------------------
  const longParent = await a.client.createSession({ location: { directory: repoA }, title: "2100 message parent" });
  const longParentID = String(longParent.id);
  setBTurnsFromNow(
    [{ text: "B_LONG_2100_FIRST", delay: 6000 }],
    [{ text: "B_LONG_2100_FINAL", delay: 4000 }],
  );
  const longStart = await agentCall(A_ROOT, a.proxy.port, "POST", "/api/webui/remote-agent/agent/start", {
    sessionID: longParentID, requestId: "long-2100-1", machine: idB, agent: "general",
    description: "2100 message helper", prompt: "long single turn beyond 2000 messages", model: "mock/scripted",
  });
  const longChildID = String(longStart.body.sessionID ?? "");
  const longInjected = longChildID ? await injectSynth(b, longChildID, "long2100", 2100) : 0;
  const longDone = await pollUntil(async () => {
    const exp = await getExport(a, longParentID);
    return remoteResults(exp.messages).some((m) => String(m.text ?? "").includes("B_LONG_2100_FINAL"));
  }, 70_000, 300);
  const longStatus = longChildID
    ? await agentCall(A_ROOT, a.proxy.port, "GET", `/api/webui/remote-agent/agent/status?sessionID=${encodeURIComponent(longChildID)}`)
    : null;
  const longTurn = (((longStatus?.body.helper as Json | undefined)?.turns as Array<Record<string, unknown>> | undefined)?.[0]) ?? {};
  const longExp = longChildID ? await getExport(b, longChildID) : { status: 0, info: null, messages: [] };
  const longFinal = String(longTurn.finalText ?? "");
  check("L2: >2,000 messages after the prompt still finds the prompt and delivers the final answer",
    longStart.status === 200 && !!longChildID && longInjected === 2100 && longExp.messages.length >= 2100 &&
      longDone && longTurn.state === "completed" && longTurn.delivered === true &&
      longFinal.includes("B_LONG_2100_FINAL") && !longFinal.includes(PROMPT_GONE_NOTE),
    `injected=${longInjected} messages=${longExp.messages.length} state=${String(longTurn.state)} delivered=${String(longTurn.delivered)}`);

  // ---- 19. Unpair after activation removes paired tools (real engine) ------
  setBTurnsFromNow(
    [{ text: "B_TOOL_UNPAIR_EXISTING_DONE" }],
    [{ text: "B_TOOL_UNPAIR_NEW_DONE" }],
  );
  const unpairDel = await j(`${a.proxy.url}/api/webui/machines/${encodeURIComponent(idB)}`, { method: "DELETE" });
  const unpairOff = await pollUntil(async () => {
    const y = await j(`${b.proxy.url}/api/webui/machines`);
    const ms = Array.isArray(y.body.machines) ? (y.body.machines as Array<Record<string, unknown>>) : [];
    return !ms.some((m) => m.id === idA);
  }, 10_000, 150);
  await sleep(800);
  const beforeUnpairExisting = nonAuxB().length;
  const unpairExistingPrompt = await post(`${b.proxy.url}/api/session/${encodeURIComponent(pairProbeExistingSid)}/prompt`, { text: "B_TOOL_PROBE_UNPAIR" });
  const unpairExistingSeen = await pollUntil(() => nonAuxB().length > beforeUnpairExisting, 15_000, 100);
  await sleep(150);
  const unpairExistingUpdate = latestSystemUpdateText(nonAuxB().at(-1) as Record<string, unknown> | undefined);
  const unpairExistingRemoved = unpairExistingUpdate.includes("No longer listed") &&
    pairedTools.every((n) => unpairExistingUpdate.includes("tools." + n));
  await waitBIdle(pairProbeExistingSid);
  const unpairNewSession = await b.client.createSession({ location: { directory: join(B_ROOT, "work", "app") }, title: "tool probe after unpair" });
  const unpairNewSid = String(unpairNewSession.id);
  const beforeUnpairNew = nonAuxB().length;
  const unpairNewPrompt = await post(`${b.proxy.url}/api/session/${encodeURIComponent(unpairNewSid)}/prompt`, { text: "B_TOOL_PROBE_UNPAIR_NEW" });
  const unpairNewSeen = await pollUntil(() => nonAuxB().length > beforeUnpairNew, 15_000, 100);
  await sleep(150);
  const unpairNewSystem = systemPromptText(nonAuxB().at(-1) as Record<string, unknown> | undefined);
  const unpairNewGone = pairedTools.every((n) => !unpairNewSystem.includes("tools." + n));
  const unpairInviteKept = unpairNewSystem.includes("tools.machine_invite");
  await waitBIdle(unpairNewSid);
  check("B6: unpairing after activation removes paired tools (existing chat gets No longer listed, new chat has none; config tools kept)",
    unpairDel.status === 200 && unpairOff && unpairExistingPrompt.status === 200 && unpairExistingSeen &&
      unpairExistingRemoved && unpairNewPrompt.status === 200 && unpairNewSeen && unpairNewGone && unpairInviteKept,
    `del=${unpairDel.status} off=${unpairOff} existingRemoved=${unpairExistingRemoved} newGone=${unpairNewGone} invite=${unpairInviteKept}`);

  console.log(`\nEVIDENCE=${EVIDENCE_DIR} shots=${shots.length}`);
} catch (err) {
  failed++;
  const line = `FAIL threw: ${err instanceof Error ? err.stack ?? err.message : String(err)}`;
  failures.push(line);
  console.log(line);
} finally {
  for (const pid of [...extraProcs]) await stopPid(pid);
  if (hA) await hA.stop().catch(() => undefined);
  if (hB) await hB.stop().catch(() => undefined);
  try {
    if (existsSync(SCRATCH)) rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  try {
    mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(EVIDENCE_DIR, "remote-agents-check-last.txt"),
      `passed=${passed} failed=${failed}\n${failures.join("\n")}\n`,
    );
  } catch {
    /* evidence best effort */
  }
}
console.log(`\nRESULT: ${passed} pass · ${failed} fail`);
if (failed > 0) process.exit(1);
