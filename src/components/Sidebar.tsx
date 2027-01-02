import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import {
  FolderTree,
  Library,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings as SettingsIcon,
} from "lucide-react";
import {
  closeMobileSidebar,
  isDraftSession,
  loadMoreSessions,
  openSessionList,
  selectQuickSlot,
  setPendingWorkspace,
  setTabsEnabled,
  unpinSession,
  useSessionPinRefs,
  useStore,
} from "../store";
import { baselineOpened, markSessionOpened } from "../lib/sessionActivity";
import { SEARCH_KBD } from "../lib/platform";
import { autoRegister, Target } from "../extensions/registry";
import { Slot } from "../extensions/slots";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { FileExplorer } from "./FileExplorer";
import { SettingsDialog, openSettings } from "./settings/SettingsDialog";
import { SessionRow } from "./sidebar/SessionRow";
import { SidebarSections } from "./sidebar/SidebarSections";
import { WorkspaceSessions, CollapsedWorkspaceRail } from "./sidebar/WorkspaceLayout";
import { CollapsedActiveRail } from "./sidebar/CollapsedActiveRail";
import { NewSessionMenu } from "./sidebar/NewSessionMenu";
import { useSidebarPrefs } from "./sidebar/sidebarPrefs";
import { initSessionFlags } from "./sidebar/sessionFlags";
import { initLimits } from "../lib/limits";
import { ensureSidebarCommands } from "./sidebar/sidebarCommands";
import { SidebarMoreMenu } from "./sidebar/SidebarMoreMenu";
import { MachineFilterBar } from "./machines/MachineFilterBar";

const EXT_NAVIGATE_EVENT = "webui:navigate";
const SIDEBAR_DEFAULT_WIDTH = 288;
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 480;
const SIDEBAR_COLLAPSED_WIDTH = 56;

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const sessionsCursor = useStore((s) => s.sessionsCursor);
  const current = useStore((s) => s.currentSessionID);
  const connected = useStore((s) => s.connected);
  const pending = useStore((s) => s.pendingWorkspace);
  const draftWorkspace = useStore((s) => s.draftWorkspace);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const tabsEnabled = useStore((s) => s.tabs.enabled);
  const pins = useSessionPinRefs();
  const { layout } = useSidebarPrefs();
  const sidebarRef = useRef<HTMLElement>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [resizing, setResizing] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const explorerSignal = useStore((s) => s.uiSignals.explorer);
  const mobileOpen = useStore((s) => s.mobileSidebarOpen);

  useEffect(() => {
    initSessionFlags();
    initLimits();
    ensureSidebarCommands();
  }, []);

  useEffect(() => {
    closeMobileSidebar();
  }, [current]);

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

  useEffect(() => {
    if (explorerSignal) setFilesOpen(true);
  }, [explorerSignal]);

  const newSessionWorkspace = useMemo(() => {
    if (pending) return pending;
    if (draftWorkspace) return draftWorkspace;
    if (!current || isDraftSession(current)) return null;
    const s = sessions.find((x) => x.id === current);
    if (s?.location?.directory) return s.location.directory;
    if (s?.parentID) return sessions.find((x) => x.id === s.parentID)?.location?.directory ?? null;
    return null;
  }, [pending, draftWorkspace, sessions, current]);

  const isLive = (id: string) => !!running[id] || !!queued[id];

  useEffect(() => {
    if (!current || isDraftSession(current)) return;
    if (!isLive(current)) markSessionOpened(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, running, queued]);

  useLayoutEffect(() => {
    if (sessions.length === 0) return;
    baselineOpened(sessions.map((s) => s.id));
  }, [sessions]);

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

  const hasMore = sessionsCursor != null;
  const loadMoreSentinel = useRef<HTMLDivElement | null>(null);
  const loadingMore = useRef(false);

  useEffect(() => {
    if (!hasMore) return;
    const sentinel = loadMoreSentinel.current;
    if (!sentinel) return;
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
  }, [hasMore, sessions.length, sidebarCollapsed]);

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

  return (
    <>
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
        className={`fixed inset-y-0 left-0 z-50 flex min-w-0 shrink-0 flex-col overflow-hidden border-r border-border bg-background transition-transform duration-200 md:static md:z-auto md:translate-x-0 ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        } ${resizing ? "select-none" : ""}`}
        style={{ width: sidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : sidebarWidth, maxWidth: "85vw" }}
      >
        <div
          data-oc-sidebar-header
          className={`border-b border-border ${
            sidebarCollapsed
              ? "flex flex-col items-center gap-2 px-2 py-2.5"
              : "flex min-w-0 flex-col gap-2 px-4 py-2.5"
          }`}
        >
          {sidebarCollapsed ? (
            <>
              <div className="flex min-w-0 items-center gap-1">
                <span
                  className={`size-1.5 shrink-0 rounded-full ${
                    connected ? "bg-[var(--surface-success-strong)]" : "bg-[var(--surface-warning-strong)]"
                  }`}
                />
                <span className="font-mono text-xs font-semibold text-foreground" title="OpenCode">
                  OC
                </span>
              </div>
              <NewSessionMenu collapsed workspace={newSessionWorkspace} />
              <Button
                variant="ghost"
                size="icon"
                className="max-md:size-10"
                onClick={openSessionList}
                title={`Find a chat (${SEARCH_KBD})`}
                aria-label="Find a chat"
                data-oc-find-chat
              >
                <Search />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="max-md:size-10"
                onClick={toggleSidebar}
                title="Expand sidebar"
              >
                <PanelLeftOpen />
              </Button>
              <Slot id="sidebar.header.actions" sessionID={current} />
            </>
          ) : (
            <>
              <div className="flex min-w-0 items-center justify-between gap-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-sm font-semibold text-foreground">OpenCode</span>
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${
                      connected ? "bg-[var(--surface-success-strong)]" : "bg-[var(--surface-warning-strong)]"
                    }`}
                    title={connected ? "Connected" : "Connecting"}
                  />
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="max-md:size-10"
                    onClick={toggleSidebar}
                    title="Collapse sidebar"
                  >
                    <PanelLeftClose />
                  </Button>
                </div>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <NewSessionMenu workspace={newSessionWorkspace} />
                <Slot id="sidebar.header.actions" sessionID={current} />
              </div>
              <button
                type="button"
                onClick={openSessionList}
                data-oc-find-chat
                title={`Find a chat (${SEARCH_KBD})`}
                className="flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border border-[var(--border-base)] bg-[var(--input-base)] px-2 text-left text-[11px] text-[var(--text-weak)] transition-colors hover:border-[var(--border-selected)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:h-10"
              >
                <Search className="size-3.5 shrink-0 text-[var(--text-weaker)]" />
                <span className="min-w-0 flex-1 truncate">Find a chat</span>
                <span className="hidden shrink-0 rounded border border-[var(--border-weak-base)] px-1 font-mono text-[10px] text-[var(--text-weaker)] [@media(hover:hover)]:inline-flex">
                  {SEARCH_KBD}
                </span>
              </button>
            </>
          )}
        </div>

        {sidebarCollapsed ? (
          <ScrollArea className="min-h-0 min-w-0 flex-1">
            {layout === "sessions" ? (
              <CollapsedActiveRail />
            ) : (
              <CollapsedWorkspaceRail onExpand={toggleSidebar} />
            )}
          </ScrollArea>
        ) : (
          <>
            <div className="px-2 pt-2">
              <MachineFilterBar />
            </div>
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
                {layout === "sessions" ? <SidebarSections /> : <WorkspaceSessions />}
                {hasMore && (
                  <div ref={loadMoreSentinel}>
                    <button
                      type="button"
                      onClick={() => void loadMoreSessions()}
                      className="w-full cursor-pointer rounded-md px-2.5 py-2 text-center text-xs text-[var(--text-base)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 max-md:min-h-10"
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
            <button
              type="button"
              onClick={() => setFilesOpen(true)}
              className="inline-flex cursor-pointer items-center justify-center rounded-md p-1.5 text-[var(--text-base)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10 max-md:p-0"
              title="Files"
              aria-label="Files"
            >
              <FolderTree className="size-4" />
            </button>
            <a
              href="/shelf"
              onClick={handleShelfNavClick}
              className="inline-flex cursor-pointer items-center justify-center rounded-md p-1.5 text-[var(--text-base)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10 max-md:p-0"
              title="File shelf"
              aria-label="File shelf"
            >
              <Library className="size-4" />
            </a>
            <button
              type="button"
              onClick={() => openSettings()}
              className="inline-flex cursor-pointer items-center justify-center rounded-md p-1.5 text-[var(--text-base)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10 max-md:p-0"
              title="Settings"
              aria-label="Settings"
            >
              <SettingsIcon className="size-4" />
            </button>
            <SidebarMoreMenu collapsed />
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

function SidebarFooter({ onFiles }: { onFiles: () => void }) {
  // Never let labels overlap: when the real content (including entries an
  // extension injects into this row) does not fit, every entry falls back to
  // icon-only. Measured per width / child change, never polled.
  const footerRef = useRef<HTMLDivElement>(null);
  const [iconOnly, setIconOnly] = useState(false);
  const lastWidth = useRef(-1);

  useLayoutEffect(() => {
    const footer = footerRef.current;
    if (!footer) return;
    const measure = () => {
      const wasIconOnly = footer.getAttribute("data-icon-only") === "true";
      // Temporarily reveal the labels so we measure the real, full width.
      footer.removeAttribute("data-icon-only");
      const left = footer.firstElementChild as HTMLElement | null;
      const overflowing =
        footer.scrollWidth > footer.clientWidth + 1 ||
        (!!left && left.scrollWidth > left.clientWidth + 1);
      if (wasIconOnly) footer.setAttribute("data-icon-only", "true");
      setIconOnly(overflowing);
    };
    measure();
    lastWidth.current = footer.clientWidth;
    const resize = new ResizeObserver(() => {
      if (footer.clientWidth === lastWidth.current) return;
      lastWidth.current = footer.clientWidth;
      measure();
    });
    resize.observe(footer);
    const mutate = new MutationObserver(() => measure());
    mutate.observe(footer, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      mutate.disconnect();
    };
  }, []);

  const itemCls =
    "inline-flex min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 py-1 text-[11px] text-[var(--text-base)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 group-data-[icon-only=true]:size-8 group-data-[icon-only=true]:justify-center group-data-[icon-only=true]:gap-0 group-data-[icon-only=true]:px-0 max-md:min-h-10 max-md:min-w-10 max-md:justify-center max-md:px-1";
  const labelCls = "group-data-[icon-only=true]:hidden";
  return (
    <div
      ref={footerRef}
      data-oc-footer
      data-icon-only={iconOnly ? "true" : undefined}
      className="group flex min-w-0 items-center justify-between gap-1.5 border-t border-border px-2.5 py-2 text-xs text-[var(--text-base)]"
    >
      <div className="flex min-w-0 items-center gap-1 overflow-hidden">
        <button
          type="button"
          onClick={() => openSettings()}
          data-oc-footer-action="settings"
          title="Settings"
          aria-label="Settings"
          className={itemCls}
        >
          <SettingsIcon className="size-3.5 shrink-0" />
          <span className={labelCls}>Settings</span>
        </button>
        <button
          type="button"
          onClick={onFiles}
          data-oc-footer-action="files"
          title="Files"
          aria-label="Files"
          className={itemCls}
        >
          <FolderTree className="size-3.5 shrink-0" />
          <span className={labelCls}>Files</span>
        </button>
        <a
          href="/shelf"
          onClick={handleShelfNavClick}
          data-oc-footer-action="shelf"
          title="File shelf — browse shared files"
          aria-label="Shelf"
          className={itemCls}
        >
          <Library className="size-3.5 shrink-0" />
          <span className={labelCls}>Shelf</span>
        </a>
      </div>
      <SidebarMoreMenu />
    </div>
  );
}

function handleShelfNavClick(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState({}, "", "/shelf");
  window.dispatchEvent(new Event(EXT_NAVIGATE_EVENT));
}

autoRegister({
  sidebar: (_p) => <Sidebar />,
  "sidebar.sessionRow": (p) => (
    <SessionRow
      id={p.sessionID as string}
      title={p.title as string}
      updated={p.updated as number}
      selected={p.selected as boolean}
      unseen={p.unseen as boolean | undefined}
      quickSlot={p.quickSlot as number | undefined}
      pinned={p.pinned as boolean | undefined}
      onTogglePin={p.onTogglePin as (() => void) | undefined}
      onSelect={p.onSelect as () => void}
      folder={p.folder as string | undefined}
      settled={p.settled as boolean | undefined}
      snoozed={p.snoozed as boolean | undefined}
      snoozedUntil={p.snoozedUntil as number | undefined}
      onToggleSettle={p.onToggleSettle as (() => void) | undefined}
      machine={p.machine as string | undefined}
      depth={p.depth as number | undefined}
    />
  ),
});
