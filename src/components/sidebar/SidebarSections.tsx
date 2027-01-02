import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { selectSession, toggleSessionPin, useSessionPinRefs, useStore } from "../../store";
import type { SessionInfo } from "../../api/types";
import { Target } from "../../extensions/registry";
import { useSidebarPrefs } from "./sidebarPrefs";
import { isSessionSettled, isSessionSnoozed, useSessionFlags } from "./sessionFlags";
import { toggleSessionSettled } from "./sidebarActions";
import { registerPoller } from "../../lib/scheduler";
import { folderLabel, useStableActiveOrder } from "./sidebarModel";
import { machineOfSession, useMachines } from "../../lib/machines";
import { effectiveMachineFilter, useMachineFilter } from "../machines/machineFilter";

export function SidebarSections() {
  const sessions = useStore((s) => s.sessions);
  const current = useStore((s) => s.currentSessionID);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const activeIDs = useStore((s) => s.activeIDs);
  const permissions = useStore((s) => s.permissions);
  const questions = useStore((s) => s.questions);
  const forms = useStore((s) => s.forms);
  const pins = useSessionPinRefs();
  const flags = useSessionFlags();
  const prefs = useSidebarPrefs();
  const { self, machines, paired } = useMachines();
  const machineFilter = useMachineFilter();
  const machineIDs = useMemo(
    () => [self?.id, ...machines.map((m) => m.id)].filter((x): x is string => !!x),
    [self?.id, machines],
  );
  const activeMachineFilter = paired ? effectiveMachineFilter(machineFilter, machineIDs) : "all";
  const machineOf = (s: SessionInfo) => machineOfSession(s.id) ?? self?.id;
  const visibleSessions = useMemo(() => {
    if (!paired || activeMachineFilter === "all") return sessions;
    return sessions.filter((s) => machineOf(s) === activeMachineFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- machineOf closes over self.id
  }, [sessions, paired, activeMachineFilter, self?.id]);
  const orderKeys = useStableActiveOrder(visibleSessions, running, queued);
  const [settledOpen, setSettledOpen] = useState(false);
  const [settledLimit, setSettledLimit] = useState(20);
  const [snoozedOpen, setSnoozedOpen] = useState(false);
  const [expandedFinished, setExpandedFinished] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  useEffect(
    () =>
      registerPoller({
        name: "sidebar-snooze-clock",
        minInterval: 15_000,
        run: () => setNow(Date.now()),
      }),
    [],
  );

  const pinnedIDs = useMemo(() => new Set(pins.map((p) => p.sessionID)), [pins]);
  const pendingIDs = useMemo(
    () =>
      new Set([
        ...permissions.map((p) => p.sessionID),
        ...questions.map((q) => q.sessionID),
        ...forms.map((f) => f.sessionID),
      ]),
    [permissions, questions, forms],
  );

  const isLive = (id: string) => !!running[id] || !!queued[id] || activeIDs.includes(id);
  const childByParent = useMemo(() => {
    const map = new Map<string, SessionInfo[]>();
    for (const s of visibleSessions) {
      if (!s.parentID) continue;
      const list = map.get(s.parentID) ?? [];
      list.push(s);
      map.set(s.parentID, list);
    }
    // Already in creation order from the session list, but keep the one
    // ordering rule explicit.
    for (const list of map.values()) list.sort((a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id));
    return map;
  }, [visibleSessions]);

  const { active, settled, snoozed } = useMemo(() => {
    const activeList: SessionInfo[] = [];
    const settledList: SessionInfo[] = [];
    const snoozedList: SessionInfo[] = [];
    for (const session of visibleSessions) {
      if (session.parentID) continue;
      const children = childByParent.get(session.id) ?? [];
      const pendingBlocked = pendingIDs.has(session.id) || children.some((c) => pendingIDs.has(c.id));
      if (isSessionSnoozed(flags[session.id], { now, blocked: pendingBlocked })) {
        snoozedList.push(session);
        continue;
      }
      if (pinnedIDs.has(session.id)) continue;
      const blocked =
        isLive(session.id) ||
        pendingIDs.has(session.id) ||
        children.some((c) => isLive(c.id) || pendingIDs.has(c.id));
      const isSettled = isSessionSettled(session, flags[session.id], {
        autoSettleDays: prefs.autoSettleDays,
        blocked,
      });
      if (isSettled) settledList.push(session);
      else activeList.push(session);
    }
    activeList.sort(
      (a, b) =>
        (orderKeys.get(b.id) ?? b.time.updated) - (orderKeys.get(a.id) ?? a.time.updated) ||
        b.time.created - a.time.created ||
        a.id.localeCompare(b.id),
    );
    settledList.sort((a, b) => b.time.updated - a.time.updated || a.id.localeCompare(b.id));
    snoozedList.sort(
      (a, b) =>
        (flags[a.id]?.snoozedUntil ?? 0) - (flags[b.id]?.snoozedUntil ?? 0) ||
        b.time.updated - a.time.updated ||
        a.id.localeCompare(b.id),
    );
    return { active: activeList, settled: settledList, snoozed: snoozedList };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isLive closes over slices above
  }, [visibleSessions, pinnedIDs, childByParent, pendingIDs, flags, prefs.autoSettleDays, orderKeys, running, queued, activeIDs, now]);

  const communication = (s: SessionInfo, opts: { settled: boolean; depth: number; snoozed?: boolean }) => {
    const pin = pins.find((p) => p.sessionID === s.id);
    const title = s.title ?? "Untitled session";
    const machine = (s as SessionInfo & { machine?: string }).machine;
    return (
      <div key={s.id}>
        <Target
          id="sidebar.sessionRow"
          sessionID={s.id}
          title={title}
          updated={s.time.updated}
          selected={s.id === current}
          quickSlot={pin?.slot}
          pinned={!!pin}
          onTogglePin={opts.depth === 0 ? () => toggleSessionPin(s.id) : undefined}
          onSelect={() => void selectSession(s.id)}
          folder={folderLabel(s)}
          settled={opts.settled}
          snoozed={opts.snoozed === true}
          snoozedUntil={flags[s.id]?.snoozedUntil}
          onToggleSettle={
            opts.depth === 0 ? () => toggleSessionSettled(s.id, title, opts.settled) : undefined
          }
          machine={machine}
          depth={opts.depth}
        />
      </div>
    );
  };

  const renderWithSubagents = (s: SessionInfo, settled: boolean, snoozed = false) => {
    const children = childByParent.get(s.id) ?? [];
    const liveChildren = children.filter((c) => isLive(c.id) || pendingIDs.has(c.id));
    const finishedChildren = children.filter((c) => !liveChildren.includes(c));
    const finishedExpanded = expandedFinished.has(s.id);
    const toggleFinished = () =>
      setExpandedFinished((prev) => {
        const next = new Set(prev);
        if (next.has(s.id)) next.delete(s.id);
        else next.add(s.id);
        return next;
      });
    return (
      <div key={s.id} data-oc-session-group={s.id}>
        {communication(s, { settled, snoozed, depth: 0 })}
        {liveChildren.map((child) => (
          <div key={child.id} data-oc-subagent-running={child.id}>
            {communication(child, { settled: false, depth: 1 })}
          </div>
        ))}
        {finishedChildren.length > 0 && (
          <div className="pl-4">
            <button
              type="button"
              data-oc-subagents-finished
              data-oc-subagents-count={finishedChildren.length}
              aria-expanded={finishedExpanded}
              onClick={toggleFinished}
              className="flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
            >
              {finishedExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              {finishedChildren.length} finished
            </button>
            {finishedExpanded &&
              finishedChildren.map((child) => (
                <div key={child.id} data-oc-subagent-finished={child.id}>
                  {communication(child, { settled: false, depth: 1 })}
                </div>
              ))}
          </div>
        )}
      </div>
    );
  };

  useEffect(() => {
    if (settled.length > 0) return;
    setSettledOpen(false);
    setSettledLimit(20);
  }, [settled.length]);

  useEffect(() => {
    if (snoozed.length > 0) return;
    setSnoozedOpen(false);
  }, [snoozed.length]);

  const shownSettled = settled.slice(0, settledLimit);
  const shownSnoozed = snoozed.slice(0, settledLimit);

  return (
    <div data-oc-sidebar-sections className="flex flex-col gap-4">
      <section data-oc-section-active>
        <div className="mb-1 flex items-center gap-2 px-2 py-1 text-[11px] font-medium text-[var(--text-base)]">
          <span>Active</span>
          <span data-oc-active-count className="font-mono text-[10px]">
            {active.length}
          </span>
        </div>
        {active.length === 0 ? (
          <p className="px-2.5 py-1 text-xs text-[var(--text-base)]">No active sessions.</p>
        ) : (
          active.map((session) => renderWithSubagents(session, false))
        )}
      </section>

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
            {snoozedOpen ? (
              <ChevronDown className="ml-auto size-3" />
            ) : (
              <ChevronRight className="ml-auto size-3" />
            )}
          </button>
          {snoozedOpen && (
            <div data-oc-snoozed-list>
              {shownSnoozed.map((session) => renderWithSubagents(session, false, true))}
              {snoozed.length > settledLimit && (
                <button
                  type="button"
                  data-oc-snoozed-more
                  onClick={() => setSettledLimit((n) => n + 20)}
                  className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
                >
                  Show more
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {settled.length > 0 && (
        <section data-oc-section-settled>
          <button
            type="button"
            data-oc-settled-toggle
            aria-expanded={settledOpen}
            onClick={() => setSettledOpen((v) => !v)}
            className="mb-1 flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] font-medium text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
          >
            <span>Settled</span>
            <span data-oc-settled-count className="font-mono text-[10px]">
              {settled.length}
            </span>
            {settledOpen ? (
              <ChevronDown className="ml-auto size-3" />
            ) : (
              <ChevronRight className="ml-auto size-3" />
            )}
          </button>
          {settledOpen && (
            <div data-oc-settled-list>
              {shownSettled.map((session) => renderWithSubagents(session, true))}
              {settled.length > settledLimit && (
                <button
                  type="button"
                  data-oc-settled-more
                  onClick={() => setSettledLimit((n) => n + 20)}
                  className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
                >
                  Show more
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
