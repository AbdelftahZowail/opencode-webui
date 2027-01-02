import { useMemo } from "react";
import { prefetchSession, selectSession, sessionHref, useSessionPinRefs, useStore } from "../../store";
import type { SessionInfo } from "../../api/types";
import { useSessionUnseen } from "../../lib/sessionActivity";
import { useSidebarPrefs } from "./sidebarPrefs";
import { isSessionSettled, isSessionSnoozed, useSessionFlags } from "./sessionFlags";
import { useStableActiveOrder } from "./sidebarModel";

function RailSessionLink({
  session,
  selected,
  onSelect,
}: {
  session: SessionInfo;
  selected: boolean;
  onSelect: () => void;
}) {
  const live = useStore((s) => !!s.running[session.id] || !!s.queued[session.id] || s.activeIDs.includes(session.id));
  const unseen = useSessionUnseen(session.id, session.time.updated) && !selected && !live;
  const title = session.title ?? "Untitled session";
  return (
    <a
      href={sessionHref(session.id)}
      data-oc-collapsed-session={session.id}
      title={unseen ? `${title} — unread output` : title}
      aria-label={unseen ? `${title} (unread output)` : title}
      aria-current={selected ? "page" : undefined}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onSelect();
      }}
      onMouseEnter={() => prefetchSession(session.id)}
      onFocus={() => prefetchSession(session.id)}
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
      {live && <span className="absolute right-0.5 bottom-0.5 size-1.5 rounded-full bg-[var(--surface-success-strong)]" />}
    </a>
  );
}

export function CollapsedActiveRail() {
  const sessions = useStore((s) => s.sessions);
  const current = useStore((s) => s.currentSessionID);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const activeIDs = useStore((s) => s.activeIDs);
  const permissions = useStore((s) => s.permissions);
  const questions = useStore((s) => s.questions);
  const forms = useStore((s) => s.forms);
  const pins = useSessionPinRefs();
  const pinnedIDs = useMemo(() => new Set(pins.map((p) => p.sessionID)), [pins]);
  const flags = useSessionFlags();
  const prefs = useSidebarPrefs();
  const orderKeys = useStableActiveOrder(sessions, running, queued);

  const pendingIDs = useMemo(
    () =>
      new Set([
        ...permissions.map((p) => p.sessionID),
        ...questions.map((q) => q.sessionID),
        ...forms.map((f) => f.sessionID),
      ]),
    [permissions, questions, forms],
  );

  const active = useMemo(() => {
    const isLive = (id: string) => !!running[id] || !!queued[id] || activeIDs.includes(id);
    const childrenByParent = new Map<string, SessionInfo[]>();
    for (const s of sessions) {
      if (!s.parentID) continue;
      const list = childrenByParent.get(s.parentID) ?? [];
      list.push(s);
      childrenByParent.set(s.parentID, list);
    }
    const out: SessionInfo[] = [];
    for (const session of sessions) {
      if (session.parentID || pinnedIDs.has(session.id)) continue;
      const children = childrenByParent.get(session.id) ?? [];
      const blocked =
        isLive(session.id) ||
        pendingIDs.has(session.id) ||
        children.some((c) => isLive(c.id) || pendingIDs.has(c.id));
      if (isSessionSnoozed(flags[session.id], { blocked: pendingIDs.has(session.id) })) {
        continue;
      }
      if (
        isSessionSettled(session, flags[session.id], {
          autoSettleDays: prefs.autoSettleDays,
          blocked,
        })
      ) {
        continue;
      }
      out.push(session);
    }
    out.sort(
      (a, b) =>
        (orderKeys.get(b.id) ?? b.time.updated) - (orderKeys.get(a.id) ?? a.time.updated) ||
        b.time.created - a.time.created ||
        a.id.localeCompare(b.id),
    );
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isLive closes over slices above
  }, [sessions, pinnedIDs, pendingIDs, flags, prefs.autoSettleDays, orderKeys, running, queued, activeIDs]);

  return (
    <div data-oc-collapsed-rail className="flex w-full min-w-0 flex-col items-center gap-1.5 p-2">
      {active.map((session) => (
        <RailSessionLink
          key={session.id}
          session={session}
          selected={session.id === current}
          onSelect={() => void selectSession(session.id)}
        />
      ))}
    </div>
  );
}
