/**
 * Machines — client data layer for a webui paired with other webui proxies.
 *
 * The proxy owns identity, pairing and links (`docs/reference/machines.md`);
 * this module owns what the browser knows about them:
 *
 *  - the machine list (`GET /api/webui/machines`, refreshed on
 *    `webui.machines.changed`),
 *  - which machine owns each visible session (filled by the store while it
 *    merges every online machine's session list),
 *  - the one URL-prefix rule used by the API client, shelf and terminal
 *    WebSocket building: `/api/webui/m/<id>/<path>` for remote targets,
 *    untouched for local ones,
 *  - the remembered machine for new sessions, moved-session marks and moves.
 *
 * No pairing ⇒ `useMachines()` reports `paired: false` and keeps the old UI:
 * only the single local machine list request is made, never any per-machine
 * session/catalog request.
 */
import { useEffect, useSyncExternalStore } from "react";

export type MachineNetworkMode = "all" | "tailscale" | "local";

export interface NetworkCutPeer {
  id: string;
  name: string;
  relayed?: boolean;
}

export interface MachineAddress {
  url: string;
  kind: string;
}

export interface MachineRoute {
  url: string;
  kind: string;
  at?: number;
}

export interface MachineOffline {
  code: string;
  text: string;
  since: number;
  detail?: string;
}

export type Machine = {
  id: string;
  name: string;
  online: boolean;
  via: string | null;
  encrypted: boolean;
  version: string | null;
  platform: string | null;
  home: string | null;
  lastSeen: number | null;
  self: boolean;
  /** Per-machine connection mode (only on self). */
  networkMode?: MachineNetworkMode;
  addresses?: MachineAddress[];
  route?: MachineRoute | null;
  offline?: MachineOffline | null;
  engineOk?: boolean | null;
  direct?: boolean;
  viaName?: string | null;
  viaReason?: string | null;
};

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

export interface MoveLimits {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  excludeImages?: boolean;
}

export interface Move {
  moveID: string;
  sessionID: string;
  from: string;
  to: string;
  fromName: string;
  toName: string;
  step: MoveStep | string;
  progress: number;
  error?: string;
  by: "user" | "agent";
  continue: boolean;
  instruction?: string;
  startedAt: number;
  updatedAt: number;
  cancelable: boolean;
  role?: "source" | "destination";
  backupPath?: string;
  bytesDone?: number;
  bytesTotal?: number;
  phase?: string;
  notTransferredPath?: string;
  notTransferredSummary?: string[];
  transferredSummary?: string[];
  olderCopies?: OlderCopyInfo[];
  /** Absolute path of a project folder left behind on the destination because it changed. */
  leftAt?: string;
  /** An import that did not finish may have left a copy on the destination. */
  unfinishedCopy?: boolean;
  /** A destination restore is pending and cannot succeed yet. */
  restoreBlock?: RestoreBlock;
  /** Optional limits chosen for this move. */
  limits?: MoveLimits;
  /** Alias for the not-sent summary used by the move worker (wt/move). */
  notSent?: string[];
}

export type RestoreBlockReason = "missing" | "damaged" | "refused" | "no-space";

export interface RestoreBlock {
  machineId: string;
  machineName: string;
  reason: RestoreBlockReason;
  backupPath: string;
  backupPaths?: string[];
}

export interface OlderCopyInfo {
  sessionID: string;
  originalID: string;
  title: string;
  location: string | null;
  parentID?: string;
}

export type MovedMark = { movedTo?: string; movedFrom?: string; at: number };

export type ConnectNoticeBy =
  | { kind: "you" }
  | { kind: "agent"; chatTitle: string | null }
  | { kind: "introduced"; machineName: string | null };

export interface ConnectNotice {
  id: string;
  machineId: string;
  machineName: string;
  at: number;
  encrypted: boolean;
  by: ConnectNoticeBy | null;
}

export interface MachinesSnapshot {
  self: Machine | null;
  machines: Machine[];
  connectNotices: ConnectNotice[];
  paired: boolean;
}

// ---- raw wire types -------------------------------------------------------

interface WireSelf {
  id: string;
  name: string;
  version?: string | null;
  platform?: string | null;
  home?: string | null;
  networkMode?: unknown;
}
interface WireMachine {
  id: string;
  name: string;
  online: boolean;
  via: string | null;
  encrypted: boolean;
  version?: string | null;
  platform?: string | null;
  home?: string | null;
  lastSeen?: number | null;
  addresses?: unknown;
  route?: unknown;
  offline?: unknown;
  engineOk?: unknown;
  direct?: unknown;
  viaName?: unknown;
  viaReason?: unknown;
}
interface WireConnectNotice {
  id?: unknown;
  machineId?: unknown;
  machineName?: unknown;
  at?: unknown;
  encrypted?: unknown;
  by?: unknown;
}
interface WireMachines {
  self?: WireSelf;
  machines?: WireMachine[];
  connectNotices?: WireConnectNotice[];
}

// ---- tiny local fetch helpers (machine routes stay local) -----------------

async function localJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.error) message = body.error;
      else if (body.message) message = body.message;
    } catch {
      /* non-JSON error body */
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function localPost<T>(path: string, body?: unknown): Promise<T> {
  return localJson<T>(path, {
    method: "POST",
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
}

// ---- machine list ---------------------------------------------------------

let snapshot: MachinesSnapshot = { self: null, machines: [], connectNotices: [], paired: false };
const listeners = new Set<() => void>();
let loaded = false;
let loading: Promise<void> | null = null;

function emit(): void {
  for (const fn of listeners) fn();
}

function sameNotice(a: ConnectNotice, b: ConnectNotice): boolean {
  const aDetail =
    a.by?.kind === "agent" ? a.by.chatTitle : a.by?.kind === "introduced" ? a.by.machineName : null;
  const bDetail =
    b.by?.kind === "agent" ? b.by.chatTitle : b.by?.kind === "introduced" ? b.by.machineName : null;
  return (
    a.id === b.id &&
    a.machineId === b.machineId &&
    a.machineName === b.machineName &&
    a.at === b.at &&
    a.encrypted === b.encrypted &&
    a.by?.kind === b.by?.kind &&
    aDetail === bDetail
  );
}

function toConnectNotice(raw: WireConnectNotice): ConnectNotice | null {
  if (
    typeof raw?.id !== "string" ||
    typeof raw.machineId !== "string" ||
    typeof raw.machineName !== "string" ||
    typeof raw.at !== "number"
  ) {
    return null;
  }
  let by: ConnectNoticeBy | null = null;
  if (raw.by && typeof raw.by === "object" && !Array.isArray(raw.by)) {
    const b = raw.by as Record<string, unknown>;
    if (b.kind === "you") by = { kind: "you" };
    else if (b.kind === "agent") {
      by = { kind: "agent", chatTitle: typeof b.chatTitle === "string" ? b.chatTitle : null };
    } else if (b.kind === "introduced") {
      by = { kind: "introduced", machineName: typeof b.machineName === "string" ? b.machineName : null };
    }
  }
  return {
    id: raw.id,
    machineId: raw.machineId,
    machineName: raw.machineName,
    at: raw.at,
    encrypted: raw.encrypted === true,
    by,
  };
}

function setMachines(next: MachinesSnapshot): void {
  const same =
    snapshot.paired === next.paired &&
    snapshot.self?.id === next.self?.id &&
    snapshot.self?.name === next.self?.name &&
    snapshot.self?.networkMode === next.self?.networkMode &&
    snapshot.machines.length === next.machines.length &&
    snapshot.machines.every((m, i) => {
      const n = next.machines[i];
      return (
        !!n &&
        m.id === n.id &&
        m.name === n.name &&
        m.online === n.online &&
        m.via === n.via &&
        m.viaName === n.viaName &&
        m.viaReason === n.viaReason &&
        m.encrypted === n.encrypted &&
        m.version === n.version &&
        m.platform === n.platform &&
        m.home === n.home &&
        m.lastSeen === n.lastSeen &&
        m.route?.url === n.route?.url &&
        m.engineOk === n.engineOk &&
        m.offline?.code === n.offline?.code &&
        m.offline?.text === n.offline?.text &&
        m.offline?.since === n.offline?.since &&
        m.offline?.detail === n.offline?.detail &&
        (m.addresses?.length ?? 0) === (n.addresses?.length ?? 0) &&
        (m.addresses ?? []).every((a, j) => a.url === n.addresses?.[j]?.url && a.kind === n.addresses?.[j]?.kind)
      );
    }) &&
    snapshot.connectNotices.length === next.connectNotices.length &&
    snapshot.connectNotices.every((n, i) => {
      const m = next.connectNotices[i];
      return !!m && sameNotice(n, m);
    });
  if (same) return;
  snapshot = next;
  emit();
  notifyFocusedMachineChanged();
}

function toOffline(raw: unknown): MachineOffline | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.code !== "string" || typeof o.text !== "string") return null;
  return {
    code: o.code,
    text: o.text,
    since: typeof o.since === "number" ? o.since : 0,
    ...(typeof o.detail === "string" && o.detail ? { detail: o.detail } : {}),
  };
}

function toMachine(m: WireMachine): Machine {
  const addresses: MachineAddress[] = [];
  if (Array.isArray(m.addresses)) {
    for (const raw of m.addresses) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const a = raw as Record<string, unknown>;
      if (typeof a.url !== "string" || typeof a.kind !== "string") continue;
      addresses.push({ url: a.url, kind: a.kind });
    }
  }
  let route: MachineRoute | null = null;
  if (m.route && typeof m.route === "object" && !Array.isArray(m.route)) {
    const r = m.route as Record<string, unknown>;
    if (typeof r.url === "string" && typeof r.kind === "string") {
      route = { url: r.url, kind: r.kind, ...(typeof r.at === "number" ? { at: r.at } : {}) };
    }
  }
  return {
    id: m.id,
    name: m.name,
    online: m.online === true,
    via: m.via ?? null,
    encrypted: m.encrypted === true,
    version: m.version ?? null,
    platform: m.platform ?? null,
    home: m.home ?? null,
    lastSeen: typeof m.lastSeen === "number" ? m.lastSeen : null,
    self: false,
    addresses,
    route,
    offline: toOffline(m.offline),
    engineOk: typeof m.engineOk === "boolean" ? m.engineOk : null,
    ...(typeof m.direct === "boolean" ? { direct: m.direct } : {}),
    ...(typeof m.viaName === "string" ? { viaName: m.viaName } : {}),
    ...(typeof m.viaReason === "string" ? { viaReason: m.viaReason } : {}),
  };
}

function applyWire(body: WireMachines): void {
  const selfRaw = body.self;
  const selfMode: MachineNetworkMode | undefined =
    selfRaw?.networkMode === "all" || selfRaw?.networkMode === "tailscale" || selfRaw?.networkMode === "local"
      ? selfRaw.networkMode
      : undefined;
  const self: Machine | null = selfRaw
    ? {
        id: selfRaw.id,
        name: selfRaw.name,
        online: true,
        via: null,
        encrypted: true,
        version: selfRaw.version ?? null,
        platform: selfRaw.platform ?? null,
        home: selfRaw.home ?? null,
        lastSeen: null,
        self: true,
        ...(selfMode ? { networkMode: selfMode } : {}),
      }
    : snapshot.self;
  const machines = Array.isArray(body.machines) ? body.machines.map(toMachine) : [];
  const connectNotices = Array.isArray(body.connectNotices)
    ? body.connectNotices
        .map((raw) => toConnectNotice(raw))
        .filter((n): n is ConnectNotice => n !== null)
    : [];
  const wasPaired = snapshot.paired;
  setMachines({ self, machines, connectNotices, paired: machines.length > 0 });
  // Once paired, warm the move/mark caches so hooks have data without waiting.
  if (machines.length > 0 && !wasPaired) {
    void refreshMoves();
    void refreshMoved();
  }
  const allowedIds = new Set(machines.map((m) => m.id));
  for (const [sid, mid] of [...learnedSessionMachines]) {
    if (mid !== null && !allowedIds.has(mid)) learnedSessionMachines.delete(sid);
  }
  for (const [sid, mid] of [...sessionMachines]) {
    if (typeof mid === "string" && !allowedIds.has(mid) && mid !== snapshot.self?.id) {
      sessionMachines.delete(sid);
    }
  }
  if (snapshot.self) {
    // A stored new-session machine that is no longer paired falls back local.
    const picked = readStoredNewSessionMachine();
    if (picked && picked !== snapshot.self.id && !machines.some((m) => m.id === picked)) {
      writeNewSessionMachine(null);
    }
  }
}

async function fetchMachines(): Promise<void> {
  try {
    const body = await localJson<WireMachines>("/api/webui/machines");
    applyWire(body);
  } catch {
    /* route unavailable or transient proxy failure — stay with last known */
  } finally {
    loaded = true;
  }
}

/** Ensure the machine list has been read once (safe to call from render/boot). */
export function ensureMachines(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (loading) return loading;
  loading = fetchMachines().finally(() => {
    loading = null;
  });
  return loading;
}

/** Re-read the machine list (webui.machines.changed event / pairing actions). */
export function refreshMachines(): Promise<void> {
  if (loading) return loading;
  loading = fetchMachines().finally(() => {
    loading = null;
  });
  return loading;
}

/** True once the initial machine list read has completed. */
export function machinesLoaded(): boolean {
  return loaded;
}

export function getMachinesSnapshot(): MachinesSnapshot {
  return snapshot;
}

export function subscribeMachines(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useMachines(): MachinesSnapshot {
  return useSyncExternalStore(subscribeMachines, getMachinesSnapshot, getMachinesSnapshot);
}

export function useMachine(id: string | null): Machine | null {
  const { self, machines } = useMachines();
  if (!id) return null;
  if (self && self.id === id) return self;
  return machines.find((m) => m.id === id) ?? null;
}

export function getSelf(): Machine | null {
  return snapshot.self;
}

export function getMachine(id: string | null | undefined): Machine | null {
  if (!id) return null;
  if (snapshot.self && snapshot.self.id === id) return snapshot.self;
  return snapshot.machines.find((m) => m.id === id) ?? null;
}

export function getMachines(): Machine[] {
  return snapshot.machines;
}

export function isPaired(): boolean {
  return snapshot.paired;
}

/** Normalise a machine id to the remote target, or null for local/self. */
export function remoteMachineId(id: string | null | undefined): string | null {
  if (!id) return null;
  if (snapshot.self && id === snapshot.self.id) return null;
  return id;
}

export function machineIsRemote(id: string | null | undefined): boolean {
  return remoteMachineId(id) !== null;
}

// ---- session → machine map ------------------------------------------------

/** Authoritative map for visible sessions (local entries are stored as null). */
const sessionMachines = new Map<string, string | null>();
/** Owners learned for sessions outside the current list page (null = local). */
const learnedSessionMachines = new Map<string, string | null>();

export function machineOfSession(
  sessionID: string | null | undefined,
): string | null | undefined {
  if (!sessionID || sessionID === "__draft__") return null;
  if (sessionMachines.has(sessionID)) return remoteMachineId(sessionMachines.get(sessionID));
  if (learnedSessionMachines.has(sessionID)) {
    return remoteMachineId(learnedSessionMachines.get(sessionID));
  }
  // Unknown owner is distinct from "this machine" (null) only while paired;
  // an unpaired deployment keeps treating every session as local as before.
  return snapshot.paired ? undefined : null;
}

/**
 * Replace the authoritative session→machine map from the store's merged
 * session list. Local/unknown sessions are absent (or null) so they resolve
 * local; learned fallbacks are kept only for ids not present in the list.
 */
export function setSessionMachineMap(entries: Iterable<[string, string | null]>): void {
  const keep = new Set<string>();
  for (const [sid, machine] of entries) {
    keep.add(sid);
    const remote = remoteMachineId(machine);
    sessionMachines.set(sid, remote);
    learnedSessionMachines.delete(sid);
  }
  for (const [sid, owner] of [...sessionMachines.entries()]) {
    if (keep.has(sid)) continue;
    sessionMachines.delete(sid);
    // A row that falls off the current list page keeps its last owner as a
    // learned fallback instead of turning unknown (old chats, subagents).
    if (!learnedSessionMachines.has(sid)) learnedSessionMachines.set(sid, owner);
  }
}

/** Record a machine for a session not in the authoritative list. An
 * authoritative entry (local or remote) is never overridden. */
export function noteSessionMachine(sessionID: string, machine: string | null | undefined): void {
  if (!sessionID || machine === undefined) return;
  if (sessionMachines.has(sessionID)) return;
  const remote = remoteMachineId(machine);
  if (remote) {
    learnedSessionMachines.set(sessionID, remote);
    return;
  }
  // Local observations are learned too, and a learned remote owner is never
  // demoted to local on a guess.
  if (learnedSessionMachines.has(sessionID) && learnedSessionMachines.get(sessionID) !== null) {
    return;
  }
  learnedSessionMachines.set(sessionID, null);
}

/** Direct evidence (a successful local/remote read, a completed move) may
 * replace any learned owner; authoritative list entries still win. */
export function confirmSessionMachine(sessionID: string, machine: string | null | undefined): void {
  if (!sessionID || machine === undefined) return;
  if (sessionMachines.has(sessionID)) return;
  learnedSessionMachines.set(sessionID, remoteMachineId(machine));
}

/** True when the session list (not a learned fallback) fixed this owner. */
export function hasAuthoritativeSessionOwner(sessionID: string | null | undefined): boolean {
  return !!sessionID && sessionMachines.has(sessionID);
}

export function clearSessionMachines(): void {
  sessionMachines.clear();
  learnedSessionMachines.clear();
}

export function machineOfflineInfo(m: Machine | null | undefined): MachineOffline | null {
  if (!m) return null;
  if (m.offline) return m.offline;
  if (!m.online) {
    return {
      code: "machine-unreachable",
      text: m.viaName ? `machine not reachable through ${m.viaName}` : "machine not reachable",
      since: m.lastSeen ?? 0,
    };
  }
  return null;
}

export function isMachineUsable(m: Machine | null | undefined): boolean {
  if (!m) return false;
  if (!m.online) return false;
  if (m.offline?.code === "opencode-not-running") return false;
  return true;
}

export function formatSince(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return d.toLocaleString(undefined, sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

export function isSessionOffline(sessionID: string | null | undefined): boolean {
  const mid = machineOfSession(sessionID);
  if (!mid) return false;
  const m = getMachine(mid);
  return !isMachineUsable(m);
}

export function sessionOfflineInfo(sessionID: string | null | undefined): {
  offline: boolean;
  text: string;
  since: number | null;
  machineName: string | null;
} {
  const mid = machineOfSession(sessionID);
  if (!mid) return { offline: false, text: "", since: null, machineName: null };
  const m = getMachine(mid);
  if (!m) return { offline: true, text: "machine not reachable", since: null, machineName: null };
  if (!isMachineUsable(m)) {
    const info = machineOfflineInfo(m);
    return {
      offline: true,
      text: info?.text ?? (m.viaName ? `machine not reachable through ${m.viaName}` : "machine not reachable"),
      since: info?.since ?? null,
      machineName: m.name,
    };
  }
  return { offline: false, text: "", since: null, machineName: m.name };
}

// ---- focused machine (for location-less calls) ----------------------------

let focusedProvider: (() => string | null | undefined) | null = null;
const focusListeners = new Set<() => void>();

export function setFocusedMachineProvider(fn: () => string | null | undefined): void {
  focusedProvider = fn;
}

/** Remote machine of the focused session or draft; null = this machine. */
export function getFocusedMachine(): string | null | undefined {
  let raw: string | null | undefined = null;
  try {
    raw = focusedProvider ? focusedProvider() : null;
  } catch {
    raw = null;
  }
  if (raw === undefined) return undefined;
  return remoteMachineId(raw);
}

export function subscribeMachineFocus(fn: () => void): () => void {
  focusListeners.add(fn);
  return () => focusListeners.delete(fn);
}

export function notifyFocusedMachineChanged(): void {
  for (const fn of [...focusListeners]) {
    try {
      fn();
    } catch {
      /* isolated */
    }
  }
}

// ---- URL routing ----------------------------------------------------------

const LOCAL_WEBUI_PREFIXES = [
  "/api/webui/settings",
  "/api/webui/update",
  "/api/webui/telemetry",
  "/api/webui/notices",
  "/api/webui/config",
  "/api/webui/status",
  "/api/webui/machines",
  "/api/webui/remote-agent",
  "/api/webui/extensions",
  "/api/webui/read-state",
  "/api/webui/session-flags",
  "/api/debug",
  "/api/event",
];
const LOCAL_WEBUI_EXACT = new Set(["/api/event"]);

/** Calls about this webui itself always stay on the local proxy. */
export function isLocalWebuiPath(path: string): boolean {
  const pathname = path.split("?")[0] ?? path;
  if (LOCAL_WEBUI_EXACT.has(pathname)) return true;
  if (pathname === "/api/webui/machines") return true;
  if (pathname.startsWith("/api/webui/m/")) return true;
  return LOCAL_WEBUI_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/** Validate an explicit machine id: null/undefined = local, self id = local,
 * a currently paired id = remote; anything else is refused, never routed. */
export function requireKnownMachine(machineId: string | null | undefined): string | null {
  if (machineId === null || machineId === undefined) return null;
  if (snapshot.self && snapshot.self.id === machineId) return null;
  if (snapshot.machines.some((m) => m.id === machineId)) return machineId;
  throw new Error(`Machine is not paired: ${machineId}`);
}

/** Prefix `/api/webui/m/<id>` when `machineId` is a remote machine. */
export function machineUrl(path: string, machineId?: string | null): string {
  const remote = requireKnownMachine(machineId);
  if (!remote) return path;
  if (path.startsWith("/api/webui/m/")) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `/api/webui/m/${encodeURIComponent(remote)}${normalized}`;
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Session id from a session-scoped API path, if any. */
export function sessionIDFromPath(path: string): string | null {
  const pathname = path.split("?")[0] ?? path;
  const m = /^\/api\/(?:experimental\/)?session\/([^/?#]+)/.exec(pathname);
  if (m) {
    const sid = decodeSegment(m[1]!);
    if (sid && sid !== "active" && sid !== "stats") return sid;
  }
  // `GET /api/session?search=...` has no session id.
  if (/^\/api\/session\/?$/.test(pathname)) {
    try {
      const q = new URL(path, "http://local").searchParams;
      const sid = q.get("sessionID") ?? q.get("sessionId");
      if (sid) return sid;
    } catch {
      /* ignore */
    }
  }
  // replay/proxy routes carry the session in the query string.
  if (pathname.startsWith("/api/webui/replay") || pathname.includes("replay")) {
    try {
      const q = new URL(path, "http://local").searchParams;
      const sid = q.get("sessionID") ?? q.get("sessionId");
      if (sid) return sid;
    } catch {
      /* ignore */
    }
  }
  // move routes carry the session id in the path (/moved/<sid>/reclaim).
  const moved = /^\/api\/webui\/machines\/moved\/([^/]+)\/reclaim$/.exec(pathname);
  if (moved) return decodeSegment(moved[1]!);
  return null;
}

/** Session id from a JSON request body (sessionID / sessionId). */
export function sessionIDFromBody(body: BodyInit | null | undefined): string | null {
  if (typeof body !== "string" || body.length === 0 || body.length > 1_000_000) return null;
  try {
    const parsed = JSON.parse(body) as { sessionID?: unknown; sessionId?: unknown };
    if (typeof parsed.sessionID === "string" && parsed.sessionID) return parsed.sessionID;
    if (typeof parsed.sessionId === "string" && parsed.sessionId) return parsed.sessionId;
  } catch {
    /* not JSON */
  }
  return null;
}

/**
 * The one target-resolution rule:
 *  1. explicitly passed machine (null = local),
 *  2. the machine of the session id in the path or body,
 *  3. the focused session/draft machine for session-less calls,
 * with webui-local routes always staying local.
 */
export function resolveRequestMachine(
  path: string,
  init?: RequestInit,
  explicit?: string | null,
): string | null {
  if (isLocalWebuiPath(path)) return null;
  if (explicit !== undefined) return requireKnownMachine(explicit);
  const sid = sessionIDFromPath(path) ?? sessionIDFromBody(init?.body);
  const machine = sid ? machineOfSession(sid) : getFocusedMachine();
  if (machine === undefined) {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw new Error("Session owner is unknown; cannot run this action.");
    }
    // Unknown reads still hit the local proxy and fail as before.
    return null;
  }
  return machine;
}

// ---- new-session machine memory -------------------------------------------

const NEW_SESSION_MACHINE_KEY = "webui.newSessionMachine";

function readStoredNewSessionMachine(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(NEW_SESSION_MACHINE_KEY);
    return raw && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

let newSessionMachineValue: string | null | undefined;

function writeNewSessionMachine(value: string | null): void {
  newSessionMachineValue = value;
  try {
    if (typeof localStorage === "undefined") return;
    if (value) localStorage.setItem(NEW_SESSION_MACHINE_KEY, value);
    else localStorage.removeItem(NEW_SESSION_MACHINE_KEY);
  } catch {
    /* storage unavailable */
  }
  if (value === null) {
    // Keep null distinct from "not yet read" in memory.
    newSessionMachineValue = null;
  }
}

/** Remembered machine for the next new session; null = this machine. */
export function newSessionMachine(): string | null {
  if (newSessionMachineValue === undefined) {
    newSessionMachineValue = readStoredNewSessionMachine();
  }
  const raw = newSessionMachineValue ?? null;
  // A stale machine id that is no longer paired resolves local.
  if (raw && snapshot.self && raw !== snapshot.self.id) {
    if (loaded && !snapshot.machines.some((m) => m.id === raw)) return null;
  }
  return raw;
}

export function setNewSessionMachine(id: string | null): void {
  const next = id && id.length > 0 ? id : null;
  writeNewSessionMachine(next);
  // The draft's location-less API calls follow this choice immediately.
  notifyFocusedMachineChanged();
  emit();
}

// ---- pairing actions ------------------------------------------------------

export type ConnectAddressKind = "tailscale" | "local" | "public" | "loopback" | "unknown";

export interface ConnectAddress {
  url: string;
  kind: ConnectAddressKind;
  kindLabel: string;
  reachable: boolean;
  encrypted: boolean;
}

export interface ConnectInfo {
  self: { id: string; name: string };
  mode: MachineNetworkMode;
  addresses: ConnectAddress[];
  hiddenCount: number;
}

export async function fetchConnectInfo(): Promise<ConnectInfo> {
  const body = await localJson<{
    self?: { id?: unknown; name?: unknown };
    mode?: unknown;
    addresses?: unknown;
    hiddenCount?: unknown;
  }>("/api/webui/machines/connect");
  const addresses: ConnectAddress[] = [];
  if (Array.isArray(body.addresses)) {
    for (const raw of body.addresses) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const a = raw as Record<string, unknown>;
      if (typeof a.url !== "string" || a.url.length === 0) continue;
      const kind: ConnectAddressKind =
        a.kind === "tailscale" || a.kind === "local" || a.kind === "public" || a.kind === "loopback"
          ? a.kind
          : "unknown";
      addresses.push({
        url: a.url,
        kind,
        kindLabel: typeof a.kindLabel === "string" && a.kindLabel ? a.kindLabel : kind,
        reachable: a.reachable === true,
        encrypted: a.encrypted === true,
      });
    }
  }
  return {
    self: {
      id: typeof body.self?.id === "string" ? body.self.id : "",
      name: typeof body.self?.name === "string" ? body.self.name : "",
    },
    mode: body.mode === "tailscale" || body.mode === "local" ? body.mode : "all",
    addresses,
    hiddenCount: typeof body.hiddenCount === "number" ? body.hiddenCount : 0,
  };
}

export async function createInvite(): Promise<{ invite: string; expiresAt: number }> {
  return localPost<{ invite: string; expiresAt: number }>("/api/webui/machines/invite");
}

export async function joinMachine(invite: string): Promise<{ id: string; name: string }> {
  const res = await localPost<{
    ok?: boolean;
    id?: string;
    name?: string;
    machine?: { id: string; name: string };
  }>("/api/webui/machines/join", { invite });
  const machine = res.machine ?? (res.id && res.name ? { id: res.id, name: res.name } : null);
  await refreshMachines();
  if (!machine) throw new Error("join returned no machine");
  return { id: machine.id, name: machine.name };
}

export async function dismissConnectNotice(id: string): Promise<void> {
  await localJson<{ ok?: boolean; dismissed?: boolean }>(
    `/api/webui/machines/connect-notices/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  await refreshMachines();
}

export async function renameSelf(name: string): Promise<void> {
  const res = await localJson<{ ok?: boolean; self?: { id: string; name: string } }>(
    "/api/webui/machines/self",
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    },
  );
  if (snapshot.self) {
    const nextName = res.self?.name ?? name;
    setMachines({
      ...snapshot,
      self: { ...snapshot.self, name: nextName },
    });
  }
  await refreshMachines();
}

export async function previewNetworkMode(
  mode: MachineNetworkMode,
): Promise<{ mode: MachineNetworkMode; cut: NetworkCutPeer[] }> {
  const res = await localJson<{ mode?: MachineNetworkMode; cut?: NetworkCutPeer[] }>(
    "/api/webui/machines/network",
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode, preview: true }),
    },
  );
  return {
    mode: res.mode ?? mode,
    cut: Array.isArray(res.cut) ? res.cut : [],
  };
}

export async function setNetworkMode(mode: MachineNetworkMode): Promise<{
  mode: MachineNetworkMode;
  changed: boolean;
  dropped: NetworkCutPeer[];
}> {
  const res = await localJson<{
    mode?: MachineNetworkMode;
    changed?: boolean;
    dropped?: NetworkCutPeer[];
  }>("/api/webui/machines/network", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  await refreshMachines();
  return {
    mode: res.mode ?? mode,
    changed: res.changed === true,
    dropped: Array.isArray(res.dropped) ? res.dropped : [],
  };
}

export async function unpairMachine(
  id: string,
  scope: "here" | "all" = "here",
): Promise<{ notified: boolean; scope: "here" | "all" }> {
  const affected = new Set<string>();
  for (const [sid, mid] of sessionMachines) if (mid === id) affected.add(sid);
  for (const [sid, mid] of learnedSessionMachines) if (mid === id) affected.add(sid);
  const query = scope === "all" ? "?scope=all" : "";
  const res = await localJson<{ ok?: boolean; notified?: boolean; scope?: string }>(
    `/api/webui/machines/${encodeURIComponent(id)}${query}`,
    { method: "DELETE" },
  );
  await refreshMachines();
  await pruneMachineCachesAfterUnpair(id, affected);
  return { notified: res?.notified === true, scope: res?.scope === "all" ? "all" : scope };
}

// Prune hook the store registers so an unpaired machine's cached rows vanish.
let unpairHook: ((id: string, sessionIDs: string[]) => void) | null = null;
export function setUnpairHook(fn: (id: string, sessionIDs: string[]) => void): void {
  unpairHook = fn;
}
async function pruneMachineCachesAfterUnpair(id: string, sessionIDs: Iterable<string> = []): Promise<void> {
  try {
    unpairHook?.(id, [...sessionIDs]);
  } catch {
    /* ignore */
  }
}

// ---- moves and moved marks ------------------------------------------------

let moves: Move[] = [];
let movesLoaded = false;
let movesPromise: Promise<void> | null = null;
let movesAgain = false;
let movesTimer: ReturnType<typeof setTimeout> | null = null;
const moveListeners = new Set<() => void>();

function emitMoves(): void {
  for (const fn of moveListeners) fn();
}

export function normalizeMoveLimits(raw: unknown): MoveLimits | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: MoveLimits = {};
  if (typeof o.maxFileBytes === "number" && Number.isFinite(o.maxFileBytes) && o.maxFileBytes > 0) {
    out.maxFileBytes = Math.floor(o.maxFileBytes);
  }
  if (typeof o.maxTotalBytes === "number" && Number.isFinite(o.maxTotalBytes) && o.maxTotalBytes > 0) {
    out.maxTotalBytes = Math.floor(o.maxTotalBytes);
  }
  if (o.excludeImages === true) out.excludeImages = true;
  return out.maxFileBytes !== undefined || out.maxTotalBytes !== undefined || out.excludeImages ? out : undefined;
}

function normalizeMove(raw: Partial<Move> & Record<string, unknown>): Move | null {
  if (typeof raw.moveID !== "string" || typeof raw.sessionID !== "string") return null;
  const notTransferred = Array.isArray(raw.notTransferredSummary)
    ? (raw.notTransferredSummary as unknown[]).map(String)
    : undefined;
  return {
    moveID: raw.moveID,
    sessionID: raw.sessionID,
    from: typeof raw.from === "string" ? raw.from : "",
    to: typeof raw.to === "string" ? raw.to : "",
    fromName: typeof raw.fromName === "string" ? raw.fromName : "",
    toName: typeof raw.toName === "string" ? raw.toName : "",
    step: typeof raw.step === "string" ? raw.step : "waiting",
    progress: typeof raw.progress === "number" ? raw.progress : 0,
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
    by: raw.by === "agent" ? "agent" : "user",
    continue: raw.continue === true,
    ...(typeof raw.instruction === "string" ? { instruction: raw.instruction } : {}),
    ...(() => {
      const limits = normalizeMoveLimits(raw.limits);
      return limits ? { limits } : {};
    })(),
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : Date.now(),
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
    cancelable: raw.cancelable === true,
    ...(raw.role === "source" || raw.role === "destination" ? { role: raw.role } : {}),
    ...(typeof raw.backupPath === "string" ? { backupPath: raw.backupPath } : {}),
    ...(typeof raw.bytesDone === "number" ? { bytesDone: raw.bytesDone } : {}),
    ...(typeof raw.bytesTotal === "number" ? { bytesTotal: raw.bytesTotal } : {}),
    ...(typeof raw.phase === "string" ? { phase: raw.phase } : {}),
    ...(typeof raw.notTransferredPath === "string"
      ? { notTransferredPath: raw.notTransferredPath }
      : {}),
    ...(notTransferred ? { notTransferredSummary: notTransferred, notSent: notTransferred } : {}),
    ...(Array.isArray(raw.transferredSummary)
      ? { transferredSummary: (raw.transferredSummary as unknown[]).map(String) }
      : {}),
    ...(() => {
      const r = raw.restoreBlock as unknown;
      if (!r || typeof r !== "object" || Array.isArray(r)) return {};
      const o = r as Record<string, unknown>;
      const reason = o.reason;
      if (
        (reason !== "missing" && reason !== "damaged" && reason !== "refused" && reason !== "no-space") ||
        typeof o.machineId !== "string" ||
        typeof o.machineName !== "string" ||
        typeof o.backupPath !== "string"
      ) {
        return {};
      }
      const paths = Array.isArray(o.backupPaths)
        ? (o.backupPaths as unknown[]).filter((p): p is string => typeof p === "string")
        : undefined;
      const restoreBlock: RestoreBlock = {
        machineId: o.machineId,
        machineName: o.machineName,
        reason,
        backupPath: o.backupPath,
        ...(paths && paths.length > 0 ? { backupPaths: paths } : {}),
      };
      return { restoreBlock };
    })(),
    ...(Array.isArray(raw.olderCopies)
      ? {
          olderCopies: (raw.olderCopies as unknown[])
            .map((item) => {
              if (!item || typeof item !== "object") return null;
              const o = item as Record<string, unknown>;
              if (typeof o.sessionID !== "string" || typeof o.title !== "string") return null;
              const info: OlderCopyInfo = {
                sessionID: o.sessionID,
                originalID: typeof o.originalID === "string" ? o.originalID : "",
                title: o.title,
                location: typeof o.location === "string" ? o.location : null,
              };
              if (typeof o.parentID === "string") info.parentID = o.parentID;
              return info;
            })
            .filter((x): x is OlderCopyInfo => !!x),
        }
      : {}),
  };
}

export function getMovesSnapshot(): Move[] {
  return moves;
}

export function subscribeMoves(fn: () => void): () => void {
  moveListeners.add(fn);
  return () => moveListeners.delete(fn);
}

function fetchMoves(): Promise<void> {
  // Coalesce concurrent refreshes, but never drop a refresh requested while a
  // fetch is already in flight: a webui.move event can arrive just after an
  // older fetch started, and its move would not be in that response.
  if (movesPromise) {
    movesAgain = true;
    return movesPromise;
  }
  movesPromise = (async () => {
    try {
      do {
        movesAgain = false;
        try {
          const body = await localJson<{ moves?: unknown[] }>("/api/webui/machines/moves");
          const list = Array.isArray(body.moves)
            ? body.moves.map((m) => normalizeMove(m as Partial<Move> & Record<string, unknown>)).filter(
                (m): m is Move => !!m,
              )
            : [];
          moves = list;
          movesLoaded = true;
          emitMoves();
        } catch {
          // Older proxy without moves routes (or transient failure): keep last list.
          movesLoaded = true;
        }
      } while (movesAgain);
    } finally {
      movesPromise = null;
    }
  })();
  return movesPromise;
}

export function ensureMoves(): Promise<void> {
  if (!snapshot.paired) return Promise.resolve();
  if (movesLoaded) return Promise.resolve();
  return fetchMoves();
}

export function refreshMoves(): Promise<void> {
  if (!snapshot.paired) return Promise.resolve();
  if (movesPromise) return movesPromise;
  movesLoaded = false;
  return fetchMoves();
}

/** Debounced refresh — webui.move events can stream at ~8/s during files. */
export function refreshMovesSoon(delayMs = 250): void {
  if (!snapshot.paired) return;
  // Fixed debounce window: a long stream of progress events must not keep
  // pushing the fetch out forever (that starved the very first card).
  if (movesTimer) return;
  movesTimer = setTimeout(() => {
    movesTimer = null;
    void refreshMoves();
  }, delayMs);
}

export function useMoves(): Move[] {
  const list = useSyncExternalStore(subscribeMoves, getMovesSnapshot, getMovesSnapshot);
  const { paired } = useMachines();
  useEffect(() => {
    if (paired) void ensureMoves();
  }, [paired]);
  return list;
}

let movedMarks: Record<string, MovedMark> = {};
let movedLoaded = false;
let movedPromise: Promise<void> | null = null;
const movedListeners = new Set<() => void>();

function emitMoved(): void {
  for (const fn of movedListeners) fn();
}

function fetchMoved(): Promise<void> {
  if (movedPromise) return movedPromise;
  movedPromise = (async () => {
    try {
      const body = await localJson<{ moved?: Record<string, MovedMark> }>(
        "/api/webui/machines/moved",
      );
      const raw = body.moved && typeof body.moved === "object" ? body.moved : {};
      const next: Record<string, MovedMark> = {};
      for (const [sid, mark] of Object.entries(raw)) {
        if (!mark || typeof mark !== "object") continue;
        const m: MovedMark = { at: typeof mark.at === "number" ? mark.at : 0 };
        if (typeof mark.movedTo === "string") m.movedTo = mark.movedTo;
        if (typeof mark.movedFrom === "string") m.movedFrom = mark.movedFrom;
        next[sid] = m;
      }
      movedMarks = next;
      movedLoaded = true;
      emitMoved();
    } catch {
      // Older proxy without the route: treat as no marks.
      movedLoaded = true;
    } finally {
      movedPromise = null;
    }
  })();
  return movedPromise;
}

export function ensureMoved(): Promise<void> {
  if (!snapshot.paired) return Promise.resolve();
  if (movedLoaded) return Promise.resolve();
  return fetchMoved();
}

export function refreshMoved(): Promise<void> {
  if (!snapshot.paired) return Promise.resolve();
  if (movedPromise) return movedPromise;
  movedLoaded = false;
  return fetchMoved();
}

export function getMovedMarks(): Record<string, MovedMark> {
  return movedMarks;
}

export function getMovedMark(sessionID: string | null | undefined): MovedMark | null {
  if (!sessionID) return null;
  return movedMarks[sessionID] ?? null;
}

export function subscribeMoved(fn: () => void): () => void {
  movedListeners.add(fn);
  return () => movedListeners.delete(fn);
}

export function useMovedMark(sessionID: string): MovedMark | null {
  const marks = useSyncExternalStore(subscribeMoved, getMovedMarks, getMovedMarks);
  const { paired } = useMachines();
  useEffect(() => {
    if (paired) void ensureMoved();
  }, [paired]);
  return marks[sessionID] ?? null;
}

export function useMovedMarks(): Record<string, MovedMark> {
  const marks = useSyncExternalStore(subscribeMoved, getMovedMarks, getMovedMarks);
  const { paired } = useMachines();
  useEffect(() => {
    if (paired) void ensureMoved();
  }, [paired]);
  return marks;
}

export async function startMove(
  sessionID: string,
  to: string,
  opts: { continue?: boolean; instruction?: string; limits?: MoveLimits } = {},
): Promise<{ moveID: string }> {
  const owner = machineOfSession(sessionID);
  if (owner === undefined) throw new Error("Session owner is unknown; cannot move it.");
  const toLocal = remoteMachineId(to) === null;
  // Taking back a session this machine moved away: the local reclaim route
  // clears the moved-away mark and tells the destination to block its copy.
  // The destination protocol route it calls (move/dest/reclaim-mark) is
  // allowed over the link; the browser-facing /api/webui/machines/move route
  // is denied over a link, so never prefix it for this case.
  if (toLocal && owner) {
    if (snapshot.paired) await ensureMoved();
    const mark = movedMarks[sessionID];
    if (mark?.movedTo === owner) {
      await reclaimSession(sessionID);
      return { moveID: "" };
    }
  }
  if (owner) {
    const name = getMachine(owner)?.name ?? "another machine";
    throw new Error(
      `This session is owned by ${name}; start a move from that machine (or take it back if it was moved away from here).`,
    );
  }
  const body: Record<string, unknown> = {
    sessionID,
    to,
    continue: opts.continue === true,
  };
  if (opts.instruction !== undefined) body.instruction = opts.instruction;
  const limits = normalizeMoveLimits(opts.limits);
  if (limits) body.limits = limits;
  const res = await localJson<{ moveID: string }>("/api/webui/machines/move", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  void refreshMoves();
  void refreshMoved();
  return res;
}

export async function cancelMove(moveID: string): Promise<void> {
  await localPost(`/api/webui/machines/moves/${encodeURIComponent(moveID)}/cancel`);
  void refreshMoves();
  void refreshMoved();
}

/** Retry a pending destination restore from the local browser. */
export async function retryMoveRestore(moveID: string): Promise<{ ok?: boolean }> {
  const res = await localPost<{ ok?: boolean }>(
    `/api/webui/machines/moves/${encodeURIComponent(moveID)}/retry-restore`,
  );
  void refreshMoves();
  return res;
}

/** Ask once, then keep the backup folder and clear the pending restore. */
export async function continueWithoutRestore(
  moveID: string,
  confirm = false,
): Promise<{
  ok?: boolean;
  needsConfirm?: boolean;
  warning?: string;
  backupPath?: string;
  keptPath?: string;
  keptBackupPath?: string;
}> {
  const res = await localPost<{
    ok?: boolean;
    needsConfirm?: boolean;
    warning?: string;
    backupPath?: string;
    keptPath?: string;
    keptBackupPath?: string;
  }>(`/api/webui/machines/moves/${encodeURIComponent(moveID)}/continue-without-it`, { confirm });
  if (confirm) void refreshMoves();
  return res;
}

export interface ReclaimResult {
  ok?: boolean;
  reclaimed?: boolean;
  movedTo?: string;
  destinationUpdated?: boolean;
  bringBack?: boolean;
  moveID?: string;
  waiting?: boolean;
}

export async function reclaimSession(sessionID: string): Promise<ReclaimResult> {
  const res = await localPost<ReclaimResult>(
    `/api/webui/machines/moved/${encodeURIComponent(sessionID)}/reclaim`,
  );
  await Promise.all([refreshMoved(), refreshMoves()]);
  // The reclaim moved the session back here: direct evidence for local.
  confirmSessionMachine(sessionID, null);
  return res ?? {};
}

/** Bring this machine's old copy back with the newer messages and files. */
export async function bringBackSession(
  sessionID: string,
): Promise<{ moveID: string; waiting: boolean }> {
  const res = await localPost<ReclaimResult>(
    `/api/webui/machines/moved/${encodeURIComponent(sessionID)}/reclaim`,
    { bringBack: true },
  );
  await Promise.all([refreshMoved(), refreshMoves()]);
  return { moveID: res?.moveID ?? "", waiting: res?.waiting === true };
}

// ---- event hook -----------------------------------------------------------

/**
 * Feed a browser event to the machines layer. Called by the store for every
 * event BEFORE its reducer ignores remote/global ones.
 */
export function handleMachineEvent(event: {
  type: string;
  data?: unknown;
  machine?: string | null;
}): void {
  if (event.type === "webui.machines.changed") {
    void refreshMachines();
    return;
  }
  if (event.type === "webui.move") {
    // A remote machine's move records are not in this proxy's moves list.
    // Only local records should drive the local move cards.
    if (event.machine) return;
    const data = (event.data ?? {}) as Partial<Move> & Record<string, unknown>;
    if (typeof data.moveID === "string") {
      const idx = moves.findIndex((m) => m.moveID === data.moveID);
      if (idx >= 0) {
        const prev = moves[idx]!;
        const merged: Move = {
          ...prev,
          ...(typeof data.step === "string" ? { step: data.step } : {}),
          ...(typeof data.progress === "number" ? { progress: data.progress } : {}),
          ...(typeof data.phase === "string" ? { phase: data.phase } : {}),
          ...(typeof data.bytesDone === "number" ? { bytesDone: data.bytesDone } : {}),
          ...(typeof data.bytesTotal === "number" ? { bytesTotal: data.bytesTotal } : {}),
          ...(typeof data.error === "string" ? { error: data.error } : {}),
          ...(typeof data.backupPath === "string" ? { backupPath: data.backupPath } : {}),
          ...(typeof data.notTransferredPath === "string"
            ? { notTransferredPath: data.notTransferredPath }
            : {}),
          ...(Array.isArray(data.olderCopies) ? { olderCopies: data.olderCopies as OlderCopyInfo[] } : {}),
          ...(() => {
            const limits = normalizeMoveLimits(data.limits);
            return limits ? { limits } : {};
          })(),
          updatedAt: Date.now(),
        };
        moves = [...moves.slice(0, idx), merged, ...moves.slice(idx + 1)];
        emitMoves();
      } else {
        // First event for a move this page has never seen (the page was open
        // before the move started): fetch now instead of waiting for a quiet
        // gap in progress events.
        void refreshMoves();
      }
    }
    void refreshMovesSoon();
    if (
      data.step === "mark" ||
      data.step === "done" ||
      data.step === "failed" ||
      data.step === "cancelled"
    ) {
      void refreshMoved();
    }
    if (
      data.step === "done" &&
      typeof data.sessionID === "string" &&
      typeof data.to === "string"
    ) {
      // Done means the destination copy owns the session. On the source that
      // is the remote `to`; on the destination `to` is this machine (local).
      if (snapshot.self && data.to === snapshot.self.id) {
        confirmSessionMachine(data.sessionID, null);
      } else if (snapshot.machines.some((m) => m.id === data.to)) {
        confirmSessionMachine(data.sessionID, data.to);
      }
    }
  }
}
