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

export type StoredAddressKind = "tailscale" | "local" | "public" | "loopback" | "unknown";

export interface StoredAddress {
  url: string;
  kind: StoredAddressKind;
}

export type OfflineReasonCode =
  | "machine-unreachable"
  | "webui-not-running"
  | "opencode-not-running"
  | "certificate"
  | "network-mode"
  | "unknown";

export interface OfflineRecord {
  code: OfflineReasonCode;
  text: string;
  since: number;
  detail?: string;
}

export interface SelfRecord {
  id: string;
  name: string;
  /** Ed25519 identity key pair (base64url SPKI/PKCS8 DER), generated on first use. */
  identityPrivateKey?: string;
  identityPublicKey?: string;
  /** Origins this machine was recently reached at (reverse proxy / Tailscale). */
  observedUrls?: string[];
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
  /** Peer's long-term identity public key (base64url SPKI DER). */
  identityKey: string | null;
  /** How the pair was made. */
  origin: "manual" | "introduced";
  /** Introducer machine id for an introduced pair. */
  introducedBy: string | null;
  /** Addresses the peer advertised over an encrypted link. */
  addresses: StoredAddress[];
  addressesAt: number | null;
  /** Last known offline diagnosis (plain words + since). */
  offline: OfflineRecord | null;
}

/** A deleted peer whose revocation has not been delivered yet. */
export interface RevocationRecord {
  id: string;
  /** Old shared secret, kept only until the peer acknowledges/forgets. */
  secret: string;
  dialUrl: string | null;
  revokedAt: number;
}

export interface UnpairedRecord {
  at: number;
  name: string;
}

export interface GlobalUnpairRecord {
  at: number;
  /** Peers that confirmed this unpair; never replayed to them again. */
  confirmedBy?: string[];
}

export interface AcceptedIntroductionRecord {
  introducerId: string;
  peerId: string;
  identityKey: string;
  at: number;
}

export interface MachineState {
  self: SelfRecord;
  peers: Record<string, PeerRecord>;
  revocations: Record<string, RevocationRecord>;
  /** Machines the user unpaired; never comes back through an introduction. */
  unpaired: Record<string, UnpairedRecord>;
  /** Unpairs chosen "from all my machines" that still need to reach every peer. */
  globalUnpairs: Record<string, GlobalUnpairRecord>;
  /** Introductions this machine already approved (remembered across retries). */
  acceptedIntroductions: Record<string, AcceptedIntroductionRecord>;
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

const ADDRESS_KINDS = new Set(["tailscale", "local", "public", "loopback", "unknown"]);
const OFFLINE_CODES = new Set([
  "machine-unreachable",
  "webui-not-running",
  "opencode-not-running",
  "certificate",
  "network-mode",
  "unknown",
]);

function validAddresses(raw: unknown): StoredAddress[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredAddress[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    if (typeof a.url !== "string" || a.url.length === 0 || a.url.length > 2048) continue;
    const kind = typeof a.kind === "string" && ADDRESS_KINDS.has(a.kind) ? (a.kind as StoredAddressKind) : "unknown";
    if (out.some((x) => x.url === a.url)) continue;
    if (out.length >= 24) break;
    out.push({ url: a.url, kind });
  }
  return out;
}

function validOffline(raw: unknown): OfflineRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.code !== "string" || !OFFLINE_CODES.has(o.code)) return null;
  if (typeof o.text !== "string" || o.text.trim().length === 0) return null;
  return {
    code: o.code as OfflineReasonCode,
    text: o.text.slice(0, 200),
    since: typeof o.since === "number" && Number.isFinite(o.since) ? o.since : Date.now(),
    ...(typeof o.detail === "string" && o.detail ? { detail: o.detail.slice(0, 300) } : {}),
  };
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
    identityKey: typeof p.identityKey === "string" && p.identityKey.length >= 16 ? p.identityKey : null,
    origin: p.origin === "introduced" ? "introduced" : "manual",
    introducedBy: typeof p.introducedBy === "string" && MACHINE_ID_RE.test(p.introducedBy) ? p.introducedBy : null,
    addresses: validAddresses(p.addresses),
    addressesAt: typeof p.addressesAt === "number" ? p.addressesAt : null,
    offline: validOffline(p.offline),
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
  const observedUrls = Array.isArray(rawSelf.observedUrls)
    ? rawSelf.observedUrls.filter((u): u is string => typeof u === "string" && u.length > 0).slice(0, 12)
    : [];
  const self: SelfRecord = {
    id: selfId,
    name: selfName,
    ...(typeof rawSelf.identityPrivateKey === "string" && rawSelf.identityPrivateKey.length > 0
      ? { identityPrivateKey: rawSelf.identityPrivateKey }
      : {}),
    ...(typeof rawSelf.identityPublicKey === "string" && rawSelf.identityPublicKey.length > 0
      ? { identityPublicKey: rawSelf.identityPublicKey }
      : {}),
    ...(observedUrls.length > 0 ? { observedUrls } : {}),
  };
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
  const unpaired: Record<string, UnpairedRecord> = {};
  if (input.unpaired && typeof input.unpaired === "object" && !Array.isArray(input.unpaired)) {
    for (const [id, raw] of Object.entries(input.unpaired as Record<string, unknown>)) {
      if (!MACHINE_ID_RE.test(id) || peers[id]) continue;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const u = raw as Record<string, unknown>;
      unpaired[id] = {
        at: typeof u.at === "number" && Number.isFinite(u.at) ? u.at : Date.now(),
        name: typeof u.name === "string" ? u.name.slice(0, 100) : id,
      };
    }
  }
  let prunedRevocation = false;
  if (input.revocations && typeof input.revocations === "object") {
    for (const raw of Object.values(input.revocations as Record<string, unknown>)) {
      const r = validRevocation(raw);
      if (r && Date.now() - r.revokedAt >= REVOCATION_TTL_MS) prunedRevocation = true;
    }
  }
  const globalUnpairs: Record<string, GlobalUnpairRecord> = {};
  if (input.globalUnpairs && typeof input.globalUnpairs === "object" && !Array.isArray(input.globalUnpairs)) {
    for (const [id, raw] of Object.entries(input.globalUnpairs as Record<string, unknown>)) {
      if (!MACHINE_ID_RE.test(id) || peers[id]) continue;
      const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? obj.at : Date.now();
      const confirmedBy = Array.isArray(obj.confirmedBy)
        ? [...new Set(obj.confirmedBy.filter((v): v is string => typeof v === "string" && MACHINE_ID_RE.test(v)))].slice(0, 64)
        : [];
      globalUnpairs[id] = { at, ...(confirmedBy.length > 0 ? { confirmedBy } : {}) };
    }
  }
  const acceptedIntroductions: Record<string, AcceptedIntroductionRecord> = {};
  if (input.acceptedIntroductions && typeof input.acceptedIntroductions === "object" && !Array.isArray(input.acceptedIntroductions)) {
    let count = 0;
    for (const [key, raw] of Object.entries(input.acceptedIntroductions as Record<string, unknown>)) {
      if (count >= 64) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.introducerId !== "string" || !MACHINE_ID_RE.test(r.introducerId)) continue;
      if (typeof r.peerId !== "string" || !MACHINE_ID_RE.test(r.peerId)) continue;
      if (typeof r.identityKey !== "string" || r.identityKey.length < 16 || r.identityKey.length > 400) continue;
      const derivedKey = `${r.introducerId}|${r.peerId}`;
      if (key !== derivedKey) continue;
      acceptedIntroductions[key] = {
        introducerId: r.introducerId,
        peerId: r.peerId,
        identityKey: r.identityKey,
        at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : Date.now(),
      };
      count++;
    }
  }
  const state: MachineState = { self, peers, revocations, unpaired, globalUnpairs, acceptedIntroductions };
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
