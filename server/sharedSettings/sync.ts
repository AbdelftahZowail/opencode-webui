/**
 * Shared-settings sync manager: local canonical store mutations, debounced
 * push to online direct encrypted peers, full sync on link open/manual, first
 * pairing review, failure retry with capped backoff, and peer removal.
 */

import {
  applyReviewDecisions,
  mergeIncomingWireItems,
  nonLocalOnlyWireItems,
  pruneKnownValues,
  sanitizeIncomingWireItems,
  wireItem,
  type ReviewDecision,
} from "./merge";
import {
  MAX_SHARED_ITEM_BYTES,
  defaultLocalOnlyForItem,
  isSharedItemId,
  isJsonValue,
  valueBytes,
} from "./registry";
import {
  loadSharedState,
  saveSharedState,
  type SharedItem,
  type SharedPeerRecord,
  type SharedState,
  type SharedWireItem,
} from "./store";
import type { PeerIdentity } from "../machines/index";
import { SharedItemValidationError } from "./merge";
import { createSharedSettingsRoutes } from "./routes";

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

export interface SharedSettingsDeps {
  stateFile: string;
  selfId: () => string;
  listDirectPeers: () => SharedDirectPeer[];
  getPeerLinkInfo: (peerId: string) => SharedPeerLinkInfo;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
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

export function createSharedSettings(deps: SharedSettingsDeps): SharedSettingsManager {
  const state: SharedState = loadSharedState(deps.stateFile);
  const pendingPushIds = new Set<string>();
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  const pushChains = new Map<string, Promise<void>>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryAttempts = new Map<string, number>();
  const dirtyIds = new Map<string, Set<string>>();
  const inFlightSync = new Map<string, Promise<boolean>>();
  let disposed = false;

  function save(): void {
    saveSharedState(deps.stateFile, state);
  }

  function emitChanged(keys: string[], peerId?: string, review?: boolean): void {
    const data: Record<string, unknown> = { keys };
    if (peerId) data.peerId = peerId;
    if (review !== undefined) data.review = review;
    deps.emitEvent({ type: "webui.sharedSettings.changed", data });
  }

  function peerName(peerId: string): string {
    const info = deps.getPeerLinkInfo(peerId);
    return info.name || peerId;
  }

  function ensurePeerRecord(peerId: string): SharedPeerRecord {
    let rec = state.peers[peerId];
    if (!rec) {
      rec = emptyPeerRecord();
      state.peers[peerId] = rec;
    }
    return rec;
  }

  function prunePeers(): boolean {
    const directIds = new Set(deps.listDirectPeers().map((p) => p.id));
    let changed = false;
    for (const id of Object.keys(state.peers)) {
      if (!directIds.has(id)) {
        delete state.peers[id];
        changed = true;
      }
    }
    const self = deps.selfId();
    const before = JSON.stringify(state.items);
    pruneKnownValues(state, directIds, self);
    if (JSON.stringify(state.items) !== before) changed = true;
    for (const id of [...dirtyIds.keys()]) if (!directIds.has(id)) dirtyIds.delete(id);
    return changed;
  }

  function itemView(item: SharedItem, pendingFrom?: string): Record<string, unknown> {
    const out: Record<string, unknown> = {
      value: item.deleted ? undefined : item.value,
      deleted: item.deleted,
      rev: { ...item.rev },
      origin: item.origin,
      updatedAt: item.updatedAt,
      localOnly: item.localOnly,
      backups: item.backups.map((b) => ({
        ...(b.deleted ? {} : { value: b.value }),
        deleted: b.deleted,
        origin: b.origin,
        rev: { ...b.rev },
        updatedAt: b.updatedAt,
      })),
      known: Object.fromEntries(
        Object.entries(item.known).map(([id, k]) => [
          id,
          {
            ...(k.deleted ? {} : { value: k.value }),
            deleted: k.deleted,
            rev: { ...k.rev },
            updatedAt: k.updatedAt,
          },
        ]),
      ),
      v: item.v,
    };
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
      out[id] = itemView(item, pendingByItem.get(id));
    }
    return out;
  }

  function peerStatus(info: { online: boolean; encrypted: boolean }, rec?: SharedPeerRecord): string {
    if (rec?.status.startsWith("clock wrong on ") && info.online && info.encrypted) return rec.status;
    if (!info.online) return "offline";
    if (!info.encrypted) return "unencrypted";
    if (rec?.status === "unsupported") return "unsupported";
    if (rec?.pendingReview && !rec.reviewed) return "needs review";
    if (rec?.status.startsWith("clock wrong on ")) return rec.status;
    return "ok";
  }

  function getSnapshotPayload(): Record<string, unknown> {
    if (prunePeers()) save();
    const self = deps.selfId();
    const direct = deps.listDirectPeers();
    const peers = direct.map((p) => {
      const rec = state.peers[p.id];
      const info = { online: p.online, encrypted: p.online ? p.encrypted : false };
      const out: Record<string, unknown> = {
        id: p.id,
        name: p.name,
        encrypted: info.encrypted,
        online: p.online,
        reviewed: rec?.reviewed === true,
        status: peerStatus(info, rec),
        lastSyncAt: rec?.lastSyncAt ?? null,
      };
      if (rec?.pendingReview && !rec.reviewed) out.pendingReview = rec.pendingReview;
      return out;
    });
    return { selfId: self, items: getItemsPayload(), peers };
  }

  // ---- local mutations ------------------------------------------------------

  function applyLocalMutation(
    id: string,
    mutate: () => SharedItem,
    opts: { pushIfShared?: boolean } = {},
  ): SharedItem {
    const item = mutate();
    save();
    const push = (opts.pushIfShared ?? true) && !item.localOnly;
    if (push) {
      pendingPushIds.add(id);
      emitChanged([id]);
      schedulePush();
    } else {
      emitChanged([id]);
    }
    return item;
  }

  function putItem(id: string, value: unknown, opts: { localOnly?: boolean } = {}): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    if (!isJsonValue(value)) throw new SharedItemValidationError("value must be JSON", 400);
    if (valueBytes(value) > MAX_SHARED_ITEM_BYTES) throw new SharedItemValidationError("item value too large", 413);
    return applyLocalMutation(id, () => {
      const existing = state.items[id];
      const rev = nextLocalRev();
      let item: SharedItem;
      if (existing) {
        pushLocalBackup(existing);
        item = existing;
        item.v = 1;
        item.rev = rev;
        item.origin = deps.selfId();
        item.updatedAt = Date.now();
        item.deleted = false;
        item.value = value;
        if (typeof opts.localOnly === "boolean") item.localOnly = opts.localOnly;
      } else {
        item = {
          v: 1,
          rev,
          origin: deps.selfId(),
          updatedAt: Date.now(),
          value,
          deleted: false,
          localOnly:
            typeof opts.localOnly === "boolean" ? opts.localOnly : defaultLocalOnlyForItem(id),
          backups: [],
          known: {},
        };
        state.items[id] = item;
      }
      item.known[deps.selfId()] = {
        value: item.value,
        deleted: false,
        rev: { ...item.rev },
        updatedAt: item.updatedAt,
      };
      return item;
    });
  }

  function nextLocalRev() {
    const now = Date.now();
    const n = Math.max(Math.floor(now), Math.floor(state.clock || 0) + 1);
    state.clock = n;
    return { n, by: deps.selfId() };
  }

  function pushLocalBackup(item: SharedItem): void {
    const b = {
      ...(item.deleted ? {} : { value: item.value }),
      deleted: item.deleted,
      origin: item.origin,
      rev: { ...item.rev },
      updatedAt: item.updatedAt,
    };
    item.backups = [b, ...item.backups].slice(0, 5);
  }

  function deleteItem(id: string, opts: { localOnly?: boolean } = {}): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    return applyLocalMutation(id, () => {
      const existing = state.items[id];
      const rev = nextLocalRev();
      const now = Date.now();
      let item: SharedItem;
      if (existing) {
        pushLocalBackup(existing);
        item = existing;
        item.v = 1;
        item.rev = rev;
        item.origin = deps.selfId();
        item.updatedAt = now;
        item.deleted = true;
        delete item.value;
        if (typeof opts.localOnly === "boolean") item.localOnly = opts.localOnly;
      } else {
        item = {
          v: 1,
          rev,
          origin: deps.selfId(),
          updatedAt: now,
          deleted: true,
          localOnly:
            typeof opts.localOnly === "boolean" ? opts.localOnly : defaultLocalOnlyForItem(id),
          backups: [],
          known: {},
        };
        state.items[id] = item;
      }
      item.known[deps.selfId()] = { deleted: true, rev: { ...item.rev }, updatedAt: now };
      return item;
    });
  }

  function setLocalOnly(id: string, localOnly: boolean): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    const existing = state.items[id];
    const rev = localOnly ? null : nextLocalRev();
    const now = Date.now();
    let item: SharedItem;
    if (!existing) {
      if (localOnly) {
        item = {
          v: 1,
          rev: rev ?? nextLocalRev(),
          origin: deps.selfId(),
          updatedAt: now,
          deleted: true,
          localOnly: true,
          backups: [],
          known: {},
        };
        state.items[id] = item;
      } else {
        // No value yet and not local-only: no item is created for defaults.
        const dummy: SharedItem = {
          v: 1,
          rev: { n: Math.max(1, Math.floor(state.clock)), by: deps.selfId() },
          origin: deps.selfId(),
          updatedAt: now,
          deleted: true,
          localOnly: false,
          backups: [],
          known: {},
        };
        return dummy;
      }
      save();
      emitChanged([id]);
      return item;
    }
    item = existing;
    if (item.localOnly === localOnly) return item;
    if (!localOnly && item.deleted && item.backups.length === 0 && !item.value) {
      // It was only ever marked local-only and never had a value: drop it.
      delete state.items[id];
      save();
      emitChanged([id]);
      return item;
    }
    item.localOnly = localOnly;
    if (!localOnly && rev) {
      item.v = 1;
      item.rev = rev;
      item.origin = deps.selfId();
      item.updatedAt = now;
      item.known[deps.selfId()] = {
        ...(item.deleted ? {} : { value: item.value }),
        deleted: item.deleted,
        rev: { ...rev },
        updatedAt: now,
      };
    }
    save();
    if (!localOnly) {
      pendingPushIds.add(id);
      emitChanged([id]);
      schedulePush();
    } else {
      emitChanged([id]);
    }
    return item;
  }

  function restoreBackup(id: string, backupIndex: number): SharedItem {
    if (!isSharedItemId(id)) throw new SharedItemValidationError("unknown shared setting id", 400);
    const existing = state.items[id];
    if (!existing) throw new SharedItemValidationError("unknown shared setting item", 404);
    if (!Number.isInteger(backupIndex) || backupIndex < 0 || backupIndex >= existing.backups.length) {
      throw new SharedItemValidationError("invalid backup index", 400);
    }
    const backup = existing.backups[backupIndex]!;
    return applyLocalMutation(id, () => {
      const rev = nextLocalRev();
      const now = Date.now();
      pushLocalBackup(existing);
      existing.v = 1;
      existing.rev = rev;
      existing.origin = deps.selfId();
      existing.updatedAt = now;
      existing.deleted = backup.deleted;
      if (backup.deleted) delete existing.value;
      else existing.value = backup.value;
      existing.known[deps.selfId()] = {
        ...(existing.deleted ? {} : { value: existing.value }),
        deleted: existing.deleted,
        rev: { ...rev },
        updatedAt: now,
      };
      return existing;
    });
  }

  function seed(
    items: Record<string, unknown>,
    localOnlyHints: string[] = [],
  ): { items: Record<string, Record<string, unknown>>; created: string[] } {
    const hints = new Set(localOnlyHints.filter((id) => typeof id === "string"));
    const created: string[] = [];
    let changed = false;
    for (const [id, value] of Object.entries(items)) {
      if (!isSharedItemId(id)) continue;
      if (state.items[id]) continue;
      if (!isJsonValue(value) || valueBytes(value) > MAX_SHARED_ITEM_BYTES) continue;
      const rev = nextLocalRev();
      const now = Date.now();
      const localOnly = hints.has(id) ? true : defaultLocalOnlyForItem(id);
      const item: SharedItem = {
        v: 1,
        rev,
        origin: deps.selfId(),
        updatedAt: now,
        deleted: false,
        value,
        localOnly,
        backups: [],
        known: {},
      };
      item.known[deps.selfId()] = {
        value,
        deleted: false,
        rev: { ...rev },
        updatedAt: now,
      };
      state.items[id] = item;
      created.push(id);
      changed = true;
    }
    if (changed) {
      save();
      const shared = created.filter((id) => !state.items[id]?.localOnly);
      if (shared.length > 0) {
        for (const id of shared) pendingPushIds.add(id);
        schedulePush();
      }
      emitChanged(created);
    }
    return { items: getItemsPayload(), created };
  }

  function review(peerId: string, rawDecisions: unknown, rawDefaultChoice?: unknown): { ok: true } {
    if (typeof peerId !== "string" || !state.peers[peerId]) {
      throw new SharedItemValidationError("unknown peer", 404);
    }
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
    const result = applyReviewDecisions(state, peerId, decisions, {
      selfId: deps.selfId(),
      ...(defaultChoice ? { defaultChoice } : {}),
    });
    save();
    emitChanged(result.changed, peerId, true);
    for (const id of result.changed) pendingPushIds.add(id);
    schedulePush();
    void syncPeerFull(peerId);
    return { ok: true };
  }

  // ---- peer exchange --------------------------------------------------------

  function sendSnapshot(rec: SharedPeerRecord): { v: 1; items: SharedWireItem[]; reviewed: boolean } {
    return { v: 1, items: nonLocalOnlyWireItems(state), reviewed: rec.reviewed };
  }

  function snapshotsIdentical(remoteItems: SharedWireItem[]): boolean {
    // Nothing to review locally when every remote item that matters matches
    // this machine's value (items only on this machine are not conflicts and
    // still propagate after the peer's own review).
    const localShared = new Map<string, SharedWireItem>();
    for (const w of nonLocalOnlyWireItems(state)) localShared.set(w.id, w);
    for (const remote of remoteItems) {
      if (state.items[remote.id]?.localOnly === true) continue;
      const local = localShared.get(remote.id);
      if (!local) return false;
      if (local.deleted !== remote.deleted) return false;
      if (!local.deleted && !deepEqual(local.value, remote.value)) return false;
    }
    return true;
  }

  function receiveSnapshot(
    senderId: string,
    senderName: string,
    rawItems: unknown,
    now = Date.now(),
  ): { changed: string[]; reviewed: boolean } {
    const rec = ensurePeerRecord(senderId);
    const sanitized = sanitizeIncomingWireItems(rawItems, now);
    let clockWrong = sanitized.clockWrong;
    if (!rec.reviewed) {
      rec.pendingReview = { items: sanitized.items, receivedAt: now };
      if (!clockWrong && snapshotsIdentical(sanitized.items)) {
        rec.reviewed = true;
        delete rec.pendingReview;
        const merged = mergeIncomingWireItems(state, senderId, sanitized.items, { selfId: deps.selfId(), now });
        if (merged.clockWrong) clockWrong = true;
        if (clockWrong) rec.status = `clock wrong on ${senderName}`;
        else rec.status = "ok";
        rec.lastSyncAt = now;
        rec.dirty = false;
        save();
        emitChanged(merged.changed, senderId, true);
        return { changed: merged.changed, reviewed: true };
      }
      if (clockWrong) rec.status = `clock wrong on ${senderName}`;
      else rec.status = "needs review";
      rec.lastSyncAt = now;
      save();
      emitChanged([], senderId, true);
      return { changed: [], reviewed: false };
    }
    const merged = mergeIncomingWireItems(state, senderId, sanitized.items, { selfId: deps.selfId(), now });
    if (merged.clockWrong) clockWrong = true;
    if (clockWrong) rec.status = `clock wrong on ${senderName}`;
    else rec.status = "ok";
    rec.lastSyncAt = now;
    save();
    if (merged.changed.length > 0 || clockWrong) emitChanged(merged.changed, senderId);
    return { changed: merged.changed, reviewed: true };
  }

  async function doSyncPeerFull(peerId: string): Promise<boolean> {
    const rec = ensurePeerRecord(peerId);
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return false;
    if (!info.online) {
      rec.status = "offline";
      save();
      return false;
    }
    if (!info.encrypted) {
      rec.status = "unencrypted";
      save();
      emitChanged([], peerId);
      return false;
    }
    let res: Response;
    try {
      res = await deps.peerRequest(
        peerId,
        "POST",
        "/api/webui/shared-settings/peer/sync",
        JSON.stringify(sendSnapshot(rec)),
      );
    } catch {
      rec.dirty = true;
      save();
      emitChanged([], peerId);
      scheduleRetry(peerId);
      return false;
    }
    if (res.status === 404 || res.status === 426 || res.status === 501) {
      rec.status = "unsupported";
      rec.dirty = false;
      save();
      emitChanged([], peerId);
      return false;
    }
    if (!res.ok) {
      if (res.status === 403) rec.status = "unencrypted";
      rec.dirty = true;
      save();
      emitChanged([], peerId);
      if (res.status !== 403) scheduleRetry(peerId);
      return false;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      rec.dirty = true;
      save();
      scheduleRetry(peerId);
      return false;
    }
    const reply = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    if (!reply || typeof reply.v !== "number" || reply.v !== 1) {
      if (reply && typeof reply.v === "number" && reply.v > 1) {
        rec.status = "unsupported";
        rec.dirty = false;
        save();
        emitChanged([], peerId);
      }
      return false;
    }
    const name = info.name || peerId;
    receiveSnapshot(peerId, name, reply.items);
    const after = ensurePeerRecord(peerId);
    if (after.status.startsWith("clock wrong on ")) {
      // Keep clock-wrong status, do not silently clear.
    } else if (after.reviewed) {
      after.status = "ok";
      after.dirty = false;
      after.lastSyncAt = Date.now();
    } else {
      after.status = "needs review";
    }
    dirtyIds.delete(peerId);
    clearRetry(peerId);
    save();
    emitChanged([], peerId);
    return true;
  }

  function syncPeerFull(peerId: string): Promise<boolean> {
    const existing = inFlightSync.get(peerId);
    if (existing) return existing;
    const p = doSyncPeerFull(peerId).finally(() => inFlightSync.delete(peerId));
    inFlightSync.set(peerId, p);
    return p;
  }

  function handlePeerSync(senderId: string, body: unknown): Response {
    if (!body || typeof body !== "object") return Response.json({ error: "invalid body" }, { status: 400 });
    const b = body as Record<string, unknown>;
    if (typeof b.v === "number" && b.v > 1) {
      const senderName = peerName(senderId);
      const rec = ensurePeerRecord(senderId);
      rec.status = "unsupported";
      rec.dirty = false;
      save();
      emitChanged([], senderId);
      void senderName;
      return Response.json({ error: "sync protocol" }, { status: 426 });
    }
    if (b.v !== 1) return Response.json({ error: "invalid protocol version" }, { status: 400 });
    if (!Array.isArray(b.items)) return Response.json({ error: "items array required" }, { status: 400 });
    const senderName = peerName(senderId);
    receiveSnapshot(senderId, senderName, b.items);
    const rec = ensurePeerRecord(senderId);
    return Response.json(sendSnapshot(rec));
  }

  function handlePeerItems(senderId: string, body: unknown): Response {
    if (!body || typeof body !== "object") return Response.json({ error: "invalid body" }, { status: 400 });
    const b = body as Record<string, unknown>;
    if (typeof b.v === "number" && b.v > 1) {
      const rec = ensurePeerRecord(senderId);
      rec.status = "unsupported";
      rec.dirty = false;
      save();
      emitChanged([], senderId);
      return Response.json({ error: "sync protocol" }, { status: 426 });
    }
    if (b.v !== 1) return Response.json({ error: "invalid protocol version" }, { status: 400 });
    if (!Array.isArray(b.items)) return Response.json({ error: "items array required" }, { status: 400 });
    const rec = state.peers[senderId];
    if (!rec || !rec.reviewed) return Response.json({ ok: true });
    const senderName = peerName(senderId);
    const merged = mergeIncomingWireItems(state, senderId, b.items, { selfId: deps.selfId() });
    if (merged.clockWrong) rec.status = `clock wrong on ${senderName}`;
    else if (!rec.status.startsWith("clock wrong on ")) rec.status = "ok";
    rec.lastSyncAt = Date.now();
    save();
    if (merged.changed.length > 0 || merged.clockWrong) emitChanged(merged.changed, senderId);
    return Response.json({ ok: true });
  }

  // ---- push + retry ---------------------------------------------------------

  function schedulePush(): void {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void flushPush();
    }, PUSH_DEBOUNCE_MS);
    pushTimer.unref?.();
  }

  async function flushPush(): Promise<void> {
    const ids = [...pendingPushIds].filter((id) => {
      const item = state.items[id];
      return !!item && !item.localOnly;
    });
    pendingPushIds.clear();
    if (ids.length === 0) return;
    for (const peer of deps.listDirectPeers()) {
      enqueuePush(peer.id, ids);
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

  async function pushItemsToPeer(peerId: string, ids: string[]): Promise<void> {
    const rec = ensurePeerRecord(peerId);
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return;
    if (!info.online) {
      rec.dirty = true;
      addDirtyIds(peerId, ids);
      save();
      return;
    }
    if (!info.encrypted) {
      rec.status = "unencrypted";
      save();
      emitChanged([], peerId);
      return;
    }
    if (rec.status === "unsupported") return;
    const wire: SharedWireItem[] = [];
    for (const id of ids) {
      const item = state.items[id];
      if (!item || item.localOnly) continue;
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
      rec.dirty = true;
      addDirtyIds(peerId, ids);
      save();
      scheduleRetry(peerId);
      return;
    }
    if (res.status === 404 || res.status === 426 || res.status === 501) {
      rec.status = "unsupported";
      rec.dirty = false;
      save();
      emitChanged([], peerId);
      return;
    }
    if (!res.ok) {
      rec.dirty = true;
      addDirtyIds(peerId, ids);
      save();
      scheduleRetry(peerId);
      return;
    }
    rec.dirty = false;
    if (!rec.status.startsWith("clock wrong on ")) rec.status = "ok";
    rec.lastSyncAt = Date.now();
    dirtyIds.delete(peerId);
    retryAttempts.delete(peerId);
    clearRetry(peerId);
    save();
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
    const rec = state.peers[peerId];
    if (!rec?.dirty) return;
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online) return;
    if (!info.encrypted) {
      rec.status = "unencrypted";
      save();
      emitChanged([], peerId);
      return;
    }
    if (rec.status === "unsupported") return;
    const ids = [...(dirtyIds.get(peerId) ?? [])].filter((id) => {
      const item = state.items[id];
      return !!item && !item.localOnly;
    });
    if (ids.length > 0) {
      await pushItemsToPeer(peerId, ids);
      if (state.peers[peerId]?.dirty) scheduleRetry(peerId);
      return;
    }
    // No remembered ids (e.g. after restart): a full sync catches everything up.
    const ok = await syncPeerFull(peerId);
    if (!ok && state.peers[peerId]?.dirty) scheduleRetry(peerId);
  }

  // ---- lifecycle ------------------------------------------------------------

  function onPeerLink(peerId: string): void {
    clearRetry(peerId);
    retryAttempts.delete(peerId);
    const rec = ensurePeerRecord(peerId);
    if (rec.status === "unsupported") rec.status = "ok";
    save();
    emitChanged([], peerId);
    void syncPeerFull(peerId);
  }

  function onPeerClose(peerId: string): void {
    clearRetry(peerId);
    emitChanged([], peerId);
  }

  function onPeerRemoved(peerId: string): void {
    clearRetry(peerId);
    retryAttempts.delete(peerId);
    dirtyIds.delete(peerId);
    inFlightSync.delete(peerId);
    let changed = false;
    if (state.peers[peerId]) {
      delete state.peers[peerId];
      changed = true;
    }
    const before = JSON.stringify(state.items);
    pruneKnownValues(state, new Set(deps.listDirectPeers().map((p) => p.id)), deps.selfId());
    if (JSON.stringify(state.items) !== before) changed = true;
    if (changed) save();
    emitChanged([], peerId);
  }

  async function syncNow(peerId?: string): Promise<{ ok: true }> {
    const targets = peerId
      ? [peerId]
      : deps.listDirectPeers().map((p) => p.id);
    await Promise.all(targets.map((id) => syncPeerFull(id)));
    return { ok: true };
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
    itemView,
    handlePeerSync,
    handlePeerItems,
  });

  return {
    handleRequest: routes.handleRequest,
    onPeerLink,
    onPeerClose,
    onPeerRemoved,
  };
}
