import { useMemo, useState } from "react";
import { Check, Lock, ShieldAlert, X } from "lucide-react";
import { Button } from "../ui/button";
import { ErrorNote, SectionHeader } from "./shared";
import {
  approvalKindLabel,
  decideApproval,
  refreshApprovals,
  removeApprovalRule,
  setApprovalMode,
  useApprovals,
  type ApprovalMode,
  type ApprovalPending,
} from "./approvalsState";

const cardCls = "space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3";
const metaCls = "text-[11px] text-[var(--text-weak)]";
const weakCls = "text-[11px] text-[var(--text-weaker)]";

function formatTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function minutesLeft(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 60_000));
}

function outcomeText(rec: ApprovalPending): string {
  if (rec.status === "pending") return "waiting";
  if (rec.status === "denied") return "denied";
  if (rec.status === "expired") return "expired";
  if (rec.status === "unclear") return "unclear — check what happened";
  if (rec.executing) return "running";
  if (rec.ok === false) return "failed" + (rec.error ? ": " + rec.error : "");
  if (rec.ok === true) return "done";
  return rec.status;
}

/**
 * Settings › Security: per-machine autonomy mode, waiting approvals, always
 * allow rules and the plain list of recent cross-machine agent actions.
 */
export function ApprovalsSection() {
  const { data, loading, error } = useApprovals();
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const selfId = data?.self.id ?? "";
  const pending = data?.pending ?? [];
  const rules = data?.rules ?? [];
  const recent = data?.recent ?? [];

  async function run(key: string, fn: () => Promise<string | null>): Promise<void> {
    if (busy) return;
    setBusy(key);
    setActionError(null);
    const err = await fn();
    setBusy(null);
    if (err) setActionError(err);
  }

  function changeMode(mode: ApprovalMode): void {
    if (!data || data.mode === mode) return;
    void run("mode-" + mode, () => setApprovalMode(mode));
  }

  const mode: ApprovalMode = data?.mode === "full" ? "full" : "ask";
  const modeBtn = (active: boolean) =>
    `inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors disabled:opacity-50 ${
      active
        ? "border-[var(--border-selected)] bg-[var(--surface-interactive-weak)] text-[var(--text-strong)]"
        : "border-[var(--border-weak-base)] bg-[var(--surface-base)] text-[var(--text-weak)] hover:text-[var(--text-strong)]"
    }`;

  return (
    <div data-oc-approvals-section className="space-y-4">
      <SectionHeader
        title="Approvals"
        note="what agents may do across machines, and what is waiting for you"
        onRefresh={() => void refreshApprovals()}
        loading={loading}
      />
      {error && <ErrorNote message={error} />}
      {actionError && <ErrorNote message={actionError} />}

      <section className={cardCls} data-oc-approval-mode>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 className="text-[13px] font-medium text-[var(--text-strong)]">Autonomy on this machine</h4>
            <p className={weakCls}>
              Applies only to this machine; it is never shared with other machines. Only this logged-in browser can
              change it.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              data-oc-approval-mode-ask
              aria-pressed={mode === "ask"}
              disabled={busy !== null || !data}
              className={modeBtn(mode === "ask")}
              onClick={() => changeMode("ask")}
            >
              <Lock className="size-3.5" /> Ask me first
            </button>
            <button
              type="button"
              data-oc-approval-mode-full
              aria-pressed={mode === "full"}
              disabled={busy !== null || !data}
              className={modeBtn(mode === "full")}
              onClick={() => changeMode("full")}
            >
              <ShieldAlert className="size-3.5" /> Full autonomy
            </button>
          </div>
        </div>
        <p className="text-[11px] text-[var(--text-base)]">
          {mode === "full"
            ? "Agents connect, unpair, rename, run commands on other machines, fetch files and move chats without asking. Every action still appears in the recent list below."
            : "Agents wait for your approval here before they connect, unpair, rename, run a command on another machine, fetch files or move a chat. Default."}
        </p>
      </section>

      <section className={cardCls} data-oc-approval-pending>
        <div className="flex items-baseline gap-2">
          <h4 className="text-[13px] font-medium text-[var(--text-strong)]">Waiting requests</h4>
          <span className={weakCls}>{pending.length > 0 ? pending.length + " waiting" : "none"}</span>
        </div>
        {pending.length === 0 ? (
          <p className="text-xs text-[var(--text-weak)]">No requests are waiting for approval.</p>
        ) : (
          <div className="space-y-3">
            {pending.map((req) => {
              const key = req.decidingMachineId + ":" + req.id;
              const fromName = req.requesterMachineName || req.decidingMachineName;
              const remote = req.decidingMachineId !== selfId;
              return (
                <div
                  key={key}
                  data-oc-approval-request={req.id}
                  className="space-y-2 rounded-md border border-[var(--border-base)] bg-[var(--surface-base)] p-2.5"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-[var(--text-strong)]" data-oc-approval-summary>
                        {req.summary}
                      </div>
                      <div className={weakCls}>{approvalKindLabel(req.kind, req.kindLabel)}</div>
                    </div>
                    <span className="font-mono text-[10px] text-[var(--text-weaker)]">{minutesLeft(req.expiresAt)} min</span>
                  </div>
                  {req.command !== undefined && (
                    <pre
                      data-oc-approval-command
                      className="max-h-48 overflow-auto rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all text-[var(--text-base)]"
                    >
                      {req.command}
                    </pre>
                  )}
                  {req.workdir && (
                    <div className={metaCls}>
                      Working directory: <span className="font-mono">{req.workdir}</span>
                    </div>
                  )}
                  {req.paths && req.paths.length > 0 && (
                    <div className={metaCls}>
                      Paths: <span className="font-mono">{req.paths.join(", ")}</span>
                    </div>
                  )}
                  {req.destination && (
                    <div className={metaCls}>
                      Destination: <span className="font-mono">{req.destination}</span>
                    </div>
                  )}
                  {req.instruction && <div className={metaCls}>Instruction: {req.instruction}</div>}
                  {req.detail && req.detail !== req.instruction && req.command === undefined && (
                    <div className={metaCls}>{req.detail}</div>
                  )}
                  <div className={metaCls}>
                    Machine: <span className="font-mono">{req.decidingMachineName}</span>
                    {remote ? " (remote)" : ""} · Chat: {req.chatTitle ? req.chatTitle + " — " : ""}
                    <span className="font-mono">{req.sessionID}</span>
                    {req.chatMachineId && req.chatMachineId !== req.decidingMachineId
                      ? " on " + req.chatMachineName
                      : ""}
                  </div>
                  <div className={weakCls}>
                    Requested {formatTime(req.createdAt)} · expires {formatTime(req.expiresAt)}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      data-oc-approval-approve
                      disabled={busy !== null}
                      onClick={() => void run("approve:" + key, () => decideApproval(req, "approve"))}
                    >
                      <Check className="size-3.5" /> Approve
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      data-oc-approval-deny
                      disabled={busy !== null}
                      onClick={() => void run("deny:" + key, () => decideApproval(req, "deny"))}
                    >
                      <X className="size-3.5" /> Deny
                    </Button>
                    <Button
                      size="xs"
                      variant="secondary"
                      data-oc-approval-always
                      disabled={busy !== null}
                      onClick={() => void run("always:" + key, () => decideApproval(req, "always"))}
                    >
                      Always allow this kind from {fromName}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className={cardCls} data-oc-approval-rules>
        <div className="flex items-baseline gap-2">
          <h4 className="text-[13px] font-medium text-[var(--text-strong)]">Always-allowed kinds</h4>
          <span className={weakCls}>{rules.length > 0 ? rules.length : "none"}</span>
        </div>
        {rules.length === 0 ? (
          <p className="text-xs text-[var(--text-weak)]">No always-allow rules. Requests wait for you.</p>
        ) : (
          <div className="space-y-1.5">
            {rules.map((rule) => {
              const remote = !!rule.decidingMachineId && rule.decidingMachineId !== selfId;
              const key = (rule.decidingMachineId || selfId) + ":" + rule.id;
              return (
                <div
                  key={key}
                  data-oc-approval-rule={rule.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-1.5 text-xs"
                >
                  <span className="min-w-0 text-[var(--text-base)]">
                    {approvalKindLabel(rule.kind)} from <span className="font-medium">{rule.machineName}</span>
                    {remote && rule.decidingMachineName ? (
                      <span className={weakCls}> on {rule.decidingMachineName}</span>
                    ) : null}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    data-oc-approval-rule-remove
                    disabled={busy !== null}
                    onClick={() => void run("rule:" + key, () => removeApprovalRule(rule))}
                  >
                    Remove
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className={cardCls} data-oc-approval-recent>
        <div className="flex items-baseline gap-2">
          <h4 className="text-[13px] font-medium text-[var(--text-strong)]">Recent actions</h4>
          <span className={weakCls}>including Full autonomy</span>
        </div>
        {recent.length === 0 ? (
          <p className="text-xs text-[var(--text-weak)]">No actions yet.</p>
        ) : (
          <div className="space-y-1">
            {recent.map((rec) => {
              const key = rec.decidingMachineId + ":" + rec.id;
              return (
                <div
                  key={key}
                  data-oc-approval-recent-row={rec.id}
                  className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 border-b border-[var(--border-weak-base)] py-1 text-xs last:border-b-0"
                >
                  <span className="min-w-0 text-[var(--text-base)]">
                    <span className="font-medium">{approvalKindLabel(rec.kind, rec.kindLabel)}</span>
                    {" — "}
                    {rec.summary}
                    <span className={weakCls}>
                      {" "}
                      · {rec.decidingMachineName}
                      {rec.chatTitle ? " · chat: " + rec.chatTitle : ""}
                    </span>
                    {rec.command ? (
                      <span className="block truncate font-mono text-[10px] text-[var(--text-weak)]">{rec.command}</span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--text-weak)]">
                    {outcomeText(rec)} · {formatTime(rec.decidedAt ?? rec.createdAt)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * Global notification card mounted once in SettingsDialog (always present):
 * visible on every open browser while this machine has a waiting approval
 * (local or for a chat running here). One click opens Settings › Security ›
 * Approvals. Full-autonomy actions create no pending request, so no pop-up
 * per command.
 */
export function ApprovalsNotifier({ onOpenApprovals }: { onOpenApprovals: () => void }) {
  const { data } = useApprovals();
  const pending = useMemo(() => data?.pending ?? [], [data]);
  if (pending.length === 0) return null;
  const first = pending[0]!;
  const multiple = pending.length > 1;
  return (
    <div
      data-oc-approval-notification
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-3 top-3 z-40 flex justify-end sm:inset-x-auto sm:right-4 sm:top-4 sm:w-[min(24rem,calc(100vw-2rem))]"
    >
      <div className="pointer-events-auto w-full rounded-md border border-[var(--border-base)] bg-[var(--surface-float-base)] p-3 text-sm text-[var(--text-base)] shadow-lg">
        <div className="text-sm font-medium text-[var(--text-strong)]">
          {multiple ? pending.length + " approvals are waiting" : "Approval needed: " + first.summary}
        </div>
        <p className="mt-1 break-words text-xs text-[var(--text-weak)]">
          {multiple
            ? "Agents are waiting in Settings › Security › Approvals."
            : (first.command ? first.command.slice(0, 160) : first.summary) +
              (first.chatTitle ? " · chat “" + first.chatTitle + "”" : "") +
              (first.decidingMachineName ? " · " + first.decidingMachineName : "")}
        </p>
        <div className="mt-2 flex justify-end">
          <Button size="xs" data-oc-approval-open onClick={onOpenApprovals}>
            Open approvals
          </Button>
        </div>
      </div>
    </div>
  );
}
