/**
 * ` ```mermaid ` fence renderer (R2).
 *
 * Shows a rendered SVG — never the fence markers, the language keyword, or the
 * source. The lazy mermaid chunk is loaded early in idle time when a chat has a
 * diagram, rendered SVG is cached per exact source + theme (so remounts paint
 * synchronously with no placeholder flash), and a first render is gated off an
 * active scroll (it runs once the gesture settles). While a deferred diagram is
 * loading it keeps a quiet placeholder; a failed render falls back to plain
 * source so a malformed diagram cannot blank the transcript.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useFenceClosed } from "../../lib/markdown/fenceStream";
import { registerCodeBlockRenderer } from "../../lib/markdown/codeBlockRenderers";
import { FenceFallback } from "./BlockBoundary";
import { getCachedMermaid, renderMermaidCached } from "./mermaidRuntime";
import { remeasureRow, useScrollActivity } from "./scrollIdle";
import { subscribeThemeSignature, themeSignature } from "./themeKey";

const DEBOUNCE_MS = 220;

export const MermaidBlock = memo(function MermaidBlock({ source }: { source: string }) {
  const closed = useFenceClosed();
  const scrollActivity = useScrollActivity();
  // Theme changes invalidate the cache key for this diagram.
  const [, bumpTheme] = useState(0);
  useEffect(() => subscribeThemeSignature(() => bumpTheme((v) => v + 1)), []);
  const theme = themeSignature();

  const [state, setState] = useState<{ key: string; svg: string | null; failed: boolean }>(() => ({
    key: `${theme}\u0000${source}`,
    svg: getCachedMermaid(source),
    failed: false,
  }));

  useEffect(() => {
    let alive = true;
    if (!closed) {
      // An unclosed fence is an intermediate prefix, not a bad diagram: keep
      // the last good render (or no render) and clear any stale failure.
      setState((prev) => (prev.failed ? { ...prev, failed: false } : prev));
      return () => {
        alive = false;
      };
    }
    const key = `${theme}\u0000${source}`;
    const cached = getCachedMermaid(source);
    if (cached !== null) {
      setState((prev) =>
        prev.key === key && prev.svg === cached && !prev.failed ? prev : { key, svg: cached, failed: false },
      );
      return () => {
        alive = false;
      };
    }
    setState((prev) => (prev.failed ? { ...prev, failed: false } : prev));
    let cancelIdle: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      cancelIdle = scrollActivity.whenScrollIdle(() => {
        void renderMermaidCached(source)
          .then((svg) => {
            if (alive) setState({ key, svg, failed: false });
          })
          .catch(() => {
            if (alive) setState((prev) => ({ ...prev, failed: true }));
          });
      }, 240);
    }, DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      cancelIdle?.();
    };
  }, [source, closed, theme, scrollActivity]);

  const cachedNow = getCachedMermaid(source);
  const currentKey = `${theme}\u0000${source}`;
  const svg = cachedNow ?? (state.key === currentKey ? state.svg : null);
  const failed = cachedNow === null && state.failed;

  // Reuse the dangerouslySetInnerHTML container while the SVG string is
  // unchanged; a fresh object would rewrite innerHTML on every parent render.
  const html = useMemo(() => (svg ? { __html: svg } : undefined), [svg]);

  // When a deferred diagram finishes (or a theme swap changes its size),
  // re-measure the row synchronously so any above-centre growth is compensated
  // before the next frame/paint instead of showing a jump.
  const hostRef = useRef<HTMLDivElement>(null);
  const prevSvgRef = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    const prev = prevSvgRef.current;
    prevSvgRef.current = svg;
    if (prev !== undefined && prev !== svg) {
      remeasureRow(hostRef.current?.closest("[data-message-id]") ?? null);
    }
  }, [svg]);

  if (failed) return <FenceFallback source={source} label="Diagram unavailable" />;

  if (!svg && !closed) {
    // Still streaming the fence: show the plain source, never an error.
    return <FenceFallback source={source} />;
  }

  if (!svg) {
    return (
      <div
        ref={hostRef}
        data-oc-mermaid
        data-oc-mermaid-loading
        className="my-2 flex min-h-16 max-w-full items-center justify-center rounded-md border border-dashed border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-3 text-[11px] text-[var(--text-weaker)]"
      >
        Rendering diagram…
      </div>
    );
  }

  return (
    <div
      ref={hostRef}
      data-oc-mermaid
      className="my-2 max-w-full overflow-x-auto rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-3 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
      dangerouslySetInnerHTML={html}
    />
  );
});

// Dogfood the public seam (R14): the built-in mermaid renderer is one
// "markdown.codeBlock" contribution — exactly what an extension registers.
// Order 100 is the default; a lower order overrides it.
registerCodeBlockRenderer(["mermaid", "mmd"], (ctx) => <MermaidBlock source={ctx.source} />, {
  id: "markdown.mermaid",
  order: 100,
});
