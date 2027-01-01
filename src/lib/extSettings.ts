/**
 * Per-extension settings (roadmap item 5).
 *
 * The manifest declares the schema (`src/extensions/manifest.ts`); core stores
 * the values per extension id via the existing `extKv` and resolves them
 * against the schema (defaults applied, invalid/legacy values dropped). The
 * extension reads resolved values through `ctx.settings` (activate) or the
 * bridge's `settings.forExt(id)` — it never rolls its own storage or UI.
 *
 * The schema registry is populated by the loaders from the manifest before an
 * extension activates, so `extensionSettings(id)` is always schema-aware.
 */

import { extKv } from "./extKv";
import { coerce, resolveSettings, type SettingField } from "../extensions/manifest";
import {
  deleteSharedItem,
  extSharedItemId,
  getSharedSettings,
  isApplyingSharedRemote,
  looksSecretOrPathKey,
  notifySharedExtensionSchema,
  parseExtSharedItemId,
  registerSharedAdapter,
  registerSharedExtensionSchema,
  setSharedItem,
  validateSharedItemValue,
  type SharedApplyStatus,
  type SharedItemView,
} from "./sharedSettings";

const STORAGE_KEY = "settings";
const EXTKV_PREFIX = "webui.extkv.";
const EXT_ID_RE = /^[A-Za-z0-9_-]+$/;

const schemas = new Map<string, SettingField[]>();
const installed = new Set<string>();
const listeners = new Map<string, Set<() => void>>();

/** Loader hook: the declared schema for an extension id (undefined clears it). */
export function registerExtensionSchema(id: string, schema: SettingField[] | undefined): void {
  const nextSchema = schema && schema.length > 0 ? schema : undefined;
  const had = installed.has(id);
  const prevSchema = schemas.get(id);
  const changed = !had || JSON.stringify(prevSchema ?? null) !== JSON.stringify(nextSchema ?? null);
  installed.add(id);
  if (nextSchema) schemas.set(id, nextSchema);
  else schemas.delete(id);
  if (changed) {
    registerSharedExtensionSchema(id, nextSchema);
    notifySharedExtensionSchema(id);
  }
}

/** The declared schema for an id (empty array when none). */
export function extensionSchema(id: string): SettingField[] {
  return schemas.get(id) ?? [];
}

function readStored(id: string): Record<string, unknown> {
  const v = extKv(id).get<Record<string, unknown>>(STORAGE_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

/** Defaults overlaid with valid stored values (the extension's view). */
export function resolvedExtensionSettings(id: string): Record<string, unknown> {
  return resolveSettings(schemas.get(id), readStored(id));
}

function notify(id: string): void {
  for (const fn of listeners.get(id) ?? []) {
    try {
      fn();
    } catch (err) {
      console.error(`[extensions] settings listener for "${id}" failed:`, err);
    }
  }
}

function writeStoredField(id: string, key: string, value: unknown): boolean {
  const current = readStored(id);
  if (Object.prototype.hasOwnProperty.call(current, key) && Object.is(current[key], value)) return false;
  extKv(id).set(STORAGE_KEY, { ...current, [key]: value });
  notify(id);
  return true;
}

function removeStoredField(id: string, key: string): boolean {
  const current = readStored(id);
  if (!Object.prototype.hasOwnProperty.call(current, key)) return false;
  const next = { ...current };
  delete next[key];
  if (Object.keys(next).length === 0) extKv(id).delete(STORAGE_KEY);
  else extKv(id).set(STORAGE_KEY, next);
  notify(id);
  return true;
}

/** Persist one value (coerced to the field type when a schema declares it). */
export function setExtensionSetting(id: string, key: string, value: unknown): void {
  const field = schemas.get(id)?.find((f) => f.key === key);
  const next = { ...readStored(id) };
  let storedValue: unknown = value;
  if (field) {
    const coerced = coerce(field, value);
    if (coerced === undefined) return; // invalid for the declared type — ignore
    storedValue = coerced;
    next[key] = coerced;
  } else {
    next[key] = value;
  }
  extKv(id).set(STORAGE_KEY, next);
  notify(id);
  if (isApplyingSharedRemote() || !field) return;
  const itemId = extSharedItemId(id, key);
  if (!parseExtSharedItemId(itemId) || !validateSharedItemValue(itemId, storedValue)) return;
  const existing = getSharedSettings().items[itemId];
  if (!existing) {
    const startsLocalOnly = field.secret === true || looksSecretOrPathKey(key);
    void setSharedItem(itemId, storedValue, startsLocalOnly ? { localOnly: true } : undefined);
  } else {
    void setSharedItem(itemId, storedValue);
  }
}

/** Drop all stored overrides for an id (defaults take over). */
export function resetExtensionSettings(id: string): void {
  const prev = readStored(id);
  const schema = schemas.get(id) ?? [];
  extKv(id).delete(STORAGE_KEY);
  notify(id);
  if (isApplyingSharedRemote()) return;
  for (const field of schema) {
    if (!Object.prototype.hasOwnProperty.call(prev, field.key)) continue;
    void deleteSharedItem(extSharedItemId(id, field.key));
  }
}

export function subscribeExtensionSettings(id: string, fn: () => void): () => void {
  let set = listeners.get(id);
  if (!set) {
    set = new Set();
    listeners.set(id, set);
  }
  const owned = set;
  owned.add(fn);
  return () => {
    owned.delete(fn);
    if (owned.size === 0) listeners.delete(id);
  };
}

export interface ExtensionSettingsHandle {
  /** Effective values (defaults + stored). */
  get(): Record<string, unknown>;
  /** The declared schema (empty when the manifest declares none). */
  schema(): SettingField[];
  /** Persist one value. */
  set(key: string, value: unknown): void;
  /** Clear stored overrides. */
  reset(): void;
  /** Change notification (fires after set/reset). */
  subscribe(fn: () => void): () => void;
}

/** The settings handle for one extension id (same object as the bridge). */
export function extensionSettings(id: string): ExtensionSettingsHandle {
  return {
    get: () => resolvedExtensionSettings(id),
    schema: () => extensionSchema(id),
    set: (key, value) => setExtensionSetting(id, key, value),
    reset: () => resetExtensionSettings(id),
    subscribe: (fn) => subscribeExtensionSettings(id, fn),
  };
}

registerSharedAdapter({
  id: "extensions",
  owns: (id) => id.startsWith("ext."),
  collectSeed: (opts) => {
    const out: Record<string, unknown> = {};
    if (typeof localStorage === "undefined") return out;
    const storageKeys: string[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(EXTKV_PREFIX)) storageKeys.push(k);
      }
    } catch {
      return out;
    }
    for (const storageKey of storageKeys) {
      if (!storageKey.endsWith(".settings")) continue;
      const extId = storageKey.slice(EXTKV_PREFIX.length, -".settings".length);
      if (!EXT_ID_RE.test(extId)) continue;
      if (opts?.extId && extId !== opts.extId) continue;
      const schema = schemas.get(extId);
      if (!schema) continue; // until the manifest schema is known, share nothing
      let raw: unknown;
      try {
        const text = localStorage.getItem(storageKey);
        if (!text) continue;
        raw = JSON.parse(text);
      } catch {
        continue;
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const stored = raw as Record<string, unknown>;
      for (const field of schema) {
        if (!Object.prototype.hasOwnProperty.call(stored, field.key)) continue;
        const coerced = coerce(field, stored[field.key]);
        if (coerced === undefined) continue;
        const itemId = extSharedItemId(extId, field.key);
        if (!parseExtSharedItemId(itemId)) continue;
        out[itemId] = coerced;
      }
    }
    return out;
  },
  localOnlyHints: () => {
    const hints: string[] = [];
    for (const [extId, schema] of schemas) {
      for (const field of schema) {
        if (field.secret === true || looksSecretOrPathKey(field.key)) {
          hints.push(extSharedItemId(extId, field.key));
        }
      }
    }
    return hints;
  },
  applyItem: (itemId, item: SharedItemView): SharedApplyStatus | void => {
    const parts = parseExtSharedItemId(itemId);
    if (!parts) return;
    const { extId, key } = parts;
    if (!installed.has(extId)) return "missing-extension";
    const schema = schemas.get(extId);
    if (!schema) return "incompatible";
    const field = schema.find((f) => f.key === key);
    if (!field) return "incompatible";
    if (item.deleted) {
      removeStoredField(extId, key);
      return;
    }
    const coerced = coerce(field, item.value);
    if (coerced === undefined) return "incompatible";
    writeStoredField(extId, key, coerced);
  },
});
