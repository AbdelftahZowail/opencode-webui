import { useEffect, useMemo, useState } from "react";
import { ChevronDown, FolderTree, Plus } from "lucide-react";
import {
  DRAFT_SESSION_ID,
  prefetchSession,
  selectSession,
  sessionHref,
  setPendingWorkspace,
  startDraftSession,
  toggleSessionPin,
  unpinSession,
  useSessionPinRefs,
  useStore,
} from "../../store";
import type { SessionInfo } from "../../api/types";
import { findHome, sameDirectory, workspaceName } from "../../lib/workspaces";
import { isSessionUnseen, useActivityVersion, useSessionUnseen } from "../../lib/sessionActivity";
import { Target } from "../../extensions/registry";
import { folderLabel } from "./sidebarModel";
import { isSessionSnoozed, useSessionFlags } from "./sessionFlags";
import { registerPoller } from "../../lib/scheduler";
import { machineOfSession, newSessionMachine, setNewSessionMachine, useMachines } from "../../lib/machines";
import { effectiveMachineFilter, useMachineFilter } from "../machines/machineFilter";
import "../machines/MachineBadge";

const SECTION_LIMIT = 3;
const SECTION_STEP = 5;

type SessionGroup = { key: string; name: string; machine: string | null; list: SessionInfo[] };

function useWorkspaceGroups(): SessionGroup[] {
  const sessions = useStore((s) => s.sessions);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const activeIDs = useStore((s) => s.activeIDs);
  const current = useStore((s) => s.currentSessionID);
  const flags = useSessionFlags();
  const activityVersion = useActivityVersion();
  const { self, machines, paired } = useMachines();
  const machineFilter = useMachineFilter();
  const machineIDs = useMemo(
    () => [self?.id, ...machines.map((m) => m.id)].filter((x): x is string => !!x),
    [self?.id, machines],
  );
  const activeMachineFilter = paired ? effectiveMachineFilter(machineFilter, machineIDs) : "all";
  const visibleSessions = useMemo(() => {
    if (!paired || activeMachineFilter === "all") return sessions;
    return sessions.filter(
      (s) =>
        (machineOfSession(s.id) ?? self?.id) === activeMachineFilter,
    );
  }, [sessions, paired, activeMachineFilter, self?.id]);
  const home = useMemo(() => findHome(visibleSessions.map((s) => s.location?.directory)), [visibleSessions]);

  return useMemo(() => {
    const buckets = new Map<string, typeof sessions>();
    const machineOf = (s: SessionInfo) => machineOfSession(s.id) ?? null;
    const now = Date.now();
    for (const s of visibleSessions) {
      if (s.parentID) continue;
      if (isSessionSnoozed(flags[s.id], { blocked: false, now })) continue;
      const key = `${machineOf(s) ?? ""}\u0000${workspaceName(s.location?.directory, home)}`;
      const list = buckets.get(key) ?? [];
      list.push(s);
      buckets.set(key, list);
    }
    const isLive = (id: string) => !!running[id] || !!queued[id];
    const isRunningId = (id: string) => !!(running[id] || activeIDs.includes(id));
    const rank = (s: SessionInfo) => {
      if (isLive(s.id)) return 0;
      if (s.id === current) return 1;
      if (isSessionUnseen(s.id, s.time.updated)) return 2;
      return 3;
    };
    const sorted = [...buckets.entries()].map(([key, list]) => {
      const sep = key.indexOf("\u0000");
      const machine = key.slice(0, sep) || null;
      const name = key.slice(sep + 1);
      return {
      key,
      name,
      machine,
      list: [...list].sort((a, b) => {
        const ar = rank(a);
        const br = rank(b);
        if (ar !== br) return ar - br;
        if (ar === 0) return b.time.created - a.time.created || a.id.localeCompare(b.id);
        return b.time.updated - a.time.updated;
      }),
      };
    });
    sorted.sort((a, b) => {
      const ar = a.list.some((s) => isRunningId(s.id));
      const br = b.list.some((s) => isRunningId(s.id));
      if (ar !== br) return Number(br) - Number(ar);
      return 0;
    });
    return sorted;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isLive closes over slices above
  }, [visibleSessions, home, running, queued, activeIDs, current, activityVersion, flags]);
}

export function WorkspaceSessions() {
  const current = useStore((s) => s.currentSessionID);
  const pending = useStore((s) => s.pendingWorkspace);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const pins = useSessionPinRefs();
  const sessions = useStore((s) => s.sessions);
  const flags = useSessionFlags();
  const [now, setNow] = useState(() => Date.now());
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  useEffect(
    () =>
      registerPoller({
        name: "workspace-snooze-clock",
        minInterval: 15_000,
        run: () => setNow(Date.now()),
      }),
    [],
  );
  const snoozed = useMemo(
    () =>
      sessions
        .filter((s) => !s.parentID && isSessionSnoozed(flags[s.id], { blocked: false, now }))
        .sort(
          (a, b) =>
            (flags[a.id]?.snoozedUntil ?? 0) - (flags[b.id]?.snoozedUntil ?? 0) ||
            b.time.updated - a.time.updated ||
            a.id.localeCompare(b.id),
        ),
    [sessions, flags, now],
  );
  const [extraShown, setExtraShown] = useState<Record<string, number>>({});
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const groups = useWorkspaceGroups();
  const isLive = (id: string) => !!running[id] || !!queued[id];

  const toggleWorkspace = (name: string) => {
    const nextCollapsed = !collapsedWorkspaces[name];
    setCollapsedWorkspaces((prev) => ({ ...prev, [name]: nextCollapsed }));
    if (nextCollapsed) setExtraShown((prev) => ({ ...prev, [name]: 0 }));
  };

  const selectPendingWorkspace = (directory: string | undefined, machine: string | null) => {
    const dir = directory ?? null;
    setNewSessionMachine(machine);
    setPendingWorkspace(dir);
    if (current === DRAFT_SESSION_ID) startDraftSession(dir);
  };

  return (
    <div className="w-full min-w-0 max-w-full">
      {groups.length === 0 && (
        <p className="px-2.5 py-4 text-xs text-[var(--text-weak)]">No sessions yet.</p>
      )}
      {groups.map((group) => {
        const isCollapsed = !!collapsedWorkspaces[group.key];
        const extra = extraShown[group.key] ?? 0;
        const prefixCount = isCollapsed ? 0 : Math.min(group.list.length, SECTION_LIMIT + extra);
        const prefixRows = isCollapsed ? [] : group.list.slice(0, prefixCount);
        const keptRows = isCollapsed
          ? []
          : group.list
              .slice(prefixCount)
              .filter((s) => isLive(s.id) || s.id === current || isSessionUnseen(s.id, s.time.updated));
        const moreCount = group.list.length - prefixRows.length - keptRows.length;
        const renderRow = (s: SessionInfo) => {
          const pinned = pins.some((p) => p.sessionID === s.id);
          const quickSlot = pins.find((p) => p.sessionID === s.id)?.slot;
          return (
            <div key={s.id} className="mb-0.5">
              <Target
                id="sidebar.sessionRow"
                sessionID={s.id}
                title={s.title ?? "Untitled session"}
                updated={s.time.updated}
                selected={s.id === current}
                quickSlot={quickSlot}
                pinned={pinned}
                onTogglePin={() => (pinned ? unpinSession(s.id) : toggleSessionPin(s.id))}
                onSelect={() => void selectSession(s.id)}
                folder={folderLabel(s) ?? ""}
                machine={(s as SessionInfo & { machine?: string }).machine}
              />
            </div>
          );
        };
        const directory = group.list.find((s) => s.location?.directory)?.location?.directory ?? null;
        const pendingMachine = current === DRAFT_SESSION_ID ? newSessionMachine() : machineOfSession(current);
        const isPending = !!pending && !!directory && sameDirectory(pending, directory) && pendingMachine === group.machine;
        return (
          <section key={group.key} data-oc-workspace={group.name} data-oc-workspace-machine={group.machine ?? undefined} className="mb-4 w-full min-w-0 max-w-full last:mb-1">
            <div
              onClick={() => (isPending ? toggleWorkspace(group.key) : selectPendingWorkspace(directory ?? undefined, group.machine))}
              aria-pressed={isPending}
              title={isPending ? "Collapse / expand workspace" : "New session here"}
              className={`mb-1 flex min-w-0 cursor-pointer select-none items-center gap-2 border-b px-2 py-1.5 text-[11px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 ${
                isPending ? "ring-1 ring-inset ring-[var(--border-selected)] bg-[var(--surface-raised-base)]" : ""
              } ${isPending ? "" : "border-[var(--border-weak-base)]"}`}
            >
              <span className="min-w-0 truncate text-[var(--text-base)]">
                {group.name}
              </span>
              <button
                type="button"
                aria-expanded={!isCollapsed}
                aria-label={isCollapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleWorkspace(group.key);
                }}
                title={isCollapsed ? "Expand workspace" : "Collapse workspace"}
                className="ml-auto inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm p-0.5 outline-none hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10 max-md:p-0"
              >
                <ChevronDown
                  className={`size-3 shrink-0 text-[var(--text-base)] transition-transform ${
                    isCollapsed ? "-rotate-90" : ""
                  }`}
                />
              </button>
              {isPending && (
                <span
                  className="shrink-0 cursor-pointer text-[var(--text-base)] hover:text-foreground"
                  title="New session here"
                  onClick={(event) => {
                    event.stopPropagation();
                    setNewSessionMachine(group.machine);
                    startDraftSession(directory);
                  }}
                >
                  <Plus className="size-3.5" />
                </span>
              )}
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-base)]">{group.list.length}</span>
            </div>
            {prefixRows.map(renderRow)}
            {keptRows.map(renderRow)}
            {!isCollapsed && moreCount > 0 && (
              <button
                type="button"
                onClick={() =>
                  setExtraShown((prev) => ({
                    ...prev,
                    [group.key]: (prev[group.key] ?? 0) + SECTION_STEP,
                  }))
                }
                className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
              >
                Show {Math.min(SECTION_STEP, moreCount)} more…
              </button>
            )}
            {!isCollapsed && extra > 0 && (
              <button
                type="button"
                onClick={() => setExtraShown((prev) => ({ ...prev, [group.name]: 0 }))}
                className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
              >
                Show less
              </button>
            )}
          </section>
        );
      })}
      {snoozed.length > 0 && (
        <section data-oc-section-snoozed>
          <button
            type="button"
            data-oc-snoozed-toggle
            aria-expanded={snoozedOpen}
            onClick={() => setSnoozedOpen((v) => !v)}
            className="mb-1 flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
          >
            <span>Snoozed</span>
            <span data-oc-snoozed-count className="font-mono text-[10px]">
              {snoozed.length}
            </span>
            <ChevronDown className={`ml-auto size-3 ${snoozedOpen ? "" : "-rotate-90"}`} />
          </button>
          {snoozedOpen && (
            <div data-oc-snoozed-list>
              {snoozed.map((s) => (
                <div key={s.id} className="mb-0.5">
                  <Target
                    id="sidebar.sessionRow"
                    sessionID={s.id}
                    title={s.title ?? "Untitled session"}
                    updated={s.time.updated}
                    selected={s.id === current}
                    snoozed={true}
                    snoozedUntil={flags[s.id]?.snoozedUntil}
                    onSelect={() => void selectSession(s.id)}
                    folder={folderLabel(s) ?? ""}
                    machine={(s as SessionInfo & { machine?: string }).machine}
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function CollapsedSessionLink({
  id,
  title,
  updated,
  selected,
  active,
  onSelect,
}: {
  id: string;
  title: string;
  updated: number;
  selected: boolean;
  active: boolean;
  onSelect: () => void;
}) {
  const live = useStore((s) => !!s.running[id] || !!s.queued[id]);
  const unseen = useSessionUnseen(id, updated) && !selected && !live;
  return (
    <a
      href={sessionHref(id)}
      title={unseen ? `${title} — unread output` : title}
      aria-label={unseen ? `${title} (unread output)` : title}
      aria-current={selected ? "page" : undefined}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onSelect();
      }}
      onMouseEnter={() => prefetchSession(id)}
      onFocus={() => prefetchSession(id)}
      className={`relative inline-flex size-8 items-center justify-center rounded-md text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10 ${
        selected
          ? "bg-[var(--surface-raised-base)] text-foreground"
          : "text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
      }`}
    >
      {(title.trim()[0] ?? "S").toUpperCase()}
      {unseen && (
        <span
          data-oc-session-unseen="true"
          className="session-unseen absolute -top-0.5 -right-0.5 size-2 rounded-full bg-[var(--surface-warning-strong)] ring-2 ring-[var(--surface-base)]"
        />
      )}
      {active && <span className="absolute right-0.5 bottom-0.5 size-1.5 rounded-full bg-[var(--surface-success-strong)]" />}
    </a>
  );
}

export function CollapsedWorkspaceRail({ onExpand }: { onExpand: () => void }) {
  const current = useStore((s) => s.currentSessionID);
  const activeIDs = useStore((s) => s.activeIDs);
  const groups = useWorkspaceGroups();
  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-3 p-2">
      {groups.map((group) => (
        <section
          key={group.name}
          className="flex w-full flex-col items-center gap-1.5 border-b border-[var(--border-weak-base)] pb-3 last:border-b-0"
        >
          <button
            type="button"
            onClick={onExpand}
            title={`${group.name} (${group.list.length} sessions)`}
            className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-[var(--text-base)] outline-none hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10"
          >
            <FolderTree className="size-4" />
          </button>
          {group.list.slice(0, SECTION_LIMIT).map((session) => (
            <CollapsedSessionLink
              key={session.id}
              id={session.id}
              title={session.title ?? "Untitled session"}
              updated={session.time.updated}
              selected={session.id === current}
              active={activeIDs.includes(session.id)}
              onSelect={() => void selectSession(session.id)}
            />
          ))}
          {group.list.length > SECTION_LIMIT && (
            <button
              type="button"
              onClick={onExpand}
              title={`Open workspace to see ${group.list.length - SECTION_LIMIT} more sessions`}
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-[10px] text-[var(--text-base)] outline-none hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10"
            >
              +{group.list.length - SECTION_LIMIT}
            </button>
          )}
        </section>
      ))}
    </div>
  );
}


