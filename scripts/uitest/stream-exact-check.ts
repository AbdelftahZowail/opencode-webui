#!/usr/bin/env bun
/**
 * Exact streaming-text regression (review point 11), driven through the real
 * store reducer with a stubbed /api layer + localStorage:
 *  - random splits of texts with repeated chars, code fences and tables must
 *    never corrupt or drop characters (the old suffix-overlap guess turned
 *    "hel"+"lo" into "helo" and "1"+"1" into "1")
 *  - replaying already-applied event ids — including after seenEventIDs is
 *    cleared by a session switch — is skipped exactly, while unseen events
 *    append
 *  - a live part seeded from an old-format stored snapshot (no metadata)
 *    skips the replayed prefix by per-part position, never by text guessing
 *  - a reload snapshot carrying per-lane event ids restores provenance and
 *    skips overlapping replay while appending what was missed
 *  - tool input deltas and reasoning use the same exact tracking; `.ended`
 *    payloads are authoritative and freeze the lane
 */
import {
  getState,
  handleEvent,
  loadMessages,
  selectSession,
} from "../../src/store";
import type { MessageInfo, SessionInfo } from "../../src/api/types";
import type { V2Event } from "../../src/api/events";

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

// ---- stubbed /api ---------------------------------------------------------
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
const messagesBySid = new Map<string, MessageInfo[]>();
function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}
globalThis.fetch = (async (url: string | URL) => {
  const u = new URL(typeof url === "string" ? url : url.toString(), "http://test.local");
  const path = u.pathname;
  if (path === "/api/debug") return json({});
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/session") return json({ data: [...messagesBySid.keys()].map(sessionInfo), cursor: { previous: null, next: null } });
  if (path === "/api/session/active") return json({ data: {} });
  if (path === "/api/webui/replay") return json({ data: [] });
  let m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m) return json({ data: sessionInfo(decodeURIComponent(m[1]!)) });
  m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m) {
    const sid = decodeURIComponent(m[1]!);
    const list = messagesBySid.get(sid) ?? [];
    return json({ data: [...list].reverse(), cursor: { previous: null, next: null } });
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m) return json({ data: [] });
  return json({ data: [] });
}) as typeof fetch;

// ---- event helpers --------------------------------------------------------
let seq = 0;
function ev(type: string, data: Record<string, unknown>, id?: string, streamOffset?: number): V2Event {
  return {
    id: id ?? `evt_exact_${++seq}`,
    created: 1000 + seq,
    type,
    data: { sessionID: data.sessionID, ...data } as V2Event["data"],
    ...(streamOffset !== undefined ? { streamOffset } : {}),
  };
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
function liveEntry(sid: string, mid: string) {
  return getState().live.find((m) => m.sessionID === sid && m.id === mid);
}
function livePartText(sid: string, mid: string, type: "text" | "reasoning" = "text") {
  const entry = liveEntry(sid, mid);
  const part = entry?.content.find((p) => p.type === type && p.ordinal === 0);
  return part && part.type === type ? part.text : "";
}
function liveTool(sid: string, mid: string, toolID: string) {
  return liveEntry(sid, mid)?.tools.get(toolID);
}
function seededRandom(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function splitRandom(text: string, seed: number, maxLen = 7): string[] {
  const rnd = seededRandom(seed);
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const n = 1 + Math.floor(rnd() * maxLen);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}

const SAMPLE_TEXT = [
  "hello hello hel lo lo 1111111111 0000 aaaa bbbb abab ababab ",
  "Repeated single chars: aaaaaaaaaa and digits 11111 == 1.",
  "",
  "```ts",
  "const stableTranscript = 111111; // hello hello 0000",
  "const fence = '```';",
  "```",
  "",
  "| Check | Value | Value |",
  "| --- | ---: | ---: |",
  "| Stability | yes | 111111 |",
  "| Repeat | aa | aa |",
  "",
  "```mermaid",
  "graph TD",
  "  A[Start] --> B[Stable]",
  "```",
  "",
  "TRAILING_START hel lo 1111 aaaa TRAILING_END",
].join("\n");
const SAMPLE_REASONING = [
  "Inspecting 1111111 hel lo helo hello ",
  "```\ncode 1111\n```\n| a | b |\n| - | - |\n| 1 | 11 |\n",
  "aaaa bbbb abab ".repeat(6),
].join("\n");
const SAMPLE_TOOL_INPUT = JSON.stringify({
  command: "echo 111111 hello hello '```'",
  note: "aaaa bbbb abab abab | a | b | 111",
  nested: { x: "11111", y: "hello hello" },
});

async function setupSession(sid: string) {
  messagesBySid.set(sid, []);
  await selectSession(sid);
  await sleep(10);
}

try {
  // =========================================================================
  // 1) Random splits: text with repeated chars, fences and tables
  // =========================================================================
  {
    const sid = "ses_exact_text";
    const mid = "msg_asst_text";
    await setupSession(sid);
    handleEvent(ev("session.text.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 }));
    const chunks = splitRandom(SAMPLE_TEXT, 101);
    let expected = "";
    let firstBad = "";
    for (const chunk of chunks) {
      const offset = expected.length;
      expected += chunk;
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunk }, undefined, offset));
      const got = livePartText(sid, mid);
      if (got !== expected && !firstBad) firstBad = `after ${expected.length} chars got ${got.length}: ${JSON.stringify(got.slice(Math.max(0, expected.length - 20)))}`;
    }
    check("point 11: random splits of repeated chars/fences/tables equal exact text at every delta",
      firstBad === "" && livePartText(sid, mid) === SAMPLE_TEXT,
      firstBad || JSON.stringify(livePartText(sid, mid).slice(0, 120)));
    handleEvent(ev("session.text.ended", { sessionID: sid, assistantMessageID: mid, ordinal: 0, text: SAMPLE_TEXT }));
    check("point 11: ended payload keeps exact text", livePartText(sid, mid) === SAMPLE_TEXT);
  }

  // =========================================================================
  // 2) Reasoning with repeated chars and fences
  // =========================================================================
  {
    const sid = "ses_exact_reason";
    const mid = "msg_asst_reason";
    await setupSession(sid);
    handleEvent(ev("session.reasoning.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 }));
    const chunks = splitRandom(SAMPLE_REASONING, 202, 5);
    let expected = "";
    let firstBad = "";
    for (const chunk of chunks) {
      const offset = expected.length;
      expected += chunk;
      handleEvent(ev("session.reasoning.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunk }, undefined, offset));
      const got = livePartText(sid, mid, "reasoning");
      if (got !== expected && !firstBad) firstBad = `after ${expected.length} got ${got.length}`;
    }
    check("point 11: reasoning random splits equal exact text at every delta",
      firstBad === "" && livePartText(sid, mid, "reasoning") === SAMPLE_REASONING, firstBad);
    handleEvent(ev("session.reasoning.ended", { sessionID: sid, assistantMessageID: mid, ordinal: 0, text: SAMPLE_REASONING }));
    check("point 11: reasoning ended keeps exact text", livePartText(sid, mid, "reasoning") === SAMPLE_REASONING);
  }

  // =========================================================================
  // 3) Tool input deltas: exact split text, ended authoritative, replay skipped
  // =========================================================================
  {
    const sid = "ses_exact_tool";
    const mid = "msg_asst_tool";
    const toolID = "call_exact_1";
    await setupSession(sid);
    handleEvent(ev("session.tool.input.started", { sessionID: sid, assistantMessageID: mid, id: toolID, name: "bash" }));
    const chunks = splitRandom(SAMPLE_TOOL_INPUT, 303, 4);
    const events: V2Event[] = [];
    let expected = "";
    let firstBad = "";
    for (const chunk of chunks) {
      const offset = expected.length;
      expected += chunk;
      const e = ev("session.tool.input.delta", { sessionID: sid, assistantMessageID: mid, id: toolID, delta: chunk }, undefined, offset);
      events.push(e);
      handleEvent(e);
      const got = liveTool(sid, mid, toolID)?.inputText ?? "";
      if (got !== expected && !firstBad) firstBad = `after ${expected.length} got ${got.length}`;
    }
    check("point 11: tool input random splits equal exact JSON at every delta",
      firstBad === "" && (liveTool(sid, mid, toolID)?.inputText ?? "") === SAMPLE_TOOL_INPUT, firstBad);
    handleEvent(ev("session.tool.input.ended", { sessionID: sid, assistantMessageID: mid, id: toolID, text: SAMPLE_TOOL_INPUT }));
    const ended = liveTool(sid, mid, toolID);
    check("point 11: tool input ended parses exact JSON",
      ended?.inputText === SAMPLE_TOOL_INPUT && JSON.stringify(ended?.input) === JSON.stringify(JSON.parse(SAMPLE_TOOL_INPUT)));

    // Clear seenEventIDs via a session switch, then replay every delta id:
    // the ended lane must ignore all of them and stay byte-identical.
    await setupSession("ses_exact_tool_other");
    await selectSession(sid);
    for (const e of events) handleEvent(e);
    handleEvent(ev("session.tool.input.delta", { sessionID: sid, assistantMessageID: mid, id: toolID, delta: "GARBAGE" }));
    check("point 11: replay after seenEventIDs clear + post-ended delta never alters ended tool input",
      liveTool(sid, mid, toolID)?.inputText === SAMPLE_TOOL_INPUT &&
        JSON.stringify(liveTool(sid, mid, toolID)?.input) === JSON.stringify(JSON.parse(SAMPLE_TOOL_INPUT)),
      JSON.stringify(liveTool(sid, mid, toolID)?.inputText));
  }

  // =========================================================================
  // 4) Replay overlapping the live stream (same ids) after seenEventIDs clear
  // =========================================================================
  {
    const sid = "ses_exact_replay";
    const mid = "msg_asst_replay";
    await setupSession(sid);
    handleEvent(ev("session.text.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 }));
    const chunks = splitRandom(SAMPLE_TEXT, 404, 6);
    const offsets = offsetsOf(chunks);
    const events: V2Event[] = chunks.map((delta, i) =>
      ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta }, undefined, offsets[i]),
    );
    const cut = Math.floor(events.length * 0.45);
    for (let i = 0; i < cut; i++) handleEvent(events[i]!);
    const expectedAtCut = chunks.slice(0, cut).join("");
    check("point 11: live prefix exact before replay overlap", livePartText(sid, mid) === expectedAtCut);

    // Session switch clears seenEventIDs; switching back replays a suffix of
    // already-applied events with identical ids, then sends the remaining ones.
    await setupSession("ses_exact_replay_other");
    await selectSession(sid);
    const overlapStart = Math.max(0, cut - 12);
    for (let i = overlapStart; i < cut; i++) handleEvent(events[i]!);
    check("point 11: overlapping replay of already-applied ids is skipped exactly",
      livePartText(sid, mid) === expectedAtCut,
      `got ${livePartText(sid, mid).length} want ${expectedAtCut.length}`);
    for (let i = cut; i < events.length; i++) handleEvent(events[i]!);
    check("point 11: text after overlapping replay + new deltas equals exact final text",
      livePartText(sid, mid) === SAMPLE_TEXT,
      `got ${livePartText(sid, mid).length} want ${SAMPLE_TEXT.length}`);
  }

  // =========================================================================
  // 5) Old-format stored snapshot (no metadata) + replay from the start:
  //    per-part position skips the seeded prefix, never guesses text.
  // =========================================================================
  {
    const sid = "ses_exact_old_snapshot";
    const mid = "msg_asst_old_snap";
    const chunks = splitRandom(SAMPLE_TEXT, 505, 5);
    const fullEvents: { delta: string; id: string; offset: number }[] = [];
    let full = "";
    let offset = 0;
    for (const delta of chunks) {
      const id = `evt_oldsnap_${seq++}`;
      fullEvents.push({ delta, id, offset });
      offset += delta.length;
      full += delta;
    }
    // Seed a prefix ending in the middle of a chunk (arbitrary stored length).
    const prefixLen = 37;
    const prefix = full.slice(0, prefixLen);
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
    messagesBySid.set(sid, []);
    await selectSession(sid);
    await sleep(20);
    check("old snapshot restored with seeded prefix", livePartText(sid, mid) === prefix, JSON.stringify(livePartText(sid, mid)));
    handleEvent(ev("session.text.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 }));
    for (const e of fullEvents) {
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: e.delta }, e.id, e.offset));
    }
    check("point 11: old snapshot + full replay from start skips seeded prefix by position, exact final",
      livePartText(sid, mid) === full,
      `got ${livePartText(sid, mid).length} want ${full.length} tail=${JSON.stringify(livePartText(sid, mid).slice(-40))}`);
  }

  // =========================================================================
  // 6) Reload mid-stream: persisted tracking metadata restores exact ids,
  //    overlapping replay is skipped, post-snapshot deltas append
  // =========================================================================
  {
    const sidA = "ses_exact_reload_a";
    const mid = "msg_asst_reload";
    await setupSession(sidA);
    handleEvent(ev("session.text.started", { sessionID: sidA, assistantMessageID: mid, ordinal: 0 }));
    const chunks = splitRandom(SAMPLE_TEXT, 606, 4);
    const offsets = offsetsOf(chunks);
    const evIds = chunks.map(() => `evt_reload_${seq++}`);
    const cut = Math.floor(chunks.length * 0.4);
    for (let i = 0; i < cut; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sidA, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    const savedText = chunks.slice(0, cut).join("");
    check("reload setup: live prefix before persist", livePartText(sidA, mid) === savedText);
    // Persistence is throttled ~500ms; wait for the snapshot carrying lanes.
    await sleep(700);
    const raw = ls.get(`webui.live.${sidA}`);
    let parsed: Array<Record<string, unknown>> = [];
    try {
      parsed = JSON.parse(raw ?? "[]") as Array<Record<string, unknown>>;
    } catch {
      parsed = [];
    }
    const first = parsed[0];
    const streams = first && typeof first.streams === "object" && first.streams ? (first.streams as Record<string, { seen?: string[] }>) : null;
    check("reload snapshot carries per-lane event ids", !!streams && (streams["text:0"]?.seen?.length ?? 0) === cut,
      JSON.stringify(streams?.["text:0"]?.seen?.length));

    // Simulate reload: copy the snapshot to a fresh session id (same assistant)
    // and restore from localStorage, then replay ALL events from the stream
    // start (overlap = already seen ids; tail = missed deltas).
    const sidB = "ses_exact_reload_b";
    if (first) first.sessionID = sidB;
    ls.set(`webui.live.${sidB}`, JSON.stringify(parsed));
    messagesBySid.set(sidB, []);
    await selectSession(sidB);
    await sleep(20);
    check("reload restore starts from snapshot text", livePartText(sidB, mid) === savedText, JSON.stringify(livePartText(sidB, mid).slice(0, 60)));
    for (let i = 0; i < chunks.length; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sidB, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    check("point 11: reload mid-stream + replay overlap + missed deltas equals exact final text",
      livePartText(sidB, mid) === SAMPLE_TEXT,
      `got ${livePartText(sidB, mid).length} want ${SAMPLE_TEXT.length} tail=${JSON.stringify(livePartText(sidB, mid).slice(-40))}`);
  }

  // =========================================================================
  // 7) Session switch and back mid-stream keeps exact text
  // =========================================================================
  {
    const sid = "ses_exact_switch";
    const mid = "msg_asst_switch";
    await setupSession(sid);
    handleEvent(ev("session.text.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 }));
    const chunks = splitRandom(SAMPLE_TEXT, 707, 6);
    const offsets = offsetsOf(chunks);
    const evIds = chunks.map(() => `evt_switch_${seq++}`);
    const cut = Math.floor(chunks.length * 0.35);
    for (let i = 0; i < cut; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    const prefix = chunks.slice(0, cut).join("");
    await setupSession("ses_exact_switch_other");
    await selectSession(sid);
    await sleep(10);
    check("point 11: live projection survives session switch and back",
      livePartText(sid, mid) === prefix, `got ${livePartText(sid, mid).length} want ${prefix.length}`);
    for (let i = 0; i < cut; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    for (let i = cut; i < chunks.length; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    check("point 11: session switch mid-stream + replayed overlap + rest equals exact final text",
      livePartText(sid, mid) === SAMPLE_TEXT,
      `got ${livePartText(sid, mid).length} want ${SAMPLE_TEXT.length}`);
  }

  // =========================================================================
  // 8) History/persisted snapshot merge: exact prefix, no guessing/concat
  // =========================================================================
  {
    const sid = "ses_exact_merge";
    const mid = "msg_asst_merge";
    const chunks = splitRandom(SAMPLE_TEXT, 808, 5);
    const offsets = offsetsOf(chunks);
    const evIds = chunks.map(() => `evt_merge_${seq++}`);
    const liveCut = Math.floor(chunks.length * 0.3);
    const persistedCut = Math.floor(chunks.length * 0.55);
    await setupSession(sid);
    handleEvent(ev("session.text.started", { sessionID: sid, assistantMessageID: mid, ordinal: 0 }));
    for (let i = 0; i < liveCut; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    // Mid-run history page has a longer persisted prefix of the same assistant.
    messagesBySid.set(sid, [
      {
        id: mid,
        type: "assistant",
        agent: "build",
        model: { id: "m", providerID: "prov" },
        content: [{ type: "text", ordinal: 0, text: chunks.slice(0, persistedCut).join("") }],
        time: { created: 1 },
      } as unknown as MessageInfo,
    ]);
    await loadMessages(sid);
    await sleep(20);
    const persistedText = chunks.slice(0, persistedCut).join("");
    check("persisted longer snapshot wins exactly (no concatenation)", livePartText(sid, mid) === persistedText,
      `got ${livePartText(sid, mid).length} want ${persistedText.length}`);
    // Replay from the start must skip the persisted prefix positionally and
    // append the remaining tail exactly.
    for (let i = 0; i < chunks.length; i++) {
      handleEvent(ev("session.text.delta", { sessionID: sid, assistantMessageID: mid, ordinal: 0, delta: chunks[i]! }, evIds[i], offsets[i]));
    }
    check("point 11: persisted-snapshot seed + replay equals exact final text",
      livePartText(sid, mid) === SAMPLE_TEXT,
      `got ${livePartText(sid, mid).length} want ${SAMPLE_TEXT.length}`);
  }

  console.log(`\nstream-exact-check: ${pass} passed, ${fail} failed`);
} catch (err) {
  fail++;
  console.log(`FAIL  check crashed — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  console.log(`\nstream-exact-check: ${pass} passed, ${fail} failed`);
}
process.exit(fail > 0 ? 1 : 0);
