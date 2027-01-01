/**
 * Receiving side of remote agents (machine X): start a helper, answer
 * status/follow-up/stop, accept result delivery for a moved caller chat, and
 * preflight project/model/agent for "auto". Also adopts a helper chat that was
 * moved here (its metadata carries callerId + requestId).
 */

import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { jsonInit, shortError, sleep, str, unwrapData, type EngineRpc } from "./engineRpc";
import { machineIsBusy } from "./load";
import { safeRelativePath } from "./moveFiles";
import { gitBranch, gitRepoRoot, gitRun, inspectDestinationRepo, listKnownProjectDirs, remoteIdentitiesEqual } from "./moveGit";
import type { MoveMark } from "./moveState";
import {
  capResultText,
  deterministicMsgId,
  deterministicSessionId,
  formatModel,
  parseModelSpec,
  type GitState,
  type InboundRecord,
  type InboundTurn,
  type RemoteAgentsDeps,
  type RemoteAgentsState,
} from "./remoteAgentState";
export interface PeerResult {
  status: number;
  body: Record<string, unknown>;
}

export interface PeerCore {
  start: (peerId: string, body: Record<string, unknown>) => Promise<PeerResult>;
  preflight: (peerId: string, body: Record<string, unknown>) => Promise<PeerResult>;
  followup: (peerId: string, body: Record<string, unknown>) => Promise<PeerResult>;
  stop: (peerId: string, body: Record<string, unknown>) => Promise<PeerResult>;
  status: (peerId: string, body: Record<string, unknown>) => Promise<PeerResult>;
  deliver: (peerId: string, body: Record<string, unknown>) => Promise<PeerResult>;
}

export interface PeerContext {
  deps: RemoteAgentsDeps;
  engine: EngineRpc;
  state: RemoteAgentsState;
  save: () => void;
  inboundBySession: Map<string, string>;
  markOf: (sessionID: string) => MoveMark | null;
}

const START_QUEUE_TIMEOUT_MS = 30_000;
const MAX_STATUS_PAGES = 10;

function movedToOf(data: unknown): string {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const r = data as Record<string, unknown>;
  const direct = str(r.movedTo, 200);
  if (direct) return direct;
  if (r.data && typeof r.data === "object" && !Array.isArray(r.data)) {
    return str((r.data as Record<string, unknown>).movedTo, 200);
  }
  return "";
}

function jsonResult(status: number, body: Record<string, unknown>): PeerResult {
  return { status, body };
}

export function createRemoteAgentPeer(ctx: PeerContext): PeerCore {
  const { deps, engine, state, save, inboundBySession, markOf } = ctx;
  const startPending = new Map<string, Promise<PeerResult>>();
  let startChain: Promise<void> = Promise.resolve();

  function selfName(): string {
    return deps.self().name;
  }

  function machineNameOf(id: string): string {
    if (!id) return "";
    const list = deps.machineList();
    if (list.self.id === id) return list.self.name;
    const row = list.machines.find((m) => String(m.id) === id);
    return row && typeof row.name === "string" ? row.name : id;
  }

  function callerMatches(peerId: string, body: Record<string, unknown>): string | null {
    const callerId = str(body.callerId, 200);
    return callerId && callerId === peerId ? callerId : null;
  }

  function movedReply(_rec: InboundRecord, mark: MoveMark): PeerResult {
    const destId = mark.movedTo ?? "";
    const destName = machineNameOf(destId);
    return jsonResult(409, {
      ok: false,
      code: "helper_moved",
      movedTo: destId,
      movedToName: destName,
      machineId: deps.self().id,
      machineName: selfName(),
      error: "helper chat was moved to " + destName + " (" + destId + ")",
    });
  }

  function peerStartResponse(rec: InboundRecord): Response {
    return Response.json({
      ok: true,
      sessionID: rec.sessionID,
      machineId: deps.self().id,
      machineName: selfName(),
      folder: rec.folder,
      model: rec.model,
      agent: rec.agent,
      remoteLevel: rec.remoteLevel,
      description: rec.description,
      createdAt: rec.createdAt,
    });
  }

  async function okStartResult(rec: InboundRecord): Promise<PeerResult> {
    const res = peerStartResponse(rec);
    const text = await res.text();
    return jsonResult(res.status, JSON.parse(text) as Record<string, unknown>);
  }

  async function resolveRemoteFolder(
    body: Record<string, unknown>,
    parentSessionID: string,
  ): Promise<{ ok: true; folder: string } | { ok: false; result: PeerResult }> {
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
            result: jsonResult(400, { error: "directory is not a directory on " + self.name + ": " + rawDirectory }),
          };
        }
      } catch {
        return { ok: false, result: jsonResult(404, { error: "directory not found on " + self.name + ": " + rawDirectory }) };
      }
      return { ok: true, folder: abs };
    }

    const project = body.project && typeof body.project === "object" && !Array.isArray(body.project)
      ? (body.project as Record<string, unknown>)
      : null;
    const rootCommit = project && typeof project.rootCommit === "string" ? project.rootCommit : null;
    const remote = project && typeof project.remote === "string" ? project.remote : null;
    const remoteExpanded = project && typeof project.remoteExpanded === "string" ? project.remoteExpanded : null;
    const repoRelHome = project && typeof project.repoRelHome === "string" ? project.repoRelHome : null;
    const sessionRelInRepo = project && typeof project.sessionRelInRepo === "string" ? project.sessionRelInRepo : null;
    if (!project || (!rootCommit && !remote && !remoteExpanded)) {
      return {
        ok: false,
        result: jsonResult(409, {
          code: "folder_required",
          error:
            "no directory was given and the caller's session does not have a project identity to match; " +
            "give a directory explicitly or send the project first with session_move or machine_get_files",
        }),
      };
    }

    const dirs = await listKnownProjectDirs(async () => engine.projectList());
    const rel = repoRelHome === null ? null : safeRelativePath(repoRelHome, { allowEmpty: true });
    if (rel !== null) dirs.push(join(self.home, rel));
    const seen = new Set<string>();
    const candidates: Array<{ repoRoot: string; rootCommit: string | null; remote: string | null; remoteExpanded: string | null }> = [];
    for (const dir of dirs) {
      if (typeof dir !== "string" || !dir || !existsSync(dir)) continue;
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
        (!rootCommit || c.rootCommit === rootCommit) &&
        (!!remote || !!remoteExpanded) &&
        remoteIdentitiesEqual(
          { configured: remote, expanded: remoteExpanded },
          { configured: c.remote, expanded: c.remoteExpanded },
        ),
    );
    const exact = rel !== null ? resolve(self.home, rel) : null;
    const chosen = matches.find((c) => exact !== null && resolve(c.repoRoot) === exact) ?? matches[0];
    if (!chosen) {
      return {
        ok: false,
        result: jsonResult(409, {
          code: "project_not_found",
          error:
            "no matching project on " + self.name + " for " + parentSessionID +
            "; give a directory explicitly or send the project first with session_move or machine_get_files. " +
            "Never guessing a folder or using the home directory",
        }),
      };
    }
    let folder = chosen.repoRoot;
    const sub = sessionRelInRepo === null ? null : safeRelativePath(sessionRelInRepo, { allowEmpty: true });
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
  ): Promise<{ ok: true; model: { providerID: string; modelID: string; variant?: string }; string: string } | { ok: false; result: PeerResult }> {
    const self = deps.self();
    const requested = parseModelSpec(rawModel);
    const spec = requested ?? parseModelSpec(await engine.defaultModel(folder));
    if (!spec) {
      const names = (await engine.models(folder, null)).map((m) => m.providerID + "/" + m.modelID);
      return {
        ok: false,
        result: jsonResult(409, {
          code: "model_unavailable",
          error:
            "no model is selected or logged in on " + self.name + ". Available models on " + self.name + ": " +
            (names.join(", ") || "(none)"),
          availableModels: names,
        }),
      };
    }
    const available = await engine.models(folder, spec);
    const names = available.map((m) => m.providerID + "/" + m.modelID);
    const exists = available.some((m) => m.providerID === spec.providerID && m.modelID === spec.modelID);
    if (!exists) {
      return {
        ok: false,
        result: jsonResult(409, {
          code: "model_unavailable",
          error:
            (requested ? "model " : "default model ") + formatModel(spec) +
            " is not available or not logged in on " + self.name +
            ". Available models on " + self.name + ": " + (names.join(", ") || "(none)"),
          availableModels: names,
        }),
      };
    }
    return { ok: true, model: spec, string: formatModel(spec) ?? "" };
  }

  async function validateRemoteAgent(
    folder: string,
    rawAgent: string,
  ): Promise<{ ok: true; agent: string } | { ok: false; result: PeerResult }> {
    if (!rawAgent) return { ok: true, agent: "" };
    const agents = await engine.agents(folder);
    const match = agents.find((a) => a.id === rawAgent || a.name.toLowerCase() === rawAgent.toLowerCase());
    if (!match) {
      return {
        ok: false,
        result: jsonResult(409, {
          code: "agent_unknown",
          error:
            'unknown agent type "' + rawAgent + '" on ' + selfName() +
            ". Agents on " + selfName() + ": " + (agents.map((a) => a.id).join(", ") || "(none)"),
        }),
      };
    }
    return { ok: true, agent: match.id };
  }

  async function computeGitState(folder: string): Promise<GitState | null> {
    try {
      const root = await gitRepoRoot(folder);
      if (!root) return { isRepo: false, branch: null, changedFiles: 0 };
      const branch = await gitBranch(root);
      const status = await gitRun(["status", "--porcelain", "--untracked-files=all"], {
        cwd: root,
        allowFail: true,
        timeoutMs: 15_000,
      });
      const stdout = new TextDecoder().decode(status.stdout);
      const changedFiles =
        status.code === 0 ? stdout.split(/\r?\n/).filter((line) => line.length > 0).length : 0;
      return { isRepo: true, repoRoot: root, branch, changedFiles };
    } catch {
      return null;
    }
  }

  async function ensureInboundPrompt(
    rec: InboundRecord,
    turnId: string,
    text?: string,
  ): Promise<{ ok: true } | { ok: false; result: PeerResult }> {
    const now = Date.now();
    let turn = rec.turns[turnId];
    if (!turn) {
      turn = {
        promptMessageId: deterministicMsgId("p", rec.callerId, rec.requestId, turnId),
        ...(text !== undefined ? { promptText: text.slice(0, 100 * 1024) } : {}),
        createdAt: now,
      };
      rec.turns[turnId] = turn;
      rec.updatedAt = now;
      save();
    }
    const promptText = turn.promptText ?? text;
    if (!promptText) return { ok: false, result: jsonResult(400, { error: "prompt text is missing" }) };
    const res = await engine.json(
      "/api/session/" + encodeURIComponent(rec.sessionID) + "/prompt",
      jsonInit("POST", { id: turn.promptMessageId, text: promptText }),
    );
    if (!res.ok) {
      const movedTo = movedToOf(res.data);
      if (res.status === 409 && movedTo) {
        return { ok: false, result: movedReply(rec, { movedTo, at: Date.now() }) };
      }
      return { ok: false, result: jsonResult(502, { error: shortError(res) }) };
    }
    const posted = unwrapData(res.data) as Record<string, unknown> | null;
    if (posted && typeof posted.id === "string" && /^msg_/.test(posted.id)) turn.promptMessageId = posted.id;
    turn.posted = true;
    delete turn.promptText;
    rec.updatedAt = Date.now();
    save();
    return { ok: true };
  }

  async function findOrAdopt(
    callerId: string,
    requestId: string,
    helperSessionID?: string,
  ): Promise<InboundRecord | null> {
    let rec = state.inbound[callerId + ":" + requestId];
    if (rec) {
      if (helperSessionID && rec.sessionID !== helperSessionID) return null;
      return rec;
    }
    if (!helperSessionID || helperSessionID !== deterministicSessionId(callerId, requestId)) return null;
    const info = await engine.sessionInfo(helperSessionID);
    if (!info) return null;
    const meta = info.metadata && typeof info.metadata === "object" && !Array.isArray(info.metadata)
      ? (info.metadata as Record<string, unknown>).webuiRemoteAgent
      : null;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    const rm = meta as Record<string, unknown>;
    if (rm.callerId !== callerId || rm.requestId !== requestId) return null;
    const loc = info.location && typeof info.location === "object" ? (info.location as Record<string, unknown>) : null;
    const folder = loc && typeof loc.directory === "string" ? loc.directory : "";
    if (!folder || !isAbsolute(folder)) return null;
    const modelSpec = parseModelSpec(info.model);
    const now = Date.now();
    const agent =
      typeof info.agent === "string" && info.agent
        ? info.agent
        : typeof rm.agent === "string" && rm.agent
          ? rm.agent
          : "general";
    rec = {
      requestId,
      callerId,
      ...(typeof rm.callerName === "string" ? { callerName: rm.callerName } : {}),
      ...(typeof rm.parentSessionID === "string" ? { callerParentSessionID: rm.parentSessionID } : {}),
      sessionID: helperSessionID,
      agent,
      description:
        typeof rm.description === "string" && rm.description
          ? rm.description
          : typeof info.title === "string" && info.title
            ? info.title
            : "remote helper",
      model: formatModel(modelSpec) ?? "",
      folder,
      parentRemoteLevel: 0,
      remoteLevel: 1,
      turns: {},
      adopted: true,
      createdAt: typeof rm.createdAt === "number" ? rm.createdAt : now,
      updatedAt: now,
    };
    state.inbound[callerId + ":" + requestId] = rec;
    inboundBySession.set(helperSessionID, callerId + ":" + requestId);
    save();
    return rec;
  }

  async function waitForRoom(): Promise<boolean> {
    const deadline = Date.now() + START_QUEUE_TIMEOUT_MS;
    for (;;) {
      const [load, activeIds] = await Promise.all([deps.localLoad(), engine.activeIds()]);
      const snapCount = (load.chatsRunning ?? 0) + (load.subagentsRunning ?? 0);
      const active = Math.max(activeIds.size, snapCount);
      const probe = { ...load, chatsRunning: active, subagentsRunning: 0 };
      if (!machineIsBusy(probe, 0, "agent")) return true;
      if (Date.now() >= deadline) return false;
      await sleep(500);
    }
  }

  function runInAdmissionQueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = startChain.then(fn, fn);
    startChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function handleStart(peerId: string, body: Record<string, unknown>): Promise<PeerResult> {
    const callerId = callerMatches(peerId, body);
    if (!callerId) return jsonResult(403, { error: "caller does not match authenticated peer" });
    if (callerId === deps.self().id) return jsonResult(400, { error: "cannot start a helper on self" });
    if (!deps.machineList().machines.some((m) => String(m.id) === callerId)) {
      return jsonResult(404, { error: "unknown caller machine" });
    }
    const requestId = str(body.requestId, 240);
    const callerParentSessionID = str(body.callerParentSessionID, 200);
    const agentRaw = str(body.agent, 200);
    const description = str(body.description, 300) || agentRaw || "remote helper";
    const prompt = typeof body.prompt === "string" ? body.prompt.slice(0, 100 * 1024) : "";
    if (!requestId || !callerParentSessionID || !prompt.trim()) {
      return jsonResult(400, { error: "requestId, callerParentSessionID and prompt are required" });
    }
    const parentRemoteLevelRaw = body.parentRemoteLevel;
    const parentRemoteLevel =
      typeof parentRemoteLevelRaw === "number" && Number.isInteger(parentRemoteLevelRaw) && parentRemoteLevelRaw >= 0
        ? parentRemoteLevelRaw
        : 0;
    if (parentRemoteLevel > 1) {
      return jsonResult(409, {
        error: "remote helper chain limit reached: a helper started remotely may start at most one more level",
      });
    }

    const key = callerId + ":" + requestId;
    const existing = state.inbound[key];
    if (existing) {
      if (existing.callerParentSessionID !== callerParentSessionID) {
        return jsonResult(409, { error: "requestId already belongs to another parent session" });
      }
      const startTurn = existing.turns.start;
      if (startTurn && !startTurn.posted) {
        const posted = await ensureInboundPrompt(existing, "start", startTurn.promptText ?? prompt);
        if (!posted.ok) return posted.result;
      }
      return okStartResult(existing);
    }
    const pending = startPending.get(key);
    if (pending) return pending;

    const task = (async (): Promise<PeerResult> => {
      const again = state.inbound[key];
      if (again) return okStartResult(again);

      const folderRes = await resolveRemoteFolder(body, callerParentSessionID);
      if (!folderRes.ok) return folderRes.result;
      const folder = folderRes.folder;
      const modelRes = await validateRemoteModel(folder, body.model);
      if (!modelRes.ok) return modelRes.result;
      const agentRes = await validateRemoteAgent(folder, agentRaw);
      if (!agentRes.ok) return agentRes.result;
      const agent = agentRes.agent;

      return runInAdmissionQueue(async (): Promise<PeerResult> => {
        const room = await waitForRoom();
        if (!room) {
          return jsonResult(409, {
            code: "machine_busy",
            error:
              "machine " + selfName() +
              " is at its agent limit right now (memory/CPU/capacity); no helper was started",
          });
        }
        const sessionID = deterministicSessionId(callerId, requestId);
        const now = Date.now();
        let info = await engine.sessionInfo(sessionID);
        if (!info) {
          const created = await engine.json(
            "/api/session",
            jsonInit("POST", {
              id: sessionID,
              title: description + " (@" + (agent || "default") + " subagent)",
              ...(agent ? { agent } : {}),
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
                  ...(agent ? { agent } : {}),
                  createdAt: now,
                },
              },
            }),
          );
          if (!created.ok) {
            info = await engine.sessionInfo(sessionID);
            if (!info) {
              return jsonResult(502, {
                error: "could not create helper session on " + selfName() + ": " + shortError(created),
              });
            }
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
          agent: agent || "default",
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
          return posted.result.status === 502
            ? jsonResult(posted.result.status, {
                error: "helper created but prompt failed: " + String(posted.result.body.error ?? "unknown"),
              })
            : posted.result;
        }
        return okStartResult(rec);
      });
    })();
    startPending.set(key, task);
    try {
      return await task;
    } finally {
      if (startPending.get(key) === task) startPending.delete(key);
    }
  }

  async function handlePreflight(peerId: string, body: Record<string, unknown>): Promise<PeerResult> {
    const callerId = str(body.callerId, 200);
    if (callerId && callerId !== peerId) return jsonResult(403, { error: "caller does not match authenticated peer" });
    const folderRes = await resolveRemoteFolder(body, str(body.callerParentSessionID, 200) || "caller");
    if (!folderRes.ok) return folderRes.result;
    const modelRes = await validateRemoteModel(folderRes.folder, body.model);
    if (!modelRes.ok) return modelRes.result;
    const agentRes = await validateRemoteAgent(folderRes.folder, str(body.agent, 200));
    if (!agentRes.ok) return agentRes.result;
    return jsonResult(200, { ok: true, folder: folderRes.folder, model: modelRes.string, agent: agentRes.agent });
  }

  async function handleFollowup(peerId: string, body: Record<string, unknown>): Promise<PeerResult> {
    const callerId = callerMatches(peerId, body);
    if (!callerId) return jsonResult(403, { error: "caller does not match authenticated peer" });
    const requestId = str(body.requestId, 240);
    const followupId = str(body.followupId, 240);
    const helperSessionID = str(body.helperSessionID, 200);
    const text = typeof body.text === "string" ? body.text : "";
    if (!requestId || !followupId || !text.trim()) {
      return jsonResult(400, { error: "requestId, followupId and text are required" });
    }
    const rec = await findOrAdopt(callerId, requestId, helperSessionID || undefined);
    if (!rec) return jsonResult(404, { error: "unknown remote helper" });
    const mark = markOf(rec.sessionID);
    if (mark?.movedTo) return movedReply(rec, mark);
    const existing = rec.turns[followupId];
    if (existing && existing.posted) {
      return jsonResult(200, { ok: true, sessionID: rec.sessionID, followupId, promptMessageId: existing.promptMessageId });
    }
    const posted = await ensureInboundPrompt(rec, followupId, text);
    if (!posted.ok) return posted.result;
    const turn = rec.turns[followupId]!;
    return jsonResult(200, { ok: true, sessionID: rec.sessionID, followupId, promptMessageId: turn.promptMessageId });
  }

  async function handleStop(peerId: string, body: Record<string, unknown>): Promise<PeerResult> {
    const callerId = callerMatches(peerId, body);
    if (!callerId) return jsonResult(403, { error: "caller does not match authenticated peer" });
    const requestId = str(body.requestId, 240);
    const helperSessionID = str(body.helperSessionID, 200);
    const rec = await findOrAdopt(callerId, requestId, helperSessionID || undefined);
    if (!rec) return jsonResult(404, { error: "unknown remote helper" });
    const mark = markOf(rec.sessionID);
    if (mark?.movedTo) return movedReply(rec, mark);
    rec.stopRequestedAt = Date.now();
    rec.updatedAt = Date.now();
    save();
    const res = await engine.json(
      "/api/session/" + encodeURIComponent(rec.sessionID) + "/interrupt",
      jsonInit("POST", {}),
    );
    if (!res.ok && res.status !== 404) {
      const movedTo = movedToOf(res.data);
      if (res.status === 409 && movedTo) return movedReply(rec, { movedTo, at: Date.now() });
      return jsonResult(502, { error: "could not stop helper: " + shortError(res) });
    }
    return jsonResult(200, { ok: true, sessionID: rec.sessionID, interrupted: res.ok });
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
    return typeof m.text === "string" ? m.text : "";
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

  async function handleStatus(peerId: string, body: Record<string, unknown>): Promise<PeerResult> {
    const callerId = callerMatches(peerId, body);
    if (!callerId) return jsonResult(403, { error: "caller does not match authenticated peer" });
    const requestId = str(body.requestId, 240);
    const helperSessionID = str(body.helperSessionID, 200);
    const rec = await findOrAdopt(callerId, requestId, helperSessionID || undefined);
    if (!rec) return jsonResult(404, { error: "unknown remote helper" });
    const mark = markOf(rec.sessionID);
    if (mark?.movedTo) return movedReply(rec, mark);

    const requestedTurns = Array.isArray(body.turns)
      ? body.turns.filter((t): t is string => typeof t === "string" && t.length > 0 && t.length <= 200).slice(0, 60)
      : [];
    let turnsChanged = false;
    for (const id of requestedTurns) {
      if (!rec.turns[id]) {
        rec.turns[id] = {
          promptMessageId: deterministicMsgId("p", rec.callerId, rec.requestId, id),
          createdAt: Date.now(),
        };
        turnsChanged = true;
      }
    }
    if (turnsChanged) {
      rec.updatedAt = Date.now();
      save();
    }

    const info = await engine.sessionInfo(rec.sessionID);
    if (!info) return jsonResult(404, { error: "remote helper session not found on " + selfName() });
    const activeIds = await engine.activeIds();
    const active = activeIds.has(rec.sessionID);
    const promptIds = new Set(Object.values(rec.turns).filter((turn) => !turn.finalState).map((turn) => turn.promptMessageId));
    const messages: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    for (let pageNo = 0; pageNo < MAX_STATUS_PAGES; pageNo++) {
      const page = await engine.messagePage(rec.sessionID, pageNo === 0 ? null : cursor);
      if (!page.ok) break;
      messages.unshift(...page.messages.slice().reverse());
      for (const m of page.messages) if (typeof m.id === "string") promptIds.delete(m.id);
      cursor = page.next;
      if (promptIds.size === 0 || !cursor || page.messages.length === 0) break;
    }
    const outcome = typeof info.outcome === "string" ? info.outcome : undefined;
    let lastText = "";
    let lastAssistantId = "";
    for (const m of messages) {
      if (m.type !== "assistant") continue;
      if (typeof m.id === "string") lastAssistantId = m.id;
      const t = assistantMessageText(m);
      if (t) lastText = t;
    }
    lastText = capResultText(lastText, selfName(), rec.sessionID);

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
            const assistantText = [...assistants].reverse().map((m) => assistantMessageText(m)).find((t) => t.length > 0);
            const assistantError = [...assistants].reverse().map((m) => assistantErrorMessage(m)).find((e) => e.length > 0);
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
              if (turn.finalText) turn.finalText = capResultText(turn.finalText, selfName(), rec.sessionID);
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
    return jsonResult(200, {
      ok: true,
      requestId: rec.requestId,
      sessionID: rec.sessionID,
      machineId: deps.self().id,
      machineName: selfName(),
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

  async function handleDeliver(peerId: string, body: Record<string, unknown>): Promise<PeerResult> {
    if (str(body.callerId, 200) !== peerId) {
      return jsonResult(403, { error: "caller does not match authenticated peer" });
    }
    const parentSessionID = str(body.parentSessionID, 200);
    const id = str(body.id, 300);
    const text = typeof body.text === "string" ? body.text : "";
    const description = str(body.description, 300);
    if (!/^ses/.test(parentSessionID) || !id || !text) {
      return jsonResult(400, { error: "parentSessionID, id and text are required" });
    }
    const mark = markOf(parentSessionID);
    if (mark?.movedTo) {
      return jsonResult(409, { code: "session_moved", movedTo: mark.movedTo, error: "session was moved to " + mark.movedTo });
    }
    const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? (body.metadata as Record<string, unknown>)
      : {};
    const res = await engine.json(
      "/api/session/" + encodeURIComponent(parentSessionID) + "/synthetic",
      jsonInit("POST", { id, text, description, metadata, resume: true }),
    );
    if (res.ok) return jsonResult(200, { ok: true });
    if (res.status === 404) {
      return jsonResult(404, { code: "session_not_found", error: "calling chat was not found on " + selfName() });
    }
    const movedTo = movedToOf(res.data);
    if (res.status === 409 && movedTo) {
      return jsonResult(409, { code: "session_moved", movedTo, error: "session was moved to " + movedTo });
    }
    return jsonResult(502, { ok: false, error: shortError(res) });
  }

  return {
    start: handleStart,
    preflight: handlePreflight,
    followup: handleFollowup,
    stop: handleStop,
    status: handleStatus,
    deliver: handleDeliver,
  };
}
