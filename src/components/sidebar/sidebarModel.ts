import { useMemo, useRef } from "react";
import type { SessionInfo } from "../../api/types";

export function folderLabel(session: SessionInfo): string | null {
  const directory = session.location?.directory;
  if (!directory) return null;
  const parts = directory.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : directory;
}

/**
 * Stable Active-section ordering key per session. New sessions and newly
 * active sessions take `time.updated` (their user message / creation), but a
 * session that is already live keeps the key it had: title or usage updates
 * while an agent streams must not move its row.
 */
export function useStableActiveOrder(
  sessions: SessionInfo[],
  running: Record<string, boolean>,
  queued: Record<string, boolean>,
): Map<string, number> {
  const keys = useRef(new Map<string, number>());
  const prevLive = useRef(new Set<string>());
  return useMemo(() => {
    const nextKeys = new Map<string, number>();
    const nextLive = new Set<string>();
    for (const session of sessions) {
      if (session.parentID) continue;
      const live = !!running[session.id] || !!queued[session.id];
      const wasLive = prevLive.current.has(session.id);
      let key = keys.current.get(session.id);
      if (key === undefined) key = session.time.updated;
      if (live && !wasLive) key = Math.max(key, session.time.updated);
      if (!live) key = session.time.updated;
      nextKeys.set(session.id, key);
      if (live) nextLive.add(session.id);
    }
    keys.current = nextKeys;
    prevLive.current = nextLive;
    return nextKeys;
  }, [sessions, running, queued]);
}
