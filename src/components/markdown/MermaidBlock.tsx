/**
 * ` ```mermaid ` fence renderer (R2).
 *
 * Shows a rendered SVG — never the fence markers, the language keyword, or the
 * source. While the lazy mermaid chunk loads it shows a quiet placeholder; if
 * rendering fails it falls back to the plain source (via `FenceFallback`) so a
 * malformed diagram cannot blank the transcript.
 */
import { memo, useMemo } from "react";
import { useMermaid } from "../../lib/markdown/useMermaid";
import { useFenceClosed } from "../../lib/markdown/fenceStream";
import { registerCodeBlockRenderer } from "../../lib/markdown/codeBlockRenderers";
import { FenceFallback } from "./BlockBoundary";

export const MermaidBlock = memo(function MermaidBlock({ source }: { source: string }) {
  const closed = useFenceClosed();
  const { svg, failed } = useMermaid(source, closed);
  // Reuse the dangerouslySetInnerHTML container while the SVG string is
  // unchanged; a fresh object would make React rewrite innerHTML (replacing
  // every SVG node) whenever an ancestor re-renders on a streaming delta.
  const html = useMemo(() => (svg ? { __html: svg } : undefined), [svg]);

  if (failed) return <FenceFallback source={source} label="Diagram unavailable" />;

  if (!svg && !closed) {
    // Still streaming the fence: show the plain source, never an error.
    return <FenceFallback source={source} />;
  }

  if (!svg) {
    return (
      <div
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
