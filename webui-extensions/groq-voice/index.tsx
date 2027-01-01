/**
 * groq-voice — "Voice input": mic button next to Send in the composer
 * (browser stratum).
 *
 * Shipped copy of the user's extension, keeping the id "groq-voice" so the
 * stored key, recordings and settings carry over and a user-dir copy with the
 * same id still wins (no second microphone). It uses only the extension
 * bridge (`window.__opencodeUI`) plus bare `react` imports and local UI
 * primitives below, so the folder also works as an external copy. The only
 * shipped-only touch is opening Settings on a missing key (dynamic import of
 * the settings dialog).
 *
 * Click to record (getUserMedia + MediaRecorder, best-supported mime first),
 * click again to stop; audio is POSTed to the folder's OWN proxy route
 * (server.ts), which holds the provider key once for the whole webui and
 * forwards to Groq, OpenAI or any OpenAI-compatible server (one request
 * shape). The transcript is space-joined onto the composer draft and the
 * composer regains focus.
 *
 * v3 shape: `activate(ctx)` with THREE entries — a `wrap` (id "groq-voice.composer")
 * on the `composer.sendActions` leaf target for the mic button + status
 * bubble, a `contribute` (id "groq-voice", matching the extension id so the
 * Settings detail page hosts it) to the `settings` collection for the
 * provider/model/key section (Settings › Extensions),
 * and a `contribute` (id "groq-voice.recording-bar") to the
 * `slot:composer.above` slot for the not-lost-while-the-composer-is-gone
 * indicator (see below).
 *
 * WHY THE RECORDER IS MODULE-LIVED (the bug this file fixes): the whole
 * Composer is REPLACED — not just hidden — whenever the agent needs you
 * (permission / question / form → PendingRequestsPanel), when the runs or
 * stash panel opens, and on a session switch. The mic button lives inside
 * that Composer (`composer.sendActions`), so it UNMOUNTS at exactly the
 * moment a prompt arrives. A component-owned recorder stopped there and threw
 * the buffered audio away — a mid-dictation permission destroyed the whole
 * recording. The engine below is therefore the ONE page-wide recorder: mounts
 * attach a view + an inserter and detach on unmount WITHOUT stopping the
 * recorder, so a composer swap no longer interrupts or discards it. The mic is
 * released only on a REAL extension teardown (activate's `ctx.onDispose` —
 * disable / delete / hot-swap) or after MAX_RECORD_MS, and a finished
 * transcript is delivered live when the composer is mounted, else merged into
 * the per-session localStorage draft the composer restores on remount.
 *
 * `slot:composer.above` is the placement core renders OUTSIDE the composer
 * swap on purpose (Conversation.tsx: "a permission countdown unmounting the
 * instant a permission arrives"). The bar contributed there shows only while
 * a recording is in flight AND the composer is gone (`liveInserter === null`),
 * so the user always has a visible, stoppable recording — never a silent hot
 * mic behind a permission dialog.
 *
 * Provider keys live in the PROXY's KV store (server.ts) — one set shared by
 * every client that connects to this webui, never sent to a browser. The
 * Groq key stored by the earlier version carries over with no action.
 */

// The ONE extension API surface, read off the bridge the page installs at
// boot (re-ensured by the runtime loader before every bundle import).
const ext = window.__opencodeUI;
const { useEffect, useRef, useState } = ext.react;

export const id = "groq-voice";

// ---------- local UI primitives (shadcn/lucide stand-ins) ----------
// External bundles cannot import `@/` or `src/` components or bare
// `lucide-react` (unresolvable outside the repo) — these tiny equivalents
// render the same controls with plain elements + design tokens.
function MicIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="16" height="16" aria-hidden="true" className={className}>
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}

function SquareIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="12" height="12" aria-hidden="true" className={className}>
      <rect width="18" height="18" x="3" y="3" rx="2" />
    </svg>
  );
}

function LoaderIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="16" height="16" aria-hidden="true" className={className}>
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}

function VButton(props: any) {
  const { variant, size, className, ...rest } = props;
  const base = "inline-flex items-center justify-center gap-1 rounded-md text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50";
  const variants: Record<string, string> = {
    ghost: "text-[color:var(--text-weak)] hover:bg-[color:var(--surface-hover-base)]",
    destructive: "bg-red-600 text-white hover:bg-red-700",
    outline: "border border-[color:var(--border-base)] bg-transparent hover:bg-[color:var(--surface-hover-base)]",
  };
  const sizes: Record<string, string> = { sm: "h-7 px-2.5", "icon-sm": "h-7 w-7" };
  return (
    <button
      {...rest}
      className={`${base} ${variants[variant] ?? variants["ghost"]} ${sizes[size] ?? sizes["sm"]} ${className ?? ""}`}
    />
  );
}

function VInput(props: any) {
  const { className, ...rest } = props;
  return (
    <input
      {...rest}
      className={`h-8 w-full rounded-md border border-[color:var(--border-base)] bg-transparent px-2.5 text-sm outline-none placeholder:text-[color:var(--text-weaker)] ${className ?? ""}`}
    />
  );
}

// ---------- constants ----------
// The folder's own proxy routes (server.ts) — same-origin fetch carries the
// session cookie, so this is the documented way to reach the proxy stratum.
const EXT_BASE = "/api/webui/ext/groq-voice";
const STATUS_MS = 6000; // transient status auto-clear
const DRAFTS_STORAGE = "webui.drafts"; // src/lib/drafts.ts — fallback path only

// ---------- shared provider config + key status (never the key itself) ----------
type ProviderId = "groq" | "openai" | "other";
const PROVIDER_IDS: ProviderId[] = ["groq", "openai", "other"];
const PROVIDER_LABELS: Record<ProviderId, string> = {
  groq: "Groq",
  openai: "OpenAI",
  other: "Other (OpenAI-compatible)",
};
const PROVIDER_DEFAULTS: Record<ProviderId, string> = {
  groq: "whisper-large-v3",
  openai: "gpt-transcribe",
  other: "whisper-1",
};

interface KeyStatus {
  set: boolean;
  source: "env" | "store" | "none";
}

interface VoiceConfig {
  provider: ProviderId;
  model: string;
  models: Record<ProviderId, string>;
  defaults: Record<ProviderId, string>;
  labels: Record<ProviderId, string>;
  otherBaseUrl: string;
  keys: Record<ProviderId, KeyStatus>;
}

let voiceConfig: VoiceConfig | null = null; // null = not fetched yet
const configListeners = new Set<() => void>();

function setVoiceConfig(next: VoiceConfig | null): void {
  voiceConfig = next;
  for (const listener of Array.from(configListeners)) {
    try {
      listener();
    } catch {
      /* listener error */
    }
  }
}

function subscribeVoiceConfig(fn: () => void): () => void {
  configListeners.add(fn);
  return () => {
    configListeners.delete(fn);
  };
}

function isProviderId(value: unknown): value is ProviderId {
  return value === "groq" || value === "openai" || value === "other";
}

function parseKeyStatus(raw: unknown): KeyStatus {
  const b = (raw ?? {}) as { set?: unknown; source?: unknown };
  const set = b.set === true;
  return { set, source: b.source === "env" ? "env" : set ? "store" : "none" };
}

function parseVoiceConfig(body: unknown): VoiceConfig | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const provider: ProviderId = isProviderId(b.provider) ? b.provider : "groq";
  const rawModels = (b.models ?? {}) as Record<string, unknown>;
  const rawDefaults = (b.defaults ?? {}) as Record<string, unknown>;
  const rawLabels = (b.labels ?? {}) as Record<string, unknown>;
  const rawKeys = (b.keys ?? {}) as Record<string, unknown>;
  const models = {} as Record<ProviderId, string>;
  const defaults = {} as Record<ProviderId, string>;
  const labels = {} as Record<ProviderId, string>;
  const keys = {} as Record<ProviderId, KeyStatus>;
  for (const p of PROVIDER_IDS) {
    defaults[p] = typeof rawDefaults[p] === "string" && rawDefaults[p] !== "" ? (rawDefaults[p] as string) : PROVIDER_DEFAULTS[p];
    models[p] = typeof rawModels[p] === "string" && rawModels[p] !== "" ? (rawModels[p] as string) : defaults[p];
    labels[p] = typeof rawLabels[p] === "string" && rawLabels[p] !== "" ? (rawLabels[p] as string) : PROVIDER_LABELS[p];
    keys[p] = parseKeyStatus(rawKeys[p]);
  }
  return {
    provider,
    model: models[provider],
    models,
    defaults,
    labels,
    otherBaseUrl: typeof b.otherBaseUrl === "string" ? b.otherBaseUrl : "",
    keys,
  };
}

/** Error text from a proxy response body (`{ error }`), else the HTTP status. */
async function proxyError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error !== "") return body.error;
  } catch {
    /* non-JSON body */
  }
  return `http ${res.status}`;
}

async function refreshVoiceConfig(): Promise<VoiceConfig | null> {
  try {
    const res = await fetch(`${EXT_BASE}/settings`);
    if (!res.ok) throw new Error(`http ${res.status}`);
    const next = parseVoiceConfig(await res.json());
    setVoiceConfig(next);
    return next;
  } catch {
    setVoiceConfig(null);
    return null;
  }
}

async function saveVoiceSettings(input: {
  provider: ProviderId;
  model: string;
  otherBaseUrl?: string;
}): Promise<{ config: VoiceConfig; clearedOtherKey: boolean }> {
  const payload: Record<string, unknown> = { provider: input.provider, model: input.model };
  if (input.otherBaseUrl !== undefined) payload.otherBaseUrl = input.otherBaseUrl;
  const res = await fetch(`${EXT_BASE}/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await proxyError(res));
  const body = (await res.json()) as Record<string, unknown>;
  const config = parseVoiceConfig(body);
  if (!config) throw new Error("bad-settings-response");
  setVoiceConfig(config);
  return { config, clearedOtherKey: body.clearedOtherKey === true };
}

async function storeProviderKey(provider: ProviderId, key: string): Promise<void> {
  const res = await fetch(`${EXT_BASE}/key`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, key }),
  });
  if (!res.ok) throw new Error(await proxyError(res));
}

async function clearProviderKey(provider: ProviderId): Promise<void> {
  const res = await fetch(`${EXT_BASE}/key?provider=${encodeURIComponent(provider)}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await proxyError(res));
}

/** Shipped-only: open Settings › Extensions › Voice input (dynamic so the
 *  folder stays usable as an external copy). */
async function openVoiceSettings(): Promise<void> {
  try {
    const mod = await import("../../src/components/settings/SettingsDialog");
    mod.openSettings("extensions", "groq-voice");
  } catch {
    /* settings dialog unavailable */
  }
}

// ---------- recordings summary (proxy-side persistence) ----------
// The proxy saves every recording (audio + sidecar + transcript) to disk. The
// Settings section shows where they land and how many exist; the retention cap
// is settable here. No full media browser — just a combined count (audio
// files, sidecars and transcripts share one dir).
interface RecordingsInfo {
  dir: string;
  count: number;
  bytes: number;
  maxRecordings: number;
  maxBytes: number;
  dirSource: "env" | "default";
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : String(Math.round(v))} ${units[i]}`;
}

async function fetchRecordings(): Promise<RecordingsInfo | null> {
  try {
    const res = await fetch(`${EXT_BASE}/recordings`);
    if (!res.ok) return null;
    const j = (await res.json()) as Partial<RecordingsInfo>;
    return {
      dir: typeof j.dir === "string" ? j.dir : "",
      count: typeof j.count === "number" ? j.count : 0,
      bytes: typeof j.bytes === "number" ? j.bytes : 0,
      maxRecordings: typeof j.maxRecordings === "number" ? j.maxRecordings : 0,
      maxBytes: typeof j.maxBytes === "number" ? j.maxBytes : 0,
      dirSource: j.dirSource === "env" ? "env" : "default",
    };
  } catch {
    return null;
  }
}

async function saveRecordingCap(maxRecordings: number): Promise<RecordingsInfo | null> {
  try {
    const res = await fetch(`${EXT_BASE}/recordings/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxRecordings }),
    });
    if (!res.ok) return null;
    return fetchRecordings();
  } catch {
    return null;
  }
}

// ---------- module-level status bus (button + bubble share it) ----------
interface VoiceStatus {
  kind: "error" | "working" | "ok";
  text: string;
}

const statusListeners = new Set<(status: VoiceStatus | null) => void>();
let currentStatus: VoiceStatus | null = null;
let statusTimer: ReturnType<typeof setTimeout> | null = null;

function setStatus(status: VoiceStatus | null): void {
  currentStatus = status;
  for (const listener of Array.from(statusListeners)) {
    try {
      listener(status);
    } catch {
      /* listener error */
    }
  }
}

function subscribeStatus(fn: (status: VoiceStatus | null) => void): () => void {
  statusListeners.add(fn);
  return () => {
    statusListeners.delete(fn);
  };
}

function getStatus(): VoiceStatus | null {
  return currentStatus;
}

function showTransient(status: VoiceStatus, ms: number = STATUS_MS): void {
  setStatus(status);
  if (statusTimer !== null) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    setStatus(null);
  }, ms);
}

function clearStatus(): void {
  if (statusTimer !== null) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  setStatus(null);
}

// ---------- helpers (full error taxonomy) ----------
function pickMimeType(): string | null {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  if (typeof window.MediaRecorder === "undefined") return null;
  for (const candidate of candidates) {
    try {
      if (window.MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function stopTracks(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) track.stop();
  } catch {
    /* ignore */
  }
}

function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError")
    return "Microphone permission denied — allow mic access in the browser and try again";
  if (name === "NotFoundError" || name === "DevicesNotFoundError")
    return "No microphone found — plug one in and try again";
  if (name === "NotReadableError" || name === "TrackStartError")
    return "Microphone is busy or unreadable — close other apps using it and try again";
  return `Could not start the microphone: ${err instanceof Error ? err.message : String(err)}`;
}

function providerLabel(): string {
  const cfg = voiceConfig;
  return cfg ? cfg.labels[cfg.provider] : "the provider";
}

function providerErrorText(error: string): string {
  const label = providerLabel();
  switch (error) {
    case "missing-key":
      return `No ${label} API key on the server — add one under Settings › Extensions › Voice input`;
    case "missing-address":
      return "No server address set for Other (OpenAI-compatible) — add one under Settings › Extensions › Voice input";
    case "address-scheme":
      return "The server address must start with http:// or https://";
    case "address-credentials":
      return "The server address must not contain a username or password";
    case "address-query":
      return "The server address must not contain a query string or fragment";
    case "bad-address":
      return "The server address is not a valid URL";
    case "redirect-blocked":
      return `${label} redirected the request — not followed, so the key never travels to another host`;
    case "missing-audio":
      return "No audio was recorded";
    default:
      return error;
  }
}

function transcriptionErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const label = providerLabel();
  if (
    msg === "missing-key" ||
    msg === "missing-address" ||
    msg === "address-scheme" ||
    msg === "address-credentials" ||
    msg === "address-query" ||
    msg === "bad-address" ||
    msg === "redirect-blocked" ||
    msg === "missing-audio"
  ) {
    return providerErrorText(msg);
  }
  if (msg === "empty-transcript") return `${label} returned an empty transcript — try speaking a little longer`;
  const match = /^http (\d{3})/.exec(msg);
  if (match !== null) {
    switch (Number(match[1])) {
      case 401:
        return `${label} rejected the API key (401) — check the key under Settings › Extensions › Voice input`;
      case 403:
        return `${label} denied access (403) — check the API key and account status`;
      case 404:
        return `${label} endpoint not found (404) — check the server address and model`;
      case 413:
        return `Recording too large for ${label} (413) — keep messages under ~25 MB`;
      case 429:
        return `${label} rate limit hit (429) — wait a moment and try again`;
      default: {
        const sep = msg.indexOf(": ");
        if (sep >= 0) return `${label} error: ${msg.slice(sep + 2)}`;
        return `${label} error (HTTP ${match[1]})`;
      }
    }
  }
  if (msg === "Failed to fetch" || msg.startsWith("NetworkError") || msg.startsWith("network"))
    return `Network error reaching ${label} — check your connection and server address`;
  return `Transcription failed: ${msg}`;
}

// ---------- transcription via the folder's proxy route (key stays server-side) ----------
// The proxy persists the audio bytes to disk (paired with a sidecar + the
// transcript) BEFORE it calls the provider; `saved` reports whether that write
// succeeded, independently of whether transcription did.
interface TranscribeResult {
  text: string;
  saved: boolean;
}

async function transcribe(
  blob: Blob,
  mimeType: string,
  sessionID: string,
  durationMs: number,
): Promise<TranscribeResult> {
  const fileExt = mimeType.includes("mp4") ? "m4a" : "webm";
  const form = new FormData();
  form.append("file", new File([blob], `voice-${Date.now()}.${fileExt}`, { type: mimeType || "audio/webm" }));
  // Sidecar provenance: which session this recording came from, and how long.
  if (sessionID !== "") form.append("sessionID", sessionID);
  if (durationMs > 0) form.append("durationMs", String(Math.round(durationMs)));
  let res: Response;
  try {
    res = await fetch(`${EXT_BASE}/transcribe`, { method: "POST", body: form });
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "network error");
  }
  if (!res.ok) throw new Error(await proxyError(res));
  const json = (await res.json()) as { text?: unknown; saved?: unknown };
  const text = typeof json.text === "string" ? json.text.trim() : "";
  if (text === "") throw new Error("empty-transcript");
  return { text, saved: json.saved !== false };
}

interface KeyTest {
  ok: boolean;
  status?: number;
  error?: string;
}

async function testProviderKey(provider: ProviderId): Promise<KeyTest> {
  try {
    const res = await fetch(`${EXT_BASE}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider }),
    });
    const body = (await res.json()) as { ok?: unknown; status?: unknown; error?: unknown };
    const status = typeof body.status === "number" ? body.status : undefined;
    if (body.ok === true) return { ok: true, status };
    return { ok: false, status, error: typeof body.error === "string" ? body.error : undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------- draft fallback (used ONLY when core predates the appendDraft prop) ----------
// The live path is the `appendDraft` rich prop on the `composer.sendActions`
// target (it flows into the composer's `text` state + refocus). This fallback
// merges into the localStorage draft map directly — the composer only picks
// it up on session switch, so it is strictly degraded.
function fallbackAppendDraft(sessionID: string, text: string): boolean {
  try {
    const raw = window.localStorage.getItem(DRAFTS_STORAGE);
    const map = (raw ? JSON.parse(raw) : {}) as Record<string, { text: string; at: number }>;
    const prev = typeof map[sessionID]?.text === "string" ? (map[sessionID]?.text as string) : "";
    const base = prev.replace(/\s+$/, "");
    map[sessionID] = { text: base === "" ? text : `${base} ${text}`, at: Date.now() };
    window.localStorage.setItem(DRAFTS_STORAGE, JSON.stringify(map));
    const area = document.querySelector("[data-oc-composer-input]");
    if (area instanceof HTMLTextAreaElement) area.focus();
    return true;
  } catch {
    return false;
  }
}

// ---------- voice settings section (Settings › Extensions) ----------
// Rendered inline in the Extensions tab via the "settings" collection — NOT
// a dialog in the composer. Provider, model, address (Other) and one key per
// provider; every value is stored on the PROXY, so one entry covers every
// client. The key itself is never returned by the proxy.
function GroqVoiceSettingsSection() {
  const [config, setConfig] = useState<VoiceConfig | null>(voiceConfig);
  const [provider, setProvider] = useState<ProviderId>(voiceConfig?.provider ?? "groq");
  const [model, setModel] = useState(() =>
    voiceConfig ? voiceConfig.models[voiceConfig.provider] : PROVIDER_DEFAULTS.groq,
  );
  const [otherBase, setOtherBase] = useState(voiceConfig?.otherBaseUrl ?? "");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"settings" | "key" | "test" | "clear" | null>(null);
  const [result, setResult] = useState<KeyTest | null>(null);
  const [flash, setFlash] = useState("");
  const [failure, setFailure] = useState("");
  const [recs, setRecs] = useState<RecordingsInfo | null>(null);
  const [cap, setCap] = useState("");
  const [savingCap, setSavingCap] = useState(false);
  const [capNote, setCapNote] = useState("");

  useEffect(() => {
    let alive = true;
    const show = (next: VoiceConfig | null): void => {
      if (!alive || !next) return;
      setConfig(next);
      setProvider(next.provider);
      setModel(next.models[next.provider]);
      setOtherBase(next.otherBaseUrl);
    };
    const unsubscribe = subscribeVoiceConfig(() => {
      if (voiceConfig) setConfig(voiceConfig);
    });
    if (voiceConfig) show(voiceConfig);
    else void refreshVoiceConfig().then(show);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    void fetchRecordings().then((info) => {
      if (info) {
        setRecs(info);
        setCap(String(info.maxRecordings));
      }
    });
  }, []);

  useEffect(() => {
    if (flash === "") return;
    const t = setTimeout(() => setFlash(""), 1800);
    return () => clearTimeout(t);
  }, [flash]);

  function failureText(msg: string): string {
    if (msg === "env-override") return "The proxy forces a Groq key via GROQ_API_KEY — unset it to manage the key here";
    if (
      msg === "missing-address" ||
      msg === "address-scheme" ||
      msg === "address-credentials" ||
      msg === "address-query" ||
      msg === "bad-address" ||
      msg === "missing-key" ||
      msg === "redirect-blocked"
    ) {
      return providerErrorText(msg);
    }
    if (msg === "bad-provider") return "Unknown provider";
    if (msg === "bad-model") return "Enter a valid model name";
    return msg;
  }

  function run(kind: "settings" | "key" | "test" | "clear", fn: () => Promise<void>): void {
    setBusy(kind);
    setFailure("");
    setResult(null);
    void fn()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setFailure(failureText(msg));
      })
      .finally(() => setBusy(null));
  }

  async function persistSettings(): Promise<{ clearedOtherKey: boolean }> {
    const saved = await saveVoiceSettings({
      provider,
      model,
      ...(provider === "other" ? { otherBaseUrl: otherBase } : {}),
    });
    setConfig(saved.config);
    setModel(saved.config.models[provider]);
    if (provider === "other") setOtherBase(saved.config.otherBaseUrl);
    return { clearedOtherKey: saved.clearedOtherKey };
  }

  function changeProvider(next: ProviderId): void {
    setProvider(next);
    setModel(config ? config.models[next] : PROVIDER_DEFAULTS[next]);
    setKey("");
    setResult(null);
    setFailure("");
    setFlash("");
  }

  function onSaveSettings(): void {
    run("settings", async () => {
      const { clearedOtherKey } = await persistSettings();
      setFlash(
        clearedOtherKey
          ? "Saved — the address changed, so the Other key was cleared"
          : "Saved — shared with every client",
      );
    });
  }

  function onSaveKey(): void {
    const value = key.trim();
    if (value === "") {
      setFailure("Enter a key first");
      return;
    }
    run("key", async () => {
      await storeProviderKey(provider, value);
      const next = await refreshVoiceConfig();
      if (next) setConfig(next);
      setKey("");
      setFlash("Key saved — shared with every client");
    });
  }

  function onTest(): void {
    run("test", async () => {
      const value = key.trim();
      const { clearedOtherKey } = await persistSettings();
      if (value !== "" && !envPinned) {
        await storeProviderKey(provider, value);
        const next = await refreshVoiceConfig();
        if (next) setConfig(next);
        setKey("");
      }
      const r = await testProviderKey(provider);
      if (clearedOtherKey && value === "") setFlash("Address changed — Other key cleared");
      setResult(r);
    });
  }

  function onClear(): void {
    run("clear", async () => {
      await clearProviderKey(provider);
      const next = await refreshVoiceConfig();
      if (next) setConfig(next);
      setFlash("Key cleared on the server");
    });
  }

  function onSaveCap(): void {
    const n = Number(cap);
    if (!Number.isFinite(n) || n < 1) {
      setCapNote("Enter a number of at least 1");
      return;
    }
    setSavingCap(true);
    setCapNote("");
    void saveRecordingCap(Math.floor(n))
      .then((info) => {
        if (info) {
          setRecs(info);
          setCap(String(info.maxRecordings));
          setCapNote("Saved");
        } else {
          setCapNote("Could not save");
        }
      })
      .finally(() => setSavingCap(false));
  }

  const keyInfo = config ? config.keys[provider] : null;
  const envPinned = keyInfo?.source === "env";
  const hasStored = keyInfo?.source === "store";
  const label = config ? config.labels[provider] : PROVIDER_LABELS[provider];
  const defaultModel = config ? config.defaults[provider] : PROVIDER_DEFAULTS[provider];

  let line: string;
  let lineClass = "text-[color:var(--text-weaker)]";
  if (failure !== "") {
    line = failure;
    lineClass = "text-destructive";
  } else if (result !== null) {
    if (result.ok) {
      const keylessOther = provider === "other" && !hasStored && key.trim() === "";
      line = keylessOther
        ? `${label} responded${result.status ? ` (${result.status})` : ""}`
        : `${label} accepted the key${result.status ? ` (${result.status})` : ""}`;
      lineClass = "text-[color:var(--surface-success-strong)]";
    } else if (result.error === "missing-key") {
      line = "Enter a key first";
      lineClass = "text-destructive";
    } else {
      const detail = result.error ? providerErrorText(result.error) : `http ${result.status}`;
      line = `Key check failed: ${detail}`;
      lineClass = "text-destructive";
    }
  } else if (envPinned) {
    line = "Set by GROQ_API_KEY on the proxy — shared by all clients (the field below is ignored)";
  } else if (hasStored) {
    line = "Stored on the server — every webui client uses this key";
    lineClass = "text-[color:var(--surface-success-strong)]";
  } else if (config === null) {
    line = "Checking the server for a key…";
  } else if (provider === "other") {
    line = "No key set. Fine if your server needs none.";
  } else {
    line = "No key on the server yet — add one below (stored on the proxy, not in this browser)";
  }

  return (
    <div className="flex flex-col gap-2" data-groq-voice-settings>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">Provider</span>
        <select
          data-groq-voice-provider
          value={provider}
          disabled={busy !== null}
          onChange={(e) => changeProvider(isProviderId(e.target.value) ? e.target.value : "groq")}
          className="h-8 w-full rounded-md border border-[color:var(--border-base)] bg-transparent px-2.5 text-sm outline-none"
        >
          {PROVIDER_IDS.map((p) => (
            <option key={p} value={p}>
              {config ? config.labels[p] : PROVIDER_LABELS[p]}
            </option>
          ))}
        </select>
      </label>
      {provider === "other" && (
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">Server address</span>
          <VInput
            data-groq-voice-address
            type="url"
            value={otherBase}
            placeholder="http://127.0.0.1:8000/v1"
            autoComplete="off"
            spellCheck={false}
            disabled={busy !== null}
            onChange={(e: { target: { value: string } }) => setOtherBase(e.target.value)}
          />
          <span className="text-xs text-[color:var(--text-weaker)]">
            Base URL before /audio/transcriptions — http(s) only, no username or password, no redirects followed.
            Changing it clears the saved key for Other.
          </span>
        </label>
      )}
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">Model</span>
        <VInput
          data-groq-voice-model
          type="text"
          value={model}
          placeholder={defaultModel}
          autoComplete="off"
          spellCheck={false}
          disabled={busy !== null}
          onChange={(e: { target: { value: string } }) => setModel(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">{label} API key</span>
        <VInput
          data-groq-voice-key
          type="password"
          value={key}
          placeholder={
            hasStored
              ? "•••••••• (enter a new key to replace)"
              : provider === "groq"
                ? "gsk_…"
                : provider === "openai"
                  ? "sk-…"
                  : "API key"
          }
          autoComplete="off"
          spellCheck={false}
          disabled={busy !== null || envPinned}
          onChange={(e: { target: { value: string } }) => setKey(e.target.value)}
        />
      </label>
      <div className="min-h-5 text-xs" role="status" data-groq-voice-key-status>
        <span className={lineClass}>{line}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <VButton
          type="button"
          variant="outline"
          size="sm"
          data-groq-voice-save-settings
          disabled={busy !== null || config === null}
          onClick={onSaveSettings}
        >
          {busy === "settings" ? "Saving…" : "Save settings"}
        </VButton>
        <VButton
          type="button"
          variant="outline"
          size="sm"
          data-groq-voice-save-key
          disabled={busy !== null || envPinned || config === null || key.trim() === ""}
          onClick={onSaveKey}
        >
          {busy === "key" ? "Saving…" : "Save key"}
        </VButton>
        <VButton
          type="button"
          size="sm"
          data-groq-voice-test
          disabled={busy !== null || config === null}
          onClick={onTest}
        >
          {busy === "test" ? "Testing…" : "Test"}
        </VButton>
        <VButton
          type="button"
          variant="outline"
          size="sm"
          data-groq-voice-clear
          disabled={busy !== null || envPinned || !hasStored}
          onClick={onClear}
        >
          {busy === "clear" ? "Clearing…" : "Clear"}
        </VButton>
        {flash !== "" && (
          <span className="text-xs text-[color:var(--surface-success-strong)]" data-groq-voice-flash>
            {flash}
          </span>
        )}
      </div>
      <div className="mt-1 flex flex-col gap-1.5 border-t border-[color:var(--border-weak-base)] pt-2" data-groq-voice-recordings>
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-medium">Saved recordings</span>
          <span className="text-xs text-[color:var(--text-weaker)]">
            {recs === null
              ? "Checking…"
              : `${recs.count} saved${recs.bytes > 0 ? ` · ${formatBytes(recs.bytes)}` : ""}`}
          </span>
        </div>
        <div className="truncate text-xs text-[color:var(--text-weaker)]" title={recs?.dir ?? ""}>
          {recs === null ? "…" : recs.dir}
          {recs?.dirSource === "env" ? " (set by GROQ_VOICE_RECORDINGS_DIR)" : ""}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs">
            <span>Keep at most</span>
            <VInput
              type="number"
              min={1}
              value={cap}
              disabled={savingCap}
              onChange={(e: { target: { value: string } }) => setCap(e.target.value)}
              className="h-7 w-20"
            />
            {recs !== null && <span className="text-[color:var(--text-weaker)]">({recs.maxRecordings})</span>}
          </label>
          <VButton type="button" variant="outline" size="sm" disabled={savingCap} onClick={onSaveCap}>
            {savingCap ? "Saving…" : "Save"}
          </VButton>
          {capNote !== "" && <span className="text-xs text-[color:var(--text-weaker)]">{capNote}</span>}
        </div>
      </div>
    </div>
  );
}

// ---------- voice engine (module-lived — survives composer swaps) ----------
//
// The recorder is deliberately NOT component state. The Composer (and the mic
// cluster inside it) is REPLACED by PendingRequestsPanel / RunsPanel /
// StashPanel and remounted on a session switch, so a component-owned recorder
// died with the mount mid-dictation and dropped the audio. This engine is the
// ONE page-wide recorder: mounts attach a view + inserter and detach on
// unmount WITHOUT stopping it; only a real extension teardown (activate's
// ctx.onDispose) or MAX_RECORD_MS stops the mic. A finished transcript is
// inserted live when a composer is mounted for its session, else merged into
// the localStorage draft the composer restores on remount — never lost.
type VoicePhase = "idle" | "recording" | "transcribing";

/** Hard cap so a recording can never buffer forever behind a stuck panel. */
const MAX_RECORD_MS = 15 * 60 * 1000;

let voicePhase: VoicePhase = "idle";
let voiceElapsed = 0; // seconds, for the visible timer
let voiceStartedAt = 0; // ms epoch
let voiceSession = ""; // the session this recording belongs to
let voiceRecorder: MediaRecorder | null = null;
let voiceStream: MediaStream | null = null;
let voiceChunks: Blob[] = [];
let voiceTimer: ReturnType<typeof setInterval> | null = null;
let voiceFinishing = false;
let voiceGen = 0; // invalidates a stale async getUserMedia callback
let voiceDisposed = false;

/**
 * The mounted composer's draft inserter (its `appendDraft` rich prop), or null
 * while the composer is swapped out. The status bar keys off this: a live
 * inserter means the mic button already shows the recording, so the bar stays
 * hidden; null means the composer is gone and the bar must take over.
 */
let liveInserter: { sessionID: string; append: (text: string) => void } | null = null;

const voiceListeners = new Set<() => void>();
function notifyVoice(): void {
  for (const listener of Array.from(voiceListeners)) {
    try {
      listener();
    } catch {
      /* listener error */
    }
  }
}
function subscribeVoice(fn: () => void): () => void {
  voiceListeners.add(fn);
  return () => {
    voiceListeners.delete(fn);
  };
}

/** Reactive read of the engine for the cluster + status bar. */
function useVoice(): { phase: VoicePhase; elapsed: number; hasInserter: boolean } {
  const [, force] = useState(0);
  useEffect(() => subscribeVoice(() => force((v) => v + 1)), []);
  return { phase: voicePhase, elapsed: voiceElapsed, hasInserter: liveInserter !== null };
}

function setVoicePhase(phase: VoicePhase): void {
  voicePhase = phase;
  notifyVoice();
}

/** Register the mounted view's inserter; returns a detach for the unmount. */
function attachInserter(sessionID: string, append: (text: string) => void): () => void {
  const entry = { sessionID, append };
  liveInserter = entry;
  notifyVoice();
  return () => {
    if (liveInserter === entry) {
      liveInserter = null;
      notifyVoice();
    }
  };
}

/**
 * Hand a transcript to the composer. The per-session localStorage draft is the
 * durable copy (the composer seeds its `text` from it on every mount/switch), so
 * it is written FIRST — that alone survives the composer swapping out in the
 * same tick this insert resolves. When a composer is mounted for the SAME
 * session, nudge it live via its `appendDraft` rich prop so the text appears
 * without waiting for a remount; the composer's own draft-persist effect then
 * writes the same value, so the transcript can never be duplicated.
 */
function deliverTranscript(sessionID: string, text: string): boolean {
  const live = liveInserter && liveInserter.sessionID === sessionID ? liveInserter : null;
  // Durable copy FIRST: the composer seeds its `text` from the localStorage
  // draft on every mount/switch, so this survives the composer unmounting in
  // the same tick this insert resolves.
  const saved = fallbackAppendDraft(sessionID, text);
  if (live) {
    try {
      live.append(text); // nudge the mounted composer (its appendDraft rich prop)
      return true;
    } catch {
      return saved;
    }
  }
  return saved;
}

/** Release recorder + mic + timer; leaves voicePhase for the caller to set. */
function resetVoiceRecorder(): void {
  if (voiceTimer !== null) {
    clearInterval(voiceTimer);
    voiceTimer = null;
  }
  stopTracks(voiceStream);
  voiceStream = null;
  voiceRecorder = null;
  voiceChunks = [];
  voiceFinishing = false;
}

/** Show a status inline when the composer is present, toast it when it is not. */
function reportStatus(status: VoiceStatus, ms: number = STATUS_MS): void {
  showTransient(status, ms);
  if (liveInserter === null && status.kind === "error") {
    try {
      ext.notify({ title: "Voice input", description: status.text, variant: "destructive" });
    } catch {
      /* bridge notify unavailable */
    }
  }
}

function stopVoiceRecording(): void {
  const rec = voiceRecorder;
  if (!rec || rec.state !== "recording") return;
  voiceFinishing = true;
  if (voiceTimer !== null) {
    clearInterval(voiceTimer);
    voiceTimer = null;
  }
  setVoicePhase("transcribing");
  try {
    rec.stop(); // the onstop handler transcribes
  } catch {
    resetVoiceRecorder();
    setVoicePhase("idle");
    showTransient({ kind: "error", text: "Could not stop the recording" });
  }
}

function startVoiceRecording(): void {
  if (voicePhase !== "idle") return;
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    showTransient({ kind: "error", text: "This browser does not support microphone recording" });
    return;
  }
  if (voiceConfig === null) void refreshVoiceConfig();
  const cfg = voiceConfig;
  if (cfg !== null) {
    const keyInfo = cfg.keys[cfg.provider];
    if (cfg.provider !== "other" && (!keyInfo || !keyInfo.set)) {
      const label = cfg.labels[cfg.provider];
      showTransient({
        kind: "error",
        text: `No ${label} API key on the server — opening Settings › Extensions › Voice input`,
      });
      void openVoiceSettings();
      return;
    }
    if (cfg.provider === "other" && cfg.otherBaseUrl.trim() === "") {
      showTransient({
        kind: "error",
        text: "No server address for Other (OpenAI-compatible) — opening Settings › Extensions › Voice input",
      });
      void openVoiceSettings();
      return;
    }
  }
  const gen = ++voiceGen;
  voiceSession = liveInserter?.sessionID ?? "";
  setVoicePhase("recording");
  let pending: Promise<MediaStream>;
  try {
    pending = navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    setVoicePhase("idle");
    showTransient({ kind: "error", text: micErrorMessage(err) });
    return;
  }
  void pending.then(
    (stream) => {
      if (gen !== voiceGen || voiceDisposed) {
        stopTracks(stream);
        return;
      }
      voiceStream = stream;
      const mime = pickMimeType();
      let recorder: MediaRecorder;
      try {
        recorder = mime !== null ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch {
        try {
          recorder = new MediaRecorder(stream);
        } catch {
          if (gen !== voiceGen) {
            stopTracks(stream);
            return;
          }
          resetVoiceRecorder();
          setVoicePhase("idle");
          showTransient({ kind: "error", text: "This browser cannot record audio (MediaRecorder unavailable)" });
          return;
        }
      }
      voiceRecorder = recorder;
      voiceChunks = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) voiceChunks.push(e.data);
      };
      recorder.onerror = () => {
        if (voiceFinishing || gen !== voiceGen) return;
        resetVoiceRecorder();
        setVoicePhase("idle");
        showTransient({ kind: "error", text: "Recording failed — the microphone may be unavailable" });
      };
      recorder.onstop = () => {
        const blob = new Blob(voiceChunks, { type: recorder.mimeType || "audio/webm" });
        const blobMime = recorder.mimeType || "audio/webm";
        const durationMs = voiceStartedAt > 0 ? Date.now() - voiceStartedAt : 0;
        const sid = voiceSession;
        const current = gen === voiceGen && !voiceDisposed;
        resetVoiceRecorder();
        if (blob.size === 0) {
          if (current) {
            setVoicePhase("idle");
            showTransient({ kind: "error", text: "Recording captured no audio — check the microphone and try again" });
          }
          return;
        }
        if (current) setVoicePhase("transcribing");
        setStatus({ kind: "working", text: "Transcribing voice message…" });
        void transcribe(blob, blobMime, sid, durationMs).then(
          (result) => {
            const inserted = deliverTranscript(sid, result.text);
            if (current) setVoicePhase("idle");
            if (!result.saved) {
              reportStatus({ kind: "error", text: "Transcribed, but the recording could not be saved on the server" });
            } else if (inserted) {
              reportStatus({ kind: "ok", text: "Transcribed, inserted, and saved" }, 4000);
            } else {
              reportStatus({ kind: "error", text: "Transcribed, but could not insert it into the input" });
            }
          },
          (err: unknown) => {
            if (current) setVoicePhase("idle");
            reportStatus({ kind: "error", text: transcriptionErrorMessage(err) });
          },
        );
      };
      try {
        recorder.start();
        voiceStartedAt = Date.now();
        voiceElapsed = 0;
        notifyVoice();
        setStatus({ kind: "working", text: "Recording…" });
        voiceTimer = setInterval(() => {
          const ms = Date.now() - voiceStartedAt;
          voiceElapsed = Math.round(ms / 1000);
          if (ms >= MAX_RECORD_MS) {
            stopVoiceRecording();
            return;
          }
          notifyVoice();
          setStatus({ kind: "working", text: `Recording… ${voiceElapsed}s` });
        }, 500);
      } catch {
        resetVoiceRecorder();
        setVoicePhase("idle");
        showTransient({ kind: "error", text: "Could not start recording" });
      }
    },
    (err: unknown) => {
      if (voiceFinishing || gen !== voiceGen || voiceDisposed) return;
      resetVoiceRecorder();
      setVoicePhase("idle");
      showTransient({ kind: "error", text: micErrorMessage(err) });
    },
  );
}

/**
 * Real extension teardown only (disable / delete / hot-swap, via
 * `ctx.onDispose`). Stops the recorder — its onstop still transcribes and
 * delivers to the stored draft so the audio is preserved — and frees the mic.
 */
function disposeVoiceEngine(): void {
  voiceDisposed = true;
  voiceGen++; // cancel any pending getUserMedia
  if (voiceTimer !== null) {
    clearInterval(voiceTimer);
    voiceTimer = null;
  }
  const rec = voiceRecorder;
  if (rec && rec.state === "recording") {
    try {
      rec.stop();
    } catch {
      resetVoiceRecorder();
    }
  } else {
    resetVoiceRecorder();
  }
  liveInserter = null;
  clearStatus();
  setVoicePhase("idle");
}

// ---------- mic button cluster (the composer's view of the engine) ----------
function GroqVoiceCluster({
  sessionID,
  appendDraft,
}: {
  sessionID: string;
  appendDraft?: (text: string) => void;
}) {
  const { phase, elapsed } = useVoice();
  const [status, setStatusState] = useState<VoiceStatus | null>(getStatus);
  // Keep the latest appendDraft without re-attaching (the composer recreates
  // it every render); the inserter binds once per session.
  const appendRef = useRef(appendDraft);
  appendRef.current = appendDraft;

  // Attach ONLY — a composer swap (permission/question/runs/stash) or a session
  // switch must NOT stop the recorder. The engine owns it; only ctx.onDispose
  // ends it. This cleanup detaches the view and nothing else.
  useEffect(() => {
    const unsubscribe = subscribeStatus(setStatusState);
    if (voiceConfig === null) void refreshVoiceConfig();
    // The inserter only nudges the MOUNTED composer via its `appendDraft` rich
    // prop; it never writes the draft store itself (deliverTranscript owns the
    // single durable write, so a live insert can't double-append).
    const detach = attachInserter(sessionID, (text) => {
      appendRef.current?.(text);
    });
    return () => {
      unsubscribe();
      detach();
    };
  }, [sessionID]);

  const label =
    phase === "recording" ? "Stop recording" : phase === "transcribing" ? "Transcribing…" : "Record a voice message";
  const title = phase === "recording" ? `Stop recording (${elapsed}s)` : label;

  return (
    <span className="relative mb-0.5 flex items-center" data-groq-voice>
      {phase === "recording" ? (
        <VButton
          type="button"
          variant="destructive"
          size="sm"
          data-groq-voice-mic="recording"
          aria-label={label}
          title={title}
          onMouseDown={(e: { preventDefault: () => void }) => e.preventDefault()} // keep composer focus (mirrors send button)
          onClick={() => stopVoiceRecording()}
          className="animate-pulse tabular-nums"
        >
          <SquareIcon />
          {elapsed}s
        </VButton>
      ) : (
        <VButton
          type="button"
          variant="ghost"
          size="icon-sm"
          data-groq-voice-mic="idle"
          aria-label={label}
          title={title}
          disabled={phase === "transcribing"}
          onMouseDown={(e: { preventDefault: () => void }) => e.preventDefault()} // keep composer focus (mirrors send button)
          onClick={startVoiceRecording}
        >
          {phase === "transcribing" ? <LoaderIcon className="animate-spin" /> : <MicIcon />}
        </VButton>
      )}
      {status !== null && (
        <span
          role="status"
          data-groq-voice-status=""
          title={status.text}
          className={`absolute right-0 bottom-full z-30 mb-2 w-max max-w-64 truncate rounded-md border border-[color:var(--border-weak-base)] bg-[color:var(--surface-float-base)] px-2 py-1 text-xs shadow-lg ${
            status.kind === "error"
              ? "text-red-600 dark:text-red-400"
              : status.kind === "ok"
                ? "text-green-600 dark:text-green-400"
                : "text-[color:var(--text-weaker)]"
          }`}
        >
          {status.text}
        </span>
      )}
    </span>
  );
}

// ---------- "recording continues" bar (composer.above slot) ----------
// Rendered OUTSIDE the composer swap (Conversation renders `composer.above`
// before the PendingRequestsPanel/RunsPanel/StashPanel branch), and shown only
// while a recording is in flight with NO mounted composer to show it — i.e.
// exactly while the agent-needs-you panel (or runs/stash panel, or a session
// switch) has taken the mic button away. Keeps it visible and stoppable.
function VoiceRecordingBar() {
  const { phase, elapsed, hasInserter } = useVoice();
  if (phase === "idle" || hasInserter) return null;
  const working = phase === "recording";
  return (
    <div
      data-groq-voice-bar
      className="mx-auto flex max-w-3xl items-center px-3 pt-1.5"
      role="status"
      aria-live="polite"
    >
      <span className="flex items-center gap-2 rounded-full border border-[color:var(--border-weak-base)] bg-[color:var(--surface-float-base)] px-2.5 py-1 text-xs shadow-sm">
        <span
          className={`inline-block size-2 shrink-0 rounded-full ${
            working ? "animate-pulse bg-red-500" : "bg-amber-500"
          }`}
          aria-hidden
        />
        <span className="text-[color:var(--text-weak)]">
          {working ? `Voice recording… ${elapsed}s` : "Transcribing voice message…"}
        </span>
        {working && (
          <button
            type="button"
            data-groq-voice-bar-stop
            onClick={() => stopVoiceRecording()}
            title="Stop recording and insert the transcript"
            className="ml-0.5 cursor-pointer font-medium text-[color:var(--text-strong)] hover:underline"
          >
            Stop &amp; insert
          </button>
        )}
      </span>
    </div>
  );
}

// ---------- activation (lifecycle) ----------
// `activate` is the supported shape (webui-extensions/README.md, "Activation"):
// ctx.register owns the entries and ctx.onDispose runs ONLY on a real teardown
// (hot-swap / disabled / delete) — never on a composer unmount. That is what
// lets the recording survive a permission dialog replacing the composer while
// still freeing the mic when the extension itself goes away.
interface ActivationContext {
  register(entry: Record<string, unknown>): void;
  onDispose(fn: () => void): void;
}

export function activate(ctx: ActivationContext): void {
  ctx.register({
    kind: "wrap",
    id: "groq-voice.composer",
    target: "composer.sendActions",
    render: (props: Record<string, unknown>, next: () => unknown) => {
      const sessionID = typeof props.sessionID === "string" ? props.sessionID : "";
      const rawAppend = props.appendDraft;
      const appendDraft =
        typeof rawAppend === "function" ? (rawAppend as (text: string) => void) : undefined;
      return (
        <>
          {next()}
          <GroqVoiceCluster sessionID={sessionID} appendDraft={appendDraft} />
        </>
      );
    },
  });

  ctx.register({
    kind: "contribute",
    id: "groq-voice",
    collection: "settings",
    item: {
      title: "Voice input",
      description:
        "The mic button in the chat composer records your voice and transcribes it with Groq, OpenAI or any OpenAI-compatible server. Keys are stored once on the server (shared by every client) and every recording is saved there too (audio + transcript). Groq keys: console.groq.com (Keys). OpenAI keys: platform.openai.com/api-keys.",
      render: () => <GroqVoiceSettingsSection />,
    },
  });

  // Persistent "still recording" bar — the slot core renders outside the
  // composer swap, so it survives exactly when the mic button does not.
  ctx.register({
    kind: "contribute",
    id: "groq-voice.recording-bar",
    collection: "slot:composer.above",
    item: { render: () => <VoiceRecordingBar /> },
  });

  // REAL teardown only: disable / delete / hot-swap.
  ctx.onDispose(disposeVoiceEngine);
}

// Hot-swap for user-dir copies rides the manifest SSE push (the proxy bumps
// `?v=` and the page re-imports); `ctx.onDispose` runs on the swap before the
// new module loads.
