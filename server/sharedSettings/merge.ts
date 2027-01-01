/**
 * Shared-settings merge rules: hybrid wall-clock/Lamport revisions (newest in
 * time wins, future clocks >10 min refused), backups, tombstones, known
 * values, localOnly and first-pairing review application.
 */

import {
  MAX_SHARED_ITEM_BYTES,
  SHARED_ITEM_V,
  defaultLocalOnlyForItem,
  isJsonValue,
  isSharedItemId,
  valueBytes,
} from "./registry";
import type {
  SharedBackup,
  SharedItem,
  SharedKnown,
  SharedRev,
  SharedState,
  SharedWireItem,
} from "./store";

export const MAX_CLOCK_AHEAD_MS = 10 * 60 * 1000;
export const MAX_BACKUPS = 5;
export const MAX_KNOWN_PER_ITEM = 32;

export function compareSharedRev(a: SharedRev, b: SharedRev): number {
  if (a.n !== b.n) return a.n - b.n;
  if (a.by === b.by) return 0;
  return a.by < b.by ? -1 : 1;
}

export function validSharedRev(raw: unknown): raw is SharedRev {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.n !== "number" || !Number.isFinite(r.n) || !Number.isInteger(r.n) || r.n <= 0) return false;
  if (typeof r.by !== "string" || r.by.length === 0 || r.by.length > 128) return false;
  return true;
}

export function revIsFuture(rev: SharedRev, now = Date.now()): boolean {
  return rev.n > now + MAX_CLOCK_AHEAD_MS;
}

export function nextSharedRev(state: SharedState, selfId: string, now = Date.now()): SharedRev {
  const n = Math.max(Math.floor(now), Math.floor(state.clock || 0) + 1);
  state.clock = n;
  return { n, by: selfId };
}

function observeRev(state: SharedState, rev: SharedRev): void {
  if (rev.n > state.clock) state.clock = Math.floor(rev.n);
}

function backupOf(item: Pick<SharedItem, "value" | "deleted" | "origin" | "rev" | "updatedAt">): SharedBackup {
  const b: SharedBackup = {
    deleted: item.deleted,
    origin: item.origin,
    rev: { ...item.rev },
    updatedAt: item.updatedAt,
  };
  if (!item.deleted) b.value = item.value;
  return b;
}

function pushBackup(item: SharedItem): void {
  item.backups = [backupOf(item), ...item.backups].slice(0, MAX_BACKUPS);
}

function knownOf(item: Pick<SharedItem, "value" | "deleted" | "rev" | "updatedAt">): SharedKnown {
  const k: SharedKnown = { deleted: item.deleted, rev: { ...item.rev }, updatedAt: item.updatedAt };
  if (!item.deleted) k.value = item.value;
  return k;
}

function setKnown(item: SharedItem, machineId: string, value: SharedKnown): void {
  item.known[machineId] = value;
  const keys = Object.keys(item.known);
  if (keys.length > MAX_KNOWN_PER_ITEM) {
    const sorted = keys.sort((a, b) => (item.known[a]!.updatedAt ?? 0) - (item.known[b]!.updatedAt ?? 0));
    while (sorted.length > MAX_KNOWN_PER_ITEM) {
      const drop = sorted.shift();
      if (drop) delete item.known[drop];
    }
  }
}

export function wireItem(item: SharedItem, id: string): SharedWireItem {
  const w: SharedWireItem = {
    id,
    v: item.v,
    rev: { ...item.rev },
    origin: item.origin,
    updatedAt: item.updatedAt,
    deleted: item.deleted,
  };
  if (!item.deleted) w.value = item.value;
  return w;
}

export function nonLocalOnlyWireItems(state: SharedState): SharedWireItem[] {
  const out: SharedWireItem[] = [];
  for (const [id, item] of Object.entries(state.items)) {
    if (item.localOnly) continue;
    out.push(wireItem(item, id));
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export class SharedItemValidationError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function assertValueFits(value: unknown): void {
  if (!isJsonValue(value)) throw new SharedItemValidationError("value must be JSON", 400);
  if (valueBytes(value) > MAX_SHARED_ITEM_BYTES) throw new SharedItemValidationError("item value too large", 413);
}

export function localSetItem(
  state: SharedState,
  id: string,
  value: unknown,
  selfId: string,
  now = Date.now(),
  opts: { localOnly?: boolean } = {},
): SharedItem {
  if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
  assertValueFits(value);
  const existing = state.items[id];
  const rev = nextSharedRev(state, selfId, now);
  let item: SharedItem;
  if (existing) {
    pushBackup(existing);
    item = existing;
    item.v = SHARED_ITEM_V;
    item.rev = rev;
    item.origin = selfId;
    item.updatedAt = now;
    item.deleted = false;
    item.value = value;
    if (typeof opts.localOnly === "boolean") item.localOnly = opts.localOnly;
  } else {
    item = {
      v: SHARED_ITEM_V,
      rev,
      origin: selfId,
      updatedAt: now,
      value,
      deleted: false,
      localOnly: typeof opts.localOnly === "boolean" ? opts.localOnly : defaultLocalOnlyForItem(id),
      backups: [],
      known: {},
    };
    state.items[id] = item;
  }
  setKnown(item, selfId, knownOf(item));
  return item;
}

export function localDeleteItem(
  state: SharedState,
  id: string,
  selfId: string,
  now = Date.now(),
  opts: { localOnly?: boolean } = {},
): SharedItem {
  if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
  const existing = state.items[id];
  const rev = nextSharedRev(state, selfId, now);
  let item: SharedItem;
  if (existing) {
    pushBackup(existing);
    item = existing;
    item.v = SHARED_ITEM_V;
    item.rev = rev;
    item.origin = selfId;
    item.updatedAt = now;
    item.deleted = true;
    delete item.value;
    if (typeof opts.localOnly === "boolean") item.localOnly = opts.localOnly;
  } else {
    item = {
      v: SHARED_ITEM_V,
      rev,
      origin: selfId,
      updatedAt: now,
      deleted: true,
      localOnly: typeof opts.localOnly === "boolean" ? opts.localOnly : defaultLocalOnlyForItem(id),
      backups: [],
      known: {},
    };
    state.items[id] = item;
  }
  setKnown(item, selfId, knownOf(item));
  return item;
}

export function localSetLocalOnly(
  state: SharedState,
  id: string,
  localOnly: boolean,
  selfId: string,
  now = Date.now(),
): { item: SharedItem; changed: boolean } {
  if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
  let item = state.items[id];
  if (!item) {
    if (!localOnly) {
      // Nothing to share yet; remember nothing (default stays default).
      return {
        item: {
          v: SHARED_ITEM_V,
          rev: nextSharedRev(state, selfId, now),
          origin: selfId,
          updatedAt: now,
          deleted: true,
          localOnly: false,
          backups: [],
          known: {},
        },
        changed: false,
      };
    }
    const rev = nextSharedRev(state, selfId, now);
    item = {
      v: SHARED_ITEM_V,
      rev,
      origin: selfId,
      updatedAt: now,
      deleted: true,
      localOnly: true,
      backups: [],
      known: {},
    };
    state.items[id] = item;
    return { item, changed: true };
  }
  if (item.localOnly === localOnly) return { item, changed: true };
  item.localOnly = localOnly;
  if (!localOnly) {
    // Resuming sync bumps a new revision from the current local value; an
    // older remote value that is newer can then win normally.
    const rev = nextSharedRev(state, selfId, now);
    item.v = SHARED_ITEM_V;
    item.rev = rev;
    item.origin = selfId;
    item.updatedAt = now;
    setKnown(item, selfId, knownOf(item));
  }
  return { item, changed: true };
}

export function localRestoreBackup(
  state: SharedState,
  id: string,
  backupIndex: number,
  selfId: string,
  now = Date.now(),
): SharedItem {
  if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
  const existing = state.items[id];
  if (!existing) throw new SharedItemValidationError("unknown shared setting item", 404);
  if (!Number.isInteger(backupIndex) || backupIndex < 0 || backupIndex >= existing.backups.length) {
    throw new SharedItemValidationError("invalid backup index", 400);
  }
  const backup = existing.backups[backupIndex]!;
  const rev = nextSharedRev(state, selfId, now);
  pushBackup(existing);
  existing.v = SHARED_ITEM_V;
  existing.rev = rev;
  existing.origin = selfId;
  existing.updatedAt = now;
  existing.deleted = backup.deleted;
  if (backup.deleted) delete existing.value;
  else existing.value = backup.value;
  setKnown(existing, selfId, knownOf(existing));
  return existing;
}

export interface MergeResult {
  changed: string[];
  clockWrong: boolean;
  ignored: number;
}

export interface MergeOptions {
  selfId: string;
  now?: number;
}

function normalizeIncomingWire(raw: unknown): SharedWireItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 200) return null;
  if (!/^[A-Za-z0-9_.:-]+$/.test(r.id)) return null;
  if (!validSharedRev(r.rev)) return null;
  const deleted = r.deleted === true;
  if (!deleted) {
    if (!Object.prototype.hasOwnProperty.call(r, "value") || !isJsonValue(r.value)) return null;
    if (valueBytes(r.value) > MAX_SHARED_ITEM_BYTES) return null;
  }
  const v = typeof r.v === "number" && Number.isInteger(r.v) && r.v >= 1 ? r.v : 1;
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
  const origin = typeof r.origin === "string" && r.origin.length > 0 ? r.origin : r.rev.by;
  const out: SharedWireItem = {
    id: r.id,
    v,
    rev: { n: r.rev.n, by: r.rev.by },
    origin,
    updatedAt,
    deleted,
  };
  if (!deleted) out.value = r.value;
  return out;
}

export function sanitizeIncomingWireItems(
  rawItems: unknown,
  now = Date.now(),
): { items: SharedWireItem[]; clockWrong: boolean; ignored: number } {
  const items: SharedWireItem[] = [];
  let clockWrong = false;
  let ignored = 0;
  if (!Array.isArray(rawItems)) return { items, clockWrong, ignored };
  for (const raw of rawItems) {
    const wire = normalizeIncomingWire(raw);
    if (!wire) {
      ignored++;
      continue;
    }
    if (revIsFuture(wire.rev, now)) {
      clockWrong = true;
      ignored++;
      continue;
    }
    items.push(wire);
  }
  return { items, clockWrong, ignored };
}

export function mergeIncomingWireItems(
  state: SharedState,
  senderId: string,
  rawItems: unknown,
  opts: MergeOptions,
): MergeResult {
  const now = opts.now ?? Date.now();
  const result: MergeResult = { changed: [], clockWrong: false, ignored: 0 };
  if (!Array.isArray(rawItems)) return result;
  const changed = new Set<string>();
  for (const raw of rawItems) {
    const incoming = normalizeIncomingWire(raw);
    if (!incoming) {
      result.ignored++;
      continue;
    }
    if (revIsFuture(incoming.rev, now)) {
      result.clockWrong = true;
      result.ignored++;
      continue;
    }
    const id = incoming.id;
    const existing = state.items[id];
    if (existing?.localOnly === true) {
      result.ignored++;
      continue;
    }
    const wireKnown: SharedKnown = {
      deleted: incoming.deleted,
      rev: { ...incoming.rev },
      updatedAt: incoming.updatedAt,
    };
    if (!incoming.deleted) wireKnown.value = incoming.value;
    if (!existing) {
      const item: SharedItem = {
        v: incoming.v,
        rev: { ...incoming.rev },
        origin: incoming.origin,
        updatedAt: incoming.updatedAt,
        deleted: incoming.deleted,
        localOnly: false,
        backups: [],
        known: {},
      };
      if (!incoming.deleted) item.value = incoming.value;
      setKnown(item, senderId, wireKnown);
      state.items[id] = item;
      observeRev(state, incoming.rev);
      changed.add(id);
      continue;
    }
    const prevKnown = existing.known[senderId];
    if (!prevKnown || compareSharedRev(incoming.rev, prevKnown.rev) >= 0) {
      setKnown(existing, senderId, wireKnown);
    }
    if (compareSharedRev(incoming.rev, existing.rev) > 0) {
      pushBackup(existing);
      existing.v = incoming.v;
      existing.rev = { ...incoming.rev };
      existing.origin = incoming.origin;
      existing.updatedAt = incoming.updatedAt;
      existing.deleted = incoming.deleted;
      if (incoming.deleted) delete existing.value;
      else existing.value = incoming.value;
      observeRev(state, incoming.rev);
      changed.add(id);
    }
  }
  result.changed = [...changed];
  return result;
}

export interface ReviewDecision {
  id: string;
  choice: "local" | "remote" | "local-only" | "newest";
}

export interface ReviewApplyOptions extends MergeOptions {
  defaultChoice?: ReviewDecision["choice"];
}

export function applyReviewDecisions(
  state: SharedState,
  peerId: string,
  decisions: ReviewDecision[],
  opts: ReviewApplyOptions,
): { changed: string[]; unknown: string[] } {
  const now = opts.now ?? Date.now();
  const peer = state.peers[peerId];
  if (!peer) throw new SharedItemValidationError("unknown peer", 404);
  const pending = peer.pendingReview?.items ?? [];
  const remoteById = new Map<string, SharedWireItem>();
  for (const it of pending) remoteById.set(it.id, it);
  const decisionMap = new Map<string, ReviewDecision["choice"]>();
  for (const d of decisions) {
    if (typeof d?.id !== "string" || !["local", "remote", "local-only", "newest"].includes(d.choice)) continue;
    decisionMap.set(d.id, d.choice);
  }
  // Review covers the peer's snapshot (items on both sides or only on the
  // peer) plus any explicit per-item decision. Items that exist only here
  // are not conflicts: they keep their local value and propagate after review.
  const ids = new Set<string>();
  for (const id of remoteById.keys()) {
    if (state.items[id]?.localOnly) continue;
    ids.add(id);
  }
  for (const id of decisionMap.keys()) {
    if (state.items[id]?.localOnly) continue;
    ids.add(id);
  }
  const changed = new Set<string>();
  const unknown: string[] = [];
  for (const id of ids) {
    if (!isSharedItemId(id)) {
      unknown.push(id);
      continue;
    }
    const local = state.items[id];
    if (local?.localOnly) continue;
    const remote = remoteById.get(id);
    const choice = decisionMap.get(id) ?? opts.defaultChoice ?? "newest";
    const ensure = (): SharedItem => {
      let item = state.items[id];
      if (!item) {
        item = {
          v: SHARED_ITEM_V,
          rev: nextSharedRev(state, opts.selfId, now),
          origin: opts.selfId,
          updatedAt: now,
          deleted: true,
          localOnly: false,
          backups: [],
          known: {},
        };
        state.items[id] = item;
      }
      return item;
    };
    const overwriteFrom = (wire: SharedWireItem | null, bumpLocalRev: boolean): void => {
      const existed = !!state.items[id];
      const item = ensure();
      if (existed) pushBackup(item);
      if (bumpLocalRev || !wire) {
        item.v = SHARED_ITEM_V;
        item.rev = nextSharedRev(state, opts.selfId, now);
        item.origin = opts.selfId;
        item.updatedAt = now;
        item.deleted = wire ? wire.deleted : true;
        if (item.deleted) delete item.value;
        else item.value = wire!.value;
      } else {
        item.v = wire.v;
        item.rev = { ...wire.rev };
        item.origin = wire.origin;
        item.updatedAt = wire.updatedAt;
        item.deleted = wire.deleted;
        if (item.deleted) delete item.value;
        else item.value = wire.value;
        observeRev(state, wire.rev);
      }
      item.localOnly = false;
      if (wire) {
        const known: SharedKnown = {
          deleted: wire.deleted,
          rev: { ...wire.rev },
          updatedAt: wire.updatedAt,
        };
        if (!wire.deleted) known.value = wire.value;
        setKnown(item, peerId, known);
      }
      setKnown(item, opts.selfId, knownOf(item));
      changed.add(id);
    };

    if (choice === "local-only") {
      const item = local ?? ensure();
      item.localOnly = true;
      if (!local) {
        item.deleted = true;
        delete item.value;
        item.rev = nextSharedRev(state, opts.selfId, now);
        item.origin = opts.selfId;
        item.updatedAt = now;
      }
      changed.add(id);
      continue;
    }
    if (choice === "local") {
      if (local) {
        const rev = nextSharedRev(state, opts.selfId, now);
        local.rev = rev;
        local.origin = opts.selfId;
        local.updatedAt = now;
        local.v = SHARED_ITEM_V;
        setKnown(local, opts.selfId, knownOf(local));
        changed.add(id);
      } else {
        // Not set here — the local default/unset wins as a tombstone.
        overwriteFrom(null, true);
      }
      continue;
    }
    if (choice === "remote") {
      overwriteFrom(remote ?? null, true);
      continue;
    }
    // newest: rev order is the hybrid-time order; keep the newer side.
    if (remote && (!local || compareSharedRev(remote.rev, local.rev) > 0)) {
      overwriteFrom(remote, false);
    } else if (local) {
      // Local is already newest; nothing to change.
    } else if (remote) {
      overwriteFrom(remote, false);
    }
  }
  peer.reviewed = true;
  delete peer.pendingReview;
  peer.dirty = false;
  return { changed: [...changed], unknown };
}

export function pruneKnownValues(state: SharedState, directPeerIds: Set<string>, selfId: string): void {
  for (const item of Object.values(state.items)) {
    for (const id of Object.keys(item.known)) {
      if (id !== selfId && !directPeerIds.has(id)) delete item.known[id];
    }
  }
}
