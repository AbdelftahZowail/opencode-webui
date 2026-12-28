import { useMemo, useState, useSyncExternalStore } from "react";
import { Archive, ArchiveRestore, Pin, PinOff, X } from "lucide-react";
import {
  deleteSession,
  prefetchSession,
  sessionHref,
  sessionOrSubagentsLive,
  useStore,
} from "../../store";
import {
  getContributions,
  hasTarget,
  subscribeRegistry,
  Target,
  type ContextMenuContribution,
} from "../../extensions/registry";
import { useSessionUnseen } from "../../lib/sessionActivity";
import { timeAgo } from "../ui";
import { Badge } from "@/components/ui/badge";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/context-menu";
import { SessionUnseenBadge } from "../SessionUnseenBadge";

export interface SessionRowProps {
  id: string;
  title: string;
  updated: number;
  selected: boolean;
  unseen?: boolean;
  quickSlot?: number;
  pinned?: boolean;
  onTogglePin?: () => void;
  onSelect: () => void;
  /** Folder name shown muted under the title. */
  folder?: string | null;
  /** Derived settled state (drives Un-settle and context-menu wording). */
  settled?: boolean;
  /** Toggle settle / un-settle; absent on rows that cannot be settled. */
  onToggleSettle?: () => void;
  /** Optional machine id from the session payload (rendered only if target exists). */
  machine?: string;
  /** Indentation depth for subagent rows. */
  depth?: number;
}

let registryVersion = 0;
const registryListeners = new Set<() => void>();
let registrySubscribed = false;
function subscribeRegistryVersion(cb: () => void) {
  if (!registrySubscribed) {
    registrySubscribed = true;
    subscribeRegistry(() => {
      registryVersion++;
      for (const listener of registryListeners) listener();
    });
  }
  registryListeners.add(cb);
  return () => registryListeners.delete(cb);
}
function useRegistryVersion(): number {
  return useSyncExternalStore(subscribeRegistryVersion, () => registryVersion, () => 0);
}

function MachineBadge({ machine }: { machine: string }) {
  const version = useRegistryVersion();
  const present = version >= 0 && hasTarget("machine.badge");
  if (!present) return null;
  return <Target id="machine.badge" machineID={machine} />;
}

export function SessionRow({
  id,
  title,
  updated,
  selected,
  unseen: unseenOverride,
  quickSlot,
  pinned = false,
  onTogglePin,
  onSelect,
  folder,
  settled = false,
  onToggleSettle,
  machine,
  depth = 0,
}: SessionRowProps) {
  const version = useRegistryVersion();
  const extensionMenus = useMemo(
    () => getContributions<ContextMenuContribution>("contextMenu.session"),
    [version],
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const live = useStore((s) => sessionOrSubagentsLive(s, id));
  const derivedUnseen = useSessionUnseen(id, updated);
  const unseen = unseenOverride ?? (!selected && !live && derivedUnseen);

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          data-oc-session-row
          data-oc-session-id={id}
          data-oc-session-title={title}
          data-oc-settled={settled ? "true" : "false"}
          data-oc-session-depth={depth}
          data-oc-subagent-row={depth > 0 ? "true" : "false"}
          className={`group relative mb-0.5 w-full min-w-0 max-w-full ${depth > 0 ? "pl-4" : ""}`}
        >
          <a
            href={sessionHref(id)}
            title={title}
            aria-current={selected ? "page" : undefined}
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelect();
            }}
            onMouseEnter={() => prefetchSession(id)}
            onFocus={() => prefetchSession(id)}
            className={`block w-full min-w-0 max-w-full overflow-hidden rounded-md px-2.5 py-2 pr-[5.75rem] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 ${
              selected ? "bg-[var(--surface-raised-base)]" : "hover:bg-[var(--surface-base-hover)]"
            }`}
          >
            <div className="flex min-w-0 max-w-full items-center gap-2">
              {quickSlot !== undefined && (
                <span
                  data-oc-session-slot
                  className="w-4 shrink-0 text-center font-mono text-[10px] text-[var(--text-base)]"
                  title={`Quick slot ${quickSlot}`}
                >
                  {quickSlot}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{title}</span>
              {machine ? <MachineBadge machine={machine} /> : null}
              {unseen && <SessionUnseenBadge updated={updated} />}
              {live && (
                <Badge
                  data-oc-session-run-state="running"
                  className="shrink-0 border-transparent bg-[var(--surface-success-base)] text-[var(--text-on-success-base)]"
                >
                  run
                </Badge>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 max-w-full items-center gap-2 text-xs text-[var(--text-base)]">
              <span
                data-oc-session-folder
                className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-base)]"
              >
                {folder === undefined ? id.slice(0, 12) : folder}
              </span>
              <span data-oc-session-time className="shrink-0 text-[11px] text-[var(--text-base)]">
                {timeAgo(updated)}
              </span>
            </div>
          </a>
          <div className="invisible absolute right-2 bottom-1.5 flex items-center gap-1 group-hover:visible group-focus-within:visible">
            {onToggleSettle && (
              <button
                type="button"
                data-oc-session-settle
                data-settled={settled ? "true" : "false"}
                title={settled ? "Un-settle session" : "Settle session"}
                aria-label={settled ? `Un-settle ${title}` : `Settle ${title}`}
                onClick={() => onToggleSettle()}
                className="cursor-pointer rounded-sm text-[var(--text-weak)] outline-none hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {settled ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
              </button>
            )}
            {onTogglePin && (
              <button
                type="button"
                title={pinned ? "Unpin session" : "Pin session (quick slot)"}
                aria-label={pinned ? `Unpin ${title}` : `Pin ${title}`}
                aria-pressed={pinned}
                data-oc-session-pin-toggle
                onClick={() => onTogglePin()}
                className={`cursor-pointer rounded-sm outline-none hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  pinned ? "text-[var(--text-interactive-base)]" : "text-[var(--text-weak)]"
                }`}
              >
                {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
              </button>
            )}
            {confirmDelete ? (
              <>
                <button
                  type="button"
                  className="cursor-pointer rounded-sm text-[var(--text-on-critical-strong)] outline-none hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-on-critical-base)] focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={() => {
                    void deleteSession(id);
                  }}
                >
                  yes
                </button>
                <button
                  type="button"
                  className="cursor-pointer rounded-sm text-[var(--text-weak)] outline-none hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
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
                className="cursor-pointer rounded-sm text-[var(--text-weak)] outline-none hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-on-critical-base)] focus-visible:ring-2 focus-visible:ring-ring/50"
                onClick={() => setConfirmDelete(true)}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-40" data-oc-session-menu={id}>
        {extensionMenus.map((item) => (
          <ContextMenuItem
            key={item.id}
            onSelect={() => {
              try {
                item.item.run({ sessionID: id });
              } catch (err) {
                console.error(`[extensions] contextMenu "${item.id}" crashed:`, err);
              }
            }}
          >
            {item.item.label}
          </ContextMenuItem>
        ))}
        {extensionMenus.length > 0 && onToggleSettle ? <ContextMenuSeparator /> : null}
        {onToggleSettle && (
          <ContextMenuItem data-oc-context-settle onSelect={() => onToggleSettle()}>
            {settled ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
            {settled ? "Un-settle" : "Settle"}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
