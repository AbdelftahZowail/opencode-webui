import { dismissToast, notify } from "../../lib/notify";
import { restoreSessionFlag, setSessionFlag, snapshotSessionFlag } from "./sessionFlags";

const UNDO_MS = 5_000;

/** Explicitly settle or un-settle one session, with a 5-second Undo toast. */
export function toggleSessionSettled(sessionID: string, title: string, currentlySettled: boolean): void {
  const snapshot = snapshotSessionFlag(sessionID);
  if (currentlySettled) {
    setSessionFlag(sessionID, { settledAt: null, keptAt: Date.now() });
  } else {
    setSessionFlag(sessionID, { settledAt: Date.now() });
  }
  const toastId = notify({
    title: currentlySettled ? `Un-settled “${title}”` : `Settled “${title}”`,
    action: {
      label: "Undo",
      onClick: () => restoreSessionFlag(sessionID, snapshot),
    },
  });
  setTimeout(() => dismissToast(toastId), UNDO_MS);
}
