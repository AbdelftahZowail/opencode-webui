import { useEffect, useState } from "react";
import { BellOff } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { dismissToast, notify } from "../../lib/notify";
import { formatLocalTime, snoozeSessionUntil, unsnoozeSession } from "../../lib/limits";
import { restoreSessionFlag, snapshotSessionFlag } from "./sessionFlags";

const UNDO_MS = 5_000;

export async function snoozeChat(sessionID: string, title: string, until: number | "reset"): Promise<boolean> {
  const snapshot = snapshotSessionFlag(sessionID);
  const res = await snoozeSessionUntil(sessionID, until);
  if (!res.ok) {
    notify({ title: "Could not snooze", description: res.error ?? "Try again.", variant: "destructive" });
    return false;
  }
  const untilMs =
    typeof until === "number"
      ? until
      : until === "reset"
        ? res.state?.continuations[sessionID]?.resetAt ?? res.state?.snoozed[sessionID]?.until ?? null
        : null;
  const toastId = notify({
    title: untilMs ? `Snoozed “${title}” until ${formatLocalTime(untilMs)}` : `Snoozed “${title}”`,
    action: {
      label: "Undo",
      onClick: () => restoreSessionFlag(sessionID, snapshot),
    },
  });
  setTimeout(() => dismissToast(toastId), UNDO_MS);
  return true;
}

export async function unsnoozeChat(sessionID: string, title: string): Promise<void> {
  const res = await unsnoozeSession(sessionID);
  if (!res.ok) {
    notify({ title: "Could not unsnooze", description: res.error ?? "Try again.", variant: "destructive" });
    return;
  }
  notify({ title: `Unsnoozed “${title}”` });
}

export function SnoozeDialog({
  sessionID,
  title,
  open,
  onOpenChange,
}: {
  sessionID: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const base = Date.now() + 60 * 60 * 1000;
    const d = new Date(base);
    const pad = (n: number) => String(n).padStart(2, "0");
    setValue(
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`,
    );
  }, [open]);

  const picked = value ? new Date(value).getTime() : Number.NaN;
  const valid = Number.isFinite(picked) && picked > Date.now();

  const commit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      const ok = await snoozeChat(sessionID, title, picked);
      if (ok) onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent data-oc-snooze-dialog className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Snooze chat</DialogTitle>
          <DialogDescription>
            Hide “{title || "Untitled session"}” until a chosen local time. Its work continues; it comes back early if it asks something, fails or gets a message.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <label className="text-xs text-[var(--text-base)]" htmlFor="snooze-until-input">
            Until (local time)
          </label>
          <Input
            id="snooze-until-input"
            data-oc-snooze-input
            type="datetime-local"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commit();
              }
            }}
          />
          {value && !valid ? (
            <p className="text-[11px] text-[color:var(--surface-critical-strong)]">Pick a time in the future.</p>
          ) : null}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" size="sm" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button data-oc-snooze-submit size="sm" disabled={!valid || busy} onClick={() => void commit()}>
            <BellOff className="size-3.5" /> Snooze
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
