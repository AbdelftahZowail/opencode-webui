import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRightLeft, RefreshCw } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import {
  bringBackSession,
  machineOfSession,
  reclaimSession,
  startMove,
  useMachines,
  useMovedMark,
} from "../../lib/machines";
import { notify } from "../../lib/notify";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { Switch } from "../ui/switch";
import { ErrorNote } from "../settings/shared";

export interface MoveDialogProps {
  sessionID: string;
  targetID?: string | null;
  onClose: () => void;
}

/**
 * "Move to <machine>" dialog: choose target, optional continue there + instruction.
 * Targets: `session.moveDialog`.
 */
export function MoveDialog({ sessionID, targetID, onClose }: MoveDialogProps) {
  const { self, machines, paired } = useMachines();
  const [to, setTo] = useState<string | null>(targetID ?? null);
  const [continueThere, setContinueThere] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!to && targetID) setTo(targetID);
  }, [targetID, to]);

  const mark = useMovedMark(sessionID);
  const sourceID = machineOfSession(sessionID) ?? self?.id ?? null;
  const localSource = !!self && sourceID === self.id;
  const canTakeBack = !!self && !localSource && mark?.movedTo === sourceID;
  const sourceName = sourceID ? (machines.find((m) => m.id === sourceID)?.name ?? sourceID.slice(0, 10)) : "another machine";
  const targets = localSource
    ? machines.filter((m) => m.id !== sourceID)
    : canTakeBack && self
      ? [{ id: self.id, name: self.name, online: true, via: null as string | null }]
      : [];
  const selected = targets.find((m) => m.id === to) ?? null;
  const takingBack = !!self && to === self.id && canTakeBack;
  const sourceOnline = machines.find((m) => m.id === sourceID)?.online === true;

  async function submit(bringBack = false) {
    if (!to || busy) return;
    if (to === sourceID) return;
    setBusy(true);
    setError(null);
    try {
      if (takingBack) {
        if (bringBack) {
          const res = await bringBackSession(sessionID);
          notify({
            title: res.waiting
              ? `Bringing session back from ${sourceName} after the current turn ends`
              : `Bringing session back from ${sourceName}`,
          });
        } else {
          await reclaimSession(sessionID);
          notify({ title: `Took the old copy back from ${sourceName}` });
        }
      } else {
        await startMove(sessionID, to, {
          continue: continueThere,
          instruction: continueThere && instruction.trim() ? instruction.trim() : undefined,
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent data-oc-move-dialog className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{takingBack ? "Bring session back" : "Move session to another machine"}</DialogTitle>
          <DialogDescription>
            {takingBack
              ? `Bring back moves newer messages and files from ${sourceName} to here. Use the old copy here leaves newer changes on ${sourceName} behind.`
              : "Sends the transcript, subagents and uncommitted files. A copy of the old side stays marked as moved away."}
          </DialogDescription>
        </DialogHeader>

        {!paired ? (
          <p className="text-xs text-[var(--text-weak)]">No other machine is paired yet.</p>
        ) : targets.length === 0 ? (
          <p className="text-xs text-[var(--text-weak)]">
            This session lives on {sourceName}. Start a move from that machine.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5" role="radiogroup" aria-label="Destination machine">
              {targets.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={to === m.id}
                  data-oc-move-target={m.id}
                  disabled={busy}
                  onClick={() => setTo(m.id)}
                  className={`flex w-full cursor-pointer items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors disabled:opacity-60 ${
                    to === m.id
                      ? "border-[var(--border-selected)] bg-[var(--surface-interactive-weak)]"
                      : "border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] hover:border-[var(--border-hover)]"
                  }`}
                >
                  <ArrowRightLeft className="size-3.5 shrink-0 text-[var(--text-weak)]" />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--text-strong)]">
                    {takingBack ? `Take back to ${m.name}` : `Move to ${m.name}`}
                  </span>
                  <span
                    className={`shrink-0 rounded-sm px-1 py-px font-mono text-[9px] uppercase tracking-wide ${
                      m.online
                        ? "bg-[var(--surface-success-weak)] text-[var(--surface-success-strong)]"
                        : "bg-[var(--surface-base)] text-[var(--text-weaker)]"
                    }`}
                  >
                    {m.online ? "online" : "offline"}
                  </span>
                  {m.via && (
                    <span className="shrink-0 text-[10px] text-[var(--text-weaker)]">via relay</span>
                  )}
                </button>
              ))}
            </div>
            {selected && !selected.online && (
              <p className="flex items-start gap-1.5 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2 py-1.5 text-[11px] text-[var(--surface-warning-strong)]">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                This machine is offline right now; the move will fail at preflight until it is back.
              </p>
            )}
            {takingBack && !sourceOnline && (
              <p className="flex items-start gap-1.5 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2 py-1.5 text-[11px] text-[var(--surface-warning-strong)]">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                Bring back needs {sourceName} online; use the old copy here.
              </p>
            )}

            {!takingBack && (
            <div className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-2.5">
              <label className="flex items-center justify-between gap-2 text-xs text-[var(--text-strong)]">
                <span>
                  Continue there
                  <span className="block text-[11px] font-normal text-[var(--text-weaker)]">
                    Post a follow-up prompt on the destination after the move.
                  </span>
                </span>
                <Switch
                  data-oc-move-continue
                  checked={continueThere}
                  disabled={busy}
                  onCheckedChange={setContinueThere}
                />
              </label>
              {continueThere && (
                <Textarea
                  data-oc-move-instruction
                  aria-label="Continuation instruction"
                  value={instruction}
                  disabled={busy}
                  onChange={(e) => setInstruction(e.target.value)}
                  placeholder="Optional instruction (default: briefly say what was in flight, then continue)"
                  rows={3}
                  className="text-xs"
                />
              )}
            </div>
            )}
            {error && <div data-oc-move-error><ErrorNote message={error} /></div>}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {takingBack && (
            <Button
              data-oc-move-take-back
              variant="outline"
              disabled={busy || !selected}
              onClick={() => void submit(false)}
            >
              Use the old copy here
            </Button>
          )}
          <Button
            data-oc-move-start
            disabled={busy || !to || !selected || (takingBack && !sourceOnline)}
            onClick={() => void submit(takingBack)}
          >
            {busy ? <RefreshCw className="animate-spin" /> : <ArrowRightLeft />}
            {busy
              ? takingBack
                ? "Bringing back…"
                : "Starting…"
              : takingBack
                ? "Bring back"
                : selected
                  ? `Move to ${selected.name}`
                  : "Move"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

autoRegister({
  "session.moveDialog": (p) => (
    <MoveDialog
      sessionID={p.sessionID as string}
      targetID={(p.targetID as string | null | undefined) ?? null}
      onClose={p.onClose as () => void}
    />
  ),
});
