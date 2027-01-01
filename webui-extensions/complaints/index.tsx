/**
 * complaints — browser stratum.
 *
 * Contributes the "Complaints" page through the existing `pages` collection
 * and keeps a quiet open count on that page's sidebar More-menu entry (the
 * optional `badge` on the page contribution). The proxy half owns the store;
 * paired machines are read through the existing `/api/webui/m/<id>/...` route
 * and never copied. All complaint text is rendered as plain text (never
 * executed, never followed), and `/report` is only called from its button.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
export const id = "complaints";

interface ComplaintsStore {
  selectSession: (sessionID: string | null, options?: { history?: "push" | "replace" | "none" }) => Promise<void> | void;
  setHighlightMessage: (sessionID: string, messageID: string, query?: string) => void;
  prepareNewChat: (text: string) => void;
}

interface ComplaintsApi {
  store: ComplaintsStore;
  collections: {
    get: <T = unknown>(collection: string) => Array<{ id: string; item: T; order: number }>;
  };
}

/** Read the boot-installed bridge lazily: main.tsx installs it after imports. */
function extensionApi(): ComplaintsApi {
  const w = globalThis as unknown as { __opencodeUI?: ComplaintsApi };
  if (!w.__opencodeUI) throw new Error("extension API is not installed yet");
  return w.__opencodeUI;
}

interface Occurrence {
  at: number;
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
  kind: "broken" | "unexpected" | "hard";
  where: string;
  what: string;
  workaround: string;
  detail: string;
  status: "open" | "fixed" | "wontfix";
  note: string;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
  count: number;
  projectID: string;
  projectDir: string;
  cameBackAt?: number;
  occurrences: Occurrence[];
  sessions: SessionRef[];
}

interface MovedMark {
  movedTo?: string;
  movedFrom?: string;
  at: number;
}

interface EngineInfo {
  connected: boolean;
  lastCallAt: number | null;
}

interface ListData {
  machine?: { id?: string; name?: string };
  records?: ComplaintRecord[];
  moved?: Record<string, MovedMark>;
  engine?: { connected?: boolean; lastCallAt?: number | null };
}

interface MachineGroup {
  id: string;
  name: string;
  online: boolean;
  self: boolean;
  records: ComplaintRecord[];
  moved: Record<string, MovedMark>;
  engine?: EngineInfo;
  offline?: boolean;
  error?: string;
}

interface Snapshot {
  machines: MachineGroup[];
  loaded: boolean;
  updatedAt: number;
}

const INITIAL: Snapshot = { machines: [], loaded: false, updatedAt: 0 };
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

function emit(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      /* isolated */
    }
  }
}

function setSnapshot(next: Snapshot): void {
  snapshot = next;
  emit();
}

function proxyHealth(idToCheck: string): Promise<boolean> {
  return fetch(`/api/webui/ext/${idToCheck}/health`)
    .then(async (res) => {
      if (!res.ok) return false;
      const body = (await res.json().catch(() => null)) as { ok?: unknown; id?: unknown } | null;
      return body?.ok === true && body?.id === idToCheck;
    })
    .catch(() => false);
}

interface JsonResult<T> {
  ok: boolean;
  status: number;
  body: T | null;
  error?: string;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<JsonResult<T>> {
  try {
    const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(5000) });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const err =
        body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
          ? (body as { error: string }).error
          : `HTTP ${res.status}`;
      return { ok: false, status: res.status, body: body as T | null, error: err };
    }
    return { ok: true, status: res.status, body: (body as T | null) ?? null };
  } catch (err) {
    return { ok: false, status: 0, body: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function toEngineInfo(raw: ListData["engine"]): EngineInfo {
  return {
    connected: raw?.connected === true,
    lastCallAt: typeof raw?.lastCallAt === "number" ? raw.lastCallAt : null,
  };
}

function groupFromList(
  base: { id: string; name: string; online: boolean; self: boolean },
  result: JsonResult<{ data?: ListData }>,
): MachineGroup {
  if (!result.ok || !result.body?.data) {
    const message = result.error ?? `HTTP ${result.status}`;
    const offline = result.status === 0 || result.status === 503 || /offline/i.test(message);
    return {
      id: base.id,
      name: base.name,
      online: offline ? false : base.online,
      self: base.self,
      records: [],
      moved: {},
      offline,
      error: message,
    };
  }
  const data = result.body.data;
  return {
    id: base.id || (typeof data.machine?.id === "string" ? data.machine.id : ""),
    name:
      (typeof data.machine?.name === "string" && data.machine.name) || base.name,
    online: true,
    self: base.self,
    records: Array.isArray(data.records) ? data.records : [],
    moved: data.moved && typeof data.moved === "object" ? data.moved : {},
    engine: toEngineInfo(data.engine),
  };
}

let refreshInFlight: Promise<void> | null = null;

async function doRefresh(): Promise<void> {
  const machineList = await fetchJson<{
    self?: { id?: unknown; name?: unknown };
    machines?: Array<{ id?: unknown; name?: unknown; online?: unknown }>;
  }>("/api/webui/machines");
  const selfRaw = machineList.ok ? machineList.body?.self : null;
  const selfBase = {
    id: typeof selfRaw?.id === "string" ? selfRaw.id : "",
    name: typeof selfRaw?.name === "string" && selfRaw.name ? selfRaw.name : "This machine",
    online: true,
    self: true,
  };
  const peersRaw = machineList.ok && Array.isArray(machineList.body?.machines) ? machineList.body!.machines! : [];
  const peers = peersRaw
    .filter((m) => typeof m?.id === "string" && m.id)
    .map((m) => ({
      id: m.id as string,
      name: typeof m.name === "string" && m.name ? m.name : (m.id as string),
      online: m.online === true,
      self: false,
    }));

  const [localRes, ...peerResults] = await Promise.all([
    fetchJson<{ data?: ListData }>("/api/webui/ext/complaints/list"),
    ...peers.map(async (peer) => {
      if (!peer.online) {
        return {
          peer,
          result: {
            ok: false,
            status: 503,
            body: null,
            error: "offline",
          } as JsonResult<{ data?: ListData }>,
        };
      }
      const result = await fetchJson<{ data?: ListData }>(
        `/api/webui/m/${encodeURIComponent(peer.id)}/api/webui/ext/complaints/list`,
      );
      return { peer, result };
    }),
  ]);

  const groups: MachineGroup[] = [groupFromList(selfBase, localRes)];
  for (const { peer, result } of peerResults) {
    groups.push(groupFromList(peer, result));
  }
  const next: Snapshot = { machines: groups, loaded: true, updatedAt: Date.now() };
  const raw = JSON.stringify({ machines: groups });
  if (raw !== lastRaw) {
    lastRaw = raw;
    setSnapshot(next);
  } else if (!snapshot.loaded) {
    setSnapshot(next);
  }
}

function refreshComplaints(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doRefresh().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

// ---------------------------------------------------------------------------
// Page registration + quiet sidebar count
// ---------------------------------------------------------------------------

let registeredBadge = -1;

interface ActivateCtx {
  register: (entry: Record<string, unknown>) => void;
  poll: (opts: {
    name: string;
    minInterval: number;
    intervals?: Record<string, number>;
    whenHidden?: boolean;
    run: () => unknown;
  }) => () => void;
  onDispose: (fn: () => void) => void;
}

function openCount(): number {
  let total = 0;
  for (const machine of snapshot.machines) {
    if (!machine.online) continue;
    for (const record of machine.records) if (record.status === "open") total += 1;
  }
  return total;
}

function registerPage(ctx: ActivateCtx): void {
  const count = openCount();
  if (count === registeredBadge) return;
  registeredBadge = count;
  ctx.register({
    kind: "contribute",
    id: "complaints",
    collection: "pages",
    item: {
      title: "Complaints",
      description: "What got in agents' way — review, note, mark fixed or hand to /report",
      badge: count,
      render: () => <ComplaintsPage />,
    },
  });
}

export async function activate(ctx: ActivateCtx): Promise<void> {
  if (!(await proxyHealth("complaints"))) return;
  registeredBadge = -1;
  registerPage(ctx);
  const unsubscribe = subscribe(() => registerPage(ctx));
  ctx.onDispose(() => {
    unsubscribe();
    registeredBadge = -1;
    lastRaw = "";
    snapshot = INITIAL;
  });
  void refreshComplaints();
  ctx.poll({
    name: "complaints",
    minInterval: 2500,
    intervals: { live: 2500, idle: 8000, hidden: 30_000 },
    whenHidden: true,
    run: refreshComplaints,
  });
}

// ---------------------------------------------------------------------------
// Helpers (text is always data, never HTML/URL/command)
// ---------------------------------------------------------------------------

function projectLabel(r: ComplaintRecord): string {
  return r.projectDir || r.projectID || "Unknown project";
}

function modelLabel(x: { providerID?: string; modelID?: string; variant?: string }): string {
  if (!x.modelID) return "";
  const base = `${x.providerID ? `${x.providerID}/` : ""}${x.modelID}`;
  return x.variant ? `${base} (${x.variant})` : base;
}

function formatTime(ms: number): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

const KIND_LABEL: Record<string, string> = {
  broken: "broken",
  unexpected: "unexpected",
  hard: "hard",
};

function updateUrl(machine: MachineGroup): string {
  if (machine.self) return "/api/webui/ext/complaints/update";
  return `/api/webui/m/${encodeURIComponent(machine.id)}/api/webui/ext/complaints/update`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to textarea fallback */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function CopyId({ label, value, testId }: { label: string; value: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  if (!value) {
    return (
      <span data-complaints-id={testId ?? label} className="font-mono text-[10px] text-[var(--text-weaker)]">
        {label}: —
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 text-[10px] text-[var(--text-weak)]">
      <span className="shrink-0">{label}:</span>
      <span data-complaints-id={testId ?? label} className="min-w-0 break-all font-mono text-[var(--text-base)]">
        {value}
      </span>
      <button
        type="button"
        data-complaints-copy={testId ?? label}
        title={`Copy ${label} id`}
        aria-label={`Copy ${label} id`}
        onClick={() => {
          void copyText(value).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
        className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded px-1 text-[10px] text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}

function buildFixPrompt(r: ComplaintRecord): string {
  const lines = [
    "Fix this complaint recorded by an agent session:",
    "",
    `Problem: ${r.what}`,
    `Where: ${r.where}`,
    `Kind: ${KIND_LABEL[r.kind] ?? r.kind}`,
    `Workaround used: ${r.workaround || "(none)"}`,
  ];
  if (r.detail) lines.push("", "Detail:", r.detail);
  const latest = r.occurrences[r.occurrences.length - 1];
  if (latest) {
    const model = modelLabel(latest);
    if (model || latest.agent) {
      lines.push("", `Seen with: ${[model, latest.agent ? `agent ${latest.agent}` : ""].filter(Boolean).join(", ")}`);
    }
    if (latest.failedCallID || latest.failedTool || latest.errorLine) {
      lines.push(
        `Failed call: ${latest.failedTool || "tool"}${latest.failedCallID ? ` (${latest.failedCallID})` : ""}${latest.errorLine ? ` — ${latest.errorLine}` : ""}`,
      );
    }
  }
  if (r.note) lines.push("", "Note:", r.note);
  lines.push(
    "",
    "Please find the cause and fix it properly (in the code, docs or tool behaviour). Re-test rather than only adding another workaround.",
  );
  return lines.join("\n");
}

function buildReportArgs(r: ComplaintRecord): string {
  const lines = [`[${r.kind}] ${r.where}: ${r.what}`, "", `Workaround: ${r.workaround || "(none)"}`];
  if (r.detail) lines.push("", r.detail);
  const latest = r.occurrences[r.occurrences.length - 1];
  if (latest?.errorLine) lines.push("", `Failed call: ${latest.failedTool || "tool"} — ${latest.errorLine}`);
  return lines.join("\n");
}

function movedNotice(mark: MovedMark | undefined): string | null {
  if (!mark?.movedTo) return null;
  const dest = snapshot.machines.find((m) => m.id === mark.movedTo);
  const name = dest?.name ?? mark.movedTo;
  if (!dest) return `Chat moved to ${name}, which is not connected — cannot open it now.`;
  if (!dest.online) return `Chat moved to ${name}, which is offline — cannot open it now.`;
  return null;
}

async function openChat(
  machine: MachineGroup,
  sessionID: string,
  messageID: string,
  onNotice: (message: string | null) => void,
): Promise<void> {
  onNotice(null);
  if (!sessionID) {
    onNotice("This occurrence has no chat id.");
    return;
  }
  const mark = machine.moved[sessionID];
  const problem = movedNotice(mark);
  if (problem) {
    onNotice(problem);
    return;
  }
  if (messageID) extensionApi().store.setHighlightMessage(sessionID, messageID);
  try {
    await extensionApi().store.selectSession(sessionID);
  } catch (err) {
    onNotice(`Could not open chat: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handToReport(r: ComplaintRecord, onNotice: (message: string | null) => void): void {
  const contributions = extensionApi().collections.get<{
    name?: string;
    run?: (args: string, ctx: { sessionID?: string }) => void | Promise<void>;
  }>("slash");
  const report = contributions.find((c) => c.item && c.item.name === "report");
  if (!report || typeof report.item.run !== "function") {
    onNotice("/report is not installed.");
    return;
  }
  try {
    const result = report.item.run(buildReportArgs(r), {});
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch((err) =>
        onNotice(`Could not hand to /report: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  } catch (err) {
    onNotice(`Could not hand to /report: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Entry card
// ---------------------------------------------------------------------------

function ComplaintCard({
  machine,
  record,
  onNotice,
}: {
  machine: MachineGroup;
  record: ComplaintRecord;
  onNotice: (message: string | null) => void;
}) {
  const [note, setNote] = useState(record.note);
  const [noteBusy, setNoteBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setNote(record.note);
  }, [record.id, record.note]);

  async function postUpdate(body: Record<string, unknown>): Promise<boolean> {
    const res = await fetchJson<{ ok?: boolean; error?: string }>(updateUrl(machine), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      onNotice(
        machine.offline
          ? `${machine.name} is offline — changes were not saved.`
          : `Could not update complaint: ${res.error ?? "request failed"}`,
      );
      return false;
    }
    await refreshComplaints();
    return true;
  }

  async function setStatus(status: "open" | "fixed" | "wontfix") {
    if (busy) return;
    setBusy(status);
    onNotice(null);
    const ok = await postUpdate({ id: record.id, action: "status", status });
    setBusy(null);
    if (ok) setConfirmDelete(false);
  }

  async function saveNote() {
    if (noteBusy) return;
    setNoteBusy(true);
    onNotice(null);
    const ok = await postUpdate({ id: record.id, action: "note", note });
    setNoteBusy(false);
    if (!ok) return;
  }

  async function remove() {
    if (busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy("delete");
    onNotice(null);
    const ok = await postUpdate({ id: record.id, action: "delete" });
    setBusy(null);
    setConfirmDelete(false);
    if (ok) onNotice(null);
  }

  const latest = record.occurrences[record.occurrences.length - 1];
  const cameBack = record.status === "open" && typeof record.cameBackAt === "number";
  const statusLabel =
    record.status === "fixed" ? "Fixed" : record.status === "wontfix" ? "Won't fix" : "Open";
  const open = record.status === "open";
  const movedLine = latest?.sessionID ? movedNotice(machine.moved[latest.sessionID]) : null;

  return (
    <article
      data-complaints-entry={record.id}
      data-complaints-status={record.status}
      data-complaints-kind={record.kind}
      data-complaints-machine={machine.id}
      className={`rounded-lg border p-3 ${
        open
          ? "border-[var(--border-weak-base)] bg-[var(--surface-raised-base)]"
          : "border-[var(--border-weak-base)] bg-[var(--surface-base)] opacity-90"
      }`}
    >
      <div className="flex flex-wrap items-start gap-2">
        <span
          data-complaints-kind-label
          className="mt-0.5 shrink-0 rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--text-weak)]"
        >
          {record.kind}
        </span>
        <div className="min-w-0 flex-1">
          <div
            data-complaints-what
            className="whitespace-pre-wrap break-words text-sm font-medium text-[var(--text-strong)]"
          >
            {record.what}
          </div>
          <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-weak)]">
            <span data-complaints-where className="break-words">
              {record.where}
            </span>
            <span aria-hidden>·</span>
            <span data-complaints-machine-name>{machine.name}</span>
            <span aria-hidden>·</span>
            <span data-complaints-project className="break-words" title={projectLabel(record)}>
              {projectLabel(record)}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 text-[11px]">
          {cameBack && (
            <span
              data-complaints-came-back
              className="rounded border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--surface-warning-strong)]"
            >
              came back
            </span>
          )}
          <span
            data-complaints-status-label
            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
              open
                ? "bg-[var(--surface-interactive-weak)] text-[var(--text-interactive-base)]"
                : "bg-[var(--surface-base)] text-[var(--text-weak)]"
            }`}
          >
            {statusLabel}
          </span>
          <span
            data-complaints-count
            title={`Seen ${record.count} times`}
            className="tabular-nums text-[11px] text-[var(--text-weak)]"
          >
            ×{record.count}
          </span>
        </div>
      </div>

      <div className="mt-2 space-y-1 text-xs">
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-weak)]">
          <span data-complaints-latest-model>Model: {latest ? modelLabel(latest) || "—" : "—"}</span>
          <span data-complaints-latest-chat>
            Chat: {latest?.sessionTitle || (latest?.sessionID ? "(untitled chat)" : "—")}
          </span>
          <span>Last seen: {formatTime(record.lastSeenAt)}</span>
        </div>
        <div data-complaints-workaround className="break-words text-[var(--text-base)]">
          <span className="text-[var(--text-weak)]">Workaround: </span>
          <span className="whitespace-pre-wrap break-words">{record.workaround || "—"}</span>
        </div>
        {record.detail && (
          <pre
            data-complaints-detail
            className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2 font-mono text-[11px] text-[var(--text-base)]"
          >
            {record.detail}
          </pre>
        )}
      </div>

      {movedLine && (
        <div
          data-complaints-moved
          className="mt-2 rounded border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2 py-1 text-[11px] text-[var(--surface-warning-strong)]"
        >
          {movedLine}
        </div>
      )}

      <div className="mt-3 space-y-1.5 border-t border-[var(--border-weak-base)] pt-2">
        <div className="text-[11px] font-medium text-[var(--text-weak)]">
          Occurrences ({record.occurrences.length} shown of {record.count}; last 20 kept)
        </div>
        {[...record.occurrences].reverse().map((occ, idx) => {
          const occMoved = movedNotice(machine.moved[occ.sessionID]);
          return (
            <div
              key={`${occ.at}-${occ.messageID || occ.complainCallID || idx}`}
              data-complaints-occurrence
              className="rounded border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2 text-[11px]"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-[var(--text-weak)]">{formatTime(occ.at)}</span>
                <span data-complaints-occ-model className="font-medium text-[var(--text-base)]">
                  {modelLabel(occ) || "model —"}
                </span>
                {occ.agent && <span className="text-[var(--text-weak)]">agent: {occ.agent}</span>}
                <span data-complaints-occ-chat className="min-w-0 break-words text-[var(--text-base)]">
                  {occ.sessionTitle || (occ.sessionID ? "(untitled chat)" : "(no chat)")}
                </span>
                <button
                  type="button"
                  data-complaints-open-chat
                  disabled={!occ.sessionID || !!occMoved}
                  title={occMoved ?? (occ.messageID ? "Open this chat at this message" : "Open this chat")}
                  onClick={() => void openChat(machine, occ.sessionID, occ.messageID, onNotice)}
                  className="ml-auto cursor-pointer rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:cursor-default disabled:opacity-45"
                >
                  Open chat
                </button>
              </div>
              {occMoved && (
                <div
                  data-complaints-occ-moved
                  className="mt-1 text-[10px] text-[var(--surface-warning-strong)]"
                >
                  {occMoved}
                </div>
              )}
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                <CopyId label="session" value={occ.sessionID} testId="session" />
                <CopyId label="message" value={occ.messageID} testId="message" />
                <CopyId label="call" value={occ.complainCallID} testId="call" />
              </div>
              {(occ.failedCallID || occ.failedTool || occ.errorLine) && (
                <div data-complaints-failed className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                  <span className="text-[var(--text-weak)]">Failed call:</span>
                  {occ.failedTool && (
                    <span data-complaints-failed-tool className="font-mono text-[10px] text-[var(--text-base)]">
                      {occ.failedTool}
                    </span>
                  )}
                  <CopyId label="call id" value={occ.failedCallID} testId="failed-call" />
                  {occ.errorLine && (
                    <span
                      data-complaints-error-line
                      className="min-w-0 break-words text-[10px] text-[var(--text-weak)]"
                    >
                      {occ.errorLine}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {record.sessions.length > 0 && (
        <div data-complaints-sessions className="mt-2 space-y-1 border-t border-[var(--border-weak-base)] pt-2">
          <div className="text-[11px] font-medium text-[var(--text-weak)]">
            Chats ({record.sessions.length})
          </div>
          <div className="flex flex-wrap gap-1.5">
            {record.sessions.map((s) => {
              const movedProblem = movedNotice(machine.moved[s.sessionID]);
              return (
                <span
                  key={s.sessionID}
                  data-complaints-session={s.sessionID}
                  className="inline-flex max-w-full flex-wrap items-center gap-1 rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-base)]"
                >
                  <span className="break-words">{s.sessionTitle || "(untitled chat)"}</span>
                  <span className="text-[var(--text-weak)]">×{s.count}</span>
                  <button
                    type="button"
                    data-complaints-open-session
                    disabled={!!movedProblem}
                    title={movedProblem ?? "Open this chat"}
                    onClick={() => void openChat(machine, s.sessionID, s.messageID, onNotice)}
                    className="cursor-pointer text-[var(--text-interactive-base)] underline underline-offset-2 disabled:cursor-default disabled:opacity-45 disabled:no-underline"
                  >
                    Open chat
                  </button>
                </span>
              );
            })}
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[var(--border-weak-base)] pt-2">
        <label className="sr-only" htmlFor={`complaints-note-${record.id}`}>
          Note
        </label>
        <textarea
          id={`complaints-note-${record.id}`}
          data-complaints-note-input
          rows={1}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note"
          className="min-h-7 min-w-40 flex-1 resize-y rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]"
        />
        <button
          type="button"
          data-complaints-save-note
          disabled={noteBusy || note === record.note}
          onClick={() => void saveNote()}
          className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:cursor-default disabled:opacity-45"
        >
          {noteBusy ? "Saving…" : "Save note"}
        </button>
        <button
          type="button"
          data-complaints-fix
          onClick={() => {
            onNotice(null);
            extensionApi().store.prepareNewChat(buildFixPrompt(record));
          }}
          className="cursor-pointer rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-strong)] hover:bg-[var(--surface-base-hover)]"
          title="Put a prepared fix request into a new chat (does not send)"
        >
          Fix this
        </button>
        {open ? (
          <>
            <button
              type="button"
              data-complaints-fixed
              disabled={busy !== null}
              onClick={() => void setStatus("fixed")}
              className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:opacity-45"
            >
              Mark fixed
            </button>
            <button
              type="button"
              data-complaints-wontfix
              disabled={busy !== null}
              onClick={() => void setStatus("wontfix")}
              className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:opacity-45"
            >
              Won't fix
            </button>
          </>
        ) : (
          <button
            type="button"
            data-complaints-reopen
            disabled={busy !== null}
            onClick={() => void setStatus("open")}
            className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:opacity-45"
          >
            Reopen
          </button>
        )}
        <button
          type="button"
          data-complaints-report
          onClick={() => handToReport(record, onNotice)}
          className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)]"
          title="Hand this complaint to /report (publishes on GitHub only after you confirm there)"
        >
          Report
        </button>
        <button
          type="button"
          data-complaints-delete
          disabled={busy !== null}
          onClick={() => void remove()}
          className={`cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium disabled:opacity-45 ${
            confirmDelete
              ? "border-[var(--surface-critical-strong)] text-[var(--surface-critical-strong)] hover:bg-[var(--surface-base-hover)]"
              : "border-[var(--border-weak-base)] text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)]"
          }`}
        >
          {confirmDelete ? "Confirm delete" : "Delete"}
        </button>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const selectCls =
  "h-8 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 text-xs text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]";

function ComplaintsPage() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [machineFilter, setMachineFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [kindFilter, setKindFilter] = useState("all");
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    void refreshComplaints();
  }, []);

  const entries = useMemo(() => {
    const list: Array<{ machine: MachineGroup; record: ComplaintRecord }> = [];
    for (const machine of snap.machines) {
      if (!machine.online) continue;
      for (const record of machine.records) list.push({ machine, record });
    }
    const rank = (s: string) => (s === "open" ? 0 : 1);
    list.sort((a, b) => {
      const sr = rank(a.record.status) - rank(b.record.status);
      if (sr !== 0) return sr;
      if (a.record.status === "open" && a.record.count !== b.record.count) {
        return b.record.count - a.record.count;
      }
      return b.record.lastSeenAt - a.record.lastSeenAt;
    });
    return list;
  }, [snap]);

  const projects = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) set.add(projectLabel(e.record));
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [entries]);

  const machineKey = (m: MachineGroup) => m.id || (m.self ? "self" : m.name);
  const filtered = entries.filter(
    (e) =>
      (machineFilter === "all" || machineKey(e.machine) === machineFilter) &&
      (projectFilter === "all" || projectLabel(e.record) === projectFilter) &&
      (kindFilter === "all" || e.record.kind === kindFilter),
  );

  const localMachine = snap.machines.find((m) => m.self);
  const engineConnected = localMachine?.engine?.connected === true;
  const offlineCount = snap.machines.filter((m) => !m.online).length;

  return (
    <div data-complaints-page className="space-y-4">
      <div data-complaints-machines className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {snap.machines.map((machine) => {
          const open = machine.records.filter((r) => r.status === "open").length;
          return (
            <span
              key={machineKey(machine)}
              data-complaints-machine-chip={machineKey(machine)}
              data-complaints-machine-online={machine.online ? "true" : "false"}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${
                machine.online
                  ? "border-[var(--border-weak-base)] text-[var(--text-base)]"
                  : "border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] text-[var(--surface-warning-strong)]"
              }`}
            >
              <span>{machine.name}</span>
              {machine.self && <span className="text-[var(--text-weak)]">(this machine)</span>}
              <span aria-hidden>·</span>
              {machine.online ? (
                <span className="tabular-nums">{open} open</span>
              ) : (
                <span>offline</span>
              )}
            </span>
          );
        })}
        {!snap.loaded && <span className="text-[var(--text-weak)]">Loading…</span>}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          data-complaints-filter="machine"
          aria-label="Filter by machine"
          value={machineFilter}
          onChange={(e) => setMachineFilter(e.target.value)}
          className={selectCls}
        >
          <option value="all">All machines</option>
          {snap.machines.map((machine) => (
            <option key={machineKey(machine)} value={machineKey(machine)}>
              {machine.name}
              {machine.self ? " (this machine)" : ""}
              {machine.online ? "" : " (offline)"}
            </option>
          ))}
        </select>
        <select
          data-complaints-filter="project"
          aria-label="Filter by project"
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
          className={`${selectCls} max-w-72`}
        >
          <option value="all">All projects</option>
          {projects.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <select
          data-complaints-filter="kind"
          aria-label="Filter by kind"
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value)}
          className={selectCls}
        >
          <option value="all">All kinds</option>
          <option value="broken">broken</option>
          <option value="unexpected">unexpected</option>
          <option value="hard">hard</option>
        </select>
        <button
          type="button"
          data-complaints-refresh
          disabled={refreshing}
          onClick={() => {
            setRefreshing(true);
            void refreshComplaints()
              .catch(() => undefined)
              .finally(() => setRefreshing(false));
          }}
          className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-weak-base)] px-2 text-xs text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:opacity-45"
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
        <span className="ml-auto text-[11px] text-[var(--text-weak)]">
          {filtered.length} shown{offlineCount > 0 ? ` · ${offlineCount} machine${offlineCount === 1 ? "" : "s"} offline` : ""}
        </span>
      </div>

      {notice && (
        <div
          data-complaints-notice
          role="status"
          className="flex items-start justify-between gap-2 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-xs text-[var(--surface-warning-strong)]"
        >
          <span className="min-w-0 break-words">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="shrink-0 cursor-pointer text-[11px] underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {!engineConnected && localMachine && (
        <div
          data-complaints-engine
          className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2.5 py-2 text-[11px] text-[var(--text-weak)]"
        >
          Agent tool not connected yet. Put this extension&apos;s <code>engine</code> folder in the <code>plugin</code>{" "}
          list of your OpenCode config (<code>opencode.jsonc</code>) and restart OpenCode; the webui does not install
          or restart it for you.
        </div>
      )}

      {filtered.length === 0 ? (
        <div data-complaints-empty className="rounded-lg border border-dashed border-[var(--border-weak-base)] px-4 py-8 text-center text-xs text-[var(--text-weak)]">
          {!snap.loaded
            ? "Loading complaints…"
            : entries.length === 0
              ? "No complaints recorded."
              : "No complaints match these filters."}
        </div>
      ) : (
        <div className="space-y-2.5">
          {filtered.map((entry) => (
            <ComplaintCard
              key={`${machineKey(entry.machine)}:${entry.record.id}`}
              machine={entry.machine}
              record={entry.record}
              onNotice={setNotice}
            />
          ))}
        </div>
      )}
    </div>
  );
}
