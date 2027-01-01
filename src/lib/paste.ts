/**
 * Large-paste collapse for the Composer (parity R8).
 *
 * v2's prompt swaps a big paste for a short `[Pasted ~N lines]` placeholder in
 * the buffer and expands it back on send (`component/prompt/index.tsx`). The
 * placeholder stays literal while collapsed so a draft round-trips through
 * `saveDraft`, and the pasted bytes are kept alongside the draft (persisted
 * per session here) so a reload never silently sends the placeholder text.
 *
 * Pure helpers first; localStorage persistence last.
 */

/** A pasted block remembered while its placeholder sits in the draft. */
export interface PasteBlock {
  id: string;
  /** The full pasted text, restored on expand / send. */
  text: string;
  /** Line count the label reports. */
  lines: number;
  /** 1-based ordinal for unique placeholders; absent on legacy drafts. */
  ordinal?: number;
  /** File name when the block came from pasting a text file. */
  name?: string;
}

/** Collapse a paste at/over either threshold. Kept low enough that a big
 *  paste is obviously collapsed, high enough that a few lines never are. */
export const PASTE_COLLAPSE_MIN_LINES = 8;
export const PASTE_COLLAPSE_MIN_CHARS = 800;

export function countLines(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

/** True when a pasted string is big enough to collapse into a placeholder. */
export function shouldCollapsePaste(text: string): boolean {
  if (!text) return false;
  return countLines(text) >= PASTE_COLLAPSE_MIN_LINES || text.length >= PASTE_COLLAPSE_MIN_CHARS;
}

/** The visible placeholder for a paste block (legacy call with just lines works). */
export function pasteLabel(blockOrLines: number | PasteBlock, blockMaybe?: PasteBlock): string {
  const block = typeof blockOrLines === "number" ? blockMaybe : blockOrLines;
  const lines = typeof blockOrLines === "number" ? blockOrLines : blockOrLines.lines;
  const parts = ["Pasted"];
  if (block?.ordinal && block.ordinal > 1) parts.push(`#${block.ordinal}`);
  if (block?.name) parts.push(block.name);
  parts.push(`~${lines} lines`);
  return `[${parts.join(" ")}]`;
}

/** First line or two, for the compact paste-chip preview. */
export function pastePreview(block: PasteBlock): string {
  const lines = block.text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2);
  return lines.join(" · ").slice(0, 90);
}

/** Build a remembered block (id is unique per paste). */
export function makePasteBlock(text: string, opts: { ordinal?: number; name?: string } = {}): PasteBlock {
  return {
    id: `paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    text,
    lines: countLines(text),
    ...(opts.ordinal !== undefined ? { ordinal: opts.ordinal } : {}),
    ...(opts.name ? { name: opts.name } : {}),
  };
}

export interface PlaceholderRange {
  start: number;
  end: number;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = new Array<number>(b.length + 1);
  const next = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    next[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(prev[j]! + 1, next[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = next[j]!;
  }
  return prev[b.length]!;
}

const BRACKET_TOKEN = /\[[^\[\]\r\n]{1,500}\]/g;

function overlaps(range: PlaceholderRange, claimed: Iterable<PlaceholderRange>): boolean {
  for (const other of claimed) {
    if (range.start < other.end && other.start < range.end) return true;
  }
  return false;
}

function findExactPlaceholder(
  draft: string,
  placeholder: string,
  claimed: Iterable<PlaceholderRange>,
): PlaceholderRange | null {
  if (!placeholder) return null;
  let from = 0;
  while (from <= draft.length) {
    const idx = draft.indexOf(placeholder, from);
    if (idx === -1) return null;
    const range = { start: idx, end: idx + placeholder.length };
    if (!overlaps(range, claimed)) return range;
    from = idx + 1;
  }
  return null;
}

/**
 * Locate a block's placeholder in the draft: exact match first, then the
 * closest single-line bracketed token that differs only slightly — an edit
 * inside `[Pasted ~10 lines]` must still restore the pasted text instead of
 * losing it. `reserved` lists other intact labels that must not be consumed;
 * `claimed` ranges (from other blocks already matched) are skipped too.
 */
export function findPlaceholder(
  draft: string,
  placeholder: string,
  opts: { reserved?: Iterable<string>; claimed?: Iterable<PlaceholderRange> } = {},
): PlaceholderRange | null {
  const claimed = opts.claimed ?? [];
  const exact = findExactPlaceholder(draft, placeholder, claimed);
  if (exact) return exact;
  if (!placeholder) return null;
  const reserved = new Set(opts.reserved ?? []);
  reserved.delete(placeholder);
  const maxDistance = Math.max(3, Math.floor(placeholder.length * 0.35));
  let best: (PlaceholderRange & { distance: number }) | null = null;
  BRACKET_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BRACKET_TOKEN.exec(draft))) {
    const token = match[0];
    if (reserved.has(token)) continue;
    const range = { start: match.index, end: match.index + token.length };
    if (overlaps(range, claimed)) continue;
    const distance = editDistance(token, placeholder);
    if (distance > maxDistance) continue;
    if (!best || distance < best.distance) {
      best = { ...range, distance };
    }
  }
  return best ? { start: best.start, end: best.end } : null;
}

export interface BlockPlaceholderMatch {
  index: number;
  range: PlaceholderRange;
  exact: boolean;
}

/** Locate every block's placeholder: exact labels first, then globally closest
 *  fuzzy bracket tokens. Unmatched blocks are simply absent from the result. */
export function findBlockPlaceholders(draft: string, blocks: PasteBlock[]): BlockPlaceholderMatch[] {
  const labels = blocks.map((b) => pasteLabel(b));
  const claimed: PlaceholderRange[] = [];
  const matched = new Map<number, BlockPlaceholderMatch>();
  for (let i = 0; i < blocks.length; i++) {
    const range = findExactPlaceholder(draft, labels[i]!, claimed);
    if (range) {
      claimed.push(range);
      matched.set(i, { index: i, range, exact: true });
    }
  }
  const unmatched: number[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (!matched.has(i)) unmatched.push(i);
  }
  if (unmatched.length > 0) {
    const tokens: Array<{ start: number; end: number; text: string }> = [];
    BRACKET_TOKEN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BRACKET_TOKEN.exec(draft))) {
      const range = { start: match.index, end: match.index + match[0].length };
      if (!overlaps(range, claimed)) tokens.push({ ...range, text: match[0] });
    }
    const candidates: Array<{ i: number; range: PlaceholderRange; distance: number }> = [];
    for (const i of unmatched) {
      const label = labels[i]!;
      const reserved = new Set(labels.filter((_, j) => j !== i));
      reserved.delete(label);
      const maxDistance = Math.max(3, Math.floor(label.length * 0.35));
      for (const token of tokens) {
        if (reserved.has(token.text)) continue;
        const distance = editDistance(token.text, label);
        if (distance > maxDistance) continue;
        candidates.push({ i, range: { start: token.start, end: token.end }, distance });
      }
    }
    candidates.sort((a, b) => a.distance - b.distance || a.range.start - b.range.start);
    for (const candidate of candidates) {
      if (matched.has(candidate.i)) continue;
      if (overlaps(candidate.range, claimed)) continue;
      claimed.push(candidate.range);
      matched.set(candidate.i, { index: candidate.i, range: candidate.range, exact: false });
    }
  }
  return [...matched.values()].sort((a, b) => a.range.start - b.range.start);
}

/** Replace the FIRST occurrence of a placeholder with its text. No-op when
 *  the token is absent (already expanded / removed). A lightly edited
 *  placeholder still expands so pasted content is never lost. */
export function expandPlaceholder(
  draft: string,
  placeholder: string,
  text: string,
  opts: { reserved?: Iterable<string> } = {},
): string {
  const range = findPlaceholder(draft, placeholder, opts);
  if (!range) return draft;
  return draft.slice(0, range.start) + text + draft.slice(range.end);
}

/** Remove the FIRST occurrence of a placeholder (drop without expanding). */
export function removePlaceholder(
  draft: string,
  placeholder: string,
  opts: { reserved?: Iterable<string> } = {},
): string {
  const range = findPlaceholder(draft, placeholder, opts);
  if (!range) return draft;
  return draft.slice(0, range.start) + draft.slice(range.end);
}

/** Expand every remembered placeholder back to its full text (send-time).
 *  What the box shows is what is sent: blocks whose label is gone are ignored,
 *  never appended. */
export function expandAllPastes(draft: string, blocks: PasteBlock[]): string {
  if (blocks.length === 0) return draft;
  const matches = findBlockPlaceholders(draft, blocks);
  let out = "";
  let cursor = 0;
  for (const match of matches) {
    if (match.range.start < cursor) continue;
    out += draft.slice(cursor, match.range.start) + blocks[match.index]!.text;
    cursor = match.range.end;
  }
  out += draft.slice(cursor);
  return out;
}

// ---------------------------------------------------------------------------
// Persistence — blocks ride with the per-session draft
// ---------------------------------------------------------------------------

const STORAGE_KEY = "webui.pasteBlocks";
const MAX_SESSIONS = 50;

type BySession = Record<string, PasteBlock[]>;

function isBlock(value: unknown): value is PasteBlock {
  if (!value || typeof value !== "object") return false;
  const block = value as Record<string, unknown>;
  return (
    typeof block.id === "string" &&
    typeof block.text === "string" &&
    typeof block.lines === "number" &&
    (block.ordinal === undefined || typeof block.ordinal === "number") &&
    (block.name === undefined || typeof block.name === "string")
  );
}

function load(): BySession {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: BySession = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(value)) out[key] = value.filter(isBlock);
    }
    return out;
  } catch {
    return {};
  }
}

function write(map: BySession): void {
  try {
    // Keep only the most recently written sessions (bounded storage).
    const kept = Object.entries(map)
      .filter(([, blocks]) => blocks.length > 0)
      .slice(-MAX_SESSIONS);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    /* storage unavailable — collapsed pastes just don't survive a reload */
  }
}

export function loadPasteBlocks(sessionID: string): PasteBlock[] {
  return load()[sessionID] ?? [];
}

export function savePasteBlocks(sessionID: string, blocks: PasteBlock[]): void {
  const map = load();
  if (blocks.length > 0) map[sessionID] = blocks;
  else delete map[sessionID];
  write(map);
}

export function clearPasteBlocks(sessionID: string): void {
  const map = load();
  if (!(sessionID in map)) return;
  delete map[sessionID];
  write(map);
}
