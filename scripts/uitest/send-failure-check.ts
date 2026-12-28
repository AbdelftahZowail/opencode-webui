#!/usr/bin/env bun
/**
 * Failed-send safety regression (review A, points 1–5), driven through the
 * real store with a stubbed /api layer (no browser / engine needed).
 *
 * Proves:
 *  1. 502/503/504/524/network/!serviceOK are unconfirmed (not definite), and
 *     an unconfirmed draft session is only deleted after two successful empty
 *     + inactive reads at least 5 s apart (never straight away)
 *  2. only NEW ids by content match — an older same-text message, another
 *     client's new message, or an inbox item matched only by time is not
 *     "delivered" (no browser-clock vs engine-clock comparison)
 *  3. shell ("!cmd") and expanded slash-command sends are recognised /
 *     reported as "Could not confirm…" when undecidable, never "Not sent" if
 *     they may have run
 *  4. at least 10 s of rechecking before "Not sent"
 *  5. a prepared draft does not block other new sessions while unconfirmed,
 *     a late confirmation never yanks the user away from another session or
 *     over a changed draft, and changed draft text survives a normal commit
 */
import {
  DRAFT_SESSION_ID,
  commitPreparedDraft,
  getState,
  loadMessages,
  materializeDraft,
  prepareDraftSend,
  preparedDraftSendFailed,
  retryConnection,
  selectSession,
  sendCommand,
  sendPromptTo,
  sendShell,
  startDraftSession,
} from "../../src/store";
import type { InboxInfo, MessageInfo, SessionInfo } from "../../src/api/types";

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, extra = "") {
  if (ok) {
    pass++;
    console.log(`PASS  ${label}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${extra ? ` — ${extra}` : ""}`);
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
function draftText(sessionID: string): string {
  try {
    const map = JSON.parse(ls.get("webui.drafts") || "{}") as Record<string, { text: string }>;
    return map[sessionID]?.text ?? "";
  } catch {
    return "";
  }
}
function setDraftText(sessionID: string, text: string) {
  const map = JSON.parse(ls.get("webui.drafts") || "{}") as Record<string, { text: string; at: number }>;
  if (text) map[sessionID] = { text, at: Date.now() };
  else delete map[sessionID];
  ls.set("webui.drafts", JSON.stringify(map));
}

// ---- stubbed /api ---------------------------------------------------------
function userMsg(id: string, text: string, created = Date.now()): MessageInfo {
  return { id, type: "user", text, time: { created } } as MessageInfo;
}
function shellMsg(id: string, command: string, created = Date.now()): MessageInfo {
  return {
    id,
    type: "shell",
    shellID: "sh_1",
    command,
    status: "exited",
    exit: 0,
    time: { created },
  } as unknown as MessageInfo;
}
function inboxItem(id: string, sessionID: string, text: string, timeCreated = Date.now()): InboxInfo {
  return {
    id,
    sessionID,
    timeCreated,
    type: "user",
    payload: { text } as never,
    delivery: "steer",
  } as InboxInfo;
}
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

const messages = new Map<string, MessageInfo[]>();
const inboxes = new Map<string, InboxInfo[]>();
const active = new Set<string>();
const deletes: Array<{ sid: string; at: number }> = [];
const reads: Array<{ sid: string; kind: string; at: number }> = [];
const prompts: Array<{ sid: string; body: string; at: number }> = [];
let createSeq = 0;
let createdIDs: string[] = [];
let healthy = true;

/** Per-session POST behaviour: fail status, throw network, or succeed. */
type PostMode =
  | { kind: "status"; status: number }
  | { kind: "throw"; message?: string }
  | { kind: "ok" };
const postModes = new Map<string, PostMode>();
const postDelays = new Map<string, number>();
const readDelays = new Map<string, number>();
function setMsgs(sid: string, list: MessageInfo[]) {
  messages.set(sid, list);
}
function setInbox(sid: string, list: InboxInfo[]) {
  inboxes.set(sid, list);
}

function json(body: unknown, status = 200): Response {
  if (status === 204) return new Response(null, { status: 204 });
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const raw = typeof url === "string" ? url : url.toString();
  const u = new URL(raw, "http://test.local");
  const path = u.pathname;
  const method = init?.method ?? "GET";
  if (path === "/api/debug") return json({});
  if (path === "/api/model") return json({ data: [] });
  if (path === "/api/model/default") return json({ data: null });
  if (path === "/api/webui/status") {
    return json({ ok: healthy, service: healthy ? "ok" : "down" });
  }
  if (path === "/api/session/active" && method === "GET") {
    reads.push({ sid: "*", kind: "active", at: Date.now() });
    return json({ data: Object.fromEntries([...active].map((id) => [id, { type: "running" }])) });
  }
  if (path === "/api/session" && method === "GET") {
    return json({
      data: [...new Set([...messages.keys(), ...createdIDs, "ses_other"])].map(sessionInfo),
      cursor: { previous: null, next: null },
    });
  }
  if (path === "/api/session" && method === "POST") {
    const sid = createdIDs[createSeq] ?? `ses_created_${++createSeq}`;
    createSeq++;
    if (!createdIDs.includes(sid)) createdIDs.push(sid);
    if (!messages.has(sid)) messages.set(sid, []);
    return json({ data: sessionInfo(sid) });
  }
  let m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m && method === "GET") return json({ data: sessionInfo(decodeURIComponent(m[1]!)) });
  if (m && method === "DELETE") {
    const sid = decodeURIComponent(m[1]!);
    deletes.push({ sid, at: Date.now() });
    return json(null, 204);
  }
  m = path.match(/^\/api\/session\/([^/]+)\/message$/);
  if (m && method === "GET") {
    const sid = decodeURIComponent(m[1]!);
    reads.push({ sid, kind: "message", at: Date.now() });
    const delay = readDelays.get(sid) ?? 0;
    if (delay > 0) await sleep(delay);
    return json({ data: messages.get(sid) ?? [], cursor: { previous: null, next: null } });
  }
  m = path.match(/^\/api\/session\/([^/]+)\/inbox$/);
  if (m && method === "GET") {
    const sid = decodeURIComponent(m[1]!);
    reads.push({ sid, kind: "inbox", at: Date.now() });
    const delay = readDelays.get(sid) ?? 0;
    if (delay > 0) await sleep(delay);
    return json({ data: inboxes.get(sid) ?? [] });
  }
  m = path.match(/^\/api\/session\/([^/]+)\/(prompt|shell|command)$/);
  if (m && method === "POST") {
    const sid = decodeURIComponent(m[1]!);
    const kind = m[2]!;
    prompts.push({ sid, body: `${kind} ${String(init?.body ?? "")}`, at: Date.now() });
    const delay = postDelays.get(sid) ?? 0;
    if (delay > 0) await sleep(delay);
    const mode = postModes.get(sid) ?? { kind: "ok" as const };
    if (mode.kind === "throw") throw new TypeError(mode.message ?? "fetch failed");
    if (mode.kind === "status") return json({ message: `HTTP ${mode.status}` }, mode.status);
    return json({ data: inboxItem(`msg_inb_${sid}`, sid, "ok") });
  }
  m = path.match(/^\/api\/session\/([^/]+)\/model$/);
  if (m) return json({});
  return json({});
}) as typeof fetch;

async function sendExpectingFailure(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

const t0 = Date.now();

// ===========================================================================
// Phase 1: unconfirmed failures (500/503/network/!serviceOK/shell/command).
// Everything runs concurrently inside one 10 s recheck window.
// ===========================================================================
// A. old same-text message must NOT count as delivered (point 2)
const A = "ses_sf_a";
setMsgs(A, [userMsg("msg_a_old", "continue", 1000)]);
setInbox(A, []);
postModes.set(A, { kind: "status", status: 500 });
await loadMessages(A);
await sendExpectingFailure(() => sendPromptTo(A, "continue"));

// B. another client's new message (different text) is not our delivery (point 2)
const B = "ses_sf_b";
setMsgs(B, []);
setInbox(B, []);
postModes.set(B, { kind: "status", status: 500 });
setTimeout(() => {
  setMsgs(B, [userMsg("msg_b_other", "another client prompt", Date.now())]);
}, 400);
await loadMessages(B);
await sendExpectingFailure(() => sendPromptTo(B, "my unique prompt"));

// C. shell send stored as type "shell" command is detected (point 3)
const C = "ses_sf_c";
setMsgs(C, []);
setInbox(C, []);
postModes.set(C, { kind: "status", status: 500 });
setTimeout(() => {
  setMsgs(C, [shellMsg("msg_c_shell", "echo hi", Date.now())]);
}, 900);
await loadMessages(C);
await sendExpectingFailure(() => sendShell("echo hi", C));

// D. expanded command is ambiguous → "Could not confirm…", never "Not sent" (point 3)
const D = "ses_sf_d";
setMsgs(D, []);
setInbox(D, []);
postModes.set(D, { kind: "status", status: 500 });
setTimeout(() => {
  setMsgs(D, [userMsg("msg_d_cmd", "# expanded init template\narg one\n", Date.now())]);
}, 900);
await loadMessages(D);
await sendExpectingFailure(() => sendCommand("init", "arg one", D));

// E. an inbox item matched only by time (different text) is not delivery (point 2)
const E = "ses_sf_e";
setMsgs(E, []);
setInbox(E, []);
postModes.set(E, { kind: "status", status: 500 });
setTimeout(() => {
  setInbox(E, [inboxItem("msg_inb_other", E, "other client inbox text", Date.now())]);
}, 400);
await loadMessages(E);
await sendExpectingFailure(() => sendPromptTo(E, "my inbox prompt"));

// F. prepared draft + 500 (reads delayed so the old immediate check is still
// in flight when point 5 is probed): not definite; deferred, verified deletion
// (points 1,4) and no blocking of another new session (point 5).
const F = "ses_sf_draftf";
createdIDs = [F, "ses_sf_other_materialized"];
createSeq = 0;
startDraftSession(null);
setDraftText(DRAFT_SESSION_ID, "draft text");
setMsgs(F, []);
setInbox(F, []);
readDelays.set(F, 400);
postModes.set(F, { kind: "status", status: 500 });
const fSid = await prepareDraftSend("draft text");
check("prepareDraftSend created the session (F)", fSid === F, fSid);
const failedFAt = Date.now();
const fRejected = await sendExpectingFailure(() => sendPromptTo(fSid, "draft text"));
preparedDraftSendFailed(fSid);
check("500 on a prepared draft settled the send as unconfirmed", fRejected);
check("point 5: an unconfirmed prepared draft does not block another new session",
  await materializeDraft("other work").then((sid) => sid === "ses_sf_other_materialized").catch((e) => {
    console.log("  materializeDraft failed:", String(e));
    return false;
  }),
  JSON.stringify(getState().sendErrors));

// G. network drop with a slow GET probe: must start as unconfirmed (point 1)
const G = "ses_sf_net";
setMsgs(G, []);
setInbox(G, []);
postModes.set(G, { kind: "throw", message: "socket closed" });
await loadMessages(G);
await sendExpectingFailure(() => sendPromptTo(G, "network dropped prompt"));

// H. serviceOK false via a failed health probe must NOT make the send definite
const H = "ses_sf_health";
setMsgs(H, []);
setInbox(H, []);
healthy = false;
retryConnection();
await sleep(150);
const serviceDown = getState().serviceOK === false;
postModes.set(H, { kind: "status", status: 500 });
await loadMessages(H);
await sendExpectingFailure(() => sendPromptTo(H, "send while health down"));

// Immediate checks (well before the 10 s window):
await sleep(250);
const eA0 = getState().sendErrors[A];
const eF0 = getState().sendErrors[DRAFT_SESSION_ID];
const eG0 = getState().sendErrors[G];
const eH0 = getState().sendErrors[H];
check("point 1: 500/network/!serviceOK start unconfirmed, not 'Not sent'",
  eA0?.type === "send-unconfirmed" && eF0?.type === "send-unconfirmed" &&
    eG0?.type === "send-unconfirmed" && eH0?.type === "send-unconfirmed" &&
    /checking/i.test(eF0?.message ?? ""),
  JSON.stringify({ A: eA0, F: eF0, G: eG0, H: eH0 }));
check("point 1 setup: health probe really set serviceOK=false", serviceDown, String(getState().serviceOK));
check("point 1: unconfirmed prepared draft is NOT deleted immediately",
  deletes.filter((d) => d.sid === F).length === 0, JSON.stringify(deletes));

// Shell delivery should be detected around the 1 s poll, before 10 s.
await sleep(1900);
check("point 3: shell send stored as type=shell is detected as delivered",
  !getState().sendErrors[C], JSON.stringify(getState().sendErrors[C]));
check("point 3: expanded command stays undecided (checking), not 'Not sent'",
  getState().sendErrors[D]?.type === "send-unconfirmed" && !/not sent/i.test(getState().sendErrors[D]?.message ?? ""),
  JSON.stringify(getState().sendErrors[D]));
check("point 2: old same-text message is not reported delivered early",
  getState().sendErrors[A]?.type === "send-unconfirmed", JSON.stringify(getState().sendErrors[A]));
check("point 2: another client's message is not reported delivered early",
  getState().sendErrors[B]?.type === "send-unconfirmed", JSON.stringify(getState().sendErrors[B]));

// Wait past the 10 s recheck window (total ~11.6 s after failures).
const elapsed = Date.now() - t0;
if (elapsed < 11_600) await sleep(11_600 - elapsed);
const eA = getState().sendErrors[A];
const eD = getState().sendErrors[D];
const eE = getState().sendErrors[E];
const eF = getState().sendErrors[DRAFT_SESSION_ID];
const eG = getState().sendErrors[G];
const eH = getState().sendErrors[H];
check("point 4: after 10 s with a clean transcript, reports Not sent (old same-text case)",
  /^Not sent — /.test(eA?.message ?? ""), JSON.stringify(eA));
check("point 3: undecidable expanded command says Could not confirm… (never Not sent)",
  eD?.message === "Could not confirm whether this was sent. Check the conversation before sending again.",
  JSON.stringify(eD));
check("point 2: another client's message is not delivered; clean recheck says Not sent",
  /^Not sent — /.test(getState().sendErrors[B]?.message ?? ""), JSON.stringify(getState().sendErrors[B]));
check("point 2: time-only inbox item is not delivery; clean recheck says Not sent",
  /^Not sent — /.test(eE?.message ?? ""), JSON.stringify(eE));
check("point 1: network drop + clean 10 s recheck says Not sent",
  /^Not sent — /.test(eG?.message ?? ""), JSON.stringify(getState().sendErrors[G]));
check("point 1: !serviceOK did not bypass recheck; clean 10 s recheck says Not sent",
  /^Not sent — /.test(eH?.message ?? ""), JSON.stringify(getState().sendErrors[H]));
check("point 4: prepared draft 500 became Not sent only after 10 s",
  /^Not sent — /.test(eF?.message ?? ""), JSON.stringify(eF));

// Cleanup proof: verified reads + two empty/inactive reads >=5 s apart.
const fDeletes = deletes.filter((d) => d.sid === F);
const fMsgReads = reads.filter((r) => r.sid === F && r.kind === "message");
const fInboxReads = reads.filter((r) => r.sid === F && r.kind === "inbox");
const fActiveReads = reads.filter((r) => r.sid === "*" && r.kind === "active");
check("point 1: draft session deleted exactly once, only after the 10 s recheck window",
  fDeletes.length === 1 && fDeletes[0]!.at - failedFAt >= 9_800,
  JSON.stringify({ deletes: fDeletes, failedFAt }));
check("point 1: deletion required successful message/inbox/active reads, >=5 s between empty checks",
  fMsgReads.length >= 2 && fInboxReads.length >= 2 &&
    fMsgReads[fMsgReads.length - 1]!.at - fMsgReads[0]!.at >= 4_800 &&
    fActiveReads.length >= 2,
  JSON.stringify({ msg: fMsgReads.map((r) => r.at - failedFAt), inbox: fInboxReads.length, active: fActiveReads.length }));

// ===========================================================================
// Phase 2: late confirmation / changed draft text (point 5)
// ===========================================================================
// Restore health so probes don't change state.
healthy = true;

// G2. late confirmation after the user moved to another session must not switch.
startDraftSession(null);
setDraftText(DRAFT_SESSION_ID, "late moved on text");
const G2 = "ses_sf_late_move";
createdIDs = [G2]; createSeq = 0;
setMsgs(G2, []);
setInbox(G2, []);
postModes.set(G2, { kind: "status", status: 500 });
readDelays.set(G2, 500);
const g2sid = await prepareDraftSend("late moved on text");
const g2Failed = await sendExpectingFailure(() => sendPromptTo(g2sid, "late moved on text"));
preparedDraftSendFailed(g2sid);
check("late-switch case failed send unconfirmed", g2Failed && !!getState().sendErrors[DRAFT_SESSION_ID]);
setTimeout(() => setMsgs(G2, [userMsg("msg_g2_delivered", "late moved on text", Date.now())]), 250);
setMsgs("ses_other", []);
setInbox("ses_other", []);
await selectSession("ses_other");
check("user moved on to another session", getState().currentSessionID === "ses_other", String(getState().currentSessionID));
await sleep(2200);
check("point 5: late confirmation did not switch the user away from the session they moved to",
  getState().currentSessionID === "ses_other", String(getState().currentSessionID));
check("late confirmation cleared the unconfirmed error", !getState().sendErrors[DRAFT_SESSION_ID],
  JSON.stringify(getState().sendErrors[DRAFT_SESSION_ID]));

// H2. late confirmation with changed draft text must not switch or clear the text.
startDraftSession(null);
setDraftText(DRAFT_SESSION_ID, "orig draft h");
const H2 = "ses_sf_late_edit";
createdIDs = [H2]; createSeq = 0;
setMsgs(H2, []);
setInbox(H2, []);
postModes.set(H2, { kind: "status", status: 500 });
readDelays.set(H2, 500);
const h2sid = await prepareDraftSend("orig draft h");
await sendExpectingFailure(() => sendPromptTo(h2sid, "orig draft h"));
preparedDraftSendFailed(h2sid);
setDraftText(DRAFT_SESSION_ID, "edited after failure");
setTimeout(() => setMsgs(H2, [userMsg("msg_h2_delivered", "orig draft h", Date.now())]), 250);
await sleep(2200);
check("point 5: late confirmation does not commit over changed draft text",
  getState().currentSessionID === DRAFT_SESSION_ID && draftText(DRAFT_SESSION_ID) === "edited after failure",
  JSON.stringify({ cur: getState().currentSessionID, draft: draftText(DRAFT_SESSION_ID) }));

// I2. normal success commit while the draft text changed must preserve it on the target.
startDraftSession(null);
setDraftText(DRAFT_SESSION_ID, "initial i");
const I2 = "ses_sf_commit_edit";
createdIDs = [I2]; createSeq = 0;
setMsgs(I2, []);
setInbox(I2, []);
const i2sid = await prepareDraftSend("initial i");
setDraftText(DRAFT_SESSION_ID, "typed while sending");
commitPreparedDraft(i2sid);
check("point 5: normal commit carried changed draft text to the new session",
  getState().currentSessionID === I2 &&
    draftText(I2) === "typed while sending" &&
    draftText(DRAFT_SESSION_ID) === "",
  JSON.stringify({ cur: getState().currentSessionID, target: draftText(I2), draft: draftText(DRAFT_SESSION_ID) }));

// ===========================================================================
// Phase 3: 4xx is the only definite HTTP failure; 502/504/524 stay unconfirmed.
// ===========================================================================
for (const status of [400, 403, 404]) {
  const S = `ses_sf_def_${status}`;
  setMsgs(S, []);
  setInbox(S, []);
  postModes.set(S, { kind: "status", status });
  await loadMessages(S);
  await sendExpectingFailure(() => sendPromptTo(S, `definite ${status}`));
  check(`point 1: ${status} is definite ('Not sent' immediately)`,
    /^Not sent — /.test(getState().sendErrors[S]?.message ?? ""), JSON.stringify(getState().sendErrors[S]));
}
for (const status of [502, 504, 524]) {
  const S = `ses_sf_unconf_${status}`;
  setMsgs(S, []);
  setInbox(S, []);
  postModes.set(S, { kind: "status", status });
  await loadMessages(S);
  await sendExpectingFailure(() => sendPromptTo(S, `unconfirmed ${status}`));
  check(`point 1: ${status} is unconfirmed (rechecked, not immediate Not sent)`,
    getState().sendErrors[S]?.type === "send-unconfirmed", JSON.stringify(getState().sendErrors[S]));
}

console.log(`\nsend-failure-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
