/**
 * complaints — proxy stratum.
 *
 * Each machine keeps its own complaints durably in a 0600 state.json under
 * `$XDG_STATE_HOME/opencode-webui/complaints/` (atomic writes, isolated per
 * machine / sandbox instance). The browser routes (`/api/webui/ext/complaints/
 * list`, `update`) serve the local store; paired machines are read directly
 * through the existing `/api/webui/m/<id>/...` route — no copying or second
 * sync. The engine half talks to a tiny loopback bridge (`bridge.json`, 0600)
 * so the `complain` tool returns at once without holding engine credentials.
 *
 * All text is data: it is stored and returned to be displayed, never executed
 * or followed. Secret-looking values are blanked before anything is stored.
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
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";

type Kind = "broken" | "unexpected" | "hard";
type Status = "open" | "fixed" | "wontfix";

interface Occurrence {
  at: number;
  machineID: string;
  machineName: string;
  providerID: string;
  modelID: string;
  variant: string;
  agent: string;
  sessionID: string;
  sessionTitle: string;
  messageID: string;
  complainCallID: string;
  failedCallID: string;
  failedTool: string;
  errorLine: string;
}

interface SessionRef {
  sessionID: string;
  sessionTitle: string;
  providerID: string;
  modelID: string;
  variant: string;
  agent: string;
  messageID: string;
  firstAt: number;
  lastAt: number;
  count: number;
}

interface ComplaintRecord {
  id: string;
  kind: Kind;
  where: string;
  what: string;
  workaround: string;
  detail: string;
  status: Status;
  note: string;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
  count: number;
  projectID: string;
  projectDir: string;
  machineID: string;
  machineName: string;
  /** Set when a fixed complaint is reported again and reopens. */
  cameBackAt?: number;
  /** Last 20 occurrences (oldest → newest). */
  occurrences: Occurrence[];
  /** Every distinct session this problem was seen in (newest last). */
  sessions: SessionRef[];
}

interface State {
  version: 1;
  records: ComplaintRecord[];
  /** sessionID -> complaint submission timestamps within the last hour. */
  submissions: Record<string, number[]>;
  /** Last time the engine-half plugin reached this proxy bridge. */
  engineCallAt?: number;
}

const MAX_DETAIL_BYTES = 2048;
const MAX_OCCURRENCES = 20;
const LIMIT_PER_HOUR = 20;
const HOUR_MS = 60 * 60_000;
const MAX_BODY_BYTES = 100_000;
const BRIDGE_TOKEN = randomBytes(32).toString("hex");

// ---------------------------------------------------------------------------
// Paths / persistence
// ---------------------------------------------------------------------------

function xdgPath(value: string | undefined, fallback: string): string {
  return typeof value === "string" && value.length > 0 && isAbsolute(value) ? value : fallback;
}

function stateBase(): string {
  return xdgPath(process.env.XDG_STATE_HOME, join(homedir(), ".local", "state"));
}

function stateRoot(): string {
  return join(stateBase(), "opencode-webui", "complaints");
}

function stateFile(): string {
  return join(stateRoot(), "state.json");
}

function bridgeFileName(): string {
  return process.env.WEBUI_SANDBOX === "1" ? "bridge.sandbox.json" : "bridge.json";
}

function bridgeFile(): string {
  return join(stateRoot(), bridgeFileName());
}

function sandboxMode(): boolean {
  return process.env.WEBUI_SANDBOX === "1";
}

function proxyPort(): number {
  const raw = Number(process.env.WEBUI_PROXY_PORT);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : 4097;
}

function instanceFile(base: string): string {
  return join(stateBase(), "opencode-webui", sandboxMode() ? `${base}.sandbox-${proxyPort()}.json` : `${base}.json`);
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

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function emptyState(): State {
  return { version: 1, records: [], submissions: {} };
}

function validKind(v: unknown): v is Kind {
  return v === "broken" || v === "unexpected" || v === "hard";
}

function validStatus(v: unknown): v is Status {
  return v === "open" || v === "fixed" || v === "wontfix";
}

function normalizeOccurrence(raw: unknown): Occurrence | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown, max = 300): string => (typeof v === "string" ? v.slice(0, max) : "");
  return {
    at: typeof o.at === "number" && Number.isFinite(o.at) ? o.at : 0,
    machineID: str(o.machineID, 200),
    machineName: str(o.machineName, 300),
    providerID: str(o.providerID, 120),
    modelID: str(o.modelID, 200),
    variant: str(o.variant, 120),
    agent: str(o.agent, 120),
    sessionID: str(o.sessionID, 200),
    sessionTitle: str(o.sessionTitle, 500),
    messageID: str(o.messageID, 200),
    complainCallID: str(o.complainCallID, 200),
    failedCallID: str(o.failedCallID, 200),
    failedTool: str(o.failedTool, 120),
    errorLine: str(o.errorLine, 500),
  };
}

function normalizeSessionRef(raw: unknown): SessionRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown, max = 300): string => (typeof v === "string" ? v.slice(0, max) : "");
  return {
    sessionID: str(o.sessionID, 200),
    sessionTitle: str(o.sessionTitle, 500),
    providerID: str(o.providerID, 120),
    modelID: str(o.modelID, 200),
    variant: str(o.variant, 120),
    agent: str(o.agent, 120),
    messageID: str(o.messageID, 200),
    firstAt: typeof o.firstAt === "number" && Number.isFinite(o.firstAt) ? o.firstAt : 0,
    lastAt: typeof o.lastAt === "number" && Number.isFinite(o.lastAt) ? o.lastAt : 0,
    count: typeof o.count === "number" && Number.isFinite(o.count) && o.count > 0 ? o.count : 1,
  };
}

function normalizeRecord(raw: unknown): ComplaintRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  if (!validKind(r.kind)) return null;
  const str = (v: unknown, max = 2000): string => (typeof v === "string" ? v.slice(0, max) : "");
  const occurrences = (Array.isArray(r.occurrences) ? r.occurrences : [])
    .map(normalizeOccurrence)
    .filter((x): x is Occurrence => x !== null)
    .slice(-MAX_OCCURRENCES);
  const sessions = (Array.isArray(r.sessions) ? r.sessions : [])
    .map(normalizeSessionRef)
    .filter((x): x is SessionRef => x !== null);
  const createdAt = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : Date.now();
  const lastSeenAt = typeof r.lastSeenAt === "number" && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : createdAt;
  return {
    id: r.id,
    kind: r.kind,
    where: str(r.where, 1000),
    what: str(r.what, 2000),
    workaround: str(r.workaround, 3000),
    detail: str(r.detail, MAX_DETAIL_BYTES),
    status: validStatus(r.status) ? r.status : "open",
    note: str(r.note, 4096),
    createdAt,
    updatedAt: typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : lastSeenAt,
    lastSeenAt,
    count: typeof r.count === "number" && Number.isFinite(r.count) && r.count > 0 ? r.count : 1,
    projectID: str(r.projectID, 200),
    projectDir: str(r.projectDir, 1000),
    machineID: str(r.machineID, 200),
    machineName: str(r.machineName, 300),
    ...(typeof r.cameBackAt === "number" && Number.isFinite(r.cameBackAt) ? { cameBackAt: r.cameBackAt } : {}),
    occurrences,
    sessions,
  };
}

function loadState(): State {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), "utf8")) as Partial<State>;
    const records = (Array.isArray(parsed.records) ? parsed.records : [])
      .map(normalizeRecord)
      .filter((r): r is ComplaintRecord => r !== null);
    const submissions: Record<string, number[]> = {};
    if (parsed.submissions && typeof parsed.submissions === "object" && !Array.isArray(parsed.submissions)) {
      for (const [sid, arr] of Object.entries(parsed.submissions)) {
        if (!Array.isArray(arr)) continue;
        const times = arr.filter((t): t is number => typeof t === "number" && Number.isFinite(t));
        if (times.length > 0) submissions[sid] = times;
      }
    }
    const engineCallAt =
      typeof parsed.engineCallAt === "number" && Number.isFinite(parsed.engineCallAt)
        ? parsed.engineCallAt
        : undefined;
    return {
      version: 1,
      records,
      submissions,
      ...(engineCallAt !== undefined ? { engineCallAt } : {}),
    };
  } catch {
    return emptyState();
  }
}

function saveState(state: State): void {
  writeAtomic(stateFile(), JSON.stringify(state));
}

let mutationQueue: Promise<unknown> = Promise.resolve();

/** Serialize read-modify-write state mutations (async enrichment happens before). */
function mutateState<T>(fn: (state: State) => T | Promise<T>): Promise<T> {
  const run = mutationQueue.then(async () => {
    const state = loadState();
    const result = await fn(state);
    saveState(state);
    return result;
  });
  mutationQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function markEngineCall(): void {
  try {
    const state = loadState();
    const now = Date.now();
    if (state.engineCallAt !== undefined && now - state.engineCallAt < 60_000) return;
    state.engineCallAt = now;
    saveState(state);
  } catch {
    /* marker is best effort */
  }
}

// ---------------------------------------------------------------------------
// Machine identity + moved marks (read-only reuse of the existing machine state)
// ---------------------------------------------------------------------------

interface LocalMachine {
  id: string;
  name: string;
}

function currentMachine(): LocalMachine {
  try {
    const parsed = JSON.parse(readFileSync(instanceFile("machines"), "utf8")) as {
      self?: { id?: unknown; name?: unknown };
    };
    const id = typeof parsed.self?.id === "string" ? parsed.self.id : "";
    const name =
      typeof parsed.self?.name === "string" && parsed.self.name.trim()
        ? parsed.self.name.trim()
        : hostname() || "machine";
    return { id, name };
  } catch {
    return { id: "", name: hostname() || "machine" };
  }
}

interface MovedMark {
  movedTo?: string;
  movedFrom?: string;
  at: number;
}

function readMovedMarks(sessionIDs?: Set<string>): Record<string, MovedMark> {
  const out: Record<string, MovedMark> = {};
  try {
    const parsed = JSON.parse(readFileSync(instanceFile("moved"), "utf8")) as {
      marks?: Record<string, unknown>;
      moved?: Record<string, unknown>;
    };
    const raw =
      parsed.marks && typeof parsed.marks === "object"
        ? parsed.marks
        : parsed.moved && typeof parsed.moved === "object"
          ? parsed.moved
          : {};
    for (const [sid, value] of Object.entries(raw)) {
      if (sessionIDs && !sessionIDs.has(sid)) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const m = value as Record<string, unknown>;
      const mark: MovedMark = { at: typeof m.at === "number" ? m.at : 0 };
      if (typeof m.movedTo === "string" && m.movedTo) mark.movedTo = m.movedTo;
      if (typeof m.movedFrom === "string" && m.movedFrom) mark.movedFrom = m.movedFrom;
      if (mark.movedTo || mark.movedFrom) out[sid] = mark;
    }
  } catch {
    /* no moves yet / older build */
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text hygiene: secret blanking, size limits, ids
// ---------------------------------------------------------------------------

const BLANK = "[blanked]";

/** Blank values that look like keys, tokens or passwords before storing. */
function redactSecrets(raw: string): string {
  let s = raw;
  if (!s) return "";
  // PEM blocks
  s = s.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, BLANK);
  // scheme://user:password@host
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, `$1$2:${BLANK}@`);
  // Authorization / bearer / basic tokens
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${BLANK}`);
  s = s.replace(
    /(\bauthorization\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n,;]+)/gi,
    (_m, key: string) => `${key}${BLANK}`,
  );
  // key=value / key: value / key is value
  s = s.replace(
    /\b(password|passwd|pwd|pass|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|credentials?)\b(\s*(?:[:=]|\bis\b|\bwas\b)\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, key: string, sep: string) => `${key}${sep}${BLANK}`,
  );
  // --password x / --token=x flags
  s = s.replace(
    /(--?[a-z0-9-]*(?:password|passwd|secret|token|api-?key|access-?key)[a-z0-9-]*)(\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, flag: string, sep: string) => `${flag}${sep}${BLANK}`,
  );
  // Well-known key/token shapes
  s = s.replace(
    /\b(sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g,
    BLANK,
  );
  return s;
}

function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

function cleanText(value: unknown, maxBytes: number): string {
  if (typeof value !== "string") return "";
  const raw = value.length > 32768 ? value.slice(0, 32768) : value;
  return truncateUtf8(redactSecrets(raw).trim(), maxBytes);
}

function cleanId(value: unknown, max = 200): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Engine lookup for occurrence context
// ---------------------------------------------------------------------------

function engineServiceInfo(): { url: string; password?: string } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(stateBase(), "opencode", "service.json"), "utf8")) as {
      url?: unknown;
      password?: unknown;
    };
    if (typeof parsed.url === "string" && parsed.url) {
      return {
        url: parsed.url.replace(/\/+$/, ""),
        password: typeof parsed.password === "string" ? parsed.password : undefined,
      };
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
    signal: init.signal ?? AbortSignal.timeout(1800),
  });
}

interface ToolPartRef {
  message: Record<string, unknown>;
  part: Record<string, unknown>;
  order: number;
}

function toolPartsOf(messages: Record<string, unknown>[]): ToolPartRef[] {
  const out: ToolPartRef[] = [];
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) continue;
      const p = part as Record<string, unknown>;
      if (p.type !== "tool") continue;
      out.push({ message, part: p, order: out.length });
    }
  }
  return out;
}

function isComplainToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  return name === "complain" || name === "tools.complain" || name.endsWith(".complain") || name.endsWith("/complain");
}

function inputString(input: Record<string, unknown> | null, key: string): string {
  const v = input?.[key];
  return typeof v === "string" ? v.trim() : "";
}

function partMatchesComplaint(part: Record<string, unknown>, rawWhat: string, rawWhere: string, kind: string): boolean {
  const state = part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : null;
  const input = state?.input && typeof state.input === "object" ? (state.input as Record<string, unknown>) : null;
  if (!input) return false;
  return (
    inputString(input, "what") === rawWhat.trim() &&
    inputString(input, "where") === rawWhere.trim() &&
    inputString(input, "kind").toLowerCase() === kind
  );
}

function shortErrorLine(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let s = raw.replace(/<tool-repair>[\s\S]*?<\/tool-repair>/g, " ").trim();
  if (!s) return "";
  const line = s.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? s;
  return truncateUtf8(redactSecrets(line), 300);
}

function errorLineOf(part: Record<string, unknown> | undefined): string {
  if (!part) return "";
  const state = part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : null;
  if (!state || state.status !== "error") return "";
  const err = state.error;
  if (typeof err === "string") return shortErrorLine(err);
  if (err && typeof err === "object" && !Array.isArray(err)) {
    return shortErrorLine((err as Record<string, unknown>).message);
  }
  return "";
}

interface Enriched {
  providerID: string;
  modelID: string;
  variant: string;
  agent: string;
  sessionTitle: string;
  projectID: string;
  projectDir: string;
  messageID: string;
  complainCallID: string;
  failedCallID: string;
  failedTool: string;
  errorLine: string;
}

async function enrichOccurrence(body: Record<string, unknown>, cleaned: { where: string; what: string; kind: Kind }): Promise<Enriched> {
  const sessionID = cleanId(body.sessionID);
  const ctxMessageID = cleanId(body.messageID);
  const ctxCallID = cleanId(body.callID);
  const ctxAgent = cleanText(body.agent, 120);
  const rawWhat = typeof body.what === "string" ? body.what : "";
  const rawWhere = typeof body.where === "string" ? body.where : "";
  const callRef = cleanText(body.call, 200);

  const empty: Enriched = {
    providerID: "",
    modelID: "",
    variant: "",
    agent: ctxAgent,
    sessionTitle: "",
    projectID: "",
    projectDir: "",
    messageID: ctxMessageID,
    complainCallID: ctxCallID,
    failedCallID: "",
    failedTool: "",
    errorLine: "",
  };
  if (!sessionID) return empty;

  const [detailRes, messagesRes] = await Promise.allSettled([
    engineFetch(`/api/session/${encodeURIComponent(sessionID)}`, { signal: AbortSignal.timeout(1500) }),
    engineFetch(`/api/session/${encodeURIComponent(sessionID)}/message?limit=100&order=desc`, {
      signal: AbortSignal.timeout(1800),
    }),
  ]);

  if (detailRes.status === "fulfilled" && detailRes.value.ok) {
    try {
      const parsed = (await detailRes.value.json()) as { data?: Record<string, unknown> };
      const d = parsed?.data && typeof parsed.data === "object" ? parsed.data : null;
      if (d) {
        if (typeof d.title === "string") empty.sessionTitle = truncateUtf8(redactSecrets(d.title.trim()), 500);
        if (typeof d.projectID === "string") empty.projectID = cleanId(d.projectID, 200);
        const location = d.location && typeof d.location === "object" ? (d.location as Record<string, unknown>) : null;
        if (location && typeof location.directory === "string") {
          empty.projectDir = truncateUtf8(redactSecrets(location.directory.trim()), 1000);
        }
      }
    } catch {
      /* context is best effort */
    }
  }

  let messages: Record<string, unknown>[] = [];
  if (messagesRes.status === "fulfilled" && messagesRes.value.ok) {
    try {
      const parsed = (await messagesRes.value.json()) as { data?: unknown };
      if (Array.isArray(parsed?.data)) {
        messages = (parsed.data as unknown[]).filter(
          (m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m),
        );
      }
    } catch {
      /* context is best effort */
    }
  }
  messages.sort((a, b) => {
    const ta = (a.time as { created?: unknown } | undefined)?.created;
    const tb = (b.time as { created?: unknown } | undefined)?.created;
    const diff = (typeof ta === "number" ? ta : 0) - (typeof tb === "number" ? tb : 0);
    if (diff !== 0) return diff;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });

  const parts = toolPartsOf(messages);
  let current: ToolPartRef | null = null;
  if (ctxMessageID || ctxCallID) {
    current =
      parts.find((tp) => {
        if (ctxMessageID && tp.message.id !== ctxMessageID) return false;
        if (ctxCallID && tp.part.id !== ctxCallID) return false;
        if (!ctxCallID && !isComplainToolName(tp.part.name)) return false;
        return true;
      }) ?? null;
    if (!current && ctxCallID) {
      current = parts.find((tp) => tp.part.id === ctxCallID) ?? null;
    }
    if (!current && ctxMessageID) {
      current =
        parts.find((tp) => tp.message.id === ctxMessageID && isComplainToolName(tp.part.name)) ?? null;
    }
  } else {
    const matches = parts.filter(
      (tp) => isComplainToolName(tp.part.name) && partMatchesComplaint(tp.part, rawWhat, rawWhere, cleaned.kind),
    );
    current = matches.length > 0 ? matches[matches.length - 1]! : null;
  }

  let message: Record<string, unknown> | null = current?.message ?? null;
  if (!message && ctxMessageID) {
    message = messages.find((m) => m.id === ctxMessageID) ?? null;
  }
  if (!message && current) message = current.message;

  // If the engine did not hand ids, look them up; missing stays empty.
  if (current) {
    if (!empty.messageID && typeof current.message.id === "string") empty.messageID = cleanId(current.message.id);
    if (!empty.complainCallID && typeof current.part.id === "string") empty.complainCallID = cleanId(current.part.id);
  } else if (!ctxMessageID && !ctxCallID) {
    const found = parts
      .filter(
        (tp) => isComplainToolName(tp.part.name) && partMatchesComplaint(tp.part, rawWhat, rawWhere, cleaned.kind),
      )
      .pop();
    if (found) {
      if (typeof found.message.id === "string") empty.messageID = cleanId(found.message.id);
      if (typeof found.part.id === "string") empty.complainCallID = cleanId(found.part.id);
    }
  }

  if (message) {
    const model = message.model && typeof message.model === "object" ? (message.model as Record<string, unknown>) : null;
    if (model) {
      if (typeof model.providerID === "string") empty.providerID = cleanId(model.providerID, 120);
      const id = typeof model.id === "string" ? model.id : typeof model.modelID === "string" ? model.modelID : "";
      if (id) empty.modelID = cleanId(id, 200);
      if (typeof model.variant === "string") empty.variant = cleanId(model.variant, 120);
    }
    if (!empty.agent && typeof message.agent === "string") empty.agent = cleanText(message.agent, 120);
  }

  const before = current ? current.order : parts.length;
  let failed: ToolPartRef | null = null;
  if (callRef) {
    const byId = parts.find((tp) => tp.part.id === callRef);
    if (byId) {
      failed = byId;
    } else {
      const byName = parts.filter((tp) => tp.part.name === callRef);
      if (byName.length > 0) {
        const errored = byName.filter((tp) => {
          const st = tp.part.state as Record<string, unknown> | undefined;
          return st?.status === "error";
        });
        failed = errored.length > 0 ? errored[errored.length - 1]! : byName[byName.length - 1]!;
      }
    }
  } else {
    for (let i = before - 1; i >= 0; i--) {
      const st = parts[i]!.part.state as Record<string, unknown> | undefined;
      if (st?.status === "error") {
        failed = parts[i]!;
        break;
      }
    }
  }
  if (failed) {
    if (typeof failed.part.id === "string") empty.failedCallID = cleanId(failed.part.id);
    if (typeof failed.part.name === "string") empty.failedTool = cleanText(failed.part.name, 120);
    empty.errorLine = errorLineOf(failed.part);
  }
  return empty;
}

// ---------------------------------------------------------------------------
// Dedupe / merge
// ---------------------------------------------------------------------------

function normalizeSentence(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function similarSentence(a: string, b: string): boolean {
  const na = normalizeSentence(a);
  const nb = normalizeSentence(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = na.split(" ").filter(Boolean);
  const tb = nb.split(" ").filter(Boolean);
  if (ta.length < 3 || tb.length < 3) return false;
  const sa = new Set(ta);
  const sb = new Set(tb);
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union > 0 && inter / union >= 0.6;
}

function findExisting(state: State, kind: Kind, where: string, what: string): ComplaintRecord | null {
  const nw = normalizeSentence(where);
  const matches = state.records.filter(
    (r) => r.kind === kind && normalizeSentence(r.where) === nw && similarSentence(r.what, what),
  );
  if (matches.length === 0) return null;
  // Prefer an open entry, then the most recent one.
  matches.sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || b.lastSeenAt - a.lastSeenAt);
  return matches[0]!;
}

function upsertRecord(
  state: State,
  input: {
    kind: Kind;
    where: string;
    what: string;
    workaround: string;
    detail: string;
    projectID: string;
    projectDir: string;
    machineID: string;
    machineName: string;
  },
  occ: Occurrence,
  now: number,
): { record: ComplaintRecord; created: boolean; reopened: boolean } {
  const existing = findExisting(state, input.kind, input.where, input.what);
  const sessionRef: SessionRef = {
    sessionID: occ.sessionID,
    sessionTitle: occ.sessionTitle,
    providerID: occ.providerID,
    modelID: occ.modelID,
    variant: occ.variant,
    agent: occ.agent,
    messageID: occ.messageID,
    firstAt: now,
    lastAt: now,
    count: 1,
  };
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = now;
    existing.updatedAt = now;
    if (!existing.detail && input.detail) existing.detail = input.detail;
    if (!existing.workaround && input.workaround) existing.workaround = input.workaround;
    if (input.machineID) existing.machineID = input.machineID;
    if (input.machineName) existing.machineName = input.machineName;
    existing.occurrences = [...existing.occurrences, occ].slice(-MAX_OCCURRENCES);
    const prevRef = existing.sessions.find((s) => s.sessionID === occ.sessionID);
    if (prevRef) {
      prevRef.lastAt = now;
      prevRef.count += 1;
      if (occ.sessionTitle) prevRef.sessionTitle = occ.sessionTitle;
      if (occ.providerID) prevRef.providerID = occ.providerID;
      if (occ.modelID) prevRef.modelID = occ.modelID;
      if (occ.variant) prevRef.variant = occ.variant;
      if (occ.agent) prevRef.agent = occ.agent;
      if (occ.messageID) prevRef.messageID = occ.messageID;
    } else {
      existing.sessions.push(sessionRef);
    }
    let reopened = false;
    if (existing.status === "fixed") {
      existing.status = "open";
      existing.cameBackAt = now;
      reopened = true;
    }
    return { record: existing, created: false, reopened };
  }
  const record: ComplaintRecord = {
    id: `cmp_${randomBytes(8).toString("hex")}`,
    kind: input.kind,
    where: input.where,
    what: input.what,
    workaround: input.workaround,
    detail: input.detail,
    status: "open",
    note: "",
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    count: 1,
    projectID: input.projectID,
    projectDir: input.projectDir,
    machineID: input.machineID,
    machineName: input.machineName,
    occurrences: [occ],
    sessions: [sessionRef],
  };
  state.records.push(record);
  return { record, created: true, reopened: false };
}

function recentFor(state: State, sessionID: string, now: number): number[] {
  const arr = state.submissions[sessionID];
  if (!Array.isArray(arr)) return [];
  return arr.filter((t) => typeof t === "number" && Number.isFinite(t) && now - t < HOUR_MS && t <= now);
}

function pruneSubmissions(state: State, now: number, except?: string): void {
  for (const [sid, arr] of Object.entries(state.submissions)) {
    if (sid === except) continue;
    const kept = Array.isArray(arr) ? arr.filter((t) => typeof t === "number" && now - t < HOUR_MS && t <= now) : [];
    if (kept.length > 0) state.submissions[sid] = kept;
    else delete state.submissions[sid];
  }
}

const LIMIT_MESSAGE = "complain: limit reached — 20 complaints per session per hour; not recorded.";

async function handleBridgeAdd(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sessionID = cleanId(body.sessionID);
  if (!sessionID) {
    return { ok: false, message: "complain: no session id in this tool context; not recorded." };
  }
  const what = cleanText(body.what, 1024);
  const where = cleanText(body.where, 512);
  const workaround = cleanText(body.workaround, 2048);
  const kindRaw = cleanText(body.kind, 20).toLowerCase();
  const detail = cleanText(body.detail, MAX_DETAIL_BYTES);
  if (!what || !where || !workaround) {
    return { ok: false, message: "complain: add needs `what`, `where`, `kind` and `workaround`; not recorded." };
  }
  if (!validKind(kindRaw)) {
    return { ok: false, message: "complain: `kind` must be broken, unexpected or hard; not recorded." };
  }
  const kind: Kind = kindRaw;
  const now = Date.now();
  const pre = loadState();
  if (recentFor(pre, sessionID, now).length >= LIMIT_PER_HOUR) {
    return { ok: false, limited: true, message: LIMIT_MESSAGE };
  }

  const enriched = await enrichOccurrence(body, { where, what, kind });
  const machine = currentMachine();
  return mutateState((state) => {
    const at = Date.now();
    const recent = recentFor(state, sessionID, at);
    if (recent.length >= LIMIT_PER_HOUR) {
      state.submissions[sessionID] = recent;
      pruneSubmissions(state, at, sessionID);
      return { ok: false, limited: true, message: LIMIT_MESSAGE };
    }
    recent.push(at);
    state.submissions[sessionID] = recent;
    pruneSubmissions(state, at, sessionID);

    const occ: Occurrence = {
      at,
      machineID: machine.id,
      machineName: machine.name,
      providerID: enriched.providerID,
      modelID: enriched.modelID,
      variant: enriched.variant,
      agent: enriched.agent,
      sessionID,
      sessionTitle: enriched.sessionTitle,
      messageID: enriched.messageID,
      complainCallID: enriched.complainCallID,
      failedCallID: enriched.failedCallID,
      failedTool: enriched.failedTool,
      errorLine: enriched.errorLine,
    };
    const result = upsertRecord(
      state,
      {
        kind,
        where,
        what,
        workaround,
        detail,
        projectID: enriched.projectID,
        projectDir: enriched.projectDir,
        machineID: machine.id,
        machineName: machine.name,
      },
      occ,
      at,
    );
    const message = result.created
      ? "Complaint recorded."
      : result.reopened
        ? `Complaint reopened — it came back (seen ${result.record.count} times).`
        : `Complaint recorded on the existing entry (seen ${result.record.count} times).`;
    return {
      ok: true,
      id: result.record.id,
      count: result.record.count,
      created: result.created,
      reopened: result.reopened,
      message,
    };
  });
}

function engineRecordView(r: ComplaintRecord): Record<string, unknown> {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const occ of r.occurrences) {
    const label = occ.modelID
      ? `${occ.providerID ? `${occ.providerID}/` : ""}${occ.modelID}${occ.variant ? ` (${occ.variant})` : ""}`
      : "";
    if (label && !seen.has(label)) {
      seen.add(label);
      models.push(label);
    }
  }
  return {
    id: r.id,
    kind: r.kind,
    where: r.where,
    what: r.what,
    workaround: r.workaround,
    detail: r.detail,
    count: r.count,
    lastSeenAt: r.lastSeenAt,
    projectID: r.projectID,
    projectDir: r.projectDir,
    models,
    sessions: r.sessions.map((s) => ({ sessionID: s.sessionID, title: s.sessionTitle })),
  };
}

function handleBridgeList(body: Record<string, unknown>): Record<string, unknown> {
  const whereFilter = cleanText(body.where, 512).toLowerCase();
  const state = loadState();
  const open = state.records
    .filter((r) => r.status === "open")
    .filter((r) => !whereFilter || r.where.toLowerCase().includes(whereFilter))
    .sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt);
  return { ok: true, records: open.map(engineRecordView) };
}

// ---------------------------------------------------------------------------
// Loopback bridge (engine half <-> proxy half)
// ---------------------------------------------------------------------------

function tokenMatches(req: Request): boolean {
  const header = req.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ")
    ? header.slice(7).trim()
    : (req.headers.get("x-complaints-token") ?? "").trim();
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

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return null;
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* invalid */
  }
  return null;
}

async function handleBridge(req: Request, url: URL): Promise<Response> {
  if (!tokenMatches(req)) return Response.json({ error: "forbidden" }, { status: 403 });
  markEngineCall();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "POST" && path === "/add") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const result = await handleBridgeAdd(body);
    return Response.json(result);
  }
  if (req.method === "POST" && path === "/list") {
    const body = (await readJson(req)) ?? {};
    return Response.json(handleBridgeList(body));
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
    if (typeof current?.pid === "number" && current.pid !== process.pid && pidAlive(current.pid)) {
      // Another live instance of the same kind owns this file; leave it alone.
      return;
    }
  } catch {
    /* missing or invalid — rewrite our own */
  }
  try {
    writeAtomic(file, JSON.stringify({ url: bridgeUrl, token: BRIDGE_TOKEN, pid: process.pid }));
  } catch (err) {
    console.error(`[complaints] bridge file write failed:`, err instanceof Error ? err.message : err);
  }
}

function startBridge(): void {
  ensureDir(stateRoot());
  try {
    bridgeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        try {
          return await handleBridge(req, new URL(req.url));
        } catch (err) {
          return Response.json(
            { error: err instanceof Error ? err.message.slice(0, 200) : "bridge error" },
            { status: 500 },
          );
        }
      },
    });
    const port = Number(bridgeServer.port);
    bridgeUrl = `http://127.0.0.1:${port}`;
    ensureBridge();
  } catch (err) {
    console.error(`[complaints] loopback bridge failed to start:`, err instanceof Error ? err.message : err);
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
    /* already gone or replaced */
  }
}

startBridge();

// ---------------------------------------------------------------------------
// Browser routes (auth-gated `/api/webui/ext/complaints/*`; remote via machine route)
// ---------------------------------------------------------------------------

function sortedRecords(records: ComplaintRecord[]): ComplaintRecord[] {
  return records.slice().sort((a, b) => {
    const sa = a.status === "open" ? 0 : 1;
    const sb = b.status === "open" ? 0 : 1;
    if (sa !== sb) return sa - sb;
    if (sa === 0 && a.count !== b.count) return b.count - a.count;
    return b.lastSeenAt - a.lastSeenAt;
  });
}

function publicRecord(r: ComplaintRecord): Record<string, unknown> {
  return { ...r };
}

async function handleBrowser(req: Request, url: URL): Promise<Response> {
  const suffix = url.pathname.split("/").filter(Boolean).slice(4).join("/");

  if (req.method === "GET" && suffix === "list") {
    const state = loadState();
    const sessionIDs = new Set<string>();
    for (const r of state.records) {
      for (const occ of r.occurrences) if (occ.sessionID) sessionIDs.add(occ.sessionID);
      for (const s of r.sessions) if (s.sessionID) sessionIDs.add(s.sessionID);
    }
    return Response.json({
      data: {
        machine: currentMachine(),
        records: sortedRecords(state.records).map(publicRecord),
        moved: readMovedMarks(sessionIDs),
        engine: {
          connected: state.engineCallAt !== undefined,
          lastCallAt: state.engineCallAt ?? null,
        },
        now: Date.now(),
      },
    });
  }

  if (req.method === "POST" && suffix === "update") {
    const body = await readJson(req);
    if (!body) return Response.json({ error: "invalid body" }, { status: 400 });
    const id = cleanId(body.id);
    if (!id) return Response.json({ error: "id required" }, { status: 400 });
    const action = cleanId(body.action, 20);
    const result = await mutateState((state) => {
      const index = state.records.findIndex((r) => r.id === id);
      if (index === -1) return { status: 404, body: { error: "not found" } };
      const rec = state.records[index]!;
      const now = Date.now();
      if (action === "delete") {
        state.records.splice(index, 1);
        return { status: 200, body: { ok: true, deleted: true } };
      }
      if (action === "note") {
        rec.note = cleanText(body.note, 4096);
        rec.updatedAt = now;
        return { status: 200, body: { ok: true, record: publicRecord(rec) } };
      }
      if (action === "status") {
        const next = cleanId(body.status, 20);
        if (!validStatus(next)) return { status: 400, body: { error: "status must be open, fixed or wontfix" } };
        rec.status = next;
        delete rec.cameBackAt;
        rec.updatedAt = now;
        return { status: 200, body: { ok: true, record: publicRecord(rec) } };
      }
      return { status: 400, body: { error: "unknown action" } };
    });
    return Response.json(result.body, { status: result.status });
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

export default {
  routes: [
    { method: "GET", path: "health", handler: () => Response.json({ ok: true, id: "complaints" }) },
    {
      method: "GET",
      path: "list",
      handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url),
    },
    {
      method: "POST",
      path: "update",
      handler: (req: Request, ctx: { url: URL }) => handleBrowser(req, ctx.url),
    },
  ],
  pollers: [
    {
      id: "bridge-recovery",
      intervalMs: 3_000,
      run: () => {
        ensureBridge();
      },
    },
  ],
  dispose: () => {
    stopBridge();
  },
};
