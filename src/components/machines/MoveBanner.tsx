import { useState } from "react";
import { ArrowRight, RefreshCw, Undo2 } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import { machineOfSession, reclaimSession, useMachine, useMachines, useMovedMark } from "../../lib/machines";
import { selectSession } from "../../store";
import { notify } from "../../lib/notify";
import { Button } from "../ui/button";

/**
 * Banner on a session whose source copy was moved away:
 * "Moved to <machine>" with Open there / Take back.
 * Targets: `session.moveBanner`.
 */
export function MoveBanner({ sessionID }: { sessionID: string }) {
  const mark = useMovedMark(sessionID);
  const { self, machines } = useMachines();
  const movedTo = mark?.movedTo ?? null;
  const machine = useMachine(movedTo);
  const displayedMachine = machineOfSession(sessionID) ?? self?.id ?? null;
  const displayedIsLocalSource = !!self && displayedMachine === self.id;
  const [busy, setBusy] = useState(false);

  if (!mark) return null;
  if (!movedTo) {
    if (!mark.movedFrom) return null;
    const from = machines.find((m) => m.id === mark.movedFrom);
    return (
      <div
        data-oc-moved-from-banner
        className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-weak-base)] bg-[var(--surface-base)] px-3 py-1.5 text-[11px] text-[var(--text-weak)]"
      >
        <span>Moved from {from?.name ?? mark.movedFrom.slice(0, 10)}.</span>
      </div>
    );
  }

  const name = machine?.name ?? machines.find((m) => m.id === movedTo)?.name ?? movedTo.slice(0, 10);

  const takeBack = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await reclaimSession(sessionID);
      notify({ title: `Took session back from ${name}` });
    } catch (err) {
      notify({
        title: "Could not take the session back",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-oc-moved-banner
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-weak-base)] bg-[var(--surface-interactive-weak)] px-3 py-1.5 text-[11px] text-[var(--text-strong)]"
    >
      <span>
        {displayedIsLocalSource ? (
          <>
            Moved to <strong className="font-medium">{name}</strong>.
          </>
        ) : (
          <>
            Moved from <strong className="font-medium">{self?.name ?? "this machine"}</strong> — showing{" "}
            {name}'s copy.
          </>
        )}
      </span>
      {displayedIsLocalSource && (
        <Button
          data-oc-move-open-there
          size="xs"
          variant="outline"
          onClick={() => void selectSession(sessionID)}
        >
          <ArrowRight /> Open there
        </Button>
      )}
      <Button
        data-oc-move-take-back
        size="xs"
        variant="outline"
        disabled={busy}
        title={`Restores this machine's old copy; newer changes on ${name} are not transferred`}
        onClick={() => void takeBack()}
      >
        {busy ? <RefreshCw className="animate-spin" /> : <Undo2 />}
        {busy ? "Taking back…" : "Take back"}
      </Button>
      <span data-oc-moved-warning className="basis-full text-[10px] text-[var(--text-weak)]">
        Take back restores this machine's old copy; newer changes on {name} are not transferred.
      </span>
    </div>
  );
}

autoRegister({
  "session.moveBanner": (p) => <MoveBanner sessionID={p.sessionID as string} />,
});
