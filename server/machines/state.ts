/**
 * Persistent machine identity + paired peers, stored in one 0600 JSON file in
 * the proxy state directory (XDG_STATE_HOME respected like server/auth.ts).
 * Writes are atomic (temp file + rename) and sandboxes get their own file.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { stateBaseDir } from "../auth";
import { REVOCATION_TTL_MS } from "./constants";

export interface SelfRecord {
  id: string;
  name: string;
}

export interface PeerRecord {
  id: string;
  name: string;
  /** Shared HMAC secret (base64url, 32 bytes). Never sent on the link. */
  secret: string;
  /** Base URL the joining side dials; null on the inviting side. */
  dialUrl: string | null;
  /** Transport classification of the direct link. */
  encrypted: boolean;
  addedAt: number;
  lastSeen: number | null;
  version: string | null;
  platform: string | null;
  home: string | null;
}

/** A deleted peer whose revocation has not been delivered yet. */
export interface RevocationRecord {
  id: string;
  /** Old shared secret, kept only until the peer acknowledges/forgets. */
  secret: string;
  dialUrl: string | null;
  revokedAt: number;
}

export interface MachineState {
  self: SelfRecord;
  peers: Record<string, PeerRecord>;
  revocations: Record<string, RevocationRecord>;
}

export const MACHINE_ID_RE = /^mch_[A-Z2-7]{16,}$/;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function newMachineId(): string {
  return "mch_" + base32(randomBytes(16));
}

export function machineStatePath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `machines.sandbox-${port}.json` : "machines.json");
}

function validPeer(raw: unknown): PeerRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== "string" || !MACHINE_ID_RE.test(p.id)) return null;
  if (typeof p.name !== "string" || p.name.length === 0) return null;
  if (typeof p.secret !== "string" || p.secret.length < 16) return null;
  return {
    id: p.id,
    name: p.name,
    secret: p.secret,
    dialUrl: typeof p.dialUrl === "string" && p.dialUrl.length > 0 ? p.dialUrl : null,
    encrypted: p.encrypted === true,
    addedAt: typeof p.addedAt === "number" ? p.addedAt : Date.now(),
    lastSeen: typeof p.lastSeen === "number" ? p.lastSeen : null,
    version: typeof p.version === "string" ? p.version : null,
    platform: typeof p.platform === "string" ? p.platform : null,
    home: typeof p.home === "string" ? p.home : null,
  };
}

function validRevocation(raw: unknown): RevocationRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !MACHINE_ID_RE.test(r.id)) return null;
  if (typeof r.secret !== "string" || r.secret.length < 16) return null;
  return {
    id: r.id,
    secret: r.secret,
    dialUrl: typeof r.dialUrl === "string" && r.dialUrl.length > 0 ? r.dialUrl : null,
    revokedAt: typeof r.revokedAt === "number" ? r.revokedAt : Date.now(),
  };
}

export function loadMachineState(path: string): MachineState {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* first boot or corrupt file — create fresh below */
  }
  const input = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const rawSelf = input.self && typeof input.self === "object" ? (input.self as Record<string, unknown>) : {};
  const selfId = typeof rawSelf.id === "string" && MACHINE_ID_RE.test(rawSelf.id) ? rawSelf.id : newMachineId();
  const selfName =
    typeof rawSelf.name === "string" && rawSelf.name.trim().length > 0 ? rawSelf.name.trim() : hostname() || "machine";
  const peers: Record<string, PeerRecord> = {};
  if (input.peers && typeof input.peers === "object") {
    for (const raw of Object.values(input.peers as Record<string, unknown>)) {
      const p = validPeer(raw);
      if (p) peers[p.id] = p;
    }
  }
  const revocations: Record<string, RevocationRecord> = {};
  if (input.revocations && typeof input.revocations === "object") {
    for (const raw of Object.values(input.revocations as Record<string, unknown>)) {
      const r = validRevocation(raw);
      if (r && !peers[r.id] && Date.now() - r.revokedAt < REVOCATION_TTL_MS) revocations[r.id] = r;
    }
  }
  let prunedRevocation = false;
  if (input.revocations && typeof input.revocations === "object") {
    for (const raw of Object.values(input.revocations as Record<string, unknown>)) {
      const r = validRevocation(raw);
      if (r && Date.now() - r.revokedAt >= REVOCATION_TTL_MS) prunedRevocation = true;
    }
  }
  const state: MachineState = { self: { id: selfId, name: selfName }, peers, revocations };
  if (!existsSync(path) || !parsed || prunedRevocation) {
    try {
      saveMachineState(path, state);
    } catch (err) {
      console.error("[webui] could not persist machine identity:", err instanceof Error ? err.message : err);
    }
  }
  return state;
}

export function saveMachineState(path: string, state: MachineState): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* keep going with existing perms */
    }
  } catch {
    /* best effort directory creation */
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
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
    console.error("[webui] could not write machine state:", err instanceof Error ? err.message : err);
  }
}
