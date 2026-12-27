/**
 * Moving work between paired machines: files (git-aware), session transcript
 * with subagent children, durable marks, notes, continue prompt, and the
 * local agent bridge used by the managed engine plugin.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isLoopbackHost, readBodyLimited } from "./transport";
import { PROTOCOL_VERSION } from "./constants";
import {
  MAX_NONGIT_BYTES,
  SKIP_DIRS,
  estimateDirectoryBytes,
  estimateGitExtraBytes,
  extractTarSafely,
  isInside,
  pathExists,
  removeCreated,
  safeRelativePath,
  walkDirectoryForArchive,
  writeTarFile,
} from "./moveFiles";
import { MoveCancelledError, MoveHttpError } from "./moveErrors";
import { createPeerFiles, type PeerFilesApi } from "./movePeer";
import {
  destinationNoteText,
  sourceNoteText,
  type TransferReport,
} from "./moveNotes";
import {
  applyPatchToWorktree,
  buildGitSnapshot,
  chooseNewBranchName,
  chooseWorktreePath,
  checkoutMatchesDeparture,
  collectIgnoredFiles,
  deleteTempRef,
  fetchBundleToTempRef,
  fingerprintCheckout,
  generateUncommittedPatch,
  gitHeadExists,
  gitIndexPath,
  gitIsAncestor,
  gitObjectExists,
  gitRepoRoot,
  gitRun,
  initRepoFromBundle,
  inspectBranchRef,
  inspectDestinationRepo,
  inspectSourceGit,
  listKnownProjectDirs,
  homeRelativePath,
  type GitSourceInfo,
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
} from "./moveState";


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
  machineEncrypted: (machineId: string) => boolean;
  localRequest: (path: string, init?: RequestInit) => Promise<Response>;
  peerFetch: (machineId: string, path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
}

interface Journal {
  stageDir?: string;
  stagedFiles: string[];
  createdRoot?: string;
  createdRepo?: { path: string; preexistedEmpty: boolean };
  tempRef?: { repoRoot: string; ref: string };
  ff?: { repoRoot: string; originalHead: string; originalBranch: string | null; addedPaths: string[] };
  reuse?: {
    repoRoot: string;
    backupTar: string;
    backupIndex: string | null;
    indexExisted: boolean;
    depHead: string;
    depBranch: string | null;
    branchChange?: { branch: string; existed: boolean; oldHead: string | null };
  };
  worktreeAttempt?: {
    repoRoot: string;
    path: string;
    branch: string | null;
    branchCreated: boolean;
    branchOldHead: string | null;
  };
  worktree?: { repoRoot: string; path: string };
  branchUpdated?: { repoRoot: string; branch: string; oldHead: string };
  createdPaths: string[];
  imported?: {
    order: string[];
    createdIds: string[];
    replacedIds: string[];
    backups: Array<{ id: string; path: string; location: string | null }>;
    markPrev: MoveMark | null;
    markSet: boolean;
    noteAdded: boolean;
  };
}

interface IncomingPlan {
  fileKind: "none" | "non-git" | "git";
  gitMode?: "ff" | "worktree" | "create" | "reuse";
  repoRoot?: string;
  worktreePath?: string | null;
  branchName?: string | null;
  branchAction?: string | null;
  sourceBranch?: string | null;
  sourceHead?: string | null;
  sessionRelInRepo?: string;
  targetSessionDir: string;
  targetRepoRoot?: string;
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
}

interface ActiveMove {
  record: MoveRecord;
  abort: AbortController;
  cancelRequested: boolean;
  plan?: IncomingPlan;
  report?: TransferReport;
  tempDir?: string | null;
  finished?: boolean;
}

const AGENT_DEFAULT_PROMPT = "Briefly say what was in flight, then continue.";
const MOVE_ID_RE = /^mov_[A-Za-z0-9_-]{8,64}$/;

export interface MovesManager {
  handlePublicRoute: (req: Request, url: URL, srv: { requestIP(req: Request): { address: string } | null }) => Promise<Response | null>;
  handleAuthedRoute: (req: Request, url: URL, srv: unknown, trusted: boolean) => Promise<Response | null>;
}

export function createMoves(deps: MoveDeps): MovesManager {
  const movesFile: MovesFile = loadMovesFile(movesFilePath(deps.sandbox, deps.port));
  if (!movesFile.departures) movesFile.departures = {};
  const departures: Record<string, DepartureRecord> = movesFile.departures;
  const marksFile: MarksFile = loadMarksFile(marksFilePath(deps.sandbox, deps.port));
  const incomingMap = movesFile.incoming as Record<string, IncomingRecord>;
  const activeMoves = new Map<string, ActiveMove>();

  // Rotate a per-boot agent bearer token in a 0600 state file.
  const agentToken = randomBytes(32).toString("base64url");
  // Per-boot secret so only the move manager's own local engine calls bypass
  // the moved-away session route guard.
  const internalHeaderToken = randomBytes(32).toString("base64url");
  writeJsonAtomic(moveAgentFilePath(), { url: `http://127.0.0.1:${deps.port}`, token: agentToken });

  const peerFiles: PeerFilesApi = createPeerFiles({
    self: deps.self,
    machineList: deps.machineList,
    machineEncrypted: deps.machineEncrypted,
    peerFetch: deps.peerFetch,
    sessionDirectory: (sessionID) => sessionDirectory(sessionID),
  });

  function saveMoves(): void {
    movesFile.incoming = incomingMap;
    movesFile.departures = departures;
    writeJsonAtomic(movesFilePath(deps.sandbox, deps.port), movesFile);
  }

  function saveMarks(): void {
    writeJsonAtomic(marksFilePath(deps.sandbox, deps.port), marksFile);
  }

  // Any moves left mid-flight by a restart cannot resume.
  for (const rec of movesFile.moves) {
    if (["waiting", "preflight", "files", "session", "mark", "continue"].includes(rec.step)) {
      rec.step = "failed";
      rec.error = rec.error ?? "interrupted by proxy restart";
      rec.updatedAt = Date.now();
    }
  }
  saveMoves();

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

  // ---- Local engine helpers -------------------------------------------------

  async function engineRequest(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("x-webui-move-internal", internalHeaderToken);
    return deps.localRequest(path, { ...init, headers });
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

  async function postSyntheticNote(sessionID: string, text: string): Promise<void> {
    const res = await engineJson(
      `/api/session/${encodeURIComponent(sessionID)}/synthetic`,
      jsonRequestInit("POST", { text, resume: false }),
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

  async function exportSessionTree(rootID: string): Promise<Array<{ data: { info: Record<string, unknown>; messages: unknown[] } }>> {
    const ordered: Array<{ data: { info: Record<string, unknown>; messages: unknown[] } }> = [];
    const seen = new Set<string>();
    const queue: string[] = [rootID];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const exp = await engineJson(`/api/experimental/session/${encodeURIComponent(id)}/export`);
      if (!exp.ok) throw new Error(`could not export session ${id}: ${errorTextOf(exp)}`);
      const outer = exp.data && typeof exp.data === "object" ? (exp.data as Record<string, unknown>) : {};
      const data = outer.data && typeof outer.data === "object" ? (outer.data as Record<string, unknown>) : outer;
      const info = data.info && typeof data.info === "object" ? (data.info as Record<string, unknown>) : null;
      const messages = Array.isArray(data.messages) ? data.messages : null;
      if (!info || typeof info.id !== "string" || !messages) {
        throw new Error(`session export for ${id} had an unexpected shape`);
      }
      ordered.push({ data: { info, messages } });
      if (id === rootID) {
        const kids = await engineJson(`/api/session?parentID=${encodeURIComponent(id)}&limit=1000`);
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
      // Also discover children of child sessions.
      if (id !== rootID) {
        const kids = await engineJson(`/api/session?parentID=${encodeURIComponent(id)}&limit=1000`);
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
    }
    return ordered;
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

  async function uploadStage(active: ActiveMove, machineId: string, moveID: string, name: string, filePath: string): Promise<void> {
    let res: Response;
    try {
      res = await deps.peerFetch(
        machineId,
        `/api/webui/move/dest/stage?moveID=${encodeURIComponent(moveID)}&name=${encodeURIComponent(name)}`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: Bun.file(filePath).stream(),
          signal: active.abort.signal,
        },
      );
    } catch (err) {
      if (active.cancelRequested) throw new MoveCancelledError();
      throw new Error(err instanceof Error ? err.message : String(err));
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = `staging upload failed (${res.status})`;
      try {
        const j = JSON.parse(text) as Record<string, unknown>;
        if (typeof j.error === "string") msg = j.error;
      } catch {
        /* keep status message */
      }
      throw new Error(msg);
    }
  }

  // ---- Marks + notes ------------------------------------------------------

  function setSourceMark(sessionID: string, movedTo: string, at: number): void {
    marksFile.marks[sessionID] = { movedTo, at };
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

  async function startMove(input: {
    sessionID: string;
    to: string;
    continue: boolean;
    instruction?: string;
    by: "user" | "agent";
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
    const existingMark = marksFile.marks[input.sessionID];
    if (existingMark?.movedTo) {
      throw new MoveHttpError(409, `session is marked as moved to ${existingMark.movedTo}; reclaim it before moving again`, {
        movedTo: existingMark.movedTo,
      });
    }
    const existingActive = [...activeMoves.values()].find((a) => a.record.sessionID === input.sessionID);
    if (existingActive) throw new MoveHttpError(409, "a move for this session is already in progress");

    const info = await engineSessionInfo(input.sessionID);
    if (!info) throw new MoveHttpError(404, `session not found: ${input.sessionID}`);

    const list = deps.machineList();
    const target = list.machines.find((m) => m.id === input.to);
    const targetName = target && typeof target.name === "string" ? target.name : input.to;
    const now = Date.now();
    const moveID = `mov_${randomBytes(12).toString("base64url")}`;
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
      step: "waiting",
      progress: 0,
      startedAt: now,
      updatedAt: now,
      role: "source",
    };
    addMoveRecord(record);
    saveMoves();
    const active: ActiveMove = { record, abort: new AbortController(), cancelRequested: false };
    activeMoves.set(moveID, active);
    emitMove(record);
    void runSourceMove(active).catch((err) => {
      console.error("[webui] move runner crashed:", err instanceof Error ? err.message : err);
    });
    return { moveID };
  }

  function cleanupLocalTemp(active: ActiveMove): void {
    if (active.tempDir) {
      try {
        rmSync(active.tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      active.tempDir = null;
    }
  }

  async function cleanupDestination(active: ActiveMove, error?: string): Promise<string | null> {
    try {
      const r = await peerJson(null, active.record.to, "/api/webui/move/dest/cleanup", {
        moveID: active.record.moveID,
        ...(error ? { error } : {}),
      });
      if (!r.ok) return r.error || `cleanup failed (${r.status})`;
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  async function decideRepoChoice(
    gitInfo: GitSourceInfo,
    match: RepoInspection & { branchRef?: { exists: boolean; head: string | null; checkedOut: boolean } },
  ): Promise<{ strategy: "ff" | "worktree"; branchAction: string; expectedHead: string | null; expectedBranchRefHead: string | null }> {
    const destHeadIsAncestor =
      match.head !== null &&
      (match.head === gitInfo.head ||
        ((await gitHeadExists(gitInfo.repoRoot, match.head)) && (await gitIsAncestor(gitInfo.repoRoot, match.head, gitInfo.head))));
    const canFf = match.clean && gitInfo.branch !== null && match.branch === gitInfo.branch && destHeadIsAncestor;
    const branchRef = match.branchRef ?? { exists: false, head: null, checkedOut: false };
    if (canFf) {
      return {
        strategy: "ff",
        branchAction: "fast-forward",
        expectedHead: match.head,
        expectedBranchRefHead: branchRef.head,
      };
    }
    let branchAction: string;
    if (!gitInfo.branch) branchAction = "detached";
    else if (branchRef.exists) {
      if (branchRef.checkedOut) branchAction = "new-branch";
      else if (
        branchRef.head &&
        (branchRef.head === gitInfo.head ||
          ((await gitHeadExists(gitInfo.repoRoot, branchRef.head)) &&
            (await gitIsAncestor(gitInfo.repoRoot, branchRef.head, gitInfo.head))))
      ) {
        branchAction = "existing-branch";
      } else branchAction = "new-branch";
    } else branchAction = "create-branch";
    return {
      strategy: "worktree",
      branchAction,
      expectedHead: match.head,
      expectedBranchRefHead: branchRef.head,
    };
  }

  async function runFilesStep(
    active: ActiveMove,
    gitInfo: GitSourceInfo | null,
    sourceSessionDir: string,
    sessionRelHome: string | null,
    encrypted: boolean,
    plan: IncomingPlan,
    knownShas: string[],
  ): Promise<void> {
    const rec = active.record;
    const tempDir = mkdtempSync(join(tmpdir(), "webui-move-"));
    active.tempDir = tempDir;
    try {
      if (plan.fileKind === "none") {
        active.report = {
          transferred: ["No files were moved (the session directory is the home directory or /)."],
          notTransferred: [],
        };
        return;
      }
      if (gitInfo) {
        const snapshot = await buildGitSnapshot(gitInfo.repoRoot, tempDir, knownShas);
        checkCancel(active);
        const ignored = await collectIgnoredFiles(gitInfo.repoRoot, encrypted);
        // Record what this checkout looked like when the session left, so a
        // later move back can reuse the directory only if it is still identical.
        try {
          const fingerprint = await fingerprintCheckout(gitInfo.repoRoot, {
            head: snapshot.sourceHead,
            branch: snapshot.sourceBranch,
            stagedTree: snapshot.stagedTree,
            workTree: snapshot.workTree,
          });
          departures[rec.sessionID] = {
            version: 1,
            sessionID: rec.sessionID,
            repoRoot: gitInfo.repoRoot,
            sessionRelInRepo: gitInfo.sessionRelInRepo,
            createdAt: Date.now(),
            ...fingerprint,
          };
          saveMoves();
        } catch (err) {
          console.error("[webui] move departure fingerprint:", err instanceof Error ? err.message : String(err));
        }
        let ignoredTarPath: string | null = null;
        if (ignored.entries.length > 0) {
          ignoredTarPath = join(tempDir, "ignored.tar");
          await writeTarFile(ignoredTarPath, ignored.entries);
        }
        await uploadStage(active, rec.to, rec.moveID, "repo.bundle", snapshot.bundlePath);
        if (Object.keys(snapshot.workModes).length > 0) {
          const modesPath = join(tempDir, "modes.json");
          writeFileSync(modesPath, JSON.stringify(snapshot.workModes), { mode: 0o600 });
          await uploadStage(active, rec.to, rec.moveID, "modes.json", modesPath);
        }
        if (ignoredTarPath) await uploadStage(active, rec.to, rec.moveID, "ignored.tar", ignoredTarPath);
        checkCancel(active);
        const applyRes = await peerJson(active, rec.to, "/api/webui/move/dest/apply-files", {
          moveID: rec.moveID,
          git: {
            sourceHead: snapshot.sourceHead,
            sourceBranch: snapshot.sourceBranch,
            workCommit: snapshot.workCommit,
            stagedTree: snapshot.stagedTree,
            stagedCommit: snapshot.stagedCommit,
            hasIgnored: ignoredTarPath !== null,
          },
        });
        if (!applyRes.ok) throw new Error(applyRes.error || "destination could not restore files");
        if (typeof applyRes.body.targetSessionDir === "string" && applyRes.body.targetSessionDir.startsWith("/")) {
          plan.targetSessionDir = applyRes.body.targetSessionDir;
        }
        const transferred = [
          `git repository ${gitInfo.repoRelHome || "."} (${snapshot.sourceBranch ?? "detached"} at ${snapshot.sourceHead.slice(0, 12)})`,
          "uncommitted changes (staged, unstaged, untracked, deletions, binary and mode changes)",
        ];
        if (ignored.sentPaths.length > 0) {
          const shown = ignored.sentPaths.slice(0, 20).join(", ") + (ignored.sentPaths.length > 20 ? `, … (${ignored.sentPaths.length} total)` : "");
          transferred.push(`ignored files over the encrypted link (${ignored.sentPaths.length}): ${shown}`);
        }
        const notTransferred: string[] = [];
        if (snapshot.hasSubmodules || gitInfo.hasSubmodules) notTransferred.push("submodules were detected and were not moved");
        if (snapshot.hasLfs || gitInfo.hasLfs) notTransferred.push("Git LFS objects were detected and were not moved");
        for (const sk of ignored.skipped) notTransferred.push(`${sk.path}: ${sk.reason}`);
        active.report = { transferred, notTransferred };
        return;
      }
      // Non-git directory copy.
      const walked = walkDirectoryForArchive({
        root: sourceSessionDir,
        includeEnv: encrypted,
        limitBytes: MAX_NONGIT_BYTES,
        skipDirs: SKIP_DIRS,
      });
      checkCancel(active);
      let tarPath: string | null = null;
      if (walked.entries.length > 0) {
        tarPath = join(tempDir, "non-git.tar");
        await writeTarFile(tarPath, walked.entries);
        await uploadStage(active, rec.to, rec.moveID, "non-git.tar", tarPath);
      }
      checkCancel(active);
      const applyRes = await peerJson(active, rec.to, "/api/webui/move/dest/apply-files", {
        moveID: rec.moveID,
        nonGit: true,
      });
      if (!applyRes.ok) throw new Error(applyRes.error || "destination could not copy files");
      active.report = {
        transferred: [`directory ${sessionRelHome || "."} (${walked.entries.length} entries)`],
        notTransferred: walked.skipped.map((sk) => `${sk.path}: ${sk.reason}`),
      };
    } finally {
      cleanupLocalTemp(active);
    }
  }

  async function runSourceMove(active: ActiveMove): Promise<void> {
    const rec = active.record;
    const self = deps.self();
    let errorMessage = "";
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
        } else {
          sessionRelHome = homeRelativePath(sourceSessionDir, sourceHome);
          if (sessionRelHome === null) throw new Error("session directory is outside the home directory");
        }
      } else {
        sessionRelHome = resolve(sourceSessionDir) === resolve(sourceHome) ? "" : null;
      }

      let estimatedBytes = 0;
      if (!noFiles) {
        if (gitInfo) {
          estimatedBytes = estimateDirectoryBytes(gitInfo.repoRoot, { skipGit: true }) + estimateGitExtraBytes(gitInfo.repoRoot);
        } else {
          estimatedBytes = estimateDirectoryBytes(sourceSessionDir);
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
        protocolVersion: PROTOCOL_VERSION,
        sourceHome,
        sessionDir: sourceSessionDir,
        sessionRelHome,
        sessionRelInRepo: gitInfo?.sessionRelInRepo ?? null,
        noFiles,
        estimatedBytes,
        git: gitInfo
          ? {
              repoRelHome: gitInfo.repoRelHome,
              sessionRelInRepo: gitInfo.sessionRelInRepo,
              rootCommit: gitInfo.rootCommit,
              remote: gitInfo.remote,
              branch: gitInfo.branch,
              head: gitInfo.head,
            }
          : null,
      };

      const pre = await peerJson(active, rec.to, "/api/webui/move/dest/preflight", basePayload);
      checkCancel(active);
      if (!pre.ok) throw new Error(pre.error || "destination preflight failed");
      const destHome = typeof pre.body.destinationHome === "string" ? pre.body.destinationHome : "";
      if (typeof pre.body.freeBytes === "number") {
        const required = Math.max(estimatedBytes, 1024 * 1024) + 5 * 1024 * 1024;
        if (pre.body.freeBytes < required) {
          throw new Error(
            `destination does not have enough disk space (needs ~${required} bytes, free ${pre.body.freeBytes})`,
          );
        }
      }
      let repoChoice: Record<string, unknown> | null = null;
      let knownShas: string[] = [];
      if (gitInfo) {
        const rawCandidates = Array.isArray(pre.body.candidates) ? (pre.body.candidates as unknown[]) : [];
        const candidates = rawCandidates.filter((c): c is RepoInspection & { branchRef?: { exists: boolean; head: string | null; checkedOut: boolean } } => {
          if (!c || typeof c !== "object") return false;
          const r = c as Record<string, unknown>;
          return typeof r.repoRoot === "string" && typeof r.rootCommit === "string";
        });
        const matches = candidates.filter((c) => c.rootCommit === gitInfo.rootCommit && c.remote === gitInfo.remote);
        const exactPath = destHome && gitInfo.repoRelHome !== null ? resolve(destHome, gitInfo.repoRelHome) : null;
        const chosen = matches.find((c) => exactPath !== null && resolve(c.repoRoot) === exactPath) ?? matches[0];
        if (chosen) {
          const decision = await decideRepoChoice(gitInfo, chosen);
          repoChoice = {
            kind: "existing",
            repoRoot: chosen.repoRoot,
            strategy: decision.strategy,
            branchAction: decision.branchAction,
            expectedHead: decision.expectedHead,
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
      checkCancel(active);
      const planRes = await peerJson(active, rec.to, "/api/webui/move/dest/plan", {
        ...basePayload,
        repoChoice,
      });
      checkCancel(active);
      if (!planRes.ok) throw new Error(planRes.error || "destination plan failed");
      const plannedTarget = planRes.body.targetSessionDir;
      if (typeof plannedTarget !== "string" || !plannedTarget.startsWith("/")) {
        throw new Error("destination returned an invalid target directory");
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
      };
      active.plan = plan;

      setStep(active, "files", 20);
      const encrypted = deps.machineEncrypted(rec.to);
      await runFilesStep(active, gitInfo, sourceSessionDir, sessionRelHome, encrypted, plan, knownShas);
      targetSessionDir = plan.targetSessionDir;
      checkCancel(active);

      // ---- Session step ---------------------------------------------------
      setStep(active, "session", 55);
      const exported = await exportSessionTree(rec.sessionID);
      checkCancel(active);
      const exportDir = mkdtempSync(join(tmpdir(), "webui-move-export-"));
      active.tempDir = exportDir;
      try {
        const exportPath = join(exportDir, "sessions.json");
        writeFileSync(exportPath, JSON.stringify({ sessions: exported }), { mode: 0o600 });
        await uploadStage(active, rec.to, rec.moveID, "sessions.json", exportPath);
      } finally {
        cleanupLocalTemp(active);
      }

      // Import begins: cancellation is no longer allowed from here on.
      active.record.importStarted = true;
      saveMoves();
      const importRes = await peerJson(active, rec.to, "/api/webui/move/dest/import-session", {
        moveID: rec.moveID,
      });
      if (!importRes.ok) throw new Error(importRes.error || "destination could not import the session");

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
      if (!markRes.ok) throw new Error(markRes.error || "destination could not record the transfer");

      // ---- Continue step --------------------------------------------------
      setStep(active, "continue", 88);
      if (rec.continue) {
        const contRes = await peerJson(active, rec.to, "/api/webui/move/dest/continue", {
          moveID: rec.moveID,
          sessionID: rec.sessionID,
          instruction: rec.instruction ?? "",
        });
        if (!contRes.ok) throw new Error(contRes.error || "destination could not start the continuation");
      }

      const sourceNote = sourceNoteText(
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
      await postSyntheticNote(rec.sessionID, sourceNote);
      setSourceMark(rec.sessionID, rec.to, at);
      active.finished = true;
      await peerJson(active, rec.to, "/api/webui/move/dest/finish", { moveID: rec.moveID }).catch(() => undefined);
      activeMoves.delete(rec.moveID);
      updateMove(rec, { step: "done", progress: 100, error: undefined });
      delete rec.error;
      saveMoves();
    } catch (err) {
      cleanupLocalTemp(active);
      activeMoves.delete(rec.moveID);
      if (err instanceof MoveCancelledError || active.cancelRequested) {
        const cleanupErr = await cleanupDestination(active, "move cancelled");
        updateMove(rec, { step: "cancelled", progress: rec.progress });
        delete rec.error;
        if (cleanupErr) console.error("[webui] move cancel cleanup:", cleanupErr);
        return;
      }
      errorMessage = err instanceof Error ? err.message : String(err);
      const cleanupErr = await cleanupDestination(active, errorMessage);
      updateMove(rec, {
        step: "failed",
        error: cleanupErr ? `${errorMessage} (destination cleanup: ${cleanupErr})` : errorMessage,
      });
    }
  }

  // ---- Destination side ---------------------------------------------------

  async function freeBytesAt(path: string): Promise<number | null> {
    try {
      const st = statfsSync(path);
      const bavail = Number(st.bavail);
      const bsize = Number(st.bsize);
      if (Number.isFinite(bavail) && Number.isFinite(bsize)) return bavail * bsize;
    } catch {
      /* unsupported */
    }
    return null;
  }

  async function handleDestPreflight(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const protocol = body.protocolVersion;
    if (protocol !== PROTOCOL_VERSION) {
      return Response.json(
        { error: `protocol version mismatch: source ${String(protocol)} vs destination ${PROTOCOL_VERSION}` },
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
    const freeBytes = await freeBytesAt(destHome);
    const estimated = typeof body.estimatedBytes === "number" && Number.isFinite(body.estimatedBytes) ? body.estimatedBytes : 0;
    if (freeBytes !== null) {
      const required = Math.max(estimated, 1024 * 1024) + 5 * 1024 * 1024;
      if (freeBytes < required) {
        return Response.json(
          { error: `destination does not have enough disk space (needs ~${required} bytes, free ${freeBytes})` },
          { status: 507 },
        );
      }
    }

    // Session conflict rule.
    const sess = await engineJson(`/api/session/${encodeURIComponent(sessionID)}`);
    if (sess.status !== 404 && !sess.ok) {
      return Response.json({ error: `destination engine session check failed: ${errorTextOf(sess)}` }, { status: 502 });
    }
    if (sess.status !== 404) {
      const mark = marksFile.marks[sessionID];
      if (mark?.movedTo !== fromId) {
        return Response.json(
          {
            error:
              `destination already has session ${sessionID} and it is not marked as moved away to this machine ` +
              `(${fromId}); refusing to overwrite it`,
          },
          { status: 409 },
        );
      }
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
      const seenRoots = new Set<string>();
      for (const dir of dirs) {
        if (typeof dir !== "string" || dir.length === 0) continue;
        const root = await gitRepoRoot(dir);
        if (!root || seenRoots.has(root)) continue;
        seenRoots.add(root);
        const inspection = await inspectDestinationRepo(root);
        if (!inspection) continue;
        const branch = typeof gitBody.branch === "string" ? gitBody.branch : null;
        const branchRef = await inspectBranchRef(root, branch);
        candidates.push({ ...inspection, branchRef });
      }
    }

    return Response.json({
      ok: true,
      protocolVersion: PROTOCOL_VERSION,
      freeBytes,
      destinationHome: destHome,
      candidates,
    });
  }

  async function handleDestPlan(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const fromRaw = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : null;
    const fromId = fromRaw && typeof fromRaw.id === "string" ? fromRaw.id : "";
    const fromName = fromRaw && typeof fromRaw.name === "string" ? fromRaw.name : fromId;
    if (!MOVE_ID_RE.test(moveID) || !/^ses/.test(sessionID) || !fromId) {
      return Response.json({ error: "invalid move plan payload" }, { status: 400 });
    }
    if (incomingMap[moveID]) return Response.json({ error: "move already planned" }, { status: 409 });
    const self = deps.self();
    const destHome = self.home;
    const list = deps.machineList();
    if (!list.machines.some((m) => m.id === fromId)) {
      return Response.json({ error: `unknown source machine: ${fromId}` }, { status: 404 });
    }
    const by = body.by === "agent" ? "agent" : "user";
    const cont = body.continue === true;
    const instruction = typeof body.instruction === "string" ? body.instruction : undefined;

    // Re-check session conflict rule.
    const sess = await engineJson(`/api/session/${encodeURIComponent(sessionID)}`);
    if (sess.status !== 404 && !sess.ok) {
      return Response.json({ error: `destination engine session check failed: ${errorTextOf(sess)}` }, { status: 502 });
    }
    if (sess.status !== 404) {
      const mark = marksFile.marks[sessionID];
      if (mark?.movedTo !== fromId) {
        return Response.json(
          {
            error:
              `destination already has session ${sessionID} and it is not marked as moved away to this machine ` +
              `(${fromId}); refusing to overwrite it`,
          },
          { status: 409 },
        );
      }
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
        const inspection = await inspectDestinationRepo(repoRoot);
        if (!inspection) return Response.json({ error: "destination repository is unreadable" }, { status: 409 });
        const expectedHead = typeof repoChoice.expectedHead === "string" ? repoChoice.expectedHead : null;
        const strategy = repoChoice.strategy === "ff" ? "ff" : "worktree";
        const branchRef = await inspectBranchRef(repoRoot, sourceBranch);
        const departure = departures[sessionID];
        const canReuse =
          strategy !== "ff" &&
          !!departure &&
          resolve(departure.repoRoot) === resolve(repoRoot) &&
          (await checkoutMatchesDeparture(repoRoot, departure));
        if (strategy === "ff") {
          if (!inspection.clean || inspection.branch !== sourceBranch || (expectedHead && inspection.head !== expectedHead)) {
            return Response.json(
              { error: "destination repository changed during planning; refusing to overwrite it" },
              { status: 409 },
            );
          }
          knownShas = [inspection.head ?? "", expectedHead ?? ""].filter(Boolean);
          const target = join(repoRoot, sessionRelInRepo);
          if (!isInside(repoRoot, target)) return Response.json({ error: "invalid session path in repository" }, { status: 400 });
          targetSessionDir = target;
          Object.assign(incomingPlan, {
            fileKind: "git",
            gitMode: "ff",
            repoRoot,
            worktreePath: null,
            branchName: sourceBranch,
            branchAction: "fast-forward",
            sourceBranch,
            sourceHead,
            sessionRelInRepo,
            targetSessionDir,
            targetRepoRoot: repoRoot,
          });
        } else if (canReuse) {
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
          const branchAction = typeof repoChoice.branchAction === "string" ? repoChoice.branchAction : "new-branch";
          if (branchAction === "existing-branch") {
            if (!branchRef.exists || branchRef.checkedOut) {
              return Response.json({ error: "destination branch state changed during planning" }, { status: 409 });
            }
            const expectedRefHead = typeof repoChoice.expectedBranchRefHead === "string" ? repoChoice.expectedBranchRefHead : null;
            if (expectedRefHead && branchRef.head !== expectedRefHead) {
              return Response.json({ error: "destination branch changed during planning" }, { status: 409 });
            }
          }
          const worktreePath = await chooseWorktreePath(repoRoot, sourceBranch, moveID);
          let branchName: string | null = null;
          if (branchAction === "detached" || !sourceBranch) branchName = null;
          else if (branchAction === "existing-branch" || branchAction === "create-branch") branchName = sourceBranch;
          else branchName = await chooseNewBranchName(repoRoot, sourceBranch, moveID);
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
      } else if (kind === "create") {
        const repoRelHomeRaw = typeof repoChoice.repoRelHome === "string" ? repoChoice.repoRelHome : (typeof gitBody.repoRelHome === "string" ? gitBody.repoRelHome : null);
        const repoRelHome = repoRelHomeRaw !== null ? safeRelativePath(repoRelHomeRaw, { allowEmpty: true }) : null;
        if (repoRelHome === null) return Response.json({ error: "invalid repository home-relative path" }, { status: 400 });
        const base = resolve(destHome, repoRelHome);
        if (!isInside(destHome, base)) return Response.json({ error: "repository path escapes destination home" }, { status: 400 });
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
          return Response.json({ error: "invalid session path in repository" }, { status: 400 });
        }
        targetSessionDir = targetSessionDirCreate;
        knownShas = [];
        Object.assign(incomingPlan, {
          fileKind: "git",
          gitMode: "create",
          repoRoot: targetRepoRoot,
          worktreePath: null,
          branchName: sourceBranch,
          branchAction: "create-repo",
          sourceBranch,
          sourceHead,
          sessionRelInRepo,
          targetSessionDir,
          targetRepoRoot,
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
      startedAt: Date.now(),
      updatedAt: Date.now(),
      role: "destination",
    };
    addMoveRecord(destRecord);
    saveMoves();
    emitMove(destRecord);

    return Response.json({
      ok: true,
      protocolVersion: PROTOCOL_VERSION,
      targetSessionDir,
      destinationHome: destHome,
      repo: {
        mode: incomingPlan.gitMode ?? null,
        repoRoot: incomingPlan.repoRoot ?? null,
        strategy: incomingPlan.gitMode,
        worktreePath: incomingPlan.worktreePath ?? null,
        branchName: incomingPlan.branchName ?? null,
        branchAction: incomingPlan.branchAction ?? null,
      },
      knownShas,
    });
  }

  async function ensureStageDir(incoming: IncomingRecord): Promise<string> {
    if (incoming.journal.stageDir) return incoming.journal.stageDir;
    const dir = join(dirname(movesFilePath(deps.sandbox, deps.port)), "move-staging", incoming.moveID);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    incoming.journal.stageDir = dir;
    saveMoves();
    return dir;
  }

  async function handleDestStage(req: Request, url: URL): Promise<Response> {
    const moveID = url.searchParams.get("moveID") ?? "";
    const name = url.searchParams.get("name") ?? "";
    if (!MOVE_ID_RE.test(moveID) || !/^[a-z0-9._-]{1,64}$/.test(name)) {
      return Response.json({ error: "invalid staging request" }, { status: 400 });
    }
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    const caps: Record<string, number> = {
      "repo.bundle": 2 * 1024 * 1024 * 1024,
      "ignored.tar": 32 * 1024 * 1024,
      "non-git.tar": MAX_NONGIT_BYTES + 16 * 1024 * 1024,
      "sessions.json": 512 * 1024 * 1024,
      "modes.json": 8 * 1024 * 1024,
    };
    if (!(name in caps)) return Response.json({ error: "unknown staging file" }, { status: 400 });
    const dir = await ensureStageDir(incoming);
    const destPath = join(dir, name);
    if (!isInside(dir, destPath)) return Response.json({ error: "invalid staging path" }, { status: 400 });
    const cap = caps[name]!;
    let total = 0;
    const fh = await open(destPath, "w", 0o600);
    try {
      const reader = req.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > cap) {
            await reader.cancel().catch(() => undefined);
            throw new Error("staged upload exceeds size limit");
          }
          await fh.write(value);
        }
      }
      await fh.close();
    } catch (err) {
      await fh.close().catch(() => undefined);
      rmSync(destPath, { force: true });
      return Response.json(
        { error: err instanceof Error ? err.message : "upload failed" },
        { status: 413 },
      );
    }
    if (!incoming.journal.stagedFiles.includes(name)) incoming.journal.stagedFiles.push(name);
    saveMoves();
    return Response.json({ ok: true, bytes: total });
  }

  const GIT_SKIP_DIRS = new Set([".git", ...SKIP_DIRS]);

  function clearWorktreeExceptSkipped(root: string): void {
    const base = resolve(root);
    const walk = (dir: string, isRoot: boolean): void => {
      let list;
      try {
        list = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of list) {
        if (isRoot && ent.name === ".git") continue;
        const abs = join(dir, ent.name);
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (GIT_SKIP_DIRS.has(ent.name)) continue;
          walk(abs, false);
          try {
            rmdirSync(abs);
          } catch {
            /* non-empty (e.g. a skipped dir or concurrent file) */
          }
        } else {
          try {
            rmSync(abs, { force: true });
          } catch {
            /* best effort */
          }
        }
      }
    };
    walk(base, true);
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
      else if (
        ref.head &&
        (ref.head === sourceHead ||
          ((await gitHeadExists(repoRoot, ref.head)) && (await gitIsAncestor(repoRoot, ref.head, sourceHead))))
      ) {
        branchAction = "existing-branch";
      } else branchAction = "new-branch";
    } else branchAction = "create-branch";
    const worktreePath = await chooseWorktreePath(repoRoot, branch, incoming.moveID);
    let branchName: string | null = null;
    if (branchAction === "detached" || !branch) branchName = null;
    else if (branchAction === "existing-branch" || branchAction === "create-branch") branchName = branch;
    else branchName = await chooseNewBranchName(repoRoot, branch, incoming.moveID);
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

  async function rollbackReuse(j: Journal): Promise<void> {
    const r = j.reuse;
    if (!r) return;
    try {
      const root = r.repoRoot;
      clearWorktreeExceptSkipped(root);
      if (r.branchChange) {
        if (r.branchChange.existed && r.branchChange.oldHead) {
          await gitRun(["update-ref", `refs/heads/${r.branchChange.branch}`, r.branchChange.oldHead], {
            cwd: root,
            allowFail: true,
          }).catch(() => undefined);
        } else if (!r.branchChange.existed) {
          await gitRun(["update-ref", "-d", `refs/heads/${r.branchChange.branch}`], {
            cwd: root,
            allowFail: true,
          }).catch(() => undefined);
        }
      }
      if (r.depBranch) {
        await gitRun(["symbolic-ref", "HEAD", `refs/heads/${r.depBranch}`], {
          cwd: root,
          allowFail: true,
        }).catch(() => undefined);
        await gitRun(["update-ref", `refs/heads/${r.depBranch}`, r.depHead], {
          cwd: root,
          allowFail: true,
        }).catch(() => undefined);
      } else {
        await gitRun(["update-ref", "--no-deref", "HEAD", r.depHead], {
          cwd: root,
          allowFail: true,
        }).catch(() => undefined);
      }
      const idxPath = await gitIndexPath(root);
      if (r.indexExisted && r.backupIndex && existsSync(r.backupIndex)) copyFileSync(r.backupIndex, idxPath);
      else rmSync(idxPath, { force: true });
      if (existsSync(r.backupTar)) await extractTarSafely(r.backupTar, root);
      // The backup restore already recreated everything from the matched
      // checkout; clear createdPaths so cleanup does not delete restored files.
      j.createdPaths = [];
    } catch (err) {
      console.error("[webui] reuse rollback failed:", err instanceof Error ? err.message : String(err));
    }
    j.reuse = undefined;
    saveMoves();
  }

  async function applyGitFiles(incoming: IncomingRecord, git: Record<string, unknown>): Promise<void> {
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
    let mode = plan.gitMode;
    let repoRoot = plan.repoRoot ?? "";
    let targetWorkingDir = "";
    let targetGitRoot = "";

    if (mode === "reuse") {
      const dep = departures[incoming.sessionID];
      let reusable = !!dep && (await checkoutMatchesDeparture(repoRoot, dep));
      if (reusable && plan.sourceBranch && dep && plan.sourceBranch !== dep.branch) {
        const ref = await inspectBranchRef(repoRoot, plan.sourceBranch);
        if (ref.checkedOut) reusable = false;
      }
      if (!reusable) {
        await switchPlanToWorktree(incoming, sourceHead);
        mode = plan.gitMode;
        repoRoot = plan.repoRoot ?? "";
      }
    }

    if (mode === "ff") {
      const inspection = await inspectDestinationRepo(repoRoot);
      if (!inspection) throw new Error("destination repository is missing");
      if (!inspection.clean || inspection.branch !== plan.sourceBranch) {
        throw new Error("destination repository is no longer clean or on the expected branch");
      }
      if (incoming.knownShas[0] && inspection.head !== incoming.knownShas[0]) {
        throw new Error("destination repository moved after planning");
      }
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
      const originalHead = inspection.head ?? sourceHead;
      const addedRes = await gitRun(
        ["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", sourceHead, workCommit],
        { cwd: repoRoot, allowFail: true },
      );
      const addedPaths =
        addedRes.code === 0
          ? new TextDecoder()
              .decode(addedRes.stdout)
              .split("\0")
              .filter(Boolean)
          : [];
      j.ff = { repoRoot, originalHead, originalBranch: inspection.branch, addedPaths };
      saveMoves();
      await gitRun(["merge", "--ff-only", sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
      await deleteTempRef(repoRoot, tempRef);
      j.tempRef = undefined;
      saveMoves();
      targetWorkingDir = repoRoot;
      targetGitRoot = repoRoot;
    } else if (mode === "worktree") {
      const worktreePath = plan.worktreePath ?? "";
      if (!worktreePath || pathExists(worktreePath)) throw new Error("worktree target already exists");
      if (!plan.branchAction) throw new Error("missing branch action");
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
        branchCreated: plan.branchAction !== "existing-branch",
        branchOldHead: null,
      };
      j.worktreeAttempt = attempt;
      saveMoves();
      if (plan.branchAction === "existing-branch") {
        const branch = plan.branchName ?? "";
        const ref = await inspectBranchRef(repoRoot, branch);
        if (!ref.exists || ref.checkedOut || !ref.head) throw new Error("destination branch is no longer available");
        attempt.branchOldHead = ref.head;
        await gitRun(["update-ref", `refs/heads/${branch}`, sourceHead, ref.head], { cwd: repoRoot });
        j.branchUpdated = { repoRoot, branch, oldHead: ref.head };
        saveMoves();
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
        await gitRun(["worktree", "add", worktreePath, branch], { cwd: repoRoot, timeoutMs: 120_000 });
      } else if (plan.branchAction === "create-branch") {
        const branch = plan.branchName ?? "";
        const ref = await inspectBranchRef(repoRoot, branch);
        if (ref.exists) throw new Error("branch was created in the meantime");
        await gitRun(["worktree", "add", "-b", branch, worktreePath, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
      } else if (plan.branchAction === "new-branch") {
        const branch = plan.branchName ?? "";
        await gitRun(["worktree", "add", "-b", branch, worktreePath, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
        attempt.branchCreated = true;
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
      } else {
        await gitRun(["worktree", "add", "--detach", worktreePath, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
        await deleteTempRef(repoRoot, tempRef);
        j.tempRef = undefined;
        saveMoves();
      }
      j.worktree = { repoRoot, path: worktreePath };
      saveMoves();
      targetWorkingDir = worktreePath;
      targetGitRoot = repoRoot;
    } else if (mode === "reuse") {
      const dep = departures[incoming.sessionID];
      if (!dep) throw new Error("departure snapshot is missing");
      const sourceBranch = plan.sourceBranch ?? null;
      let branchChange: { branch: string; existed: boolean; oldHead: string | null } | undefined;
      if (sourceBranch && sourceBranch !== dep.branch) {
        const ref = await inspectBranchRef(repoRoot, sourceBranch);
        if (ref.checkedOut) {
          await switchPlanToWorktree(incoming, sourceHead);
          return await applyGitFiles(incoming, git);
        }
        branchChange = { branch: sourceBranch, existed: ref.exists, oldHead: ref.head };
      }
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
      const backupTar = join(stageDir, "reuse-backup.tar");
      const walkedBackup = walkDirectoryForArchive({ root: repoRoot, includeEnv: true, skipDirs: GIT_SKIP_DIRS });
      const backupEntries = walkedBackup.entries.filter((e) => {
        try {
          return !lstatSync(e.abs).isDirectory();
        } catch {
          return false;
        }
      });
      await writeTarFile(backupTar, backupEntries);
      const idxPath = await gitIndexPath(repoRoot);
      const indexExisted = existsSync(idxPath);
      let backupIndex: string | null = null;
      if (indexExisted) {
        backupIndex = join(stageDir, "reuse-index.bak");
        copyFileSync(idxPath, backupIndex);
      }
      j.reuse = {
        repoRoot,
        backupTar,
        backupIndex,
        indexExisted,
        depHead: dep.head,
        depBranch: dep.branch,
        ...(branchChange ? { branchChange } : {}),
      };
      saveMoves();
      clearWorktreeExceptSkipped(repoRoot);
      if (sourceBranch) {
        await gitRun(["checkout", "-q", "-f", "-B", sourceBranch, sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
      } else {
        await gitRun(["checkout", "-q", "-f", "--detach", sourceHead], { cwd: repoRoot, timeoutMs: 120_000 });
      }
      targetWorkingDir = repoRoot;
      targetGitRoot = repoRoot;
    } else if (mode === "create") {
      const target = repoRoot;
      const existed = pathExists(target);
      const preexistedEmpty = existed && lstatSync(target).isDirectory() && readdirSync(target).length === 0;
      if (existed && !preexistedEmpty) throw new Error(`target repository path is not empty: ${target}`);
      j.createdRepo = { path: target, preexistedEmpty };
      saveMoves();
      await initRepoFromBundle(target, bundlePath, sourceHead, plan.sourceBranch ?? null);
      targetWorkingDir = target;
      targetGitRoot = target;
    } else {
      throw new Error("missing git file mode");
    }

    // Restore uncommitted working-tree changes as uncommitted.
    const patchPath = join(stageDir, "work.patch");
    await generateUncommittedPatch(targetGitRoot, sourceHead, workCommit, patchPath);
    await applyPatchToWorktree(targetWorkingDir, patchPath);
    await gitRun(["read-tree", stagedTree], { cwd: targetWorkingDir });
    const modesPath = join(stageDir, "modes.json");
    if (existsSync(modesPath)) {
      let modes: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(readFileSync(modesPath, "utf8")) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) modes = raw as Record<string, unknown>;
      } catch {
        throw new Error("invalid worktree modes file");
      }
      for (const [relRaw, modeRaw] of Object.entries(modes)) {
        const rel = safeRelativePath(relRaw);
        if (!rel || typeof modeRaw !== "number" || !Number.isInteger(modeRaw) || modeRaw < 0 || modeRaw > 0o777) continue;
        const abs = resolve(targetWorkingDir, rel);
        if (!isInside(targetWorkingDir, abs)) continue;
        try {
          if (lstatSync(abs).isFile()) chmodSync(abs, modeRaw);
        } catch {
          /* deleted or not present */
        }
      }
    }
    if (stageHasIgnored(stageDir)) {
      const result = await extractTarSafely(join(stageDir, "ignored.tar"), mode === "worktree" ? plan.worktreePath ?? "" : repoRoot);
      j.createdPaths.push(...result.created);
      saveMoves();
    }
    // Ensure target session directory exists (empty subdirectory edge case).
    if (!pathExists(plan.targetSessionDir)) {
      mkdirSync(plan.targetSessionDir, { recursive: true });
      j.createdPaths.push(plan.targetSessionDir);
      saveMoves();
    }
  }

  function stageHasIgnored(stageDir: string): boolean {
    try {
      return lstatSync(join(stageDir, "ignored.tar")).isFile();
    } catch {
      return false;
    }
  }

  async function handleDestApplyFiles(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    const rec = findMoveRecord(moveID);
    if (rec) updateMove(rec, { step: "files", progress: 30 });
    try {
      const kind = incoming.plan.fileKind;
      if (kind === "none") {
        if (rec) updateMove(rec, { step: "files", progress: 50 });
        return Response.json({ ok: true, targetSessionDir: incoming.targetSessionDir });
      }
      if (kind === "non-git") {
        const target = incoming.targetSessionDir;
        if (pathExists(target)) throw new Error("destination directory already exists");
        const parent = dirname(target);
        if (!isInside(deps.self().home, target)) throw new Error("destination path escapes home");
        mkdirSync(parent, { recursive: true });
        mkdirSync(target, { mode: 0o755 });
        incoming.journal.createdRoot = target;
        saveMoves();
        const tarPath = incoming.journal.stageDir ? join(incoming.journal.stageDir, "non-git.tar") : "";
        if (tarPath && existsSync(tarPath)) {
          await extractTarSafely(tarPath, target);
        }
        if (rec) updateMove(rec, { step: "files", progress: 50 });
        return Response.json({ ok: true, targetSessionDir: target });
      }
      const gitMeta = body.git && typeof body.git === "object" ? (body.git as Record<string, unknown>) : null;
      if (!gitMeta) throw new Error("git metadata is required");
      await applyGitFiles(incoming, gitMeta);
      saveMoves();
      if (rec) updateMove(rec, { step: "files", progress: 50 });
      return Response.json({ ok: true, targetSessionDir: incoming.targetSessionDir });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await cleanupIncoming(incoming, msg, true);
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  async function rollbackImported(incoming: IncomingRecord): Promise<string | null> {
    const imp = incoming.journal.imported;
    if (!imp) return null;
    const errors: string[] = [];
    const deleteIds = new Set<string>([...imp.createdIds, ...imp.replacedIds, ...imp.backups.map((b) => b.id)]);
    const ordered = [...imp.order].reverse();
    for (const id of deleteIds) if (!ordered.includes(id)) ordered.unshift(id);
    for (const id of ordered) {
      try {
        const res = await engineRequest(`/api/session/${encodeURIComponent(id)}`, { method: "DELETE" });
        await res.text().catch(() => undefined);
      } catch {
        /* best effort */
      }
    }
    for (const b of imp.backups) {
      try {
        const raw = readFileSync(b.path, "utf8");
        const parsed = JSON.parse(raw) as { data: Record<string, unknown>; location: string | null };
        const info = parsed.data.info && typeof parsed.data.info === "object" ? (parsed.data.info as Record<string, unknown>) : {};
        const messages = Array.isArray(parsed.data.messages) ? parsed.data.messages : [];
        const locationDir = b.location || parsed.location || incoming.targetSessionDir;
        const res = await engineJson(
          "/api/experimental/session/import",
          jsonRequestInit("POST", {
            info: { ...info, location: { directory: locationDir } },
            messages,
            location: { directory: locationDir },
          }),
        );
        if (!res.ok) errors.push(`restore ${b.id}: ${errorTextOf(res)}`);
      } catch (err) {
        errors.push(`restore ${b.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    incoming.journal.imported = undefined;
    saveMoves();
    return errors.length > 0 ? errors.join("; ") : null;
  }

  async function handleDestImport(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    const rec = findMoveRecord(moveID);
    if (rec) updateMove(rec, { step: "session", progress: 60 });
    const stageDir = incoming.journal.stageDir;
    if (!stageDir) return Response.json({ error: "session export was not uploaded" }, { status: 400 });
    const sessionsPath = join(stageDir, "sessions.json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(sessionsPath, "utf8"));
    } catch {
      return Response.json({ error: "session export is missing or invalid" }, { status: 400 });
    }
    const sessionsRaw = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).sessions : null;
    if (!Array.isArray(sessionsRaw) || sessionsRaw.length === 0) {
      return Response.json({ error: "session export is empty" }, { status: 400 });
    }
    const sessions: Array<{ data: { info: Record<string, unknown>; messages: unknown[] } }> = [];
    for (const item of sessionsRaw) {
      if (!item || typeof item !== "object") return Response.json({ error: "invalid session export entry" }, { status: 400 });
      const data = (item as Record<string, unknown>).data;
      if (!data || typeof data !== "object") return Response.json({ error: "invalid session export data" }, { status: 400 });
      const d = data as Record<string, unknown>;
      const info = d.info && typeof d.info === "object" ? (d.info as Record<string, unknown>) : null;
      if (!info || typeof info.id !== "string" || !Array.isArray(d.messages)) {
        return Response.json({ error: "invalid session export entry" }, { status: 400 });
      }
      sessions.push({ data: { info, messages: d.messages } });
    }
    if (sessions[0]!.data.info.id !== incoming.sessionID) {
      return Response.json({ error: "session export does not match the move" }, { status: 400 });
    }

    // Existence/replacement rule for every exported session, before deleting anything.
    const existing: Array<{ id: string; location: string | null }> = [];
    for (const s of sessions) {
      const id = s.data.info.id as string;
      const st = await engineJson(`/api/session/${encodeURIComponent(id)}`);
      if (st.status === 404) continue;
      if (!st.ok) return Response.json({ error: `destination engine session check failed: ${errorTextOf(st)}` }, { status: 502 });
      const mark = marksFile.marks[id];
      const movedWithRoot =
        id !== incoming.sessionID && marksFile.marks[incoming.sessionID]?.movedTo === incoming.fromId;
      if (mark?.movedTo !== incoming.fromId && !movedWithRoot) {
        return Response.json(
          {
            error:
              `destination already has session ${id} and it is not marked as moved away to this machine ` +
              `(${incoming.fromId}); refusing to overwrite it`,
          },
          { status: 409 },
        );
      }
      const root = st.data && typeof st.data === "object" ? (st.data as Record<string, unknown>) : {};
      const info = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : {};
      const loc = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : {};
      existing.push({ id, location: typeof loc.directory === "string" ? loc.directory : null });
    }

    const backups: Array<{ id: string; path: string; location: string | null }> = [];
    for (const ex of existing) {
      const exp = await engineJson(`/api/experimental/session/${encodeURIComponent(ex.id)}/export`);
      if (!exp.ok) {
        return Response.json({ error: `could not back up destination session ${ex.id}: ${errorTextOf(exp)}` }, { status: 500 });
      }
      const outer = exp.data && typeof exp.data === "object" ? (exp.data as Record<string, unknown>) : {};
      const data = outer.data && typeof outer.data === "object" ? outer.data : outer;
      const backupPath = join(stageDir, `backup-${ex.id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
      writeFileSync(backupPath, JSON.stringify({ data, location: ex.location }), { mode: 0o600 });
      backups.push({ id: ex.id, path: backupPath, location: ex.location });
    }

    incoming.journal.imported = {
      order: sessions.map((s) => s.data.info.id as string),
      createdIds: [],
      replacedIds: existing.map((e) => e.id),
      backups,
      markPrev: marksFile.marks[incoming.sessionID] ?? null,
      markSet: false,
      noteAdded: false,
    };
    saveMoves();

    try {
      for (const ex of [...existing].reverse()) {
        const res = await engineRequest(`/api/session/${encodeURIComponent(ex.id)}`, { method: "DELETE" });
        await res.text().catch(() => undefined);
        if (!res.ok && res.status !== 404) {
          throw new Error(`could not remove older destination copy of ${ex.id} (HTTP ${res.status})`);
        }
      }
      for (const s of sessions) {
        const info = { ...s.data.info, location: { directory: incoming.targetSessionDir } };
        const res = await engineJson(
          "/api/experimental/session/import",
          jsonRequestInit("POST", {
            info,
            messages: s.data.messages,
            location: { directory: incoming.targetSessionDir },
          }),
        );
        if (!res.ok) throw new Error(`session import failed for ${String(s.data.info.id)}: ${errorTextOf(res)}`);
        incoming.journal.imported!.createdIds.push(s.data.info.id as string);
        saveMoves();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rb = await rollbackImported(incoming);
      return Response.json({ error: rb ? `${msg} (rollback: ${rb})` : msg }, { status: 500 });
    }
    if (rec) updateMove(rec, { step: "session", progress: 70 });
    return Response.json({ ok: true });
  }

  async function handleDestMark(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : incoming.sessionID;
    const at = typeof body.at === "number" ? body.at : Date.now();
    const by = body.by === "agent" ? "agent" : "user";
    const fromId = typeof body.fromId === "string" ? body.fromId : incoming.fromId;
    const fromName = typeof body.fromName === "string" ? body.fromName : incoming.fromName;
    const reportRaw = body.report && typeof body.report === "object" ? (body.report as Record<string, unknown>) : {};
    const report: TransferReport = {
      transferred: Array.isArray(reportRaw.transferred) ? (reportRaw.transferred as unknown[]).map(String) : [],
      notTransferred: Array.isArray(reportRaw.notTransferred) ? (reportRaw.notTransferred as unknown[]).map(String) : [],
    };
    const self = deps.self();
    const text = destinationNoteText(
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
      await postSyntheticNote(sessionID, text);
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
    if (rec) updateMove(rec, { step: "mark", progress: 75 });
    return Response.json({ ok: true });
  }

  async function handleDestContinue(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ error: "unknown move" }, { status: 404 });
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

  async function handleDestFinish(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (incoming) {
      if (incoming.journal.stageDir) {
        rmSync(incoming.journal.stageDir, { recursive: true, force: true });
      }
      if (departures[incoming.sessionID]) {
        delete departures[incoming.sessionID];
        saveMoves();
      }
      delete incomingMap[moveID];
      saveMoves();
    }
    const rec = findMoveRecord(moveID);
    if (rec) updateMove(rec, { step: "done", progress: 100 });
    return Response.json({ ok: true });
  }

  async function handleDestReclaimMark(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const movedTo = typeof body.movedTo === "string" ? body.movedTo : "";
    if (!/^ses/.test(sessionID) || !movedTo) return Response.json({ error: "sessionID and movedTo required" }, { status: 400 });
    const at = typeof body.at === "number" ? body.at : Date.now();
    marksFile.marks[sessionID] = { movedTo, at };
    saveMarks();
    return Response.json({ ok: true });
  }

  async function cleanupIncoming(incoming: IncomingRecord, error: string | undefined, updateRecord = true): Promise<void> {
    const moveID = incoming.moveID;
    const impBefore = incoming.journal.imported;
    // Session rollback first (so restored backups don't get removed with files).
    const rb = await rollbackImported(incoming).catch((err) => (err instanceof Error ? err.message : String(err)));
    if (rb) console.error("[webui] move rollback sessions:", rb);
    // Mark rollback (previous mark captured before rollback cleared the import journal).
    if (impBefore?.markSet) {
      if (impBefore.markPrev) marksFile.marks[incoming.sessionID] = impBefore.markPrev;
      else delete marksFile.marks[incoming.sessionID];
      saveMarks();
    }
    const j = incoming.journal;
    if (incoming.plan.fileKind === "non-git" && j.createdRoot) {
      try {
        rmSync(j.createdRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    if (incoming.plan.fileKind === "git") {
      if (j.reuse) await rollbackReuse(j);
      if (j.tempRef) {
        await deleteTempRef(j.tempRef.repoRoot, j.tempRef.ref).catch(() => undefined);
        j.tempRef = undefined;
      }
      if (j.worktreeAttempt || j.worktree) {
        const attempt = j.worktreeAttempt;
        const repoRoot = attempt?.repoRoot ?? j.worktree?.repoRoot ?? incoming.plan.repoRoot ?? "";
        const wtPath = attempt?.path ?? j.worktree?.path ?? "";
        if (wtPath) {
          if (repoRoot) {
            await gitRun(["worktree", "remove", "--force", wtPath], { cwd: repoRoot, allowFail: true }).catch(() => undefined);
          }
          try {
            rmSync(wtPath, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
        if (repoRoot) await gitRun(["worktree", "prune"], { cwd: repoRoot, allowFail: true }).catch(() => undefined);
        if (attempt) {
          if (attempt.branchCreated && attempt.branch) {
            await gitRun(["branch", "-D", attempt.branch], { cwd: repoRoot, allowFail: true }).catch(() => undefined);
          } else if (!attempt.branchCreated && attempt.branch && attempt.branchOldHead) {
            await gitRun(["update-ref", `refs/heads/${attempt.branch}`, attempt.branchOldHead], {
              cwd: repoRoot,
              allowFail: true,
            }).catch(() => undefined);
          }
        }
      }
      if (j.branchUpdated) {
        await gitRun(["update-ref", `refs/heads/${j.branchUpdated.branch}`, j.branchUpdated.oldHead], {
          cwd: j.branchUpdated.repoRoot,
          allowFail: true,
        }).catch(() => undefined);
      }
      if (j.ff) {
        await gitRun(["reset", "--hard", j.ff.originalHead], { cwd: j.ff.repoRoot, allowFail: true }).catch(() => undefined);
        for (const rel of j.ff.addedPaths) {
          const norm = safeRelativePath(rel);
          if (!norm) continue;
          const abs = join(j.ff.repoRoot, norm);
          if (isInside(j.ff.repoRoot, abs)) {
            try {
              rmSync(abs, { force: true });
            } catch {
              /* ignore */
            }
          }
        }
      }
      if (j.createdRepo) {
        const root = j.createdRepo.path;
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
      }
      if (j.createdPaths.length > 0) {
        removeCreated(j.createdPaths);
      }
    }
    if (j.stageDir) {
      try {
        rmSync(j.stageDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    delete incomingMap[moveID];
    saveMoves();
    if (updateRecord) {
      const rec = findMoveRecord(moveID);
      if (rec && rec.step !== "done") {
        updateMove(rec, {
          step: error?.includes("cancel") ? "cancelled" : "failed",
          ...(error ? { error } : {}),
        });
      }
    }
  }

  async function handleDestCleanup(req: Request): Promise<Response> {
    const body = await readJsonBody(req);
    const moveID = typeof body.moveID === "string" ? body.moveID : "";
    const incoming = incomingMap[moveID];
    if (!incoming) return Response.json({ ok: true, removed: false });
    const error = typeof body.error === "string" ? body.error : "move failed";
    await cleanupIncoming(incoming, error, true);
    return Response.json({ ok: true, removed: true });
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
        const res = await startMove({ sessionID, to, instruction, by: "agent", continue: true });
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

  // ---- Authed routes (browser + paired-link internal protocol) ------------

  async function handleAuthedRoute(
    req: Request,
    url: URL,
    _srv: unknown,
    _trusted: boolean,
  ): Promise<Response | null> {
    const path = url.pathname;
    const method = req.method.toUpperCase();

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
      const mark = marksFile.marks[sid];
      if (mark?.movedTo) {
        const tail = sessionRoute[4] ?? "";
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
        const res = await startMove({ sessionID, to, continue: cont, instruction, by });
        return Response.json(res);
      }
      if (path === "/api/webui/machines/moves") {
        if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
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
            by: m.by,
            continue: m.continue,
            ...(m.instruction !== undefined ? { instruction: m.instruction } : {}),
            startedAt: m.startedAt,
            updatedAt: m.updatedAt,
            cancelable: isCancelable(m),
            ...(m.role ? { role: m.role } : {}),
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

      // Destination protocol.
      if (path === "/api/webui/move/dest/preflight" && method === "POST") return await handleDestPreflight(req);
      if (path === "/api/webui/move/dest/plan" && method === "POST") return await handleDestPlan(req);
      if (path === "/api/webui/move/dest/stage" && method === "POST") return await handleDestStage(req, url);
      if (path === "/api/webui/move/dest/apply-files" && method === "POST") return await handleDestApplyFiles(req);
      if (path === "/api/webui/move/dest/import-session" && method === "POST") return await handleDestImport(req);
      if (path === "/api/webui/move/dest/mark" && method === "POST") return await handleDestMark(req);
      if (path === "/api/webui/move/dest/continue" && method === "POST") return await handleDestContinue(req);
      if (path === "/api/webui/move/dest/finish" && method === "POST") return await handleDestFinish(req);
      if (path === "/api/webui/move/dest/cleanup" && method === "POST") return await handleDestCleanup(req);
      if (path === "/api/webui/move/dest/reclaim-mark" && method === "POST") return await handleDestReclaimMark(req);

      // Source file collection for machine_get_files.
      if (path === "/api/webui/move/peer/files-info" && method === "POST") return await peerFiles.handlePeerFilesInfo(await readJsonBody(req));
      if (path === "/api/webui/move/peer/files-archive" && method === "POST") return await peerFiles.handlePeerFilesArchive(await readJsonBody(req));
    } catch (err) {
      return errorResponse(err);
    }
    return null;
  }

  // Boot hygiene: remove staging dirs for incoming moves no longer tracked.
  try {
    const stagingRoot = join(dirname(movesFilePath(deps.sandbox, deps.port)), "move-staging");
    if (existsSync(stagingRoot)) {
      for (const name of readdirSync(stagingRoot)) {
        if (!incomingMap[name]) rmSync(join(stagingRoot, name), { recursive: true, force: true });
      }
    }
  } catch {
    /* best effort */
  }

  return { handlePublicRoute, handleAuthedRoute };
}

