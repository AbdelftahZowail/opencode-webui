/**
 * Moving work between paired machines: files (git-aware), session transcript
 * with subagent children, durable marks, notes, continue prompt, and the
 * local agent bridge used by the managed engine plugin.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  openSync,
  readSync,
  chmodSync,
  fsyncSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isLoopbackHost, readBodyLimited } from "./transport";
import {
  copyFileIntoHandle,
  copyFileStreaming,
  createLimitBudget,
  estimateTreeBytes,
  extractTarSafely,
  fsyncDirectoriesSync,
  fsyncDirectorySync,
  fsyncPathsInParallel,
  hashFile,
  isInside,
  isKeyLikePath,
  pathExists,
  removeCreated,
  safeRelativePath,
  streamDirectoryForArchive,
  syncTreeDurable,
  writeTarFile,
  yieldEventLoop,
  type MoveFileLimits,
} from "./moveFiles";
import { MoveCancelledError, MoveHttpError, MoveRefusalError, isMoveRefusalMessage } from "./moveErrors";
import {
  copyFileAtomicSync,
  isMoveTempName,
  isMoveTempPathForMove,
  moveTempPathFor,
  removeOwnedTempSync,
  symlinkAtomicSync,
  type SyncTempHooks,
} from "./moveAtomic";
import { createPeerFiles, type PeerFilesApi } from "./movePeer";
import {
  destinationNotice,
  sourceNotice,
  type TransferReport,
} from "./moveNotes";
import {
  buildGitEnv,
  buildGitSnapshot,
  chooseNewBranchName,
  chooseWorktreePath,
  checkoutMatchesDeparture,
  deleteTempRef,
  fetchBundleToTempRef,
  findSensitiveBundlePaths,
  gitBlobSha256,
  gitCommonDir,
  gitIndexPath,
  gitListTreeEntries,
  gitObjectExists,
  gitReadBlob,
  gitRepoRoot,
  gitRootCommit,
  gitRun,
  gitWriteBlobToHandle,
  hasUnsupportedReuseCheckout,
  loadDepartureRecord,
  streamGitExtras,
  verifySentFileRecord,
  writeDepartureRecordFile,
  estimateCommittedHeadBytes,
  initRepoFromBundle,
  applyMoveRemotes,
  collectMoveRemotes,
  parseIncomingRemotes,
  inspectBranchRef,
  inspectDestinationRepo,
  inspectSourceGit,
  isShallowRepository,
  listKnownProjectDirs,
  remoteIdentitiesEqual,
  homeRelativePath,
  type GitSourceInfo,
  type MoveRemote,
  type RepoInspection,
} from "./moveGit";
import {
  loadMarksFile,
  loadMovesFile,
  marksFilePath,
  moveAgentFilePath,
  movesFilePath,
  writeJsonAtomic,
  type DepartureRecord,
  type MarksFile,
  type MoveMark,
  type MoveRecord,
  type MoveStep,
  type MovesFile,
  type OlderCopyInfo,
  type RestoreBlock,
  type RestoreBlockReason,
  type SentFileRecord,
  type SessionStateSnapshot,
} from "./moveState";


export const MOVE_PROTOCOL_VERSION = 2;
export const MOVE_DISK_MARGIN_BYTES = 5 * 1024 * 1024;

/**
 * Disk needs for a move. The temporary bundle is uncompressed (new working
 * blobs plus the old committed versions in it), so count both rather than one
 * compressed working-copy estimate.
 */
export function moveDiskRequirements(
  estimatedBytes: number,
  committedHeadBytes: number,
): { bundleBytes: number; sourceNeeded: number; destNeeded: number } {
  const working = Number.isFinite(estimatedBytes) && estimatedBytes > 0 ? estimatedBytes : 0;
  const committed = Number.isFinite(committedHeadBytes) && committedHeadBytes > 0 ? committedHeadBytes : 0;
  const bundleBytes = working + committed;
  return {
    bundleBytes,
    sourceNeeded: bundleBytes + MOVE_DISK_MARGIN_BYTES,
    destNeeded: bundleBytes + working + MOVE_DISK_MARGIN_BYTES,
  };
}

export interface MoveMachine {
  id: string;
  name: string;
  home: string;
  version?: string;
  platform?: string;
}

export interface MachineListPayload {
  self: { id: string; name: string; version: string; platform: string; home: string };
  machines: Array<Record<string, unknown>>;
}

export interface MoveDeps {
  sandbox: boolean;
  port: number;
  self: () => MoveMachine;
  machineList: () => MachineListPayload;
  /** Name of a machine the user unpaired on this machine, if any. */
  unpairedMachineName?: (machineId: string) => string | null;
  machineEncrypted: (machineId: string) => boolean;
  localRequest: (path: string, init?: RequestInit) => Promise<Response>;
  peerFetch: (machineId: string, path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
}

type TempFileJournalEntry = string | { path: string; dev?: number; ino?: number; link?: string };

interface IndexLockInfo {
  path: string;
  content: string;
  /** When the intent was journaled (before the lock file was created). */
  createdAt?: number;
  /** Filesystem owner uid of this proxy process. */
  uid?: number;
  dev?: number;
  ino?: number;
}

interface RepoOwnership {
  worktrees: string[];
  refs: Record<string, string>;
}

interface Journal {
  stageDir?: string;
  stagedFiles: string[];
  stagedBytes?: number;
  createdRoot?: string;
  /** Device+inode of the non-git target folder (same inode as createdRootTemp). */
  createdRootInode?: { dev: number; ino: number };
  /** Sibling temp folder for a non-git target: path recorded before mkdir, dev+ino after. */
  createdRootTemp?: { path: string; dev?: number; ino?: number };
  createdRepo?: {
    path: string;
    preexistedEmpty: boolean;
    sourceHead?: string;
    workCommit?: string;
    stagedTree?: string;
    branch?: string;
    createdInode?: { dev: number; ino: number };
  };
  /** Inodes of session directories this move created. */
  createdDirInodes?: Record<string, { dev: number; ino: number }>;
  /** True once destination files were applied (used by boot cleanup). */
  applied?: boolean;
  /** True once destination session import was entered (used by boot cleanup). */
  importing?: boolean;
  tempRef?: { repoRoot: string; ref: string };
  /** Our held .git/index.lock (recorded so a restart removes it only if still ours). */
  indexLock?: IndexLockInfo;
  reuse?: {
    repoRoot: string;
    backupDir: string;
    depHead: string;
    depBranch: string | null;
    branchChange?: { branch: string; existed: boolean; oldHead: string | null };
  };
  worktreeAttempt?: {
    repoRoot: string;
    path: string;
    branch: string | null;
    branchCreated: boolean;
    sourceHead?: string;
    workCommit?: string;
    stagedTree?: string;
    repoBefore?: RepoOwnership;
  };
  worktree?: { repoRoot: string; path: string };
  createdPaths: string[];
  createdPathsFile?: string;
  createdManifestPath?: string;
  /** Sibling temp files recorded before creation, with inode after creation. */
  tempFiles?: TempFileJournalEntry[];
  imported?: {
    order: string[];
    createdIds: string[];
    replacedIds: string[];
    backups: Array<{
      id: string;
      path: string;
      location: string | null;
      title?: string;
      parentID?: string | null;
      messagesFile?: string;
      stats?: ExportMessageStats;
      restored?: boolean;
      /** Existing or created older-copy chat holding this backup's messages. */
      olderCopyId?: string;
    }>;
    olderCopyIds?: string[];
    markPrev: MoveMark | null;
    markSet: boolean;
    noteAdded: boolean;
    /** Message id + hash evidence for chats this move imported or copied itself. */
    provenancePath?: string;
    /** True while a destination copy has been deleted but its backup was not restored yet. */
    restorePending?: boolean;
    restoreErrors?: string[];
    /** Fork intent journaled before /fork and its returned id, recorded before verifying. */
    forkAttempt?: {
      sourceId: string;
      sourceTitle: string;
      expectedTitle: string;
      parentID?: string | null;
      locationDir?: string | null;
      createdAt: number;
      forkId?: string;
      forkTitle?: string;
    };
    /** Fork chats left behind because cleanup could not safely delete them. */
    forkLeftovers?: string[];
  };
}

interface IncomingPlan {
  fileKind: "none" | "non-git" | "git";
  gitMode?: "worktree" | "create" | "reuse";
  repoRoot?: string;
  worktreePath?: string | null;
  branchName?: string | null;
  branchAction?: string | null;
  sourceBranch?: string | null;
  sourceHead?: string | null;
  sessionRelInRepo?: string;
  targetSessionDir: string;
  targetRepoRoot?: string;
  note?: string;
}

interface IncomingRecord {
  moveID: string;
  sessionID: string;
  fromId: string;
  fromName: string;
  fromHome: string;
  sourceSessionDir: string;
  sourceHome: string;
  sessionRelHome: string | null;
  targetSessionDir: string;
  noFiles: boolean;
  by: "user" | "agent";
  continue: boolean;
  instruction?: string;
  createdAt: number;
  plan: IncomingPlan;
  knownShas: string[];
  journal: Journal;
  backupPath?: string;
  olderCopies?: OlderCopyInfo[];
  ownerPid?: number;
  ownerStart?: string;
  /** Set when a newer plan for the same chat was accepted; removes destructive rights. */
  supersededBy?: string;
}

export interface ReuseAppliedExpectation {
  kind: "file" | "symlink" | "deleted";
  sha256?: string;
  link?: string;
}

export interface ReuseBackupEntry {
  path: string;
  kind: "file" | "symlink";
  mode: number;
  size?: number;
  sha256: string;
  link?: string;
  backupFile: string;
  /** What this apply writes (or null for deletion), recorded before mutation. */
  after?: ReuseAppliedExpectation;
}

export interface ReuseCreatedEntry {
  path: string;
  kind: "file" | "symlink";
  sha256?: string;
  link?: string;
}

export interface ReuseBackupManifest {
  version: 1;
  moveID: string;
  sessionID: string;
  repoRoot: string;
  createdAt: number;
  depHead: string;
  depBranch: string | null;
  sourceHead?: string;
  sourceBranch?: string | null;
  branchChange?: { branch: string; existed: boolean; oldHead: string | null };
  indexPath: string;
  indexExisted: boolean;
  indexBackup: string | null;
  indexMode?: number;
  entries: ReuseBackupEntry[];
  createdPaths: string[];
  /** Expected content of paths this apply creates, recorded before writing. */
  createdEntries?: ReuseCreatedEntry[];
  createdDirs: string[];
  /** Original/applied modes of existing directories this apply changes. */
  dirModes?: Record<string, { original: number; applied: number }>;
  end: { kind: "end"; count: number };
}

interface ActiveMove {
  record: MoveRecord;
  abort: AbortController;
  cancelRequested: boolean;
  plan?: IncomingPlan;
  report?: TransferReport;
  tempDir?: string | null;
  finished?: boolean;
  uploadedBytes?: number;
  committedUploaded?: number;
  lastProgressSave?: number;
  lastProgressEmit?: number;
}

type ArchiveEntryLike = { abs: string; name: string };
const AGENT_DEFAULT_PROMPT = "Briefly say what was in flight, then continue.";
const MOVE_ID_RE = /^mov_[A-Za-z0-9_-]{8,64}$/;

/** Linux /proc start time (field 22) for a live (non-zombie) pid, else null. */
function procStartTime(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const parts = stat.slice(close + 2).trim().split(/\s+/);
    if (!parts[0] || parts[0] === "Z" || parts[0] === "X") return null;
    return parts[19] ?? null;
  } catch {
    return null;
  }
}

function currentOwnerFields(): { ownerPid: number; ownerStart?: string } {
  const start = procStartTime(process.pid);
  return { ownerPid: process.pid, ...(start ? { ownerStart: start } : {}) };
}

/** True only when the record names its owner process and that exact process is gone. */
function ownerProvablyDead(rec: { ownerPid?: unknown; ownerStart?: unknown } | null | undefined): boolean {
  if (!rec) return false;
  const pid = rec.ownerPid;
  const start = rec.ownerStart;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (typeof start !== "string" || start.length === 0) return false;
  // A live process that is not ours answers EPERM to signal 0: that still
  // means the process exists and the owner is not provably dead.
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH") return true;
    return false;
  }
  if (process.platform !== "linux") return false;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // Disappeared in between = dead; EACCES/EPERM (hidepid) means it exists.
    return code === "ENOENT" || code === "ESRCH";
  }
  const close = stat.lastIndexOf(")");
  if (close < 0) return false;
  const parts = stat.slice(close + 2).trim().split(/\s+/);
  if (parts[0] === "Z" || parts[0] === "X") return true;
  const now = parts[19] ?? null;
  if (now === null) return false;
  return now !== start;
}

const SOURCE_TEMP_MARKER = ".webui-move-id";

type CaptureName = "info" | "messages";

interface JsonFrame {
  type: "object" | "array";
  state: "key" | "colon" | "value" | "scalar" | "comma";
  path: string;
  key?: string;
  captureName?: CaptureName;
}

/** Minimal streaming JSON scanner that finds $.info/$.messages (or $.data.*) raw ranges. */
class JsonCaptureParser {
  private stack: JsonFrame[] = [];
  private inString = false;
  private escaped = false;
  private stringIsKey = false;
  private stringBuf = "";

  activeCaptureName(): CaptureName | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const cap = this.stack[i]!.captureName;
      if (cap) return cap;
    }
    return null;
  }

  feed(chunk: Uint8Array): Array<{ name: CaptureName; start: number; end: number }> {
    const segments: Array<{ name: CaptureName; start: number; end: number }> = [];
    let segStart = this.activeCaptureName() ? 0 : -1;
    for (let i = 0; i < chunk.byteLength; i++) {
      const b = chunk[i]!;
      const before = this.activeCaptureName();
      this.consumeByte(b);
      const after = this.activeCaptureName();
      if (before === null && after !== null) {
        segStart = i;
      } else if (before !== null && after === null) {
        if (segStart >= 0) segments.push({ name: before, start: segStart, end: i + 1 });
        segStart = -1;
      } else if (before !== null && after !== null && before !== after) {
        if (segStart >= 0) segments.push({ name: before, start: segStart, end: i + 1 });
        segStart = i;
      }
    }
    const active = this.activeCaptureName();
    if (active && segStart >= 0 && segStart < chunk.byteLength) {
      segments.push({ name: active, start: segStart, end: chunk.byteLength });
    }
    return segments;
  }

  private consumeByte(b: number): void {
    if (this.inString) {
      if (this.escaped) {
        this.escaped = false;
        if (this.stringIsKey) this.stringBuf += String.fromCharCode(b);
        return;
      }
      if (b === 0x5c) {
        this.escaped = true;
        return;
      }
      if (b === 0x22) {
        this.inString = false;
        const top = this.stack[this.stack.length - 1];
        if (this.stringIsKey && top && top.type === "object") {
          top.key = this.stringBuf;
          top.state = "colon";
        } else if (top && top.state === "value") {
          top.state = "comma";
        }
        this.stringIsKey = false;
        this.stringBuf = "";
        return;
      }
      if (this.stringIsKey) this.stringBuf += String.fromCharCode(b);
      return;
    }
    if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) return;
    const top = this.stack[this.stack.length - 1];
    if (!top) {
      if (b === 0x7b) this.stack.push({ type: "object", state: "key", path: "$" });
      else if (b === 0x5b) this.stack.push({ type: "array", state: "value", path: "$" });
      return;
    }
    if (top.type === "object") {
      if (top.state === "key") {
        if (b === 0x7d) {
          this.stack.pop();
          return;
        }
        if (b === 0x22) {
          this.inString = true;
          this.stringIsKey = true;
          this.stringBuf = "";
        }
        return;
      }
      if (top.state === "colon") {
        if (b === 0x3a) top.state = "value";
        return;
      }
      if (top.state === "value") {
        const key = top.key ?? "";
        let cap: CaptureName | null = null;
        if ((top.path === "$" || top.path === "$.data") && (key === "info" || key === "messages")) {
          cap = key;
        }
        if (b === 0x7b || b === 0x5b) {
          const childPath = top.path === "$" ? `$.${key}` : `${top.path}.${key}`;
          const frame: JsonFrame =
            b === 0x7b
              ? { type: "object", state: "key", path: childPath }
              : { type: "array", state: "value", path: childPath };
          if (cap) frame.captureName = cap;
          this.stack.push(frame);
          top.state = "comma";
          top.key = undefined;
          return;
        }
        if (b === 0x22) {
          this.inString = true;
          this.stringIsKey = false;
          this.stringBuf = "";
          top.state = "comma";
          top.key = undefined;
          return;
        }
        top.state = "scalar";
        return;
      }
      if (top.state === "scalar") {
        if (b === 0x2c) {
          top.state = "key";
          top.key = undefined;
        } else if (b === 0x7d) {
          this.stack.pop();
        }
        return;
      }
      if (top.state === "comma") {
        if (b === 0x2c) {
          top.state = "key";
          top.key = undefined;
        } else if (b === 0x7d) {
          this.stack.pop();
        }
      }
      return;
    }
    // array
    if (top.state === "value") {
      if (b === 0x5d) {
        this.stack.pop();
        return;
      }
      if (b === 0x7b) {
        this.stack.push({ type: "object", state: "key", path: `${top.path}[]` });
        top.state = "comma";
        return;
      }
      if (b === 0x5b) {
        this.stack.push({ type: "array", state: "value", path: `${top.path}[]` });
        top.state = "comma";
        return;
      }
      if (b === 0x22) {
        this.inString = true;
        this.stringIsKey = false;
        this.stringBuf = "";
        top.state = "comma";
        return;
      }
      top.state = "scalar";
      return;
    }
    if (top.state === "scalar") {
      if (b === 0x2c) top.state = "value";
      else if (b === 0x5d) this.stack.pop();
      return;
    }
    if (top.state === "comma") {
      if (b === 0x2c) top.state = "value";
      else if (b === 0x5d) this.stack.pop();
    }
  }
}


export interface ExportMessageStats {
  /** Total messages in the export, including move notes. */
  total: number;
  /** Messages excluding move-generated synthetic notes. */
  count: number;
  lastMessageId: string | null;
  updated: number;
  lastAnyId: string | null;
}

class MessageStatsScanner {
  private decoder = new TextDecoder("utf-8");
  private stack: Array<{ kind: "obj" | "arr"; expectKey: boolean; currentKey?: string; parentKey?: string }> = [];
  private inString = false;
  private escaped = false;
  private stringRaw = "";
  private stringIsKey = false;
  private scalar = "";
  private elem: { id: string | null; type: string; textPrefix: string; time: number } | null = null;
  private elemFrame: { kind: "obj" | "arr"; expectKey: boolean; currentKey?: string; parentKey?: string } | null = null;
  total = 0;
  count = 0;
  lastMessageId: string | null = null;
  updated = 0;
  lastAnyId: string | null = null;

  feed(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    for (const ch of text) this.consume(ch);
  }

  finish(): void {
    const rest = this.decoder.decode();
    for (const ch of rest) this.consume(ch);
    if (this.scalar) this.finishScalar();
  }

  private current() {
    return this.stack[this.stack.length - 1];
  }

  private decodeString(raw: string): string {
    try {
      return JSON.parse(`"${raw}"`) as string;
    } catch {
      return raw;
    }
  }

  private finishString(): void {
    const value = this.decodeString(this.stringRaw);
    this.stringRaw = "";
    const top = this.current();
    if (!top) return;
    if (this.stringIsKey) {
      if (top.kind === "obj") {
        top.currentKey = value;
        top.expectKey = false;
      }
      return;
    }
    if (top.kind !== "obj" || !top.currentKey) return;
    if (top === this.elemFrame && this.elem) {
      if (top.currentKey === "id") this.elem.id = value;
      else if (top.currentKey === "type") this.elem.type = value;
      else if (top.currentKey === "text") this.elem.textPrefix = value.slice(0, 64);
    }
  }

  private finishScalar(): void {
    const raw = this.scalar;
    this.scalar = "";
    if (!raw) return;
    const top = this.current();
    if (!top || top.kind !== "obj" || !top.currentKey) return;
    if (this.stack.length === 3 && top.parentKey === "time" && this.elem && this.stack[1] === this.elemFrame) {
      if (top.currentKey === "created" || top.currentKey === "updated") {
        const n = Number(raw);
        if (Number.isFinite(n) && n > this.elem.time) this.elem.time = n;
      }
    }
  }

  private finishElement(): void {
    const elem = this.elem;
    this.elem = null;
    this.elemFrame = null;
    if (!elem) return;
    this.total++;
    if (elem.id) this.lastAnyId = elem.id;
    const moveNote = elem.type === "synthetic" && elem.textPrefix.includes("webui-move");
    if (!moveNote) {
      this.count++;
      if (elem.id) this.lastMessageId = elem.id;
      if (elem.time > this.updated) this.updated = elem.time;
    }
  }

  private consume(ch: string): void {
    if (this.inString) {
      if (this.escaped) {
        this.stringRaw += ch;
        this.escaped = false;
      } else if (ch === "\\") {
        this.stringRaw += ch;
        this.escaped = true;
      } else if (ch === '"') {
        this.inString = false;
        this.finishString();
      } else {
        this.stringRaw += ch;
      }
      return;
    }
    if (this.scalar) {
      if (
        ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === "," || ch === "]" ||
        ch === "}" || ch === ":" || ch === "{" || ch === "[" || ch === '"'
      ) {
        this.finishScalar();
      } else {
        this.scalar += ch;
        return;
      }
    }
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") return;
    if (ch === '"') {
      this.inString = true;
      this.escaped = false;
      this.stringRaw = "";
      const top = this.current();
      this.stringIsKey = !!(top && top.kind === "obj" && top.expectKey);
      return;
    }
    if (ch === "{") {
      const parent = this.current();
      const parentKey = parent && parent.kind === "obj" ? parent.currentKey : undefined;
      const frame = { kind: "obj" as const, expectKey: true, currentKey: undefined, parentKey };
      this.stack.push(frame);
      if (this.stack.length === 2 && this.stack[0]?.kind === "arr") {
        this.elem = { id: null, type: "", textPrefix: "", time: 0 };
        this.elemFrame = frame;
      }
      return;
    }
    if (ch === "[") {
      const parent = this.current();
      const parentKey = parent && parent.kind === "obj" ? parent.currentKey : undefined;
      this.stack.push({ kind: "arr", expectKey: false, parentKey });
      return;
    }
    if (ch === "}" || ch === "]") {
      const popped = this.stack.pop();
      if (ch === "}" && popped && popped === this.elemFrame) this.finishElement();
      return;
    }
    if (ch === ",") {
      const top = this.current();
      if (top && top.kind === "obj") {
        top.expectKey = true;
        top.currentKey = undefined;
      }
      return;
    }
    if (ch === ":") return;
    this.scalar = ch;
  }
}

/** Stream an engine export response body, splitting info (small) and raw messages bytes to disk. */
async function splitSessionExportResponse(
  res: Response,
  messagesOutPath: string,
  opts: { signal?: AbortSignal; onBytes?: (n: number) => void } = {},
): Promise<{ info: Record<string, unknown>; messagesBytes: number; stats: ExportMessageStats }> {
  if (!res.body) throw new Error("session export response had no body");
  const fh = await open(messagesOutPath, "w", 0o600);
  const parser = new JsonCaptureParser();
  const statsScanner = new MessageStatsScanner();
  const infoChunks: Uint8Array[] = [];
  let infoBytes = 0;
  let messagesBytes = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      if (opts.signal?.aborted) throw new Error("aborted");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const segments = parser.feed(value);
      for (const seg of segments) {
        const slice = value.subarray(seg.start, seg.end);
        if (seg.name === "info") {
          if (infoBytes + slice.byteLength > 64 * 1024 * 1024) throw new Error("session info too large");
          infoChunks.push(slice.slice());
          infoBytes += slice.byteLength;
        } else {
          statsScanner.feed(slice);
          let off = 0;
          while (off < slice.byteLength) {
            const w = await fh.write(slice, off, slice.byteLength - off);
            if (w.bytesWritten <= 0) throw new Error("could not write session messages");
            off += w.bytesWritten;
          }
          messagesBytes += slice.byteLength;
          opts.onBytes?.(messagesBytes);
        }
      }
      await yieldEventLoop();
    }
  } finally {
    await fh.close().catch(() => undefined);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  if (infoBytes === 0) throw new Error("session export had no info object");
  if (messagesBytes === 0) throw new Error("session export had no messages array");
  statsScanner.finish();
  const infoRaw = Buffer.concat(infoChunks.map((c) => Buffer.from(c))).toString("utf8");
  let info: unknown;
  try {
    info = JSON.parse(infoRaw);
  } catch {
    throw new Error("session export info was not valid JSON");
  }
  if (!info || typeof info !== "object" || Array.isArray(info)) throw new Error("session export info was not an object");
  return {
    info: info as Record<string, unknown>,
    messagesBytes,
    stats: {
      total: statsScanner.total,
      count: statsScanner.count,
      lastMessageId: statsScanner.lastMessageId,
      updated: statsScanner.updated,
      lastAnyId: statsScanner.lastAnyId,
    },
  };
}

export interface PeerIdentity {
  id: string;
  encrypted: boolean;
}

export interface MoveAuthedOpts {
  trusted?: boolean;
  peer?: PeerIdentity;
}

export interface MovesManager {
  handlePublicRoute: (req: Request, url: URL, srv: { requestIP(req: Request): { address: string } | null }) => Promise<Response | null>;
  handleAuthedRoute: (req: Request, url: URL, srv: unknown, opts: MoveAuthedOpts) => Promise<Response | null>;
}

const repoLockChains = new Map<string, Promise<void>>();
const MAX_TEMP_FILE_ATTEMPTS = 32;

function isTempExistsError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "EEXIST";
}

async function repoLockKeyFor(repoRoot: string): Promise<string> {
  let base = repoRoot;
  try {
    const common = await gitCommonDir(repoRoot);
    if (common) base = common;
  } catch {
    /* fall back to the repository root */
  }
  try {
    return realpathSync(base);
  } catch {
    return resolve(base);
  }
}

/**
 * One in-process mutex per real repository common dir (shared by all linked
 * worktrees of the same git dir). Waiting is abortable so cancels/timeouts
 * never deadlock; the lock is always released in finally.
 */
export async function withRepoLock<T>(
  repoRoot: string | undefined,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!repoRoot) return fn();
  if (signal?.aborted) throw new MoveHttpError(409, "move cancelled while waiting for repository lock");
  const key = await repoLockKeyFor(repoRoot);
  const prev = repoLockChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.catch(() => undefined).then(() => mine);
  repoLockChains.set(key, chained);
  let cleanup = (): void => {};
  let acquired = false;
  try {
    await new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolveWait();
      };
      const abort = (): void => {
        if (settled) return;
        settled = true;
        rejectWait(new MoveHttpError(409, "move cancelled while waiting for repository lock"));
      };
      if (signal) {
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        cleanup = () => signal.removeEventListener("abort", abort);
      }
      prev.catch(() => undefined).then(() => {
        if (settled) return;
        if (signal?.aborted) {
          abort();
          return;
        }
        finish();
      });
    });
    if (signal?.aborted) throw new MoveHttpError(409, "move cancelled while waiting for repository lock");
    acquired = true;
    return await fn();
  } finally {
    cleanup();
    release();
    if (acquired && repoLockChains.get(key) === chained) repoLockChains.delete(key);
  }
}

export function createMoves(deps: MoveDeps): MovesManager {
  const movesFile: MovesFile = loadMovesFile(movesFilePath(deps.sandbox, deps.port));
  if (!movesFile.departures) movesFile.departures = {};
  const departures: Record<string, DepartureRecord> = movesFile.departures;
  const marksFile: MarksFile = loadMarksFile(marksFilePath(deps.sandbox, deps.port));
  const incomingMap = movesFile.incoming as Record<string, IncomingRecord>;
  const activeMoves = new Map<string, ActiveMove>();
  const importRestoreChains = new Map<string, Promise<string | null>>();
  // In-memory liveness only: retirement never decides an upload or import is
  // stale by the clock.
  const liveTransfers = new Map<string, number>();
  const liveImports = new Map<string, { startedAt: number; deadline: number }>();
  const liveApplies = new Set<string>();
  interface ImportCallContext {
    kind: "import";
    controller: AbortController;
    timeoutMs: number;
    deadline: number;
    timedOut: boolean;
  }
  interface UndoCallContext {
    kind: "undo";
    timeoutMs: number;
  }
  type EngineCallContext = ImportCallContext | UndoCallContext;
  const importCallContext = new AsyncLocalStorage<EngineCallContext>();
  function beginLiveTransfer(moveID: string): void {
    liveTransfers.set(moveID, (liveTransfers.get(moveID) ?? 0) + 1);
  }
  function endLiveTransfer(moveID: string): void {
    const next = (liveTransfers.get(moveID) ?? 1) - 1;
    if (next > 0) liveTransfers.set(moveID, next);
    else liveTransfers.delete(moveID);
  }
  // A session is reserved synchronously before the first await in startMove so
  // concurrent moves/bring-backs cannot both pass the active check.
  const moveReservations = new Map<string, string>();

  // Rotate a per-boot agent bearer token in a 0600 state file.
  const agentToken = randomBytes(32).toString("base64url");
  // Per-boot secret so only the move manager's own local engine calls bypass
  // the moved-away session route guard.
  const internalHeaderToken = randomBytes(32).toString("base64url");
  writeJsonAtomic(moveAgentFilePath(deps.sandbox, deps.port), {
    url: `http://127.0.0.1:${deps.port}`,
    token: agentToken,
    stateFile: deps.sandbox ? `machines.sandbox-${deps.port}.json` : "machines.json",
  });

  const peerFiles: PeerFilesApi = createPeerFiles({
    self: deps.self,
    machineList: deps.machineList,
    peerFetch: deps.peerFetch,
    sessionDirectory: (sessionID) => sessionDirectory(sessionID),
  });

  function saveMoves(): void {
    movesFile.incoming = incomingMap;
    movesFile.departures = departures;
    writeJsonAtomic(movesFilePath(deps.sandbox, deps.port), movesFile);
  }

  function unpairedTargetMessage(machineId: string, sessionID: string): string | null {
    const name = deps.unpairedMachineName?.(machineId)?.trim();
    if (!name) return null;
    const original = marksFile.marks[sessionID]?.movedFrom === machineId;
    return original
      ? `${name} is no longer connected to this machine. Pair it again to bring the chat back.`
      : `${name} is no longer connected to this machine. Pair it again to move the chat there.`;
  }

  function saveMarks(): void {
    writeJsonAtomic(marksFilePath(deps.sandbox, deps.port), marksFile);
  }

  function tempEntryOf(
    entry: TempFileJournalEntry | null | undefined,
  ): { path: string; dev?: number; ino?: number; link?: string } | null {
    if (typeof entry === "string") return { path: entry };
    if (entry && typeof entry === "object" && typeof entry.path === "string") return entry;
    return null;
  }

  function findJournalTempIndex(list: TempFileJournalEntry[], tempPath: string): number {
    for (let i = list.length - 1; i >= 0; i--) {
      if (tempEntryOf(list[i])?.path === tempPath) return i;
    }
    return -1;
  }

  function recordJournalTemp(j: Journal, tempPath: string, linkTarget?: string): void {
    if (!Array.isArray(j.tempFiles)) j.tempFiles = [];
    j.tempFiles.push({ path: tempPath, ...(linkTarget !== undefined ? { link: linkTarget } : {}) });
    // Durable journal write before the temp file is created or any target is touched.
    saveMoves();
  }

  function markJournalTempCreated(j: Journal, tempPath: string, dev: number, ino: number): void {
    if (!Array.isArray(j.tempFiles)) j.tempFiles = [];
    const idx = findJournalTempIndex(j.tempFiles, tempPath);
    const prev = idx >= 0 ? tempEntryOf(j.tempFiles[idx]) : null;
    const rec = {
      path: tempPath,
      dev,
      ino,
      ...(prev && typeof prev.link === "string" ? { link: prev.link } : {}),
    };
    if (idx >= 0) j.tempFiles[idx] = rec;
    else j.tempFiles.push(rec);
    saveMoves();
  }

  function discardJournalTemp(j: Journal, tempPath: string): void {
    if (!Array.isArray(j.tempFiles)) return;
    const idx = findJournalTempIndex(j.tempFiles, tempPath);
    if (idx < 0) return;
    j.tempFiles.splice(idx, 1);
    saveMoves();
  }

  function forgetJournalTemp(j: Journal, tempPath: string): void {
    if (!Array.isArray(j.tempFiles)) return;
    const idx = findJournalTempIndex(j.tempFiles, tempPath);
    if (idx >= 0) j.tempFiles.splice(idx, 1);
  }

  function recordJournalTemps(j: Journal, tempPaths: string[]): void {
    if (!Array.isArray(j.tempFiles)) j.tempFiles = [];
    for (const tempPath of tempPaths) j.tempFiles.push({ path: tempPath });
    saveMoves();
  }

  function markJournalTempsCreated(j: Journal, entries: Array<{ path: string; dev: number; ino: number }>): void {
    if (!Array.isArray(j.tempFiles)) j.tempFiles = [];
    for (const entry of entries) {
      const idx = findJournalTempIndex(j.tempFiles, entry.path);
      const prev = idx >= 0 ? tempEntryOf(j.tempFiles[idx]) : null;
      const rec = {
        path: entry.path,
        dev: entry.dev,
        ino: entry.ino,
        ...(prev && typeof prev.link === "string" ? { link: prev.link } : {}),
      };
      if (idx >= 0) j.tempFiles[idx] = rec;
      else j.tempFiles.push(rec);
    }
    saveMoves();
  }

  function forgetJournalTemps(j: Journal, tempPaths: string[]): void {
    if (!Array.isArray(j.tempFiles)) return;
    const set = new Set(tempPaths);
    j.tempFiles = j.tempFiles.filter((entry) => {
      const rec = tempEntryOf(entry);
      return !rec || !set.has(rec.path);
    });
  }

  function journalTempHooks(j: Journal): SyncTempHooks {
    return {
      beforeTemp: (tempPath, linkTarget) => recordJournalTemp(j, tempPath, linkTarget),
      createdTemp: (tempPath, dev, ino) => markJournalTempCreated(j, tempPath, dev, ino),
      discardTemp: (tempPath) => discardJournalTemp(j, tempPath),
      afterTemp: (tempPath) => forgetJournalTemp(j, tempPath),
      beforeTemps: (tempPaths) => recordJournalTemps(j, tempPaths),
      createdTemps: (entries) => markJournalTempsCreated(j, entries),
      afterTemps: (tempPaths) => forgetJournalTemps(j, tempPaths),
    };
  }

  function recordIncomingTemp(incoming: IncomingRecord, tempPath: string, linkTarget?: string): void {
    recordJournalTemp(incoming.journal, tempPath, linkTarget);
  }




  function incomingTempHooks(incoming: IncomingRecord): SyncTempHooks {
    return journalTempHooks(incoming.journal);
  }

  function removeRecordedTemp(moveID: string, entry: TempFileJournalEntry | string): boolean {
    const rec = tempEntryOf(entry);
    if (!rec) return false;
    const p = rec.path;
    if (typeof p !== "string" || !isMoveTempPathForMove(p, moveID)) return false;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return false;
    }
    const hasDev = typeof rec.dev === "number";
    const hasIno = typeof rec.ino === "number";
    if (st.isSymbolicLink()) {
      // A symlink is ours only when the target recorded before creation still matches.
      if (typeof rec.link !== "string") return false;
      let actual = "";
      try {
        actual = readlinkSync(p);
      } catch {
        return false;
      }
      if (actual !== rec.link) return false;
      if (hasDev && st.dev !== rec.dev) return false;
      if (hasIno && st.ino !== rec.ino) return false;
      if (hasDev !== hasIno) return false;
    } else if (st.isFile()) {
      if (hasDev || hasIno) {
        // Inode is recorded before the first byte; when present it must match.
        if (!hasDev || !hasIno || st.dev !== rec.dev || st.ino !== rec.ino) return false;
      } else if (st.size !== 0) {
        // Crash before the inode record: only an empty file is certainly ours.
        return false;
      }
    } else {
      return false;
    }
    try {
      unlinkSync(p);
      return true;
    } catch {
      return false;
    }
  }

  function removeRecordedTempDir(
    moveID: string,
    rec: { path?: string; dev?: number; ino?: number } | null | undefined,
  ): boolean {
    if (!rec || typeof rec.path !== "string" || !isMoveTempPathForMove(rec.path, moveID)) return false;
    if (typeof rec.dev !== "number" || typeof rec.ino !== "number") return false;
    let st;
    try {
      st = lstatSync(rec.path);
    } catch {
      return false;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (st.dev !== rec.dev || st.ino !== rec.ino) return false;
    try {
      rmSync(rec.path, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  const INDEX_LOCK_EMPTY_WINDOW_MS = 60_000;

  type IndexLockOwnership = "ours" | "empty-intent" | "absent" | "foreign";

  /**
   * Who owns the file at the recorded lock path? "ours" needs the exact
   * content we journaled; "empty-intent" is an empty file at that path made by
   * the same uid within the window right after our journaled intent (only
   * accepted when allowEmpty is set, e.g. at startup).
   */
  function indexLockOwnership(lock: IndexLockInfo, allowEmpty: boolean): IndexLockOwnership {
    let st;
    try {
      st = lstatSync(lock.path);
    } catch (err) {
      return (err as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "absent" : "foreign";
    }
    if (!st.isFile() || st.isSymbolicLink()) return "foreign";
    let content = "";
    try {
      content = readFileSync(lock.path, "utf8");
    } catch {
      return "foreign";
    }
    if (content === lock.content) return "ours";
    if (allowEmpty && st.size === 0) {
      if (typeof lock.uid !== "number" || st.uid !== lock.uid) return "foreign";
      if (typeof lock.createdAt !== "number" || !Number.isFinite(lock.createdAt)) return "foreign";
      if (st.mtimeMs < lock.createdAt - 5000 || st.mtimeMs > lock.createdAt + INDEX_LOCK_EMPTY_WINDOW_MS) return "foreign";
      return "empty-intent";
    }
    return "foreign";
  }

  async function acquireIndexLock(repoRoot: string, moveID: string, j: Journal): Promise<IndexLockInfo | null> {
    const indexPath = await gitIndexPath(repoRoot).catch(() => "");
    if (!indexPath) return null;
    const path = `${indexPath}.lock`;
    const content = `webui-move ${moveID} ${randomBytes(8).toString("hex")}\n`;
    const intent: IndexLockInfo = {
      path,
      content,
      createdAt: Date.now(),
      ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}),
    };
    // Write the intent durably BEFORE creating the lock file.
    j.indexLock = intent;
    saveMoves();
    const clearIntent = (): void => {
      if (j.indexLock?.path === intent.path && j.indexLock?.content === intent.content) {
        j.indexLock = undefined;
        saveMoves();
      }
    };
    let fd: number | null = null;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch {
      clearIntent();
      return null;
    }
    try {
      const data = new TextEncoder().encode(content);
      let off = 0;
      while (off < data.byteLength) {
        const n = writeSync(fd, data, off, data.byteLength - off);
        if (n <= 0) throw new Error("short write to index lock");
        off += n;
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      const st = lstatSync(path);
      j.indexLock = { ...intent, dev: st.dev, ino: st.ino };
      saveMoves();
      return j.indexLock;
    } catch {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { unlinkSync(path); } catch { /* ignore */ }
      clearIntent();
      return null;
    }
  }

  function lockAllowsRestore(lock: IndexLockInfo): boolean {
    const state = indexLockOwnership(lock, true);
    return state === "ours" || state === "empty-intent";
  }

  /** Removes the lock only while it is still the one we made (live cleanup). */
  function releaseIndexLock(lock: IndexLockInfo | undefined): void {
    if (!lock) return;
    if (indexLockOwnership(lock, false) !== "ours") return;
    try {
      unlinkSync(lock.path);
    } catch {
      /* already gone */
    }
  }

  /**
   * Startup cleanup: remove the lock when its content is exactly ours, or when
   * it is an empty file at our recorded intent path from the same uid inside
   * the intent window. Anything else is left and named.
   */
  function releaseIndexLockForBoot(lock: IndexLockInfo | undefined): string | null {
    if (!lock) return null;
    const state = indexLockOwnership(lock, true);
    if (state === "absent") return null;
    if (state === "ours" || state === "empty-intent") {
      try {
        unlinkSync(lock.path);
        return null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
        return `git lock at ${lock.path} could not be removed; leave it untouched or remove it by hand`;
      }
    }
    return `git lock at ${lock.path} left in place (not this move's lock; remove it by hand if no git process is running)`;
  }

  function sentRecordMatchesSync(repoRoot: string, rec: SentFileRecord): boolean {
    const abs = resolve(repoRoot, rec.path);
    if (!isInside(repoRoot, abs) || abs === repoRoot) return false;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return false;
    }
    if ((st.mode & 0o7777) !== rec.mode) return false;
    if (rec.kind === "file") {
      if (!st.isFile() || typeof rec.size !== "number" || st.size !== rec.size || typeof rec.sha256 !== "string") return false;
      try {
        return sha256FileSync(abs) === rec.sha256;
      } catch {
        return false;
      }
    }
    if (!st.isSymbolicLink()) return false;
    try {
      return readlinkSync(abs) === rec.link;
    } catch {
      return false;
    }
  }

  // Any moves left mid-flight by a dead owner cannot resume. A record whose
  // owner process is alive (or unproven) is never touched by another process.
  let markedInterrupted = false;
  for (const rec of movesFile.moves) {
    if (["waiting", "preflight", "files", "session", "mark", "continue"].includes(rec.step)) {
      if (!ownerProvablyDead(rec)) continue;
      rec.step = "failed";
      rec.error = rec.error ?? "interrupted by proxy restart";
      rec.reason = "interrupted";
      if (rec.importStarted && !marksFile.marks[rec.sessionID]?.movedTo) rec.unfinishedCopy = true;
      rec.updatedAt = Date.now();
      markedInterrupted = true;
    }
  }
  if (markedInterrupted) saveMoves();

  function emitMove(rec: MoveRecord): void {
    const data: Record<string, unknown> = {
      moveID: rec.moveID,
      sessionID: rec.sessionID,
      from: rec.from,
      to: rec.to,
      step: rec.step,
      by: rec.by,
      progress: rec.progress,
    };
    if (rec.error) data.error = rec.error;
    if (rec.phase !== undefined) data.phase = rec.phase;
    if (rec.bytesDone !== undefined) data.bytesDone = rec.bytesDone;
    if (rec.bytesTotal !== undefined) data.bytesTotal = rec.bytesTotal;
    if (rec.notTransferredPath !== undefined) data.notTransferredPath = rec.notTransferredPath;
    if (rec.backupPath !== undefined) data.backupPath = rec.backupPath;
    if (rec.olderCopies && rec.olderCopies.length > 0) data.olderCopies = rec.olderCopies;
    if (rec.leftAt) data.leftAt = rec.leftAt;
    if (rec.unfinishedCopy) data.unfinishedCopy = true;
    if (rec.restoreBlock) data.restoreBlock = rec.restoreBlock;
    if (rec.limits) data.limits = rec.limits;
    deps.emitEvent({ type: "webui.move", data });
  }

  function updateMove(rec: MoveRecord, patch: Partial<MoveRecord>, emit = true): void {
    Object.assign(rec, patch);
    rec.updatedAt = Date.now();
    saveMoves();
    if (emit) emitMove(rec);
  }

  function setStep(active: ActiveMove, step: MoveStep, progress: number, extra: Partial<MoveRecord> = {}): void {
    updateMove(active.record, { step, progress, ...extra });
  }

  function setPhase(active: ActiveMove, phase: string, bytesTotal?: number): void {
    const rec = active.record;
    rec.phase = phase;
    if (bytesTotal !== undefined && Number.isFinite(bytesTotal)) rec.bytesTotal = Math.max(0, Math.floor(bytesTotal));
    rec.updatedAt = Date.now();
    saveMoves();
    emitMove(rec);
  }

  function updateBytes(active: ActiveMove, bytesDone: number, phase?: string, force = false): void {
    const rec = active.record;
    if (phase !== undefined) rec.phase = phase;
    rec.bytesDone = Math.max(0, Math.floor(bytesDone));
    if (rec.bytesTotal !== undefined) rec.bytesDone = Math.min(rec.bytesDone, rec.bytesTotal);
    rec.updatedAt = Date.now();
    const now = Date.now();
    const emitEvery = 120;
    if (force || now - (active.lastProgressEmit ?? 0) >= emitEvery) {
      active.lastProgressEmit = now;
      emitMove(rec);
    }
    if (force || now - (active.lastProgressSave ?? 0) >= 400) {
      active.lastProgressSave = now;
      saveMoves();
    }
  }

  function finishProgress(active: ActiveMove): void {
    const rec = active.record;
    if (rec.bytesTotal === undefined) return;
    rec.bytesDone = rec.bytesTotal;
    rec.updatedAt = Date.now();
    saveMoves();
    emitMove(rec);
  }

  function findMoveRecord(moveID: string): MoveRecord | null {
    return movesFile.moves.find((m) => m.moveID === moveID) ?? null;
  }

  function addMoveRecord(rec: MoveRecord): void {
    const idx = movesFile.moves.findIndex((m) => m.moveID === rec.moveID);
    if (idx >= 0) movesFile.moves[idx] = rec;
    else movesFile.moves.unshift(rec);
    // Keep recent history bounded while retaining every active move.
    const activeIds = new Set(activeMoves.keys());
    const sorted = movesFile.moves.slice().sort((a, b) => b.updatedAt - a.updatedAt);
    const kept: MoveRecord[] = [];
    for (const m of sorted) {
      if (kept.length < 50 || activeIds.has(m.moveID)) kept.push(m);
    }
    movesFile.moves = kept;
  }

  function isCancelable(rec: MoveRecord): boolean {
    if (rec.importStarted) return false;
    return ["waiting", "preflight", "files", "session"].includes(rec.step) && activeMoves.has(rec.moveID);
  }

  function checkCancel(active: ActiveMove): void {
    if (active.cancelRequested) throw new MoveCancelledError();
  }

  function stateDirPath(): string {
    return dirname(movesFilePath(deps.sandbox, deps.port));
  }

  function moveReportDir(moveID: string): string {
    return join(stateDirPath(), "move-reports", moveID);
  }

  function departureFilesPath(sessionID: string): string {
    const hash = createHash("sha256").update(sessionID).digest("hex").slice(0, 32);
    return join(stateDirPath(), "move-departures", `${hash}.ndjson`);
  }

  class LineWriter {
    private chunks: string[] = [];
    private bufferedBytes = 0;
    public count = 0;
    private constructor(
      private readonly fh: Awaited<ReturnType<typeof open>>,
      public readonly path: string,
    ) {}

    static async create(path: string): Promise<LineWriter> {
      if (path) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fh = await open(path, "w", 0o600);
      return new LineWriter(fh, path);
    }

    async writeLine(line: string): Promise<void> {
      const text = line.endsWith("\n") ? line : `${line}\n`;
      this.chunks.push(text);
      this.bufferedBytes += Buffer.byteLength(text);
      this.count++;
      if (this.bufferedBytes >= 64 * 1024) await this.flush();
    }

    async flush(): Promise<void> {
      if (this.chunks.length === 0) return;
      const data = new TextEncoder().encode(this.chunks.join(""));
      this.chunks = [];
      this.bufferedBytes = 0;
      let off = 0;
      while (off < data.byteLength) {
        const res = await this.fh.write(data, off, data.byteLength - off);
        if (res.bytesWritten <= 0) throw new Error("could not write staged report");
        off += res.bytesWritten;
      }
    }

    async close(): Promise<void> {
      try {
        await this.flush();
      } finally {
        await this.fh.close().catch(() => undefined);
      }
    }
  }

  async function* readTextLines(path: string, signal?: AbortSignal): AsyncGenerator<string> {
    let fh;
    try {
      fh = await open(path, "r");
    } catch {
      return;
    }
    const decoder = new TextDecoder();
    const chunk = new Uint8Array(1024 * 1024);
    let buf = "";
    try {
      for (;;) {
        if (signal?.aborted) throw new Error("aborted");
        const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
        if (bytesRead <= 0) break;
        buf += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });
        let start = 0;
        let nl: number;
        while ((nl = buf.indexOf("\n", start)) >= 0) {
          const line = buf.slice(start, nl);
          start = nl + 1;
          if (line.length > 0) yield line;
        }
        if (start > 0) buf = buf.slice(start);
        await yieldEventLoop();
      }
      buf += decoder.decode();
      if (buf.length > 0) yield buf;
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  async function extrasSentListComplete(path: string, signal?: AbortSignal): Promise<boolean> {
    let sawMeta = false;
    let sawEnd = false;
    let endCount = -1;
    let pathCount = 0;
    let bad = false;
    let ended = false;
    for await (const line of readTextLines(path, signal)) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        bad = true;
        continue;
      }
      if (ended) {
        bad = true;
        continue;
      }
      if (obj.kind === "meta") {
        if (sawMeta) bad = true;
        sawMeta = true;
      } else if (obj.kind === "end") {
        sawEnd = true;
        ended = true;
        if (typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0) endCount = obj.count;
        else bad = true;
      } else if (obj.kind === "path" && typeof obj.path === "string" && obj.path.length > 0) {
        pathCount++;
      } else {
        bad = true;
      }
    }
    return !bad && sawMeta && sawEnd && endCount === pathCount;
  }

  async function* readGuardedExtrasSent(path: string, signal?: AbortSignal): AsyncGenerator<string> {
    if (!(await extrasSentListComplete(path, signal))) return;
    for await (const line of readTextLines(path, signal)) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (obj.kind === "path" && typeof obj.path === "string" && obj.path.length > 0) yield obj.path;
    }
  }

  class SkipCounter {
    count = 0;
    private readonly byReason = new Map<string, { count: number; examples: string[] }>();

    add(item: { path: string; reason: string }): void {
      this.count++;
      let entry = this.byReason.get(item.reason);
      if (!entry) {
        entry = { count: 0, examples: [] };
        this.byReason.set(item.reason, entry);
      }
      entry.count++;
      if (entry.examples.length < 3) entry.examples.push(item.path);
    }

    summaryLines(): string[] {
      const out: string[] = [];
      for (const [reason, v] of this.byReason.entries()) {
        const shown = v.examples.length > 0 ? ` [${v.examples.join(", ")}${v.count > v.examples.length ? ", …" : ""}]` : "";
        out.push(`${reason}: ${v.count}${shown}`);
      }
      return out;
    }
  }

  async function loadModesFromStage(
    stageDir: string,
  ): Promise<{ modes: Record<string, number>; dirModes: Record<string, number> }> {
    const modes: Record<string, number> = {};
    const dirModes: Record<string, number> = {};
    const jsonl = join(stageDir, "modes.jsonl");
    if (existsSync(jsonl)) {
      const parsedModes: Record<string, number> = {};
      const parsedDirModes: Record<string, number> = {};
      let sawMeta = false;
      let sawEnd = false;
      let endCount = -1;
      let recordLines = 0;
      let bad = false;
      let ended = false;
      for await (const line of readTextLines(jsonl)) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          bad = true;
          continue;
        }
        if (ended) {
          bad = true;
          continue;
        }
        if (obj.kind === "meta") {
          if (sawMeta) bad = true;
          sawMeta = true;
          continue;
        }
        if (obj.kind === "end") {
          sawEnd = true;
          ended = true;
          if (typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0) endCount = obj.count;
          else bad = true;
          continue;
        }
        recordLines++;
        if (obj.kind !== undefined && obj.kind !== "mode") continue;
        const relRaw = typeof obj.path === "string" ? obj.path : "";
        const rel = safeRelativePath(relRaw);
        const modeRaw = obj.mode;
        if (!rel || typeof modeRaw !== "number" || !Number.isInteger(modeRaw) || modeRaw < 0 || modeRaw > 0o777) continue;
        if (obj.dir === true) parsedDirModes[rel] = modeRaw;
        else parsedModes[rel] = modeRaw;
      }
      // A cut/legacy list without the matching end marker behaves like a missing one.
      if (!bad && sawMeta && sawEnd && endCount === recordLines) {
        Object.assign(modes, parsedModes);
        Object.assign(dirModes, parsedDirModes);
      }
    }
    const legacy = join(stageDir, "modes.json");
    if (existsSync(legacy)) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(legacy, "utf8"));
      } catch {
        throw new Error("invalid worktree modes file");
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid worktree modes file");
      for (const [relRaw, modeRaw] of Object.entries(raw as Record<string, unknown>)) {
        const rel = safeRelativePath(relRaw);
        if (!rel || typeof modeRaw !== "number" || !Number.isInteger(modeRaw) || modeRaw < 0 || modeRaw > 0o777) continue;
        modes[rel] = modeRaw;
      }
    }
    return { modes, dirModes };
  }
  interface NotSentList {
    /** True only when the source side supplied a complete not-sent list. */
    complete: boolean;
    paths: string[];
  }

  async function loadNotSentFromStage(stageDir: string, git: Record<string, unknown>): Promise<NotSentList> {
    const out: string[] = [];
    let sawMeta = false;
    let metaComplete = false;
    let sawEnd = false;
    let endCount = -1;
    let pathCount = 0;
    let bad = false;
    let ended = false;
    const file = join(stageDir, "ignored-present.jsonl");
    if (existsSync(file)) {
      for await (const line of readTextLines(file)) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          bad = true;
          continue;
        }
        if (ended) {
          bad = true;
          continue;
        }
        if (obj.kind === "meta") {
          if (sawMeta) bad = true;
          sawMeta = true;
          metaComplete = obj.complete === true;
        } else if (obj.kind === "end") {
          sawEnd = true;
          ended = true;
          if (typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0) endCount = obj.count;
          else bad = true;
        } else if (typeof obj.path === "string" && obj.path.length > 0) {
          out.push(obj.path);
          pathCount++;
        } else {
          bad = true;
        }
      }
    }
    const complete =
      !bad && sawMeta && metaComplete && sawEnd && endCount === pathCount;
    // Legacy arrays or files without meta+end cannot prove completeness:
    // anything other than a complete list deletes nothing.
    if (!complete && Array.isArray(git.ignoredPresent)) {
      return { complete: false, paths: [] };
    }
    return { complete, paths: complete ? [...new Set(out)] : [] };
  }
  // ---- Local engine helpers -------------------------------------------------

  function moveImportTimeoutMs(): number {
    const raw = process.env.WEBUI_MOVE_IMPORT_TIMEOUT_MS;
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10 * 60 * 1000;
  }

  function moveUndoTimeoutMs(): number {
    const raw = process.env.WEBUI_MOVE_UNDO_TIMEOUT_MS;
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2 * 60 * 1000;
  }

  function importTimeoutError(timeoutMs: number): Error {
    return new Error(`destination engine did not answer within ${timeoutMs} ms; move import aborted`);
  }

  function undoTimeoutError(timeoutMs: number): Error {
    return new Error(`destination engine did not answer within ${timeoutMs} ms; move import undo aborted`);
  }

  /** Engine calls made by undo/restore work run outside the import deadline, each with a fresh limit. */
  async function withUndoEngineContext<T>(fn: () => Promise<T>): Promise<T> {
    const store = importCallContext.getStore();
    if (store?.kind === "undo") return await fn();
    const ctx: UndoCallContext = { kind: "undo", timeoutMs: moveUndoTimeoutMs() };
    return await importCallContext.exit(() => importCallContext.run(ctx, fn));
  }

  async function engineRequest(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("x-webui-move-internal", internalHeaderToken);
    const ctx = importCallContext.getStore();
    const requestInit: RequestInit = { ...init, headers };
    if (!ctx) return deps.localRequest(path, requestInit);
    if (ctx.kind === "undo") {
      const timeoutMs = ctx.timeoutMs;
      const controller = new AbortController();
      const undoInit: RequestInit = { ...init, headers, signal: init.signal ?? controller.signal };
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await new Promise<Response>((resolvePromise, rejectPromise) => {
          let settled = false;
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            controller.abort();
            rejectPromise(undoTimeoutError(timeoutMs));
          }, timeoutMs);
          timer.unref?.();
          Promise.resolve(deps.localRequest(path, undoInit)).then(
            (res) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              resolvePromise(res);
            },
            (err) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              rejectPromise(err);
            },
          );
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    requestInit.signal = init.signal ?? ctx.controller.signal;
    const remaining = ctx.deadline - Date.now();
    if (remaining <= 0) {
      ctx.timedOut = true;
      ctx.controller.abort();
      throw importTimeoutError(ctx.timeoutMs);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await new Promise<Response>((resolvePromise, rejectPromise) => {
        let settled = false;
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          ctx.timedOut = true;
          ctx.controller.abort();
          rejectPromise(importTimeoutError(ctx.timeoutMs));
        }, remaining);
        timer.unref?.();
        Promise.resolve(deps.localRequest(path, requestInit)).then(
          (res) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolvePromise(res);
          },
          (err) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            rejectPromise(ctx.timedOut ? importTimeoutError(ctx.timeoutMs) : err);
          },
        );
      });
    } catch (err) {
      if (ctx.timedOut && !(err instanceof Error && /did not answer within/.test(err.message))) {
        throw importTimeoutError(ctx.timeoutMs);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function engineJson(
    path: string,
    init: RequestInit = {},
  ): Promise<{ status: number; ok: boolean; data: unknown; text: string }> {
    const res = await engineRequest(path, init);
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, data, text };
  }

  function jsonRequestInit(method: string, body?: unknown, signal?: AbortSignal): RequestInit {
    const init: RequestInit = { method, headers: { "content-type": "application/json" }, signal };
    if (body !== undefined) init.body = JSON.stringify(body);
    return init;
  }

  // Destination chats a running import may replace: prompts and changes to
  // them are refused until the import leaves, and after any restart (memory only).
  const importGates = new Map<string, { moveID: string; fromName: string }>();

  function releaseImportGates(moveID: string, ids?: string[]): void {
    if (ids) {
      for (const id of ids) if (importGates.get(id)?.moveID === moveID) importGates.delete(id);
      return;
    }
    for (const [id, gate] of importGates) if (gate.moveID === moveID) importGates.delete(id);
  }

  /**
   * A chat that is running here is never replaced. Any other copy is kept or
   * replaced at import time, so a same id never ends a move.
   */
  async function checkDestinationSessionConflict(sessionID: string): Promise<{ status: number; error: string } | null> {
    const sess = await engineJson(`/api/session/${encodeURIComponent(sessionID)}`);
    if (sess.status === 404) return null;
    if (!sess.ok) return { status: 502, error: `destination engine session check failed: ${errorTextOf(sess)}` };
    if (!(await isSessionActive(sessionID))) return null;
    return {
      status: 409,
      error: "the copy of this chat on the destination is still running; refusing to replace it (stop it and try again)",
    };
  }

  function errorTextOf(res: { status: number; data: unknown; text: string }): string {
    if (res.data && typeof res.data === "object") {
      const err = (res.data as Record<string, unknown>).error;
      if (typeof err === "string" && err.length > 0) return err;
    }
    return res.text.slice(0, 200) || `HTTP ${res.status}`;
  }

  async function engineSessionInfo(sessionID: string): Promise<Record<string, unknown> | null> {
    const res = await engineJson(`/api/session/${encodeURIComponent(sessionID)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new MoveHttpError(502, `engine session lookup failed: ${errorTextOf(res)}`);
    const data = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
    const info = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : null;
    return info;
  }

  async function sessionDirectory(sessionID: string): Promise<string> {
    const info = await engineSessionInfo(sessionID);
    if (!info) throw new MoveHttpError(404, `session not found: ${sessionID}`);
    const loc = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : null;
    const dir = loc && typeof loc.directory === "string" ? loc.directory : null;
    if (!dir) throw new MoveHttpError(500, "session has no directory");
    return dir;
  }

  async function isSessionActive(sessionID: string): Promise<boolean> {
    try {
      const res = await engineJson("/api/session/active");
      if (!res.ok) return false;
      const root = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
      const data = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : root;
      return Object.prototype.hasOwnProperty.call(data, sessionID);
    } catch {
      return false;
    }
  }

  async function postSyntheticNote(
    sessionID: string,
    text: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const res = await engineJson(
      `/api/session/${encodeURIComponent(sessionID)}/synthetic`,
      jsonRequestInit("POST", { text, resume: false, ...(metadata ? { metadata } : {}) }),
    );
    if (!res.ok) {
      throw new Error(`could not record transfer note in session ${sessionID}: ${errorTextOf(res)}`);
    }
  }

  async function postContinuation(sessionID: string, text: string): Promise<void> {
    const res = await engineJson(
      `/api/session/${encodeURIComponent(sessionID)}/prompt`,
      jsonRequestInit("POST", { text }),
    );
    if (!res.ok) {
      throw new Error(`could not start continuation on destination: ${errorTextOf(res)}`);
    }
  }

  async function importSessionFromMessagesFile(
    info: Record<string, unknown>,
    messagesPath: string,
    targetDir: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; ok: boolean; data: unknown; text: string }> {
    const fh = await open(messagesPath, "r");
    const infoWithLoc = { ...info, location: { directory: targetDir } };
    const pre = new TextEncoder().encode(`{"info":${JSON.stringify(infoWithLoc)},"messages":`);
    const post = new TextEncoder().encode(`,"location":{"directory":${JSON.stringify(targetDir)}}}`);
    let stage: "pre" | "body" | "post" | "done" = "pre";
    let postPos = 0;
    let closed = false;
    const closeFh = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await fh.close().catch(() => undefined);
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (signal?.aborted) throw new Error("aborted");
          if (stage === "pre") {
            stage = "body";
            controller.enqueue(pre);
            return;
          }
          if (stage === "body") {
            const buf = new Uint8Array(1024 * 1024);
            const { bytesRead } = await fh.read(buf, 0, buf.length, null);
            if (bytesRead > 0) {
              controller.enqueue(buf.subarray(0, bytesRead));
              await yieldEventLoop();
              return;
            }
            stage = "post";
          }
          if (stage === "post") {
            if (postPos < post.byteLength) {
              controller.enqueue(post.subarray(postPos));
              postPos = post.byteLength;
              return;
            }
            stage = "done";
            await closeFh();
            controller.close();
          }
        } catch (err) {
          await closeFh();
          controller.error(err);
        }
      },
      async cancel() {
        await closeFh();
      },
    });
    try {
      return await engineJson("/api/experimental/session/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
      });
    } finally {
      await closeFh();
    }
  }

  async function discoverSessionTreeIds(rootID: string, signal: AbortSignal): Promise<string[]> {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const queue: string[] = [rootID];
    while (queue.length > 0) {
      if (signal.aborted) throw new MoveCancelledError();
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      ordered.push(id);
      const kids = await engineJson(`/api/session?parentID=${encodeURIComponent(id)}&limit=1000`, { signal });
      if (kids.ok) {
        const kr = kids.data && typeof kids.data === "object" ? (kids.data as Record<string, unknown>) : {};
        const list = Array.isArray(kr.data) ? (kr.data as unknown[]) : Array.isArray(kids.data) ? (kids.data as unknown[]) : [];
        for (const k of list) {
          if (!k || typeof k !== "object") continue;
          const kid = k as Record<string, unknown>;
          if (typeof kid.id === "string" && kid.id !== id && kid.parentID === id && !seen.has(kid.id)) {
            queue.push(kid.id);
          }
        }
      }
    }
    return ordered;
  }

  async function exportSessionTreeToFiles(
    rootID: string,
    tempDir: string,
    active: ActiveMove,
  ): Promise<{ sessions: Array<{ info: Record<string, unknown>; messagesFile: string; stats: ExportMessageStats }>; bytes: number }> {
    const ids = await discoverSessionTreeIds(rootID, active.abort.signal);
    const sessions: Array<{ info: Record<string, unknown>; messagesFile: string; stats: ExportMessageStats }> = [];
    let totalBytes = 0;
    for (let idx = 0; idx < ids.length; idx++) {
      checkCancel(active);
      const id = ids[idx]!;
      let res: Response;
      try {
        res = await engineRequest(`/api/experimental/session/${encodeURIComponent(id)}/export`, { signal: active.abort.signal });
      } catch (err) {
        if (active.cancelRequested) throw new MoveCancelledError();
        throw new Error(`could not export session ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`could not export session ${id}: ${text.slice(0, 200) || `HTTP ${res.status}`}`);
      }
      const messagesFile = `session-${idx}.messages.json`;
      const { info, messagesBytes, stats } = await splitSessionExportResponse(
        res,
        join(tempDir, messagesFile),
        {
          signal: active.abort.signal,
          onBytes: (n) => {
            const done = totalBytes + n;
            updateBytes(active, Math.min(done, active.record.bytesTotal ?? done), "exporting session");
          },
        },
      );
      if (typeof info.id !== "string" || info.id.length === 0) {
        throw new Error(`session export for ${id} had no id`);
      }
      sessions.push({ info, messagesFile, stats });
      totalBytes += messagesBytes;
      await yieldEventLoop();
    }
    return { sessions, bytes: totalBytes };
  }

  // ---- Peer (destination) request helpers ---------------------------------

  async function peerJson(
    active: ActiveMove | null,
    machineId: string,
    path: string,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; body: Record<string, unknown>; error: string }> {
    let res: Response;
    try {
      res = await deps.peerFetch(machineId, path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: active?.abort.signal,
      });
    } catch (err) {
      if (active?.cancelRequested) throw new MoveCancelledError();
      throw new Error(err instanceof Error ? err.message : String(err));
    }
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      const raw: unknown = text ? JSON.parse(text) : {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
    } catch {
      parsed = { error: text.slice(0, 300) };
    }
    const error = typeof parsed.error === "string" ? parsed.error : res.ok ? "" : `HTTP ${res.status}`;
    return { ok: res.ok, status: res.status, body: parsed, error };
  }

  async function uploadStage(
    active: ActiveMove,
    machineId: string,
    moveID: string,
    name: string,
    filePath: string,
  ): Promise<void> {
    let size = 0;
    try {
      size = lstatSync(filePath).size;
    } catch {
      size = 0;
    }
    const maxAttempts = 8;
    let lastError = "";
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      checkCancel(active);
      if (attempt > 0) await new Promise<void>((r) => setTimeout(r, Math.min(1500, 250 * attempt)));
      checkCancel(active);
      const fh = await open(filePath, "r");
      let bytesSent = 0;
      const baseUploaded = active.committedUploaded ?? 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (active.cancelRequested || active.abort.signal.aborted) {
              controller.error(new Error("cancelled"));
              return;
            }
            const buf = new Uint8Array(1024 * 1024);
            const { bytesRead } = await fh.read(buf, 0, buf.length, null);
            if (bytesRead <= 0) {
              controller.close();
              return;
            }
            bytesSent += bytesRead;
            const done = baseUploaded + bytesSent;
            active.uploadedBytes = done;
            updateBytes(active, done, `uploading ${name}`);
            controller.enqueue(buf.subarray(0, bytesRead));
          } catch (err) {
            controller.error(err);
          }
        },
        async cancel() {
          await fh.close().catch(() => undefined);
        },
      });
      let res: Response;
      try {
        res = await deps.peerFetch(
          machineId,
          `/api/webui/move/dest/stage?moveID=${encodeURIComponent(moveID)}&name=${encodeURIComponent(name)}`,
          {
            method: "POST",
            headers: { "content-type": "application/octet-stream", "content-length": String(size) },
            body: stream,
            signal: active.abort.signal,
          },
        );
        const text = await res.text().catch(() => "");
        await fh.close().catch(() => undefined);
        if (res.ok) {
          active.committedUploaded = baseUploaded + bytesSent;
          active.uploadedBytes = active.committedUploaded;
          return;
        }
        let msg = `staging upload failed (${res.status})`;
        try {
          const j = JSON.parse(text) as Record<string, unknown>;
          if (typeof j.error === "string") msg = j.error;
        } catch {
          /* keep status */
        }
        lastError = msg;
        if (res.status === 404 || res.status === 409) throw new Error(msg);
      } catch (err) {
        await fh.close().catch(() => undefined);
        if (active.cancelRequested || err instanceof MoveCancelledError) throw new MoveCancelledError();
        if (err instanceof Error && /unknown move|invalid staging|staged upload/i.test(err.message)) throw err;
        lastError = err instanceof Error ? err.message : String(err);
      }
      checkCancel(active);
    }
    throw new Error(`staging upload failed after ${maxAttempts} attempts: ${lastError}`);
  }

  // ---- Marks + notes ------------------------------------------------------

  function setSourceMark(
    sessionID: string,
    movedTo: string,
    at: number,
    sessions?: Record<string, SessionStateSnapshot>,
  ): void {
    marksFile.marks[sessionID] = {
      movedTo,
      at,
      ...(sessions && Object.keys(sessions).length > 0 ? { sessions } : {}),
    };
    saveMarks();
  }



  // ---- Source move lifecycle ----------------------------------------------

  async function waitForIdle(active: ActiveMove, sessionID: string): Promise<void> {
    for (;;) {
      checkCancel(active);
      const running = await isSessionActive(sessionID);
      if (!running) return;
      checkCancel(active);
      await new Promise<void>((res) => setTimeout(res, 250));
    }
  }

  function parseMoveLimits(raw: unknown): MoveFileLimits | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "object" || Array.isArray(raw)) throw new MoveHttpError(400, "limits must be an object");
    const r = raw as Record<string, unknown>;
    const out: MoveFileLimits = {};
    for (const key of ["maxFileBytes", "maxTotalBytes"] as const) {
      const v = r[key];
      if (v === undefined || v === null) continue;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        throw new MoveHttpError(400, `${key} must be a positive number of bytes`);
      }
      out[key] = Math.floor(v);
    }
    if (r.excludeImages === true) out.excludeImages = true;
    else if (r.excludeImages !== undefined && r.excludeImages !== false) {
      throw new MoveHttpError(400, "excludeImages must be a boolean");
    }
    return out.maxFileBytes !== undefined || out.maxTotalBytes !== undefined || out.excludeImages === true
      ? out
      : undefined;
  }

  async function startMove(input: {
    sessionID: string;
    to: string;
    continue: boolean;
    instruction?: string;
    by: "user" | "agent";
    limits?: MoveFileLimits;
  }): Promise<{ moveID: string }> {
    const self = deps.self();
    if (typeof input.sessionID !== "string" || !/^ses/.test(input.sessionID)) {
      throw new MoveHttpError(400, "sessionID is required");
    }
    if (typeof input.to !== "string" || input.to.length === 0) {
      throw new MoveHttpError(400, "to (machine id) is required");
    }
    if (input.to === self.id) throw new MoveHttpError(400, "cannot move a session to the same machine");
    if (input.by !== "user" && input.by !== "agent") throw new MoveHttpError(400, "by must be user or agent");
    if (input.instruction !== undefined && typeof input.instruction !== "string") {
      throw new MoveHttpError(400, "instruction must be a string");
    }
    if (
      input.limits !== undefined &&
      (typeof input.limits !== "object" || input.limits === null || Array.isArray(input.limits))
    ) {
      throw new MoveHttpError(400, "limits must be an object");
    }
    const existingMark = marksFile.marks[input.sessionID];
    if (existingMark?.movedTo) {
      throw new MoveHttpError(409, `session is marked as moved to ${existingMark.movedTo}; reclaim it before moving again`, {
        movedTo: existingMark.movedTo,
      });
    }
    const existingActive = [...activeMoves.values()].find((a) => a.record.sessionID === input.sessionID);
    const existingReserved = moveReservations.get(input.sessionID);
    if (existingActive || existingReserved) {
      throw new MoveHttpError(409, "a move for this session is already in progress", {
        moveID: existingActive?.record.moveID ?? existingReserved,
      });
    }
    const moveID = `mov_${randomBytes(12).toString("base64url")}`;
    moveReservations.set(input.sessionID, moveID);
    let activated = false;
    try {
      const info = await engineSessionInfo(input.sessionID);
      if (!info) throw new MoveHttpError(404, `session not found: ${input.sessionID}`);

      const list = deps.machineList();
      const target = list.machines.find((m) => m.id === input.to);
      if (!target) {
        const plain = unpairedTargetMessage(input.to, input.sessionID);
        if (plain) throw new MoveHttpError(409, plain);
      }
      const targetName = target && typeof target.name === "string" ? target.name : input.to;
      const now = Date.now();
      const record: MoveRecord = {
        moveID,
        sessionID: input.sessionID,
        from: self.id,
        to: input.to,
        fromName: self.name,
        toName: targetName,
        by: input.by,
        continue: input.continue,
        ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
        ...(input.limits ? { limits: input.limits } : {}),
        step: "waiting",
        progress: 0,
        startedAt: now,
        updatedAt: now,
        role: "source",
        ...currentOwnerFields(),
      };
      addMoveRecord(record);
      saveMoves();
      const active: ActiveMove = { record, abort: new AbortController(), cancelRequested: false };
      activeMoves.set(moveID, active);
      activated = true;
      moveReservations.delete(input.sessionID);
      emitMove(record);
      void runSourceMove(active).catch((err) => {
        console.error("[webui] move runner crashed:", err instanceof Error ? err.message : err);
      });
      return { moveID };
    } finally {
      if (!activated && moveReservations.get(input.sessionID) === moveID) {
        moveReservations.delete(input.sessionID);
      }
    }
  }

  function recordMoveTempDir(rec: MoveRecord, dir: string): void {
    rec.tempDir = dir;
    try {
      const st = lstatSync(dir);
      rec.tempDirIdentity = { path: dir, dev: st.dev, ino: st.ino };
    } catch {
      delete rec.tempDirIdentity;
    }
    saveMoves();
  }

  function createSourceTempDir(rec: MoveRecord, prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    writeFileSync(join(dir, SOURCE_TEMP_MARKER), `${rec.moveID}\n`, { mode: 0o600 });
    recordMoveTempDir(rec, dir);
    return dir;
  }

  function cleanupLocalTemp(active: ActiveMove): void {
    if (active.tempDir) {
      try {
        rmSync(active.tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      if (active.record.tempDir === active.tempDir) {
        delete active.record.tempDir;
        delete active.record.tempDirIdentity;
      }
      active.tempDir = null;
    }
  }

  async function cleanupDestination(
    active: ActiveMove,
    error?: string,
    reason?: MoveRecord["reason"],
  ): Promise<string | null> {
    let problem: string | null = null;
    let removed = false;
    try {
      const r = await peerJson(null, active.record.to, "/api/webui/move/dest/cleanup", {
        moveID: active.record.moveID,
        ...(error ? { error } : {}),
        ...(reason ? { reason } : {}),
      });
      if (!r.ok) problem = r.error || `cleanup failed (${r.status})`;
      else removed = r.body.removed === true;
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    // The import had begun and the destination did not confirm taking it back.
    if (!removed && active.record.importStarted) active.record.unfinishedCopy = true;
    return problem;
  }

  function decideRepoChoice(
    gitInfo: GitSourceInfo,
    match: RepoInspection & { branchRef?: { exists: boolean; head: string | null; checkedOut: boolean } },
  ): { branchAction: string; expectedBranchRefHead: string | null } {
    const branchRef = match.branchRef ?? { exists: false, head: null, checkedOut: false };
    let branchAction: string;
    if (!gitInfo.branch) branchAction = "detached";
    else if (branchRef.exists) {
      if (branchRef.checkedOut) branchAction = "new-branch";
      else if (branchRef.head && branchRef.head === gitInfo.head) branchAction = "existing-branch";
      else branchAction = "new-branch";
    } else branchAction = "create-branch";
    return { branchAction, expectedBranchRefHead: branchRef.head };
  }

  function recordOriginRepo(rec: MoveRecord, repoRoot: string, rootCommit: string): void {
    try {
      const st = lstatSync(repoRoot);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      rec.originRepo = { path: resolve(repoRoot), dev: st.dev, ino: st.ino, rootCommit, receivedBy: rec.to };
      saveMoves();
    } catch {
      /* not statable; leave unrecorded */
    }
  }

  /** Verify our own earlier source move record still identifies this folder and repository. */
  async function verifyRecordedOrigin(
    sessionID: string,
    repoRoot: string,
    sourceRootCommit: string,
    fromId: string,
  ): Promise<boolean> {
    if (!sourceRootCommit || !fromId) return false;
    const abs = resolve(repoRoot);
    const candidates = movesFile.moves
      .filter(
        (m) =>
          m.sessionID === sessionID &&
          m.role === "source" &&
          !!m.originRepo &&
          (m.originRepo.receivedBy ?? m.to) === fromId &&
          resolve(m.originRepo.path) === abs &&
          m.originRepo.rootCommit === sourceRootCommit,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const m of candidates) {
      const origin = m.originRepo!;
      try {
        const st = lstatSync(abs);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (st.dev !== origin.dev || st.ino !== origin.ino) continue;
        if ((await gitRepoRoot(abs)) !== abs) continue;
        if ((await gitRootCommit(abs)) !== sourceRootCommit) continue;
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  /** Explain why an earlier original folder was not reused (moved/renamed/changed). */
  async function recordedOriginNote(sessionID: string, sourceRootCommit: string): Promise<string | undefined> {
    const recs = movesFile.moves
      .filter((m) => m.sessionID === sessionID && m.role === "source" && !!m.originRepo)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const rec = recs[0];
    if (!rec?.originRepo) return undefined;
    const origin = rec.originRepo;
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(origin.path);
    } catch {
      return `original folder ${origin.path} was moved or renamed since the earlier move; created a new folder`;
    }
    if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== origin.dev || st.ino !== origin.ino) {
      return `original folder ${origin.path} is not the same folder that was moved; created a new folder`;
    }
    let root: string | null = null;
    try {
      root = (await gitRepoRoot(origin.path)) === resolve(origin.path) ? await gitRootCommit(origin.path) : null;
    } catch {
      root = null;
    }
    if (root !== sourceRootCommit) {
      return `original folder ${origin.path} no longer has the same root commit; created a new folder`;
    }
    return undefined;
  }

  async function listTrackedKeyLikePaths(repoRoot: string): Promise<string[]> {
    const r = await gitRun(["ls-files", "-z"], { cwd: repoRoot, allowFail: true });
    if (r.code !== 0) return [];
    const out: string[] = [];
    for (const rel of new TextDecoder().decode(r.stdout).split("\0")) {
      if (!rel || !isKeyLikePath(rel)) continue;
      try {
        const st = lstatSync(resolve(repoRoot, rel));
        if (st.isFile() || st.isSymbolicLink()) out.push(rel);
      } catch {
        /* deleted tracked path */
      }
    }
    return out.sort();
  }

  async function runFilesStep(
    active: ActiveMove,
    gitInfo: GitSourceInfo | null,
    sourceSessionDir: string,
    sessionRelHome: string | null,
    encrypted: boolean,
    plan: IncomingPlan,
    knownShas: string[],
    sourceRemotes: MoveRemote[],
    remoteNotSent: string[],
    limits: MoveFileLimits | undefined,
  ): Promise<void> {
    const rec = active.record;
    const tempDir = createSourceTempDir(rec, "webui-move-");
    active.tempDir = tempDir;
    const limitBudget = createLimitBudget(limits);
    const trackedKeyLikeSent =
      gitInfo && !encrypted ? await listTrackedKeyLikePaths(gitInfo.repoRoot) : [];
    const reportDir = moveReportDir(rec.moveID);
    const reportPath = join(reportDir, "not-transferred.txt");
    mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const reportWriter = await LineWriter.create(reportPath);
    const skipAcc = new SkipCounter();
    try {
      if (plan.fileKind === "none") {
        await reportWriter.close();
        try { rmSync(reportPath, { force: true }); } catch { /* ignore */ }
        active.report = {
          transferred: ["No files were moved (the session directory is the home directory or /)."],
          notTransferred: [],
          notTransferredCount: 0,
        };
        return;
      }
      if (gitInfo) {
        setPhase(active, "scanning");
        const scanStarted = Date.now();
        const scanTotal = rec.bytesTotal ?? 0;
        let latestScanRatio = 0;
        const pushScanProgress = (): void => {
          if (scanTotal > 0) updateBytes(active, Math.round(latestScanRatio * scanTotal), "scanning");
        };
        // Show scan progress in the card once a scan has run over 2 s.
        const scanProgressTimer = setTimeout(() => pushScanProgress(), 2000);
        scanProgressTimer.unref?.();
        let snapshot;
        try {
          snapshot = await buildGitSnapshot(gitInfo.repoRoot, tempDir, knownShas, {
            encrypted,
            signal: active.abort.signal,
            scanTotalBytes: scanTotal,
            ...(limits ? { limits, budget: limitBudget } : {}),
            onProgress: (ratio) => {
              latestScanRatio = ratio;
              if (Date.now() - scanStarted >= 2000) pushScanProgress();
            },
          });
        } finally {
          clearTimeout(scanProgressTimer);
        }
        checkCancel(active);
        for (const line of remoteNotSent) await reportWriter.writeLine(line);
        const ignoredPresentPath = join(tempDir, "ignored-present.jsonl");
        const ipWriter = await LineWriter.create(ignoredPresentPath);
        await ipWriter.writeLine(JSON.stringify({ kind: "meta", version: 2, complete: true }));
        const ignoredSentPath = join(tempDir, "ignored-sent.jsonl");
        const isWriter = await LineWriter.create(ignoredSentPath);
        await isWriter.writeLine(JSON.stringify({ kind: "meta", version: 2 }));
        let notSentCount = 0;
        let extrasSentCount = 0;
        const writeNotSent = async (obj: Record<string, unknown>): Promise<void> => {
          await ipWriter.writeLine(JSON.stringify(obj));
          notSentCount++;
        };
        const onSkipped = async (item: { path: string; reason: string }): Promise<void> => {
          skipAcc.add(item);
          await reportWriter.writeLine(`${item.path}: ${item.reason}`);
          await writeNotSent({ path: item.path, reason: item.reason });
        };
        for (const rel of snapshot.excludedEnvPaths ?? []) {
          await onSkipped({ path: rel, reason: "needs an encrypted link" });
        }
        for (const item of snapshot.excludedLimitPaths ?? []) {
          await onSkipped(item);
        }
        let extraEntries = 0;
        const extras = streamGitExtras(gitInfo.repoRoot, encrypted, {
          signal: active.abort.signal,
          onSkipped,
          ...(limits ? { limits, budget: limitBudget } : {}),
          onRoot: async (rel) => {
            await writeNotSent({ path: rel, kind: "root" });
          },
        });
        async function* tee(): AsyncGenerator<ArchiveEntryLike> {
          for await (const entry of extras) {
            extraEntries++;
            const st = lstatSync(entry.abs);
            if (!st.isDirectory()) {
              await isWriter.writeLine(JSON.stringify({ kind: "path", path: entry.name }));
              extrasSentCount++;
            }
            yield entry;
          }
        }
        const ignoredTarPath = join(tempDir, "ignored.tar");
        setPhase(active, "archiving");
        let lastReport = 0;
        let archiveOk = false;
        try {
          await writeTarFile(ignoredTarPath, tee(), {
            signal: active.abort.signal,
            onBytes: (n) => {
              const now = Date.now();
              if (now - lastReport >= 200) {
                lastReport = now;
                updateBytes(active, Math.min(n, rec.bytesTotal ?? n), "archiving");
              }
            },
          });
          archiveOk = true;
          await ipWriter.writeLine(JSON.stringify({ kind: "end", count: notSentCount }));
          await isWriter.writeLine(JSON.stringify({ kind: "end", count: extrasSentCount }));
        } finally {
          await ipWriter.close().catch(() => undefined);
          await isWriter.close().catch(() => undefined);
        }
        if (!archiveOk) throw new Error("archive did not complete");
        checkCancel(active);
        const hasIgnored = extraEntries > 0;
        if (!hasIgnored) rmSync(ignoredTarPath, { force: true });
        await reportWriter.close();

        setPhase(active, "recording departure");
        const depPath = departureFilesPath(rec.sessionID);
        mkdirSync(dirname(depPath), { recursive: true, mode: 0o700 });
        const depRes = await writeDepartureRecordFile(
          gitInfo.repoRoot,
          rec.sessionID,
          gitInfo.sessionRelInRepo,
          {
            head: snapshot.sourceHead,
            branch: snapshot.sourceBranch,
            stagedTree: snapshot.stagedTree,
            workTree: snapshot.workTree,
          },
          readGuardedExtrasSent(ignoredSentPath, active.abort.signal),
          depPath,
          {
            signal: active.abort.signal,
            onBytes: (n) => updateBytes(active, Math.min(n, rec.bytesTotal ?? n), "recording departure"),
            excludePaths: [
              ...(snapshot.excludedEnvPaths ?? []),
              ...(snapshot.excludedLimitPaths ?? []).map((item) => item.path),
            ],
          },
        );
        checkCancel(active);
        departures[rec.sessionID] = depRes.record;
        saveMoves();

        setPhase(active, "uploading");
        await uploadStage(active, rec.to, rec.moveID, "repo.bundle", snapshot.bundlePath);
        if (depRes.fileCount > 0) await uploadStage(active, rec.to, rec.moveID, "modes.jsonl", depPath);
        if (hasIgnored) await uploadStage(active, rec.to, rec.moveID, "ignored.tar", ignoredTarPath);
        await uploadStage(active, rec.to, rec.moveID, "ignored-present.jsonl", ignoredPresentPath);
        const notSentTotal = skipAcc.count + remoteNotSent.length + (plan.note ? 1 : 0);
        if (notSentTotal > 0) await uploadStage(active, rec.to, rec.moveID, "not-transferred.txt", reportPath);
        checkCancel(active);
        setPhase(active, "applying files on destination");
        const applyRes = await peerJson(active, rec.to, "/api/webui/move/dest/apply-files", {
          moveID: rec.moveID,
          git: {
            sourceHead: snapshot.sourceHead,
            sourceBranch: snapshot.sourceBranch,
            workCommit: snapshot.workCommit,
            stagedTree: snapshot.stagedTree,
            stagedCommit: snapshot.stagedCommit,
            hasIgnored,
            modesFile: "modes.jsonl",
            hasIgnoredPresent: true,
            hasReport: skipAcc.count + remoteNotSent.length + (plan.note ? 1 : 0) > 0,
            ...(sourceRemotes.length > 0 ? { remotes: sourceRemotes } : {}),
          },
        });
        if (!applyRes.ok) {
          const msg = applyRes.error || "destination could not restore files";
          if ((applyRes.status >= 400 && applyRes.status < 500) || applyRes.status === 507) throw new MoveRefusalError(msg);
          throw new Error(msg);
        }
        if (typeof applyRes.body.targetSessionDir === "string" && applyRes.body.targetSessionDir.startsWith("/")) {
          plan.targetSessionDir = applyRes.body.targetSessionDir;
        }
        if (typeof applyRes.body.backupPath === "string") {
          updateMove(rec, { backupPath: applyRes.body.backupPath }, false);
        }
        const transferred = [
          `git repository ${gitInfo.repoRelHome || "."} (${snapshot.sourceBranch ?? "detached"} at ${snapshot.sourceHead.slice(0, 12)})`,
          "uncommitted changes (staged, unstaged, untracked, deletions, binary and mode changes)",
        ];
        if (hasIgnored) {
          transferred.push(
            encrypted
              ? `ignored/nested working-tree entries over the encrypted link (${extraEntries} entries)`
              : "ignored/nested entries were not transferred (needs an encrypted link)",
          );
        }
        if (!encrypted && trackedKeyLikeSent.length > 0) {
          transferred.push(
            `tracked key-like files sent unencrypted: ${trackedKeyLikeSent.join(", ")}`,
          );
        }
        const summary = [
          ...skipAcc.summaryLines(),
          ...remoteNotSent,
          ...(plan.note ? [plan.note] : []),
        ];
        active.report = {
          transferred,
          notTransferred: summary,
          notTransferredCount: skipAcc.count + remoteNotSent.length + (plan.note ? 1 : 0),
          ...(notSentTotal > 0 ? { notTransferredPath: reportPath } : {}),
        };
        const patch: Partial<MoveRecord> = {
          phase: "files complete",
          transferredSummary: transferred,
          notTransferredSummary: summary,
          ...(notSentTotal > 0 ? { notTransferredPath: reportPath } : {}),
        };
        updateMove(rec, patch, false);
        return;
      }
      // Non-git directory copy: every entry (node_modules/caches/.venv/empty dirs/symlinks).
      setPhase(active, "archiving");
      const tarPath = join(tempDir, "non-git.tar");
      let entryCount = 0;
      const onSkipped = async (item: { path: string; reason: string }): Promise<void> => {
        skipAcc.add(item);
        await reportWriter.writeLine(`${item.path}: ${item.reason}`);
      };
      async function* entries(): AsyncGenerator<ArchiveEntryLike> {
        const walked = streamDirectoryForArchive({
          root: sourceSessionDir,
          includeEnv: encrypted,
          signal: active.abort.signal,
          ...(limits ? { limits, budget: limitBudget } : {}),
          onSkipped,
          onBytes: (n) => updateBytes(active, Math.min(n, rec.bytesTotal ?? n), "archiving"),
        });
        for await (const entry of walked) {
          entryCount++;
          yield entry;
        }
      }
      try {
        await writeTarFile(tarPath, entries(), {
          signal: active.abort.signal,
          onBytes: (n) => updateBytes(active, Math.min(n, rec.bytesTotal ?? n), "archiving"),
        });
      } finally {
        await reportWriter.close().catch(() => undefined);
      }
      checkCancel(active);
      const hasTar = entryCount > 0;
      if (!hasTar) rmSync(tarPath, { force: true });
      setPhase(active, "uploading");
      if (hasTar) await uploadStage(active, rec.to, rec.moveID, "non-git.tar", tarPath);
      if (skipAcc.count > 0) await uploadStage(active, rec.to, rec.moveID, "not-transferred.txt", reportPath);
      checkCancel(active);
      setPhase(active, "applying files on destination");
      const applyRes = await peerJson(active, rec.to, "/api/webui/move/dest/apply-files", {
        moveID: rec.moveID,
        nonGit: true,
        hasIgnored: hasTar,
        hasReport: skipAcc.count > 0,
      });
      if (!applyRes.ok) throw new Error(applyRes.error || "destination could not copy files");
      const summary = skipAcc.summaryLines();
      const transferred = [`directory ${sessionRelHome || "."} (${entryCount} entries)`];
      active.report = {
        transferred,
        notTransferred: summary,
        notTransferredCount: skipAcc.count,
        ...(skipAcc.count > 0 ? { notTransferredPath: reportPath } : {}),
      };
      updateMove(
        rec,
        {
          phase: "files complete",
          transferredSummary: transferred,
          notTransferredSummary: summary,
          ...(skipAcc.count > 0 ? { notTransferredPath: reportPath } : {}),
        },
        false,
      );
    } finally {
      await reportWriter.close().catch(() => undefined);
      cleanupLocalTemp(active);
    }
  }

  async function runSourceMove(active: ActiveMove): Promise<void> {
    const rec = active.record;
    const self = deps.self();
    let errorMessage = "";
    let planRestoreBlock: RestoreBlock | undefined;
    const departureStates: Record<string, SessionStateSnapshot> = {};
    try {
      await waitForIdle(active, rec.sessionID);
      checkCancel(active);
      setStep(active, "preflight", 5);

      const sourceSessionDir = await sessionDirectory(rec.sessionID);
      checkCancel(active);
      const sourceHome = self.home;
      const noFiles =
        resolve(sourceSessionDir) === resolve(sourceHome) || resolve(sourceSessionDir) === resolve("/");
      let gitInfo: GitSourceInfo | null = null;
      let sessionRelHome: string | null = null;
      if (!noFiles) {
        gitInfo = await inspectSourceGit(sourceSessionDir, sourceHome);
        if (gitInfo) {
          if (gitInfo.repoRelHome === null) {
            throw new Error("session repository is outside the home directory; cannot determine its home-relative path");
          }
          if (!gitInfo.rootCommit) throw new Error("source repository has no root commit to identify it");
          if (await isShallowRepository(gitInfo.repoRoot)) {
            throw new Error(
              "cannot move a shallow repository: unshallow or deepen the clone before moving (for example git fetch --unshallow)",
            );
          }
          recordOriginRepo(rec, gitInfo.repoRoot, gitInfo.rootCommit);
        } else {
          sessionRelHome = homeRelativePath(sourceSessionDir, sourceHome);
          if (sessionRelHome === null) throw new Error("session directory is outside the home directory");
        }
      } else {
        sessionRelHome = resolve(sourceSessionDir) === resolve(sourceHome) ? "" : null;
      }

      let sourceRemotes: MoveRemote[] = [];
      let remoteNotSent: string[] = [];
      if (gitInfo) {
        try {
          const collected = await collectMoveRemotes(gitInfo.repoRoot);
          sourceRemotes = collected.remotes;
          remoteNotSent = collected.notSent;
        } catch (err) {
          throw new MoveRefusalError(err instanceof Error ? err.message : String(err));
        }
      }
      let estimatedBytes = 0;
      if (!noFiles) {
        setPhase(active, "scanning");
        estimatedBytes = await estimateTreeBytes(gitInfo ? gitInfo.repoRoot : sourceSessionDir, {
          signal: active.abort.signal,
          onBytes: () => updateBytes(active, 0, "scanning"),
        });
        checkCancel(active);
      }
      const committedHeadBytes = gitInfo ? await estimateCommittedHeadBytes(gitInfo.repoRoot) : 0;
      checkCancel(active);
      const { bundleBytes: bundleEstimateBytes, sourceNeeded, destNeeded } = moveDiskRequirements(
        estimatedBytes,
        committedHeadBytes,
      );
      rec.bytesTotal = Math.max(0, Math.floor(estimatedBytes));
      rec.bytesDone = 0;
      rec.phase = "preflight";
      rec.updatedAt = Date.now();
      saveMoves();
      emitMove(rec);
      if (!noFiles && estimatedBytes > 0) {
        const checkPaths = [...new Set([tmpdir(), stateDirPath(), gitInfo ? gitInfo.repoRoot : sourceSessionDir])];
        let lowestFree: { path: string; bytes: number } | null = null;
        for (const p of checkPaths) {
          const free = await freeBytesAt(p);
          if (free === null) continue;
          if (free < sourceNeeded) {
            throw new Error(
              `source does not have enough disk space: needs ~${sourceNeeded} bytes (staging copy), free ${free} bytes at ${p}`,
            );
          }
          if (!lowestFree || free < lowestFree.bytes) lowestFree = { path: p, bytes: free };
        }
      }
      checkCancel(active);
      const basePayload: Record<string, unknown> = {
        moveID: rec.moveID,
        sessionID: rec.sessionID,
        from: { id: self.id, name: self.name },
        by: rec.by,
        continue: rec.continue,
        ...(rec.instruction !== undefined ? { instruction: rec.instruction } : {}),
        protocolVersion: MOVE_PROTOCOL_VERSION,
        sourceHome,
        sessionDir: sourceSessionDir,
        sessionRelHome,
        sessionRelInRepo: gitInfo?.sessionRelInRepo ?? null,
        noFiles,
        estimatedBytes,
        bundleEstimateBytes,
        git: gitInfo
          ? {
              repoRelHome: gitInfo.repoRelHome,
              sessionRelInRepo: gitInfo.sessionRelInRepo,
              rootCommit: gitInfo.rootCommit,
              remote: gitInfo.remote,
              remoteExpanded: gitInfo.remoteExpanded,
              branch: gitInfo.branch,
              head: gitInfo.head,
            }
          : null,
      };

      const pre = await peerJson(active, rec.to, "/api/webui/move/dest/preflight", basePayload);
      checkCancel(active);
      if (!pre.ok) {
        let msg = pre.error || "destination preflight failed";
        if (pre.status === 404 && /^unknown machine:/.test(msg)) {
          const plain = unpairedTargetMessage(rec.to, rec.sessionID);
          if (plain) msg = plain;
        }
        if ((pre.status >= 400 && pre.status < 500) || pre.status === 507) throw new MoveRefusalError(msg);
        throw new Error(msg);
      }
      if (pre.body.protocolVersion !== MOVE_PROTOCOL_VERSION) {
        throw new MoveRefusalError(
          `move protocol version mismatch: source ${MOVE_PROTOCOL_VERSION} vs destination ${String(pre.body.protocolVersion)}`,
        );
      }
      const destHome = typeof pre.body.destinationHome === "string" ? pre.body.destinationHome : "";
      if (typeof pre.body.freeBytes === "number" && pre.body.freeBytes < destNeeded) {
        throw new MoveRefusalError(
          `destination does not have enough disk space: needs ~${destNeeded} bytes (staging copy + reuse backup), free ${pre.body.freeBytes} bytes`,
        );
      }
      let repoChoice: Record<string, unknown> | null = null;
      let knownShas: string[] = [];
      if (gitInfo) {
        const rawCandidates = Array.isArray(pre.body.candidates) ? (pre.body.candidates as unknown[]) : [];
        const candidates = rawCandidates.filter((c): c is RepoInspection & { branchRef?: { exists: boolean; head: string | null; checkedOut: boolean }; recordedOrigin?: boolean } => {
          if (!c || typeof c !== "object") return false;
          const r = c as Record<string, unknown>;
          return typeof r.repoRoot === "string" && typeof r.rootCommit === "string";
        });
        const matches = candidates.filter(
          (c) =>
            c.rootCommit === gitInfo.rootCommit &&
            (c.recordedOrigin === true ||
              remoteIdentitiesEqual(
                { configured: gitInfo.remote, expanded: gitInfo.remoteExpanded },
                { configured: c.remote ?? null, expanded: c.remoteExpanded ?? null },
              )),
        );
        const exactPath = destHome && gitInfo.repoRelHome !== null ? resolve(destHome, gitInfo.repoRelHome) : null;
        const chosen = matches.find((c) => exactPath !== null && resolve(c.repoRoot) === exactPath) ?? matches[0];
        if (chosen) {
          const decision = decideRepoChoice(gitInfo, chosen);
          repoChoice = {
            kind: "existing",
            repoRoot: chosen.repoRoot,
            branchAction: decision.branchAction,
            expectedBranchRefHead: decision.expectedBranchRefHead,
          };
          knownShas = [chosen.head, chosen.branchRef?.head ?? null].filter(
            (s): s is string => typeof s === "string" && s.length > 0,
          );
        } else {
          repoChoice = {
            kind: "create",
            repoRelHome: gitInfo.repoRelHome,
            sessionRelInRepo: gitInfo.sessionRelInRepo,
            sourceBranch: gitInfo.branch,
          };
          knownShas = [];
        }
      }
      if (gitInfo && !deps.machineEncrypted(rec.to)) {
        const sensitivePaths = await findSensitiveBundlePaths(
          gitInfo.repoRoot,
          gitInfo.head,
          knownShas,
          { signal: active.abort.signal },
        );
        if (sensitivePaths.length > 0) {
          throw new MoveRefusalError(
            `unencrypted link cannot carry repository history containing sensitive paths: ` +
              `${sensitivePaths.join(", ")}. Pair over https or Tailscale to move them encrypted, ` +
              `or remove the committed secrets from the repository history before moving.`,
          );
        }
      }
      checkCancel(active);
      const planRes = await peerJson(active, rec.to, "/api/webui/move/dest/plan", {
        ...basePayload,
        repoChoice,
      });
      checkCancel(active);
      if (!planRes.ok) {
        const msg = planRes.error || "destination plan failed";
        const rawBlock = planRes.body.restoreBlock;
        if (rawBlock && typeof rawBlock === "object" && !Array.isArray(rawBlock)) {
          const rb = rawBlock as Record<string, unknown>;
          const reason = rb.reason;
          if (
            (reason === "missing" || reason === "damaged" || reason === "refused" || reason === "no-space") &&
            typeof rb.machineId === "string" &&
            typeof rb.machineName === "string" &&
            typeof rb.backupPath === "string"
          ) {
            planRestoreBlock = {
              machineId: rb.machineId,
              machineName: rb.machineName,
              reason,
              backupPath: rb.backupPath,
              ...(Array.isArray(rb.backupPaths)
                ? { backupPaths: rb.backupPaths.filter((p): p is string => typeof p === "string") }
                : {}),
            };
          }
        }
        if ((planRes.status >= 400 && planRes.status < 500) || planRes.status === 507) throw new MoveRefusalError(msg);
        throw new Error(msg);
      }
      if (planRes.body.protocolVersion !== MOVE_PROTOCOL_VERSION) {
        throw new MoveRefusalError(
          `move protocol version mismatch: source ${MOVE_PROTOCOL_VERSION} vs destination ${String(planRes.body.protocolVersion)}`,
        );
      }
      const plannedTarget = planRes.body.targetSessionDir;
      if (typeof plannedTarget !== "string" || !plannedTarget.startsWith("/")) {
        throw new MoveRefusalError("destination returned an invalid target directory");
      }
      let targetSessionDir = plannedTarget;
      const fileKind = gitInfo ? "git" : noFiles ? "none" : "non-git";
      const plan: IncomingPlan = {
        fileKind,
        targetSessionDir,
        gitMode:
          planRes.body.repo && typeof planRes.body.repo === "object"
            ? ((planRes.body.repo as Record<string, unknown>).mode as IncomingPlan["gitMode"])
            : undefined,
        repoRoot:
          planRes.body.repo && typeof planRes.body.repo === "object"
            ? ((planRes.body.repo as Record<string, unknown>).repoRoot as string | undefined)
            : undefined,
        worktreePath:
          planRes.body.repo && typeof planRes.body.repo === "object"
            ? ((planRes.body.repo as Record<string, unknown>).worktreePath as string | null | undefined)
            : undefined,
        branchName:
          planRes.body.repo && typeof planRes.body.repo === "object"
            ? ((planRes.body.repo as Record<string, unknown>).branchName as string | null | undefined)
            : undefined,
        sessionRelInRepo: gitInfo?.sessionRelInRepo,
        sourceBranch: gitInfo?.branch ?? null,
        sourceHead: gitInfo?.head ?? null,
        ...(planRes.body.repo &&
        typeof planRes.body.repo === "object" &&
        typeof (planRes.body.repo as Record<string, unknown>).note === "string"
          ? { note: (planRes.body.repo as Record<string, unknown>).note as string }
          : {}),
      };
      active.plan = plan;

      setStep(active, "files", 20);
      const encrypted = deps.machineEncrypted(rec.to);
      await runFilesStep(
        active,
        gitInfo,
        sourceSessionDir,
        sessionRelHome,
        encrypted,
        plan,
        knownShas,
        sourceRemotes,
        remoteNotSent,
        rec.limits,
      );
      targetSessionDir = plan.targetSessionDir;
      checkCancel(active);

      // ---- Session step ---------------------------------------------------
      setStep(active, "session", 55);
      setPhase(active, "exporting session");
      const exportDir = createSourceTempDir(rec, "webui-move-export-");
      active.tempDir = exportDir;
      try {
        const exported = await exportSessionTreeToFiles(rec.sessionID, exportDir, active);
        checkCancel(active);
        for (const sess of exported.sessions) {
          const sid = String(sess.info.id);
          departureStates[sid] = {
            count: sess.stats.count,
            lastMessageId: sess.stats.lastMessageId,
            updated: sess.stats.updated,
          };
        }
        const indexData = {
          version: 2,
          sessions: exported.sessions.map((s) => ({ info: s.info, messagesFile: s.messagesFile })),
        };
        const indexFile = join(exportDir, "sessions.json");
        writeFileSync(indexFile, JSON.stringify(indexData), { mode: 0o600 });
        setPhase(active, "uploading session");
        for (const sess of exported.sessions) {
          checkCancel(active);
          await uploadStage(active, rec.to, rec.moveID, sess.messagesFile, join(exportDir, sess.messagesFile));
        }
        await uploadStage(active, rec.to, rec.moveID, "sessions.json", indexFile);
      } finally {
        cleanupLocalTemp(active);
      }

      // Import begins: cancellation is no longer allowed from here on.
      active.record.importStarted = true;
      saveMoves();
      const importRes = await peerJson(active, rec.to, "/api/webui/move/dest/import-session", {
        moveID: rec.moveID,
      });
      if (!importRes.ok) {
        const msg = importRes.error || "destination could not import the session";
        if ((importRes.status >= 400 && importRes.status < 500) || importRes.status === 507) throw new MoveRefusalError(msg);
        throw new Error(msg);
      }

      // ---- Mark step ------------------------------------------------------
      setStep(active, "mark", 75);
      const at = Date.now();
      const report = active.report ?? { transferred: [], notTransferred: [] };
      const markRes = await peerJson(active, rec.to, "/api/webui/move/dest/mark", {
        moveID: rec.moveID,
        sessionID: rec.sessionID,
        by: rec.by,
        fromId: self.id,
        fromName: self.name,
        at,
        fromHome: sourceHome,
        sourceSessionDir,
        report,
      });
      if (!markRes.ok) {
        const msg = markRes.error || "destination could not record the transfer";
        if ((markRes.status >= 400 && markRes.status < 500) || markRes.status === 507) throw new MoveRefusalError(msg);
        throw new Error(msg);
      }
      const olderCopies = Array.isArray(markRes.body.olderCopies) ? markRes.body.olderCopies : undefined;
      if (olderCopies && olderCopies.length > 0) {
        updateMove(rec, { olderCopies: olderCopies as OlderCopyInfo[] }, false);
      }

      // ---- Continue step --------------------------------------------------
      setStep(active, "continue", 88);
      if (rec.continue) {
        const contRes = await peerJson(active, rec.to, "/api/webui/move/dest/continue", {
          moveID: rec.moveID,
          sessionID: rec.sessionID,
          instruction: rec.instruction ?? "",
        });
        if (!contRes.ok) {
          const msg = contRes.error || "destination could not start the continuation";
          if ((contRes.status >= 400 && contRes.status < 500) || contRes.status === 507) throw new MoveRefusalError(msg);
          throw new Error(msg);
        }
      }

      const sourceNote = sourceNotice(
        self.name,
        self.id,
        rec.toName,
        rec.to,
        at,
        rec.by,
        sourceSessionDir,
        targetSessionDir,
        report,
      );
      await postSyntheticNote(rec.sessionID, sourceNote.text, sourceNote.metadata as unknown as Record<string, unknown>);
      setSourceMark(rec.sessionID, rec.to, at, departureStates);
      active.finished = true;
      await peerJson(active, rec.to, "/api/webui/move/dest/finish", { moveID: rec.moveID }).catch(() => undefined);
      activeMoves.delete(rec.moveID);
      finishProgress(active);
      updateMove(rec, { step: "done", progress: 100, error: undefined, reason: undefined, phase: "done" });
      delete rec.error;
      delete rec.reason;
      saveMoves();
    } catch (err) {
      cleanupLocalTemp(active);
      activeMoves.delete(rec.moveID);
      if (err instanceof MoveCancelledError || active.cancelRequested) {
        const cleanupErr = await cleanupDestination(active, "move cancelled");
        updateMove(rec, { step: "cancelled", progress: rec.progress, reason: undefined });
        delete rec.error;
        delete rec.reason;
        saveMoves();
        if (cleanupErr) console.error("[webui] move cancel cleanup:", cleanupErr);
        return;
      }
      errorMessage = err instanceof Error ? err.message : String(err);
      const reason: NonNullable<MoveRecord["reason"]> = err instanceof MoveRefusalError ? "refused" : "error";
      const cleanupErr = await cleanupDestination(active, errorMessage, reason);
      updateMove(rec, {
        step: "failed",
        error: cleanupErr ? `${errorMessage} (destination cleanup: ${cleanupErr})` : errorMessage,
        reason,
        ...(planRestoreBlock ? { restoreBlock: planRestoreBlock } : {}),
      });
    }
  }

  // ---- Destination side ---------------------------------------------------

  async function freeBytesAt(path: string): Promise<number | null> {
    let probe = path;
    for (;;) {
      try {
        const st = statfsSync(probe);
        const bavail = Number(st.bavail);
        const bsize = Number(st.bsize);
        if (Number.isFinite(bavail) && Number.isFinite(bsize)) return bavail * bsize;
        return null;
      } catch {
        const parent = dirname(probe);
        if (parent === probe) return null;
        probe = parent;
      }
    }
  }

  async function handleDestPreflight(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const protocol = body.protocolVersion;
    if (protocol !== MOVE_PROTOCOL_VERSION) {
      return Response.json(
        { error: `move protocol version mismatch: source ${String(protocol)} vs destination ${MOVE_PROTOCOL_VERSION}` },
        { status: 409 },
      );
    }
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const fromRaw = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : null;
    const fromId = fromRaw && typeof fromRaw.id === "string" ? fromRaw.id : "";
    if (!MOVE_ID_RE.test(moveID) || !/^ses/.test(sessionID) || !fromId) {
      return Response.json({ error: "invalid move preflight payload" }, { status: 400 });
    }
    const self = deps.self();
    if (fromId === self.id) return Response.json({ error: "cannot move from the same machine" }, { status: 400 });
    const list = deps.machineList();
    if (!list.machines.some((m) => m.id === fromId)) {
      return Response.json({ error: `unknown source machine: ${fromId}` }, { status: 404 });
    }

    const infoRes = await engineJson("/api/info");
    if (!infoRes.ok) {
      return Response.json({ error: "destination engine is not reachable" }, { status: 503 });
    }

    const destHome = self.home;
    const estimated = typeof body.estimatedBytes === "number" && Number.isFinite(body.estimatedBytes) ? body.estimatedBytes : 0;
    const bundleEstimate =
      typeof body.bundleEstimateBytes === "number" && Number.isFinite(body.bundleEstimateBytes) && body.bundleEstimateBytes >= 0
        ? body.bundleEstimateBytes
        : estimated;
    const freeReadings: number[] = [];
    for (const p of [...new Set([destHome, stateDirPath()])]) {
      const free = await freeBytesAt(p);
      if (free !== null) freeReadings.push(free);
    }
    const freeBytes = freeReadings.length > 0 ? Math.min(...freeReadings) : null;
    if (freeBytes !== null) {
      const required = bundleEstimate + estimated + MOVE_DISK_MARGIN_BYTES;
      if (freeBytes < required) {
        return Response.json(
          {
            error: `destination does not have enough disk space: needs ~${required} bytes (staging copy + reuse backup), free ${freeBytes} bytes`,
            freeBytes,
            requiredBytes: required,
          },
          { status: 507 },
        );
      }
    }

    // Session conflict rule (reconciles our own interrupted import first).
    const sessionConflict = await checkDestinationSessionConflict(sessionID);
    if (sessionConflict) {
      return Response.json({ error: sessionConflict.error }, { status: sessionConflict.status });
    }

    const candidates: Array<Record<string, unknown>> = [];
    const gitBody = body.git && typeof body.git === "object" ? (body.git as Record<string, unknown>) : null;
    if (gitBody) {
      const dirs = await listKnownProjectDirs(async (p) => {
        const r = await engineJson(p);
        if (!r.ok) throw new Error(`project list failed (${r.status})`);
        return r.data;
      });
      const repoRelHome = typeof gitBody.repoRelHome === "string" ? gitBody.repoRelHome : null;
      if (repoRelHome !== null) {
        const norm = safeRelativePath(repoRelHome, { allowEmpty: true });
        if (norm !== null) dirs.push(join(destHome, norm));
      }
      const sourceRootCommit = typeof gitBody.rootCommit === "string" ? gitBody.rootCommit : "";
      for (const m of movesFile.moves) {
        if (m.sessionID !== sessionID || m.role !== "source" || !m.originRepo) continue;
        if (existsSync(m.originRepo.path)) dirs.push(m.originRepo.path);
      }
      const seenRoots = new Set<string>();
      for (const dir of dirs) {
        if (typeof dir !== "string" || dir.length === 0) continue;
        if (!existsSync(dir)) continue;
        const root = await gitRepoRoot(dir);
        if (!root || seenRoots.has(root)) continue;
        seenRoots.add(root);
        const inspection = await inspectDestinationRepo(root);
        if (!inspection) continue;
        const branch = typeof gitBody.branch === "string" ? gitBody.branch : null;
        const branchRef = await inspectBranchRef(root, branch);
        const recordedOrigin = await verifyRecordedOrigin(sessionID, root, sourceRootCommit, fromId);
        candidates.push({ ...inspection, branchRef, ...(recordedOrigin ? { recordedOrigin: true } : {}) });
      }
    }

    return Response.json({
      ok: true,
      protocolVersion: MOVE_PROTOCOL_VERSION,
      freeBytes,
      destinationHome: destHome,
      candidates,
    });
  }

  async function handleDestPlan(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    if (body.protocolVersion !== MOVE_PROTOCOL_VERSION) {
      return Response.json(
        {
          error: `move protocol version mismatch: source ${String(body.protocolVersion)} vs destination ${MOVE_PROTOCOL_VERSION}`,
        },
        { status: 409 },
      );
    }
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const fromRaw = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : null;
    const fromId = fromRaw && typeof fromRaw.id === "string" ? fromRaw.id : "";
    const fromName = fromRaw && typeof fromRaw.name === "string" ? fromRaw.name : fromId;
    if (!MOVE_ID_RE.test(moveID) || !/^ses/.test(sessionID) || !fromId) {
      return Response.json({ error: "invalid move plan payload" }, { status: 400 });
    }
    if (incomingMap[moveID]) return Response.json({ error: "move already planned" }, { status: 409 });
    for (const [oldID, oldRaw] of Object.entries(incomingMap)) {
      const old = oldRaw as IncomingRecord;
      if (!old || old.sessionID !== sessionID) continue;
      const importInfo = liveImports.get(oldID);
      if (importInfo) {
        const since = new Date(importInfo.startedAt).toISOString();
        const by = new Date(importInfo.deadline).toISOString();
        return Response.json(
          {
            error: `an earlier move${old.fromName ? ` from ${old.fromName}` : ""} is still importing this chat on the destination since ${since}; it will end by ${by} at the latest — try again when that import has finished`,
          },
          { status: 409 },
        );
      }
      if (liveApplies.has(oldID)) {
        return Response.json(
          {
            error: `an earlier move${old.fromName ? ` from ${old.fromName}` : ""} is still applying files for this chat on the destination; try again when that finishes`,
          },
          { status: 409 },
        );
      }
      if ((liveTransfers.get(oldID) ?? 0) > 0) {
        return Response.json(
          {
            error: `an earlier move${old.fromName ? ` from ${old.fromName}` : ""} is still sending files for this chat to the destination; try again when that transfer has finished`,
          },
          { status: 409 },
        );
      }
    }
    const self = deps.self();
    const destHome = self.home;
    const list = deps.machineList();
    if (!list.machines.some((m) => m.id === fromId)) {
      return Response.json({ error: `unknown source machine: ${fromId}` }, { status: 404 });
    }
    const by = body.by === "agent" ? "agent" : "user";
    const cont = body.continue === true;
    const instruction = typeof body.instruction === "string" ? body.instruction : undefined;
    const estimated = typeof body.estimatedBytes === "number" && Number.isFinite(body.estimatedBytes) ? body.estimatedBytes : 0;

    // Restore any earlier failed import of this chat before checking conflicts or
    // planning the next attempt (Try again).
    for (const [oldID, oldRaw] of Object.entries(incomingMap)) {
      const old = oldRaw as IncomingRecord;
      if (!old || old.sessionID !== sessionID) continue;
      if (!needsImportRestore(old.journal.imported)) continue;
      if (isSupersededRecord(old)) {
        const recOld = findMoveRecord(oldID);
        const block = currentRestoreBlock(old, recOld);
        if (recOld) setRecordRestoreBlock(recOld, block);
        return Response.json(
          { error: restorePlan409(block, true), restoreBlock: block },
          { status: 409 },
        );
      }
      const restoredChatIds = old.journal.imported!.backups.map((b) => b.id);
      await rollbackImported(old);
      if (needsImportRestore(old.journal.imported)) {
        const recOld = findMoveRecord(oldID);
        const block = currentRestoreBlock(old, recOld);
        if (recOld) setRecordRestoreBlock(recOld, block);
        return Response.json(
          { error: restorePlan409(block, false), restoreBlock: block },
          { status: 409 },
        );
      }
      const recRestored = findMoveRecord(oldID);
      if (recRestored && recRestored.restoreBlock) delete recRestored.restoreBlock;
      appendRecordNote(
        recRestored,
        `destination chat${restoredChatIds.length === 1 ? "" : "s"} ${restoredChatIds.join(", ")} restored from backup before trying again`,
      );
    }
    // Session conflict rule (reconciles our own interrupted import first).
    const sessionConflict = await checkDestinationSessionConflict(sessionID);
    if (sessionConflict) {
      return Response.json({ error: sessionConflict.error }, { status: sessionConflict.status });
    }

    type OldPlan = { oldID: string; old: IncomingRecord; retire: boolean; supersede: boolean };
    const oldPlans: OldPlan[] = [];
    const restoredIds: string[] = [];
    for (const [oldID, oldRaw] of [...Object.entries(incomingMap)]) {
      if (oldID === moveID) continue;
      const old = oldRaw as IncomingRecord;
      if (!old || old.sessionID !== sessionID) continue;
      if (old.fromId === fromId && incomingCanRetire(oldID, old)) {
        oldPlans.push({ oldID, old, retire: true, supersede: false });
        continue;
      }
      if (incomingCanRetire(oldID, old)) continue;
      if (!isSupersededRecord(old) && old.journal.reuse) {
        const backupDir = old.journal.reuse.backupDir;
        const rollbackNote = rollbackReuse(old.journal, old);
        if (rollbackNote !== null || old.journal.reuse) {
          for (const id of restoredIds) {
            appendRecordNote(findMoveRecord(id), "checkout restored from backup before the newer move");
          }
          if (restoredIds.length > 0) saveMoves();
          return Response.json(
            {
              error: `an earlier move of this chat left a half-done in-place checkout that could not be restored now; its backup folder is ${backupDir}; restore or finish that checkout before trying again`,
            },
            { status: 409 },
          );
        }
        restoredIds.push(oldID);
      }
      oldPlans.push({ oldID, old, retire: false, supersede: true });
    }
    let oldRecordsChanged = false;
    for (const plan of oldPlans) {
      if (plan.retire) {
        retireUploadRecord(plan.oldID, plan.old, "superseded by a newer move of this chat from the same machine", Date.now());
        oldRecordsChanged = true;
        continue;
      }
      if (!plan.supersede) continue;
      plan.old.supersededBy = moveID;
      if (restoredIds.includes(plan.oldID)) {
        appendRecordNote(findMoveRecord(plan.oldID), "checkout restored from backup before the newer move");
      }
      appendRecordNote(
        findMoveRecord(plan.oldID),
        `superseded by newer move ${moveID}; remaining chats, marks, repositories, worktrees and checkouts are left untouched`,
      );
      oldRecordsChanged = true;
    }
    if (oldRecordsChanged) saveMoves();
    // A superseded or older same-chat record may still release its own proven index lock.
    for (const old of Object.values(incomingMap) as IncomingRecord[]) {
      if (old.sessionID !== sessionID) continue;
      if (old.supersededBy || old.fromId === fromId) releaseIndexLock(old.journal.indexLock);
    }
    const noFiles = body.noFiles === true;
    const sessionDir = typeof body.sessionDir === "string" ? body.sessionDir : "";
    const sourceHome = typeof body.sourceHome === "string" ? body.sourceHome : "";
    const sessionRelHomeRaw = typeof body.sessionRelHome === "string" ? body.sessionRelHome : null;
    const gitBody = body.git && typeof body.git === "object" ? (body.git as Record<string, unknown>) : null;
    const repoChoice = body.repoChoice && typeof body.repoChoice === "object" ? (body.repoChoice as Record<string, unknown>) : null;

    let targetSessionDir = "";
    let knownShas: string[] = [];
    const incomingPlan: IncomingPlan = { fileKind: "none", targetSessionDir: "" };

    const planCreateRepo = async (
      repoRelHomeRaw: unknown,
      sessionRelInRepo: string,
      sourceRootCommit: string,
    ): Promise<{ ok: true; repoRoot: string; targetSessionDir: string; note?: string } | { ok: false; error: string }> => {
      const relRaw = typeof repoRelHomeRaw === "string" ? repoRelHomeRaw : (typeof gitBody?.repoRelHome === "string" ? gitBody.repoRelHome : null);
      const repoRelHome = relRaw !== null ? safeRelativePath(relRaw, { allowEmpty: true }) : null;
      if (repoRelHome === null) return { ok: false, error: "invalid repository home-relative path" };
      const base = resolve(destHome, repoRelHome);
      if (!isInside(destHome, base)) return { ok: false, error: "repository path escapes destination home" };
      let targetRepoRoot = base;
      if (pathExists(targetRepoRoot)) {
        const st = lstatSync(targetRepoRoot);
        const isEmptyDir = st.isDirectory() && readdirSync(targetRepoRoot).length === 0;
        if (!isEmptyDir) {
          let i = 2;
          while (true) {
            const cand = `${base}-${i}`;
            if (!pathExists(cand)) {
              targetRepoRoot = cand;
              break;
            }
            try {
              if (lstatSync(cand).isDirectory() && readdirSync(cand).length === 0) {
                targetRepoRoot = cand;
                break;
              }
            } catch {
              /* retry */
            }
            i++;
          }
        }
      }
      const targetSessionDirCreate = join(targetRepoRoot, sessionRelInRepo);
      if (!isInside(targetRepoRoot, targetSessionDirCreate)) {
        return { ok: false, error: "invalid session path in repository" };
      }
      const note = await recordedOriginNote(sessionID, sourceRootCommit);
      return { ok: true, repoRoot: targetRepoRoot, targetSessionDir: targetSessionDirCreate, ...(note ? { note } : {}) };
    };

    if (noFiles) {
      targetSessionDir =
        sessionDir && sourceHome && resolve(sessionDir) === resolve(sourceHome)
          ? destHome
          : resolve(sessionDir) === resolve("/")
            ? "/"
            : destHome;
      incomingPlan.fileKind = "none";
      incomingPlan.targetSessionDir = targetSessionDir;
    } else if (gitBody) {
      if (!repoChoice) return Response.json({ error: "repoChoice is required for a git session" }, { status: 400 });
      const sessionRelInRepo = typeof gitBody.sessionRelInRepo === "string" ? safeRelativePath(gitBody.sessionRelInRepo, { allowEmpty: true }) : null;
      if (sessionRelInRepo === null) return Response.json({ error: "invalid sessionRelInRepo" }, { status: 400 });
      const sourceBranch = typeof gitBody.branch === "string" && gitBody.branch.length > 0 ? gitBody.branch : null;
      const sourceHead = typeof gitBody.head === "string" ? gitBody.head : "";
      const kind = repoChoice.kind;
      if (kind === "existing") {
        const repoRootRaw = typeof repoChoice.repoRoot === "string" ? repoChoice.repoRoot : "";
        const repoRoot = await gitRepoRoot(repoRootRaw);
        if (!repoRoot || resolve(repoRoot) !== resolve(repoRootRaw)) {
          return Response.json({ error: "selected destination repository no longer exists" }, { status: 409 });
        }
        const lockedResponse = await withRepoLock(repoRoot, req.signal, async (): Promise<Response | null> => {
        const inspection = await inspectDestinationRepo(repoRoot);
        if (!inspection) return Response.json({ error: "destination repository is unreadable" }, { status: 409 });
        const sourceRoot = typeof gitBody.rootCommit === "string" ? gitBody.rootCommit : "";
        const sourceRemote = {
          configured: typeof gitBody.remote === "string" ? gitBody.remote : null,
          expanded: typeof gitBody.remoteExpanded === "string" ? gitBody.remoteExpanded : null,
        };
        const remoteProof =
          inspection.rootCommit === sourceRoot &&
          remoteIdentitiesEqual(sourceRemote, {
            configured: inspection.remote,
            expanded: inspection.remoteExpanded ?? null,
          });
        const originProof = sourceRoot.length > 0 && (await verifyRecordedOrigin(sessionID, repoRoot, sourceRoot, fromId));
        const ownDeparture = departures[sessionID];
        const departureProof =
          !!ownDeparture &&
          resolve(ownDeparture.repoRoot) === resolve(repoRoot) &&
          !(await hasUnsupportedReuseCheckout(repoRoot)) &&
          (await checkoutMatchesDeparture(repoRoot, ownDeparture));
        if (!remoteProof && !originProof && !departureProof) {
          // No proof this is the same repository: never touch it, create a new folder instead.
          const fallback = await planCreateRepo(
            repoChoice.repoRelHome ?? null,
            sessionRelInRepo,
            sourceRoot,
          );
          if (!fallback.ok) return Response.json({ error: fallback.error }, { status: 400 });
          targetSessionDir = fallback.targetSessionDir;
          knownShas = [];
          Object.assign(incomingPlan, {
            fileKind: "git",
            gitMode: "create",
            repoRoot: fallback.repoRoot,
            worktreePath: null,
            branchName: sourceBranch,
            branchAction: "create-repo",
            sourceBranch,
            sourceHead,
            sessionRelInRepo,
            targetSessionDir,
            targetRepoRoot: fallback.repoRoot,
            ...(fallback.note ? { note: fallback.note } : {}),
          });
          return null;
        }
        const branchRef = await inspectBranchRef(repoRoot, sourceBranch);
        const departure = departures[sessionID];
        const canReuse =
          !!departure &&
          resolve(departure.repoRoot) === resolve(repoRoot) &&
          !(await hasUnsupportedReuseCheckout(repoRoot)) &&
          (await checkoutMatchesDeparture(repoRoot, departure));
        if (canReuse) {
          const target = join(repoRoot, sessionRelInRepo);
          if (!isInside(repoRoot, target)) return Response.json({ error: "invalid session path in repository" }, { status: 400 });
          targetSessionDir = target;
          knownShas = [inspection.head ?? "", branchRef.head ?? ""].filter(Boolean);
          Object.assign(incomingPlan, {
            fileKind: "git",
            gitMode: "reuse",
            repoRoot,
            worktreePath: null,
            branchName: null,
            branchAction: "reuse-existing-checkout",
            sourceBranch,
            sourceHead,
            sessionRelInRepo,
            targetSessionDir,
            targetRepoRoot: repoRoot,
          });
        } else {
          let branchAction = typeof repoChoice.branchAction === "string" ? repoChoice.branchAction : "new-branch";
          if (branchAction === "existing-branch") {
            if (!branchRef.exists || branchRef.checkedOut) {
              return Response.json({ error: "destination branch state changed during planning" }, { status: 409 });
            }
            const expectedRefHead = typeof repoChoice.expectedBranchRefHead === "string" ? repoChoice.expectedBranchRefHead : null;
            if (expectedRefHead && branchRef.head !== expectedRefHead) {
              return Response.json({ error: "destination branch changed during planning" }, { status: 409 });
            }
            // Never advance an existing branch: take it only when it already
            // points at the source commit; otherwise treat it as a name collision.
            if (branchRef.head !== sourceHead) branchAction = "new-branch";
          }
          const worktreePath = await chooseWorktreePath(repoRoot, sourceBranch, moveID);
          let branchName: string | null = null;
          if (branchAction === "detached" || !sourceBranch) branchName = null;
          else if (branchAction === "existing-branch" || branchAction === "create-branch") branchName = sourceBranch;
          else branchName = await chooseNewBranchName(repoRoot, sourceBranch, fromName, fromId);
          const target = join(worktreePath, sessionRelInRepo);
          if (!isInside(worktreePath, target)) return Response.json({ error: "invalid session path in worktree" }, { status: 400 });
          targetSessionDir = target;
          knownShas = [inspection.head ?? "", branchRef.head ?? ""].filter(Boolean);
          Object.assign(incomingPlan, {
            fileKind: "git",
            gitMode: "worktree",
            repoRoot,
            worktreePath,
            branchName,
            branchAction: branchName === null ? "detached" : branchAction,
            sourceBranch,
            sourceHead,
            sessionRelInRepo,
            targetSessionDir,
            targetRepoRoot: worktreePath,
          });
        }
          return null;
        });
        if (lockedResponse) return lockedResponse;
      } else if (kind === "create") {
        const fallback = await planCreateRepo(
          repoChoice.repoRelHome ?? null,
          sessionRelInRepo,
          typeof gitBody.rootCommit === "string" ? gitBody.rootCommit : "",
        );
        if (!fallback.ok) return Response.json({ error: fallback.error }, { status: 400 });
        targetSessionDir = fallback.targetSessionDir;
        knownShas = [];
        Object.assign(incomingPlan, {
          fileKind: "git",
          gitMode: "create",
          repoRoot: fallback.repoRoot,
          worktreePath: null,
          branchName: sourceBranch,
          branchAction: "create-repo",
          sourceBranch,
          sourceHead,
          sessionRelInRepo,
          targetSessionDir,
          targetRepoRoot: fallback.repoRoot,
          ...(fallback.note ? { note: fallback.note } : {}),
        });
      } else {
        return Response.json({ error: "unknown repoChoice kind" }, { status: 400 });
      }
    } else {
      const rel = sessionRelHomeRaw !== null ? safeRelativePath(sessionRelHomeRaw, { allowEmpty: true }) : null;
      if (rel === null || rel === "") return Response.json({ error: "invalid session home-relative path" }, { status: 400 });
      const base = resolve(destHome, rel);
      if (!isInside(destHome, base) || base === resolve(destHome)) {
        return Response.json({ error: "session path escapes destination home" }, { status: 400 });
      }
      let target = base;
      let i = 2;
      while (pathExists(target)) {
        target = `${base}-${i}`;
        i++;
      }
      targetSessionDir = target;
      incomingPlan.fileKind = "non-git";
      incomingPlan.targetSessionDir = target;
    }

    incomingPlan.targetSessionDir = targetSessionDir;
    const incoming: IncomingRecord = {
      moveID,
      sessionID,
      fromId,
      fromName,
      fromHome: sourceHome,
      sourceSessionDir: sessionDir,
      sourceHome,
      sessionRelHome: sessionRelHomeRaw,
      targetSessionDir,
      noFiles,
      by,
      continue: cont,
      ...(instruction !== undefined ? { instruction } : {}),
      createdAt: Date.now(),
      plan: incomingPlan,
      knownShas,
      journal: { stagedFiles: [], createdPaths: [] },
      ...currentOwnerFields(),
    };
    incomingMap[moveID] = incoming;
    const destRecord: MoveRecord = {
      moveID,
      sessionID,
      from: fromId,
      to: self.id,
      fromName,
      toName: self.name,
      by,
      continue: cont,
      ...(instruction !== undefined ? { instruction } : {}),
      step: "preflight",
      progress: 10,
      phase: "preparing",
      bytesDone: 0,
      bytesTotal: Math.max(0, Math.floor(estimated)),
      startedAt: Date.now(),
      updatedAt: Date.now(),
      role: "destination",
      ...currentOwnerFields(),
    };
    addMoveRecord(destRecord);
    saveMoves();
    emitMove(destRecord);

    return Response.json({
      ok: true,
      protocolVersion: MOVE_PROTOCOL_VERSION,
      targetSessionDir,
      destinationHome: destHome,
      repo: {
        mode: incomingPlan.gitMode ?? null,
        repoRoot: incomingPlan.repoRoot ?? null,
        strategy: incomingPlan.gitMode,
        worktreePath: incomingPlan.worktreePath ?? null,
        branchName: incomingPlan.branchName ?? null,
        branchAction: incomingPlan.branchAction ?? null,
        ...(incomingPlan.note ? { note: incomingPlan.note } : {}),
      },
      knownShas,
    });
  }

  async function ensureStageDir(incoming: IncomingRecord): Promise<string> {
    const recordStageIdentity = (dir: string): void => {
      const rec = findMoveRecord(incoming.moveID);
      if (!rec) return;
      try {
        const st = lstatSync(dir);
        rec.stagingDir = { path: dir, dev: st.dev, ino: st.ino };
      } catch {
        /* ignore */
      }
    };
    if (incoming.journal.stageDir) {
      recordStageIdentity(incoming.journal.stageDir);
      saveMoves();
      return incoming.journal.stageDir;
    }
    const dir = join(dirname(movesFilePath(deps.sandbox, deps.port)), "move-staging", incoming.moveID);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    incoming.journal.stageDir = dir;
    recordStageIdentity(dir);
    saveMoves();
    return dir;
  }

  async function handleDestStage(req: Request, url: URL): Promise<Response> {
    const moveID = url.searchParams.get("moveID") ?? "";
    const name = url.searchParams.get("name") ?? "";
    if (!MOVE_ID_RE.test(moveID) || !/^[a-zA-Z0-9._-]{1,80}$/.test(name) || name.includes("..")) {
      return Response.json({ error: "invalid staging request" }, { status: 400 });
    }
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    beginLiveTransfer(moveID);
    try {
      return await handleDestStageStream(req, incoming, moveID, name);
    } finally {
      endLiveTransfer(moveID);
    }
  }

  async function handleDestStageStream(
    req: Request,
    incoming: IncomingRecord,
    moveID: string,
    name: string,
  ): Promise<Response> {
    const dir = await ensureStageDir(incoming);
    const destPath = join(dir, name);
    if (!isInside(dir, destPath) || destPath === dir) {
      return Response.json({ error: "invalid staging path" }, { status: 400 });
    }
    let total = 0;
    const baseStaged = incoming.journal.stagedBytes ?? 0;
    const rec = findMoveRecord(moveID);
    let lastDestProgress = 0;
    // Write to a private temp name and rename only on complete success, so an
    // interrupted attempt can never leave a half-written staged file or race
    // with a clean retry writing the same name.
    const tempPath = `${destPath}.part-${randomBytes(6).toString("hex")}`;
    const fh = await open(tempPath, "wx", 0o600);
    try {
      const reader = req.body?.getReader();
      if (reader) {
        for (;;) {
          if (req.signal.aborted) throw new Error("upload cancelled");
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          let off = 0;
          while (off < value.byteLength) {
            const res = await fh.write(value, off, value.byteLength - off);
            if (res.bytesWritten <= 0) throw new Error("could not write staged upload");
            off += res.bytesWritten;
          }
          if (rec) {
            const now = Date.now();
            if (now - lastDestProgress >= 150) {
              lastDestProgress = now;
              const done = baseStaged + total;
              rec.bytesDone = rec.bytesTotal !== undefined ? Math.min(done, rec.bytesTotal) : done;
              rec.phase = `receiving ${name}`;
              rec.updatedAt = now;
              emitMove(rec);
            }
          }
        }
      }
      await fh.close();
      if (req.signal.aborted) throw new Error("upload cancelled");
      renameSync(tempPath, destPath);
    } catch (err) {
      await fh.close().catch(() => undefined);
      rmSync(tempPath, { force: true });
      return Response.json(
        { error: err instanceof Error ? err.message : "upload failed" },
        { status: 400 },
      );
    }
    if (!incoming.journal.stagedFiles.includes(name)) incoming.journal.stagedFiles.push(name);
    // Retried uploads replace an earlier staged file, so count each staged
    // file's latest size rather than blindly accumulating retries.
    incoming.journal.stagedBytes = Math.max(baseStaged, 0) + total;
    if (rec) {
      rec.bytesDone = rec.bytesTotal !== undefined ? Math.min(incoming.journal.stagedBytes, rec.bytesTotal) : incoming.journal.stagedBytes;
      rec.phase = `staged ${name}`;
      rec.updatedAt = Date.now();
    }
    saveMoves();
    if (rec) emitMove(rec);
    return Response.json({ ok: true, bytes: total });
  }

  const REUSE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

  class ReuseConflictError extends Error {}

  function moveBackupsRoot(): string {
    return join(dirname(movesFilePath(deps.sandbox, deps.port)), "move-backups");
  }

  function importBackupDir(moveID: string): string {
    return join(moveBackupsRoot(), moveID, "import");
  }

  function removeImportBackupDir(moveID: string): void {
    const root = resolve(moveBackupsRoot());
    const dir = resolve(importBackupDir(moveID));
    if (!isInside(root, dir)) return;
    try {
      const st = lstatSync(dir);
      if (st.isDirectory() && !st.isSymbolicLink()) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* absent */
    }
    try {
      rmdirSync(dirname(dir));
    } catch {
      /* not empty (for example the reuse backup of this move) or absent */
    }
  }

  function backupTopDirName(path: string): string | null {
    const root = resolve(moveBackupsRoot());
    const p = resolve(path);
    if (!isInside(root, p)) return null;
    const rel = p.slice(root.length + 1);
    const name = rel.split("/")[0] ?? "";
    return name.length > 0 ? name : null;
  }

  function needsImportRestore(imp: NonNullable<Journal["imported"]> | undefined | null): boolean {
    if (!imp) return false;
    if (imp.restorePending) return true;
    return (imp.backups ?? []).some((b) => !b.restored && !(imp.createdIds ?? []).includes(b.id));
  }

  function stagingHoldsNeededImportBackup(incoming: IncomingRecord): boolean {
    const imp = incoming.journal.imported;
    const stage = incoming.journal.stageDir;
    if (!imp || !stage || !needsImportRestore(imp)) return false;
    const root = resolve(stage);
    return imp.backups.some((b) => !b.restored && isInside(root, resolve(b.path)));
  }

  function importRestorePendingNote(imp: NonNullable<Journal["imported"]>): string {
    const missing = (imp.backups ?? []).filter((b) => !b.restored);
    const parts: string[] = [];
    for (const b of missing) {
      const msgPath = b.messagesFile ? join(dirname(b.path), b.messagesFile) : "";
      parts.push(
        `destination chat ${b.id} is missing and could not be restored yet; its backup is at ${b.path}${msgPath ? ` (messages at ${msgPath})` : ""}`,
      );
    }
    if (parts.length === 0 && imp.restoreErrors && imp.restoreErrors.length > 0) {
      parts.push(`import restore incomplete: ${imp.restoreErrors.join("; ")}`);
    }
    return parts.join("; ");
  }

  function sha256Data(data: Uint8Array | string): string {
    return createHash("sha256").update(data).digest("hex");
  }

  function sha256FileSync(abs: string): string {
    const fd = openSync(abs, "r");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    try {
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
      }
    } finally {
      closeSync(fd);
    }
    return hash.digest("hex");
  }

  function gitSync(args: string[], cwd: string): { code: number; stdout: Uint8Array; stderr: string } {
    const res = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false", ...args], {
      cwd,
      env: buildGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: typeof res.exitCode === "number" ? res.exitCode : 1,
      stdout: res.stdout instanceof Uint8Array ? res.stdout : new Uint8Array(0),
      stderr: new TextDecoder().decode(res.stderr),
    };
  }

  function captureRepoOwnership(repoRoot: string): { ok: true; ownership: RepoOwnership } | { ok: false; error: string } {
    const refs: Record<string, string> = {};
    const r = gitSync(["for-each-ref", "--format=%(refname) %(objectname)"], repoRoot);
    if (r.code !== 0) {
      return { ok: false, error: `git for-each-ref failed: ${r.stderr.trim().slice(0, 160) || `exit ${r.code}`}` };
    }
    for (const line of new TextDecoder().decode(r.stdout).split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const sp = t.indexOf(" ");
      if (sp <= 0) continue;
      refs[t.slice(0, sp)] = t.slice(sp + 1).trim();
    }
    const worktrees: string[] = [];
    const w = gitSync(["worktree", "list", "--porcelain"], repoRoot);
    if (w.code !== 0) {
      return { ok: false, error: `git worktree list failed: ${w.stderr.trim().slice(0, 160) || `exit ${w.code}`}` };
    }
    for (const line of new TextDecoder().decode(w.stdout).split("\n")) {
      if (line.startsWith("worktree ")) worktrees.push(resolve(line.slice(9).trim()));
    }
    worktrees.sort();
    return { ok: true, ownership: { worktrees, refs } };
  }

  function refsDiffer(a: Record<string, string>, b: Record<string, string>): boolean {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    if (ak.length !== bk.length) return true;
    for (let i = 0; i < ak.length; i++) {
      if (ak[i] !== bk[i] || a[ak[i]!] !== b[bk[i]!]) return true;
    }
    return false;
  }

  function worktreeRepoForeignState(attempt: NonNullable<Journal["worktreeAttempt"]>, repoRoot: string, wtPath: string): string | null {
    const before = attempt.repoBefore;
    if (!before) return "repository ownership was not recorded";
    const capture = captureRepoOwnership(repoRoot);
    if (!capture.ok) return `repository ownership could not be checked (${capture.error})`;
    const cur = capture.ownership;
    const expectedRefs: Record<string, string> = { ...before.refs };
    if (attempt.branchCreated && attempt.branch && attempt.sourceHead) {
      expectedRefs[`refs/heads/${attempt.branch}`] = attempt.sourceHead;
    }
    if (refsDiffer(cur.refs, expectedRefs)) return "repository has another branch, ref, stash or commit";
    const expectedWorktrees = existsSync(wtPath) ? [...new Set([...before.worktrees, resolve(wtPath)])].sort() : before.worktrees.slice();
    if (cur.worktrees.length !== expectedWorktrees.length || cur.worktrees.some((p, i) => p !== expectedWorktrees[i])) {
      return "repository has another worktree";
    }
    return null;
  }

  function createdRepoForeignState(created: NonNullable<Journal["createdRepo"]>, incoming: IncomingRecord): string | null {
    const branch = created.branch ?? (incoming.plan.sourceBranch || "move");
    if (!created.sourceHead) return "repository ownership was not recorded";
    const capture = captureRepoOwnership(created.path);
    if (!capture.ok) return `repository ownership could not be checked (${capture.error})`;
    const cur = capture.ownership;
    const expectedRef = `refs/heads/${branch}`;
    for (const [name, oid] of Object.entries(cur.refs)) {
      if (name !== expectedRef || oid !== created.sourceHead) return "repository has another branch, ref, stash or commit";
    }
    if (cur.worktrees.some((p) => p !== resolve(created.path))) return "repository has another worktree";
    return null;
  }

  function pruneMoveBackups(): void {
    const root = moveBackupsRoot();
    if (!existsSync(root)) return;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    const protectedNames = new Set<string>();
    for (const raw of Object.values(incomingMap)) {
      const inc = raw as IncomingRecord;
      for (const b of inc?.journal?.imported?.backups ?? []) {
        const top = backupTopDirName(b.path);
        if (top) protectedNames.add(top);
      }
      const provTop = backupTopDirName(inc?.journal?.imported?.provenancePath ?? "");
      if (provTop) protectedNames.add(provTop);
    }
    const cutoff = Date.now() - REUSE_RETENTION_MS;
    for (const name of names) {
      if (name === "kept" || protectedNames.has(name)) continue;
      const dir = join(root, name);
      let created: number | null = null;
      try {
        const raw = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8")) as Record<string, unknown>;
        if (typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)) created = raw.createdAt;
      } catch {
        /* fall back to directory mtime */
      }
      if (created === null) {
        try {
          created = lstatSync(dir).mtimeMs;
        } catch {
          continue;
        }
      }
      if (created < cutoff) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    }
  }

  function appendRecordNote(rec: MoveRecord | null | undefined, note: string): void {
    if (!rec) return;
    if (rec.error && rec.error.includes(note)) return;
    rec.error = rec.error ? `${rec.error}; ${note}` : note;
  }

  function removeMarkedSourceTempDir(moveID: string, dir: string): boolean {
    try {
      const marker = join(dir, SOURCE_TEMP_MARKER);
      const st = lstatSync(marker);
      if (!st.isFile() || st.isSymbolicLink()) return false;
      if (readFileSync(marker, "utf8") !== `${moveID}\n`) return false;
      rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  function stagingIdentityMatches(moveID: string, dir: string): boolean {
    const rec = movesFile.moves.find((m) => m.moveID === moveID);
    const id = rec?.stagingDir;
    if (!id || resolve(id.path) !== resolve(dir)) return false;
    try {
      const st = lstatSync(dir);
      return st.isDirectory() && !st.isSymbolicLink() && st.dev === id.dev && st.ino === id.ino;
    } catch {
      return false;
    }
  }

  function incomingOwnerProvablyDead(moveID: string, incoming: IncomingRecord): boolean {
    if (
      (typeof incoming.ownerPid === "number" && incoming.ownerPid > 0) ||
      (typeof incoming.ownerStart === "string" && incoming.ownerStart.length > 0)
    ) {
      return ownerProvablyDead(incoming);
    }
    const rec = movesFile.moves.find((m) => m.moveID === moveID);
    return ownerProvablyDead(rec);
  }

  /** Boot cleanup for recorded source temp folders and destination staging dirs. */
  function sweepBootLeftovers(): void {
    let touched = false;
    for (const m of movesFile.moves) {
      if (activeMoves.has(m.moveID)) continue;
      if (!ownerProvablyDead(m)) continue;
      if (m.tempDirIdentity) {
        const id = m.tempDirIdentity;
        let st;
        try {
          st = lstatSync(id.path);
        } catch {
          st = null;
        }
        if (!st) {
          delete m.tempDir;
          delete m.tempDirIdentity;
          touched = true;
        } else if (st.isDirectory() && !st.isSymbolicLink() && st.dev === id.dev && st.ino === id.ino) {
          if (removeMarkedSourceTempDir(m.moveID, id.path)) {
            delete m.tempDir;
            delete m.tempDirIdentity;
            touched = true;
          } else {
            appendRecordNote(m, `left temp folder at ${id.path} (unexpected entries)`);
            touched = true;
          }
        } else {
          appendRecordNote(m, `left temp folder at ${id.path} (changed since recorded)`);
          touched = true;
        }
      }
      if (m.stagingDir) {
        if (Object.prototype.hasOwnProperty.call(incomingMap, m.moveID)) continue;
        const id = m.stagingDir;
        let st;
        try {
          st = lstatSync(id.path);
        } catch {
          st = null;
        }
        if (!st) {
          delete m.stagingDir;
          touched = true;
        } else if (st.isDirectory() && !st.isSymbolicLink() && st.dev === id.dev && st.ino === id.ino) {
          try {
            rmSync(id.path, { recursive: true, force: true });
            delete m.stagingDir;
            touched = true;
          } catch {
            appendRecordNote(m, `left staging folder at ${id.path}`);
            touched = true;
          }
        } else {
          appendRecordNote(m, `left staging folder at ${id.path} (changed since recorded)`);
          touched = true;
        }
      }
    }
    if (touched) saveMoves();
  }

  async function reuseHook(phase: string): Promise<void> {
    const dir = process.env.WEBUI_MOVE_REUSE_HOOK_DIR;
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, `${phase}.ready`), `${Date.now()}\n`, { mode: 0o600 });
    } catch {
      /* hook is test-only best effort */
    }
    const release = join(dir, `${phase}.release`);
    const started = Date.now();
    while (!existsSync(release)) {
      if (Date.now() - started > 120_000) throw new Error(`reuse hook ${phase} timed out waiting for release`);
      await new Promise<void>((res) => setTimeout(res, 25));
    }
  }

  interface ReuseWorkItem {
    path: string;
    kind: "file" | "symlink";
    gitMode: string;
    sha: string;
  }

  interface ReuseIgnoredItem {
    path: string;
    srcAbs: string;
    kind: "file" | "symlink";
    mode: number;
    link?: string;
  }

  interface ReuseDeletionItem {
    path: string;
    rec: SentFileRecord;
  }

  interface ReuseDirItem {
    path: string;
    mode: number;
  }

  interface ReusePlan {
    work: ReuseWorkItem[];
    ignored: ReuseIgnoredItem[];
    dirs: ReuseDirItem[];
    deletions: ReuseDeletionItem[];
    returning: Set<string>;
    extractDir: string | null;
    workModes: Record<string, number>;
  }

  async function buildReusePlan(
    repoRoot: string,
    dep: DepartureRecord,
    workCommit: string,
    stageDir: string,
    notSent: NotSentList,
  ): Promise<ReusePlan> {
    const returning = new Set<string>();
    const work: ReuseWorkItem[] = [];
    const entries = await gitListTreeEntries(repoRoot, workCommit);
    for (const ent of entries) {
      if (ent.type !== "blob" || ent.mode === "160000") {
        throw new ReuseConflictError(`returning snapshot contains unsupported entry ${ent.path}`);
      }
      if (ent.mode !== "100644" && ent.mode !== "100755" && ent.mode !== "120000") {
        throw new ReuseConflictError(`returning snapshot has unsupported mode ${ent.mode} for ${ent.path}`);
      }
      const norm = safeRelativePath(ent.path);
      if (!norm || norm !== ent.path || norm === ".git" || norm.startsWith(".git/")) {
        throw new ReuseConflictError(`unsafe returning path ${ent.path.slice(0, 80)}`);
      }
      if (returning.has(norm)) throw new ReuseConflictError(`duplicate returning path ${norm}`);
      if (notSent.complete && notSent.paths.some((p) => norm === p || norm.startsWith(p + "/"))) continue;
      returning.add(norm);
      work.push({
        path: norm,
        kind: ent.mode === "120000" ? "symlink" : "file",
        gitMode: ent.mode,
        sha: ent.sha,
      });
    }

    let extractDir: string | null = null;
    const ignored: ReuseIgnoredItem[] = [];
    const dirs: ReuseDirItem[] = [];
    if (stageHasIgnored(stageDir)) {
      extractDir = mkdtempSync(join(stageDir, "reuse-ignored-"));
      const extractedIgnored = await extractTarSafely(join(stageDir, "ignored.tar"), extractDir, { sync: "none" });
      const explicitDirs = new Set(extractedIgnored.explicitDirs);
      const found: Array<{ path: string; abs: string; kind: "file" | "symlink"; mode: number; link?: string }> = [];
      const visit = (dirRel: string, dirAbs: string): void => {
        let names: string[];
        try {
          names = readdirSync(dirAbs).sort();
        } catch {
          throw new Error(`could not read extracted ignored files at ${dirRel || "."}`);
        }
        for (const name of names) {
          const abs = join(dirAbs, name);
          const rel = dirRel === "" ? name : `${dirRel}/${name}`;
          const st = lstatSync(abs);
          if (st.isDirectory()) {
            const normDir = safeRelativePath(rel);
            if (explicitDirs.has(abs) && normDir && normDir === rel && rel !== ".git" && !rel.startsWith(".git/")) {
              dirs.push({ path: normDir, mode: st.mode & 0o7777 });
            }
            visit(rel, abs);
          } else if (st.isFile()) {
            found.push({ path: rel, abs, kind: "file", mode: st.mode & 0o7777 });
          } else if (st.isSymbolicLink()) {
            found.push({ path: rel, abs, kind: "symlink", mode: st.mode & 0o7777, link: readlinkSync(abs) });
          } else {
            throw new Error(`unsupported extracted ignored entry ${rel}`);
          }
        }
      };
      visit("", extractDir);
      for (const item of found) {
        const norm = safeRelativePath(item.path);
        if (!norm || norm !== item.path || norm === ".git" || norm.startsWith(".git/")) {
          throw new ReuseConflictError(`unsafe returning ignored path ${item.path.slice(0, 80)}`);
        }
        if (returning.has(norm)) throw new ReuseConflictError(`returning snapshot repeats path ${norm}`);
        if (notSent.complete && notSent.paths.some((p) => norm === p || norm.startsWith(p + "/"))) continue;
        returning.add(norm);
        ignored.push({
          path: norm,
          srcAbs: item.abs,
          kind: item.kind,
          mode: item.mode,
          ...(item.link !== undefined ? { link: item.link } : {}),
        });
      }
    }

    const isNotSent = (path: string): boolean =>
      notSent.complete && notSent.paths.some((p) => p === path || path.startsWith(p + "/"));
    const deletions: ReuseDeletionItem[] = [];
    if (notSent.complete) {
      for (const rec of dep.sentFiles) {
        const norm = safeRelativePath(rec.path);
        if (!norm || norm !== rec.path) throw new ReuseConflictError(`unsafe sent path ${rec.path.slice(0, 80)}`);
        if (returning.has(norm)) continue;
        if (isNotSent(norm)) continue;
        deletions.push({ path: norm, rec });
      }
    }

    const filteredDirs = notSent.complete
      ? dirs.filter((d) => !notSent.paths.some((p) => d.path === p || d.path.startsWith(p + "/")))
      : dirs;
    const { modes: workModes, dirModes: stageDirModes } = await loadModesFromStage(stageDir);
    // Untracked/tracked working-tree directory modes come from the source's
    // directory map, limited to directories that hold returning paths.
    const returningDirs = new Set<string>();
    for (const rel of returning) {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) returningDirs.add(parts.slice(0, i).join("/"));
    }
    const dirByPath = new Map<string, ReuseDirItem>();
    for (const d of filteredDirs) dirByPath.set(d.path, d);
    for (const [rel, mode] of Object.entries(stageDirModes)) {
      if (!returningDirs.has(rel)) continue;
      if (notSent.complete && notSent.paths.some((p) => rel === p || rel.startsWith(p + "/"))) continue;
      const norm = safeRelativePath(rel);
      if (!norm || norm !== rel || rel === ".git" || rel.startsWith(".git/") || rel.split("/").includes(".git")) continue;
      if (!dirByPath.has(norm)) dirByPath.set(norm, { path: norm, mode });
    }
    const dirsWithModes = [...dirByPath.values()].sort(
      (a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path),
    );
    return { work, ignored, dirs: dirsWithModes, deletions, returning, extractDir, workModes };
  }

  function checkReuseParentChain(repoRoot: string, rel: string): void {
    const parts = rel.split("/");
    let cur = repoRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = join(cur, parts[i]!);
      let st;
      try {
        st = lstatSync(cur);
      } catch {
        return;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ReuseConflictError(`parent of returning path ${rel} is not a directory`);
      }
    }
  }

  async function validateReusePlan(repoRoot: string, dep: DepartureRecord, plan: ReusePlan): Promise<void> {
    const sentByPath = new Map(dep.sentFiles.map((r) => [r.path, r]));
    for (const rel of [...plan.returning].sort()) {
      const abs = resolve(repoRoot, rel);
      if (!isInside(repoRoot, abs) || abs === repoRoot) throw new ReuseConflictError(`returning path escapes repository: ${rel}`);
      checkReuseParentChain(repoRoot, rel);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory() || (!st.isFile() && !st.isSymbolicLink())) {
        throw new ReuseConflictError(`returning file ${rel} collides with a non-file entry`);
      }
      const rec = sentByPath.get(rel);
      if (!rec) throw new ReuseConflictError(`returning file ${rel} would overwrite a path that was not sent`);
      if (!(await verifySentFileRecord(repoRoot, rec))) throw new ReuseConflictError(`sent file ${rel} changed before reuse`);
    }
    for (const del of plan.deletions) {
      const rec = sentByPath.get(del.path);
      if (!rec || !(await verifySentFileRecord(repoRoot, rec))) {
        throw new ReuseConflictError(`sent file ${del.path} changed before deletion`);
      }
    }
    for (const dir of plan.dirs) {
      const abs = resolve(repoRoot, dir.path);
      let st = null;
      try {
        st = lstatSync(abs);
      } catch {
        st = null;
      }
      if (st && (!st.isDirectory() || st.isSymbolicLink())) {
        throw new ReuseConflictError(`returning directory ${dir.path} collides with a non-directory`);
      }
    }
  }

  async function targetMatchesBackupEntry(repoRoot: string, entry: ReuseBackupEntry): Promise<boolean> {
    const abs = resolve(repoRoot, entry.path);
    if (!isInside(repoRoot, abs) || abs === repoRoot) return false;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return false;
    }
    if ((st.mode & 0o7777) !== entry.mode) return false;
    if (entry.kind === "file") {
      if (!st.isFile()) return false;
      if (entry.size !== undefined && st.size !== entry.size) return false;
      try {
        return (await hashFile(abs)) === entry.sha256;
      } catch {
        return false;
      }
    }
    if (!st.isSymbolicLink()) return false;
    try {
      return readlinkSync(abs) === entry.link;
    } catch {
      return false;
    }
  }

  async function verifyReuseManifestBackup(backupDir: string, manifest: ReuseBackupManifest): Promise<void> {
    for (const entry of manifest.entries) {
      const backupAbs = join(backupDir, entry.backupFile);
      if (!existsSync(backupAbs)) throw new Error(`reuse backup file missing for ${entry.path}`);
      const st = lstatSync(backupAbs);
      if (!st.isFile()) throw new Error(`reuse backup is not a file for ${entry.path}`);
      const actual = await hashFile(backupAbs);
      if (actual !== entry.sha256) throw new Error(`reuse backup hash mismatch for ${entry.path}`);
      if (entry.kind === "symlink") {
        if (readFileSync(backupAbs, "utf8") !== (entry.link ?? "")) {
          throw new Error(`reuse symlink backup mismatch for ${entry.path}`);
        }
      }
      await yieldEventLoop();
    }
    if (manifest.indexExisted && manifest.indexBackup) {
      const idxBackup = join(backupDir, manifest.indexBackup);
      if (!existsSync(idxBackup)) throw new Error("reuse index backup is missing");
    }
  }

  async function createReuseBackup(
    repoRoot: string,
    dep: DepartureRecord,
    sessionID: string,
    moveID: string,
    plan: ReusePlan,
    branchChange: { branch: string; existed: boolean; oldHead: string | null } | undefined,
    sourceHead: string,
    sourceBranch: string | null,
  ): Promise<{ backupDir: string; manifest: ReuseBackupManifest }> {
    const root = moveBackupsRoot();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      chmodSync(root, 0o700);
    } catch {
      /* best effort */
    }
    const backupDir = join(root, moveID);
    if (existsSync(backupDir)) throw new Error(`reuse backup directory already exists for ${moveID}`);
    mkdirSync(backupDir, { mode: 0o700 });
    const filesDir = join(backupDir, "files");
    mkdirSync(filesDir, { mode: 0o700 });

    const sentByPath = new Map(dep.sentFiles.map((r) => [r.path, r]));
    const existingPaths = new Set<string>();
    const createdPaths: string[] = [];
    for (const rel of [...plan.returning].sort()) {
      const abs = resolve(repoRoot, rel);
      let exists = false;
      try {
        lstatSync(abs);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) existingPaths.add(rel);
      else createdPaths.push(rel);
    }
    for (const del of plan.deletions) existingPaths.add(del.path);

    const missingDirs = new Set<string>();
    for (const rel of plan.returning) {
      const parts = rel.split("/");
      for (let i = 0; i < parts.length - 1; i++) {
        const prefix = parts.slice(0, i + 1).join("/");
        if (!pathExists(join(repoRoot, prefix))) missingDirs.add(prefix);
      }
    }
    for (const dir of plan.dirs) {
      const parts = dir.path.split("/");
      for (let i = 0; i < parts.length; i++) {
        const prefix = parts.slice(0, i + 1).join("/");
        if (!pathExists(join(repoRoot, prefix))) missingDirs.add(prefix);
      }
    }
    const createdDirs = [...missingDirs].sort(
      (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b),
    );
    const dirModeChanges: Record<string, { original: number; applied: number }> = {};
    const planDirModes = new Map<string, number>();
    for (const dir of plan.dirs) planDirModes.set(dir.path, (dir.mode & 0o777) || 0o755);
    for (const dir of plan.dirs) {
      const abs = resolve(repoRoot, dir.path);
      try {
        const st = lstatSync(abs);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          const applied = planDirModes.get(dir.path)!;
          const original = st.mode & 0o7777;
          dirModeChanges[dir.path] = { original, applied };
        }
      } catch {
        /* newly created */
      }
    }
    // Existing ancestor folders that must be owner-writable while work runs
    // (their final mode is their original mode).
    const ancestorDirs = new Set<string>();
    const addAncestors = (rel: string): void => {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) ancestorDirs.add(parts.slice(0, i).join("/"));
    };
    for (const rel of plan.returning) addAncestors(rel);
    for (const item of plan.ignored) addAncestors(item.path);
    for (const del of plan.deletions) addAncestors(del.path);
    for (const dir of plan.dirs) addAncestors(dir.path);
    for (const rel of ancestorDirs) {
      if (dirModeChanges[rel]) continue;
      const abs = resolve(repoRoot, rel);
      try {
        const st = lstatSync(abs);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if ((st.mode & 0o700) !== 0o700) {
          dirModeChanges[rel] = { original: st.mode & 0o7777, applied: st.mode & 0o7777 };
        }
      } catch {
        /* missing (will be created) */
      }
    }

    const workByPath = new Map(plan.work.map((w) => [w.path, w]));
    const ignoredByPath = new Map(plan.ignored.map((g) => [g.path, g]));
    const deletedPaths = new Set(plan.deletions.map((d) => d.path));
    const expectedAfter = async (rel: string): Promise<ReuseAppliedExpectation> => {
      const w = workByPath.get(rel);
      const ig = ignoredByPath.get(rel);
      if (w) {
        if (w.kind === "symlink") {
          return { kind: "symlink", link: new TextDecoder().decode(await gitReadBlob(repoRoot, w.sha)) };
        }
        return { kind: "file", sha256: await gitBlobSha256(repoRoot, w.sha) };
      }
      if (ig) {
        if (ig.kind === "symlink") return { kind: "symlink", link: ig.link ?? "" };
        return { kind: "file", sha256: await hashFile(ig.srcAbs) };
      }
      if (deletedPaths.has(rel)) return { kind: "deleted" };
      throw new ReuseConflictError(`cannot record expected result for path ${rel}`);
    };
    const entries: ReuseBackupEntry[] = [];
    let counter = 0;
    for (const rel of [...existingPaths].sort()) {
      const abs = resolve(repoRoot, rel);
      if (!isInside(repoRoot, abs) || abs === repoRoot) throw new ReuseConflictError(`backup path escapes repository: ${rel}`);
      const rec = sentByPath.get(rel);
      if (!rec) throw new ReuseConflictError(`refusing to back up unsent path ${rel}`);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        throw new ReuseConflictError(`path disappeared before backup: ${rel}`);
      }
      const mode = st.mode & 0o7777;
      counter++;
      const backupFile = `files/${counter}`;
      const destBackup = join(backupDir, backupFile);
      if (st.isFile()) {
        const digest = await hashFile(abs);
        if (rec.kind !== "file" || (rec.sha256 !== undefined && rec.sha256 !== digest)) {
          throw new ReuseConflictError(`sent file ${rel} does not match recorded content before backup`);
        }
        const copied = await copyFileStreaming(abs, destBackup, { mode: 0o600, hash: true, fsync: true });
        if (copied !== digest) throw new Error(`reuse backup verification failed for ${rel}`);
        entries.push({
          path: rel,
          kind: "file",
          mode,
          size: st.size,
          sha256: digest,
          backupFile,
          after: await expectedAfter(rel),
        });
        await yieldEventLoop();
      } else if (st.isSymbolicLink()) {
        const link = readlinkSync(abs);
        if (rec.kind !== "symlink" || (rec.link !== undefined && rec.link !== link)) {
          throw new ReuseConflictError(`sent symlink ${rel} does not match recorded target before backup`);
        }
        writeFileSync(destBackup, link, { mode: 0o600 });
        chmodSync(destBackup, 0o600);
        const linkFd = openSync(destBackup, "r");
        try { fsyncSync(linkFd); } finally { closeSync(linkFd); }
        if (readFileSync(destBackup, "utf8") !== link) throw new Error(`reuse symlink backup verification failed for ${rel}`);
        entries.push({
          path: rel,
          kind: "symlink",
          mode,
          sha256: sha256Data(link),
          link,
          backupFile,
          after: await expectedAfter(rel),
        });
      } else {
        throw new ReuseConflictError(`unsupported entry type at ${rel}`);
      }
    }

    const createdEntries: ReuseCreatedEntry[] = [];
    for (const rel of createdPaths) {
      const w = workByPath.get(rel);
      const ig = ignoredByPath.get(rel);
      if (w) {
        if (w.kind === "symlink") {
          const link = new TextDecoder().decode(await gitReadBlob(repoRoot, w.sha));
          createdEntries.push({ path: rel, kind: "symlink", link });
        } else {
          const digest = await gitBlobSha256(repoRoot, w.sha);
          createdEntries.push({ path: rel, kind: "file", sha256: digest });
        }
      } else if (ig) {
        if (ig.kind === "symlink") {
          createdEntries.push({ path: rel, kind: "symlink", link: ig.link ?? "" });
        } else {
          const digest = await hashFile(ig.srcAbs);
          createdEntries.push({ path: rel, kind: "file", sha256: digest });
        }
      } else {
        throw new ReuseConflictError(`cannot record expected content for created path ${rel}`);
      }
    }

    const indexPath = await gitIndexPath(repoRoot);
    const indexExisted = existsSync(indexPath);
    let indexBackup: string | null = null;
    let indexMode: number | undefined;
    if (indexExisted) {
      const idxStat = lstatSync(indexPath);
      indexMode = idxStat.mode & 0o7777;
      indexBackup = "index.bak";
      const dst = join(backupDir, indexBackup);
      const srcHash = await hashFile(indexPath);
      const dstHash = await copyFileStreaming(indexPath, dst, { mode: 0o600, hash: true, fsync: true });
      if (srcHash !== dstHash) throw new Error("reuse index backup verification failed");
    }

    const manifest: ReuseBackupManifest = {
      version: 1,
      moveID,
      sessionID,
      repoRoot,
      createdAt: Date.now(),
      depHead: dep.head,
      depBranch: dep.branch,
      sourceHead,
      sourceBranch,
      ...(branchChange ? { branchChange } : {}),
      indexPath,
      indexExisted,
      indexBackup,
      ...(indexMode !== undefined ? { indexMode } : {}),
      entries,
      createdPaths,
      createdEntries,
      createdDirs,
      ...(Object.keys(dirModeChanges).length > 0 ? { dirModes: dirModeChanges } : {}),
      end: {
        kind: "end",
        count: entries.length + createdEntries.length + createdPaths.length + createdDirs.length,
      },
    };
    const manifestTmp = join(backupDir, `backup.json.${moveID}.tmp`);
    {
      const payload = new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n");
      const mfd = openSync(manifestTmp, "wx", 0o600);
      try {
        let off = 0;
        while (off < payload.byteLength) {
          const n = writeSync(mfd, payload, off, payload.byteLength - off);
          if (n <= 0) throw new Error("short write to backup manifest");
          off += n;
        }
        chmodSync(manifestTmp, 0o600);
        fsyncSync(mfd);
      } finally {
        closeSync(mfd);
      }
    }
    renameSync(manifestTmp, join(backupDir, "backup.json"));
    try {
      chmodSync(backupDir, 0o700);
    } catch {
      /* best effort */
    }
    await verifyReuseManifestBackup(backupDir, manifest);
    return { backupDir, manifest };
  }

  async function verifyReusePlanAfterBackup(
    repoRoot: string,
    dep: DepartureRecord,
    plan: ReusePlan,
    backupDir: string,
    manifest: ReuseBackupManifest,
  ): Promise<void> {
    await verifyReuseManifestBackup(backupDir, manifest);
    if (!(await checkoutMatchesDeparture(repoRoot, dep))) {
      throw new ReuseConflictError("checkout changed after reuse backup was taken");
    }
    if (await hasUnsupportedReuseCheckout(repoRoot)) {
      throw new ReuseConflictError("checkout gained a submodule or nested repository after reuse backup");
    }
    const entriesByPath = new Map(manifest.entries.map((e) => [e.path, e]));
    const sentByPath = new Map(dep.sentFiles.map((r) => [r.path, r]));
    for (const entry of manifest.entries) {
      if (!(await targetMatchesBackupEntry(repoRoot, entry))) {
        throw new ReuseConflictError(`file ${entry.path} changed after reuse backup was taken`);
      }
      const rec = sentByPath.get(entry.path);
      if (!rec || !(await verifySentFileRecord(repoRoot, rec))) {
        throw new ReuseConflictError(`sent file ${entry.path} no longer matches departure record`);
      }
    }
    for (const rel of manifest.createdPaths) {
      const abs = resolve(repoRoot, rel);
      if (!isInside(repoRoot, abs) || abs === repoRoot) throw new ReuseConflictError(`unsafe created path ${rel}`);
      checkReuseParentChain(repoRoot, rel);
      let exists = false;
      try {
        lstatSync(abs);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) throw new ReuseConflictError(`file appeared after reuse check: ${rel}`);
    }
    for (const rel of plan.returning) {
      const abs = resolve(repoRoot, rel);
      let exists = false;
      try {
        lstatSync(abs);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists && !entriesByPath.has(rel)) {
        throw new ReuseConflictError(`returning file ${rel} is not covered by the reuse backup`);
      }
    }
    for (const del of plan.deletions) {
      if (!entriesByPath.has(del.path)) {
        throw new ReuseConflictError(`sent file ${del.path} to delete is not covered by the reuse backup`);
      }
    }
  }

  function parseReuseManifest(raw: unknown): ReuseBackupManifest | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const m = raw as Record<string, unknown>;
    if (
      m.version !== 1 ||
      typeof m.moveID !== "string" ||
      typeof m.sessionID !== "string" ||
      typeof m.repoRoot !== "string" ||
      typeof m.createdAt !== "number" ||
      typeof m.depHead !== "string" ||
      (m.depBranch !== null && typeof m.depBranch !== "string") ||
      typeof m.indexPath !== "string" ||
      typeof m.indexExisted !== "boolean" ||
      !(m.indexBackup === null || typeof m.indexBackup === "string") ||
      !Array.isArray(m.entries) ||
      !Array.isArray(m.createdPaths) ||
      !Array.isArray(m.createdDirs)
    ) {
      return null;
    }
    const entries: ReuseBackupEntry[] = [];
    for (const item of m.entries as unknown[]) {
      if (!item || typeof item !== "object") return null;
      const e = item as Record<string, unknown>;
      if (
        typeof e.path !== "string" ||
        (e.kind !== "file" && e.kind !== "symlink") ||
        typeof e.mode !== "number" ||
        typeof e.sha256 !== "string" ||
        typeof e.backupFile !== "string" ||
        (e.kind === "symlink" && typeof e.link !== "string")
      ) {
        return null;
      }
      let after: ReuseAppliedExpectation | undefined;
      if (e.after && typeof e.after === "object" && !Array.isArray(e.after)) {
        const a = e.after as Record<string, unknown>;
        if (a.kind === "deleted") after = { kind: "deleted" };
        else if (a.kind === "file" && typeof a.sha256 === "string") after = { kind: "file", sha256: a.sha256 };
        else if (a.kind === "symlink" && typeof a.link === "string") after = { kind: "symlink", link: a.link };
        else return null;
      }
      entries.push({
        path: e.path,
        kind: e.kind,
        mode: e.mode,
        ...(typeof e.size === "number" ? { size: e.size } : {}),
        sha256: e.sha256,
        ...(typeof e.link === "string" ? { link: e.link } : {}),
        backupFile: e.backupFile,
        ...(after ? { after } : {}),
      });
    }
    if (!(m.createdPaths as unknown[]).every((v) => typeof v === "string")) return null;
    if (!(m.createdDirs as unknown[]).every((v) => typeof v === "string")) return null;
    const createdPaths = m.createdPaths as string[];
    const createdDirs = m.createdDirs as string[];
    let createdEntries: ReuseCreatedEntry[] | undefined;
    if (m.createdEntries !== undefined) {
      if (!Array.isArray(m.createdEntries)) return null;
      createdEntries = [];
      for (const item of m.createdEntries as unknown[]) {
        if (!item || typeof item !== "object") return null;
        const e = item as Record<string, unknown>;
        if (typeof e.path !== "string" || (e.kind !== "file" && e.kind !== "symlink")) return null;
        if (e.kind === "file" && typeof e.sha256 !== "string") return null;
        if (e.kind === "symlink" && typeof e.link !== "string") return null;
        createdEntries.push({
          path: e.path,
          kind: e.kind,
          ...(typeof e.sha256 === "string" ? { sha256: e.sha256 } : {}),
          ...(typeof e.link === "string" ? { link: e.link } : {}),
        });
      }
    }
    let dirModes: ReuseBackupManifest["dirModes"];
    if (m.dirModes !== undefined) {
      if (!m.dirModes || typeof m.dirModes !== "object" || Array.isArray(m.dirModes)) return null;
      dirModes = {};
      for (const [rel, raw] of Object.entries(m.dirModes as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const d = raw as Record<string, unknown>;
        if (typeof d.original !== "number" || typeof d.applied !== "number") return null;
        dirModes[rel] = { original: d.original, applied: d.applied };
      }
    }
    let branchChange: ReuseBackupManifest["branchChange"];
    if (m.branchChange && typeof m.branchChange === "object" && !Array.isArray(m.branchChange)) {
      const b = m.branchChange as Record<string, unknown>;
      if (
        typeof b.branch === "string" &&
        typeof b.existed === "boolean" &&
        (b.oldHead === null || typeof b.oldHead === "string")
      ) {
        branchChange = { branch: b.branch, existed: b.existed, oldHead: b.oldHead };
      }
    }
    const endRaw = m.end && typeof m.end === "object" && !Array.isArray(m.end) ? (m.end as Record<string, unknown>) : null;
    if (!endRaw || endRaw.kind !== "end" || typeof endRaw.count !== "number" || !Number.isInteger(endRaw.count)) {
      return null;
    }
    const expectedCount = entries.length + (createdEntries?.length ?? 0) + createdPaths.length + createdDirs.length;
    if (endRaw.count !== expectedCount) return null;
    return {
      version: 1,
      moveID: m.moveID,
      sessionID: m.sessionID,
      repoRoot: m.repoRoot,
      createdAt: m.createdAt,
      depHead: m.depHead,
      depBranch: m.depBranch,
      ...(typeof m.sourceHead === "string" ? { sourceHead: m.sourceHead } : {}),
      ...(m.sourceBranch === null || typeof m.sourceBranch === "string" ? { sourceBranch: m.sourceBranch } : {}),
      ...(branchChange ? { branchChange } : {}),
      indexPath: m.indexPath,
      indexExisted: m.indexExisted,
      indexBackup: m.indexBackup,
      ...(typeof m.indexMode === "number" ? { indexMode: m.indexMode } : {}),
      entries,
      createdPaths,
      ...(createdEntries ? { createdEntries } : {}),
      createdDirs,
      ...(dirModes ? { dirModes } : {}),
      end: { kind: "end", count: endRaw.count },
    };
  }

  function readReuseManifest(backupDir: string): ReuseBackupManifest {
    const parsed: unknown = JSON.parse(readFileSync(join(backupDir, "backup.json"), "utf8"));
    const manifest = parseReuseManifest(parsed);
    if (!manifest) throw new Error(`invalid reuse backup manifest in ${backupDir}`);
    return manifest;
  }

  function restoreReuseManifest(backupDir: string, manifest: ReuseBackupManifest, hooks: SyncTempHooks): string[] {
    const errors: string[] = [];
    const root = resolve(manifest.repoRoot);
    // Make every folder involved in the rollback owner-writable first.
    const preDirModes = new Map<string, number>();
    const makeDirWritable = (abs: string): void => {
      if (!isInside(root, abs) || abs === root) return;
      try {
        const st = lstatSync(abs);
        if (!st.isDirectory() || st.isSymbolicLink()) return;
        if (!preDirModes.has(abs)) preDirModes.set(abs, st.mode & 0o7777);
        if ((st.mode & 0o700) !== 0o700) chmodSync(abs, (st.mode & 0o7777) | 0o700);
      } catch {
        /* absent */
      }
    };
    const makePathFoldersWritable = (abs: string): void => {
      let cur = resolve(abs);
      while (cur !== root && isInside(root, cur)) {
        makeDirWritable(cur);
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    };
    for (const rel of Object.keys(manifest.dirModes ?? {})) makePathFoldersWritable(resolve(root, rel));
    for (const rel of manifest.createdDirs) makePathFoldersWritable(resolve(root, rel));
    for (const entry of manifest.createdEntries ?? []) makePathFoldersWritable(resolve(root, entry.path));
    for (const entry of manifest.entries) makePathFoldersWritable(resolve(root, entry.path));
    makeDirWritable(dirname(manifest.indexPath));
    // Remove only paths this apply created whose content still equals what it
    // wrote; never remove a file the user changed or created meanwhile.
    for (const entry of manifest.createdEntries ?? []) {
      const abs = resolve(root, entry.path);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        const st = lstatSync(abs);
        if (entry.kind === "file") {
          if (!st.isFile() || !entry.sha256) continue;
          if (sha256FileSync(abs) !== entry.sha256) continue;
          unlinkSync(abs);
        } else if (entry.kind === "symlink") {
          if (!st.isSymbolicLink()) continue;
          if (readlinkSync(abs) !== (entry.link ?? "")) continue;
          unlinkSync(abs);
        }
      } catch {
        /* absent or unreadable */
      }
    }
    // Restore every file/symlink that was replaced or deleted from its backup.
    for (const entry of manifest.entries) {
      const abs = resolve(root, entry.path);
      if (!isInside(root, abs) || abs === root) continue;
      const backupAbs = join(backupDir, entry.backupFile);
      try {
        if (entry.kind === "file" && sha256FileSync(backupAbs) !== entry.sha256) {
          console.error(`[webui] reuse rollback backup hash mismatch for ${entry.path}`);
          errors.push(`backup hash mismatch for ${entry.path}`);
          continue;
        }
        let st = null;
        try {
          st = lstatSync(abs);
        } catch {
          st = null;
        }
        if (entry.after) {
          const a = entry.after;
          let matchesAfter = false;
          let matchesBackup = false;
          if (a.kind === "deleted") {
            matchesAfter = st === null;
          } else if (a.kind === "file") {
            matchesAfter = !!st && st.isFile() && !!a.sha256 && sha256FileSync(abs) === a.sha256;
          } else if (a.kind === "symlink") {
            matchesAfter = !!st && st.isSymbolicLink() && readlinkSync(abs) === (a.link ?? "");
          }
          if (entry.kind === "file") {
            matchesBackup = !!st && st.isFile() && sha256FileSync(abs) === entry.sha256;
          } else {
            matchesBackup = !!st && st.isSymbolicLink() && readlinkSync(abs) === (entry.link ?? "");
          }
          if (!matchesAfter) {
            // Already original, or the user changed it meanwhile: never overwrite.
            if (!matchesBackup) {
              console.error(`[webui] reuse rollback left user-changed path ${entry.path} untouched`);
            }
            continue;
          }
        }
        mkdirSync(dirname(abs), { recursive: true, mode: 0o755 });
        if (entry.kind === "file") {
          if (st && st.isDirectory()) continue;
          copyFileAtomicSync(backupAbs, abs, manifest.moveID, entry.mode, hooks);
        } else {
          if (st && st.isDirectory()) continue;
          symlinkAtomicSync(abs, entry.link ?? "", manifest.moveID, hooks);
        }
      } catch (err) {
        console.error(
          `[webui] reuse rollback could not restore ${entry.path}:`,
          err instanceof Error ? err.message : String(err),
        );
        errors.push(`could not restore ${entry.path}`);
      }
    }
    // Remove only created directories that are still empty, deepest first.
    const dirs = [...manifest.createdDirs].sort(
      (a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a),
    );
    for (const rel of dirs) {
      const abs = resolve(root, rel);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        const st = lstatSync(abs);
        if (st.isDirectory()) rmdirSync(abs);
      } catch {
        /* absent or non-empty */
      }
    }
    // Restore the original index.
    try {
      if (manifest.indexExisted && manifest.indexBackup) {
        const idxBackup = join(backupDir, manifest.indexBackup);
        mkdirSync(dirname(manifest.indexPath), { recursive: true, mode: 0o755 });
        copyFileAtomicSync(idxBackup, manifest.indexPath, manifest.moveID, manifest.indexMode ?? 0o600, hooks);
      } else {
        rmSync(manifest.indexPath, { force: true });
      }
    } catch (err) {
      console.error("[webui] reuse rollback could not restore index:", err instanceof Error ? err.message : String(err));
      errors.push("could not restore index");
    }
    // Restore refs and HEAD to the departure checkout state. When the manifest
    // records what was applied, move a ref only while it still equals that
    // value (expected-old-value); a ref the user moved meanwhile is left alone.
    try {
      const appliedHead = manifest.sourceHead ?? null;
      const appliedBranch = manifest.sourceBranch;
      const headBefore = gitSyncRefValue(root, "HEAD");
      const symR = gitSync(["symbolic-ref", "--quiet", "--short", "HEAD"], root);
      const symBefore = symR.code === 0 ? new TextDecoder().decode(symR.stdout).trim() : null;
      const restoreBranchRef = (branch: string, oldHead: string | null, existed: boolean): boolean => {
        const ref = `refs/heads/${branch}`;
        if (appliedHead) {
          const cur = gitSyncRefValue(root, ref);
          if (cur !== appliedHead) {
            if (cur !== null && cur !== (existed ? oldHead : null)) {
              console.error(`[webui] reuse rollback left branch ${branch} unchanged (moved since the move)`);
            }
            return cur === null && !existed;
          }
          const r = existed && oldHead
            ? gitSync(["update-ref", ref, oldHead, appliedHead], root)
            : gitSync(["update-ref", "-d", ref, appliedHead], root);
          if (r.code !== 0) {
            console.error("[webui] reuse rollback ref restore failed:", r.stderr.trim().slice(0, 200));
            errors.push(`could not restore branch ${branch}`);
          }
          return r.code === 0;
        }
        if (existed && oldHead) gitSync(["update-ref", ref, oldHead], root);
        else gitSync(["update-ref", "-d", ref], root);
        return true;
      };
      const restoreHeadSym = (): void => {
        if (!manifest.depBranch) return;
        const r = gitSync(["symbolic-ref", "HEAD", `refs/heads/${manifest.depBranch}`], root);
        if (r.code !== 0) {
          console.error("[webui] reuse rollback symbolic-ref failed:", r.stderr.trim().slice(0, 200));
          errors.push("could not restore HEAD branch");
        }
      };
      const restoreHeadDetached = (expectedOld?: string): void => {
        const args = ["update-ref", "--no-deref", "HEAD", manifest.depHead];
        if (expectedOld) args.push(expectedOld);
        const r = gitSync(args, root);
        if (r.code !== 0) {
          console.error("[webui] reuse rollback detach HEAD failed:", r.stderr.trim().slice(0, 200));
          errors.push("could not restore detached HEAD");
        }
      };
      if (!appliedHead || appliedBranch === undefined) {
        // Legacy manifests without recorded ref targets: restore the old state.
        if (manifest.depBranch) {
          gitSync(["update-ref", `refs/heads/${manifest.depBranch}`, manifest.depHead], root);
          restoreHeadSym();
        } else {
          gitSync(["update-ref", "--no-deref", "HEAD", manifest.depHead], root);
        }
        const bc = manifest.branchChange;
        if (bc) {
          if (bc.existed && bc.oldHead) gitSync(["update-ref", `refs/heads/${bc.branch}`, bc.oldHead], root);
          else if (!bc.existed) gitSync(["update-ref", "-d", `refs/heads/${bc.branch}`], root);
        }
      } else if (appliedBranch === null) {
        // Source left detached: apply only moved HEAD, depBranch stayed put.
        const detachedApplied = symBefore === null && headBefore === appliedHead;
        if (detachedApplied) {
          restoreHeadDetached(appliedHead);
          if (manifest.depBranch) {
            const depCur = gitSyncRefValue(root, `refs/heads/${manifest.depBranch}`);
            if (depCur === manifest.depHead) restoreHeadSym();
          }
        }
      } else if (appliedBranch === manifest.depBranch) {
        // In-place branch update: restore the branch if it still points at sourceHead.
        restoreBranchRef(appliedBranch, manifest.depHead, true);
      } else {
        // Moved onto another branch: restore that branch, then the original HEAD.
        const bc = manifest.branchChange;
        const oldHead = bc?.oldHead ?? null;
        const existed = bc?.existed ?? false;
        const ok = restoreBranchRef(appliedBranch, oldHead, existed);
        if (ok) {
          const symWasApplied = symBefore === appliedBranch;
          const detachedWasApplied = symBefore === null && headBefore === appliedHead;
          if (manifest.depBranch) {
            if (symWasApplied || detachedWasApplied) restoreHeadSym();
          } else if (symWasApplied || detachedWasApplied) {
            restoreHeadDetached();
          }
        }
      }
    } catch (err) {
      console.error("[webui] reuse rollback could not restore refs:", err instanceof Error ? err.message : String(err));
      errors.push("could not restore refs");
    }
    // Restore directory modes at the very end, deepest first.
    const preSorted = [...preDirModes.entries()].sort(
      (a, b) => b[0].split("/").length - a[0].split("/").length || b[0].localeCompare(a[0]),
    );
    for (const [abs, preMode] of preSorted) {
      let finalMode = preMode;
      const rel = abs.slice(root.length + 1);
      const dm = manifest.dirModes?.[rel];
      if (dm) {
        const orig = dm.original & 0o7777;
        const applied = dm.applied & 0o7777;
        const accepted = new Set([orig, applied, orig | 0o700, applied | 0o700]);
        if (accepted.has(preMode)) finalMode = dm.original;
      }
      try {
        const st = lstatSync(abs);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if ((st.mode & 0o7777) !== finalMode) chmodSync(abs, finalMode);
      } catch {
        /* absent */
      }
    }
    return errors;
  }

  interface BootCreatedManifest {
    root: string;
    entries: Array<{ kind: "dir" | "file" | "symlink"; path: string; sha256?: string; link?: string }>;
  }

  function readCreatedManifestSync(manifestPath: string): BootCreatedManifest | null {
    let text: string;
    try {
      text = readFileSync(manifestPath, "utf8");
    } catch {
      return null;
    }
    let root = "";
    let sawMeta = false;
    let sawEnd = false;
    let endCount = -1;
    const entries: BootCreatedManifest["entries"] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
      if (obj.kind === "meta" && typeof obj.root === "string") {
        if (sawMeta) return null;
        sawMeta = true;
        root = resolve(obj.root);
      } else if (obj.kind === "end") {
        if (sawEnd || typeof obj.count !== "number" || !Number.isInteger(obj.count) || obj.count < 0) return null;
        sawEnd = true;
        endCount = obj.count;
      } else if (obj.kind === "dir" || obj.kind === "file" || obj.kind === "symlink") {
        if (sawEnd || typeof obj.path !== "string" || obj.path.length === 0) return null;
        entries.push({
          kind: obj.kind,
          path: obj.path,
          ...(typeof obj.sha256 === "string" ? { sha256: obj.sha256 } : {}),
          ...(typeof obj.link === "string" ? { link: obj.link } : {}),
        });
      } else {
        return null;
      }
    }
    if (!sawMeta || !sawEnd || endCount !== entries.length || root === "") return null;
    return { root, entries };
  }

  function removeManifestCreatedSync(manifestPath: string, incoming?: IncomingRecord): void {
    if (incoming && isSupersededRecord(incoming)) return;
    const manifest = readCreatedManifestSync(manifestPath);
    if (!manifest) return;
    const root = manifest.root;
    for (let i = manifest.entries.length - 1; i >= 0; i--) {
      const e = manifest.entries[i]!;
      if (e.kind === "dir") continue;
      const abs = resolve(root, e.path);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        const st = lstatSync(abs);
        if (e.kind === "file") {
          if (!st.isFile() || !e.sha256 || sha256FileSync(abs) !== e.sha256) continue;
          unlinkSync(abs);
        } else {
          if (!st.isSymbolicLink() || readlinkSync(abs) !== (e.link ?? "")) continue;
          unlinkSync(abs);
        }
      } catch {
        /* absent or unreadable */
      }
    }
    const dirs = manifest.entries
      .filter((e) => e.kind === "dir")
      .map((e) => e.path)
      .sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
    for (const rel of dirs) {
      const abs = resolve(root, rel);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        if (lstatSync(abs).isDirectory()) rmdirSync(abs);
      } catch {
        /* absent or non-empty */
      }
    }
  }

  function removeEmptyCreatedDirSync(abs: string, inode?: { dev: number; ino: number }, incoming?: IncomingRecord): void {
    if (!inode) return;
    if (incoming && isSupersededRecord(incoming)) return;
    try {
      const st = lstatSync(abs);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      if (st.dev !== inode.dev || st.ino !== inode.ino) return;
      if (readdirSync(abs).length > 0) return;
      rmdirSync(abs);
    } catch {
      /* absent or non-empty */
    }
  }

  function gitFileHashSync(abs: string, algo: "sha1" | "sha256", withGitHeader: boolean): string | null {
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    let fd = -1;
    try {
      fd = openSync(abs, "r");
      const hash = createHash(algo);
      if (withGitHeader) hash.update(`blob ${st.size}\0`);
      const buf = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
      }
      return hash.digest("hex");
    } catch {
      return null;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  function readStageModesSync(stageDir: string | undefined): {
    files: Record<string, number>;
    dirs: Record<string, number>;
  } {
    const files: Record<string, number> = {};
    const dirs: Record<string, number> = {};
    if (!stageDir) return { files, dirs };
    let text = "";
    try {
      text = readFileSync(join(stageDir, "modes.jsonl"), "utf8");
    } catch {
      return { files, dirs };
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { files: {}, dirs: {} };
      }
      if (obj.kind !== "mode" || typeof obj.path !== "string" || typeof obj.mode !== "number") continue;
      if (obj.dir === true) dirs[obj.path] = obj.mode;
      else files[obj.path] = obj.mode;
    }
    return { files, dirs };
  }

  /** Compare a working tree to a recorded git snapshot commit plus recorded ignored manifest. */
  function verifyWorktreeExactSync(
    root: string,
    workCommit: string | undefined,
    manifestPath: string | undefined,
    stageDir: string | undefined,
  ): { ok: boolean; reason?: string } {
    if (!workCommit || !/^[0-9a-f]{40,64}$/i.test(workCommit)) return { ok: false, reason: "missing recorded commit" };
    const tree = gitSync(["ls-tree", "-r", "-z", workCommit], root);
    if (tree.code !== 0) return { ok: false, reason: "recorded commit unavailable" };
    interface ExpectedEntry {
      kind: "file" | "symlink";
      hashAlgo: "sha1" | "sha256";
      hash: string;
      gitHeader: boolean;
    }
    const expected = new Map<string, ExpectedEntry>();
    const parseTree = (raw: string, add: boolean): boolean => {
      for (const rec of raw.split("\0")) {
        if (!rec) continue;
        const tab = rec.indexOf("\t");
        if (tab < 0) return false;
        const meta = rec.slice(0, tab).split(" ");
        const mode = meta[0] ?? "";
        const type = meta[1] ?? "";
        const oid = meta[2] ?? "";
        const rel = rec.slice(tab + 1);
        if (type !== "blob") return false;
        if (mode === "120000") {
          const blob = gitSync(["cat-file", "blob", oid], root);
          if (blob.code !== 0) return false;
          expected.set(rel, {
            kind: "symlink",
            hashAlgo: "sha1",
            hash: new TextDecoder().decode(blob.stdout),
            gitHeader: false,
          });
        } else if (mode === "100644" || mode === "100755") {
          expected.set(rel, {
            kind: "file",
            hashAlgo: oid.length === 64 ? "sha256" : "sha1",
            hash: oid,
            gitHeader: true,
          });
        } else {
          return false;
        }
        if (!add) return false;
      }
      return true;
    };
    if (!parseTree(new TextDecoder().decode(tree.stdout), true)) return { ok: false, reason: "unsupported recorded tree" };
    if (manifestPath && existsSync(manifestPath)) {
      const manifest = readCreatedManifestSync(manifestPath);
      if (!manifest) return { ok: false, reason: "unreadable ignored manifest" };
      if (resolve(manifest.root) !== resolve(root)) return { ok: false, reason: "manifest root mismatch" };
      for (const e of manifest.entries) {
        if (e.kind === "file") {
          if (!e.sha256) return { ok: false, reason: "manifest hash missing" };
          expected.set(e.path, { kind: "file", hashAlgo: "sha256", hash: e.sha256, gitHeader: false });
        } else if (e.kind === "symlink") {
          expected.set(e.path, { kind: "symlink", hashAlgo: "sha1", hash: e.link ?? "", gitHeader: false });
        }
      }
    }
    const allowedDirs = new Set<string>();
    for (const rel of expected.keys()) {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) allowedDirs.add(parts.slice(0, i).join("/"));
    }
    if (manifestPath && existsSync(manifestPath)) {
      const manifest = readCreatedManifestSync(manifestPath);
      if (manifest) for (const e of manifest.entries) if (e.kind === "dir") allowedDirs.add(e.path);
    }
    const modes = readStageModesSync(stageDir);
    const seen = new Set<string>();
    let failure = "";
    const visit = (dir: string, relDir: string): void => {
      if (failure) return;
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        failure = "unreadable directory";
        return;
      }
      for (const name of names) {
        if (relDir === "" && name === ".git") continue;
        const rel = relDir === "" ? name : `${relDir}/${name}`;
        const abs = join(dir, name);
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          failure = `missing ${rel}`;
          return;
        }
        if (st.isDirectory() && !st.isSymbolicLink()) {
          if (!allowedDirs.has(rel)) {
            failure = `extra directory ${rel}`;
            return;
          }
          const wantDirMode = modes.dirs[rel];
          if (typeof wantDirMode === "number" && (st.mode & 0o777) !== (wantDirMode & 0o777)) {
            failure = `changed directory mode ${rel}`;
            return;
          }
          visit(abs, rel);
        } else {
          const exp = expected.get(rel);
          if (!exp) {
            failure = `extra file ${rel}`;
            return;
          }
          seen.add(rel);
          if (exp.kind === "symlink") {
            if (!st.isSymbolicLink() || readlinkSync(abs) !== exp.hash) {
              failure = `changed symlink ${rel}`;
              return;
            }
          } else {
            if (!st.isFile() || st.isSymbolicLink()) {
              failure = `changed file type ${rel}`;
              return;
            }
            const wantFileMode = modes.files[rel];
            if (typeof wantFileMode === "number" && (st.mode & 0o777) !== wantFileMode) {
              failure = `changed file mode ${rel}`;
              return;
            }
            if (gitFileHashSync(abs, exp.hashAlgo, exp.gitHeader) !== exp.hash) {
              failure = `changed file ${rel}`;
              return;
            }
          }
        }
      }
    };
    visit(root, "");
    if (failure) return { ok: false, reason: failure };
    for (const rel of expected.keys()) {
      if (!seen.has(rel)) return { ok: false, reason: `missing file ${rel}` };
    }
    return { ok: true };
  }

  function cleanupCreatedRepoSync(
    incoming: IncomingRecord,
    created: NonNullable<Journal["createdRepo"]>,
    manifestPath: string | undefined,
    stageDir: string | undefined,
  ): { removed: boolean; reason?: string } {
    if (isSupersededRecord(incoming)) {
      return { removed: false, reason: `superseded by newer move ${incoming.supersededBy}` };
    }
    let st;
    try {
      st = lstatSync(created.path);
    } catch {
      return { removed: true };
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return { removed: false, reason: "folder changed" };
    if (created.createdInode && (created.createdInode.dev !== st.dev || created.createdInode.ino !== st.ino)) {
      return { removed: false, reason: "folder inode changed" };
    }
    if (!created.preexistedEmpty && !created.createdInode) return { removed: false, reason: "folder provenance unknown" };
    const foreign = createdRepoForeignState(created, incoming);
    if (foreign) return { removed: false, reason: foreign };
    const head = gitSync(["rev-parse", "HEAD"], created.path);
    if (head.code !== 0 || new TextDecoder().decode(head.stdout).trim() !== created.sourceHead) {
      return { removed: false, reason: "HEAD changed" };
    }
    if (created.stagedTree) {
      const idx = gitSync(["write-tree"], created.path);
      if (idx.code !== 0 || new TextDecoder().decode(idx.stdout).trim() !== created.stagedTree) {
        return { removed: false, reason: "index changed" };
      }
    }
    const exact = verifyWorktreeExactSync(created.path, created.workCommit, manifestPath, stageDir);
    if (!exact.ok) return { removed: false, reason: exact.reason ?? "files changed" };
    try {
      if (created.preexistedEmpty) {
        for (const name of readdirSync(created.path)) {
          rmSync(join(created.path, name), { recursive: true, force: true });
        }
      } else {
        rmSync(created.path, { recursive: true, force: true });
      }
      return { removed: true };
    } catch (err) {
      return { removed: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  function gitSyncRefValue(repo: string, ref: string): string | null {
    const r = gitSync(["rev-parse", "--verify", ref], repo);
    if (r.code !== 0) return null;
    const v = new TextDecoder().decode(r.stdout).trim();
    return /^[0-9a-f]{40,64}$/i.test(v) ? v : null;
  }

  function gitSyncWriteTree(repo: string): string | null {
    const r = gitSync(["write-tree"], repo);
    if (r.code !== 0) return null;
    const v = new TextDecoder().decode(r.stdout).trim();
    return /^[0-9a-f]{40,64}$/i.test(v) ? v : null;
  }

  function bootRollbackWorktreeSync(
    j: Journal,
    incoming: IncomingRecord,
  ): { left?: string; note: string } {
    const attempt = j.worktreeAttempt ?? null;
    const wtPath = attempt?.path ?? j.worktree?.path ?? "";
    const repoRoot = attempt?.repoRoot ?? j.worktree?.repoRoot ?? incoming.plan.repoRoot ?? "";
    if (!wtPath) return { note: "worktree rollback skipped (no path recorded)" };
    const leave = (reason: string): { left: string; note: string } => ({
      left: wtPath,
      note: `worktree left at ${wtPath} (${reason})`,
    });
    if (!attempt || !attempt.sourceHead || !attempt.workCommit) return leave("missing recorded worktree state");
    if (isSupersededRecord(incoming)) {
      return wtPath
        ? leave(`superseded by newer move ${incoming.supersededBy}`)
        : { note: `worktree rollback skipped (superseded by newer move ${incoming.supersededBy})` };
    }
    const foreign = worktreeRepoForeignState(attempt, repoRoot, wtPath);
    if (foreign) {
      return wtPath ? leave(foreign) : { note: `worktree rollback left repository at ${repoRoot} (${foreign})` };
    }
    // Only refs this move created are removed, and only while they still
    // point at the source commit; an existing branch is never advanced or
    // rewritten by a worktree move.
    const removeCreatedBranch = (): string | undefined => {
      if (!attempt.branch || !attempt.branchCreated) return undefined;
      const ref = `refs/heads/${attempt.branch}`;
      const cur = gitSyncRefValue(repoRoot, ref);
      if (cur === null) return undefined;
      if (cur !== attempt.sourceHead) return `branch ${attempt.branch} left as is (changed after the move)`;
      const wl = gitSync(["worktree", "list", "--porcelain"], repoRoot);
      if (wl.code === 0 && new TextDecoder().decode(wl.stdout).includes(`branch ${ref}\n`)) {
        return `branch ${attempt.branch} left as is (checked out)`;
      }
      const del = gitSync(["update-ref", "-d", ref, attempt.sourceHead], repoRoot);
      if (del.code !== 0) return `branch ${attempt.branch} left as is`;
      return undefined;
    };
    if (!existsSync(wtPath)) {
      gitSync(["worktree", "prune"], repoRoot);
      const branchNote = removeCreatedBranch();
      j.worktree = undefined;
      j.worktreeAttempt = undefined;
      return { note: branchNote ?? "worktree rolled back" };
    }
    const head = gitSyncRefValue(wtPath, "HEAD");
    if (head !== attempt.sourceHead) return leave("branch changed after the move");
    if (attempt.branch) {
      const refVal = gitSyncRefValue(repoRoot, `refs/heads/${attempt.branch}`);
      if (refVal !== attempt.sourceHead) return leave("branch changed after the move");
    }
    if (attempt.stagedTree && gitSyncWriteTree(wtPath) !== attempt.stagedTree) return leave("index changed after the move");
    const exact = verifyWorktreeExactSync(wtPath, attempt.workCommit, j.createdManifestPath, j.stageDir);
    if (!exact.ok) return leave(exact.reason ?? "files changed after the move");
    makeTreeDirsWritable(wtPath);
    const rm = gitSync(["worktree", "remove", "--force", wtPath], repoRoot);
    if (rm.code !== 0 && existsSync(wtPath)) {
      try {
        rmSync(wtPath, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    gitSync(["worktree", "prune"], repoRoot);
    if (existsSync(wtPath)) return leave("worktree could not be removed");
    const branchNote = removeCreatedBranch();
    j.worktree = undefined;
    j.worktreeAttempt = undefined;
    return { note: branchNote ? `worktree removed; ${branchNote}` : "worktree rolled back" };
  }

  const INCOMING_SILENT_RETENTION_MS = 24 * 60 * 60 * 1000;

  function isSupersededRecord(incoming: IncomingRecord | null | undefined): boolean {
    return !!incoming && typeof incoming.supersededBy === "string" && incoming.supersededBy.length > 0;
  }

  function supersededLeftSummary(incoming: IncomingRecord): { note: string; leftAt?: string } {
    const j = incoming.journal;
    const parts: string[] = [];
    let leftAt: string | undefined;
    const add = (text: string, path?: string): void => {
      if (!parts.includes(text)) parts.push(text);
      if (!leftAt && path) leftAt = path;
    };
    const imp = j.imported;
    if (imp) {
      const ids = [...new Set([...imp.createdIds, ...imp.replacedIds, ...imp.backups.map((b) => b.id), ...(imp.olderCopyIds ?? [])])];
      add(`chat${ids.length === 1 ? "" : "s"} ${ids.join(", ") || "(unnamed)"}`);
      if (imp.markSet) add("destination mark");
    }
    if (j.reuse) add(`checkout at ${j.reuse.repoRoot} (backup at ${j.reuse.backupDir})`, j.reuse.repoRoot);
    if (incoming.backupPath && !j.reuse) add(`backup at ${incoming.backupPath}`, incoming.backupPath);
    if (j.tempRef) add(`ref ${j.tempRef.ref} in ${j.tempRef.repoRoot}`);
    if (j.worktreeAttempt || j.worktree) {
      const p = j.worktreeAttempt?.path ?? j.worktree?.path ?? "";
      add(`worktree at ${p}`, p);
    }
    if (j.createdRepo) add(`repository at ${j.createdRepo.path}`, j.createdRepo.path);
    if (j.createdRootTemp) add(`temp folder at ${j.createdRootTemp.path}`, j.createdRootTemp.path);
    if (j.createdRoot) add(`folder at ${j.createdRoot}`, j.createdRoot);
    if (j.createdManifestPath) add(`created-paths manifest at ${j.createdManifestPath}`);
    if (j.createdPathsFile) add(`created-paths list at ${j.createdPathsFile}`);
    if (Array.isArray(j.createdPaths) && j.createdPaths.length > 0) add(`created path${j.createdPaths.length === 1 ? "" : "s"} ${j.createdPaths.join(", ")}`, j.createdPaths[0]);
    if (j.createdDirInodes) {
      const keys = Object.keys(j.createdDirInodes);
      if (keys.length > 0) add(`created folder${keys.length === 1 ? "" : "s"} ${keys.join(", ")}`, keys[0]);
    }
    return { note: parts.join("; "), leftAt };
  }

  /** Remove only what a superseded record may still remove: staging, own temp files, own lock. */
  function stripSupersededOwnArtifacts(incoming: IncomingRecord, boot: boolean): string[] {
    const moveID = incoming.moveID;
    const j = incoming.journal;
    const notes: string[] = [];
    const stageNote = removeOwnStagingDir(moveID, incoming);
    if (stageNote) notes.push(stageNote);
    for (const p of j.tempFiles ?? []) removeRecordedTemp(moveID, p);
    j.tempFiles = [];
    if (j.indexLock) {
      const lockPath = j.indexLock.path;
      if (boot) {
        const n = releaseIndexLockForBoot(j.indexLock);
        if (n) notes.push(n);
      } else {
        const state = indexLockOwnership(j.indexLock, false);
        if (state === "ours") releaseIndexLock(j.indexLock);
        else if (state !== "absent") notes.push(`git lock at ${lockPath} left untouched`);
      }
      j.indexLock = undefined;
    }
    delete incomingMap[moveID];
    releaseImportGates(moveID);
    return notes;
  }

  function finishSupersededCleanup(incoming: IncomingRecord, boot: boolean, extra?: string, updateRecord = true): void {
    const rec = findMoveRecord(incoming.moveID);
    if (needsImportRestore(incoming.journal.imported)) {
      const pendingNote = importRestorePendingNote(incoming.journal.imported!);
      if (rec && rec.step !== "done") {
        rec.step = "failed";
        rec.reason = "interrupted";
        appendRecordNote(rec, `superseded by newer move ${incoming.supersededBy}; ${pendingNote}; backup kept${extra ? `; ${extra}` : ""}`);
        rec.updatedAt = Date.now();
      } else if (rec) {
        appendRecordNote(rec, `superseded by newer move ${incoming.supersededBy}; ${pendingNote}; backup kept`);
      }
      saveMoves();
      return;
    }
    const summary = supersededLeftSummary(incoming);
    const notes = stripSupersededOwnArtifacts(incoming, boot);
    if (!updateRecord) {
      if (rec && summary.leftAt) rec.leftAt = summary.leftAt;
      saveMoves();
      return;
    }
    if (rec && rec.step !== "done") {
      rec.step = "failed";
      rec.reason = "interrupted";
      const left = summary.note ? `left ${summary.note} untouched` : "left external resources untouched";
      appendRecordNote(rec, `superseded by newer move ${incoming.supersededBy}; ${left}${extra ? `; ${extra}` : ""}${notes.length ? `; ${notes.join("; ")}` : ""}`);
      if (summary.leftAt) rec.leftAt = summary.leftAt;
      rec.updatedAt = Date.now();
    } else if (rec) {
      const left = summary.note ? `left ${summary.note} untouched` : "";
      appendRecordNote(rec, `superseded by newer move ${incoming.supersededBy}${left ? `; ${left}` : ""}`);
      if (summary.leftAt) rec.leftAt = summary.leftAt;
    }
    saveMoves();
  }

  /** Strict upload/plan phase only: anything past it is never retired by this path. */
  function incomingCanRetire(moveID: string, incoming: IncomingRecord | null | undefined): boolean {
    if (!incoming) return false;
    const j = incoming.journal;
    if (!j) return false;
    if (activeMoves.has(moveID)) return false;
    if ((liveTransfers.get(moveID) ?? 0) > 0) return false;
    if (liveImports.has(moveID)) return false;
    if (
      incomingHasAppliedState(j) ||
      j.imported ||
      j.createdRootTemp ||
      j.createdRootInode ||
      j.createdPathsFile ||
      j.createdDirInodes !== undefined ||
      j.indexLock ||
      j.tempRef ||
      (Array.isArray(j.tempFiles) && j.tempFiles.length > 0) ||
      incoming.backupPath ||
      (incoming.olderCopies && incoming.olderCopies.length > 0)
    ) {
      return false;
    }
    return true;
  }

  /** Retire a purely upload-phase record: own staging folder + record only; never engine/restore. */
  function retireUploadRecord(moveID: string, incoming: IncomingRecord, message: string, now: number): void {
    const note = removeOwnStagingDir(moveID, incoming);
    releaseImportGates(moveID);
    delete incomingMap[moveID];
    const rec = findMoveRecord(moveID);
    if (rec && rec.step !== "done") {
      rec.step = "failed";
      rec.reason = "interrupted";
      appendRecordNote(rec, note ? `${message}; ${note}` : message);
      rec.updatedAt = now;
    }
  }

  function incomingHasAppliedState(j: Journal): boolean {
    return (
      !!j.applied ||
      !!j.importing ||
      !!j.reuse ||
      !!j.createdRoot ||
      !!j.createdRepo ||
      !!j.worktreeAttempt ||
      !!j.worktree ||
      (Array.isArray(j.createdPaths) && j.createdPaths.length > 0) ||
      !!j.createdManifestPath
    );
  }

  function moveStagingRoot(): string {
    return join(dirname(movesFilePath(deps.sandbox, deps.port)), "move-staging");
  }

  /** Remove only the staging folder of this move id (path + recorded identity checked). */
  function removeOwnStagingDir(moveID: string, incoming: IncomingRecord): string | null {
    if (!MOVE_ID_RE.test(moveID)) return null;
    const expected = resolve(moveStagingRoot(), moveID);
    const rec = findMoveRecord(moveID);
    const dir = incoming.journal.stageDir ? resolve(incoming.journal.stageDir) : expected;
    if (dir !== expected) {
      return `staging folder not removed (${incoming.journal.stageDir} is not this move's staging path)`;
    }
    if (stagingHoldsNeededImportBackup(incoming)) {
      return `staging folder left at ${incoming.journal.stageDir} (holds a backup for a missing chat)`;
    }
    let st = null;
    try {
      st = lstatSync(expected);
    } catch {
      st = null;
    }
    if (!st) {
      if (rec) delete rec.stagingDir;
      incoming.journal.stageDir = undefined;
      return null;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return `staging path ${expected} left (not a folder)`;
    }
    const id = rec?.stagingDir;
    if (id && (resolve(id.path) !== expected || id.dev !== st.dev || id.ino !== st.ino)) {
      return `staging folder left at ${expected} (changed since recorded)`;
    }
    try {
      rmSync(expected, { recursive: true, force: true });
      if (rec) delete rec.stagingDir;
      incoming.journal.stageDir = undefined;
      return null;
    } catch {
      return `staging folder left at ${expected}`;
    }
  }

  /** At start, remove partial upload files of our exact naming; never folders or other files. */
  function sweepStagingPartials(): void {
    const root = moveStagingRoot();
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      return;
    }
    const partRe = /^[A-Za-z0-9._-]{1,80}\.part-[0-9a-f]{12}$/;
    for (const dirName of entries) {
      if (!MOVE_ID_RE.test(dirName)) continue;
      const dir = join(root, dirName);
      let st;
      try {
        st = lstatSync(dir);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!partRe.test(name)) continue;
        const p = join(dir, name);
        try {
          const fst = lstatSync(p);
          if (fst.isFile() && !fst.isSymbolicLink()) rmSync(p, { force: true });
        } catch {
          /* absent or unreadable */
        }
      }
    }
  }

  // A destination record still waiting for a source that went silent for 24 h is retired.
  function retireStaleWaiting(now = Date.now()): boolean {
    let changed = false;
    for (const [moveID, raw] of Object.entries(incomingMap)) {
      const incoming = raw as IncomingRecord;
      if (!incomingCanRetire(moveID, incoming)) continue;
      const rec = findMoveRecord(moveID);
      const created = typeof incoming.createdAt === "number" ? incoming.createdAt : 0;
      const updated = rec && typeof rec.updatedAt === "number" ? rec.updatedAt : 0;
      const last = Math.max(created, updated);
      if (now - last < INCOMING_SILENT_RETENTION_MS) continue;
      retireUploadRecord(
        moveID,
        incoming,
        `source stayed silent for 24 hours; unfinished upload staging removed (${moveID})`,
        now,
      );
      changed = true;
    }
    if (changed) saveMoves();
    return changed;
  }

  function recoverInterruptedReuseAtBoot(): string[] {
    // Upload partials never survive a restart (an upload never resumes), and
    // records waiting for a source silent for 24 hours are retired.
    sweepStagingPartials();
    retireStaleWaiting();
    const pendingImportRestores: string[] = [];
    let touched = false;
    for (const [moveID, raw] of Object.entries(incomingMap)) {
      const incoming = raw as IncomingRecord;
      const j = incoming?.journal;
      if (!j) continue;
      if (activeMoves.has(moveID)) continue;
      if (!incomingOwnerProvablyDead(moveID, incoming)) continue;
      releaseImportGates(moveID);
      if (needsImportRestore(j.imported)) {
        const pendingNote = importRestorePendingNote(j.imported!);
        const rec = findMoveRecord(moveID);
        if (rec && rec.step !== "done") {
          rec.step = "failed";
          rec.reason = "interrupted";
          appendRecordNote(rec, pendingNote);
          rec.restoreBlock = currentRestoreBlock(incoming, rec);
          rec.updatedAt = Date.now();
        } else if (rec) {
          appendRecordNote(rec, pendingNote);
          rec.restoreBlock = currentRestoreBlock(incoming, rec);
        }
        pendingImportRestores.push(moveID);
        touched = true;
        continue;
      }
      if (isSupersededRecord(incoming)) {
        finishSupersededCleanup(incoming, true, "interrupted by proxy restart");
        touched = true;
        continue;
      }
      let changed = false;
      // Remove exactly the temp paths this move recorded before making them.
      if (Array.isArray(j.tempFiles) && j.tempFiles.length > 0) {
        for (const p of j.tempFiles) removeRecordedTemp(moveID, p);
        j.tempFiles = [];
        changed = true;
      }
      if (incoming.plan.fileKind === "non-git" && j.createdRootTemp) {
        removeRecordedTempDir(moveID, j.createdRootTemp);
        j.createdRootTemp = undefined;
        changed = true;
      }
      const appliedOrImporting = incomingHasAppliedState(j);
      if (!appliedOrImporting) {
        // Upload/plan phase: keep the incoming record for a source retry, but
        // remove an empty staging folder and let ensureStageDir recreate it.
        if (j.stageDir) {
          const dir = j.stageDir;
          if (stagingIdentityMatches(moveID, dir)) {
            try {
              const st = lstatSync(dir);
              if (st.isDirectory() && !st.isSymbolicLink() && readdirSync(dir).length === 0) {
                rmdirSync(dir);
                j.stageDir = undefined;
                const rec = movesFile.moves.find((m) => m.moveID === moveID);
                if (rec) delete rec.stagingDir;
                changed = true;
              }
            } catch {
              /* absent or unreadable */
            }
          }
        }
        if (j.indexLock) {
          const lockPath = j.indexLock.path;
          const lockNote = releaseIndexLockForBoot(j.indexLock);
          j.indexLock = undefined;
          if (lockNote) {
            const rec = movesFile.moves.find((m) => m.moveID === moveID);
            if (rec) appendRecordNote(rec, lockNote.includes(lockPath) ? lockNote : `${lockNote} (${lockPath})`);
          }
          changed = true;
        }
        if (changed) touched = true;
        continue;
      }
      // A move interrupted after files were applied (for example during
      // session import): roll back what we can and remove staging files.
      const hadReuse = !!j.reuse;
      const leftNote = rollbackReuse(j, incoming);
      const rollbackPending = !!j.reuse;
      for (const p of j.tempFiles ?? []) removeRecordedTemp(moveID, p);
      j.tempFiles = [];
      let bootLockNote: string | null = null;
      if (!rollbackPending && j.indexLock) {
        bootLockNote = releaseIndexLockForBoot(j.indexLock);
        j.indexLock = undefined;
      }
      if (j.tempRef) {
        gitSync(["update-ref", "-d", j.tempRef.ref], j.tempRef.repoRoot);
        j.tempRef = undefined;
      }
      const leftoverNotes: string[] = leftNote ? [leftNote] : [];
      if (bootLockNote) leftoverNotes.push(bootLockNote);
      let leaveCheckout = false;
      let leftAtPath: string | undefined = leftNote ? incoming.plan.repoRoot : undefined;
      if (incoming.plan.fileKind === "git") {
        if (j.worktreeAttempt || j.worktree) {
          const res = bootRollbackWorktreeSync(j, incoming);
          if (res.left) {
            leaveCheckout = true;
            leftAtPath = res.left;
            leftoverNotes.push(res.note);
          } else {
            leftoverNotes.push(res.note);
          }
        }
      }
      if (incoming.plan.fileKind === "non-git") {
        if (j.createdRoot) {
          if (j.createdManifestPath && existsSync(j.createdManifestPath)) {
            try {
              removeManifestCreatedSync(j.createdManifestPath, incoming);
            } catch {
              /* best effort */
            }
          }
          if (j.createdRootInode) {
            try {
              const st = lstatSync(j.createdRoot);
              if (
                st.isDirectory() &&
                !st.isSymbolicLink() &&
                st.dev === j.createdRootInode.dev &&
                st.ino === j.createdRootInode.ino
              ) {
                rmdirSync(j.createdRoot);
              }
            } catch {
              /* absent or non-empty */
            }
          }
          if (existsSync(j.createdRoot)) {
            leftAtPath = j.createdRoot;
            leftoverNotes.push(`folder left at ${j.createdRoot}`);
          }
        }
      }
      if (incoming.plan.fileKind === "git") {
        if (j.createdManifestPath && existsSync(j.createdManifestPath) && !j.createdRepo && !leaveCheckout) {
          try {
            removeManifestCreatedSync(j.createdManifestPath, incoming);
          } catch {
            /* best effort */
          }
        }
        if (j.createdRepo) {
          try {
            const res = cleanupCreatedRepoSync(incoming, j.createdRepo, j.createdManifestPath, j.stageDir);
            if (!res.removed) {
              leftAtPath = j.createdRepo.path;
              leftoverNotes.push(`repository left at ${j.createdRepo.path} (${res.reason ?? "changed after the move"})`);
            }
          } catch {
            leftAtPath = j.createdRepo.path;
            leftoverNotes.push(`repository left at ${j.createdRepo.path}`);
          }
        }
        if (!leaveCheckout) {
          for (const p of j.createdPaths ?? []) {
            removeEmptyCreatedDirSync(p, j.createdDirInodes?.[p], incoming);
          }
        }
      }
      const recBeforeStage = movesFile.moves.find((m) => m.moveID === moveID);
      if (j.stageDir) {
        const dir = j.stageDir;
        if (stagingIdentityMatches(moveID, dir)) {
          try {
            rmSync(dir, { recursive: true, force: true });
            if (recBeforeStage) delete recBeforeStage.stagingDir;
          } catch {
            appendRecordNote(recBeforeStage, `left staging folder at ${dir}`);
          }
          j.stageDir = undefined;
        } else {
          appendRecordNote(recBeforeStage, `left staging folder at ${dir} (unproven)`);
        }
      }
      if (rollbackPending) {
        leftAtPath = incoming.plan.repoRoot;
      } else {
        delete incomingMap[moveID];
      }
      const rec = movesFile.moves.find((m) => m.moveID === moveID);
      if (rec && rec.step !== "done") {
        rec.step = "failed";
        rec.reason = "interrupted";
        const parts = [rec.error ?? "interrupted by proxy restart"];
        if (!parts[0]!.includes("interrupted by proxy restart")) parts.push("interrupted by proxy restart");
        if (hadReuse && !leftNote && !parts[0]!.includes("checkout restored")) parts.push("checkout restored from backup");
        rec.error = parts.join("; ");
        for (const note of leftoverNotes) appendRecordNote(rec, note);
        if (leftAtPath) rec.leftAt = leftAtPath;
        rec.updatedAt = Date.now();
      }
      touched = true;
    }
    pruneMoveBackups();
    if (touched) saveMoves();
    return pendingImportRestores;
  }

  async function retryPendingImportRestoresAtBoot(moveIDs: string[]): Promise<void> {
    for (const moveID of moveIDs) {
      const incoming = incomingMap[moveID];
      if (!incoming || !incoming.journal?.imported) continue;
      const restoredIds = incoming.journal.imported.backups.map((b) => b.id);
      const rb = await rollbackImported(incoming).catch((err) => (err instanceof Error ? err.message : String(err)));
      if (needsImportRestore(incoming.journal.imported)) {
        const rec = findMoveRecord(moveID);
        if (rec) {
          if (rec.step !== "done") {
            rec.step = "failed";
            rec.reason = "interrupted";
          }
          const note = incoming.journal.imported ? importRestorePendingNote(incoming.journal.imported) : rb ?? "restore still pending";
          if (note) appendRecordNote(rec, note);
          rec.restoreBlock = currentRestoreBlock(incoming, rec);
          rec.updatedAt = Date.now();
        }
        saveMoves();
        if (rec) emitMove(rec);
        continue;
      }
      const note = restoredIds.length > 0 ? `; restored destination chat${restoredIds.length === 1 ? "" : "s"} ${restoredIds.join(", ")} from backup` : "";
      await cleanupIncoming(incoming, `interrupted by proxy restart${note}`, true, false, "interrupted").catch((err) => {
        console.error("[webui] boot restore cleanup:", err instanceof Error ? err.message : String(err));
      });
    }
  }

  async function switchPlanToWorktree(incoming: IncomingRecord, sourceHead: string): Promise<void> {
    const plan = incoming.plan;
    const repoRoot = plan.repoRoot ?? "";
    const branch = plan.sourceBranch ?? null;
    const ref = await inspectBranchRef(repoRoot, branch);
    let branchAction: string;
    if (!branch) branchAction = "detached";
    else if (ref.exists) {
      if (ref.checkedOut) branchAction = "new-branch";
      else if (ref.head && ref.head === sourceHead) branchAction = "existing-branch";
      else branchAction = "new-branch";
    } else branchAction = "create-branch";
    const worktreePath = await chooseWorktreePath(repoRoot, branch, incoming.moveID);
    let branchName: string | null = null;
    if (branchAction === "detached" || !branch) branchName = null;
    else if (branchAction === "existing-branch" || branchAction === "create-branch") branchName = branch;
    else branchName = await chooseNewBranchName(repoRoot, branch, incoming.fromName, incoming.fromId);
    const target = join(worktreePath, plan.sessionRelInRepo ?? "");
    if (!isInside(worktreePath, target)) throw new Error("invalid session path in worktree");
    plan.gitMode = "worktree";
    plan.worktreePath = worktreePath;
    plan.branchName = branchName;
    plan.branchAction = branchName === null ? "detached" : branchAction;
    plan.targetRepoRoot = worktreePath;
    plan.targetSessionDir = target;
    incoming.targetSessionDir = target;
    saveMoves();
  }

  /**
   * Put an in-place update back from its backup. Without our lock, git may have
   * been used in the checkout since: leave it and return a note saying so.
   */
  function rollbackReuse(j: Journal, incoming: IncomingRecord): string | null {
    const r = j.reuse;
    if (!r) return null;
    if (isSupersededRecord(incoming)) {
      return `checkout at ${r.repoRoot} and backup at ${r.backupDir} left untouched (superseded by newer move ${incoming.supersededBy})`;
    }
    if (j.indexLock && !lockAllowsRestore(j.indexLock)) {
      const state = indexLockOwnership(j.indexLock, true);
      j.reuse = undefined;
      saveMoves();
      return state === "absent"
        ? `checkout at ${r.repoRoot} left as it is (its git lock at ${j.indexLock.path} was removed); the earlier files are in ${r.backupDir}`
        : `checkout at ${r.repoRoot} left as it is (git lock at ${j.indexLock.path} is not this move's lock); the earlier files are in ${r.backupDir}`;
    }
    try {
      // Keep j.reuse in the journal while restoring: temp-hook saves during
      // the restore must not drop it, so a kill at any point can repeat it.
      const restoreErrors = restoreReuseManifest(r.backupDir, readReuseManifest(r.backupDir), journalTempHooks(j));
      if (restoreErrors.length > 0) {
        console.error("[webui] reuse rollback incomplete:", restoreErrors.join("; "));
        return `checkout at ${r.repoRoot} could not be fully restored (${restoreErrors.join("; ")}); the earlier files are in ${r.backupDir}`;
      }
    } catch (err) {
      console.error("[webui] reuse rollback failed:", err instanceof Error ? err.message : String(err));
      return `checkout at ${r.repoRoot} could not be fully restored; the earlier files are in ${r.backupDir}`;
    }
    j.reuse = undefined;
    saveMoves();
    return null;
  }

  function pathMatchesList(path: string, paths: string[]): boolean {
    return paths.some((p) => path === p || path.startsWith(p + "/"));
  }

  async function captureIndexEntriesForPaths(repoRoot: string, paths: string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    const r = await gitRun(["ls-files", "-s", "-z"], { cwd: repoRoot, allowFail: true });
    if (r.code !== 0) return [];
    const out: string[] = [];
    for (const raw of new TextDecoder().decode(r.stdout).split("\0")) {
      if (!raw) continue;
      const tab = raw.indexOf("\t");
      if (tab < 0) continue;
      const path = raw.slice(tab + 1);
      if (pathMatchesList(path, paths)) out.push(raw);
    }
    return out;
  }

  async function restoreIndexEntriesForPaths(
    repoRoot: string,
    paths: string[],
    saved: string[],
    env?: Record<string, string>,
  ): Promise<void> {
    if (paths.length === 0) return;
    const opts = { cwd: repoRoot, env, allowFail: true };
    const r = await gitRun(["ls-files", "-z"], opts);
    if (r.code === 0) {
      const remove: string[] = [];
      for (const path of new TextDecoder().decode(r.stdout).split("\0")) {
        if (path && pathMatchesList(path, paths)) remove.push(path);
      }
      if (remove.length > 0) {
        const input = new TextEncoder().encode(remove.join("\0") + "\0");
        await gitRun(["update-index", "--force-remove", "-z", "--stdin"], { ...opts, input });
      }
    }
    if (saved.length > 0) {
      const input = new TextEncoder().encode(saved.join("\0") + "\0");
      await gitRun(["update-index", "-z", "--index-info"], { ...opts, input });
    }
  }

  function makeTreeDirsWritable(root: string, changed?: Map<string, number>): void {
    let st;
    try {
      st = lstatSync(root);
    } catch {
      return;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    try {
      if ((st.mode & 0o700) !== 0o700) {
        changed?.set(root, st.mode & 0o7777);
        chmodSync(root, (st.mode & 0o7777) | 0o700);
      }
    } catch {
      /* best effort */
    }
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) {
      makeTreeDirsWritable(join(root, name), changed);
    }
  }

  function ensureCheckoutParents(
    rootAbs: string,
    rel: string,
    touchedDirs?: Set<string>,
    restoreDirFinalModes?: Map<string, number>,
  ): void {
    const parts = rel.split("/");
    let cur = rootAbs;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = join(cur, parts[i]!);
      let st;
      let created = false;
      try {
        st = lstatSync(cur);
      } catch {
        touchedDirs?.add(dirname(cur));
        try {
          mkdirSync(cur, { mode: 0o755 });
          created = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "EEXIST") throw err;
        }
        try {
          st = lstatSync(cur);
        } catch {
          throw new Error(`could not create parent directory for ${rel}`);
        }
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`parent of checkout path ${rel} is not a directory`);
      }
      if (!created && (st.mode & 0o700) !== 0o700) {
        if (restoreDirFinalModes && !restoreDirFinalModes.has(cur)) {
          restoreDirFinalModes.set(cur, st.mode & 0o7777);
        }
        chmodSync(cur, (st.mode & 0o7777) | 0o700);
        touchedDirs?.add(cur);
      }
    }
  }

  /** Batches atomic checkout writes: journal + fsync in batches, then rename. */
  class IncomingFileBatch {
    private pending: Array<{
      abs: string;
      mode: number;
      temp: string;
      source: { kind: "git"; repo: string; sha: string } | { kind: "copy"; srcAbs: string };
    }> = [];

    constructor(
      private readonly incoming: IncomingRecord,
      private readonly signal?: AbortSignal,
      private readonly chunkSize = 128,
      private readonly touchedDirs?: Set<string>,
      private readonly beforeRename?: (abs: string) => void,
    ) {}

    async addGit(repo: string, sha: string, abs: string, mode: number): Promise<void> {
      await this.enqueue(abs, mode, { kind: "git", repo, sha });
    }

    async addCopy(srcAbs: string, abs: string, mode: number): Promise<void> {
      await this.enqueue(abs, mode, { kind: "copy", srcAbs });
    }

    private async enqueue(
      abs: string,
      mode: number,
      source: { kind: "git"; repo: string; sha: string } | { kind: "copy"; srcAbs: string },
    ): Promise<void> {
      if (this.signal?.aborted) throw new Error("aborted");
      this.pending.push({
        abs,
        mode,
        temp: moveTempPathFor(abs, this.incoming.moveID),
        source,
      });
      if (this.pending.length >= this.chunkSize) await this.flush();
      else await yieldEventLoop();
    }

    async flush(): Promise<void> {
      if (this.pending.length === 0) return;
      const batch = this.pending.splice(0, this.pending.length);
      const j = this.incoming.journal;
      const allTemps = new Set(batch.map((b) => b.temp));
      interface Opened {
        item: (typeof batch)[number];
        fh: Awaited<ReturnType<typeof open>> | null;
        dev: number;
        ino: number;
        created: boolean;
        closed: boolean;
      }
      const opened: Opened[] = batch.map((item) => ({
        item,
        fh: null,
        dev: 0,
        ino: 0,
        created: false,
        closed: false,
      }));
      try {
        recordJournalTemps(j, [...allTemps]);
        for (const e of opened) {
          if (this.signal?.aborted) throw new Error("aborted");
          for (let attempt = 0; ; attempt++) {
            try {
              e.fh = await open(e.item.temp, "wx", e.item.mode);
              break;
            } catch (err) {
              discardJournalTemp(j, e.item.temp);
              if (isTempExistsError(err) && attempt + 1 < MAX_TEMP_FILE_ATTEMPTS) {
                e.item.temp = moveTempPathFor(e.item.abs, this.incoming.moveID);
                allTemps.add(e.item.temp);
                recordIncomingTemp(this.incoming, e.item.temp);
                continue;
              }
              throw err;
            }
          }
          const st = await e.fh.stat();
          e.dev = st.dev;
          e.ino = st.ino;
          e.created = true;
        }
        markJournalTempsCreated(
          j,
          opened.map((e) => ({ path: e.item.temp, dev: e.dev, ino: e.ino })),
        );
        for (const e of opened) {
          if (this.signal?.aborted) throw new Error("aborted");
          if (e.item.source.kind === "git") {
            await gitWriteBlobToHandle(e.item.source.repo, e.item.source.sha, e.fh!, { signal: this.signal });
          } else {
            await copyFileIntoHandle(e.item.source.srcAbs, e.fh!, { signal: this.signal });
          }
          chmodSync(e.item.temp, e.item.mode);
        }
        for (const e of opened) {
          await e.fh!.close();
          e.closed = true;
          e.fh = null;
        }
        await fsyncPathsInParallel([...allTemps], { concurrency: 32, signal: this.signal });
        for (const e of opened) {
          if (pathExists(e.item.abs) && lstatSync(e.item.abs).isDirectory()) {
            throw new Error(`checkout target is a directory: ${e.item.abs}`);
          }
          this.beforeRename?.(e.item.abs);
          renameSync(e.item.temp, e.item.abs);
          this.touchedDirs?.add(dirname(e.item.abs));
          e.created = false;
        }
        forgetJournalTemps(j, [...allTemps]);
        saveMoves();
      } catch (err) {
        for (const e of opened) {
          if (e.fh && !e.closed) await e.fh.close().catch(() => undefined);
          if (e.created && removeOwnedTempSync(e.item.temp, e.dev, e.ino)) e.created = false;
        }
        forgetJournalTemps(j, [...allTemps]);
        saveMoves();
        throw err;
      }
    }
  }

  function writeSymlinkAtomic(incoming: IncomingRecord, abs: string, link: string): void {
    symlinkAtomicSync(abs, link, incoming.moveID, incomingTempHooks(incoming));
  }

  async function materializeCommitTreeAtomic(
    incoming: IncomingRecord,
    sourceRepo: string,
    targetRoot: string,
    commit: string,
    modes: Record<string, number>,
    signal?: AbortSignal,
    touchedDirs?: Set<string>,
    restoreDirFinalModes?: Map<string, number>,
  ): Promise<void> {
    const entries = await gitListTreeEntries(sourceRepo, commit);
    const batch = new IncomingFileBatch(incoming, signal, 128, touchedDirs);
    let count = 0;
    for (const ent of entries) {
      if (ent.type !== "blob") continue;
      const norm = safeRelativePath(ent.path);
      if (!norm || norm !== ent.path || norm === ".git" || norm.startsWith(".git/")) {
        throw new Error(`unsafe checkout path ${ent.path.slice(0, 80)}`);
      }
      const abs = resolve(targetRoot, norm);
      if (!isInside(targetRoot, abs) || abs === resolve(targetRoot)) throw new Error(`checkout path escapes target: ${norm}`);
      ensureCheckoutParents(targetRoot, norm, touchedDirs, restoreDirFinalModes);
      let existing: ReturnType<typeof lstatSync> | null = null;
      try {
        existing = lstatSync(abs);
      } catch {
        existing = null;
      }
      if (existing && existing.isDirectory() && !existing.isSymbolicLink()) {
        throw new Error(`checkout target is a directory: ${norm}`);
      }
      if (ent.mode === "120000") {
        const link = new TextDecoder().decode(await gitReadBlob(sourceRepo, ent.sha));
        writeSymlinkAtomic(incoming, abs, link);
        touchedDirs?.add(dirname(abs));
      } else if (ent.mode === "100644" || ent.mode === "100755") {
        const mode =
          typeof modes[norm] === "number" ? modes[norm]! : ent.mode === "100755" ? 0o755 : 0o644;
        await batch.addGit(sourceRepo, ent.sha, abs, mode);
      } else {
        throw new Error(`unsupported checkout mode ${ent.mode} for ${norm}`);
      }
      if (++count % 20 === 0) await yieldEventLoop();
    }
    await batch.flush();
  }

  async function applyGitFiles(
    incoming: IncomingRecord,
    git: Record<string, unknown>,
    gitSignal?: AbortSignal,
    lockHeld = false,
  ): Promise<void> {
    void lockHeld;
    const plan = incoming.plan;
    const stageDir = incoming.journal.stageDir;
    if (!stageDir) throw new Error("no staged bundle was uploaded");
    const bundlePath = join(stageDir, "repo.bundle");
    if (!existsSync(bundlePath)) throw new Error("repository bundle is missing");
    const sourceHead = typeof git.sourceHead === "string" ? git.sourceHead : plan.sourceHead ?? "";
    const workCommit = typeof git.workCommit === "string" ? git.workCommit : "";
    const stagedTree = typeof git.stagedTree === "string" ? git.stagedTree : "";
    if (!/^[0-9a-f]{40,64}$/i.test(sourceHead) || !/^[0-9a-f]{40,64}$/i.test(workCommit) || !/^[0-9a-f]{40,64}$/i.test(stagedTree)) {
      throw new Error("invalid git commit metadata");
    }
    const j = incoming.journal;
    const { modes, dirModes } = await loadModesFromStage(stageDir);
    const touchedDirs = new Set<string>();
    const restoreDirFinalModes = new Map<string, number>();
    const extraDirFinalModes = new Map<string, number>();
    let mode = plan.gitMode;
    let repoRoot = plan.repoRoot ?? "";
    let targetWorkingDir = "";

    let reuseDep: DepartureRecord | undefined;
    if (mode === "reuse") {
      const depRaw = departures[incoming.sessionID];
      const dep = depRaw ? await loadDepartureRecord(depRaw, { signal: gitSignal }) : undefined;
      let reusable = false;
      if (dep && resolve(dep.repoRoot) === resolve(repoRoot)) {
        const lock = j.indexLock ?? (await acquireIndexLock(repoRoot, incoming.moveID, j));
        if (lock) {
          j.indexLock = lock;
          saveMoves();
          reusable =
            !(await hasUnsupportedReuseCheckout(repoRoot)) &&
            (await checkoutMatchesDeparture(repoRoot, dep, { signal: gitSignal }));
          if (reusable && plan.sourceBranch && plan.sourceBranch !== dep.branch) {
            const ref = await inspectBranchRef(repoRoot, plan.sourceBranch);
            if (ref.checkedOut) reusable = false;
          }
          if (!reusable) {
            releaseIndexLock(lock);
            j.indexLock = undefined;
            saveMoves();
          } else {
            reuseDep = dep;
          }
        }
      }
      if (!reusable) {
        reuseDep = undefined;
        await switchPlanToWorktree(incoming, sourceHead);
        mode = plan.gitMode;
        repoRoot = plan.repoRoot ?? "";
      }
    }

    if (mode === "worktree") {
      const worktreePath = plan.worktreePath ?? "";
      if (!worktreePath || pathExists(worktreePath)) throw new Error("worktree target already exists");
      if (!plan.branchAction) throw new Error("missing branch action");
      const repoCapture = captureRepoOwnership(repoRoot);
      if (!repoCapture.ok) {
        throw new Error(`destination repository ownership could not be checked (${repoCapture.error})`);
      }
      const repoBefore = repoCapture.ownership;
      const tempRef = await fetchBundleToTempRef(repoRoot, bundlePath, incoming.moveID);
      j.tempRef = { repoRoot, ref: tempRef };
      saveMoves();
      if (
        !(await gitObjectExists(repoRoot, sourceHead)) ||
        !(await gitObjectExists(repoRoot, workCommit)) ||
        !(await gitObjectExists(repoRoot, stagedTree))
      ) {
        throw new Error("bundle did not contain the expected source snapshot");
      }
      const attempt: NonNullable<Journal["worktreeAttempt"]> = {
        repoRoot,
        path: worktreePath,
        branch: plan.branchName ?? null,
        branchCreated: plan.branchAction === "create-branch" || plan.branchAction === "new-branch",
        sourceHead,
        workCommit,
        stagedTree,
        repoBefore,
      };
      j.worktreeAttempt = attempt;
      saveMoves();
      if (plan.branchAction === "existing-branch") {
        const branch = plan.branchName ?? "";
        const ref = await inspectBranchRef(repoRoot, branch);
        if (!ref.exists || ref.checkedOut || !ref.head) throw new Error("destination branch is no longer available");
        if (ref.head !== sourceHead) throw new Error("destination branch no longer points at the source commit");
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
        await gitRun(["worktree", "add", "--no-checkout", worktreePath, branch], { cwd: repoRoot, timeoutMs: 120_000 });
      } else if (plan.branchAction === "create-branch") {
        const branch = plan.branchName ?? "";
        const ref = await inspectBranchRef(repoRoot, branch);
        if (ref.exists) throw new Error("branch was created in the meantime");
        await gitRun(["worktree", "add", "--no-checkout", "-b", branch, worktreePath, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
      } else if (plan.branchAction === "new-branch") {
        const branch = plan.branchName ?? "";
        await gitRun(["worktree", "add", "--no-checkout", "-b", branch, worktreePath, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
      } else {
        await gitRun(["worktree", "add", "--no-checkout", "--detach", worktreePath, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
      }
      j.worktree = { repoRoot, path: worktreePath };
      attempt.workCommit = workCommit;
      attempt.sourceHead = sourceHead;
      saveMoves();
      touchedDirs.add(dirname(worktreePath));
      if (!pathExists(worktreePath)) mkdirSync(worktreePath, { recursive: true, mode: 0o755 });
      await materializeCommitTreeAtomic(incoming, repoRoot, worktreePath, workCommit, modes, gitSignal, touchedDirs, restoreDirFinalModes);
      targetWorkingDir = worktreePath;
    } else if (mode === "reuse") {
      const dep = reuseDep;
      if (!dep) {
        await switchPlanToWorktree(incoming, sourceHead);
        return await applyGitFiles(incoming, git, gitSignal, true);
      }
      const sourceBranch = plan.sourceBranch ?? null;
      let branchChange: { branch: string; existed: boolean; oldHead: string | null } | undefined;
      let tempExtractDir: string | null = null;
      let backupDir: string | null = null;
      let mutated = false;
      try {
        if (sourceBranch && sourceBranch !== dep.branch) {
          const ref = await inspectBranchRef(repoRoot, sourceBranch);
          if (ref.checkedOut) throw new ReuseConflictError("destination branch is checked out in another worktree");
          if (ref.exists && !ref.head) throw new ReuseConflictError("destination branch has no readable head");
          branchChange = { branch: sourceBranch, existed: ref.exists, oldHead: ref.head };
        }
        const notSent = await loadNotSentFromStage(stageDir, git);
        const tempRef = await fetchBundleToTempRef(repoRoot, bundlePath, incoming.moveID);
        j.tempRef = { repoRoot, ref: tempRef };
        saveMoves();
        if (
          !(await gitObjectExists(repoRoot, sourceHead)) ||
          !(await gitObjectExists(repoRoot, workCommit)) ||
          !(await gitObjectExists(repoRoot, stagedTree))
        ) {
          throw new Error("bundle did not contain the expected source snapshot");
        }
        const reusePlan = await buildReusePlan(repoRoot, dep, workCommit, stageDir, notSent);
        tempExtractDir = reusePlan.extractDir;
        // With a complete list protect listed paths; without one (older peer)
        // protect every original index entry the returning snapshot would drop.
        let savedProtectedIndex: string[];
        if (notSent.complete) {
          savedProtectedIndex = await captureIndexEntriesForPaths(repoRoot, notSent.paths);
        } else {
          const all = await gitRun(["ls-files", "-s", "-z"], { cwd: repoRoot, allowFail: true });
          savedProtectedIndex = [];
          if (all.code === 0) {
            for (const raw of new TextDecoder().decode(all.stdout).split("\0")) {
              if (!raw) continue;
              const tab = raw.indexOf("\t");
              if (tab < 0) continue;
              const p = raw.slice(tab + 1);
              if (!reusePlan.returning.has(p)) savedProtectedIndex.push(raw);
            }
          }
        }
        const protectedIndexPaths = savedProtectedIndex
          .map((raw) => {
            const tab = raw.indexOf("\t");
            return tab >= 0 ? raw.slice(tab + 1) : "";
          })
          .filter((p) => p.length > 0);
        await validateReusePlan(repoRoot, dep, reusePlan);
        if (await hasUnsupportedReuseCheckout(repoRoot)) {
          throw new ReuseConflictError("checkout contains submodules or nested repositories");
        }
        const built = await createReuseBackup(
          repoRoot,
          dep,
          incoming.sessionID,
          incoming.moveID,
          reusePlan,
          branchChange,
          sourceHead,
          sourceBranch,
        );
        backupDir = built.backupDir;
        const manifest = built.manifest;
        j.reuse = {
          repoRoot,
          backupDir,
          depHead: dep.head,
          depBranch: dep.branch,
          ...(branchChange ? { branchChange } : {}),
        };
        saveMoves();
        await reuseHook("after-backup");
        await verifyReusePlanAfterBackup(repoRoot, dep, reusePlan, backupDir, manifest);
        // Every folder is owner-writable while work runs; final modes are applied last.
        for (const rel of Object.keys(manifest.dirModes ?? {})) {
          const abs = resolve(repoRoot, rel);
          if (!isInside(repoRoot, abs) || abs === repoRoot) continue;
          try {
            const st = lstatSync(abs);
            if (!st.isDirectory() || st.isSymbolicLink()) continue;
            if ((st.mode & 0o700) !== 0o700) chmodSync(abs, (st.mode & 0o7777) | 0o700);
            touchedDirs.add(abs);
          } catch {
            /* absent */
          }
        }

        const depByAbs = new Map(dep.sentFiles.map((r) => [resolve(repoRoot, r.path), r]));
        const checkReuseTarget = (rel: string): void => {
          const abs = resolve(repoRoot, rel);
          if (!isInside(repoRoot, abs) || abs === repoRoot) throw new ReuseConflictError(`unsafe reuse path ${rel}`);
          checkReuseParentChain(repoRoot, rel);
          const rec = depByAbs.get(abs);
          if (rec) {
            if (!sentRecordMatchesSync(repoRoot, rec)) {
              throw new ReuseConflictError(`departure file ${rel} changed before reuse`);
            }
            return;
          }
          try {
            lstatSync(abs);
          } catch (err) {
            if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
          }
          throw new ReuseConflictError(`path ${rel} appeared before reuse`);
        };
        const ensureParent = (rel: string): void => {
          checkReuseParentChain(repoRoot, rel);
          ensureCheckoutParents(repoRoot, rel, touchedDirs, restoreDirFinalModes);
        };
        const totalOps = reusePlan.work.length + reusePlan.ignored.length + reusePlan.deletions.length;
        const halfAt = Math.max(1, Math.ceil(totalOps / 2));
        let opsDone = 0;
        let halfDone = false;
        const fileBatch = new IncomingFileBatch(
          incoming,
          gitSignal,
          128,
          touchedDirs,
          (abs) => {
            if (!abs.startsWith(repoRoot + "/")) throw new ReuseConflictError(`unsafe reuse rename ${abs}`);
            checkReuseTarget(abs.slice(repoRoot.length + 1));
          },
        );
        const afterOp = async (): Promise<void> => {
          opsDone++;
          if (!halfDone && opsDone >= halfAt) {
            await fileBatch.flush();
            halfDone = true;
            await reuseHook("half-write");
          }
        };

        mutated = true;
        for (const item of reusePlan.work) {
          const abs = resolve(repoRoot, item.path);
          if (!isInside(repoRoot, abs) || abs === repoRoot) throw new Error(`unsafe reuse path ${item.path}`);
          ensureParent(item.path);
          if (item.kind === "file") {
            const mode =
              typeof reusePlan.workModes[item.path] === "number"
                ? reusePlan.workModes[item.path]!
                : item.gitMode === "100755"
                  ? 0o755
                  : 0o644;
            await fileBatch.addGit(repoRoot, item.sha, abs, mode);
          } else {
            const content = await gitReadBlob(repoRoot, item.sha);
            const link = new TextDecoder().decode(content);
            checkReuseTarget(item.path);
            writeSymlinkAtomic(incoming, abs, link);
            touchedDirs.add(dirname(abs));
          }
          await afterOp();
        }
        for (const item of reusePlan.ignored) {
          const abs = resolve(repoRoot, item.path);
          if (!isInside(repoRoot, abs) || abs === repoRoot) throw new Error(`unsafe reuse ignored path ${item.path}`);
          ensureParent(item.path);
          if (item.kind === "file") {
            await fileBatch.addCopy(item.srcAbs, abs, item.mode & 0o777);
          } else {
            checkReuseTarget(item.path);
            writeSymlinkAtomic(incoming, abs, item.link ?? "");
            touchedDirs.add(dirname(abs));
          }
          await afterOp();
        }
        await fileBatch.flush();
        for (const dir of reusePlan.dirs) {
          const abs = resolve(repoRoot, dir.path);
          if (!isInside(repoRoot, abs) || abs === repoRoot) throw new Error(`unsafe reuse directory ${dir.path}`);
          checkReuseParentChain(repoRoot, dir.path);
          const targetMode = (dir.mode & 0o777) || 0o755;
          let existingDir = null;
          try {
            existingDir = lstatSync(abs);
          } catch {
            existingDir = null;
          }
          if (existingDir) {
            if (!existingDir.isDirectory() || existingDir.isSymbolicLink()) {
              throw new ReuseConflictError(`reuse directory target is not a directory: ${dir.path}`);
            }
            if ((existingDir.mode & 0o700) !== 0o700) chmodSync(abs, (existingDir.mode & 0o7777) | 0o700);
            touchedDirs.add(abs);
          } else {
            const createMode = targetMode | 0o700;
            touchedDirs.add(dirname(abs));
            mkdirSync(abs, { recursive: true, mode: createMode });
            chmodSync(abs, createMode);
            touchedDirs.add(abs);
          }
          extraDirFinalModes.set(abs, targetMode);
        }
        for (const del of reusePlan.deletions) {
          const abs = resolve(repoRoot, del.path);
          if (!isInside(repoRoot, abs) || abs === repoRoot) throw new Error(`unsafe deletion path ${del.path}`);
          checkReuseTarget(del.path);
          unlinkSync(abs);
          touchedDirs.add(dirname(abs));
          await afterOp();
        }
        await reuseHook("before-commit");
        const tempIndex = moveTempPathFor(manifest.indexPath, incoming.moveID);
        let tempIndexDev = 0;
        let tempIndexIno = 0;
        incomingTempHooks(incoming).beforeTemp(tempIndex);
        try {
          const indexEnv = { GIT_INDEX_FILE: tempIndex };
          await gitRun(["read-tree", stagedTree], { cwd: repoRoot, env: indexEnv });
          await restoreIndexEntriesForPaths(repoRoot, protectedIndexPaths, savedProtectedIndex, indexEnv);
          const idxStat = lstatSync(tempIndex);
          tempIndexDev = idxStat.dev;
          tempIndexIno = idxStat.ino;
          incomingTempHooks(incoming).createdTemp?.(tempIndex, tempIndexDev, tempIndexIno);
          chmodSync(tempIndex, manifest.indexMode ?? 0o644);
          const idxFd = openSync(tempIndex, "r+");
          try {
            fsyncSync(idxFd);
          } finally {
            closeSync(idxFd);
          }
          renameSync(tempIndex, manifest.indexPath);
          incomingTempHooks(incoming).afterTemp?.(tempIndex);
          saveMoves();
        } catch (err) {
          try { unlinkSync(`${tempIndex}.lock`); } catch { /* absent */ }
          if (tempIndexDev && tempIndexIno) removeOwnedTempSync(tempIndex, tempIndexDev, tempIndexIno);
          incomingTempHooks(incoming).discardTemp?.(tempIndex);
          throw err;
        }
        if (sourceBranch) {
          // Ref update last, only if the branch still has the value we planned against.
          const expectedOld = branchChange
            ? branchChange.existed && branchChange.oldHead
              ? branchChange.oldHead
              : "0".repeat(sourceHead.length)
            : dep.head;
          await gitRun(["update-ref", `refs/heads/${sourceBranch}`, sourceHead, expectedOld], { cwd: repoRoot });
          await gitRun(["symbolic-ref", "HEAD", `refs/heads/${sourceBranch}`], { cwd: repoRoot });
        } else {
          await gitRun(["update-ref", "--no-deref", "HEAD", sourceHead, dep.head], { cwd: repoRoot });
        }
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        if (reusePlan.extractDir) {
          try {
            makeTreeDirsWritable(reusePlan.extractDir);
            rmSync(reusePlan.extractDir, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
          tempExtractDir = null;
        }
        incoming.backupPath = backupDir;
        // Keep journal.reuse until the destination move finishes so a later
        // failure (for example session import) rolls the checkout back from
        // the same durable backup. handleDestFinish discards the incoming record.
        saveMoves();
        if (!pathExists(plan.targetSessionDir)) {
          touchedDirs.add(dirname(plan.targetSessionDir));
          mkdirSync(plan.targetSessionDir, { recursive: true });
          j.createdPaths.push(plan.targetSessionDir);
          try {
            const st = lstatSync(plan.targetSessionDir);
            j.createdDirInodes = { ...(j.createdDirInodes ?? {}), [plan.targetSessionDir]: { dev: st.dev, ino: st.ino } };
          } catch {
            /* best effort */
          }
          saveMoves();
        }
        // Final directory modes last, deepest first.
        const finalDirModes = new Map<string, number>();
        for (const [rel, dm] of Object.entries(manifest.dirModes ?? {})) {
          const abs = resolve(repoRoot, rel);
          if (isInside(repoRoot, abs) && abs !== repoRoot) finalDirModes.set(abs, dm.applied);
        }
        for (const [abs, mode] of extraDirFinalModes) {
          if (isInside(repoRoot, abs) && abs !== repoRoot) finalDirModes.set(abs, mode);
        }
        const finalSorted = [...finalDirModes.entries()].sort(
          (a, b) => b[0].split("/").length - a[0].split("/").length || b[0].localeCompare(a[0]),
        );
        for (const [abs, mode] of finalSorted) {
          try {
            const st = lstatSync(abs);
            if (!st.isDirectory() || st.isSymbolicLink()) continue;
            if ((st.mode & 0o7777) !== mode) chmodSync(abs, mode);
            touchedDirs.add(abs);
          } catch {
            /* absent */
          }
        }
        fsyncDirectoriesSync([...touchedDirs].filter((d) => {
          try {
            return lstatSync(d).isDirectory();
          } catch {
            return false;
          }
        }));
        return;
      } catch (err) {
        if (err instanceof ReuseConflictError) {
          if (mutated && j.reuse) {
            rollbackReuse(j, incoming);
          } else {
            if (tempExtractDir) {
              try {
                makeTreeDirsWritable(tempExtractDir);
                rmSync(tempExtractDir, { recursive: true, force: true });
              } catch {
                /* best effort */
              }
            }
            if (backupDir) {
              try {
                rmSync(backupDir, { recursive: true, force: true });
              } catch {
                /* best effort */
              }
            }
          }
          if (j.tempRef) {
            await deleteTempRef(j.tempRef.repoRoot, j.tempRef.ref).catch(() => undefined);
            j.tempRef = undefined;
          }
          if (j.indexLock) {
            releaseIndexLock(j.indexLock);
            j.indexLock = undefined;
          }
          j.reuse = undefined;
          saveMoves();
          await switchPlanToWorktree(incoming, sourceHead);
          return await applyGitFiles(incoming, git, gitSignal, true);
        }
        if (!mutated && !j.reuse && backupDir) {
          try {
            rmSync(backupDir, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
        }
        throw err;
      }
    } else if (mode === "create") {
      const target = repoRoot;
      const existed = pathExists(target);
      const preexistedEmpty = existed && lstatSync(target).isDirectory() && readdirSync(target).length === 0;
      if (existed && !preexistedEmpty) throw new Error(`target repository path is not empty: ${target}`);
      const incomingRemotes = parseIncomingRemotes(git.remotes);
      j.createdRepo = { path: target, preexistedEmpty, sourceHead, workCommit, stagedTree };
      saveMoves();
      if (!existed) touchedDirs.add(dirname(target));
      const createdInit = await initRepoFromBundle(target, bundlePath, sourceHead, plan.sourceBranch ?? null);
      j.createdRepo.branch = createdInit.branch;
      saveMoves();
      await applyMoveRemotes(target, incomingRemotes);
      if (!preexistedEmpty) {
        try {
          const st = lstatSync(target);
          j.createdRepo.createdInode = { dev: st.dev, ino: st.ino };
          saveMoves();
        } catch {
          /* best effort */
        }
      }
      await materializeCommitTreeAtomic(incoming, target, target, workCommit, modes, gitSignal, touchedDirs, restoreDirFinalModes);
      targetWorkingDir = target;
    } else {
      throw new Error("missing git file mode");
    }

    // Uncommitted changes were materialized directly from workCommit above.
    await gitRun(["read-tree", stagedTree], { cwd: targetWorkingDir });
    let modeCount = 0;
    for (const [rel, mode] of Object.entries(modes)) {
      const abs = resolve(targetWorkingDir, rel);
      if (!isInside(targetWorkingDir, abs)) continue;
      try {
        if (lstatSync(abs).isFile()) chmodSync(abs, mode);
      } catch {
        /* deleted or not present */
      }
      if (++modeCount % 100 === 0) await yieldEventLoop();
    }
    if (stageHasIgnored(stageDir)) {
      const targetDir = mode === "worktree" ? plan.worktreePath ?? "" : repoRoot;
      const result = await extractTarSafely(join(stageDir, "ignored.tar"), targetDir, {
        signal: gitSignal,
        atomic: {
          moveID: incoming.moveID,
          ...incomingTempHooks(incoming),
        },
        deferDirModes: true,
      });
      for (const [abs, finalMode] of Object.entries(result.dirFinalModes)) extraDirFinalModes.set(abs, finalMode);
      for (const d of result.touchedDirs) touchedDirs.add(d);
      if (result.created.length > 0) {
        const manifestPath = join(stageDir, `created-${mode}.ndjson`);
        await recordCreatedPaths(targetDir, result.created, manifestPath);
        j.createdManifestPath = manifestPath;
        saveMoves();
      }
    }
    // Ensure target session directory exists before final folder modes.
    if (!pathExists(plan.targetSessionDir)) {
      touchedDirs.add(dirname(plan.targetSessionDir));
      mkdirSync(plan.targetSessionDir, { recursive: true });
      j.createdPaths.push(plan.targetSessionDir);
      try {
        const st = lstatSync(plan.targetSessionDir);
        j.createdDirInodes = { ...(j.createdDirInodes ?? {}), [plan.targetSessionDir]: { dev: st.dev, ino: st.ino } };
      } catch {
        /* best effort */
      }
      saveMoves();
    }
    // Directory final modes last, deepest first (special bits are not carried).
    const finalDirModes = new Map<string, number>();
    for (const [rel, mode] of Object.entries(dirModes)) {
      if (gitSignal?.aborted) throw new Error("aborted");
      const norm = safeRelativePath(rel);
      if (!norm || norm !== rel || rel === ".git" || rel.startsWith(".git/") || rel.split("/").includes(".git")) continue;
      const abs = resolve(targetWorkingDir, rel);
      if (!isInside(targetWorkingDir, abs) || abs === targetWorkingDir) continue;
      finalDirModes.set(abs, mode & 0o777);
    }
    for (const [abs, mode] of extraDirFinalModes) {
      if (isInside(targetWorkingDir, abs) && abs !== targetWorkingDir) finalDirModes.set(abs, mode);
    }
    for (const [abs, mode] of restoreDirFinalModes) {
      if (!finalDirModes.has(abs) && isInside(targetWorkingDir, abs) && abs !== targetWorkingDir) finalDirModes.set(abs, mode);
    }
    const finalSorted = [...finalDirModes.entries()].sort(
      (a, b) => b[0].split("/").length - a[0].split("/").length || b[0].localeCompare(a[0]),
    );
    let dirModeCount = 0;
    for (const [abs, mode] of finalSorted) {
      if (gitSignal?.aborted) throw new Error("aborted");
      try {
        const st = lstatSync(abs);
        if (st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o7777) !== mode) chmodSync(abs, mode);
        if (st.isDirectory() && !st.isSymbolicLink()) touchedDirs.add(abs);
      } catch {
        /* absent */
      }
      if (++dirModeCount % 100 === 0) await yieldEventLoop();
    }
    fsyncDirectoriesSync([...touchedDirs].filter((d) => {
      try {
        return lstatSync(d).isDirectory();
      } catch {
        return false;
      }
    }));
  }

  function stageHasIgnored(stageDir: string): boolean {
    try {
      return lstatSync(join(stageDir, "ignored.tar")).isFile();
    } catch {
      return false;
    }
  }

  async function handleDestApplyFiles(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    if (isSupersededRecord(incoming)) {
      return Response.json(
        { error: `this move was superseded by newer move ${incoming.supersededBy}; it can no longer apply files` },
        { status: 409 },
      );
    }
    liveApplies.add(moveID);
    try {
      return await handleDestApplyFilesRun(req, body);
    } finally {
      liveApplies.delete(moveID);
    }
  }

  async function handleDestApplyFilesRun(req: Request, body: Record<string, unknown>): Promise<Response> {
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    const rec = findMoveRecord(moveID);
    if (rec) updateMove(rec, { step: "files", progress: 30, phase: "applying files" });
    const kind = incoming.plan.fileKind;
    if (kind === "git") {
      const gitMeta = body.git && typeof body.git === "object" ? (body.git as Record<string, unknown>) : null;
      const repoRoot = incoming.plan.repoRoot ?? "";
      return await withRepoLock(repoRoot, req.signal, async () => {
        try {
          if (!gitMeta) throw new Error("git metadata is required");
          await applyGitFiles(incoming, gitMeta, req.signal, true);
          incoming.journal.applied = true;
          saveMoves();
          if (rec) {
            updateMove(rec, {
              step: "files",
              progress: 50,
              ...(incoming.backupPath ? { backupPath: incoming.backupPath } : {}),
            }, false);
          }
          return Response.json({
            ok: true,
            targetSessionDir: incoming.targetSessionDir,
            ...(incoming.backupPath ? { backupPath: incoming.backupPath } : {}),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const reason: MoveRecord["reason"] = err instanceof MoveRefusalError ? "refused" : isMoveRefusalMessage(msg) ? "refused" : "error";
          await cleanupIncoming(incoming, msg, true, true, reason);
          return Response.json({ error: msg }, { status: 400 });
        }
      });
    }
    try {
      if (kind === "none") {
        incoming.journal.applied = true;
        saveMoves();
        if (rec) updateMove(rec, { step: "files", progress: 50 });
        return Response.json({ ok: true, targetSessionDir: incoming.targetSessionDir });
      }
      if (kind === "non-git") {
        const target = incoming.targetSessionDir;
        if (pathExists(target)) throw new Error("destination directory already exists");
        const parent = dirname(target);
        if (!isInside(deps.self().home, target)) throw new Error("destination path escapes home");
        mkdirSync(parent, { recursive: true });
        const j = incoming.journal;
        // Extract into a sibling generated temp folder, then rename it into
        // place when complete so a half-filled target never has the final name.
        let tempDir = "";
        for (let attempt = 0; ; attempt++) {
          tempDir = moveTempPathFor(target, incoming.moveID);
          j.createdRootTemp = { path: tempDir };
          saveMoves();
          try {
            mkdirSync(tempDir, { mode: 0o755 });
            break;
          } catch (err) {
            j.createdRootTemp = undefined;
            saveMoves();
            if (isTempExistsError(err) && attempt + 1 < MAX_TEMP_FILE_ATTEMPTS) continue;
            throw err;
          }
        }
        const tempStat = lstatSync(tempDir);
        if (!tempStat.isDirectory() || tempStat.isSymbolicLink()) {
          throw new Error("move temp folder is not a directory");
        }
        j.createdRootTemp = { path: tempDir, dev: tempStat.dev, ino: tempStat.ino };
        saveMoves();
        const tarPath = j.stageDir ? join(j.stageDir, "non-git.tar") : "";
        if (tarPath && existsSync(tarPath)) {
          const extracted = await extractTarSafely(tarPath, tempDir, { signal: req.signal, sync: "none" });
          const manifestPath = join(j.stageDir!, "created-non-git.ndjson");
          await recordCreatedPaths(target, extracted.created, manifestPath, tempDir);
          j.createdManifestPath = manifestPath;
          j.createdRoot = target;
          saveMoves();
        } else {
          j.createdRoot = target;
          saveMoves();
        }
        // One filesystem sync covers the whole new folder before its rename.
        await syncTreeDurable(tempDir, req.signal);
        if (pathExists(target)) throw new Error("destination directory already exists");
        renameSync(tempDir, target);
        fsyncDirectorySync(parent);
        j.createdRootTemp = undefined;
        j.createdRootInode = { dev: tempStat.dev, ino: tempStat.ino };
        j.applied = true;
        saveMoves();
        if (rec) updateMove(rec, { step: "files", progress: 50 });
        return Response.json({ ok: true, targetSessionDir: target });
      }
      throw new Error("unknown file kind");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const reason: MoveRecord["reason"] = err instanceof MoveRefusalError ? "refused" : isMoveRefusalMessage(msg) ? "refused" : "error";
      await cleanupIncoming(incoming, msg, true, false, reason);
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  function genSessionId(): string {
    return `ses_${randomBytes(16).toString("hex")}`;
  }

  function genMessageId(): string {
    return `msg_${randomBytes(12).toString("hex")}`;
  }

  function stripForTextCompare(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stripForTextCompare);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === "id" || k === "time") continue;
        out[k] = stripForTextCompare(v);
      }
      return out;
    }
    return value;
  }

  function textSignature(messages: unknown[]): string {
    return createHash("sha256").update(JSON.stringify(stripForTextCompare(messages))).digest("hex");
  }

  /** Same value, same text, whatever order an engine writes object keys in. */
  function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    );
  }

  /** True when the title and every message of the chat here are, unchanged, in the one arriving. */
  function arrivingHoldsAll(
    title: string,
    herePath: string,
    arriving: { info: Record<string, unknown>; messagesFile?: string; messages?: unknown[] },
    stageDir: string,
  ): boolean {
    if (title !== (typeof arriving.info.title === "string" ? arriving.info.title : "")) return false;
    try {
      const here = JSON.parse(readFileSync(herePath, "utf8")) as unknown[];
      const next = arriving.messagesFile
        ? (JSON.parse(readFileSync(join(stageDir, arriving.messagesFile), "utf8")) as unknown[])
        : (arriving.messages ?? []);
      const held = new Set(next.map(canonicalJson));
      return here.every((m) => held.has(canonicalJson(m)));
    } catch {
      return false;
    }
  }

  function olderCopyTitle(raw: unknown): string {
    const base = typeof raw === "string" && raw.trim().length > 0 ? raw : "Untitled";
    return `${base} (older copy from this machine)`;
  }

  interface SessionEvidenceEntry {
    id: string;
    hash: string;
  }

  interface ImportProvenanceFile {
    version: 1;
    /** Message id + canonical content hash for chats this move imported or copied itself. */
    sessions: Record<string, SessionEvidenceEntry[]>;
  }

  function messageEvidenceEntry(msg: unknown): SessionEvidenceEntry {
    let id = "";
    if (msg && typeof msg === "object" && !Array.isArray(msg)) {
      const raw = (msg as Record<string, unknown>).id;
      if (typeof raw === "string") id = raw;
    }
    const hash = createHash("sha256").update(canonicalJson(msg)).digest("hex");
    return { id, hash };
  }

  function evidenceEntries(messages: unknown): SessionEvidenceEntry[] {
    if (!Array.isArray(messages)) return [];
    return messages.map((m) => messageEvidenceEntry(m));
  }

  function evidenceKeysFromEntries(entries: unknown): Set<string> {
    const out = new Set<string>();
    if (!Array.isArray(entries)) return out;
    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === "string" && typeof rec.hash === "string") out.add(`${rec.id}\u0000${rec.hash}`);
    }
    return out;
  }

  function evidenceKeys(messages: unknown): Set<string> {
    return evidenceKeysFromEntries(evidenceEntries(messages));
  }

  function writeImportProvenanceFile(path: string, data: ImportProvenanceFile): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  }

  function readImportProvenanceKeys(incoming: IncomingRecord, id: string): Set<string> {
    const path = incoming.journal.imported?.provenancePath;
    if (!path) return new Set();
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      const sessions = raw.sessions && typeof raw.sessions === "object" ? (raw.sessions as Record<string, unknown>) : {};
      return evidenceKeysFromEntries(sessions[id]);
    } catch {
      return new Set();
    }
  }

  async function renameSessionBestEffort(id: string, title: string): Promise<boolean> {
    let res = await engineJson(`/api/session/${encodeURIComponent(id)}`, jsonRequestInit("PATCH", { title }));
    if (!res.ok && (res.status === 404 || res.status === 405)) {
      res = await engineJson(`/api/session/${encodeURIComponent(id)}/rename`, jsonRequestInit("POST", { title }));
    }
    return res.ok;
  }

  async function verifyOlderCopy(
    newId: string,
    backupMessagesPath: string,
    expectedTotal: number | undefined,
    stageDir: string,
  ): Promise<{ ok: true; entries: SessionEvidenceEntry[] } | { ok: false; reason: string }> {
    const safe = newId.replace(/[^A-Za-z0-9_-]/g, "_");
    const tmpPath = join(stageDir, `verify-${safe}.messages.json`);
    try {
      const res = await engineRequest(`/api/experimental/session/${encodeURIComponent(newId)}/export`);
      if (!res.ok) {
        await res.text().catch(() => undefined);
        return { ok: false, reason: `export failed (HTTP ${res.status})` };
      }
      const split = await splitSessionExportResponse(res, tmpPath);
      if (expectedTotal !== undefined && split.stats.total !== expectedTotal) {
        return { ok: false, reason: "message count differs" };
      }
      const before: unknown = JSON.parse(readFileSync(backupMessagesPath, "utf8"));
      const after: unknown = JSON.parse(readFileSync(tmpPath, "utf8"));
      if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) {
        return { ok: false, reason: "messages are unreadable" };
      }
      if (textSignature(before) !== textSignature(after)) {
        return { ok: false, reason: "text differs" };
      }
      return { ok: true, entries: evidenceEntries(after) };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  type ForkAttempt = NonNullable<NonNullable<Journal["imported"]>["forkAttempt"]>;

  function clearForkAttempt(incoming: IncomingRecord, attempt: ForkAttempt | null | undefined): void {
    const imp = incoming.journal.imported;
    if (!attempt || !imp?.forkAttempt) return;
    if (imp.forkAttempt.createdAt !== attempt.createdAt || imp.forkAttempt.sourceId !== attempt.sourceId) return;
    delete imp.forkAttempt;
    saveMoves();
  }

  function noteForkLeftover(incoming: IncomingRecord, id: string): void {
    const imp = incoming.journal.imported;
    if (!imp || !id) return;
    const list = imp.forkLeftovers ?? [];
    if (!list.includes(id)) {
      imp.forkLeftovers = [...list, id];
      saveMoves();
    }
  }

  function forkTitleMatches(title: string, attempt: ForkAttempt): boolean {
    const t = title.trim();
    if (!t) return false;
    if (t === attempt.expectedTitle || t === attempt.sourceTitle) return true;
    if (attempt.forkTitle && t === attempt.forkTitle) return true;
    if (attempt.sourceTitle) {
      if (t.startsWith(`${attempt.sourceTitle} (fork`)) return true;
      if (t.startsWith(`${attempt.sourceTitle} (older copy`)) return true;
    }
    return false;
  }

  async function findUnrecordedFork(
    attempt: ForkAttempt,
    backup: ImportBackupContent,
    excludeIds: Set<string>,
  ): Promise<{ id: string; title: string; location: string | null } | null> {
    const seen = new Map<string, Record<string, unknown>>();
    const urls = ["/api/session?limit=1000"];
    if (typeof attempt.parentID === "string" && attempt.parentID.length > 0) {
      urls.push(`/api/session?parentID=${encodeURIComponent(attempt.parentID)}&limit=1000`);
    }
    for (const u of urls) {
      try {
        const res = await engineJson(u);
        if (!res.ok) continue;
        const root = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
        const dataField = root.data && typeof root.data === "object" ? root.data : root;
        const list = Array.isArray(dataField)
          ? dataField
          : dataField && typeof dataField === "object" && Array.isArray((dataField as Record<string, unknown>).data)
            ? ((dataField as Record<string, unknown>).data as unknown[])
            : [];
        for (const item of list) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const info = item as Record<string, unknown>;
          if (typeof info.id === "string" && info.id.length > 0) seen.set(info.id, info);
        }
      } catch {
        /* best effort search */
      }
    }
    const backupMessages = Array.isArray(backup.messages) ? backup.messages : null;
    if (!backupMessages) return null;
    const wantParent = typeof attempt.parentID === "string" && attempt.parentID.length > 0 ? attempt.parentID : undefined;
    for (const info of seen.values()) {
      const id = String(info.id);
      if (excludeIds.has(id)) continue;
      const gotParent = typeof info.parentID === "string" && info.parentID.length > 0 ? info.parentID : undefined;
      if (gotParent !== wantParent) continue;
      const locObj = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : {};
      const dir = typeof locObj.directory === "string" ? locObj.directory : "";
      if (attempt.locationDir && dir !== attempt.locationDir) continue;
      const title = typeof info.title === "string" ? info.title : "";
      if (!forkTitleMatches(title, attempt)) continue;
      const st = await exportCurrentSessionState(id);
      if (st.kind !== "present" || !Array.isArray(st.messages)) continue;
      if (st.messages.length !== backupMessages.length) continue;
      if (textSignature(st.messages) !== textSignature(backupMessages)) continue;
      return { id, title, location: dir || null };
    }
    return null;
  }

  /**
   * Resolve a journaled fork attempt during cleanup: a recorded fork id is
   * deleted only when its content still equals the backup; an intent without
   * an id is only searched and named in the note, never deleted.
   */
  async function cleanupForkAttempt(
    incoming: IncomingRecord,
    allowDelete: boolean,
  ): Promise<{ note?: string; leftoverId?: string }> {
    const imp = incoming.journal.imported;
    const attempt = imp?.forkAttempt;
    if (!imp || !attempt) return {};
    const rec = findMoveRecord(incoming.moveID);
    const addNote = (note: string): void => {
      if (rec) appendRecordNote(rec, note);
    };
    const b = imp.backups.find((x) => x.id === attempt.sourceId);
    let backup: ImportBackupContent | null = null;
    if (b) {
      try {
        backup = readImportBackup(b, incoming.targetSessionDir);
      } catch {
        backup = null;
      }
    }
    if (attempt.forkId) {
      const forkId = attempt.forkId;
      const state = await exportCurrentSessionState(forkId);
      if (state.kind === "absent") {
        clearForkAttempt(incoming, attempt);
        return {};
      }
      if (state.kind === "error") {
        const note = `fork chat ${forkId}${attempt.forkTitle ? ` "${attempt.forkTitle}"` : ""} could not be checked during cleanup: ${state.error}`;
        addNote(note);
        noteForkLeftover(incoming, forkId);
        clearForkAttempt(incoming, attempt);
        saveMoves();
        return { note, leftoverId: forkId };
      }
      const matches =
        !!backup &&
        Array.isArray(state.messages) &&
        Array.isArray(backup.messages) &&
        state.messages.length === backup.messages.length &&
        textSignature(state.messages) === textSignature(backup.messages);
      if (allowDelete && matches) {
        const del = await guardedDeleteSession({
          incoming,
          id: forkId,
          extraAllowedKeys: evidenceKeys(state.messages),
        });
        if (del.kind === "deleted" || del.kind === "absent") {
          clearForkAttempt(incoming, attempt);
          saveMoves();
          return {};
        }
      }
      const title = typeof state.info.title === "string" && state.info.title ? ` "${state.info.title}"` : attempt.forkTitle ? ` "${attempt.forkTitle}"` : "";
      const why = !allowDelete
        ? "left untouched (move was superseded)"
        : matches
          ? "left untouched during cleanup"
          : "left untouched (content differs from backup)";
      const note = `fork chat ${forkId}${title} ${why}`;
      addNote(note);
      noteForkLeftover(incoming, forkId);
      clearForkAttempt(incoming, attempt);
      saveMoves();
      return { note, leftoverId: forkId };
    }
    const known = new Set<string>([
      ...imp.order,
      ...imp.createdIds,
      ...imp.replacedIds,
      ...imp.backups.map((x) => x.id),
      ...(imp.olderCopyIds ?? []),
      ...(imp.forkLeftovers ?? []),
      attempt.sourceId,
    ]);
    let found: { id: string; title: string; location: string | null } | null = null;
    if (backup) found = await findUnrecordedFork(attempt, backup, known);
    clearForkAttempt(incoming, attempt);
    if (!found) {
      saveMoves();
      return {};
    }
    const note = `found an unrecorded fork chat ${found.id}${found.title ? ` "${found.title}"` : ""}${found.location ? ` at ${found.location}` : ""} with identical content; left it untouched`;
    addNote(note);
    noteForkLeftover(incoming, found.id);
    saveMoves();
    return { note, leftoverId: found.id };
  }

  async function createOlderCopy(opts: {
    incoming: IncomingRecord;
    oldId: string;
    oldLocation: string | null;
    title: string;
    copyTitle: string;
    expectedParentID: string | undefined;
    backupInfo: Record<string, unknown>;
    backupMessagesPath: string;
    expectedTotal: number | undefined;
    targetSessionDir: string;
    stageDir: string;
  }): Promise<{ id: string; entries: SessionEvidenceEntry[] }> {
    // Journal the fork intent before calling the engine, then the returned id
    // right after it, before verification, so cleanup knows the fork.
    const imp = opts.incoming.journal.imported;
    let attempt: ForkAttempt | null = null;
    if (imp) {
      attempt = {
        sourceId: opts.oldId,
        sourceTitle: opts.title,
        expectedTitle: opts.copyTitle,
        parentID: opts.expectedParentID ?? null,
        locationDir: opts.oldLocation ?? opts.targetSessionDir,
        createdAt: Date.now(),
      };
      imp.forkAttempt = attempt;
      saveMoves();
    }
    // Prefer the engine's own fork when it preserves the complete text.
    try {
      let fres = await engineJson(
        `/api/session/${encodeURIComponent(opts.oldId)}/fork`,
        jsonRequestInit("POST", { before: null }),
      );
      if (!fres.ok && (fres.status === 400 || fres.status === 422)) {
        fres = await engineJson(
          `/api/session/${encodeURIComponent(opts.oldId)}/fork`,
          jsonRequestInit("POST", { boundary: { type: "through" } }),
        );
      }
      if (fres.ok) {
        const root = fres.data && typeof fres.data === "object" ? (fres.data as Record<string, unknown>) : {};
        const info = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : null;
        const forkId = info && typeof info.id === "string" ? info.id : "";
        if (forkId) {
          if (attempt && opts.incoming.journal.imported?.forkAttempt) {
            const cur = opts.incoming.journal.imported.forkAttempt;
            if (cur.createdAt === attempt.createdAt) {
              cur.forkId = forkId;
              if (typeof info?.title === "string") cur.forkTitle = info.title;
              saveMoves();
            }
          }
          const gotParent = info && typeof info.parentID === "string" ? info.parentID : undefined;
          if ((gotParent ?? undefined) !== (opts.expectedParentID ?? undefined)) {
            await cleanupForkAttempt(opts.incoming, true);
          } else {
            const verified = await verifyOlderCopy(forkId, opts.backupMessagesPath, opts.expectedTotal, opts.stageDir);
            if (!verified.ok) {
              await cleanupForkAttempt(opts.incoming, true);
            } else if (!(await renameSessionBestEffort(forkId, opts.copyTitle))) {
              await cleanupForkAttempt(opts.incoming, true);
            } else {
              clearForkAttempt(opts.incoming, attempt);
              saveMoves();
              return { id: forkId, entries: verified.entries };
            }
          }
        } else {
          clearForkAttempt(opts.incoming, attempt);
        }
      } else {
        clearForkAttempt(opts.incoming, attempt);
      }
    } catch {
      await cleanupForkAttempt(opts.incoming, true);
    }
    if (opts.incoming.journal.imported?.forkAttempt) {
      await cleanupForkAttempt(opts.incoming, true);
    }

    // Fallback: import the backed-up transcript under new session and message ids.
    let messages: unknown;
    try {
      messages = JSON.parse(readFileSync(opts.backupMessagesPath, "utf8"));
    } catch (err) {
      throw new Error(`backup messages could not be read (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!Array.isArray(messages)) throw new Error("backup messages are not an array");
    const remapped = messages.map((msg) => {
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return msg;
      const copy = { ...(msg as Record<string, unknown>) };
      if (typeof copy.id === "string") copy.id = genMessageId();
      return copy;
    });
    const newId = genSessionId();
    const directory = opts.oldLocation ?? opts.targetSessionDir;
    const info: Record<string, unknown> = {
      ...opts.backupInfo,
      id: newId,
      title: opts.copyTitle,
      location: { directory },
    };
    if (opts.expectedParentID) info.parentID = opts.expectedParentID;
    else delete info.parentID;
    const res = await engineJson(
      "/api/experimental/session/import",
      jsonRequestInit("POST", { info, messages: remapped, location: { directory } }),
    );
    if (!res.ok) {
      throw new Error(`import failed (${errorTextOf(res)})`);
    }
    const verified = await verifyOlderCopy(newId, opts.backupMessagesPath, opts.expectedTotal, opts.stageDir);
    if (!verified.ok) {
      await guardedDeleteSession({
        incoming: opts.incoming,
        id: newId,
        extraAllowedKeys: evidenceKeys(remapped),
      });
      throw new Error(`copy verification failed (${verified.reason})`);
    }
    return { id: newId, entries: verified.entries };
  }

  interface ImportBackupContent {
    legacy: boolean;
    info: Record<string, unknown>;
    messages: unknown;
    messagesPath: string | null;
    locationDir: string;
  }

  interface RestoreFailure {
    error: string;
    reason: RestoreBlockReason;
    backupPath: string;
  }

  function isNoSpaceText(text: string): boolean {
    return /\bENOSPC\b|no space left|not enough (?:free )?(?:disk )?space|disk full|not enough space|quota exceeded/i.test(text);
  }

  function errnoText(err: unknown): string {
    if (err instanceof Error) {
      const code = (err as NodeJS.ErrnoException).code;
      return `${code ?? ""} ${err.message}`;
    }
    return String(err);
  }

  function isMissingBackupError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    return /\bENOENT\b|\bENOTDIR\b|no such file or directory/i.test(errnoText(err));
  }

  function backupFailureReason(err: unknown): RestoreBlockReason {
    return isMissingBackupError(err) ? "missing" : "damaged";
  }

  function engineFailureReason(err: unknown): RestoreBlockReason {
    const text = err instanceof Error ? err.message : String(err);
    return isNoSpaceText(text) ? "no-space" : "refused";
  }

  function restoreReasonText(reason: RestoreBlockReason): string {
    switch (reason) {
      case "missing":
        return "the backup file is missing";
      case "damaged":
        return "the backup file is damaged";
      case "no-space":
        return "there is no space left on the destination";
      default:
        return "OpenCode refuses to import it";
    }
  }

  function restoreBlockFromFailures(failures: RestoreFailure[]): RestoreBlock {
    const self = deps.self();
    const paths = [...new Set(failures.map((f) => f.backupPath).filter((p) => typeof p === "string" && p.length > 0))];
    const reason = failures[0]?.reason ?? "refused";
    return {
      machineId: self.id,
      machineName: self.name,
      reason,
      backupPath: paths[0] ?? "",
      ...(paths.length > 1 ? { backupPaths: paths } : {}),
    };
  }

  function currentRestoreBlock(incoming: IncomingRecord, rec?: MoveRecord | null): RestoreBlock {
    const imp = incoming.journal.imported;
    const pending = (imp?.backups ?? []).filter((b) => !b.restored && !(imp?.createdIds ?? []).includes(b.id));
    let reason: RestoreBlockReason | null = null;
    for (const b of pending) {
      try {
        readImportBackup(b, incoming.targetSessionDir);
      } catch (err) {
        reason = backupFailureReason(err);
        break;
      }
    }
    if (!reason && rec?.restoreBlock) reason = rec.restoreBlock.reason;
    if (!reason && imp?.restoreErrors && imp.restoreErrors.length > 0) {
      const text = imp.restoreErrors.join("; ");
      reason = isNoSpaceText(text) ? "no-space" : "refused";
    }
    const self = deps.self();
    const paths = pending.map((b) => b.path).filter((p) => typeof p === "string" && p.length > 0);
    if (paths.length === 0 && rec?.restoreBlock?.backupPath) paths.push(rec.restoreBlock.backupPath);
    return {
      machineId: self.id,
      machineName: self.name,
      reason: reason ?? rec?.restoreBlock?.reason ?? "refused",
      backupPath: paths[0] ?? rec?.restoreBlock?.backupPath ?? "",
      ...(paths.length > 1 ? { backupPaths: paths } : {}),
    };
  }

  function setRecordRestoreBlock(rec: MoveRecord | null | undefined, block: RestoreBlock): void {
    if (!rec) return;
    rec.restoreBlock = block;
    rec.updatedAt = Date.now();
    saveMoves();
    emitMove(rec);
  }

  function restorePlan409(block: RestoreBlock, superseded: boolean): string {
    const prefix = superseded
      ? "an earlier superseded move still has a destination chat missing"
      : "an earlier move of this chat left a destination chat missing";
    const where = `backup at ${block.backupPath || "(unknown path)"}`;
    return `${prefix}: an older copy of this chat could not be put back on ${block.machineName}; ${restoreReasonText(block.reason)}; ${where}. Try again, or click Continue without it in the browser on ${block.machineName}.`;
  }

  function readImportBackup(b: NonNullable<Journal["imported"]>["backups"][number], fallbackDir: string): ImportBackupContent {
    const rawValue: unknown = JSON.parse(readFileSync(b.path, "utf8"));
    if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) throw new Error("backup file is damaged");
    const raw = rawValue as Record<string, unknown>;
    if (raw.version === 2) {
      if (!raw.info || typeof raw.info !== "object" || Array.isArray(raw.info) || typeof raw.messagesFile !== "string" || !raw.messagesFile) {
        throw new Error("backup file is damaged");
      }
      const messagesPath = join(dirname(b.path), raw.messagesFile);
      const messages: unknown = JSON.parse(readFileSync(messagesPath, "utf8"));
      if (!Array.isArray(messages)) throw new Error("backup messages are damaged");
      const locationDir = b.location || (typeof raw.location === "string" ? raw.location : null) || fallbackDir;
      return { legacy: false, info: raw.info as Record<string, unknown>, messages, messagesPath, locationDir };
    }
    if (raw.version !== undefined && raw.version !== 1) throw new Error("backup file is damaged");
    const data = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? (raw.data as Record<string, unknown>) : null;
    if (!data || !data.info || typeof data.info !== "object" || Array.isArray(data.info) || !Array.isArray(data.messages)) {
      throw new Error("backup file is damaged");
    }
    const info = data.info as Record<string, unknown>;
    const messages = data.messages;
    return { legacy: true, info, messages, messagesPath: null, locationDir: b.location || fallbackDir };
  }

  function backupContentMatches(backup: ImportBackupContent, info: Record<string, unknown>, messages: unknown): boolean {
    try {
      if (canonicalJson(messages) !== canonicalJson(backup.messages)) return false;
      const wantTitle = backup.info.title;
      const gotTitle = info.title;
      if (typeof wantTitle === "string" && wantTitle.length > 0 && gotTitle !== wantTitle) return false;
      return true;
    } catch {
      return false;
    }
  }

  async function exportCurrentSessionState(
    id: string,
  ): Promise<
    | { kind: "absent" }
    | { kind: "present"; info: Record<string, unknown>; messages: unknown }
    | { kind: "error"; error: string }
  > {
    let res: Response;
    try {
      res = await engineRequest(`/api/experimental/session/${encodeURIComponent(id)}/export`);
    } catch (err) {
      return { kind: "error", error: err instanceof Error ? err.message : String(err) };
    }
    if (res.status === 404) {
      await res.text().catch(() => undefined);
      return { kind: "absent" };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { kind: "error", error: `export failed (HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""})` };
    }
    const tmpDir = mkdtempSync(join(tmpdir(), "webui-move-restore-"));
    try {
      const tmpMessages = join(tmpDir, "messages.json");
      const split = await splitSessionExportResponse(res, tmpMessages);
      const messages = JSON.parse(readFileSync(tmpMessages, "utf8"));
      return { kind: "present", info: split.info, messages };
    } catch (err) {
      return { kind: "error", error: err instanceof Error ? err.message : String(err) };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best effort own temp dir */
      }
    }
  }

  async function readSessionActiveState(id: string): Promise<{ ok: true; active: boolean } | { ok: false; error: string }> {
    try {
      const res = await engineJson("/api/session/active");
      if (!res.ok) return { ok: false, error: `active check failed (HTTP ${res.status})` };
      const root = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
      const data = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : root;
      return { ok: true, active: Object.prototype.hasOwnProperty.call(data, id) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function performEngineDelete(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const res = await engineRequest(`/api/session/${encodeURIComponent(id)}`, { method: "DELETE" });
      await res.text().catch(() => undefined);
      if (!res.ok && res.status !== 404) return { ok: false, error: `delete failed (HTTP ${res.status})` };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  type GuardedDeleteOutcome =
    | { kind: "absent" }
    | { kind: "deleted" }
    | { kind: "kept-restored" }
    | { kind: "kept-newer"; olderCopyId?: string }
    | { kind: "error"; error: string };

  interface GuardedDeleteOpts {
    incoming: IncomingRecord;
    id: string;
    /** Pre-read backup content for this backup id (avoids a second read). */
    backupContent?: ImportBackupContent | null;
    /** Extra allowed keys for a just-created copy not yet in the journal provenance. */
    extraAllowedKeys?: Set<string>;
  }

  async function findExistingOlderCopyForBackup(
    incoming: IncomingRecord,
    b: NonNullable<Journal["imported"]>["backups"][number],
    backupContent: ImportBackupContent,
  ): Promise<{ id: string; title?: string } | null> {
    const candidates = new Set<string>();
    if (b.olderCopyId) candidates.add(b.olderCopyId);
    for (const oc of incoming.olderCopies ?? []) if (oc.originalID === b.id) candidates.add(oc.sessionID);
    const expected = Array.isArray(backupContent.messages) ? backupContent.messages : [];
    const expectedSig = textSignature(expected);
    for (const id of candidates) {
      const state = await exportCurrentSessionState(id);
      if (state.kind !== "present" || !Array.isArray(state.messages)) continue;
      if (state.messages.length !== expected.length) continue;
      if (textSignature(state.messages) !== expectedSig) continue;
      return { id, title: typeof state.info.title === "string" ? state.info.title : undefined };
    }
    return null;
  }

  async function createOlderCopyFromBackup(
    incoming: IncomingRecord,
    b: NonNullable<Journal["imported"]>["backups"][number],
    backupContent: ImportBackupContent,
  ): Promise<{ id: string; title: string }> {
    const rawTitle =
      typeof backupContent.info.title === "string" && backupContent.info.title.trim().length > 0
        ? backupContent.info.title
        : b.title ?? "";
    const copyTitle = olderCopyTitle(rawTitle);
    const messages = Array.isArray(backupContent.messages) ? backupContent.messages : [];
    const remapped = messages.map((msg) => {
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return msg;
      const copy = { ...(msg as Record<string, unknown>) };
      if (typeof copy.id === "string") copy.id = genMessageId();
      return copy;
    });
    const newId = genSessionId();
    const directory = backupContent.locationDir || incoming.targetSessionDir;
    const info: Record<string, unknown> = {
      ...backupContent.info,
      id: newId,
      title: copyTitle,
      location: { directory },
    };
    const res = await engineJson(
      "/api/experimental/session/import",
      jsonRequestInit("POST", { info, messages: remapped, location: { directory } }),
    );
    if (!res.ok) throw new Error(`import failed (${errorTextOf(res)})`);
    const state = await exportCurrentSessionState(newId);
    if (
      state.kind !== "present" ||
      !Array.isArray(state.messages) ||
      state.messages.length !== messages.length ||
      textSignature(state.messages) !== textSignature(messages)
    ) {
      await guardedDeleteSession({
        incoming,
        id: newId,
        extraAllowedKeys: evidenceKeys(remapped),
      });
      throw new Error(
        state.kind === "present"
          ? "older copy content differs from backup"
          : state.kind === "absent"
            ? "older copy missing after import"
            : state.error,
      );
    }
    return { id: newId, title: copyTitle };
  }

  /**
   * The one guarded DELETE helper for undo, cleanup and boot.
   * A present chat is deleted only when every message in it is proven by the
   * backup or by message-id/hash provenance of what this move imported/copied,
   * and the active state is read directly before the delete. A grown/running
   * chat stays; any backup content it lacks is kept as an older copy.
   */
  async function guardedDeleteSession(opts: GuardedDeleteOpts): Promise<GuardedDeleteOutcome> {
    const { incoming, id } = opts;
    const imp = incoming.journal.imported;
    const rec = findMoveRecord(incoming.moveID);
    const addNote = (text: string): void => {
      if (rec) appendRecordNote(rec, text);
    };
    const backupEntry = imp?.backups.find((b) => b.id === id);
    let backupContent: ImportBackupContent | null = opts.backupContent ?? null;
    if (backupEntry && !backupContent) {
      try {
        backupContent = readImportBackup(backupEntry, incoming.targetSessionDir);
      } catch (err) {
        const msg = `could not check backup for destination chat ${id}: ${err instanceof Error ? err.message : String(err)}`;
        addNote(msg);
        return { kind: "error", error: msg };
      }
    }
    const backupKeys = backupContent ? evidenceKeys(backupContent.messages) : new Set<string>();
    const importedKeys = readImportProvenanceKeys(incoming, id);
    const allowedKeys = new Set<string>([...backupKeys, ...importedKeys, ...(opts.extraAllowedKeys ?? [])]);

    const keepPresent = async (reason: "running" | "newer"): Promise<GuardedDeleteOutcome> => {
      const why = reason === "running" ? "it is running" : "it has newer messages";
      if (backupEntry && backupContent) {
        const missingBackup = [...backupKeys].some((k) => !presentKeys.has(k));
        if (missingBackup) {
          let preserved = await findExistingOlderCopyForBackup(incoming, backupEntry, backupContent);
          let created = false;
          if (!preserved) {
            try {
              const made = await createOlderCopyFromBackup(incoming, backupEntry, backupContent);
              preserved = { id: made.id, title: made.title };
              created = true;
            } catch (err) {
              const msg = `kept destination chat ${id} because ${why}; could not keep its backup as an older copy: ${err instanceof Error ? err.message : String(err)}`;
              addNote(msg);
              return { kind: "error", error: msg };
            }
          }
          backupEntry.olderCopyId = preserved.id;
          backupEntry.restored = true;
          if (created) {
            const olderInfo: OlderCopyInfo = {
              sessionID: preserved.id,
              originalID: backupEntry.id,
              title: preserved.title ?? olderCopyTitle(backupContent.info.title ?? backupEntry.title ?? ""),
              location: backupContent.locationDir ?? null,
              ...(typeof backupEntry.parentID === "string" ? { parentID: backupEntry.parentID } : {}),
            };
            incoming.olderCopies = [...(incoming.olderCopies ?? []), olderInfo];
            if (rec) rec.olderCopies = [...(rec.olderCopies ?? []), olderInfo];
          }
          addNote(
            `kept destination chat ${id} because ${why}; backup content kept as older copy ${preserved.id}${preserved.title ? ` "${preserved.title}"` : ""}`,
          );
          return { kind: "kept-newer", olderCopyId: preserved.id };
        }
        backupEntry.restored = true;
        addNote(`kept destination chat ${id} because ${why}; it already holds every backup message`);
        return { kind: "kept-newer" };
      }
      addNote(`kept destination chat ${id} because ${why}`);
      return { kind: "kept-newer" };
    };

    // Read the real state right before deciding/deleting.
    const before = await exportCurrentSessionState(id);
    if (before.kind === "error") {
      const msg = `could not read destination chat ${id}: ${before.error}; nothing deleted`;
      addNote(msg);
      return { kind: "error", error: msg };
    }
    if (before.kind === "absent") return { kind: "absent" };
    const presentKeys = evidenceKeys(before.messages);

    // Present holds the whole backup (and possibly more): this IS the restored chat.
    if (backupEntry && backupContent && [...backupKeys].every((k) => presentKeys.has(k))) {
      backupEntry.restored = true;
      if ([...presentKeys].some((k) => !backupKeys.has(k))) {
        addNote(`kept destination chat ${id} with newer messages; it already includes the backup`);
      }
      return { kind: "kept-restored" };
    }

    const allProven = [...presentKeys].every((k) => allowedKeys.has(k));
    if (allProven) {
      // Read active state directly before the delete; failure means no proof it is idle.
      const active = await readSessionActiveState(id);
      if (!active.ok) {
        const msg = `could not check whether destination chat ${id} is running: ${active.error}; nothing deleted`;
        addNote(msg);
        return { kind: "error", error: msg };
      }
      if (!active.active) {
        const del = await performEngineDelete(id);
        if (!del.ok) {
          const msg = `could not delete destination chat ${id}: ${del.error}`;
          addNote(msg);
          return { kind: "error", error: msg };
        }
        return { kind: "deleted" };
      }
      return await keepPresent("running");
    }
    return await keepPresent("newer");
  }

  async function restoreOneImportBackup(
    incoming: IncomingRecord,
    b: NonNullable<Journal["imported"]>["backups"][number],
  ): Promise<RestoreFailure | null> {
    let backup: ImportBackupContent;
    try {
      backup = readImportBackup(b, incoming.targetSessionDir);
    } catch (err) {
      const reason = backupFailureReason(err);
      return {
        error: `backup cannot be read: ${err instanceof Error ? err.message : String(err)}`,
        reason,
        backupPath: b.path,
      };
    }
    try {
      for (let round = 0; round < 2; round++) {
        const guard = await guardedDeleteSession({
          incoming,
          id: b.id,
          backupContent: backup,
        });
        if (guard.kind === "error") {
          return { error: guard.error, reason: engineFailureReason(guard.error), backupPath: b.path };
        }
        if (guard.kind === "kept-restored" || guard.kind === "kept-newer") {
          b.restored = true;
          return null;
        }
        // Absent or safely deleted: import the backup now.
        let res: { status: number; ok: boolean; data: unknown; text: string };
        if (!backup.legacy && backup.messagesPath) {
          res = await importSessionFromMessagesFile(backup.info, backup.messagesPath, backup.locationDir);
        } else {
          res = await engineJson(
            "/api/experimental/session/import",
            jsonRequestInit("POST", {
              info: { ...backup.info, location: { directory: backup.locationDir } },
              messages: backup.messages,
              location: { directory: backup.locationDir },
            }),
          );
        }
        if (!res.ok) {
          const msg = `restore import failed: ${errorTextOf(res)}`;
          return {
            error: msg,
            reason: res.status === 507 || isNoSpaceText(msg) ? "no-space" : "refused",
            backupPath: b.path,
          };
        }
        // Check once more after it; a late copy must not win and nothing doubled.
        const after = await exportCurrentSessionState(b.id);
        if (after.kind === "error") {
          const msg = `could not verify restored chat: ${after.error}`;
          return { error: msg, reason: engineFailureReason(msg), backupPath: b.path };
        }
        if (after.kind === "absent") {
          return { error: `chat ${b.id} is missing after restore`, reason: "refused", backupPath: b.path };
        }
        if (backupContentMatches(backup, after.info, after.messages)) {
          b.restored = true;
          return null;
        }
      }
      return {
        error: `chat ${b.id} content did not match its backup after restore`,
        reason: "refused",
        backupPath: b.path,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { error: msg, reason: engineFailureReason(msg), backupPath: b.path };
    }
  }

  async function rollbackImported(incoming: IncomingRecord): Promise<string | null> {
    const key = incoming.moveID;
    const prev = importRestoreChains.get(key) ?? Promise.resolve(null);
    const run = prev.catch(() => null).then(() => rollbackImportedLocked(incoming));
    importRestoreChains.set(key, run);
    try {
      return await run;
    } finally {
      if (importRestoreChains.get(key) === run) importRestoreChains.delete(key);
    }
  }

  async function rollbackImportedLocked(incoming: IncomingRecord): Promise<string | null> {
    const imp = incoming.journal.imported;
    if (!imp) return null;
    if (isSupersededRecord(incoming)) {
      await withUndoEngineContext(async () => {
        await cleanupForkAttempt(incoming, false);
      });
      const ids = [...new Set([...imp.createdIds, ...imp.replacedIds, ...imp.backups.map((b) => b.id), ...(imp.olderCopyIds ?? [])])];
      appendRecordNote(
        findMoveRecord(incoming.moveID),
        `left destination chat${ids.length === 1 ? "" : "s"} ${ids.join(", ") || "(unnamed)"} untouched (superseded by newer move ${incoming.supersededBy})`,
      );
      saveMoves();
      return null;
    }
    return await withUndoEngineContext(async () => {
      imp.restorePending = true;
      saveMoves();
      await cleanupForkAttempt(incoming, true);
      const errors: string[] = [];
      const failures: RestoreFailure[] = [];
      const backupIds = new Set(imp.backups.map((b) => b.id));
      const extraIds = new Set<string>([
        ...imp.order,
        ...imp.createdIds,
        ...(imp.olderCopyIds ?? []),
        ...imp.replacedIds,
      ]);
      for (const id of [...extraIds].reverse()) {
        if (backupIds.has(id)) continue;
        const guard = await guardedDeleteSession({ incoming, id });
        if (guard.kind === "error") errors.push(`chat ${id}: ${guard.error}`);
      }
      for (const b of imp.backups) {
        const fail = await restoreOneImportBackup(incoming, b);
        if (fail) {
          b.restored = false;
          failures.push(fail);
          errors.push(`chat ${b.id} (backup at ${b.path}): ${fail.error}`);
        }
      }
      if (errors.length === 0) {
        incoming.journal.imported = undefined;
        const rec = findMoveRecord(incoming.moveID);
        if (rec && incoming.olderCopies && incoming.olderCopies.length > 0) {
          rec.olderCopies = incoming.olderCopies;
        }
        if (rec && rec.restoreBlock) delete rec.restoreBlock;
        saveMoves();
        if (rec) emitMove(rec);
        removeImportBackupDir(incoming.moveID);
        return null;
      }
      imp.restorePending = true;
      imp.restoreErrors = errors;
      const rec = findMoveRecord(incoming.moveID);
      if (rec) appendRecordNote(rec, importRestorePendingNote(imp));
      const block = restoreBlockFromFailures(failures);
      if (rec && failures.length > 0) rec.restoreBlock = block;
      saveMoves();
      if (rec) emitMove(rec);
      return errors.join("; ");
    });
  }

  async function handleDestImport(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    if (isSupersededRecord(incoming)) {
      return Response.json(
        { error: `this move was superseded by newer move ${incoming.supersededBy}; it can no longer import sessions` },
        { status: 409 },
      );
    }
    const timeoutMs = moveImportTimeoutMs();
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const controller = new AbortController();
    const ctx: ImportCallContext = { kind: "import", controller, timeoutMs, deadline, timedOut: false };
    const timer = setTimeout(() => {
      ctx.timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    liveImports.set(moveID, { startedAt, deadline });
    try {
      return await importCallContext.run(ctx, () => handleDestImportRun(body));
    } finally {
      clearTimeout(timer);
      liveImports.delete(moveID);
    }
  }

  async function handleDestImportRun(body: Record<string, unknown>): Promise<Response> {
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    const rec = findMoveRecord(moveID);
    if (rec) updateMove(rec, { step: "session", progress: 60, phase: "importing session" });
    incoming.journal.importing = true;
    saveMoves();
    const stageDir = incoming.journal.stageDir;
    if (!stageDir) return Response.json({ error: "session export was not uploaded" }, { status: 400 });
    const sessionsPath = join(stageDir, "sessions.json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(sessionsPath, "utf8"));
    } catch {
      return Response.json({ error: "session export is missing or invalid" }, { status: 400 });
    }
    const rootMeta = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const sessions: Array<{ info: Record<string, unknown>; messagesFile?: string; messages?: unknown[] }> = [];
    if (rootMeta.version === 2 && Array.isArray(rootMeta.sessions)) {
      for (const item of rootMeta.sessions as unknown[]) {
        if (!item || typeof item !== "object") return Response.json({ error: "invalid session export entry" }, { status: 400 });
        const obj = item as Record<string, unknown>;
        const info = obj.info && typeof obj.info === "object" && !Array.isArray(obj.info) ? (obj.info as Record<string, unknown>) : null;
        if (!info || typeof info.id !== "string" || typeof obj.messagesFile !== "string") {
          return Response.json({ error: "invalid session export entry" }, { status: 400 });
        }
        const msgFile = safeRelativePath(obj.messagesFile);
        if (!msgFile || msgFile !== obj.messagesFile || msgFile.includes("/")) {
          return Response.json({ error: "invalid session messages file" }, { status: 400 });
        }
        const msgAbs = join(stageDir, msgFile);
        if (!existsSync(msgAbs)) return Response.json({ error: "session messages are missing" }, { status: 400 });
        sessions.push({ info, messagesFile: msgFile });
      }
    } else {
      const sessionsRaw = rootMeta.sessions;
      if (!Array.isArray(sessionsRaw) || sessionsRaw.length === 0) {
        return Response.json({ error: "session export is empty" }, { status: 400 });
      }
      for (const item of sessionsRaw) {
        if (!item || typeof item !== "object") return Response.json({ error: "invalid session export entry" }, { status: 400 });
        const data = (item as Record<string, unknown>).data;
        if (!data || typeof data !== "object") return Response.json({ error: "invalid session export data" }, { status: 400 });
        const d = data as Record<string, unknown>;
        const info = d.info && typeof d.info === "object" ? (d.info as Record<string, unknown>) : null;
        if (!info || typeof info.id !== "string" || !Array.isArray(d.messages)) {
          return Response.json({ error: "invalid session export entry" }, { status: 400 });
        }
        sessions.push({ info, messages: d.messages as unknown[] });
      }
    }
    if (sessions.length === 0) return Response.json({ error: "session export is empty" }, { status: 400 });
    if (sessions[0]!.info.id !== incoming.sessionID) {
      return Response.json({ error: "session export does not match the move" }, { status: 400 });
    }

    const runImport = async (): Promise<Response> => {
    // Existence/replacement rule for every exported session, before deleting anything.
    const existing: Array<{
      id: string;
      location: string | null;
      title: string;
      parentID?: string;
      stats?: ExportMessageStats;
      backupPath?: string;
      backupMessagesPath?: string;
      messagesFile?: string;
    }> = [];
    for (const s of sessions) {
      const id = s.info.id as string;
      const running = await checkDestinationSessionConflict(id);
      if (running) return Response.json({ error: running.error }, { status: running.status });
      const st = await engineJson(`/api/session/${encodeURIComponent(id)}`);
      if (st.status === 404) continue;
      if (!st.ok) return Response.json({ error: `destination engine session check failed: ${errorTextOf(st)}` }, { status: 502 });
      const root = st.data && typeof st.data === "object" ? (st.data as Record<string, unknown>) : {};
      const info = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : {};
      const loc = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : {};
      existing.push({
        id,
        location: typeof loc.directory === "string" ? loc.directory : null,
        title: typeof info.title === "string" ? info.title : "",
        ...(typeof info.parentID === "string" ? { parentID: info.parentID } : {}),
      });
    }

    const backups: Array<{
      id: string;
      path: string;
      location: string | null;
      title?: string;
      parentID?: string | null;
      messagesFile?: string;
      stats?: ExportMessageStats;
      restored?: boolean;
    }> = [];
    const importBackupRoot = importBackupDir(moveID);
    try {
      mkdirSync(importBackupRoot, { recursive: true, mode: 0o700 });
      chmodSync(importBackupRoot, 0o700);
    } catch (err) {
      return Response.json(
        { error: `could not create backup folder for destination chats: ${err instanceof Error ? err.message : String(err)}` },
        { status: 500 },
      );
    }
    for (const ex of existing) {
      let exp: Response;
      try {
        exp = await engineRequest(`/api/experimental/session/${encodeURIComponent(ex.id)}/export`);
      } catch (err) {
        removeImportBackupDir(moveID);
        return Response.json(
          { error: `could not back up destination session ${ex.id}: ${err instanceof Error ? err.message : String(err)}` },
          { status: 500 },
        );
      }
      if (!exp.ok) {
        const text = await exp.text().catch(() => "");
        removeImportBackupDir(moveID);
        return Response.json(
          { error: `could not back up destination session ${ex.id}: ${text.slice(0, 200) || `HTTP ${exp.status}`}` },
          { status: 500 },
        );
      }
      const safeId = ex.id.replace(/[^A-Za-z0-9_-]/g, "_");
      const msgFile = `backup-${safeId}.messages.json`;
      let backupInfo: Record<string, unknown>;
      let backupStats: ExportMessageStats;
      try {
        const split = await splitSessionExportResponse(exp, join(importBackupRoot, msgFile));
        backupInfo = split.info;
        backupStats = split.stats;
      } catch (err) {
        removeImportBackupDir(moveID);
        return Response.json(
          { error: `could not back up destination session ${ex.id}: ${err instanceof Error ? err.message : String(err)}` },
          { status: 500 },
        );
      }
      const backupPath = join(importBackupRoot, `backup-${safeId}.json`);
      writeFileSync(
        backupPath,
        JSON.stringify({ version: 2, info: backupInfo, messagesFile: msgFile, location: ex.location }),
        { mode: 0o600 },
      );
      ex.backupPath = backupPath;
      ex.backupMessagesPath = join(importBackupRoot, msgFile);
      ex.messagesFile = msgFile;
      ex.stats = backupStats;
      if (!ex.title && typeof backupInfo.title === "string") ex.title = backupInfo.title;
      if (ex.parentID === undefined && typeof backupInfo.parentID === "string") ex.parentID = backupInfo.parentID;
      backups.push({
        id: ex.id,
        path: backupPath,
        location: ex.location,
        ...(ex.title ? { title: ex.title } : {}),
        ...(ex.parentID !== undefined ? { parentID: ex.parentID } : {}),
        messagesFile: msgFile,
        stats: backupStats,
      });
    }

    const provenance: ImportProvenanceFile = { version: 1, sessions: {} };
    for (const s of sessions) {
      const id = String(s.info.id);
      let msgs: unknown = s.messages ?? [];
      if (s.messagesFile) {
        try {
          msgs = JSON.parse(readFileSync(join(stageDir, s.messagesFile), "utf8"));
        } catch (err) {
          removeImportBackupDir(moveID);
          return Response.json(
            { error: `could not read session export for ${id}: ${err instanceof Error ? err.message : String(err)}` },
            { status: 500 },
          );
        }
      }
      provenance.sessions[id] = evidenceEntries(msgs);
    }
    const provenancePath = join(importBackupRoot, "provenance.json");
    try {
      writeImportProvenanceFile(provenancePath, provenance);
    } catch (err) {
      removeImportBackupDir(moveID);
      return Response.json(
        { error: `could not write import provenance: ${err instanceof Error ? err.message : String(err)}` },
        { status: 500 },
      );
    }

    incoming.journal.imported = {
      order: sessions.map((s) => s.info.id as string),
      createdIds: [],
      replacedIds: existing.map((e) => e.id),
      backups,
      olderCopyIds: [],
      provenancePath,
      markPrev: marksFile.marks[incoming.sessionID] ?? null,
      markSet: false,
      noteAdded: false,
    };
    saveMoves();

    // A copy here is replaced without keeping it only when nothing in it can be
    // lost: it is still as it left for the source (bring back), or it was never
    // handed over (an unfinished import) and the arriving chat holds all of it.
    // Otherwise it is kept as its own chat first.
    const rootMark = marksFile.marks[incoming.sessionID];
    const needsOlderCopy = existing.some((ex) => {
      const mark = marksFile.marks[ex.id] ?? rootMark;
      if (!mark) {
        const s = sessions.find((x) => x.info.id === ex.id);
        return !s || !ex.backupMessagesPath || !arrivingHoldsAll(ex.title, ex.backupMessagesPath, s, stageDir);
      }
      const snap =
        mark.movedTo === incoming.fromId ? (mark.sessions?.[ex.id] ?? rootMark?.sessions?.[ex.id]) : undefined;
      if (!snap || !ex.stats) return true;
      return (
        snap.count !== ex.stats.count ||
        snap.lastMessageId !== ex.stats.lastMessageId ||
        snap.updated !== ex.stats.updated
      );
    });
    const olderCopyEvidence = new Map<string, SessionEvidenceEntry[]>();
    const cleanupOlderCopies = async (ids: string[]): Promise<string[]> =>
      withUndoEngineContext(async () => {
        const failed: string[] = [];
        for (const id of [...ids].reverse()) {
          const res = await guardedDeleteSession({
            incoming,
            id,
            extraAllowedKeys: evidenceKeysFromEntries(olderCopyEvidence.get(id) ?? []),
          });
          if (res.kind === "error") failed.push(`chat ${id}: ${res.error}`);
        }
        return failed;
      });
    const olderCopies: OlderCopyInfo[] = [];
    if (needsOlderCopy && existing.length > 0) {
      const copyIdByOldId = new Map<string, string>();
      try {
        for (const ex of existing) {
          if (!ex.backupPath || !ex.backupMessagesPath) throw new Error("destination backup is missing");
          let backupInfo: Record<string, unknown> = {};
          try {
            const raw = JSON.parse(readFileSync(ex.backupPath, "utf8")) as Record<string, unknown>;
            if (raw.info && typeof raw.info === "object" && !Array.isArray(raw.info)) {
              backupInfo = raw.info as Record<string, unknown>;
            }
          } catch {
            backupInfo = {};
          }
          const oldTitle = ex.title || (typeof backupInfo.title === "string" ? backupInfo.title : "");
          const copyTitle = olderCopyTitle(oldTitle);
          const expectedParentID = ex.parentID ? (copyIdByOldId.get(ex.parentID) ?? ex.parentID) : undefined;
          let createdCopy: { id: string; entries: SessionEvidenceEntry[] };
          try {
            createdCopy = await createOlderCopy({
              incoming,
              oldId: ex.id,
              oldLocation: ex.location,
              title: oldTitle,
              copyTitle,
              expectedParentID,
              backupInfo,
              backupMessagesPath: ex.backupMessagesPath,
              expectedTotal: ex.stats?.total,
              targetSessionDir: incoming.targetSessionDir,
              stageDir,
            });
          } catch (err) {
            throw new Error(
              `could not keep the older copy of "${oldTitle || "Untitled"}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          const newId = createdCopy.id;
          olderCopyEvidence.set(newId, createdCopy.entries);
          provenance.sessions[newId] = createdCopy.entries;
          writeImportProvenanceFile(provenancePath, provenance);
          copyIdByOldId.set(ex.id, newId);
          incoming.journal.imported!.olderCopyIds!.push(newId);
          saveMoves();
          olderCopies.push({
            sessionID: newId,
            originalID: ex.id,
            title: copyTitle,
            location: ex.location ?? incoming.targetSessionDir,
            ...(expectedParentID ? { parentID: expectedParentID } : {}),
          });
        }
      } catch (err) {
        const failed = await cleanupOlderCopies(incoming.journal.imported?.olderCopyIds ?? []);
        if (failed.length > 0 && incoming.journal.imported) {
          incoming.journal.imported.restorePending = true;
          incoming.journal.imported.restoreErrors = failed;
          saveMoves();
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json(
            { error: `${msg}. Older copy cleanup could not finish: ${failed.join("; ")}` },
            { status: 500 },
          );
        }
        const leftoverForks = [...(incoming.journal.imported?.forkLeftovers ?? [])];
        incoming.journal.imported = undefined;
        incoming.olderCopies = undefined;
        removeImportBackupDir(moveID);
        saveMoves();
        const msg = err instanceof Error ? err.message : String(err);
        const forkNote =
          leftoverForks.length > 0
            ? ` The move stopped. Fork chat${leftoverForks.length === 1 ? "" : "s"} ${leftoverForks.join(", ")} remain${leftoverForks.length === 1 ? "s" : ""} untouched.`
            : " The move stopped and nothing was changed.";
        return Response.json({ error: `${msg}.${forkNote}` }, { status: 409 });
      }
      incoming.olderCopies = olderCopies;
      if (rec && olderCopies.length > 0) updateMove(rec, { olderCopies }, false);
      saveMoves();
    }

    // Directly before deleting anything, check again: each copy must not be
    // running and must still be exactly what was backed up. Otherwise delete
    // nothing, undo any older copies just created, and stop with a clear message.
    const abortBeforeDelete = async (why: string): Promise<Response> => {
      const failed = await cleanupOlderCopies(incoming.journal.imported?.olderCopyIds ?? []);
      if (failed.length > 0 && incoming.journal.imported) {
        incoming.journal.imported.restorePending = true;
        incoming.journal.imported.restoreErrors = failed;
        const rec = findMoveRecord(moveID);
        if (rec) appendRecordNote(rec, `older copy cleanup incomplete: ${failed.join("; ")}`);
        saveMoves();
        return Response.json({ error: `${why} (${failed.join("; ")})` }, { status: 500 });
      }
      incoming.journal.imported = undefined;
      incoming.olderCopies = undefined;
      removeImportBackupDir(moveID);
      saveMoves();
      return Response.json({ error: why }, { status: 409 });
    };
    if (existing.length > 0) {
      for (const ex of existing) {
        if (await isSessionActive(ex.id)) {
          return await abortBeforeDelete(
            `the copy of this chat on the destination (${ex.id}) started running while the move was importing it; nothing was deleted and the move stopped. Try again when it is idle.`,
          );
        }
        if (!ex.backupMessagesPath) {
          return await abortBeforeDelete(
            `the copy of this chat on the destination (${ex.id}) has no backup to compare with; nothing was deleted and the move stopped.`,
          );
        }
        let exp: Response;
        try {
          exp = await engineRequest(`/api/experimental/session/${encodeURIComponent(ex.id)}/export`);
        } catch (err) {
          return await abortBeforeDelete(
            `the copy of this chat on the destination (${ex.id}) could not be checked before replacing it (${err instanceof Error ? err.message : String(err)}); nothing was deleted and the move stopped.`,
          );
        }
        if (!exp.ok) {
          const text = await exp.text().catch(() => "");
          return await abortBeforeDelete(
            exp.status === 404
              ? `the copy of this chat on the destination (${ex.id}) disappeared while the move was importing it; nothing was deleted and the move stopped. Try again.`
              : `the copy of this chat on the destination (${ex.id}) could not be checked before replacing it (${text.slice(0, 120) || `HTTP ${exp.status}`}); nothing was deleted and the move stopped.`,
          );
        }
        const safeId = ex.id.replace(/[^A-Za-z0-9_-]/g, "_");
        const checkPath = join(stageDir, `recheck-${safeId}.messages.json`);
        let same = false;
        let liveTitle = "";
        try {
          const split = await splitSessionExportResponse(exp, checkPath);
          liveTitle = typeof split.info.title === "string" ? split.info.title : "";
          same = canonicalJson(JSON.parse(readFileSync(checkPath, "utf8"))) === canonicalJson(JSON.parse(readFileSync(ex.backupMessagesPath, "utf8")));
        } catch {
          same = false;
        } finally {
          try { rmSync(checkPath, { force: true }); } catch { /* best effort */ }
        }
        if (!same || (ex.title && liveTitle && liveTitle !== ex.title)) {
          return await abortBeforeDelete(
            `the copy of this chat on the destination (${ex.id}) received a message or was changed while the move was importing it; nothing was deleted, the changed copy was kept, and the move stopped. Try again.`,
          );
        }
      }
    }

    try {
      for (const ex of [...existing].reverse()) {
        const res = await engineRequest(`/api/session/${encodeURIComponent(ex.id)}`, { method: "DELETE" });
        await res.text().catch(() => undefined);
        if (!res.ok && res.status !== 404) {
          throw new Error(`could not remove older destination copy of ${ex.id} (HTTP ${res.status})`);
        }
      }
      for (const s of sessions) {
        const id = String(s.info.id);
        let res;
        if (s.messagesFile) {
          res = await importSessionFromMessagesFile(s.info, join(stageDir, s.messagesFile), incoming.targetSessionDir);
        } else {
          const info = { ...s.info, location: { directory: incoming.targetSessionDir } };
          res = await engineJson(
            "/api/experimental/session/import",
            jsonRequestInit("POST", {
              info,
              messages: s.messages ?? [],
              location: { directory: incoming.targetSessionDir },
            }),
          );
        }
        if (!res.ok) throw new Error(`session import failed for ${id}: ${errorTextOf(res)}`);
        incoming.journal.imported!.createdIds.push(id);
        saveMoves();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rb = await rollbackImported(incoming);
      return Response.json({ error: rb ? `${msg} (rollback: ${rb})` : msg }, { status: 500 });
    }
    if (rec) updateMove(rec, { step: "session", progress: 70, phase: "session imported" });
    return Response.json({ ok: true });
    };
    const gateIds = sessions.map((s) => String(s.info.id));
    for (const id of gateIds) importGates.set(id, { moveID, fromName: incoming.fromName });
    try {
      return await runImport();
    } finally {
      releaseImportGates(moveID, gateIds);
    }
  }

  async function handleDestMark(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    if (isSupersededRecord(incoming)) {
      return Response.json(
        { error: `this move was superseded by newer move ${incoming.supersededBy}; it can no longer mark the chat` },
        { status: 409 },
      );
    }
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : incoming.sessionID;
    const at = typeof body.at === "number" ? body.at : Date.now();
    const by = body.by === "agent" ? "agent" : "user";
    const fromId = typeof body.fromId === "string" ? body.fromId : incoming.fromId;
    const fromName = typeof body.fromName === "string" ? body.fromName : incoming.fromName;
    const reportRaw = body.report && typeof body.report === "object" ? (body.report as Record<string, unknown>) : {};
    const report: TransferReport = {
      transferred: Array.isArray(reportRaw.transferred) ? (reportRaw.transferred as unknown[]).map(String) : [],
      notTransferred: Array.isArray(reportRaw.notTransferred) ? (reportRaw.notTransferred as unknown[]).map(String) : [],
      ...(typeof reportRaw.notTransferredCount === "number" && Number.isFinite(reportRaw.notTransferredCount)
        ? { notTransferredCount: reportRaw.notTransferredCount }
        : {}),
    };
    if (incoming.journal.stageDir) {
      const stagedReport = join(incoming.journal.stageDir, "not-transferred.txt");
      if (existsSync(stagedReport)) {
        const destReportDir = moveReportDir(moveID);
        mkdirSync(destReportDir, { recursive: true, mode: 0o700 });
        const destReportPath = join(destReportDir, "not-transferred.txt");
        await copyFileStreaming(stagedReport, destReportPath, { mode: 0o600 });
        report.notTransferredPath = destReportPath;
      }
    }
    if (!report.notTransferredPath && typeof reportRaw.notTransferredPath === "string" && reportRaw.notTransferredPath.length > 0) {
      // Source path is only meaningful on the source; only use it if no staged copy exists.
      const srcReport = reportRaw.notTransferredPath;
      if (existsSync(srcReport) && report.notTransferredCount === 0) report.notTransferredPath = srcReport;
    }
    const self = deps.self();
    const notice = destinationNotice(
      fromName,
      fromId,
      self.name,
      self.id,
      at,
      by,
      incoming.targetSessionDir,
      report,
    );
    try {
      await postSyntheticNote(sessionID, notice.text, notice.metadata as unknown as Record<string, unknown>);
      const imp = incoming.journal.imported;
      if (imp) {
        imp.markPrev = marksFile.marks[sessionID] ?? null;
        imp.noteAdded = true;
      }
      marksFile.marks[sessionID] = { movedFrom: fromId, at };
      if (imp) imp.markSet = true;
      saveMarks();
      saveMoves();
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
    const rec = findMoveRecord(moveID);
    if (rec) {
      updateMove(rec, {
        step: "mark",
        progress: 75,
        phase: "recording transfer",
        transferredSummary: report.transferred,
        notTransferredSummary: report.notTransferred,
        ...(report.notTransferredPath ? { notTransferredPath: report.notTransferredPath } : {}),
        ...(incoming.olderCopies && incoming.olderCopies.length > 0 ? { olderCopies: incoming.olderCopies } : {}),
      });
    }
    return Response.json({
      ok: true,
      ...(incoming.olderCopies && incoming.olderCopies.length > 0 ? { olderCopies: incoming.olderCopies } : {}),
    });
  }

  async function handleDestContinue(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    if (isSupersededRecord(incoming)) {
      return Response.json(
        { error: `this move was superseded by newer move ${incoming.supersededBy}; it can no longer continue the chat` },
        { status: 409 },
      );
    }
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : incoming.sessionID;
    const instruction = typeof body.instruction === "string" && body.instruction.trim() !== "" ? body.instruction : AGENT_DEFAULT_PROMPT;
    try {
      await postContinuation(sessionID, instruction);
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
    const rec = findMoveRecord(moveID);
    if (rec) updateMove(rec, { step: "continue", progress: 90 });
    return Response.json({ ok: true });
  }

  async function handleDestFinish(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    releaseImportGates(moveID);
    const incoming = incomingMap[moveID];
    const rec = findMoveRecord(moveID);
    if (incoming && isSupersededRecord(incoming)) {
      finishSupersededCleanup(incoming, false, "finish ignored");
      return Response.json({ ok: true, superseded: true });
    }
    if (incoming) {
      if (needsImportRestore(incoming.journal.imported)) {
        const block = currentRestoreBlock(incoming, rec);
        if (rec) setRecordRestoreBlock(rec, block);
        return Response.json(
          {
            error: `cannot finish the move while a destination chat is still missing: ${importRestorePendingNote(incoming.journal.imported!)}`,
            restoreBlock: block,
          },
          { status: 409 },
        );
      }
      if (incoming.journal.stageDir) {
        rmSync(incoming.journal.stageDir, { recursive: true, force: true });
      }
      if (departures[incoming.sessionID]) {
        delete departures[incoming.sessionID];
        saveMoves();
      }
      if (incoming.journal.indexLock) {
        releaseIndexLock(incoming.journal.indexLock);
        incoming.journal.indexLock = undefined;
      }
      const pendingImport = needsImportRestore(incoming.journal.imported);
      delete incomingMap[moveID];
      if (!pendingImport) removeImportBackupDir(moveID);
      saveMoves();
    }
    if (rec) {
      updateMove(rec, { step: "done", progress: 100, error: undefined, reason: undefined, phase: "done" });
      delete rec.error;
      delete rec.reason;
      delete rec.restoreBlock;
      saveMoves();
    }
    return Response.json({ ok: true });
  }

  async function handleDestReclaimMark(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const movedTo = typeof body.movedTo === "string" ? body.movedTo : "";
    if (!/^ses/.test(sessionID) || !movedTo) return Response.json({ error: "sessionID and movedTo required" }, { status: 400 });
    const at = typeof body.at === "number" ? body.at : Date.now();
    marksFile.marks[sessionID] = { movedTo, at };
    saveMarks();
    return Response.json({ ok: true });
  }

  interface RecordedCreatedEntry {
    kind: "file" | "symlink" | "dir";
    path: string;
    sha256?: string;
    link?: string;
  }

  async function recordCreatedPaths(
    root: string,
    created: string[],
    manifestPath: string,
    sourceRoot = root,
  ): Promise<void> {
    const rootAbs = resolve(root);
    const sourceAbs = resolve(sourceRoot);
    const writer = await LineWriter.create(manifestPath);
    let count = 0;
    try {
      await writer.writeLine(JSON.stringify({ kind: "meta", root: rootAbs }));
      for (const abs of created) {
        const why = (abs === sourceAbs ? "" : abs.startsWith(sourceAbs + "/") ? abs.slice(sourceAbs.length + 1) : null);
        if (why === null || why === "") continue;
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          await writer.writeLine(JSON.stringify({ kind: "dir", path: why }));
          count++;
        } else if (st.isFile()) {
          await writer.writeLine(JSON.stringify({ kind: "file", path: why, sha256: await hashFile(abs) }));
          count++;
        } else if (st.isSymbolicLink()) {
          await writer.writeLine(JSON.stringify({ kind: "symlink", path: why, link: readlinkSync(abs) }));
          count++;
        }
      }
      await writer.writeLine(JSON.stringify({ kind: "end", count }));
    } finally {
      await writer.close();
    }
  }

  async function removeRecordedCreated(manifestPath: string, incoming?: IncomingRecord): Promise<void> {
    if (incoming && isSupersededRecord(incoming)) return;
    let root = "";
    let sawMeta = false;
    let sawEnd = false;
    let endCount = -1;
    let recordedCount = 0;
    let bad = false;
    let ended = false;
    const entries: RecordedCreatedEntry[] = [];
    for await (const line of readTextLines(manifestPath)) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        bad = true;
        continue;
      }
      if (ended) {
        bad = true;
        continue;
      }
      if (obj.kind === "meta" && typeof obj.root === "string") {
        if (sawMeta) bad = true;
        sawMeta = true;
        root = resolve(obj.root);
        continue;
      }
      if (obj.kind === "end") {
        sawEnd = true;
        ended = true;
        if (typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0) endCount = obj.count;
        else bad = true;
        continue;
      }
      if (typeof obj.path !== "string" || obj.path.length === 0) {
        bad = true;
        continue;
      }
      const rel = safeRelativePath(obj.path);
      if (!rel || rel !== obj.path) {
        bad = true;
        continue;
      }
      if (obj.kind === "file" && typeof obj.sha256 === "string") {
        entries.push({ kind: "file", path: rel, sha256: obj.sha256 });
        recordedCount++;
      } else if (obj.kind === "symlink" && typeof obj.link === "string") {
        entries.push({ kind: "symlink", path: rel, link: obj.link });
        recordedCount++;
      } else if (obj.kind === "dir") {
        entries.push({ kind: "dir", path: rel });
        recordedCount++;
      } else {
        bad = true;
      }
    }
    if (!sawMeta || !root || bad || !sawEnd || endCount !== recordedCount) return;
    // Files/symlinks first (content-checked), then empty directories deepest.
    for (const entry of entries) {
      if (entry.kind === "dir") continue;
      const abs = resolve(root, entry.path);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        const st = lstatSync(abs);
        if (entry.kind === "file") {
          if (!st.isFile() || !entry.sha256) continue;
          if ((await hashFile(abs)) !== entry.sha256) continue;
          unlinkSync(abs);
        } else {
          if (!st.isSymbolicLink() || readlinkSync(abs) !== (entry.link ?? "")) continue;
          unlinkSync(abs);
        }
      } catch {
        /* absent or unreadable */
      }
    }
    const dirs = entries
      .filter((e): e is RecordedCreatedEntry & { kind: "dir" } => e.kind === "dir")
      .sort((a, b) => b.path.split("/").length - a.path.split("/").length || b.path.localeCompare(a.path));
    for (const dir of dirs) {
      const abs = resolve(root, dir.path);
      if (!isInside(root, abs) || abs === root) continue;
      try {
        if (lstatSync(abs).isDirectory()) rmdirSync(abs);
      } catch {
        /* absent or non-empty */
      }
    }
  }
  /** True when a new checkout contains files this move did not create. */
  async function hasUnexpectedCheckoutFiles(
    root: string,
    sourceHead: string | undefined,
    workCommit: string | undefined,
    manifestPath: string | undefined,
    targetSessionDir: string,
  ): Promise<boolean> {
    const rootAbs = resolve(root);
    const expected = new Set<string>();
    const addTree = async (commit: string | undefined): Promise<void> => {
      if (!commit || !/^[0-9a-f]{40,64}$/i.test(commit)) return;
      const r = await gitRun(["ls-tree", "-r", "--name-only", "-z", commit], { cwd: rootAbs, allowFail: true });
      if (r.code !== 0) return;
      for (const rel of new TextDecoder().decode(r.stdout).split("\0")) {
        if (rel) expected.add(rel);
      }
    };
    await addTree(sourceHead);
    await addTree(workCommit);
    if (manifestPath && existsSync(manifestPath)) {
      for await (const line of readTextLines(manifestPath)) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.kind === "meta") continue;
          if (typeof obj.path === "string") expected.add(obj.path);
        } catch {
          /* ignore */
        }
      }
    }
    const relTarget = resolve(targetSessionDir).startsWith(rootAbs + "/")
      ? resolve(targetSessionDir).slice(rootAbs.length + 1)
      : "";
    if (relTarget) expected.add(relTarget);
    const expectedParents = new Set<string>();
    for (const rel of expected) {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) expectedParents.add(parts.slice(0, i).join("/"));
    }
    let unexpected = false;
    const visit = async (dir: string, relDir: string): Promise<void> => {
      if (unexpected) return;
      let list;
      try {
        list = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of list) {
        if (unexpected) return;
        if (isMoveTempName(ent.name)) continue;
        if (relDir === "" && ent.name === ".git") continue;
        const rel = relDir === "" ? ent.name : `${relDir}/${ent.name}`;
        const abs = join(dir, ent.name);
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory() && !st.isSymbolicLink()) {
          if (!expected.has(rel) && !expectedParents.has(rel)) {
            unexpected = true;
            return;
          }
          await visit(abs, rel);
        } else if (!expected.has(rel)) {
          unexpected = true;
          return;
        }
      }
    };
    await visit(rootAbs, "");
    return unexpected;
  }

  async function cleanupIncoming(
    incoming: IncomingRecord,
    error: string | undefined,
    updateRecord = true,
    lockHeld = false,
    reason?: MoveRecord["reason"],
  ): Promise<void> {
    if (isSupersededRecord(incoming)) {
      finishSupersededCleanup(incoming, false, error ? `cleanup: ${error}` : undefined, updateRecord);
      return;
    }
    if (incoming.plan.fileKind === "git" && !lockHeld) {
      const j0 = incoming.journal;
      const lockRepo =
        j0.reuse?.repoRoot ??
        j0.worktreeAttempt?.repoRoot ??
        j0.worktree?.repoRoot ??
        j0.createdRepo?.path ??
        incoming.plan.repoRoot ??
        "";
      if (lockRepo) {
        return await withRepoLock(lockRepo, undefined, () =>
          cleanupIncoming(incoming, error, updateRecord, true, reason),
        );
      }
    }
    const moveID = incoming.moveID;
    releaseImportGates(moveID);
    const impBefore = incoming.journal.imported;
    // Session rollback first (so restored backups don't get removed with files).
    const rb = await rollbackImported(incoming).catch((err) => (err instanceof Error ? err.message : String(err)));
    if (rb) console.error("[webui] move rollback sessions:", rb);
    const importRestorePending = needsImportRestore(incoming.journal.imported);
    const pendingImportNote = importRestorePending ? importRestorePendingNote(incoming.journal.imported!) : "";
    // Mark rollback (previous mark captured before rollback cleared the import journal).
    if (impBefore?.markSet) {
      if (impBefore.markPrev) marksFile.marks[incoming.sessionID] = impBefore.markPrev;
      else delete marksFile.marks[incoming.sessionID];
      saveMarks();
    }
    const j = incoming.journal;
    let leftAtPath: string | undefined;
    if (incoming.plan.fileKind === "non-git" && j.createdRootTemp) {
      removeRecordedTempDir(moveID, j.createdRootTemp);
      j.createdRootTemp = undefined;
    }
    if (incoming.plan.fileKind === "non-git" && j.createdRoot) {
      if (existsSync(j.createdRoot)) makeTreeDirsWritable(j.createdRoot);
      if (j.createdManifestPath && existsSync(j.createdManifestPath)) {
        await removeRecordedCreated(j.createdManifestPath, incoming).catch(() => undefined);
      }
      try {
        // Only removes the directory when it is now empty (user files stay).
        rmdirSync(j.createdRoot);
      } catch {
        /* non-empty or already gone */
      }
      if (existsSync(j.createdRoot)) leftAtPath = j.createdRoot;
    }
    if (incoming.plan.fileKind === "git") {
      const leftNote = rollbackReuse(j, incoming);
      if (leftNote) {
        leftAtPath = incoming.plan.repoRoot;
        error = error ? `${error}; ${leftNote}` : leftNote;
      }
      if (j.tempRef) {
        await deleteTempRef(j.tempRef.repoRoot, j.tempRef.ref).catch(() => undefined);
        j.tempRef = undefined;
      }
      if (j.worktreeAttempt || j.worktree) {
        const attempt = j.worktreeAttempt;
        const repoRoot = attempt?.repoRoot ?? j.worktree?.repoRoot ?? incoming.plan.repoRoot ?? "";
        const wtPath = attempt?.path ?? j.worktree?.path ?? "";
        const ownershipProblem = attempt && wtPath ? worktreeRepoForeignState(attempt, repoRoot, wtPath) : wtPath ? "repository ownership was not recorded" : null;
        const leaveWorktree =
          !!ownershipProblem ||
          !wtPath ||
          (await hasUnexpectedCheckoutFiles(
            wtPath,
            attempt?.sourceHead ?? incoming.plan.sourceHead ?? undefined,
            attempt?.workCommit,
            j.createdManifestPath,
            incoming.plan.targetSessionDir,
          ).catch(() => true));
        if (leaveWorktree && wtPath) {
          leftAtPath = wtPath;
          if (ownershipProblem) {
            const note = `worktree at ${wtPath} left (${ownershipProblem})`;
            error = error ? `${error}; ${note}` : note;
          }
        }
        if (wtPath && !leaveWorktree) {
          if (existsSync(wtPath)) makeTreeDirsWritable(wtPath);
          if (repoRoot) {
            await gitRun(["worktree", "remove", "--force", wtPath], { cwd: repoRoot, allowFail: true }).catch(() => undefined);
          }
          try {
            rmSync(wtPath, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
        if (repoRoot && !leaveWorktree) {
          await gitRun(["worktree", "prune"], { cwd: repoRoot, allowFail: true }).catch(() => undefined);
          if (attempt?.branchCreated && attempt.branch && attempt.sourceHead) {
            // Delete only the ref this worktree created and only at its expected value.
            await gitRun(
              ["update-ref", "-d", `refs/heads/${attempt.branch}`, attempt.sourceHead],
              { cwd: repoRoot, allowFail: true },
            ).catch(() => undefined);
          }
        }
      }
      if (j.createdRepo) {
        const root = j.createdRepo.path;
        const repoProblem = createdRepoForeignState(j.createdRepo, incoming);
        const leaveRepo =
          !!repoProblem ||
          (await hasUnexpectedCheckoutFiles(
            root,
            j.createdRepo.sourceHead,
            j.createdRepo.workCommit,
            j.createdManifestPath,
            incoming.plan.targetSessionDir,
          ).catch(() => true));
        if (repoProblem) {
          const note = `repository at ${root} left (${repoProblem})`;
          error = error ? `${error}; ${note}` : note;
        }
        if (!leaveRepo) {
          makeTreeDirsWritable(root);
          if (j.createdRepo.preexistedEmpty) {
            try {
              for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true, force: true });
            } catch {
              /* ignore */
            }
          } else {
            try {
              rmSync(root, { recursive: true, force: true });
            } catch {
              /* ignore */
            }
          }
        } else {
          leftAtPath = root;
        }
      }
      if (j.createdManifestPath && existsSync(j.createdManifestPath)) {
        await removeRecordedCreated(j.createdManifestPath, incoming).catch(() => undefined);
      }
      if (j.createdPathsFile && existsSync(j.createdPathsFile)) {
        try {
          const created: string[] = [];
          for await (const line of readTextLines(j.createdPathsFile)) created.push(line);
          removeCreated(created);
        } catch {
          /* best effort */
        }
      }
      if (j.createdPaths.length > 0) {
        removeCreated(j.createdPaths);
      }
    }
    if (j.stageDir) {
      if (stagingHoldsNeededImportBackup(incoming)) {
        const recStage = findMoveRecord(moveID);
        if (recStage) appendRecordNote(recStage, `staging folder left at ${j.stageDir} (holds a backup for a missing chat)`);
      } else {
        try {
          rmSync(j.stageDir, { recursive: true, force: true });
          const recStage = findMoveRecord(moveID);
          if (recStage) delete recStage.stagingDir;
        } catch {
          /* ignore */
        }
      }
    }
    if (Array.isArray(j.tempFiles)) {
      for (const p of j.tempFiles) removeRecordedTemp(moveID, p);
      j.tempFiles = [];
    }
    if (j.indexLock) {
      releaseIndexLock(j.indexLock);
      j.indexLock = undefined;
    }
    if (!importRestorePending) delete incomingMap[moveID];
    saveMoves();
    if (updateRecord) {
      const rec = findMoveRecord(moveID);
      if (rec && rec.step !== "done") {
        const cancelled = error?.includes("cancel") === true;
        const failureReason: MoveRecord["reason"] | undefined = cancelled
          ? undefined
          : reason ?? (error ? (isMoveRefusalMessage(error) ? "refused" : "error") : "error");
        const failError = importRestorePending && rb ? (error ? `${error}; ${rb}` : rb) : error;
        const notesBefore = rec.error;
        if (!importRestorePending && rec.restoreBlock) delete rec.restoreBlock;
        updateMove(rec, {
          step: cancelled ? "cancelled" : "failed",
          ...(failError ? { error: failError } : {}),
          ...(failureReason ? { reason: failureReason } : {}),
          ...(leftAtPath ? { leftAt: leftAtPath } : {}),
        });
        if (importRestorePending && pendingImportNote) {
          appendRecordNote(rec, pendingImportNote);
        }
        if (notesBefore && rec.error !== notesBefore) {
          const current = rec.error ?? "";
          for (const segment of notesBefore.split("; ")) {
            if (segment && !current.includes(segment)) appendRecordNote(rec, segment);
          }
        }
        if (importRestorePending && pendingImportNote) saveMoves();
        else if (notesBefore && rec.error !== notesBefore) saveMoves();
      }
    }
  }

  async function handleDestCleanup(req: Request, preBody?: Record<string, unknown>): Promise<Response> {
    const body = preBody ?? (await readJsonBody(req));
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ ok: true, removed: false });
    const error = typeof body.error === "string" ? body.error : "move failed";
    const rawReason = body.reason;
    const reason: MoveRecord["reason"] | undefined =
      rawReason === "interrupted" || rawReason === "refused" || rawReason === "error" ? rawReason : undefined;
    await cleanupIncoming(incoming, error, true, false, reason);
    return Response.json({ ok: true, removed: incomingMap[moveID] === undefined });
  }

  // ---- Request helpers ----------------------------------------------------

  async function readJsonBody(req: Request, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
    const read = await readBodyLimited(req, maxBytes);
    if (!read.ok) {
      throw new MoveHttpError(read.tooLarge ? 413 : 400, read.tooLarge ? "request body too large" : "invalid request body");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(read.text);
    } catch {
      throw new MoveHttpError(400, "invalid JSON body");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new MoveHttpError(400, "JSON object body required");
    return raw as Record<string, unknown>;
  }

  function errorResponse(err: unknown): Response {
    if (err instanceof MoveHttpError) {
      return Response.json({ error: err.message, ...(err.extra ?? {}) }, { status: err.status });
    }
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }

  // ---- Agent public routes (loopback + bearer token) ----------------------

  function tokenEquals(a: string, b: string): boolean {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
  }

  function checkAgentAuth(
    req: Request,
    srv: { requestIP(req: Request): { address: string } | null },
  ): Response | null {
    const addr = srv.requestIP(req)?.address ?? "";
    if (!addr || !isLoopbackHost(addr)) {
      return Response.json({ error: "agent endpoints are loopback-only" }, { status: 403 });
    }
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token || !tokenEquals(token, agentToken)) {
      return Response.json({ error: "invalid agent token" }, { status: 403 });
    }
    return null;
  }

  async function handlePublicRoute(
    req: Request,
    url: URL,
    srv: { requestIP(req: Request): { address: string } | null },
  ): Promise<Response | null> {
    const path = url.pathname;
    if (!path.startsWith("/api/webui/move/agent/")) return null;
    const denied = checkAgentAuth(req, srv);
    if (denied) return denied;
    try {
      if (path === "/api/webui/move/agent/machines") {
        if (req.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
        const self = deps.self();
        const list = deps.machineList();
        const lines = [`self: ${self.name} (${self.id}) home=${self.home}`];
        for (const m of list.machines) {
          lines.push(
            `- ${String(m.id)}  ${String(m.name)}  online=${m.online === true}  encrypted=${m.encrypted === true}` +
              `${m.via ? `  via=${String(m.via)}` : ""}  home=${String(m.home ?? "?")}  version=${String(m.version ?? "?")}`,
          );
        }
        return Response.json({ output: lines.join("\n"), self, machines: list.machines });
      }
      if (path === "/api/webui/move/agent/session-move") {
        if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        const body = await readJsonBody(req);
        const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
        const to = typeof body.to === "string" ? body.to : "";
        const instruction = typeof body.instruction === "string" ? body.instruction : undefined;
        const limits = parseMoveLimits(body.limits);
        const res = await startMove({
          sessionID,
          to,
          instruction,
          by: "agent",
          continue: true,
          ...(limits ? { limits } : {}),
        });
        const rec = findMoveRecord(res.moveID);
        return Response.json({
          output:
            `Move ${res.moveID} scheduled for session ${sessionID} to ${rec?.toName ?? to} (machine ${to}); ` +
            "it will begin after this turn ends. The user sees a move notice and both transcripts record that the agent moved this session.",
          moveID: res.moveID,
        });
      }
      if (path === "/api/webui/move/agent/get-files") {
        if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        const body = await readJsonBody(req);
        const out = await peerFiles.agentGetFiles(body);
        return Response.json(out);
      }
      return Response.json({ error: "unknown agent operation" }, { status: 404 });
    } catch (err) {
      return errorResponse(err);
    }
  }

  async function handlePeerBringBack(req: Request, peer?: PeerIdentity): Promise<Response> {
    if (!peer) {
      return Response.json({ error: "bring-back is only available over a paired machine link" }, { status: 403 });
    }
    const body = await readJsonBody(req);
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const to = typeof body.to === "string" ? body.to : "";
    if (!/^ses/.test(sessionID)) {
      return Response.json({ error: "sessionID required" }, { status: 400 });
    }
    if (to !== peer.id) {
      return Response.json({ error: "bring-back destination must be the asking machine" }, { status: 403 });
    }
    const mark = marksFile.marks[sessionID];
    if (mark?.movedFrom !== peer.id) {
      return Response.json({ error: "session was not moved from the asking machine" }, { status: 409 });
    }
    const running = [...activeMoves.values()].find((a) => a.record.sessionID === sessionID);
    if (running) {
      return Response.json(
        { error: "a move for this session is already in progress", moveID: running.record.moveID },
        { status: 409 },
      );
    }
    const res = await startMove({ sessionID, to, continue: false, by: "user" });
    const waiting = await isSessionActive(sessionID);
    return Response.json({ ok: true, moveID: res.moveID, waiting });
  }

  // ---- Authed routes (browser + paired-link internal protocol) ------------

  async function handleAuthedRoute(
    req: Request,
    url: URL,
    _srv: unknown,
    opts: MoveAuthedOpts,
  ): Promise<Response | null> {
    const path = url.pathname;
    const method = req.method.toUpperCase();
    const requestPeer: PeerIdentity | undefined = opts?.peer;
    const isPeerRoute =
      path.startsWith("/api/webui/move/dest/") || path.startsWith("/api/webui/move/peer/");
    if (isPeerRoute && (!requestPeer || typeof requestPeer.id !== "string" || requestPeer.id.length === 0)) {
      return Response.json({ error: "peer identity is required" }, { status: 403 });
    }
    const peer = requestPeer as PeerIdentity;
    const requireBodyPeer = (actual: unknown, field: string): Response | null => {
      if (typeof actual !== "string" || actual.length === 0) {
        return Response.json({ error: `${field} is required` }, { status: 400 });
      }
      if (actual !== peer.id) {
        return Response.json({ error: `${field} does not match the authenticated peer` }, { status: 403 });
      }
      return null;
    };

    // Block every non-read session route on a session marked as moved away.
    // Reading (GET/HEAD) stays allowed; view/wait are read-like markers and
    // DELETE of the stale source copy is needed by import/cleanup flows.
    const sessionRoute = /^(\/api\/(session|experimental\/session))\/([^/]+)(\/.*)?$/.exec(path);
    const internalMoveCall = req.headers.get("x-webui-move-internal") === internalHeaderToken;
    if (sessionRoute && method !== "GET" && method !== "HEAD" && !internalMoveCall) {
      const kind = sessionRoute[2]!;
      const rawId = sessionRoute[3]!;
      let sid: string;
      try {
        sid = decodeURIComponent(rawId);
      } catch {
        sid = rawId;
      }
      const tail = sessionRoute[4] ?? "";
      const replacing = importGates.get(sid);
      if (replacing) {
        const readLike =
          (kind === "session" && method === "POST" && tail === "/view") ||
          (kind === "experimental/session" && method === "POST" && tail === "/wait");
        if (!readLike) {
          return Response.json(
            {
              error: `this chat is being replaced by a move from ${replacing.fromName}; changes are refused until the move finishes — try again in a moment`,
              replacing: true,
            },
            { status: 409 },
          );
        }
      }
      const mark = marksFile.marks[sid];
      if (mark?.movedTo) {
        const allowed =
          (kind === "session" && method === "DELETE" && tail === "") ||
          (kind === "session" && method === "POST" && tail === "/view") ||
          (kind === "experimental/session" && method === "POST" && tail === "/wait");
        if (!allowed) {
          return Response.json(
            {
              error: `session was moved to ${mark.movedTo}; reclaim it here to continue locally`,
              movedTo: mark.movedTo,
            },
            { status: 409 },
          );
        }
      }
    }

    try {
      // Browser // public API under /api/webui/machines/...
      if (path === "/api/webui/machines/move") {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        const body = await readJsonBody(req);
        const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
        const to = typeof body.to === "string" ? body.to : "";
        const by = body.by === "agent" ? "agent" : "user";
        const cont = body.continue === true;
        const instruction = typeof body.instruction === "string" ? body.instruction : undefined;
        const limits = parseMoveLimits(body.limits);
        const res = await startMove({
          sessionID,
          to,
          continue: cont,
          instruction,
          by,
          ...(limits ? { limits } : {}),
        });
        return Response.json(res);
      }
      if (path === "/api/webui/machines/moves") {
        if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
        retireStaleWaiting();
        const moves = movesFile.moves
          .slice()
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 50)
          .map((m) => ({
            moveID: m.moveID,
            sessionID: m.sessionID,
            from: m.from,
            to: m.to,
            fromName: m.fromName,
            toName: m.toName,
            step: m.step,
            progress: m.progress,
            ...(m.error ? { error: m.error } : {}),
            ...(m.reason ? { reason: m.reason } : {}),
            by: m.by,
            continue: m.continue,
            ...(m.instruction !== undefined ? { instruction: m.instruction } : {}),
            ...(m.limits ? { limits: m.limits } : {}),
            startedAt: m.startedAt,
            updatedAt: m.updatedAt,
            cancelable: isCancelable(m),
            ...(m.role ? { role: m.role } : {}),
            ...(m.backupPath ? { backupPath: m.backupPath } : {}),
            ...(m.bytesDone !== undefined ? { bytesDone: m.bytesDone } : {}),
            ...(m.bytesTotal !== undefined ? { bytesTotal: m.bytesTotal } : {}),
            ...(m.phase !== undefined ? { phase: m.phase } : {}),
            ...(m.notTransferredPath ? { notTransferredPath: m.notTransferredPath } : {}),
            ...(m.notTransferredSummary ? { notTransferredSummary: m.notTransferredSummary } : {}),
            ...(m.transferredSummary ? { transferredSummary: m.transferredSummary } : {}),
            ...(m.olderCopies && m.olderCopies.length > 0 ? { olderCopies: m.olderCopies } : {}),
            ...(m.leftAt ? { leftAt: m.leftAt } : {}),
            ...(m.unfinishedCopy ? { unfinishedCopy: true } : {}),
            ...(m.restoreBlock ? { restoreBlock: m.restoreBlock } : {}),
          }));
        return Response.json({ moves });
      }
      const cancelMatch = /^\/api\/webui\/machines\/moves\/([^/]+)\/cancel$/.exec(path);
      if (cancelMatch) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        let moveID: string;
        try {
          moveID = decodeURIComponent(cancelMatch[1]!);
        } catch {
          return Response.json({ error: "invalid move id" }, { status: 400 });
        }
        const active = activeMoves.get(moveID);
        if (!active) {
          const rec = findMoveRecord(moveID);
          if (!rec) return Response.json({ error: "unknown move" }, { status: 404 });
          return Response.json({ error: "move can no longer be cancelled" }, { status: 409 });
        }
        if (active.record.importStarted || !["waiting", "preflight", "files", "session"].includes(active.record.step)) {
          return Response.json({ error: "move can no longer be cancelled (import already began)" }, { status: 409 });
        }
        active.cancelRequested = true;
        active.abort.abort();
        return Response.json({ ok: true, canceling: true, moveID });
      }
      const restoreRetryMatch = /^\/api\/webui\/machines\/moves\/([^/]+)\/retry-restore$/.exec(path);
      if (restoreRetryMatch) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        if (opts?.trusted || opts?.peer || req.headers.get("authorization")) {
          return Response.json(
            { error: "this restore action is only available in the logged-in browser on the machine that has the backup" },
            { status: 403 },
          );
        }
        let moveID: string;
        try {
          moveID = decodeURIComponent(restoreRetryMatch[1]!);
        } catch {
          return Response.json({ error: "invalid move id" }, { status: 400 });
        }
        const incoming = incomingMap[moveID];
        if (!incoming || !needsImportRestore(incoming.journal.imported)) {
          return Response.json({ error: "no restore is pending for this move" }, { status: 409 });
        }
        const rb = await rollbackImported(incoming);
        const rec = findMoveRecord(moveID);
        if (needsImportRestore(incoming.journal.imported)) {
          const block = currentRestoreBlock(incoming, rec);
          if (rec) setRecordRestoreBlock(rec, block);
          return Response.json(
            {
              error: `could not put the older copy back on ${block.machineName}: ${restoreReasonText(block.reason)}${rb ? ` (${rb})` : ""}; backup at ${block.backupPath}`,
              restoreBlock: block,
            },
            { status: 409 },
          );
        }
        if (rec) {
          appendRecordNote(rec, "older copy restored from backup after Try again");
          delete rec.restoreBlock;
          rec.updatedAt = Date.now();
          saveMoves();
          emitMove(rec);
        }
        return Response.json({ ok: true });
      }
      const continueWithoutMatch = /^\/api\/webui\/machines\/moves\/([^/]+)\/continue-without-it$/.exec(path);
      if (continueWithoutMatch) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        if (opts?.trusted || opts?.peer || req.headers.get("authorization")) {
          return Response.json(
            { error: "this restore action is only available in the logged-in browser on the machine that has the backup" },
            { status: 403 },
          );
        }
        let moveID: string;
        try {
          moveID = decodeURIComponent(continueWithoutMatch[1]!);
        } catch {
          return Response.json({ error: "invalid move id" }, { status: 400 });
        }
        const incoming = incomingMap[moveID];
        if (!incoming || !needsImportRestore(incoming.journal.imported)) {
          return Response.json({ error: "no restore is pending for this move" }, { status: 409 });
        }
        const body = await readJsonBody(req);
        const imp = incoming.journal.imported!;
        const backupPaths = (imp.backups ?? []).map((b) => b.path).filter((p) => typeof p === "string" && p.length > 0);
        const backupPath = backupPaths[0] ?? "";
        const importDir = importBackupDir(moveID);
        const keptRoot = join(moveBackupsRoot(), "kept");
        const keptDir = join(keptRoot, moveID);
        const relBackup = backupPath && isInside(resolve(importDir), resolve(backupPath))
          ? resolve(backupPath).slice(resolve(importDir).length + 1)
          : "";
        const keptBackupPath = relBackup ? join(keptDir, relBackup) : backupPath;
        const warning = `The older copy stays as a file at ${backupPath}. It will no longer be restored by itself.`;
        if (body.confirm !== true) {
          return Response.json({
            ok: false,
            needsConfirm: true,
            warning,
            backupPath,
            keptPath: keptDir,
            keptBackupPath,
          });
        }
        try {
          mkdirSync(keptRoot, { recursive: true, mode: 0o700 });
          chmodSync(keptRoot, 0o700);
          const importExists = existsSync(importDir);
          const keptExists = existsSync(keptDir);
          if (importExists && keptExists) {
            return Response.json(
              { error: `kept folder already exists at ${keptDir}; nothing moved` },
              { status: 409 },
            );
          }
          if (importExists) {
            const st = lstatSync(importDir);
            if (!st.isDirectory() || st.isSymbolicLink()) {
              return Response.json({ error: `backup folder at ${importDir} is not a folder; nothing moved` }, { status: 409 });
            }
            renameSync(importDir, keptDir);
            chmodSync(keptDir, 0o700);
            try {
              rmdirSync(dirname(importDir));
            } catch {
              /* parent still holds other files or is absent */
            }
          } else if (!keptExists) {
            mkdirSync(keptDir, { recursive: true, mode: 0o700 });
            chmodSync(keptDir, 0o700);
          }
        } catch (err) {
          return Response.json(
            { error: `could not keep the backup folder: ${err instanceof Error ? err.message : String(err)}` },
            { status: 500 },
          );
        }
        // Clear the import journal entry so the chat is free for moves again.
        delete incoming.journal.imported;
        saveMoves();
        const rec = findMoveRecord(moveID);
        if (rec) {
          appendRecordNote(rec, `continued without the older copy; backup folder kept at ${keptDir}`);
          delete rec.restoreBlock;
          rec.updatedAt = Date.now();
          saveMoves();
          emitMove(rec);
        }
        return Response.json({
          ok: true,
          keptPath: keptDir,
          ...(backupPath ? { backupPath: keptBackupPath } : {}),
        });
      }
      if (path === "/api/webui/machines/moved") {
        if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
        return Response.json({ moved: marksFile.marks });
      }
      const reclaimMatch = /^\/api\/webui\/machines\/moved\/([^/]+)\/reclaim$/.exec(path);
      if (reclaimMatch) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        let sid: string;
        try {
          sid = decodeURIComponent(reclaimMatch[1]!);
        } catch {
          return Response.json({ error: "invalid session id" }, { status: 400 });
        }
        const mark = marksFile.marks[sid];
        if (!mark?.movedTo) return Response.json({ error: "session is not marked as moved away" }, { status: 400 });
        const destId = mark.movedTo;
        const self = deps.self();
        let bringBack = false;
        const rawBody = await req.text().catch(() => "");
        if (rawBody.trim() !== "") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            return Response.json({ error: "invalid JSON body" }, { status: 400 });
          }
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            bringBack = (parsed as Record<string, unknown>).bringBack === true;
          }
        }
        if (bringBack) {
          const dest = deps.machineList().machines.find((m) => m.id === destId);
          if (!dest) {
            const unpairedName = deps.unpairedMachineName?.(destId)?.trim();
            if (unpairedName) {
              return Response.json(
                { error: `${unpairedName} is no longer connected to this machine. Pair it again to bring the chat back.` },
                { status: 409 },
              );
            }
          }
          const destName = dest && typeof dest.name === "string" ? dest.name : destId;
          if (!dest || dest.online !== true) {
            return Response.json(
              { error: `${destName} is offline; cannot bring back the new work. Use the old copy here instead.` },
              { status: 503 },
            );
          }
          const r = await peerJson(null, destId, "/api/webui/move/peer/bring-back", { sessionID: sid, to: self.id });
          if (!r.ok) {
            if (r.status === 404 || r.status === 405 || r.status === 501) {
              return Response.json(
                { error: `${destName} has an older version and cannot bring the new work back. Update it there, or use the old copy here.` },
                { status: 502 },
              );
            }
            const status = r.status >= 400 && r.status < 500 ? r.status : 502;
            return Response.json(
              {
                error: `could not bring the session back from ${destName}: ${r.error}`,
                ...(typeof r.body.moveID === "string" ? { moveID: r.body.moveID } : {}),
              },
              { status },
            );
          }
          const moveID = typeof r.body.moveID === "string" ? r.body.moveID : "";
          if (!moveID) {
            return Response.json(
              { error: `could not bring the session back from ${destName}: no move was started` },
              { status: 502 },
            );
          }
          return Response.json({
            ok: true,
            bringBack: true,
            moveID,
            movedTo: destId,
            ...(r.body.waiting === true ? { waiting: true } : {}),
          });
        }
        const at = Date.now();
        delete marksFile.marks[sid];
        saveMarks();
        let destinationUpdated = false;
        try {
          const r = await peerJson(null, destId, "/api/webui/move/dest/reclaim-mark", {
            sessionID: sid,
            movedTo: self.id,
            at,
          });
          destinationUpdated = r.ok;
        } catch {
          destinationUpdated = false;
        }
        return Response.json({ ok: true, reclaimed: true, movedTo: destId, destinationUpdated });
      }

      // Destination protocol (only reachable over an authenticated peer link).
      if (path.startsWith("/api/webui/move/dest/")) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        if (path === "/api/webui/move/dest/preflight") {
          const body = await readJsonBody(req);
          const from = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : null;
          const bad = requireBodyPeer(from?.id, "from.id");
          if (bad) return bad;
          return await handleDestPreflight(req, body);
        }
        if (path === "/api/webui/move/dest/plan") {
          const body = await readJsonBody(req);
          const from = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : null;
          const bad = requireBodyPeer(from?.id, "from.id");
          if (bad) return bad;
          return await handleDestPlan(req, body);
        }
        if (path === "/api/webui/move/dest/stage") {
          const moveID = url.searchParams.get("moveID") ?? "";
          const incoming = incomingMap[moveID];
          if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
          if (incoming.fromId !== peer.id) return Response.json({ error: "move belongs to another peer" }, { status: 403 });
          return await handleDestStage(req, url);
        }
        if (path === "/api/webui/move/dest/reclaim-mark") {
          const body = await readJsonBody(req);
          const bad = requireBodyPeer(body.movedTo, "movedTo");
          if (bad) return bad;
          return await handleDestReclaimMark(req, body);
        }
        const body = await readJsonBody(req);
        const moveID = typeof body.moveID === "string" ? body.moveID : "";
        if (path === "/api/webui/move/dest/cleanup") {
          const incoming = incomingMap[moveID];
          if (incoming) {
            if (incoming.fromId !== peer.id) return Response.json({ error: "move belongs to another peer" }, { status: 403 });
            if (typeof body.fromId === "string" && body.fromId.length > 0 && body.fromId !== peer.id) {
              return Response.json({ error: "fromId does not match the authenticated peer" }, { status: 403 });
            }
          }
          // Idempotent even when the move never reached plan/preflight.
          return await handleDestCleanup(req, body);
        }
        const incoming = incomingMap[moveID];
        if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
        if (incoming.fromId !== peer.id) return Response.json({ error: "move belongs to another peer" }, { status: 403 });
        if (typeof body.fromId === "string" && body.fromId.length > 0 && body.fromId !== peer.id) {
          return Response.json({ error: "fromId does not match the authenticated peer" }, { status: 403 });
        }
        if (path === "/api/webui/move/dest/apply-files") return await handleDestApplyFiles(req, body);
        if (path === "/api/webui/move/dest/import-session") return await handleDestImport(req, body);
        if (path === "/api/webui/move/dest/mark") return await handleDestMark(req, body);
        if (path === "/api/webui/move/dest/continue") return await handleDestContinue(req, body);
        if (path === "/api/webui/move/dest/finish") return await handleDestFinish(req, body);
        return Response.json({ error: "unknown move route" }, { status: 404 });
      }

      // Source file collection for machine_get_files.
      if (path === "/api/webui/move/peer/files-info" && method === "POST") {
        return await peerFiles.handlePeerFilesInfo(await readJsonBody(req), peer);
      }
      if (path === "/api/webui/move/peer/files-archive" && method === "POST") {
        return await peerFiles.handlePeerFilesArchive(await readJsonBody(req), peer);
      }
      if (path === "/api/webui/move/peer/bring-back" && method === "POST") return await handlePeerBringBack(req, peer);
    } catch (err) {
      return errorResponse(err);
    }
    return null;
  }

  // Finish any reuse interrupted by a proxy crash before the server starts
  // answering requests, and prune backups older than the 7-day retention.
  const bootPendingImportRestores = recoverInterruptedReuseAtBoot();
  // Remove exact-named leftover source temp folders and stale staging dirs
  // (owned by a move in our state or older than 24 h; never active ones).
  sweepBootLeftovers();
  if (bootPendingImportRestores.length > 0) {
    void retryPendingImportRestoresAtBoot(bootPendingImportRestores);
  }

  return { handlePublicRoute, handleAuthedRoute };
}

