import { useEffect, useMemo, useState } from "react";
import { ArrowRight, RefreshCw, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import { cancelMove, startMove, useMachines, useMoves, type Move } from "../../lib/machines";
import {
  describeMove,
  formatMoveBytes,
  machineDisplayName,
  type MoveCardContext,
} from "../../lib/moveCard";
import { notify } from "../../lib/notify";
import { loadSessionDetail, selectSession, useStore } from "../../store";
import { Button } from "../ui/button";

const TERMINAL = new Set(["done", "failed", "cancelled"]);

/**
 * Progress and result card for moves, plus notices for agent-made moves.
 * Targets: `move.notices`.
 */
export function MoveNotices() {
  const raw = useMoves();
  const moves = raw as Move[];
  const { self, machines } = useMachines();
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [canceling, setCanceling] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const sessions = useStore((s) => s.sessions);
  const sessionDetails = useStore((s) => s.sessionDetails);

  const names = useMemo(() => {
    const map = new Map<string, string>();
    if (self) map.set(self.id, self.name);
    for (const m of machines) map.set(m.id, m.name);
    return map;
  }, [self, machines]);

  const titles = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sessions) if (s.title && s.title.trim()) map.set(s.id, s.title.trim());
    for (const [id, s] of Object.entries(sessionDetails)) {
      if (s.title && s.title.trim()) map.set(id, s.title.trim());
    }
    return map;
  }, [sessions, sessionDetails]);

  const nameFor = (m: Move) => machineDisplayName(m.to, m.toName, names, "the other machine");
  const fromNameFor = (m: Move) =>
    machineDisplayName(m.from, m.fromName, names, m.role === "source" ? "this machine" : "the other machine");
  const titleFor = (m: Move) => titles.get(m.sessionID) ?? "this chat";
  const contextFor = (m: Move): MoveCardContext => ({
    chatTitle: titleFor(m),
    fromName: fromNameFor(m),
    toName: nameFor(m),
  });
  const infoFor = (m: Move) => describeMove(m, contextFor(m));

  const active = moves.filter((m) => !TERMINAL.has(m.step));
  const outcomes = moves.filter(
    (m) =>
      m.by !== "agent" &&
      TERMINAL.has(m.step) &&
      !dismissed.has(m.moveID) &&
      Date.now() - (m.updatedAt ?? 0) < 10 * 60_000 &&
      (m.step === "failed" ||
        (m.step === "done" && (infoFor(m).stayed.length > 0 || infoFor(m).olderCopies.length > 0))),
  );
  const agentDone = moves.filter(
    (m) => m.by === "agent" && TERMINAL.has(m.step) && !dismissed.has(m.moveID) && Date.now() - (m.updatedAt ?? 0) < 10 * 60_000,
  );

  // Resolve a chat title for moves whose session is outside the current list.
  const visibleSessionIDs = useMemo(() => {
    const ids = new Set<string>();
    for (const m of [...active, ...outcomes, ...agentDone]) ids.add(m.sessionID);
    return [...ids];
  }, [active, outcomes, agentDone]);
  useEffect(() => {
    for (const id of visibleSessionIDs) {
      if (!titles.has(id)) void loadSessionDetail(id);
    }
  }, [visibleSessionIDs, titles]);

  if (active.length === 0 && outcomes.length === 0 && agentDone.length === 0) return null;

  const cancel = async (moveID: string) => {
    setCanceling(moveID);
    try {
      await cancelMove(moveID);
    } catch (err) {
      notify({
        title: "Could not cancel the move",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setCanceling(null);
    }
  };

  const tryAgain = async (m: Move) => {
    setRetrying(m.moveID);
    try {
      await startMove(m.sessionID, m.to, {
        continue: m.continue,
        ...(m.instruction !== undefined ? { instruction: m.instruction } : {}),
      });
      setDismissed((prev) => new Set(prev).add(m.moveID));
    } catch (err) {
      notify({
        title: "Could not try the move again",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setRetrying(null);
    }
  };

  return (
    <div
      data-oc-move-notices
      className="pointer-events-none fixed right-4 bottom-20 z-40 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2"
    >
      {active.map((m) => {
        const info = infoFor(m);
        const pct = Math.max(0, Math.min(100, typeof m.progress === "number" ? m.progress : 0));
        const bytes =
          typeof m.bytesTotal === "number" && m.bytesTotal > 0
            ? `${formatMoveBytes(m.bytesDone ?? 0)} / ${formatMoveBytes(m.bytesTotal)}`
            : null;
        return (
          <div
            key={m.moveID}
            role="status"
            aria-live="polite"
            data-oc-move-progress={m.moveID}
            data-oc-move-step={m.step}
            className="pointer-events-auto rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-2.5 text-xs text-[var(--text-base)] shadow-md"
          >
            <div className="flex items-center gap-2">
              <RefreshCw className="size-3.5 shrink-0 animate-spin text-[var(--text-interactive-base)]" />
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-strong)]">
                {info.title}
              </span>
              {m.cancelable && (
                <Button
                  data-oc-move-cancel={m.moveID}
                  size="xs"
                  variant="ghost"
                  disabled={canceling === m.moveID}
                  onClick={() => void cancel(m.moveID)}
                >
                  {canceling === m.moveID ? "Cancelling…" : "Cancel"}
                </Button>
              )}
            </div>
            <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--surface-base)]">
              <div
                className="h-full rounded-full bg-[var(--surface-brand-base)] transition-[width] duration-300"
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--text-weaker)]">
              <span data-oc-move-phase>{info.phase}</span>
              <span>{Math.round(pct)}%</span>
              {bytes && <span>{bytes}</span>}
            </div>
            {info.rawError && (
              <details className="mt-1 text-[10px] text-[var(--text-weak)]" data-oc-move-details>
                <summary className="cursor-pointer">Details</summary>
                <p className="mt-0.5 break-words">{info.rawError}</p>
              </details>
            )}
            {info.stayed.length > 0 && (
              <div className="mt-1 text-[10px] text-[var(--surface-warning-strong)]">
                <p>{info.stayedLabel}</p>
                <ul className="mt-0.5 list-disc pl-4">
                  {info.stayed.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })}
      {outcomes.map((m) => {
        const info = infoFor(m);
        return (
          <div
            key={m.moveID}
            role="status"
            data-oc-move-outcome={m.moveID}
            data-oc-move-outcome-step={m.step}
            className="pointer-events-auto rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-2.5 text-xs text-[var(--text-base)] shadow-md"
          >
            <div className="flex items-start gap-2">
              <span
                aria-hidden
                className={`mt-1 size-1.5 shrink-0 rounded-full ${
                  info.tone === "error"
                    ? "bg-[var(--surface-critical-strong)]"
                    : info.tone === "warning"
                      ? "bg-[var(--surface-warning-strong)]"
                      : "bg-[var(--surface-brand-base)]"
                }`}
              />
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-medium text-[var(--text-strong)]" data-oc-move-outcome-title>
                  {info.title}
                </p>
                {info.detail && (
                  <p className="mt-0.5 text-[10px] text-[var(--text-weak)]">{info.detail}</p>
                )}
                {info.rawError && (
                  <details className="mt-1 text-[10px] text-[var(--text-weak)]" data-oc-move-details>
                    <summary className="cursor-pointer">Details</summary>
                    <p className="mt-0.5 break-words" data-oc-move-outcome-error>
                      {info.rawError}
                    </p>
                  </details>
                )}
                {info.canRetry && (
                  <Button
                    data-oc-move-try-again={m.moveID}
                    size="xs"
                    variant="outline"
                    className="mt-1.5"
                    disabled={retrying === m.moveID}
                    onClick={() => void tryAgain(m)}
                  >
                    {retrying === m.moveID ? "Trying…" : "Try again"}
                  </Button>
                )}
                {info.stayed.length > 0 && (
                  <div className="mt-1 text-[10px] text-[var(--surface-warning-strong)]" data-oc-move-outcome-stayed>
                    <p>{info.stayedLabel}</p>
                    <ul className="mt-0.5 list-disc pl-4">
                      {info.stayed.map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {info.olderCopies.length > 0 && (
                  <div className="mt-1 text-[10px] text-[var(--text-weak)]" data-oc-move-outcome-older-copy>
                    <p>{info.olderCopiesLabel}</p>
                    <ul className="mt-0.5 list-disc pl-4">
                      {info.olderCopies.map((copy) => (
                        <li key={copy.sessionID} data-oc-move-older-copy={copy.sessionID}>
                          {copy.line}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
              <button
                type="button"
                data-oc-move-notice-dismiss={m.moveID}
                aria-label="Dismiss move notice"
                title="Dismiss"
                onClick={() => setDismissed((prev) => new Set(prev).add(m.moveID))}
                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
        );
      })}
      {agentDone.map((m) => {
        const info = infoFor(m);
        return (
          <div
            key={m.moveID}
            data-oc-move-agent-notice={m.moveID}
            className="pointer-events-auto rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-2.5 text-xs text-[var(--text-base)] shadow-md"
          >
            <div className="flex items-start gap-2">
              <span className="mt-1 size-1.5 shrink-0 rounded-full bg-[var(--surface-brand-base)]" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-medium text-[var(--text-strong)]">{info.title}</p>
                {info.detail && (
                  <p className="mt-0.5 text-[10px] text-[var(--text-weak)]">{info.detail}</p>
                )}
                {info.rawError && (
                  <details className="mt-1 text-[10px] text-[var(--text-weak)]" data-oc-move-details>
                    <summary className="cursor-pointer">Details</summary>
                    <p className="mt-0.5 break-words">{info.rawError}</p>
                  </details>
                )}
              </div>
              <button
                type="button"
                data-oc-move-notice-dismiss={m.moveID}
                aria-label="Dismiss move notice"
                title="Dismiss"
                onClick={() => setDismissed((prev) => new Set(prev).add(m.moveID))}
                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
              >
                <X className="size-3.5" />
              </button>
            </div>
            {info.canOpenSession && (
              <div className="mt-1.5 flex justify-end">
                <Button
                  data-oc-move-notice-open={m.moveID}
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void selectSession(m.sessionID);
                    setDismissed((prev) => new Set(prev).add(m.moveID));
                  }}
                >
                  Open session <ArrowRight />
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

autoRegister({
  "move.notices": () => <MoveNotices />,
});
