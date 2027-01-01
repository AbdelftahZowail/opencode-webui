/**
 * Remote agents: start a helper on a paired machine and get its final answer
 * back in the calling chat exactly once.
 *
 * The caller proxy keeps a durable outbound record, asks the target machine
 * over the existing authenticated link to create a child session in a folder
 * of the same project, watches the helper through the link and delivers the
 * result as a synthetic background-result message with a deterministic id.
 * The target keeps a durable inbound record so a repeated request id never
 * creates or prompts a helper twice, and owns the helper's folder, model,
 * permissions and git state.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { machineIsBusy, type MachineLoadSnapshot } from "./load";
import {
  gitBranch,
  gitRepoRoot,
  gitRun,
  inspectDestinationRepo,
  inspectSourceGit,
  listKnownProjectDirs,
  remoteIdentitiesEqual,
} from "./moveGit";
import { writeJsonAtomic } from "./moveState";
import { readBodyLimited } from "./transport";

export interface RemotePeerIdentity {
  id: string;
  encrypted: boolean;
}

interface SelfInfo {
  id: string;
  name: string;
  home: string;
  version?: string;
  platform?: string;
}

interface MachineList {
  self: SelfInfo;
  machines: Array<Record<string, unknown>>;
}

export interface RemoteAgentsDeps {
  stateFile: string;
  self: () => SelfInfo;
  machineList: () => MachineList;
  peerFetch: (machineId: string, path: string, init?: RequestInit) => Promise<Response>;
  localRequest: (path: string, init?: RequestInit) => Promise<Response>;
  selectAgentTarget: (
    selector: string,
    by: string,
  ) => Promise<
    | { ok: true; machineId: string; machineName: string; self: boolean; reservationId?: string }
    | { ok: false; status: number; error: string }
  >;
  releaseReservation: (id: string) => void;
  localLoad: () => Promise<MachineLoadSnapshot>;
  reservationCount: () => number;
  configInvite: (req: Request, url: URL) => Response;
  configJoin: (invite: string) => Promise<Response>;
  configRename: (name: string) => Promise<Response>;
  configUnpair: (machine: string) => Promise<Response>;
}

export interface RemoteAgentsManager {
  handleAgentRoute: (req: Request, url: URL) => Promise<Response>;
  handlePeerRoute: (req: Request, url: URL, peer: RemotePeerIdentity) => Promise<Response>;
  start: () => void;
  dispose: () => void;
}

interface GitState {
  isRepo: boolean;
  repoRoot?: string;
  branch: string | null;
  changedFiles: number;
}

interface ModelSpec {
  providerID: string;
  modelID: string;
  variant?: string;
}

interface ProjectIdentity {
  rootCommit: string | null;
  remote: string | null;
  remoteExpanded: string | null;
  repoRelHome: string | null;
  sessionRelInRepo: string | null;
}

type OutboundTurnState = "running" | "completed" | "error" | "interrupted";

interface OutboundTurn {
  id: string;
  kind: "start" | "followup";
  text?: string;
  sent: boolean;
  state: OutboundTurnState;
  finalText?: string;
  error?: string;
  delivered: boolean;
  createdAt: number;
  updatedAt: number;
}

interface OutboundRecord {
  requestId: string;
  parentSessionID: string;
  machineId: string;
  machineName: string;
  agent: string;
  description: string;
  model?: string;
  directory?: string;
  prompt?: string;
  project?: ProjectIdentity;
  parentRemoteLevel: number;
  reservationId?: string;
  remoteSessionID?: string;
  folder?: string;
  git?: GitState | null;
  state: "starting" | "running" | "offline" | "completed" | "failed" | "cancelled";
  error?: string;
  turns: Record<string, OutboundTurn>;
  activeTurnId?: string;
  offlineNotified?: boolean;
  stopRequested?: boolean;
  stopSent?: boolean;
  lastText?: string;
  createdAt: number;
  updatedAt: number;
}

interface InboundTurn {
  promptMessageId: string;
  promptText?: string;
  posted?: boolean;
  createdAt: number;
  finalState?: "completed" | "error" | "interrupted";
  finalText?: string;
  finalError?: string;
  finalAt?: number;
}

interface InboundRecord {
  requestId: string;
  callerId: string;
  callerName?: string;
  callerParentSessionID?: string;
  sessionID: string;
  agent: string;
  description: string;
  model: string;
  folder: string;
  parentRemoteLevel: number;
  remoteLevel: number;
  turns: Record<string, InboundTurn>;
  stopRequestedAt?: number;
  git?: GitState | null;
  createdAt: number;
  updatedAt: number;
}

interface RemoteAgentsState {
  version: 1;
  outbound: Record<string, OutboundRecord>;
  inbound: Record<string, InboundRecord>;
}

const MONITOR_INTERVAL_MS = 1200;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RECORDS = 600;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function deterministicSessionId(callerId: string, requestId: string): string {
  return "ses_ra" + sha256Hex(callerId + "|" + requestId).slice(0, 26);
}

function deterministicMsgId(kind: string, ...parts: string[]): string {
  return "msg_ra_" + kind + "_" + sha256Hex(parts.join("|")).slice(0, 24);
}

function statePathFor(stateFile: string): string {
  const base = stateFile.split("/").pop() || "machines.json";
  return join(dirname(stateFile), base.replace(/^machines/, "remote-agents"));
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatGit(git: GitState | null | undefined): string {
  if (!git) return "unknown";
  if (!git.isRepo) return "not a git repository";
  const branch = git.branch ? "branch " + git.branch : "detached HEAD";
  return branch + ", " + git.changedFiles + " changed file(s)";
}

function formatModel(model: ModelSpec | null | undefined): string | undefined {
  if (!model) return undefined;
  return model.providerID + "/" + model.modelID + (model.variant ? "#" + model.variant : "");
}

function parseModelSpec(raw: unknown): ModelSpec | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const hash = trimmed.indexOf("#");
    const base = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
    const variant = hash >= 0 ? trimmed.slice(hash + 1) : "";
    const slash = base.indexOf("/");
    if (slash <= 0 || slash === base.length - 1) return null;
    const providerID = base.slice(0, slash).trim();
    const modelID = base.slice(slash + 1).trim();
    if (!providerID || !modelID) return null;
    return { providerID, modelID, ...(variant ? { variant } : {}) };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    const providerID = typeof r.providerID === "string" ? r.providerID.trim() : "";
    const modelID =
      typeof r.modelID === "string"
        ? r.modelID.trim()
        : typeof r.id === "string"
          ? r.id.trim()
          : "";
    if (!providerID || !modelID) return null;
    const variant = typeof r.variant === "string" && r.variant ? r.variant : undefined;
    return { providerID, modelID, ...(variant ? { variant } : {}) };
  }
  return null;
}

function shortError(res: { data: unknown; text: string; status: number }): string {
  if (res.data && typeof res.data === "object" && !Array.isArray(res.data)) {
    const d = res.data as Record<string, unknown>;
    if (typeof d.error === "string" && d.error) return d.error;
    if (typeof d.message === "string" && d.message) return d.message;
  }
  return res.text.slice(0, 300) || "HTTP " + res.status;
}

function jsonInit(method: string, body?: unknown, signal?: AbortSignal): RequestInit {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json" },
    ...(signal ? { signal } : {}),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return init;
}

async function readJson(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const raw = await readBodyLimited(req, MAX_BODY_BYTES);
  if (!raw.ok) {
    return {
      ok: false,
      response: Response.json(
        { error: raw.tooLarge ? "request body too large" : "invalid request body" },
        { status: raw.tooLarge ? 413 : 400 },
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = raw.text ? JSON.parse(raw.text) : {};
  } catch {
    return { ok: false, response: Response.json({ error: "invalid JSON body" }, { status: 400 }) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: Response.json({ error: "JSON object body required" }, { status: 400 }) };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

function str(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function validProjectIdentity(raw: unknown): ProjectIdentity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const rootCommit = typeof r.rootCommit === "string" && /^[0-9a-f]{40,64}$/i.test(r.rootCommit) ? r.rootCommit : null;
  const remote = typeof r.remote === "string" ? r.remote.slice(0, 2000) : null;
  const remoteExpanded = typeof r.remoteExpanded === "string" ? r.remoteExpanded.slice(0, 2000) : null;
  const repoRelHome = typeof r.repoRelHome === "string" ? r.repoRelHome.slice(0, 1000) : null;
  const sessionRelInRepo =
    typeof r.sessionRelInRepo === "string" ? r.sessionRelInRepo.slice(0, 1000) : null;
  return { rootCommit, remote, remoteExpanded, repoRelHome, sessionRelInRepo };
}

function safeHomeRelative(rel: string | null): string | null {
  if (rel === null) return null;
  if (rel === "") return "";
  if (isAbsolute(rel) || rel.length > 1000) return null;
  const parts = rel.split(/[\\/]+/);
  if (parts.some((p) => p === ".." || p.length === 0)) return null;
  return parts.join("/");
}

function validOutbound(raw: unknown): OutboundRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.requestId !== "string" || typeof r.parentSessionID !== "string") return null;
  if (typeof r.machineId !== "string" || typeof r.machineName !== "string") return null;
  if (typeof r.agent !== "string" || typeof r.description !== "string") return null;
  const turns: Record<string, OutboundTurn> = {};
  if (r.turns && typeof r.turns === "object" && !Array.isArray(r.turns)) {
    for (const [id, t] of Object.entries(r.turns as Record<string, unknown>)) {
      if (!t || typeof t !== "object" || Array.isArray(t)) continue;
      const tv = t as Record<string, unknown>;
      if (tv.kind !== "start" && tv.kind !== "followup") continue;
      const state: OutboundTurnState =
        tv.state === "completed" || tv.state === "error" || tv.state === "interrupted" ? tv.state : "running";
      turns[id] = {
        id,
        kind: tv.kind,
        ...(typeof tv.text === "string" ? { text: tv.text } : {}),
        sent: tv.sent === true,
        state,
        ...(typeof tv.finalText === "string" ? { finalText: tv.finalText } : {}),
        ...(typeof tv.error === "string" ? { error: tv.error } : {}),
        delivered: tv.delivered === true,
        createdAt: typeof tv.createdAt === "number" ? tv.createdAt : Date.now(),
        updatedAt: typeof tv.updatedAt === "number" ? tv.updatedAt : Date.now(),
      };
    }
  }
  const state =
    r.state === "running" ||
    r.state === "offline" ||
    r.state === "completed" ||
    r.state === "failed" ||
    r.state === "cancelled"
      ? r.state
      : "starting";
  const git = r.git && typeof r.git === "object" ? (r.git as GitState) : r.git === null ? null : undefined;
  const project = validProjectIdentity(r.project);
  return {
    requestId: r.requestId,
    parentSessionID: r.parentSessionID,
    machineId: r.machineId,
    machineName: r.machineName,
    agent: r.agent,
    description: r.description,
    ...(typeof r.model === "string" ? { model: r.model } : {}),
    ...(typeof r.directory === "string" ? { directory: r.directory } : {}),
    ...(typeof r.prompt === "string" ? { prompt: r.prompt } : {}),
    ...(project ? { project } : {}),
    parentRemoteLevel: typeof r.parentRemoteLevel === "number" ? r.parentRemoteLevel : 0,
    ...(typeof r.reservationId === "string" ? { reservationId: r.reservationId } : {}),
    ...(typeof r.remoteSessionID === "string" ? { remoteSessionID: r.remoteSessionID } : {}),
    ...(typeof r.folder === "string" ? { folder: r.folder } : {}),
    ...(git !== undefined ? { git } : {}),
    state,
    ...(typeof r.error === "string" ? { error: r.error } : {}),
    turns,
    ...(typeof r.activeTurnId === "string" ? { activeTurnId: r.activeTurnId } : {}),
    ...(r.offlineNotified === true ? { offlineNotified: true } : {}),
    ...(r.stopRequested === true ? { stopRequested: true } : {}),
    ...(r.stopSent === true ? { stopSent: true } : {}),
    ...(typeof r.lastText === "string" ? { lastText: r.lastText } : {}),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : Date.now(),
  };
}

function validInbound(raw: unknown): InboundRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.requestId !== "string" || typeof r.callerId !== "string") return null;
  if (typeof r.sessionID !== "string" || !/^ses/.test(r.sessionID)) return null;
  if (typeof r.folder !== "string" || !isAbsolute(r.folder)) return null;
  const turns: Record<string, InboundTurn> = {};
  if (r.turns && typeof r.turns === "object" && !Array.isArray(r.turns)) {
    for (const [id, t] of Object.entries(r.turns as Record<string, unknown>)) {
      if (!t || typeof t !== "object" || Array.isArray(t)) continue;
      const tv = t as Record<string, unknown>;
      if (typeof tv.promptMessageId !== "string") continue;
      turns[id] = {
        promptMessageId: tv.promptMessageId,
        ...(typeof tv.promptText === "string" ? { promptText: tv.promptText } : {}),
        ...(tv.posted === true ? { posted: true } : {}),
        createdAt: typeof tv.createdAt === "number" ? tv.createdAt : Date.now(),
        ...(tv.finalState === "completed" || tv.finalState === "error" || tv.finalState === "interrupted"
          ? { finalState: tv.finalState }
          : {}),
        ...(typeof tv.finalText === "string" ? { finalText: tv.finalText } : {}),
        ...(typeof tv.finalError === "string" ? { finalError: tv.finalError } : {}),
        ...(typeof tv.finalAt === "number" ? { finalAt: tv.finalAt } : {}),
      };
    }
  }
  const git = r.git && typeof r.git === "object" ? (r.git as GitState) : r.git === null ? null : undefined;
  return {
    requestId: r.requestId,
    callerId: r.callerId,
    ...(typeof r.callerName === "string" ? { callerName: r.callerName } : {}),
    ...(typeof r.callerParentSessionID === "string" ? { callerParentSessionID: r.callerParentSessionID } : {}),
    sessionID: r.sessionID,
    agent: typeof r.agent === "string" ? r.agent : "general",
    description: typeof r.description === "string" ? r.description : "remote helper",
    model: typeof r.model === "string" ? r.model : "",
    folder: r.folder,
    parentRemoteLevel: typeof r.parentRemoteLevel === "number" ? r.parentRemoteLevel : 0,
    remoteLevel: typeof r.remoteLevel === "number" ? r.remoteLevel : 1,
    turns,
    ...(typeof r.stopRequestedAt === "number" ? { stopRequestedAt: r.stopRequestedAt } : {}),
    ...(git !== undefined ? { git } : {}),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : Date.now(),
  };
}

function loadState(path: string): RemoteAgentsState {
  let parsed: unknown = null;
  try {
    if (existsSync(path)) parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* corrupt or unreadable — start fresh */
  }
  const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  const outbound: Record<string, OutboundRecord> = {};
  if (root.outbound && typeof root.outbound === "object" && !Array.isArray(root.outbound)) {
    for (const raw of Object.values(root.outbound as Record<string, unknown>)) {
      const rec = validOutbound(raw);
      if (rec) outbound[rec.requestId] = rec;
    }
  }
  const inbound: Record<string, InboundRecord> = {};
  if (root.inbound && typeof root.inbound === "object" && !Array.isArray(root.inbound)) {
    for (const raw of Object.values(root.inbound as Record<string, unknown>)) {
      const rec = validInbound(raw);
      if (rec) inbound[rec.callerId + ":" + rec.requestId] = rec;
    }
  }
  return { version: 1, outbound, inbound };
}

export function createRemoteAgents(deps: RemoteAgentsDeps): RemoteAgentsManager {
  const path = statePathFor(deps.stateFile);
  const state = loadState(path);
  const inboundBySession = new Map<string, string>();
  for (const [key, rec] of Object.entries(state.inbound)) inboundBySession.set(rec.sessionID, key);

  let started = false;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;
  const locks = new Map<string, Promise<void>>();

  function save(): void {
    writeJsonAtomic(path, state);
  }

  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const guard = next.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, guard);
    void guard.then(() => {
      if (locks.get(key) === guard) locks.delete(key);
    });
    return next;
  }

  function peerFetchTimed(
    machineId: string,
    path: string,
    init: RequestInit,
    timeoutMs = 8000,
  ): Promise<Response> {
    const controller = new AbortController();
    let rejectTimer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<Response>((_, reject) => {
      rejectTimer = setTimeout(() => {
        controller.abort();
        reject(new Error("peer request timed out"));
      }, timeoutMs);
    });
    const call = deps.peerFetch(machineId, path, { ...init, signal: controller.signal });
    return Promise.race([call, timeout]).finally(() => {
      if (rejectTimer) clearTimeout(rejectTimer);
    });
  }

  // ---- local engine helpers -------------------------------------------------

  async function engineJson(
    enginePath: string,
    init: RequestInit = {},
  ): Promise<{ status: number; ok: boolean; data: unknown; text: string }> {
    const res = await deps.localRequest(enginePath, init);
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, data, text };
  }

  function unwrapData(data: unknown): unknown {
    if (data && typeof data === "object" && !Array.isArray(data) && "data" in data) {
      return (data as Record<string, unknown>).data;
    }
    return data;
  }

  async function engineSessionInfo(sessionID: string): Promise<Record<string, unknown> | null> {
    const res = await engineJson("/api/session/" + encodeURIComponent(sessionID));
    if (res.status === 404) return null;
    if (!res.ok) return null;
    const info = unwrapData(res.data);
    return info && typeof info === "object" && !Array.isArray(info)
      ? (info as Record<string, unknown>)
      : null;
  }

  async function engineMessages(sessionID: string): Promise<Array<Record<string, unknown>>> {
    const res = await engineJson("/api/session/" + encodeURIComponent(sessionID) + "/message?limit=100&order=asc");
    if (!res.ok) return [];
    const list = unwrapData(res.data);
    return Array.isArray(list)
      ? list.filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
      : [];
  }

  async function engineActiveIds(): Promise<Set<string>> {
    const res = await engineJson("/api/session/active");
    if (!res.ok) return new Set();
    const data = unwrapData(res.data);
    const map = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    return new Set(Object.keys(map));
  }

  function modelListFrom(data: unknown): Array<{ providerID: string; modelID: string; enabled: boolean }> {
    const list = unwrapData(data);
    if (!Array.isArray(list)) return [];
    const out: Array<{ providerID: string; modelID: string; enabled: boolean }> = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const providerID = typeof r.providerID === "string" ? r.providerID : "";
      const modelID =
        typeof r.modelID === "string"
          ? r.modelID
          : typeof r.id === "string"
            ? r.id
            : "";
      if (!providerID || !modelID) continue;
      out.push({ providerID, modelID, enabled: r.enabled !== false });
    }
    return out;
  }

  async function engineAvailableModels(
    folder: string,
    wanted?: ModelSpec | null,
  ): Promise<Array<{ providerID: string; modelID: string; enabled: boolean }>> {
    const loc = encodeURIComponent(folder);
    let list: Array<{ providerID: string; modelID: string; enabled: boolean }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const res = await engineJson("/api/model?location[directory]=" + loc);
      if (res.ok) {
        for (const m of modelListFrom(res.data)) {
          if (!m.enabled) continue;
          const key = m.providerID + "/" + m.modelID;
          if (seen.has(key)) continue;
          seen.add(key);
          list.push(m);
        }
      }
      if (
        wanted &&
        list.some((m) => m.providerID === wanted.providerID && m.modelID === wanted.modelID)
      ) {
        break;
      }
      await sleep(250);
    }
    return list;
  }

  async function engineDefaultModel(folder: string): Promise<ModelSpec | null> {
    const loc = encodeURIComponent(folder);
    for (let i = 0; i < 8; i++) {
      const res = await engineJson("/api/model/default?location[directory]=" + loc);
      const def = res.ok ? parseModelSpec(unwrapData(res.data)) : null;
      if (def) return def;
      await sleep(250);
    }
    return null;
  }

  async function engineAgents(folder: string): Promise<Array<{ id: string; name: string }>> {
    const res = await engineJson("/api/agent?location[directory]=" + encodeURIComponent(folder));
    if (!res.ok) return [];
    const list = unwrapData(res.data);
    if (!Array.isArray(list)) return [];
    const out: Array<{ id: string; name: string }> = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.id !== "string" || !r.id) continue;
      out.push({ id: r.id, name: typeof r.name === "string" ? r.name : r.id });
    }
    return out;
  }

  async function engineProjectList(): Promise<unknown> {
    const res = await engineJson("/api/project");
    return res.ok ? res.data : [];
  }

  async function computeGitState(folder: string): Promise<GitState | null> {
    try {
      const root = await gitRepoRoot(folder);
      if (!root) return { isRepo: false, branch: null, changedFiles: 0 };
      const branch = await gitBranch(root);
      const status = await gitRun(
        ["status", "--porcelain", "--untracked-files=all"],
        { cwd: root, allowFail: true, timeoutMs: 15_000 },
      );
      const stdout = new TextDecoder().decode(status.stdout);
      const changedFiles =
        status.code === 0
          ? stdout
              .split(/\r?\n/)
              .filter((line) => line.length > 0).length
          : 0;
      return { isRepo: true, repoRoot: root, branch, changedFiles };
    } catch {
      return null;
    }
  }

  // ---- remote depth ---------------------------------------------------------

  async function effectiveRemoteLevel(sessionID: string): Promise<number> {
    let cur = sessionID;
    let depth = 0;
    let best = 0;
    for (let i = 0; i < 24 && cur; i++) {
      const inboundKey = inboundBySession.get(cur);
      if (inboundKey) {
        const rec = state.inbound[inboundKey];
        if (rec) best = Math.max(best, rec.remoteLevel + depth);
      }
      const info = await engineSessionInfo(cur);
      const parent = info && typeof info.parentID === "string" && info.parentID ? info.parentID : "";
      if (!parent || parent === cur) break;
      cur = parent;
      depth++;
    }
    return best;
  }

  // ---- caller side: resolve project/model and talk to X ---------------------

  async function inspectCallerProject(parentSessionID: string): Promise<ProjectIdentity | null> {
    const info = await engineSessionInfo(parentSessionID);
    if (!info) return null;
    const loc = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : null;
    const directory = loc && typeof loc.directory === "string" ? loc.directory : "";
    if (!directory) return null;
    const git = await inspectSourceGit(directory, deps.self().home);
    if (!git) return null;
    return {
      rootCommit: git.rootCommit,
      remote: git.remote,
      remoteExpanded: git.remoteExpanded,
      repoRelHome: git.repoRelHome,
      sessionRelInRepo: git.sessionRelInRepo,
    };
  }

  async function resolveCallerModel(
    parentSessionID: string,
    agent: string,
    rawInputModel: unknown,
  ): Promise<ModelSpec | null> {
    const explicit = parseModelSpec(rawInputModel);
    if (explicit) return explicit;
    try {
      const res = await engineJson(
        "/api/session/" + encodeURIComponent(parentSessionID) + "/message?limit=20&order=desc",
      );
      if (res.ok) {
        const list = unwrapData(res.data);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const m = item as Record<string, unknown>;
            if (m.type !== "assistant" && m.role !== "assistant") continue;
            const parsed = parseModelSpec(m.model);
            if (parsed) return parsed;
          }
        }
      }
    } catch {
      /* fall through to agent config */
    }
    try {
      const res = await engineJson("/api/agent");
      if (res.ok) {
        const list = unwrapData(res.data);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const a = item as Record<string, unknown>;
            const id = typeof a.id === "string" ? a.id : "";
            const name = typeof a.name === "string" ? a.name : "";
            if (id !== agent && name.toLowerCase() !== agent.toLowerCase()) continue;
            const parsed = parseModelSpec(a.model);
            if (parsed) return parsed;
          }
        }
      }
    } catch {
      /* no fallback */
    }
    return null;
  }

  type PeerStartResult =
    | { kind: "ok"; data: Record<string, unknown> }
    | { kind: "refusal"; status: number; error: string; code?: string; availableModels?: string[] }
    | { kind: "offline"; error: string }
    | { kind: "retry"; error: string };

  async function callPeerStart(rec: OutboundRecord): Promise<PeerStartResult> {
    const self = deps.self();
    const payload: Record<string, unknown> = {
      callerId: self.id,
      callerName: self.name,
      requestId: rec.requestId,
      callerParentSessionID: rec.parentSessionID,
      agent: rec.agent,
      description: rec.description,
      prompt: rec.prompt ?? "",
      parentRemoteLevel: rec.parentRemoteLevel,
      ...(rec.model ? { model: rec.model } : {}),
      ...(rec.directory ? { directory: rec.directory } : {}),
      ...(rec.project ? { project: rec.project } : {}),
    };
    let res: Response;
    try {
      res = await peerFetchTimed(
        rec.machineId,
        "/api/webui/remote-agent/peer/start",
        jsonInit("POST", payload),
      );
    } catch (err) {
      return { kind: "retry", error: err instanceof Error ? err.message : String(err) };
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      /* non-JSON */
    }
    if (res.ok && body.ok === true) return { kind: "ok", data: body };
    if (res.status === 503 || body.offline === true) {
      return { kind: "offline", error: str(body.error, 500) || "machine is offline" };
    }
    if (res.status >= 400 && res.status < 500) {
      const availableModels = Array.isArray(body.availableModels)
        ? body.availableModels.filter((x): x is string => typeof x === "string")
        : undefined;
      return {
        kind: "refusal",
        status: res.status,
        error: str(body.error, 2000) || "start refused (" + res.status + ")",
        ...(typeof body.code === "string" ? { code: body.code } : {}),
        ...(availableModels ? { availableModels } : {}),
      };
    }
    return { kind: "retry", error: str(body.error, 500) || "HTTP " + res.status };
  }

  function applyStartData(rec: OutboundRecord, data: Record<string, unknown>): void {
    rec.remoteSessionID = str(data.sessionID, 200) || rec.remoteSessionID;
    rec.folder = str(data.folder, 2000) || rec.folder;
    rec.machineName = str(data.machineName, 200) || rec.machineName;
    if (typeof data.model === "string" && data.model) rec.model = data.model;
    rec.state = "running";
    delete rec.prompt;
    delete rec.project;
    if (rec.reservationId) {
      deps.releaseReservation(rec.reservationId);
      delete rec.reservationId;
    }
    rec.updatedAt = Date.now();
    save();
  }

  function startOutput(rec: OutboundRecord): string {
    const lines = [
      "Remote helper started on " + rec.machineName + " (" + rec.machineId + ").",
      "Folder: " + (rec.folder ?? "unknown"),
      "Session: " + (rec.remoteSessionID ?? "unknown"),
    ];
    if (rec.model) lines.push("Model: " + rec.model);
    lines.push(
      "It runs in the background; the final result will arrive in this chat. Do not start another copy.",
    );
    return lines.join("\n");
  }

  function startResponse(rec: OutboundRecord): Response {
    return Response.json({
      ok: true,
      local: false,
      requestId: rec.requestId,
      machineId: rec.machineId,
      machineName: rec.machineName,
      sessionID: rec.remoteSessionID,
      folder: rec.folder,
      model: rec.model,
      state: rec.state,
      output: startOutput(rec),
    });
  }

  async function agentStart(req: Request): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const parentSessionID = str(body.sessionID, 200);
    const requestId = str(body.requestId, 240);
    const machine = str(body.machine, 200);
    const agent = str(body.agent, 200);
    const description = str(body.description, 300) || agent;
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    const directory = str(body.directory, 2000);
    if (!/^ses/.test(parentSessionID)) return Response.json({ error: "sessionID is required" }, { status: 400 });
    if (!requestId) return Response.json({ error: "requestId is required" }, { status: 400 });
    if (!machine) return Response.json({ error: "machine is required" }, { status: 400 });
    if (!agent) return Response.json({ error: "agent is required" }, { status: 400 });
    if (!prompt.trim()) return Response.json({ error: "prompt is required" }, { status: 400 });

    return withLock(requestId, async () => {
      const existing = state.outbound[requestId];
      if (existing) {
        if (existing.parentSessionID !== parentSessionID) {
          return Response.json({ error: "requestId already belongs to another session" }, { status: 409 });
        }
        if (existing.remoteSessionID) return startResponse(existing);
        return Response.json(
          { error: "this start request is still being confirmed on " + existing.machineName, retry: true },
          { status: 409 },
        );
      }

      const level = await effectiveRemoteLevel(parentSessionID);
      if (level > 1) {
        return Response.json(
          {
            error:
              "remote helper chain limit reached: a helper started remotely may start at most one more level",
          },
          { status: 409 },
        );
      }

      const modelSpec = await resolveCallerModel(parentSessionID, agent, body.model);
      const project = await inspectCallerProject(parentSessionID);

      const selected = await deps.selectAgentTarget(machine, parentSessionID);
      if (!selected.ok) return Response.json({ error: selected.error }, { status: selected.status });
      if (selected.self) {
        if (selected.reservationId) deps.releaseReservation(selected.reservationId);
        return Response.json({ ok: true, local: true });
      }

      const now = Date.now();
      const rec: OutboundRecord = {
        requestId,
        parentSessionID,
        machineId: selected.machineId,
        machineName: selected.machineName,
        agent,
        description,
        ...(modelSpec ? { model: formatModel(modelSpec) } : {}),
        ...(directory ? { directory } : {}),
        prompt,
        ...(project ? { project } : {}),
        parentRemoteLevel: level,
        ...(selected.reservationId ? { reservationId: selected.reservationId } : {}),
        state: "starting",
        turns: {
          start: {
            id: "start",
            kind: "start",
            sent: true,
            state: "running",
            delivered: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        activeTurnId: "start",
        createdAt: now,
        updatedAt: now,
      };
      state.outbound[requestId] = rec;
      save();

      const res = await callPeerStart(rec);
      if (res.kind === "ok") {
        applyStartData(rec, res.data);
        return startResponse(rec);
      }
      if (res.kind === "refusal") {
        delete state.outbound[requestId];
        if (rec.reservationId) deps.releaseReservation(rec.reservationId);
        save();
        return Response.json(
          {
            error: res.error,
            ...(res.code ? { code: res.code } : {}),
            ...(res.availableModels ? { availableModels: res.availableModels } : {}),
          },
          { status: res.status },
        );
      }
      if (res.kind === "offline") {
        delete state.outbound[requestId];
        if (rec.reservationId) deps.releaseReservation(rec.reservationId);
        save();
        return Response.json({ error: res.error, offline: true }, { status: 503 });
      }
      // Ambiguous network failure after the request left: keep the durable
      // record (same request id) and let the monitor finish the idempotent start.
      save();
      void tick();
      return Response.json(
        { error: "could not confirm start on " + rec.machineName + ": " + res.error, retry: true },
        { status: 502 },
      );
    });
  }

  function findOutboundByHelper(helperSessionID: string, requestId?: string): OutboundRecord | null {
    if (requestId && state.outbound[requestId]) {
      const rec = state.outbound[requestId]!;
      if (!helperSessionID || rec.remoteSessionID === helperSessionID) return rec;
    }
    for (const rec of Object.values(state.outbound)) {
      if (helperSessionID && rec.remoteSessionID === helperSessionID) return rec;
    }
    return null;
  }

  async function callPeerFollowup(rec: OutboundRecord, turn: OutboundTurn): Promise<{ ok: true } | { ok: false; offline?: boolean; error: string; status?: number }> {
    if (!rec.remoteSessionID) return { ok: false, error: "remote helper has no session id yet" };
    let res: Response;
    try {
      res = await peerFetchTimed(
        rec.machineId,
        "/api/webui/remote-agent/peer/followup",
        jsonInit("POST", {
          callerId: deps.self().id,
          requestId: rec.requestId,
          followupId: turn.id,
          helperSessionID: rec.remoteSessionID,
          text: turn.text ?? "",
        }),
      );
    } catch (err) {
      return { ok: false, offline: true, error: err instanceof Error ? err.message : String(err) };
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      /* non-JSON */
    }
    if (res.ok && body.ok === true) return { ok: true };
    if (res.status === 503 || body.offline === true) {
      return { ok: false, offline: true, error: str(body.error, 500) || "machine is offline" };
    }
    return { ok: false, error: str(body.error, 1000) || "HTTP " + res.status, status: res.status };
  }

  async function agentFollowup(req: Request): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const helperSessionID = str(body.helperSessionID, 200) || str(body.sessionID, 200);
    const parentSessionID = str(body.parentSessionID, 200);
    const text = typeof body.text === "string" ? body.text : "";
    if (!helperSessionID) return Response.json({ error: "helper sessionID is required" }, { status: 400 });
    if (!text.trim()) return Response.json({ error: "text is required" }, { status: 400 });
    const rec = findOutboundByHelper(helperSessionID, str(body.requestId, 240));
    if (!rec) return Response.json({ error: "unknown remote helper: " + helperSessionID }, { status: 404 });
    if (parentSessionID && rec.parentSessionID !== parentSessionID) {
      return Response.json({ error: "remote helper belongs to another session" }, { status: 403 });
    }
    const followupId = str(body.followupId, 240) || str(body.requestId, 240) || "f_" + randomBytes(8).toString("hex");
    const existing = rec.turns[followupId];
    if (existing) {
      return Response.json({
        ok: true,
        sessionID: helperSessionID,
        status: "running",
        state: existing.sent ? "running" : "queued",
        requestId: followupId,
        output: existing.sent
          ? "Follow-up sent to remote helper " + helperSessionID + " on " + rec.machineName + "."
          : "Remote machine " + rec.machineName + " is offline; follow-up queued and will be sent when it returns.",
      });
    }
    const now = Date.now();
    const turn: OutboundTurn = {
      id: followupId,
      kind: "followup",
      text,
      sent: false,
      state: "running",
      delivered: false,
      createdAt: now,
      updatedAt: now,
    };
    rec.turns[followupId] = turn;
    rec.activeTurnId = followupId;
    rec.updatedAt = now;
    save();

    let sentNote = "Follow-up queued for remote helper " + helperSessionID + ".";
    if (rec.remoteSessionID) {
      const sent = await withLock(rec.requestId, async () =>
        callPeerFollowup(rec, turn),
      );
      if (sent.ok) {
        turn.sent = true;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
        sentNote = "Follow-up sent to remote helper " + helperSessionID + " on " + rec.machineName + ".";
      } else if (sent.offline) {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        sentNote =
          "Remote machine " + rec.machineName + " is offline; follow-up queued and will be sent when it returns.";
      } else {
        turn.state = "error";
        turn.error = sent.error;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
        await withLock(rec.requestId, async () => deliverTurnResult(rec, turn));
      }
    }
    void tick();
    return Response.json({
      ok: true,
      sessionID: helperSessionID,
      status: "running",
      state: turn.sent ? "running" : rec.state === "offline" ? "queued" : turn.state,
      requestId: followupId,
      output: sentNote,
    });
  }

  async function agentStop(req: Request): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const helperSessionID = str(body.helperSessionID, 200) || str(body.sessionID, 200);
    const rec = findOutboundByHelper(helperSessionID, str(body.requestId, 240));
    if (!rec) return Response.json({ error: "unknown remote helper: " + helperSessionID }, { status: 404 });
    rec.stopRequested = true;
    rec.stopSent = false;
    rec.updatedAt = Date.now();
    save();
    let stopped = false;
    let offline = false;
    if (rec.remoteSessionID) {
      try {
        const res = await peerFetchTimed(
          rec.machineId,
          "/api/webui/remote-agent/peer/stop",
          jsonInit("POST", {
            callerId: deps.self().id,
            requestId: rec.requestId,
            helperSessionID: rec.remoteSessionID,
          }),
        );
        if (res.ok) {
          stopped = true;
          rec.stopSent = true;
          rec.updatedAt = Date.now();
          save();
        } else if (res.status === 503) {
          offline = true;
          rec.state = "offline";
          save();
        }
      } catch {
        offline = true;
        rec.state = "offline";
        save();
      }
    }
    void tick();
    return Response.json({
      ok: true,
      sessionID: rec.remoteSessionID,
      machineId: rec.machineId,
      machineName: rec.machineName,
      stopped,
      queued: !stopped,
      offline,
      state: stopped ? "stop requested" : "stop queued",
      output: stopped
        ? "Stop requested for remote helper " + (rec.remoteSessionID ?? "") + " on " + rec.machineName + "."
        : "Remote machine " + rec.machineName + " is offline; stop queued until it returns.",
    });
  }

  function helperView(rec: OutboundRecord): Record<string, unknown> {
    return {
      requestId: rec.requestId,
      parentSessionID: rec.parentSessionID,
      machineId: rec.machineId,
      machineName: rec.machineName,
      sessionID: rec.remoteSessionID ?? null,
      folder: rec.folder ?? null,
      git: rec.git ?? null,
      model: rec.model ?? null,
      state: rec.state,
      online: rec.state !== "offline",
      lastText: rec.lastText ?? null,
      error: rec.error ?? null,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      turns: Object.values(rec.turns).map((t) => ({
        id: t.id,
        kind: t.kind,
        state: t.state,
        sent: t.sent,
        delivered: t.delivered,
        finalText: t.finalText ?? null,
        error: t.error ?? null,
      })),
    };
  }

  function statusOutput(rec: OutboundRecord): string {
    const lines: string[] = [];
    if (rec.state === "offline") {
      lines.push(
        "Remote helper " + (rec.remoteSessionID ?? "") + " on " + rec.machineName + " is offline right now; waiting. Not starting another copy.",
      );
    } else {
      lines.push(
        "Remote helper " + (rec.remoteSessionID ?? "(starting)") + " on " + rec.machineName + " (" + rec.machineId + ") — " + rec.state + ".",
      );
    }
    if (rec.folder) lines.push("Folder: " + rec.folder);
    if (rec.git !== undefined) lines.push("Git: " + formatGit(rec.git));
    if (rec.model) lines.push("Model: " + rec.model);
    const turns = Object.values(rec.turns);
    for (const t of turns) {
      const label = t.kind === "start" ? "Result" : "Follow-up " + t.id;
      lines.push(label + ": " + t.state + (t.delivered ? " (delivered)" : ""));
    }
    if (rec.lastText) lines.push("Last text:\n" + rec.lastText);
    return lines.join("\n");
  }

  function findOutboundFromQuery(url: URL): OutboundRecord | null {
    const helper = url.searchParams.get("sessionID") ?? url.searchParams.get("helperSessionID") ?? "";
    const requestId = url.searchParams.get("requestId") ?? "";
    return findOutboundByHelper(helper, requestId);
  }

  async function refreshOutbound(rec: OutboundRecord): Promise<void> {
    await withLock(rec.requestId, async () => {
      if (needsWork(rec)) await processRecord(rec);
    });
  }

  async function agentStatus(req: Request, url: URL): Promise<Response> {
    if (req.method.toUpperCase() !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
    const rec = findOutboundFromQuery(url);
    if (!rec) return Response.json({ error: "unknown remote helper" }, { status: 404 });
    await refreshOutbound(rec);
    return Response.json({ ok: true, helper: helperView(rec), output: statusOutput(rec) });
  }

  async function agentRead(req: Request, url: URL): Promise<Response> {
    if (req.method.toUpperCase() !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
    const rec = findOutboundFromQuery(url);
    if (!rec) return Response.json({ error: "unknown remote helper" }, { status: 404 });
    await refreshOutbound(rec);
    const turns = Object.values(rec.turns).filter((t) => typeof t.finalText === "string" && t.finalText);
    const text = rec.lastText ?? (turns.length > 0 ? turns[turns.length - 1]!.finalText ?? "" : "");
    return Response.json({ ok: true, text, state: rec.state, helper: helperView(rec) });
  }

  async function agentLookup(req: Request, url: URL): Promise<Response> {
    if (req.method.toUpperCase() !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
    const rec = findOutboundFromQuery(url);
    return Response.json({ ok: true, found: !!rec, ...(rec ? { helper: helperView(rec) } : {}) });
  }

  // ---- result delivery (caller side) ----------------------------------------

  async function deliverTurnResult(rec: OutboundRecord, turn: OutboundTurn): Promise<boolean> {
    if (turn.delivered) return true;
    if (turn.state === "running") return false;
    const state = turn.state === "completed" ? "completed" : "error";
    const header =
      "<background-result kind=\"subagent\" sessionID=\"" +
      escapeAttr(rec.remoteSessionID ?? "") +
      "\" state=\"" +
      state +
      "\" description=\"" +
      escapeAttr(rec.description) +
      "\">";
    const lines: string[] = [
      header,
      "Machine: " + rec.machineName + " (" + rec.machineId + ")",
      "Folder: " + (rec.folder ?? "unknown"),
      "Git: " + formatGit(rec.git),
    ];
    if (turn.kind === "followup") lines.push("Follow-up: " + turn.id);
    if (turn.state === "interrupted") lines.push("Stopped: the remote helper was interrupted.");
    if (turn.state === "completed") {
      lines.push(turn.finalText && turn.finalText.length > 0 ? turn.finalText : "(no final text)");
    } else {
      lines.push(turn.error || turn.finalText || "remote helper failed");
    }
    lines.push("</background-result>");
    const text = lines.join("\n");
    const id = deterministicMsgId("r", deps.self().id, rec.requestId, turn.id);
    const res = await engineJson(
      "/api/session/" + encodeURIComponent(rec.parentSessionID) + "/synthetic",
      jsonInit("POST", {
        id,
        text,
        description: rec.description,
        metadata: {
          source: "webui-remote-agent",
          childID: rec.remoteSessionID ?? null,
          requestId: rec.requestId,
          turnId: turn.id,
          machine: rec.machineId,
          machineName: rec.machineName,
          folder: rec.folder ?? null,
          git: rec.git ?? null,
          state: turn.state,
        },
        resume: true,
      }),
    );
    if (res.ok) {
      turn.delivered = true;
      turn.updatedAt = Date.now();
      rec.updatedAt = turn.updatedAt;
      save();
      return true;
    }
    return false;
  }

  async function notifyOffline(rec: OutboundRecord): Promise<void> {
    if (rec.offlineNotified) return;
    const id = deterministicMsgId("off", deps.self().id, rec.requestId);
    const notice =
      "Remote helper " +
      (rec.remoteSessionID ?? rec.description) +
      " on " +
      rec.machineName +
      " (" +
      rec.machineId +
      ") is offline; still waiting, not starting another copy.";
    const res = await engineJson(
      "/api/session/" + encodeURIComponent(rec.parentSessionID) + "/synthetic",
      jsonInit("POST", {
        id,
        text: notice,
        description: "Remote helper waiting",
        metadata: { source: "webui-remote-agent-offline", requestId: rec.requestId, machine: rec.machineId },
        resume: false,
      }),
    );
    if (res.ok) {
      rec.offlineNotified = true;
      rec.updatedAt = Date.now();
      save();
    }
  }

  // ---- agent monitor --------------------------------------------------------

  function needsWork(rec: OutboundRecord): boolean {
    if (!rec.remoteSessionID) return true;
    if (rec.stopRequested && !rec.stopSent) return true;
    for (const turn of Object.values(rec.turns)) {
      if (!turn.delivered) return true;
      if (turn.kind === "followup" && !turn.sent) return true;
    }
    return false;
  }

  async function processRecord(rec: OutboundRecord): Promise<void> {
    if (!rec.remoteSessionID) {
      const res = await callPeerStart(rec);
      if (res.kind === "ok") {
        applyStartData(rec, res.data);
      } else if (res.kind === "refusal") {
        rec.state = "failed";
        rec.error = res.error;
        const turn = rec.turns.start;
        if (turn) {
          turn.state = "error";
          turn.error = res.error;
          turn.updatedAt = Date.now();
          await deliverTurnResult(rec, turn);
        }
        if (rec.reservationId) {
          deps.releaseReservation(rec.reservationId);
          delete rec.reservationId;
        }
        rec.updatedAt = Date.now();
        save();
      } else if (res.kind === "offline") {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        await notifyOffline(rec);
      } else {
        rec.updatedAt = Date.now();
        save();
      }
      return;
    }

    if (rec.stopRequested && !rec.stopSent) {
      try {
        const res = await peerFetchTimed(
          rec.machineId,
          "/api/webui/remote-agent/peer/stop",
          jsonInit("POST", {
            callerId: deps.self().id,
            requestId: rec.requestId,
            helperSessionID: rec.remoteSessionID,
          }),
        );
        if (res.ok) {
          rec.stopSent = true;
          rec.updatedAt = Date.now();
          save();
        } else if (res.status === 503) {
          rec.state = "offline";
          rec.updatedAt = Date.now();
          save();
          return;
        }
      } catch {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        return;
      }
    }

    for (const turn of Object.values(rec.turns)) {
      if (turn.kind !== "followup" || turn.sent) continue;
      const sent = await callPeerFollowup(rec, turn);
      if (sent.ok) {
        turn.sent = true;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
      } else if (sent.offline) {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        await notifyOffline(rec);
        return;
      } else {
        turn.state = "error";
        turn.error = sent.error;
        turn.updatedAt = Date.now();
        await deliverTurnResult(rec, turn);
        continue;
      }
    }

    const pending = Object.values(rec.turns).filter((t) => !t.delivered);
    if (pending.length === 0) return;

    let res: Response;
    try {
      res = await peerFetchTimed(
        rec.machineId,
        "/api/webui/remote-agent/peer/status",
        jsonInit("POST", {
          callerId: deps.self().id,
          requestId: rec.requestId,
          helperSessionID: rec.remoteSessionID,
        }),
      );
    } catch {
      rec.state = "offline";
      rec.updatedAt = Date.now();
      save();
      await notifyOffline(rec);
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      /* non-JSON */
    }
    if (res.status === 503 || body.offline === true) {
      rec.state = "offline";
      rec.updatedAt = Date.now();
      save();
      await notifyOffline(rec);
      return;
    }
    if (res.status === 404) {
      for (const turn of pending) {
        turn.state = "error";
        turn.error = "remote helper session was not found on " + rec.machineName;
        turn.updatedAt = Date.now();
        await deliverTurnResult(rec, turn);
      }
      rec.state = "failed";
      rec.updatedAt = Date.now();
      save();
      return;
    }
    if (!res.ok) {
      rec.updatedAt = Date.now();
      save();
      return;
    }
    if (typeof body.folder === "string" && body.folder) rec.folder = body.folder;
    if (typeof body.machineName === "string" && body.machineName) rec.machineName = body.machineName;
    if (typeof body.model === "string" && body.model) rec.model = body.model;
    if (typeof body.lastText === "string") rec.lastText = body.lastText;
    if (body.git && typeof body.git === "object") rec.git = body.git as GitState;
    else if (body.git === null) rec.git = null;
    const turns = body.turns && typeof body.turns === "object" ? (body.turns as Record<string, unknown>) : {};
    for (const turn of pending) {
      const st = turns[turn.id];
      if (!st || typeof st !== "object" || Array.isArray(st)) continue;
      const s = st as Record<string, unknown>;
      const state = s.state;
      if (state === "completed" || state === "error" || state === "interrupted") {
        turn.state = state;
        if (typeof s.finalText === "string") turn.finalText = s.finalText;
        if (typeof s.error === "string") turn.error = s.error;
        turn.updatedAt = Date.now();
        await deliverTurnResult(rec, turn);
      }
    }
    const remaining = Object.values(rec.turns).filter((t) => !t.delivered);
    if (remaining.length === 0) {
      const last = Object.values(rec.turns)
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt)
        .at(-1);
      if (last) {
        rec.state =
          last.state === "completed"
            ? "completed"
            : last.state === "interrupted"
              ? "cancelled"
              : last.state === "error"
                ? "failed"
                : "running";
      }
    } else if (rec.state !== "offline") {
      rec.state = "running";
    }
    rec.updatedAt = Date.now();
    save();
  }

  function tick(): Promise<void> {
    if (ticking || disposed || !started) return Promise.resolve();
    ticking = true;
    return (async () => {
      try {
        for (const rec of Object.values(state.outbound)) {
          if (disposed) break;
          if (!needsWork(rec)) continue;
          try {
            await withLock(rec.requestId, async () => {
              if (state.outbound[rec.requestId] !== rec) return;
              await processRecord(rec);
            });
          } catch (err) {
            console.warn("[webui] remote-agent monitor error:", err instanceof Error ? err.message : err);
          }
        }
      } finally {
        ticking = false;
      }
    })();
  }

  // ---- X side: receives a helper start/control over the link ----------------

  function peerStartResponse(rec: InboundRecord): Response {
    return Response.json({
      ok: true,
      sessionID: rec.sessionID,
      machineId: deps.self().id,
      machineName: deps.self().name,
      folder: rec.folder,
      model: rec.model,
      agent: rec.agent,
      remoteLevel: rec.remoteLevel,
      description: rec.description,
      createdAt: rec.createdAt,
    });
  }

  async function resolveRemoteFolder(body: Record<string, unknown>, parentSessionID: string): Promise<
    { ok: true; folder: string } | { ok: false; response: Response }
  > {
    const self = deps.self();
    const rawDirectory = str(body.directory, 2000);
    if (rawDirectory) {
      let abs: string;
      if (rawDirectory === "~") abs = self.home;
      else if (rawDirectory.startsWith("~/")) abs = join(self.home, rawDirectory.slice(2));
      else if (isAbsolute(rawDirectory)) abs = resolve(rawDirectory);
      else abs = resolve(self.home, rawDirectory);
      try {
        if (!statSync(abs).isDirectory()) {
          return {
            ok: false,
            response: Response.json({ error: "directory is not a directory on " + self.name + ": " + rawDirectory }, { status: 400 }),
          };
        }
      } catch {
        return {
          ok: false,
          response: Response.json({ error: "directory not found on " + self.name + ": " + rawDirectory }, { status: 404 }),
        };
      }
      return { ok: true, folder: abs };
    }

    const project = validProjectIdentity(body.project);
    if (!project || (!project.rootCommit && !project.remote && !project.remoteExpanded)) {
      return {
        ok: false,
        response: Response.json(
          {
            code: "folder_required",
            error:
              "no directory was given and the caller's session does not have a project identity to match; " +
              "give a directory explicitly or send the project first with session_move or machine_get_files",
          },
          { status: 409 },
        ),
      };
    }

    const dirs = await listKnownProjectDirs(async () => engineProjectList());
    const rel = safeHomeRelative(project.repoRelHome);
    if (rel !== null) dirs.push(join(self.home, rel));
    const seen = new Set<string>();
    const candidates: Array<{ repoRoot: string; rootCommit: string | null; remote: string | null; remoteExpanded: string | null }> = [];
    for (const dir of dirs) {
      if (typeof dir !== "string" || !dir) continue;
      if (!existsSync(dir)) continue;
      const root = await gitRepoRoot(dir);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      const inspected = await inspectDestinationRepo(root);
      if (!inspected) continue;
      candidates.push({
        repoRoot: root,
        rootCommit: inspected.rootCommit,
        remote: inspected.remote ?? null,
        remoteExpanded: inspected.remoteExpanded ?? null,
      });
    }
    const matches = candidates.filter(
      (c) =>
        (!project.rootCommit || c.rootCommit === project.rootCommit) &&
        (!project.remote && !project.remoteExpanded
          ? false
          : remoteIdentitiesEqual(
              { configured: project.remote, expanded: project.remoteExpanded },
              { configured: c.remote, expanded: c.remoteExpanded },
            )),
    );
    const exact = rel !== null ? resolve(self.home, rel) : null;
    const chosen = matches.find((c) => exact !== null && resolve(c.repoRoot) === exact) ?? matches[0];
    if (!chosen) {
      return {
        ok: false,
        response: Response.json(
          {
            code: "project_not_found",
            error:
              "no matching project on " + self.name + " for " + parentSessionID +
              "; give a directory explicitly or send the project first with session_move or machine_get_files. " +
              "Never guessing a folder or using the home directory",
          },
          { status: 409 },
        ),
      };
    }
    let folder = chosen.repoRoot;
    const sub = safeHomeRelative(project.sessionRelInRepo);
    if (sub) {
      const candidate = resolve(chosen.repoRoot, sub);
      if (candidate.startsWith(chosen.repoRoot + "/") && existsSync(candidate)) {
        try {
          if (statSync(candidate).isDirectory()) folder = candidate;
        } catch {
          /* keep repo root */
        }
      }
    }
    return { ok: true, folder };
  }

  async function validateRemoteModel(
    folder: string,
    rawModel: unknown,
  ): Promise<{ ok: true; model: ModelSpec; string: string } | { ok: false; response: Response }> {
    const self = deps.self();
    const requested = parseModelSpec(rawModel);
    const spec = requested ?? (await engineDefaultModel(folder));
    if (!spec) {
      const names = (await engineAvailableModels(folder, null)).map((m) => m.providerID + "/" + m.modelID);
      return {
        ok: false,
        response: Response.json(
          {
            code: "model_unavailable",
            error:
              "no model is selected or logged in on " + self.name + ". Available models on " + self.name + ": " +
              (names.join(", ") || "(none)"),
            availableModels: names,
          },
          { status: 409 },
        ),
      };
    }
    const available = await engineAvailableModels(folder, spec);
    const names = available.map((m) => m.providerID + "/" + m.modelID);
    const exists = available.some((m) => m.providerID === spec.providerID && m.modelID === spec.modelID);
    if (!exists) {
      return {
        ok: false,
        response: Response.json(
          {
            code: "model_unavailable",
            error:
              (requested ? "model " : "default model ") +
              formatModel(spec) +
              " is not available or not logged in on " + self.name +
              ". Available models on " + self.name + ": " + (names.join(", ") || "(none)"),
            availableModels: names,
          },
          { status: 409 },
        ),
      };
    }
    return { ok: true, model: spec, string: formatModel(spec) ?? "" };
  }

  async function validateRemoteAgent(folder: string, rawAgent: string): Promise<{ ok: true; agent: string } | { ok: false; response: Response }> {
    const agents = await engineAgents(folder);
    const match = agents.find(
      (a) => a.id === rawAgent || a.name.toLowerCase() === rawAgent.toLowerCase(),
    );
    if (!match) {
      return {
        ok: false,
        response: Response.json(
          {
            code: "agent_unknown",
            error:
              "unknown agent type \"" + rawAgent + "\" on " + deps.self().name +
              ". Agents on " + deps.self().name + ": " + (agents.map((a) => a.id).join(", ") || "(none)"),
          },
          { status: 409 },
        ),
      };
    }
    return { ok: true, agent: match.id };
  }

  async function ensureInboundPrompt(rec: InboundRecord, turnId: string, text?: string): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
    const now = Date.now();
    let turn = rec.turns[turnId];
    if (!turn) {
      turn = {
        promptMessageId: deterministicMsgId("p", rec.callerId, rec.requestId, turnId),
        ...(text !== undefined ? { promptText: text } : {}),
        createdAt: now,
      };
      rec.turns[turnId] = turn;
      rec.updatedAt = now;
      save();
    }
    const promptText = turn.promptText ?? text;
    if (!promptText) return { ok: false, error: "prompt text is missing", status: 400 };
    const res = await engineJson(
      "/api/session/" + encodeURIComponent(rec.sessionID) + "/prompt",
      jsonInit("POST", { id: turn.promptMessageId, text: promptText }),
    );
    if (!res.ok) {
      return { ok: false, error: shortError(res), status: 502 };
    }
    turn.posted = true;
    delete turn.promptText;
    rec.updatedAt = Date.now();
    save();
    return { ok: true };
  }

  async function handlePeerStart(req: Request, peer: RemotePeerIdentity): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const callerId = str(body.callerId, 200);
    if (!callerId || callerId !== peer.id) {
      return Response.json({ error: "caller does not match authenticated peer" }, { status: 403 });
    }
    if (callerId === deps.self().id) return Response.json({ error: "cannot start a helper on self" }, { status: 400 });
    const list = deps.machineList();
    if (!list.machines.some((m) => String(m.id) === callerId)) {
      return Response.json({ error: "unknown caller machine" }, { status: 404 });
    }
    const requestId = str(body.requestId, 240);
    const callerParentSessionID = str(body.callerParentSessionID, 200);
    const agentRaw = str(body.agent, 200);
    const description = str(body.description, 300) || agentRaw;
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!requestId || !callerParentSessionID || !agentRaw || !prompt.trim()) {
      return Response.json({ error: "requestId, callerParentSessionID, agent and prompt are required" }, { status: 400 });
    }
    const parentRemoteLevelRaw = body.parentRemoteLevel;
    const parentRemoteLevel =
      typeof parentRemoteLevelRaw === "number" && Number.isInteger(parentRemoteLevelRaw) && parentRemoteLevelRaw >= 0
        ? parentRemoteLevelRaw
        : 0;
    if (parentRemoteLevel > 1) {
      return Response.json(
        { error: "remote helper chain limit reached: a helper started remotely may start at most one more level" },
        { status: 409 },
      );
    }

    const key = callerId + ":" + requestId;
    const existing = state.inbound[key];
    if (existing) {
      if (existing.callerParentSessionID !== callerParentSessionID) {
        return Response.json({ error: "requestId already belongs to another parent session" }, { status: 409 });
      }
      const startTurn = existing.turns.start;
      if (startTurn && !startTurn.posted) {
        const posted = await ensureInboundPrompt(existing, "start", startTurn.promptText ?? prompt);
        if (!posted.ok) return Response.json({ error: posted.error }, { status: posted.status });
      }
      return peerStartResponse(existing);
    }

    const folderRes = await resolveRemoteFolder(body, callerParentSessionID);
    if (!folderRes.ok) return folderRes.response;
    const folder = folderRes.folder;

    const modelRes = await validateRemoteModel(folder, body.model);
    if (!modelRes.ok) return modelRes.response;
    const agentRes = await validateRemoteAgent(folder, agentRaw);
    if (!agentRes.ok) return agentRes.response;
    const agent = agentRes.agent;

    const load = await deps.localLoad();
    if (machineIsBusy(load, deps.reservationCount(), "agent")) {
      return Response.json(
        {
          code: "machine_busy",
          error:
            "machine " + deps.self().name +
            " is at its agent limit right now (memory/CPU/capacity); no helper was started",
        },
        { status: 409 },
      );
    }

    const sessionID = deterministicSessionId(callerId, requestId);
    const now = Date.now();
    let info = await engineSessionInfo(sessionID);
    if (!info) {
      const createInit: Record<string, unknown> = {
        id: sessionID,
        title: description + " (@" + agent + " subagent)",
        agent,
        model: {
          providerID: modelRes.model.providerID,
          id: modelRes.model.modelID,
          ...(modelRes.model.variant ? { variant: modelRes.model.variant } : {}),
        },
        location: { directory: folder },
        metadata: {
          webuiRemoteAgent: {
            callerId,
            callerName: str(body.callerName, 200) || callerId,
            parentSessionID: callerParentSessionID,
            requestId,
            description,
            createdAt: now,
          },
        },
      };
      const created = await engineJson("/api/session", jsonInit("POST", createInit));
      if (!created.ok) {
        info = await engineSessionInfo(sessionID);
        if (!info) {
          return Response.json(
            { error: "could not create helper session on " + deps.self().name + ": " + shortError(created) },
            { status: 502 },
          );
        }
      } else {
        const createdInfo = unwrapData(created.data);
        info = createdInfo && typeof createdInfo === "object" ? (createdInfo as Record<string, unknown>) : { id: sessionID };
      }
    }

    const turns: Record<string, InboundTurn> = {
      start: {
        promptMessageId: deterministicMsgId("p", callerId, requestId, "start"),
        promptText: prompt,
        createdAt: now,
      },
    };
    const rec: InboundRecord = {
      requestId,
      callerId,
      callerName: str(body.callerName, 200) || undefined,
      callerParentSessionID,
      sessionID,
      agent,
      description,
      model: modelRes.string,
      folder,
      parentRemoteLevel,
      remoteLevel: parentRemoteLevel + 1,
      turns,
      createdAt: now,
      updatedAt: now,
    };
    state.inbound[key] = rec;
    inboundBySession.set(sessionID, key);
    save();

    const posted = await ensureInboundPrompt(rec, "start", prompt);
    if (!posted.ok) {
      return Response.json({ error: "helper created but prompt failed: " + posted.error }, { status: posted.status });
    }
    return peerStartResponse(rec);
  }

  function findInbound(callerId: string, requestId: string, helperSessionID?: string): InboundRecord | null {
    const rec = state.inbound[callerId + ":" + requestId];
    if (!rec) return null;
    if (helperSessionID && rec.sessionID !== helperSessionID) return null;
    return rec;
  }

  async function handlePeerFollowup(req: Request, peer: RemotePeerIdentity): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const callerId = str(body.callerId, 200);
    if (!callerId || callerId !== peer.id) {
      return Response.json({ error: "caller does not match authenticated peer" }, { status: 403 });
    }
    const requestId = str(body.requestId, 240);
    const followupId = str(body.followupId, 240);
    const helperSessionID = str(body.helperSessionID, 200);
    const text = typeof body.text === "string" ? body.text : "";
    if (!requestId || !followupId || !text.trim()) {
      return Response.json({ error: "requestId, followupId and text are required" }, { status: 400 });
    }
    const rec = findInbound(callerId, requestId, helperSessionID || undefined);
    if (!rec) return Response.json({ error: "unknown remote helper" }, { status: 404 });
    const existing = rec.turns[followupId];
    if (existing && existing.posted) {
      return Response.json({ ok: true, sessionID: rec.sessionID, followupId, promptMessageId: existing.promptMessageId });
    }
    const posted = await ensureInboundPrompt(rec, followupId, text);
    if (!posted.ok) return Response.json({ error: posted.error }, { status: posted.status });
    const turn = rec.turns[followupId]!;
    return Response.json({ ok: true, sessionID: rec.sessionID, followupId, promptMessageId: turn.promptMessageId });
  }

  async function handlePeerStop(req: Request, peer: RemotePeerIdentity): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const callerId = str(body.callerId, 200);
    if (!callerId || callerId !== peer.id) {
      return Response.json({ error: "caller does not match authenticated peer" }, { status: 403 });
    }
    const requestId = str(body.requestId, 240);
    const helperSessionID = str(body.helperSessionID, 200);
    const rec = findInbound(callerId, requestId, helperSessionID || undefined);
    if (!rec) return Response.json({ error: "unknown remote helper" }, { status: 404 });
    rec.stopRequestedAt = Date.now();
    rec.updatedAt = Date.now();
    save();
    const res = await engineJson(
      "/api/session/" + encodeURIComponent(rec.sessionID) + "/interrupt",
      jsonInit("POST", {}),
    );
    if (!res.ok && res.status !== 404) {
      return Response.json({ error: "could not stop helper: " + shortError(res) }, { status: 502 });
    }
    return Response.json({ ok: true, sessionID: rec.sessionID, interrupted: res.ok });
  }

  function assistantMessageText(m: Record<string, unknown>): string {
    const content = m.content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const c of content) {
        if (!c || typeof c !== "object") continue;
        const cr = c as Record<string, unknown>;
        if (cr.type === "text" && typeof cr.text === "string" && cr.text.length > 0) parts.push(cr.text);
      }
      return parts.join("\n");
    }
    if (typeof m.text === "string") return m.text;
    return "";
  }

  function assistantErrorMessage(m: Record<string, unknown>): string {
    const e = m.error;
    if (!e) return "";
    if (typeof e === "string") return e;
    if (typeof e === "object" && !Array.isArray(e)) {
      const r = e as Record<string, unknown>;
      if (typeof r.message === "string" && r.message) return r.message;
      if (typeof r.type === "string" && r.type) return r.type;
      if (r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
        const d = r.data as Record<string, unknown>;
        if (typeof d.message === "string" && d.message) return d.message;
      }
    }
    try {
      return JSON.stringify(e).slice(0, 500);
    } catch {
      return "error";
    }
  }

  async function handlePeerStatus(req: Request, peer: RemotePeerIdentity): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const callerId = str(body.callerId, 200);
    if (!callerId || callerId !== peer.id) {
      return Response.json({ error: "caller does not match authenticated peer" }, { status: 403 });
    }
    const requestId = str(body.requestId, 240);
    const helperSessionID = str(body.helperSessionID, 200);
    const rec = findInbound(callerId, requestId, helperSessionID || undefined);
    if (!rec) return Response.json({ error: "unknown remote helper" }, { status: 404 });
    const info = await engineSessionInfo(rec.sessionID);
    if (!info) return Response.json({ error: "remote helper session not found on " + deps.self().name }, { status: 404 });

    const activeIds = await engineActiveIds();
    const active = activeIds.has(rec.sessionID);
    const messages = await engineMessages(rec.sessionID);
    const outcome = typeof info.outcome === "string" ? info.outcome : undefined;
    let lastText = "";
    let lastAssistantId = "";
    for (const m of messages) {
      if (m.type !== "assistant") continue;
      if (typeof m.id === "string") lastAssistantId = m.id;
      const t = assistantMessageText(m);
      if (t) lastText = t;
    }

    let changed = false;
    const turnResults: Record<string, Record<string, unknown>> = {};
    for (const [turnId, turn] of Object.entries(rec.turns)) {
      if (!turn.finalState) {
        let promptIndex = -1;
        for (let i = 0; i < messages.length; i++) {
          if (messages[i]!.id === turn.promptMessageId) {
            promptIndex = i;
            break;
          }
        }
        if (promptIndex >= 0 && !active) {
          const after = messages.slice(promptIndex + 1);
          const assistants = after.filter((m) => m.type === "assistant");
          const idleAfter = after.some((m) => m.type === "idle");
          if (assistants.length > 0 || idleAfter || outcome === "failed" || outcome === "interrupted") {
            const assistantText = [...assistants]
              .reverse()
              .map((m) => assistantMessageText(m))
              .find((t) => t.length > 0);
            const assistantError = [...assistants]
              .reverse()
              .map((m) => assistantErrorMessage(m))
              .find((e) => e.length > 0);
            if (outcome === "interrupted") {
              turn.finalState = "interrupted";
              turn.finalError = "remote helper was stopped";
              turn.finalText = assistantText ?? "";
            } else if (outcome === "failed" || assistantError) {
              turn.finalState = "error";
              turn.finalError = assistantError || "remote helper failed";
              turn.finalText = assistantText ?? "";
            } else if (assistants.length > 0) {
              turn.finalState = "completed";
              turn.finalText = assistantText ?? "";
            }
            if (turn.finalState) {
              turn.finalAt = Date.now();
              changed = true;
            }
          }
        }
      }
      if (turn.finalState) {
        turnResults[turnId] = {
          state: turn.finalState,
          finalText: turn.finalText ?? "",
          ...(turn.finalError ? { error: turn.finalError } : {}),
          ...(turn.finalAt ? { completedAt: turn.finalAt } : {}),
        };
      } else {
        turnResults[turnId] = {
          state: "running",
          active,
          ...(lastText ? { lastText } : {}),
        };
      }
    }
    let git = rec.git;
    if (changed && git === undefined) {
      git = await computeGitState(rec.folder);
      rec.git = git;
    }
    if (changed) {
      rec.updatedAt = Date.now();
      save();
    }
    return Response.json({
      ok: true,
      requestId: rec.requestId,
      sessionID: rec.sessionID,
      machineId: deps.self().id,
      machineName: deps.self().name,
      folder: rec.folder,
      model: rec.model,
      agent: rec.agent,
      description: rec.description,
      remoteLevel: rec.remoteLevel,
      active,
      outcome: outcome ?? null,
      lastText,
      lastAssistantId,
      messageCount: messages.length,
      git: rec.git ?? git ?? null,
      turns: turnResults,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    });
  }

  // ---- routing --------------------------------------------------------------

  async function handleAgentRoute(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const method = req.method.toUpperCase();
    if (path === "/api/webui/remote-agent/agent/start") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return agentStart(req);
    }
    if (path === "/api/webui/remote-agent/agent/followup") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return agentFollowup(req);
    }
    if (path === "/api/webui/remote-agent/agent/stop") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return agentStop(req);
    }
    if (path === "/api/webui/remote-agent/agent/status") return agentStatus(req, url);
    if (path === "/api/webui/remote-agent/agent/read") return agentRead(req, url);
    if (path === "/api/webui/remote-agent/agent/lookup") return agentLookup(req, url);
    if (path === "/api/webui/remote-agent/agent/reservations/release") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const parsed = await readJson(req);
      if (!parsed.ok) return parsed.response;
      const id = str(parsed.body.id, 200);
      if (!id) return Response.json({ error: "id is required" }, { status: 400 });
      deps.releaseReservation(id);
      return Response.json({ ok: true });
    }
    if (path === "/api/webui/remote-agent/agent/config/invite") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return deps.configInvite(req, url);
    }
    if (path === "/api/webui/remote-agent/agent/config/join") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const parsed = await readJson(req);
      if (!parsed.ok) return parsed.response;
      const invite = typeof parsed.body.invite === "string" ? parsed.body.invite : "";
      if (!invite) return Response.json({ error: "invite is required" }, { status: 400 });
      return deps.configJoin(invite);
    }
    if (path === "/api/webui/remote-agent/agent/config/rename") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const parsed = await readJson(req);
      if (!parsed.ok) return parsed.response;
      const name = typeof parsed.body.name === "string" ? parsed.body.name : "";
      if (!name.trim()) return Response.json({ error: "name is required" }, { status: 400 });
      return deps.configRename(name);
    }
    if (path === "/api/webui/remote-agent/agent/config/unpair") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const parsed = await readJson(req);
      if (!parsed.ok) return parsed.response;
      const machine = typeof parsed.body.machine === "string" ? parsed.body.machine : "";
      if (!machine.trim()) return Response.json({ error: "machine is required" }, { status: 400 });
      return deps.configUnpair(machine);
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async function handlePeerRoute(req: Request, url: URL, peer: RemotePeerIdentity): Promise<Response> {
    if (!peer || typeof peer.id !== "string" || !peer.id) {
      return Response.json({ error: "peer identity is required" }, { status: 403 });
    }
    const path = url.pathname;
    if (req.method.toUpperCase() !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
    if (path === "/api/webui/remote-agent/peer/start") return handlePeerStart(req, peer);
    if (path === "/api/webui/remote-agent/peer/followup") return handlePeerFollowup(req, peer);
    if (path === "/api/webui/remote-agent/peer/stop") return handlePeerStop(req, peer);
    if (path === "/api/webui/remote-agent/peer/status") return handlePeerStatus(req, peer);
    return Response.json({ error: "not found" }, { status: 404 });
  }

  function start(): void {
    if (started || disposed) return;
    started = true;
    for (const key of Object.keys(state.inbound)) {
      const rec = state.inbound[key];
      if (rec) inboundBySession.set(rec.sessionID, key);
    }
    timer = setInterval(() => {
      void tick();
    }, MONITOR_INTERVAL_MS);
    timer.unref?.();
    void tick();
  }

  function dispose(): void {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  // Trim old finished records so the state file stays bounded.
  function pruneRecords(): void {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const outbound = Object.values(state.outbound);
    if (outbound.length > MAX_RECORDS) {
      const removable = outbound
        .filter((r) => {
          const turns = Object.values(r.turns);
          return turns.length > 0 && turns.every((t) => t.delivered) && r.updatedAt < cutoff;
        })
        .sort((a, b) => a.updatedAt - b.updatedAt);
      for (const r of removable.slice(0, outbound.length - MAX_RECORDS)) delete state.outbound[r.requestId];
    }
    const inbound = Object.values(state.inbound);
    if (inbound.length > MAX_RECORDS) {
      const removable = inbound
        .filter((r) => {
          const turns = Object.values(r.turns);
          return turns.length > 0 && turns.every((t) => !!t.finalState) && r.updatedAt < cutoff;
        })
        .sort((a, b) => a.updatedAt - b.updatedAt);
      for (const r of removable.slice(0, inbound.length - MAX_RECORDS)) {
        delete state.inbound[r.callerId + ":" + r.requestId];
        inboundBySession.delete(r.sessionID);
      }
    }
  }
  // Run pruning once at load; finished records older than 30 days are small.
  pruneRecords();

  return { handleAgentRoute, handlePeerRoute, start, dispose };
}
