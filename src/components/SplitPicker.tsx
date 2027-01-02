import { useMemo } from "react";
import { closeSplitPicker, isDraftSession, openFolderPicker, useStore } from "../store";
import { machineOfSession, newSessionMachine } from "../lib/machines";
import { ChatFinder } from "./ChatFinder";

/**
 * Split view: the shared chat finder ("Open beside this chat") with every
 * chat already visible in a pane left out. Starting a brand-new session in a
 * split hands off to the one folder picker in split mode.
 */
export function SplitPicker() {
  const open = useStore((s) => s.splitPickerOpen);
  if (!open) return null;
  return <SplitPickerDialog />;
}

function SplitPickerDialog() {
  const panes = useStore((s) => s.panes);
  const currentSessionID = useStore((s) => s.currentSessionID);
  const focusedSession = useStore((s) =>
    s.currentSessionID && !isDraftSession(s.currentSessionID)
      ? s.sessions.find((x) => x.id === s.currentSessionID) ?? s.sessionDetails[s.currentSessionID]
      : undefined,
  );
  const excludedIDs = useMemo(
    () => panes.map((p) => p.sessionID).filter((id): id is string => !!id),
    [panes],
  );
  const focusedDir = focusedSession?.location?.directory;
  const focusedMachine = focusedSession
    ? machineOfSession(focusedSession.id)
    : isDraftSession(currentSessionID)
      ? newSessionMachine()
      : null;

  function startNewSessionInSplit() {
    closeSplitPicker();
    openFolderPicker({
      mode: "split",
      sessionID: currentSessionID && !isDraftSession(currentSessionID) ? currentSessionID : null,
      directory: focusedDir ?? null,
      machine: focusedMachine ?? null,
      query: "",
    });
  }

  return (
    <ChatFinder
      open
      mode="split"
      onClose={closeSplitPicker}
      excludeSessionIDs={excludedIDs}
      onStartNew={startNewSessionInSplit}
    />
  );
}
