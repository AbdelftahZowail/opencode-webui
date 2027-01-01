/**
 * OpenTunnel fallback for machine connections.
 *
 * Off by default; started only by an explicit logged-in click. It runs a
 * tiny loopback listener that serves ONLY /api/webui/machines/pair and
 * /api/webui/machines/link, and exposes that listener through OpenTunnel's
 * hosted blind-TLS relay. WebUI pages, login and everything else are never
 * reachable through the tunnel. Links made through it are marked unencrypted
 * for sensitive features (.env, keys, accounts).
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import type { NetworkMode } from "./network";
import { networkModeLabel, networkRefusal } from "./network";

type BunServer = Server<Record<string, unknown>>;
type BunWs = ServerWebSocket<Record<string, unknown>>;

export type TunnelState = "off" | "starting" | "on" | "error";

export interface TunnelStatus {
  state: TunnelState;
  url: string | null;
  error: string | null;
  stage: string | null;
  /** False while the machine's network mode refuses OpenTunnel. */
  allowed: boolean;
}

export interface TunnelHost {
  stateFile: string;
  getMode: () => NetworkMode;
  handlePair: (req: Request, srv: BunServer, tunnel: boolean) => Promise<Response>;
  linkHooks: {
    open: (ws: BunWs) => void;
    message: (ws: BunWs, data: unknown) => void;
    close: (ws: BunWs) => void;
  };
  notify: () => void;
}

export interface TunnelManager {
  /** Starts in the background (returns "starting" at once). */
  start: () => TunnelStatus;
  stop: (reason?: string) => Promise<TunnelStatus>;
  status: () => TunnelStatus;
  url: () => string | null;
  dispose: () => Promise<void>;
}

interface TunnelRun {
  seq: number;
  abort: AbortController;
  client: any;
  store: any;
  listener: BunServer;
  connection: any;
  route: string;
  dataHome: string;
  profile: string;
  stopping: boolean;
  cleaned: boolean;
  promise: Promise<void>;
}

interface PendingIdentity {
  id: string;
  hostname: string;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "OpenTunnel error");
}

function profileFor(stateFile: string): string {
  const base = stateFile.split("/").pop() || "machines.json";
  return base.replace(/\.json$/i, "").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 60) || "machines";
}

function dataHomeFor(stateFile: string): string {
  return join(dirname(stateFile), "opentunnel-data");
}

function apiBase(): string {
  return process.env.OPENTUNNEL_API || "https://opentunnel.xyz";
}

function readPending(dataHome: string, profile: string): { pending: PendingIdentity; token: string } | null {
  try {
    const dir = join(dataHome, "opentunnel", profile);
    const pending = JSON.parse(readFileSync(join(dir, "pending.json"), "utf8")) as Record<string, unknown>;
    const token = readFileSync(join(dir, "token"), "utf8").trim();
    if (typeof pending.id !== "string" || pending.id.length === 0 || !token) return null;
    return { pending: { id: pending.id, hostname: String(pending.hostname ?? "") }, token };
  } catch {
    return null;
  }
}

export function createTunnel(host: TunnelHost): TunnelManager {
  const profile = profileFor(host.stateFile);
  const dataHome = dataHomeFor(host.stateFile);
  let state: TunnelState = "off";
  let url: string | null = null;
  let error: string | null = null;
  let stage: string | null = null;
  let run: TunnelRun | null = null;
  let seqCounter = 0;
  let disposed = false;

  function status(): TunnelStatus {
    return {
      state,
      url,
      error,
      stage,
      allowed: host.getMode() === "all",
    };
  }

  function setState(next: TunnelState, opts: { url?: string | null; error?: string | null; stage?: string | null } = {}): void {
    const nextUrl = opts.url === undefined ? url : opts.url;
    const nextError = opts.error === undefined ? error : opts.error;
    const nextStage = opts.stage === undefined ? stage : opts.stage;
    if (state === next && url === nextUrl && error === nextError && stage === nextStage) return;
    state = next;
    url = nextUrl;
    error = nextError;
    stage = nextStage;
    host.notify();
  }

  async function cleanupRun(r: TunnelRun, removeTunnel: boolean): Promise<void> {
    if (r.cleaned) return;
    r.cleaned = true;
    try {
      r.listener.stop(true);
    } catch {
      /* already stopped */
    }
    try {
      if (r.connection) await r.connection.close();
    } catch {
      /* already closed */
    }
    if (removeTunnel) {
      try {
        await r.client.tunnel.remove({ profile });
      } catch {
        /* identity absent or relay unreachable */
      }
      try {
        const pending = readPending(r.dataHome, r.profile);
        if (pending) {
          await fetch(`${apiBase().replace(/\/+$/, "")}/api/tunnel/${encodeURIComponent(pending.pending.id)}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${pending.token}` },
            signal: AbortSignal.timeout(10_000),
          }).catch(() => undefined);
        }
      } catch {
        /* ignore */
      }
      try {
        await r.store.remove(r.profile);
      } catch {
        /* ignore */
      }
    }
    try {
      await r.client.dispose();
    } catch {
      /* ignore */
    }
  }

  function start(): TunnelStatus {
    if (disposed) return status();
    const mode = host.getMode();
    if (mode !== "all") {
      setState("error", { error: `OpenTunnel is refused with ${networkModeLabel(mode)}`, url: null, stage: null });
      return status();
    }
    if (state === "on" || state === "starting" || run) return status();
    const seq = ++seqCounter;
    const abort = new AbortController();
    setState("starting", { url: null, error: null, stage: "Opening tunnel…" });

    const thisRun: TunnelRun = {
      seq,
      abort,
      client: null,
      store: null,
      listener: null as unknown as BunServer,
      connection: null,
      route: randomBytes(8).toString("hex"),
      dataHome,
      profile,
      stopping: false,
      cleaned: false,
      promise: Promise.resolve(),
    };
    run = thisRun;

    thisRun.promise = (async () => {
      try {
        const { create, OpenTunnelStorage } = await import("@opentunnel/client");
        const store = OpenTunnelStorage.xdg({
          env: { XDG_DATA_HOME: dataHome } as NodeJS.ProcessEnv,
        });
        const client = create({ store });
        thisRun.store = store;
        thisRun.client = client;

        const listener: BunServer = Bun.serve<Record<string, unknown>>({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 0,
          async fetch(req, srv) {
            let urlPath = "";
            try {
              urlPath = new URL(req.url).pathname;
            } catch {
              return Response.json({ error: "bad request" }, { status: 400 });
            }
            if (urlPath === "/api/webui/machines/pair") {
              if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
              return host.handlePair(req, srv as unknown as BunServer, true);
            }
            if (urlPath === "/api/webui/machines/link") {
              if (req.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
              const currentMode = host.getMode();
              if (currentMode !== "all") {
                return Response.json({ error: networkRefusal(currentMode) }, { status: 403 });
              }
              if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
                return Response.json({ error: "websocket required" }, { status: 426 });
              }
              const ok = srv.upgrade(req, {
                data: { kind: "machine-link", tunnel: true, address: "tunnel" },
              });
              if (!ok) return Response.json({ error: "websocket upgrade failed" }, { status: 400 });
              return undefined;
            }
            return Response.json({ error: "not found" }, { status: 404 });
          },
          websocket: {
            open(ws) {
              host.linkHooks.open(ws as unknown as BunWs);
            },
            message(ws, msg) {
              host.linkHooks.message(ws as unknown as BunWs, msg);
            },
            close(ws) {
              host.linkHooks.close(ws as unknown as BunWs);
            },
          },
        });
        thisRun.listener = listener;
        if (run !== thisRun || abort.signal.aborted || host.getMode() !== "all") return;

        const connection = await client.tunnel.connect({
          profile,
          routes: { [thisRun.route]: `127.0.0.1:${listener.port}` },
          signal: abort.signal,
          onRouteConflict: "fail",
          onEvent: (event: any) => {
            if (run !== thisRun || abort.signal.aborted) return;
            if (event?.type === "connecting") setState(state === "on" ? state : "starting", { stage: "Connecting…" });
            else if (event?.type === "reconnecting") setState(state === "on" ? state : "starting", { stage: "Reconnecting…" });
            else if (event?.type === "connected") setState(state === "on" ? state : "starting", { stage: null });
            else if (event?.type === "route-conflict") setState(state === "on" ? state : "starting", { stage: "Route conflict" });
          },
        });
        if (run !== thisRun || abort.signal.aborted || host.getMode() !== "all") {
          try {
            await connection.close();
          } catch {
            /* ignore */
          }
          return;
        }
        thisRun.connection = connection;
        const publicUrl = connection.urls?.[thisRun.route] ?? null;
        if (!publicUrl) throw new Error("OpenTunnel returned no address");
        setState("on", { url: publicUrl, error: null, stage: null });
        try {
          await connection.closed;
          if (run === thisRun && !thisRun.stopping) {
            setState("error", { url: null, error: "OpenTunnel stopped", stage: null });
          }
        } catch (err) {
          if (run === thisRun && !thisRun.stopping) {
            setState("error", { url: null, error: errorMessage(err), stage: null });
          }
        }
      } catch (err) {
        if (run === thisRun && !thisRun.stopping && !abort.signal.aborted) {
          setState("error", { url: null, error: errorMessage(err), stage: null });
        }
      } finally {
        if (run === thisRun) {
          run = null;
          const finalError = error;
          await cleanupRun(thisRun, false);
          if ((state as TunnelState) === "starting") {
            setState("error", { url: null, error: finalError ?? "OpenTunnel stopped", stage: null });
          }
        }
      }
    })();

    return status();
  }

  async function stop(reason?: string): Promise<TunnelStatus> {
    const current = run;
    run = null;
    seqCounter++;
    if (current) {
      current.stopping = true;
      current.abort.abort(new Error(reason ?? "stopped"));
    }
    setState("off", { url: null, error: null, stage: null });
    if (current) {
      await Promise.race([
        current.promise.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 15_000);
          t.unref?.();
        }),
      ]);
      await cleanupRun(current, true);
    } else {
      // Remove any stale stored identity from an earlier stop/error.
      try {
        const { create, OpenTunnelStorage } = await import("@opentunnel/client");
        const store = OpenTunnelStorage.xdg({ env: { XDG_DATA_HOME: dataHome } as NodeJS.ProcessEnv });
        const client = create({ store });
        try {
          await client.tunnel.remove({ profile });
        } catch {
          /* nothing stored */
        }
        const pending = readPending(dataHome, profile);
        if (pending) {
          await fetch(`${apiBase().replace(/\/+$/, "")}/api/tunnel/${encodeURIComponent(pending.pending.id)}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${pending.token}` },
            signal: AbortSignal.timeout(10_000),
          }).catch(() => undefined);
        }
        await store.remove(profile).catch(() => undefined);
        await client.dispose().catch(() => undefined);
      } catch {
        /* ignore */
      }
    }
    return status();
  }

  async function dispose(): Promise<void> {
    disposed = true;
    await stop("proxy shutting down");
  }

  function currentUrl(): string | null {
    return state === "on" ? url : null;
  }

  return { start, stop, status, url: currentUrl, dispose };
}
