/**
 * groq-voice — proxy stratum (spec §8): "Voice input" speech-to-text.
 *
 * WHY: the API key must live in ONE shared place, not in each browser's
 * localStorage. The proxy holds all provider keys in its persistent KV store
 * (`ctx.kv` -> $XDG_STATE_HOME/opencode-webui/ext-kv.json, namespaced per
 * extension id) and relays transcription requests. Keys therefore never enter
 * a browser and work for every webui client that reaches this proxy.
 *
 * Providers — one table, one request shape (OpenAI-compatible
 * `POST <base>/audio/transcriptions`, multipart `file` + `model`):
 *   groq    https://api.groq.com/openai/v1  whisper-large-v3   (default)
 *   openai  https://api.openai.com/v1       gpt-transcribe
 *   other   user address + model            whisper-1 (key optional — local servers)
 * Groq/OpenAI keys are shared items between paired machines (`sharedKv` in
 * the manifest: opaque server-held secrets, encrypted direct links only, never
 * sent to a browser). The legacy KV slot `apiKey` is migrated into `key.groq`
 * on start with no action, then removed. `GROQ_API_KEY` on the proxy still
 * overrides the Groq key and is never shared.
 *
 * Security: a key is NEVER returned to a client (`GET key` reports only
 * `{ set, source }`), never logged, never written to a recording/sidecar, and
 * scrubbed from every error. Upstream redirects are not followed (a key must
 * not travel to another host). "Other" addresses must be http(s), carry no
 * credentials and no query/fragment; changing the address clears that key.
 *
 * RECORDINGS: every recording is persisted to disk here — the audio bytes
 * FIRST, before (and independently of) transcription, so a failed or
 * missing-key transcription still keeps the audio with the error recorded.
 * Each recording is a triple in the recordings dir:
 *   <id>.<ext>   the audio bytes (webm/m4a/ogg/wav/mp3 per mime)
 *   <id>.json    the metadata sidecar (timestamp, sessionID, mime, bytes,
 *                durationMs, provider, model, status, transcript OR error)
 *   <id>.txt     the transcript text (written only on success)
 * `<id>` is `<ISO-with-dashes>__<session-tail>__<rand6>`, so lexical sort is
 * chronological. Location: env `GROQ_VOICE_RECORDINGS_DIR` (absolute path),
 * else `<XDG_STATE_HOME>/opencode-webui/groq-voice/recordings`. Capped (count
 * and total bytes): env `GROQ_VOICE_MAX_RECORDINGS` / `GROQ_VOICE_MAX_BYTES`
 * -> KV -> default 200 recordings / 512 MiB. Oldest pruned first; the newest
 * recording is always kept, and orphaned files are reclaimed.
 *
 * Routes (auto-mounted, behind the normal /api auth gate):
 *   GET    /api/webui/ext/groq-voice/settings                 -> config + key status (no key)
 *   PUT    /api/webui/ext/groq-voice/settings {provider?,model?,otherBaseUrl?}
 *   GET    /api/webui/ext/groq-voice/key?provider=            -> { set, source }
 *   PUT    /api/webui/ext/groq-voice/key { key, provider? }   -> { set, source }
 *   DELETE /api/webui/ext/groq-voice/key?provider=            -> { set, source }
 *   POST   /api/webui/ext/groq-voice/test { provider? }       -> { ok, status?, error? }
 *   POST   /api/webui/ext/groq-voice/transcribe               -> { text, id, saved } | { error, id?, saved? }
 *   GET    /api/webui/ext/groq-voice/recordings               -> { dir, count, bytes, maxRecordings, maxBytes, dirSource }
 *   PUT    /api/webui/ext/groq-voice/recordings/config        -> summary
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { extensionStateRoot, redactSecrets } from "../_shared/serverShared";

type ProviderId = "groq" | "openai" | "other";

interface ProviderSpec {
  id: ProviderId;
  label: string;
  baseUrl: string;
  defaultModel: string;
  keyKv: string;
  envKey?: string;
}

/** One small table: every provider shares the same OpenAI-compatible shape. */
const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  groq: {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "whisper-large-v3",
    keyKv: "key.groq",
    envKey: "GROQ_API_KEY",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-transcribe",
    keyKv: "key.openai",
  },
  other: {
    id: "other",
    label: "Other (OpenAI-compatible)",
    baseUrl: "",
    defaultModel: "whisper-1",
    keyKv: "key.other",
  },
};
const PROVIDER_IDS: ProviderId[] = ["groq", "openai", "other"];
const KV_PROVIDER = "provider";
const KV_OTHER_BASE = "otherBaseUrl";
const LEGACY_GROQ_KEY = "apiKey";
const modelKv = (p: ProviderId): string => `model.${p}`;

// Recordings store
const ENV_DIR = "GROQ_VOICE_RECORDINGS_DIR";
const ENV_MAX_RECORDINGS = "GROQ_VOICE_MAX_RECORDINGS";
const ENV_MAX_BYTES = "GROQ_VOICE_MAX_BYTES";
const DEFAULT_MAX_RECORDINGS = 200;
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB
const HARD_MAX_RECORDINGS = 100_000;
const HARD_MAX_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB

interface KeyInfo {
  key: string;
  source: "env" | "store" | "none";
}

interface RecordingSpec {
  file: Blob;
  mime: string;
  sessionID: string;
  durationMs: number | null;
  provider: ProviderId;
  model: string;
}

interface SavedRecording {
  ok: boolean;
  id: string;
  dir: string;
  audioName: string;
  sidecarPath: string;
  meta: Record<string, unknown>;
  error?: string;
}

interface RecordingMeta extends Record<string, unknown> {
  id: string;
  at: string;
  sessionID: string | null;
  mime: string;
  bytes: number;
  durationMs: number | null;
  provider?: string;
  model: string;
  audio: string;
  status: "pending" | "ok" | "error";
  transcript?: string;
  text?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Provider config: keys, models, addresses (all stored without leaking values)
// ---------------------------------------------------------------------------

function parseProvider(raw: unknown): ProviderId | null {
  return typeof raw === "string" && (PROVIDER_IDS as string[]).includes(raw) ? (raw as ProviderId) : null;
}

function activeProvider(ctx: any): ProviderId {
  return parseProvider(ctx.kv.get(KV_PROVIDER)) ?? "groq";
}

/** Effective key + where it came from (env wins, like WEBUI_PASSWORD). */
function effectiveKey(ctx: any, provider: ProviderId): KeyInfo {
  const spec = PROVIDERS[provider];
  if (spec.envKey) {
    const env = (process.env[spec.envKey] ?? "").trim();
    if (env !== "") return { key: env, source: "env" };
  }
  const stored = ctx.kv.get(spec.keyKv) as string | undefined;
  const key = typeof stored === "string" ? stored.trim() : "";
  return { key, source: key === "" ? "none" : "store" };
}

function statusPayload(info: KeyInfo): { set: boolean; source: KeyInfo["source"] } {
  return { set: info.source !== "none", source: info.source };
}

function keyStatuses(ctx: any): Record<ProviderId, { set: boolean; source: KeyInfo["source"] }> {
  const out = {} as Record<ProviderId, { set: boolean; source: KeyInfo["source"] }>;
  for (const p of PROVIDER_IDS) out[p] = statusPayload(effectiveKey(ctx, p));
  return out;
}

/** Clean a model id; empty resets to the provider default. */
function cleanModel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "") return "";
  if (value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function modelFor(ctx: any, provider: ProviderId): string {
  const stored = ctx.kv.get(modelKv(provider)) as string | undefined;
  const value = typeof stored === "string" ? stored.trim() : "";
  return value !== "" ? value : PROVIDERS[provider].defaultModel;
}

function storedOtherBase(ctx: any): string {
  const raw = ctx.kv.get(KV_OTHER_BASE) as string | undefined;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Validate a base address: http(s) only, no credentials, no query/fragment.
 * Returns the normalized base (no trailing slash) or an error code.
 */
function normalizeBaseUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "bad-address" };
  const text = raw.trim();
  if (text === "") return { ok: false, error: "missing-address" };
  if (text.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(text)) return { ok: false, error: "bad-address" };
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(text)) return { ok: false, error: "address-credentials" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "bad-address" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, error: "address-scheme" };
  if (url.username !== "" || url.password !== "") return { ok: false, error: "address-credentials" };
  if (url.search !== "" || url.hash !== "") return { ok: false, error: "address-query" };
  if (url.hostname === "") return { ok: false, error: "bad-address" };
  const path = url.pathname.replace(/\/+$/, "");
  return { ok: true, value: `${url.origin}${path === "/" ? "" : path}` };
}

/** Effective base URL for a provider, or an error code. */
function baseUrlFor(ctx: any, provider: ProviderId): { ok: true; value: string } | { ok: false; error: string } {
  const spec = PROVIDERS[provider];
  if (provider !== "other") return { ok: true, value: spec.baseUrl };
  const stored = storedOtherBase(ctx);
  if (stored === "") return { ok: false, error: "missing-address" };
  return normalizeBaseUrl(stored);
}

function summary(ctx: any): Record<string, unknown> {
  const provider = activeProvider(ctx);
  const models = {} as Record<ProviderId, string>;
  const defaults = {} as Record<ProviderId, string>;
  const labels = {} as Record<ProviderId, string>;
  for (const p of PROVIDER_IDS) {
    models[p] = modelFor(ctx, p);
    defaults[p] = PROVIDERS[p].defaultModel;
    labels[p] = PROVIDERS[p].label;
  }
  return {
    provider,
    model: models[provider],
    models,
    defaults,
    labels,
    otherBaseUrl: storedOtherBase(ctx),
    keys: keyStatuses(ctx),
    providerOrder: PROVIDER_IDS,
  };
}

/** Replace the key and common key shapes in any error text before it surfaces. */
function scrub(text: string, key: string): string {
  let out = String(text ?? "");
  if (key !== "") out = out.split(key).join("[key]");
  out = redactSecrets(out);
  // Bearer tokens and a few common key shapes that may not be the active key.
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [key]");
  out = out.replace(/\b(?:gsk_|sk-|sk_)[A-Za-z0-9_-]{6,}\b/g, "[key]");
  out = out.replace(
    /\b(api[_-]?key|authorization|token|password|secret|credential)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, name: string, sep: string) => `${name}${sep}[key]`,
  );
  return out.slice(0, 400);
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** fetch without following redirects — a key must not travel to another host. */
async function noRedirectFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: "manual" });
}

function isRedirect(res: Response): boolean {
  return res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
}

// ---------------------------------------------------------------------------
// Recordings store: location, caps, naming, write, prune, summarize
// ---------------------------------------------------------------------------

/** First finite, positive integer wins (env -> KV -> default), clamped. */
function clampInt(a: unknown, b: unknown, def: number, min: number, max: number): number {
  for (const candidate of [a, b]) {
    const n = typeof candidate === "number" ? candidate : Number(candidate);
    if (Number.isFinite(n) && n > 0) return Math.max(min, Math.min(max, Math.floor(n)));
  }
  return def;
}

/** Effective recordings directory (env override, else the per-user default). */
function recordingsDir(): { dir: string; source: "env" | "default" } {
  const env = (process.env[ENV_DIR] ?? "").trim();
  if (env !== "") return { dir: env, source: "env" };
  return { dir: join(extensionStateRoot("groq-voice"), "recordings"), source: "default" };
}

/** Effective retention caps (count + total bytes). */
function caps(ctx: any): { maxRecordings: number; maxBytes: number } {
  return {
    maxRecordings: clampInt(
      process.env[ENV_MAX_RECORDINGS],
      ctx.kv.get("maxRecordings"),
      DEFAULT_MAX_RECORDINGS,
      1,
      HARD_MAX_RECORDINGS,
    ),
    maxBytes: clampInt(
      process.env[ENV_MAX_BYTES],
      ctx.kv.get("maxBytes"),
      DEFAULT_MAX_BYTES,
      1024 * 1024,
      HARD_MAX_BYTES,
    ),
  };
}

/** Audio extension from the recorded mime. */
function extForMime(mime: string): string {
  const m = (mime || "").toLowerCase();
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  // The container decides: `audio/webm;codecs=opus` is WebM, not Ogg.
  if (m.includes("webm")) return "webm";
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "webm";
}

function parseDurationMs(value: unknown): number | null {
  const raw = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * Write the audio bytes + an initial ("pending") sidecar. Returns `ok:false`
 * (with the error) when the audio could not be written — the caller still
 * proceeds to transcription so the user gets their text, but the response
 * records that the recording was not saved.
 */
async function saveRecording(ctx: any, spec: RecordingSpec): Promise<SavedRecording> {
  const { dir } = recordingsDir();
  const ext = extForMime(spec.mime);
  const at = new Date();
  const stamp = at.toISOString().replace(/:/g, "-"); // 2026-10-12T18-51-03.123Z (sortable)
  const sidPart = spec.sessionID.replace(/[^A-Za-z0-9_-]/g, "").slice(-8) || "nosession";
  const id = `${stamp}__${sidPart}__${randomBytes(3).toString("hex")}`;
  const audioName = `${id}.${ext}`;
  const sidecarPath = join(dir, `${id}.json`);

  let bytes = 0;
  try {
    const buf = Buffer.from(await spec.file.arrayBuffer());
    bytes = buf.byteLength;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await Bun.write(join(dir, audioName), buf);
  } catch (err) {
    console.error(`[webui] ext "groq-voice" could not save recording:`, err);
    try {
      rmSync(join(dir, audioName), { force: true }); // never leave audio with no sidecar
    } catch {
      /* best effort */
    }
    return { ok: false, id, dir, audioName, sidecarPath, meta: {}, error: messageOf(err) };
  }

  const meta: RecordingMeta = {
    id,
    at: at.toISOString(),
    sessionID: spec.sessionID !== "" ? spec.sessionID : null,
    mime: spec.mime,
    bytes,
    durationMs: spec.durationMs,
    provider: spec.provider,
    model: spec.model,
    audio: audioName,
    status: "pending",
  };
  try {
    writeFileSync(sidecarPath, `${JSON.stringify(meta, null, 2)}\n`);
  } catch (err) {
    // Without a sidecar the pairing is broken and the audio would be an
    // unprunable orphan — remove it and report the save as failed.
    console.error(`[webui] ext "groq-voice" could not write sidecar ${sidecarPath}:`, err);
    rmInDir(dir, audioName);
    return { ok: false, id, dir, audioName, sidecarPath, meta: {}, error: `sidecar: ${messageOf(err)}` };
  }
  try {
    await prune(ctx, dir);
  } catch (err) {
    console.error(`[webui] ext "groq-voice" prune failed:`, err);
  }
  return { ok: true, id, dir, audioName, sidecarPath, meta };
}

/** Finalize a saved recording: `.txt` on success, then rewrite the sidecar. */
async function finalize(saved: SavedRecording, outcome: { status: "ok" | "error"; transcript?: string; error?: string }): Promise<void> {
  if (!saved.ok) return;
  const meta: RecordingMeta = { ...(saved.meta as RecordingMeta), status: outcome.status };
  if (outcome.status === "ok" && typeof outcome.transcript === "string") {
    // The transcript lives in the sidecar even if the standalone .txt write
    // fails, so the recording is still paired with its text.
    meta.transcript = outcome.transcript;
    try {
      const textName = `${saved.id}.txt`;
      writeFileSync(join(saved.dir, textName), `${outcome.transcript}\n`);
      meta.text = textName;
    } catch (err) {
      console.error(`[webui] ext "groq-voice" could not write transcript for ${saved.id}:`, err);
    }
  } else if (typeof outcome.error === "string") {
    meta.error = outcome.error;
  }
  try {
    writeFileSync(saved.sidecarPath, `${JSON.stringify(meta, null, 2)}\n`);
  } catch (err) {
    console.error(`[webui] ext "groq-voice" could not finalize recording ${saved.id}:`, err);
  }
}

/**
 * Grace before an unreferenced file is treated as a stray orphan — protects an
 * in-flight save whose audio is on disk but whose sidecar is not written yet.
 */
const ORPHAN_GRACE_MS = 60_000;

/** Remove one file by name, refusing anything that is not a plain basename. */
function rmInDir(dir: string, name: unknown): void {
  if (typeof name !== "string" || name === "" || basename(name) !== name) return;
  try {
    rmSync(join(dir, name), { force: true });
  } catch {
    /* best effort */
  }
}

/**
 * Enforce both caps and reclaim orphans. Walks newest→oldest, always keeping
 * the newest recording (even if it alone exceeds the byte cap, since dropping
 * it would lose the recording just made), removes the older tail, then deletes
 * any file not referenced by a kept sidecar — audio/.txt with no sidecar, so
 * the store genuinely cannot grow unbounded. Never fatal.
 */
async function prune(ctx: any, dir: string): Promise<void> {
  const { maxRecordings, maxBytes } = caps(ctx);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // no dir yet
  }
  const sizes = new Map<string, number>();
  for (const n of names) {
    try {
      sizes.set(n, statSync(join(dir, n)).size);
    } catch {
      /* vanished */
    }
  }
  const sidecars = names.filter((n) => n.endsWith(".json")).sort(); // oldest first
  const entries = sidecars.map((name) => {
    let meta: Partial<RecordingMeta> = {};
    try {
      meta = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<RecordingMeta>;
    } catch {
      /* unreadable — reclaimed by the orphan sweep only */
    }
    const files = [meta.audio, meta.text].filter((v): v is string => typeof v === "string" && v !== "");
    const size = (sizes.get(name) ?? 0) + files.reduce((sum, f) => sum + (sizes.get(f) ?? 0), 0);
    return { name, files, size };
  });

  // Keep a newest-first contiguous window under both caps; the newest stays.
  const kept = new Set<string>();
  let keptCount = 0;
  let keptBytes = 0;
  let cut = 0; // entries[0..cut-1] are removed
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const isNewest = i === entries.length - 1;
    if (isNewest || (keptCount < maxRecordings && keptBytes + e.size <= maxBytes)) {
      kept.add(e.name);
      for (const f of e.files) kept.add(f);
      keptCount += 1;
      keptBytes += e.size;
    } else {
      cut = i + 1;
      break;
    }
  }
  for (let i = 0; i < cut; i++) {
    rmInDir(dir, entries[i]!.name);
    for (const f of entries[i]!.files) rmInDir(dir, f);
  }

  // Orphan sweep: anything not referenced by a kept sidecar (with a grace so a
  // save mid-write is not clobbered).
  const now = Date.now();
  for (const n of names) {
    if (kept.has(n)) continue;
    let mtimeMs = now;
    try {
      mtimeMs = statSync(join(dir, n)).mtimeMs;
    } catch {
      continue; // already gone
    }
    if (now - mtimeMs < ORPHAN_GRACE_MS) continue;
    rmInDir(dir, n);
  }
}

/** Current recordings stats for the UI. */
function summarize(ctx: any): { dir: string; count: number; bytes: number; maxRecordings: number; maxBytes: number; dirSource: string } {
  const { dir, source } = recordingsDir();
  const { maxRecordings, maxBytes } = caps(ctx);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    /* no dir yet */
  }
  let bytes = 0;
  let count = 0;
  for (const n of names) {
    if (n.endsWith(".json")) count += 1;
    try {
      bytes += statSync(join(dir, n)).size;
    } catch {
      /* vanished */
    }
  }
  return { dir, count, bytes, maxRecordings, maxBytes, dirSource: source };
}

/** Standard error body `{ error: { message } }` (Groq/OpenAI-compatible); else blank. */
async function upstreamDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } };
    if (body?.error && typeof body.error.message === "string" && body.error.message !== "") {
      return body.error.message;
    }
  } catch {
    /* non-JSON error body */
  }
  return "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export default {
  onStart: async (ctx: any) => {
    const legacy = ctx.kv.get(LEGACY_GROQ_KEY);
    if (typeof legacy !== "string" || legacy.trim() === "") return;
    const current = ctx.kv.get(PROVIDERS.groq.keyKv);
    if (typeof current !== "string" || current.trim() === "") {
      await ctx.kv.set(PROVIDERS.groq.keyKv, legacy.trim());
    }
    if (ctx.kv.all()[LEGACY_GROQ_KEY] !== undefined) await ctx.kv.del(LEGACY_GROQ_KEY);
  },
  routes: [
    {
      method: "GET",
      path: "settings",
      handler: (_req: Request, ctx: any) => json(summary(ctx)),
    },
    {
      method: "PUT",
      path: "settings",
      handler: async (req: Request, ctx: any) => {
        let body: Record<string, unknown>;
        try {
          body = asRecord(await req.json());
        } catch {
          return json({ error: "bad-request" }, 400);
        }
        const provider = body.provider === undefined ? activeProvider(ctx) : parseProvider(body.provider);
        if (provider === null) return json({ error: "bad-provider" }, 400);

        let modelToStore: string | null = null;
        if (body.model !== undefined) {
          const clean = cleanModel(body.model);
          if (clean === null) return json({ error: "bad-model" }, 400);
          modelToStore = clean;
        }

        let otherBase: { ok: true; value: string } | null = null;
        if (body.otherBaseUrl !== undefined) {
          if (typeof body.otherBaseUrl !== "string") return json({ error: "bad-address" }, 400);
          const raw = body.otherBaseUrl.trim();
          if (raw === "") {
            otherBase = { ok: true, value: "" };
          } else {
            const parsed = normalizeBaseUrl(raw);
            if (!parsed.ok) return json({ error: parsed.error }, 400);
            otherBase = parsed;
          }
        }

        let clearedOtherKey = false;
        if (otherBase !== null) {
          const previous = normalizeBaseUrl(storedOtherBase(ctx));
          const previousValue = previous.ok ? previous.value : storedOtherBase(ctx);
          if (otherBase.value !== previousValue) {
            if (ctx.kv.get(PROVIDERS.other.keyKv) !== undefined) {
              await ctx.kv.del(PROVIDERS.other.keyKv);
              clearedOtherKey = true;
            }
            if (otherBase.value === "") await ctx.kv.del(KV_OTHER_BASE);
            else await ctx.kv.set(KV_OTHER_BASE, otherBase.value);
          }
        }

        if (modelToStore !== null) {
          if (modelToStore === "") await ctx.kv.del(modelKv(provider));
          else await ctx.kv.set(modelKv(provider), modelToStore);
        }
        await ctx.kv.set(KV_PROVIDER, provider);
        return json({ ...summary(ctx), clearedOtherKey });
      },
    },
    {
      method: "GET",
      path: "key",
      handler: (req: Request, ctx: any) => {
        const url = new URL(req.url);
        const provider = parseProvider(url.searchParams.get("provider")) ?? activeProvider(ctx);
        return json({ ...statusPayload(effectiveKey(ctx, provider)), provider });
      },
    },
    {
      method: "PUT",
      path: "key",
      handler: async (req: Request, ctx: any) => {
        let body: Record<string, unknown>;
        try {
          body = asRecord(await req.json());
        } catch {
          return json({ error: "bad-request" }, 400);
        }
        const provider = body.provider === undefined ? activeProvider(ctx) : parseProvider(body.provider);
        if (provider === null) return json({ error: "bad-provider" }, 400);
        if (effectiveKey(ctx, provider).source === "env") return json({ error: "env-override" }, 409);
        const key = typeof body.key === "string" ? body.key.trim() : "";
        if (key === "") return json({ error: "empty-key" }, 400);
        if (key.length > 4096 || /[\u0000-\u001f\u007f]/.test(key)) return json({ error: "bad-key" }, 400);
        await ctx.kv.set(PROVIDERS[provider].keyKv, key);
        return json({ ...statusPayload({ key, source: "store" }), provider });
      },
    },
    {
      method: "DELETE",
      path: "key",
      handler: async (req: Request, ctx: any) => {
        const url = new URL(req.url);
        const provider = parseProvider(url.searchParams.get("provider")) ?? activeProvider(ctx);
        if (effectiveKey(ctx, provider).source === "env") return json({ error: "env-override" }, 409);
        await ctx.kv.del(PROVIDERS[provider].keyKv);
        return json({ set: false, source: "none", provider });
      },
    },
    {
      method: "POST",
      path: "test",
      handler: async (req: Request, ctx: any) => {
        let body: Record<string, unknown> = {};
        try {
          const text = await req.text();
          if (text.trim() !== "") body = asRecord(JSON.parse(text));
        } catch {
          return json({ ok: false, error: "bad-request" });
        }
        const provider = body.provider === undefined ? activeProvider(ctx) : parseProvider(body.provider);
        if (provider === null) return json({ ok: false, error: "bad-provider" });
        const { key } = effectiveKey(ctx, provider);
        // Other (OpenAI-compatible) may be a local server with no auth; Groq/OpenAI need a key.
        if (key === "" && provider !== "other") return json({ ok: false, error: "missing-key" });
        const base = baseUrlFor(ctx, provider);
        if (!base.ok) return json({ ok: false, error: base.error });
        const authHeaders: Record<string, string> = key === "" ? {} : { Authorization: `Bearer ${key}` };
        let res: Response;
        try {
          res = await noRedirectFetch(`${base.value}/models`, { headers: authHeaders });
        } catch (err) {
          return json({ ok: false, error: scrub(messageOf(err), key) });
        }
        if (isRedirect(res)) return json({ ok: false, status: res.status, error: "redirect-blocked" });
        if (res.ok) return json({ ok: true, status: res.status });
        const detail = await upstreamDetail(res);
        return json({
          ok: false,
          status: res.status,
          error: detail !== "" ? scrub(detail, key) : `http ${res.status}`,
        });
      },
    },
    {
      method: "GET",
      path: "recordings",
      handler: (_req: Request, ctx: any) => json(summarize(ctx)),
    },
    {
      method: "PUT",
      path: "recordings/config",
      handler: async (req: Request, ctx: any) => {
        let body: { maxRecordings?: unknown; maxBytes?: unknown };
        try {
          body = (await req.json()) as { maxRecordings?: unknown; maxBytes?: unknown };
        } catch {
          return json({ error: "bad-request" }, 400);
        }
        if (body?.maxRecordings !== undefined) {
          const n = clampInt(body.maxRecordings, undefined, 0, 1, HARD_MAX_RECORDINGS);
          if (n <= 0) return json({ error: "bad-max-recordings" }, 400);
          await ctx.kv.set("maxRecordings", n);
        }
        if (body?.maxBytes !== undefined) {
          const n = clampInt(body.maxBytes, undefined, 0, 1024 * 1024, HARD_MAX_BYTES);
          if (n <= 0) return json({ error: "bad-max-bytes" }, 400);
          await ctx.kv.set("maxBytes", n);
        }
        const { dir } = recordingsDir();
        try {
          await prune(ctx, dir);
        } catch (err) {
          console.error(`[webui] ext "groq-voice" prune after config failed:`, err);
        }
        return json(summarize(ctx));
      },
    },
    {
      method: "POST",
      path: "transcribe",
      handler: async (req: Request, ctx: any) => {
        let form: FormData;
        try {
          form = await req.formData();
        } catch {
          return json({ error: "bad-request" }, 400);
        }
        const file = form.get("file");
        if (!(file instanceof Blob) || file.size === 0) return json({ error: "missing-audio" }, 400);

        const sessionID = typeof form.get("sessionID") === "string" ? String(form.get("sessionID")) : "";
        const durationMs = parseDurationMs(form.get("durationMs"));
        const mime = (file.type || "audio/webm").trim() || "audio/webm";
        const provider = activeProvider(ctx);
        const model = modelFor(ctx, provider);

        // Persist FIRST and unconditionally — the audio survives even when
        // transcription fails or the key is missing (error recorded in sidecar).
        const saved = await saveRecording(ctx, { file, mime, sessionID, durationMs, provider, model });
        const savedFlag = saved.ok;

        const failSaved = async (error: string, key: string, status = 502): Promise<Response> => {
          const clean = scrub(error, key);
          await finalize(saved, { status: "error", error: clean });
          return json({ error: clean, id: saved.id, saved: savedFlag }, status);
        };

        const { key } = effectiveKey(ctx, provider);
        // Other (OpenAI-compatible) may need no key; Groq/OpenAI still require one.
        if (key === "" && provider !== "other") return failSaved("missing-key", key, 400);
        const base = baseUrlFor(ctx, provider);
        if (!base.ok) return failSaved(base.error, key, 400);

        const out = new FormData();
        out.append("file", file, file instanceof File && file.name !== "" ? file.name : "voice.webm");
        out.append("model", model);
        const authHeaders: Record<string, string> = key === "" ? {} : { Authorization: `Bearer ${key}` };

        let res: Response;
        try {
          res = await noRedirectFetch(`${base.value}/audio/transcriptions`, {
            method: "POST",
            headers: authHeaders,
            body: out,
          });
        } catch (err) {
          return failSaved(`network: ${messageOf(err)}`, key);
        }
        if (isRedirect(res)) return failSaved("redirect-blocked", key);
        if (!res.ok) {
          const detail = await upstreamDetail(res);
          return failSaved(`http ${res.status}${detail !== "" ? `: ${detail}` : ""}`, key);
        }
        let body: { text?: unknown };
        try {
          body = (await res.json()) as { text?: unknown };
        } catch {
          return failSaved("bad-response", key);
        }
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (text === "") return failSaved("empty-transcript", key);

        await finalize(saved, { status: "ok", transcript: text });
        return json({ text, id: saved.id, saved: savedFlag });
      },
    },
  ],
};
