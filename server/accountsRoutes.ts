/** Accounts HTTP routes and snapshot views (key work lives in accounts.ts). */
import type { PeerIdentity } from "./machines/index";
import type { SharedSettingsManager } from "./sharedSettings/sync";
import type { SharedItem } from "./sharedSettings/store";
import { readJsonLimited } from "./sharedSettings/routes";
import { MAX_SHARED_PEER_BODY_BYTES, isNeverHereMarker } from "./sharedSettings/contract";
import { accountUid } from "./accountId";
import {
  ACCOUNT_LIMIT, accountItemId, activeItemId, isShareableKeyValue,
  normalizeAccountActiveValue as normalizeActive, normalizeAccountMetaValue as normalizeMeta,
  parseAccountItemId, parseActiveItemId, safeAccountId, safeAccountLabel, safeUid,
  type AccountActiveValue, type AccountMetaValue, type AccountsLocal,
} from "./accountsContract";
import type { AccountsDeps, EngineCredential, UidInfo } from "./accounts";

export interface AccountsRoutesContext {
  deps: AccountsDeps; shared: SharedSettingsManager; selfId: () => string; local: AccountsLocal;
  isChecking: () => boolean; isEngineReady: () => boolean; setEngineReady: (v: boolean) => void;
  maybeRefreshFromSnapshot: () => Promise<void> | null;
  originAllowed: (item: SharedItem) => boolean; originName: (id: string) => string; peerConsent: (peerId: string) => { local: boolean; peer: boolean };
  listCredentials: () => Promise<EngineCredential[] | null>; syncActiveBaseline: (integrationID: string) => Promise<void>; enqueueWork: <T>(fn: () => Promise<T>) => Promise<T>;
  reconcileEngine: (mode: "init" | "engine" | "shared") => Promise<boolean>; applySwitches: () => Promise<void>;
  scheduleKeyExchange: (peerId?: string, delay?: number) => void; emitChanged: () => void; writeLocal: () => void;
  storePut: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem; storeDelete: (id: string, opts?: { localOnly?: boolean }) => SharedItem;
  storeSetLocalOnly: (id: string, localOnly: boolean) => SharedItem; addPendingDelete: (uid: string, credentialIDs: string[], integrationID?: string) => boolean;
  markRemoved: (uid: string) => boolean; restoreAccount: (uid: string, labelOverride?: string | null) => Promise<boolean>;
  deleteHere: (uid: string) => Promise<Response>; deleteEngineCred: (credId: string) => Promise<boolean>;
  activateEngineCred: (credId: string) => Promise<boolean>; patchEngineLabel: (credId: string, label: string) => Promise<boolean>;
  addApplying: (delta: number) => void; scrubSecrets: (text: string, secrets: string[]) => string;
  receiveKeys: (senderId: string, body: unknown) => Promise<Response>; handlePeerAgree: (senderId: string, body: unknown) => Promise<Response>;
  agreeRoute: (req: Request) => Promise<Response>; handlePeerKeyRequest: (senderId: string, body: unknown) => Promise<Response>;
  requestPeerKey: (uid: string, peerId: string) => Promise<Response>; removeHere: (uid: string) => Promise<Response>;
  removeEverywhere: (uid: string, meta: AccountMetaValue) => Promise<Response>; getUidInfo: (uid: string) => UidInfo | undefined;
  hasKeyForUid: (uid: string) => boolean; cacheLoaded: () => boolean; getActiveUid: (integrationID: string) => string | null;
  activateUid: (uid: string) => Promise<{ ok: true } | { ok: false; status: number; error: string }>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const MAX_LABEL = 120;

export function createAccountsRoutes(ctx: AccountsRoutesContext): {
  handleRequest: (req: Request, url: URL, opts: { trusted: boolean; peer?: PeerIdentity }) => Promise<Response | null>;
} {
  const { deps, shared, selfId, local } = ctx;
  const isLive = (item: SharedItem | undefined): item is SharedItem => !!item && !item.deleted && !isNeverHereMarker(item);

  function accountView(uid: string, item: SharedItem, meta: AccountMetaValue, isActive: boolean): Record<string, unknown> {
    const keyMissing = ctx.cacheLoaded() && !ctx.hasKeyForUid(uid);
    return { uid, integrationID: meta.integrationID, label: meta.label, suffix: meta.suffix ?? "",
      localOnly: item.localOnly, active: isActive && !keyMissing, keyMissing, createdAt: meta.createdAt, rev: { ...item.rev },
      origin: item.origin, originName: item.origin === selfId() ? null : ctx.originName(item.origin), updatedAt: item.updatedAt };
  }
  function switchView(integrationID: string, item: SharedItem, live: Map<string, { item: SharedItem; meta: AccountMetaValue }>): Record<string, unknown> {
    const rawUid = normalizeActive(item.value)?.account ?? null;
    const targetEntry = rawUid ? live.get(rawUid) : undefined;
    const keyMissing = !!(rawUid && ctx.cacheLoaded() && !ctx.hasKeyForUid(rawUid));
    return { integrationID, targetUid: rawUid, targetLabel: targetEntry?.meta.label ?? null, targetSuffix: targetEntry?.meta.suffix ?? null,
      localOnly: item.localOnly, deleted: false, missing: !!(rawUid && (!targetEntry || keyMissing)), keyMissing,
      origin: item.origin, originName: item.origin === selfId() ? null : ctx.originName(item.origin), rev: { ...item.rev }, updatedAt: item.updatedAt };
  }
  async function getSnapshotPayload(): Promise<Record<string, unknown>> {
    const pending = ctx.maybeRefreshFromSnapshot();
    if (pending) await Promise.race([pending.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 100))]);
    const live = new Map<string, { item: SharedItem; meta: AccountMetaValue }>();
    const removedHereLive = new Set<string>();
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || !isLive(item) || !ctx.originAllowed(item)) continue;
      const meta = normalizeMeta(item.value);
      if (meta && meta.integrationID) live.set(parsed.uid, { item, meta });
      if (item.localOnly && typeof local.removed[parsed.uid] === "number") removedHereLive.add(parsed.uid);
    }
    const accounts: Array<Record<string, unknown>> = [];
    for (const [uid, entry] of live) {
      if (removedHereLive.has(uid) && ctx.hasKeyForUid(uid)) continue;
      accounts.push(accountView(uid, entry.item, entry.meta, ctx.getActiveUid(entry.meta.integrationID) === uid));
    }
    accounts.sort((a, b) => String(a.integrationID).localeCompare(String(b.integrationID)) || String(a.label).localeCompare(String(b.label)) || String(a.uid).localeCompare(String(b.uid)));
    const switches: Record<string, unknown> = {};
    for (const { id, item } of shared.listItems()) {
      const parsed = parseActiveItemId(id);
      if (!parsed || !isLive(item) || !ctx.originAllowed(item)) continue;
      if (!normalizeActive(item.value)) continue;
      switches[parsed.integrationID] = switchView(parsed.integrationID, item, live);
    }
    const removedAccounts: Array<Record<string, unknown>> = [];
    const leftoverKeys: Array<Record<string, unknown>> = [];
    const machine = deps.selfName?.() ?? "this machine";
    for (const { id, item } of shared.listItems()) {
      const parsed = parseAccountItemId(id);
      if (!parsed || isNeverHereMarker(item) || !ctx.originAllowed(item)) continue;
      const uid = parsed.uid;
      const isTombstone = item.deleted;
      const isRemovedHere = !item.deleted && item.localOnly && typeof local.removed[uid] === "number";
      if (!isTombstone && !isRemovedHere) continue;
      let meta = !item.deleted ? normalizeMeta(item.value) : null;
      if (!meta) {
        for (const b of item.backups) { if (b.deleted) continue; const m = normalizeMeta(b.value); if (m && m.integrationID) { meta = m; break; } }
      }
      if (!meta) continue;
      const removedAt = local.removed[uid] ?? item.updatedAt;
      removedAccounts.push({ uid, integrationID: meta.integrationID, label: meta.label, suffix: meta.suffix ?? "", removedAt });
      const info = ctx.getUidInfo(uid);
      if (!info || !ctx.hasKeyForUid(uid)) continue;
      const pending = new Set<string>();
      for (const p of local.pendingDeletes) if (p.uid === uid) for (const cid of p.credentialIDs) pending.add(cid);
      if (info.credentials.every((c) => pending.has(c.id))) continue;
      leftoverKeys.push({
        uid, integrationID: meta.integrationID, label: meta.label, suffix: meta.suffix ?? "",
        removedAt, removedHere: isRemovedHere, machine,
      });
    }
    const peers = deps.listDirectPeers().map((p) => {
      const peer = shared.getPeer(p.id);
      const { local: lc, peer: pc } = ctx.peerConsent(p.id);
      return {
        id: p.id, name: p.name, online: p.online, encrypted: p.online ? p.encrypted : (peer?.encrypted ?? false),
        localConsent: lc, peerConsent: pc, needsConsent: !(lc && pc),
        status: peer?.status ?? (p.online ? (p.encrypted ? "ok" : "unencrypted") : "offline"),
        settingsReviewPending: !!(peer?.pendingReview && !peer?.reviewed), lastSyncAt: null,
        signins: local.peerSignins[p.id]?.list ?? null,
      };
    });
    return {
      selfId: selfId(), accounts, switches, peers, signins: local.localSignins, checking: ctx.isChecking(),
      engineReady: ctx.isEngineReady(), warnings: [...local.warnings], switchNotices: [...local.switchNotices], removedAccounts, leftoverKeys,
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
    if (key.length > 16384) return Response.json({ error: "key is too long" }, { status: 400 });
    const uid = accountUid(integrationID, key);
    const before = shared.getItem(accountItemId(uid));
    const wasTomb = !!before && before.deleted && !isNeverHereMarker(before);
    const wasRemovedHere = !!before && isLive(before) && before.localOnly && typeof local.removed[uid] === "number";
    const existing = await ctx.listCredentials();
    const current = shared.getItem(accountItemId(uid));
    if (!isLive(current)) {
      const liveCount = shared.listItems().filter(({ id, item }) => { const p = parseAccountItemId(id); return !!p && isLive(item); }).length;
      if (liveCount >= ACCOUNT_LIMIT) return Response.json({ error: `You can have at most ${ACCOUNT_LIMIT} key accounts.` }, { status: 400 });
    }
    const same = existing?.find((c) => c.integrationID === integrationID && isShareableKeyValue(c.value) && c.value.key === key);
    if (same && isLive(current) && !wasRemovedHere) {
      const meta = normalizeMeta(current.value)!;
      return Response.json({ ok: true, existing: true, account: accountView(uid, current, meta, ctx.getActiveUid(integrationID) === uid) });
    }
    if (same && label) await ctx.patchEngineLabel(same.id, label);
    if (!same) {
      let engineRes: Response;
      try {
        engineRes = await deps.engineRequest(`/api/integration/${encodeURIComponent(integrationID)}/connect/key`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ key, answer: b?.answer ?? null, label }),
        });
      } catch (err) {
        return Response.json({ error: ctx.scrubSecrets(err instanceof Error ? err.message : String(err), [key]) || "engine unreachable" }, { status: 502 });
      }
      if (engineRes.ok) await ctx.syncActiveBaseline(integrationID);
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
    }
    await ctx.enqueueWork(async () => {
      if (await ctx.reconcileEngine("engine")) ctx.setEngineReady(true);
      if (wasTomb || wasRemovedHere) {
        await ctx.restoreAccount(uid, label);
        if (await ctx.reconcileEngine("shared")) ctx.setEngineReady(true);
      } else if (await ctx.reconcileEngine("shared")) ctx.setEngineReady(true);
      await ctx.applySwitches();
    });
    ctx.scheduleKeyExchange();
    ctx.emitChanged();
    const updated = shared.getItem(accountItemId(uid));
    const meta = isLive(updated) ? normalizeMeta(updated.value) : null;
    return Response.json({
      ok: true,
      account: isLive(updated) && meta ? accountView(uid, updated, meta, ctx.getActiveUid(integrationID) === uid) : null,
    });
  }
  async function accountRoute(req: Request, rawUid: string, action: string): Promise<Response> {
    const uid = safeUid(rawUid);
    if (!uid) return Response.json({ error: "unknown account" }, { status: 404 });
    const itemId = accountItemId(uid);
    const item = shared.getItem(itemId);
    if (!item || isNeverHereMarker(item)) return Response.json({ error: "unknown account" }, { status: 404 });
    if (action === "add-back" && req.method === "POST") {
      const ok = await ctx.restoreAccount(uid);
      return ok ? Response.json({ ok: true }) : Response.json({ error: "key is not on this machine" }, { status: 409 });
    }
    if (action === "delete-here" && req.method === "POST") return await ctx.deleteHere(uid);
    if (action === "get-key" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      let peerId = isObject(body.value) && typeof body.value.peerId === "string" ? safeAccountId(body.value.peerId) : null;
      if (!peerId) {
        const direct = deps.listDirectPeers();
        const consented = direct.filter((p) => { const c = ctx.peerConsent(p.id); return c.local && c.peer; });
        peerId = consented.find((p) => p.id === item.origin && p.online)?.id ?? consented.find((p) => p.online)?.id ?? consented[0]?.id ?? null;
      }
      if (!peerId) return Response.json({ error: "accounts are not shared with that machine" }, { status: 409 });
      return ctx.requestPeerKey(uid, peerId);
    }
    const meta = isLive(item) ? normalizeMeta(item.value) : null;
    if (!isLive(item) || !meta || !meta.integrationID) return Response.json({ error: "unknown account" }, { status: 404 });
    if (action === "activate" && req.method === "POST") {
      const res = await ctx.activateUid(uid);
      return res.ok ? Response.json({ ok: true }) : Response.json({ error: res.error }, { status: res.status });
    }
    if (action === "relabel" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      const label = isObject(body.value) ? safeAccountLabel(body.value.label) : null;
      if (!label) return Response.json({ error: "label required" }, { status: 400 });
      const info = ctx.getUidInfo(uid);
      ctx.addApplying(1);
      try {
        if (info) for (const c of info.credentials) {
          if (!(await ctx.patchEngineLabel(c.id, label))) return Response.json({ error: "rename failed" }, { status: 502 });
        }
      } finally { ctx.addApplying(-1); }
      ctx.storePut(itemId, { ...meta, label });
      ctx.emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "local-only" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      if (!isObject(body.value) || typeof body.value.localOnly !== "boolean") return Response.json({ error: "localOnly boolean required" }, { status: 400 });
      if (body.value.localOnly === false && ctx.getUidInfo(uid)?.shareable === false) {
        return Response.json({ error: "Keys shorter than 16 characters stay only on this machine." }, { status: 409 });
      }
      ctx.storeSetLocalOnly(itemId, body.value.localOnly);
      if (!body.value.localOnly) ctx.scheduleKeyExchange();
      ctx.emitChanged();
      return Response.json({ ok: true });
    }
    if (action === "remove" && req.method === "POST") {
      const body = await readJsonLimited(req, 16 * 1024, true);
      if (!body.ok) return body.response;
      const scope = isObject(body.value) && body.value.scope === "everywhere" ? "everywhere" : "here";
      return scope === "here" ? await ctx.removeHere(uid) : await ctx.removeEverywhere(uid, meta);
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
      const uid = ctx.getActiveUid(integrationID);
      if (uid && isLive(shared.getItem(accountItemId(uid)))) {
        ctx.storePut(id, { account: uid } satisfies AccountActiveValue, { localOnly: true });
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
      : integrationID ? [...local.switchNotices].reverse().find((n) => n.integrationID === integrationID) : undefined;
    if (!notice) return Response.json({ error: "notice not found" }, { status: 404 });
    if (!notice.previousUid) return Response.json({ error: "no previous account to undo to" }, { status: 409 });
    const res = await ctx.activateUid(notice.previousUid);
    if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
    ctx.storePut(activeItemId(notice.integrationID), { account: notice.previousUid } satisfies AccountActiveValue, { localOnly: true });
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
        if (path === "/api/webui/shared-accounts/peer/request-keys") return await ctx.handlePeerKeyRequest(peer.id, body.value);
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
      const accMatch = /^\/api\/webui\/shared-accounts\/account\/([^/]+)\/(activate|relabel|local-only|remove|get-key|add-back|delete-here)$/.exec(path);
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
  return { handleRequest };
}
