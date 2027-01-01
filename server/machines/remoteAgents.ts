/**
 * Remote agents: start a helper on a paired machine and get its final answer
 * back in the calling chat exactly once; follow a moved helper or a moved
 * caller chat by the durable move marks; hold config-tool approvals in the
 * proxy for the logged-in browser.
 */

import { randomBytes } from "node:crypto";
import {
  createEngineRpc,
  jsonInit,
  readJsonObject,
  str,
  unwrapData,
  sleep,
  type EngineRpc,
} from "./engineRpc";
import { createPeerRpc, type PeerJsonResult } from "./peerRpc";
import { CONFIG_ACTIONS, ConfirmationLimitError, createConfirmations, type ConfirmationRecord, type ConfirmOutcome } from "./remoteAgentConfirm";
import { createRemoteAgentPeer, type PeerCore } from "./remoteAgentPeer";
import {
  capResultText,
  createMovedMarksReader,
  deterministicMsgId,
  escapeAttr,
  formatGit,
  formatModel,
  loadState,
  MAX_BODY_BYTES,
  MAX_PROMPT_CHARS,
  MONITOR_INTERVAL_MS,
  parseModelSpec,
  pruneState,
  saveState,
  statePathFor,
  type ModelSpec,
  type OutboundRecord,
  type OutboundTurn,
  type ProjectIdentity,
  type RemoteAgentsDeps,
  type RemoteAgentsState,
} from "./remoteAgentState";
import { inspectSourceGit } from "./moveGit";
import { decodeInvite } from "./transport";

export type { RemoteAgentsDeps, RemotePeerIdentity } from "./remoteAgentState";

export interface RemoteAgentsManager {
  handleAgentRoute: (req: Request, url: URL) => Promise<Response>;
  handlePeerRoute: (req: Request, url: URL, peer: { id: string; encrypted: boolean }) => Promise<Response>;
  handleBrowserRoute: (req: Request, url: URL) => Promise<Response | null>;
  start: () => void;
  sync: () => void;
  replayPendingConfirmation: () => void;
  dispose: () => void;
}

const START_QUEUE_TIMEOUT_MS = 30_000;
const MAX_TURNS_PER_RECORD = 50;

interface DeliveryResult {
  status: "ok" | "deleted" | "unlinked" | "retry";
  machineId?: string;
  message?: string;
}

export function createRemoteAgents(deps: RemoteAgentsDeps): RemoteAgentsManager {
  const path = statePathFor(deps.stateFile);
  const state: RemoteAgentsState = loadState(path);
  pruneState(state);
  const inboundBySession = new Map<string, string>();
  for (const [key, rec] of Object.entries(state.inbound)) inboundBySession.set(rec.sessionID, key);
  const engine: EngineRpc = createEngineRpc(deps.localRequest);
  const peerRpc = createPeerRpc(deps.peerFetch);
  const marks = createMovedMarksReader(deps.sandbox, deps.port);
  const confirmations = createConfirmations(deps.stateFile, deps.emitEvent);
  const peerCore: PeerCore = createRemoteAgentPeer({
    deps,
    engine,
    state,
    save,
    inboundBySession,
    markOf: marks.markOf,
  });

  let started = false;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking = false;
  const locks = new Map<string, Promise<void>>();

  function save(): void {
    pruneState(state);
    saveState(path, state);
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

  async function readJson(req: Request) {
    return readJsonObject(req, MAX_BODY_BYTES);
  }

  function selfName(): string {
    return deps.self().name;
  }

  function machineLabel(rec: OutboundRecord): string {
    const base = rec.machineName + " (" + rec.machineId + ")";
    if (rec.movedFromMachineName || rec.movedFromMachineId) {
      return base + " (moved from " + (rec.movedFromMachineName || rec.movedFromMachineId) + ")";
    }
    return base;
  }

  function movedUnpairedMessage(rec: OutboundRecord): string {
    const dest = rec.movedToMachineName || rec.movedToMachineId || "another machine";
    const id = rec.movedToMachineId && rec.movedToMachineId !== dest ? " (" + rec.movedToMachineId + ")" : "";
    return (
      "helper chat was moved to " + dest + id + " on " + rec.machineName +
      ", which is not paired with this machine; cannot follow it there"
    );
  }

  // ---- local engine helpers ------------------------------------------------

  async function inspectCallerProject(parentSessionID: string): Promise<ProjectIdentity | null> {
    const info = await engine.sessionInfo(parentSessionID);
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
      const res = await engine.json(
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
      /* fall through */
    }
    try {
      const res = await engine.json("/api/agent");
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
      const info = await engine.sessionInfo(cur);
      const parent = info && typeof info.parentID === "string" && info.parentID ? info.parentID : "";
      if (!parent || parent === cur) break;
      cur = parent;
      depth++;
    }
    return best;
  }

  // ---- peer calls + helper move following ----------------------------------

  function peerResultToJson(res: { status: number; body: Record<string, unknown> }): PeerJsonResult {
    const ok = res.status >= 200 && res.status < 300;
    return {
      ok,
      status: res.status,
      body: res.body,
      error: typeof res.body.error === "string" ? res.body.error : ok ? "" : "HTTP " + res.status,
      offline: false,
      transport: false,
    };
  }

  async function callPeerOp(
    rec: OutboundRecord,
    op: "followup" | "stop" | "status" | "deliver",
    body: Record<string, unknown>,
  ): Promise<PeerJsonResult> {
    const payload = { callerId: deps.self().id, ...body };
    if (rec.machineId === deps.self().id) {
      const r = await peerCore[op](deps.self().id, payload);
      return peerResultToJson(r);
    }
    return peerRpc.postJson(rec.machineId, "/api/webui/remote-agent/peer/" + op, payload);
  }

  async function callRemotePreflight(machineId: string, body: Record<string, unknown>): Promise<PeerJsonResult> {
    if (machineId === deps.self().id) {
      return peerResultToJson(await peerCore.preflight(deps.self().id, { callerId: deps.self().id, ...body }));
    }
    return peerRpc.postJson(machineId, "/api/webui/remote-agent/peer/preflight", {
      callerId: deps.self().id,
      ...body,
    });
  }

  async function followHelperMove(rec: OutboundRecord, reply: PeerJsonResult): Promise<{ followed: boolean; message?: string }> {
    const destId = str(reply.body.movedTo, 200);
    if (!destId) return { followed: false };
    const sourceId = rec.machineId;
    const sourceName = rec.machineName;
    const reportedName = str(reply.body.movedToName, 200);
    if (destId !== deps.self().id) {
      const row = deps.machineList().machines.find((m) => String(m.id) === destId);
      if (!row) {
        rec.movedToMachineId = destId;
        rec.movedToMachineName = reportedName || destId;
        rec.movedUnpaired = true;
        rec.updatedAt = Date.now();
        save();
        return { followed: false, message: movedUnpairedMessage(rec) };
      }
      rec.movedFromMachineId = sourceId;
      rec.movedFromMachineName = sourceName;
      rec.machineId = destId;
      rec.machineName = typeof row.name === "string" && row.name ? row.name : reportedName || destId;
    } else {
      rec.movedFromMachineId = sourceId;
      rec.movedFromMachineName = sourceName;
      rec.machineId = deps.self().id;
      rec.machineName = selfName();
    }
    delete rec.movedToMachineId;
    delete rec.movedToMachineName;
    delete rec.movedUnpaired;
    rec.updatedAt = Date.now();
    save();
    return { followed: true };
  }

  async function callPeerWithMoves(
    rec: OutboundRecord,
    op: "followup" | "stop" | "status",
    body: Record<string, unknown>,
  ): Promise<PeerJsonResult> {
    let last: PeerJsonResult = {
      ok: false,
      status: 0,
      body: {},
      error: "no response",
      offline: false,
      transport: true,
    };
    for (let hop = 0; hop < 6; hop++) {
      if (rec.movedUnpaired) {
        const destId = rec.movedToMachineId || "";
        const row = destId && destId !== deps.self().id
          ? deps.machineList().machines.find((m) => String(m.id) === destId)
          : destId === deps.self().id
            ? { id: destId, name: selfName() }
            : undefined;
        if (!row) {
          const message = movedUnpairedMessage(rec);
          return {
            ok: false,
            status: 409,
            body: { ok: false, code: "helper_moved_unpaired", movedTo: destId, error: message },
            error: message,
            offline: false,
            transport: false,
          };
        }
        rec.movedFromMachineId = rec.machineId;
        rec.movedFromMachineName = rec.machineName;
        rec.machineId = destId;
        rec.machineName = typeof row.name === "string" ? row.name : rec.movedToMachineName || destId;
        delete rec.movedToMachineId;
        delete rec.movedToMachineName;
        delete rec.movedUnpaired;
        save();
      }
      last = await callPeerOp(rec, op, body);
      if (last.status === 409 && last.body.code === "helper_moved") {
        const followed = await followHelperMove(rec, last);
        if (!followed.followed) {
          const message = followed.message || movedUnpairedMessage(rec);
          return {
            ok: false,
            status: 409,
            body: { ok: false, code: "helper_moved_unpaired", error: message },
            error: message,
            offline: false,
            transport: false,
          };
        }
        continue;
      }
      return last;
    }
    return last;
  }

  // ---- start ---------------------------------------------------------------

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
    const res = rec.machineId === self.id
      ? peerResultToJson(await peerCore.start(self.id, payload))
      : await peerRpc.postJson(rec.machineId, "/api/webui/remote-agent/peer/start", payload);
    if (res.ok && res.body.ok === true) return { kind: "ok", data: res.body };
    if (res.offline) return { kind: "offline", error: res.error || "machine is offline" };
    if (res.transport) return { kind: "retry", error: res.error || "peer request failed" };
    if (res.status >= 400 && res.status < 500) {
      const availableModels = Array.isArray(res.body.availableModels)
        ? res.body.availableModels.filter((x): x is string => typeof x === "string")
        : undefined;
      return {
        kind: "refusal",
        status: res.status,
        error: res.error || "start refused (" + res.status + ")",
        ...(typeof res.body.code === "string" ? { code: res.body.code } : {}),
        ...(availableModels ? { availableModels } : {}),
      };
    }
    return { kind: "retry", error: res.error || "HTTP " + res.status };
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
    lines.push("It runs in the background; the final result will arrive in this chat. Do not start another copy.");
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

  function errorResponseOf(status: number, body: Record<string, unknown>): Response {
    return Response.json(body, { status });
  }

  async function agentStart(req: Request): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const parentSessionID = str(body.sessionID, 200);
    const requestId = str(body.requestId, 240);
    const machine = str(body.machine, 200);
    const agent = str(body.agent, 200);
    const description = str(body.description, 300) || agent || "remote helper";
    const prompt = typeof body.prompt === "string" ? body.prompt.slice(0, MAX_PROMPT_CHARS) : "";
    const directory = str(body.directory, 2000);
    if (!/^ses/.test(parentSessionID)) return Response.json({ error: "sessionID is required" }, { status: 400 });
    if (!requestId) return Response.json({ error: "requestId is required" }, { status: 400 });
    if (!machine) return Response.json({ error: "machine is required" }, { status: 400 });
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
          { error: "remote helper chain limit reached: a helper started remotely may start at most one more level" },
          { status: 409 },
        );
      }

      const modelSpec = await resolveCallerModel(parentSessionID, agent, body.model);
      const project = await inspectCallerProject(parentSessionID);
      const modelString = formatModel(modelSpec);
      const auto = machine === "auto";
      const tried = new Set<string>();
      let lastRefusal: { status: number; error: string; code?: string; availableModels?: string[] } | null = null;
      const deadline = Date.now() + START_QUEUE_TIMEOUT_MS;

      for (;;) {
        const selected = await deps.selectAgentTarget(machine, parentSessionID, auto ? tried : undefined);
        if (!selected.ok) {
          if (
            auto &&
            selected.status === 409 &&
            (selected.code === "no_room" || selected.code === "machine_busy") &&
            !lastRefusal &&
            Date.now() < deadline
          ) {
            await sleep(500);
            continue;
          }
          if (
            auto &&
            lastRefusal &&
            (selected.code === "exhausted" || selected.code === "no_room" || selected.code === "machine_busy")
          ) {
            return errorResponseOf(lastRefusal.status, {
              error: lastRefusal.error,
              ...(lastRefusal.code ? { code: lastRefusal.code } : {}),
              ...(lastRefusal.availableModels ? { availableModels: lastRefusal.availableModels } : {}),
            });
          }
          if (!auto && selected.status === 409 && Date.now() < deadline) {
            await sleep(500);
            continue;
          }
          return Response.json({ error: selected.error }, { status: selected.status });
        }
        if (selected.self) {
          if (selected.reservationId) deps.releaseReservation(selected.reservationId);
          return Response.json({ ok: true, local: true });
        }

        if (auto) {
          const pre = await callRemotePreflight(selected.machineId, {
            callerParentSessionID: parentSessionID,
            agent,
            description,
            prompt,
            ...(modelString ? { model: modelString } : {}),
            ...(directory ? { directory } : {}),
            ...(project ? { project } : {}),
          });
          if (!(pre.ok && pre.body.ok === true)) {
            if (selected.reservationId) deps.releaseReservation(selected.reservationId);
            tried.add(selected.machineId);
            if (pre.status >= 400 && pre.status < 500) {
              const avail = Array.isArray(pre.body.availableModels)
                ? pre.body.availableModels.filter((x): x is string => typeof x === "string")
                : undefined;
              lastRefusal = {
                status: pre.status,
                error: pre.error || "start refused (" + pre.status + ")",
                ...(typeof pre.body.code === "string" ? { code: pre.body.code } : {}),
                ...(avail ? { availableModels: avail } : {}),
              };
            }
            continue;
          }
        }

        const now = Date.now();
        const rec: OutboundRecord = {
          requestId,
          parentSessionID,
          machineId: selected.machineId,
          machineName: selected.machineName,
          agent,
          description,
          ...(modelString ? { model: modelString } : {}),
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
          if (auto) {
            tried.add(selected.machineId);
            lastRefusal = res;
            continue;
          }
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
        save();
        void tick();
        return Response.json(
          { error: "could not confirm start on " + rec.machineName + ": " + res.error, retry: true },
          { status: 502 },
        );
      }
    });
  }

  // ---- follow-up, stop, status, read, lookup ------------------------------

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

  function trimTurns(rec: OutboundRecord): void {
    const turns = Object.values(rec.turns);
    if (turns.length < MAX_TURNS_PER_RECORD) return;
    const removable = turns
      .filter((t) => t.id !== "start" && t.id !== rec.activeTurnId && t.state !== "running")
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const t of removable.slice(0, turns.length - MAX_TURNS_PER_RECORD + 1)) delete rec.turns[t.id];
  }

  async function agentFollowup(req: Request): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const helperSessionID = str(body.helperSessionID, 200) || str(body.sessionID, 200);
    const parentSessionID = str(body.parentSessionID, 200);
    const text = typeof body.text === "string" ? body.text.slice(0, MAX_PROMPT_CHARS) : "";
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
        machineId: rec.machineId,
        machineName: rec.machineName,
        status: "running",
        state: existing.sent ? "running" : rec.state === "offline" ? "queued" : existing.state,
        requestId: followupId,
        output: existing.sent
          ? "Follow-up sent to remote helper " + helperSessionID + " on " + machineLabel(rec) + "."
          : "Remote machine " + rec.machineName + " is offline; follow-up queued and will be sent when it returns.",
      });
    }
    trimTurns(rec);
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
    let httpStatus = 200;
    let bodyError = "";
    if (rec.remoteSessionID) {
      const sent = await withLock(rec.requestId, async () =>
        callPeerWithMoves(rec, "followup", {
          requestId: rec.requestId,
          followupId: turn.id,
          helperSessionID: rec.remoteSessionID,
          text: turn.text ?? "",
        }),
      );
      if (sent.ok && sent.body.ok === true) {
        turn.sent = true;
        delete turn.text;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
        sentNote = "Follow-up sent to remote helper " + helperSessionID + " on " + machineLabel(rec) + ".";
      } else if (sent.offline || sent.transport) {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        sentNote =
          "Remote machine " + rec.machineName + " is offline; follow-up queued and will be sent when it returns.";
      } else {
        const message =
          sent.body.code === "helper_moved_unpaired"
            ? sent.error || movedUnpairedMessage(rec)
            : sent.error || "follow-up failed";
        turn.state = "error";
        turn.error = message;
        delete turn.text;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
        await withLock(rec.requestId, async () => deliverTurnResult(rec, turn));
        sentNote = message;
        if (sent.status === 409 || sent.status === 404) {
          httpStatus = sent.status;
          bodyError = message;
        }
      }
    }
    void tick();
    return Response.json(
      {
        ...(bodyError ? { ok: false, error: bodyError } : { ok: true }),
        sessionID: helperSessionID,
        machineId: rec.machineId,
        machineName: rec.machineName,
        ...(rec.movedFromMachineName ? { movedFrom: rec.movedFromMachineName } : {}),
        status: "running",
        state: turn.sent ? "running" : rec.state === "offline" ? "queued" : turn.state,
        requestId: followupId,
        output: sentNote,
      },
      { status: httpStatus },
    );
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
    let errorText = "";
    if (rec.remoteSessionID) {
      const res = await callPeerWithMoves(rec, "stop", {
        requestId: rec.requestId,
        helperSessionID: rec.remoteSessionID,
      });
      if (res.ok && res.body.ok === true) {
        stopped = true;
        rec.stopSent = true;
        rec.updatedAt = Date.now();
        save();
      } else if (res.offline || res.transport) {
        offline = true;
        rec.state = "offline";
        save();
      } else {
        errorText = res.body.code === "helper_moved_unpaired"
          ? res.error || movedUnpairedMessage(rec)
          : res.error || "could not stop remote helper";
        if (res.status === 409 || res.status === 404) {
          rec.stopSent = true;
          rec.error = errorText;
          rec.updatedAt = Date.now();
          save();
          void tick();
          return Response.json(
            {
              ok: false,
              error: errorText,
              sessionID: rec.remoteSessionID,
              machineId: rec.machineId,
              machineName: rec.machineName,
              ...(rec.movedToMachineName ? { movedTo: rec.movedToMachineId, movedToName: rec.movedToMachineName } : {}),
              stopped: false,
              queued: false,
              offline: false,
              state: "error",
              output: errorText,
            },
            { status: res.status },
          );
        }
      }
    }
    void tick();
    return Response.json({
      ok: true,
      sessionID: rec.remoteSessionID,
      machineId: rec.machineId,
      machineName: rec.machineName,
      ...(rec.movedFromMachineName ? { movedFrom: rec.movedFromMachineName } : {}),
      stopped,
      queued: !stopped,
      offline,
      state: stopped ? "stop requested" : offline ? "stop queued" : "stop queued",
      output: stopped
        ? "Stop requested for remote helper " + (rec.remoteSessionID ?? "") + " on " + machineLabel(rec) + "."
        : errorText || "Remote machine " + rec.machineName + " is offline; stop queued until it returns.",
    });
  }

  function helperView(rec: OutboundRecord): Record<string, unknown> {
    return {
      requestId: rec.requestId,
      parentSessionID: rec.parentSessionID,
      machineId: rec.machineId,
      machineName: rec.machineName,
      ...(rec.movedFromMachineId ? { movedFromMachineId: rec.movedFromMachineId } : {}),
      ...(rec.movedFromMachineName ? { movedFromMachineName: rec.movedFromMachineName } : {}),
      ...(rec.movedToMachineId ? { movedToMachineId: rec.movedToMachineId } : {}),
      ...(rec.movedToMachineName ? { movedToMachineName: rec.movedToMachineName } : {}),
      ...(rec.movedUnpaired ? { movedUnpaired: true } : {}),
      sessionID: rec.remoteSessionID ?? null,
      folder: rec.folder ?? null,
      git: rec.git ?? null,
      model: rec.model ?? null,
      state: rec.state,
      online: rec.state !== "offline",
      lastText: rec.lastText ?? null,
      error: rec.error ?? rec.readError ?? null,
      readError: rec.readError ?? null,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      turns: Object.values(rec.turns).map((t) => ({
        id: t.id,
        kind: t.kind,
        state: t.state,
        sent: t.sent,
        delivered: t.delivered,
        ...(t.delivery ? { delivery: t.delivery } : {}),
        ...(t.deliveredTo ? { deliveredTo: t.deliveredTo } : {}),
        finalText: t.finalText ?? null,
        error: t.error ?? null,
      })),
    };
  }

  function statusOutput(rec: OutboundRecord): string {
    const lines: string[] = [];
    if (rec.movedUnpaired) {
      lines.push(
        "Remote helper " + (rec.remoteSessionID ?? "(starting)") + ": " + movedUnpairedMessage(rec) + ".",
      );
    } else if (rec.state === "offline") {
      lines.push(
        "Remote helper " + (rec.remoteSessionID ?? "") + " on " + machineLabel(rec) + " is offline right now; waiting. Not starting another copy.",
      );
    } else {
      lines.push(
        "Remote helper " + (rec.remoteSessionID ?? "(starting)") + " on " + machineLabel(rec) + " — " + rec.state + ".",
      );
    }
    if (rec.readError) lines.push(rec.readError);
    if (rec.folder) lines.push("Folder: " + rec.folder);
    if (rec.git !== undefined) lines.push("Git: " + formatGit(rec.git));
    if (rec.model) lines.push("Model: " + rec.model);
    for (const t of Object.values(rec.turns)) {
      const label = t.kind === "start" ? "Result" : "Follow-up " + t.id;
      let mark = "";
      if (t.delivered) {
        mark = t.deliveredTo && t.deliveredTo !== deps.self().id ? " (delivered there)" : " (delivered)";
      } else if (t.delivery === "parent_deleted") {
        mark = " (calling chat was deleted; result kept here)";
      } else if (t.delivery === "parent_unlinked") {
        mark = " (calling chat moved to an unpaired machine; result kept here)";
      }
      lines.push(label + ": " + t.state + mark);
      if (t.finalText) lines.push(t.finalText);
      else if (t.error && t.state !== "completed") lines.push(t.error);
    }
    if (rec.lastText && !Object.values(rec.turns).some((t) => t.finalText === rec.lastText)) {
      lines.push("Last text:\n" + rec.lastText);
    }
    return lines.join("\n");
  }

  function findOutboundFromQuery(url: URL): OutboundRecord | null {
    const helper = url.searchParams.get("sessionID") ?? url.searchParams.get("helperSessionID") ?? "";
    const requestId = url.searchParams.get("requestId") ?? "";
    return findOutboundByHelper(helper, requestId);
  }

  async function refreshCompletedLocation(rec: OutboundRecord): Promise<void> {
    if (!rec.remoteSessionID) return;
    const res = await callPeerWithMoves(rec, "status", {
      requestId: rec.requestId,
      helperSessionID: rec.remoteSessionID,
      turns: Object.keys(rec.turns),
    });
    if (!res.ok) {
      if (res.body.code === "helper_moved_unpaired") {
        rec.error = res.error || movedUnpairedMessage(rec);
        rec.updatedAt = Date.now();
        save();
      }
      return;
    }
    const body = res.body;
    let changed = false;
    if (typeof body.folder === "string" && body.folder && body.folder !== rec.folder) {
      rec.folder = body.folder;
      changed = true;
    }
    if (typeof body.model === "string" && body.model && body.model !== rec.model) {
      rec.model = body.model;
      changed = true;
    }
    if (typeof body.lastText === "string") {
      const capped = capResultText(body.lastText, rec.machineName, rec.remoteSessionID);
      if (capped !== rec.lastText) {
        rec.lastText = capped;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "readError")) {
      const nextReadError = typeof body.readError === "string" && body.readError ? body.readError.slice(0, 500) : undefined;
      if (nextReadError !== rec.readError) {
        if (nextReadError) rec.readError = nextReadError;
        else delete rec.readError;
        changed = true;
      }
    }
    if (body.git && typeof body.git === "object") rec.git = body.git as typeof rec.git;
    else if (body.git === null && rec.git !== null) rec.git = null;
    if (changed) {
      rec.updatedAt = Date.now();
      save();
    }
  }

  async function refreshOutbound(rec: OutboundRecord): Promise<void> {
    await withLock(rec.requestId, async () => {
      if (needsWork(rec)) await processRecord(rec);
      else await refreshCompletedLocation(rec);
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
    return Response.json({ ok: true, text, state: rec.state, helper: helperView(rec), output: statusOutput(rec) });
  }

  async function agentLookup(req: Request, url: URL): Promise<Response> {
    if (req.method.toUpperCase() !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
    const rec = findOutboundFromQuery(url);
    return Response.json({ ok: true, found: !!rec, ...(rec ? { helper: helperView(rec) } : {}) });
  }

  // ---- result delivery (caller side) ----------------------------------------

  async function deliverSynthetic(
    rec: OutboundRecord,
    id: string,
    text: string,
    description: string,
    metadata: Record<string, unknown>,
  ): Promise<DeliveryResult> {
    let targetId = deps.self().id;
    for (let hop = 0; hop < 6; hop++) {
      if (targetId === deps.self().id) {
        const mark = marks.markOf(rec.parentSessionID);
        if (mark?.movedTo && mark.movedTo !== deps.self().id) {
          targetId = mark.movedTo;
          continue;
        }
        const res = await engine.json(
          "/api/session/" + encodeURIComponent(rec.parentSessionID) + "/synthetic",
          jsonInit("POST", { id, text, description, metadata, resume: true }),
        );
        if (res.ok) return { status: "ok", machineId: targetId };
        if (res.status === 404) return { status: "deleted" };
        if (res.status === 409) {
          const d = res.data && typeof res.data === "object" && !Array.isArray(res.data)
            ? (res.data as Record<string, unknown>)
            : {};
          const movedTo = str(d.movedTo, 200) || str((d.data as Record<string, unknown> | undefined)?.movedTo, 200);
          if (movedTo) {
            targetId = movedTo;
            continue;
          }
        }
        return { status: "retry" };
      }
      const row = deps.machineList().machines.find((m) => String(m.id) === targetId);
      if (!row) {
        return {
          status: "unlinked",
          machineId: targetId,
          message: "calling chat moved to " + targetId + ", which is not paired with this machine; result kept here",
        };
      }
      const res = await peerRpc.postJson(targetId, "/api/webui/remote-agent/peer/deliver", {
        callerId: deps.self().id,
        parentSessionID: rec.parentSessionID,
        id,
        text,
        description,
        metadata,
      }, { timeoutMs: 30_000 });
      if (res.ok && res.body.ok === true) return { status: "ok", machineId: targetId };
      const code = str(res.body.code, 100);
      if (res.status === 409 && code === "session_moved") {
        const movedTo = str(res.body.movedTo, 200);
        if (movedTo) {
          targetId = movedTo;
          continue;
        }
      }
      if (res.status === 404 && code === "session_not_found") return { status: "deleted" };
      if (res.status === 404) {
        return {
          status: "unlinked",
          machineId: targetId,
          message: "calling chat is not available on " + targetId + "; result kept here",
        };
      }
      return { status: "retry" };
    }
    return { status: "retry" };
  }

  async function deliverTurnResult(rec: OutboundRecord, turn: OutboundTurn): Promise<boolean> {
    if (turn.delivered || turn.delivery) return true;
    if (turn.state === "running") return false;
    const state = turn.state === "completed" ? "completed" : "error";
    const header =
      '<background-result kind="subagent" sessionID="' +
      escapeAttr(rec.remoteSessionID ?? "") +
      '" state="' +
      state +
      '" description="' +
      escapeAttr(rec.description) +
      '">';
    const lines: string[] = [
      header,
      "Machine: " + machineLabel(rec),
      "Folder: " + (rec.folder ?? "unknown"),
      "Git: " + formatGit(rec.git),
    ];
    if (turn.kind === "followup") lines.push("Follow-up: " + turn.id);
    if (turn.state === "interrupted") lines.push("Stopped: the remote helper was interrupted.");
    if (turn.state === "completed") {
      const raw = turn.finalText && turn.finalText.length > 0 ? turn.finalText : "(no final text)";
      lines.push(capResultText(raw, rec.machineName, rec.remoteSessionID));
    } else {
      lines.push(turn.error || turn.finalText || "remote helper failed");
    }
    lines.push("</background-result>");
    const text = lines.join("\n");
    const id = deterministicMsgId("r", deps.self().id, rec.requestId, turn.id);
    const result = await deliverSynthetic(rec, id, text, rec.description, {
      source: "webui-remote-agent",
      childID: rec.remoteSessionID ?? null,
      requestId: rec.requestId,
      turnId: turn.id,
      machine: rec.machineId,
      machineName: rec.machineName,
      folder: rec.folder ?? null,
      git: rec.git ?? null,
      state: turn.state,
    });
    if (result.status === "ok") {
      turn.delivered = true;
      turn.deliveredTo = result.machineId;
      turn.updatedAt = Date.now();
      rec.updatedAt = turn.updatedAt;
      save();
      return true;
    }
    if (result.status === "deleted" || result.status === "unlinked") {
      turn.delivery = result.status === "deleted" ? "parent_deleted" : "parent_unlinked";
      if (result.message && !turn.error) turn.error = result.message;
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
      "Waiting for " + rec.machineName + " (" + rec.machineId + ") — remote helper " +
      (rec.remoteSessionID ?? rec.description) +
      " is offline; still waiting, not starting another copy.";
    const result = await deliverSynthetic(rec, id, notice, "Remote helper waiting", {
      source: "webui-remote-agent-offline",
      requestId: rec.requestId,
      machine: rec.machineId,
    });
    if (result.status !== "retry") {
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
      if (turn.kind === "followup" && !turn.sent) return true;
      if (turn.state === "running") return true;
      if (!turn.delivered && !turn.delivery) return true;
    }
    return false;
  }

  function applyFinalTurnState(rec: OutboundRecord): void {
    const turns = Object.values(rec.turns);
    if (turns.some((t) => t.state === "running")) {
      if (rec.state !== "offline") rec.state = "running";
      return;
    }
    const last = turns.slice().sort((a, b) => a.createdAt - b.createdAt).at(-1);
    if (!last) return;
    rec.state =
      last.state === "completed"
        ? "completed"
        : last.state === "interrupted"
          ? "cancelled"
          : last.state === "error"
            ? "failed"
            : "running";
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
      const res = await callPeerWithMoves(rec, "stop", {
        requestId: rec.requestId,
        helperSessionID: rec.remoteSessionID,
      });
      if (res.ok && res.body.ok === true) {
        rec.stopSent = true;
        rec.updatedAt = Date.now();
        save();
      } else if (res.offline || res.transport) {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        return;
      } else if (res.status >= 400 && res.status < 500) {
        rec.stopSent = true;
        rec.error =
          res.body.code === "helper_moved_unpaired"
            ? res.error || movedUnpairedMessage(rec)
            : res.error || "stop failed";
        rec.updatedAt = Date.now();
        save();
      }
    }

    for (const turn of Object.values(rec.turns)) {
      if (turn.kind !== "followup" || turn.sent || turn.state !== "running") continue;
      const sent = await callPeerWithMoves(rec, "followup", {
        requestId: rec.requestId,
        followupId: turn.id,
        helperSessionID: rec.remoteSessionID,
        text: turn.text ?? "",
      });
      if (sent.ok && sent.body.ok === true) {
        turn.sent = true;
        delete turn.text;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
      } else if (sent.offline || sent.transport) {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        await notifyOffline(rec);
        return;
      } else {
        const message =
          sent.body.code === "helper_moved_unpaired"
            ? sent.error || movedUnpairedMessage(rec)
            : sent.error || "follow-up failed";
        turn.state = "error";
        turn.error = message;
        delete turn.text;
        turn.updatedAt = Date.now();
        rec.updatedAt = turn.updatedAt;
        save();
        await deliverTurnResult(rec, turn);
      }
    }

    for (const turn of Object.values(rec.turns)) {
      if (turn.state === "running" || turn.delivered || turn.delivery) continue;
      await deliverTurnResult(rec, turn);
    }
    const pending = Object.values(rec.turns).filter((t) => t.state === "running" && !t.delivered && !t.delivery);
    if (pending.length === 0) {
      const before = rec.state;
      applyFinalTurnState(rec);
      if (rec.state !== before) {
        rec.updatedAt = Date.now();
        save();
      }
      return;
    }

    const res = await callPeerWithMoves(rec, "status", {
      requestId: rec.requestId,
      helperSessionID: rec.remoteSessionID,
      turns: Object.keys(rec.turns),
    });
    if (!res.ok) {
      if (res.body.code === "helper_moved_unpaired") {
        const message = res.error || movedUnpairedMessage(rec);
        rec.error = message;
        for (const turn of pending) {
          turn.state = "error";
          turn.error = message;
          turn.updatedAt = Date.now();
          await deliverTurnResult(rec, turn);
        }
        rec.state = "failed";
        rec.updatedAt = Date.now();
        save();
        return;
      }
      if (res.offline || res.transport) {
        rec.state = "offline";
        rec.updatedAt = Date.now();
        save();
        await notifyOffline(rec);
        return;
      }
      if (res.status === 404) {
        const message = "remote helper session was not found on " + rec.machineName;
        for (const turn of pending) {
          turn.state = "error";
          turn.error = message;
          turn.updatedAt = Date.now();
          await deliverTurnResult(rec, turn);
        }
        rec.state = "failed";
        rec.updatedAt = Date.now();
        save();
        return;
      }
      return;
    }

    const body = res.body;
    let changed = false;
    if (typeof body.folder === "string" && body.folder && body.folder !== rec.folder) {
      rec.folder = body.folder;
      changed = true;
    }
    if (typeof body.machineName === "string" && body.machineName && body.machineName !== rec.machineName && !rec.movedUnpaired) {
      rec.machineName = body.machineName;
      changed = true;
    }
    if (typeof body.model === "string" && body.model && body.model !== rec.model) {
      rec.model = body.model;
      changed = true;
    }
    if (typeof body.lastText === "string") {
      const capped = capResultText(body.lastText, rec.machineName, rec.remoteSessionID);
      if (capped !== rec.lastText) {
        rec.lastText = capped;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "readError")) {
      const nextReadError = typeof body.readError === "string" && body.readError ? body.readError.slice(0, 500) : undefined;
      if (nextReadError !== rec.readError) {
        if (nextReadError) rec.readError = nextReadError;
        else delete rec.readError;
        changed = true;
      }
    }
    if (body.git && typeof body.git === "object") rec.git = body.git as typeof rec.git;
    else if (body.git === null && rec.git !== null) rec.git = null;
    const turns = body.turns && typeof body.turns === "object" && !Array.isArray(body.turns)
      ? (body.turns as Record<string, unknown>)
      : {};
    for (const turn of pending) {
      const st = turns[turn.id];
      if (!st || typeof st !== "object" || Array.isArray(st)) continue;
      const s = st as Record<string, unknown>;
      const tstate = s.state;
      if (tstate === "completed" || tstate === "error" || tstate === "interrupted") {
        turn.state = tstate;
        if (typeof s.finalText === "string") {
          turn.finalText = capResultText(s.finalText, rec.machineName, rec.remoteSessionID);
        }
        if (typeof s.error === "string") turn.error = s.error;
        turn.updatedAt = Date.now();
        changed = true;
        await deliverTurnResult(rec, turn);
      }
    }
    const before = rec.state;
    applyFinalTurnState(rec);
    if (rec.state !== before) changed = true;
    if (changed) {
      rec.updatedAt = Date.now();
      save();
    }
  }

  function tick(): Promise<void> {
    if (ticking || disposed || !started) return Promise.resolve();
    ticking = true;
    return (async () => {
      try {
        confirmations.prune();
        for (const rec of Object.values(state.outbound)) {
          if (disposed) break;
          if (!needsWork(rec)) continue;
          try {
            await withLock(rec.requestId, async () => {
              if (state.outbound[rec.requestId] !== rec) return;
              await processRecord(rec);
            });
          } catch (err) {
            console.warn("[webui] remote-agent monitor error:", err instanceof Error ? err.message : String(err));
          }
        }
      } finally {
        ticking = false;
      }
    })();
  }

  // ---- confirmations (config tools) ----------------------------------------

  function confirmationSummary(action: string, params: Record<string, string>): string | null {
    if (action === "machine_invite") return "Create a one-time pairing invite for this machine";
    if (action === "machine_join") {
      const decoded = decodeInvite(params.invite || "");
      if (!decoded) return null;
      const label = decoded.name + " (" + decoded.id + ")";
      return "Pair this machine with " + label + " using the given invite";
    }
    if (action === "machine_rename") {
      const name = (params.name || "").trim();
      if (!name || name.length > 100) return null;
      return "Rename this machine to " + name;
    }
    if (action === "machine_unpair") {
      const raw = (params.machine || "").trim();
      if (!raw) return null;
      const row = deps.machineList().machines.find((m) => String(m.id) === raw || String(m.name ?? "").toLowerCase() === raw.toLowerCase());
      const label = row ? String(row.name ?? raw) + " (" + String(row.id) + ")" : raw;
      return "Unpair " + label + " from this machine";
    }
    return null;
  }

  async function confirmationAsk(req: Request): Promise<Response> {
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const action = str(body.action, 60);
    const sessionID = str(body.sessionID, 200);
    if (!(CONFIG_ACTIONS as readonly string[]).includes(action)) {
      return Response.json({ error: "unknown confirmation action" }, { status: 400 });
    }
    if (!/^ses/.test(sessionID)) return Response.json({ error: "sessionID is required" }, { status: 400 });
    const rawParams = body.params && typeof body.params === "object" && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {};
    const params: Record<string, string> = {};
    if (action === "machine_join") {
      const invite = str(rawParams.invite, 4000);
      if (!invite) return Response.json({ error: "invite is required" }, { status: 400 });
      params.invite = invite;
    } else if (action === "machine_rename") {
      const name = typeof rawParams.name === "string" ? rawParams.name.trim() : "";
      if (!name) return Response.json({ error: "name is required" }, { status: 400 });
      if (name.length > 100) return Response.json({ error: "name must be 1-100 characters" }, { status: 400 });
      params.name = name;
    } else if (action === "machine_unpair") {
      const machine = str(rawParams.machine, 200);
      if (!machine) return Response.json({ error: "machine is required" }, { status: 400 });
      const row = deps.machineList().machines.find((m) =>
        String(m.id) === machine || String(m.name ?? "").toLowerCase() === machine.toLowerCase());
      if (!row) return Response.json({ error: "unknown paired machine: " + machine }, { status: 400 });
      params.machine = String(row.id);
    }
    const summary = confirmationSummary(action, params);
    if (!summary) return Response.json({ error: "invalid confirmation parameters" }, { status: 400 });
    const info = await engine.sessionInfo(sessionID);
    const chatTitle = info && typeof info.title === "string" ? info.title : "";
    const self = deps.self();
    let rec: ConfirmationRecord;
    try {
      rec = confirmations.ask({
        action: action as ConfirmationRecord["action"],
        params,
        summary,
        machineId: self.id,
        machineName: self.name,
        sessionID,
        chatTitle,
      });
    } catch (err) {
      if (!(err instanceof ConfirmationLimitError)) throw err;
      return Response.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return Response.json({
      ok: true,
      id: rec.id,
      status: "pending",
      summary,
      machineId: self.id,
      machineName: self.name,
      sessionID,
      chatTitle,
      expiresAt: rec.expiresAt,
    });
  }

  function confirmationAgentGet(id: string): Response {
    const rec = confirmations.get(id);
    if (!rec) return Response.json({ error: "unknown confirmation" }, { status: 404 });
    if (rec.status === "pending" || (rec.status === "approved" && rec.executing)) {
      return Response.json({ ok: true, id: rec.id, status: "pending", expiresAt: rec.expiresAt });
    }
    if (rec.status === "unclear") {
      return Response.json({ ok: false, id: rec.id, status: "unclear", error: "unclear, please check whether the action was carried out" }, { status: 409 });
    }
    if (rec.status === "expired") {
      return Response.json(
        { ok: false, id: rec.id, status: "expired", error: "confirmation expired after 10 minutes" },
        { status: 410 },
      );
    }
    if (rec.status === "denied") {
      return Response.json(
        { ok: false, id: rec.id, status: "denied", error: "the user denied the request" },
        { status: 403 },
      );
    }
    if (rec.ok === false) {
      return Response.json({
        ok: false,
        id: rec.id,
        status: "approved",
        resultOk: false,
        error: rec.error || "action failed",
      });
    }
    return Response.json({
      ok: true,
      id: rec.id,
      status: "approved",
      resultOk: true,
      output: rec.output || "Approved.",
      ...(rec.data !== undefined ? { data: rec.data } : {}),
    });
  }

  async function parseResponseJson(res: Response): Promise<Record<string, unknown>> {
    try {
      const raw: unknown = await res.json();
      return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  async function executeConfirmation(rec: ConfirmationRecord): Promise<ConfirmOutcome> {
    const p = rec.params;
    let res: Response;
    if (rec.action === "machine_invite") {
      const url = new URL("http://127.0.0.1:" + deps.port + "/api/webui/machines/invite");
      const req = new Request(url, { method: "POST" });
      res = deps.configInvite(req, url);
    } else if (rec.action === "machine_join") {
      res = await deps.configJoin(p.invite || "");
    } else if (rec.action === "machine_rename") {
      res = await deps.configRename(p.name || "");
    } else {
      res = await deps.configUnpair(p.machine || "");
    }
    const data = await parseResponseJson(res);
    if (!res.ok) {
      return { ok: false, error: str(data.error, 1000) || "HTTP " + res.status };
    }
    if (rec.action === "machine_invite") {
      const expires =
        typeof data.expiresAt === "number" ? new Date(data.expiresAt).toISOString() : "in 10 minutes";
      return {
        ok: true,
        data,
        output:
          "Pairing invite created. Give this invite code to the other machine: " +
          String(data.invite) +
          " (expires " +
          expires +
          ").",
      };
    }
    if (rec.action === "machine_join") {
      const machine = data.machine && typeof data.machine === "object" && !Array.isArray(data.machine)
        ? (data.machine as Record<string, unknown>)
        : {};
      const joined = typeof machine.name === "string" && machine.name ? machine.name : p.invite || "the machine";
      return { ok: true, data, output: "Joined " + joined + ". This machine and " + joined + " are now paired." };
    }
    if (rec.action === "machine_rename") {
      const self = data.self && typeof data.self === "object" && !Array.isArray(data.self)
        ? (data.self as Record<string, unknown>)
        : {};
      const renamed = typeof self.name === "string" && self.name ? self.name : p.name || "";
      return { ok: true, data, output: "Machine renamed to " + renamed + "." };
    }
    const note =
      data.notified === true
        ? " The other side confirmed the unpair."
        : " Local access is removed; the other side will be told when reachable.";
    return { ok: true, data, output: "Unpaired " + (p.machine || "") + "." + note };
  }

  async function handleBrowserRoute(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname;
    if (!path.startsWith("/api/webui/remote-agent/confirmations")) return null;
    const method = req.method.toUpperCase();
    if (path === "/api/webui/remote-agent/confirmations") {
      if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      return Response.json({ confirmations: confirmations.listPending() });
    }
    const match = /^\/api\/webui\/remote-agent\/confirmations\/([^/]+)$/.exec(path);
    if (!match) return Response.json({ error: "not found" }, { status: 404 });
    if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
    let id: string;
    try {
      id = decodeURIComponent(match[1]!);
    } catch {
      return Response.json({ error: "invalid confirmation id" }, { status: 400 });
    }
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const decision = str(parsed.body.decision, 20);
    if (decision !== "approve" && decision !== "deny") {
      return Response.json({ error: "decision must be approve or deny" }, { status: 400 });
    }
    const result = await confirmations.decide(id, decision, executeConfirmation);
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
    return Response.json({
      ok: true,
      id: result.record.id,
      status: result.record.status,
      resultOk: result.record.ok,
      ...(result.record.error ? { error: result.record.error } : {}),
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
    if (path === "/api/webui/remote-agent/agent/confirm/ask") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return confirmationAsk(req);
    }
    const confirmMatch = /^\/api\/webui\/remote-agent\/agent\/confirm\/([^/]+)$/.exec(path);
    if (confirmMatch) {
      if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      let id: string;
      try {
        id = decodeURIComponent(confirmMatch[1]!);
      } catch {
        return Response.json({ error: "invalid confirmation id" }, { status: 400 });
      }
      return confirmationAgentGet(id);
    }
    if (path === "/api/webui/remote-agent/agent/reservations/release") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const parsed = await readJson(req);
      if (!parsed.ok) return parsed.response;
      const id = str(parsed.body.id, 200);
      if (!id) return Response.json({ error: "id is required" }, { status: 400 });
      deps.releaseReservation(id);
      return Response.json({ ok: true });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async function handlePeerRoute(
    req: Request,
    url: URL,
    peer: { id: string; encrypted: boolean },
  ): Promise<Response> {
    if (!peer || typeof peer.id !== "string" || !peer.id) {
      return Response.json({ error: "peer identity is required" }, { status: 403 });
    }
    if (req.method.toUpperCase() !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
    const path = url.pathname;
    const parsed = await readJson(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    let result: { status: number; body: Record<string, unknown> } | null = null;
    if (path === "/api/webui/remote-agent/peer/start") result = await peerCore.start(peer.id, body);
    else if (path === "/api/webui/remote-agent/peer/preflight") result = await peerCore.preflight(peer.id, body);
    else if (path === "/api/webui/remote-agent/peer/followup") result = await peerCore.followup(peer.id, body);
    else if (path === "/api/webui/remote-agent/peer/stop") result = await peerCore.stop(peer.id, body);
    else if (path === "/api/webui/remote-agent/peer/status") result = await peerCore.status(peer.id, body);
    else if (path === "/api/webui/remote-agent/peer/deliver") result = await peerCore.deliver(peer.id, body);
    if (!result) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(result.body, { status: result.status });
  }

  async function notifyUnclearConfirmations(): Promise<void> {
    for (const rec of confirmations.listUnclear()) {
      if (!rec.sessionID) continue;
      const text = "Confirmation unclear, please check: \"" + rec.summary + "\" was interrupted by a restart; it was not run again and will not be retried.";
      await engine.json("/api/session/" + encodeURIComponent(rec.sessionID) + "/synthetic", jsonInit("POST", {
        id: deterministicMsgId("u", deps.self().id, rec.id), text, description: "Confirmation unclear",
        metadata: { source: "webui-remote-confirmation", id: rec.id }, resume: true,
      }));
    }
  }

  function sync(): void {
    if (disposed) return;
    const paired = deps.machineList().machines.length > 0;
    if (!paired) {
      if (timer) { clearInterval(timer); timer = null; }
      return;
    }
    if (!started || timer) return;
    timer = setInterval(() => { void tick(); }, MONITOR_INTERVAL_MS);
    timer.unref?.();
    void tick();
  }

  function start(): void {
    if (started || disposed) return;
    started = true;
    for (const key of Object.keys(state.inbound)) {
      const rec = state.inbound[key];
      if (rec) inboundBySession.set(rec.sessionID, key);
    }
    void notifyUnclearConfirmations();
    sync();
  }

  function replayPendingConfirmation(): void {
    const pending = confirmations.listPending();
    if (pending.length > 0) deps.emitEvent?.({ type: "remote.confirmation", data: { id: pending[0]!.id, status: "pending", replay: true } });
  }

  function dispose(): void {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { handleAgentRoute, handlePeerRoute, handleBrowserRoute, start, sync, replayPendingConfirmation, dispose };
}
