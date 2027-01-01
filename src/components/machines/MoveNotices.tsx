import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, RefreshCw, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import { cancelMove, useMachines, useMoves } from "../../lib/machines";
import { notify } from "../../lib/notify";
import { selectSession } from "../../store";
import { Button } from "../ui/button";

type MoveView = {
  moveID: string;
  sessionID: string;
  from: string;
  to: string;
  fromName?: string;
  toName?: string;
  step: string;
  progress?: number;
  error?: string;
  by?: "user" | "agent";
  role?: "source" | "destination";
  startedAt?: number;
  updatedAt?: number;
  cancelable?: boolean;
  phase?: string;
  bytesDone?: number;
  bytesTotal?: number;
  notTransferredSummary?: unknown;
  olderCopies?: Array<{ sessionID: string; originalID?: string; title: string; location: string | null; parentID?: string }>;
  notSent?: unknown;
};

const TERMINAL = new Set(["done", "failed", "cancelled"]);

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseStayedLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const match = /^(.*?):\s*(\d+)(?:\s*\[(.*)\])?$/.exec(trimmed);
  if (!match) return trimmed;
  const reason = match[1]!.trim();
  const count = Number(match[2]);
  const examples = match[3] ? ` (${match[3]})` : "";
  const files = count === 1 ? "1 file" : `${count} files`;
  if (/needs an encrypted link/i.test(reason)) {
    return `${files} stayed home because the link is not encrypted${examples}`;
  }
  return `${files} stayed home: ${reason}${examples}`;
}

function stayedHomeLines(m: MoveView): string[] {
  const raw = m.notTransferredSummary ?? m.notSent;
  if (!raw) return [];
  if (typeof raw === "string") {
    const line = parseStayedLine(raw);
    return line ? [line] : [];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        const line = parseStayedLine(item);
        if (line) out.push(line);
      } else if (item && typeof item === "object") {
        const o = item as { path?: unknown; reason?: unknown };
        const text = [o.reason, o.path].filter((x) => typeof x === "string" && x.length > 0).join(": ");
        if (text) out.push(text);
      }
    }
    return out;
  }
  if (typeof raw === "object") {
    const o = raw as { count?: unknown; files?: unknown; skipped?: unknown };
    const n = typeof o.count === "number" ? o.count : Array.isArray(o.files) ? o.files.length : Array.isArray(o.skipped) ? o.skipped.length : 0;
    if (n > 0) return [n === 1 ? "1 file stayed home" : `${n} files stayed home`];
  }
  return [];
}

function plainMoveError(m: MoveView): string {
  const err = (m.error ?? "").trim();
  if (/unencrypted link cannot carry repository history containing sensitive paths/i.test(err)) {
    const match = /sensitive paths:\s*(.*?)\.(?:\s|$)/i.exec(err);
    const paths = match?.[1]?.trim();
    return `This move was refused: the repository history contains ${
      paths ? `secret files (${paths})` : "secret files"
    }, and a link that is not encrypted cannot carry them. Connect over HTTPS or Tailscale and try again.`;
  }
  return err || "The move failed.";
}

/**
 * Progress cards for active moves and a visible notice for agent-made moves.
 * Targets: `move.notices`.
 */
export function MoveNotices() {
  const raw = useMoves();
  const moves = raw as unknown as MoveView[];
  const { machines } = useMachines();
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [canceling, setCanceling] = useState<string | null>(null);
  const prevSteps = useRef<Map<string, string> | null>(null);

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of machines) map.set(m.id, m.name);
    return map;
  }, [machines]);

  const nameFor = (m: MoveView) => m.toName || names.get(m.to) || m.to.slice(0, 10);
  const fromNameFor = (m: MoveView) => m.fromName || names.get(m.from) || m.from.slice(0, 10);

  // One-shot notifications on terminal transitions (not for the initial list).
  useEffect(() => {
    const current = new Map<string, string>();
    for (const m of moves) current.set(m.moveID, m.step);
    const prev = prevSteps.current;
    prevSteps.current = current;
    if (!prev) return;
    for (const m of moves) {
      const before = prev.get(m.moveID);
      if (before === undefined || before === m.step || !TERMINAL.has(m.step)) continue;
      if (m.by === "agent") continue; // agent moves get a persistent card below
      const incoming = m.role === "destination";
      if (m.step === "done") {
        notify({
          title: incoming
            ? `Session moved here from ${fromNameFor(m)}`
            : `Moved session to ${nameFor(m)}`,
        });
      } else if (m.step === "failed") {
        notify({
          title: incoming ? "Bringing the session here failed" : "Session move failed",
          description: m.error ?? undefined,
          variant: "destructive",
        });
      } else if (m.step === "cancelled") {
        notify({ title: incoming ? "Bringing the session here was cancelled" : "Session move cancelled" });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moves]);

  const active = moves.filter((m) => !TERMINAL.has(m.step));
  const outcomes = moves.filter(
    (m) =>
      m.by !== "agent" &&
      TERMINAL.has(m.step) &&
      !dismissed.has(m.moveID) &&
      Date.now() - (m.updatedAt ?? 0) < 10 * 60_000 &&
      (m.step === "failed" ||
        (m.step === "done" && (stayedHomeLines(m).length > 0 || (m.olderCopies?.length ?? 0) > 0))),
  );
  const agentDone = moves.filter(
    (m) => m.by === "agent" && TERMINAL.has(m.step) && !dismissed.has(m.moveID) && Date.now() - (m.updatedAt ?? 0) < 10 * 60_000,
  );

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

  return (
    <div
      data-oc-move-notices
      className="pointer-events-none fixed right-4 bottom-20 z-40 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2"
    >
      {active.map((m) => {
        const pct = Math.max(0, Math.min(100, typeof m.progress === "number" ? m.progress : 0));
        const bytes =
          typeof m.bytesTotal === "number" && m.bytesTotal > 0
            ? `${fmtBytes(m.bytesDone ?? 0)} / ${fmtBytes(m.bytesTotal)}`
            : null;
        const stayed = stayedHomeLines(m);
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
                {m.role === "destination"
                  ? `Bringing session from ${fromNameFor(m)}`
                  : `Moving session to ${nameFor(m)}`}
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
              <span data-oc-move-phase>{m.phase || m.step}</span>
              <span>{Math.round(pct)}%</span>
              {bytes && <span>{bytes}</span>}
            </div>
            {m.error && <p className="mt-1 text-[10px] text-[var(--surface-critical-strong)]">{plainMoveError(m)}</p>}
            {stayed.length > 0 && (
              <div className="mt-1 text-[10px] text-[var(--surface-warning-strong)]">
                <p>Files that stayed on {fromNameFor(m)}:</p>
                <ul className="mt-0.5 list-disc pl-4">
                  {stayed.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })}
      {outcomes.map((m) => {
        const incoming = m.role === "destination";
        const stayed = stayedHomeLines(m);
        const title =
          m.step === "failed"
            ? incoming
              ? `Bringing the session from ${fromNameFor(m)} was refused`
              : `Moving the session to ${nameFor(m)} was refused`
            : incoming
              ? `Session moved here from ${fromNameFor(m)}`
              : `Moved session to ${nameFor(m)}`;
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
                  m.step === "failed" ? "bg-[var(--surface-critical-strong)]" : "bg-[var(--surface-brand-base)]"
                }`}
              />
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-medium text-[var(--text-strong)]" data-oc-move-outcome-title>
                  {title}
                </p>
                {m.step === "failed" && (
                  <p className="mt-0.5 text-[10px] text-[var(--surface-critical-strong)]" data-oc-move-outcome-error>
                    {plainMoveError(m)}
                  </p>
                )}
                {stayed.length > 0 && (
                  <div className="mt-1 text-[10px] text-[var(--surface-warning-strong)]" data-oc-move-outcome-stayed>
                    <p>Files that stayed on {fromNameFor(m)}:</p>
                    <ul className="mt-0.5 list-disc pl-4">
                      {stayed.map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {(m.olderCopies?.length ?? 0) > 0 && (
                  <div className="mt-1 text-[10px] text-[var(--text-weak)]" data-oc-move-outcome-older-copy>
                    <p>The older copy had its own messages and was kept as its own chat:</p>
                    <ul className="mt-0.5 list-disc pl-4">
                      {m.olderCopies!.map((copy) => (
                        <li key={copy.sessionID} data-oc-move-older-copy={copy.sessionID}>
                          {copy.title} ({copy.sessionID})
                          {copy.location ? ` — ${copy.location}` : ""}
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
      {agentDone.map((m) => (
        <div
          key={m.moveID}
          data-oc-move-agent-notice={m.moveID}
          className="pointer-events-auto rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-2.5 text-xs text-[var(--text-base)] shadow-md"
        >
          <div className="flex items-start gap-2">
            <span className="mt-1 size-1.5 shrink-0 rounded-full bg-[var(--surface-brand-base)]" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-[12px] font-medium text-[var(--text-strong)]">
                {m.step === "done"
                  ? `An agent moved a session to ${nameFor(m)}`
                  : m.step === "failed"
                    ? "An agent's move failed"
                    : "An agent's move was cancelled"}
              </p>
              {m.error && <p className="mt-0.5 text-[10px] text-[var(--surface-critical-strong)]">{m.error}</p>}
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
          {m.step === "done" && (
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
      ))}
    </div>
  );
}

autoRegister({
  "move.notices": () => <MoveNotices />,
});
