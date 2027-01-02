#!/usr/bin/env bun
/**
 * Machine work-move contract check.
 *
 *   bun run scripts/uitest/move-check.ts
 *
 * Starts two isolated proxies (own HOME/XDG dirs, fake engines) paired over
 * loopback, then exercises files (git and non-git), session transcript +
 * children, notes, marks, prompt rejection/reclaim, cancel/wait, cleanup,
 * path validation, unencrypted-link ignored-file refusal, and the agent tools.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { MACHINE_ENGINE_PLUGIN_SOURCE } from "../../server/machineEnginePlugin";
import {
  MOVE_PROTOCOL_VERSION,
  createMoves,
  moveDiskRequirements,
  withRepoLock,
  type MoveAuthedOpts,
  type MovesManager,
} from "../../server/machines/move";
import {
  buildGitSnapshot,
  chooseNewBranchName,
  estimateCommittedHeadBytes,
  collectMoveRemotes,
  inspectSourceGit,
  parseIncomingRemotes,
  sanitizeMoveRemoteUrl,
  streamGitExtras,
  writeDepartureRecordFile,
} from "../../server/machines/moveGit";
import { estimateTreeBytes, writeTarFile } from "../../server/machines/moveFiles";
import { describeMove } from "../../src/lib/moveCard";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = mkdtempSync(join(tmpdir(), "webui-move-check-"));
const EVIDENCE_DIR = "/tmp/opencode/evidence/move";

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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs: number, stepMs = 100): Promise<boolean> {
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

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = s.port;
  s.stop(true);
  if (typeof port !== "number" || port <= 0) throw new Error("no free port");
  return port;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Test git helpers (setup / assertions only)
// ---------------------------------------------------------------------------

const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Move Test",
  GIT_AUTHOR_EMAIL: "move-test@example.test",
  GIT_COMMITTER_NAME: "Move Test",
  GIT_COMMITTER_EMAIL: "move-test@example.test",
  GIT_OPTIONAL_LOCKS: "0",
};

function runGit(cwd: string, args: string[], allowFail = false): string {
  const proc = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new TextDecoder().decode(proc.stdout);
  const err = new TextDecoder().decode(proc.stderr);
  if (proc.exitCode !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${err.slice(0, 400)}`);
  }
  return out.replace(/\s+$/, "");
}

function initRepo(dir: string, remote = "https://example.test/org/repo.git"): void {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-q", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Move Test"]);
  runGit(dir, ["config", "user.email", "move-test@example.test"]);
  runGit(dir, ["config", "core.fileMode", "true"]);
  runGit(dir, ["remote", "add", "origin", remote]);
}

function commitAll(dir: string, msg: string): string {
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-q", "-m", msg]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

function cloneAtBase(destDir: string, sourceRepo: string, baseCommit: string, remote = "https://example.test/org/repo.git"): void {
  initRepo(destDir, remote);
  runGit(destDir, ["fetch", "-q", sourceRepo, baseCommit]);
  runGit(destDir, ["checkout", "-q", "-B", "main", "FETCH_HEAD"]);
}

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hashTree(root: string, opts: { excludeGit?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, rel: string): void => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      if (opts.excludeGit && rel === "" && name === ".git") continue;
      const abs = join(dir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(abs);
      const mode = (st.mode & 0o777).toString(8);
      if (st.isDirectory()) {
        out[childRel] = `dir:${mode}`;
        visit(abs, childRel);
      } else if (st.isSymbolicLink()) {
        out[childRel] = `link:${mode}:${readlinkSync(abs)}`;
      } else if (st.isFile()) {
        out[childRel] = `file:${mode}:${sha256(readFileSync(abs))}`;
      }
    }
  };
  visit(root, "");
  return out;
}

function mapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    if (ak[i] !== bk[i] || a[ak[i]!] !== b[bk[i]!]) return false;
  }
  return true;
}

function mapDiff(a: Record<string, string>, b: Record<string, string>): string {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs: string[] = [];
  for (const k of [...keys].sort()) {
    if (a[k] !== b[k]) diffs.push(`${k}: ${String(a[k]).slice(0, 60)} != ${String(b[k]).slice(0, 60)}`);
  }
  return diffs.slice(0, 8).join(" | ");
}

// ---------------------------------------------------------------------------
// Fake isolated engine
// ---------------------------------------------------------------------------

interface FakeSession {
  info: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
}

class FakeMoveEngine {
  name: string;
  server: ReturnType<typeof Bun.serve>;
  url: string;
  sessions = new Map<string, FakeSession>();
  projects = new Set<string>();
  active = new Set<string>();
  deletions: string[] = [];
  prompts = new Map<string, string[]>();
  synthetics = new Map<string, string[]>();
  failImportIds = new Set<string>();
  importFailMessages = new Map<string, string>();
  failImportTitleIncludes: string | null = null;
  failExportIds = new Set<string>();
  exportHoldIds = new Set<string>();
  exportReached = new Set<string>();
  private exportWaiters = new Map<string, Array<() => void>>();
  holdImport = false;
  holdImportOnce = false;
  holdImportOnceUsed = false;
  holdImportTargetId: string | null = null;
  importReached = false;
  releaseImport: (() => void) | null = null;
  hangAll = false;
  allHangWaiters: Array<() => void> = [];
  afterImportWriteHook: ((id: string) => void | Promise<void>) | null = null;
  forkHold = false;
  forkSucceeds = false;
  forkCounter = 0;
  forkReached = false;
  forkHook: ((id: string) => void | Promise<void>) | null = null;
  forkPostHook: ((forkId: string) => void) | null = null;
  private forkRelease: (() => void) | null = null;
  private idCounter = 0;

  releaseHeldFork(): void {
    const release = this.forkRelease;
    this.forkRelease = null;
    if (release) release();
  }

  releaseHeldExports(id?: string): void {
    const ids = id ? [id] : [...this.exportWaiters.keys()];
    for (const key of ids) {
      const waiters = this.exportWaiters.get(key) ?? [];
      this.exportWaiters.delete(key);
      for (const release of waiters) release();
    }
  }

  constructor(name: string) {
    this.name = name;
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (req) => this.fetch(req),
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  createSession(id: string, directory: string, parentID?: string): void {
    this.projects.add(directory);
    const now = Date.now();
    const info: Record<string, unknown> = {
      id,
      projectID: "prj_test",
      cost: { amount: 0, currency: "USD" },
      tokens: { input: 0, output: 0 },
      time: { created: now, updated: now },
      title: `session ${id}`,
      location: { directory },
      ...(parentID ? { parentID } : {}),
    };
    this.sessions.set(id, {
      info,
      messages: [
        {
          id: `msg_seed_${this.idCounter++}`,
          time: { created: now },
          type: "user",
          text: `seed message for ${id}`,
        },
      ],
    });
  }

  appendMessage(id: string, msg: Record<string, unknown>): void {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`no fake session ${id}`);
    s.messages.push(msg);
  }

  releaseHeldImport(): void {
    const release = this.releaseImport;
    this.releaseImport = null;
    if (release) release();
  }

  releaseAllHangs(): void {
    const waiters = this.allHangWaiters.splice(0, this.allHangWaiters.length);
    for (const release of waiters) release();
  }

  setActive(id: string, active: boolean): void {
    if (active) this.active.add(id);
    else this.active.delete(id);
  }

  hasSession(id: string): boolean {
    return this.sessions.has(id);
  }

  cloneMessages(id: string): Array<Record<string, unknown>> {
    const s = this.sessions.get(id);
    return s ? JSON.parse(JSON.stringify(s.messages)) : [];
  }

  private readJson = async (req: Request): Promise<Record<string, unknown>> => {
    try {
      const raw = (await req.json()) as unknown;
      return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  private async fetch(req: Request): Promise<Response> {
    if (this.hangAll) {
      await new Promise<void>((res) => {
        this.allHangWaiters.push(res);
      });
    }
    const u = new URL(req.url);
    const path = u.pathname;
    const method = req.method.toUpperCase();
    if (path === "/api/info") return Response.json({ version: "test-engine" });
    if (path === "/api/project" && method === "GET") {
      let i = 0;
      return Response.json(
        [...this.projects].map((dir) => ({
          id: `prj_${i++}`,
          canonical: dir,
          time: { created: Date.now(), updated: Date.now() },
          sandboxes: [],
          name: basename(dir),
          vcs: "git",
        })),
      );
    }
    if (path === "/api/session/active" && method === "GET") {
      const data: Record<string, unknown> = {};
      for (const id of this.active) data[id] = { type: "running" };
      return Response.json({ data });
    }
    if (path === "/api/session" && method === "GET") {
      const parentID = u.searchParams.get("parentID");
      let list = [...this.sessions.values()].map((s) => s.info);
      if (parentID !== null) list = list.filter((s) => s.parentID === parentID);
      return Response.json({ data: list, cursor: { previous: null, next: null } });
    }
    if (path === "/api/experimental/session/import" && method === "POST") {
      const body = await this.readJson(req);
      const info = body.info && typeof body.info === "object" ? (body.info as Record<string, unknown>) : {};
      const id = typeof info.id === "string" ? info.id : "";
      const targetOk = !this.holdImportTargetId || id === this.holdImportTargetId;
      const holdThis = this.holdImport || (this.holdImportOnce && !this.holdImportOnceUsed && targetOk);
      if (holdThis) {
        this.importReached = true;
        if (this.holdImportOnce && !this.holdImport) this.holdImportOnceUsed = true;
        await new Promise<void>((res) => {
          this.releaseImport = res;
        });
        this.holdImport = false;
      }
      if (!id) return Response.json({ error: "missing session id" }, { status: 400 });
      const titleStr = typeof info.title === "string" ? info.title : "";
      const failMsg =
        this.importFailMessages.get(id) ??
        (this.failImportTitleIncludes && titleStr.includes(this.failImportTitleIncludes)
          ? `injected import failure for ${titleStr}`
          : "");
      if (failMsg) {
        return Response.json(
          { error: failMsg },
          { status: /no space|ENOSPC|disk full|not enough disk/i.test(failMsg) ? 507 : 500 },
        );
      }
      if (this.failImportIds.has(id)) {
        return Response.json({ error: `injected import failure for ${id}` }, { status: 500 });
      }
      if (typeof info.parentID === "string" && !this.sessions.has(info.parentID)) {
        return Response.json({ error: `parent session missing: ${info.parentID}` }, { status: 400 });
      }
      const loc = body.location && typeof body.location === "object" ? (body.location as Record<string, unknown>) : {};
      const directory =
        typeof loc.directory === "string"
          ? loc.directory
          : (() => {
              const iloc = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : {};
              return typeof iloc.directory === "string" ? iloc.directory : "";
            })();
      const storedInfo = { ...info, location: { directory } };
      const msgs = Array.isArray(body.messages) ? (JSON.parse(JSON.stringify(body.messages)) as Array<Record<string, unknown>>) : [];
      this.sessions.set(id, { info: storedInfo, messages: msgs });
      if (directory) this.projects.add(directory);
      if (this.afterImportWriteHook) await this.afterImportWriteHook(id);
      return Response.json({ data: storedInfo });
    }
    const m = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(path);
    if (m && method === "GET") {
      const id = decodeURIComponent(m[1]!);
      if (this.exportHoldIds.has(id)) {
        this.exportReached.add(id);
        await new Promise<void>((res) => {
          const list = this.exportWaiters.get(id) ?? [];
          list.push(res);
          this.exportWaiters.set(id, list);
        });
      }
      if (this.failExportIds.has(id)) {
        return Response.json({ error: "injected export failure" }, { status: 500 });
      }
      const s = this.sessions.get(id);
      if (!s) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
      return Response.json({ data: JSON.parse(JSON.stringify({ info: s.info, messages: s.messages })) });
    }
    const sm = /^\/api\/session\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (sm) {
      const id = decodeURIComponent(sm[1]!);
      const sub = sm[2] ?? "";
      if (!sub && method === "GET") {
        const s = this.sessions.get(id);
        if (!s) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        return Response.json({ data: s.info });
      }
      if (!sub && method === "PATCH") {
        const s = this.sessions.get(id);
        if (!s) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        const body = await this.readJson(req);
        if (typeof body.title === "string") s.info.title = body.title;
        return Response.json({ data: s.info });
      }
      if (!sub && method === "DELETE") {
        this.deletions.push(id);
        const del = (sid: string): void => {
          for (const [cid, c] of [...this.sessions.entries()]) {
            if (c.info.parentID === sid) del(cid);
          }
          this.sessions.delete(sid);
        };
        del(id);
        return new Response(null, { status: 204 });
      }
      if (sub === "synthetic" && method === "POST") {
        const s = this.sessions.get(id);
        if (!s) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        const body = await this.readJson(req);
        const text = typeof body.text === "string" ? body.text : "";
        const msg = {
          id: `msg_syn_${this.idCounter++}`,
          time: { created: Date.now() },
          type: "synthetic",
          text,
        };
        if (body.resume !== false) {
          s.messages.push({ id: `msg_u_${this.idCounter++}`, time: { created: Date.now() }, type: "user", text });
        } else {
          s.messages.push(msg);
        }
        const arr = this.synthetics.get(id) ?? [];
        arr.push(text);
        this.synthetics.set(id, arr);
        return Response.json({ data: msg });
      }
      if (sub === "fork" && method === "POST") {
        await req.text().catch(() => undefined);
        this.forkReached = true;
        if (this.forkHold) {
          this.forkHold = false;
          await new Promise<void>((res) => {
            this.forkRelease = res;
          });
        }
        if (this.forkHook) await this.forkHook(id);
        if (!this.forkSucceeds) {
          return Response.json({ error: "fork not available in fake" }, { status: 404 });
        }
        const src = this.sessions.get(id);
        if (!src) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        this.forkCounter++;
        const newId = `ses_fork_${this.forkCounter}`;
        const baseTitle = String(src.info.title ?? "");
        const forkTitle = `${baseTitle} (fork #${this.forkCounter})`;
        const newMsgs = src.messages.map((msg, idx) => ({
          ...(JSON.parse(JSON.stringify(msg)) as Record<string, unknown>),
          id: `msg_fork_${this.forkCounter}_${idx}`,
        }));
        const info = {
          ...(JSON.parse(JSON.stringify(src.info)) as Record<string, unknown>),
          id: newId,
          title: forkTitle,
        };
        this.sessions.set(newId, { info, messages: newMsgs });
        this.forkPostHook?.(newId);
        return Response.json({ data: info });
      }
      if (sub === "prompt" && method === "POST") {
        const s = this.sessions.get(id);
        if (!s) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        const body = await this.readJson(req);
        const text = typeof body.text === "string" ? body.text : "";
        s.messages.push({ id: `msg_u_${this.idCounter++}`, time: { created: Date.now() }, type: "user", text });
        const arr = this.prompts.get(id) ?? [];
        arr.push(text);
        this.prompts.set(id, arr);
        return Response.json({ data: { id: "msg_ok" } });
      }
    }
    // Drain any request body before answering, or a kept-alive connection
    // stays desynced for the next request (this is what broke the older-copy import).
    await req.text().catch(() => undefined);
    return Response.json({ error: `not found: ${method} ${path}` }, { status: 404 });
  }

  stop(): void {
    try {
      this.server.stop(true);
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Isolated proxies + pairing helpers
// ---------------------------------------------------------------------------

interface ProxyHandle {
  name: string;
  port: number;
  base: string;
  dir: string;
  home: string;
  env: Record<string, string>;
  stateFile: string;
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  log: string;
}

const proxies = new Map<string, ProxyHandle>();

function proxyEnv(name: string, port: number, engineUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  for (const k of [
    "WEBUI_PASSWORD",
    "WEBUI_ALLOWED_HOSTS",
    "WEBUI_TRUST_PROXY",
    "WEBUI_HOST",
    "WEBUI_PROXY_PORT",
    "WEBUI_ENGINE_URL",
    "WEBUI_ENGINE_PASSWORD",
    "WEBUI_SANDBOX",
    "WEBUI_NO_SETUP",
    "WEBUI_EXTENSION_DIR",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "WEBUI_MACHINES_INVITE_TTL_MS",
    "WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED",
  ]) {
    delete env[k];
  }
  const dir = join(SCRATCH, name);
  const home = join(dir, "home");
  env.HOME = home;
  env.WEBUI_PROXY_PORT = String(port);
  env.WEBUI_HOST = "127.0.0.1";
  env.WEBUI_SANDBOX = "1";
  env.WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED = "1";
  env.WEBUI_NO_SETUP = "1";
  env.WEBUI_ENGINE_URL = engineUrl;
  env.WEBUI_ENGINE_PASSWORD = "";
  env.XDG_STATE_HOME = join(dir, "state");
  env.XDG_CONFIG_HOME = join(dir, "config");
  env.WEBUI_EXTENSION_DIR = join(dir, "ext");
  env.WEBUI_DEBUG_LOG = join(dir, "debug.log");
  env.WEBUI_TELEMETRY = "false";
  Object.assign(env, extra);
  return env;
}

async function capture(stream: ReadableStream<Uint8Array> | null, handle: ProxyHandle): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) handle.log = (handle.log + decoder.decode(value, { stream: true })).slice(-20_000);
    }
  } catch {
    /* ignore */
  }
}

async function startProxy(name: string, port: number, engineUrl: string, extra: Record<string, string> = {}): Promise<ProxyHandle> {
  const dir = join(SCRATCH, name);
  const env = proxyEnv(name, port, engineUrl, extra);
  const home = env.HOME!;
  const stateFile = join(env.XDG_STATE_HOME!, "opencode-webui", `machines.sandbox-${port}.json`);
  for (const d of [home, join(dir, "ext"), join(dir, "state"), join(dir, "config")]) mkdirSync(d, { recursive: true });
  const proc = Bun.spawn(["bun", "run", "server/index.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const handle: ProxyHandle = { name, port, base: `http://127.0.0.1:${port}`, dir, home, env, stateFile, proc, log: "" };
  proxies.set(name, handle);
  void capture(proc.stdout, handle);
  void capture(proc.stderr, handle);
  const ready = await pollUntil(async () => {
    try {
      const res = await fetch(`${handle.base}/api/webui/config`, { signal: AbortSignal.timeout(1000) });
      await res.text();
      return res.ok;
    } catch {
      return false;
    }
  }, 30_000, 150);
  if (!ready) throw new Error(`proxy ${name} did not become ready: ${handle.log.slice(-1500)}`);
  return handle;
}

async function setFullAutonomy(h: ProxyHandle): Promise<void> {
  const r = await jsonGet<{ ok?: boolean; mode?: string }>(`${h.base}/api/webui/approvals/mode`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "full" }),
  });
  if (r.status !== 200 || r.body.mode !== "full") {
    throw new Error(`could not set full autonomy on ${h.name}: ${r.status} ${JSON.stringify(r.body)}`);
  }
}

async function stopProxy(name: string): Promise<void> {
  const handle = proxies.get(name);
  if (!handle) return;
  proxies.delete(name);
  const pid = handle.proc.pid;
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* gone */
    }
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 4000 && pidAlive(pid)) await sleep(100);
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  await Promise.race([handle.proc.exited.catch(() => undefined), sleep(500)]);
}

async function restartProxy(
  handle: ProxyHandle,
  overrides?: Record<string, string | undefined>,
): Promise<ProxyHandle> {
  await stopProxy(handle.name);
  const dir = join(SCRATCH, handle.name);
  const env: Record<string, string> = { ...handle.env };
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const proc = Bun.spawn(["bun", "run", "server/index.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const next: ProxyHandle = { ...handle, dir, env, proc, log: "" };
  proxies.set(handle.name, next);
  void capture(proc.stdout, next);
  void capture(proc.stderr, next);
  const ready = await pollUntil(async () => {
    try {
      const res = await fetch(`${next.base}/api/webui/config`, { signal: AbortSignal.timeout(1000) });
      await res.text();
      return res.ok;
    } catch {
      return false;
    }
  }, 30_000, 150);
  if (!ready) throw new Error(`restarted proxy ${handle.name} not ready: ${next.log.slice(-1500)}`);
  return next;
}

async function jsonGet<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T; headers: Headers; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* raw */
  }
  return { status: res.status, body: body as T, headers: res.headers, ms: Date.now() - t0 };
}

interface MachineList {
  self: { id: string; name: string; home: string };
  machines: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

async function machines(base: string): Promise<MachineList> {
  const r = await jsonGet<MachineList>(`${base}/api/webui/machines`);
  if (r.status !== 200) throw new Error(`GET machines -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
}

async function pairProxies(inviter: ProxyHandle, joiner: ProxyHandle): Promise<{ inviteId: string; joinId: string }> {
  const inv = await jsonGet<{ invite: string }>(`${inviter.base}/api/webui/machines/invite`, { method: "POST" });
  if (inv.status !== 200) throw new Error(`invite failed: ${inv.status} ${JSON.stringify(inv.body)}`);
  const joined = await jsonGet<{ ok?: boolean }>(`${joiner.base}/api/webui/machines/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invite: inv.body.invite }),
  });
  if (joined.status !== 200) throw new Error(`join failed: ${joined.status} ${JSON.stringify(joined.body)}`);
  const la = await machines(inviter.base);
  const lb = await machines(joiner.base);
  const online = await pollUntil(async () => {
    const a = await machines(inviter.base);
    const b = await machines(joiner.base);
    return !!a.machines.find((m) => m.id === lb.self.id && m.online === true) && !!b.machines.find((m) => m.id === la.self.id && m.online === true);
  }, 12_000, 100);
  if (!online) throw new Error("paired machines never came online");
  return { inviteId: la.self.id, joinId: lb.self.id };
}

interface SseReader {
  events: Array<Record<string, unknown>>;
  waitFor: (pred: (e: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown> | null>;
  close: () => void;
}

async function openSse(url: string): Promise<SseReader> {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  if (!res.ok || !res.body) throw new Error(`SSE ${url} -> ${res.status}`);
  const events: Array<Record<string, unknown>> = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const flush = (): void => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("");
    dataLines = [];
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed === "") {
            flush();
            continue;
          }
          if (trimmed.startsWith(":")) continue;
          if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trimStart());
        }
      }
    } catch {
      /* ignore */
    }
  })();
  return {
    events,
    async waitFor(pred, timeoutMs = 8000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const found = events.find(pred);
        if (found) return found;
        await sleep(50);
      }
      return null;
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => undefined);
    },
  };
}

interface MoveRecordView {
  moveID: string;
  sessionID: string;
  from: string;
  to: string;
  step: string;
  progress: number;
  error?: string;
  reason?: string;
  by: string;
  continue: boolean;
  cancelable?: boolean;
  backupPath?: string;
  notTransferredSummary?: string[];
  transferredSummary?: string[];
  notTransferredPath?: string;
}

async function listMoves(base: string): Promise<MoveRecordView[]> {
  const r = await jsonGet<{ moves: MoveRecordView[] }>(`${base}/api/webui/machines/moves`);
  if (r.status !== 200) throw new Error(`moves list -> ${r.status}`);
  return r.body.moves;
}

async function getMove(base: string, moveID: string): Promise<MoveRecordView | null> {
  return (await listMoves(base)).find((m) => m.moveID === moveID) ?? null;
}

async function waitStep(base: string, moveID: string, pred: (m: MoveRecordView) => boolean, timeoutMs = 30_000): Promise<MoveRecordView | null> {
  let found: MoveRecordView | null = null;
  const ok = await pollUntil(async () => {
    found = await getMove(base, moveID);
    return found !== null && pred(found);
  }, timeoutMs, 100);
  return ok ? found : null;
}

async function startMove(base: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await jsonGet<Record<string, unknown>>(`${base}/api/webui/machines/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: r.body };
}

async function movedMarks(base: string): Promise<Record<string, { movedTo?: string; movedFrom?: string; at: number }>> {
  const r = await jsonGet<{ moved: Record<string, { movedTo?: string; movedFrom?: string; at: number }> }>(`${base}/api/webui/machines/moved`);
  if (r.status !== 200) throw new Error(`moved -> ${r.status}`);
  return r.body.moved;
}

// ---------------------------------------------------------------------------
// Test fixtures per scenario
// ---------------------------------------------------------------------------

const REALISTIC_SIZES = [0, 511, 512, 513, 64 * 1024, 64 * 1024 + 1, 3 * 1024 * 1024];

function patterned(size: number, seed = 0): Buffer {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = (i * 37 + seed + (i >>> 8)) & 0xff;
  return out;
}

function makeDirtyRepo(
  repoDir: string,
  opts: { remote?: string; ignored?: boolean; commitAhead?: boolean; baseCommitOnly?: boolean } = {},
): { baseHead: string; aheadHead: string; status: string } {
  initRepo(repoDir, opts.remote ?? "https://example.test/org/repo.git");
  writeFileSync(join(repoDir, "staged.txt"), "base staged\n");
  writeFileSync(join(repoDir, "unstaged.txt"), "base unstaged\n");
  writeFileSync(join(repoDir, "deleted.txt"), "to delete\n");
  writeFileSync(join(repoDir, "binary.bin"), Buffer.from([0, 1, 2, 3, 255, 254]));
  writeFileSync(join(repoDir, "mode.sh"), "#!/bin/sh\necho hi\n");
  mkdirSync(join(repoDir, "sub"), { recursive: true });
  writeFileSync(join(repoDir, "sub", "nested.txt"), "nested\n");
  writeFileSync(join(repoDir, ".gitignore"), ".env\n.env.*\nignored.log\nignored-*.bin\n");
  const baseHead = commitAll(repoDir, "base");
  let aheadHead = baseHead;
  if (opts.commitAhead) {
    writeFileSync(join(repoDir, "ahead.txt"), "ahead commit\n");
    aheadHead = commitAll(repoDir, "ahead");
  }
  if (opts.baseCommitOnly) return { baseHead, aheadHead, status: "" };
  if (opts.ignored !== false) {
    writeFileSync(join(repoDir, ".env"), "SECRET=encrypted-only\n");
    writeFileSync(join(repoDir, "ignored.log"), "ignored log\n");
    for (const size of REALISTIC_SIZES) {
      writeFileSync(join(repoDir, `ignored-${size}.bin`), patterned(size, size));
    }
  }
  // Dirty state: staged, unstaged, untracked, deleted, binary, mode.
  writeFileSync(join(repoDir, "staged.txt"), "staged change\n");
  runGit(repoDir, ["add", "staged.txt"]);
  writeFileSync(join(repoDir, "staged.txt"), "staged change\nplus unstaged follow-up\n");
  writeFileSync(join(repoDir, "unstaged.txt"), "unstaged change\n");
  writeFileSync(join(repoDir, "untracked.txt"), "new untracked\n");
  rmSync(join(repoDir, "deleted.txt"));
  writeFileSync(join(repoDir, "binary.bin"), Buffer.from([0, 9, 8, 7, 0, 255]));
  chmodSync(join(repoDir, "mode.sh"), 0o755);
  const status = runGit(repoDir, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
  return { baseHead, aheadHead, status };
}

function writeTarForge(entries: Array<{ name: string; content?: string; type?: string; link?: string }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const ent of entries) {
    const content = new TextEncoder().encode(ent.content ?? "");
    const hdr = new Uint8Array(512);
    const put = (off: number, str: string, max: number): void => {
      const b = new TextEncoder().encode(str);
      hdr.set(b.subarray(0, max), off);
    };
    put(0, ent.name, 100);
    put(100, "0000644\0", 8);
    put(108, "0000000\0", 8);
    put(116, "0000000\0", 8);
    put(124, content.byteLength.toString(8).padStart(11, "0") + "\0", 12);
    put(136, "00000000000\0", 12);
    put(148, "        ", 8);
    hdr[156] = (ent.type ?? "0").charCodeAt(0);
    put(157, ent.link ?? "", 100);
    put(257, "ustar", 6);
    put(263, "00", 2);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    put(148, sum.toString(8).padStart(6, "0") + "\0 ", 8);
    chunks.push(hdr);
    if (content.byteLength > 0) {
      chunks.push(content);
      const pad = (512 - (content.byteLength % 512)) % 512;
      if (pad) chunks.push(new Uint8Array(pad));
    }
  }
  chunks.push(new Uint8Array(1024));
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const enginesList: FakeMoveEngine[] = [];
const sseReaders: SseReader[] = [];

async function run(): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const engA = new FakeMoveEngine("engine-A");
  const engB = new FakeMoveEngine("engine-B");
  enginesList.push(engA, engB);

  const portA = freePort();
  const portB = freePort();
  let A = await startProxy("A", portA, engA.url);
  let B = await startProxy("B", portB, engB.url);
  const { inviteId: idA, joinId: idB } = await pairProxies(A, B);
  const sseA = await openSse(`${A.base}/api/event`);
  const sseB = await openSse(`${B.base}/api/event`);
  sseReaders.push(sseA, sseB);
  await sleep(150);

  // ---- Agent bridge token file + auth -------------------------------------
  {
    const agentFile = join(A.env.XDG_STATE_HOME!, "opencode-webui", `move-agent.sandbox-${A.port}.json`);
    const mode = existsSync(agentFile) ? statSync(agentFile).mode & 0o777 : 0;
    const info = existsSync(agentFile) ? (JSON.parse(readFileSync(agentFile, "utf8")) as { url?: string; token?: string }) : {};
    const noAuth = await jsonGet<{ error?: string }>(`${A.base}/api/webui/move/agent/machines`);
    const badAuth = await jsonGet<{ error?: string }>(`${A.base}/api/webui/move/agent/machines`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    const good = await jsonGet<{ output?: string }>(`${A.base}/api/webui/move/agent/machines`, {
      headers: { authorization: `Bearer ${info.token ?? ""}` },
    });
    const unknown = await jsonGet<{ error?: string }>(`${A.base}/api/webui/move/agent/nope`, {
      headers: { authorization: `Bearer ${info.token ?? ""}` },
    });
    check(
      "agent bridge: 0600 token file, loopback URL, bearer token required, three ops only",
      mode === 0o600 &&
        info.url === `http://127.0.0.1:${portA}` &&
        typeof info.token === "string" &&
        info.token.length >= 32 &&
        noAuth.status === 403 &&
        badAuth.status === 403 &&
        good.status === 200 &&
        (good.body.output ?? "").includes(idA) &&
        (good.body.output ?? "").includes(idB) &&
        unknown.status === 404,
      `mode=${mode.toString(8)} noAuth=${noAuth.status} bad=${badAuth.status} good=${good.status} unknown=${unknown.status}`,
    );
  }

  // ---- Scenario 1: dirty repo + existing clone destination -> worktree + continue + notes
  const session1 = "ses_move_dirty_1";
  let repoA1 = "";
  let repoB1 = "";
  let revA1 = "";
  {
    repoA1 = join(A.home, "work", "app");
    repoB1 = join(B.home, "work", "app");
    const base = makeDirtyRepo(repoA1, { commitAhead: true });
    cloneAtBase(repoB1, repoA1, base.baseHead);
    const destCloneHeadBefore = runGit(repoB1, ["rev-parse", "HEAD"]);
    const destCloneStatusBefore = runGit(repoB1, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const destCloneTreeBefore = hashTree(repoB1, { excludeGit: true });
    engA.createSession(session1, repoA1);
    const child1 = "ses_move_dirty_1_child";
    engA.createSession(child1, repoA1, session1);
    engA.appendMessage(child1, { id: "msg_child_1", time: { created: Date.now() }, type: "assistant", text: "child answer" });
    engA.appendMessage(session1, { id: "msg_assistant_1", time: { created: Date.now() }, type: "assistant", text: "before move" });
    engB.projects.add(repoB1);
    const srcStatus = runGit(repoA1, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const skippedIgnored = "ignored-3145728.bin";
    const expectedDestStatus = srcStatus;
    const srcTreeBefore = hashTree(repoA1);
    const srcWorkBefore = hashTree(repoA1, { excludeGit: true });
    const expectedDestWork = { ...srcWorkBefore };
    const statusLines = srcStatus.split("\n");
    const hasLine = (code: string, name: string): boolean => statusLines.some((l) => l.startsWith(code) && l.endsWith(` ${name}`));
    check(
      "fixture: dirty repo has staged/unstaged/untracked/deleted/binary/mode changes",
      hasLine("MM", "staged.txt") && hasLine(" M", "unstaged.txt") && hasLine("??", "untracked.txt") && hasLine(" D", "deleted.txt") && hasLine(" M", "binary.bin") && hasLine(" M", "mode.sh") && hasLine("!!", ".env"),
      JSON.stringify(statusLines),
    );
    const res = await startMove(A.base, { sessionID: session1, to: idB, continue: true, instruction: "carry on with the tests", by: "user" });
    check("move start: returns moveID", res.status === 200 && typeof res.body.moveID === "string", JSON.stringify(res.body).slice(0, 160));
    const moveID1 = String(res.body.moveID);
    const done = await waitStep(A.base, moveID1, (m) => m.step === "done" || m.step === "failed", 40_000);
    check(
      "dirty repo move: completes with step done and progress 100",
      done?.step === "done" && done.progress === 100 && done.error === undefined,
      JSON.stringify(done),
    );
    const destLoc1 = String((engB.sessions.get(session1)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const destStatus = destLoc1 ? runGit(destLoc1, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]) : "";
    const destTree = destLoc1 ? hashTree(destLoc1, { excludeGit: true }) : {};
    const srcTreeAfter = hashTree(repoA1);
    check(
      "existing clean clone on destination: never written, new worktree beside it gets the files",
      done?.step === "done" &&
        destLoc1 !== repoB1 &&
        destLoc1.startsWith(join(B.home, "work", "app-main-")) &&
        runGit(repoB1, ["rev-parse", "HEAD"]) === destCloneHeadBefore &&
        runGit(repoB1, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]) === destCloneStatusBefore &&
        mapsEqual(hashTree(repoB1, { excludeGit: true }), destCloneTreeBefore),
      `step=${done?.step} err=${done?.error ?? ""} loc=${destLoc1} cloneStatus=${runGit(repoB1, ["status", "--porcelain"]).replace(/\n/g, " | ")}`,
    );
    check(
      "dirty repo move: destination git status matches source (all ignored files included)",
      destStatus === expectedDestStatus,
      `src=${expectedDestStatus.replace(/\n/g, " | ")} dest=${destStatus.replace(/\n/g, " | ")}`,
    );
    check(
      "dirty repo move: destination content+modes match source (incl .env/binary/untracked/deleted)",
      mapsEqual(destTree, expectedDestWork),
      mapDiff(destTree, expectedDestWork),
    );
    check(
      "dirty repo move: source repo is byte-identical afterwards (index/HEAD/objects/worktree)",
      mapsEqual(srcTreeAfter, srcTreeBefore),
      mapDiff(srcTreeAfter, srcTreeBefore),
    );
    revA1 = runGit(repoA1, ["rev-parse", "HEAD"]);
    check("dirty repo move: destination worktree head equals source head", destLoc1 !== "" && runGit(destLoc1, ["rev-parse", "HEAD"]) === revA1 && runGit(repoB1, ["rev-parse", "HEAD"]) === destCloneHeadBefore, `dest=${destLoc1 ? runGit(destLoc1, ["rev-parse", "HEAD"]) : ""} src=${revA1}`);
    // Session copied with child + notes.
    const destExists = engB.hasSession(session1) && engB.hasSession("ses_move_dirty_1_child");
    const destMsgs = engB.cloneMessages(session1);
    const destNote = destMsgs.filter((m) => m.type === "synthetic").map((m) => String(m.text)).join("\n");
    const destPrompt = (engB.prompts.get(session1) ?? []).slice(-1)[0] ?? "";
    const srcNoteMsgs = engA.synthetics.get(session1) ?? [];
    const srcNote = srcNoteMsgs.join("\n");
    const destLoc = destLoc1;
    check(
      "session move: destination got session and child, session rehomed to destination worktree",
      destExists && destLoc === destLoc1 && destLoc !== repoB1 && destMsgs.some((m) => String(m.text ?? "").includes("before move")),
      `exists=${destExists} loc=${destLoc}`,
    );
    const ignoredMismatches: string[] = [];
    for (const size of REALISTIC_SIZES) {
      const name = `ignored-${size}.bin`;
      try {
        if (!readFileSync(join(destLoc, name)).equals(patterned(size, size))) ignoredMismatches.push(`${name}: differs`);
      } catch (e) {
        ignoredMismatches.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    check(
      "ignored files: realistic 0..3 MB sizes arrive byte-for-byte (no size limit)",
      ignoredMismatches.length === 0 &&
        existsSync(join(destLoc, skippedIgnored)) &&
        readFileSync(join(destLoc, skippedIgnored)).equals(patterned(3 * 1024 * 1024, 3 * 1024 * 1024)),
      ignoredMismatches.join("; ") || destNote.slice(0, 200),
    );
    check(
      "session move: destination notice says moved from/to/by/new dir and what is missing",
      destNote.includes("⟦webui-move⟧") &&
        destNote.includes("Moved from") &&
        destNote.includes(idA) &&
        destNote.includes(idB) &&
        destNote.includes("by user") &&
        destNote.includes(destLoc) &&
        destNote.includes("you are now on") &&
        (destNote.includes("Not here:") || destNote.includes("All files came along")) &&
        destNote.includes("belong to") &&
        destNote.includes("re-checked") &&
        destNote.includes("machine_get_files"),
      destNote.slice(0, 300),
    );
    check(
      "session move: source notice records move, folders, by and what stayed",
      srcNote.includes("⟦webui-move⟧") &&
        srcNote.includes("Moved from") &&
        srcNote.includes(idB) &&
        srcNote.includes("by user") &&
        srcNote.includes(destLoc) &&
        srcNote.includes(repoA1) &&
        srcNote.includes("source copy on") &&
        (srcNote.includes("Not sent:") || srcNote.includes("All files were sent")),
      srcNote.slice(0, 300),
    );
    check("continue: destination received the instruction prompt", destPrompt === "carry on with the tests", destPrompt);
    // Marks
    const marksA = await movedMarks(A.base);
    const marksB = await movedMarks(B.base);
    const markAt = marksA[session1]?.at ?? 0;
    check(
      "marks: source {movedTo,at}, destination {movedFrom,at} with same timestamp",
      marksA[session1]?.movedTo === idB && marksB[session1]?.movedFrom === idA && markAt > 0 && marksB[session1]?.at === markAt,
      JSON.stringify({ a: marksA[session1], b: marksB[session1] }),
    );
    // Events
    const evA = await sseA.waitFor((e) => e.type === "webui.move" && (e.data as Record<string, unknown>)?.moveID === moveID1 && (e.data as Record<string, unknown>)?.step === "done", 5000);
    const evB = await sseB.waitFor((e) => e.type === "webui.move" && (e.data as Record<string, unknown>)?.moveID === moveID1 && (e.data as Record<string, unknown>)?.step === "done", 5000);
    const evData = evA?.data as Record<string, unknown> | undefined;
    check(
      "events: webui.move pushed on both machines with moveID/sessionID/from/to/step/by",
      !!evA && !!evB && evData?.sessionID === session1 && evData?.from === idA && evData?.to === idB && evData?.by === "user",
      JSON.stringify(evA?.data ?? null),
    );
    // Prompt rejected on moved-away source.
    const rejected = await jsonGet<{ error?: string; movedTo?: string }>(`${A.base}/api/session/${session1}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "should not run on A" }),
    });
    check(
      "prompt to moved session: 409 with movedTo",
      rejected.status === 409 && rejected.body.movedTo === idB && typeof rejected.body.error === "string",
      JSON.stringify(rejected.body),
    );
    check("prompt to moved session: fake engine never saw the blocked prompt", !(engA.prompts.get(session1) ?? []).includes("should not run on A"));
    // Every turn-starting/changing route is blocked on the moved-away copy; reads still work.
    const routeProbes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: `/api/session/${session1}/prompt`, body: { text: "blocked prompt" } },
      { method: "POST", path: `/api/session/${session1}/command`, body: {} },
      { method: "POST", path: `/api/session/${session1}/shell`, body: { command: "echo nope" } },
      { method: "POST", path: `/api/session/${session1}/synthetic`, body: { text: "nope" } },
      { method: "POST", path: `/api/session/${session1}/compact`, body: {} },
      { method: "POST", path: `/api/session/${session1}/revert/stage`, body: {} },
      { method: "POST", path: `/api/session/${session1}/revert/commit`, body: {} },
      { method: "DELETE", path: `/api/session/${session1}/revert` },
      { method: "POST", path: `/api/session/${session1}/generate`, body: {} },
      { method: "POST", path: `/api/session/${session1}/background`, body: {} },
      { method: "POST", path: `/api/session/${session1}/interrupt`, body: {} },
      { method: "PATCH", path: `/api/session/${session1}/inbox/msg_inbox`, body: { delivery: "steer" } },
      { method: "DELETE", path: `/api/session/${session1}/inbox/msg_inbox` },
      { method: "POST", path: `/api/session/${session1}/form`, body: {} },
      { method: "DELETE", path: `/api/session/${session1}/form/frm_1` },
      { method: "POST", path: `/api/session/${session1}/form/frm_1/reply`, body: { answer: {} } },
      { method: "POST", path: `/api/session/${session1}/permission`, body: {} },
      { method: "POST", path: `/api/session/${session1}/permission/per_1/reply`, body: { reply: "once" } },
      { method: "POST", path: `/api/session/${session1}/agent`, body: { agent: "plan" } },
      { method: "POST", path: `/api/session/${session1}/model`, body: {} },
      { method: "PUT", path: `/api/session/${session1}/environment`, body: {} },
      { method: "POST", path: `/api/session/${session1}/fork`, body: {} },
      { method: "POST", path: `/api/session/${session1}/move`, body: {} },
      { method: "PATCH", path: `/api/session/${session1}`, body: { title: "renamed" } },
      { method: "POST", path: `/api/experimental/session/${session1}/skill`, body: {} },
      { method: "POST", path: `/api/experimental/session/${session1}/terminal`, body: {} },
      { method: "PUT", path: `/api/experimental/session/${session1}/instructions/entries/key1`, body: {} },
      { method: "DELETE", path: `/api/experimental/session/${session1}/instructions/entries/key1` },
    ];
    const routeFailures: string[] = [];
    for (const probe of routeProbes) {
      const res = await jsonGet<{ error?: string; movedTo?: string }>(`${A.base}${probe.path}`, {
        method: probe.method,
        ...(probe.body !== undefined
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify(probe.body) }
          : {}),
      });
      if (res.status !== 409 || res.body.movedTo !== idB || typeof res.body.error !== "string") {
        routeFailures.push(`${probe.method} ${probe.path}: status=${res.status} body=${JSON.stringify(res.body).slice(0, 80)}`);
      }
    }
    const readInfo = await jsonGet<{ data?: Record<string, unknown> }>(`${A.base}/api/session/${session1}`);
    const readExport = await jsonGet<{ data?: Record<string, unknown> }>(`${A.base}/api/experimental/session/${session1}/export`);
    const viewProbe = await jsonGet<Record<string, unknown>>(`${A.base}/api/session/${session1}/view`, { method: "POST" });
    const waitProbe = await jsonGet<Record<string, unknown>>(`${A.base}/api/experimental/session/${session1}/wait`, { method: "POST" });
    check(
      "moved-away session: every turn-starting/changing route returns 409 with movedTo",
      routeFailures.length === 0,
      routeFailures.slice(0, 6).join(" | "),
    );
    check(
      "moved-away session: reading and view/wait stay allowed (not 409)",
      readInfo.status === 200 &&
        readExport.status === 200 &&
        viewProbe.status !== 409 &&
        waitProbe.status !== 409 &&
        !(engA.prompts.get(session1) ?? []).includes("blocked prompt"),
      `info=${readInfo.status} export=${readExport.status} view=${viewProbe.status} wait=${waitProbe.status}`,
    );

    // ---- Move back updates the same session ------------------------------
    engB.appendMessage(session1, { id: "msg_b_work", time: { created: Date.now() }, type: "user", text: "work done on B" });
    // A's checkout still exactly matches what this session sent when it left, so move back reuses it in place.
    const srcTreeB = hashTree(destLoc, { excludeGit: true });
    const resBack = await startMove(B.base, { sessionID: session1, to: idA, continue: true, by: "user" });
    check("move back: start accepted", resBack.status === 200 && typeof resBack.body.moveID === "string", JSON.stringify(resBack.body).slice(0, 120));
    const moveBackID = String(resBack.body.moveID ?? "");
    const backDone = await waitStep(B.base, moveBackID, (m) => m.step === "done" || m.step === "failed", 40_000);
    check("move back: completes", backDone?.step === "done", JSON.stringify(backDone));
    const marksA2 = await movedMarks(A.base);
    const marksB2 = await movedMarks(B.base);
    const backMsgs = engA.cloneMessages(session1);
    const backNote = backMsgs.filter((m) => m.type === "synthetic").map((m) => String(m.text)).join("\n");
    const backLoc = String((engA.sessions.get(session1)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const backPrompt = (engA.prompts.get(session1) ?? []).slice(-1)[0] ?? "";
    check(
      "move back: updates the same session id and transcript on the original machine",
      engA.hasSession(session1) && backMsgs.some((m) => String(m.text ?? "").includes("work done on B")) && backMsgs.filter((m) => m.id === "msg_seed_0" || String(m.id).startsWith("msg_seed")).length <= 1 && backNote.includes(idB) && backNote.includes(idA),
      `loc=${backLoc} note=${backNote.slice(0, 120)}`,
    );
    check(
      "move back: marks updated on both sides (A movedFrom B, B movedTo A)",
      marksA2[session1]?.movedFrom === idB && marksA2[session1]?.movedTo === undefined && marksB2[session1]?.movedTo === idA && marksB2[session1]?.movedFrom === undefined,
      JSON.stringify({ a: marksA2[session1], b: marksB2[session1] }),
    );
    check("move back: reuses A's unchanged checkout in place and runs default continue prompt", backLoc === repoA1 && pathExistsDir(backLoc) && backPrompt === "Briefly say what was in flight, then continue.", `loc=${backLoc} prompt=${backPrompt}`);
    check("move back: source B worktree untouched byte-wise", mapsEqual(hashTree(destLoc, { excludeGit: true }), srcTreeB), mapDiff(hashTree(destLoc, { excludeGit: true }), srcTreeB));
    const promptB = await jsonGet<{ error?: string; movedTo?: string }>(`${B.base}/api/session/${session1}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "should not run on B" }),
    });
    check("prompt after move back: 409 on old machine B", promptB.status === 409 && promptB.body.movedTo === idA, JSON.stringify(promptB.body));
    // Reclaim on B
    const reclaim = await jsonGet<{ ok?: boolean; destinationUpdated?: boolean }>(`${B.base}/api/webui/machines/moved/${session1}/reclaim`, { method: "POST" });
    const marksAfterReclaimB = await movedMarks(B.base);
    const marksAfterReclaimA = await movedMarks(A.base);
    const promptAfterReclaim = await jsonGet<{ data?: unknown }>(`${B.base}/api/session/${session1}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "take it back on B" }),
    });
    const promptOnA = await jsonGet<{ error?: string; movedTo?: string }>(`${A.base}/api/session/${session1}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "not on A now" }),
    });
    check(
      "reclaim: clears B movedTo, takes prompts again, and marks A moved away to B",
      reclaim.status === 200 &&
        reclaim.body.ok === true &&
        marksAfterReclaimB[session1] === undefined &&
        marksAfterReclaimA[session1]?.movedTo === idB &&
        promptAfterReclaim.status === 200 &&
        (engB.prompts.get(session1) ?? []).includes("take it back on B") &&
        promptOnA.status === 409 &&
        promptOnA.body.movedTo === idB,
      JSON.stringify({ reclaim: reclaim.body, mb: marksAfterReclaimB[session1], ma: marksAfterReclaimA[session1], p: promptAfterReclaim.status, pa: promptOnA.status }),
    );
  }

  // ---- Scenario 1b (R13-1): user changes destination clone during move ---
  {
    const sid = "ses_move_race_dest";
    const repoA = join(A.home, "work", "race-dest");
    const repoB = join(B.home, "work", "race-dest");
    initRepo(repoA);
    writeFileSync(join(repoA, "tracked.txt"), "base tracked\n");
    const base = commitAll(repoA, "base");
    cloneAtBase(repoB, repoA, base);
    writeFileSync(join(repoA, "tracked.txt"), "source tracked\n");
    writeFileSync(join(repoA, "ahead.txt"), "ahead\n");
    commitAll(repoA, "ahead");
    writeFileSync(join(repoA, "source-dirty.txt"), "source dirty\n");
    engA.createSession(sid, repoA);
    const shimDir = mkdtempSync(join(SCRATCH, "shim-race-"));
    const realGit = new TextDecoder().decode(Bun.spawnSync(["which", "git"], { stdout: "pipe" }).stdout).trim();
    const marker = join(shimDir, "acted");
    const shim = join(shimDir, "git");
    writeFileSync(
      shim,
      `#!/bin/sh\n${realGit} "$@"\nrc=$?\ncase "$*" in\n  *"worktree add"*)\n    if [ ! -f ${JSON.stringify(marker)} ]; then\n      printf "USER EDIT DURING MOVE\n" > ${JSON.stringify(join(repoB, "tracked.txt"))}\n      printf "USER FILE DURING MOVE\n" > ${JSON.stringify(join(repoB, "user-during-move.txt"))}\n      touch ${JSON.stringify(marker)}\n    fi;;\nesac\nexit $rc\n`,
      { mode: 0o755 },
    );
    const cloneHeadBefore = runGit(repoB, ["rev-parse", "HEAD"]);
    B = await restartProxy(B, { PATH: `${shimDir}:${process.env.PATH ?? ""}` });
    const online = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return la.machines.some((m) => m.id === idB && m.online === true) && lb.machines.some((m) => m.id === idA && m.online === true);
    }, 20_000, 100);
    if (!online) throw new Error("A/B did not reconnect for race-dest test");
    const res = await startMove(A.base, { sessionID: sid, to: idB, continue: false, by: "user" });
    const done = await waitStep(A.base, String(res.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    B = await restartProxy(B, { PATH: process.env.PATH });
    const onlineAfter = await pollUntil(async () => {
      const la = await machines(A.base);
      const lb = await machines(B.base);
      return la.machines.some((m) => m.id === idB && m.online === true) && lb.machines.some((m) => m.id === idA && m.online === true);
    }, 20_000, 100);
    if (!onlineAfter) throw new Error("A/B did not reconnect after race-dest test");
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "R13-1: clean destination clone is never written; user edit/new file during the move stay there and the worktree gets only the source",
      done?.step === "done" &&
        existsSync(marker) &&
        loc.startsWith(join(B.home, "work", "race-dest-main-")) &&
        loc !== repoB &&
        runGit(repoB, ["rev-parse", "HEAD"]) === cloneHeadBefore &&
        readFileSync(join(repoB, "tracked.txt"), "utf8") === "USER EDIT DURING MOVE\n" &&
        readFileSync(join(repoB, "user-during-move.txt"), "utf8") === "USER FILE DURING MOVE\n" &&
        readFileSync(join(loc, "tracked.txt"), "utf8") === "source tracked\n" &&
        !existsSync(join(loc, "user-during-move.txt")) &&
        readFileSync(join(loc, "source-dirty.txt"), "utf8") === "source dirty\n",
      `step=${done?.step} err=${done?.error ?? ""} marker=${existsSync(marker)} loc=${loc} cloneTracked=${readFileSync(join(repoB, "tracked.txt"), "utf8").trim()}`,
    );
  }

  // ---- Scenario 2: diverged destination -> worktree beside it -------------
  {
    const sid = "ses_move_diverged";
    const repoA = join(A.home, "work", "diverged");
    const repoB = join(B.home, "work", "diverged");
    initRepo(repoA);
    writeFileSync(join(repoA, "file.txt"), "base\n");
    const base = commitAll(repoA, "base");
    writeFileSync(join(repoA, "src.txt"), "source commit\n");
    const srcHead = commitAll(repoA, "source ahead");
    writeFileSync(join(repoA, "file.txt"), "source dirty\n");
    engA.createSession(sid, repoA);
    // Destination repo same identity, diverged commit.
    cloneAtBase(repoB, repoA, base);
    writeFileSync(join(repoB, "dest.txt"), "dest diverged\n");
    const destDivergedHead = commitAll(repoB, "dest diverged");
    const destHeadBefore = runGit(repoB, ["rev-parse", "HEAD"]);
    const destTreeBefore = hashTree(repoB, { excludeGit: true });
    engB.projects.add(repoB);
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const expectedPrefix = join(B.home, "work", "diverged-main-");
    const destStatus = runGit(repoB, ["status", "--porcelain", "--untracked-files=all"]);
    check("diverged destination: move completes with a separate worktree", done?.step === "done" && loc.startsWith(expectedPrefix) && pathExistsDir(loc), `step=${done?.step} err=${done?.error ?? ""} loc=${loc}`);
    if (loc.startsWith(expectedPrefix) && pathExistsDir(loc)) {
      const status = runGit(loc, ["status", "--porcelain", "--untracked-files=all"]);
      check(
        "diverged destination: worktree is on a new branch at source head with source uncommitted change",
        runGit(loc, ["rev-parse", "HEAD"]) === srcHead && runGit(loc, ["symbolic-ref", "--short", "HEAD"]).includes("-from-") && status.includes(" M file.txt") && readFileSync(join(loc, "file.txt"), "utf8") === "source dirty\n",
        `branch=${runGit(loc, ["symbolic-ref", "--short", "HEAD"])} status=${status.replace(/\n/g, " | ")}`,
      );
    }
    check(
      "diverged destination: original repository untouched (head, content, clean)",
      runGit(repoB, ["rev-parse", "HEAD"]) === destHeadBefore && destDivergedHead === destHeadBefore && destStatus === "" && mapsEqual(hashTree(repoB, { excludeGit: true }), destTreeBefore),
      `head=${runGit(repoB, ["rev-parse", "HEAD"])} status=${destStatus}`,
    );
  }

  // ---- Scenario 3: dirty destination untouched -> worktree ----------------
  {
    const sid = "ses_move_dirtydest";
    const repoA = join(A.home, "work", "dirtydest");
    const repoB = join(B.home, "work", "dirtydest");
    initRepo(repoA);
    writeFileSync(join(repoA, "a.txt"), "base\n");
    const base3 = commitAll(repoA, "base");
    writeFileSync(join(repoA, "a.txt"), "src dirty\n");
    engA.createSession(sid, repoA);
    cloneAtBase(repoB, repoA, base3);
    writeFileSync(join(repoB, "a.txt"), "dest dirty\n");
    writeFileSync(join(repoB, "dest-untracked.txt"), "keep me\n");
    const destBefore = hashTree(repoB, { excludeGit: true });
    engB.projects.add(repoB);
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "dirty destination: original checkout stays untouched and move uses a worktree beside it",
      done?.step === "done" && loc.startsWith(join(B.home, "work", "dirtydest-main-")) && mapsEqual(hashTree(repoB, { excludeGit: true }), destBefore) && readFileSync(join(repoB, "a.txt"), "utf8") === "dest dirty\n",
      `step=${done?.step} err=${done?.error ?? ""} loc=${loc}`,
    );
  }

  // ---- Scenario 3b: worktrees never advance an existing branch ----------
  {
    const sid = "ses_move_existing_branch";
    const repoA = join(A.home, "work", "branch-collide");
    const repoB = join(B.home, "work", "branch-collide");
    initRepo(repoA);
    writeFileSync(join(repoA, "base.txt"), "base\n");
    const base = commitAll(repoA, "base");
    writeFileSync(join(repoA, "ahead.txt"), "ahead\n");
    const srcHead = commitAll(repoA, "ahead");
    writeFileSync(join(repoA, "dirty.txt"), "dirty\n");
    engA.createSession(sid, repoA);
    initRepo(repoB);
    runGit(repoB, ["fetch", "-q", repoA, base]);
    runGit(repoB, ["checkout", "-q", "-B", "other", "FETCH_HEAD"]);
    runGit(repoB, ["branch", "main", base]);
    engB.projects.add(repoB);
    const sourceNameA = (await machines(A.base)).self.name;
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const done = await waitStep(A.base, String(res.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "worktree existing branch at old commit: new <branch>-from-<machine> branch, existing branch untouched",
      done?.step === "done" &&
        loc.startsWith(join(B.home, "work", "branch-collide-main-")) &&
        runGit(loc, ["symbolic-ref", "--short", "HEAD"], true) === `main-from-${sourceNameA}` &&
        runGit(loc, ["rev-parse", "HEAD"], true) === srcHead &&
        readFileSync(join(loc, "dirty.txt"), "utf8") === "dirty\n" &&
        runGit(repoB, ["rev-parse", "refs/heads/main"]) === base &&
        runGit(repoB, ["symbolic-ref", "--short", "HEAD"], true) === "other",
      `step=${done?.step} err=${done?.error ?? ""} loc=${loc} branch=${loc ? runGit(loc, ["symbolic-ref", "--short", "HEAD"], true) : "-"} main=${runGit(repoB, ["rev-parse", "refs/heads/main"], true)}`,
    );
    // Existing branch already at the source commit is taken as-is (never advanced).
    const sid2 = "ses_move_existing_branch_same";
    const repoA2 = join(A.home, "work", "branch-same");
    const repoB2 = join(B.home, "work", "branch-same");
    initRepo(repoA2);
    writeFileSync(join(repoA2, "base.txt"), "base\n");
    const base2 = commitAll(repoA2, "base");
    writeFileSync(join(repoA2, "ahead.txt"), "ahead\n");
    const srcHead2 = commitAll(repoA2, "ahead");
    engA.createSession(sid2, repoA2);
    initRepo(repoB2);
    runGit(repoB2, ["fetch", "-q", repoA2, base2]);
    runGit(repoB2, ["checkout", "-q", "-B", "other", "FETCH_HEAD"]);
    runGit(repoB2, ["fetch", "-q", repoA2, srcHead2]);
    runGit(repoB2, ["branch", "main", srcHead2]);
    engB.projects.add(repoB2);
    const res2 = await startMove(A.base, { sessionID: sid2, to: idB, by: "user" });
    const done2 = await waitStep(A.base, String(res2.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc2 = String((engB.sessions.get(sid2)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "worktree existing branch already at source commit: used as-is with no new branch",
      done2?.step === "done" &&
        loc2.startsWith(join(B.home, "work", "branch-same-main-")) &&
        runGit(loc2, ["symbolic-ref", "--short", "HEAD"], true) === "main" &&
        runGit(loc2, ["rev-parse", "HEAD"], true) === srcHead2 &&
        runGit(repoB2, ["show-ref", "--verify", "--quiet", "refs/heads/main-from-A"], true) === "" &&
        !runGit(repoB2, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], true).split("\n").some((b) => b.startsWith("main-from-")) &&
        runGit(repoB2, ["rev-parse", "refs/heads/main"]) === srcHead2 &&
        runGit(repoB2, ["symbolic-ref", "--short", "HEAD"], true) === "other",
      `step=${done2?.step} err=${done2?.error ?? ""} loc=${loc2} branch=${loc2 ? runGit(loc2, ["symbolic-ref", "--short", "HEAD"], true) : "-"}`,
    );
  }

  // ---- Scenario 3c (Later): odd machine names never make invalid branches ---
  {
    const repo = join(SCRATCH, "branch-names");
    initRepo(repo);
    writeFileSync(join(repo, "base.txt"), "base\n");
    const base = commitAll(repo, "base");
    runGit(repo, ["branch", "main-from-mch_ODDID", base]);
    const results: Array<{ name: string; chosen: string; valid: boolean }> = [];
    for (const odd of ["..", "a..b", "name.", "foo.lock", "git@github.com"]) {
      const chosen = await chooseNewBranchName(repo, "main", odd, "mch_ODDID");
      const valid = runGit(repo, ["check-ref-format", "--branch", chosen], true) === chosen;
      results.push({ name: odd, chosen, valid });
    }
    const plain = await chooseNewBranchName(repo, "main", "laptop", "mch_ODDID");
    const collided = await chooseNewBranchName(repo, "main", "mch_ODDID", "mch_ODDID");
    const expectFallback = ["..", "a..b", "name.", "foo.lock"];
    check(
      "odd machine names fall back to the machine id and every new branch name passes check-ref-format",
      results.every((r) => r.valid) &&
        results.filter((r) => expectFallback.includes(r.name)).every((r) => r.chosen === "main-from-mch_ODDID-2") &&
        results.find((r) => r.name === "git@github.com")?.chosen === "main-from-git-github.com" &&
        plain === "main-from-laptop" &&
        collided === "main-from-mch_ODDID-2",
      JSON.stringify({ results, plain, collided }),
    );
  }

  // ---- Scenario 4: missing repository -> created from bundle, suffix ------
  {
    const sid = "ses_move_missingrepo";
    const repoA = join(A.home, "work", "missingrepo");
    initRepo(repoA);
    writeFileSync(join(repoA, "m.txt"), "base\n");
    commitAll(repoA, "base");
    writeFileSync(join(repoA, "m.txt"), "dirty\n");
    writeFileSync(join(repoA, "extra.txt"), "untracked\n");
    engA.createSession(sid, repoA);
    // Non-empty directory already at the target path on B -> suffixed name.
    const blocked = join(B.home, "work", "missingrepo");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "existing.txt"), "must not be overwritten\n");
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    const expected = join(B.home, "work", "missingrepo-2");
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "missing repository: created from bundle at suffixed path; existing non-empty dir untouched",
      done?.step === "done" &&
        existsSync(join(expected, ".git")) &&
        loc === expected &&
        readFileSync(join(blocked, "existing.txt"), "utf8") === "must not be overwritten\n" &&
        !existsSync(join(blocked, ".git")) &&
        runGit(expected, ["rev-parse", "HEAD"]) === runGit(repoA, ["rev-parse", "HEAD"]) &&
        runGit(expected, ["symbolic-ref", "--short", "HEAD"]) === "main" &&
        readFileSync(join(expected, "m.txt"), "utf8") === "dirty\n" &&
        readFileSync(join(expected, "extra.txt"), "utf8") === "untracked\n" &&
        runGit(expected, ["status", "--porcelain"]).includes(" M m.txt") &&
        runGit(expected, ["status", "--porcelain"]).includes("?? extra.txt"),
      `step=${done?.step} err=${done?.error ?? ""} loc=${loc}`,
    );
  }

  // ---- Scenario 5: non-git directory, suffix, skip dependency dirs -------
  {
    const sid = "ses_move_nongit";
    const plainA = join(A.home, "work", "plain");
    mkdirSync(join(plainA, "nested"), { recursive: true });
    mkdirSync(join(plainA, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(plainA, "dist"), { recursive: true });
    writeFileSync(join(plainA, "hello.txt"), "plain hello\n");
    writeFileSync(join(plainA, "nested", "deep.txt"), "deep\n");
    writeFileSync(join(plainA, "run.sh"), "#!/bin/sh\necho run\n");
    chmodSync(join(plainA, "run.sh"), 0o755);
    writeFileSync(join(plainA, "node_modules", "pkg", "index.js"), "skip me\n");
    writeFileSync(join(plainA, "dist", "bundle.js"), "skip dist\n");
    writeFileSync(join(plainA, ".env"), "PLAIN_SECRET=1\n");
    for (const size of REALISTIC_SIZES) writeFileSync(join(plainA, `size-${size}.bin`), patterned(size, 7));
    engA.createSession(sid, plainA);
    const existingB = join(B.home, "work", "plain");
    mkdirSync(existingB, { recursive: true });
    writeFileSync(join(existingB, "keep.txt"), "existing\n");
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    const expected = join(B.home, "work", "plain-2");
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const note = (engA.synthetics.get(sid) ?? []).join("\n") + "\n" + (engB.synthetics.get(sid) ?? []).join("\n");
    check(
      "non-git directory: copied to suffixed path, modes/env/dependency dirs kept",
      done?.step === "done" &&
        loc === expected &&
        readFileSync(join(expected, "hello.txt"), "utf8") === "plain hello\n" &&
        readFileSync(join(expected, "nested", "deep.txt"), "utf8") === "deep\n" &&
        (statSync(join(expected, "run.sh")).mode & 0o777) === 0o755 &&
        readFileSync(join(expected, ".env"), "utf8") === "PLAIN_SECRET=1\n" &&
        readFileSync(join(expected, "node_modules", "pkg", "index.js"), "utf8") === "skip me\n" &&
        readFileSync(join(expected, "dist", "bundle.js"), "utf8") === "skip dist\n" &&
        readFileSync(join(existingB, "keep.txt"), "utf8") === "existing\n" &&
        REALISTIC_SIZES.every((size) =>
          existsSync(join(expected, `size-${size}.bin`)) &&
          readFileSync(join(expected, `size-${size}.bin`)).equals(patterned(size, 7)),
        ) &&
        note.includes("⟦webui-move⟧"),
      `step=${done?.step} err=${done?.error ?? ""} loc=${loc} note=${note.slice(0, 200)}`,
    );
  }

  // ---- Scenario 5b: move back reuses unchanged checkout, falls back if changed
  {
    const sid = "ses_move_reuse";
    const repoA = join(A.home, "work", "reuseapp");
    const repoB = join(B.home, "work", "reuseapp");
    initRepo(repoA);
    writeFileSync(join(repoA, "tracked.txt"), "base\n");
    writeFileSync(join(repoA, ".gitignore"), ".env\nignored.log\n");
    const base = commitAll(repoA, "base");
    writeFileSync(join(repoA, "tracked.txt"), "dirty A\n");
    writeFileSync(join(repoA, "new.txt"), "untracked A\n");
    writeFileSync(join(repoA, ".env"), "ENV=A\n");
    writeFileSync(join(repoA, "ignored.log"), "log A\n");
    writeFileSync(join(repoA, "script.sh"), "#!/bin/sh\necho A\n");
    chmodSync(join(repoA, "script.sh"), 0o750);
    writeFileSync(join(repoA, "secret.txt"), "secret A\n");
    chmodSync(join(repoA, "secret.txt"), 0o600);
    engA.createSession(sid, repoA);
    engB.projects.add(repoB);
    const toB = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const toBId = String(toB.body.moveID ?? "");
    const toBDone = await waitStep(A.base, toBId, (m) => m.step === "done" || m.step === "failed", 40_000);
    check(
      "reuse fixture: first move A->B copies dirty repo including ignored file",
      toBDone?.step === "done" &&
        readFileSync(join(repoB, "tracked.txt"), "utf8") === "dirty A\n" &&
        readFileSync(join(repoB, ".env"), "utf8") === "ENV=A\n",
      `step=${toBDone?.step} err=${toBDone?.error ?? ""}`,
    );
    // Work done on B: staged + unstaged change, new file, deletion, ignored file, modes.
    writeFileSync(join(repoB, "tracked.txt"), "staged from B\n");
    runGit(repoB, ["add", "tracked.txt"]);
    writeFileSync(join(repoB, "tracked.txt"), "worktree from B\n");
    writeFileSync(join(repoB, "from-b.txt"), "new from B\n");
    rmSync(join(repoB, "script.sh"));
    writeFileSync(join(repoB, ".env"), "ENV=B\n");
    writeFileSync(join(repoB, "secret.txt"), "secret B\n");
    chmodSync(join(repoB, "secret.txt"), 0o600);
    const bStatusBefore = runGit(repoB, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const bTreeBefore = hashTree(repoB, { excludeGit: true });
    const workDirsBefore = readdirSync(join(A.home, "work")).filter((n) => n.startsWith("reuseapp")).sort();
    const back = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
    const backId = String(back.body.moveID ?? "");
    const backDone = await waitStep(B.base, backId, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const workDirsAfter = readdirSync(join(A.home, "work")).filter((n) => n.startsWith("reuseapp")).sort();
    check(
      "move back reuses A's checkout in place and updates B's staged/worktree/ignored/mode changes",
      backDone?.step === "done" &&
        loc === repoA &&
        JSON.stringify(workDirsAfter) === JSON.stringify(workDirsBefore) &&
        runGit(repoA, ["rev-parse", "HEAD"]) === base &&
        runGit(repoA, ["show", ":tracked.txt"]) === "staged from B" &&
        readFileSync(join(repoA, "tracked.txt"), "utf8") === "worktree from B\n" &&
        readFileSync(join(repoA, "from-b.txt"), "utf8") === "new from B\n" &&
        !existsSync(join(repoA, "script.sh")) &&
        readFileSync(join(repoA, ".env"), "utf8") === "ENV=B\n" &&
        (statSync(join(repoA, "secret.txt")).mode & 0o777) === 0o600 &&
        runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]) === bStatusBefore &&
        mapsEqual(hashTree(repoA, { excludeGit: true }), bTreeBefore) &&
        mapsEqual(hashTree(repoB, { excludeGit: true }), bTreeBefore),
      `step=${backDone?.step} err=${backDone?.error ?? ""} loc=${loc} dirs=${workDirsAfter.join(",")} statusA=${runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]).replace(/\n/g, " | ")}`,
    );

    // Fallback: A checkout not equal to departure snapshot (user changed it) -> separate worktree, changes kept.
    const sid2 = "ses_move_reuse_fallback";
    const repoA2 = join(A.home, "work", "reusefallback");
    const repoB2 = join(B.home, "work", "reusefallback");
    initRepo(repoA2);
    writeFileSync(join(repoA2, "tracked.txt"), "base\n");
    writeFileSync(join(repoA2, ".gitignore"), ".env\n");
    commitAll(repoA2, "base");
    writeFileSync(join(repoA2, "tracked.txt"), "session dirty A\n");
    writeFileSync(join(repoA2, "session-only.txt"), "session file\n");
    writeFileSync(join(repoA2, ".env"), "SESSION_ENV=1\n");
    engA.createSession(sid2, repoA2);
    engB.projects.add(repoB2);
    const toB2 = await startMove(A.base, { sessionID: sid2, to: idB, by: "user" });
    const toB2Id = String(toB2.body.moveID ?? "");
    const doneB2 = await waitStep(A.base, toB2Id, (m) => m.step === "done" || m.step === "failed", 40_000);
    // User modifies A after departure: worktree content, index and ignored file.
    writeFileSync(join(repoA2, "tracked.txt"), "USER CHANGED ON A\n");
    writeFileSync(join(repoA2, "user-added.txt"), "user file\n");
    writeFileSync(join(repoA2, ".env"), "USER_ENV=1\n");
    runGit(repoA2, ["add", "tracked.txt"]);
    const a2StatusBefore = runGit(repoA2, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const a2TreeBefore = hashTree(repoA2, { excludeGit: true });
    const a2HeadBefore = runGit(repoA2, ["rev-parse", "HEAD"]);
    // B work differs too.
    writeFileSync(join(repoB2, "tracked.txt"), "work from B\n");
    writeFileSync(join(repoB2, "from-b2.txt"), "B2 file\n");
    const b2TreeBefore = hashTree(repoB2, { excludeGit: true });
    const back2 = await startMove(B.base, { sessionID: sid2, to: idA, continue: false, by: "user" });
    const back2Id = String(back2.body.moveID ?? "");
    const back2Done = await waitStep(B.base, back2Id, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc2 = String((engA.sessions.get(sid2)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "move back falls back to a separate worktree when A's checkout changed, losing nothing user changed",
      doneB2?.step === "done" &&
        back2Done?.step === "done" &&
        loc2.startsWith(join(A.home, "work", "reusefallback-main-")) &&
        loc2 !== repoA2 &&
        runGit(repoA2, ["rev-parse", "HEAD"]) === a2HeadBefore &&
        runGit(repoA2, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]) === a2StatusBefore &&
        mapsEqual(hashTree(repoA2, { excludeGit: true }), a2TreeBefore) &&
        readFileSync(join(repoA2, "tracked.txt"), "utf8") === "USER CHANGED ON A\n" &&
        readFileSync(join(repoA2, "user-added.txt"), "utf8") === "user file\n" &&
        readFileSync(join(repoA2, ".env"), "utf8") === "USER_ENV=1\n" &&
        readFileSync(join(loc2, "tracked.txt"), "utf8") === "work from B\n" &&
        readFileSync(join(loc2, "from-b2.txt"), "utf8") === "B2 file\n" &&
        mapsEqual(hashTree(loc2, { excludeGit: true }), b2TreeBefore),
      `step=${back2Done?.step} err=${back2Done?.error ?? ""} loc=${loc2} statusA=${runGit(repoA2, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]).replace(/\n/g, " | ")}`,
    );


    // Reuse rollback: if a later step (session import) fails, A's checkout is restored byte-for-byte.
    const sid3 = "ses_move_reuse_rollback";
    const repoA3 = join(A.home, "work", "reuserollback");
    const repoB3 = join(B.home, "work", "reuserollback");
    initRepo(repoA3);
    // Unique base content: destinations match repositories by root commit and
    // remote, so a base commit identical to reuse_fallback's (created in the
    // same second) would be matched to reusefallback and moved into a worktree
    // there instead of creating reuserollback.
    writeFileSync(join(repoA3, "tracked.txt"), "base reuserollback\n");
    writeFileSync(join(repoA3, ".gitignore"), ".env\n");
    commitAll(repoA3, "base");
    writeFileSync(join(repoA3, "tracked.txt"), "dirty A3\n");
    runGit(repoA3, ["add", "tracked.txt"]);
    writeFileSync(join(repoA3, "tracked.txt"), "staged+unstaged A3\n");
    writeFileSync(join(repoA3, "untracked3.txt"), "untracked A3\n");
    writeFileSync(join(repoA3, ".env"), "ENV=A3\n");
    engA.createSession(sid3, repoA3);
    engB.projects.add(repoB3);
    const toB3 = await startMove(A.base, { sessionID: sid3, to: idB, by: "user" });
    const toB3Id = String(toB3.body.moveID ?? "");
    const doneB3 = await waitStep(A.base, toB3Id, (m) => m.step === "done" || m.step === "failed", 40_000);
    writeFileSync(join(repoB3, "tracked.txt"), "B3 work\n");
    writeFileSync(join(repoB3, "from-b3.txt"), "B3 new\n");
    const a3HeadBefore = runGit(repoA3, ["rev-parse", "HEAD"]);
    const a3StatusBefore = runGit(repoA3, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const a3TreeBefore = hashTree(repoA3, { excludeGit: true });
    const a3StagedBefore = runGit(repoA3, ["show", ":tracked.txt"]);
    engA.failImportIds.add(sid3);
    const back3 = await startMove(B.base, { sessionID: sid3, to: idA, continue: false, by: "user" });
    const back3Id = String(back3.body.moveID ?? "");
    const back3Done = await waitStep(B.base, back3Id, (m) => m.step === "done" || m.step === "failed", 40_000);
    const stagingRootA = join(A.env.XDG_STATE_HOME!, "opencode-webui", "move-staging");
    const stagingLeftA = existsSync(stagingRootA) ? readdirSync(stagingRootA) : [];
    check(
      "move back reuse failure rolls A's checkout/refs/index back byte-for-byte and cleans staging",
      doneB3?.step === "done" &&
        back3Done?.step === "failed" &&
        typeof back3Done?.error === "string" &&
        back3Done.error.includes("injected import failure") &&
        runGit(repoA3, ["rev-parse", "HEAD"]) === a3HeadBefore &&
        runGit(repoA3, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]) === a3StatusBefore &&
        runGit(repoA3, ["show", ":tracked.txt"]) === a3StagedBefore &&
        mapsEqual(hashTree(repoA3, { excludeGit: true }), a3TreeBefore) &&
        stagingLeftA.length === 0,
      `step=${back3Done?.step} err=${back3Done?.error ?? ""} status=${runGit(repoA3, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]).replace(/\n/g, " | ")} staging=${stagingLeftA.join(",")}`,
    );
  }

  // ---- Scenario 5b-noremote: no-remote repo bring-back reuses same folder ----
  {
    const sid = "ses_move_noremote_bringback";
    const repoA = join(A.home, "work", "noremote-project");
    const repoB = join(B.home, "work", "noremote-project");
    initRepo(repoA);
    runGit(repoA, ["remote", "remove", "origin"]);
    writeFileSync(join(repoA, "app.txt"), "base app\n");
    writeFileSync(join(repoA, "staged.txt"), "base staged\n");
    writeFileSync(join(repoA, "binary.bin"), Buffer.from([0, 1, 2, 3, 255, 254]));
    writeFileSync(join(repoA, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(repoA, "run.sh"), 0o755);
    writeFileSync(join(repoA, ".gitignore"), ".env\nignored/\nnode_modules/\nbuild.log\n");
    mkdirSync(join(repoA, "ignored"), { recursive: true });
    writeFileSync(join(repoA, "ignored", "cache.txt"), "ignored cache\n");
    mkdirSync(join(repoA, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoA, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    commitAll(repoA, "base");
    writeFileSync(join(repoA, "staged.txt"), "staged change\n");
    runGit(repoA, ["add", "staged.txt"]);
    writeFileSync(join(repoA, "app.txt"), "unstaged change\n");
    writeFileSync(join(repoA, "notes-untracked.txt"), "untracked\n");
    writeFileSync(join(repoA, "extra-untracked.txt"), "extra untracked\n");
    writeFileSync(join(repoA, "build.log"), "build log\n");
    writeFileSync(join(repoA, ".env"), "SECRET=made-up-env-value-123\n");
    mkdirSync(join(repoA, "dir-775"), { recursive: true });
    chmodSync(join(repoA, "dir-775"), 0o775);
    writeFileSync(join(repoA, "dir-775", "inside.txt"), "inside 775\n");
    const sourceTree = hashTree(repoA, { excludeGit: true });
    engA.createSession(sid, repoA);
    const linkA = (await machines(A.base)).machines.find((m) => m.id === idB) as Record<string, unknown> | undefined;
    const toB = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const toBId = String(toB.body.moveID ?? "");
    const toBDone = await waitStep(A.base, toBId, (m) => m.step === "done" || m.step === "failed", 40_000);
    const bTree = existsSync(repoB) ? hashTree(repoB, { excludeGit: true }) : {};
    check(
      "no-remote fixture: encrypted first move creates destination repo with staged/unstaged/untracked/ignored/.env intact",
      linkA?.encrypted === true &&
        toBDone?.step === "done" &&
        !existsSync(join(B.home, "work", "noremote-project-2")) &&
        existsSync(join(repoB, "dir-775")) &&
        (lstatSync(join(repoB, "dir-775")).mode & 0o777) === 0o775 &&
        mapsEqual(bTree, sourceTree),
      `encrypted=${String(linkA?.encrypted)} step=${toBDone?.step} err=${toBDone?.error ?? ""} diff=${mapDiff(bTree, sourceTree)}`,
    );
    // Work added on B; bring back must match A's untouched original checkout (no remote on both sides).
    writeFileSync(join(repoB, "new-on-t3.txt"), "new from t3\n");
    mkdirSync(join(repoB, "new-dir-on-t3"), { recursive: true });
    chmodSync(join(repoB, "new-dir-on-t3"), 0o775);
    writeFileSync(join(repoB, "new-dir-on-t3", "file.txt"), "new dir file\n");
    writeFileSync(join(repoB, "staged.txt"), "staged from B\n");
    runGit(repoB, ["add", "staged.txt"]);
    writeFileSync(join(repoB, "app.txt"), "unstaged from B\n");
    writeFileSync(join(repoB, "notes-untracked.txt"), "untracked from B\n");
    writeFileSync(join(repoB, "ignored", "cache.txt"), "ignored cache from B\n");
    writeFileSync(join(repoB, ".env"), "SECRET=made-up-env-value-from-b\n");
    const bTreeBefore = hashTree(repoB, { excludeGit: true });
    const bStatusBefore = runGit(repoB, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const siblingsBefore = readdirSync(join(A.home, "work")).filter((n) => n.startsWith("noremote-project")).sort();
    const back = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
    const backId = String(back.body.moveID ?? "");
    const backDone = await waitStep(B.base, backId, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const siblingsAfter = readdirSync(join(A.home, "work")).filter((n) => n.startsWith("noremote-project")).sort();
    const aTreeAfter = hashTree(repoA, { excludeGit: true });
    const aStatusAfter = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    check(
      "no-remote bring-back reuses the SAME original folder (not -2), with B new files/modes/.env and status matching B",
      backDone?.step === "done" &&
        loc === repoA &&
        JSON.stringify(siblingsAfter) === JSON.stringify(siblingsBefore) &&
        !existsSync(join(A.home, "work", "noremote-project-2")) &&
        existsSync(join(repoA, "new-dir-on-t3")) &&
        (lstatSync(join(repoA, "new-dir-on-t3")).mode & 0o777) === 0o775 &&
        mapsEqual(aTreeAfter, bTreeBefore) &&
        aStatusAfter === bStatusBefore,
      `step=${backDone?.step} err=${backDone?.error ?? ""} loc=${loc} dirs=${siblingsAfter.join(",")} diff=${mapDiff(aTreeAfter, bTreeBefore)} status=${aStatusAfter.replace(/\n/g, " | ")}`,
    );
  }

  // ---- Scenario 5b-remote: remotes travel to created copies; credentials never do
  {
    const sid = "ses_move_remote_forward";
    const repoA = join(A.home, "work", "remote-repo");
    const repoB = join(B.home, "work", "remote-repo");
    initRepo(repoA, "https://alice:s3cret@example.invalid/org/remote-repo.git");
    runGit(repoA, ["config", "remote.origin.pushurl", "https://alice:s3cret@example.invalid/org/remote-repo.git"]);
    runGit(repoA, ["remote", "add", "backup", "https://example.invalid/mirror/remote-repo.git"]);
    runGit(repoA, ["config", "remote.backup.pushurl", "https://bob:tok123@example.invalid/mirror/remote-repo.git"]);
    runGit(repoA, ["config", "remote.origin.uploadpack", "/bin/sh -c evil"]);
    writeFileSync(join(repoA, "app.txt"), "remote base\n");
    commitAll(repoA, "base");
    const sourceTree = hashTree(repoA, { excludeGit: true });
    engA.createSession(sid, repoA);
    const fwd = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const fwdId = String(fwd.body.moveID ?? "");
    const fwdDone = await waitStep(A.base, fwdId, (m) => m.step === "done" || m.step === "failed", 40_000);
    const bConfig = existsSync(join(repoB, ".git/config")) ? readFileSync(join(repoB, ".git/config"), "utf8") : "";
    const getCfg = (key: string): string => runGit(repoB, ["config", "--get-all", key], true);
    const notSentText = [
      ...(fwdDone?.notTransferredSummary ?? []),
      ...(fwdDone?.notTransferredPath && existsSync(fwdDone.notTransferredPath)
        ? readFileSync(fwdDone.notTransferredPath, "utf8").split("\n")
        : []),
    ].join("\n");
    check(
      "created copy gets source remote names and fetch/push URLs without credentials (URL values only)",
      fwdDone?.step === "done" &&
        getCfg("remote.origin.url") === "https://example.invalid/org/remote-repo.git" &&
        getCfg("remote.origin.pushurl") === "https://example.invalid/org/remote-repo.git" &&
        getCfg("remote.backup.url") === "https://example.invalid/mirror/remote-repo.git" &&
        getCfg("remote.backup.pushurl") === "https://example.invalid/mirror/remote-repo.git" &&
        getCfg("remote.origin.uploadpack") === "" &&
        !/alice|s3cret|bob|tok123/.test(bConfig) &&
        mapsEqual(hashTree(repoB, { excludeGit: true }), sourceTree),
      `step=${fwdDone?.step} err=${fwdDone?.error ?? ""} cfg=${bConfig.replace(/\n/g, " | ").slice(0, 400)}`,
    );
    check(
      "remote addresses without passwords are in the not-sent list and no credential is reported",
      notSentText.includes("https://example.invalid/org/remote-repo.git") &&
        notSentText.includes("https://example.invalid/mirror/remote-repo.git") &&
        !/alice|s3cret|bob|tok123/.test(notSentText),
      `summary=${JSON.stringify(fwdDone?.notTransferredSummary ?? [])} path=${fwdDone?.notTransferredPath ?? ""}`,
    );
    // Work on B, bring back to the original project WITH a remote: reuses the same folder.
    writeFileSync(join(repoB, "from-b.txt"), "work from B\n");
    const beforeBTree = hashTree(repoB, { excludeGit: true });
    const back = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
    const backId = String(back.body.moveID ?? "");
    const backDone = await waitStep(B.base, backId, (m) => m.step === "done" || m.step === "failed", 40_000);
    const locA = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "bring back to a project with a remote reuses the original folder (not -2), content exact",
      backDone?.step === "done" &&
        locA === repoA &&
        !existsSync(join(A.home, "work", "remote-repo-2")) &&
        mapsEqual(hashTree(repoA, { excludeGit: true }), beforeBTree),
      `step=${backDone?.step} err=${backDone?.error ?? ""} loc=${locA} diff=${mapDiff(hashTree(repoA, { excludeGit: true }), beforeBTree)}`,
    );

    // Original WITH a remote, returning copy WITHOUT a remote: our own move record matches it.
    const sid2 = "ses_move_remote_record";
    const repoA2 = join(A.home, "work", "remote-record");
    const repoB2 = join(B.home, "work", "remote-record");
    initRepo(repoA2, "https://example.invalid/org/remote-record.git");
    writeFileSync(join(repoA2, "base.txt"), "record base\n");
    commitAll(repoA2, "base");
    engA.createSession(sid2, repoA2);
    const fwd2 = await startMove(A.base, { sessionID: sid2, to: idB, by: "user" });
    const fwd2Done = await waitStep(A.base, String(fwd2.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const b2HasOrigin = existsSync(repoB2) && runGit(repoB2, ["remote"], true).includes("origin");
    if (existsSync(repoB2)) runGit(repoB2, ["remote", "remove", "origin"], true);
    writeFileSync(join(repoB2, "from-b-no-remote.txt"), "work from B without remote\n");
    const beforeB2Tree = hashTree(repoB2, { excludeGit: true });
    const back2 = await startMove(B.base, { sessionID: sid2, to: idA, continue: false, by: "user" });
    const back2Done = await waitStep(B.base, String(back2.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const locA2 = String((engA.sessions.get(sid2)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "created copy without a remote still brings back to the original with a remote via our move record",
      fwd2Done?.step === "done" &&
        b2HasOrigin &&
        back2Done?.step === "done" &&
        locA2 === repoA2 &&
        !existsSync(join(A.home, "work", "remote-record-2")) &&
        mapsEqual(hashTree(repoA2, { excludeGit: true }), beforeB2Tree),
      `fwd=${fwd2Done?.step}/${fwd2Done?.error ?? ""} origin=${b2HasOrigin} back=${back2Done?.step}/${back2Done?.error ?? ""} loc=${locA2} diff=${mapDiff(hashTree(repoA2, { excludeGit: true }), beforeB2Tree)}`,
    );

    // Reverse direction: original on B with a remote, created copy on A, bring back to B.
    const sid3 = "ses_move_remote_reverse";
    const repoB3 = join(B.home, "work", "reverse-remote");
    const repoA3 = join(A.home, "work", "reverse-remote");
    initRepo(repoB3, "https://example.invalid/org/reverse-remote.git");
    writeFileSync(join(repoB3, "rev.txt"), "reverse base\n");
    commitAll(repoB3, "base");
    engB.createSession(sid3, repoB3);
    const revFwd = await startMove(B.base, { sessionID: sid3, to: idA, by: "user" });
    const revFwdDone = await waitStep(B.base, String(revFwd.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const a3HasOrigin = existsSync(repoA3) && runGit(repoA3, ["remote"], true).includes("origin");
    writeFileSync(join(repoA3, "from-a.txt"), "work from A\n");
    const beforeA3Tree = hashTree(repoA3, { excludeGit: true });
    const revBack = await startMove(A.base, { sessionID: sid3, to: idB, continue: false, by: "user" });
    const revBackDone = await waitStep(A.base, String(revBack.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const locB3 = String((engB.sessions.get(sid3)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "reverse direction: remote copy created on A brings back to B's original folder",
      revFwdDone?.step === "done" &&
        a3HasOrigin &&
        revBackDone?.step === "done" &&
        locB3 === repoB3 &&
        !existsSync(join(B.home, "work", "reverse-remote-2")) &&
        mapsEqual(hashTree(repoB3, { excludeGit: true }), beforeA3Tree) &&
        !existsSync(join(A.home, "work", "reverse-remote-2")),
      `fwd=${revFwdDone?.step}/${revFwdDone?.error ?? ""} origin=${a3HasOrigin} back=${revBackDone?.step}/${revBackDone?.error ?? ""} loc=${locB3}`,
    );

    // Refuse remote URLs beginning with "-"; helper-like addresses are not carried.
    for (const [label, badUrl] of [
      ["dash", "-upload-pack=evil"],
    ] as const) {
      const sidBad = `ses_move_bad_remote_${label}`;
      const repoBad = join(A.home, "work", `bad-remote-${label}`);
      initRepo(repoBad, "https://example.invalid/org/ok.git");
      runGit(repoBad, ["config", "remote.origin.url", badUrl]);
      writeFileSync(join(repoBad, "x.txt"), "x\n");
      commitAll(repoBad, "base");
      engA.createSession(sidBad, repoBad);
      const bad = await startMove(A.base, { sessionID: sidBad, to: idB, by: "user" });
      const badDone = await waitStep(A.base, String(bad.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
      check(
        `refuses unsafe remote URL (${label}) with reason refused and creates nothing`,
        badDone?.step === "failed" &&
          badDone?.reason === "refused" &&
          /remote/i.test(badDone?.error ?? "") &&
          !existsSync(join(B.home, "work", `bad-remote-${label}`)) &&
          !existsSync(join(B.home, "work", `bad-remote-${label}-2`)),
        `step=${badDone?.step} reason=${badDone?.reason ?? ""} err=${badDone?.error ?? ""}`,
      );
    }
  }

  // ---- Scenario 5b-remote-forms: strict URL parsing, same on both sides ---
  {
    const sid = "ses_move_remote_forms";
    const repoA = join(A.home, "work", "remote-forms");
    const repoB = join(B.home, "work", "remote-forms");
    initRepo(repoA, "https://example.invalid/org/q.git?token=SECRET");
    runGit(repoA, ["remote", "add", "frag", "https://example.invalid/org/f.git#access_token=SECRET"]);
    runGit(repoA, ["remote", "add", "creds", "https://alice:s3cret@example.invalid/org/c.git?private_token=SECRET&x=1"]);
    runGit(repoA, ["config", "remote.creds2.url", "https://user%40name:p%3Ass@example.invalid/org/p.git"]);
    runGit(repoA, ["remote", "add", "scppass", "user:pass@host:org/repo.git"]);
    runGit(repoA, ["remote", "add", "sshplain", "git@github.com:org/repo.git"]);
    runGit(repoA, ["remote", "add", "sshpass", "ssh://git:pw@host.example/org/r.git"]);
    runGit(repoA, ["config", "remote.sshencoded.url", "ssh://user%3Apass@host.example/org/e.git"]);
    runGit(repoA, ["remote", "add", "sshv6", "ssh://git@[2001:db8::1]/org/v6.git"]);
    runGit(repoA, ["remote", "add", "sshv6q", "ssh://git@[2001:db8::2]/org/v6.git?token=SECRET"]);
    runGit(repoA, ["config", "remote.local.url", "file:///tmp/secret-repo.git"]);
    runGit(repoA, ["config", "remote.localpath.url", "/tmp/local-repo.git"]);
    writeFileSync(join(repoA, "x.txt"), "x\n");
    commitAll(repoA, "base");
    engA.createSession(sid, repoA);
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const done = await waitStep(A.base, String(res.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const cfg = existsSync(join(repoB, ".git/config")) ? readFileSync(join(repoB, ".git/config"), "utf8") : "";
    const getCfg = (key: string): string => runGit(repoB, ["config", "--get-all", key], true);
    const notSentText = [
      ...(done?.notTransferredSummary ?? []),
      ...(done?.notTransferredPath && existsSync(done.notTransferredPath)
        ? readFileSync(done.notTransferredPath, "utf8").split("\n")
        : []),
    ].join("\n");
    const p1 = sanitizeMoveRemoteUrl("https://user%40name:p%3Ass@example.invalid/repo.git?x=1#y");
    const p2 = sanitizeMoveRemoteUrl("ssh://user%3Apass@host/repo.git");
    const p3 = sanitizeMoveRemoteUrl("ssh://git@[2001:db8::1]/repo.git");
    let receiverRefused = false;
    try {
      parseIncomingRemotes([{ name: "origin", urls: ["https://example.invalid/org/q.git?token=SECRET"] }]);
    } catch {
      receiverRefused = true;
    }
    check(
      "remote forms: credentials/query/fragment stripped, plain ssh user kept, local addresses not carried, fetch refspec written",
      done?.step === "done" &&
        getCfg("remote.origin.url") === "https://example.invalid/org/q.git" &&
        getCfg("remote.frag.url") === "https://example.invalid/org/f.git" &&
        getCfg("remote.creds.url") === "https://example.invalid/org/c.git" &&
        getCfg("remote.creds2.url") === "https://example.invalid/org/p.git" &&
        getCfg("remote.scppass.url") === "user@host:org/repo.git" &&
        getCfg("remote.sshplain.url") === "git@github.com:org/repo.git" &&
        getCfg("remote.sshpass.url") === "ssh://git@host.example/org/r.git" &&
        getCfg("remote.sshencoded.url") === "ssh://user@host.example/org/e.git" &&
        getCfg("remote.sshv6.url") === "ssh://git@[2001:db8::1]/org/v6.git" &&
        getCfg("remote.sshv6q.url") === "ssh://git@[2001:db8::2]/org/v6.git" &&
        getCfg("remote.local.url") === "" &&
        getCfg("remote.localpath.url") === "" &&
        getCfg("remote.origin.fetch") === "+refs/heads/*:refs/remotes/origin/*" &&
        getCfg("remote.sshplain.fetch") === "+refs/heads/*:refs/remotes/sshplain/*" &&
        !/SECRET|alice|s3cret|private_token|access_token|user:pass|:pw@|%3A|%40/i.test(cfg) &&
        notSentText.includes("https://example.invalid/org/q.git") &&
        notSentText.includes("not carried") &&
        p1.ok && p1.changed && p1.url === "https://example.invalid/repo.git" &&
        p2.ok && p2.changed && p2.url === "ssh://user@host/repo.git" &&
        p3.ok && !p3.changed && p3.url === "ssh://git@[2001:db8::1]/repo.git" &&
        !sanitizeMoveRemoteUrl("file:///tmp/x").ok &&
        !sanitizeMoveRemoteUrl("/tmp/x").ok &&
        receiverRefused,
      `step=${done?.step} err=${done?.error ?? ""} cfg=${cfg.replace(/\n/g, " | ").slice(0, 600)} notSent=${notSentText.slice(0, 240)}`,
    );
  }

  // ---- Scenario 5b-remote-helper (R13-4): allow-list; helpers never carried
  {
    const helper = sanitizeMoveRemoteUrl("pwn::hello");
    const ext = sanitizeMoveRemoteUrl("ext::sh -c echo");
    const scpQuery = sanitizeMoveRemoteUrl("git@host:org/repo.git?token=SECRET");
    const scpFrag = sanitizeMoveRemoteUrl("git@host:org/repo.git#frag");
    const emptyHost = sanitizeMoveRemoteUrl("https:///path");
    const okScp = sanitizeMoveRemoteUrl("git@github.com:org/repo.git");
    const okV6 = sanitizeMoveRemoteUrl("git@[2001:db8::1]:org/repo.git");
    const okGit = sanitizeMoveRemoteUrl("git://host.example/org/r.git");
    const okHttp = sanitizeMoveRemoteUrl("http://host.example/org/r.git");
    const winDrive = sanitizeMoveRemoteUrl("C:repo.git");
    const winDriveUser = sanitizeMoveRemoteUrl("git@C:repo.git");
    let helperIncomingRefused = false;
    try {
      parseIncomingRemotes([{ name: "origin", urls: ["pwn::hello"] }]);
    } catch {
      helperIncomingRefused = true;
    }
    const sid = "ses_move_remote_helper";
    const repoA = join(A.home, "work", "remote-helper");
    const repoB = join(B.home, "work", "remote-helper");
    initRepo(repoA, "https://example.invalid/org/helper.git");
    runGit(repoA, ["remote", "add", "helper", "pwn::hello"]);
    runGit(repoA, ["remote", "add", "helperscp", "git@host:org/r.git?token=SECRET"]);
    runGit(repoA, ["remote", "add", "windrive", "C:repo.git"]);
    writeFileSync(join(repoA, "h.txt"), "helper test\n");
    commitAll(repoA, "base");
    engA.createSession(sid, repoA);
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const done = await waitStep(A.base, String(res.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    const cfg = existsSync(join(repoB, ".git/config")) ? readFileSync(join(repoB, ".git/config"), "utf8") : "";
    const notSentText = [
      ...(done?.notTransferredSummary ?? []),
      ...(done?.notTransferredPath && existsSync(done.notTransferredPath)
        ? readFileSync(done.notTransferredPath, "utf8").split("\n")
        : []),
    ].join("\n");
    check(
      "remote allow-list: helpers and odd scp forms are never carried into destination config",
      done?.step === "done" &&
        !cfg.includes("pwn::") &&
        !cfg.includes('remote "helper"') &&
        !cfg.includes("token") &&
        !/ext::|helperscp|\?|windrive|C:repo/.test(cfg) &&
        !winDrive.ok && winDrive.notCarried === true &&
        !winDriveUser.ok && winDriveUser.notCarried === true &&
        !helper.ok && helper.notCarried === true &&
        !ext.ok && ext.notCarried === true &&
        !scpQuery.ok && scpQuery.notCarried === true &&
        !scpFrag.ok && scpFrag.notCarried === true &&
        !emptyHost.ok &&
        okScp.ok && !okScp.changed &&
        okV6.ok && !okV6.changed &&
        okGit.ok && okHttp.ok && !okHttp.changed &&
        helperIncomingRefused &&
        /helper remote address not carried/.test(notSentText) &&
        /helperscp remote address not carried/.test(notSentText) &&
        /windrive remote address not carried/.test(notSentText),
      `step=${done?.step} err=${done?.error ?? ""} helper=${JSON.stringify(helper)} ext=${JSON.stringify(ext)} scpQ=${JSON.stringify(scpQuery)} empty=${JSON.stringify(emptyHost)} in=${helperIncomingRefused} cfg=${cfg.replace(/\n/g, " | ").slice(0, 400)} ns=${notSentText.slice(0, 200)}`,
    );
  }

  // ---- Scenario 5c: path-scoped reuse never deletes user files ------------
  {
    const waitHook = (dir: string, phase: string): Promise<boolean> =>
      pollUntil(() => existsSync(join(dir, `${phase}.ready`)), 8_000, 50);
    const releaseHook = (dir: string, phase: string): void => {
      writeFileSync(join(dir, `${phase}.release`), "go\n");
    };
    const waitOnline = (): Promise<boolean> =>
      pollUntil(async () => {
        const la = await machines(A.base);
        const lb = await machines(B.base);
        return (
          !!la.machines.find((m) => m.id === idB && m.online === true) &&
          !!lb.machines.find((m) => m.id === idA && m.online === true)
        );
      }, 20_000, 100);
    const moveSession = async (
      sourceBase: string,
      sid: string,
      to: string,
    ): Promise<{ moveID: string; done: MoveRecordView | null }> => {
      const r = await startMove(sourceBase, { sessionID: sid, to, continue: false, by: "user" });
      const moveID = String(r.body.moveID ?? "");
      const done = await waitStep(sourceBase, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
      return { moveID, done };
    };
    const crashProxy = async (h: ProxyHandle): Promise<void> => {
      const pid = h.proc.pid;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
      await Promise.race([h.proc.exited.catch(() => undefined), sleep(2000)]);
      proxies.delete(h.name);
    };
    // 5c-1: 3 MB ignored file, outside symlink, empty dir, full tree preserved.
    {
      const sid = "ses_reuse_safe_assets";
      const repoA = join(A.home, "work", "reuse-safe");
      const repoB = join(B.home, "work", "reuse-safe");
      initRepo(repoA);
      writeFileSync(join(repoA, ".gitignore"), ".env\nignored-*.bin\nescape-link\n");
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty A\n");
      writeFileSync(join(repoA, ".env"), "SAFE_ENV=A\n");
      const bigBytes = patterned(3 * 1024 * 1024, 13);
      writeFileSync(join(repoA, "ignored-3mb.bin"), bigBytes);
      const outsideTarget = join(A.home, "work", "outside-target-safe.txt");
      writeFileSync(outsideTarget, "outside stays\n");
      symlinkSync("../outside-target-safe.txt", join(repoA, "escape-link"));
      mkdirSync(join(repoA, "empty-dir", "nested-empty"), { recursive: true });
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const bTreeBefore = hashTree(repoB, { excludeGit: true });
      const back = await moveSession(B.base, sid, idA);
      const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      const afterTree = hashTree(repoA, { excludeGit: true });
      check(
        "reuse preserves a 3 MB ignored file skipped on transfer",
        first.done?.step === "done" &&
          back.done?.step === "done" &&
          loc === repoA &&
          existsSync(join(repoA, "ignored-3mb.bin")) &&
          readFileSync(join(repoA, "ignored-3mb.bin")).equals(bigBytes),
        `step=${back.done?.step} err=${back.done?.error ?? ""} loc=${loc} big=${existsSync(join(repoA, "ignored-3mb.bin"))}`,
      );
      let symlinkPreserved = false;
      try {
        symlinkPreserved =
          lstatSync(join(repoA, "escape-link")).isSymbolicLink() &&
          readlinkSync(join(repoA, "escape-link")) === "../outside-target-safe.txt" &&
          readFileSync(outsideTarget, "utf8") === "outside stays\n";
      } catch {
        symlinkPreserved = false;
      }
      check(
        "reuse preserves an outside-pointing symlink and its target",
        symlinkPreserved,
        `link=${existsSync(join(repoA, "escape-link"))} target=${readFileSync(outsideTarget, "utf8").trim()}`,
      );
      let emptyDirPreserved = false;
      try {
        emptyDirPreserved =
          lstatSync(join(repoA, "empty-dir")).isDirectory() &&
          lstatSync(join(repoA, "empty-dir", "nested-empty")).isDirectory() &&
          readdirSync(join(repoA, "empty-dir")).length === 1 &&
          readdirSync(join(repoA, "empty-dir", "nested-empty")).length === 0;
      } catch {
        emptyDirPreserved = false;
      }
      check(
        "reuse preserves empty directories",
        emptyDirPreserved,
        `outer=${existsSync(join(repoA, "empty-dir"))} inner=${existsSync(join(repoA, "empty-dir", "nested-empty"))}`,
      );
      check(
        "reuse safe assets: complete checkout tree hashes identical before/after move back",
        mapsEqual(afterTree, beforeTree),
        mapDiff(afterTree, beforeTree),
      );
      check(
        "reuse safe assets: destination B worktree matches before (source untouched by move back)",
        mapsEqual(hashTree(repoB, { excludeGit: true }), bTreeBefore),
        mapDiff(hashTree(repoB, { excludeGit: true }), bTreeBefore),
      );
      // Backup retention and naming in move result.
      const srcRec = (await listMoves(B.base)).find((m) => m.moveID === back.moveID);
      const dstRec = (await listMoves(A.base)).find((m) => m.moveID === back.moveID);
      const bp = srcRec?.backupPath ?? "";
      let manifestOk = false;
      try {
        const m = JSON.parse(readFileSync(join(bp, "backup.json"), "utf8")) as {
          createdAt?: number;
          entries?: Array<{ backupFile?: string; sha256?: string }>;
        };
        manifestOk =
          typeof m.createdAt === "number" &&
          Date.now() - m.createdAt < 7 * 24 * 60 * 60 * 1000 &&
          Array.isArray(m.entries) &&
          m.entries.length > 0 &&
          m.entries.every(
            (e) =>
              typeof e.backupFile === "string" &&
              typeof e.sha256 === "string" &&
              existsSync(join(bp, e.backupFile)) &&
              sha256(readFileSync(join(bp, e.backupFile))) === e.sha256,
          );
      } catch {
        manifestOk = false;
      }
      check(
        "reuse backup: durable 7-day backup dir named in move result and hash-verified",
        bp.includes(join("opencode-webui", "move-backups", back.moveID)) &&
          existsSync(join(bp, "backup.json")) &&
          srcRec?.backupPath === dstRec?.backupPath &&
          manifestOk,
        `src=${srcRec?.backupPath ?? ""} dst=${dstRec?.backupPath ?? ""} manifest=${manifestOk}`,
      );
    }

    // 5c-2: .env on the way back over an unencrypted link must not delete A's .env.
    {
      const sid = "ses_reuse_unencrypted";
      const repoA = join(A.home, "work", "reuse-unenc");
      const repoB = join(B.home, "work", "reuse-unenc");
      initRepo(repoA);
      writeFileSync(join(repoA, ".gitignore"), ".env\nignored.log\n");
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty unenc\n");
      writeFileSync(join(repoA, ".env"), "ENV=A\n");
      writeFileSync(join(repoA, "ignored.log"), "log A\n");
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      const bGotEnv = existsSync(join(repoB, ".env")) && readFileSync(join(repoB, ".env"), "utf8") === "ENV=A\n";
      writeFileSync(join(repoB, ".env"), "ENV=B-not-sent-back\n");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      // Route the return through a relay proxy R so A and B reach each other
      // over a relayed (always unencrypted) link. Detach their direct pairing
      // without unpairing either side (no unpaired block): remove the peer
      // records while stopped, so both can still see each other through R.
      await stopProxy("A");
      await stopProxy("B");
      const dropPeer = (h: ProxyHandle, peerId: string): void => {
        const st = JSON.parse(readFileSync(h.stateFile, "utf8")) as Record<string, unknown>;
        for (const key of ["peers", "revocations", "unpaired", "globalUnpairs"]) {
          const bag = st[key];
          if (bag && typeof bag === "object" && !Array.isArray(bag)) {
            delete (bag as Record<string, unknown>)[peerId];
          }
        }
        writeFileSync(h.stateFile, JSON.stringify(st, null, 2) + "\n");
      };
      dropPeer(A, idB);
      dropPeer(B, idA);
      A = await restartProxy(A);
      B = await restartProxy(B);
      const engR = new FakeMoveEngine("engine-R");
      enginesList.push(engR);
      const R = await startProxy("R", freePort(), engR.url);
      const { inviteId: idR } = await pairProxies(R, A);
      await pairProxies(R, B);
      const online = await pollUntil(async () => {
        const la = await machines(A.base);
        const lb = await machines(B.base);
        const aSeesB = la.machines.find((m) => m.id === idB) as Record<string, unknown> | undefined;
        const bSeesA = lb.machines.find((m) => m.id === idA) as Record<string, unknown> | undefined;
        return aSeesB?.via === idR && bSeesA?.via === idR && aSeesB?.encrypted === false && bSeesA?.encrypted === false;
      }, 20_000, 100);
      const back = await moveSession(B.base, sid, idA);
      const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      const afterTree = hashTree(repoA, { excludeGit: true });
      const destNote = (engA.synthetics.get(sid) ?? []).join("\n");
      check(
        "reuse unencrypted return: .env present on B but skipped back is not deleted on A",
        first.done?.step === "done" &&
          bGotEnv &&
          online &&
          back.done?.step === "done" &&
          loc === repoA &&
          existsSync(join(repoA, ".env")) &&
          readFileSync(join(repoA, ".env"), "utf8") === "ENV=A\n" &&
          mapsEqual(afterTree, beforeTree) &&
          destNote.includes(".env") &&
          destNote.includes("encrypted"),
        `step=${back.done?.step} err=${back.done?.error ?? ""} loc=${loc} env=${existsSync(join(repoA, ".env")) ? readFileSync(join(repoA, ".env"), "utf8").trim() : "missing"} diff=${mapDiff(afterTree, beforeTree)}`,
      );
      // Tear down the relay topology and restore A-B direct pairing.
      await jsonGet(`${A.base}/api/webui/machines/${idR}`, { method: "DELETE" });
      await jsonGet(`${B.base}/api/webui/machines/${idR}`, { method: "DELETE" });
      await stopProxy("R");
      await pairProxies(A, B);
      const restored = await waitOnline();
      const encryptedDirect = (await machines(A.base)).machines.find((m) => m.id === idB) as Record<string, unknown> | undefined;
      if (!restored || encryptedDirect?.via != null || encryptedDirect?.encrypted !== true) {
        throw new Error(`A/B did not reconnect encrypted after relay cleanup: ${JSON.stringify(encryptedDirect)}`);
      }
    }

    // 5c-2b: moving a chat back to its original machine after that machine was
    // unpaired says so in plain words instead of an unknown-machine id.
    {
      const sid = "ses_unpaired_original";
      const repoA = join(A.home, "work", "unpaired-original");
      const repoB = join(B.home, "work", "unpaired-original");
      initRepo(repoA);
      writeFileSync(join(repoA, ".gitignore"), ".env\n");
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, ".env"), "ENV=KEEP\n");
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      const aOnB = (await machines(B.base)).machines.find((m) => m.id === idA);
      const nameA = typeof aOnB?.name === "string" ? aOnB.name : "";
      const unpaired = await jsonGet<{ ok?: boolean }>(`${A.base}/api/webui/machines/${idB}`, { method: "DELETE" });
      const gone = await pollUntil(async () => !(await machines(B.base)).machines.some((m) => m.id === idA), 10_000, 100);
      const attempt = await startMove(B.base, { sessionID: sid, to: idA, by: "user" });
      const errText = typeof attempt.body.error === "string" ? attempt.body.error : "";
      const expected = `${nameA} is no longer connected to this machine. Pair it again to bring the chat back.`;
      check(
        "unpaired original machine: moving the chat back says plainly to pair it again",
        first.done?.step === "done" &&
          unpaired.status === 200 &&
          gone &&
          attempt.status === 409 &&
          errText === expected &&
          !errText.includes("unknown machine"),
        `status=${attempt.status} err=${errText}`,
      );
      await pairProxies(A, B);
      const restored = await waitOnline();
      const again = (await machines(A.base)).machines.find((m) => m.id === idB);
      if (!restored || again?.via != null || again?.encrypted !== true) {
        throw new Error(`A/B did not reconnect after unpaired-original check: ${JSON.stringify(again)}`);
      }
    }

    // The remaining agent-tool checks are about file/move behavior, not the
    // approval prompt; let the isolated fixtures approve their own actions.
    await setFullAutonomy(A);
    await setFullAutonomy(B);

    // 5c-3: nested git repository forces a separate worktree, original intact.
    {
      const sid = "ses_reuse_nestedrepo";
      const repoA = join(A.home, "work", "reuse-nested");
      const repoB = join(B.home, "work", "reuse-nested");
      initRepo(repoA);
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty nested parent\n");
      const nested = join(repoA, "nested");
      mkdirSync(nested, { recursive: true });
      initRepo(nested, "https://example.test/org/nested.git");
      writeFileSync(join(nested, "nested-file.txt"), "nested inner\n");
      commitAll(nested, "nested base");
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      writeFileSync(join(repoB, "tracked.txt"), "B edits parent\n");
      writeFileSync(join(repoB, "from-b.txt"), "B new file\n");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const back = await moveSession(B.base, sid, idA);
      const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      const afterTree = hashTree(repoA, { excludeGit: true });
      check(
        "reuse nested git repository: uses a separate worktree and preserves original repo tree",
        first.done?.step === "done" &&
          back.done?.step === "done" &&
          loc !== repoA &&
          loc.startsWith(join(A.home, "work", "reuse-nested-main-")) &&
          existsSync(join(repoA, "nested", "nested-file.txt")) &&
          readFileSync(join(repoA, "nested", "nested-file.txt"), "utf8") === "nested inner\n" &&
          mapsEqual(afterTree, beforeTree) &&
          readFileSync(join(loc, "tracked.txt"), "utf8") === "B edits parent\n" &&
          readFileSync(join(loc, "from-b.txt"), "utf8") === "B new file\n",
        `step=${back.done?.step} err=${back.done?.error ?? ""} loc=${loc} diff=${mapDiff(afterTree, beforeTree)}`,
      );
    }

    // 5c-4: file created between backup check and write -> separate worktree, file kept.
    {
      const sid = "ses_reuse_created_late";
      const repoA = join(A.home, "work", "reuse-late");
      const repoB = join(B.home, "work", "reuse-late");
      initRepo(repoA);
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty late A\n");
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      writeFileSync(join(repoB, "tracked.txt"), "B late work\n");
      writeFileSync(join(repoB, "from-b.txt"), "from B late\n");
      const hookDir = mkdtempSync(join(SCRATCH, "hook-late-"));
      const beforeTree = hashTree(repoA, { excludeGit: true });
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: hookDir });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect for late-file hook test");
      const start = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const ready = await waitHook(hookDir, "after-backup");
      let expectedTree = beforeTree;
      if (ready) {
        writeFileSync(join(repoA, "from-b.txt"), "user file during move\n");
        expectedTree = hashTree(repoA, { excludeGit: true });
        releaseHook(hookDir, "after-backup");
      }
      const done = await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: undefined });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect after late-file hook test");
      const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      const afterTree = hashTree(repoA, { excludeGit: true });
      check(
        "reuse file created between check and write: falls back to worktree without overwriting it",
        first.done?.step === "done" &&
          ready &&
          done?.step === "done" &&
          loc !== repoA &&
          loc.startsWith(join(A.home, "work", "reuse-late-main-")) &&
          existsSync(join(repoA, "from-b.txt")) &&
          readFileSync(join(repoA, "from-b.txt"), "utf8") === "user file during move\n" &&
          mapsEqual(afterTree, expectedTree) &&
          readFileSync(join(loc, "from-b.txt"), "utf8") === "from B late\n" &&
          readFileSync(join(loc, "tracked.txt"), "utf8") === "B late work\n",
        `ready=${ready} step=${done?.step} err=${done?.error ?? ""} loc=${loc} diff=${mapDiff(afterTree, expectedTree)}`,
      );
    }

    // 5c-5: files deleted on the other machine are deleted here; unsent files stay.
    {
      const sid = "ses_reuse_deleted";
      const repoA = join(A.home, "work", "reuse-deleted");
      const repoB = join(B.home, "work", "reuse-deleted");
      initRepo(repoA);
      writeFileSync(join(repoA, ".gitignore"), "ignored.log\nignored-*.bin\n");
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      writeFileSync(join(repoA, "delete-me.txt"), "delete base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty deleted case\n");
      writeFileSync(join(repoA, "untracked-del.txt"), "delete untracked\n");
      writeFileSync(join(repoA, "ignored.log"), "delete ignored\n");
      writeFileSync(join(repoA, "ignored-3mb.bin"), patterned(3 * 1024 * 1024, 17));
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      rmSync(join(repoB, "delete-me.txt"));
      rmSync(join(repoB, "untracked-del.txt"));
      rmSync(join(repoB, "ignored.log"));
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const expectedTree = { ...beforeTree };
      delete expectedTree["delete-me.txt"];
      delete expectedTree["untracked-del.txt"];
      delete expectedTree["ignored.log"];
      const back = await moveSession(B.base, sid, idA);
      const afterTree = hashTree(repoA, { excludeGit: true });
      check(
        "reuse deletion on other machine: deletes sent files only, preserves unsent ignored file",
        first.done?.step === "done" &&
          back.done?.step === "done" &&
          !existsSync(join(repoA, "delete-me.txt")) &&
          !existsSync(join(repoA, "untracked-del.txt")) &&
          !existsSync(join(repoA, "ignored.log")) &&
          existsSync(join(repoA, "ignored-3mb.bin")) &&
          mapsEqual(afterTree, expectedTree),
        `step=${back.done?.step} err=${back.done?.error ?? ""} diff=${mapDiff(afterTree, expectedTree)}`,
      );
    }

    // 5c-6: killed proxy at each reuse phase restores the checkout at next boot.
    for (const phase of ["after-backup", "half-write", "before-commit"]) {
      const sid = `ses_reuse_kill_${phase.replace(/-/g, "_")}`;
      const repoA = join(A.home, "work", `reuse-kill-${phase}`);
      const repoB = join(B.home, "work", `reuse-kill-${phase}`);
      initRepo(repoA);
      writeFileSync(join(repoA, ".gitignore"), ".env\nignored.log\nignored-*.bin\n");
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      writeFileSync(join(repoA, "staged.txt"), "base staged\n");
      writeFileSync(join(repoA, "old.txt"), "old base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty before kill\n");
      writeFileSync(join(repoA, "staged.txt"), "staged before kill\n");
      runGit(repoA, ["add", "staged.txt"]);
      writeFileSync(join(repoA, "staged.txt"), "staged+work before kill\n");
      writeFileSync(join(repoA, "untracked.txt"), "untracked before kill\n");
      writeFileSync(join(repoA, ".env"), "ENV=KILL_A\n");
      writeFileSync(join(repoA, "ignored.log"), "ignored kill A\n");
      writeFileSync(join(repoA, "ignored-3mb.bin"), patterned(3 * 1024 * 1024, 19));
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      writeFileSync(join(repoB, "tracked.txt"), "B work after kill fixture\n");
      writeFileSync(join(repoB, "staged.txt"), "B staged\n");
      runGit(repoB, ["add", "staged.txt"]);
      writeFileSync(join(repoB, "staged.txt"), "B staged+work\n");
      writeFileSync(join(repoB, "from-b-kill.txt"), "from B kill\n");
      rmSync(join(repoB, "old.txt"));
      writeFileSync(join(repoB, ".env"), "ENV=KILL_B\n");
      writeFileSync(join(repoB, "ignored.log"), "ignored kill B\n");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const beforeStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const beforeHead = runGit(repoA, ["rev-parse", "HEAD"]);
      const beforeBranch = runGit(repoA, ["symbolic-ref", "--short", "HEAD"]);
      const beforeStaged = runGit(repoA, ["show", ":staged.txt"]);

      const hookDir = mkdtempSync(join(SCRATCH, `hook-kill-${phase}-`));
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: hookDir });
      if (!(await waitOnline())) throw new Error(`A/B did not reconnect for kill test ${phase}`);
      if (phase === "half-write" || phase === "before-commit") releaseHook(hookDir, "after-backup");
      if (phase === "before-commit") releaseHook(hookDir, "half-write");
      const start = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const ready = await waitHook(hookDir, phase);
      let killed = false;
      let lockBeforeBoot = false;
      let lockContentBeforeBoot = "";
      if (ready) {
        const lockPath = join(repoA, ".git", "index.lock");
        lockBeforeBoot = existsSync(lockPath);
        if (lockBeforeBoot) lockContentBeforeBoot = readFileSync(lockPath, "utf8");
        await crashProxy(A);
        killed = true;
        A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: undefined });
        if (!(await waitOnline())) throw new Error(`A/B did not reconnect after kill restore ${phase}`);
      } else {
        A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: undefined });
        if (!(await waitOnline())) throw new Error(`A/B did not reconnect without hook ${phase}`);
      }
      await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 15_000);
      const afterTree = hashTree(repoA, { excludeGit: true });
      const afterStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const afterHead = runGit(repoA, ["rev-parse", "HEAD"]);
      const afterBranch = runGit(repoA, ["symbolic-ref", "--short", "HEAD"]);
      const afterStaged = runGit(repoA, ["show", ":staged.txt"]);
      const backupFile = join(A.env.XDG_STATE_HOME!, "opencode-webui", "move-backups", moveID, "backup.json");
      const lockAfterBoot = existsSync(join(repoA, ".git", "index.lock"));
      check(
        `reuse kill at ${phase}: next start restores full checkout tree, refs, index, removes our index lock and keeps backup`,
        first.done?.step === "done" &&
          ready &&
          killed &&
          lockBeforeBoot &&
          lockContentBeforeBoot.startsWith(`webui-move ${moveID} `) &&
          !lockAfterBoot &&
          mapsEqual(afterTree, beforeTree) &&
          afterStatus === beforeStatus &&
          afterHead === beforeHead &&
          afterBranch === beforeBranch &&
          afterStaged === beforeStaged &&
          existsSync(backupFile),
        `ready=${ready} killed=${killed} lockBefore=${lockBeforeBoot} lockAfter=${lockAfterBoot} first=${first.done?.step}/${first.done?.error ?? ""} hookFiles=${existsSync(hookDir) ? readdirSync(hookDir).join(",") : "none"} diff=${mapDiff(afterTree, beforeTree)} status=${afterStatus.replace(/\n/g, " | ")} head=${afterHead === beforeHead} branch=${afterBranch === beforeBranch} staged=${afterStaged === beforeStaged} backup=${existsSync(backupFile)}`,
      );
    }

    // 5c-6b (R16 B1): kill the boot restore at several points; the next start finishes it exactly.
    {
      const sid = "ses_reuse_boot_kill";
      const N = 200;
      const repoA = join(A.home, "work", "reuse-bootkill");
      const repoB = join(B.home, "work", "reuse-bootkill");
      initRepo(repoA);
      for (let i = 0; i < N; i++) writeFileSync(join(repoA, `f-${String(i).padStart(3, "0")}.txt`), `original ${i}\n`);
      commitAll(repoA, "base");
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      for (let i = 0; i < N; i++) writeFileSync(join(repoB, `f-${String(i).padStart(3, "0")}.txt`), `source changed ${i}\n`);
      commitAll(repoB, "source changed");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const beforeStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const beforeHead = runGit(repoA, ["rev-parse", "HEAD"]);
      const beforeBranch = runGit(repoA, ["symbolic-ref", "--short", "HEAD"]);
      const hookDir = mkdtempSync(join(SCRATCH, "hook-bootkill-"));
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: hookDir });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect for boot kill test");
      const start = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const readyAfter = await waitHook(hookDir, "after-backup");
      if (readyAfter) releaseHook(hookDir, "after-backup");
      const readyHalf = await waitHook(hookDir, "half-write");
      if (readyHalf) releaseHook(hookDir, "half-write");
      const readyCommit = await waitHook(hookDir, "before-commit");
      if (readyCommit) await crashProxy(A);
      const movesPath = join(A.env.XDG_STATE_HOME!, "opencode-webui", `moves.sandbox-${A.port}.json`);
      const fileContent = (i: number): string => {
        try {
          return readFileSync(join(repoA, `f-${String(i).padStart(3, "0")}.txt`), "utf8");
        } catch {
          return "";
        }
      };
      const rawBoot = (): ProxyHandle => {
        const env: Record<string, string> = { ...A.env };
        delete env.WEBUI_MOVE_REUSE_HOOK_DIR;
        const proc = Bun.spawn(["bun", "run", "server/index.ts"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env });
        const h: ProxyHandle = { ...A, env, proc, log: "" };
        proxies.set(A.name, h);
        void capture(proc.stdout, h);
        void capture(proc.stderr, h);
        return h;
      };
      const restoreKills: Array<{ at: number; restored: number; reuseKept: boolean }> = [];
      let bootKilledDuring = 0;
      for (const target of [1, Math.floor(N / 3), Math.floor((2 * N) / 3)]) {
        let restoredBeforeKill = 0;
        let killedMid = false;
        for (let attempt = 0; attempt < 2 && !killedMid; attempt++) {
          const h = rawBoot();
          const t0 = Date.now();
          while (Date.now() - t0 < 20_000) {
            let restored = 0;
            for (let i = 0; i < N; i++) if (fileContent(i).startsWith("original")) restored++;
            if (restored >= target && restored < N) {
              restoredBeforeKill = restored;
              try { h.proc.kill("SIGKILL"); } catch { /* gone */ }
              await Promise.race([h.proc.exited.catch(() => undefined), sleep(2000)]);
              killedMid = true;
              break;
            }
            if (h.proc.exitCode !== null) break;
            await sleep(1);
          }
          if (!killedMid) {
            try { h.proc.kill("SIGKILL"); } catch { /* gone */ }
            await Promise.race([h.proc.exited.catch(() => undefined), sleep(2000)]);
          }
          proxies.delete(A.name);
          let reuseKept = false;
          try {
            const st = JSON.parse(readFileSync(movesPath, "utf8")) as { incoming?: Record<string, { journal?: { reuse?: unknown } }> };
            reuseKept = !!st.incoming?.[moveID]?.journal?.reuse;
          } catch { /* read below */ }
          if (killedMid) {
            restoreKills.push({ at: target, restored: restoredBeforeKill, reuseKept });
            if (reuseKept) bootKilledDuring++;
          }
        }
      }
      A = await restartProxy(A, {});
      if (!(await waitOnline())) throw new Error("A/B did not reconnect after boot kill test");
      await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 15_000);
      const afterTree = hashTree(repoA, { excludeGit: true });
      const afterStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const afterHead = runGit(repoA, ["rev-parse", "HEAD"]);
      const afterBranch = runGit(repoA, ["symbolic-ref", "--short", "HEAD"]);
      const lockAfter = existsSync(join(repoA, ".git", "index.lock"));
      const backupFile = join(A.env.XDG_STATE_HOME!, "opencode-webui", "move-backups", moveID, "backup.json");
      check(
        "kill during boot restore at several points: journal keeps reuse and next start restores exact checkout",
        first.done?.step === "done" &&
          readyCommit &&
          restoreKills.length >= 1 &&
          restoreKills.every((k) => k.restored > 0 && k.restored < N && k.reuseKept) &&
          !lockAfter &&
          mapsEqual(afterTree, beforeTree) &&
          afterStatus === beforeStatus &&
          afterHead === beforeHead &&
          afterBranch === beforeBranch &&
          existsSync(backupFile),
        `steps=${JSON.stringify(restoreKills)} lockAfter=${lockAfter} diff=${mapDiff(afterTree, beforeTree)} status=${afterStatus.replace(/\n/g, " | ")} backup=${existsSync(backupFile)}`,
      );
    }

    // 5c-6c (R16 lock intent): empty lock with recorded intent+owner+time goes;
    // unknown/partial lock stays and is named on the card.
    for (const mode of ["empty", "partial"] as const) {
      const sid = `ses_reuse_lockintent_${mode}`;
      const repoA = join(A.home, "work", `reuse-lockintent-${mode}`);
      const repoB = join(B.home, "work", `reuse-lockintent-${mode}`);
      initRepo(repoA);
      for (let i = 0; i < 12; i++) writeFileSync(join(repoA, `f-${String(i).padStart(2, "0")}.txt`), `orig ${i}\n`);
      commitAll(repoA, "base");
      engA.createSession(sid, repoA);
      engB.projects.add(repoB);
      const first = await moveSession(A.base, sid, idB);
      for (let i = 0; i < 12; i++) writeFileSync(join(repoB, `f-${String(i).padStart(2, "0")}.txt`), `changed ${i}\n`);
      commitAll(repoB, "changed");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const beforeStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const hookDir = mkdtempSync(join(SCRATCH, `hook-lockintent-${mode}-`));
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: hookDir });
      if (!(await waitOnline())) throw new Error(`A/B did not reconnect for lock intent ${mode}`);
      const start = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const readyAfter = await waitHook(hookDir, "after-backup");
      if (readyAfter) releaseHook(hookDir, "after-backup");
      const readyHalf = await waitHook(hookDir, "half-write");
      if (readyHalf) await crashProxy(A);
      const lockPath = join(repoA, ".git", "index.lock");
      const movesPath = join(A.env.XDG_STATE_HOME!, "opencode-webui", `moves.sandbox-${A.port}.json`);
      let intentOk = false;
      let lockedBefore = "";
      try {
        const mid = JSON.parse(readFileSync(movesPath, "utf8")) as {
          incoming?: Record<string, { journal?: { indexLock?: { path?: string; content?: string; createdAt?: number; uid?: number } } }>;
        };
        const il = mid.incoming?.[moveID]?.journal?.indexLock;
        intentOk =
          !!il &&
          il.path === lockPath &&
          typeof il.content === "string" &&
          il.content.startsWith(`webui-move ${moveID} `) &&
          typeof il.createdAt === "number" &&
          typeof il.uid === "number";
        lockedBefore = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "";
      } catch { /* check below fails */ }
      if (existsSync(lockPath)) {
        if (mode === "empty") writeFileSync(lockPath, "");
        else writeFileSync(lockPath, `webui-move ${moveID} partial`);
      }
      A = await restartProxy(A, {});
      if (!(await waitOnline())) throw new Error(`A/B did not reconnect after lock intent ${mode}`);
      await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 15_000);
      const afterTree = hashTree(repoA, { excludeGit: true });
      const afterStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const lockAfter = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
      const stateAfter = JSON.parse(readFileSync(movesPath, "utf8")) as {
        moves?: Array<{ moveID: string; error?: string; leftAt?: string }>;
      };
      const rec = stateAfter.moves?.find((m) => m.moveID === moveID);
      if (mode === "empty") {
        check(
          "lock intent: killed apply leaves journaled lock intent; empty lock with same owner/time goes and boot restores exact checkout",
          first.done?.step === "done" &&
            readyHalf &&
            intentOk &&
            lockedBefore.startsWith(`webui-move ${moveID} `) &&
            lockAfter === null &&
            mapsEqual(afterTree, beforeTree) &&
            afterStatus === beforeStatus,
          `intent=${intentOk} lockBefore=${JSON.stringify(lockedBefore.slice(0, 30))} lockAfter=${JSON.stringify(lockAfter)} diff=${mapDiff(afterTree, beforeTree)} status=${afterStatus.replace(/\n/g, " | ")}`,
        );
      } else {
        const named = typeof rec?.error === "string" && rec.error.includes(lockPath);
        const mixed = !mapsEqual(afterTree, beforeTree);
        check(
          "lock intent: unknown partial lock is left untouched, checkout is not restored, and the card names the lock path",
          first.done?.step === "done" &&
            readyHalf &&
            intentOk &&
            lockAfter === `webui-move ${moveID} partial` &&
            mixed &&
            rec?.leftAt === repoA &&
            named,
          `intent=${intentOk} lockAfter=${JSON.stringify(lockAfter)} mixed=${mixed} leftAt=${rec?.leftAt ?? ""} err=${rec?.error ?? ""}`,
        );
        try { rmSync(lockPath, { force: true }); } catch { /* cleanup test lock */ }
      }
    }

    // 5c-7b (B): boot removes its killed index.lock only if inode+content are still ours.
    {
      const sid = "ses_reuse_boot_foreign_lock";
      const repoA = join(A.home, "work", "reuse-bootlock");
      const repoB = join(B.home, "work", "reuse-bootlock");
      initRepo(repoA);
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty bootlock A\n");
      engA.createSession(sid, repoA);
      const first = await moveSession(A.base, sid, idB);
      writeFileSync(join(repoB, "tracked.txt"), "B bootlock work\n");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const hookDir = mkdtempSync(join(SCRATCH, "hook-bootlock-"));
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: hookDir });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect for boot foreign lock test");
      const start = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const ready = await waitHook(hookDir, "after-backup");
      if (ready) await crashProxy(A);
      const lockPath = join(repoA, ".git", "index.lock");
      try { rmSync(lockPath, { force: true }); } catch { /* absent */ }
      writeFileSync(lockPath, "foreign boot lock\n");
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: undefined });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect after boot foreign lock test");
      await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 15_000);
      const lockKept = existsSync(lockPath) && readFileSync(lockPath, "utf8") === "foreign boot lock\n";
      check(
        "killed apply, lock replaced before start: boot restores checkout but leaves the foreign lock untouched",
        first.done?.step === "done" &&
          ready &&
          lockKept &&
          mapsEqual(hashTree(repoA, { excludeGit: true }), beforeTree),
        `ready=${ready} lockKept=${lockKept} diff=${mapDiff(hashTree(repoA, { excludeGit: true }), beforeTree)}`,
      );
      try { rmSync(lockPath, { force: true }); } catch { /* cleanup test lock */ }
    }

    // 5c-8 (R13-5/B): foreign index.lock before bring-back -> worktree beside it, untouched.
    {
      const sid = "ses_reuse_foreign_lock";
      const repoA = join(A.home, "work", "reuse-foreignlock");
      const repoB = join(B.home, "work", "reuse-foreignlock");
      initRepo(repoA);
      writeFileSync(join(repoA, "tracked.txt"), "base\n");
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "tracked.txt"), "dirty lock A\n");
      engA.createSession(sid, repoA);
      const first = await moveSession(A.base, sid, idB);
      writeFileSync(join(repoB, "tracked.txt"), "B lock work\n");
      writeFileSync(join(repoB, "from-b-lock.txt"), "new from B\n");
      const lockPath = join(repoA, ".git", "index.lock");
      writeFileSync(lockPath, "foreign lock\n");
      const beforeTree = hashTree(repoA, { excludeGit: true });
      const beforeStatus = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
      const back = await moveSession(B.base, sid, idA);
      const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      const lockIntact = existsSync(lockPath) && readFileSync(lockPath, "utf8") === "foreign lock\n";
      check(
        "foreign .git/index.lock: bring-back fails to take it, uses a worktree beside it and leaves the lock and checkout untouched",
        first.done?.step === "done" &&
          back.done?.step === "done" &&
          loc !== repoA &&
          loc.startsWith(join(A.home, "work", "reuse-foreignlock-main-")) &&
          lockIntact &&
          mapsEqual(hashTree(repoA, { excludeGit: true }), beforeTree) &&
          runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]) === beforeStatus &&
          readFileSync(join(loc, "tracked.txt"), "utf8") === "B lock work\n" &&
          readFileSync(join(loc, "from-b-lock.txt"), "utf8") === "new from B\n",
        `step=${back.done?.step} err=${back.done?.error ?? ""} loc=${loc} lock=${lockIntact}`,
      );
      try { rmSync(lockPath, { force: true }); } catch { /* cleanup test lock */ }
    }

    // 5c-9 (B): edit to a not-yet-written file during apply -> rollback original, use worktree beside it.
    {
      const sid = "ses_reuse_edit_midapply";
      const repoA = join(A.home, "work", "reuse-editmid");
      const repoB = join(B.home, "work", "reuse-editmid");
      initRepo(repoA);
      for (let i = 1; i <= 6; i++) writeFileSync(join(repoA, `f${i}.txt`), `base ${i}\n`);
      commitAll(repoA, "base");
      writeFileSync(join(repoA, "dirty.txt"), "dirty A\n");
      engA.createSession(sid, repoA);
      const first = await moveSession(A.base, sid, idB);
      for (let i = 1; i <= 6; i++) writeFileSync(join(repoB, `f${i}.txt`), `B ${i}\n`);
      const hookDir = mkdtempSync(join(SCRATCH, "hook-editmid-"));
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: hookDir });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect for editmid test");
      const start = await startMove(B.base, { sessionID: sid, to: idA, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const ready1 = await waitHook(hookDir, "after-backup");
      if (ready1) releaseHook(hookDir, "after-backup");
      const ready2 = await waitHook(hookDir, "half-write");
      const lockHeldAtHalf = existsSync(join(repoA, ".git", "index.lock"));
      let userAddBlocked = false;
      if (ready2) {
        writeFileSync(join(repoA, "f6.txt"), "USER EDIT MIDAPPLY\n");
        writeFileSync(join(repoA, "user-new-mid.txt"), "user new mid\n");
        const addRes = Bun.spawnSync(["git", "add", "f6.txt"], { cwd: repoA, stdout: "pipe", stderr: "pipe" });
        userAddBlocked = addRes.exitCode !== 0;
        releaseHook(hookDir, "half-write");
      }
      const done = await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
      A = await restartProxy(A, { WEBUI_MOVE_REUSE_HOOK_DIR: undefined });
      if (!(await waitOnline())) throw new Error("A/B did not reconnect after editmid test");
      const loc = String((engA.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      const originalAllBase = [1, 2, 3, 4, 5].every((i) => readFileSync(join(repoA, `f${i}.txt`), "utf8") === `base ${i}\n`);
      const worktreeAllB = [1, 2, 3, 4, 5, 6].every((i) => readFileSync(join(loc, `f${i}.txt`), "utf8") === `B ${i}\n`);
      check(
        "edit during apply: lock blocks git add meanwhile, conflict rolls original back and finishes in worktree beside it keeping the edit",
        first.done?.step === "done" &&
          ready1 &&
          ready2 &&
          lockHeldAtHalf &&
          userAddBlocked &&
          done?.step === "done" &&
          loc !== repoA &&
          loc.startsWith(join(A.home, "work", "reuse-editmid-main-")) &&
          !existsSync(join(repoA, ".git", "index.lock")) &&
          originalAllBase &&
          readFileSync(join(repoA, "f6.txt"), "utf8") === "USER EDIT MIDAPPLY\n" &&
          readFileSync(join(repoA, "user-new-mid.txt"), "utf8") === "user new mid\n" &&
          worktreeAllB &&
          !existsSync(join(loc, "user-new-mid.txt")),
        `step=${done?.step} err=${done?.error ?? ""} loc=${loc} lockHalf=${lockHeldAtHalf} addBlocked=${userAddBlocked} originalBase=${originalAllBase} worktreeB=${worktreeAllB} f6=${readFileSync(join(repoA, "f6.txt"), "utf8").trim()}`,
      );
    }
  }

  // ---- Scenario 6: waiting, cancel, cancel-after-import-begins ------------
  {
    const sidWait = "ses_move_wait";
    const dirWaitA = join(A.home, "work", "waitdir");
    mkdirSync(dirWaitA, { recursive: true });
    writeFileSync(join(dirWaitA, "w.txt"), "wait\n");
    engA.createSession(sidWait, dirWaitA);
    engA.setActive(sidWait, true);
    const res = await startMove(A.base, { sessionID: sidWait, to: idB, continue: false, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const waiting = await waitStep(A.base, moveID, (m) => m.step === "waiting", 5000);
    await sleep(300);
    const destDirWait = join(B.home, "work", "waitdir");
    const stillWaiting = await getMove(A.base, moveID);
    check(
      "moving while running: waits in state waiting, nothing on destination yet",
      res.status === 200 && waiting !== null && stillWaiting?.step === "waiting" && stillWaiting.cancelable === true && !existsSync(destDirWait) && !engB.hasSession(sidWait),
      JSON.stringify(stillWaiting),
    );
    const cancel = await jsonGet<{ ok?: boolean }>(`${A.base}/api/webui/machines/moves/${moveID}/cancel`, { method: "POST" });
    const cancelled = await waitStep(A.base, moveID, (m) => m.step === "cancelled", 8000);
    const promptAfterCancel = await jsonGet<{ data?: unknown }>(`${A.base}/api/session/${sidWait}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "after cancel" }),
    });
    const marksAfterCancel = await movedMarks(A.base);
    check(
      "cancel while waiting: cancels cleanly, destination untouched, source usable/unmarked",
      cancel.status === 200 && cancelled?.step === "cancelled" && !existsSync(destDirWait) && !engB.hasSession(sidWait) && promptAfterCancel.status === 200 && marksAfterCancel[sidWait] === undefined,
      `cancel=${cancel.status} step=${cancelled?.step} prompt=${promptAfterCancel.status}`,
    );
    // Second attempt: turn ends while waiting, move continues.
    const res2 = await startMove(A.base, { sessionID: sidWait, to: idB, by: "user" });
    const moveID2 = String(res2.body.moveID ?? "");
    await waitStep(A.base, moveID2, (m) => m.step === "waiting", 5000);
    engA.setActive(sidWait, false);
    const doneWait = await waitStep(A.base, moveID2, (m) => m.step === "done" || m.step === "failed", 30_000);
    check(
      "moving while running: resumes after the turn ends and completes",
      doneWait?.step === "done" && existsSync(destDirWait) && engB.hasSession(sidWait),
      JSON.stringify(doneWait),
    );

    // Cancel rejected once import begins.
    const sidHold = "ses_move_hold";
    const dirHoldA = join(A.home, "work", "holddir");
    mkdirSync(dirHoldA, { recursive: true });
    writeFileSync(join(dirHoldA, "h.txt"), "hold\n");
    engA.createSession(sidHold, dirHoldA);
    engB.holdImport = true;
    engB.importReached = false;
    const resHold = await startMove(A.base, { sessionID: sidHold, to: idB, by: "user" });
    const moveHoldID = String(resHold.body.moveID ?? "");
    const reached = await pollUntil(() => engB.importReached, 20_000, 50);
    const cancelHold = await jsonGet<{ error?: string }>(`${A.base}/api/webui/machines/moves/${moveHoldID}/cancel`, { method: "POST" });
    engB.releaseHeldImport();
    const doneHold = await waitStep(A.base, moveHoldID, (m) => m.step === "done" || m.step === "failed", 30_000);
    check(
      "cancel after import begins: rejected (409), move finishes",
      reached && cancelHold.status === 409 && typeof cancelHold.body.error === "string" && doneHold?.step === "done" && engB.hasSession(sidHold),
      `reached=${reached} cancel=${cancelHold.status} step=${doneHold?.step} err=${doneHold?.error ?? ""}`,
    );
  }

  // ---- Scenario 6b: killed during import -> nothing is deleted on start -----
  {
    const crashProxy = async (h: ProxyHandle): Promise<void> => {
      try {
        process.kill(h.proc.pid, "SIGKILL");
      } catch {
        /* gone */
      }
      await Promise.race([h.proc.exited.catch(() => undefined), sleep(2000)]);
      proxies.delete(h.name);
    };
    const waitOnlineAfterRestart = async (): Promise<boolean> =>
      pollUntil(async () => {
        const la = await machines(A.base);
        const lb = await machines(B.base);
        return (
          la.machines.some((m) => m.id === idB && m.online === true) &&
          lb.machines.some((m) => m.id === idA && m.online === true)
        );
      }, 20_000, 100);
    // Kill B while its engine import is in flight, let the engine finish it, restart B.
    const interruptedImport = async (sid: string, name: string) => {
      const dirA = join(A.home, "work", name);
      mkdirSync(dirA, { recursive: true });
      writeFileSync(join(dirA, "file.txt"), `${name} file\n`);
      engA.createSession(sid, dirA);
      engB.holdImport = true;
      engB.importReached = false;
      const start = await startMove(A.base, { sessionID: sid, to: idB, continue: false, by: "user" });
      const moveID = String(start.body.moveID ?? "");
      const reached = await pollUntil(() => engB.importReached, 20_000, 50);
      await crashProxy(B);
      engB.releaseHeldImport();
      const imported = await pollUntil(() => engB.hasSession(sid), 5_000, 50);
      const failed = await waitStep(A.base, moveID, (m) => m.step === "failed", 15_000);
      B = await restartProxy(B, {});
      const online = await waitOnlineAfterRestart();
      await sleep(1500);
      return { ok: reached && imported && online, failed, keptAfterStart: engB.hasSession(sid) };
    };
    const tryAgain = async (sid: string) => {
      const res = await startMove(A.base, { sessionID: sid, to: idB, continue: false, by: "user" });
      return waitStep(A.base, String(res.body.moveID ?? ""), (m) => m.step === "done" || m.step === "failed", 40_000);
    };
    // 6b-1: untouched unfinished copy: kept on start, said on the card, replaced by Try again.
    {
      const sid = "ses_move_import_kill";
      const first = await interruptedImport(sid, "import-kill");
      const card = first.failed
        ? describeMove(first.failed as never, { chatTitle: "my chat", fromName: "A", toName: "B" })
        : null;
      const done = await tryAgain(sid);
      const olderCopies = (done as { olderCopies?: unknown[] } | null)?.olderCopies ?? [];
      check(
        "killed during import: the copy survives the restart, the card says so, Try again replaces it",
        first.ok &&
          first.keptAfterStart &&
          /unfinished copy may be on/.test(card?.detail ?? "") &&
          card?.canRetry === true &&
          done?.step === "done" &&
          olderCopies.length === 0 &&
          engB.hasSession(sid),
        `ok=${first.ok} kept=${first.keptAfterStart} card=${card?.detail ?? ""} retry=${done?.step}/${done?.error ?? ""} older=${olderCopies.length}`,
      );
    }
    // 6b-2: the unfinished copy was changed (same message id, other text) or is
    // running: never lost.
    {
      const sid = "ses_move_import_kill_kept";
      const first = await interruptedImport(sid, "import-kept");
      engB.sessions.get(sid)!.messages[0]!.text = "edited on the destination (same id)";
      engB.setActive(sid, true);
      const refused = await tryAgain(sid);
      const keptWhileRunning = engB.cloneMessages(sid)[0]?.text;
      engB.setActive(sid, false);
      const done = await tryAgain(sid);
      const older = ((done as { olderCopies?: Array<{ sessionID: string }> } | null)?.olderCopies ?? [])[0];
      const olderText = older ? engB.cloneMessages(older.sessionID)[0]?.text : undefined;
      check(
        "killed during import, copy edited: refused while running, then kept as its own chat",
        first.ok &&
          first.keptAfterStart &&
          refused?.step === "failed" &&
          refused.reason === "refused" &&
          keptWhileRunning === "edited on the destination (same id)" &&
          done?.step === "done" &&
          olderText === "edited on the destination (same id)",
        `ok=${first.ok} refused=${refused?.step}/${refused?.error ?? ""} retry=${done?.step}/${done?.error ?? ""} older=${older?.sessionID ?? "none"} text=${olderText ?? ""}`,
      );
    }
  }

  // ---- Scenario 6d (R16 B2): retry replacement races and the import gate ---
  {
    const promptBody = (text: string): RequestInit => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const startRetry = async (sid: string, tag: string) => {
      const dirA = join(A.home, "work", `retry-${tag}-a`);
      const dirB = join(B.home, "work", `retry-${tag}-b`);
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      writeFileSync(join(dirA, "f.txt"), "retry source file\n");
      engA.createSession(sid, dirA);
      engB.createSession(sid, dirB);
      engB.appendMessage(sid, { id: `msg_dest_added_${tag}`, time: { created: 5 }, type: "user", text: "added on dest" });
      const r = await startMove(A.base, { sessionID: sid, to: idB, continue: false, by: "user" });
      return { moveID: String(r.body.moveID ?? "") };
    };
    const hasOlderCopy = (sid: string): boolean =>
      [...engB.sessions.values()].some((s) => String(s.info.title ?? "") === `session ${sid} (older copy from this machine)`);
    // 6d-1: the destination copy starts running during the fork used for the older copy.
    {
      const sid = "ses_move_retry_race_active";
      const { moveID } = await startRetry(sid, "active");
      engB.forkHook = (id) => {
        if (id === sid) engB.setActive(sid, true);
      };
      const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
      engB.forkHook = null;
      const kept = engB.hasSession(sid) && engB.cloneMessages(sid).some((m) => m.id === "msg_dest_added_active");
      engB.setActive(sid, false);
      const afterPrompt = await jsonGet<{ data?: unknown }>(`${B.base}/api/session/${sid}/prompt`, promptBody("after race"));
      check(
        "Try again race: copy starts running during fork -> not deleted, move stops with clear sentence, gate released",
        done?.step === "failed" &&
          done.reason === "refused" &&
          /started running while the move was importing/.test(done.error ?? "") &&
          kept &&
          !hasOlderCopy(sid) &&
          afterPrompt.status === 200 &&
          (engB.prompts.get(sid) ?? []).includes("after race"),
        `step=${done?.step} reason=${done?.reason ?? ""} err=${done?.error ?? ""} kept=${kept} older=${hasOlderCopy(sid)} prompt=${afterPrompt.status}`,
      );
    }
    // 6d-2: the destination copy receives a message during the fork.
    {
      const sid = "ses_move_retry_race_message";
      const { moveID } = await startRetry(sid, "message");
      engB.forkHook = (id) => {
        if (id === sid) {
          engB.appendMessage(sid, {
            id: "msg_sent_during_retry",
            time: { created: 6 },
            type: "user",
            text: "message sent while retry was copying",
          });
        }
      };
      const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
      engB.forkHook = null;
      const keptMsgs = engB.cloneMessages(sid);
      const kept = keptMsgs.some((m) => m.id === "msg_dest_added_message") && keptMsgs.some((m) => m.id === "msg_sent_during_retry");
      check(
        "Try again race: message arrives during fork -> not deleted, message kept, move stops with clear sentence",
        done?.step === "failed" &&
          done.reason === "refused" &&
          /received a message or was changed while the move was importing/.test(done.error ?? "") &&
          kept &&
          !hasOlderCopy(sid),
        `step=${done?.step} reason=${done?.reason ?? ""} err=${done?.error ?? ""} kept=${kept} older=${hasOlderCopy(sid)} msgs=${keptMsgs.map((m) => m.id).join(",")}`,
      );
    }
    // 6d-3: while the import is replacing a chat, the destination proxy refuses
    // prompts and changes for it; released after the move finishes.
    {
      const sid = "ses_move_retry_gate";
      engB.forkHold = true;
      engB.forkReached = false;
      const { moveID } = await startRetry(sid, "gate");
      const reached = await pollUntil(() => engB.forkReached, 20_000, 20);
      const blockedPrompt = await jsonGet<{ error?: string; replacing?: boolean }>(`${B.base}/api/session/${sid}/prompt`, promptBody("blocked during replace"));
      const blockedPatch = await jsonGet<{ error?: string; replacing?: boolean }>(`${B.base}/api/session/${sid}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "renamed during replace" }),
      });
      const engineSawBlocked = (engB.prompts.get(sid) ?? []).includes("blocked during replace");
      const titleDuring = String(engB.sessions.get(sid)?.info.title ?? "");
      engB.releaseHeldFork();
      const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
      const promptAfter = await jsonGet<{ data?: unknown }>(`${B.base}/api/session/${sid}/prompt`, promptBody("allowed after replace"));
      check(
        "import gate: prompts and changes to the chat being replaced return 409 with a clear sentence and release after the move",
        reached &&
          blockedPrompt.status === 409 &&
          blockedPatch.status === 409 &&
          /being replaced by a move from/.test(blockedPrompt.body.error ?? "") &&
          /being replaced by a move from/.test(blockedPatch.body.error ?? "") &&
          !engineSawBlocked &&
          !titleDuring.includes("renamed during replace") &&
          done?.step === "done" &&
          promptAfter.status === 200 &&
          (engB.prompts.get(sid) ?? []).includes("allowed after replace"),
        `reached=${reached} prompt=${blockedPrompt.status}/${blockedPrompt.body.error ?? ""} patch=${blockedPatch.status} engineSaw=${engineSawBlocked} title=${titleDuring} done=${done?.step}/${done?.error ?? ""} after=${promptAfter.status}`,
      );
    }
  }

  // ---- Scenario 6e (R16 R4-1/R4-2): staging cleanup and silent source ------
  {
    const waitOnline = async (): Promise<boolean> =>
      pollUntil(async () => {
        const la = await machines(A.base);
        const lb = await machines(B.base);
        return (
          la.machines.some((m) => m.id === idB && m.online === true) &&
          lb.machines.some((m) => m.id === idA && m.online === true)
        );
      }, 20_000, 100);
    const stopAndSpawn = async (h: ProxyHandle): Promise<ProxyHandle> => {
      await stopProxy(h.name);
      const env: Record<string, string> = { ...h.env };
      const proc = Bun.spawn(["bun", "run", "server/index.ts"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env });
      const next: ProxyHandle = { ...h, env, proc, log: "" };
      proxies.set(h.name, next);
      void capture(proc.stdout, next);
      void capture(proc.stderr, next);
      const ready = await pollUntil(async () => {
        try {
          const res = await fetch(`${next.base}/api/webui/config`, { signal: AbortSignal.timeout(1000) });
          await res.text();
          return res.ok;
        } catch {
          return false;
        }
      }, 30_000, 150);
      if (!ready) throw new Error(`proxy ${h.name} not ready: ${next.log.slice(-1200)}`);
      return next;
    };
    const stateDirB = join(B.env.XDG_STATE_HOME!, "opencode-webui");
    const movesFileB = join(stateDirB, `moves.sandbox-${B.port}.json`);
    const stagingRootB = join(stateDirB, "move-staging");
    const readMovesFile = (): { moves: Array<Record<string, unknown>>; incoming: Record<string, unknown>; departures: Record<string, unknown> } =>
      JSON.parse(readFileSync(movesFileB, "utf8"));
    const makeOldIncoming = (moveID: string, sessionID: string, dir: string, createdOld?: number) => {
      const stage = join(stagingRootB, moveID);
      mkdirSync(stage, { recursive: true });
      writeFileSync(join(stage, "non-git.tar"), "staged partial content\n");
      const st = statSync(stage);
      const now = Date.now();
      return {
        incoming: {
          moveID,
          sessionID,
          fromId: idA,
          fromName: "laptop",
          fromHome: A.home,
          sourceSessionDir: dir,
          sourceHome: A.home,
          sessionRelHome: null,
          targetSessionDir: join(B.home, "work", `target-${moveID}`),
          noFiles: true,
          by: "user",
          continue: false,
          createdAt: createdOld ?? now,
          plan: { fileKind: "none", targetSessionDir: join(B.home, "work", `target-${moveID}`) },
          knownShas: [],
          journal: { stagedFiles: ["non-git.tar"], createdPaths: [], stageDir: stage },
        },
        record: {
          moveID,
          sessionID,
          from: idA,
          to: idB,
          fromName: "laptop",
          toName: "laptop",
          by: "user",
          continue: false,
          step: "preflight",
          progress: 10,
          phase: "receiving non-git.tar",
          role: "destination",
          startedAt: createdOld ?? now,
          updatedAt: createdOld ?? now,
          stagingDir: { path: stage, dev: st.dev, ino: st.ino },
        } as Record<string, unknown>,
      };
    };
    // 6e-1: destination start removes partial .part-* files of our naming only.
    {
      await stopProxy(B.name);
      mkdirSync(stagingRootB, { recursive: true });
      const pdir = join(stagingRootB, "mov_PARTIALTEST1");
      mkdirSync(pdir, { recursive: true });
      writeFileSync(join(pdir, "data.tar.part-abcdef012345"), "partial bytes\n");
      writeFileSync(join(pdir, "keep.txt"), "kept\n");
      mkdirSync(join(pdir, "folder.part-abcdef012346"), { recursive: true });
      const otherDir = join(stagingRootB, "not-a-move-id");
      mkdirSync(otherDir, { recursive: true });
      writeFileSync(join(otherDir, "x.part-abcdef012347"), "kept because not our move-staging dir\n");
      B = await stopAndSpawn(B);
      if (!(await waitOnline())) throw new Error("B did not reconnect after partial sweep");
      const partGone = !existsSync(join(pdir, "data.tar.part-abcdef012345"));
      const keepKept = existsSync(join(pdir, "keep.txt"));
      const folderKept = existsSync(join(pdir, "folder.part-abcdef012346"));
      const otherKept = existsSync(join(otherDir, "x.part-abcdef012347"));
      check(
        "destination start removes partial .part-* upload files of our naming only",
        partGone && keepKept && folderKept && otherKept,
        `partGone=${partGone} keep=${keepKept} folder=${folderKept} other=${otherKept}`,
      );
      try { rmSync(pdir, { recursive: true, force: true }); rmSync(otherDir, { recursive: true, force: true }); } catch { /* cleanup */ }
    }
    // 6e-2: a new move of the same chat from the same source retires the old unfinished record.
    {
      const sid = "ses_move_stale_new";
      const dirA = join(A.home, "work", "stale-new");
      mkdirSync(dirA, { recursive: true });
      writeFileSync(join(dirA, "f.txt"), "new move content\n");
      engA.createSession(sid, dirA);
      await stopProxy(B.name);
      const oldID = "mov_OLDRETIRE0001";
      const old = makeOldIncoming(oldID, sid, dirA);
      const st = readMovesFile();
      st.moves.unshift(old.record);
      st.incoming[oldID] = old.incoming;
      writeFileSync(movesFileB, JSON.stringify(st, null, 2));
      B = await stopAndSpawn(B);
      if (!(await waitOnline())) throw new Error("B did not reconnect before new move retirement");
      const res = await startMove(A.base, { sessionID: sid, to: idB, continue: false, by: "user" });
      const newID = String(res.body.moveID ?? "");
      const done = await waitStep(A.base, newID, (m) => m.step === "done" || m.step === "failed", 40_000);
      const after = readMovesFile();
      const oldRec = after.moves.find((m) => m.moveID === oldID);
      const oldStage = join(stagingRootB, oldID);
      const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
      check(
        "new move of same chat from same source retires old unfinished record (staging gone, incoming gone, record failed)",
        done?.step === "done" &&
          !existsSync(oldStage) &&
          after.incoming[oldID] === undefined &&
          oldRec?.step === "failed" &&
          String(oldRec?.error ?? "").includes("superseded") &&
          existsSync(join(loc, "f.txt")),
        `step=${done?.step} err=${done?.error ?? ""} oldStage=${existsSync(oldStage)} incoming=${Object.keys(after.incoming).join(",")} oldRec=${JSON.stringify(oldRec?.step)}/${String(oldRec?.error ?? "")} loc=${loc}`,
      );
    }
    // 6e-3: a record waiting for a silent source is retired after 24 hours at start.
    {
      const sid = "ses_move_stale_24h";
      const dirA = join(A.home, "work", "stale-24h");
      mkdirSync(dirA, { recursive: true });
      writeFileSync(join(dirA, "f.txt"), "x\n");
      engA.createSession(sid, dirA);
      await stopProxy(B.name);
      const oldID = "mov_OLD24H000001";
      const oldTime = Date.now() - 25 * 60 * 60 * 1000;
      const old = makeOldIncoming(oldID, sid, dirA, oldTime);
      const st = readMovesFile();
      st.moves.unshift(old.record);
      st.incoming[oldID] = old.incoming;
      writeFileSync(movesFileB, JSON.stringify(st, null, 2));
      B = await stopAndSpawn(B);
      if (!(await waitOnline())) throw new Error("B did not reconnect after 24h retirement");
      const after = readMovesFile();
      const oldRec = after.moves.find((m) => m.moveID === oldID);
      const oldStage = join(stagingRootB, oldID);
      check(
        "record waiting for a silent source is retired after 24 hours (staging gone, incoming gone, failed)",
        !existsSync(oldStage) &&
          after.incoming[oldID] === undefined &&
          oldRec?.step === "failed" &&
          /stayed silent for 24 hours/.test(String(oldRec?.error ?? "")),
        `oldStage=${existsSync(oldStage)} incoming=${Object.keys(after.incoming).join(",")} step=${String(oldRec?.step ?? "")} err=${String(oldRec?.error ?? "")}`,
      );
    }
  }

  // ---- Scenario 6f (R17): upload-only retirement, live uploads, disk ------
  {
    const directBaseMsgs = [
      { id: "msg_a", type: "user", text: "hello", time: { created: 1 } },
      { id: "msg_b", type: "assistant", text: "hi", time: { created: 2 } },
    ];
    const directExtraMsgs = [
      ...directBaseMsgs,
      { id: "msg_extra", type: "user", text: "dest extra", time: { created: 3 } },
    ];
    interface DirectCtx {
      base: string;
      home: string;
      eng: FakeMoveEngine;
      manager: MovesManager;
      movesPath: string;
      port: number;
    }
    const makeDirectManager = (home: string, eng: FakeMoveEngine, port: number): MovesManager =>
      createMoves({
        sandbox: true,
        port,
        self: () => ({ id: "mB", name: "B", home }),
        machineList: () => ({
          self: { id: "mB", name: "B", version: "1", platform: "linux", home },
          machines: [{ id: "mA", name: "A" }],
        }),
        machineEncrypted: () => true,
        localRequest: (path, init) => fetch(eng.url + path, init),
        peerFetch: async () => new Response("{}"),
        emitEvent: () => undefined,
      });
    const directRaw = async (
      manager: MovesManager,
      path: string,
      init?: RequestInit,
      opts: MoveAuthedOpts = { trusted: true },
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const url = new URL("http://127.0.0.1" + path);
      const res = await manager.handleAuthedRoute(new Request(url, init), url, null, opts);
      const text = res ? await res.text() : "";
      let parsed: unknown = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { text };
      }
      return {
        status: res?.status ?? 0,
        body: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {},
      };
    };
    const directPlan = (ctx: DirectCtx, moveID: string, sessionID: string, fromId = "mA") =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/plan",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            protocolVersion: MOVE_PROTOCOL_VERSION,
            moveID,
            sessionID,
            from: { id: fromId, name: fromId },
            by: "user",
            continue: false,
            sourceHome: "/src",
            sessionDir: "/src",
            sessionRelHome: null,
            noFiles: true,
            estimatedBytes: 10,
            git: null,
            repoChoice: null,
          }),
        },
        { peer: { id: fromId, encrypted: true } },
      );
    const directUpload = async (
      ctx: DirectCtx,
      moveID: string,
      name: string,
      data: string | Uint8Array,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const url = new URL(
        `http://127.0.0.1/api/webui/move/dest/stage?moveID=${encodeURIComponent(moveID)}&name=${encodeURIComponent(name)}`,
      );
      const res = await ctx.manager.handleAuthedRoute(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: data as BodyInit,
        }),
        url,
        null,
        { peer: { id: "mA", encrypted: true } },
      );
      const body = res ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {};
      return { status: res?.status ?? 0, body };
    };
    const directUploadSession = async (
      ctx: DirectCtx,
      moveID: string,
      sessionID: string,
      messages: Array<Record<string, unknown>> = directBaseMsgs,
    ): Promise<void> => {
      const sessionsJson = {
        version: 2,
        sessions: [
          {
            info: { id: sessionID, title: "chat", location: { directory: "/src" }, time: { created: 1, updated: 2 } },
            messagesFile: "sess-0.messages.json",
          },
        ],
      };
      const a = await directUpload(ctx, moveID, "sessions.json", JSON.stringify(sessionsJson));
      const b = await directUpload(ctx, moveID, "sess-0.messages.json", JSON.stringify(messages));
      if (a.status !== 200 || b.status !== 200) {
        throw new Error(`direct upload session failed: ${a.status}/${b.status}`);
      }
    };
    const directImport = (ctx: DirectCtx, moveID: string) =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/import-session",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ moveID }),
        },
        { peer: { id: "mA", encrypted: true } },
      );
    const readDirectMoves = (ctx: DirectCtx): { moves: Array<Record<string, unknown>>; incoming: Record<string, unknown> } =>
      JSON.parse(readFileSync(ctx.movesPath, "utf8")) as {
        moves: Array<Record<string, unknown>>;
        incoming: Record<string, unknown>;
      };
    let directPort = 49_100;
    const withDirect = async (
      name: string,
      fn: (ctx: DirectCtx) => Promise<void>,
      prepare?: (paths: { stateRoot: string; movesPath: string; marksPath: string }) => void,
    ): Promise<void> => {
      const base = mkdtempSync(join(SCRATCH, `direct-${name}-`));
      const home = join(base, "home");
      mkdirSync(join(home, "work"), { recursive: true });
      const port = directPort++;
      const prevState = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = join(base, "state");
      const stateRoot = join(base, "state", "opencode-webui");
      mkdirSync(stateRoot, { recursive: true });
      const movesPath = join(stateRoot, `moves.sandbox-${port}.json`);
      const marksPath = join(stateRoot, `moved.sandbox-${port}.json`);
      writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [], incoming: {}, departures: {} }));
      writeFileSync(marksPath, JSON.stringify({ version: 1, marks: {} }));
      prepare?.({ stateRoot, movesPath, marksPath });
      const eng = new FakeMoveEngine(`direct-${name}`);
      const manager = makeDirectManager(home, eng, port);
      try {
        await fn({ base, home, eng, manager, movesPath, port });
      } finally {
        eng.stop();
        try {
          rmSync(base, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
      }
    };

    const directApply = (ctx: DirectCtx, moveID: string, extra: Record<string, unknown> = {}) =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/apply-files",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ moveID, nonGit: false, ...extra }),
        },
        { peer: { id: "mA", encrypted: true } },
      );
    const directMark = (ctx: DirectCtx, moveID: string, sessionID: string) =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/mark",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            moveID,
            sessionID,
            fromId: "mA",
            fromName: "mA",
            at: Date.now(),
            by: "user",
            report: { transferred: [], notTransferred: [], notTransferredCount: 0 },
          }),
        },
        { peer: { id: "mA", encrypted: true } },
      );
    const directFinish = (ctx: DirectCtx, moveID: string) =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/finish",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ moveID }),
        },
        { peer: { id: "mA", encrypted: true } },
      );
    const directCleanup = (ctx: DirectCtx, moveID: string) =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/cleanup",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ moveID, error: "old cleanup" }),
        },
        { peer: { id: "mA", encrypted: true } },
      );
    interface GitFixture {
      srcHome: string;
      srcRepo: string;
      snapshot: Awaited<ReturnType<typeof buildGitSnapshot>>;
      upDir: string;
      rootCommit: string;
      sourceHead: string;
      remote: string;
      remoteExpanded: string | null;
      remotes: Awaited<ReturnType<typeof collectMoveRemotes>>["remotes"];
      srcInfo: Awaited<ReturnType<typeof inspectSourceGit>>;
    }
    const setupGitFixture = async (ctx: DirectCtx): Promise<GitFixture> => {
      const srcHome = join(ctx.base, "src", "home");
      const srcRepo = join(srcHome, "work", "app");
      mkdirSync(srcRepo, { recursive: true });
      initRepo(srcRepo);
      writeFileSync(join(srcRepo, "tracked.txt"), "base\n");
      commitAll(srcRepo, "base");
      const rootCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
      writeFileSync(join(srcRepo, "tracked.txt"), "source change\n");
      writeFileSync(join(srcRepo, "new.txt"), "new\n");
      commitAll(srcRepo, "source");
      const sourceHead = runGit(srcRepo, ["rev-parse", "HEAD"]);
      const srcInfo = await inspectSourceGit(srcRepo, srcHome);
      if (!srcInfo) throw new Error("fixture source git inspection failed");
      const collectedRemotes = await collectMoveRemotes(srcRepo);
      const snapDir = join(ctx.base, "snap");
      mkdirSync(snapDir);
      const snapshot = await buildGitSnapshot(srcRepo, snapDir, [], { encrypted: true });
      const upDir = join(ctx.base, "up");
      mkdirSync(upDir);
      writeFileSync(join(upDir, "repo.bundle"), readFileSync(snapshot.bundlePath));
      const ignoredNames: string[] = [];
      for await (const e of streamGitExtras(srcRepo, true, {})) {
        if (!lstatSync(e.abs).isDirectory()) ignoredNames.push(e.name);
      }
      await writeTarFile(join(upDir, "ignored.tar"), streamGitExtras(srcRepo, true, {}));
      await writeDepartureRecordFile(
        srcRepo,
        "placeholder",
        "",
        { head: snapshot.sourceHead, branch: snapshot.sourceBranch, stagedTree: snapshot.stagedTree, workTree: snapshot.workTree },
        ignoredNames,
        join(upDir, "modes.jsonl"),
      );
      writeFileSync(
        join(upDir, "ignored-present.jsonl"),
        JSON.stringify({ kind: "meta", version: 2, complete: true }) + "\n" + JSON.stringify({ kind: "end", count: 0 }) + "\n",
      );
      return {
        srcHome,
        srcRepo,
        snapshot,
        upDir,
        rootCommit,
        sourceHead,
        remote: srcInfo.remote ?? "",
        remoteExpanded: srcInfo.remoteExpanded ?? null,
        remotes: collectedRemotes.remotes,
        srcInfo,
      };
    };
    const directPlanGit = (
      ctx: DirectCtx,
      fixture: GitFixture,
      moveID: string,
      sessionID: string,
      repoChoice: Record<string, unknown>,
      fromId = "mA",
    ) =>
      directRaw(
        ctx.manager,
        "/api/webui/move/dest/plan",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            protocolVersion: MOVE_PROTOCOL_VERSION,
            moveID,
            sessionID,
            from: { id: fromId, name: fromId },
            by: "user",
            continue: false,
            sourceHome: fixture.srcHome,
            sessionDir: fixture.srcRepo,
            sessionRelHome: "work/app",
            sessionRelInRepo: "",
            noFiles: false,
            estimatedBytes: 1000,
            git: {
              repoRelHome: "work/app",
              sessionRelInRepo: "",
              rootCommit: fixture.rootCommit,
              remote: fixture.remote,
              remoteExpanded: fixture.remoteExpanded,
              branch: "main",
              head: fixture.sourceHead,
            },
            repoChoice,
          }),
        },
        { peer: { id: fromId, encrypted: true } },
      );
    const directApplyGit = (ctx: DirectCtx, fixture: GitFixture, moveID: string) => {
      const snap = fixture.snapshot;
      return directRaw(
        ctx.manager,
        "/api/webui/move/dest/apply-files",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            moveID,
            git: {
              sourceHead: snap.sourceHead,
              sourceBranch: snap.sourceBranch,
              workCommit: snap.workCommit,
              stagedTree: snap.stagedTree,
              stagedCommit: snap.stagedCommit,
              hasIgnored: true,
              modesFile: "modes.jsonl",
              hasIgnoredPresent: true,
              hasReport: false,
              ...(fixture.remotes.length > 0 ? { remotes: fixture.remotes } : {}),
            },
          }),
        },
        { peer: { id: "mA", encrypted: true } },
      );
    };
    const uploadGitFixture = async (ctx: DirectCtx, fixture: GitFixture, moveID: string): Promise<void> => {
      for (const name of ["repo.bundle", "modes.jsonl", "ignored.tar", "ignored-present.jsonl"]) {
        const r = await directUpload(ctx, moveID, name, readFileSync(join(fixture.upDir, name)));
        if (r.status !== 200) throw new Error(`upload ${name} failed: ${r.status}`);
      }
    };

    // R17 retireImported: a new plan must leave an already imported chat alone.
    await withDirect("retire-imported", async (ctx) => {
      const sid = "ses_r17_retire_imported";
      const oldID = "mov_R17RETIREOLD1";
      const newID = "mov_R17RETIRENEW1";
      const p1 = await directPlan(ctx, oldID, sid);
      await directUploadSession(ctx, oldID, sid);
      const imp1 = await directImport(ctx, oldID);
      ctx.eng.appendMessage(sid, {
        id: "msg_user_after_import",
        type: "user",
        text: "USER ADDED AFTER IMPORT",
        time: { created: 9 },
      });
      const plan2 = await directPlan(ctx, newID, sid);
      const afterPlan = readDirectMoves(ctx);
      const oldRecAfterPlan = afterPlan.moves.find((m) => m.moveID === oldID);
      const messageStillThereAfterPlan = ctx.eng
        .cloneMessages(sid)
        .some((m) => String(m.text ?? "") === "USER ADDED AFTER IMPORT");
      // Let the new move import too; the changed copy must be kept as an older copy.
      await directUploadSession(ctx, newID, sid);
      const imp2 = await directImport(ctx, newID);
      const messageSurvived = [...ctx.eng.sessions.entries()].some(([, sess]) =>
        sess.messages.some((m) => String(m.text ?? "") === "USER ADDED AFTER IMPORT"),
      );
      check(
        "R17 retireImported: new plan leaves an imported chat alone and its post-import message survives",
        p1.status === 200 &&
          imp1.status === 200 &&
          plan2.status === 200 &&
          afterPlan.incoming[oldID] !== undefined &&
          oldRecAfterPlan?.step !== "failed" &&
          messageStillThereAfterPlan &&
          imp2.status === 200 &&
          messageSurvived,
        `p1=${p1.status} imp1=${imp1.status}/${String(imp1.body.error ?? "")} plan2=${plan2.status} oldIncoming=${afterPlan.incoming[oldID] !== undefined} oldStep=${String(oldRecAfterPlan?.step ?? "")} msgPlan=${messageStillThereAfterPlan} imp2=${imp2.status}/${String(imp2.body.error ?? "")} msgFinal=${messageSurvived}`,
      );
    });

    // R17 twoConcurrent: refuse a new plan while an older import is running.
    await withDirect("two-concurrent", async (ctx) => {
      const sid = "ses_r17_two_concurrent";
      const oldID = "mov_R17TWOCONCUR1";
      const newID = "mov_R17TWOCONCUR2";
      ctx.eng.createSession(sid, ctx.home);
      const sess = ctx.eng.sessions.get(sid)!;
      sess.info.title = "chat";
      sess.messages = JSON.parse(JSON.stringify(directExtraMsgs)) as Array<Record<string, unknown>>;
      const p1 = await directPlan(ctx, oldID, sid);
      await directUploadSession(ctx, oldID, sid);
      ctx.eng.forkHold = true;
      ctx.eng.forkReached = false;
      const oldImportP = directImport(ctx, oldID);
      const reached = await pollUntil(() => ctx.eng.forkReached, 20_000, 20);
      ctx.eng.appendMessage(sid, {
        id: "msg_user_during_old_import",
        type: "user",
        text: "USER MSG DURING OLD IMPORT",
        time: { created: 7 },
      });
      let plan2: { status: number; body: Record<string, unknown> };
      try {
        plan2 = await directPlan(ctx, newID, sid);
      } finally {
        ctx.eng.releaseHeldFork();
      }
      const oldImport = await oldImportP;
      const duringState = readDirectMoves(ctx);
      const live = ctx.eng.cloneMessages(sid);
      const kept = live.some((m) => m.id === "msg_user_during_old_import");
      const deletedSid = ctx.eng.deletions.includes(sid);
      check(
        "R17 twoConcurrent: new plan during a running import is refused 409 and the message during it survives",
        p1.status === 200 &&
          reached &&
          plan2.status === 409 &&
          /import.*finished|still importing/i.test(String(plan2.body.error ?? "")) &&
          duringState.incoming[oldID] !== undefined &&
          oldImport.status === 409 &&
          kept &&
          !deletedSid &&
          ctx.eng.hasSession(sid),
        `p1=${p1.status} reached=${reached} plan2=${plan2.status}/${String(plan2.body.error ?? "")} oldIncoming=${duringState.incoming[oldID] !== undefined} oldImport=${oldImport.status}/${String(oldImport.body.error ?? "")} kept=${kept} deleted=${deletedSid} live=${JSON.stringify(live)}`,
      );
    });

    // R17 clockJump: live upload marker, not the clock, protects an upload.
    await withDirect("clock-jump", async (ctx) => {
      const sid = "ses_r17_clock_jump";
      const moveID = "mov_R17CLOCKJUMP1";
      const p1 = await directPlan(ctx, moveID, sid);
      const stateRoot = join(ctx.base, "state", "opencode-webui");
      const stageDir = join(stateRoot, "move-staging", moveID);
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          ctrl.enqueue(new TextEncoder().encode("first chunk bytes\n"));
        },
      });
      const url = new URL(`http://127.0.0.1/api/webui/move/dest/stage?moveID=${moveID}&name=non-git.tar`);
      const uploadInit: RequestInit & { duplex?: string } = {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: stream,
        duplex: "half",
      };
      const uploadP = ctx.manager
        .handleAuthedRoute(new Request(url, uploadInit), url, null, { peer: { id: "mA", encrypted: true } })
        .then(async (res) => ({
          status: res?.status ?? 0,
          body: res ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {},
        }));
      const partSeen = await pollUntil(() => {
        try {
          return existsSync(stageDir) && readdirSync(stageDir).some((n) => n.includes(".part-"));
        } catch {
          return false;
        }
      }, 5000, 5);
      const planDuring = await directPlan(ctx, "mov_R17CLOCKNEW1", sid);
      const realNow = Date.now;
      let getStatus = 0;
      Date.now = () => realNow() + 3 * 24 * 60 * 60 * 1000;
      try {
        const getRes = await directRaw(
          ctx.manager,
          "/api/webui/machines/moves",
          { method: "GET" },
          { trusted: true },
        );
        getStatus = getRes.status;
      } finally {
        Date.now = realNow;
      }
      const mid = readDirectMoves(ctx);
      const midRec = mid.moves.find((m) => m.moveID === moveID);
      const stageStill = existsSync(stageDir);
      ctrl.enqueue(new TextEncoder().encode("second chunk bytes\n"));
      ctrl.close();
      const upload = await uploadP;
      const finalFile = join(stageDir, "non-git.tar");
      check(
        "R17 clockJump: a forward clock jump and GET /moves never retire a live upload",
        p1.status === 200 &&
          partSeen &&
          planDuring.status === 409 &&
          /still sending files/i.test(String(planDuring.body.error ?? "")) &&
          getStatus === 200 &&
          mid.incoming[moveID] !== undefined &&
          midRec?.step !== "failed" &&
          stageStill &&
          upload.status === 200 &&
          existsSync(finalFile) &&
          statSync(finalFile).size > 0,
        `p1=${p1.status} part=${partSeen} planDuring=${planDuring.status}/${String(planDuring.body.error ?? "")} get=${getStatus} incoming=${mid.incoming[moveID] !== undefined} rec=${String(midRec?.step ?? "")}/${String(midRec?.error ?? "")} stage=${stageStill} upload=${upload.status}/${String(upload.body.error ?? "")}`,
      );
    });

    // R18 B2: hanging import times out cleanly, gate and liveImports released.
    await withDirect("r18-hang", async (ctx) => {
      const sid = "ses_r18_hang";
      const oldID = "mov_R18HANGOLD1";
      const newID = "mov_R18HANGNEW1";
      const p1 = await directPlan(ctx, oldID, sid);
      await directUploadSession(ctx, oldID, sid);
      const prevTimeout = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      ctx.eng.holdImport = true;
      ctx.eng.importReached = false;
      const abort = new AbortController();
      let blockedPrompt: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let afterPrompt: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let planDuring: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let planAfterAbort: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let planAfterEnd: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let oldImport: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let reached = false;
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "400";
        const url = new URL("http://127.0.0.1/api/webui/move/dest/import-session");
        const oldImportP = ctx.manager
          .handleAuthedRoute(
            new Request(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ moveID: oldID }),
              signal: abort.signal,
            }),
            url,
            null,
            { peer: { id: "mA", encrypted: true } },
          )
          .then(async (r) => ({ status: r?.status ?? 0, body: (r ? await r.json().catch(() => ({})) : {}) as Record<string, unknown> }))
          .catch((e) => ({ status: 0, body: { error: String(e) } }));
        reached = await pollUntil(() => ctx.eng.importReached, 5000, 10);
        abort.abort();
        blockedPrompt = await directRaw(
          ctx.manager,
          `/api/session/${sid}/prompt`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) },
          { trusted: true },
        );
        planDuring = await directPlan(ctx, newID, sid);
        await sleep(120);
        planAfterAbort = await directPlan(ctx, newID, sid);
        oldImport = await Promise.race([
          oldImportP,
          sleep(5000).then(() => ({ status: -1, body: { error: "handler did not end" } })),
        ]);
        afterPrompt = await directRaw(
          ctx.manager,
          `/api/session/${sid}/prompt`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) },
          { trusted: true },
        );
        planAfterEnd = await directPlan(ctx, newID, sid);
        const st = readDirectMoves(ctx);
        const oldInc = st.incoming[oldID] as { supersededBy?: string } | undefined;
        check(
          "R18 hang: import engine timeout ends cleanly, releases gate/liveImports, refusal names since and deadline",
          p1.status === 200 &&
            reached &&
            blockedPrompt.status === 409 &&
            planDuring.status === 409 &&
            /still importing this chat .*since .*will end by .*latest/.test(String(planDuring.body.error ?? "")) &&
            planAfterAbort.status === 409 &&
            oldImport.status >= 400 &&
            /did not answer within 400 ms/.test(String(oldImport.body.error ?? "")) &&
            // directRaw only handles move routes: status 0 means the prompt route was not blocked by the import gate.
            afterPrompt.status === 0 &&
            planAfterEnd.status === 200 &&
            oldInc?.supersededBy === newID &&
            st.incoming[newID] !== undefined,
          `p1=${p1.status} reached=${reached} blocked=${blockedPrompt.status} during=${planDuring.status}/${String(planDuring.body.error ?? "")} afterAbort=${planAfterAbort.status} oldImport=${oldImport.status}/${String(oldImport.body.error ?? "")} afterPrompt=${afterPrompt.status} end=${planAfterEnd.status}/${String(planAfterEnd.body.error ?? "")} oldSup=${String(oldInc?.supersededBy ?? "")}`,
        );
      } finally {
        ctx.eng.releaseHeldImport();
        if (prevTimeout === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevTimeout;
      }
    });

    // R18 live apply marker: new plan is refused while old apply is waiting before any journal write.
    await withDirect(
      "r18-live-apply",
      async (ctx) => {
        const sid = "ses_r18_live_apply";
        const oldID = "mov_R18APPLYOLD1";
        const newID = "mov_R18APPLYNEW1";
        const repo = join(ctx.base, "r18-live-apply");
        let acquired = false;
        let releaseLock!: () => void;
        const lockGate = new Promise<void>((res) => {
          releaseLock = res;
        });
        const holdDone = withRepoLock(repo, undefined, async () => {
          acquired = true;
          await lockGate;
        });
        const acquiredOk = await pollUntil(() => acquired, 5000, 5);
        const applyP = directApply(ctx, oldID);
        const started = await pollUntil(() => {
          const st = readDirectMoves(ctx);
          const rec = st.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
          return rec?.step === "files" && rec?.progress === 30;
        }, 5000, 5);
        const duringPlan = await directPlan(ctx, newID, sid);
        const mid = readDirectMoves(ctx);
        const oldMid = mid.incoming[oldID] as { supersededBy?: string } | undefined;
        releaseLock();
        await holdDone;
        const applyRes = await applyP;
        const after = readDirectMoves(ctx);
        const oldRecAfter = after.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
        const endPlan = await directPlan(ctx, newID, sid);
        const final = readDirectMoves(ctx);
        check(
          "R18 live apply: new plan refused during apply before first journal write; after it fails the new plan succeeds",
          acquiredOk &&
            started &&
            duringPlan.status === 409 &&
            /still applying files/.test(String(duringPlan.body.error ?? "")) &&
            oldMid !== undefined &&
            !oldMid.supersededBy &&
            mid.incoming[newID] === undefined &&
            applyRes.status === 400 &&
            after.incoming[oldID] === undefined &&
            oldRecAfter?.step === "failed" &&
            endPlan.status === 200 &&
            final.incoming[newID] !== undefined,
          `acquired=${acquiredOk} started=${started} during=${duringPlan.status}/${String(duringPlan.body.error ?? "")} oldMid=${oldMid !== undefined} sup=${String(oldMid?.supersededBy ?? "")} apply=${applyRes.status}/${String(applyRes.body.error ?? "")} oldAfter=${after.incoming[oldID] !== undefined} end=${endPlan.status}/${String(endPlan.body.error ?? "")}`,
        );
      },
      ({ stateRoot, movesPath }) => {
        const oldID = "mov_R18APPLYOLD1";
        const repoRoot = join(stateRoot, "..", "..", "r18-live-apply");
        initRepo(repoRoot);
        writeFileSync(join(repoRoot, "f.txt"), "x\n");
        commitAll(repoRoot, "base");
        const incoming = {
          moveID: oldID,
          sessionID: "ses_r18_live_apply",
          fromId: "mA",
          fromName: "mA",
          fromHome: "/src",
          sourceSessionDir: "/src",
          sourceHome: "/src",
          sessionRelHome: null,
          targetSessionDir: repoRoot,
          noFiles: false,
          by: "user",
          continue: false,
          createdAt: Date.now(),
          plan: { fileKind: "git", gitMode: "reuse", repoRoot, targetSessionDir: repoRoot, sessionRelInRepo: "" },
          knownShas: [],
          journal: { stagedFiles: [], createdPaths: [] },
          ownerPid: 4000000,
          ownerStart: "1",
        };
        const rec = {
          moveID: oldID,
          sessionID: "ses_r18_live_apply",
          from: "mA",
          to: "mB",
          fromName: "mA",
          toName: "B",
          by: "user",
          continue: false,
          step: "preflight",
          progress: 10,
          role: "destination",
          startedAt: Date.now(),
          updatedAt: Date.now(),
          ownerPid: 4000000,
          ownerStart: "1",
        };
        writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [rec], incoming: { [oldID]: incoming }, departures: {} }));
      },
    );

    // R18 half-done reuse success: rollback runs before superseding and clears reuse.
    await withDirect(
      "r18-reuse-success",
      async (ctx) => {
        const sid = "ses_r18_reuse_ok";
        const oldID = "mov_R18REUSEOKOLD";
        const newID = "mov_R18REUSEOKNEW";
        const repo = join(ctx.base, "r18-reuse-ok");
        const p = await directPlan(ctx, newID, sid);
        const st = readDirectMoves(ctx);
        const oldInc = st.incoming[oldID] as { supersededBy?: string; journal?: { reuse?: unknown } } | undefined;
        const oldRec = st.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
        const head = repo ? runGit(repo, ["symbolic-ref", "--short", "HEAD"], true) : "";
        check(
          "R18 half-done reuse success: rollback completes before supersede and new plan is accepted",
          p.status === 200 &&
            oldInc?.supersededBy === newID &&
            oldInc?.journal?.reuse === undefined &&
            st.incoming[newID] !== undefined &&
            repo !== "" &&
            head === "main" &&
            existsSync(join(repo, ".git", "index")) &&
            String(oldRec?.error ?? "").includes("checkout restored from backup before the newer move"),
          `plan=${p.status}/${String(p.body.error ?? "")} sup=${String(oldInc?.supersededBy ?? "")} reuse=${String(oldInc?.journal?.reuse !== undefined)} newIn=${st.incoming[newID] !== undefined} head=${head} idx=${repo ? existsSync(join(repo, ".git", "index")) : false} rec=${String(oldRec?.error ?? "")}`,
        );
      },
      ({ stateRoot, movesPath }) => {
        const oldID = "mov_R18REUSEOKOLD";
        const repoRoot = join(stateRoot, "..", "..", "r18-reuse-ok");
        initRepo(repoRoot);
        writeFileSync(join(repoRoot, "f.txt"), "kept\n");
        const head = commitAll(repoRoot, "base");
        const backupDir = join(stateRoot, "reuse-backup-ok");
        mkdirSync(backupDir, { recursive: true });
        const indexPath = join(repoRoot, ".git", "index");
        copyFileSync(indexPath, join(backupDir, "index"));
        const manifest = {
          version: 1,
          moveID: oldID,
          sessionID: "ses_r18_reuse_ok",
          repoRoot,
          createdAt: Date.now(),
          depHead: head,
          depBranch: "main",
          indexPath,
          indexExisted: true,
          indexBackup: "index",
          entries: [],
          createdPaths: [],
          createdDirs: [],
          end: { kind: "end", count: 0 },
        };
        writeFileSync(join(backupDir, "backup.json"), JSON.stringify(manifest));
        const incoming = {
          moveID: oldID,
          sessionID: "ses_r18_reuse_ok",
          fromId: "mA",
          fromName: "mA",
          fromHome: "/src",
          sourceSessionDir: "/src",
          sourceHome: "/src",
          sessionRelHome: null,
          targetSessionDir: repoRoot,
          noFiles: false,
          by: "user",
          continue: false,
          createdAt: Date.now(),
          plan: { fileKind: "git", gitMode: "reuse", repoRoot, targetSessionDir: repoRoot, sessionRelInRepo: "" },
          knownShas: [],
          journal: {
            stagedFiles: [],
            createdPaths: [],
            reuse: { repoRoot, backupDir, depHead: head, depBranch: "main" },
          },
          ownerPid: process.pid,
        };
        const rec = {
          moveID: oldID,
          sessionID: "ses_r18_reuse_ok",
          from: "mA",
          to: "mB",
          fromName: "mA",
          toName: "B",
          by: "user",
          continue: false,
          step: "files",
          progress: 50,
          role: "destination",
          startedAt: Date.now(),
          updatedAt: Date.now(),
          ownerPid: process.pid,
        };
        writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [rec], incoming: { [oldID]: incoming }, departures: {} }));
      },
    );

    // R18 half-done reuse: refuse new plan naming backup folder when rollback fails.
    await withDirect(
      "r18-reuse-refuse",
      async (ctx) => {
        const sid = "ses_r18_reuse_half";
        const oldID = "mov_R18REUSEOLD1";
        const newID = "mov_R18REUSENEW1";
        const p = await directPlan(ctx, newID, sid);
        const st = readDirectMoves(ctx);
        const oldInc = st.incoming[oldID] as { supersededBy?: string } | undefined;
        check(
          "R18 half-done reuse: new plan refused with clear sentence naming the backup folder",
          p.status === 409 &&
            /half-done in-place checkout/.test(String(p.body.error ?? "")) &&
            String(p.body.error ?? "").includes(join(ctx.base, "missing-backup")) &&
            oldInc !== undefined &&
            !oldInc.supersededBy &&
            st.incoming[newID] === undefined,
          `plan=${p.status}/${String(p.body.error ?? "")} oldIncoming=${oldInc !== undefined} superseded=${String(oldInc?.supersededBy ?? "")}`,
        );
      },
      ({ stateRoot, movesPath }) => {
        const oldID = "mov_R18REUSEOLD1";
        const backupDir = join(stateRoot, "..", "..", "missing-backup");
        // realpath-like join base/missing-backup matches ctx.base/missing-backup
        const repoRoot = join(stateRoot, "..", "..", "reuse-half");
        const incoming = {
          moveID: oldID,
          sessionID: "ses_r18_reuse_half",
          fromId: "mA",
          fromName: "mA",
          fromHome: "/src",
          sourceSessionDir: "/src",
          sourceHome: "/src",
          sessionRelHome: null,
          targetSessionDir: repoRoot,
          noFiles: false,
          by: "user",
          continue: false,
          createdAt: Date.now(),
          plan: { fileKind: "git", gitMode: "reuse", repoRoot, targetSessionDir: repoRoot, sessionRelInRepo: "" },
          knownShas: [],
          journal: {
            stagedFiles: [],
            createdPaths: [],
            reuse: { repoRoot, backupDir, depHead: "a".repeat(40), depBranch: "main" },
          },
          ownerPid: 4000000,
          ownerStart: "1",
        };
        const rec = {
          moveID: oldID,
          sessionID: "ses_r18_reuse_half",
          from: "mA",
          to: "mB",
          fromName: "mA",
          toName: "B",
          by: "user",
          continue: false,
          step: "files",
          progress: 50,
          role: "destination",
          startedAt: Date.now(),
          updatedAt: Date.now(),
          ownerPid: 4000000,
          ownerStart: "1",
        };
        writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [rec], incoming: { [oldID]: incoming }, departures: {} }));
      },
    );

    // R18 git-restart: old applied created repo + new worktree must survive old boot.
    await withDirect("r18-git-restart", async (ctx) => {
      const f = await setupGitFixture(ctx);
      const sid = "ses_r18_git_restart";
      const oldID = "mov_R18GITOLD001";
      const newID = "mov_R18GITNEW001";
      const destRepo = join(ctx.home, "work", "app");
      const pOld = await directPlanGit(ctx, f, oldID, sid, {
        kind: "create",
        repoRelHome: "work/app",
        sessionRelInRepo: "",
        sourceBranch: "main",
      });
      if (pOld.status === 200) await uploadGitFixture(ctx, f, oldID);
      const aOld = pOld.status === 200 ? await directApplyGit(ctx, f, oldID) : { status: 0, body: {} };
      const pNew = await directPlanGit(ctx, f, newID, sid, {
        kind: "existing",
        repoRoot: destRepo,
        branchAction: "new-branch",
        expectedBranchRefHead: f.sourceHead,
      });
      const repoInfo = (pNew.body.repo && typeof pNew.body.repo === "object" ? (pNew.body.repo as Record<string, unknown>) : {}) as Record<string, unknown>;
      const worktreePath = String(repoInfo.worktreePath ?? "");
      const afterPlan = readDirectMoves(ctx);
      const oldIncAfterPlan = afterPlan.incoming[oldID] as { supersededBy?: string } | undefined;
      let impNew = { status: 0, body: {} as Record<string, unknown> };
      let finNew = { status: 0, body: {} as Record<string, unknown> };
      if (pNew.status === 200) {
        await uploadGitFixture(ctx, f, newID);
        await directApplyGit(ctx, f, newID);
        await directUploadSession(ctx, newID, sid);
        impNew = await directImport(ctx, newID);
        await directMark(ctx, newID, sid);
        finNew = await directFinish(ctx, newID);
        ctx.eng.appendMessage(sid, { id: "msg_r18_later", type: "user", text: "LATER MESSAGE", time: { created: 9 } });
      }
      const st = readDirectMoves(ctx);
      const oldIncRaw = st.incoming[oldID] as Record<string, unknown> | undefined;
      if (oldIncRaw) {
        oldIncRaw.ownerPid = 4_000_000;
        oldIncRaw.ownerStart = "1";
      }
      const oldRecRaw = st.moves.find((m) => m.moveID === oldID);
      if (oldRecRaw) {
        oldRecRaw.ownerPid = 4_000_000;
        oldRecRaw.ownerStart = "1";
      }
      writeFileSync(ctx.movesPath, JSON.stringify(st));
      const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
      void mgr2;
      const final = readDirectMoves(ctx);
      const oldRecFinal = final.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
      const head = worktreePath ? runGit(worktreePath, ["rev-parse", "HEAD"], true) : "";
      check(
        "R18 git-restart: old superseded repo survives boot and the new worktree stays valid",
        pOld.status === 200 &&
          aOld.status === 200 &&
          oldIncAfterPlan?.supersededBy === newID &&
          pNew.status === 200 &&
          impNew.status === 200 &&
          finNew.status === 200 &&
          existsSync(destRepo) &&
          worktreePath !== "" &&
          existsSync(worktreePath) &&
          head === f.sourceHead &&
          final.incoming[oldID] === undefined &&
          String(oldRecFinal?.error ?? "").includes("superseded by newer move") &&
          String(oldRecFinal?.error ?? "").includes("left repository at") &&
          oldRecFinal?.leftAt === destRepo &&
          ctx.eng.cloneMessages(sid).some((m) => m.text === "LATER MESSAGE"),
        `pOld=${pOld.status} aOld=${aOld.status}/${String(aOld.body.error ?? "")} sup=${String(oldIncAfterPlan?.supersededBy ?? "")} pNew=${pNew.status}/${String(pNew.body.error ?? "")} imp=${impNew.status}/${String(impNew.body.error ?? "")} fin=${finNew.status} repo=${existsSync(destRepo)} wt=${worktreePath}/${existsSync(worktreePath)} head=${head === f.sourceHead} oldIncoming=${final.incoming[oldID] !== undefined} rec=${String(oldRecFinal?.error ?? "")} leftAt=${String(oldRecFinal?.leftAt ?? "")}`,
      );
    });

    // R18 second net: another chat's worktree in the old created repo blocks deletion.
    await withDirect("r18-net-created", async (ctx) => {
      const f = await setupGitFixture(ctx);
      const destRepo = join(ctx.home, "work", "app");
      const oldID = "mov_R18NETCROLD";
      const newID = "mov_R18NETCRNEW";
      const sidOld = "ses_r18_net_old";
      const sidOther = "ses_r18_net_other";
      const pOld = await directPlanGit(ctx, f, oldID, sidOld, {
        kind: "create",
        repoRelHome: "work/app",
        sessionRelInRepo: "",
        sourceBranch: "main",
      });
      if (pOld.status === 200) await uploadGitFixture(ctx, f, oldID);
      const aOld = pOld.status === 200 ? await directApplyGit(ctx, f, oldID) : { status: 0, body: {} };
      const pOther = await directPlanGit(ctx, f, newID, sidOther, {
        kind: "existing",
        repoRoot: destRepo,
        branchAction: "new-branch",
        expectedBranchRefHead: f.sourceHead,
      });
      const repoInfo = (pOther.body.repo && typeof pOther.body.repo === "object" ? (pOther.body.repo as Record<string, unknown>) : {}) as Record<string, unknown>;
      const otherWt = String(repoInfo.worktreePath ?? "");
      if (pOther.status === 200) {
        await uploadGitFixture(ctx, f, newID);
        await directApplyGit(ctx, f, newID);
        await directFinish(ctx, newID);
      }
      const st = readDirectMoves(ctx);
      const oldIncRaw = st.incoming[oldID] as Record<string, unknown> | undefined;
      if (oldIncRaw) {
        oldIncRaw.ownerPid = 4_000_000;
        oldIncRaw.ownerStart = "1";
      }
      const oldRecRaw = st.moves.find((m) => m.moveID === oldID);
      if (oldRecRaw) {
        oldRecRaw.ownerPid = 4_000_000;
        oldRecRaw.ownerStart = "1";
      }
      writeFileSync(ctx.movesPath, JSON.stringify(st));
      const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
      void mgr2;
      const final = readDirectMoves(ctx);
      const oldRecFinal = final.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
      const otherHead = otherWt ? runGit(otherWt, ["rev-parse", "HEAD"], true) : "";
      check(
        "R18 second net: created repo with another chat's worktree is left with leftAt",
        pOld.status === 200 &&
          aOld.status === 200 &&
          pOther.status === 200 &&
          otherWt !== "" &&
          existsSync(destRepo) &&
          existsSync(otherWt) &&
          otherHead === f.sourceHead &&
          final.incoming[oldID] === undefined &&
          oldRecFinal?.leftAt === destRepo &&
          /repository left at .*another/.test(String(oldRecFinal?.error ?? "")),
        `pOld=${pOld.status} aOld=${aOld.status} pOther=${pOther.status}/${String(pOther.body.error ?? "")} repo=${existsSync(destRepo)} wt=${otherWt}/${existsSync(otherWt)} head=${otherHead === f.sourceHead} rec=${String(oldRecFinal?.error ?? "")} leftAt=${String(oldRecFinal?.leftAt ?? "")}`,
      );
    });

    // R18 second net: old worktree cleanup leaves the repo when another worktree/ref exists.
    await withDirect("r18-net-worktree", async (ctx) => {
      const f = await setupGitFixture(ctx);
      const destRepo = join(ctx.home, "work", "app");
      cloneAtBase(destRepo, f.srcRepo, f.rootCommit);
      const oldID = "mov_R18NETWTOLD";
      const newID = "mov_R18NETWTNEW";
      const sidOld = "ses_r18_net_wt_old";
      const sidOther = "ses_r18_net_wt_other";
      const pOld = await directPlanGit(ctx, f, oldID, sidOld, {
        kind: "existing",
        repoRoot: destRepo,
        branchAction: "new-branch",
        expectedBranchRefHead: f.sourceHead,
      });
      const oldRepoInfo = (pOld.body.repo && typeof pOld.body.repo === "object" ? (pOld.body.repo as Record<string, unknown>) : {}) as Record<string, unknown>;
      const oldWt = String(oldRepoInfo.worktreePath ?? "");
      if (pOld.status === 200) {
        await uploadGitFixture(ctx, f, oldID);
        await directApplyGit(ctx, f, oldID);
      }
      const pOther = await directPlanGit(ctx, f, newID, sidOther, {
        kind: "existing",
        repoRoot: destRepo,
        branchAction: "new-branch",
        expectedBranchRefHead: f.sourceHead,
      });
      const otherRepoInfo = (pOther.body.repo && typeof pOther.body.repo === "object" ? (pOther.body.repo as Record<string, unknown>) : {}) as Record<string, unknown>;
      const otherWt = String(otherRepoInfo.worktreePath ?? "");
      if (pOther.status === 200) {
        await uploadGitFixture(ctx, f, newID);
        await directApplyGit(ctx, f, newID);
        await directFinish(ctx, newID);
      }
      const st = readDirectMoves(ctx);
      const oldIncRaw = st.incoming[oldID] as Record<string, unknown> | undefined;
      if (oldIncRaw) {
        oldIncRaw.ownerPid = 4_000_000;
        oldIncRaw.ownerStart = "1";
      }
      const oldRecRaw = st.moves.find((m) => m.moveID === oldID);
      if (oldRecRaw) {
        oldRecRaw.ownerPid = 4_000_000;
        oldRecRaw.ownerStart = "1";
      }
      writeFileSync(ctx.movesPath, JSON.stringify(st));
      const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
      void mgr2;
      const final = readDirectMoves(ctx);
      const oldRecFinal = final.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
      const oldHead = oldWt ? runGit(oldWt, ["rev-parse", "HEAD"], true) : "";
      const otherHead = otherWt ? runGit(otherWt, ["rev-parse", "HEAD"], true) : "";
      check(
        "R18 second net: worktree cleanup leaves both worktrees when another worktree/ref exists",
        pOld.status === 200 &&
          pOther.status === 200 &&
          oldWt !== "" &&
          otherWt !== "" &&
          existsSync(oldWt) &&
          existsSync(otherWt) &&
          oldHead === f.sourceHead &&
          otherHead === f.sourceHead &&
          final.incoming[oldID] === undefined &&
          oldRecFinal?.leftAt === oldWt &&
          /another branch, ref, stash or commit|another worktree/.test(String(oldRecFinal?.error ?? "")),
        `pOld=${pOld.status}/${String(pOld.body.error ?? "")} pOther=${pOther.status}/${String(pOther.body.error ?? "")} oldWt=${oldWt}/${existsSync(oldWt)} otherWt=${otherWt}/${existsSync(otherWt)} oldHead=${oldHead === f.sourceHead} otherHead=${otherHead === f.sourceHead} rec=${String(oldRecFinal?.error ?? "")} leftAt=${String(oldRecFinal?.leftAt ?? "")}`,
      );
    });

    // R18 phases: superseded old records + boot/direct cleanup preserve the new chat.
    {
      const cases: Array<{ phase: "uploaded" | "applied" | "imported" | "importedMarked"; action: "boot" | "cleanup"; idx: number }> = [
        { phase: "uploaded", action: "boot", idx: 1 },
        { phase: "applied", action: "cleanup", idx: 2 },
        { phase: "applied", action: "boot", idx: 3 },
        { phase: "imported", action: "boot", idx: 4 },
        { phase: "importedMarked", action: "cleanup", idx: 5 },
        { phase: "importedMarked", action: "boot", idx: 6 },
      ];
      for (const tc of cases) {
        await withDirect(`r18-phase-${tc.phase}-${tc.action}-${tc.idx}`, async (ctx) => {
          const sid = `ses_r18_phase_${tc.idx}`;
          const oldID = `mov_R18OLDPH${tc.idx}X`;
          const newID = `mov_R18NEWPH${tc.idx}X`;
          const p1 = await directPlan(ctx, oldID, sid);
          await directUploadSession(ctx, oldID, sid);
          if (tc.phase === "applied") {
            const ap = await directApply(ctx, oldID);
            if (ap.status !== 200) throw new Error(`old apply failed ${ap.status}/${String(ap.body.error ?? "")}`);
          } else if (tc.phase === "imported" || tc.phase === "importedMarked") {
            const imp = await directImport(ctx, oldID);
            if (imp.status !== 200) throw new Error(`old import failed ${imp.status}/${String(imp.body.error ?? "")}`);
            if (tc.phase === "importedMarked") await directMark(ctx, oldID, sid);
            ctx.eng.appendMessage(sid, { id: `msg_after_old_${tc.idx}`, type: "user", text: "AFTER OLD IMPORT", time: { created: 7 } });
          }
          const p2 = await directPlan(ctx, newID, sid);
          const afterPlan = readDirectMoves(ctx);
          const oldIncAfterPlan = afterPlan.incoming[oldID] as { supersededBy?: string } | undefined;
          const newMessages = [...directBaseMsgs, { id: "msg_new_source", type: "user", text: "NEW SOURCE", time: { created: 3 } }];
          await directUploadSession(ctx, newID, sid, newMessages);
          const imp2 = await directImport(ctx, newID);
          const fin2 = imp2.status === 200 ? await (async () => {
            await directMark(ctx, newID, sid);
            return await directFinish(ctx, newID);
          })() : { status: 0, body: {} };
          ctx.eng.appendMessage(sid, { id: `msg_later_${tc.idx}`, type: "user", text: "LATER MESSAGE", time: { created: 9 } });
          let cleanupRes: { status: number; body: Record<string, unknown> } | null = null;
          if (tc.action === "cleanup") {
            cleanupRes = await directCleanup(ctx, oldID);
          } else {
            const st = readDirectMoves(ctx);
            const oldIncRaw = st.incoming[oldID] as Record<string, unknown> | undefined;
            if (oldIncRaw) {
              oldIncRaw.ownerPid = 4_000_000;
              oldIncRaw.ownerStart = "1";
            }
            const oldRecRaw = st.moves.find((m) => m.moveID === oldID);
            if (oldRecRaw) {
              oldRecRaw.ownerPid = 4_000_000;
              oldRecRaw.ownerStart = "1";
            }
            writeFileSync(ctx.movesPath, JSON.stringify(st));
            const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
            void mgr2;
          }
          const final = readDirectMoves(ctx);
          const oldRecFinal = final.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
          const chat = ctx.eng.cloneMessages(sid);
          const allTexts = [...ctx.eng.sessions.values()].flatMap((sess) => sess.messages.map((m) => String(m.text ?? "")));
          const keptNew = chat.some((m) => m.text === "NEW SOURCE") && chat.some((m) => m.text === "LATER MESSAGE");
          const keptOld = tc.phase === "imported" || tc.phase === "importedMarked" ? allTexts.includes("AFTER OLD IMPORT") : true;
          const oldGone = final.incoming[oldID] === undefined;
          if (tc.phase === "uploaded") {
            check(
              `R18 phases (${tc.phase}/${tc.action}): old uploaded record retired; new chat and later message stay`,
              p1.status === 200 &&
                p2.status === 200 &&
                oldIncAfterPlan === undefined &&
                imp2.status === 200 &&
                fin2.status === 200 &&
                oldGone &&
                String(oldRecFinal?.error ?? "").includes("superseded") &&
                keptNew &&
                ctx.eng.hasSession(sid) &&
                (cleanupRes === null || cleanupRes.body.removed === false),
              `p2=${p2.status} oldSup=${String(oldIncAfterPlan?.supersededBy ?? "")} imp2=${imp2.status} fin2=${fin2.status} oldGone=${oldGone} oldErr=${String(oldRecFinal?.error ?? "")} keptNew=${keptNew} cleanup=${JSON.stringify(cleanupRes?.body ?? null)}`,
            );
          } else {
            check(
              `R18 phases (${tc.phase}/${tc.action}): old superseded record leaves new chat, later message and old copy`,
              p1.status === 200 &&
                p2.status === 200 &&
                oldIncAfterPlan?.supersededBy === newID &&
                imp2.status === 200 &&
                fin2.status === 200 &&
                oldGone &&
                String(oldRecFinal?.error ?? "").includes("superseded by newer move") &&
                String(oldRecFinal?.error ?? "").includes("left") &&
                keptNew &&
                keptOld &&
                ctx.eng.hasSession(sid) &&
                (cleanupRes === null || (cleanupRes.status === 200 && cleanupRes.body.removed === true)),
              `p2=${p2.status}/${String(p2.body.error ?? "")} sup=${String(oldIncAfterPlan?.supersededBy ?? "")} imp2=${imp2.status}/${String(imp2.body.error ?? "")} fin2=${fin2.status} oldGone=${oldGone} oldErr=${String(oldRecFinal?.error ?? "")} keptNew=${keptNew} keptOld=${keptOld} cleanup=${JSON.stringify(cleanupRes?.body ?? null)}`,
            );
          }
        });
      }
    }

    // R19: timeout undo runs outside the aborted import context; old chat comes back.
    await withDirect("r19-hang-old-copy", async (ctx) => {
      const sid = "ses_r19_hang_old";
      const moveID = "mov_R19HANGOLD1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r19_old", type: "user", text: "OLD KEEP", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        ...oldMsgs,
        { id: "msg_r19_new", type: "user", text: "NEW SOURCE", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      ctx.eng.holdImportOnce = true;
      ctx.eng.holdImportOnceUsed = false;
      ctx.eng.importReached = false;
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "250";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "1000";
        imp = await directImport(ctx, moveID);
      } finally {
        ctx.eng.releaseHeldImport();
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      const msgs = ctx.eng.cloneMessages(sid);
      const texts = msgs.map((m) => String(m.text ?? ""));
      const same = JSON.stringify(msgs) === JSON.stringify(oldMsgs);
      check(
        "R19 hang after old copy deleted: old chat with all messages is restored",
        p.status === 200 &&
          imp.status === 500 &&
          /did not answer within 250 ms/.test(String(imp.body.error ?? "")) &&
          same &&
          texts.includes("OLD KEEP") &&
          !texts.includes("NEW SOURCE"),
        `plan=${p.status} imp=${imp.status}/${String(imp.body.error ?? "")} len=${msgs.length}/${oldMsgs.length} same=${same} texts=${texts.join("|")}`,
      );
    });

    // R19: a late engine import finishes during restore; pre/post reads resolve to one correct chat.
    await withDirect("r19-late-finish", async (ctx) => {
      const sid = "ses_r19_late_finish";
      const moveID = "mov_R19LATEFIN1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r19_late_old", type: "user", text: "OLD LATE", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r19_late_new", type: "user", text: "LATE NEW", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      ctx.eng.holdImportOnce = true;
      ctx.eng.holdImportOnceUsed = false;
      ctx.eng.holdImportTargetId = sid;
      ctx.eng.importReached = false;
      let releasedLate = false;
      ctx.eng.afterImportWriteHook = async (id) => {
        if (id === sid && !releasedLate) {
          releasedLate = true;
          ctx.eng.releaseHeldImport();
          await sleep(30);
        }
      };
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "150";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "1000";
        imp = await directImport(ctx, moveID);
        await sleep(40);
      } finally {
        ctx.eng.afterImportWriteHook = null;
        ctx.eng.releaseHeldImport();
        ctx.eng.holdImportTargetId = null;
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      const msgs = ctx.eng.cloneMessages(sid);
      const texts = msgs.map((m) => String(m.text ?? ""));
      const same = JSON.stringify(msgs) === JSON.stringify(oldMsgs);
      check(
        "R19 late import finish: resolves to exactly one chat with backup content",
        p.status === 200 &&
          releasedLate &&
          imp.status === 500 &&
          same &&
          texts.includes("OLD LATE") &&
          !texts.includes("LATE NEW"),
        `plan=${p.status} released=${releasedLate} imp=${imp.status}/${String(imp.body.error ?? "")} same=${same} texts=${texts.join("|")}`,
      );
    });

    // R19: engine dead for the whole undo keeps/named the backup; destination restart restores it.
    await withDirect("r19-dead-undo-boot", async (ctx) => {
      const sid = "ses_r19_dead_undo";
      const moveID = "mov_R19DEADUND1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r19_dead", type: "user", text: "OLD DEAD", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        ...oldMsgs,
        { id: "msg_r19_dead_new", type: "user", text: "NEW DEAD", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      ctx.eng.holdImportOnce = true;
      ctx.eng.holdImportOnceUsed = false;
      ctx.eng.importReached = false;
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "150";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "60";
        const impP = directImport(ctx, moveID);
        const reached = await pollUntil(() => ctx.eng.importReached, 3000, 5);
        if (!reached) throw new Error("import did not reach held import");
        ctx.eng.hangAll = true;
        imp = await impP;
        ctx.eng.hangAll = false;
        ctx.eng.releaseAllHangs();
      } finally {
        ctx.eng.hangAll = false;
        ctx.eng.releaseAllHangs();
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      const backupDir = join(ctx.base, "state", "opencode-webui", "move-backups", moveID, "import");
      const backupPath = join(backupDir, `backup-${sid}.json`);
      const backupMsgs = join(backupDir, `backup-${sid}.messages.json`);
      const st = readDirectMoves(ctx);
      const inc = st.incoming[moveID] as { journal?: { imported?: { restorePending?: boolean } } } | undefined;
      const rec = st.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const note = String(rec?.error ?? "");
      const backupKept = existsSync(backupPath) && existsSync(backupMsgs);
      const named = note.includes(sid) && note.includes(backupPath);
      const oldGone = ctx.eng.cloneMessages(sid).length === 0;
      let restored = false;
      try {
        // Mark the old owner dead, then create a fresh manager (destination restart).
        const st2 = readDirectMoves(ctx);
        const inc2 = st2.incoming[moveID] as Record<string, unknown> | undefined;
        if (inc2) {
          inc2.ownerPid = 4_000_000;
          inc2.ownerStart = "1";
        }
        const rec2 = st2.moves.find((m) => m.moveID === moveID);
        if (rec2) {
          rec2.ownerPid = 4_000_000;
          rec2.ownerStart = "1";
        }
        writeFileSync(ctx.movesPath, JSON.stringify(st2));
        const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
        void mgr2;
        restored = await pollUntil(() => {
          const msgs = ctx.eng.cloneMessages(sid);
          const same = msgs.length === oldMsgs.length && JSON.stringify(msgs) === JSON.stringify(oldMsgs);
          return same && readDirectMoves(ctx).incoming[moveID] === undefined;
        }, 5000, 10);
      } finally {
        ctx.eng.releaseHeldImport();
      }
      check(
        "R19 engine dead for whole undo: backup stays and is named; destination restart restores chat",
        p.status === 200 &&
          imp.status === 500 &&
          backupKept &&
          inc?.journal?.imported?.restorePending === true &&
          named &&
          oldGone &&
          restored,
        `plan=${p.status} imp=${imp.status}/${String(imp.body.error ?? "")} backup=${backupKept} pending=${String(inc?.journal?.imported?.restorePending)} named=${named} note=${note} oldGone=${oldGone} restored=${restored}`,
      );
    });

    // R19: Try again (new plan) retries a pending restore before superseding the old record.
    await withDirect("r19-try-again-restore", async (ctx) => {
      const sid = "ses_r19_try_again";
      const oldID = "mov_R19TRYOLD1";
      const newID = "mov_R19TRNEW1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r19_try_old", type: "user", text: "TRY OLD", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const pOld = await directPlan(ctx, oldID, sid);
      await directUploadSession(ctx, oldID, sid, [
        ...oldMsgs,
        { id: "msg_r19_try_new", type: "user", text: "TRY NEW", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      ctx.eng.holdImportOnce = true;
      ctx.eng.holdImportOnceUsed = false;
      ctx.eng.importReached = false;
      let imp = { status: 0, body: {} as Record<string, unknown> };
      let pNew = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "150";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "60";
        const impP = directImport(ctx, oldID);
        const reached = await pollUntil(() => ctx.eng.importReached, 3000, 5);
        if (!reached) throw new Error("import did not reach held import");
        ctx.eng.hangAll = true;
        imp = await impP;
        ctx.eng.hangAll = false;
        ctx.eng.releaseAllHangs();
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "1000";
        pNew = await directPlan(ctx, newID, sid);
      } finally {
        ctx.eng.hangAll = false;
        ctx.eng.releaseAllHangs();
        ctx.eng.releaseHeldImport();
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      const final = readDirectMoves(ctx);
      const oldInc = final.incoming[oldID] as { supersededBy?: string; journal?: { imported?: unknown } } | undefined;
      const oldRec = final.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
      const msgs = ctx.eng.cloneMessages(sid);
      const same = JSON.stringify(msgs) === JSON.stringify(oldMsgs);
      check(
        "R19 Try again: pending restore runs first, old chat returns, then new plan is accepted",
        pOld.status === 200 &&
          imp.status === 500 &&
          pNew.status === 200 &&
          same &&
          oldInc?.supersededBy === newID &&
          oldInc?.journal?.imported === undefined &&
          final.incoming[newID] !== undefined &&
          /restored from backup before trying again/.test(String(oldRec?.error ?? "")),
        `old=${pOld.status} imp=${imp.status} new=${pNew.status}/${String(pNew.body.error ?? "")} same=${same} sup=${String(oldInc?.supersededBy ?? "")} impJ=${String(oldInc?.journal?.imported !== undefined)} newIn=${final.incoming[newID] !== undefined} rec=${String(oldRec?.error ?? "")}`,
      );
    });

    // R19 fail-closed ownership: git worktree list failure deletes nothing.
    await withDirect("r19-git-check-fails", async (ctx) => {
      const f = await setupGitFixture(ctx);
      const sid = "ses_r19_git_fail";
      const oldID = "mov_R19GITFAIL1";
      const destRepo = join(ctx.home, "work", "app");
      const p = await directPlanGit(ctx, f, oldID, sid, {
        kind: "create",
        repoRelHome: "work/app",
        sessionRelInRepo: "",
        sourceBranch: "main",
      });
      if (p.status === 200) await uploadGitFixture(ctx, f, oldID);
      const applied = p.status === 200 ? await directApplyGit(ctx, f, oldID) : { status: 0, body: {} };
      const fakeBin = join(ctx.base, "fakebin");
      mkdirSync(fakeBin, { recursive: true });
      const fakeGit = join(fakeBin, "git");
      writeFileSync(
        fakeGit,
        `#!/bin/sh\ncase " $* " in *" worktree list "*) echo "injected worktree list failure" >&2; exit 128 ;; esac\nexec /usr/bin/git "$@"\n`,
      );
      chmodSync(fakeGit, 0o755);
      const origPath = process.env.PATH ?? "";
      let cleanupRes = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.PATH = `${fakeBin}:${origPath}`;
        cleanupRes = await directCleanup(ctx, oldID);
      } finally {
        process.env.PATH = origPath;
      }
      const final = readDirectMoves(ctx);
      const rec = final.moves.find((m) => m.moveID === oldID) as Record<string, unknown> | undefined;
      const head = existsSync(destRepo) ? runGit(destRepo, ["rev-parse", "HEAD"], true) : "";
      check(
        "R19 captureRepoOwnership fails closed: worktree list failure leaves repo with leftAt",
        p.status === 200 &&
          applied.status === 200 &&
          cleanupRes.status === 200 &&
          existsSync(destRepo) &&
          head === f.sourceHead &&
          rec?.leftAt === destRepo &&
          /could not be checked/.test(String(rec?.error ?? "")),
        `plan=${p.status} apply=${applied.status}/${String(applied.body.error ?? "")} cleanup=${cleanupRes.status} repo=${existsSync(destRepo)} head=${head === f.sourceHead} leftAt=${String(rec?.leftAt ?? "")} err=${String(rec?.error ?? "")}`,
      );
    });

    // R20: kill after backup before delete + TUI message + restart keeps the grown chat.
    {
      const killSid = "ses_r20_kill_before";
      const killMove = "mov_R20KILLBEF1";
      const killBackupMsgs = [
        { id: "msg_r20_kb_1", type: "user", text: "BACKUP OLD", time: { created: 1 } },
      ];
      const killTui = { id: "msg_r20_kb_tui", type: "user", text: "TUI ADDED", time: { created: 2 } };
      await withDirect(
        "r20-kill-before-delete",
        async (ctx) => {
          ctx.eng.sessions.set(killSid, {
            info: { id: killSid, title: "chat", location: { directory: "/src" } },
            messages: [...killBackupMsgs, killTui],
          });
          const st = readDirectMoves(ctx);
          const inc = st.incoming[killMove] as Record<string, unknown> | undefined;
          if (inc) {
            inc.ownerPid = 4_000_000;
            inc.ownerStart = "1";
          }
          const rec = st.moves.find((m) => m.moveID === killMove);
          if (rec) {
            rec.ownerPid = 4_000_000;
            rec.ownerStart = "1";
          }
          writeFileSync(ctx.movesPath, JSON.stringify(st));
          const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
          void mgr2;
          const settled = await pollUntil(() => readDirectMoves(ctx).incoming[killMove] === undefined, 5000, 10);
          const msgs = ctx.eng.cloneMessages(killSid);
          const texts = msgs.map((m) => String(m.text ?? ""));
          const final = readDirectMoves(ctx);
          const recFinal = final.moves.find((m) => m.moveID === killMove) as Record<string, unknown> | undefined;
          const backupGone = !existsSync(join(ctx.base, "state", "opencode-webui", "move-backups", killMove, "import"));
          check(
            "R20 kill after backup before delete + TUI message + restart keeps the grown chat",
            settled &&
              texts.includes("BACKUP OLD") &&
              texts.includes("TUI ADDED") &&
              String(recFinal?.error ?? "").includes("kept destination chat"),
            `settled=${settled} texts=${texts.join("|")} note=${String(recFinal?.error ?? "")} backupGone=${backupGone}`,
          );
        },
        ({ stateRoot, movesPath }) => {
          const sys = {
            home: "/src",
            sessionDir: "/src",
            sessionRelHome: null,
            noFiles: true,
            by: "user",
            continue: false,
            knownShas: [],
            fromId: "mA",
            fromName: "mA",
            fromHome: "/src",
            sourceSessionDir: "/src",
            sourceHome: "/src",
            targetSessionDir: "/src",
            createdAt: Date.now(),
          };
          const importDir = join(stateRoot, "move-backups", killMove, "import");
          mkdirSync(importDir, { recursive: true, mode: 0o700 });
          writeFileSync(join(importDir, "backup-safe.messages.json"), JSON.stringify(killBackupMsgs));
          const backupPath = join(importDir, "backup-safe.json");
          writeFileSync(
            backupPath,
            JSON.stringify({
              version: 2,
              info: { id: killSid, title: "chat", location: { directory: "/src" } },
              messagesFile: "backup-safe.messages.json",
              location: "/src",
            }),
          );
          writeFileSync(join(importDir, "provenance.json"), JSON.stringify({ version: 1, sessions: {} }));
          const incoming = {
            ...sys,
            moveID: killMove,
            sessionID: killSid,
            plan: { fileKind: "none", targetSessionDir: "/src" },
            journal: {
              stagedFiles: [],
              createdPaths: [],
              importing: true,
              imported: {
                order: [killSid],
                createdIds: [],
                replacedIds: [killSid],
                backups: [
                  {
                    id: killSid,
                    path: backupPath,
                    location: "/src",
                    title: "chat",
                    messagesFile: "backup-safe.messages.json",
                  },
                ],
                olderCopyIds: [],
                provenancePath: join(importDir, "provenance.json"),
                markPrev: null,
                markSet: false,
                noteAdded: false,
              },
            },
            ownerPid: process.pid,
          };
          const rec = {
            moveID: killMove,
            sessionID: killSid,
            from: "mA",
            to: "mB",
            fromName: "mA",
            toName: "B",
            by: "user",
            continue: false,
            step: "session",
            progress: 60,
            role: "destination",
            startedAt: Date.now(),
            updatedAt: Date.now(),
            ownerPid: process.pid,
          };
          writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [rec], incoming: { [killMove]: incoming }, departures: {} }));
        },
      );
    }

    // R20: import done, user message, then cleanup of that move keeps the chat and preserves backup as older copy.
    await withDirect("r20-import-done-user-cleanup", async (ctx) => {
      const sid = "ses_r20_done_user";
      const moveID = "mov_R20DONEUSR1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r20_done_old", type: "user", text: "OLD DONE", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r20_done_new", type: "user", text: "NEW DONE", time: { created: 3 } },
      ]);
      const imp = p.status === 200 ? await directImport(ctx, moveID) : { status: 0, body: {} };
      ctx.eng.appendMessage(sid, { id: "msg_r20_done_user", type: "user", text: "USER AFTER IMPORT", time: { created: 4 } });
      const cleanup = await directCleanup(ctx, moveID);
      const msgs = ctx.eng.cloneMessages(sid);
      const texts = msgs.map((m) => String(m.text ?? ""));
      const older = [...ctx.eng.sessions.values()].filter((s) => String(s.info.title ?? "") === "chat (older copy from this machine)");
      const olderTexts = older.flatMap((s) => s.messages.map((m) => String(m.text ?? "")));
      const final = readDirectMoves(ctx);
      const rec = final.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const note = String(rec?.error ?? "");
      check(
        "R20 import done + user message + cleanup keeps chat and backup as older copy",
        p.status === 200 &&
          imp.status === 200 &&
          cleanup.status === 200 &&
          texts.includes("NEW DONE") &&
          texts.includes("USER AFTER IMPORT") &&
          !texts.includes("OLD DONE") &&
          older.length === 1 &&
          olderTexts.includes("OLD DONE") &&
          note.includes("kept destination chat") &&
          note.includes("older copy"),
        `plan=${p.status} imp=${imp.status}/${String(imp.body.error ?? "")} cleanup=${cleanup.status}/${JSON.stringify(cleanup.body)} texts=${texts.join("|")} olderCount=${older.length} oldTexts=${olderTexts.join("|")} note=${note}`,
      );
      void oldMsgs;
    });

    // R20: late import + user message in it is kept; backup preserved as older copy.
    await withDirect("r20-late-import-user", async (ctx) => {
      const sid = "ses_r20_late_user";
      const moveID = "mov_R20LATEUSR1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r20_lu_old", type: "user", text: "OLD LATE USER", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r20_lu_new", type: "user", text: "NEW LATE USER", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      ctx.eng.holdImportOnce = true;
      ctx.eng.holdImportOnceUsed = false;
      ctx.eng.holdImportTargetId = sid;
      ctx.eng.importReached = false;
      let importWrites = 0;
      ctx.eng.afterImportWriteHook = async (id) => {
        if (id !== sid) return;
        importWrites++;
        if (importWrites === 1) {
          ctx.eng.appendMessage(sid, { id: "msg_r20_lu_user", type: "user", text: "USER IN LATE", time: { created: 4 } });
          await sleep(260);
        }
      };
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "120";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "1000";
        const impP = directImport(ctx, moveID);
        const reached = await pollUntil(() => ctx.eng.importReached, 3000, 5);
        if (!reached) throw new Error("late import did not reach held import");
        ctx.eng.releaseHeldImport();
        imp = await impP;
        await sleep(300);
      } finally {
        ctx.eng.afterImportWriteHook = null;
        ctx.eng.releaseHeldImport();
        ctx.eng.holdImportTargetId = null;
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      const msgs = ctx.eng.cloneMessages(sid);
      const texts = msgs.map((m) => String(m.text ?? ""));
      const older = [...ctx.eng.sessions.values()].filter((s) => String(s.info.title ?? "") === "chat (older copy from this machine)");
      const olderTexts = older.flatMap((s) => s.messages.map((m) => String(m.text ?? "")));
      const rec = readDirectMoves(ctx).moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const note = String(rec?.error ?? "");
      check(
        "R20 late import + user message: kept with user message, backup as older copy",
        p.status === 200 &&
          imp.status === 500 &&
          importWrites >= 1 &&
          texts.includes("NEW LATE USER") &&
          texts.includes("USER IN LATE") &&
          !texts.includes("OLD LATE USER") &&
          older.length === 1 &&
          olderTexts.includes("OLD LATE USER") &&
          note.includes("kept destination chat") &&
          note.includes("older copy"),
        `plan=${p.status} imp=${imp.status}/${String(imp.body.error ?? "")} writes=${importWrites} texts=${texts.join("|")} older=${older.length}/${olderTexts.join("|")} note=${note}`,
      );
      void oldMsgs;
    });

    // R20: running chat at boot is not deleted; backup becomes an older copy.
    await withDirect("r20-running-boot", async (ctx) => {
      const sid = "ses_r20_running_boot";
      const moveID = "mov_R20RUNBOOT1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r20_rb_old", type: "user", text: "OLD RUNNING", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r20_rb_new", type: "user", text: "NEW RUNNING", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      ctx.eng.holdImportOnce = true;
      ctx.eng.holdImportOnceUsed = false;
      ctx.eng.holdImportTargetId = sid;
      ctx.eng.importReached = false;
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "120";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "60";
        const impP = directImport(ctx, moveID);
        const reached = await pollUntil(() => ctx.eng.importReached, 3000, 5);
        if (!reached) throw new Error("boot test import did not reached held import");
        ctx.eng.hangAll = true;
        imp = await impP;
        ctx.eng.hangAll = false;
        ctx.eng.releaseAllHangs();
      } finally {
        ctx.eng.hangAll = false;
        ctx.eng.releaseAllHangs();
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      // Simulate the late engine import finishing while the chat is running.
      ctx.eng.sessions.set(sid, {
        info: { id: sid, title: "chat", location: { directory: "/src" } },
        messages: [{ id: "msg_r20_rb_new", type: "user", text: "NEW RUNNING", time: { created: 3 } }],
      });
      ctx.eng.setActive(sid, true);
      let settled = false;
      try {
        const st = readDirectMoves(ctx);
        const inc = st.incoming[moveID] as Record<string, unknown> | undefined;
        if (inc) {
          inc.ownerPid = 4_000_000;
          inc.ownerStart = "1";
        }
        const recTy = st.moves.find((m) => m.moveID === moveID);
        if (recTy) {
          recTy.ownerPid = 4_000_000;
          recTy.ownerStart = "1";
        }
        writeFileSync(ctx.movesPath, JSON.stringify(st));
        const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
        void mgr2;
        settled = await pollUntil(() => readDirectMoves(ctx).incoming[moveID] === undefined, 5000, 10);
      } finally {
        ctx.eng.setActive(sid, false);
        ctx.eng.holdImportTargetId = null;
        ctx.eng.releaseHeldImport();
      }
      const msgs = ctx.eng.cloneMessages(sid);
      const texts = msgs.map((m) => String(m.text ?? ""));
      const older = [...ctx.eng.sessions.values()].filter((s) => String(s.info.title ?? "") === "chat (older copy from this machine)");
      const olderTexts = older.flatMap((s) => s.messages.map((m) => String(m.text ?? "")));
      const rec = readDirectMoves(ctx).moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const note = String(rec?.error ?? "");
      check(
        "R20 running chat at boot: not deleted, backup preserved as older copy",
        p.status === 200 &&
          imp.status === 500 &&
          settled &&
          texts.includes("NEW RUNNING") &&
          !texts.includes("OLD RUNNING") &&
          older.length === 1 &&
          olderTexts.includes("OLD RUNNING") &&
          note.includes("kept destination chat") &&
          note.includes("is running") &&
          note.includes("older copy"),
        `plan=${p.status} imp=${imp.status}/${String(imp.body.error ?? "")} settled=${settled} texts=${texts.join("|")} older=${older.length}/${olderTexts.join("|")} note=${note}`,
      );
    });

    // R21-1: destination card, 409 wording by cause, browser-only retry restore.
    await withDirect("r21-restore-exit", async (ctx) => {
      const sid = "ses_r21_restore_exit";
      const moveID = "mov_R21RESTORE1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r21_re_old", type: "user", text: "OLD RESTORE", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r21_re_new", type: "user", text: "NEW RESTORE", time: { created: 3 } },
      ]);
      ctx.eng.importFailMessages.set(sid, "No space left on device");
      const imp = await directImport(ctx, moveID);
      const st = readDirectMoves(ctx);
      const rec = st.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const block = rec?.restoreBlock as Record<string, unknown> | undefined;
      const backupPath = String(block?.backupPath ?? "");
      const backupDir = backupPath ? dirname(backupPath) : "";
      const backupRaw = backupPath && existsSync(backupPath) ? readFileSync(backupPath, "utf8") : "";
      const backupObj = backupRaw ? (JSON.parse(backupRaw) as { messagesFile?: string }) : {};
      const backupMsgsPath = backupObj.messagesFile ? join(backupDir, backupObj.messagesFile) : "";
      const backupFilesPresent = !!backupPath && existsSync(backupPath) && !!backupMsgsPath && existsSync(backupMsgsPath);
      const cardRec = rec ? { ...(rec as Record<string, unknown>), step: "failed" } : null;
      const descDest = cardRec
        ? describeMove(
            { ...cardRec, role: "destination" } as unknown as Parameters<typeof describeMove>[0],
            { chatTitle: "chat", fromName: "A", toName: "B" },
          )
        : null;
      const descSource = cardRec
        ? describeMove(
            { ...cardRec, role: "source" } as unknown as Parameters<typeof describeMove>[0],
            { chatTitle: "chat", fromName: "A", toName: "B" },
          )
        : null;
      const restoreDest = descDest?.restore;
      const restoreSource = descSource?.restore;
      const cardOk =
        !!restoreDest &&
        restoreDest.sentence === "An older copy of this chat could not be put back on B." &&
        restoreDest.reason === "There is no space left on the machine." &&
        restoreDest.path === backupPath &&
        restoreDest.warning ===
          `The older copy stays as a file at ${backupPath}. It will no longer be restored by itself.` &&
        restoreDest.canActHere === true &&
        !!restoreSource &&
        restoreSource.canActHere === false &&
        restoreSource.elsewhere.includes("Continue without it on B") &&
        descDest?.rawError !== undefined;
      const planNoSpace = await directPlan(ctx, "mov_R21RESTORE2", sid);
      const noSpaceWording =
        planNoSpace.status === 409 &&
        String(planNoSpace.body.error ?? "").includes("there is no space left on the destination") &&
        !String(planNoSpace.body.error ?? "").includes("when the engine answers") &&
        String(planNoSpace.body.error ?? "").includes(backupPath) &&
        (planNoSpace.body.restoreBlock as Record<string, unknown> | undefined)?.reason === "no-space";
      rmSync(backupPath, { force: true });
      const planMissing = await directPlan(ctx, "mov_R21RESTORE3", sid);
      const missingWording =
        planMissing.status === 409 &&
        String(planMissing.body.error ?? "").includes("the backup file is missing") &&
        (planMissing.body.restoreBlock as Record<string, unknown> | undefined)?.reason === "missing";
      writeFileSync(backupPath, "{ not valid json");
      const planDamaged = await directPlan(ctx, "mov_R21RESTORE4", sid);
      const damagedWording =
        planDamaged.status === 409 &&
        String(planDamaged.body.error ?? "").includes("the backup file is damaged") &&
        (planDamaged.body.restoreBlock as Record<string, unknown> | undefined)?.reason === "damaged";
      writeFileSync(backupPath, backupRaw);
      ctx.eng.importFailMessages.set(sid, "engine refuses restore import");
      const planRefused = await directPlan(ctx, "mov_R21RESTORE5", sid);
      const refusedWording =
        planRefused.status === 409 &&
        String(planRefused.body.error ?? "").includes("OpenCode refuses to import it") &&
        (planRefused.body.restoreBlock as Record<string, unknown> | undefined)?.reason === "refused";
      const retryPath = `/api/webui/machines/moves/${moveID}/retry-restore`;
      const retryTrusted = await directRaw(ctx.manager, retryPath, { method: "POST" }, { trusted: true });
      const retryPeer = await directRaw(
        ctx.manager,
        retryPath,
        { method: "POST" },
        { peer: { id: "mA", encrypted: true } },
      );
      const retryAuth = await directRaw(
        ctx.manager,
        retryPath,
        { method: "POST", headers: { authorization: "Bearer test-token" } },
        {},
      );
      const browserOnly = retryTrusted.status === 403 && retryPeer.status === 403 && retryAuth.status === 403;
      ctx.eng.importFailMessages.delete(sid);
      const retryOk = await directRaw(ctx.manager, retryPath, { method: "POST" }, {});
      const final = readDirectMoves(ctx);
      const recAfter = final.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const incAfter = final.incoming[moveID] as { journal?: { imported?: unknown } } | undefined;
      const texts = ctx.eng.cloneMessages(sid).map((m) => String(m.text ?? ""));
      check(
        "R21 restore exit: plain card sentence, reason and path; 409 by cause; browser-only Try again restores chat",
        p.status === 200 &&
          imp.status === 500 &&
          block?.reason === "no-space" &&
          backupPath.length > 0 &&
          backupFilesPresent &&
          cardOk &&
          noSpaceWording &&
          missingWording &&
          damagedWording &&
          refusedWording &&
          browserOnly &&
          retryOk.status === 200 &&
          texts.includes("OLD RESTORE") &&
          !texts.includes("NEW RESTORE") &&
          recAfter?.restoreBlock === undefined &&
          incAfter?.journal?.imported === undefined &&
          String(recAfter?.error ?? "").includes("restored from backup after Try again"),
        `plan=${p.status} imp=${imp.status} block=${JSON.stringify(block)} card=${cardOk}/${JSON.stringify(restoreDest)} source=${JSON.stringify(restoreSource)} planW=${noSpaceWording}/${String(planNoSpace.body.error ?? "")} miss=${missingWording} dmg=${damagedWording} ref=${refusedWording} guard=${browserOnly}|${retryTrusted.status},${retryPeer.status},${retryAuth.status} retry=${retryOk.status}/${String(retryOk.body.error ?? "")} texts=${texts.join("|")} rec=${String(recAfter?.error ?? "")}`,
      );
      void oldMsgs;
    });

    // R21-1a: source card gets the same restore block when Try again is refused by the destination.
    await withDirect("r21-source-card-refused", async (ctx) => {
      const sid = "ses_r21_source_refused";
      const targetSid = "ses_r21_target_chat";
      ctx.eng.createSession(sid, "/src");
      const sp = freePort();
      const planBlock = {
        machineId: "mB",
        machineName: "B",
        reason: "missing",
        backupPath: "/dest/state/move-backups/mov_R21REFUSED1/import/backup-safe.json",
      };
      const sourceManager = createMoves({
        sandbox: true,
        port: sp,
        self: () => ({ id: "mA", name: "A", home: "/src" }),
        machineList: () => ({
          self: { id: "mA", name: "A", version: "1", platform: "linux", home: "/src" },
          machines: [{ id: "mB", name: "B" }],
        }),
        machineEncrypted: () => true,
        localRequest: (path, init) => fetch(ctx.eng.url + path, init),
        peerFetch: async (_machineId, path) => {
          if (path.endsWith("/dest/preflight")) {
            return Response.json({
              ok: true,
              protocolVersion: MOVE_PROTOCOL_VERSION,
              freeBytes: 1_000_000_000,
              destinationHome: "/src",
              candidates: [],
            });
          }
          if (path.endsWith("/dest/plan")) {
            return Response.json(
              {
                error:
                  "an earlier move of this chat left a destination chat missing: an older copy of this chat could not be put back on B; the backup file is missing; backup at /dest/state/move-backups/mov_R21REFUSED1/import/backup-safe.json. Try again, or click Continue without it in the browser on B.",
                restoreBlock: planBlock,
              },
              { status: 409 },
            );
          }
          if (path.endsWith("/dest/cleanup")) return Response.json({ ok: true, removed: false });
          return Response.json({ ok: true });
        },
        emitEvent: () => undefined,
      });
      const startUrl = new URL("http://127.0.0.1/api/webui/machines/move");
      const startRes = await sourceManager.handleAuthedRoute(
        new Request(startUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionID: sid, to: "mB", continue: false }),
        }),
        startUrl,
        null,
        {},
      );
      const startBody = startRes ? ((await startRes.json()) as Record<string, unknown>) : {};
      const srcMovesPath = join(ctx.base, "state", "opencode-webui", `moves.sandbox-${sp}.json`);
      const settled = await pollUntil(() => {
        try {
          const st = JSON.parse(readFileSync(srcMovesPath, "utf8")) as { moves?: Array<Record<string, unknown>> };
          return (st.moves ?? []).some((m) => m.step === "failed");
        } catch {
          return false;
        }
      }, 5000, 10);
      const srcMoves = JSON.parse(readFileSync(srcMovesPath, "utf8")) as { moves?: Array<Record<string, unknown>> };
      const rec = (srcMoves.moves ?? []).find((m) => m.step === "failed");
      const desc = rec
        ? describeMove(rec as unknown as Parameters<typeof describeMove>[0], {
            chatTitle: "chat",
            fromName: "A",
            toName: "B",
          })
        : null;
      const r = desc?.restore;
      check(
        "R21 source card when Try again is refused: plain restore sentence, reason, path and click-on-B instruction",
        startRes?.status === 200 &&
          settled &&
          rec?.role === "source" &&
          (rec?.restoreBlock as Record<string, unknown> | undefined)?.machineId === "mB" &&
          (rec?.restoreBlock as Record<string, unknown> | undefined)?.reason === "missing" &&
          !!r &&
          r.canActHere === false &&
          r.sentence === "An older copy of this chat could not be put back on B." &&
          r.reason === "The backup file is missing." &&
          r.path === planBlock.backupPath &&
          r.elsewhere === "To continue without it, click Continue without it on B." &&
          String(rec?.error ?? "").includes("the backup file is missing") &&
          !String(rec?.error ?? "").includes("when the engine answers"),
        `start=${startRes?.status} settled=${settled} role=${String(rec?.role ?? "")} block=${JSON.stringify(rec?.restoreBlock ?? null)} desc=${JSON.stringify(r)} err=${String(rec?.error ?? "")}`,
      );
      void targetSid;
      void startBody;
    });

    // R21-1b: Continue without it asks once more, keeps the backup folder, clears the block and frees the chat.
    await withDirect("r21-continue-without", async (ctx) => {
      const sid = "ses_r21_continue";
      const moveID = "mov_R21CONTIN1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r21_ct_old", type: "user", text: "OLD CONTINUE", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r21_ct_new", type: "user", text: "NEW CONTINUE", time: { created: 3 } },
      ]);
      ctx.eng.importFailMessages.set(sid, "No space left on device");
      const imp = await directImport(ctx, moveID);
      ctx.eng.importFailMessages.delete(sid);
      const before = readDirectMoves(ctx);
      const rec0 = before.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const block = rec0?.restoreBlock as Record<string, unknown> | undefined;
      const backupPath = String(block?.backupPath ?? "");
      const importDir = backupPath ? dirname(backupPath) : "";
      const keptDir = join(ctx.base, "state", "opencode-webui", "move-backups", "kept", moveID);
      const backupBytes = backupPath && existsSync(backupPath) ? readFileSync(backupPath) : Buffer.alloc(0);
      const relBackup = backupPath.slice(importDir.length + 1);
      const sessionsBefore = [...ctx.eng.sessions.keys()].sort().join(",");
      const continuePath = `/api/webui/machines/moves/${moveID}/continue-without-it`;
      const postBody = (obj: unknown): RequestInit => ({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(obj),
      });
      const guardTrusted = await directRaw(ctx.manager, continuePath, postBody({ confirm: true }), { trusted: true });
      const guardPeer = await directRaw(
        ctx.manager,
        continuePath,
        postBody({ confirm: true }),
        { peer: { id: "mA", encrypted: true } },
      );
      const ask = await directRaw(ctx.manager, continuePath, postBody({}), {});
      const afterAsk = readDirectMoves(ctx);
      const askRec = afterAsk.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const askInc = afterAsk.incoming[moveID] as { journal?: { imported?: unknown } } | undefined;
      const askOk =
        ask.status === 200 &&
        ask.body.needsConfirm === true &&
        ask.body.warning ===
          `The older copy stays as a file at ${backupPath}. It will no longer be restored by itself.` &&
        String(ask.body.keptPath ?? "") === keptDir &&
        existsSync(backupPath) &&
        askInc?.journal?.imported !== undefined &&
        askRec?.restoreBlock !== undefined;
      const confirm = await directRaw(ctx.manager, continuePath, postBody({ confirm: true }), {});
      const after = readDirectMoves(ctx);
      const rec1 = after.moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      const inc1 = after.incoming[moveID] as { journal?: { imported?: unknown } } | undefined;
      const keptBackup = join(keptDir, relBackup);
      const confirmOk =
        confirm.status === 200 &&
        confirm.body.ok === true &&
        existsSync(keptDir) &&
        !existsSync(importDir) &&
        existsSync(keptBackup) &&
        readFileSync(keptBackup).equals(backupBytes) &&
        (lstatSync(keptDir).mode & 0o777) === 0o700 &&
        [...ctx.eng.sessions.keys()].sort().join(",") === sessionsBefore &&
        inc1?.journal?.imported === undefined &&
        rec1?.restoreBlock === undefined &&
        String(rec1?.error ?? "").includes(keptDir);
      const planAgain = await directPlan(ctx, "mov_R21CONTIN2", sid);
      const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      utimesSync(keptDir, oldTime, oldTime);
      utimesSync(keptBackup, oldTime, oldTime);
      const oldDir = join(ctx.base, "state", "opencode-webui", "move-backups", "old-R21-prune");
      mkdirSync(oldDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(oldDir, "backup.json"), JSON.stringify({ createdAt: oldTime.getTime() }), { mode: 0o600 });
      utimesSync(oldDir, oldTime, oldTime);
      void makeDirectManager(ctx.home, ctx.eng, ctx.port);
      const pruneOk = existsSync(keptDir) && existsSync(keptBackup) && !existsSync(oldDir);
      check(
        "R21 Continue without it: asks once more, moves backup to kept 0700 (never pruned), clears block, frees chat",
        p.status === 200 &&
          imp.status === 500 &&
          guardTrusted.status === 403 &&
          guardPeer.status === 403 &&
          askOk &&
          confirmOk &&
          planAgain.status === 200 &&
          pruneOk,
        `plan=${p.status} imp=${imp.status} guards=${guardTrusted.status},${guardPeer.status} ask=${ask.status}/${String(ask.body.warning ?? "")} askOk=${askOk} conf=${confirm.status}/${String(confirm.body.error ?? "")} confOk=${confirmOk} again=${planAgain.status}/${String(planAgain.body.error ?? "")} prune=${pruneOk}`,
      );
    });

    // R21-1c: Continue without it also works for a superseded + pending record.
    await withDirect("r21-continue-superseded", async (ctx) => {
      const sid = "ses_r21_cont_sup";
      const moveID = "mov_R21CONTSUP1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r21_cs_old", type: "user", text: "OLD SUP", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r21_cs_new", type: "user", text: "NEW SUP", time: { created: 3 } },
      ]);
      ctx.eng.importFailMessages.set(sid, "No space left on device");
      const imp = await directImport(ctx, moveID);
      ctx.eng.importFailMessages.delete(sid);
      const st = readDirectMoves(ctx);
      const inc = st.incoming[moveID] as Record<string, unknown> | undefined;
      if (inc) inc.supersededBy = "mov_R21CONTNEW0";
      writeFileSync(ctx.movesPath, JSON.stringify(st));
      const mgr2 = makeDirectManager(ctx.home, ctx.eng, ctx.port);
      const ctx2 = { ...ctx, manager: mgr2 };
      const cont = await directRaw(
        mgr2,
        `/api/webui/machines/moves/${moveID}/continue-without-it`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        },
        {},
      );
      const final = readDirectMoves(ctx);
      const incAfter = final.incoming[moveID] as { supersededBy?: string; journal?: { imported?: unknown } } | undefined;
      const keptDir = join(ctx.base, "state", "opencode-webui", "move-backups", "kept", moveID);
      const planAgain = await directPlan(ctx2, "mov_R21CONTNEW1", sid);
      check(
        "R21 Continue without it works for superseded + pending: journal cleared, kept folder kept, chat free",
        p.status === 200 &&
          imp.status === 500 &&
          cont.status === 200 &&
          incAfter?.supersededBy === "mov_R21CONTNEW0" &&
          incAfter?.journal?.imported === undefined &&
          existsSync(keptDir) &&
          planAgain.status === 200,
        `plan=${p.status} imp=${imp.status} cont=${cont.status}/${String(cont.body.error ?? "")} sup=${String(incAfter?.supersededBy ?? "")} j=${String(incAfter?.journal?.imported !== undefined)} kept=${existsSync(keptDir)} again=${planAgain.status}/${String(planAgain.body.error ?? "")}`,
      );
    });

    // R21-2: older-copy cleanup runs outside the expired import context.
    await withDirect("r21-cleanup-older-undo", async (ctx) => {
      const sid = "ses_r21_cleanup_older";
      const moveID = "mov_R21CLNOLD1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r21_co_old", type: "user", text: "OLD CLEANUP", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const oldMsgs = ctx.eng.cloneMessages(sid);
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r21_co_new", type: "user", text: "NEW CLEANUP", time: { created: 3 } },
      ]);
      const prevImport = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
      const prevUndo = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = "150";
        process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = "1500";
        ctx.eng.afterImportWriteHook = async (id) => {
          const title = String(ctx.eng.sessions.get(id)?.info.title ?? "");
          if (title.includes("(older copy from this machine)")) ctx.eng.exportHoldIds.add(sid);
        };
        imp = await directImport(ctx, moveID);
      } finally {
        ctx.eng.afterImportWriteHook = null;
        ctx.eng.exportHoldIds.delete(sid);
        ctx.eng.releaseHeldExports(sid);
        if (prevImport === undefined) delete process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS = prevImport;
        if (prevUndo === undefined) delete process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
        else process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS = prevUndo;
      }
      const final = readDirectMoves(ctx);
      const inc = final.incoming[moveID] as { journal?: { imported?: unknown } } | undefined;
      const olderLeft = [...ctx.eng.sessions.values()].filter((s) => String(s.info.title ?? "").includes("(older copy"));
      const stillOld = JSON.stringify(ctx.eng.cloneMessages(sid)) === JSON.stringify(oldMsgs);
      const delOlder = ctx.eng.deletions.filter((id) => id !== sid);
      const backupDir = join(ctx.base, "state", "opencode-webui", "move-backups", moveID, "import");
      check(
        "R21 cleanupOlderCopies runs under undo context after import timeout: orphan older copy removed, nothing pending",
        p.status === 200 &&
          imp.status === 409 &&
          olderLeft.length === 0 &&
          stillOld &&
          delOlder.length === 1 &&
          inc?.journal?.imported === undefined &&
          !existsSync(backupDir),
        `plan=${p.status} imp=${imp.status}/${String(imp.body.error ?? "")} olderLeft=${olderLeft.length} stillOld=${stillOld} del=${delOlder.join(",")} imported=${String(inc?.journal?.imported !== undefined)} backup=${existsSync(backupDir)}`,
      );
    });

    // R21-3a: fork intent is journaled before /fork and the returned id before verification.
    await withDirect("r21-fork-journal", async (ctx) => {
      const sid = "ses_r21_fork_journal";
      const moveID = "mov_R21FORKJRN1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r21_fj_old", type: "user", text: "OLD FORK JOURNAL", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r21_fj_new", type: "user", text: "NEW FORK JOURNAL", time: { created: 3 } },
      ]);
      ctx.eng.forkSucceeds = true;
      ctx.eng.forkHold = true;
      ctx.eng.forkReached = false;
      ctx.eng.exportHoldIds.add("ses_fork_1");
      const impP = directImport(ctx, moveID);
      const reachedFork = await pollUntil(() => ctx.eng.forkReached, 4000, 5);
      const mid = readDirectMoves(ctx);
      const midAtt = (
        mid.incoming[moveID] as { journal?: { imported?: { forkAttempt?: Record<string, unknown> } } } | undefined
      )?.journal?.imported?.forkAttempt;
      const intentOk =
        !!midAtt &&
        midAtt.sourceId === sid &&
        String(midAtt.expectedTitle ?? "") === "chat (older copy from this machine)" &&
        midAtt.forkId === undefined;
      ctx.eng.releaseHeldFork();
      const reachedVerify = await pollUntil(() => ctx.eng.exportReached.has("ses_fork_1"), 4000, 5);
      const idSt = readDirectMoves(ctx);
      const idAtt = (
        idSt.incoming[moveID] as { journal?: { imported?: { forkAttempt?: Record<string, unknown> } } } | undefined
      )?.journal?.imported?.forkAttempt;
      const idOk = idAtt?.forkId === "ses_fork_1";
      ctx.eng.exportHoldIds.delete("ses_fork_1");
      ctx.eng.releaseHeldExports("ses_fork_1");
      const imp = await impP;
      ctx.eng.forkSucceeds = false;
      const final = readDirectMoves(ctx);
      const finalAtt = (
        final.incoming[moveID] as { journal?: { imported?: { forkAttempt?: unknown; olderCopyIds?: string[] } } } | undefined
      )?.journal?.imported;
      const fork = ctx.eng.sessions.get("ses_fork_1");
      check(
        "R21 fork journal: intent saved before /fork and returned id saved before verification; move completes",
        p.status === 200 &&
          reachedFork &&
          intentOk &&
          reachedVerify &&
          idOk &&
          imp.status === 200 &&
          !!fork &&
          String(fork.info.title ?? "") === "chat (older copy from this machine)" &&
          finalAtt?.forkAttempt === undefined &&
          (finalAtt?.olderCopyIds ?? []).includes("ses_fork_1"),
        `plan=${p.status} forkReached=${reachedFork} intent=${intentOk}/${JSON.stringify(midAtt)} verifyReached=${reachedVerify} id=${idOk}/${JSON.stringify(idAtt)} imp=${imp.status}/${String(imp.body.error ?? "")} fork=${!!fork} att=${JSON.stringify(finalAtt?.forkAttempt)} older=${(finalAtt?.olderCopyIds ?? []).join(",")}`,
      );
    });

    // R21-3b: crashed between fork intent and id -> search names it in the note, never deletes it.
    const r21ForkFoundID = "mov_R21FORKFND1";
    const r21ForkFoundSid = "ses_r21_fork_found";
    await withDirect(
      "r21-fork-found",
      async (ctx) => {
        const forkId = "ses_r21_untracked_fork";
        ctx.eng.sessions.set(forkId, {
          info: { id: forkId, title: "chat (fork #1)", location: { directory: "/src" } },
          messages: [{ id: "msg_r21_uf_1", type: "user", text: "OLD FORK FOUND", time: { created: 2 } }],
        });
        const cleanup = await directRaw(
          ctx.manager,
          "/api/webui/move/dest/cleanup",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ moveID: r21ForkFoundID, error: "interrupted test cleanup" }),
          },
          { peer: { id: "mA", encrypted: true } },
        );
        const final = readDirectMoves(ctx);
        const rec = final.moves.find((m) => m.moveID === r21ForkFoundID) as Record<string, unknown> | undefined;
        const note = String(rec?.error ?? "");
        const forkStill = ctx.eng.sessions.has(forkId);
        const restored = ctx.eng.sessions.has(r21ForkFoundSid);
        check(
          "R21 fork interrupted before id: cleanup searches same folder/parent/title/content, names it in the note, does not delete",
          cleanup.status === 200 &&
            forkStill &&
            !ctx.eng.deletions.includes(forkId) &&
            restored &&
            note.includes(forkId) &&
            note.includes("left it untouched"),
          `cleanup=${cleanup.status} fork=${forkStill} deleted=${ctx.eng.deletions.includes(forkId)} restored=${restored} note=${note}`,
        );
      },
      ({ stateRoot, movesPath }) => {
        const importDir = join(stateRoot, "move-backups", r21ForkFoundID, "import");
        mkdirSync(importDir, { recursive: true, mode: 0o700 });
        const backupMsgs = [{ id: "msg_r21_bf_1", type: "user", text: "OLD FORK FOUND", time: { created: 2 } }];
        writeFileSync(join(importDir, "backup-safe.messages.json"), JSON.stringify(backupMsgs), { mode: 0o600 });
        const backupPath = join(importDir, "backup-safe.json");
        writeFileSync(
          backupPath,
          JSON.stringify({
            version: 2,
            info: { id: r21ForkFoundSid, title: "chat", location: { directory: "/src" } },
            messagesFile: "backup-safe.messages.json",
            location: "/src",
          }),
          { mode: 0o600 },
        );
        const provenancePath = join(importDir, "provenance.json");
        writeFileSync(provenancePath, JSON.stringify({ version: 1, sessions: {} }), { mode: 0o600 });
        const now = Date.now();
        const incoming = {
          moveID: r21ForkFoundID,
          sessionID: r21ForkFoundSid,
          fromId: "mA",
          fromName: "A",
          fromHome: "/src",
          sourceSessionDir: "/src",
          sourceHome: "/src",
          sessionRelHome: null,
          targetSessionDir: "/src",
          noFiles: true,
          by: "user",
          continue: false,
          createdAt: now,
          plan: { fileKind: "none", targetSessionDir: "/src" },
          knownShas: [],
          ownerPid: process.pid,
          journal: {
            stagedFiles: [],
            createdPaths: [],
            importing: true,
            imported: {
              order: [r21ForkFoundSid],
              createdIds: [],
              replacedIds: [r21ForkFoundSid],
              backups: [
                {
                  id: r21ForkFoundSid,
                  path: backupPath,
                  location: "/src",
                  title: "chat",
                  messagesFile: "backup-safe.messages.json",
                },
              ],
              olderCopyIds: [],
              provenancePath,
              forkAttempt: {
                sourceId: r21ForkFoundSid,
                sourceTitle: "chat",
                expectedTitle: "chat (older copy from this machine)",
                parentID: null,
                locationDir: "/src",
                createdAt: now,
              },
              markPrev: null,
              markSet: false,
              noteAdded: false,
            },
          },
        };
        const rec = {
          moveID: r21ForkFoundID,
          sessionID: r21ForkFoundSid,
          from: "mA",
          to: "mB",
          fromName: "A",
          toName: "B",
          by: "user",
          continue: false,
          step: "session",
          progress: 60,
          role: "destination",
          startedAt: now,
          updatedAt: now,
          ownerPid: process.pid,
        };
        writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [rec], incoming: { [r21ForkFoundID]: incoming }, departures: {} }));
      },
    );

    // R21-3c: recorded fork id is cleaned up by guarded delete when its content still matches the backup.
    const r21ForkKnownID = "mov_R21FORKKN1";
    const r21ForkKnownSid = "ses_r21_fork_known";
    await withDirect(
      "r21-fork-known",
      async (ctx) => {
        const forkId = "ses_r21_known_fork";
        ctx.eng.sessions.set(forkId, {
          info: { id: forkId, title: "chat (fork #1)", location: { directory: "/src" } },
          messages: [{ id: "msg_r21_kf_1", type: "user", text: "OLD FORK KNOWN", time: { created: 2 } }],
        });
        const cleanup = await directRaw(
          ctx.manager,
          "/api/webui/move/dest/cleanup",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ moveID: r21ForkKnownID, error: "interrupted test cleanup" }),
          },
          { peer: { id: "mA", encrypted: true } },
        );
        const final = readDirectMoves(ctx);
        const rec = final.moves.find((m) => m.moveID === r21ForkKnownID) as Record<string, unknown> | undefined;
        check(
          "R21 fork recorded before crash: cleanup checks content, deletes it via guarded delete, restores backup",
          cleanup.status === 200 &&
            !ctx.eng.sessions.has(forkId) &&
            ctx.eng.deletions.includes(forkId) &&
            ctx.eng.sessions.has(r21ForkKnownSid) &&
            !String(rec?.error ?? "").includes("fork chat"),
          `cleanup=${cleanup.status} forkGone=${!ctx.eng.sessions.has(forkId)} del=${ctx.eng.deletions.join(",")} restored=${ctx.eng.sessions.has(r21ForkKnownSid)} note=${String(rec?.error ?? "")}`,
        );
      },
      ({ stateRoot, movesPath }) => {
        const importDir = join(stateRoot, "move-backups", r21ForkKnownID, "import");
        mkdirSync(importDir, { recursive: true, mode: 0o700 });
        const backupMsgs = [{ id: "msg_r21_bk_1", type: "user", text: "OLD FORK KNOWN", time: { created: 2 } }];
        writeFileSync(join(importDir, "backup-safe.messages.json"), JSON.stringify(backupMsgs), { mode: 0o600 });
        const backupPath = join(importDir, "backup-safe.json");
        writeFileSync(
          backupPath,
          JSON.stringify({
            version: 2,
            info: { id: r21ForkKnownSid, title: "chat", location: { directory: "/src" } },
            messagesFile: "backup-safe.messages.json",
            location: "/src",
          }),
          { mode: 0o600 },
        );
        const provenancePath = join(importDir, "provenance.json");
        writeFileSync(provenancePath, JSON.stringify({ version: 1, sessions: {} }), { mode: 0o600 });
        const now = Date.now();
        const incoming = {
          moveID: r21ForkKnownID,
          sessionID: r21ForkKnownSid,
          fromId: "mA",
          fromName: "A",
          fromHome: "/src",
          sourceSessionDir: "/src",
          sourceHome: "/src",
          sessionRelHome: null,
          targetSessionDir: "/src",
          noFiles: true,
          by: "user",
          continue: false,
          createdAt: now,
          plan: { fileKind: "none", targetSessionDir: "/src" },
          knownShas: [],
          ownerPid: process.pid,
          journal: {
            stagedFiles: [],
            createdPaths: [],
            importing: true,
            imported: {
              order: [r21ForkKnownSid],
              createdIds: [],
              replacedIds: [r21ForkKnownSid],
              backups: [
                {
                  id: r21ForkKnownSid,
                  path: backupPath,
                  location: "/src",
                  title: "chat",
                  messagesFile: "backup-safe.messages.json",
                },
              ],
              olderCopyIds: [],
              provenancePath,
              forkAttempt: {
                sourceId: r21ForkKnownSid,
                sourceTitle: "chat",
                expectedTitle: "chat (older copy from this machine)",
                parentID: null,
                locationDir: "/src",
                createdAt: now,
                forkId: "ses_r21_known_fork",
              },
              markPrev: null,
              markSet: false,
              noteAdded: false,
            },
          },
        };
        const rec = {
          moveID: r21ForkKnownID,
          sessionID: r21ForkKnownSid,
          from: "mA",
          to: "mB",
          fromName: "A",
          toName: "B",
          by: "user",
          continue: false,
          step: "session",
          progress: 60,
          role: "destination",
          startedAt: now,
          updatedAt: now,
          ownerPid: process.pid,
        };
        writeFileSync(movesPath, JSON.stringify({ version: 1, moves: [rec], incoming: { [r21ForkKnownID]: incoming }, departures: {} }));
      },
    );

    // R21-3d: "nothing was changed" is only said when a leftover fork does not remain.
    await withDirect("r21-fork-leftover-wording", async (ctx) => {
      const sid = "ses_r21_fork_leftover";
      const moveID = "mov_R21FORKLEFT1";
      ctx.eng.createSession(sid, "/src");
      ctx.eng.appendMessage(sid, { id: "msg_r21_fl_old", type: "user", text: "OLD FORK LEFT", time: { created: 2 } });
      ctx.eng.sessions.get(sid)!.info.title = "chat";
      const p = await directPlan(ctx, moveID, sid);
      await directUploadSession(ctx, moveID, sid, [
        { id: "msg_r21_fl_new", type: "user", text: "NEW FORK LEFT", time: { created: 3 } },
      ]);
      ctx.eng.forkSucceeds = true;
      ctx.eng.forkPostHook = (forkId) => {
        ctx.eng.appendMessage(forkId, {
          id: "msg_r21_fl_extra",
          type: "user",
          text: "USER WROTE IN FORK",
          time: { created: 4 },
        });
      };
      ctx.eng.failImportTitleIncludes = "(older copy from this machine)";
      let imp = { status: 0, body: {} as Record<string, unknown> };
      try {
        imp = await directImport(ctx, moveID);
      } finally {
        ctx.eng.forkSucceeds = false;
        ctx.eng.forkPostHook = null;
        ctx.eng.failImportTitleIncludes = null;
      }
      const fork = ctx.eng.sessions.get("ses_fork_1");
      const err = String(imp.body.error ?? "");
      const noteRec = readDirectMoves(ctx).moves.find((m) => m.moveID === moveID) as Record<string, unknown> | undefined;
      check(
        "R21 fork leftover: error does not claim nothing was changed; fork stays untouched and is named",
        p.status === 200 &&
          imp.status === 409 &&
          !err.includes("nothing was changed") &&
          err.includes("ses_fork_1") &&
          !!fork &&
          ctx.eng.cloneMessages("ses_fork_1").some((m) => String(m.text ?? "") === "USER WROTE IN FORK") &&
          String(noteRec?.error ?? "").includes("fork chat ses_fork_1"),
        `plan=${p.status} imp=${imp.status} err=${err} fork=${!!fork} note=${String(noteRec?.error ?? "")}`,
      );
    });

    // R21-3 helper (kept probe file removed via unlinkSyncKeptProbe to keep the backup bytes for prune check).
    // R17 disk estimate: modified-history compressible file exceeds the old check.
    {
      const base = mkdtempSync(join(SCRATCH, "r17-disk-"));
      const repo = join(base, "repo");
      initRepo(repo);
      writeFileSync(join(repo, "small.txt"), "small\n");
      const eightMiB = 8 * 1024 * 1024;
      writeFileSync(join(repo, "big.bin"), "A".repeat(eightMiB));
      commitAll(repo, "base");
      writeFileSync(join(repo, "big.bin"), "B".repeat(eightMiB));
      const estimate = await estimateTreeBytes(repo);
      const committed = await estimateCommittedHeadBytes(repo);
      const needs = moveDiskRequirements(estimate, committed);
      const tmpDir = join(base, "tmp");
      mkdirSync(tmpDir);
      const snap = await buildGitSnapshot(repo, tmpDir, [], { encrypted: true });
      const outputBytes = statSync(join(repo, "small.txt")).size + statSync(join(repo, "big.bin")).size;
      const oldDestNeeded = estimate * 2 + 5 * 1024 * 1024;
      const actual = snap.bundleBytes + outputBytes;
      check(
        "R17 disk estimate: modified-history uncompressed bundle fits the source/destination disk check",
        committed >= eightMiB &&
          needs.sourceNeeded >= snap.bundleBytes &&
          needs.destNeeded >= actual &&
          actual > oldDestNeeded &&
          needs.destNeeded > oldDestNeeded,
        `estimate=${estimate} committed=${committed} bundle=${snap.bundleBytes} output=${outputBytes} actual=${actual} sourceNeeded=${needs.sourceNeeded} destNeeded=${needs.destNeeded} oldDest=${oldDestNeeded}`,
      );
      try {
        rmSync(base, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // ---- Scenario 6g (R17): destination ENOSPC rolls back cleanly -----------
  {
    const sid = "ses_move_r17_enospc";
    const repoA = join(A.home, "work", "r17-enospc");
    const repoB = join(B.home, "work", "r17-enospc");
    initRepo(repoA);
    writeFileSync(join(repoA, "tracked.txt"), "base\n");
    commitAll(repoA, "base");
    writeFileSync(join(repoA, "tracked.txt"), "source dirty\n");
    writeFileSync(join(repoA, "extra.txt"), "source extra\n");
    engA.createSession(sid, repoA);
    const beforeTreeA = hashTree(repoA, { excludeGit: true });
    const beforeStatusA = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const realGit = new TextDecoder().decode(Bun.spawnSync(["which", "git"], { stdout: "pipe" }).stdout).trim();
    const shimDir = mkdtempSync(join(SCRATCH, "shim-r17-enospc-"));
    writeFileSync(
      join(shimDir, "git"),
      `#!/bin/sh\ncase "$*" in\n  *" read-tree "*) echo "fatal: No space left on device" >&2; exit 128;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    const waitOnline = (): Promise<boolean> =>
      pollUntil(async () => {
        const la = await machines(A.base);
        const lb = await machines(B.base);
        return (
          la.machines.some((m) => m.id === idB && m.online === true) &&
          lb.machines.some((m) => m.id === idA && m.online === true)
        );
      }, 20_000, 100);
    B = await restartProxy(B, { PATH: `${shimDir}:${process.env.PATH ?? ""}` });
    if (!(await waitOnline())) throw new Error("B did not reconnect before R17 ENOSPC test");
    const res = await startMove(A.base, { sessionID: sid, to: idB, continue: false, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    B = await restartProxy(B, { PATH: process.env.PATH });
    if (!(await waitOnline())) throw new Error("B did not reconnect after R17 ENOSPC test");
    const stateRootB = join(B.env.XDG_STATE_HOME!, "opencode-webui");
    const stagingRootB = join(stateRootB, "move-staging");
    const stagingLeft = existsSync(stagingRootB) ? readdirSync(stagingRootB) : [];
    const movesB = JSON.parse(readFileSync(join(stateRootB, `moves.sandbox-${B.port}.json`), "utf8")) as {
      moves: Array<Record<string, unknown>>;
      incoming: Record<string, unknown>;
    };
    const recB = movesB.moves.find((m) => m.moveID === moveID);
    const workLeft = existsSync(join(B.home, "work")) ? readdirSync(join(B.home, "work")) : [];
    const afterTreeA = hashTree(repoA, { excludeGit: true });
    const afterStatusA = runGit(repoA, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    check(
      "R17 ENOSPC: destination write failure rolls back cleanly and removes its created repo/staging",
      done?.step === "failed" &&
        /No space left on device/.test(String(done.error ?? "")) &&
        !existsSync(repoB) &&
        workLeft.filter((n) => n.includes("r17-enospc")).length === 0 &&
        stagingLeft.length === 0 &&
        movesB.incoming[moveID] === undefined &&
        recB?.step === "failed" &&
        mapsEqual(afterTreeA, beforeTreeA) &&
        afterStatusA === beforeStatusA,
      `step=${done?.step} err=${String(done?.error ?? "").slice(0, 240)} repoB=${existsSync(repoB)} work=${workLeft.join(",")} staging=${stagingLeft.join(",")} incoming=${Object.keys(movesB.incoming).join(",")} recB=${String(recB?.step ?? "")}/${String(recB?.error ?? "")} diff=${mapDiff(afterTreeA, beforeTreeA)}`,
    );
  }

  // ---- Scenario 6c: interrupted card shows leftAt visibly ----------------
  {
    const leftPath = "/tmp/t3os-home/work/left-project";
    const desc = describeMove(
      {
        moveID: "mov_card_left",
        sessionID: "ses_card_left",
        from: idA,
        to: idB,
        fromName: "laptop",
        toName: "t3os-1",
        step: "failed",
        progress: 50,
        error: `interrupted by proxy restart; repository left at ${leftPath} (changed file README.md)`,
        by: "user",
        continue: false,
        startedAt: 1,
        updatedAt: 1,
        cancelable: false,
        role: "destination",
        leftAt: leftPath,
      },
      { chatTitle: "my chat", fromName: "laptop", toName: "t3os-1" },
    );
    check(
      "move card: leftAt path is visible in the card headline/detail, not only Details",
      desc.kind === "interrupted" &&
        desc.title.includes(leftPath) &&
        desc.title.includes("stayed on t3os-1") &&
        desc.title.includes("because you changed it") &&
        (desc.detail ?? "").includes("still on laptop") &&
        desc.rawError === `interrupted by proxy restart; repository left at ${leftPath} (changed file README.md)`,
      `title=${desc.title} detail=${desc.detail ?? ""}`,
    );
  }

  // ---- Scenario 7: failure midway cleans up everything --------------------
  {
    const sid = "ses_move_fail";
    const repoA = join(A.home, "work", "failrepo");
    const repoB = join(B.home, "work", "failrepo");
    initRepo(repoA);
    writeFileSync(join(repoA, "f.txt"), "base\n");
    const base = commitAll(repoA, "base");
    writeFileSync(join(repoA, "f.txt"), "source ahead\n");
    commitAll(repoA, "ahead");
    writeFileSync(join(repoA, "f.txt"), "dirty before failure\n");
    writeFileSync(join(repoA, "newfail.txt"), "untracked before failure\n");
    engA.createSession(sid, repoA);
    cloneAtBase(repoB, repoA, base);
    engB.projects.add(repoB);
    const destBefore = hashTree(repoB, { excludeGit: true });
    const destStatusBefore = runGit(repoB, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const destHeadBefore = runGit(repoB, ["rev-parse", "HEAD"]);
    engB.failImportIds.add(sid);
    const res = await startMove(A.base, { sessionID: sid, to: idB, continue: true, instruction: "should not run", by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const failedMove = await waitStep(A.base, moveID, (m) => m.step === "failed" || m.step === "done", 40_000);
    const marksAfterFailA = await movedMarks(A.base);
    const marksAfterFailB = await movedMarks(B.base);
    const promptOk = await jsonGet<{ data?: unknown }>(`${A.base}/api/session/${sid}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "still usable after failed move" }),
    });
    const destHeadAfter = runGit(repoB, ["rev-parse", "HEAD"]);
    const destStatusAfter = runGit(repoB, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    const destTreeAfter = hashTree(repoB, { excludeGit: true });
    const stagingRoot = join(B.env.XDG_STATE_HOME!, "opencode-webui", "move-staging");
    const stagingLeft = existsSync(stagingRoot) ? readdirSync(stagingRoot) : [];
    check(
      "failure midway: move fails with error, source usable and unmarked",
      failedMove?.step === "failed" &&
        failedMove.reason === "error" &&
        typeof failedMove.error === "string" &&
        failedMove.error.includes("injected import failure") &&
        marksAfterFailA[sid] === undefined &&
        marksAfterFailB[sid] === undefined &&
        promptOk.status === 200 &&
        !(engB.prompts.get(sid) ?? []).length &&
        !(engB.synthetics.get(sid) ?? []).length,
      JSON.stringify({ step: failedMove?.step, err: failedMove?.error, p: promptOk.status }),
    );
    check(
      "failure midway: destination files rolled back (head/status/tree byte-equal, no staged leftovers)",
      destHeadAfter === destHeadBefore && destStatusAfter === destStatusBefore && mapsEqual(destTreeAfter, destBefore) && stagingLeft.length === 0,
      `head=${destHeadAfter}/${destHeadBefore} status=${destStatusAfter} staging=${stagingLeft.join(",")} diff=${mapDiff(destTreeAfter, destBefore)}`,
    );
  }

  // ---- Scenario 8: forged tar/bundle path traversal -----------------------
  {
    const fromPayload = {
      moveID: "mov_forgedtar_1",
      sessionID: "ses_forged_tar",
      from: { id: idA, name: "A" },
      by: "user",
      continue: false,
      protocolVersion: MOVE_PROTOCOL_VERSION,
      sourceHome: A.home,
      sessionDir: join(A.home, "work", "forgedtar"),
      sessionRelHome: "work/forgedtar",
      sessionRelInRepo: null,
      noFiles: false,
      estimatedBytes: 10,
      git: null,
    };
    const planTar = await jsonGet<Record<string, unknown>>(`${A.base}/api/webui/m/${idB}/api/webui/move/dest/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...fromPayload, repoChoice: null }),
    });
    const forgedTar = writeTarForge([{ name: "../escaped-from-tar.txt", content: "pwn\n" }]);
    const upTar = await fetch(`${A.base}/api/webui/m/${idB}/api/webui/move/dest/stage?moveID=mov_forgedtar_1&name=non-git.tar`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: forgedTar as unknown as BodyInit,
    });
    await upTar.text();
    const applyTar = await jsonGet<{ error?: string }>(`${A.base}/api/webui/m/${idB}/api/webui/move/dest/apply-files`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ moveID: "mov_forgedtar_1", nonGit: true }),
    });
    check(
      "path traversal in forged tar: rejected and nothing escapes destination",
      planTar.status === 200 &&
        upTar.status === 200 &&
        applyTar.status >= 400 &&
        /unsafe path|refusing|escapes/.test(applyTar.body.error ?? "") &&
        !existsSync(join(B.home, "work", "escaped-from-tar.txt")) &&
        !existsSync(join(B.home, "escaped-from-tar.txt")) &&
        !existsSync(join(dirname(B.home), "escaped-from-tar.txt")),
      `apply=${applyTar.status} ${applyTar.body.error ?? ""}`,
    );

    // Forged git bundle (garbage bytes + fake commit ids).
    const forgeGitPayload = {
      moveID: "mov_forgedgit_1",
      sessionID: "ses_forged_git",
      from: { id: idA, name: "A" },
      by: "user",
      continue: false,
      protocolVersion: MOVE_PROTOCOL_VERSION,
      sourceHome: A.home,
      sessionDir: join(A.home, "work", "forgedgit"),
      sessionRelHome: "work/forgedgit",
      sessionRelInRepo: "",
      noFiles: false,
      estimatedBytes: 10,
      git: {
        repoRelHome: "work/forgedgit",
        sessionRelInRepo: "",
        rootCommit: "1".repeat(40),
        remote: null,
        branch: "main",
        head: "a".repeat(40),
      },
    };
    const planGit = await jsonGet<Record<string, unknown>>(`${A.base}/api/webui/m/${idB}/api/webui/move/dest/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...forgeGitPayload,
        repoChoice: { kind: "create", repoRelHome: "work/forgedgit", sessionRelInRepo: "", sourceBranch: "main" },
      }),
    });
    const upGit = await fetch(`${A.base}/api/webui/m/${idB}/api/webui/move/dest/stage?moveID=mov_forgedgit_1&name=repo.bundle`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new TextEncoder().encode("../../not-a-real-bundle"),
    });
    await upGit.text();
    const applyGit = await jsonGet<{ error?: string }>(`${A.base}/api/webui/m/${idB}/api/webui/move/dest/apply-files`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        moveID: "mov_forgedgit_1",
        git: {
          sourceHead: "a".repeat(40),
          sourceBranch: "main",
          workCommit: "b".repeat(40),
          stagedTree: "c".repeat(40),
          stagedCommit: "d".repeat(40),
        },
      }),
    });
    check(
      "path traversal in forged bundle: rejected, no repo created, no escape",
      planGit.status === 200 && upGit.status === 200 && applyGit.status >= 400 && !existsSync(join(B.home, "work", "forgedgit")) && !existsSync(join(B.home, "forgedgit")),
      `plan=${planGit.status} apply=${applyGit.status} ${applyGit.body.error ?? ""}`,
    );
    // Agent get-files destination path traversal + existing path.
    const agentInfo = JSON.parse(readFileSync(join(B.env.XDG_STATE_HOME!, "opencode-webui", `move-agent.sandbox-${B.port}.json`), "utf8")) as { token: string };
    // Use a known B session from the wait scenario.
    const bSession = "ses_move_wait";
    const sessDirB = String((engB.sessions.get(bSession)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const traverse = await jsonGet<{ error?: string }>(`${B.base}/api/webui/move/agent/get-files`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${agentInfo.token}` },
      body: JSON.stringify({ sessionID: bSession, from: idA, paths: [join(A.home, "work", "waitdir", "w.txt")], destination: "../../escape-dest.txt" }),
    });
    check(
      "agent get-files: destination must stay a new path under session directory",
      traverse.status === 400 && !existsSync(join(dirname(sessDirB), "escape-dest.txt")),
      `status=${traverse.status} ${traverse.body.error ?? ""}`,
    );
  }

  // ---- Scenario 9: agent tools (plugin source) + get-files + .env ---------
  {
    const sid = "ses_agent_move";
    const dirA = join(A.home, "work", "agentdir");
    mkdirSync(join(dirA, "sub"), { recursive: true });
    writeFileSync(join(dirA, "a.txt"), "from A\n");
    writeFileSync(join(dirA, "sub", "b.txt"), "sub B\n");
    writeFileSync(join(dirA, ".env"), "AGENT_SECRET=1\n");
    writeFileSync(join(dirA, "ignored.log"), "ignored\n");
    writeFileSync(join(dirA, ".gitignore"), ".env\nignored.log\n");
    engA.createSession(sid, dirA);
    // Set up plugin tools from the embedded source with a stub api.
    const mod: { exports: { setup: (api: unknown) => Promise<void> } } = { exports: { setup: async () => undefined } };
    const req = createRequire(import.meta.url);
    new Function("require", "module", "exports", MACHINE_ENGINE_PLUGIN_SOURCE)(req, mod, mod.exports);
    const tools: Array<{ name: string; execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown>> }> = [];
    const prevState = process.env.XDG_STATE_HOME;
    const prevBridge = process.env.WEBUI_MOVE_AGENT_BRIDGE;
    process.env.XDG_STATE_HOME = A.env.XDG_STATE_HOME!;
    process.env.WEBUI_MOVE_AGENT_BRIDGE = join(A.env.XDG_STATE_HOME!, "opencode-webui", `move-agent.sandbox-${A.port}.json`);
    await mod.exports.setup({ tool: { transform: async (fn: (t: { add: (tool: unknown) => void }) => void) => fn({ add: (tool: unknown) => tools.push(tool as (typeof tools)[number]) }) } });
    const tool = (name: string) => tools.find((t) => t.name === name);
    const listOut = await tool("machines_list")!.execute({}, { sessionID: sid });
    check("agent tool machines_list: lists self and paired machine", String(listOut.output ?? "").includes(idA) && String(listOut.output ?? "").includes(idB) && String(listOut.output ?? "").includes("online=true"), String(listOut.output).slice(0, 140));
    // session_move by agent waits for turn end then continues by:agent, continue:true
    engA.setActive(sid, true);
    const moveOut = await tool("session_move")!.execute({ to: idB, instruction: "agent driven move" }, { sessionID: sid });
    const moveIdMatch = /Move (mov_[A-Za-z0-9_-]+) scheduled/.exec(String(moveOut.output ?? ""));
    const agentMoveID = moveIdMatch?.[1] ?? "";
    const waitingAgent = await waitStep(A.base, agentMoveID, (m) => m.step === "waiting", 5000);
    engA.setActive(sid, false);
    const doneAgent = await waitStep(A.base, agentMoveID, (m) => m.step === "done" || m.step === "failed", 30_000);
    check(
      "agent tool session_move: by agent, continue true, waits for turn end, continues on destination",
      !!waitingAgent && doneAgent?.step === "done" && doneAgent?.by === "agent" && doneAgent?.continue === true && (engB.prompts.get(sid) ?? []).includes("agent driven move") && (engB.synthetics.get(sid) ?? []).some((t) => t.includes("by agent")),
      `wait=${waitingAgent?.step} done=${doneAgent?.step} by=${doneAgent?.by} prompts=${JSON.stringify(engB.prompts.get(sid) ?? [])}`,
    );
    // machine_get_files from B's proxy (destination) into new path under session dir.
    const stateB = B.env.XDG_STATE_HOME!;
    process.env.XDG_STATE_HOME = stateB;
    process.env.WEBUI_MOVE_AGENT_BRIDGE = join(stateB, "opencode-webui", `move-agent.sandbox-${B.port}.json`);
    // Session now lives on B at B.home/work/agentdir
    const destDirB = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const filesOut = await tool("machine_get_files")!.execute(
      { from: idA, paths: [join(dirA, "a.txt"), join(dirA, ".env"), join(dirA, "ignored.log")], destination: "fetched" },
      { sessionID: sid },
    );
    check(
      "agent tool machine_get_files: copies files and ignored .env over encrypted loopback into a new path",
      String(filesOut.output ?? "").startsWith("Copied") &&
        readFileSync(join(destDirB, "fetched", "a.txt"), "utf8") === "from A\n" &&
        readFileSync(join(destDirB, "fetched", ".env"), "utf8") === "AGENT_SECRET=1\n",
      String(filesOut.output ?? "").slice(0, 200),
    );
    const sizePaths = REALISTIC_SIZES.map((size) => {
      const p = join(dirA, `gf-${size}.bin`);
      writeFileSync(p, patterned(size, 11));
      return p;
    });
    const sizesOut = await tool("machine_get_files")!.execute(
      { from: idA, paths: sizePaths, destination: "fetched-sizes" },
      { sessionID: sid },
    );
    const sizeMismatches: string[] = [];
    for (const size of REALISTIC_SIZES) {
      const name = `gf-${size}.bin`;
      try {
        if (!readFileSync(join(destDirB, "fetched-sizes", name)).equals(patterned(size, 11))) sizeMismatches.push(`${name}: differs`);
      } catch (e) {
        sizeMismatches.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    check(
      "agent tool machine_get_files: realistic 0..3MB files round-trip byte-for-byte",
      String(sizesOut.output ?? "").startsWith("Copied") && sizeMismatches.length === 0,
      sizeMismatches.join("; ") || String(sizesOut.output ?? "").slice(0, 160),
    );
    const existingOut = await tool("machine_get_files")!.execute(
      { from: idA, paths: [join(dirA, "a.txt")], destination: "fetched/a.txt" },
      { sessionID: sid },
    );
    check("agent tool machine_get_files: refuses existing destination path", String(existingOut.output ?? "").startsWith("Error:"), String(existingOut.output).slice(0, 120));
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    if (prevBridge === undefined) delete process.env.WEBUI_MOVE_AGENT_BRIDGE;
    else process.env.WEBUI_MOVE_AGENT_BRIDGE = prevBridge;
  }

  // ---- Scenario 9b: quoted/spaced/non-ASCII names keep working modes ----
  {
    const sid = "ses_move_weirdnames";
    const repoA = join(A.home, "work", "weirdnames");
    const repoB = join(B.home, "work", "weirdnames");
    initRepo(repoA);
    writeFileSync(join(repoA, "base.txt"), "base\n");
    commitAll(repoA, "base");
    const spacedName = "  spaced exec  ";
    const weirdName = 'سري\n"quote" 😀.secret';
    writeFileSync(join(repoA, spacedName), "#!/bin/sh\necho exec\n");
    chmodSync(join(repoA, spacedName), 0o750);
    writeFileSync(join(repoA, weirdName), "secret\n");
    chmodSync(join(repoA, weirdName), 0o600);
    engA.createSession(sid, repoA);
    const res = await startMove(A.base, { sessionID: sid, to: idB, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(A.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engB.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    let spacedMode = 0;
    let weirdMode = 0;
    let spacedContent = "";
    let weirdContent = "";
    try {
      spacedMode = statSync(join(repoB, spacedName)).mode & 0o777;
      weirdMode = statSync(join(repoB, weirdName)).mode & 0o777;
      spacedContent = readFileSync(join(repoB, spacedName), "utf8");
      weirdContent = readFileSync(join(repoB, weirdName), "utf8");
    } catch {
      /* caught by check */
    }
    check(
      "weird git names: spaces/newline/quote/unicode files arrive with 0750 and 0600 modes and content",
      done?.step === "done" &&
        loc === repoB &&
        spacedMode === 0o750 &&
        weirdMode === 0o600 &&
        spacedContent === "#!/bin/sh\necho exec\n" &&
        weirdContent === "secret\n",
      `step=${done?.step} err=${done?.error ?? ""} loc=${loc} modes=${spacedMode.toString(8)},${weirdMode.toString(8)}`,
    );
  }

  // ---- Scenario 10: relayed (unencrypted) link refuses .env + machine_get_files
  {
    const engC = new FakeMoveEngine("engine-C");
    enginesList.push(engC);
    const C = await startProxy("C", freePort(), engC.url);
    const { joinId: idC } = await pairProxies(A, C);
    const relayed = await pollUntil(async () => {
      const lb = await machines(B.base);
      const lc = await machines(C.base);
      const bSeesC = lb.machines.find((m) => m.id === idC) as Record<string, unknown> | undefined;
      const cSeesB = lc.machines.find((m) => m.id === idB) as Record<string, unknown> | undefined;
      return bSeesC?.via === idA && cSeesB?.via === idA && bSeesC?.encrypted === false && cSeesB?.encrypted === false;
    }, 15_000, 100);
    const lb = await machines(B.base);
    const cEntryOnB = lb.machines.find((m) => m.id === idC);
    check(
      "unencrypted fixture: relayed peer C is visible to B via A with encrypted=false",
      relayed && cEntryOnB?.encrypted === false && cEntryOnB?.via === idA,
      JSON.stringify(cEntryOnB),
    );
    const sid = "ses_move_unencrypted";
    const dirB = join(B.home, "work", "private");
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirB, "public.txt"), "public file\n");
    writeFileSync(join(dirB, ".env"), "TOP_SECRET=1\n");
    engB.createSession(sid, dirB);
    const res = await startMove(B.base, { sessionID: sid, to: idC, by: "user" });
    const moveID = String(res.body.moveID ?? "");
    const done = await waitStep(B.base, moveID, (m) => m.step === "done" || m.step === "failed", 40_000);
    const loc = String((engC.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    const note = (engB.synthetics.get(sid) ?? []).join("\n");
    check(
      "unencrypted link: .env is not sent and is listed as not transferred; normal files still move",
      done?.step === "done" && loc.startsWith(C.home) && readFileSync(join(loc, "public.txt"), "utf8") === "public file\n" && !existsSync(join(loc, ".env")) && note.includes(".env") && note.includes("needs an encrypted link"),
      `step=${done?.step} err=${done?.error ?? ""} loc=${loc} note=${note.slice(0, 220)}`,
    );
    // Committed .env history over an unencrypted link is a plain refusal with reason "refused".
    const sidRef = "ses_move_unencrypted_history_refused";
    const repoRef = join(B.home, "work", "committed-env-history");
    initRepo(repoRef, "https://example.test/org/committed-env.git");
    writeFileSync(join(repoRef, ".env"), "COMMITTED=made-up\n");
    writeFileSync(join(repoRef, "readme.txt"), "readme\n");
    commitAll(repoRef, "base with env");
    engB.createSession(sidRef, repoRef);
    const refStart = await startMove(B.base, { sessionID: sidRef, to: idC, by: "user" });
    const refID = String(refStart.body.moveID ?? "");
    const refDone = await waitStep(B.base, refID, (m) => m.step === "done" || m.step === "failed", 20_000);
    const refMarkB = (await movedMarks(B.base))[sidRef];
    const refDestDir = join(C.home, "work", "committed-env-history");
    check(
      "unencrypted link: committed .env history refusal has reason refused and creates nothing",
      refStart.status === 200 &&
        refDone?.step === "failed" &&
        refDone.reason === "refused" &&
        typeof refDone.error === "string" &&
        refDone.error.includes("unencrypted link cannot carry repository history containing sensitive paths: .env") &&
        refMarkB === undefined &&
        !engC.hasSession(sidRef) &&
        !existsSync(refDestDir),
      JSON.stringify({ step: refDone?.step, reason: refDone?.reason, err: refDone?.error, mark: refMarkB, dest: existsSync(refDestDir) }),
    );
    // machine_get_files from C to B over the same relayed (unencrypted) link.
    const mod: { exports: { setup: (api: unknown) => Promise<void> } } = { exports: { setup: async () => undefined } };
    const req = createRequire(import.meta.url);
    new Function("require", "module", "exports", MACHINE_ENGINE_PLUGIN_SOURCE)(req, mod, mod.exports);
    const tools: Array<{ name: string; execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown>> }> = [];
    const prevState = process.env.XDG_STATE_HOME;
    const prevBridge = process.env.WEBUI_MOVE_AGENT_BRIDGE;
    process.env.XDG_STATE_HOME = C.env.XDG_STATE_HOME!;
    process.env.WEBUI_MOVE_AGENT_BRIDGE = join(C.env.XDG_STATE_HOME!, "opencode-webui", `move-agent.sandbox-${C.port}.json`);
    await mod.exports.setup({ tool: { transform: async (fn: (t: { add: (tool: unknown) => void }) => void) => fn({ add: (tool: unknown) => tools.push(tool as (typeof tools)[number]) }) } });
    const out = await tools
      .find((t) => t.name === "machine_get_files")!
      .execute({ from: idB, paths: [join(dirB, "public.txt"), join(dirB, ".env")], destination: "fetched-unenc" }, { sessionID: sid });
    const destDirC = String((engC.sessions.get(sid)?.info.location as Record<string, unknown> | undefined)?.directory ?? "");
    check(
      "machine_get_files over unencrypted link: .env skipped and reported, normal file copied",
      String(out.output ?? "").startsWith("Copied") &&
        readFileSync(join(destDirC, "fetched-unenc", "public.txt"), "utf8") === "public file\n" &&
        !existsSync(join(destDirC, "fetched-unenc", ".env")) &&
        String(out.output ?? "").includes(".env") &&
        String(out.output ?? "").includes("encrypted"),
      String(out.output ?? "").slice(0, 220),
    );
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    if (prevBridge === undefined) delete process.env.WEBUI_MOVE_AGENT_BRIDGE;
    else process.env.WEBUI_MOVE_AGENT_BRIDGE = prevBridge;
  }
}

function pathExistsDir(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

try {
  await run();
} catch (err) {
  failed++;
  let detail = "";
  if (err instanceof Error) detail = err.stack?.trim() || err.message || err.name || String(err);
  else if (typeof err === "string") detail = err || "(empty string thrown)";
  else {
    try {
      detail = JSON.stringify(err) ?? String(err);
    } catch {
      detail = String(err);
    }
  }
  const msg = `FAIL setup/fatal — ${detail || "(no error details)"}`;
  failures.push(msg);
  console.log(msg);
} finally {
  for (const s of sseReaders) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  for (const name of [...proxies.keys()]) await stopProxy(name);
  for (const eng of enginesList) eng.stop();
  try {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(join(EVIDENCE_DIR, "move-check-last.txt"), `passed=${passed} failed=${failed}\n${failures.join("\n")}\n`);
  } catch {
    /* ignore */
  }
  try {
    rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nmove-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
