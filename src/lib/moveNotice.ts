import type { MessageInfo } from "../api/types";

/** Structured data stored on the single synthetic message recorded by a move. */
export interface MoveNoticeView {
  role: "source" | "destination";
  fromName: string;
  fromId: string;
  toName: string;
  toId: string;
  at: number;
  by: "user" | "agent";
  directory: string;
  leftBehind: string[];
  leftBehindCount: number;
  leftBehindPath?: string;
}

export function readMoveNotice(message: MessageInfo): MoveNoticeView | null {
  if (message.type !== "synthetic") return null;
  const meta = message.metadata as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== "object" || meta.kind !== "webui-move") return null;
  const role = meta.role === "source" || meta.role === "destination" ? meta.role : null;
  if (!role) return null;
  const fromName = typeof meta.fromName === "string" ? meta.fromName : "";
  const fromId = typeof meta.fromId === "string" ? meta.fromId : "";
  const toName = typeof meta.toName === "string" ? meta.toName : "";
  const toId = typeof meta.toId === "string" ? meta.toId : "";
  const at = typeof meta.at === "number" && Number.isFinite(meta.at) ? meta.at : 0;
  const by = meta.by === "agent" ? "agent" : "user";
  const directory = typeof meta.directory === "string" ? meta.directory : "";
  const leftBehind = Array.isArray(meta.leftBehind)
    ? (meta.leftBehind as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  const leftBehindCount =
    typeof meta.leftBehindCount === "number" && Number.isFinite(meta.leftBehindCount)
      ? Math.max(0, Math.floor(meta.leftBehindCount))
      : leftBehind.length;
  const leftBehindPath =
    typeof meta.leftBehindPath === "string" && meta.leftBehindPath.length > 0
      ? meta.leftBehindPath
      : undefined;
  return {
    role,
    fromName: fromName || fromId.slice(0, 10) || "another machine",
    fromId,
    toName: toName || toId.slice(0, 10) || "another machine",
    toId,
    at,
    by,
    directory,
    leftBehind,
    leftBehindCount,
    ...(leftBehindPath ? { leftBehindPath } : {}),
  };
}

export function formatNoticeTime(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

export function moveNoticeLine(notice: MoveNoticeView, time = formatNoticeTime(notice.at)): string {
  const suffix = notice.leftBehindCount > 0 ? `, ${notice.leftBehindCount} file${notice.leftBehindCount === 1 ? "" : "s"}` : "";
  const when = time ? `, ${time}` : "";
  if (notice.role === "source") {
    return `Moved to ${notice.toName}${when}${suffix}${notice.leftBehindCount > 0 ? " stayed here" : ""}`;
  }
  return `Moved from ${notice.fromName} to ${notice.toName}${when}${suffix}${notice.leftBehindCount > 0 ? " left behind" : ""}`;
}
