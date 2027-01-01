/**
 * Generic shared extension KV entries: a manifest may list `sharedKv` keys
 * (for example `["key.groq", "key.openai"]`). Writes/deletes through the
 * extension's `ctx.kv` are mirrored into the shared-settings store as opaque
 * `extkv.<extId>.<key>` items, and incoming shared values are written back.
 * Other KV entries stay local. Values never reach the browser (see sync.ts).
 */

import { kvFor, type ExtKV } from "./kv";

const KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_KEYS = 32;

export interface SharedKvHooks {
  onDeclared?: (extId: string) => void;
  onChanged?: (extId: string, key: string) => void;
}

const declared = new Map<string, Set<string>>();
let hooks: SharedKvHooks = {};

export function normalizeSharedKvKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !KEY_RE.test(item) || out.includes(item)) continue;
    out.push(item);
    if (out.length >= MAX_KEYS) break;
  }
  return out;
}

export function setSharedKvHooks(next: SharedKvHooks): void {
  hooks = next;
}

export function declareSharedKv(extId: string, keys: string[]): void {
  if (keys.length === 0) declared.delete(extId);
  else declared.set(extId, new Set(keys));
  try {
    hooks.onDeclared?.(extId);
  } catch (err) {
    console.error(`[webui] shared KV declaration for "${extId}" failed:`, err instanceof Error ? err.message : err);
  }
}

export function clearSharedKv(extId: string): void {
  declared.delete(extId);
}

export function sharedKvDeclarations(): Array<{ extId: string; keys: string[] }> {
  return [...declared.entries()].map(([extId, keys]) => ({ extId, keys: [...keys] }));
}

export function isSharedKvKey(extId: string, key: string): boolean {
  return declared.get(extId)?.has(key) === true;
}

/** The extension's context KV, mirroring declared shared keys to the store. */
export function extKvFor(extId: string): ExtKV {
  const base = kvFor(extId);
  return {
    get: <T = unknown>(key: string): T | undefined => base.get<T>(key),
    all: (): Record<string, unknown> => base.all(),
    async set(key: string, value: unknown): Promise<void> {
      await base.set(key, value);
      if (!isSharedKvKey(extId, key)) return;
      try {
        hooks.onChanged?.(extId, key);
      } catch (err) {
        console.error(`[webui] shared KV update for "${extId}" failed:`, err instanceof Error ? err.message : err);
      }
    },
    async del(key: string): Promise<boolean> {
      const removed = await base.del(key);
      if (!isSharedKvKey(extId, key)) return removed;
      try {
        hooks.onChanged?.(extId, key);
      } catch (err) {
        console.error(`[webui] shared KV delete for "${extId}" failed:`, err instanceof Error ? err.message : err);
      }
      return removed;
    },
  };
}
