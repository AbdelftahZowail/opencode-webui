/**
 * Syntax-highlight cache keyed by exact language + code text.
 *
 * Shiki's output is expressed with `var(--…)` design tokens, so the same HTML
 * is valid for every theme; no theme key is needed. The chunk/engine can be
 * warmed during idle time, and highlighting is deduplicated per code block.
 */
import { resolveLanguage } from "../../lib/markdown/languages";

const MAX_CACHE_ENTRIES = 400;
const MAX_CACHE_CHARS = 2_500_000;
const cache = new Map<string, string | null>();
let cacheChars = 0;
const inflight = new Map<string, Promise<string | null>>();

function cacheKey(code: string, lang: string | undefined): string {
  return `${lang ?? ""}\u0000${code}`;
}

function remember(key: string, value: string | null): void {
  if (cache.has(key)) {
    const prev = cache.get(key);
    cacheChars -= key.length + (prev ? prev.length : 0);
  }
  cache.set(key, value);
  cacheChars += key.length + (value ? value.length : 0);
  for (const [k, v] of cache) {
    if (cache.size <= MAX_CACHE_ENTRIES && cacheChars <= MAX_CACHE_CHARS) break;
    cache.delete(k);
    cacheChars -= k.length + (v ? v.length : 0);
  }
}

/** Synchronous cache lookup so already-highlighted code never flashes raw. */
export function getCachedHighlight(code: string, lang: string | undefined): string | null {
  const hit = cache.get(cacheKey(code, lang));
  return hit === undefined ? null : hit;
}

export function hasCachedHighlight(code: string, lang: string | undefined): boolean {
  return cache.has(cacheKey(code, lang));
}

/** Warm the shiki engine/wasm chunk without highlighting anything yet. */
export function warmShikiChunk(): void {
  void import("../../lib/markdown/shiki")
    .then((m) => m.warmHighlighter())
    .catch(() => {});
}

function highlight(code: string, lang: string | undefined): Promise<string | null> {
  const resolved = resolveLanguage(lang);
  if (!resolved) {
    remember(cacheKey(code, lang), null);
    return Promise.resolve(null);
  }
  const key = cacheKey(code, lang);
  const pending = inflight.get(key);
  if (pending) return pending;
  const p = import("../../lib/markdown/shiki")
    .then((m) => m.highlightCode(code, resolved))
    .catch(() => null)
    .then((html) => {
      // Only a real highlight is cached here; chunk/wasm/grammar failures
      // return null and stay uncached so a remount retries. Unknown languages
      // are the one intentional null cache (handled above).
      if (html !== null) remember(key, html);
      return html;
    });
  inflight.set(key, p);
  void p.finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  return p;
}

/** Highlight (or reuse) one code block's HTML. Unknown languages cache null. */
export function highlightCached(code: string, lang: string | undefined): Promise<string | null> {
  const key = cacheKey(code, lang);
  if (cache.has(key)) return Promise.resolve(cache.get(key) ?? null);
  return highlight(code, lang);
}
