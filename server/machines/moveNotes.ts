/** Transfer report + synthetic session note text (pure). */
export interface TransferReport {
  transferred: string[];
  /** Readable summary lines grouped by reason with counts (bounded). */
  notTransferred: string[];
  notTransferredCount?: number;
  /** Path to the full, complete list of paths not transferred. */
  notTransferredPath?: string;
}

function buildReportSummary(lines: string[]): string {
  return lines.length > 0 ? lines.join("; ") : "none";
}

export function destinationNoteText(
  fromName: string,
  fromId: string,
  toName: string,
  toId: string,
  at: number,
  by: "user" | "agent",
  targetSessionDir: string,
  report: TransferReport,
): string {
  return [
    `⟦webui-move⟧ This session moved from ${fromName} (${fromId}) to ${toName} (${toId}) at ${new Date(at).toISOString()}, by ${by}.`,
    `New directory: ${targetSessionDir}`,
    `Transferred: ${buildReportSummary(report.transferred)}`,
    `Not transferred: ${buildReportSummary(report.notTransferred)}${report.notTransferredCount !== undefined ? ` (${report.notTransferredCount} path(s))` : ""}`,
    ...(report.notTransferredPath ? [`Full list of paths not transferred: ${report.notTransferredPath}`] : []),
    `Paths, services, MCP servers and tool results in the history above belong to the previous machine (${fromName}) and must be re-checked here before you rely on them.`,
    `While ${fromName} is online, machine_get_files can fetch more local-only files from it into a new path under this session directory.`,
  ].join("\n");
}

export function sourceNoteText(
  fromName: string,
  fromId: string,
  toName: string,
  toId: string,
  at: number,
  by: "user" | "agent",
  sourceSessionDir: string,
  targetSessionDir: string,
  report: TransferReport,
): string {
  return [
    `⟦webui-move⟧ This session moved from ${fromName} (${fromId}) to ${toName} (${toId}) at ${new Date(at).toISOString()}, by ${by}.`,
    `Old directory: ${sourceSessionDir}`,
    `New directory on ${toName}: ${targetSessionDir}`,
    `Transferred: ${buildReportSummary(report.transferred)}`,
    `Not transferred: ${buildReportSummary(report.notTransferred)}${report.notTransferredCount !== undefined ? ` (${report.notTransferredCount} path(s))` : ""}`,
    ...(report.notTransferredPath ? [`Full list of paths not transferred: ${report.notTransferredPath}`] : []),
    `This is the source copy on ${fromName}; prompts here are rejected while it is marked as moved away (reclaim to take it back).`,
  ].join("\n");
}
