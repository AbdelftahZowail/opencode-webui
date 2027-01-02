import { useEffect, useState } from "react";
import { notify } from "../lib/notify";
import {
  continueAtReset,
  continueNow,
  dismissLimitNotice,
  formatClock,
  formatLocalTime,
  initLimits,
  postLimitsAction,
  relativeUntil,
  snoozeSessionUntil,
  useLimitsState,
} from "../lib/limits";
import { registerPoller } from "../lib/scheduler";
import { useStore } from "../store";

/**
 * Small persistent notice at a turn stopped by a provider usage limit.
 * Shows when it resets and offers Continue at reset / Continue now /
 * Snooze until reset. Unknown reset times are stated plainly and the user
 * picks a time — nothing is guessed.
 *
 * Anchor: data-oc-limits-notice.
 */
export function LimitsNotice({ sessionID }: { sessionID: string }) {
  const state = useLimitsState();
  const pending = useStore(
    (s) =>
      s.permissions.some((p) => p.sessionID === sessionID) ||
      s.questions.some((q) => q.sessionID === sessionID) ||
      s.forms.some((f) => f.sessionID === sessionID),
  );
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [timeValue, setTimeValue] = useState("");

  useEffect(() => {
    initLimits();
  }, []);

  const notice = state?.continuations[sessionID];

  useEffect(() => {
    if (!notice) return;
    return registerPoller({
      name: `limits-notice-age-${sessionID}`,
      minInterval: 15_000,
      run: () => setNow(Date.now()),
    });
  }, [notice, sessionID]);

  useEffect(() => {
    if (!notice) return;
    if (timeValue) return;
    const base = notice.resetAt && notice.resetAt > Date.now() ? notice.resetAt : Date.now() + 60 * 60 * 1000;
    const d = new Date(base);
    const pad = (n: number) => String(n).padStart(2, "0");
    setTimeValue(
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`,
    );
  }, [notice, timeValue]);

  if (!notice) return null;

  const resetPast = notice.resetAt !== null && notice.resetAt <= now;
  const resetText = notice.resetAt
    ? resetPast
      ? `reached at ${formatClock(notice.resetAt)}`
      : `${formatClock(notice.resetAt)} (in ${relativeUntil(notice.resetAt, now)})`
    : null;
  const title = notice.providerLabel ? `${notice.providerLabel} usage limit used up` : "Usage limit used up";
  const scheduled = notice.status === "scheduled" && notice.scheduled;
  const exhausted = notice.status === "exhausted";
  const continuing = notice.status === "continuing";
  const blocked = notice.status === "blocked";

  const run = async (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fn();
      if (!res.ok) {
        notify({ title: "Limits action failed", description: res.error ?? "Try again.", variant: "destructive" });
      }
    } finally {
      setBusy(false);
    }
  };

  const pickedMs = (() => {
    if (!timeValue) return null;
    const t = new Date(timeValue).getTime();
    return Number.isFinite(t) ? t : null;
  })();

  return (
    <div className="border-t border-[color:var(--border-weak-base)] px-3 pb-1 pt-2">
      <div
        data-oc-limits-notice={sessionID}
        data-oc-limits-status={notice.status}
        className="mx-auto flex max-w-3xl flex-col gap-1.5 rounded-md border-l-2 border-l-[color:var(--surface-warning-strong)] border-y border-r border-[color-mix(in_oklch,var(--surface-warning-strong)_30%,transparent)] bg-[color-mix(in_oklch,var(--surface-warning-strong)_8%,transparent)] py-2 pl-2.5 pr-2 text-xs text-[var(--text-base)]"
      >
        <div className="flex items-start gap-2">
          <span aria-hidden className="shrink-0 text-[color:var(--surface-warning-strong)]">
            ⏳
          </span>
          <span className="min-w-0 flex-1 break-words">
            <span className="font-medium text-[color:var(--surface-warning-strong)]">{title}</span>
            {": "}
            {continuing ? (
              "The reset was reached — continuing…"
            ) : resetText ? (
              resetPast ? (
                <>
                  the reset time <span className="font-medium text-[var(--text-strong)]">{resetText}</span>.
                </>
              ) : (
                <>
                  resets at <span className="font-medium text-[var(--text-strong)]">{resetText}</span>.
                </>
              )
            ) : (
              "reset time unknown — pick a time to continue."
            )}
            {scheduled && notice.resetAt ? (
              <span data-oc-limits-scheduled className="ml-1 text-[var(--text-weaker)]">
                Will continue automatically at {formatLocalTime(notice.resetAt)}.
              </span>
            ) : null}
            {exhausted ? (
              <span className="ml-1 text-[color:var(--surface-critical-strong)]">
                Still limited after {notice.attempts} resets — wait for the next reset or continue manually.
              </span>
            ) : null}
            {blocked ? (
              <span className="ml-1 text-[var(--text-weaker)]">
                Not continuing: this chat is waiting for your permission or answer.
              </span>
            ) : null}
            {notice.note && !scheduled && !exhausted && !blocked && !continuing ? (
              <span className="ml-1 text-[var(--text-weaker)]">{notice.note}</span>
            ) : null}
            {pending ? (
              <span className="ml-1 text-[var(--text-weaker)]">
                Waiting for your permission or answer — it will not continue.
              </span>
            ) : null}
          </span>
          <button
            type="button"
            data-oc-limits-dismiss
            title="Dismiss"
            disabled={busy}
            onClick={() => void run(() => dismissLimitNotice(sessionID))}
            className="shrink-0 cursor-pointer text-[var(--text-weaker)] transition-colors hover:text-[var(--text-strong)] disabled:opacity-50"
          >
            ✕
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pl-5">
          <button
            type="button"
            data-oc-limits-continue-reset
            disabled={busy || continuing || pending || !notice.resetAt || exhausted || resetPast}
            onClick={() => void run(() => continueAtReset(sessionID, notice.resetAt ?? undefined))}
            className="cursor-pointer rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-strong)] transition-colors hover:border-[var(--border-selected)] disabled:cursor-default disabled:opacity-50"
          >
            {scheduled ? "Continue at reset ✓" : "Continue at reset"}
          </button>
          <button
            type="button"
            data-oc-limits-continue-now
            disabled={busy || continuing || pending}
            onClick={() => void run(() => continueNow(sessionID))}
            className="cursor-pointer rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-strong)] transition-colors hover:border-[var(--border-selected)] disabled:cursor-default disabled:opacity-50 max-md:min-h-9"
          >
            Continue now
          </button>
          <button
            type="button"
            data-oc-limits-snooze-reset
            disabled={busy || continuing || pending || !notice.resetAt || resetPast}
            onClick={() => void run(() => snoozeSessionUntil(sessionID, notice.resetAt ?? "reset"))}
            className="cursor-pointer rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-strong)] transition-colors hover:border-[var(--border-selected)] disabled:cursor-default disabled:opacity-50 max-md:min-h-9"
          >
            Snooze until reset
          </button>
          {!notice.resetAt && !continuing ? (
            <span data-oc-limits-pick-time className="ml-1 flex flex-wrap items-center gap-1.5">
              <input
                type="datetime-local"
                data-oc-limits-time-input
                value={timeValue}
                aria-label="Pick a continue time"
                onChange={(e) => setTimeValue(e.target.value)}
                className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[11px] text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]"
              />
              <button
                type="button"
                data-oc-limits-pick-submit
                disabled={busy || pickedMs === null || (pickedMs !== null && pickedMs <= Date.now())}
                onClick={() => {
                  if (pickedMs === null) return;
                  void run(async () => (await postLimitsAction("continue_at_reset", { sessionID, at: pickedMs })));
                }}
                className="cursor-pointer rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] text-[var(--text-strong)] transition-colors hover:border-[var(--border-selected)] disabled:cursor-default disabled:opacity-50"
              >
                Continue at this time
              </button>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
