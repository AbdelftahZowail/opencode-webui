import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight, ChevronUp, RefreshCw, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import {
  cancelMove,
  continueWithoutRestore,
  refreshMoves,
  retryMoveRestore,
  startMove,
  useMachines,
  useMoves,
  type Move,
} from "../../lib/machines";
import {
  describeMove,
  formatMoveBytes,
  loadClosedMoveIDs,
  MOVE_CLOSED_STORAGE_KEY,
  machineDisplayName,
  movePercent,
  resultCountsLabel,
  resultPriority,
  resultStays,
  saveClosedMoveIDs,
  type MoveCardContext,
  type MoveDescription,
} from "../../lib/moveCard";
import { notify } from "../../lib/notify";
import { loadSessionDetail, selectSession, useStore } from "../../store";
import { Button } from "../ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../ui/sheet";

const TERMINAL = new Set(["done", "failed", "cancelled"]);
const SUCCESS_HIDE_MS = 8_000;

/**
 * Single move card: running moves first, finished results grouped behind a
 * count. Targets: `move.notices`.
 */
export function MoveNotices() {
  const moves = useMoves() as Move[];
  const { self, machines } = useMachines();
  const [closed, setClosed] = useState<Set<string>>(() => loadClosedMoveIDs());
  const [expanded, setExpanded] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [phone, setPhone] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 639px)").matches,
  );
  const [canceling, setCanceling] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState<string | null>(null);
  const [continueAsk, setContinueAsk] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const lastSpoken = useRef("");
  const [tick, setTick] = useState(0);
  const sessions = useStore((s) => s.sessions);
  const sessionDetails = useStore((s) => s.sessionDetails);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const onChange = () => setPhone(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === MOVE_CLOSED_STORAGE_KEY) setClosed(loadClosedMoveIDs());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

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

  const closeMoves = (ids: Iterable<string>) => {
    const add = [...ids].filter(Boolean);
    if (add.length === 0) return;
    setClosed((prev) => {
      const next = new Set(prev);
      for (const id of add) next.add(id);
      saveClosedMoveIDs(next);
      return next;
    });
  };

  // A successful result hides itself after 8 s unless files stayed behind.
  useEffect(() => {
    const now = Date.now();
    const expired: string[] = [];
    let earliest = Infinity;
    for (const m of moves) {
      if (m.step !== "done" || closed.has(m.moveID) || resultStays(m)) continue;
      const at = (m.updatedAt ?? now) + SUCCESS_HIDE_MS;
      if (at <= now) expired.push(m.moveID);
      else earliest = Math.min(earliest, at);
    }
    if (expired.length > 0) {
      closeMoves(expired);
      return;
    }
    if (!Number.isFinite(earliest)) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(50, earliest - now + 25));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moves, closed, tick]);

  const now = Date.now();
  const active = moves
    .filter((m) => !TERMINAL.has(m.step))
    .slice()
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.moveID.localeCompare(b.moveID));
  const finished = moves
    .filter((m) => {
      if (!TERMINAL.has(m.step) || closed.has(m.moveID)) return false;
      if (m.step === "done" && !resultStays(m)) {
        return now - (m.updatedAt ?? now) < SUCCESS_HIDE_MS;
      }
      return true;
    })
    .slice()
    .sort(
      (a, b) =>
        resultPriority(a) - resultPriority(b) ||
        (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
        a.moveID.localeCompare(b.moveID),
    );

  const firstActive = active[0];
  const firstActiveInfo = firstActive ? infoFor(firstActive) : null;
  const firstActivePct = firstActive ? movePercent(firstActive) : 0;
  const firstActiveBucket = Math.floor(firstActivePct / 25);
  const firstActiveTitle = firstActiveInfo?.title ?? "";
  const firstActivePhase = firstActiveInfo?.phase ?? "";

  // Screen-reader progress announcement: only when the move, phase or 25 %
  // bucket changes — never on every byte/progress event.
  useEffect(() => {
    if (!firstActive) return;
    const key = `${firstActive.moveID}:${firstActivePhase}:${firstActiveBucket}`;
    if (lastSpoken.current === key) return;
    lastSpoken.current = key;
    setAnnouncement(`${firstActiveTitle}, ${firstActivePhase}, ${Math.round(firstActivePct)}%`);
  }, [firstActive, firstActiveTitle, firstActivePhase, firstActivePct, firstActiveBucket]);

  const visibleSessionIDs = useMemo(() => {
    const ids = new Set<string>();
    for (const m of [...active, ...finished]) ids.add(m.sessionID);
    return [...ids];
  }, [active, finished]);
  useEffect(() => {
    for (const id of visibleSessionIDs) {
      if (!titles.has(id)) void loadSessionDetail(id);
    }
  }, [visibleSessionIDs, titles]);

  useEffect(() => {
    if (finished.length === 0 && expanded) setExpanded(false);
    if (active.length + finished.length === 0 && sheetOpen) setSheetOpen(false);
  }, [active.length, finished.length, expanded, sheetOpen]);

  const liveRegion = (
    <span className="sr-only" aria-live="polite" aria-atomic="true" data-oc-move-live>
      {announcement}
    </span>
  );

  if (active.length === 0 && finished.length === 0) return liveRegion;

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
        ...(m.limits ? { limits: m.limits } : {}),
      });
      closeMoves([m.moveID]);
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

  const retryRestoreForMove = async (m: Move) => {
    setRestoreBusy(m.moveID);
    try {
      await retryMoveRestore(m.moveID);
      await refreshMoves();
    } catch (err) {
      notify({
        title: "Could not put the older copy back",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
      await refreshMoves();
    } finally {
      setRestoreBusy(null);
    }
  };

  const confirmContinueWithout = async (m: Move) => {
    setRestoreBusy(m.moveID);
    try {
      const res = await continueWithoutRestore(m.moveID, true);
      await refreshMoves();
      setContinueAsk(null);
      if (res?.keptPath) {
        notify({
          title: "The older copy stays as a file",
          description: res.keptPath,
        });
      }
    } catch (err) {
      notify({
        title: "Could not continue without it",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
      await refreshMoves();
    } finally {
      setRestoreBusy(null);
    }
  };

  const renderRunning = (m: Move) => {
    const info = infoFor(m);
    const pct = movePercent(m);
    const bytes =
      typeof m.bytesTotal === "number" && m.bytesTotal > 0
        ? `${formatMoveBytes(m.bytesDone ?? 0)} / ${formatMoveBytes(m.bytesTotal)}`
        : null;
    return (
      <div
        key={m.moveID}
        data-oc-move-progress={m.moveID}
        data-oc-move-step={m.step}
        className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-3 text-sm text-[var(--text-base)]"
      >
        <div className="flex items-center gap-2">
          <RefreshCw className="size-4 shrink-0 animate-spin text-[var(--text-interactive-base)]" aria-hidden />
          <span className="min-w-0 flex-1 break-words text-sm font-medium text-[var(--text-strong)]">
            {info.title}
          </span>
          {m.cancelable && (
            <Button
              data-oc-move-cancel={m.moveID}
              size="sm"
              variant="ghost"
              disabled={canceling === m.moveID}
              onClick={() => void cancel(m.moveID)}
            >
              {canceling === m.moveID ? "Cancelling…" : "Cancel"}
            </Button>
          )}
        </div>
        <div
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-base)]"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          aria-label={info.title}
        >
          <div
            className="h-full rounded-full bg-[var(--surface-brand-base)] transition-[width] duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-[var(--text-base)]">
          <span data-oc-move-phase>{info.phase}</span>
          <span>{Math.round(pct)}%</span>
          {bytes && <span>{bytes}</span>}
        </div>
      </div>
    );
  };

  const renderOutcome = (m: Move, info: MoveDescription = infoFor(m)) => (
    <div
      key={m.moveID}
      data-oc-move-outcome={m.moveID}
      data-oc-move-outcome-step={m.step}
      {...(m.by === "agent" ? { "data-oc-move-agent-notice": m.moveID } : {})}
      className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-3 text-sm text-[var(--text-base)]"
    >
      <div className="flex items-start gap-2">
        <span
          aria-hidden
          className={`mt-1.5 size-2 shrink-0 rounded-full ${
            info.tone === "error"
              ? "bg-[var(--surface-critical-strong)]"
              : info.tone === "warning"
                ? "bg-[var(--surface-warning-strong)]"
                : "bg-[var(--surface-brand-base)]"
          }`}
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-[var(--text-strong)]" data-oc-move-outcome-title>
            {info.title}
          </p>
          {info.detail && <p className="mt-1 text-sm text-[var(--text-base)]">{info.detail}</p>}
          {info.restore && (
            <div
              data-oc-move-restore={m.moveID}
              className="mt-2 rounded-md border border-[var(--border-base)] bg-[var(--surface-base)] p-2 text-sm"
            >
              <p className="font-medium text-[var(--text-strong)]" data-oc-move-restore-sentence>
                {info.restore.sentence}
              </p>
              <p className="mt-1 break-words text-[var(--text-base)]">
                <span data-oc-move-restore-reason>{info.restore.reason}</span>{" "}
                <span data-oc-move-restore-path>{info.restore.path}</span>
              </p>
              {info.restore.canActHere ? (
                continueAsk === m.moveID ? (
                  <div className="mt-2" data-oc-move-restore-confirm-box>
                    <p className="text-[var(--text-base)]" data-oc-move-restore-warning>
                      {info.restore.warning}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button
                        data-oc-move-restore-confirm={m.moveID}
                        size="sm"
                        variant="destructive"
                        disabled={restoreBusy === m.moveID}
                        onClick={() => void confirmContinueWithout(m)}
                      >
                        {restoreBusy === m.moveID ? "Continuing…" : "Continue without it"}
                      </Button>
                      <Button
                        data-oc-move-restore-cancel={m.moveID}
                        size="sm"
                        variant="ghost"
                        disabled={restoreBusy === m.moveID}
                        onClick={() => setContinueAsk(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      data-oc-move-restore-try={m.moveID}
                      size="sm"
                      variant="outline"
                      disabled={restoreBusy === m.moveID}
                      onClick={() => void retryRestoreForMove(m)}
                    >
                      {restoreBusy === m.moveID ? "Trying…" : "Try again"}
                    </Button>
                    <Button
                      data-oc-move-restore-continue={m.moveID}
                      size="sm"
                      variant="outline"
                      disabled={restoreBusy === m.moveID}
                      onClick={() => setContinueAsk(m.moveID)}
                    >
                      Continue without it
                    </Button>
                  </div>
                )
              ) : (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button
                    data-oc-move-restore-try={m.moveID}
                    size="sm"
                    variant="outline"
                    disabled={retrying === m.moveID}
                    onClick={() => void tryAgain(m)}
                  >
                    {retrying === m.moveID ? "Trying…" : "Try again"}
                  </Button>
                  <p data-oc-move-restore-elsewhere className="text-sm text-[var(--text-base)]">
                    {info.restore.elsewhere}
                  </p>
                </div>
              )}
            </div>
          )}
          {info.rawError && (
            <details className="mt-1.5 text-sm text-[var(--text-base)]" data-oc-move-details>
              <summary className="cursor-pointer text-sm text-[var(--text-base)] hover:underline">Details</summary>
              <p className="mt-1 break-words text-sm" data-oc-move-outcome-error>
                {info.rawError}
              </p>
            </details>
          )}
          {info.canRetry && (
            <Button
              data-oc-move-try-again={m.moveID}
              size="sm"
              variant="outline"
              className="mt-2"
              disabled={retrying === m.moveID}
              onClick={() => void tryAgain(m)}
            >
              {retrying === m.moveID ? "Trying…" : "Try again"}
            </Button>
          )}
          {info.stayed.length > 0 && (
            <div className="mt-2 text-sm text-[var(--surface-warning-strong)]" data-oc-move-outcome-stayed>
              <p>{info.stayedLabel}</p>
              <ul className="mt-1 list-disc pl-5">
                {info.stayed.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          )}
          {info.olderCopies.length > 0 && (
            <div className="mt-2 text-sm text-[var(--text-base)]" data-oc-move-outcome-older-copy>
              <p>{info.olderCopiesLabel}</p>
              <ul className="mt-1 list-disc pl-5">
                {info.olderCopies.map((copy) => (
                  <li key={copy.sessionID} data-oc-move-older-copy={copy.sessionID}>
                    {copy.line}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {info.canOpenSession && (
            <Button
              data-oc-move-notice-open={m.moveID}
              size="sm"
              variant="outline"
              className="mt-2"
              onClick={() => {
                void selectSession(m.sessionID);
                closeMoves([m.moveID]);
              }}
            >
              Open session <ArrowRight />
            </Button>
          )}
        </div>
        <button
          type="button"
          data-oc-move-notice-dismiss={m.moveID}
          aria-label={`Close move result for ${titleFor(m)}`}
          title="Close"
          onClick={() => closeMoves([m.moveID])}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
        >
          <X className="size-4" />
        </button>
      </div>
    </div>
  );

  const showList = expanded;
  const summaryLabel = resultCountsLabel(finished);

  const finishedList = (
    <div className="space-y-2">
      {active.map(renderRunning)}
      {finished.length > 0 && active.length > 0 && (
        <div className="px-1 pt-1 text-sm font-medium text-[var(--text-base)]">{summaryLabel}</div>
      )}
      {finished.map((m) => renderOutcome(m))}
      {finished.length > 0 && (
        <div className="flex items-center justify-end">
          <button
            type="button"
            data-oc-move-dismiss-all
            aria-label="Close move results"
            onClick={() => closeMoves(finished.map((m) => m.moveID))}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
          >
            Close finished
          </button>
        </div>
      )}
    </div>
  );

  if (phone) {
    const lineText = firstActive
      ? `${infoFor(firstActive).title} · ${Math.round(movePercent(firstActive))} %`
      : summaryLabel;
    return (
      <div data-oc-move-notices role="region" aria-label="Moves" className="shrink-0 px-3 pb-1.5 pt-1">
        {liveRegion}
        <button
          type="button"
          data-oc-move-phone-line
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
          aria-label={`${lineText}. Show move details`}
          className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-base)] bg-[var(--surface-float-base)] px-3 py-2 text-left text-sm text-[var(--text-strong)] shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
        >
          {firstActive ? (
            <RefreshCw className="size-4 shrink-0 animate-spin text-[var(--text-interactive-base)]" aria-hidden />
          ) : (
            <span
              className={`size-2 shrink-0 rounded-full ${
                finished.some((m) => infoFor(m).tone === "error")
                  ? "bg-[var(--surface-critical-strong)]"
                  : finished.some((m) => infoFor(m).tone === "warning")
                    ? "bg-[var(--surface-warning-strong)]"
                    : "bg-[var(--surface-brand-base)]"
              }`}
              aria-hidden
            />
          )}
          <span className="min-w-0 flex-1 truncate">{lineText}</span>
          <ChevronRight className="size-4 shrink-0 text-[var(--text-base)]" aria-hidden />
        </button>
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          <SheetContent
            side="bottom"
            data-oc-move-sheet
            className="max-h-[80vh] overflow-y-auto p-4 pb-6"
          >
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="text-sm">Moves</SheetTitle>
              <SheetDescription className="text-sm text-[var(--text-base)]">
                Move progress and results
              </SheetDescription>
            </SheetHeader>
            {finishedList}
          </SheetContent>
        </Sheet>
      </div>
    );
  }

  return (
    <div data-oc-move-notices role="region" aria-label="Moves" className="shrink-0 px-3 pb-1.5 pt-1">
      {liveRegion}
      <div className="mx-auto flex w-full max-w-3xl justify-end">
        <div
          data-oc-move-card
          className="max-h-[min(60vh,30rem)] w-[min(24rem,100%)] overflow-y-auto rounded-lg border border-[var(--border-base)] bg-[var(--surface-float-base)] p-2 text-sm text-[var(--text-base)] shadow-lg"
        >
          {!showList ? (
            <div className="space-y-2">
              {firstActive && renderRunning(firstActive)}
              {active.length > 1 && (
                <button
                  type="button"
                  data-oc-move-show-list
                  aria-expanded={expanded}
                  onClick={() => setExpanded(true)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-sm text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                >
                  <span>{active.length - 1} more moving</span>
                  <ChevronDown className="size-4" aria-hidden />
                </button>
              )}
              {finished.length > 0 && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-oc-move-summary
                    aria-expanded={expanded}
                    onClick={() => setExpanded(true)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden
                        className={`size-2 shrink-0 rounded-full ${
                          finished.some((m) => infoFor(m).tone === "error")
                            ? "bg-[var(--surface-critical-strong)]"
                            : finished.some((m) => infoFor(m).tone === "warning")
                              ? "bg-[var(--surface-warning-strong)]"
                              : "bg-[var(--surface-brand-base)]"
                        }`}
                      />
                      <span className="truncate">{summaryLabel}</span>
                    </span>
                    <ChevronDown className="size-4 shrink-0" aria-hidden />
                  </button>
                  <button
                    type="button"
                    data-oc-move-dismiss-all
                    aria-label="Close move results"
                    title="Close results"
                    onClick={() => closeMoves(finished.map((m) => m.moveID))}
                    className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-sm font-medium text-[var(--text-strong)]">Moves</span>
                <div className="flex items-center gap-1">
                  {finished.length > 0 && (
                    <button
                      type="button"
                      data-oc-move-dismiss-all
                      aria-label="Close move results"
                      title="Close results"
                      onClick={() => closeMoves(finished.map((m) => m.moveID))}
                      className="flex size-8 cursor-pointer items-center justify-center rounded-md text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                    >
                      <X className="size-4" />
                    </button>
                  )}
                  {expanded && (
                    <button
                      type="button"
                      data-oc-move-collapse
                      aria-expanded={expanded}
                      aria-label="Collapse move list"
                      title="Collapse"
                      onClick={() => setExpanded(false)}
                      className="flex size-8 cursor-pointer items-center justify-center rounded-md text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                    >
                      <ChevronUp className="size-4" />
                    </button>
                  )}
                </div>
              </div>
              {finishedList}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

autoRegister({
  "move.notices": () => <MoveNotices />,
});
