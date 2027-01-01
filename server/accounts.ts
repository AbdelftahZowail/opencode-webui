/**
 * Shared key accounts + active-account switching on top of the shared store.
 *
 * The shared-settings store owns account metadata (`account.<uid>`), active
 * switches (`accountactive.<integrationID>`), only-this-machine, tombstones,
 * backups, review, offline return and third-machine propagation. This module
 * keeps only what is special to keys: per-pairing HMAC verification at key
 * transfer time, per-peer account consent, sending keys over an encrypted
 * link, writing them into the engine, pending deletions, local key-merge
 * validation, key rotation, noticing engine switches, missing-key state and
 * reporting missing sign-ins.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { PeerIdentity } from "./machines/index";
import type { SharedSettingsManager } from "./sharedSettings/sync";
import type { SharedItem } from "./sharedSettings/store";
import { readJsonLimited } from "./sharedSettings/routes";
import { createAccountsRoutes } from "./accountsRoutes";
import { MAX_SHARED_PEER_BODY_BYTES, isNeverHereMarker } from "./sharedSettings/contract";
import {
  accountItemId,
  accountMetaWithoutHint,
  activeItemId,
  compareAccountWinner,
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
  type AccountActiveValue,
  type AccountBinding,
  type AccountMetaValue,
  type AccountSwitchNotice,
  type AccountsLocal,
  type SigninInfo,
} from "./accountsContract";
export type { SigninInfo } from "./accountsContract";
export const ACCOUNTS_MAX_PEERS = 64;
export const ACCOUNTS_MAX_SIGNINS = 128;
export const ACCOUNTS_MAX_PEER_BODY_BYTES = MAX_SHARED_PEER_BODY_BYTES;
const MAX_LABEL = 120;
const MAX_KEYS = 256;
const MAX_KEY_CHARS = 16384;
const MAX_WARNINGS = 8;
const MAX_NOTICES = 8;
const MAX_PENDING_DELETES = 256;
const MAX_RETIRED_CREDS = 512;
const MAX_MERGED_ALIASES = 512;
const MAX_ACCOUNT_TOMBSTONES = 512;
const LOCAL_CACHE_KEY = "accounts";
const SNAPSHOT_REFRESH_MIN_MS = 250;
interface EngineCredential {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: { type: string; key?: string; metadata?: unknown; configuration?: unknown; [k: string]: unknown };
}
interface EngineIntegration { id: string; name?: string; methods?: Array<{ type?: string }>; connections?: Array<{ type?: string; method?: string }> }
export interface AccountsDirectPeer { id: string; name: string; online: boolean; encrypted: boolean }
export interface AccountsDeps {
  selfId: () => string;
  listDirectPeers: () => AccountsDirectPeer[];
  getPeerLinkInfo: (peerId: string) => { known: boolean; online: boolean; encrypted: boolean; name: string };
  getPeerSecret: (peerId: string) => string | null;
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
  engineRequest: (path: string, init?: RequestInit) => Promise<Response>;
  emitEvent: (event: { type: string; data?: unknown }) => void;
  shared: SharedSettingsManager;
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
  onSharedChange: (detail: { keys: string[]; peerId?: string; review?: boolean }) => void;
  initialize: () => void;
  allowSharedAccountItemsFrom: (peerId: string) => boolean;
}
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const hasOwn = <T,>(map: Record<string, T>, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);
const getOwn = <T,>(map: Record<string, T>, key: string): T | undefined => (hasOwn(map, key) ? map[key] : undefined);
const fingerprint = (secret: string, integrationID: string, key: string): string =>
  createHmac("sha256", secret).update(integrationID).update("\0").update(key).digest("hex");
const validFingerprint = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
const normalizeSignins = (raw: unknown): SigninInfo[] => normalizeSigninList(raw, ACCOUNTS_MAX_SIGNINS);
const secretDigest = (secret: string): string => createHash("sha256").update(secret).digest("hex").slice(0, 32);
function sameSignins(a: SigninInfo[], b: SigninInfo[]): boolean {
  return a.length === b.length && a.every((x, i) => x.integrationID === b[i]?.integrationID && x.signedIn === b[i]?.signedIn && x.name === b[i]?.name);
}
export function scrubSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) out = out.split(secret).join("[redacted]");
  }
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
  const suppressedSwitchCreds = new Map<string, ReturnType<typeof setTimeout>>();
  const keyExchangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let lastActive: Record<string, string | null> = {};
  let local: AccountsLocal = normalizeAccountsLocal(shared.getLocal<unknown>(LOCAL_CACHE_KEY), ACCOUNTS_MAX_PEERS, ACCOUNTS_MAX_SIGNINS);
  // Latest engine credential view for key comparison / missing-key state.
  // Keys stay in memory only; nothing here is persisted.
  const knownCreds = new Map<string, { integrationID: string; key: string }>();
  let lastCredentialIds: Set<string> | null = null;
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
  function rememberCredentials(creds: EngineCredential[]): void {
    knownCreds.clear();
    const ids = new Set<string>();
    for (const c of creds) {
      ids.add(c.id);
      if (isShareableKeyValue(c.value) && typeof c.value.key === "string" && c.value.key) {
        knownCreds.set(c.id, { integrationID: c.integrationID, key: c.value.key });
      }
    }
    lastCredentialIds = ids;
  }
  function credentialKnownMissing(credId: string): boolean {
    return lastCredentialIds !== null && !lastCredentialIds.has(credId);
  }
  function emitChanged(): void { deps.emitEvent({ type: "webui.accounts.changed", data: {} }); }
  function enqueueWork<T>(fn: () => Promise<T>): Promise<T> {
    const run = workChain.then(fn, fn);
    workChain = run.then(() => undefined, () => undefined);
    return run;
  }
  function storePut(id: string, value: unknown, opts?: { localOnly?: boolean }): SharedItem {
    internalMutation++;
    try { return shared.putItem(id, value, opts); } finally { internalMutation--; }
  }
  function storeDelete(id: string, opts?: { localOnly?: boolean }): SharedItem {
    internalMutation++;
    try { return shared.deleteItem(id, opts); } finally { internalMutation--; }
  }
  function storeSetLocalOnly(id: string, localOnly: boolean): SharedItem {
    internalMutation++;
    try { return shared.setLocalOnly(id, localOnly); } finally { internalMutation--; }
  }
  function storeDrop(id: string): boolean {
    internalMutation++;
    try { return shared.dropItem(id); } finally { internalMutation--; }
  }
  function isApplyingRemote(): boolean { return applyingRemote > 0; }
  function peerSecret(peerId: string): string | null {
    const secret = deps.getPeerSecret(peerId);
    return typeof secret === "string" && secret.length > 0 ? secret : null;
  }
  function peerDigest(peerId: string): string {
    const secret = peerSecret(peerId);
    return secret ? secretDigest(secret) : "";
  }
  const localAgreed = (peerId: string): boolean => {
    const d = peerDigest(peerId);
    return !!d && local.accountsAgreed[peerId] === d;
  };
  const peerAgreed = (peerId: string): boolean => {
    const d = peerDigest(peerId);
    return !!d && local.peerAgreed[peerId] === d;
  };
  const bothAgreed = (peerId: string): boolean => localAgreed(peerId) && peerAgreed(peerId);
  function allowSharedAccountItemsFrom(peerId: string): boolean { return bothAgreed(peerId); }
  function originAllowed(item: SharedItem): boolean {
    const origin = item.origin;
    return !origin || origin === selfId() || bothAgreed(origin);
  }
  function suppressSwitchOnce(credId: string | null): void {
    if (!credId) return;
    const prev = suppressedSwitchCreds.get(credId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => suppressedSwitchCreds.delete(credId), 10_000);
    timer.unref?.();
    suppressedSwitchCreds.set(credId, timer);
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
    return {
      type: "key", key: cred.value.key,
      ...(cred.value.metadata !== undefined ? { metadata: cred.value.metadata } : {}),
      ...(cred.value.configuration !== undefined ? { configuration: cred.value.configuration } : {}),
    };
  }
  function collectSignins(integrations: EngineIntegration[], creds: EngineCredential[]): SigninInfo[] {
    const out: SigninInfo[] = [];
    for (const integ of integrations) {
      if (!(integ.methods ?? []).some((m) => m.type === "oauth" || m.type === "command" || m.type === "external")) continue;
      out.push({ integrationID: integ.id, name: integ.name || integ.id, signedIn: creds.some((c) => c.integrationID === integ.id && !isShareableKeyValue(c.value)) });
    }
    return out;
  }
  function activeMap(creds: EngineCredential[]): Record<string, string | null> {
    const active: Record<string, string | null> = {};
    for (const c of creds) if (!(c.integrationID in active)) active[c.integrationID] = null;
    for (const c of creds) if (c.active) active[c.integrationID] = c.id;
    return active;
  }
  function bindingByCredential(credId: string): { uid: string; binding: AccountBinding } | null {
    for (const [uid, binding] of Object.entries(local.bindings)) if (binding.credentialID === credId) return { uid, binding };
    return null;
  }
  function metaFromCred(cred: EngineCredential): AccountMetaValue | null {
    const key = typeof cred.value.key === "string" ? cred.value.key : "";
    if (!key) return null;
    return {
      integrationID: cred.integrationID,
      label: (cred.label.trim() || `${cred.integrationID} key`).slice(0, MAX_LABEL),
      suffix: keySuffix(key), createdAt: 0, keyRev: 1,
    };
  }
  async function patchEngineLabel(credId: string, label: string): Promise<boolean> {
    const res = await engineJson(`/api/credential/${encodeURIComponent(credId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ label }),
    });
    return res.ok;
  }
  async function patchLabelSilent(credId: string, label: string): Promise<void> {
    applyingRemote++;
    try { await patchEngineLabel(credId, label); } finally { applyingRemote--; }
  }
  async function deleteEngineCred(credId: string): Promise<boolean> {
    applyingRemote++;
    try { const r = await engineJson(`/api/credential/${encodeURIComponent(credId)}`, { method: "DELETE" }); return r.ok || r.status === 404; }
    finally { applyingRemote--; }
  }
  async function activateEngineCred(credId: string): Promise<boolean> {
    applyingRemote++;
    try { const res = await engineJson(`/api/credential/${encodeURIComponent(credId)}/activate`, { method: "POST" }); return res.ok || res.status === 204; }
    finally { applyingRemote--; }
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
    return { id: created.body.data.id, integrationID: meta.integrationID, label, active: false, value: { type: "key", key: value.key as string } };
  }
  function addPendingDelete(uid: string, binding: AccountBinding): boolean {
    if (local.pendingDeletes.some((p) => p.credentialID === binding.credentialID)) return false;
    if (local.pendingDeletes.length >= MAX_PENDING_DELETES) {
      addWarning(`Pending account deletions are full (${MAX_PENDING_DELETES}); the oldest entry was kept only until the engine confirms.`);
      local.pendingDeletes = local.pendingDeletes.slice(-(MAX_PENDING_DELETES - 1));
    }
    local.pendingDeletes.push({ credentialID: binding.credentialID, uid, integrationID: binding.integrationID, at: Date.now() });
    return true;
  }
  // ---- shared items: local validated merges, views, aliases ------------------
  function rawAccounts(): Map<string, { item: SharedItem; meta: AccountMetaValue }> {
    const out = new Map<string, { item: SharedItem; meta: AccountMetaValue }>();
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID) continue;
      out.set(parsed.uid, { item, meta });
    }
    return out;
  }
  function resolveUid(aliases: Map<string, string>, uid: string): string {
    let cur = uid;
    for (let i = 0; i < 8; i++) {
      const next = aliases.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  }
  /** True only while this machine holds both keys and they are equal. */
  function bindingsHaveEqualKeys(aUid: string, bUid: string): boolean {
    const ab = getOwn(local.bindings, aUid);
    const bb = getOwn(local.bindings, bUid);
    if (!ab || !bb || ab.integrationID !== bb.integrationID) return false;
    if (ab.credentialID === bb.credentialID) return true;
    const ak = knownCreds.get(ab.credentialID);
    const bk = knownCreds.get(bb.credentialID);
    return !!ak && !!bk && ak.integrationID === bk.integrationID && ak.key === bk.key;
  }
  /**
   * Merge notes (local validated merges or a mergedInto hint on an account
   * item) are HINTS. An alias counts only when the winner is a live account
   * here and both bound keys are equal here; otherwise it is ignored entirely.
   */
  function mergeAliases(): Map<string, string> {
    const out = new Map<string, string>();
    const records = rawAccounts();
    const candidates = new Map<string, string>();
    for (const [uid, rec] of records) {
      const hint = rec.meta.mergedInto;
      if (hint && hint !== uid) candidates.set(uid, hint);
    }
    for (const [loser, winner] of Object.entries(local.merged)) {
      if (loser !== winner) candidates.set(loser, winner);
    }
    for (const [loser, winner] of candidates) {
      if (loser === winner) continue;
      const lrec = records.get(loser);
      const wrec = records.get(winner);
      if (!lrec || !wrec) continue;
      const lb = getOwn(local.bindings, loser);
      const wb = getOwn(local.bindings, winner);
      if (!lb || !wb) continue;
      if (lrec.meta.integrationID !== lb.integrationID || wrec.meta.integrationID !== wb.integrationID) continue;
      if (!bindingsHaveEqualKeys(loser, winner)) continue;
      const winnerUid =
        compareAccountWinner(loser, lrec.meta, winner, wrec.meta, lrec.item.localOnly, wrec.item.localOnly) <= 0
          ? loser
          : winner;
      if (winnerUid !== winner) continue;
      out.set(loser, winner);
    }
    return out;
  }
  function liveAccounts(aliases = mergeAliases()): Map<string, { item: SharedItem; meta: AccountMetaValue }> {
    const out = new Map<string, { item: SharedItem; meta: AccountMetaValue }>();
    for (const [uid, rec] of rawAccounts()) {
      if (resolveUid(aliases, uid) !== uid) continue;
      out.set(uid, rec);
    }
    return out;
  }
  function originName(id: string): string {
    if (id === selfId()) return "this machine";
    const peer = shared.getPeer(id);
    if (peer?.name) return peer.name;
    const direct = deps.listDirectPeers().find((p) => p.id === id);
    if (direct?.name) return direct.name;
    return id.length > 14 ? `${id.slice(0, 12)}…` : id;
  }
  function updateActiveLabels(uid: string, meta: AccountMetaValue): void {
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
      const val = normalizeActive(item.value);
      if (val?.account !== uid) continue;
      if (val.label === meta.label && (val.suffix ?? null) === (meta.suffix ?? null)) continue;
      storePut(id, { account: uid, label: meta.label, suffix: meta.suffix ?? null });
    }
  }
  function redirectActiveSwitches(loserUid: string, winnerUid: string, winnerMeta: AccountMetaValue): boolean {
    let changed = false;
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
      const val = normalizeActive(item.value);
      if (val?.account !== loserUid) continue;
      storePut(id, { account: winnerUid, label: winnerMeta.label, suffix: winnerMeta.suffix ?? null });
      changed = true;
    }
    return changed;
  }
  function syncMergedLoserMeta(loserUid: string, winnerMeta: AccountMetaValue): boolean {
    const item = shared.getItem(accountItemId(loserUid));
    if (!item || item.deleted || item.localOnly || isNeverHereMarker(item)) return false;
    const lm = normalizeMeta(item.value);
    if (!lm || !lm.integrationID) return false;
    if ((lm.suffix ?? "") === (winnerMeta.suffix ?? "") && lm.keyRev === winnerMeta.keyRev) return false;
    storePut(accountItemId(loserUid), {
      ...accountMetaWithoutHint(lm),
      suffix: winnerMeta.suffix,
      keyRev: winnerMeta.keyRev,
    });
    return true;
  }
  function syncAllMergedLoserMeta(): boolean {
    let changed = false;
    for (const [loser, winner] of Object.entries(local.merged)) {
      const witem = shared.getItem(accountItemId(winner));
      if (!witem || witem.deleted || isNeverHereMarker(witem)) continue;
      const wm = normalizeMeta(witem.value);
      if (wm && wm.integrationID && syncMergedLoserMeta(loser, wm)) changed = true;
    }
    return changed;
  }
  function rememberRetiredCred(credId: string, loserUid: string): boolean {
    if (hasOwn(local.retiredCreds, credId) && local.retiredCreds[credId] === loserUid) return false;
    if (!hasOwn(local.retiredCreds, credId) && Object.keys(local.retiredCreds).length >= MAX_RETIRED_CREDS) {
      addWarning(`Retired account keys reached the cap (${MAX_RETIRED_CREDS}); oldest entries are pruned as the engine drops them.`);
      const oldest = Object.keys(local.retiredCreds).slice(0, Math.max(1, Object.keys(local.retiredCreds).length - MAX_RETIRED_CREDS + 1));
      for (const id of oldest) delete local.retiredCreds[id];
    }
    local.retiredCreds[credId] = loserUid;
    return true;
  }
  function setMergedAlias(loserUid: string, winnerUid: string): boolean {
    if (local.merged[loserUid] === winnerUid) return false;
    if (!hasOwn(local.merged, loserUid) && Object.keys(local.merged).length >= MAX_MERGED_ALIASES) {
      addWarning(`Merged account notes reached the cap (${MAX_MERGED_ALIASES}); the oldest note was dropped.`);
      const oldest = Object.keys(local.merged).slice(0, Math.max(1, Object.keys(local.merged).length - MAX_MERGED_ALIASES + 1));
      for (const id of oldest) delete local.merged[id];
    }
    local.merged[loserUid] = winnerUid;
    return true;
  }
  /** Rebind a hidden loser's binding to the winner credential (merge never deletes a credential). */
  function consolidateMergedBinding(loserUid: string, winnerUid: string, winnerMeta: AccountMetaValue): boolean {
    let changed = false;
    if (setMergedAlias(loserUid, winnerUid)) changed = true;
    const lb = getOwn(local.bindings, loserUid);
    const wb = getOwn(local.bindings, winnerUid);
    if (lb && wb && lb.credentialID !== wb.credentialID) {
      if (rememberRetiredCred(lb.credentialID, loserUid)) changed = true;
      local.bindings[loserUid] = {
        credentialID: wb.credentialID,
        integrationID: wb.integrationID,
        keyRev: Math.max(1, wb.keyRev, winnerMeta.keyRev),
      };
      changed = true;
    } else if (lb && wb && (lb.integrationID !== wb.integrationID || lb.keyRev !== Math.max(lb.keyRev, wb.keyRev))) {
      local.bindings[loserUid] = {
        credentialID: wb.credentialID,
        integrationID: wb.integrationID,
        keyRev: Math.max(lb.keyRev, wb.keyRev),
      };
      changed = true;
    }
    if (redirectActiveSwitches(loserUid, winnerUid, winnerMeta)) changed = true;
    return changed;
  }
  /** Apply validated aliases; returns visible live map and whether local/shared state changed. */
  function applyValidatedMerges(aliases: Map<string, string>): {
    live: Map<string, { item: SharedItem; meta: AccountMetaValue }>;
    localChanged: boolean;
    sharedChanged: boolean;
  } {
    let localChanged = false;
    let sharedChanged = false;
    const live = liveAccounts(aliases);
    for (const [loser, rawWinner] of aliases) {
      const winner = resolveUid(aliases, rawWinner);
      if (winner === loser) continue;
      const winnerEntry = live.get(winner);
      if (!winnerEntry) continue;
      const lb = getOwn(local.bindings, loser);
      const wb = getOwn(local.bindings, winner);
      if (!lb || !wb) continue;
      if (setMergedAlias(loser, winner)) localChanged = true;
      if (lb.credentialID !== wb.credentialID || lb.integrationID !== wb.integrationID) {
        if (rememberRetiredCred(lb.credentialID, loser)) localChanged = true;
        local.bindings[loser] = {
          credentialID: wb.credentialID,
          integrationID: wb.integrationID,
          keyRev: Math.max(1, wb.keyRev, winnerEntry.meta.keyRev),
        };
        localChanged = true;
      }
      for (const { id, item } of shared.listItems()) {
        const parsed = parseActiveItemId(id);
        if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
        const val = normalizeActive(item.value);
        if (val?.account !== loser) continue;
        storePut(id, { account: winner, label: winnerEntry.meta.label, suffix: winnerEntry.meta.suffix ?? null });
        sharedChanged = true;
      }
    }
    return { live: liveAccounts(mergeAliases()), localChanged, sharedChanged };
  }
  function mergeLocalAccounts(loserUid: string, winnerUid: string, winnerMeta: AccountMetaValue): boolean {
    // Merge marker is local (validated keys); the shared account item stays
    // untouched, so a machine that does not hold both keys never sees a merge.
    return consolidateMergedBinding(loserUid, winnerUid, winnerMeta);
  }
  // ---- reconciliation over the shared store ----------------------------------
  function rebindMergedLosers(winnerUid: string, credentialID: string, integrationID: string, keyRev: number): boolean {
    let changed = false;
    for (const [loser, winner] of Object.entries(local.merged)) {
      if (winner !== winnerUid) continue;
      const lb = getOwn(local.bindings, loser);
      if (!lb) continue;
      if (lb.credentialID !== credentialID && rememberRetiredCred(lb.credentialID, loser)) changed = true;
      if (lb.credentialID !== credentialID || lb.integrationID !== integrationID || lb.keyRev !== keyRev) {
        local.bindings[loser] = { credentialID, integrationID, keyRev };
        changed = true;
      }
    }
    return changed;
  }
  function peerAcknowledged(item: SharedItem, peerId: string): boolean {
    const known = getOwn(item.known, peerId);
    if (!known) return false;
    const cmp = known.rev.n !== item.rev.n ? known.rev.n - item.rev.n : known.rev.by === item.rev.by ? 0 : known.rev.by < item.rev.by ? -1 : 1;
    return cmp >= 0 && known.deleted === item.deleted;
  }
  function tombstoneMayDrop(item: SharedItem): boolean {
    const peers = deps.listDirectPeers();
    if (peers.length === 0) return true;
    if (item.localOnly) return false;
    return peers.every((p) => peerAcknowledged(item, p.id));
  }
  function gcAccountTombstones(): boolean {
    let changed = false;
    const tombstones: Array<{ id: string; item: SharedItem }> = [];
    for (const { id, item } of shared.listItems()) {
      if (!parseAccountItemId(id) && !parseActiveItemId(id)) continue;
      if (item.deleted) tombstones.push({ id, item });
    }
    const dropped = new Set<string>();
    for (const { id, item } of tombstones) {
      if (!tombstoneMayDrop(item)) continue;
      if (storeDrop(id)) { dropped.add(id); changed = true; }
    }
    // Hard cap: visible warning, never a silent stop.
    let remaining = tombstones.filter((t) => !dropped.has(t.id));
    if (remaining.length > MAX_ACCOUNT_TOMBSTONES) {
      const overflow = remaining.length - MAX_ACCOUNT_TOMBSTONES;
      remaining = remaining.sort((a, b) => (a.item.updatedAt ?? 0) - (b.item.updatedAt ?? 0));
      for (const { id } of remaining.slice(0, overflow)) {
        if (storeDrop(id)) dropped.add(id);
      }
      changed = true;
      addWarning(`Account tombstones reached the cap (${MAX_ACCOUNT_TOMBSTONES}); the oldest unacknowledged tombstones were dropped.`);
    }
    if (dropped.size > 0) {
      for (const [loser, winner] of Object.entries(local.merged)) {
        if (dropped.has(accountItemId(loser)) || dropped.has(accountItemId(winner))) delete local.merged[loser];
      }
    }
    return changed;
  }
  async function reconcileEngine(
    mode: "init" | "engine" | "shared",
    switchEvent?: { integrationID: string; credentialID: string | null },
  ): Promise<boolean> {
    let creds = await listCredentials();
    if (!creds) return false;
    const integrations = await listIntegrations();
    let localChanged = false;
    let sharedChanged = false;
    let pendingAdded = false;
    let warnings: string[] = [];
    // 1. Apply merge hints only when both bound keys are equal here.
    let aliases = mergeAliases();
    const applied0 = applyValidatedMerges(aliases);
    if (applied0.localChanged) localChanged = true;
    if (applied0.sharedChanged) sharedChanged = true;
    aliases = mergeAliases();
    let live = liveAccounts(aliases);
    // 2. Explicit account tombstones queue pending deletions BEFORE binding
    // removal. A merged loser follows its winner only when the winner is
    // explicitly removed here; a loser tombstone is ignored as a credential
    // removal whenever another live account (the winner) still uses the key.
    const itemDeleted = (uid: string): boolean => {
      const item = shared.getItem(accountItemId(uid));
      return !!item && item.deleted && !isNeverHereMarker(item);
    };
    const followWinner = new Set<string>();
    for (const [loser, winner] of Object.entries(local.merged)) {
      if (itemDeleted(winner)) followWinner.add(loser);
    }
    const removeSet = new Set<string>();
    for (const uid of Object.keys(local.bindings)) {
      if (itemDeleted(uid) || followWinner.has(uid)) removeSet.add(uid);
    }
    for (const loser of followWinner) removeSet.add(loser);
    for (const uid of removeSet) {
      const binding = getOwn(local.bindings, uid);
      if (!binding) {
        if (local.merged[uid]) { delete local.merged[uid]; localChanged = true; }
        continue;
      }
      const aliased = aliases.has(uid);
      let keptByOther = false;
      // A merged loser whose winner is live and bound with the same key never
      // deletes that shared credential.
      if (aliased) keptByOther = true;
      if (!keptByOther) {
        const mergedWinner = getOwn(local.merged, uid);
        const wb = mergedWinner && !removeSet.has(mergedWinner) ? getOwn(local.bindings, mergedWinner) : undefined;
        if (mergedWinner && wb) {
          const witem = shared.getItem(accountItemId(mergedWinner));
          const wlive = witem && !witem.deleted && !isNeverHereMarker(witem);
          if (wlive && (wb.credentialID === binding.credentialID || bindingsHaveEqualKeys(uid, mergedWinner))) {
            keptByOther = true;
            if (wb.credentialID !== binding.credentialID && rememberRetiredCred(binding.credentialID, uid)) localChanged = true;
          }
        }
      }
      if (!keptByOther) {
        for (const [otherUid, ob] of Object.entries(local.bindings)) {
          if (otherUid === uid || removeSet.has(otherUid)) continue;
          const oitem = shared.getItem(accountItemId(otherUid));
          if (!oitem || oitem.deleted || isNeverHereMarker(oitem)) continue;
          if (resolveUid(aliases, otherUid) !== otherUid) continue;
          if (ob.credentialID === binding.credentialID || bindingsHaveEqualKeys(uid, otherUid)) {
            keptByOther = true;
            if (ob.credentialID !== binding.credentialID && rememberRetiredCred(binding.credentialID, uid)) localChanged = true;
            break;
          }
        }
      }
      if (!keptByOther) {
        if (addPendingDelete(uid, binding)) pendingAdded = true;
      }
      delete local.bindings[uid];
      if (local.merged[uid]) delete local.merged[uid];
      localChanged = true;
      if (followWinner.has(uid)) {
        const loserItem = shared.getItem(accountItemId(uid));
        if (loserItem && !loserItem.deleted) {
          if (storeDelete(accountItemId(uid), { localOnly: true })) sharedChanged = true;
        }
      }
    }
    if (pendingAdded) writeLocal();
    if (localChanged) { writeLocal(); localChanged = false; }
    // 3. Retry pending deletions; skip pending/retired ids from adoption until
    // a fresh read confirms they are gone.
    const credIds = new Set(creds.map((c) => c.id));
    let attempted = false;
    for (const pd of [...local.pendingDeletes]) {
      if (!credIds.has(pd.credentialID)) continue;
      await deleteEngineCred(pd.credentialID);
      attempted = true;
    }
    if (attempted) {
      const fresh = await listCredentials();
      if (fresh) creds = fresh;
    }
    {
      const ids = new Set(creds.map((c) => c.id));
      const left: typeof local.pendingDeletes = [];
      for (const pd of local.pendingDeletes) {
        if (ids.has(pd.credentialID)) left.push(pd);
        // finished pending deletion drops once the engine list lacks the id
      }
      if (left.length !== local.pendingDeletes.length) { local.pendingDeletes = left; localChanged = true; }
      for (const credId of Object.keys(local.retiredCreds)) {
        if (!ids.has(credId)) { delete local.retiredCreds[credId]; localChanged = true; }
      }
      for (const loser of Object.keys(local.merged)) {
        const winner = local.merged[loser]!;
        if (!shared.getItem(accountItemId(loser)) || !shared.getItem(accountItemId(winner))) {
          delete local.merged[loser];
          localChanged = true;
        }
      }
    }
    const pendingIds = new Set(local.pendingDeletes.map((p) => p.credentialID));
    const retiredIds = new Set(Object.keys(local.retiredCreds));
    const keyCreds = creds.filter((c) => isShareableKeyValue(c.value));
    const byId = new Map(keyCreds.map((c) => [c.id, c]));
    const keyOf = (c: EngineCredential): string => (typeof c.value.key === "string" ? c.value.key : "");
    aliases = mergeAliases();
    live = liveAccounts(aliases);
    // 4. Bound credentials: sync labels and detect local key changes.
    for (const [uid, binding] of Object.entries({ ...local.bindings })) {
      if (resolveUid(aliases, uid) !== uid) continue;
      const entry = live.get(uid);
      const cred = byId.get(binding.credentialID);
      if (!entry || !cred) continue;
      const actual = metaFromCred(cred)!;
      if (entry.meta.label !== actual.label) await patchLabelSilent(cred.id, entry.meta.label);
      if (entry.meta.suffix !== actual.suffix) {
        // A newer shared keyRev whose key has not arrived yet must not be
        // "corrected" back to this machine's old key.
        if (mode !== "shared" && binding.keyRev >= entry.meta.keyRev) {
          const nextRev = Math.max(entry.meta.keyRev, binding.keyRev) + 1;
          const nextMeta: AccountMetaValue = { ...accountMetaWithoutHint(entry.meta), suffix: actual.suffix, keyRev: nextRev };
          storePut(accountItemId(uid), nextMeta);
          live.set(uid, { item: shared.getItem(accountItemId(uid))!, meta: nextMeta });
          local.bindings[uid] = { ...binding, keyRev: nextRev };
          if (rebindMergedLosers(uid, cred.id, entry.meta.integrationID, nextRev)) localChanged = true;
          updateActiveLabels(uid, nextMeta);
          sharedChanged = true;
        }
      } else if (entry.meta.keyRev > binding.keyRev) {
        local.bindings[uid] = { ...binding, keyRev: entry.meta.keyRev };
        if (rebindMergedLosers(uid, binding.credentialID, binding.integrationID, entry.meta.keyRev)) localChanged = true;
        localChanged = true;
      }
    }
    if (syncAllMergedLoserMeta()) sharedChanged = true;
    // 5. One key = one account: merge duplicate live-bound keys deterministically.
    const mergeDuplicates = (): void => {
      const groups = new Map<string, Array<{ uid: string; meta: AccountMetaValue; localOnly: boolean }>>();
      for (const [uid, binding] of Object.entries(local.bindings)) {
        const entry = live.get(uid);
        const cred = byId.get(binding.credentialID);
        if (!entry || !cred) continue;
        const k = `${entry.meta.integrationID}\0${keyOf(cred)}`;
        const arr = groups.get(k) ?? [];
        arr.push({ uid, meta: entry.meta, localOnly: entry.item.localOnly });
        groups.set(k, arr);
      }
      for (const arr of groups.values()) {
        if (arr.length < 2) continue;
        arr.sort((a, b) => compareAccountWinner(a.uid, a.meta, b.uid, b.meta, a.localOnly, b.localOnly));
        const winner = arr[0]!;
        for (const loser of arr.slice(1)) {
          if (mergeLocalAccounts(loser.uid, winner.uid, winner.meta)) {
            live.delete(loser.uid);
            localChanged = true;
          }
        }
      }
    };
    mergeDuplicates();
    aliases = mergeAliases();
    live = liveAccounts(aliases);
    const aliasesNow = aliases;
    // 6. Replacement: same provider + label, bound credential gone, exactly one new unbound.
    const boundCredIds = new Set(Object.values(local.bindings).map((b) => b.credentialID));
    let unbound = keyCreds.filter((c) => !boundCredIds.has(c.id) && !pendingIds.has(c.id) && !retiredIds.has(c.id));
    const missingByLabel = new Map<string, string[]>();
    for (const [uid, binding] of Object.entries(local.bindings)) {
      if (resolveUid(aliasesNow, uid) !== uid) continue;
      const entry = live.get(uid);
      if (!entry || byId.has(binding.credentialID)) continue;
      const k = `${entry.meta.integrationID}\0${entry.meta.label}`;
      const arr = missingByLabel.get(k) ?? [];
      arr.push(uid);
      missingByLabel.set(k, arr);
    }
    const claimedNew = new Set<string>();
    const ambiguousNew = new Set<string>();
    for (const [k, oldUids] of missingByLabel) {
      const idx = k.indexOf("\0");
      const integrationID = k.slice(0, idx);
      const label = k.slice(idx + 1);
      const cands = unbound.filter((c) => c.integrationID === integrationID && metaFromCred(c)?.label === label);
      if (oldUids.length === 1 && cands.length === 1) {
        const uid = oldUids[0]!;
        const entry = live.get(uid)!;
        const cand = cands[0]!;
        const cm = metaFromCred(cand)!;
        const nextRev = Math.max(entry.meta.keyRev, local.bindings[uid]?.keyRev ?? 1) + 1;
        const nextMeta: AccountMetaValue = { ...accountMetaWithoutHint(entry.meta), suffix: cm.suffix, keyRev: nextRev };
        storePut(accountItemId(uid), nextMeta);
        live.set(uid, { item: shared.getItem(accountItemId(uid))!, meta: nextMeta });
        local.bindings[uid] = { credentialID: cand.id, integrationID: entry.meta.integrationID, keyRev: nextRev };
        if (rebindMergedLosers(uid, cand.id, entry.meta.integrationID, nextRev)) localChanged = true;
        updateActiveLabels(uid, nextMeta);
        claimedNew.add(cand.id);
        localChanged = true;
        sharedChanged = true;
      } else if (oldUids.length > 0 && cands.length > 0) {
        warnings.push(`Several new keys match ${integrationID} · ${label} — left unchanged; add the replacement by hand.`);
        for (const c of cands) ambiguousNew.add(c.id);
      }
    }
    if (syncAllMergedLoserMeta()) sharedChanged = true;
    unbound = unbound.filter((c) => !claimedNew.has(c.id) && !ambiguousNew.has(c.id));
    const keyOwners = new Map<string, string>();
    for (const [uid, binding] of Object.entries(local.bindings)) {
      const entry = live.get(uid);
      const cred = byId.get(binding.credentialID);
      if (!entry || !cred) continue;
      const k = `${entry.meta.integrationID}\0${keyOf(cred)}`;
      const prev = keyOwners.get(k);
      if (!prev) { keyOwners.set(k, uid); continue; }
      const prevEntry = live.get(prev)!;
      const loser = compareAccountWinner(uid, entry.meta, prev, prevEntry.meta, entry.item.localOnly, prevEntry.item.localOnly) < 0 ? prev : uid;
      const winner = loser === uid ? prev : uid;
      const winnerMeta = winner === uid ? entry.meta : prevEntry.meta;
      if (mergeLocalAccounts(loser, winner, winnerMeta)) { live.delete(loser); localChanged = true; keyOwners.set(k, winner); }
    }
    mergeDuplicates();
    if (syncAllMergedLoserMeta()) sharedChanged = true;
    aliases = mergeAliases();
    live = liveAccounts(aliases);
    for (const cred of unbound) {
      const meta = metaFromCred(cred);
      if (!meta) continue;
      const k = `${meta.integrationID}\0${keyOf(cred)}`;
      if (keyOwners.has(k)) continue;
      let targetUid: string | null = null;
      for (const [uid, entry] of live) {
        if (entry.meta.integrationID !== meta.integrationID || entry.meta.label !== meta.label || (entry.meta.suffix ?? "") !== meta.suffix) continue;
        const b = local.bindings[uid];
        if (b && byId.has(b.credentialID)) continue;
        if (!targetUid || uid < targetUid) targetUid = uid;
      }
      if (targetUid) {
        const entry = live.get(targetUid)!;
        const kr = Math.max(1, entry.meta.keyRev);
        local.bindings[targetUid] = { credentialID: cred.id, integrationID: meta.integrationID, keyRev: kr };
        localChanged = true;
        keyOwners.set(k, targetUid);
        continue;
      }
      const uid = `acc_${randomBytes(12).toString("hex")}`;
      const newMeta: AccountMetaValue = {
        integrationID: meta.integrationID, label: meta.label, suffix: meta.suffix,
        createdAt: Date.now(), keyRev: 1,
      };
      storePut(accountItemId(uid), newMeta);
      sharedChanged = true;
      local.bindings[uid] = { credentialID: cred.id, integrationID: meta.integrationID, keyRev: 1 };
      live.set(uid, { item: shared.getItem(accountItemId(uid))!, meta: newMeta });
      localChanged = true;
      keyOwners.set(k, uid);
    }
    lastActive = activeMap(creds);
    if (integrations) {
      const next = collectSignins(integrations, creds);
      if (!sameSignins(next, local.localSignins)) { local.localSignins = next; localChanged = true; }
    }
    // 7. Bounded growth: drop acknowledged / unpaired account tombstones and
    // retired credential ids the engine no longer lists.
    {
      const activeCreds = new Set(creds.map((c) => c.id));
      for (const credId of Object.keys(local.retiredCreds)) {
        if (!activeCreds.has(credId)) { delete local.retiredCreds[credId]; localChanged = true; }
      }
      if (gcAccountTombstones()) localChanged = true;
    }
    const persistentWarnings = local.warnings.filter((w) => !w.startsWith("Several new keys match "));
    const nextWarnings = [...persistentWarnings, ...warnings].slice(-MAX_WARNINGS);
    const warningsChanged = JSON.stringify(nextWarnings) !== JSON.stringify(local.warnings);
    if (warningsChanged) local.warnings = nextWarnings;
    if (localChanged) { writeLocal(); scheduleKeyExchange(); }
    else if (warningsChanged || pendingAdded) writeLocal();
    const activeValue = (uid: string): AccountActiveValue => {
      const meta = live.get(uid)?.meta ?? null;
      return { account: uid, label: meta?.label ?? null, suffix: meta?.suffix ?? null };
    };
    if (switchEvent && !isApplyingRemote()) {
      if (!switchEvent.credentialID || lastActive[switchEvent.integrationID] !== switchEvent.credentialID) {
        emitChanged();
        return true;
      }
      const bound = bindingByCredential(switchEvent.credentialID);
      if (bound && bound.binding.integrationID === switchEvent.integrationID) {
        const id = activeItemId(switchEvent.integrationID);
        const current = shared.getItem(id);
        if (!current || current.deleted || normalizeActive(current.value)?.account !== bound.uid) {
          const localOnlyTarget = live.get(bound.uid)?.item.localOnly === true;
          storePut(id, activeValue(bound.uid), localOnlyTarget ? { localOnly: true } : undefined);
          sharedChanged = true;
        }
      }
    } else if (mode !== "engine" && !isApplyingRemote()) {
      for (const [integrationID, credentialID] of Object.entries(lastActive)) {
        if (!credentialID || suppressedSwitchCreds.has(credentialID)) continue;
        const here = shared.getItem(activeItemId(integrationID));
        if (here && !here.deleted && !isNeverHereMarker(here)) continue;
        const bound = bindingByCredential(credentialID);
        if (bound && bound.binding.integrationID === integrationID) {
          const localOnlyTarget = live.get(bound.uid)?.item.localOnly === true;
          storePut(activeItemId(integrationID), activeValue(bound.uid), localOnlyTarget ? { localOnly: true } : undefined);
          sharedChanged = true;
        }
      }
    }
    void sharedChanged;
    return true;
  }
  function addSwitchNotice(notice: AccountSwitchNotice): void {
    const rest = local.switchNotices.filter(
      (n) => n.integrationID !== notice.integrationID || n.targetUid !== notice.targetUid || n.originPeerId !== notice.originPeerId || n.previousUid !== notice.previousUid,
    );
    local.switchNotices = [...rest, notice].slice(-MAX_NOTICES);
    writeLocal();
  }
  async function applySwitches(): Promise<void> {
    const creds = await listCredentials();
    if (!creds) return;
    const aliases = mergeAliases();
    const live = liveAccounts(aliases);
    const byId = new Map(creds.filter((c) => isShareableKeyValue(c.value)).map((c) => [c.id, c]));
    const active = activeMap(creds);
    let changed = false;
    let localChanged = false;
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
      const raw = normalizeActive(item.value);
      if (!raw) continue;
      const rawUid = raw.account;
      const targetUid = rawUid ? resolveUid(aliases, rawUid) : null;
      const targetEntry = targetUid ? live.get(targetUid) : undefined;
      if (targetUid && targetEntry) {
        const nextValue: AccountActiveValue = { account: targetUid, label: targetEntry.meta.label, suffix: targetEntry.meta.suffix ?? null };
        if (rawUid !== targetUid || raw.label !== nextValue.label || (raw.suffix ?? null) !== (nextValue.suffix ?? null)) {
          storePut(id, nextValue);
          changed = true;
        }
      }
      const binding = targetUid ? getOwn(local.bindings, targetUid) : undefined;
      if (!targetUid || !binding || binding.integrationID !== parsed.integrationID) continue;
      if (!byId.has(binding.credentialID) || active[parsed.integrationID] === binding.credentialID || isApplyingRemote()) continue;
      const prevCredId = active[parsed.integrationID] ?? null;
      const prevBound = prevCredId ? bindingByCredential(prevCredId) : null;
      const prevMeta = prevBound ? live.get(prevBound.uid)?.meta : undefined;
      if (await activateEngineCred(binding.credentialID)) {
        active[parsed.integrationID] = binding.credentialID;
        lastActive = { ...active };
        changed = true;
        if (item.origin !== selfId() && prevBound?.uid !== targetUid) {
          const provider = (await integrationName(parsed.integrationID)) ?? parsed.integrationID;
          const label = targetEntry?.meta.label ?? raw.label ?? "an account";
          const suffix = targetEntry?.meta.suffix ?? raw.suffix ?? "";
          const on = originName(item.origin);
          const message = `${provider} now uses ${label}${suffix ? ` ••${suffix}` : ""} (switched on ${on})`;
          const notice: AccountSwitchNotice = {
            id: `sw_${randomBytes(6).toString("hex")}`,
            integrationID: parsed.integrationID,
            targetUid,
            targetLabel: label,
            targetSuffix: suffix,
            previousUid: prevBound?.uid ?? null,
            previousLabel: prevMeta?.label ?? null,
            previousSuffix: prevMeta?.suffix ?? null,
            originPeerId: item.origin,
            originName: on,
            message,
            at: Date.now(),
          };
          addSwitchNotice(notice);
          localChanged = true;
        }
      } else {
        // Refresh the known credential ids so the snapshot reports the switch
        // target as key-missing instead of silently retrying a dead binding.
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
  // ---- key exchange / per-peer consent ---------------------------------------
  function scheduleKeyExchange(peerId?: string, delay = 150): void {
    const ids = peerId ? [peerId] : deps.listDirectPeers().map((p) => p.id);
    for (const id of ids) {
      if (!bothAgreed(id)) continue;
      if (keyExchangeTimers.has(id)) continue;
      const timer = setTimeout(() => {
        keyExchangeTimers.delete(id);
        void sendKeys(id).catch(() => undefined);
      }, delay);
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
    if (peerAgreed(senderId) === false) {
      local.peerAgreed[senderId] = peerDigest(senderId);
      writeLocal();
      changed = true;
    }
    if (changed) emitChanged();
    if (localAgreed(senderId)) {
      void shared.syncNow(senderId).catch(() => undefined);
      scheduleKeyExchange(senderId);
    }
    return Response.json({ ok: true, agreed: localAgreed(senderId) });
  }
  async function agreeRoute(req: Request): Promise<Response> {
    const body = await readJsonLimited(req, 16 * 1024, true);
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
    return Response.json({ ok: true });
  }
  async function sendKeys(peerId: string): Promise<void> {
    if (!localAgreed(peerId) || !peerAgreed(peerId)) return;
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online || !info.encrypted) return;
    const secret = peerSecret(peerId);
    if (!secret) return;
    const creds = await listCredentials();
    if (!creds) return;
    const byId = new Map(creds.filter((c) => isShareableKeyValue(c.value)).map((c) => [c.id, c]));
    const keys: Array<Record<string, unknown>> = [];
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || item.deleted || item.localOnly || isNeverHereMarker(item) || !originAllowed(item)) continue;
      if (keys.length >= MAX_KEYS) break;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID) continue;
      const uid = parsed.uid;
      const binding = getOwn(local.bindings, uid);
      if (!binding || binding.integrationID !== meta.integrationID) continue;
      if (binding.keyRev !== meta.keyRev) continue; // only an accepted metadata revision's key travels
      const cred = byId.get(binding.credentialID);
      const value = cred ? keyCredentialValue(cred) : null;
      if (!value) continue;
      if (keySuffix(value.key) !== (meta.suffix ?? "")) continue;
      keys.push({
        itemID: id, integrationID: meta.integrationID, label: meta.label,
        keyRev: meta.keyRev, value,
        fingerprint: fingerprint(secret, meta.integrationID, value.key),
      });
    }
    let res: Response;
    try {
      res = await deps.peerRequest(peerId, "POST", "/api/webui/shared-accounts/peer/keys", JSON.stringify({ v: 1, keys, signins: local.localSignins }));
    } catch { scheduleKeyExchange(peerId, 1500); return; }
    if (!res.ok) {
      await res.text().catch(() => undefined);
      if (res.status >= 500) scheduleKeyExchange(peerId, 1500);
      return;
    }
    let retry = false;
    try {
      const body = (await res.json()) as unknown;
      if (isObject(body) && body.retry === true) retry = true;
      if (isObject(body) && Array.isArray(body.signins)) {
        const list = normalizeSignins(body.signins);
        const prev = getOwn(local.peerSignins, peerId);
        if (!prev || !sameSignins(prev.list, list)) {
          local.peerSignins[peerId] = { at: Date.now(), list };
          writeLocal();
          emitChanged();
        }
      }
    } catch { /* response body optional */ }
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
    let creds = await listCredentials();
    if (!creds) return Response.json({ ok: true, received: [], retry: true, signins: local.localSignins });
    let aliases = mergeAliases();
    const applied = applyValidatedMerges(aliases);
    if (applied.localChanged) writeLocal();
    aliases = mergeAliases();
    const pendingIds = new Set(local.pendingDeletes.map((p) => p.credentialID));
    const retiredIds = new Set(Object.keys(local.retiredCreds));
    const received: string[] = [];
    let changed = false;
    let retry = false;
    const keys = Array.isArray(body.keys) ? body.keys.slice(0, MAX_KEYS) : [];
    for (const entry of keys) {
      if (!isObject(entry)) continue;
      const itemID = typeof entry.itemID === "string" ? entry.itemID : "";
      const parsed = parseAccountItemId(itemID);
      if (!parsed) continue;
      const item = shared.getItem(itemID);
      if (!item || item.deleted || item.localOnly || isNeverHereMarker(item) || !originAllowed(item)) continue;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID || meta.integrationID !== entry.integrationID) continue;
      if (entry.label !== undefined && typeof entry.label === "string" && entry.label !== meta.label) continue;
      const value = isObject(entry.value) ? entry.value : null;
      if (!value || !isShareableKeyValue(value) || value.key.length > MAX_KEY_CHARS) continue;
      if (!validFingerprint(entry.fingerprint)) continue;
      if (fingerprint(secret, meta.integrationID, value.key).toLowerCase() !== entry.fingerprint.toLowerCase()) continue;
      const entryKeyRev = typeof entry.keyRev === "number" && Number.isInteger(entry.keyRev) && entry.keyRev >= 1 ? entry.keyRev : 0;
      // B: a replacement needs the matching, already accepted metadata revision.
      if (entryKeyRev !== meta.keyRev) continue;
      const key = value.key;
      if (keySuffix(key) !== (meta.suffix ?? "")) continue;
      const uid = resolveUid(aliases, parsed.uid);
      if (uid !== parsed.uid) continue;
      const oldBinding = getOwn(local.bindings, uid);
      if (oldBinding && oldBinding.keyRev > entryKeyRev) continue;
      const liveNow = liveAccounts(aliases);
      const incomingEntry = liveNow.get(uid);
      const incomingMeta = incomingEntry?.meta ?? meta;
      // Same key already belongs to another live account: bind both to the
      // same credential and let the deterministic local merge choose the winner.
      let ownerUid: string | null = null;
      let ownerCred: EngineCredential | undefined;
      for (const c of creds) {
        if (c.integrationID !== meta.integrationID || !isShareableKeyValue(c.value) || c.value.key !== key) continue;
        if (pendingIds.has(c.id) || retiredIds.has(c.id)) continue;
        const b = bindingByCredential(c.id);
        if (b && b.uid !== uid) {
          const le = liveNow.get(b.uid);
          if (le) { ownerUid = b.uid; ownerCred = c; break; }
        }
      }
      if (ownerUid && ownerCred) {
        const ownerEntry = liveNow.get(ownerUid)!;
        const ownerMeta = ownerEntry.meta;
        const incomingWins = compareAccountWinner(uid, incomingMeta, ownerUid, ownerMeta, item.localOnly, ownerEntry.item.localOnly) < 0;
        const winnerUid = incomingWins ? uid : ownerUid;
        const loserUid = incomingWins ? ownerUid : uid;
        const winnerMeta = incomingWins ? incomingMeta : ownerMeta;
        const oldIncoming = getOwn(local.bindings, uid);
        if (oldIncoming && oldIncoming.credentialID !== ownerCred.id && rememberRetiredCred(oldIncoming.credentialID, uid)) changed = true;
        local.bindings[uid] = { credentialID: ownerCred.id, integrationID: meta.integrationID, keyRev: entryKeyRev };
        local.bindings[ownerUid] = { credentialID: ownerCred.id, integrationID: meta.integrationID, keyRev: Math.max(entryKeyRev, local.bindings[ownerUid]?.keyRev ?? 1) };
        local.merged[loserUid] = winnerUid;
        if (redirectActiveSwitches(loserUid, winnerUid, winnerMeta)) changed = true;
        updateActiveLabels(winnerUid, winnerMeta);
        await patchLabelSilent(ownerCred.id, winnerMeta.label);
        changed = true;
        received.push(uid);
        continue;
      }
      if (!oldBinding) {
        const existing = creds.find(
          (c) => c.integrationID === meta.integrationID && isShareableKeyValue(c.value) && c.value.key === key && !pendingIds.has(c.id) && !retiredIds.has(c.id),
        );
        let credId: string | null = existing?.id ?? null;
        if (!credId) {
          const created = await createEngineCred(meta, value);
          if (!created) { retry = true; continue; }
          credId = created.id;
          suppressSwitchOnce(credId);
          creds.push({
            id: credId, integrationID: meta.integrationID, label: meta.label, active: false,
            value: { type: "key", key, ...(value.metadata !== undefined ? { metadata: value.metadata } : {}), ...(value.configuration !== undefined ? { configuration: value.configuration } : {}) },
          });
          rememberCredentials(creds);
        } else {
          await patchLabelSilent(credId, meta.label);
        }
        local.bindings[uid] = { credentialID: credId, integrationID: meta.integrationID, keyRev: entryKeyRev };
        changed = true;
        received.push(uid);
        continue;
      }
      const oldCred: EngineCredential | undefined = creds.find((c: EngineCredential) => c.id === oldBinding.credentialID);
      if (!oldCred) {
        // C: same keyRev is allowed when the bound engine credential vanished.
        if (entryKeyRev >= oldBinding.keyRev) {
          const existing = creds.find(
            (c) => c.integrationID === meta.integrationID && isShareableKeyValue(c.value) && c.value.key === key && !pendingIds.has(c.id) && !retiredIds.has(c.id),
          );
          let credId: string | null = existing?.id ?? null;
          if (!credId) {
            const created = await createEngineCred(meta, value);
            if (!created) { retry = true; continue; }
            credId = created.id;
            suppressSwitchOnce(credId);
            creds.push({
              id: credId, integrationID: meta.integrationID, label: meta.label, active: false,
              value: { type: "key", key, ...(value.metadata !== undefined ? { metadata: value.metadata } : {}), ...(value.configuration !== undefined ? { configuration: value.configuration } : {}) },
            });
            rememberCredentials(creds);
          } else {
            await patchLabelSilent(credId, meta.label);
          }
          local.bindings[uid] = { credentialID: credId, integrationID: meta.integrationID, keyRev: entryKeyRev };
          if (rebindMergedLosers(uid, credId, meta.integrationID, entryKeyRev)) changed = true;
          updateActiveLabels(uid, meta);
          changed = true;
          received.push(uid);
        }
        continue;
      }
      if (isShareableKeyValue(oldCred.value) && oldCred.value.key === key) {
        if (oldBinding.keyRev !== entryKeyRev) {
          local.bindings[uid] = { ...oldBinding, keyRev: entryKeyRev };
          changed = true;
        }
        received.push(uid);
        continue;
      }
      if (entryKeyRev <= oldBinding.keyRev) continue;
      // B4: higher keyRev replaces the engine key; keep old on failure.
      const oldActive = oldCred.active === true;
      const created = await createEngineCred(meta, value);
      if (!created) { retry = true; continue; }
      suppressSwitchOnce(created.id);
      if (oldActive) {
        const ok = await activateEngineCred(created.id);
        if (!ok) {
          await deleteEngineCred(created.id);
          retry = true;
          continue;
        }
      }
      if (addPendingDelete(uid, oldBinding)) writeLocal();
      await deleteEngineCred(oldCred.id);
      creds = creds.filter((c: EngineCredential) => c.id !== oldCred.id);
      creds.push(created);
      rememberCredentials(creds);
      local.bindings[uid] = { credentialID: created.id, integrationID: meta.integrationID, keyRev: entryKeyRev };
      if (rebindMergedLosers(uid, created.id, meta.integrationID, entryKeyRev)) changed = true;
      updateActiveLabels(uid, { ...meta, keyRev: entryKeyRev });
      await patchLabelSilent(created.id, meta.label);
      changed = true;
      received.push(uid);
    }
    if (changed) { writeLocal(); emitChanged(); }
    if (received.length > 0) {
      await reconcileEngine("shared");
      await applySwitches();
      emitChanged();
    }
    return Response.json({ ok: true, received, ...(retry ? { retry: true } : {}), signins: local.localSignins });
  }
  async function handlePeerKeyRequest(senderId: string): Promise<Response> {
    if (!localAgreed(senderId) || !peerAgreed(senderId)) return Response.json({ error: "consent required" }, { status: 409 });
    // Send asynchronously: the requester is waiting inside its own account
    // work queue for this reply, so awaiting the key POST would deadlock.
    void sendKeys(senderId).catch(() => undefined);
    return Response.json({ ok: true });
  }
  async function requestPeerKey(uid: string, peerId: string): Promise<Response> {
    if (!bothAgreed(peerId)) return Response.json({ error: "accounts are not shared with that machine" }, { status: 409 });
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known) return Response.json({ error: "unknown machine" }, { status: 404 });
    if (info.online && !info.encrypted) return Response.json({ error: "encrypted link required" }, { status: 403 });
    try {
      const res = await deps.peerRequest(peerId, "POST", "/api/webui/shared-accounts/peer/request-keys", JSON.stringify({ v: 1, uid }));
      await res.text().catch(() => undefined);
      if (!res.ok) return Response.json({ error: res.status === 409 ? "consent required" : "machine unavailable" }, { status: res.status });
    } catch {
      return Response.json({ error: "machine unavailable" }, { status: 503 });
    }
    if (await reconcileEngine("shared")) {
      initialized = true;
      await applySwitches();
    }
    emitChanged();
    return Response.json({ ok: true });
  }
  // ---- engine / shared change hooks -----------------------------------------
  async function handleEngineSwitch(integrationID: string, credentialID: string | null): Promise<void> {
    if (credentialID && suppressedSwitchCreds.has(credentialID)) {
      const timer = suppressedSwitchCreds.get(credentialID);
      if (timer) clearTimeout(timer);
      suppressedSwitchCreds.delete(credentialID);
      return;
    }
    if (isApplyingRemote() || !credentialID) return;
    await reconcileEngine("engine", { integrationID, credentialID });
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
    if (accountKey && detail.peerId && detail.keys.length > 0) {
      // Echo the received account item back in a full sync so the sender sees
      // our acknowledgement (needed before account tombstones may be dropped).
      const sender = detail.peerId;
      void enqueueWork(async () => {
        try { await shared.syncNow(sender); } catch { /* best-effort ack */ }
        await syncFromShared();
      }).catch(() => undefined);
    } else if (accountKey || detail.review || detail.keys.length === 0) {
      void enqueueWork(() => syncFromShared()).catch(() => undefined);
    }
    if (accountKey || detail.review || detail.peerId) scheduleKeyExchange(detail.peerId);
  }
  function onPeerLink(peerId: string): void {
    if (localAgreed(peerId)) void announceAgree(peerId).catch(() => undefined);
    if (bothAgreed(peerId)) scheduleKeyExchange(peerId);
    if (hasPeers()) {
      void requestRefresh("init");
      void enqueueWork(() => syncFromShared()).catch(() => undefined);
    }
  }
  function onPeerClose(_peerId: string): void { emitChanged(); }
  function onPeerRemoved(peerId: string): void {
    let changed = false;
    for (const map of [local.peerSignins, local.accountsAgreed, local.peerAgreed] as Array<Record<string, unknown>>) {
      if (hasOwn(map, peerId)) { delete map[peerId]; changed = true; }
    }
    if (changed) { writeLocal(); emitChanged(); }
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
  // ---- snapshot + browser routes (HTTP layer split into accountsRoutes.ts) ---
  const routes = createAccountsRoutes({
    deps, shared, selfId, local,
    getLastActive: () => lastActive,
    setLastActive: (v) => { lastActive = v; },
    isChecking: () => !!refreshInFlight,
    isEngineReady: () => initialized,
    setEngineReady: (v) => { initialized = v; },
    maybeRefreshFromSnapshot,
    mergeAliases, liveAccounts, originAllowed, originName,
    peerConsent: (peerId) => ({ local: localAgreed(peerId), peer: peerAgreed(peerId) }),
    bindingByCredential, listCredentials, enqueueWork,
    reconcileEngine: (mode) => reconcileEngine(mode),
    applySwitches, scheduleKeyExchange, emitChanged, writeLocal,
    storePut, storeDelete, storeSetLocalOnly, addPendingDelete,
    deleteEngineCred, activateEngineCred, patchEngineLabel,
    addApplying: (delta) => { applyingRemote += delta; },
    updateActiveLabels, scrubSecrets, receiveKeys, handlePeerAgree, agreeRoute,
    credentialKnownMissing, requestPeerKey, handlePeerKeyRequest,
  });
  const { handleRequest } = routes;
  return { handleRequest, onPeerLink, onPeerClose, onPeerRemoved, onEngineEvent, onSharedChange, initialize, allowSharedAccountItemsFrom };
}
