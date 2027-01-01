/**
 * Mermaid runtime with an exact-source + theme SVG cache.
 *
 * - The heavy `mermaid` chunk is loaded lazily and can be warmed in idle time.
 * - Rendered SVG is cached per (exact source, theme signature); a remount of a
 *   rendered diagram paints the cached SVG synchronously (no placeholder flash,
 *   no layout jump).
 * - Renders are deduplicated per key; failures are not cached so a transient
 *   engine load failure can retry, while the block still falls back safely.
 */
import { themeSignature } from "./themeKey";

type Mermaid = typeof import("mermaid").default;

let mermaidPromise: Promise<Mermaid> | null = null;

export function warmMermaidChunk(): Promise<Mermaid> {
  mermaidPromise ??= import("mermaid").then((m) => m.default);
  return mermaidPromise;
}

function cssColor(name: string): string | null {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || null;
  } catch {
    return null;
  }
}

let initializedFor = "";
let sequence = 0;

function ensureInitialized(mermaid: Mermaid, signature: string): void {
  if (initializedFor === signature) return;
  const vars: Record<string, string> = { background: "transparent" };
  const take = (key: string, token: string) => {
    const value = cssColor(token);
    if (value) vars[key] = value;
  };
  take("primaryColor", "--surface-float-base");
  take("primaryBorderColor", "--border-weak-base");
  take("primaryTextColor", "--text-strong");
  take("secondaryColor", "--background-weak");
  take("tertiaryColor", "--background-strong");
  take("lineColor", "--text-weak");
  take("textColor", "--text-base");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "dark",
    fontFamily: "inherit",
    themeVariables: vars,
  });
  initializedFor = signature;
}

const MAX_CACHE_ENTRIES = 80;
const MAX_CACHE_CHARS = 3_000_000;
const cache = new Map<string, string>();
let cacheChars = 0;
const inflight = new Map<string, Promise<string>>();

function cacheKey(source: string): string {
  return `${themeSignature()}\u0000${source}`;
}

function remember(key: string, svg: string): void {
  if (cache.has(key)) {
    cacheChars -= key.length + (cache.get(key)?.length ?? 0);
    cache.delete(key);
  }
  cache.set(key, svg);
  cacheChars += key.length + svg.length;
  for (const [k, v] of cache) {
    if (cache.size <= MAX_CACHE_ENTRIES && cacheChars <= MAX_CACHE_CHARS) break;
    cache.delete(k);
    cacheChars -= k.length + v.length;
  }
}

/** Synchronous cache lookup for a mounted diagram (exact source + theme). */
export function getCachedMermaid(source: string): string | null {
  const key = cacheKey(source);
  const hit = cache.get(key);
  if (hit === undefined) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

/** Render (or reuse) a diagram's SVG for the current theme. */
export function renderMermaidCached(source: string): Promise<string> {
  const key = cacheKey(source);
  const hit = cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const pending = inflight.get(key);
  if (pending) return pending;
  const signature = themeSignature();
  const p = (async () => {
    const mermaid = await warmMermaidChunk();
    ensureInitialized(mermaid, signature);
    const id = `oc-mermaid-${++sequence}`;
    try {
      const { svg } = await mermaid.render(id, source);
      remember(key, svg);
      return svg;
    } finally {
      document.getElementById(id)?.remove();
      document.getElementById(`d${id}`)?.remove();
    }
  })();
  inflight.set(key, p);
  const clear = () => {
    if (inflight.get(key) === p) inflight.delete(key);
  };
  p.then(clear, clear);
  return p;
}
