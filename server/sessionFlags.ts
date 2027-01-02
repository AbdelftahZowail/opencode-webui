/**
 * Shared per-session sidebar flags: settledAt / keptAt / snoozedUntil /
 * snoozedAt timestamps, stored as one JSON object in the proxy state
 * directory. Max-size pruned, debounced atomic writes, and pushed to browsers
 * as a webui.sessionFlags event.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { stateBaseDir } from "./auth";

export const MAX_SESSION_FLAGS = 5000;

export function sessionFlagsPath(sandbox: boolean, port: number): string {
  const dir = join(stateBaseDir(), "opencode-webui");
  return join(dir, sandbox ? `session-flags.sandbox-${port}.json` : "session-flags.json");
}

export interface SessionFlag {
  settledAt?: number;
  keptAt?: number;
  /** Absolute local epoch ms when a snoozed chat returns to the active list. */
  snoozedUntil?: number;
  /** When the chat was snoozed (for early-wake diagnostics / UI). */
  snoozedAt?: number;
}

const FLAG_KEYS = ["settledAt", "keptAt", "snoozedUntil", "snoozedAt"] as const;

type FlagMap = Record<string, SessionFlag>;
type FlagPatch = Partial<Record<(typeof FLAG_KEYS)[number], number | null>>;

function isSafeSessionKey(key: string): boolean {
  if (key.length === 0 || key.length > 256) return false;
  if (key === "__proto__" || key === "prototype" || key === "constructor") return false;
  if (/[\0\r\n]/.test(key)) return false;
  return true;
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.floor(value));
}

function cleanFlag(raw: unknown): SessionFlag | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: SessionFlag = {};
  for (const key of FLAG_KEYS) {
    if (validTimestamp(r[key])) out[key] = Math.floor(r[key]);
  }
  return out;
}

/** Validate a client `{ flags: Record<sessionID, {settledAt?, keptAt?}> }` body. */
export function parseFlagsBody(
  raw: unknown,
): { ok: true; flags: Record<string, FlagPatch> } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "JSON object required" };
  const record = raw as Record<string, unknown>;
  const flagsRaw = record.flags;
  if (!flagsRaw || typeof flagsRaw !== "object" || Array.isArray(flagsRaw)) {
    return { ok: false, error: "flags (object) required" };
  }
  const flags: Record<string, FlagPatch> = {};
  for (const [id, value] of Object.entries(flagsRaw as Record<string, unknown>)) {
    if (!isSafeSessionKey(id)) return { ok: false, error: "invalid flag session id" };
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, error: `invalid flags for ${id}` };
    }
    const patchRaw = value as Record<string, unknown>;
    const patch: FlagPatch = {};
    for (const key of FLAG_KEYS) {
      if (!(key in patchRaw)) continue;
      const v = patchRaw[key];
      if (v === null) patch[key] = null;
      else if (validTimestamp(v)) patch[key] = Math.floor(v);
      else return { ok: false, error: `invalid ${key} for ${id}` };
    }
    flags[id] = patch;
  }
  return { ok: true, flags };
}

export interface SessionFlagsManager {
  getFlags: () => FlagMap;
  applyFlags: (incoming: Record<string, FlagPatch>) => { changed: FlagMap; current: FlagMap };
}

export function createSessionFlags(opts: { stateFile: string; debounceMs?: number }): SessionFlagsManager {
  const debounceMs = opts.debounceMs ?? 200;
  const state: FlagMap = {};
  let writeTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    const parsed: unknown = JSON.parse(readFileSync(opts.stateFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!isSafeSessionKey(id)) continue;
        const clean = cleanFlag(value);
        if (clean && FLAG_KEYS.some((key) => clean[key] !== undefined)) state[id] = clean;
      }
      prune(state);
    }
  } catch {
    /* absent or corrupt — start empty */
  }

  function prune(map: FlagMap): void {
    const ids = Object.keys(map);
    if (ids.length <= MAX_SESSION_FLAGS) return;
    const freshness = (flag: SessionFlag | undefined): number => {
      if (!flag) return 0;
      return Math.max(
        flag.settledAt ?? 0,
        flag.keptAt ?? 0,
        flag.snoozedAt ?? 0,
        flag.snoozedUntil ?? 0,
      );
    };
    ids.sort((a, b) => freshness(map[b]) - freshness(map[a]));
    for (const id of ids.slice(MAX_SESSION_FLAGS)) delete map[id];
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
      console.error("[webui] could not write session-flags:", err instanceof Error ? err.message : err);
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
    getFlags() {
      const out: FlagMap = {};
      for (const [id, flag] of Object.entries(state)) out[id] = { ...flag };
      return out;
    },
    applyFlags(incoming) {
      const changed: FlagMap = {};
      let any = false;
      for (const [id, patch] of Object.entries(incoming)) {
        if (!isSafeSessionKey(id)) continue;
        const prev = state[id] ?? {};
        const next: SessionFlag = { ...prev };
        for (const key of FLAG_KEYS) {
          if (!(key in patch)) continue;
          const value = patch[key];
          if (value === null || value === undefined) delete next[key];
          else if (validTimestamp(value)) next[key] = Math.floor(value);
        }
        const before = JSON.stringify(prev);
        const after = JSON.stringify(next);
        if (before === after) continue;
        if (!FLAG_KEYS.some((key) => next[key] !== undefined)) delete state[id];
        else state[id] = next;
        changed[id] = { ...(state[id] ?? {}) };
        any = true;
      }
      if (any) {
        prune(state);
        scheduleWrite();
      }
      const current: FlagMap = {};
      for (const [id, flag] of Object.entries(state)) current[id] = { ...flag };
      return { changed, current };
    },
  };
}
