/**
 * Shared matching helpers for the finder family (folder picker + chat finder).
 * Pure: no DOM, no React, no storage. Every typed word must match one of the
 * candidate fields; the best score wins.
 */

export function queryWords(query: string): string[] {
  return (query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i === needle.length) return true;
  }
  return i === needle.length;
}

/** Score one word against one field. 0 = no match. */
export function fieldScore(word: string, field: string, allowSubsequence = true): number {
  const w = word.toLowerCase();
  const f = (field ?? "").toLowerCase();
  if (!w || !f) return 0;
  if (f === w) return 1000;
  if (f.startsWith(w)) return 700;
  if (f.includes(`/${w}`)) return 550;
  if (f.includes(w)) return 380;
  if (f.includes(` ${w}`)) return 350;
  if (allowSubsequence && w.length >= 2 && isSubsequence(w, f)) return 120;
  return 0;
}

/**
 * Score a query against a primary name (weighted higher) and a secondary path.
 * Every word must match in at least one field. 0 = no match. Subsequence
 * matching is only allowed on the short folder name — on a long path it
 * matched unrelated cache trees.
 */
export function matchScore(query: string, name: string, path?: string): number {
  const words = queryWords(query);
  if (words.length === 0) return 1;
  let total = 0;
  for (const word of words) {
    const n = fieldScore(word, name, true);
    const p = path ? fieldScore(word, path, false) : 0;
    if (n === 0 && p === 0) return 0;
    total += n * 2 + p;
  }
  return total;
}

export interface HighlightRange {
  start: number;
  end: number;
}

/** Character ranges in `text` matching any word of `query` (merged, sorted). */
export function highlightRanges(text: string, query: string): HighlightRange[] {
  const words = queryWords(query);
  if (!text || words.length === 0) return [];
  const lower = text.toLowerCase();
  const ranges: HighlightRange[] = [];
  for (const word of words) {
    if (!word) continue;
    let from = 0;
    while (from <= lower.length - word.length) {
      const idx = lower.indexOf(word, from);
      if (idx < 0) break;
      ranges.push({ start: idx, end: idx + word.length });
      from = idx + Math.max(1, word.length);
    }
  }
  if (ranges.length === 0) return [];
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: HighlightRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1]!;
    const cur = ranges[i]!;
    if (cur.start <= prev.end) prev.end = Math.max(prev.end, cur.end);
    else merged.push(cur);
  }
  return merged;
}
