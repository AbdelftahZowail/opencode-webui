/**
 * Shared local-engine REST helpers for machine features (remote agents now;
 * move.ts can switch to this client later). The optional internal header is
 * the move manager's per-boot secret that lets its own engine calls bypass the
 * moved-away session route guard.
 */

import { readBodyLimited } from "./transport";

export interface EngineJsonResult {
  status: number;
  ok: boolean;
  data: unknown;
  text: string;
}

export interface EngineRpcOptions {
  internalHeader?: string;
}

export function jsonInit(method: string, body?: unknown, signal?: AbortSignal): RequestInit {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json" },
    ...(signal ? { signal } : {}),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  return init;
}

export function unwrapData(data: unknown): unknown {
  if (data && typeof data === "object" && !Array.isArray(data) && "data" in data) {
    return (data as Record<string, unknown>).data;
  }
  return data;
}

export function shortError(res: { data: unknown; text: string; status: number }): string {
  if (res.data && typeof res.data === "object" && !Array.isArray(res.data)) {
    const d = res.data as Record<string, unknown>;
    if (typeof d.error === "string" && d.error) return d.error;
    if (typeof d.message === "string" && d.message) return d.message;
  }
  return res.text.slice(0, 300) || "HTTP " + res.status;
}

export async function readJsonObject(
  req: Request,
  maxBytes = 256 * 1024,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const raw = await readBodyLimited(req, maxBytes);
  if (!raw.ok) {
    return {
      ok: false,
      response: Response.json(
        { error: raw.tooLarge ? "request body too large" : "invalid request body" },
        { status: raw.tooLarge ? 413 : 400 },
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = raw.text ? JSON.parse(raw.text) : {};
  } catch {
    return { ok: false, response: Response.json({ error: "invalid JSON body" }, { status: 400 }) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: Response.json({ error: "JSON object body required" }, { status: 400 }) };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export function str(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface EngineRpc {
  request: (path: string, init?: RequestInit) => Promise<Response>;
  json: (path: string, init?: RequestInit) => Promise<EngineJsonResult>;
  sessionInfo: (sessionID: string) => Promise<Record<string, unknown> | null>;
  messagePage: (sessionID: string, cursor?: string | null) => Promise<{ ok: boolean; messages: Array<Record<string, unknown>>; next: string | null }>;
  inbox: (sessionID: string) => Promise<{ ok: boolean; items: Array<Record<string, unknown>> }>;
  activeIds: () => Promise<Set<string>>;
  agents: (folder?: string | null) => Promise<Array<{ id: string; name: string }>>;
  models: (
    folder: string,
    wanted?: { providerID: string; modelID: string } | null,
    attempts?: number,
  ) => Promise<Array<{ providerID: string; modelID: string; enabled: boolean }>>;
  defaultModel: (folder: string, attempts?: number) => Promise<unknown>;
  projectList: () => Promise<unknown>;
}

export function createEngineRpc(
  localRequest: (path: string, init?: RequestInit) => Promise<Response>,
  opts: EngineRpcOptions = {},
): EngineRpc {
  function request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!opts.internalHeader) return localRequest(path, init);
    const headers = new Headers(init.headers);
    headers.set("x-webui-move-internal", opts.internalHeader);
    return localRequest(path, { ...init, headers });
  }

  async function json(path: string, init: RequestInit = {}): Promise<EngineJsonResult> {
    const res = await request(path, init);
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, data, text };
  }

  async function sessionInfo(sessionID: string): Promise<Record<string, unknown> | null> {
    const res = await json("/api/session/" + encodeURIComponent(sessionID));
    if (!res.ok) return null;
    const info = unwrapData(res.data);
    return info && typeof info === "object" && !Array.isArray(info)
      ? (info as Record<string, unknown>)
      : null;
  }

  async function messagePage(sessionID: string, cursor?: string | null): Promise<{ ok: boolean; messages: Array<Record<string, unknown>>; next: string | null }> {
    const qs = "limit=200" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "&order=desc");
    const res = await json("/api/session/" + encodeURIComponent(sessionID) + "/message?" + qs);
    if (!res.ok) return { ok: false, messages: [], next: null };
    const raw = res.data && typeof res.data === "object" && !Array.isArray(res.data) ? (res.data as Record<string, unknown>) : {};
    const list = unwrapData(raw);
    const cur = raw.cursor && typeof raw.cursor === "object" && !Array.isArray(raw.cursor) ? (raw.cursor as Record<string, unknown>) : {};
    const messages = Array.isArray(list) ? list.filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m)) : [];
    return { ok: true, messages, next: typeof cur.next === "string" && cur.next ? cur.next : null };
  }

  async function inbox(sessionID: string): Promise<{ ok: boolean; items: Array<Record<string, unknown>> }> {
    const res = await json("/api/session/" + encodeURIComponent(sessionID) + "/inbox");
    if (!res.ok) return { ok: false, items: [] };
    const data = unwrapData(res.data);
    if (!Array.isArray(data)) return { ok: false, items: [] };
    return {
      ok: true,
      items: data.filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m)),
    };
  }

  async function activeIds(): Promise<Set<string>> {
    const res = await json("/api/session/active");
    if (!res.ok) return new Set();
    const data = unwrapData(res.data);
    const map = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    return new Set(Object.keys(map));
  }

  async function agents(folder?: string | null): Promise<Array<{ id: string; name: string }>> {
    const url = "/api/agent" + (folder ? "?location[directory]=" + encodeURIComponent(folder) : "");
    const res = await json(url);
    if (!res.ok) return [];
    const list = unwrapData(res.data);
    if (!Array.isArray(list)) return [];
    const out: Array<{ id: string; name: string }> = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.id !== "string" || !r.id) continue;
      out.push({ id: r.id, name: typeof r.name === "string" ? r.name : r.id });
    }
    return out;
  }

  function modelListFrom(data: unknown): Array<{ providerID: string; modelID: string; enabled: boolean }> {
    const list = unwrapData(data);
    if (!Array.isArray(list)) return [];
    const out: Array<{ providerID: string; modelID: string; enabled: boolean }> = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const providerID = typeof r.providerID === "string" ? r.providerID : "";
      const modelID = typeof r.modelID === "string" ? r.modelID : typeof r.id === "string" ? r.id : "";
      if (!providerID || !modelID) continue;
      out.push({ providerID, modelID, enabled: r.enabled !== false });
    }
    return out;
  }

  async function models(
    folder: string,
    wanted?: { providerID: string; modelID: string } | null,
    attempts = 10,
  ): Promise<Array<{ providerID: string; modelID: string; enabled: boolean }>> {
    const loc = encodeURIComponent(folder);
    const list: Array<{ providerID: string; modelID: string; enabled: boolean }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < attempts; i++) {
      const res = await json("/api/model?location[directory]=" + loc);
      if (res.ok) {
        for (const m of modelListFrom(res.data)) {
          if (!m.enabled) continue;
          const key = m.providerID + "/" + m.modelID;
          if (seen.has(key)) continue;
          seen.add(key);
          list.push(m);
        }
      }
      if (wanted && list.some((m) => m.providerID === wanted.providerID && m.modelID === wanted.modelID)) break;
      await sleep(250);
    }
    return list;
  }

  async function defaultModel(folder: string, attempts = 8): Promise<unknown> {
    const loc = encodeURIComponent(folder);
    for (let i = 0; i < attempts; i++) {
      const res = await json("/api/model/default?location[directory]=" + loc);
      if (res.ok) {
        const def = unwrapData(res.data);
        if (def) return def;
      }
      await sleep(250);
    }
    return null;
  }

  async function projectList(): Promise<unknown> {
    const res = await json("/api/project");
    return res.ok ? res.data : [];
  }

  return { request, json, sessionInfo, messagePage, inbox, activeIds, agents, models, defaultModel, projectList };
}
