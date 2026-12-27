/**
 * Per-message row height memory for the windowed transcript.
 *
 * Off-screen `content-visibility:auto` rows are laid out at their
 * `contain-intrinsic-size`. Remembering the measured height of every row the
 * reader has actually seen lets the intrinsic size match reality on return and
 * lets the virtual window's spacers add up to the same height as the rows they
 * replace. Heights depend on the transcript width, so buckets are keyed by
 * session + rounded width.
 */

const buckets = new Map<string, Map<string, number>>();
const MAX_BUCKETS = 24;

function bucketKey(sessionID: string, width: number): string {
  return `${sessionID}@${Math.max(1, Math.round(width))}`;
}

function bucket(sessionID: string, width: number, create: boolean): Map<string, number> | undefined {
  const key = bucketKey(sessionID, width);
  let b = buckets.get(key);
  if (!b && create) {
    b = new Map();
    buckets.set(key, b);
    while (buckets.size > MAX_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }
  return b;
}

export function getRowHeight(sessionID: string, width: number, key: string): number | undefined {
  return bucket(sessionID, width, false)?.get(key);
}

export function setRowHeight(sessionID: string, width: number, key: string, height: number): void {
  if (!(height > 0) || !Number.isFinite(height)) return;
  bucket(sessionID, width, true)!.set(key, Math.round(height * 2) / 2);
}

export function clearRowHeights(sessionID?: string): void {
  if (!sessionID) {
    buckets.clear();
    return;
  }
  const prefix = `${sessionID}@`;
  for (const key of [...buckets.keys()]) if (key.startsWith(prefix)) buckets.delete(key);
}

type MsgPart = { type?: string; text?: string };

export interface HeightMessage {
  type?: string;
  text?: string;
  content?: MsgPart[];
}

function lineCount(text: string, charsPerLine: number): number {
  let lines = 0;
  for (const line of text.split("\n")) {
    lines += Math.max(1, Math.ceil(line.length / charsPerLine));
  }
  return lines;
}

/** Rough first-visit row height (px) before the row has ever been laid out. */
export function estimateMessageHeight(message: HeightMessage | undefined, width: number): number {
  if (!message) return 120;
  const w = Math.max(240, width);
  if (message.type === "user") {
    const text = String(message.text ?? "");
    const lines = lineCount(text, Math.max(18, Math.floor(w / 7.2)));
    return Math.min(2_000, 68 + lines * 21);
  }
  if (message.type === "assistant") {
    let h = 34;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      if (!part) continue;
      if (part.type === "tool") {
        h += 42;
      } else if (part.type === "reasoning") {
        const t = String(part.text ?? "");
        h += 26 + Math.min(260, lineCount(t, Math.max(28, Math.floor(w / 6.6))) * 18);
      } else if (part.type === "text") {
        const t = String(part.text ?? "");
        let lines = 0;
        for (const line of t.split("\n")) {
          if (/^\s*```/.test(line)) {
            lines += 0.2;
            continue;
          }
          lines += Math.max(1, Math.ceil(line.length / Math.max(24, Math.floor(w / 6.6))));
        }
        h += lines * 19 + 12;
      }
    }
    return Math.min(8_000, Math.max(54, h));
  }
  return 80;
}

/** Approximate mounted DOM weight of a message; used to bound the window. */
export function messageWeight(message: HeightMessage | undefined): number {
  if (!message) return 8;
  if (message.type === "user") {
    const text = String(message.text ?? "");
    return 10 + Math.ceil(text.length / 120) * 2;
  }
  if (message.type === "assistant") {
    let w = 14;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      if (!part) continue;
      if (part.type === "tool") w += 16;
      else if (part.type === "reasoning") w += 3 + Math.ceil(String(part.text ?? "").length / 300);
      else if (part.type === "text") w += 4 + Math.ceil(String(part.text ?? "").length / 140) * 2;
    }
    return w;
  }
  return 8;
}
