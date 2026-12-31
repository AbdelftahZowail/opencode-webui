/**
 * Shared model catalog facade — delegates to the app-wide `modelsCatalog`
 * instance in `lib/catalogs.ts`, keyed by machine.
 *
 * Deliberately NO store import — the store imports `lib/modelMemory`, which
 * imports this; a store import here would cycle.
 */

import type { ModelInfo } from "../api/types";
import type { CatalogStatus } from "./catalog";
import { modelsCatalog } from "./catalogs";

export type { CatalogStatus };

/** Stable empty array so `useSyncExternalStore` snapshots stay referentially equal. */
const NO_MODELS: ModelInfo[] = [];

export function subscribeCatalog(fn: () => void): () => void {
  // The catalog is shared per machine; subscribers are notified through the
  // model picker/usage bar using that machine's Catalog instance directly.
  return modelsCatalog(undefined).subscribe(fn);
}

export function getModels(machine?: string | null): ModelInfo[] {
  return modelsCatalog(machine).get() ?? NO_MODELS;
}

export function getCatalogStatus(machine?: string | null): CatalogStatus {
  return modelsCatalog(machine).status();
}

export function getEnabledModels(machine?: string | null): ModelInfo[] {
  return getModels(machine).filter((m) => m.enabled);
}

/** Ensure the catalog for a machine is loaded; concurrent callers share one request. */
export function ensureModels(machine?: string | null): Promise<ModelInfo[]> {
  return modelsCatalog(machine).ensure().then((list) => list ?? NO_MODELS);
}
