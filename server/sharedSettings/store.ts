/**
 * Durable canonical shared-settings store for this proxy (atomic 0600 JSON,
 * one file per instance/sandbox port, same pattern as machines/state.ts).
 * A last-good copy is written at every successful save; a corrupt main file
 * is kept as .corrupt-<time> and never silently overwritten.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { stateBaseDir } from "../auth";
import {
  MAX_SHARED_FILE_BYTES,
  SHARED_FILE_V,
  isSharedIdShape,
  isSharedItemId,
} from "./contract";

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
  /** Last known transport encryption for display, independent of online. */
  encrypted?: boolean;
  /** Latest revision number observed from this peer, for clock diagnosis. */
  clockSample?: { n: number; at: number };
  pendingReview?: SharedPendingReview;
}

export interface SharedState {
  v: number;
  clock: number;
  items: Record<string, SharedItem>;
  peers: Record<string, SharedPeerRecord>;
  /** Item ids whose manifest/schema made them start as "only this machine". */
  localOnlyHints: string[];
  /** Machine-local cache keyed by feature (never synced, kept by backups). */
  local: Record<string, unknown>;
  /** Recovery message shown in Settings after a corrupt state file. */
  notice?: string;
}

function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function sharedSettingsPath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `shared-settings.sandbox-${port}.json` : "shared-settings.json");
}

export function lastGoodSharedSettingsPath(path: string): string {
  return `${path}.bak`;
}

export function emptySharedState(): SharedState {
  return { v: SHARED_FILE_V, clock: 0, items: nullRecord(), peers: nullRecord(), localOnlyHints: [], local: nullRecord() };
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
  const known = nullRecord<SharedKnown>();
  if (r.known && typeof r.known === "object") {
    for (const [kid, kv] of Object.entries(r.known as Record<string, unknown>)) {
      if (!isSharedIdShape(kid)) continue;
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
  if (typeof p.encrypted === "boolean") out.encrypted = p.encrypted;
  if (p.clockSample && typeof p.clockSample === "object") {
    const cs = p.clockSample as Record<string, unknown>;
    if (typeof cs.n === "number" && Number.isFinite(cs.n) && cs.n > 0) {
      out.clockSample = {
        n: Math.floor(cs.n),
        at: typeof cs.at === "number" && Number.isFinite(cs.at) ? cs.at : 0,
      };
    }
  }
  if (p.pendingReview && typeof p.pendingReview === "object") {
    const pr = p.pendingReview as Record<string, unknown>;
    const items: SharedWireItem[] = [];
    if (Array.isArray(pr.items)) {
      for (const it of pr.items) {
        if (!it || typeof it !== "object") continue;
        const w = it as Record<string, unknown>;
        if (typeof w.id !== "string" || !isSharedIdShape(w.id) || !validRev(w.rev)) continue;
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

function normalizeSharedState(input: Record<string, unknown>): SharedState {
  const state = emptySharedState();
  const clock = typeof input.clock === "number" && Number.isFinite(input.clock) && input.clock > 0 ? input.clock : 0;
  state.clock = Math.floor(clock);
  if (input.items && typeof input.items === "object" && !Array.isArray(input.items)) {
    for (const [id, raw] of Object.entries(input.items as Record<string, unknown>)) {
      const item = normalizeItem(id, raw);
      if (item) state.items[id] = item;
    }
  }
  if (input.peers && typeof input.peers === "object" && !Array.isArray(input.peers)) {
    for (const [id, raw] of Object.entries(input.peers as Record<string, unknown>)) {
      if (!isSharedIdShape(id)) continue;
      const peer = normalizePeer(raw);
      if (peer) state.peers[id] = peer;
    }
  }
  if (Array.isArray(input.localOnlyHints)) {
    const hints = new Set<string>();
    for (const raw of input.localOnlyHints) {
      if (typeof raw === "string" && isSharedItemId(raw)) hints.add(raw);
    }
    state.localOnlyHints = [...hints].sort();
  }
  if (input.local && typeof input.local === "object" && !Array.isArray(input.local)) {
    for (const [key, value] of Object.entries(input.local as Record<string, unknown>)) {
      if (key && key.length <= 100) state.local[key] = value;
    }
  }
  if (typeof input.notice === "string" && input.notice.length > 0) {
    state.notice = input.notice.slice(0, 500);
  }
  return state;
}

function parseStateText(text: string): SharedState | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return normalizeSharedState(parsed as Record<string, unknown>);
  } catch {
    return null;
  }
}

function recoverCorruptState(path: string): SharedState {
  const time = Date.now();
  let corruptPath = `${path}.corrupt-${time}`;
  for (let i = 2; existsSync(corruptPath); i++) corruptPath = `${path}.corrupt-${time}-${i}`;
  let kept = false;
  try {
    renameSync(path, corruptPath);
    kept = true;
  } catch {
    /* leave the unreadable file untouched rather than overwrite it */
  }
  const backupPath = lastGoodSharedSettingsPath(path);
  let state: SharedState | null = null;
  let restored = false;
  try {
    if (existsSync(backupPath)) {
      state = parseStateText(readFileSync(backupPath, "utf8"));
      restored = state !== null;
    }
  } catch {
    state = null;
  }
  if (!state) state = emptySharedState();
  state.notice = kept
    ? restored
      ? `The shared settings file was unreadable. It was kept as ${basename(corruptPath)} and the last good copy was restored.`
      : `The shared settings file was unreadable. It was kept as ${basename(corruptPath)}; no good copy was available, so settings start empty.`
    : restored
      ? "The shared settings file was unreadable and could not be moved aside; the last good copy was loaded."
      : "The shared settings file was unreadable and could not be moved aside.";
  if (kept) {
    try {
      saveSharedState(path, state);
    } catch {
      /* recovery notice still returned in memory */
    }
  }
  return state;
}

export function loadSharedState(path: string): SharedState {
  if (!existsSync(path)) {
    const state = emptySharedState();
    try {
      saveSharedState(path, state);
    } catch {
      /* best effort */
    }
    return state;
  }
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return recoverCorruptState(path);
  }
  const parsed = parseStateText(text);
  return parsed ?? recoverCorruptState(path);
}

export class SharedStoreTooLargeError extends Error {
  constructor() {
    super("shared settings store too large");
  }
}

export function serializeSharedState(state: SharedState): string {
  return JSON.stringify(state, null, 2) + "\n";
}

function writeAtomic0600(path: string, text: string): void {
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

export function saveSharedState(path: string, state: SharedState): void {
  const text = serializeSharedState(state);
  if (new TextEncoder().encode(text).length > MAX_SHARED_FILE_BYTES) throw new SharedStoreTooLargeError();
  writeAtomic0600(path, text);
  try {
    writeAtomic0600(lastGoodSharedSettingsPath(path), text);
  } catch (err) {
    console.error("[webui] could not write shared settings last-good copy:", err instanceof Error ? err.message : err);
  }
}
