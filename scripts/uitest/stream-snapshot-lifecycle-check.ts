#!/usr/bin/env bun
/**
 * Snapshot scheduler lifecycle check (review round 3, findings B + C):
 *  - a snapshot request has a 10 s abort timeout and releases the in-flight
 *    mark even if the fetch ignores abort
 *  - ending a safe part lets a later safe part in the same session refresh
 *    again (no permanently wedged in-flight state)
 *  - deleting a session clears its snapshot timer/state
 *  - a safe part without `.ended` stops refreshing when the session is no
 *    longer running and two snapshots brought nothing new
 */
import { deleteSession, getState, handleEvent, selectSession } from "../../src/store";
import type { MessageInfo, SessionInfo } from "../../src/api/types";
import type { V2Event } from "../../src/api/events";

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
async function waitUntil(fn: () => boolean, ms: number, step = 20) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (fn()) return true;
    await sleep(step);
  }
  return fn();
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

interface Snap {
  text?: string;
  completed?: number;
}
const snaps = new Map<string, Snap>();
const mids = new Map<string, string>();
const calls = new Map<string, Array<{ at: number; limit: number; signal?: AbortSignal | null }>>();
const signals = new Map<string, Array<AbortSignal | null | undefined>>();
const hangFirst = new Set<string>();
const deleted = new Set<string>();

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
const json = (b: unknown, status = 200) =>
  status === 204
    ? new Response(null, { status: 204 })
    : new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
function msgFor(sid: string): MessageInfo[] {
  const s = snaps.get(sid);
  const mid = mids.get(sid);
  if (!s || !mid) return [];
  const content: Record<string, unknown>[] = [];
  if (s.text !== undefined) content.push({ type: "text", ordinal: 0, text: s.text });
  const m = {
    id: mid,
    type: "assistant",
    agent: "build",
    model: { id: "m", providerID: "prov" },
    content,
    time: { created: 1, ...(s.completed ? { completed: s.completed } : {}) },
  } as unknown as MessageInfo;
  return [m];
}
function hangForever(signal?: AbortSignal | null) {
  return new Promise<Response>((_, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    signal?.addEventListener(
      "abort",
      () => reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
  });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const u = new URL(raw, "http://test.local");
  const path = u.pathname;
  const method = (init?.method ?? "GET").toUpperCase();
  if (path === "/api/debug" || path === "/api/shell" || path === "/api/pty" || path === "/api/mcp")
    return json({ data: [] });
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/session/active") return json({ data: {} });
  if (path === "/api/session" && method === "GET")
    return json({
      data: [...new Set([...snaps.keys(), ...mids.keys()])].filter((s) => !deleted.has(s)).map(sessionInfo),
      cursor: { previous: null, next: null },
    });
  let m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    const limit = Number(u.searchParams.get("limit") ?? "100");
    const signal = init?.signal;
    const arr = calls.get(sid) ?? [];
    arr.push({ at: Date.now(), limit, signal });
    calls.set(sid, arr);
    const sigs = signals.get(sid) ?? [];
    sigs.push(signal);
    signals.set(sid, sigs);
    if (hangFirst.has(sid)) {
      hangFirst.delete(sid);
      return hangForever(signal);
    }
    return json({ data: msgFor(sid).reverse(), cursor: { previous: null, next: null } });
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m) return json({ data: [] });
  m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m && method === "DELETE") {
    const sid = decodeURIComponent(m[1]!);
    deleted.add(sid);
    return json(null, 204);
  }
  if (m) return json({ data: sessionInfo(decodeURIComponent(m[1]!)) });
  return json({ data: [] });
}) as typeof fetch;

let seq = 0;
function emit(sid: string, type: string, data: Record<string, unknown>, offset?: number) {
  handleEvent({
    id: `evt_life_${++seq}`,
    created: 1000 + seq,
    type,
    data: { sessionID: sid, ...data } as V2Event["data"],
    ...(offset !== undefined ? { streamOffset: offset } : {}),
  } as V2Event);
}
function live(sid: string, mid: string) {
  return getState().live.find((a) => a.sessionID === sid && a.id === mid);
}
function textOf(sid: string, mid: string) {
  const a = live(sid, mid);
  const p = a?.content.find((c) => c.type === "text" && c.ordinal === 0);
  return p && p.type === "text" ? p.text : "";
}
function countSince(sid: string, t: number) {
  return (calls.get(sid) ?? []).filter((c) => c.at >= t).length;
}

try {
  if (typeof (globalThis as { AbortController?: unknown }).AbortController === "undefined") {
    throw new Error("AbortController unavailable in test runtime");
  }

  // ---- 1a) hanging request + .ended must not wedge the next safe part -----
  {
    const sid = "ses_life_end";
    const mid = "msg_life_end";
    mids.set(sid, mid);
    snaps.set(sid, { text: "FULL_FIRST" });
    await selectSession(sid);
    await sleep(20);
    hangFirst.add(sid);
    emit(sid, "session.execution.started", { assistantMessageID: mid });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const t0 = Date.now();
    emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "A" });
    const firstIssued = await waitUntil(() => countSince(sid, t0) === 1, 1500);
    check("hang+ended: first safe-mode snapshot issued", firstIssued, `calls=${countSince(sid, t0)}`);
    for (let i = 0; i < 4; i++) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "B" });
      await sleep(100);
    }
    check("hang+ended: still single-flight while hanging", countSince(sid, t0) === 1, `calls=${countSince(sid, t0)}`);
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: "FULL_FIRST" });
    check("hang+ended: .ended supplies full text", textOf(sid, mid) === "FULL_FIRST", textOf(sid, mid));
    snaps.set(sid, { text: "FULL_FIRST" });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 1 });
    const t2 = Date.now();
    emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 1, delta: "SECOND" });
    const refreshed = await waitUntil(() => countSince(sid, t2) >= 1, 1600);
    check(
      "hang+ended: next safe part in same session gets snapshots after end clears the state",
      refreshed,
      `requests=${countSince(sid, t2)}`,
    );
  }

  // ---- 1b) deleting a session clears its snapshot timer/state -------------
  {
    const sid = "ses_life_del";
    const mid = "msg_life_del";
    mids.set(sid, mid);
    snaps.set(sid, { text: "" });
    await selectSession(sid);
    await sleep(20);
    emit(sid, "session.execution.started", { assistantMessageID: mid });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const t0 = Date.now();
    emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "X" });
    const firstIssued = await waitUntil(() => countSince(sid, t0) >= 1, 1500);
    await sleep(80);
    await deleteSession(sid);
    const deletedAt = Date.now();
    await sleep(1600);
    check(
      "delete: no snapshot request fires after the session is deleted",
      firstIssued && countSince(sid, deletedAt) === 0,
      `first=${firstIssued} afterDelete=${countSince(sid, deletedAt)}`,
    );
  }

  // ---- 1c) a hung snapshot is aborted at 10 s and releases the in-flight --
  {
    const sid = "ses_life_timeout";
    const mid = "msg_life_timeout";
    mids.set(sid, mid);
    snaps.set(sid, { text: "LATE" });
    await selectSession(sid);
    await sleep(20);
    hangFirst.add(sid);
    emit(sid, "session.execution.started", { assistantMessageID: mid });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const t0 = Date.now();
    emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "Z" });
    const issued = await waitUntil(() => countSince(sid, t0) === 1, 1500);
    await sleep(10_200);
    const firstCall = (calls.get(sid) ?? []).find((c) => c.at >= t0);
    check(
      "timeout: snapshot request carries an abort signal that aborts after ~10 s",
      !!firstCall?.signal?.aborted,
      `aborted=${firstCall?.signal?.aborted}`,
    );
    const released = await waitUntil(() => countSince(sid, t0) >= 2, 2500);
    check(
      "timeout: in-flight mark released and next snapshot request issued after timeout",
      issued && released && countSince(sid, t0) >= 2,
      `requests=${countSince(sid, t0)}`,
    );
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: "LATE" });
  }

  // ---- 2) safe part without .ended stops after two no-improve snapshots ---
  {
    const sid = "ses_life_fail";
    const mid = "msg_life_fail";
    mids.set(sid, mid);
    snaps.set(sid, { text: "A".repeat(200) });
    await selectSession(sid);
    await sleep(20);
    emit(sid, "session.execution.started", { assistantMessageID: mid });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const t0 = Date.now();
    emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "A" });
    await waitUntil(() => countSince(sid, t0) >= 1, 1500);
    snaps.set(sid, { text: "A".repeat(250) });
    const failAt = Date.now();
    emit(sid, "session.execution.failed", {
      assistantMessageID: mid,
      error: { type: "provider", message: "boom" },
    });
    emit(sid, "session.status", { status: { type: "idle" } });
    const shown = await waitUntil(() => textOf(sid, mid) === "A".repeat(250), 3500);
    check("failure/no-ended: generated snapshot text is shown after run failure", shown, `len=${textOf(sid, mid).length}`);
    const lane = live(sid, mid)?.streams?.["text:0"];
    check(
      "failure/no-ended: live lane remains safe+unended",
      lane?.safe === true && lane?.ended !== true,
      JSON.stringify({ safe: lane?.safe, ended: lane?.ended }),
    );
    await sleep(6000);
    const beforeWait = countSince(sid, failAt);
    await sleep(6000);
    const afterWait = countSince(sid, failAt);
    check(
      "failure/no-ended: refresh stops after two no-improve snapshots once not running (0 requests in next 6 s)",
      afterWait === beforeWait,
      `requestsAfterFail=${afterWait} newDuringWait=${afterWait - beforeWait}`,
    );
  }
} catch (err) {
  fail++;
  console.log("FAIL crashed", err instanceof Error ? (err.stack ?? err.message) : String(err));
}

console.log(`\nstream-snapshot-lifecycle-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
