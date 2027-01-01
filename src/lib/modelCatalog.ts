/**
 * Shared, prefetched model catalog — a thin view over the one app-wide
 * `modelsCatalog` instance in `lib/catalogs.ts`. Every model picker, the
 * usage bar, and the default-model resolver (`lib/modelMemory`) read the same
 * cache, so the first open is warm and a refresh reaches all of them at once.
 *
 * Deliberately NO store import — the store imports `lib/modelMemory`, which
 * imports this; a store import here would cycle. Boot prefetch happens the
 * moment this module is first imported (it is pulled in by the pickers and
 * the store), through the shared entry and its single in-flight request.
 */

import type { ModelInfo } from "../api/types";
import type { CatalogStatus } from "./catalog";
import { modelsCatalog } from "./catalogs";

export type { CatalogStatus };

/** Stable empty array so `useSyncExternalStore` snapshots stay referentially equal. */
const NO_MODELS: ModelInfo[] = [];

export function subscribeCatalog(fn: () => void): () => void {
  return modelsCatalog.subscribe(fn);
}

export function getModels(): ModelInfo[] {
  return modelsCatalog.get() ?? NO_MODELS;
}

export function getCatalogStatus(): CatalogStatus {
  return modelsCatalog.status();
}

export function getEnabledModels(): ModelInfo[] {
  return getModels().filter((m) => m.enabled);
}

/** Ensure the catalog is loaded; every concurrent caller shares one request. */
export function ensureModels(): Promise<ModelInfo[]> {
  return modelsCatalog.ensure().then((list) => list ?? NO_MODELS);
}

// Prefetch at boot — importing this module is enough. Guarded so a non-browser
// import (tests, tooling) never touches the network.
if (typeof window !== "undefined") {
  void ensureModels();
}
