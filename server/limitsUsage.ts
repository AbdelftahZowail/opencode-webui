/**
 * Provider usage readers shared by the usage-limits feature.
 *
 * Only the providers whose quota this process can actually read are known:
 *   - claude-agent: Claude Code's OAuth usage endpoint (5-hour + weekly)
 *   - opencode-go: the active Go account's usage endpoint (5-hour + weekly + monthly)
 *
 * Both readers cache in memory, dedupe in-flight requests and hold a 429
 * cooldown. Credentials never leave the proxy and are never logged.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { xdgConfigHome, xdgDataHome } from "./xdg";

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_VERSION = "2.1.358";
const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const USER_AGENT = "opencode-webui-limits/1.0 (+https://github.com/AbdelftahZowail/opencode-webui)";

const OK_TTL_MS = 60_000;
const FAILURE_TTL_MS = 15_000;
const CLAUDE_OK_TTL_MS = 60_000;
const CLAUDE_FAILURE_TTL_MS = 20_000;
const MIN_FETCH_INTERVAL_MS = 20_000;

export type ProviderSource = "claude" | "opencode-go";

export interface UsageWindow {
  id: string;
  label: string;
  kind: "session" | "weekly" | "monthly";
  durationMins: number;
  usedPercent: number;
  resetsAt: string | null;
}

export interface ProviderUsage {
  source: ProviderSource;
  ok: boolean;
  windows: UsageWindow[];
  fetchedAt: number;
  error?: string;
  account?: string | null;
  cooldownUntil?: number;
}

export interface UsageSettings {
  fiveHourStopAt: number;
  weeklyPace: boolean;
}

export interface ProviderVerdict {
  decided: boolean;
  gate: boolean;
  reasons: string[];
  clearAt: number | null;
  sessionUsed: number | null;
  weeklyUsed: number | null;
  weeklyExpected: number | null;
  sessionResetsAt: string | null;
  weeklyResetsAt: string | null;
}

type EngineFetch = (path: string, init?: RequestInit) => Promise<Response>;

interface Creds {
  key: string;
  source: string;
  account: string | null;
}

function toNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** Map an engine provider id to the usage source we know, if any. */
export function providerSource(providerID: string | null | undefined): ProviderSource | null {
  const id = String(providerID ?? "").trim().toLowerCase();
  if (!id) return null;
  if (id === "claude-agent" || id === "claude" || id.startsWith("claude-")) return "claude";
  if (id === "opencode-go" || id === "opencode") return "opencode-go";
  return null;
}

export function providerLabel(source: ProviderSource | null | undefined): string {
  if (source === "claude") return "Claude";
  if (source === "opencode-go") return "OpenCode Go";
  return "Unknown";
}

export function expectedPercent(win: UsageWindow | null | undefined, nowMs: number): number | null {
  if (!win || !win.resetsAt) return null;
  const end = Date.parse(win.resetsAt);
  if (!Number.isFinite(end) || !(win.durationMins > 0)) return null;
  const durationMs = win.durationMins * 60_000;
  const elapsed = Math.max(0, Math.min(1, 1 - (end - nowMs) / durationMs));
  return elapsed * 100;
}

export function fmtPercent(n: number): string {
  return `${Math.round(n * 10) / 10}%`;
}

/** Decide whether one provider's known usage crosses the pause gate. */
export function verdictForUsage(
  usage: ProviderUsage | null | undefined,
  settings: UsageSettings,
  nowMs: number,
): ProviderVerdict {
  const empty: ProviderVerdict = {
    decided: false,
    gate: false,
    reasons: [],
    clearAt: null,
    sessionUsed: null,
    weeklyUsed: null,
    weeklyExpected: null,
    sessionResetsAt: null,
    weeklyResetsAt: null,
  };
  if (!usage || !usage.ok) return empty;
  const session =
    usage.windows.find((w) => w.kind === "session") ??
    usage.windows.find((w) => w.id === "five_hour" || w.id === "rolling") ??
    null;
  const weekly = usage.windows.find((w) => w.kind === "weekly") ?? null;
  const over: string[] = [];
  const times: number[] = [];
  if (session && session.usedPercent >= settings.fiveHourStopAt) {
    over.push(`5-hour window at ${fmtPercent(session.usedPercent)} (stop at ${fmtPercent(settings.fiveHourStopAt)})`);
    const reset = timestampMs(session.resetsAt);
    if (reset !== null) times.push(Math.max(reset, nowMs) + 2000);
    else times.push(nowMs + 30_000);
  }
  const expected = expectedPercent(weekly, nowMs);
  if (settings.weeklyPace && weekly && expected !== null && weekly.usedPercent > expected) {
    over.push(`weekly ${fmtPercent(weekly.usedPercent)} over pace ${fmtPercent(expected)}`);
    const durationMs = weekly.durationMins * 60_000;
    let when = nowMs + ((weekly.usedPercent - expected) / 100) * durationMs + 2000;
    const reset = timestampMs(weekly.resetsAt);
    if (reset !== null && reset < when) when = reset + 2000;
    times.push(when);
  }
  return {
    decided: true,
    gate: over.length > 0,
    reasons: over,
    clearAt: times.length > 0 ? Math.max(...times) : null,
    sessionUsed: session?.usedPercent ?? null,
    weeklyUsed: weekly?.usedPercent ?? null,
    weeklyExpected: expected,
    sessionResetsAt: session?.resetsAt ?? null,
    weeklyResetsAt: weekly?.resetsAt ?? null,
  };
}

// ---------------------------------------------------------------------------
// Claude credentials + usage
// ---------------------------------------------------------------------------

interface ClaudeOauth {
  accessToken?: unknown;
  refreshToken?: unknown;
  expiresAt?: unknown;
  [key: string]: unknown;
}

interface ClaudeCredentials {
  claudeAiOauth?: ClaudeOauth;
  [key: string]: unknown;
}

function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
}

function claudeCredentialsPath(): string {
  return join(claudeDir(), ".credentials.json");
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function claudeHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": `claude-cli/${CLAUDE_VERSION} (external, cli)`,
    accept: "application/json",
  };
}

async function refreshClaudeCredentials(creds: ClaudeCredentials): Promise<ClaudeCredentials> {
  const oauth = creds.claudeAiOauth;
  if (!oauth || typeof oauth.refreshToken !== "string" || !oauth.refreshToken.trim()) {
    throw new Error("Claude login has no refresh token");
  }
  const res = await fetch(CLAUDE_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": `claude-cli/${CLAUDE_VERSION} (external, cli)`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: oauth.refreshToken,
      client_id: CLAUDE_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok || !body || typeof body.access_token !== "string") {
    throw new Error(`Claude token refresh failed (HTTP ${res.status})`);
  }
  const next: ClaudeCredentials = {
    ...creds,
    claudeAiOauth: {
      ...oauth,
      accessToken: body.access_token,
      ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
      ...(typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
        ? { expiresAt: Date.now() + body.expires_in * 1000 - 60_000 }
        : {}),
    },
  };
  try {
    const file = claudeCredentialsPath();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.webui-limits.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* best effort */
    }
    renameSync(tmp, file);
  } catch {
    /* keep the refreshed token in memory even when the write fails */
  }
  return next;
}

async function claudeToken(): Promise<{ token: string; creds: ClaudeCredentials }> {
  let creds = readJson<ClaudeCredentials>(claudeCredentialsPath());
  if (!creds) throw new Error("Claude login not found");
  let oauth = creds.claudeAiOauth;
  if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken.trim()) {
    throw new Error("Claude login has no access token");
  }
  const exp = timestampMs(oauth.expiresAt);
  if (exp !== null && exp <= Date.now() + 120_000) {
    try {
      creds = await refreshClaudeCredentials(creds);
      oauth = creds.claudeAiOauth;
    } catch {
      /* the current token may still work */
    }
  }
  const token = creds.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || !token.trim()) throw new Error("Claude login has no access token after refresh");
  return { token: token.trim(), creds };
}

function claudeWindowFrom(raw: unknown, id: string, label: string, kind: "session" | "weekly", durationMins: number): UsageWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const precise = toNumber(source.utilization_precise);
  const plain = toNumber(source.utilization);
  const value = precise !== null ? precise : plain;
  if (value === null) return null;
  const resets = source.resets_at;
  return {
    id,
    label,
    kind,
    durationMins,
    usedPercent: clampPercent(value),
    resetsAt: typeof resets === "string" && resets.trim() ? resets : null,
  };
}

async function fetchClaudeUsage(): Promise<ProviderUsage> {
  const now = Date.now();
  let token: string;
  let creds: ClaudeCredentials;
  try {
    const got = await claudeToken();
    token = got.token;
    creds = got.creds;
  } catch (err) {
    return {
      source: "claude",
      ok: false,
      windows: [],
      fetchedAt: now,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let res: Response;
  try {
    res = await fetch(CLAUDE_USAGE_URL, { headers: claudeHeaders(token), signal: AbortSignal.timeout(15_000) });
    if (res.status === 401) {
      try {
        creds = await refreshClaudeCredentials(creds);
        const fresh = creds.claudeAiOauth?.accessToken;
        if (typeof fresh === "string" && fresh.trim()) {
          token = fresh.trim();
          res = await fetch(CLAUDE_USAGE_URL, { headers: claudeHeaders(token), signal: AbortSignal.timeout(15_000) });
        }
      } catch {
        /* fall through with the original response */
      }
    }
  } catch (err) {
    return {
      source: "claude",
      ok: false,
      windows: [],
      fetchedAt: Date.now(),
      error: `network: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok) {
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10 * 60_000) : 60_000;
      return {
        source: "claude",
        ok: false,
        windows: [],
        fetchedAt: Date.now(),
        error: "Claude usage endpoint is rate limiting checks",
        cooldownUntil: Date.now() + wait,
      };
    }
    const upstream = (body as { error?: { message?: unknown } } | null)?.error;
    const message =
      typeof upstream?.message === "string" && upstream.message.trim()
        ? upstream.message.trim()
        : `Claude usage endpoint HTTP ${res.status}`;
    return { source: "claude", ok: false, windows: [], fetchedAt: Date.now(), error: message };
  }
  if (!body || typeof body !== "object") {
    return { source: "claude", ok: false, windows: [], fetchedAt: Date.now(), error: "Claude usage endpoint returned unreadable data" };
  }
  const windows: UsageWindow[] = [];
  const five = claudeWindowFrom(body.five_hour, "five_hour", "5-hour", "session", 5 * 60);
  if (five) windows.push(five);
  const week = claudeWindowFrom(body.seven_day, "seven_day", "Weekly", "weekly", 7 * 24 * 60);
  if (week) windows.push(week);
  const plan = typeof creds.claudeAiOauth?.subscriptionType === "string" ? creds.claudeAiOauth.subscriptionType : null;
  return { source: "claude", ok: true, windows, fetchedAt: Date.now(), account: plan };
}

// ---------------------------------------------------------------------------
// OpenCode Go credentials + usage
// ---------------------------------------------------------------------------

function goKeyFromAuthStore(): string | null {
  const candidates = [
    join(xdgDataHome(), "opencode", "auth.json"),
    join(xdgConfigHome(), "opencode", "auth.json"),
  ];
  for (const path of candidates) {
    const store = readJson<Record<string, { key?: unknown } | undefined>>(path);
    if (!store || typeof store !== "object") continue;
    for (const id of ["opencode-go", "opencode"]) {
      const key = store[id]?.key;
      if (typeof key === "string" && key.trim()) return key.trim();
    }
  }
  return null;
}

async function goKeyFromEngine(engineFetch: EngineFetch): Promise<Creds | null> {
  const res = await engineFetch("/api/credential", { signal: AbortSignal.timeout(5_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { data?: unknown };
  const list = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(list)) throw new Error("unexpected credential answer");
  for (const entry of list as Array<Record<string, unknown>>) {
    if (entry?.integrationID !== "opencode-go" || entry.active !== true) continue;
    const value = entry.value as { key?: unknown } | undefined;
    const key = value?.key;
    if (typeof key !== "string" || !key.trim()) continue;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    return { key: key.trim(), source: "engine", account: label || null };
  }
  return null;
}

async function goCredentials(engineFetch: EngineFetch): Promise<Creds | null> {
  try {
    const active = await goKeyFromEngine(engineFetch);
    if (active) return active;
  } catch {
    /* engine momentarily unreadable: fall through to local sources */
  }
  const env = process.env.OPENCODE_GO_API_KEY ?? process.env.OPENCODE_ZEN_API_KEY;
  if (typeof env === "string" && env.trim()) return { key: env.trim(), source: "env", account: null };
  const stored = goKeyFromAuthStore();
  if (stored) return { key: stored, source: "auth", account: null };
  return null;
}

function goWindow(raw: unknown, id: string, label: string, kind: "session" | "weekly" | "monthly", durationMins: number): UsageWindow {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const percent = toNumber(source.percent ?? source.utilization ?? source.usedPercent ?? source.used_percent);
  const resets = source.resetsAt ?? source.resets_at ?? source.resetAt ?? source.reset_at;
  return {
    id,
    label,
    kind,
    durationMins,
    usedPercent: percent === null ? 0 : clampPercent(percent),
    resetsAt: typeof resets === "string" && resets.trim() ? resets : null,
  };
}

async function fetchGoUsage(creds: Creds): Promise<ProviderUsage> {
  let res: Response;
  try {
    res = await fetch(GO_USAGE_URL, {
      headers: { authorization: `Bearer ${creds.key}`, accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return {
      source: "opencode-go",
      ok: false,
      windows: [],
      fetchedAt: Date.now(),
      error: `network: ${err instanceof Error ? err.message : String(err)}`,
      account: creds.account,
    };
  }
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok) {
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 10 * 60_000) : 60_000;
      return {
        source: "opencode-go",
        ok: false,
        windows: [],
        fetchedAt: Date.now(),
        error: "OpenCode Go usage endpoint is rate limiting checks",
        account: creds.account,
        cooldownUntil: Date.now() + wait,
      };
    }
    const upstream = (body as { error?: { message?: unknown } } | null)?.error;
    const message =
      typeof upstream?.message === "string" && upstream.message.trim()
        ? upstream.message.trim()
        : `OpenCode Go usage endpoint HTTP ${res.status}`;
    return { source: "opencode-go", ok: false, windows: [], fetchedAt: Date.now(), error: message, account: creds.account };
  }
  const root = body ?? {};
  const usage = ((root.usage && typeof root.usage === "object" ? root.usage : root) ?? {}) as Record<string, unknown>;
  return {
    source: "opencode-go",
    ok: true,
    windows: [
      goWindow(usage.rolling, "rolling", "5-hour", "session", 5 * 60),
      goWindow(usage.weekly, "weekly", "Weekly", "weekly", 7 * 24 * 60),
      goWindow(usage.monthly, "monthly", "Monthly", "monthly", 30 * 24 * 60),
    ],
    fetchedAt: Date.now(),
    account: creds.account,
  };
}

// ---------------------------------------------------------------------------
// Reader facade
// ---------------------------------------------------------------------------

export interface UsageReader {
  get(source: ProviderSource, opts?: { force?: boolean }): Promise<ProviderUsage>;
  snapshot(): Partial<Record<ProviderSource, ProviderUsage>>;
}

export function createUsageReader(deps: { engineFetch: EngineFetch }): UsageReader {
  const cache: Partial<Record<ProviderSource, { at: number; body: ProviderUsage }>> = {};
  const inflight: Partial<Record<ProviderSource, Promise<ProviderUsage>>> = {};
  const lastAttempt: Partial<Record<ProviderSource, number>> = {};
  const cooldownUntil: Partial<Record<ProviderSource, number>> = {};

  function usable(source: ProviderSource, now: number): boolean {
    const hit = cache[source];
    if (!hit) return false;
    const ttl = hit.body.ok ? (source === "claude" ? CLAUDE_OK_TTL_MS : OK_TTL_MS) : source === "claude" ? CLAUDE_FAILURE_TTL_MS : FAILURE_TTL_MS;
    return now - hit.at < ttl;
  }

  async function get(source: ProviderSource, opts: { force?: boolean } = {}): Promise<ProviderUsage> {
    const now = Date.now();
    if (!opts.force && usable(source, now)) return cache[source]!.body;
    const cool = cooldownUntil[source] ?? 0;
    if (now < cool) {
      const hit = cache[source];
      if (hit) return { ...hit.body, error: hit.body.error ?? "usage checks cooling down", cooldownUntil: cool };
      return { source, ok: false, windows: [], fetchedAt: now, error: "usage checks cooling down", cooldownUntil: cool };
    }
    if (opts.force && lastAttempt[source] && now - lastAttempt[source]! < MIN_FETCH_INTERVAL_MS) {
      const hit = cache[source];
      if (hit) return { ...hit.body, fetchedAt: hit.body.fetchedAt };
      if (inflight[source]) return inflight[source]!;
    }
    const running = inflight[source];
    if (running) return running;
    lastAttempt[source] = now;
    const promise = (async () => {
      let body: ProviderUsage;
      if (source === "claude") {
        body = await fetchClaudeUsage().catch(
          (err): ProviderUsage => ({
            source,
            ok: false,
            windows: [],
            fetchedAt: Date.now(),
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } else {
        let creds: Creds | null = null;
        let credsError: string | null = null;
        try {
          creds = await goCredentials(deps.engineFetch);
        } catch (err) {
          credsError = err instanceof Error ? err.message : String(err);
        }
        if (credsError !== null) {
          body = { source, ok: false, windows: [], fetchedAt: Date.now(), error: credsError };
        } else if (!creds) {
          body = {
            source,
            ok: false,
            windows: [],
            fetchedAt: Date.now(),
            error: "No OpenCode Go account found",
          };
        } else {
          const resolved = creds;
          body = await fetchGoUsage(resolved).catch(
            (err): ProviderUsage => ({
              source,
              ok: false,
              windows: [],
              fetchedAt: Date.now(),
              error: err instanceof Error ? err.message : String(err),
              account: resolved.account,
            }),
          );
        }
      }
      cache[source] = { at: Date.now(), body };
      if (body.cooldownUntil) cooldownUntil[source] = body.cooldownUntil;
      return body;
    })();
    inflight[source] = promise;
    try {
      return await promise;
    } finally {
      if (inflight[source] === promise) delete inflight[source];
    }
  }

  return {
    get,
    snapshot() {
      const out: Partial<Record<ProviderSource, ProviderUsage>> = {};
      for (const raw of Object.keys(cache) as ProviderSource[]) {
        const hit = cache[raw];
        if (hit) out[raw] = hit.body;
      }
      return out;
    },
  };
}

/** Pick a reset timestamp from cached/live usage for a provider limit error. */
export function resetForSourceUsage(usage: ProviderUsage | null | undefined, message: string, nowMs: number): number | null {
  if (!usage || !usage.ok || usage.windows.length === 0) return null;
  const text = message.toLowerCase();
  const wantedKind: UsageWindow["kind"] | null =
    /\bweekly\b|7[ -]?day|seven[ -]?day/.test(text)
      ? "weekly"
      : /\bmonthly\b|30[ -]?day/.test(text)
        ? "monthly"
        : /\b5[ -]?hour\b|five[ -]?hour\b|\bsession\b|\brolling\b/.test(text)
          ? "session"
          : null;
  const future = (w: UsageWindow): number | null => {
    if (!w.resetsAt) return null;
    const t = timestampMs(w.resetsAt);
    return t !== null && t > nowMs ? t : null;
  };
  if (wantedKind) {
    const match = usage.windows.find((w) => w.kind === wantedKind);
    const t = match ? future(match) : null;
    if (t !== null) return t;
  }
  const session = usage.windows.find((w) => w.kind === "session") ?? usage.windows[0];
  const sessionReset = session ? future(session) : null;
  if (sessionReset !== null) return sessionReset;
  const ranked = [...usage.windows].sort((a, b) => b.usedPercent - a.usedPercent);
  for (const w of ranked) {
    const t = future(w);
    if (t !== null) return t;
  }
  return null;
}

/** Public label for a window list, used by status text and the UI. */
export function describeUsage(usage: ProviderUsage, now: number): string[] {
  if (!usage.ok) return [`${providerLabel(usage.source)} usage unavailable${usage.error ? `: ${usage.error}` : ""}`];
  return usage.windows.map((w) => {
    const reset = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
    const resetText = Number.isFinite(reset) ? `resets ${new Date(reset).toLocaleString()}` : "reset unknown";
    const pace = w.kind === "weekly" ? ` (pace ${fmtPercent(expectedPercent(w, now) ?? 0)})` : "";
    return `${w.label}: ${fmtPercent(w.usedPercent)} used${pace}, ${resetText}`;
  });
}
