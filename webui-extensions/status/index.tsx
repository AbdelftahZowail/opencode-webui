/**
 * status — browser stratum.
 *
 * Polls the proxy half for per-session status and renders a compact strip
 * above the composer (current milestone, percentage, current step). Clicking
 * expands every milestone. The declared settings (enabled / intervalMinutes)
 * are synced to the proxy half, which owns the long-task tick.
 */

import { useEffect, useState, useSyncExternalStore } from "react";

export const id = "status";

interface Milestone {
  title: string;
  percent: number;
  current?: string;
  state?: string;
}

interface LongTaskMeta {
  label: string;
  probe?: string;
  probeCommand?: string;
  probeApproval?: "pending" | "approved" | "denied";
  probePercent?: number;
  probeAt?: number;
  lastCheckKind?: string;
  unchangedChecks?: number;
  checksStopped?: "unchanged" | "expired" | "archived";
  checksStoppedAt?: number;
}

interface StatusMeta {
  sessionID: string;
  milestones: Milestone[];
  longTask: LongTaskMeta | null;
  updatedAt: number;
}

interface EngineInfo {
  connected: boolean;
  lastCallAt: number | null;
}

interface Snapshot {
  statuses: StatusMeta[];
  engine: EngineInfo;
}

let snapshot: Snapshot = { statuses: [], engine: { connected: false, lastCallAt: null } };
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

async function refreshStatuses(): Promise<void> {
  try {
    const res = await fetch("/api/webui/ext/status/statuses");
    if (!res.ok) return;
    const body = (await res.json()) as {
      data?: {
        statuses?: StatusMeta[];
        engine?: { connected?: boolean; lastCallAt?: number | null };
      };
    };
    const statuses = Array.isArray(body.data?.statuses) ? body.data!.statuses! : [];
    const engine: EngineInfo = {
      connected: body.data?.engine?.connected === true,
      lastCallAt: typeof body.data?.engine?.lastCallAt === "number" ? body.data.engine.lastCallAt : null,
    };
    const raw = JSON.stringify({ statuses, engine });
    if (raw !== lastRaw) {
      lastRaw = raw;
      setSnapshot({ statuses, engine });
    }
  } catch {
    /* proxy not up yet; next tick retries */
  }
}

async function postJSON(path: string, body: Record<string, unknown>): Promise<void> {
  try {
    await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    /* settings sync is best effort; next change retries */
  }
}

const DONE_STATES = new Set(["done", "complete", "completed", "finished", "cancelled", "canceled", "skipped"]);
const ACTIVE_STATES = new Set(["in_progress", "active", "current", "running", "working"]);

function currentMilestone(status: StatusMeta): Milestone | undefined {
  const list = status.milestones;
  if (list.length === 0) return undefined;
  const active = list.find((m) => ACTIVE_STATES.has((m.state ?? "").toLowerCase()));
  if (active) return active;
  const open = list.find((m) => !DONE_STATES.has((m.state ?? "").toLowerCase()));
  return open ?? list[list.length - 1];
}

function StatusStrip({ sessionID }: { sessionID?: string | null }) {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [expanded, setExpanded] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [resumeBusy, setResumeBusy] = useState(false);
  useEffect(() => {
    if (!sessionID) setExpanded(false);
  }, [sessionID]);
  if (!sessionID) return null;
  const status = snap.statuses.find((s) => s.sessionID === sessionID);
  if (!status) return null;
  const current = currentMilestone(status);
  const percent =
    current && typeof current.percent === "number"
      ? current.percent
      : status.longTask && typeof status.longTask.probePercent === "number"
        ? status.longTask.probePercent
        : 0;
  const title = current?.title ?? status.longTask?.label ?? "Status";
  const currentStep = current?.current ?? "";
  const probeText =
    status.longTask && typeof status.longTask.probePercent === "number"
      ? `probe ${Math.round(status.longTask.probePercent)}%`
      : "";
  const probeCommand = status.longTask?.probeCommand;
  const probeApproval = status.longTask?.probeApproval ?? "pending";
  const approve = async (allow: boolean): Promise<void> => {
    if (approvalBusy || !probeCommand) return;
    setApprovalBusy(true);
    try {
      await fetch("/api/webui/ext/status/approval", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionID, command: probeCommand, allow }),
      });
    } catch {
      /* next refresh shows the persisted decision */
    }
    setApprovalBusy(false);
    void refreshStatuses();
  };
  const resumeChecks = async (): Promise<void> => {
    if (resumeBusy) return;
    setResumeBusy(true);
    try {
      await fetch("/api/webui/ext/status/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionID }),
      });
    } catch {
      /* next refresh shows the persisted state */
    }
    setResumeBusy(false);
    void refreshStatuses();
  };

  return (
    <div
      data-status-strip
      data-status-session={sessionID}
      className="mb-2 px-3"
    >
      <div className="overflow-hidden rounded-lg border border-border bg-card text-xs text-foreground shadow-sm">
        <button
          data-status-toggle
          type="button"
          aria-expanded={expanded}
          className="flex w-full flex-col gap-1 px-3 py-2 text-left"
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="flex items-center gap-2">
            <span data-status-title className="min-w-0 flex-1 truncate font-medium text-[var(--text-strong)]">
              {title}
            </span>
            <span data-status-percent className="shrink-0 tabular-nums text-muted-foreground">
              {Math.round(percent)}%
            </span>
          </div>
          {(currentStep || status.longTask) && (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              {currentStep && (
                <span data-status-current className="min-w-0 flex-1 truncate">
                  {currentStep}
                </span>
              )}
              {status.longTask && (
                <span data-status-long className="shrink-0 truncate">
                  {status.longTask.label}
                  {probeText ? ` · ${probeText}` : ""}
                </span>
              )}
            </div>
          )}
          <div className="h-1 overflow-hidden rounded bg-muted">
            <div
              data-status-bar
              className="h-full rounded bg-primary"
              style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
            />
          </div>
        </button>
        {probeCommand && probeApproval !== "approved" && (
          <div
            data-status-approval
            data-status-approval-state={probeApproval}
            className="space-y-1.5 border-t border-border px-3 py-2 text-[11px]"
          >
            <div className="font-medium text-[var(--text-strong)]">
              {probeApproval === "denied" ? "Command check not allowed" : "Command check needs approval"}
            </div>
            <code
              data-status-probe-command
              className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[11px] text-[var(--text-strong)]"
            >
              {probeCommand}
            </code>
            <div className="flex flex-wrap gap-1.5">
              <button
                data-status-allow
                type="button"
                disabled={approvalBusy}
                onClick={() => void approve(true)}
                className="h-6 rounded border border-border bg-primary px-2 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
              >
                Allow this check
              </button>
              <button
                data-status-deny
                type="button"
                disabled={approvalBusy}
                onClick={() => void approve(false)}
                className="h-6 rounded border border-border bg-secondary px-2 text-[11px] font-medium text-secondary-foreground disabled:opacity-50"
              >
                Don't allow
              </button>
            </div>
          </div>
        )}
        {status.longTask?.checksStopped && (
          <div
            data-status-stopped
            data-status-stop-reason={status.longTask.checksStopped}
            className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2 text-[11px]"
          >
            <span className="min-w-0 flex-1 font-medium text-[var(--text-strong)]">
              Checks stopped
              <span className="font-normal text-[var(--text-weaker)]">
                {" "}
                ·{" "}
                {status.longTask.checksStopped === "unchanged"
                  ? "8 checks without change"
                  : status.longTask.checksStopped === "expired"
                    ? "24-hour limit"
                    : "session archived"}
              </span>
            </span>
            <button
              data-status-resume
              type="button"
              disabled={resumeBusy}
              onClick={() => void resumeChecks()}
              className="h-6 rounded border border-border bg-secondary px-2 text-[11px] font-medium text-secondary-foreground disabled:opacity-50"
            >
              Resume checks
            </button>
          </div>
        )}
        {expanded && (
          <div data-status-all className="space-y-1 border-t border-border px-3 py-2">
            {status.milestones.length === 0 ? (
              <div className="text-[11px] text-muted-foreground">No milestones declared.</div>
            ) : (
              status.milestones.map((m, i) => (
                <div
                  key={`${m.title}-${i}`}
                  data-status-milestone
                  data-status-state={m.state ?? ""}
                  className="flex items-start gap-2 text-[11px]"
                >
                  <span className="mt-0.5 size-1.5 shrink-0 rounded-full bg-[var(--border-selected)]" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[var(--text-strong)]">{m.title}</div>
                    {m.current && <div className="truncate text-muted-foreground">{m.current}</div>}
                  </div>
                  <div className="shrink-0 tabular-nums text-muted-foreground">
                    {Math.round(m.percent)}%{m.state ? ` · ${m.state}` : ""}
                  </div>
                </div>
              ))
            )}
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

function StatusEngineSettings() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const engine = snap.engine;
  return (
    <div
      data-status-engine
      data-status-engine-connected={engine.connected ? "true" : "false"}
      className="space-y-1 rounded-md border border-border bg-secondary/40 px-2.5 py-2 text-xs"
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
  );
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
  // a dead strip/settings sync when the proxy health route does not answer.
  if (!(await proxyHealth("status"))) return;

  ctx.register({
    kind: "contribute",
    id: "status.strip",
    collection: "slot:composer.above",
    item: {
      render: ({ sessionID }: { sessionID?: string | null }) => <StatusStrip sessionID={sessionID} />,
    },
  });
  ctx.register({
    kind: "contribute",
    id: "status",
    collection: "settings",
    item: {
      title: "Status agent tool",
      description: "Whether the status_update tool is connected, and how to add it",
      render: () => <StatusEngineSettings />,
    },
  });

  const sync = (): void => {
    const values = ctx.settings.get();
    const enabled = values.enabled !== false;
    const intervalMinutes =
      typeof values.intervalMinutes === "number" && Number.isFinite(values.intervalMinutes)
        ? values.intervalMinutes
        : 5;
    void postJSON("/api/webui/ext/status/config", { enabled, intervalMinutes });
  };
  sync();
  const unsub = ctx.settings.subscribe(sync);
  ctx.onDispose(unsub);

  void refreshStatuses();
  ctx.poll({
    name: "statuses",
    minInterval: 800,
    intervals: { live: 1000, idle: 2000, hidden: 5000 },
    whenHidden: true,
    run: refreshStatuses,
  });
  ctx.onDispose(() => {
    lastRaw = "";
    setSnapshot({ statuses: [], engine: { connected: false, lastCallAt: null } });
  });
}
