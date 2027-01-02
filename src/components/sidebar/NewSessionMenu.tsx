import { useEffect, useMemo, useState } from "react";
import { Folder, Laptop, Monitor, Plus } from "lucide-react";
import {
  isDraftSession,
  newSessionHref,
  openFolderPicker,
  startDraftSession,
  useStore,
} from "../../store";
import { findHome } from "../../lib/workspaces";
import { contractHome, lastSegment, normalizePath } from "../../lib/dirRecents";
import {
  machineOfSession,
  newSessionMachine,
  setNewSessionMachine,
  subscribeMachineFocus,
  useMachines,
} from "../../lib/machines";
import type { SessionInfo } from "../../api/types";
import { Button } from "../ui/button";

/**
 * Wave 6 — the sidebar's New session split button:
 * left "New session" starts at once in the folder shown; right part shows that
 * folder's name (+ machine when paired) with a folder icon and opens the one
 * folder picker. The plain dropdown is gone.
 */
export function NewSessionMenu({
  workspace,
  collapsed = false,
}: {
  workspace?: string | null;
  collapsed?: boolean;
}) {
  const sessions = useStore((s) => s.sessions);
  const current = useStore((s) => s.currentSessionID);
  const pending = useStore((s) => s.pendingWorkspace);
  const { self, machines, paired } = useMachines();
  const [, bump] = useState(0);

  // Re-render when the remembered new-session machine changes (picker / host).
  useEffect(() => subscribeMachineFocus(() => bump((v) => v + 1)), []);

  const storedMachine = newSessionMachine();
  const machine = paired && storedMachine && storedMachine !== self?.id ? storedMachine : null;
  const targetID = machine ?? self?.id ?? "self";
  const targetMachine = machine ? (machines.find((m) => m.id === machine) ?? null) : self;

  const machineOf = (s: SessionInfo) => machineOfSession(s.id) ?? self?.id;

  const scopedSessions = useMemo(
    () => (paired ? sessions.filter((s) => machineOf(s) === targetID) : sessions),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- machineOf closes over self.id
    [sessions, paired, targetID, self?.id],
  );

  const home = useMemo(() => {
    const machineHome = targetMachine?.home ? normalizePath(targetMachine.home) : undefined;
    const dirs = scopedSessions.map((s) => s.location?.directory);
    const sessionHome = findHome(dirs);
    const underMachineHome =
      !!machineHome &&
      dirs.some((d) => !!d && (d === machineHome || d.startsWith(`${machineHome}/`)));
    if (machineHome && (underMachineHome || !sessionHome)) return machineHome;
    if (sessionHome) return sessionHome;
    return machineHome || findHome(sessions.map((s) => s.location?.directory));
  }, [targetMachine?.home, scopedSessions, sessions]);

  // Which machine the ambient workspace belongs to (so a remembered remote
  // machine never inherits a local path, and vice versa).
  const workspaceMachine = useMemo(() => {
    if (!paired) return self?.id ?? null;
    if (!workspace) return null;
    const cur = current && !isDraftSession(current) ? sessions.find((x) => x.id === current) : null;
    if (cur && cur.location?.directory === workspace) return machineOf(cur);
    const match = sessions.find((x) => x.location?.directory === workspace && !x.parentID);
    if (match) return machineOf(match);
    const stored = newSessionMachine();
    return stored && stored !== self?.id ? stored : (self?.id ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- machineOf closes over self.id
  }, [paired, workspace, current, sessions, self?.id]);

  const workspaceForSelected = !paired || !workspace || workspaceMachine === targetID ? workspace : null;

  const currentDirectory = useMemo(() => {
    if (pending && (!paired || pending === workspaceForSelected)) return pending;
    if (!current || isDraftSession(current)) return null;
    const s = scopedSessions.find((x) => x.id === current);
    if (s?.location?.directory) return s.location.directory;
    if (s?.parentID) return scopedSessions.find((x) => x.id === s.parentID)?.location?.directory ?? null;
    return null;
  }, [pending, workspaceForSelected, paired, current, scopedSessions]);

  const remoteDefault = machine ? (targetMachine?.home ?? null) : null;
  const displayedFolder =
    currentDirectory ?? workspaceForSelected ?? (paired ? remoteDefault : null) ?? home ?? workspace ?? null;
  const folderName = displayedFolder
    ? displayedFolder === home
      ? "Home"
      : lastSegment(displayedFolder) || displayedFolder
    : home
      ? "Home"
      : "Choose folder";
  const machineName = paired ? (targetMachine?.name ?? (machine ? "Machine" : "This machine")) : null;
  const folderTitle = displayedFolder
    ? `New session folder: ${contractHome(displayedFolder, home)}${machineName ? ` on ${machineName}` : ""}`
    : "Choose the folder for a new session";

  const startHere = () => {
    if (!paired) {
      startDraftSession(workspace ?? null);
      return;
    }
    if (machine) setNewSessionMachine(machine);
    const remote = !!machine && machine !== self?.id;
    const chosen = remote && !workspaceForSelected ? remoteDefault : (workspaceForSelected ?? null);
    startDraftSession(chosen);
  };

  const openPicker = () => {
    openFolderPicker({
      mode: "new",
      query: "",
      directory: displayedFolder ?? null,
      machine: paired ? machine : null,
    });
  };

  if (collapsed) {
    return (
      <div className="flex flex-col items-center gap-1" data-oc-new-session-menu>
        <Button asChild variant="default" size="icon" className="max-md:size-10">
          <a
            href={newSessionHref(workspace)}
            aria-label="New session"
            title={folderTitle}
            data-oc-new-session
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              startHere();
            }}
          >
            <Plus />
          </a>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="max-md:size-10"
          data-oc-new-session-workspace-trigger
          aria-label="Choose folder for new session"
          title={folderTitle}
          onClick={openPicker}
        >
          <Folder className="size-4" />
        </Button>
      </div>
    );
  }

  return (
    <div className="flex w-full min-w-0 shrink-0 items-stretch" data-oc-new-session-menu>
      <Button
        asChild
        variant="default"
        size="sm"
        className="min-w-0 flex-1 rounded-r-none max-md:h-10 max-md:px-3"
      >
        <a
          href={newSessionHref(workspace)}
          aria-label="New session"
          data-oc-new-session
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            startHere();
          }}
        >
          <Plus />
          <span className="truncate">New session</span>
        </a>
      </Button>
      <Button
        type="button"
        variant="default"
        size="sm"
        className="-ml-px max-w-[58%] min-w-0 shrink-0 rounded-l-none border-l border-[color-mix(in_oklch,var(--primary-foreground)_26%,transparent)] px-2 max-md:h-10"
        data-oc-new-session-workspace-trigger
        data-oc-new-session-folder-label={displayedFolder ?? ""}
        aria-label={folderTitle}
        title={folderTitle}
        onClick={openPicker}
      >
        <Folder className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate text-[11px]" data-oc-new-session-folder-name>
          {folderName}
        </span>
        {paired && machineName ? (
          <>
            <span className="shrink-0 opacity-50">·</span>
            {machine ? (
              <Laptop className="size-3 shrink-0 opacity-80" />
            ) : (
              <Monitor className="size-3 shrink-0 opacity-80" />
            )}
            <span className="hidden min-w-0 truncate text-[10px] opacity-80 sm:inline" data-oc-new-session-machine-name>
              {machineName}
            </span>
          </>
        ) : null}
      </Button>
    </div>
  );
}
