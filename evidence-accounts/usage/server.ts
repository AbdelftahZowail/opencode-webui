/**
 * Usage — merged proxy stratum (OpenCode Go + Claude, one extension).
 *
 * Routes (mounted at /api/webui/ext/usage/…):
 *   GET  go[?force=1]
 *     -> { ok: true, usage, account: { label, suffix }, fetchedAt }
 *     -> { ok: false, error: { code, message }, account?, fetchedAt }
 *     Reads the engine's ACTIVE opencode-go credential through ctx.engine on
 *     the proxy side only, so a switch (WebUI, script, terminal, account sync)
 *     changes the account immediately. Cache is dropped on the engine's
 *     credential.switched / credential.updated / integration.updated events;
 *     the key never reaches the browser, logs or error text. No env/config/
 *     auth.json override: the engine's active credential is the single source.
 *
 *   GET  claude[?force=1]
 *     -> { ok: true, windows, resetCredits, plan, fetchedAt }
 *     -> { ok: false, error: { code, message }, fetchedAt }
 *     Claude Code's own OAuth usage endpoint (per machine; sign-in accounts are
 *     never shared). The token stays in the proxy process; near-expiry tokens
 *     are refreshed through Claude Code's public OAuth flow and written back.
 *
 *   POST activity { clientId }   — visible-tab lease for Claude polling
 *   POST redeem   { creditId, requestId }
 *     -> { ok, outcome, message }
 *
 * Normalization and reset-credit grouping mirror T3 Code's
 * apps/server/src/provider/claudeResetCredits.ts and claudeUsageLimits.ts.
 */

import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const API_BASE = "https://api.anthropic.com";
const OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_VERSION = "2.1.358";
// Poll cadence mirrors T3 Code's default "balanced" profile: one refresh every
// 5 minutes (12/hour total, shared by every open tab through this cache) and
// only while at least one client holds a live activity lease.
const POLL_INTERVAL_MS = 300_000;
const FAILURE_TTL_MS = 30_000;
const LEASE_TTL_MS = 90_000;
const TICK_MS = 15_000;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 10 * 60_000;
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMPLETE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const GO_USER_AGENT = "opencode-webui-usage/1.0 (+https://github.com/AbdelftahZowail/opencode-webui)";
const GO_OK_TTL_MS = 60_000;
const GO_FAILURE_TTL_MS = 15_000;
const GO_WINDOW_KEYS = ["rolling", "weekly", "monthly"] as const;

interface OauthCreds {
  accessToken?: unknown;
  refreshToken?: unknown;
  expiresAt?: unknown;
  subscriptionType?: unknown;
  [key: string]: unknown;
}

interface CredentialsFile {
  claudeAiOauth?: OauthCreds;
  [key: string]: unknown;
}

interface UsageWindow {
  id: string;
  label: string;
  kind: "session" | "weekly";
  windowDurationMins: number;
  usedPercent: number;
  resetsAt: string | null;
}

interface ResetCreditOption {
  creditId: string;
  label: string;
  description: string;
  availableCount: number;
  expiresAt?: string;
}

interface ResetCredits {
  availableCount: number;
  nextExpiresAt?: string;
  options: ResetCreditOption[];
}

interface ErrorInfo {
  code: string;
  message: string;
}

type Payload =
  | {
      ok: true;
      windows: UsageWindow[];
      resetCredits: ResetCredits | null;
      plan: string;
      fetchedAt: number;
    }
  | { ok: false; error: ErrorInfo; fetchedAt: number };

let cache: { at: number; body: Payload } | null = null;
let inflight: Promise<Payload> | null = null;
/** Unix ms until which the endpoint must not be called (429 Retry-After). */
let cooldownUntil = 0;
/** Live client leases: clientId -> expiresAt. Only leased clients drive polling. */
const leases = new Map<string, number>();
function pruneLeases(now: number): void {
  for (const [id, expiresAt] of leases) if (expiresAt <= now) leases.delete(id);
}

function isStale(now: number): boolean {
  if (!cache) return true;
  return now - cache.at >= (cache.body.ok ? POLL_INTERVAL_MS : FAILURE_TTL_MS);
}

/** Poll ticker body: only a live client lease may drive a refresh. */
function pollTick(): void {
  const now = Date.now();
  pruneLeases(now);
  if (leases.size === 0) return;
  if (now < cooldownUntil || !isStale(now)) return;
  void load(false);
}

function leaseReported(clientId: string): void {
  const now = Date.now();
  leases.set(clientId, now + LEASE_TTL_MS);
  pruneLeases(now);
  if (now >= cooldownUntil && isStale(now)) void load(false);
}

function retryAfterMs(res: Response): number {
  const raw = res.headers.get("retry-after");
  const seconds = raw === null ? Number.NaN : Number(raw.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  return DEFAULT_RETRY_AFTER_MS;
}

// ---------------------------------------------------------------------------
// Paths + token handling (never echoed to the browser, never logged)
// ---------------------------------------------------------------------------

function configDir(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return dir || join(homedir(), ".claude");
}

function credentialsPath(): string {
  return join(configDir(), ".credentials.json");
}

function accountConfigPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR?.trim() || homedir(), ".claude.json");
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function readCredentials(): CredentialsFile | null {
  return readJson<CredentialsFile>(credentialsPath());
}

function claudeHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": `claude-cli/${CLAUDE_VERSION} (external, cli)`,
  };
}

function expiresAtMs(oauth: OauthCreds): number | null {
  const raw = oauth.expiresAt;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return raw > 1e12 ? raw : raw * 1000;
}

async function refreshAccessToken(creds: CredentialsFile): Promise<CredentialsFile> {
  const oauth = creds.claudeAiOauth;
  if (!oauth || typeof oauth.refreshToken !== "string" || !oauth.refreshToken.trim()) {
    throw new Error("Claude login has no refresh token");
  }
  const res = await fetch(OAUTH_TOKEN_URL, {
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
    throw new Error(`token refresh failed (HTTP ${res.status}) ${text.slice(0, 120)}`);
  }
  const next: CredentialsFile = {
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
  // Persist so Claude Code and this extension share the fresh token.
  try {
    const path = credentialsPath();
    const tmp = `${path}.claude-usage.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch {
    // Keep using the refreshed token in memory even if the write failed.
  }
  return next;
}

async function tokenFromCredentials(): Promise<{ token: string; creds: CredentialsFile }> {
  let creds = readCredentials();
  if (!creds) throw new Error("Claude login not found (~/.claude/.credentials.json)");
  let oauth = creds.claudeAiOauth;
  if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken.trim()) {
    throw new Error("Claude login has no access token - run Claude Code once to sign in");
  }
  const exp = expiresAtMs(oauth);
  if (exp !== null && exp <= Date.now() + 120_000) {
    try {
      creds = await refreshAccessToken(creds);
      oauth = creds.claudeAiOauth;
    } catch {
      // Fall through: the current token may still work until actually rejected.
    }
  }
  const token = creds.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("Claude login has no access token after refresh");
  }
  return { token: token.trim(), creds };
}

// ---------------------------------------------------------------------------
// OpenCode Go — active credential of THIS engine, server side only
// ---------------------------------------------------------------------------

type GoWindowKey = (typeof GO_WINDOW_KEYS)[number];

interface GoWindow {
  status: string;
  percent: number;
  resetsAt: string | null;
}

type GoUsage = Record<GoWindowKey, GoWindow>;

interface GoAccountInfo {
  label: string;
  suffix: string;
}

type GoPayload =
  | { ok: true; usage: GoUsage; account: GoAccountInfo; fetchedAt: number }
  | { ok: false; error: ErrorInfo; account?: GoAccountInfo; fetchedAt: number };

interface EngineCredentialEntry {
  id?: unknown;
  integrationID?: unknown;
  label?: unknown;
  active?: unknown;
  value?: { type?: unknown; key?: unknown; [k: string]: unknown };
}

interface GoRouteConfig {
  url: URL;
  engine: { fetch: (path: string, init?: RequestInit) => Promise<Response> };
}

let goCache: { at: number; body: GoPayload } | null = null;
let goInflight: Promise<GoPayload> | null = null;
let goGeneration = 0;

function invalidateGoCache(): void {
  goGeneration += 1;
  goCache = null;
  goInflight = null;
}

function scrubGoSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

async function readActiveGoCredential(
  config: GoRouteConfig,
): Promise<{ key: string; label: string; suffix: string } | { error: ErrorInfo }> {
  let res: Response;
  try {
    res = await config.engine.fetch("/api/credential");
  } catch {
    return {
      error: {
        code: "engine_unreachable",
        message: "Could not read this machine's engine credential store.",
      },
    };
  }
  if (!res.ok) {
    return {
      error: {
        code: `engine_http_${res.status}`,
        message: `Could not read this machine's engine credential store (HTTP ${res.status}).`,
      },
    };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const data =
    body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data)
      : null;
  if (!data) {
    return {
      error: {
        code: "engine_bad_response",
        message: "The engine returned an unreadable credential list.",
      },
    };
  }
  let active: EngineCredentialEntry | null = null;
  for (const raw of data) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as EngineCredentialEntry;
    if (entry.integrationID !== "opencode-go") continue;
    if (entry.active !== true) continue;
    const value = entry.value;
    if (!value || typeof value !== "object" || value.type !== "key") continue;
    if (typeof value.key !== "string" || !value.key.trim()) continue;
    active = entry;
    break;
  }
  if (!active) {
    return {
      error: {
        code: "no_active_account",
        message:
          "No active OpenCode Go account on this machine. Connect one in Settings › Providers, or activate one.",
      },
    };
  }
  const key = String((active.value as { key: string }).key).trim();
  const label =
    typeof active.label === "string" && active.label.trim() ? active.label.trim() : "OpenCode Go";
  return { key, label, suffix: key.length <= 4 ? key : key.slice(-4) };
}

function goToNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function normalizeGoWindow(raw: unknown): GoWindow {
  const source = (raw ?? {}) as Record<string, unknown>;
  const percent = goToNumber(source.percent ?? source.utilization ?? source.usedPercent ?? source.used_percent);
  const resets = source.resetsAt ?? source.resets_at ?? source.resetAt ?? source.reset_at;
  return {
    status: typeof source.status === "string" ? source.status : "unknown",
    percent: percent === null ? 0 : Math.max(0, Math.min(100, Math.round(percent))),
    resetsAt: typeof resets === "string" ? resets : null,
  };
}

function normalizeGoUsage(body: unknown): GoUsage {
  const root = (body ?? {}) as Record<string, unknown>;
  const usage = (root.usage ?? root) as Record<string, unknown>;
  const out = {} as GoUsage;
  for (const key of GO_WINDOW_KEYS) out[key] = normalizeGoWindow(usage[key]);
  return out;
}

async function fetchGoUsage(config: GoRouteConfig): Promise<GoPayload> {
  const cred = await readActiveGoCredential(config);
  if ("error" in cred) return { ok: false, error: cred.error, fetchedAt: Date.now() };
  const account: GoAccountInfo = { label: cred.label, suffix: cred.suffix };
  let res: Response;
  try {
    res = await fetch(GO_USAGE_URL, {
      headers: {
        authorization: `Bearer ${cred.key}`,
        accept: "application/json",
        "user-agent": GO_USER_AGENT,
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return {
      ok: false,
      account,
      error: {
        code: "network_error",
        message: scrubGoSecret(
          `Could not reach the OpenCode Go usage endpoint: ${(err as Error)?.message ?? String(err)}`,
          cred.key,
        ),
      },
      fetchedAt: Date.now(),
    };
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok) {
    const upstream = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof upstream?.code === "string" ? upstream.code : `http_${res.status}`;
    const message = scrubGoSecret(
      typeof upstream?.message === "string" && upstream.message.trim()
        ? upstream.message.trim()
        : text.trim().slice(0, 240) || res.statusText || `HTTP ${res.status}`,
      cred.key,
    );
    return { ok: false, account, error: { code, message }, fetchedAt: Date.now() };
  }
  return {
    ok: true,
    usage: normalizeGoUsage(body),
    account,
    fetchedAt: Date.now(),
  };
}

async function loadGo(config: GoRouteConfig, force: boolean): Promise<GoPayload> {
  if (force) invalidateGoCache();
  const now = Date.now();
  if (goCache && !force) {
    const ttl = goCache.body.ok ? GO_OK_TTL_MS : GO_FAILURE_TTL_MS;
    if (now - goCache.at < ttl) return goCache.body;
  }
  if (goInflight) return goInflight;
  const generation = goGeneration;
  const pending = fetchGoUsage(config)
    .catch(
      (err): GoPayload => ({
        ok: false,
        error: { code: "internal_error", message: (err as Error)?.message ?? String(err) },
        fetchedAt: Date.now(),
      }),
    )
    .then((body) => {
      if (generation === goGeneration) goCache = { at: Date.now(), body };
      return body;
    })
    .finally(() => {
      if (goInflight === pending) goInflight = null;
    });
  goInflight = pending;
  return pending;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function toNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function isFutureTimestamp(value: string, nowMs: number): boolean {
  if (!COMPLETE_TIMESTAMP.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function windowFrom(
  raw: unknown,
  id: string,
  label: string,
  kind: "session" | "weekly",
  windowDurationMins: number,
): UsageWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const precise = toNumber(source.utilization_precise);
  const percent = precise !== null ? precise : toNumber(source.utilization);
  if (percent === null) return null;
  const resets = source.resets_at;
  return {
    id,
    label,
    kind,
    windowDurationMins,
    usedPercent: clampPercent(percent),
    resetsAt: typeof resets === "string" && resets ? resets : null,
  };
}

function scopedLabel(key: string): string {
  const token = key.replace(/^seven_day_/, "");
  const known: Record<string, string> = {
    opus: "Opus",
    sonnet: "Sonnet",
    haiku: "Haiku",
    fable: "Fable",
    cowork: "Cowork",
    oauth_apps: "OAuth apps",
  };
  return `Weekly · ${known[token] ?? token.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase())}`;
}

function normalizeWindows(body: Record<string, unknown>): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const five = windowFrom(body.five_hour, "five_hour", "Session", "session", 5 * 60);
  if (five) windows.push(five);
  const week = windowFrom(body.seven_day, "seven_day", "Weekly", "weekly", 7 * 24 * 60);
  if (week) windows.push(week);
  // Optional model-scoped weekly windows (usually null on Pro).
  for (const key of Object.keys(body)) {
    if (!key.startsWith("seven_day_") || key === "seven_day" || key === "seven_day_breakdown") continue;
    if (key === "seven_day_oauth_apps" || key === "seven_day_cowork") continue;
    const win = windowFrom(body[key], key, scopedLabel(key), "weekly", 7 * 24 * 60);
    if (win) windows.push(win);
  }
  return windows;
}

const RESET_KINDS = {
  session: { label: "5-hour reset", description: "Refills your 5-hour limit." },
  weekly: { label: "Weekly reset", description: "Refills your weekly limit." },
  fable: {
    label: "Fable reset",
    description:
      "Refills your Fable allowance and gives back what Fable used on your weekly limit. It doesn't reset your whole week.",
  },
  full: { label: "Full reset", description: "Refills your 5-hour and weekly limits." },
} as const;

type ResetKind = keyof typeof RESET_KINDS;

interface Grant {
  id: string;
  resetsLeft: number;
  endsAt?: string;
  paused: boolean;
  usableNow: boolean;
  clears: string[];
  type?: string;
  givesBackWeekly: boolean;
}

function readGrant(raw: unknown): Grant | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Record<string, unknown>;
  if (typeof g.id !== "string" || !GRANT_ID.test(g.id)) return null;
  const resetsLeft = toNumber(g.resets_left);
  if (resetsLeft === null || !Number.isFinite(resetsLeft) || resetsLeft < 0) return null;
  return {
    id: g.id,
    resetsLeft: Math.max(0, Math.floor(resetsLeft)),
    endsAt: typeof g.ends_at === "string" ? g.ends_at : undefined,
    paused: g.paused === true,
    usableNow: g.usable_now === true,
    clears: Array.isArray(g.clears) ? g.clears.filter((x): x is string => typeof x === "string") : [],
    type: typeof g.type === "string" ? g.type : undefined,
    givesBackWeekly: g.gives_back_weekly === true,
  };
}

function grantKind(grant: Grant): ResetKind {
  if (grant.givesBackWeekly) return "fable";
  if (grant.type === "session" || grant.type === "weekly" || grant.type === "full") return grant.type;
  const session = grant.clears.includes("five_hour");
  const other = grant.clears.some((limit) => limit !== "five_hour");
  return session && !other ? "session" : other && !session ? "weekly" : "full";
}

function summarizeResetCredits(block: unknown, nowMs: number): ResetCredits | null {
  if (!block || typeof block !== "object") return null;
  const cedar = block as Record<string, unknown>;
  if (cedar.eligible !== true) return null;
  const rawGrants = Array.isArray(cedar.grants) ? cedar.grants : [];
  const live = rawGrants
    .map(readGrant)
    .filter((g): g is Grant => g !== null)
    .filter(
      (g) =>
        !g.paused &&
        g.usableNow &&
        (g.endsAt == null || isFutureTimestamp(g.endsAt, nowMs)) &&
        g.resetsLeft > 0,
    );
  if (live.length === 0) return null;
  const nextGrantId = typeof cedar.next_grant_id === "string" ? cedar.next_grant_id : null;
  const next = live.find((g) => g.id === nextGrantId) ?? live[0];
  const byKind = new Map<ResetKind, Grant[]>();
  for (const g of live) {
    if (g.resetsLeft === 0) continue;
    const kind = grantKind(g);
    byKind.set(kind, [...(byKind.get(kind) ?? []), g]);
  }
  const options: ResetCreditOption[] = (Object.keys(RESET_KINDS) as ResetKind[]).flatMap((kind) => {
    const grants = byKind.get(kind);
    const target = grants?.[0];
    if (!grants || !target) return [];
    const expiresAt = target.endsAt && isFutureTimestamp(target.endsAt, nowMs) ? target.endsAt : undefined;
    return [
      {
        creditId: target.id,
        ...RESET_KINDS[kind],
        availableCount: grants.reduce((sum, g) => sum + g.resetsLeft, 0),
        ...(expiresAt ? { expiresAt } : {}),
      },
    ];
  });
  const nextExpiresAt =
    next.endsAt && isFutureTimestamp(next.endsAt, nowMs) ? next.endsAt : undefined;
  return {
    availableCount: live.reduce((sum, g) => sum + g.resetsLeft, 0),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    options,
  };
}

function planLabel(creds: CredentialsFile, body: Record<string, unknown>): string {
  const event = (body.cedar_ember as Record<string, unknown> | undefined)?.event_props as
    | Record<string, unknown>
    | undefined;
  const raw =
    (typeof event?.tier === "string" ? event.tier : undefined) ??
    (typeof creds.claudeAiOauth?.subscriptionType === "string"
      ? creds.claudeAiOauth.subscriptionType
      : undefined) ??
    "";
  const token = raw.toLowerCase().replace(/^claude_/, "");
  if (token === "pro" || token === "max" || token === "team" || token === "enterprise") {
    return `Claude ${token[0].toUpperCase()}${token.slice(1)}`;
  }
  return "Claude";
}

async function fetchUsage(): Promise<Payload> {
  let creds: CredentialsFile | null = null;
  let token: string;
  try {
    const got = await tokenFromCredentials();
    creds = got.creds;
    token = got.token;
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "no_login",
        message: (err as Error)?.message ?? "Claude login not readable",
      },
      fetchedAt: Date.now(),
    };
  }

  let res: Response;
  try {
    res = await fetch(USAGE_URL, {
      headers: { ...claudeHeaders(token), accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) {
      try {
        creds = await refreshAccessToken(creds);
        const fresh = creds.claudeAiOauth?.accessToken;
        if (typeof fresh === "string" && fresh.trim()) {
          token = fresh.trim();
          res = await fetch(USAGE_URL, {
            headers: { ...claudeHeaders(token), accept: "application/json" },
            signal: AbortSignal.timeout(15_000),
          });
        }
      } catch {
        // fall through with the original 401 response
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "network_error",
        message: `Could not reach the Claude usage endpoint: ${(err as Error)?.message ?? String(err)}`,
      },
      fetchedAt: Date.now(),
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
    const upstream = (body as { error?: { type?: unknown; message?: unknown } } | null)?.error;
    let code = typeof upstream?.type === "string" ? upstream.type : `http_${res.status}`;
    if (res.status === 401) code = "unauthorized";
    const message =
      res.status === 429
        ? "Claude is rate limiting usage checks. Try again soon."
        : typeof upstream?.message === "string" && upstream.message.trim()
          ? upstream.message.trim()
          : text.trim().slice(0, 240) || res.statusText || `HTTP ${res.status}`;
    if (res.status === 429) cooldownUntil = Date.now() + retryAfterMs(res);
    return { ok: false, error: { code, message }, fetchedAt: Date.now() };
  }
  if (!body) {
    return {
      ok: false,
      error: { code: "bad_response", message: "Claude usage endpoint returned an unreadable response." },
      fetchedAt: Date.now(),
    };
  }

  const now = Date.now();
  cooldownUntil = 0;
  return {
    ok: true,
    windows: normalizeWindows(body),
    resetCredits: summarizeResetCredits(body.cedar_ember, now),
    plan: planLabel(creds, body),
    fetchedAt: now,
  };
}

async function load(force: boolean): Promise<Payload> {
  const now = Date.now();
  if (now < cooldownUntil) {
    if (cache) return cache.body;
    const seconds = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
    return {
      ok: false,
      error: { code: "rate_limited", message: `Claude is rate limiting usage checks. Retrying in ${seconds}s.` },
      fetchedAt: now,
    };
  }
  if (!force && cache && !isStale(now)) {
    return cache.body;
  }
  if (inflight) return inflight;
  const pending = fetchUsage()
    .catch(
      (err): Payload => ({
        ok: false,
        error: { code: "internal_error", message: (err as Error)?.message ?? String(err) },
        fetchedAt: Date.now(),
      }),
    )
    .then((body) => {
      cache = { at: Date.now(), body };
      return body;
    })
    .finally(() => {
      inflight = null;
    });
  inflight = pending;
  return pending;
}

// ---------------------------------------------------------------------------
// Redeem one reset credit (explicit user action from the card)
// ---------------------------------------------------------------------------

const CLAIM_MESSAGES: Record<string, string> = {
  reset: "Reset applied. Your windows have cleared.",
  nothingToReset: "Nothing to reset right now.",
  noCredit: "No reset credit left.",
  alreadyRedeemed: "That credit was already redeemed.",
};

async function redeemCredit(creditId: string, requestId: string): Promise<Record<string, unknown>> {
  if (!GRANT_ID.test(creditId) || !REQUEST_ID.test(requestId)) {
    return { ok: false, outcome: "malformed", message: "Malformed reset credit." };
  }
  const cfg = readJson<{ oauthAccount?: { organizationUuid?: unknown } }>(accountConfigPath());
  const org = cfg?.oauthAccount?.organizationUuid;
  if (typeof org !== "string" || !org.trim()) {
    return { ok: false, outcome: "signedOut", message: "Sign in to Claude again to redeem resets." };
  }
  let token: string;
  try {
    token = (await tokenFromCredentials()).token;
  } catch (err) {
    return {
      ok: false,
      outcome: "signedOut",
      message: (err as Error)?.message ?? "Claude could not read its login.",
    };
  }
  const endpoint = `${API_BASE}/api/organizations/${encodeURIComponent(org.trim())}/reset_rate_limits`;
  const attempt = async (bearer: string) =>
    fetch(endpoint, {
      method: "POST",
      headers: { ...claudeHeaders(bearer), "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ program: "cedar_ember", grant_id: creditId, request_id: requestId }),
      signal: AbortSignal.timeout(25_000),
    });
  let res: Response;
  try {
    res = await attempt(token);
    if (res.status === 401 || res.status === 403) {
      try {
        const creds = await refreshAccessToken(readCredentials() ?? {});
        const fresh = creds.claudeAiOauth?.accessToken;
        if (typeof fresh === "string" && fresh.trim()) {
          token = fresh.trim();
          res = await attempt(token);
        }
      } catch {
        // fall through with the original response
      }
    }
  } catch (err) {
    return {
      ok: false,
      outcome: "requestFailed",
      message: `Claude could not redeem the reset: ${(err as Error)?.message ?? String(err)}`,
    };
  }
  if (res.status === 429) {
    return { ok: false, outcome: "rateLimited", message: "Claude is rate limiting resets. Try again soon." };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, outcome: "signedOut", message: "Sign in to Claude again to redeem resets." };
  }
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok || !body || typeof body.result !== "string") {
    return {
      ok: false,
      outcome: "requestFailed",
      message: `Claude could not redeem the reset (HTTP ${res.status}).`,
    };
  }
  const result = body.result;
  if (result === "cooldown") {
    return { ok: false, outcome: "cooldown", message: "Claude resets are cooling down. Try again later." };
  }
  if (result === "unavailable") {
    return {
      ok: false,
      outcome: "unconfirmed",
      message: "Claude could not confirm the reset. If you are still limited in a moment, try again.",
    };
  }
  const map: Record<string, string> = {
    reset: "reset",
    already_used: "alreadyRedeemed",
    not_limited: "nothingToReset",
    ineligible: "noCredit",
  };
  const outcome = map[result] ?? "requestFailed";
  const ok = result === "reset" || result === "already_used";
  if (result === "reset" || result === "already_used" || result === "not_limited" || result === "ineligible") {
    cache = null; // show the fresh state on the next read
  }
  return {
    ok,
    outcome,
    result,
    message: CLAIM_MESSAGES[outcome] ?? "Claude could not redeem the reset.",
  };
}

export default {
  routes: [
    {
      method: "GET",
      path: "go",
      handler: async (_req: Request, ctx: GoRouteConfig) => {
        const force = ctx.url.searchParams.get("force") === "1";
        return Response.json(await loadGo(ctx, force), {
          headers: { "cache-control": "no-store" },
        });
      },
    },
    {
      method: "GET",
      path: "claude",
      handler: async (_req: Request, ctx: { url: URL }) => {
        const force = ctx.url.searchParams.get("force") === "1";
        const now = Date.now();
        pruneLeases(now);
        const leased = leases.size > 0;
        // A stale read with no live lease returns the cached payload instead of
        // calling Claude; the poller refetches once a visible tab leases again.
        if (!force && !leased && cache && isStale(now)) {
          return Response.json(cache.body, { headers: { "cache-control": "no-store" } });
        }
        return Response.json(await load(force), {
          headers: { "cache-control": "no-store" },
        });
      },
    },
    {
      // A visible tab reports activity every 30s (T3 Code lease model). The
      // poll ticker only runs while at least one lease is live.
      method: "POST",
      path: "activity",
      handler: async (req: Request) => {
        let body: { clientId?: unknown } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return Response.json({ ok: false }, { status: 400 });
        }
        const clientId = typeof body.clientId === "string" ? body.clientId.trim().slice(0, 64) : "";
        if (!clientId) return Response.json({ ok: false }, { status: 400 });
        leaseReported(clientId);
        return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
      },
    },
    {
      method: "POST",
      path: "redeem",
      handler: async (req: Request) => {
        let body: { creditId?: unknown; requestId?: unknown } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return Response.json({ ok: false, outcome: "malformed", message: "Malformed request." }, { status: 400 });
        }
        const creditId = typeof body.creditId === "string" ? body.creditId : "";
        const requestId = typeof body.requestId === "string" ? body.requestId : "";
        return Response.json(await redeemCredit(creditId, requestId), {
          headers: { "cache-control": "no-store" },
        });
      },
    },
  ],
  onEvent: (evt: { type?: unknown }) => {
    const type = typeof evt?.type === "string" ? evt.type : "";
    if (type === "credential.switched" || type === "credential.updated" || type === "integration.updated") {
      invalidateGoCache();
    }
  },
  pollers: [
    {
      id: "lease-poll",
      intervalMs: TICK_MS,
      run: () => {
        pollTick();
      },
    },
  ],
  dispose() {
    leases.clear();
    cooldownUntil = 0;
    cache = null;
    inflight = null;
    invalidateGoCache();
  },
};
