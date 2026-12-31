#!/usr/bin/env bun
/**
 * Safe-mode live streaming check (review finding 1):
 * when the recorder did not see a part's start (proxy restarted / started
 * mid-answer, or an old proxy that never sends streamOffset), no delta may be
 * appended because its exact position is unknown. The client shows only
 * stored snapshots refreshed about once a second plus the authoritative
 * `.ended` text; every sample must be an exact prefix of the final text and
 * must grow, never duplicate or shrink. Covers repeated identical lines,
 * text, reasoning and tool input, plus the old guessing path being gone.
 */
import {
  getState,
  handleEvent,
  selectSession,
} from "../../src/store";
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
  reasoning?: string;
  toolInput?: string;
  toolStatus?: "streaming" | "running";
}
const snapshots = new Map<string, Snap>();
const liveIDs = new Map<string, string>();
const messageCalls = new Map<string, number[]>();
const inFlight = new Map<string, number>();
const maxInFlight = new Map<string, number>();
let messageDelayMs = 0;
let messageError = false;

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
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function messagesFor(sid: string): MessageInfo[] {
  const snap = snapshots.get(sid);
  const mid = liveIDs.get(sid);
  if (!snap || !mid) return [];
  const content: Record<string, unknown>[] = [];
  if (snap.reasoning !== undefined) content.push({ type: "reasoning", text: snap.reasoning });
  if (snap.toolInput !== undefined) {
    content.push({
      type: "tool",
      id: "call_1",
      name: "shell",
      state: {
        status: snap.toolStatus ?? "streaming",
        input: snap.toolStatus === "running" ? JSON.parse(snap.toolInput || "{}") : snap.toolInput,
      },
      time: { created: 1 },
    });
  }
  if (snap.text !== undefined) content.push({ type: "text", text: snap.text });
  return [
    {
      id: mid,
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "prov" },
      content,
      time: { created: 1 },
    } as unknown as MessageInfo,
  ];
}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, "http://test.local");
  const path = u.pathname;
  if (path === "/api/debug") return json({});
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/session") return json({ data: [...new Set([...snapshots.keys(), ...liveIDs.keys()])].map(sessionInfo), cursor: { previous: null, next: null } });
  if (path === "/api/session/active") return json({ data: {} });
  if (path === "/api/webui/replay") return json({ data: [] });
  let m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m) return json({ data: sessionInfo(decodeURIComponent(m[1]!)) });
  m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    const arr = messageCalls.get(sid) ?? [];
    arr.push(Date.now());
    messageCalls.set(sid, arr);
    inFlight.set(sid, (inFlight.get(sid) ?? 0) + 1);
    maxInFlight.set(sid, Math.max(maxInFlight.get(sid) ?? 0, inFlight.get(sid) ?? 0));
    try {
      if (messageDelayMs > 0) await sleep(messageDelayMs);
      if (messageError) return json({ error: "simulated 503" }, 503);
      return json({ data: messagesFor(sid).reverse(), cursor: { previous: null, next: null } });
    } finally {
      inFlight.set(sid, (inFlight.get(sid) ?? 1) - 1);
    }
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m) return json({ data: [] });
  return json({ data: [] });
}) as typeof fetch;

let seq = 0;
function emit(sid: string, type: string, data: Record<string, unknown>, offset?: number): V2Event {
  const ev = {
    id: `evt_safe_${++seq}`,
    created: 1000 + seq,
    type,
    data: { sessionID: sid, ...data } as V2Event["data"],
    ...(offset !== undefined ? { streamOffset: offset } : {}),
  } as V2Event;
  handleEvent(ev);
  return ev;
}
function live(sid: string, mid: string) {
  return getState().live.find((a) => a.sessionID === sid && a.id === mid);
}
function textOf(sid: string, mid: string, kind: "text" | "reasoning" | "tool" = "text") {
  const a = live(sid, mid);
  if (!a) return "";
  if (kind === "tool") return a.tools.get("call_1")?.inputText ?? "";
  const p = a.content.find((c) => c.type === kind && c.ordinal === 0);
  return p && p.type === kind ? p.text : "";
}
async function initLive(sid: string, mid: string, snap: Snap = {}) {
  snapshots.set(sid, snap);
  liveIDs.set(sid, mid);
  await selectSession(sid);
  await sleep(20);
  emit(sid, "session.execution.started", { assistantMessageID: mid });
  await sleep(15);
}
const sleepSync = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  // Repeated identical lines: content matching cannot distinguish positions.
  const repeatedLine = "REPEAT_SAME_LINE_0123456789\n";
  const fullText = repeatedLine.repeat(24);
  const chunksFor = (s: string, n: number) => {
    const out: string[] = [];
    for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
    return out;
  };
  const textChunks = chunksFor(fullText, 13);
  const textFull = textChunks.join("");
  const snapshotText = (n: number) => textChunks.slice(0, n).join("");

  // ---- 1) Existing live page, proxy-restart offset-less deltas -----------
  {
    const sid = "ses_safe_existing";
    const mid = "msg_safe_existing";
    snapshots.set(sid, { text: "" });
    liveIDs.set(sid, mid);
    await selectSession(sid);
    await sleep(20);
    emit(sid, "session.started", {});
    emit(sid, "session.execution.started", { assistantMessageID: mid });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const offsets: number[] = [];
    let pos = 0;
    for (const c of textChunks) {
      offsets.push(pos);
      pos += c.length;
    }
    // Page saw the first 12 chunks with exact recorder offsets before restart.
    for (let i = 0; i < 12; i++) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: textChunks[i] }, offsets[i]);
    }
    check("safe setup: pre-restart exact prefix", textOf(sid, mid) === snapshotText(12));
    // Proxy restarts; new process missed started and replays/lives deltas 8..20 with NO streamOffset.
    const beforeNoOffset = textOf(sid, mid);
    for (let i = 8; i <= 20; i++) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: textChunks[i] });
    }
    check(
      "offset-less deltas on an existing live page are never appended (no duplicate/suffix guesses)",
      textOf(sid, mid) === beforeNoOffset,
      `len=${textOf(sid, mid).length} expected=${beforeNoOffset.length}`,
    );
    // Stored snapshot refreshed by safe mode; grows to 18 then 24 chunks.
    snapshots.set(sid, { text: snapshotText(18) });
    const t1 = Date.now();
    let grew = false;
    while (Date.now() - t1 < 3500) {
      if (textOf(sid, mid) === snapshotText(18)) {
        grew = true;
        break;
      }
      await sleepSync(50);
    }
    check(
      "existing live page: stored snapshot refresh advances the exact prefix",
      grew && textFull.startsWith(textOf(sid, mid)),
      `len=${textOf(sid, mid).length} expected=${snapshotText(18).length}`,
    );
    // More offset-less deltas arrive while snapshot grows again.
    for (let i = 17; i < 24; i++) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: textChunks[i] });
    }
    snapshots.set(sid, { text: snapshotText(22) });
    const t2 = Date.now();
    while (Date.now() - t2 < 3500 && textOf(sid, mid) !== snapshotText(22)) await sleepSync(50);
    check(
      "existing live page: repeated snapshot refresh keeps exact prefix growing without deltas appended",
      textOf(sid, mid) === snapshotText(22),
      `len=${textOf(sid, mid).length} expected=${snapshotText(22).length}`,
    );
    // `.ended` carries authoritative full text.
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: textFull });
    check("existing live page: ended provides authoritative full text", textOf(sid, mid) === textFull);
  }

  // ---- 2) Fresh page against a proxy that never sends offsets -----------
  {
    const sid = "ses_safe_nooffset";
    const mid = "msg_safe_nooffset";
    await initLive(sid, mid, { text: snapshotText(10) });
    // Old proxy forwards started + replay deltas 0..20, all without streamOffset.
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    for (let i = 0; i <= 20; i++) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: textChunks[i] });
    }
    check(
      "fresh page / no-offset proxy: replay deltas already in snapshot are not appended",
      textOf(sid, mid) === snapshotText(10),
      `len=${textOf(sid, mid).length} expected=${snapshotText(10).length}`,
    );
    // Snapshot grows while offset-less deltas keep flowing.
    snapshots.set(sid, { text: snapshotText(16) });
    const t = Date.now();
    while (Date.now() - t < 3500 && textOf(sid, mid) !== snapshotText(16)) await sleepSync(50);
    check(
      "fresh page / no-offset proxy: snapshot refresh grows the exact prefix; offsets stay unused",
      textOf(sid, mid) === snapshotText(16),
      `len=${textOf(sid, mid).length} expected=${snapshotText(16).length}`,
    );
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: textFull });
    check("fresh page / no-offset proxy: ended full text exact", textOf(sid, mid) === textFull);
  }

  // ---- 3) Text + reasoning + tool input safe snapshots -------------------
  {
    const sid = "ses_safe_lanes";
    const mid = "msg_safe_lanes";
    const fullReasoning = "THINK_".repeat(18);
    const fullTool = JSON.stringify({ command: "echo " + "SAME".repeat(24) });
    snapshots.set(sid, { text: "", reasoning: "", toolInput: "" });
    liveIDs.set(sid, mid);
    await selectSession(sid);
    await sleep(20);
    emit(sid, "session.execution.started", { assistantMessageID: mid });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    emit(sid, "session.reasoning.started", { assistantMessageID: mid, ordinal: 0 });
    emit(sid, "session.tool.input.started", { assistantMessageID: mid, id: "call_1", name: "shell" });
    // Offset-less deltas for all three lanes.
    for (let i = 0; i < fullReasoning.length; i += 9) {
      emit(sid, "session.reasoning.delta", { assistantMessageID: mid, ordinal: 0, delta: fullReasoning.slice(i, i + 9) });
    }
    for (let i = 0; i < fullTool.length; i += 11) {
      emit(sid, "session.tool.input.delta", { assistantMessageID: mid, id: "call_1", delta: fullTool.slice(i, i + 11) });
    }
    check(
      "reasoning/tool offset-less deltas are withheld in safe mode",
      textOf(sid, mid, "reasoning") === "" && textOf(sid, mid, "tool") === "",
      JSON.stringify({ r: textOf(sid, mid, "reasoning").length, u: textOf(sid, mid, "tool").length }),
    );
    snapshots.set(sid, { text: snapshotText(5), reasoning: fullReasoning.slice(0, 45), toolInput: fullTool.slice(0, 60) });
    const t = Date.now();
    while (
      Date.now() - t < 3500 &&
      !(
        textOf(sid, mid, "reasoning") === fullReasoning.slice(0, 45) &&
        textOf(sid, mid, "tool") === fullTool.slice(0, 60) &&
        textOf(sid, mid, "text") === snapshotText(5)
      )
    ) {
      await sleepSync(50);
    }
    check(
      "safe mode refresh grows reasoning, tool input and text snapshots as exact prefixes",
      textOf(sid, mid, "reasoning") === fullReasoning.slice(0, 45) &&
        textOf(sid, mid, "tool") === fullTool.slice(0, 60) &&
        textOf(sid, mid, "text") === snapshotText(5) &&
        fullReasoning.startsWith(textOf(sid, mid, "reasoning")) &&
        fullTool.startsWith(textOf(sid, mid, "tool")),
      JSON.stringify({ r: textOf(sid, mid, "reasoning").length, u: textOf(sid, mid, "tool").length, t: textOf(sid, mid, "text").length }),
    );
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: textFull });
    emit(sid, "session.reasoning.ended", { assistantMessageID: mid, ordinal: 0, text: fullReasoning });
    emit(sid, "session.tool.input.ended", { assistantMessageID: mid, id: "call_1", text: fullTool });
    check(
      "ended freezes all three lanes at authoritative full text",
      textOf(sid, mid, "text") === textFull &&
        textOf(sid, mid, "reasoning") === fullReasoning &&
        textOf(sid, mid, "tool") === fullTool,
    );
  }

  // ---- 4) Safe-mode snapshot request rate + no overlap -------------------
  {
    const sid = "ses_safe_rate";
    const mid = "msg_safe_rate";
    await initLive(sid, mid, { text: snapshotText(4) });
    messageDelayMs = 180;
    messageError = false;
    messageCalls.set(sid, []);
    inFlight.set(sid, 0);
    maxInFlight.set(sid, 0);
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const start = Date.now();
    // Continuous offset-less deltas for ~3.2s with an unchanged snapshot.
    while (Date.now() - start < 3200) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "Z" });
      await sleepSync(25);
    }
    const calls = (messageCalls.get(sid) ?? []).filter((t) => t >= start).length;
    await sleepSync(250);
    check(
      "safe-mode refresh: at most one snapshot request in flight per session",
      (maxInFlight.get(sid) ?? 0) <= 1,
      `maxConcurrent=${maxInFlight.get(sid)}`,
    );
    check(
      "safe-mode refresh: about once a second even with continuous deltas (<=3 requests in ~3s)",
      calls <= 3 && calls >= 1,
      `${calls} requests in 3.2s`,
    );
    messageDelayMs = 0;
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: textFull });
  }

  // ---- 5) Failed snapshot in safe mode still recovers at ended ----------
  {
    const sid = "ses_safe_fail";
    const mid = "msg_safe_fail";
    await initLive(sid, mid, { text: snapshotText(3) });
    messageError = true;
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    for (let i = 0; i < 8; i++) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: textChunks[i] });
    }
    await sleepSync(1200);
    check(
      "failed snapshot refresh keeps the prior exact prefix (no shrink/corruption)",
      textOf(sid, mid) === snapshotText(3),
      `len=${textOf(sid, mid).length}`,
    );
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: textFull });
    check("ended recovers full text when snapshots fail", textOf(sid, mid) === textFull);
    messageError = false;
  }

  // ---- 6) Existing stream must still use exact offsets normally ----------
  {
    const sid = "ses_safe_offsets_ok";
    const mid = "msg_safe_offsets_ok";
    await initLive(sid, mid, { text: "" });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const ts = chunksFor("normal exact offset stream ".repeat(5), 4);
    let pos = 0;
    for (const c of ts) {
      emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: c }, pos);
      pos += c.length;
    }
    check("normal offset stream still assembles exact text", textOf(sid, mid) === ts.join(""));
  }
} catch (err) {
  fail++;
  console.log("FAIL crashed", err instanceof Error ? (err.stack ?? err.message) : String(err));
}

console.log(`\nstream-safe-mode-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
