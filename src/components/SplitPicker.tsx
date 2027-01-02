import { useMemo, useRef, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ArrowLeft, Folder, SquareSplitHorizontal, XIcon } from "lucide-react";
import { api, type LocationInfo, type ProjectInfo } from "../api/client";
import {
  addSplitPane,
  closeSplitPicker,
  createRealSession,
  isDraftSession,
  useStore,
} from "../store";
import { Spinner } from "./ui";
import { machineOfSession, newSessionMachine } from "../lib/machines";
import { ChatFinder } from "./ChatFinder";

/**
 * Split view: session mode is the shared chat finder ("Open beside this chat")
 * with every chat already visible in a pane left out. The workspace mode
 * starts a brand-new session straight into the next split.
 */

const contentCls =
  "fixed top-1/2 left-1/2 z-50 flex w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-2 rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-4 text-sm text-popover-foreground duration-100 outline-none sm:max-w-lg data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95";

const rowIdle =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors text-[color:var(--text-base)] hover:bg-[color:var(--surface-base-hover)]";
const rowActive =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors bg-[color:var(--surface-raised-base-active)] text-[color:var(--text-strong)]";

export function SplitPicker() {
  const open = useStore((s) => s.splitPickerOpen);
  // Mount fresh per open so mode/busy state never leaks between opens.
  if (!open) return null;
  return <SplitPickerDialog />;
}

function SplitPickerDialog() {
  const panes = useStore((s) => s.panes);
  const focusedSession = useStore((s) =>
    s.currentSessionID && !isDraftSession(s.currentSessionID)
      ? s.sessions.find((x) => x.id === s.currentSessionID) ?? s.sessionDetails[s.currentSessionID]
      : undefined,
  );
  const currentSessionID = useStore((s) => s.currentSessionID);

  const [mode, setMode] = useState<"finder" | "workspace">("finder");
  const [location, setLocation] = useState<LocationInfo | null>(null);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [wsLoading, setWsLoading] = useState(false);
  /** Key of the workspace option currently creating its session (busy guard). */
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wsLoadedRef = useRef(false);

  const excludedIDs = useMemo(
    () => panes.map((p) => p.sessionID).filter((id): id is string => !!id),
    [panes],
  );
  const focusedDir = focusedSession?.location?.directory;
  const focusedMachine = focusedSession
    ? machineOfSession(focusedSession.id)
    : isDraftSession(currentSessionID)
      ? newSessionMachine()
      : null;

  if (mode === "finder") {
    return (
      <ChatFinder
        open
        mode="split"
        onClose={closeSplitPicker}
        excludeSessionIDs={excludedIDs}
        onStartNew={enterWorkspaces}
      />
    );
  }

  function enterWorkspaces() {
    setMode("workspace");
    setError(null);
    if (focusedSession && focusedMachine === undefined) {
      setError("Session owner is unknown");
      return;
    }
    if (wsLoadedRef.current) return;
    wsLoadedRef.current = true;
    setWsLoading(true);
    void Promise.all([api.locationInfo(focusedMachine), api.projectList(focusedMachine)])
      .then(([loc, list]) => {
        setLocation(loc);
        setProjects(list);
      })
      .catch(() => setError("Could not load workspaces"))
      .finally(() => setWsLoading(false));
  }

  function backToFinder() {
    setMode("finder");
    setError(null);
  }

  async function chooseWorkspace(key: string, directory: string | null) {
    if (busyKey) return; // double-submit guard
    if (focusedSession && focusedMachine === undefined) {
      setError("Session owner is unknown");
      return;
    }
    setBusyKey(key);
    setError(null);
    try {
      const sid = await createRealSession(directory, focusedMachine);
      const ok = await addSplitPane(sid);
      if (!ok) setError("No free split slots");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const projectDirs = useMemo(() => {
    const seen = new Set<string>();
    for (const d of projects) {
      if (d.directory) seen.add(d.directory);
    }
    return [...seen];
  }, [projects]);

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(o) => {
        if (!o) closeSplitPicker();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="bg-black/60" />
        <DialogPrimitive.Content
          tabIndex={-1}
          data-slot="dialog-content"
          className={contentCls}
          aria-describedby={undefined}
        >
          <DialogPrimitive.Title className="flex items-center gap-2 text-[var(--font-size-large)] font-medium text-[var(--text-strong)]">
            <SquareSplitHorizontal className="size-4 shrink-0 text-[var(--text-interactive-base)]" aria-hidden />
            Split view
            <span className="truncate text-xs font-normal text-[var(--text-weaker)]">
              start a new session beside this one
            </span>
          </DialogPrimitive.Title>

          <button
            type="button"
            onClick={backToFinder}
            className="flex cursor-pointer items-center gap-1 self-start rounded-md px-1 py-0.5 text-xs text-[var(--text-weaker)] transition-colors hover:text-[var(--text-strong)]"
          >
            <ArrowLeft className="size-3" /> find a chat
          </button>

          <div className="-mx-1 max-h-80 overflow-y-auto px-1">
            {wsLoading ? (
              <div className="flex items-center gap-2 px-2 py-6 text-xs text-[var(--text-weaker)]">
                <Spinner className="size-3" /> Loading workspaces…
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                <WorkspaceRow
                  label="Default workspace"
                  sub={location?.directory}
                  busy={busyKey === "default"}
                  disabled={busyKey !== null}
                  onChoose={() => chooseWorkspace("default", null)}
                />
                {focusedDir && focusedSession && (
                  <WorkspaceRow
                    label={`same as ${focusedSession.title ?? "current session"}`}
                    sub={focusedDir}
                    busy={busyKey === "focused"}
                    disabled={busyKey !== null}
                    onChoose={() => chooseWorkspace("focused", focusedDir)}
                  />
                )}
                {projectDirs.map((d) => (
                  <WorkspaceRow
                    key={d}
                    label={baseName(d)}
                    sub={d}
                    busy={busyKey === d}
                    disabled={busyKey !== null}
                    onChoose={() => chooseWorkspace(d, d)}
                  />
                ))}
                {projectDirs.length === 0 && !focusedDir && (
                  <p className="px-2 py-4 text-center text-xs text-[var(--text-weaker)]">No workspaces</p>
                )}
              </div>
            )}
          </div>

          {error && <p className="text-xs text-[var(--surface-critical-strong)]">{error}</p>}
          <p className="text-xs text-[var(--text-weaker)]">
            <span className="font-mono">↵</span> open · <span className="font-mono">esc</span> close
          </p>

          <DialogPrimitive.Close asChild>
            <button
              type="button"
              aria-label="Close"
              className="absolute top-2 right-2 flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[var(--text-strong)]"
            >
              <XIcon className="size-4" />
            </button>
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Sidebar-style workspace label: collapse /home/<user> to "~", else full path. */
function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : path;
}

/** One workspace choice for the "start new session" flow. */
function WorkspaceRow({
  label,
  sub,
  busy,
  disabled,
  onChoose,
}: {
  label: string;
  sub?: string;
  busy: boolean;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <button type="button" onClick={onChoose} disabled={disabled} className={busy ? rowActive : rowIdle}>
      {busy ? (
        <Spinner className="size-3.5 shrink-0" />
      ) : (
        <Folder className="size-3.5 shrink-0 text-[var(--text-weaker)]" />
      )}
      <span className="min-w-0 shrink truncate">{label}</span>
      {sub && <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--text-weaker)]">{sub}</span>}
    </button>
  );
}
