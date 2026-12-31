/**
 * Fenced-code block (R1).
 *
 * Renders the configured highlighter's output (lazy) over a plain-text first
 * paint: the source is shown immediately, then swapped for highlighted HTML
 * once shiki resolves. Highlighted HTML is cached per exact language + code so
 * remounts paint highlighted synchronously; first highlighting is gated off an
 * active scroll so a chunk/wasm load never lands mid-gesture. Unknown
 * languages, a failed load, or a grammar error all keep the plain-text path —
 * the block never throws and never goes blank.
 *
 * A hover/focus-revealed pill carries the language label and a copy button,
 * matching the preview blocks' chrome. `pre > code` is preserved inside the
 * highlighted and plain paths, so existing DOM selectors keep finding code.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "./clipboard";
import { hasCachedHighlight, highlightCached, getCachedHighlight } from "./shikiCache";
import { remeasureRow, useScrollActivity } from "./scrollIdle";
import { resolveLanguage } from "../../lib/markdown/languages";

const PLAIN_PRE =
  "m-0 max-w-full overflow-x-auto p-3 font-mono text-xs leading-relaxed whitespace-pre text-[var(--text-base)]";

const DEBOUNCE_MS = 80;

function useHighlightedHtml(code: string, lang: string | undefined): string | null {
  const scrollActivity = useScrollActivity();
  const key = `${lang ?? ""}\u0000${code}`;
  const hit = hasCachedHighlight(code, lang);
  const cached = hit ? getCachedHighlight(code, lang) : null;
  const [state, setState] = useState<{ key: string; html: string | null }>(() => ({ key, html: cached }));
  useEffect(() => {
    if (hit) {
      setState((prev) => (prev.key === key && prev.html === cached ? prev : { key, html: cached }));
      return;
    }
    if (!resolveLanguage(lang)) {
      setState((prev) => (prev.key === key && prev.html === null ? prev : { key, html: null }));
      return;
    }
    let alive = true;
    let cancelIdle: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      cancelIdle = scrollActivity.whenScrollIdle(() => {
        void highlightCached(code, lang).then((out) => {
          if (alive) setState({ key, html: out });
        });
      }, 240);
    }, DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      cancelIdle?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, lang, scrollActivity]);
  return hit ? cached : state.key === key ? state.html : null;
}

export const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const html = useHighlightedHtml(code, lang);
  const highlighted = useMemo(() => (html ? { __html: html } : undefined), [html]);
  const [copied, setCopied] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const prevHtmlRef = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    const prev = prevHtmlRef.current;
    prevHtmlRef.current = html;
    if (prev !== undefined && prev !== html) {
      remeasureRow(hostRef.current?.closest("[data-message-id]") ?? null);
    }
  }, [html]);

  const onCopy = () => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div
      ref={hostRef}
      data-oc-code-block
      className="group relative my-2 max-w-full overflow-hidden rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)]"
    >
      {highlighted ? (
        <div
          className="[&_pre]:m-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:bg-transparent [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-relaxed"
          dangerouslySetInnerHTML={highlighted}
        />
      ) : (
        <pre className={PLAIN_PRE}>
          <code className="bg-transparent p-0 break-normal text-inherit">{code}</code>
        </pre>
      )}
      <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-full border border-[var(--border-weak-base)] bg-[color:var(--surface-float-base)] px-1.5 py-0.5 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
        {lang && <span className="px-1 font-mono text-[10px] text-[var(--text-weaker)]">{lang}</span>}
        <button
          type="button"
          onClick={onCopy}
          title="Copy code"
          className="inline-flex size-5 cursor-pointer items-center justify-center rounded-full text-[var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[var(--text-strong)]"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        </button>
      </div>
    </div>
  );
});
