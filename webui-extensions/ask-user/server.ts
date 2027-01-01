/**
 * ask-user — proxy stratum.
 *
 * Holds user requests durably (state.json, 0600) so they survive proxy
 * restarts and are visible to every connected browser. Exposes browser
 * routes through the normal auth-gated proxy mount, and a tiny separate
 * loopback+tokens listener for the engine half (bridge.json, 0600). Secret
 * values are written straight to 0600 files outside repositories and are
 * never stored in state, returned by any API, sent to webhooks, or logged.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

type Kind = "info" | "secret" | "action";
type Status = "open" | "answered" | "timed_out" | "forgotten" | "cancelled";

interface FieldDef {
  key: string;
  label?: string;
  type?: "text" | "textarea" | "choice" | "boolean";
  options?: string[];
  placeholder?: string;
  required?: boolean;
}

interface AnswerRecord {
  summary: string;
  outcome?: string;
  note?: string;
  text?: string;
  fields?: Record<string, string | boolean | string[]>;
}

interface RequestRecord {
  id: string;
  sessionID: string;
  sessionTitle: string;
  kind: Kind;
  title: string;
  details?: string;
  fields?: FieldDef[];
  urgent: boolean;
  wait: boolean;
  timeoutMinutes: number;
  createdAt: number;
  expiresAt: number;
  status: Status;
  answeredAt?: number;
  answer?: AnswerRecord;
  secretFile?: string | null;
  secretCreatedAt?: number;
  secretExpiresAt?: number;
  deliveredAt?: number;
  deliveryError?: string | null;
}

interface ProgressRecord {
  sessionID: string;
  label: string;
  percent?: number;
  note?: string;
  updatedAt: number;
}

interface WebhookResult {
  url: string;
  at: number;
  ok: boolean;
  status?: number;
  error?: string;
}

interface State {
  requests: RequestRecord[];
  progress: ProgressRecord[];
  webhook: { url?: string; last?: WebhookResult | null };
  /** Last time the engine-half plugin reached this proxy bridge. */
  engineCallAt?: number;
}

const SECRET_TTL_MS = 24 * 60 * 60 * 1000;
const RESOLVED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1_000_000;
const DEFAULT_TIMEOUT_MIN = 30;

function xdgPath(value: string | undefined, fallback: string): string {
  return typeof value === "string" && value.length > 0 && isAbsolute(value) ? value : fallback;
}

function stateRoot(): string {
  const base = xdgPath(process.env.XDG_STATE_HOME, join(homedir(), ".local", "state"));
  return join(base, "opencode-webui", "ask-user");
}
function stateFile(): string {
  return join(stateRoot(), "state.json");
}
function secretsDir(): string {
  return join(stateRoot(), "secrets");
}
function bridgeFileName(): string {
  return process.env.WEBUI_SANDBOX === "1" ? "bridge.sandbox.json" : "bridge.json";
}
function bridgeFile(): string {
  return join(stateRoot(), bridgeFileName());
}
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

function writeAtomic(file: string, content: string): void {
  ensureDir(stateRoot());
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

function loadState(): State {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), "utf8")) as Partial<State>;
    const requests = Array.isArray(parsed.requests) ? (parsed.requests as RequestRecord[]) : [];
    const progress = Array.isArray(parsed.progress) ? (parsed.progress as ProgressRecord[]) : [];
    const webhook = parsed.webhook && typeof parsed.webhook === "object" ? parsed.webhook : {};
    const engineCallAt =
      typeof parsed.engineCallAt === "number" && Number.isFinite(parsed.engineCallAt)
        ? parsed.engineCallAt
        : undefined;
    return { requests, progress, webhook, ...(engineCallAt !== undefined ? { engineCallAt } : {}) };
  } catch {
    return { requests: [], progress: [], webhook: {} };
  }
}

function saveState(state: State): void {
  writeAtomic(stateFile(), JSON.stringify(state));
}

/** Record that the engine half reached the bridge (throttled to limit writes). */
function markEngineCall(): void {
  const state = loadState();
  const now = Date.now();
  if (state.engineCallAt !== undefined && now - state.engineCallAt < 60_000) return;
  state.engineCallAt = now;
  saveState(state);
}

const waiters = new Map<string, Set<() => void>>();

function wake(id: string): void {
  const set = waiters.get(id);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn();
    } catch {
      /* isolated */
    }
  }
}

function waitForWake(id: string, ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiters.get(id)?.delete(finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    let set = waiters.get(id);
    if (!set) {
      set = new Set();
      waiters.set(id, set);
    }
    set.add(finish);
    const timer = setTimeout(finish, Math.max(1, ms));
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
}

function removeFileQuietly(path: string | null | undefined): void {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
}

function cleanupState(state: State, now = Date.now()): boolean {
  let changed = false;
  for (const r of state.requests) {
    if (r.secretFile && r.secretExpiresAt && now >= r.secretExpiresAt) {
      removeFileQuietly(r.secretFile);
      r.secretFile = null;
      changed = true;
    }
    if (r.status === "open" && now >= r.expiresAt) {
      r.status = "timed_out";
      r.answeredAt = now;
      changed = true;
      wake(r.id);
    }
  }
  const kept = state.requests.filter((r) => {
    if (r.status === "open") return true;
    if (r.secretFile) return true;
    const at = r.answeredAt ?? r.createdAt;
    return now - at < RESOLVED_TTL_MS;
  });
  if (kept.length !== state.requests.length) {
    state.requests = kept;
    changed = true;
  }
  return changed;
}

function seedDir(): void {
  ensureDir(stateRoot());
}

function appBaseUrl(): string {
  let file: Record<string, unknown> = {};
  try {
    const base = join(xdgPath(process.env.XDG_CONFIG_HOME, join(homedir(), ".config")), "opencode", "webui");
    const parsed: unknown = JSON.parse(readFileSync(join(base, "config.json"), "utf8"));
    if (parsed && typeof parsed === "object") file = parsed as Record<string, unknown>;
  } catch {
    /* defaults */
  }
  const pub = typeof file.publicUrl === "string" && file.publicUrl ? file.publicUrl : "";
  if (pub) return pub.replace(/\/+$/, "");
  const envPort = Number(process.env.WEBUI_PROXY_PORT);
  const filePort = typeof file.port === "number" ? file.port : NaN;
  const port =
    Number.isInteger(envPort) && envPort > 0 && envPort < 65536
      ? envPort
      : Number.isInteger(filePort) && filePort > 0 && filePort < 65536
        ? filePort
        : 4097;
  return `http://127.0.0.1:${port}`;
}

function sessionLink(sessionID: string): string {
  return `${appBaseUrl()}/session/${encodeURIComponent(sessionID)}`;
}

function engineServiceInfo(): { url: string; password?: string } | null {
  try {
    const stateBase = xdgPath(process.env.XDG_STATE_HOME, join(homedir(), ".local", "state"));
    const parsed = JSON.parse(readFileSync(join(stateBase, "opencode", "service.json"), "utf8")) as {
      url?: unknown;
      password?: unknown;
    };
    if (typeof parsed.url === "string" && parsed.url) {
      return { url: parsed.url.replace(/\/+$/, ""), password: typeof parsed.password === "string" ? parsed.password : undefined };
    }
  } catch {
    /* fall through */
  }
  return null;
}

async function engineFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const envUrl = process.env.WEBUI_ENGINE_URL;
  const envPassword = process.env.WEBUI_ENGINE_PASSWORD;
  const info = engineServiceInfo();
  const base = envUrl ? envUrl.replace(/\/+$/, "") : info?.url;
  if (!base) throw new Error("engine undiscoverable");
  const headers = new Headers(init.headers);
  const password = envPassword && envPassword !== "" ? envPassword : !envUrl ? info?.password : undefined;
  if (password) headers.set("authorization", "Basic " + Buffer.from(`opencode:${password}`).toString("base64"));
  return fetch(`${base}${path.startsWith("/") ? path : `/${path}`}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
}

async function sessionTitle(sessionID: string): Promise<string> {
  try {
    const res = await engineFetch(`/api/session/${encodeURIComponent(sessionID)}`);
    if (res.ok) {
      const body = (await res.json()) as { data?: { title?: unknown } };
      const title = body?.data?.title;
      if (typeof title === "string" && title.trim()) return title.trim().slice(0, 200);
    }
  } catch {
    /* title is cosmetic */
  }
  return "Untitled session";
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\./.test(h);
}

function normalizeWebhookUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, url: "" };
  if (typeof raw !== "string") return { ok: false, error: "Webhook URL must be a string." };
  const value = raw.trim();
  if (!value) return { ok: true, url: "" };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "Webhook URL is not a valid URL." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Webhook URL must use https (or http on loopback)." };
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "Webhook URL must use https unless it targets loopback." };
  }
  return { ok: true, url: parsed.toString() };
}

async function postWebhook(url: string, payload: Record<string, string>): Promise<WebhookResult> {
  const at = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    return { url, at, ok: res.ok, status: res.status };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { url, at, ok: false, error: message.slice(0, 200) };
  }
}

function webhookPayload(rec: RequestRecord): Record<string, string> {
  return {
    title: rec.title,
    kind: rec.kind,
    sessionTitle: rec.sessionTitle,
    link: sessionLink(rec.sessionID),
  };
}

async function sendRequestWebhook(rec: RequestRecord): Promise<void> {
  const state = loadState();
  const url = normalizeWebhookUrl(state.webhook?.url);
  if (!url.ok || !url.url) return;
  const result = await postWebhook(url.url, webhookPayload(rec));
  const next = loadState();
  // Only record the result if the configured URL did not change while the
  // request was in flight (never resurrect or overwrite a newer setting).
  if (next.webhook?.url === url.url) {
    next.webhook.last = result;
    saveState(next);
  }
}

function publicRequest(r: RequestRecord): Record<string, unknown> {
  return {
    id: r.id,
    sessionID: r.sessionID,
    sessionTitle: r.sessionTitle,
    kind: r.kind,
    title: r.title,
    details: r.details,
    fields: r.fields,
    urgent: r.urgent,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    status: r.status,
  };
}

function resultFor(r: RequestRecord): Record<string, unknown> | null {
  if (r.status === "answered") {
    if (r.kind === "secret" && r.secretFile) {
      return {
        file: r.secretFile,
        instruction:
          "Use it in a command without printing it, e.g. $(cat '" +
          r.secretFile.replace(/'/g, "'\\''") +
          "'); never echo or include the value in chat.",
      };
    }
    if (r.answer) {
      return {
        summary: r.answer.summary,
        outcome: r.answer.outcome,
        note: r.answer.note,
        text: r.answer.text,
        fields: r.answer.fields,
      };
    }
    return { summary: "Answered." };
  }
  if (r.status === "timed_out") return { summary: "Timed out waiting for the user." };
  if (r.status === "forgotten") return { summary: "The user forgot or declined the request." };
  if (r.status === "cancelled") return { summary: "The request was cancelled." };
  return null;
}

function sanitizeString(value: unknown, max = 4000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function hasPasswordField(raw: unknown): boolean {
  return Array.isArray(raw) && raw.some((item) => {
    if (!item || typeof item !== "object") return false;
    const type = (item as Record<string, unknown>).type;
    return typeof type === "string" && type.toLowerCase() === "password";
  });
}

const PASSWORD_FIELD_ERROR =
  'Password fields are not supported: info field values appear in the card, state, and transcript. Use kind "secret" so the value is saved to a 0600 file and never appears in chat.';

function parseFields(raw: unknown): FieldDef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: FieldDef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    const key = sanitizeString(f.key, 80);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const field: FieldDef = { key };
    const label = sanitizeString(f.label, 200);
    if (label) field.label = label;
    if (typeof f.type === "string" && ["text", "textarea", "choice", "boolean"].includes(f.type)) {
      field.type = f.type as FieldDef["type"];
    }
    if (Array.isArray(f.options)) {
      const options = f.options
        .filter((o): o is string => typeof o === "string")
        .map((o) => o.trim().slice(0, 200))
        .filter(Boolean);
      if (options.length > 0) field.options = options;
    }
    const placeholder = sanitizeString(f.placeholder, 200);
    if (placeholder) field.placeholder = placeholder;
    if (f.required === true) field.required = true;
    out.push(field);
  }
  return out.length > 0 ? out : undefined;
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return null;
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* invalid body */
  }
  return null;
}

function writeSecretFile(value: string): string {
  ensureDir(secretsDir());
  const name = `${randomBytes(12).toString("hex")}.secret`;
  const file = join(secretsDir(), name);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, value, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
  return file;
}

function answerInfo(rec: RequestRecord, body: Record<string, unknown>): AnswerRecord {
  if ((rec.fields ?? []).some((def) => (def.type as string | undefined) === "password")) {
    throw new Error(PASSWORD_FIELD_ERROR);
  }
  const text = sanitizeString(body.text, 4000);
  const rawFields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
  const fields: Record<string, string | boolean | string[]> = {};
  const parts: string[] = [];
  for (const def of rec.fields ?? []) {
    const raw = rawFields[def.key];
    if (raw === undefined || raw === null || raw === "") {
      if (def.required) throw new Error(`Field "${def.label ?? def.key}" is required.`);
      continue;
    }
    if (def.type === "boolean") {
      const value = raw === true || raw === "true";
      fields[def.key] = value;
      parts.push(`${def.label ?? def.key}: ${value ? "yes" : "no"}`);
    } else if (Array.isArray(raw)) {
      const values = raw.filter((v): v is string => typeof v === "string").map((v) => v.slice(0, 1000));
      fields[def.key] = values;
      parts.push(`${def.label ?? def.key}: ${values.join(", ")}`);
    } else if (typeof raw === "string") {
      const value = raw.slice(0, 4000);
      if (def.type === "choice" && def.options && !def.options.includes(value)) {
        throw new Error(`Field "${def.label ?? def.key}" has an unknown option.`);
      }
      fields[def.key] = value;
      parts.push(`${def.label ?? def.key}: ${value}`);
    }
  }
  if (text) parts.push(text);
  return { summary: parts.join("\n") || "Acknowledged.", text: text || undefined, fields: Object.keys(fields).length > 0 ? fields : undefined };
}

async function deliverAnswer(id: string): Promise<void> {
  const initial = loadState().requests.find((r) => r.id === id);
  if (!initial) return;
  let message: string;
  if (initial.kind === "secret") {
    message =
      `The user provided the secret for "${initial.title}". It is stored in a 0600 file: ${initial.secretFile ?? "(missing)"}\n` +
      `Use it in commands without printing it, e.g. $(cat '${String(initial.secretFile ?? "").replace(/'/g, "'\\''")}'). Never echo or include the value in chat.`;
  } else {
    const summary = initial.answer?.summary ?? "Answered.";
    message = `The user answered your ask_user request "${initial.title}":\n${summary}`;
  }
  try {
    const res = await engineFetch(`/api/session/${encodeURIComponent(initial.sessionID)}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: message }),
    });
    const state = loadState();
    const rec = state.requests.find((r) => r.id === id);
    if (rec) {
      rec.deliveredAt = Date.now();
      rec.deliveryError = res.ok ? null : `HTTP ${res.status}`;
      saveState(state);
    }
  } catch (err) {
    const state = loadState();
    const rec = state.requests.find((r) => r.id === id);
    if (rec) {
      rec.deliveryError = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
      saveState(state);
    }
  }
}

// ---------------------------------------------------------------------------
// Loopback bridge (engine half <-> proxy half)
// ---------------------------------------------------------------------------

const BRIDGE_TOKEN = randomBytes(32).toString("hex");

function tokenMatches(req: Request): boolean {
  const header = req.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : (req.headers.get("x-ask-user-token") ?? "").trim();
  if (!supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(BRIDGE_TOKEN);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function handleBridge(req: Request, url: URL): Promise<Response> {
  if (!tokenMatches(req)) return Response.json({ error: "forbidden" }, { status: 403 });
  markEngineCall();
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "POST" && path === "/request") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const sessionID = sanitizeString(body.sessionID, 200);
    const title = sanitizeString(body.title, 500);
    const kindRaw = sanitizeString(body.kind, 20);
    const kind: Kind = kindRaw === "secret" || kindRaw === "action" ? kindRaw : "info";
    if (!sessionID || !title) return Response.json({ error: "sessionID and title required" }, { status: 400 });
    if (hasPasswordField(body.fields)) return Response.json({ error: PASSWORD_FIELD_ERROR }, { status: 400 });
    const rawMinutes = typeof body.timeoutMinutes === "number" && Number.isFinite(body.timeoutMinutes) ? body.timeoutMinutes : DEFAULT_TIMEOUT_MIN;
    const timeoutMinutes = Math.min(1440, Math.max(0.005, rawMinutes));
    const details = sanitizeString(body.details, 8000) || undefined;
    const fields = kind === "info" ? parseFields(body.fields) : undefined;
    // Resolve the title BEFORE loading state: never hold loaded state across an
    // await, or answers/requests saved meanwhile would be overwritten.
    const titleText = await sessionTitle(sessionID);
    const now = Date.now();
    const state = loadState();
    cleanupState(state, now);
    const record: RequestRecord = {
      id: randomBytes(10).toString("hex"),
      sessionID,
      sessionTitle: titleText,
      kind,
      title,
      details,
      fields,
      urgent: body.urgent === true,
      wait: body.wait !== false,
      timeoutMinutes,
      createdAt: now,
      expiresAt: now + timeoutMinutes * 60_000,
      status: "open",
      secretFile: null,
    };
    state.requests.push(record);
    saveState(state);
    void sendRequestWebhook(record).catch(() => undefined);
    return Response.json({ id: record.id, status: record.status, expiresAt: record.expiresAt });
  }

  if (req.method === "GET" && path === "/status") {
    const id = url.searchParams.get("id") ?? "";
    const waitMs = Math.min(25_000, Math.max(0, Number(url.searchParams.get("waitMs") ?? 0) || 0));
    const deadline = Date.now() + waitMs;
    for (;;) {
      const state = loadState();
      if (cleanupState(state)) saveState(state);
      const rec = state.requests.find((r) => r.id === id);
      if (!rec) return Response.json({ error: "unknown request" }, { status: 404 });
      if (rec.status !== "open") {
        return Response.json({ id: rec.id, status: rec.status, result: resultFor(rec) });
      }
      const left = deadline - Date.now();
      if (left <= 0 || req.signal.aborted) return Response.json({ id: rec.id, status: "open" });
      const untilExpiry = Math.max(0, rec.expiresAt - Date.now());
      await waitForWake(rec.id, Math.min(left, untilExpiry || 1), req.signal);
      if (req.signal.aborted) return Response.json({ id: rec.id, status: "open" });
    }
  }

  if (req.method === "POST" && path === "/cancel") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const id = sanitizeString(body.id, 100);
    const state = loadState();
    cleanupState(state);
    const rec = state.requests.find((r) => r.id === id);
    if (!rec) return Response.json({ ok: false }, { status: 404 });
    if (rec.status === "open") {
      rec.status = "cancelled";
      rec.answeredAt = Date.now();
      saveState(state);
      wake(rec.id);
    }
    return Response.json({ ok: true });
  }

  if (req.method === "POST" && path === "/progress") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const sessionID = sanitizeString(body.sessionID, 200);
    const label = sanitizeString(body.label, 500);
    if (!sessionID || !label) return Response.json({ error: "sessionID and label required" }, { status: 400 });
    const state = loadState();
    state.progress = state.progress.filter((p) => p.sessionID !== sessionID);
    if (body.done !== true) {
      const record: ProgressRecord = { sessionID, label, updatedAt: Date.now() };
      if (typeof body.percent === "number" && Number.isFinite(body.percent)) {
        record.percent = Math.max(0, Math.min(100, body.percent));
      }
      const note = sanitizeString(body.note, 1000);
      if (note) record.note = note;
      state.progress.push(record);
    }
    saveState(state);
    return Response.json({ ok: true });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

let bridgeServer: ReturnType<typeof Bun.serve> | null = null;
let bridgeUrl = "";

function ensureBridge(): void {
  if (!bridgeServer || !bridgeUrl) return;
  const file = bridgeFile();
  try {
    const current = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
    if (
      typeof current?.pid === "number" &&
      current.pid !== process.pid &&
      pidAlive(current.pid)
    ) {
      // Another live instance of the same kind owns this file; leave it alone.
      return;
    }
  } catch {
    /* missing or invalid — rewrite our own */
  }
  try {
    writeAtomic(file, JSON.stringify({ url: bridgeUrl, token: BRIDGE_TOKEN, pid: process.pid }));
  } catch (err) {
    console.error(`[ask-user] bridge file write failed:`, err instanceof Error ? err.message : err);
  }
}

function startBridge(): void {
  seedDir();
  try {
    bridgeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        try {
          return await handleBridge(req, new URL(req.url));
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message.slice(0, 200) : "bridge error" }, { status: 500 });
        }
      },
    });
    const port = Number(bridgeServer.port);
    bridgeUrl = `http://127.0.0.1:${port}`;
    ensureBridge();
  } catch (err) {
    console.error(`[ask-user] loopback bridge failed to start:`, err instanceof Error ? err.message : err);
  }
}

function stopBridge(): void {
  try {
    bridgeServer?.stop(true);
  } catch {
    /* already stopped */
  }
  bridgeServer = null;
  try {
    const current = JSON.parse(readFileSync(bridgeFile(), "utf8")) as { token?: unknown };
    if (current?.token === BRIDGE_TOKEN) unlinkSync(bridgeFile());
  } catch {
    /* already gone or replaced by a newer hot-swapped module */
  }
}

startBridge();

// ---------------------------------------------------------------------------
// Browser routes (normal auth-gated /api/webui/ext/ask-user/* mount)
// ---------------------------------------------------------------------------

async function handleBrowser(req: Request, url: URL): Promise<Response> {
  const path = url.pathname.split("/").filter(Boolean).slice(4).join("/");
  // /api/webui/ext/ask-user/<path...> — registry strips id before handler.
  const suffix = path.replace(/^api\/webui\/ext\/ask-user\/?/, "");

  if (req.method === "GET" && suffix === "requests") {
    const state = loadState();
    if (cleanupState(state)) saveState(state);
    const open = state.requests.filter((r) => r.status === "open").sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.createdAt - b.createdAt);
    const secrets = state.requests
      .filter((r) => r.secretFile)
      .map((r) => ({
        id: r.id,
        sessionID: r.sessionID,
        sessionTitle: r.sessionTitle,
        title: r.title,
        path: r.secretFile,
        createdAt: r.secretCreatedAt ?? r.createdAt,
        expiresAt: r.secretExpiresAt,
      }));
    return Response.json({
      data: {
        requests: open.map(publicRequest),
        secrets,
        progress: state.progress,
        now: Date.now(),
        engine: {
          connected: state.engineCallAt !== undefined,
          lastCallAt: state.engineCallAt ?? null,
        },
      },
    });
  }

  if (req.method === "POST" && suffix === "answer") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const id = sanitizeString(body.id, 100);
    const state = loadState();
    cleanupState(state);
    const rec = state.requests.find((r) => r.id === id);
    if (!rec) return Response.json({ error: "unknown request" }, { status: 404 });
    if (rec.status !== "open") return Response.json({ error: "request is not open" }, { status: 409 });
    const now = Date.now();

    if (rec.kind === "secret") {
      const value = typeof body.value === "string" ? body.value : "";
      if (!value) return Response.json({ error: "secret value required" }, { status: 400 });
      if (value.length > MAX_BODY_BYTES) return Response.json({ error: "secret too large" }, { status: 413 });
      const file = writeSecretFile(value);
      rec.secretFile = file;
      rec.secretCreatedAt = now;
      rec.secretExpiresAt = now + SECRET_TTL_MS;
      rec.status = "answered";
      rec.answeredAt = now;
      rec.answer = undefined;
      // value goes out of scope here and is never stored, logged, or returned
    } else if (rec.kind === "action") {
      const outcomeRaw = sanitizeString(body.outcome, 20).toLowerCase();
      if (outcomeRaw !== "done" && outcomeRaw !== "cannot") {
        return Response.json({ error: "outcome must be done or cannot" }, { status: 400 });
      }
      const note = sanitizeString(body.note, 1000);
      const summary = (outcomeRaw === "done" ? "Done" : "Can't do it") + (note ? ` — ${note}` : "");
      rec.answer = { summary, outcome: outcomeRaw, note: note || undefined };
      rec.status = "answered";
      rec.answeredAt = now;
    } else {
      let answer: AnswerRecord;
      try {
        answer = answerInfo(rec, body);
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : "invalid answer" }, { status: 400 });
      }
      rec.answer = answer;
      rec.status = "answered";
      rec.answeredAt = now;
    }
    saveState(state);
    wake(rec.id);
    if (!rec.wait) void deliverAnswer(rec.id).catch(() => undefined);
    return Response.json({ ok: true, status: rec.status });
  }

  if (req.method === "POST" && suffix === "forget") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const id = sanitizeString(body.id, 100);
    const state = loadState();
    cleanupState(state);
    const rec = state.requests.find((r) => r.id === id);
    if (!rec) return Response.json({ error: "unknown request" }, { status: 404 });
    if (rec.secretFile) {
      removeFileQuietly(rec.secretFile);
      rec.secretFile = null;
    }
    if (rec.status === "open") {
      rec.status = "forgotten";
      rec.answeredAt = Date.now();
      wake(rec.id);
    }
    saveState(state);
    return Response.json({ ok: true });
  }

  if (req.method === "GET" && suffix === "config") {
    const state = loadState();
    cleanupState(state);
    const normalized = normalizeWebhookUrl(state.webhook?.url);
    return Response.json({
      data: {
        webhookUrl: normalized.ok ? normalized.url : state.webhook?.url ?? "",
        valid: normalized.ok,
        error: normalized.ok ? undefined : normalized.error,
        last: state.webhook?.last ?? null,
        engine: {
          connected: state.engineCallAt !== undefined,
          lastCallAt: state.engineCallAt ?? null,
        },
      },
    });
  }

  if (req.method === "POST" && suffix === "config") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const normalized = normalizeWebhookUrl(body.webhookUrl);
    if (!normalized.ok) return Response.json({ error: normalized.error }, { status: 400 });
    const state = loadState();
    cleanupState(state);
    state.webhook ??= {};
    if (state.webhook.url !== normalized.url) state.webhook.last = null;
    state.webhook.url = normalized.url;
    saveState(state);
    return Response.json({ ok: true, webhookUrl: normalized.url });
  }

  if (req.method === "POST" && suffix === "webhook/test") {
    const body = await readJson(req);
    const state = loadState();
    cleanupState(state);
    const normalized = normalizeWebhookUrl(body?.webhookUrl ?? state.webhook?.url);
    if (!normalized.ok) return Response.json({ ok: false, error: normalized.error }, { status: 400 });
    if (!normalized.url) return Response.json({ ok: false, error: "Set a webhook URL first." }, { status: 400 });
    const explicitUrl = body?.webhookUrl !== undefined;
    const result = await postWebhook(normalized.url, {
      title: "Test notification",
      kind: "test",
      sessionTitle: "ask-user webhook test",
      link: appBaseUrl(),
    });
    // Re-load after the await so requests/answers/config changes made while the
    // webhook was in flight are preserved.
    const fresh = loadState();
    fresh.webhook ??= {};
    let changed = false;
    if (explicitUrl) {
      fresh.webhook.url = normalized.url;
      changed = true;
    }
    if (fresh.webhook.url === normalized.url) {
      fresh.webhook.last = result;
      changed = true;
    }
    if (changed) saveState(fresh);
    return Response.json({ ok: result.ok, result });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

export default {
  routes: [
    { method: "GET", path: "health", handler: () => Response.json({ ok: true, id: "ask-user" }) },
    { method: "GET", path: "requests", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "answer", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "forget", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "GET", path: "config", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "config", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
    { method: "POST", path: "webhook/test", handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url) },
  ],
  onEvent: async (evt: { type?: string; data?: unknown }) => {
    if (evt.type !== "session.deleted") return;
    const sessionID = (evt.data as { sessionID?: unknown } | undefined)?.sessionID;
    if (typeof sessionID !== "string" || !sessionID) return;
    const state = loadState();
    let changed = false;
    for (const rec of state.requests) {
      if (rec.sessionID !== sessionID) continue;
      if (rec.secretFile) {
        removeFileQuietly(rec.secretFile);
        rec.secretFile = null;
        changed = true;
      }
      if (rec.status === "open") {
        rec.status = "cancelled";
        rec.answeredAt = Date.now();
        wake(rec.id);
        changed = true;
      }
    }
    const before = state.progress.length;
    state.progress = state.progress.filter((p) => p.sessionID !== sessionID);
    if (state.progress.length !== before) changed = true;
    if (changed) saveState(state);
  },
  pollers: [
    {
      id: "bridge-recovery",
      intervalMs: 1_000,
      run: () => {
        ensureBridge();
      },
    },
    {
      id: "cleanup",
      intervalMs: 30_000,
      run: async () => {
        const state = loadState();
        if (cleanupState(state)) saveState(state);
      },
    },
  ],
  dispose: () => {
    stopBridge();
  },
};
