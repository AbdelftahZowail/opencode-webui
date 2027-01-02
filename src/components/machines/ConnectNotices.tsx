import { useState } from "react";
import { autoRegister } from "../../extensions/registry";
import { dismissConnectNotice, useMachines, type ConnectNotice } from "../../lib/machines";
import { openSettings } from "../settings/SettingsDialog";
import { Button } from "../ui/button";

const MAX_STACKED = 3;

function connectedWhen(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "just now";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function noticeMeta(notice: ConnectNotice): string {
  const parts = [
    `Connected ${connectedWhen(notice.at)}`,
    notice.encrypted ? "encrypted" : "not encrypted",
  ];
  if (notice.by?.kind === "you") {
    parts.push("by you");
  } else if (notice.by?.kind === "agent") {
    const title = notice.by.chatTitle?.trim();
    parts.push(title ? `by the agent's chat “${title}”` : "by the agent's chat");
  } else if (notice.by?.kind === "introduced") {
    const name = notice.by.machineName?.trim();
    parts.push(name ? `introduced by ${name}` : "introduced by another machine");
  }
  return parts.join(" · ");
}

/**
 * Durable "machine connected" cards, stacked at the top-right until dismissed.
 * Targets: `connect.notices`.
 */
export function ConnectNotices() {
  const { connectNotices } = useMachines();
  const [busy, setBusy] = useState<string | null>(null);

  if (connectNotices.length === 0) return null;
  const shown = connectNotices.slice(0, MAX_STACKED);

  const dismiss = async (id: string) => {
    if (busy) return;
    setBusy(id);
    try {
      await dismissConnectNotice(id);
    } catch {
      /* the server notice stays visible; try again */
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      data-oc-connect-notices
      role="region"
      aria-label="Connected machines"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-3 top-3 z-40 flex flex-col items-stretch gap-2 sm:inset-x-auto sm:right-4 sm:top-4 sm:w-[min(24rem,calc(100vw-2rem))]"
    >
      {shown.map((notice) => (
        <div
          key={notice.id}
          data-oc-connect-notice={notice.id}
          role="status"
          className="pointer-events-auto w-full rounded-md border border-[var(--border-base)] bg-[var(--surface-float-base)] p-3 text-sm text-[var(--text-base)] shadow-lg"
        >
          <div className="flex items-start gap-2">
            <span
              aria-hidden
              className="mt-1.5 size-2 shrink-0 rounded-full bg-[var(--surface-brand-base)]"
            />
            <div className="min-w-0 flex-1">
              <p
                data-oc-connect-title
                className="break-words text-sm font-medium text-[var(--text-strong)]"
              >
                {notice.machineName} is now connected to this machine
              </p>
              <p data-oc-connect-meta className="mt-1 break-words text-xs text-[var(--text-base)]">
                {noticeMeta(notice)}
              </p>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap justify-end gap-1.5">
            <Button
              data-oc-connect-machines={notice.id}
              size="xs"
              variant="outline"
              onClick={() => openSettings("machines")}
            >
              Machines
            </Button>
            <Button
              data-oc-connect-ok={notice.id}
              size="xs"
              disabled={busy === notice.id}
              onClick={() => void dismiss(notice.id)}
            >
              {busy === notice.id ? "Dismissing…" : "OK"}
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

autoRegister({
  "connect.notices": () => <ConnectNotices />,
});
