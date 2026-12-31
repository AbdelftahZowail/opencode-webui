/**
 * Shared, prefetched model catalog — keyed by machine.
 *
 * One cache per owning machine (local = ""): the focused session's machine or
 * the draft/new-session machine resolves the default key, while callers that
 * already know the machine pass it explicitly. Deliberately NO store import —
 * the store imports `lib/modelMemory`, which imports this.
 */

import { api } from "../api/client";
import type { ModelInfo } from "../api/types";
import { getFocusedMachine, remoteMachineId, subscribeMachineFocus } from "./machines";

export type CatalogStatus = "idle" | "loading" | "ready" | "error";

interface Entry {
  models: ModelInfo[];
  status: CatalogStatus;
  inflight: Promise<ModelInfo[]> | null;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function keyFor(machine?: string | null): string {
  if (machine !== undefined) return remoteMachineId(machine) ?? "";
  return getFocusedMachine() ?? "";
}

function targetFor(key: string): string | null {
  return key === "" ? null : key;
}

function entryFor(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { models: [], status: "idle", inflight: null };
    entries.set(key, entry);
  }
  return entry;
}

export function subscribeCatalog(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getModels(machine?: string | null): ModelInfo[] {
  return entryFor(keyFor(machine)).models;
}

export function getCatalogStatus(machine?: string | null): CatalogStatus {
  return entryFor(keyFor(machine)).status;
}

export function getEnabledModels(machine?: string | null): ModelInfo[] {
  return getModels(machine).filter((m) => m.enabled);
}

/**
 * Ensure the catalog for a machine is loaded; concurrent callers share one
 * request. A previous failure is retried on the next call.
 */
export function ensureModels(machine?: string | null): Promise<ModelInfo[]> {
  const key = keyFor(machine);
  const entry = entryFor(key);
  if (entry.status === "ready") return Promise.resolve(entry.models);
  if (entry.inflight) return entry.inflight;
  entry.status = "loading";
  emit();
  entry.inflight = api
    .models(targetFor(key))
    .then((list) => {
      entry.models = list;
      entry.status = "ready";
      return entry.models;
    })
    .catch(() => {
      entry.status = "error";
      return entry.models;
    })
    .finally(() => {
      entry.inflight = null;
      emit();
    });
  return entry.inflight;
}

// A focus/machine change repaints subscribers and warms the newly focused
// machine's catalog once (each machine is fetched at most once while ready).
subscribeMachineFocus(() => {
  emit();
  void ensureModels();
});

// Prefetch at boot — importing this module is enough. Guarded so a non-browser
// import (tests, tooling) never touches the network.
if (typeof window !== "undefined") {
  void ensureModels();
}
