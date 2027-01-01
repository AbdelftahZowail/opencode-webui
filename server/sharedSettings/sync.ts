/**
 * Shared-settings sync manager: local canonical store mutations, debounced
 * push to online direct encrypted peers (including forwarding accepted remote
 * changes to other peers), full sync on link open/manual, first pairing
 * review, failure retry with capped backoff, and peer removal.
 */

import {
  MAX_CLOCK_AHEAD_MS,
  applyReviewDecisions,
  compareSharedRev,
  mergeIncomingWireItems,
  nextSharedRev,
  nonLocalOnlyWireItems,
  pruneKnownValues,
  pushBackup,
  rebaseOwnFutureRevisions,
  sanitizeIncomingWireItems,
  validSharedRev,
  wireItem,
  type ReviewDecision,
} from "./merge";
import {
  MAX_SHARED_ITEM_BYTES,
  defaultLocalOnlyForItem,
  extEnabledItemId,
  extKvItemId,
  isJsonValue,
  isOpaqueSharedItem,
  isSharedIdShape,
  isSharedItemId,
  parseExtKvItemId,
  setSharedExtensionSchemas,
  validateSharedItemValue,
  valueBytes,
} from "./contract";
import {
  loadSharedState,
  saveSharedState,
  type SharedItem,
  type SharedKnown,
  type SharedPeerRecord,
  type SharedState,
  type SharedWireItem,
} from "./store";
import type { PeerIdentity } from "../machines/index";
import { SharedItemValidationError } from "./merge";
import { createSharedSettingsRoutes } from "./routes";
import { createFileItems, type FileItemsConfig, type FileItemsManager } from "./fileItems";
import {
  createEngineSettings,
  type EngineScanOp,
  type EngineSettingsConfig,
  type EngineSettingsManager,
} from "./engineSettings";

export interface SharedPeerLinkInfo {
  known: boolean;
  online: boolean;
  encrypted: boolean;
  name: string;
}

export interface SharedDirectPeer {
  id: string;
  name: string;
  online: boolean;
  encrypted: boolean;
}

export interface SharedExtKvStore {
  declarations: () => Array<{ extId: string; keys: string[] }>;
  get: (extId: string, key: string) => unknown;
  set: (extId: string, key: string, value: unknown) => void | Promise<void>;
  del: (extId: string, key: string) => void | Promise<void>;
}

export interface SharedSettingsDeps {
  stateFile: string;
  selfId: () => string;
  selfName?: () => string;
  listDirectPeers: () => SharedDirectPeer[];
  getPeerLinkInfo: (peerId: string) => SharedPeerLinkInfo;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
  /** Local change hook for other proxy features using the same store. */
  onChange?: (detail: { keys: string[]; peerId?: string; review?: boolean }) => void;
  /** Extension manifests the proxy already knows (folder discovery). */
  extensionManifests?: () => ReadonlyArray<{ id?: unknown; settings?: unknown }>;
  /** When present, file items (step 2) are scanned and materialized. */
  fileConfig?: FileItemsConfig;
  /** When present, OpenCode config items (step 4) are scanned and patched. */
  engineConfig?: EngineSettingsConfig;
  /** When present, declared extension KV entries sync as opaque shares. */
  extKv?: SharedExtKvStore;
  /** Optional feature gate for incoming peer items (e.g. accounts need consent). */
  peerItemAllowed?: (peerId: string, itemId: string) => boolean;
}

export interface SharedPeerViewState {
  id: string;
  name: string;
  online: boolean;
  encrypted: boolean;
  reviewed: boolean;
  peerReviewed?: boolean;
  status: string;
  pendingReview?: SharedPeerRecord["pendingReview"];
}

export interface SharedReviewDecision {
  id: string;
  choice: "local" | "remote" | "local-only" | "newest";
}

export interface SharedSettingsManager {
  handleRequest: (
    req: Request,
    url: URL,
    opts: { trusted: boolean; peer?: PeerIdentity },
  ) => Promise<Response | null>;
  onPeerLink: (peerId: string) => void;
  onPeerClose: (peerId: string) => void;
  onPeerRemoved: (peerId: string) => void;
  getItem: (id: string) => SharedItem | undefined;
  listItems: () => Array<{ id: string; item: SharedItem }>;
  putItem: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem;
  deleteItem: (id: string, opts?: { localOnly?: boolean }) => SharedItem;
  setLocalOnly: (id: string, localOnly: boolean) => SharedItem;
  restoreBackup: (id: string, backupIndex: number) => SharedItem;
  useKnownValue: (id: string, peerId: string) => SharedItem;
  syncExtKvDeclaration: (extId: string) => void;
  recordExtKvChange: (extId: string, key: string) => void;
  getPeer: (peerId: string) => SharedPeerViewState | undefined;
  getLocal: <T = unknown>(key: string) => T | undefined;
  setLocal: (key: string, value: unknown) => void;
  syncNow: (peerId?: string) => Promise<{ ok: true }>;
  /** Record a local extension on/off toggle as the shared `ext.enabled.<id>` item. */
  recordExtensionEnabled: (extId: string, enabled: boolean) => void;
  registerBeforeCommit: (fn: (draft: SharedState, info: { keys: string[]; peerId?: string }) => void) => void;
  registerIncomingFilter: (fn: (senderId: string, rawItems: unknown) => unknown) => void;
}

const PUSH_DEBOUNCE_MS = 100;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function emptyPeerRecord(): SharedPeerRecord {
  return { reviewed: false, lastSyncAt: null, status: "offline", dirty: false };
}

function hasOwn<T>(obj: Record<string, T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isClockStatus(status: string): boolean {
  return status.startsWith("clock wrong on ") || status === "the clocks differ";
}

function cloneState(state: SharedState): SharedState {
  return structuredClone(state);
}

function peerErrorResponse(err: unknown): Response {
  if (err instanceof SharedItemValidationError) {
    return Response.json({ error: err.message }, { status: err.status });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/too large/i.test(msg)) {
    return Response.json({ error: "shared settings store too large" }, { status: 413 });
  }
  return Response.json({ error: "shared settings error" }, { status: 500 });
}

export function createSharedSettings(deps: SharedSettingsDeps): SharedSettingsManager {
  function refreshExtensionSchemas(): void {
    if (!deps.extensionManifests) return;
    try {
      setSharedExtensionSchemas(deps.extensionManifests());
    } catch {
      /* keep the previous manifest knowledge */
    }
  }
  refreshExtensionSchemas();
  let state: SharedState = loadSharedState(deps.stateFile);
  {
    const draft = cloneState(state);
    if (rebaseOwnFutureRevisions(draft, deps.selfId(), Date.now())) {
      try {
        saveSharedState(deps.stateFile, draft);
        state = draft;
      } catch {
        /* keep loaded state; next local write rebases and retries */
      }
    }
  }
  const pendingPushByPeer = new Map<string, Set<string>>();
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  const pushChains = new Map<string, Promise<void>>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryAttempts = new Map<string, number>();
  const dirtyIds = new Map<string, Set<string>>();
  const inFlightSync = new Map<string, Promise<boolean>>();
  const peerEpochs = new Map<string, number>();
  let disposed = false;
  let fileItems: FileItemsManager | null = null;
  let engineItems: EngineSettingsManager | null = null;
  const beforeCommitFns: Array<(draft: SharedState, info: { keys: string[]; peerId?: string }) => void> = [];
  const incomingFilterFns: Array<(senderId: string, rawItems: unknown) => unknown> = [];
  function runBeforeCommit(draft: SharedState, info: { keys: string[]; peerId?: string }): void {
    for (const fn of beforeCommitFns) { try { fn(draft, info); } catch { /* keep store healthy */ } }
  }
  function filterIncoming(senderId: string, rawItems: unknown): unknown {
    let out = rawItems;
    for (const fn of incomingFilterFns) { try { out = fn(senderId, out) ?? out; } catch { /* keep raw items */ } }
    return out;
  }

  /** Apply a state change to a draft, save it, and only then replace memory. */
  function commit<T>(mutator: (draft: SharedState) => T): T {
    const draft = cloneState(state);
    const result = mutator(draft);
    saveSharedState(deps.stateFile, draft);
    state = draft;
    return result;
  }

  function peerEpoch(peerId: string): number {
    return peerEpochs.get(peerId) ?? 0;
  }

  function isStalePeer(peerId: string, epoch: number): boolean {
    return peerEpoch(peerId) !== epoch || !hasOwn(state.peers, peerId);
  }

  function emitChanged(keys: string[], peerId?: string, review?: boolean): void {
    if (keys.length > 0 && fileItems) fileItems.onItemsChanged(keys, peerId);
    if (keys.length > 0 && engineItems) engineItems.onItemsChanged(keys, peerId);
    if (keys.length > 0) applyExtKvItems(keys);
    const data: Record<string, unknown> = { keys };
    if (peerId) data.peerId = peerId;
    if (review !== undefined) data.review = review;
    deps.emitEvent({ type: "webui.sharedSettings.changed", data });
    try {
      deps.onChange?.({ keys, ...(peerId ? { peerId } : {}), ...(review !== undefined ? { review } : {}) });
    } catch {
      /* other features must never disturb the store */
    }
  }

  function peerName(peerId: string): string {
    const info = deps.getPeerLinkInfo(peerId);
    return info.name || peerId;
  }

  function selfName(): string {
    return deps.selfName?.() || deps.selfId();
  }

  function ensurePeerRecordDraft(draft: SharedState, peerId: string): SharedPeerRecord {
    let rec = hasOwn(draft.peers, peerId) ? draft.peers[peerId] : undefined;
    if (!rec) {
      rec = emptyPeerRecord();
      draft.peers[peerId] = rec;
    }
    return rec;
  }

  function prunePeersIn(draft: SharedState, directIds: Set<string>): boolean {
    let changed = false;
    for (const id of Object.keys(draft.peers)) {
      if (!directIds.has(id)) {
        delete draft.peers[id];
        changed = true;
      }
    }
    const before = JSON.stringify(draft.items);
    pruneKnownValues(draft, directIds, deps.selfId());
    if (JSON.stringify(draft.items) !== before) changed = true;
    for (const id of [...dirtyIds.keys()]) if (!directIds.has(id)) dirtyIds.delete(id);
    for (const id of [...pendingPushByPeer.keys()]) if (!directIds.has(id)) pendingPushByPeer.delete(id);
    return changed;
  }

  function sameStored(
    a: { deleted: boolean; value?: unknown } | undefined,
    b: { deleted: boolean; value?: unknown } | undefined,
  ): boolean {
    return !!a && !!b && !a.deleted && !b.deleted && deepEqual(a.value, b.value);
  }

  function opaqueWireItem(wire: SharedWireItem, local: SharedItem | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: wire.id,
      v: wire.v,
      rev: { ...wire.rev },
      origin: wire.origin,
      updatedAt: wire.updatedAt,
      deleted: wire.deleted,
      opaque: true,
      valueSet: !wire.deleted,
      valueSame: sameStored(wire, local),
    };
    return out;
  }

  function browserPendingReview(pr: SharedPeerRecord["pendingReview"]): SharedPeerRecord["pendingReview"] {
    if (!pr) return undefined;
    return {
      items: pr.items.map((wire) =>
        isOpaqueSharedItem(wire.id)
          ? (opaqueWireItem(wire, hasOwn(state.items, wire.id) ? state.items[wire.id] : undefined) as unknown as SharedWireItem)
          : wire,
      ),
      receivedAt: pr.receivedAt,
    };
  }

  function itemView(item: SharedItem, id?: string, pendingFrom?: string): Record<string, unknown> {
    const opaque = !!id && isOpaqueSharedItem(id);
    const out: Record<string, unknown> = {
      ...(opaque ? {} : { value: item.deleted ? undefined : item.value }),
      deleted: item.deleted,
      rev: { ...item.rev },
      origin: item.origin,
      updatedAt: item.updatedAt,
      localOnly: item.localOnly,
      backups: item.backups.map((b) => ({
        ...(opaque ? { opaque: true, valueSet: !b.deleted, valueSame: sameStored(b, item) } : b.deleted ? {} : { value: b.value }),
        deleted: b.deleted,
        origin: b.origin,
        rev: { ...b.rev },
        updatedAt: b.updatedAt,
      })),
      known: Object.fromEntries(
        Object.entries(item.known).map(([id, k]) => [
          id,
          {
            ...(opaque ? { opaque: true, valueSet: !k.deleted, valueSame: sameStored(k, item) } : k.deleted ? {} : { value: k.value }),
            deleted: k.deleted,
            rev: { ...k.rev },
            updatedAt: k.updatedAt,
          },
        ]),
      ),
      v: item.v,
    };
    if (opaque) {
      out.opaque = true;
      out.valueSet = !item.deleted;
    }
    if (pendingFrom) out.pendingFrom = pendingFrom;
    return out;
  }

  function getItemsPayload(): Record<string, Record<string, unknown>> {
    const pendingByItem = new Map<string, string>();
    for (const [peerId, rec] of Object.entries(state.peers)) {
      if (rec.reviewed) continue;
      for (const wire of rec.pendingReview?.items ?? []) {
        if (!pendingByItem.has(wire.id)) pendingByItem.set(wire.id, peerId);
      }
    }
    const out: Record<string, Record<string, unknown>> = {};
    for (const [id, item] of Object.entries(state.items)) {
      out[id] = itemView(item, id, pendingByItem.get(id));
    }
    return out;
  }

  function peerStatus(info: { online: boolean; encrypted: boolean }, rec?: SharedPeerRecord): string {
    if (rec?.status && isClockStatus(rec.status) && info.online && info.encrypted) return rec.status;
    if (!info.online) return "offline";
    if (!info.encrypted) return "unencrypted";
    if (rec?.status === "unsupported") return "unsupported";
    if (rec?.pendingReview && !rec.reviewed) return "needs review";
    if (rec?.status && isClockStatus(rec.status)) return rec.status;
    return "ok";
  }

  function getSnapshotPayload(): Record<string, unknown> {
    const direct = deps.listDirectPeers();
    const directIds = new Set(direct.map((p) => p.id));
    const removed: string[] = [];
    for (const id of Object.keys(state.peers)) if (!directIds.has(id)) removed.push(id);
    if (
      removed.length > 0 ||
      Object.values(state.items).some((item) =>
        Object.keys(item.known).some((id) => id !== deps.selfId() && !directIds.has(id)),
      )
    ) {
      commit((draft) => {
        prunePeersIn(draft, directIds);
      });
      for (const id of removed) peerEpochs.set(id, peerEpoch(id) + 1);
    }
    const self = deps.selfId();
    const peers = direct.map((p) => {
      const rec = state.peers[p.id];
      const onlineEncrypted = p.online ? p.encrypted : (rec?.encrypted ?? false);
      const info = { online: p.online, encrypted: p.online ? p.encrypted : onlineEncrypted };
      const out: Record<string, unknown> = {
        id: p.id,
        name: p.name,
        encrypted: onlineEncrypted,
        online: p.online,
        reviewed: rec?.reviewed === true,
        status: peerStatus(info, rec),
        lastSyncAt: rec?.lastSyncAt ?? null,
      };
      if (rec?.pendingReview && !rec.reviewed) out.pendingReview = browserPendingReview(rec.pendingReview);
      return out;
    });
    return {
      selfId: self,
      items: getItemsPayload(),
      peers,
      ...(state.notice ? { notice: state.notice } : {}),
      ...(fileItems ? { files: fileItems.getStatusPayload() } : {}),
      ...(engineItems ? { engine: engineItems.getStatusPayload() } : {}),
    };
  }

  // ---- peer clock diagnosis -------------------------------------------------

  function observeClockSample(draft: SharedState, senderId: string, rawItems: unknown, now: number): void {
    if (!Array.isArray(rawItems)) return;
    let maxN = 0;
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rev = (raw as Record<string, unknown>).rev;
      if (!validSharedRev(rev)) continue;
      if (rev.n > maxN) maxN = rev.n;
    }
    if (maxN <= 0) return;
    const rec = ensurePeerRecordDraft(draft, senderId);
    rec.clockSample = { n: maxN, at: now };
  }

  function clockStatusFor(
    draft: SharedState,
    senderId: string,
    senderName: string,
    now: number,
  ): string {
    const selfId = deps.selfId();
    let third: { n: number; updatedAt: number } | null = null;
    const consider = (by: string, n: number, updatedAt: number): void => {
      if (!by || by === selfId || by === senderId || n <= 0) return;
      if (!third || updatedAt > third.updatedAt || (updatedAt === third.updatedAt && n > third.n)) {
        third = { n, updatedAt };
      }
    };
    for (const item of Object.values(draft.items)) {
      consider(item.rev.by, item.rev.n, item.updatedAt);
      for (const [by, known] of Object.entries(item.known)) {
        consider(by, known.rev.n, known.updatedAt);
      }
    }
    for (const [by, rec] of Object.entries(draft.peers)) {
      if (by === selfId || by === senderId) continue;
      if (rec.clockSample) consider(by, rec.clockSample.n, rec.clockSample.at);
    }
    if (!third) return "the clocks differ";
    const t: { n: number; updatedAt: number } = third;
    return t.n > now + MAX_CLOCK_AHEAD_MS
      ? `clock wrong on ${selfName()}`
      : `clock wrong on ${senderName}`;
  }

  // ---- local mutations ------------------------------------------------------

  function nextLocalRev(draft: SharedState) {
    return nextSharedRev(draft, deps.selfId(), Date.now());
  }

  function localKnownOf(item: SharedItem): SharedKnown {
    const k: SharedKnown = { deleted: item.deleted, rev: { ...item.rev }, updatedAt: item.updatedAt };
    if (!item.deleted) k.value = item.value;
    return k;
  }

  function validateLocalValue(id: string, value: unknown): void {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    if (!isJsonValue(value)) throw new SharedItemValidationError("value must be JSON", 400);
    if (valueBytes(value) > MAX_SHARED_ITEM_BYTES) throw new SharedItemValidationError("item value too large", 413);
    if (!validateSharedItemValue(id, value)) throw new SharedItemValidationError("invalid value for " + id, 400);
  }

  function putItem(id: string, value: unknown, opts: { localOnly?: boolean } = {}): SharedItem {
    validateLocalValue(id, value);
    const item = commit((draft) => {
      const existing = hasOwn(draft.items, id) ? draft.items[id] : undefined;
      const rev = nextLocalRev(draft);
      const now = Date.now();
      const self = deps.selfId();
      let next: SharedItem;
      if (existing) {
        pushBackup(existing);
        next = existing;
        next.v = 1;
        next.rev = rev;
        next.origin = self;
        next.updatedAt = now;
        next.deleted = false;
        next.value = value;
        if (typeof opts.localOnly === "boolean") next.localOnly = opts.localOnly;
      } else {
        next = {
          v: 1,
          rev,
          origin: self,
          updatedAt: now,
          value,
          deleted: false,
          localOnly:
            typeof opts.localOnly === "boolean"
              ? opts.localOnly
              : defaultLocalOnlyForItem(id, draft.localOnlyHints),
          backups: [],
          known: {},
        };
        draft.items[id] = next;
      }
      next.known[self] = localKnownOf(next);
      return next;
    });
    emitChanged([id]);
    if (!item.localOnly) schedulePush([id]);
    return item;
  }

  function deleteItem(id: string, opts: { localOnly?: boolean } = {}): SharedItem {
    if (!isSharedIdShape(id)) throw new SharedItemValidationError("invalid shared setting id", 400);
    if (!isSharedItemId(id)) {
      const existing = hasOwn(state.items, id) ? state.items[id] : undefined;
      if (!existing) throw new SharedItemValidationError("unknown shared setting id", 400);
      const removed = commit((draft) => {
        delete draft.items[id];
        return { ...existing, deleted: true, value: undefined };
      });
      emitChanged([id]);
      return removed;
    }
    const item = commit((draft) => {
      const existing = hasOwn(draft.items, id) ? draft.items[id] : undefined;
      const rev = nextLocalRev(draft);
      const now = Date.now();
      const self = deps.selfId();
      let next: SharedItem;
      if (existing) {
        pushBackup(existing);
        next = existing;
        next.v = 1;
        next.rev = rev;
        next.origin = self;
        next.updatedAt = now;
        next.deleted = true;
        delete next.value;
        if (typeof opts.localOnly === "boolean") next.localOnly = opts.localOnly;
      } else {
        next = {
          v: 1,
          rev,
          origin: self,
          updatedAt: now,
          deleted: true,
          localOnly:
            typeof opts.localOnly === "boolean"
              ? opts.localOnly
              : defaultLocalOnlyForItem(id, draft.localOnlyHints),
          backups: [],
          known: {},
        };
        draft.items[id] = next;
      }
      next.known[self] = localKnownOf(next);
      return next;
    });
    emitChanged([id]);
    if (!item.localOnly) schedulePush([id]);
    return item;
  }

  function setLocalOnly(id: string, localOnly: boolean): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    const existing = hasOwn(state.items, id) ? state.items[id] : undefined;
    if (!existing) {
      if (!localOnly) {
        return {
          v: 1,
          rev: { n: Math.max(1, Math.floor(state.clock)), by: deps.selfId() },
          origin: deps.selfId(),
          updatedAt: Date.now(),
          deleted: true,
          localOnly: false,
          backups: [],
          known: {},
        };
      }
      const created = commit((draft) => {
        const item: SharedItem = {
          v: 1,
          rev: nextLocalRev(draft),
          origin: deps.selfId(),
          updatedAt: Date.now(),
          deleted: true,
          localOnly: true,
          backups: [],
          known: {},
        };
        draft.items[id] = item;
        return item;
      });
      emitChanged([id]);
      return created;
    }
    if (existing.localOnly === localOnly) return existing;
    const result = commit((draft) => {
      const item = draft.items[id]!;
      // Sharing a deleted item again (including a never-here marker) is not a
      // new deletion: drop the local entry and let the peers' values arrive.
      if (!localOnly && item.deleted) {
        delete draft.items[id];
        return { item: { ...item, localOnly: false }, removed: true };
      }
      item.localOnly = localOnly;
      if (!localOnly) {
        const rev = nextLocalRev(draft);
        const now = Date.now();
        item.v = 1;
        item.rev = rev;
        item.origin = deps.selfId();
        item.updatedAt = now;
        item.known[deps.selfId()] = localKnownOf(item);
      }
      return { item, removed: false };
    });
    emitChanged([id]);
    if (!localOnly) {
      if (result.removed) void syncNow();
      else schedulePush([id]);
    }
    return result.item;
  }

  function applyEngineScanOps(ops: EngineScanOp[]): { errors: Record<string, string> } {
    const errors: Record<string, string> = {};
    const valid: EngineScanOp[] = [];
    for (const op of ops) {
      try {
        if (!isSharedItemId(op.id)) throw new SharedItemValidationError("unknown shared setting id", 400);
        if (op.action === "put") validateLocalValue(op.id, op.value);
        valid.push(op);
      } catch (err) {
        errors[op.id] = err instanceof Error ? err.message : String(err);
      }
    }
    if (valid.length === 0) return { errors };
    const result = commit((draft) => {
      const changed = new Set<string>();
      const shared = new Set<string>();
      const self = deps.selfId();
      for (const op of valid) {
        const id = op.id;
        if (op.action === "put") {
          const existing = hasOwn(draft.items, id) ? draft.items[id] : undefined;
          const rev = nextLocalRev(draft);
          const now = Date.now();
          let next: SharedItem;
          if (existing) {
            pushBackup(existing);
            next = existing;
            next.v = 1;
            next.rev = rev;
            next.origin = self;
            next.updatedAt = now;
            next.deleted = false;
            next.value = op.value;
            if (typeof op.localOnly === "boolean") next.localOnly = op.localOnly;
          } else {
            next = {
              v: 1,
              rev,
              origin: self,
              updatedAt: now,
              value: op.value,
              deleted: false,
              localOnly: typeof op.localOnly === "boolean"
                ? op.localOnly
                : defaultLocalOnlyForItem(id, draft.localOnlyHints),
              backups: [],
              known: {},
            };
            draft.items[id] = next;
          }
          next.known[self] = localKnownOf(next);
          changed.add(id);
          if (!next.localOnly) shared.add(id);
        } else {
          const existing = hasOwn(draft.items, id) ? draft.items[id] : undefined;
          if (!existing || existing.localOnly === (op.localOnly === true)) continue;
          existing.localOnly = op.localOnly === true;
          changed.add(id);
          if (!existing.deleted && !existing.localOnly) {
            const rev = nextLocalRev(draft);
            existing.v = 1;
            existing.rev = rev;
            existing.origin = self;
            existing.updatedAt = Date.now();
            existing.known[self] = localKnownOf(existing);
            shared.add(id);
          }
        }
      }
      return { changed: [...changed].sort(), shared: [...shared].sort() };
    });
    if (result.changed.length > 0) {
      emitChanged(result.changed);
      if (result.shared.length > 0) schedulePush(result.shared);
    }
    return { errors };
  }

  function useKnownValue(id: string, peerId: string): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    const existing = hasOwn(state.items, id) ? state.items[id] : undefined;
    if (!existing) throw new SharedItemValidationError("unknown shared setting item", 404);
    const known = hasOwn(existing.known, peerId) ? existing.known[peerId] : undefined;
    if (!known) throw new SharedItemValidationError("no known value from that machine", 404);
    if (known.deleted) return deleteItem(id);
    if (!Object.prototype.hasOwnProperty.call(known, "value") || known.value === undefined) {
      throw new SharedItemValidationError("no value from that machine", 404);
    }
    return putItem(id, known.value);
  }

  function restoreBackup(id: string, backupIndex: number): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    const item = commit((draft) => {
      const existing = hasOwn(draft.items, id) ? draft.items[id] : undefined;
      if (!existing) throw new SharedItemValidationError("unknown shared setting item", 404);
      if (!Number.isInteger(backupIndex) || backupIndex < 0 || backupIndex >= existing.backups.length) {
        throw new SharedItemValidationError("invalid backup index", 400);
      }
      const backup = existing.backups[backupIndex]!;
      const rev = nextLocalRev(draft);
      const now = Date.now();
      pushBackup(existing);
      existing.v = 1;
      existing.rev = rev;
      existing.origin = deps.selfId();
      existing.updatedAt = now;
      existing.deleted = backup.deleted;
      if (backup.deleted) delete existing.value;
      else existing.value = backup.value;
      existing.known[deps.selfId()] = localKnownOf(existing);
      return existing;
    });
    emitChanged([id]);
    if (!item.localOnly) schedulePush([id]);
    return item;
  }

  function seed(
    items: Record<string, unknown>,
    localOnlyHints: string[] = [],
  ): { items: Record<string, Record<string, unknown>>; created: string[] } {
    const knownHints = new Set(state.localOnlyHints);
    const newHints = localOnlyHints.filter((raw) => typeof raw === "string" && isSharedItemId(raw) && !knownHints.has(raw));
    if (newHints.length > 0) {
      commit((draft) => {
        const hintSet = new Set(draft.localOnlyHints);
        for (const raw of newHints) hintSet.add(raw);
        draft.localOnlyHints = [...hintSet].sort();
      });
    }
    // A value seeded from a browser is not a user change: it gets the lowest
    // revision (n = 0), so any real value from any machine wins whenever it
    // arrives, and two seeds never overwrite each other.
    const result = commit((draft) => {
      const created: string[] = [];
      const shared: string[] = [];
      for (const [id, value] of Object.entries(items)) {
        if (!isSharedItemId(id)) continue;
        if (hasOwn(draft.items, id)) continue;
        if (!isJsonValue(value) || valueBytes(value) > MAX_SHARED_ITEM_BYTES) continue;
        if (!validateSharedItemValue(id, value)) continue;
        const now = Date.now();
        const localOnly = defaultLocalOnlyForItem(id, draft.localOnlyHints);
        const item: SharedItem = {
          v: 1,
          rev: { n: 0, by: deps.selfId() },
          origin: deps.selfId(),
          updatedAt: now,
          deleted: false,
          value,
          localOnly,
          backups: [],
          known: {},
        };
        item.known[deps.selfId()] = localKnownOf(item);
        draft.items[id] = item;
        created.push(id);
        if (!localOnly) shared.push(id);
      }
      return { created, shared };
    });
    if (result.created.length > 0) {
      emitChanged(result.created);
      if (result.shared.length > 0) schedulePush(result.shared);
    }
    return { items: getItemsPayload(), created: result.created };
  }

  async function review(peerId: string, rawDecisions: unknown, rawDefaultChoice?: unknown): Promise<{ ok: true; unknown: string[] }> {
    if (typeof peerId !== "string" || !hasOwn(state.peers, peerId)) {
      throw new SharedItemValidationError("unknown peer", 404);
    }
    // Ask the peer again so a change arriving while the choice was pending is
    // reflected in pendingReview before applying anything.
    await syncPeerFull(peerId).catch(() => false);
    if (!hasOwn(state.peers, peerId)) throw new SharedItemValidationError("unknown peer", 404);
    const decisions: ReviewDecision[] = [];
    const defaultChoice =
      rawDefaultChoice === "local" ||
      rawDefaultChoice === "remote" ||
      rawDefaultChoice === "local-only" ||
      rawDefaultChoice === "newest"
        ? rawDefaultChoice
        : undefined;
    if (Array.isArray(rawDecisions)) {
      for (const d of rawDecisions) {
        if (!d || typeof d !== "object") continue;
        const r = d as Record<string, unknown>;
        if (typeof r.id !== "string") continue;
        const choice = r.choice;
        if (choice !== "local" && choice !== "remote" && choice !== "local-only" && choice !== "newest") continue;
        decisions.push({ id: r.id, choice });
      }
    }
    const result = commit((draft) => {
      const applied = applyReviewDecisions(draft, peerId, decisions, {
        selfId: deps.selfId(),
        ...(defaultChoice ? { defaultChoice } : {}),
      });
      runBeforeCommit(draft, { keys: applied.changed, peerId });
      return applied;
    });
    emitChanged(result.changed, peerId, true);
    if (result.changed.length > 0) schedulePush(result.changed);
    fileItems?.retryPending();
    engineItems?.refresh();
    void syncPeerFull(peerId);
    return { ok: true, unknown: result.unknown };
  }

  // ---- peer exchange --------------------------------------------------------

  function sendSnapshot(peerId: string, rec: SharedPeerRecord): { v: 1; items: SharedWireItem[]; reviewed: boolean } {
    const items = nonLocalOnlyWireItems(state).filter((w) => deps.peerItemAllowed?.(peerId, w.id) ?? true);
    return { v: 1, items, reviewed: rec.reviewed };
  }

  function snapshotsIdenticalDraft(draft: SharedState, remoteItems: SharedWireItem[], peerId: string): boolean {
    // First-pairing review is skipped only for truly equal sets (both ways),
    // and file items are never approved on the user's behalf.
    if (fileItems?.hasLocalUnits()) return false;
    const localShared = new Map<string, SharedWireItem>();
    for (const w of nonLocalOnlyWireItems(draft)) {
      if (!(deps.peerItemAllowed?.(peerId, w.id) ?? true)) continue;
      localShared.set(w.id, w);
    }
    const remoteIds = new Set<string>();
    for (const remote of remoteItems) {
      if (hasOwn(draft.items, remote.id) && draft.items[remote.id]?.localOnly === true) continue;
      if (isFileItemId(remote.id)) return false;
      remoteIds.add(remote.id);
      const local = localShared.get(remote.id);
      if (!local) return false;
      if (local.deleted !== remote.deleted) return false;
      if (!local.deleted && !deepEqual(local.value, remote.value)) return false;
    }
    for (const id of localShared.keys()) if (!remoteIds.has(id)) return false;
    return true;
  }

  function isFileItemId(id: string): boolean {
    return id.startsWith("extfile.") || id.startsWith("ext.enabled.");
  }

  function refreshPendingReview(rec: SharedPeerRecord, items: SharedWireItem[], now: number): void {
    const map = new Map<string, SharedWireItem>();
    for (const item of rec.pendingReview?.items ?? []) map.set(item.id, item);
    for (const item of items) {
      const prev = map.get(item.id);
      if (!prev || compareSharedRev(item.rev, prev.rev) >= 0) map.set(item.id, item);
    }
    rec.pendingReview = {
      items: [...map.values()].sort((a, b) => a.id.localeCompare(b.id)),
      receivedAt: now,
    };
  }

  function allowedPeerItems(senderId: string, rawItems: unknown): unknown {
    let out = rawItems;
    if (Array.isArray(rawItems) && deps.peerItemAllowed) {
      out = rawItems.filter((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return true;
        const id = (raw as Record<string, unknown>).id;
        return typeof id !== "string" || deps.peerItemAllowed!(senderId, id);
      });
    }
    return filterIncoming(senderId, out);
  }

  function receiveSnapshot(
    senderId: string,
    senderName: string,
    rawItems: unknown,
    now = Date.now(),
    remoteReviewed = false,
  ): { changed: string[]; reviewed: boolean; unknown: string[]; clockWrong: boolean } {
    rawItems = allowedPeerItems(senderId, rawItems);
    const sanitized = sanitizeIncomingWireItems(rawItems, now);
    let clockWrong = sanitized.clockWrong;
    const result = commit((draft) => {
      const rec = ensurePeerRecordDraft(draft, senderId);
      // The peer's own first choice about this machine, as stated in its snapshot.
      rec.peerReviewed = remoteReviewed === true;
      observeClockSample(draft, senderId, rawItems, now);
      let changed: string[] = [];
      let reviewed = rec.reviewed;
      if (!rec.reviewed) {
        rec.pendingReview = { items: sanitized.items, receivedAt: now };
        if (!clockWrong && snapshotsIdenticalDraft(draft, sanitized.items, senderId)) {
          rec.reviewed = true;
          delete rec.pendingReview;
          const merged = mergeIncomingWireItems(draft, senderId, sanitized.items, {
            selfId: deps.selfId(),
            now,
          });
          runBeforeCommit(draft, { keys: merged.changed, peerId: senderId });
          if (merged.clockWrong) clockWrong = true;
          changed = merged.changed;
          rec.status = clockWrong ? clockStatusFor(draft, senderId, senderName, now) : "ok";
          rec.lastSyncAt = now;
          rec.dirty = false;
          reviewed = true;
        } else {
          rec.status = clockWrong ? clockStatusFor(draft, senderId, senderName, now) : "needs review";
          rec.lastSyncAt = now;
          reviewed = false;
        }
      } else {
        const merged = mergeIncomingWireItems(draft, senderId, sanitized.items, {
          selfId: deps.selfId(),
          now,
        });
        runBeforeCommit(draft, { keys: merged.changed, peerId: senderId });
        if (merged.clockWrong) clockWrong = true;
        changed = merged.changed;
        rec.status = clockWrong ? clockStatusFor(draft, senderId, senderName, now) : "ok";
        rec.lastSyncAt = now;
      }
      return { changed, reviewed, unknown: sanitized.unknown, clockWrong };
    });
    if (result.changed.length > 0) schedulePush(result.changed, senderId);
    if (result.changed.length > 0 || result.clockWrong || !result.reviewed) {
      emitChanged(result.changed, senderId, !result.reviewed ? true : undefined);
    }
    if (result.reviewed) fileItems?.retryPending();
    return result;
  }

  async function doSyncPeerFull(peerId: string): Promise<boolean> {
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return false;
    const epoch = peerEpoch(peerId);
    if (!hasOwn(state.peers, peerId)) {
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        if (info.online) rec.encrypted = info.encrypted;
      });
    }
    if (!info.online) {
      if (!isStalePeer(peerId, epoch)) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, peerId);
          rec.status = "offline";
        });
      }
      return false;
    }
    if (!info.encrypted) {
      if (!isStalePeer(peerId, epoch)) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, peerId);
          rec.status = "unencrypted";
          rec.encrypted = false;
        });
        emitChanged([], peerId);
      }
      return false;
    }
    const recForSnapshot = state.peers[peerId]!;
    let res: Response;
    try {
      res = await deps.peerRequest(
        peerId,
        "POST",
        "/api/webui/shared-settings/peer/sync",
        JSON.stringify(sendSnapshot(peerId, recForSnapshot)),
      );
    } catch {
      if (isStalePeer(peerId, epoch)) return false;
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        rec.dirty = true;
        rec.encrypted = true;
      });
      emitChanged([], peerId);
      scheduleRetry(peerId);
      return false;
    }
    if (isStalePeer(peerId, epoch)) return false;
    if (res.status === 404 || res.status === 426 || res.status === 501) {
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        rec.status = "unsupported";
        rec.dirty = false;
        rec.encrypted = true;
      });
      emitChanged([], peerId);
      return false;
    }
    if (!res.ok) {
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        if (res.status === 403) {
          rec.status = "unencrypted";
          rec.encrypted = false;
        } else {
          rec.dirty = true;
          rec.encrypted = true;
        }
      });
      emitChanged([], peerId);
      if (res.status !== 403) scheduleRetry(peerId);
      return false;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      if (isStalePeer(peerId, epoch)) return false;
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        rec.dirty = true;
      });
      scheduleRetry(peerId);
      return false;
    }
    if (isStalePeer(peerId, epoch)) return false;
    const reply = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    if (!reply || typeof reply.v !== "number" || reply.v !== 1) {
      if (reply && typeof reply.v === "number" && reply.v > 1 && !isStalePeer(peerId, epoch)) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, peerId);
          rec.status = "unsupported";
          rec.dirty = false;
          rec.encrypted = true;
        });
        emitChanged([], peerId);
      }
      return false;
    }
    const name = info.name || peerId;
    receiveSnapshot(peerId, name, reply.items, Date.now(), reply.reviewed === true);
    if (isStalePeer(peerId, epoch)) return false;
    commit((draft) => {
      const after = ensurePeerRecordDraft(draft, peerId);
      after.encrypted = true;
      if (after.status && isClockStatus(after.status)) {
        /* keep clock status */
      } else if (after.reviewed) {
        after.status = "ok";
        after.dirty = false;
        after.lastSyncAt = Date.now();
      } else {
        after.status = "needs review";
      }
    });
    dirtyIds.delete(peerId);
    clearRetry(peerId);
    emitChanged([], peerId);
    if (state.peers[peerId]?.reviewed) fileItems?.retryPending();
    engineItems?.refresh();
    return true;
  }

  function syncPeerFull(peerId: string): Promise<boolean> {
    const existing = inFlightSync.get(peerId);
    if (existing) return existing;
    const p = doSyncPeerFull(peerId).finally(() => {
      if (inFlightSync.get(peerId) === p) inFlightSync.delete(peerId);
    });
    inFlightSync.set(peerId, p);
    return p;
  }

  function handlePeerSync(senderId: string, body: unknown): Response {
    try {
      if (!body || typeof body !== "object") return Response.json({ error: "invalid body" }, { status: 400 });
      const b = body as Record<string, unknown>;
      if (typeof b.v === "number" && b.v > 1) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, senderId);
          rec.status = "unsupported";
          rec.dirty = false;
        });
        emitChanged([], senderId);
        return Response.json({ error: "sync protocol" }, { status: 426 });
      }
      if (b.v !== 1) return Response.json({ error: "invalid protocol version" }, { status: 400 });
      if (!Array.isArray(b.items)) return Response.json({ error: "items array required" }, { status: 400 });
      const senderName = peerName(senderId);
      const result = receiveSnapshot(senderId, senderName, b.items, Date.now(), b.reviewed === true);
      const rec = state.peers[senderId];
      if (!rec) return Response.json({ error: "unknown peer" }, { status: 404 });
      engineItems?.refresh();
      const snapshot = sendSnapshot(senderId, rec);
      return Response.json({
        ...snapshot,
        unknown: result.unknown,
        ...(result.unknown.length > 0 ? { message: "unknown here" } : {}),
      });
    } catch (err) {
      return peerErrorResponse(err);
    }
  }

  function handlePeerItems(senderId: string, body: unknown): Response {
    try {
      if (!body || typeof body !== "object") return Response.json({ error: "invalid body" }, { status: 400 });
      const b = body as Record<string, unknown>;
      if (typeof b.v === "number" && b.v > 1) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, senderId);
          rec.status = "unsupported";
          rec.dirty = false;
        });
        emitChanged([], senderId);
        return Response.json({ error: "sync protocol" }, { status: 426 });
      }
      if (b.v !== 1) return Response.json({ error: "invalid protocol version" }, { status: 400 });
      if (!Array.isArray(b.items)) return Response.json({ error: "items array required" }, { status: 400 });
      const items = allowedPeerItems(senderId, b.items);
      const rec0 = hasOwn(state.peers, senderId) ? state.peers[senderId] : undefined;
      if (!rec0 || !rec0.reviewed) {
        const sanitized = sanitizeIncomingWireItems(items, Date.now());
        if (rec0) {
          commit((draft) => {
            const rec = ensurePeerRecordDraft(draft, senderId);
            observeClockSample(draft, senderId, items, Date.now());
            refreshPendingReview(rec, sanitized.items, Date.now());
            rec.lastSyncAt = Date.now();
            if (sanitized.clockWrong) {
              rec.status = clockStatusFor(draft, senderId, peerName(senderId), Date.now());
            }
          });
          emitChanged([], senderId, true);
        }
        return Response.json({
          ok: true,
          unknown: sanitized.unknown,
          ...(sanitized.unknown.length > 0 ? { message: "unknown here" } : {}),
        });
      }
      const senderName = peerName(senderId);
      const result = commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, senderId);
        observeClockSample(draft, senderId, items, Date.now());
        const merged = mergeIncomingWireItems(draft, senderId, items, {
          selfId: deps.selfId(),
          now: Date.now(),
        });
        runBeforeCommit(draft, { keys: merged.changed, peerId: senderId });
        if (merged.clockWrong) {
          rec.status = clockStatusFor(draft, senderId, senderName, Date.now());
        } else if (!isClockStatus(rec.status)) {
          rec.status = "ok";
        }
        rec.lastSyncAt = Date.now();
        return merged;
      });
      if (result.changed.length > 0) schedulePush(result.changed, senderId);
      if (result.changed.length > 0 || result.clockWrong) emitChanged(result.changed, senderId);
      engineItems?.refresh();
      return Response.json({
        ok: true,
        unknown: result.unknown,
        ...(result.unknown.length > 0 ? { message: "unknown here" } : {}),
      });
    } catch (err) {
      return peerErrorResponse(err);
    }
  }

  // ---- push + retry ---------------------------------------------------------

  function schedulePush(ids: string[], excludePeerId?: string): void {
    if (ids.length === 0) return;
    for (const peer of deps.listDirectPeers()) {
      if (peer.id === excludePeerId) continue;
      let set = pendingPushByPeer.get(peer.id);
      if (!set) {
        set = new Set();
        pendingPushByPeer.set(peer.id, set);
      }
      for (const id of ids) set.add(id);
    }
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void flushPush();
    }, PUSH_DEBOUNCE_MS);
    pushTimer.unref?.();
  }

  async function flushPush(): Promise<void> {
    const entries = [...pendingPushByPeer.entries()];
    pendingPushByPeer.clear();
    for (const [peerId, set] of entries) {
      const ids = [...set].filter((id) => {
        const item = hasOwn(state.items, id) ? state.items[id] : undefined;
        return !!item && !item.localOnly;
      });
      if (ids.length > 0) enqueuePush(peerId, ids);
    }
  }

  function enqueuePush(peerId: string, ids: string[]): void {
    const prev = pushChains.get(peerId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => pushItemsToPeer(peerId, ids))
      .finally(() => {
        if (pushChains.get(peerId) === next) pushChains.delete(peerId);
      });
    pushChains.set(peerId, next);
  }

  function peerAlreadyKnown(item: SharedItem, peerId: string): boolean {
    const known = hasOwn(item.known, peerId) ? item.known[peerId] : undefined;
    if (!known) return false;
    return compareSharedRev(known.rev, item.rev) >= 0 && known.deleted === item.deleted;
  }

  async function pushItemsToPeer(peerId: string, ids: string[]): Promise<void> {
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return;
    const epoch = peerEpoch(peerId);
    if (!hasOwn(state.peers, peerId)) {
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        if (info.online) rec.encrypted = info.encrypted;
      });
    }
    if (!info.online) {
      if (!isStalePeer(peerId, epoch)) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, peerId);
          rec.dirty = true;
        });
      }
      addDirtyIds(peerId, ids);
      return;
    }
    if (!info.encrypted) {
      if (!isStalePeer(peerId, epoch)) {
        commit((draft) => {
          const rec = ensurePeerRecordDraft(draft, peerId);
          rec.status = "unencrypted";
          rec.encrypted = false;
        });
        emitChanged([], peerId);
      }
      return;
    }
    if (isStalePeer(peerId, epoch)) return;
    const recBefore = state.peers[peerId]!;
    if (recBefore.status === "unsupported") return;
    const wire: SharedWireItem[] = [];
    for (const id of ids) {
      const item = hasOwn(state.items, id) ? state.items[id] : undefined;
      if (!item || item.localOnly) continue;
      if (!(deps.peerItemAllowed?.(peerId, id) ?? true)) continue;
      if (peerAlreadyKnown(item, peerId)) continue;
      wire.push(wireItem(item, id));
    }
    if (wire.length === 0) return;
    let res: Response;
    try {
      res = await deps.peerRequest(
        peerId,
        "POST",
        "/api/webui/shared-settings/peer/items",
        JSON.stringify({ v: 1, items: wire }),
      );
    } catch {
      if (isStalePeer(peerId, epoch)) return;
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        rec.dirty = true;
        rec.encrypted = true;
      });
      addDirtyIds(peerId, ids);
      scheduleRetry(peerId);
      return;
    }
    if (isStalePeer(peerId, epoch)) return;
    if (res.status === 404 || res.status === 426 || res.status === 501) {
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        rec.status = "unsupported";
        rec.dirty = false;
        rec.encrypted = true;
      });
      emitChanged([], peerId);
      return;
    }
    if (!res.ok) {
      commit((draft) => {
        const rec = ensurePeerRecordDraft(draft, peerId);
        rec.dirty = true;
        rec.encrypted = true;
      });
      addDirtyIds(peerId, ids);
      scheduleRetry(peerId);
      return;
    }
    await res.text().catch(() => undefined);
    if (isStalePeer(peerId, epoch)) return;
    commit((draft) => {
      const rec = ensurePeerRecordDraft(draft, peerId);
      rec.dirty = false;
      rec.encrypted = true;
      if (!(rec.status && isClockStatus(rec.status))) rec.status = "ok";
      rec.lastSyncAt = Date.now();
    });
    dirtyIds.delete(peerId);
    retryAttempts.delete(peerId);
    clearRetry(peerId);
  }

  function addDirtyIds(peerId: string, ids: string[]): void {
    let set = dirtyIds.get(peerId);
    if (!set) {
      set = new Set();
      dirtyIds.set(peerId, set);
    }
    for (const id of ids) set.add(id);
  }

  function clearRetry(peerId: string): void {
    const timer = retryTimers.get(peerId);
    if (timer) clearTimeout(timer);
    retryTimers.delete(peerId);
  }

  function scheduleRetry(peerId: string): void {
    clearRetry(peerId);
    const attempts = retryAttempts.get(peerId) ?? 0;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts, 5));
    retryAttempts.set(peerId, attempts + 1);
    const timer = setTimeout(() => {
      retryTimers.delete(peerId);
      void retryDirty(peerId);
    }, delay);
    timer.unref?.();
    retryTimers.set(peerId, timer);
  }

  async function retryDirty(peerId: string): Promise<void> {
    if (disposed) return;
    const rec = hasOwn(state.peers, peerId) ? state.peers[peerId] : undefined;
    if (!rec?.dirty) return;
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online) return;
    if (!info.encrypted) {
      commit((draft) => {
        const next = ensurePeerRecordDraft(draft, peerId);
        next.status = "unencrypted";
        next.encrypted = false;
      });
      emitChanged([], peerId);
      return;
    }
    if (rec.status === "unsupported") return;
    const ids = [...(dirtyIds.get(peerId) ?? [])].filter((id) => {
      const item = hasOwn(state.items, id) ? state.items[id] : undefined;
      return !!item && !item.localOnly;
    });
    if (ids.length > 0) {
      await pushItemsToPeer(peerId, ids);
      if (state.peers[peerId]?.dirty) scheduleRetry(peerId);
      return;
    }
    const ok = await syncPeerFull(peerId);
    if (!ok && state.peers[peerId]?.dirty) scheduleRetry(peerId);
  }

  // ---- lifecycle ------------------------------------------------------------

  function onPeerLink(peerId: string): void {
    fileItems?.refresh();
    fileItems?.retryPending();
    engineItems?.refresh();
    clearRetry(peerId);
    retryAttempts.delete(peerId);
    const info = deps.getPeerLinkInfo(peerId);
    commit((draft) => {
      const rec = ensurePeerRecordDraft(draft, peerId);
      if (info.online) rec.encrypted = info.encrypted;
      if (rec.status === "unsupported") rec.status = "ok";
    });
    emitChanged([], peerId);
    void syncPeerFull(peerId);
  }

  function onPeerClose(peerId: string): void {
    clearRetry(peerId);
    emitChanged([], peerId);
    fileItems?.refresh();
    engineItems?.refresh();
  }

  function onPeerRemoved(peerId: string): void {
    clearRetry(peerId);
    retryAttempts.delete(peerId);
    dirtyIds.delete(peerId);
    pendingPushByPeer.delete(peerId);
    inFlightSync.delete(peerId);
    peerEpochs.set(peerId, peerEpoch(peerId) + 1);
    const removed = commit((draft) => {
      let changed = false;
      if (hasOwn(draft.peers, peerId)) {
        delete draft.peers[peerId];
        changed = true;
      }
      const before = JSON.stringify(draft.items);
      pruneKnownValues(draft, new Set(deps.listDirectPeers().map((p) => p.id)), deps.selfId());
      if (JSON.stringify(draft.items) !== before) changed = true;
      return changed;
    });
    void removed;
    emitChanged([], peerId);
    fileItems?.refresh();
    engineItems?.refresh();
  }

  async function syncNow(peerId?: string): Promise<{ ok: true }> {
    const targets = peerId ? [peerId] : deps.listDirectPeers().map((p) => p.id);
    await Promise.all(targets.map((id) => syncPeerFull(id)));
    return { ok: true };
  }

  function getItem(id: string): SharedItem | undefined {
    return hasOwn(state.items, id) ? structuredClone(state.items[id]!) : undefined;
  }

  function listItems(): Array<{ id: string; item: SharedItem }> {
    return Object.entries(state.items).map(([id, item]) => ({ id, item: structuredClone(item) }));
  }

  function getPeer(peerId: string): SharedPeerViewState | undefined {
    const direct = deps.listDirectPeers().find((p) => p.id === peerId);
    if (!direct) return undefined;
    const rec = hasOwn(state.peers, peerId) ? state.peers[peerId] : undefined;
    return {
      id: direct.id,
      name: direct.name,
      online: direct.online,
      encrypted: direct.online ? direct.encrypted : (rec?.encrypted ?? false),
      reviewed: rec?.reviewed === true,
      peerReviewed: rec?.peerReviewed === true,
      status: peerStatus(direct, rec),
      ...(rec?.pendingReview ? { pendingReview: browserPendingReview(rec.pendingReview) } : {}),
    };
  }

  function getLocal<T = unknown>(key: string): T | undefined {
    if (!key || !hasOwn(state.local, key)) return undefined;
    return structuredClone(state.local[key]) as T;
  }

  function setLocal(key: string, value: unknown): void {
    if (!key || key.length > 100) throw new SharedItemValidationError("invalid local cache key", 400);
    if (value !== undefined) {
      let text = "";
      try {
        text = JSON.stringify(value);
      } catch {
        throw new SharedItemValidationError("local cache value must be JSON", 400);
      }
      if (text === undefined || new TextEncoder().encode(text).length > MAX_SHARED_ITEM_BYTES) {
        throw new SharedItemValidationError("local cache value too large", 413);
      }
    }
    commit((draft) => {
      if (value === undefined) delete draft.local[key];
      else draft.local[key] = structuredClone(value);
    });
  }

  // ---- shared file items (step 2) -------------------------------------------

  function hasEncryptedPeer(): boolean {
    // A live encrypted link, or an offline peer whose last link was encrypted;
    // never a live unencrypted one (even if an old record said encrypted).
    return deps.listDirectPeers().some((p) =>
      p.online ? p.encrypted === true : state.peers[p.id]?.encrypted === true,
    );
  }

  if (deps.fileConfig) {
    fileItems = createFileItems({
      ...deps.fileConfig,
      stateFile: deps.stateFile,
      selfId: deps.selfId,
      selfName: deps.selfName,
      listDirectPeers: deps.listDirectPeers,
      getPeerLinkInfo: deps.getPeerLinkInfo,
      peerRequest: deps.peerRequest,
      hasEncryptedPeer,
      isReviewed: (peerId) => state.peers[peerId]?.reviewed === true,
      isPeerReviewedByThem: (peerId) => state.peers[peerId]?.peerReviewed === true,
      getItems: () => state.items,
      putItem,
      deleteItem,
      setLocalOnly,
      notifyRefresh: () => emitChanged([]),
    });
  }
  if (deps.engineConfig) {
    engineItems = createEngineSettings({
      ...deps.engineConfig, stateFile: deps.stateFile, selfId: deps.selfId, selfName: deps.selfName,
      guardConfigWrite: fileItems?.guardConfigWrite,
      peerName: (id) => peerName(id),
      hasPairedPeer: () => deps.listDirectPeers().some((p) => p.encrypted === true) ||
        Object.values(state.peers).some((r) => r.reviewed && r.encrypted === true),
      getItems: () => state.items, putItem, deleteItem, setLocalOnly, notifyRefresh: () => emitChanged([]),
      applyScan: applyEngineScanOps,
    });
  }

  // ---- opaque extension KV shared entries -----------------------------------

  function extKvValue(extId: string, key: string): unknown {
    try {
      return deps.extKv?.get(extId, key);
    } catch {
      return undefined;
    }
  }

  function writeExtKv(extId: string, key: string, value: unknown, del: boolean): void {
    if (!deps.extKv) return;
    try {
      const result = del ? deps.extKv.del(extId, key) : deps.extKv.set(extId, key, value);
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch((err) => {
          console.error("[webui] shared KV apply failed:", err instanceof Error ? err.message : err);
        });
      }
    } catch (err) {
      console.error("[webui] shared KV apply failed:", err instanceof Error ? err.message : err);
    }
  }

  function applyExtKvItems(keys: string[]): void {
    if (!deps.extKv) return;
    for (const id of keys) {
      const parsed = parseExtKvItemId(id);
      if (!parsed) continue;
      const item = hasOwn(state.items, id) ? state.items[id] : undefined;
      if (!item) continue;
      if (item.deleted) {
        if (extKvValue(parsed.extId, parsed.key) !== undefined) writeExtKv(parsed.extId, parsed.key, undefined, true);
        continue;
      }
      if (!deepEqual(extKvValue(parsed.extId, parsed.key), item.value)) {
        writeExtKv(parsed.extId, parsed.key, item.value, false);
      }
    }
  }

  function syncExtKvDeclaration(extId: string): void {
    if (!deps.extKv) return;
    let keys: string[] = [];
    try {
      keys = deps.extKv.declarations().find((d) => d.extId === extId)?.keys ?? [];
    } catch {
      keys = [];
    }
    for (const key of keys) {
      const id = extKvItemId(extId, key);
      if (!isSharedItemId(id)) continue;
      const existing = hasOwn(state.items, id) ? state.items[id] : undefined;
      const value = extKvValue(extId, key);
      if (!existing) {
        if (value !== undefined && isJsonValue(value)) {
          try {
            putItem(id, value);
          } catch {
            /* ignore invalid stored extension values */
          }
        }
        continue;
      }
      if (existing.deleted) {
        if (value !== undefined) writeExtKv(extId, key, undefined, true);
        continue;
      }
      if (!deepEqual(value, existing.value)) writeExtKv(extId, key, existing.value, false);
    }
  }

  function recordExtKvChange(extId: string, key: string): void {
    if (!deps.extKv) return;
    const id = extKvItemId(extId, key);
    if (!isSharedItemId(id)) return;
    const value = extKvValue(extId, key);
    const existing = hasOwn(state.items, id) ? state.items[id] : undefined;
    if (value === undefined) {
      if (existing && !existing.deleted) {
        try {
          deleteItem(id);
        } catch {
          /* ignore invalid state */
        }
      }
      return;
    }
    if (!existing || existing.deleted || !deepEqual(existing.value, value)) {
      try {
        putItem(id, value);
      } catch {
        /* invalid stored extension value, keep local only */
      }
    }
  }

  if (deps.extKv) {
    let declarations: Array<{ extId: string; keys: string[] }> = [];
    try {
      declarations = deps.extKv.declarations();
    } catch {
      declarations = [];
    }
    for (const decl of declarations) syncExtKvDeclaration(decl.extId);
  }

  // ---- HTTP entrypoint ------------------------------------------------------

  const routes = createSharedSettingsRoutes({
    getSnapshotPayload,
    seed,
    syncNow,
    review,
    putItem,
    deleteItem,
    setLocalOnly,
    restoreBackup,
    useKnownValue,
    itemView,
    handlePeerSync,
    handlePeerItems,
    ...(fileItems
      ? {
          handlePeerFile: (senderId: string, url: URL) => fileItems!.handlePeerFile(senderId, url),
          getFilesStatus: () => fileItems!.getStatusPayload(),
          scanFiles: () => fileItems!.scanNow(),
          setFileConfig: (replaceGit: boolean) => fileItems!.setReplaceGit(replaceGit),
          installFileDeps: (id: string) => fileItems!.installDependencies(id),
          applyFileItem: (id: string) => fileItems!.applyNow(id),
          resolveGoneFiles: (remove: boolean) => fileItems!.resolveGone(remove),
        }
      : {}),
    ...(engineItems
      ? {
          getEngineStatus: () => engineItems!.getStatusPayload(),
          scanEngine: () => engineItems!.scanNow(),
          applyEngineItem: (id: string) => engineItems!.applyNow(id),
        }
      : {}),
  });

  return {
    handleRequest: async (req, url, opts) => {
      refreshExtensionSchemas();
      return routes.handleRequest(req, url, opts);
    },
    onPeerLink,
    onPeerClose,
    onPeerRemoved,
    getItem,
    listItems,
    putItem,
    deleteItem,
    setLocalOnly,
    restoreBackup,
    useKnownValue,
    syncExtKvDeclaration,
    recordExtKvChange,
    getPeer,
    getLocal,
    setLocal,
    syncNow,
    registerBeforeCommit: (fn) => { beforeCommitFns.push(fn); },
    registerIncomingFilter: (fn) => { incomingFilterFns.push(fn); },
    recordExtensionEnabled: (extId: string, enabled: boolean) => {
      try {
        if (!isSharedItemId(extEnabledItemId(extId))) return;
        putItem(extEnabledItemId(extId), enabled);
      } catch (err) {
        console.error("[webui] could not record extension state:", err instanceof Error ? err.message : err);
      }
    },
  };
}
