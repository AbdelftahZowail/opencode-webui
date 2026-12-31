#!/usr/bin/env bun
/**
 * Message fingerprint large-content check (review finding 6):
 * a live delta rebuilds the message wrapper around an unchanged multi-megabyte
 * tool output. Fingerprinting it must not reserialize the unchanged content
 * (per-part/nested cache), while still differing whenever any content byte or
 * streamed text changes.
 */
import { messageFingerprint } from "../../src/lib/grouping";
import type { MessageInfo } from "../../src/api/types";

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

const BIG = "x".repeat(5 * 1024 * 1024);
function makeMessage(toolText: string, text: string): MessageInfo {
  return {
    id: "msg_fingerprint_perf",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "call_1",
        name: "bash",
        state: {
          status: "completed",
          input: { command: "cat huge" },
          content: [{ type: "text", text: toolText }],
        },
        time: { created: 1, completed: 2 },
      },
      { type: "text", ordinal: 0, text },
    ],
    time: { created: 1, completed: 2 },
  } as unknown as MessageInfo;
}

// Warm any one-time setup with the huge output outside the measured deltas.
const warm = makeMessage(BIG, "warm");
const warmFp = messageFingerprint(warm);

const DELTAS = 40;
const t0 = performance.now();
let lastFp = "";
for (let i = 0; i < DELTAS; i++) {
  lastFp = messageFingerprint(makeMessage(BIG, `live delta ${i} `.repeat(3)));
}
const avgMs = (performance.now() - t0) / DELTAS;
console.log(`fingerprint-perf-check: live delta over 5 MB tool output avg=${avgMs.toFixed(3)}ms`);

check(
  "a live delta around an unchanged 5 MB tool output fingerprints without reserializing it (< 1.5 ms/delta)",
  avgMs < 1.5,
  `${avgMs.toFixed(3)}ms`,
);
check("fingerprint changes when streamed text changes", lastFp !== messageFingerprint(makeMessage(BIG, "other text")));
check("fingerprint changes when a byte in the huge tool output changes", lastFp !== messageFingerprint(makeMessage(`${BIG}y`, "live delta 39 live delta 39 live delta 39 ")));
check("fingerprint is stable for identical content", warmFp === messageFingerprint(makeMessage(BIG, "warm")));

console.log(`\nfingerprint-perf-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
