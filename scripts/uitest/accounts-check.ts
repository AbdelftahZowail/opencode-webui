#!/usr/bin/env bun
/**
 * Shared key accounts check (in-process; no real server/engine/live state).
 * Model: deterministic account id from the key (integrationID + sha256 prefix);
 * shared store owns metadata/switches/tombstones; engine credentials are hashed
 * from the live engine list; no merge, aliases, keyRev, retired ids or GC.
 */
import { createHash, createHmac } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings } from "../../server/sharedSettings/sync";
import { createAccounts, accountUid } from "../../server/accounts";
import * as contract from "../../server/sharedSettings/contract";
import * as accountContract from "../../server/accountsContract";
import { emptySharedState, saveSharedState } from "../../server/sharedSettings/store";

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
  writes: number;
  engineWrites: number;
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
    engineMode: "normal", slowMs: 300, failNextCreate: 0,
    engineCalls: [], keyRequests: [], writes: 0, engineWrites: 0,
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
      return Response.json({ data: cred });
    }
    const act = /^\/api\/credential\/([^/]+)\/activate$/.exec(path);
    if (act && method === "POST") {
      const cred = node.creds.find((c) => c.id === decodeURIComponent(act[1]!));
      if (!cred) return Response.json({ error: "missing" }, { status: 404 });
      for (const c of node.creds) if (c.integrationID === cred.integrationID) c.active = c.id === cred.id;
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
const pendingIds = (n: Node): string[] => (localState(n).pendingDeletes ?? []).map((p: any) => p.credentialID ?? `uid:${p.uid}`);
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
  await refresh(D);
  check("B2: peer pending deletion finishes after engine returns and never resurrects", D.creds.length === 0 && pendingIds(D).length === 0 && (await accountsOf(D)).accounts.length === 0);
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

  // Removed key comes back when a person adds that very key again in the TUI (after pending finished).
  T4A.creds.push({ id: "cred_t4_again", integrationID: "opencode-go", label: "T4 Back", active: true, value: { type: "key", key: KEY_ONE } });
  T4A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const revived = await waitFor("TUI add of removed key becomes live again", async () => {
    const sa = await accountsOf(T4A);
    return sa.accounts.length === 1 && sa.accounts[0].uid === t4Uid && T4A.creds.some((c) => c.value.key === KEY_ONE);
  }, 5000);
  await sleep(500);
  check(
    "revive: a person adding the removed key again in the TUI makes it live again (and shares the live item)",
    revived && (await accountsOf(T4A)).accounts[0]?.label.length > 0 && (await accountsOf(T4B2)).accounts.some((a: any) => a.uid === t4Uid),
    `A=${labels(await accountsOf(T4A))} B=${labels(await accountsOf(T4B2))}`,
  );

  // Newer decision on the other machine wins after Apply (live rev > tombstone rev).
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
  const newerWins = await waitFor("newer live decision wins after Apply", async () => {
    const sa = await accountsOf(TNA); const sb = await accountsOf(TNB);
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].label === "Newer Name" && sb.accounts[0].label === "Newer Name" &&
      TNA.creds.length === 1 && TNB.creds.length === 1;
  }, 7000);
  check("removed/newer: the newer decision counts after Apply and brings the account back", newerWins, `A=${labels(await accountsOf(TNA))} B=${labels(await accountsOf(TNB))}`);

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
  await refresh(P);
  await waitFor("pending drained", () => pendingIds(P).length === 0, 4000);
  check("pending: all pending deletions persist without a dropping cap and finish cleanly", pendCount >= 20 && pendingIds(P).length === 0 && P.creds.length === 0);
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

rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\naccounts-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
