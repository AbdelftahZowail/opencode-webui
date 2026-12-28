/**
 * Shared extension-registry version store for hot inner components.
 *
 * The registry exposes subscribeRegistry but no readable version snapshot, so
 * every `Target` used to set up its own subscription. One module-level counter
 * (bumped by one registry listener) feeds a single `useSyncExternalStore` hook
 * plus version-keyed memo caches for target chains, contributions, hooks and
 * services. A registry swap bumps the version once and every cache entry
 * computed for the previous version is recomputed on demand.
 */
import { useSyncExternalStore } from "react";
import { subscribeRegistry } from "../../extensions/registry";

let version = 0;
const listeners = new Set<() => void>();
let subscribed = false;

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  subscribeRegistry(() => {
    version++;
    for (const cb of listeners) cb();
  });
}

// Start listening at module load so caches never observe a stale version even
// if a component read them before subscribing.
ensureSubscribed();

export function subscribeExt(cb: () => void): () => void {
  ensureSubscribed();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getExtVersion(): number {
  return version;
}

export function useExtensionVersion(): number {
  return useSyncExternalStore(subscribeExt, getExtVersion, () => 0);
}

const memo = new Map<string, { version: number; value: unknown }>();

/** Version-keyed memo: recomputes whenever the extension registry changes. */
export function extMemo<T>(key: string, compute: () => T): T {
  const hit = memo.get(key);
  if (hit && hit.version === version) return hit.value as T;
  const value = compute();
  memo.set(key, { version, value });
  return value;
}
