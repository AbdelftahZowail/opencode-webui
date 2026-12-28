import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import {
  BarChart3,
  Bug,
  FolderTree,
  Library,
  List,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  QrCode,
  Search,
  Settings as SettingsIcon,
} from "lucide-react";
import {
  closeMobileSidebar,
  isDraftSession,
  loadMoreSessions,
  openDebug,
  openPair,
  openSessionList,
  selectQuickSlot,
  setPendingWorkspace,
  setTabsEnabled,
  unpinSession,
  useSessionPinRefs,
  useStore,
} from "../store";
import { registerPoller } from "../lib/scheduler";
import { baselineOpened, markSessionOpened } from "../lib/sessionActivity";
import { OPEN_SEARCH_EVENT } from "../lib/uiEvents";
import { autoRegister, getContributions, subscribeRegistry, Target, type PageContribution } from "../extensions/registry";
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
import { ensureSidebarCommands } from "./sidebar/sidebarCommands";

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
  const openSearch = () => window.dispatchEvent(new Event(OPEN_SEARCH_EVENT));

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
          className={`border-b border-border ${
            sidebarCollapsed
              ? "flex flex-col items-center gap-2 px-2 py-2.5"
              : "flex items-center justify-between gap-2 px-3 py-2.5"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`size-1.5 shrink-0 rounded-full ${
                connected ? "bg-[var(--surface-success-strong)]" : "bg-[var(--surface-warning-strong)]"
              }`}
            />
            {sidebarCollapsed ? (
              <span className="font-mono text-xs font-semibold text-foreground" title="OpenCode">
                OC
              </span>
            ) : (
              <span className="truncate text-sm font-semibold text-foreground">OpenCode</span>
            )}
          </div>
          {sidebarCollapsed ? (
            <>
              <NewSessionMenu collapsed workspace={newSessionWorkspace} />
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
            </div>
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
            {layout === "sessions" ? (
              <div className="pt-2">
                <div className="px-3 pb-1">
                  <NewSessionMenu workspace={newSessionWorkspace} />
                </div>
                <div className="flex min-w-0 items-center gap-1 px-3 pb-1">
                  <Slot id="sidebar.header.actions" sessionID={current} />
                </div>
              </div>
            ) : (
              <div className="flex min-w-0 items-center gap-1 px-3 py-2">
                <NewSessionMenu workspace={newSessionWorkspace} />
                <Slot id="sidebar.header.actions" sessionID={current} />
              </div>
            )}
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
            <button
              type="button"
              onClick={() => setFilesOpen(true)}
              className="inline-flex cursor-pointer rounded-md p-1.5 text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
              title="Files"
            >
              <FolderTree className="size-4" />
            </button>
            <a
              href="/shelf"
              onClick={handleShelfNavClick}
              className="inline-flex cursor-pointer rounded-md p-1.5 text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
              title="File shelf"
            >
              <Library className="size-4" />
            </a>
            <button
              type="button"
              onClick={() => openSettings()}
              className="inline-flex cursor-pointer rounded-md p-1.5 text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-foreground"
              title="Settings"
            >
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
    const stop = registerPoller({ name: "webui-version", minInterval: 30_000, run: refresh });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);
  if (!version) return null;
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

function SidebarFooter({ onFiles }: { onFiles: () => void }) {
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
        <ExtensionPagesNav />
      </div>
    </div>
  );
}

function ExtensionPagesNav() {
  const [, setVersion] = useState(0);
  useEffect(() => subscribeRegistry(() => setVersion((v) => v + 1)), []);
  const pages = getContributions<PageContribution>("pages");
  if (pages.length === 0) return null;
  return (
    <>
      {pages.map((page) => (
        <a
          key={page.id}
          href={`/ext/${page.id}`}
          title={page.item.description ? `${page.item.title} — ${page.item.description}` : page.item.title}
          onClick={(event) => {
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

function handleShelfNavClick(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState({}, "", "/shelf");
  window.dispatchEvent(new Event(EXT_NAVIGATE_EVENT));
}

function handleStatsNavClick(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState({}, "", "/stats");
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
      onToggleSettle={p.onToggleSettle as (() => void) | undefined}
      machine={p.machine as string | undefined}
      depth={p.depth as number | undefined}
    />
  ),
});
