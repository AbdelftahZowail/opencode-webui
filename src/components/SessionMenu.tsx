import { useEffect, useState } from "react";
import { Archive, ArrowRightLeft, BellOff, Clock, Download, EllipsisVertical, GitFork, Pencil, ShieldCheck } from "lucide-react";
import {
  compactSession,
  deleteSavedPermission,
  exportSession,
  forkSession,
  listSavedPermissions,
  loadSessionDetail,
  renameSession,
  selectSession,
  updateSessionPermissionRules,
  useStore,
} from "../store";
import type { SessionExportData } from "../api/client";
import type { PermissionRuleset, PermissionSavedInfo } from "../api/types";
import { notify } from "../lib/notify";
import { snoozePresets, useLimitsState } from "../lib/limits";
import { useSessionFlags } from "./sidebar/sessionFlags";
import { SnoozeDialog, snoozeChat, unsnoozeChat } from "./sidebar/snooze";
import { Button } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Target } from "../extensions/registry";
// Side-effect import: PermissionRulesEditor self-registers the
// `permission.rulesEditor` target (rendered through <Target> below), so its
// module must evaluate here.
import "./PermissionRulesEditor";
import {
  bringBackSession,
  machineOfSession,
  reclaimSession,
  useMachines,
  useMovedMark,
} from "../lib/machines";
import "./machines/MoveDialog";

type SessionDialog = "rename" | "fork" | "compact" | "permissions" | "move" | null;

export function SessionMenu({ sessionID }: { sessionID: string }) {
  const session = useStore((s) => s.sessions.find((x) => x.id === sessionID));
  const { self, machines, paired } = useMachines();
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<SessionDialog>(null);
  const [snoozeDialogOpen, setSnoozeDialogOpen] = useState(false);
  const flags = useSessionFlags();
  const limits = useLimitsState();
  const snoozedUntil = flags[sessionID]?.snoozedUntil;
  const snoozed = typeof snoozedUntil === "number" && snoozedUntil > Date.now();
  const resetKnown =
    (typeof limits?.continuations[sessionID]?.resetAt === "number" &&
      (limits?.continuations[sessionID]?.resetAt ?? 0) > Date.now()) ||
    Object.values(limits?.usage ?? {}).some((usage) =>
      (usage?.windows ?? []).some((w) => w.resetsAt && Date.parse(w.resetsAt) > Date.now()),
    );
  const [moveTarget, setMoveTarget] = useState<string | null>(null);
  const mark = useMovedMark(sessionID);
  const sourceMachineID = machineOfSession(sessionID) ?? self?.id;
  const localSource = !!self && sourceMachineID === self.id;
  const movedAwayTo = mark?.movedTo ?? null;
  const holder = movedAwayTo ? (machines.find((m) => m.id === movedAwayTo) ?? null) : null;
  const holderName = holder?.name ?? movedAwayTo?.slice(0, 10) ?? "the other machine";
  const holderOnline = holder?.online === true;
  // Remote-owned sessions cannot start a move from this browser: the link's
  // deny list rejects /api/webui/machines/move on the owner. The one valid
  // remote-owned action here is bringing a moved-away session back.
  const moveTargets = localSource ? machines.filter((m) => m.id !== sourceMachineID) : [];
  const [busyAction, setBusyAction] = useState<"bring" | "old" | null>(null);

  const bringBack = async () => {
    if (busyAction) return;
    setBusyAction("bring");
    setMenuOpen(false);
    try {
      const res = await bringBackSession(sessionID);
      notify({
        title: res.waiting
          ? `Bringing session back from ${holderName} after the current turn ends`
          : `Bringing session back from ${holderName}`,
      });
    } catch (err) {
      notify({
        title: "Could not bring the session back",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const useOldCopy = async () => {
    if (busyAction) return;
    setBusyAction("old");
    setMenuOpen(false);
    try {
      await reclaimSession(sessionID);
      notify({ title: `Took the old copy back from ${holderName}` });
    } catch (err) {
      notify({
        title: "Could not use the old copy",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" title="Session actions">
            <EllipsisVertical />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onSelect={() => setDialog("rename")}>
            <Pencil /> Rename…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog("fork")}>
            <GitFork /> Fork…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void downloadTranscript(sessionID)}>
            <Download /> Export
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-oc-snooze-menu>
              <Clock /> Snooze
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-56">
              {snoozed && (
                <DropdownMenuItem
                  data-oc-menu-unsnooze
                  onSelect={() => void unsnoozeChat(sessionID, session?.title ?? "Untitled session")}
                >
                  <BellOff /> Unsnooze
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                data-oc-menu-snooze="1h"
                onSelect={() =>
                  void snoozeChat(sessionID, session?.title ?? "Untitled session", snoozePresets().hour)
                }
              >
                <Clock /> 1 hour
              </DropdownMenuItem>
              <DropdownMenuItem
                data-oc-menu-snooze="evening"
                onSelect={() =>
                  void snoozeChat(sessionID, session?.title ?? "Untitled session", snoozePresets().evening)
                }
              >
                <Clock /> This evening
              </DropdownMenuItem>
              <DropdownMenuItem
                data-oc-menu-snooze="morning"
                onSelect={() =>
                  void snoozeChat(sessionID, session?.title ?? "Untitled session", snoozePresets().morning)
                }
              >
                <Clock /> Tomorrow morning
              </DropdownMenuItem>
              <DropdownMenuItem
                data-oc-menu-snooze="reset"
                disabled={!resetKnown}
                onSelect={() =>
                  void snoozeChat(sessionID, session?.title ?? "Untitled session", "reset")
                }
              >
                <Clock /> Until reset
              </DropdownMenuItem>
              <DropdownMenuItem data-oc-menu-snooze="custom" onSelect={() => setSnoozeDialogOpen(true)}>
                <Clock /> Own time…
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {paired && (movedAwayTo || moveTargets.length > 0) && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-oc-move-menu>
                <ArrowRightLeft /> {movedAwayTo ? "Bring back…" : "Move to…"}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-64">
                {movedAwayTo ? (
                  <>
                    {holderOnline ? (
                      <DropdownMenuItem
                        data-oc-move-to={self?.id ?? ""}
                        data-oc-move-bring-back
                        disabled={busyAction !== null}
                        onSelect={() => void bringBack()}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span>Bring back</span>
                          <span className="text-[10px] text-[var(--text-weaker)]">
                            Move newer messages and files from {holderName} to here.
                          </span>
                        </span>
                      </DropdownMenuItem>
                    ) : (
                      <div className="px-2 py-1.5 text-[11px] text-[var(--text-weaker)]">
                        Bring back needs {holderName} online.
                      </div>
                    )}
                    <DropdownMenuItem
                      data-oc-move-use-old
                      disabled={busyAction !== null}
                      onSelect={() => void useOldCopy()}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span>Use the old copy here</span>
                        <span className="text-[10px] text-[var(--text-weaker)]">
                          Newer messages and files on {holderName} stay there.
                        </span>
                      </span>
                    </DropdownMenuItem>
                  </>
                ) : (
                  moveTargets.map((m) => (
                    <DropdownMenuItem
                      key={m.id}
                      data-oc-move-to={m.id}
                      disabled={!m.online}
                      onSelect={() => {
                        setMoveTarget(m.id);
                        setDialog("move");
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">Move to {m.name}</span>
                      {!m.online && (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">offline</span>
                      )}
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog("compact")}>
            <Archive /> Compact
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog("permissions")}>
            <ShieldCheck /> Permission rules…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog === "rename" && (
        <RenameDialog sessionID={sessionID} initialTitle={session?.title ?? ""} onClose={() => setDialog(null)} />
      )}
      {dialog === "fork" && <ForkDialog sessionID={sessionID} onClose={() => setDialog(null)} />}
      {dialog === "compact" && <CompactDialog sessionID={sessionID} onClose={() => setDialog(null)} />}
      {dialog === "permissions" && (
        <PermissionRulesDialog sessionID={sessionID} onClose={() => setDialog(null)} />
      )}
      {dialog === "move" && moveTarget && (
        <Target
          id="session.moveDialog"
          sessionID={sessionID}
          targetID={moveTarget}
          onClose={() => {
            setDialog(null);
            setMoveTarget(null);
          }}
        />
      )}
      <SnoozeDialog
        sessionID={sessionID}
        title={session?.title ?? "Untitled session"}
        open={snoozeDialogOpen}
        onOpenChange={setSnoozeDialogOpen}
      />
    </>
  );
}

/**
 * Session-scoped permission rules. The engine evaluates them AFTER the
 * agent's own rules and the LAST matching rule wins, so the editor is
 * order-aware. Replace semantics: the PUT sends the whole ruleset. The
 * authoritative copy is re-read from the session afterwards (there is no
 * `session.updated` event for a rules change).
 */
function PermissionRulesDialog({ sessionID, onClose }: { sessionID: string; onClose: () => void }) {
  const rules = useStore((s) => s.sessionDetails[sessionID]?.permissions);
  const projectID = useStore(
    (s) => s.sessionDetails[sessionID]?.projectID ?? s.sessions.find((x) => x.id === sessionID)?.projectID,
  );
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<PermissionSavedInfo[] | null>(null);

  useEffect(() => {
    void loadSessionDetail(sessionID);
  }, [sessionID]);

  const refreshSaved = () => {
    void listSavedPermissions(projectID)
      .then(setSaved)
      .catch(() => setSaved(null));
  };
  useEffect(refreshSaved, [projectID]);

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Permission rules</DialogTitle>
          <DialogDescription>
            Session-scoped. Evaluated after the agent's own rules — the last matching rule wins.
          </DialogDescription>
        </DialogHeader>
        <Target
          id="permission.rulesEditor"
          rules={rules ?? []}
          onSave={(next: PermissionRuleset) => {
            setBusy(true);
            void updateSessionPermissionRules(sessionID, next)
              .then(() => onClose())
              .finally(() => setBusy(false));
          }}
          onCancel={onClose}
        />

        {/* What "always" replies have persisted for this project. Ordered like
            the ruleset (last match wins) and removable one by one. */}
        {saved && saved.length > 0 && (
          <section className="space-y-1.5 rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-3">
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">
              Always allowed in this project
            </h4>
            {saved.map((rule) => (
              <div key={rule.id} className="flex items-center gap-2 font-mono text-[11px]">
                <span className="min-w-0 flex-1 truncate text-[var(--text-base)]">
                  {rule.action} → {rule.resource}
                </span>
                <button
                  type="button"
                  title="Remove this saved permission"
                  className="shrink-0 cursor-pointer rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:text-[var(--surface-critical-strong)]"
                  onClick={() => {
                    void deleteSavedPermission(rule.id)
                      .then(refreshSaved)
                      .catch(() => undefined);
                  }}
                >
                  remove
                </button>
              </div>
            ))}
          </section>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RenameDialog({ sessionID, initialTitle, onClose }: { sessionID: string; initialTitle: string; onClose: () => void }) {
  const [title, setTitle] = useState(initialTitle);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await renameSession(sessionID, trimmed);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rename session</DialogTitle>
          <DialogDescription>Give this session a new title.</DialogDescription>
        </DialogHeader>
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
          placeholder="Untitled session"
          autoFocus
        />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={busy}>Cancel</Button>
          </DialogClose>
          <Button onClick={() => void submit()} disabled={busy || !title.trim()}>Rename</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ForkDialog({ sessionID, onClose }: { sessionID: string; onClose: () => void }) {
  const [boundary, setBoundary] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const id = await forkSession(
        sessionID,
        boundary.trim() ? { type: "before", messageID: boundary.trim() } : { type: "through" },
      );
      await selectSession(id);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Fork session</DialogTitle>
          <DialogDescription>
            Copies the conversation into a new session. Leave the boundary empty to fork the full session.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={boundary}
          onChange={(e) => setBoundary(e.target.value)}
          placeholder="Boundary message ID (msg_…) — empty forks the full session"
          rows={3}
          autoFocus
        />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={busy}>Cancel</Button>
          </DialogClose>
          <Button onClick={() => void submit()} disabled={busy}>Fork</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CompactDialog({ sessionID, onClose }: { sessionID: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await compactSession(sessionID, "steer");
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Compact session</DialogTitle>
          <DialogDescription>
            Summarizes the conversation so far into a single compact message so the agent can keep going with full context.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={busy}>Cancel</Button>
          </DialogClose>
          <Button onClick={() => void submit()} disabled={busy}>Compact</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Fetch a session transcript and trigger a markdown download. */
export async function downloadTranscript(sessionID: string) {
  try {
    const data = await exportSession(sessionID);
    const blob = new Blob([formatTranscript(data)], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `session-${sessionID.slice(0, 8)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    // Never fail silently: a swallowed error here looks exactly like a button
    // that does nothing.
    console.warn("session export failed:", err);
    notify({
      title: "Export failed",
      description: err instanceof Error ? err.message : String(err),
      variant: "destructive",
    });
  }
}

export function formatTranscript(data: SessionExportData): string {
  const { info, messages } = data;
  const lines: string[] = [`# ${info.title || "Untitled session"}`, ""];
  lines.push(`Session \`${info.id}\` · exported ${new Date(info.time.created).toISOString()}`, "");
  for (const msg of messages) {
    if (msg.type === "assistant") {
      lines.push(`## assistant`, "");
      for (const part of msg.content) {
        if (part.type === "text" && part.text) {
          lines.push(part.text, "");
        } else if (part.type === "reasoning" && part.text) {
          lines.push("```reasoning", part.text, "```", "");
        } else if (part.type === "tool") {
          lines.push(`> tool: \`${part.name}\` (\`${part.id}\`)`, "");
        }
      }
    } else if ("text" in msg && typeof msg.text === "string" && msg.text) {
      lines.push(`## ${msg.type}`, "", msg.text, "");
    } else if (msg.type === "shell") {
      lines.push(`## shell`, "", `> \`${msg.command}\``, "");
    }
  }
  return lines.join("\n");
}
