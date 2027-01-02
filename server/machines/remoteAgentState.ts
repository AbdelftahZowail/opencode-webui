import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { MachineLoadSnapshot } from "./load";
import { loadMarksFile, marksFilePath, writeJsonAtomic, type MoveMark } from "./moveState";

export interface RemotePeerIdentity {
  id: string;
  encrypted: boolean;
}

export interface SelfInfo {
  id: string;
  name: string;
  home: string;
  version?: string;
  platform?: string;
}

export interface MachineList {
  self: SelfInfo;
  machines: Array<Record<string, unknown>>;
}

export interface RemoteAgentsDeps {
  stateFile: string;
  sandbox: boolean;
  port: number;
  self: () => SelfInfo;
  machineList: () => MachineList;
  peerFetch: (machineId: string, path: string, init?: RequestInit) => Promise<Response>;
  localRequest: (path: string, init?: RequestInit) => Promise<Response>;
  selectAgentTarget: (
    selector: string,
    by: string,
    exclude?: Set<string>,
  ) => Promise<
    | { ok: true; machineId: string; machineName: string; self: boolean; reservationId?: string }
    | { ok: false; status: number; error: string; code?: string }
  >;
  releaseReservation: (id: string) => void;
  localLoad: () => Promise<MachineLoadSnapshot>;
  reservationCount: () => number;
  configInvite: (req: Request, url: URL) => Response;
  configJoin: (invite: string) => Promise<Response>;
  configRename: (name: string) => Promise<Response>;
  configUnpair: (machine: string, params?: Record<string, string>) => Promise<Response>;
  configIntroduce?: (params: Record<string, string>) => Promise<Response>;
  emitEvent?: (event: { type: string; data?: unknown }) => void;
}

export interface GitState {
  isRepo: boolean;
  repoRoot?: string;
  branch: string | null;
  changedFiles: number;
}

export interface ModelSpec {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface ProjectIdentity {
  rootCommit: string | null;
  remote: string | null;
  remoteExpanded: string | null;
  repoRelHome: string | null;
  sessionRelInRepo: string | null;
}

export type OutboundTurnState = "running" | "completed" | "error" | "interrupted";

export interface OutboundTurn {
  id: string;
  kind: "start" | "followup";
  text?: string;
  sent: boolean;
  state: OutboundTurnState;
  finalText?: string;
  error?: string;
  delivered: boolean;
  delivery?: "parent_deleted" | "parent_unlinked";
  deliveredTo?: string;
  createdAt: number;
  updatedAt: number;
}

export interface OutboundRecord {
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
  readError?: string;
  lastText?: string;
  /** Set when the helper's chat was moved; machineId/machineName follow it. */
  movedFromMachineId?: string;
  movedFromMachineName?: string;
  /** A move target that is not paired with this caller (cannot follow). */
  movedToMachineId?: string;
  movedToMachineName?: string;
  movedUnpaired?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface InboundTurn {
  promptMessageId: string;
  promptText?: string;
  posted?: boolean;
  createdAt: number;
  finalState?: "completed" | "error" | "interrupted";
  finalText?: string;
  finalError?: string;
  finalAt?: number;
  /** First exhausted look timestamp when the prompt has not been found yet. */
  scanExhaustedAt?: number;
}

export interface InboundRecord {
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
  /** Saved newest-backwards message cursor for an unfinished idle result scan. */
  scanCursor?: string;
  lastText?: string;
  lastAssistantId?: string;
  messageCount?: number;
  /** Current newest-backwards region (messages since the last prompt boundary). */
  scanRegionHasAssistant?: boolean;
  scanRegionText?: string;
  scanRegionError?: string;
  scanCapturedLastText?: boolean;
  /** Turn id of the nearest newer finalized prompt seen during this scan. */
  scanNewerFinalId?: string;
  /** Visible, retried page-read failure (never terminal). */
  readError?: string;
  /** Created on a machine the helper chat was moved to. */
  adopted?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteAgentsState {
  version: 1;
  outbound: Record<string, OutboundRecord>;
  inbound: Record<string, InboundRecord>;
}

export const MONITOR_INTERVAL_MS = 1200;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_RECORDS = 400;
export const MAX_RESULT_CHARS = 200 * 1024;
export const MAX_PROMPT_CHARS = 100 * 1024;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function deterministicSessionId(callerId: string, requestId: string): string {
  return "ses_ra" + sha256Hex(callerId + "|" + requestId).slice(0, 26);
}

export function deterministicMsgId(kind: string, ...parts: string[]): string {
  return "msg_ra_" + kind + "_" + sha256Hex(parts.join("|")).slice(0, 24);
}

export function statePathFor(stateFile: string): string {
  const base = stateFile.split("/").pop() || "machines.json";
  return join(dirname(stateFile), base.replace(/^machines/, "remote-agents"));
}

export function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatGit(git: GitState | null | undefined): string {
  if (!git) return "unknown";
  if (!git.isRepo) return "not a git repository";
  return (git.branch ? "branch " + git.branch : "detached HEAD") + ", " + git.changedFiles + " changed file(s)";
}

export function formatModel(model: ModelSpec | null | undefined): string | undefined {
  if (!model) return undefined;
  return model.providerID + "/" + model.modelID + (model.variant ? "#" + model.variant : "");
}

export function parseModelSpec(raw: unknown): ModelSpec | null {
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
      typeof r.modelID === "string" ? r.modelID.trim() : typeof r.id === "string" ? r.id.trim() : "";
    if (!providerID || !modelID) return null;
    const variant = typeof r.variant === "string" && r.variant ? r.variant : undefined;
    return { providerID, modelID, ...(variant ? { variant } : {}) };
  }
  return null;
}

export function capResultText(raw: string, machineName: string, sessionID?: string | null): string {
  if (Buffer.byteLength(raw, "utf8") <= MAX_RESULT_CHARS) return raw;
  const suffix = "\n\n[Result truncated at 200 KB — read the chat on " + (sessionID ? machineName + " (session " + sessionID + ")" : machineName) + ".]";
  const buf = Buffer.from(raw, "utf8");
  let cut = Math.max(0, MAX_RESULT_CHARS - Buffer.byteLength(suffix, "utf8"));
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString("utf8") + suffix;
}

export function validProjectIdentity(raw: unknown): ProjectIdentity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const s = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : null);
  return {
    rootCommit: typeof r.rootCommit === "string" && /^[0-9a-f]{40,64}$/i.test(r.rootCommit) ? r.rootCommit : null,
    remote: s(r.remote, 2000), remoteExpanded: s(r.remoteExpanded, 2000),
    repoRelHome: s(r.repoRelHome, 1000), sessionRelInRepo: s(r.sessionRelInRepo, 1000),
  };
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
        ...(typeof tv.text === "string" ? { text: tv.text.slice(0, MAX_PROMPT_CHARS) } : {}),
        sent: tv.sent === true,
        state,
        ...(typeof tv.finalText === "string" ? { finalText: tv.finalText.slice(0, MAX_RESULT_CHARS + 200) } : {}),
        ...(typeof tv.error === "string" ? { error: tv.error.slice(0, 2000) } : {}),
        delivered: tv.delivered === true,
        ...(tv.delivery === "parent_deleted" || tv.delivery === "parent_unlinked" ? { delivery: tv.delivery } : {}),
        ...(typeof tv.deliveredTo === "string" ? { deliveredTo: tv.deliveredTo } : {}),
        createdAt: typeof tv.createdAt === "number" ? tv.createdAt : Date.now(),
        updatedAt: typeof tv.updatedAt === "number" ? tv.updatedAt : Date.now(),
      };
    }
  }
  const state =
    r.state === "running" || r.state === "offline" || r.state === "completed" || r.state === "failed" || r.state === "cancelled"
      ? r.state
      : "starting";
  const git = r.git && typeof r.git === "object" ? (r.git as GitState) : r.git === null ? null : undefined;
  const project = validProjectIdentity(r.project);
  const optStr = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
  return {
    requestId: r.requestId,
    parentSessionID: r.parentSessionID,
    machineId: r.machineId,
    machineName: r.machineName,
    agent: r.agent,
    description: r.description,
    ...(optStr(r.model, 300) ? { model: optStr(r.model, 300) } : {}),
    ...(optStr(r.directory, 2000) ? { directory: optStr(r.directory, 2000) } : {}),
    ...(optStr(r.prompt, MAX_PROMPT_CHARS) ? { prompt: optStr(r.prompt, MAX_PROMPT_CHARS) } : {}),
    ...(project ? { project } : {}),
    parentRemoteLevel: typeof r.parentRemoteLevel === "number" ? r.parentRemoteLevel : 0,
    ...(optStr(r.reservationId, 200) ? { reservationId: optStr(r.reservationId, 200) } : {}),
    ...(optStr(r.remoteSessionID, 200) ? { remoteSessionID: optStr(r.remoteSessionID, 200) } : {}),
    ...(optStr(r.folder, 2000) ? { folder: optStr(r.folder, 2000) } : {}),
    ...(git !== undefined ? { git } : {}),
    state,
    ...(optStr(r.error, 2000) ? { error: optStr(r.error, 2000) } : {}),
    turns,
    ...(optStr(r.activeTurnId, 200) ? { activeTurnId: optStr(r.activeTurnId, 200) } : {}),
    ...(r.offlineNotified === true ? { offlineNotified: true } : {}),
    ...(r.stopRequested === true ? { stopRequested: true } : {}),
    ...(r.stopSent === true ? { stopSent: true } : {}),
    ...(optStr(r.readError, 500) ? { readError: optStr(r.readError, 500) } : {}),
    ...(typeof r.lastText === "string" ? { lastText: r.lastText.slice(0, MAX_RESULT_CHARS + 200) } : {}),
    ...(optStr(r.movedFromMachineId, 200) ? { movedFromMachineId: optStr(r.movedFromMachineId, 200) } : {}),
    ...(optStr(r.movedFromMachineName, 200) ? { movedFromMachineName: optStr(r.movedFromMachineName, 200) } : {}),
    ...(optStr(r.movedToMachineId, 200) ? { movedToMachineId: optStr(r.movedToMachineId, 200) } : {}),
    ...(optStr(r.movedToMachineName, 200) ? { movedToMachineName: optStr(r.movedToMachineName, 200) } : {}),
    ...(r.movedUnpaired === true ? { movedUnpaired: true } : {}),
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
        ...(typeof tv.promptText === "string" ? { promptText: tv.promptText.slice(0, MAX_PROMPT_CHARS) } : {}),
        ...(tv.posted === true ? { posted: true } : {}),
        createdAt: typeof tv.createdAt === "number" ? tv.createdAt : Date.now(),
        ...(tv.finalState === "completed" || tv.finalState === "error" || tv.finalState === "interrupted"
          ? { finalState: tv.finalState }
          : {}),
        ...(typeof tv.finalText === "string" ? { finalText: tv.finalText.slice(0, MAX_RESULT_CHARS + 200) } : {}),
        ...(typeof tv.finalError === "string" ? { finalError: tv.finalError.slice(0, 2000) } : {}),
        ...(typeof tv.finalAt === "number" ? { finalAt: tv.finalAt } : {}),
        ...(typeof tv.scanExhaustedAt === "number" && Number.isFinite(tv.scanExhaustedAt)
          ? { scanExhaustedAt: tv.scanExhaustedAt }
          : {}),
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
    ...(typeof r.scanCursor === "string" && r.scanCursor ? { scanCursor: r.scanCursor.slice(0, 4000) } : {}),
    ...(typeof r.lastText === "string" ? { lastText: r.lastText.slice(0, MAX_RESULT_CHARS + 200) } : {}),
    ...(typeof r.lastAssistantId === "string" ? { lastAssistantId: r.lastAssistantId.slice(0, 200) } : {}),
    ...(typeof r.messageCount === "number" && Number.isFinite(r.messageCount)
      ? { messageCount: Math.max(0, Math.floor(r.messageCount)) }
      : {}),
    ...(r.scanRegionHasAssistant === true ? { scanRegionHasAssistant: true } : {}),
    ...(typeof r.scanRegionText === "string" ? { scanRegionText: r.scanRegionText.slice(0, MAX_RESULT_CHARS + 200) } : {}),
    ...(typeof r.scanRegionError === "string" ? { scanRegionError: r.scanRegionError.slice(0, 2000) } : {}),
    ...(r.scanCapturedLastText === true ? { scanCapturedLastText: true } : {}),
    ...(typeof r.scanNewerFinalId === "string" && r.scanNewerFinalId
      ? { scanNewerFinalId: r.scanNewerFinalId.slice(0, 200) }
      : {}),
    ...(typeof r.readError === "string" && r.readError ? { readError: r.readError.slice(0, 500) } : {}),
    ...(r.adopted === true ? { adopted: true } : {}),
    createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : Date.now(),
  };
}

export function loadState(path: string): RemoteAgentsState {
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

export function saveState(path: string, state: RemoteAgentsState): void {
  writeJsonAtomic(path, state);
}

/** Keep the durable state bounded: drop the oldest finished records over the cap. */
export function pruneState(state: RemoteAgentsState): boolean {
  let changed = false;
  const outbound = Object.values(state.outbound);
  if (outbound.length > MAX_RECORDS) {
    const removable = outbound
      .filter((r) => {
        const turns = Object.values(r.turns);
        return turns.length > 0 && turns.every((t) => t.state !== "running" && (t.delivered || !!t.delivery));
      })
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const r of removable.slice(0, outbound.length - MAX_RECORDS)) {
      delete state.outbound[r.requestId];
      changed = true;
    }
  }
  const inbound = Object.values(state.inbound);
  if (inbound.length > MAX_RECORDS) {
    const removable = inbound
      .filter((r) => {
        const turns = Object.values(r.turns);
        return turns.length > 0 && turns.every((t) => !!t.finalState);
      })
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const r of removable.slice(0, inbound.length - MAX_RECORDS)) {
      delete state.inbound[r.callerId + ":" + r.requestId];
      changed = true;
    }
  }
  return changed;
}

export interface MovedMarksReader {
  markOf: (sessionID: string) => MoveMark | null;
}

export function createMovedMarksReader(sandbox: boolean, port: number): MovedMarksReader {
  const file = marksFilePath(sandbox, port);
  return {
    markOf(sessionID: string): MoveMark | null {
      try {
        return loadMarksFile(file).marks[sessionID] ?? null;
      } catch {
        return null;
      }
    },
  };
}
