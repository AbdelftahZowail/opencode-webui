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
const MAX_MEMO_ENTRIES = 200;
const memo = new Map<string, { version: number; value: unknown }>();

function dropOldVersions(): void {
  for (const [key, hit] of memo) {
    if (hit.version !== version) memo.delete(key);
  }
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  subscribeRegistry(() => {
    version++;
    dropOldVersions();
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

/** Version-keyed memo: recomputes whenever the extension registry changes. */
export function extMemo<T>(key: string, compute: () => T): T {
  const hit = memo.get(key);
  if (hit && hit.version === version) return hit.value as T;
  if (hit) memo.delete(key);
  const value = compute();
  if (memo.size >= MAX_MEMO_ENTRIES) {
    const oldest = memo.keys().next().value;
    if (oldest !== undefined) memo.delete(oldest);
  }
  memo.set(key, { version, value });
  return value;
}
