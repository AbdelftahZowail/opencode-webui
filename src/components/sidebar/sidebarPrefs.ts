/**
 * Per-device sidebar preferences (Settings › Appearance): layout mode and the
 * auto-settle threshold. Stored locally; server-shared state is only the
 * per-session flags.
 */

import { useSyncExternalStore } from "react";

export type SidebarLayoutMode = "sessions" | "workspaces";
export type AutoSettleDays = 7 | 14 | 30 | null;

export interface SidebarPrefs {
  layout: SidebarLayoutMode;
  autoSettleDays: AutoSettleDays;
}

export const AUTO_SETTLE_OPTIONS: { value: AutoSettleDays; label: string }[] = [
  { value: 7, label: "7 days" },
  { value: 14, label: "14 days" },
  { value: 30, label: "30 days" },
  { value: null, label: "Never" },
];

const STORAGE_KEY = "webui.sidebarPrefs";

function sanitize(raw: unknown): SidebarPrefs {
  const defaults: SidebarPrefs = { layout: "sessions", autoSettleDays: 7 };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const r = raw as Record<string, unknown>;
  return {
    layout: r.layout === "workspaces" ? "workspaces" : "sessions",
    autoSettleDays:
      r.autoSettleDays === null
        ? null
        : r.autoSettleDays === 14 || r.autoSettleDays === 30 || r.autoSettleDays === 7
          ? r.autoSettleDays
          : 7,
  };
}

function read(): SidebarPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitize(null);
  }
}

let prefs: SidebarPrefs = typeof window !== "undefined" ? read() : sanitize(null);
const listeners = new Set<() => void>();
let wired = false;

function emit(): void {
  for (const fn of listeners) fn();
}

function wire(): void {
  if (wired || typeof window === "undefined") return;
  wired = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    const next = read();
    if (next.layout === prefs.layout && next.autoSettleDays === prefs.autoSettleDays) return;
    prefs = next;
    emit();
  });
}

function save(next: SidebarPrefs): void {
  prefs = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode */
  }
  emit();
}

export function getSidebarPrefs(): SidebarPrefs {
  return prefs;
}

export function subscribeSidebarPrefs(listener: () => void): () => void {
  wire();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidebarPrefs(): SidebarPrefs {
  return useSyncExternalStore(subscribeSidebarPrefs, getSidebarPrefs, getSidebarPrefs);
}

export function setSidebarLayout(layout: SidebarLayoutMode): void {
  if (prefs.layout === layout) return;
  save({ ...prefs, layout });
}

export function setAutoSettleDays(autoSettleDays: AutoSettleDays): void {
  if (prefs.autoSettleDays === autoSettleDays) return;
  save({ ...prefs, autoSettleDays });
}
