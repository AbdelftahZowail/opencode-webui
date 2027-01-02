import { useMemo, useState, useSyncExternalStore } from "react";
import { Archive, ArchiveRestore, BellOff, Clock, Pin, PinOff, X } from "lucide-react";
import {
  deleteSession,
  prefetchSession,
  sessionHref,
  sessionOrSubagentsLive,
  useStore,
} from "../../store";
import {
  getContributions,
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
import { isSessionOffline, useMachines } from "../../lib/machines";
import { useLimitsState } from "../../lib/limits";
import { snoozePresets } from "../../lib/limits";
import { SnoozeDialog, snoozeChat, unsnoozeChat } from "./snooze";
// Side-effect: self-register the `machine.badge` target rendered below.
import "../machines/MachineBadge";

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
  /** Derived snoozed state (folded Snoozed group row). */
  snoozed?: boolean;
  snoozedUntil?: number;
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
  snoozed = false,
  snoozedUntil,
  onToggleSettle,
  machine,
  depth = 0,
}: SessionRowProps) {
  const version = useRegistryVersion();
  const limits = useLimitsState();
  const [snoozeDialogOpen, setSnoozeDialogOpen] = useState(false);
  const resetKnown =
    (typeof limits?.continuations[id]?.resetAt === "number" && (limits?.continuations[id]?.resetAt ?? 0) > Date.now()) ||
    Object.values(limits?.usage ?? {}).some((usage) =>
      (usage?.windows ?? []).some((w) => w.resetsAt && Date.parse(w.resetsAt) > Date.now()),
    );
  const extensionMenus = useMemo(
    () => getContributions<ContextMenuContribution>("contextMenu.session"),
    [version],
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { self } = useMachines();
  const offline = isSessionOffline(id);
  const machineID = machine ?? self?.id;
  const live = useStore((s) => sessionOrSubagentsLive(s, id));
  const waiting = useStore(
    (s) =>
      s.permissions.some((p) => p.sessionID === id) ||
      s.questions.some((q) => q.sessionID === id) ||
      s.forms.some((f) => f.sessionID === id),
  );
  const derivedUnseen = useSessionUnseen(id, updated);
  const unseen = unseenOverride ?? (!selected && !live && derivedUnseen);

  return (
    <>
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          data-oc-session-row
          data-oc-session-id={id}
          data-oc-session-title={title}
          data-oc-settled={settled ? "true" : "false"}
          data-oc-snoozed={snoozed ? "true" : "false"}
          data-oc-snoozed-until={snoozed && snoozedUntil ? String(snoozedUntil) : undefined}
          data-oc-session-depth={depth}
          data-oc-subagent-row={depth > 0 ? "true" : "false"}
          data-oc-session-machine={machine ?? undefined}
          data-oc-session-offline={offline ? "true" : "false"}
          className={`group relative mb-0.5 w-full min-w-0 max-w-full ${depth > 0 ? "pl-4" : ""} ${offline ? "opacity-55" : ""}`}
        >
          <a
            href={sessionHref(id)}
            title={offline ? `${title} — machine is offline` : title}
            aria-current={selected ? "page" : undefined}
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelect();
            }}
            onMouseEnter={() => prefetchSession(id)}
            onFocus={() => prefetchSession(id)}
            className={`block w-full min-w-0 max-w-full overflow-hidden rounded-md px-2 py-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 ${
              selected ? "bg-[var(--surface-raised-base)]" : "hover:bg-[var(--surface-base-hover)]"
            }`}
          >
            <div className="flex min-w-0 max-w-full items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{title}</span>
              <span
                data-oc-session-meta
                className="flex shrink-0 items-center gap-1.5 group-hover:invisible group-focus-within:invisible"
              >
                {quickSlot !== undefined && (
                  <span
                    data-oc-session-slot
                    className="shrink-0 text-center font-mono text-[10px] text-[var(--text-base)]"
                    title={`Quick slot ${quickSlot}`}
                  >
                    {quickSlot}
                  </span>
                )}
                {machineID ? <Target id="machine.badge" machineID={machineID} /> : null}
                {unseen && <SessionUnseenBadge updated={updated} />}
                {waiting ? (
                  <Badge
                    data-oc-session-waiting="true"
                    title="Waiting for your input"
                    className="shrink-0 border-transparent bg-[var(--surface-warning-base)] text-[var(--surface-warning-strong)]"
                  >
                    waiting
                  </Badge>
                ) : live ? (
                  <Badge
                    data-oc-session-run-state="running"
                    className="shrink-0 border-transparent bg-[var(--surface-success-base)] text-[var(--text-on-success-base)]"
                  >
                    run
                  </Badge>
                ) : null}
                <span data-oc-session-time className="shrink-0 text-[11px] text-[var(--text-base)]">
                  {timeAgo(updated)}
                </span>
              </span>
            </div>
            <div className="mt-0.5 flex min-w-0 max-w-full items-center text-xs text-[var(--text-base)]">
              <span
                data-oc-session-folder
                className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-base)]"
              >
                {folder === undefined ? id.slice(0, 12) : folder}
              </span>
            </div>
          </a>
          <div
            className={`invisible absolute top-1.5 right-2 z-10 flex items-center gap-0.5 rounded-md transition-colors group-hover:visible group-focus-within:visible ${
              selected ? "bg-[var(--surface-raised-base)]" : "bg-[var(--surface-base)] group-hover:bg-[var(--surface-base-hover)]"
            }`}
          >
            {onToggleSettle && (
              <button
                type="button"
                data-oc-session-settle
                data-settled={settled ? "true" : "false"}
                title={settled ? "Un-settle session" : "Settle session"}
                aria-label={settled ? `Un-settle ${title}` : `Settle ${title}`}
                onClick={() => onToggleSettle()}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-weak)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:ring-2 focus-visible:ring-ring/50"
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
                className={`inline-flex size-6 cursor-pointer items-center justify-center rounded-md outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:ring-2 focus-visible:ring-ring/50 ${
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
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[10px] text-[var(--text-on-critical-strong)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-on-critical-base)] focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={() => {
                    void deleteSession(id);
                  }}
                >
                  yes
                </button>
                <button
                  type="button"
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[10px] text-[var(--text-weak)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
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
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-weak)] outline-none transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-on-critical-base)] focus-visible:ring-2 focus-visible:ring-ring/50"
                onClick={() => setConfirmDelete(true)}
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-44" data-oc-session-menu={id}>
        {depth === 0 && (
          <>
            {snoozed && (
              <ContextMenuItem data-oc-context-unsnooze onSelect={() => void unsnoozeChat(id, title)}>
                <BellOff className="size-3.5" />
                Unsnooze
              </ContextMenuItem>
            )}
            <ContextMenuItem
              data-oc-context-snooze="1h"
              onSelect={() => void snoozeChat(id, title, snoozePresets().hour)}
            >
              <Clock className="size-3.5" /> Snooze 1 hour
            </ContextMenuItem>
            <ContextMenuItem
              data-oc-context-snooze="evening"
              onSelect={() => void snoozeChat(id, title, snoozePresets().evening)}
            >
              <Clock className="size-3.5" /> Snooze this evening
            </ContextMenuItem>
            <ContextMenuItem
              data-oc-context-snooze="morning"
              onSelect={() => void snoozeChat(id, title, snoozePresets().morning)}
            >
              <Clock className="size-3.5" /> Snooze tomorrow morning
            </ContextMenuItem>
            <ContextMenuItem
              data-oc-context-snooze="reset"
              disabled={!resetKnown}
              title={resetKnown ? "Snooze until the next known usage reset" : "No usage reset time is known"}
              onSelect={() => void snoozeChat(id, title, "reset")}
            >
              <Clock className="size-3.5" /> Until reset
            </ContextMenuItem>
            <ContextMenuItem data-oc-context-snooze="custom" onSelect={() => setSnoozeDialogOpen(true)}>
              <Clock className="size-3.5" /> Snooze until…
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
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
        {extensionMenus.length > 0 && (onToggleSettle || onTogglePin) ? <ContextMenuSeparator /> : null}
        {onToggleSettle && (
          <ContextMenuItem data-oc-context-settle onSelect={() => onToggleSettle()}>
            {settled ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
            {settled ? "Un-settle" : "Settle"}
          </ContextMenuItem>
        )}
        {onTogglePin && (
          <ContextMenuItem data-oc-context-pin onSelect={() => onTogglePin()}>
            {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            {pinned ? "Unpin" : "Pin to quick slot"}
          </ContextMenuItem>
        )}
        {(extensionMenus.length > 0 || onToggleSettle || onTogglePin) && <ContextMenuSeparator />}
        <ContextMenuItem data-oc-context-delete variant="destructive" onSelect={() => void deleteSession(id)}>
          <X className="size-3.5" />
          Delete session
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {depth === 0 && (
      <SnoozeDialog
        sessionID={id}
        title={title}
        open={snoozeDialogOpen}
        onOpenChange={setSnoozeDialogOpen}
      />
    )}
    </>
  );
}
