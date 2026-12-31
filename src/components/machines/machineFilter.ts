/**
 * Per-browser session-list machine filter (Settings is server side; this is
 * only a view preference). Stored locally, shared by both sidebar layouts.
 */

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "webui.machineFilter";
const listeners = new Set<() => void>();
let wired = false;

function read(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) || "all";
  } catch {
    return "all";
  }
}

let value: string = typeof window !== "undefined" ? read() : "all";

function emit(): void {
  for (const fn of listeners) fn();
}

function wire(): void {
  if (wired || typeof window === "undefined") return;
  wired = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    const next = read();
    if (next === value) return;
    value = next;
    emit();
  });
}

export function getMachineFilter(): string {
  return value;
}

export function subscribeMachineFilter(listener: () => void): () => void {
  wire();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setMachineFilter(next: string): void {
  value = next || "all";
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    /* private mode */
  }
  emit();
}

export function useMachineFilter(): string {
  return useSyncExternalStore(subscribeMachineFilter, getMachineFilter, getMachineFilter);
}

/** "all" or an id that is still known; a vanished machine falls back to all. */
export function effectiveMachineFilter(filter: string, ids: string[]): string {
  if (!filter || filter === "all") return "all";
  return ids.includes(filter) ? filter : "all";
}
