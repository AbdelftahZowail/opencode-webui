/**
 * Shared key accounts + active-account switching.
 *
 * The proxy keeps only public metadata and per-pairing HMAC fingerprints in
 * this store; API keys live in each engine's own credential store. Keys move
 * between machines only over a live link proven encrypted and only after both
 * sides accepted the first-pairing key-sharing prompt. Neither keys nor
 * fingerprints are emitted in events, errors, backups or the browser payload.
 */

import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateBaseDir } from "./auth";
import { readBodyLimited } from "./machines/transport";
import type { PeerIdentity } from "./machines/index";

export const ACCOUNTS_STATE_V = 1;
export const ACCOUNT_BACKUP_CAP = 5;
export const ACCOUNT_MAX_CLOCK_AHEAD_MS = 10 * 60 * 1000;
export const ACCOUNTS_MAX_ACCOUNTS = 512;
export const ACCOUNTS_MAX_SWITCHES = 256;
export const ACCOUNTS_MAX_PEERS = 64;
export const ACCOUNTS_MAX_SIGNINS = 128;
export const ACCOUNTS_MAX_PEER_BODY_BYTES = 512 * 1024;
const MAX_ID = 128;
const MAX_LABEL = 120;
const MAX_NAME = 120;
const MAX_SUFFIX = 8;
const MAX_ORIGIN = MAX_ID;
const RESERVED_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export interface Rev {
  n: number;
  by: string;
}

interface AccountBackup {
  label: string;
  suffix: string;
  deleted: boolean;
  origin: string;
  rev: Rev;
  updatedAt: number;
}

interface AccountRecord {
  uid: string;
  integrationID: string;
  label: string;
  suffix: string;
  localOnly: boolean;
  deleted: boolean;
  credentialID: string | null;
  rev: Rev;
  origin: string;
  updatedAt: number;
  backups: AccountBackup[];
  fingerprints: Record<string, string>;
}

interface SwitchBackup {
  targetLabel: string | null;
  targetSuffix: string | null;
  deleted: boolean;
  origin: string;
  rev: Rev;
  updatedAt: number;
}

interface SwitchRecord {
  integrationID: string;
  targetUid: string | null;
  targetLabel: string | null;
  targetSuffix: string | null;
  localOnly: boolean;
  deleted: boolean;
  missing: boolean;
  rev: Rev;
  origin: string;
  updatedAt: number;
  backups: SwitchBackup[];
}

interface PeerRecord {
  localConsent: boolean;
  peerConsent: boolean;
  lastSyncAt: number | null;
  status: string;
  dirty: boolean;
}

export interface SigninInfo {
  integrationID: string;
  name: string;
  signedIn: boolean;
}

interface PeerSignins {
  at: number;
  list: SigninInfo[];
}

interface AccountsState {
  v: number;
  clock: number;
  accounts: Record<string, AccountRecord>;
  switches: Record<string, SwitchRecord>;
  peers: Record<string, PeerRecord>;
  peerSignins: Record<string, PeerSignins>;
  active: Record<string, string | null>;
  localSignins: SigninInfo[];
}

interface EngineCredential {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: { type: string; key?: string; metadata?: unknown; configuration?: unknown; [k: string]: unknown };
}

interface EngineIntegration {
  id: string;
  name?: string;
  methods?: Array<{ type?: string }>;
  connections?: Array<{ type?: string; method?: string }>;
}

export interface AccountsDirectPeer {
  id: string;
  name: string;
  online: boolean;
  encrypted: boolean;
}

export interface AccountsDeps {
  stateFile: string;
  selfId: () => string;
  listDirectPeers: () => AccountsDirectPeer[];
  getPeerLinkInfo: (peerId: string) => { known: boolean; online: boolean; encrypted: boolean; name: string };
  getPeerSecret: (peerId: string) => string | null;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  engineRequest: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
}

export interface AccountsManager {
  handleRequest: (
    req: Request,
    url: URL,
    opts: { trusted: boolean; peer?: PeerIdentity },
  ) => Promise<Response | null>;
  onPeerLink: (peerId: string) => void;
  onPeerClose: (peerId: string) => void;
  onPeerRemoved: (peerId: string) => void;
  onEngineEvent: (event: { type?: unknown; data?: unknown }) => void;
  initialize: () => void;
}

export function sharedAccountsPath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `shared-accounts.sandbox-${port}.json` : "shared-accounts.json");
}

function emptyState(): AccountsState {
  return {
    v: ACCOUNTS_STATE_V,
    clock: 0,
    accounts: Object.create(null) as Record<string, AccountRecord>,
    switches: Object.create(null) as Record<string, SwitchRecord>,
    peers: Object.create(null) as Record<string, PeerRecord>,
    peerSignins: Object.create(null) as Record<string, PeerSignins>,
    active: Object.create(null) as Record<string, string | null>,
    localSignins: [],
  };
}

function hasOwn<T>(map: Record<string, T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function getOwn<T>(map: Record<string, T>, key: string): T | undefined {
  return hasOwn(map, key) ? map[key] : undefined;
}

function safeId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || t.length > MAX_ID || RESERVED_KEYS.has(t)) return null;
  return t;
}

function safeLabel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  return t.slice(0, MAX_LABEL);
}

function validFingerprint(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
}

function validRev(raw: unknown): raw is Rev {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.n !== "number" || !Number.isFinite(r.n) || r.n <= 0 || r.n > Number.MAX_SAFE_INTEGER) return false;
  if (typeof r.by !== "string" || r.by.length === 0 || r.by.length > MAX_ID) return false;
  return true;
}

function revFuture(rev: Rev, now = Date.now()): boolean {
  return rev.n > now + ACCOUNT_MAX_CLOCK_AHEAD_MS;
}

function compareRev(a: Rev, b: Rev): number {
  if (a.n !== b.n) return a.n - b.n;
  if (a.by === b.by) return 0;
  return a.by < b.by ? -1 : 1;
}

function cloneRev(r: Rev): Rev {
  return { n: r.n, by: r.by };
}

function newUid(): string {
  return `acc_${randomBytes(12).toString("hex")}`;
}

function keySuffix(key: string): string {
  const trimmed = key.trim();
  return trimmed.length <= 4 ? trimmed : trimmed.slice(-4);
}

function fingerprint(secret: string, integrationID: string, key: string): string {
  return createHmac("sha256", secret).update(integrationID).update("\0").update(key).digest("hex");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function normalizeRev(raw: unknown, fallbackBy: string): Rev {
  if (validRev(raw)) return { n: Math.floor(raw.n), by: raw.by.slice(0, MAX_ID) };
  return { n: 1, by: fallbackBy.slice(0, MAX_ID) };
}

function normalizeBackups(raw: unknown, kind: "account"): AccountBackup[];
function normalizeBackups(raw: unknown, kind: "switch"): SwitchBackup[];
function normalizeBackups(raw: unknown, kind: "account" | "switch"): Array<AccountBackup | SwitchBackup> {
  if (!Array.isArray(raw)) return [];
  const out: Array<AccountBackup | SwitchBackup> = [];
  for (const b of raw) {
    if (!isObject(b)) continue;
    const base = {
      deleted: b.deleted === true,
      origin: typeof b.origin === "string" ? b.origin.slice(0, MAX_ORIGIN) : "",
      rev: normalizeRev(b.rev, "?"),
      updatedAt: typeof b.updatedAt === "number" && Number.isFinite(b.updatedAt) ? b.updatedAt : 0,
    };
    if (kind === "account") {
      out.push({
        ...base,
        label: typeof b.label === "string" ? b.label.slice(0, MAX_LABEL) : "",
        suffix: typeof b.suffix === "string" ? b.suffix.slice(0, MAX_SUFFIX) : "",
      } as AccountBackup);
    } else {
      out.push({
        ...base,
        targetLabel: typeof b.targetLabel === "string" ? b.targetLabel.slice(0, MAX_LABEL) : null,
        targetSuffix: typeof b.targetSuffix === "string" ? b.targetSuffix.slice(0, MAX_SUFFIX) : null,
      } as SwitchBackup);
    }
    if (out.length >= ACCOUNT_BACKUP_CAP) break;
  }
  return out;
}

function normalizeAccount(uid: string, raw: unknown): AccountRecord | null {
  if (!isObject(raw)) return null;
  const safeUid = safeId(uid);
  const integrationID = safeId(raw.integrationID);
  if (!safeUid || !integrationID) return null;
  const fingerprints: Record<string, string> = {};
  if (isObject(raw.fingerprints)) {
    for (const [k, v] of Object.entries(raw.fingerprints)) {
      const id = safeId(k);
      if (id && validFingerprint(v)) fingerprints[id] = v.toLowerCase();
    }
  }
  return {
    uid: safeUid,
    integrationID,
    label: typeof raw.label === "string" ? raw.label.slice(0, MAX_LABEL) || integrationID : integrationID,
    suffix: typeof raw.suffix === "string" ? raw.suffix.slice(0, MAX_SUFFIX) : "",
    localOnly: raw.localOnly === true,
    deleted: raw.deleted === true,
    credentialID: typeof raw.credentialID === "string" ? raw.credentialID.slice(0, MAX_ID) : null,
    rev: normalizeRev(raw.rev, "?"),
    origin: typeof raw.origin === "string" ? raw.origin.slice(0, MAX_ORIGIN) : "",
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    backups: normalizeBackups(raw.backups, "account"),
    fingerprints,
  };
}

function normalizeSwitch(integrationID: string, raw: unknown): SwitchRecord | null {
  if (!isObject(raw)) return null;
  const id = safeId(integrationID);
  if (!id) return null;
  return {
    integrationID: id,
    targetUid: typeof raw.targetUid === "string" ? raw.targetUid.slice(0, MAX_ID) : null,
    targetLabel: typeof raw.targetLabel === "string" ? raw.targetLabel.slice(0, MAX_LABEL) : null,
    targetSuffix: typeof raw.targetSuffix === "string" ? raw.targetSuffix.slice(0, MAX_SUFFIX) : null,
    localOnly: raw.localOnly === true,
    deleted: raw.deleted === true,
    missing: raw.missing === true,
    rev: normalizeRev(raw.rev, "?"),
    origin: typeof raw.origin === "string" ? raw.origin.slice(0, MAX_ORIGIN) : "",
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    backups: normalizeBackups(raw.backups, "switch"),
  };
}

function normalizePeer(raw: unknown): PeerRecord | null {
  if (!isObject(raw)) return null;
  return {
    localConsent: raw.localConsent === true,
    peerConsent: raw.peerConsent === true,
    lastSyncAt: typeof raw.lastSyncAt === "number" && Number.isFinite(raw.lastSyncAt) ? raw.lastSyncAt : null,
    status: typeof raw.status === "string" && raw.status ? raw.status.slice(0, 160) : "offline",
    dirty: raw.dirty === true,
  };
}

function normalizeSignins(raw: unknown): SigninInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: SigninInfo[] = [];
  for (const s of raw.slice(0, ACCOUNTS_MAX_SIGNINS)) {
    if (!isObject(s)) continue;
    const integrationID = safeId(s.integrationID);
    if (!integrationID) continue;
    out.push({
      integrationID,
      name: typeof s.name === "string" && s.name ? s.name.slice(0, MAX_NAME) : integrationID,
      signedIn: s.signedIn === true,
    });
  }
  return out;
}

function preserveUnreadableStateFile(path: string): void {
  try {
    const bytes = readFileSync(path);
    const stamp = Date.now();
    let dest = `${path}.unreadable-${stamp}`;
    for (let n = 1; existsSync(dest); n++) dest = `${path}.unreadable-${stamp}-${n}`;
    writeFileSync(dest, bytes, { mode: 0o600 });
    try {
      chmodSync(dest, 0o600);
    } catch {
      /* keep perms */
    }
  } catch {
    /* keep the original file untouched if the copy failed */
  }
}

function loadState(path: string): AccountsState {
  let text: string | null = null;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      preserveUnreadableStateFile(path);
      return emptyState();
    }
  }
  const state = emptyState();
  if (text === null) {
    try {
      saveState(path, state);
    } catch {
      /* best effort */
    }
    return state;
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    preserveUnreadableStateFile(path);
    return state;
  }
  if (!isObject(parsed)) {
    preserveUnreadableStateFile(path);
    return state;
  }
  state.clock = typeof parsed.clock === "number" && Number.isFinite(parsed.clock) && parsed.clock > 0 ? Math.floor(parsed.clock) : 0;
  if (isObject(parsed.accounts)) {
    for (const [uid, raw] of Object.entries(parsed.accounts)) {
      if (Object.keys(state.accounts).length >= ACCOUNTS_MAX_ACCOUNTS) break;
      const rec = normalizeAccount(uid, raw);
      if (rec) state.accounts[rec.uid] = rec;
    }
  }
  if (isObject(parsed.switches)) {
    for (const [integ, raw] of Object.entries(parsed.switches)) {
      if (Object.keys(state.switches).length >= ACCOUNTS_MAX_SWITCHES) break;
      const sw = normalizeSwitch(integ, raw);
      if (sw) state.switches[sw.integrationID] = sw;
    }
  }
  if (isObject(parsed.peers)) {
    for (const [id, raw] of Object.entries(parsed.peers)) {
      if (Object.keys(state.peers).length >= ACCOUNTS_MAX_PEERS) break;
      const safe = safeId(id);
      const p = normalizePeer(raw);
      if (safe && p) state.peers[safe] = p;
    }
  }
  if (isObject(parsed.peerSignins)) {
    for (const [id, raw] of Object.entries(parsed.peerSignins)) {
      if (Object.keys(state.peerSignins).length >= ACCOUNTS_MAX_PEERS) break;
      const safe = safeId(id);
      if (!safe || !isObject(raw)) continue;
      state.peerSignins[safe] = { at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0, list: normalizeSignins(raw.list) };
    }
  }
  if (isObject(parsed.active)) {
    for (const [integ, raw] of Object.entries(parsed.active)) {
      const safe = safeId(integ);
      if (!safe) continue;
      state.active[safe] = typeof raw === "string" ? raw.slice(0, MAX_ID) : null;
    }
  }
  state.localSignins = normalizeSignins(parsed.localSignins);
  return state;
}

function saveState(path: string, state: AccountsState): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* keep perms */
    }
  } catch {
    /* best effort */
  }
  const text = JSON.stringify(state, null, 2) + "\n";
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* keep perms */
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

export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  return out;
}

export function createAccounts(deps: AccountsDeps): AccountsManager {
  const state = loadState(deps.stateFile);
  let applyingRemote = 0;
  let reconcilePromise: Promise<{ created: string[]; changed: string[] }> | null = null;
  let incomingChain: Promise<void> = Promise.resolve();
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let pushExclude = new Set<string>();
  let pushForceAll = false;
  const inFlightSync = new Map<string, Promise<boolean>>();
  const peerChains = new Map<string, Promise<void>>();
  const suppressedSwitchCreds = new Map<string, ReturnType<typeof setTimeout>>();

  // Engine credential creation can auto-activate the first credential even when
  // activate:false was requested. That side effect of importing a remote account
  // must not be mistaken for a local switch and pushed back to peers.
  function suppressSwitchOnce(credId: string | null): void {
    if (!credId) return;
    const prev = suppressedSwitchCreds.get(credId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      suppressedSwitchCreds.delete(credId);
    }, 10_000);
    timer.unref?.();
    suppressedSwitchCreds.set(credId, timer);
  }

  function save(): void {
    saveState(deps.stateFile, state);
  }

  function isApplyingRemote(): boolean {
    return applyingRemote > 0;
  }

  function withIncomingLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = incomingChain.then(fn, fn);
    incomingChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function emitChanged(): void {
    deps.emitEvent({ type: "webui.accounts.changed", data: {} });
  }

  function observeClock(rev: Rev): void {
    if (rev.n > state.clock) state.clock = Math.floor(rev.n);
  }

  function nextRev(now = Date.now()): Rev {
    const n = Math.max(Math.floor(now), Math.floor(state.clock || 0) + 1);
    state.clock = n;
    return { n, by: deps.selfId() };
  }

  function ensurePeer(peerId: string): PeerRecord {
    let rec = getOwn(state.peers, peerId);
    if (!rec) {
      rec = { localConsent: false, peerConsent: false, lastSyncAt: null, status: "offline", dirty: false };
      if (!RESERVED_KEYS.has(peerId)) state.peers[peerId] = rec;
    }
    return rec;
  }

  function prunePeers(): boolean {
    const direct = new Set(deps.listDirectPeers().map((p) => p.id));
    let changed = false;
    for (const id of Object.keys(state.peers)) {
      if (!direct.has(id)) {
        delete state.peers[id];
        changed = true;
      }
    }
    for (const id of Object.keys(state.peerSignins)) {
      if (!direct.has(id)) {
        delete state.peerSignins[id];
        changed = true;
      }
    }
    for (const rec of Object.values(state.accounts)) {
      for (const id of Object.keys(rec.fingerprints)) {
        if (!direct.has(id)) {
          delete rec.fingerprints[id];
          changed = true;
        }
      }
    }
    return changed;
  }

  function pushAccountBackup(rec: AccountRecord): void {
    rec.backups = [
      {
        label: rec.label,
        suffix: rec.suffix,
        deleted: rec.deleted,
        origin: rec.origin,
        rev: cloneRev(rec.rev),
        updatedAt: rec.updatedAt,
      },
      ...rec.backups,
    ].slice(0, ACCOUNT_BACKUP_CAP);
  }

  function pushSwitchBackup(rec: SwitchRecord): void {
    rec.backups = [
      {
        targetLabel: rec.targetLabel,
        targetSuffix: rec.targetSuffix,
        deleted: rec.deleted,
        origin: rec.origin,
        rev: cloneRev(rec.rev),
        updatedAt: rec.updatedAt,
      },
      ...rec.backups,
    ].slice(0, ACCOUNT_BACKUP_CAP);
  }

  function schedulePush(excludePeerId?: string): void {
    if (excludePeerId) {
      if (!pushForceAll) pushExclude.add(excludePeerId);
    } else {
      pushForceAll = true;
    }
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      const skip = pushForceAll ? new Set<string>() : new Set(pushExclude);
      pushExclude = new Set();
      pushForceAll = false;
      for (const peer of deps.listDirectPeers()) {
        if (skip.has(peer.id)) continue;
        const rec = getOwn(state.peers, peer.id);
        if (!rec?.localConsent || !rec.peerConsent) continue;
        schedulePeerSync(peer.id);
      }
    }, 100);
    pushTimer.unref?.();
  }

  function schedulePeerSync(peerId: string): void {
    const prev = peerChains.get(peerId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => syncPeer(peerId))
      .then(() => undefined)
      .finally(() => {
        if (peerChains.get(peerId) === next) peerChains.delete(peerId);
      });
    peerChains.set(peerId, next);
  }

  // ---- engine access --------------------------------------------------------

  async function engineJson(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
    try {
      const res = await deps.engineRequest(path, init);
      let body: unknown = null;
      try {
        const text = await res.text();
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { ok: res.ok, status: res.status, body };
    } catch {
      return { ok: false, status: 502, body: null };
    }
  }

  async function listCredentials(): Promise<EngineCredential[] | null> {
    const res = await engineJson("/api/credential");
    if (!res.ok || !isObject(res.body) || !Array.isArray(res.body.data)) return null;
    const out: EngineCredential[] = [];
    for (const raw of res.body.data) {
      if (!isObject(raw)) continue;
      if (typeof raw.id !== "string" || typeof raw.integrationID !== "string" || !isObject(raw.value)) continue;
      if (typeof raw.value.type !== "string") continue;
      out.push({
        id: raw.id,
        integrationID: raw.integrationID,
        label: typeof raw.label === "string" ? raw.label : "",
        active: raw.active === true,
        value: raw.value as EngineCredential["value"],
      });
    }
    return out;
  }

  async function listIntegrations(): Promise<EngineIntegration[] | null> {
    const res = await engineJson("/api/integration");
    if (!res.ok || !isObject(res.body) || !Array.isArray(res.body.data)) return null;
    const out: EngineIntegration[] = [];
    for (const raw of res.body.data) {
      if (!isObject(raw) || typeof raw.id !== "string") continue;
      out.push({
        id: raw.id,
        name: typeof raw.name === "string" ? raw.name : raw.id,
        methods: Array.isArray(raw.methods)
          ? raw.methods.filter(isObject).map((m) => ({ type: typeof m.type === "string" ? m.type : undefined }))
          : undefined,
        connections: Array.isArray(raw.connections)
          ? raw.connections.filter(isObject).map((c) => ({
              type: typeof c.type === "string" ? c.type : undefined,
              method: typeof c.method === "string" ? c.method : undefined,
            }))
          : undefined,
      });
    }
    return out;
  }

  function keyCredentialValue(cred: EngineCredential): { type: "key"; key: string; metadata?: unknown; configuration?: unknown } | null {
    if (cred.value.type !== "key" || typeof cred.value.key !== "string" || cred.value.key.length === 0) return null;
    const value: { type: "key"; key: string; metadata?: unknown; configuration?: unknown } = {
      type: "key",
      key: cred.value.key,
    };
    if (cred.value.metadata !== undefined) value.metadata = cred.value.metadata;
    if (cred.value.configuration !== undefined) value.configuration = cred.value.configuration;
    return value;
  }

  function peerSecret(peerId: string): string | null {
    const secret = deps.getPeerSecret(peerId);
    return typeof secret === "string" && secret.length > 0 ? secret : null;
  }

  async function ensurePeerFingerprints(peerId: string, creds?: EngineCredential[] | null): Promise<void> {
    const secret = peerSecret(peerId);
    if (!secret) return;
    const list = creds ?? (await listCredentials());
    if (!list) return;
    const byId = new Map(list.filter((c) => c.value.type === "key").map((c) => [c.id, c]));
    let changed = false;
    for (const rec of Object.values(state.accounts)) {
      if (!rec.credentialID || rec.deleted) continue;
      const cred = byId.get(rec.credentialID);
      if (!cred || typeof cred.value.key !== "string") continue;
      const fp = fingerprint(secret, rec.integrationID, cred.value.key);
      if (rec.fingerprints[peerId] !== fp) {
        rec.fingerprints[peerId] = fp;
        changed = true;
      }
    }
    if (changed) save();
  }

  // ---- local account reconciliation ----------------------------------------

  function collectSignins(integrations: EngineIntegration[], creds: EngineCredential[]): SigninInfo[] {
    const out: SigninInfo[] = [];
    for (const integ of integrations) {
      const methods = integ.methods ?? [];
      const isSignin = methods.some((m) => m.type === "oauth" || m.type === "command" || m.type === "external");
      if (!isSignin) continue;
      const signedIn = creds.some((c) => c.integrationID === integ.id && c.value.type !== "key");
      out.push({ integrationID: integ.id, name: integ.name || integ.id, signedIn });
    }
    return out;
  }

  function sameSignins(a: SigninInfo[], b: SigninInfo[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((x, i) => x.integrationID === b[i]?.integrationID && x.signedIn === b[i]?.signedIn && x.name === b[i]?.name);
  }

  async function doReconcile(): Promise<{ created: string[]; changed: string[] }> {
    const created: string[] = [];
    const changed: string[] = [];
    const creds = await listCredentials();
    if (!creds) return { created, changed };
    const integrations = await listIntegrations();
    const now = Date.now();
    const self = deps.selfId();
    const keyCreds = creds.filter((c) => c.value.type === "key" && typeof c.value.key === "string" && c.value.key.length > 0);
    const byId = new Map(keyCreds.map((c) => [c.id, c]));

    const active: Record<string, string | null> = {};
    for (const c of creds) if (!(c.integrationID in active)) active[c.integrationID] = null;
    for (const c of creds) if (c.active) active[c.integrationID] = c.id;
    state.active = active;

    const mappedCredIds = new Set<string>();
    for (const rec of Object.values(state.accounts)) {
      if (rec.credentialID && byId.has(rec.credentialID)) mappedCredIds.add(rec.credentialID);
      if (rec.deleted) continue;
      const cred = rec.credentialID ? byId.get(rec.credentialID) : undefined;
      if (!cred) {
        if (isApplyingRemote()) continue;
        if (rec.credentialID) {
          pushAccountBackup(rec);
          rec.deleted = true;
          rec.credentialID = null;
          rec.rev = nextRev(now);
          rec.origin = self;
          rec.updatedAt = now;
          changed.push(rec.uid);
          schedulePush();
        }
        continue;
      }
      const label = cred.label.trim() || rec.label || `${rec.integrationID} key`;
      const suffix = keySuffix(cred.value.key!);
      if (label !== rec.label || suffix !== rec.suffix) {
        if (!isApplyingRemote()) {
          pushAccountBackup(rec);
          rec.label = label;
          rec.suffix = suffix;
          rec.rev = nextRev(now);
          rec.origin = self;
          rec.updatedAt = now;
          changed.push(rec.uid);
          schedulePush();
        } else {
          rec.label = label;
          rec.suffix = suffix;
        }
      }
    }

    // New key credentials (compared by key-derived per-peer fingerprint, never id/label).
    const direct = deps.listDirectPeers();
    for (const cred of keyCreds) {
      if (mappedCredIds.has(cred.id)) continue;
      if (isApplyingRemote()) continue;
      let matched: AccountRecord | null = null;
      for (const peer of direct) {
        const secret = peerSecret(peer.id);
        if (!secret) continue;
        const fp = fingerprint(secret, cred.integrationID, cred.value.key!);
        for (const rec of Object.values(state.accounts)) {
          if (rec.integrationID !== cred.integrationID) continue;
          if (rec.fingerprints[peer.id] === fp) {
            matched = rec;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) {
        matched.credentialID = cred.id;
        if (matched.deleted) {
          matched.deleted = false;
          matched.localOnly = false;
          matched.rev = nextRev(now);
          matched.origin = self;
          matched.updatedAt = now;
          matched.label = cred.label.trim() || matched.label;
          matched.suffix = keySuffix(cred.value.key!);
          changed.push(matched.uid);
          schedulePush();
        }
        continue;
      }
      if (Object.keys(state.accounts).length >= ACCOUNTS_MAX_ACCOUNTS) continue;
      const rec: AccountRecord = {
        uid: newUid(),
        integrationID: cred.integrationID.slice(0, MAX_ID),
        label: (cred.label.trim() || `${cred.integrationID} key`).slice(0, MAX_LABEL),
        suffix: keySuffix(cred.value.key!),
        localOnly: false,
        deleted: false,
        credentialID: cred.id,
        rev: nextRev(now),
        origin: self.slice(0, MAX_ORIGIN),
        updatedAt: now,
        backups: [],
        fingerprints: {},
      };
      state.accounts[rec.uid] = rec;
      created.push(rec.uid);
      changed.push(rec.uid);
      schedulePush();
    }

    if (integrations) {
      const nextSignins = collectSignins(integrations, creds);
      if (!sameSignins(nextSignins, state.localSignins)) {
        state.localSignins = nextSignins;
        schedulePush();
      }
    }
    if (created.length > 0 || changed.length > 0) {
      save();
      emitChanged();
    }
    return { created, changed };
  }

  function reconcileEngine(): Promise<{ created: string[]; changed: string[] }> {
    if (reconcilePromise) return reconcilePromise;
    const p = doReconcile().finally(() => {
      reconcilePromise = null;
    });
    reconcilePromise = p;
    return p;
  }

  // ---- public snapshot / peer sync -----------------------------------------

  function peerStatus(peer: AccountsDirectPeer, rec: PeerRecord): string {
    if (rec.status.startsWith("clock wrong on ")) return rec.status;
    if (!peer.online) return "offline";
    if (!peer.encrypted) return "unencrypted";
    if (rec.status === "unsupported") return "unsupported";
    if (!rec.localConsent) return "consent";
    if (!rec.peerConsent) return "waiting";
    return "ok";
  }

  async function getSnapshotPayload(): Promise<Record<string, unknown>> {
    await reconcileEngine().catch(() => undefined);
    if (prunePeers()) save();
    const direct = deps.listDirectPeers();
    const peers = direct.map((p) => {
      const rec = ensurePeer(p.id);
      return {
        id: p.id,
        name: p.name,
        online: p.online,
        encrypted: p.online ? p.encrypted : false,
        localConsent: rec.localConsent,
        peerConsent: rec.peerConsent,
        needsConsent: !rec.localConsent || !rec.peerConsent,
        status: peerStatus(p, rec),
        lastSyncAt: rec.lastSyncAt,
        signins: state.peerSignins[p.id]?.list ?? null,
      };
    });
    const accounts = Object.values(state.accounts)
      .filter((a) => !a.deleted)
      .map((a) => ({
        uid: a.uid,
        integrationID: a.integrationID,
        label: a.label,
        suffix: a.suffix,
        localOnly: a.localOnly,
        active: !!a.credentialID && state.active[a.integrationID] === a.credentialID,
        rev: cloneRev(a.rev),
        origin: a.origin,
        updatedAt: a.updatedAt,
        backups: a.backups.map((b) => ({
          label: b.label,
          suffix: b.suffix,
          deleted: b.deleted,
          origin: b.origin,
          updatedAt: b.updatedAt,
        })),
      }))
      .sort((a, b) => a.integrationID.localeCompare(b.integrationID) || a.label.localeCompare(b.label));
    const switches: Record<string, unknown> = {};
    for (const sw of Object.values(state.switches)) {
      switches[sw.integrationID] = {
        integrationID: sw.integrationID,
        targetUid: sw.targetUid,
        targetLabel: sw.targetLabel,
        targetSuffix: sw.targetSuffix,
        localOnly: sw.localOnly,
        deleted: sw.deleted,
        missing: sw.missing,
        rev: cloneRev(sw.rev),
        origin: sw.origin,
        updatedAt: sw.updatedAt,
        backups: sw.backups.map((b) => ({
          targetLabel: b.targetLabel,
          targetSuffix: b.targetSuffix,
          deleted: b.deleted,
          origin: b.origin,
          updatedAt: b.updatedAt,
        })),
      };
    }
    return {
      selfId: deps.selfId(),
      accounts,
      switches,
      peers,
      signins: state.localSignins,
    };
  }

  interface WireAccount {
    integrationID: string;
    label: string;
    suffix: string;
    deleted: boolean;
    rev: Rev;
    origin: string;
    updatedAt: number;
    fingerprint: string;
    key?: { type: "key"; key: string; metadata?: unknown; configuration?: unknown };
  }

  interface WireSwitch {
    integrationID: string;
    targetFingerprint: string | null;
    targetLabel: string | null;
    targetSuffix: string | null;
    deleted: boolean;
    rev: Rev;
    origin: string;
    updatedAt: number;
  }

  interface WirePayload {
    v: 1;
    accounts: WireAccount[];
    switches: WireSwitch[];
    signins: SigninInfo[];
  }

  async function buildPayload(peerId: string): Promise<WirePayload | null> {
    const secret = peerSecret(peerId);
    if (!secret) return null;
    const creds = await listCredentials();
    if (!creds) return null;
    await ensurePeerFingerprints(peerId, creds);
    const byId = new Map(creds.filter((c) => c.value.type === "key").map((c) => [c.id, c]));
    const accounts: WireAccount[] = [];
    for (const rec of Object.values(state.accounts)) {
      if (rec.localOnly) continue;
      if (rec.deleted) {
        const fp = rec.fingerprints[peerId];
        if (!fp) continue;
        accounts.push({
          integrationID: rec.integrationID,
          label: rec.label,
          suffix: rec.suffix,
          deleted: true,
          rev: cloneRev(rec.rev),
          origin: rec.origin,
          updatedAt: rec.updatedAt,
          fingerprint: fp,
        });
        continue;
      }
      if (!rec.credentialID) continue;
      const cred = byId.get(rec.credentialID);
      const value = cred ? keyCredentialValue(cred) : null;
      if (!value) continue;
      const fp = rec.fingerprints[peerId] ?? fingerprint(secret, rec.integrationID, value.key);
      rec.fingerprints[peerId] = fp;
      accounts.push({
        integrationID: rec.integrationID,
        label: rec.label,
        suffix: rec.suffix,
        deleted: false,
        rev: cloneRev(rec.rev),
        origin: rec.origin,
        updatedAt: rec.updatedAt,
        fingerprint: fp,
        key: value,
      });
    }
    const switches: WireSwitch[] = [];
    for (const sw of Object.values(state.switches)) {
      if (sw.localOnly || sw.missing || sw.deleted || !sw.targetUid) continue;
      const target = state.accounts[sw.targetUid];
      if (!target || target.deleted || target.localOnly) continue;
      let fp = target.fingerprints[peerId];
      if (!fp && target.credentialID) {
        const cred = byId.get(target.credentialID);
        if (cred && typeof cred.value.key === "string") {
          fp = fingerprint(secret, target.integrationID, cred.value.key);
          target.fingerprints[peerId] = fp;
        }
      }
      if (!fp) continue;
      switches.push({
        integrationID: sw.integrationID,
        targetFingerprint: fp,
        targetLabel: target.label,
        targetSuffix: target.suffix,
        deleted: false,
        rev: cloneRev(sw.rev),
        origin: sw.origin,
        updatedAt: sw.updatedAt,
      });
    }
    save();
    return { v: 1, accounts, switches, signins: state.localSignins };
  }

  function findAccountByFingerprint(peerId: string, integrationID: string, fp: string): AccountRecord | null {
    for (const rec of Object.values(state.accounts)) {
      if (rec.integrationID !== integrationID) continue;
      if (rec.fingerprints[peerId] === fp) return rec;
    }
    return null;
  }

  interface IncomingResult {
    changed: boolean;
    clockWrong: boolean;
  }

  async function processIncoming(peerId: string, raw: unknown): Promise<IncomingResult> {
    const result: IncomingResult = { changed: false, clockWrong: false };
    if (!isObject(raw)) return result;
    const now = Date.now();
    const secret = peerSecret(peerId);
    if (!secret) return result;
    const creds = await listCredentials();
    if (!creds) return result;
    await ensurePeerFingerprints(peerId, creds);
    const accountCap = Object.keys(state.accounts).length >= ACCOUNTS_MAX_ACCOUNTS;
    if (Array.isArray(raw.accounts)) {
      for (const item of raw.accounts.slice(0, ACCOUNTS_MAX_ACCOUNTS)) {
        if (!isObject(item)) continue;
        const integrationID = safeId(item.integrationID);
        if (!integrationID) continue;
        if (!validFingerprint(item.fingerprint)) continue;
        if (!validRev(item.rev)) continue;
        const rev = { n: Math.floor(item.rev.n), by: item.rev.by };
        if (revFuture(rev, now)) {
          result.clockWrong = true;
          continue;
        }
        const fp = item.fingerprint.toLowerCase();
        const deleted = item.deleted === true;
        const label = (safeLabel(item.label) ?? integrationID).slice(0, MAX_LABEL);
        const incomingSuffix = typeof item.suffix === "string" ? item.suffix.slice(0, MAX_SUFFIX) : "";
        const origin = (safeId(item.origin) ?? rev.by).slice(0, MAX_ORIGIN);
        const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : now;
        let existing = findAccountByFingerprint(peerId, integrationID, fp);
        if (existing?.localOnly) continue;
        if (!existing && deleted) continue;
        if (!existing && (accountCap || Object.keys(state.accounts).length >= ACCOUNTS_MAX_ACCOUNTS)) continue;

        let incomingKey: { key: string; metadata?: unknown; configuration?: unknown } | null = null;
        if (!deleted && isObject(item.key) && item.key.type === "key" && typeof item.key.key === "string" && item.key.key.length > 0) {
          if (item.key.key.length > 16384) continue;
          if (fingerprint(secret, integrationID, item.key.key).toLowerCase() !== fp) {
            // Spoofed/mismatched fingerprint: ignore the entry.
            continue;
          }
          incomingKey = { key: item.key.key };
          if (item.key.metadata !== undefined) {
            try {
              if (JSON.stringify(item.key.metadata).length <= 8192) incomingKey.metadata = item.key.metadata;
            } catch {
              /* omit oversized metadata */
            }
          }
          if (item.key.configuration !== undefined) {
            try {
              if (JSON.stringify(item.key.configuration).length <= 8192) incomingKey.configuration = item.key.configuration;
            } catch {
              /* omit oversized configuration */
            }
          }
        }

        if (!existing) {
          if (!incomingKey) continue;
          applyingRemote++;
          try {
            let credId: string | null = null;
            let createdViaPost = false;
            const already = creds.find(
              (c) => c.integrationID === integrationID && c.value.type === "key" && c.value.key === incomingKey!.key,
            );
            if (already) {
              credId = already.id;
            } else {
              const body: Record<string, unknown> = {
                integrationID,
                label,
                value: { type: "key", ...incomingKey },
                activate: false,
              };
              const created = await engineJson("/api/credential", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              });
              if (created.ok && isObject(created.body) && isObject(created.body.data) && typeof created.body.data.id === "string") {
                credId = created.body.data.id;
                createdViaPost = true;
              } else {
                const list = await listCredentials();
                const match = list?.find((c) => c.integrationID === integrationID && c.value.type === "key" && c.value.key === incomingKey!.key);
                credId = match?.id ?? null;
              }
            }
            if (!credId) continue;
            if (createdViaPost) suppressSwitchOnce(credId);
            const byCred = Object.values(state.accounts).find((a) => a.credentialID === credId);
            if (byCred) {
              if (!byCred.localOnly && compareRev(rev, byCred.rev) > 0) {
                pushAccountBackup(byCred);
                byCred.label = label;
                byCred.suffix = incomingSuffix || byCred.suffix;
                byCred.rev = rev;
                byCred.origin = origin;
                byCred.updatedAt = updatedAt;
                byCred.fingerprints[peerId] = fp;
                observeClock(rev);
                result.changed = true;
              }
              continue;
            }
            const rec: AccountRecord = {
              uid: newUid(),
              integrationID,
              label,
              suffix: incomingSuffix || keySuffix(incomingKey.key),
              localOnly: false,
              deleted: false,
              credentialID: credId,
              rev,
              origin,
              updatedAt,
              backups: [],
              fingerprints: { [peerId]: fp },
            };
            state.accounts[rec.uid] = rec;
            observeClock(rev);
            result.changed = true;
          } finally {
            applyingRemote--;
          }
          continue;
        }

        if (compareRev(rev, existing.rev) <= 0) continue;
        applyingRemote++;
        try {
          pushAccountBackup(existing);
          if (deleted) {
            if (existing.credentialID) {
              const credId = existing.credentialID;
              await engineJson(`/api/credential/${encodeURIComponent(credId)}`, { method: "DELETE" });
              if (state.active[integrationID] === credId) state.active[integrationID] = null;
            }
            existing.deleted = true;
            existing.credentialID = null;
            existing.rev = rev;
            existing.origin = origin;
            existing.updatedAt = updatedAt;
            existing.fingerprints[peerId] = fp;
            const sw = getOwn(state.switches, integrationID);
            if (sw && sw.targetUid === existing.uid) {
              pushSwitchBackup(sw);
              sw.targetUid = null;
              sw.missing = false;
              sw.deleted = true;
              sw.rev = cloneRev(rev);
              sw.origin = origin;
              sw.updatedAt = updatedAt;
            }
            observeClock(rev);
            result.changed = true;
          } else if (existing.deleted) {
            if (!incomingKey) {
              existing.backups.shift();
              continue;
            }
            let credId: string | null = null;
            let createdViaPost = false;
            const reused = creds.find(
              (c) => c.integrationID === integrationID && c.value.type === "key" && c.value.key === incomingKey!.key,
            );
            if (reused) {
              credId = reused.id;
            } else {
              const created = await engineJson("/api/credential", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ integrationID, label, value: { type: "key", ...incomingKey }, activate: false }),
              });
              if (created.ok && isObject(created.body) && isObject(created.body.data) && typeof created.body.data.id === "string") {
                credId = created.body.data.id;
                createdViaPost = true;
              } else {
                const list = await listCredentials();
                credId =
                  list?.find((c) => c.integrationID === integrationID && c.value.type === "key" && c.value.key === incomingKey!.key)?.id ??
                  null;
              }
            }
            if (!credId) {
              existing.backups.shift();
              continue;
            }
            if (createdViaPost) suppressSwitchOnce(credId);
            existing.deleted = false;
            existing.credentialID = credId;
            existing.label = label;
            existing.suffix = incomingSuffix || keySuffix(incomingKey.key);
            existing.rev = rev;
            existing.origin = origin;
            existing.updatedAt = updatedAt;
            existing.fingerprints[peerId] = fp;
            observeClock(rev);
            result.changed = true;
          } else {
            const oldLabel = existing.label;
            existing.label = label;
            existing.suffix = incomingSuffix || existing.suffix;
            existing.rev = rev;
            existing.origin = origin;
            existing.updatedAt = updatedAt;
            existing.fingerprints[peerId] = fp;
            observeClock(rev);
            if (existing.credentialID && oldLabel !== label) {
              await engineJson(`/api/credential/${encodeURIComponent(existing.credentialID)}`, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ label }),
              });
            }
            result.changed = true;
          }
        } finally {
          applyingRemote--;
        }
      }
    }

    if (Array.isArray(raw.switches)) {
      for (const item of raw.switches.slice(0, ACCOUNTS_MAX_SWITCHES)) {
        if (!isObject(item)) continue;
        const integrationID = safeId(item.integrationID);
        if (!integrationID) continue;
        if (!validRev(item.rev)) continue;
        const rev = { n: Math.floor(item.rev.n), by: item.rev.by };
        if (revFuture(rev, now)) {
          result.clockWrong = true;
          continue;
        }
        const incoming = getOwn(state.switches, integrationID);
        if (incoming?.localOnly) continue;
        if (incoming && compareRev(rev, incoming.rev) <= 0) continue;
        if (!incoming && Object.keys(state.switches).length >= ACCOUNTS_MAX_SWITCHES) continue;
        const targetFp = validFingerprint(item.targetFingerprint) ? item.targetFingerprint.toLowerCase() : null;
        const incomingLabel = typeof item.targetLabel === "string" ? item.targetLabel.slice(0, MAX_LABEL) : null;
        const incomingSuffix = typeof item.targetSuffix === "string" ? item.targetSuffix.slice(0, MAX_SUFFIX) : null;
        const origin = (safeId(item.origin) ?? rev.by).slice(0, MAX_ORIGIN);
        const updatedAt = typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : now;
        const found = targetFp ? findAccountByFingerprint(peerId, integrationID, targetFp) : null;
        const target = found && !found.deleted && !found.localOnly ? found : null;
        const sw: SwitchRecord = incoming
          ? { ...incoming, rev: cloneRev(incoming.rev), backups: [...incoming.backups] }
          : {
              integrationID,
              targetUid: null,
              targetLabel: null,
              targetSuffix: null,
              localOnly: false,
              deleted: false,
              missing: false,
              rev: cloneRev(rev),
              origin,
              updatedAt,
              backups: [],
            };
        if (incoming) pushSwitchBackup(sw);
        sw.rev = rev;
        sw.origin = origin;
        sw.updatedAt = updatedAt;
        sw.deleted = item.deleted === true;
        sw.targetLabel = target ? target.label : incomingLabel;
        sw.targetSuffix = target ? target.suffix : incomingSuffix;
        if (target && !sw.deleted && target.credentialID) {
          applyingRemote++;
          try {
            const res = await engineJson(`/api/credential/${encodeURIComponent(target.credentialID)}/activate`, {
              method: "POST",
            });
            if (res.ok) {
              sw.targetUid = target.uid;
              sw.missing = false;
              state.active[integrationID] = target.credentialID;
            } else {
              sw.targetUid = null;
              sw.missing = true;
            }
          } finally {
            applyingRemote--;
          }
        } else {
          sw.targetUid = null;
          sw.missing = target ? false : true;
        }
        state.switches[integrationID] = sw;
        observeClock(rev);
        result.changed = true;
      }
    }

    if (Array.isArray(raw.signins)) {
      const list = normalizeSignins(raw.signins);
      const prev = getOwn(state.peerSignins, peerId);
      if (!prev || JSON.stringify(prev.list) !== JSON.stringify(list)) {
        if (prev || Object.keys(state.peerSignins).length < ACCOUNTS_MAX_PEERS) {
          state.peerSignins[peerId] = { at: now, list };
          result.changed = true;
        }
      }
    }
    return result;
  }

  async function peerSyncOnce(peerId: string): Promise<boolean> {
    const rec = ensurePeer(peerId);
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
      emitChanged();
      return false;
    }
    if (!rec.localConsent || !rec.peerConsent) {
      rec.status = !rec.localConsent ? "consent" : "waiting";
      save();
      emitChanged();
      return false;
    }
    const payload = await buildPayload(peerId);
    if (!payload) return false;
    let res: Response;
    try {
      res = await deps.peerRequest(
        peerId,
        "POST",
        "/api/webui/shared-accounts/peer/sync",
        JSON.stringify(payload),
      );
    } catch {
      rec.dirty = true;
      save();
      emitChanged();
      return false;
    }
    if (res.status === 404 || res.status === 426 || res.status === 501) {
      rec.status = "unsupported";
      rec.dirty = false;
      save();
      emitChanged();
      return false;
    }
    if (!res.ok) {
      if (res.status === 403) rec.status = "unencrypted";
      else rec.dirty = true;
      save();
      emitChanged();
      return false;
    }
    let reply: unknown;
    try {
      reply = await res.json();
    } catch {
      rec.dirty = true;
      save();
      return false;
    }
    if (!isObject(reply) || reply.v !== 1) {
      if (isObject(reply) && typeof reply.v === "number" && reply.v > 1) {
        rec.status = "unsupported";
        save();
        emitChanged();
      }
      return false;
    }
    if (reply.consent === false) {
      rec.peerConsent = false;
      rec.status = "waiting";
      save();
      emitChanged();
      return false;
    }
    const result = await withIncomingLock(() => processIncoming(peerId, reply));
    if (result.clockWrong) rec.status = `clock wrong on ${info.name || peerId}`;
    else rec.status = "ok";
    rec.lastSyncAt = Date.now();
    rec.dirty = false;
    save();
    emitChanged();
    if (result.changed) schedulePush(peerId);
    return true;
  }

  function syncPeer(peerId: string): Promise<boolean> {
    const existing = inFlightSync.get(peerId);
    if (existing) return existing;
    const p = peerSyncOnce(peerId).finally(() => inFlightSync.delete(peerId));
    inFlightSync.set(peerId, p);
    return p;
  }

  async function sendConsent(peerId: string): Promise<void> {
    const rec = ensurePeer(peerId);
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online) return;
    if (!info.encrypted) {
      rec.status = "unencrypted";
      save();
      emitChanged();
      return;
    }
    let res: Response;
    try {
      res = await deps.peerRequest(peerId, "POST", "/api/webui/shared-accounts/peer/consent", JSON.stringify({ v: 1 }));
    } catch {
      return;
    }
    if (res.status === 404 || res.status === 426 || res.status === 501) {
      rec.status = "unsupported";
      save();
      emitChanged();
      return;
    }
    if (!res.ok) return;
    try {
      const reply = (await res.json()) as unknown;
      if (!isObject(reply) || reply.v !== 1) return;
      if (reply.consent === true) {
        rec.peerConsent = true;
        save();
        emitChanged();
        if (rec.localConsent) schedulePeerSync(peerId);
      }
    } catch {
      /* retry on next link open */
    }
  }

  async function handlePeerSyncRoute(senderId: string, body: unknown): Promise<Response> {
    if (!isObject(body)) return Response.json({ error: "invalid body" }, { status: 400 });
    if (typeof body.v === "number" && body.v > 1) {
      const rec = ensurePeer(senderId);
      rec.status = "unsupported";
      save();
      emitChanged();
      return Response.json({ error: "sync protocol" }, { status: 426 });
    }
    if (body.v !== 1) return Response.json({ error: "invalid protocol version" }, { status: 400 });
    const rec = ensurePeer(senderId);
    if (!rec.localConsent) {
      save();
      return Response.json({ v: 1, consent: false });
    }
    rec.peerConsent = true;
    const info = deps.getPeerLinkInfo(senderId);
    const senderName = info.name || senderId;
    const result = await withIncomingLock(() => processIncoming(senderId, body));
    if (result.clockWrong) rec.status = `clock wrong on ${senderName}`;
    else rec.status = "ok";
    rec.lastSyncAt = Date.now();
    save();
    if (result.changed) {
      emitChanged();
      schedulePush(senderId);
    }
    const reply = await buildPayload(senderId);
    if (!reply) return Response.json({ v: 1, consent: true, accounts: [], switches: [], signins: state.localSignins });
    return Response.json({ ...reply, consent: true });
  }

  async function handlePeerConsentRoute(senderId: string, body: unknown): Promise<Response> {
    if (!isObject(body)) return Response.json({ error: "invalid body" }, { status: 400 });
    if (typeof body.v === "number" && body.v > 1) {
      const rec = ensurePeer(senderId);
      rec.status = "unsupported";
      save();
      emitChanged();
      return Response.json({ error: "sync protocol" }, { status: 426 });
    }
    if (body.v !== 1) return Response.json({ error: "invalid protocol version" }, { status: 400 });
    const rec = ensurePeer(senderId);
    rec.peerConsent = true;
    save();
    emitChanged();
    if (rec.localConsent) schedulePeerSync(senderId);
    return Response.json({ v: 1, consent: rec.localConsent });
  }

  // ---- local mutation routes -------------------------------------------------

  async function readJson(req: Request, max: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
    const body = await readBodyLimited(req, max);
    if (!body.ok) {
      return {
        ok: false,
        response: Response.json(
          { error: body.tooLarge ? "request body too large" : "invalid request body" },
          { status: body.tooLarge ? 413 : 400 },
        ),
      };
    }
    try {
      return { ok: true, value: body.text.trim() ? JSON.parse(body.text) : {} };
    } catch {
      return { ok: false, response: Response.json({ error: "invalid JSON body" }, { status: 400 }) };
    }
  }

  async function connectKeyRoute(req: Request): Promise<Response> {
    const body = await readJson(req, 128 * 1024);
    if (!body.ok) return body.response;
    const b = isObject(body.value) ? body.value : null;
    const integrationID = b && typeof b.integrationID === "string" ? b.integrationID.trim() : "";
    const key = b && typeof b.key === "string" ? b.key.trim() : "";
    const label = b && typeof b.label === "string" && b.label.trim() ? b.label.trim().slice(0, MAX_LABEL) : null;
    if (!integrationID) return Response.json({ error: "integrationID required" }, { status: 400 });
    if (!key) return Response.json({ error: "key required" }, { status: 400 });
    const before = new Set((await listCredentials())?.map((c) => c.id) ?? []);
    let engineRes: Response;
    try {
      engineRes = await deps.engineRequest(`/api/integration/${encodeURIComponent(integrationID)}/connect/key`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, answer: b?.answer ?? null, label }),
      });
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), [key]);
      return Response.json({ error: msg || "engine unreachable" }, { status: 502 });
    }
    if (!engineRes.ok) {
      let text = "";
      try {
        text = await engineRes.text();
      } catch {
        text = "";
      }
      let msg = text.trim().slice(0, 300) || engineRes.statusText || `HTTP ${engineRes.status}`;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (isObject(parsed)) {
          const err = parsed.error;
          if (typeof err === "string") msg = err;
          else if (isObject(err) && typeof err.message === "string") msg = err.message;
          else if (typeof parsed.message === "string") msg = parsed.message;
        }
      } catch {
        /* keep raw scrubbed text */
      }
      msg = scrubSecrets(msg, [key]);
      return Response.json({ error: msg }, { status: engineRes.status });
    }
    // Reconcile until the new credential shows up (engine may settle asynchronously).
    let newCred: EngineCredential | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const creds = await listCredentials();
      if (creds) {
        newCred = creds.find(
          (c) => !before.has(c.id) && c.integrationID === integrationID && c.value.type === "key" && c.value.key === key,
        );
        if (newCred) break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    await reconcileEngine();
    if (newCred && !Object.values(state.accounts).some((a) => a.credentialID === newCred!.id && !a.deleted)) {
      reconcilePromise = null;
      await reconcileEngine();
    }
    const rec = newCred
      ? Object.values(state.accounts).find((a) => a.credentialID === newCred!.id && !a.deleted)
      : Object.values(state.accounts).find((a) => a.integrationID === integrationID && !a.deleted && a.origin === deps.selfId());
    if (!rec) return Response.json({ ok: true, account: null });
    schedulePush();
    return Response.json({
      ok: true,
      account: {
        uid: rec.uid,
        integrationID: rec.integrationID,
        label: rec.label,
        suffix: rec.suffix,
        localOnly: rec.localOnly,
        active: !!rec.credentialID && state.active[rec.integrationID] === rec.credentialID,
        rev: cloneRev(rec.rev),
        origin: rec.origin,
        updatedAt: rec.updatedAt,
        backups: rec.backups,
      },
    });
  }

  async function accountRoute(req: Request, uid: string, action: string): Promise<Response> {
    const rec = safeId(uid) ? getOwn(state.accounts, uid) : undefined;
    if (!rec) return Response.json({ error: "unknown account" }, { status: 404 });
    the_body: {
      if (action === "activate" && req.method === "POST") {
        if (rec.deleted || !rec.credentialID) return Response.json({ error: "account not connected" }, { status: 409 });
        const integrationID = rec.integrationID;
        const oldSwitch = state.switches[integrationID]
          ? { ...state.switches[integrationID]!, rev: cloneRev(state.switches[integrationID]!.rev), backups: [...state.switches[integrationID]!.backups] }
          : null;
        const sw = state.switches[integrationID]
          ? state.switches[integrationID]!
          : {
              integrationID,
              targetUid: null,
              targetLabel: null,
              targetSuffix: null,
              localOnly: false,
              deleted: false,
              missing: false,
              rev: cloneRev(rec.rev),
              origin: deps.selfId(),
              updatedAt: rec.updatedAt,
              backups: [],
            };
        if (oldSwitch) pushSwitchBackup(sw);
        const now = Date.now();
        sw.targetUid = rec.uid;
        sw.targetLabel = rec.label;
        sw.targetSuffix = rec.suffix;
        sw.localOnly = oldSwitch?.localOnly ?? false;
        sw.deleted = false;
        sw.missing = false;
        sw.rev = nextRev(now);
        sw.origin = deps.selfId();
        sw.updatedAt = now;
        state.switches[integrationID] = sw;
        applyingRemote++;
        let ok = false;
        try {
          const res = await engineJson(`/api/credential/${encodeURIComponent(rec.credentialID)}/activate`, { method: "POST" });
          ok = res.ok;
          if (ok) state.active[integrationID] = rec.credentialID;
        } finally {
          applyingRemote--;
        }
        if (!ok) {
          if (oldSwitch) state.switches[integrationID] = oldSwitch;
          else delete state.switches[integrationID];
          save();
          emitChanged();
          return Response.json({ error: "activate failed" }, { status: 502 });
        }
        save();
        emitChanged();
        schedulePush();
        return Response.json({ ok: true });
      }
      if (action === "relabel" && req.method === "POST") {
        if (rec.deleted) return Response.json({ error: "account removed" }, { status: 409 });
        const body = await readJson(req, 16 * 1024);
        if (!body.ok) return body.response;
        const label = isObject(body.value) ? safeLabel(body.value.label) : null;
        if (!label) return Response.json({ error: "label required" }, { status: 400 });
        const old = { label: rec.label, suffix: rec.suffix, rev: cloneRev(rec.rev), origin: rec.origin, updatedAt: rec.updatedAt };
        pushAccountBackup(rec);
        rec.label = label;
        rec.rev = nextRev();
        rec.origin = deps.selfId();
        rec.updatedAt = Date.now();
        applyingRemote++;
        let ok = false;
        try {
          if (rec.credentialID) {
            const res = await engineJson(`/api/credential/${encodeURIComponent(rec.credentialID)}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ label }),
            });
            ok = res.ok;
          } else {
            ok = true;
          }
        } finally {
          applyingRemote--;
        }
        if (!ok) {
          rec.label = old.label;
          rec.rev = old.rev;
          rec.origin = old.origin;
          rec.updatedAt = old.updatedAt;
          rec.backups.shift();
          save();
          emitChanged();
          return Response.json({ error: "rename failed" }, { status: 502 });
        }
        save();
        emitChanged();
        schedulePush();
        return Response.json({ ok: true });
      }
      if (action === "local-only" && req.method === "POST") {
        const body = await readJson(req, 16 * 1024);
        if (!body.ok) return body.response;
        if (!isObject(body.value) || typeof body.value.localOnly !== "boolean") {
          return Response.json({ error: "localOnly boolean required" }, { status: 400 });
        }
        const localOnly = body.value.localOnly;
        if (rec.localOnly !== localOnly) {
          rec.localOnly = localOnly;
          if (!localOnly && !rec.deleted) {
            rec.rev = nextRev();
            rec.origin = deps.selfId();
            rec.updatedAt = Date.now();
          }
          save();
          emitChanged();
          schedulePush();
        }
        return Response.json({ ok: true });
      }
      if (action === "remove" && req.method === "POST") {
        const body = await readJson(req, 16 * 1024);
        if (!body.ok) return body.response;
        const scope = isObject(body.value) && body.value.scope === "everywhere" ? "everywhere" : "here";
        if (rec.deleted && rec.localOnly) {
          return Response.json({ ok: true });
        }
        if (scope === "everywhere") {
          // Capture per-peer fingerprints before the engine key disappears.
          await ensurePeerFingerprintsForAll();
        }
        const old = {
          deleted: rec.deleted,
          localOnly: rec.localOnly,
          credentialID: rec.credentialID,
          rev: cloneRev(rec.rev),
          origin: rec.origin,
          updatedAt: rec.updatedAt,
        };
        pushAccountBackup(rec);
        const now = Date.now();
        rec.deleted = true;
        rec.localOnly = scope === "here" ? true : rec.localOnly;
        rec.rev = nextRev(now);
        rec.origin = deps.selfId();
        rec.updatedAt = now;
        const credId = rec.credentialID;
        rec.credentialID = null;
        const sw = getOwn(state.switches, rec.integrationID);
        if (sw && sw.targetUid === rec.uid) {
          pushSwitchBackup(sw);
          sw.targetUid = null;
          sw.missing = scope === "here";
          sw.deleted = scope === "everywhere";
          sw.rev = nextRev(now);
          sw.origin = deps.selfId();
          sw.updatedAt = now;
        }
        applyingRemote++;
        try {
          if (credId) await engineJson(`/api/credential/${encodeURIComponent(credId)}`, { method: "DELETE" });
          if (credId && state.active[rec.integrationID] === credId) state.active[rec.integrationID] = null;
        } finally {
          applyingRemote--;
        }
        // A here-only removal must not be shared or resurrected from peers.
        if (scope === "here") {
          rec.localOnly = true;
        } else {
          rec.localOnly = false;
        }
        if (scope === "everywhere" && old.credentialID === null && old.deleted) {
          save();
          return Response.json({ ok: true });
        }
        save();
        emitChanged();
        if (scope === "everywhere") schedulePush();
        return Response.json({ ok: true });
      }
      break the_body;
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async function ensurePeerFingerprintsForAll(): Promise<void> {
    const creds = await listCredentials();
    if (!creds) return;
    for (const peer of deps.listDirectPeers()) {
      await ensurePeerFingerprints(peer.id, creds);
    }
  }

  async function switchLocalOnlyRoute(value: unknown, integrationID: string): Promise<Response> {
    if (!isObject(value) || typeof value.localOnly !== "boolean") {
      return Response.json({ error: "localOnly boolean required" }, { status: 400 });
    }
    const localOnly = value.localOnly;
    const existing = getOwn(state.switches, integrationID);
    if (existing) {
      if (existing.localOnly !== localOnly) {
        existing.localOnly = localOnly;
        if (!localOnly && !existing.missing && !existing.deleted) {
          existing.rev = nextRev();
          existing.origin = deps.selfId();
          existing.updatedAt = Date.now();
        }
        save();
        emitChanged();
        schedulePush();
      }
      return Response.json({ ok: true });
    }
    if (localOnly) {
      const rec = Object.values(state.accounts).find(
        (a) => a.integrationID === integrationID && !a.deleted && a.credentialID && state.active[integrationID] === a.credentialID,
      );
      const now = Date.now();
      state.switches[integrationID] = {
        integrationID,
        targetUid: rec?.uid ?? null,
        targetLabel: rec?.label ?? null,
        targetSuffix: rec?.suffix ?? null,
        localOnly: true,
        deleted: false,
        missing: false,
        rev: nextRev(now),
        origin: deps.selfId(),
        updatedAt: now,
        backups: [],
      };
      save();
      emitChanged();
    }
    return Response.json({ ok: true });
  }

  async function consentRoute(req: Request): Promise<Response> {
    const body = await readJson(req, 16 * 1024);
    if (!body.ok) return body.response;
    const peerId = isObject(body.value) && typeof body.value.peerId === "string" ? body.value.peerId : "";
    if (!peerId) return Response.json({ error: "peerId required" }, { status: 400 });
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return Response.json({ error: "unknown peer" }, { status: 404 });
    const rec = ensurePeer(peerId);
    rec.localConsent = true;
    rec.status = info.online ? (info.encrypted ? (rec.peerConsent ? "ok" : "waiting") : "unencrypted") : "offline";
    save();
    emitChanged();
    void sendConsent(peerId).then(() => {
      const now = state.peers[peerId];
      if (now?.localConsent && now.peerConsent) schedulePeerSync(peerId);
    });
    return Response.json({ ok: true });
  }

  async function syncNowRoute(req: Request): Promise<Response> {
    const body = await readJson(req, 16 * 1024);
    if (!body.ok) return body.response;
    const peerId = isObject(body.value) && typeof body.value.peerId === "string" ? body.value.peerId : undefined;
    const targets = peerId ? [peerId] : deps.listDirectPeers().map((p) => p.id);
    await reconcileEngine().catch(() => undefined);
    for (const id of targets) {
      const rec = ensurePeer(id);
      if (rec.localConsent && rec.peerConsent) await syncPeer(id);
      else if (rec.localConsent) await sendConsent(id);
    }
    return Response.json({ ok: true });
  }

  async function refreshRoute(): Promise<Response> {
    await reconcileEngine().catch(() => undefined);
    return Response.json({ ok: true });
  }

  // ---- route entrypoint ------------------------------------------------------

  async function handleRequest(
    req: Request,
    url: URL,
    opts: { trusted: boolean; peer?: PeerIdentity },
  ): Promise<Response | null> {
    const path = url.pathname;
    if (!path.startsWith("/api/webui/shared-accounts")) return null;
    const method = req.method.toUpperCase();
    const peer = opts.peer;

    if (path.startsWith("/api/webui/shared-accounts/peer/")) {
      if (!peer || peer.encrypted !== true || opts.trusted !== true) {
        return Response.json({ error: "encrypted link required" }, { status: 403 });
      }
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      try {
        const body = await readJson(req, ACCOUNTS_MAX_PEER_BODY_BYTES);
        if (!body.ok) return body.response;
        if (!peerSecret(peer.id)) return Response.json({ error: "unknown peer" }, { status: 403 });
        if (path === "/api/webui/shared-accounts/peer/sync") return await handlePeerSyncRoute(peer.id, body.value);
        if (path === "/api/webui/shared-accounts/peer/consent") return await handlePeerConsentRoute(peer.id, body.value);
        return Response.json({ error: "not found" }, { status: 404 });
      } catch {
        // Never throw out of a peer handler, and never echo body/key material.
        return Response.json({ error: "accounts error" }, { status: 500 });
      }
    }

    if (opts.trusted || peer) return Response.json({ error: "forbidden" }, { status: 403 });

    try {
      if (path === "/api/webui/shared-accounts" && method === "GET") {
        return Response.json(await getSnapshotPayload());
      }
      if (path === "/api/webui/shared-accounts/refresh" && method === "POST") return refreshRoute();
      if (path === "/api/webui/shared-accounts/sync" && method === "POST") return syncNowRoute(req);
      if (path === "/api/webui/shared-accounts/consent" && method === "POST") return consentRoute(req);
      if (path === "/api/webui/shared-accounts/key" && method === "POST") return connectKeyRoute(req);
      if (path === "/api/webui/shared-accounts/switch/local-only" && method === "POST") {
        const body = await readJson(req, 16 * 1024);
        if (!body.ok) return body.response;
        const integrationID = isObject(body.value) ? safeId(body.value.integrationID) : null;
        if (!integrationID) return Response.json({ error: "integrationID required" }, { status: 400 });
        return switchLocalOnlyRoute(body.value, integrationID);
      }
      const accMatch = /^\/api\/webui\/shared-accounts\/account\/([^/]+)\/(activate|relabel|local-only|remove)$/.exec(path);
      if (accMatch) {
        let uid: string;
        try {
          uid = decodeURIComponent(accMatch[1]!);
        } catch {
          return Response.json({ error: "invalid account id" }, { status: 400 });
        }
        const action = accMatch[2]!;
        const allowed: Record<string, string> = {
          activate: "POST",
          relabel: "POST",
          "local-only": "POST",
          remove: "POST",
        };
        if (method !== allowed[action]) return Response.json({ error: "method not allowed" }, { status: 405 });
        return accountRoute(req, uid, action);
      }
      if (path.startsWith("/api/webui/shared-accounts")) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), []);
      return Response.json({ error: msg || "accounts error" }, { status: 500 });
    }
    return null;
  }

  // ---- lifecycle + engine events ---------------------------------------------

  function onPeerLink(peerId: string): void {
    const rec = ensurePeer(peerId);
    if (rec.status === "unsupported") rec.status = "ok";
    save();
    emitChanged();
    void reconcileEngine()
      .catch(() => undefined)
      .then(() => {
        const cur = ensurePeer(peerId);
        if (!cur.localConsent) return;
        return sendConsent(peerId).then(() => {
          const after = ensurePeer(peerId);
          if (after.localConsent && after.peerConsent) return syncPeer(peerId).then(() => undefined);
          return undefined;
        });
      });
  }

  function onPeerClose(peerId: string): void {
    const rec = state.peers[peerId];
    if (rec) {
      rec.status = "offline";
      save();
    }
    emitChanged();
  }

  function onPeerRemoved(peerId: string): void {
    delete state.peers[peerId];
    delete state.peerSignins[peerId];
    for (const rec of Object.values(state.accounts)) {
      if (peerId in rec.fingerprints) delete rec.fingerprints[peerId];
    }
    inFlightSync.delete(peerId);
    save();
    emitChanged();
  }

  async function handleEngineSwitch(integrationID: string, credentialID: string | null): Promise<void> {
    if (credentialID && suppressedSwitchCreds.has(credentialID)) {
      const timer = suppressedSwitchCreds.get(credentialID);
      if (timer) clearTimeout(timer);
      suppressedSwitchCreds.delete(credentialID);
      return;
    }
    if (isApplyingRemote()) return;
    await reconcileEngine().catch(() => undefined);
    if (!credentialID) return;
    const rec = Object.values(state.accounts).find((a) => !a.deleted && a.credentialID === credentialID);
    if (!rec) return;
    if (rec.integrationID !== integrationID) return;
    const existing = getOwn(state.switches, integrationID);
    if (existing && !existing.missing && !existing.deleted && existing.targetUid === rec.uid) return;
    const now = Date.now();
    const sw: SwitchRecord = existing
      ? existing
      : {
          integrationID,
          targetUid: null,
          targetLabel: null,
          targetSuffix: null,
          localOnly: false,
          deleted: false,
          missing: false,
          rev: cloneRev(rec.rev),
          origin: deps.selfId(),
          updatedAt: rec.updatedAt,
          backups: [],
        };
    if (existing) pushSwitchBackup(sw);
    sw.targetUid = rec.uid;
    sw.targetLabel = rec.label;
    sw.targetSuffix = rec.suffix;
    sw.deleted = false;
    sw.missing = false;
    sw.rev = nextRev(now);
    sw.origin = deps.selfId();
    sw.updatedAt = now;
    state.switches[integrationID] = sw;
    save();
    emitChanged();
    schedulePush();
  }

  function onEngineEvent(event: { type?: unknown; data?: unknown }): void {
    const type = typeof event.type === "string" ? event.type : "";
    if (type !== "credential.switched" && type !== "credential.updated" && type !== "integration.updated") return;
    if (type === "credential.switched") {
      const data = isObject(event.data) ? event.data : {};
      const integrationID = safeId(data.integrationID);
      if (!integrationID) return;
      const credentialID = typeof data.credentialID === "string" && data.credentialID ? data.credentialID : null;
      void handleEngineSwitch(integrationID, credentialID).catch(() => undefined);
      return;
    }
    if (isApplyingRemote()) return;
    void reconcileEngine()
      .then(() => {
        emitChanged();
        schedulePush();
      })
      .catch(() => undefined);
  }

  function initialize(): void {
    void reconcileEngine().catch(() => undefined);
  }

  return {
    handleRequest,
    onPeerLink,
    onPeerClose,
    onPeerRemoved,
    onEngineEvent,
    initialize,
  };
}

