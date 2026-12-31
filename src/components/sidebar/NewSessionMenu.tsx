import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, Folder, FolderOpen, Laptop, Monitor, Plus } from "lucide-react";
import { isDraftSession, newSessionHref, startDraftSession, useStore } from "../../store";
import { findHome } from "../../lib/workspaces";
import { machineOfSession, newSessionMachine, setNewSessionMachine, useMachines } from "../../lib/machines";
import type { SessionInfo } from "../../api/types";
import { Target } from "../../extensions/registry";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import "../DirectoryPicker";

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
  const [pickerOpen, setPickerOpen] = useState(false);
  const [machine, setMachineState] = useState<string | null>(null);

  // The remembered machine (null = this machine). Normalize self's id to null.
  useEffect(() => {
    if (!paired) {
      setMachineState(null);
      return;
    }
    const stored = newSessionMachine();
    setMachineState(stored && stored !== self?.id ? stored : null);
  }, [paired, self?.id]);

  const selectMachine = (id: string | null) => {
    const next = id && id !== self?.id ? id : null;
    setMachineState(next);
    setNewSessionMachine(next);
  };

  const machineOf = (s: SessionInfo) =>
    (s as SessionInfo & { machine?: string }).machine ?? machineOfSession(s.id) ?? self?.id;

  const targetID = machine ?? self?.id ?? "self";
  const targetMachine = machine ? (machines.find((m) => m.id === machine) ?? null) : self;

  const scopedSessions = useMemo(
    () => (paired ? sessions.filter((s) => machineOf(s) === targetID) : sessions),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- machineOf closes over self.id
    [sessions, paired, targetID, self?.id],
  );

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const s of scopedSessions) {
      const directory = s.location?.directory;
      if (directory) set.add(directory);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [scopedSessions]);

  const home = useMemo(
    () => targetMachine?.home || findHome(scopedSessions.map((s) => s.location?.directory)),
    [targetMachine?.home, scopedSessions],
  );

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

  const workspaceForSelected =
    !paired || !workspace || workspaceMachine === targetID ? workspace : null;

  const currentDirectory = useMemo(() => {
    if (pending && (!paired || pending === workspaceForSelected)) return pending;
    if (!current || isDraftSession(current)) return null;
    const s = scopedSessions.find((x) => x.id === current);
    if (s?.location?.directory) return s.location.directory;
    if (s?.parentID) return scopedSessions.find((x) => x.id === s.parentID)?.location?.directory ?? null;
    return null;
  }, [pending, workspaceForSelected, paired, current, scopedSessions]);

  const startHere = () => {
    if (!paired) {
      startDraftSession(workspace ?? null);
      return;
    }
    if (machine) setNewSessionMachine(machine);
    const remote = !!machine && machine !== self?.id;
    const chosen =
      remote && !workspaceForSelected ? (targetMachine?.home ?? null) : (workspaceForSelected ?? null);
    startDraftSession(chosen);
  };

  const startInFolder = (directory: string) => {
    startDraftSession(directory);
  };

  const machineOptions = [
    { id: null as string | null, name: self?.name ?? "This machine", online: true, self: true },
    ...machines.map((m) => ({ id: m.id as string | null, name: m.name, online: m.online, self: false })),
  ];

  if (collapsed) {
    return (
      <Button asChild variant="default" size="icon" className="max-md:size-10">
        <a
          href={newSessionHref(workspace)}
          aria-label="New session"
          title="New session"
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
    );
  }

  return (
    <div className="flex shrink-0 items-stretch" data-oc-new-session-menu>
      <Button asChild variant="default" size="sm" className="rounded-r-none max-md:h-10 max-md:px-3">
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
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="default"
            size="icon-sm"
            className="-ml-px rounded-l-none border-l border-[color-mix(in_oklch,var(--primary-foreground)_26%,transparent)] max-md:size-10"
            data-oc-new-session-workspace-trigger
            aria-label="Choose machine and workspace for new session"
            title={
              paired && targetMachine
                ? `New session on ${targetMachine.name}${currentDirectory ? ` in ${currentDirectory}` : ""}`
                : currentDirectory
                  ? `New session in ${currentDirectory}`
                  : "Choose workspace for new session"
            }
          >
            <ChevronDown className="size-3.5 max-md:size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="start" className="w-72">
          {paired && (
            <>
              <DropdownMenuLabel className="text-[10px] font-normal tracking-wide text-[var(--text-weaker)] uppercase">
                Machine
              </DropdownMenuLabel>
              {machineOptions.map((opt) => {
                const selected = (opt.id ?? null) === machine;
                return (
                  <DropdownMenuItem
                    key={opt.id ?? "self"}
                    data-oc-new-session-machine={opt.id ?? "self"}
                    disabled={!opt.online}
                    onSelect={(event) => {
                      event.preventDefault();
                      selectMachine(opt.id);
                    }}
                  >
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {selected ? <Check className="size-3.5 text-[var(--border-selected)]" /> : null}
                    </span>
                    {opt.self ? (
                      <Monitor className="size-3.5 shrink-0 text-[var(--text-weak)]" />
                    ) : (
                      <Laptop className="size-3.5 shrink-0 text-[var(--text-weak)]" />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {opt.name}
                      {opt.self ? " (this machine)" : ""}
                    </span>
                    {!opt.online && (
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">offline</span>
                    )}
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-[10px] font-normal tracking-wide text-[var(--text-weaker)] uppercase">
                Folder{targetMachine ? ` on ${targetMachine.name}` : ""}
              </DropdownMenuLabel>
            </>
          )}
          {folders.map((directory) => (
            <DropdownMenuItem
              key={directory}
              data-oc-new-session-folder={directory}
              onSelect={() => startInFolder(directory)}
            >
              <Folder className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                {directory === home ? "~" : directory}
              </span>
            </DropdownMenuItem>
          ))}
          {paired && folders.length === 0 && (
            <DropdownMenuItem disabled data-oc-new-session-no-folders>
              <span className="text-[11px] text-[var(--text-weaker)]">No folders on this machine yet</span>
            </DropdownMenuItem>
          )}
          {(folders.length > 0 || paired) && <DropdownMenuSeparator />}
          <DropdownMenuItem data-oc-new-session-browse onSelect={() => setPickerOpen(true)}>
            <FolderOpen className="size-3.5 shrink-0" />
            <span>Browse…</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {pickerOpen && (
        <Target
          id="directory.picker"
          machine={machine}
          location={(workspaceForSelected ?? currentDirectory) ?? undefined}
          home={home}
          project={(workspaceForSelected ?? currentDirectory) ?? undefined}
          currentDirectory={(workspaceForSelected ?? currentDirectory) ?? undefined}
          onPick={(directory: string) => {
            setPickerOpen(false);
            startInFolder(directory);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
