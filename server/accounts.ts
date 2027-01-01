/**
 * Shared key accounts + active-account switching on top of the shared store.
 *
 * The shared-settings store owns account metadata (`account.<uid>`), active
 * switches (`accountactive.<integrationID>`), merge tombstones
 * (`accountmerge.<uid>`), only-this-machine, tombstones, backups, review,
 * offline return and third-machine propagation. This module keeps only what
 * is special to keys: per-pairing HMAC verification at key transfer time,
 * per-peer account consent, sending keys over an encrypted link, writing them
 * into the engine, pending deletions, key rotation/merge, noticing engine
 * switches and reporting missing sign-ins.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { PeerIdentity } from "./machines/index";
import type { SharedSettingsManager } from "./sharedSettings/sync";
import type { SharedItem } from "./sharedSettings/store";
import { readJsonLimited } from "./sharedSettings/routes";
import { MAX_SHARED_PEER_BODY_BYTES, isNeverHereMarker } from "./sharedSettings/contract";
import {
  ACCOUNT_UID_RE,
  accountItemId,
  activeItemId,
  compareAccountWinner,
  isAccountItemId,
  isShareableKeyValue,
  keySuffix,
  mergeItemId,
  normalizeAccountActiveValue as normalizeActive,
  normalizeAccountMetaValue as normalizeMeta,
  normalizeAccountMergeValue as normalizeMergeValue,
  normalizeAccountsLocal,
  normalizeSignins as normalizeSigninList,
  parseAccountItemId,
  parseActiveItemId,
  parseMergeItemId,
  registerAccountSharedPrefix,
  safeAccountId,
  safeAccountLabel,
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
  const hasPeers = (): boolean => deps.listDirectPeers().length > 0;
  function writeLocal(): void {
    try { shared.setLocal(LOCAL_CACHE_KEY, local); } catch { /* local cache failure must not break routes */ }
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
    local.pendingDeletes.push({ credentialID: binding.credentialID, uid, integrationID: binding.integrationID, at: Date.now() });
    return true;
  }
  // ---- shared items: merge tombstones, views, aliases ------------------------
  function mergeAliases(): Map<string, string> {
    const out = new Map<string, string>();
    for (const { id, item } of shared.listItems()) {
      const parsed = parseMergeItemId(id);
      if (!parsed || item.deleted || !originAllowed(item)) continue;
      const v = normalizeMergeValue(item.value);
      if (v) out.set(parsed.loserUid, v.mergedInto);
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
  function liveAccounts(aliases = new Map<string, string>()): Map<string, { item: SharedItem; meta: AccountMetaValue }> {
    const out = new Map<string, { item: SharedItem; meta: AccountMetaValue }>();
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
      if (resolveUid(aliases, parsed.uid) !== parsed.uid) continue;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID || meta.mergedInto) continue;
      out.set(parsed.uid, { item, meta });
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
      if (!parsed || item.deleted || isNeverHereMarker(item)) continue;
      const val = normalizeActive(item.value);
      if (val?.account !== uid) continue;
      if (val.label === meta.label && (val.suffix ?? null) === (meta.suffix ?? null)) continue;
      storePut(id, { account: uid, label: meta.label, suffix: meta.suffix ?? null });
    }
  }
  function writeMergeTombstone(loserUid: string, winnerUid: string): boolean {
    const aliases = mergeAliases();
    const winner = liveAccounts(aliases).get(resolveUid(aliases, winnerUid));
    if (!winner) return false;
    storePut(mergeItemId(loserUid), { mergedInto: resolveUid(aliases, winnerUid) });
    const loserItem = shared.getItem(accountItemId(loserUid));
    if (loserItem && !loserItem.deleted) storeDelete(accountItemId(loserUid));
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item)) continue;
      const val = normalizeActive(item.value);
      if (val?.account !== loserUid) continue;
      storePut(id, { account: resolveUid(aliases, winnerUid), label: winner.meta.label, suffix: winner.meta.suffix ?? null });
    }
    return true;
  }
  /** Apply incoming sidecar merge tombstones and move local bindings without deleting keys. */
  function processMergeAliases(): { aliases: Map<string, string>; changed: boolean } {
    let aliases = mergeAliases();
    let changed = false;
    for (const [loserUid, rawWinner] of [...aliases]) {
      const winnerUid = resolveUid(aliases, rawWinner);
      if (winnerUid === loserUid) continue;
      const winner = liveAccounts(aliases).get(winnerUid);
      if (!winner) continue;
      const loserItem = shared.getItem(accountItemId(loserUid));
      if (loserItem && !loserItem.deleted) { storeDelete(accountItemId(loserUid)); changed = true; }
      for (const { id, item } of shared.listItems()) {
        const parsed = parseActiveItemId(id);
        if (!parsed || item.deleted || isNeverHereMarker(item)) continue;
        const val = normalizeActive(item.value);
        if (val?.account !== loserUid) continue;
        storePut(id, { account: winnerUid, label: winner.meta.label, suffix: winner.meta.suffix ?? null });
        changed = true;
      }
      const lb = local.bindings[loserUid];
      if (lb) {
        const wb = local.bindings[winnerUid];
        if (!wb) {
          local.bindings[winnerUid] = { credentialID: lb.credentialID, integrationID: winner.meta.integrationID, keyRev: Math.max(1, lb.keyRev, winner.meta.keyRev) };
        } else if (wb.credentialID !== lb.credentialID) {
          local.retiredCreds[lb.credentialID] = loserUid;
        }
        delete local.bindings[loserUid];
        writeLocal();
        changed = true;
      }
      aliases = mergeAliases();
    }
    return { aliases, changed };
  }
  function mergeLocalAccounts(loserUid: string, winnerUid: string, aliases: Map<string, string>): boolean {
    if (!writeMergeTombstone(loserUid, winnerUid)) return false;
    const winner = liveAccounts(aliases).get(resolveUid(aliases, winnerUid));
    if (!winner) return false;
    const lb = local.bindings[loserUid];
    if (lb) {
      const wb = local.bindings[winnerUid];
      if (!wb) {
        local.bindings[winnerUid] = { credentialID: lb.credentialID, integrationID: winner.meta.integrationID, keyRev: Math.max(1, lb.keyRev, winner.meta.keyRev) };
      } else if (wb.credentialID !== lb.credentialID) {
        local.retiredCreds[lb.credentialID] = loserUid;
      }
      delete local.bindings[loserUid];
      writeLocal();
    }
    return true;
  }
  // ---- reconciliation over the shared store ----------------------------------
  async function reconcileEngine(
    mode: "init" | "engine" | "shared",
    switchEvent?: { integrationID: string; credentialID: string | null },
  ): Promise<boolean> {
    let creds = await listCredentials();
    if (!creds) return false;
    const integrations = await listIntegrations();
    let localChanged = false;
    let pendingAdded = false;
    let warnings: string[] = [];
    const aliases = mergeAliases();
    processMergeAliases();
    const live = liveAccounts(mergeAliases());
    // Explicit tombstones ("Remove everywhere" / local remove) queue pending deletions
    // and persist them BEFORE any binding or item is removed.
    for (const uid of Object.keys(local.bindings)) {
      if (resolveUid(aliases, uid) !== uid) continue;
      const item = shared.getItem(accountItemId(uid));
      if (item && item.deleted && !isNeverHereMarker(item) && addPendingDelete(uid, local.bindings[uid]!)) pendingAdded = true;
    }
    if (pendingAdded) writeLocal();
    for (const uid of Object.keys(local.bindings)) {
      if (resolveUid(aliases, uid) !== uid) { delete local.bindings[uid]; localChanged = true; continue; }
      const item = shared.getItem(accountItemId(uid));
      if (item && item.deleted && !isNeverHereMarker(item)) { delete local.bindings[uid]; localChanged = true; }
    }
    if (localChanged) { writeLocal(); localChanged = false; }
    // Retry pending deletions while the engine still lists the credential; skip
    // pending ids from adoption until a fresh read confirms they are gone.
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
        else local.retiredCreds[pd.credentialID] = pd.uid; // confirmed gone; never adopt this id later
      }
      if (left.length !== local.pendingDeletes.length) { local.pendingDeletes = left; localChanged = true; }
    }
    const pendingIds = new Set(local.pendingDeletes.map((p) => p.credentialID));
    const retiredIds = new Set(Object.keys(local.retiredCreds));
    const keyCreds = creds.filter((c) => isShareableKeyValue(c.value));
    const byId = new Map(keyCreds.map((c) => [c.id, c]));
    const keyOf = (c: EngineCredential): string => (typeof c.value.key === "string" ? c.value.key : "");
    // Bound credentials: sync labels and detect local key changes.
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
          const nextMeta: AccountMetaValue = { ...entry.meta, suffix: actual.suffix, keyRev: nextRev };
          storePut(accountItemId(uid), nextMeta);
          live.set(uid, { item: shared.getItem(accountItemId(uid))!, meta: nextMeta });
          local.bindings[uid] = { ...binding, keyRev: nextRev };
          updateActiveLabels(uid, nextMeta);
          localChanged = true;
        }
      } else if (entry.meta.keyRev > binding.keyRev) {
        local.bindings[uid] = { ...binding, keyRev: entry.meta.keyRev };
        localChanged = true;
      }
    }
    // One key = one account: merge duplicate live-bound keys deterministically.
    const groups = new Map<string, Array<{ uid: string; meta: AccountMetaValue }>>();
    for (const [uid, binding] of Object.entries(local.bindings)) {
      const entry = live.get(uid);
      const cred = byId.get(binding.credentialID);
      if (!entry || !cred) continue;
      const k = `${entry.meta.integrationID}\0${keyOf(cred)}`;
      const arr = groups.get(k) ?? [];
      arr.push({ uid, meta: entry.meta });
      groups.set(k, arr);
    }
    for (const arr of groups.values()) {
      if (arr.length < 2) continue;
      arr.sort((a, b) => compareAccountWinner(a.uid, a.meta, b.uid, b.meta));
      const winner = arr[0]!;
      for (const loser of arr.slice(1)) {
        if (mergeLocalAccounts(loser.uid, winner.uid, mergeAliases())) { live.delete(loser.uid); localChanged = true; }
      }
    }
    const aliasesNow = mergeAliases();
    // Replacement: same provider + label, bound credential gone, exactly one new unbound.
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
        const nextMeta: AccountMetaValue = { ...entry.meta, suffix: cm.suffix, keyRev: nextRev };
        storePut(accountItemId(uid), nextMeta);
        live.set(uid, { item: shared.getItem(accountItemId(uid))!, meta: nextMeta });
        local.bindings[uid] = { credentialID: cand.id, integrationID: entry.meta.integrationID, keyRev: nextRev };
        updateActiveLabels(uid, nextMeta);
        claimedNew.add(cand.id);
        localChanged = true;
      } else if (oldUids.length > 0 && cands.length > 0) {
        warnings.push(`Several new keys match ${integrationID} · ${label} — left unchanged; add the replacement by hand.`);
        for (const c of cands) ambiguousNew.add(c.id);
      }
    }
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
      const loser = compareAccountWinner(uid, entry.meta, prev, prevEntry.meta) < 0 ? prev : uid;
      const winner = loser === uid ? prev : uid;
      if (mergeLocalAccounts(loser, winner, mergeAliases())) { live.delete(loser); localChanged = true; keyOwners.set(k, winner); }
    }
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
    const warningsChanged = JSON.stringify(warnings) !== JSON.stringify(local.warnings);
    if (warningsChanged) local.warnings = warnings.slice(0, MAX_WARNINGS);
    if (localChanged) { writeLocal(); scheduleKeyExchange(); }
    else if (warningsChanged) writeLocal();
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
          storePut(id, activeValue(bound.uid));
        }
      }
    } else if (mode !== "engine" && !isApplyingRemote()) {
      for (const [integrationID, credentialID] of Object.entries(lastActive)) {
        if (!credentialID || suppressedSwitchCreds.has(credentialID)) continue;
        const here = shared.getItem(activeItemId(integrationID));
        if (here && !here.deleted && !isNeverHereMarker(here)) continue;
        const bound = bindingByCredential(credentialID);
        if (bound && bound.binding.integrationID === integrationID) storePut(activeItemId(integrationID), activeValue(bound.uid));
      }
    }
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
    processMergeAliases();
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
    const aliases = mergeAliases();
    const byId = new Map(creds.filter((c) => isShareableKeyValue(c.value)).map((c) => [c.id, c]));
    const keys: Array<Record<string, unknown>> = [];
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || item.deleted || item.localOnly || isNeverHereMarker(item) || !originAllowed(item)) continue;
      if (keys.length >= MAX_KEYS) break;
      const meta = normalizeMeta(item.value);
      if (!meta || !meta.integrationID || meta.mergedInto) continue;
      const uid = resolveUid(aliases, parsed.uid);
      if (uid !== parsed.uid) continue;
      const binding = getOwn(local.bindings, uid);
      if (!binding || binding.integrationID !== meta.integrationID) continue;
      if (binding.keyRev < meta.keyRev) continue; // never send an older key back
      const cred = byId.get(binding.credentialID);
      const value = cred ? keyCredentialValue(cred) : null;
      if (!value) continue;
      keys.push({
        itemID: id, integrationID: meta.integrationID, label: meta.label,
        keyRev: Math.max(meta.keyRev, binding.keyRev), value,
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
    processMergeAliases();
    const aliases = mergeAliases();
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
      if (!meta || !meta.integrationID || meta.mergedInto || meta.integrationID !== entry.integrationID) continue;
      if (entry.label !== undefined && typeof entry.label === "string" && entry.label !== meta.label) continue;
      const value = isObject(entry.value) ? entry.value : null;
      if (!value || !isShareableKeyValue(value) || value.key.length > MAX_KEY_CHARS) continue;
      if (!validFingerprint(entry.fingerprint)) continue;
      if (fingerprint(secret, meta.integrationID, value.key).toLowerCase() !== entry.fingerprint.toLowerCase()) continue;
      const entryKeyRev = typeof entry.keyRev === "number" && Number.isInteger(entry.keyRev) && entry.keyRev >= 1 ? entry.keyRev : meta.keyRev;
      if (entryKeyRev < meta.keyRev) continue;
      const key = value.key;
      const uid = resolveUid(aliases, parsed.uid);
      if (uid !== parsed.uid) continue;
      const oldBinding = getOwn(local.bindings, uid);
      if (oldBinding && oldBinding.keyRev > entryKeyRev) continue;
      // Same key already belongs to another live account? Merge deterministically.
      let ownerUid: string | null = null;
      let ownerCred: EngineCredential | undefined;
      for (const c of creds) {
        if (c.integrationID !== meta.integrationID || !isShareableKeyValue(c.value) || c.value.key !== key) continue;
        if (pendingIds.has(c.id) || retiredIds.has(c.id)) continue;
        const b = bindingByCredential(c.id);
        if (b && b.uid !== uid) {
          const le = liveAccounts(aliases).get(b.uid);
          if (le) { ownerUid = b.uid; ownerCred = c; break; }
        }
      }
      if (ownerUid && ownerCred) {
        const ownerMeta = liveAccounts(aliases).get(ownerUid)!.meta;
        const incomingWins = compareAccountWinner(uid, meta, ownerUid, ownerMeta) < 0;
        const winnerUid = incomingWins ? uid : ownerUid;
        const loserUid = incomingWins ? ownerUid : uid;
        if (!writeMergeTombstone(loserUid, winnerUid)) continue;
        if (incomingWins) {
          local.bindings[uid] = { credentialID: ownerCred.id, integrationID: meta.integrationID, keyRev: Math.max(entryKeyRev, 1) };
          delete local.bindings[ownerUid];
          updateActiveLabels(uid, meta);
          await patchLabelSilent(ownerCred.id, meta.label);
        }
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
        } else {
          await patchLabelSilent(credId, meta.label);
        }
        local.bindings[uid] = { credentialID: credId, integrationID: meta.integrationID, keyRev: Math.max(entryKeyRev, 1) };
        changed = true;
        received.push(uid);
        continue;
      }
      const oldCred: EngineCredential | undefined = creds.find((c: EngineCredential) => c.id === oldBinding.credentialID);
      if (!oldCred) {
        if (entryKeyRev > oldBinding.keyRev) {
          const created = await createEngineCred(meta, value);
          if (!created) { retry = true; continue; }
          suppressSwitchOnce(created.id);
          creds.push(created);
          local.bindings[uid] = { credentialID: created.id, integrationID: meta.integrationID, keyRev: entryKeyRev };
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
      local.bindings[uid] = { credentialID: created.id, integrationID: meta.integrationID, keyRev: entryKeyRev };
      updateActiveLabels(uid, { ...meta, keyRev: entryKeyRev });
      await patchLabelSilent(created.id, meta.label);
      changed = true;
      received.push(uid);
    }
    if (changed) { writeLocal(); emitChanged(); }
    if (received.length > 0) {
      await reconcileEngine("shared");
      await applySwitches();
    }
    return Response.json({ ok: true, received, ...(retry ? { retry: true } : {}), signins: local.localSignins });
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
    if (accountKey || detail.review || detail.keys.length === 0) void enqueueWork(() => syncFromShared()).catch(() => undefined);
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
      if (ok) { initialized = true; await applySwitches(); }
      else {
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
    if (refreshInFlight) return refreshInFlight;
    if (Date.now() - lastRefreshStartedAt < SNAPSHOT_REFRESH_MIN_MS) return null;
    return requestRefresh(hasPeers() ? "engine" : "snapshot");
  }
  function initialize(): void {
    if (!hasPeers()) return; // no engine requests at boot without paired machines
    void requestRefresh("init");
  }
  // ---- snapshot + browser routes --------------------------------------------
  function accountView(uid: string, item: SharedItem, meta: AccountMetaValue, isActive: boolean): Record<string, unknown> {
    const binding = getOwn(local.bindings, uid);
    const origin = item.origin;
    return {
      uid, integrationID: meta.integrationID, label: meta.label, suffix: meta.suffix ?? "",
      localOnly: item.localOnly, active: isActive && !!binding,
      createdAt: meta.createdAt, keyRev: meta.keyRev,
      rev: { ...item.rev }, origin, originName: origin === selfId() ? null : originName(origin),
      updatedAt: item.updatedAt,
      backups: item.backups.map((b: SharedItem["backups"][number]) => {
        const bm = normalizeMeta(b.value);
        return { label: bm?.label ?? "", suffix: bm?.suffix ?? "", deleted: b.deleted, origin: b.origin, updatedAt: b.updatedAt };
      }),
    };
  }
  function switchView(integrationID: string, item: SharedItem, live: Map<string, { item: SharedItem; meta: AccountMetaValue }>, aliases: Map<string, string>): Record<string, unknown> {
    const value = normalizeActive(item.value);
    const rawUid = value?.account ?? null;
    const targetUid = rawUid ? resolveUid(aliases, rawUid) : null;
    const targetEntry = targetUid ? live.get(targetUid) : undefined;
    const targetBinding = targetUid ? getOwn(local.bindings, targetUid) : undefined;
    const missing = !!(targetUid && (!targetBinding || !targetEntry));
    const origin = item.origin;
    return {
      integrationID, targetUid,
      targetLabel: targetEntry?.meta.label ?? value?.label ?? null,
      targetSuffix: targetEntry?.meta.suffix ?? value?.suffix ?? null,
      localOnly: item.localOnly, deleted: item.deleted, missing,
      origin, originName: origin === selfId() ? null : originName(origin),
      rev: { ...item.rev }, updatedAt: item.updatedAt,
      backups: item.backups.map((b: SharedItem["backups"][number]) => {
        const bv = normalizeActive(b.value);
        return { targetLabel: bv?.label ?? null, targetSuffix: bv?.suffix ?? null, deleted: b.deleted, origin: b.origin, updatedAt: b.updatedAt };
      }),
    };
  }
  async function getSnapshotPayload(): Promise<Record<string, unknown>> {
    const pending = maybeRefreshFromSnapshot();
    if (pending) await Promise.race([pending.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 100))]);
    const aliases = mergeAliases();
    const live = liveAccounts(aliases);
    const activeUidByIntegration = new Map<string, string>();
    for (const [uid, binding] of Object.entries(local.bindings)) {
      const entry = live.get(uid);
      if (!entry) continue;
      if (lastActive[entry.meta.integrationID] !== binding.credentialID) continue;
      const prev = activeUidByIntegration.get(entry.meta.integrationID);
      if (!prev) { activeUidByIntegration.set(entry.meta.integrationID, uid); continue; }
      const prevEntry = live.get(prev)!;
      if (compareAccountWinner(uid, entry.meta, prev, prevEntry.meta) < 0) activeUidByIntegration.set(entry.meta.integrationID, uid);
    }
    const accounts: Array<Record<string, unknown>> = [];
    for (const [uid, entry] of live) {
      accounts.push(accountView(uid, entry.item, entry.meta, activeUidByIntegration.get(entry.meta.integrationID) === uid));
    }
    accounts.sort((a, b) =>
      String(a.integrationID).localeCompare(String(b.integrationID)) || String(a.label).localeCompare(String(b.label)) || String(a.uid).localeCompare(String(b.uid)),
    );
    const switches: Record<string, unknown> = {};
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || item.deleted || isNeverHereMarker(item) || !originAllowed(item)) continue;
      switches[parsed.integrationID] = switchView(parsed.integrationID, item, live, aliases);
    }
    const peers = deps.listDirectPeers().map((p) => {
      const peer = shared.getPeer(p.id);
      const lc = localAgreed(p.id);
      const pc = peerAgreed(p.id);
      return {
        id: p.id, name: p.name, online: p.online,
        encrypted: p.online ? p.encrypted : (peer?.encrypted ?? false),
        localConsent: lc, peerConsent: pc, needsConsent: !(lc && pc),
        status: peer?.status ?? (p.online ? (p.encrypted ? "ok" : "unencrypted") : "offline"),
        settingsReviewPending: !!(peer?.pendingReview && !peer?.reviewed),
        lastSyncAt: null,
        signins: getOwn(local.peerSignins, p.id)?.list ?? null,
      };
    });
    const mergedAccounts: Record<string, string> = {};
    for (const [loser, winner] of aliases) mergedAccounts[loser] = resolveUid(aliases, winner);
    return {
      selfId: selfId(), accounts, switches, peers, signins: local.localSignins,
      checking: !!refreshInFlight, engineReady: initialized, warnings: [...local.warnings],
      switchNotices: [...local.switchNotices], mergedAccounts,
    };
  }
  async function connectKeyRoute(req: Request): Promise<Response> {
    const body = await readJsonLimited(req, 128 * 1024, true);
    if (!body.ok) return body.response;
    const b = isObject(body.value) ? body.value : null;
    const integrationID = b && typeof b.integrationID === "string" ? b.integrationID.trim() : "";
    const key = b && typeof b.key === "string" ? b.key.trim() : "";
    const label = b && typeof b.label === "string" && b.label.trim() ? b.label.trim().slice(0, MAX_LABEL) : null;
    if (!integrationID) return Response.json({ error: "integrationID required" }, { status: 400 });
    if (!key) return Response.json({ error: "key required" }, { status: 400 });
    const existing = await listCredentials();
    if (existing) {
      const liveNow = liveAccounts();
      for (const same of existing) {
        if (same.integrationID !== integrationID || !isShareableKeyValue(same.value) || same.value.key !== key) continue;
        const owner = bindingByCredential(same.id);
        const entry = owner ? liveNow.get(owner.uid) : undefined;
        if (owner && entry) {
          const activeUid = activeUidFor(owner.binding);
          return Response.json({ ok: true, existing: true, account: accountView(owner.uid, entry.item, entry.meta, activeUid === owner.uid) });
        }
      }
    }
    const before = new Set((existing ?? []).map((c) => c.id));
    let engineRes: Response;
    try {
      engineRes = await deps.engineRequest(`/api/integration/${encodeURIComponent(integrationID)}/connect/key`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, answer: b?.answer ?? null, label }),
      });
    } catch (err) {
      return Response.json({ error: scrubSecrets(err instanceof Error ? err.message : String(err), [key]) || "engine unreachable" }, { status: 502 });
    }
    if (!engineRes.ok) {
      const text = await engineRes.text().catch(() => "");
      let msg = text.trim().slice(0, 300) || engineRes.statusText || `HTTP ${engineRes.status}`;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (isObject(parsed)) {
          const err = parsed.error;
          if (typeof err === "string") msg = err;
          else if (isObject(err) && typeof err.message === "string") msg = err.message;
          else if (typeof parsed.message === "string") msg = parsed.message;
        }
      } catch { /* keep scrubbed text */ }
      return Response.json({ error: scrubSecrets(msg, [key]) }, { status: engineRes.status });
    }
    let newCred: EngineCredential | undefined;
    for (let attempt = 0; attempt < 8 && !newCred; attempt++) {
      const creds = await listCredentials();
      newCred = creds?.find((c) => !before.has(c.id) && c.integrationID === integrationID && isShareableKeyValue(c.value) && c.value.key === key);
      if (!newCred) await new Promise((r) => setTimeout(r, 80));
    }
    await enqueueWork(async () => {
      if (await reconcileEngine("engine")) initialized = true;
      if (await reconcileEngine("shared")) initialized = true;
      await applySwitches();
    });
    scheduleKeyExchange();
    emitChanged();
    const uid = newCred ? bindingByCredential(newCred.id)?.uid : undefined;
    const entry = uid ? liveAccounts().get(uid) : undefined;
    const account = uid && entry ? accountView(uid, entry.item, entry.meta, activeUidFor(local.bindings[uid]!) === uid) : null;
    return Response.json({ ok: true, account });
  }
  function activeUidFor(binding: AccountBinding): string | null {
    const map = new Map<string, { uid: string; meta: AccountMetaValue }>();
    const live = liveAccounts();
    for (const [uid, b] of Object.entries(local.bindings)) {
      if (lastActive[b.integrationID] !== b.credentialID) continue;
      const entry = live.get(uid);
      if (entry) map.set(uid, { uid, meta: entry.meta });
    }
    for (const [uid, b] of Object.entries(local.bindings)) {
      if (b.credentialID !== binding.credentialID) continue;
      const entry = live.get(uid);
      if (entry) return uid;
    }
    return null;
  }
  async function accountRoute(req: Request, rawUid: string, action: string): Promise<Response> {
    if (!ACCOUNT_UID_RE.test(rawUid)) return Response.json({ error: "unknown account" }, { status: 404 });
    const uid = resolveUid(mergeAliases(), rawUid);
    const itemId = accountItemId(uid);
    const item = shared.getItem(itemId);
    const meta = item && !item.deleted && !isNeverHereMarker(item) ? normalizeMeta(item.value) : null;
    if (!item || item.deleted || !meta || !meta.integrationID || meta.mergedInto) return Response.json({ error: "unknown account" }, { status: 404 });
    const binding = getOwn(local.bindings, uid);
    if (action === "activate" && req.method === "POST") {
      if (!binding) return Response.json({ error: "account key not on this machine" }, { status: 409 });
      const ok = await activateEngineCred(binding.credentialID);
      if (!ok) return Response.json({ error: "activate failed" }, { status: 502 });
      lastActive = { ...lastActive, [meta.integrationID]: binding.credentialID };
      const current = shared.getItem(activeItemId(meta.integrationID));
      const value: AccountActiveValue = { account: uid, label: meta.label, suffix: meta.suffix ?? null };
      const same = current && !current.deleted && normalizeActive(current.value)?.account === uid &&
        normalizeActive(current.value)?.label === meta.label && (normalizeActive(current.value)?.suffix ?? null) === (meta.suffix ?? null);
      if (!same) storePut(activeItemId(meta.integrationID), value);
      emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "relabel" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      const label = isObject(body.value) ? safeAccountLabel(body.value.label) : null;
      if (!label) return Response.json({ error: "label required" }, { status: 400 });
      if (binding) {
        applyingRemote++;
        let ok = false;
        try { ok = await patchEngineLabel(binding.credentialID, label); } finally { applyingRemote--; }
        if (!ok) return Response.json({ error: "rename failed" }, { status: 502 });
      }
      const nextMeta: AccountMetaValue = { ...meta, label };
      storePut(itemId, nextMeta);
      updateActiveLabels(uid, nextMeta);
      emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "local-only" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      if (!isObject(body.value) || typeof body.value.localOnly !== "boolean") return Response.json({ error: "localOnly boolean required" }, { status: 400 });
      storeSetLocalOnly(itemId, body.value.localOnly);
      if (!body.value.localOnly) scheduleKeyExchange();
      emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "remove" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      const scope = isObject(body.value) && body.value.scope === "everywhere" ? "everywhere" : "here";
      if (binding) {
        // Persist the pending deletion BEFORE removing the binding or item.
        if (addPendingDelete(uid, binding)) writeLocal();
        delete local.bindings[uid];
        writeLocal();
        await deleteEngineCred(binding.credentialID);
      }
      if (scope === "here") storeDelete(itemId, { localOnly: true });
      else {
        const sw = shared.getItem(activeItemId(meta.integrationID));
        if (sw && !sw.deleted && normalizeActive(sw.value)?.account === uid) storeDelete(activeItemId(meta.integrationID));
        storeDelete(itemId);
      }
      emitChanged();
      return Response.json({ ok: true });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
  async function switchLocalOnlyRoute(value: unknown, integrationID: string): Promise<Response> {
    if (!isObject(value) || typeof value.localOnly !== "boolean") return Response.json({ error: "localOnly boolean required" }, { status: 400 });
    const id = activeItemId(integrationID);
    const existing = shared.getItem(id);
    if (existing) {
      if (existing.localOnly !== value.localOnly) { storeSetLocalOnly(id, value.localOnly); emitChanged(); }
      return Response.json({ ok: true });
    }
    if (value.localOnly) {
      const activeCred = lastActive[integrationID] ?? null;
      const bound = activeCred ? bindingByCredential(activeCred) : null;
      if (bound && bound.binding.integrationID === integrationID) {
        const meta = liveAccounts().get(bound.uid)?.meta;
        storePut(id, { account: bound.uid, label: meta?.label ?? null, suffix: meta?.suffix ?? null }, { localOnly: true });
        emitChanged();
      }
    }
    return Response.json({ ok: true });
  }
  async function undoRoute(req: Request): Promise<Response> {
    const body = await readJsonLimited(req, 16 * 1024, true);
    if (!body.ok) return body.response;
    const b = isObject(body.value) ? body.value : null;
    const noticeId = b && typeof b.noticeId === "string" ? b.noticeId : null;
    const integrationID = b ? safeAccountId(b.integrationID) : null;
    const notice = noticeId
      ? local.switchNotices.find((n) => n.id === noticeId)
      : integrationID
        ? [...local.switchNotices].reverse().find((n) => n.integrationID === integrationID)
        : undefined;
    if (!notice) return Response.json({ error: "notice not found" }, { status: 404 });
    if (!notice.previousUid) return Response.json({ error: "no previous account to undo to" }, { status: 409 });
    const binding = getOwn(local.bindings, notice.previousUid);
    if (!binding) return Response.json({ error: "previous account key not on this machine" }, { status: 409 });
    if (!(await activateEngineCred(binding.credentialID))) return Response.json({ error: "undo failed" }, { status: 502 });
    const prevMeta = liveAccounts().get(notice.previousUid)?.meta;
    storePut(activeItemId(notice.integrationID), {
      account: notice.previousUid,
      label: prevMeta?.label ?? notice.previousLabel,
      suffix: prevMeta?.suffix ?? notice.previousSuffix,
    }, { localOnly: true });
    lastActive = { ...lastActive, [notice.integrationID]: binding.credentialID };
    local.switchNotices = local.switchNotices.filter((n) => n.id !== notice.id);
    writeLocal();
    emitChanged();
    return Response.json({ ok: true });
  }
  async function handleRequest(req: Request, url: URL, opts: { trusted: boolean; peer?: PeerIdentity }): Promise<Response | null> {
    const path = url.pathname;
    if (!path.startsWith("/api/webui/shared-accounts")) return null;
    const method = req.method.toUpperCase();
    const peer = opts.peer;
    if (path.startsWith("/api/webui/shared-accounts/peer/")) {
      if (!peer || peer.encrypted !== true || opts.trusted !== true) return Response.json({ error: "encrypted link required" }, { status: 403 });
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      try {
        const body = await readJsonLimited(req, MAX_SHARED_PEER_BODY_BYTES, true);
        if (!body.ok) return body.response;
        if (path === "/api/webui/shared-accounts/peer/keys") return await enqueueWork(() => receiveKeys(peer.id, body.value));
        if (path === "/api/webui/shared-accounts/peer/agree") return await handlePeerAgree(peer.id, body.value);
        return Response.json({ error: "not found" }, { status: 404 });
      } catch { return Response.json({ error: "accounts error" }, { status: 500 }); }
    }
    if (opts.trusted || peer) return Response.json({ error: "forbidden" }, { status: 403 });
    try {
      if (path === "/api/webui/shared-accounts" && method === "GET") return Response.json(await getSnapshotPayload());
      if (path === "/api/webui/shared-accounts/refresh" && method === "POST") {
        await enqueueWork(async () => { if (await reconcileEngine("engine")) initialized = true; await applySwitches(); });
        emitChanged();
        return Response.json({ ok: true });
      }
      if (path === "/api/webui/shared-accounts/sync" && method === "POST") {
        const body = await readJsonLimited(req, 16 * 1024, true);
        if (!body.ok) return body.response;
        const peerId = isObject(body.value) && typeof body.value.peerId === "string" ? body.value.peerId : undefined;
        await shared.syncNow(peerId);
        scheduleKeyExchange(peerId);
        return Response.json({ ok: true });
      }
      if (path === "/api/webui/shared-accounts/consent" && method === "POST") return await agreeRoute(req);
      if (path === "/api/webui/shared-accounts/switch/undo" && method === "POST") return await undoRoute(req);
      if (path === "/api/webui/shared-accounts/key" && method === "POST") return connectKeyRoute(req);
      if (path === "/api/webui/shared-accounts/switch/local-only" && method === "POST") {
        const body = await readJsonLimited(req, 16 * 1024, true);
        if (!body.ok) return body.response;
        const integrationID = isObject(body.value) ? safeAccountId(body.value.integrationID) : null;
        if (!integrationID) return Response.json({ error: "integrationID required" }, { status: 400 });
        return switchLocalOnlyRoute(body.value, integrationID);
      }
      const accMatch = /^\/api\/webui\/shared-accounts\/account\/([^/]+)\/(activate|relabel|local-only|remove)$/.exec(path);
      if (accMatch) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        let uid: string;
        try { uid = decodeURIComponent(accMatch[1]!); } catch { return Response.json({ error: "invalid account id" }, { status: 400 }); }
        return await enqueueWork(() => accountRoute(req, uid, accMatch[2]!));
      }
      if (path.startsWith("/api/webui/shared-accounts")) return Response.json({ error: "not found" }, { status: 404 });
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), []);
      return Response.json({ error: msg || "accounts error" }, { status: 500 });
    }
    return null;
  }
  return { handleRequest, onPeerLink, onPeerClose, onPeerRemoved, onEngineEvent, onSharedChange, initialize, allowSharedAccountItemsFrom };
}
