/**
 * complaints — browser stratum.
 *
 * Contributes the "Complaints" page through the existing `pages` collection
 * and keeps a quiet open count on that page's sidebar More-menu entry. The
 * proxy half owns the store; paired machines are read through the existing
 * `/api/webui/m/<id>/...` route and never copied. All complaint text is plain
 * data (never HTML/URL/command), and `/report` runs only from its menu item.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
export const id = "complaints";

type Status = "open" | "fixed" | "wontfix";
type Kind = "broken" | "unexpected" | "hard";

interface ComplaintsStore {
  selectSession: (sessionID: string | null, options?: { history?: "push" | "replace" | "none" }) => Promise<void> | void;
  setHighlightMessage: (sessionID: string, messageID: string, query?: string) => void;
  prepareNewChat: (text: string) => void;
}
interface ComplaintsApi {
  store: ComplaintsStore;
  collections: { get: <T = unknown>(collection: string) => Array<{ id: string; item: T; order: number }> };
}
/** Read the boot-installed bridge lazily: main.tsx installs it after imports. */
function extensionApi(): ComplaintsApi {
  const w = globalThis as unknown as { __opencodeUI?: ComplaintsApi };
  if (!w.__opencodeUI) throw new Error("extension API is not installed yet");
  return w.__opencodeUI;
}

interface Occurrence {
  at: number; providerID: string; modelID: string; variant: string; agent: string;
  sessionID: string; sessionTitle: string; messageID: string;
  complainCallID: string; failedCallID: string; failedTool: string; errorLine: string;
}
interface SessionRef {
  sessionID: string; sessionTitle: string; providerID: string; modelID: string; variant: string;
  agent: string; messageID: string; firstAt: number; lastAt: number; count: number;
}
interface ComplaintRecord {
  id: string; kind: Kind; where: string; what: string; workaround: string; detail: string;
  status: Status; note: string; createdAt: number; updatedAt: number; lastSeenAt: number;
  count: number; projectID: string; projectDir: string; cameBackAt?: number;
  occurrences: Occurrence[]; sessions: SessionRef[];
}
interface MovedMark { movedTo?: string; movedFrom?: string; at: number }
interface EngineInfo { connected: boolean; lastCallAt: number | null }
interface ListData {
  machine?: { id?: string; name?: string };
  records?: ComplaintRecord[];
  moved?: Record<string, MovedMark>;
  engine?: { connected?: boolean; lastCallAt?: number | null };
}
interface MachineGroup {
  id: string; name: string; online: boolean; self: boolean;
  records: ComplaintRecord[]; moved: Record<string, MovedMark>;
  engine?: EngineInfo; offline?: boolean; error?: string;
}
interface Snapshot { machines: MachineGroup[]; loaded: boolean; updatedAt: number }

const INITIAL: Snapshot = { machines: [], loaded: false, updatedAt: 0 };
let snapshot: Snapshot = INITIAL;
let lastRaw = "";
const listeners = new Set<() => void>();
const subscribe = (fn: () => void): (() => void) => { listeners.add(fn); return () => listeners.delete(fn); };
const getSnapshot = (): Snapshot => snapshot;
function setSnapshot(next: Snapshot): void {
  snapshot = next;
  for (const fn of [...listeners]) try { fn(); } catch { /* isolated */ }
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

interface JsonResult<T> { ok: boolean; status: number; body: T | null; error?: string }
async function fetchJson<T>(url: string, init?: RequestInit): Promise<JsonResult<T>> {
  try {
    const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(5000) });
    const text = await res.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (!res.ok) {
      const err = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
        ? (body as { error: string }).error : `HTTP ${res.status}`;
      return { ok: false, status: res.status, body: body as T | null, error: err };
    }
    return { ok: true, status: res.status, body: (body as T | null) ?? null };
  } catch (err) {
    return { ok: false, status: 0, body: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function groupFromList(
  base: { id: string; name: string; online: boolean; self: boolean },
  result: JsonResult<{ data?: ListData }>,
): MachineGroup {
  if (!result.ok || !result.body?.data) {
    const message = result.error ?? `HTTP ${result.status}`;
    const offline = result.status === 0 || result.status === 503 || /offline/i.test(message);
    return { id: base.id, name: base.name, online: offline ? false : base.online, self: base.self, records: [], moved: {}, offline, error: message };
  }
  const data = result.body.data;
  return {
    id: base.id || (typeof data.machine?.id === "string" ? data.machine.id : ""),
    name: (typeof data.machine?.name === "string" && data.machine.name) || base.name,
    online: true, self: base.self,
    records: Array.isArray(data.records) ? data.records : [],
    moved: data.moved && typeof data.moved === "object" ? data.moved : {},
    engine: { connected: data.engine?.connected === true, lastCallAt: typeof data.engine?.lastCallAt === "number" ? data.engine.lastCallAt : null },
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
    online: true, self: true,
  };
  const peersRaw = machineList.ok && Array.isArray(machineList.body?.machines) ? machineList.body!.machines! : [];
  const peers = peersRaw.filter((m) => typeof m?.id === "string" && m.id).map((m) => ({
    id: m.id as string,
    name: typeof m.name === "string" && m.name ? m.name : (m.id as string),
    online: m.online === true, self: false,
  }));
  const [localRes, ...peerResults] = await Promise.all([
    fetchJson<{ data?: ListData }>("/api/webui/ext/complaints/list"),
    ...peers.map(async (peer) => {
      if (!peer.online) {
        const result: JsonResult<{ data?: ListData }> = { ok: false, status: 503, body: null, error: "offline" };
        return { peer, result };
      }
      const result = await fetchJson<{ data?: ListData }>(
        `/api/webui/m/${encodeURIComponent(peer.id)}/api/webui/ext/complaints/list`,
      );
      return { peer, result };
    }),
  ]);
  const groups = [groupFromList(selfBase, localRes), ...peerResults.map(({ peer, result }) => groupFromList(peer, result))];
  const now = Date.now();
  // Include the minute so relative times refresh even when data is unchanged.
  const raw = JSON.stringify({ machines: groups, minute: Math.floor(now / 60_000) });
  if (raw !== lastRaw) { lastRaw = raw; setSnapshot({ machines: groups, loaded: true, updatedAt: now }); }
  else if (!snapshot.loaded) setSnapshot({ machines: groups, loaded: true, updatedAt: now });
}
function refreshComplaints(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doRefresh().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

// ---------------------------------------------------------------------------
// Page registration + quiet sidebar count
// ---------------------------------------------------------------------------

let registeredBadge = -1;
interface ActivateCtx {
  register: (entry: Record<string, unknown>) => void;
  poll: (opts: { name: string; minInterval: number; intervals?: Record<string, number>; whenHidden?: boolean; run: () => unknown }) => () => void;
  onDispose: (fn: () => void) => void;
}
function openCount(): number {
  let total = 0;
  for (const machine of snapshot.machines) if (machine.online) for (const record of machine.records) if (record.status === "open") total += 1;
  return total;
}
function registerPage(ctx: ActivateCtx): void {
  const count = openCount();
  if (count === registeredBadge) return;
  registeredBadge = count;
  ctx.register({
    kind: "contribute", id: "complaints", collection: "pages",
    item: {
      title: "Complaints",
      description: "What got in agents' way — fix, note, mark fixed or hand to /report",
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
  ctx.onDispose(() => { unsubscribe(); registeredBadge = -1; lastRaw = ""; snapshot = INITIAL; });
  void refreshComplaints();
  ctx.poll({
    name: "complaints", minInterval: 2500,
    intervals: { live: 2500, idle: 8000, hidden: 30_000 }, whenHidden: true,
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
function recordModels(r: ComplaintRecord): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (x: { providerID?: string; modelID?: string; variant?: string }) => {
    const label = modelLabel(x);
    if (label && !seen.has(label)) { seen.add(label); out.push(label); }
  };
  for (const occ of r.occurrences) add(occ);
  for (const s of r.sessions) add(s);
  return out;
}
function formatTime(ms: number): string {
  if (!ms) return "—";
  try { return new Date(ms).toLocaleString(); } catch { return String(ms); }
}
function relativeTime(ms: number, now = Date.now()): string {
  if (!ms) return "—";
  const sec = Math.floor(Math.max(0, now - ms) / 1000);
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${Math.max(1, min)} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} d ago`;
  const mo = Math.floor(day / 30);
  return mo < 12 ? `${mo} mo ago` : `${Math.floor(mo / 12)} y ago`;
}
const KIND_LABEL: Record<string, string> = { broken: "broken", unexpected: "unexpected", hard: "hard" };
const machineKey = (m: MachineGroup): string => m.id || (m.self ? "self" : m.name);
const updateUrl = (machine: MachineGroup): string =>
  machine.self ? "/api/webui/ext/complaints/update" : `/api/webui/m/${encodeURIComponent(machine.id)}/api/webui/ext/complaints/update`;

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to textarea fallback */ }
  try {
    const area = document.createElement("textarea");
    area.value = text; area.style.position = "fixed"; area.style.opacity = "0";
    document.body.appendChild(area); area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch { return false; }
}

function buildFixPrompt(r: ComplaintRecord): string {
  const lines = [
    "Fix this complaint recorded by an agent session:", "",
    `Problem: ${r.what}`, `Where: ${r.where}`, `Kind: ${KIND_LABEL[r.kind] ?? r.kind}`,
    `Workaround used: ${r.workaround || "(none found)"}`,
  ];
  if (r.detail) lines.push("", "Detail:", r.detail);
  const latest = r.occurrences[r.occurrences.length - 1];
  if (latest) {
    const model = modelLabel(latest);
    if (model || latest.agent) lines.push("", `Seen with: ${[model, latest.agent ? `agent ${latest.agent}` : ""].filter(Boolean).join(", ")}`);
    if (latest.failedCallID || latest.failedTool || latest.errorLine) {
      lines.push(`Failed call: ${latest.failedTool || "tool"}${latest.failedCallID ? ` (${latest.failedCallID})` : ""}${latest.errorLine ? ` — ${latest.errorLine}` : ""}`);
    }
  }
  if (r.note) lines.push("", "Note:", r.note);
  lines.push("", "Please find the cause and fix it properly (in the code, docs or tool behaviour). Re-test rather than only adding another workaround.");
  return lines.join("\n");
}
function buildReportArgs(r: ComplaintRecord): string {
  const lines = [`[${r.kind}] ${r.where}: ${r.what}`, "", `Workaround: ${r.workaround || "(none found)"}`];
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
async function openChat(machine: MachineGroup, sessionID: string, messageID: string, onNotice: (message: string | null) => void): Promise<void> {
  onNotice(null);
  if (!sessionID) { onNotice("This occurrence has no chat id."); return; }
  const problem = movedNotice(machine.moved[sessionID]);
  if (problem) { onNotice(problem); return; }
  if (messageID) extensionApi().store.setHighlightMessage(sessionID, messageID);
  try { await extensionApi().store.selectSession(sessionID); }
  catch (err) { onNotice(`Could not open chat: ${err instanceof Error ? err.message : String(err)}`); }
}
function handToReport(r: ComplaintRecord, onNotice: (message: string | null) => void): void {
  const contributions = extensionApi().collections.get<{
    name?: string; run?: (args: string, ctx: { sessionID?: string }) => void | Promise<void>;
  }>("slash");
  const report = contributions.find((c) => c.item && c.item.name === "report");
  if (!report || typeof report.item.run !== "function") { onNotice("/report is not installed."); return; }
  try {
    const result = report.item.run(buildReportArgs(r), {});
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch((err) =>
        onNotice(`Could not hand to /report: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  } catch (err) { onNotice(`Could not hand to /report: ${err instanceof Error ? err.message : String(err)}`); }
}

interface MergedRow {
  key: string; chat: string; model: string; at: number;
  sessionID: string; messageID: string; complainCallID: string; failedCallID: string; count?: number;
}
/** One merged chat/occurrence list: every occurrence plus any older chat. */
function mergedRows(r: ComplaintRecord): MergedRow[] {
  const rows: MergedRow[] = [];
  const seen = new Set<string>();
  for (let i = r.occurrences.length - 1; i >= 0; i--) {
    const o = r.occurrences[i]!;
    if (o.sessionID) seen.add(o.sessionID);
    rows.push({
      key: `occ-${o.at}-${o.messageID || o.complainCallID || i}`,
      chat: o.sessionTitle || (o.sessionID ? "(untitled chat)" : "(no chat)"),
      model: modelLabel(o) || "—", at: o.at, sessionID: o.sessionID, messageID: o.messageID,
      complainCallID: o.complainCallID, failedCallID: o.failedCallID,
    });
  }
  for (let i = r.sessions.length - 1; i >= 0; i--) {
    const s = r.sessions[i]!;
    if (seen.has(s.sessionID)) continue;
    rows.push({
      key: `session-${s.sessionID}`, chat: s.sessionTitle || "(untitled chat)",
      model: modelLabel(s) || "—", at: s.lastAt, sessionID: s.sessionID, messageID: s.messageID,
      complainCallID: "", failedCallID: "", count: s.count,
    });
  }
  rows.sort((a, b) => b.at - a.at);
  return rows;
}
function idsForRow(row: MergedRow): string {
  const parts: string[] = [];
  if (row.sessionID) parts.push(`session: ${row.sessionID}`);
  if (row.messageID) parts.push(`message: ${row.messageID}`);
  if (row.complainCallID) parts.push(`call: ${row.complainCallID}`);
  if (row.failedCallID) parts.push(`failed call: ${row.failedCallID}`);
  return parts.join("\n");
}
function lastFailed(r: ComplaintRecord): Occurrence | undefined {
  for (let i = r.occurrences.length - 1; i >= 0; i--) {
    const o = r.occurrences[i]!;
    if (o.failedCallID || o.failedTool || o.errorLine) return o;
  }
  return undefined;
}
const rowDomId = (key: string): string => `complaints-row-${encodeURIComponent(key)}`;

/** Shared button classes (tokens only, no new CSS). */
const linkCls = "cursor-pointer text-[11px] text-[var(--text-interactive-base)] underline underline-offset-2 disabled:cursor-default disabled:opacity-45 disabled:no-underline";
const subtleBtn = "cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-[11px] font-medium text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:opacity-45";
const menuItem = "block w-full cursor-pointer rounded px-2 py-1 text-left text-[11px] hover:bg-[var(--surface-float-base-hover)] disabled:opacity-45";

// ---------------------------------------------------------------------------
// Occurrence row (merged chat + model + time + open chat + copy ids)
// ---------------------------------------------------------------------------

function OccurrenceRow({ machine, row, onNotice }: { machine: MachineGroup; row: MergedRow; onNotice: (message: string | null) => void }) {
  const [copied, setCopied] = useState(false);
  const movedProblem = row.sessionID ? movedNotice(machine.moved[row.sessionID]) : null;
  const ids = idsForRow(row);
  return (
    <div data-complaints-occurrence className="py-0.5 text-[11px]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span data-complaints-occ-chat className="min-w-0 max-w-full break-words text-[var(--text-base)]">{row.chat}</span>
        <span data-complaints-occ-model className="shrink-0 text-[var(--text-weak)]">{row.model}</span>
        <span data-complaints-occ-time title={formatTime(row.at)} className="shrink-0 tabular-nums text-[var(--text-weak)]">{relativeTime(row.at)}</span>
        {typeof row.count === "number" && row.count > 1 && <span className="shrink-0 tabular-nums text-[var(--text-weak)]">×{row.count}</span>}
        <button type="button" data-complaints-open-chat disabled={!row.sessionID || !!movedProblem}
          title={movedProblem ?? (row.messageID ? "Open this chat at this message" : "Open this chat")}
          onClick={() => void openChat(machine, row.sessionID, row.messageID, onNotice)} className={linkCls}>
          Open chat
        </button>
        <button type="button" data-complaints-copy-ids disabled={!ids}
          title={ids ? "Copy session, message and call ids" : "No ids"}
          onClick={() => {
            if (!ids) return;
            void copyText(ids).then((ok) => { if (!ok) return; setCopied(true); setTimeout(() => setCopied(false), 1200); });
          }}
          className="cursor-pointer text-[10px] text-[var(--text-weak)] hover:text-[var(--text-strong)] disabled:cursor-default disabled:opacity-45">
          {copied ? "Copied" : "Copy ids"}
        </button>
      </div>
      {movedProblem && <div data-complaints-occ-moved className="mt-0.5 text-[10px] text-[var(--surface-warning-strong)]">{movedProblem}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Entry: two-line row; details only while open
// ---------------------------------------------------------------------------

function ComplaintEntry({
  entryKey, machine, record, open, selected, onSelect, onToggle, onNotice,
}: {
  entryKey: string; machine: MachineGroup; record: ComplaintRecord; open: boolean; selected: boolean;
  onSelect: () => void; onToggle: () => void; onNotice: (message: string | null) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [noteEditing, setNoteEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState(record.note);
  const [noteBusy, setNoteBusy] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!noteEditing) setNoteDraft(record.note);
  }, [record.id, record.note, noteEditing]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && e.target instanceof Node && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setMenuOpen(false); setConfirmDelete(false); }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown); };
  }, [menuOpen]);

  async function postUpdate(body: Record<string, unknown>): Promise<boolean> {
    const res = await fetchJson<{ ok?: boolean; error?: string }>(updateUrl(machine), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) {
      onNotice(machine.offline ? `${machine.name} is offline — changes were not saved.` : `Could not update complaint: ${res.error ?? "request failed"}`);
      return false;
    }
    await refreshComplaints();
    return true;
  }
  async function setStatus(status: Status) {
    if (busy) return;
    setMenuOpen(false); setConfirmDelete(false); setBusy(status); onNotice(null);
    await postUpdate({ id: record.id, action: "status", status });
    setBusy(null);
  }
  async function saveNote() {
    if (noteBusy) return;
    setNoteBusy(true); onNotice(null);
    const ok = await postUpdate({ id: record.id, action: "note", note: noteDraft });
    setNoteBusy(false);
    if (ok) setNoteEditing(false);
  }
  async function remove() {
    if (busy) return;
    if (!confirmDelete) { setConfirmDelete(true); return; }
    setBusy("delete"); onNotice(null);
    const ok = await postUpdate({ id: record.id, action: "delete" });
    setBusy(null); setConfirmDelete(false);
    if (ok) { setMenuOpen(false); onNotice(null); }
  }

  const openStatus = record.status === "open";
  const cameBack = openStatus && typeof record.cameBackAt === "number";
  const models = recordModels(record);
  const rows = useMemo(() => mergedRows(record), [record]);
  const failed = lastFailed(record);

  return (
    <div data-complaints-entry={record.id} data-complaints-status={record.status} data-complaints-kind={record.kind}
      data-complaints-machine={machine.id} data-complaints-selected={selected ? "true" : "false"}
      data-complaints-open={open ? "true" : "false"}
      className={selected || open ? "bg-[var(--surface-raised-base)]" : ""}>
      <button type="button" id={rowDomId(entryKey)} data-complaints-row data-row-key={entryKey}
        aria-expanded={open} onFocus={onSelect} onClick={() => { onSelect(); onToggle(); }}
        className={`block w-full cursor-pointer px-2 py-1.5 text-left outline-none transition-colors focus-visible:bg-[var(--surface-base-hover)] ${
          selected ? "bg-[var(--surface-base-hover)]" : "hover:bg-[var(--surface-base-hover)]"
        }`}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span data-complaints-what title={record.what} className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--text-strong)]">{record.what}</span>
          {cameBack && (
            <span data-complaints-came-back className="shrink-0 rounded border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-1 py-0 text-[10px] font-medium text-[var(--surface-warning-strong)]">came back</span>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-[var(--text-weak)]">
          <span data-complaints-where className="min-w-0 truncate">{record.where}</span>
          <span aria-hidden>·</span>
          <span data-complaints-models className="min-w-0 truncate">{models.length > 0 ? models.join(", ") : "—"}</span>
          <span aria-hidden>·</span>
          <span data-complaints-machine-name className="max-w-[30%] shrink-0 truncate">{machine.name}</span>
          <span aria-hidden>·</span>
          <span data-complaints-count title={`Seen ${record.count} times`} className="shrink-0 tabular-nums">×{record.count}</span>
          <span aria-hidden>·</span>
          <span data-complaints-time title={formatTime(record.lastSeenAt)} className="shrink-0 tabular-nums">{relativeTime(record.lastSeenAt)}</span>
        </div>
      </button>

      {open && (
        <div data-complaints-details className="space-y-2 px-2 pb-3 pt-0.5 text-xs">
          <div className="space-y-1">
            <div data-complaints-workaround className="break-words">
              <span className="text-[var(--text-weak)]">Workaround: </span>
              <span className="whitespace-pre-wrap break-words text-[var(--text-base)]">{record.workaround || "None found."}</span>
            </div>
            {record.detail && <div data-complaints-detail className="whitespace-pre-wrap break-words text-[var(--text-base)]">{record.detail}</div>}
            {failed && (
              <div data-complaints-failed className="break-words">
                <span className="text-[var(--text-weak)]">Failed call: </span>
                <span data-complaints-failed-tool className="font-mono text-[11px] text-[var(--text-base)]">{failed.failedTool || "tool"}</span>
                {failed.errorLine && (
                  <>
                    <span className="text-[var(--text-weak)]"> — </span>
                    <span data-complaints-error-line className="text-[var(--text-base)]">{failed.errorLine}</span>
                  </>
                )}
              </div>
            )}
          </div>

          <div data-complaints-occurrences className="space-y-0.5">
            <div className="text-[11px] text-[var(--text-weak)]">Occurrences</div>
            {rows.map((row) => <OccurrenceRow key={row.key} machine={machine} row={row} onNotice={onNotice} />)}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" data-complaints-fix
              onClick={() => { onNotice(null); extensionApi().store.prepareNewChat(buildFixPrompt(record)); }}
              title="Put a prepared fix request into a new chat (does not send)"
              className="cursor-pointer rounded-md border border-transparent bg-[var(--button-primary-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--background-base)] hover:bg-[var(--button-primary-base)]/85">
              Fix this
            </button>
            {openStatus ? (
              <button type="button" data-complaints-fixed disabled={busy !== null} onClick={() => void setStatus("fixed")} className={subtleBtn}>Mark fixed</button>
            ) : (
              <button type="button" data-complaints-reopen disabled={busy !== null} onClick={() => void setStatus("open")} className={subtleBtn}>Reopen</button>
            )}
            <div ref={menuRef} className="relative">
              <button type="button" data-complaints-menu-button aria-label="More actions" aria-haspopup="menu"
                aria-expanded={menuOpen} title="More actions" disabled={busy !== null}
                onClick={() => { setMenuOpen((v) => !v); setConfirmDelete(false); }}
                className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border border-[var(--border-weak-base)] text-sm text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] disabled:opacity-45">
                ⋯
              </button>
              {menuOpen && (
                <div role="menu" data-complaints-menu className="absolute left-0 top-full z-20 mt-1 min-w-28 rounded-md border border-[var(--border-base)] bg-[var(--surface-float-base)] p-1 shadow-lg">
                  {record.status === "wontfix" ? (
                    <button type="button" role="menuitem" data-complaints-menu-fixed disabled={busy !== null}
                      onClick={() => void setStatus("fixed")} className={`${menuItem} text-[var(--text-base)]`}>Mark fixed</button>
                  ) : (
                    <button type="button" role="menuitem" data-complaints-wontfix disabled={busy !== null}
                      onClick={() => void setStatus("wontfix")} className={`${menuItem} text-[var(--text-base)]`}>Won't fix</button>
                  )}
                  <button type="button" role="menuitem" data-complaints-report
                    onClick={() => { setMenuOpen(false); handToReport(record, onNotice); }}
                    title="Hand this complaint to /report (publishes on GitHub only after you confirm there)"
                    className={`${menuItem} text-[var(--text-base)]`}>
                    Report
                  </button>
                  <button type="button" role="menuitem" data-complaints-delete disabled={busy !== null}
                    onClick={() => void remove()}
                    className={`${menuItem} ${confirmDelete ? "text-[var(--surface-critical-strong)]" : "text-[var(--text-base)]"}`}>
                    {confirmDelete ? "Confirm delete" : "Delete"}
                  </button>
                </div>
              )}
            </div>
          </div>

          {noteEditing ? (
            <div className="space-y-1">
              <textarea data-complaints-note-input rows={2} value={noteDraft} autoFocus
                onChange={(e) => setNoteDraft(e.target.value)} placeholder="Note"
                className="w-full resize-y rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-1 text-xs text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]" />
              <div className="flex items-center gap-1.5">
                <button type="button" data-complaints-save-note disabled={noteBusy || noteDraft === record.note}
                  onClick={() => void saveNote()} className={subtleBtn}>
                  {noteBusy ? "Saving…" : "Save note"}
                </button>
                <button type="button" onClick={() => { setNoteEditing(false); setNoteDraft(record.note); }}
                  className="cursor-pointer rounded-md px-2 py-1 text-[11px] text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)]">
                  Cancel
                </button>
              </div>
            </div>
          ) : record.note ? (
            <div data-complaints-note className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px]">
              <span className="text-[var(--text-weak)]">Note: </span>
              <span className="min-w-0 whitespace-pre-wrap break-words text-[var(--text-base)]">{record.note}</span>
              <button type="button" data-complaints-edit-note onClick={() => { setNoteDraft(record.note); setNoteEditing(true); }} className={linkCls}>
                Edit note
              </button>
            </div>
          ) : (
            <button type="button" data-complaints-add-note onClick={() => { setNoteDraft(record.note); setNoteEditing(true); }}
              className="cursor-pointer text-[11px] text-[var(--text-weak)] hover:text-[var(--text-strong)]">
              Add note
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page (flat list first; scheduler updates while open)
// ---------------------------------------------------------------------------

const selectCls = "h-7 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-1.5 text-[11px] text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]";
const STATUS_TABS: Array<{ value: Status; label: string }> = [
  { value: "open", label: "Open" }, { value: "fixed", label: "Fixed" }, { value: "wontfix", label: "Won't fix" },
];

function ComplaintsPage() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [statusFilter, setStatusFilter] = useState<Status>("open");
  const [machineFilter, setMachineFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [kindFilter, setKindFilter] = useState("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => { void refreshComplaints(); }, []);

  const entries = useMemo(() => {
    const list: Array<{ machine: MachineGroup; record: ComplaintRecord }> = [];
    for (const machine of snap.machines) if (machine.online) for (const record of machine.records) list.push({ machine, record });
    list.sort((a, b) => {
      if (a.record.status === "open" && b.record.status === "open" && a.record.count !== b.record.count) return b.record.count - a.record.count;
      return b.record.lastSeenAt - a.record.lastSeenAt;
    });
    return list;
  }, [snap]);
  const projects = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) set.add(projectLabel(e.record));
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [entries]);
  const kinds = useMemo(() => {
    const set = new Set<Kind>();
    for (const e of entries) set.add(e.record.kind);
    return [...set];
  }, [entries]);

  const machineOptions = snap.machines;
  const showMachineFilter = machineOptions.length > 1;
  const showProjectFilter = projects.length > 1;
  const showKindFilter = kinds.length > 1;
  const effectiveMachine = showMachineFilter && machineFilter !== "all" && machineOptions.some((m) => machineKey(m) === machineFilter) ? machineFilter : "all";
  const effectiveProject = showProjectFilter && projectFilter !== "all" && projects.includes(projectFilter) ? projectFilter : "all";
  const effectiveKind = showKindFilter && kindFilter !== "all" && kinds.includes(kindFilter as Kind) ? kindFilter : "all";
  const filtered = useMemo(() => entries.filter((e) =>
    e.record.status === statusFilter &&
    (effectiveMachine === "all" || machineKey(e.machine) === effectiveMachine) &&
    (effectiveProject === "all" || projectLabel(e.record) === effectiveProject) &&
    (effectiveKind === "all" || e.record.kind === effectiveKind),
  ), [entries, statusFilter, effectiveMachine, effectiveProject, effectiveKind]);
  const filteredKeys = useMemo(() => filtered.map((e) => `${machineKey(e.machine)}:${e.record.id}`), [filtered]);

  useEffect(() => {
    if (filteredKeys.length === 0) {
      if (selectedKey !== null) setSelectedKey(null);
      if (openKey !== null) setOpenKey(null);
      return;
    }
    if (selectedKey === null || !filteredKeys.includes(selectedKey)) setSelectedKey(filteredKeys[0]!);
    if (openKey !== null && !filteredKeys.includes(openKey)) setOpenKey(null);
  }, [filteredKeys, selectedKey, openKey]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
        if (target.closest("[data-complaints-details]")) return;
        if (tag === "BUTTON" && !target.hasAttribute("data-complaints-row")) return;
      }
      if (document.querySelector('[role="dialog"]') || filteredKeys.length === 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        // Capture first so the host's global arrow navigation/runs panel
        // cannot swallow list keys while this page is open.
        e.preventDefault(); e.stopPropagation();
        const idx = selectedKey ? filteredKeys.indexOf(selectedKey) : -1;
        const nextIdx = e.key === "ArrowDown"
          ? (idx < 0 ? 0 : Math.min(filteredKeys.length - 1, idx + 1))
          : (idx <= 0 ? filteredKeys.length - 1 : idx - 1);
        const nextKey = filteredKeys[nextIdx]!;
        setSelectedKey(nextKey);
        document.getElementById(rowDomId(nextKey))?.focus();
        return;
      }
      if (e.key === "Enter" && selectedKey) { e.preventDefault(); e.stopPropagation(); setOpenKey(selectedKey); return; }
      if (e.key === "Escape" && openKey !== null) { e.preventDefault(); e.stopPropagation(); setOpenKey(null); }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [filteredKeys, selectedKey, openKey]);

  const localMachine = snap.machines.find((m) => m.self);
  const engineConnected = localMachine?.engine?.connected === true;
  const unreachable = snap.machines.filter((m) => !m.online || m.offline === true);

  return (
    <div data-complaints-page className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div data-complaints-status-switch role="group" aria-label="Status"
          className="inline-flex items-center rounded-md border border-[var(--border-weak-base)] p-0.5 text-xs">
          {STATUS_TABS.map((tab) => {
            const active = statusFilter === tab.value;
            return (
              <button key={tab.value} type="button" data-complaints-status-tab={tab.value} data-active={active ? "true" : "false"}
                aria-pressed={active} onClick={() => setStatusFilter(tab.value)}
                className={`cursor-pointer rounded px-2 py-0.5 text-xs ${
                  active ? "bg-[var(--surface-base-hover)] font-medium text-[var(--text-strong)]" : "text-[var(--text-weak)] hover:text-[var(--text-base)]"
                }`}>
                {tab.label}
              </button>
            );
          })}
        </div>
        {showMachineFilter && (
          <select data-complaints-filter="machine" aria-label="Filter by machine" value={effectiveMachine}
            onChange={(e) => setMachineFilter(e.target.value)} className={selectCls}>
            <option value="all">All machines</option>
            {machineOptions.map((machine) => (
              <option key={machineKey(machine)} value={machineKey(machine)}>
                {machine.name}{machine.self ? " (this machine)" : ""}{machine.online ? "" : " (offline)"}
              </option>
            ))}
          </select>
        )}
        {showProjectFilter && (
          <select data-complaints-filter="project" aria-label="Filter by project" value={effectiveProject}
            onChange={(e) => setProjectFilter(e.target.value)} className={`${selectCls} max-w-56`}>
            <option value="all">All projects</option>
            {projects.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        )}
        {showKindFilter && (
          <select data-complaints-filter="kind" aria-label="Filter by kind" value={effectiveKind}
            onChange={(e) => setKindFilter(e.target.value)} className={selectCls}>
            <option value="all">All kinds</option>
            {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        )}
        <span className="ml-auto text-[11px] text-[var(--text-weak)]">{filtered.length} shown</span>
      </div>

      {unreachable.length > 0 && (
        <div data-complaints-unreachable className="text-[11px] text-[var(--surface-warning-strong)]">
          Could not reach: {unreachable.map((m) => m.name).join(", ")}
        </div>
      )}

      {notice && (
        <div data-complaints-notice role="status"
          className="flex items-start justify-between gap-2 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-xs text-[var(--surface-warning-strong)]">
          <span className="min-w-0 break-words">{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="shrink-0 cursor-pointer text-[11px] underline">Dismiss</button>
        </div>
      )}

      {snap.loaded && !engineConnected && localMachine && (
        <div data-complaints-engine className="text-[11px] text-[var(--text-weak)]">
          Agent tool not connected yet: add this extension&apos;s <code>engine</code> folder to the <code>plugin</code> list in your OpenCode config and restart OpenCode.
        </div>
      )}

      {filtered.length === 0 ? (
        <div data-complaints-empty className="px-2 py-6 text-center text-xs text-[var(--text-weak)]">
          {!snap.loaded ? "Loading complaints…" : entries.length === 0 ? "No complaints recorded." : "No complaints match these filters."}
        </div>
      ) : (
        <div data-complaints-list className="divide-y divide-[var(--border-weak-base)]">
          {filtered.map((entry) => {
            const key = `${machineKey(entry.machine)}:${entry.record.id}`;
            return (
              <ComplaintEntry key={key} entryKey={key} machine={entry.machine} record={entry.record}
                open={openKey === key} selected={selectedKey === key}
                onSelect={() => setSelectedKey(key)}
                onToggle={() => setOpenKey((prev) => (prev === key ? null : key))}
                onNotice={setNotice} />
            );
          })}
        </div>
      )}
    </div>
  );
}
