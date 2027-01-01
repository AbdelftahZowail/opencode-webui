/**
 * Shared-settings merge rules: hybrid wall-clock/Lamport revisions (newest in
 * time wins, future clocks >10 min refused), backups, tombstones, known
 * values, localOnly, unknown-item rejection and first-pairing review.
 */

import {
  MAX_SHARED_ITEM_BYTES,
  SHARED_ITEM_V,
  defaultLocalOnlyForItem,
  isEngineOfferedKind,
  isJsonValue,
  isSharedIdShape,
  isSharedItemId,
  parseEngineItemId,
  validateSharedItemValue,
  valueBytes,
} from "./contract";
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

function hasOwn<T>(obj: Record<string, T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function compareSharedRev(a: SharedRev, b: SharedRev): number {
  if (a.n !== b.n) return a.n - b.n;
  if (a.by === b.by) return 0;
  return a.by < b.by ? -1 : 1;
}

export function validSharedRev(raw: unknown): raw is SharedRev {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.n !== "number" || !Number.isFinite(r.n) || !Number.isInteger(r.n) || r.n < 0) return false;
  if (typeof r.by !== "string" || r.by.length === 0 || r.by.length > 128) return false;
  return true;
}

export function revIsFuture(rev: SharedRev, now = Date.now()): boolean {
  return rev.n > now + MAX_CLOCK_AHEAD_MS;
}

/**
 * A clock corrected backwards must not keep this machine's own future
 * revisions: rebase own revisions above the allowed future window to now and
 * recompute the clock from the remaining (acceptable) revisions.
 */
export function rebaseOwnFutureRevisions(state: SharedState, selfId: string, now = Date.now()): boolean {
  const limit = now + MAX_CLOCK_AHEAD_MS;
  const targetN = Math.max(1, Math.floor(now));
  let changed = false;
  if (state.clock > limit) changed = true;
  for (const item of Object.values(state.items)) {
    if (item.rev.by === selfId && item.rev.n > limit) {
      item.rev = { n: targetN, by: selfId };
      item.updatedAt = Math.min(item.updatedAt, Math.floor(now));
      changed = true;
    }
    const own = item.known[selfId];
    if (own && own.rev.by === selfId && own.rev.n > limit) {
      own.rev = { n: targetN, by: selfId };
      own.updatedAt = Math.min(own.updatedAt, Math.floor(now));
      changed = true;
    }
  }
  if (changed) {
    let maxSeen = 0;
    for (const item of Object.values(state.items)) {
      if (item.rev.n <= limit) maxSeen = Math.max(maxSeen, item.rev.n);
      for (const k of Object.values(item.known)) {
        if (k.rev.n <= limit) maxSeen = Math.max(maxSeen, k.rev.n);
      }
    }
    state.clock = Math.min(maxSeen, limit);
  }
  return changed;
}

export function nextSharedRev(state: SharedState, selfId: string, now = Date.now()): SharedRev {
  rebaseOwnFutureRevisions(state, selfId, now);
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

export function pushBackup(item: SharedItem): void {
  item.backups = [backupOf(item), ...item.backups].slice(0, MAX_BACKUPS);
}

function knownOf(item: Pick<SharedItem, "value" | "deleted" | "rev" | "updatedAt">): SharedKnown {
  const k: SharedKnown = { deleted: item.deleted, rev: { ...item.rev }, updatedAt: item.updatedAt };
  if (!item.deleted) k.value = item.value;
  return k;
}

export function setKnown(item: SharedItem, machineId: string, value: SharedKnown): void {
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

export function isDefaultLocalOnlyForState(state: SharedState, id: string): boolean {
  return defaultLocalOnlyForItem(id, state.localOnlyHints);
}

function restoredAfterOfValue(value: unknown): SharedRev | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = (value as Record<string, unknown>).restoredAfter;
  return validSharedRev(r) ? { n: Math.floor(r.n), by: r.by } : null;
}

interface AccountCandidate {
  deleted: boolean;
  rev: SharedRev;
  restoredAfter: SharedRev | null;
}

/** Total order for account.* merge: a tombstone beats every live item unless
 * the live item's restoredAfter is that or a newer tombstone revision. */
export function compareAccountMergeItems(a: AccountCandidate, b: AccountCandidate): number {
  if (a.deleted && b.deleted) return compareSharedRev(a.rev, b.rev);
  if (!a.deleted && !b.deleted) {
    if (a.restoredAfter && b.restoredAfter) {
      const c = compareSharedRev(a.restoredAfter, b.restoredAfter);
      if (c !== 0) return c;
    } else if (a.restoredAfter) return 1;
    else if (b.restoredAfter) return -1;
    return compareSharedRev(a.rev, b.rev);
  }
  const live = a.deleted ? b : a;
  const tomb = a.deleted ? a : b;
  const liveWins = !!live.restoredAfter && compareSharedRev(live.restoredAfter, tomb.rev) >= 0;
  const order = liveWins ? 1 : -1;
  return a.deleted ? -order : order;
}
function accountCand(item: { deleted: boolean; rev: SharedRev; value?: unknown }): AccountCandidate {
  return { deleted: item.deleted, rev: item.rev, restoredAfter: item.deleted ? null : restoredAfterOfValue(item.value) };
}

export interface MergeResult {
  changed: string[];
  clockWrong: boolean;
  unknown: string[];
  ignored: number;
}

export interface MergeOptions {
  selfId: string;
  now?: number;
}

function normalizeIncomingWire(raw: unknown): SharedWireItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isSharedIdShape(r.id)) return null;
  if (!validSharedRev(r.rev)) return null;
  const deleted = r.deleted === true;
  const v = typeof r.v === "number" && Number.isInteger(r.v) && r.v >= 1 ? r.v : 1;
  if (!deleted) {
    if (!hasOwn(r, "value") || !isJsonValue(r.value)) return null;
    if (valueBytes(r.value) > MAX_SHARED_ITEM_BYTES) return null;
    if (v === SHARED_ITEM_V && isSharedItemId(r.id) && !validateSharedItemValue(r.id, r.value)) return null;
  }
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
): { items: SharedWireItem[]; clockWrong: boolean; ignored: number; unknown: string[] } {
  const items: SharedWireItem[] = [];
  const unknown = new Set<string>();
  let clockWrong = false;
  let ignored = 0;
  if (!Array.isArray(rawItems)) return { items, clockWrong, ignored, unknown: [] };
  for (const raw of rawItems) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rawId = (raw as Record<string, unknown>).id;
      if (isSharedIdShape(rawId) && !isSharedItemId(rawId)) {
        unknown.add(rawId);
        continue;
      }
    }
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
  return { items, clockWrong, ignored, unknown: [...unknown].sort() };
}

export function mergeIncomingWireItems(
  state: SharedState,
  senderId: string,
  rawItems: unknown,
  opts: MergeOptions,
): MergeResult {
  const now = opts.now ?? Date.now();
  const result: MergeResult = { changed: [], clockWrong: false, unknown: [], ignored: 0 };
  if (!Array.isArray(rawItems)) return result;
  const changed = new Set<string>();
  const unknown = new Set<string>();
  for (const raw of rawItems) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rawId = (raw as Record<string, unknown>).id;
      if (isSharedIdShape(rawId) && !isSharedItemId(rawId)) {
        unknown.add(rawId);
        continue;
      }
    }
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
    const existing = hasOwn(state.items, id) ? state.items[id] : undefined;
    if (existing?.localOnly === true) {
      result.ignored++;
      continue;
    }
    // A default-local-only item is never created shared by a peer; the user
    // must opt in locally (or explicitly pick this item in first pairing).
    if (!existing && isDefaultLocalOnlyForState(state, id)) {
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
    // An item from a newer schema (v > 1) stays aside: never overwrite it with
    // an older-schema revision.
    if (existing.v > SHARED_ITEM_V && incoming.v <= SHARED_ITEM_V) {
      result.ignored++;
      continue;
    }
    const prevKnown = hasOwn(existing.known, senderId) ? existing.known[senderId] : undefined;
    if (!prevKnown || compareSharedRev(incoming.rev, prevKnown.rev) >= 0) {
      setKnown(existing, senderId, wireKnown);
    }
    // Two browser seeds (n = 0) never overwrite each other; a real change
    // (n > 0) or the user's pairing choice decides.
    const bothSeeded = existing.rev.n === 0 && incoming.rev.n === 0;
    const incomingWins = id.startsWith("account.")
      ? !bothSeeded && compareAccountMergeItems(accountCand(incoming), accountCand(existing)) > 0
      : !bothSeeded && compareSharedRev(incoming.rev, existing.rev) > 0;
    if (incomingWins) {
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
  result.changed = [...changed].sort();
  result.unknown = [...unknown].sort();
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
  const peer = hasOwn(state.peers, peerId) ? state.peers[peerId] : undefined;
  if (!peer) throw new SharedItemValidationError("unknown peer", 404);
  const pending = peer.pendingReview?.items ?? [];
  const remoteById = new Map<string, SharedWireItem>();
  for (const it of pending) remoteById.set(it.id, it);
  const decisionMap = new Map<string, ReviewDecision["choice"]>();
  for (const d of decisions) {
    if (typeof d?.id !== "string" || !["local", "remote", "local-only", "newest"].includes(d.choice)) continue;
    decisionMap.set(d.id, d.choice);
  }
  const ids = new Set<string>();
  for (const id of remoteById.keys()) {
    if (hasOwn(state.items, id) && state.items[id]?.localOnly) continue;
    ids.add(id);
  }
  for (const id of decisionMap.keys()) {
    if (hasOwn(state.items, id) && state.items[id]?.localOnly) continue;
    ids.add(id);
  }
  const changed = new Set<string>();
  const unknown = new Set<string>();
  for (const id of ids) {
    if (!isSharedItemId(id)) {
      unknown.add(id);
      continue;
    }
    const local = hasOwn(state.items, id) ? state.items[id] : undefined;
    if (local?.localOnly) continue;
    const remote = remoteById.get(id);
    const explicit = decisionMap.has(id);
    const defaultLocal = isDefaultLocalOnlyForState(state, id);
    // A global default choice must not switch on a default-local-only item
    // that is absent here; only an explicit per-item choice may apply it.
    if (!local && defaultLocal && !explicit) continue;
    const choice = decisionMap.get(id) ?? opts.defaultChoice ?? "newest";
    if (!local && defaultLocal && (choice === "local" || choice === "local-only")) continue;
    const ensure = (): SharedItem => {
      let item = hasOwn(state.items, id) ? state.items[id] : undefined;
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
    const overwriteFrom = (wire: SharedWireItem, bumpLocalRev: boolean): void => {
      const existed = hasOwn(state.items, id);
      const item = ensure();
      if (existed) pushBackup(item);
      if (bumpLocalRev && !wire.deleted) {
        item.v = SHARED_ITEM_V;
        item.rev = nextSharedRev(state, opts.selfId, now);
        item.origin = opts.selfId;
        item.updatedAt = now;
        item.deleted = false;
        item.value = wire.value;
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
      const known: SharedKnown = {
        deleted: wire.deleted,
        rev: { ...wire.rev },
        updatedAt: wire.updatedAt,
      };
      if (!wire.deleted) known.value = wire.value;
      setKnown(item, peerId, known);
      setKnown(item, opts.selfId, knownOf(item));
      changed.add(id);
    };
    // Absent (or deleted) here with a live value on the peer is "only there":
    // a local-only never-here marker (rev 0) keeps the peer's value off this
    // machine and is never sent or pushed, so it can never delete anything.
    const keepOnlyThere = (): void => {
      if (local) pushBackup(local);
      const item = ensure();
      item.localOnly = true;
      item.deleted = true;
      delete item.value;
      item.rev = { n: 0, by: opts.selfId };
      item.origin = opts.selfId;
      item.updatedAt = now;
      item.v = SHARED_ITEM_V;
      item.known = {};
      changed.add(id);
    };

    if (choice === "local-only") {
      const item = local ?? ensure();
      item.localOnly = true;
      if (!local) {
        item.deleted = true;
        delete item.value;
        item.rev = { n: 0, by: opts.selfId };
        item.origin = opts.selfId;
        item.updatedAt = now;
      }
      changed.add(id);
      continue;
    }
    if (id.startsWith("account.") && local && remote) {
      const remoteWins = compareAccountMergeItems(accountCand(remote), accountCand(local)) > 0;
      if (choice === "local" && remoteWins) { overwriteFrom(remote, false); continue; }
      if (choice === "remote" && !remoteWins) continue;
    }
    if (choice === "local") {
      if (id.startsWith("account.") && local && local.deleted) {
        // "Use this machine's" keeps an account tombstone (Rule A); it never
        // turns into a local-only never-here marker.
        if (local.localOnly) local.localOnly = false;
        setKnown(local, opts.selfId, knownOf(local));
        changed.add(id);
      } else if (local && !local.deleted) {
        // Choosing a seeded value in the pairing choice does not promote it:
        // it keeps the lowest revision so a later real change still wins.
        if (local.rev.n > 0) {
          const rev = nextSharedRev(state, opts.selfId, now);
          local.rev = rev;
          local.origin = opts.selfId;
          local.updatedAt = now;
          local.v = SHARED_ITEM_V;
        }
        setKnown(local, opts.selfId, knownOf(local));
        changed.add(id);
      } else if (remote && !remote.deleted) {
        keepOnlyThere();
      }
      // Nothing live here and nothing live there: no item is invented.
      continue;
    }
    if (choice === "remote") {
      if (!remote) continue;
      const ep = parseEngineItemId(id);
      const offered = ep !== null && isEngineOfferedKind(ep.kind);
      if (remote.deleted || remote.rev.n === 0 || offered) overwriteFrom(remote, false);
      else overwriteFrom(remote, true);
      continue;
    }
    const bothSeeded = !!local && local.rev.n === 0 && !!remote && remote.rev.n === 0;
    const remoteWins = !!remote && (!local || (id.startsWith("account.")
      ? compareAccountMergeItems(accountCand(remote), accountCand(local)) > 0
      : compareSharedRev(remote.rev, local.rev) > 0));
    if (!bothSeeded && remoteWins) {
      overwriteFrom(remote, false);
    }
    // Otherwise local is already newest (or absent with nothing to apply): no change.
  }
  peer.reviewed = true;
  delete peer.pendingReview;
  peer.dirty = false;
  return { changed: [...changed].sort(), unknown: [...unknown].sort() };
}

export function pruneKnownValues(state: SharedState, directPeerIds: Set<string>, selfId: string): void {
  for (const item of Object.values(state.items)) {
    for (const id of Object.keys(item.known)) {
      if (id !== selfId && !directPeerIds.has(id)) delete item.known[id];
    }
  }
}
