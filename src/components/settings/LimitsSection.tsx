import { useEffect, useState } from "react";
import { BellRing, Clock, RefreshCw, ShieldAlert } from "lucide-react";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SectionHeader } from "./shared";
import { notify } from "../../lib/notify";
import { useStore } from "../../store";
import {
  formatLocalTime,
  initLimits,
  postLimitsAction,
  refreshLimitsUsage,
  updateLimitsSettings,
  useLimitsState,
  type LimitsProviderSource,
} from "../../lib/limits";

const PROVIDER_ORDER: LimitsProviderSource[] = ["claude", "opencode-go"];
const PROVIDER_NAMES: Record<LimitsProviderSource, string> = {
  claude: "Claude",
  "opencode-go": "OpenCode Go",
};

export function LimitsSection() {
  const state = useLimitsState();
  const currentSessionID = useStore((s) => s.currentSessionID);
  const currentTitle = useStore((s) => {
    const id = s.currentSessionID;
    if (!id) return "";
    return s.sessions.find((x) => x.id === id)?.title ?? s.sessionDetails[id]?.title ?? "";
  });
  const [stopPct, setStopPct] = useState(80);
  const [modelSpec, setModelSpec] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    initLimits();
    void refreshLimitsUsage(false);
  }, []);

  useEffect(() => {
    if (!state) return;
    setStopPct(state.settings.fiveHourStopAt);
  }, [state?.settings.fiveHourStopAt]);

  if (!state) {
    return (
      <div data-oc-limits-section className="space-y-3 text-xs text-[var(--text-base)]">
        Loading usage limits…
      </div>
    );
  }

  const run = async (fn: () => Promise<{ ok: boolean; output?: string; error?: string }>, okTitle?: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fn();
      if (!res.ok) {
        notify({ title: "Limits action failed", description: res.error ?? "Try again.", variant: "destructive" });
      } else if (okTitle) {
        notify({ title: okTitle, description: res.output });
      }
    } finally {
      setBusy(false);
    }
  };

  const markedIDs = Object.keys(state.marked);
  const currentMarked = !!currentSessionID && !!state.marked[currentSessionID];
  const overrideActive = state.overrideUntil > Date.now();

  return (
    <div data-oc-limits-section className="space-y-4">
      <div>
        <SectionHeader
          title="Usage limits"
          note="Continue at a reset, pause before a limit, and snooze chats"
        />
        <p className="mb-3 text-[11px] text-[var(--text-weaker)]">
          One feature for every provider whose usage is known (Claude and OpenCode Go).
        </p>
      </div>

      {state.legacyPauseActive && (
        <div
          data-oc-limits-legacy-warning
          className="flex items-start gap-2 rounded-md border border-[color-mix(in_oklch,var(--surface-warning-strong)_35%,transparent)] bg-[color-mix(in_oklch,var(--surface-warning-strong)_8%,transparent)] p-2.5 text-xs"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-[color:var(--surface-warning-strong)]" />
          <span className="min-w-0 flex-1">{state.legacyPauseMessage}</span>
        </div>
      )}

      <section className="space-y-3 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[13px] text-[var(--text-strong)]">
              <BellRing className="size-3.5" /> Always continue at reset
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--text-weaker)]">
              Off by default. When on, a chat stopped by a limit continues automatically once at a known reset (at most 3 times).
            </p>
          </div>
          <Switch
            data-oc-limits-always-continue
            checked={state.settings.alwaysContinueAtReset}
            title="Always continue at reset"
            onCheckedChange={(v) => void run(() => updateLimitsSettings({ alwaysContinueAtReset: v }))}
          />
        </div>
      </section>

      <section className="space-y-3 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13px] text-[var(--text-strong)]">Pause before the limit</div>
            <p className="mt-0.5 text-[11px] text-[var(--text-weaker)]">
              Marked chats, their subagents and linked brother agents wait when the 5-hour window reaches the stop percent or weekly usage goes over the pace line.
            </p>
          </div>
          <Switch
            data-oc-limits-pause-enabled
            checked={state.settings.pauseEnabled}
            disabled={state.legacyPauseActive}
            title="Pause before the limit"
            onCheckedChange={(v) => void run(() => updateLimitsSettings({ pauseEnabled: v }))}
          />
        </div>

        <div className={state.settings.pauseEnabled && !state.legacyPauseActive ? "space-y-3" : "pointer-events-none space-y-3 opacity-50"}>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] text-[var(--text-strong)]">5-hour stop at</div>
              <p className="mt-0.5 text-[11px] text-[var(--text-weaker)]">
                Pause at {stopPct}% used (leaving {Math.max(0, 100 - stopPct)}%).
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <input
                data-oc-limits-stop-percent
                type="range"
                min={1}
                max={100}
                step={1}
                value={stopPct}
                aria-label="5-hour stop percent"
                onChange={(e) => setStopPct(Number(e.target.value))}
                onPointerUp={() => void run(() => updateLimitsSettings({ fiveHourStopAt: stopPct }))}
                onKeyUp={() => void run(() => updateLimitsSettings({ fiveHourStopAt: stopPct }))}
                onBlur={() => {
                  if (stopPct !== state.settings.fiveHourStopAt) {
                    void run(() => updateLimitsSettings({ fiveHourStopAt: stopPct }));
                  }
                }}
                className="w-36 accent-[var(--text-interactive-base)]"
              />
              <span className="w-8 text-right font-mono text-[11px]">{stopPct}%</span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] text-[var(--text-strong)]">Weekly pace line</div>
              <p className="mt-0.5 text-[11px] text-[var(--text-weaker)]">
                Pause when weekly usage is over the elapsed portion of the week.
              </p>
            </div>
            <Switch
              data-oc-limits-weekly-pace
              checked={state.settings.weeklyPace}
              title="Weekly pace line"
              onCheckedChange={(v) => void run(() => updateLimitsSettings({ weeklyPace: v }))}
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[var(--text-weaker)]">
              {overrideActive ? `Override until ${formatLocalTime(state.overrideUntil)}` : "Override gate:"}
            </span>
            {(["30m", "1h", "4h"] as const).map((d) => (
              <Button
                key={d}
                type="button"
                variant="ghost"
                size="sm"
                data-oc-limits-override={d}
                disabled={busy}
                onClick={() => void run(() => postLimitsAction("override", { duration: d }), `Gate overridden for ${d}`)}
                className="h-6 px-2 text-[11px]"
              >
                {d}
              </Button>
            ))}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-oc-limits-override="off"
              disabled={busy || !overrideActive}
              onClick={() => void run(() => postLimitsAction("override", { duration: "off" }), "Override cleared")}
              className="h-6 px-2 text-[11px]"
            >
              Clear
            </Button>
          </div>
        </div>
      </section>

      <section className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[13px] text-[var(--text-strong)]">Usage and pause gate</div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-oc-limits-refresh
            disabled={busy}
            onClick={() => void run(() => refreshLimitsUsage(true))}
            className="h-6 gap-1 px-2 text-[11px]"
          >
            <RefreshCw className="size-3" /> Refresh
          </Button>
        </div>
        <p data-oc-limits-gate className="text-[11px] text-[var(--text-weaker)]">
          {state.gate.active
            ? `Paused — ${state.gate.reason}`
            : state.overrideUntil > Date.now()
              ? `Overridden until ${formatLocalTime(state.overrideUntil)}`
              : state.legacyPauseActive
                ? "Pause handled by the old plugin"
                : state.gate.reason}
        </p>
        <div className="space-y-2">
          {PROVIDER_ORDER.map((source) => {
            const usage = state.usage[source];
            return (
              <div key={source} data-oc-limits-usage={source} className="rounded border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2">
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-strong)]">
                  <span>{PROVIDER_NAMES[source]}</span>
                  <span className="font-mono text-[10px] text-[var(--text-weaker)]">
                    {usage?.ok ? (usage.account ? String(usage.account) : "usage read") : usage ? "unavailable" : "not read"}
                  </span>
                </div>
                {usage?.ok ? (
                  <div className="space-y-1">
                    {usage.windows.map((w) => (
                      <div key={w.id} className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-base)]">
                        <span>
                          {w.label} {Math.round(w.usedPercent * 10) / 10}%
                        </span>
                        <span className="text-[var(--text-weaker)]">
                          {w.resetsAt && Date.parse(w.resetsAt) > Date.now()
                            ? `resets ${formatLocalTime(Date.parse(w.resetsAt))}`
                            : "reset unknown"}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-[var(--text-weaker)]">{usage?.error ?? "Not read yet."}</p>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-[13px] text-[var(--text-strong)]">Marked chats</div>
            <p className="mt-0.5 text-[11px] text-[var(--text-weaker)]">
              Paused before the limit together with their subagents and linked brother agents.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-oc-limits-mark-current
            disabled={busy || !currentSessionID || currentMarked}
            onClick={() =>
              void run(
                () =>
                  postLimitsAction("mark", {
                    sessionID: currentSessionID,
                    session: currentTitle,
                  }),
                "Marked current chat",
              )
            }
            className="h-6 px-2 text-[11px]"
          >
            {currentMarked ? "Current chat marked" : "Mark current chat"}
          </Button>
        </div>
        {markedIDs.length === 0 ? (
          <p className="text-[11px] text-[var(--text-weaker)]">No marked chats.</p>
        ) : (
          <ul className="space-y-1">
            {markedIDs.map((id) => (
              <li key={id} data-oc-limits-marked={id} className="flex items-center justify-between gap-2 text-[11px]">
                <span className="min-w-0 truncate">
                  {state.marked[id]?.title ? `${state.marked[id]?.title} · ` : ""}
                  <span className="font-mono text-[10px] text-[var(--text-weaker)]">{id}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void run(() => postLimitsAction("unmark", { sessionID: id }))}
                  className="h-6 px-2 text-[11px]"
                >
                  Unmark
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <Input
            data-oc-limits-switch-model-input
            value={modelSpec}
            onChange={(e) => setModelSpec(e.target.value)}
            placeholder="Switch gated chats to model (deepseek, opus, provider/model)"
            className="h-7 min-w-48 flex-1 text-[11px]"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-oc-limits-switch-model
            disabled={busy || !modelSpec.trim()}
            onClick={() => void run(() => postLimitsAction("switch", { model: modelSpec.trim() }), "Model switched")}
            className="h-7 px-2 text-[11px]"
          >
            Switch gated chats
          </Button>
        </div>
      </section>

      <section className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
        <div className="flex items-center gap-1.5 text-[13px] text-[var(--text-strong)]">
          <Clock className="size-3.5" /> Limit stops and snoozes
        </div>
        {Object.entries(state.continuations).length === 0 ? (
          <p className="text-[11px] text-[var(--text-weaker)]">No chat is stopped by a limit.</p>
        ) : (
          <ul className="space-y-1">
            {Object.entries(state.continuations).map(([id, rec]) => (
              <li key={id} data-oc-limits-continuation={id} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-mono text-[10px]">{id}</span> · {rec.status}
                  {rec.resetAt ? ` · reset ${formatLocalTime(rec.resetAt)}` : " · reset unknown"}
                  {` · ${rec.attempts}/${rec.maxAttempts}`}
                </span>
                <span className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void run(() => postLimitsAction("continue_now", { sessionID: id }))}
                    className="h-6 px-2 text-[11px]"
                  >
                    Continue now
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void run(() => postLimitsAction("dismiss", { sessionID: id }))}
                    className="h-6 px-2 text-[11px]"
                  >
                    Dismiss
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {Object.entries(state.snoozed).length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] text-[var(--text-weaker)]">Snoozed chats</div>
            <ul className="space-y-1">
              {Object.entries(state.snoozed).map(([id, info]) => (
                <li key={id} className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-mono text-[10px]">
                    {id} · until {formatLocalTime(info.until)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void run(() => postLimitsAction("unsnooze", { sessionID: id }))}
                    className="h-6 px-2 text-[11px]"
                  >
                    Unsnooze
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
