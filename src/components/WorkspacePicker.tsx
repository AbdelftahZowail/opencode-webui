import { useState } from "react";
import { Check, Folder } from "lucide-react";
import { api, type LocationInfo, type ProjectInfo, type WorktreeCreateInput, type WorktreeRemoveInput } from "../api/client";
import {
  createWorktree,
  loadWorktrees,
  moveSessionToDirectory,
  refreshWorktrees,
  removeWorktree,
  useStore,
} from "../store";
import { Target } from "../extensions/registry";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Skeleton } from "./ui/skeleton";
import { machineOfSession } from "../lib/machines";

function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : path;
}

function projectName(p: ProjectInfo): string {
  const base = baseName(p.directory ?? p.canonical);
  return base && base !== "/" ? base : p.id;
}

export function WorkspacePicker({ sessionID }: { sessionID: string }) {
  const session = useStore((s) => s.sessions.find((x) => x.id === sessionID));
  const worktrees = useStore((s) => s.worktrees);
  const worktreesBusy = useStore((s) => s.worktreesBusy);
  const worktreesError = useStore((s) => s.worktreesError);
  const [location, setLocation] = useState<LocationInfo | null>(null);
  const [current, setCurrent] = useState<ProjectInfo | null>(null);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [loading, setLoading] = useState(false);

  const dir = session?.location.directory ?? location?.directory;
  // Preserve undefined (unknown owner) — never coerce it to local null.
  const machine = session?.machine ?? machineOfSession(sessionID);

  function refresh() {
    if (machine === undefined) {
      // Unknown owner: let the store surface the error, do not query local.
      void loadWorktrees(dir ?? null, machine);
      return;
    }
    setLoading(true);
    void Promise.all([api.locationInfo(machine), api.projectCurrent(machine), api.projectList(machine)])
      .then(([loc, cur, list]) => {
        setLocation(loc);
        setCurrent(cur);
        setProjects(list);
      })
      .catch(() => undefined)
      .finally(() => setLoading(false));
    // Worktrees are project-scoped, but the project is resolved from THIS
    // session's directory — never the engine's ambient location.
    void loadWorktrees(dir ?? null, machine);
  }

  return (
    <DropdownMenu onOpenChange={(open) => open && refresh()}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          title={dir}
          className="max-w-44 text-xs text-muted-foreground"
        >
          <Folder />
          {/* Below lg: icon-only so the session title keeps its room. */}
          <span className="hidden truncate font-mono lg:inline">{dir ? dir : "workspace"}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel>Location</DropdownMenuLabel>
        <div className="flex items-center gap-1.5 px-1.5 py-1 text-sm text-[var(--text-base)]">
          <Folder className="size-3.5 shrink-0 text-[var(--text-weak)]" />
          <span className="truncate font-mono text-xs">
            {location?.directory ?? dir ?? "…"}
          </span>
        </div>
        {location?.workspaceID && (
          <div className="px-1.5 pb-1 font-mono text-[11px] text-[var(--text-weaker)]">
            {location.workspaceID}
          </div>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Project</DropdownMenuLabel>
        {loading && projects.length === 0 ? (
          <div className="flex flex-col gap-1.5 px-1.5 py-1">
            <Skeleton className="h-6 w-full" />
            <Skeleton className="h-6 w-full" />
            <Skeleton className="h-6 w-3/4" />
          </div>
        ) : projects.length === 0 ? (
          <div className="px-1.5 py-1 text-xs text-[var(--text-weaker)]">No projects</div>
        ) : (
          projects.map((p) => {
            const active = current?.id === p.id;
            return (
              <DropdownMenuItem
                key={p.id}
                className="justify-between font-mono text-xs"
                onSelect={(e) => e.preventDefault()}
              >
                <span className="truncate">{projectName(p)}</span>
                {active && <Check className="size-3.5 text-[var(--text-interactive-base)]" />}
              </DropdownMenuItem>
            );
          })
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Worktrees</DropdownMenuLabel>
        <div className="px-1.5 pb-1" data-oc-workspace-worktrees>
          <Target
            id="worktree.panel"
            location={dir ?? null}
            worktrees={worktrees}
            busy={worktreesBusy}
            error={worktreesError}
            onCreate={(input: WorktreeCreateInput) => createWorktree(input, dir ?? null, machine)}
            onRemove={(input: WorktreeRemoveInput) => removeWorktree(input, dir ?? null, machine)}
            onRefresh={() => refreshWorktrees(dir ?? null, machine)}
            onUse={dir ? (target: string) => void moveSessionToDirectory(sessionID, target) : undefined}
          />
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
