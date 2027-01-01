/** Transfer report + synthetic session notice (text for the agent, metadata for the chat divider). */
export interface TransferReport {
  transferred: string[];
  /** Readable summary lines grouped by reason with counts (bounded). */
  notTransferred: string[];
  notTransferredCount?: number;
  /** Path to the full, complete list of paths not transferred. */
  notTransferredPath?: string;
}

export interface MoveNoticeMeta {
  kind: "webui-move";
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

export interface MoveNotice {
  text: string;
  metadata: MoveNoticeMeta;
}

function reportCount(report: TransferReport): number {
  if (typeof report.notTransferredCount === "number" && Number.isFinite(report.notTransferredCount)) {
    return Math.max(0, Math.floor(report.notTransferredCount));
  }
  return report.notTransferred.length;
}

function noticeMeta(
  role: MoveNoticeMeta["role"],
  fromName: string,
  fromId: string,
  toName: string,
  toId: string,
  at: number,
  by: "user" | "agent",
  directory: string,
  report: TransferReport,
): MoveNoticeMeta {
  const leftBehind = report.notTransferred.filter((line) => typeof line === "string" && line.length > 0);
  return {
    kind: "webui-move",
    role,
    fromName,
    fromId,
    toName,
    toId,
    at,
    by,
    directory,
    leftBehind,
    leftBehindCount: reportCount(report),
    ...(report.notTransferredPath ? { leftBehindPath: report.notTransferredPath } : {}),
  };
}

function missingClause(report: TransferReport, stayWord: string, fromName: string): string {
  const count = reportCount(report);
  if (count <= 0) return "";
  const summary = report.notTransferred.length > 0 ? report.notTransferred.join("; ") : "none";
  return `${count} path(s) not sent (${summary}) ${stayWord} on ${fromName}.`;
}

export function destinationNotice(
  fromName: string,
  fromId: string,
  toName: string,
  toId: string,
  at: number,
  by: "user" | "agent",
  targetSessionDir: string,
  report: TransferReport,
): MoveNotice {
  const metadata = noticeMeta("destination", fromName, fromId, toName, toId, at, by, targetSessionDir, report);
  const missing = missingClause(report, "stayed", fromName);
  const text = [
    `⟦webui-move⟧ Moved from ${fromName} (${fromId}) to ${toName} (${toId}) by ${by}; you are now on ${toName} in ${targetSessionDir}.`,
    missing
      ? `Not here: ${missing} Paths, services and tool results from before the move belong to ${fromName} and must be re-checked here; use machine_get_files while ${fromName} is online to fetch what you need.`
      : `All files came along. Paths, services and tool results from before the move belong to ${fromName} and must be re-checked here; use machine_get_files while ${fromName} is online to fetch more files.`,
  ].join(" ");
  return { text, metadata };
}

export function sourceNotice(
  fromName: string,
  fromId: string,
  toName: string,
  toId: string,
  at: number,
  by: "user" | "agent",
  sourceSessionDir: string,
  targetSessionDir: string,
  report: TransferReport,
): MoveNotice {
  const metadata = noticeMeta("source", fromName, fromId, toName, toId, at, by, sourceSessionDir, report);
  const missing = missingClause(report, "stayed here", fromName);
  const text = [
    `⟦webui-move⟧ Moved from ${fromName} (${fromId}) to ${toName} (${toId}) by ${by}; this is the source copy on ${fromName}, old folder ${sourceSessionDir}, new folder on ${toName} is ${targetSessionDir}.`,
    missing
      ? `Not sent: ${missing} Prompts here are rejected while marked moved away (reclaim to take it back).`
      : `All files were sent. Prompts here are rejected while marked moved away (reclaim to take it back).`,
  ].join(" ");
  return { text, metadata };
}
