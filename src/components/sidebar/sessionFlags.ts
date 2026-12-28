/**
 * Shared per-session sidebar flags ({ settledAt, keptAt }) synced through the
 * proxy (/api/webui/session-flags) and pushed over the browser event stream.
 * Settlement itself is derived here from the session timestamps; the server
 * only stores the two flags.
 */

import { useSyncExternalStore } from "react";
import type { SessionInfo } from "../../api/types";
import { subscribeEvents } from "../../lib/eventBus";

export interface SessionFlag {
  settledAt?: number;
  keptAt?: number;
}

export type SessionFlagPatch = { settledAt?: number | null; keptAt?: number | null };
type FlagMap = Record<string, SessionFlag>;

const ROUTE = "/api/webui/session-flags";
export const DAY_MS = 24 * 60 * 60 * 1000;

let flags: FlagMap = {};
const listeners = new Set<() => void>();
let initStarted = false;

function emit(): void {
  for (const fn of listeners) fn();
}

function sameFlags(a: FlagMap, b: FlagMap): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const key of ak) {
    const fa = a[key]!;
    const fb = b[key]!;
    if (!fb || fa.settledAt !== fb.settledAt || fa.keptAt !== fb.keptAt) return false;
  }
  return true;
}

function replaceAll(next: FlagMap): void {
  if (sameFlags(flags, next)) return;
  flags = next;
  emit();
}

function mergeChanged(changed: unknown): void {
  if (!changed || typeof changed !== "object" || Array.isArray(changed)) return;
  const next: FlagMap = { ...flags };
  let any = false;
  for (const [id, raw] of Object.entries(changed as Record<string, unknown>)) {
    if (!id) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const flag: SessionFlag = {};
    if (typeof r.settledAt === "number" && Number.isFinite(r.settledAt)) flag.settledAt = Math.floor(r.settledAt);
    if (typeof r.keptAt === "number" && Number.isFinite(r.keptAt)) flag.keptAt = Math.floor(r.keptAt);
    if (flag.settledAt === undefined && flag.keptAt === undefined) {
      if (next[id]) {
        delete next[id];
        any = true;
      }
    } else {
      next[id] = flag;
      any = true;
    }
  }
  if (!any) return;
  replaceAll(next);
}

export function getSessionFlags(): FlagMap {
  return flags;
}

export function subscribeSessionFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSessionFlags(): FlagMap {
  return useSyncExternalStore(subscribeSessionFlags, getSessionFlags, getSessionFlags);
}

async function loadFromServer(): Promise<void> {
  try {
    const res = await fetch(ROUTE, { headers: { accept: "application/json" } });
    if (!res.ok) return;
    const body = (await res.json()) as { flags?: unknown };
    if (body?.flags && typeof body.flags === "object" && !Array.isArray(body.flags)) {
      const next: FlagMap = {};
      for (const [id, raw] of Object.entries(body.flags as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const r = raw as Record<string, unknown>;
        const flag: SessionFlag = {};
        if (typeof r.settledAt === "number" && Number.isFinite(r.settledAt)) flag.settledAt = Math.floor(r.settledAt);
        if (typeof r.keptAt === "number" && Number.isFinite(r.keptAt)) flag.keptAt = Math.floor(r.keptAt);
        if (flag.settledAt !== undefined || flag.keptAt !== undefined) next[id] = flag;
      }
      replaceAll(next);
    }
  } catch {
    /* route unavailable — local state still works */
  }
}

export function initSessionFlags(): void {
  if (initStarted || typeof window === "undefined") return;
  initStarted = true;
  subscribeEvents("webui.sessionFlags", (event) => {
    const payload = event.payload as { flags?: unknown } | undefined;
    mergeChanged(payload?.flags);
  });
  void loadFromServer();
}

let syncChain: Promise<void> = Promise.resolve();

export function setSessionFlag(sessionID: string, patch: SessionFlagPatch): void {
  initSessionFlags();
  const prev = flags[sessionID];
  const next: SessionFlag = { ...(prev ?? {}) };
  for (const key of ["settledAt", "keptAt"] as const) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (value === null || value === undefined) delete next[key];
    else if (Number.isFinite(value)) next[key] = Math.floor(value);
  }
  const nextMap: FlagMap = { ...flags };
  if (next.settledAt === undefined && next.keptAt === undefined) delete nextMap[sessionID];
  else nextMap[sessionID] = next;
  replaceAll(nextMap);
  const body = JSON.stringify({ flags: { [sessionID]: patch } });
  syncChain = syncChain.then(async () => {
    try {
      const res = await fetch(ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (!res.ok) throw new Error(`session-flags ${res.status}`);
    } catch (err) {
      console.warn("session-flags update failed:", err);
      await loadFromServer();
    }
  });
}

export function snapshotSessionFlag(sessionID: string): SessionFlag {
  return { ...(flags[sessionID] ?? {}) };
}

export function restoreSessionFlag(sessionID: string, snapshot: SessionFlag): void {
  setSessionFlag(sessionID, {
    settledAt: snapshot.settledAt ?? null,
    keptAt: snapshot.keptAt ?? null,
  });
}

export interface SettledInputs {
  /** Auto-settle threshold in days; null = Never. */
  autoSettleDays: number | null;
  /** Running/queued or carrying a pending permission/question (or child work). */
  blocked: boolean;
  now?: number;
}

/** Derived settled state: explicit settle wins until a newer message, else idle auto-settle. */
export function isSessionSettled(session: SessionInfo, flag: SessionFlag | undefined, opts: SettledInputs): boolean {
  if (opts.blocked) return false;
  const updated = session.time.updated;
  if (flag?.settledAt !== undefined && flag.settledAt >= updated) return true;
  if (opts.autoSettleDays !== null) {
    const threshold = opts.autoSettleDays * DAY_MS;
    const now = opts.now ?? Date.now();
    const keptAt = flag?.keptAt ?? 0;
    if (now - updated >= threshold && keptAt < updated + threshold) return true;
  }
  return false;
}
