/**
 * Per-machine approvals and autonomy for things agents do across machines:
 * pairing (invite/join), unpair, rename, running commands on another machine,
 * fetching files from one and moving a chat. The machine where the thing
 * happens decides with its own mode:
 *
 *   ask  - a logged-in browser must approve (default)
 *   full - agents do it without asking; the action is still listed
 *
 * The mode and the "always allow this kind from <machine>" rules are local to
 * this machine and are never shared with paired machines. Only a logged-in
 * browser can change the mode; the agent bridge and peer routes cannot.
 *
 * One durable store holds pending approvals, recent actions and remote shell
 * jobs / watches. Pending approvals expire after 10 minutes; an approved
 * action is executed once, and a crash while executing reloads as "unclear"
 * and is never run again.
 */

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { writeJsonAtomic } from "./moveState";

export const APPROVAL_TTL_MS = 10 * 60 * 1000;
export const MAX_OPEN_PER_CHAT = 10;
export const MAX_OPEN_TOTAL = 30;
export const UNCLEAR_ERROR =
  "unclear, please check whether the action was carried out; it was not run again";
export const MAX_INLINE_OUTPUT = 1024 * 1024;
const MAX_KEPT_RECORDS = 180;
const MAX_KEPT_JOBS = 80;
const MAX_KEPT_WATCHES = 80;

export const APPROVAL_KINDS = [
  "machine_invite",
  "machine_join",
  "machine_rename",
  "machine_unpair",
  "machine_introduce",
  "shell",
  "fetch_files",
  "move_chat",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const CONFIG_ACTIONS = ["machine_invite", "machine_join", "machine_rename", "machine_unpair"] as const;
export type ConfigAction = (typeof CONFIG_ACTIONS)[number];

export type ApprovalMode = "ask" | "full";

export interface ApprovalRule {
  id: string;
  kind: ApprovalKind;
  machineId: string;
  machineName: string;
  createdAt: number;
}

export interface ApprovalRecord {
  id: string;
  kind: ApprovalKind;
  summary: string;
  detail?: string;
  command?: string;
  workdir?: string;
  paths?: string[];
  destination?: string;
  instruction?: string;
  params: Record<string, string>;
  requesterMachineId: string;
  requesterMachineName: string;
  sessionID: string;
  chatTitle: string;
  chatMachineId: string;
  chatMachineName: string;
  requestId?: string;
  status: "pending" | "approved" | "denied" | "expired" | "unclear";
  executing?: boolean;
  ok?: boolean;
  output?: string;
  error?: string;
  data?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
}

export interface ApprovalPublic {
  id: string;
  kind: ApprovalKind;
  kindLabel: string;
  summary: string;
  detail?: string;
  command?: string;
  workdir?: string;
  paths?: string[];
  destination?: string;
  instruction?: string;
  requesterMachineId: string;
  requesterMachineName: string;
  decidingMachineId: string;
  decidingMachineName: string;
  sessionID: string;
  chatTitle: string;
  chatMachineId: string;
  chatMachineName: string;
  status: ApprovalRecord["status"];
  executing?: boolean;
  ok?: boolean;
  error?: string;
  output?: string;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
}

export interface ShellJobRecord {
  id: string;
  approvalId?: string;
  requestId?: string;
  requesterMachineId: string;
  sessionID: string;
  command: string;
  workdir: string;
  background: boolean;
  timeoutMs: number;
  status: "running" | "completed" | "error" | "cancelled";
  exitCode: number | null;
  signal?: string;
  killed?: string;
  output?: string;
  truncated?: boolean;
  fullOutputPath?: string;
  pid?: number;
  wallTimeSeconds?: number;
  startedAt: number;
  completedAt?: number;
}

export interface ShellWatchRecord {
  id: string;
  jobId: string;
  machineId: string;
  machineName: string;
  sessionID: string;
  requestId: string;
  command: string;
  createdAt: number;
  status: "watching" | "delivered" | "unknown";
  deliveredAt?: number;
}

interface ApprovalState {
  version: 2;
  mode: ApprovalMode;
  rules: ApprovalRule[];
  records: Record<string, ApprovalRecord>;
  jobs: Record<string, ShellJobRecord>;
  watches: Record<string, ShellWatchRecord>;
}

export interface ApprovalsDeps {
  stateFile: string;
  port: number;
  self: () => { id: string; name: string; home: string };
  emitEvent?: (event: { type: string; data?: unknown }) => void;
  configInvite: (req: Request, url: URL) => Response;
  configJoin: (invite: string) => Promise<Response>;
  configRename: (name: string) => Promise<Response>;
  configUnpair: (machine: string, params?: Record<string, string>) => Promise<Response>;
  configIntroduce?: (params: Record<string, string>) => Promise<Response>;
}

export interface ApprovalRequestInput {
  kind: ApprovalKind;
  summary: string;
  detail?: string;
  command?: string;
  workdir?: string;
  paths?: string[];
  destination?: string;
  instruction?: string;
  params?: Record<string, string>;
  requesterMachineId: string;
  requesterMachineName: string;
  sessionID: string;
  chatTitle: string;
  chatMachineId: string;
  chatMachineName: string;
  requestId?: string;
}

export type ApprovalOutcome =
  | { ok: true; output: string; data?: Record<string, unknown> }
  | { ok: false; error: string };

export interface ApprovalDecideResult {
  ok: boolean;
  status: number;
  error?: string;
  record?: ApprovalRecord;
}

export class ApprovalLimitError extends Error {
  readonly status = 429;
  readonly code = "approval_limit";
}

export function approvalKindLabel(kind: ApprovalKind): string {
  switch (kind) {
    case "machine_invite": return "Create a pairing invite";
    case "machine_join": return "Join a machine";
    case "machine_rename": return "Rename this machine";
    case "machine_unpair": return "Unpair a machine";
    case "machine_introduce": return "Accept an introduced machine";
    case "shell": return "Run a command";
    case "fetch_files": return "Fetch files";
    case "move_chat": return "Move a chat";
  }
}

export function approvalsPathFor(stateFile: string): string {
  const base = stateFile.split("/").pop() || "machines.json";
  return join(dirname(stateFile), base.replace(/^machines/, "approvals"));
}

function isKind(v: unknown): v is ApprovalKind {
  return typeof v === "string" && (APPROVAL_KINDS as readonly string[]).includes(v);
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function optStr(v: unknown, max: number): string | undefined {
  const s = str(v, max);
  return s ? s : undefined;
}

function loadState(path: string): { state: ApprovalState; changed: boolean } {
  let parsed: unknown = null;
  try {
    if (existsSync(path)) parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* corrupt — start fresh */
  }
  const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  let changed = false;
  const mode: ApprovalMode = root.mode === "full" ? "full" : "ask";
  const rules: ApprovalRule[] = [];
  if (Array.isArray(root.rules)) {
    for (const raw of root.rules) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.id !== "string" || !r.id || !isKind(r.kind)) continue;
      if (typeof r.machineId !== "string" || !r.machineId) continue;
      rules.push({
        id: r.id,
        kind: r.kind,
        machineId: r.machineId,
        machineName: typeof r.machineName === "string" ? r.machineName.slice(0, 100) : r.machineId,
        createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
      });
    }
  }
  const records: Record<string, ApprovalRecord> = {};
  const rawRecords = root.records && typeof root.records === "object" && !Array.isArray(root.records)
    ? (root.records as Record<string, unknown>)
    : {};
  for (const raw of Object.values(rawRecords)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id || !isKind(r.kind)) continue;
    let status: ApprovalRecord["status"] =
      r.status === "approved" || r.status === "denied" || r.status === "expired" || r.status === "unclear"
        ? r.status
        : "pending";
    let error = typeof r.error === "string" ? r.error : undefined;
    if (status === "approved" && r.executing === true) {
      status = "unclear";
      error = UNCLEAR_ERROR;
      changed = true;
    }
    const params: Record<string, string> = {};
    if (r.params && typeof r.params === "object" && !Array.isArray(r.params)) {
      for (const [k, v] of Object.entries(r.params as Record<string, unknown>)) {
        if (typeof v === "string") params[k] = v;
      }
    }
    records[r.id] = {
      id: r.id,
      kind: r.kind,
      summary: typeof r.summary === "string" ? r.summary : "",
      ...(optStr(r.detail, 2000) ? { detail: optStr(r.detail, 2000) } : {}),
      ...(typeof r.command === "string" ? { command: r.command.slice(0, 200 * 1024) } : {}),
      ...(optStr(r.workdir, 2000) ? { workdir: optStr(r.workdir, 2000) } : {}),
      ...(Array.isArray(r.paths) ? { paths: r.paths.filter((p): p is string => typeof p === "string").slice(0, 200) } : {}),
      ...(optStr(r.destination, 2000) ? { destination: optStr(r.destination, 2000) } : {}),
      ...(typeof r.instruction === "string" ? { instruction: r.instruction.slice(0, 4000) } : {}),
      params,
      requesterMachineId: typeof r.requesterMachineId === "string" ? r.requesterMachineId : "",
      requesterMachineName: typeof r.requesterMachineName === "string" ? r.requesterMachineName : "",
      sessionID: typeof r.sessionID === "string" ? r.sessionID : "",
      chatTitle: typeof r.chatTitle === "string" ? r.chatTitle : "",
      chatMachineId: typeof r.chatMachineId === "string" ? r.chatMachineId : "",
      chatMachineName: typeof r.chatMachineName === "string" ? r.chatMachineName : "",
      ...(optStr(r.requestId, 300) ? { requestId: optStr(r.requestId, 300) } : {}),
      status,
      ...(status !== "unclear" && r.executing === true ? { executing: true } : {}),
      ...(typeof r.ok === "boolean" ? { ok: r.ok } : {}),
      ...(typeof r.output === "string" ? { output: r.output.slice(0, 200_000) } : {}),
      ...(error ? { error: error.slice(0, 4000) } : {}),
      ...(r.data && typeof r.data === "object" && !Array.isArray(r.data) ? { data: r.data as Record<string, unknown> } : {}),
      createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
      expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : Date.now() + APPROVAL_TTL_MS,
      ...(typeof r.decidedAt === "number" ? { decidedAt: r.decidedAt } : {}),
    };
  }
  const jobs: Record<string, ShellJobRecord> = {};
  const rawJobs = root.jobs && typeof root.jobs === "object" && !Array.isArray(root.jobs)
    ? (root.jobs as Record<string, unknown>)
    : {};
  for (const raw of Object.values(rawJobs)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id) continue;
    let status: ShellJobRecord["status"] =
      r.status === "completed" || r.status === "error" || r.status === "cancelled" ? r.status : "running";
    let killed = typeof r.killed === "string" ? r.killed : undefined;
    let completedAt = typeof r.completedAt === "number" ? r.completedAt : undefined;
    if (status === "running") {
      status = "error";
      killed = "the machine's proxy restarted and lost the process; the outcome is unknown";
      completedAt = Date.now();
      changed = true;
    }
    jobs[r.id] = {
      id: r.id,
      ...(optStr(r.approvalId, 200) ? { approvalId: optStr(r.approvalId, 200) } : {}),
      ...(optStr(r.requestId, 300) ? { requestId: optStr(r.requestId, 300) } : {}),
      requesterMachineId: typeof r.requesterMachineId === "string" ? r.requesterMachineId : "",
      sessionID: typeof r.sessionID === "string" ? r.sessionID : "",
      command: typeof r.command === "string" ? r.command.slice(0, 200 * 1024) : "",
      workdir: typeof r.workdir === "string" ? r.workdir : "",
      background: r.background === true,
      timeoutMs: typeof r.timeoutMs === "number" ? r.timeoutMs : 0,
      status,
      exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
      ...(typeof r.signal === "string" ? { signal: r.signal } : {}),
      ...(killed ? { killed } : {}),
      ...(typeof r.output === "string" ? { output: r.output.slice(0, MAX_INLINE_OUTPUT + 1000) } : {}),
      ...(r.truncated === true ? { truncated: true } : {}),
      ...(optStr(r.fullOutputPath, 2000) ? { fullOutputPath: optStr(r.fullOutputPath, 2000) } : {}),
      ...(typeof r.pid === "number" ? { pid: r.pid } : {}),
      ...(typeof r.wallTimeSeconds === "number" ? { wallTimeSeconds: r.wallTimeSeconds } : {}),
      startedAt: typeof r.startedAt === "number" ? r.startedAt : Date.now(),
      ...(completedAt ? { completedAt } : {}),
    };
  }
  const watches: Record<string, ShellWatchRecord> = {};
  const rawWatches = root.watches && typeof root.watches === "object" && !Array.isArray(root.watches)
    ? (root.watches as Record<string, unknown>)
    : {};
  for (const raw of Object.values(rawWatches)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id) continue;
    if (typeof r.jobId !== "string" || typeof r.machineId !== "string") continue;
    if (typeof r.sessionID !== "string") continue;
    watches[r.id] = {
      id: r.id,
      jobId: r.jobId,
      machineId: r.machineId,
      machineName: typeof r.machineName === "string" ? r.machineName : r.machineId,
      sessionID: r.sessionID,
      requestId: typeof r.requestId === "string" ? r.requestId : "",
      command: typeof r.command === "string" ? r.command.slice(0, 200 * 1024) : "",
      createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
      status: r.status === "delivered" || r.status === "unknown" ? r.status : "watching",
      ...(typeof r.deliveredAt === "number" ? { deliveredAt: r.deliveredAt } : {}),
    };
  }
  return { state: { version: 2, mode, rules, records, jobs, watches }, changed };
}

type Killable = { pid?: number; kill: (signal?: "SIGTERM" | "SIGKILL") => void };

/**
 * Stop a remote shell the way the local shell tool does: its whole process
 * group on POSIX (the shell was spawned detached as group leader), and its
 * process tree with taskkill on Windows. A shell that ignores SIGTERM is
 * SIGKILLed after 1.5 s.
 */
function killProcess(proc: Killable): void {
  const pid = typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : 0;
  if (process.platform === "win32") {
    if (pid > 0) {
      try {
        const taskkill = Bun.spawn(["taskkill", "/pid", String(pid), "/T", "/F"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        });
        taskkill.unref();
        return;
      } catch {
        /* fall through to proc.kill */
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      /* gone */
    }
    return;
  }
  const signalGroup = (signal: "SIGTERM" | "SIGKILL"): boolean => {
    if (pid > 0) {
      try {
        process.kill(-pid, signal);
        return true;
      } catch {
        /* not a group or already gone */
      }
    }
    return false;
  };
  if (!signalGroup("SIGTERM")) {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* gone */
    }
  }
  const timer = setTimeout(() => {
    if (!signalGroup("SIGKILL")) {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* gone */
      }
    }
  }, 1500);
  timer.unref?.();
}

/**
 * The environment for a remote shell command: inherited from the WebUI
 * process, but never WebUI's own configuration or secrets (password, engine
 * password, telemetry key, sandbox/bridge state, ...).
 */
export function remoteShellEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== "string") continue;
    if (k.startsWith("WEBUI_")) continue;
    env[k] = v;
  }
  return env;
}

interface RunningProcess {
  jobId: string;
  proc: Killable;
  killedReason?: string;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

export function shellToolResult(
  job: ShellJobRecord,
  machineName: string,
  mode: "running" | "final",
  timeoutMovedMs?: number,
): Record<string, unknown> {
  const wall = Math.max(0, ((job.completedAt ?? Date.now()) - job.startedAt) / 1000);
  if (mode === "running") {
    const lines = [
      "Command moved to the background (shell ID: " + job.id + ").",
      ...(job.pid !== undefined ? ["PID: " + job.pid] : []),
      "Output is streaming to: " + (job.fullOutputPath ?? "(unknown)") + " on " + machineName,
      ...(timeoutMovedMs !== undefined
        ? [
            "",
            "The command did not finish within its timeout of " + timeoutMovedMs / 1000 +
              " seconds and was moved to the background. Do not start another copy while it is running.",
          ]
        : []),
    ];
    const text = lines.join("\n");
    return {
      output: {
        status: "running",
        shellID: job.id,
        exitCode: null,
        truncated: false,
        ...(job.pid !== undefined ? { pid: job.pid } : {}),
        ...(job.fullOutputPath ? { fullOutputPath: job.fullOutputPath } : {}),
        wallTimeSeconds: wall,
        output: text,
      },
      content: [
        { type: "text", text },
        { type: "text", text: "You will be notified automatically when the command finishes. Do not poll for completion." },
      ],
      metadata: {
        status: "running",
        shellID: job.id,
        ...(job.pid !== undefined ? { pid: job.pid } : {}),
        ...(job.fullOutputPath ? { fullOutputPath: job.fullOutputPath } : {}),
      },
    };
  }
  let text = job.output ?? "";
  const notes: string[] = [];
  if (!text && job.status === "completed") text = "Command exited with code " + (job.exitCode ?? 0);
  if (job.killed) notes.push(job.killed);
  if (job.truncated && job.fullOutputPath) notes.push("Full output: " + job.fullOutputPath + " on " + machineName);
  const contentText = [text, ...(notes.length ? ["", ...notes] : [])].filter((x, i) => i > 0 || x.length > 0).join("\n");
  return {
    output: {
      exitCode: job.exitCode,
      ...(job.signal ? { signal: job.signal } : {}),
      ...(job.killed ? { killed: job.killed } : {}),
      truncated: job.truncated === true,
      ...(job.fullOutputPath ? { fullOutputPath: job.fullOutputPath } : {}),
      wallTimeSeconds: wall,
      output: contentText,
    },
    content: [{ type: "text", text: contentText || "(no output)" }],
    metadata: {
      status: job.status,
      ...(job.exitCode !== null ? { exitCode: job.exitCode } : {}),
      ...(job.killed ? { killed: job.killed } : {}),
      truncated: job.truncated === true,
      ...(job.fullOutputPath ? { fullOutputPath: job.fullOutputPath } : {}),
    },
  };
}

export function createApprovals(deps: ApprovalsDeps): {
  mode: () => ApprovalMode;
  setMode: (mode: ApprovalMode) => void;
  listRules: () => ApprovalRule[];
  removeRule: (id: string) => boolean;
  removeRulesForMachine: (machineId: string) => number;
  addRule: (kind: ApprovalKind, machineId: string, machineName: string) => ApprovalRule;
  listPending: () => ApprovalPublic[];
  listRecent: (limit?: number) => ApprovalPublic[];
  get: (id: string) => ApprovalRecord | null;
  publicOf: (rec: ApprovalRecord) => ApprovalPublic;
  request: (input: ApprovalRequestInput) => Promise<{ pending: true; record: ApprovalRecord } | { pending: false; record: ApprovalRecord }>;
  decide: (id: string, decision: "approve" | "deny" | "always") => Promise<ApprovalDecideResult>;
  activeJoinBy: () => { kind: "agent"; chatTitle: string | null } | null;
  getJob: (id: string) => ShellJobRecord | null;
  cancel: (opts: { id?: string; jobId?: string; requestId?: string }) => boolean;
  addShellWatch: (watch: Omit<ShellWatchRecord, "id" | "createdAt" | "status">) => ShellWatchRecord;
  listShellWatches: () => ShellWatchRecord[];
  updateShellWatch: (id: string, patch: Partial<Pick<ShellWatchRecord, "status" | "deliveredAt">>) => void;
  prune: () => void;
} {
  const path = approvalsPathFor(deps.stateFile);
  const loaded = loadState(path);
  const state = loaded.state;
  const running = new Map<string, RunningProcess>();
  const MAX_KEPT = MAX_KEPT_RECORDS;

  function save(): void {
    writeJsonAtomic(path, state);
  }
  if (loaded.changed) save();

  function emit(rec: ApprovalRecord, extra: Record<string, unknown> = {}): void {
    deps.emitEvent?.({
      type: "webui.approval.changed",
      data: {
        id: rec.id,
        status: rec.status,
        pending: rec.status === "pending",
        machineId: deps.self().id,
        machineName: deps.self().name,
        summary: rec.summary,
        kind: rec.kind,
        chatTitle: rec.chatTitle,
        sessionID: rec.sessionID,
        chatMachineId: rec.chatMachineId,
        ...extra,
      },
    });
  }

  function isOpen(rec: ApprovalRecord): boolean {
    return rec.status === "pending" || (rec.status === "approved" && rec.executing === true);
  }

  function expireDue(): boolean {
    const now = Date.now();
    let changed = false;
    for (const rec of Object.values(state.records)) {
      if (rec.status === "pending" && rec.expiresAt <= now) {
        rec.status = "expired";
        rec.decidedAt = now;
        changed = true;
        emit(rec);
      }
    }
    if (changed) save();
    return changed;
  }

  function prune(): void {
    expireDue();
    const all = Object.values(state.records);
    if (all.length > MAX_KEPT) {
      const removable = all
        .filter((r) => r.status !== "pending" && !r.executing)
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const r of removable.slice(0, all.length - MAX_KEPT)) delete state.records[r.id];
      save();
    }
    const jobs = Object.values(state.jobs);
    if (jobs.length > MAX_KEPT_JOBS) {
      const removable = jobs.filter((j) => j.status !== "running").sort((a, b) => a.startedAt - b.startedAt);
      for (const j of removable.slice(0, jobs.length - MAX_KEPT_JOBS)) delete state.jobs[j.id];
      save();
    }
    const watches = Object.values(state.watches);
    if (watches.length > MAX_KEPT_WATCHES) {
      const removable = watches
        .filter((w) => w.status !== "watching")
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const w of removable.slice(0, watches.length - MAX_KEPT_WATCHES)) delete state.watches[w.id];
      save();
    }
  }

  function publicOf(rec: ApprovalRecord): ApprovalPublic {
    const self = deps.self();
    return {
      id: rec.id,
      kind: rec.kind,
      kindLabel: approvalKindLabel(rec.kind),
      summary: rec.summary,
      ...(rec.detail ? { detail: rec.detail } : {}),
      ...(rec.command ? { command: rec.command } : {}),
      ...(rec.workdir ? { workdir: rec.workdir } : {}),
      ...(rec.paths ? { paths: rec.paths } : {}),
      ...(rec.destination ? { destination: rec.destination } : {}),
      ...(rec.instruction ? { instruction: rec.instruction } : {}),
      requesterMachineId: rec.requesterMachineId,
      requesterMachineName: rec.requesterMachineName,
      decidingMachineId: self.id,
      decidingMachineName: self.name,
      sessionID: rec.sessionID,
      chatTitle: rec.chatTitle,
      chatMachineId: rec.chatMachineId,
      chatMachineName: rec.chatMachineName,
      status: rec.status,
      ...(rec.executing === true ? { executing: true } : {}),
      ...(typeof rec.ok === "boolean" ? { ok: rec.ok } : {}),
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.output ? { output: rec.output.length > 4000 ? rec.output.slice(0, 4000) + "…" : rec.output } : {}),
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      ...(rec.decidedAt ? { decidedAt: rec.decidedAt } : {}),
    };
  }

  function sameRequest(rec: ApprovalRecord, input: ApprovalRequestInput): boolean {
    if (rec.kind !== input.kind || rec.requesterMachineId !== input.requesterMachineId) return false;
    if (input.requestId) return rec.sessionID === input.sessionID && rec.requestId === input.requestId;
    if (rec.sessionID !== input.sessionID) return false;
    const a = rec.params;
    const b = input.params || {};
    const keys = Object.keys(b);
    return Object.keys(a).length === keys.length && keys.every((k) => a[k] === b[k]);
  }

  function ruleMatches(kind: ApprovalKind, machineId: string): boolean {
    return state.rules.some((r) => r.kind === kind && r.machineId === machineId);
  }

  function addRule(kind: ApprovalKind, machineId: string, machineName: string): ApprovalRule {
    const existing = state.rules.find((r) => r.kind === kind && r.machineId === machineId);
    if (existing) {
      if (machineName && existing.machineName !== machineName) {
        existing.machineName = machineName;
        save();
      }
      return existing;
    }
    const rule: ApprovalRule = {
      id: "arl_" + randomBytes(10).toString("base64url"),
      kind,
      machineId,
      machineName: machineName || machineId,
      createdAt: Date.now(),
    };
    state.rules.push(rule);
    save();
    return rule;
  }

  function removeRule(id: string): boolean {
    const idx = state.rules.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    state.rules.splice(idx, 1);
    save();
    return true;
  }

  function removeRulesForMachine(machineId: string): number {
    if (!machineId) return 0;
    let removed = 0;
    for (let i = state.rules.length - 1; i >= 0; i--) {
      if (state.rules[i]!.machineId === machineId) {
        state.rules.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) {
      save();
      deps.emitEvent?.({ type: "webui.approval.changed", data: { rulesChanged: true, machineId } });
    }
    return removed;
  }

  function needsLocalExecution(kind: ApprovalKind): boolean {
    return (CONFIG_ACTIONS as readonly string[]).includes(kind) || kind === "shell" || kind === "machine_introduce";
  }

  async function executeConfig(rec: ApprovalRecord): Promise<ApprovalOutcome> {
    const p = rec.params;
    let res: Response;
    if (rec.kind === "machine_invite") {
      const url = new URL("http://127.0.0.1:" + deps.port + "/api/webui/machines/invite");
      res = deps.configInvite(new Request(url, { method: "POST" }), url);
    } else if (rec.kind === "machine_join") {
      res = await deps.configJoin(p.invite || "");
    } else if (rec.kind === "machine_rename") {
      res = await deps.configRename(p.name || "");
    } else if (rec.kind === "machine_introduce") {
      if (!deps.configIntroduce) return { ok: false, error: "introduction is not available" };
      res = await deps.configIntroduce(p);
    } else {
      res = await deps.configUnpair(p.machine || "", p);
    }
    let data: Record<string, unknown> = {};
    try {
      const raw: unknown = await res.json();
      if (raw && typeof raw === "object" && !Array.isArray(raw)) data = raw as Record<string, unknown>;
    } catch {
      data = {};
    }
    if (!res.ok) return { ok: false, error: str(data.error, 1000) || "HTTP " + res.status };
    if (rec.kind === "machine_introduce") {
      const introducer = p.introducerName || p.introducerId || "a paired machine";
      const peer = p.peerName || p.peerId || "machine";
      return {
        ok: true,
        data,
        output: typeof data.output === "string" ? data.output : "Accepted " + peer + " introduced by " + introducer + ".",
      };
    }
    if (rec.kind === "machine_invite") {
      const expires = typeof data.expiresAt === "number" ? new Date(data.expiresAt).toISOString() : "in 10 minutes";
      return {
        ok: true,
        data,
        output:
          "Pairing invite created. Give this invite code to the other machine: " + String(data.invite) +
          " (expires " + expires + ").",
      };
    }
    if (rec.kind === "machine_join") {
      const machine = data.machine && typeof data.machine === "object" && !Array.isArray(data.machine)
        ? (data.machine as Record<string, unknown>)
        : {};
      const joined = typeof machine.name === "string" && machine.name ? machine.name : p.invite || "the machine";
      return { ok: true, data, output: "Joined " + joined + ". This machine and " + joined + " are now paired." };
    }
    if (rec.kind === "machine_rename") {
      const self = data.self && typeof data.self === "object" && !Array.isArray(data.self)
        ? (data.self as Record<string, unknown>)
        : {};
      const renamed = typeof self.name === "string" && self.name ? self.name : p.name || "";
      return { ok: true, data, output: "Machine renamed to " + renamed + "." };
    }
    const note = data.notified === true
      ? " The other side confirmed the unpair."
      : " Local access is removed; the other side will be told when reachable.";
    return { ok: true, data, output: "Unpaired " + (p.machine || "") + "." + note };
  }

  function shellBinary(): string[] {
    if (process.platform === "win32") {
      const comspec = process.env.COMSPEC || "cmd.exe";
      return [comspec, "/d", "/s", "/c"];
    }
    const envShell = process.env.SHELL;
    if (envShell && isAbsolute(envShell) && existsSync(envShell)) return [envShell, "-c"];
    if (existsSync("/bin/bash")) return ["/bin/bash", "-c"];
    return ["/bin/sh", "-c"];
  }

  function resolveWorkdir(raw: string | undefined): { ok: true; dir: string } | { ok: false; error: string } {
    const self = deps.self();
    let candidate = raw && raw.trim() ? raw.trim() : self.home;
    if (candidate === "~") candidate = self.home;
    else if (candidate.startsWith("~/")) candidate = join(self.home, candidate.slice(2));
    else if (!isAbsolute(candidate)) candidate = resolve(self.home, candidate);
    else candidate = resolve(candidate);
    try {
      if (!statSync(candidate).isDirectory()) {
        return { ok: false, error: "Working directory is not a directory on " + self.name + ": " + (raw || candidate) };
      }
      return { ok: true, dir: candidate };
    } catch {
      return { ok: false, error: "Working directory does not exist on " + self.name + ": " + (raw || candidate) };
    }
  }

  function finalizeJob(job: ShellJobRecord, code: number | null, killedReason?: string): void {
    if (job.completedAt !== undefined) return;
    const now = Date.now();
    job.completedAt = now;
    job.exitCode = code;
    job.status = killedReason === "cancelled" ? "cancelled" : killedReason ? "error" : "completed";
    if (killedReason) job.killed = killedReason === "timeout"
      ? "stopped at its timeout"
      : killedReason === "cancelled"
        ? "cancelled"
        : killedReason;
    job.wallTimeSeconds = Math.max(0, (now - job.startedAt) / 1000);
    const shouldKeepFile = job.background === true || job.truncated === true;
    if (job.fullOutputPath && !shouldKeepFile) {
      try {
        unlinkSync(job.fullOutputPath);
      } catch {
        /* ignore */
      }
      delete job.fullOutputPath;
    }
    if (job.approvalId) {
      const rec = state.records[job.approvalId];
      if (rec && rec.ok === true) {
        if (job.status === "completed") {
          rec.output = "Command finished" + (job.exitCode !== null ? " with exit code " + job.exitCode : "") + ".";
        } else {
          rec.output = job.killed || "Command failed" + (job.exitCode !== null ? " (exit code " + job.exitCode + ")" : "");
        }
        save();
        emit(rec);
      }
    }
    save();
  }

  async function executeShell(rec: ApprovalRecord): Promise<ApprovalOutcome> {
    if (rec.data && typeof rec.data.jobId === "string") {
      const existing = state.jobs[rec.data.jobId];
      if (existing) return { ok: true, output: "Command started.", data: { jobId: existing.id } };
    }
    const wd = resolveWorkdir(rec.workdir);
    if (!wd.ok) return { ok: false, error: wd.error };
    const outDir = join(dirname(path), "approvals-shell");
    try {
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
    } catch {
      /* exists */
    }
    const id = "sh_" + randomBytes(12).toString("base64url");
    const outPath = join(outDir, id + ".log");
    const startedAt = Date.now();
    const background = rec.params.background === "1";
    const rawTimeout = Number(rec.params.timeout || "0");
    const explicitTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : 0;
    const timeoutMs = background ? explicitTimeout : Math.min(explicitTimeout || 120_000, 600_000);
    const job: ShellJobRecord = {
      id,
      approvalId: rec.id,
      ...(rec.requestId ? { requestId: rec.requestId } : {}),
      requesterMachineId: rec.requesterMachineId,
      sessionID: rec.sessionID,
      command: rec.command || "",
      workdir: wd.dir,
      background,
      timeoutMs,
      status: "running",
      exitCode: null,
      fullOutputPath: outPath,
      startedAt,
    };
    state.jobs[id] = job;
    rec.data = { ...(rec.data || {}), jobId: id };
    save();

    const env = remoteShellEnv();
    env.AGENT = "1";
    env.OPENCODE = "1";
    env.AI_AGENT = "opencode";
    if (rec.sessionID) env.OPENCODE_SESSION_ID = rec.sessionID;
    let fd: number | null = null;
    try {
      fd = openSync(outPath, "wx", 0o600);
    } catch {
      fd = null;
    }
    let fileOffset = 0;
    const chunks: Buffer[] = [];
    let inlineBytes = 0;
    let truncated = false;
    const writeChunk = (chunk: Uint8Array): void => {
      const buf = Buffer.from(chunk);
      if (fd !== null) {
        try {
          writeSync(fd, buf, 0, buf.length, fileOffset);
          fileOffset += buf.length;
        } catch {
          /* disk error: keep inline output */
        }
      }
      if (inlineBytes < MAX_INLINE_OUTPUT) {
        const room = MAX_INLINE_OUTPUT - inlineBytes;
        if (buf.length > room) {
          chunks.push(buf.subarray(0, room));
          inlineBytes += room;
          truncated = true;
        } else {
          chunks.push(buf);
          inlineBytes += buf.length;
        }
      } else {
        truncated = true;
      }
    };
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      const binary = shellBinary();
      const shell = binary[0]!;
      const shellArgs = binary.slice(1);
      proc = Bun.spawn([shell, ...shellArgs, rec.command || ""], {
        cwd: wd.dir,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      });
    } catch (err) {
      if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
      try { unlinkSync(outPath); } catch { /* ignore */ }
      job.status = "error";
      job.killed = err instanceof Error ? err.message : String(err);
      job.completedAt = Date.now();
      delete job.fullOutputPath;
      save();
      return { ok: false, error: job.killed };
    }
    job.pid = proc.pid;
    save();
    const active: RunningProcess = { jobId: id, proc: proc as unknown as Killable };
    running.set(id, active);
    const pump = async (stream: ReadableStream<Uint8Array> | number | undefined | null): Promise<void> => {
      if (!stream || typeof stream === "number") return;
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) writeChunk(value);
        }
      } catch {
        /* stream closed */
      }
    };
    const pumps = Promise.all([pump(proc.stdout as ReadableStream<Uint8Array> | undefined), pump(proc.stderr as ReadableStream<Uint8Array> | undefined)]);
    const completion = (async () => {
      const code = await proc.exited;
      await pumps;
      if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
      const killedReason = active.killedReason;
      const output = Buffer.concat(chunks).toString("utf8");
      job.output = output;
      if (truncated) job.truncated = true;
      if (active.timeoutTimer) clearTimeout(active.timeoutTimer);
      if (code === null && !killedReason) job.signal = String((proc as { signalCode?: string | null }).signalCode ?? "signal");
      finalizeJob(job, typeof code === "number" ? code : null, killedReason);
      running.delete(id);
    })();
    const spawnResult = (): ApprovalOutcome => ({
      ok: true,
      output: background ? "Command started in the background." : "Command finished.",
      data: { jobId: id },
    });
    if (background) {
      if (timeoutMs > 0) {
        active.timeoutTimer = setTimeout(() => {
          active.killedReason = "timeout";
          killProcess(proc);
        }, timeoutMs);
        active.timeoutTimer.unref?.();
      }
      void completion;
      return spawnResult();
    }
    const foregroundTimeout = timeoutMs;
    const timeoutPromise = new Promise<"timeout">((res) => {
      const timer = setTimeout(() => res("timeout"), foregroundTimeout);
      timer.unref?.();
    });
    const race = await Promise.race([
      completion.then(() => ({ kind: "done" as const })),
      timeoutPromise.then(() => ({ kind: "timeout" as const })),
    ]);
    if (race.kind === "timeout") {
      // Move the still-running command to the background; do not kill it.
      job.background = true;
      save();
      void completion;
      // The approval outcome is stored as a short note; the caller reads the job for the result.
      return { ok: true, output: "Command moved to the background.", data: { jobId: id, timeoutMoved: true, timeoutMs: foregroundTimeout } };
    }
    return { ok: true, output: "Command finished.", data: { jobId: id } };
  }

  async function runRecord(rec: ApprovalRecord): Promise<void> {
    let outcome: ApprovalOutcome;
    try {
      if ((CONFIG_ACTIONS as readonly string[]).includes(rec.kind) || rec.kind === "machine_introduce") {
        outcome = await executeConfig(rec);
      } else if (rec.kind === "shell") {
        outcome = await executeShell(rec);
      } else {
        outcome = { ok: true, output: "Approved." };
      }
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    delete rec.executing;
    rec.ok = outcome.ok;
    if (outcome.ok) {
      rec.output = outcome.output;
      if (outcome.data !== undefined) rec.data = { ...(rec.data || {}), ...outcome.data };
    } else {
      rec.error = outcome.error;
    }
    save();
    emit(rec);
  }

  async function request(input: ApprovalRequestInput): Promise<{ pending: true; record: ApprovalRecord } | { pending: false; record: ApprovalRecord }> {
    expireDue();
    const existing = Object.values(state.records).find((r) => isOpen(r) && sameRequest(r, input));
    if (existing) {
      if (existing.status === "pending" || (existing.status === "approved" && existing.executing === true)) {
        return { pending: true, record: existing };
      }
      return { pending: false, record: existing };
    }
    // Finished duplicate (same request id) must not execute again.
    if (input.requestId) {
      const finished = Object.values(state.records).find((r) => sameRequest(r, input) && !isOpen(r));
      if (finished) return { pending: false, record: finished };
    }
    const open = Object.values(state.records).filter(isOpen);
    if (open.filter((r) => r.sessionID === input.sessionID).length >= MAX_OPEN_PER_CHAT) {
      throw new ApprovalLimitError(
        "too many open approvals for this chat (max " + MAX_OPEN_PER_CHAT + "); resolve or deny existing requests first",
      );
    }
    if (open.length >= MAX_OPEN_TOTAL) {
      throw new ApprovalLimitError(
        "too many open approvals (max " + MAX_OPEN_TOTAL + " in total); resolve or deny existing requests first",
      );
    }
    const now = Date.now();
    const rec: ApprovalRecord = {
      id: "apr_" + randomBytes(12).toString("base64url"),
      kind: input.kind,
      summary: input.summary,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.workdir !== undefined ? { workdir: input.workdir } : {}),
      ...(input.paths ? { paths: input.paths } : {}),
      ...(input.destination ? { destination: input.destination } : {}),
      ...(input.instruction ? { instruction: input.instruction } : {}),
      params: input.params || {},
      requesterMachineId: input.requesterMachineId,
      requesterMachineName: input.requesterMachineName,
      sessionID: input.sessionID,
      chatTitle: input.chatTitle,
      chatMachineId: input.chatMachineId,
      chatMachineName: input.chatMachineName,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      status: "pending",
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
    };
    state.records[rec.id] = rec;
    prune();
    const auto = state.mode === "full" || ruleMatches(rec.kind, rec.requesterMachineId);
    if (!auto) {
      save();
      emit(rec);
      return { pending: true, record: rec };
    }
    rec.status = "approved";
    rec.decidedAt = now;
    if (needsLocalExecution(rec.kind)) {
      rec.executing = true;
      rec.data = {};
      save();
      // In full autonomy there is no popup; the action is recorded and listed afterwards.
      await runRecord(rec);
      return { pending: false, record: rec };
    }
    rec.ok = true;
    rec.output = "Approved.";
    rec.data = {};
    save();
    emit(rec);
    return { pending: false, record: rec };
  }

  async function decide(id: string, decision: "approve" | "deny" | "always"): Promise<ApprovalDecideResult> {
    const rec = state.records[id];
    if (!rec) return { ok: false, status: 404, error: "unknown approval request" };
    expireDue();
    if (rec.status === "unclear") return { ok: false, status: 409, error: UNCLEAR_ERROR };
    if (rec.status === "expired") return { ok: false, status: 410, error: "approval request expired after 10 minutes" };
    if (rec.status !== "pending") return { ok: true, status: 200, record: rec };
    const now = Date.now();
    if (decision === "deny") {
      rec.status = "denied";
      rec.decidedAt = now;
      rec.ok = false;
      rec.error = "the user denied the request";
      save();
      emit(rec);
      return { ok: true, status: 200, record: rec };
    }
    if (decision === "always") {
      addRule(rec.kind, rec.requesterMachineId, rec.requesterMachineName);
      rec.params = { ...rec.params, alwaysAllowed: "1" };
    }
    rec.status = "approved";
    rec.decidedAt = now;
    if (needsLocalExecution(rec.kind)) {
      rec.executing = true;
      rec.data = {};
      save();
      emit(rec);
      void runRecord(rec);
      return { ok: true, status: 200, record: rec };
    }
    rec.ok = true;
    rec.output = "Approved.";
    rec.data = {};
    save();
    emit(rec);
    return { ok: true, status: 200, record: rec };
  }

  function get(id: string): ApprovalRecord | null {
    if (!id || !state.records[id]) return null;
    expireDue();
    return state.records[id] ?? null;
  }

  function listPending(): ApprovalPublic[] {
    expireDue();
    return Object.values(state.records)
      .filter((r) => r.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(publicOf);
  }

  function listRecent(limit = 30): ApprovalPublic[] {
    return Object.values(state.records)
      .filter((r) => r.status !== "pending" && !(r.status === "approved" && r.executing === true))
      .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt))
      .slice(0, limit)
      .map(publicOf);
  }

  function activeJoinBy(): { kind: "agent"; chatTitle: string | null } | null {
    let best: ApprovalRecord | null = null;
    for (const r of Object.values(state.records)) {
      if (r.kind !== "machine_join" || r.status !== "approved" || r.executing !== true) continue;
      if (!best || (r.decidedAt ?? 0) >= (best.decidedAt ?? 0)) best = r;
    }
    if (!best) return null;
    const title = best.chatTitle.trim().slice(0, 200);
    return { kind: "agent", chatTitle: title || null };
  }

  function getJob(id: string): ShellJobRecord | null {
    return state.jobs[id] ?? null;
  }

  function cancel(opts: { id?: string; jobId?: string; requestId?: string }): boolean {
    let did = false;
    for (const rec of Object.values(state.records)) {
      if (opts.id && rec.id !== opts.id) continue;
      if (opts.requestId && rec.requestId !== opts.requestId) continue;
      if (opts.id || opts.requestId) {
        if (rec.status === "pending") {
          rec.status = "denied";
          rec.decidedAt = Date.now();
          rec.ok = false;
          rec.error = "cancelled";
          save();
          emit(rec);
          did = true;
        }
      }
    }
    for (const job of Object.values(state.jobs)) {
      if (opts.jobId && job.id !== opts.jobId) continue;
      if (opts.requestId && job.requestId !== opts.requestId && !opts.jobId) continue;
      if (!opts.jobId && !opts.requestId) continue;
      const active = running.get(job.id);
      if (active && job.status === "running") {
        active.killedReason = "cancelled";
        if (active.timeoutTimer) clearTimeout(active.timeoutTimer);
        killProcess(active.proc);
        did = true;
      }
    }
    return did;
  }

  function addShellWatch(watch: Omit<ShellWatchRecord, "id" | "createdAt" | "status">): ShellWatchRecord {
    const existing = Object.values(state.watches).find(
      (w) => w.jobId === watch.jobId && w.machineId === watch.machineId,
    );
    if (existing) return existing;
    const rec: ShellWatchRecord = {
      ...watch,
      id: "sw_" + randomBytes(10).toString("base64url"),
      createdAt: Date.now(),
      status: "watching",
    };
    state.watches[rec.id] = rec;
    prune();
    save();
    return rec;
  }

  function listShellWatches(): ShellWatchRecord[] {
    return Object.values(state.watches).filter((w) => w.status === "watching");
  }

  function updateShellWatch(id: string, patch: Partial<Pick<ShellWatchRecord, "status" | "deliveredAt">>): void {
    const w = state.watches[id];
    if (!w) return;
    Object.assign(w, patch);
    save();
  }

  prune();
  return {
    mode: () => state.mode,
    setMode: (mode) => {
      const next: ApprovalMode = mode === "full" ? "full" : "ask";
      if (state.mode === next) return;
      state.mode = next;
      save();
      deps.emitEvent?.({ type: "webui.approval.changed", data: { mode: next } });
    },
    listRules: () => state.rules.slice().sort((a, b) => a.createdAt - b.createdAt),
    removeRule,
    removeRulesForMachine,
    addRule,
    listPending,
    listRecent,
    get,
    publicOf,
    request,
    decide,
    activeJoinBy,
    getJob,
    cancel,
    addShellWatch,
    listShellWatches,
    updateShellWatch,
    prune,
  };
}
