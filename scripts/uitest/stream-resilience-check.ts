#!/usr/bin/env bun
/**
 * Stream combination resilience check (review finding 2), driven through the
 * real store reducer with stubbed /api and localStorage:
 *  - 400, 401 and 2000-event streams with a 400-event truncated replay
 *  - snapshot ahead of/behind the replay ring, fresh views (empty localStorage)
 *  - gap recognised, filled from the next stored snapshot, new deltas append
 *    immediately, contained deltas skipped only by exact offset+bytes, never
 *    doubled, with every intermediate live text an exact prefix of the final
 *  - reasoning, text and tool-input lanes; session switch and two panes;
 *    a simulated 30 s network gap; no-offset legacy fallback never drops new
 *    text
 */
import {
  addSplitPane,
  getState,
  handleEvent,
  loadMessages,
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
async function waitFor(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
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

// ---- engine snapshot / API stub ------------------------------------------
interface PartSnapshot {
  text?: string;
  reasoning?: string;
  toolInput?: string;
}
const snapshots = new Map<string, PartSnapshot>();
const assistantIDs = new Map<string, string>();
const replyEvents = new Map<string, V2Event[]>();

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
function messageFor(sid: string): MessageInfo[] {
  const snap = snapshots.get(sid);
  const mid = assistantIDs.get(sid);
  if (!snap || !mid) return [];
  const content: Record<string, unknown>[] = [];
  if (snap.reasoning) content.push({ type: "reasoning", text: snap.reasoning });
  if (snap.toolInput !== undefined) {
    content.push({
      type: "tool",
      id: "call_1",
      name: "bash",
      state: { status: "streaming", input: snap.toolInput },
      time: { created: 1 },
    });
  }
  if (snap.text) content.push({ type: "text", text: snap.text });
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
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}
globalThis.fetch = (async (url: string | URL) => {
  const u = new URL(typeof url === "string" ? url : url.toString(), "http://test.local");
  const path = u.pathname;
  if (path === "/api/debug") return json({});
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/session") return json({ data: [...snapshots.keys()].map(sessionInfo), cursor: { previous: null, next: null } });
  if (path === "/api/session/active") return json({ data: {} });
  if (path === "/api/webui/replay") {
    const sid = u.searchParams.get("sessionID") ?? "";
    return json({ data: replyEvents.get(sid) ?? [] });
  }
  let m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m) return json({ data: sessionInfo(decodeURIComponent(m[1]!)) });
  m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    return json({ data: messageFor(sid).reverse(), cursor: { previous: null, next: null } });
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m) return json({ data: [] });
  return json({ data: [] });
}) as typeof fetch;

// ---- event helpers --------------------------------------------------------
let seq = 0;
function emit(
  sid: string,
  type: string,
  data: Record<string, unknown>,
  opts: { id?: string; offset?: number } = {},
): V2Event {
  const ev = {
    id: opts.id ?? `evt_resil_${++seq}`,
    created: 1000 + seq,
    type,
    data: { sessionID: sid, ...data } as V2Event["data"],
    ...(opts.offset !== undefined ? { streamOffset: opts.offset } : {}),
  } as V2Event;
  handleEvent(ev);
  return ev;
}
function liveEntry(sid: string, mid: string) {
  return getState().live.find((m) => m.sessionID === sid && m.id === mid);
}
function livePartText(sid: string, mid: string, type: "text" | "reasoning" | "tool"): string {
  const entry = liveEntry(sid, mid);
  if (!entry) return "";
  if (type === "tool") return entry.tools.get("call_1")?.inputText ?? "";
  const part = entry.content.find((p) => p.type === type && p.ordinal === 0);
  return part && part.type === type ? part.text : "";
}

const prefixFailures: string[] = [];
function assertPrefix(sid: string, mid: string, type: "text" | "reasoning" | "tool", full: string, step: string) {
  const got = livePartText(sid, mid, type);
  if (!full.startsWith(got)) prefixFailures.push(`${step}: not a prefix (len=${got.length}/${full.length})`);
}

function chunksFor(count: number, seedBase = 0): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const n = 1 + ((i + seedBase) % 5);
    const start = (i * 3) % 16;
    out.push(`x${"11110000abcdefgh".slice(start, start + n)}${i}:`);
  }
  return out;
}
function offsetsOf(chunks: string[]): number[] {
  const out: number[] = [];
  let pos = 0;
  for (const c of chunks) {
    out.push(pos);
    pos += c.length;
  }
  return out;
}

async function setupSession(sid: string, mid: string, snap: PartSnapshot = {}) {
  snapshots.set(sid, snap);
  assistantIDs.set(sid, mid);
  await selectSession(sid);
  await sleep(15);
}

function emitDeltas(
  sid: string,
  mid: string,
  kind: "text" | "reasoning" | "tool",
  chunks: string[],
  indices: number[],
  offsets: number[],
  full: string,
  idPrefix: string,
  stepLabel: string,
): void {
  const type = kind === "tool" ? "session.tool.input.delta" : `session.${kind}.delta`;
  for (const i of indices) {
    const data =
      kind === "tool"
        ? { assistantMessageID: mid, id: "call_1", delta: chunks[i] }
        : { assistantMessageID: mid, ordinal: 0, delta: chunks[i] };
    emit(sid, type, data, { id: `${idPrefix}_${i}`, offset: offsets[i] });
    assertPrefix(sid, mid, kind, full, `${stepLabel} event ${i}`);
  }
}

try {
  // 1) 400 events: full ring from offset 0, then late snapshot, then live.
  {
    const sid = "ses_resil_400";
    const mid = "msg_resil_400";
    const chunks = chunksFor(400);
    const offsets = offsetsOf(chunks);
    const full = chunks.join("");
    await setupSession(sid, mid, {});
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    emitDeltas(sid, mid, "text", chunks, chunks.map((_, i) => i), offsets, full, "evt400", "400");
    check("400 events: contiguous deltas equal exact final with no snapshot", livePartText(sid, mid, "text") === full);
    snapshots.set(sid, { text: full });
    await loadMessages(sid);
    await sleep(15);
    check("400 events: equal snapshot merge does not double text", livePartText(sid, mid, "text") === full);
    const more = chunksFor(5, 7);
    emitDeltas(sid, mid, "text", more, more.map((_, i) => i), offsetsOf(more).map((o) => o + full.length), full + more.join(""), "evt400_new", "400-new");
    check("400 events: new live deltas append immediately after snapshot", livePartText(sid, mid, "text") === full + more.join(""));
  }

  // 2) 401 events, truncated replay starts mid-stream; snapshot at event 350.
  {
    const sid = "ses_resil_401";
    const mid = "msg_resil_401";
    const chunks = chunksFor(401);
    const offsets = offsetsOf(chunks);
    const full = chunks.join("");
    snapshots.set(sid, { text: chunks.slice(0, 351).join("") });
    assistantIDs.set(sid, mid);
    await selectSession(sid);
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const replay = chunks.map((_, i) => i).slice(1); // events 1..400
    emitDeltas(sid, mid, "text", chunks, replay, offsets, full, "evt401", "401-replay");
    const settled = await waitFor(() => livePartText(sid, mid, "text") === full, 250);
    check("401 events: truncated replay + stored snapshot reconstruct exact prefix", settled, `live=${livePartText(sid, mid, "text").length}/${full.length}`);
    const more = chunksFor(8, 13);
    const moreOffsets = offsetsOf(more).map((o) => o + full.length);
    emitDeltas(sid, mid, "text", more, more.map((_, i) => i), moreOffsets, full + more.join(""), "evt401_new", "401-new");
    check("401 events: new text after snapshot + replay appears immediately", livePartText(sid, mid, "text") === full + more.join(""));
  }

  // 3) 2000 events, last 400 replayed; snapshot at 1900 and at 2000.
  for (const snapshotAt of [1900, 2000]) {
    const sid = `ses_resil_2000_${snapshotAt}`;
    const mid = `msg_resil_2000_${snapshotAt}`;
    const chunks = chunksFor(2000);
    const offsets = offsetsOf(chunks);
    const full = chunks.join("");
    snapshots.set(sid, { text: chunks.slice(0, snapshotAt).join("") });
    assistantIDs.set(sid, mid);
    await selectSession(sid);
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    const replay = Array.from({ length: 400 }, (_, i) => 1600 + i);
    emitDeltas(sid, mid, "text", chunks, replay, offsets, full, `evt2k_${snapshotAt}`, `2000@${snapshotAt}-replay`);
    const expectedBeforeNew = full; // snapshot + replay cover 0..1999 for both positions
    const settled = await waitFor(() => livePartText(sid, mid, "text") === expectedBeforeNew, 250);
    check(
      `2000 events (snapshot at ${snapshotAt}): 400-event replay combines with stored snapshot exactly once`,
      settled,
      `live=${livePartText(sid, mid, "text").length}/${expectedBeforeNew.length}`,
    );
    if (snapshotAt === 1900) {
      snapshots.set(sid, { text: full });
      await loadMessages(sid);
      await sleep(10);
      check("2000 events (snapshot at 1900): late newer snapshot extends without doubling", livePartText(sid, mid, "text") === full);
    }
    const more = chunksFor(12, 17);
    const moreOffsets = offsetsOf(more).map((o) => o + full.length);
    emitDeltas(sid, mid, "text", more, more.map((_, i) => i), moreOffsets, full + more.join(""), `evt2k_${snapshotAt}_new`, "2000-new");
    check(`2000 events (snapshot at ${snapshotAt}): new deltas append immediately`, livePartText(sid, mid, "text") === full + more.join(""));
  }

  // 4) Reasoning + tool input + text lanes interleaved.
  {
    const sid = "ses_resil_lanes";
    const mid = "msg_resil_lanes";
    const textChunks = chunksFor(80, 1);
    const reasonChunks = chunksFor(80, 5);
    const toolChunks = chunksFor(80, 9);
    const tOff = offsetsOf(textChunks);
    const rOff = offsetsOf(reasonChunks);
    const uOff = offsetsOf(toolChunks);
    const fText = textChunks.join("");
    const fReason = reasonChunks.join("");
    const fTool = toolChunks.join("");
    snapshots.set(sid, {
      text: textChunks.slice(0, 50).join(""),
      reasoning: reasonChunks.slice(0, 55).join(""),
      toolInput: toolChunks.slice(0, 45).join(""),
    });
    assistantIDs.set(sid, mid);
    await selectSession(sid);
    emit(sid, "session.reasoning.started", { assistantMessageID: mid, ordinal: 0 });
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    emit(sid, "session.tool.input.started", { assistantMessageID: mid, id: "call_1", name: "bash" });
    const idx = Array.from({ length: 70 }, (_, i) => 10 + i);
    for (let k = 0; k < 70; k++) {
      emitDeltas(sid, mid, "reasoning", reasonChunks, [idx[k]!], rOff, fReason, "evt_lane_r", "lanes");
      emitDeltas(sid, mid, "text", textChunks, [idx[k]!], tOff, fText, "evt_lane_t", "lanes");
      emitDeltas(sid, mid, "tool", toolChunks, [idx[k]!], uOff, fTool, "evt_lane_u", "lanes");
    }
    const ok = await waitFor(
      () =>
        livePartText(sid, mid, "reasoning") === fReason &&
        livePartText(sid, mid, "text") === fText &&
        livePartText(sid, mid, "tool") === fTool,
      300,
    );
    check("reasoning/text/tool-input lanes: truncated replay + snapshots exact, no mixup", ok, JSON.stringify({
      r: livePartText(sid, mid, "reasoning").length,
      t: livePartText(sid, mid, "text").length,
      u: livePartText(sid, mid, "tool").length,
    }));
    emit(sid, "session.reasoning.ended", { assistantMessageID: mid, ordinal: 0, text: fReason });
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: fText });
    emit(sid, "session.tool.input.ended", { assistantMessageID: mid, id: "call_1", text: fTool });
    emit(sid, "session.text.delta", { assistantMessageID: mid, ordinal: 0, delta: "STRAY" }, { id: "evt_lane_stray", offset: fText.length });
    check("ended lanes stay authoritative and ignore stray deltas", livePartText(sid, mid, "text") === fText);
  }

  // 5) Session switch + two panes continue independent exact streams.
  {
    const sidA = "ses_resil_pane_a";
    const midA = "msg_resil_pane_a";
    const sidB = "ses_resil_pane_b";
    const midB = "msg_resil_pane_b";
    const chunksA = chunksFor(60, 2);
    const chunksB = chunksFor(60, 6);
    const offA = offsetsOf(chunksA);
    const offB = offsetsOf(chunksB);
    const fullA = chunksA.join("");
    const fullB = chunksB.join("");
    await setupSession(sidA, midA, { text: "" });
    await setupSession(sidB, midB, { text: "" });
    await selectSession(sidA);
    await addSplitPane(sidB);
    emit(sidA, "session.text.started", { assistantMessageID: midA, ordinal: 0 });
    emit(sidB, "session.text.started", { assistantMessageID: midB, ordinal: 0 });
    for (let i = 0; i < 60; i++) {
      emitDeltas(sidA, midA, "text", chunksA, [i], offA, fullA, "evt_pane_a", "paneA");
      emitDeltas(sidB, midB, "text", chunksB, [i], offB, fullB, "evt_pane_b", "paneB");
    }
    check("two panes: both sessions stream exact final text", livePartText(sidA, midA, "text") === fullA && livePartText(sidB, midB, "text") === fullB);
    await selectSession(sidB);
    await selectSession(sidA);
    emitDeltas(sidA, midA, "text", chunksA, [0, 10, 59], offA, fullA, "evt_pane_a", "paneA-replay");
    check("session switch: replayed overlap is skipped exactly", livePartText(sidA, midA, "text") === fullA);
    const moreA = chunksFor(6, 11);
    emitDeltas(sidA, midA, "text", moreA, moreA.map((_, i) => i), offsetsOf(moreA).map((o) => o + fullA.length), fullA + moreA.join(""), "evt_pane_a_new", "paneA-new");
    check("two panes/session switch: new text appends after switch", livePartText(sidA, midA, "text") === fullA + moreA.join(""));
  }

  // 6) 30 s network gap: 600 events happen off-screen; ring has newest 400.
  {
    const sid = "ses_resil_gap";
    const mid = "msg_resil_gap";
    const chunks = chunksFor(700);
    const offsets = offsetsOf(chunks);
    const full = chunks.join("");
    snapshots.set(sid, { text: "" });
    assistantIDs.set(sid, mid);
    await selectSession(sid);
    emit(sid, "session.text.started", { assistantMessageID: mid, ordinal: 0 });
    emitDeltas(sid, mid, "text", chunks, Array.from({ length: 100 }, (_, i) => i), offsets, full, "evt_gap_live", "gap-live");
    const beforeGap = chunks.slice(0, 100).join("");
    check("network gap setup: live prefix before disconnect", livePartText(sid, mid, "text") === beforeGap);
    snapshots.set(sid, { text: full });
    const replay = Array.from({ length: 400 }, (_, i) => 300 + i);
    const t0 = Date.now();
    emitDeltas(sid, mid, "text", chunks, replay, offsets, full, "evt_gap_replay", "gap-replay");
    const caughtUp = await waitFor(() => livePartText(sid, mid, "text") === full, 290);
    const elapsed = Date.now() - t0;
    check("30 s gap: reconnect replay + stored snapshot catches up under 300 ms", caughtUp && elapsed < 300, `elapsed=${elapsed}ms live=${livePartText(sid, mid, "text").length}/${full.length}`);
    const more = chunksFor(10, 19);
    emitDeltas(sid, mid, "text", more, more.map((_, i) => i), offsetsOf(more).map((o) => o + full.length), full + more.join(""), "evt_gap_new", "gap-new");
    check("30 s gap: new text after catch-up appends immediately", livePartText(sid, mid, "text") === full + more.join(""));
  }

  // 7) No-offset legacy proxy: offset-less replay/live deltas are never
  //    appended (safe mode); ended supplies the authoritative full text.
  {
    const sid = "ses_resil_legacy";
    const mid = "msg_resil_legacy";
    const chunks = chunksFor(140);
    const prefix = chunks.slice(0, 40).join("");
    ls.set(
      `webui.live.${sid}`,
      JSON.stringify([
        {
          id: mid,
          sessionID: sid,
          agent: "build",
          model: { id: "m", providerID: "prov" },
          started: Date.now() - 2000,
          content: [{ type: "text", ordinal: 0, text: prefix }],
          text: prefix,
          reasoning: "",
          tools: [],
        },
      ]),
    );
    snapshots.set(sid, {});
    assistantIDs.set(sid, mid);
    await selectSession(sid);
    await sleep(10);
    for (let i = 100; i < 120; i++) {
      handleEvent({
        id: `evt_legacy_${i}`,
        created: 2000 + i,
        type: "session.text.delta",
        data: { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! },
      } as V2Event);
    }
    const afterReplay = livePartText(sid, mid, "text");
    for (let i = 120; i < 130; i++) {
      handleEvent({
        id: `evt_legacy_${i}`,
        created: 2000 + i,
        type: "session.text.delta",
        data: { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! },
      } as V2Event);
    }
    const afterNew = livePartText(sid, mid, "text");
    check(
      "legacy no-offset: offset-less deltas are not appended/guessed (safe mode keeps snapshot)",
      afterReplay === prefix && afterNew === prefix,
      `afterReplay=${afterReplay.length} afterNew=${afterNew.length} prefix=${prefix.length}`,
    );
    const full = chunks.join("");
    emit(sid, "session.text.ended", { assistantMessageID: mid, ordinal: 0, text: full });
    check("legacy no-offset: ended supplies the exact full text", livePartText(sid, mid, "text") === full);
  }

  check("every intermediate live text stayed an exact prefix of its final text", prefixFailures.length === 0, prefixFailures.slice(0, 3).join(" | "));
} catch (err) {
  fail++;
  console.log("FAIL crashed", err instanceof Error ? (err.stack ?? err.message) : String(err));
}

console.log(`\nstream-resilience-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
