/**
 * Shared settings client bridge (step 1).
 *
 * The proxy owns the canonical shared-settings store; this module is the one
 * browser-side bridge between that store and the localStorage mirrors used by
 * the existing setting modules (prefs, theme, sidebar prefs, extension
 * settings). It:
 *   - seeds the proxy from localStorage on first boot and applies the result,
 *   - fetches the snapshot and re-fetches cheaply on `webui.sharedSettings.changed`,
 *   - mirrors local writes to the proxy (PUT/DELETE/etc.),
 *   - hosts the hooks the settings UI uses (`useSharedItem`, compat status).
 *
 * The setting modules register an adapter here (they never import the other
 * direction), so applying a remote value updates their store + localStorage
 * and notifies their existing subscribers without echoing back to the proxy.
 */

import { useSyncExternalStore } from "react";
import { subscribeEvents } from "./eventBus";
import {
  SHARED_ITEM_V,
  defaultLocalOnlyForItem,
  engineItemSummary,
  isNeverHereMarker,
  isOpaqueSharedItem,
  isSecretSharedItem,
  parseExtFileItemId,
  parseEngineItemId,
  validateSharedItemValue,
  type EngineItemStatus,
  type EngineItemValue,
  type EngineSettingsStatus,
  type SharedFileItemStatus,
  type SharedFilesStatus,
} from "../../server/sharedSettings/contract";

export type SharedApplyStatus = "incompatible" | "missing-extension" | "missing-theme" | "newer-version";

export interface SharedRev {
  n: number;
  by: string;
}

export interface SharedValueFlags {
  opaque?: boolean;
  valueSet?: boolean;
  valueSame?: boolean;
}

export interface SharedKnownView extends SharedValueFlags {
  value?: unknown;
  deleted: boolean;
  rev: SharedRev;
  updatedAt: number;
}

export interface SharedBackupView extends SharedValueFlags {
  value?: unknown;
  deleted: boolean;
  origin: string;
  rev: SharedRev;
  updatedAt: number;
}

export interface SharedItemView extends SharedValueFlags {
  value?: unknown;
  deleted: boolean;
  rev: SharedRev;
  origin: string;
  updatedAt: number;
  localOnly: boolean;
  backups: SharedBackupView[];
  known: Record<string, SharedKnownView>;
  pendingFrom?: string;
  v?: number;
}

export interface SharedPendingReviewItem extends SharedValueFlags {
  id: string;
  v: number;
  rev: SharedRev;
  origin: string;
  updatedAt: number;
  deleted: boolean;
  value?: unknown;
}

export interface SharedPeerView {
  id: string;
  name: string;
  encrypted: boolean;
  online: boolean;
  reviewed: boolean;
  status: string;
  lastSyncAt: number | null;
  pendingReview?: { items: SharedPendingReviewItem[]; receivedAt: number };
}

export interface SharedSettingsSnapshot {
  started: boolean;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  selfId: string | null;
  items: Record<string, SharedItemView>;
  peers: SharedPeerView[];
  compat: Record<string, SharedApplyStatus>;
  notice?: string | null;
  files?: SharedFilesStatus;
  engine?: EngineSettingsStatus;
}

export interface SharedStoreAdapter {
  id: string;
  /** localStorage-present values (only values that actually exist locally). */
  collectSeed(opts?: { extId?: string }): Record<string, unknown>;
  /** Extension settings that start as only-this-machine. */
  localOnlyHints?(): string[];
  owns(itemId: string): boolean;
  /** Apply a server item; return a compat problem (or undefined when applied). */
  applyItem(itemId: string, item: SharedItemView): SharedApplyStatus | void;
}

// ---- shared item contract (same module the proxy imports) -----------------

export {
  engineItemId,
  extEnabledItemId,
  extFileItemId,
  extSharedItemId,
  isEngineItemId,
  isNeverHereMarker,
  isOpaqueSharedItem,
  isSecretSharedItem,
  isSharedItemId,
  looksLocalKey,
  looksSecretKey,
  looksSecretOrPathKey,
  parseEngineItemId,
  parseExtEnabledItemId,
  parseExtFileItemId,
  parseExtItemId as parseExtSharedItemId,
  parseExtKvItemId,
  registerSharedExtensionSchema,
  validateSharedItemValue,
} from "../../server/sharedSettings/contract";
export type { EngineItemStatus, EngineItemValue, EngineSettingsStatus };

function engineItemLabel(p: { kind: string; name?: string }): string {
  if (p.kind === "model") return "Model";
  if (p.kind === "small_model") return "Small model";
  if (p.kind === "permission") return "Permission rules";
  if (p.kind === "agent-permission") return `Permissions of agent ${p.name ?? ""}`.trim();
  return `${p.kind === "mcp" ? "MCP server" : p.kind === "plugin" ? "Plugin" : "Agent"} ${p.name ?? ""}`;
}

export function sharedItemStartsLocalOnly(id: string): boolean {
  return defaultLocalOnlyForItem(id);
}

function formatFileBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

function sameSharedValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Masked dots + same/different when compared with another value (secrets only). */
function formatSecretValue(value: unknown, compare?: { value?: unknown; deleted?: boolean; same?: boolean }): string {
  if (!compare) return "••••••";
  const same = typeof compare.same === "boolean"
    ? compare.same
    : compare.deleted === false && sameSharedValue(value, compare.value);
  return `•••••• ${same ? "same" : "different"}`;
}

export function formatSharedValue(
  id: string,
  value: unknown,
  deleted = false,
  compare?: { value?: unknown; deleted?: boolean; same?: boolean },
  flags?: SharedValueFlags,
): string {
  if (isOpaqueSharedItem(id)) {
    if (deleted || flags?.valueSet === false) return "Not set";
    let same: boolean | undefined;
    if (typeof compare?.same === "boolean") same = compare.same;
    else if (compare?.deleted === true) same = false;
    else if (typeof flags?.valueSame === "boolean") same = flags.valueSame;
    return typeof same === "boolean" ? `•••••• ${same ? "same" : "different"}` : "••••••";
  }
  if (deleted || value === undefined) return "Not set";
  if (isSecretSharedItem(id)) return formatSecretValue(value, compare);
  const engine = parseEngineItemId(id);
  if (engine && value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as EngineItemValue;
    return `${engineItemLabel(engine)}: ${engineItemSummary(engine.kind, v.config)}`;
  }
  const file = parseExtFileItemId(id);
  if (file && value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    const files = Array.isArray(v.files) ? v.files.length : 0;
    const size = typeof v.size === "number" ? v.size : 0;
    const skipped = Array.isArray(v.skipped) ? v.skipped.length : 0;
    const base = `${file.kind} ${file.name} · ${files} file${files === 1 ? "" : "s"} · ${formatFileBytes(size)}`;
    return skipped > 0 ? `${base} · ${skipped} not sent` : base;
  }
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (id === "pref.attention.volume" && typeof value === "number") {
    return `${Math.round(value * 100)}%`;
  }
  if (id === "pref.streamMode") {
    if (value === "full") return "Full";
    if (value === "relaxed") return "Relaxed";
    if (value === "off") return "Off";
  }
  if (id === "theme.mode") {
    if (value === "dark") return "Dark";
    if (value === "light") return "Light";
    if (value === "system") return "System";
  }
  if (id === "sidebar.layout") {
    if (value === "sessions") return "Sessions";
    if (value === "workspaces") return "Workspaces";
  }
  if (id === "sidebar.autoSettleDays") {
    if (value === null) return "Never";
    return `${String(value)} days`;
  }
  if (typeof value === "string") {
    return value.length > 64 ? `${value.slice(0, 61)}…` : value;
  }
  try {
    const json = JSON.stringify(value);
    return json.length > 64 ? `${json.slice(0, 61)}…` : json;
  } catch {
    return String(value);
  }
}

// ---- snapshot store ---------------------------------------------------------

const adapters = new Map<string, SharedStoreAdapter>();
const listeners = new Set<() => void>();
let applyingRemote = false;
let started = false;
let bootPromise: Promise<void> | null = null;
let refreshPromise: Promise<void> | null = null;
let refreshAgain = false;

let snapshot: SharedSettingsSnapshot = {
  started: false,
  loaded: false,
  loading: false,
  error: null,
  selfId: null,
  items: {},
  peers: [],
  compat: {},
};

function emit(): void {
  for (const fn of listeners) fn();
}

function setSnapshot(next: SharedSettingsSnapshot): void {
  snapshot = next;
  emit();
}

function setError(error: string | null): void {
  if (snapshot.error === error) return;
  setSnapshot({ ...snapshot, error });
}

export function registerSharedAdapter(adapter: SharedStoreAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function isApplyingSharedRemote(): boolean {
  return applyingRemote;
}

export function getSharedSettings(): SharedSettingsSnapshot {
  return snapshot;
}

export function subscribeSharedSettings(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useSharedSettings(): SharedSettingsSnapshot {
  return useSyncExternalStore(subscribeSharedSettings, getSharedSettings, getSharedSettings);
}

export function useSharedItem(id: string): SharedItemView | undefined {
  return useSyncExternalStore(
    subscribeSharedSettings,
    () => snapshot.items[id],
    () => snapshot.items[id],
  );
}

export function useSharedCompat(id: string): SharedApplyStatus | null {
  return useSyncExternalStore(
    subscribeSharedSettings,
    () => snapshot.compat[id] ?? null,
    () => snapshot.compat[id] ?? null,
  );
}

export function useSharedFiles(): SharedFilesStatus | undefined {
  return useSyncExternalStore(
    subscribeSharedSettings,
    () => snapshot.files,
    () => snapshot.files,
  );
}

export function useSharedFileStatus(id: string): SharedFileItemStatus | undefined {
  return useSyncExternalStore(
    subscribeSharedSettings,
    () => snapshot.files?.entries[id],
    () => snapshot.files?.entries[id],
  );
}

export function useSharedEngine(): EngineSettingsStatus | undefined {
  return useSyncExternalStore(subscribeSharedSettings, () => snapshot.engine, () => snapshot.engine);
}
export function useSharedEngineStatus(id: string): EngineItemStatus | undefined {
  const get = () => snapshot.engine?.entries[id];
  return useSyncExternalStore(subscribeSharedSettings, get, get);
}

export function hasPairedSharedPeer(snap: SharedSettingsSnapshot = snapshot): boolean {
  return snap.peers.some((p) => p.encrypted === true);
}

// ---- HTTP -------------------------------------------------------------------

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.error) message = body.error;
      else if (body.message) message = body.message;
    } catch {
      /* non-JSON error body */
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function jsonInit(method: string, body?: unknown): RequestInit {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return init;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- adapters + applying ----------------------------------------------------

function adapterFor(itemId: string): SharedStoreAdapter | null {
  for (const adapter of adapters.values()) {
    if (adapter.owns(itemId)) return adapter;
  }
  return null;
}

function applyItemsToAdapters(
  items: Record<string, SharedItemView>,
  filter?: (id: string) => boolean,
): Record<string, SharedApplyStatus> {
  const compat: Record<string, SharedApplyStatus> = {};
  const prevApplying = applyingRemote;
  applyingRemote = true;
  try {
    for (const [id, item] of Object.entries(items)) {
      if (filter && !filter(id)) continue;
      // A never-here marker (rev 0, deleted, local-only) is not a deletion.
      if (isNeverHereMarker(item)) continue;
      if ((item.v ?? SHARED_ITEM_V) > SHARED_ITEM_V) {
        compat[id] = "newer-version";
        continue;
      }
      const adapter = adapterFor(id);
      if (!adapter) continue;
      try {
        const status = adapter.applyItem(id, item);
        if (status) compat[id] = status;
      } catch (err) {
        console.warn(`[shared-settings] applying ${id} failed:`, err);
        compat[id] = "incompatible";
      }
    }
  } finally {
    applyingRemote = prevApplying;
  }
  return compat;
}

/**
 * Re-evaluate the compatibility of already-applied items (e.g. a custom theme
 * or extension schema just arrived). Used by the theme/extension modules.
 */
export function reapplySharedItems(filter?: (id: string) => boolean): void {
  if (!started) return;
  const updates = applyItemsToAdapters(snapshot.items, filter);
  const nextCompat = { ...snapshot.compat };
  for (const id of Object.keys(nextCompat)) {
    if (filter && !filter(id)) continue;
    delete nextCompat[id];
  }
  Object.assign(nextCompat, updates);
  setSnapshot({ ...snapshot, compat: nextCompat });
}

function collectSeedAll(opts?: { extId?: string }): { items: Record<string, unknown>; hints: string[] } {
  const items: Record<string, unknown> = {};
  const hints = new Set<string>();
  const prefix = opts?.extId ? `ext.${opts.extId}.settings.` : null;
  for (const adapter of adapters.values()) {
    try {
      const collected = adapter.collectSeed(opts);
      for (const [id, value] of Object.entries(collected)) {
        if (prefix && !id.startsWith(prefix)) continue;
        items[id] = value;
      }
      for (const h of adapter.localOnlyHints?.() ?? []) {
        if (prefix && !h.startsWith(prefix)) continue;
        hints.add(h);
      }
    } catch (err) {
      console.warn(`[shared-settings] seed collection for ${adapter.id} failed:`, err);
    }
  }
  return { items, hints: [...hints] };
}

function normalizeItem(raw: unknown): SharedItemView | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const revRaw = r.rev && typeof r.rev === "object" ? (r.rev as Record<string, unknown>) : null;
  const rev: SharedRev = {
    n: typeof revRaw?.n === "number" ? revRaw.n : 0,
    by: typeof revRaw?.by === "string" ? revRaw.by : "",
  };
  const backups: SharedBackupView[] = Array.isArray(r.backups)
    ? (r.backups as unknown[])
        .map((b) => {
          if (!b || typeof b !== "object") return null;
          const br = b as Record<string, unknown>;
          const brev = br.rev && typeof br.rev === "object" ? (br.rev as Record<string, unknown>) : {};
          const out: SharedBackupView = {
            deleted: br.deleted === true,
            origin: typeof br.origin === "string" ? br.origin : "",
            rev: {
              n: typeof brev.n === "number" ? brev.n : 0,
              by: typeof brev.by === "string" ? brev.by : "",
            },
            updatedAt: typeof br.updatedAt === "number" ? br.updatedAt : 0,
          };
          if (out.deleted === false && Object.prototype.hasOwnProperty.call(br, "value")) out.value = br.value;
          if (br.opaque === true) {
            out.opaque = true;
            if (typeof br.valueSet === "boolean") out.valueSet = br.valueSet;
            if (typeof br.valueSame === "boolean") out.valueSame = br.valueSame;
          }
          return out;
        })
        .filter((b): b is SharedBackupView => b !== null)
    : [];
  const known: Record<string, SharedKnownView> = {};
  if (r.known && typeof r.known === "object") {
    for (const [id, kv] of Object.entries(r.known as Record<string, unknown>)) {
      if (!kv || typeof kv !== "object") continue;
      const kr = kv as Record<string, unknown>;
      const krev = kr.rev && typeof kr.rev === "object" ? (kr.rev as Record<string, unknown>) : {};
      const k: SharedKnownView = {
        deleted: kr.deleted === true,
        rev: {
          n: typeof krev.n === "number" ? krev.n : 0,
          by: typeof krev.by === "string" ? krev.by : "",
        },
        updatedAt: typeof kr.updatedAt === "number" ? kr.updatedAt : 0,
      };
      if (!k.deleted && Object.prototype.hasOwnProperty.call(kr, "value")) k.value = kr.value;
      if (kr.opaque === true) {
        k.opaque = true;
        if (typeof kr.valueSet === "boolean") k.valueSet = kr.valueSet;
        if (typeof kr.valueSame === "boolean") k.valueSame = kr.valueSame;
      }
      known[id] = k;
    }
  }
  const deleted = r.deleted === true;
  const item: SharedItemView = {
    deleted,
    rev,
    origin: typeof r.origin === "string" ? r.origin : "",
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    localOnly: r.localOnly === true,
    backups,
    known,
  };
  if (!deleted && Object.prototype.hasOwnProperty.call(r, "value")) item.value = r.value;
  if (r.opaque === true) {
    item.opaque = true;
    if (typeof r.valueSet === "boolean") item.valueSet = r.valueSet;
    if (typeof r.valueSame === "boolean") item.valueSame = r.valueSame;
  }
  if (typeof r.pendingFrom === "string") item.pendingFrom = r.pendingFrom;
  if (typeof r.v === "number") item.v = r.v;
  return item;
}

function normalizeItemMap(raw: unknown): Record<string, SharedItemView> {
  const out: Record<string, SharedItemView> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, val] of Object.entries(raw as Record<string, unknown>)) {
    const item = normalizeItem(val);
    if (item) out[id] = item;
  }
  return out;
}

function normalizePeers(raw: unknown): SharedPeerView[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedPeerView[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const r = p as Record<string, unknown>;
    if (typeof r.id !== "string") continue;
    const peer: SharedPeerView = {
      id: r.id,
      name: typeof r.name === "string" ? r.name : r.id,
      encrypted: r.encrypted === true,
      online: r.online === true,
      reviewed: r.reviewed === true,
      status: typeof r.status === "string" ? r.status : "offline",
      lastSyncAt: typeof r.lastSyncAt === "number" ? r.lastSyncAt : null,
    };
    if (r.pendingReview && typeof r.pendingReview === "object") {
      const pr = r.pendingReview as Record<string, unknown>;
      const items: SharedPendingReviewItem[] = [];
      if (Array.isArray(pr.items)) {
        for (const it of pr.items) {
          if (!it || typeof it !== "object") continue;
          const wr = it as Record<string, unknown>;
          if (typeof wr.id !== "string") continue;
          const revRaw = wr.rev && typeof wr.rev === "object" ? (wr.rev as Record<string, unknown>) : {};
          const wire: SharedPendingReviewItem = {
            id: wr.id,
            v: typeof wr.v === "number" ? wr.v : 1,
            rev: {
              n: typeof revRaw.n === "number" ? revRaw.n : 0,
              by: typeof revRaw.by === "string" ? revRaw.by : "",
            },
            origin: typeof wr.origin === "string" ? wr.origin : "",
            updatedAt: typeof wr.updatedAt === "number" ? wr.updatedAt : 0,
            deleted: wr.deleted === true,
          };
          if (!wire.deleted && Object.prototype.hasOwnProperty.call(wr, "value")) wire.value = wr.value;
          if (wr.opaque === true) {
            wire.opaque = true;
            if (typeof wr.valueSet === "boolean") wire.valueSet = wr.valueSet;
            if (typeof wr.valueSame === "boolean") wire.valueSame = wr.valueSame;
          }
          items.push(wire);
        }
      }
      peer.pendingReview = {
        items,
        receivedAt: typeof pr.receivedAt === "number" ? pr.receivedAt : 0,
      };
    }
    out.push(peer);
  }
  return out;
}

function normalizeFilesStatus(raw: unknown): SharedFilesStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const entries: Record<string, SharedFileItemStatus> = {};
  if (r.entries && typeof r.entries === "object" && !Array.isArray(r.entries)) {
    for (const [id, rawEntry] of Object.entries(r.entries as Record<string, unknown>)) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const e = rawEntry as Record<string, unknown>;
      if (typeof e.kind !== "string" || typeof e.name !== "string" || typeof e.state !== "string") continue;
      const skipped = Array.isArray(e.skipped)
        ? (e.skipped as unknown[]).filter(
            (x): x is { path: string; reason: string } =>
              !!x && typeof x === "object" && typeof (x as Record<string, unknown>).path === "string" &&
              typeof (x as Record<string, unknown>).reason === "string",
          )
        : [];
      const missing = Array.isArray(e.missingRequirements)
        ? (e.missingRequirements as unknown[]).filter((x): x is string => typeof x === "string")
        : [];
      entries[id] = {
        id,
        kind: e.kind as SharedFileItemStatus["kind"],
        name: e.name,
        state: e.state as SharedFileItemStatus["state"],
        localPresent: e.localPresent === true,
        localHash: typeof e.localHash === "string" ? e.localHash : null,
        itemHash: typeof e.itemHash === "string" ? e.itemHash : null,
        localOnly: e.localOnly === true,
        origin: typeof e.origin === "string" ? e.origin : null,
        originName: typeof e.originName === "string" ? e.originName : null,
        tracked: e.tracked === true,
        compareBlocked: e.compareBlocked === true,
        skipped,
        missingRequirements: missing,
        needsBunInstall: e.needsBunInstall === true,
        restartNeeded: e.restartNeeded === true,
        ...(typeof e.error === "string" ? { error: e.error } : {}),
      };
    }
  }
  return {
    replaceGit: r.replaceGit === true,
    gitRepo: typeof r.gitRepo === "string" ? r.gitRepo : null,
    gitRemote: r.gitRemote === true,
    compareMode: r.compareMode === true,
    gone: Array.isArray(r.gone) ? (r.gone as unknown[]).filter((x): x is string => typeof x === "string" && !!entries[x]) : [],
    entries,
  };
}

function normalizeEngineStatus(raw: unknown): EngineSettingsStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const entries: Record<string, EngineItemStatus> = {};
  if (r.entries && typeof r.entries === "object" && !Array.isArray(r.entries)) {
    for (const [id, e] of Object.entries(r.entries as Record<string, unknown>)) {
      if (!e || typeof e !== "object" || Array.isArray(e) || typeof (e as EngineItemStatus).kind !== "string") continue;
      const x = e as EngineItemStatus & { localReasons?: unknown };
      entries[id] = {
        ...x, id, kind: x.kind, name: typeof x.name === "string" ? x.name : null,
        offered: x.offered === true, localOnly: x.localOnly === true, kept: x.kept === true,
        fromName: typeof x.fromName === "string" ? x.fromName : null,
        summary: typeof x.summary === "string" ? x.summary : "",
        differs: x.differs === true, offerPending: x.offerPending === true,
        ...(x.replacesLocal === true ? { replacesLocal: true } : {}),
        ...(typeof x.replacesNote === "string" ? { replacesNote: x.replacesNote } : {}),
        ...(x.cannotAdd === true ? { cannotAdd: true } : {}),
        ...(typeof x.notAvailableModel === "string" ? { notAvailableModel: x.notAvailableModel } : {}),
        restartNeeded: x.restartNeeded === true,
        localReasons: Array.isArray(x.localReasons) ? x.localReasons.filter((v): v is string => typeof v === "string") : [],
        ...(typeof x.error === "string" ? { error: x.error } : {}),
      };
    }
  }
  return {
    file: typeof r.file === "string" ? r.file : null,
    ...(typeof r.error === "string" ? { error: r.error } : {}),
    ...(typeof r.machineName === "string" ? { machineName: r.machineName } : {}),
    entries,
  };
}

function ingestSnapshot(raw: unknown): void {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const items = normalizeItemMap(r.items);
  const compat = applyItemsToAdapters(items);
  const peers = normalizePeers(r.peers);
  const files = normalizeFilesStatus(r.files);
  const engine = normalizeEngineStatus(r.engine);
  setSnapshot({
    started: true,
    loaded: true,
    loading: false,
    error: null,
    selfId: typeof r.selfId === "string" ? r.selfId : snapshot.selfId,
    items,
    peers,
    compat,
    notice: typeof r.notice === "string" && r.notice.length > 0 ? r.notice : null,
    ...(files ? { files } : {}),
    ...(engine ? { engine } : {}),
  });
}

export function refreshSharedSettings(): Promise<void> {
  if (!started) return Promise.resolve();
  if (refreshPromise) {
    refreshAgain = true;
    return refreshPromise;
  }
  const run = async (): Promise<void> => {
    do {
      refreshAgain = false;
      if (!snapshot.loaded) setSnapshot({ ...snapshot, loading: true });
      try {
        const raw = await request<unknown>("/api/webui/shared-settings");
        ingestSnapshot(raw);
      } catch (err) {
        setError(errorText(err));
        if (!snapshot.loaded) {
          setSnapshot({ ...snapshot, loaded: true, loading: false });
        }
      }
    } while (refreshAgain);
  };
  refreshPromise = run().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

// ---- seeding ----------------------------------------------------------------

async function seedNow(opts?: { extId?: string }): Promise<unknown> {
  const { items, hints } = collectSeedAll(opts);
  const res = await request<{ items?: Record<string, SharedItemView>; created?: string[] }>(
    "/api/webui/shared-settings/seed",
    jsonInit("POST", { items, localOnly: hints }),
  );
  if (res && typeof res === "object" && res.items && typeof res.items === "object") {
    const serverItems = normalizeItemMap(res.items);
    const compat = applyItemsToAdapters(serverItems);
    const nextItems = { ...snapshot.items };
    for (const [id, item] of Object.entries(serverItems)) nextItems[id] = item;
    setSnapshot({
      ...snapshot,
      started: true,
      loaded: snapshot.loaded,
      error: null,
      items: nextItems,
      compat: { ...snapshot.compat, ...compat },
    });
  }
  return res;
}

/**
 * Called by extSettings whenever a manifest schema is registered/changed:
 * re-apply stored server values to the now-schema-aware adapter, and seed any
 * local extension fields that do not exist on the server yet (with their
 * path/address/command defaults as local-only hints).
 */
export function notifySharedExtensionSchema(extId: string): void {
  if (!started) return;
  const run = async (): Promise<void> => {
    if (bootPromise) await bootPromise;
    const prefix = `ext.${extId}.settings.`;
    reapplySharedItems((id) => id.startsWith(prefix));
    const { items, hints } = collectSeedAll({ extId });
    if (Object.keys(items).length === 0 && hints.length === 0) return;
    await seedNow({ extId });
  };
  void run().catch((err) => {
    setError(errorText(err));
  });
}

// ---- boot + event subscription ---------------------------------------------

export function startSharedSettings(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  setSnapshot({ ...snapshot, started: true, loading: true });
  subscribeEvents("webui.sharedSettings.changed", (event) => {
    // A remote machine's forwarded copy never touches local shared state.
    if (event.machine) return;
    void refreshSharedSettings();
  });
  bootPromise = (async () => {
    await refreshSharedSettings();
    try {
      await seedNow();
    } catch (err) {
      setError(errorText(err));
    }
    await refreshSharedSettings();
    if (snapshot.loading || !snapshot.loaded) {
      setSnapshot({ ...snapshot, loaded: true, loading: false });
    }
  })().finally(() => {
    bootPromise = null;
  });
}

// ---- local mutations --------------------------------------------------------

function applyOptimisticItem(id: string, item: SharedItemView, clearCompat = true): void {
  const nextCompat = { ...snapshot.compat };
  if (clearCompat) delete nextCompat[id];
  setSnapshot({
    ...snapshot,
    error: null,
    items: { ...snapshot.items, [id]: item },
    compat: nextCompat,
  });
}

export function setSharedItem(
  id: string,
  value: unknown,
  opts?: { localOnly?: boolean },
): Promise<SharedItemView | null> {
  if (!started) return Promise.resolve(null);
  if (!validateSharedItemValue(id, value)) {
    setError(`Invalid value for ${id}`);
    return Promise.resolve(null);
  }
  const prior = snapshot.items[id];
  const optimistic: SharedItemView = prior
    ? { ...prior, value, deleted: false }
    : {
        value,
        deleted: false,
        rev: { n: 0, by: snapshot.selfId ?? "" },
        origin: snapshot.selfId ?? "",
        updatedAt: Date.now(),
        localOnly: opts?.localOnly ?? sharedItemStartsLocalOnly(id),
        backups: [],
        known: {},
      };
  applyOptimisticItem(id, optimistic);
  const body: Record<string, unknown> = { value };
  if (typeof opts?.localOnly === "boolean") body.localOnly = opts.localOnly;
  return request<{ ok: boolean; item?: SharedItemView }>(
    `/api/webui/shared-settings/item/${encodeURIComponent(id)}`,
    jsonInit("PUT", body),
  )
    .then((res) => {
      const item = normalizeItem(res?.item);
      if (item) {
        const compat = applyItemsToAdapters({ [id]: item });
        const nextCompat = { ...snapshot.compat };
        delete nextCompat[id];
        Object.assign(nextCompat, compat);
        setSnapshot({
          ...snapshot,
          error: null,
          items: { ...snapshot.items, [id]: item },
          compat: nextCompat,
        });
        return item;
      }
      void refreshSharedSettings();
      return null;
    })
    .catch((err) => {
      if (prior) applyOptimisticItem(id, prior, false);
      else {
        const items = { ...snapshot.items };
        delete items[id];
        setSnapshot({ ...snapshot, items });
      }
      setError(errorText(err));
      return null;
    });
}

export function deleteSharedItem(id: string): Promise<SharedItemView | null> {
  if (!started) return Promise.resolve(null);
  const prior = snapshot.items[id];
  if (prior) applyOptimisticItem(id, { ...prior, deleted: true, value: undefined });
  return request<{ ok: boolean; item?: SharedItemView }>(
    `/api/webui/shared-settings/item/${encodeURIComponent(id)}`,
    jsonInit("DELETE"),
  )
    .then((res) => {
      const item = normalizeItem(res?.item);
      if (item) applyOptimisticItem(id, item);
      return item;
    })
    .catch((err) => {
      if (prior) applyOptimisticItem(id, prior, false);
      setError(errorText(err));
      return null;
    });
}

export function useSharedKnownValue(id: string, peerId: string): Promise<SharedItemView | null> {
  if (!started) return Promise.resolve(null);
  return request<{ ok: boolean; item?: SharedItemView }>(
    `/api/webui/shared-settings/item/${encodeURIComponent(id)}/use-known`,
    jsonInit("POST", { peerId }),
  )
    .then((res) => {
      const item = normalizeItem(res?.item);
      if (item) {
        applyOptimisticItem(id, item);
        return item;
      }
      void refreshSharedSettings();
      return null;
    })
    .catch((err) => {
      setError(errorText(err));
      return null;
    });
}

export function setSharedLocalOnly(id: string, localOnly: boolean): Promise<SharedItemView | null> {
  if (!started) return Promise.resolve(null);
  const prior = snapshot.items[id];
  // Turning sharing back on for an item that does not exist is already the
  // default — no server write, no placeholder row.
  if (!prior && !localOnly) return Promise.resolve(null);
  const optimistic: SharedItemView = prior
    ? { ...prior, localOnly }
    : {
        deleted: true,
        rev: { n: 0, by: snapshot.selfId ?? "" },
        origin: snapshot.selfId ?? "",
        updatedAt: Date.now(),
        localOnly: true,
        backups: [],
        known: {},
      };
  applyOptimisticItem(id, optimistic, false);
  return request<{ ok: boolean; item?: SharedItemView }>(
    `/api/webui/shared-settings/item/${encodeURIComponent(id)}/local-only`,
    jsonInit("PUT", { localOnly }),
  )
    .then((res) => {
      const item = normalizeItem(res?.item);
      if (item) {
        if (!localOnly && item.deleted && item.value === undefined && item.backups.length === 0) {
          const items = { ...snapshot.items };
          delete items[id];
          setSnapshot({ ...snapshot, items });
          return null;
        }
        applyOptimisticItem(id, item, false);
        return item;
      }
      void refreshSharedSettings();
      return null;
    })
    .catch((err) => {
      if (prior) applyOptimisticItem(id, prior, false);
      else {
        const items = { ...snapshot.items };
        delete items[id];
        setSnapshot({ ...snapshot, items });
      }
      setError(errorText(err));
      return null;
    });
}

export function restoreSharedBackup(id: string, backupIndex: number): Promise<SharedItemView | null> {
  if (!started) return Promise.resolve(null);
  return request<{ ok: boolean; item?: SharedItemView }>(
    `/api/webui/shared-settings/item/${encodeURIComponent(id)}/restore`,
    jsonInit("POST", { backupIndex }),
  )
    .then((res) => {
      const item = normalizeItem(res?.item);
      if (!item) return null;
      const compat = applyItemsToAdapters({ [id]: item });
      const nextCompat = { ...snapshot.compat };
      delete nextCompat[id];
      Object.assign(nextCompat, compat);
      setSnapshot({
        ...snapshot,
        error: null,
        items: { ...snapshot.items, [id]: item },
        compat: nextCompat,
      });
      return item;
    })
    .catch((err) => {
      setError(errorText(err));
      return null;
    });
}

export function reviewSharedSettings(
  peerId: string,
  decisions: Array<{ id: string; choice: "local" | "remote" | "local-only" | "newest" }>,
  defaultChoice?: "local" | "remote" | "local-only" | "newest",
): Promise<boolean> {
  if (!started) return Promise.resolve(false);
  const body: Record<string, unknown> = { peerId, decisions };
  if (defaultChoice) body.defaultChoice = defaultChoice;
  return request<{ ok: boolean }>("/api/webui/shared-settings/review", jsonInit("POST", body))
    .then(async () => {
      await refreshSharedSettings();
      return true;
    })
    .catch((err) => {
      setError(errorText(err));
      return false;
    });
}

export function syncSharedSettingsNow(peerId?: string): Promise<boolean> {
  if (!started) return Promise.resolve(false);
  return request<{ ok: boolean }>(
    "/api/webui/shared-settings/sync",
    jsonInit("POST", peerId ? { peerId } : {}),
  )
    .then(async () => {
      await refreshSharedSettings();
      return true;
    })
    .catch((err) => {
      setError(errorText(err));
      return false;
    });
}

// ---- shared file items (step 2) -------------------------------------------

export function scanSharedFiles(): Promise<SharedFilesStatus | null> {
  if (!started) return Promise.resolve(null);
  return request<{ ok: boolean; files?: unknown }>(
    "/api/webui/shared-settings/files/scan",
    jsonInit("POST"),
  )
    .then(async (res) => {
      await refreshSharedSettings();
      return normalizeFilesStatus(res.files) ?? snapshot.files ?? null;
    })
    .catch((err) => {
      setError(errorText(err));
      return null;
    });
}

export function setSharedFilesReplaceGit(replaceGit: boolean): Promise<SharedFilesStatus | null> {
  if (!started) return Promise.resolve(null);
  return request<{ ok: boolean; files?: unknown }>(
    "/api/webui/shared-settings/files/config",
    jsonInit("POST", { replaceGit }),
  )
    .then(async (res) => {
      await refreshSharedSettings();
      return normalizeFilesStatus(res.files) ?? snapshot.files ?? null;
    })
    .catch((err) => {
      setError(errorText(err));
      return null;
    });
}

export function installSharedFileDependencies(
  id: string,
): Promise<{ ok: boolean; output?: string; error?: string }> {
  if (!started) return Promise.resolve({ ok: false, error: "not started" });
  return request<{ ok: boolean; output?: string; error?: string }>(
    "/api/webui/shared-settings/files/install",
    jsonInit("POST", { id }),
  )
    .then(async (res) => {
      await refreshSharedSettings();
      return res;
    })
    .catch((err) => {
      setError(errorText(err));
      return { ok: false, error: errorText(err) };
    });
}

export function resolveSharedGoneFiles(removeEverywhere: boolean): Promise<SharedFilesStatus | null> {
  if (!started) return Promise.resolve(null);
  return request<{ ok: boolean; files?: unknown }>(
    "/api/webui/shared-settings/files/gone",
    jsonInit("POST", { removeEverywhere }),
  )
    .then(async (res) => {
      const files = normalizeFilesStatus(res.files) ?? snapshot.files ?? null;
      if (files) setSnapshot({ ...snapshot, files });
      await refreshSharedSettings();
      return files;
    })
    .catch((err) => {
      setError(errorText(err));
      return null;
    });
}

export function applySharedFileItem(id: string): Promise<boolean> {
  if (!started) return Promise.resolve(false);
  return request<{ ok: boolean }>(
    "/api/webui/shared-settings/files/apply",
    jsonInit("POST", { id }),
  )
    .then(async () => {
      await refreshSharedSettings();
      return true;
    })
    .catch((err) => {
      setError(errorText(err));
      return false;
    });
}

// ---- shared OpenCode engine items (step 4) --------------------------------

export function scanSharedEngine(): Promise<EngineSettingsStatus | null> {
  if (!started) return Promise.resolve(null);
  return request<{ ok: boolean; engine?: unknown }>("/api/webui/shared-settings/engine/scan", jsonInit("POST"))
    .then(async (res) => { await refreshSharedSettings(); return normalizeEngineStatus(res.engine) ?? snapshot.engine ?? null; })
    .catch((err) => { setError(errorText(err)); return null; });
}
export function applySharedEngineItem(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!started) return Promise.resolve({ ok: false, error: "not started" });
  return request<{ ok: boolean; error?: string }>("/api/webui/shared-settings/engine/apply", jsonInit("POST", { id }))
    .then(async (res) => { await refreshSharedSettings(); return res; })
    .catch((err) => { setError(errorText(err)); return { ok: false, error: errorText(err) }; });
}
