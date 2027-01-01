/**
 * Accounts HTTP routes and snapshot views, split out of accounts.ts to keep
 * the key/consent core small. All key work still lives in accounts.ts.
 */
import type { PeerIdentity } from "./machines/index";
import type { SharedSettingsManager } from "./sharedSettings/sync";
import type { SharedItem } from "./sharedSettings/store";
import { readJsonLimited } from "./sharedSettings/routes";
import { MAX_SHARED_PEER_BODY_BYTES, isNeverHereMarker } from "./sharedSettings/contract";
import {
  ACCOUNT_UID_RE,
  accountItemId,
  accountMetaWithoutHint,
  activeItemId,
  compareAccountWinner,
  isShareableKeyValue,
  normalizeAccountActiveValue as normalizeActive,
  normalizeAccountMetaValue as normalizeMeta,
  parseActiveItemId,
  safeAccountId,
  safeAccountLabel,
  type AccountActiveValue,
  type AccountBinding,
  type AccountMetaValue,
  type AccountsLocal,
} from "./accountsContract";
import type { AccountsDeps } from "./accounts";

export interface EngineCredential {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: { type: string; key?: string; metadata?: unknown; configuration?: unknown; [k: string]: unknown };
}

export interface AccountsRoutesContext {
  deps: AccountsDeps;
  shared: SharedSettingsManager;
  selfId: () => string;
  local: AccountsLocal;
  getLastActive: () => Record<string, string | null>;
  setLastActive: (v: Record<string, string | null>) => void;
  isChecking: () => boolean;
  isEngineReady: () => boolean;
  setEngineReady: (v: boolean) => void;
  maybeRefreshFromSnapshot: () => Promise<void> | null;
  mergeAliases: () => Map<string, string>;
  liveAccounts: (aliases?: Map<string, string>) => Map<string, { item: SharedItem; meta: AccountMetaValue }>;
  originAllowed: (item: SharedItem) => boolean;
  originName: (id: string) => string;
  peerConsent: (peerId: string) => { local: boolean; peer: boolean };
  bindingByCredential: (credId: string) => { uid: string; binding: AccountBinding } | null;
  listCredentials: () => Promise<EngineCredential[] | null>;
  enqueueWork: <T>(fn: () => Promise<T>) => Promise<T>;
  reconcileEngine: (mode: "init" | "engine" | "shared") => Promise<boolean>;
  applySwitches: () => Promise<void>;
  scheduleKeyExchange: (peerId?: string, delay?: number) => void;
  emitChanged: () => void;
  writeLocal: () => void;
  storePut: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem;
  storeDelete: (id: string, opts?: { localOnly?: boolean }) => SharedItem;
  storeSetLocalOnly: (id: string, localOnly: boolean) => SharedItem;
  addPendingDelete: (uid: string, binding: AccountBinding) => boolean;
  deleteEngineCred: (credId: string) => Promise<boolean>;
  activateEngineCred: (credId: string) => Promise<boolean>;
  patchEngineLabel: (credId: string, label: string) => Promise<boolean>;
  addApplying: (delta: number) => void;
  updateActiveLabels: (uid: string, meta: AccountMetaValue) => void;
  scrubSecrets: (text: string, secrets: string[]) => string;
  receiveKeys: (senderId: string, body: unknown) => Promise<Response>;
  handlePeerAgree: (senderId: string, body: unknown) => Promise<Response>;
  agreeRoute: (req: Request) => Promise<Response>;
  credentialKnownMissing: (credId: string) => boolean;
  requestPeerKey: (uid: string, peerId: string) => Promise<Response>;
  handlePeerKeyRequest: (senderId: string) => Promise<Response>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const hasOwn = <T,>(map: Record<string, T>, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);
const getOwn = <T,>(map: Record<string, T>, key: string): T | undefined => (hasOwn(map, key) ? map[key] : undefined);
const MAX_LABEL = 120;

function resolveUid(aliases: Map<string, string>, uid: string): string {
  let cur = uid;
  for (let i = 0; i < 8; i++) {
    const next = aliases.get(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}

export function createAccountsRoutes(ctx: AccountsRoutesContext): {
  accountView: (uid: string, item: SharedItem, meta: AccountMetaValue, isActive: boolean) => Record<string, unknown>;
  handleRequest: (req: Request, url: URL, opts: { trusted: boolean; peer?: PeerIdentity }) => Promise<Response | null>;
} {
  const { deps, shared, selfId, local } = ctx;

  function accountView(uid: string, item: SharedItem, meta: AccountMetaValue, isActive: boolean): Record<string, unknown> {
    const binding = getOwn(local.bindings, uid);
    const origin = item.origin;
    const keyMissing = !!binding && ctx.credentialKnownMissing(binding.credentialID);
    return {
      uid, integrationID: meta.integrationID, label: meta.label, suffix: meta.suffix ?? "",
      localOnly: item.localOnly, active: isActive && !!binding && !keyMissing, keyMissing,
      createdAt: meta.createdAt, keyRev: meta.keyRev,
      rev: { ...item.rev }, origin, originName: origin === selfId() ? null : ctx.originName(origin),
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
    const keyMissing = !!(targetBinding && ctx.credentialKnownMissing(targetBinding.credentialID));
    const missing = !!(targetUid && (!targetBinding || !targetEntry || keyMissing));
    const origin = item.origin;
    return {
      integrationID, targetUid,
      targetLabel: targetEntry?.meta.label ?? value?.label ?? null,
      targetSuffix: targetEntry?.meta.suffix ?? value?.suffix ?? null,
      localOnly: item.localOnly, deleted: item.deleted, missing, keyMissing,
      origin, originName: origin === selfId() ? null : ctx.originName(origin),
      rev: { ...item.rev }, updatedAt: item.updatedAt,
      backups: item.backups.map((b: SharedItem["backups"][number]) => {
        const bv = normalizeActive(b.value);
        return { targetLabel: bv?.label ?? null, targetSuffix: bv?.suffix ?? null, deleted: b.deleted, origin: b.origin, updatedAt: b.updatedAt };
      }),
    };
  }
  function activeUidFor(binding: AccountBinding): string | null {
    const live = ctx.liveAccounts();
    for (const [uid, b] of Object.entries(local.bindings)) {
      if (b.credentialID !== binding.credentialID) continue;
      if (live.has(uid)) return uid;
    }
    return null;
  }
  async function getSnapshotPayload(): Promise<Record<string, unknown>> {
    const pending = ctx.maybeRefreshFromSnapshot();
    if (pending) await Promise.race([pending.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 100))]);
    const aliases = ctx.mergeAliases();
    const live = ctx.liveAccounts(aliases);
    const lastActive = ctx.getLastActive();
    const activeUidByIntegration = new Map<string, string>();
    for (const [uid, binding] of Object.entries(local.bindings)) {
      const entry = live.get(uid);
      if (!entry || lastActive[entry.meta.integrationID] !== binding.credentialID) continue;
      const prev = activeUidByIntegration.get(entry.meta.integrationID);
      if (!prev) { activeUidByIntegration.set(entry.meta.integrationID, uid); continue; }
      const prevEntry = live.get(prev)!;
      if (compareAccountWinner(uid, entry.meta, prev, prevEntry.meta, entry.item.localOnly, prevEntry.item.localOnly) < 0) activeUidByIntegration.set(entry.meta.integrationID, uid);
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
      if (!parsed || item.deleted || isNeverHereMarker(item) || !ctx.originAllowed(item)) continue;
      switches[parsed.integrationID] = switchView(parsed.integrationID, item, live, aliases);
    }
    const peers = deps.listDirectPeers().map((p) => {
      const peer = shared.getPeer(p.id);
      const { local: lc, peer: pc } = ctx.peerConsent(p.id);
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
      checking: ctx.isChecking(), engineReady: ctx.isEngineReady(), warnings: [...local.warnings],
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
    const existing = await ctx.listCredentials();
    if (existing) {
      const liveNow = ctx.liveAccounts();
      for (const same of existing) {
        if (same.integrationID !== integrationID || !isShareableKeyValue(same.value) || same.value.key !== key) continue;
        const owner = ctx.bindingByCredential(same.id);
        const entry = owner ? liveNow.get(owner.uid) : undefined;
        if (owner && entry) {
          return Response.json({ ok: true, existing: true, account: accountView(owner.uid, entry.item, entry.meta, activeUidFor(owner.binding) === owner.uid) });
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
      return Response.json({ error: ctx.scrubSecrets(err instanceof Error ? err.message : String(err), [key]) || "engine unreachable" }, { status: 502 });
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
      return Response.json({ error: ctx.scrubSecrets(msg, [key]) }, { status: engineRes.status });
    }
    let newCred: EngineCredential | undefined;
    for (let attempt = 0; attempt < 8 && !newCred; attempt++) {
      const creds = await ctx.listCredentials();
      newCred = creds?.find((c) => !before.has(c.id) && c.integrationID === integrationID && isShareableKeyValue(c.value) && c.value.key === key);
      if (!newCred) await new Promise((r) => setTimeout(r, 80));
    }
    await ctx.enqueueWork(async () => {
      if (await ctx.reconcileEngine("engine")) ctx.setEngineReady(true);
      if (await ctx.reconcileEngine("shared")) ctx.setEngineReady(true);
      await ctx.applySwitches();
    });
    ctx.scheduleKeyExchange();
    ctx.emitChanged();
    const uid = newCred ? ctx.bindingByCredential(newCred.id)?.uid : undefined;
    const entry = uid ? ctx.liveAccounts().get(uid) : undefined;
    const account = uid && entry ? accountView(uid, entry.item, entry.meta, activeUidFor(local.bindings[uid]!) === uid) : null;
    return Response.json({ ok: true, account });
  }
  async function accountRoute(req: Request, rawUid: string, action: string): Promise<Response> {
    if (!ACCOUNT_UID_RE.test(rawUid)) return Response.json({ error: "unknown account" }, { status: 404 });
    const uid = resolveUid(ctx.mergeAliases(), rawUid);
    const itemId = accountItemId(uid);
    const item = shared.getItem(itemId);
    const meta = item && !item.deleted && !isNeverHereMarker(item) ? normalizeMeta(item.value) : null;
    if (!item || item.deleted || !meta || !meta.integrationID) return Response.json({ error: "unknown account" }, { status: 404 });
    const binding = getOwn(local.bindings, uid);
    if (action === "get-key" && req.method === "POST") {
      if (!binding) return Response.json({ error: "account key not on this machine" }, { status: 409 });
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      let peerId = isObject(body.value) && typeof body.value.peerId === "string" ? safeAccountId(body.value.peerId) : null;
      if (!peerId && item.origin && item.origin !== selfId() && deps.getPeerLinkInfo(item.origin).known) peerId = item.origin;
      if (!peerId) {
        const candidates = deps.listDirectPeers().filter((p) => {
          const c = ctx.peerConsent(p.id);
          return c.local && c.peer;
        });
        peerId = candidates.find((p) => p.online)?.id ?? candidates[0]?.id ?? null;
      }
      if (!peerId) return Response.json({ error: "no machine to get this key from" }, { status: 409 });
      return ctx.requestPeerKey(uid, peerId);
    }
    if (action === "activate" && req.method === "POST") {
      if (!binding) return Response.json({ error: "account key not on this machine" }, { status: 409 });
      if (ctx.credentialKnownMissing(binding.credentialID)) return Response.json({ error: "key missing on this machine" }, { status: 409 });
      if (!(await ctx.activateEngineCred(binding.credentialID))) {
        await ctx.listCredentials();
        const missingNow = ctx.credentialKnownMissing(binding.credentialID);
        return Response.json({ error: missingNow ? "key missing on this machine" : "activate failed" }, { status: missingNow ? 409 : 502 });
      }
      ctx.setLastActive({ ...ctx.getLastActive(), [meta.integrationID]: binding.credentialID });
      const current = shared.getItem(activeItemId(meta.integrationID));
      const value: AccountActiveValue = { account: uid, label: meta.label, suffix: meta.suffix ?? null };
      const cur = current && !current.deleted ? normalizeActive(current.value) : null;
      const same = cur?.account === uid && cur?.label === meta.label && (cur?.suffix ?? null) === (meta.suffix ?? null);
      if (!same) ctx.storePut(activeItemId(meta.integrationID), value);
      ctx.emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "relabel" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      const label = isObject(body.value) ? safeAccountLabel(body.value.label) : null;
      if (!label) return Response.json({ error: "label required" }, { status: 400 });
      if (binding) {
        ctx.addApplying(1);
        let ok = false;
        try { ok = await ctx.patchEngineLabel(binding.credentialID, label); } finally { ctx.addApplying(-1); }
        if (!ok) return Response.json({ error: "rename failed" }, { status: 502 });
      }
      const nextMeta: AccountMetaValue = { ...accountMetaWithoutHint(meta), label };
      ctx.storePut(itemId, nextMeta);
      ctx.updateActiveLabels(uid, nextMeta);
      ctx.emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "local-only" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      if (!isObject(body.value) || typeof body.value.localOnly !== "boolean") return Response.json({ error: "localOnly boolean required" }, { status: 400 });
      ctx.storeSetLocalOnly(itemId, body.value.localOnly);
      if (!body.value.localOnly) ctx.scheduleKeyExchange();
      ctx.emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "remove" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      const scope = isObject(body.value) && body.value.scope === "everywhere" ? "everywhere" : "here";
      const aliases = ctx.mergeAliases();
      const losers = [...aliases.entries()].filter(([, winner]) => winner === uid).map(([loser]) => loser);
      const removedUids = [uid, ...losers];
      const deletedCreds = new Set<string>();
      for (const targetUid of removedUids) {
        const b = getOwn(local.bindings, targetUid);
        if (b) {
          if (ctx.addPendingDelete(targetUid, b)) ctx.writeLocal();
          delete local.bindings[targetUid];
          if (!deletedCreds.has(b.credentialID)) {
            deletedCreds.add(b.credentialID);
            await ctx.deleteEngineCred(b.credentialID);
          }
        }
        if (targetUid !== uid) {
          delete local.merged[targetUid];
          ctx.storeDelete(accountItemId(targetUid), { localOnly: true });
        }
      }
      ctx.writeLocal();
      if (scope === "here") ctx.storeDelete(itemId, { localOnly: true });
      else {
        const sw = shared.getItem(activeItemId(meta.integrationID));
        if (sw && !sw.deleted && normalizeActive(sw.value)?.account === uid) ctx.storeDelete(activeItemId(meta.integrationID));
        ctx.storeDelete(itemId);
      }
      if (await ctx.reconcileEngine("shared")) ctx.setEngineReady(true);
      ctx.emitChanged();
      return Response.json({ ok: true });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
  async function switchLocalOnlyRoute(value: unknown, integrationID: string): Promise<Response> {
    if (!isObject(value) || typeof value.localOnly !== "boolean") return Response.json({ error: "localOnly boolean required" }, { status: 400 });
    const id = activeItemId(integrationID);
    const existing = shared.getItem(id);
    if (existing) {
      if (existing.localOnly !== value.localOnly) { ctx.storeSetLocalOnly(id, value.localOnly); ctx.emitChanged(); }
      return Response.json({ ok: true });
    }
    if (value.localOnly) {
      const activeCred = ctx.getLastActive()[integrationID] ?? null;
      const bound = activeCred ? ctx.bindingByCredential(activeCred) : null;
      if (bound && bound.binding.integrationID === integrationID) {
        const meta = ctx.liveAccounts().get(bound.uid)?.meta;
        ctx.storePut(id, { account: bound.uid, label: meta?.label ?? null, suffix: meta?.suffix ?? null }, { localOnly: true });
        ctx.emitChanged();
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
    if (!(await ctx.activateEngineCred(binding.credentialID))) return Response.json({ error: "undo failed" }, { status: 502 });
    const prevMeta = ctx.liveAccounts().get(notice.previousUid)?.meta;
    ctx.storePut(activeItemId(notice.integrationID), {
      account: notice.previousUid,
      label: prevMeta?.label ?? notice.previousLabel,
      suffix: prevMeta?.suffix ?? notice.previousSuffix,
    }, { localOnly: true });
    ctx.setLastActive({ ...ctx.getLastActive(), [notice.integrationID]: binding.credentialID });
    local.switchNotices = local.switchNotices.filter((n) => n.id !== notice.id);
    ctx.writeLocal();
    ctx.emitChanged();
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
        if (path === "/api/webui/shared-accounts/peer/keys") return await ctx.enqueueWork(() => ctx.receiveKeys(peer.id, body.value));
        if (path === "/api/webui/shared-accounts/peer/agree") return await ctx.handlePeerAgree(peer.id, body.value);
        if (path === "/api/webui/shared-accounts/peer/request-keys") return await ctx.handlePeerKeyRequest(peer.id);
        return Response.json({ error: "not found" }, { status: 404 });
      } catch { return Response.json({ error: "accounts error" }, { status: 500 }); }
    }
    if (opts.trusted || peer) return Response.json({ error: "forbidden" }, { status: 403 });
    try {
      if (path === "/api/webui/shared-accounts" && method === "GET") return Response.json(await getSnapshotPayload());
      if (path === "/api/webui/shared-accounts/refresh" && method === "POST") {
        let ok = false;
        await ctx.enqueueWork(async () => {
          ok = await ctx.reconcileEngine("engine");
          ctx.setEngineReady(ok);
          if (ok) await ctx.applySwitches();
        });
        ctx.emitChanged();
        return Response.json({ ok: true, engineReady: ok });
      }
      if (path === "/api/webui/shared-accounts/sync" && method === "POST") {
        const body = await readJsonLimited(req, 16 * 1024, true);
        if (!body.ok) return body.response;
        const peerId = isObject(body.value) && typeof body.value.peerId === "string" ? body.value.peerId : undefined;
        await shared.syncNow(peerId);
        ctx.scheduleKeyExchange(peerId);
        return Response.json({ ok: true });
      }
      if (path === "/api/webui/shared-accounts/consent" && method === "POST") return await ctx.agreeRoute(req);
      if (path === "/api/webui/shared-accounts/switch/undo" && method === "POST") return await undoRoute(req);
      if (path === "/api/webui/shared-accounts/key" && method === "POST") return connectKeyRoute(req);
      if (path === "/api/webui/shared-accounts/switch/local-only" && method === "POST") {
        const body = await readJsonLimited(req, 16 * 1024, true);
        if (!body.ok) return body.response;
        const integrationID = isObject(body.value) ? safeAccountId(body.value.integrationID) : null;
        if (!integrationID) return Response.json({ error: "integrationID required" }, { status: 400 });
        return switchLocalOnlyRoute(body.value, integrationID);
      }
      const accMatch = /^\/api\/webui\/shared-accounts\/account\/([^/]+)\/(activate|relabel|local-only|remove|get-key)$/.exec(path);
      if (accMatch) {
        if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
        let uid: string;
        try { uid = decodeURIComponent(accMatch[1]!); } catch { return Response.json({ error: "invalid account id" }, { status: 400 }); }
        return await ctx.enqueueWork(() => accountRoute(req, uid, accMatch[2]!));
      }
      if (path.startsWith("/api/webui/shared-accounts")) return Response.json({ error: "not found" }, { status: 404 });
    } catch (err) {
      const msg = ctx.scrubSecrets(err instanceof Error ? err.message : String(err), []);
      return Response.json({ error: msg || "accounts error" }, { status: 500 });
    }
    return null;
  }
  return { accountView, handleRequest };
}
