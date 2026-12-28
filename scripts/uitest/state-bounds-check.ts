#!/usr/bin/env bun
/**
 * Bounded per-session map check (review finding 7):
 * opening/reconciling many sessions in a long-lived tab must not grow
 * lastInboxIDs, detailRequests, messageRequests (or their sibling lazy maps)
 * without limit. Also exercises the bounded-map eviction contract directly.
 */
import { BoundedMap, boundedMapSize } from "../../src/lib/boundedMap";
import {
  loadMessages,
  loadSessionDetail,
  reconcileInbox,
} from "../../src/store";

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

// Direct eviction contract.
const bounded = new BoundedMap<string, number>(256);
for (let i = 0; i < 400; i++) bounded.set(`k${i}`, i);
check(
  "BoundedMap keeps only the newest entries",
  bounded.size === 256 && !bounded.has("k0") && bounded.has("k399"),
  `size=${bounded.size}`,
);
bounded.set("k100", 100);
check("updating an existing key does not grow the map", bounded.size === 256);

// localStorage stub (loadMessages touches state only, but store helpers may persist).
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

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}
let activeSessionId = "";
globalThis.fetch = (async (url: string | URL) => {
  const u = new URL(typeof url === "string" ? url : url.toString(), "http://test.local");
  const path = u.pathname;
  if (path === "/api/session/active") return json({ data: {} });
  if (/\/message$/.test(path)) return json({ data: [], cursor: { previous: null, next: null } });
  if (/\/inbox$/.test(path)) return json({ data: [] });
  const m = path.match(/^\/api\/session\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]!);
    activeSessionId = id;
    return json({
      data: {
        id,
        projectID: "p",
        title: "t",
        cost: 0,
        tokens: {},
        time: { created: 1, updated: 2 },
        location: { directory: "/tmp" },
        model: { id: "m", providerID: "prov" },
      },
    });
  }
  return json({ data: [] });
}) as typeof fetch;

const COUNT = 300;
for (let i = 0; i < COUNT; i++) {
  const sid = `ses_bounds_${String(i).padStart(4, "0")}`;
  await loadSessionDetail(sid);
  await loadMessages(sid);
  await reconcileInbox(sid);
}
void activeSessionId;

for (const name of ["detailRequests", "messageRequests", "loadRequests", "lastInboxIDs"]) {
  const size = boundedMapSize(name);
  check(
    `${name} stays bounded after ${COUNT} sessions`,
    typeof size === "number" && size > 0 && size <= 256,
    `size=${String(size)}`,
  );
}

console.log(`\nstate-bounds-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
