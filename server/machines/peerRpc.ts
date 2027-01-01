/**
 * Shared paired-machine JSON calls (timeout, JSON parse, offline vs ambiguous
 * transport failure). Used by remote agents now; move.ts's peerJson can switch
 * to createPeerRpc later.
 */

import { jsonInit } from "./engineRpc";

export interface PeerJsonResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
  error: string;
  /** The peer answered offline/503. */
  offline: boolean;
  /** The request did not get an HTTP answer (timeout or link dropped). */
  transport: boolean;
}

export interface PeerRpc {
  postJson: (
    machineId: string,
    path: string,
    body?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<PeerJsonResult>;
}

export function createPeerRpc(
  peerFetch: (machineId: string, path: string, init?: RequestInit) => Promise<Response>,
): PeerRpc {
  async function postJson(
    machineId: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<PeerJsonResult> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let res: Response;
    try {
      res = await peerFetch(machineId, path, {
        ...jsonInit("POST", body, controller.signal),
        ...(opts.signal ? { signal: controller.signal } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        status: 0,
        body: {},
        error: timedOut ? "peer request timed out" : err instanceof Error ? err.message : String(err),
        offline: false,
        transport: true,
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    const text = await res.text().catch(() => "");
    let parsed: Record<string, unknown> = {};
    try {
      const raw: unknown = text ? JSON.parse(text) : {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const offline = res.status === 503 || parsed.offline === true;
    const error =
      (typeof parsed.error === "string" && parsed.error) ||
      (res.ok ? "" : text.slice(0, 300) || "HTTP " + res.status);
    return { ok: res.ok, status: res.status, body: parsed, error, offline, transport: false };
  }
  return { postJson };
}
