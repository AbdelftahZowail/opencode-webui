import { useEffect, useState } from "react";
import { Archive, ArrowRightLeft, Download, EllipsisVertical, GitFork, Pencil, ShieldCheck } from "lucide-react";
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
import { machineOfSession, useMachines, useMovedMark } from "../lib/machines";
import "./machines/MoveDialog";

type SessionDialog = "rename" | "fork" | "compact" | "permissions" | "move" | null;

export function SessionMenu({ sessionID }: { sessionID: string }) {
  const session = useStore((s) => s.sessions.find((x) => x.id === sessionID));
  const { self, machines, paired } = useMachines();
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<SessionDialog>(null);
  const [moveTarget, setMoveTarget] = useState<string | null>(null);
  const mark = useMovedMark(sessionID);
  const sourceMachineID = machineOfSession(sessionID) ?? self?.id;
  const localSource = !!self && sourceMachineID === self.id;
  const canTakeBack = !!self && !localSource && mark?.movedTo === sourceMachineID;
  // Remote-owned sessions cannot start a move from this browser: the link's
  // deny list rejects /api/webui/machines/move on the owner. The one valid
  // remote-owned action here is taking a moved-away session back via reclaim.
  const moveTargets = localSource
    ? machines.filter((m) => m.id !== sourceMachineID)
    : canTakeBack && self
      ? [{ id: self.id, name: self.name, online: true, back: true }]
      : [];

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
          {paired && moveTargets.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-oc-move-menu>
                <ArrowRightLeft /> Move to…
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-56">
                {moveTargets.map((m) => (
                  <DropdownMenuItem
                    key={m.id}
                    data-oc-move-to={m.id}
                    disabled={!m.online}
                    onSelect={() => {
                      setMoveTarget(m.id);
                      setDialog("move");
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {"back" in m && m.back ? `Take back to ${m.name}` : `Move to ${m.name}`}
                    </span>
                    {!m.online && (
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">offline</span>
                    )}
                  </DropdownMenuItem>
                ))}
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
