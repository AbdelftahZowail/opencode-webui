/**
 * Model memory — what the webui remembers about model choice across page loads.
 *
 * The complaint this solves: a new session opened on the engine's "newest
 * available" answer, ignoring everything the user had ever done. Three keys
 * live under one localStorage entry (the `drafts.ts`/`prefs.ts` pattern: JSON
 * parse with a shape guard, write-through, caps, never throws):
 *
 *   pinned   — the explicit "use this for new sessions" pin (picker footer).
 *   lastUsed — the model committed on the last real send, NOT a mere pick;
 *              a dirty pick that was switched back evaporates by design.
 *   recents  — a small newest-first history derived from `lastUsed`, capped.
 *   notified — one-time notice keys, so an unavailable remembered ref warns
 *              exactly once instead of on every draft open.
 *
 * `resolveNewSessionModel` is the cascade both the picker and the store use:
 *
 *   pinned → lastUsed → engine default → first enabled catalog model
 *
 * validating the remembered halves against the ENABLED catalog, so a removed
 * provider can never be silently resurrected. When a remembered ref is gone, a
 * one-time notice is published (`getNotice`) and the resolver continues to the
 * next step.
 *
 * Scope is global, not per-workspace (the opinion calls per-workspace defaults
 * "a surprise machine"); per-device persistence is a feature, not a bug.
 */

import { api } from "../api/client";
import type { ModelInfo, ModelRef } from "../api/types";
import { ensureModels } from "./modelCatalog";
import { getFocusedMachine, remoteMachineId, subscribeMachineFocus } from "./machines";

const STORAGE_KEY = "webui.modelMemory";

/** Per-machine storage key (local keeps the historical key). */
function storageKey(machine?: string | null): string {
  const key =
    machine === undefined ? (getFocusedMachine() ?? "") : (remoteMachineId(machine) ?? "");
  return key === "" ? STORAGE_KEY : `${STORAGE_KEY}.${key}`;
}
/** Newest-first recents history cap (the opinion says 3–5). */
export const MAX_RECENTS = 5;
const MAX_NOTIFIED = 20;

export interface ModelMemoryData {
  pinned: ModelRef | null;
  lastUsed: ModelRef | null;
  recents: ModelRef[];
  notified: string[];
}

/** A remembered ref that no longer resolves, plus what we used instead. */
export interface ModelNotice {
  role: "pinned" | "lastUsed";
  ref: ModelRef;
  fallback: ModelRef | null;
}

const EMPTY: ModelMemoryData = { pinned: null, lastUsed: null, recents: [], notified: [] };

function isRef(value: unknown): value is ModelRef {
  if (!value || typeof value !== "object") return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.id === "string" &&
    typeof ref.providerID === "string" &&
    (ref.variant === undefined || typeof ref.variant === "string")
  );
}

/** Persist only the canonical fields (drops anything else JSON carried). */
function cleanRef(ref: ModelRef): ModelRef {
  return ref.variant
    ? { id: ref.id, providerID: ref.providerID, variant: ref.variant }
    : { id: ref.id, providerID: ref.providerID };
}

function load(machine?: string | null): ModelMemoryData {
  try {
    const raw = localStorage.getItem(storageKey(machine));
    if (!raw) return { ...EMPTY };
    const parsed = JSON.parse(raw) as Partial<ModelMemoryData>;
    if (!parsed || typeof parsed !== "object") return { ...EMPTY };
    return {
      pinned: isRef(parsed.pinned) ? cleanRef(parsed.pinned) : null,
      lastUsed: isRef(parsed.lastUsed) ? cleanRef(parsed.lastUsed) : null,
      recents: Array.isArray(parsed.recents)
        ? parsed.recents.filter(isRef).map(cleanRef).slice(0, MAX_RECENTS)
        : [],
      notified: Array.isArray(parsed.notified)
        ? parsed.notified.filter((s): s is string => typeof s === "string").slice(-MAX_NOTIFIED)
        : [],
    };
  } catch {
    return { ...EMPTY };
  }
}

function write(machine: string | null | undefined, data: ModelMemoryData): void {
  try {
    localStorage.setItem(storageKey(machine), JSON.stringify(data));
  } catch {
    /* storage unavailable (private mode/quota) — memory just doesn't persist */
  }
}

// ---- subscription (memory changes AND notice changes) ---------------------

let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version++;
  for (const fn of listeners) fn();
}

export function subscribeModelMemory(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Monotonic version — cheap dependency for `useMemo`/effects. */
export function getMemoryVersion(): number {
  return version;
}

// A focused-session/machine change switches which machine's memory is shown.
subscribeMachineFocus(() => emit());

// ---- readers --------------------------------------------------------------

export function getPinnedDefault(machine?: string | null): ModelRef | null {
  return load(machine).pinned;
}

export function getLastUsed(machine?: string | null): ModelRef | null {
  return load(machine).lastUsed;
}

/** Canonical ref identity, ignoring variant. */
export function refKey(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`;
}

export function isRefAvailable(models: ModelInfo[], ref: ModelRef): boolean {
  return models.some((m) => m.enabled && m.modelID === ref.id && m.providerID === ref.providerID);
}

/** Recents that still exist in the enabled catalog, newest first, deduped. */
export function getAvailableRecents(models: ModelInfo[], machine?: string | null): ModelRef[] {
  const enabled = models.filter((m) => m.enabled);
  const seen = new Set<string>();
  const out: ModelRef[] = [];
  for (const ref of load(machine).recents) {
    const key = refKey(ref);
    if (seen.has(key) || !isRefAvailable(enabled, ref)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

// ---- writers --------------------------------------------------------------

/**
 * Set (or clear, with `null`) the explicit default pin. Also drops any notice
 * still on screen — pinning is the notice's remedy, so it is now stale.
 */
export function setPinnedDefault(ref: ModelRef | null, machine?: string | null): void {
  const mem = load(machine);
  write(machine, { ...mem, pinned: ref ? cleanRef(ref) : null });
  notices.delete(storageKey(machine));
  emit();
}

/** Record a COMMITTED send's model: updates `lastUsed` + recents (dedup, cap). */
export function recordModelUsed(ref: ModelRef, machine?: string | null): void {
  const clean = cleanRef(ref);
  const mem = load(machine);
  const recents = [clean, ...mem.recents.filter((r) => refKey(r) !== refKey(clean))].slice(0, MAX_RECENTS);
  write(machine, { ...mem, lastUsed: clean, recents });
  emit();
}

// ---- one-time notice ------------------------------------------------------

const notices = new Map<string, ModelNotice | null>();

export function getNotice(machine?: string | null): ModelNotice | null {
  return notices.get(storageKey(machine)) ?? null;
}

export function clearNotice(machine?: string | null): void {
  const storage = storageKey(machine);
  if (!(storage in notices) || notices.get(storage) === null) return;
  notices.set(storage, null);
  emit();
}

function publishNotice(next: ModelNotice, machine?: string | null): void {
  const key = `${next.role}:${refKey(next.ref)}`;
  const mem = load(machine);
  if (mem.notified.includes(key)) return; // already warned once
  write(machine, { ...mem, notified: [...mem.notified, key].slice(-MAX_NOTIFIED) });
  notices.set(storageKey(machine), next);
  emit();
}

// ---- the cascade ----------------------------------------------------------

/** Share `/api/model/default` across concurrent resolvers and the first few seconds. */
const DEFAULT_TTL_MS = 5_000;
const defaults = new Map<
  string,
  { at: number; value: ModelRef | undefined; inflight: Promise<ModelRef | undefined> | null }
>();
function fetchEngineDefault(machine?: string | null): Promise<ModelRef | undefined> {
  const machineForDefault =
    machine === undefined ? (getFocusedMachine() ?? "") : (remoteMachineId(machine) ?? "");
  const key = machineForDefault === "" ? STORAGE_KEY : `${STORAGE_KEY}.${machineForDefault}`;
  let slot = defaults.get(key);
  if (!slot) {
    slot = { at: 0, value: undefined, inflight: null };
    defaults.set(key, slot);
  }
  if (slot.at && Date.now() - slot.at < DEFAULT_TTL_MS) return Promise.resolve(slot.value);
  if (slot.inflight) return slot.inflight;
  const target = machineForDefault === "" ? null : machineForDefault;
  const owned = slot;
  owned.inflight = api
    .modelDefault(target)
    .then((def) => {
      const value = def ? { id: def.modelID, providerID: def.providerID } : undefined;
      owned.value = value;
      owned.at = Date.now();
      return value;
    })
    .catch(() => undefined)
    .finally(() => {
      owned.inflight = null;
    });
  return owned.inflight;
}

/**
 * Resolve the model a NEW session should open on. Validates remembered refs
 * against the enabled catalog; publishes a one-time notice when a remembered
 * ref is unavailable. Pass a warm catalog to skip a fetch.
 */
export async function resolveNewSessionModel(
  modelsArg?: ModelInfo[],
  machine?: string | null,
): Promise<ModelRef | undefined> {
  const models = modelsArg ?? (await ensureModels(machine));
  const enabled = models.filter((m) => m.enabled);

  const pinned = getPinnedDefault(machine);
  if (pinned && isRefAvailable(enabled, pinned)) return pinned;

  const pinnedKey = pinned ? refKey(pinned) : null;
  const last = getLastUsed(machine);
  const lastUsable = last && refKey(last) !== pinnedKey && isRefAvailable(enabled, last);
  if (lastUsable) {
    if (pinned) publishNotice({ role: "pinned", ref: pinned, fallback: last }, machine);
    return last;
  }

  const engine = await fetchEngineDefault(machine);
  if (engine && isRefAvailable(enabled, engine)) {
    if (pinned) publishNotice({ role: "pinned", ref: pinned, fallback: engine }, machine);
    else if (last) publishNotice({ role: "lastUsed", ref: last, fallback: engine }, machine);
    return engine;
  }

  const first = enabled[0];
  const fallback = first ? { id: first.modelID, providerID: first.providerID } : undefined;
  if (pinned) publishNotice({ role: "pinned", ref: pinned, fallback: fallback ?? null }, machine);
  else if (last) publishNotice({ role: "lastUsed", ref: last, fallback: fallback ?? null }, machine);
  return fallback;
}
