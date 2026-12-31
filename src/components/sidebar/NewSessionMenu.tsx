import { useMemo, useState } from "react";
import { ChevronDown, Folder, FolderOpen, Plus } from "lucide-react";
import { isDraftSession, newSessionHref, startDraftSession, useStore } from "../../store";
import { findHome } from "../../lib/workspaces";
import { Target } from "../../extensions/registry";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
  const [pickerOpen, setPickerOpen] = useState(false);
  const home = useMemo(() => findHome(sessions.map((s) => s.location?.directory)), [sessions]);
  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      const directory = s.location?.directory;
      if (directory) set.add(directory);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [sessions]);
  const currentDirectory = useMemo(() => {
    if (pending) return pending;
    if (!current || isDraftSession(current)) return null;
    const s = sessions.find((x) => x.id === current);
    if (s?.location?.directory) return s.location.directory;
    if (s?.parentID) return sessions.find((x) => x.id === s.parentID)?.location?.directory ?? null;
    return null;
  }, [pending, current, sessions]);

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
            startDraftSession(workspace ?? null);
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
            startDraftSession(workspace ?? null);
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
            aria-label="Choose workspace for new session"
            title={currentDirectory ? `New session in ${currentDirectory}` : "Choose workspace for new session"}
          >
            <ChevronDown className="size-3.5 max-md:size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="start" className="w-64">
          {folders.map((directory) => (
            <DropdownMenuItem
              key={directory}
              data-oc-new-session-folder={directory}
              onSelect={() => startDraftSession(directory)}
            >
              <Folder className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                {directory === home ? "~" : directory}
              </span>
            </DropdownMenuItem>
          ))}
          {folders.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem data-oc-new-session-browse onSelect={() => setPickerOpen(true)}>
            <FolderOpen className="size-3.5 shrink-0" />
            <span>Browse…</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {pickerOpen && (
        <Target
          id="directory.picker"
          location={currentDirectory ?? undefined}
          home={home}
          project={currentDirectory ?? undefined}
          currentDirectory={currentDirectory ?? undefined}
          onPick={(directory: string) => {
            setPickerOpen(false);
            startDraftSession(directory);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}
