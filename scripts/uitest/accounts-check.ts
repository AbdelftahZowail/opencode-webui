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
}

const nodes = new Map<string, Node>();
const KEY_ONE = "sk-check-AAAA1111BBBB2222";
const KEY_TWO = "sk-check-CCCC3333DDDD4444";
const KEY_LOCAL = "sk-check-EEEE5555FFFF6666";
const KEY_THREE = "sk-check-GGGG7777HHHH8888";
const ALL_KEYS = [KEY_ONE, KEY_TWO, KEY_LOCAL, KEY_THREE];

function addNode(id: string): Node {
  const file = join(SCRATCH, `${id}.json`);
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
  };
  const engineRequest = async (path: string, init: RequestInit = {}): Promise<Response> => {
    node.engineCalls.push((init.method ?? (init.body ? "POST" : "GET")) + " " + path);
    if (node.engineMode === "down") throw new Error("engine unavailable");
    if (node.engineMode === "slow") await sleep(node.slowMs);
    const method = (init.method ?? (init.body ? "POST" : "GET")).toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : {};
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

// 1. Contract + never-here marker.
check(
  "contract: prefixes, metadata fields, never-here marker and validators",
  contract.isSharedItemId("account.acc_0123456789abcdef") &&
    contract.isSharedItemId("accountactive.opencode-go") &&
    contract.isSharedItemId("accountmerge.acc_0123456789abcdef") &&
    contract.validateSharedItemValue("account.acc_0123456789abcdef", {
      integrationID: "opencode-go", label: "Go One", suffix: "2222", createdAt: 10, keyRev: 2,
    }) &&
    contract.validateSharedItemValue("accountmerge.acc_0123456789abcdef", { mergedInto: "acc_fedcba9876543210" }) &&
    !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", key: "secret" }) &&
    !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", fingerprint: "f".repeat(64) }) &&
    !contract.defaultLocalOnlyForItem("account.acc_0123456789abcdef") &&
    contract.isNeverHereMarker({ deleted: true, localOnly: true, rev: { n: 0, by: "x" } }) &&
    !contract.isNeverHereMarker({ deleted: true, localOnly: true, rev: { n: 5, by: "x" } }),
);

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
  const mergeSidecar = loserUid ? shA.items[`accountmerge.${loserUid.slice("account.".length)}`] : undefined;
  check(
    "B3: same key with two labels merges to one deterministic winner, tombstone + mergedInto",
    converged && winner?.label === "Laptop Label" && !!loserUid &&
      shA.items[loserUid]?.deleted === true && mergeSidecar?.value?.mergedInto === winner.uid &&
      shA.items[`accountactive.opencode-go`]?.value?.account === winner.uid &&
      sa.mergedAccounts[loserUid.slice("account.".length)] === winner.uid &&
      activeLabels(sa).length <= 1 && activeLabels(sb).length <= 1 &&
      A.creds.length === 1 && B.creds.length === 1,
    `winner=${winner?.uid} loser=${loserUid} A=${labels(sa)} B=${labels(sb)}`,
  );
  await local(A, "POST", `/api/webui/shared-accounts/account/${winner.uid}/remove`, { scope: "here" });
  await sleep(400);
  const sa2 = await accountsOf(A); const sb2 = await accountsOf(B);
  check(
    "B3: removing the merged winner here does not break the other machine",
    sa2.accounts.length === 0 && sb2.accounts.length === 1 && B.creds.length === 1 && sb2.accounts[0].label === "Laptop Label",
  );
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
}
{
  const A = addNode("mch_L5");
  A.engineMode = "slow";
  A.slowMs = 400;
  const t0 = Date.now();
  const snap = await accountsOf(A);
  const dt = Date.now() - t0;
  const fast = dt < 600 && snap.checking === true;
  A.engineMode = "normal";
  const settled = await waitFor("slow refresh settles", async () => (await accountsOf(A)).checking === false, 2500);
  check("later3: slow engine snapshot answers known state + checking instead of hanging", fast && settled, `ms=${dt} checking=${snap.checking}`);
}
{
  const A = addNode("mch_L6");
  const pre = { id: "cred_pre", integrationID: "opencode-go", label: "Pre", active: true, value: { type: "key", key: KEY_ONE } } as Cred;
  A.creds.push(pre);
  A.engineMode = "down";
  await accountsOf(A);
  await sleep(180);
  A.engineMode = "normal";
  await sleep(300);
  const recovered = await waitFor("failed start retried via next snapshot", async () => {
    const s = await accountsOf(A);
    return s.accounts.length === 1 && s.accounts[0].label === "Pre" && s.checking === false;
  }, 3000);
  check("later3: a failed start is retried by the next snapshot/read", recovered);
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
  const asked = await waitFor("settings snapshot asks engine", async () => (await accountsOf(A)).accounts.length === 1, 2000);
  check(
    "later4: without paired machines no engine requests at boot or on events; Settings snapshot reads it",
    boot === 0 && afterEvents === 0 && asked && A.engineCalls.length > 0,
    `boot=${boot} afterEvents=${afterEvents} snapshotAccounts=${snap.accounts.length}`,
  );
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
}

// 9. Error scrubbing + no key/fingerprint in shared items, snapshot, disk or events.
{
  const A = addNode("mch_K1");
  const badKey = "sk-check-FAILKEY-9999";
  const res = await addKey(A, badKey, "Bad");
  await sleep(100);
  const snap = await accountsOf(A);
  const text = JSON.stringify({ res: res.body, snap, disk: readFileSync(A.file, "utf8"), events: A.events });
  check("key error is scrubbed and no key/fingerprint is stored", res.status === 400 && !JSON.stringify(res.body).includes(badKey) && !text.includes(badKey));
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
