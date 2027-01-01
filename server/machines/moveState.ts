/**
 * Persistent move records, destination journals, and session move marks.
 * Lives in the proxy state directory beside the machine identity file; sandbox
 * instances get their own per-port files like machines.sandbox-<port>.json.
 */

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { stateBaseDir } from "../auth";
import type { MoveFileLimits } from "./moveFiles";

export type MoveStep =
  | "waiting"
  | "preflight"
  | "files"
  | "session"
  | "mark"
  | "continue"
  | "done"
  | "failed"
  | "cancelled";

export interface OriginRepoRecord {
  path: string;
  dev: number;
  ino: number;
  rootCommit: string;
  /** Machine id that received the session when this original folder was left. */
  receivedBy?: string;
}

export type RestoreBlockReason = "missing" | "damaged" | "refused" | "no-space";

export interface RestoreBlock {
  machineId: string;
  machineName: string;
  reason: RestoreBlockReason;
  backupPath: string;
  backupPaths?: string[];
}

export interface MoveRecord {
  moveID: string;
  sessionID: string;
  from: string;
  to: string;
  fromName: string;
  toName: string;
  by: "user" | "agent";
  continue: boolean;
  instruction?: string;
  step: MoveStep;
  progress: number;
  error?: string;
  startedAt: number;
  updatedAt: number;
  importStarted?: boolean;
  role?: "source" | "destination";
  backupPath?: string;
  bytesDone?: number;
  bytesTotal?: number;
  phase?: string;
  notTransferredPath?: string;
  notTransferredSummary?: string[];
  transferredSummary?: string[];
  olderCopies?: OlderCopyInfo[];
  /** Internal: active source temp folder recorded for boot cleanup. */
  tempDir?: string;
  /** Proof of ownership for boot cleanup: path + device + inode written when created. */
  tempDirIdentity?: { path: string; dev: number; ino: number };
  /** Destination staging dir proof of ownership (path + device + inode). */
  stagingDir?: { path: string; dev: number; ino: number };
  /** Proxy process that owns this move (pid + /proc start time). */
  ownerPid?: number;
  ownerStart?: string;
  /** Source-side repository identity recorded for bring-back matching. */
  originRepo?: OriginRepoRecord;
  /** Absolute path of a project folder left on the destination because it changed. */
  leftAt?: string;
  /** Source side: an import that did not finish may have left a copy on the destination. */
  unfinishedCopy?: boolean;
  /** Failure classification: interrupted by restart, deliberate refusal, or error. */
  reason?: "interrupted" | "refused" | "error";
  /** A destination restore is pending and cannot succeed yet. */
  restoreBlock?: RestoreBlock;
  /** Optional limits chosen for this move (kept for retry). */
  limits?: MoveFileLimits;
}

export interface SessionStateSnapshot {
  count: number;
  lastMessageId: string | null;
  updated: number;
}

export interface OlderCopyInfo {
  sessionID: string;
  originalID: string;
  title: string;
  location: string | null;
  parentID?: string;
}

export interface MoveMark {
  movedTo?: string;
  movedFrom?: string;
  at: number;
  sessions?: Record<string, SessionStateSnapshot>;
}

export interface SentFileRecord {
  path: string;
  kind: "file" | "symlink";
  mode: number;
  size?: number;
  sha256?: string;
  link?: string;
  ignored: boolean;
}

export interface CheckoutFingerprint {
  head: string;
  branch: string | null;
  stagedTree: string;
  workTree: string;
  modes: Record<string, number>;
  /** Directory modes keyed by repo-relative directory path. */
  dirModes?: Record<string, number>;
}

export interface DepartureRecord extends CheckoutFingerprint {
  version: 1;
  sessionID: string;
  repoRoot: string;
  sessionRelInRepo: string;
  createdAt: number;
  sentFiles: SentFileRecord[];
  /** Optional NDJSON file backing modes/sentFiles for very large checkouts. */
  filesPath?: string;
  /** Set in memory when the backing file is missing its end marker/count. */
  incomplete?: boolean;
}

export interface MovesFile {
  version: 1;
  moves: MoveRecord[];
  incoming: Record<string, unknown>;
  departures: Record<string, DepartureRecord>;
}

export interface MarksFile {
  version: 1;
  marks: Record<string, MoveMark>;
}

export function moveStateDir(): string {
  return join(stateBaseDir(), "opencode-webui");
}

function instanceName(base: string, sandbox: boolean, port: number): string {
  return sandbox ? `${base}.sandbox-${port}.json` : `${base}.json`;
}

export function movesFilePath(sandbox: boolean, port: number): string {
  return join(moveStateDir(), instanceName("moves", sandbox, port));
}

export function marksFilePath(sandbox: boolean, port: number): string {
  return join(moveStateDir(), instanceName("moved", sandbox, port));
}

export function moveAgentFilePath(sandbox: boolean, port: number): string {
  return join(moveStateDir(), instanceName("move-agent", sandbox, port));
}

function ensureStateDir(): void {
  try {
    mkdirSync(moveStateDir(), { recursive: true, mode: 0o700 });
    chmodSync(moveStateDir(), 0o700);
  } catch {
    /* best effort */
  }
}

export function writeJsonAtomic(path: string, data: unknown): void {
  ensureStateDir();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch {
    /* best effort */
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const payload = new TextEncoder().encode(JSON.stringify(data, null, 2) + "\n");
    const fd = openSync(tmp, "wx", 0o600);
    try {
      let off = 0;
      while (off < payload.byteLength) {
        const n = writeSync(fd, payload, off, payload.byteLength - off);
        if (n <= 0) throw new Error("short write to move state");
        off += n;
      }
      chmodSync(tmp, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    try {
      const dfd = openSync(dirname(path), "r");
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch {
      /* directory fsync best effort */
    }
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    console.error("[webui] could not write move state:", err instanceof Error ? err.message : err);
  }
}

export function loadMovesFile(path: string): MovesFile {
  let parsed: unknown = null;
  try {
    if (existsSync(path)) parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* corrupt or unreadable — start fresh */
  }
  const root = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const moves: MoveRecord[] = [];
  if (Array.isArray(root.moves)) {
    for (const raw of root.moves) {
      const m = validMoveRecord(raw);
      if (m) moves.push(m);
    }
  }
  const incoming: Record<string, unknown> = {};
  if (root.incoming && typeof root.incoming === "object" && !Array.isArray(root.incoming)) {
    for (const [k, v] of Object.entries(root.incoming as Record<string, unknown>)) {
      if (v && typeof v === "object") incoming[k] = v;
    }
  }
  const departures: Record<string, DepartureRecord> = {};
  if (root.departures && typeof root.departures === "object" && !Array.isArray(root.departures)) {
    for (const raw of Object.values(root.departures as Record<string, unknown>)) {
      const d = validDeparture(raw);
      if (d) departures[d.sessionID] = d;
    }
  }
  return { version: 1, moves, incoming, departures };
}

function validDeparture(raw: unknown): DepartureRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  if (
    typeof d.sessionID !== "string" ||
    typeof d.repoRoot !== "string" ||
    typeof d.sessionRelInRepo !== "string" ||
    typeof d.head !== "string" ||
    (d.branch !== null && typeof d.branch !== "string") ||
    typeof d.stagedTree !== "string" ||
    typeof d.workTree !== "string"
  ) {
    return null;
  }
  const filesPath = typeof d.filesPath === "string" && d.filesPath.length > 0 ? d.filesPath : undefined;
  const modes: Record<string, number> = {};
  if (d.modes && typeof d.modes === "object" && !Array.isArray(d.modes)) {
    for (const [k, v] of Object.entries(d.modes as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isInteger(v) && v >= 0) modes[k] = v;
    }
  }
  const sentFiles: SentFileRecord[] = [];
  if (Array.isArray(d.sentFiles)) {
    for (const item of d.sentFiles) {
      if (!item || typeof item !== "object") continue;
      const f = item as Record<string, unknown>;
      if (
        typeof f.path !== "string" ||
        (f.kind !== "file" && f.kind !== "symlink") ||
        typeof f.mode !== "number" ||
        typeof f.ignored !== "boolean"
      ) {
        continue;
      }
      sentFiles.push({
        path: f.path,
        kind: f.kind,
        mode: f.mode,
        ...(typeof f.size === "number" ? { size: f.size } : {}),
        ...(typeof f.sha256 === "string" ? { sha256: f.sha256 } : {}),
        ...(typeof f.link === "string" ? { link: f.link } : {}),
        ignored: f.ignored,
      });
    }
  }
  return {
    version: 1,
    sessionID: d.sessionID,
    repoRoot: d.repoRoot,
    sessionRelInRepo: d.sessionRelInRepo,
    head: d.head,
    branch: d.branch,
    stagedTree: d.stagedTree,
    workTree: d.workTree,
    modes,
    sentFiles,
    createdAt: typeof d.createdAt === "number" ? d.createdAt : Date.now(),
    ...(filesPath ? { filesPath } : {}),
  };
}

function validIdentity(raw: unknown): { path: string; dev: number; ino: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== "string" || r.path.length === 0) return null;
  if (typeof r.dev !== "number" || !Number.isFinite(r.dev)) return null;
  if (typeof r.ino !== "number" || !Number.isFinite(r.ino)) return null;
  return { path: r.path, dev: r.dev, ino: r.ino };
}

function validOriginRepo(raw: unknown): OriginRepoRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== "string" || r.path.length === 0) return null;
  if (typeof r.dev !== "number" || !Number.isFinite(r.dev)) return null;
  if (typeof r.ino !== "number" || !Number.isFinite(r.ino)) return null;
  if (typeof r.rootCommit !== "string" || r.rootCommit.length === 0) return null;
  return {
    path: r.path,
    dev: r.dev,
    ino: r.ino,
    rootCommit: r.rootCommit,
    ...(typeof r.receivedBy === "string" && r.receivedBy.length > 0 ? { receivedBy: r.receivedBy } : {}),
  };
}

function validMoveLimits(raw: unknown): MoveFileLimits | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const limits: MoveFileLimits = {};
  if (typeof r.maxFileBytes === "number" && Number.isFinite(r.maxFileBytes) && r.maxFileBytes > 0) {
    limits.maxFileBytes = Math.floor(r.maxFileBytes);
  }
  if (typeof r.maxTotalBytes === "number" && Number.isFinite(r.maxTotalBytes) && r.maxTotalBytes > 0) {
    limits.maxTotalBytes = Math.floor(r.maxTotalBytes);
  }
  if (r.excludeImages === true) limits.excludeImages = true;
  return limits.maxFileBytes !== undefined || limits.maxTotalBytes !== undefined || limits.excludeImages === true
    ? limits
    : null;
}

function validRestoreBlock(raw: unknown): RestoreBlock | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const reason = r.reason;
  if (reason !== "missing" && reason !== "damaged" && reason !== "refused" && reason !== "no-space") return null;
  if (typeof r.machineId !== "string" || typeof r.machineName !== "string" || typeof r.backupPath !== "string") return null;
  const paths = Array.isArray(r.backupPaths)
    ? r.backupPaths.filter((p): p is string => typeof p === "string" && p.length > 0)
    : undefined;
  return {
    machineId: r.machineId,
    machineName: r.machineName,
    reason,
    backupPath: r.backupPath,
    ...(paths && paths.length > 0 ? { backupPaths: paths } : {}),
  };
}

function validMoveRecord(raw: unknown): MoveRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.moveID !== "string" || typeof m.sessionID !== "string") return null;
  if (typeof m.from !== "string" || typeof m.to !== "string") return null;
  if (typeof m.step !== "string") return null;
  const step = m.step as MoveStep;
  if (!["waiting", "preflight", "files", "session", "mark", "continue", "done", "failed", "cancelled"].includes(step)) {
    return null;
  }
  const by = m.by === "agent" ? "agent" : "user";
  return {
    moveID: m.moveID,
    sessionID: m.sessionID,
    from: m.from,
    to: m.to,
    fromName: typeof m.fromName === "string" ? m.fromName : "",
    toName: typeof m.toName === "string" ? m.toName : "",
    by,
    continue: m.continue === true,
    ...(typeof m.instruction === "string" ? { instruction: m.instruction } : {}),
    step,
    progress: typeof m.progress === "number" && Number.isFinite(m.progress) ? m.progress : 0,
    ...(typeof m.error === "string" ? { error: m.error } : {}),
    startedAt: typeof m.startedAt === "number" ? m.startedAt : Date.now(),
    updatedAt: typeof m.updatedAt === "number" ? m.updatedAt : Date.now(),
    ...(m.importStarted === true ? { importStarted: true } : {}),
    ...(m.role === "source" || m.role === "destination" ? { role: m.role } : {}),
    ...(typeof m.backupPath === "string" ? { backupPath: m.backupPath } : {}),
    ...(typeof m.bytesDone === "number" && Number.isFinite(m.bytesDone) ? { bytesDone: m.bytesDone } : {}),
    ...(typeof m.bytesTotal === "number" && Number.isFinite(m.bytesTotal) ? { bytesTotal: m.bytesTotal } : {}),
    ...(typeof m.phase === "string" ? { phase: m.phase } : {}),
    ...(typeof m.notTransferredPath === "string" ? { notTransferredPath: m.notTransferredPath } : {}),
    ...(Array.isArray(m.notTransferredSummary) ? { notTransferredSummary: m.notTransferredSummary.map(String) } : {}),
    ...(Array.isArray(m.transferredSummary) ? { transferredSummary: m.transferredSummary.map(String) } : {}),
    ...(typeof m.tempDir === "string" && m.tempDir.length > 0 ? { tempDir: m.tempDir } : {}),
    ...(validIdentity(m.tempDirIdentity) ? { tempDirIdentity: validIdentity(m.tempDirIdentity)! } : {}),
    ...(validIdentity(m.stagingDir) ? { stagingDir: validIdentity(m.stagingDir)! } : {}),
    ...(typeof m.ownerPid === "number" && Number.isInteger(m.ownerPid) && m.ownerPid > 0 ? { ownerPid: m.ownerPid } : {}),
    ...(typeof m.ownerStart === "string" && m.ownerStart.length > 0 ? { ownerStart: m.ownerStart } : {}),
    ...(validOriginRepo(m.originRepo) ? { originRepo: validOriginRepo(m.originRepo)! } : {}),
    ...(typeof m.leftAt === "string" && m.leftAt.length > 0 ? { leftAt: m.leftAt } : {}),
    ...(m.unfinishedCopy === true ? { unfinishedCopy: true } : {}),
    ...(m.reason === "interrupted" || m.reason === "refused" || m.reason === "error" ? { reason: m.reason } : {}),
    ...(validRestoreBlock(m.restoreBlock) ? { restoreBlock: validRestoreBlock(m.restoreBlock)! } : {}),
    ...(validMoveLimits(m.limits) ? { limits: validMoveLimits(m.limits)! } : {}),
    ...(() => {
      if (!Array.isArray(m.olderCopies)) return {};
      const olderCopies: OlderCopyInfo[] = [];
      for (const raw of m.olderCopies) {
        if (!raw || typeof raw !== "object") continue;
        const o = raw as Record<string, unknown>;
        if (typeof o.sessionID !== "string" || typeof o.originalID !== "string" || typeof o.title !== "string") continue;
        olderCopies.push({
          sessionID: o.sessionID,
          originalID: o.originalID,
          title: o.title,
          location: typeof o.location === "string" ? o.location : null,
          ...(typeof o.parentID === "string" ? { parentID: o.parentID } : {}),
        });
      }
      return olderCopies.length > 0 ? { olderCopies } : {};
    })(),
  };
}

function validSessionStateSnapshot(raw: unknown): SessionStateSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.count !== "number" || !Number.isFinite(s.count)) return null;
  if (typeof s.updated !== "number" || !Number.isFinite(s.updated)) return null;
  if (s.lastMessageId !== null && typeof s.lastMessageId !== "string") return null;
  return { count: Math.max(0, Math.floor(s.count)), lastMessageId: s.lastMessageId, updated: s.updated };
}

export function loadMarksFile(path: string): MarksFile {
  let parsed: unknown = null;
  try {
    if (existsSync(path)) parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* corrupt — start fresh */
  }
  const root = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const marks: Record<string, MoveMark> = {};
  if (root.marks && typeof root.marks === "object" && !Array.isArray(root.marks)) {
    for (const [id, raw] of Object.entries(root.marks as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      const mark: MoveMark = { at: typeof r.at === "number" ? r.at : Date.now() };
      if (typeof r.movedTo === "string" && r.movedTo.length > 0) mark.movedTo = r.movedTo;
      if (typeof r.movedFrom === "string" && r.movedFrom.length > 0) mark.movedFrom = r.movedFrom;
      if (r.sessions && typeof r.sessions === "object" && !Array.isArray(r.sessions)) {
        const sessions: Record<string, SessionStateSnapshot> = {};
        for (const [sid, rawSnap] of Object.entries(r.sessions as Record<string, unknown>)) {
          const snap = validSessionStateSnapshot(rawSnap);
          if (snap) sessions[sid] = snap;
        }
        if (Object.keys(sessions).length > 0) mark.sessions = sessions;
      }
      if (mark.movedTo || mark.movedFrom) marks[id] = mark;
    }
  }
  return { version: 1, marks };
}
