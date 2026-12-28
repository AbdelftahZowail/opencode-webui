import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import {
  BarChart3,
  Bug,
  ChevronDown,
  FolderTree,
  Library,
  List,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  QrCode,
  Search,
  Settings as SettingsIcon,
  X,
} from "lucide-react";
import {
  DRAFT_SESSION_ID,
  closeMobileSidebar,
  deleteSession,
  isDraftSession,
  loadMoreSessions,
  newSessionHref,
  openDebug,
  openPair,
  openSessionList,
  prefetchSession,
  selectQuickSlot,
  selectSession,
  sessionHref,
  sessionOrSubagentsLive,
  setPendingWorkspace,
  setTabsEnabled,
  startDraftSession,
  toggleSessionPin,
  unpinSession,
  useSessionPinRefs,
  useStore,
} from "../store";
import { registerPoller } from "../lib/scheduler";
import type { SessionInfo } from "../api/types";
import { findHome, sameDirectory, workspaceName } from "../lib/workspaces";
import {
  baselineOpened,
  isSessionUnseen,
  markSessionOpened,
  useActivityVersion,
  useSessionUnseen,
} from "../lib/sessionActivity";
import { OPEN_SEARCH_EVENT } from "../lib/uiEvents";
import { Target, autoRegister, getContributions, subscribeRegistry, type ContextMenuContribution, type PageContribution } from "../extensions/registry";
import { Slot } from "../extensions/slots";
import { timeAgo } from "./ui";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./ui/context-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { FileExplorer } from "./FileExplorer";
import { SessionUnseenBadge } from "./SessionUnseenBadge";
import { SettingsDialog, openSettings } from "./settings/SettingsDialog";

const SECTION_LIMIT = 3;
/** Rows revealed per "Show more" press — a step, not the whole list. */
const SECTION_STEP = 5;
/**
 * Fired after an in-app pushState to an extension page route so App's
 * pathname listener repaints (pushState alone fires no event). Mirrors
 * EXT_NAVIGATE_EVENT in App.tsx.
 */
const EXT_NAVIGATE_EVENT = "webui:navigate";
const SIDEBAR_DEFAULT_WIDTH = 288;
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 480;
const SIDEBAR_COLLAPSED_WIDTH = 56;

// Registry tick for context menus — useSyncExternalStore pattern (no exported version).
// Single registry subscription fans out, so one bump increments exactly once.
let _sidebarExtVersion = 0;
const _sidebarExtListeners = new Set<() => void>();
let _sidebarExtSubscribed = false;
function ensureSidebarExtSubscribed() {
  if (_sidebarExtSubscribed) return;
  _sidebarExtSubscribed = true;
  subscribeRegistry(() => {
    _sidebarExtVersion++;
    for (const cb of _sidebarExtListeners) cb();
  });
}
function subscribeSidebarExt(cb: () => void) {
  ensureSidebarExtSubscribed();
  _sidebarExtListeners.add(cb);
  return () => _sidebarExtListeners.delete(cb);
}
function getSidebarExtSnapshot() {
  return _sidebarExtVersion;
}
function getSidebarExtServerSnapshot() {
  return 0;
}
function useSidebarExtVersion(): number {
  return useSyncExternalStore(subscribeSidebarExt, getSidebarExtSnapshot, getSidebarExtServerSnapshot);
}

function SessionContextMenu({ sessionID, children }: { sessionID: string; children: ReactNode }) {
  const version = useSidebarExtVersion();
  const menus = useMemo(() => getContributions<ContextMenuContribution>("contextMenu.session"), [version]);
  if (menus.length === 0) return <>{children}</>;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-36">
        {menus.map((item) => (
          <ContextMenuItem
            key={item.id}
            onSelect={() => {
              try {
                item.item.run({ sessionID });
              } catch (err) {
                console.error(`[extensions] contextMenu "${item.id}" crashed:`, err);
              }
            }}
          >
            {item.item.label}
          </ContextMenuItem>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const sessionsCursor = useStore((s) => s.sessionsCursor);
  const activeIDs = useStore((s) => s.activeIDs);
  const current = useStore((s) => s.currentSessionID);
  const connected = useStore((s) => s.connected);
  const pending = useStore((s) => s.pendingWorkspace);
  const draftWorkspace = useStore((s) => s.draftWorkspace);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const sidebarRef = useRef<HTMLElement>(null);
  const [extraShown, setExtraShown] = useState<Record<string, number>>({});
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [resizing, setResizing] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const explorerSignal = useStore((s) => s.uiSignals.explorer);
  // Mobile navigation drawer (<md): the aside below is fixed-position and
  // translated off-canvas unless this is true. Desktop ignores it.
  const mobileOpen = useStore((s) => s.mobileSidebarOpen);
  // R3 pins / quick slots: the resolved view model + the tabs-on flag that
  // decides whether pins are the primary switcher.
  const tabsEnabled = useStore((s) => s.tabs.enabled);
  const pins = useSessionPinRefs();

  // Any session change dismisses the drawer (covers selectSession — which
  // also closes it in the store — plus draft sessions and back/forward).
  // The setter no-ops when already closed, so this is safe on every nav.
  useEffect(() => {
    closeMobileSidebar();
  }, [current]);

  // While the drawer is open: Esc closes it (capture beats the site-wide
  // interrupt binding) and the page body stops scrolling behind it.
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMobileSidebar();
      }
    };
    window.addEventListener("keydown", onKey, true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prev;
    };
  }, [mobileOpen]);

  // /diff (and any other surface) can request the file explorer open.
  useEffect(() => {
    if (explorerSignal) setFilesOpen(true);
  }, [explorerSignal]);

  const home = useMemo(() => findHome(sessions.map((s) => s.location?.directory)), [sessions]);

  /**
   * Workspace the New session button targets, mirroring startDraftSession's
   * own preference (pending highlight → open draft → current session's
   * directory, walking one level up for subagents). Encoding it in the href
   * lets a refresh or middle-click reopen the draft on the same workspace.
   */
  const newSessionWorkspace = useMemo(() => {
    if (pending) return pending;
    if (draftWorkspace) return draftWorkspace;
    if (!current || isDraftSession(current)) return null;
    const s = sessions.find((x) => x.id === current);
    if (s?.location?.directory) return s.location.directory;
    if (s?.parentID) return sessions.find((x) => x.id === s.parentID)?.location?.directory ?? null;
    return null;
  }, [pending, draftWorkspace, sessions, current]);

  /** Running or queued both read as live here — visibility and markers. */
  const isLive = (id: string) => !!running[id] || !!queued[id];

  // Cross-tab read state. One subscription here drives grouping and sorting;
  // each row subscribes for its own badge. Both derive from the same module
  // state, so a session opened in another tab re-sorts and clears in this one
  // on the same tick — no refresh, no polling.
  const activityVersion = useActivityVersion();

  /**
   * Viewing IS reading. Stamp the focused session the moment it gains focus
   * AND the moment a run we were watching goes idle, so a run watched start to
   * finish never badges afterwards. The idle check is what keeps a session
   * that is still producing from being marked read mid-flight.
   */
  useEffect(() => {
    if (!current || isDraftSession(current)) return;
    if (!isLive(current)) markSessionOpened(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, running, queued]);

  /**
   * First-run baseline: adopt the list we are seeing as already read, so
   * upgrading doesn't mark every existing session unread. A LAYOUT effect so
   * it lands before the first paint of a populated list — with a plain effect
   * the sidebar would flash a wall of "new" badges for one frame.
   */
  useLayoutEffect(() => {
    if (sessions.length === 0) return;
    baselineOpened(sessions.map((s) => s.id));
  }, [sessions]);

  // Pending-workspace highlight yields to any click outside the sidebar.
  useEffect(() => {
    if (!pending) return;
    const onDocMouseDown = (event: globalThis.MouseEvent) => {
      if (sidebarRef.current && !sidebarRef.current.contains(event.target as Node)) {
        setPendingWorkspace(null);
      }
    };
    document.addEventListener("mousedown", onDocMouseDown, true);
    return () => document.removeEventListener("mousedown", onDocMouseDown, true);
  }, [pending]);

  const groups = useMemo(() => {
    const buckets = new Map<string, typeof sessions>();
    for (const s of sessions) {
      // Subagent (child) sessions are managed inside their parent session,
      // never listed or counted as top-level workspace entries.
      if (s.parentID) continue;
      const key = workspaceName(s.location?.directory, home);
      const list = buckets.get(key) ?? [];
      list.push(s);
      buckets.set(key, list);
    }
    const isRunningId = (id: string) => !!(running[id] || activeIDs.includes(id));
    /**
     * Row rank inside a workspace group. Unread sessions are HOISTED to the
     * top of their group (just under anything live) instead of being rendered
     * wherever their `time.updated` happened to land. That is the fix for the
     * badge appearing "outside" a workspace: the old code kept unopened rows
     * pinned by rendering them AFTER the "Show more" divider, so a badged row
     * floated at the bottom of the block, detached from the sessions above it.
     * Hoisting also means the newest-N slice always contains them, so the row
     * never needs the escape hatch at all.
     */
    const rank = (s: SessionInfo) => {
      if (isLive(s.id)) return 0;
      if (s.id === current) return 1;
      if (isSessionUnseen(s.id, s.time.updated)) return 2;
      return 3;
    };
    const sorted = [...buckets.entries()].map(([name, list]) => ({
      name,
      list: [...list].sort((a, b) => {
        const ar = rank(a);
        const br = rank(b);
        if (ar !== br) return ar - br;
        // Live rows sort by creation time so streaming updates never shuffle them.
        if (ar === 0) return b.time.created - a.time.created || a.id.localeCompare(b.id);
        return b.time.updated - a.time.updated;
      }),
    }));
    // Running workspaces bubble above idle ones, preserving insertion order within each partition.
    sorted.sort((a, b) => {
      const ar = buckets.get(a.name)?.some((s) => isRunningId(s.id)) ?? false;
      const br = buckets.get(b.name)?.some((s) => isRunningId(s.id)) ?? false;
      if (ar !== br) return Number(br) - Number(ar);
      return 0;
    });
    return sorted;
  }, [sessions, home, running, queued, activeIDs, current, activityVersion]);

  const hasMore = sessionsCursor != null;
  /**
   * Bottom-of-list sentinel for the next page. Scrolling it into view (with a
   * generous margin) loads more sessions without a click, so "Load more
   * sessions" is a keyboard/screen-reader fallback rather than the only way.
   * The guard stops a second page being requested mid-flight.
   */
  const loadMoreSentinel = useRef<HTMLDivElement | null>(null);
  const loadingMore = useRef(false);

  useEffect(() => {
    if (!hasMore) return;
    const sentinel = loadMoreSentinel.current;
    if (!sentinel) return;
    // Root at the sidebar's scroll viewport (Radix ScrollArea), so visibility
    // is measured against the list's own scroll box, not the window.
    const root = sentinel.closest('[data-slot="scroll-area-viewport"]');
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (loadingMore.current) return;
        loadingMore.current = true;
        void loadMoreSessions().finally(() => {
          loadingMore.current = false;
        });
      },
      root ? { root, rootMargin: "240px 0px" } : { rootMargin: "240px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
    // Re-observe after every page (`sessions.length`): a fresh observer reports
    // the sentinel's CURRENT intersection, so a short list keeps filling until
    // it falls out of view or the cursor runs dry. `sidebarCollapsed`: the whole
    // ScrollArea (and the sentinel) unmounts when the rail collapses and remounts
    // on expand, so the observer must be re-attached to the new node.
  }, [hasMore, sessions.length, sidebarCollapsed]);

  const toggleWorkspace = (name: string) => {
    const nextCollapsed = !collapsedWorkspaces[name];
    setCollapsedWorkspaces((prev) => ({ ...prev, [name]: nextCollapsed }));
    if (nextCollapsed) setExtraShown((prev) => ({ ...prev, [name]: 0 }));
  };

  /**
   * Workspace header click: mark this workspace as the next new session's
   * target (highlight). With a draft already open, also retarget it so its
   * composer subtitle follows the highlight immediately.
   */
  const selectPendingWorkspace = (directory: string | undefined) => {
    const dir = directory ?? null;
    setPendingWorkspace(dir);
    if (current === DRAFT_SESSION_ID) startDraftSession(dir);
  };

  /** Reveal one more step of rows (never the whole list at once). */
  const showMoreRows = (name: string) =>
    setExtraShown((prev) => ({ ...prev, [name]: (prev[name] ?? 0) + SECTION_STEP }));
  /** Collapse back to the default slice. */
  const showFewerRows = (name: string) => setExtraShown((prev) => ({ ...prev, [name]: 0 }));

  const resizeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizing(true);
  };

  const resize = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setSidebarWidth(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, event.clientX)));
  };

  const resizeEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setResizing(false);
  };

  const toggleSidebar = () => setSidebarCollapsed((prev) => !prev);

  /** Open the global search overlay — owned by App, not this subtree. */
  const openSearch = () => window.dispatchEvent(new Event(OPEN_SEARCH_EVENT));

  return (
    <>
      {/* Mobile drawer backdrop — desktop never renders it. */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 md:hidden"
          onClick={closeMobileSidebar}
          aria-hidden
        />
      )}
    <aside
      ref={sidebarRef}
      data-oc-sidebar
      className={`fixed inset-y-0 left-0 z-50 flex min-w-0 shrink-0 flex-col overflow-hidden border-r border-border bg-background transition-transform duration-200 md:static md:z-auto md:translate-x-0 ${mobileOpen ? "translate-x-0" : "-translate-x-full"} ${resizing ? "select-none" : ""}`}
      style={{ width: sidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : sidebarWidth, maxWidth: "85vw" }}
    >
      <div
        className={`border-b border-border ${
          sidebarCollapsed ? "flex flex-col items-center gap-2 px-2 py-2.5" : "flex items-center justify-between gap-2 px-3 py-2.5"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`size-1.5 shrink-0 rounded-full ${
              connected ? "bg-[var(--surface-success-strong)]" : "bg-[var(--surface-warning-strong)]"
            }`}
          />
          {sidebarCollapsed ? (
            <span className="font-mono text-xs font-semibold text-foreground" title="OpenCode">OC</span>
          ) : (
            <span className="truncate text-sm font-semibold text-foreground">OpenCode</span>
          )}
        </div>
        {sidebarCollapsed ? (
          <>
            <NewSessionLink collapsed workspace={newSessionWorkspace} />
            <Button variant="ghost" size="icon" onClick={openSearch} title="Search sessions (Ctrl/Cmd+F)">
              <Search />
            </Button>
            <Button variant="ghost" size="icon" onClick={openSessionList} title="Session list">
              <List />
            </Button>
            <Button variant="ghost" size="icon" onClick={toggleSidebar} title="Expand sidebar">
              <PanelLeftOpen />
            </Button>
            <Slot id="sidebar.header.actions" sessionID={current} />
          </>
        ) : (
          <div className="flex min-w-0 items-center gap-1">
            <Button variant="ghost" size="icon" onClick={openSearch} title="Search sessions (Ctrl/Cmd+F)">
              <Search />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={openSessionList}
              title="Session list — search, pin and switch"
            >
              <List />
            </Button>
            <Button variant="ghost" size="icon" onClick={toggleSidebar} title="Collapse sidebar">
              <PanelLeftClose />
            </Button>
            <NewSessionLink workspace={newSessionWorkspace} />
            <Slot id="sidebar.header.actions" sessionID={current} />
          </div>
        )}
      </div>

      {sidebarCollapsed ? (
        <CollapsedSidebar groups={groups} current={current} activeIDs={activeIDs} onExpand={toggleSidebar} />
      ) : (
        <>
          {/* R3 pins / quick slots — the top-of-body switcher (renders nothing
              when there are no pins; tabs-vs-pins is a Settings › Appearance
              toggle and the in-rail switch). */}
          <Target
            id="sidebar.sessionPins"
            pins={pins}
            tabsEnabled={tabsEnabled}
            selected={current}
            onSelectSlot={selectQuickSlot}
            onUnpin={unpinSession}
            onToggleTabs={() => setTabsEnabled(!tabsEnabled)}
          />
          <ScrollArea className="min-h-0 min-w-0 flex-1">
            <div className="w-full min-w-0 max-w-full p-2">
              {groups.length === 0 && (
                <p className="px-2.5 py-4 text-xs text-[var(--text-weak)]">No sessions yet.</p>
              )}
              {groups.map((group) => {
                const isCollapsed = !!collapsedWorkspaces[group.name];
                const extra = extraShown[group.name] ?? 0;
                // Newest-N prefix: SECTION_LIMIT, plus SECTION_STEP per press.
                const prefixCount = isCollapsed
                  ? 0
                  : Math.min(group.list.length, SECTION_LIMIT + extra);
                const prefixRows = isCollapsed ? [] : group.list.slice(0, prefixCount);
                // Escape hatch, now normally empty: live/open/unread rows are
                // all hoisted into the prefix by `rank` above. If one still
                // lands past it (a very long group), render it inline with the
                // rest of the block — NOT after the "Show more" divider, which
                // is what used to strand a badged row below the fold line.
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
                        onTogglePin={() => toggleSessionPin(s.id)}
                        onSelect={() => void selectSession(s.id)}
                      />
                    </div>
                  );
                };
                // The highlight keys off the real directory, not its display
                // name ("~/code" vs "/home/z/code"); "Other" (no directory)
                // can never be a pending target.
                const directory = group.list.find((s) => s.location?.directory)?.location?.directory ?? null;
                const isPending = !!pending && !!directory && sameDirectory(pending, directory);
                return (
                  <section key={group.name} className="mb-4 w-full min-w-0 max-w-full last:mb-1">
                    <div
                      onClick={() =>
                        // Whole header targets this workspace for new
                        // sessions (highlight); clicking again while already
                        // highlighted toggles the group instead.
                        isPending ? toggleWorkspace(group.name) : selectPendingWorkspace(directory ?? undefined)
                      }
                      aria-pressed={isPending}
                      title={isPending ? "Collapse / expand workspace" : "New session here"}
                      className={`mb-1 flex min-w-0 cursor-pointer select-none items-center gap-2 border-b px-2 py-1.5 text-[11px] font-medium uppercase tracking-wide transition-colors ${
                        isPending ? "ring-1 ring-inset ring-[var(--border-selected)] bg-[var(--surface-raised-base)]" : ""
                      } ${isPending ? "" : "border-[var(--border-weak-base)]"}`}
                    >
                      <span className={`min-w-0 truncate ${isPending ? "text-[var(--text-weak)]" : "text-[var(--text-weaker)]"}`}>{group.name}</span>
                      <button
                        type="button"
                        aria-expanded={!isCollapsed}
                        aria-label={isCollapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleWorkspace(group.name);
                        }}
                        title={isCollapsed ? "Expand workspace" : "Collapse workspace"}
                        className="ml-auto inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm p-0.5 hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-weak)]"
                      >
                        <ChevronDown className={`size-3 shrink-0 text-[var(--text-weaker)] transition-transform ${isCollapsed ? "-rotate-90" : ""}`} />
                      </button>
                      {isPending && (
                        <span
                          className="shrink-0 cursor-pointer text-[var(--text-weaker)] hover:text-foreground"
                          title="New session here"
                          onClick={(event) => {
                            event.stopPropagation();
                            startDraftSession(directory);
                          }}
                        >
                          <Plus className="size-3.5" />
                        </span>
                      )}
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">{group.list.length}</span>
                    </div>
                    {prefixRows.map(renderRow)}
                    {/* Hoisted live/open/unread rows keep the block contiguous —
                        the "Show more" control always closes the group, so a
                        badged row is never stranded under it. */}
                    {keptRows.map(renderRow)}
                    {!isCollapsed && moreCount > 0 && (
                      <button
                        type="button"
                        onClick={() => showMoreRows(group.name)}
                        className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-weak)]"
                      >
                        Show {Math.min(SECTION_STEP, moreCount)} more…
                      </button>
                    )}
                    {!isCollapsed && extra > 0 && (
                      <button
                        type="button"
                        onClick={() => showFewerRows(group.name)}
                        className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-weak)]"
                      >
                        Show less
                      </button>
                    )}
                  </section>
                );
              })}
              {hasMore && (
                <div ref={loadMoreSentinel}>
                  <button
                    type="button"
                    onClick={() => void loadMoreSessions()}
                    className="w-full cursor-pointer rounded-md px-2.5 py-2 text-center text-xs text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-weak)]"
                  >
                    Load more sessions
                  </button>
                </div>
              )}
            </div>
          </ScrollArea>

          <SidebarFooter onFiles={() => setFilesOpen(true)} />
        </>
      )}

      {sidebarCollapsed && (
        <div className="flex flex-col items-center gap-1 border-t border-border p-2">
          <button type="button" onClick={() => setFilesOpen(true)} className="inline-flex cursor-pointer rounded-md p-1.5 text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground" title="Files">
            <FolderTree className="size-4" />
          </button>
          <a href="/shelf" onClick={handleShelfNavClick} className="inline-flex cursor-pointer rounded-md p-1.5 text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground" title="File shelf">
            <Library className="size-4" />
          </a>
          <button type="button" onClick={() => openSettings()} className="inline-flex cursor-pointer rounded-md p-1.5 text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground" title="Settings">
            <SettingsIcon className="size-4" />
          </button>
        </div>
      )}
      <FileExplorer open={filesOpen} onOpenChange={setFilesOpen} />
      <SettingsDialog />
      {!sidebarCollapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onPointerDown={resizeStart}
          onPointerMove={resize}
          onPointerUp={resizeEnd}
          onPointerCancel={resizeEnd}
          onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const delta = event.key === "ArrowRight" ? 16 : -16;
            setSidebarWidth((width) => Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width + delta)));
          }}
          className="absolute top-0 right-0 z-20 hidden h-full w-1 cursor-col-resize touch-none bg-transparent transition-colors hover:bg-[var(--border-hover)] focus:bg-[var(--border-selected)] focus:outline-none md:block"
        />
      )}
    </aside>
    </>
  );
}

type SessionGroup = { name: string; list: SessionInfo[] };

/** One-shot fetch of the proxy's app version (`GET /api/webui/config`),
 * rendered muted next to the connection dot in the header — `2.4.0-dev` on a
 * vite dev stack, `2.4.0` on prod builds, plus the served tree's content hash
 * (`+a3f9c2d`: any effective save flips it). Re-polled so long-lived tabs
 * follow the tree; on prod the badge self-verifies (own entry bytes vs the
 * server's entry hash) and shows `!` when stale. */
type BuildPayload = {
  tree?: string | null;
  rev?: string | null;
  dirty?: boolean;
  changedAt?: number | null;
};

function WebUIVersion() {
  const [version, setVersion] = useState<string | null>(null);
  const [build, setBuild] = useState<BuildPayload | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void fetch("/api/webui/config")
        .then((r) => (r.ok ? (r.json() as Promise<{ version?: string; build?: BuildPayload }>) : null))
        .then((cfg) => {
          if (cancelled) return;
          if (cfg?.version) setVersion(cfg.version);
          if (cfg?.build) setBuild(cfg.build);
        })
        .catch(() => {});
    };
    refresh();
    // Re-poll so the badge tracks new saves: the server recomputes build
    // identity per request (5s cache), so a long-lived tab follows the tree.
    const stop = registerPoller({ name: "webui-version", minInterval: 30_000, run: refresh });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);
  if (!version) return null;
  // Dev: shipped version plus the tree hash (any save flips it). Prod: the
  // shipped version alone. Commit identity and timestamps live in the tooltip.
  const isDev = import.meta.env.DEV;
  const label = isDev ? `${version}-dev${build?.tree ? `+${build.tree}` : ""}` : version;
  const changed = build?.changedAt
    ? new Date(build.changedAt).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;
  const title = [
    `webui ${label}`,
    build?.tree ? `tree ${build.tree} (git ${build?.rev ?? "?"}${build?.dirty ? ", dirty" : ""})` : null,
    changed ? `changed ${changed}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]" title={title}>
      {label}
    </span>
  );
}

/**
 * Instant, offline draft open — no network, so no busy gate. Keeps the
 * /new-session anchor so middle-click/modified clicks still work natively.
 */
function NewSessionLink({ collapsed = false, workspace }: { collapsed?: boolean; workspace?: string | null }) {
  return (
    <Button asChild variant="default" size={collapsed ? "icon" : "sm"}>
      <a
        href={newSessionHref(workspace)}
        aria-label="New session"
        title={collapsed ? "New session" : undefined}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          startDraftSession(null);
        }}
      >
        <Plus />
        {!collapsed && <span className="truncate">New session</span>}
      </a>
    </Button>
  );
}

function CollapsedSidebar({
  groups,
  current,
  activeIDs,
  onExpand,
}: {
  groups: SessionGroup[];
  current: string | null;
  activeIDs: string[];
  onExpand: () => void;
}) {
  return (
    <ScrollArea className="min-h-0 min-w-0 flex-1">
      <div className="flex w-full min-w-0 flex-col items-center gap-3 p-2">
        {groups.map((group) => (
          <section key={group.name} className="flex w-full flex-col items-center gap-1.5 border-b border-[var(--border-weak-base)] pb-3 last:border-b-0">
            <button
              type="button"
              onClick={onExpand}
              title={`${group.name} (${group.list.length} sessions)`}
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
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
                className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-[10px] text-[var(--text-weaker)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
              >
                +{group.list.length - SECTION_LIMIT}
              </button>
            )}
          </section>
        ))}
      </div>
    </ScrollArea>
  );
}

function SidebarFooter({
  onFiles,
}: {
  onFiles: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border px-3 py-2 text-xs text-[var(--text-weak)]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <button type="button" onClick={onFiles} className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground">
          <FolderTree className="size-3" />
          Files
        </button>
        <a
          href="/shelf"
          onClick={handleShelfNavClick}
          title="File shelf — browse shared files"
          className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground"
        >
          <Library className="size-3" />
          Shelf
        </a>
        <a
          href="/stats"
          onClick={handleStatsNavClick}
          title="Stats — token usage and activity"
          className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground"
        >
          <BarChart3 className="size-3" />
          Stats
        </a>
        <button type="button" onClick={() => openSettings()} className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground">
          <SettingsIcon className="size-3" />
          Settings
        </button>
        <button type="button" onClick={() => openDebug()} className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground">
          <Bug className="size-3" />
          Debug
        </button>
        <button type="button" onClick={() => openPair()} className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground">
          <QrCode className="size-3" />
          Pair
        </button>
        <WebUIVersion />
        {/* Extension pages: native /ext/{id} anchors styled like the footer
            links above; hidden entirely when no pages are registered. */}
        <ExtensionPagesNav />
      </div>
    </div>
  );
}

/**
 * Freshness for late/hot-swapped extension registrations — a local counter
 * bumped by the registry's subscribe callback (the registry exposes no
 * version snapshot for useSyncExternalStore). Same pattern as MessageItem's.
 */
function useRegistryVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribeRegistry(() => setVersion((v) => v + 1)), []);
  return version;
}

/** One extension page as a footer link: "/ext/{id}", tooltip = title/description. */
function ExtensionPagesNav() {
  const registryVersion = useRegistryVersion();
  const pages = useMemo(() => getContributions<PageContribution>("pages"), [registryVersion]);
  if (pages.length === 0) return null;
  return (
    <>
      {pages.map((page) => (
        <a
          key={page.id}
          href={`/ext/${page.id}`}
          title={page.item.description ? `${page.item.title} — ${page.item.description}` : page.item.title}
          onClick={(event) => {
            // Unmodified left-clicks stay in-app (pushState, no reload);
            // modified clicks / middle clicks keep the native anchor behavior.
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            window.history.pushState({}, "", `/ext/${page.id}`);
            window.dispatchEvent(new Event(EXT_NAVIGATE_EVENT));
          }}
          className="inline-flex cursor-pointer items-center gap-1.5 hover:text-foreground"
        >
          <Puzzle className="size-3" />
          {page.item.title}
        </a>
      ))}
    </>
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
  // Parity with the expanded row: collapsing the sidebar must not make unread
  // sessions silently disappear. Same rule, same cross-tab repaint.
  const live = useStore((s) => !!s.running[id] || !!s.queued[id]);
  const unseen = useSessionUnseen(id, updated) && !selected && !live;
  return (
    <a
      href={sessionHref(id)}
      title={unseen ? `${title} — unread output` : title}
      aria-label={unseen ? `${title} (unread output)` : title}
      aria-current={selected ? "page" : undefined}
      onClick={(event) => handleSessionLinkClick(event, onSelect)}
      onMouseEnter={() => prefetchSession(id)}
      onFocus={() => prefetchSession(id)}
      className={`relative inline-flex size-8 items-center justify-center rounded-md text-xs font-medium transition-colors ${
        selected ? "bg-[var(--surface-raised-base)] text-foreground" : "text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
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

function handleSessionLinkClick(event: MouseEvent<HTMLAnchorElement>, onSelect: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  void onSelect();
}

/**
 * In-app navigation to the native file-shelf page (`/shelf`). Mirrors the
 * extension-page links: an unmodified left click pushStates and pings App's
 * pathname listener; modified/middle clicks stay native.
 */
function handleShelfNavClick(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState({}, "", "/shelf");
  window.dispatchEvent(new Event(EXT_NAVIGATE_EVENT));
}

/**
 * In-app navigation to the native stats page (`/stats`) — same idiom as the
 * file-shelf link above.
 */
function handleStatsNavClick(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState({}, "", "/stats");
  window.dispatchEvent(new Event(EXT_NAVIGATE_EVENT));
}

export interface SessionRowProps {
  id: string;
  title: string;
  updated: number;
  selected: boolean;
  /**
   * Force the unread marker on/off. Leave undefined to derive it from the
   * session's last engine write (`updated`) — that is the normal path, and it
   * keeps the sidebar list, the collapsed rail and the search panel in
   * agreement without threading a prop through every call site.
   */
  unseen?: boolean;
  /** R3: 1-based quick-slot number when this session is pinned (else undefined). */
  quickSlot?: number;
  /** R3: whether this session is pinned to a quick slot. */
  pinned?: boolean;
  /** R3: pin / unpin this session (`session.pin.toggle`). */
  onTogglePin?: () => void;
  onSelect: () => void;
}

function SessionRow({
  id,
  title,
  updated,
  selected,
  unseen: unseenOverride,
  quickSlot,
  pinned = false,
  onTogglePin,
  onSelect,
}: SessionRowProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  // One liveness rule for the row: this session OR any of its subagent
  // children is producing. The same helper drives the browser tab dot, so a
  // session with a running subagent reads exactly like a running session — a
  // single "run" badge, never a separate dot.
  const live = useStore((s) => sessionOrSubagentsLive(s, id));
  // Derived per row, so a session opened in ANY tab clears here on the same
  // tick (the module broadcasts; `useSessionUnseen` repaints). The focused
  // session never badges — you are looking straight at it — and neither does
  // one that is still running, because it is already flagged as running.
  const derivedUnseen = useSessionUnseen(id, updated);
  const unseen = unseenOverride ?? (!selected && !live && derivedUnseen);

  return (
    <SessionContextMenu sessionID={id}>
      <div className="group relative mb-0.5 w-full min-w-0 max-w-full">
        {/* Hover/focus warms the transcript cache so the click paints instantly. */}
        <a
          href={sessionHref(id)}
          title={title}
          aria-current={selected ? "page" : undefined}
          onClick={(event) => handleSessionLinkClick(event, onSelect)}
          onMouseEnter={() => prefetchSession(id)}
          onFocus={() => prefetchSession(id)}
          className={`block w-full min-w-0 max-w-full overflow-hidden rounded-md px-2.5 py-2 ${
            onTogglePin ? "pr-16" : "pr-12"
          } transition-colors ${
            selected ? "bg-[var(--surface-raised-base)]" : "hover:bg-[var(--surface-base-hover)]"
          }`}
        >
        <div className="flex min-w-0 max-w-full items-center gap-2">
          {quickSlot !== undefined && (
            <span
              data-oc-session-slot
              className="w-4 shrink-0 text-center font-mono text-[10px] text-[var(--text-weaker)]"
              title={`Quick slot ${quickSlot}`}
            >
              {quickSlot}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{title}</span>
          {unseen && <SessionUnseenBadge updated={updated} />}
          {live && (
            <Badge className="shrink-0 border-transparent bg-[var(--surface-success-base)] text-[var(--text-on-success-base)]">
              run
            </Badge>
          )}
        </div>
        <div className="mt-0.5 flex min-w-0 max-w-full items-center gap-2 text-xs text-[var(--text-weak)]">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-weaker)]">{id.slice(0, 12)}</span>
          <span className="shrink-0">{timeAgo(updated)}</span>
        </div>
      </a>
      <div className="invisible absolute right-2 bottom-1.5 flex items-center gap-1 group-hover:visible group-focus-within:visible">
        {onTogglePin && (
          <button
            type="button"
            title={pinned ? "Unpin session" : "Pin session (quick slot)"}
            aria-label={pinned ? `Unpin ${title}` : `Pin ${title}`}
            aria-pressed={pinned}
            data-oc-session-pin-toggle
            onClick={() => onTogglePin()}
            className={`cursor-pointer ${
              pinned ? "text-[var(--text-interactive-base)]" : "text-[var(--text-weaker)]"
            } hover:text-[var(--text-strong)]`}
          >
            {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
          </button>
        )}
        {confirmDelete ? (
          <>
            <button
              type="button"
              className="cursor-pointer text-[var(--text-on-critical-strong)] hover:text-[var(--text-on-critical-base)]"
              onClick={() => {
                void deleteSession(id);
              }}
            >
              yes
            </button>
            <button
              type="button"
              className="cursor-pointer text-[var(--text-weak)] hover:text-foreground"
              onClick={() => setConfirmDelete(false)}
            >
              no
            </button>
          </>
        ) : (
          <button
            type="button"
            title="Delete session"
            aria-label={`Delete ${title}`}
            className="cursor-pointer text-[var(--text-weaker)] hover:text-[var(--text-on-critical-base)]"
            onClick={() => setConfirmDelete(true)}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
    </div>
    </SessionContextMenu>
  );
}

// ---------------------------------------------------------------------------
// Self-registration (spec §5.3): the sidebar shell plus every session row is
// its own registered unit. Rows take `sessionID` (not `id` — that name is
// the target id on <Target>) alongside the row's own meaningful props.
// ---------------------------------------------------------------------------

autoRegister({
  sidebar: (_p) => <Sidebar />,
  "sidebar.sessionRow": (p) => (
    <SessionRow
      id={p.sessionID as string}
      title={p.title as string}
      updated={p.updated as number}
      selected={p.selected as boolean}
      // Left undefined by our own call sites: the row derives unread state
      // from `updated` so the list, the search panel and other tabs agree.
      // An extension can still pass it to force the marker.
      unseen={p.unseen as boolean | undefined}
      quickSlot={p.quickSlot as number | undefined}
      pinned={p.pinned as boolean | undefined}
      onTogglePin={p.onTogglePin as (() => void) | undefined}
      onSelect={p.onSelect as () => void}
    />
  ),
});
