/**
 * Multi-machine coordination for the webui proxy.
 *
 * Identity + paired peers live in one 0600 state file. Pairing is an invite
 * code (hashed in memory, single use, 10 min) exchanged over a transport the
 * rules in transport.ts allow. The joining side dials a WebSocket link,
 * mutually authenticates with HMAC-SHA256 over nonces from both sides, and
 * both sides multiplex HTTP/SSE/WebSocket streams over that one connection.
 * A paired machine is fully trusted except for an explicit deny list.
 */

import type { Server, ServerWebSocket } from "bun";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import {
  SANDBOX,
  clearAuthFailures,
  hostnameOf,
  isLoopbackHostname,
  isWildcardHostname,
  peerIP,
  rateLimitStatus,
  recordAuthFailure,
} from "../auth";
import { INVITE_TTL_MS, PROTOCOL_VERSION, REVOCATION_TTL_MS } from "./constants";
import {
  cachedLoadEnvelope,
  createLoadSampler,
  formatMachineLine,
  machineIsBusy,
  parseLoadPurpose,
  rankMachines,
  sanitizeLoadSnapshot,
  sanitizeReservations,
  RESERVATION_TTL_MS,
  type LoadEnvelope,
  type LoadPurpose,
  type LoadReservation,
  type MachineLoadSnapshot,
  type RankCandidate,
} from "./load";
import { createMoves, type MovesManager } from "./move";
import { writeJsonAtomic } from "./moveState";
import { createRemoteAgents, type RemoteAgentsManager } from "./remoteAgents";

import { createNotesManager, remoteChangedBy, type NotesManager } from "./notes";
import { createChatReader } from "./chatRead";
import {
  checkOutgoingUrl,
  classifyAddress,
  incomingAllowed,
  loadNetworkMode,
  networkModeLabel,
  networkRefusal,
  originAllowed,
  parseNetworkMode,
  saveNetworkMode,
  type LinkOrigin,
  type NetworkMode,
} from "./network";
import {
  deriveIntroductionSecret,
  ensureSelfIdentity,
  introContributionPayload,
  introSecretTranscript,
  isFinalIntroductionDecline,
  newIntroductionEphemeral,
  newNonce,
  signIdentity,
  verifyIdentity,
} from "./mesh";
import {
  Link,
  type IncomingHttpRequest,
  type IncomingWsRequest,
  type LinkHandlers,
  type LinkSocket,
  type WsConn,
  type WsHandlers,
} from "./link";
import {
  MACHINE_ID_RE,
  loadMachineState,
  saveMachineState,
  type MachineState,
  type PeerRecord,
  type RevocationRecord,
  type StoredAddress,
  type StoredAddressKind,
} from "./state";
import {
  checkPeerUrl,
  decodeInvite,
  encodeInvite,
  filterLinkHeaders,
  filterResponseHeaders,
  hashInviteCode,
  isLoopbackHost,
  linkProof,
  proofEquals,
  readBodyLimited,
  toWsUrl,
} from "./transport";

type BunServer = Server<Record<string, unknown>>;
type BunWs = ServerWebSocket<Record<string, unknown>>;

/** Who is asking: filled only by the link layer, never by a request field. */
export interface PeerIdentity {
  id: string;
  encrypted: boolean;
  /** Separate fact: every hop of this request is an encrypted trusted link (notes only). */
  everyHopEncrypted?: boolean;
}

export interface AuthedRouteOpts {
  trusted: boolean;
  peer?: PeerIdentity;
}

export interface MachinesDeps {
  stateFile: string;
  selfInfo: { version: string; platform: string; home: string };
  publicUrl: string | null;
  bindHost: string;
  port: number;
  trustProxy: boolean;
  inviteTtlMs?: number;
  handleRequest: (
    req: Request,
    server: BunServer,
    opts: { trusted: boolean; peer?: PeerIdentity },
  ) => Promise<Response | undefined> | Response | undefined;
  openEngineWebSocket: (path: string, headers: Record<string, string>) => Promise<WebSocket>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
  forwardRemoteEvent: (machineId: string, event: Record<string, unknown>) => void;
  hasBrowserClients: () => boolean;
  /** Whether this proxy's OpenCode engine answers right now. Defaults to true. */
  engineHealthy?: () => Promise<boolean>;
  onPeerLink?: (peerId: string) => void;
  onPeerClose?: (peerId: string) => void;
  onPeerRemoved?: (peerId: string) => void;
}

export interface MachinesManager {
  handlePublicRoute: (req: Request, url: URL, server: BunServer) => Promise<Response | undefined | null> | Response | undefined | null;
  handleAuthedRoute: (
    req: Request,
    url: URL,
    server: BunServer,
    opts: AuthedRouteOpts,
  ) => Promise<Response | undefined | null> | Response | undefined | null;
  onLinkOpen: (ws: BunWs) => void;
  onLinkMessage: (ws: BunWs, data: unknown) => void;
  onLinkClose: (ws: BunWs) => void;
  onMachineWsOpen: (ws: BunWs) => void;
  onMachineWsMessage: (ws: BunWs, data: unknown) => void;
  onMachineWsClose: (ws: BunWs) => void;
  onBrowserClientsChanged: () => void;
  setServer: (server: BunServer) => void;
  getSelfIdentity: () => { id: string; name: string };
  listDirectPeers: () => Array<{ id: string; name: string; online: boolean; encrypted: boolean }>;
  getPeerLinkInfo: (peerId: string) => { known: boolean; online: boolean; encrypted: boolean; name: string };
  getPeerSecret: (peerId: string) => string | null;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
}

interface InviteEntry {
  key: string;
  hash: Buffer;
  expiresAt: number;
}

interface PeerInfo {
  name: string | null;
  version: string | null;
  platform: string | null;
  home: string | null;
  identityKey?: string | null;
}

interface IncomingConn {
  ws: BunWs;
  socket: LinkSocket;
  /** Real socket address (or forwarded one behind trustProxy) that opened the link. */
  address: string;
  peerId: string | null;
  secret: string | null;
  nonceC: string | null;
  expectedProof: string | null;
  helloInfo: PeerInfo | null;
  encrypted: boolean;
  revoking: boolean;
  link: Link | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface RelayedPeer {
  id: string;
  name: string;
  online: boolean;
  /** The relay's own link to this machine is encrypted. */
  encrypted: boolean;
}

interface LinkRoute {
  url: string;
  kind: StoredAddressKind;
  at: number;
}

interface DialCandidate {
  url: string;
  kind: StoredAddressKind;
  encrypted: boolean;
  addresses: string[];
}

interface DialAttempt {
  link: Link | null;
  error?: string;
  code?:
    | "machine-unreachable"
    | "webui-not-running"
    | "opencode-not-running"
    | "certificate"
    | "network-mode"
    | "unknown";
  detail?: string;
  stopLoop?: boolean;
}

interface IntroSide {
  id: string;
  name: string;
}

interface IntroReply {
  from: string;
  name: string;
  identityKey: string;
  ephemeralKey: string;
  nonce: string;
  signature: string;
  addresses: StoredAddress[];
}

interface IntroSession {
  introId: string;
  a: IntroSide;
  c: IntroSide;
  replies: Map<string, IntroReply>;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (ok: boolean, error?: string) => void;
}

interface PendingIntroOffer {
  introId: string;
  introducerId: string;
  introducerName: string;
  peerId: string;
  peerName: string;
  peerIdentityKey: string;
  peerAddresses: StoredAddress[];
  privateKey: string;
  publicKey: string;
  nonce: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

type ConnectNoticeBy =
  | { kind: "you" }
  | { kind: "agent"; chatTitle: string | null }
  | { kind: "introduced"; machineName: string | null };

interface ConnectNoticeRecord {
  id: string;
  machineId: string;
  machineName: string;
  at: number;
  encrypted: boolean;
  by: ConnectNoticeBy | null;
}

function connectNoticesPathFor(stateFile: string): string {
  const base = stateFile.split("/").pop() || "machines.json";
  return join(dirname(stateFile), base.replace(/^machines/, "connect-notices"));
}

function parseConnectNoticeBy(raw: unknown): ConnectNoticeBy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === "you") return { kind: "you" };
  if (r.kind === "agent") {
    const title = typeof r.chatTitle === "string" ? r.chatTitle.trim().slice(0, 200) : "";
    return { kind: "agent", chatTitle: title || null };
  }
  if (r.kind === "introduced") {
    const name = typeof r.machineName === "string" ? r.machineName.trim().slice(0, 100) : "";
    return { kind: "introduced", machineName: name || null };
  }
  return null;
}

function loadConnectNotices(path: string): ConnectNoticeRecord[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const rawList = parsed && typeof parsed === "object" && Array.isArray(parsed.notices) ? parsed.notices : [];
    const out: ConnectNoticeRecord[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const n = item as Record<string, unknown>;
      if (typeof n.id !== "string" || n.id.length === 0 || n.id.length > 80) continue;
      if (typeof n.machineId !== "string" || !MACHINE_ID_RE.test(n.machineId)) continue;
      if (typeof n.machineName !== "string" || n.machineName.trim().length === 0) continue;
      if (out.some((existing) => existing.machineId === n.machineId)) continue;
      out.push({
        id: n.id,
        machineId: n.machineId,
        machineName: n.machineName.trim().slice(0, 100),
        at: typeof n.at === "number" && Number.isFinite(n.at) ? n.at : Date.now(),
        encrypted: n.encrypted === true,
        by: parseConnectNoticeBy(n.by),
      });
    }
    return out;
  } catch {
    return [];
  }
}

interface BrowserWsBridge {
  ws: BunWs;
  targetId: string;
  path: string;
  headers: Record<string, string>;
  peer?: PeerIdentity;
  closed: boolean;
  queue: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Uint8Array }>;
  conn?: WsConn;
  engine?: WebSocket;
}

export function isDeniedOverLink(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (path === "/api/webui/settings" && m === "PUT") return true;
  if (path === "/api/webui/settings/restart") return true;
  if (path === "/login" || path.startsWith("/api/auth/")) return true;
  if (path === "/api/webui/update" && m === "POST") return true;
  if (path === "/api/webui/telemetry" && m === "PUT") return true;
  if (path === "/api/webui/machines" || path.startsWith("/api/webui/machines/")) return true;
  if (path === "/api/webui/approvals" || path.startsWith("/api/webui/approvals/")) {
    return true;
  }
  if (
    (path === "/api/webui/shared-settings" || path.startsWith("/api/webui/shared-settings/")) &&
    !path.startsWith("/api/webui/shared-settings/peer/")
  ) {
    return true;
  }
  if (
    (path === "/api/webui/shared-accounts" || path.startsWith("/api/webui/shared-accounts/")) &&
    !path.startsWith("/api/webui/shared-accounts/peer/")
  ) {
    return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validNonce(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 16 || v.length > 128) return false;
  try {
    const b = Buffer.from(v, "base64url");
    return b.length >= 16 && b.length <= 64;
  } catch {
    return false;
  }
}

function normalizeWsData(data: unknown): unknown {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return data;
}

function asBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function parsePeerInfo(raw: Record<string, unknown>): PeerInfo {
  const str = (v: unknown, max: number): string | null => {
    if (typeof v !== "string") return null;
    const trimmed = v.trim();
    if (trimmed.length === 0 || trimmed.length > max) return null;
    return trimmed;
  };
  return {
    name: str(raw.name, 100),
    version: str(raw.appVersion ?? raw.version, 100),
    platform: str(raw.platform, 100),
    home: str(raw.home, 512),
    identityKey: str(raw.identityKey, 400),
  };
}

function applyPeerInfo(peer: PeerRecord, info: PeerInfo): boolean {
  let changed = false;
  if (info.name && peer.name !== info.name) {
    peer.name = info.name;
    changed = true;
  }
  if (info.version && peer.version !== info.version) {
    peer.version = info.version;
    changed = true;
  }
  if (info.platform && peer.platform !== info.platform) {
    peer.platform = info.platform;
    changed = true;
  }
  if (info.home && peer.home !== info.home) {
    peer.home = info.home;
    changed = true;
  }
  if (info.identityKey && !peer.identityKey) {
    peer.identityKey = info.identityKey;
    changed = true;
  }
  return changed;
}

function addressKindForUrl(raw: string): StoredAddressKind {
  try {
    const u = new URL(raw);
    const kind = classifyAddress(u.hostname);
    if (kind === "unknown") return "public";
    return kind;
  } catch {
    return "unknown";
  }
}

function cleanAddressList(raw: unknown, allowLoopback = false): StoredAddress[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredAddress[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    if (typeof a.url !== "string") continue;
    const trimmed = a.url.trim().replace(/\/+$/, "");
    if (!trimmed || trimmed.length > 2048) continue;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (u.username || u.password) continue;
    } catch {
      continue;
    }
    if (out.some((x) => x.url === trimmed)) continue;
    const kind = addressKindForUrl(trimmed);
    // A loopback address means nothing to another machine: it would dial itself.
    // Only test instances (loopback transport, flagged as encrypted) exchange them.
    if (kind === "loopback" && !allowLoopback) continue;
    out.push({ url: trimmed, kind });
    if (out.length >= 24) break;
  }
  return out;
}

function wrapServerWs(ws: BunWs): LinkSocket {
  return {
    send(data) {
      try {
        ws.send(data);
      } catch {
        /* socket closed */
      }
    },
    close(code, reason) {
      try {
        ws.close(code, reason);
      } catch {
        /* already closed */
      }
    },
  };
}

function wrapClientWs(ws: WebSocket): LinkSocket {
  return {
    send(data) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(data as unknown as ArrayBuffer);
        } catch {
          /* socket closed */
        }
      }
    },
    close(code, reason) {
      try {
        ws.close(code, reason);
      } catch {
        /* already closed */
      }
    },
  };
}

export function createMachines(deps: MachinesDeps): MachinesManager {
  const state: MachineState = loadMachineState(deps.stateFile);
  const inviteTtlMs = deps.inviteTtlMs && deps.inviteTtlMs > 0 ? deps.inviteTtlMs : INVITE_TTL_MS;
  const bindName = hostnameOf(deps.bindHost) || deps.bindHost;
  const testLoopbackEncrypted =
    process.env.WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED === "1" &&
    SANDBOX() &&
    isLoopbackHostname(bindName);
  const checkDialUrl = (raw: string) => checkPeerUrl(raw, { testLoopbackEncrypted });

  const identity = ensureSelfIdentity(state.self.identityPrivateKey);
  if (state.self.identityPrivateKey !== identity.privateKey || state.self.identityPublicKey !== identity.publicKey) {
    state.self.identityPrivateKey = identity.privateKey;
    state.self.identityPublicKey = identity.publicKey;
    saveMachineState(deps.stateFile, state);
  }

  let networkMode: NetworkMode = loadNetworkMode(deps.stateFile);

  // Never keep a stored "encrypted: true" that this connection cannot prove:
  // dial-side peers are rechecked against their URL, accepting-side peers are
  // cleared until the next authenticated link connect refreshes the flag.
  let encryptionNormalized = false;
  for (const peer of Object.values(state.peers)) {
    const verified = peer.dialUrl ? checkDialUrl(peer.dialUrl) : null;
    const encrypted = verified?.ok === true && verified.encrypted === true;
    if (peer.encrypted !== encrypted) {
      peer.encrypted = encrypted;
      encryptionNormalized = true;
    }
    if (!testLoopbackEncrypted && peer.addresses.some((a) => a.kind === "loopback")) {
      peer.addresses = peer.addresses.filter((a) => a.kind !== "loopback");
      encryptionNormalized = true;
    }
  }
  if (encryptionNormalized) saveMachineState(deps.stateFile, state);

  const connectNoticesFile = connectNoticesPathFor(deps.stateFile);
  let connectNotices = loadConnectNotices(connectNoticesFile);
  const invites = new Map<string, InviteEntry>();
  const linksByPeer = new Map<string, Link>();
  const linkOrigins = new Map<string, LinkOrigin>();
  const linkRoutes = new Map<string, LinkRoute>();
  const routeProbes = new Set<string>();
  const routeProbeAfter = new Map<string, number>();
  const routeProbeFailures = new Map<string, number>();
  let lastAdvertisedJson = "";
  const relayedVia = new Map<string, Map<string, RelayedPeer>>();
  const announcedPeers = new Map<string, Set<string>>();
  const incomingConns = new Map<object, IncomingConn>();
  const dialLoops = new Set<string>();
  const revocationLoops = new Set<string>();
  const pendingUnpairAcks = new Map<Link, () => void>();
  const remoteSubs = new Map<string, { controller: AbortController; link: Link; target?: string }>();
  const peerLoads = new Map<string, { load: MachineLoadSnapshot; receivedAt: number }>();
  const localReservations = new Map<string, LoadReservation>();
  const peerReservations = new Map<string, LoadReservation[]>();
  const sessionParents = new Map<string, string | null>();
  const browserWs = new Map<object, BrowserWsBridge>();
  const introSessions = new Map<string, IntroSession>();
  const pendingIntroOffers = new Map<string, PendingIntroOffer>();
  const meshIntroAttempts = new Map<
    string,
    { state: "inflight" | "done" | "failed" | "declined"; at: number; failures: number; nextAt: number }
  >();
  let introRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const INTRO_RETRY_DELAYS = [60_000, 300_000, 900_000];
  const peerEngineOk = new Map<string, boolean>();
  const relayedOfflineSince = new Map<string, number>();
  const localUnpaired = new Map<string, string>();
  let localEngineOk = true;
  let engineProbeBusy = false;
  let server: BunServer | null = null;
  let disposed = false;
  let lastMachinesJSON = "";
  let moves: MovesManager | null = null;
  let remoteAgents: RemoteAgentsManager | null = null;
  for (const [id, u] of Object.entries(state.unpaired)) localUnpaired.set(id, u.name);

  const selfInfo = () => {
    return {
      id: state.self.id,
      name: state.self.name,
      version: deps.selfInfo.version,
      platform: deps.selfInfo.platform,
      home: deps.selfInfo.home,
    };
  };

  function save(): void {
    saveMachineState(deps.stateFile, state);
  }

  function markUnpaired(id: string, name: string): void {
    if (!MACHINE_ID_RE.test(id)) return;
    localUnpaired.set(id, name || id);
    state.unpaired[id] = { at: Date.now(), name: (name || id).slice(0, 100) };
  }

  function clearUnpaired(id: string): boolean {
    if (!state.unpaired[id] && !localUnpaired.has(id)) return false;
    delete state.unpaired[id];
    localUnpaired.delete(id);
    return true;
  }

  function rememberOrigin(origin: string | null | undefined): void {
    if (!origin) return;
    let normalized = origin.trim().replace(/\/+$/, "");
    try {
      const u = new URL(normalized);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      normalized = u.origin;
    } catch {
      return;
    }
    if (!normalized) return;
    const prev = state.self.observedUrls ?? [];
    if (prev.includes(normalized)) return;
    const newKind = addressKindForUrl(normalized);
    const kept = newKind === "loopback"
      ? prev.filter((u) => addressKindForUrl(u) !== "loopback")
      : prev;
    const next = [normalized, ...kept].slice(0, 12);
    state.self.observedUrls = next;
    save();
    broadcastAdvertisedAddresses();
  }

  /** Local addresses this machine can advertise to peers, classified by kind. */
  function collectLocalAddresses(extraOrigins: string[] = []): StoredAddress[] {
    const urls: string[] = [];
    const add = (u: string | null | undefined): void => {
      if (!u) return;
      const normalized = u.trim().replace(/\/+$/, "");
      if (normalized && !urls.includes(normalized)) urls.push(normalized);
    };
    add(deps.publicUrl);
    for (const o of extraOrigins) add(o);
    for (const o of state.self.observedUrls ?? []) add(o);
    const bind = hostnameOf(deps.bindHost);
    const wildcard = isWildcardHostname(deps.bindHost) || isWildcardHostname(bind);
    const loopbackBind = isLoopbackHostname(bind);
    if (!loopbackBind || wildcard) {
      const ifaces = networkInterfaces();
      for (const entries of Object.values(ifaces)) {
        if (!entries) continue;
        for (const entry of entries) {
          if (entry.internal) continue;
          const addr = entry.address;
          if (addr === "127.0.0.1" || addr === "::1" || addr.startsWith("127.")) continue;
          if (!wildcard && addr.toLowerCase() !== bind.toLowerCase()) continue;
          if (entry.family === "IPv6") {
            if (wildcard && bind === "0.0.0.0") continue;
            add(`http://[${addr}]:${deps.port}`);
          } else {
            add(`http://${addr}:${deps.port}`);
          }
        }
      }
    }
    const out: StoredAddress[] = [];
    for (const url of urls) {
      try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") continue;
        const kind = addressKindForUrl(url);
        if (kind === "unknown") continue;
        if (kind === "loopback" && !testLoopbackEncrypted) continue;
        if (out.some((a) => a.url === url)) continue;
        out.push({ url, kind });
      } catch {
        /* ignore malformed */
      }
    }
    return out;
  }

  function connectAddresses(req: Request, url: URL): {
    self: { id: string; name: string };
    mode: NetworkMode;
    addresses: Array<{
      url: string;
      kind: StoredAddressKind;
      kindLabel: string;
      reachable: boolean;
      encrypted: boolean;
    }>;
    hiddenCount: number;
  } {
    const kindLabel = (kind: StoredAddressKind): string => {
      if (kind === "tailscale") return "Tailscale";
      if (kind === "local") return "This network";
      if (kind === "public") return "Public";
      if (kind === "loopback") return "This machine";
      return "Other";
    };
    const kindOffered = (kind: StoredAddressKind): boolean => {
      if (kind === "loopback") return true;
      if (networkMode === "all") return true;
      if (networkMode === "tailscale") return kind === "tailscale";
      return kind === "local";
    };
    const origin = requestOrigin(req, url);
    const entries = new Map<string, { url: string; kind: StoredAddressKind; reachable: boolean }>();
    const add = (raw: string | null | undefined, reachable: boolean): void => {
      if (!raw) return;
      const normalized = raw.trim().replace(/\/+$/, "");
      if (!normalized) return;
      try {
        const u = new URL(normalized);
        if (u.protocol !== "http:" && u.protocol !== "https:") return;
        if (u.username || u.password) return;
      } catch {
        return;
      }
      if (entries.has(normalized)) return;
      entries.set(normalized, { url: normalized, kind: addressKindForUrl(normalized), reachable });
    };
    add(deps.publicUrl, true);
    add(origin, true);
    for (const observed of state.self.observedUrls ?? []) add(observed, true);
    const bind = hostnameOf(deps.bindHost);
    const wildcard = isWildcardHostname(deps.bindHost) || isWildcardHostname(bind);
    const loopbackBind = isLoopbackHostname(bind);
    const ifaces = networkInterfaces();
    for (const ifEntries of Object.values(ifaces)) {
      if (!ifEntries) continue;
      for (const entry of ifEntries) {
        if (entry.internal) continue;
        const addr = entry.address;
        if (addr === "127.0.0.1" || addr === "::1" || addr.startsWith("127.")) continue;
        const hostPort = entry.family === "IPv6" && !addr.startsWith("::ffff:") ? `[${addr}]` : addr;
        const reachable =
          wildcard || (!loopbackBind && addr.toLowerCase() === bind.toLowerCase());
        add(`http://${hostPort}:${deps.port}`, reachable);
      }
    }
    let hiddenCount = 0;
    const addresses: Array<{
      url: string;
      kind: StoredAddressKind;
      kindLabel: string;
      reachable: boolean;
      encrypted: boolean;
    }> = [];
    for (const entry of entries.values()) {
      if (!kindOffered(entry.kind)) {
        hiddenCount++;
        continue;
      }
      const check = checkPeerUrl(entry.url, { testLoopbackEncrypted });
      addresses.push({
        url: entry.url,
        kind: entry.kind,
        kindLabel: kindLabel(entry.kind),
        reachable: entry.reachable,
        encrypted: check.ok === true && check.encrypted === true,
      });
    }
    addresses.sort((a, b) => {
      const rank = addressRank(a.kind) - addressRank(b.kind);
      if (rank !== 0) return rank;
      if (a.reachable !== b.reachable) return a.reachable ? -1 : 1;
      return a.url.localeCompare(b.url);
    });
    return {
      self: { id: state.self.id, name: state.self.name },
      mode: networkMode,
      addresses,
      hiddenCount,
    };
  }

  function notifyChanged(): void {
    remoteAgents?.sync();
    const json = JSON.stringify(listPayload());
    if (json === lastMachinesJSON) return;
    lastMachinesJSON = json;
    deps.emitEvent({ type: "webui.machines.changed", data: {} });
  }

  function saveConnectNotices(): void {
    writeJsonAtomic(connectNoticesFile, { version: 1, notices: connectNotices });
  }

  // A notice exists only while its machine is still paired.
  {
    const kept = connectNotices.filter((n) => !!state.peers[n.machineId]);
    if (kept.length !== connectNotices.length) {
      connectNotices = kept;
      saveConnectNotices();
    }
  }

  function addConnectNotice(
    machine: { id: string; name: string },
    encrypted: boolean,
    by: ConnectNoticeBy | null,
  ): void {
    connectNotices = connectNotices.filter((n) => n.machineId !== machine.id);
    connectNotices.push({
      id: "cn_" + randomBytes(12).toString("base64url"),
      machineId: machine.id,
      machineName: machine.name.trim().slice(0, 100) || machine.id,
      at: Date.now(),
      encrypted,
      by,
    });
    if (connectNotices.length > 20) connectNotices = connectNotices.slice(connectNotices.length - 20);
    saveConnectNotices();
    notifyChanged();
  }

  function removeConnectNoticeForMachine(machineId: string): void {
    const next = connectNotices.filter((n) => n.machineId !== machineId);
    if (next.length === connectNotices.length) return;
    connectNotices = next;
    saveConnectNotices();
  }

  function dismissConnectNotice(id: string): boolean {
    const next = connectNotices.filter((n) => n.id !== id);
    if (next.length === connectNotices.length) return false;
    connectNotices = next;
    saveConnectNotices();
    notifyChanged();
    return true;
  }

  function syncConnectNoticeEncryption(machineId: string, encrypted: boolean): void {
    let changed = false;
    for (const n of connectNotices) {
      if (n.machineId === machineId && n.encrypted !== encrypted) {
        n.encrypted = encrypted;
        changed = true;
      }
    }
    if (changed) saveConnectNotices();
  }

  function revocationActive(rev: RevocationRecord, now = Date.now()): boolean {
    return (
      state.revocations[rev.id] === rev &&
      !state.peers[rev.id] &&
      now - rev.revokedAt < REVOCATION_TTL_MS
    );
  }

  function pruneExpiredRevocations(now = Date.now()): boolean {
    let changed = false;
    for (const [id, rev] of Object.entries(state.revocations)) {
      if (now - rev.revokedAt >= REVOCATION_TTL_MS) {
        delete state.revocations[id];
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function relayedMachines(): Map<string, RelayedPeer & { via: string; everyHopEncrypted: boolean }> {
    const out = new Map<string, RelayedPeer & { via: string; everyHopEncrypted: boolean }>();
    for (const [via, map] of relayedVia) {
      const viaLink = linksByPeer.get(via);
      if (!viaLink) continue;
      for (const [id, p] of map) {
        if (id === state.self.id || state.peers[id] || localUnpaired.has(id)) continue;
        const entry = { ...p, via, everyHopEncrypted: viaLink.encrypted === true && p.encrypted === true };
        const prev = out.get(id);
        if (!prev) out.set(id, entry);
        else if (p.online && !prev.online) out.set(id, entry);
      }
    }
    return out;
  }

  function listPayload() {
    const machines: Array<Record<string, unknown>> = [];
    for (const peer of Object.values(state.peers)) {
      const link = linksByPeer.get(peer.id);
      const online = !!link && isLinkAllowed(link);
      const offline = online
        ? peer.offline
        : peer.offline ?? {
            code: "machine-unreachable",
            text: "machine not reachable",
            since: peer.lastSeen ?? peer.addressesAt ?? Date.now(),
          };
      const engineOk = online ? peerEngineOk.get(peer.id) ?? null : null;
      machines.push({
        id: peer.id,
        name: peer.name,
        online,
        via: null,
        encrypted: online && link?.encrypted === true,
        everyHopEncrypted: online && link?.encrypted === true,
        version: peer.version,
        platform: peer.platform,
        home: peer.home,
        lastSeen: peer.lastSeen,
        addresses: peer.addresses,
        route: linkRoutes.get(peer.id) ?? null,
        offline,
        engineOk,
        direct: true,
      });
    }
    for (const p of relayedMachines().values()) {
      const viaName = state.peers[p.via]?.name ?? p.via;
      const online = p.online;
      if (online) relayedOfflineSince.delete(p.id);
      else if (!relayedOfflineSince.has(p.id)) relayedOfflineSince.set(p.id, Date.now());
      const offline = online
        ? null
        : {
            code: "machine-unreachable",
            text: `machine not reachable through ${viaName}`,
            since: relayedOfflineSince.get(p.id) ?? Date.now(),
          };
      machines.push({
        id: p.id,
        name: p.name,
        online,
        via: p.via,
        encrypted: false,
        everyHopEncrypted: p.everyHopEncrypted,
        version: null,
        platform: null,
        home: null,
        lastSeen: null,
        addresses: [],
        route: null,
        offline,
        engineOk: null,
        direct: false,
        viaName,
        viaReason: online
          ? "no direct connection yet (waiting for introduction approval or no direct address reachable)"
          : undefined,
      });
    }
    machines.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const notices = connectNotices
      .slice()
      .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
      .map((n) => ({ ...n, by: n.by ? { ...n.by } : null }));
    return {
      self: { ...selfInfo(), networkMode },
      machines,
      connectNotices: notices,
    };
  }

  function isLinkAllowed(link: Link): boolean {
    return originAllowed(networkMode, linkOrigins.get(link.peerId));
  }

  function cutPeersForMode(mode: NetworkMode): Array<{ id: string; name: string; relayed?: boolean }> {
    const out = new Map<string, { id: string; name: string; relayed?: boolean }>();
    for (const peer of Object.values(state.peers)) {
      const link = linksByPeer.get(peer.id);
      if (!link) continue;
      if (!originAllowed(mode, linkOrigins.get(peer.id))) {
        out.set(peer.id, { id: peer.id, name: peer.name });
      }
    }
    for (const [via, map] of relayedVia) {
      if (!out.has(via)) continue;
      for (const [id, p] of map) {
        if (p.online && !out.has(id)) out.set(id, { id, name: p.name, relayed: true });
      }
    }
    return [...out.values()];
  }

  async function applyNetworkMode(mode: NetworkMode): Promise<{
    changed: boolean;
    dropped: Array<{ id: string; name: string; relayed?: boolean }>;
  }> {
    const changed = mode !== networkMode;
    const dropped = cutPeersForMode(mode);
    if (changed) {
      networkMode = mode;
      saveNetworkMode(deps.stateFile, mode);
    }
    const cutIds: string[] = [];
    for (const peer of Object.values(state.peers)) {
      const link = linksByPeer.get(peer.id);
      if (!link) continue;
      if (!originAllowed(mode, linkOrigins.get(peer.id))) {
        cutIds.push(peer.id);
        link.close(4003, "not allowed by network mode");
      }
    }
    for (const id of cutIds) notePeerOffline(id, "network-mode");
    if (changed) {
      for (const peer of Object.values(state.peers)) {
        if (!canDialPeer(peer)) continue;
        const { candidates, failures } = await getDialCandidates(peer, peer.encrypted === true);
        if (candidates.length > 0) startDial(peer.id);
        else if (failures.length > 0 && failures.every((f) => f.reason === "network-mode")) {
          notePeerOffline(peer.id, "network-mode");
        }
      }
      for (const rev of Object.values(state.revocations)) {
        if (!rev.dialUrl) continue;
        const check = await checkOutgoingUrl(rev.dialUrl, networkMode, { testLoopbackEncrypted });
        if (check.ok || check.reason === "lookup") startRevocationLoop(rev.id);
      }
    }
    notifyChanged();
    return { changed, dropped };
  }

  const notes: NotesManager = createNotesManager({
    stateFile: deps.stateFile,
    home: deps.selfInfo.home,
    self: () => ({ id: state.self.id, name: state.self.name }),
    machines: () => {
      const list = listPayload();
      const viaName = (via: unknown): string => {
        if (typeof via !== "string" || !via) return "";
        return state.peers[via]?.name ?? via;
      };
      return [
        { id: state.self.id, name: state.self.name, online: true, self: true, encrypted: true, everyHopEncrypted: true, via: null, viaName: "" },
        ...list.machines.map((m) => ({
          id: String(m.id),
          name: String(m.name ?? m.id),
          online: m.online === true,
          self: false,
          encrypted: m.encrypted === true,
          everyHopEncrypted: m.everyHopEncrypted === true,
          via: typeof m.via === "string" ? m.via : null,
          viaName: viaName(m.via),
        })),
      ];
    },
    peerFetch: (machineId, path, init) => peerFetch(machineId, path, init),
    onLocalChange: () => {
      const msg = noteControlMessage();
      for (const link of linksByPeer.values()) {
        if (link.encrypted === true) link.sendControl(msg);
      }
    },
  });
  notes.prunePeers(Object.keys(state.peers));
  const chatReader = createChatReader({
    localRequest,
    peerFetch,
    self: () => ({ id: state.self.id, name: state.self.name }),
    machines: () =>
      listPayload().machines.map((m) => ({
        id: String(m.id),
        name: String(m.name ?? m.id),
        online: m.online === true,
        encrypted: m.encrypted === true,
        everyHopEncrypted: m.everyHopEncrypted === true,
      })),
  });

  function noteControlMessage(): Record<string, unknown> {
    return { t: "note", from: state.self.id, ...notes.snapshotForPeer() };
  }

  function sendNoteToLink(link: Link): void {
    if (link.encrypted !== true) return;
    link.sendControl(noteControlMessage());
  }

  function broadcastPeersToAll(): void {
    for (const link of linksByPeer.values()) {
      const list = Object.values(state.peers)
        .filter((p) => p.id !== link.peerId)
        .map((p) => ({ id: p.id, name: p.name, online: linksByPeer.has(p.id), encrypted: linksByPeer.get(p.id)?.encrypted === true }));
      link.sendControl({ t: "peers", list });
    }
  }

  function sendSelfUpdateToAll(): void {
    const msg = {
      t: "self",
      id: state.self.id,
      name: state.self.name,
      appVersion: deps.selfInfo.version,
      platform: deps.selfInfo.platform,
      home: deps.selfInfo.home,
      identityKey: state.self.identityPublicKey,
    };
    for (const link of linksByPeer.values()) link.sendControl(msg);
  }

  function sendAddressesToLink(link: Link): void {
    if (link.encrypted !== true) return;
    const list = collectLocalAddresses();
    lastAdvertisedJson = JSON.stringify(list);
    link.sendControl({ t: "addresses", list });
  }

  function broadcastAdvertisedAddresses(): void {
    const list = collectLocalAddresses();
    const json = JSON.stringify(list);
    if (json === lastAdvertisedJson) return;
    lastAdvertisedJson = json;
    for (const link of linksByPeer.values()) {
      if (link.encrypted === true) link.sendControl({ t: "addresses", list });
    }
    // Own addresses changed: start route probing fresh.
    routeProbeAfter.clear();
    routeProbeFailures.clear();
    for (const peer of Object.values(state.peers)) evaluatePeerRoute(peer.id);
    notifyChanged();
  }

  function addressRank(kind: StoredAddressKind): number {
    if (kind === "tailscale") return 0;
    if (kind === "local") return 1;
    if (kind === "public") return 2;
    return 3;
  }

  function isEncryptedAddress(url: string): boolean {
    const check = checkDialUrl(url);
    return check.ok === true && check.encrypted === true;
  }

  // Encrypted routes always sort before plain ones, then by address kind.
  function compareCandidate(
    a: { url: string; kind: StoredAddressKind; encrypted: boolean },
    b: { url: string; kind: StoredAddressKind; encrypted: boolean },
  ): number {
    if (a.encrypted !== b.encrypted) return a.encrypted ? -1 : 1;
    const rank = addressRank(a.kind) - addressRank(b.kind);
    if (rank !== 0) return rank;
    return a.url.localeCompare(b.url);
  }

  function pickBestDialUrl(addresses: StoredAddress[], encryptedOnly = false): string | null {
    let best: { url: string; kind: StoredAddressKind; encrypted: boolean } | null = null;
    for (const a of addresses) {
      const encrypted = isEncryptedAddress(a.url);
      if (encryptedOnly && !encrypted) continue;
      const cand = { url: a.url, kind: a.kind, encrypted };
      if (!best || compareCandidate(cand, best) < 0) best = cand;
    }
    return best?.url ?? null;
  }

  function validateIntroReply(raw: Record<string, unknown>, expectedFrom: string): IntroReply | null {
    if (raw.from !== expectedFrom) return null;
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 100) : "";
    const identityKey = typeof raw.identityKey === "string" ? raw.identityKey : "";
    const ephemeralKey = typeof raw.ephemeralKey === "string" ? raw.ephemeralKey : "";
    const nonce = typeof raw.nonce === "string" ? raw.nonce : "";
    const signature = typeof raw.signature === "string" ? raw.signature : "";
    if (!name || !identityKey || !ephemeralKey || !nonce || !signature) return null;
    if (ephemeralKey.length > 300 || signature.length > 400) return null;
    const addresses = cleanAddressList(raw.addresses, testLoopbackEncrypted);
    return { from: expectedFrom, name, identityKey, ephemeralKey, nonce, signature, addresses };
  }

  function verifyIntroContribution(reply: IntroReply, ownId: string, ownKey: string, introId: string, introducerId: string): boolean {
    const payload = introContributionPayload({
      introId,
      introducerId,
      selfId: reply.from,
      peerId: ownId,
      selfIdentityKey: reply.identityKey,
      peerIdentityKey: ownKey,
      ephemeralKey: reply.ephemeralKey,
      nonce: reply.nonce,
    });
    return verifyIdentity(reply.identityKey, payload, reply.signature);
  }

  async function refreshLocalEngineHealth(force = false): Promise<void> {
    if (engineProbeBusy || disposed) return;
    engineProbeBusy = true;
    try {
      const ok = deps.engineHealthy ? await deps.engineHealthy().catch(() => false) : true;
      const changed = ok !== localEngineOk;
      localEngineOk = ok;
      if (changed || force) {
        for (const link of linksByPeer.values()) link.sendControl({ t: "engine", ok });
      }
    } finally {
      engineProbeBusy = false;
    }
  }

  function introApprovalKey(introducerId: string, peerId: string): string {
    return `${introducerId}|${peerId}`;
  }

  function isIntroApproved(introducerId: string, peerId: string, identityKey: string): boolean {
    const rec = state.acceptedIntroductions[introApprovalKey(introducerId, peerId)];
    return !!rec && rec.identityKey === identityKey;
  }

  function rememberApprovedIntroduction(introducerId: string, peerId: string, identityKey: string): void {
    const keys = Object.keys(state.acceptedIntroductions);
    if (keys.length >= 64 && !state.acceptedIntroductions[introApprovalKey(introducerId, peerId)]) {
      keys.sort(
        (a, b) => state.acceptedIntroductions[a]!.at - state.acceptedIntroductions[b]!.at,
      );
      delete state.acceptedIntroductions[keys[0]!];
    }
    state.acceptedIntroductions[introApprovalKey(introducerId, peerId)] = {
      introducerId,
      peerId,
      identityKey,
      at: Date.now(),
    };
  }

  function clearAcceptedIntroductions(machineId: string): boolean {
    let changed = false;
    for (const [key, rec] of Object.entries(state.acceptedIntroductions)) {
      if (rec.peerId === machineId || rec.introducerId === machineId) {
        delete state.acceptedIntroductions[key];
        changed = true;
      }
    }
    return changed;
  }

  function pairAnnouncedEachOther(aId: string, cId: string): boolean {
    return announcedPeers.get(aId)?.has(cId) === true && announcedPeers.get(cId)?.has(aId) === true;
  }

  function introBackoff(failures: number): number {
    return INTRO_RETRY_DELAYS[Math.min(Math.max(failures - 1, 0), INTRO_RETRY_DELAYS.length - 1)]!;
  }

  function armIntroRetry(at: number): void {
    if (introRetryTimer) clearTimeout(introRetryTimer);
    introRetryTimer = setTimeout(() => {
      introRetryTimer = null;
      scheduleMeshIntroductions();
    }, Math.max(250, at - Date.now()));
    introRetryTimer.unref?.();
  }

  function scheduleMeshIntroductions(): void {
    if (disposed) return;
    const eligible = Object.values(state.peers).filter((p) => {
      if (localUnpaired.has(p.id)) return false;
      if (!p.identityKey) return false;
      const link = linksByPeer.get(p.id);
      return !!link && link.encrypted === true && isLinkAllowed(link);
    });
    let earliest: number | null = null;
    for (let i = 0; i < eligible.length; i++) {
      for (let j = i + 1; j < eligible.length; j++) {
        const a = eligible[i]!;
        const c = eligible[j]!;
        const key = [a.id, c.id].sort().join("|");
        if (pairAnnouncedEachOther(a.id, c.id)) {
          meshIntroAttempts.delete(key);
          continue;
        }
        const prev = meshIntroAttempts.get(key);
        const now = Date.now();
        if (prev) {
          if (prev.state === "declined") continue;
          if (prev.state === "inflight" && now - prev.at < 25_000) continue;
          if (prev.nextAt > now) {
            earliest = earliest === null ? prev.nextAt : Math.min(earliest, prev.nextAt);
            continue;
          }
        }
        const failures = prev?.failures ?? 0;
        const first = a.id < c.id ? a : c;
        const second = a.id < c.id ? c : a;
        meshIntroAttempts.set(key, { state: "inflight", at: now, failures, nextAt: 0 });
        void startIntroduction(first.id, second.id)
          .then((res) => {
            const count = failures + 1;
            if (res.ok) {
              meshIntroAttempts.set(key, {
                state: "done",
                at: Date.now(),
                failures: count,
                nextAt: Date.now() + introBackoff(count),
              });
            } else if (isFinalIntroductionDecline(res.error)) {
              meshIntroAttempts.set(key, { state: "declined", at: Date.now(), failures: count, nextAt: Infinity });
            } else {
              meshIntroAttempts.set(key, {
                state: "failed",
                at: Date.now(),
                failures: count,
                nextAt: Date.now() + introBackoff(count),
              });
            }
            scheduleMeshIntroductions();
          })
          .catch(() => {
            const count = failures + 1;
            meshIntroAttempts.set(key, {
              state: "failed",
              at: Date.now(),
              failures: count,
              nextAt: Date.now() + introBackoff(count),
            });
            scheduleMeshIntroductions();
          });
      }
    }
    if (earliest !== null) armIntroRetry(earliest);
    else if (introRetryTimer) {
      clearTimeout(introRetryTimer);
      introRetryTimer = null;
    }
  }

  function canDialPeer(peer: PeerRecord): boolean {
    return peer.dialUrl !== null || (peer.origin === "introduced" && peer.addresses.length > 0);
  }

  function isRouteProber(peerId: string): boolean {
    const peer = state.peers[peerId];
    if (!peer || disposed) return false;
    if (peer.origin === "introduced") return state.self.id < peerId;
    return !!peer.dialUrl;
  }

  function peerAddressOptions(peer: PeerRecord): Array<{ url: string; kind: StoredAddressKind }> {
    const out: Array<{ url: string; kind: StoredAddressKind }> = [];
    const add = (url: string, kind?: StoredAddressKind): void => {
      const normalized = url.trim().replace(/\/+$/, "");
      if (!normalized) return;
      if (out.some((a) => a.url === normalized)) return;
      out.push({ url: normalized, kind: kind ?? addressKindForUrl(normalized) });
    };
    for (const a of peer.addresses) add(a.url, a.kind);
    if (peer.dialUrl) add(peer.dialUrl);
    return out;
  }

  async function getDialCandidates(
    peer: PeerRecord,
    requireEncrypted: boolean,
  ): Promise<{
    candidates: DialCandidate[];
    failures: Array<{ url: string; reason?: string; error?: string }>;
  }> {
    const options = peerAddressOptions(peer);
    const candidates: DialCandidate[] = [];
    const failures: Array<{ url: string; reason?: string; error?: string }> = [];
    for (const opt of options) {
      const check = await checkOutgoingUrl(opt.url, networkMode, { testLoopbackEncrypted });
      if (!check.ok || !check.url) {
        failures.push({ url: opt.url, reason: check.reason, error: check.error });
        continue;
      }
      if (requireEncrypted && check.encrypted !== true) {
        failures.push({ url: check.url, reason: "encrypted", error: "that address is not encrypted" });
        continue;
      }
      candidates.push({
        url: check.url,
        kind: opt.kind,
        encrypted: check.encrypted === true,
        addresses: check.addresses ?? [],
      });
    }
    candidates.sort(compareCandidate);
    return { candidates, failures };
  }

  async function classifyDialProbe(url: string): Promise<{ code: DialAttempt["code"]; detail?: string }> {
    const check = checkPeerUrl(url, { testLoopbackEncrypted });
    if (!check.ok) return { code: "unknown", detail: check.error };
    try {
      const res = await fetch(`${url}/api/webui/config`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(2_500),
      });
      await res.body?.cancel().catch(() => undefined);
      return { code: "unknown", detail: `WebUI answered HTTP ${res.status} but the machine link failed` };
    } catch (err) {
      const e = err as { message?: string; code?: string; cause?: { code?: string; message?: string } };
      const text = [e?.message, e?.code, e?.cause?.code, e?.cause?.message].filter(Boolean).join(" ").toLowerCase();
      if (/cert|tls|ssl|self.signed|unable to verify|x509|handshake/.test(text)) {
        return { code: "certificate", detail: e?.message?.slice(0, 160) };
      }
      if (/econnrefused|connection refused|refused/.test(text)) {
        return { code: "webui-not-running", detail: "connection refused" };
      }
      if (/enotfound|eai_again|dns|resolve/.test(text)) {
        return { code: "machine-unreachable", detail: "name did not resolve" };
      }
      return { code: "machine-unreachable", detail: e?.message?.slice(0, 160) };
    }
  }

  async function dialBest(
    peerId: string,
    peer: PeerRecord,
    requireEncrypted: boolean,
    timeoutMs = 6_000,
  ): Promise<{ link: Link | null; candidate?: DialCandidate; code?: NonNullable<DialAttempt["code"]>; detail?: string; stopLoop?: boolean }> {
    const { candidates, failures } = await getDialCandidates(peer, requireEncrypted);
    if (candidates.length === 0) {
      if (failures.length > 0 && failures.every((f) => f.reason === "network-mode")) {
        return { link: null, code: "network-mode", detail: `not allowed by ${networkModeLabel(networkMode)}`, stopLoop: true };
      }
      if (failures.some((f) => f.reason === "lookup")) {
        return { link: null, code: "machine-unreachable", detail: "name did not resolve" };
      }
      if (failures.length > 0 && failures.every((f) => f.reason === "encrypted")) {
        return { link: null, code: "machine-unreachable", detail: "no encrypted route is reachable" };
      }
      if (failures.length > 0) {
        return { link: null, code: "machine-unreachable", detail: failures[0]?.error };
      }
      return { link: null, code: "machine-unreachable", detail: "no known address" };
    }
    let lastError = "";
    for (const cand of candidates) {
      const attempt = await dialOnce(peerId, peer, cand, timeoutMs);
      if (attempt.link) return { link: attempt.link, candidate: cand };
      if (attempt.stopLoop) {
        return { link: null, candidate: cand, code: attempt.code ?? "network-mode", detail: attempt.detail ?? attempt.error, stopLoop: true };
      }
      lastError = attempt.error || lastError;
    }
    const probes = await Promise.all(candidates.slice(0, 6).map((c) => classifyDialProbe(c.url)));
    let code: NonNullable<DialAttempt["code"]> = "machine-unreachable";
    let detail: string | undefined = lastError;
    if (probes.some((p) => p.code === "certificate")) {
      code = "certificate";
      detail = probes.find((p) => p.code === "certificate")?.detail;
    } else if (probes.some((p) => p.code === "webui-not-running")) {
      code = "webui-not-running";
      detail = probes.find((p) => p.code === "webui-not-running")?.detail;
    } else {
      code = "machine-unreachable";
      detail = probes.find((p) => p.code === "machine-unreachable")?.detail ?? lastError;
    }
    return { link: null, code, detail };
  }

  function evaluatePeerRoute(peerId: string): void {
    if (disposed) return;
    const peer = state.peers[peerId];
    if (!peer || !canDialPeer(peer) || !isRouteProber(peerId)) return;
    const active = linksByPeer.get(peerId);
    if (!active || !active.isOpen) {
      startDial(peerId);
      return;
    }
    if (routeProbes.has(peerId)) return;
    if (Date.now() < (routeProbeAfter.get(peerId) ?? 0)) return;
    routeProbes.add(peerId);
    void (async () => {
      try {
        const requireEncrypted = active.encrypted === true || peer.encrypted === true || peer.origin === "introduced";
        const { candidates } = await getDialCandidates(peer, requireEncrypted);
        const currentLive = linksByPeer.get(peerId);
        if (!currentLive || !currentLive.isOpen) return;
        if (candidates.length === 0) return;
        const route = linkRoutes.get(peerId);
        let targets: DialCandidate[];
        if (currentLive.role === "server") {
          targets = [candidates[0]!];
        } else {
          const currentUrl = route?.url ?? null;
          const idx = currentUrl ? candidates.findIndex((c) => c.url === currentUrl) : -1;
          targets = idx < 0 ? candidates : candidates.slice(0, idx);
        }
        if (targets.length === 0) {
          routeProbeAfter.delete(peerId);
          routeProbeFailures.delete(peerId);
          return;
        }
        for (const cand of targets) {
          const res = await dialOnce(peerId, peer, cand, 6_000);
          if (res.link) {
            const liveNow = linksByPeer.get(peerId);
            if (liveNow && linkRoutes.get(peerId)?.url === cand.url) {
              routeProbeAfter.delete(peerId);
              routeProbeFailures.delete(peerId);
              return;
            }
          }
        }
        const fails = (routeProbeFailures.get(peerId) ?? 0) + 1;
        routeProbeFailures.set(peerId, fails);
        const delay = Math.min(600_000, 5_000 * 2 ** Math.min(fails - 1, 7));
        routeProbeAfter.set(peerId, Date.now() + delay);
      } finally {
        routeProbes.delete(peerId);
      }
    })();
  }

  function offlineWords(code: NonNullable<DialAttempt["code"]>, peerName?: string): string {
    if (code === "network-mode") return `refused by network mode (${networkModeLabel(networkMode)})`;
    if (code === "certificate") return "certificate check failed";
    if (code === "webui-not-running") return "WebUI is not running";
    if (code === "opencode-not-running") return peerName ? `OpenCode is not running on ${peerName}` : "OpenCode is not running";
    return "machine not reachable";
  }

  function notePeerOffline(
    peerId: string,
    code: NonNullable<DialAttempt["code"]>,
    detail?: string,
  ): void {
    const peer = state.peers[peerId];
    if (!peer) return;
    const text = offlineWords(code, peer.name);
    const since = peer.offline?.since ?? Date.now();
    const cleanDetail = detail && detail.length > 0 ? detail.slice(0, 280) : undefined;
    if (
      peer.offline &&
      peer.offline.code === code &&
      peer.offline.text === text &&
      peer.offline.since === since &&
      peer.offline.detail === cleanDetail
    ) {
      return;
    }
    peer.offline = { code, text, since, ...(cleanDetail ? { detail: cleanDetail } : {}) };
    save();
    notifyChanged();
  }

  function updatePeerOfflineFromEngine(peerId: string): void {
    const peer = state.peers[peerId];
    if (!peer) return;
    const ok = peerEngineOk.get(peerId);
    if (ok === false) {
      const link = linksByPeer.get(peerId);
      if (!link || !isLinkAllowed(link)) return;
      notePeerOffline(peer.id, "opencode-not-running");
    } else if (ok === true && peer.offline?.code === "opencode-not-running") {
      peer.offline = null;
      save();
      notifyChanged();
    }
  }

  function startIntroduction(aId: string, cId: string): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const a = state.peers[aId];
      const c = state.peers[cId];
      if (!a || !c || aId === cId) {
        resolve({ ok: false, error: "machine is no longer paired" });
        return;
      }
      const aLink = linksByPeer.get(aId);
      const cLink = linksByPeer.get(cId);
      if (!aLink || !cLink || aLink.encrypted !== true || cLink.encrypted !== true) {
        resolve({ ok: false, error: "both machines must be online over encrypted links" });
        return;
      }
      if (!a.identityKey || !c.identityKey) {
        resolve({ ok: false, error: "both machines must have exchanged identity keys" });
        return;
      }
      if (localUnpaired.has(aId) || localUnpaired.has(cId)) {
        resolve({ ok: false, error: "a machine was unpaired by you" });
        return;
      }
      const introId = randomBytes(16).toString("base64url");
      const session: IntroSession = {
        introId,
        a: { id: a.id, name: a.name },
        c: { id: c.id, name: c.name },
        replies: new Map(),
        settled: false,
        timer: setTimeout(() => {
          finishSession(introId, false, "introduction timed out");
        }, 20_000),
        resolve: (ok, error) => resolve({ ok, ...(error ? { error } : {}) }),
      };
      session.timer.unref?.();
      introSessions.set(introId, session);
      const offerTo = (other: PeerRecord, link: Link): void => {
        link.sendControl({
          t: "intro.offer",
          v: 1,
          introId,
          introducer: { id: state.self.id, name: state.self.name },
          peer: {
            id: other.id,
            name: other.name,
            identityKey: other.identityKey,
            addresses: other.addresses,
          },
        });
      };
      offerTo(c, aLink);
      offerTo(a, cLink);
    });
  }

  function finishSession(introId: string, ok: boolean, error?: string): void {
    const session = introSessions.get(introId);
    if (!session || session.settled) return;
    session.settled = true;
    clearTimeout(session.timer);
    introSessions.delete(introId);
    session.resolve(ok, error);
  }

  function handleIntroReply(link: Link, msg: Record<string, unknown>): void {
    if (link.encrypted !== true) return;
    const introId = typeof msg.introId === "string" ? msg.introId : "";
    const session = introSessions.get(introId);
    if (!session) return;
    const from = link.peerId;
    const isA = from === session.a.id;
    const isC = from === session.c.id;
    if (!isA && !isC) return;
    const expectedKey = state.peers[from]?.identityKey ?? null;
    if (!expectedKey) return;
    const reply = validateIntroReply(msg, from);
    if (!reply) return;
    if (reply.identityKey !== expectedKey) return;
    const other = isA ? session.c : session.a;
    const otherKey = state.peers[other.id]?.identityKey ?? "";
    if (!otherKey) return;
    if (!verifyIntroContribution(reply, other.id, otherKey, introId, state.self.id)) return;
    session.replies.set(from, reply);
    if (session.replies.size < 2) return;
    const aReply = session.replies.get(session.a.id);
    const cReply = session.replies.get(session.c.id);
    if (!aReply || !cReply) return;
    const aLink = linksByPeer.get(session.a.id);
    const cLink = linksByPeer.get(session.c.id);
    const sendResult = (target: Link, other: IntroReply): void => {
      target.sendControl({
        t: "intro.result",
        v: 1,
        introId,
        from: other.from,
        name: other.name,
        identityKey: other.identityKey,
        ephemeralKey: other.ephemeralKey,
        nonce: other.nonce,
        signature: other.signature,
        addresses: other.addresses,
        introducer: { id: state.self.id, name: state.self.name },
        peer: {
          id: other.from,
          name: other.name,
          identityKey: other.identityKey,
          addresses: other.addresses,
        },
      });
    };
    if (aLink) sendResult(aLink, cReply);
    if (cLink) sendResult(cLink, aReply);
    finishSession(introId, true);
  }

  function handleIntroDecline(link: Link, msg: Record<string, unknown>): void {
    const introId = typeof msg.introId === "string" ? msg.introId : "";
    const session = introSessions.get(introId);
    if (!session) return;
    if (link.peerId !== session.a.id && link.peerId !== session.c.id) return;
    const reason = typeof msg.reason === "string" ? msg.reason.slice(0, 100) : "declined";
    finishSession(introId, false, `introduction declined: ${reason}`);
  }

  async function handleIntroOffer(link: Link, msg: Record<string, unknown>): Promise<void> {
    if (link.encrypted !== true) return;
    const introducer = state.peers[link.peerId];
    if (!introducer) return;
    const introId = typeof msg.introId === "string" && msg.introId.length >= 8 && msg.introId.length <= 80 ? msg.introId : "";
    if (!introId) return;
    const peerRaw = msg.peer && typeof msg.peer === "object" && !Array.isArray(msg.peer) ? (msg.peer as Record<string, unknown>) : null;
    if (!peerRaw) return;
    const peerId = typeof peerRaw.id === "string" ? peerRaw.id : "";
    const peerName = typeof peerRaw.name === "string" ? peerRaw.name.trim().slice(0, 100) : "";
    const peerIdentityKey = typeof peerRaw.identityKey === "string" ? peerRaw.identityKey : "";
    if (!MACHINE_ID_RE.test(peerId) || peerId === state.self.id || peerId === link.peerId || !peerName || !peerIdentityKey) return;
    const decline = (reason: string): void => {
      link.sendControl({ t: "intro.decline", introId, reason });
    };
    const existingPeer = state.peers[peerId];
    if (existingPeer) {
      // A peer that was introduced but never connected may be introduced again
      // with a fresh secret (e.g. the other side never stored this pair).
      const replaceable = existingPeer.origin === "introduced" && existingPeer.lastSeen === null;
      if (!replaceable) {
        decline("already");
        return;
      }
    }
    if (localUnpaired.has(peerId) || state.unpaired[peerId]) {
      decline("unpaired");
      return;
    }
    const existing = pendingIntroOffers.get(peerId);
    if (existing) {
      if (existing.expiresAt > Date.now() && existing.introducerId !== link.peerId && existing.introducerId < link.peerId) {
        decline("busy");
        return;
      }
      clearTimeout(existing.timer);
      pendingIntroOffers.delete(peerId);
    }
    // The machine that gets the new trusted machine decides by its own mode.
    if (!isIntroApproved(link.peerId, peerId, peerIdentityKey)) {
      if (!remoteAgents) {
        decline("unavailable");
        return;
      }
      const res = await remoteAgents.requestMeshApproval({
        kind: "machine_introduce",
        summary: "Add " + peerName + " as a trusted machine",
        detail:
          introducer.name + " wants to introduce " + peerName + ". Approving pairs this machine with " + peerName +
          " directly over its own encrypted link; " + introducer.name + " never learns the new key.",
        params: {
          introducerId: link.peerId,
          introducerName: introducer.name,
          peerId,
          peerName,
          identityKey: peerIdentityKey,
        },
        requesterMachineId: link.peerId,
        requesterMachineName: introducer.name,
        requestId: "intro:" + link.peerId + ":" + peerId,
      });
      if (!link.isOpen || linksByPeer.get(link.peerId) !== link) return;
      if (res.pending) return;
      if (!res.approved) {
        decline("declined");
        return;
      }
      if (!isIntroApproved(link.peerId, peerId, peerIdentityKey)) {
        decline("declined");
        return;
      }
    }
    const ephemeral = newIntroductionEphemeral();
    const nonce = newNonce();
    const signature = signIdentity(
      state.self.identityPrivateKey!,
      introContributionPayload({
        introId,
        introducerId: link.peerId,
        selfId: state.self.id,
        peerId,
        selfIdentityKey: state.self.identityPublicKey!,
        peerIdentityKey,
        ephemeralKey: ephemeral.publicKeyB64,
        nonce,
      }),
    );
    if (!signature) return;
    const timer = setTimeout(() => {
      const cur = pendingIntroOffers.get(peerId);
      if (cur && cur.introId === introId) pendingIntroOffers.delete(peerId);
    }, 120_000);
    timer.unref?.();
    pendingIntroOffers.set(peerId, {
      introId,
      introducerId: link.peerId,
      introducerName: introducer.name,
      peerId,
      peerName,
      peerIdentityKey,
      peerAddresses: cleanAddressList(peerRaw.addresses, testLoopbackEncrypted),
      privateKey: ephemeral.privateKeyB64,
      publicKey: ephemeral.publicKeyB64,
      nonce,
      expiresAt: Date.now() + 120_000,
      timer,
    });
    link.sendControl({
      t: "intro.reply",
      v: 1,
      introId,
      from: state.self.id,
      name: state.self.name,
      identityKey: state.self.identityPublicKey,
      ephemeralKey: ephemeral.publicKeyB64,
      nonce,
      signature,
      addresses: collectLocalAddresses(),
    });
  }

  function handleIntroResult(link: Link, msg: Record<string, unknown>): void {
    if (link.encrypted !== true) return;
    const introId = typeof msg.introId === "string" ? msg.introId : "";
    if (!introId) return;
    let pending: PendingIntroOffer | null = null;
    for (const item of pendingIntroOffers.values()) {
      if (item.introId === introId && item.introducerId === link.peerId) {
        pending = item;
        break;
      }
    }
    if (!pending) return;
    const peerRaw = msg.peer && typeof msg.peer === "object" && !Array.isArray(msg.peer) ? (msg.peer as Record<string, unknown>) : null;
    if (!peerRaw || peerRaw.id !== pending.peerId) return;
    const identityKey = typeof peerRaw.identityKey === "string" ? peerRaw.identityKey : "";
    if (identityKey !== pending.peerIdentityKey) return;
    const reply = validateIntroReply(msg, pending.peerId);
    if (!reply) return;
    if (reply.identityKey !== pending.peerIdentityKey) return;
    if (!verifyIntroContribution(reply, state.self.id, state.self.identityPublicKey!, introId, pending.introducerId)) return;
    clearTimeout(pending.timer);
    pendingIntroOffers.delete(pending.peerId);
    const existingPeer = state.peers[reply.from];
    if (existingPeer && !(existingPeer.origin === "introduced" && existingPeer.lastSeen === null)) return;
    if (localUnpaired.has(reply.from) || state.unpaired[reply.from]) return;
    const ownKey = state.self.identityPublicKey!;
    const selfSide = {
      id: state.self.id,
      key: ownKey,
      ephemeral: pending.publicKey,
      nonce: pending.nonce,
    };
    const peerSide = {
      id: reply.from,
      key: reply.identityKey,
      ephemeral: reply.ephemeralKey,
      nonce: reply.nonce,
    };
    const low = selfSide.id < peerSide.id ? selfSide : peerSide;
    const high = selfSide.id < peerSide.id ? peerSide : selfSide;
    const transcript = introSecretTranscript({
      introId,
      introducerId: pending.introducerId,
      lowId: low.id,
      lowKey: low.key,
      lowEphemeral: low.ephemeral,
      lowNonce: low.nonce,
      highId: high.id,
      highKey: high.key,
      highEphemeral: high.ephemeral,
      highNonce: high.nonce,
    });
    const secret = deriveIntroductionSecret({
      ownPrivateKeyB64: pending.privateKey,
      peerPublicKeyB64: reply.ephemeralKey,
      transcript,
    });
    if (!secret) return;
    const addresses = reply.addresses.length > 0 ? reply.addresses : pending.peerAddresses;
    const peer: PeerRecord = {
      id: reply.from,
      name: reply.name || pending.peerName,
      secret,
      dialUrl: pickBestDialUrl(addresses, true),
      encrypted: false,
      addedAt: Date.now(),
      lastSeen: null,
      version: null,
      platform: null,
      home: null,
      identityKey: reply.identityKey,
      origin: "introduced",
      introducedBy: pending.introducerId,
      addresses,
      addressesAt: Date.now(),
      offline: null,
    };
    state.peers[peer.id] = peer;
    delete state.unpaired[peer.id];
    localUnpaired.delete(peer.id);
    save();
    broadcastPeersToAll();
    addConnectNotice(peer, false, { kind: "introduced", machineName: pending.introducerName });
    notifyChanged();
    startDial(peer.id);
    scheduleMeshIntroductions();
  }

  function resolveLinkPeer(
    link: Link,
    incoming: { peerId: string; relayed?: boolean; relayedFrom?: string; everyHopEncrypted?: boolean },
  ): { ok: true; peer: PeerIdentity } | { ok: false; error: string } {
    if (incoming.relayed === true) {
      const from = incoming.relayedFrom;
      if (!from || !MACHINE_ID_RE.test(from) || from === link.peerId || from === state.self.id) {
        return { ok: false, error: "invalid relayed sender" };
      }
      return {
        ok: true,
        peer: {
          id: from,
          encrypted: false,
          everyHopEncrypted: link.encrypted === true && incoming.everyHopEncrypted === true,
        },
      };
    }
    return { ok: true, peer: { id: incoming.peerId, encrypted: link.encrypted, everyHopEncrypted: link.encrypted === true } };
  }

  function resolveMachine(
    id: string,
  ):
    | { kind: "unknown" }
    | { kind: "offline" }
    | { kind: "self" }
    | { kind: "direct"; link: Link }
    | { kind: "relay"; link: Link; target: string } {
    if (id === state.self.id) return { kind: "self" };
    if (state.peers[id]) {
      const link = linksByPeer.get(id);
      return link && isLinkAllowed(link) ? { kind: "direct", link } : { kind: "offline" };
    }
    const relayed = relayedMachines().get(id);
    if (relayed) {
      const link = linksByPeer.get(relayed.via);
      if (link && isLinkAllowed(link) && relayed.online) return { kind: "relay", link, target: id };
      return { kind: "offline" };
    }
    return { kind: "unknown" };
  }

  // ---- Link lifecycle ------------------------------------------------------

  const linkHandlers: LinkHandlers = {
    onClosed: (link) => handleLinkClosed(link),
    onHttpRequest: (link, req) => onIncomingHttp(link, req),
    onWsOpen: (link, req) => onIncomingWs(link, req),
    onControl: (link, msg) => onAppControl(link, msg),
  };

  function drainOldLink(old: Link): void {
    if (!old.isOpen) return;
    const closeNow = (): void => {
      try {
        old.close(4000, "replaced");
      } catch {
        /* already closed */
      }
    };
    if (old.streamCount === 0) {
      closeNow();
      return;
    }
    const timer = setInterval(() => {
      if (!old.isOpen) {
        clearInterval(timer);
        return;
      }
      if (old.streamCount === 0) {
        clearInterval(timer);
        closeNow();
      }
    }, 150);
    timer.unref?.();
  }

  function activateLink(
    peerId: string,
    role: "client" | "server",
    socket: LinkSocket,
    info: PeerInfo,
    encrypted: boolean,
    origin?: LinkOrigin,
    route?: LinkRoute,
  ): Link {
    const old = linksByPeer.get(peerId);
    const peer = state.peers[peerId];
    if (old && old.isOpen) {
      if ((old.encrypted === true || peer?.encrypted === true) && encrypted !== true) {
        try {
          socket.close(4000, "encrypted route required");
        } catch {
          /* ignore */
        }
        return old;
      }
      if (peer?.origin === "introduced") {
        const preferredRole = state.self.id < peerId ? "client" : "server";
        if (old.role === preferredRole && role !== preferredRole) {
          try {
            socket.close(4000, "preferred route already open");
          } catch {
            /* ignore */
          }
          return old;
        }
      }
    }
    const link = new Link({
      role,
      peerId,
      socket,
      handlers: linkHandlers,
      encrypted,
      secretTag: peer?.secret ?? "",
    });
    linksByPeer.set(peerId, link);
    if (route) linkRoutes.set(peerId, route);
    else linkRoutes.delete(peerId);
    if (origin) linkOrigins.set(peerId, origin);
    else linkOrigins.delete(peerId);
    link.start();
    if (old && old !== link) drainOldLink(old);
    if (peer) {
      applyPeerInfo(peer, info);
      peer.encrypted = encrypted;
      peer.lastSeen = Date.now();
      // Remember the address that actually worked so it stays a candidate even
      // when the peer's announced list no longer includes it.
      if (route?.url && peer.dialUrl !== route.url) peer.dialUrl = route.url;
      if (peer.offline) peer.offline = null;
      save();
      syncConnectNoticeEncryption(peerId, encrypted);
    }
    routeProbeAfter.delete(peerId);
    routeProbeFailures.delete(peerId);
    broadcastPeersToAll();
    notifyChanged();
    reconcileRemoteSubs();
    if (peer) deps.onPeerLink?.(peerId);
    sendLoadToLink(link);
    sendReservationsToLink(link);
    sendNoteToLink(link);
    sendAddressesToLink(link);
    link.sendControl({ t: "engine", ok: localEngineOk });
    void refreshLocalEngineHealth(true);
    if (Object.keys(state.globalUnpairs).length > 0) void replayGlobalUnpairsToLink(link);
    scheduleMeshIntroductions();
    return link;
  }

  function handleLinkClosed(link: Link): void {
    if (linksByPeer.get(link.peerId) !== link) return;
    linksByPeer.delete(link.peerId);
    linkOrigins.delete(link.peerId);
    linkRoutes.delete(link.peerId);
    peerEngineOk.delete(link.peerId);
    const peer = state.peers[link.peerId];
    if (peer) {
      peer.lastSeen = Date.now();
      const since = peer.offline?.since ?? Date.now();
      peer.offline = { code: "machine-unreachable", text: "machine not reachable", since };
      save();
    }
    relayedVia.delete(link.peerId);
    announcedPeers.delete(link.peerId);
    broadcastPeersToAll();
    notifyChanged();
    reconcileRemoteSubs();
    deps.onPeerClose?.(link.peerId);
  }

  function onAppControl(link: Link, msg: Record<string, unknown>): void {
    const t = msg.t;
    if (t === "unpair.ack") {
      if (typeof msg.id !== "string" || msg.id !== link.peerId) return;
      const ack = pendingUnpairAcks.get(link);
      if (ack) {
        pendingUnpairAcks.delete(link);
        ack();
      }
      return;
    }
    if (t === "unpair") {
      if (linksByPeer.get(link.peerId) !== link) return;
      const peer = state.peers[link.peerId];
      if (!peer || !link.secretTag || link.secretTag !== peer.secret) return;
      link.sendControl({ t: "unpair.ack", id: state.self.id });
      void removePeer(link.peerId, false);
      return;
    }
    if (linksByPeer.get(link.peerId) !== link) return;
    if (t === "load.request") {
      sendLoadToLink(link);
      return;
    }
    if (t === "load") {
      const snapshot = sanitizeLoadSnapshot(msg.load);
      if (!snapshot) return;
      peerLoads.set(link.peerId, { load: snapshot, receivedAt: Date.now() });
      return;
    }
    if (t === "reservations") {
      peerReservations.set(link.peerId, sanitizeReservations(msg.list, Date.now()));
      return;
    }
    if (t === "note") {
      if (link.encrypted !== true) return;
      notes.onPeerControl(link.peerId, msg);
      return;
    }
    if (t === "addresses") {
      if (link.encrypted !== true) return;
      const peer = state.peers[link.peerId];
      if (!peer) return;
      const nextAddresses = cleanAddressList(msg.list, testLoopbackEncrypted);
      peer.addresses = nextAddresses;
      peer.addressesAt = Date.now();
      // Keep peer.dialUrl (the address the user paired with / the last route that
      // worked) as a candidate: it may not be in the announced list at all.
      save();
      notifyChanged();
      evaluatePeerRoute(peer.id);
      return;
    }
    if (t === "engine") {
      peerEngineOk.set(link.peerId, msg.ok === true);
      updatePeerOfflineFromEngine(link.peerId);
      return;
    }
    if (t === "intro.reply") {
      handleIntroReply(link, msg);
      return;
    }
    if (t === "intro.offer") {
      void handleIntroOffer(link, msg).catch(() => undefined);
      return;
    }
    if (t === "intro.ready") {
      if (link.encrypted !== true) return;
      const peerId = typeof msg.peerId === "string" ? msg.peerId : "";
      if (!MACHINE_ID_RE.test(peerId) || peerId === state.self.id || peerId === link.peerId) return;
      if (!state.peers[peerId] || !state.peers[link.peerId]) return;
      meshIntroAttempts.delete([link.peerId, peerId].sort().join("|"));
      scheduleMeshIntroductions();
      return;
    }
    if (t === "intro.result") {
      handleIntroResult(link, msg);
      return;
    }
    if (t === "intro.decline") {
      handleIntroDecline(link, msg);
      return;
    }
    if (t === "peers") {
      if (!Array.isArray(msg.list)) return;
      const next = new Map<string, RelayedPeer>();
      const linked = new Set<string>();
      for (const item of msg.list) {
        if (!item || typeof item !== "object") continue;
        const p = item as Record<string, unknown>;
        if (typeof p.id !== "string" || !MACHINE_ID_RE.test(p.id)) continue;
        if (typeof p.name !== "string" || p.name.trim().length === 0) continue;
        if (p.id !== state.self.id && p.id !== link.peerId) linked.add(p.id);
        if (p.id === state.self.id || p.id === link.peerId || state.peers[p.id]) continue;
        if (next.has(p.id)) continue;
        next.set(p.id, { id: p.id, name: p.name.slice(0, 100), online: p.online === true, encrypted: p.encrypted === true });
      }
      announcedPeers.set(link.peerId, linked);
      const prev = relayedVia.get(link.peerId);
      const nextJson = JSON.stringify([...next.values()].sort((a, b) => a.id.localeCompare(b.id)));
      const prevJson = prev
        ? JSON.stringify([...prev.values()].sort((a, b) => a.id.localeCompare(b.id)))
        : "";
      relayedVia.set(link.peerId, next);
      if (prevJson !== nextJson) {
        notifyChanged();
        reconcileRemoteSubs();
      }
      scheduleMeshIntroductions();
      return;
    }
    if (t === "self") {
      const peer = state.peers[link.peerId];
      if (!peer) return;
      const info = parsePeerInfo(msg);
      const changed = applyPeerInfo(peer, info);
      if (changed) {
        save();
        broadcastPeersToAll();
        notifyChanged();
        scheduleMeshIntroductions();
      }
      return;
    }
  }

  function forgetPeerLocal(peerId: string): void {
    const link = linksByPeer.get(peerId);
    if (link) {
      linksByPeer.delete(peerId);
      linkOrigins.delete(peerId);
      linkRoutes.delete(peerId);
      link.close(4002, "unpaired");
    }
    let changed = false;
    if (state.peers[peerId]) {
      markUnpaired(peerId, state.peers[peerId]!.name);
      delete state.peers[peerId];
      changed = true;
    }
    if (clearAcceptedIntroductions(peerId)) changed = true;
    if (state.revocations[peerId]) {
      delete state.revocations[peerId];
      changed = true;
    }
    if (changed) save();
    relayedVia.delete(peerId);
    announcedPeers.delete(peerId);
    peerLoads.delete(peerId);
    peerReservations.delete(peerId);
    notes.prunePeers(Object.keys(state.peers));
    removeConnectNoticeForMachine(peerId);
    if (dropLocalReservationsForMachine(peerId)) broadcastReservations();
    broadcastPeersToAll();
    notifyChanged();
    reconcileRemoteSubs();
    remoteAgents?.onPeerRemoved(peerId);
    deps.onPeerRemoved?.(peerId);
  }

  function waitForUnpairAck(link: Link, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onAck: (() => void) | null = null;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (onAck && pendingUnpairAcks.get(link) === onAck) pendingUnpairAcks.delete(link);
        resolve(ok);
      };
      onAck = () => finish(true);
      pendingUnpairAcks.set(link, onAck);
      timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      void link.whenClosed().then(() => finish(false));
    });
  }

  async function removePeer(peerId: string, tell: boolean): Promise<{ removed: boolean; notified: boolean }> {
    const peer = state.peers[peerId];
    if (!peer) return { removed: false, notified: false };
    const link = linksByPeer.get(peerId) ?? null;
    // Cut local trust and access at once; the link is removed from the
    // current-link map before anything is awaited.
    if (link) {
      linksByPeer.delete(peerId);
      linkOrigins.delete(peerId);
      linkRoutes.delete(peerId);
    }
    markUnpaired(peerId, peer.name);
    delete state.peers[peerId];
    clearAcceptedIntroductions(peerId);
    let revocation: RevocationRecord | null = null;
    if (tell) {
      revocation = {
        id: peerId,
        secret: peer.secret,
        dialUrl: peer.dialUrl,
        revokedAt: Date.now(),
      };
      state.revocations[peerId] = revocation;
    } else {
      delete state.revocations[peerId];
    }
    save();
    relayedVia.delete(peerId);
    announcedPeers.delete(peerId);
    peerLoads.delete(peerId);
    peerReservations.delete(peerId);
    notes.prunePeers(Object.keys(state.peers));
    removeConnectNoticeForMachine(peerId);
    if (dropLocalReservationsForMachine(peerId)) broadcastReservations();
    broadcastPeersToAll();
    notifyChanged();
    reconcileRemoteSubs();
    remoteAgents?.onPeerRemoved(peerId);
    deps.onPeerRemoved?.(peerId);
    if (!tell) {
      if (link) link.close(4002, "unpaired");
      return { removed: true, notified: false };
    }
    if (link) {
      const ackPromise = waitForUnpairAck(link, 3000);
      link.sendControl({ t: "unpair" });
      const acked = await ackPromise;
      link.close(4002, "unpaired");
      if (acked) {
        if (revocation && state.revocations[peerId] === revocation) {
          delete state.revocations[peerId];
          save();
        }
        return { removed: true, notified: true };
      }
    }
    if (peer.dialUrl && revocation && state.revocations[peerId] === revocation) startRevocationLoop(peerId);
    return { removed: true, notified: false };
  }

  async function sendUnpairToLink(
    link: Link,
    targetId: string,
    visited: string[],
    at: number,
  ): Promise<boolean> {
    if (!link.isOpen || link.peerId === targetId) return false;
    try {
      const res = await link.openHttp({
        method: "POST",
        path: "/api/webui/mesh/unpair",
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ v: 1, targetId, at, visited: [...visited, state.self.id] }),
              ),
            );
            controller.close();
          },
        }),
        signal: AbortSignal.timeout(4_000),
      });
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          if (total + value.byteLength > 4096) {
            void reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } catch {
        /* truncated body */
      }
      if (res.status < 200 || res.status >= 300) return false;
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        const data = JSON.parse(text) as { ok?: unknown };
        return data?.ok === true;
      } catch {
        return false;
      }
    } catch {
      /* offline or transient; replayed when the link opens again */
      return false;
    }
  }

  function noteUnpairConfirmed(targetId: string, peerId: string): void {
    const entry = state.globalUnpairs[targetId];
    if (!entry) return;
    const confirmed = new Set(entry.confirmedBy ?? []);
    if (confirmed.has(peerId)) return;
    confirmed.add(peerId);
    const others = Object.keys(state.peers).filter((id) => id !== targetId);
    if (others.length > 0 && others.every((id) => confirmed.has(id))) {
      delete state.globalUnpairs[targetId];
    } else {
      state.globalUnpairs[targetId] = { ...entry, confirmedBy: [...confirmed].slice(0, 64) };
    }
    save();
  }

  async function propagateUnpair(
    targetId: string,
    visited: string[],
    excludeId?: string,
    at?: number,
  ): Promise<void> {
    const unpairAt = at ?? state.globalUnpairs[targetId]?.at ?? Date.now();
    const peers = Object.values(state.peers).filter(
      (p) => p.id !== targetId && p.id !== excludeId && !visited.includes(p.id),
    );
    await Promise.allSettled(
      peers.map(async (p) => {
        const link = linksByPeer.get(p.id);
        if (!link || !isLinkAllowed(link)) return;
        const ok = await sendUnpairToLink(link, targetId, visited, unpairAt);
        if (ok) noteUnpairConfirmed(targetId, p.id);
      }),
    );
  }

  async function replayGlobalUnpairsToLink(link: Link): Promise<void> {
    for (const targetId of Object.keys(state.globalUnpairs)) {
      const entry = state.globalUnpairs[targetId];
      if (!entry) continue;
      if (targetId === link.peerId || targetId === state.self.id) continue;
      if (entry.confirmedBy?.includes(link.peerId)) continue;
      if (linksByPeer.get(link.peerId) !== link) return;
      const ok = await sendUnpairToLink(link, targetId, [state.self.id], entry.at);
      if (ok) noteUnpairConfirmed(targetId, link.peerId);
    }
  }

  async function unpairEverywhere(targetId: string): Promise<{ notified: boolean }> {
    let notified = false;
    const at = Date.now();
    state.globalUnpairs[targetId] = { at };
    if (state.peers[targetId]) {
      const res = await removePeer(targetId, true);
      notified = res.notified;
    } else {
      markUnpaired(targetId, targetId);
      save();
      notifyChanged();
    }
    await propagateUnpair(targetId, [state.self.id], undefined, at);
    return { notified };
  }

  async function handleMeshUnpair(req: Request, peer: PeerIdentity | undefined): Promise<Response> {
    if (!peer) return Response.json({ error: "peer identity is required" }, { status: 403 });
    if (req.method.toUpperCase() !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
    const body = await readBodyLimited(req, 16 * 1024);
    if (!body.ok) return Response.json({ error: "invalid request body" }, { status: 400 });
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(body.text || "{}");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("shape");
      parsed = raw as Record<string, unknown>;
    } catch {
      return Response.json({ error: "invalid JSON body" }, { status: 400 });
    }
    const targetId = typeof parsed.targetId === "string" ? parsed.targetId : "";
    if (!MACHINE_ID_RE.test(targetId) || targetId === state.self.id) {
      return Response.json({ error: "invalid target machine" }, { status: 400 });
    }
    if (targetId === peer.id) {
      return Response.json({ error: "cannot ask a machine to unpair itself" }, { status: 400 });
    }
    const at =
      typeof parsed.at === "number" && Number.isFinite(parsed.at) && parsed.at > 0 && parsed.at <= Date.now() + 60_000
        ? parsed.at
        : Date.now();
    const visited = Array.isArray(parsed.visited)
      ? parsed.visited.filter((v): v is string => typeof v === "string" && MACHINE_ID_RE.test(v)).slice(0, 64)
      : [];
    if (visited.includes(state.self.id)) return Response.json({ ok: true, skipped: true });
    const localPeer = state.peers[targetId];
    if (localPeer && localPeer.addedAt > at) {
      // Paired again after the unpair time: keep the new pair.
      return Response.json({ ok: true, ignored: "newer-pair" });
    }
    if (!localPeer) {
      const prev = state.globalUnpairs[targetId];
      if (!prev || at >= prev.at) state.globalUnpairs[targetId] = { at };
      markUnpaired(targetId, targetId);
      save();
      notifyChanged();
      await propagateUnpair(targetId, [...visited, state.self.id], peer.id, at);
      return Response.json({ ok: true });
    }
    // The machine that loses a pair decides by its own approval mode.
    if (!remoteAgents) return Response.json({ error: "approvals are not available" }, { status: 503 });
    const senderName = state.peers[peer.id]?.name ?? peer.id;
    const res = await remoteAgents.requestMeshApproval({
      kind: "machine_unpair",
      summary: "Unpair " + localPeer.name + " from this machine",
      detail: senderName + " chose to unpair " + localPeer.name + " from all your machines. Approving removes the pair on this machine.",
      params: {
        machine: targetId,
        meshAt: String(at),
        meshVisited: JSON.stringify([...visited, state.self.id].slice(0, 64)),
      },
      requesterMachineId: peer.id,
      requesterMachineName: senderName,
      requestId: "mesh-unpair:" + targetId + ":" + at,
    });
    if (res.pending) return Response.json({ ok: true, pending: true });
    return Response.json({ ok: true, ...(res.approved ? {} : { denied: true }) });
  }

  // ---- Handshake + dialing -------------------------------------------------

  function handleIncomingHandshake(conn: IncomingConn, data: unknown): void {
    if (!incomingAllowed(networkMode, conn.address)) {
      conn.socket.close(4003, `not allowed by network mode: ${networkModeLabel(networkMode)}`);
      return;
    }
    if (typeof data !== "string") {
      conn.socket.close(1008, "expected JSON");
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
      msg = parsed as Record<string, unknown>;
    } catch {
      conn.socket.close(1008, "bad JSON");
      return;
    }
    if (!conn.peerId) {
      if (msg.t !== "hello" || msg.v !== PROTOCOL_VERSION) {
        conn.socket.close(1008, "expected hello");
        return;
      }
      if (msg.target !== state.self.id) {
        conn.socket.close(1008, "wrong target");
        return;
      }
      const clientId = msg.id;
      const nonceC = msg.nonce;
      if (typeof clientId !== "string" || !MACHINE_ID_RE.test(clientId) || !validNonce(nonceC)) {
        conn.socket.close(1008, "bad hello");
        return;
      }
      const peer = state.peers[clientId];
      const helloIdentity = typeof msg.identityKey === "string" && msg.identityKey.length > 0 ? msg.identityKey : null;
      if (peer?.identityKey && helloIdentity !== null && helloIdentity !== peer.identityKey) {
        conn.socket.close(1008, "identity mismatch");
        return;
      }
      let revocation = peer ? undefined : state.revocations[clientId];
      if (revocation && Date.now() - revocation.revokedAt >= REVOCATION_TTL_MS) {
        delete state.revocations[clientId];
        save();
        revocation = undefined;
      }
      const secretText = peer?.secret ?? revocation?.secret;
      if (!secretText) {
        conn.socket.send(JSON.stringify({ t: "unpaired", id: state.self.id }));
        conn.socket.close(4004, "unpaired");
        return;
      }
      let secret: Buffer;
      try {
        secret = Buffer.from(secretText, "base64url");
      } catch {
        conn.socket.close(1008, "bad peer");
        return;
      }
      if (secret.length < 16) {
        conn.socket.close(1008, "bad peer");
        return;
      }
      const proofV2 = msg.pv === 2 && typeof msg.enc === "boolean";
      const statedEncrypted = proofV2 && msg.enc === true;
      const nonceS = randomBytes(32).toString("base64url");
      conn.peerId = clientId;
      conn.secret = secretText;
      conn.revoking = !!revocation;
      conn.encrypted = statedEncrypted;
      conn.nonceC = nonceC;
      const proofEnc = proofV2 ? statedEncrypted : undefined;
      conn.expectedProof = linkProof(secret, "client", nonceC, nonceS, clientId, state.self.id, proofEnc);
      conn.helloInfo = parsePeerInfo(msg);
      const proof = linkProof(secret, "server", nonceC, nonceS, clientId, state.self.id, proofEnc);
      conn.socket.send(
        JSON.stringify({
          t: "challenge",
          v: PROTOCOL_VERSION,
          id: state.self.id,
          nonce: nonceS,
          proof,
          ...(proofV2 ? { pv: 2, enc: statedEncrypted } : {}),
          appVersion: deps.selfInfo.version,
          name: state.self.name,
          platform: deps.selfInfo.platform,
          home: deps.selfInfo.home,
          identityKey: state.self.identityPublicKey,
        }),
      );
      return;
    }
    if (msg.t !== "auth" || typeof msg.proof !== "string" || !conn.expectedProof || !proofEquals(msg.proof, conn.expectedProof)) {
      conn.socket.close(1008, "auth failed");
      return;
    }
    if (conn.revoking) {
      const revocation = conn.peerId ? state.revocations[conn.peerId] : undefined;
      if (!conn.peerId || !revocation || revocation.secret !== conn.secret) {
        conn.socket.close(4002, "unpaired");
        return;
      }
      if (conn.timer) {
        clearTimeout(conn.timer);
        conn.timer = null;
      }
      conn.socket.send(JSON.stringify({ t: "unpaired", id: state.self.id }));
      conn.socket.close(4002, "unpaired");
      delete state.revocations[conn.peerId];
      save();
      return;
    }
    const peer = conn.peerId ? state.peers[conn.peerId] : undefined;
    if (!conn.peerId || !peer || peer.secret !== conn.secret) {
      conn.socket.close(4002, "unpaired");
      return;
    }
    if (peer.origin === "introduced" && conn.encrypted !== true) {
      conn.socket.close(4000, "encrypted route required");
      return;
    }
    if (conn.timer) {
      clearTimeout(conn.timer);
      conn.timer = null;
    }
    const origin: LinkOrigin = { addresses: [conn.address] };
    if (!originAllowed(networkMode, origin)) {
      conn.socket.close(4003, `not allowed by network mode: ${networkModeLabel(networkMode)}`);
      return;
    }
    conn.socket.send(JSON.stringify({ t: "ready", v: PROTOCOL_VERSION }));
    conn.link = activateLink(
      conn.peerId,
      "server",
      conn.socket,
      conn.helloInfo ?? { name: null, version: null, platform: null, home: null, identityKey: null },
      conn.encrypted,
      origin,
    );
  }

  function deliverRevocation(rev: RevocationRecord, targetUrl: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(toWsUrl(targetUrl) + "/api/webui/machines/link");
        ws.binaryType = "arraybuffer";
      } catch {
        resolve(false);
        return;
      }
      const socket = wrapClientWs(ws);
      let settled = false;
      let nonceC = "";
      const stillRevoked = (): boolean => revocationActive(rev);
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close(4002, "unpaired");
        } catch {
          /* already closed */
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 12_000);
      timer.unref?.();
      ws.addEventListener("open", () => {
        if (!stillRevoked()) {
          finish(false);
          return;
        }
        nonceC = randomBytes(32).toString("base64url");
        socket.send(
          JSON.stringify({
            t: "hello",
            v: PROTOCOL_VERSION,
            id: state.self.id,
            target: rev.id,
            nonce: nonceC,
            appVersion: deps.selfInfo.version,
            name: state.self.name,
            platform: deps.selfInfo.platform,
            home: deps.selfInfo.home,
            identityKey: state.self.identityPublicKey,
          }),
        );
      });
      ws.addEventListener("message", (ev: MessageEvent) => {
        const data = normalizeWsData(ev.data);
        if (typeof data !== "string" || !stillRevoked()) {
          finish(false);
          return;
        }
        let msg: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(data);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
          msg = parsed as Record<string, unknown>;
        } catch {
          finish(false);
          return;
        }
        if (msg.t === "unpaired") {
          // The peer already forgot this pair; the revocation is delivered.
          finish(msg.id === rev.id);
          return;
        }
        if (msg.t === "unpair.ack") {
          finish(msg.id === rev.id);
          return;
        }
        if (msg.t === "challenge") {
          if (msg.v !== PROTOCOL_VERSION || msg.id !== rev.id || !validNonce(msg.nonce)) {
            finish(false);
            return;
          }
          let secret: Buffer;
          try {
            secret = Buffer.from(rev.secret, "base64url");
          } catch {
            finish(false);
            return;
          }
          const nonceS = msg.nonce;
          const expected = linkProof(secret, "server", nonceC, nonceS, state.self.id, rev.id);
          if (!proofEquals(msg.proof, expected)) {
            finish(false);
            return;
          }
          const proofC = linkProof(secret, "client", nonceC, nonceS, state.self.id, rev.id);
          socket.send(JSON.stringify({ t: "auth", proof: proofC }));
          return;
        }
        if (msg.t === "ready") {
          if (msg.v !== PROTOCOL_VERSION) {
            finish(false);
            return;
          }
          socket.send(JSON.stringify({ t: "unpair" }));
          return;
        }
        finish(false);
      });
      ws.addEventListener("close", () => finish(false));
      ws.addEventListener("error", () => finish(false));
    });
  }

  function startRevocationLoop(peerId: string): void {
    if (revocationLoops.has(peerId)) return;
    const initial = state.revocations[peerId];
    if (!initial?.dialUrl) return;
    revocationLoops.add(peerId);
    void (async () => {
      let failures = 0;
      while (!disposed) {
        const rev = state.revocations[peerId];
        if (!rev) break;
        if (state.peers[peerId]) {
          delete state.revocations[peerId];
          save();
          break;
        }
        if (Date.now() - rev.revokedAt >= REVOCATION_TTL_MS) {
          delete state.revocations[peerId];
          save();
          break;
        }
        if (!rev.dialUrl) break;
        const check = await checkOutgoingUrl(rev.dialUrl, networkMode, { testLoopbackEncrypted });
        if (!check.ok || !check.url) {
          if (check.reason !== "lookup") break;
        } else {
          const ok = await deliverRevocation(rev, check.url);
          if (ok) {
            if (state.revocations[peerId] === rev) {
              delete state.revocations[peerId];
              save();
            }
            break;
          }
        }
        if (disposed) break;
        const after = state.revocations[peerId];
        if (!after || after.dialUrl !== rev.dialUrl) break;
        failures++;
        // A few quick, jittered attempts for a short restart, then exponential
        // backoff with jitter.
        const quick = failures <= 12;
        const base = quick ? 50 : Math.min(60_000, 1000 * 2 ** Math.min(failures - 12, 6));
        const delay = Math.max(25, Math.min(60_000, Math.round(base * (0.5 + Math.random()))));
        await sleep(delay);
      }
      revocationLoops.delete(peerId);
    })();
  }

  function dialOnce(
    peerId: string,
    peer: PeerRecord,
    check: DialCandidate,
    timeoutMs = 12_000,
  ): Promise<DialAttempt> {
    return new Promise<DialAttempt>((resolve) => {
      const origin: LinkOrigin = { addresses: check.addresses };
      if (!originAllowed(networkMode, origin)) {
        resolve({ link: null, error: `not allowed by ${networkModeLabel(networkMode)}`, code: "network-mode", stopLoop: true });
        return;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(toWsUrl(check.url) + "/api/webui/machines/link");
        ws.binaryType = "arraybuffer";
      } catch {
        resolve({ link: null, error: "invalid address" });
        return;
      }
      const socket = wrapClientWs(ws);
      let link: Link | null = null;
      let settled = false;
      let nonceC = "";
      const dialEncrypted = check.encrypted === true;
      const serverInfo: PeerInfo = { name: null, version: null, platform: null, home: null, identityKey: null };

      const timer = setTimeout(() => fail("handshake timeout"), timeoutMs);
      timer.unref?.();

      const fail = (reason: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!link) {
          try {
            ws.close(1008, reason);
          } catch {
            /* ignore */
          }
        }
        resolve({ link: null, error: reason });
      };

      ws.addEventListener("open", () => {
        nonceC = randomBytes(32).toString("base64url");
        socket.send(
          JSON.stringify({
            t: "hello",
            v: PROTOCOL_VERSION,
            pv: 2,
            enc: dialEncrypted,
            id: state.self.id,
            target: peerId,
            nonce: nonceC,
            appVersion: deps.selfInfo.version,
            name: state.self.name,
            platform: deps.selfInfo.platform,
            home: deps.selfInfo.home,
            identityKey: state.self.identityPublicKey,
          }),
        );
      });

      ws.addEventListener("message", (ev: MessageEvent) => {
        const data = normalizeWsData(ev.data);
        if (link) {
          link.handleMessage(data);
          return;
        }
        if (typeof data !== "string") {
          fail("unexpected binary frame during handshake");
          return;
        }
        let msg: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(data);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
          msg = parsed as Record<string, unknown>;
        } catch {
          fail("bad JSON");
          return;
        }
        const current = state.peers[peerId];
        if (!current || current.secret !== peer.secret) {
          fail("peer gone");
          return;
        }
        if (msg.t === "unpaired") {
          if (msg.id === peerId) forgetPeerLocal(peerId);
          fail("unpaired");
          return;
        }
        if (msg.t === "challenge") {
          if (msg.v !== PROTOCOL_VERSION || msg.id !== peerId || !validNonce(msg.nonce)) {
            fail("bad challenge");
            return;
          }
          let secret: Buffer;
          try {
            secret = Buffer.from(current.secret, "base64url");
          } catch {
            fail("bad secret");
            return;
          }
          const nonceS = msg.nonce;
          const supportsV2 = msg.pv === 2;
          if (supportsV2 && msg.enc !== dialEncrypted) {
            fail("bad transport statement");
            return;
          }
          const proofEnc = supportsV2 ? dialEncrypted : undefined;
          const expected = linkProof(secret, "server", nonceC, nonceS, state.self.id, peerId, proofEnc);
          if (!proofEquals(msg.proof, expected)) {
            fail("bad server proof");
            return;
          }
          const info = parsePeerInfo(msg);
          if (current.identityKey && info.identityKey && info.identityKey !== current.identityKey) {
            fail("identity mismatch");
            return;
          }
          serverInfo.name = info.name;
          serverInfo.version = info.version;
          serverInfo.platform = info.platform;
          serverInfo.home = info.home;
          serverInfo.identityKey = info.identityKey ?? null;
          const proofC = linkProof(secret, "client", nonceC, nonceS, state.self.id, peerId, proofEnc);
          socket.send(JSON.stringify({ t: "auth", proof: proofC }));
          return;
        }
        if (msg.t === "ready") {
          if (msg.v !== PROTOCOL_VERSION) {
            fail("bad ready");
            return;
          }
          const nowPeer = state.peers[peerId];
          if (!nowPeer || nowPeer.secret !== peer.secret) {
            fail("peer changed");
            return;
          }
          if (!originAllowed(networkMode, origin)) {
            fail("not allowed by network mode");
            return;
          }
          clearTimeout(timer);
          settled = true;
          link = activateLink(peerId, "client", socket, serverInfo, dialEncrypted, origin, {
            url: check.url,
            kind: check.kind,
            at: Date.now(),
          });
          resolve({ link });
          return;
        }
        fail("unexpected handshake message");
      });

      ws.addEventListener("close", () => {
        clearTimeout(timer);
        if (link) link.handleSocketClose();
        else fail("closed");
      });
      ws.addEventListener("error", () => {
        if (!link) fail("connect error");
      });
    });
  }

  function startDial(peerId: string): void {
    const peer = state.peers[peerId];
    if (!peer || !canDialPeer(peer) || dialLoops.has(peerId)) return;
    dialLoops.add(peerId);
    void (async () => {
      let failures = 0;
      while (!disposed) {
        const current = state.peers[peerId];
        if (!current || !canDialPeer(current)) break;
        const active = linksByPeer.get(peerId);
        if (active) {
          await active.whenClosed();
          failures = 0;
        } else {
          const requireEncrypted = current.encrypted === true || current.origin === "introduced";
          const res = await dialBest(peerId, current, requireEncrypted);
          if (res.link) {
            failures = 0;
            await res.link.whenClosed();
          } else {
            failures++;
            notePeerOffline(peerId, res.code ?? "machine-unreachable", res.detail);
            if (res.stopLoop) break;
          }
        }
        if (disposed) break;
        const after = state.peers[peerId];
        if (!after || !canDialPeer(after)) break;
        const base = Math.min(60_000, 1_000 * 2 ** Math.min(failures, 6));
        const delay = Math.max(1_000, Math.min(60_000, base * (0.75 + Math.random() * 0.5)));
        await sleep(delay);
      }
      dialLoops.delete(peerId);
    })();
  }

  // ---- Remote event subscriptions -----------------------------------------

  function reconcileRemoteSubs(): void {
    const want = new Map<string, { link: Link; target?: string }>();
    if (deps.hasBrowserClients()) {
      for (const peer of Object.values(state.peers)) {
        const link = linksByPeer.get(peer.id);
        if (link) want.set(peer.id, { link });
      }
      for (const p of relayedMachines().values()) {
        if (!p.online || want.has(p.id)) continue;
        const link = linksByPeer.get(p.via);
        if (link) want.set(p.id, { link, target: p.id });
      }
    }
    for (const [id, sub] of remoteSubs) {
      const w = want.get(id);
      if (!w || w.link !== sub.link || w.target !== sub.target) {
        sub.controller.abort();
        remoteSubs.delete(id);
      }
    }
    for (const [id, w] of want) {
      if (remoteSubs.has(id)) continue;
      const controller = new AbortController();
      const sub = { controller, link: w.link, target: w.target };
      remoteSubs.set(id, sub);
      void runRemoteSub(id, w.link, w.target, controller).finally(() => {
        if (remoteSubs.get(id)?.controller === controller) remoteSubs.delete(id);
      });
    }
  }

  async function runRemoteSub(machineId: string, link: Link, target: string | undefined, controller: AbortController): Promise<void> {
    while (!controller.signal.aborted && !disposed) {
      if (!link.isOpen) break;
      try {
        const res = await link.openHttp({
          ...(target ? { target } : {}),
          method: "GET",
          path: "/api/event?scope=local",
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let dataLines: string[] = [];
        const flush = (): void => {
          if (dataLines.length === 0) return;
          const payload = dataLines.join("");
          dataLines = [];
          try {
            const parsed: unknown = JSON.parse(payload);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              deps.forwardRemoteEvent(machineId, parsed as Record<string, unknown>);
            }
          } catch {
            /* malformed SSE payload */
          }
        };
        for (;;) {
          if (controller.signal.aborted) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed === "") {
              flush();
              continue;
            }
            if (trimmed.startsWith(":")) continue;
            if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trimStart());
          }
        }
        if (controller.signal.aborted) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      } catch {
        if (controller.signal.aborted) break;
      }
      if (controller.signal.aborted || disposed) break;
      if (!link.isOpen) break;
      if (remoteSubs.get(machineId)?.controller !== controller) break;
      await sleep(1_000);
    }
  }

  // ---- Incoming HTTP / WebSocket over a link -------------------------------

  function onIncomingHttp(link: Link, incoming: IncomingHttpRequest): void {
    if (linksByPeer.get(link.peerId) !== link) {
      incoming.respondJson(403, { error: "link no longer trusted" });
      return;
    }
    if (!isLinkAllowed(link)) {
      incoming.respondJson(403, { error: "not allowed by network mode" });
      link.close(4003, "not allowed by network mode");
      return;
    }
    const identity = resolveLinkPeer(link, incoming);
    if (!identity.ok) {
      incoming.respondJson(400, { error: identity.error });
      return;
    }
    if (incoming.target && incoming.target !== state.self.id) {
      if (incoming.target === link.peerId) {
        incoming.respondJson(503, { error: "relay loop prevented" });
        return;
      }
      const peer = state.peers[incoming.target];
      const targetLink = peer ? linksByPeer.get(incoming.target) : undefined;
      if (!targetLink) {
        incoming.respondJson(503, { error: "machine offline", offline: true });
        return;
      }
      void (async () => {
        try {
          const everyHopEncrypted =
            link.encrypted === true &&
            targetLink.encrypted === true &&
            (incoming.relayed !== true || incoming.everyHopEncrypted === true);
          const res = await targetLink.openHttp({
            method: incoming.method,
            path: incoming.path,
            headers: incoming.headers,
            relayed: true,
            relayedFrom: identity.peer.id,
            ...(everyHopEncrypted ? { everyHopEncrypted: true } : {}),
            body: incoming.body,
            signal: incoming.signal,
          });
          incoming.respond(res.status, res.statusText, res.headers, res.body);
        } catch (err) {
          incoming.respondJson(503, {
            error: err instanceof Error ? err.message : "relay failed",
            offline: true,
          });
        }
      })();
      return;
    }
    void handleLocalLinkHttp(incoming, identity.peer);
  }

  async function handleLocalLinkHttp(
    incoming: IncomingHttpRequest,
    peerIdentity: PeerIdentity,
  ): Promise<void> {
    if (!server) {
      incoming.respondJson(503, { error: "server not ready" });
      return;
    }
    try {
      const method = incoming.method.toUpperCase();
      const headers = filterLinkHeaders(incoming.headers);
      const hasBody = method !== "GET" && method !== "HEAD";
      const url = `http://localhost${incoming.path.startsWith("/") ? incoming.path : `/${incoming.path}`}`;
      const init: RequestInit = {
        method,
        headers,
        signal: incoming.signal,
      };
      if (hasBody) {
        init.body = incoming.body;
        (init as RequestInit & { duplex?: string }).duplex = "half";
      }
      const req = new Request(url, init);
      const res = await deps.handleRequest(req, server, { trusted: true, peer: peerIdentity });
      if (!res) {
        incoming.respondJson(500, { error: "no response" });
        return;
      }
      const resHeaders = filterResponseHeaders(res.headers);
      const onAbort = (): void => {
        void res.body?.cancel().catch(() => undefined);
      };
      if (incoming.signal.aborted) onAbort();
      else incoming.signal.addEventListener("abort", onAbort, { once: true });
      incoming.respond(res.status, res.statusText, resHeaders, res.body ?? null);
    } catch (err) {
      incoming.respondJson(502, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  function onIncomingWs(link: Link, req: IncomingWsRequest): void {
    const pathname = req.path.split("?")[0] ?? req.path;
    if (linksByPeer.get(link.peerId) !== link) {
      req.reject(403, "link no longer trusted");
      return;
    }
    if (!isLinkAllowed(link)) {
      req.reject(403, "not allowed by network mode");
      link.close(4003, "not allowed by network mode");
      return;
    }
    const identity = resolveLinkPeer(link, req);
    if (!identity.ok) {
      req.reject(400, identity.error);
      return;
    }
    if (req.target && req.target !== state.self.id) {
      if (req.target === link.peerId) {
        req.reject(503, "relay loop prevented");
        return;
      }
      const peer = state.peers[req.target];
      const targetLink = peer ? linksByPeer.get(req.target) : undefined;
      if (!targetLink) {
        req.reject(503, "machine offline");
        return;
      }
      void (async () => {
        let inbound: WsConn | null = null;
        let closed = false;
        try {
          const out = await targetLink.openWs(
            undefined,
            req.path,
            req.headers,
            {
              onText: (t) => {
                if (!closed) inbound?.sendText(t);
              },
              onBinary: (b) => {
                if (!closed) inbound?.sendBinary(b);
              },
              onClose: (c, r) => {
                if (closed) return;
                closed = true;
                inbound?.close(c, r);
              },
            },
            { relayed: true, relayedFrom: identity.peer.id },
          );
          inbound = req.accept({
            onText: (t) => {
              if (!closed) out.sendText(t);
            },
            onBinary: (b) => {
              if (!closed) out.sendBinary(b);
            },
            onClose: (c, r) => {
              if (closed) return;
              closed = true;
              out.close(c, r);
            },
          });
        } catch (err) {
          req.reject(503, err instanceof Error ? err.message : "relay failed");
        }
      })();
      return;
    }
    if (isDeniedOverLink("GET", pathname)) {
      req.reject(403, "forbidden over machine link");
      return;
    }
    if (!req.path.startsWith("/api")) {
      req.reject(404, "unknown websocket path");
      return;
    }
    void (async () => {
      let engineWs: WebSocket;
      try {
        engineWs = await deps.openEngineWebSocket(req.path, filterLinkHeaders(req.headers));
      } catch (err) {
        req.reject(502, err instanceof Error ? err.message : "engine websocket failed");
        return;
      }
      let closed = false;
      let conn: WsConn | null = null;
      const pending: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Uint8Array }> = [];
      const flush = (): void => {
        const items = pending.splice(0, pending.length);
        for (const item of items) {
          if (closed) return;
          if (item.kind === "text") engineWs.send(item.text);
          else engineWs.send(item.data as unknown as ArrayBuffer);
        }
      };
      conn = req.accept({
        onText: (text) => {
          if (closed) return;
          if (engineWs.readyState === WebSocket.OPEN) engineWs.send(text);
          else pending.push({ kind: "text", text });
        },
        onBinary: (data) => {
          if (closed) return;
          if (engineWs.readyState === WebSocket.OPEN) engineWs.send(data as unknown as ArrayBuffer);
          else pending.push({ kind: "binary", data: data.slice() });
        },
        onClose: (code, reason) => {
          if (closed) return;
          closed = true;
          try {
            engineWs.close(code, reason);
          } catch {
            /* ignore */
          }
        },
      });
      if (engineWs.readyState === WebSocket.OPEN) flush();
      engineWs.addEventListener("message", (ev: MessageEvent) => {
        if (closed) return;
        const data = ev.data;
        if (typeof data === "string") conn?.sendText(data);
        else {
          const bytes = asBytes(data);
          if (bytes) conn?.sendBinary(bytes);
        }
      });
      engineWs.addEventListener("close", (ev: CloseEvent) => {
        if (closed) return;
        closed = true;
        conn?.close(ev.code || 1000, ev.reason || "");
      });
      engineWs.addEventListener("error", () => {
        if (closed) return;
        closed = true;
        conn?.close(1011, "engine websocket error");
      });
    })();
  }

  // ---- Browser-facing WS bridge -------------------------------------------

  function sendBrowserText(bridge: BrowserWsBridge, text: string): void {
    if (bridge.closed) return;
    try {
      bridge.ws.send(text);
    } catch {
      /* browser gone */
    }
  }

  function sendBrowserBinary(bridge: BrowserWsBridge, data: Uint8Array): void {
    if (bridge.closed) return;
    try {
      bridge.ws.send(data);
    } catch {
      /* browser gone */
    }
  }

  function finishBridge(bridge: BrowserWsBridge, code: number, reason: string): void {
    if (bridge.closed) return;
    bridge.closed = true;
    bridge.queue = [];
    browserWs.delete(bridge.ws);
    try {
      bridge.ws.close(code, reason);
    } catch {
      /* ignore */
    }
    try {
      if (bridge.conn) bridge.conn.close(code, reason);
    } catch {
      /* ignore */
    }
    try {
      if (bridge.engine) bridge.engine.close(code === 1000 ? 1000 : code, reason);
    } catch {
      /* ignore */
    }
  }

  function bridgeSendText(bridge: BrowserWsBridge, text: string): void {
    if (bridge.closed) return;
    if (bridge.conn) bridge.conn.sendText(text);
    else if (bridge.engine && bridge.engine.readyState === WebSocket.OPEN) bridge.engine.send(text);
    else bridge.queue.push({ kind: "text", text });
  }

  function bridgeSendBinary(bridge: BrowserWsBridge, data: Uint8Array): void {
    if (bridge.closed) return;
    if (bridge.conn) bridge.conn.sendBinary(data);
    else if (bridge.engine && bridge.engine.readyState === WebSocket.OPEN) bridge.engine.send(data as unknown as ArrayBuffer);
    else bridge.queue.push({ kind: "binary", data: data.slice() });
  }

  function flushBridgeQueue(bridge: BrowserWsBridge): void {
    const items = bridge.queue.splice(0, bridge.queue.length);
    for (const item of items) {
      if (bridge.closed) return;
      if (item.kind === "text") {
        if (bridge.conn) bridge.conn.sendText(item.text);
        else if (bridge.engine?.readyState === WebSocket.OPEN) bridge.engine.send(item.text);
      } else {
        if (bridge.conn) bridge.conn.sendBinary(item.data);
        else if (bridge.engine?.readyState === WebSocket.OPEN) bridge.engine.send(item.data as unknown as ArrayBuffer);
      }
    }
  }

  async function connectBrowserBridge(bridge: BrowserWsBridge): Promise<void> {
    const target = resolveMachine(bridge.targetId);
    if (target.kind === "unknown" || target.kind === "offline") {
      finishBridge(bridge, 1011, "machine offline");
      return;
    }
    if (target.kind === "self") {
      let engine: WebSocket;
      try {
        engine = await deps.openEngineWebSocket(bridge.path, bridge.headers);
      } catch (err) {
        finishBridge(bridge, 1011, err instanceof Error ? err.message : "engine websocket failed");
        return;
      }
      if (bridge.closed) {
        try {
          engine.close();
        } catch {
          /* ignore */
        }
        return;
      }
      bridge.engine = engine;
      flushBridgeQueue(bridge);
      engine.addEventListener("message", (ev: MessageEvent) => {
        if (bridge.closed) return;
        const data = ev.data;
        if (typeof data === "string") sendBrowserText(bridge, data);
        else {
          const bytes = asBytes(data);
          if (bytes) sendBrowserBinary(bridge, bytes);
        }
      });
      engine.addEventListener("close", (ev: CloseEvent) => {
        if (bridge.closed) return;
        finishBridge(bridge, ev.code || 1000, ev.reason || "");
      });
      engine.addEventListener("error", () => {
        if (bridge.closed) return;
        finishBridge(bridge, 1011, "engine websocket error");
      });
      return;
    }
    const handlers: WsHandlers = {
      onText: (text) => sendBrowserText(bridge, text),
      onBinary: (data) => sendBrowserBinary(bridge, data),
      onClose: (code, reason) => {
        if (bridge.closed) return;
        finishBridge(bridge, code || 1000, reason || "");
      },
    };
    try {
      const conn = await target.link.openWs(
        target.kind === "relay" ? bridge.targetId : undefined,
        bridge.path,
        bridge.headers,
        handlers,
        bridge.peer ? { relayed: true, relayedFrom: bridge.peer.id } : undefined,
      );
      if (bridge.closed) {
        conn.close(1000, "");
        return;
      }
      bridge.conn = conn;
      flushBridgeQueue(bridge);
    } catch (err) {
      finishBridge(bridge, 1011, err instanceof Error ? err.message : "websocket failed");
    }
  }

  // ---- Pairing -------------------------------------------------------------

  function pruneInvites(now = Date.now()): void {
    for (const [key, inv] of invites) {
      if (inv.expiresAt <= now) invites.delete(key);
    }
  }

  // The agent config tool runs through an approval; while its machine_join
  // action executes, that approved record names the chat.
  function activeAgentJoinBy(): ConnectNoticeBy {
    try {
      const base = deps.stateFile.split("/").pop() || "machines.json";
      const approvalsFile = join(dirname(deps.stateFile), base.replace(/^machines/, "approvals"));
      const parsed = JSON.parse(readFileSync(approvalsFile, "utf8")) as Record<string, unknown>;
      const rawRecords =
        parsed && typeof parsed === "object" && parsed.records && typeof parsed.records === "object"
          ? Object.values(parsed.records as Record<string, unknown>)
          : [];
      let best: Record<string, unknown> | null = null;
      let bestDecided = -1;
      for (const item of rawRecords) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (rec.kind !== "machine_join" || rec.status !== "approved" || rec.executing !== true) continue;
        const decided = typeof rec.decidedAt === "number" ? rec.decidedAt : 0;
        if (!best || decided >= bestDecided) {
          best = rec;
          bestDecided = decided;
        }
      }
      const title = best && typeof best.chatTitle === "string" ? best.chatTitle.trim().slice(0, 200) : "";
      return { kind: "agent", chatTitle: title || null };
    } catch {
      return { kind: "agent", chatTitle: null };
    }
  }

  async function handlePair(req: Request, srv: BunServer): Promise<Response> {
    const address = peerIP(req, srv, deps.trustProxy);
    if (!incomingAllowed(networkMode, address)) {
      return Response.json(
        { error: `pairing refused: ${networkRefusal(networkMode)}` },
        { status: 403 },
      );
    }
    const ip = address;
    const limit = rateLimitStatus(ip, "pair");
    if (limit.limited) {
      return Response.json(
        { error: `Too many attempts — try again in ${limit.retryAfter}s.` },
        { status: 429, headers: { "retry-after": String(limit.retryAfter) } },
      );
    }
    const fail = (): Response => {
      recordAuthFailure(ip, "pair");
      return Response.json({ error: "pairing failed" }, { status: 403 });
    };
    const body = await readBodyLimited(req, 16 * 1024);
    if (!body.ok) return fail();
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(body.text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail();
      parsed = raw as Record<string, unknown>;
    } catch {
      return fail();
    }
    const code = parsed.code;
    const id = parsed.id;
    const name = parsed.name;
    if (typeof code !== "string" || typeof id !== "string" || typeof name !== "string") return fail();
    if (!MACHINE_ID_RE.test(id) || id === state.self.id || name.trim().length === 0 || name.length > 100) return fail();

    const now = Date.now();
    const hash = hashInviteCode(code);
    let match: InviteEntry | null = null;
    for (const [key, inv] of invites) {
      if (inv.expiresAt <= now) {
        invites.delete(key);
        continue;
      }
      if (inv.hash.length === hash.length && timingSafeEqual(inv.hash, hash)) match = inv;
    }
    if (!match) return fail();
    invites.delete(match.key);

    const secret = randomBytes(32).toString("base64url");
    const pairedAddresses = cleanAddressList(parsed.addresses, testLoopbackEncrypted);
    const peer: PeerRecord = {
      id,
      name: name.trim().slice(0, 100),
      secret,
      dialUrl: null,
      encrypted: false,
      addedAt: Date.now(),
      lastSeen: null,
      version: null,
      platform: null,
      home: null,
      identityKey: typeof parsed.identityKey === "string" && parsed.identityKey.length >= 16 ? parsed.identityKey : null,
      origin: "manual",
      introducedBy: null,
      addresses: pairedAddresses,
      addressesAt: pairedAddresses.length > 0 ? Date.now() : null,
      offline: null,
    };
    const wasPaired = !!state.peers[id];
    const noticeEncrypted = parsed.encrypted === true;
    const noticeBy = parseConnectNoticeBy(parsed.by);
    const oldLink = linksByPeer.get(id);
    if (oldLink) {
      linksByPeer.delete(id);
      oldLink.close(4002, "re-paired");
    }
    state.peers[id] = peer;
    delete state.revocations[id];
    delete state.globalUnpairs[id];
    clearUnpaired(id);
    clearAcceptedIntroductions(id);
    save();
    clearAuthFailures(ip, "pair");
    broadcastPeersToAll();
    if (!wasPaired) addConnectNotice(peer, noticeEncrypted, noticeBy);
    notifyChanged();
    return Response.json({ id: state.self.id, name: state.self.name, secret, identityKey: state.self.identityPublicKey });
  }

  function requestOrigin(req: Request, url: URL): string | null {
    const origin = req.headers.get("origin");
    if (origin && origin !== "null") {
      try {
        const u = new URL(origin);
        if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
      } catch {
        /* fall through */
      }
    }
    const proto = deps.trustProxy
      ? req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(/:$/, "")
      : url.protocol.replace(/:$/, "");
    const host = deps.trustProxy
      ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host") || url.host
      : req.headers.get("host") || url.host;
    try {
      const u = new URL(`${proto}://${host}`);
      if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
    } catch {
      /* ignore */
    }
    return url.origin;
  }

  function collectUrls(req: Request, url: URL): string[] {
    const out: string[] = [];
    const add = (u: string | null | undefined): void => {
      if (!u) return;
      const normalized = u.replace(/\/+$/, "");
      if (normalized.length > 0 && !out.includes(normalized)) out.push(normalized);
    };
    add(deps.publicUrl);
    add(requestOrigin(req, url));
    const bind = hostnameOf(deps.bindHost);
    const wildcard = isWildcardHostname(deps.bindHost) || isWildcardHostname(bind);
    const loopbackBind = isLoopbackHostname(bind);
    if (!loopbackBind || wildcard) {
      const ifaces = networkInterfaces();
      for (const entries of Object.values(ifaces)) {
        if (!entries) continue;
        for (const entry of entries) {
          if (entry.internal) continue;
          const addr = entry.address;
          if (addr === "127.0.0.1" || addr === "::1" || addr.startsWith("127.")) continue;
          if (!wildcard && addr.toLowerCase() !== bind.toLowerCase()) continue;
          if (entry.family === "IPv6") {
            if (wildcard && bind === "0.0.0.0") continue;
            add(`http://[${addr}]:${deps.port}`);
          } else {
            add(`http://${addr}:${deps.port}`);
          }
        }
      }
    }
    return out;
  }

  function handleInvite(req: Request, url: URL): Response {
    pruneInvites();
    rememberOrigin(requestOrigin(req, url));
    const code = randomBytes(16).toString("hex");
    const hash = hashInviteCode(code);
    const key = hash.toString("hex");
    const expiresAt = Date.now() + inviteTtlMs;
    invites.set(key, { key, hash, expiresAt });
    const invite = encodeInvite({
      v: 1,
      id: state.self.id,
      name: state.self.name,
      urls: collectUrls(req, url),
      code,
    });
    return Response.json({ invite, expiresAt });
  }

  async function handleJoin(req: Request, noticeBy: ConnectNoticeBy = { kind: "you" }): Promise<Response> {
    const body = await readBodyLimited(req, 64 * 1024);
    if (!body.ok) {
      return Response.json({ error: body.tooLarge ? "request body too large" : "invalid request body" }, { status: 400 });
    }
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(body.text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("shape");
      parsed = raw as Record<string, unknown>;
    } catch {
      return Response.json({ error: "invalid JSON body" }, { status: 400 });
    }
    if (typeof parsed.invite !== "string") return Response.json({ error: "invite (string) required" }, { status: 400 });
    const invite = decodeInvite(parsed.invite);
    if (!invite) return Response.json({ error: "invalid invite" }, { status: 400 });
    if (!MACHINE_ID_RE.test(invite.id)) return Response.json({ error: "invalid invite machine id" }, { status: 400 });
    if (invite.id === state.self.id) return Response.json({ error: "cannot pair a machine with itself" }, { status: 400 });
    if (typeof invite.code !== "string" || invite.code.length < 8) {
      return Response.json({ error: "invalid invite code" }, { status: 400 });
    }

    const errors: string[] = [];
    const candidates: Array<{ url: string; encrypted: boolean; addresses: string[] }> = [];
    for (const raw of invite.urls) {
      const check = await checkOutgoingUrl(raw, networkMode, { testLoopbackEncrypted });
      if (check.ok && check.url) {
        candidates.push({
          url: check.url,
          encrypted: check.encrypted === true,
          addresses: check.addresses ?? [],
        });
      } else if (!check.ok && check.error) errors.push(check.error);
    }
    if (candidates.length === 0) {
      return Response.json({ error: `could not pair: ${errors.join("; ") || "invite has no usable addresses"}` }, { status: 400 });
    }

    for (const cand of candidates) {
      try {
        const res = await fetch(`${cand.url}/api/webui/machines/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            code: invite.code,
            id: state.self.id,
            name: state.self.name,
            encrypted: cand.encrypted,
            by: noticeBy,
            identityKey: state.self.identityPublicKey,
            addresses: collectLocalAddresses(),
          }),
          signal: AbortSignal.timeout(8_000),
          redirect: "manual",
        });
        if (!res.ok) {
          errors.push(`${cand.url}: HTTP ${res.status}`);
          continue;
        }
        const data = (await res.json()) as Record<string, unknown>;
        if (
          data.id !== invite.id ||
          typeof data.name !== "string" ||
          typeof data.secret !== "string" ||
          data.secret.length < 16
        ) {
          errors.push(`${cand.url}: unexpected pair response`);
          continue;
        }
        const existing = state.peers[invite.id];
        const wasPaired = !!existing;
        const oldLink = linksByPeer.get(invite.id);
        const initialAddresses: StoredAddress[] = [{ url: cand.url, kind: addressKindForUrl(cand.url) }];
        const peer: PeerRecord = {
          id: invite.id,
          name: data.name.trim().slice(0, 100) || invite.name,
          secret: data.secret,
          dialUrl: cand.url,
          encrypted: cand.encrypted,
          addedAt: existing?.addedAt ?? Date.now(),
          lastSeen: null,
          version: existing?.version ?? null,
          platform: existing?.platform ?? null,
          home: existing?.home ?? null,
          identityKey:
            typeof data.identityKey === "string" && data.identityKey.length >= 16
              ? data.identityKey
              : existing?.identityKey ?? null,
          origin: existing?.origin ?? "manual",
          introducedBy: existing?.introducedBy ?? null,
          addresses: initialAddresses,
          addressesAt: Date.now(),
          offline: null,
        };
        if (oldLink) {
          linksByPeer.delete(peer.id);
          oldLink.close(4002, "re-paired");
        }
        state.peers[peer.id] = peer;
        delete state.revocations[peer.id];
        delete state.globalUnpairs[peer.id];
        clearUnpaired(peer.id);
        clearAcceptedIntroductions(peer.id);
        save();
        if (!wasPaired) addConnectNotice(peer, cand.encrypted, noticeBy);
        notifyChanged();
        startDial(peer.id);
        return Response.json({ ok: true, machine: { id: peer.id, name: peer.name } });
      } catch (err) {
        errors.push(`${cand.url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return Response.json({ error: `could not pair: ${errors.join("; ")}` }, { status: 502 });
  }

  function handlePatchSelf(req: Request): Promise<Response> | Response {
    return (async () => {
      const body = await readBodyLimited(req, 4 * 1024);
      if (!body.ok) {
        return Response.json({ error: body.tooLarge ? "request body too large" : "invalid request body" }, { status: 400 });
      }
      let parsed: Record<string, unknown>;
      try {
        const raw: unknown = JSON.parse(body.text);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("shape");
        parsed = raw as Record<string, unknown>;
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      if (typeof parsed.name !== "string") return Response.json({ error: "name (string) required" }, { status: 400 });
      const name = parsed.name.trim();
      if (name.length === 0 || name.length > 100) {
        return Response.json({ error: "name must be 1-100 characters" }, { status: 400 });
      }
      state.self.name = name;
      save();
      sendSelfUpdateToAll();
      notifyChanged();
      return Response.json({ ok: true, self: selfInfo() });
    })();
  }

  // ---- Move feature peer bridge --------------------------------------------

  function requestBodyStream(body: BodyInit | null | undefined): ReadableStream<Uint8Array> | null {
    if (body == null) return null;
    if (body instanceof ReadableStream) return body as ReadableStream<Uint8Array>;
    if (typeof body === "string") {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      });
    }
    if (body instanceof Uint8Array) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      });
    }
    if (body instanceof ArrayBuffer) {
      const bytes = new Uint8Array(body);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    }
    if (ArrayBuffer.isView(body)) {
      const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    }
    if (typeof Blob !== "undefined" && body instanceof Blob) return body.stream();
    return null;
  }

  async function peerFetch(machineId: string, path: string, init: RequestInit = {}): Promise<Response> {
    const target = resolveMachine(machineId);
    if (target.kind === "unknown") {
      return Response.json({ error: `unknown machine: ${machineId}` }, { status: 404 });
    }
    if (target.kind === "offline") {
      return Response.json({ error: `machine ${machineId} is offline`, offline: true }, { status: 503 });
    }
    const method = (init.method ?? "GET").toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && init.body != null;
    if (target.kind === "self") {
      if (!server) return Response.json({ error: "server not ready" }, { status: 503 });
      const headers = new Headers(init.headers);
      const reqInit: RequestInit = { method, headers, signal: init.signal };
      if (hasBody) {
        (reqInit as RequestInit & { duplex?: string }).body = requestBodyStream(init.body);
        (reqInit as RequestInit & { duplex?: string }).duplex = "half";
      }
      const req = new Request(`http://localhost${path}`, reqInit);
      return (await deps.handleRequest(req, server, { trusted: true })) ?? Response.json({ error: "no response" }, { status: 500 });
    }
    const headerRecord: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headerRecord[k] = v;
      });
    }
    const filtered = filterLinkHeaders(headerRecord);
    try {
      const res = await target.link.openHttp({
        ...(target.kind === "relay" ? { target: machineId } : {}),
        method,
        path,
        headers: filtered,
        body: hasBody ? requestBodyStream(init.body) : null,
        signal: init.signal ?? undefined,
      });
      const responseHeaders = new Headers();
      for (const [k, v] of res.headers) responseHeaders.append(k, v);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: responseHeaders });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : "machine unreachable", offline: true },
        { status: 503 },
      );
    }
  }

  function localRequest(path: string, init: RequestInit = {}): Promise<Response> {
    if (!server) return Promise.reject(new Error("server not ready"));
    const method = (init.method ?? "GET").toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && init.body != null;
    const headers = new Headers(init.headers);
    const reqInit: RequestInit = { method, headers, signal: init.signal };
    if (hasBody) {
      (reqInit as RequestInit & { duplex?: string }).body = requestBodyStream(init.body);
      (reqInit as RequestInit & { duplex?: string }).duplex = "half";
    }
    const req = new Request(`http://localhost${path}`, reqInit);
    return Promise.resolve(deps.handleRequest(req, server, { trusted: true })).then(
      (res) => res ?? Response.json({ error: "no response" }, { status: 500 }),
    );
  }

  async function readRunningChats(): Promise<{ chats: number; subagents: number } | null> {
    if (!server) return null;
    try {
      const res = await localRequest("/api/session/active", { signal: AbortSignal.timeout(1800) });
      if (!res.ok) return null;
      const body = (await res.json()) as unknown;
      const root = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      const dataRaw = root.data;
      const map =
        dataRaw && typeof dataRaw === "object" && !Array.isArray(dataRaw)
          ? (dataRaw as Record<string, unknown>)
          : root;
      const ids = Object.keys(map).filter((id) => /^ses/.test(id));
      if (ids.length === 0) return { chats: 0, subagents: 0 };
      for (const id of ids) {
        if (sessionParents.has(id)) continue;
        try {
          const infoRes = await localRequest(`/api/session/${encodeURIComponent(id)}`, {
            signal: AbortSignal.timeout(1800),
          });
          if (!infoRes.ok) return null;
          const infoBody = (await infoRes.json()) as unknown;
          const infoRoot =
            infoBody && typeof infoBody === "object" && !Array.isArray(infoBody)
              ? (infoBody as Record<string, unknown>)
              : {};
          const info =
            infoRoot.data && typeof infoRoot.data === "object" && !Array.isArray(infoRoot.data)
              ? (infoRoot.data as Record<string, unknown>)
              : infoRoot;
          sessionParents.set(id, typeof info.parentID === "string" && info.parentID.length > 0 ? info.parentID : null);
        } catch {
          return null;
        }
      }
      let chats = 0;
      let subagents = 0;
      for (const id of ids) {
        if (sessionParents.get(id)) subagents++;
        else chats++;
      }
      if (sessionParents.size > 2000) {
        const active = new Set(ids);
        for (const id of [...sessionParents.keys()]) {
          if (!active.has(id)) sessionParents.delete(id);
        }
      }
      return { chats, subagents };
    } catch {
      return null;
    }
  }

  const loadSampler = createLoadSampler({
    home: deps.selfInfo.home,
    activeChats: readRunningChats,
    isPaired: () => Object.keys(state.peers).length > 0,
    onSample: (snapshot) => {
      for (const link of linksByPeer.values()) link.sendControl({ t: "load", load: snapshot });
    },
  });

  function sendLoadToLink(link: Link): void {
    void loadSampler
      .getLocalLoad(true)
      .then((snapshot) => {
        if (linksByPeer.get(link.peerId) !== link) return;
        link.sendControl({ t: "load", load: snapshot });
      })
      .catch(() => undefined);
  }

  function pruneReservations(now = Date.now()): void {
    let localChanged = false;
    for (const [id, r] of localReservations) {
      if (r.expiresAt <= now) {
        localReservations.delete(id);
        localChanged = true;
      }
    }
    for (const [peer, list] of peerReservations) {
      const next = list.filter((r) => r.expiresAt > now);
      if (next.length !== list.length) peerReservations.set(peer, next);
    }
    if (localChanged && !disposed) broadcastReservations();
  }

  function allActiveReservations(now = Date.now()): LoadReservation[] {
    pruneReservations(now);
    const map = new Map<string, LoadReservation>();
    for (const r of localReservations.values()) if (r.expiresAt > now) map.set(r.id, r);
    for (const list of peerReservations.values()) {
      for (const r of list) if (r.expiresAt > now) map.set(r.id, r);
    }
    return [...map.values()];
  }

  function dropLocalReservationsForMachine(machineId: string): boolean {
    let changed = false;
    for (const [id, r] of localReservations) {
      if (r.machine === machineId) {
        localReservations.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function broadcastReservations(): void {
    if (disposed) return;
    const list = allActiveReservations();
    for (const link of linksByPeer.values()) link.sendControl({ t: "reservations", list });
  }

  function sendReservationsToLink(link: Link): void {
    link.sendControl({ t: "reservations", list: allActiveReservations() });
  }

  function releaseLocalReservations(by: string): number {
    let released = 0;
    for (const [id, r] of localReservations) {
      if (r.by === by) {
        localReservations.delete(id);
        released++;
      }
    }
    if (released > 0) broadcastReservations();
    return released;
  }

  function releaseLocalReservationById(id: string): void {
    if (localReservations.delete(id)) broadcastReservations();
  }

  function createAgentReservation(machineId: string, by: string): LoadReservation {
    const now = Date.now();
    const created: LoadReservation = {
      id: "rsv_" + randomBytes(9).toString("base64url"),
      machine: machineId,
      by: by.slice(0, 160) || "agent",
      purpose: "agent",
      createdAt: now,
      expiresAt: now + RESERVATION_TTL_MS,
    };
    localReservations.set(created.id, created);
    if (localReservations.size > 200) {
      const oldest = [...localReservations.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (oldest) localReservations.delete(oldest.id);
    }
    broadcastReservations();
    return created;
  }

  async function selectAgentTarget(
    selectorRaw: string,
    by: string,
    exclude?: Set<string>,
  ): Promise<
    | { ok: true; machineId: string; machineName: string; self: boolean; reservationId?: string }
    | { ok: false; status: number; error: string; code?: string }
  > {
    const selector = selectorRaw.trim();
    if (!selector) return { ok: false, status: 400, error: "machine is required" };
    const report = (await loadReport("agent")) as {
      self: Record<string, unknown>;
      machines: Array<Record<string, unknown>>;
    };
    const rows = [report.self, ...report.machines];
    const asCandidate = (m: Record<string, unknown>): RankCandidate => ({
      id: String(m.id),
      name: String(m.name ?? m.id),
      online: m.online === true,
      self: m.self === true,
      encrypted: m.encrypted === true,
      load: (m.load ?? null) as MachineLoadSnapshot | null,
      ageMs: typeof m.ageMs === "number" ? m.ageMs : null,
      stale: m.stale === true,
      unknown: m.unknown === true,
      reservationCount: typeof m.reservationCount === "number" ? m.reservationCount : 0,
      hasProject: m.self === true,
      linkSlow: linkIsSlow(String(m.id), m.via),
    });

    if (selector !== "auto") {
      const lower = selector.toLowerCase();
      const matches = rows.filter(
        (r) => String(r.id) === selector || String(r.name ?? "").toLowerCase() === lower,
      );
      if (matches.length === 0) {
        return { ok: false, status: 404, error: `unknown or unpaired machine: ${selector}` };
      }
      if (matches.length > 1) {
        return { ok: false, status: 409, error: `machine name "${selector}" is ambiguous; use its id` };
      }
      const chosen = asCandidate(matches[0]!);
      if (!chosen.online) {
        return { ok: false, status: 503, error: `machine ${chosen.name} is offline` };
      }
      if (chosen.load && machineIsBusy(chosen.load, chosen.reservationCount ?? 0, "agent")) {
        return {
          ok: false,
          status: 409,
          code: "machine_busy",
          error: `machine ${chosen.name} is busy for agents right now (memory, CPU or capacity limit reached)`,
        };
      }
      const reservation = createAgentReservation(chosen.id, by);
      return {
        ok: true,
        machineId: chosen.id,
        machineName: chosen.name,
        self: chosen.self === true,
        reservationId: reservation.id,
      };
    }

    const ranked = rankMachines(rows.map(asCandidate), { for: "agent" });
    let sawBusy = false;
    for (const r of ranked.ordered) {
      if (exclude && exclude.has(r.id)) continue;
      if (!r.online || r.unknown || !r.load) continue;
      if (machineIsBusy(r.load, r.reservationCount ?? 0, "agent")) {
        sawBusy = true;
        continue;
      }
      const reservation = createAgentReservation(r.id, by);
      return {
        ok: true,
        machineId: r.id,
        machineName: r.name,
        self: r.self === true,
        reservationId: reservation.id,
      };
    }
    if (sawBusy) {
      return { ok: false, status: 409, code: "no_room", error: "no machine has room for an agent right now" };
    }
    return { ok: false, status: 409, code: "exhausted", error: "no other machine is available for an agent" };
  }

  function selfLoadReport(selfSnap: MachineLoadSnapshot, now: number): {
    id: string;
    name: string;
    online: true;
    self: true;
    encrypted: true;
    load: MachineLoadSnapshot;
    ageMs: number;
    stale: boolean;
    unknown: boolean;
    reservationCount: number;
    line: string;
  } {
    const ageMs = Math.max(0, now - selfSnap.at);
    const stale = ageMs > 30_000;
    const base = {
      id: state.self.id,
      name: state.self.name,
      online: true as const,
      self: true as const,
      encrypted: true as const,
      load: selfSnap,
      ageMs,
      stale,
      unknown: false,
      reservationCount: 0,
    };
    return { ...base, line: formatMachineLine(base) };
  }

  async function loadReport(purpose: LoadPurpose | null): Promise<Record<string, unknown>> {
    const now = Date.now();
    loadSampler.touch();
    for (const link of linksByPeer.values()) link.sendControl({ t: "load.request" });
    const selfSnap = await loadSampler.getLocalLoad(true);
    const list = listPayload();
    const active = allActiveReservations(now);
    const reserved = (machineId: string): number => active.filter((r) => r.machine === machineId).length;
    const selfBase = selfLoadReport(selfSnap, now);
    const selfLineInput = { ...selfBase, reservationCount: reserved(state.self.id) };
    const self = {
      ...selfInfo(),
      ...selfLineInput,
      line: formatMachineLine(selfLineInput),
    };
    const machines = list.machines.map((m) => {
      const id = String(m.id);
      const online = m.online === true;
      const env: LoadEnvelope = cachedLoadEnvelope(peerLoads.get(id) ?? null, online, now);
      const lineInput = {
        id,
        name: String(m.name ?? id),
        online,
        self: false,
        encrypted: m.encrypted === true,
        load: env.load,
        ageMs: env.ageMs,
        stale: env.stale,
        unknown: env.unknown,
        reservationCount: reserved(id),
      };
      return { ...m, ...lineInput, line: formatMachineLine(lineInput) };
    });
    return { self, machines, at: now, for: purpose };
  }

  function linkIsSlow(machineId: string, via: unknown): boolean {
    if (machineId === state.self.id) return false;
    if (typeof via === "string" && via.length > 0) return true;
    const link = linksByPeer.get(machineId);
    const latency = link?.latencyMs ?? null;
    return latency !== null && latency > 120;
  }

  function moveAgentBridgeFile(): string {
    const sandbox = deps.stateFile.includes("machines.sandbox-");
    return join(dirname(deps.stateFile), sandbox ? `move-agent.sandbox-${deps.port}.json` : "move-agent.json");
  }

  function verifyAgentRequest(req: Request, srv: BunServer): Response | null {
    const addr = srv.requestIP(req)?.address ?? "";
    if (!addr || !isLoopbackHost(addr)) {
      return Response.json({ error: "agent endpoints are loopback-only" }, { status: 403 });
    }
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    let expected = "";
    try {
      const parsed = JSON.parse(readFileSync(moveAgentBridgeFile(), "utf8")) as { token?: unknown };
      if (typeof parsed?.token === "string") expected = parsed.token;
    } catch {
      /* bridge not ready */
    }
    if (!token || !expected) return Response.json({ error: "invalid agent token" }, { status: 403 });
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return Response.json({ error: "invalid agent token" }, { status: 403 });
    }
    return null;
  }

  async function agentMachinesReport(purpose: LoadPurpose | null, by: string): Promise<Record<string, unknown>> {
    const report = (await loadReport(purpose)) as {
      self: Record<string, unknown>;
      machines: Array<Record<string, unknown>>;
      at: number;
    };
    const selfRaw = report.self;
    const peersRaw = report.machines;
    const asCandidate = (m: Record<string, unknown>): RankCandidate => ({
      id: String(m.id),
      name: String(m.name ?? m.id),
      online: m.online === true,
      self: m.self === true,
      encrypted: m.encrypted === true,
      load: (m.load ?? null) as MachineLoadSnapshot | null,
      ageMs: typeof m.ageMs === "number" ? m.ageMs : null,
      stale: m.stale === true,
      unknown: m.unknown === true,
      reservationCount: typeof m.reservationCount === "number" ? m.reservationCount : 0,
      hasProject: m.self === true,
      linkSlow: linkIsSlow(String(m.id), m.via),
    });

    notes.refreshRelayed();
    const relayName = (via: unknown): string => (typeof via === "string" && via ? state.peers[via]?.name ?? via : "");
    const appendNoteSummary = (line: string, id: string, encrypted: boolean, everyHopEncrypted: boolean, via: unknown): string => {
      if (!encrypted && !everyHopEncrypted) return `${line}; notes: connect encrypted to see notes`;
      const relayed = !encrypted && everyHopEncrypted;
      const viaName = relayed ? relayName(via) : "";
      if (relayed && !notes.hasPeerCopy(id)) return `${line}; notes: not loaded yet${viaName ? ` (via ${viaName})` : ""}`;
      const sum = notes.summaryFor(id);
      const suffix = relayed && viaName ? ` (via ${viaName})` : "";
      return `${line}; Good for: ${sum.goodFor || "—"}; Do not: ${sum.doNot || "—"}${suffix}`;
    };
    const decorateSummary = (m: Record<string, unknown>): Record<string, unknown> => {
      const id = String(m.id);
      const encrypted = m.self === true || m.encrypted === true;
      const everyHopEncrypted = encrypted || m.everyHopEncrypted === true;
      const sum = encrypted || everyHopEncrypted ? notes.summaryFor(id) : { goodFor: "", doNot: "" };
      return {
        ...m,
        line: appendNoteSummary(String(m.line ?? ""), id, encrypted, everyHopEncrypted, m.via),
        goodFor: sum.goodFor,
        doNot: sum.doNot,
      };
    };
    if (!purpose) {
      const selfOut = decorateSummary(selfRaw);
      const peersOut = peersRaw.map(decorateSummary);
      const lines = [
        String(selfOut.line ?? ""),
        ...peersOut.map((m) => String(m.line ?? "")),
        "",
        "Agents mostly wait for the model, so many agents fit on a small machine; builds, tests and browsers are what fills a machine. Account limits (Go, Claude) belong to the account, not the machine: moving work does not save them.",
      ];
      return {
        output: lines.join("\n"),
        self: selfOut,
        machines: peersOut,
        for: null,
      };
    }

    const ranked = rankMachines([asCandidate(selfRaw), ...peersRaw.map(asCandidate)], { for: purpose });
    let reservation: LoadReservation | null = null;
    if (ranked.recommended) {
      const now = Date.now();
      const created: LoadReservation = {
        id: "rsv_" + randomBytes(9).toString("base64url"),
        machine: ranked.recommended,
        by: by.slice(0, 160) || "agent",
        purpose,
        createdAt: now,
        expiresAt: now + RESERVATION_TTL_MS,
      };
      localReservations.set(created.id, created);
      if (localReservations.size > 200) {
        const oldest = [...localReservations.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
        if (oldest) localReservations.delete(oldest.id);
      }
      reservation = created;
      broadcastReservations();
    }
    const byId = new Map(ranked.ordered.map((r) => [r.id, r]));
    const enriched = (m: Record<string, unknown>) => {
      const r = byId.get(String(m.id));
      if (!r) return m;
      const count = r.reservationCount ?? 0;
      const countWithNew = reservation && reservation.machine === r.id ? count + 1 : count;
      const lineInput = { ...r, reservationCount: countWithNew };
      return {
        ...m,
        line: formatMachineLine(lineInput),
        reason: r.reason,
        recommended: r.id === ranked.recommended,
        reservationCount: countWithNew,
      };
    };
    const self = decorateSummary(enriched(selfRaw));
    const peers = peersRaw.map((m) => decorateSummary(enriched(m)));
    const peerById = new Map(peers.map((m) => [String(m.id), m]));
    const orderedPeers = ranked.ordered.filter((r) => !r.self).map((r) => peerById.get(r.id)).filter(Boolean);
    const lines: string[] = [];
    if (ranked.summary) lines.push(ranked.summary);
    const chosen = ranked.ordered.find((r) => r.id === ranked.recommended);
    for (const r of ranked.ordered) {
      const count = r.reservationCount ?? 0;
      const countWithNew = reservation && reservation.machine === r.id ? count + 1 : count;
      const row = peerById.get(r.id);
      const directEncrypted = r.self === true || r.encrypted === true;
      const everyHopEncrypted = directEncrypted || row?.everyHopEncrypted === true;
      lines.push(appendNoteSummary(formatMachineLine({ ...r, reservationCount: countWithNew }), r.id, directEncrypted, everyHopEncrypted, row?.via));
    }
    if (reservation && chosen) {
      lines.push(`Reserved ${chosen.name} (${reservation.machine}) for ${purpose} for 3 minutes.`);
    }
    lines.push(
      "",
      "Agents mostly wait for the model, so many agents fit on a small machine; builds, tests and browsers are what fills a machine. Account limits (Go, Claude) belong to the account, not the machine: moving work does not save them.",
    );
    return {
      output: lines.join("\n"),
      self,
      machines: orderedPeers,
      for: purpose,
      recommended: ranked.recommended,
      summary: ranked.summary,
      ...(reservation ? { reservation } : {}),
    };
  }

  function machineEncrypted(machineId: string): boolean {
    return linksByPeer.get(machineId)?.encrypted === true;
  }

  function getSelfIdentity(): { id: string; name: string } {
    return { id: state.self.id, name: state.self.name };
  }

  function listDirectPeers(): Array<{ id: string; name: string; online: boolean; encrypted: boolean }> {
    const out = Object.values(state.peers).map((peer) => {
      const link = linksByPeer.get(peer.id);
      const online = !!link && isLinkAllowed(link);
      return {
        id: peer.id,
        name: peer.name,
        online,
        encrypted: online && link?.encrypted === true,
      };
    });
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  function getPeerLinkInfo(peerId: string): { known: boolean; online: boolean; encrypted: boolean; name: string } {
    const peer = state.peers[peerId];
    if (!peer) return { known: false, online: false, encrypted: false, name: "" };
    const link = linksByPeer.get(peerId);
    const online = !!link && isLinkAllowed(link);
    // Transport classification is read from the live connection, never from
    // the stored pairing record.
    return {
      known: true,
      online,
      encrypted: online && link?.encrypted === true,
      name: peer.name,
    };
  }

  function getPeerSecret(peerId: string): string | null {
    return state.peers[peerId]?.secret ?? null;
  }

  async function peerRequest(peerId: string, method: string, path: string, body?: string): Promise<Response> {
    const peer = state.peers[peerId];
    if (!peer) return Response.json({ error: "unknown machine" }, { status: 404 });
    const link = linksByPeer.get(peerId);
    if (!link || !isLinkAllowed(link)) return Response.json({ error: "machine offline", offline: true }, { status: 503 });
    if (link.encrypted !== true) {
      return Response.json({ error: "encrypted link required" }, { status: 403 });
    }
    const verb = method.toUpperCase();
    const hasBody = verb !== "GET" && verb !== "HEAD" && body != null;
    try {
      const res = await link.openHttp({
        method: verb,
        path,
        headers: { "content-type": "application/json" },
        body: hasBody ? requestBodyStream(body) : null,
      });
      const responseHeaders = new Headers();
      for (const [k, v] of res.headers) responseHeaders.append(k, v);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: responseHeaders });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : "machine unreachable", offline: true },
        { status: 503 },
      );
    }
  }

  // ---- Since self-loop + machine requests ---------------------------------

  function headersFromEntries(entries: Array<[string, string]>): Headers {
    const out = new Headers();
    for (const [k, v] of entries) out.append(k, v);
    return out;
  }

  async function routeMachineHttp(
    req: Request,
    url: URL,
    srv: BunServer,
    machineId: string,
    restPath: string,
    trusted: boolean,
    peer?: PeerIdentity,
  ): Promise<Response> {
    const target = resolveMachine(machineId);
    if (target.kind === "unknown") return Response.json({ error: `unknown machine: ${machineId}` }, { status: 404 });
    if (target.kind === "offline") return Response.json({ error: `machine ${machineId} is offline`, offline: true }, { status: 503 });
    const fullPath = restPath.startsWith("/") ? restPath : `/${restPath}`;
    const pathWithQuery = fullPath + url.search;
    if (target.kind === "self") {
      const rewritten = new URL(pathWithQuery, url.origin);
      const method = req.method.toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD";
      const init: RequestInit = {
        method,
        headers: new Headers(req.headers),
        signal: req.signal,
      };
      if (hasBody) {
        init.body = req.body;
        (init as RequestInit & { duplex?: string }).duplex = "half";
      }
      const selfReq = new Request(rewritten, init);
      return (
        (await deps.handleRequest(selfReq, srv, { trusted, peer })) ??
        Response.json({ error: "no response" }, { status: 500 })
      );
    }
    const headers = filterLinkHeaders(req.headers);
    const method = req.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    let res;
    try {
      res = await target.link.openHttp({
        ...(target.kind === "relay" ? { target: machineId } : {}),
        ...(peer ? { relayedFrom: peer.id } : {}),
        method,
        path: pathWithQuery,
        headers,
        body: hasBody ? req.body : null,
        signal: req.signal,
      });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : String(err), offline: true },
        { status: 503 },
      );
    }
    const responseHeaders = headersFromEntries(res.headers);
    const noBody = method === "HEAD" || res.status === 204 || res.status === 304 || res.status < 200;
    if (noBody) {
      void res.body.cancel().catch(() => undefined);
      return new Response(null, { status: res.status, statusText: res.statusText, headers: responseHeaders });
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: responseHeaders });
  }

  function routeMachineWs(
    req: Request,
    srv: BunServer,
    machineId: string,
    restPath: string,
    peer?: PeerIdentity,
  ): Response | undefined {
    const target = resolveMachine(machineId);
    if (target.kind === "unknown") return Response.json({ error: `unknown machine: ${machineId}` }, { status: 404 });
    if (target.kind === "offline") return Response.json({ error: `machine ${machineId} is offline`, offline: true }, { status: 503 });
    const fullPath = restPath.startsWith("/") ? restPath : `/${restPath}`;
    const pathWithQuery = fullPath + new URL(req.url).search;
    const ok = srv.upgrade(req, {
      data: {
        kind: "machine-ws",
        targetId: machineId,
        path: pathWithQuery,
        headers: filterLinkHeaders(req.headers),
        ...(peer ? { peer } : {}),
      },
    });
    if (!ok) return Response.json({ error: "websocket upgrade failed" }, { status: 400 });
    return undefined;
  }

  function parseMachineRoute(path: string): { id: string; rest: string } | null {
    if (path === "/api/webui/m") return { id: "", rest: "" };
    if (!path.startsWith("/api/webui/m/")) return null;
    const tail = path.slice("/api/webui/m/".length);
    const slash = tail.indexOf("/");
    const rawId = slash === -1 ? tail : tail.slice(0, slash);
    const rest = slash === -1 ? "/" : tail.slice(slash);
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return null;
    }
    if (!id) return null;
    return { id, rest };
  }

  // ---- Public + authed route entrypoints -----------------------------------

  async function handlePublicRoute(req: Request, url: URL, srv: BunServer): Promise<Response | undefined | null> {
    if (url.pathname === "/api/webui/move/agent/machines") {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      if (req.method.toUpperCase() !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      const rawFor = url.searchParams.get("for");
      let purpose: LoadPurpose | null = null;
      if (rawFor !== null && rawFor.length > 0) {
        purpose = parseLoadPurpose(rawFor);
        if (!purpose) return Response.json({ error: "for must be build, agent, browser or files" }, { status: 400 });
      }
      const rawBy = url.searchParams.get("session") ?? url.searchParams.get("sessionID") ?? "";
      const by = /^ses/.test(rawBy) ? rawBy.slice(0, 160) : "agent";
      return Response.json(await agentMachinesReport(purpose, by));
    }
    if (url.pathname === "/api/webui/move/agent/reservations/release") {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      if (req.method.toUpperCase() !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const body = await readBodyLimited(req, 4 * 1024);
      let sessionID = "";
      if (body.ok) {
        try {
          const parsed = JSON.parse(body.text) as { sessionID?: unknown };
          if (typeof parsed?.sessionID === "string") sessionID = parsed.sessionID;
        } catch {
          /* empty body */
        }
      }
      if (!/^ses/.test(sessionID)) return Response.json({ error: "sessionID is required" }, { status: 400 });
      const released = releaseLocalReservations(sessionID.slice(0, 160));
      return Response.json({ ok: true, released });
    }
    if (remoteAgents && url.pathname.startsWith("/api/webui/remote-agent/agent/")) {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      return remoteAgents.handleAgentRoute(req, url);
    }
    if (url.pathname === "/api/webui/move/agent/chat-read") {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      return chatReader.handleAgentRequest(req);
    }
    if (url.pathname === "/api/webui/move/agent/notes/hint") {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      if (req.method.toUpperCase() !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      const text = notes.hintText();
      return Response.json({ output: text, text });
    }
    if (url.pathname === "/api/webui/move/agent/notes") {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      const method = req.method.toUpperCase();
      if (method === "GET") {
        const machine = (url.searchParams.get("machine") ?? "").trim();
        const out = await notes.agentRead(machine || null);
        return Response.json({ output: out.output, views: out.views });
      }
      if (method === "POST") {
        const rawBody = await readBodyLimited(req, 64 * 1024);
        if (!rawBody.ok) {
          return Response.json({ error: rawBody.tooLarge ? "note body too large" : "invalid body" }, { status: rawBody.tooLarge ? 413 : 400 });
        }
        let parsed: Record<string, unknown> = {};
        try {
          const raw: unknown = JSON.parse(rawBody.text || "{}");
          if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
          return Response.json({ error: "JSON body required" }, { status: 400 });
        }
        const action = typeof parsed.action === "string" ? parsed.action : "";
        const machine = typeof parsed.machine === "string" ? parsed.machine : "";
        if (action === "read") {
          const out = await notes.agentRead(machine || null);
          return Response.json({ output: out.output, views: out.views });
        }
        const sessionID = typeof parsed.sessionID === "string" ? parsed.sessionID : "";
        const by = /^ses/.test(sessionID) ? sessionID : "agent";
        const input = {
          machine,
          section: typeof parsed.section === "string" ? parsed.section : undefined,
          text: typeof parsed.text === "string" ? parsed.text : undefined,
          sections: parsed.sections && typeof parsed.sections === "object" && !Array.isArray(parsed.sections)
            ? (parsed.sections as Record<string, string>)
            : undefined,
          baseVersion: typeof parsed.baseVersion === "number" ? parsed.baseVersion : -1,
          by,
        };
        if (parsed.op === "restore") {
          const version = typeof parsed.version === "number" ? parsed.version : -1;
          const res = await notes.restoreMachine(machine || state.self.id, version, input.baseVersion, by);
          if (res.status === 200) {
            const note = res.body.note as { version?: number } | undefined;
            return Response.json({
              ...res.body,
              output: `Restored note version ${version} on ${machine || state.self.id} as new version ${note?.version ?? "?"}.`,
            });
          }
          let body = res.body;
          if (res.status === 409) {
            const msg = `${String(body.error ?? "version conflict")}\nCurrent note text:\n${String(body.currentMarkdown ?? "")}`;
            body = { ...body, error: msg };
          }
          return Response.json(body, { status: res.status });
        }
        const res = await notes.agentWrite(input);
        if (res.status === 200) {
          const note = res.body.note as { version?: number; updatedBy?: string } | undefined;
          const markdown = typeof res.body.markdown === "string" ? res.body.markdown : "";
          return Response.json({
            ...res.body,
            output:
              `Saved section "${input.section ?? "(sections)"}" on ${machine || state.self.id} as version ${note?.version ?? "?"} (changed by ${note?.updatedBy ?? by}).\n` +
              markdown,
          });
        }
        let body = res.body;
        if (res.status === 409) {
          const msg = `${String(body.error ?? "version conflict")}\nCurrent note text:\n${String(body.currentMarkdown ?? "")}`;
          body = { ...body, error: msg };
        }
        return Response.json(body, { status: res.status });
      }
      return Response.json({ error: "method not allowed" }, { status: 405 });
    }
    if (
      remoteAgents &&
      (url.pathname === "/api/webui/move/agent/session-move" ||
        url.pathname === "/api/webui/move/agent/get-files")
    ) {
      const denied = verifyAgentRequest(req, srv);
      if (denied) return denied;
      let actionBody: Record<string, unknown> = {};
      try {
        const text = await req.clone().text();
        if (text) {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            actionBody = parsed as Record<string, unknown>;
          }
        }
      } catch {
        /* let the move route report bad bodies */
      }
      const gate = await remoteAgents.gateAgentAction(url.pathname, actionBody, req.signal);
      if (gate) return gate;
    }
    if (moves && url.pathname.startsWith("/api/webui/move/agent/")) {
      const moveRes = await moves.handlePublicRoute(req, url, srv);
      if (moveRes !== null) return moveRes;
    }
    if (url.pathname === "/api/webui/machines/pair") {
      if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return handlePair(req, srv);
    }
    if (url.pathname === "/api/webui/machines/link") {
      if (req.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      const address = peerIP(req, srv, deps.trustProxy);
      if (!incomingAllowed(networkMode, address)) {
        return Response.json({ error: networkRefusal(networkMode) }, { status: 403 });
      }
      const upgrade = (req.headers.get("upgrade") ?? "").toLowerCase();
      if (upgrade !== "websocket") return Response.json({ error: "websocket required" }, { status: 426 });
      const ok = srv.upgrade(req, { data: { kind: "machine-link", address } });
      if (!ok) return Response.json({ error: "websocket upgrade failed" }, { status: 400 });
      return undefined;
    }
    return null;
  }

  async function handleAuthedRoute(
    req: Request,
    url: URL,
    srv: BunServer,
    opts: AuthedRouteOpts,
  ): Promise<Response | undefined | null> {
    const trusted = opts.trusted === true;
    const peer = opts.peer;
    if (!trusted && !peer) rememberOrigin(requestOrigin(req, url));
    const path = url.pathname;
    const method = req.method.toUpperCase();
    if (remoteAgents && path.startsWith("/api/webui/approvals")) {
      if (trusted || peer || req.headers.get("authorization")) {
        return Response.json({ error: "approvals are only available in the logged-in browser" }, { status: 403 });
      }
      const res = await remoteAgents.handleBrowserRoute(req, url);
      return res ?? Response.json({ error: "not found" }, { status: 404 });
    }
    if (remoteAgents && url.pathname.startsWith("/api/webui/remote-agent/peer/")) {
      if (!peer) return Response.json({ error: "peer identity is required" }, { status: 403 });
      return remoteAgents.handlePeerRoute(req, url, peer);
    }
    if (path === "/api/webui/move/notes/owner") {
      if (!peer || typeof peer.id !== "string" || peer.id.length === 0) {
        return Response.json({ error: "peer identity is required" }, { status: 403 });
      }
      if (peer.encrypted !== true && peer.everyHopEncrypted !== true) {
        return Response.json({ error: "connect encrypted to see notes", encrypted: false }, { status: 403 });
      }
      if (method === "GET") {
        return Response.json(await notes.ownerPayload());
      }
      if (peer.encrypted !== true) {
        return Response.json(
          { error: "editing a note over a relay is refused; edit it on the machine itself or connect directly", relayed: true },
          { status: 403 },
        );
      }
      if (method === "POST") {
        const rawBody = await readBodyLimited(req, 64 * 1024);
        if (!rawBody.ok) {
          return Response.json({ error: rawBody.tooLarge ? "note body too large" : "invalid body" }, { status: rawBody.tooLarge ? 413 : 400 });
        }
        let parsed: Record<string, unknown> = {};
        try {
          const raw: unknown = JSON.parse(rawBody.text || "{}");
          if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
          return Response.json({ error: "JSON body required" }, { status: 400 });
        }
        const peerName = state.peers[peer.id]?.name ?? peer.id;
        const by = remoteChangedBy(peerName, parsed.by);
        if (parsed.op === "restore") {
          const version = typeof parsed.version === "number" ? parsed.version : -1;
          const baseVersion = typeof parsed.baseVersion === "number" ? parsed.baseVersion : -1;
          const res = notes.restoreSelf(version, baseVersion, by);
          if (res.ok) {
            return Response.json({ ok: true, note: res.note, markdown: res.markdown, facts: notes.facts() });
          }
          return Response.json(
            {
              error: res.error,
              ...(res.conflict ? { conflict: true, current: res.current, currentMarkdown: res.currentMarkdown } : {}),
            },
            { status: res.status },
          );
        }
        const res = notes.updateSelf({
          section: typeof parsed.section === "string" ? parsed.section : undefined,
          text: typeof parsed.text === "string" ? parsed.text : undefined,
          sections: parsed.sections && typeof parsed.sections === "object" && !Array.isArray(parsed.sections)
            ? (parsed.sections as Record<string, string>)
            : undefined,
          baseVersion: typeof parsed.baseVersion === "number" ? parsed.baseVersion : -1,
          by,
        });
        if (res.ok) {
          return Response.json({ ok: true, note: res.note, markdown: res.markdown, facts: notes.facts() });
        }
        return Response.json(
          {
            error: res.error,
            ...(res.conflict ? { conflict: true, current: res.current, currentMarkdown: res.currentMarkdown } : {}),
          },
          { status: res.status },
        );
      }
      return Response.json({ error: "method not allowed" }, { status: 405 });
    }
    if (path === "/api/webui/move/peer/chat-read") {
      if (!peer) return Response.json({ error: "peer identity is required" }, { status: 403 });
      return chatReader.handlePeerRequest(req, peer);
    }
    const movePath =
      path.startsWith("/api/webui/move/") ||
      path === "/api/webui/machines/move" ||
      path.startsWith("/api/webui/machines/moves") ||
      path === "/api/webui/machines/moved" ||
      path.startsWith("/api/webui/machines/moved/") ||
      ((path.startsWith("/api/session/") || path.startsWith("/api/experimental/session/")) &&
        method !== "GET" &&
        method !== "HEAD");
    if (moves && movePath) {
      const moveRes = await moves.handleAuthedRoute(req, url, srv, { trusted, ...(peer ? { peer } : {}) });
      if (moveRes !== null) return moveRes;
    }
    if (path === "/api/webui/mesh/unpair") {
      return handleMeshUnpair(req, peer);
    }
    if (path === "/api/webui/machines/connect") {
      if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      return Response.json(connectAddresses(req, url));
    }
    if (path === "/api/webui/machines") {
      if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      loadSampler.touch();
      return Response.json(listPayload());
    }
    if (path === "/api/webui/machines/load") {
      if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      const rawFor = url.searchParams.get("for");
      let purpose: LoadPurpose | null = null;
      if (rawFor !== null && rawFor.length > 0) {
        purpose = parseLoadPurpose(rawFor);
        if (!purpose) {
          return Response.json({ error: "for must be build, agent, browser or files" }, { status: 400 });
        }
      }
      return Response.json(await loadReport(purpose));
    }
    if (path === "/api/webui/machines/notes") {
      if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      const views = await notes.read(null);
      const self = views[0] ?? (await notes.read(state.self.id))[0];
      return Response.json({ self, machines: views.slice(1), at: Date.now() });
    }
    const noteRoute = /^\/api\/webui\/machines\/notes\/([^/]+)(\/restore)?$/.exec(path);
    if (noteRoute) {
      let machineId: string;
      try {
        machineId = decodeURIComponent(noteRoute[1]!);
      } catch {
        return Response.json({ error: "invalid machine id" }, { status: 400 });
      }
      const restore = noteRoute[2] === "/restore";
      if (!restore && method === "GET") {
        const view = (await notes.read(machineId))[0];
        if (!view) return Response.json({ error: `unknown machine: ${machineId}` }, { status: 404 });
        return Response.json(view);
      }
      if (!restore && (method === "PUT" || method === "POST")) {
        const rawBody = await readBodyLimited(req, 64 * 1024);
        if (!rawBody.ok) {
          return Response.json({ error: rawBody.tooLarge ? "note body too large" : "invalid body" }, { status: rawBody.tooLarge ? 413 : 400 });
        }
        let parsed: Record<string, unknown> = {};
        try {
          const raw: unknown = JSON.parse(rawBody.text || "{}");
          if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
          return Response.json({ error: "JSON body required" }, { status: 400 });
        }
        const res = await notes.updateMachine(machineId, {
          section: typeof parsed.section === "string" ? parsed.section : undefined,
          text: typeof parsed.text === "string" ? parsed.text : undefined,
          sections: parsed.sections && typeof parsed.sections === "object" && !Array.isArray(parsed.sections)
            ? (parsed.sections as Record<string, string>)
            : undefined,
          baseVersion: typeof parsed.baseVersion === "number" ? parsed.baseVersion : -1,
          by: "you",
        });
        return Response.json(res.body, { status: res.status });
      }
      if (restore && method === "POST") {
        const rawBody = await readBodyLimited(req, 16 * 1024);
        if (!rawBody.ok) {
          return Response.json({ error: rawBody.tooLarge ? "body too large" : "invalid body" }, { status: rawBody.tooLarge ? 413 : 400 });
        }
        let parsed: Record<string, unknown> = {};
        try {
          const raw: unknown = JSON.parse(rawBody.text || "{}");
          if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
          return Response.json({ error: "JSON body required" }, { status: 400 });
        }
        const version = typeof parsed.version === "number" ? parsed.version : -1;
        const baseVersion = typeof parsed.baseVersion === "number" ? parsed.baseVersion : -1;
        const res = await notes.restoreMachine(machineId, version, baseVersion, "you");
        return Response.json(res.body, { status: res.status });
      }
      return Response.json({ error: "method not allowed" }, { status: 405 });
    }
    if (path === "/api/webui/machines/network") {
      if (method !== "PATCH") return Response.json({ error: "method not allowed" }, { status: 405 });
      const rawBody = await readBodyLimited(req, 4 * 1024);
      if (!rawBody.ok) {
        return Response.json(
          { error: rawBody.tooLarge ? "request body too large" : "invalid request body" },
          { status: rawBody.tooLarge ? 413 : 400 },
        );
      }
      let parsedBody: Record<string, unknown>;
      try {
        const raw: unknown = JSON.parse(rawBody.text || "{}");
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("shape");
        parsedBody = raw as Record<string, unknown>;
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const nextMode = parseNetworkMode(parsedBody.mode);
      if (!nextMode) {
        return Response.json({ error: 'mode must be "all", "tailscale" or "local"' }, { status: 400 });
      }
      if (parsedBody.preview === true) {
        return Response.json({
          ok: true,
          preview: true,
          mode: nextMode,
          cut: cutPeersForMode(nextMode),
        });
      }
      const applied = await applyNetworkMode(nextMode);
      return Response.json({
        ok: true,
        mode: networkMode,
        changed: applied.changed,
        dropped: applied.dropped,
      });
    }
    if (path === "/api/webui/machines/invite") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return handleInvite(req, url);
    }
    if (path === "/api/webui/machines/join") {
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      return handleJoin(req);
    }
    if (path === "/api/webui/machines/self") {
      if (method !== "PATCH") return Response.json({ error: "method not allowed" }, { status: 405 });
      return handlePatchSelf(req);
    }
    if (path.startsWith("/api/webui/machines/connect-notices/")) {
      if (method !== "DELETE") return Response.json({ error: "method not allowed" }, { status: 405 });
      const rawId = path.slice("/api/webui/machines/connect-notices/".length);
      let noticeId: string;
      try {
        noticeId = decodeURIComponent(rawId);
      } catch {
        return Response.json({ error: "invalid notice id" }, { status: 400 });
      }
      if (!noticeId || noticeId.includes("/")) return Response.json({ error: "invalid notice id" }, { status: 400 });
      const dismissed = dismissConnectNotice(noticeId);
      return Response.json({ ok: true, dismissed });
    }
    if (path.startsWith("/api/webui/machines/")) {
      const rawId = path.slice("/api/webui/machines/".length);
      if (!rawId.includes("/")) {
        let id: string;
        try {
          id = decodeURIComponent(rawId);
        } catch {
          return Response.json({ error: "invalid machine id" }, { status: 400 });
        }
        if (method !== "DELETE") return Response.json({ error: "method not allowed" }, { status: 405 });
        if (id === state.self.id) return Response.json({ error: "cannot unpair self" }, { status: 400 });
        const scope = url.searchParams.get("scope") === "all" ? "all" : "here";
        if (scope === "all") {
          const known = !!state.peers[id] || relayedMachines().has(id) || !!state.revocations[id];
          if (!known) return Response.json({ error: `unknown machine: ${id}` }, { status: 404 });
          const result = await unpairEverywhere(id);
          return Response.json({ ok: true, notified: result.notified, scope: "all" });
        }
        if (state.peers[id]) {
          const result = await removePeer(id, true);
          return Response.json({ ok: true, notified: result.notified, scope: "here" });
        }
        if (relayedMachines().has(id)) {
          return Response.json(
            { error: "machine is reached through a relay; unpair it from all your machines or on the relay machine" },
            { status: 409 },
          );
        }
        return Response.json({ error: `unknown machine: ${id}` }, { status: 404 });
      }
    }
    const route = parseMachineRoute(path);
    if (route) {
      if (!route.id) return Response.json({ error: "unknown machine" }, { status: 404 });
      const upgrade = (req.headers.get("upgrade") ?? "").toLowerCase();
      if (upgrade === "websocket") {
        return routeMachineWs(req, srv, route.id, route.rest, peer);
      }
      return routeMachineHttp(req, url, srv, route.id, route.rest, trusted, peer);
    }
    return null;
  }

  // ---- WebSocket hooks from server/index.ts --------------------------------

  function onLinkOpen(ws: BunWs): void {
    const socket = wrapServerWs(ws);
    const meta = ws.data as unknown as { kind?: string; address?: string } | undefined;
    const conn: IncomingConn = {
      ws,
      socket,
      address: typeof meta?.address === "string" && meta.address.length > 0 ? meta.address : "unknown",
      peerId: null,
      secret: null,
      nonceC: null,
      expectedProof: null,
      helloInfo: null,
      encrypted: false,
      revoking: false,
      link: null,
      timer: null,
    };
    conn.timer = setTimeout(() => {
      if (!conn.link) {
        try {
          socket.close(1008, "handshake timeout");
        } catch {
          /* ignore */
        }
      }
    }, 12_000);
    conn.timer.unref?.();
    incomingConns.set(ws, conn);
  }

  function onLinkMessage(ws: BunWs, data: unknown): void {
    const conn = incomingConns.get(ws);
    if (!conn) return;
    if (conn.link) conn.link.handleMessage(data);
    else handleIncomingHandshake(conn, data);
  }

  function onLinkClose(ws: BunWs): void {
    const conn = incomingConns.get(ws);
    if (!conn) return;
    if (conn.timer) clearTimeout(conn.timer);
    if (conn.link) conn.link.handleSocketClose();
    incomingConns.delete(ws);
  }

  function onMachineWsOpen(ws: BunWs): void {
    const data = ws.data as unknown as {
      kind?: string;
      targetId?: string;
      path?: string;
      headers?: Record<string, string>;
      peer?: { id?: unknown; encrypted?: unknown; everyHopEncrypted?: unknown };
    };
    if (data.kind !== "machine-ws" || typeof data.targetId !== "string" || typeof data.path !== "string") {
      try {
        ws.close(1011, "bad machine websocket request");
      } catch {
        /* ignore */
      }
      return;
    }
    const peer =
      data.peer && typeof data.peer.id === "string" && typeof data.peer.encrypted === "boolean"
        ? { id: data.peer.id, encrypted: data.peer.encrypted, everyHopEncrypted: data.peer.everyHopEncrypted === true }
        : undefined;
    const bridge: BrowserWsBridge = {
      ws,
      targetId: data.targetId,
      path: data.path,
      headers: data.headers ?? {},
      ...(peer ? { peer } : {}),
      closed: false,
      queue: [],
    };
    browserWs.set(ws, bridge);
    void connectBrowserBridge(bridge);
  }

  function onMachineWsMessage(ws: BunWs, data: unknown): void {
    const bridge = browserWs.get(ws);
    if (!bridge || bridge.closed) return;
    if (typeof data === "string") bridgeSendText(bridge, data);
    else {
      const bytes = asBytes(data);
      if (bytes) bridgeSendBinary(bridge, bytes);
    }
  }

  function onMachineWsClose(ws: BunWs): void {
    const bridge = browserWs.get(ws);
    if (!bridge) return;
    browserWs.delete(ws);
    if (bridge.closed) return;
    bridge.closed = true;
    bridge.queue = [];
    try {
      bridge.conn?.close(1000, "");
    } catch {
      /* ignore */
    }
    try {
      bridge.engine?.close(1000, "");
    } catch {
      /* ignore */
    }
  }

  function onBrowserClientsChanged(): void {
    reconcileRemoteSubs();
    remoteAgents?.replayPendingConfirmation();
  }

  function setServer(srv: BunServer): void {
    server = srv;
    remoteAgents?.start();
  }

  moves = createMoves({
    sandbox: deps.stateFile.includes("machines.sandbox-"),
    port: deps.port,
    self: () => ({
      id: state.self.id,
      name: state.self.name,
      home: deps.selfInfo.home,
      version: deps.selfInfo.version,
      platform: deps.selfInfo.platform,
    }),
    machineList: () => listPayload(),
    unpairedMachineName: (id) => state.unpaired[id]?.name ?? localUnpaired.get(id) ?? null,
    machineEncrypted,
    localRequest,
    peerFetch,
    emitEvent: (event) => deps.emitEvent(event),
  });

  remoteAgents = createRemoteAgents({
    stateFile: deps.stateFile,
    sandbox: deps.stateFile.includes("machines.sandbox-"),
    port: deps.port,
    emitEvent: (event) => deps.emitEvent(event),
    self: () => ({
      id: state.self.id,
      name: state.self.name,
      home: deps.selfInfo.home,
      version: deps.selfInfo.version,
      platform: deps.selfInfo.platform,
    }),
    machineList: () => listPayload(),
    peerFetch,
    localRequest,
    selectAgentTarget,
    releaseReservation: releaseLocalReservationById,
    localLoad: () => loadSampler.getLocalLoad(true),
    reservationCount: () => allActiveReservations().filter((r) => r.machine === state.self.id).length,
    configInvite: (req, url) => handleInvite(req, url),
    configJoin: async (invite) => {
      const req = new Request("http://localhost/api/webui/machines/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invite }),
      });
      return handleJoin(req, activeAgentJoinBy());
    },
    configRename: async (name) => {
      const req = new Request("http://localhost/api/webui/machines/self", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      return handlePatchSelf(req);
    },
    configUnpair: async (machine, params) => {
      const raw = machine.trim();
      const row = listPayload().machines.find(
        (m) => String(m.id) === raw || String(m.name ?? "").toLowerCase() === raw.toLowerCase(),
      );
      const id = row ? String(row.id) : /^mch_/.test(raw) ? raw : "";
      if (!id) return Response.json({ error: `unknown machine: ${raw}` }, { status: 404 });
      if (id === state.self.id) return Response.json({ error: "cannot unpair self" }, { status: 400 });
      if (state.peers[id]) {
        const result = await removePeer(id, true);
        if (params?.meshAt) {
          const at = Number(params.meshAt);
          if (Number.isFinite(at) && at > 0) {
            state.globalUnpairs[id] = { at };
            save();
            let visited: string[] = [state.self.id];
            try {
              const rawVisited: unknown = JSON.parse(params.meshVisited || "[]");
              if (Array.isArray(rawVisited)) {
                const clean = rawVisited
                  .filter((v): v is string => typeof v === "string" && MACHINE_ID_RE.test(v))
                  .slice(0, 64);
                if (clean.length > 0) visited = clean;
              }
            } catch {
              /* keep default */
            }
            if (!visited.includes(state.self.id)) visited.push(state.self.id);
            await propagateUnpair(id, visited, undefined, at);
          }
        }
        return Response.json({ ok: true, notified: result.notified });
      }
      if (relayedMachines().has(id)) {
        return Response.json(
          { error: "machine is reached through a relay; unpair it on the relay machine" },
          { status: 409 },
        );
      }
      return Response.json({ error: `unknown machine: ${raw}` }, { status: 404 });
    },
    configIntroduce: async (params) => {
      const introducerId = params.introducerId || "";
      const peerId = params.peerId || "";
      const peerIdentityKey = params.identityKey || "";
      if (
        !MACHINE_ID_RE.test(introducerId) ||
        !MACHINE_ID_RE.test(peerId) ||
        introducerId === state.self.id ||
        peerId === state.self.id ||
        introducerId === peerId
      ) {
        return Response.json({ error: "invalid introduction" }, { status: 400 });
      }
      if (peerIdentityKey.length < 16 || peerIdentityKey.length > 400) {
        return Response.json({ error: "invalid introduced identity" }, { status: 400 });
      }
      if (!state.peers[introducerId]) {
        return Response.json({ error: "the introducing machine is no longer paired" }, { status: 409 });
      }
      if (localUnpaired.has(peerId) || state.unpaired[peerId]) {
        return Response.json({ error: "that machine was unpaired by you" }, { status: 409 });
      }
      rememberApprovedIntroduction(introducerId, peerId, peerIdentityKey);
      save();
      const link = linksByPeer.get(introducerId);
      if (link && link.encrypted === true && isLinkAllowed(link)) {
        link.sendControl({ t: "intro.ready", peerId });
      }
      return Response.json({
        ok: true,
        output: `Accepted introduction of ${params.peerName || peerId} from ${params.introducerName || introducerId}.`,
      });
    },
  });

  pruneExpiredRevocations();
  const revocationPruner = setInterval(() => pruneExpiredRevocations(), 60 * 60 * 1000);
  revocationPruner.unref?.();
  // Owner compares guidance file mtime+size+inode every 10 minutes and pushes
  // changed text to connected machines (reads also compare on every read).
  const guidanceTicker = setInterval(() => {
    try {
      notes.tickGuidance();
    } catch {
      /* best effort */
    }
  }, 10 * 60 * 1000);
  guidanceTicker.unref?.();

  // Initial announcements/state snapshot (no event until a real change).
  lastMachinesJSON = JSON.stringify(listPayload());
  for (const peer of Object.values(state.peers)) {
    if (canDialPeer(peer)) startDial(peer.id);
  }
  const addressTicker = setInterval(() => {
    if (disposed) return;
    broadcastAdvertisedAddresses();
    for (const peer of Object.values(state.peers)) evaluatePeerRoute(peer.id);
  }, 3_000);
  addressTicker.unref?.();
  const engineTicker = setInterval(() => {
    if (disposed) return;
    if (Object.keys(state.peers).length === 0) return;
    void refreshLocalEngineHealth();
  }, 4_000);
  engineTicker.unref?.();
  if (Object.keys(state.peers).length > 0) void refreshLocalEngineHealth(true);
  for (const rev of Object.values(state.revocations)) {
    if (rev.dialUrl) startRevocationLoop(rev.id);
  }

  return {
    handlePublicRoute,
    handleAuthedRoute,
    onLinkOpen,
    onLinkMessage,
    onLinkClose,
    onMachineWsOpen,
    onMachineWsMessage,
    onMachineWsClose,
    onBrowserClientsChanged,
    setServer,
    getSelfIdentity,
    listDirectPeers,
    getPeerLinkInfo,
    getPeerSecret,
    peerRequest,
  };
}
