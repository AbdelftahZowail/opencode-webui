import { normalizeAttentionConfig, type AttentionConfig } from "./lib/attention";
import {
  isApplyingSharedRemote,
  registerSharedAdapter,
  setSharedItem,
  validateSharedItemValue,
  type SharedApplyStatus,
  type SharedItemView,
} from "./lib/sharedSettings";

/**
 * How often the transcript repaints while a run is streaming:
 *  - `full`    — every 16ms batch (token by token, TUI parity).
 *  - `relaxed` — at most every ~200ms; progressive text, far fewer renders.
 *  - `off`     — only when a part finishes (`*.ended`).
 * `full` is the default; the others exist for slow phones where per-token
 * re-renders (markdown parse + layout) make the UI feel janky.
 */
export type StreamMode = "full" | "relaxed" | "off";

export type Prefs = {
  showReasoning: boolean;
  showToolDetails: boolean;
  showTimestamps: boolean;
  streamMode: StreamMode;
  /** R12: auto-accept permission requests without a prompt. */
  autoAcceptPermissions: boolean;
  /** R12: render permission requests full-screen instead of inline. */
  permissionFullscreen: boolean;
  /** R12: wrap long lines in the diff viewer. */
  diffWrap: boolean;
  /** R5 attention / notifications config (owned by lib/attention.ts). */
  attention: AttentionConfig;
};

const DEFAULTS: Prefs = {
  showReasoning: true,
  showToolDetails: true,
  showTimestamps: true,
  streamMode: "full",
  autoAcceptPermissions: false,
  permissionFullscreen: false,
  diffWrap: false,
  attention: { enabled: false, notifications: true, sound: true, volume: 0.6 },
};
const STORAGE_KEY = "webui.prefs";
/** Stored-shape marker: v2 drops the old default `showTimestamps: false` once. */
const PREFS_VERSION_KEY = "prefsVersion";
const PREFS_VERSION = 2;

export const STREAM_MODES: readonly StreamMode[] = ["full", "relaxed", "off"];

export const STREAM_MODE_SHORT: Record<StreamMode, string> = {
  full: "Full",
  relaxed: "Relaxed",
  off: "Off",
};

export const STREAM_MODE_DESC: Record<StreamMode, string> = {
  full: "Repaint on every token — smoothest text, most work.",
  relaxed: "Repaint ~5×/sec — progressive text, far less work.",
  off: "Repaint only when a part finishes — least work, text lands in chunks.",
};

/** Cycle full → relaxed → off → full (one control, no dropdown). */
export function nextStreamMode(mode: StreamMode): StreamMode {
  const i = STREAM_MODES.indexOf(mode);
  return STREAM_MODES[(i + 1) % STREAM_MODES.length]!;
}

function load(): Prefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULTS };
    if (parsed[PREFS_VERSION_KEY] !== PREFS_VERSION) {
      // Older versions persisted the whole object, so even users who never
      // touched timestamps carry the old default `false`. Drop it once (the
      // new default true applies) and persist immediately so collectSeed does
      // not see the stale false; after the marker, an explicit off stays off.
      delete parsed.showTimestamps;
      parsed[PREFS_VERSION_KEY] = PREFS_VERSION;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed));
      } catch {
        /* storage full/denied — still use the migrated in-memory value */
      }
    }
    const { [PREFS_VERSION_KEY]: _version, ...stored } = parsed;
    const merged: Prefs = { ...DEFAULTS, ...(stored as Partial<Prefs>) };
    // Guard a hand-edited/garbage value; anything unknown falls back to full.
    if (!STREAM_MODES.includes(merged.streamMode)) merged.streamMode = "full";
    // R5: coerce a stored/partial attention config into a complete, valid one.
    merged.attention = normalizeAttentionConfig(merged.attention);
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
}

let prefs: Prefs = load();
const listeners = new Set<() => void>();

export function getPrefs(): Prefs {
  return { ...prefs };
}

function persist(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...prefs, [PREFS_VERSION_KEY]: PREFS_VERSION }),
    );
  } catch {
    void 0;
  }
}

function notify(): void {
  for (const fn of listeners) fn();
}

const PREF_FIELD_BY_ID: Record<string, Exclude<keyof Prefs, "attention">> = {
  "pref.showReasoning": "showReasoning",
  "pref.showToolDetails": "showToolDetails",
  "pref.showTimestamps": "showTimestamps",
  "pref.streamMode": "streamMode",
  "pref.autoAcceptPermissions": "autoAcceptPermissions",
  "pref.permissionFullscreen": "permissionFullscreen",
  "pref.diffWrap": "diffWrap",
};

const PREF_ID_BY_FIELD: Record<string, string> = Object.fromEntries(
  Object.entries(PREF_FIELD_BY_ID).map(([id, key]) => [key, id]),
);

type AttentionSharedKey = "enabled" | "notifications" | "sound" | "volume";
const ATTENTION_FIELDS: readonly AttentionSharedKey[] = ["enabled", "notifications", "sound", "volume"];
const ATTENTION_FIELD_BY_ID: Record<string, AttentionSharedKey> = {
  "pref.attention.enabled": "enabled",
  "pref.attention.notifications": "notifications",
  "pref.attention.sound": "sound",
  "pref.attention.volume": "volume",
};

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  const prev = prefs;
  prefs = { ...prefs, [key]: value };
  persist();
  notify();
  if (isApplyingSharedRemote()) return;
  if (key === "attention") {
    const prevA = normalizeAttentionConfig(prev.attention);
    const nextA = normalizeAttentionConfig(value);
    for (const field of ATTENTION_FIELDS) {
      if (Object.is(prevA[field], nextA[field])) continue;
      const id = `pref.attention.${field}`;
      if (validateSharedItemValue(id, nextA[field])) void setSharedItem(id, nextA[field]);
    }
    return;
  }
  const itemId = PREF_ID_BY_FIELD[key as string];
  if (itemId && validateSharedItemValue(itemId, value)) {
    void setSharedItem(itemId, value);
  }
}

registerSharedAdapter({
  id: "prefs",
  owns: (id) => id.startsWith("pref."),
  collectSeed: () => {
    const out: Record<string, unknown> = {};
    if (typeof localStorage === "undefined") return out;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return out;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
      const obj = parsed as Record<string, unknown>;
      for (const [id, key] of Object.entries(PREF_FIELD_BY_ID)) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        if (validateSharedItemValue(id, obj[key])) out[id] = obj[key];
      }
      const att = obj.attention;
      if (att && typeof att === "object" && !Array.isArray(att)) {
        const a = att as Record<string, unknown>;
        for (const field of ATTENTION_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(a, field)) continue;
          const id = `pref.attention.${field}`;
          if (validateSharedItemValue(id, a[field])) out[id] = a[field];
        }
      }
    } catch {
      /* unreadable mirror — seed nothing */
    }
    return out;
  },
  localOnlyHints: () => ["pref.autoAcceptPermissions"],
  applyItem: (id, item: SharedItemView): SharedApplyStatus | void => {
    if (id.startsWith("pref.attention.")) {
      const field = ATTENTION_FIELD_BY_ID[id];
      if (!field) return;
      const nextValue = item.deleted ? DEFAULTS.attention[field] : item.value;
      if (!validateSharedItemValue(id, nextValue)) return "incompatible";
      const current = normalizeAttentionConfig(prefs.attention);
      if (Object.is(current[field], nextValue)) return;
      prefs = { ...prefs, attention: { ...current, [field]: nextValue } };
      persist();
      notify();
      return;
    }
    const key = PREF_FIELD_BY_ID[id];
    if (!key) return;
    const nextValue = item.deleted ? DEFAULTS[key] : item.value;
    if (!validateSharedItemValue(id, nextValue)) return "incompatible";
    if (Object.is(prefs[key], nextValue)) return;
    prefs = { ...prefs, [key]: nextValue };
    persist();
    notify();
  },
});

export function subscribePrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
