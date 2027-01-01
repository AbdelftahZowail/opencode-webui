/**
 * Shared key accounts + active-account switching on top of the shared store.
 * An account id is derived from the key itself (integrationID + sha256 prefix),
 * so the same key is always the same account on every machine. The shared store
 * owns account metadata (`account.<uid>`), active switches
 * (`accountactive.<integrationID>` -> uid), only-this-machine and tombstones.
 * This module handles consent, encrypted HMAC key transfer, engine credentials
 * (hashed from the engine list), pending deletions, replacement and notices.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { PeerIdentity } from "./machines/index";
import type { SharedSettingsManager } from "./sharedSettings/sync";
import type { SharedItem, SharedState } from "./sharedSettings/store";
import { createAccountsRoutes } from "./accountsRoutes";
import { accountUid, isShareableKeyString } from "./accountId";
import { MAX_SHARED_PEER_BODY_BYTES, isNeverHereMarker } from "./sharedSettings/contract";
import {
  ACCOUNT_LIMIT,
  accountItemId,
  activeItemId,
  isAccountItemId,
  isShareableKeyValue,
  keySuffix,
  normalizeAccountActiveValue as normalizeActive,
  normalizeAccountMetaValue as normalizeMeta,
  normalizeAccountsLocal,
  normalizeSignins as normalizeSigninList,
  parseAccountItemId,
  parseActiveItemId,
  registerAccountSharedPrefix,
  safeAccountId,
  safeUid,
  type AccountActiveValue,
  type AccountMetaValue,
  type AccountSwitchNotice,
  type AccountsLocal,
  type SigninInfo,
} from "./accountsContract";
export type { SigninInfo } from "./accountsContract";
export { accountUid } from "./accountId";
export const ACCOUNTS_MAX_PEERS = 64;
export const ACCOUNTS_MAX_SIGNINS = 128;
export const ACCOUNTS_MAX_PEER_BODY_BYTES = MAX_SHARED_PEER_BODY_BYTES;
const MAX_LABEL = 120; const MAX_KEY_CHARS = 16384; const MAX_WARNINGS = 8; const MAX_NOTICES = 8;
const KEY_BATCH_BYTES = 300 * 1024; const LOCAL_CACHE_KEY = "accounts"; const SNAPSHOT_REFRESH_MIN_MS = 250;
const LIMIT_WARNING = `Account limit reached (${ACCOUNT_LIMIT}); extra keys were not added.`;

export interface EngineCredential {
  id: string; integrationID: string; label: string; active: boolean;
  value: { type: string; key?: string; metadata?: unknown; configuration?: unknown; [k: string]: unknown };
}
interface EngineIntegration { id: string; name?: string; methods?: Array<{ type?: string }> }
export interface AccountsDirectPeer { id: string; name: string; online: boolean; encrypted: boolean }
export interface AccountsDeps {
  selfId: () => string;
  selfName?: () => string;
  listDirectPeers: () => AccountsDirectPeer[];
  getPeerLinkInfo: (peerId: string) => { known: boolean; online: boolean; encrypted: boolean; name: string };
  getPeerSecret: (peerId: string) => string | null;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  engineRequest: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
  shared: SharedSettingsManager;
}
export interface UidInfo {
  uid: string;
  integrationID: string;
  key: string;
  shareable: boolean;
  credentials: EngineCredential[];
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
  onEngineReconnect: () => void;
  onSharedChange: (detail: { keys: string[]; peerId?: string; review?: boolean }) => void;
  initialize: () => void;
  allowSharedAccountItemsFrom: (peerId: string) => boolean;
}
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const hasOwn = <T,>(map: Record<string, T>, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);
const getOwn = <T,>(map: Record<string, T>, key: string): T | undefined => (hasOwn(map, key) ? map[key] : undefined);
const fingerprint = (secret: string, integrationID: string, key: string): string => createHmac("sha256", secret).update(integrationID).update("\0").update(key).digest("hex");
const validFingerprint = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
const normalizeSignins = (raw: unknown): SigninInfo[] => normalizeSigninList(raw, ACCOUNTS_MAX_SIGNINS);
const secretDigest = (secret: string): string => createHash("sha256").update(secret).digest("hex").slice(0, 32);
function sameSignins(a: SigninInfo[], b: SigninInfo[]): boolean {
  return a.length === b.length && a.every((x, i) => x.integrationID === b[i]?.integrationID && x.signedIn === b[i]?.signedIn && x.name === b[i]?.name);
}
export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[redacted]");
  return out;
}
registerAccountSharedPrefix();
export function createAccounts(deps: AccountsDeps): AccountsManager {
  const shared = deps.shared;
  const selfId = (): string => deps.selfId();
  let applyingRemote = 0;
  let internalMutation = 0;
  let workChain: Promise<unknown> = Promise.resolve();
  let refreshInFlight: Promise<void> | null = null;
  let retryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let initialized = false;
  let lastRefreshStartedAt = 0;
  const MAX_OPEN_ACTIVATIONS = 64;
  const openActivations: Array<{ integrationID: string; credentialID: string }> = [];
  let hadPeers = false;
  const lastActiveCred = new Map<string, string>();
  const openKeyRequests = new Map<string, Set<string>>();
  const missingRequests = new Map<string, { inFlight: boolean; asked: Set<string>; dirty: boolean }>();
  const keyExchangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let local: AccountsLocal = normalizeAccountsLocal(shared.getLocal<unknown>(LOCAL_CACHE_KEY), ACCOUNTS_MAX_PEERS, ACCOUNTS_MAX_SIGNINS);
  shared.registerBeforeCommit?.(prepareIncomingCommit);
  shared.registerIncomingFilter?.(filterIncomingAccounts);

  // Engine credentials live in memory only (keys never persisted).
  let creds: EngineCredential[] = [];
  let cacheLoaded = false;
  const uidInfo = new Map<string, UidInfo>();
  const uidByCredId = new Map<string, string>();
  const activeUidByIntegration = new Map<string, string | null>();
  const hasPeers = (): boolean => deps.listDirectPeers().length > 0;

  function addWarning(w: string): void {
    const text = w.slice(0, 240);
    if (local.warnings.includes(text)) return;
    local.warnings = [...local.warnings, text].slice(-MAX_WARNINGS);
  }
  function writeLocal(): void {
    try {
      shared.setLocal(LOCAL_CACHE_KEY, local);
    } catch (err) {
      addWarning(`Accounts local cache could not be saved (${err instanceof Error ? err.message : "too large"}).`);
    }
  }
  function rememberCredentials(list: EngineCredential[]): void {
    creds = list;
    uidInfo.clear();
    uidByCredId.clear();
    activeUidByIntegration.clear();
    const activeCredId = new Map<string, string>();
    for (const c of list) {
      if (!isShareableKeyValue(c.value)) continue;
      const key = c.value.key;
      if (typeof key !== "string" || !key || key.length > MAX_KEY_CHARS) continue;
      const uid = accountUid(c.integrationID, key);
      let info = uidInfo.get(uid);
      if (!info) {
        info = { uid, integrationID: c.integrationID, key, shareable: isShareableKeyString(key), credentials: [] };
        uidInfo.set(uid, info);
      }
      info.credentials.push(c);
      uidByCredId.set(c.id, uid);
      if (c.active && !activeCredId.has(c.integrationID)) activeCredId.set(c.integrationID, c.id);
    }
    for (const c of list) if (c.active && uidByCredId.has(c.id) && !activeUidByIntegration.has(c.integrationID)) activeUidByIntegration.set(c.integrationID, uidByCredId.get(c.id)!);
    for (const [integrationID, credId] of activeCredId) activeUidByIntegration.set(integrationID, uidByCredId.get(credId) ?? null);
    // Baseline tracking only: when the credential we last saw/set still exists
    // and the engine reports another active one, keep the old id so an event or
    // applySwitches can recognise the person's switch. If it vanished, take the
    // engine's current active credential as the new baseline.
    const engineActive = new Map<string, string>();
    for (const c of list) if (c.active && !engineActive.has(c.integrationID)) engineActive.set(c.integrationID, c.id);
    const integrations = new Set(list.map((c) => c.integrationID));
    for (const [integrationID, tracked] of [...lastActiveCred]) {
      if (!integrations.has(integrationID)) { lastActiveCred.delete(integrationID); continue; }
      if (!list.some((c) => c.id === tracked)) {
        const active = engineActive.get(integrationID);
        if (active) lastActiveCred.set(integrationID, active);
        else lastActiveCred.delete(integrationID);
      }
    }
    for (const [integrationID, active] of engineActive) {
      if (!lastActiveCred.has(integrationID)) lastActiveCred.set(integrationID, active);
    }
    cacheLoaded = true;
  }
  function emitChanged(): void { deps.emitEvent({ type: "webui.accounts.changed", data: {} }); }
  function enqueueWork<T>(fn: () => Promise<T>): Promise<T> {
    const run = workChain.then(fn, fn); workChain = run.then(() => undefined, () => undefined); return run;
  }
  const storeMutate = <T>(fn: () => T): T => { internalMutation++; try { return fn(); } finally { internalMutation--; } };
  const storePut = (id: string, value: unknown, opts?: { localOnly?: boolean }): SharedItem => storeMutate(() => shared.putItem(id, value, opts));
  const storeDelete = (id: string, opts?: { localOnly?: boolean }): SharedItem => storeMutate(() => shared.deleteItem(id, opts));
  const storeSetLocalOnly = (id: string, localOnly: boolean): SharedItem => storeMutate(() => shared.setLocalOnly(id, localOnly));
  function isApplyingRemote(): boolean { return applyingRemote > 0; }
  function peerSecret(peerId: string): string | null {
    const secret = deps.getPeerSecret(peerId); return typeof secret === "string" && secret.length > 0 ? secret : null;
  }
  function peerDigest(peerId: string): string { const secret = peerSecret(peerId); return secret ? secretDigest(secret) : ""; }
  const localAgreed = (peerId: string): boolean => { const d = peerDigest(peerId); return !!d && local.accountsAgreed[peerId] === d; };
  const peerAgreed = (peerId: string): boolean => { const d = peerDigest(peerId); return !!d && local.peerAgreed[peerId] === d; };
  const bothAgreed = (peerId: string): boolean => localAgreed(peerId) && peerAgreed(peerId);
  function allowSharedAccountItemsFrom(peerId: string): boolean { return bothAgreed(peerId); }
  function originAllowed(item: SharedItem): boolean {
    const origin = item.origin; return !origin || origin === selfId() || bothAgreed(origin);
  }
  function integrationOfCred(credId: string): string | undefined {
    return uidInfo.get(uidByCredId.get(credId) ?? "")?.integrationID ?? creds.find((c) => c.id === credId)?.integrationID;
  }

  // ---- engine access --------------------------------------------------------
  async function engineJson(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
    try {
      const res = await deps.engineRequest(path, init);
      const text = await res.text().catch(() => "");
      let body: unknown = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = null; }
      return { ok: res.ok, status: res.status, body };
    } catch { return { ok: false, status: 502, body: null }; }
  }
  async function listCredentials(): Promise<EngineCredential[] | null> {
    const res = await engineJson("/api/credential");
    if (!res.ok || !isObject(res.body) || !Array.isArray(res.body.data)) return null;
    const out: EngineCredential[] = [];
    for (const raw of res.body.data) {
      if (!isObject(raw) || typeof raw.id !== "string" || typeof raw.integrationID !== "string" || !isObject(raw.value) || typeof raw.value.type !== "string") continue;
      out.push({ id: raw.id, integrationID: raw.integrationID, label: typeof raw.label === "string" ? raw.label : "", active: raw.active === true, value: raw.value as EngineCredential["value"] });
    }
    rememberCredentials(out);
    return out;
  }
  async function listIntegrations(): Promise<EngineIntegration[] | null> {
    const res = await engineJson("/api/integration");
    if (!res.ok || !isObject(res.body) || !Array.isArray(res.body.data)) return null;
    const out: EngineIntegration[] = [];
    for (const raw of res.body.data) {
      if (!isObject(raw) || typeof raw.id !== "string") continue;
      out.push({
        id: raw.id, name: typeof raw.name === "string" ? raw.name : raw.id,
        methods: Array.isArray(raw.methods) ? raw.methods.filter(isObject).map((m) => ({ type: typeof m.type === "string" ? m.type : undefined })) : undefined,
      });
    }
    return out;
  }
  function keyCredentialValue(cred: EngineCredential): { type: "key"; key: string; metadata?: unknown; configuration?: unknown } | null {
    if (!isShareableKeyValue(cred.value)) return null;
    return { type: "key", key: cred.value.key,
      ...(cred.value.metadata !== undefined ? { metadata: cred.value.metadata } : {}),
      ...(cred.value.configuration !== undefined ? { configuration: cred.value.configuration } : {}) };
  }
  function collectSignins(integrations: EngineIntegration[], list: EngineCredential[]): SigninInfo[] {
    const out: SigninInfo[] = [];
    for (const integ of integrations) {
      if (!(integ.methods ?? []).some((m) => m.type === "oauth" || m.type === "command" || m.type === "external")) continue;
      out.push({ integrationID: integ.id, name: integ.name || integ.id, signedIn: list.some((c) => c.integrationID === integ.id && !isShareableKeyValue(c.value)) });
    }
    return out;
  }
  async function patchEngineLabel(credId: string, label: string): Promise<boolean> {
    const res = await engineJson(`/api/credential/${encodeURIComponent(credId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ label }) });
    return res.ok;
  }
  async function patchLabelSilent(credId: string, label: string): Promise<void> {
    applyingRemote++; try { await patchEngineLabel(credId, label); } finally { applyingRemote--; }
  }
  async function deleteCredRaw(credId: string): Promise<{ ok: boolean; status: number }> {
    applyingRemote++;
    try { const r = await engineJson(`/api/credential/${encodeURIComponent(credId)}`, { method: "DELETE" }); return { ok: r.ok || r.status === 404, status: r.status }; } finally { applyingRemote--; }
  }
  async function deleteEngineCred(credId: string): Promise<boolean> { return (await deleteCredRaw(credId)).ok; }
  function syncPeerPresence(): void {
    const peers = hasPeers();
    if (peers && !hadPeers) openActivations.length = 0;
    hadPeers = peers;
  }
  function recordActivation(integrationID: string, credentialID: string): { integrationID: string; credentialID: string } | null {
    syncPeerPresence();
    if (!hadPeers) return null;
    const entry = { integrationID, credentialID };
    openActivations.push(entry);
    if (openActivations.length > MAX_OPEN_ACTIVATIONS) openActivations.splice(0, openActivations.length - MAX_OPEN_ACTIVATIONS);
    return entry;
  }
  function dropActivation(entry: { integrationID: string; credentialID: string } | null): void {
    if (!entry) return;
    const idx = openActivations.indexOf(entry);
    if (idx >= 0) openActivations.splice(idx, 1);
  }
  async function activateEngineCred(credId: string): Promise<boolean> {
    const integrationID = integrationOfCred(credId);
    const entry = recordActivation(integrationID ?? "", credId);
    applyingRemote++;
    try {
      const res = await engineJson(`/api/credential/${encodeURIComponent(credId)}/activate`, { method: "POST" });
      const ok = res.ok || res.status === 204;
      if (ok && integrationID) lastActiveCred.set(integrationID, credId);
      if (!ok) dropActivation(entry);
      return ok;
    } catch (err) {
      dropActivation(entry);
      throw err;
    } finally { applyingRemote--; }
  }
  async function createEngineCred(meta: AccountMetaValue, value: Record<string, unknown>, label = meta.label): Promise<EngineCredential | null> {
    const payload = {
      integrationID: meta.integrationID, label,
      value: {
        type: "key", key: value.key as string,
        ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
        ...(value.configuration !== undefined ? { configuration: value.configuration } : {}),
      },
      activate: false,
    };
    const created = await engineJson("/api/credential", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    if (!created.ok || !isObject(created.body) || !isObject(created.body.data) || typeof created.body.data.id !== "string") return null;
    const active = created.body.data.active === true;
    if (active) {
      // Creating the first key of a provider makes the engine activate it by
      // itself (activate:false is honored only when another key is active).
      // That activation is ours, not the person's switch.
      recordActivation(meta.integrationID, created.body.data.id);
      lastActiveCred.set(meta.integrationID, created.body.data.id);
    }
    return {
      id: created.body.data.id, integrationID: meta.integrationID, label, active,
      value: { type: "key", key: value.key as string, ...(value.metadata !== undefined ? { metadata: value.metadata } : {}), ...(value.configuration !== undefined ? { configuration: value.configuration } : {}) },
    };
  }
  function metaFromCred(cred: EngineCredential, createdAt = Date.now()): AccountMetaValue {
    const key = typeof cred.value.key === "string" ? cred.value.key : "";
    return {
      integrationID: cred.integrationID,
      label: (cred.label.trim() || `${cred.integrationID} key`).slice(0, MAX_LABEL),
      suffix: keySuffix(key),
      createdAt,
    };
  }
  function backupMeta(item: SharedItem): AccountMetaValue | null {
    for (const b of item.backups) {
      if (b.deleted) continue;
      const m = normalizeMeta(b.value); if (m && m.integrationID) return m;
    }
    return null;
  }
  function markActiveInCache(integrationID: string, credId: string): void {
    let uid: string | null = null;
    for (const c of creds) if (c.integrationID === integrationID) { c.active = c.id === credId; if (c.active) uid = uidByCredId.get(c.id) ?? null; }
    activeUidByIntegration.set(integrationID, uid);
    lastActiveCred.set(integrationID, credId);
  }

  // ---- shared-item views ----------------------------------------------------
  function isLiveAccount(item: SharedItem | undefined): item is SharedItem {
    return !!item && !item.deleted && !isNeverHereMarker(item);
  }
  function liveAccounts(): Map<string, { item: SharedItem; meta: AccountMetaValue }> {
    const out = new Map<string, { item: SharedItem; meta: AccountMetaValue }>();
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || !isLiveAccount(item) || !originAllowed(item)) continue;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID) continue;
      out.set(parsed.uid, { item, meta });
    }
    return out;
  }
  function originName(id: string): string {
    if (id === selfId()) return "this machine";
    const peer = shared.getPeer(id); if (peer?.name) return peer.name;
    const direct = deps.listDirectPeers().find((p) => p.id === id); if (direct?.name) return direct.name;
    return id.length > 14 ? `${id.slice(0, 12)}…` : id;
  }
  function addSwitchNotice(notice: AccountSwitchNotice): void {
    const rest = local.switchNotices.filter((n) => n.integrationID !== notice.integrationID || n.targetUid !== notice.targetUid || n.originPeerId !== notice.originPeerId || n.previousUid !== notice.previousUid);
    local.switchNotices = [...rest, notice].slice(-MAX_NOTICES); writeLocal();
  }
  function heldCredIdsForUid(uid: string): string[] {
    const ids = new Set<string>(local.heldCreds[uid] ?? []);
    const info = uidInfo.get(uid);
    if (info) for (const c of info.credentials) ids.add(c.id);
    return [...ids].sort();
  }
  function addPendingDelete(uid: string, credentialIDs: string[], integrationID?: string): boolean {
    const ids = [...new Set(credentialIDs.filter((id) => typeof id === "string" && id.length > 0))];
    if (ids.length === 0) return false;
    const existing = local.pendingDeletes.find((p) => p.uid === uid);
    if (existing) {
      let changed = false;
      for (const id of ids) if (!existing.credentialIDs.includes(id)) { existing.credentialIDs.push(id); changed = true; }
      if (integrationID && !existing.integrationID) { existing.integrationID = integrationID; changed = true; }
      return changed;
    }
    local.pendingDeletes.push({ uid, credentialIDs: ids, ...(integrationID ? { integrationID } : {}), at: Date.now() });
    return true;
  }
  function markRemoved(uid: string): boolean {
    if (hasOwn(local.removed, uid)) return false;
    local.removed[uid] = Date.now(); return true;
  }
  function prepareIncomingCommit(draft: SharedState, info: { keys: string[]; peerId?: string }): void {
    if (!info.peerId) return;
    let changed = false;
    for (const key of info.keys) {
      const parsed = parseAccountItemId(key);
      if (!parsed) continue;
      const item = draft.items[key];
      if (!item || isNeverHereMarker(item)) continue;
      const uid = parsed.uid;
      if (!item.deleted) {
        if (item.localOnly) continue;
        const meta = normalizeMeta(item.value);
        if (!meta?.restoredAfter) continue;
        if (hasOwn(local.removed, uid)) { delete local.removed[uid]; changed = true; }
        const beforePending = local.pendingDeletes.length;
        local.pendingDeletes = local.pendingDeletes.filter((p) => p.uid !== uid);
        if (local.pendingDeletes.length !== beforePending) changed = true;
        for (const st of missingRequests.values()) st.asked.delete(uid);
        continue;
      }
      if (local.pendingDeletes.some((p) => p.uid === uid)) continue;
      const prev = backupMeta(item);
      const removalAt = item.updatedAt || item.rev.n;
      if (prev && prev.createdAt > removalAt) continue;
      const ids = heldCredIdsForUid(uid);
      if (addPendingDelete(uid, ids, prev?.integrationID)) changed = true;
    }
    if (changed) draft.local[LOCAL_CACHE_KEY] = structuredClone(local);
  }
  function filterIncomingAccounts(_senderId: string, rawItems: unknown): unknown {
    if (!Array.isArray(rawItems)) return rawItems;
    let count = shared.listItems().filter(({ id, item }) => { const p = parseAccountItemId(id); return !!p && isLiveAccount(item); }).length;
    const out: unknown[] = [];
    const seen = new Set<string>();
    let clipped = false;
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) { out.push(raw); continue; }
      const r = raw as Record<string, unknown>;
      const id = typeof r.id === "string" ? r.id : "";
      const parsed = parseAccountItemId(id);
      const deleted = r.deleted === true;
      if (!parsed || deleted || seen.has(id) || shared.getItem(id)) { if (parsed) seen.add(id); out.push(raw); continue; }
      if (count >= ACCOUNT_LIMIT) { clipped = true; continue; }
      count++;
      seen.add(id);
      out.push(raw);
    }
    if (clipped) {
      if (!local.warnings.includes(LIMIT_WARNING)) {
        local.warnings = [...local.warnings, LIMIT_WARNING].slice(-MAX_WARNINGS);
      }
      setTimeout(() => { try { writeLocal(); emitChanged(); } catch { /* best effort */ } }, 0);
    }
    return out;
  }
  function restoreStored(uid: string, integrationID: string, label: string, key: string, createdAt: number, tombRev?: { n: number; by: string }, shareable = true): void {
    local.pendingDeletes = local.pendingDeletes.filter((p) => p.uid !== uid);
    if (hasOwn(local.removed, uid)) delete local.removed[uid];
    writeLocal();
    const meta: AccountMetaValue = {
      integrationID, label: (label.trim() || `${integrationID} key`).slice(0, MAX_LABEL),
      suffix: keySuffix(key), createdAt,
      ...(tombRev ? { restoredAfter: { n: tombRev.n, by: tombRev.by } } : {}),
    };
    storePut(accountItemId(uid), meta, { localOnly: !shareable });
  }

  // ---- reconciliation over the engine + shared store -------------------------
  async function reconcileEngine(_mode: "init" | "engine" | "shared"): Promise<boolean> {
    let list = await listCredentials();
    if (!list) return false;
    const prevHeld = new Set(local.heldIds);
    const removedByUs = new Set<string>([...Object.keys(local.removed), ...local.pendingDeletes.map((p) => p.uid)]);
    const integrations = await listIntegrations();
    let localChanged = false;
    let sharedChanged = false;
    const warnings: string[] = [];

    // 1. Pending deletions delete ONLY the credential ids captured when the
    // tombstone arrived or Remove was clicked. An id leaves pending as soon as
    // its DELETE is answered with success or 404; the list plays no role. (The
    // real engine answers 204 even for a credential that does not exist.)
    if (local.pendingDeletes.length > 0) {
      let pendingChanged = false;
      let deletedAny = false;
      for (const p of local.pendingDeletes) {
        const keep: string[] = [];
        for (const cid of p.credentialIDs) {
          const res = await deleteCredRaw(cid);
          if (res.ok) { pendingChanged = true; deletedAny = true; continue; }
          keep.push(cid);
        }
        if (keep.length !== p.credentialIDs.length) { p.credentialIDs = keep; pendingChanged = true; }
      }
      if (deletedAny) {
        const fresh = await listCredentials();
        if (fresh) list = fresh;
      }
      if (pendingChanged) localChanged = true;
      local.pendingDeletes = local.pendingDeletes.filter((p) => p.credentialIDs.length > 0);
    }
    const heldNow = [...uidInfo.keys()].sort();
    const currHeld = new Set(heldNow);
    const stronglyShrunken = prevHeld.size > 0 && (currHeld.size === 0 || (prevHeld.size >= 2 && currHeld.size * 2 <= prevHeld.size));
    if (JSON.stringify(heldNow) !== JSON.stringify(local.heldIds)) { local.heldIds = heldNow; localChanged = true; }
    const heldCredsNow: Record<string, string[]> = {};
    for (const uid of heldNow) heldCredsNow[uid] = [...new Set((uidInfo.get(uid)?.credentials ?? []).map((c) => c.id))].sort();
    const prevCredUids = new Set(Object.keys(local.heldCreds));
    const stronglyShorterCreds = prevCredUids.size > 0 && (currHeld.size === 0 || (prevCredUids.size >= 2 && currHeld.size * 2 <= prevCredUids.size));
    if (stronglyShorterCreds) {
      // An empty or strongly shorter list does not forget the credential ids
      // held before (a hidden credential must still be captured by a later
      // tombstone arriving before the full list returns).
      for (const [uid, ids] of Object.entries(local.heldCreds)) {
        const merged = new Set([...(heldCredsNow[uid] ?? []), ...ids]);
        heldCredsNow[uid] = [...merged].sort();
      }
    }
    if (JSON.stringify(heldCredsNow) !== JSON.stringify(local.heldCreds)) { local.heldCreds = heldCredsNow; localChanged = true; }

    // 2. Removed accounts are never made live by reconcile or engine keys;
    // leftover engine keys are shown as rows for Add back / Delete here.

    // 3. Replacement only across two readings: this machine held the old key
    // at the last successful reading, it vanished now, and exactly one new
    // unbound credential with its provider + label appeared now. Never replace
    // accounts never held here, keys removed by us, or on a reset/shrunken list.
    let live = liveAccounts();
    const missingByLabel = new Map<string, string[]>();
    for (const [uid, entry] of live) {
      if (uidInfo.has(uid) || stronglyShrunken || !prevHeld.has(uid) || removedByUs.has(uid)) continue;
      const k = `${entry.meta.integrationID}\0${entry.meta.label}`;
      const arr = missingByLabel.get(k) ?? [];
      arr.push(uid);
      missingByLabel.set(k, arr);
    }
    const unboundByLabel = new Map<string, string[]>();
    for (const [uid, info] of uidInfo) {
      if (live.has(uid) || prevHeld.has(uid)) continue;
      const item = shared.getItem(accountItemId(uid));
      if (item && item.deleted && !isNeverHereMarker(item)) continue;
      const label = (info.credentials[0]?.label.trim() || `${info.integrationID} key`).slice(0, MAX_LABEL);
      const k = `${info.integrationID}\0${label}`;
      const arr = unboundByLabel.get(k) ?? [];
      arr.push(uid);
      unboundByLabel.set(k, arr);
    }
    const consumedNew = new Set<string>();
    for (const [k, oldUids] of missingByLabel) {
      const cands = unboundByLabel.get(k);
      if (!cands) continue;
      const idx = k.indexOf("\0");
      const integrationID = k.slice(0, idx);
      if (oldUids.length === 1 && cands.length === 1) {
        const oldUid = oldUids[0]!;
        const newUid = cands[0]!;
        const oldEntry = live.get(oldUid)!;
        const info = uidInfo.get(newUid)!;
        const meta: AccountMetaValue = {
          integrationID: oldEntry.meta.integrationID,
          label: oldEntry.meta.label,
          suffix: keySuffix(info.key),
          createdAt: Date.now(),
        };
        const localOnly = oldEntry.item.localOnly || !info.shareable;
        storePut(accountItemId(newUid), meta, localOnly ? { localOnly: true } : undefined);
        storeDelete(accountItemId(oldUid), oldEntry.item.localOnly ? { localOnly: true } : undefined);
        if (markRemoved(oldUid)) localChanged = true;
        const activeId = activeItemId(integrationID);
        const activeItem = shared.getItem(activeId);
        const val = activeItem && isLiveAccount(activeItem) ? normalizeActive(activeItem.value) : null;
        if (val?.account === oldUid && activeItem) {
          storePut(activeId, { account: newUid } satisfies AccountActiveValue, activeItem.localOnly ? { localOnly: true } : undefined);
        }
        live.set(newUid, { item: shared.getItem(accountItemId(newUid)) ?? oldEntry.item, meta });
        live.delete(oldUid);
        consumedNew.add(newUid);
        sharedChanged = true;
      } else if (oldUids.length > 0 && cands.length > 0) {
        warnings.push(`Several new keys match ${integrationID} · ${k.slice(k.indexOf("\0") + 1)} — left unchanged; add the replacement by hand.`);
      }
    }

    // 4. Adopt remaining engine keys as accounts (same key twice = one account).
    live = liveAccounts();
    for (const [uid, info] of uidInfo) {
      if (live.has(uid)) continue;
      const item = shared.getItem(accountItemId(uid));
      // Existing live items (even from a not-yet-consented origin) are owned by
      // the shared store; never mint a newer local revision over them.
      if (item && !isNeverHereMarker(item)) continue;
      const liveCount = shared.listItems().filter(({ id, item: it }) => { const p = parseAccountItemId(id); return !!p && isLiveAccount(it); }).length;
      if (liveCount >= ACCOUNT_LIMIT) { addWarning(LIMIT_WARNING); break; }
      const meta: AccountMetaValue = metaFromCred(info.credentials[0]!);
      storePut(accountItemId(uid), meta, info.shareable ? undefined : { localOnly: true });
      sharedChanged = true;
    }

    // 5. Keep engine labels in sync with shared metadata.
    live = liveAccounts();
    for (const [uid, entry] of live) {
      const info = uidInfo.get(uid);
      if (!info) continue;
      for (const c of info.credentials) {
        if (c.label === entry.meta.label) continue;
        await patchLabelSilent(c.id, entry.meta.label);
        c.label = entry.meta.label;
      }
    }

    // 6. Ensure an active switch exists for the engine's active account.
    live = liveAccounts();
    for (const [integrationID, uid] of activeUidByIntegration) {
      if (!uid || !live.has(uid)) continue;
      const id = activeItemId(integrationID);
      const cur = shared.getItem(id);
      if (cur && isLiveAccount(cur)) continue;
      storePut(id, { account: uid } satisfies AccountActiveValue, live.get(uid)!.item.localOnly ? { localOnly: true } : undefined);
      sharedChanged = true;
    }

    // 7. Sign-in status.
    if (integrations) {
      const next = collectSignins(integrations, list);
      if (!sameSignins(next, local.localSignins)) { local.localSignins = next; localChanged = true; }
    }

    const persistent = local.warnings.filter((w) => !w.startsWith("Several new keys match "));
    const nextWarnings = [...persistent, ...warnings].slice(-MAX_WARNINGS);
    const warningsChanged = JSON.stringify(nextWarnings) !== JSON.stringify(local.warnings);
    if (warningsChanged) local.warnings = nextWarnings;
    if (localChanged || warningsChanged) writeLocal();
    if (localChanged || sharedChanged) scheduleKeyExchange();
    return true;
  }

  // ---- switches --------------------------------------------------------------
  async function adoptActiveCredential(integrationID: string, credentialID: string): Promise<void> {
    const fresh = await listCredentials();
    if (!fresh) return;
    const activeCred = fresh.find((c) => c.integrationID === integrationID && c.id === credentialID)
      ?? fresh.find((c) => c.integrationID === integrationID && c.active);
    if (!activeCred) return;
    const uid = uidByCredId.get(activeCred.id);
    if (!uid) {
      if (activeCred.active) { lastActiveCred.set(integrationID, activeCred.id); markActiveInCache(integrationID, activeCred.id); }
      return;
    }
    const item = shared.getItem(accountItemId(uid));
    if (!item || !isLiveAccount(item) || !originAllowed(item)) {
      if (activeCred.active) { lastActiveCred.set(integrationID, activeCred.id); markActiveInCache(integrationID, activeCred.id); }
      return;
    }
    const id = activeItemId(integrationID);
    const cur = shared.getItem(id);
    const curUid = cur && isLiveAccount(cur) ? normalizeActive(cur.value)?.account ?? null : null;
    // An engine auto-switch after the shared active account's key vanished
    // (replacement/removal) must not overwrite the shared switch target.
    if (curUid && curUid !== uid && !uidInfo.has(curUid)) {
      if (activeCred.active) { lastActiveCred.set(integrationID, activeCred.id); markActiveInCache(integrationID, activeCred.id); }
      return;
    }
    if (curUid !== uid) {
      storePut(id, { account: uid } satisfies AccountActiveValue, item.localOnly ? { localOnly: true } : undefined);
      emitChanged();
    }
    // The person's event names a credential even if applySwitches put the old
    // one back in the meantime: set the engine to it again.
    if (!activeCred.active) {
      if (await activateEngineCred(activeCred.id)) markActiveInCache(integrationID, activeCred.id);
    } else {
      lastActiveCred.set(integrationID, activeCred.id);
      markActiveInCache(integrationID, activeCred.id);
    }
  }
  async function syncActiveBaseline(integrationID: string, createdKey?: string): Promise<void> {
    const fresh = await listCredentials();
    if (!fresh) return;
    const active = fresh.find((c) => c.integrationID === integrationID && c.active);
    if (active) {
      if (createdKey && isShareableKeyValue(active.value) && active.value.key === createdKey) {
        // connect/key activates the key it just created; that activation is
        // caused by adding a key, not a switch by the person.
        recordActivation(integrationID, active.id);
      }
      lastActiveCred.set(integrationID, active.id);
      markActiveInCache(integrationID, active.id);
    }
  }
  async function applySwitches(): Promise<void> {
    const list = await listCredentials();
    if (!list) return;
    const live = liveAccounts();
    let changed = false;
    let localChanged = false;
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || !isLiveAccount(item) || !originAllowed(item)) continue;
      const val = normalizeActive(item.value);
      const targetUid = val?.account;
      if (!targetUid) continue;
      if (isApplyingRemote()) continue;
      const integrationID = parsed.integrationID;
      // Read the engine's active credential directly before deciding/activating.
      const fresh = await listCredentials();
      if (!fresh) return;
      const engineActive = fresh.find((c) => c.integrationID === integrationID && c.active) ?? null;
      const lastId = lastActiveCred.get(integrationID) ?? null;
      if (engineActive && lastId && engineActive.id !== lastId && fresh.some((c) => c.id === lastId)) {
        // The person switched since our last seen/set credential: adopt it and
        // do not activate the shared target back over it.
        await adoptActiveCredential(integrationID, engineActive.id);
        continue;
      }
      const targetEntry = live.get(targetUid);
      const info = uidInfo.get(targetUid);
      if (!targetEntry || !info) continue;
      const targetCred = info.credentials.find((c) => c.active) ?? info.credentials[0];
      if (!targetCred) continue;
      if (engineActive?.id === targetCred.id) {
        lastActiveCred.set(integrationID, targetCred.id);
        markActiveInCache(integrationID, targetCred.id);
        continue;
      }
      const prevUid = engineActive ? uidByCredId.get(engineActive.id) ?? null : null;
      const prevMeta = prevUid ? live.get(prevUid)?.meta : undefined;
      if (await activateEngineCred(targetCred.id)) {
        markActiveInCache(integrationID, targetCred.id);
        changed = true;
        if (item.origin !== selfId() && prevUid !== targetUid) {
          const provider = (await integrationName(integrationID)) ?? integrationID;
          const label = targetEntry.meta.label ?? "an account";
          const suffix = targetEntry.meta.suffix ?? "";
          const on = originName(item.origin);
          addSwitchNotice({
            id: `sw_${randomBytes(6).toString("hex")}`, integrationID,
            targetUid, targetLabel: label, targetSuffix: suffix,
            previousUid: prevUid, previousLabel: prevMeta?.label ?? null, previousSuffix: prevMeta?.suffix ?? null,
            originPeerId: item.origin, originName: on,
            message: `${provider} now uses ${label}${suffix ? ` ••${suffix}` : ""} (switched on ${on})`,
            at: Date.now(),
          });
          localChanged = true;
        }
      } else {
        await listCredentials();
        changed = true;
      }
    }
    if (localChanged) writeLocal();
    if (changed) emitChanged();
  }
  let integrationNames: Map<string, string> | null = null;
  async function integrationName(id: string): Promise<string | null> {
    if (!integrationNames) {
      const list = await listIntegrations();
      if (list) integrationNames = new Map(list.map((i) => [i.id, i.name || i.id]));
    }
    return integrationNames?.get(id) ?? null;
  }
  async function syncFromShared(): Promise<void> {
    const ok = await reconcileEngine("shared");
    if (!ok) { initialized = false; return; }
    initialized = true;
    await applySwitches();
  }
  async function activateUid(uid: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const list = await listCredentials();
    if (!list) return { ok: false, status: 502, error: "engine unavailable" };
    const info = uidInfo.get(uid);
    const item = shared.getItem(accountItemId(uid));
    if (!item || !isLiveAccount(item)) return { ok: false, status: 404, error: "unknown account" };
    if (!info) return { ok: false, status: 409, error: "key missing on this machine" };
    const meta = normalizeMeta(item.value);
    if (!meta || !meta.integrationID) return { ok: false, status: 404, error: "unknown account" };
    const target = info.credentials.find((c) => c.active) ?? info.credentials[0];
    if (!target) return { ok: false, status: 409, error: "key missing on this machine" };
    if (!target.active && !(await activateEngineCred(target.id))) {
      await listCredentials();
      if (!uidInfo.has(uid)) return { ok: false, status: 409, error: "key missing on this machine" };
      return { ok: false, status: 502, error: "activate failed" };
    }
    markActiveInCache(meta.integrationID, target.id);
    const id = activeItemId(meta.integrationID);
    const cur = shared.getItem(id);
    const val = cur && isLiveAccount(cur) ? normalizeActive(cur.value) : null;
    if (!val || val.account !== uid) {
      storePut(id, { account: uid } satisfies AccountActiveValue, item.localOnly ? { localOnly: true } : undefined);
    }
    emitChanged();
    return { ok: true };
  }

  // ---- key exchange / per-peer consent ---------------------------------------
  function scheduleKeyExchange(peerId?: string, delay = 150): void {
    const ids = peerId ? [peerId] : deps.listDirectPeers().map((p) => p.id);
    for (const id of ids) {
      if (!bothAgreed(id)) continue;
      if (keyExchangeTimers.has(id)) continue;
      const timer = setTimeout(() => { keyExchangeTimers.delete(id); void sendKeys(id).catch(() => undefined); }, delay);
      timer.unref?.();
      keyExchangeTimers.set(id, timer);
    }
  }
  async function announceAgree(peerId: string): Promise<void> {
    if (!localAgreed(peerId)) return;
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online || !info.encrypted) return;
    try {
      const res = await deps.peerRequest(peerId, "POST", "/api/webui/shared-accounts/peer/agree", JSON.stringify({ v: 1, agreed: true }));
      if (!res.ok) { await res.text().catch(() => undefined); return; }
      const body = (await res.json().catch(() => null)) as unknown;
      if (isObject(body) && body.agreed === true && localAgreed(peerId) && !peerAgreed(peerId)) {
        local.peerAgreed[peerId] = peerDigest(peerId);
        writeLocal();
        emitChanged();
        scheduleKeyExchange(peerId);
      }
    } catch { /* retried on next link/event */ }
  }
  async function handlePeerAgree(senderId: string, body: unknown): Promise<Response> {
    if (!isObject(body) || body.v !== 1 || body.agreed !== true) return Response.json({ error: "invalid body" }, { status: 400 });
    if (!peerSecret(senderId)) return Response.json({ error: "unknown peer" }, { status: 403 });
    let changed = false;
    if (!peerAgreed(senderId)) {
      local.peerAgreed[senderId] = peerDigest(senderId);
      writeLocal();
      changed = true;
    }
    if (changed) emitChanged();
    if (localAgreed(senderId)) {
      void shared.syncNow(senderId).catch(() => undefined);
      scheduleKeyExchange(senderId);
      if (bothAgreed(senderId)) void requestMissingKeys(senderId).catch(() => undefined);
    }
    return Response.json({ ok: true, agreed: localAgreed(senderId) });
  }
  async function agreeRoute(req: Request): Promise<Response> {
    const body = await readJsonLimitedSafe(req, 16 * 1024);
    if (!body.ok) return body.response;
    const peerId = isObject(body.value) ? safeAccountId(body.value.peerId) : null;
    if (!peerId) return Response.json({ error: "peerId required" }, { status: 400 });
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return Response.json({ error: "unknown peer" }, { status: 404 });
    const digest = peerDigest(peerId);
    if (!digest) return Response.json({ error: "unknown peer" }, { status: 403 });
    if (local.accountsAgreed[peerId] !== digest) {
      local.accountsAgreed[peerId] = digest;
      writeLocal();
      emitChanged();
    }
    void shared.syncNow(peerId).catch(() => undefined);
    void announceAgree(peerId).catch(() => undefined);
    scheduleKeyExchange(peerId);
    if (bothAgreed(peerId)) void requestMissingKeys(peerId).catch(() => undefined);
    return Response.json({ ok: true });
  }
  async function sendKeys(peerId: string, requestedUid?: string): Promise<void> {
    if (!localAgreed(peerId) || !peerAgreed(peerId)) return;
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online || !info.encrypted) return;
    const secret = peerSecret(peerId);
    if (!secret) return;
    const list = await listCredentials();
    if (!list) return;
    const all: Array<Record<string, unknown>> = [];
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || !isLiveAccount(item) || item.localOnly || !originAllowed(item)) continue;
      if (requestedUid && parsed.uid !== requestedUid) continue;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID) continue;
      const uinfo = uidInfo.get(parsed.uid);
      if (!uinfo || !uinfo.shareable || uinfo.integrationID !== meta.integrationID) continue;
      const cred = uinfo.credentials.find((c) => c.active) ?? uinfo.credentials[0];
      const value = cred ? keyCredentialValue(cred) : null;
      if (!value || accountUid(meta.integrationID, value.key) !== parsed.uid) continue;
      all.push({
        itemID: id, integrationID: meta.integrationID, value,
        fingerprint: fingerprint(secret, meta.integrationID, value.key),
        ...(requestedUid ? { requested: true } : {}),
      });
    }
    const enc = new TextEncoder();
    const chunks: Array<Array<Record<string, unknown>>> = [];
    let cur: Array<Record<string, unknown>> = [];
    let bytes = 0;
    for (const entry of all) {
      const size = enc.encode(JSON.stringify(entry)).length;
      if (cur.length > 0 && bytes + size > KEY_BATCH_BYTES) { chunks.push(cur); cur = []; bytes = 0; }
      cur.push(entry);
      bytes += size;
    }
    if (cur.length > 0) chunks.push(cur);
    let retry = false;
    for (const keys of chunks.length > 0 ? chunks : [[]]) {
      let res: Response;
      try {
        res = await deps.peerRequest(peerId, "POST", "/api/webui/shared-accounts/peer/keys", JSON.stringify({ v: 1, keys, signins: local.localSignins }));
      } catch { scheduleKeyExchange(peerId, 1500); return; }
      if (!res.ok) {
        await res.text().catch(() => undefined);
        if (res.status >= 500) scheduleKeyExchange(peerId, 1500);
        return;
      }
      try {
        const body = (await res.json()) as unknown;
        if (isObject(body) && body.retry === true) retry = true;
        if (isObject(body) && Array.isArray(body.signins)) {
          const listSignins = normalizeSignins(body.signins);
          const prev = getOwn(local.peerSignins, peerId);
          if (!prev || !sameSignins(prev.list, listSignins)) {
            local.peerSignins[peerId] = { at: Date.now(), list: listSignins };
            writeLocal();
            emitChanged();
          }
        }
      } catch { /* response body optional */ }
    }
    if (retry) scheduleKeyExchange(peerId, 1500);
  }
  async function receiveKeys(senderId: string, body: unknown): Promise<Response> {
    if (!isObject(body) || body.v !== 1) return Response.json({ error: "invalid body" }, { status: 400 });
    if (!localAgreed(senderId) || !peerAgreed(senderId)) return Response.json({ error: "consent required" }, { status: 409 });
    const secret = peerSecret(senderId);
    if (!secret) return Response.json({ error: "unknown peer" }, { status: 403 });
    if (Array.isArray(body.signins)) {
      const list = normalizeSignins(body.signins);
      const prev = getOwn(local.peerSignins, senderId);
      if (!prev || !sameSignins(prev.list, list)) {
        local.peerSignins[senderId] = { at: Date.now(), list };
        writeLocal();
        emitChanged();
      }
    }
    let list = await listCredentials();
    if (!list) return Response.json({ ok: true, received: [], retry: true, signins: local.localSignins });
    const received: string[] = [];
    let retry = false;
    const keys = Array.isArray(body.keys) ? body.keys : [];
    const openForSender = openKeyRequests.get(senderId);
    for (const entry of keys) {
      if (!isObject(entry)) continue;
      const itemID = typeof entry.itemID === "string" ? entry.itemID : "";
      const parsed = parseAccountItemId(itemID);
      if (!parsed) continue;
      const item = shared.getItem(itemID);
      if (!item || isNeverHereMarker(item)) continue;
      const isTomb = item.deleted;
      if (!isTomb && !originAllowed(item)) continue;
      const open = entry.requested === true && !!openForSender?.has(parsed.uid);
      if (!isTomb && item.localOnly && !open) continue;
      if (isTomb && !open) continue;
      const meta = isTomb ? backupMeta(item) : normalizeMeta(item.value);
      if (!meta || !meta.integrationID || meta.integrationID !== entry.integrationID) continue;
      const value = isObject(entry.value) ? entry.value : null;
      if (!value || !isShareableKeyValue(value) || value.key.length > MAX_KEY_CHARS) continue;
      if (!isShareableKeyString(value.key)) continue;
      if (accountUid(meta.integrationID, value.key) !== parsed.uid) continue;
      if (!validFingerprint(entry.fingerprint)) continue;
      if (fingerprint(secret, meta.integrationID, value.key).toLowerCase() !== entry.fingerprint.toLowerCase()) continue;
      const removedHere = !isTomb && item.localOnly && typeof local.removed[parsed.uid] === "number";
      const existing = uidInfo.get(parsed.uid);
      if (existing) {
        if (open && (isTomb || removedHere)) {
          restoreStored(parsed.uid, meta.integrationID, meta.label, existing.key, meta.createdAt, isTomb ? item.rev : undefined, existing.shareable);
          openForSender?.delete(parsed.uid);
        }
        received.push(parsed.uid);
        continue;
      }
      const created = await createEngineCred(meta, value);
      if (!created) { retry = true; continue; }
      list.push(created);
      rememberCredentials(list);
      if (open && (isTomb || removedHere)) {
        restoreStored(parsed.uid, meta.integrationID, meta.label, String(value.key), meta.createdAt, isTomb ? item.rev : undefined, isShareableKeyString(String(value.key)));
      }
      if (open) openForSender?.delete(parsed.uid);
      received.push(parsed.uid);
    }
    if (received.length > 0) {
      const ok = await reconcileEngine("shared");
      if (ok) { initialized = true; await applySwitches(); }
      emitChanged();
    }
    return Response.json({ ok: true, received, ...(retry ? { retry: true } : {}), signins: local.localSignins });
  }
  async function handlePeerKeyRequest(senderId: string, body: unknown): Promise<Response> {
    if (!localAgreed(senderId) || !peerAgreed(senderId)) return Response.json({ error: "consent required" }, { status: 409 });
    const uid = isObject(body) ? safeUid(body.uid) : null;
    if (!uid) return Response.json({ error: "uid required" }, { status: 400 });
    const list = await listCredentials();
    if (!list) return Response.json({ error: "engine unavailable" }, { status: 503 });
    const info = uidInfo.get(uid);
    const item = shared.getItem(accountItemId(uid));
    if (!info || !info.shareable || !item || !isLiveAccount(item) || item.localOnly || !originAllowed(item)) {
      return Response.json({ error: "that key is not on this machine" }, { status: 404 });
    }
    // Async: the requester waits in its own work queue for this reply.
    void sendKeys(senderId, uid).catch(() => undefined);
    return Response.json({ ok: true, uid });
  }
  async function requestPeerKey(uid: string, peerId: string): Promise<Response> {
    if (!bothAgreed(peerId)) return Response.json({ error: "accounts are not shared with that machine" }, { status: 409 });
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return Response.json({ error: "unknown machine" }, { status: 404 });
    if (!info.online) return Response.json({ error: "machine unavailable" }, { status: 503 });
    if (!info.encrypted) return Response.json({ error: "encrypted link required" }, { status: 403 });
    const open = openKeyRequests.get(peerId) ?? new Set<string>();
    openKeyRequests.set(peerId, open);
    open.add(uid);
    let res: Response;
    try {
      res = await deps.peerRequest(peerId, "POST", "/api/webui/shared-accounts/peer/request-keys", JSON.stringify({ v: 1, uid }));
    } catch { open.delete(uid); return Response.json({ error: "machine unavailable" }, { status: 503 }); }
    const text = await res.text().catch(() => "");
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!res.ok) {
      open.delete(uid);
      const error = isObject(parsed) && typeof parsed.error === "string" ? parsed.error : res.status === 404 ? "that key is not on this machine" : "machine unavailable";
      return Response.json({ error }, { status: res.status });
    }
    emitChanged();
    return Response.json({ ok: true, uid, requested: peerId });
  }
  async function requestMissingKeys(peerId?: string): Promise<void> {
    const peers = peerId ? [peerId] : deps.listDirectPeers().map((p) => p.id);
    for (const pid of peers) {
      if (!bothAgreed(pid)) continue;
      const link = deps.getPeerLinkInfo(pid);
      if (!link.known || !link.online || !link.encrypted) continue;
      let st = missingRequests.get(pid);
      if (!st) { st = { inFlight: false, asked: new Set(), dirty: false }; missingRequests.set(pid, st); }
      if (st.inFlight) { st.dirty = true; continue; }
      st.inFlight = true;
      try {
        do {
          st.dirty = false;
          const list = await listCredentials();
          if (!list) break;
          const pendingUids = new Set(local.pendingDeletes.map((p) => p.uid));
          const missing: string[] = [];
          for (const [uid, entry] of liveAccounts()) {
            if (uidInfo.has(uid) || entry.item.localOnly || typeof local.removed[uid] === "number" || pendingUids.has(uid) || st.asked.has(uid)) continue;
            missing.push(uid);
          }
          for (const uid of missing) {
            if (st.asked.has(uid) || !bothAgreed(pid)) continue;
            st.asked.add(uid);
            try {
              const res = await deps.peerRequest(pid, "POST", "/api/webui/shared-accounts/peer/request-keys", JSON.stringify({ v: 1, uid }));
              await res.text().catch(() => undefined);
            } catch { st.asked.delete(uid); }
          }
        } while (st.dirty);
      } finally { st.inFlight = false; }
    }
  }

  // ---- engine / shared change hooks -----------------------------------------
  async function handleEngineSwitch(integrationID: string, credentialID: string | null): Promise<void> {
    if (credentialID) {
      const idx = openActivations.findIndex((e) => e.credentialID === credentialID && (!e.integrationID || e.integrationID === integrationID));
      if (idx >= 0) {
        openActivations.splice(idx, 1);
        lastActiveCred.set(integrationID, credentialID);
        return;
      }
      // Every other switched event is the person's: the named credential wins
      // even if applySwitches has meanwhile put the old one back.
      await adoptActiveCredential(integrationID, credentialID);
      return;
    }
    const list = await listCredentials();
    if (!list) return;
    const activeCred = list.find((c) => c.integrationID === integrationID && c.active);
    if (!activeCred) return;
    await adoptActiveCredential(integrationID, activeCred.id);
  }
  function onEngineReconnect(): void {
    openActivations.length = 0;
  }
  function onEngineEvent(event: { type?: unknown; data?: unknown }): void {
    const type = typeof event.type === "string" ? event.type : "";
    if (type !== "credential.switched" && type !== "credential.updated" && type !== "integration.updated") return;
    if (!hasPeers()) return; // no paired machines: read the engine only when Settings asks
    if (type === "credential.switched") {
      const data = isObject(event.data) ? event.data : {};
      const integrationID = safeAccountId(data.integrationID);
      if (!integrationID) return;
      const credentialID = typeof data.credentialID === "string" && data.credentialID ? data.credentialID : null;
      void enqueueWork(() => handleEngineSwitch(integrationID, credentialID)).catch(() => undefined);
      return;
    }
    void enqueueWork(async () => {
      if (await reconcileEngine("engine")) initialized = true;
      await applySwitches();
      emitChanged();
    }).catch(() => undefined);
  }
  function onSharedChange(detail: { keys: string[]; peerId?: string; review?: boolean }): void {
    if (internalMutation > 0 || !hasPeers()) return;
    const accountKey = detail.keys.some((id) => isAccountItemId(id));
    const liveAccountArrived = detail.keys.some((id) => {
      const p = parseAccountItemId(id);
      return !!p && isLiveAccount(shared.getItem(id));
    });
    if (accountKey || detail.review || detail.keys.length === 0) {
      void enqueueWork(async () => {
        await syncFromShared();
        if (liveAccountArrived) await requestMissingKeys(detail.peerId);
      }).catch(() => undefined);
    }
    if (accountKey || detail.review || detail.peerId) scheduleKeyExchange(detail.peerId);
  }
  function onPeerLink(peerId: string): void {
    syncPeerPresence();
    missingRequests.delete(peerId);
    if (localAgreed(peerId)) void announceAgree(peerId).catch(() => undefined);
    if (bothAgreed(peerId)) scheduleKeyExchange(peerId);
    if (hasPeers()) {
      void requestRefresh("init");
      void enqueueWork(async () => { await syncFromShared(); await requestMissingKeys(peerId); }).catch(() => undefined);
    }
  }
  function onPeerClose(_peerId: string): void { emitChanged(); }
  function onPeerRemoved(peerId: string): void {
    missingRequests.delete(peerId);
    openKeyRequests.delete(peerId);
    let changed = false;
    for (const map of [local.peerSignins, local.accountsAgreed, local.peerAgreed] as Array<Record<string, unknown>>) {
      if (hasOwn(map, peerId)) { delete map[peerId]; changed = true; }
    }
    if (changed) { writeLocal(); emitChanged(); }
    syncPeerPresence();
  }
  function requestRefresh(mode: "init" | "engine" | "shared" | "snapshot" | "peer" | "route"): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    if (mode === "init" && !hasPeers()) return Promise.resolve();
    lastRefreshStartedAt = Date.now();
    const run = enqueueWork(async () => {
      const ok = await reconcileEngine(mode === "shared" ? "shared" : mode === "engine" || mode === "route" ? "engine" : "init");
      if (ok) {
        initialized = true;
        if (retryRefreshTimer) { clearTimeout(retryRefreshTimer); retryRefreshTimer = null; }
        await applySwitches();
      } else {
        initialized = false;
        if (hasPeers() && !retryRefreshTimer) {
          retryRefreshTimer = setTimeout(() => { retryRefreshTimer = null; void requestRefresh("init").catch(() => undefined); }, 1500);
          retryRefreshTimer.unref?.();
        }
      }
    }).catch(() => { initialized = false; });
    const tracked = run.then(() => {
      if (refreshInFlight === tracked) refreshInFlight = null;
      emitChanged();
    });
    refreshInFlight = tracked;
    return tracked;
  }
  function maybeRefreshFromSnapshot(): Promise<void> | null {
    if (!hasPeers()) return null;
    if (refreshInFlight) return refreshInFlight;
    if (Date.now() - lastRefreshStartedAt < SNAPSHOT_REFRESH_MIN_MS) return null;
    return requestRefresh("engine");
  }
  function initialize(): void {
    if (!hasPeers()) return; // no engine requests at boot without paired machines
    void requestRefresh("init");
  }

  async function removeHere(uid: string): Promise<Response> {
    const item = shared.getItem(accountItemId(uid));
    if (!item || !isLiveAccount(item)) return Response.json({ error: "unknown account" }, { status: 404 });
    const meta = normalizeMeta(item.value);
    const ids = new Set(heldCredIdsForUid(uid));
    await listCredentials();
    const info = uidInfo.get(uid);
    if (info) for (const c of info.credentials) ids.add(c.id);
    addPendingDelete(uid, [...ids], meta?.integrationID);
    markRemoved(uid);
    writeLocal();
    storeSetLocalOnly(accountItemId(uid), true);
    const ok = await reconcileEngine("shared");
    if (ok) initialized = true;
    emitChanged();
    return Response.json({ ok: true });
  }
  async function removeEverywhere(uid: string, meta: AccountMetaValue): Promise<Response> {
    const ids = new Set(heldCredIdsForUid(uid));
    await listCredentials();
    const info = uidInfo.get(uid);
    if (info) for (const c of info.credentials) ids.add(c.id);
    addPendingDelete(uid, [...ids], meta.integrationID);
    markRemoved(uid);
    writeLocal();
    const activeId = activeItemId(meta.integrationID);
    const sw = shared.getItem(activeId);
    if (sw && !sw.deleted && normalizeActive(sw.value)?.account === uid) storeDelete(activeId);
    storeDelete(accountItemId(uid), { localOnly: false }); // remove everywhere is always a shared tombstone
    const ok = await reconcileEngine("shared");
    if (ok) initialized = true;
    emitChanged();
    return Response.json({ ok: true });
  }
  async function restoreAccount(uid: string, labelOverride?: string | null): Promise<boolean> {
    const item = shared.getItem(accountItemId(uid));
    if (!item) return false;
    const isTomb = item.deleted && !isNeverHereMarker(item);
    const removedHere = isLiveAccount(item) && item.localOnly && hasOwn(local.removed, uid);
    if (!isTomb && !removedHere) return false;
    const list = await listCredentials();
    if (!list) return false;
    const info = uidInfo.get(uid);
    if (!info) return false;
    const prev = isTomb ? backupMeta(item) : normalizeMeta(item.value);
    const label = (labelOverride || info.credentials[0]?.label.trim() || prev?.label || `${info.integrationID} key`).slice(0, MAX_LABEL);
    restoreStored(uid, info.integrationID, label, info.key, prev?.createdAt ?? Date.now(), isTomb ? item.rev : undefined, info.shareable);
    if (await reconcileEngine("shared")) initialized = true;
    scheduleKeyExchange();
    emitChanged();
    return true;
  }
  async function deleteHere(uid: string): Promise<Response> {
    const ids = new Set(heldCredIdsForUid(uid));
    await listCredentials();
    const info = uidInfo.get(uid);
    if (info) for (const c of info.credentials) ids.add(c.id);
    if (ids.size > 0) { addPendingDelete(uid, [...ids]); writeLocal(); }
    const ok = await reconcileEngine("shared");
    if (ok) initialized = true;
    emitChanged();
    return Response.json({ ok: true });
  }

  const routes = createAccountsRoutes({
    deps, shared, selfId, local,
    isChecking: () => !!refreshInFlight,
    isEngineReady: () => initialized,
    setEngineReady: (v) => { initialized = v; },
    maybeRefreshFromSnapshot, originAllowed, originName,
    peerConsent: (peerId) => ({ local: localAgreed(peerId), peer: peerAgreed(peerId) }),
    listCredentials, syncActiveBaseline, enqueueWork, reconcileEngine, applySwitches,
    scheduleKeyExchange, emitChanged, writeLocal,
    storePut, storeDelete, storeSetLocalOnly, addPendingDelete, markRemoved,
    deleteEngineCred, activateEngineCred, patchEngineLabel,
    addApplying: (delta) => { applyingRemote += delta; },
    scrubSecrets, receiveKeys, handlePeerAgree, agreeRoute,
    handlePeerKeyRequest, requestPeerKey, activateUid,
    removeHere, removeEverywhere, restoreAccount, deleteHere,
    getUidInfo: (uid) => uidInfo.get(uid),
    hasKeyForUid: (uid) => cacheLoaded && uidInfo.has(uid),
    cacheLoaded: () => cacheLoaded,
    getActiveUid: (integrationID) => activeUidByIntegration.get(integrationID) ?? null,
  });
  const { handleRequest } = routes;
  return { handleRequest, onPeerLink, onPeerClose, onPeerRemoved, onEngineEvent, onEngineReconnect, onSharedChange, initialize, allowSharedAccountItemsFrom };
}
async function readJsonLimitedSafe(req: Request, limit: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  try {
    const text = await req.text();
    if (text.length > limit) return { ok: false, response: Response.json({ error: "request body too large" }, { status: 413 }) };
    return !text.trim() ? { ok: true, value: {} } : { ok: true, value: JSON.parse(text) as unknown };
  } catch { return { ok: false, response: Response.json({ error: "invalid JSON body" }, { status: 400 }) }; }
}
