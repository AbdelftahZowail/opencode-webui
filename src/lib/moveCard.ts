/**
 * Plain words, phases and grouped-result helpers for the move cards.
 * Pure (no DOM/React) so the component stays a thin renderer and the wording
 * lives in one place.
 */
import type { Move, RestoreBlockReason } from "./machines";

export type MoveTone = "running" | "success" | "warning" | "error" | "neutral";

export interface MoveCardContext {
  chatTitle: string;
  fromName: string;
  toName: string;
}

export interface OlderCopyLine {
  sessionID: string;
  title: string;
  line: string;
}

export interface RestoreInfo {
  /** Visible plain sentence, never only inside Details. */
  sentence: string;
  reason: string;
  path: string;
  machineName: string;
  warning: string;
  canActHere: boolean;
  elsewhere: string;
}

export interface MoveDescription {
  kind: "running" | "done" | "interrupted" | "refused" | "failed" | "cancelled";
  tone: MoveTone;
  /** Headline: always names the chat and uses machine names, never ids. */
  title: string;
  /** Plain secondary sentence (no raw error text). */
  detail?: string;
  /** Plain phase while the move is running (packing/sending/unpacking/finishing). */
  phase?: string;
  /** Raw server error, only rendered inside a Details disclosure. */
  rawError?: string;
  stayed: string[];
  stayedLabel?: string;
  olderCopies: OlderCopyLine[];
  olderCopiesLabel?: string;
  canRetry: boolean;
  canOpenSession: boolean;
  restore?: RestoreInfo;
}

export function machineDisplayName(
  id: string,
  hint: string | undefined,
  names: Map<string, string>,
  fallback = "the other machine",
): string {
  const mapped = id ? names.get(id) : undefined;
  if (mapped && mapped.trim()) return mapped.trim();
  const candidate = typeof hint === "string" ? hint.trim() : "";
  if (candidate && candidate !== id && !/^mch_/i.test(candidate)) return candidate;
  return fallback;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatMoveBytes(n: number): string {
  return fmtBytes(n);
}

export function parseStayedLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const match = /^(.*?):\s*(\d+)(?:\s*\[(.*)\])?$/.exec(trimmed);
  if (!match) return trimmed;
  const reason = match[1]!.trim();
  const count = Number(match[2]);
  const examples = match[3] ? ` (${match[3]})` : "";
  const files = count === 1 ? "1 file" : `${count} files`;
  if (/needs an encrypted link/i.test(reason)) {
    return `${files} stayed home because the link is not encrypted${examples}`;
  }
  return `${files} stayed home: ${reason}${examples}`;
}

export function stayedHomeLines(m: Pick<Move, "notTransferredSummary" | "notSent">): string[] {
  const raw = m.notTransferredSummary ?? m.notSent;
  if (!raw) return [];
  if (typeof raw === "string") {
    const line = parseStayedLine(raw);
    return line ? [line] : [];
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string") {
        const line = parseStayedLine(item);
        if (line) out.push(line);
      } else if (item && typeof item === "object") {
        const o = item as { path?: unknown; reason?: unknown };
        const text = [o.reason, o.path].filter((x) => typeof x === "string" && x.length > 0).join(": ");
        if (text) out.push(text);
      }
    }
    return out;
  }
  if (typeof raw === "object") {
    const o = raw as { count?: unknown; files?: unknown; skipped?: unknown };
    const n =
      typeof o.count === "number"
        ? o.count
        : Array.isArray(o.files)
          ? o.files.length
          : Array.isArray(o.skipped)
            ? o.skipped.length
            : 0;
    if (n > 0) return [n === 1 ? "1 file stayed home" : `${n} files stayed home`];
  }
  return [];
}

/** Plain phase words; technical phase strings never reach the card. */
export function plainPhase(move: Pick<Move, "step" | "phase">): string {
  if (move.step === "done") return "Finished";
  if (move.step === "waiting") return "Waiting";
  const raw = `${move.phase ?? ""}`.toLowerCase();
  const all = `${move.step} ${raw}`;
  if (/mark|record.*transfer|finish|complet|continu|session imported|files complete/.test(all)) return "Finishing";
  if (/archiv|export|pack|prepar|scan|departure/.test(all)) return "Packing";
  if (/upload|receiv|stag|send/.test(all)) return "Sending";
  if (/applic|extract|unpack|import|restore|write/.test(all)) return "Unpacking";
  if (move.step === "preflight") return "Packing";
  if (move.step === "files") return "Packing";
  if (move.step === "session") return "Unpacking";
  if (move.step === "mark" || move.step === "continue") return "Finishing";
  return move.step === "failed" || move.step === "cancelled" ? "Finished" : "Packing";
}

function isInterruptedError(err: string): boolean {
  return /interrupted by proxy restart|proxy restart|machine link closed|link closed|destination cleanup:|connection (?:reset|closed)|econn|etimedout|network (?:error|failure)|timed out|timeout/i.test(
    err,
  );
}

function isRefusalError(err: string): boolean {
  return /refus|unencrypted link cannot carry repository history|protocol version mismatch|marked as moved|already in progress|same machine|has no directory|outside the home directory|too old|older version|cannot determine|session not found|reclaim it/i.test(
    err,
  );
}

function refusalDetail(err: string, toName: string): string {
  if (/unencrypted link cannot carry repository history containing sensitive paths/i.test(err)) {
    const match = /sensitive paths:\s*(.*?)\.(?:\s|$)/i.exec(err);
    const paths = match?.[1]?.trim();
    return `The repository history contains ${
      paths ? `secret files (${paths})` : "secret files"
    }, and a link that is not encrypted cannot carry them. Connect over HTTPS or Tailscale and try again.`;
  }
  if (/is still running/i.test(err)) {
    return `The copy of this chat on ${toName} is still running. Stop it there, then try again.`;
  }
  if (/protocol version mismatch|older version|too old|does not support/i.test(err)) {
    return "The two machines are running different versions of the webui.";
  }
  if (/marked as moved to|reclaim it before moving/i.test(err)) {
    return "This chat is already marked as moved. Bring it back or use the old copy first.";
  }
  if (/already in progress/i.test(err)) {
    return "Another move of this chat is already running.";
  }
  if (/same machine/i.test(err)) {
    return `This chat is already on ${toName}.`;
  }
  return "The move was not accepted.";
}

export function restoreReasonText(reason: RestoreBlockReason): string {
  switch (reason) {
    case "missing":
      return "The backup file is missing.";
    case "damaged":
      return "The backup file is damaged.";
    case "no-space":
      return "There is no space left on the machine.";
    default:
      return "OpenCode refuses to import it.";
  }
}

function restoreInfoFor(move: Move, fallbackMachineName: string): RestoreInfo | undefined {
  const rb = move.restoreBlock;
  if (!rb) return undefined;
  const machineName = rb.machineName.trim() || fallbackMachineName;
  const path = rb.backupPath.trim();
  return {
    sentence: `An older copy of this chat could not be put back on ${machineName}.`,
    reason: restoreReasonText(rb.reason),
    path,
    machineName,
    warning: `The older copy stays as a file at ${path}. It will no longer be restored by itself.`,
    canActHere: move.role === "destination",
    elsewhere: `To continue without it, click Continue without it on ${machineName}.`,
  };
}

/**
 * The one wording function for move cards: chat title, machine names,
 * interrupted vs refused, plain phases, and the raw error kept for Details.
 */
export function describeMove(move: Move, ctx: MoveCardContext): MoveDescription {
  const title = ctx.chatTitle.trim() || "this chat";
  const quoted = `'${title}'`;
  const fromName = ctx.fromName;
  const toName = ctx.toName;
  const incoming = move.role === "destination";
  const base = incoming ? `Bringing ${quoted} from ${fromName}` : `Moving ${quoted} to ${toName}`;
  const rawError = (move.error ?? "").trim() || undefined;
  const stayed = stayedHomeLines(move);
  const olderCopies: OlderCopyLine[] = (move.olderCopies ?? []).map((copy) => ({
    sessionID: copy.sessionID,
    title: copy.title,
    line: copy.location ? `${copy.title} — ${copy.location}` : copy.title,
  }));
  const stayedLabel = stayed.length > 0 ? `Files that stayed on ${fromName}:` : undefined;
  const olderCopiesLabel =
    olderCopies.length > 0
      ? "The older copy had its own messages and was kept as its own chat:"
      : undefined;
  const restore = restoreInfoFor(move, toName);
  const restoreField = restore ? { restore } : {};

  if (move.step === "done") {
    return {
      kind: "done",
      tone: stayed.length > 0 ? "warning" : "success",
      title: `Moved ${quoted} from ${fromName} to ${toName}`,
      phase: "Finished",
      ...(rawError ? { rawError } : {}),
      stayed,
      ...(stayedLabel ? { stayedLabel } : {}),
      olderCopies,
      ...(olderCopiesLabel ? { olderCopiesLabel } : {}),
      canRetry: false,
      canOpenSession: move.by === "agent",
    };
  }
  if (move.step === "failed") {
    const err = rawError ?? "";
    const unfinished =
      !incoming && move.unfinishedCopy ? `An unfinished copy may be on ${toName}. Try again replaces it.` : "";
    const canTryAgain = !incoming && !!move.sessionID && !!move.to;
    if (isInterruptedError(err)) {
      const leftAt = typeof move.leftAt === "string" ? move.leftAt.trim() : "";
      return {
        kind: "interrupted",
        tone: "error",
        title: leftAt
          ? `${base} was interrupted: the project folder stayed on ${toName} at ${leftAt} because you changed it`
          : `${base} was interrupted: the chat and files are still on ${fromName}`,
        ...(leftAt || unfinished
          ? {
              detail: [
                leftAt ? `Your own chat and files are still on ${fromName}.` : "",
                unfinished,
              ]
                .filter(Boolean)
                .join(" "),
            }
          : {}),
        ...(rawError ? { rawError } : {}),
        stayed,
        ...(stayedLabel ? { stayedLabel } : {}),
        olderCopies,
        ...(olderCopiesLabel ? { olderCopiesLabel } : {}),
        ...restoreField,
        canRetry: restore ? false : canTryAgain,
        canOpenSession: false,
      };
    }
    if (isRefusalError(err)) {
      return {
        kind: "refused",
        tone: "error",
        title: `${base} was refused`,
        detail: refusalDetail(err, toName),
        ...(rawError ? { rawError } : {}),
        stayed,
        ...(stayedLabel ? { stayedLabel } : {}),
        olderCopies,
        ...(olderCopiesLabel ? { olderCopiesLabel } : {}),
        ...restoreField,
        canRetry: false,
        canOpenSession: false,
      };
    }
    return {
      kind: "failed",
      tone: "error",
      title: `${base} failed`,
      detail: unfinished ? `The move did not finish. ${unfinished}` : "The move did not finish.",
      ...(rawError ? { rawError } : {}),
      stayed,
      ...(stayedLabel ? { stayedLabel } : {}),
      olderCopies,
      ...(olderCopiesLabel ? { olderCopiesLabel } : {}),
      ...restoreField,
      canRetry: restore ? false : !!unfinished && canTryAgain,
      canOpenSession: false,
    };
  }
  if (move.step === "cancelled") {
    return {
      kind: "cancelled",
      tone: "neutral",
      title: `${base} was cancelled`,
      detail: `The chat and files are still on ${fromName}.`,
      ...(rawError ? { rawError } : {}),
      stayed,
      ...(stayedLabel ? { stayedLabel } : {}),
      olderCopies,
      ...(olderCopiesLabel ? { olderCopiesLabel } : {}),
      canRetry: false,
      canOpenSession: false,
    };
  }
  return {
    kind: "running",
    tone: "running",
    title: base,
    phase: plainPhase(move),
    ...(rawError ? { rawError } : {}),
    stayed,
    ...(stayedLabel ? { stayedLabel } : {}),
    olderCopies,
    ...(olderCopiesLabel ? { olderCopiesLabel } : {}),
    canRetry: false,
    canOpenSession: false,
  };
}

// ---- closed/finished card state (this browser) ----------------------------
// The server list has no per-device dismissal, so closing a result is stored
// in this browser and survives reloads.
export const MOVE_CLOSED_STORAGE_KEY = "webui.moveCard.closed.v1";
const CLOSED_CAP = 500;

export function loadClosedMoveIDs(): Set<string> {
  try {
    if (typeof localStorage === "undefined") return new Set();
    const raw = localStorage.getItem(MOVE_CLOSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    const ids = new Set<string>();
    if (Array.isArray(parsed)) {
      for (const item of parsed) if (typeof item === "string" && item) ids.add(item);
    } else if (parsed && typeof parsed === "object") {
      const entries = Object.entries(parsed as Record<string, unknown>)
        .filter(([id, ts]) => typeof id === "string" && id && typeof ts === "number")
        .sort((a, b) => (b[1] as number) - (a[1] as number))
        .slice(0, CLOSED_CAP);
      for (const [id] of entries) ids.add(id);
    }
    return ids;
  } catch {
    return new Set();
  }
}

export function saveClosedMoveIDs(ids: Set<string>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const now = Date.now();
    const entries = [...ids]
      .slice(-CLOSED_CAP)
      .map((id) => [id, now] as const);
    localStorage.setItem(MOVE_CLOSED_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* private mode / storage unavailable */
  }
}

/** Percent derived from the same byte numbers shown on the card when present. */
export function movePercent(m: Pick<Move, "progress" | "bytesDone" | "bytesTotal">): number {
  const total = typeof m.bytesTotal === "number" && Number.isFinite(m.bytesTotal) && m.bytesTotal > 0 ? m.bytesTotal : 0;
  if (total > 0) {
    const done = typeof m.bytesDone === "number" && Number.isFinite(m.bytesDone) ? Math.max(0, m.bytesDone) : 0;
    return Math.max(0, Math.min(100, (done / total) * 100));
  }
  const p = typeof m.progress === "number" && Number.isFinite(m.progress) ? m.progress : 0;
  return Math.max(0, Math.min(100, p));
}

export function resultCountsLabel(results: Array<Pick<Move, "step">>): string {
  let finished = 0;
  let failed = 0;
  let cancelled = 0;
  for (const r of results) {
    if (r.step === "done") finished++;
    else if (r.step === "failed") failed++;
    else if (r.step === "cancelled") cancelled++;
  }
  const parts: string[] = [];
  if (finished > 0) parts.push(`${finished} finished`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (cancelled > 0) parts.push(`${cancelled} cancelled`);
  return parts.join(", ");
}

export function resultPriority(r: Pick<Move, "step">): number {
  if (r.step === "failed") return 0;
  if (r.step === "cancelled") return 1;
  return 2;
}

/** Results that stay until the user closes them (not auto-hidden successes). */
export function resultStays(result: Move): boolean {
  return result.step !== "done" || stayedHomeLines(result).length > 0;
}
