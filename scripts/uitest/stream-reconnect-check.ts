#!/usr/bin/env bun
/**
 * SSE reconnect regression (review B, points 6–7), no browser/engine needed:
 *  - a stream that accepts and immediately closes must back off (no hot loop)
 *  - a healthy stream that lived >=5s reconnects immediately
 *  - automatic nudges never abort a connection attempt younger than 15s, so
 *    a proxy needing 8s to answer /api/event still connects
 *  - a nudge still ends a backoff wait immediately
 */
import { connectEvents, reconnectEventsNow } from "../../src/api/events";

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

// Mode switches per test; timestamps of /api/event requests.
let mode: "quick-close" | "healthy-then-open" | "slow-open" | "fail-then-open" = "quick-close";
let requests: number[] = [];
let firstHealthyCloseAt = 0;
let serverAborted = 0;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname !== "/api/event") return new Response("not found", { status: 404 });
    requests.push(Date.now());
    const myMode = mode;
    if (myMode === "quick-close") {
      return new Response("data: {\"type\":\"session.noop\",\"data\":{}}\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (myMode === "healthy-then-open") {
      if (requests.length === 1) {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(": first\n\n"));
            await sleep(5_150);
            firstHealthyCloseAt = Date.now();
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return openStream(req);
    }
    if (myMode === "slow-open") {
      await sleep(8_000);
      if (req.signal.aborted) {
        serverAborted++;
        return new Response(null, { status: 499 });
      }
      return openStream(req);
    }
    // fail-then-open: two 503s, then an open stream.
    if (requests.length <= 2) return new Response("down", { status: 503 });
    return openStream(req);
  },
});

function openStream(req: Request): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n"));
      req.signal.addEventListener("abort", () => {
        serverAborted++;
        try { controller.close(); } catch {}
      });
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

const base = `http://127.0.0.1:${server.port}`;
const origFetch = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const url = raw.startsWith("/") ? `${base}${raw}` : raw;
  return origFetch(url, init);
}) as typeof fetch;

try {
  // 1) accepts and closes immediately → must back off, not hot-loop.
  mode = "quick-close";
  requests = [];
  {
    const ac = new AbortController();
    const done = connectEvents(() => {}, { signal: ac.signal });
    await sleep(1_450);
    const n = requests.length;
    const gap = n >= 2 ? requests[1]! - requests[0]! : 0;
    check("point 6: immediate-close stream backs off instead of hot looping",
      n >= 2 && n <= 3 && gap >= 850, JSON.stringify({ requests: n, gap }));
    ac.abort();
    await done.catch(() => undefined);
  }

  // 2) a healthy connection (lived >=5s) reconnects immediately on drop.
  mode = "healthy-then-open";
  requests = [];
  firstHealthyCloseAt = 0;
  serverAborted = 0;
  {
    const ac = new AbortController();
    let opened = 0;
    const done = connectEvents(() => {}, {
      signal: ac.signal,
      onOpen: () => { opened++; },
    });
    // Wait until the second connection opens (after the first closes at 5.15s).
    const deadline = Date.now() + 7_500;
    while (Date.now() < deadline && opened < 2) await sleep(50);
    const gap = requests.length >= 2 ? requests[1]! - firstHealthyCloseAt : -1;
    check("point 6: connection that lived >=5s reconnects immediately after drop",
      opened >= 2 && requests.length === 2 && gap >= 0 && gap < 400,
      JSON.stringify({ opened, requests: requests.length, gap, firstHealthyCloseAt }));
    ac.abort();
    await done.catch(() => undefined);
  }

  // 3) slow proxy (8s to answer): automatic nudges must not abort the attempt.
  mode = "slow-open";
  requests = [];
  serverAborted = 0;
  {
    const ac = new AbortController();
    let openedAt = 0;
    const started = Date.now();
    const done = connectEvents(() => {}, {
      signal: ac.signal,
      onOpen: () => { if (!openedAt) openedAt = Date.now(); },
    });
    // Simulate the 5s poller + other automatic nudges calling every second.
    for (let i = 0; i < 7; i++) {
      await sleep(1_000);
      reconnectEventsNow();
    }
    const wait = Math.max(0, 9_000 - (Date.now() - started));
    if (wait > 0 && !openedAt) await sleep(wait);
    check("point 7: slow 8s /api/event connects despite automatic nudges",
      openedAt > 0 && openedAt - started >= 7_400 && openedAt - started < 8_800 && requests.length === 1 && serverAborted === 0,
      JSON.stringify({ elapsed: openedAt ? openedAt - started : -1, requests: requests.length, serverAborted }));
    ac.abort();
    await done.catch(() => undefined);
  }

  // 4) a nudge still wakes a backoff wait immediately.
  mode = "fail-then-open";
  requests = [];
  serverAborted = 0;
  {
    const ac = new AbortController();
    let openedAt = 0;
    const started = Date.now();
    const done = connectEvents(() => {}, {
      signal: ac.signal,
      onOpen: () => { if (!openedAt) openedAt = Date.now(); },
    });
    // First attempt fails immediately (503) → 1s backoff; nudge after 120ms.
    await sleep(120);
    reconnectEventsNow();
    // Second fails → 2s backoff; nudge again after 120ms.
    await sleep(120);
    reconnectEventsNow();
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline && !openedAt) await sleep(30);
    check("point 7: automatic nudge still ends the backoff wait promptly",
      openedAt > 0 && openedAt - started < 900 && requests.length === 3,
      JSON.stringify({ elapsed: openedAt ? openedAt - started : -1, requests: requests.length }));
    ac.abort();
    await done.catch(() => undefined);
  }
} finally {
  globalThis.fetch = origFetch;
  server.stop(true);
}

console.log(`\nstream-reconnect-check: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
