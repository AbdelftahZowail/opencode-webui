import { useEffect, useState } from "react";
import { BarChart3, Bug, MoreHorizontal, Puzzle, QrCode } from "lucide-react";
import { openDebug, openPair, useStore } from "../../store";
import { registerPoller } from "../../lib/scheduler";
import { getContributions, subscribeRegistry, type PageContribution } from "../../extensions/registry";
import { openSettings } from "../settings/SettingsDialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

const EXT_NAVIGATE_EVENT = "webui:navigate";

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
    <span className="font-mono text-[10px] text-[var(--text-weak)]" title={title}>
      {label}
    </span>
  );
}

export function SidebarMoreMenu({ collapsed = false }: { collapsed?: boolean }) {
  const [, setRegistryVersion] = useState(0);
  const updateAvailable = useStore(
    (s) => s.updateCheck?.updateAvailable === true || s.updateNotice?.state === "available",
  );
  useEffect(() => subscribeRegistry(() => setRegistryVersion((v) => v + 1)), []);
  const pages = getContributions<PageContribution>("pages");

  const navigate = (path: string) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new Event(EXT_NAVIGATE_EVENT));
  };

  const triggerCls = collapsed
    ? "relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-base)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10"
    : "relative inline-flex min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 py-1 text-[11px] text-[var(--text-base)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 group-data-[icon-only=true]:size-8 group-data-[icon-only=true]:justify-center group-data-[icon-only=true]:gap-0 group-data-[icon-only=true]:px-0 max-md:min-h-10 max-md:min-w-10 max-md:justify-center max-md:px-1";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-oc-footer-more
          aria-label="More sidebar actions"
          title="More"
          className={triggerCls}
        >
          <MoreHorizontal className="size-4 shrink-0" />
          {!collapsed && <span className="group-data-[icon-only=true]:hidden">More</span>}
          {updateAvailable && (
            <span
              data-oc-footer-update-dot
              aria-label="Update available"
              title="Update available"
              className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-[var(--surface-brand-base)]"
            />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align={collapsed ? "start" : "end"} className="w-56 max-w-[calc(100vw-1rem)]">
        {updateAvailable && (
          <>
            <DropdownMenuItem data-oc-more-update onSelect={() => openSettings("about")}>
              <span className="size-1.5 rounded-full bg-[var(--surface-brand-base)]" />
              <span>Update available</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem data-oc-more-item="stats" onSelect={() => navigate("/stats")}>
          <BarChart3 className="size-3.5" />
          <span>Stats</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-oc-more-item="debug" onSelect={() => openDebug()}>
          <Bug className="size-3.5" />
          <span>Debug</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-oc-more-item="pair" onSelect={() => openPair()}>
          <QrCode className="size-3.5" />
          <span>Pair</span>
        </DropdownMenuItem>
        {pages.map((page) => (
          <DropdownMenuItem
            key={page.id}
            data-oc-more-item={`page-${page.id}`}
            onSelect={() => navigate(`/ext/${page.id}`)}
          >
            <Puzzle className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">{page.item.title}</span>
            {typeof page.item.badge === "number" && page.item.badge > 0 && (
              <span
                data-oc-more-page-badge={page.id}
                aria-label={`${page.item.badge} open`}
                title={`${page.item.badge} open`}
                className="shrink-0 tabular-nums text-[11px] text-[var(--text-weak)]"
              >
                {page.item.badge}
              </span>
            )}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel data-oc-more-version className="flex items-center justify-between gap-2 py-1 font-normal">
          <WebUIVersion />
        </DropdownMenuLabel>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
