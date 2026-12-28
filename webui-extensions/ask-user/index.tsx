/**
 * ask-user — browser stratum.
 *
 * Polls the proxy half for open requests, renders a card above the composer
 * for the focused session, an extension page (/ext/ask-user) listing open
 * requests from every session plus saved secrets with Forget, and a webhook
 * status/test section in Settings. Secret values are only ever typed into
 * the password field and POSTed to the proxy; they are never stored in this
 * module, logged, or put in an API response.
 */

import { useEffect, useState, useSyncExternalStore } from "react";

export const id = "ask-user";

interface FieldDef {
  key: string;
  label?: string;
  type?: string;
  options?: string[];
  placeholder?: string;
  required?: boolean;
}

interface RequestMeta {
  id: string;
  sessionID: string;
  sessionTitle: string;
  kind: "info" | "secret" | "action";
  title: string;
  details?: string;
  fields?: FieldDef[];
  urgent: boolean;
  createdAt: number;
  expiresAt: number;
  status: string;
}

interface SecretMeta {
  id: string;
  sessionID: string;
  sessionTitle: string;
  title: string;
  path: string;
  createdAt: number;
  expiresAt?: number;
}

interface ProgressMeta {
  sessionID: string;
  label: string;
  percent?: number;
  note?: string;
  updatedAt: number;
}

interface EngineInfo {
  connected: boolean;
  lastCallAt: number | null;
}

interface Snapshot {
  requests: RequestMeta[];
  secrets: SecretMeta[];
  progress: ProgressMeta[];
  engine: EngineInfo;
}

interface ExtensionApiLike {
  register: (entry: Record<string, unknown>) => void;
  notify: (opts: { title: string; description?: string; variant?: "default" | "destructive" }) => string;
  store: { sessionHref: (id: string) => string };
  settings: {
    forExt: (id: string) => {
      get: () => Record<string, unknown>;
      subscribe: (fn: () => void) => () => void;
    };
  };
  kv: {
    forExt: (id: string) => {
      get: <T = unknown>(key: string) => T | undefined;
      set: (key: string, value: unknown) => void;
    };
  };
}

function bridge(): ExtensionApiLike {
  const w = globalThis as unknown as { __opencodeUI?: ExtensionApiLike };
  if (!w.__opencodeUI) throw new Error("extension bridge unavailable");
  return w.__opencodeUI;
}

const INITIAL: Snapshot = {
  requests: [],
  secrets: [],
  progress: [],
  engine: { connected: false, lastCallAt: null },
};
let snapshot: Snapshot = INITIAL;
let lastRaw = "";
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function getSnapshot(): Snapshot {
  return snapshot;
}
function setSnapshot(next: Snapshot): void {
  snapshot = next;
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      /* isolated */
    }
  }
}

let seenLoaded = false;
let seen = new Set<string>();
function loadSeen(): void {
  if (seenLoaded) return;
  seenLoaded = true;
  try {
    const list = bridge().kv.forExt("ask-user").get<string[]>("seen");
    if (Array.isArray(list)) seen = new Set(list.filter((v) => typeof v === "string"));
  } catch {
    /* first run */
  }
}
function rememberSeen(requestID: string): void {
  seen.add(requestID);
  if (seen.size > 200) {
    const keep = [...seen].slice(-150);
    seen = new Set(keep);
  }
  try {
    bridge().kv.forExt("ask-user").set("seen", [...seen]);
  } catch {
    /* storage optional */
  }
}

async function refreshNow(): Promise<void> {
  try {
    const res = await fetch("/api/webui/ext/ask-user/requests");
    if (!res.ok) return;
    const body = (await res.json()) as {
      data?: {
        requests?: RequestMeta[];
        secrets?: SecretMeta[];
        progress?: ProgressMeta[];
        engine?: { connected?: boolean; lastCallAt?: number | null };
      };
    };
    const data = body.data ?? {};
    const next: Snapshot = {
      requests: Array.isArray(data.requests) ? data.requests : [],
      secrets: Array.isArray(data.secrets) ? data.secrets : [],
      progress: Array.isArray(data.progress) ? data.progress : [],
      engine: {
        connected: data.engine?.connected === true,
        lastCallAt: typeof data.engine?.lastCallAt === "number" ? data.engine.lastCallAt : null,
      },
    };
    loadSeen();
    const openIDs = new Set(next.requests.map((r) => r.id));
    for (const req of next.requests) {
      if (seen.has(req.id) || !openIDs.has(req.id)) continue;
      rememberSeen(req.id);
      try {
        bridge().notify({
          title: req.urgent ? "Urgent request from your agent" : "Agent needs your input",
          description: req.title,
          variant: req.urgent ? "destructive" : "default",
        });
      } catch {
        /* toast is best effort */
      }
    }
    const raw = JSON.stringify(next);
    if (raw !== lastRaw) {
      lastRaw = raw;
      setSnapshot(next);
    }
  } catch {
    /* proxy not up yet; next tick retries */
  }
}

async function postJSON(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (!res.ok) return { ok: false, error: typeof data.error === "string" ? data.error : `HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Request failed" };
  }
}

function fieldLabel(f: FieldDef): string {
  return f.label || f.key;
}

function RequestCard({ req }: { req: RequestMeta }) {
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [secret, setSecret] = useState("");
  const [fields, setFields] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(body: Record<string, unknown>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await postJSON("/api/webui/ext/ask-user/answer", { id: req.id, ...body });
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? "Could not send answer");
      return;
    }
    setSecret("");
    setText("");
    setNote("");
    void refreshNow();
  }

  return (
    <div
      data-ask-user-card
      data-ask-user-id={req.id}
      data-ask-user-kind={req.kind}
      className={
        "rounded-lg border bg-card px-3 py-2.5 text-sm text-foreground shadow-sm " +
        (req.urgent ? "border-[var(--surface-critical-strong)]" : "border-border")
      }
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            {req.urgent && (
              <span
                data-ask-user-urgent
                className="rounded bg-[var(--surface-critical-base)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--surface-critical-strong)]"
              >
                Urgent
              </span>
            )}
            <span className="truncate font-medium text-[var(--text-strong)]">{req.title}</span>
          </div>
          {req.details && (
            <div data-ask-user-details className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">
              {req.details}
            </div>
          )}
          <div className="mt-1 text-[11px] text-muted-foreground">
            {req.sessionTitle} · {req.kind}
          </div>
        </div>
      </div>

      {req.kind === "info" && (
        <div className="mt-2 space-y-2">
          {(req.fields ?? []).map((f) => (
            <label key={f.key} className="block text-xs text-muted-foreground">
              <span className="mb-0.5 block">
                {fieldLabel(f)}
                {f.required ? " *" : ""}
              </span>
              {f.type === "choice" && Array.isArray(f.options) ? (
                <select
                  data-ask-user-field={f.key}
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm text-foreground"
                  value={String(fields[f.key] ?? "")}
                  disabled={busy}
                  onChange={(e) => setFields((prev) => ({ ...prev, [f.key]: e.target.value }))}
                >
                  <option value="">Choose…</option>
                  {f.options.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              ) : f.type === "boolean" ? (
                <input
                  data-ask-user-field={f.key}
                  type="checkbox"
                  checked={fields[f.key] === true}
                  disabled={busy}
                  onChange={(e) => setFields((prev) => ({ ...prev, [f.key]: e.target.checked }))}
                />
              ) : f.type === "textarea" ? (
                <textarea
                  data-ask-user-field={f.key}
                  placeholder={f.placeholder}
                  className="min-h-16 w-full rounded-lg border border-input bg-transparent px-2 py-1 text-sm text-foreground"
                  value={String(fields[f.key] ?? "")}
                  disabled={busy}
                  onChange={(e) => setFields((prev) => ({ ...prev, [f.key]: e.target.value }))}
                />
              ) : (
                <input
                  data-ask-user-field={f.key}
                  type="text"
                  placeholder={f.placeholder}
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm text-foreground"
                  value={String(fields[f.key] ?? "")}
                  disabled={busy}
                  onChange={(e) => setFields((prev) => ({ ...prev, [f.key]: e.target.value }))}
                />
              )}
            </label>
          ))}
          <div className="flex gap-2">
            <input
              data-ask-user-reply
              type="text"
              placeholder={req.fields && req.fields.length > 0 ? "Optional reply…" : "Type your reply…"}
              className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 text-sm text-foreground"
              value={text}
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void submit({ text, fields });
                }
              }}
            />
            <button
              data-ask-user-submit
              type="button"
              disabled={busy}
              className="h-8 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
              onClick={() => void submit({ text, fields })}
            >
              Send
            </button>
          </div>
        </div>
      )}

      {req.kind === "action" && (
        <div className="mt-2 space-y-2">
          <input
            data-ask-user-note
            type="text"
            placeholder="Optional note…"
            className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm text-foreground"
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="flex gap-2">
            <button
              data-ask-user-done
              type="button"
              disabled={busy}
              className="h-8 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
              onClick={() => void submit({ outcome: "done", note })}
            >
              Done
            </button>
            <button
              data-ask-user-cannot
              type="button"
              disabled={busy}
              className="h-8 rounded-lg border border-border bg-secondary px-3 text-xs font-medium text-secondary-foreground disabled:opacity-50"
              onClick={() => void submit({ outcome: "cannot", note })}
            >
              Can't do it
            </button>
          </div>
        </div>
      )}

      {req.kind === "secret" && (
        <div className="mt-2 space-y-1.5">
          <div className="text-[11px] text-muted-foreground">
            Saved to a 0600 file outside repositories; never shown in chat or API responses.
          </div>
          <div className="flex gap-2">
            <input
              data-ask-user-secret
              type="password"
              autoComplete="off"
              placeholder="Secret value…"
              className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 text-sm text-foreground"
              value={secret}
              disabled={busy}
              onChange={(e) => setSecret(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void submit({ value: secret });
                }
              }}
            />
            <button
              data-ask-user-save-secret
              type="button"
              disabled={busy || secret.length === 0}
              className="h-8 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
              onClick={() => void submit({ value: secret })}
            >
              Save secret
            </button>
          </div>
        </div>
      )}

      {error && (
        <div data-ask-user-error className="mt-1.5 text-xs text-destructive">
          {error}
        </div>
      )}
    </div>
  );
}

function ProgressLine({ progress }: { progress: ProgressMeta }) {
  return (
    <div data-ask-user-progress className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-medium text-[var(--text-strong)]">{progress.label}</span>
        {typeof progress.percent === "number" && (
          <span className="tabular-nums text-muted-foreground">{Math.round(progress.percent)}%</span>
        )}
      </div>
      {progress.note && <div className="mt-0.5 truncate text-muted-foreground">{progress.note}</div>}
      {typeof progress.percent === "number" && (
        <div className="mt-1 h-1 overflow-hidden rounded bg-muted">
          <div
            className="h-full rounded bg-primary"
            style={{ width: `${Math.max(0, Math.min(100, progress.percent))}%` }}
          />
        </div>
      )}
    </div>
  );
}

function ComposerAbove({ sessionID }: { sessionID?: string | null }) {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (!sessionID) return null;
  const requests = snap.requests.filter((r) => r.sessionID === sessionID);
  const progress = snap.progress.filter((p) => p.sessionID === sessionID);
  if (requests.length === 0 && progress.length === 0) return null;
  return (
    <div data-ask-user-card-stack className="mb-2 space-y-2 px-3">
      {progress.map((p) => (
        <ProgressLine key={`p-${p.sessionID}`} progress={p} />
      ))}
      {requests.map((r) => (
        <RequestCard key={r.id} req={r} />
      ))}
    </div>
  );
}

function AskUserPage() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void refreshNow();
  }, []);

  async function forget(secretID: string): Promise<void> {
    setError(null);
    const result = await postJSON("/api/webui/ext/ask-user/forget", { id: secretID });
    if (!result.ok) setError(result.error ?? "Could not forget");
    void refreshNow();
  }

  return (
    <div data-ask-user-page className="mx-auto w-full max-w-3xl space-y-6 p-4 sm:p-6">
      <div>
        <h1 className="text-lg font-semibold text-[var(--text-strong)]">Ask user</h1>
        <p className="text-xs text-muted-foreground">
          Open requests from every session, and saved secret files (deleted automatically after 24 hours or when the
          session ends).
        </p>
      </div>

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-[var(--text-strong)]">Open requests</h2>
        {snap.requests.length === 0 ? (
          <div data-ask-user-empty className="rounded-lg border border-border bg-card px-3 py-4 text-xs text-muted-foreground">
            No open requests.
          </div>
        ) : (
          <div className="space-y-2">
            {snap.requests.map((r) => (
              <div key={r.id}>
                <a
                  href={bridge().store.sessionHref(r.sessionID)}
                  className="mb-1 inline-block text-[11px] text-[var(--text-interactive-base)] hover:underline"
                >
                  {r.sessionTitle} →
                </a>
                <RequestCard req={r} />
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium text-[var(--text-strong)]">Saved secrets</h2>
        {snap.secrets.length === 0 ? (
          <div data-ask-user-no-secrets className="rounded-lg border border-border bg-card px-3 py-4 text-xs text-muted-foreground">
            No saved secret files.
          </div>
        ) : (
          <div className="space-y-2">
            {snap.secrets.map((s) => (
              <div
                key={s.id}
                data-ask-user-secret-row={s.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-[var(--text-strong)]">{s.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {s.sessionTitle} · {s.path}
                  </div>
                </div>
                <button
                  data-ask-user-forget={s.id}
                  type="button"
                  className="h-7 shrink-0 rounded-lg border border-border bg-secondary px-2.5 text-xs font-medium text-secondary-foreground"
                  onClick={() => void forget(s.id)}
                >
                  Forget
                </button>
              </div>
            ))}
          </div>
        )}
        {error && (
          <div data-ask-user-page-error className="text-xs text-destructive">
            {error}
          </div>
        )}
      </section>
    </div>
  );
}

interface WebhookConfigView {
  webhookUrl: string;
  valid: boolean;
  error?: string;
  last?: { url: string; at: number; ok: boolean; status?: number; error?: string } | null;
}

function WebhookSettings() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const engine = snap.engine;
  const [cfg, setCfg] = useState<WebhookConfigView | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; error?: string } | null>(null);

  async function load(): Promise<void> {
    try {
      const res = await fetch("/api/webui/ext/ask-user/config");
      if (!res.ok) return;
      const body = (await res.json()) as { data?: WebhookConfigView };
      if (body.data) setCfg(body.data);
    } catch {
      /* proxy not up yet */
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function test(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setResult(null);
    const res = await postJSON("/api/webui/ext/ask-user/webhook/test", {});
    setBusy(false);
    setResult(res);
    await load();
  }

  const last = cfg?.last;
  return (
    <div className="space-y-3 text-xs">
      <div
        data-ask-user-engine
        data-ask-user-engine-connected={engine.connected ? "true" : "false"}
        className="space-y-1 rounded-md border border-border bg-secondary/40 px-2.5 py-2"
      >
        <div className="font-medium text-[var(--text-strong)]">
          {engine.connected ? "Agent tool connected" : "Agent tool not connected"}
        </div>
        <div className="text-muted-foreground">
          {engine.connected
            ? "The engine half has called this extension's bridge."
            : "The engine half has not called this extension's bridge yet."}
        </div>
        <div className="text-muted-foreground">
          To add it, put this extension's <code>engine</code> folder in the <code>plugin</code> list of your OpenCode
          config (<code>opencode.jsonc</code>) and restart OpenCode. The webui does not install or restart it for you.
        </div>
      </div>
      <div data-ask-user-webhook className="space-y-2 text-xs">
      <div className="text-muted-foreground">
        Configure the URL above in this extension's declared settings. Payloads contain only title, kind, session
        title, and link — no details or values. https or loopback only.
      </div>
      {cfg && !cfg.valid && cfg.error && (
        <div data-ask-user-webhook-invalid className="text-destructive">
          {cfg.error}
        </div>
      )}
      <div className="flex items-center gap-2">
        <button
          data-ask-user-webhook-test
          type="button"
          disabled={busy}
          className="h-7 rounded-lg border border-border bg-secondary px-2.5 text-xs font-medium text-secondary-foreground disabled:opacity-50"
          onClick={() => void test()}
        >
          {busy ? "Sending…" : "Test webhook"}
        </button>
        {result && !result.ok && (
          <span data-ask-user-webhook-error className="text-destructive">
            {result.error ?? "Test failed"}
          </span>
        )}
        {result && result.ok && <span className="text-[var(--text-interactive-base)]">Test sent</span>}
      </div>
      {last && (
        <div
          data-ask-user-webhook-status
          className={last.ok ? "text-[var(--text-interactive-base)]" : "text-destructive"}
        >
          Last delivery: {last.ok ? `ok${last.status ? ` (${last.status})` : ""}` : `failed${last.status ? ` (${last.status})` : ""}`}
          {last.error ? ` — ${last.error}` : ""}
        </div>
      )}
      </div>
    </div>
  );
}

async function proxyHealth(id: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/webui/ext/${id}/health`);
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { ok?: unknown; id?: unknown } | null;
    return body?.ok === true && body?.id === id;
  } catch {
    return false;
  }
}

export async function activate(ctx: {
  register: (entry: Record<string, unknown>) => void;
  poll: (opts: { name: string; minInterval: number; intervals?: Record<string, number>; whenHidden?: boolean; run: () => unknown }) => () => void;
  settings: {
    get: () => Record<string, unknown>;
    subscribe: (fn: () => void) => () => void;
  };
  onDispose: (fn: () => void) => void;
}): Promise<void> {
  // The browser bundle is static in dist, but the proxy half can be absent
  // (e.g. an incomplete package or compiled binary). Hide instead of offering
  // dead cards/pages when the proxy health route does not answer.
  if (!(await proxyHealth("ask-user"))) return;

  ctx.register({
    kind: "contribute",
    id: "ask-user.composer",
    collection: "slot:composer.above",
    item: {
      render: ({ sessionID }: { sessionID?: string | null }) => <ComposerAbove sessionID={sessionID} />,
    },
  });
  ctx.register({
    kind: "contribute",
    id: "ask-user-page",
    collection: "pages",
    item: {
      title: "Ask user",
      description: "Open requests from every session and saved secret files",
      render: () => <AskUserPage />,
    },
  });
  ctx.register({
    kind: "contribute",
    id: "ask-user",
    collection: "settings",
    item: {
      title: "Ask user webhook & agent tool",
      description: "Show agent tool connection, test the webhook and see the last delivery result",
      render: () => <WebhookSettings />,
    },
  });

  const syncWebhook = (): void => {
    const url = String(ctx.settings.get().webhookUrl ?? "");
    void postJSON("/api/webui/ext/ask-user/config", { webhookUrl: url });
  };
  syncWebhook();
  const unsub = ctx.settings.subscribe(syncWebhook);
  ctx.onDispose(unsub);

  void refreshNow();
  ctx.poll({
    name: "requests",
    minInterval: 800,
    intervals: { live: 1000, idle: 2000, hidden: 5000 },
    whenHidden: true,
    run: refreshNow,
  });
  ctx.onDispose(() => {
    lastRaw = "";
    snapshot = INITIAL;
    for (const fn of [...listeners]) fn();
  });
}
