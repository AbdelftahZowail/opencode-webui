#!/usr/bin/env bun
/**
 * Shared key accounts check (in-process; no real server/engine/live state).
 * Model: deterministic account id from the key (integrationID + sha256 prefix);
 * shared store owns metadata/switches/tombstones; engine credentials are hashed
 * from the live engine list; no merge, aliases, keyRev, retired ids or GC.
 */
import { createHash, createHmac } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings } from "../../server/sharedSettings/sync";
import { createAccounts, accountUid } from "../../server/accounts";
import * as contract from "../../server/sharedSettings/contract";
import * as accountContract from "../../server/accountsContract";
import { emptySharedState, saveSharedState } from "../../server/sharedSettings/store";
import { applyReviewDecisions, mergeIncomingWireItems } from "../../server/sharedSettings/merge";

const SCRATCH = mkdtempSync(join(tmpdir(), "webui-accounts-check-"));
let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) { passed++; console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`); }
  else { failed++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(desc: string, fn: () => boolean | Promise<boolean>, timeout = 7000): Promise<boolean> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(25);
  }
  console.log(`WAIT TIMEOUT ${desc}`);
  return false;
}

interface Cred {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: Record<string, unknown> & { type: string; key?: string };
}
interface Node {
  id: string;
  file: string;
  shared: ReturnType<typeof createSharedSettings>;
  accounts: ReturnType<typeof createAccounts>;
  peers: Map<string, { id: string; name: string; online: boolean; encrypted: boolean }>;
  creds: Cred[];
  events: Array<{ type: string; data?: unknown }>;
  n: number;
  engineMode: "normal" | "empty" | "down" | "slow";
  slowMs: number;
  failNextCreate: number;
  engineCalls: string[];
  keyRequests: Array<{ to: string; body: any }>;
  rawRequests: Array<{ to: string; path: string; body?: string }>;
  writes: number;
  engineWrites: number;
  engineEvents?: boolean;
  engineHook?: (path: string, method: string, body: any, node: Node) => Promise<Response | "continue" | null>;
}
const nodes = new Map<string, Node>();
const KEY_ONE = "sk-check-AAAA1111BBBB2222";
const KEY_TWO = "sk-check-CCCC3333DDDD4444";
const KEY_LOCAL = "sk-check-EEEE5555FFFF6666";
const KEY_THREE = "sk-check-GGGG7777HHHH8888";
const KEY_FOUR = "sk-check-IIII9999JJJJ0000";
const KEY_NEW = "sk-check-KKKK1111LLLL2222";
const KEY_SHORT = "short-key-123";
const ALL_KEYS = [KEY_ONE, KEY_TWO, KEY_LOCAL, KEY_THREE, KEY_FOUR, KEY_NEW, KEY_SHORT];
const uidOf = (integrationID: string, key: string): string => accountUid(integrationID, key);

function addNode(id: string, opts: { seed?: (file: string) => void } = {}): Node {
  const file = join(SCRATCH, `${id}.json`);
  if (opts.seed) opts.seed(file);
  const node: Node = {
    id, file,
    shared: null as unknown as Node["shared"],
    accounts: null as unknown as Node["accounts"],
    peers: new Map(), creds: [], events: [], n: 0,
    engineMode: "normal", slowMs: 300, failNextCreate: 0, engineEvents: true,
    engineCalls: [], keyRequests: [], rawRequests: [], writes: 0, engineWrites: 0,
  };
  const emitEngineEvent = (type: string, data: Record<string, unknown>): void => {
    if (!node.engineEvents) return;
    node.accounts?.onEngineEvent({ type, data });
  };
  const engineRequest = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? (init.body ? "POST" : "GET")).toUpperCase();
    node.engineCalls.push(method + " " + path);
    if (method !== "GET") node.engineWrites++;
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (node.engineHook) {
      const hooked = await node.engineHook(path, method, body, node);
      if (hooked && hooked !== "continue") return hooked;
    }
    if (node.engineMode === "down") throw new Error("engine unavailable");
    if (node.engineMode === "slow") await sleep(node.slowMs);
    if (path === "/api/integration" && method === "GET") {
      return Response.json({ data: [
        { id: "opencode-go", name: "OpenCode Go", methods: [{ type: "key" }] },
        { id: "claude-agent", name: "Claude Agent", methods: [{ type: "external" }] },
      ] });
    }
    if (path === "/api/credential" && method === "GET") {
      return Response.json({ data: node.engineMode === "empty" ? [] : JSON.parse(JSON.stringify(node.creds)) });
    }
    const connect = /^\/api\/integration\/([^/]+)\/connect\/key$/.exec(path);
    if (connect && method === "POST") {
      if (String(body.key ?? "").includes("FAIL")) {
        return Response.json({ error: { message: "bad key echoed: " + String(body.key) } }, { status: 400 });
      }
      const iid = decodeURIComponent(connect[1]!);
      const cred: Cred = { id: `cred_${node.id}_${++node.n}`, integrationID: iid, label: body.label || "key", active: true, value: { type: "key", key: body.key } };
      for (const c of node.creds) if (c.integrationID === iid) c.active = false;
      node.creds.push(cred);
      emitEngineEvent("credential.updated", { integrationID: iid, credentialID: cred.id });
      emitEngineEvent("credential.switched", { integrationID: iid, credentialID: cred.id });
      return Response.json({ data: cred });
    }
    if (path === "/api/credential" && method === "POST") {
      if (node.failNextCreate > 0) {
        node.failNextCreate--;
        return Response.json({ error: "engine write failed" }, { status: 500 });
      }
      const activeNow = node.creds.some((c) => c.integrationID === body.integrationID && c.active);
      const cred: Cred = {
        id: `cred_${node.id}_${++node.n}`, integrationID: body.integrationID, label: body.label || "key",
        active: body.activate === true || !activeNow, value: body.value,
      };
      node.creds.push(cred);
      emitEngineEvent("credential.updated", { integrationID: cred.integrationID, credentialID: cred.id });
      if (cred.active) emitEngineEvent("credential.switched", { integrationID: cred.integrationID, credentialID: cred.id });
      return Response.json({ data: cred });
    }
    const act = /^\/api\/credential\/([^/]+)\/activate$/.exec(path);
    if (act && method === "POST") {
      const cred = node.creds.find((c) => c.id === decodeURIComponent(act[1]!));
      if (!cred) return Response.json({ error: "missing" }, { status: 404 });
      for (const c of node.creds) if (c.integrationID === cred.integrationID) c.active = c.id === cred.id;
      emitEngineEvent("credential.switched", { integrationID: cred.integrationID, credentialID: cred.id });
      return new Response(null, { status: 204 });
    }
    const one = /^\/api\/credential\/([^/]+)$/.exec(path);
    if (one && method === "PATCH") {
      const cred = node.creds.find((c) => c.id === decodeURIComponent(one[1]!));
      if (!cred) return Response.json({ error: "missing" }, { status: 404 });
      cred.label = body.label;
      return Response.json({ data: cred });
    }
    if (one && method === "DELETE") {
      const idx = node.creds.findIndex((c) => c.id === decodeURIComponent(one[1]!));
      if (idx >= 0) node.creds.splice(idx, 1);
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: "not found " + path }, { status: 404 });
  };
  const peerSend = async (peerId: string, method: string, path: string, body?: string, includeKeys = false): Promise<Response> => {
    const target = nodes.get(peerId);
    const p = node.peers.get(peerId);
    if (!target || !p) return Response.json({ error: "unknown peer" }, { status: 404 });
    node.rawRequests.push({ to: peerId, path, ...(body !== undefined ? { body } : {}) });
    if (!p.online) return Response.json({ error: "machine offline", offline: true }, { status: 503 });
    if (includeKeys && path.includes("/shared-accounts/peer/keys") && body) {
      try { node.keyRequests.push({ to: peerId, body: JSON.parse(body) }); } catch { /* ignore */ }
    }
    const req = new Request("http://localhost" + path, {
      method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body,
    });
    const url = new URL("http://localhost" + path);
    const peer = { id, encrypted: p.online && p.encrypted };
    const res = path.startsWith("/api/webui/shared-accounts/")
      ? await target.accounts.handleRequest(req, url, { trusted: true, peer })
      : await target.shared.handleRequest(req, url, { trusted: true, peer });
    return res ?? Response.json({ error: "not found" }, { status: 404 });
  };
  const shared = createSharedSettings({
    stateFile: file, selfId: () => id, selfName: () => id,
    listDirectPeers: () => [...node.peers.values()],
    getPeerLinkInfo: (peerId) => {
      const p = node.peers.get(peerId);
      return p ? { known: true, online: p.online, encrypted: p.online ? p.encrypted : false, name: p.name } : { known: false, online: false, encrypted: false, name: "" };
    },
    peerRequest: (peerId, method, path, body) => peerSend(peerId, method, path, body),
    emitEvent: (e) => node.events.push(e),
    onChange: (detail) => node.accounts?.onSharedChange(detail),
    extensionManifests: () => [],
    peerItemAllowed: (peerId, itemId) => !accountContract.isAccountItemId(itemId) || (node.accounts?.allowSharedAccountItemsFrom(peerId) ?? false),
  });
  const accounts = createAccounts({
    selfId: () => id,
    listDirectPeers: () => [...node.peers.values()],
    getPeerLinkInfo: (peerId) => {
      const p = node.peers.get(peerId);
      return p ? { known: true, online: p.online, encrypted: p.online ? p.encrypted : false, name: p.name } : { known: false, online: false, encrypted: false, name: "" };
    },
    getPeerSecret: (peerId) => (node.peers.get(peerId) ? `secret-${[id, peerId].sort().join("-")}` : null),
    peerRequest: (peerId, method, path, body) => peerSend(peerId, method, path, body, true),
    engineRequest, emitEvent: (e) => node.events.push(e), shared,
  });
  for (const method of ["putItem", "deleteItem", "setLocalOnly", "setLocal", "restoreBackup"] as const) {
    const orig = (shared[method] as (...args: any[]) => any).bind(shared);
    (shared as any)[method] = (...args: any[]) => {
      node.writes++;
      return orig(...args);
    };
  }
  node.shared = shared;
  node.accounts = accounts;
  accounts.initialize();
  nodes.set(id, node);
  return node;
}
function link(a: Node, b: Node, opts: { online?: boolean; encrypted?: boolean } = {}): void {
  const online = opts.online ?? true;
  const encrypted = opts.encrypted ?? true;
  a.peers.set(b.id, { id: b.id, name: b.id, online, encrypted });
  b.peers.set(a.id, { id: a.id, name: a.id, online, encrypted });
}
function setOnline(a: Node, b: Node, online: boolean): void {
  a.peers.get(b.id)!.online = online;
  b.peers.get(a.id)!.online = online;
  if (online) {
    a.shared.onPeerLink(b.id); b.shared.onPeerLink(a.id);
    a.accounts.onPeerLink(b.id); b.accounts.onPeerLink(a.id);
  } else {
    a.shared.onPeerClose(b.id); b.shared.onPeerClose(a.id);
    a.accounts.onPeerClose(b.id); b.accounts.onPeerClose(a.id);
  }
}
function unpair(a: Node, b: Node): void {
  a.peers.delete(b.id); b.peers.delete(a.id);
  a.shared.onPeerRemoved(b.id); a.accounts.onPeerRemoved(b.id);
  b.shared.onPeerRemoved(a.id); b.accounts.onPeerRemoved(a.id);
}
async function local(node: Node, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const req = new Request("http://localhost" + path, {
    method, headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res =
    (await node.accounts.handleRequest(req, new URL("http://localhost" + path), { trusted: false })) ??
    (await node.shared.handleRequest(req, new URL("http://localhost" + path), { trusted: false }));
  const text = res ? await res.text() : "";
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res?.status ?? 0, body: parsed, text };
}
const accountsOf = async (n: Node) => (await local(n, "GET", "/api/webui/shared-accounts")).body;
const sharedOf = async (n: Node) => (await local(n, "GET", "/api/webui/shared-settings")).body;
const labels = (s: any) => s.accounts.map((a: any) => `${a.label}••${a.suffix}`).sort();
const activeLabels = (s: any) => s.accounts.filter((a: any) => a.active).map((a: any) => `${a.label}••${a.suffix}`);
const addKey = (n: Node, key: string, label: string, integrationID = "opencode-go") =>
  local(n, "POST", "/api/webui/shared-accounts/key", { integrationID, key, label });
const refresh = (n: Node) => local(n, "POST", "/api/webui/shared-accounts/refresh", {});
const pair = async (a: Node, b: Node, opts: { encrypted?: boolean } = {}) => {
  link(a, b, opts); setOnline(a, b, true); await sleep(160);
};
const reviewSettingsBoth = async (a: Node, b: Node) => {
  await local(a, "POST", "/api/webui/shared-settings/review", { peerId: b.id, decisions: [], defaultChoice: "newest" });
  await local(b, "POST", "/api/webui/shared-settings/review", { peerId: a.id, decisions: [], defaultChoice: "newest" });
  await sleep(140);
};
const consentBoth = async (a: Node, b: Node) => {
  await local(a, "POST", "/api/webui/shared-accounts/consent", { peerId: b.id });
  await local(b, "POST", "/api/webui/shared-accounts/consent", { peerId: a.id });
  await waitFor("both sides account consent", async () => {
    const sa = await accountsOf(a); const sb = await accountsOf(b);
    const pa = sa.peers.find((p: any) => p.id === b.id); const pb = sb.peers.find((p: any) => p.id === a.id);
    return !!(pa?.localConsent && pa?.peerConsent && pb?.localConsent && pb?.peerConsent);
  });
};
const pairReady = async (a: Node, b: Node) => { await pair(a, b); await reviewSettingsBoth(a, b); await consentBoth(a, b); };
async function peerPost(node: Node, senderId: string, path: string, body: unknown, encrypted = true): Promise<{ status: number; body: any; text: string }> {
  const req = new Request("http://localhost" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = path.startsWith("/api/webui/shared-accounts/")
    ? await node.accounts.handleRequest(req, new URL("http://localhost" + path), { trusted: true, peer: { id: senderId, encrypted } })
    : await node.shared.handleRequest(req, new URL("http://localhost" + path), { trusted: true, peer: { id: senderId, encrypted } });
  const text = res ? await res.text() : "";
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res?.status ?? 0, body: parsed, text };
}
async function hmacFor(aId: string, bId: string, integrationID: string, key: string): Promise<string> {
  return createHmac("sha256", `secret-${[aId, bId].sort().join("-")}`).update(integrationID).update("\0").update(key).digest("hex");
}
const stateOf = (n: Node): any => JSON.parse(readFileSync(n.file, "utf8"));
const localState = (n: Node): any => stateOf(n).local?.accounts ?? {};
const pendingIds = (n: Node): string[] => (localState(n).pendingDeletes ?? []).flatMap((p: any) => Array.isArray(p.credentialIDs) ? p.credentialIDs : p.credentialID ? [p.credentialID] : [`uid:${p.uid}`]);
const accountItems = async (n: Node): Promise<Record<string, any>> => {
  const sh = await sharedOf(n);
  const out: Record<string, any> = {};
  for (const [id, item] of Object.entries(sh.items) as Array<[string, any]>) {
    if (id.startsWith("account.") || id.startsWith("accountactive.")) out[id] = item;
  }
  return out;
};
const tombstonesOf = async (n: Node): Promise<string[]> => {
  const sh = await sharedOf(n);
  return Object.keys(sh.items).filter((id) => id.startsWith("account.") && sh.items[id]?.deleted === true && sh.items[id]?.rev?.n > 0);
};
const removeAcct = (n: Node, uid: string, scope: "here" | "everywhere") =>
  local(n, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/remove`, { scope });
const activateAcct = (n: Node, uid: string) =>
  local(n, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/activate`, {});
const relabelAcct = (n: Node, uid: string, label: string) =>
  local(n, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/relabel`, { label });
const getKey = (n: Node, uid: string, peerId?: string) =>
  local(n, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/get-key`, peerId ? { peerId } : {});

async function quiet(label: string, involved: Node[], waitMs = 30_000): Promise<void> {
  await sleep(300);
  for (const n of involved) { if (n.engineMode !== "normal") n.engineMode = "normal"; await refresh(n); }
  await sleep(200);
  for (const n of involved) { n.writes = 0; n.engineWrites = 0; }
  for (const n of involved) await refresh(n);
  await sleep(waitMs);
  const writes = involved.map((n) => `${n.id}:w=${n.writes},eng=${n.engineWrites}`).join(" ");
  check(`quiet (${label}): 0 writes in ${waitMs / 1000}s after the case`, involved.every((n) => n.writes === 0 && n.engineWrites === 0), writes);
}

// ===== CASE 1 — deterministic ids, consent, transfer checks, no-peer inertness =====
{
  const case1: Node[] = [];
  // contract: no merge/keyRev/retired fields; only the new account/active shapes.
  check(
    "contract: account/active shapes, no merge/keyRev fields, never-here marker",
    contract.isSharedItemId(`account.${uidOf("opencode-go", KEY_ONE)}`) &&
      contract.isSharedItemId("accountactive.opencode-go") &&
      !contract.isSharedItemId("accountmerge.acc_0123456789abcdef") &&
      contract.validateSharedItemValue(`account.${uidOf("opencode-go", KEY_ONE)}`, { integrationID: "opencode-go", label: "Go", suffix: "2222", createdAt: 10 }) &&
      !contract.validateSharedItemValue(`account.${uidOf("opencode-go", KEY_ONE)}`, { integrationID: "opencode-go", label: "x", keyRev: 1 }) &&
      !contract.validateSharedItemValue(`account.${uidOf("opencode-go", KEY_ONE)}`, { integrationID: "opencode-go", label: "x", mergedInto: "acc_x" }) &&
      !contract.validateSharedItemValue(`account.${uidOf("opencode-go", KEY_ONE)}`, { integrationID: "opencode-go", label: "x", key: "secret" }) &&
      contract.validateSharedItemValue("accountactive.opencode-go", { account: uidOf("opencode-go", KEY_ONE) }) &&
      !contract.validateSharedItemValue("accountactive.opencode-go", { account: uidOf("opencode-go", KEY_ONE), label: "x" }) &&
      contract.isNeverHereMarker({ deleted: true, localOnly: true, rev: { n: 0 } }) &&
      !("merged" in accountContract.emptyAccountsLocal()) && !("bindings" in accountContract.emptyAccountsLocal()) &&
      Array.isArray(accountContract.emptyAccountsLocal().heldIds),
  );
  const expectUid = "opencode-go" + createHash("sha256").update(`opencode-webui-account\0opencode-go\0${KEY_ONE}`).digest("hex").slice(0, 32);
  check("id formula: integrationID + first 32 hex of SHA-256", uidOf("opencode-go", KEY_ONE) === expectUid && uidOf("opencode-go", KEY_ONE) !== uidOf("opencode-go", KEY_TWO));

  // Same key two names: same id before pairing; shared store newest label wins, no twins.
  const A = addNode("mch_1A"); const B = addNode("mch_1B"); case1.push(A, B);
  await addKey(A, KEY_ONE, "Alpha Name");
  await sleep(30);
  await addKey(B, KEY_ONE, "Beta Name");
  const sa0 = await accountsOf(A); const sb0 = await accountsOf(B);
  check(
    "same key two labels: both machines compute the same account id before pairing",
    sa0.accounts.length === 1 && sb0.accounts.length === 1 && sa0.accounts[0].uid === expectUid && sb0.accounts[0].uid === expectUid,
    `A=${sa0.accounts[0]?.uid} B=${sb0.accounts[0]?.uid}`,
  );
  const P = addNode("mch_1P"); const Q = addNode("mch_1Q"); case1.push(P, Q);
  await pair(P, Q);
  const pq0 = await accountsOf(P);
  check(
    "B1: empty pair auto-reviews settings but accounts need their own consent",
    pq0.peers.find((p: any) => p.id === Q.id)?.needsConsent === true &&
      (await accountsOf(Q)).peers.find((p: any) => p.id === P.id)?.needsConsent === true,
  );
  await addKey(P, KEY_ONE, "Consent Name");
  await sleep(350);
  check("B1: key does not leave before account consent", Q.creds.length === 0 && (await accountsOf(Q)).accounts.length === 0);
  await local(P, "POST", "/api/webui/shared-accounts/consent", { peerId: Q.id });
  await sleep(350);
  check("B1: one side consent alone sends no key", Q.creds.length === 0 && (await accountsOf(Q)).accounts.length === 0);
  await local(Q, "POST", "/api/webui/shared-accounts/consent", { peerId: P.id });
  const pq1 = await waitFor("consented pair receives key", async () => Q.creds.length === 1 && (await accountsOf(Q)).accounts.length === 1, 5000);
  check("B1: both sides consent exchanges the key", pq1);
  await pair(A, B);
  await reviewSettingsBoth(A, B);
  await consentBoth(A, B);
  const mergedPair = await waitFor("same-key pair converges", async () => {
    const sa = await accountsOf(A); const sb = await accountsOf(B);
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].uid === expectUid && sb.accounts[0].uid === expectUid &&
      sa.accounts[0].label === sb.accounts[0].label && A.creds.length === 1 && B.creds.length === 1;
  }, 5000);
  const sa1 = await accountsOf(A); const sb1 = await accountsOf(B);
  check(
    "same key two labels: one account id, shared store newest label wins, one credential each, no merge state",
    mergedPair && labels(sa1).join() === labels(sb1).join() && sa1.accounts[0].label === "Beta Name" &&
      !Object.keys(await accountItems(A)).some((id) => id.startsWith("accountmerge.")) && !("merged" in localState(A)),
    `label=${sa1.accounts[0]?.label} A=${labels(sa1)} B=${labels(sb1)}`,
  );

  // localOnly same-key pairing in both directions: deterministic id, one account, one key each.
  for (const variant of ["A-local", "B-local"] as const) {
    const LA = addNode(`mch_1LOA_${variant}`); const LB = addNode(`mch_1LOB_${variant}`); case1.push(LA, LB);
    await addKey(LA, KEY_ONE, variant === "A-local" ? "LA Local" : "LA Shared");
    await sleep(20);
    await addKey(LB, KEY_ONE, variant === "A-local" ? "LB Shared" : "LB Local");
    const aUid = (await accountsOf(LA)).accounts[0].uid;
    const bUid = (await accountsOf(LB)).accounts[0].uid;
    if (variant === "A-local") await local(LA, "POST", `/api/webui/shared-accounts/account/${aUid}/local-only`, { localOnly: true });
    else await local(LB, "POST", `/api/webui/shared-accounts/account/${bUid}/local-only`, { localOnly: true });
    await pairReady(LA, LB);
    const conv = await waitFor(`localOnly same key ${variant}`, async () => {
      const sa = await accountsOf(LA); const sb = await accountsOf(LB);
      return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].uid === expectUid && sb.accounts[0].uid === expectUid && LA.creds.length === 1 && LB.creds.length === 1;
    }, 5000);
    check(`localOnly same-key (${variant}): same deterministic account id on both, no twins`, conv, `A=${labels(await accountsOf(LA))} B=${labels(await accountsOf(LB))}`);
  }

  // Short keys and sign-in shaped credentials stay only this machine.
  const S1 = addNode("mch_1S1"); const S2 = addNode("mch_1S2"); case1.push(S1, S2);
  await pairReady(S1, S2);
  await addKey(S1, KEY_SHORT, "Short");
  await waitFor("short key local account", async () => (await accountsOf(S1)).accounts.length === 1);
  await sleep(400);
  const ss1 = await accountsOf(S1); const ss2 = await accountsOf(S2);
  const shortToggle = await local(S1, "POST", `/api/webui/shared-accounts/account/${ss1.accounts[0].uid}/local-only`, { localOnly: false });
  check(
    "short key (<16 chars) stays local-only, never shared, and cannot be switched to shared",
    ss1.accounts[0]?.localOnly === true && ss2.accounts.length === 0 && S2.creds.length === 0 &&
      shortToggle.status === 409 && /16/.test(String(shortToggle.body?.error ?? "")),
    `S1=${labels(ss1)} S2=${labels(ss2)} toggle=${shortToggle.status}`,
  );
  const OA = addNode("mch_1OA"); const OB = addNode("mch_1OB"); case1.push(OA, OB);
  OA.creds.push({ id: "cred_oauth", integrationID: "claude-agent", label: "Claude Sign-in", active: true,
    value: { type: "key", key: KEY_LOCAL, refresh: "r", access: "a", expires: 1, methodID: "oauth" } });
  await pairReady(OA, OB);
  await refresh(OA);
  await sleep(300);
  const soa = await accountsOf(OA);
  check(
    "OAuth-shaped type-key credential is never an account and reports sign-in status",
    soa.accounts.length === 0 && soa.signins.some((s: any) => s.integrationID === "claude-agent" && s.signedIn === true) && OB.creds.length === 0,
  );

  // Encrypted link only + HMAC/hash verification (forged key, wrong hash, wrong HMAC, unconsented raw peer).
  const EA = addNode("mch_1EA"); const EB = addNode("mch_1EB"); case1.push(EA, EB);
  await addKey(EA, KEY_ONE, "One");
  await pair(EA, EB, { encrypted: false });
  const encRes = await peerPost(EB, EA.id, "/api/webui/shared-accounts/peer/keys", { v: 1, keys: [] }, false);
  check("encrypted-only: peer key route rejects unencrypted link", encRes.status === 403);
  EA.peers.delete(EB.id); EB.peers.delete(EA.id); EA.shared.onPeerRemoved(EB.id); EA.accounts.onPeerRemoved(EB.id); EB.shared.onPeerRemoved(EA.id); EB.accounts.onPeerRemoved(EA.id);
  await pairReady(EA, EB);
  await waitFor("EA/EB key", () => EB.creds.length === 1);
  const oneUid = uidOf("opencode-go", KEY_ONE);
  const fpWrong = await hmacFor(EA.id, EB.id, "opencode-go", KEY_THREE);
  const hashMismatch = await peerPost(EA, EB.id, "/api/webui/shared-accounts/peer/keys", { v: 1, keys: [{ itemID: `account.${oneUid}`, integrationID: "opencode-go", value: { type: "key", key: KEY_THREE }, fingerprint: fpWrong }] });
  const wrongMac = await peerPost(EA, EB.id, "/api/webui/shared-accounts/peer/keys", { v: 1, keys: [{ itemID: `account.${oneUid}`, integrationID: "opencode-go", value: { type: "key", key: KEY_ONE }, fingerprint: "0".repeat(64) }] });
  const missingItem = await peerPost(EA, EB.id, "/api/webui/shared-accounts/peer/keys", { v: 1, keys: [{ itemID: `account.${uidOf("opencode-go", KEY_TWO)}`, integrationID: "opencode-go", value: { type: "key", key: KEY_TWO }, fingerprint: await hmacFor(EA.id, EB.id, "opencode-go", KEY_TWO) }] });
  await sleep(300);
  check(
    "received key accepted only when its hash equals a live item id and HMAC matches",
    hashMismatch.body?.received?.length === 0 && wrongMac.body?.received?.length === 0 && missingItem.body?.received?.length === 0 &&
      EA.creds.length === 1 && EA.creds[0]!.value.key === KEY_ONE,
    `hash=${JSON.stringify(hashMismatch.body?.received)} mac=${JSON.stringify(wrongMac.body?.received)} missing=${JSON.stringify(missingItem.body?.received)}`,
  );

  // No paired machine: boot/snapshot/events inert; Providers refresh reads; error scrubbing.
  const N = addNode("mch_1N"); case1.push(N);
  N.creds.push({ id: "cred_1N", integrationID: "opencode-go", label: "Legacy", active: true, value: { type: "key", key: KEY_ONE } });
  const boot = N.engineCalls.length;
  N.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: "cred_1N" } });
  N.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  N.accounts.onEngineEvent({ type: "integration.updated", data: {} });
  await sleep(200);
  const afterEvents = N.engineCalls.length;
  const sn0 = await accountsOf(N); await sleep(300); const sn1 = await accountsOf(N);
  check(
    "E: without paired machines boot/snapshot/events make zero engine calls and write no shared items",
    boot === 0 && afterEvents === 0 && sn0.accounts.length === 0 && sn1.accounts.length === 0 && N.engineCalls.length === 0 &&
      Object.keys(await accountItems(N)).length === 0 && sn0.engineReady === false && sn0.checking === false,
  );
  const prov = await refresh(N);
  const provSnap = await waitFor("providers refresh", async () => { const s = await accountsOf(N); return s.accounts.length === 1 && s.engineReady === true; });
  check("E: Providers refresh is the first engine read and exposes key accounts", prov.body?.engineReady === true && provSnap && (await accountsOf(N)).accounts[0]?.label === "Legacy");
  N.engineMode = "down";
  const down = await refresh(N);
  const downSnap = await accountsOf(N);
  check("E: unreachable engine refresh reports engineReady=false and snapshot stays usable", down.status === 200 && down.body?.engineReady === false && downSnap.engineReady === false && downSnap.checking === false && !("error" in downSnap));
  N.engineMode = "normal";
  const badKey = "sk-check-FAILKEY-9999"; ALL_KEYS.push(badKey);
  const bad = await addKey(N, badKey, "Bad");
  check("key error is scrubbed and no key/fingerprint is stored", bad.status === 400 && !JSON.stringify(bad.body).includes(badKey) && !readFileSync(N.file, "utf8").includes(badKey));
  // Replacement guard: the old key was never held on this machine (paired while its engine was off).
  // A new local key under the same default label must stay a second account, never tombstone the peer's key.
  {
    const NL_A = addNode("mch_1NLA"); const NL_B = addNode("mch_1NLB"); case1.push(NL_A, NL_B);
    await addKey(NL_B, KEY_ONE, "Default Key");
    await waitFor("NLA same-label peer key ready", async () => (await accountsOf(NL_B)).accounts.length === 1);
    NL_A.engineMode = "down";
    await pairReady(NL_A, NL_B);
    await waitFor("NLA receives shared metadata while engine off", async () => (await accountsOf(NL_A)).accounts.length === 1);
    await setOnline(NL_A, NL_B, false);
    NL_A.engineMode = "normal";
    const nlAdd = await addKey(NL_A, KEY_TWO, "Default Key");
    await sleep(400);
    const nlUidOld = uidOf("opencode-go", KEY_ONE); const nlUidNew = uidOf("opencode-go", KEY_TWO);
    const nlA = await accountsOf(NL_A); const nlB = await accountsOf(NL_B);
    check(
      "replacement guard: old key never held here + same label stays two accounts and never tombstones the peer key",
      nlAdd.status === 200 &&
        nlA.accounts.some((a: any) => a.uid === nlUidOld && a.keyMissing === true) &&
        nlA.accounts.some((a: any) => a.uid === nlUidNew && a.keyMissing === false) &&
        !(await tombstonesOf(NL_A)).includes(`account.${nlUidOld}`) &&
        !(await tombstonesOf(NL_B)).includes(`account.${nlUidOld}`) &&
        NL_B.creds.some((c) => c.value.key === KEY_ONE && c.active) &&
        nlB.accounts.some((a: any) => a.uid === nlUidOld),
      `A=${labels(nlA)} B=${labels(nlB)} Bcreds=${NL_B.creds.length}`,
    );
  }
  await quiet("case 1 foundations", case1);
}

// ===== CASE 2 — remove here/everywhere, pending deletions, tombstones never drop, revive =====
{
  const case2: Node[] = [];
  // B2 pending remove here while engine down, then engine back and Get it from peer only on request.
  const A = addNode("mch_2A"); const B = addNode("mch_2B"); case2.push(A, B);
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Gone");
  await waitFor("B got Gone", () => B.creds.length === 1);
  const uid = uidOf("opencode-go", KEY_ONE);
  const credId = A.creds[0]!.id;
  A.engineMode = "down";
  const remHere = await removeAcct(A, uid, "here");
  const pending = pendingIds(A);
  check("B2: remove here persists a pending deletion on disk before removing anything", remHere.status === 200 && pending.includes(credId) && !readFileSync(A.file, "utf8").includes(KEY_ONE));
  A.engineMode = "normal";
  await refresh(A);
  const hereMissing = await waitFor("remove here leaves account listed keyMissing", async () => {
    const s = await accountsOf(A);
    const a = s.accounts.find((x: any) => x.uid === uid);
    return a?.keyMissing === true && a?.localOnly === true && A.creds.length === 0 && pendingIds(A).length === 0;
  }, 4000);
  check(
    "remove here: local-only mark + engine key deleted, stays listed as not on this machine, peer keeps its key",
    hereMissing && B.creds.length === 1 && (await accountsOf(B)).accounts[0]?.keyMissing === false,
  );
  // Peer routine key exchange (triggered by adding another account) must not silently restore a remove-here item.
  await addKey(B, KEY_TWO, "Other");
  await sleep(700);
  check("remove here: routine key exchange does not silently bring the key back", (await accountsOf(A)).accounts.find((x: any) => x.uid === uid)?.keyMissing === true && !A.creds.some((c) => c.value.key === KEY_ONE));
  const getBack = await getKey(A, uid, B.id);
  const restoredHere = await waitFor("Get it from restores remove-here key", async () => {
    const s = await accountsOf(A);
    return s.accounts.find((x: any) => x.uid === uid)?.keyMissing === false && A.creds.some((c) => c.value.key === KEY_ONE);
  }, 5000);
  check("remove here: Get it from <machine> restores the key on request", getBack.status === 200 && restoredHere);

  // Remove everywhere while engine down: tombstone reaches peer, both keys deleted, pending drops.
  const C = addNode("mch_2C"); const D = addNode("mch_2D"); case2.push(C, D);
  await pairReady(C, D);
  await addKey(C, KEY_ONE, "Gone2");
  await waitFor("D got Gone2", () => D.creds.length === 1);
  const uid2 = uidOf("opencode-go", KEY_ONE);
  D.engineMode = "down";
  const remEvery = await removeAcct(C, uid2, "everywhere");
  const reached = await waitFor("D notes tombstone and queues delete", async () => (await accountsOf(D)).accounts.length === 0 && pendingIds(D).length > 0, 5000);
  const tombC = await tombstonesOf(C); const tombD = await tombstonesOf(D);
  check(
    "B2: remove everywhere tombstones the account and deletes connected peers' keys",
    remEvery.status === 200 && reached && tombC.includes(`account.${uid2}`) && tombD.includes(`account.${uid2}`) && (await accountsOf(C)).accounts.length === 0 && C.creds.length === 0,
    `C=${labels(await accountsOf(C))} D=${labels(await accountsOf(D))}`,
  );
  D.engineMode = "normal";
  const dDrained = await waitFor("D pending deletion drained after engine returns", async () => {
    await refresh(D);
    return D.creds.length === 0 && pendingIds(D).length === 0 && (await accountsOf(D)).accounts.length === 0;
  }, 4000);
  check("B2: peer pending deletion finishes after engine returns and never resurrects", dDrained);
  await sleep(500);
  check("D tombstones: account tombstones are never dropped", (await tombstonesOf(C)).includes(`account.${uid2}`) && (await tombstonesOf(D)).includes(`account.${uid2}`) && !(await accountsOf(C)).warnings.length);

  // Remove here then another key with the same label: not a replacement, old stays listed keyMissing, no tombstone.
  {
    const RH_A = addNode("mch_2RH_A"); const RH_B = addNode("mch_2RH_B"); case2.push(RH_A, RH_B);
    await pairReady(RH_A, RH_B);
    await addKey(RH_A, KEY_ONE, "Same Label");
    await waitFor("RH B got key", () => RH_B.creds.length === 1);
    await refresh(RH_A);
    const rhOld = uidOf("opencode-go", KEY_ONE); const rhNew = uidOf("opencode-go", KEY_TWO);
    await removeAcct(RH_A, rhOld, "here");
    await sleep(250);
    await refresh(RH_A);
    const rhAdd = await addKey(RH_A, KEY_TWO, "Same Label");
    await sleep(500);
    const rhA = await accountsOf(RH_A); const rhB = await accountsOf(RH_B);
    check(
      "replacement guard: Remove here then a new key with the same label stays two accounts, old keyMissing, no tombstone",
      rhAdd.status === 200 &&
        rhA.accounts.some((a: any) => a.uid === rhOld && a.keyMissing === true && a.localOnly === true) &&
        rhA.accounts.some((a: any) => a.uid === rhNew && a.keyMissing === false) &&
        !(await tombstonesOf(RH_A)).includes(`account.${rhOld}`) &&
        !(await tombstonesOf(RH_B)).includes(`account.${rhOld}`) &&
        RH_B.creds.some((c) => c.value.key === KEY_ONE),
      `A=${labels(rhA)} B=${labels(rhB)} add=${rhAdd.status}`,
    );
  }

  // T1: unpaired remove everywhere then re-pair with the machine that still has the old live item/key.
  const T1A = addNode("mch_T1A"); const T1B = addNode("mch_T1B"); case2.push(T1A, T1B);
  await pairReady(T1A, T1B);
  await addKey(T1A, KEY_ONE, "T1 Gone");
  await waitFor("T1 B got", () => T1B.creds.length === 1);
  const t1Uid = uidOf("opencode-go", KEY_ONE);
  unpair(T1A, T1B);
  await sleep(250);
  await removeAcct(T1A, t1Uid, "everywhere");
  await sleep(400);
  const tombT1 = await tombstonesOf(T1A);
  await pair(T1A, T1B);
  await reviewSettingsBoth(T1A, T1B);
  await consentBoth(T1A, T1B);
  const noResurrectT1 = await waitFor("T1 stays removed after re-pair", async () => {
    const sa = await accountsOf(T1A); const sb = await accountsOf(T1B);
    return sa.accounts.length === 0 && sb.accounts.length === 0 && T1A.creds.length === 0 && T1B.creds.length === 0 && pendingIds(T1B).length === 0;
  }, 6000);
  check(
    "T1: unpaired remove everywhere keeps the tombstone; re-pairing does not resurrect the key",
    tombT1.includes(`account.${t1Uid}`) && noResurrectT1 && (await tombstonesOf(T1A)).includes(`account.${t1Uid}`) && (await tombstonesOf(T1B)).includes(`account.${t1Uid}`),
    `A=${labels(await accountsOf(T1A))} B=${labels(await accountsOf(T1B))}`,
  );

  // T3: one-sided unpair while peer still thinks it is paired, remove, re-pair.
  const T3A = addNode("mch_T3A"); const T3B = addNode("mch_T3B"); case2.push(T3A, T3B);
  await pairReady(T3A, T3B);
  await addKey(T3A, KEY_ONE, "T3 Gone");
  await waitFor("T3 B got", () => T3B.creds.length === 1);
  const t3Uid = uidOf("opencode-go", KEY_ONE);
  T3A.peers.delete(T3B.id); T3A.shared.onPeerRemoved(T3B.id); T3A.accounts.onPeerRemoved(T3B.id);
  await removeAcct(T3A, t3Uid, "everywhere");
  await sleep(300);
  await pair(T3A, T3B);
  await reviewSettingsBoth(T3A, T3B);
  await consentBoth(T3A, T3B);
  const noResurrectT3 = await waitFor("T3 stays removed after repair", async () =>
    (await accountsOf(T3A)).accounts.length === 0 && (await accountsOf(T3B)).accounts.length === 0 && T3B.creds.length === 0 && T3A.creds.length === 0, 6000);
  check("T3: one-sided unpair + remove everywhere does not resurrect after repair", noResurrectT3 && (await tombstonesOf(T3A)).includes(`account.${t3Uid}`) && (await tombstonesOf(T3B)).includes(`account.${t3Uid}`));

  // T4: restore B from a pre-removal backup (state + engine credential) after removal everywhere.
  const T4A = addNode("mch_T4A"); const T4B = addNode("mch_T4B"); case2.push(T4A, T4B);
  await pairReady(T4A, T4B);
  await addKey(T4A, KEY_ONE, "T4 Gone");
  await waitFor("T4 B got", () => T4B.creds.length === 1);
  const t4Uid = uidOf("opencode-go", KEY_ONE);
  const backupFile = join(SCRATCH, "T4_B_backup.json");
  copyFileSync(T4B.file, backupFile);
  const backupCreds: Cred[] = JSON.parse(JSON.stringify(T4B.creds));
  await removeAcct(T4A, t4Uid, "everywhere");
  await waitFor("T4 both removed", async () => (await accountsOf(T4A)).accounts.length === 0 && (await accountsOf(T4B)).accounts.length === 0 && T4A.creds.length === 0 && T4B.creds.length === 0, 6000);
  nodes.delete(T4B.id); case2.splice(case2.indexOf(T4B), 1);
  copyFileSync(backupFile, T4B.file);
  const T4B2 = addNode(T4B.id); case2.push(T4B2);
  T4B2.creds = backupCreds.map((c) => JSON.parse(JSON.stringify(c)));
  T4A.peers.set(T4B2.id, { id: T4B2.id, name: T4B2.id, online: true, encrypted: true });
  T4B2.peers.set(T4A.id, { id: T4A.id, name: T4A.id, online: true, encrypted: true });
  T4A.shared.onPeerLink(T4B2.id); T4A.accounts.onPeerLink(T4B2.id);
  T4B2.shared.onPeerLink(T4A.id); T4B2.accounts.onPeerLink(T4A.id);
  const noRestoreT4 = await waitFor("T4 restored backup stays removed", async () =>
    (await accountsOf(T4A)).accounts.length === 0 && (await accountsOf(T4B2)).accounts.length === 0 && T4A.creds.length === 0 && T4B2.creds.length === 0 && pendingIds(T4B2).length === 0, 8000);
  check(
    "T4: backup-restored older machine cannot resurrect a removed key (newer tombstone wins)",
    noRestoreT4 && (await tombstonesOf(T4A)).includes(`account.${t4Uid}`) && (await tombstonesOf(T4B2)).includes(`account.${t4Uid}`),
    `A=${labels(await accountsOf(T4A))} B=${labels(await accountsOf(T4B2))}`,
  );

  // TUI re-add of a removed key is never automatic: the row explains it and offers Add back / Delete here.
  T4A.creds.push({ id: "cred_t4_again", integrationID: "opencode-go", label: "T4 Back", active: true, value: { type: "key", key: KEY_ONE } });
  T4A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const leftoverShown = await waitFor("TUI re-add shows leftover row", async () => {
    const sa = await accountsOf(T4A);
    return sa.accounts.length === 0 && sa.leftoverKeys?.some((r: any) => r.uid === t4Uid && r.label === "T4 Gone" && r.suffix === "2222" && typeof r.machine === "string" && r.machine.length > 0) &&
      T4A.creds.some((c) => c.value.key === KEY_ONE);
  }, 5000);
  await sleep(400);
  const t4Snap = await accountsOf(T4A); const t4BSnap = await accountsOf(T4B2);
  check(
    "TUI re-add after removal: stays removed and shows leftover row, never live/sent automatically",
    leftoverShown && (await tombstonesOf(T4A)).includes(`account.${t4Uid}`) && t4Snap.accounts.length === 0 && t4BSnap.accounts.length === 0 && !T4B2.creds.some((c) => c.value.key === KEY_ONE),
    `A=${labels(t4Snap)} leftovers=${JSON.stringify(t4Snap.leftoverKeys)}`,
  );

  // Newer live metadata without an explicit restore never beats a tombstone (Rule A).
  const TNA = addNode("mch_TNA"); const TNB = addNode("mch_TNB"); case2.push(TNA, TNB);
  await pairReady(TNA, TNB);
  await addKey(TNA, KEY_ONE, "Old Name");
  await waitFor("TN B got", () => TNB.creds.length === 1);
  const tnUid = uidOf("opencode-go", KEY_ONE);
  unpair(TNA, TNB); await sleep(250);
  await removeAcct(TNA, tnUid, "everywhere");
  await sleep(30);
  await relabelAcct(TNB, tnUid, "Newer Name");
  await sleep(120);
  await pair(TNA, TNB);
  await reviewSettingsBoth(TNA, TNB);
  await consentBoth(TNA, TNB);
  const newerLoses = await waitFor("tombstone beats newer live after Apply", async () => {
    const sa = await accountsOf(TNA); const sb = await accountsOf(TNB);
    return sa.accounts.length === 0 && sb.accounts.length === 0 &&
      (await tombstonesOf(TNA)).includes(`account.${tnUid}`) && (await tombstonesOf(TNB)).includes(`account.${tnUid}`) &&
      TNA.creds.length === 0 && TNB.creds.length === 0;
  }, 7000);
  check("Rule A: tombstone beats a newer relabel/live item without restoredAfter", newerLoses, `A=${labels(await accountsOf(TNA))} B=${labels(await accountsOf(TNB))}`);

  // T5-like: seeded tombstones are not capped or dropped.
  const CAP = addNode("mch_2CAP", { seed: (file) => {
    const st = emptySharedState();
    for (let i = 0; i < 520; i++) {
      const uid = `opencode-go${i.toString(16).padStart(32, "0")}`;
      st.items[`account.${uid}`] = { v: 1, rev: { n: i + 1, by: "mch_2CAP" }, origin: "mch_2CAP", updatedAt: i, deleted: true, localOnly: false, backups: [], known: {} };
    }
    saveSharedState(file, st);
  } });
  CAP.peers.set("mch_2CAPP", { id: "mch_2CAPP", name: "mch_2CAPP", online: false, encrypted: true });
  await refresh(CAP);
  const capSnap = await accountsOf(CAP);
  const kept = await tombstonesOf(CAP);
  check("T5: 520 account tombstones are all kept (never capped or dropped)", kept.length === 520 && !capSnap.warnings.some((w: string) => /cap/i.test(w)), `kept=${kept.length}`);

  // Pending deletions have no cap that could resurrect removed keys.
  const P = addNode("mch_2P"); case2.push(P);
  for (let i = 0; i < 20; i++) {
    const k = `sk-check-pending-${String(i).padStart(2, "0")}-ZZZZ`;
    ALL_KEYS.push(k);
    await addKey(P, k, `P${i}`);
  }
  const pUids = (await accountsOf(P)).accounts.map((a: any) => a.uid);
  P.engineMode = "down";
  for (const u of pUids) await removeAcct(P, u, "here");
  const pendCount = pendingIds(P).length;
  P.engineMode = "normal";
  const pDrained = await waitFor("pending drained", async () => { await refresh(P); return pendingIds(P).length === 0; }, 4000);
  check("pending: all pending deletions persist without a dropping cap and finish cleanly", pendCount >= 20 && pDrained && pendingIds(P).length === 0 && P.creds.length === 0);
  await quiet("case 2 removal/tombstones", case2);
}

// ===== CASE 3 — three machines, replacement, switches, missing-key/Get flows =====
{
  const case3: Node[] = [];
  // Three machines, same key, different labels -> same deterministic id, one account, one key each.
  const A = addNode("mch_3A"); const B = addNode("mch_3B"); const C = addNode("mch_3C"); case3.push(A, B, C);
  await addKey(A, KEY_ONE, "Alpha");
  await sleep(25);
  await addKey(B, KEY_ONE, "Beta");
  await sleep(25);
  await addKey(C, KEY_ONE, "Gamma");
  const uid = uidOf("opencode-go", KEY_ONE);
  await pairReady(A, B);
  await pairReady(A, C);
  await pairReady(B, C);
  const three = await waitFor("three machines one account", async () => {
    const sa = await accountsOf(A), sb = await accountsOf(B), sc = await accountsOf(C);
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sc.accounts.length === 1 &&
      sa.accounts[0].uid === uid && sb.accounts[0].uid === uid && sc.accounts[0].uid === uid &&
      sa.accounts[0].label === sb.accounts[0].label && sb.accounts[0].label === sc.accounts[0].label &&
      A.creds.length === 1 && B.creds.length === 1 && C.creds.length === 1;
  }, 9000);
  const sh3 = await sharedOf(A);
  const acctItems3 = Object.keys(sh3.items).filter((id) => id.startsWith("account.") && sh3.items[id]?.deleted === false);
  check(
    "three machines: same key/different labels yields one account id, one credential each, no twins or extra account items",
    three && acctItems3.length === 1 && activeLabels(await accountsOf(A)).length <= 1 && activeLabels(await accountsOf(B)).length <= 1 && activeLabels(await accountsOf(C)).length <= 1,
    `A=${labels(await accountsOf(A))} B=${labels(await accountsOf(B))} C=${labels(await accountsOf(C))} items=${acctItems3.length}`,
  );
  // Rename travels, updates engine labels and switch view target label.
  await relabelAcct(A, uid, "Renamed");
  const renamed = await waitFor("rename on all machines", async () =>
    (await accountsOf(A)).accounts[0]?.label === "Renamed" && (await accountsOf(B)).accounts[0]?.label === "Renamed" &&
      (await accountsOf(C)).accounts[0]?.label === "Renamed" && A.creds[0]?.label === "Renamed" && B.creds[0]?.label === "Renamed" && C.creds[0]?.label === "Renamed" &&
      (await accountsOf(B)).switches["opencode-go"]?.targetLabel === "Renamed", 6000);
  check("C5: rename updates metadata, all engine labels and active-switch target view", renamed);
  // C2 under the deterministic model: remove here on the third machine leaves it listed missing; Get restores from a peer.
  const remHereC = await removeAcct(C, uid, "here");
  const cMissing = await waitFor("C remove here missing", async () => {
    const a = (await accountsOf(C)).accounts.find((x: any) => x.uid === uid);
    return a?.keyMissing === true && a?.localOnly === true && C.creds.length === 0 && A.creds.length === 1 && B.creds.length === 1;
  }, 4000);
  const getC = await getKey(C, uid, A.id);
  const cBack = await waitFor("C get key restores", async () =>
    (await accountsOf(C)).accounts.find((x: any) => x.uid === uid)?.keyMissing === false && C.creds.some((c) => c.value.key === KEY_ONE), 5000);
  check("C2: remove here on a third machine keeps peers' key and Get it from restores on request", remHereC.status === 200 && cMissing && getC.status === 200 && cBack);
  // C1/B4: remove everywhere on one machine deletes the key on all three.
  const rem3 = await removeAcct(A, uid, "everywhere");
  const allGone = await waitFor("remove everywhere clears all three", async () =>
    (await accountsOf(A)).accounts.length === 0 && (await accountsOf(B)).accounts.length === 0 && (await accountsOf(C)).accounts.length === 0 &&
      A.creds.length === 0 && B.creds.length === 0 && C.creds.length === 0 &&
      (await tombstonesOf(A)).includes(`account.${uid}`) && (await tombstonesOf(B)).includes(`account.${uid}`) && (await tombstonesOf(C)).includes(`account.${uid}`), 7000);
  check("C1/B4: three machines: remove everywhere deletes the key on every machine (no hidden twin remains)", rem3.status === 200 && allGone);

  // Switch notice + Undo + offline return on two accounts/machines.
  const SA = addNode("mch_3SA"); const SB = addNode("mch_3SB"); case3.push(SA, SB);
  await pairReady(SA, SB);
  await addKey(SA, KEY_ONE, "One");
  await addKey(SA, KEY_TWO, "Two");
  await waitFor("SB got both", () => SB.creds.length === 2);
  const oneUid = uidOf("opencode-go", KEY_ONE); const twoUid = uidOf("opencode-go", KEY_TWO);
  await local(SB, "POST", `/api/webui/shared-accounts/account/${twoUid}/activate`, {});
  const switched = await waitFor("SA follows switch + notice", async () => {
    const s = await accountsOf(SA);
    return SA.creds.some((c) => c.value.key === KEY_TWO && c.active) && s.switchNotices.length >= 1;
  }, 6000);
  const notice = (await accountsOf(SA)).switchNotices[0];
  check(
    "foreign switch applies with one quiet notice naming provider/label/suffix/machine",
    switched && notice?.message.includes("OpenCode Go") && notice?.message.includes("Two") && notice?.message.includes("4444") &&
      notice?.message.includes(`switched on ${SB.id}`) && notice?.previousUid === oneUid && notice?.originPeerId === SB.id && (await accountsOf(SA)).switchNotices.length === 1,
    `notice=${notice?.message}`,
  );
  const und = await local(SA, "POST", "/api/webui/shared-accounts/switch/undo", { noticeId: notice.id });
  const undone = await waitFor("undo back to One local-only", async () => {
    const s = await accountsOf(SA);
    return SA.creds.some((c) => c.value.key === KEY_ONE && c.active) && s.switchNotices.length === 0 && s.switches["opencode-go"]?.localOnly === true && s.switches["opencode-go"]?.targetUid === oneUid;
  }, 5000);
  check("Undo returns only this machine to the previous account; peer keeps Two", und.status === 200 && undone && activeLabels(await accountsOf(SB))[0]?.endsWith("4444"));
  setOnline(SA, SB, false); await sleep(80);
  await local(SA, "POST", `/api/webui/shared-accounts/account/${twoUid}/activate`, {});
  await sleep(120);
  setOnline(SA, SB, true);
  const caught = await waitFor("offline switch applies on return", async () => activeLabels(await accountsOf(SB))[0]?.endsWith("4444"), 7000);
  check("offline return: switch made while peer offline applies on return", caught);

  // Replacement on engine/TUI: new key = new account id, old id tombstoned everywhere, active follows.
  const RA = addNode("mch_3RA"); const RB = addNode("mch_3RB"); case3.push(RA, RB);
  await pairReady(RA, RB);
  await addKey(RA, KEY_ONE, "Replace");
  await waitFor("RB got Replace", () => RB.creds.length === 1);
  const oldUid = uidOf("opencode-go", KEY_ONE);
  const newUid = uidOf("opencode-go", KEY_TWO);
  RA.creds.splice(0, 1);
  RA.creds.push({ id: "cred_3RA_new", integrationID: "opencode-go", label: "Replace", active: true, value: { type: "key", key: KEY_TWO } });
  RA.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const replaced = await waitFor("replacement converges on both", async () => {
    const sa = await accountsOf(RA); const sb = await accountsOf(RB);
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].uid === newUid && sb.accounts[0].uid === newUid &&
      sa.accounts[0].label === "Replace" && sb.accounts[0].label === "Replace" &&
      sa.accounts[0].suffix === "4444" && sb.accounts[0].suffix === "4444" &&
      sa.accounts[0].active === true && sb.accounts[0].active === true &&
      RA.creds.length === 1 && RA.creds[0]!.value.key === KEY_TWO && RB.creds.length === 1 && RB.creds[0]!.value.key === KEY_TWO;
  }, 8000);
  const tombRA = await tombstonesOf(RA); const tombRB = await tombstonesOf(RB);
  const activeItem = (await sharedOf(RA)).items["accountactive.opencode-go"];
  check(
    "C4/B3: replacement: old id removed everywhere as replaced, new account id active on both, no revision or ping-pong",
    replaced && tombRA.includes(`account.${oldUid}`) && tombRB.includes(`account.${oldUid}`) && activeItem?.value?.account === newUid &&
      !Object.values((await sharedOf(RA)).items).some((it: any) => it?.value && typeof it.value === "object" && ("keyRev" in it.value || "mergedInto" in it.value)),
    `RA=${labels(await accountsOf(RA))} RB=${labels(await accountsOf(RB))} active=${activeItem?.value?.account}`,
  );
  // Replacement retry when peer create fails once.
  const FA = addNode("mch_3FA"); const FB = addNode("mch_3FB"); case3.push(FA, FB);
  await pairReady(FA, FB);
  await addKey(FA, KEY_ONE, "Retry");
  await waitFor("FB got Retry", () => FB.creds.length === 1);
  FB.failNextCreate = 1;
  FA.creds.splice(0, 1);
  FA.creds.push({ id: "cred_3FA_new", integrationID: "opencode-go", label: "Retry", active: true, value: { type: "key", key: KEY_TWO } });
  FA.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const retryOk = await waitFor("peer replacement retries until key arrives", async () => {
    const sb = await accountsOf(FB);
    return FB.creds.length === 1 && FB.creds[0]!.value.key === KEY_TWO && sb.accounts.length === 1 &&
      sb.accounts[0].uid === uidOf("opencode-go", KEY_TWO) && sb.accounts[0].active === true;
  }, 9000);
  check("replacement with one failed peer create retries until the new key is there", retryOk, `Bkeys=${FB.creds.map((c) => String(c.value.key).slice(-4))}`);

  // TUI switch target removed during activation: missing plain, 409 not 502, Get it restores + applies.
  const TA = addNode("mch_3TA"); const TB = addNode("mch_3TB"); case3.push(TA, TB);
  await pairReady(TA, TB);
  await addKey(TA, KEY_ONE, "One"); await addKey(TA, KEY_TWO, "Two");
  await waitFor("TB got both", () => TB.creds.length === 2);
  const taOne = uidOf("opencode-go", KEY_ONE); const taTwo = uidOf("opencode-go", KEY_TWO);
  await activateAcct(TA, taOne);
  await waitFor("TA on One", () => TA.creds.some((c) => c.value.key === KEY_ONE && c.active));
  let removedOnce = false;
  TA.engineHook = async (path, method, _body, node) => {
    if (method === "POST" && /\/api\/credential\/[^/]+\/activate$/.test(path) && !removedOnce) {
      const id = decodeURIComponent(path.split("/")[3]!);
      const hit = node.creds.find((c) => c.id === id);
      if (hit && hit.value.key === KEY_TWO) {
        removedOnce = true;
        const idx = node.creds.findIndex((c) => c.id === id);
        if (idx >= 0) node.creds.splice(idx, 1);
      }
    }
    return "continue";
  };
  await activateAcct(TB, taTwo);
  const missingSwitch = await waitFor("TA reports missing switch target", async () => {
    const s = await accountsOf(TA);
    return s.switches["opencode-go"]?.missing === true && s.switches["opencode-go"]?.keyMissing === true &&
      s.accounts.find((a: any) => a.uid === taTwo)?.keyMissing === true;
  }, 6000);
  const reAct = await activateAcct(TA, taTwo);
  check(
    "C TUI switch target gone: missing/keyMissing plain, active stays One, activate returns 409",
    missingSwitch && TA.creds.some((c) => c.value.key === KEY_ONE && c.active) && reAct.status === 409 && /key missing on this machine/.test(String(reAct.body?.error ?? "")),
    `missing=${missingSwitch} react=${reAct.status}:${String(reAct.body?.error)}`,
  );
  const gotTarget = await getKey(TA, taTwo, TB.id);
  const switchBack = await waitFor("Get it restores target and applies switch", async () => {
    const s = await accountsOf(TA);
    return TA.creds.some((c) => c.value.key === KEY_TWO && c.active) && s.switches["opencode-go"]?.missing === false &&
      s.accounts.find((a: any) => a.uid === taTwo)?.keyMissing === false;
  }, 7000);
  check("C TUI switch target: Get it from restores and retries the pending switch", gotTarget.status === 200 && switchBack);
  TA.engineHook = undefined;

  // TUI deletes a bound key without replacement + M1 online Get it.
  const MA = addNode("mch_3MA"); const MB = addNode("mch_3MB"); case3.push(MA, MB);
  await pairReady(MA, MB);
  await addKey(MA, KEY_ONE, "One");
  await waitFor("MB got One", () => MB.creds.length === 1);
  const mUid = uidOf("opencode-go", KEY_ONE);
  MA.creds.splice(0, 1);
  MA.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const ghost = await waitFor("TUI delete shows keyMissing", async () => {
    const a = (await accountsOf(MA)).accounts.find((x: any) => x.uid === mUid);
    return a?.keyMissing === true && a?.active === false;
  }, 5000);
  const mAct = await activateAcct(MA, mUid);
  const mGet = await getKey(MA, mUid, MB.id);
  const mRestored = await waitFor("online Get it restores", async () => {
    const a = (await accountsOf(MA)).accounts.find((x: any) => x.uid === mUid);
    return a?.keyMissing === false && MA.creds.some((c) => c.value.key === KEY_ONE);
  }, 6000);
  check(
    "C TUI deleted bound key: keyMissing state (no ghost/502), activate 409, online Get it restores",
    ghost && mAct.status === 409 && /key missing on this machine/.test(String(mAct.body?.error ?? "")) && mGet.status === 200 && mRestored,
    `get=${mGet.status} act=${mAct.status}`,
  );

  // M2/M3/M3b/M4/M5 get-key edge cases + M2/M4 UI button only for consented+online.
  const M2A = addNode("mch_3M2A"); const M2B = addNode("mch_3M2B"); case3.push(M2A, M2B);
  await pairReady(M2A, M2B);
  await addKey(M2A, KEY_ONE, "One");
  await waitFor("M2 B got", () => M2B.creds.length === 1);
  const m2Uid = uidOf("opencode-go", KEY_ONE);
  M2A.creds.splice(0, 1); M2A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  await waitFor("M2 missing", async () => (await accountsOf(M2A)).accounts.find((x: any) => x.uid === m2Uid)?.keyMissing === true, 4000);
  setOnline(M2A, M2B, false);
  const offGet = await getKey(M2A, m2Uid, M2B.id);
  const stillMissingOff = (await accountsOf(M2A)).accounts.find((x: any) => x.uid === m2Uid)?.keyMissing === true;
  setOnline(M2A, M2B, true);
  const onGet = await getKey(M2A, m2Uid, M2B.id);
  const restoredOn = await waitFor("M2 restore online", async () => (await accountsOf(M2A)).accounts.find((x: any) => x.uid === m2Uid)?.keyMissing === false, 5000);
  check("M2: Get it from offline machine returns clear error, restores when online", offGet.status === 503 && stillMissingOff && onGet.status === 200 && restoredOn, `off=${offGet.status} on=${onGet.status}`);
  unpair(M2A, M2B); await sleep(250);
  M2A.creds.splice(0, 1); M2A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  await refresh(M2A);
  const unpairedExplicit = await getKey(M2A, m2Uid, M2B.id);
  const unpairedAuto = await getKey(M2A, m2Uid);
  check("M3: Get it from unpaired machine returns 409 and brings no key", unpairedExplicit.status === 409 && unpairedAuto.status === 409 && M2A.creds.length === 0 && (await accountsOf(M2A)).accounts.find((x: any) => x.uid === m2Uid)?.keyMissing === true);
  // M3b foreign-origin account after unpair is hidden and returns 409.
  const F3A = addNode("mch_3F3A"); const F3B = addNode("mch_3F3B"); case3.push(F3A, F3B);
  await pairReady(F3A, F3B);
  await addKey(F3B, KEY_ONE, "FromB");
  await waitFor("F3A got", () => F3A.creds.length === 1);
  const f3Uid = uidOf("opencode-go", KEY_ONE);
  F3A.creds.splice(0, 1); F3A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  await waitFor("F3 missing", async () => (await accountsOf(F3A)).accounts.find((x: any) => x.uid === f3Uid)?.keyMissing === true, 4000);
  unpair(F3A, F3B); await sleep(250);
  const f3Snap = await accountsOf(F3A);
  const f3Explicit = await getKey(F3A, f3Uid, F3B.id);
  const f3Auto = await getKey(F3A, f3Uid);
  check("M3b: foreign-origin key stays safe after unpair (account hidden, explicit/auto get-key 409)", f3Snap.accounts.length === 0 && f3Explicit.status === 409 && f3Auto.status === 409 && F3A.creds.length === 0);
  // M4 paired but not consented.
  await pair(F3A, F3B); await reviewSettingsBoth(F3A, F3B); await sleep(300);
  const m4Snap = await accountsOf(F3A);
  const m4Explicit = await getKey(F3A, m2Uid, F3B.id);
  const m4Auto = await getKey(F3A, m2Uid);
  check("M4: paired but not consented returns 409 and brings no key", m4Snap.peers.find((p: any) => p.id === F3B.id)?.needsConsent === true && m4Explicit.status === 409 && m4Auto.status === 409 && F3A.creds.length === 0);
  // M5 peer holds only another key -> honest 404, no wrong adoption.
  const M5A = addNode("mch_3M5A"); const M5B = addNode("mch_3M5B"); case3.push(M5A, M5B);
  await pairReady(M5A, M5B);
  await addKey(M5A, KEY_ONE, "One"); await addKey(M5A, KEY_TWO, "Other");
  await waitFor("M5 B got both", () => M5B.creds.length === 2);
  const oneU = uidOf("opencode-go", KEY_ONE); const otherU = uidOf("opencode-go", KEY_TWO);
  for (const n of [M5A, M5B]) {
    const idx = n.creds.findIndex((c) => c.value.key === KEY_ONE);
    if (idx >= 0) n.creds.splice(idx, 1);
    n.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  }
  await waitFor("M5 both missing One", async () => (await accountsOf(M5A)).accounts.find((x: any) => x.uid === oneU)?.keyMissing === true && (await accountsOf(M5B)).accounts.find((x: any) => x.uid === oneU)?.keyMissing === true, 5000);
  const m5Get = await getKey(M5A, oneU, M5B.id);
  await sleep(400);
  const m5Snap = await accountsOf(M5A);
  check(
    "M5: peer holding only another key answers honestly (404), no wrong adoption, missing stays missing",
    m5Get.status === 404 && /not on this machine/i.test(String(m5Get.body?.error ?? "")) &&
      M5A.creds.length === 1 && M5A.creds[0]!.value.key === KEY_TWO &&
      m5Snap.accounts.find((x: any) => x.uid === oneU)?.keyMissing === true && !!m5Snap.accounts.find((x: any) => x.uid === otherU),
    `status=${m5Get.status}:${String(m5Get.body?.error)}`,
  );
  const uiSrc = readFileSync(join(import.meta.dir, "../../src/components/settings/SharedAccountsSection.tsx"), "utf8");
  const intSrc = readFileSync(join(import.meta.dir, "../../src/components/settings/IntegrationsSection.tsx"), "utf8");
  const revSrc = readFileSync(join(import.meta.dir, "../../src/components/settings/SharedSettingsSection.tsx"), "utf8");
  check(
    "M2/M4 UI: Get button only for consented + online machines; missing/removed anchors and Providers fallback present",
    /localConsent && p\.peerConsent && p\.online/.test(uiSrc) && /localConsent && p\.peerConsent && p\.online/.test(intSrc) &&
      !/snap\.peers\[0\]/.test(uiSrc) && /data-oc-account-key-missing/.test(uiSrc) && /data-oc-accounts-consent-removed/.test(uiSrc) &&
      /removed here on/.test(uiSrc) && /removed here on/.test(revSrc) &&
      /accountsUsable\s*=[\s\S]{0,260}accountsSnap\.engineReady/.test(intSrc) && /if \(!accountsUsable\) return true/.test(intSrc),
  );
  await quiet("case 3 three machines/replacement/missing", case3);
}

// ===== CASE 4 — 200-account limit, batched keys, absence/slow/retry, leak scan =====
{
  const case4: Node[] = [];
  const LARGE_KEYS: string[] = [];
  const A = addNode("mch_4LIMIT"); const B = addNode("mch_4LIMITB"); case4.push(A, B);
  for (let i = 0; i < 200; i++) {
    const key = `sk-check-limit-${String(i).padStart(3, "0")}-${"X".repeat(3000)}${String(i).padStart(4, "0")}`;
    LARGE_KEYS.push(key);
    A.creds.push({ id: `cred_limit_${i}`, integrationID: "opencode-go", label: `K${i}`, active: i === 0, value: { type: "key", key } });
  }
  await refresh(A);
  const limitSnap = await accountsOf(A);
  const extraKey = `sk-check-limit-extra-${"Y".repeat(40)}`;
  const refused = await addKey(A, extraKey, "Extra");
  LARGE_KEYS.push(extraKey);
  check(
    "limit: 200 accounts are accepted; adding a 201st is refused with a clear sentence",
    limitSnap.accounts.length === 200 && A.creds.length === 200 && refused.status === 400 && /200/.test(String(refused.body?.error ?? "")) && A.creds.length === 200,
    `accounts=${limitSnap.accounts.length} refused=${refused.status}:${String(refused.body?.error)}`,
  );
  const extraSeed = addNode("mch_4LIMITEXTRA");
  case4.push(extraSeed);
  for (let i = 0; i < 201; i++) {
    extraSeed.creds.push({ id: `cred_extra_${i}`, integrationID: "opencode-go", label: `E${i}`, active: i === 0, value: { type: "key", key: `sk-check-extra-${i}-${"Z".repeat(20)}` } });
  }
  await refresh(extraSeed);
  const extraSnap = await accountsOf(extraSeed);
  check(
    "limit: engine with 201 keys adopts 200 with a visible warning, never silent",
    extraSnap.accounts.length === 200 && extraSnap.warnings.some((w: string) => /Account limit reached \(200\)/.test(w)),
    `accounts=${extraSnap.accounts.length} warnings=${JSON.stringify(extraSnap.warnings)}`,
  );
  // Pair A/B: all 200 keys must arrive in batches until all are there.
  await pairReady(A, B);
  const allTransferred = await waitFor("200 keys transferred in batches", async () => {
    const sb = await accountsOf(B);
    return B.creds.length === 200 && sb.accounts.length === 200 && sb.accounts.every((a: any) => a.keyMissing === false);
  }, 25_000);
  const keyBatches = A.keyRequests.filter((r) => r.to === B.id && Array.isArray(r.body?.keys)).length;
  check(
    "keys: all 200 accounts' keys transfer to the paired machine in multiple batches, none silently lost",
    allTransferred && keyBatches >= 2 && B.creds.length === 200 && (await accountsOf(B)).accounts.every((a: any) => a.keyMissing === false),
    `Bcreds=${B.creds.length} batches=${keyBatches}`,
  );
  const bDisk = readFileSync(B.file, "utf8");
  const bSnapText = JSON.stringify(await accountsOf(B));
  check("limit/batch: no key text leaks into snapshots or disk state", !bDisk.includes("sk-check-limit") && !bSnapText.includes("sk-check-limit"));

  // Absence (empty/down engine) never removes accounts or creates tombstones.
  const E1 = addNode("mch_4E1"); const E2 = addNode("mch_4E2"); case4.push(E1, E2);
  await pairReady(E1, E2);
  await addKey(E1, KEY_ONE, "Stay");
  await waitFor("E2 got Stay", () => E2.creds.length === 1);
  const eUid = uidOf("opencode-go", KEY_ONE);
  const beforeA = labels(await accountsOf(E1)).join(); const beforeB = labels(await accountsOf(E2)).join();
  E2.engineMode = "empty"; await refresh(E2);
  E2.engineMode = "down"; await refresh(E2);
  E2.engineMode = "normal"; await refresh(E2);
  const absent = await waitFor("absence settles", async () => {
    const sa = await accountsOf(E1); const sb = await accountsOf(E2);
    return labels(sa).join() === beforeA && labels(sb).join() === beforeB && !(await tombstonesOf(E1)).includes(`account.${eUid}`);
  }, 4000);
  check("absence: empty or unreachable engine never removes accounts or creates tombstones", absent && E2.creds.length === 1);

  // Engine reset: empty list once, then another database's key with the same label -> two accounts, no tombstone.
  {
    const EM_A = addNode("mch_4EMA"); const EM_B = addNode("mch_4EMB"); case4.push(EM_A, EM_B);
    await pairReady(EM_A, EM_B);
    await addKey(EM_A, KEY_ONE, "Reset Label");
    await waitFor("EM B got key", () => EM_B.creds.length === 1);
    await refresh(EM_A);
    await setOnline(EM_A, EM_B, false);
    const emOld = uidOf("opencode-go", KEY_ONE); const emNew = uidOf("opencode-go", KEY_NEW);
    EM_A.engineMode = "empty"; await refresh(EM_A);
    await sleep(150);
    EM_A.creds = [{ id: "cred_em_new", integrationID: "opencode-go", label: "Reset Label", active: true, value: { type: "key", key: KEY_NEW } }];
    EM_A.engineMode = "normal"; await refresh(EM_A);
    await sleep(500);
    const emA = await accountsOf(EM_A); const emB = await accountsOf(EM_B);
    check(
      "engine reset: empty list once then a new key with the same label stays two accounts, no shared tombstone",
      emA.accounts.some((a: any) => a.uid === emOld && a.keyMissing === true) &&
        emA.accounts.some((a: any) => a.uid === emNew && a.keyMissing === false) &&
        !(await tombstonesOf(EM_A)).includes(`account.${emOld}`) &&
        !(await tombstonesOf(EM_B)).includes(`account.${emOld}`) &&
        EM_B.creds.some((c) => c.value.key === KEY_ONE),
      `A=${labels(emA)} B=${labels(emB)}`,
    );
  }

  // Strongly shrunken engine list (4 keys -> 1 key with the same label) never replaces/tombstones.
  {
    const SH_A = addNode("mch_4SHA"); const SH_B = addNode("mch_4SHB"); case4.push(SH_A, SH_B);
    await pairReady(SH_A, SH_B);
    for (const [k, l] of [[KEY_ONE, "Shrink Label"], [KEY_TWO, "Keep 2"], [KEY_THREE, "Keep 3"], [KEY_FOUR, "Keep 4"]] as const) await addKey(SH_A, k, l);
    await waitFor("SH B got 4 keys", () => SH_B.creds.length === 4);
    await refresh(SH_A);
    await setOnline(SH_A, SH_B, false);
    const shOld = uidOf("opencode-go", KEY_ONE); const shNew = uidOf("opencode-go", KEY_NEW);
    SH_A.creds = [{ id: "cred_sh_new", integrationID: "opencode-go", label: "Shrink Label", active: true, value: { type: "key", key: KEY_NEW } }];
    await refresh(SH_A);
    await sleep(500);
    const shA = await accountsOf(SH_A); const shB = await accountsOf(SH_B);
    check(
      "strongly shrunken engine list never creates a shared tombstone: old stays keyMissing, new account live",
      shA.accounts.some((a: any) => a.uid === shOld && a.keyMissing === true) &&
        shA.accounts.some((a: any) => a.uid === shNew && a.keyMissing === false) &&
        !(await tombstonesOf(SH_A)).includes(`account.${shOld}`) &&
        !(await tombstonesOf(SH_B)).includes(`account.${shOld}`) &&
        SH_B.creds.some((c) => c.value.key === KEY_ONE),
      `A=${labels(shA)} B=${labels(shB)}`,
    );
  }

  // Slow snapshot + failed start retry (with a paired machine so snapshots read the engine).
  const SL = addNode("mch_4SLOW"); const SLP = addNode("mch_4SLOWP"); case4.push(SL, SLP);
  link(SL, SLP, { online: false, encrypted: true });
  SL.engineMode = "slow"; SL.slowMs = 400;
  const t0 = Date.now();
  const fastSnap = await accountsOf(SL);
  const dt = Date.now() - t0;
  SL.engineMode = "normal";
  const settled = await waitFor("slow refresh settles", async () => { const s = await accountsOf(SL); return s.checking === false && s.engineReady === true; }, 3000);
  check("snapshot: slow engine answers known state + checking instead of hanging", dt < 600 && fastSnap.checking === true && settled, `ms=${dt}`);
  const FR = addNode("mch_4FAILRETRY"); case4.push(FR);
  link(FR, addNode("mch_4FAILRETRY_P"), { online: false, encrypted: true });
  case4.push(FR);
  FR.creds.push({ id: "cred_fr", integrationID: "opencode-go", label: "After Fail", active: true, value: { type: "key", key: KEY_ONE } });
  FR.engineMode = "down";
  const firstFail = await accountsOf(FR);
  await sleep(180);
  FR.engineMode = "normal";
  const recovered = await waitFor("failed start retried by next snapshot/read", async () => {
    const s = await accountsOf(FR);
    return s.accounts.length === 1 && s.accounts[0]?.label === "After Fail" && s.checking === false && s.engineReady === true;
  }, 5000);
  check("snapshot: a failed start is retried by the next snapshot/read", firstFail.engineReady === false && recovered);

  await quiet("case 4 limit/absence", case4);
  // Global key/fingerprint leak scan.
  for (const n of nodes.values()) {
    const ss = await sharedOf(n); const snap = await accountsOf(n); const disk = readFileSync(n.file, "utf8");
    const itemText = JSON.stringify(ss.items);
    const largeLeak = n.id.startsWith("mch_4LIMIT") && (disk.includes("sk-check-limit") || JSON.stringify(snap).includes("sk-check-limit"));
    check(
      `no key or fingerprint in ${n.id} shared items / snapshot / disk / events`,
      !largeLeak && !ALL_KEYS.some((k) => itemText.includes(k) || JSON.stringify(snap).includes(k) || disk.includes(k) || JSON.stringify(n.events).includes(k)) &&
        !/["a-f0-9]{64}/.test(itemText) && !JSON.stringify(snap).includes("fingerprint"),
    );
  }
}

// ===== CASE 5 — round-6 safe removal, leftovers, Add back, timers, race, limits =====
{
  const case5: Node[] = [];
  const activeKey = (n: Node) => n.creds.find((c) => c.integrationID === "opencode-go" && c.active)?.value.key;
  // B1/B2/B3/B4 reviewer blockers and Remove here + empty list.
  {
    const A = addNode("mch_5B1A"); const B = addNode("mch_5B1B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "GoneB1");
    await waitFor("B1 B got key", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    B.engineMode = "empty";
    await removeAcct(A, uid, "everywhere");
    const got = await waitFor("B1 B has tombstone, key deleted and pending ended on 204 while list empty", async () => {
      const sb = await accountsOf(B);
      return (await tombstonesOf(B)).includes(`account.${uid}`) && sb.accounts.length === 0 &&
        B.creds.length === 0 && pendingIds(B).length === 0;
    }, 6000);
    const disk = JSON.parse(readFileSync(B.file, "utf8"));
    const sameFileTombstone = !!disk.items[`account.${uid}`]?.deleted;
    B.engineMode = "normal";
    const settled = await waitFor("B1 B tombstone kept no revival", async () => {
      await refresh(B);
      const sa = await accountsOf(A); const sb = await accountsOf(B);
      return B.creds.length === 0 && pendingIds(B).length === 0 && !A.creds.some((c) => c.value.key === KEY_ONE) &&
        sa.accounts.length === 0 && sb.accounts.length === 0 && (await tombstonesOf(A)).includes(`account.${uid}`) && (await tombstonesOf(B)).includes(`account.${uid}`);
    }, 6000);
    check("B1: tombstone persists; key deleted and pending ends on 204 even with empty list; never revives", got && sameFileTombstone && settled, `got=${got} tomb=${sameFileTombstone}`);
  }
  {
    const A = addNode("mch_5B2A"); const B = addNode("mch_5B2B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "CrashGone");
    await waitFor("B2 B got key", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    const backupCreds: Cred[] = JSON.parse(JSON.stringify(B.creds));
    B.engineMode = "down";
    await removeAcct(A, uid, "everywhere");
    const recv = await waitFor("B2 B stored tombstone+pending while down", async () => (await tombstonesOf(B)).includes(`account.${uid}`) && pendingIds(B).length > 0, 6000);
    const st = JSON.parse(readFileSync(B.file, "utf8"));
    st.local.accounts.pendingDeletes = []; st.local.accounts.removed = {};
    writeFileSync(B.file, JSON.stringify(st, null, 2));
    nodes.delete(B.id); case5.splice(case5.indexOf(B), 1);
    const B2 = addNode(B.id); case5.push(B2);
    B2.creds = backupCreds.map((c) => JSON.parse(JSON.stringify(c)));
    link(A, B2); await sleep(150);
    const row = await waitFor("B2 crash window shows leftover row not revival", async () => {
      const sb = await accountsOf(B2); const sa = await accountsOf(A);
      return sa.accounts.length === 0 && sb.accounts.length === 0 && sb.leftoverKeys?.some((r: any) => r.uid === uid && /CrashGone/.test(r.label)) &&
        B2.creds.some((c) => c.value.key === KEY_ONE) && !A.creds.some((c) => c.value.key === KEY_ONE) && (await tombstonesOf(B2)).includes(`account.${uid}`);
    }, 7000);
    check("B2: tombstone without pending never revives; leftover row offers Add back/Delete here", recv && row, `recv=${recv} row=${row}`);
  }
  {
    const A = addNode("mch_5B3A"); const B = addNode("mch_5B3B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "EngRestore");
    await waitFor("B3 B got key", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    await removeAcct(A, uid, "everywhere");
    const gone = await waitFor("B3 both gone", async () => {
      await refresh(A); await refresh(B);
      return A.creds.length === 0 && B.creds.length === 0 && pendingIds(A).length === 0 && pendingIds(B).length === 0 && (await accountsOf(A)).accounts.length === 0 && (await accountsOf(B)).accounts.length === 0;
    }, 7000);
    A.creds.push({ id: "cred_5B3_restored", integrationID: "opencode-go", label: "EngRestore", active: true, value: { type: "key", key: KEY_ONE } });
    A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
    const row = await waitFor("B3 restored engine key shows leftover row only", async () => {
      const sa = await accountsOf(A); const sb = await accountsOf(B);
      return sa.accounts.length === 0 && sb.accounts.length === 0 && sa.leftoverKeys?.some((r: any) => r.uid === uid) && A.creds.length === 1 && B.creds.length === 0 && (await tombstonesOf(A)).includes(`account.${uid}`);
    }, 6000);
    const del = await local(A, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/delete-here`, {});
    const gone2 = await waitFor("B3 Delete here removes leftover key", async () => { await refresh(A); const sa = await accountsOf(A); return A.creds.length === 0 && !(sa.leftoverKeys ?? []).some((r: any) => r.uid === uid) && (await tombstonesOf(A)).includes(`account.${uid}`); }, 6000);
    check("B3: restored remover engine key stays removed (leftover row), Delete here removes it", gone && row && del.status === 200 && gone2, `gone=${gone} row=${row}`);
  }
  {
    const A = addNode("mch_5B4A"); const B = addNode("mch_5B4B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "LostGone");
    await waitFor("B4 B got key", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    await refresh(A); await refresh(B);
    const bCreds: Cred[] = JSON.parse(JSON.stringify(B.creds));
    unpair(A, B); await sleep(200);
    await removeAcct(A, uid, "everywhere");
    const aGone = await waitFor("B4 A tombstone kept key gone", async () => {
      await refresh(A);
      return A.creds.length === 0 && pendingIds(A).length === 0 && (await tombstonesOf(A)).includes(`account.${uid}`) && (await accountsOf(A)).accounts.length === 0;
    }, 6000);
    nodes.delete(B.id); case5.splice(case5.indexOf(B), 1);
    const stB = JSON.parse(readFileSync(B.file, "utf8"));
    stB.items = {}; stB.peers = {}; stB.clock = 0; stB.local = { accounts: { peerSignins: {}, localSignins: [], accountsAgreed: {}, peerAgreed: {}, pendingDeletes: [], removed: {}, switchNotices: [], warnings: [], heldIds: [], heldCreds: {} } };
    writeFileSync(B.file, JSON.stringify(stB, null, 2));
    const B2 = addNode(B.id); case5.push(B2); B2.creds = bCreds;
    await refresh(B2);
    const adopted = await waitFor("B4 lost state adopts own key", async () => (await accountsOf(B2)).accounts.some((a: any) => a.uid === uid), 4000);
    link(A, B2); await sleep(150);
    await reviewSettingsBoth(A, B2);
    await consentBoth(A, B2);
    const noRes = await waitFor("B4 lost state adoption cannot override tombstone", async () => {
      const sa = await accountsOf(A); const sb = await accountsOf(B2);
      return aGone && sa.accounts.length === 0 && sb.accounts.length === 0 && (await tombstonesOf(A)).includes(`account.${uid}`) && (await tombstonesOf(B2)).includes(`account.${uid}`) && A.creds.length === 0;
    }, 8000);
    check("B4: lost shared state re-adoption is beaten by the kept tombstone (no key returns to remover)", adopted && noRes, `adopted=${adopted} noRes=${noRes}`);
  }
  {
    const A = addNode("mch_5RHA"); const B = addNode("mch_5RHB"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "HereEmpty");
    await waitFor("RH empty B got", () => B.creds.some((c) => c.value.key === KEY_ONE));
    await refresh(A);
    const uid = uidOf("opencode-go", KEY_ONE);
    A.engineMode = "empty";
    const rem = await removeAcct(A, uid, "here");
    const mid = await waitFor("RH empty listed keyMissing localOnly removed", async () => {
      const sa = await accountsOf(A); const a = sa.accounts.find((x: any) => x.uid === uid);
      return rem.status === 200 && a?.keyMissing === true && a?.localOnly === true && sa.removedAccounts.some((r: any) => r.uid === uid);
    }, 4000);
    A.engineMode = "normal";
    const stayed = await waitFor("RH empty stays removed after engine returns", async () => {
      await refresh(A);
      const sa = await accountsOf(A); const a = sa.accounts.find((x: any) => x.uid === uid);
      return A.creds.length === 0 && pendingIds(A).length === 0 && a?.keyMissing === true && a?.localOnly === true;
    }, 6000);
    check("Remove here + empty list: never revived automatically; stays keyMissing localOnly", mid && stayed && B.creds.some((c) => c.value.key === KEY_ONE));
  }
  {
    const A = addNode("mch_5ABA"); const B = addNode("mch_5ABB"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "AddBack");
    await waitFor("AddBack B got", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    await removeAcct(A, uid, "everywhere");
    const gone = await waitFor("AddBack both gone", async () => {
      await refresh(A); await refresh(B);
      return A.creds.length === 0 && B.creds.length === 0 && pendingIds(A).length === 0 && pendingIds(B).length === 0 && (await accountsOf(A)).accounts.length === 0 && (await accountsOf(B)).accounts.length === 0;
    }, 7000);
    A.creds.push({ id: "cred_5AB_readd", integrationID: "opencode-go", label: "AddBack", active: true, value: { type: "key", key: KEY_ONE } });
    A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
    const row = await waitFor("AddBack TUI readd shows row", async () => (await accountsOf(A)).leftoverKeys?.some((r: any) => r.uid === uid), 5000);
    const addBack = await local(A, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/add-back`, {});
    const live = await waitFor("AddBack reaches all machines", async () => {
      const sa = await accountsOf(A); const sb = await accountsOf(B);
      const ai = (await sharedOf(A)).items[`account.${uid}`];
      const bi = (await sharedOf(B)).items[`account.${uid}`];
      return addBack.status === 200 && sa.accounts.some((a: any) => a.uid === uid && a.keyMissing === false) &&
        sb.accounts.some((a: any) => a.uid === uid && a.keyMissing === false) && B.creds.some((c) => c.value.key === KEY_ONE) &&
        ai?.deleted === false && bi?.deleted === false && ai?.value?.restoredAfter?.n === ai?.backups?.[0]?.rev?.n;
    }, 8000);
    check("Add back: explicit click restores tombstone with restoredAfter and reaches all machines", gone && row && live, `add=${addBack.status}`);
  }
  {
    // Live item created later than the removal on an offline machine: no pending, no deletion, tombstone wins.
    const A = addNode("mch_5LATA"); const B = addNode("mch_5LATB"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "LateAdd");
    await waitFor("LateAdd B got", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    await refresh(B);
    unpair(A, B); await sleep(200);
    await removeAcct(A, uid, "everywhere");
    const st = JSON.parse(readFileSync(B.file, "utf8"));
    if (st.items[`account.${uid}`]?.value) st.items[`account.${uid}`].value.createdAt = Date.now() + 5000;
    writeFileSync(B.file, JSON.stringify(st, null, 2));
    nodes.delete(B.id); case5.splice(case5.indexOf(B), 1);
    const B2 = addNode(B.id); case5.push(B2); B2.creds = [{ id: "cred_5LAT", integrationID: "opencode-go", label: "LateAdd", active: true, value: { type: "key", key: KEY_ONE } }];
    link(A, B2); await sleep(150); await reviewSettingsBoth(A, B2); await consentBoth(A, B2);
    const lat = await waitFor("LateAdd no pending no deletion row shown", async () => {
      const sb = await accountsOf(B2);
      return pendingIds(B2).length === 0 && B2.creds.length === 1 && sb.accounts.length === 0 && sb.leftoverKeys?.some((r: any) => r.uid === uid) && (await tombstonesOf(B2)).includes(`account.${uid}`);
    }, 6000);
    check("Rule B: live item created after removal -> no pending, no deletion, leftover row", lat);
  }
  // D: timers out (+10 s receive, +2 s after delete) real user switches inside old windows.
  {
    const A = addNode("mch_5T10A"); const B = addNode("mch_5T10B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "One"); await waitFor("T10 B One", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uOne = uidOf("opencode-go", KEY_ONE); const uTwo = uidOf("opencode-go", KEY_TWO);
    await activateAcct(A, uOne);
    await waitFor("T10 both One", async () => A.creds.some((c) => c.value.key === KEY_ONE && c.active) && B.creds.some((c) => c.value.key === KEY_ONE && c.active));
    await addKey(B, KEY_TWO, "Two");
    await waitFor("T10 A got Two", () => A.creds.some((c) => c.value.key === KEY_TWO));
    const aTwo = A.creds.find((c) => c.value.key === KEY_TWO)!;
    for (const c of A.creds) if (c.integrationID === "opencode-go") c.active = c.value.key === KEY_TWO;
    A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: aTwo.id } });
    const t10 = await waitFor("T10 switch accepted within old 10s window", async () => {
      const sw = (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account;
      return sw === uTwo && B.creds.some((c) => c.value.key === KEY_TWO && c.active);
    }, 3000);
    await refresh(A); await sleep(250);
    const stays = A.creds.some((c) => c.value.key === KEY_TWO && c.active) && B.creds.some((c) => c.value.key === KEY_TWO && c.active);
    check("D timer 10s out: real switch to freshly received key is accepted and not reverted", t10 && stays);
  }
  {
    const A = addNode("mch_5T2A"); const B = addNode("mch_5T2B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "One"); await addKey(A, KEY_TWO, "Two"); await addKey(A, KEY_THREE, "Three");
    await waitFor("T2 both 3", () => A.creds.length === 3 && B.creds.length === 3);
    const uOne = uidOf("opencode-go", KEY_ONE); const uTwo = uidOf("opencode-go", KEY_TWO); const uThree = uidOf("opencode-go", KEY_THREE);
    await activateAcct(A, uOne);
    await waitFor("T2 both One", async () => A.creds.some((c) => c.value.key === KEY_ONE && c.active) && B.creds.some((c) => c.value.key === KEY_ONE && c.active));
    await removeAcct(A, uTwo, "here");
    for (const c of A.creds) if (c.integrationID === "opencode-go") c.active = c.value.key === KEY_THREE;
    const aThree = A.creds.find((c) => c.value.key === KEY_THREE)!;
    A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: aThree.id } });
    const t2 = await waitFor("T2 switch accepted within old 2s window", async () => {
      const sw = (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account;
      return sw === uThree && B.creds.some((c) => c.value.key === KEY_THREE && c.active);
    }, 3000);
    check("D timer 2s out: real switch right after Remove here is accepted", t2);
  }
  // E: sender side hides account.* and accountactive.* until account consent.
  {
    const A = addNode("mch_5EA"); const B = addNode("mch_5EB"); case5.push(A, B);
    await addKey(A, KEY_ONE, "WireHidden");
    const uid = uidOf("opencode-go", KEY_ONE);
    await pair(A, B); await reviewSettingsBoth(A, B); await sleep(400);
    const pre = A.rawRequests.filter((r) => r.to === B.id && r.path.includes("/shared-settings/peer/") && (r.path.endsWith("/sync") || r.path.endsWith("/items")));
    const leaked = pre.some((r) => (r.body ?? "").includes(`account.${uid}`) || (r.body ?? "").includes("accountactive."));
    const bItemsBefore = Object.keys((await sharedOf(B)).items).filter((id) => id.startsWith("account"));
    await consentBoth(A, B);
    const after = await waitFor("E consent sync sends account items", async () => {
      const sb = await sharedOf(B); const sa = await sharedOf(A);
      return Object.keys(sb.items).some((id) => id === `account.${uid}`) && Object.keys(sa.items).some((id) => id.startsWith("accountactive."));
    }, 5000);
    const post = A.rawRequests.filter((r) => r.to === B.id && r.path.includes("/shared-settings/peer/"));
    const sentAfter = post.some((r) => (r.body ?? "").includes(`account.${uid}`));
    check("E: unconsented shared-settings wire body never carries account.*/accountactive.*; consent sends them", pre.length > 0 && !leaked && bItemsBefore.length === 0 && after && sentAfter, `pre=${pre.length} leaked=${leaked}`);
  }
  // F: requested only counts with an open request for that uid and peer.
  {
    const A = addNode("mch_5FA"); const B = addNode("mch_5FB"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "FKey");
    await waitFor("F B got key", () => B.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    await removeAcct(B, uid, "here");
    const missing = await waitFor("F B missing localOnly", async () => {
      const sb = await accountsOf(B); const b = sb.accounts.find((x: any) => x.uid === uid);
      return b?.keyMissing === true && b?.localOnly === true && B.creds.length === 0;
    }, 5000);
    const hmac = await hmacFor(A.id, B.id, "opencode-go", KEY_ONE);
    const forged = await peerPost(B, A.id, "/api/webui/shared-accounts/peer/keys", { v: 1, keys: [{ itemID: `account.${uid}`, integrationID: "opencode-go", value: { type: "key", key: KEY_ONE }, fingerprint: hmac, requested: true }] }, true);
    await sleep(250);
    const stillMissing = !B.creds.some((c) => c.value.key === KEY_ONE) && (await accountsOf(B)).accounts.find((x: any) => x.uid === uid)?.keyMissing === true;
    const get = await getKey(B, uid, A.id);
    const restored = await waitFor("F explicit Get restores", async () => {
      const sb = await accountsOf(B); const b = sb.accounts.find((x: any) => x.uid === uid);
      return get.status === 200 && b?.keyMissing === false && b?.localOnly === false && B.creds.some((c) => c.value.key === KEY_ONE);
    }, 6000);
    check("F: raw requested:true without an open request is refused; explicit Get restores", missing && forged.status === 200 && !(forged.body?.received ?? []).includes(uid) && stillMissing && restored, `forged=${JSON.stringify(forged.body)} get=${get.status}`);
  }
  // 12 quick add/remove cycles: every new key arrives (12/12) despite metadata/key ordering.
  {
    const P = addNode("mch_5CYP"); const Q = addNode("mch_5CYQ"); case5.push(P, Q);
    await pairReady(P, Q);
    let delivered = 0;
    const cycleKeys: string[] = [];
    for (let i = 0; i < 12; i++) {
      const key = `sk-check-cycle-${String(i).padStart(2, "0")}-${"C".repeat(16)}`;
      cycleKeys.push(key); ALL_KEYS.push(key);
      await addKey(P, key, `Cycle ${i}`);
      const arrived = await waitFor(`cycle ${i} key at Q`, () => Q.creds.some((c) => c.value.key === key), 5000);
      if (arrived) delivered++;
      const uid = uidOf("opencode-go", key);
      await removeAcct(P, uid, "everywhere");
      const gone = await waitFor(`cycle ${i} removed both`, async () => {
        await refresh(P); await refresh(Q);
        return P.creds.length === 0 && Q.creds.length === 0 && pendingIds(P).length === 0 && pendingIds(Q).length === 0 &&
          (await accountsOf(P)).accounts.length === 0 && (await accountsOf(Q)).accounts.length === 0;
      }, 8000);
      if (!gone) break;
    }
    check("C key race: 12 quick add/remove cycles deliver all keys (12/12)", delivered === 12, `delivered=${delivered}/12`);
    const snapP = JSON.stringify(await accountsOf(P)); const snapQ = JSON.stringify(await accountsOf(Q));
    const diskP = readFileSync(P.file, "utf8"); const diskQ = readFileSync(Q.file, "utf8");
    const leak = cycleKeys.some((k) => diskP.includes(k) || diskQ.includes(k) || snapP.includes(k) || snapQ.includes(k));
    check("C key race: no cycle key in state or snapshots", !leak);
  }
  // G: peer-synced accounts are bounded at 200 with one plain warning, nothing deleted.
  {
    const P = addNode("mch_5GP"); const Q = addNode("mch_5GQ"); case5.push(P, Q);
    const keysP: string[] = []; const keysQ: string[] = [];
    for (let i = 0; i < 150; i++) {
      const kp = `sk-check-peerlimit-P${i}-${"P".repeat(16)}`; keysP.push(kp);
      const kq = `sk-check-peerlimit-Q${i}-${"Q".repeat(16)}`; keysQ.push(kq);
      P.creds.push({ id: `cred_5GP_${i}`, integrationID: "opencode-go", label: `P${i}`, active: i === 0, value: { type: "key", key: kp } });
      Q.creds.push({ id: `cred_5GQ_${i}`, integrationID: "opencode-go", label: `Q${i}`, active: i === 0, value: { type: "key", key: kq } });
    }
    await refresh(P); await refresh(Q);
    await pairReady(P, Q);
    const bounded = await waitFor("G both bounded 200", async () => {
      const sp = await accountsOf(P); const sq = await accountsOf(Q);
      return sp.accounts.length === 200 && sq.accounts.length === 200 && P.creds.length === 200 && Q.creds.length === 200 &&
        sp.warnings.filter((w: string) => /200/.test(w)).length === 1 && sq.warnings.filter((w: string) => /200/.test(w)).length === 1;
    }, 12000);
    const sp = await accountsOf(P); const sq = await accountsOf(Q);
    const leak = keysP.some((k) => JSON.stringify(sp).includes(k) || readFileSync(P.file, "utf8").includes(k)) || keysQ.some((k) => JSON.stringify(sq).includes(k) || readFileSync(Q.file, "utf8").includes(k));
    check("G: received accounts bounded at 200 with one plain warning, nothing deleted or leaked", bounded && !leak, `P=${sp.accounts.length}/${P.creds.length} Q=${sq.accounts.length}/${Q.creds.length} warn=${JSON.stringify(sp.warnings)}`);
  }
  // Restored live item from N clears M's removed marker and pending in the same commit (M engine off during removal).
  {
    const M = addNode("mch_5RM"); const N = addNode("mch_5RN"); case5.push(M, N);
    await pairReady(M, N);
    await addKey(N, KEY_ONE, "RestoredLive");
    await waitFor("restore M got key", () => M.creds.some((c) => c.value.key === KEY_ONE));
    const uid = uidOf("opencode-go", KEY_ONE);
    await refresh(M); await refresh(N); await sleep(250);
    M.engineMode = "down";
    const rem = await removeAcct(M, uid, "everywhere");
    const removedOnM = await waitFor("M tombstone + removed + pending while engine down", async () => {
      const st = stateOf(M); const loc = st.local?.accounts ?? {};
      return rem.status === 200 && st.items[`account.${uid}`]?.deleted === true && typeof loc.removed?.[uid] === "number" &&
        (loc.pendingDeletes ?? []).some((p: any) => p.uid === uid) && M.creds.some((c) => c.value.key === KEY_ONE);
    }, 6000);
    const nGone = await waitFor("restore N got tombstone and deleted key", async () => {
      await refresh(N); return N.creds.length === 0 && (await tombstonesOf(N)).includes(`account.${uid}`);
    }, 7000);
    N.creds.push({ id: "cred_restore_5RN", integrationID: "opencode-go", label: "RestoredLive", active: true, value: { type: "key", key: KEY_ONE } });
    N.accounts.onEngineEvent({ type: "credential.updated", data: {} });
    const nRow = await waitFor("restore N leftover row before Add back", async () => (await accountsOf(N)).leftoverKeys?.some((r: any) => r.uid === uid), 5000);
    const addBack = await local(N, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/add-back`, {});
    const liveOnM = await waitFor("restore M live restored item with removed/pending cleared in same file", () => {
      const disk = stateOf(M); const loc = disk.local?.accounts ?? {}; const acc = disk.items[`account.${uid}`];
      return !!acc && acc.deleted === false && !!acc.value?.restoredAfter &&
        !(uid in (loc.removed ?? {})) && !(loc.pendingDeletes ?? []).some((p: any) => p.uid === uid);
    }, 8000);
    M.engineMode = "normal";
    const mSurvives = await waitFor("restore M key survives after engine returns", async () => {
      await refresh(M);
      const sm = await accountsOf(M); const acc = sm.accounts.find((a: any) => a.uid === uid);
      return M.creds.some((c) => c.value.key === KEY_ONE) && acc?.keyMissing === false && !acc?.localOnly &&
        !(sm.removedAccounts ?? []).some((r: any) => r.uid === uid) && !(sm.leftoverKeys ?? []).some((r: any) => r.uid === uid) &&
        typeof localState(M).removed?.[uid] !== "number" && !(localState(M).pendingDeletes ?? []).some((p: any) => p.uid === uid);
    }, 7000);
    const onlyM = await local(M, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/local-only`, { localOnly: true });
    const listed = await waitFor("restore M Only this machine stays listed", async () => {
      const sm = await accountsOf(M); const acc = sm.accounts.find((a: any) => a.uid === uid);
      return onlyM.status === 200 && acc?.localOnly === true && acc?.keyMissing === false &&
        !(sm.removedAccounts ?? []).some((r: any) => r.uid === uid) && !(sm.leftoverKeys ?? []).some((r: any) => r.uid === uid);
    }, 4000);
    check(
      "restore: live shared restoredAfter clears M removed/pending in same commit; key survives; Only this machine stays listed",
      removedOnM && nGone && nRow && addBack.status === 200 && liveOnM && mSurvives && listed,
      `rem=${removedOnM} nGone=${nGone} nRow=${nRow} live=${liveOnM} survives=${mSurvives} listed=${listed}`,
    );
  }
  // Restored live item resets the per-peer asked set and automatically fetches a missing key.
  {
    const M = addNode("mch_5AKM"); const N = addNode("mch_5AKN"); case5.push(M, N);
    await pairReady(M, N);
    await addKey(N, KEY_TWO, "AskRestored");
    await waitFor("ask M got key", () => M.creds.some((c) => c.value.key === KEY_TWO));
    const uid = uidOf("opencode-go", KEY_TWO);
    await refresh(M); await refresh(N); await sleep(250);
    // Break M's key and re-link so requestMissingKeys runs once and records this uid in asked.
    M.creds = M.creds.filter((c) => c.value.key !== KEY_TWO);
    M.accounts.onEngineEvent({ type: "credential.updated", data: {} });
    await waitFor("ask M keyMissing", async () => (await accountsOf(M)).accounts.find((a: any) => a.uid === uid)?.keyMissing === true, 4000);
    M.accounts.onPeerLink(N.id);
    const gotAgain = await waitFor("ask M re-asked and got key", () => M.creds.some((c) => c.value.key === KEY_TWO), 5000);
    await refresh(M); await sleep(150);
    // Engine off and key missing at removal: pending holds the old credential id, key is gone.
    M.engineMode = "down";
    M.creds = M.creds.filter((c) => c.value.key !== KEY_TWO);
    const rem = await removeAcct(M, uid, "everywhere");
    const removedOnM = await waitFor("ask M tombstone + removed + pending while engine down", async () => {
      const st = stateOf(M); const loc = st.local?.accounts ?? {};
      return rem.status === 200 && st.items[`account.${uid}`]?.deleted === true && typeof loc.removed?.[uid] === "number" &&
        (loc.pendingDeletes ?? []).some((p: any) => p.uid === uid);
    }, 6000);
    const nGone = await waitFor("ask N got tombstone and deleted key", async () => {
      await refresh(N); return N.creds.length === 0 && (await tombstonesOf(N)).includes(`account.${uid}`);
    }, 7000);
    N.creds.push({ id: "cred_restore_5AKN", integrationID: "opencode-go", label: "AskRestored", active: true, value: { type: "key", key: KEY_TWO } });
    N.accounts.onEngineEvent({ type: "credential.updated", data: {} });
    const nRow = await waitFor("ask N leftover row before Add back", async () => (await accountsOf(N)).leftoverKeys?.some((r: any) => r.uid === uid), 5000);
    M.engineMode = "normal";
    const addBack = await local(N, "POST", `/api/webui/shared-accounts/account/${encodeURIComponent(uid)}/add-back`, {});
    const fetched = await waitFor("ask M auto-asks again and gets missing key", async () => {
      const disk = stateOf(M); const loc = disk.local?.accounts ?? {};
      const sm = await accountsOf(M); const acc = sm.accounts.find((a: any) => a.uid === uid);
      return !(uid in (loc.removed ?? {})) && !(loc.pendingDeletes ?? []).some((p: any) => p.uid === uid) &&
        M.creds.some((c) => c.value.key === KEY_TWO) && acc?.keyMissing === false && acc?.localOnly === false &&
        !(sm.removedAccounts ?? []).some((r: any) => r.uid === uid) && !(sm.leftoverKeys ?? []).some((r: any) => r.uid === uid);
    }, 8000);
    check(
      "restore: live shared restoredAfter resets st.asked and fetches a missing key automatically",
      gotAgain && removedOnM && nGone && nRow && addBack.status === 200 && fetched,
      `again=${gotAgain} rem=${removedOnM} nGone=${nGone} nRow=${nRow} fetched=${fetched}`,
    );
  }
  // Remove here stays a localOnly removed account (restore clearing must not touch it).
  {
    const R = addNode("mch_5RHH"); const S = addNode("mch_5RHS"); case5.push(R, S);
    await pairReady(R, S);
    await addKey(S, KEY_THREE, "HereStays");
    await waitFor("here R got key", () => R.creds.some((c) => c.value.key === KEY_THREE));
    const uid = uidOf("opencode-go", KEY_THREE);
    await refresh(R); await refresh(S); await sleep(250);
    R.engineMode = "down";
    await removeAcct(R, uid, "here");
    const mid = await waitFor("here R localOnly removed pending while engine down", async () => {
      const st = stateOf(R); const loc = st.local?.accounts ?? {}; const acc = st.items[`account.${uid}`];
      return acc?.deleted === false && acc?.localOnly === true && typeof loc.removed?.[uid] === "number" &&
        (loc.pendingDeletes ?? []).some((p: any) => p.uid === uid);
    }, 5000);
    R.engineMode = "normal";
    await refresh(R);
    await addKey(S, KEY_FOUR, "Other");
    await waitFor("here R got other key", () => R.creds.some((c) => c.value.key === KEY_FOUR), 5000);
    await refresh(R); await sleep(200);
    const st = stateOf(R); const loc = st.local?.accounts ?? {}; const acc = st.items[`account.${uid}`];
    const snap = await accountsOf(R); const view = snap.accounts.find((a: any) => a.uid === uid);
    const stayed = mid && acc?.localOnly === true && typeof loc.removed?.[uid] === "number" && view?.localOnly === true && view?.keyMissing === true &&
      (snap.removedAccounts ?? []).some((r: any) => r.uid === uid) && S.creds.some((c) => c.value.key === KEY_THREE);
    check("Remove here: live localOnly account keeps its removed marker and is not cleared as restored", stayed, `mid=${mid} view=${JSON.stringify(view)}`);
  }
  // TUI switches vs refresh/event order; alternating machines end at the last click.
  {
    const setupSwitch = async (name: string) => {
      const A = addNode(`${name}_A`); const B = addNode(`${name}_B`); case5.push(A, B);
      await pairReady(A, B);
      await addKey(A, KEY_ONE, "SwOne"); await addKey(A, KEY_TWO, "SwTwo");
      await waitFor(`${name} B got both keys`, () => A.creds.length === 2 && B.creds.length === 2, 8000);
      const uOne = uidOf("opencode-go", KEY_ONE); const uTwo = uidOf("opencode-go", KEY_TWO);
      await activateAcct(A, uOne);
      await waitFor(`${name} both One`, async () =>
        activeKey(A) === KEY_ONE && activeKey(B) === KEY_ONE &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uOne &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uOne, 6000);
      // Mock engine emits no SSE events: clear proxy activation records left by setup.
      A.accounts.onEngineReconnect(); B.accounts.onEngineReconnect();
      return { A, B, uOne, uTwo };
    };
    const tui = (n: Node, key: string) => {
      const cred = n.creds.find((c) => c.integrationID === "opencode-go" && c.value.key === key)!;
      for (const c of n.creds) if (c.integrationID === "opencode-go") c.active = c.id === cred.id;
      return cred;
    };
    {
      const { A, B, uTwo } = await setupSwitch("mch_5SWU");
      const credTwo = tui(A, KEY_TWO);
      A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
      A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: credTwo.id } });
      const ok = await waitFor("switch updated before switched accepted", async () =>
        activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo, 6000);
      check("switch: updated before switched — person's switch kept and shared on both", ok, `A=${String(activeKey(A)).slice(-4)} B=${String(activeKey(B)).slice(-4)}`);
    }
    {
      const { A, B, uTwo } = await setupSwitch("mch_5SWR");
      A.engineMode = "slow"; A.slowMs = 250;
      const refreshP = local(A, "POST", "/api/webui/shared-accounts/refresh", {});
      await sleep(40);
      const credTwo = tui(A, KEY_TWO);
      A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: credTwo.id } });
      await refreshP;
      A.engineMode = "normal";
      const ok = await waitFor("switch while refresh running accepted", async () =>
        activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo, 6000);
      check("switch: refresh running + TUI switch — applySwitches adopts and does not revert", ok, `A=${String(activeKey(A)).slice(-4)} B=${String(activeKey(B)).slice(-4)}`);
    }
    {
      const { A, B, uTwo } = await setupSwitch("mch_5SWB");
      A.engineMode = "slow"; A.slowMs = 250;
      const refreshP = local(A, "POST", "/api/webui/shared-accounts/refresh", {});
      await sleep(40);
      const credTwo = tui(A, KEY_TWO);
      A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
      A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: credTwo.id } });
      await refreshP;
      A.engineMode = "normal";
      const ok = await waitFor("switch with refresh + both events accepted", async () =>
        activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo, 6000);
      check("switch: refresh running + updated and switched together — switch not lost", ok, `A=${String(activeKey(A)).slice(-4)} B=${String(activeKey(B)).slice(-4)}`);
    }
    {
      const { A, B, uOne, uTwo } = await setupSwitch("mch_5SWALT");
      let all = true;
      for (let i = 0; i < 4; i++) {
        const targetKey = i % 2 === 0 ? KEY_TWO : KEY_ONE;
        const targetUid = i % 2 === 0 ? uTwo : uOne;
        const who = i % 2 === 0 ? A : B;
        const cred = tui(who, targetKey);
        who.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: cred.id } });
        const ok = await waitFor(`alternating switch ${i}`, async () =>
          activeKey(A) === targetKey && activeKey(B) === targetKey &&
          (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === targetUid &&
          (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === targetUid, 6000);
        if (!ok) { all = false; break; }
      }
      await sleep(300);
      const finalOk = activeKey(A) === KEY_ONE && activeKey(B) === KEY_ONE &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uOne &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uOne;
      check("switch: two machines switching alternately converge to the last click, no ping-pong", all && finalOk, `A=${String(activeKey(A)).slice(-4)} B=${String(activeKey(B)).slice(-4)}`);
    }
    {
      // Web UI activations without any peer must not leave open entries that later swallow a TUI switch.
      const A = addNode("mch_5SWNP_A"); const B = addNode("mch_5SWNP_B"); case5.push(A, B);
      await addKey(A, KEY_ONE, "NPOne"); await addKey(A, KEY_TWO, "NPTwo");
      const uOne = uidOf("opencode-go", KEY_ONE); const uTwo = uidOf("opencode-go", KEY_TWO);
      await activateAcct(A, uTwo); await activateAcct(A, uOne);
      await pairReady(A, B);
      await waitFor("SWNP paired One", async () =>
        B.creds.some((c) => c.value.key === KEY_ONE) && B.creds.some((c) => c.value.key === KEY_TWO) &&
        activeKey(A) === KEY_ONE && activeKey(B) === KEY_ONE &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uOne &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uOne, 8000);
      const credTwo = tui(A, KEY_TWO);
      A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: credTwo.id } });
      const ok = await waitFor("SWNP TUI switch Two after pairing", async () =>
        activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo, 6000);
      check("switch: pre-peer web UI activations leave no open entries; later TUI switch after pairing is accepted",
        ok, `A=${String(activeKey(A)).slice(-4)} B=${String(activeKey(B)).slice(-4)}`);
    }
    {
      // Activating a credential that is already active calls no activate and records no entry.
      const A = addNode("mch_5SWSAME_A"); const B = addNode("mch_5SWSAME_B"); case5.push(A, B);
      await pairReady(A, B);
      await addKey(A, KEY_ONE, "SameOne"); await addKey(A, KEY_TWO, "SameTwo");
      await waitFor("SWSAME B got both", () => A.creds.length === 2 && B.creds.length === 2, 8000);
      const uOne = uidOf("opencode-go", KEY_ONE); const uTwo = uidOf("opencode-go", KEY_TWO);
      await activateAcct(A, uOne);
      await waitFor("SWSAME both One", async () =>
        activeKey(A) === KEY_ONE && activeKey(B) === KEY_ONE &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uOne &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uOne, 6000);
      A.accounts.onEngineReconnect(); B.accounts.onEngineReconnect();
      const callsBefore = A.engineCalls.length;
      await activateAcct(A, uOne);
      const skippedActivate = !A.engineCalls.slice(callsBefore).some((c) => /\/activate$/.test(c));
      const credTwo = tui(A, KEY_TWO);
      A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: credTwo.id } });
      const toTwo = await waitFor("SWSAME TUI switch Two", async () =>
        activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo, 6000);
      const credOne = tui(A, KEY_ONE);
      A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: credOne.id } });
      const back = await waitFor("SWSAME TUI switch back One", async () =>
        activeKey(A) === KEY_ONE && activeKey(B) === KEY_ONE &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uOne &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uOne, 6000);
      check("switch: already-active activation neither calls engine activate nor records an entry, so TUI switch to it is not swallowed",
        skippedActivate && toTwo && back, `skipped=${skippedActivate} toTwo=${toTwo} back=${back}`);
    }
    {
      // Real engine behavior: creating the first key of a provider with activate:false
      // still makes it active and emits credential.switched; connect/key activates the new key.
      const A = addNode("mch_5SWF_A"); const B = addNode("mch_5SWF_B"); case5.push(A, B);
      A.engineEvents = true; B.engineEvents = true;
      await pairReady(A, B);
      const uTwo = uidOf("opencode-go", KEY_TWO);
      await addKey(A, KEY_ONE, "FS One"); await addKey(A, KEY_TWO, "FS Two");
      const labelsOnBoth = await waitFor("FS labels on both machines", async () =>
        (await accountsOf(A)).accounts.length === 2 && (await accountsOf(B)).accounts.length === 2, 6000);
      const act = await activateAcct(A, uTwo);
      const ok = await waitFor("FS second active on both", async () =>
        A.creds.length === 2 && B.creds.length === 2 &&
        activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo, 6000);
      await sleep(400);
      const stayed = ok && activeKey(A) === KEY_TWO && activeKey(B) === KEY_TWO &&
        (await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo &&
        (await sharedOf(B)).items["accountactive.opencode-go"]?.value?.account === uTwo;
      check("switch: fresh pair, two keys added, second activated at once stays on the second (first-key auto-activation is ours)",
        labelsOnBoth && act.status === 200 && stayed,
        `labels=${labelsOnBoth} act=${act.status} A=${String(activeKey(A)).slice(-4)} B=${String(activeKey(B)).slice(-4)} shared=${(await sharedOf(A)).items["accountactive.opencode-go"]?.value?.account === uTwo}`);
    }
  }
  // Pending ends on 204 even for the last key; a restored same credential id shows a leftover row.
  {
    const A = addNode("mch_5P204A"); const B = addNode("mch_5P204B"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "LastKey204");
    await waitFor("P204 B got key", () => B.creds.some((c) => c.value.key === KEY_ONE));
    await refresh(A);
    const uid = uidOf("opencode-go", KEY_ONE);
    const credId = A.creds[0]!.id;
    await removeAcct(A, uid, "everywhere");
    const cleared = await waitFor("P204 pending clears for last key", async () => {
      await refresh(A); await refresh(B);
      return A.creds.length === 0 && B.creds.length === 0 && pendingIds(A).length === 0 && pendingIds(B).length === 0 &&
        (await tombstonesOf(A)).includes(`account.${uid}`) && (await tombstonesOf(B)).includes(`account.${uid}`);
    }, 7000);
    A.creds.push({ id: credId, integrationID: "opencode-go", label: "LastKey204", active: true, value: { type: "key", key: KEY_ONE } });
    A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
    const leftover = await waitFor("P204 restored same id shows leftover row", async () => {
      const sa = await accountsOf(A);
      return sa.accounts.length === 0 && sa.leftoverKeys?.some((r: any) => r.uid === uid) &&
        A.creds.some((c) => c.id === credId && c.value.key === KEY_ONE) && pendingIds(A).length === 0 &&
        (await tombstonesOf(A)).includes(`account.${uid}`);
    }, 6000);
    check("pending: last key removed -> pending 0 with 204 (empty list); same credential id restored -> leftover row, not deleted", cleared && leftover, `cleared=${cleared} leftover=${leftover}`);
  }
  // An empty or strongly shorter engine list does not forget credential ids held before.
  {
    const A = addNode("mch_5SHORTA"); const B = addNode("mch_5SHORTB"); case5.push(A, B);
    await pairReady(A, B);
    await addKey(A, KEY_ONE, "ShortOne"); await addKey(A, KEY_TWO, "ShortTwo");
    await waitFor("SHORT B got both", async () => {
      await refresh(B);
      return B.creds.some((c) => c.value.key === KEY_ONE) && B.creds.some((c) => c.value.key === KEY_TWO) && (localState(B).heldIds ?? []).length === 2;
    }, 6000);
    const uid = uidOf("opencode-go", KEY_ONE);
    const oneId = B.creds.find((c) => c.value.key === KEY_ONE)!.id;
    await sleep(300);
    B.engineHook = async (path, method) => {
      if (method === "GET" && path === "/api/credential") {
        return Response.json({ data: B.creds.filter((c) => c.value.key !== KEY_ONE).map((c) => JSON.parse(JSON.stringify(c))) });
      }
      return "continue";
    };
    await refresh(B);
    const keptId = (localState(B).heldCreds?.[uid] ?? []).includes(oneId);
    await removeAcct(A, uid, "everywhere");
    const deleted = await waitFor("SHORT tombstone captures hidden cred id and deletes it", async () => {
      const sb = await accountsOf(B);
      return (await tombstonesOf(B)).includes(`account.${uid}`) && !B.creds.some((c) => c.value.key === KEY_ONE) &&
        B.creds.some((c) => c.value.key === KEY_TWO) && !sb.accounts.some((a: any) => a.uid === uid) && pendingIds(B).length === 0;
    }, 7000);
    B.engineHook = undefined;
    await refresh(B);
    const safe = (await accountsOf(B)).accounts.length === 1 && B.creds.length === 1 && B.creds[0]!.value.key === KEY_TWO &&
      !A.creds.some((c) => c.value.key === KEY_ONE);
    check("heldCreds: short list before tombstone keeps held ids; hidden key is deleted, not revived", keptId && deleted && safe, `kept=${keptId} del=${deleted} safe=${safe} pending=${JSON.stringify(pendingIds(B))} creds=${B.creds.map((c) => c.label).join(",")} acct=${(await accountsOf(B)).accounts.map((a: any) => a.label).join(",")} leftover=${(await accountsOf(B)).leftoverKeys.length}`);
  }
  // First review "Use this machine's" with a local tombstone keeps the tombstone and its shared form.
  {
    const uid = uidOf("opencode-go", KEY_ONE); const id = `account.${uid}`; const self = "mch_5REVA";
    const st: any = emptySharedState();
    st.items[id] = { v: 1, rev: { n: 100, by: self }, origin: self, updatedAt: 100, deleted: true, localOnly: false,
      backups: [{ deleted: false, origin: self, rev: { n: 99, by: self }, updatedAt: 99, value: { integrationID: "opencode-go", label: "Tomb", suffix: "2222", createdAt: 1 } }], known: {} };
    st.peers["mch_5REVB"] = { reviewed: false, lastSyncAt: null, status: "needs review", dirty: false,
      pendingReview: { items: [{ id, v: 1, rev: { n: 200, by: "mch_5REVB" }, origin: "mch_5REVB", updatedAt: 200, deleted: false, value: { integrationID: "opencode-go", label: "Remote", suffix: "2222", createdAt: 1 } }], receivedAt: 1 } };
    applyReviewDecisions(st, "mch_5REVB", [{ id, choice: "local" }], { selfId: self, now: 1000 });
    const it = st.items[id]!;
    check("first review: Use this machine's with a local tombstone keeps the tombstone, never a never-here marker",
      it.deleted === true && it.rev.n === 100 && it.localOnly === false && it.origin === self,
      `deleted=${it.deleted} rev=${it.rev.n} localOnly=${it.localOnly} origin=${it.origin}`);
  }
  // Generic shared-settings item PUT/restore refuses account.* and accountactive.* with 400.
  {
    const R = addNode("mch_5ROUTE"); case5.push(R);
    await addKey(R, KEY_ONE, "RouteGuard");
    const uid = uidOf("opencode-go", KEY_ONE);
    await activateAcct(R, uid);
    const before = await sharedOf(R);
    const putAcc = await local(R, "PUT", `/api/webui/shared-settings/item/${encodeURIComponent(`account.${uid}`)}`, { value: { integrationID: "opencode-go", label: "Hacked", suffix: "2222", createdAt: 1 } });
    const restoreAcc = await local(R, "POST", `/api/webui/shared-settings/item/${encodeURIComponent(`account.${uid}`)}/restore`, { backupIndex: 0 });
    const putLo = await local(R, "PUT", `/api/webui/shared-settings/item/${encodeURIComponent(`account.${uid}`)}/local-only`, { localOnly: true });
    const putAct = await local(R, "PUT", "/api/webui/shared-settings/item/accountactive.opencode-go", { value: { account: uid } });
    const after = await sharedOf(R);
    const unchanged = JSON.stringify(after.items[`account.${uid}`]) === JSON.stringify(before.items[`account.${uid}`]) &&
      JSON.stringify(after.items["accountactive.opencode-go"]) === JSON.stringify(before.items["accountactive.opencode-go"]);
    check("generic shared-settings PUT/restore of account.* and accountactive.* refused with 400 and changes nothing",
      putAcc.status === 400 && restoreAcc.status === 400 && putLo.status === 400 && putAct.status === 400 && unchanged,
      `put=${putAcc.status} restore=${restoreAcc.status} lo=${putLo.status} act=${putAct.status}`);
  }
  const uiS = readFileSync(join(import.meta.dir, "../../src/components/settings/SharedAccountsSection.tsx"), "utf8");
  check("UI anchors: leftover row text with Add back and Delete here", /data-oc-account-leftover=/.test(uiS) && /was removed on/.test(uiS) && /still has the key\./.test(uiS) && /data-oc-account-add-back=/.test(uiS) && /data-oc-account-delete-here=/.test(uiS) && />\s*Add back\s*</.test(uiS) && />\s*Delete here\s*</.test(uiS));
  await quiet("case 5 round-6 removal/leftovers/timers/race/limit", case5);
}

// ===== Rule A property: account.* merge is commutative, associative and idempotent =====
{
  const uid = uidOf("opencode-go", KEY_ONE);
  const wire = (deleted: boolean, n: number, by: string, restored?: { n: number; by: string }) => ({
    id: `account.${uid}`, v: 1, rev: { n, by }, origin: by, updatedAt: n, deleted,
    ...(!deleted ? { value: { integrationID: "opencode-go", label: "Prop", suffix: "1111", createdAt: 1, ...(restored ? { restoredAfter: restored } : {}) } } : {}),
  });
  const items = [
    wire(true, 100, "tb1"),
    wire(false, 200, "la"),
    wire(false, 150, "lc", { n: 100, by: "tb1" }),
    wire(false, 300, "ld", { n: 90, by: "old" }),
  ];
  const apply = (seq: any[]) => {
    const st = emptySharedState(); const selfId = "mch_5PROP";
    for (const it of seq) mergeIncomingWireItems(st, selfId, [it], { selfId, now: 10_000 });
    const got = st.items[`account.${uid}`];
    return got ? JSON.stringify({ deleted: got.deleted, rev: got.rev, value: got.value ?? null }) : "none";
  };
  let expected = apply(items);
  const expParsed = JSON.parse(expected);
  let ok = expParsed.deleted === false && expParsed.value?.restoredAfter?.n === 100 && expParsed.rev?.by === "lc";
  for (let i = 0; i < 80 && ok; i++) {
    const seq = [...items];
    for (let j = seq.length - 1; j > 0; j--) { const k = Math.floor(Math.random() * (j + 1)); [seq[j], seq[k]] = [seq[k]!, seq[j]!]; }
    const once = apply(seq);
    const twice = apply([...seq, ...seq.slice(0, 1 + (i % seq.length))]);
    if (once !== expected || twice !== expected) ok = false;
  }
  // A newer tombstone not covered by restoredAfter beats the restored live item; an older tombstone is covered.
  const items2 = [wire(true, 500, "tb2"), wire(false, 150, "lc", { n: 100, by: "tb1" })];
  let ok2 = true;
  for (let i = 0; i < 40 && ok2; i++) {
    const seq = i % 2 === 0 ? items2 : [...items2].reverse();
    const st = emptySharedState();
    for (const it of seq) mergeIncomingWireItems(st, "mch_5PROP", [it], { selfId: "mch_5PROP", now: 10_000 });
    const got = st.items[`account.${uid}`];
    if (!got || !got.deleted || got.rev.n !== 500) ok2 = false;
  }
  const items3 = [wire(true, 100, "tb1"), wire(false, 150, "lc", { n: 100, by: "tb1" })];
  const st3 = emptySharedState();
  for (const it of items3) mergeIncomingWireItems(st3, "mch_5PROP", [it], { selfId: "mch_5PROP", now: 10_000 });
  const got3 = st3.items[`account.${uid}`];
  check("Rule A property: random merge orders agree (commutative/associative/idempotent); restoredAfter covers exactly that or newer tombstone", ok && ok2 && !!got3 && got3.deleted === false && (got3.value as any)?.restoredAfter?.n === 100, `expected=${expected}`);
}

rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\naccounts-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
