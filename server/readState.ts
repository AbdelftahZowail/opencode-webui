/**
 * Shared session read markers (sessionID -> last-read ms, compared against
 * engine `updated` timestamps). Stored as one JSON object in the proxy state
 * directory; max-merge never moves a marker backwards, pruned to the 5000
 * newest entries, debounced atomic writes.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { stateBaseDir } from "./auth";
import { join } from "node:path";

export const MAX_READ_MARKERS = 5000;

export function readStatePath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `read-state.sandbox-${port}.json` : "read-state.json");
}

type Markers = Record<string, number>;

function isSafeSessionKey(key: string): boolean {
  if (key.length === 0 || key.length > 256) return false;
  if (key === "__proto__" || key === "prototype" || key === "constructor") return false;
  if (/[\0\r\n]/.test(key)) return false;
  return true;
}

function validMarker(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.floor(value));
}

/** Validate a client-supplied `{ markers: Record<string, number> }` value. */
export function parseMarkersBody(raw: unknown): { ok: true; markers: Markers } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "JSON object required" };
  const record = raw as Record<string, unknown>;
  const markersRaw = record.markers;
  if (!markersRaw || typeof markersRaw !== "object" || Array.isArray(markersRaw)) {
    return { ok: false, error: "markers (object) required" };
  }
  const markers: Markers = {};
  for (const [id, value] of Object.entries(markersRaw as Record<string, unknown>)) {
    if (!isSafeSessionKey(id)) return { ok: false, error: "invalid marker session id" };
    if (!validMarker(value)) return { ok: false, error: `invalid marker value for ${id}` };
    markers[id] = Math.floor(value);
  }
  return { ok: true, markers };
}

export interface ReadStateManager {
  getMarkers: () => Markers;
  /**
   * Max-merge incoming markers. Returns the subset that actually advanced
   * and the full current map.
   */
  applyMarkers: (incoming: Markers) => { changed: Markers; current: Markers };
}

export function createReadState(opts: { stateFile: string; debounceMs?: number }): ReadStateManager {
  const debounceMs = opts.debounceMs ?? 200;
  const state: Markers = {};
  let writeTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    const parsed: unknown = JSON.parse(readFileSync(opts.stateFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!isSafeSessionKey(id) || !validMarker(value)) continue;
        state[id] = Math.floor(value);
      }
      prune(state);
    }
  } catch {
    /* absent or corrupt — start empty */
  }

  function prune(map: Markers): void {
    const ids = Object.keys(map);
    if (ids.length <= MAX_READ_MARKERS) return;
    ids.sort((a, b) => map[b]! - map[a]!);
    for (const id of ids.slice(MAX_READ_MARKERS)) delete map[id];
  }

  function writeNow(): void {
    const dir = dirname(opts.stateFile);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* best effort */
      }
    } catch {
      /* best effort */
    }
    const tmp = `${opts.stateFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        /* best effort */
      }
      renameSync(tmp, opts.stateFile);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      console.error("[webui] could not write read-state:", err instanceof Error ? err.message : err);
    }
  }

  function scheduleWrite(): void {
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      writeNow();
    }, debounceMs);
    writeTimer.unref?.();
  }

  return {
    getMarkers() {
      return { ...state };
    },
    applyMarkers(incoming) {
      const changed: Markers = {};
      let any = false;
      for (const [id, value] of Object.entries(incoming)) {
        if (!isSafeSessionKey(id) || !validMarker(value)) continue;
        const ms = Math.floor(value);
        if (ms > (state[id] ?? 0)) {
          state[id] = ms;
          changed[id] = ms;
          any = true;
        }
      }
      if (any) {
        prune(state);
        scheduleWrite();
      }
      return { changed, current: { ...state } };
    },
  };
}
