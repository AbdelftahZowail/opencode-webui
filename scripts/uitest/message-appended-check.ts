#!/usr/bin/env bun
/**
 * message.appended parity regression (review point 10), stubbed /api:
 * opening a multi-page session must publish message.appended once per loaded
 * message, in chronological order — the same total/order master produced when
 * it applied full history in one batch — including overlapping cursor pages,
 * refreshes (no re-emit) and a later new message (emitted once).
 */
import { loadMessages, getState } from "../../src/store";
import { flushEvents, subscribeEvents } from "../../src/lib/eventBus";
import type { MessageInfo } from "../../src/api/types";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ""}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function userMsg(i: number, prefix = "msg_ma_"): MessageInfo {
  return {
    id: `${prefix}${String(i).padStart(5, "0")}`,
    type: "user",
    text: `message ${i}`,
    time: { created: 1000 + i },
  } as MessageInfo;
}

// Per-session server state: full ascending list + custom page plans (each page
// is returned newest-first, like the real API). cursor is "pN".
const sessions = new Map<string, MessageInfo[]>();
const plans = new Map<string, MessageInfo[][]>();
let pageCalls = 0;

function standardPages(list: MessageInfo[], limit = 200): MessageInfo[][] {
  const pages: MessageInfo[][] = [];
  for (let end = list.length; end > 0; end -= limit) {
    const start = Math.max(0, end - limit);
    pages.push(list.slice(start, end).reverse());
  }
  return pages;
}

globalThis.fetch = (async (url: string | URL, _init?: RequestInit) => {
  const raw = typeof url === "string" ? url : url.toString();
  const u = new URL(raw, "http://test.local");
  const path = u.pathname;
  if (path === "/api/debug") return new Response("{}");
  const m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    const list = sessions.get(sid) ?? [];
    const plan = plans.get(sid) ?? standardPages(list);
    const cursor = u.searchParams.get("cursor");
    const page = cursor ? Number(cursor.slice(1)) : 0;
    pageCalls++;
    const data = plan[page] ?? [];
    const next = page + 1 < plan.length ? `p${page + 1}` : null;
    return new Response(JSON.stringify({ data, cursor: { previous: null, next } }), {
      headers: { "content-type": "application/json" },
    });
  }
  if (path.endsWith("/inbox")) return new Response(JSON.stringify({ data: [] }));
  if (path === "/api/session/active") return new Response(JSON.stringify({ data: {} }));
  return new Response("{}", { headers: { "content-type": "application/json" } });
}) as typeof fetch;

const events: Array<{ sid: string; id: string }> = [];
subscribeEvents("message.appended", (ev) => {
  const p = ev.payload as { sessionID?: string; messageID?: string };
  events.push({ sid: p.sessionID ?? "", id: p.messageID ?? "" });
});
function eventsFor(sid: string): string[] {
  return events.filter((e) => e.sid === sid).map((e) => e.id);
}
async function settle() {
  await sleep(30);
  flushEvents();
  await sleep(10);
  flushEvents();
}
function seq(n: number, prefix = "msg_ma_"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(5, "0")}`);
}

// 1) 1000-message session (5 pages): exactly once each, chronological order.
{
  const sid = "ses_ma_1000";
  const list = Array.from({ length: 1000 }, (_, i) => userMsg(i));
  sessions.set(sid, list);
  plans.set(sid, standardPages(list));
  await loadMessages(sid);
  await settle();
  const got = eventsFor(sid);
  const want = seq(1000);
  check("point 10: 1000-message open publishes 1000 events, once per message",
    (getState().messages[sid]?.length ?? 0) === 1000 && got.length === 1000 && new Set(got).size === 1000,
    JSON.stringify({ loaded: getState().messages[sid]?.length, events: got.length, unique: new Set(got).size }));
  check("point 10: opening events match master chronological order (oldest to newest)",
    got.length === want.length && got.every((id, i) => id === want[i]),
    `first=${got[0]} last=${got[got.length - 1]} wantFirst=${want[0]} wantLast=${want[want.length - 1]}`);
}

// 2) Refresh/reload of the same session re-emits nothing for old rows.
{
  const sid = "ses_ma_1000";
  const before = eventsFor(sid).length;
  await loadMessages(sid);
  await settle();
  check("point 10: refreshing an already-loaded session does not re-emit old rows",
    eventsFor(sid).length === before, `${before} -> ${eventsFor(sid).length}`);
}

// 3) A new message on the next load emits exactly one event, for the new id.
{
  const sid = "ses_ma_1000";
  const list = sessions.get(sid)!;
  list.push(userMsg(1000));
  plans.set(sid, standardPages(list));
  const before = eventsFor(sid).length;
  await loadMessages(sid);
  await settle();
  const added = eventsFor(sid).slice(before);
  check("point 10: a newly persisted message is emitted once",
    added.length === 1 && added[0] === "msg_ma_01000",
    JSON.stringify(added));
}

// 4) Overlapping cursor pages: deduped in state and in events (once each).
{
  const sid = "ses_ma_450";
  const list = Array.from({ length: 450 }, (_, i) => userMsg(i));
  sessions.set(sid, list);
  const page1 = list.slice(250, 450).reverse(); // newest 200
  const page2 = list.slice(70, 270).reverse(); // overlaps 250..269 (20 rows)
  const page3 = list.slice(0, 70).reverse();
  plans.set(sid, [page1, page2, page3]);
  await loadMessages(sid);
  await settle();
  const got = eventsFor(sid);
  const want = seq(450);
  check("point 10: overlapping backfill pages publish each message exactly once in chronological order",
    (getState().messages[sid]?.length ?? 0) === 450 &&
      got.length === 450 &&
      new Set(got).size === 450 &&
      got.every((id, i) => id === want[i]),
    JSON.stringify({ loaded: getState().messages[sid]?.length, events: got.length, unique: new Set(got).size, first: got[0], last: got[got.length - 1] }));
}

// 5) First page raced by a poll (applyBackfilledMessages path) still emits
//    once in chronological order overall.
{
  const sid = "ses_ma_race";
  const list = Array.from({ length: 600 }, (_, i) => userMsg(i));
  sessions.set(sid, list);
  // Force the first full-load page down the add-only path by starting a
  // second load after the first has begun; both see the same server pages.
  const p1 = loadMessages(sid);
  const p2 = loadMessages(sid, { after: performance.now() + 1 });
  await Promise.all([p1, p2]);
  await settle();
  const got = eventsFor(sid);
  const want = seq(600);
  check("point 10: racing loads still emit 600 messages once in chronological order",
    (getState().messages[sid]?.length ?? 0) === 600 &&
      got.length === 600 &&
      new Set(got).size === 600 &&
      got.every((id, i) => id === want[i]),
    JSON.stringify({ loaded: getState().messages[sid]?.length, events: got.length, unique: new Set(got).size, first: got[0], last: got[got.length - 1] }));
}

console.log(`\nmessage-appended-check: ${pass} passed, ${fail} failed (${pageCalls} page fetches)`);
process.exit(fail > 0 ? 1 : 0);
