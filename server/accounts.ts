/**
 * Shared key accounts + active-account switching on top of the shared store.
 *
 * The shared-settings store owns account metadata (`account.<uid>`), active
 * switches (`accountactive.<integrationID>`), only-this-machine, tombstones,
 * backups, review, offline return and third-machine propagation. This module
 * keeps only what is special to keys: per-pairing HMAC verification at key
 * transfer time, sending the key over an encrypted link on request, writing it
 * into the engine, noticing engine switches and reporting missing sign-ins.
 */
import { createHmac, randomBytes } from "node:crypto";
import { readBodyLimited } from "./machines/transport";
import type { PeerIdentity } from "./machines/index";
import type { SharedSettingsManager } from "./sharedSettings/sync";
import type { SharedItem } from "./sharedSettings/store";
import { MAX_SHARED_PEER_BODY_BYTES, isSharedIdShape } from "./sharedSettings/contract";
import {
  ACCOUNT_ACTIVE_PREFIX,
  ACCOUNT_SHARED_PREFIX,
  accountItemId,
  activeItemId,
  normalizeAccountActiveValue as normalizeActive,
  normalizeAccountMetaValue as normalizeMeta,
  normalizeSignins as normalizeSigninList,
  parseAccountItemId,
  parseActiveItemId,
  registerAccountSharedPrefix,
  type AccountActiveValue,
  type AccountMetaValue,
  type SigninInfo,
} from "./accountsContract";
export type { SigninInfo } from "./accountsContract";
export const ACCOUNTS_MAX_PEERS = 64;
export const ACCOUNTS_MAX_SIGNINS = 128;
export const ACCOUNTS_MAX_PEER_BODY_BYTES = MAX_SHARED_PEER_BODY_BYTES;
const MAX_ID = 128;
const MAX_LABEL = 120;
const MAX_KEYS = 256;
const MAX_KEY_CHARS = 16384;
const LOCAL_CACHE_KEY = "accounts";
const UID_RE = /^acc_[a-z0-9]{8,64}$/;
interface Binding { credentialID: string; integrationID: string }
interface PeerSignins { at: number; list: SigninInfo[] }
interface AccountsLocal { bindings: Record<string, Binding>; peerSignins: Record<string, PeerSignins>; localSignins: SigninInfo[] }
interface EngineCredential { id: string; integrationID: string; label: string; active: boolean; value: { type: string; key?: string; metadata?: unknown; configuration?: unknown; [k: string]: unknown } }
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
}
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const hasOwn = <T,>(map: Record<string, T>, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);
const getOwn = <T,>(map: Record<string, T>, key: string): T | undefined => (hasOwn(map, key) ? map[key] : undefined);
function safeId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= MAX_ID && isSharedIdShape(t) ? t : null;
}
function safeLabel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, MAX_LABEL) : null;
}
const keySuffix = (key: string): string => (key.trim().length <= 4 ? key.trim() : key.trim().slice(-4));
const fingerprint = (secret: string, integrationID: string, key: string): string =>
  createHmac("sha256", secret).update(integrationID).update("\0").update(key).digest("hex");
const validFingerprint = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
const normalizeSignins = (raw: unknown): SigninInfo[] => normalizeSigninList(raw, ACCOUNTS_MAX_SIGNINS);
function sameSignins(a: SigninInfo[], b: SigninInfo[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => x.integrationID === b[i]?.integrationID && x.signedIn === b[i]?.signedIn && x.name === b[i]?.name);
}

function emptyLocal(): AccountsLocal {
  return { bindings: {}, peerSignins: {}, localSignins: [] };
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
  let applyingRemote = 0;
  let internalMutation = 0;
  let workChain: Promise<unknown> = Promise.resolve();
  let initialized = false;
  const suppressedSwitchCreds = new Map<string, ReturnType<typeof setTimeout>>();
  const keyExchangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let lastActive: Record<string, string | null> = {};
  let local: AccountsLocal = loadLocal();
  function loadLocal(): AccountsLocal {
    const raw = shared.getLocal<unknown>(LOCAL_CACHE_KEY);
    const out = emptyLocal();
    if (!isObject(raw)) return out;
    if (isObject(raw.bindings)) {
      for (const [uid, b] of Object.entries(raw.bindings)) {
        if (!UID_RE.test(uid) || !isObject(b)) continue;
        const credentialID = safeId(b.credentialID);
        const integrationID = safeId(b.integrationID);
        if (credentialID && integrationID) out.bindings[uid] = { credentialID, integrationID };
      }
    }
    if (isObject(raw.peerSignins)) {
      for (const [peerId, p] of Object.entries(raw.peerSignins).slice(0, ACCOUNTS_MAX_PEERS)) {
        if (safeId(peerId) && isObject(p)) out.peerSignins[peerId] = { at: typeof p.at === "number" ? p.at : 0, list: normalizeSignins(p.list) };
      }
    }
    out.localSignins = normalizeSignins(raw.localSignins);
    return out;
  }
  function writeLocal(): void {
    try {
      shared.setLocal(LOCAL_CACHE_KEY, local);
    } catch {
      /* local cache failure must not break engine/account routes */
    }
  }
  function emitChanged(): void {
    deps.emitEvent({ type: "webui.accounts.changed", data: {} });
  }
  function enqueueWork<T>(fn: () => Promise<T>): Promise<T> {
    const run = workChain.then(fn, fn);
    workChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  function storePut(id: string, value: unknown, opts?: { localOnly?: boolean }): SharedItem {
    internalMutation++;
    try {
      return shared.putItem(id, value, opts);
    } finally {
      internalMutation--;
    }
  }
  function storeDelete(id: string, opts?: { localOnly?: boolean }): SharedItem {
    internalMutation++;
    try {
      return shared.deleteItem(id, opts);
    } finally {
      internalMutation--;
    }
  }
  function storeSetLocalOnly(id: string, localOnly: boolean): SharedItem {
    internalMutation++;
    try {
      return shared.setLocalOnly(id, localOnly);
    } finally {
      internalMutation--;
    }
  }
  function suppressSwitchOnce(credId: string | null): void {
    if (!credId) return;
    const prev = suppressedSwitchCreds.get(credId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => suppressedSwitchCreds.delete(credId), 10_000);
    timer.unref?.();
    suppressedSwitchCreds.set(credId, timer);
  }
  function isApplyingRemote(): boolean {
    return applyingRemote > 0;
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
        id: raw.id,
        name: typeof raw.name === "string" ? raw.name : raw.id,
        methods: Array.isArray(raw.methods) ? raw.methods.filter(isObject).map((m) => ({ type: typeof m.type === "string" ? m.type : undefined })) : undefined,
      });
    }
    return out;
  }
  function keyCredentialValue(cred: EngineCredential): { type: "key"; key: string; metadata?: unknown; configuration?: unknown } | null {
    if (cred.value.type !== "key" || typeof cred.value.key !== "string" || !cred.value.key) return null;
    return {
      type: "key",
      key: cred.value.key,
      ...(cred.value.metadata !== undefined ? { metadata: cred.value.metadata } : {}),
      ...(cred.value.configuration !== undefined ? { configuration: cred.value.configuration } : {}),
    };
  }
  const peerSecret = (peerId: string): string | null => {
    const secret = deps.getPeerSecret(peerId);
    return typeof secret === "string" && secret.length > 0 ? secret : null;
  };
  function collectSignins(integrations: EngineIntegration[], creds: EngineCredential[]): SigninInfo[] {
    const out: SigninInfo[] = [];
    for (const integ of integrations) {
      if (!(integ.methods ?? []).some((m) => m.type === "oauth" || m.type === "command" || m.type === "external")) continue;
      out.push({ integrationID: integ.id, name: integ.name || integ.id, signedIn: creds.some((c) => c.integrationID === integ.id && c.value.type !== "key") });
    }
    return out;
  }
  function activeMap(creds: EngineCredential[]): Record<string, string | null> {
    const active: Record<string, string | null> = {};
    for (const c of creds) if (!(c.integrationID in active)) active[c.integrationID] = null;
    for (const c of creds) if (c.active) active[c.integrationID] = c.id;
    return active;
  }
  function bindingByCredential(credId: string): { uid: string; binding: Binding } | null {
    for (const [uid, binding] of Object.entries(local.bindings)) if (binding.credentialID === credId) return { uid, binding };
    return null;
  }
  function metaFromCred(cred: EngineCredential): AccountMetaValue | null {
    const key = typeof cred.value.key === "string" ? cred.value.key : "";
    return key ? { integrationID: cred.integrationID, label: (cred.label.trim() || `${cred.integrationID} key`).slice(0, MAX_LABEL), suffix: keySuffix(key) } : null;
  }
  async function patchEngineLabel(credId: string, label: string): Promise<boolean> {
    const res = await engineJson(`/api/credential/${encodeURIComponent(credId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ label }),
    });
    return res.ok;
  }
  async function deleteEngineCred(credId: string): Promise<void> {
    applyingRemote++;
    try { await engineJson(`/api/credential/${encodeURIComponent(credId)}`, { method: "DELETE" }); } finally { applyingRemote--; }
  }
  async function activateEngineCred(credId: string): Promise<boolean> {
    applyingRemote++;
    try {
      const res = await engineJson(`/api/credential/${encodeURIComponent(credId)}/activate`, { method: "POST" });
      return res.ok || res.status === 204;
    } finally { applyingRemote--; }
  }
  // ---- reconciliation over the shared store ----------------------------------
  async function reconcileEngine(
    mode: "init" | "engine" | "shared",
    switchEvent?: { integrationID: string; credentialID: string | null },
  ): Promise<void> {
    const creds = await listCredentials();
    if (!creds) return;
    const integrations = await listIntegrations();
    const keyCreds = creds.filter((c) => c.value.type === "key" && typeof c.value.key === "string" && c.value.key.length > 0);
    const byId = new Map(keyCreds.map((c) => [c.id, c]));
    let localChanged = false;
    // Absence is never a deletion: an engine with no credentials (or one that does
    // not answer) must not drop bindings or tombstone metadata. Only a person's
    // "Remove everywhere" deletes. A replaced credential rebinds the same uid.
    const claimableUid = (meta: AccountMetaValue): string | null => {
      for (const { id, item } of shared.listItems()) {
        const parsed = parseAccountItemId(id);
        if (!parsed || item.deleted) continue;
        const m = normalizeMeta(item.value);
        if (!m || m.integrationID !== meta.integrationID || m.label !== meta.label || (m.suffix ?? "") !== (meta.suffix ?? "")) continue;
        const bound = getOwn(local.bindings, parsed.uid);
        if (!bound || !byId.has(bound.credentialID)) return parsed.uid;
      }
      return null;
    };
    for (const cred of keyCreds) {
      const found = bindingByCredential(cred.id);
      if (!found) {
        const meta = metaFromCred(cred)!;
        const uid = claimableUid(meta) ?? `acc_${randomBytes(12).toString("hex")}`;
        const isNew = !shared.getItem(accountItemId(uid));
        local.bindings[uid] = { credentialID: cred.id, integrationID: cred.integrationID };
        localChanged = true;
        if (isNew) storePut(accountItemId(uid), meta);
        continue;
      }
      const { uid } = found;
      const meta = metaFromCred(cred)!;
      const item = shared.getItem(accountItemId(uid));
      if (!item || item.deleted) {
        if (!item) storePut(accountItemId(uid), meta);
        continue;
      }
      const stored = normalizeMeta(item.value);
      if (!stored || !stored.integrationID) {
        storePut(accountItemId(uid), meta);
        continue;
      }
      if (mode === "shared") {
        if (stored.label !== meta.label) {
          applyingRemote++;
          try {
            await patchEngineLabel(cred.id, stored.label);
          } finally {
            applyingRemote--;
          }
        }
        if (stored.suffix !== meta.suffix && stored.suffix) {
          storePut(accountItemId(uid), { ...stored, suffix: meta.suffix });
        }
      } else if (stored.label !== meta.label || stored.suffix !== meta.suffix) {
        storePut(accountItemId(uid), { ...stored, label: meta.label, suffix: meta.suffix });
      }
    }
    lastActive = activeMap(creds);
    if (integrations) {
      const next = collectSignins(integrations, creds);
      if (!sameSignins(next, local.localSignins)) { local.localSignins = next; localChanged = true; }
    }
    if (localChanged) { writeLocal(); scheduleKeyExchange(); }
    const activeValue = (uid: string): AccountActiveValue => {
      const item = shared.getItem(accountItemId(uid));
      const meta = item && !item.deleted ? normalizeMeta(item.value) : null;
      return { account: uid, label: meta?.label ?? null, suffix: meta?.suffix ?? null };
    };
    if (switchEvent && !isApplyingRemote()) {
      if (!switchEvent.credentialID || lastActive[switchEvent.integrationID] !== switchEvent.credentialID) {
        emitChanged();
        return;
      }
      const bound = bindingByCredential(switchEvent.credentialID);
      if (bound && bound.binding.integrationID === switchEvent.integrationID) {
        const id = activeItemId(switchEvent.integrationID);
        const current = shared.getItem(id);
        if (!current || current.deleted || normalizeActive(current.value)?.account !== bound.uid) storePut(id, activeValue(bound.uid));
      }
    } else if (mode !== "engine" && !isApplyingRemote()) {
      for (const [integrationID, credentialID] of Object.entries(lastActive)) {
        if (!credentialID || suppressedSwitchCreds.has(credentialID) || shared.getItem(activeItemId(integrationID))) continue;
        const bound = bindingByCredential(credentialID);
        if (bound && bound.binding.integrationID === integrationID) storePut(activeItemId(integrationID), activeValue(bound.uid));
      }
    }
    emitChanged();
  }
  async function applySwitches(): Promise<void> {
    const creds = await listCredentials();
    if (!creds) return;
    const byId = new Map(creds.filter((c) => c.value.type === "key").map((c) => [c.id, c]));
    const active = activeMap(creds);
    let changed = false;
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      const value = parsed && !item.deleted ? normalizeActive(item.value) : null;
      const binding = value?.account ? getOwn(local.bindings, value.account) : undefined;
      if (!parsed || !binding || binding.integrationID !== parsed.integrationID) continue;
      if (!byId.has(binding.credentialID) || active[parsed.integrationID] === binding.credentialID || isApplyingRemote()) continue;
      if (await activateEngineCred(binding.credentialID)) {
        active[parsed.integrationID] = binding.credentialID;
        lastActive = { ...active };
        changed = true;
      }
    }
    if (changed) emitChanged();
  }
  async function syncFromShared(): Promise<void> {
    for (const [uid, binding] of Object.entries(local.bindings)) {
      const item = shared.getItem(accountItemId(uid));
      // Only an explicit tombstone ("Remove everywhere") deletes a key; a
      // missing item is not a deletion.
      if (!item || !item.deleted) continue;
      delete local.bindings[uid];
      writeLocal();
      await deleteEngineCred(binding.credentialID);
      emitChanged();
    }
    await reconcileEngine("shared");
    await applySwitches();
  }
  function scheduleKeyExchange(peerId?: string): void {
    const ids = peerId ? [peerId] : deps.listDirectPeers().map((p) => p.id);
    for (const id of ids) {
      if (keyExchangeTimers.has(id)) continue;
      const timer = setTimeout(() => { keyExchangeTimers.delete(id); void sendKeys(id).catch(() => undefined); }, 150);
      timer.unref?.();
      keyExchangeTimers.set(id, timer);
    }
  }
  async function sendKeys(peerId: string): Promise<void> {
    const info = deps.getPeerLinkInfo(peerId);
    if (!info.known || !info.online || !info.encrypted) return;
    const peer = shared.getPeer(peerId);
    if (!peer?.reviewed) return;
    const secret = peerSecret(peerId);
    if (!secret) return;
    const creds = await listCredentials();
    if (!creds) return;
    const byId = new Map(creds.filter((c) => c.value.type === "key").map((c) => [c.id, c]));
    const keys: Array<Record<string, unknown>> = [];
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || item.deleted || item.localOnly) continue;
      if (keys.length >= MAX_KEYS) break;
      const meta = normalizeMeta(item.value);
      if (!meta) continue;
      const binding = getOwn(local.bindings, parsed.uid);
      if (!binding || binding.integrationID !== meta.integrationID) continue;
      const cred = byId.get(binding.credentialID);
      const value = cred ? keyCredentialValue(cred) : null;
      if (!value) continue;
      keys.push({
        itemID: id,
        integrationID: meta.integrationID,
        label: meta.label,
        value,
        fingerprint: fingerprint(secret, meta.integrationID, value.key),
      });
    }
    let res: Response;
    try {
      res = await deps.peerRequest(
        peerId,
        "POST",
        "/api/webui/shared-accounts/peer/keys",
        JSON.stringify({ v: 1, keys, signins: local.localSignins }),
      );
    } catch {
      return;
    }
    if (!res.ok) {
      await res.text().catch(() => undefined);
      return;
    }
    try {
      const body = (await res.json()) as unknown;
      if (isObject(body) && Array.isArray(body.signins)) {
        const list = normalizeSignins(body.signins);
        const prev = getOwn(local.peerSignins, peerId);
        if (!prev || !sameSignins(prev.list, list)) {
          local.peerSignins[peerId] = { at: Date.now(), list };
          writeLocal();
          emitChanged();
        }
      }
    } catch {
      /* response body optional */
    }
  }
  async function receiveKeys(senderId: string, body: unknown): Promise<Response> {
    if (!isObject(body) || body.v !== 1) return Response.json({ error: "invalid body" }, { status: 400 });
    const peer = shared.getPeer(senderId);
    if (!peer?.reviewed) return Response.json({ error: "consent required" }, { status: 409 });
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
    const creds = (await listCredentials()) ?? [];
    const received: string[] = [];
    let changed = false;
    const keys = Array.isArray(body.keys) ? body.keys.slice(0, MAX_KEYS) : [];
    for (const entry of keys) {
      if (!isObject(entry)) continue;
      const itemID = typeof entry.itemID === "string" ? entry.itemID : "";
      const parsed = parseAccountItemId(itemID);
      if (!parsed) continue;
      const item = shared.getItem(itemID);
      if (!item || item.deleted || item.localOnly) continue;
      const meta = normalizeMeta(item.value);
      if (!meta || meta.integrationID !== entry.integrationID) continue;
      const value = isObject(entry.value) ? entry.value : null;
      if (!value || value.type !== "key" || typeof value.key !== "string" || !value.key || value.key.length > MAX_KEY_CHARS) continue;
      if (!validFingerprint(entry.fingerprint)) continue;
      if (fingerprint(secret, meta.integrationID, value.key).toLowerCase() !== entry.fingerprint.toLowerCase()) continue;
      let credId: string | null = null;
      let createdViaPost = false;
      const existing = creds.find(
        (c) => c.integrationID === meta.integrationID && c.value.type === "key" && c.value.key === value.key,
      );
      if (existing) {
        credId = existing.id;
      } else {
        const payload: Record<string, unknown> = {
          integrationID: meta.integrationID,
          label: meta.label,
          value: {
            type: "key",
            key: value.key,
            ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
            ...(value.configuration !== undefined ? { configuration: value.configuration } : {}),
          },
          activate: false,
        };
        const created = await engineJson("/api/credential", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (created.ok && isObject(created.body) && isObject(created.body.data) && typeof created.body.data.id === "string") {
          credId = created.body.data.id;
          createdViaPost = true;
        } else {
          const list = await listCredentials();
          credId = list?.find((c) => c.integrationID === meta.integrationID && c.value.type === "key" && c.value.key === value.key)?.id ?? null;
        }
      }
      if (!credId) continue;
      if (createdViaPost) {
        suppressSwitchOnce(credId);
        creds.push({
          id: credId,
          integrationID: meta.integrationID,
          label: meta.label,
          active: false,
          value: { type: "key", key: value.key },
        });
      }
      const binding = getOwn(local.bindings, parsed.uid);
      if (!binding || binding.credentialID !== credId || binding.integrationID !== meta.integrationID) {
        local.bindings[parsed.uid] = { credentialID: credId, integrationID: meta.integrationID };
        changed = true;
      }
      received.push(parsed.uid);
    }
    if (changed) {
      writeLocal();
      emitChanged();
    }
    if (received.length > 0) {
      await reconcileEngine("shared");
      await applySwitches();
    }
    return Response.json({ ok: true, received, signins: local.localSignins });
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
    if (type === "credential.switched") {
      const data = isObject(event.data) ? event.data : {};
      const integrationID = safeId(data.integrationID);
      if (!integrationID) return;
      const credentialID = typeof data.credentialID === "string" && data.credentialID ? data.credentialID : null;
      void enqueueWork(() => handleEngineSwitch(integrationID, credentialID)).catch(() => undefined);
      return;
    }
    if (isApplyingRemote()) return;
    void enqueueWork(async () => {
      await reconcileEngine("engine");
      await applySwitches();
    }).catch(() => undefined);
  }
  function onSharedChange(detail: { keys: string[]; peerId?: string; review?: boolean }): void {
    if (internalMutation > 0) return;
    const accountKey = detail.keys.some((id) => id.startsWith(ACCOUNT_SHARED_PREFIX) || id.startsWith(ACCOUNT_ACTIVE_PREFIX));
    if (accountKey || detail.review || detail.keys.length === 0) {
      void enqueueWork(() => syncFromShared()).catch(() => undefined);
    }
    if (accountKey || detail.review || detail.peerId) {
      scheduleKeyExchange(detail.peerId);
    }
  }
  function onPeerLink(peerId: string): void {
    scheduleKeyExchange(peerId);
    void enqueueWork(() => syncFromShared()).catch(() => undefined);
  }
  function onPeerClose(_peerId: string): void { emitChanged(); }
  function onPeerRemoved(peerId: string): void {
    if (hasOwn(local.peerSignins, peerId)) { delete local.peerSignins[peerId]; writeLocal(); }
    emitChanged();
  }
  function initialize(): void {
    void enqueueWork(async () => {
      if (initialized) return;
      initialized = true;
      await reconcileEngine("init");
      await applySwitches();
    }).catch(() => undefined);
  }
  // ---- snapshot + browser routes --------------------------------------------
  function accountView(uid: string, item: SharedItem): Record<string, unknown> {
    const meta = normalizeMeta(item.value);
    const binding = getOwn(local.bindings, uid);
    return {
      uid,
      integrationID: meta?.integrationID ?? binding?.integrationID ?? "",
      label: meta?.label ?? binding?.integrationID ?? uid,
      suffix: meta?.suffix ?? "",
      localOnly: item.localOnly,
      active: !!binding && !!meta && lastActive[meta.integrationID] === binding.credentialID,
      rev: { ...item.rev },
      origin: item.origin,
      updatedAt: item.updatedAt,
      backups: item.backups.map((b: SharedItem["backups"][number]) => {
        const bm = normalizeMeta(b.value);
        return { label: bm?.label ?? "", suffix: bm?.suffix ?? "", deleted: b.deleted, origin: b.origin, updatedAt: b.updatedAt };
      }),
    };
  }
  function switchView(integrationID: string, item: SharedItem): Record<string, unknown> {
    const value = normalizeActive(item.value);
    const targetUid = value?.account ?? null;
    const targetItem = targetUid ? shared.getItem(accountItemId(targetUid)) : undefined;
    const targetMeta = targetItem && !targetItem.deleted ? normalizeMeta(targetItem.value) : null;
    const targetBinding = targetUid ? getOwn(local.bindings, targetUid) : undefined;
    const missing = !!(targetUid && (!targetBinding || !targetItem || targetItem.deleted));
    return {
      integrationID, targetUid,
      targetLabel: value?.label ?? targetMeta?.label ?? null,
      targetSuffix: value?.suffix ?? targetMeta?.suffix ?? null,
      localOnly: item.localOnly, deleted: item.deleted, missing,
      rev: { ...item.rev }, origin: item.origin, updatedAt: item.updatedAt,
      backups: item.backups.map((b: SharedItem["backups"][number]) => {
        const bv = normalizeActive(b.value);
        return { targetLabel: bv?.label ?? null, targetSuffix: bv?.suffix ?? null, deleted: b.deleted, origin: b.origin, updatedAt: b.updatedAt };
      }),
    };
  }
  async function getSnapshotPayload(): Promise<Record<string, unknown>> {
    await enqueueWork(async () => {
      if (!initialized) {
        initialized = true;
        await reconcileEngine("init");
        await applySwitches();
      }
    }).catch(() => undefined);
    const direct = deps.listDirectPeers();
    const accounts: Array<Record<string, unknown>> = [];
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || item.deleted) continue;
      accounts.push(accountView(parsed.uid, item));
    }
    accounts.sort((a, b) =>
      String(a.integrationID).localeCompare(String(b.integrationID)) || String(a.label).localeCompare(String(b.label)),
    );
    const switches: Record<string, unknown> = {};
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || item.deleted) continue;
      switches[parsed.integrationID] = switchView(parsed.integrationID, item);
    }
    const peers = direct.map((p) => {
      const peer = shared.getPeer(p.id);
      const reviewed = peer?.reviewed === true;
      return {
        id: p.id, name: p.name, online: p.online,
        encrypted: p.online ? p.encrypted : (peer?.encrypted ?? false),
        localConsent: reviewed, peerConsent: reviewed, needsConsent: !reviewed,
        status: peer?.status ?? (p.online ? (p.encrypted ? "ok" : "unencrypted") : "offline"),
        lastSyncAt: null, signins: getOwn(local.peerSignins, p.id)?.list ?? null,
      };
    });
    return { selfId: deps.selfId(), accounts, switches, peers, signins: local.localSignins };
  }
  async function readJson(req: Request, max: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
    const body = await readBodyLimited(req, max);
    if (!body.ok) {
      return {
        ok: false,
        response: Response.json({ error: body.tooLarge ? "request body too large" : "invalid request body" }, { status: body.tooLarge ? 413 : 400 }),
      };
    }
    try { return { ok: true, value: body.text.trim() ? JSON.parse(body.text) : {} }; }
    catch { return { ok: false, response: Response.json({ error: "invalid JSON body" }, { status: 400 }) }; }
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
      newCred = creds?.find((c) => !before.has(c.id) && c.integrationID === integrationID && c.value.type === "key" && c.value.key === key);
      if (!newCred) await new Promise((r) => setTimeout(r, 80));
    }
    await enqueueWork(async () => { await reconcileEngine("engine"); await reconcileEngine("shared"); });
    scheduleKeyExchange();
    emitChanged();
    const uid = newCred ? bindingByCredential(newCred.id)?.uid : undefined;
    const item = uid ? shared.getItem(accountItemId(uid)) : undefined;
    const account = uid && item && !item.deleted ? accountView(uid, item) : null;
    return Response.json({ ok: true, account });
  }
  async function accountRoute(req: Request, uid: string, action: string): Promise<Response> {
    if (!UID_RE.test(uid)) return Response.json({ error: "unknown account" }, { status: 404 });
    const itemId = accountItemId(uid);
    const item = shared.getItem(itemId);
    if (!item || item.deleted) return Response.json({ error: "unknown account" }, { status: 404 });
    const meta = normalizeMeta(item.value);
    if (!meta) return Response.json({ error: "unknown account" }, { status: 404 });
    const binding = getOwn(local.bindings, uid);
    if (action === "activate" && req.method === "POST") {
      if (!binding) return Response.json({ error: "account key not on this machine" }, { status: 409 });
      const ok = await activateEngineCred(binding.credentialID);
      if (!ok) return Response.json({ error: "activate failed" }, { status: 502 });
      lastActive = { ...lastActive, [meta.integrationID]: binding.credentialID };
      const current = shared.getItem(activeItemId(meta.integrationID));
      const value: AccountActiveValue = { account: uid, label: meta.label, suffix: meta.suffix ?? null };
      if (!current || current.deleted || normalizeActive(current.value)?.account !== uid) {
        storePut(activeItemId(meta.integrationID), value);
      }
      emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "relabel" && req.method === "POST") {
      const body = await readJson(req, 16 * 1024);
      if (!body.ok) return body.response;
      const label = isObject(body.value) ? safeLabel(body.value.label) : null;
      if (!label) return Response.json({ error: "label required" }, { status: 400 });
      if (binding) {
        applyingRemote++;
        let ok = false;
        try { ok = await patchEngineLabel(binding.credentialID, label); } finally { applyingRemote--; }
        if (!ok) return Response.json({ error: "rename failed" }, { status: 502 });
      }
      storePut(itemId, { ...meta, label });
      emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "local-only" && req.method === "POST") {
      const body = await readJson(req, 16 * 1024);
      if (!body.ok) return body.response;
      if (!isObject(body.value) || typeof body.value.localOnly !== "boolean") {
        return Response.json({ error: "localOnly boolean required" }, { status: 400 });
      }
      storeSetLocalOnly(itemId, body.value.localOnly);
      if (!body.value.localOnly) scheduleKeyExchange();
      emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "remove" && req.method === "POST") {
      const body = await readJson(req, 16 * 1024);
      if (!body.ok) return body.response;
      const scope = isObject(body.value) && body.value.scope === "everywhere" ? "everywhere" : "here";
      if (binding) { delete local.bindings[uid]; writeLocal(); await deleteEngineCred(binding.credentialID); }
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
    if (!isObject(value) || typeof value.localOnly !== "boolean") {
      return Response.json({ error: "localOnly boolean required" }, { status: 400 });
    }
    const id = activeItemId(integrationID);
    const existing = shared.getItem(id);
    if (existing) {
      if (existing.localOnly !== value.localOnly) {
        storeSetLocalOnly(id, value.localOnly);
        emitChanged();
      }
      return Response.json({ ok: true });
    }
    if (value.localOnly) {
      const activeCred = lastActive[integrationID] ?? null;
      const bound = activeCred ? bindingByCredential(activeCred) : null;
      if (bound && bound.binding.integrationID === integrationID) {
        const metaItem = shared.getItem(accountItemId(bound.uid));
        const meta = metaItem ? normalizeMeta(metaItem.value) : null;
        storePut(id, { account: bound.uid, label: meta?.label ?? null, suffix: meta?.suffix ?? null }, { localOnly: true });
        emitChanged();
      }
    }
    return Response.json({ ok: true });
  }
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
      if (!peer || peer.encrypted !== true || opts.trusted !== true) return Response.json({ error: "encrypted link required" }, { status: 403 });
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      try {
        const body = await readJson(req, MAX_SHARED_PEER_BODY_BYTES);
        if (!body.ok) return body.response;
        if (path === "/api/webui/shared-accounts/peer/keys") return await enqueueWork(() => receiveKeys(peer.id, body.value));
        return Response.json({ error: "not found" }, { status: 404 });
      } catch { return Response.json({ error: "accounts error" }, { status: 500 }); }
    }
    if (opts.trusted || peer) return Response.json({ error: "forbidden" }, { status: 403 });
    try {
      if (path === "/api/webui/shared-accounts" && method === "GET") return Response.json(await getSnapshotPayload());
      if (path === "/api/webui/shared-accounts/refresh" && method === "POST") {
        await enqueueWork(async () => { await reconcileEngine("engine"); await applySwitches(); });
        return Response.json({ ok: true });
      }
      if (path === "/api/webui/shared-accounts/sync" && method === "POST") {
        const body = await readJson(req, 16 * 1024);
        if (!body.ok) return body.response;
        const peerId = isObject(body.value) && typeof body.value.peerId === "string" ? body.value.peerId : undefined;
        await shared.syncNow(peerId);
        scheduleKeyExchange(peerId);
        return Response.json({ ok: true });
      }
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
  return { handleRequest, onPeerLink, onPeerClose, onPeerRemoved, onEngineEvent, onSharedChange, initialize };
}
