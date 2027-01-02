/**
 * Pure helpers for recognizing a provider usage-limit stop and reading a reset
 * time out of the provider's error / Retry-After text. Never invents a time:
 * anything ambiguous returns null and the UI asks the user to pick one.
 */

export interface LimitErrorLike {
  type?: unknown;
  message?: unknown;
  status?: unknown;
}

const LIMIT_MESSAGE_RE =
  /rate[\s_-]?limit|too many requests|quota (?:exceeded|exhausted|limit)|insufficient_quota|usage limit|limit (?:reached|exceeded|exhausted)|exceeded (?:your )?[a-z0-9 -]{0,24}limit|hit (?:your )?[a-z0-9 -]{0,20}limit|(?:weekly|5[- ]?hour|five[- ]?hour|daily|monthly) limit|credit balance|billing (?:limit|hard limit)|resets? (?:at|in)\s+\S|retry[- ]?after|out of credits|plan limit/i;

export function isAbortError(err: LimitErrorLike | string | null | undefined): boolean {
  const text = typeof err === "string" ? err : `${String(err?.type ?? "")} ${String(err?.message ?? "")}`;
  return /aborted|step interrupted|run interrupted|\binterrupted\b/i.test(text) && !/limit|quota|429/i.test(text);
}

export function isLimitError(err: LimitErrorLike | string | null | undefined): boolean {
  if (!err) return false;
  if (typeof err === "string") return LIMIT_MESSAGE_RE.test(err);
  const status = typeof err.status === "number" ? err.status : Number(err.status);
  if (status === 429) return true;
  const type = String(err.type ?? "");
  const message = String(err.message ?? "");
  const combined = `${type} ${message}`;
  if (isAbortError(combined)) return false;
  if (/rate[\s_-]?limit|quota|usage.?limit|\b429\b/i.test(type)) return true;
  return LIMIT_MESSAGE_RE.test(combined);
}

function parseDuration(text: string, nowMs: number): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2]!.toLowerCase();
  const mult = unit.startsWith("ms") || unit.startsWith("milli")
    ? 1
    : unit.startsWith("s")
      ? 1000
      : unit.startsWith("m") && !unit.startsWith("mo")
        ? 60_000
        : unit.startsWith("h")
          ? 3_600_000
          : unit.startsWith("d")
            ? 86_400_000
            : null;
  if (mult === null) return null;
  return nowMs + Math.max(1, Math.round(n * mult));
}

function parseClock(text: string, nowMs: number): number | null {
  // e.g. "resets 3pm (UTC)", "resets at 5:30 PM", "reset 14:00 UTC"
  const m = /\b(?:reset(?:s)?(?:\s+at)?|try again at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:(UTC|GMT|Z)|([+-]\d{2}:?\d{2}))?\b/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.toLowerCase();
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === "pm" && hour !== 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  }
  const tz = m[4] ?? m[5] ?? null;
  const base = new Date(nowMs);
  if (tz) {
    let offsetMin = 0;
    if (tz === "+" || tz.startsWith("+") || tz.startsWith("-")) {
      const sign = tz.startsWith("-") ? -1 : 1;
      const digits = tz.replace(/[^0-9]/g, "");
      const hh = Number(digits.slice(0, 2) || "0");
      const mm = Number(digits.slice(2, 4) || "0");
      offsetMin = sign * (hh * 60 + mm);
    }
    const utcMs = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute, 0, 0) - offsetMin * 60_000;
    let t = utcMs;
    if (t <= nowMs) t += 24 * 60 * 60 * 1000;
    return t;
  }
  const local = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute, 0, 0).getTime();
  let t = local;
  if (t <= nowMs) {
    const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, hour, minute, 0, 0);
    t = next.getTime();
  }
  return t;
}

function parseAbsolute(text: string, nowMs: number): number | null {
  // JSON-ish resets_at / reset_at field
  const field = /"?(?:resets?_at|resetAt|reset_at)"?\s*[:=]\s*"?([^",}\s]+)"?/i.exec(text);
  if (field) {
    const raw = field[1]!.trim();
    const num = Number(raw);
    if (Number.isFinite(num) && num > 1_000_000_000) {
      const ms = num > 1e12 ? num : num * 1000;
      if (ms > nowMs) return ms;
    }
    const t = Date.parse(raw);
    if (Number.isFinite(t) && t > nowMs) return t;
  }
  // ISO-8601 date-time anywhere in the message.
  const iso = /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(text);
  if (iso) {
    const t = Date.parse(iso[1]!);
    if (Number.isFinite(t) && t > nowMs) return t;
  }
  // Unix epoch seconds/millis near a reset word.
  const epoch = /\b(?:reset(?:s)?(?:\s+at)?\s*)?(1\d{9,12})\b/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    const ms = n > 1e12 ? n : n * 1000;
    if (Number.isFinite(ms) && ms > nowMs) return ms;
  }
  return null;
}

/**
 * Extract a future reset timestamp from an error message / headers text.
 * Returns null when the message has no explicit, unambiguous time.
 */
export function parseResetFromText(text: string | null | undefined, nowMs = Date.now()): number | null {
  if (typeof text !== "string" || !text.trim()) return null;
  const raw = text.slice(0, 4000);

  const retry = /retry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|secs?|seconds?|m|mins?|minutes?|h|hours?)?/i.exec(raw);
  if (retry) {
    const n = Number(retry[1]);
    if (Number.isFinite(n) && n > 0) {
      const unit = retry[2]?.toLowerCase();
      const ms = !unit ? n * 1000 : parseDuration(retry[0], 0);
      if (ms !== null && ms > 0) return nowMs + Math.round(ms);
    }
  }

  const absolute = parseAbsolute(raw, nowMs);
  if (absolute !== null) return absolute;

  const inText = /\b(?:try again|retry|wait|available again|reset(?:s)?)\s+(?:in|after)\s+(\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b)/i.exec(raw);
  if (inText) {
    const t = parseDuration(inText[1]!, nowMs);
    if (t !== null) return t;
  }

  const clock = parseClock(raw, nowMs);
  if (clock !== null) return clock;

  return null;
}
