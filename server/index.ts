#!/usr/bin/env bun
/**
 * opencode-webui proxy server.
 *
 * The browser never talks to the opencode service directly. This Bun server
 * discovers the background service (Service.ensure), attaches the auth
 * headers, and proxies /api/* with streaming. In production it also serves
 * the built frontend from dist/.
 *
 * Dev flow:  vite (5173) --/api--> dev proxy (4098) --> opencode service
 * Prod flow: this server (4097) serves dist/ + proxies /api
 *
 * Access control (server/auth.ts): every route except the login round-trip and
 * the PWA shell (manifest/icons/service worker — see isPublicPwaAsset) requires
 * a session cookie. WEBUI_PASSWORD sets the password; unset means a strong
 * passphrase is generated and printed once — but only on a loopback bind,
 * because a wildcard bind without a password refuses to start. The browser
 * never holds service credentials, and neither the password nor session tokens
 * are ever logged.
 */

import { Service } from "@opencode/client/service";
import type { Server } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  SANDBOX,
  stateBaseDir,
  guardRequest,
  handleLogin,
  hostnameOf,
  isAuthed,
  isLoopbackHostname,
  isWildcardHostname,
  loadSecret,
  loginPageResponse,
  logoutResponse,
  peerIP,
  resolveAllowedHosts,
  resolveAuthPolicy,
  unauthorizedResponse,
} from "./auth";
import { syncSkill } from "./skillSync";
import {
  ENV_KEYS,
  analyzeExposure,
  applyConfigPatch,
  configPath,
  mergePatch,
  readFileConfig,
  redact,
  resolveConfig,
  validatePatch,
  type ConfigPatch,
} from "./config";
import { createEngineResolver } from "./engineResolver";
import { discoverEngine } from "./engineDiscovery";
import { handleShelfRequest } from "./shelf";
import { handleUploadRequest } from "./uploads";
import { compressionSkipFor, maybeCompressJson, serveStaticRequest } from "./staticFiles";
import {
  appVersionString,
  enabled as telemetryEnabled,
  envDisabled as telemetryEnvDisabled,
  initTelemetry,
  instanceId as telemetryInstanceId,
  releaseVersion,
  setEnabled as setTelemetryEnabled,
  startTelemetryHeartbeat,
  telemetryActive,
  telemetryKey,
  telemetryUrl,
  type TelemetryFacts,
} from "./telemetry";
import { getNotices } from "./notices";
import {
  clearPidFile,
  ensureSetup,
  reconcileShippedEnginePlugins,
  resolveLaunchCommand,
  runSetupCli,
  spawnDetached,
  writePidFile,
} from "./setup";
import {
  discoverUserUIEntries,
  extensionSourceRoots,
  folderSourceMtime,
  globalUserExtensionsDir,
  invalidateExtensionCache,
  setExtensionDisabled,
  warnOnce,
  type UIEntry,
} from "./userExtensions";
import {
  applyExtResponseMiddleware,
  dispatchExtEvent,
  dispatchExtRequest,
  runExtRequestMiddleware,
  startExtModules,
} from "./ext/registry";
import { resolveEngineOverride } from "./ext/engine";
import { kvFor } from "./ext/kv";
import { setSharedKvHooks, sharedKvDeclarations } from "./ext/sharedKv";
import {
  createMachines,
  isDeniedOverLink,
  type MachinesManager,
  type PeerIdentity,
} from "./machines/index";
import { machineStatePath } from "./machines/state";
import { createSharedSettings, type SharedSettingsManager } from "./sharedSettings/sync";
import { sharedSettingsPath } from "./sharedSettings/store";
import { createAccounts, type AccountsManager } from "./accounts";
import { isAccountItemId } from "./accountsContract";
import { createReadState, parseMarkersBody, readStatePath, type ReadStateManager } from "./readState";
import { createSessionFlags, parseFlagsBody, sessionFlagsPath, type SessionFlagsManager } from "./sessionFlags";
import { createLimits, limitsBridgePath, limitsStatePath, type LimitsManager } from "./limits";
import { readBodyLimited } from "./machines/transport";
import { redactResponseForPath, sanitizeCredentialPatchRequest } from "./credentialRedaction";
import { xdgConfigHome, xdgStateHome } from "./xdg";
import { packageVersion } from "./version";

// `sandbox` argv — one command, every runtime: `bun run sandbox` (repo, the
// script adds Vite), `bunx opencode-webui sandbox`, `./opencode-webui sandbox`
// (compiled binary). Defaults live HERE so all three behave identically:
// loopback bind, passwordless (WEBUI_SANDBOX), port 4099, and an ISOLATED
// extension dir (scratch) — WIP extensions stay invisible to the main
// instance until copied out. Explicit env wins over every default.
if (process.argv.includes("sandbox")) {
  process.env.WEBUI_SANDBOX ??= "1";
  process.env.WEBUI_PROXY_PORT ??= "4099";
  if (!process.env.WEBUI_EXTENSION_DIR) {
    const state = xdgStateHome();
    process.env.WEBUI_EXTENSION_DIR = join(state, "opencode-webui", "sandbox-extensions");
    mkdirSync(process.env.WEBUI_EXTENSION_DIR, { recursive: true, mode: 0o700 });
  }
}

// Serve/security settings: env > ~/.config/opencode/webui/config.json > default
// (server/config.ts). Read once — changing them requires a restart.
const CONFIG = resolveConfig();
const PROXY_PORT = CONFIG.port;
// Client headers never forwarded to the engine: transport (recomputed by Bun
// from the proxied request), identity (must WIN over anything the client
// sends), and credentials the browser has no business relaying.
const FORBIDDEN_CLIENT_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "accept-encoding",
  "authorization",
  "cookie",
  "content-length",
  "expect",
  "proxy-authorization",
]);
const HOST = CONFIG.host;
// Bun binds 0.0.0.0 by default; keep the safe loopback default and only pass
// through what the operator actually asked for ("localhost" binds 127.0.0.1).
const BIND_HOST = HOST === "localhost" ? "127.0.0.1" : HOST;
// fileURLToPath, not .pathname — .pathname yields "/C:/..." on Windows and
// breaks every join; inside a --compile binary this stays a virtual /$bunfs
// path that scripts/embed-shim.ts maps onto the embedded assets.
const DIST_DIR = fileURLToPath(new URL("../dist/", import.meta.url));
const APP_ROOT = fileURLToPath(new URL("../", import.meta.url));
// A repo checkout (vite.config.ts present) runs the two-port dev topology:
// Vite serves the UI and proxies /api to this proxy. Settings that only make
// sense for the one-port production topology are flagged in the API below.
const IS_DEV = existsSync(join(APP_ROOT, "vite.config.ts"));
// A `bun run dev` / `dev:server` checkout is a SECOND instance (its proxy sits
// on :4098 beside the real :4097), so it must not claim the shared pidfile —
// same rule as the sandbox. `bun start` (NODE_ENV=production) is a deliberate
// single-port run and still owns it.
const IS_DEV_PROXY = IS_DEV && process.env.NODE_ENV !== "production";
const DEBUG_LOG = process.env.WEBUI_DEBUG_LOG ?? "/tmp/webui-debug.log";
const DEBUG = Bun.env.WEBUI_DEBUG === "1";
const REPORT_REPO = process.env.WEBUI_REPORT_REPO ?? "AbdelftahZowail/opencode-webui";

/**
 * PWA shell files that must be reachable WITHOUT a session cookie.
 *
 * Chrome fetches the web app manifest — and its icons — with credentials mode
 * "omit" (only `crossorigin="use-credentials"` on the <link> would include
 * cookies), so a redirect to /login makes the app look non-installable and
 * suppresses the install promotion entirely. The service worker script is
 * included so registration/updates never race the session. None of these files
 * carry secrets: they are static shell metadata and icons.
 */
function isPublicPwaAsset(path: string): boolean {
  return (
    path === "/manifest.webmanifest" ||
    path === "/sw.js" ||
    path === "/assets/opencode.svg" ||
    path.startsWith("/icons/")
  );
}

function dbg(...args: unknown[]) {
  if (!DEBUG) return;
  console.log("[webui]", ...args);
}

async function writeDebug(lines: unknown[]) {
  const text = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  try {
    await appendFile(DEBUG_LOG, text + "\n", "utf8");
  } catch (err) {
    console.error("[webui] debug log write failed:", err);
  }
}

// Engine endpoint resolution. Discovery-first, single-flight and breakered —
// see server/engineResolver.ts for why calling Service.ensure() per request is
// a fork bomb. Explicit env still wins: WEBUI_ENGINE_URL aims the proxy at a
// chosen engine and skips discovery/ensure entirely — no spawn from a stale
// service.json pid (the rogue-serve incident), no version-kill of the chosen
// engine. Same resolution as ctx.engine (see server/ext/engine.ts).
//
// Registration fallback (why discovery is not just Service.discover()):
// `Service.discover()` validates a candidate through the engine's /api/health
// plus its version handshake. When the engine's HTTP surface has drifted from
// this client — e.g. a newer engine that no longer serves /api/health — that
// validation fails and the ENTIRE proxy answers 502 while the engine sits
// healthy in the registration file. The user sees a webui that never connects
// (dead status dot, empty panels, endless spinner), not a version warning. We
// therefore fall back to the registration record (url + password, pid verified
// alive): version drift degrades feature-by-feature instead of bricking the
// app. Strictly spawn-free, and only reached when Service.discover() found
// nothing — a compatible engine is adopted by the call above. The fallback
// itself lives in `./engineDiscovery` so the API-sync scripts share it.

const engineResolver = createEngineResolver({
  discover: () => discoverEngine((message) => dbg(message)),
  ensure: () => Service.ensure(),
  resolveOverride: resolveEngineOverride,
  onConnected: (url, suffix) =>
    console.log(`[webui] connected to opencode service at ${url}${suffix}`),
  onFailure: ({ error, failures, backoffMs }) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[webui] engine: could not start the opencode service (${message}) — ` +
        `failure ${failures}, no further attempt for ${Math.round(backoffMs / 1000)}s`,
    );
  },
  onInvalidated: (reason) => dbg("engine endpoint invalidated:", reason),
});

async function serviceEndpoint() {
  return engineResolver.endpoint();
}

// ---------------------------------------------------------------------------
// Proxy crash-reason persistence (G-T8).
//
// One sandbox death left no cause. Fatal reasons are appended to CRASH_LOG
// (never thrown from there — the crash path must not crash) and the last
// entry is surfaced on the next boot, so an agent can see why the proxy died
// without having watched it die. Semantics are unchanged: uncaught exceptions
// still exit(1) (the Node default), rejections keep the runtime's behavior —
// only observability is added.
// ---------------------------------------------------------------------------

const CRASH_LOG =
  process.env.WEBUI_CRASH_LOG ??
  join(xdgStateHome(), "opencode-webui", "proxy-crash.log");

function persistCrashReason(kind: "uncaughtException" | "unhandledRejection", reason: unknown): void {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  try {
    mkdirSync(dirname(CRASH_LOG), { recursive: true, mode: 0o700 });
    appendFileSync(CRASH_LOG, `${new Date().toISOString()} ${kind}: ${detail}\n`, "utf8");
  } catch {
    /* crash path — never throw */
  }
  console.error(`[webui] ${kind} (recorded in ${CRASH_LOG}):`, detail.split("\n")[0]);
}

/**
 * The lifecycle plugin can start a webui between our port probe and Bun.serve,
 * which would surface as EADDRINUSE. That is "another webui won the race", not
 * a crash — say so and exit 0.
 */
function isAddrInUse(reason: unknown): boolean {
  const code = (reason as { code?: unknown })?.code;
  const message = reason instanceof Error ? reason.message : String(reason);
  return code === "EADDRINUSE" || /EADDRINUSE|address already in use/i.test(message);
}

function portInUseExit(): void {
  console.log(
    `[webui] port ${PROXY_PORT} is already serving a webui (http://localhost:${PROXY_PORT}) — nothing to do`,
  );
}

process.on("uncaughtException", (err) => {
  if (isAddrInUse(err)) {
    portInUseExit();
    process.exit(0);
  }
  persistCrashReason("uncaughtException", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  if (isAddrInUse(reason)) {
    portInUseExit();
    process.exit(0);
  }
  persistCrashReason("unhandledRejection", reason);
});

// ---------------------------------------------------------------------------
// Live-event recorder (catch-up for late-joining browsers).
//
// A FRESH /api/event subscription receives only future events — so a browser
// that attaches, reloads or reconnects mid-run loses everything since the run
// started (the "stream starts 5-15s late" bug). The TUI never detaches; the
// browser does. The stored session message exposes growing content snapshots,
// but no event replay.
//
// This proxy is the always-on background: it holds ONE service-side event
// subscription of its own and keeps a bounded per-session ring buffer of
// recent session-scoped events. Browsers fetch
//   GET /api/webui/replay?sessionID=X[&since=<eventID>]
// on session join and on (re)connect and feed the events through the exact
// same reducer path. Delta events are annotated with a recorder-computed
// per-part `streamOffset` (cumulative characters from the part's stream start,
// even after old ring entries are dropped); clients combine that exact
// position with the stored snapshot's prefix length and event-id dedupe —
// never text-overlap guessing.
// ---------------------------------------------------------------------------

const RECORDER_MAX_EVENTS = 400; // per session
const RECORDER_MAX_BYTES = 512 * 1024; // per session
const RECORDER_SESSION_TTL_MS = 10 * 60_000; // idle sessions drop after this
const RECORDER_MAX_SESSIONS = 60;
const RECORDER_SEEN_MAX = 20_000; // engine-replay dedupe window

// `bytes` is the event's JSON size, computed ONCE at record time — the ring
// caps used to re-stringify on every push AND every drop. (Served replay
// payloads carry the extra field; the client picks only known fields.)
type RecordedEvent = {
  id: string;
  created: number;
  type: string;
  data: unknown;
  bytes: number;
  /** Exact character offset of a delta inside its part's text stream (recorder-derived). */
  streamOffset?: number;
};
const replayBuffers = new Map<
  string,
  { events: RecordedEvent[]; bytes: number; lastAt: number; offsets: Map<string, number | null> }
>();
const recorderSeenIds = new Set<string>();

// ---- Browser SSE fan-out ---------------------------------------------------
//
// Every browser tab used to open its OWN engine `/api/event` passthrough, so
// N tabs meant N engine subscriptions (plus this recorder) — each a full copy
// of the same token stream, N× the engine's fan-out cost, and N long-lived
// sockets that could each stall a request pool. The recorder below already
// holds ONE always-on engine subscription; the browser route now serves from
// that same reader. The engine therefore sees exactly one event subscriber no
// matter how many tabs are open, and every tab still receives the identical
// `data: <json>` frames — the browser's parser, watchdog, replay catch-up and
// extension contracts are untouched.
//
// Liveness: if the upstream recorder drops, the browser's own socket stays
// open (the proxy keeps heartbeating), so the client's stall fuse would never
// fire and it would sit on a silent stream. On every recorder RECONNECT we
// release all attached clients; each reconnects at once, gets its `onOpen`,
// and pulls `/api/webui/replay` for the gap. Replay is id-deduped downstream,
// so an unnecessary release is harmless.

type EventClient = { enqueue: (chunk: string) => void; close: () => void; localOnly: boolean };
const eventClients = new Set<EventClient>();
let machines: MachinesManager | null = null;
let sharedSettings: SharedSettingsManager | null = null;
let accounts: AccountsManager | null = null;
let readState: ReadStateManager | null = null;
let sessionFlags: SessionFlagsManager | null = null;
let limits: LimitsManager | null = null;

function applySessionFlags(
  patches: Record<string, Record<string, number | null>>,
): { changed: Record<string, { settledAt?: number; keptAt?: number; snoozedUntil?: number; snoozedAt?: number }>; current: Record<string, { settledAt?: number; keptAt?: number; snoozedUntil?: number; snoozedAt?: number }> } {
  if (!sessionFlags) return { changed: {}, current: {} };
  const result = sessionFlags.applyFlags(patches);
  if (Object.keys(result.changed).length > 0) {
    broadcastBrowserLine(JSON.stringify({ type: "webui.sessionFlags", data: { flags: result.changed } }));
    limits?.onFlagsChanged(result.changed);
  }
  return result;
}

/** Push one engine `data:` payload to every attached browser. */
function broadcastEngineLine(payload: string) {
  if (eventClients.size === 0) return;
  const chunk = `data: ${payload}\n\n`;
  for (const client of eventClients) client.enqueue(chunk);
}

/** Remote-machine events go only to full browser streams, never scope=local. */
function broadcastBrowserLine(payload: string) {
  if (eventClients.size === 0) return;
  const chunk = `data: ${payload}\n\n`;
  for (const client of eventClients) {
    if (!client.localOnly) client.enqueue(chunk);
  }
}

function hasBrowserEventClients(): boolean {
  for (const client of eventClients) if (!client.localOnly) return true;
  return false;
}

/** Release every attached browser so each reconnects (and pulls replay). */
function resetEventClients() {
  for (const client of [...eventClients]) {
    eventClients.delete(client);
    client.close();
  }
}

/**
 * Serve `/api/event` from the shared recorder subscription. The response is a
 * long-lived SSE stream: the connect banner, then engine frames as the
 * recorder receives them, with a comment heartbeat so the client's byte-age
 * fuse sees a live channel through idle stretches.
 */
function serveEventStream(req: Request): Response {
  const encoder = new TextEncoder();
  let client: EventClient | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let localOnly = false;
  try {
    localOnly = new URL(req.url).searchParams.get("scope") === "local";
  } catch {
    /* keep full stream */
  }

  const cleanup = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (client) {
      const existed = eventClients.delete(client);
      client = null;
      if (existed) machines?.onBrowserClientsChanged();
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          /* client gone — cancel()/abort cleans up */
        }
      };
      client = {
        localOnly,
        enqueue,
        // Release through cleanup() so the heartbeat interval is cleared and
        // the client leaves the fan-out set even when the close is driven by
        // the recorder's reconnect reset (which calls close() directly, not
        // through the stream's cancel()). Without this, every recorder
        // reconnect leaked one 15s setInterval per attached tab.
        close: () => {
          cleanup();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        },
      };
      eventClients.add(client);
      machines?.onBrowserClientsChanged();
      // Mirror the engine's connect banner and warm the client's byte-age
      // clock immediately. The manifest hello rides the same stream, so every
      // (re)connect re-syncs extension state without a second EventSource.
      enqueue(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
      enqueue(`data: ${JSON.stringify({ type: "webui.extensions", version: extManifestVersion })}\n\n`);
      heartbeat = setInterval(() => enqueue(": ping\n\n"), 15_000);
    },
    cancel() {
      cleanup();
    },
  });

  // Bun calls cancel() on client disconnect in most paths; the request signal
  // is the belt-and-suspenders. `once` so a late abort after cleanup is cheap.
  req.signal.addEventListener("abort", cleanup, { once: true });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

/**
 * The upstream stream dropped: events may have been missed, so any in-flight
 * part's cumulative offset is no longer provable. Forget the numbers and make
 * the next delta for each such part unanchored (no streamOffset -> client safe
 * mode) until a fresh `*.started` establishes offset 0 again.
 */
function markRecorderLanesUnknown(): void {
  for (const buf of replayBuffers.values()) buf.offsets.clear();
}

/** Per-part stream identity for cumulative character offsets. */
function streamLaneKey(evt: RecordedEvent): string | null {
  const d = evt.data as { assistantMessageID?: unknown; ordinal?: unknown; id?: unknown } | undefined;
  const mid = typeof d?.assistantMessageID === "string" ? d.assistantMessageID : "";
  switch (evt.type) {
    case "session.text.started":
    case "session.text.delta":
    case "session.text.ended":
      return `text:${mid}:${typeof d?.ordinal === "number" ? d.ordinal : 0}`;
    case "session.reasoning.started":
    case "session.reasoning.delta":
    case "session.reasoning.ended":
      return `reasoning:${mid}:${typeof d?.ordinal === "number" ? d.ordinal : 0}`;
    case "session.tool.input.started":
    case "session.tool.input.delta":
    case "session.tool.input.ended":
      return `tool:${mid}:${typeof d?.id === "string" ? d.id : ""}`;
    default:
      return null;
  }
}

/**
 * Record one deduped session event. Delta events are enriched with an exact
 * `streamOffset` (character position of the delta inside its part's full
 * text), computed from the cumulative stream even after old ring entries
 * were dropped. Returns null when the event has no sessionID; a duplicate
 * returns `duplicate: true` so the live fan-out does not re-send it.
 */
function recordEvent(
  evt: RecordedEvent,
): { event: RecordedEvent; duplicate: boolean } | null {
  const sessionID = (evt.data as { sessionID?: string } | undefined)?.sessionID;
  if (!sessionID) return null;
  // Engine replays overlap on reconnect — dedupe by event id (bounded).
  if (evt.id) {
    if (recorderSeenIds.has(evt.id)) return { event: evt, duplicate: true };
    recorderSeenIds.add(evt.id);
    if (recorderSeenIds.size > RECORDER_SEEN_MAX) recorderSeenIds.clear();
  }
  let buf = replayBuffers.get(sessionID);
  if (!buf) {
    // Hard cap on tracked sessions; drop the least recently active.
    if (replayBuffers.size >= RECORDER_MAX_SESSIONS) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [k, v] of replayBuffers) {
        if (v.lastAt < oldestAt) {
          oldestAt = v.lastAt;
          oldestKey = k;
        }
      }
      if (oldestKey) replayBuffers.delete(oldestKey);
    }
    buf = { events: [], bytes: 0, lastAt: Date.now(), offsets: new Map() };
    replayBuffers.set(sessionID, buf);
  }
  let enriched: RecordedEvent = evt;
  const lane = streamLaneKey(evt);
  if (lane) {
    if (evt.type.endsWith(".started")) {
      buf.offsets.set(lane, 0);
    } else if (evt.type.endsWith(".ended")) {
      buf.offsets.delete(lane);
    } else if (typeof (evt.data as { delta?: unknown }).delta === "string") {
      const delta = (evt.data as { delta: string }).delta;
      const next = buf.offsets.get(lane);
      if (typeof next === "number") {
        enriched = { ...evt, streamOffset: next };
        buf.offsets.set(lane, next + delta.length);
      } else if (next === undefined) {
        // Proxy attached mid-part (no started seen): this and subsequent
        // offsets for the part are unknown; clients fall back to snapshots.
        buf.offsets.set(lane, null);
      }
    }
    if (buf.offsets.size > 512) {
      const oldest = buf.offsets.keys().next().value;
      if (oldest !== undefined) buf.offsets.delete(oldest);
    }
  }
  // Proxy-stratum event tap (spec §8): headless extensions observe the same
  // deduped stream the replay buffer keeps. Fire-and-forget, never blocks.
  void dispatchExtEvent(enriched).catch((err) => console.error("[webui] ext onEvent failed:", err));
  try {
    limits?.onEngineEvent(enriched);
  } catch (err) {
    console.error("[webui] limits event tap failed:", err instanceof Error ? err.message : err);
  }
  const entry: RecordedEvent = { ...enriched, bytes: JSON.stringify(enriched).length };
  buf.events.push(entry);
  buf.bytes += entry.bytes;
  buf.lastAt = Date.now();
  // Ring caps: newest wins.
  while (buf.events.length > RECORDER_MAX_EVENTS || buf.bytes > RECORDER_MAX_BYTES) {
    const dropped = buf.events.shift();
    if (!dropped) break;
    buf.bytes -= dropped.bytes;
  }
  // TTL prune (cheap: on insert, only when the map is large).
  if (replayBuffers.size > 8) {
    const now = Date.now();
    for (const [k, v] of replayBuffers) {
      if (now - v.lastAt > RECORDER_SESSION_TTL_MS) replayBuffers.delete(k);
    }
  }
  return { event: entry, duplicate: false };
}

// Reconnect backoff. A fixed retry turned a hard-down engine into a permanent
// driver of the (up to 120s, spawning) ensure() loop.
const RECORDER_BACKOFF_BASE_MS = 1_500;
const RECORDER_BACKOFF_MAX_MS = 30_000;

let recorderRunning = false;
let recorderBackoffMs = RECORDER_BACKOFF_BASE_MS;
// First connect is not a reconnect: no browser can have attached before the
// recorder was ever up (there was nothing to serve), so there is nothing to
// reset. Only a DROP needs the release-and-replay nudge.
let recorderConnectedOnce = false;

async function startEventRecorder() {
  if (recorderRunning) return;
  recorderRunning = true;
  void (async () => {
    for (;;) {
      try {
        const ep = await serviceEndpoint();
        const res = await fetch(`${ep.url}/api/event`, { headers: Service.headers(ep) });
        if (!res.ok || !res.body) throw new Error(`recorder: ${res.status}`);
        console.log("[webui] event recorder connected");
        recorderBackoffMs = RECORDER_BACKOFF_BASE_MS;
        try { accounts?.onEngineReconnect(); } catch { /* account sync must never disturb the event stream */ }
        try { limits?.onEngineReconnect(); } catch { /* limits must never disturb the event stream */ }
        // A reconnected upstream may have missed events while it was down.
        // Release attached browsers so each reconnects immediately and pulls
        // the replay gap; id-dedupe makes any overlap harmless.
        if (recorderConnectedOnce) resetEventClients();
        recorderConnectedOnce = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        // One SSE frame may carry a payload split across several `data:` lines
        // (SSE permits it). Accumulate the frame's data lines and forward them
        // as ONE frame — rejoining with "" the same way the browser parser
        // does (the payload is JSON, so whitespace-insensitive; a mid-token
        // newline would corrupt string contents). The engine's verified wire
        // format is one line per frame, so this is a plain pass-through in
        // practice; the join is the fidelity backstop that keeps the recorder
        // invisible to the client's parser.
        let frameData: string[] = [];
        const flushFrame = () => {
          if (frameData.length === 0) return;
          const payload = frameData.join("");
          frameData = [];
          let outbound = payload;
          try {
            const parsed = JSON.parse(payload) as RecordedEvent;
            if (typeof parsed.type === "string" && !parsed.type.startsWith("session.")) {
              try {
                accounts?.onEngineEvent(parsed as { type?: unknown; data?: unknown });
              } catch {
                /* account sync must never disturb the event stream */
              }
              try {
                limits?.onEngineEvent(parsed as { type?: unknown; data?: unknown; created?: unknown });
              } catch {
                /* limits must never disturb the event stream */
              }
            }
            if (typeof parsed.type === "string" && parsed.type.startsWith("session.")) {
              const recorded = recordEvent(parsed);
              if (recorded?.duplicate) return; // deduped engine replay — don't re-send
              if (recorded) outbound = JSON.stringify(recorded.event);
            }
          } catch {
            /* malformed frame — forward raw (non-session / non-JSON) */
          }
          // Fan the frame out to attached browsers (with streamOffset on delta
          // events), so clients share one exact offset source with replay.
          broadcastEngineLine(outbound);
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed === "") {
              // Blank line terminates the current frame.
              flushFrame();
              continue;
            }
            if (!trimmed.startsWith("data:")) continue;
            frameData.push(trimmed.slice("data:".length).trim());
          }
        }
        markRecorderLanesUnknown();
      } catch (err) {
        markRecorderLanesUnknown();
        console.warn("[webui] event recorder dropped, reconnecting:", err instanceof Error ? err.message : err);
        // The service may have restarted with a NEW url — re-resolve. Dropping
        // the memo is spawn-free: resolution runs discovery before it can reach
        // ensure() (see server/engineResolver.ts).
        engineResolver.invalidate("event recorder dropped");
        recorderBackoffMs = Math.min(recorderBackoffMs * 2, RECORDER_BACKOFF_MAX_MS);
      }
      await new Promise((r) => setTimeout(r, recorderBackoffMs));
    }
  })();
}

// ---------------------------------------------------------------------------
// Plugin web-UI extensions.
//
// opencode v2 plugins may ship an optional BROWSER half next to their server
// code. The engine lists loaded plugins at GET /plugin ({ location,
// data: PluginInfo[] }). For every LOCAL-source plugin we probe two UI entry
// candidates next to it — `<dir>/ui/main.tsx`, then
// `<dir>/<base>.ui.tsx` — bundle the first that exists with Bun.build into an
// ESM script and serve:
//
//   GET /api/webui/extensions                -> { data: [{ id, url?, domUrl?, source }] }
//   GET /api/webui/extensions/:id/bundle.js  -> text/javascript, no-cache (browser stratum)
//   GET /api/webui/extensions/:id/dom.js     -> text/javascript, no-cache (DOM stratum, spec §7)
//
// `react` (+ `react/jsx-runtime`, `react/jsx-dev-runtime`) are EXTERNAL in
// every bundle — never inlined. The page's index.html carries an import map
// pointing those bare specifiers at /api/webui/vendor/*.js, which re-export
// the app's own React via the window.__opencodeUI bridge (installed at boot,
// re-ensured by the runtime loader before every import). One React instance
// for app and extensions alike: inlining a second copy breaks hooks
// (invalid-hook-call on the first useState). The vendor shims are the only
// copy extensions ever see.
//
// Both routes ride the same session auth as every other /api call (the
// upstream plugin list is fetched with Service.headers) and register BEFORE
// the generic /api passthrough below. `source` in the listing is the bundled
// UI entry path; `url`'s ?v= is that file's mtime so edits bust caches.
// v1 limitation: package/builtin/sdk sources have nothing on disk to bundle
// and are ignored.
//
// USER extension dirs (server/userExtensions.ts) merge into the same
// manifest below — same pipeline, `source: "user:<path>"`.
// ---------------------------------------------------------------------------

type PluginSource =
  | { type: "local"; path: string }
  | { type: "package"; package?: string }
  | { type: "builtin" }
  | { type: "sdk" };

type PluginInfo = {
  id?: string; // absent on status:"failed" entries
  source: PluginSource;
  status: "active" | "failed";
  error?: string;
};

const EXTENSION_LIST_TTL_MS = 5_000;
let uiEntryCache: { at: number; entries: UIEntry[] } | null = null;

// entry path -> bundle, rebuilt only when the entry's mtime moves
const bundleCache = new Map<string, { mtimeMs: number; js: string }>();

function uiEntryCandidates(pluginPath: string): string[] {
  const dir = dirname(pluginPath);
  const base = basename(pluginPath).replace(/\.[^.]+$/, "");
  return [join(dir, "ui", "main.tsx"), join(dir, `${base}.ui.tsx`)];
}

/** Active local plugins' UI entries. Cached 5s; any upstream failure -> []. */
async function discoverUIEntries(): Promise<UIEntry[]> {
  const now = Date.now();
  if (uiEntryCache && now - uiEntryCache.at < EXTENSION_LIST_TTL_MS) {
    return uiEntryCache.entries;
  }
  const entries: UIEntry[] = [];
  try {
    const ep = await serviceEndpoint();
    const upstream = await fetch(`${ep.url}/api/plugin`, { headers: Service.headers(ep) });
    if (!upstream.ok) throw new Error(`GET ${ep.url}/api/plugin -> ${upstream.status}`);
    const body = (await upstream.json()) as { data?: PluginInfo[] };
    for (const plugin of body.data ?? []) {
      // v1: disk sources only. Failed engine-halves still get their UI half
      // served: a plugin can fail to LOAD server-side (missing deps, bad
      // schema) while its UI is perfectly fine — failed entries carry no id,
      // so one is derived from the file basename.
      if (plugin.source.type !== "local") continue;
      const srcPath = plugin.source.path;
      try {
        const fallbackId = basename(srcPath).replace(/\.[^.]+$/, "");
        const entry = uiEntryCandidates(srcPath).find((c) => existsSync(c));
        if (!entry) continue;
        entries.push({
          id: plugin.id ?? fallbackId,
          entry,
          mtimeMs: statSync(entry).mtimeMs,
        });
      } catch (err) {
        console.error(`[webui] plugin "${plugin.id ?? srcPath}" skipped during ui discovery:`, err);
      }
    }
  } catch (err) {
    // Never throw to callers — an unreachable engine just means no extensions.
    console.error("[webui] plugin ui discovery failed:", err instanceof Error ? err.message : err);
  }
  uiEntryCache = { at: now, entries };
  return entries;
}

/**
 * Folder extensions (user > project > shipped, same-id swap) PLUS engine
 * plugin UI halves. Folder ids win collisions: a folder may shadow a
 * plugin's UI — presence on disk is the deliberate override.
 */
async function discoverAllUIEntries(): Promise<UIEntry[]> {
  const pluginEntries = await discoverUIEntries();
  const folderEntries = discoverUserUIEntries();
  if (folderEntries.length === 0) return pluginEntries;
  const ids = new Set(folderEntries.map((e) => e.id));
  const merged = [...folderEntries];
  for (const plugin of pluginEntries) {
    if (ids.has(plugin.id)) {
      warnOnce(`collide:${plugin.id}`, `plugin extension "${plugin.id}" skipped — a folder already owns that id`);
      continue;
    }
    merged.push(plugin);
  }
  return merged;
}

/**
 * Bundled JS for a UI entry, cached by a FOLDER-WIDE source fingerprint so an
 * edit to any module the entry imports costs one rebuild.
 *
 * This used to key on the entry file's mtime alone, which served a stale
 * bundle whenever an extension edited a sibling module (a data layer, a
 * helper, …) without touching its `index.tsx`. That is the whole
 * point of the hot-reload contract being broken, so the key is now the max
 * mtime across the folder — see `folderSourceMtime`.
 */
async function bundleUIEntry(entry: string): Promise<string> {
  const fingerprint = Math.max(statSync(entry).mtimeMs, folderSourceMtime(dirname(entry)));
  const cached = bundleCache.get(entry);
  if (cached && cached.mtimeMs === fingerprint) return cached.js;
  const built = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: false,
    // React is EXTERNAL — never inlined. Extension bundles import the bare
    // specifiers and the page's import map (index.html) resolves them to
    // /api/webui/vendor/*.js, which re-export the app's own React instance.
    // Resolving react to a FILE path here (the old react-from-app plugin)
    // inlined a private second copy -> invalid-hook-call on first useState.
    external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime"],
  });
  const artifact =
    built.outputs.find((o) => o.kind === "entry-point" && o.path.endsWith(".js")) ??
    built.outputs.find((o) => o.path.endsWith(".js"));
  for (const log of built.logs) {
    // Build warnings/errors are the ONLY server-side signal for a broken
    // extension — a failing bundle must never be silent (the page just sees
    // a missing entry). Bun.build failures throw below; warnings print here.
    console.warn(`[webui] extension bundle build (${entry}): ${log.message}`);
  }
  if (!artifact) throw new Error(`bun.build produced no js artifact for ${entry}`);
  const js = await artifact.text();
  bundleCache.set(entry, { mtimeMs: fingerprint, js });
  return js;
}

// ---------------------------------------------------------------------------
// Shared-React vendor shims (import-map targets for external bundles).
//
// Extension bundles import the bare specifiers "react",
// "react/jsx-runtime" and "react/jsx-dev-runtime" (see `external` above).
// The page's import map (index.html) resolves those to these routes, which
// re-export the APP's React instance via the window.__opencodeUI bridge —
// installed at boot (main.tsx) and re-ensured by the runtime loader before
// every bundle import, so the bridge always exists when a shim executes.
// No React code ships in these shims and none is inlined into bundles:
// there is exactly one React instance in the page.
//
// The named-export list is derived from the running app's react copy so it
// stays correct across React upgrades without hand-maintained lists.
// ---------------------------------------------------------------------------

const REACT_NAMED_EXPORTS: string[] = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ns = require("react") as Record<string, unknown>;
    return Object.keys(ns).filter(
      (k) => k !== "default" && k !== "__esModule" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k),
    );
  } catch {
    // Fallback: hooks + primitives an extension could plausibly import.
    return [
      "Children", "Component", "Fragment", "Profiler", "PureComponent", "StrictMode", "Suspense",
      "cache", "cloneElement", "createContext", "createElement", "createRef", "forwardRef",
      "isValidElement", "lazy", "memo", "startTransition", "use", "useCallback", "useContext",
      "useDebugValue", "useDeferredValue", "useEffect", "useId", "useImperativeHandle",
      "useInsertionEffect", "useLayoutEffect", "useMemo", "useReducer", "useRef", "useState",
      "useSyncExternalStore", "useTransition", "version",
    ];
  }
})();

const REACT_VENDOR_JS = `// Shared-React shim: re-exports the app's React (window.__opencodeUI.react).
// Served by the proxy at /api/webui/vendor/react.js (import-map target).
const R = globalThis.__opencodeUI?.react;
if (!R) throw new Error("[webui] React bridge not ready: window.__opencodeUI.react is missing");
export default R;
export const { ${REACT_NAMED_EXPORTS.join(", ")} } = R;
`;

// The automatic JSX transform calls jsx()/jsxs() to build elements. These
// delegate to createElement on the SAME shared instance, so elements and
// hooks always agree on the dispatcher. __source/__self (dev) are stripped.
const JSX_RUNTIME_BODY = `const R = globalThis.__opencodeUI?.react;
if (!R) throw new Error("[webui] React bridge not ready: window.__opencodeUI.react is missing");
export const Fragment = R.Fragment;
function _el(type, props, key) {
  const p = { ...(props || {}) };
  const children = p.children;
  delete p.children;
  delete p.__source;
  delete p.__self;
  if (key !== undefined) p.key = key;
  if (children === undefined) return R.createElement(type, p);
  return Array.isArray(children) ? R.createElement(type, p, ...children) : R.createElement(type, p, children);
}
export function jsx(type, props, key) { return _el(type, props, key); }
export function jsxs(type, props, key) { return _el(type, props, key); }
`;

const REACT_JSX_RUNTIME_VENDOR_JS = `// Shared-React shim for react/jsx-runtime (import-map target).
${JSX_RUNTIME_BODY}`;

const REACT_JSX_DEV_RUNTIME_VENDOR_JS = `// Shared-React shim for react/jsx-dev-runtime (import-map target).
${JSX_RUNTIME_BODY}export function jsxDEV(type, props, key) { return _el(type, props, key); }
`;

function vendorShimFor(path: string): string | null {
  if (path === "/api/webui/vendor/react.js") return REACT_VENDOR_JS;
  if (path === "/api/webui/vendor/react-jsx-runtime.js") return REACT_JSX_RUNTIME_VENDOR_JS;
  if (path === "/api/webui/vendor/react-jsx-dev-runtime.js") return REACT_JSX_DEV_RUNTIME_VENDOR_JS;
  return null;
}

// ---------------------------------------------------------------------------
// Extension manifest push (spec §6: replaces the 8s browser poll).
//
// The proxy watches all three folder sources, rebuilds changed bundles
// (bundleCache is mtime-keyed, so the next bundle.js fetch rebuilds), bumps
// the manifest version, and pushes it over SSE; the page re-imports bundles
// whose ?v= moved and same-id-swaps them in the registry — sub-second, no
// refresh. Delete/move = uninstall (the id vanishes from the manifest and
// the page unregisters it); manifest `disabled: true` = paused.
// ---------------------------------------------------------------------------

type ManifestItem =
  | {
      id: string;
      source: string;
      origin?: UIEntry["origin"];
      name?: string;
      description?: string;
      settings?: unknown;
      requires?: unknown;
      capabilities?: unknown;
      url?: string;
      domUrl?: string;
    }
  | {
      id: string;
      source: string;
      origin?: UIEntry["origin"];
      name?: string;
      description?: string;
      settings?: unknown;
      requires?: unknown;
      capabilities?: unknown;
      disabled: true;
    };

async function buildExtensionManifest(): Promise<ManifestItem[]> {
  // discoverAllUIEntries never throws; upstream failures collapse to [].
  const entries = await discoverAllUIEntries();
  return entries.map((e) => {
    if (e.disabled || (!e.entry && !e.domEntry)) {
      return {
        id: e.id,
        source: e.source ?? e.entry,
        origin: e.origin,
        name: e.name,
        description: e.description,
        ...(e.settings !== undefined ? { settings: e.settings } : {}),
        ...(e.requires !== undefined ? { requires: e.requires } : {}),
        ...(e.capabilities !== undefined ? { capabilities: e.capabilities } : {}),
        disabled: true as const,
      };
    }
    const item: {
      id: string;
      source: string;
      origin?: UIEntry["origin"];
      name?: string;
      description?: string;
      settings?: unknown;
      requires?: unknown;
      capabilities?: unknown;
      url?: string;
      domUrl?: string;
    } = {
      id: e.id,
      source: e.source ?? e.entry,
      origin: e.origin,
      name: e.name,
      description: e.description,
      ...(e.settings !== undefined ? { settings: e.settings } : {}),
      ...(e.requires !== undefined ? { requires: e.requires } : {}),
      ...(e.capabilities !== undefined ? { capabilities: e.capabilities } : {}),
    };
    // Shipped browser stratum loads via the in-repo Vite glob
    // (webui-extensions/index.ts, Vite HMR) — never via a bundle URL, or
    // module side effects run twice and `extension.loaded` fires twice
    // (Bug 2). Omit `url` for shipped origin; a user/project copy shadowing
    // the same id wins discovery with origin user/project, keeps its `url`,
    // and same-id-swaps over the glob copy. DOM stratum (`domUrl`) still
    // serves for shipped: the glob never loads `dom.ts`, so there is no
    // double-load there and omitting it would break shipped DOM extensions.
    if (e.entry && e.origin !== "shipped") {
      item.url = `/api/webui/extensions/${encodeURIComponent(e.id)}/bundle.js?v=${e.mtimeMs}`;
    }
    // DOM stratum (spec §7): its own `?v=` — a `dom.ts` edit changes the
    // manifest JSON, which is what fires the SSE push (no second channel).
    if (e.domEntry && e.domMtimeMs !== undefined) {
      item.domUrl = `/api/webui/extensions/${encodeURIComponent(e.id)}/dom.js?v=${e.domMtimeMs}`;
    }
    return item;
  });
}

let extManifestVersion = 0;
let lastManifestJSON = "";
const extManifestListeners = new Set<(msg: string) => void>();

function broadcastExtensionManifest() {
  const msg = JSON.stringify({ type: "webui.extensions", version: extManifestVersion });
  for (const send of extManifestListeners) send(msg);
  // One SSE per tab: the manifest push also rides the main event stream, so
  // a tab never needs a second live connection for extension hot-reload. The
  // legacy /api/webui/extensions/events route stays for external consumers
  // (documented channel), but core does not connect to it.
  broadcastEngineLine(msg);
}

/**
 * Re-scan and push when the manifest actually changed (edits change ?v=
 * mtimes, adds/removes/disabled-flips change the id set). Returns true on
 * change. Watcher-triggered scans invalidate the TTL caches first so the
 * push is immediate, not up-to-5s late.
 */
async function checkExtensionManifest(immediate: boolean): Promise<boolean> {
  if (immediate) {
    invalidateExtensionCache();
    uiEntryCache = null;
  }
  const manifest = await buildExtensionManifest();
  const json = JSON.stringify(manifest);
  if (json === lastManifestJSON) return false;
  lastManifestJSON = json;
  try {
    const synced = reconcileShippedEnginePlugins(PKG_VERSION);
    if (synced?.detail) dbg("extensions plugin sync:", synced.detail);
  } catch (err) {
    console.warn(
      "[webui] could not update shipped extension engine plugins:",
      err instanceof Error ? err.message : String(err),
    );
  }
  extManifestVersion++;
  dbg("extensions manifest v" + extManifestVersion + ":", manifest.length, "entr(ies)");
  broadcastExtensionManifest();
  return true;
}

const watchedExtRoots = new Set<string>();
let extRescanTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleExtRescan() {
  if (extRescanTimer) return;
  extRescanTimer = setTimeout(() => {
    extRescanTimer = null;
    void checkExtensionManifest(true);
  }, 300); // coalesce save-bursts (edit + manifest.json write land together)
}

function ensureExtWatchers() {
  const attach = (path: string) => {
    if (watchedExtRoots.has(path)) return;
    try {
      const watcher = watch(path, { persistent: false }, () => scheduleExtRescan());
      watcher.on("error", () => {
        // Path deleted (or never existed) — drop it; a later rescan
        // re-attaches when it reappears.
        try {
          watcher.close();
        } catch {
          /* already closed */
        }
        watchedExtRoots.delete(path);
      });
      watchedExtRoots.add(path);
    } catch {
      /* absent path — retry on the next rescan */
    }
  };
  for (const root of extensionSourceRoots()) attach(root);
  // Each extension folder too: a content-only edit (index.tsx bytes,
  // manifest.json `disabled` flip) fires no event on the PARENT root watch
  // (inotify reports only direct-child create/delete/rename there) — without
  // this, edits would wait for the 5s backstop instead of pushing sub-second.
  // discoverUserUIEntries() is TTL-cached, so this sweep is cheap.
  const PREFIX = "webui-extensions:";
  for (const e of discoverUserUIEntries()) {
    const dir = e.entry
      ? dirname(e.entry)
      : e.source?.startsWith(PREFIX)
        ? e.source.slice(PREFIX.length)
        : null;
    if (dir) attach(dir);
  }
}

let extWatcherRunning = false;
/** fs.watch for immediacy + a 5s re-scan for engine-plugin drift and roots. */
function startExtensionWatcher() {
  if (extWatcherRunning) return;
  extWatcherRunning = true;
  ensureExtWatchers();
  void checkExtensionManifest(true); // seed lastManifestJSON + version 1
  setInterval(() => {
    ensureExtWatchers(); // attach to roots that appeared since boot
    void checkExtensionManifest(false);
  }, 5_000).unref?.();
}

// ---------------------------------------------------------------------------
// Boot: CLI flag → auth policy → skill sync → serve → banner.
// ---------------------------------------------------------------------------

/**
 * `setup | update | uninstall | status | stop | restart`: manage the global
 * command + OpenCode lifecycle plugin and exit without starting the server.
 * Setup itself is automatic on first non-dev boot — this is the management
 * surface. `internal:setup` is the hidden handoff `update` calls on the NEW
 * version so it installs its own artifacts.
 */
const SETUP_ACTIONS = new Set([
  "setup",
  "update",
  "uninstall",
  "status",
  "stop",
  "restart",
  "config",
  "testkit",
  "internal:setup",
  "help",
  "--help",
  "-h",
]);
const SETUP_ARGV = process.argv.findIndex((arg) => SETUP_ACTIONS.has(arg));
if (SETUP_ARGV !== -1) {
  process.exit(await runSetupCli(process.argv[SETUP_ARGV], import.meta.url, process.argv.slice(SETUP_ARGV + 1)));
}

/** `--install-skill`: copy the skill and exit without starting the server. */
if (process.argv.includes("--install-skill")) {
  const result = await syncSkill();
  if (result.ok) console.log(`[webui] skill installed at ${result.target}`);
  else console.error(`[webui] skill install failed: ${result.reason}`);
  process.exit(result.ok ? 0 : 1);
}

// Auth policy from config/env (server/config.ts). Sandbox and `auth: "none"`
// disable the login; a reachable unauthenticated bind is warned about, not
// refused (the user may front it with Tailscale/a private network).
const AUTH = resolveAuthPolicy(HOST, {
  mode: SANDBOX() || CONFIG.auth === "none" ? "none" : "password",
  plaintext: CONFIG.envPassword ?? undefined,
  hash: CONFIG.passwordHash ?? undefined,
});
// Operator-controlled Host allowlist — config/env, consulted on every request
// by guardRequest below.
const ALLOWED_HOSTS = resolveAllowedHosts(CONFIG.allowedHosts);
const EXPOSURE = analyzeExposure(CONFIG);
const SECRET = loadSecret();
const SKILL = await syncSkill(); // best-effort — never blocks the banner below it

const PKG_VERSION = packageVersion();

// ---------------------------------------------------------------------------
// R11b — update check + channel detection
//
// The engine has no update route, so the proxy owns this locally: ask the npm
// registry for the latest PUBLISHED version and report which channel we're on.
// The install step meanwhile rides the existing `update` CLI (which resolves
// the latest version and restarts). `isDevCheckout` mirrors server/setup.ts's
// unexported helper; a compiled binary is detected via the `bunfs` scheme.
// ---------------------------------------------------------------------------

const UPDATE_REGISTRY_URL = "https://registry.npmjs.org/opencode-webui/latest";

/** Repo checkout detection — the in-repo `vite.config.ts` is the tell. */
function isDevCheckout(): boolean {
  try {
    return existsSync(fileURLToPath(new URL("../vite.config.ts", import.meta.url)));
  } catch {
    return false;
  }
}

type UpdateChannel = "dev" | "binary" | "published";

function updateChannel(): UpdateChannel {
  if (import.meta.url.includes("bunfs")) return "binary";
  return isDevCheckout() ? "dev" : "published";
}

/**
 * Numeric compare of `x.y.z` versions; a prerelease sorts BELOW its release.
 * Dependency-free (a full semver lib is not worth it for "is there a newer
 * one?"). Ignores build metadata.
 */
function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre = ""] = v.split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums, pre };
  };
  const A = parse(a);
  const B = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (A.nums[i] ?? 0) - (B.nums[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1; // release > prerelease
  if (!B.pre) return -1;
  return A.pre > B.pre ? 1 : -1;
}

interface UpdateCheck {
  current: string;
  latest?: string | null;
  updateAvailable: boolean;
  channel: UpdateChannel;
  /** The registry could not be reached — a soft state, never an error status. */
  unavailable?: boolean;
  error?: string;
}

async function checkWebuiUpdate(): Promise<UpdateCheck> {
  const channel = updateChannel();
  try {
    const res = await fetch(UPDATE_REGISTRY_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`registry responded ${res.status}`);
    const body = (await res.json()) as { version?: unknown };
    const latest = typeof body?.version === "string" ? body.version : null;
    return {
      current: PKG_VERSION,
      latest,
      updateAvailable: !!latest && compareVersions(latest, PKG_VERSION) > 0,
      channel,
    };
  } catch (err) {
    return {
      current: PKG_VERSION,
      updateAvailable: false,
      unavailable: true,
      channel,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Build identity for the footer badge (`GET /api/webui/config` → `build`).
//
// The badge shows a content hash of the whole served tree (`+a3f9c2d`): ANY
// save anywhere produces a new hash, which is what dev needs at a glance.
// `rev`/`dirty`/`changedAt` ride along for tooltips and debugging. npm
// installs have no .git — the tree hash still works there. Hashing is
// skipped unless a cheap mtime sweep sees movement (5s floor either way);
// git failures collapse to nulls, never to errors.
// ---------------------------------------------------------------------------

interface BuildInfo {
  /** Content hash (7 hex) over the source tree: any effective save flips it.
   * Prod badges show the shipped version only; dev appends this hash. */
  tree: string | null;
  rev: string | null;
  dirty: boolean;
  changedAt: number | null;
}

let buildCache: { at: number; mtime: number | null; info: BuildInfo } | null = null;
const BUILD_CACHE_TTL_MS = 5_000;

function gitOut(args: string[]): string | null {
  try {
    const proc = Bun.spawnSync(["git", ...args], { cwd: APP_ROOT });
    if (proc.exitCode !== 0) return null;
    return proc.stdout.toString("utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Every file shaping the served UI (rel paths, sorted). Skips build output,
// dependencies, and dot-dirs. Bounded so a stray huge dir can't stall boot. */
function sourceFiles(): string[] {
  const roots = ["src", "server", "public", "index.html", "vite.config.ts", "package.json"];
  const out: string[] = [];
  const stack = roots.map((r) => join(APP_ROOT, r));
  let seen = 0;
  while (stack.length > 0 && seen < 4000) {
    const p = stack.pop()!;
    seen++;
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const base = basename(p);
      if (base === "node_modules" || base === "dist" || base.startsWith(".")) continue;
      let kids: string[];
      try {
        kids = readdirSync(p);
      } catch {
        continue;
      }
      for (const k of kids) stack.push(join(p, k));
    } else {
      out.push(p);
    }
  }
  return out.sort();
}

function treeFingerprint(): { tree: string | null; mtime: number | null } {
  const files = sourceFiles();
  if (files.length === 0) return { tree: null, mtime: null };
  let newest = 0;
  for (const f of files) {
    try {
      const m = statSync(f).mtimeMs;
      if (m > newest) newest = m;
    } catch {
      /* raced deletion — skip */
    }
  }
  const mtime = Math.floor(newest);
  if (buildCache?.info.tree && buildCache.mtime === mtime) {
    return { tree: buildCache.info.tree, mtime };
  }
  try {
    const hash = createHash("sha256");
    for (const f of files) {
      const rel = f.startsWith(APP_ROOT) ? f.slice(APP_ROOT.length + 1) : f;
      hash.update(rel);
      hash.update("\0");
      try {
        hash.update(readFileSync(f));
      } catch {
        /* raced deletion — path already commits to the digest */
      }
      hash.update("\0");
    }
    return { tree: hash.digest("hex").slice(0, 7), mtime };
  } catch {
    return { tree: null, mtime };
  }
}

function getBuildInfo(): BuildInfo {
  const now = Date.now();
  if (buildCache && now - buildCache.at < BUILD_CACHE_TTL_MS) return buildCache.info;
  const { tree, mtime } = treeFingerprint();
  const rev = gitOut(["rev-parse", "--short=7", "HEAD"]);
  let dirty = false;
  let changedAt: number | null = null;
  if (rev) {
    const st = gitOut(["status", "--porcelain"]);
    dirty = st !== null && st !== "";
    if (!dirty) {
      const ct = gitOut(["log", "-1", "--format=%ct"]);
      if (ct && /^\d+$/.test(ct)) changedAt = Number(ct) * 1000;
    }
  }
  if (changedAt === null) changedAt = mtime;
  const info = { tree, rev, dirty, changedAt };
  buildCache = { at: now, mtime, info };
  return info;
}

// The lifecycle plugin starts a webui when OpenCode loads, so a manual start
// can find the port already held. Probe FIRST and exit before doing any engine
// work — the running instance is the one the user wants. Fingerprint the login
// page (unauthenticated, loopback always allowed) so an unrelated service on
// the port is NOT mistaken for us.
async function existingWebuiOnPort(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/login`, {
      signal: AbortSignal.timeout(1500),
      redirect: "manual",
    });
    if (!res.ok) return false;
    return (await res.text()).includes("opencode webui");
  } catch {
    return false;
  }
}

if (await existingWebuiOnPort(PROXY_PORT)) {
  console.log(`[webui] already running at http://localhost:${PROXY_PORT} — nothing to do`);
  process.exit(0);
}

// Start the OpenCode background service EAGERLY, before serving. The proxy
// already reaches it lazily on the first /api call; doing it at boot means the
// UI is usable the instant the browser opens, and matches `opencode service
// start` (Service.ensure discovers or spawns `opencode serve --service`).
//
// Bounded: an already-running engine resolves instantly, but a cold spawn can
// take seconds and must not hold the banner/port hostage. On timeout we keep
// going and let the recorder/API connect when it is ready. Never fatal: the
// promise is normalized so a rejection can never reach this top-level await.
let ENGINE_LINE = "[webui] engine: starting the opencode background service…";
const engineAttempt = serviceEndpoint().then(
  (ep) => ep,
  (err) => {
    ENGINE_LINE = `[webui] engine: NOT running — ${err instanceof Error ? err.message : String(err)} (start it with \`opencode service start\`)`;
    console.error(ENGINE_LINE);
    return null;
  },
);
const engineDeadline = new Promise<null>((resolve) => setTimeout(() => resolve(null), 6_000));
const engineEndpoint = await Promise.race([engineAttempt, engineDeadline]);
if (engineEndpoint) ENGINE_LINE = `[webui] engine: opencode service at ${engineEndpoint.url}`;

async function handleRequest(
  req: Request,
  bunServer: Server<Record<string, unknown>>,
  opts: { trusted?: boolean; peer?: PeerIdentity } = {},
): Promise<Response | undefined> {
    // A malformed Host that passes the loopback guard can still make
    // `new URL(req.url)` throw (e.g. `localhost:99999`); an unhandled throw
    // here renders Bun's error page WITH the server source — never leak it.
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const method = req.method;
    const path = url.pathname;
    const trusted = opts.trusted === true;
    const peer = opts.peer;

    // DNS-rebinding + cross-origin guard — before ANY route, login included.
    // Link requests arrive already authenticated by the mutual HMAC handshake;
    // they are checked against the over-link deny list instead.
    if (!trusted) {
      const guarded = guardRequest(req, HOST, ALLOWED_HOSTS, CONFIG.trustProxy);
      if (guarded) return guarded;
    } else if (isDeniedOverLink(method, path)) {
      return Response.json({ error: "forbidden over machine link" }, { status: 403 });
    }

    // The unauthenticated surface: login page, login POST, logout, machine
    // pairing and the machine link WebSocket (both authenticate themselves).
    if (method === "GET" && path === "/login") return loginPageResponse(url);
    if (method === "POST" && path === "/api/auth/login") {
      return handleLogin(req, peerIP(req, bunServer, CONFIG.trustProxy), SECRET, AUTH.digest);
    }
    if (method === "GET" && path === "/api/auth/logout") return logoutResponse();
    if (machines) {
      const publicRes = await machines.handlePublicRoute(req, url, bunServer);
      if (publicRes !== null) return publicRes;
    }
    if (limits && path.startsWith("/api/webui/limits/agent/")) {
      const limitsRes = await limits.handleAgentRequest(req, url, bunServer.requestIP(req)?.address ?? "");
      if (limitsRes !== null) return limitsRes;
      return Response.json({ error: "not found" }, { status: 404 });
    }

    // Everything below — /api/* (JSON 401), pages, dist/ static, SSE, and
    // WebSocket upgrades — requires a valid session cookie. A SANDBOX
    // instance (loopback-only, passwordless) skips the gate entirely. The PWA
    // shell is exempt: Chrome fetches the manifest/icons without credentials,
    // so gating them reads as "not installable" (see isPublicPwaAsset).
    if (
      !trusted &&
      AUTH.mode !== "none" &&
      !SANDBOX() &&
      !isAuthed(req, SECRET) &&
      !((method === "GET" || method === "HEAD") && isPublicPwaAsset(path))
    ) {
      return unauthorizedResponse(url);
    }

    if (machines) {
      const machineRes = await machines.handleAuthedRoute(req, url, bunServer, { trusted, peer });
      if (machineRes !== null) {
        if (machineRes && (path === "/api/webui/m" || path.startsWith("/api/webui/m/"))) {
          return await redactResponseForPath(machineRes, path);
        }
        return machineRes;
      }
    }
    if (sharedSettings) {
      const sharedRes = await sharedSettings.handleRequest(req, url, { trusted, ...(peer ? { peer } : {}) });
      if (sharedRes !== null) return sharedRes;
    }
    if (accounts) {
      const accountRes = await accounts.handleRequest(req, url, { trusted, ...(peer ? { peer } : {}) });
      if (accountRes !== null) return accountRes;
    }

    if (method === "GET" && path === "/api/webui/status") {
      try {
        const ep = await serviceEndpoint();
        return Response.json({ ok: true, service: ep.url });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 503 },
        );
      }
    }

    // Proxy metadata: app version + where to report issues.
    if (method === "GET" && path === "/api/webui/config") {
      return Response.json({ version: PKG_VERSION, reportRepo: REPORT_REPO, build: getBuildInfo() });
    }

    // Shared read markers (sessionID -> last-read engine ms). Cookie-gated
    // like every other /api route; a changed POST is pushed to attached
    // browsers as a webui.readState event.
    if (method === "GET" && path === "/api/webui/read-state") {
      return Response.json({ markers: readState?.getMarkers() ?? {} });
    }
    if (method === "POST" && path === "/api/webui/read-state") {
      const body = await readBodyLimited(req, 256 * 1024);
      if (!body.ok) {
        return Response.json(
          { error: body.tooLarge ? "request body too large" : "invalid request body" },
          { status: body.tooLarge ? 413 : 400 },
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const validated = parseMarkersBody(parsed);
      if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });
      if (!readState) return Response.json({ markers: {} });
      const { changed, current } = readState.applyMarkers(validated.markers);
      if (Object.keys(changed).length > 0) {
        broadcastBrowserLine(JSON.stringify({ type: "webui.readState", data: { markers: changed } }));
      }
      return Response.json({ markers: current });
    }

    // Shared session flags ({ settledAt, keptAt } per session). Same cookie
    // gate as every other /api route; changed POSTs push to attached browsers.
    if (method === "GET" && path === "/api/webui/session-flags") {
      return Response.json({ flags: sessionFlags?.getFlags() ?? {} });
    }
    if (method === "POST" && path === "/api/webui/session-flags") {
      const body = await readBodyLimited(req, 256 * 1024);
      if (!body.ok) {
        return Response.json(
          { error: body.tooLarge ? "request body too large" : "invalid request body" },
          { status: body.tooLarge ? 413 : 400 },
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const validated = parseFlagsBody(parsed);
      if (!validated.ok) return Response.json({ error: validated.error }, { status: 400 });
      if (!sessionFlags) return Response.json({ flags: {} });
      const { current } = applySessionFlags(validated.flags);
      return Response.json({ flags: current });
    }

    // Usage limits: state and browser actions (agent tool goes through the
    // loopback-only bridge route above). Timers live in server/limits.ts.
    if (path === "/api/webui/limits/state" || path === "/api/webui/limits/action") {
      const limitsRes = await limits?.handleRequest(req, url);
      if (limitsRes) return limitsRes;
    }

    // Serve/security settings — one file, edited by this UI and the CLI.
    // A dangerous change (unauthenticated + reachable) needs explicit confirm.
    if (method === "GET" && path === "/api/webui/settings") {
      return Response.json(settingsPayload());
    }
    if (method === "PUT" && path === "/api/webui/settings") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const patch = sanitizePatch(body);
      const errors = validatePatch(patch);
      if (errors.length > 0) return Response.json({ error: errors.join("; "), errors }, { status: 400 });
      const pending = analyzeExposure(mergePatch(readFileConfig(), patch));
      const confirm = (body as { confirm?: unknown } | null)?.confirm === true;
      if (pending.level === "danger" && !confirm) {
        return Response.json({ error: "confirmation required", needConfirm: true, exposure: pending }, { status: 409 });
      }
      applyConfigPatch(patch);
      dbg("settings updated:", Object.keys(patch).join(",") || "(no-op)");
      return Response.json(settingsPayload());
    }
    // Restart to apply — spawn the detached `restart` (stop self + start new),
    // after this response has a chance to flush. The socket may drop; the UI
    // treats a dropped response as "restarting".
    if (method === "POST" && path === "/api/webui/settings/restart") {
      const launch = resolveLaunchCommand(import.meta.url);
      setTimeout(() => spawnDetached({ cmd: [...launch.cmd, "restart"], display: "restart" }), 300);
      return Response.json({ ok: true, restarting: true });
    }
    // Anonymous usage telemetry (Settings › Telemetry). Reads/writes the
    // durable opt-out toggle; `WEBUI_TELEMETRY=false` is a hard kill that wins
    // over it (reported as `envDisabled` so the UI can lock the switch). Sits
    // behind the same session auth as every other /api/webui route.
    if (method === "GET" && path === "/api/webui/telemetry") {
      return Response.json(telemetryStatus());
    }
    if (method === "PUT" && path === "/api/webui/telemetry") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      if (typeof (body as { enabled?: unknown } | null)?.enabled !== "boolean") {
        return Response.json({ error: "enabled (boolean) required" }, { status: 400 });
      }
      setTelemetryEnabled((body as { enabled: boolean }).enabled);
      dbg("telemetry:", (body as { enabled: boolean }).enabled ? "enabled" : "disabled");
      return Response.json(telemetryStatus());
    }
    // Product notices — the hub's product-scoped version ("What's New") and
    // announcement feeds, proxied so the browser never talks to the hub (CORS)
    // and every tab shares one cached, fail-open read (server/notices.ts).
    // Public hub reads: no key is sent and nothing about this install leaves
    // the machine. Never gated on the telemetry opt-out (a security notice must
    // reach a telemetry-off user).
    if (method === "GET" && path === "/api/webui/notices") {
      return maybeCompressJson(req, Response.json(await getNotices()), { skip: compressionSkipFor(req, bunServer) });
    }
    // R11b update check — proxy-local (no engine route). Probes the npm registry
    // for the latest published version and reports the running channel. A failed
    // probe answers HTTP 200 with `unavailable:true` so the UI shows a soft
    // state rather than an error (a checkout behind a firewall is normal).
    if (method === "GET" && path === "/api/webui/update/check") {
      return Response.json(await checkWebuiUpdate());
    }
    // R11b update install — spawn the detached `update` (resolve latest version
    // + restart), mirroring the restart handler above. Dev/binary channels log
    // and no-op inside the CLI (see server/setup.ts runUpdate); the response is
    // fire-and-forget either way. Restart to apply stays the route above.
    if (method === "POST" && path === "/api/webui/update") {
      const launch = resolveLaunchCommand(import.meta.url);
      setTimeout(() => spawnDetached({ cmd: [...launch.cmd, "update"], display: "update" }), 300);
      return Response.json({ ok: true, updating: true });
    }

    if (method === "POST" && path === "/api/debug") {
      // Frontend log sink — append to the debug file, never forwarded.
      try {
        const body = (await req.json()) as unknown;
        const lines = Array.isArray(body) ? body : [body];
        void writeDebug(lines);
        dbg("debug log:", lines.length, "line(s) ->", DEBUG_LOG);
        return new Response("ok");
      } catch (err) {
        return Response.json({ error: String(err) }, { status: 400 });
      }
    }

    // Live-event replay — proxy-local (the engine has no such route), serves
    // the recorder's ring buffer so a late-joining browser can catch up.
    if (method === "GET" && path === "/api/webui/replay") {
      const sessionID = url.searchParams.get("sessionID");
      if (!sessionID) return Response.json({ error: "sessionID required" }, { status: 400 });
      const since = url.searchParams.get("since") ?? "";
      const buf = replayBuffers.get(sessionID);
      let events = buf?.events ?? [];
      if (since) {
        const idx = events.findIndex((e) => e.id === since);
        if (idx >= 0) events = events.slice(idx + 1);
      }
      dbg("replay:", sessionID, `${events.length} event(s)`);
      return maybeCompressJson(req, Response.json({ data: events }), { skip: compressionSkipFor(req, bunServer) });
    }

    // Extension manifest — folder entries (user > project > shipped) plus
    // plugin UI halves. Disabled entries ship WITHOUT a url so the page can
    // show them paused without importing anything. Shipped-origin browser
    // entries likewise ship without `url` (Bug 2: the in-repo Vite glob owns
    // them — a bundle URL here would double-load); shadowing user/project
    // copies keep their `url` and same-id-swap. `origin` lets the page tell
    // them apart; shipped `domUrl` still serves (the glob never loads dom).
    if (method === "GET" && path === "/api/webui/extensions") {
      const data = await buildExtensionManifest();
      dbg("extensions list:", data.length, "ui entr(ies)");
      return Response.json({ data, version: extManifestVersion });
    }

    // Pause/resume one folder extension (Settings › Extensions switch). Writes
    // the winning folder's manifest.json `disabled` field — or, for a shipped
    // id, a user-level shadow folder so app updates never clobber the flag —
    // then pushes the manifest so the page unloads the bundle immediately.
    if (method === "POST" && /^\/api\/webui\/extensions\/[^/]+\/state$/.test(path)) {
      const id = decodeURIComponent(path.split("/")[4] ?? "");
      try {
        const body = (await req.json()) as { disabled?: unknown };
        if (typeof body?.disabled !== "boolean") {
          return Response.json({ error: "disabled (boolean) required" }, { status: 400 });
        }
        const result = setExtensionDisabled(id, body.disabled);
        if (!result.ok) return Response.json({ error: result.error }, { status: 400 });
        sharedSettings?.recordExtensionEnabled(id, !body.disabled);
        await checkExtensionManifest(true);
        dbg("extension", id, body.disabled ? "paused" : "enabled");
        return Response.json({ ok: true, version: extManifestVersion, reload: result.reload === true });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 400 },
        );
      }
    }

    // Manifest push channel (spec §6): one event per manifest change plus a
    // hello on subscribe. The page re-fetches the manifest on each event and
    // re-imports only bundles whose ?v= moved. Heartbeat comments keep the
    // stream alive through idle infrastructure.
    if (method === "GET" && path === "/api/webui/extensions/events") {
      const encoder = new TextEncoder();
      let send: ((msg: string) => void) | null = null;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream({
        start(controller) {
          send = (msg: string) => {
            try {
              controller.enqueue(encoder.encode(`data: ${msg}\n\n`));
            } catch {
              /* client gone — cancel() cleans up */
            }
          };
          extManifestListeners.add(send);
          send(JSON.stringify({ type: "webui.extensions", version: extManifestVersion }));
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(`: ping\n\n`));
            } catch {
              /* client gone */
            }
          }, 15_000);
        },
        cancel() {
          if (heartbeat) clearInterval(heartbeat);
          if (send) extManifestListeners.delete(send);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    // Browser-stratum bundle (`bundle.js`) and DOM-stratum bundle
    // (`dom.js`, spec §7) — same mtime-keyed Bun.build pipeline, same
    // no-cache serving. Disabled entries 404 — the page must never import a
    // paused extension.
    if (method === "GET" && /^\/api\/webui\/extensions\/[^/]+\/(bundle|dom)\.js$/.test(path)) {
      const segs = path.split("/");
      const id = decodeURIComponent(segs[4] ?? "");
      const wantDom = (segs[5] ?? "").startsWith("dom");
      try {
        // Resolve through the CURRENT discovery result so removed/expired
        // plugins 404 instead of serving a stale bundle. Disabled entries
        // 404 too — the page must never import a paused extension.
        const found = (await discoverAllUIEntries()).find((e) => e.id === id);
        const entry = wantDom ? found?.domEntry : found?.entry;
        if (!found || found.disabled || !entry || !existsSync(entry)) {
          return Response.json({ error: `unknown extension: ${id}` }, { status: 404 });
        }
        const js = await bundleUIEntry(entry); // throws -> 500 below
        dbg("extensions bundle:", id, wantDom ? "(dom)" : "", `${js.length}b`);
        return new Response(js, {
          headers: { "content-type": "text/javascript", "cache-control": "no-cache" },
        });
      } catch (err) {
        console.error(`[webui] extension bundle "${id}" failed:`, err);
        return Response.json({ error: `bundle failed for ${id}` }, { status: 500 });
      }
    }

    if (path.startsWith("/api/webui/ext/")) {
      const extRes = await dispatchExtRequest(req, url);
      if (extRes) return extRes;
      return Response.json({ error: "unknown extension route" }, { status: 404 });
    }

    // Shared-React vendor shims (import-map targets — see bundleUIEntry).
    // Same session auth as every other /api route (gate above applies);
    // same-origin dynamic imports carry the session cookie. Content is
    // derived from the running app's react copy, so no-cache (tiny files).
    if (method === "GET" && path.startsWith("/api/webui/vendor/")) {
      const js = vendorShimFor(path);
      if (js === null) return Response.json({ error: "unknown vendor module" }, { status: 404 });
      return new Response(js, {
        headers: { "content-type": "text/javascript", "cache-control": "no-cache" },
      });
    }

    // Composer uploads (`/api/webui/uploads`). Same cookie auth gate as the
    // shelf below; handled before the generic /api passthrough.
    {
      const uploadRes = await handleUploadRequest(req, url);
      if (uploadRes) return uploadRes;
    }

    // Core file shelf (`/api/shelf/...`). Security-critical placement: AFTER
    // the auth gate above, BEFORE the generic /api passthrough. The handler
    // serves untrusted files on this origin — read server/shelf.ts before
    // touching the order, and return early for non-shelf paths.
    {
      const shelfRes = handleShelfRequest(req, url);
      if (shelfRes) return shelfRes;
    }

    if (path.startsWith("/api")) {
      if (limits && path.startsWith("/api/session/")) {
        try {
          limits.onProxyRequest(req.method, path);
        } catch {
          /* limits cancellation must never break the proxy */
        }
      }
      const isUpgrade = (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
      if (isUpgrade) {
        try {
          const ep = await serviceEndpoint();
          const headers = Service.headers(ep);
          const upgraded = bunServer.upgrade(req, {
            data: { url: `${ep.url}${path}${url.search}`, headers },
          });
          dbg("ws upgrade:", path);
          if (upgraded) return undefined;
        } catch (err) {
          console.error("[webui] ws upgrade error:", err);
          return Response.json({ error: String(err) }, { status: 502 });
        }
      }
      const t0 = Date.now();
      try {
        // Proxy-stratum request middleware (spec §8): a returned Response
        // short-circuits the passthrough; a returned Request replaces it.
        let activeReq = req;
        const extRewrite = await runExtRequestMiddleware(req);
        if (extRewrite instanceof Response) return extRewrite;
        if (extRewrite instanceof Request) activeReq = extRewrite;
        // A PATCH must never write a redacted credential value back over the real key.
        activeReq = await sanitizeCredentialPatchRequest(activeReq, path);
        // Event stream: serve from the shared recorder subscription instead of
        // opening a per-client engine passthrough (see the fan-out block at the
        // recorder). Still runs through response middleware so the proxy-stratum
        // contract holds — an extension may rewrite the SSE response as it
        // could before. `activeReq.method` mirrors the passthrough's use of the
        // (possibly rewritten) request.
        if (activeReq.method === "GET" && path === "/api/event") {
          return await applyExtResponseMiddleware(serveEventStream(activeReq), req);
        }
        const upMethod = activeReq.method;
        const ep = await serviceEndpoint();
        const headers = Service.headers(ep);
        const upstream: Response = await fetch(`${ep.url}${path}${url.search}`, {
          method: upMethod,
          // Abort the upstream request when the browser client goes away,
          // otherwise streamed responses (SSE) leak one connection per
          // client reconnect until the pool wedges and requests hang.
          signal: activeReq.signal,
          headers: {
            ...headers,
            // Forward only benign client headers. Service.headers must WIN —
            // spreading client headers over them let a client override the
            // engine credential (e.g. its own `authorization`). Also drop
            // spoofable/transport headers the engine should never see.
            ...Object.fromEntries(
              [...activeReq.headers.entries()].filter(([k]) => {
                const name = k.toLowerCase();
                if (FORBIDDEN_CLIENT_HEADERS.has(name)) return false;
                return (
                  !name.startsWith("x-forwarded-") && !name.startsWith("x-opencode-")
                );
              }),
            ),
            // Force identity from the engine: it brotli/gzip-compresses at
            // least the experimental session-log endpoint with a stream the
            // browser fails to decode (BrotliDecompressionError), and
            // compressed SSE would buffer idle heartbeats anyway. Loopback
            // hops gain nothing from compression — never request it.
            "accept-encoding": "identity",
          },
          body: ["GET", "HEAD"].includes(upMethod) ? undefined : activeReq.body,
          redirect: "manual",
        });

        const responseHeaders = new Headers(upstream.headers);
        const contentType = upstream.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream")) {
          responseHeaders.delete("content-encoding");
        }
        dbg("proxy:", method, path, "->", upstream.status, `${Date.now() - t0}ms`);
        // Proxy-stratum response middleware (spec §8): uniform rewriting.
        const proxied = await applyExtResponseMiddleware(
          new Response(upstream.body, {
            status: upstream.status,
            headers: responseHeaders,
          }),
          req,
        );
        // Only the listed secret-carrying routes are buffered and redacted;
        // streams and large answers of every other route pass through.
        const safe = await redactResponseForPath(proxied, path);
        return await maybeCompressJson(req, safe, { skip: compressionSkipFor(req, bunServer) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A client disconnect is not an engine failure — the memo stays valid.
        // Anything else thrown here failed to reach the engine, so drop it and
        // let the next request re-resolve (discovery runs first, spawn-free).
        if (!req.signal.aborted) engineResolver.invalidate(`proxy error: ${message}`);
        console.error("[webui] proxy error:", message);
        return Response.json({ error: message }, { status: 502 });
      }
    }

    // Serve the built frontend when it exists (npm package + compiled binary).
    // Production binaries force NODE_ENV=production via embed-shim; npm users
    // get dist/ in the tarball but run with NODE_ENV unset — detect an
    // installed package (no src/ on disk) vs a dev checkout (vite owns the
    // frontend). Dev with a stale dist/ still goes to vite for HMR.
    const hasDist = existsSync(join(DIST_DIR, "index.html"));
    if (Bun.env.NODE_ENV === "production" || (hasDist && !IS_DEV)) {
      if (method === "GET" || method === "HEAD") {
        const served = await serveStaticRequest(req, path, method, { distDir: DIST_DIR });
        if (served) return served;
      }
      return new Response("not found", { status: 404 });
    }

    return new Response(
      `webui dev server: open the UI at vite (port ${process.env.WEBUI_VITE_PORT ?? 5173})`,
      { status: 200, headers: { "content-type": "text/plain" } },
    );
}

async function openEngineWebSocket(path: string, headers: Record<string, string>): Promise<WebSocket> {
  const ep = await serviceEndpoint();
  const url = ep.url.replace(/^http/, "ws") + path;
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase();
    if (
      name === "host" ||
      name === "connection" ||
      name === "upgrade" ||
      name === "cookie" ||
      name === "authorization" ||
      name === "content-length" ||
      name.startsWith("sec-websocket") ||
      name.startsWith("x-forwarded-") ||
      name.startsWith("x-opencode-")
    ) {
      continue;
    }
    merged[name] = v;
  }
  for (const [k, v] of Object.entries((Service.headers(ep) ?? {}) as Record<string, string>)) {
    merged[k.toLowerCase()] = v;
  }
  return await new Promise<WebSocket>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, { headers: merged } as unknown as string[]);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error("engine websocket connect timeout"));
    }, 10_000);
    timer.unref?.();
    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("engine websocket connect failed"));
    });
    ws.addEventListener("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("engine websocket closed"));
    });
  });
}

machines = createMachines({
  stateFile: machineStatePath(SANDBOX(), PROXY_PORT),
  selfInfo: { version: PKG_VERSION, platform: process.platform, home: homedir() },
  publicUrl: CONFIG.publicUrl,
  bindHost: HOST,
  port: PROXY_PORT,
  trustProxy: CONFIG.trustProxy,
  inviteTtlMs: (() => {
    const raw = process.env.WEBUI_MACHINES_INVITE_TTL_MS;
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  })(),
  handleRequest: (r, s, o) => handleRequest(r, s, o),
  openEngineWebSocket,
  emitEvent: (event) => broadcastEngineLine(JSON.stringify(event)),
  forwardRemoteEvent: (machineId, event) => {
    broadcastBrowserLine(JSON.stringify({ ...event, machine: machineId }));
  },
  hasBrowserClients: hasBrowserEventClients,
  engineHealthy: async () => {
    const ep = resolveEngineOverride() ?? engineResolver.peek();
    if (!ep) return false;
    try {
      const res = await fetch(`${ep.url}/api/info`, {
        headers: Service.headers(ep),
        signal: AbortSignal.timeout(1_500),
      });
      await res.body?.cancel().catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  },
  onPeerLink: (peerId) => {
    sharedSettings?.onPeerLink(peerId);
    accounts?.onPeerLink(peerId);
  },
  onPeerClose: (peerId) => {
    sharedSettings?.onPeerClose(peerId);
    accounts?.onPeerClose(peerId);
  },
  onPeerRemoved: (peerId) => {
    sharedSettings?.onPeerRemoved(peerId);
    accounts?.onPeerRemoved(peerId);
  },
});
const opencodeConfigDir = process.env.WEBUI_OPENCODE_CONFIG_DIR ||
  (SANDBOX() ? join(stateBaseDir(), "opencode-webui", "sandbox-config") : join(xdgConfigHome(), "opencode"));
let engineModelsCache: { at: number; keys: Set<string> } | null = null;
async function engineModelAvailable(ref: { providerID: string; modelID: string }): Promise<boolean | "unknown"> {
  if (!engineModelsCache || Date.now() - engineModelsCache.at > 30_000) {
    try {
      const ep = await serviceEndpoint();
      const res = await fetch(`${ep.url}/api/model`, { headers: Service.headers(ep) });
      if (!res.ok) return "unknown";
      const json = (await res.json()) as { data?: unknown };
      if (!json || typeof json !== "object" || !Array.isArray(json.data)) return "unknown";
      const keys = new Set<string>();
      let validCount = 0;
      for (const raw of json.data) {
        const m = raw && typeof raw === "object" ? raw as { providerID?: unknown; modelID?: unknown } : null;
        if (m && typeof m.providerID === "string" && typeof m.modelID === "string") {
          keys.add(`${m.providerID}/${m.modelID}`);
          validCount++;
        }
      }
      if (json.data.length > 0 && validCount === 0) return "unknown";
      engineModelsCache = { at: Date.now(), keys };
    } catch { return "unknown"; }
  }
  return engineModelsCache.keys.has(`${ref.providerID}/${ref.modelID}`);
}
sharedSettings = createSharedSettings({
  stateFile: sharedSettingsPath(SANDBOX(), PROXY_PORT),
  selfId: () => machines!.getSelfIdentity().id,
  selfName: () => machines!.getSelfIdentity().name,
  listDirectPeers: () => machines!.listDirectPeers(),
  getPeerLinkInfo: (peerId) => machines!.getPeerLinkInfo(peerId),
  peerRequest: (peerId, method, path, body) => machines!.peerRequest(peerId, method, path, body),
  emitEvent: (event) => broadcastEngineLine(JSON.stringify(event)),
  onChange: (detail) => accounts?.onSharedChange(detail),
  extensionManifests: () => discoverUserUIEntries(),
  fileConfig: {
    configDir: opencodeConfigDir,
    extensionDir: globalUserExtensionsDir(),
    applyExtensionEnabled: async (extId, enabled) => {
      const result = setExtensionDisabled(extId, !enabled);
      if (result.ok) await checkExtensionManifest(true);
    },
  },
  engineConfig: {
    configDir: opencodeConfigDir,
    isModelAvailable: engineModelAvailable,
  },
  extKv: {
    declarations: () => sharedKvDeclarations(),
    get: (extId, key) => kvFor(extId).get(key),
    set: async (extId, key, value) => {
      await kvFor(extId).set(key, value);
    },
    del: async (extId, key) => {
      await kvFor(extId).del(key);
    },
  },
  peerItemAllowed: (peerId, id) => !isAccountItemId(id) || (accounts?.allowSharedAccountItemsFrom(peerId) ?? false),
});
setSharedKvHooks({
  onDeclared: (extId) => sharedSettings?.syncExtKvDeclaration(extId),
  onChanged: (extId, key) => sharedSettings?.recordExtKvChange(extId, key),
});
async function accountsEngineRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const ep = await serviceEndpoint();
  const headers = new Headers(init.headers);
  const auth = Service.headers(ep) as Record<string, string>;
  for (const [k, v] of Object.entries(auth)) headers.set(k, v);
  return fetch(`${ep.url}${path}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(15_000),
  });
}
accounts = createAccounts({
  selfId: () => machines!.getSelfIdentity().id,
  selfName: () => machines!.getSelfIdentity().name,
  listDirectPeers: () => machines!.listDirectPeers(),
  getPeerLinkInfo: (peerId) => machines!.getPeerLinkInfo(peerId),
  getPeerSecret: (peerId) => machines!.getPeerSecret(peerId),
  peerRequest: (peerId, method, path, body) => machines!.peerRequest(peerId, method, path, body),
  engineRequest: accountsEngineRequest,
  emitEvent: (event) => broadcastEngineLine(JSON.stringify(event)),
  shared: sharedSettings!,
});
accounts.initialize();
readState = createReadState({ stateFile: readStatePath(SANDBOX(), PROXY_PORT) });
sessionFlags = createSessionFlags({ stateFile: sessionFlagsPath(SANDBOX(), PROXY_PORT) });
limits = createLimits({
  stateFile: limitsStatePath(SANDBOX(), PROXY_PORT),
  bridgeFile: limitsBridgePath(SANDBOX(), PROXY_PORT),
  proxyUrl: `http://127.0.0.1:${PROXY_PORT}`,
  sandbox: SANDBOX(),
  port: PROXY_PORT,
  engineRequest: accountsEngineRequest,
  emitEvent: (event) => broadcastEngineLine(JSON.stringify(event)),
  sessionFlags,
  applyFlags: applySessionFlags,
});

const server: Server<Record<string, unknown>> = Bun.serve({
  port: PROXY_PORT,
  hostname: BIND_HOST,
  // Bun's default idleTimeout (10s) kills any socket silent for 10s. The
  // engine heartbeats /api/event every 15s, so an idle session's connection
  // is guaranteed to die before the next heartbeat — that WAS the "SSE
  // wedge" (instrumented 2026-08-31: bun c#N killed exactly 10s after the
  // last byte, vite never told, browser fuse fired at 20s). It also broke
  // the session.wait long-polls (silent for minutes). Liveness here is
  // owned by engine heartbeats + browser fuse + req.signal aborts — not a
  // socket timer — so disable it.
  idleTimeout: 0,
  fetch(req, bunServer) {
    return handleRequest(req, bunServer, { trusted: false });
  },
  websocket: {
    open(ws) {
      const kind = (ws.data as { kind?: string } | undefined)?.kind;
      if (kind === "machine-link") {
        machines?.onLinkOpen(ws);
        return;
      }
      if (kind === "machine-ws") {
        machines?.onMachineWsOpen(ws);
        return;
      }
      const data = ws.data as unknown as { url: string; headers: Record<string, string>; upstream?: WebSocket; pending?: unknown[] };
      try {
        const upstream = new WebSocket(data.url, { headers: data.headers } as unknown as string[]);
        data.upstream = upstream;
        data.pending = [];
        upstream.onopen = () => {
          const pending = data.pending ?? [];
          data.pending = [];
          for (const msg of pending) upstream.send(msg as Parameters<WebSocket["send"]>[0]);
        };
        upstream.onmessage = (e) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(e.data as string | ArrayBuffer);
        };
        upstream.onclose = () => {
          if (ws.readyState === WebSocket.OPEN) ws.close();
        };
        upstream.onerror = () => {
          if (ws.readyState === WebSocket.OPEN) ws.close();
        };
      } catch (err) {
        console.error("[webui] ws upstream error:", err);
        ws.close();
      }
    },
    message(ws, msg) {
      const kind = (ws.data as { kind?: string } | undefined)?.kind;
      if (kind === "machine-link") {
        machines?.onLinkMessage(ws, msg);
        return;
      }
      if (kind === "machine-ws") {
        machines?.onMachineWsMessage(ws, msg);
        return;
      }
      const data = ws.data as unknown as { upstream?: WebSocket; pending?: unknown[] };
      const upstream = data.upstream;
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(msg);
      else if (upstream && upstream.readyState === WebSocket.CONNECTING) data.pending!.push(msg);
    },
    close(ws, code, reason) {
      const kind = (ws.data as { kind?: string } | undefined)?.kind;
      if (kind === "machine-link") {
        machines?.onLinkClose(ws);
        return;
      }
      if (kind === "machine-ws") {
        machines?.onMachineWsClose(ws);
        return;
      }
      const data = ws.data as unknown as { upstream?: WebSocket };
      data.upstream?.close(code, reason);
    },
  },
});
machines.setServer(server);

// Operator-visible access summary: who the Host guard lets in, so a 403 is
// never a mystery. Loopback + bind host are always allowed; the rest comes
// from WEBUI_ALLOWED_HOSTS.
function describeHosts(): string {
  const parts = ["localhost (loopback always allowed)"];
  const bind = hostnameOf(HOST);
  if (isWildcardHostname(bind)) parts.push(`${HOST} (all interfaces — Host header still checked)`);
  else if (!isLoopbackHostname(bind)) parts.push(bind);
  for (const e of ALLOWED_HOSTS.entries) {
    if (e === "*") parts.push("ANY host (WEBUI_ALLOWED_HOSTS=*)");
    else if (!parts.includes(e)) parts.push(e);
  }
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// Serve/security settings (`/api/webui/settings`).
//
// The config file is the DESIRED state; this process holds the APPLIED state
// (read at boot). GET compares them so the UI can say "restart to apply".
// Values are redacted of any password/hash before they leave the process.
// ---------------------------------------------------------------------------

function sanitizePatch(body: unknown): ConfigPatch {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: ConfigPatch = {};
  if (typeof b.host === "string") patch.host = b.host;
  if (typeof b.port === "number") patch.port = b.port;
  if (b.auth === "password" || b.auth === "none") patch.auth = b.auth;
  if (typeof b.password === "string" && b.password.length > 0) patch.password = b.password;
  if (b.clearPassword === true) patch.clearPassword = true;
  if (Array.isArray(b.allowedHosts) && b.allowedHosts.every((v) => typeof v === "string")) {
    patch.allowedHosts = b.allowedHosts as string[];
  }
  if (typeof b.trustProxy === "boolean") patch.trustProxy = b.trustProxy;
  if (typeof b.autostart === "boolean") patch.autostart = b.autostart;
  if (b.publicUrl === null || typeof b.publicUrl === "string") patch.publicUrl = b.publicUrl as string | null;
  return patch;
}

/** Effective state + provenance + restart delta, safe to send to the browser. */
function settingsPayload() {
  const file = readFileConfig();
  const now = resolveConfig();
  const restartRequired =
    now.host !== CONFIG.host ||
    now.port !== CONFIG.port ||
    (now.auth === "none") !== (CONFIG.auth === "none") ||
    now.passwordHash !== CONFIG.passwordHash ||
    now.envPassword !== CONFIG.envPassword ||
    JSON.stringify(now.allowedHosts) !== JSON.stringify(CONFIG.allowedHosts) ||
    now.trustProxy !== CONFIG.trustProxy;
  // key -> the env var overriding it (name included: "env" alone is a dead end).
  const envPinned: Record<string, string> = {};
  for (const key of Object.keys(CONFIG.sources) as Array<keyof typeof CONFIG.sources>) {
    if (CONFIG.sources[key] !== "env") continue;
    const envVar = ENV_KEYS[key];
    if (envVar) envPinned[key] = envVar;
  }
  return {
    file: redact(file),
    effective: {
      ...redact(now, now.envPassword !== null || now.passwordHash !== null),
      sources: CONFIG.sources,
    },
    runtime: {
      host: HOST,
      port: PROXY_PORT,
      auth: AUTH.mode,
      version: PKG_VERSION,
      configPath: configPath(),
      dev: IS_DEV,
      vitePort: IS_DEV ? Number(process.env.WEBUI_VITE_PORT ?? 5173) : null,
    },
    exposure: analyzeExposure(file),
    restartRequired,
    envPinned,
  };
}

// ---------------------------------------------------------------------------
// Anonymous usage telemetry (`/api/webui/telemetry`).
//
// The status is safe to send to the browser: it exposes only whether sending
// is currently possible, never the key. `envDisabled` lets the UI lock the
// toggle when WEBUI_TELEMETRY=false pins it off. The telemetry module itself
// (server/telemetry.ts) owns the wire format and the allowlist.
// ---------------------------------------------------------------------------

function telemetryStatus() {
  return {
    enabled: telemetryEnabled(),
    envDisabled: telemetryEnvDisabled(),
    /** Would a heartbeat actually be sent right now (release + configured + on)? */
    active: telemetryActive(),
    /** A real release version is running (dev/binary/sandbox are inert). */
    release: releaseVersion() !== null,
    configured: Boolean(telemetryUrl() && telemetryKey()),
    url: telemetryUrl(),
    version: appVersionString(),
    instanceId: telemetryInstanceId(),
  };
}

/**
 * Coarse, non-identifying facts for the next heartbeat. Extension counts come
 * from folder discovery; the session count is a best-effort engine probe that
 * degrades to null. Nothing here is user content — counts and capability flags
 * only.
 */
async function telemetryFacts(): Promise<TelemetryFacts> {
  let entries: UIEntry[] = [];
  try {
    entries = discoverUserUIEntries();
  } catch {
    /* discovery is TTL-cached and never throws, but stay defensive */
  }
  let domExtensions = 0;
  let proxyExtensions = 0;
  for (const entry of entries) {
    if (entry.domEntry) domExtensions++;
    const dir = entry.entry
      ? dirname(entry.entry)
      : entry.domEntry
        ? dirname(entry.domEntry)
        : null;
    if (dir && existsSync(join(dir, "server.ts"))) proxyExtensions++;
  }
  return {
    sessionsCount: await countEngineSessions(),
    extensionsCount: entries.length,
    domExtensions,
    proxyExtensions,
  };
}

/** Best-effort session count (a count only — never titles or content). */
async function countEngineSessions(): Promise<number | null> {
  try {
    const ep = await serviceEndpoint();
    const res = await fetch(`${ep.url}/api/session`, {
      headers: Service.headers(ep),
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? body.data.length : null;
  } catch {
    return null;
  }
}

// First-run setup: the global command + OpenCode lifecycle plugin. A matching
// install is a no-op; the first install (and a refresh after an upgrade) shows
// a one-time notice with the undo.
//
// The pidfile lets `stop`/`restart`/`update` find THIS server — so only the
// managed server may write it; second instances must not. A sandbox is a
// throwaway instance on its own port, and a `bun run dev` proxy (IS_DEV_PROXY)
// is the same shape (:4098 beside the real :4097). Either claiming the shared
// pidfile aims those verbs at the wrong process and orphans the managed webui —
// observed: a dev proxy's stale pidfile made `update` no-op its stop, its
// respawn died on EADDRINUSE against the still-running :4097 server, and
// `update` reported "restarted" while the old version kept serving. Second
// instances are stopped by their own terminal/process.
if (!SANDBOX() && !IS_DEV_PROXY) {
  writePidFile(server.port ?? PROXY_PORT);
  process.on("exit", clearPidFile);
}
const SETUP = ensureSetup({
  entryUrl: import.meta.url,
  port: server.port ?? PROXY_PORT,
  version: PKG_VERSION,
  autostart: CONFIG.autostart,
});

// First-boot banner — the entire onboarding. The generated password is
// printed exactly once and never logged anywhere else.
const displayHost = isLoopbackHostname(HOST === "localhost" ? "localhost" : HOST) ? "localhost" : HOST;
const TELEMETRY_LINE = telemetryEnvDisabled()
  ? "[webui] telemetry: disabled by WEBUI_TELEMETRY"
  : telemetryActive()
    ? `[webui] telemetry: anonymous usage on (${telemetryUrl()}) — turn off in Settings`
    : "[webui] telemetry: off (not a published release, or not configured)";
console.log(
  [
    `[webui] ready → ${CONFIG.publicUrl ?? `http://${displayHost}:${server.port}`}`,
    SANDBOX()
      ? `[webui] sandbox — loopback only, NO password; extensions (scratch): ${globalUserExtensionsDir()}`
      : AUTH.mode === "none"
        ? `[webui] auth: NONE — anyone who can reach this port has full access`
        : `[webui] password: ${
            AUTH.generated ??
            (AUTH.source === "env" ? "from WEBUI_PASSWORD" : AUTH.source === "config" ? "set in config" : "set")
          }`,
    ENGINE_LINE,
    ...(EXPOSURE.level === "ok" ? [] : [`[webui] exposed: ${EXPOSURE.message}`]),
    TELEMETRY_LINE,
    `[webui] hosts: ${describeHosts()}`,
    `[webui] same sessions as your opencode TUI — it's the same engine`,
    `[webui] extensions: drop folders in ${globalUserExtensionsDir()}/<name>/ (index.tsx + manifest.json)`,
    SKILL.ok
      ? `[webui] agent skill installed at ${SKILL.target} (auto-synced each boot)`
      : `[webui] agent skill NOT synced: ${SKILL.reason}`,
    ...(SETUP.message ? SETUP.message.split("\n") : []),
  ].join("\n"),
);
void startEventRecorder();
startExtensionWatcher();
void startExtModules();
limits?.start();

// Anonymous usage telemetry (server/telemetry.ts): opt-out, release-gated and
// fail-open. `initTelemetry` pins the boot version/channel; the heartbeat fires
// once ~45s after boot and every 12h. A dev checkout, a compiled binary and a
// sandbox are all inert by design (see releaseVersion).
initTelemetry({
  version: PKG_VERSION,
  channel: updateChannel(),
  sandbox: SANDBOX(),
  facts: telemetryFacts,
});
startTelemetryHeartbeat((message) => console.log(`[webui] ${message}`));

// Crash-log boot note: if a previous proxy died fatally, its reason is the
// last line of CRASH_LOG — surface it so the next boot (or an agent reading
// the log) sees why without having watched it die.
try {
  if (existsSync(CRASH_LOG)) {
    const lines = readFileSync(CRASH_LOG, "utf8").trim().split("\n").filter((l) => l.length > 0);
    // Entries are multi-line (stacks) — the "last" entry is the last line
    // starting a new timestamped record, not the log's physical last line.
    const heads = lines.filter((l) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(l));
    const last = heads[heads.length - 1] ?? lines[lines.length - 1];
    if (last) console.log(`[webui] previous proxy crash (${heads.length} entr(ies) in ${CRASH_LOG}) — last: ${last.slice(0, 300)}`);
  }
} catch {
  /* observability only — never block boot */
}
