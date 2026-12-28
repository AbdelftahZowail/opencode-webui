#!/usr/bin/env bun
/**
 * Bounded-map live-state eviction check (review finding 4):
 *  - direct BoundedMap contract: protected / pinned entries are never evicted
 *    while in use, then prune back once released
 *  - lastInboxIDs eviction must not make a failed (502) prompt look delivered
 *    because an old laggy inbox row with the same text exists; also while the
 *    unconfirmed send is in flight under heavy other-session reconciliation
 *  - loadRequests eviction during a slow in-flight initial load must not leave
 *    messageLoad stuck loading or discard the response
 */
import { BoundedMap, boundedMapSize } from "../../src/lib/boundedMap";
import {
  getState,
  loadMessages,
  reconcileInbox,
  refreshSessions,
  sendPromptTo,
} from "../../src/store";
import type { SessionInfo } from "../../src/api/types";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- direct BoundedMap live-entry contract --------------------------------
{
  const m = new BoundedMap<string, number>(3, undefined, (k) => k === "open");
  m.set("a", 1);
  m.set("b", 2);
  m.set("c", 3);
  m.set("open", 4); // evicts a, keeps open
  m.set("d", 5); // evicts b, keeps open
  check(
    "BoundedMap never evicts a protected (in-use) key",
    m.has("open") && m.size <= 3 && !m.has("a") && !m.has("b"),
    JSON.stringify([...m.keys()]),
  );
  const p = new BoundedMap<string, number>(2);
  p.set("a", 1);
  p.pin("a");
  p.set("b", 2);
  p.pin("b");
  p.set("c", 3); // all existing entries pinned: c evicts nothing itself? c is unpinned newest, prune skips a/b then evicts c
  check("BoundedMap never evicts a pinned in-flight key", p.has("a") && p.has("b"), JSON.stringify([...p.keys()]));
  const q = new BoundedMap<string, number>(2);
  q.set("a", 1);
  q.pin("a");
  q.set("b", 2);
  q.pin("b");
  q.pin("c");
  q.set("c", 3); // all three pinned/in use -> temporarily over cap rather than evicting live state
  const temporaryOverCap = q.size === 3 && q.has("a") && q.has("b") && q.has("c");
  q.unpin("a");
  const sizeAfterUnpin = Number(q.size);
  check(
    "BoundedMap temporarily exceeds cap for all-pinned entries, then prunes after unpin",
    temporaryOverCap && sizeAfterUnpin === 2 && !q.has("a") && q.has("b") && q.has("c"),
    `size=${sizeAfterUnpin} keys=${JSON.stringify([...q.keys()])}`,
  );
}

// ---- localStorage mock ----------------------------------------------------
const ls = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => ls.get(k) ?? null,
  setItem: (k: string, v: string) => void ls.set(k, v),
  removeItem: (k: string) => void ls.delete(k),
  clear: () => ls.clear(),
  key: (i: number) => [...ls.keys()][i] ?? null,
  get length() {
    return ls.size;
  },
} as Storage;

const inboxBySid = new Map<string, any[]>();
const messagesBySid = new Map<string, any[]>();
const slowMessage = new Map<string, Promise<void>>();
const slowPrompt = new Map<string, Promise<void>>();
let releaseSlowPrompt!: () => void;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function sessionInfo(id: string): SessionInfo {
  return {
    id,
    projectID: "p",
    title: "t",
    cost: 0,
    tokens: {},
    time: { created: 1, updated: 2 },
    location: { directory: "/tmp" },
    model: { id: "m", providerID: "prov" },
  } as unknown as SessionInfo;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, "http://test.local");
  const path = u.pathname;
  const method = (init?.method ?? "GET").toUpperCase();
  if (path === "/api/debug" || path === "/api/shell" || path === "/api/pty" || path === "/api/mcp" || path === "/api/permission/request" || path === "/api/form") return json({ data: [] });
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/session/active") return json({ data: {} });
  if (path === "/api/webui/config") return json({ data: {} });
  if (path === "/api/webui/replay") return json({ data: [] });
  if (path === "/api/session" && method === "GET") return json({ data: [...new Set([...inboxBySid.keys(), ...messagesBySid.keys()])].map(sessionInfo), cursor: { previous: null, next: null } });
  let m = path.match(/^\/api\/session\/([^/]+)\/prompt$/);
  if (m && method === "POST") {
    const sid = decodeURIComponent(m[1]!);
    const gate = slowPrompt.get(sid);
    if (gate) await gate;
    return json({ error: "simulated 502" }, 502);
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m) return json({ data: inboxBySid.get(decodeURIComponent(m[1]!)) ?? [] });
  m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    const gate = slowMessage.get(sid);
    if (gate) await gate;
    return json({ data: messagesBySid.get(sid) ?? [], cursor: { previous: null, next: null } });
  }
  m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m) return json({ data: sessionInfo(decodeURIComponent(m[1]!)) });
  return json({ data: [] });
}) as typeof fetch;

try {
  await refreshSessions();

  // ---- 1) lastInboxIDs eviction + failed 502 send with old same-text row -
  {
    const sid = "ses_inuse_inbox";
    const oldInbox = { id: "inbox_old_1", type: "user", payload: { text: "HELLO_OLD" }, delivery: "steer" };
    inboxBySid.set(sid, [oldInbox]);
    messagesBySid.set(sid, [{ id: "inbox_old_1", type: "user", text: "HELLO_OLD", time: { created: 1, completed: 2 } }]);
    await refreshSessions();
    await loadMessages(sid);
    await reconcileInbox(sid, messagesBySid.get(sid)!);
    for (let i = 0; i < 256; i++) await reconcileInbox(`ses_inuse_evict_${i}`);
    let threw = false;
    try {
      await sendPromptTo(sid, "HELLO_OLD");
    } catch {
      threw = true;
    }
    await sleep(600);
    const err = getState().sendErrors[sid];
    check(
      "lastInboxIDs eviction: failed send is not falsely confirmed delivered by an old same-text inbox row",
      threw &&
        !!err &&
        err.type === "send-unconfirmed" &&
        (err.message.includes("Could not confirm") || err.message.includes("Checking")),
      `sendErrors=${JSON.stringify(err ?? null)}`,
    );
  }

  // ---- 2) unconfirmed send in flight while lastInboxIDs churns elsewhere --
  {
    const sid = "ses_inuse_inbox_live";
    const oldInbox = { id: "inbox_old_live", type: "user", payload: { text: "HELLO_LIVE" }, delivery: "steer" };
    inboxBySid.set(sid, [oldInbox]);
    messagesBySid.set(sid, [{ id: "inbox_old_live", type: "user", text: "HELLO_LIVE", time: { created: 1, completed: 2 } }]);
    await refreshSessions();
    await loadMessages(sid);
    await reconcileInbox(sid, messagesBySid.get(sid)!);
    const pending = new Promise<void>((r) => {
      releaseSlowPrompt = r;
    });
    slowPrompt.set(sid, pending);
    let threw = false;
    const sendPromise = sendPromptTo(sid, "HELLO_LIVE").catch(() => {
      threw = true;
    });
    await sleep(20);
    // While this send is in flight, churn the bounded map with many other sessions.
    for (let i = 0; i < 300; i++) await reconcileInbox(`ses_inuse_live_evict_${i}`);
    releaseSlowPrompt();
    await sendPromise;
    await sleep(600);
    const err = getState().sendErrors[sid];
    check(
      "unconfirmed send baseline survives lastInboxIDs eviction while the send is in flight",
      threw &&
        !!err &&
        err.type === "send-unconfirmed" &&
        (err.message.includes("Could not confirm") || err.message.includes("Checking")),
      `sendErrors=${JSON.stringify(err ?? null)}`,
    );
    slowPrompt.delete(sid);
  }

  // ---- 3) loadRequests eviction during an in-flight initial full load -----
  {
    const sid = "ses_inuse_slowload";
    messagesBySid.set(sid, [{ id: "msg1", type: "user", text: "hi", time: { created: 1 } }]);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    slowMessage.set(sid, gate);
    const p = loadMessages(sid);
    await sleep(20);
    for (let i = 0; i < 260; i++) await loadMessages(`ses_inuse_other_${i}`);
    release();
    await p;
    await sleep(30);
    const ml = getState().messageLoad[sid];
    const count = (getState().messages[sid] ?? []).length;
    const size = boundedMapSize("loadRequests");
    check(
      "loadRequests eviction: in-flight initial load still settles ready with its messages",
      ml?.loaded === true && ml?.status === "ready" && count === 1,
      `messageLoad=${JSON.stringify(ml)} messages=${count}`,
    );
    check(
      "loadRequests stays bounded after concurrent loads complete",
      typeof size === "number" && size <= 256,
      `size=${String(size)}`,
    );
    slowMessage.delete(sid);
  }
} catch (err) {
  fail++;
  console.log("FAIL crashed", err instanceof Error ? (err.stack ?? err.message) : String(err));
}

console.log(`\nstate-in-use-bounds-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
