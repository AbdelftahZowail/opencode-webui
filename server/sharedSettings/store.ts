/**
 * Durable canonical shared-settings store for this proxy (atomic 0600 JSON,
 * one file per instance/sandbox port, same pattern as machines/state.ts).
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateBaseDir } from "../auth";
import { SHARED_FILE_V, isSharedIdShape, valueBytes } from "./registry";

export interface SharedRev {
  n: number;
  by: string;
}

export interface SharedKnown {
  value?: unknown;
  deleted: boolean;
  rev: SharedRev;
  updatedAt: number;
}

export interface SharedBackup {
  value?: unknown;
  deleted: boolean;
  origin: string;
  rev: SharedRev;
  updatedAt: number;
}

export interface SharedItem {
  v: number;
  rev: SharedRev;
  origin: string;
  updatedAt: number;
  value?: unknown;
  deleted: boolean;
  localOnly: boolean;
  backups: SharedBackup[];
  known: Record<string, SharedKnown>;
}

export interface SharedWireItem {
  id: string;
  v: number;
  rev: SharedRev;
  origin: string;
  updatedAt: number;
  deleted: boolean;
  value?: unknown;
}

export interface SharedPendingReview {
  items: SharedWireItem[];
  receivedAt: number;
}

export interface SharedPeerRecord {
  reviewed: boolean;
  lastSyncAt: number | null;
  status: string;
  dirty: boolean;
  pendingReview?: SharedPendingReview;
}

export interface SharedState {
  v: number;
  clock: number;
  items: Record<string, SharedItem>;
  peers: Record<string, SharedPeerRecord>;
}

export function sharedSettingsPath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `shared-settings.sandbox-${port}.json` : "shared-settings.json");
}

export function emptySharedState(): SharedState {
  return { v: SHARED_FILE_V, clock: 0, items: {}, peers: {} };
}

function validRev(raw: unknown): raw is SharedRev {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return typeof r.n === "number" && Number.isFinite(r.n) && r.n > 0 && typeof r.by === "string";
}

function normalizeKnown(raw: unknown): SharedKnown | null {
  if (!raw || typeof raw !== "object") return null;
  const k = raw as Record<string, unknown>;
  if (!validRev(k.rev)) return null;
  const deleted = k.deleted === true;
  const out: SharedKnown = {
    deleted,
    rev: { n: Math.floor(k.rev.n), by: k.rev.by },
    updatedAt: typeof k.updatedAt === "number" ? k.updatedAt : 0,
  };
  if (!deleted) out.value = k.value;
  return out;
}

function normalizeBackup(raw: unknown): SharedBackup | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (!validRev(b.rev)) return null;
  const deleted = b.deleted === true;
  const out: SharedBackup = {
    deleted,
    origin: typeof b.origin === "string" ? b.origin : "",
    rev: { n: Math.floor(b.rev.n), by: b.rev.by },
    updatedAt: typeof b.updatedAt === "number" ? b.updatedAt : 0,
  };
  if (!deleted) out.value = b.value;
  return out;
}

function normalizeItem(id: string, raw: unknown): SharedItem | null {
  if (!isSharedIdShape(id) || !raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!validRev(r.rev)) return null;
  const deleted = r.deleted === true;
  const backups: SharedBackup[] = [];
  if (Array.isArray(r.backups)) {
    for (const b of r.backups) {
      const nb = normalizeBackup(b);
      if (nb) backups.push(nb);
      if (backups.length >= 5) break;
    }
  }
  const known: Record<string, SharedKnown> = {};
  if (r.known && typeof r.known === "object") {
    for (const [kid, kv] of Object.entries(r.known as Record<string, unknown>)) {
      const nk = normalizeKnown(kv);
      if (nk) known[kid] = nk;
    }
  }
  const out: SharedItem = {
    v: typeof r.v === "number" && Number.isInteger(r.v) && r.v >= 1 ? r.v : 1,
    rev: { n: Math.floor(r.rev.n), by: r.rev.by },
    origin: typeof r.origin === "string" ? r.origin : r.rev.by,
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    deleted,
    localOnly: r.localOnly === true,
    backups,
    known,
  };
  if (!deleted) out.value = r.value;
  return out;
}

function normalizePeer(raw: unknown): SharedPeerRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const out: SharedPeerRecord = {
    reviewed: p.reviewed === true,
    lastSyncAt: typeof p.lastSyncAt === "number" ? p.lastSyncAt : null,
    status: typeof p.status === "string" && p.status ? p.status : "offline",
    dirty: p.dirty === true,
  };
  if (p.pendingReview && typeof p.pendingReview === "object") {
    const pr = p.pendingReview as Record<string, unknown>;
    const items: SharedWireItem[] = [];
    if (Array.isArray(pr.items)) {
      for (const it of pr.items) {
        if (!it || typeof it !== "object") continue;
        const w = it as Record<string, unknown>;
        if (typeof w.id !== "string" || !validRev(w.rev)) continue;
        const deleted = w.deleted === true;
        const item: SharedWireItem = {
          id: w.id,
          v: typeof w.v === "number" && Number.isInteger(w.v) && w.v >= 1 ? w.v : 1,
          rev: { n: Math.floor(w.rev.n), by: w.rev.by },
          origin: typeof w.origin === "string" ? w.origin : w.rev.by,
          updatedAt: typeof w.updatedAt === "number" ? w.updatedAt : 0,
          deleted,
        };
        if (!deleted) item.value = w.value;
        items.push(item);
      }
    }
    out.pendingReview = {
      items,
      receivedAt: typeof pr.receivedAt === "number" ? pr.receivedAt : Date.now(),
    };
  }
  return out;
}

export function loadSharedState(path: string): SharedState {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* first boot or corrupt — fresh state below */
  }
  const input = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const state = emptySharedState();
  const clock = typeof input.clock === "number" && Number.isFinite(input.clock) && input.clock > 0 ? input.clock : 0;
  state.clock = Math.floor(clock);
  if (input.items && typeof input.items === "object") {
    for (const [id, raw] of Object.entries(input.items as Record<string, unknown>)) {
      const item = normalizeItem(id, raw);
      if (item) state.items[id] = item;
    }
  }
  if (input.peers && typeof input.peers === "object") {
    for (const [id, raw] of Object.entries(input.peers as Record<string, unknown>)) {
      const peer = normalizePeer(raw);
      if (peer) state.peers[id] = peer;
    }
  }
  if (!existsSync(path) || !parsed) {
    try {
      saveSharedState(path, state);
    } catch {
      /* best effort */
    }
  }
  return state;
}

export class SharedStoreTooLargeError extends Error {
  constructor() {
    super("shared settings store too large");
  }
}

export function serializeSharedState(state: SharedState): string {
  return JSON.stringify(state, null, 2) + "\n";
}

export function saveSharedState(path: string, state: SharedState): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* keep existing perms */
    }
  } catch {
    /* best effort */
  }
  const text = serializeSharedState(state);
  if (Buffer.byteLength(text, "utf8") > 1024 * 1024) throw new SharedStoreTooLargeError();
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* best effort */
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export { valueBytes };
