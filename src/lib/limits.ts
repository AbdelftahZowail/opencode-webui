/**
 * Browser-side mirror of the proxy's usage-limits state
 * (GET /api/webui/limits/state) with the same actions the failed-turn notice
 * and Settings use. Pushed live as `webui.limits` over the main event stream
 * so every browser of this machine shows the same limits and snoozes.
 */

import { useSyncExternalStore } from "react";
import { subscribeEvents } from "./eventBus";

export type LimitsProviderSource = "claude" | "opencode-go";

export interface LimitsUsageWindow {
  id: string;
  label: string;
  kind: "session" | "weekly" | "monthly";
  durationMins: number;
  usedPercent: number;
  resetsAt: string | null;
}

export interface LimitsProviderUsage {
  source: LimitsProviderSource;
  ok: boolean;
  windows: LimitsUsageWindow[];
  fetchedAt: number;
  error?: string;
  account?: string | null;
}

export interface LimitsContinuation {
  sessionID: string;
  status: "limited" | "scheduled" | "continuing" | "exhausted" | "blocked";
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
  note?: string;
}

export interface LimitsProviderGate {
  gate: boolean;
  reason: string;
  clearAt: number | null;
  verdict?: Record<string, unknown> | null;
  usageAt?: number;
}

export interface LimitsState {
  settings: {
    alwaysContinueAtReset: boolean;
    pauseEnabled: boolean;
    fiveHourStopAt: number;
    weeklyPace: boolean;
  };
  overrideUntil: number;
  legacyPauseActive: boolean;
  legacyPauseMessage: string | null;
  gate: {
    active: boolean;
    reason: string;
    changedAt: number;
    providers: Partial<Record<LimitsProviderSource, LimitsProviderGate>>;
  };
  marked: Record<string, { title?: string; markedAt: number }>;
  paused: string[];
  continuations: Record<string, LimitsContinuation>;
  snoozed: Record<string, { until: number; at?: number }>;
  usage: Partial<Record<LimitsProviderSource, LimitsProviderUsage>>;
  maxAttempts: number;
  now: number;
}

const ROUTE_STATE = "/api/webui/limits/state";
const ROUTE_ACTION = "/api/webui/limits/action";

let state: LimitsState | null = null;
let initStarted = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function sameState(a: LimitsState | null, b: LimitsState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function setState(next: LimitsState | null): void {
  if (sameState(state, next)) return;
  state = next;
  emit();
}

export function getLimitsState(): LimitsState | null {
  return state;
}

export function subscribeLimitsState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLimitsState(): LimitsState | null {
  return useSyncExternalStore(subscribeLimitsState, getLimitsState, getLimitsState);
}

async function loadFromServer(): Promise<void> {
  try {
    const res = await fetch(ROUTE_STATE, { headers: { accept: "application/json" } });
    if (!res.ok) return;
    const body = (await res.json()) as { ok?: boolean; state?: unknown };
    if (body?.ok === true && body.state && typeof body.state === "object") {
      setState(body.state as LimitsState);
    }
  } catch {
    /* proxy unavailable — local state still works */
  }
}

export function initLimits(): void {
  if (initStarted || typeof window === "undefined") return;
  initStarted = true;
  subscribeEvents("webui.limits", (event) => {
    const payload = event.payload as { state?: unknown } | undefined;
    if (payload?.state && typeof payload.state === "object") {
      setState(payload.state as LimitsState);
    }
  });
  void loadFromServer();
}

export interface LimitsActionResult {
  ok: boolean;
  output?: string;
  error?: string;
  state?: LimitsState;
}

export async function postLimitsAction(
  action: string,
  payload: Record<string, unknown> = {},
): Promise<LimitsActionResult> {
  initLimits();
  try {
    const res = await fetch(ROUTE_ACTION, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...payload }),
    });
    let body: (LimitsActionResult & { state?: unknown }) | null = null;
    try {
      body = (await res.json()) as LimitsActionResult & { state?: unknown };
    } catch {
      body = null;
    }
    if (body && body.state && typeof body.state === "object") {
      setState(body.state as LimitsState);
    }
    if (!res.ok || body?.ok === false) {
      return { ok: false, error: body?.error ?? `Request failed (${res.status})` };
    }
    return body ?? { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function continueAtReset(sessionID: string, at?: number | string): Promise<LimitsActionResult> {
  return postLimitsAction("continue_at_reset", at === undefined ? { sessionID } : { sessionID, at });
}

export function continueNow(sessionID: string): Promise<LimitsActionResult> {
  return postLimitsAction("continue_now", { sessionID });
}

export function snoozeSessionUntil(sessionID: string, until: number | string): Promise<LimitsActionResult> {
  return postLimitsAction("snooze", { sessionID, until });
}

export function unsnoozeSession(sessionID: string): Promise<LimitsActionResult> {
  return postLimitsAction("unsnooze", { sessionID });
}

export function dismissLimitNotice(sessionID: string): Promise<LimitsActionResult> {
  return postLimitsAction("dismiss", { sessionID });
}

export function updateLimitsSettings(settings: Partial<LimitsState["settings"]>): Promise<LimitsActionResult> {
  return postLimitsAction("settings", { settings });
}

export function refreshLimitsUsage(force = true): Promise<LimitsActionResult> {
  return postLimitsAction("refresh_usage", { force });
}

export function limitsContinuationFor(sessionID: string): LimitsContinuation | undefined {
  return state?.continuations[sessionID];
}

/** Absolute local time formatting shared by notices, menus and settings. */
export function formatLocalTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function relativeUntil(ms: number, now = Date.now()): string {
  const diff = Math.max(0, ms - now);
  if (diff < 60_000) return `${Math.max(1, Math.round(diff / 1000))}s`;
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours < 48) return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

/** Absolute local preset timestamps for the snooze menu. */
export function snoozePresets(now = Date.now()): {
  hour: number;
  evening: number;
  morning: number;
} {
  const d = new Date(now);
  let evening = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18, 0, 0, 0).getTime();
  if (evening <= now) evening = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 20, 0, 0, 0).getTime();
  if (evening <= now) evening = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 18, 0, 0, 0).getTime();
  const morning = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 0, 0, 0).getTime();
  return { hour: now + 60 * 60 * 1000, evening, morning };
}
