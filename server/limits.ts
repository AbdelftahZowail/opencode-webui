/**
 * Usage limits — one server-side brain for:
 *   1. a chat stopped by a provider usage limit (continue now / at reset,
 *      optional automatic continue at reset, bounded retries, snooze until reset);
 *   2. pausing marked chats before the limit (5-hour stop percent, weekly pace
 *      line, subagents + linked brother agents, override, switch model, held
 *      prompts, resume) for every provider whose usage is known;
 *   3. snoozing any chat (absolute local timestamps, early wake on ask/fail/message);
 *   4. one agent surface (`limits`) for all of it.
 *
 * Timers and persisted state live here in the proxy, so they work with no
 * browser open and survive proxy/engine restarts.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { stateBaseDir } from "./auth";
import { xdgConfigHome, xdgStateHome } from "./xdg";
import { isAbortError, isLimitError, parseResetFromText, type LimitErrorLike } from "./limitsError";
import {
  createUsageReader,
  describeUsage,
  fmtPercent,
  providerLabel,
  providerSource,
  resetForSourceUsage,
  verdictForUsage,
  type ProviderSource,
  type ProviderUsage,
  type ProviderVerdict,
  type UsageReader,
} from "./limitsUsage";
import type { SessionFlag, SessionFlagsManager } from "./sessionFlags";

export const MAX_CONTINUE_ATTEMPTS = 3;
const TICK_MS = 1000;
const GATED_TTL_MS = 3000;
const GATE_POLL_OFF_MS = 120_000;
const GATE_POLL_ON_MS = 30_000;
const MAX_SNOOZE_MS = 366 * 24 * 60 * 60 * 1000;
/** A retry due within this window is left to the engine to run. */
const NEAR_RETRY_WINDOW_MS = 60_000;
/** Consecutive near retries of the same limit on the same model before take-over. */
const NEAR_RETRY_TAKEOVER_COUNT = 4;
/** Let a session.retry.scheduled right after session.step.failed cancel the notice. */
const STEP_FAILURE_GRACE_MS = 250;

type ProviderSourceKey = ProviderSource;

export function limitsStatePath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `limits.sandbox-${port}.json` : "limits.json");
}

export function limitsBridgePath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `limits-agent.sandbox-${port}.json` : "limits-agent.json");
}

interface LimitSettings {
  alwaysContinueAtReset: boolean;
  pauseEnabled: boolean;
  fiveHourStopAt: number;
  weeklyPace: boolean;
}

interface MarkedEntry {
  title?: string;
  markedAt: number;
}

type ContinuationStatus = "limited" | "scheduled" | "continuing" | "exhausted" | "blocked";

interface ContinuationRecord {
  sessionID: string;
  status: ContinuationStatus;
  scheduled: boolean;
  resetAt: number | null;
  resetSource?: "usage" | "error" | "user";
  attempts: number;
  maxAttempts: number;
  providerID: string | null;
  providerLabel: string | null;
  message: string;
  detectedAt: number;
  updatedAt: number;
  lastContinueAt?: number;
  note?: string;
}

interface PersistedLimitsState {
  version: 1;
  migratedLegacy: boolean;
  settings: LimitSettings;
  overrideUntil: number;
  marked: Record<string, MarkedEntry>;
  paused: string[];
  continuations: Record<string, ContinuationRecord>;
  /** Assistant message ids whose error row came from our own limit interrupt. */
  suppressedAborts: Record<string, string[]>;
}

interface ProviderGate {
  gate: boolean;
  reason: string;
  clearAt: number | null;
  verdict: ProviderVerdict | null;
  usageAt: number;
}

interface GateState {
  active: boolean;
  reason: string;
  changedAt: number;
  providers: Partial<Record<ProviderSourceKey, ProviderGate>>;
}

interface SessionProviderInfo {
  providerID: string | null;
  source: ProviderSource | null;
}

type EngineRequest = (path: string, init?: RequestInit) => Promise<Response>;

export interface LimitsDeps {
  stateFile: string;
  bridgeFile: string;
  proxyUrl: string;
  sandbox: boolean;
  port: number;
  engineRequest: EngineRequest;
  emitEvent: (event: { type: string; data?: unknown }) => void;
  sessionFlags: SessionFlagsManager;
  applyFlags: (
    patches: Record<string, Record<string, number | null>>,
  ) => { changed: Record<string, SessionFlag>; current: Record<string, SessionFlag> };
  configDir?: string;
  stateDir?: string;
}

export interface LimitsManager {
  start(): void;
  stop(): void;
  getState(): unknown;
  handleRequest(req: Request, url: URL): Promise<Response | null>;
  handleAgentRequest(req: Request, url: URL, remoteAddress: string): Promise<Response | null>;
  onEngineEvent(evt: { type?: unknown; data?: unknown; created?: unknown }): void;
  onEngineReconnect(): void;
  onProxyRequest(method: string, path: string): void;
  onFlagsChanged(changed: Record<string, SessionFlag>): void;
}

const DEFAULT_SETTINGS: LimitSettings = {
  alwaysContinueAtReset: false,
  pauseEnabled: true,
  fiveHourStopAt: 80,
  weeklyPace: true,
};

function textOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function unwrapData(body: unknown): unknown {
  if (isObject(body) && "data" in body) return body.data;
  return body;
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.floor(value));
}

function parseDurationText(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? "m").toLowerCase();
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return Math.max(1, Math.round(n * mult));
}

function localTimeText(ms: number): string {
  return new Date(ms).toLocaleString();
}

function truncate(text: string, max: number): string {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function defaultState(): PersistedLimitsState {
  return {
    version: 1,
    migratedLegacy: false,
    settings: { ...DEFAULT_SETTINGS },
    overrideUntil: 0,
    marked: {},
    paused: [],
    continuations: {},
    suppressedAborts: {},
  };
}

function cleanSettings(raw: unknown): LimitSettings {
  const out = { ...DEFAULT_SETTINGS };
  if (!isObject(raw)) return out;
  if (typeof raw.alwaysContinueAtReset === "boolean") out.alwaysContinueAtReset = raw.alwaysContinueAtReset;
  if (typeof raw.pauseEnabled === "boolean") out.pauseEnabled = raw.pauseEnabled;
  const stop = Number(raw.fiveHourStopAt);
  if (Number.isFinite(stop) && stop > 0 && stop <= 100) out.fiveHourStopAt = stop;
  if (typeof raw.weeklyPace === "boolean") out.weeklyPace = raw.weeklyPace;
  return out;
}

function cleanRecord(raw: unknown, sessionID: string): ContinuationRecord | null {
  if (!isObject(raw)) return null;
  const status = raw.status;
  if (status !== "limited" && status !== "scheduled" && status !== "continuing" && status !== "exhausted" && status !== "blocked") {
    return null;
  }
  const resetAt = validTimestamp(raw.resetAt) ? Math.floor(raw.resetAt) : null;
  const attempts = validTimestamp(raw.attempts) ? Math.floor(raw.attempts) : 0;
  const maxAttempts = validTimestamp(raw.maxAttempts) ? Math.floor(raw.maxAttempts) : MAX_CONTINUE_ATTEMPTS;
  const detectedAt = validTimestamp(raw.detectedAt) ? Math.floor(raw.detectedAt) : Date.now();
  const updatedAt = validTimestamp(raw.updatedAt) ? Math.floor(raw.updatedAt) : detectedAt;
  return {
    sessionID,
    status,
    scheduled: raw.scheduled === true && status === "scheduled",
    resetAt,
    ...(raw.resetSource === "usage" || raw.resetSource === "error" || raw.resetSource === "user"
      ? { resetSource: raw.resetSource }
      : {}),
    attempts,
    maxAttempts,
    providerID: typeof raw.providerID === "string" ? raw.providerID : null,
    providerLabel: typeof raw.providerLabel === "string" ? raw.providerLabel : null,
    message: typeof raw.message === "string" ? raw.message.slice(0, 2000) : "",
    detectedAt,
    updatedAt,
    ...(validTimestamp(raw.lastContinueAt) ? { lastContinueAt: Math.floor(raw.lastContinueAt) } : {}),
    ...(typeof raw.note === "string" ? { note: raw.note.slice(0, 500) } : {}),
  };
}

export function createLimits(deps: LimitsDeps): LimitsManager {
  const state: PersistedLimitsState = loadState();
  const usageReader: UsageReader = createUsageReader({ engineFetch: deps.engineRequest });
  const lastUsage: Partial<Record<ProviderSourceKey, ProviderUsage>> = {};
  const pausedSessions = new Set(state.paused);
  const activeSessions = new Set<string>();
  const pauseInterrupting = new Set<string>();
  const limitInterrupting = new Set<string>();
  const lastLimitInterruptAt = new Map<string, number>();
  /** Model that started the current/last step (the one that can fail). */
  const stepModels = new Map<string, string>();
  /** Last model seen for the session (step.started / model.selected / get). */
  const currentModels = new Map<string, string>();
  /** Consecutive near limit retries per session while the model stays the same. */
  const nearLimitRetries = new Map<string, { model: string; type: string; count: number }>();
  const pendingStepFailures = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; err: LimitErrorLike; messageID: unknown }
  >();
  const firing = new Set<string>();
  const lastFireTry = new Map<string, number>();
  const pendingOwners = new Map<string, string>();
  const pendingBySession = new Map<string, Set<string>>();

  let started = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let tickRunning = false;
  let gateEvalRunning = false;
  let nextGateEvalAt = 0;
  let legacyActive = false;
  let legacyMessage: string | null = null;
  let legacyCheckedAt = 0;
  let legacyWarned = false;
  let lastGateEmit = "";
  let bridgeToken = "";

  let gateState: GateState = { active: false, reason: "not evaluated", changedAt: 0, providers: {} };
  let closureCache: {
    at: number;
    key: string;
    ids: Map<string, SessionProviderInfo>;
    inflight: { key: string; promise: Promise<Map<string, SessionProviderInfo>> } | null;
  } = { at: 0, key: "", ids: new Map(), inflight: null };

  // -------------------------------------------------------------------------
  // persistence
  // -------------------------------------------------------------------------

  function loadState(): PersistedLimitsState {
    const base = defaultState();
    try {
      const parsed: unknown = JSON.parse(readFileSync(deps.stateFile, "utf8"));
      if (!isObject(parsed)) return base;
      base.migratedLegacy = parsed.migratedLegacy === true;
      base.settings = cleanSettings(parsed.settings);
      base.overrideUntil = validTimestamp(parsed.overrideUntil) ? Math.floor(parsed.overrideUntil) : 0;
      if (isObject(parsed.marked)) {
        for (const [id, meta] of Object.entries(parsed.marked)) {
          if (!isSafeSessionKey(id) || !isObject(meta)) continue;
          base.marked[id] = {
            ...(typeof meta.title === "string" ? { title: meta.title.slice(0, 200) } : {}),
            markedAt: validTimestamp(meta.markedAt) ? Math.floor(meta.markedAt) : 0,
          };
        }
      }
      if (Array.isArray(parsed.paused)) {
        base.paused = parsed.paused.filter((id): id is string => typeof id === "string" && isSafeSessionKey(id));
      }
      if (isObject(parsed.continuations)) {
        for (const [id, raw] of Object.entries(parsed.continuations)) {
          if (!isSafeSessionKey(id)) continue;
          const rec = cleanRecord(raw, id);
          if (rec) base.continuations[id] = rec;
        }
      }
      if (isObject(parsed.suppressedAborts)) {
        for (const [id, raw] of Object.entries(parsed.suppressedAborts)) {
          if (!isSafeSessionKey(id) || !Array.isArray(raw)) continue;
          const ids = raw.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 256);
          if (ids.length > 0) base.suppressedAborts[id] = [...new Set(ids)].slice(-50);
        }
      }
      return base;
    } catch {
      return base;
    }
  }

  function isSafeSessionKey(key: string): boolean {
    return (
      typeof key === "string" &&
      key.length > 0 &&
      key.length <= 256 &&
      key !== "__proto__" &&
      key !== "prototype" &&
      key !== "constructor" &&
      !/[\0\r\n]/.test(key)
    );
  }

  function saveNow(): void {
    const dir = dirname(deps.stateFile);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* best effort */
      }
    } catch {
      /* best effort */
    }
    const tmp = `${deps.stateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      state.paused = [...pausedSessions];
      writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* best effort */
      }
      renameSync(tmp, deps.stateFile);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      console.error("[webui] limits: could not write state:", textOf(err));
    }
  }

  function migrateLegacyOnce(): void {
    if (state.migratedLegacy) return;
    state.migratedLegacy = true;
    const cfgPath =
      process.env.OPENCODE_CLAUDE_PAUSE_CONFIG?.trim() ||
      join(deps.configDir ?? xdgConfigHome(), "opencode", "claude-pause.json");
    try {
      const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as unknown;
      if (isObject(raw)) {
        if (typeof raw.enabled === "boolean") state.settings.pauseEnabled = raw.enabled;
        const th = isObject(raw.thresholds) ? raw.thresholds : raw;
        const stop = Number(th.fiveHourStopAt);
        if (Number.isFinite(stop) && stop > 0 && stop <= 100) state.settings.fiveHourStopAt = stop;
        if (typeof th.weeklyPace === "boolean") state.settings.weeklyPace = th.weeklyPace;
        const overrideRaw = raw.overrideUntil;
        if (typeof overrideRaw === "number" && Number.isFinite(overrideRaw) && overrideRaw > 0) {
          state.overrideUntil = Math.floor(overrideRaw);
        } else if (typeof overrideRaw === "string" && overrideRaw.trim()) {
          const t = Date.parse(overrideRaw);
          if (Number.isFinite(t) && t > 0) state.overrideUntil = Math.floor(t);
        }
        const sessions = raw.sessions;
        if (Array.isArray(sessions)) {
          for (const id of sessions) {
            if (typeof id === "string" && isSafeSessionKey(id)) state.marked[id] = { title: "", markedAt: 0 };
          }
        } else if (isObject(sessions)) {
          for (const [id, meta] of Object.entries(sessions)) {
            if (!isSafeSessionKey(id)) continue;
            state.marked[id] = {
              ...(isObject(meta) && typeof meta.title === "string" ? { title: meta.title.slice(0, 200) } : {}),
              markedAt: isObject(meta) && validTimestamp(meta.markedAt) ? Math.floor(meta.markedAt) : 0,
            };
          }
        }
      }
    } catch {
      /* old plugin config absent — fresh start */
    }
    const pausedPath = join(deps.stateDir ?? xdgStateHome(), "opencode", "claude-pause-paused.json");
    try {
      const raw = JSON.parse(readFileSync(pausedPath, "utf8")) as unknown;
      if (Array.isArray(raw)) {
        for (const id of raw) {
          if (typeof id === "string" && isSafeSessionKey(id)) pausedSessions.add(id);
        }
      }
    } catch {
      /* old paused list absent */
    }
    saveNow();
  }

  // -------------------------------------------------------------------------
  // engine helpers
  // -------------------------------------------------------------------------

  async function engineJson(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: unknown }> {
    try {
      const res = await deps.engineRequest(path, init);
      const text = await res.text().catch(() => "");
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { ok: res.ok, status: res.status, body };
    } catch {
      return { ok: false, status: 502, body: null };
    }
  }

  async function getSession(sessionID: string): Promise<Record<string, unknown> | null> {
    const res = await engineJson(`/api/session/${encodeURIComponent(sessionID)}`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const data = unwrapData(res.body);
    return isObject(data) ? data : null;
  }

  function providerOfSession(info: Record<string, unknown> | null | undefined): string | null {
    if (!info) return null;
    const model = info.model;
    if (isObject(model)) {
      const p = model.providerID ?? model.provider;
      if (typeof p === "string" && p.trim()) return p.trim();
    }
    if (typeof model === "string") {
      const slash = model.indexOf("/");
      if (slash > 0) return model.slice(0, slash);
    }
    return null;
  }

  function modelKeyOf(value: unknown): string | null {
    if (typeof value === "string") {
      const text = value.trim();
      const slash = text.indexOf("/");
      if (slash > 0 && slash < text.length - 1) return text;
      return null;
    }
    if (!isObject(value)) return null;
    const provider = value.providerID ?? value.provider;
    const id = value.id ?? value.modelID ?? value.model;
    if (typeof provider !== "string" || !provider.trim() || typeof id !== "string" || !id.trim()) return null;
    return `${provider.trim()}/${id.trim()}`;
  }

  function modelKeyOfSession(info: Record<string, unknown> | null | undefined): string | null {
    if (!info) return null;
    return modelKeyOf(info.model);
  }

  function resetNearLimitRetries(sessionID: string): void {
    nearLimitRetries.delete(sessionID);
  }

  function cancelPendingStepFailure(sessionID: string): void {
    const pending = pendingStepFailures.get(sessionID);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingStepFailures.delete(sessionID);
  }

  async function modelChangedSince(sessionID: string, failedModel: string | null): Promise<boolean> {
    if (!failedModel) return false;
    const hint = currentModels.get(sessionID);
    if (hint && hint !== failedModel) return true;
    const info = await getSession(sessionID);
    const nowKey = modelKeyOfSession(info);
    if (nowKey) {
      currentModels.set(sessionID, nowKey);
      return nowKey !== failedModel;
    }
    return !!hint && hint !== failedModel;
  }

  async function listChildren(sessionID: string): Promise<Array<{ id: string }>> {
    const out: Array<{ id: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const qs = new URLSearchParams({ parentID: sessionID, limit: "100" });
      if (cursor) qs.set("cursor", cursor);
      const res = await engineJson(`/api/session?${qs.toString()}`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) break;
      const data = unwrapData(res.body);
      const arr = Array.isArray(data)
        ? data
        : isObject(res.body) && Array.isArray(res.body.data)
          ? res.body.data
          : [];
      for (const s of arr) {
        if (isObject(s) && typeof s.id === "string") out.push({ id: s.id });
      }
      const cursorObj = isObject(res.body) && isObject(res.body.cursor) ? res.body.cursor : null;
      cursor = cursorObj && typeof cursorObj.next === "string" ? cursorObj.next : null;
      if (!cursor || arr.length === 0) break;
    }
    return out;
  }

  function watchesPath(): string {
    return join(stateBaseDir(), "opencode-webui", "brother-watches.json");
  }

  function readWatches(): { sig: string; linked: Map<string, string[]> } {
    const file = watchesPath();
    let sig = "none";
    try {
      const st = statSync(file);
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      return { sig, linked: new Map() };
    }
    let raw: unknown = null;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      raw = null;
    }
    const linked = new Map<string, string[]>();
    if (!isObject(raw)) return { sig, linked };
    for (const [child, entry] of Object.entries(raw)) {
      if (!isObject(entry) || !isSafeSessionKey(child)) continue;
      const parents = new Set<string>();
      if (typeof entry.parent === "string" && entry.parent) parents.add(entry.parent);
      if (isObject(entry.links)) {
        for (const p of Object.keys(entry.links)) if (p) parents.add(p);
      }
      for (const parent of parents) {
        const list = linked.get(parent) ?? [];
        list.push(child);
        linked.set(parent, list);
      }
    }
    return { sig, linked };
  }

  async function computeClosure(markedIds: string[]): Promise<Map<string, SessionProviderInfo>> {
    const { linked } = readWatches();
    const out = new Map<string, SessionProviderInfo>();
    const queue: Array<{ id: string; inherited: string | null; from: string }> = markedIds.map((id) => ({
      id,
      inherited: null,
      from: id,
    }));
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (out.has(item.id)) continue;
      const info = await getSession(item.id);
      if (!info) {
        out.set(item.id, { providerID: item.inherited, source: providerSource(item.inherited) });
        continue;
      }
      const providerID = providerOfSession(info) ?? item.inherited;
      out.set(item.id, { providerID, source: providerSource(providerID) });
      const kids = await listChildren(item.id);
      for (const kid of kids) queue.push({ id: kid.id, inherited: providerID, from: item.id });
      for (const child of linked.get(item.id) ?? []) queue.push({ id: child, inherited: providerID, from: item.id });
    }
    return out;
  }

  function invalidateClosure(): void {
    closureCache = { at: 0, key: "", ids: closureCache.ids, inflight: null };
  }

  async function getClosure(force = false): Promise<Map<string, SessionProviderInfo>> {
    const marked = Object.keys(state.marked).sort();
    if (marked.length === 0) return new Map();
    const watches = readWatches();
    const key = `${marked.join(",")}|${watches.sig}`;
    const now = Date.now();
    if (!force && closureCache.key === key && now - closureCache.at < GATED_TTL_MS) return closureCache.ids;
    if (closureCache.inflight && closureCache.inflight.key === key) return closureCache.inflight.promise;
    const promise = computeClosure(marked)
      .then((ids) => {
        closureCache = { at: Date.now(), key, ids, inflight: null };
        return ids;
      })
      .catch(() => {
        closureCache = { at: closureCache.at, key: closureCache.key, ids: closureCache.ids, inflight: null };
        return closureCache.ids;
      });
    closureCache = { at: closureCache.at, key: closureCache.key, ids: closureCache.ids, inflight: { key, promise } };
    return promise;
  }

  function addPending(key: string, sessionID: string): void {
    if (!key || !sessionID) return;
    pendingOwners.set(key, sessionID);
    let set = pendingBySession.get(sessionID);
    if (!set) {
      set = new Set();
      pendingBySession.set(sessionID, set);
    }
    set.add(key);
  }

  function removePending(key: string): void {
    const sid = pendingOwners.get(key);
    if (!sid) return;
    pendingOwners.delete(key);
    const set = pendingBySession.get(sid);
    if (set) {
      set.delete(key);
      if (set.size === 0) pendingBySession.delete(sid);
    }
  }

  async function pendingState(sessionID: string): Promise<"pending" | "clear" | "unknown"> {
    if ((pendingBySession.get(sessionID)?.size ?? 0) > 0) return "pending";
    let sawError = false;
    for (const suffix of ["permission", "form"]) {
      const res = await engineJson(`/api/session/${encodeURIComponent(sessionID)}/${suffix}`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        if (res.status !== 404) sawError = true;
        continue;
      }
      const data = unwrapData(res.body);
      if (Array.isArray(data) && data.length > 0) return "pending";
    }
    if (sawError) return "unknown";
    return "clear";
  }

  async function getActiveSessionIDs(): Promise<Set<string>> {
    const out = new Set(activeSessions);
    const res = await engineJson("/api/session/active", { signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const data = unwrapData(res.body);
      if (isObject(data)) {
        for (const [id, value] of Object.entries(data)) {
          if (!isSafeSessionKey(id)) continue;
          if (isObject(value) && value.type === "idle") continue;
          out.add(id);
        }
      } else if (Array.isArray(data)) {
        for (const item of data) {
          if (typeof item === "string") out.add(item);
          else if (isObject(item) && typeof item.id === "string") out.add(item.id);
        }
      }
    }
    return out;
  }

  async function resolveSessionRef(ref: string): Promise<{ id: string } | { error: string }> {
    const text = String(ref ?? "").trim();
    if (!text) return { error: "no session given" };
    if (/^ses_[A-Za-z0-9]+$/.test(text)) {
      const info = await getSession(text);
      if (info) return { id: text };
      return { error: `session not found: ${text}` };
    }
    const res = await engineJson(`/api/session?search=${encodeURIComponent(text)}&limit=10`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { error: "session lookup failed" };
    const data = unwrapData(res.body);
    const arr = Array.isArray(data) && data.every(isObject) ? (data as Array<Record<string, unknown>>) : [];
    if (arr.length === 0) return { error: `no session matches "${text}"` };
    const lower = text.toLowerCase();
    const exact = arr.filter((s) => String(s.title ?? "").toLowerCase() === lower);
    if (exact.length === 1 && typeof exact[0]!.id === "string") return { id: exact[0]!.id as string };
    if (arr.length === 1 && typeof arr[0]!.id === "string") return { id: arr[0]!.id as string };
    return {
      error:
        `several sessions match "${text}": ` +
        arr
          .slice(0, 8)
          .map((s) => `- ${String(s.id)} "${truncate(String(s.title ?? ""), 60)}"`)
          .join("\n"),
    };
  }

  // -------------------------------------------------------------------------
  // usage + pause gate
  // -------------------------------------------------------------------------

  async function fetchUsage(source: ProviderSourceKey, opts: { force?: boolean } = {}): Promise<ProviderUsage> {
    const usage = await usageReader.get(source, opts);
    lastUsage[source] = usage;
    return usage;
  }

  async function checkLegacy(force = false): Promise<boolean> {
    const now = Date.now();
    if (!force && now - legacyCheckedAt < 5_000) return legacyActive;
    legacyCheckedAt = now;
    const res = await engineJson("/api/plugin", { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return legacyActive;
    const data = unwrapData(res.body);
    const list = Array.isArray(data) ? data : [];
    let found = false;
    for (const raw of list) {
      if (!isObject(raw)) continue;
      const stateObj = isObject(raw.state) ? raw.state : raw;
      if (stateObj.status !== "active") continue;
      const id = typeof raw.id === "string" ? raw.id : "";
      const source = isObject(raw.source) ? raw.source : null;
      const path = source && typeof source.path === "string" ? source.path : "";
      if (id === "claude-pause" || /[\\/]claude-pause[\\/]/.test(path)) {
        found = true;
        break;
      }
    }
    legacyActive = found;
    legacyMessage = found
      ? "The old claude-pause plugin is still loaded; pause-before-limit is inactive here so a chat is never handled twice. Remove the old plugin to let this feature take over."
      : null;
    if (found && !legacyWarned) {
      legacyWarned = true;
      console.warn("[webui] limits: old claude-pause plugin is still loaded — pause-before-limit stays inactive");
    }
    return legacyActive;
  }

  function emitState(): void {
    try {
      deps.emitEvent({ type: "webui.limits", data: { state: getState() } });
    } catch {
      /* event fan-out must never break limits */
    }
  }

  function providerGateSignature(): string {
    return JSON.stringify({
      active: gateState.active,
      reason: gateState.reason,
      providers: Object.fromEntries(
        Object.entries(gateState.providers).map(([source, p]) => [source, p ? { gate: p.gate, reason: p.reason, clearAt: p.clearAt } : null]),
      ),
      legacy: legacyActive,
    });
  }

  function applyNonEvaluatedGate(active: false, reason: string, opts: { resumeAll: boolean; legacy?: boolean }): void {
    const previous = gateState;
    gateState = {
      active,
      reason,
      changedAt: previous.active !== active || previous.reason !== reason ? Date.now() : previous.changedAt,
      providers: opts.legacy ? previous.providers : {},
    };
    const sig = providerGateSignature();
    if (sig !== lastGateEmit) {
      lastGateEmit = sig;
      emitState();
    }
    if (!opts.legacy && opts.resumeAll) {
      void resumePausedSessions().catch((err) => console.error("[webui] limits: resume failed:", textOf(err)));
    }
  }

  async function evaluateGate(opts: { forceUsage?: boolean; forceLegacy?: boolean; forceClosure?: boolean } = {}): Promise<void> {
    if (gateEvalRunning) return;
    gateEvalRunning = true;
    try {
      const now = Date.now();
      await checkLegacy(opts.forceLegacy === true);
      const markedIds = Object.keys(state.marked);
      if (!state.settings.pauseEnabled || markedIds.length === 0) {
        const reason = !state.settings.pauseEnabled ? "disabled" : "no marked sessions";
        applyNonEvaluatedGate(false, reason, { resumeAll: true });
        nextGateEvalAt = now + GATE_POLL_OFF_MS;
        return;
      }
      if (legacyActive) {
        applyNonEvaluatedGate(false, legacyMessage ?? "old plugin handles pausing", { resumeAll: false, legacy: true });
        nextGateEvalAt = now + 5_000;
        return;
      }
      if (state.overrideUntil > now) {
        applyNonEvaluatedGate(false, `overridden until ${localTimeText(state.overrideUntil)}`, { resumeAll: true });
        nextGateEvalAt = Math.min(state.overrideUntil + 1000, now + GATE_POLL_OFF_MS);
        return;
      }

      const closure = await getClosure(opts.forceClosure === true);
      const sourcesInUse = new Set<ProviderSourceKey>();
      for (const info of closure.values()) if (info.source) sourcesInUse.add(info.source);

      const previous = gateState;
      const providers: Partial<Record<ProviderSourceKey, ProviderGate>> = {};
      for (const source of sourcesInUse) {
        const usage = await fetchUsage(source, {
          force: opts.forceUsage === true || previous.providers[source]?.gate === true,
        });
        const verdict = verdictForUsage(usage, state.settings, Date.now());
        const prev = previous.providers[source];
        if (!verdict.decided && prev) {
          providers[source] = { ...prev, verdict, usageAt: usage.fetchedAt };
        } else {
          providers[source] = {
            gate: verdict.gate,
            reason: verdict.reasons.join("; ") || "under both limits",
            clearAt: verdict.clearAt,
            verdict,
            usageAt: usage.fetchedAt,
          };
        }
      }
      const active = Object.values(providers).some((p) => p && p.gate);
      const overParts = Object.entries(providers)
        .filter(([, p]) => p && p.gate)
        .map(([source, p]) => `${providerLabel(source as ProviderSourceKey)}: ${p!.reason}`);
      const reason = active ? overParts.join("; ") : "under both limits";
      const newlyGated: ProviderSourceKey[] = [];
      const cleared: ProviderSourceKey[] = [];
      for (const [source, p] of Object.entries(providers) as Array<[ProviderSourceKey, ProviderGate]>) {
        if (p.gate && !previous.providers[source]?.gate) newlyGated.push(source);
      }
      for (const source of Object.keys(previous.providers) as ProviderSourceKey[]) {
        if (previous.providers[source]?.gate && !providers[source]?.gate) cleared.push(source);
      }
      gateState = {
        active,
        reason,
        changedAt: previous.active !== active ? Date.now() : previous.changedAt,
        providers,
      };
      const sig = providerGateSignature();
      if (sig !== lastGateEmit) {
        lastGateEmit = sig;
        emitState();
      }
      if (newlyGated.length > 0) {
        void interruptGatedSessions(newlyGated, closure).catch((err) =>
          console.error("[webui] limits: pause failed:", textOf(err)),
        );
      }
      if (cleared.length > 0) {
        if (!active) {
          void resumePausedSessions().catch((err) => console.error("[webui] limits: resume failed:", textOf(err)));
        } else {
          void resumePausedSessions(cleared, closure).catch((err) =>
            console.error("[webui] limits: resume failed:", textOf(err)),
          );
        }
      } else if (!active && (previous.active || pausedSessions.size > 0)) {
        void resumePausedSessions().catch((err) => console.error("[webui] limits: resume failed:", textOf(err)));
      }
      if (active) {
        const clears = Object.values(providers)
          .filter((p): p is ProviderGate => !!p && p.gate)
          .map((p) => p.clearAt)
          .filter((t): t is number => typeof t === "number" && t > Date.now());
        const earliest = clears.length > 0 ? Math.min(...clears) : Number.POSITIVE_INFINITY;
        nextGateEvalAt = Math.min(now + GATE_POLL_ON_MS, Math.max(now + 1000, Math.min(earliest + 2000, now + GATE_POLL_ON_MS)));
      } else {
        nextGateEvalAt = now + GATE_POLL_OFF_MS;
      }
    } finally {
      gateEvalRunning = false;
    }
  }

  async function interruptGatedSessions(
    sources: ProviderSourceKey[],
    closure: Map<string, SessionProviderInfo>,
  ): Promise<void> {
    if (legacyActive) return;
    const active = await getActiveSessionIDs();
    for (const id of active) {
      const info = closure.get(id);
      if (!info || !info.source || !sources.includes(info.source)) continue;
      if (pausedSessions.has(id)) continue;
      if (pauseInterrupting.has(id)) continue;
      pauseInterrupting.add(id);
      try {
        const res = await engineJson(`/api/session/${encodeURIComponent(id)}/interrupt`, {
          method: "POST",
          signal: AbortSignal.timeout(5_000),
        });
        const data = unwrapData(res.body);
        const interrupted = !isObject(data) || data.interrupted !== false;
        if (res.ok && interrupted) {
          pausedSessions.add(id);
          saveNow();
          emitState();
        }
      } catch {
        /* best effort */
      } finally {
        setTimeout(() => pauseInterrupting.delete(id), 4_000).unref?.();
      }
    }
  }

  async function resumePausedSessions(
    onlySources?: ProviderSourceKey[],
    closureHint?: Map<string, SessionProviderInfo>,
  ): Promise<void> {
    if (pausedSessions.size === 0 || legacyActive) return;
    const closure = closureHint ?? (await getClosure(true));
    const ids = [...pausedSessions];
    const toSend: string[] = [];
    for (const id of ids) {
      if (onlySources) {
        let info = closure.get(id);
        if (!info) {
          const sessionInfo = await getSession(id);
          const providerID = providerOfSession(sessionInfo);
          info = { providerID, source: providerSource(providerID) };
        }
        if (!info.source || onlySources.includes(info.source)) {
          // The session's provider gate is off (or unknown); safe to resume.
        } else {
          continue;
        }
      }
      const pending = await pendingState(id);
      if (pending === "pending") continue; // never resume a chat waiting for an answer
      if (pending === "unknown") continue; // try again next tick
      pausedSessions.delete(id);
      if (activeSessions.has(id)) continue;
      toSend.push(id);
    }
    saveNow();
    for (const id of toSend) {
      await sendSyntheticContinue(
        id,
        "Usage limits were reached, so this work was paused automatically. The limits are clear now — continue where you left off.",
        "resume",
      );
      emitState();
    }
  }

  async function gateWait(sessionID: string): Promise<{ wait: boolean; reason?: string }> {
    await checkLegacy();
    if (legacyActive) return { wait: false, reason: "old plugin handles pausing" };
    if (!state.settings.pauseEnabled || Object.keys(state.marked).length === 0) return { wait: false };
    if (state.overrideUntil > Date.now()) return { wait: false, reason: "overridden" };
    if (Date.now() >= nextGateEvalAt && !gateEvalRunning) {
      await evaluateGate();
    }
    if (!gateState.active) return { wait: false };
    const closure = await getClosure(false);
    const info = closure.get(sessionID);
    if (!info || !info.source) return { wait: false };
    const providerGate = gateState.providers[info.source];
    if (!providerGate?.gate) return { wait: false };
    return { wait: true, reason: `${providerLabel(info.source)}: ${providerGate.reason}` };
  }

  // -------------------------------------------------------------------------
  // synthetic continues / limit detection
  // -------------------------------------------------------------------------

  async function sendSyntheticContinue(
    sessionID: string,
    text: string,
    kind: string,
    extra: Record<string, unknown> = {},
  ): Promise<boolean> {
    const res = await engineJson(`/api/session/${encodeURIComponent(sessionID)}/synthetic`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        description: kind === "resume" ? "Usage limit cleared; work resumed" : "Usage limit reset; work continues",
        metadata: { source: "webui-limits", kind, ...extra },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  }

  function suppressAbortMessage(sessionID: string, messageID: unknown): void {
    if (typeof messageID !== "string" || !messageID || !isSafeSessionKey(sessionID)) return;
    const list = state.suppressedAborts[sessionID] ?? [];
    if (list.includes(messageID)) return;
    list.push(messageID);
    if (list.length > 50) list.splice(0, list.length - 50);
    state.suppressedAborts[sessionID] = list;
    const keys = Object.keys(state.suppressedAborts);
    if (keys.length > 500) {
      for (const id of keys.slice(0, keys.length - 500)) delete state.suppressedAborts[id];
    }
    saveNow();
    emitState();
  }

  function deleteContinuation(sessionID: string, reason?: string): void {
    const rec = state.continuations[sessionID];
    if (!rec) return;
    delete state.continuations[sessionID];
    saveNow();
    emitState();
    void reason;
  }

  function cancelContinuation(sessionID: string, reason: string): void {
    const rec = state.continuations[sessionID];
    if (!rec) return;
    if (rec.status === "exhausted") {
      // Exhausted notices stay until the user dismisses or sends a new message.
      if (reason === "new message" || reason === "deleted") deleteContinuation(sessionID, reason);
      return;
    }
    deleteContinuation(sessionID, reason);
  }

  async function resetForSession(sessionID: string, message: string, now: number): Promise<{ resetAt: number | null; source?: "usage" | "error" }> {
    const rec = state.continuations[sessionID];
    const info = await getSession(sessionID);
    const providerID = providerOfSession(info) ?? rec?.providerID ?? null;
    const source = providerSource(providerID);
    let usageReset: number | null = null;
    if (source) {
      let usage = await fetchUsage(source);
      usageReset = resetForSourceUsage(usage, message, now);
      if (usageReset === null) {
        usage = await fetchUsage(source, { force: true });
        usageReset = resetForSourceUsage(usage, message, now);
      }
    }
    if (usageReset !== null) return { resetAt: usageReset, source: "usage" };
    const parsed = parseResetFromText(message, now);
    if (parsed !== null) return { resetAt: parsed, source: "error" };
    return { resetAt: null };
  }

  async function stopEngineRetry(
    sessionID: string,
    failedModel: string | null = null,
    messageID?: unknown,
  ): Promise<"stopped" | "changed" | "throttled"> {
    // detectLimit awaited network calls; re-check the model right before interrupting.
    if (failedModel && (await modelChangedSince(sessionID, failedModel))) return "changed";
    const now = Date.now();
    const last = lastLimitInterruptAt.get(sessionID) ?? 0;
    if (now - last < 2000) return "throttled";
    lastLimitInterruptAt.set(sessionID, now);
    limitInterrupting.add(sessionID);
    if (messageID !== undefined) suppressAbortMessage(sessionID, messageID);
    try {
      await engineJson(`/api/session/${encodeURIComponent(sessionID)}/interrupt`, {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      /* best effort */
    } finally {
      setTimeout(() => limitInterrupting.delete(sessionID), 4_000).unref?.();
    }
    return "stopped";
  }

  async function detectLimit(
    sessionID: string,
    err: LimitErrorLike,
    hintResetAt?: number | null,
    failedModel: string | null = null,
  ): Promise<boolean> {
    const now = Date.now();
    const message = `${String(err.type ?? "error")}: ${String(err.message ?? "")}`.trim();
    const existing = state.continuations[sessionID];
    if (existing && existing.status !== "continuing") {
      if (now - existing.updatedAt < 10_000) return false; // duplicate event for the same failed turn
    }
    const chained = !!existing && existing.status === "continuing";
    const attempts = chained ? existing!.attempts : 0;
    const info = await getSession(sessionID);
    if (failedModel) {
      const nowKey = modelKeyOfSession(info);
      if (nowKey) currentModels.set(sessionID, nowKey);
      const currentKey = nowKey ?? currentModels.get(sessionID) ?? null;
      if (currentKey && currentKey !== failedModel) return false; // someone already handled it
    }
    const providerID = providerOfSession(info) ?? existing?.providerID ?? null;
    const source = providerSource(providerID);
    const reset = await resetForSession(sessionID, message, now);
    let resetAt = reset.resetAt;
    let resetSource = reset.source;
    if ((resetAt === null || resetAt <= now) && typeof hintResetAt === "number" && hintResetAt > now) {
      resetAt = Math.floor(hintResetAt);
      resetSource = "error";
    }
    if (failedModel && (await modelChangedSince(sessionID, failedModel))) return false;
    const base: ContinuationRecord = {
      sessionID,
      status: "limited",
      scheduled: false,
      resetAt,
      ...(resetSource ? { resetSource } : {}),
      attempts,
      maxAttempts: MAX_CONTINUE_ATTEMPTS,
      providerID,
      providerLabel: source ? providerLabel(source) : providerID,
      message: message.slice(0, 2000),
      detectedAt: existing && chained ? existing.detectedAt : now,
      updatedAt: now,
      lastContinueAt: existing?.lastContinueAt,
    };
    if (chained) {
      base.attempts = attempts;
      if (attempts >= MAX_CONTINUE_ATTEMPTS) {
        base.status = "exhausted";
        base.scheduled = false;
        base.note = `Still limited after ${attempts} resets — wait for the next reset or continue manually.`;
      } else if (resetAt !== null && resetAt > now) {
        base.status = "scheduled";
        base.scheduled = true;
        base.note = `Still limited after the reset — waiting for the next reset (${attempts}/${MAX_CONTINUE_ATTEMPTS}).`;
      } else {
        base.status = "limited";
        base.scheduled = false;
        base.note = "Still limited after the reset; the next reset time is unknown — pick a time or continue manually.";
      }
    } else {
      const auto = state.settings.alwaysContinueAtReset && resetAt !== null && resetAt > now;
      base.status = auto ? "scheduled" : "limited";
      base.scheduled = auto;
      base.attempts = 0;
      base.lastContinueAt = undefined;
      if (auto) base.note = "Always continue at reset is on — continuing automatically at the reset.";
    }
    state.continuations[sessionID] = base;
    saveNow();
    emitState();
    return true;
  }

  function scheduleStepFailure(sessionID: string, err: LimitErrorLike, messageID: unknown): void {
    cancelPendingStepFailure(sessionID);
    const failedModel = stepModels.get(sessionID) ?? currentModels.get(sessionID) ?? null;
    const timer = setTimeout(() => {
      const pending = pendingStepFailures.get(sessionID);
      if (!pending || pending.timer !== timer) return;
      pendingStepFailures.delete(sessionID);
      void (async () => {
        const recorded = await detectLimit(sessionID, err, null, failedModel).catch((err2) => {
          console.error("[webui] limits: detect failed:", textOf(err2));
          return false;
        });
        if (!recorded) return;
        void clearSnoozeChain(sessionID, "failed");
        suppressAbortMessage(sessionID, messageID);
      })();
    }, STEP_FAILURE_GRACE_MS);
    timer.unref?.();
    pendingStepFailures.set(sessionID, { timer, err, messageID });
  }

  async function fireContinuation(sessionID: string): Promise<void> {
    const rec = state.continuations[sessionID];
    if (!rec || rec.status !== "scheduled" || !rec.scheduled) return;
    if (firing.has(sessionID)) return;
    firing.add(sessionID);
    try {
      const pending = await pendingState(sessionID);
      const now = Date.now();
      if (pending === "pending") {
        rec.status = "blocked";
        rec.scheduled = false;
        rec.note = "Not continued: this chat is waiting for your permission or answer.";
        rec.updatedAt = now;
        saveNow();
        emitState();
        return;
      }
      if (pending === "unknown") {
        const last = lastFireTry.get(sessionID) ?? 0;
        if (now - last < 5_000) return;
        lastFireTry.set(sessionID, now);
        return;
      }
      rec.status = "continuing";
      rec.scheduled = false;
      rec.attempts += 1;
      rec.lastContinueAt = now;
      rec.updatedAt = now;
      saveNow();
      emitState();
      const ok = await sendSyntheticContinue(
        sessionID,
        "Your usage limit has reset. Continue the work exactly where you left off.",
        "continue",
        { attempt: rec.attempts, resetAt: rec.resetAt },
      );
      if (!ok) {
        rec.status = "limited";
        rec.scheduled = false;
        rec.attempts = Math.max(0, rec.attempts - 1);
        rec.note = "Could not send the continue message — try Continue now.";
        rec.updatedAt = Date.now();
        saveNow();
        emitState();
      }
    } finally {
      firing.delete(sessionID);
      lastFireTry.delete(sessionID);
    }
  }

  async function continueNow(sessionID: string, opts: { reason?: string } = {}): Promise<{ ok: boolean; output?: string; error?: string }> {
    const info = await getSession(sessionID);
    if (!info) return { ok: false, error: `session not found: ${sessionID}` };
    const pending = await pendingState(sessionID);
    if (pending === "pending") {
      return { ok: false, error: "This chat is waiting for your permission or answer; it will not be continued." };
    }
    if (pending === "unknown") return { ok: false, error: "Could not check whether this chat is waiting for an answer; try again." };
    const text =
      opts.reason === "model"
        ? "You switched to a model with room. Continue the work where you left off."
        : opts.reason === "account"
          ? "You switched to an account with room. Continue the work where you left off."
          : "Continue the work where you left off.";
    delete state.continuations[sessionID];
    saveNow();
    emitState();
    const ok = await sendSyntheticContinue(sessionID, text, opts.reason ?? "continue-now");
    return ok ? { ok: true, output: `Continued ${sessionID}.` } : { ok: false, error: "Could not send the continue message." };
  }

  async function armContinueAt(sessionID: string, atInput: unknown): Promise<{ ok: boolean; output?: string; error?: string }> {
    const now = Date.now();
    let resetAt: number | null = null;
    let resetSource: "usage" | "error" | "user" = "user";
    if (atInput !== undefined && atInput !== null && atInput !== "") {
      const parsed = parseAbsoluteTime(atInput);
      if (parsed === null) return { ok: false, error: "Could not read that time; use an absolute local date/time." };
      if (parsed <= now) return { ok: false, error: "That time is already in the past." };
      resetAt = parsed;
      resetSource = "user";
    } else {
      const rec = state.continuations[sessionID];
      if (rec?.resetAt && rec.resetAt > now) {
        resetAt = rec.resetAt;
        resetSource = rec.resetSource ?? "usage";
      } else {
        const resolved = await resetForSession(sessionID, rec?.message ?? "", now);
        if (resolved.resetAt !== null && resolved.resetAt > now) {
          resetAt = resolved.resetAt;
          resetSource = resolved.source ?? "usage";
        }
      }
    }
    if (resetAt === null) {
      return { ok: false, error: "The reset time is unknown. Pick a time to continue at." };
    }
    const info = await getSession(sessionID);
    if (!info) return { ok: false, error: `session not found: ${sessionID}` };
    const existing = state.continuations[sessionID];
    const providerID = providerOfSession(info) ?? existing?.providerID ?? null;
    const source = providerSource(providerID);
    state.continuations[sessionID] = {
      sessionID,
      status: "scheduled",
      scheduled: true,
      resetAt,
      resetSource,
      attempts: existing?.attempts ?? 0,
      maxAttempts: MAX_CONTINUE_ATTEMPTS,
      providerID,
      providerLabel: source ? providerLabel(source) : providerID,
      message: existing?.message ?? "Stopped by a usage limit",
      detectedAt: existing?.detectedAt ?? now,
      updatedAt: now,
      lastContinueAt: existing?.lastContinueAt,
      note: "Will continue automatically once at the reset.",
    };
    saveNow();
    emitState();
    return { ok: true, output: `Will continue ${sessionID} at ${localTimeText(resetAt)}.` };
  }

  // -------------------------------------------------------------------------
  // snooze
  // -------------------------------------------------------------------------

  function clearSnooze(sessionID: string, _why: string): void {
    const flag = deps.sessionFlags.getFlags()[sessionID];
    if (!flag || flag.snoozedUntil === undefined) return;
    deps.applyFlags({ [sessionID]: { snoozedUntil: null, snoozedAt: null } });
    emitState();
  }

  function anySnoozed(): boolean {
    return Object.values(deps.sessionFlags.getFlags()).some((flag) => typeof flag.snoozedUntil === "number");
  }

  /** Wake the chat itself and any snoozed parent chats (a subagent asked/failed). */
  async function clearSnoozeChain(sessionID: string, why: string): Promise<void> {
    clearSnooze(sessionID, why);
    if (!anySnoozed()) return;
    let current = sessionID;
    const seen = new Set<string>([current]);
    for (let depth = 0; depth < 8; depth++) {
      const info = await getSession(current);
      const parent = info && typeof info.parentID === "string" ? info.parentID : null;
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      clearSnooze(parent, why);
      current = parent;
      if (!anySnoozed()) break;
    }
  }

  function parseAbsoluteTime(input: unknown): number | null {
    if (typeof input === "number" && Number.isFinite(input)) return Math.floor(input);
    if (typeof input !== "string") return null;
    const text = input.trim();
    if (!text) return null;
    const t = Date.parse(text);
    if (Number.isFinite(t)) return Math.floor(t);
    return null;
  }

  async function knownResetForSnooze(sessionID: string, now: number): Promise<number | null> {
    const rec = state.continuations[sessionID];
    if (rec?.resetAt && rec.resetAt > now) return rec.resetAt;
    const info = await getSession(sessionID);
    const source = providerSource(providerOfSession(info));
    const sources: ProviderSourceKey[] = source ? [source] : ["claude", "opencode-go"];
    let best: number | null = null;
    for (const raw of sources) {
      const usage = lastUsage[raw] ?? (await fetchUsage(raw));
      for (const win of usage.windows) {
        if (!win.resetsAt) continue;
        const t = Date.parse(win.resetsAt);
        if (!Number.isFinite(t) || t <= now) continue;
        // Prefer a session/5-hour reset; fall back to the nearest future reset.
        const candidate = win.kind === "session" ? t : t;
        if (best === null || candidate < best) best = candidate;
      }
    }
    return best;
  }

  async function resolveSnoozeUntil(
    sessionID: string,
    input: unknown,
    now: number,
  ): Promise<{ at: number } | { error: string }> {
    if (typeof input === "number" && Number.isFinite(input)) {
      const at = Math.floor(input);
      if (at <= now) return { error: "Pick a time in the future." };
      if (at - now > MAX_SNOOZE_MS) return { error: "That snooze time is too far away." };
      return { at };
    }
    const text = String(input ?? "").trim();
    if (!text) return { error: "A snooze time is required." };
    const lower = text.toLowerCase();
    if (lower === "reset") {
      const at = await knownResetForSnooze(sessionID, now);
      if (at === null) return { error: "No reset time is known for this chat; pick a time instead." };
      return { at };
    }
    const dur = parseDurationText(text);
    if (dur !== null) {
      const at = now + dur;
      if (at - now > MAX_SNOOZE_MS) return { error: "That snooze time is too far away." };
      return { at };
    }
    if (lower === "this evening" || lower === "evening") {
      const d = new Date(now);
      let at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18, 0, 0, 0).getTime();
      if (at <= now) at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 20, 0, 0, 0).getTime();
      if (at <= now) at = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 18, 0, 0, 0).getTime();
      return { at };
    }
    if (lower === "tomorrow morning" || lower === "morning" || lower === "tomorrow") {
      const d = new Date(now);
      const at = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 0, 0, 0).getTime();
      return { at };
    }
    const parsed = parseAbsoluteTime(text);
    if (parsed !== null) {
      if (parsed <= now) return { error: "Pick a time in the future." };
      if (parsed - now > MAX_SNOOZE_MS) return { error: "That snooze time is too far away." };
      return { at: parsed };
    }
    return { error: `Could not read snooze time "${truncate(text, 60)}".` };
  }

  async function snoozeSession(sessionID: string, input: unknown, opts: { untilReset?: boolean } = {}): Promise<{ ok: boolean; output?: string; error?: string }> {
    const now = Date.now();
    const resolved = await resolveSnoozeUntil(sessionID, input, now);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const info = await getSession(sessionID);
    if (!info) return { ok: false, error: `session not found: ${sessionID}` };
    deps.applyFlags({ [sessionID]: { snoozedUntil: resolved.at, snoozedAt: now } });
    if (opts.untilReset) {
      const rec = state.continuations[sessionID];
      if (rec && rec.status === "scheduled") {
        rec.status = "limited";
        rec.scheduled = false;
        rec.note = "Snoozed until reset; continue manually or use Continue at reset.";
        rec.updatedAt = now;
        saveNow();
      }
    }
    emitState();
    return { ok: true, output: `Snoozed ${sessionID} until ${localTimeText(resolved.at)}.` };
  }

  function unsnoozeSession(sessionID: string): { ok: boolean; output?: string; error?: string } {
    const flag = deps.sessionFlags.getFlags()[sessionID];
    if (!flag || flag.snoozedUntil === undefined) return { ok: true, output: `${sessionID} is not snoozed.` };
    deps.applyFlags({ [sessionID]: { snoozedUntil: null, snoozedAt: null } });
    emitState();
    return { ok: true, output: `Unsnoozed ${sessionID}.` };
  }

  // -------------------------------------------------------------------------
  // pause actions: mark / override / switch
  // -------------------------------------------------------------------------

  async function markSession(sessionID: string, title?: string): Promise<{ ok: boolean; output?: string; error?: string }> {
    const info = await getSession(sessionID);
    if (!info) return { ok: false, error: `session not found: ${sessionID}` };
    if (state.marked[sessionID]) return { ok: true, output: `${sessionID} is already marked.` };
    const t = typeof info.title === "string" ? info.title : title ?? "";
    state.marked[sessionID] = { title: t.slice(0, 200), markedAt: Date.now() };
    saveNow();
    invalidateClosure();
    nextGateEvalAt = 0;
    void evaluateGate({ forceUsage: false, forceClosure: true }).catch(() => undefined);
    emitState();
    return {
      ok: true,
      output: `Marked ${sessionID}${t ? ` "${truncate(t, 60)}"` : ""} — its subagents and linked brother agents are gated too.`,
    };
  }

  async function unmarkSession(sessionID: string): Promise<{ ok: boolean; output?: string; error?: string }> {
    if (!state.marked[sessionID]) return { ok: true, output: `${sessionID} is not marked.` };
    delete state.marked[sessionID];
    saveNow();
    invalidateClosure();
    nextGateEvalAt = 0;
    void evaluateGate({ forceClosure: true }).catch(() => undefined);
    emitState();
    return { ok: true, output: `Unmarked ${sessionID}.` };
  }

  async function overrideAction(input: unknown): Promise<{ ok: boolean; output?: string; error?: string }> {
    const now = Date.now();
    const text = String(input ?? "").trim();
    if (/^(off|clear|reset|0|none|no)$/i.test(text) || input === null || input === false) {
      state.overrideUntil = 0;
      saveNow();
      nextGateEvalAt = 0;
      void evaluateGate().catch(() => undefined);
      emitState();
      return { ok: true, output: "Override cleared — the limits apply again." };
    }
    let durationMs = 60 * 60 * 1000;
    if (typeof input === "number" && Number.isFinite(input) && input > now) {
      state.overrideUntil = Math.floor(input);
    } else {
      const parsed = parseDurationText(text || "1h");
      if (parsed === null) return { ok: false, error: "Override duration must look like 30m, 2h or 1d, or 'off'." };
      durationMs = parsed;
      state.overrideUntil = now + durationMs;
    }
    saveNow();
    nextGateEvalAt = 0;
    void evaluateGate().catch(() => undefined);
    emitState();
    return {
      ok: true,
      output: `Pause gate overridden until ${localTimeText(state.overrideUntil)} — marked chats run despite the limits until then.`,
    };
  }

  async function resolveModelTarget(spec: string): Promise<{ model: { providerID: string; id: string } } | { error: string }> {
    const text = String(spec ?? "").trim();
    if (!text) return { error: "No model given (use provider/model, or a model id or name from the engine's list)." };
    const res = await engineJson("/api/model", { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return { error: `Could not read the engine's model list (HTTP ${res.status}).` };
    const data = unwrapData(res.body);
    const models = (Array.isArray(data) ? data : []).filter(
      (m): m is Record<string, unknown> =>
        isObject(m) &&
        typeof m.providerID === "string" &&
        typeof (m.modelID ?? m.id) === "string" &&
        String(m.modelID ?? m.id).length > 0,
    );
    if (models.length === 0) return { error: `Unknown model "${text}" — the engine reports no models.` };
    const modelId = (m: Record<string, unknown>): string => String(m.modelID ?? m.id ?? "");
    const rawId = (m: Record<string, unknown>): string => String(m.id ?? "");
    const label = (m: Record<string, unknown>): string => `${String(m.providerID)}/${modelId(m)}`;
    const toModel = (m: Record<string, unknown>) => ({ providerID: String(m.providerID), id: modelId(m) });
    const tooMany = (matches: Record<string, unknown>[], what: string) => {
      const shown = matches.slice(0, 12).map(label).join(", ");
      const more = matches.length > 12 ? `, and ${matches.length - 12} more` : "";
      return { error: `Several models match ${what} "${text}": ${shown}${more}. Use provider/model.` };
    };
    const lower = text.toLowerCase();
    const slash = lower.indexOf("/");
    const typedProvider = slash > 0 ? lower.slice(0, slash).trim() : "";
    const typedId = slash > 0 ? lower.slice(slash + 1).trim() : "";

    // 1. Exact provider/id (also the engine's composite id form).
    const exactProvider = models.filter((m) => {
      const provider = String(m.providerID).toLowerCase();
      const id = modelId(m).toLowerCase();
      const raw = rawId(m).toLowerCase();
      if (lower === `${provider}/${id}`) return true;
      if (raw && (lower === raw || lower === `${provider}/${raw}`)) return true;
      if (!typedProvider) return false;
      return typedProvider === provider && (typedId === id || (raw.length > 0 && typedId === raw));
    });
    if (exactProvider.length === 1) return { model: toModel(exactProvider[0]!) };
    if (exactProvider.length > 1) return tooMany(exactProvider, "provider/id");

    // 2. Exact model id / raw id.
    const exactId = models.filter((m) => {
      const id = modelId(m).toLowerCase();
      const raw = rawId(m).toLowerCase();
      return id === lower || (raw.length > 0 && raw === lower);
    });
    if (exactId.length === 1) return { model: toModel(exactId[0]!) };
    if (exactId.length > 1) return tooMany(exactId, "id");

    // 3. Unique partial match on id or name.
    const partial = models.filter((m) => {
      const id = modelId(m).toLowerCase();
      const raw = rawId(m).toLowerCase();
      const name = String(m.name ?? "").toLowerCase();
      const composite = `${String(m.providerID).toLowerCase()}/${id}`;
      return id.includes(lower) || (raw.length > 0 && raw.includes(lower)) || name.includes(lower) || composite.includes(lower);
    });
    if (partial.length === 1) return { model: toModel(partial[0]!) };
    if (partial.length > 1) return tooMany(partial, "name");
    return { error: `Unknown model "${text}" — use provider/model, or a model id or name from the engine's list.` };
  }

  async function switchModelAction(
    modelSpec: string,
    sessionRef?: string,
  ): Promise<{ ok: boolean; output?: string; error?: string }> {
    const resolved = await resolveModelTarget(modelSpec);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const model = resolved.model;
    let ids: string[] = [];
    if (sessionRef && sessionRef.trim()) {
      const r = await resolveSessionRef(sessionRef);
      if ("error" in r) return { ok: false, error: r.error };
      ids = [r.id];
    } else {
      const closure = await getClosure(true);
      ids = [...closure.keys()];
      for (const id of pausedSessions) if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) return { ok: false, error: "No gated sessions to switch (mark one first, or give a session)." };
    const lines: string[] = [];
    const switched: string[] = [];
    for (const id of ids) {
      const info = await getSession(id);
      if (!info) {
        lines.push(`- ${id}: missing`);
        continue;
      }
      const res = await engineJson(`/api/session/${encodeURIComponent(id)}/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        switched.push(id);
        lines.push(`- ${id}: switched to ${model.providerID}/${model.id}`);
      } else {
        lines.push(`- ${id}: switch failed (HTTP ${res.status})`);
      }
    }
    if (switched.length > 0) {
      invalidateClosure();
      nextGateEvalAt = 0;
      await evaluateGate({ forceClosure: true });
      // A switched session whose new provider has no active gate resumes right away.
      const newSource = providerSource(model.providerID);
      const providerGate = newSource ? gateState.providers[newSource]?.gate : false;
      for (const id of switched) {
        if (!pausedSessions.has(id)) continue;
        if (providerGate) continue;
        pausedSessions.delete(id);
        const pending = await pendingState(id);
        if (pending === "clear") await sendSyntheticContinue(id, "Usage limits no longer apply after switching model. Continue where you left off.", "resume");
      }
      saveNow();
      emitState();
    }
    return {
      ok: switched.length > 0,
      output: `Switched ${switched.length} session${switched.length === 1 ? "" : "s"} to ${model.providerID}/${model.id}\n${lines.join("\n")}`,
      ...(switched.length === 0 ? { error: "No session could be switched." } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // account/model switches
  // -------------------------------------------------------------------------

  async function roomForSource(source: ProviderSourceKey): Promise<boolean | null> {
    const usage = await fetchUsage(source, { force: true });
    const verdict = verdictForUsage(usage, state.settings, Date.now());
    if (!verdict.decided) return null;
    return !verdict.gate;
  }

  async function continueRecordsWithRoom(source: ProviderSourceKey | null, reason: "account" | "model"): Promise<void> {
    if (legacyActive) return;
    for (const id of Object.keys(state.continuations)) {
      const rec = state.continuations[id]!;
      if (rec.status !== "limited" && rec.status !== "scheduled" && rec.status !== "blocked") continue;
      if (source) {
        const info = await getSession(id);
        const recSource = providerSource(providerOfSession(info) ?? rec.providerID);
        if (recSource !== source) continue;
        const room = await roomForSource(source);
        if (room !== true) continue;
      } else {
        const info = await getSession(id);
        const recSource = providerSource(providerOfSession(info) ?? rec.providerID);
        if (!recSource) continue;
        const room = await roomForSource(recSource);
        if (room !== true) continue;
      }
      const pending = await pendingState(id);
      if (pending !== "clear") continue;
      delete state.continuations[id];
      saveNow();
      await sendSyntheticContinue(
        id,
        reason === "account"
          ? "You switched to an account with room. Continue the work where you left off."
          : "You switched to a model with room. Continue the work where you left off.",
        reason,
      );
      emitState();
    }
  }

  async function handleModelSelected(sessionID: string, providerID: string | null): Promise<void> {
    invalidateClosure();
    nextGateEvalAt = 0;
    const rec = state.continuations[sessionID];
    if (rec && (rec.status === "limited" || rec.status === "scheduled" || rec.status === "blocked")) {
      const oldSource = providerSource(rec.providerID);
      const newSource = providerSource(providerID);
      if (newSource !== oldSource) {
        if (newSource) {
          const room = await roomForSource(newSource);
          if (room === true) {
            const pending = await pendingState(sessionID);
            if (pending === "clear") {
              delete state.continuations[sessionID];
              saveNow();
              await sendSyntheticContinue(
                sessionID,
                "You switched to a model with room. Continue the work where you left off.",
                "model",
              );
              emitState();
              return;
            }
          } else if (room === null) {
            rec.note = `Switched to ${providerID ?? "another model"}; its usage is unknown — use Continue now to try.`;
            rec.updatedAt = Date.now();
            saveNow();
            emitState();
          }
        }
      }
    }
    void evaluateGate({ forceClosure: true }).catch(() => undefined);
  }

  async function handleCredentialEvent(data: Record<string, unknown>): Promise<void> {
    const integrationID = typeof data.integrationID === "string" ? data.integrationID : "";
    if (!integrationID) return;
    const source = providerSource(integrationID);
    if (!source) return;
    nextGateEvalAt = 0;
    await evaluateGate({ forceUsage: true, forceClosure: true });
    await continueRecordsWithRoom(source, "account");
  }

  // -------------------------------------------------------------------------
  // event tap
  // -------------------------------------------------------------------------

  function onEngineEvent(evt: { type?: unknown; data?: unknown; created?: unknown }): void {
    const type = typeof evt.type === "string" ? evt.type : "";
    if (!type) return;
    const data = isObject(evt.data) ? (evt.data as Record<string, unknown>) : {};
    const sid = typeof data.sessionID === "string" ? data.sessionID : "";

    // Pending-request memory (so a gate/continue never races a pending answer).
    if (type === "permission.asked" && sid && typeof data.id === "string") {
      addPending(`permission:${data.id}`, sid);
    } else if (type === "permission.replied" && typeof data.id === "string") {
      removePending(`permission:${data.id}`);
    } else if (type === "controller.permission" && typeof data.id === "string") {
      removePending(`permission:${data.id}`);
    } else if (type === "question.asked" && sid && typeof data.id === "string") {
      addPending(`question:${data.id}`, sid);
    } else if ((type === "question.replied" || type === "question.rejected") && typeof data.requestID === "string") {
      removePending(`question:${data.requestID}`);
    } else if (type === "form.created" && isObject(data.form)) {
      const form = data.form;
      if (typeof form.id === "string" && typeof form.sessionID === "string") {
        addPending(`form:${form.id}`, form.sessionID);
      }
    } else if (
      (type === "form.replied" || type === "form.cancelled" || type === "form.deleted") &&
      typeof data.id === "string"
    ) {
      removePending(`form:${data.id}`);
    }

    // Snooze early wake: asks something, fails, or gets a message from the user.
    if (sid) {
      if (type === "permission.asked" || type === "question.asked") void clearSnoozeChain(sid, "asked");
      if (type === "form.created") {
        const form = isObject(data.form) ? data.form : null;
        const formSid = form && typeof form.sessionID === "string" ? form.sessionID : sid;
        if (formSid) void clearSnoozeChain(formSid, "asked");
      }
      if (type === "session.error" || type === "session.execution.failed" || type === "session.step.failed") {
        const err = isObject(data.error) ? (data.error as LimitErrorLike) : null;
        if (type === "session.step.failed" && err && isLimitError(err)) {
          // Deferred with the limit decision: a near retry must not change snooze.
        } else if (!err || !isAbortError(err)) {
          void clearSnoozeChain(sid, "failed");
        }
      }
      if (type === "session.inbox.enqueued") {
        const item = isObject(data.item) ? data.item : null;
        if (item?.type === "user") {
          void clearSnoozeChain(sid, "user message");
          cancelContinuation(sid, "new message");
        }
      }
    }

    // Active-run tracking for pause interrupts.
    if (sid) {
      if (type === "session.execution.started") {
        activeSessions.add(sid);
        resetNearLimitRetries(sid);
        stepModels.delete(sid);
        cancelPendingStepFailure(sid);
      } else if (
        type === "session.execution.succeeded" ||
        type === "session.execution.failed" ||
        type === "session.execution.interrupted"
      ) {
        activeSessions.delete(sid);
        if (type === "session.execution.succeeded") resetNearLimitRetries(sid);
      } else if (type === "session.status") {
        const status = isObject(data.status) ? data.status.type : null;
        if (status === "busy") activeSessions.add(sid);
        else if (status === "idle") activeSessions.delete(sid);
      }
    }

    if (sid && type === "session.step.started") {
      const key = modelKeyOf(data.model);
      if (key) {
        const prev = currentModels.get(sid);
        if (prev && prev !== key) resetNearLimitRetries(sid);
        stepModels.set(sid, key);
        currentModels.set(sid, key);
      }
      cancelPendingStepFailure(sid);
    } else if (sid && type === "session.step.ended") {
      resetNearLimitRetries(sid);
      cancelPendingStepFailure(sid);
    }

    if (type === "session.created" || type === "session.deleted" || type === "session.model.selected" || type === "session.moved") {
      invalidateClosure();
    }

    if (type === "session.deleted" && sid) {
      delete state.continuations[sid];
      delete state.marked[sid];
      delete state.suppressedAborts[sid];
      pausedSessions.delete(sid);
      activeSessions.delete(sid);
      pendingBySession.delete(sid);
      stepModels.delete(sid);
      currentModels.delete(sid);
      resetNearLimitRetries(sid);
      cancelPendingStepFailure(sid);
      clearSnooze(sid, "deleted");
      saveNow();
      nextGateEvalAt = 0;
      emitState();
      return;
    }

    if (type === "session.model.selected" && sid) {
      const model = isObject(data.model) ? data.model : null;
      const modelKey = modelKeyOf(model);
      if (modelKey) {
        const prev = currentModels.get(sid) ?? stepModels.get(sid) ?? null;
        if (prev && prev !== modelKey) resetNearLimitRetries(sid);
        currentModels.set(sid, modelKey);
      }
      cancelPendingStepFailure(sid);
      let providerID = model && typeof model.providerID === "string" ? model.providerID : null;
      if (!providerID) {
        void getSession(sid).then((info) => {
          const p = providerOfSession(info);
          void handleModelSelected(sid, p);
        });
        return;
      }
      void handleModelSelected(sid, providerID).catch((err) =>
        console.error("[webui] limits: model switch handling failed:", textOf(err)),
      );
      return;
    }

    if (type === "session.execution.succeeded" && sid) {
      resetNearLimitRetries(sid);
      cancelPendingStepFailure(sid);
      const rec = state.continuations[sid];
      if (rec) deleteContinuation(sid, "succeeded");
      return;
    }

    if (type === "session.execution.interrupted" && sid) {
      if (!pauseInterrupting.has(sid) && !limitInterrupting.has(sid)) cancelContinuation(sid, "Stop");
      return;
    }

    if (type === "session.retry.scheduled" && sid) {
      const err = isObject(data.error) ? (data.error as LimitErrorLike) : null;
      if (err && !isAbortError(err) && isLimitError(err)) {
        cancelPendingStepFailure(sid);
        const failedModel = stepModels.get(sid) ?? currentModels.get(sid) ?? null;
        const messageID = data.assistantMessageID;
        const retryAfterMs =
          typeof data.retryAfterMs === "number" && Number.isFinite(data.retryAfterMs) && data.retryAfterMs > 0
            ? data.retryAfterMs
            : null;
        const at = typeof data.at === "number" && Number.isFinite(data.at) ? data.at : null;
        const atHint = at !== null && at > Date.now() ? at : null;
        const hint = retryAfterMs !== null ? Date.now() + retryAfterMs : atHint;
        const near = at !== null && at - Date.now() <= NEAR_RETRY_WINDOW_MS;
        void (async () => {
          if (await modelChangedSince(sid, failedModel)) {
            resetNearLimitRetries(sid);
            return;
          }
          if (near) {
            const typeKey = String(err.type ?? "");
            const prev = nearLimitRetries.get(sid);
            const same = !!prev && prev.model === (failedModel ?? "") && prev.type === typeKey;
            const count = same ? prev.count + 1 : 1;
            nearLimitRetries.set(sid, { model: failedModel ?? "", type: typeKey, count });
            if (count < NEAR_RETRY_TAKEOVER_COUNT) return;
          }
          clearSnooze(sid, "failed");
          const recorded = await detectLimit(sid, err, hint, failedModel).catch((err2) => {
            console.error("[webui] limits: detect retry failed:", textOf(err2));
            return false;
          });
          if (!recorded) return;
          const stopped = await stopEngineRetry(sid, failedModel, messageID);
          if (stopped === "changed") deleteContinuation(sid, "model changed");
        })();
      }
      return;
    }

    if (
      (type === "session.error" || type === "session.execution.failed" || type === "session.step.failed") &&
      sid
    ) {
      const err = isObject(data.error) ? (data.error as LimitErrorLike) : null;
      if (!err) return;
      if (isAbortError(err)) {
        if (limitInterrupting.has(sid)) suppressAbortMessage(sid, data.assistantMessageID);
        return;
      }
      if (isLimitError(err)) {
        if (type === "session.step.failed") {
          scheduleStepFailure(sid, err, data.assistantMessageID);
        } else {
          cancelPendingStepFailure(sid);
          const failedModel = stepModels.get(sid) ?? currentModels.get(sid) ?? null;
          void detectLimit(sid, err, null, failedModel)
            .then((recorded) => {
              if (recorded) suppressAbortMessage(sid, data.assistantMessageID);
            })
            .catch((err2) => console.error("[webui] limits: detect failed:", textOf(err2)));
        }
      } else {
        const rec = state.continuations[sid];
        if (rec?.status === "continuing") deleteContinuation(sid, "other error");
      }
      return;
    }

    if ((type === "credential.switched" || type === "credential.updated" || type === "integration.updated") && !type.startsWith("session.")) {
      void handleCredentialEvent(data).catch((err) =>
        console.error("[webui] limits: credential event failed:", textOf(err)),
      );
    }
  }

  function onEngineReconnect(): void {
    legacyCheckedAt = 0;
    nextGateEvalAt = 0;
    invalidateClosure();
    void evaluateGate({ forceLegacy: true, forceClosure: true }).catch(() => undefined);
  }

  function onProxyRequest(method: string, path: string): void {
    const m = method.toUpperCase();
    let match = /^\/api\/session\/([^/]+)\/interrupt$/.exec(path);
    if (match && m === "POST") {
      const sid = safeDecode(match[1]!);
      if (sid) cancelContinuation(sid, "Stop");
      return;
    }
    match = /^\/api\/session\/([^/]+)\/prompt$/.exec(path);
    if (match && m === "POST") {
      const sid = safeDecode(match[1]!);
      if (sid) {
        clearSnooze(sid, "user message");
        cancelContinuation(sid, "new message");
      }
      return;
    }
    match = /^\/api\/session\/([^/]+)$/.exec(path);
    if (match && m === "DELETE") {
      const sid = safeDecode(match[1]!);
      if (sid && state.continuations[sid]) {
        delete state.continuations[sid];
        saveNow();
        emitState();
      }
    }
  }

  function safeDecode(value: string): string {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function onFlagsChanged(changed: Record<string, SessionFlag>): void {
    let touched = false;
    for (const [id, flag] of Object.entries(changed)) {
      if (flag.settledAt !== undefined) {
        cancelContinuation(id, "settled");
      }
      touched = true;
    }
    if (touched) emitState();
  }

  // -------------------------------------------------------------------------
  // timers / snooze wake / pending actions
  // -------------------------------------------------------------------------

  async function tick(): Promise<void> {
    if (tickRunning) return;
    tickRunning = true;
    try {
      const now = Date.now();
      // Wake elapsed snoozes server-side (survives restarts; no browser needed).
      const flags = deps.sessionFlags.getFlags();
      for (const [id, flag] of Object.entries(flags)) {
        if (typeof flag.snoozedUntil === "number" && flag.snoozedUntil <= now) {
          deps.applyFlags({ [id]: { snoozedUntil: null, snoozedAt: null } });
          emitState();
        }
      }
      for (const id of Object.keys(state.continuations)) {
        const rec = state.continuations[id]!;
        if (rec.status === "scheduled" && rec.scheduled && rec.resetAt !== null && rec.resetAt <= now) {
          void fireContinuation(id);
        }
      }
      if (now >= nextGateEvalAt && !gateEvalRunning) {
        void evaluateGate().catch((err) => console.error("[webui] limits: gate evaluate failed:", textOf(err)));
      }
    } finally {
      tickRunning = false;
    }
  }

  function writeBridge(): void {
    bridgeToken = randomBytes(32).toString("base64url");
    const dir = dirname(deps.bridgeFile);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* best effort */
      }
      const tmp = `${deps.bridgeFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ url: deps.proxyUrl, token: bridgeToken }, null, 2)}\n`, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* best effort */
      }
      renameSync(tmp, deps.bridgeFile);
    } catch (err) {
      console.error("[webui] limits: could not write agent bridge:", textOf(err));
    }
  }

  // -------------------------------------------------------------------------
  // state + actions + HTTP
  // -------------------------------------------------------------------------

  function getState(): Record<string, unknown> {
    const now = Date.now();
    const flags = deps.sessionFlags.getFlags();
    const snoozed: Record<string, { until: number; at?: number }> = {};
    for (const [id, flag] of Object.entries(flags)) {
      if (typeof flag.snoozedUntil === "number" && flag.snoozedUntil > now) {
        snoozed[id] = { ...(flag.snoozedAt !== undefined ? { at: flag.snoozedAt } : {}), until: flag.snoozedUntil };
      }
    }
    return {
      settings: { ...state.settings },
      overrideUntil: state.overrideUntil,
      legacyPauseActive: legacyActive,
      legacyPauseMessage: legacyMessage,
      gate: {
        active: gateState.active,
        reason: gateState.reason,
        changedAt: gateState.changedAt,
        providers: gateState.providers,
      },
      marked: { ...state.marked },
      paused: [...pausedSessions],
      continuations: { ...state.continuations },
      suppressedAborts: { ...state.suppressedAborts },
      snoozed,
      usage: { ...lastUsage },
      maxAttempts: MAX_CONTINUE_ATTEMPTS,
      now,
    };
  }

  async function statusText(): Promise<string> {
    const now = Date.now();
    const lines: string[] = [];
    if (legacyActive) lines.push(`limits: pause-before-limit INACTIVE — ${legacyMessage}`);
    else if (!state.settings.pauseEnabled) lines.push("limits: pause-before-limit disabled");
    else if (state.overrideUntil > now) lines.push(`limits: pause gate overridden until ${localTimeText(state.overrideUntil)}`);
    else if (gateState.active) lines.push(`limits: PAUSED — ${gateState.reason}`);
    else lines.push("limits: armed — under the limits");
    lines.push(
      `pause settings: 5-hour stop at ${fmtPercent(state.settings.fiveHourStopAt)}, weekly pace ${state.settings.weeklyPace ? "on" : "off"}; always continue at reset ${state.settings.alwaysContinueAtReset ? "on" : "off"}`,
    );
    lines.push(`marked chats: ${Object.keys(state.marked).length}; paused chats: ${pausedSessions.size}`);
    for (const source of ["claude", "opencode-go"] as ProviderSourceKey[]) {
      const usage = lastUsage[source];
      if (usage) {
        for (const line of describeUsage(usage, now)) lines.push(`  ${line}`);
      } else {
        lines.push(`  ${providerLabel(source)} usage: not read yet`);
      }
    }
    const recs = Object.entries(state.continuations);
    if (recs.length > 0) {
      lines.push("limit stops:");
      for (const [id, rec] of recs) {
        const reset = rec.resetAt ? localTimeText(rec.resetAt) : "reset unknown";
        const sched = rec.scheduled ? ", auto-continue scheduled" : "";
        lines.push(
          `  - ${id}: ${rec.status}${sched}, reset ${reset}, attempts ${rec.attempts}/${rec.maxAttempts}${rec.note ? ` — ${rec.note}` : ""}`,
        );
      }
    } else {
      lines.push("limit stops: none");
    }
    const flags = deps.sessionFlags.getFlags();
    const snoozed = Object.entries(flags).filter(([, f]) => typeof f.snoozedUntil === "number" && f.snoozedUntil! > now);
    if (snoozed.length > 0) {
      lines.push("snoozed:");
      for (const [id, f] of snoozed) lines.push(`  - ${id}: until ${localTimeText(f.snoozedUntil!)}`);
    } else {
      lines.push("snoozed: none");
    }
    const marks = Object.entries(state.marked);
    if (marks.length > 0) {
      lines.push("marked:");
      for (const [id, meta] of marks) lines.push(`  - ${id}${meta.title ? ` "${truncate(meta.title, 60)}"` : ""}`);
    }
    if (Object.keys(state.marked).length > 0) {
      const closure = await getClosure(false);
      const gated = [...closure.values()].filter((v) => v.source && gateState.providers[v.source]?.gate).length;
      lines.push(`gated now: ${gated} chat${gated === 1 ? "" : "s"}`);
    }
    return lines.join("\n");
  }

  async function handleAction(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = String(raw.action ?? "status").trim().toLowerCase();
    const currentSessionID = typeof raw.currentSessionID === "string" ? raw.currentSessionID : "";
    const sessionRefRaw =
      typeof raw.sessionID === "string"
        ? raw.sessionID
        : typeof raw.session === "string"
          ? raw.session
          : currentSessionID;
    const needSession = async (): Promise<{ id: string } | { error: string }> => {
      if (!sessionRefRaw.trim()) return { error: "session is required" };
      return resolveSessionRef(sessionRefRaw);
    };

    if (action === "status") {
      return { ok: true, output: await statusText() };
    }
    if (action === "list") {
      return { ok: true, output: await statusText() };
    }
    if (action === "refresh_usage") {
      const force = raw.force === true;
      for (const src of ["claude", "opencode-go"] as ProviderSourceKey[]) await fetchUsage(src, { force });
      emitState();
      return { ok: true, output: await statusText() };
    }
    if (action === "continue_now") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      const res = await continueNow(target.id);
      return res.ok ? ({ ok: true, output: res.output } satisfies Record<string, unknown>) : { ok: false, error: res.error };
    }
    if (action === "continue_at_reset" || action === "continue_at") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      const at = raw.at ?? raw.when ?? raw.until;
      return await armContinueAt(target.id, at);
    }
    if (action === "snooze") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      const input = raw.until ?? raw.when ?? raw.at;
      return await snoozeSession(target.id, input, { untilReset: String(input).toLowerCase() === "reset" });
    }
    if (action === "unsnooze") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      return unsnoozeSession(target.id);
    }
    if (action === "dismiss") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      deleteContinuation(target.id, "dismissed");
      return { ok: true, output: `Dismissed the limit notice for ${target.id}.` };
    }
    if (action === "settings" || action === "update_settings") {
      const patch = isObject(raw.settings) ? raw.settings : raw;
      const prevPause = state.settings.pauseEnabled;
      if (typeof patch.alwaysContinueAtReset === "boolean") state.settings.alwaysContinueAtReset = patch.alwaysContinueAtReset;
      if (typeof patch.pauseEnabled === "boolean") state.settings.pauseEnabled = patch.pauseEnabled;
      if (typeof patch.weeklyPace === "boolean") state.settings.weeklyPace = patch.weeklyPace;
      if (patch.fiveHourStopAt !== undefined) {
        const n = Number(patch.fiveHourStopAt);
        if (!Number.isFinite(n) || n <= 0 || n > 100) return { ok: false, error: "fiveHourStopAt must be between 0 and 100." };
        state.settings.fiveHourStopAt = n;
      }
      saveNow();
      if (prevPause !== state.settings.pauseEnabled) {
        nextGateEvalAt = 0;
        void evaluateGate({ forceUsage: true }).catch(() => undefined);
      }
      emitState();
      return { ok: true, output: `Saved limits settings (always continue at reset: ${state.settings.alwaysContinueAtReset ? "on" : "off"}).` };
    }
    if (action === "mark") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      return await markSession(target.id);
    }
    if (action === "unmark") {
      const target = await needSession();
      if ("error" in target) return { ok: false, error: target.error };
      return await unmarkSession(target.id);
    }
    if (action === "override") {
      return await overrideAction(raw.duration ?? raw.until ?? raw.value ?? "");
    }
    if (action === "switch" || action === "model") {
      const hasSession = typeof raw.session === "string" ? raw.session.trim() : typeof raw.sessionID === "string" ? raw.sessionID.trim() : "";
      return await switchModelAction(String(raw.model ?? ""), hasSession || undefined);
    }
    if (action === "resume") {
      if (typeof raw.model === "string" && raw.model.trim()) {
        const hasSession = typeof raw.session === "string" ? raw.session.trim() : typeof raw.sessionID === "string" ? raw.sessionID.trim() : "";
        return await switchModelAction(raw.model, hasSession || undefined);
      }
      if (legacyActive) return { ok: false, error: legacyMessage ?? "old plugin handles pausing" };
      if (gateState.active) return { ok: false, error: `Still paused: ${gateState.reason}` };
      await resumePausedSessions([], new Map());
      return { ok: true, output: "Resumed paused chats." };
    }
    if (action === "help") {
      return {
        ok: true,
        output:
          "actions: status | list | continue_at_reset [at/when] | continue_now | snooze (when/until: reset, 1h, this evening, tomorrow morning, or absolute local time) | unsnooze | mark | unmark | override [30m|2h|off] | switch <model> [session] | resume | refresh_usage",
      };
    }
    return { ok: false, error: `Unknown limits action "${action}".` };
  }

  // -------------------------------------------------------------------------
  // HTTP handlers
  // -------------------------------------------------------------------------

  async function readJsonBody(req: Request, max: number): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
    let text = "";
    try {
      text = await req.text();
    } catch {
      return { ok: false, res: Response.json({ ok: false, error: "invalid request body" }, { status: 400 }) };
    }
    if (text.length > max) return { ok: false, res: Response.json({ ok: false, error: "request body too large" }, { status: 413 }) };
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      return { ok: false, res: Response.json({ ok: false, error: "invalid JSON body" }, { status: 400 }) };
    }
    if (!isObject(parsed)) return { ok: false, res: Response.json({ ok: false, error: "JSON object required" }, { status: 400 }) };
    return { ok: true, body: parsed };
  }

  async function handleRequest(req: Request, url: URL): Promise<Response | null> {
    if (url.pathname === "/api/webui/limits/state" && req.method === "GET") {
      return Response.json({ ok: true, state: getState() });
    }
    if (url.pathname === "/api/webui/limits/action" && req.method === "POST") {
      const parsed = await readJsonBody(req, 64 * 1024);
      if (!parsed.ok) return parsed.res;
      try {
        const result = await handleAction(parsed.body);
        return Response.json({ ...result, state: getState() }, { status: result.ok === false ? 400 : 200 });
      } catch (err) {
        return Response.json({ ok: false, error: textOf(err), state: getState() }, { status: 500 });
      }
    }
    return null;
  }

  function isLoopbackAddress(address: string): boolean {
    return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1" || address.startsWith("127.");
  }

  function verifyAgent(req: Request, remoteAddress: string): Response | null {
    if (!isLoopbackAddress(remoteAddress)) {
      return Response.json({ ok: false, error: "limits agent endpoints are loopback-only" }, { status: 403 });
    }
    const header = req.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    let expected = bridgeToken;
    try {
      const parsed = JSON.parse(readFileSync(deps.bridgeFile, "utf8")) as { token?: unknown };
      if (typeof parsed?.token === "string" && parsed.token) expected = parsed.token;
    } catch {
      /* bridge not written yet */
    }
    if (!token || !expected) return Response.json({ ok: false, error: "invalid agent token" }, { status: 403 });
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return Response.json({ ok: false, error: "invalid agent token" }, { status: 403 });
    }
    return null;
  }

  async function handleAgentRequest(req: Request, url: URL, remoteAddress: string): Promise<Response | null> {
    if (!url.pathname.startsWith("/api/webui/limits/agent/")) return null;
    const denied = verifyAgent(req, remoteAddress);
    if (denied) return denied;
    if (url.pathname === "/api/webui/limits/agent/gate" && (req.method === "POST" || req.method === "GET")) {
      let sessionID = url.searchParams.get("sessionID") ?? "";
      if (req.method === "POST") {
        const parsed = await readJsonBody(req, 16 * 1024);
        if (!parsed.ok) return parsed.res;
        if (typeof parsed.body.sessionID === "string") sessionID = parsed.body.sessionID;
      }
      if (!sessionID) return Response.json({ ok: false, error: "sessionID required" }, { status: 400 });
      const result = await gateWait(sessionID);
      return Response.json({ ok: true, ...result });
    }
    if (url.pathname === "/api/webui/limits/agent/action" && req.method === "POST") {
      const parsed = await readJsonBody(req, 64 * 1024);
      if (!parsed.ok) return parsed.res;
      try {
        const result = await handleAction(parsed.body);
        return Response.json({ ...result, state: getState() }, { status: result.ok === false ? 400 : 200 });
      } catch (err) {
        return Response.json({ ok: false, error: textOf(err), state: getState() }, { status: 500 });
      }
    }
    if (url.pathname === "/api/webui/limits/agent/state" && req.method === "GET") {
      return Response.json({ ok: true, output: await statusText(), state: getState() });
    }
    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  function start(): void {
    if (started) return;
    started = true;
    migrateLegacyOnce();
    writeBridge();
    // Any record left "continuing" from a crashed proxy cannot be re-fired
    // blindly (it may already have been delivered): surface it as a stop.
    let repaired = false;
    for (const rec of Object.values(state.continuations)) {
      if (rec.status === "continuing") {
        rec.status = "limited";
        rec.scheduled = false;
        rec.note = "The proxy restarted while continuing; use Continue now if needed.";
        rec.updatedAt = Date.now();
        repaired = true;
      }
    }
    if (repaired) saveNow();
    tickTimer = setInterval(() => {
      void tick().catch((err) => console.error("[webui] limits: tick failed:", textOf(err)));
    }, TICK_MS);
    tickTimer.unref?.();
    nextGateEvalAt = 0;
    void tick();
  }

  function stop(): void {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    for (const sid of [...pendingStepFailures.keys()]) cancelPendingStepFailure(sid);
    started = false;
  }

  return {
    start,
    stop,
    getState,
    handleRequest,
    handleAgentRequest,
    onEngineEvent,
    onEngineReconnect,
    onProxyRequest,
    onFlagsChanged,
  };
}
