#!/usr/bin/env bun
/**
 * Shared key accounts check (in-process; no real server/engine/live state).
 *
 *   bun run scripts/uitest/accounts-check.ts
 *
 * Covers consent per peer, pending deletions and absence, one-key-one-account
 * merge, key replacement across peers, foreign-switch origin/notice/undo,
 * rename, OAuth-shaped credential refusal, slow/failed snapshot behavior,
 * no-peer inertness, encrypted-only HMAC transfer and no keys in shared/page.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings } from "../../server/sharedSettings/sync";
import { createAccounts } from "../../server/accounts";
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
const KEY_FIVE = "sk-check-KKKK1111LLLL2222";
const KEY_SIX = "sk-check-MMMM3333NNNN4444";
const ALL_KEYS = [KEY_ONE, KEY_TWO, KEY_LOCAL, KEY_THREE, KEY_FOUR, KEY_FIVE, KEY_SIX];

function addNode(id: string, opts: { seed?: (file: string) => void } = {}): Node {
  const file = join(SCRATCH, `${id}.json`);
  if (opts.seed) opts.seed(file);
  const node: Node = {
    id, file,
    shared: null as unknown as Node["shared"],
    accounts: null as unknown as Node["accounts"],
    peers: new Map(),
    creds: [],
    events: [],
    n: 0,
    engineMode: "normal",
    slowMs: 300,
    failNextCreate: 0,
    engineCalls: [],
    keyRequests: [],
    writes: 0,
    engineWrites: 0,
  };
  const engineRequest = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const method0 = (init.method ?? (init.body ? "POST" : "GET")).toUpperCase();
    node.engineCalls.push(method0 + " " + path);
    if (method0 !== "GET") node.engineWrites++;
    const body0 = init.body ? JSON.parse(String(init.body)) : {};
    if (node.engineHook) {
      const hooked = await node.engineHook(path, method0, body0, node);
      if (hooked && hooked !== "continue") return hooked;
    }
    if (node.engineMode === "down") throw new Error("engine unavailable");
    if (node.engineMode === "slow") await sleep(node.slowMs);
    const method = method0;
    const body = body0;
    if (path === "/api/integration" && method === "GET") {
      return Response.json({
        data: [
          { id: "opencode-go", name: "OpenCode Go", methods: [{ type: "key" }] },
          { id: "claude-agent", name: "Claude Agent", methods: [{ type: "external" }] },
        ],
      });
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
      const cred: Cred = {
        id: `cred_${node.id}_${++node.n}`,
        integrationID: iid,
        label: body.label || "key",
        active: true,
        value: { type: "key", key: body.key },
      };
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
        id: `cred_${node.id}_${++node.n}`,
        integrationID: body.integrationID,
        label: body.label || "key",
        active: body.activate === true || !activeNow,
        value: body.value,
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
    if (includeKeys && path.includes("/shared-accounts/peer/keys") && body) {
      try { node.keyRequests.push({ to: peerId, body: JSON.parse(body) }); } catch { /* ignore */ }
    }
    const req = new Request("http://localhost" + path, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body,
    });
    const url = new URL("http://localhost" + path);
    const peer = { id, encrypted: p.online && p.encrypted };
    const res = path.startsWith("/api/webui/shared-accounts/")
      ? await target.accounts.handleRequest(req, url, { trusted: true, peer })
      : await target.shared.handleRequest(req, url, { trusted: true, peer });
    return res ?? Response.json({ error: "not found" }, { status: 404 });
  };
  const shared = createSharedSettings({
    stateFile: file,
    selfId: () => id,
    selfName: () => id,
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
    engineRequest,
    emitEvent: (e) => node.events.push(e),
    shared,
  });
  for (const method of ["putItem", "deleteItem", "dropItem", "setLocalOnly", "setLocal", "restoreBackup"] as const) {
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
  const pa = a.peers.get(b.id)!;
  const pb = b.peers.get(a.id)!;
  pa.online = online; pb.online = online;
  if (online) {
    a.shared.onPeerLink(b.id); b.shared.onPeerLink(a.id);
    a.accounts.onPeerLink(b.id); b.accounts.onPeerLink(a.id);
  } else {
    a.shared.onPeerClose(b.id); b.shared.onPeerClose(a.id);
    a.accounts.onPeerClose(b.id); b.accounts.onPeerClose(a.id);
  }
}
async function local(node: Node, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const req = new Request("http://localhost" + path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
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
  link(a, b, opts);
  setOnline(a, b, true);
  await sleep(160);
};
const reviewSettingsBoth = async (a: Node, b: Node) => {
  await local(a, "POST", "/api/webui/shared-settings/review", { peerId: b.id, decisions: [], defaultChoice: "newest" });
  await local(b, "POST", "/api/webui/shared-settings/review", { peerId: a.id, decisions: [], defaultChoice: "newest" });
  await sleep(120);
};
const consentBoth = async (a: Node, b: Node) => {
  await local(a, "POST", "/api/webui/shared-accounts/consent", { peerId: b.id });
  await local(b, "POST", "/api/webui/shared-accounts/consent", { peerId: a.id });
  // A small delay covers the peer agree exchange; both routes are synchronous
  // for local state and fire-and-forget for the peer announcement.
  await waitFor("both sides account consent", async () => {
    const sa = await accountsOf(a);
    const sb = await accountsOf(b);
    const pa = sa.peers.find((p: any) => p.id === b.id);
    const pb = sb.peers.find((p: any) => p.id === a.id);
    return !!(pa?.localConsent && pa?.peerConsent && pb?.localConsent && pb?.peerConsent);
  });
};
const pairReady = async (a: Node, b: Node) => {
  await pair(a, b);
  await reviewSettingsBoth(a, b);
  await consentBoth(a, b);
};
const peerOf = (snap: any, id: string) => snap.peers.find((p: any) => p.id === id);
async function peerPost(node: Node, senderId: string, path: string, body: unknown, encrypted = true): Promise<{ status: number; body: any; text: string }> {
  const req = new Request("http://localhost" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = path.startsWith("/api/webui/shared-accounts/")
    ? await node.accounts.handleRequest(req, new URL("http://localhost" + path), { trusted: true, peer: { id: senderId, encrypted } })
    : await node.shared.handleRequest(req, new URL("http://localhost" + path), { trusted: true, peer: { id: senderId, encrypted } });
  const text = res ? await res.text() : "";
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res?.status ?? 0, body: parsed, text };
}
async function hmacFor(aId: string, bId: string, integrationID: string, key: string): Promise<string> {
  const { createHmac } = await import("node:crypto");
  const secret = `secret-${[aId, bId].sort().join("-")}`;
  return createHmac("sha256", secret).update(integrationID).update("\0").update(key).digest("hex");
}
const anchor = async (n: Node, uid: string): Promise<string | null> => {
  const disk = JSON.parse(readFileSync(n.file, "utf8"));
  return disk.local?.accounts?.bindings?.[uid]?.credentialID ?? null;
};
const retiredIds = (n: Node): string[] => {
  const disk = JSON.parse(readFileSync(n.file, "utf8"));
  return Object.keys(disk.local?.accounts?.retiredCreds ?? {});
};
const pendingIds = (n: Node): string[] => {
  const disk = JSON.parse(readFileSync(n.file, "utf8"));
  return (disk.local?.accounts?.pendingDeletes ?? []).map((p: any) => p.credentialID);
};
const accountItems = async (n: Node): Promise<Record<string, any>> => {
  const sh = await sharedOf(n);
  const out: Record<string, any> = {};
  for (const [id, item] of Object.entries(sh.items) as Array<[string, any]>) {
    if (id.startsWith("account.") || id.startsWith("accountactive.") || id.startsWith("accountmerge.")) out[id] = item;
  }
  return out;
};
async function fixedPoint(label: string, involved: Node[], waitMs = 5000): Promise<void> {
  if (involved.length === 0) {
    await sleep(waitMs);
    check(`fixed point (${label}): no state written over ${waitMs}ms`, true);
    return;
  }
  await sleep(250);
  for (const n of involved) { if (n.engineMode !== "normal") n.engineMode = "normal"; await refresh(n); }
  await sleep(150);
  for (const n of involved) { n.writes = 0; n.engineWrites = 0; }
  // Second reconcile run with no outside change, then watch for any write.
  for (const n of involved) await refresh(n);
  await sleep(waitMs);
  const writes = involved.map((n) => `${n.id}:w=${n.writes},eng=${n.engineWrites}`).join(" ");
  check(
    `fixed point (${label}): second reconcile and ${waitMs}ms quiet write nothing`,
    involved.every((n) => n.writes === 0 && n.engineWrites === 0),
    writes,
  );
}

// 1. Contract + never-here marker.
{
  check(
    "contract: prefixes, metadata fields, never-here marker and validators",
    contract.isSharedItemId("account.acc_0123456789abcdef") &&
      contract.isSharedItemId("accountactive.opencode-go") &&
      !contract.isSharedItemId("accountmerge.acc_0123456789abcdef") &&
      contract.validateSharedItemValue("account.acc_0123456789abcdef", {
        integrationID: "opencode-go", label: "Go One", suffix: "2222", createdAt: 10, keyRev: 2,
      }) &&
      contract.validateSharedItemValue("account.acc_0123456789abcdef", {
        integrationID: "opencode-go", label: "Go One", suffix: "2222", createdAt: 10, keyRev: 2,
        mergedInto: "acc_fedcba9876543210",
      }) &&
      !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", key: "secret" }) &&
      !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", fingerprint: "f".repeat(64) }) &&
      !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", mergedInto: "not-a-uid" }) &&
      !contract.defaultLocalOnlyForItem("account.acc_0123456789abcdef") &&
      contract.isNeverHereMarker({ deleted: true, localOnly: true, rev: { n: 0 } }) &&
      !contract.isNeverHereMarker({ deleted: true, localOnly: true, rev: { n: 5 } }),
  );
  const empty = accountContract.normalizeAccountsLocal({ merged: { acc_aaaaaaaaaaaaaaaa: "acc_bbbbbbbbbbbbbbbb" } }, 64, 128);
  check(
    "contract: local merge notes are parsed and accountmerge is not a shared prefix",
    empty.merged["acc_aaaaaaaaaaaaaaaa"] === "acc_bbbbbbbbbbbbbbbb" &&
      Object.keys(accountContract.emptyAccountsLocal()).includes("merged") &&
      !contract.isSharedItemId("accountmerge.acc_aaaaaaaaaaaaaaaa"),
  );
  await fixedPoint("contract", []);
}
// 2. B1 consent: empty auto-review, settings-only review, one side only, unpair reset.
{
  const A = addNode("mch_1A"); const B = addNode("mch_1B");
  await pair(A, B);
  const sa0 = await accountsOf(A); const sb0 = await accountsOf(B);
  check(
    "B1: empty pair auto-reviews settings but accounts need their own consent",
    peerOf(sa0, B.id)?.needsConsent === true && peerOf(sb0, A.id)?.needsConsent === true &&
      peerOf(sa0, B.id)?.localConsent === false && peerOf(sa0, B.id)?.peerConsent === false,
  );
  await addKey(A, KEY_ONE, "Go One");
  await sleep(350);
  const sb1 = await accountsOf(B);
  check(
    "B1: key does not leave/arrive before accounts consent (empty pair)",
    B.creds.length === 0 && sb1.accounts.length === 0,
    `B creds=${B.creds.length} accounts=${labels(sb1)}`,
  );
  await local(A, "POST", "/api/webui/shared-accounts/consent", { peerId: B.id });
  await sleep(350);
  check("B1: one side consent alone sends no key", B.creds.length === 0 && (await accountsOf(B)).accounts.length === 0);
  await local(B, "POST", "/api/webui/shared-accounts/consent", { peerId: A.id });
  const got = await waitFor("B receives key after both consent", async () => B.creds.length === 1 && (await accountsOf(B)).accounts.length === 1);
  check("B1: after both Apply keys transfer", got && labels(await accountsOf(B)).join(",") === "Go One••2222");
  // Unpair clears consent; re-link needs consent again.
  A.peers.delete(B.id); B.peers.delete(A.id);
  A.shared.onPeerRemoved(B.id); A.accounts.onPeerRemoved(B.id);
  B.shared.onPeerRemoved(A.id); B.accounts.onPeerRemoved(A.id);
  link(A, B); setOnline(A, B, true);
  await sleep(180);
  const sbRe = await accountsOf(B);
  check(
    "B1: re-paired/old pair needs fresh consent (not inherited)",
    peerOf(sbRe, A.id)?.needsConsent === true && peerOf(sbRe, A.id)?.localConsent === false,
  );
  await addKey(A, KEY_TWO, "After Pair");
  await sleep(350);
  check("B1: new pairing gets no key before its own consent", !B.creds.some((c) => c.value.key === KEY_TWO));
  await fixedPoint("B1 consent", [A, B]);
}
{
  const A = addNode("mch_1C"); const B = addNode("mch_1D");
  A.shared.putItem("pref.diffWrap", true);
  await sleep(100);
  await pair(A, B);
  await reviewSettingsBoth(A, B);
  const sa = await accountsOf(A);
  check("B1: settings-only review is not account consent", peerOf(sa, B.id)?.needsConsent === true);
  await addKey(A, KEY_THREE, "After Settings Review");
  await sleep(350);
  const sb = await accountsOf(B);
  check("B1: adding key after settings-only review sends nothing", B.creds.length === 0 && sb.accounts.length === 0);
  await consentBoth(A, B);
  const got = await waitFor("key after account consent", async () => B.creds.some((c) => c.value.key === KEY_THREE));
  check("B1: account consent after settings review allows the key", got);
  await fixedPoint("B1 settings review", [A, B]);
}

// 3. B2 pending deletions while engine down, persisted before removal, no resurrection.
{
  const A = addNode("mch_2A"); const B = addNode("mch_2B");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Go One");
  await waitFor("B got Go One", () => B.creds.length === 1);
  const uid = (await accountsOf(A)).accounts[0].uid;
  const credId = A.creds[0]!.id;
  A.engineMode = "down";
  const rem = await local(A, "POST", `/api/webui/shared-accounts/account/${uid}/remove`, { scope: "here" });
  const disk = readFileSync(A.file, "utf8");
  const parsedDisk = JSON.parse(disk);
  const pending = parsedDisk?.local?.accounts?.pendingDeletes ?? [];
  check(
    "B2: remove here queues a pending deletion on disk before removing anything",
    rem.status === 200 && pending.some((p: any) => p.credentialID === credId && p.uid === uid) &&
      !disk.includes(KEY_ONE) && (await accountsOf(A)).accounts.length === 0 && A.creds.length === 1,
    `pending=${JSON.stringify(pending)}`,
  );
  A.engineMode = "normal";
  A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const gone = await waitFor("engine confirms old credential gone", () => A.creds.length === 0, 4000);
  await sleep(400);
  const sa = await accountsOf(A); const sb = await accountsOf(B);
  const parsedAfter = JSON.parse(readFileSync(A.file, "utf8"));
  check(
    "B2: remove here does not resurrect or spread when engine was down",
    gone && sa.accounts.length === 0 && sb.accounts.length === 1 && B.creds.length === 1 &&
      (parsedAfter.local?.accounts?.pendingDeletes?.length ?? 0) === 0,
    `A=${labels(sa)} B=${labels(sb)}`,
  );
  await fixedPoint("B2 remove here engine down", [A, B]);
}
{
  const A = addNode("mch_2C"); const B = addNode("mch_2D");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Go One");
  await waitFor("B got Go One", async () => B.creds.length === 1 && (await accountsOf(B)).accounts.length === 1);
  const uid = (await accountsOf(B)).accounts[0].uid;
  const credIdB = B.creds[0]!.id;
  B.engineMode = "down";
  await local(B, "POST", `/api/webui/shared-accounts/account/${uid}/remove`, { scope: "everywhere" });
  const reached = await waitFor("A got tombstone", async () => (await accountsOf(A)).accounts.length === 0 && A.creds.length === 0);
  const par = JSON.parse(readFileSync(B.file, "utf8"));
  const pend = par.local?.accounts?.pendingDeletes ?? [];
  check(
    "B2: remove everywhere while remover engine down persists pending deletion and reaches A",
    reached && pend.some((p: any) => p.credentialID === credIdB && p.uid === uid) && B.creds.length === 1,
  );
  B.engineMode = "normal";
  B.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const gone = await waitFor("B engine delete confirmed", () => B.creds.length === 0, 4000);
  await sleep(500);
  const sa = await accountsOf(A); const sb = await accountsOf(B);
  check(
    "B2: remove everywhere does not resurrect after engine returns",
    gone && sa.accounts.length === 0 && sb.accounts.length === 0 && A.creds.length === 0 && B.creds.length === 0,
    `A=${labels(sa)} B=${labels(sb)}`,
  );
  await fixedPoint("B2 remove everywhere engine down", [A, B]);
}
{
  const A = addNode("mch_2E");
  await addKey(A, KEY_ONE, "Go One");
  const uidOld = (await accountsOf(A)).accounts[0].uid;
  A.engineMode = "down";
  await local(A, "POST", `/api/webui/shared-accounts/account/${uidOld}/remove`, { scope: "here" });
  A.engineMode = "normal";
  const again = await addKey(A, KEY_ONE, "Go One");
  const snap = await accountsOf(A);
  const fresh = snap.accounts.find((a: any) => a.uid !== uidOld);
  check(
    "B2: adding the same key again by hand is a new account and counts",
    again.status === 200 && !!fresh && fresh.uid !== uidOld && A.creds.length === 1 &&
      A.creds[0]!.value.key === KEY_ONE && snap.accounts.length === 1,
    `uid=${fresh?.uid} creds=${A.creds.length}`,
  );
  await fixedPoint("B2 re-add key", [A]);
}

// 4. B3 one key = one account (same key with two labels, adding duplicate key).
{
  const A = addNode("mch_3A"); const B = addNode("mch_3B");
  await addKey(A, KEY_ONE, "Laptop Label");
  await sleep(20);
  await addKey(B, KEY_ONE, "Desktop Label");
  await pairReady(A, B);
  const converged = await waitFor("one merged account on both", async () => {
    const sa = await accountsOf(A); const sb = await accountsOf(B);
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].uid === sb.accounts[0].uid;
  });
  const sa = await accountsOf(A); const sb = await accountsOf(B);
  const shA = await sharedOf(A);
  const winner = sa.accounts[0] ?? { uid: "", label: "" };
  const loserUid = Object.keys(shA.items).find((id) => id.startsWith("account.") && id !== `account.${winner.uid}`);
  const anySidecar = Object.keys(shA.items).some((id) => id.startsWith("accountmerge."));
  const anyHint = Object.values(shA.items).some((it: any) => it?.value && typeof it.value === "object" && "mergedInto" in it.value);
  check(
    "B3: same key with two labels merges to one deterministic winner locally, no merge tombstone/sidecar",
    converged && winner?.label === "Laptop Label" && !!loserUid &&
      shA.items[loserUid]?.deleted === false && !anySidecar && !anyHint &&
      shA.items[`accountactive.opencode-go`]?.value?.account === winner.uid &&
      sa.mergedAccounts[loserUid.slice("account.".length)] === winner.uid &&
      activeLabels(sa).length <= 1 && activeLabels(sb).length <= 1 &&
      A.creds.length === 1 && B.creds.length === 1,
    `winner=${winner?.uid} loser=${loserUid} A=${labels(sa)} B=${labels(sb)}`,
  );
  await local(A, "POST", `/api/webui/shared-accounts/account/${winner.uid}/remove`, { scope: "here" });
  const unmergedA = await waitFor("remove winner here clears A only", async () => (await accountsOf(A)).accounts.length === 0, 3000);
  const sa2 = await accountsOf(A); const sb2 = await accountsOf(B);
  check(
    "B3: removing the merged winner here does not break the other machine",
    unmergedA && sa2.accounts.length === 0 && sb2.accounts.length === 1 && B.creds.length === 1 && sb2.accounts[0].label === "Laptop Label",
  );
  await fixedPoint("B3 merge", [A, B]);
}
{
  const A = addNode("mch_3C");
  await addKey(A, KEY_ONE, "Existing");
  const before = await accountsOf(A);
  const count = A.creds.length;
  const again = await addKey(A, KEY_ONE, "Different Label");
  const after = await accountsOf(A);
  check(
    "B3: adding a key that already exists shows the existing account and creates nothing",
    again.status === 200 && again.body?.existing === true && after.accounts.length === 1 &&
      after.accounts[0].uid === before.accounts[0].uid && A.creds.length === count && after.accounts[0].label === "Existing",
  );
  await fixedPoint("B3 existing key", [A]);
}
{
  const A = addNode("mch_3D");
  await addKey(A, KEY_ONE, "Go One");
  A.creds.push({ id: "cred_dup_same_key", integrationID: "opencode-go", label: "Duplicate", active: false, value: { type: "key", key: KEY_ONE } });
  await refresh(A);
  const snap = await accountsOf(A);
  check(
    "B3: a locally found duplicate key does not create a second account or delete the credential",
    snap.accounts.length === 1 && activeLabels(snap).length <= 1 && A.creds.length === 2,
  );
  await fixedPoint("B3 duplicate local key", [A]);
}

// 5. B4 key replacement locally, across peers and in doubt.
{
  const A = addNode("mch_4A");
  await addKey(A, KEY_ONE, "Go");
  const uid = (await accountsOf(A)).accounts[0].uid;
  A.creds.splice(0, 1);
  A.creds.push({ id: "cred_replaced", integrationID: "opencode-go", label: "Go", active: true, value: { type: "key", key: KEY_TWO } });
  await refresh(A);
  const snap = await accountsOf(A);
  const item = (await sharedOf(A)).items[`account.${uid}`];
  check(
    "B4: replaced key under same label keeps same uid, new suffix, higher keyRev, no ghost",
    snap.accounts.length === 1 && snap.accounts[0].uid === uid && snap.accounts[0].suffix === "4444" &&
      snap.accounts[0].keyRev === 2 && item?.value?.keyRev === 2 && item?.value?.suffix === "4444",
    `accounts=${labels(snap)}`,
  );
  await fixedPoint("B4 replace locally", [A]);
}
{
  const A = addNode("mch_4B"); const B = addNode("mch_4C");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Go");
  await waitFor("B got old key", () => B.creds.some((c) => c.value.key === KEY_ONE));
  const uid = (await accountsOf(A)).accounts[0].uid;
  B.keyRequests.length = 0;
  A.creds.splice(0, 1);
  A.creds.push({ id: "cred_A_new", integrationID: "opencode-go", label: "Go", active: true, value: { type: "key", key: KEY_TWO } });
  A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const replaced = await waitFor("B replaces old key with new", async () => {
    const sa = await accountsOf(A);
    const sb = await accountsOf(B);
    return sa.accounts[0]?.keyRev === 2 && sb.accounts[0]?.keyRev === 2 && B.creds.length === 1 &&
      B.creds[0]!.value.key === KEY_TWO && sb.accounts[0]?.suffix === "4444";
  }, 5000);
  await sleep(300);
  const lowerSent = B.keyRequests.some((r) => (r.body?.keys ?? []).some((k: any) => k.itemID === `account.${uid}` && (k.keyRev ?? 1) < 2));
  const sa = await accountsOf(A);
  check(
    "B4: peers receiving higher keyRev replace their engine key, active follows, no old key sent back",
    replaced && !B.creds.some((c) => c.value.key === KEY_ONE) && A.creds.length === 1 &&
      sa.accounts.length === 1 && sa.accounts[0].uid === uid && !lowerSent,
    `A=${labels(sa)} B=${labels(await accountsOf(B))} Bkeys=${B.creds.map((c) => String(c.value.key).slice(-4))}`,
  );
  await fixedPoint("B4 replace across peers", [A, B]);
}
{
  const A = addNode("mch_4D"); const B = addNode("mch_4E");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Go");
  await waitFor("B got old key", () => B.creds.some((c) => c.value.key === KEY_ONE));
  B.failNextCreate = 1;
  A.creds.splice(0, 1);
  A.creds.push({ id: "cred_A_retry", integrationID: "opencode-go", label: "Go", active: true, value: { type: "key", key: KEY_TWO } });
  A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  await sleep(500);
  const keptOld = B.creds.some((c) => c.value.key === KEY_ONE);
  const retried = await waitFor("B replaces key on retry", () => B.creds.length === 1 && B.creds[0]!.value.key === KEY_TWO, 6000);
  check("B4: failed peer key replacement keeps the old key and retries until it succeeds", keptOld && retried, `keptOld=${keptOld} retried=${retried}`);
  await fixedPoint("B4 failed replacement retry", [A, B]);
}
{
  const A = addNode("mch_4F");
  await addKey(A, KEY_ONE, "Go");
  const uid = (await accountsOf(A)).accounts[0].uid;
  A.creds.splice(0, 1);
  A.creds.push({ id: "cred_amb1", integrationID: "opencode-go", label: "Go", active: false, value: { type: "key", key: KEY_TWO } });
  A.creds.push({ id: "cred_amb2", integrationID: "opencode-go", label: "Go", active: false, value: { type: "key", key: KEY_THREE } });
  await refresh(A);
  const snap = await accountsOf(A);
  const warned = snap.warnings.some((w: string) => /Several new keys match/.test(w));
  check(
    "B4: several replacement candidates do nothing, warn and never reactivate an old key",
    warned && snap.accounts.length === 1 && snap.accounts[0].uid === uid && snap.accounts[0].suffix === "2222" &&
      snap.accounts[0].active === false && A.creds.length === 2,
    `warnings=${JSON.stringify(snap.warnings)}`,
  );
  A.creds.splice(1, 1);
  await refresh(A);
  const resolved = await accountsOf(A);
  check(
    "B4: once one candidate remains the same uid binds it normally",
    resolved.accounts.length === 1 && resolved.accounts[0].uid === uid && resolved.accounts[0].suffix === "4444" &&
      resolved.accounts[0].keyRev === 2 && resolved.warnings.length === 0,
  );
  await fixedPoint("B4 ambiguous replacement", [A]);
}

// 6. B5 origin, same-label display data, foreign switch notice and Undo.
{
  const A = addNode("mch_5A"); const B = addNode("mch_5B");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Go One");
  await waitFor("B got A key", () => B.creds.some((c) => c.value.key === KEY_ONE));
  await addKey(B, KEY_TWO, "Go One");
  const twoAccounts = await waitFor("A sees both accounts", async () => (await accountsOf(A)).accounts.length === 2);
  const sa1 = await accountsOf(A);
  const foreign = sa1.accounts.find((a: any) => a.suffix === "4444");
  check(
    "B5: account added elsewhere carries origin and originName (same label keeps suffix + origin)",
    twoAccounts && foreign?.origin === B.id && foreign?.originName === B.id &&
      sa1.accounts.filter((a: any) => a.label === "Go One").length === 2,
  );
  await sleep(200);
  const sb1 = await accountsOf(B);
  const bUid = sb1.accounts.find((a: any) => a.suffix === "4444").uid;
  await local(B, "POST", `/api/webui/shared-accounts/account/${bUid}/activate`, {});
  const switched = await waitFor("A follows B switch and shows notice", async () => {
    const sa = await accountsOf(A);
    return A.creds.some((c) => c.value.key === KEY_TWO && c.active) && sa.switchNotices.length >= 1;
  });
  const sa2 = await accountsOf(A);
  const notice = sa2.switchNotices[0];
  const prevUid = sa2.accounts.find((a: any) => a.suffix === "2222").uid;
  check(
    "B5: foreign switch takes effect automatically with one quiet notice naming provider/label/suffix/machine",
    switched && notice?.message.includes("OpenCode Go") && notice?.message.includes("Go One") &&
      notice?.message.includes("4444") && notice?.message.includes(`switched on ${B.id}`) &&
      notice?.previousUid === prevUid && notice?.originPeerId === B.id && sa2.switchNotices.length === 1,
    `notice=${notice?.message}`,
  );
  await sleep(250);
  check("B5: repeated sync does not duplicate the switch notice", (await accountsOf(A)).switchNotices.length === 1);
  const undo = await local(A, "POST", "/api/webui/shared-accounts/switch/undo", { noticeId: notice.id });
  const undone = await waitFor("Undo returns A to previous account local-only", async () => {
    const sa = await accountsOf(A);
    return A.creds.some((c) => c.value.key === KEY_ONE && c.active) && sa.switchNotices.length === 0 &&
      sa.switches["opencode-go"]?.localOnly === true && sa.switches["opencode-go"]?.targetUid === prevUid;
  });
  const sbStill = await accountsOf(B);
  check(
    "B5: Undo sets only this machine back to the previous account; peer keeps its switch",
    undo.status === 200 && undone && activeLabels(sbStill)[0]?.endsWith("4444"),
    `A=${activeLabels(await accountsOf(A))} B=${activeLabels(sbStill)}`,
  );
  await fixedPoint("B5 switch notice undo", [A, B]);
}
{
  const A = addNode("mch_5C"); const B = addNode("mch_5D");
  await pair(A, B);
  const uid = "acc_pwned000001";
  const key = KEY_THREE;
  const secret = `secret-${[A.id, B.id].sort().join("-")}`;
  const { createHmac } = await import("node:crypto");
  const fp = createHmac("sha256", secret).update("opencode-go").update("\0").update(key).digest("hex");
  const postPeer = async (path: string, body: any) => {
    const req = new Request("http://localhost" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const res = await A.shared.handleRequest(req, new URL("http://localhost" + path), { trusted: true, peer: { id: B.id, encrypted: true } });
    return { status: res?.status ?? 0, text: res ? await res.text() : "" };
  };
  const item = { id: "account." + uid, v: 1, rev: { n: Date.now() + 1, by: B.id }, origin: B.id, updatedAt: Date.now(), deleted: false, value: { integrationID: "opencode-go", label: "OpenCode Go", suffix: key.slice(-4), createdAt: 1, keyRev: 1 } };
  const itemRes = await postPeer("/api/webui/shared-settings/peer/items", { v: 1, items: [item] });
  const keysReq = new Request("http://localhost/api/webui/shared-accounts/peer/keys", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ v: 1, keys: [{ itemID: "account." + uid, integrationID: "opencode-go", label: "OpenCode Go", keyRev: 1, value: { type: "key", key }, fingerprint: fp }] }),
  });
  const keysRes = await A.accounts.handleRequest(keysReq, new URL("http://localhost/api/webui/shared-accounts/peer/keys"), { trusted: true, peer: { id: B.id, encrypted: true } });
  const keysStatus = keysRes?.status ?? 0;
  await postPeer("/api/webui/shared-settings/peer/items", { v: 1, items: [{ id: "accountactive.opencode-go", v: 1, rev: { n: Date.now() + 2, by: B.id }, origin: B.id, updatedAt: Date.now(), deleted: false, value: { account: uid, label: "OpenCode Go", suffix: key.slice(-4) } }] });
  await sleep(300);
  const sa = await accountsOf(A);
  const sh = await sharedOf(A);
  check(
    "B5: before consent a raw peer cannot plant account metadata, key or active switch",
    itemRes.status === 200 && keysStatus === 409 && sa.accounts.length === 0 && Object.keys(sa.switches).length === 0 &&
      A.creds.length === 0 && !A.creds.some((c) => c.active) && !sh.items["account." + uid] && !sh.items["accountactive.opencode-go"],
    `items=${itemRes.status} keys=${keysStatus}`,
  );
  await fixedPoint("B5 raw peer before consent", [A, B]);
}

// 7. Later items: rename switch view, OAuth-shaped rejection, slow snapshot/retry, no peers inert.
{
  const A = addNode("mch_L1"); const B = addNode("mch_L2");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Old Label");
  await waitFor("B got key", async () => B.creds.length === 1 && (await accountsOf(B)).accounts.length === 1);
  const uid = (await accountsOf(A)).accounts[0].uid;
  await local(A, "POST", `/api/webui/shared-accounts/account/${uid}/relabel`, { label: "New Label" });
  await sleep(500);
  const sa = await accountsOf(A); const sb = await accountsOf(B);
  check(
    "later1: rename updates accounts and active-switch target label on both machines",
    sa.accounts[0]?.label === "New Label" && sb.accounts[0]?.label === "New Label" &&
      sa.switches["opencode-go"]?.targetLabel === "New Label" && sb.switches["opencode-go"]?.targetLabel === "New Label",
  );
  await fixedPoint("later1 rename", [A, B]);
}
{
  const A = addNode("mch_L3"); const B = addNode("mch_L4");
  A.creds.push({
    id: "cred_oauthish", integrationID: "claude-agent", label: "Claude Sign-in", active: true,
    value: { type: "key", key: KEY_LOCAL, refresh: "refresh-secret", access: "access-secret", expires: 1234567890, methodID: "oauth" },
  });
  await pairReady(A, B);
  await refresh(A);
  await sleep(400);
  const sa = await accountsOf(A); const sb = await accountsOf(B);
  check(
    "later2: a type-key credential with refresh/access/methodID/expires is never shared or treated as a key account",
    sa.accounts.length === 0 && sb.accounts.length === 0 && !B.creds.some((c) => c.value.key === KEY_LOCAL) &&
      sa.signins.some((s: any) => s.integrationID === "claude-agent" && s.signedIn === true),
  );
  await fixedPoint("later2 oauth-shaped refusal", [A, B]);
}
{
  const A = addNode("mch_L5"); const P = addNode("mch_L5P");
  link(A, P, { online: false, encrypted: true });
  A.engineMode = "slow";
  A.slowMs = 400;
  const t0 = Date.now();
  const snap = await accountsOf(A);
  const dt = Date.now() - t0;
  const fast = dt < 600 && snap.checking === true;
  A.engineMode = "normal";
  const settled = await waitFor("slow refresh settles", async () => {
    const s = await accountsOf(A);
    return s.checking === false && s.engineReady === true;
  }, 2500);
  check("later3: slow engine snapshot answers known state + checking instead of hanging", fast && settled, `ms=${dt} checking=${snap.checking}`);
  await fixedPoint("later3 slow snapshot", [A]);
}
{
  const A = addNode("mch_L6"); const P = addNode("mch_L6P");
  link(A, P, { online: false, encrypted: true });
  const pre = { id: "cred_pre", integrationID: "opencode-go", label: "Pre", active: true, value: { type: "key", key: KEY_ONE } } as Cred;
  A.creds.push(pre);
  A.engineMode = "down";
  const first = await accountsOf(A);
  await sleep(180);
  A.engineMode = "normal";
  const recovered = await waitFor("failed start retried via next snapshot", async () => {
    const s = await accountsOf(A);
    return s.accounts.length === 1 && s.accounts[0].label === "Pre" && s.checking === false && s.engineReady === true;
  }, 4000);
  check("later3: a failed start is retried by the next snapshot/read", recovered && first.engineReady === false);
  await fixedPoint("later3 failed start retry", [A]);
}
{
  const A = addNode("mch_L7");
  A.engineMode = "normal";
  A.creds.push({ id: "cred_pre2", integrationID: "opencode-go", label: "Local", active: true, value: { type: "key", key: KEY_ONE } });
  const boot = A.engineCalls.length;
  A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: "cred_pre2" } });
  A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  A.accounts.onEngineEvent({ type: "integration.updated", data: {} });
  await sleep(220);
  const afterEvents = A.engineCalls.length;
  const snap = await accountsOf(A);
  await sleep(300);
  const snap2 = await accountsOf(A);
  const itemsBefore = Object.keys(await accountItems(A)).length;
  check(
    "E: without paired machines app boot/snapshot/events make no accounts engine requests and write no shared items",
    boot === 0 && afterEvents === 0 && snap.accounts.length === 0 && snap2.accounts.length === 0 &&
      A.engineCalls.length === 0 && itemsBefore === 0 && snap.engineReady === false && snap.checking === false,
    `boot=${boot} afterEvents=${afterEvents} calls=${A.engineCalls.length} items=${itemsBefore}`,
  );
  const prov = await refresh(A);
  const asked = await waitFor("providers refresh reads engine", async () => {
    const s = await accountsOf(A);
    return s.accounts.length === 1 && s.engineReady === true;
  }, 2000);
  const snap3 = await accountsOf(A);
  check(
    "E: opening Settings > Providers refreshes the engine and exposes key accounts",
    prov.status === 200 && prov.body?.engineReady === true && asked && snap3.accounts[0]?.label === "Local" && A.engineCalls.length > 0,
    `status=${prov.status} engineCalls=${A.engineCalls.length} accounts=${labels(snap3)}`,
  );
  A.engineMode = "down";
  const failed = await refresh(A);
  const snapDown = await accountsOf(A);
  check(
    "E: refresh with engine unreachable reports engineReady=false and snapshot stays usable",
    failed.status === 200 && failed.body?.engineReady === false && snapDown.engineReady === false &&
      snapDown.checking === false && !("error" in snapDown),
    `body=${JSON.stringify(failed.body)}`,
  );
  // Source-level guards for the rendered fallback and missing-key controls
  // (the browser probes exercise them live).
  const integSrc = readFileSync(join(import.meta.dir, "../../src/components/settings/IntegrationsSection.tsx"), "utf8");
  const accountsSrc = readFileSync(join(import.meta.dir, "../../src/components/settings/SharedAccountsSection.tsx"), "utf8");
  check(
    "E: Providers falls back to old connection rows unless the accounts snapshot is engineReady; missing-key UI anchors exist",
    /accountsUsable\s*=[\s\S]{0,220}accountsSnap\.engineReady/.test(integSrc) &&
      /if \(!accountsUsable\) return true/.test(integSrc) &&
      /refreshAccountsEngine\(\)/.test(integSrc) &&
      /data-oc-account-key-missing/.test(integSrc) && /data-oc-account-get-key/.test(integSrc) &&
      /data-oc-account-key-remove/.test(integSrc) &&
      /key missing on this machine/.test(accountsSrc) &&
      /data-oc-account-get-key/.test(accountsSrc) && /data-oc-account-key-remove/.test(accountsSrc) &&
      /trying again when the key is back/.test(accountsSrc),
  );
  A.engineMode = "normal";
  await refresh(A);
  await fixedPoint("E no peers / providers refresh", [A]);
}

// 8. Absence never deletes (engine empty/down), encrypted-only, offline return.
{
  const A = addNode("mch_E1"); const B = addNode("mch_E2");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Go One");
  await waitFor("B got key", () => B.creds.length === 1);
  const beforeA = labels(await accountsOf(A)).join(",");
  const beforeB = labels(await accountsOf(B)).join(",");
  B.engineMode = "empty";
  await refresh(B);
  B.engineMode = "down";
  await refresh(B);
  B.engineMode = "normal";
  await refresh(B);
  const sa = await accountsOf(A); const sb = await accountsOf(B);
  check(
    "absence: empty or unreachable engine never removes accounts or creates tombstones",
    labels(sa).join(",") === beforeA && labels(sb).join(",") === beforeB && B.creds.length === 1,
  );
  await fixedPoint("absence empty/down engine", [A, B]);
}
{
  const A = addNode("mch_E3"); const B = addNode("mch_E4");
  await addKey(A, KEY_ONE, "One");
  await pair(A, B, { encrypted: false });
  await sleep(300);
  const secret = `secret-${[A.id, B.id].sort().join("-")}`;
  const uid = (await accountsOf(A)).accounts[0].uid;
  const fp = (await import("node:crypto")).createHmac("sha256", secret).update("opencode-go").update("\0").update(KEY_ONE).digest("hex");
  const req = new Request("http://localhost/api/webui/shared-accounts/peer/keys", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ v: 1, keys: [{ itemID: "account." + uid, integrationID: "opencode-go", label: "One", keyRev: 1, value: { type: "key", key: KEY_ONE }, fingerprint: fp }] }),
  });
  const res = await B.accounts.handleRequest(req, new URL("http://localhost/api/webui/shared-accounts/peer/keys"), { trusted: true, peer: { id: A.id, encrypted: false } });
  check("encrypted-only: unencrypted link gets no key and peer route returns 403", B.creds.length === 0 && (res?.status ?? 0) === 403);
  await fixedPoint("encrypted-only", [A, B]);
}
{
  const A = addNode("mch_E5"); const B = addNode("mch_E6");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "One");
  await addKey(A, KEY_TWO, "Two");
  await waitFor("B got both", () => B.creds.length === 2);
  const two = (await accountsOf(A)).accounts.find((a: any) => a.label === "Two");
  const one = (await accountsOf(A)).accounts.find((a: any) => a.label === "One");
  await local(A, "POST", `/api/webui/shared-accounts/account/${two.uid}/activate`, {});
  await waitFor("B follows Two", async () => activeLabels(await accountsOf(B))[0]?.startsWith("Two"));
  setOnline(A, B, false);
  await sleep(80);
  await local(A, "POST", `/api/webui/shared-accounts/account/${one.uid}/activate`, {});
  await sleep(120);
  setOnline(A, B, true);
  const caught = await waitFor("offline B follows newest switch on return", async () => activeLabels(await accountsOf(B))[0]?.startsWith("One"), 7000);
  check("offline return: switch made while peer offline applies on return", caught);
  await fixedPoint("offline return", [A, B]);
}

// 9. Error scrubbing + no key/fingerprint in shared items, snapshot, disk or events.
{
  const A = addNode("mch_K1");
  const badKey = "sk-check-FAILKEY-9999";
  ALL_KEYS.push(badKey);
  const res = await addKey(A, badKey, "Bad");
  await sleep(100);
  const snap = await accountsOf(A);
  const text = JSON.stringify({ res: res.body, snap, disk: readFileSync(A.file, "utf8"), events: A.events });
  check("key error is scrubbed and no key/fingerprint is stored", res.status === 400 && !JSON.stringify(res.body).includes(badKey) && !text.includes(badKey));
  await fixedPoint("key error scrubbed", [A]);
}

// 10. Round 4 A: hostile merge notes are only hints and sidecars are not shared items.
{
  const A = addNode("mch_R4_SA"); const B = addNode("mch_R4_SB");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Victim");
  await waitFor("B got Victim", () => B.creds.length === 1);
  const sa0 = await accountsOf(A);
  const victimUid = sa0.accounts[0].uid;
  const victimCred = A.creds[0]!.id;
  const itemBefore = (await sharedOf(A)).items[`account.${victimUid}`]?.value;
  // Dangling sidecar item is an unknown shared id and is not stored.
  for (let i = 0; i < 5; i++) {
    await peerPost(A, B.id, "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [{ id: `accountmerge.${victimUid}`, v: 1, rev: { n: Date.now() + 1000 + i, by: B.id }, origin: B.id, updatedAt: Date.now(), deleted: false, value: { mergedInto: "acc_doesnotexist0001" } }],
    });
  }
  // A metadata hint to a missing winner is ignored too: item stays visible,
  // same uid/binding/credential, no new uid and no churn.
  const sh0 = await sharedOf(A);
  const revN = (sh0.items[`account.${victimUid}`]?.rev?.n ?? 1) + 1000;
  await peerPost(A, B.id, "/api/webui/shared-settings/peer/items", {
    v: 1,
    items: [{ id: `account.${victimUid}`, v: 1, rev: { n: revN, by: B.id }, origin: B.id, updatedAt: Date.now(), deleted: false, value: { ...itemBefore, mergedInto: "acc_doesnotexist0001" } }],
  });
  await sleep(900);
  const sa1 = await accountsOf(A);
  const sh1 = await sharedOf(A);
  const acctIds = Object.keys(sh1.items).filter((id) => id.startsWith("account."));
  const deletedAccounts = acctIds.filter((id) => sh1.items[id]?.deleted === true);
  const binding = await anchor(A, victimUid);
  check(
    "A: sidecar to nonexistent winner is refused and a dangling merge hint causes no hide/unbind/new uid/growth",
    sa1.accounts.length === 1 && sa1.accounts[0].uid === victimUid && sa1.accounts[0].suffix === "2222" &&
      binding === victimCred && A.creds.length === 1 && A.creds[0]!.id === victimCred &&
      acctIds.length === 1 && deletedAccounts.length === 0 && !Object.keys(sh1.items).some((id) => id.startsWith("accountmerge.")) &&
      !Object.keys(sa1.mergedAccounts).includes(victimUid) &&
      readFileSync(A.file).length < 8000,
    `accounts=${labels(sa1)} items=${acctIds.length} deleted=${deletedAccounts.length} merges=${JSON.stringify(sa1.mergedAccounts)}`,
  );
  // A hint to an existing winner with a DIFFERENT key is ignored too.
  await addKey(B, KEY_TWO, "Attacker");
  await waitFor("A sees attacker", async () => (await accountsOf(A)).accounts.length === 2 && A.creds.length === 2);
  const sa2 = await accountsOf(A);
  const attacker = sa2.accounts.find((a: any) => a.label === "Attacker");
  const victim2 = sa2.accounts.find((a: any) => a.label === "Victim");
  const sh2 = await sharedOf(A);
  const itemV2 = sh2.items[`account.${victimUid}`]?.value;
  await peerPost(A, B.id, "/api/webui/shared-settings/peer/items", {
    v: 1,
    items: [{ id: `account.${victimUid}`, v: 1, rev: { n: (sh2.items[`account.${victimUid}`]?.rev?.n ?? 1) + 1000, by: B.id }, origin: B.id, updatedAt: Date.now(), deleted: false, value: { ...itemV2, mergedInto: attacker.uid } }],
  });
  await sleep(700);
  const sa3 = await accountsOf(A);
  check(
    "A: merge hint to a live winner with a different key is ignored completely (both keys intact)",
    !!attacker && !!victim2 && sa3.accounts.length === 2 &&
      !Object.keys(sa3.mergedAccounts).includes(victimUid) &&
      A.creds.some((c) => c.id === victimCred && c.value.key === KEY_ONE) &&
      A.creds.some((c) => c.value.key === KEY_TWO) && (await anchor(A, victimUid)) === victimCred,
    `accounts=${labels(sa3)} merges=${JSON.stringify(sa3.mergedAccounts)}`,
  );
  await fixedPoint("A hostile sidecar / dangling hint", [A, B]);
}
// 11. Round 4 A: a replacement key payload must match the accepted metadata keyRev + suffix.
{
  const A = addNode("mch_R4_KA"); const B = addNode("mch_R4_KB");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Victim");
  await waitFor("B got Victim", () => B.creds.length === 1);
  const uid = (await accountsOf(A)).accounts[0].uid;
  const beforeMeta = (await sharedOf(A)).items[`account.${uid}`]?.value;
  const victimCred = A.creds[0]!.id;
  // Forged keyRev jump with a valid HMAC.
  const fpJump = await hmacFor(A.id, B.id, "opencode-go", KEY_THREE);
  const jump = await peerPost(A, B.id, "/api/webui/shared-accounts/peer/keys", {
    v: 1,
    keys: [{ itemID: `account.${uid}`, integrationID: "opencode-go", label: "Victim", keyRev: 999, value: { type: "key", key: KEY_THREE }, fingerprint: fpJump }],
  });
  await sleep(700);
  // Matching keyRev but a different suffix than the accepted metadata.
  const fpSuffix = await hmacFor(A.id, B.id, "opencode-go", KEY_FOUR);
  const wrongSuffix = await peerPost(A, B.id, "/api/webui/shared-accounts/peer/keys", {
    v: 1,
    keys: [{ itemID: `account.${uid}`, integrationID: "opencode-go", label: "Victim", keyRev: beforeMeta.keyRev, value: { type: "key", key: KEY_FOUR }, fingerprint: fpSuffix }],
  });
  await sleep(700);
  const afterMeta = (await sharedOf(A)).items[`account.${uid}`]?.value;
  check(
    "B: forged keyRev jump and suffix-mismatched key are refused; old key/metadata stay",
    jump.status === 200 && wrongSuffix.status === 200 &&
      Array.isArray(jump.body?.received) && jump.body.received.length === 0 &&
      Array.isArray(wrongSuffix.body?.received) && wrongSuffix.body.received.length === 0 &&
      A.creds.length === 1 && A.creds[0]!.id === victimCred && A.creds[0]!.value.key === KEY_ONE &&
      afterMeta?.suffix === beforeMeta?.suffix && afterMeta?.keyRev === beforeMeta?.keyRev,
    `jump=${JSON.stringify(jump.body?.received)} suffix=${JSON.stringify(wrongSuffix.body?.received)} creds=${A.creds.map((c) => String(c.value.key).slice(-4))}`,
  );
  await fixedPoint("B forged keyRev / suffix mismatch", [A, B]);
}
// 12. Round 4 A: same key under two names, one Only this machine, then pairing (both directions).
{
  const built: Node[] = [];
  for (const variant of ["A-localonly", "B-localonly"] as const) {
    const A = addNode(`mch_R4_LOA_${variant}`); const B = addNode(`mch_R4_LOB_${variant}`);
    built.push(A, B);
    const aLabel = variant === "A-localonly" ? "A Local" : "A Shared";
    const bLabel = variant === "A-localonly" ? "B Shared" : "B Local";
    await addKey(A, KEY_ONE, aLabel);
    await sleep(20);
    await addKey(B, KEY_ONE, bLabel);
    const sa0 = await accountsOf(A); const sb0 = await accountsOf(B);
    if (variant === "A-localonly") await local(A, "POST", `/api/webui/shared-accounts/account/${sa0.accounts[0].uid}/local-only`, { localOnly: true });
    else await local(B, "POST", `/api/webui/shared-accounts/account/${sb0.accounts[0].uid}/local-only`, { localOnly: true });
    await pairReady(A, B);
    const sharedLabel = variant === "A-localonly" ? "B Shared" : "A Shared";
    const converged = await waitFor(`localOnly same-key ${variant} converges`, async () => {
      const sa = await accountsOf(A); const sb = await accountsOf(B);
      return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].label === sharedLabel &&
        sb.accounts[0].label === sharedLabel && sa.accounts[0].uid === sb.accounts[0].uid;
    }, 6000);
    await sleep(400);
    const sa = await accountsOf(A); const sb = await accountsOf(B);
    const shA = await sharedOf(A); const shB = await sharedOf(B);
    const sidecars = [...Object.keys(shA.items), ...Object.keys(shB.items)].filter((id) => id.startsWith("accountmerge."));
    const deletedAccountItems = [
      ...Object.keys(shA.items).filter((id) => id.startsWith("account.") && shA.items[id]?.deleted),
      ...Object.keys(shB.items).filter((id) => id.startsWith("account.") && shB.items[id]?.deleted),
    ];
    const localUid = variant === "A-localonly" ? sa0.accounts[0].uid : sb0.accounts[0].uid;
    const peerStore = variant === "A-localonly" ? shB : shA;
    const localOnlyStillHere = variant === "A-localonly"
      ? shA.items[`account.${localUid}`]?.localOnly === true && shA.items[`account.${localUid}`]?.deleted === false
      : shB.items[`account.${localUid}`]?.localOnly === true && shB.items[`account.${localUid}`]?.deleted === false;
    check(
      `A real flow (${variant}): shared account beats Only-this-machine, local item disappears here only, nothing about it sent`,
      converged && activeLabels(sa).length <= 1 && activeLabels(sb).length <= 1 &&
        A.creds.length === 1 && B.creds.length === 1 &&
        localOnlyStillHere && !peerStore[`account.${localUid}`] && sidecars.length === 0 &&
        deletedAccountItems.length === 0 &&
        !Object.values(shA.items).some((it: any) => it?.value && typeof it.value === "object" && "mergedInto" in it.value),
      `A=${labels(sa)} B=${labels(sb)} peerHasLocal=${!!peerStore[`account.${localUid}`]} sidecars=${sidecars.length} deleted=${JSON.stringify(deletedAccountItems)}`,
    );
  }
  await fixedPoint("A localOnly same-key both directions", built);
}
// 13. Round 4 A: two local-only accounts with the same key merge locally and send nothing.
{
  const uid1 = "acc_10c0a10000000001";
  const uid2 = "acc_10c0a10000000002";
  const A = addNode("mch_R4_L2A", {
    seed: (file) => {
      const st = emptySharedState();
      const mk = (_uid: string, label: string, created: number) => ({
        v: 1, rev: { n: created, by: "mch_R4_L2A" }, origin: "mch_R4_L2A", updatedAt: created,
        deleted: false, localOnly: true,
        value: { integrationID: "opencode-go", label, suffix: "2222", createdAt: created, keyRev: 1 },
        backups: [], known: {},
      });
      st.items[`account.${uid1}`] = mk(uid1, "Local One", 100);
      st.items[`account.${uid2}`] = mk(uid2, "Local Two", 200);
      st.local.accounts = {
        bindings: {
          [uid1]: { credentialID: "cred_l2_one", integrationID: "opencode-go", keyRev: 1 },
          [uid2]: { credentialID: "cred_l2_two", integrationID: "opencode-go", keyRev: 1 },
        },
        peerSignins: {}, localSignins: [], accountsAgreed: {}, peerAgreed: {},
        pendingDeletes: [], retiredCreds: {}, merged: {}, switchNotices: [], warnings: [],
      };
      saveSharedState(file, st);
    },
  });
  const B = addNode("mch_R4_L2B");
  A.creds.push(
    { id: "cred_l2_one", integrationID: "opencode-go", label: "Local One", active: true, value: { type: "key", key: KEY_ONE } },
    { id: "cred_l2_two", integrationID: "opencode-go", label: "Local Two", active: false, value: { type: "key", key: KEY_ONE } },
  );
  await refresh(A);
  const snap = await accountsOf(A);
  const disk = JSON.parse(readFileSync(A.file, "utf8"));
  const mergedMap = disk.local?.accounts?.merged ?? {};
  const winner = snap.accounts[0]?.uid;
  const loser = winner === uid1 ? uid2 : uid1;
  check(
    "A two local-only accounts with the same key merge locally, are not deleted and nothing is sent",
    snap.accounts.length === 1 && winner === uid1 && snap.accounts[0]?.label === "Local One" &&
      mergedMap[loser] === winner && A.creds.length === 2 &&
      retiredIds(A).includes(loser === uid2 ? "cred_l2_two" : "cred_l2_one") &&
      !Object.keys(await sharedOf(A)).some((id) => id.startsWith("accountmerge.")),
    `accounts=${labels(snap)} merged=${JSON.stringify(mergedMap)} retired=${retiredIds(A).join(",")}`,
  );
  await pairReady(A, B);
  await sleep(400);
  const sbItems = await accountItems(B);
  const shA = await sharedOf(A);
  check(
    "A two local-only accounts: pairing sends no account item/metadata for them",
    Object.keys(sbItems).length === 0 &&
      shA.items[`account.${uid1}`]?.localOnly === true && shA.items[`account.${uid1}`]?.deleted === false &&
      shA.items[`account.${uid2}`]?.localOnly === true && shA.items[`account.${uid2}`]?.deleted === false &&
      (await accountsOf(A)).accounts.length === 1,
    `Bitems=${JSON.stringify(Object.keys(sbItems))}`,
  );
  await fixedPoint("A two local-only merge", [A, B]);
}
// 14. Round 4 A: three machines with the same key and different labels converge deterministically.
{
  const A = addNode("mch_R4_3A"); const B = addNode("mch_R4_3B"); const C = addNode("mch_R4_3C");
  await addKey(A, KEY_ONE, "Alpha");
  await sleep(25);
  await addKey(B, KEY_ONE, "Beta");
  await sleep(25);
  await addKey(C, KEY_ONE, "Gamma");
  await pairReady(A, B);
  const twoConverged = await waitFor("A/B converge to oldest Alpha", async () => {
    const sa = await accountsOf(A); const sb = await accountsOf(B);
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sa.accounts[0].uid === sb.accounts[0].uid &&
      sa.accounts[0].label === "Alpha" && sb.accounts[0].label === "Alpha";
  }, 6000);
  const scOffline = await accountsOf(C);
  check(
    "A three machines: A and B converge to one deterministic account while C is offline",
    twoConverged && scOffline.accounts.length === 1 && scOffline.accounts[0].label === "Gamma",
    `A=${labels(await accountsOf(A))} B=${labels(await accountsOf(B))} C=${labels(scOffline)}`,
  );
  await pairReady(A, C);
  await pairReady(B, C);
  const all = await waitFor("all three converge to one account", async () => {
    const sa = await accountsOf(A); const sb = await accountsOf(B); const sc = await accountsOf(C);
    const uid = sa.accounts[0]?.uid;
    return sa.accounts.length === 1 && sb.accounts.length === 1 && sc.accounts.length === 1 &&
      uid && sb.accounts[0].uid === uid && sc.accounts[0].uid === uid &&
      sa.accounts[0].label === "Alpha" && sb.accounts[0].label === "Alpha" && sc.accounts[0].label === "Alpha" &&
      A.creds.length === 1 && B.creds.length === 1 && C.creds.length === 1;
  }, 8000);
  const SA = await accountsOf(A); const SB = await accountsOf(B); const SC = await accountsOf(C);
  const shA = await sharedOf(A);
  const anySidecar = Object.keys(shA.items).some((id) => id.startsWith("accountmerge."));
  const anyDeleted = Object.keys(shA.items).filter((id) => id.startsWith("account.") && shA.items[id]?.deleted);
  check(
    "A three machines: same key three labels converge to one account on all, one key each, no tombstones/sidecars",
    all && activeLabels(SA).length <= 1 && activeLabels(SB).length <= 1 && activeLabels(SC).length <= 1 &&
      !anySidecar && anyDeleted.length === 0 &&
      Object.keys(shA.items).filter((id) => id.startsWith("accountactive.") && shA.items[id] && !shA.items[id].deleted).length === 1,
    `A=${labels(SA)} B=${labels(SB)} C=${labels(SC)} deleted=${JSON.stringify(anyDeleted)}`,
  );
  await fixedPoint("A three machines", [A, B, C]);
}
// 15. Round 4 D: repeated add/remove cycles stay flat (retired/pending/tombstones GC).
{
  const G = addNode("mch_R4_GROW");
  const startBytes = readFileSync(G.file).length;
  for (let i = 0; i < 12; i++) {
    const k = `sk-growth-${String(i).padStart(4, "0")}-ZZZZ${i}`;
    ALL_KEYS.push(k);
    await addKey(G, k, `Key ${i}`);
    const snap = await accountsOf(G);
    const uid = snap.accounts[0]?.uid;
    if (uid) await local(G, "POST", `/api/webui/shared-accounts/account/${uid}/remove`, { scope: "everywhere" });
  }
  await sleep(300);
  await refresh(G);
  const disk = JSON.parse(readFileSync(G.file, "utf8"));
  const itemIds = Object.keys(disk.items ?? {});
  const acctItems = itemIds.filter((k) => k.startsWith("account"));
  const activeAcctItems = acctItems.filter((k) => disk.items[k]?.deleted === false);
  const endBytes = readFileSync(G.file).length;
  check(
    "D growth: 12 add+remove cycles leave no account items, pending, retired or tombstones and stay small",
    (await accountsOf(G)).accounts.length === 0 && G.creds.length === 0 &&
      acctItems.length === 0 && pendingIds(G).length === 0 && retiredIds(G).length === 0 &&
      activeAcctItems.length === 0 && endBytes < 5000,
    `bytes=${startBytes}->${endBytes} acctItems=${acctItems.length} pending=${pendingIds(G).length} retired=${retiredIds(G).length}`,
  );
  await fixedPoint("D growth 12 cycles", [G]);
}
// 16. Round 4 D: retiredCreds and finished pendingDeletes drop once the engine list lacks the id.
{
  const uid1 = "acc_20c0a10000000001";
  const uid2 = "acc_20c0a10000000002";
  const R = addNode("mch_R4_GC", {
    seed: (file) => {
      const st = emptySharedState();
      const mk = (_uid: string, label: string, created: number) => ({
        v: 1, rev: { n: created, by: "mch_R4_GC" }, origin: "mch_R4_GC", updatedAt: created,
        deleted: false, localOnly: false,
        value: { integrationID: "opencode-go", label, suffix: "2222", createdAt: created, keyRev: 1 },
        backups: [], known: {},
      });
      st.items[`account.${uid1}`] = mk(uid1, "L1", 100);
      st.items[`account.${uid2}`] = mk(uid2, "L2", 200);
      st.local.accounts = {
        bindings: {
          [uid1]: { credentialID: "cred_gc_one", integrationID: "opencode-go", keyRev: 1 },
          [uid2]: { credentialID: "cred_gc_two", integrationID: "opencode-go", keyRev: 1 },
        },
        peerSignins: {}, localSignins: [], accountsAgreed: {}, peerAgreed: {},
        pendingDeletes: [], retiredCreds: {}, merged: {}, switchNotices: [], warnings: [],
      };
      saveSharedState(file, st);
    },
  });
  R.creds.push(
    { id: "cred_gc_one", integrationID: "opencode-go", label: "L1", active: true, value: { type: "key", key: KEY_ONE } },
    { id: "cred_gc_two", integrationID: "opencode-go", label: "L2", active: false, value: { type: "key", key: KEY_ONE } },
  );
  await refresh(R);
  const retiredBefore = retiredIds(R);
  check(
    "D retire: merge loser credential is retired (not deleted, no new account) while engine still lists it",
    (await accountsOf(R)).accounts.length === 1 && retiredBefore.includes("cred_gc_two") && R.creds.length === 2,
    `retired=${retiredBefore.join(",")}`,
  );
  R.creds = R.creds.filter((c) => c.id !== "cred_gc_two");
  await refresh(R);
  check(
    "D retire: retiredCreds entry drops once the engine list lacks the id",
    retiredIds(R).length === 0 && (await accountsOf(R)).accounts.length === 1,
    `retired=${retiredIds(R).join(",")}`,
  );
  await addKey(R, KEY_TWO, "Pending");
  const pendUid = (await accountsOf(R)).accounts.find((a: any) => a.label === "Pending")!.uid;
  const pendCred = R.creds.find((c) => c.value.key === KEY_TWO)!.id;
  R.engineMode = "down";
  await local(R, "POST", `/api/webui/shared-accounts/account/${pendUid}/remove`, { scope: "here" });
  const pendingWhileDown = pendingIds(R);
  R.engineMode = "normal";
  // No paired machine: engine events stay inert (E); Settings/Providers refresh reads the engine.
  await refresh(R);
  const cleared = await waitFor("pending delete finishes and drops", async () => {
    const s = await accountsOf(R);
    return pendingIds(R).length === 0 && !R.creds.some((c) => c.id === pendCred) && s.accounts.length === 1;
  }, 4000);
  check(
    "D pending: finished pendingDeletes drops once the engine confirms the id is gone",
    pendingWhileDown.includes(pendCred) && cleared,
    `pendingBefore=${pendingWhileDown.join(",")} pendingAfter=${pendingIds(R).join(",")}`,
  );
  await fixedPoint("D retired/pending GC", [R]);
}
// 17. Round 4 D: account tombstones are kept while a paired machine has not acknowledged them and dropped after ack; hard cap warns.
{
  const A = addNode("mch_R4_TGA"); const B = addNode("mch_R4_TGB");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "Gone");
  await waitFor("B got Gone", () => B.creds.length === 1);
  const uid = (await accountsOf(A)).accounts[0].uid;
  const removed = await local(A, "POST", `/api/webui/shared-accounts/account/${uid}/remove`, { scope: "everywhere" });
  await setOnline(A, B, false);
  await sleep(700);
  const keptWhenUnacked = await waitFor("tombstone kept while peer unacked", async () => {
    const sh = await sharedOf(A);
    return sh.items[`account.${uid}`]?.deleted === true && (await accountsOf(A)).accounts.length === 0;
  }, 2000);
  setOnline(A, B, true);
  const cleared = await waitFor("account tombstones drop after peer acknowledgment", async () => {
    await refresh(A); await refresh(B);
    const shA = await sharedOf(A); const shB = await sharedOf(B);
    const delA = Object.keys(shA.items).filter((id) => id.startsWith("account") && shA.items[id]?.deleted === true);
    const delB = Object.keys(shB.items).filter((id) => id.startsWith("account") && shB.items[id]?.deleted === true);
    return delA.length === 0 && delB.length === 0;
  }, 6000);
  check(
    "D tombstones: kept while paired machine unacked, dropped on remover and peer after acknowledgment",
    removed.status === 200 && keptWhenUnacked && cleared,
    `kept=${keptWhenUnacked} cleared=${cleared}`,
  );
  await fixedPoint("D tombstone ack GC", [A, B]);
}
{
  const seeds = 513;
  const A = addNode("mch_R4_CAP", {
    seed: (file) => {
      const st = emptySharedState();
      for (let i = 0; i < seeds; i++) {
        const uid = `acc_cap${i.toString(16).padStart(8, "0")}`;
        st.items[`account.${uid}`] = {
          v: 1, rev: { n: i + 1, by: "mch_R4_CAP" }, origin: "mch_R4_CAP", updatedAt: i,
          deleted: true, localOnly: false, backups: [], known: {},
        };
      }
      saveSharedState(file, st);
    },
  });
  const P = addNode("mch_R4_CAPP");
  link(A, P, { online: false, encrypted: true });
  await refresh(A);
  const snap = await accountsOf(A);
  const shA = await sharedOf(A);
  let remaining = Object.keys(shA.items).filter((id) => id.startsWith("account.") && shA.items[id]?.deleted === true).length;
  const capWarned = snap.warnings.some((w: string) => /tombstones reached the cap \(512\)/.test(w));
  check(
    "D tombstones: hard cap keeps at most 512 unacknowledged tombstones and shows a visible warning",
    remaining === 512 && capWarned,
    `remaining=${remaining} warnings=${JSON.stringify(snap.warnings)}`,
  );
  A.peers.delete(P.id);
  A.shared.onPeerRemoved(P.id);
  A.accounts.onPeerRemoved(P.id);
  await refresh(A);
  const shAfter = await sharedOf(A);
  remaining = Object.keys(shAfter.items).filter((id) => id.startsWith("account.") && shAfter.items[id]?.deleted === true).length;
  check(
    "D tombstones: all unacknowledged account tombstones drop when no machine is paired",
    remaining === 0,
    `remaining=${remaining}`,
  );
  await fixedPoint("D tombstone cap", [A]);
}
// 18. Round 4 C: TUI removes a switch target; snapshot says missing, activate is 409, Get it from restores and applies.
{
  const A = addNode("mch_R4_I3A"); const B = addNode("mch_R4_I3B");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "One");
  await addKey(A, KEY_TWO, "Two");
  await waitFor("B got both", () => B.creds.length === 2);
  const sa0 = await accountsOf(A);
  const one = sa0.accounts.find((a: any) => a.label === "One");
  const two = sa0.accounts.find((a: any) => a.label === "Two");
  let removedOnce = false;
  A.engineHook = async (path, method, _body, node) => {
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
  await local(A, "POST", `/api/webui/shared-accounts/account/${one.uid}/activate`, {});
  await waitFor("A is on One", async () => A.creds.some((c) => c.value.key === KEY_ONE && c.active));
  await local(B, "POST", `/api/webui/shared-accounts/account/${two.uid}/activate`, {});
  const missing = await waitFor("A reports missing switch target", async () => {
    const s = await accountsOf(A);
    return s.switches["opencode-go"]?.missing === true && s.switches["opencode-go"]?.keyMissing === true &&
      s.accounts.find((a: any) => a.uid === two.uid)?.keyMissing === true;
  }, 5000);
  const stillOne = A.creds.some((c) => c.value.key === KEY_ONE && c.active);
  const reAct = await local(A, "POST", `/api/webui/shared-accounts/account/${two.uid}/activate`, {});
  check(
    "C TUI switch target gone: snapshot plain missing/keyMissing, active stays One, activate returns 409 not only 502",
    missing && stillOne && reAct.status === 409 && /key missing on this machine/.test(String(reAct.body?.error ?? "")),
    `missing=${missing} stillOne=${stillOne} react=${reAct.status}:${String(reAct.body?.error)}`,
  );
  const getKey = await local(A, "POST", `/api/webui/shared-accounts/account/${two.uid}/get-key`, { peerId: B.id });
  const restored = await waitFor("Get it from B restores target key and retries the switch", async () => {
    const s = await accountsOf(A);
    return A.creds.some((c) => c.value.key === KEY_TWO && c.active) &&
      s.switches["opencode-go"]?.missing === false &&
      s.accounts.find((a: any) => a.uid === two.uid)?.keyMissing === false;
  }, 6000);
  check(
    "C TUI switch target: same keyRev key comes back from <machine> and the pending switch is applied",
    getKey.status === 200 && restored,
    `getKey=${getKey.status}:${JSON.stringify(getKey.body)} restored=${restored} Akeys=${A.creds.map((c) => String(c.value.key).slice(-4) + (c.active ? "*" : ""))}`,
  );
  A.engineHook = undefined;
  await sleep(300);
  await fixedPoint("C TUI switch target missing/restore", [A, B]);
}
{
  const A = addNode("mch_R4_I3C"); const B = addNode("mch_R4_I3D");
  await pairReady(A, B);
  await addKey(A, KEY_ONE, "One");
  await waitFor("B got One", () => B.creds.length === 1);
  const uid = (await accountsOf(A)).accounts[0].uid;
  // TUI deletes the bound credential without replacement.
  A.creds.splice(0, 1);
  A.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  const ghostState = await waitFor("A reports key missing for bound account", async () => {
    const s = await accountsOf(A);
    const a = s.accounts.find((x: any) => x.uid === uid);
    return a?.keyMissing === true && a?.active === false;
  }, 4000);
  const act = await local(A, "POST", `/api/webui/shared-accounts/account/${uid}/activate`, {});
  // Peer adds another key: the old key is sent with the SAME keyRev and restores A.
  await addKey(B, KEY_TWO, "Two");
  const restored = await waitFor("peer exchange restores same-keyRev missing key", async () => {
    const s = await accountsOf(A);
    return A.creds.some((c) => c.value.key === KEY_ONE) &&
      s.accounts.find((x: any) => x.uid === uid)?.keyMissing === false;
  }, 6000);
  check(
    "C TUI deleted bound key: keyMissing state (not ghost/502), peer key exchange restores same keyRev",
    ghostState && A.creds.some((c) => c.value.key !== KEY_ONE) && act.status === 409 &&
      /key missing on this machine/.test(String(act.body?.error ?? "")) && restored,
    `ghost=${ghostState} act=${act.status}:${String(act.body?.error)} restored=${restored} Akeys=${A.creds.map((c) => String(c.value.key).slice(-4))}`,
  );
  await fixedPoint("C TUI deleted bound key restore", [A, B]);
}

for (const n of nodes.values()) {
  const ss = await sharedOf(n);
  const snap = await accountsOf(n);
  const disk = readFileSync(n.file, "utf8");
  const itemText = JSON.stringify(ss.items);
  check(
    `no key or fingerprint in ${n.id} shared items / snapshot / disk / events`,
    !ALL_KEYS.some((k) => itemText.includes(k) || JSON.stringify(snap).includes(k) || disk.includes(k) || JSON.stringify(n.events).includes(k)) &&
      !/["a-f0-9]{64}/.test(itemText) && !JSON.stringify(snap).includes("fingerprint"),
  );
}

rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\naccounts-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
