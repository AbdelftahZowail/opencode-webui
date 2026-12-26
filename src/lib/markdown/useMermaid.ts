/**
 * React binding for mermaid (R2).
 *
 * Debounces the source so a streaming diagram is not re-laid-out on every
 * token, keeps the previously rendered SVG visible while the next one is in
 * flight, and reports `failed` when rendering throws so the block can fall back
 * to the plain source.
 */
import { useEffect, useState } from "react";

const DEBOUNCE_MS = 220;

export interface MermaidState {
  svg: string | null;
  failed: boolean;
}

export function useMermaid(source: string, closed = true): MermaidState {
  const [state, setState] = useState<MermaidState>({ svg: null, failed: false });
  useEffect(() => {
    let alive = true;
    if (!closed) {
      // An unclosed fence is an intermediate prefix, not a bad diagram: keep
      // the last good render (or no render) and clear any stale failure.
      setState((prev) => (prev.failed ? { svg: prev.svg, failed: false } : prev));
      return () => {
        alive = false;
      };
    }
    setState((prev) => ({ svg: prev.svg, failed: false }));
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const { renderMermaid } = await import("./mermaid");
          const svg = await renderMermaid(source);
          if (alive) setState({ svg, failed: false });
        } catch {
          if (alive) setState({ svg: null, failed: true });
        }
      })();
    }, DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [source, closed]);
  return state;
}
