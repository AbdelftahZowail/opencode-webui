#!/usr/bin/env bun
/**
 * Shared key accounts check (in-process, no server/engine/live state).
 *
 *   bun run scripts/uitest/accounts-check.ts
 *
 * Exercises account metadata/switches on the shared-settings store, one
 * first-pairing review, encrypted-only key transfer with per-pairing HMAC,
 * engine switches, rename, remove here/everywhere, offline return,
 * unencrypted refusal and absence of keys/fingerprints in store/page.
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
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(desc: string, fn: () => boolean | Promise<boolean>, timeout = 6000): Promise<boolean> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(20);
  }
  console.log(`WAIT TIMEOUT ${desc}`);
  return false;
}

interface Cred {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value: { type: string; key: string };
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
  engineMode: "normal" | "empty" | "down";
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
    id,
    file,
    shared: null as unknown as Node["shared"],
    accounts: null as unknown as Node["accounts"],
    peers: new Map(),
    creds: [],
    events: [],
    n: 0,
    engineMode: "normal",
  };
  const emitEngineSwitch = (integrationID: string, credentialID: string | null) => {
    setTimeout(() => node.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID, credentialID } }), 0);
  };
  const engineRequest = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (node.engineMode === "down") throw new Error("engine unavailable");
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
      return Response.json({ data: node.engineMode === "empty" ? [] : node.creds });
    }
    const connect = /^\/api\/integration\/([^/]+)\/connect\/key$/.exec(path);
    if (connect && method === "POST") {
      const id = `cred_${node.id}_${++node.n}`;
      for (const c of node.creds) if (c.integrationID === decodeURIComponent(connect[1]!)) c.active = false;
      node.creds.push({
        id,
        integrationID: decodeURIComponent(connect[1]!),
        label: body.label || "key",
        active: true,
        value: { type: "key", key: body.key },
      });
      emitEngineSwitch(decodeURIComponent(connect[1]!), id);
      return Response.json({ data: node.creds[node.creds.length - 1] });
    }
    if (path === "/api/credential" && method === "POST") {
      const id = `cred_${node.id}_${++node.n}`;
      const activeNow = node.creds.some((c) => c.integrationID === body.integrationID && c.active);
      const cred: Cred = {
        id,
        integrationID: body.integrationID,
        label: body.label || "key",
        active: body.activate === true || !activeNow,
        value: { type: "key", key: body.value.key },
      };
      node.creds.push(cred);
      if (cred.active) emitEngineSwitch(cred.integrationID, cred.id);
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
  const shared = createSharedSettings({
    stateFile: file,
    selfId: () => id,
    selfName: () => id,
    listDirectPeers: () => [...node.peers.values()],
    getPeerLinkInfo: (peerId) => {
      const p = node.peers.get(peerId);
      return p ? { known: true, online: p.online, encrypted: p.online ? p.encrypted : false, name: p.name } : { known: false, online: false, encrypted: false, name: "" };
    },
    peerRequest: async (peerId, method, path, body) => {
      const target = nodes.get(peerId);
      const p = node.peers.get(peerId);
      if (!target || !p) return Response.json({ error: "unknown peer" }, { status: 404 });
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
    },
    emitEvent: (e) => node.events.push(e),
    onChange: (detail) => node.accounts?.onSharedChange(detail),
    extensionManifests: () => [],
  });
  const accounts = createAccounts({
    selfId: () => id,
    listDirectPeers: () => [...node.peers.values()],
    getPeerLinkInfo: (peerId) => {
      const p = node.peers.get(peerId);
      return p ? { known: true, online: p.online, encrypted: p.online ? p.encrypted : false, name: p.name } : { known: false, online: false, encrypted: false, name: "" };
    },
    getPeerSecret: (peerId) => (node.peers.get(peerId) ? `secret-${[id, peerId].sort().join("-")}` : null),
    peerRequest: async (peerId, method, path, body) => {
      const target = nodes.get(peerId);
      const p = node.peers.get(peerId);
      if (!target || !p) return Response.json({ error: "unknown peer" }, { status: 404 });
      const req = new Request("http://localhost" + path, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body,
      });
      const url = new URL("http://localhost" + path);
      const res = await target.accounts.handleRequest(req, url, {
        trusted: true,
        peer: { id, encrypted: p.online && p.encrypted },
      });
      return res ?? Response.json({ error: "not found" }, { status: 404 });
    },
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
  pa.online = online;
  pb.online = online;
  if (online) {
    a.shared.onPeerLink(b.id);
    b.shared.onPeerLink(a.id);
    a.accounts.onPeerLink(b.id);
    b.accounts.onPeerLink(a.id);
  } else {
    a.shared.onPeerClose(b.id);
    b.shared.onPeerClose(a.id);
    a.accounts.onPeerClose(b.id);
    b.accounts.onPeerClose(a.id);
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
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res?.status ?? 0, body: parsed, text };
}
const accountsOf = async (n: Node) => (await local(n, "GET", "/api/webui/shared-accounts")).body;
const sharedOf = async (n: Node) => (await local(n, "GET", "/api/webui/shared-settings")).body;
const labels = (s: any) => s.accounts.map((a: any) => a.label).sort();
const active = (s: any) => s.accounts.filter((a: any) => a.active).map((a: any) => a.label);
const credActive = (n: Node, integrationID: string) => n.creds.filter((c) => c.integrationID === integrationID && c.active).map((c) => c.label);

// 1. Contract registration + metadata/switch validators.
check(
  "contract: account. and accountactive. prefixes registered; values reject key/fingerprint",
  contract.isSharedItemId("account.acc_0123456789abcdef") &&
    contract.isSharedItemId("accountactive.opencode-go") &&
    contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "Go One", suffix: "2222" }) &&
    !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", key: "secret" }) &&
    !contract.validateSharedItemValue("account.acc_0123456789abcdef", { integrationID: "opencode-go", label: "x", fingerprint: "f".repeat(64) }) &&
    contract.validateSharedItemValue("accountactive.opencode-go", { account: "acc_0123456789abcdef", label: "Go One", suffix: "2222" }) &&
    !contract.validateSharedItemValue("accountactive.opencode-go", { account: "bad uid" }) &&
    !contract.defaultLocalOnlyForItem("account.acc_0123456789abcdef") &&
    accountContract.isAccountSharedItemId("accountactive.opencode-go"),
);

// 2. Seed A with three keys; mark Go Local only-this-machine; switch to Go Two.
const A = addNode("mch_A");
const B = addNode("mch_B");
const C = addNode("mch_C");
for (const [key, label] of [
  [KEY_ONE, "Go One"],
  [KEY_TWO, "Go Two"],
  [KEY_LOCAL, "Go Local"],
] as const) {
  const res = await local(A, "POST", "/api/webui/shared-accounts/key", { integrationID: "opencode-go", key, label });
  check(`seed key ${label}`, res.status === 200 && !!res.body?.account, `status=${res.status}`);
}
let sa = await accountsOf(A);
const localAcc = sa.accounts.find((a: any) => a.label === "Go Local");
await local(A, "POST", `/api/webui/shared-accounts/account/${localAcc.uid}/local-only`, { localOnly: true });
const twoAcc = sa.accounts.find((a: any) => a.label === "Go Two");
const actRes = await local(A, "POST", `/api/webui/shared-accounts/account/${twoAcc.uid}/activate`, {});
await sleep(120);
const sharedA = await sharedOf(A);
check(
  "metadata/switches are shared-store items (no key/fingerprint)",
  actRes.status === 200 &&
    Object.keys(sharedA.items).filter((id) => id.startsWith("account.")).length === 3 &&
    Object.keys(sharedA.items).some((id) => id.startsWith("accountactive.")) &&
    !JSON.stringify(sharedA.items).includes("sk-check-") &&
    !/["a-f0-9]{64}/.test(JSON.stringify(Object.values(sharedA.items).map((i: any) => i.value))),
  Object.keys(sharedA.items).join(","),
);

// 3. Pair A-B encrypted; one review screen; no key before both apply.
link(A, B);
setOnline(A, B, true);
await sleep(200);
const preA = await sharedOf(A);
const preB = await sharedOf(B);
check(
  "both sides get the one first-pairing review before any key moves",
  preA.peers[0]?.reviewed === false && preB.peers[0]?.reviewed === false && (await accountsOf(B)).accounts.length === 0 && B.creds.length === 0,
  `B items=${Object.keys(preB.items).length}`,
);
await local(A, "POST", "/api/webui/shared-settings/review", { peerId: "mch_B", decisions: [], defaultChoice: "newest" });
await sleep(250);
check("A Apply alone sends no key to B (B has not consented)", B.creds.length === 0 && (await accountsOf(B)).accounts.length === 0);
await local(B, "POST", "/api/webui/shared-settings/review", { peerId: "mch_A", decisions: [], defaultChoice: "newest" });
const bGot = await waitFor("B receives 2 accounts while review rounds are pending", async () => (await accountsOf(B)).accounts.length === 2 && B.creds.length === 2);
await sleep(150);
const sb = await accountsOf(B);
check(
  "B gets only shared accounts, active matches A's newest switch, no duplicates",
  bGot &&
    labels(sb).join(",") === "Go One,Go Two" &&
    active(sb).join(",") === "Go Two" &&
    credActive(B, "opencode-go").join(",") === "Go Two" &&
    active(await accountsOf(A)).join(",") === "Go Two" &&
    B.creds.length === 2,
  `B=${labels(sb)} active=${active(sb)} creds=${B.creds.length}`,
);

// 4. Switch B -> Go One, A follows; direct engine switch on A -> Go Two, B follows.
const bOne = sb.accounts.find((a: any) => a.label === "Go One");
await local(B, "POST", `/api/webui/shared-accounts/account/${bOne.uid}/activate`, {});
const sw1 = await waitFor("switch B->Go One propagates", async () => active(await accountsOf(A)).join(",") === "Go One" && credActive(A, "opencode-go").join(",") === "Go One");
check("switch from B applies on A", sw1);
const aTwoCred = A.creds.find((c) => c.label === "Go Two")!;
for (const c of A.creds) if (c.integrationID === "opencode-go") c.active = c.id === aTwoCred.id;
A.accounts.onEngineEvent({ type: "credential.switched", data: { integrationID: "opencode-go", credentialID: aTwoCred.id } });
const sw2 = await waitFor("direct engine switch A->Go Two propagates", async () => active(await accountsOf(B)).join(",") === "Go Two" && credActive(B, "opencode-go").join(",") === "Go Two");
check("direct engine switch counts and reaches B", sw2);

// 5. Rename travels; new key after consent shares by default.
const aTwo = (await accountsOf(A)).accounts.find((a: any) => a.label === "Go Two");
await local(A, "POST", `/api/webui/shared-accounts/account/${aTwo.uid}/relabel`, { label: "Go Two Renamed" });
const renamed = await waitFor("rename travels", async () => (await accountsOf(B)).accounts.some((a: any) => a.label === "Go Two Renamed") && B.creds.some((c) => c.label === "Go Two Renamed"));
check("rename updates store and peer engine label", renamed);
await local(A, "POST", "/api/webui/shared-accounts/key", { integrationID: "opencode-go", key: KEY_THREE, label: "Go Three" });
const three = await waitFor("new key shares by default", async () => (await accountsOf(B)).accounts.some((a: any) => a.label === "Go Three") && B.creds.some((c) => c.label === "Go Three"));
check("adding a key after consent shares it by default", three);

// 6. Remove here vs everywhere + missing account keeps own active.
const bThree = (await accountsOf(B)).accounts.find((a: any) => a.label === "Go Three");
await local(B, "POST", `/api/webui/shared-accounts/account/${bThree.uid}/remove`, { scope: "here" });
const removedHere = await waitFor("remove here removes B key only", async () => !(await accountsOf(B)).accounts.some((a: any) => a.label === "Go Three") && !B.creds.some((c) => c.label === "Go Three"));
await sleep(120);
check("remove here keeps Go Three on A", removedHere && (await accountsOf(A)).accounts.some((a: any) => a.label === "Go Three"));
const aThree = (await accountsOf(A)).accounts.find((a: any) => a.label === "Go Three");
const beforeB = active(await accountsOf(B)).join(",");
await local(A, "POST", `/api/webui/shared-accounts/account/${aThree.uid}/activate`, {});
const missing = await waitFor("missing switch keeps B's own active", async () => {
  const s = await accountsOf(B);
  return s.switches["opencode-go"]?.missing === true && active(s).join(",") === beforeB;
});
check("machine without the account keeps its own and reports missing", missing && active(await accountsOf(A)).join(",") === "Go Three");
const aTwoR = (await accountsOf(A)).accounts.find((a: any) => a.label === "Go Two Renamed");
await local(A, "POST", `/api/webui/shared-accounts/account/${aTwoR.uid}/activate`, {});
await sleep(200);
const aThree2 = (await accountsOf(A)).accounts.find((a: any) => a.label === "Go Three");
await local(A, "POST", `/api/webui/shared-accounts/account/${aThree2.uid}/remove`, { scope: "everywhere" });
const gone = await waitFor("remove everywhere removes Go Three on both", async () => !(await accountsOf(A)).accounts.some((a: any) => a.label === "Go Three") && !A.creds.some((c) => c.label === "Go Three") && !B.creds.some((c) => c.label === "Go Three"));
check("remove everywhere deletes metadata and engine keys on peers", gone);

// 7. Offline then return: switch on A is applied on B when the link returns.
setOnline(A, B, false);
await sleep(80);
const aTwo2 = (await accountsOf(A)).accounts.find((a: any) => a.label === "Go Two Renamed");
await local(A, "POST", `/api/webui/shared-accounts/account/${aTwo2.uid}/activate`, {});
// A currently active Go Two Renamed; switch to Go One instead so B must change.
const aOne = (await accountsOf(A)).accounts.find((a: any) => a.label === "Go One");
await local(A, "POST", `/api/webui/shared-accounts/account/${aOne.uid}/activate`, {});
await waitFor("A active Go One while B offline", async () => active(await accountsOf(A)).join(",") === "Go One");
setOnline(A, B, true);
const caughtUp = await waitFor("offline B follows switch on return", async () => active(await accountsOf(B)).join(",") === "Go One" && credActive(B, "opencode-go").join(",") === "Go One", 8000);
check("offline machine follows the newest switch on return", caughtUp);

// 8. Unencrypted link gets no accounts/keys even after review.
link(A, C, { online: true, encrypted: false });
setOnline(A, C, true);
await sleep(150);
const ca = await accountsOf(C);
const saC = await sharedOf(C);
check("unencrypted peer is refused at the shared-settings and key routes", saC.peers?.[0]?.status === "unencrypted" && ca.accounts.length === 0 && C.creds.length === 0);
await local(A, "POST", "/api/webui/shared-settings/review", { peerId: "mch_C", decisions: [], defaultChoice: "newest" });
await local(C, "POST", "/api/webui/shared-settings/review", { peerId: "mch_A", decisions: [], defaultChoice: "newest" });
await sleep(300);
check("unencrypted peer gets nothing after review", (await accountsOf(C)).accounts.length === 0 && C.creds.length === 0 && A.peers.get("mch_C")?.encrypted === false);

// 9. Absence is never deletion; only explicit "Remove everywhere" deletes.
const liveAccountIds = (s: any) =>
  Object.entries(s.items)
    .filter(([id, item]: any) => id.startsWith("account.") && !(item as any).deleted)
    .map(([id]) => id)
    .sort()
    .join(",");
const deletedAccountIds = (s: any) =>
  Object.entries(s.items)
    .filter(([id, item]: any) => id.startsWith("account.") && (item as any).deleted)
    .map(([id]) => id)
    .sort()
    .join(",");
const beforeAbsA = labels(await accountsOf(A)).join(",");
const beforeAbsB = labels(await accountsOf(B)).join(",");
const liveIdsA = liveAccountIds(await sharedOf(A));
const liveIdsB = liveAccountIds(await sharedOf(B));
const deletedIdsB = deletedAccountIds(await sharedOf(B));
for (const mode of ["empty", "down"] as const) {
  B.engineMode = mode;
  B.accounts.onEngineEvent({ type: "credential.updated", data: {} });
  await sleep(250);
  const nowA = await sharedOf(A);
  const nowB = await sharedOf(B);
  check(
    `engine ${mode}: no account removed on this or peer machines, no new tombstones`,
    liveAccountIds(nowA) === liveIdsA &&
      liveAccountIds(nowB) === liveIdsB &&
      deletedAccountIds(nowB) === deletedIdsB &&
      labels(await accountsOf(A)).join(",") === beforeAbsA &&
      labels(await accountsOf(B)).join(",") === beforeAbsB &&
      B.creds.length === 2,
    `A=${liveAccountIds(nowA)} B=${liveAccountIds(nowB)}`,
  );
}
B.engineMode = "normal";
B.accounts.onEngineEvent({ type: "credential.updated", data: {} });
await sleep(250);
check(
  "engine returns: accounts stay bound with no duplicates",
  B.creds.length === 2 &&
    liveAccountIds(await sharedOf(B)) === liveIdsB &&
    labels(await accountsOf(B)).join(",") === beforeAbsB &&
    active(await accountsOf(B)).join(",") === "Go One",
);

// New/empty machine: first choice "this machine's" for accounts missing here.
const E = addNode("mch_E");
link(A, E);
setOnline(A, E, true);
const ePending = await waitFor(
  "E gets first-pairing review with A's account items",
  async () => {
    const p = (await sharedOf(E)).peers?.[0];
    return !!p && !p.reviewed && (p.pendingReview?.items ?? []).some((it: any) => it.id.startsWith("account."));
  },
);
check(
  "new empty machine holds accounts only as review, no keys yet",
  ePending && (await accountsOf(E)).accounts.length === 0 && E.creds.length === 0 && liveAccountIds(await sharedOf(E)) === "",
);
await local(E, "POST", "/api/webui/shared-settings/review", { peerId: "mch_A", decisions: [], defaultChoice: "local" });
await sleep(300);
const afterLocalE = await sharedOf(E);
const afterA = await sharedOf(A);
const eDeleted = new Set(deletedAccountIds(afterLocalE).split(",").filter(Boolean));
const aDeleted = new Set(deletedAccountIds(afterA).split(",").filter(Boolean));
const aLive = liveAccountIds(afterA).split(",").filter(Boolean);
check(
  "first choice this machine's for an account missing here never removes it on others",
  labels(await accountsOf(A)).join(",") === beforeAbsA &&
    labels(await accountsOf(B)).join(",") === beforeAbsB &&
    liveAccountIds(afterA) === liveIdsA &&
    liveAccountIds(await sharedOf(B)) === liveIdsB &&
    aLive.every((id) => !eDeleted.has(id)) &&
    [...eDeleted].every((id) => aDeleted.has(id)),
  `E live=${liveAccountIds(afterLocalE)} deleted=${deletedAccountIds(afterLocalE)} explicit=${deletedAccountIds(afterA)}`,
);
await local(A, "POST", "/api/webui/shared-settings/review", { peerId: "mch_E", decisions: [], defaultChoice: "newest" });
await sleep(400);
check(
  "after both sides review, A/B keep every account (new empty machine adds no deletion)",
  labels(await accountsOf(A)).join(",") === beforeAbsA &&
    labels(await accountsOf(B)).join(",") === beforeAbsB &&
    liveAccountIds(await sharedOf(A)) === liveIdsA &&
    liveAccountIds(await sharedOf(B)) === liveIdsB &&
    B.creds.length === 2,
);

// 10. No key or fingerprint in shared items, local cache, snapshots or state files.
for (const n of [A, B, C, E]) {
  const ss = await sharedOf(n);
  const snap = await accountsOf(n);
  const disk = readFileSync(n.file, "utf8");
  const itemText = JSON.stringify(ss.items);
  check(
    `no key or fingerprint in ${n.id} shared items / snapshot / disk`,
    !ALL_KEYS.some((k) => itemText.includes(k) || JSON.stringify(snap).includes(k) || disk.includes(k)) &&
      !/["a-f0-9]{64}/.test(itemText) &&
      !JSON.stringify(snap).includes("fingerprint"),
  );
}
check("key errors are scrubbed", !ALL_KEYS.some((k) => JSON.stringify(A.events).includes(k)));

rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\naccounts-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
