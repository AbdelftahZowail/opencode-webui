/**
 * status — proxy stratum.
 *
 * Stores the latest milestones/long-task declaration per session, exposes it
 * to every browser, and ticks long-running work: a declared probe (file or
 * command) is run headlessly and parsed for a percentage; without one, a
 * short synthetic check-in prompt is sent on the configured interval. Checks
 * are skipped while the session is busy, never prompt while a permission or
 * form/question is pending, stop when work ends or the user sends a message,
 * and back off to 15 minutes after three checks without change.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

interface Milestone {
  title: string;
  percent: number;
  current?: string;
  state?: string;
}

type ProbeApproval = "approved" | "denied";

interface LongTask {
  label: string;
  probe?: string;
  declaredAt: number;
  lastCheckAt: number;
  nextCheckAt: number;
  unchangedChecks: number;
  lastFingerprint?: string;
  probePercent?: number;
  probeAt?: number;
  lastCheckKind?: "probe" | "prompt";
  checksStopped?: "unchanged" | "expired" | "archived";
  checksStoppedAt?: number;
}

interface StatusRecord {
  sessionID: string;
  milestones: Milestone[];
  longTask: LongTask | null;
  updatedAt: number;
  /** User decisions for exact shell probe commands, keyed by command text. */
  probeApprovals?: Record<string, ProbeApproval>;
}

interface Config {
  enabled: boolean;
  intervalMinutes: number;
}

interface State {
  statuses: Record<string, StatusRecord>;
  config: Config;
  /** Last time the engine-half plugin reached this proxy bridge. */
  engineCallAt?: number;
}

const DEFAULT_CONFIG: Config = { enabled: true, intervalMinutes: 5 };
const MIN_INTERVAL_MIN = 0.01;
const MAX_INTERVAL_MIN = 1440;
const BACKOFF_MS = 15 * 60_000;
const RESULT_SCHEMA_TIMEOUT_MS = 5_000;
const MAX_PROBE_FILE_BYTES = 1024 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const MAX_UNCHANGED_CHECKS = 8;
const MAX_LONG_TASK_MS = 24 * 60 * 60_000;

type ParsedProbe = { kind: "file"; path: string } | { kind: "cmd"; command: string };

/** Only explicit prefixes select behavior; an unprefixed probe is a file path. */
function parseProbe(probe: string | undefined): ParsedProbe | null {
  if (typeof probe !== "string") return null;
  const raw = probe.trim();
  if (!raw) return null;
  if (raw.startsWith("cmd:")) {
    const command = raw.slice(4).trim();
    return command ? { kind: "cmd", command } : null;
  }
  if (raw.startsWith("file:")) {
    const file = raw.slice(5).trim();
    return file ? { kind: "file", path: file } : null;
  }
  return { kind: "file", path: raw };
}

function probeApprovalFor(rec: StatusRecord | undefined, probe: string | undefined): ProbeApproval | undefined {
  const parsed = parseProbe(probe);
  if (!parsed || parsed.kind !== "cmd") return undefined;
  return rec?.probeApprovals?.[parsed.command];
}

function xdgPath(value: string | undefined, fallback: string): string {
  return typeof value === "string" && value.length > 0 && isAbsolute(value) ? value : fallback;
}

function stateRoot(): string {
  const base = xdgPath(process.env.XDG_STATE_HOME, join(homedir(), ".local", "state"));
  return join(base, "opencode-webui", "status");
}
function stateFile(): string {
  return join(stateRoot(), "state.json");
}
function bridgeFileName(): string {
  return process.env.WEBUI_SANDBOX === "1" ? "bridge.sandbox.json" : "bridge.json";
}
function bridgeFile(): string {
  return join(stateRoot(), bridgeFileName());
}
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

function writeAtomic(file: string, content: string): void {
  ensureDir(stateRoot());
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

function normalizeConfig(raw: unknown): Config {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_CONFIG };
  const r = raw as Record<string, unknown>;
  const enabled = typeof r.enabled === "boolean" ? r.enabled : DEFAULT_CONFIG.enabled;
  let intervalMinutes = DEFAULT_CONFIG.intervalMinutes;
  if (typeof r.intervalMinutes === "number" && Number.isFinite(r.intervalMinutes) && r.intervalMinutes > 0) {
    intervalMinutes = Math.min(MAX_INTERVAL_MIN, Math.max(MIN_INTERVAL_MIN, r.intervalMinutes));
  }
  return { enabled, intervalMinutes };
}

function loadState(): State {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), "utf8")) as {
      statuses?: unknown;
      config?: unknown;
      engineCallAt?: unknown;
    };
    const statuses: Record<string, StatusRecord> = {};
    if (parsed.statuses && typeof parsed.statuses === "object") {
      for (const [id, rec] of Object.entries(parsed.statuses as Record<string, StatusRecord>)) {
        if (rec && typeof rec === "object" && typeof rec.sessionID === "string") statuses[id] = rec;
      }
    }
    const engineCallAt =
      typeof parsed.engineCallAt === "number" && Number.isFinite(parsed.engineCallAt)
        ? parsed.engineCallAt
        : undefined;
    return {
      statuses,
      config: normalizeConfig(parsed.config),
      ...(engineCallAt !== undefined ? { engineCallAt } : {}),
    };
  } catch {
    return { statuses: {}, config: { ...DEFAULT_CONFIG } };
  }
}

function saveState(state: State): void {
  writeAtomic(stateFile(), JSON.stringify(state));
}

/** Record that the engine half reached the bridge (throttled to limit writes). */
function markEngineCall(): void {
  const state = loadState();
  const now = Date.now();
  if (state.engineCallAt !== undefined && now - state.engineCallAt < 60_000) return;
  state.engineCallAt = now;
  saveState(state);
}

function intervalMs(cfg: Config): number {
  return Math.max(MIN_INTERVAL_MIN, cfg.intervalMinutes) * 60_000;
}

function milestoneFingerprint(milestones: Milestone[], probePercent?: number): string {
  const parts = milestones.map((m) => `${m.title}|${m.percent}|${m.current ?? ""}|${m.state ?? ""}`);
  parts.push(`probe:${probePercent === undefined ? "" : probePercent}`);
  return parts.join(";");
}

function sanitizeString(value: unknown, max = 500): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function sanitizeMilestones(raw: unknown): Milestone[] {
  if (!Array.isArray(raw)) return [];
  const out: Milestone[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const title = sanitizeString(m.title, 500);
    if (!title) continue;
    const milestone: Milestone = {
      title,
      percent:
        typeof m.percent === "number" && Number.isFinite(m.percent)
          ? Math.max(0, Math.min(100, m.percent))
          : 0,
    };
    const current = sanitizeString(m.current, 500);
    if (current) milestone.current = current;
    const state = sanitizeString(m.state, 30).toLowerCase();
    if (state) milestone.state = state;
    out.push(milestone);
    if (out.length >= 200) break;
  }
  return out;
}

const DONE_STATES = new Set(["done", "complete", "completed", "finished", "cancelled", "canceled", "skipped"]);

function allDone(milestones: Milestone[]): boolean {
  return milestones.length > 0 && milestones.every((m) => DONE_STATES.has((m.state ?? "").toLowerCase()));
}

function publicStatus(rec: StatusRecord): Record<string, unknown> {
  const lt = rec.longTask;
  const parsedProbe = parseProbe(lt?.probe);
  const probeCommand = parsedProbe?.kind === "cmd" ? parsedProbe.command : undefined;
  const probeApproval = probeCommand ? (rec.probeApprovals?.[probeCommand] ?? "pending") : undefined;
  return {
    sessionID: rec.sessionID,
    milestones: rec.milestones,
    longTask: lt
      ? {
          label: lt.label,
          probe: lt.probe,
          probeCommand,
          probeApproval,
          declaredAt: lt.declaredAt,
          lastCheckAt: lt.lastCheckAt,
          nextCheckAt: lt.nextCheckAt,
          unchangedChecks: lt.unchangedChecks,
          probePercent: lt.probePercent,
          probeAt: lt.probeAt,
          lastCheckKind: lt.lastCheckKind,
          checksStopped: lt.checksStopped,
          checksStoppedAt: lt.checksStoppedAt,
        }
      : null,
    updatedAt: rec.updatedAt,
  };
}

function engineServiceInfo(): { url: string; password?: string } | null {
  try {
    const stateBase = xdgPath(process.env.XDG_STATE_HOME, join(homedir(), ".local", "state"));
    const parsed = JSON.parse(readFileSync(join(stateBase, "opencode", "service.json"), "utf8")) as {
      url?: unknown;
      password?: unknown;
    };
    if (typeof parsed.url === "string" && parsed.url) {
      return { url: parsed.url.replace(/\/+$/, ""), password: typeof parsed.password === "string" ? parsed.password : undefined };
    }
  } catch {
    /* fall through */
  }
  return null;
}

async function engineFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const envUrl = process.env.WEBUI_ENGINE_URL;
  const envPassword = process.env.WEBUI_ENGINE_PASSWORD;
  const info = engineServiceInfo();
  const base = envUrl ? envUrl.replace(/\/+$/, "") : info?.url;
  if (!base) throw new Error("engine undiscoverable");
  const headers = new Headers(init.headers);
  const password = envPassword && envPassword !== "" ? envPassword : !envUrl ? info?.password : undefined;
  if (password) headers.set("authorization", "Basic " + Buffer.from(`opencode:${password}`).toString("base64"));
  return fetch(`${base}${path.startsWith("/") ? path : `/${path}`}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
}

function parsePercent(text: string): number | undefined {
  const m = text.match(/(-?\d+(?:\.\d+)?)\s*%/);
  if (m && m[1] !== undefined) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
  }
  const named = text.match(/(?:progress|percent)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
  if (named && named[1] !== undefined) {
    const n = Number(named[1]);
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, n));
  }
  return undefined;
}

async function sessionDirectory(sessionID: string): Promise<string> {
  try {
    const res = await engineFetch(`/api/session/${encodeURIComponent(sessionID)}`);
    if (res.ok) {
      const body = (await res.json()) as { data?: { location?: { directory?: unknown } } };
      const dir = body?.data?.location?.directory;
      if (typeof dir === "string" && dir) return dir;
    }
  } catch {
    /* fall back */
  }
  return process.cwd();
}

async function runCommand(command: string, cwd: string): Promise<string> {
  const proc = Bun.spawn(["sh", "-c", command], {
    cwd: existsSync(cwd) ? cwd : undefined,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    // A new process group lets timeout/output-cap kill the shell AND its children.
    detached: true,
  });
  const pid = proc.pid;
  let stopped = false;
  const stopGroup = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* group already gone */
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      /* exited meanwhile */
    }
  };
  const timer = setTimeout(stopGroup, RESULT_SCHEMA_TIMEOUT_MS);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    const reader = proc.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = MAX_COMMAND_OUTPUT_BYTES - bytes;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          bytes += remaining;
        }
        stopGroup();
        try {
          await reader.cancel();
        } catch {
          /* stream closed by kill */
        }
        break;
      }
      chunks.push(Buffer.from(value));
      bytes += value.byteLength;
    }
  } catch {
    /* killed/closed stream */
  }
  if (stopped) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* group already gone */
    }
  }
  await proc.exited.catch(() => undefined);
  clearTimeout(timer);
  return Buffer.concat(chunks).toString("utf8");
}

function readProbeFile(resolved: string): number | undefined {
  try {
    const st = statSync(resolved);
    if (!st.isFile() || st.size > MAX_PROBE_FILE_BYTES) return undefined;
    return parsePercent(readFileSync(resolved, "utf8"));
  } catch {
    return undefined;
  }
}

async function runProbe(rec: StatusRecord, lt: LongTask): Promise<number | undefined> {
  const parsed = parseProbe(lt.probe);
  if (!parsed) return undefined;
  const dir = await sessionDirectory(rec.sessionID);
  if (parsed.kind === "cmd") {
    if (probeApprovalFor(rec, lt.probe) !== "approved") return undefined;
    return parsePercent(await runCommand(parsed.command, dir));
  }
  const resolved = isAbsolute(parsed.path) ? parsed.path : join(dir, parsed.path);
  return readProbeFile(resolved);
}

const CHECK_PROMPT =
  "Status check: report current progress in one line using status_update (milestones with percent/current/state, and long_task if the long work is still running).";

async function sendCheckPrompt(rec: StatusRecord): Promise<boolean> {
  try {
    const res = await engineFetch(`/api/session/${encodeURIComponent(rec.sessionID)}/synthetic`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: CHECK_PROMPT, description: "status probe", resume: true }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function pendingRequests(sessionID: string): Promise<{ waiting: boolean; known: boolean }> {
  let waiting = false;
  let known = true;
  const enc = encodeURIComponent(sessionID);
  try {
    const [perm, form] = await Promise.all([
      engineFetch(`/api/session/${enc}/permission`),
      engineFetch(`/api/session/${enc}/form`),
    ]);
    if (perm.ok) {
      const body = (await perm.json()) as { data?: unknown };
      if (Array.isArray(body.data) && body.data.length > 0) waiting = true;
    } else if (perm.status !== 404) {
      known = false;
    }
    if (form.ok) {
      const body = (await form.json()) as { data?: unknown };
      if (Array.isArray(body.data) && body.data.length > 0) waiting = true;
    } else if (form.status !== 404) {
      known = false;
    }
  } catch {
    known = false;
  }
  return { waiting, known };
}

function applyReschedule(sessionID: string, declaredAt: number, nextAt: number): void {
  const state = loadState();
  const rec = state.statuses[sessionID];
  if (!rec?.longTask || rec.longTask.declaredAt !== declaredAt) return;
  rec.longTask.nextCheckAt = nextAt;
  saveState(state);
}

function applyCheck(lt: LongTask, milestones: Milestone[], now: number, baseMs: number, kind: "probe" | "prompt"): void {
  const fp = milestoneFingerprint(milestones, lt.probePercent);
  if (lt.lastFingerprint === fp) lt.unchangedChecks = (lt.unchangedChecks ?? 0) + 1;
  else {
    lt.lastFingerprint = fp;
    lt.unchangedChecks = 0;
  }
  lt.lastCheckAt = now;
  lt.lastCheckKind = kind;
  if (lt.unchangedChecks >= MAX_UNCHANGED_CHECKS) {
    lt.checksStopped = "unchanged";
    lt.checksStoppedAt = now;
    lt.nextCheckAt = now + BACKOFF_MS;
    return;
  }
  lt.nextCheckAt = now + (lt.unchangedChecks >= 3 ? BACKOFF_MS : baseMs);
}

function stopChecks(sessionID: string, declaredAt: number | undefined, reason: "unchanged" | "expired" | "archived"): void {
  const state = loadState();
  const rec = state.statuses[sessionID];
  const lt = rec?.longTask;
  if (!rec || !lt || lt.checksStopped) return;
  if (declaredAt !== undefined && lt.declaredAt !== declaredAt) return;
  const now = Date.now();
  lt.checksStopped = reason;
  lt.checksStoppedAt = now;
  rec.updatedAt = now;
  saveState(state);
}

async function tick(): Promise<void> {
  const initial = loadState();
  const cfg = initial.config;
  if (!cfg.enabled) return;
  const now = Date.now();
  let expired = false;
  for (const rec of Object.values(initial.statuses)) {
    const lt = rec.longTask;
    if (!lt || lt.checksStopped) continue;
    if (now - lt.declaredAt >= MAX_LONG_TASK_MS) {
      lt.checksStopped = "expired";
      lt.checksStoppedAt = now;
      rec.updatedAt = now;
      expired = true;
    }
  }
  if (expired) saveState(initial);
  const due = Object.values(initial.statuses).filter(
    (r) => r.longTask !== null && !r.longTask.checksStopped && now >= r.longTask.nextCheckAt,
  );
  if (due.length === 0) return;

  let active: Record<string, unknown> | null = null;
  try {
    const res = await engineFetch("/api/session/active");
    if (!res.ok) return;
    const body = (await res.json()) as { data?: Record<string, unknown> };
    active = body.data ?? {};
  } catch {
    return;
  }

  for (const snapshot of due) {
    const snapshotTask = snapshot.longTask;
    if (!snapshotTask) continue;
    const sessionID = snapshot.sessionID;
    const before = loadState().statuses[sessionID];
    if (!before?.longTask) continue;
    if (before.longTask.checksStopped) continue;
    if (Date.now() >= before.longTask.declaredAt + MAX_LONG_TASK_MS) {
      stopChecks(sessionID, snapshotTask.declaredAt, "expired");
      continue;
    }
    if (Date.now() < before.longTask.nextCheckAt) continue;
    if (before.longTask.declaredAt !== snapshotTask.declaredAt) continue;

    const checks = await pendingRequests(sessionID);
    // Re-load after the await and re-check the task before acting on it: the
    // user may have cleared, changed or stopped the task while we waited.
    const freshState = loadState();
    const current = freshState.statuses[sessionID];
    const currentTask = current?.longTask;
    if (!current || !currentTask) continue;
    if (currentTask.checksStopped) continue;
    if (currentTask.declaredAt !== snapshotTask.declaredAt) continue;
    if (Date.now() >= currentTask.declaredAt + MAX_LONG_TASK_MS) {
      stopChecks(sessionID, snapshotTask.declaredAt, "expired");
      continue;
    }
    if (Date.now() < currentTask.nextCheckAt) continue;
    const effectiveBaseMs = intervalMs(freshState.config);

    const busy = Object.prototype.hasOwnProperty.call(active ?? {}, sessionID);
    if (busy && !checks.waiting) {
      applyReschedule(sessionID, snapshotTask.declaredAt, Date.now() + Math.min(effectiveBaseMs, 15_000));
      continue;
    }

    const parsedProbe = parseProbe(currentTask.probe);
    const probeRunnable =
      parsedProbe !== null &&
      (parsedProbe.kind === "file" || probeApprovalFor(current, currentTask.probe) === "approved");
    if (probeRunnable) {
      const percent = await runProbe(current, currentTask);
      const fresh = loadState();
      const rec = fresh.statuses[sessionID];
      const lt = rec?.longTask;
      if (!rec || !lt || lt.declaredAt !== snapshotTask.declaredAt || lt.checksStopped) continue;
      if (typeof percent === "number") {
        lt.probePercent = percent;
        lt.probeAt = Date.now();
      }
      applyCheck(lt, rec.milestones, Date.now(), intervalMs(fresh.config), "probe");
      rec.updatedAt = Date.now();
      saveState(fresh);
      continue;
    }

    if (checks.waiting || !checks.known) {
      applyReschedule(sessionID, snapshotTask.declaredAt, Date.now() + Math.min(effectiveBaseMs, 30_000));
      continue;
    }

    const sent = await sendCheckPrompt(current);
    if (!sent) {
      applyReschedule(sessionID, snapshotTask.declaredAt, Date.now() + Math.min(effectiveBaseMs, 30_000));
      continue;
    }
    const fresh = loadState();
    const rec = fresh.statuses[sessionID];
    const lt = rec?.longTask;
    if (!rec || !lt || lt.declaredAt !== snapshotTask.declaredAt || lt.checksStopped) continue;
    applyCheck(lt, rec.milestones, Date.now(), intervalMs(fresh.config), "prompt");
    rec.updatedAt = Date.now();
    saveState(fresh);
  }
}

// ---------------------------------------------------------------------------
// Loopback bridge
// ---------------------------------------------------------------------------

const BRIDGE_TOKEN = randomBytes(32).toString("hex");

function tokenMatches(req: Request): boolean {
  const header = req.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : (req.headers.get("x-status-token") ?? "").trim();
  if (!supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(BRIDGE_TOKEN);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await req.text();
    if (text.length > 1_000_000) return null;
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* invalid */
  }
  return null;
}

async function handleBridge(req: Request, url: URL): Promise<Response> {
  if (!tokenMatches(req)) return Response.json({ error: "forbidden" }, { status: 403 });
  markEngineCall();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "POST" && path === "/update") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const sessionID = sanitizeString(body.sessionID, 200);
    if (!sessionID) return Response.json({ error: "sessionID required" }, { status: 400 });
    const milestones = sanitizeMilestones(body.milestones);
    const state = loadState();
    const now = Date.now();
    const cfg = state.config;
    const existing = state.statuses[sessionID];
    let longTask: LongTask | null = null;
    let cleared = false;

    const incoming = body.long_task && typeof body.long_task === "object" ? (body.long_task as Record<string, unknown>) : null;
    const label = incoming ? sanitizeString(incoming.label, 300) : "";
    const probe = incoming ? sanitizeString(incoming.probe, 1000) || undefined : undefined;
    if (incoming && label) {
      const prev = existing?.longTask;
      if (prev && prev.label === label && (prev.probe ?? "") === (probe ?? "") && !allDone(milestones)) {
        longTask = { ...prev, label, probe };
      } else if (!allDone(milestones)) {
        longTask = {
          label,
          probe,
          declaredAt: now,
          lastCheckAt: now,
          nextCheckAt: now + intervalMs(cfg),
          unchangedChecks: 0,
          lastFingerprint: milestoneFingerprint(milestones, undefined),
        };
      }
    }
    if (allDone(milestones)) {
      longTask = null;
      if (existing?.longTask) cleared = true;
    } else if (!incoming && existing?.longTask) {
      cleared = true;
    }
    state.statuses[sessionID] = {
      sessionID,
      milestones,
      longTask,
      updatedAt: now,
      ...(existing?.probeApprovals ? { probeApprovals: existing.probeApprovals } : {}),
    };
    saveState(state);
    return Response.json({ ok: true, cleared, status: publicStatus(state.statuses[sessionID]!) });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}

let bridgeServer: ReturnType<typeof Bun.serve> | null = null;
let bridgeUrl = "";

function ensureBridge(): void {
  if (!bridgeServer || !bridgeUrl) return;
  const file = bridgeFile();
  try {
    const current = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
    if (
      typeof current?.pid === "number" &&
      current.pid !== process.pid &&
      pidAlive(current.pid)
    ) {
      // Another live instance of the same kind owns this file; leave it alone.
      return;
    }
  } catch {
    /* missing or invalid — rewrite our own */
  }
  try {
    writeAtomic(file, JSON.stringify({ url: bridgeUrl, token: BRIDGE_TOKEN, pid: process.pid }));
  } catch (err) {
    console.error(`[status] bridge file write failed:`, err instanceof Error ? err.message : err);
  }
}

function startBridge(): void {
  ensureDir(stateRoot());
  try {
    bridgeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        try {
          return await handleBridge(req, new URL(req.url));
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message.slice(0, 200) : "bridge error" }, { status: 500 });
        }
      },
    });
    const port = Number(bridgeServer.port);
    bridgeUrl = `http://127.0.0.1:${port}`;
    ensureBridge();
  } catch (err) {
    console.error(`[status] loopback bridge failed to start:`, err instanceof Error ? err.message : err);
  }
}

function stopBridge(): void {
  try {
    bridgeServer?.stop(true);
  } catch {
    /* already stopped */
  }
  bridgeServer = null;
  try {
    const current = JSON.parse(readFileSync(bridgeFile(), "utf8")) as { token?: unknown };
    if (current?.token === BRIDGE_TOKEN) unlinkSync(bridgeFile());
  } catch {
    /* already gone or replaced */
  }
}

startBridge();

// ---------------------------------------------------------------------------
// Browser routes
// ---------------------------------------------------------------------------

async function handleBrowser(req: Request, url: URL): Promise<Response> {
  const suffix = url.pathname.split("/").filter(Boolean).slice(4).join("/");

  if (req.method === "GET" && suffix === "statuses") {
    const state = loadState();
    const statuses = Object.values(state.statuses)
      .filter((r) => r.milestones.length > 0 || r.longTask)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(publicStatus);
    return Response.json({
      data: {
        statuses,
        config: state.config,
        now: Date.now(),
        engine: {
          connected: state.engineCallAt !== undefined,
          lastCallAt: state.engineCallAt ?? null,
        },
      },
    });
  }

  if (req.method === "POST" && suffix === "config") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const state = loadState();
    const next = { ...state.config };
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") return Response.json({ error: "enabled must be boolean" }, { status: 400 });
      next.enabled = body.enabled;
    }
    let intervalChanged = false;
    if (body.intervalMinutes !== undefined) {
      if (
        typeof body.intervalMinutes !== "number" ||
        !Number.isFinite(body.intervalMinutes) ||
        body.intervalMinutes < MIN_INTERVAL_MIN ||
        body.intervalMinutes > MAX_INTERVAL_MIN
      ) {
        return Response.json({ error: "intervalMinutes out of range" }, { status: 400 });
      }
      intervalChanged = next.intervalMinutes !== body.intervalMinutes;
      next.intervalMinutes = body.intervalMinutes;
    }
    state.config = next;
    if (intervalChanged) {
      const baseMs = intervalMs(next);
      for (const rec of Object.values(state.statuses)) {
        if (!rec.longTask) continue;
        rec.longTask.nextCheckAt = rec.longTask.lastCheckAt + baseMs;
      }
    } else if (body.enabled === true) {
      const now = Date.now();
      for (const rec of Object.values(state.statuses)) {
        if (rec.longTask && rec.longTask.nextCheckAt > now + intervalMs(next)) {
          rec.longTask.nextCheckAt = now + intervalMs(next);
        }
      }
    }
    saveState(state);
    return Response.json({ ok: true, config: state.config });
  }

  if (req.method === "POST" && suffix === "approval") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const sessionID = sanitizeString(body.sessionID, 200);
    const command = sanitizeString(body.command, 1000);
    if (!sessionID || !command) return Response.json({ error: "sessionID and command required" }, { status: 400 });
    if (typeof body.allow !== "boolean") return Response.json({ error: "allow must be boolean" }, { status: 400 });
    const state = loadState();
    const rec = state.statuses[sessionID];
    const parsed = rec?.longTask ? parseProbe(rec.longTask.probe) : null;
    if (!rec || !rec.longTask || !parsed || parsed.kind !== "cmd" || parsed.command !== command) {
      return Response.json({ error: "command does not match the declared probe" }, { status: 409 });
    }
    const now = Date.now();
    rec.probeApprovals ??= {};
    rec.probeApprovals[command] = body.allow ? "approved" : "denied";
    if (body.allow) rec.longTask.nextCheckAt = now;
    rec.updatedAt = now;
    saveState(state);
    return Response.json({ ok: true, status: publicStatus(rec) });
  }

  if (req.method === "POST" && suffix === "resume") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const sessionID = sanitizeString(body.sessionID, 200);
    if (!sessionID) return Response.json({ error: "sessionID required" }, { status: 400 });
    const state = loadState();
    const rec = state.statuses[sessionID];
    const lt = rec?.longTask;
    if (!rec || !lt) return Response.json({ error: "no long task for session" }, { status: 404 });
    const now = Date.now();
    lt.checksStopped = undefined;
    lt.checksStoppedAt = undefined;
    lt.declaredAt = now;
    lt.lastCheckAt = now;
    lt.nextCheckAt = now + intervalMs(state.config);
    lt.unchangedChecks = 0;
    lt.lastFingerprint = milestoneFingerprint(rec.milestones, lt.probePercent);
    rec.updatedAt = now;
    saveState(state);
    return Response.json({ ok: true, status: publicStatus(rec) });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

export default {
  routes: [
    { method: "GET", path: "health", handler: () => Response.json({ ok: true, id: "status" }) },
    { method: "GET", path: "statuses", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "config", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "approval", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "resume", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
  ],
  onEvent: (evt: { type?: string; data?: unknown }) => {
    const data = (evt.data ?? {}) as Record<string, unknown>;
    if (evt.type === "session.updated" || evt.type === "session.archived") {
      const info =
        data.info && typeof data.info === "object" && !Array.isArray(data.info)
          ? (data.info as Record<string, unknown>)
          : data;
      const time =
        info.time && typeof info.time === "object" && !Array.isArray(info.time)
          ? (info.time as Record<string, unknown>)
          : undefined;
      const archived = time?.archived ?? info.archived ?? data.archived;
      const sessionID =
        typeof data.sessionID === "string"
          ? data.sessionID
          : typeof info.id === "string"
            ? info.id
            : "";
      if (
        sessionID &&
        archived !== undefined &&
        archived !== null &&
        archived !== false &&
        archived !== 0
      ) {
        stopChecks(sessionID, undefined, "archived");
      }
      return;
    }
    if (evt.type === "session.deleted") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
      if (!sessionID) return;
      const state = loadState();
      if (state.statuses[sessionID]) {
        delete state.statuses[sessionID];
        saveState(state);
      }
      return;
    }
    if (evt.type === "session.inbox.enqueued") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
      const item = data.item as { type?: unknown } | undefined;
      if (!sessionID || !item || item.type !== "user") return;
      const state = loadState();
      const rec = state.statuses[sessionID];
      if (rec?.longTask) {
        rec.longTask = null;
        rec.updatedAt = Date.now();
        saveState(state);
      }
    }
  },
  pollers: [
    {
      id: "bridge-recovery",
      intervalMs: 1_000,
      run: () => {
        ensureBridge();
      },
    },
    { id: "long-task-watch", intervalMs: 1_000, run: tick },
  ],
  dispose: () => {
    stopBridge();
  },
};
