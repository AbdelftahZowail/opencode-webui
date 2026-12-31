/**
 * Server-Sent Events from /api/event. The wire format is:
 *   { id, event, data }  with data being a JSON-encoded V2Event.
 * We connect with fetch + ReadableStream (not EventSource) so we control
 * reconnection and can forward through the proxy without CORS issues.
 */
import { log } from "../lib/log";

export interface RawEvent {
  id: string | null;
  event: string;
  data: string;
}

// The V2Event payloads we render live. Each event carries `type` and `data`.
export interface V2EventData {
  sessionID: string;
  assistantMessageID?: string;
  ordinal?: number;
  delta?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  executed?: boolean;
  content?: unknown[];
  metadata?: Record<string, unknown>;
  error?: { type: string; message: string; status?: number };
  reason?: "user" | "shutdown" | "superseded";
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  finish?: string;
  cost?: number;
  tokens?: unknown;
  snapshot?: string;
  files?: string[];
  action?: string;
  resources?: string[];
  retryAt?: number;
  at?: number;
  streamOffset?: number;
}

export interface V2Event {
  id: string;
  created: number;
  type: string;
  data: V2EventData;
  /** Exact character offset of this delta inside its part's text stream (proxy recorder). */
  streamOffset?: number;
  /** Owning machine for a remote event forwarded over a machine link. */
  machine?: string;
}

export interface EventEnvelope {
  id: string;
  event: string;
  data: V2Event;
}

// Engine heartbeats arrive every ~15s (measured), so 30s of silence meant
// two missed beats before reconnecting — a run starting inside that window
// was invisible until the catch-up pull. 20s tolerates one lost beat.
const STALL_TIMEOUT_MS = 20_000;

// Health threshold shared with the scheduler: on a healthy connection the
// stream delivers a heartbeat every ~15s, so an age beyond 2× that means the
// push channel is wedged (or dead) even though this fetch hasn't errored.
export const SSE_STALE_MS = 30_000;

// Health signal for the scheduler: wall-clock age of the last byte received
// on the stream (heartbeats included — they are bytes). The browser attaches
// to the PROXY recorder, not the engine directly, so these bytes are the
// proxy's own ~15s heartbeats plus whatever it forwards: a stale age means the
// BROWSER↔PROXY push channel is wedged, not necessarily the engine (a silent
// engine-side wedge is masked by the proxy's heartbeats). REST fallbacks take
// over until the fuse reconnects; the 2s live-tier poll and the 15s
// running-map watchdog remain the engine-side floor.
let lastByteAt = 0;

/** ms since the last byte on the event stream; Infinity before connecting. */
export function sseByteAgeMs(): number {
  return lastByteAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - lastByteAt;
}

export function sseStale(): boolean {
  return sseByteAgeMs() > SSE_STALE_MS;
}

let nudgeCurrent: (() => void) | null = null;
let wakeSleep: (() => void) | null = null;
/** When the current fetch attempt started (or the current open stream). */
let attemptStartedAt = 0;
const STREAM_STABLE_MS = 5_000;
const ABORT_ATTEMPT_MIN_AGE_MS = 15_000;

/**
 * Wake the stream loop: end a backoff wait immediately, and abort an
 * in-progress attempt only when it has been stuck at least 15s (a slow proxy
 * may legitimately need ~8s to answer /api/event — automatic nudges must not
 * keep killing it before it can connect). `force` is for the explicit Retry
 * button / user action.
 */
export function reconnectEventsNow(opts: { force?: boolean } = {}): void {
  if (nudgeCurrent && (opts.force || Date.now() - attemptStartedAt >= ABORT_ATTEMPT_MIN_AGE_MS)) {
    nudgeCurrent();
  }
  wakeSleep?.();
}

export async function connectEvents(
  onEvent: (env: EventEnvelope) => void,
  opts: { signal?: AbortSignal; onOpen?: () => void; onClose?: () => void } = {},
): Promise<void> {
  let consecutiveFailures = 0;
  while (!opts.signal?.aborted) {
    let stalled = false;
    let opened = false;
    let openedAt = 0;
    let suppressClose = false;
    let rxBytes = 0; // total bytes this connection received (wedge diagnostics)
    attemptStartedAt = Date.now();
    const attempt = new AbortController();
    const abortAttempt = () => {
      suppressClose = true;
      attempt.abort();
    };
    nudgeCurrent = abortAttempt;
    const onOuterAbort = () => attempt.abort();
    if (opts.signal) {
      if (opts.signal.aborted) attempt.abort();
      else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      const res = await fetch("/api/event", { signal: attempt.signal });
      if (!res.ok || !res.body) throw new Error(`event stream: ${res.status}`);
      log("sse", "connected", res.status);
      lastByteAt = Date.now();
      opened = true;
      openedAt = Date.now();
      opts.onOpen?.();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const arm = () =>
        setTimeout(() => {
          // If the server channel dies silently (no bytes, no close), the
          // fetch reader would block forever. Force a reconnect instead.
          stalled = true;
          log(
            "sse",
            `STALLED - no data for ${STALL_TIMEOUT_MS / 1000}s (rx=${rxBytes}B total); forcing reconnect`,
          );
          console.warn(`[events] no data for ${STALL_TIMEOUT_MS / 1000}s; forcing reconnect`);
          void reader.cancel();
        }, STALL_TIMEOUT_MS);
      let stallTimer = arm();
      // Events are one JSON payload per `data:` line (probe-verified wire
      // format). If a line does NOT parse alone, hold it and join the next
      // `data:` line — SSE allows payloads split across lines, and dropping
      // such an event silently corrupted the live projection.
      let pendingData: string | null = null;
      const dispatchData = (payload: string) => {
        let parsed: { id?: string | null; created?: number; type?: string; streamOffset?: unknown };
        try {
          parsed = JSON.parse(payload);
        } catch {
          return false;
        }
        const type = typeof parsed.type === "string" ? parsed.type : null;
        if (!type) return false;
        const machine =
          typeof (parsed as Record<string, unknown>).machine === "string" &&
          ((parsed as Record<string, unknown>).machine as string).length > 0
            ? ((parsed as Record<string, unknown>).machine as string)
            : undefined;
        const v2: V2Event = {
          id: typeof parsed.id === "string" ? parsed.id : "",
          created: typeof parsed.created === "number" ? parsed.created : Date.now(),
          type,
          data: ((parsed as Record<string, unknown>).data ?? {}) as V2EventData,
          ...(typeof parsed.streamOffset === "number" && Number.isFinite(parsed.streamOffset)
            ? { streamOffset: parsed.streamOffset }
            : {}),
          ...(machine ? { machine } : {}),
        };
        onEvent({ id: v2.id, event: type, data: v2 });
        return true;
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(stallTimer);
        lastByteAt = Date.now();
        rxBytes += value.byteLength;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n");
        buffer = frames.pop() ?? "";
        for (const line of frames) {
          const trimmed = line.trim();
          if (!trimmed) {
            pendingData = null; // separator/heartbeat resets any split buffer
            continue;
          }
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice("data:".length).trim();
          // Join split payloads with NO separator: payloads are JSON, which
          // is whitespace-insensitive, and a mid-token split joined with
          // "\n" would corrupt string contents. (Spec-style multi-line text
          // blocks don't occur on this wire format.)
          if (dispatchData(pendingData ? pendingData + payload : payload)) {
            pendingData = null;
          } else {
            pendingData = pendingData ? pendingData + payload : payload;
          }
        }
        stallTimer = arm();
      }
      // Stream ended cleanly (server closed). Log it — this path used to be
      // silent, which hid reconnect churn behind bare "connected" lines.
      clearTimeout(stallTimer);
      reader.releaseLock();
      if (stalled) throw new Error("event stream stalled");
      log("sse", `stream ended cleanly; reconnecting (rx=${rxBytes}B)`);
    } catch (err) {
      if (opts.signal?.aborted) return;
      log("sse", "reconnect", String(err));
      console.warn("[events] stream ended, reconnecting:", err);
    } finally {
      opts.signal?.removeEventListener("abort", onOuterAbort);
      if (nudgeCurrent === abortAttempt) nudgeCurrent = null;
      if (!opts.signal?.aborted && !suppressClose) opts.onClose?.();
    }
    if (opts.signal?.aborted) return;
    // Reconnect immediately only after a connection that actually lived at
    // least 5s. A stream that opens and closes at once (or a failed attempt)
    // backs off 1s, 2s, 4s, capped at 5s — never a hot reconnect loop.
    const lived = opened ? Date.now() - openedAt : 0;
    if (opened && lived >= STREAM_STABLE_MS) {
      consecutiveFailures = 1;
    } else {
      consecutiveFailures = consecutiveFailures === 0 ? 2 : consecutiveFailures + 1;
    }
    const delay = consecutiveFailures <= 1 ? 0 : Math.min(1000 * 2 ** (consecutiveFailures - 2), 5_000);
    if (delay > 0) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (wakeSleep === finish) wakeSleep = null;
          resolve();
        };
        const timer = setTimeout(finish, delay);
        wakeSleep = finish;
      });
    }
  }
}
