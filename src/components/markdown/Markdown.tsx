/**
 * Core markdown renderer — the single ReactMarkdown pipeline for the
 * transcript. Everything markdown-shaped lives here so `MessageItem` stays
 * about message chrome:
 *
 *  - Tables (`components.table/th/td`) — a first-class framed grid that
 *    scrolls horizontally INSIDE its own container, honoring GFM alignment.
 *  - Tilde fences (`~~~html/svg/pdf/image` + `live-*` aliases) — live inline
 *    previews in a sandboxed iframe / native viewer. Backtick fences always
 *    stay code; the two are told apart by the raw document offset of the
 *    fence (see `fence.ts`).
 *  - Fenced code (R1/R2/R14) — routed by info-string through the
 *    "markdown.codeBlock" renderer seam: mermaid and latex are built-in
 *    contributions, an extension can contribute its own (or override one),
 *    and everything unclaimed is syntax-highlighted (shiki, lazy). A renderer
 *    that throws falls back to the plain source, never blanking the transcript.
 *  - Shelf link chips — `/api/shelf/file/…` links become a small file chip.
 *
 * The whole thing is one memoized component (`Markdown`) so a streaming
 * parent commit never re-parses unchanged history.
 */
import {
  createContext,
  memo,
  useContext,
  useMemo,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { openImage } from "../ImageViewer";
import { Table, Th, Td } from "./Table";
import { ShelfChip } from "./ShelfChip";
import { PreviewBlock, PreviewPausedBlock } from "./PreviewBlock";
import { CodeBlock } from "./CodeBlock";
// Side-effect imports: MermaidBlock / LatexBlock self-register their
// "markdown.codeBlock" contributions at module boot (R14). Markdown only needs
// the registration, not the components.
import "./MermaidBlock";
import "./LatexBlock";
import { BlockBoundary } from "./BlockBoundary";
import { getLiveFence, getFencedBlock, getCodeBlockInfo } from "./fence";
import { resolveCodeBlockRenderer } from "../../lib/markdown/codeBlockRenderers";
import { FenceClosedContext } from "../../lib/markdown/fenceStream";
import { useMarkdownRendering } from "./controls";
import { extMemo, useExtensionVersion } from "./extVersion";

/**
 * Allow image data URIs through react-markdown's sanitizer (the engine and
 * tools emit `![Image](data:image/png;base64,…)` for screenshots); everything
 * else keeps the default safe-protocol rules (http/https/relative).
 */
function markdownUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (/^data:image\/[a-z0-9.+-]+;/i.test(trimmed)) return trimmed;
  return defaultUrlTransform(url);
}

/** Fenced-code visual, used whenever a `pre` is NOT a live tilde fence. */
const PRE_CLS =
  "my-2 max-w-full overflow-x-auto rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-3 font-mono text-xs text-[var(--text-base)] [&_code]:bg-transparent [&_code]:p-0 [&_code]:break-normal [&_code]:text-inherit";

/** Inline codespan visual. */
const INLINE_CODE_CLS =
  "rounded bg-[var(--surface-base)] px-1 py-0.5 font-mono text-[0.85em] break-all text-[var(--text-base)]";

/**
 * Parsed markdown trees, keyed by the exact source string (never stale: a
 * changed text misses the cache and reparses). The returned React element tree
 * is immutable; mounting it still builds DOM but skips unified/remark/rehype
 * parsing and HAST conversion, which is the per-remount markdown cost.
 */
const REMARK_PLUGINS = [remarkGfm];
const markdownTreeCache = new Map<string, ReactNode>();
let markdownTreeChars = 0;
const MAX_TREE_ENTRIES = 200;
const MAX_TREE_CHARS = 2_000_000;

function cacheMarkdownTree(text: string, tree: ReactNode): void {
  if (markdownTreeCache.has(text)) {
    markdownTreeCache.delete(text);
  } else {
    markdownTreeChars += text.length;
  }
  markdownTreeCache.set(text, tree);
  for (const [key, value] of markdownTreeCache) {
    if (markdownTreeCache.size <= MAX_TREE_ENTRIES && markdownTreeChars <= MAX_TREE_CHARS) break;
    markdownTreeCache.delete(key);
    markdownTreeChars -= key.length;
    void value;
  }
}

function buildMarkdownTree(text: string): ReactNode {
  // react-markdown's default export is the pure synchronous Markdown function
  // (no hooks); calling it lets callers memoize the parsed tree.
  return ReactMarkdown({
    children: text,
    remarkPlugins: REMARK_PLUGINS,
    urlTransform: markdownUrlTransform,
    components: COMPONENTS,
  });
}

function getMarkdownTree(text: string): ReactNode {
  if (markdownTreeCache.has(text)) {
    const tree = markdownTreeCache.get(text);
    markdownTreeCache.delete(text);
    markdownTreeCache.set(text, tree);
    return tree;
  }
  const tree = buildMarkdownTree(text);
  cacheMarkdownTree(text, tree);
  return tree;
}

/** Parse a future row's markdown into the bounded cache (idle prefetch). */
export function prewarmMarkdown(text: string): void {
  if (!text || markdownTreeCache.has(text)) return;
  cacheMarkdownTree(text, buildMarkdownTree(text));
}

/**
 * The markdown body. `text` is the raw markdown source; the raw string is also
 * what live fences need for their offset check, so it is threaded through a
 * per-render context-free prop instead of a module variable (streaming may
 * render several bodies concurrently).
 */
export const Markdown = memo(function Markdown({ text, machine }: { text: string; machine?: string | null }) {
  const enabled = useMarkdownRendering();
  // A code-block renderer can register/swap at runtime (extension hot-load),
  // so the render context carries the registry version; PreOrPreview re-reads
  // it without changing component identity (stable types keep DOM mounted).
  const registryVersion = useExtensionVersion();
  const renderContext = useMemo(
    () => ({ text, renderingEnabled: enabled, registryVersion, machine: machine ?? null }),
    [text, enabled, registryVersion, machine],
  );
  const tree = useMemo(() => getMarkdownTree(text), [text]);
  return (
    <MarkdownRenderContext.Provider value={renderContext}>
      <div
        onClick={(e) => {
          // Markdown images (`![..](..)`, incl. engine-emitted data: URIs) open
          // in the same viewer as attachments instead of navigating away.
          const t = e.target as HTMLElement | null;
          if (t instanceof HTMLImageElement && t.src) {
            e.preventDefault();
            openImage(t.src, t.alt);
          }
        }}
        className={`min-w-0 text-sm leading-relaxed break-words text-[var(--text-base)] [&_h1]:text-[var(--text-strong)] [&_h2]:text-[var(--text-strong)] [&_h3]:text-[var(--text-strong)] [&_strong]:text-[var(--text-strong)] [&_a:not([data-oc-shelf-chip])]:text-[var(--text-interactive-base)] [&_a:not([data-oc-shelf-chip])]:underline [&_a:not([data-oc-shelf-chip])]:underline-offset-2 [&_a]:break-all [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--border-weak-base)] [&_blockquote]:pl-3 [&_blockquote]:text-[var(--text-weak)] [&_img]:max-h-96 [&_img]:max-w-full [&_img]:rounded-md [&_img]:border [&_img]:border-[color:var(--border-weak-base)]`}
      >
        {tree}
      </div>
    </MarkdownRenderContext.Provider>
  );
});

interface MarkdownRenderValue {
  text: string;
  renderingEnabled: boolean;
  registryVersion: number;
  machine: string | null;
}

const MarkdownRenderContext = createContext<MarkdownRenderValue>({
  text: "",
  renderingEnabled: true,
  registryVersion: 0,
  machine: null,
});

type Components = NonNullable<React.ComponentProps<typeof ReactMarkdown>["components"]>;

const COMPONENTS: Components = {
  table: Table,
  th: Th,
  td: Td,
  a: ShelfLink,
  pre: PreOrPreview,
  code: Code,
};

/**
 * A `pre` is a live tilde fence (→ PreviewBlock) or fenced code. The `~~~` vs
 * ``` distinction comes from the raw source offset (the rendered class only
 * carries `language-*`); the language and exact source are then read from the
 * rendered `<pre>` AST node, so nested fences (blockquote/list) stay
 * marker-free. Code is routed by info-string through the code-block renderer
 * seam (R14): the built-in mermaid/latex renderers register into
 * "markdown.codeBlock", an extension can register there too, and anything
 * unclaimed falls back to the syntax-highlighted `<CodeBlock>`. The plain
 * styled `<pre>` remains the fallback for anything that is not a fence.
 */
interface PreAnalysis {
  live: ReturnType<typeof getLiveFence>;
  block: ReturnType<typeof getCodeBlockInfo>;
  fenced: ReturnType<typeof getFencedBlock>;
}

// Fence analysis is pure per parsed `pre` node; cached trees reuse the same
// node object across mounts, so one WeakMap lookup replaces re-scanning the
// raw source for every fence on every row mount.
const preAnalysisCache = new WeakMap<object, PreAnalysis>();

function analyzePre(node: unknown, text: string, offset: number | undefined): PreAnalysis {
  if (node && typeof node === "object") {
    const hit = preAnalysisCache.get(node);
    if (hit) return hit;
    const value: PreAnalysis = {
      live: getLiveFence(text, offset),
      block: getCodeBlockInfo(node),
      fenced: getFencedBlock(text, offset),
    };
    preAnalysisCache.set(node, value);
    return value;
  }
  return {
    live: getLiveFence(text, offset),
    block: getCodeBlockInfo(node),
    fenced: getFencedBlock(text, offset),
  };
}

function PreOrPreview({
  node,
  children,
  ...rest
}: ComponentPropsWithoutRef<"pre"> & { node?: unknown }) {
  const { text, renderingEnabled } = useContext(MarkdownRenderContext);
  const offset = (node as { position?: { start?: { offset?: number } } } | undefined)?.position?.start?.offset;
  const { live, block, fenced } = analyzePre(node, text, offset);
  const renderer = block
    ? extMemo(`codeBlock:${block.lang}`, () => resolveCodeBlockRenderer(block.lang))
    : null;
  if (live) {
    // A live tilde fence: the browser handles the tilde convention. When the
    // user has paused previews, show the source with a clear "paused" frame
    // instead of silently dropping the convention.
    return renderingEnabled ? <PreviewBlock info={live} /> : <PreviewPausedBlock info={live} />;
  }
  // Fenced code (AST-derived, so nested fences stay marker-free): the
  // info-string selects a registered renderer — mermaid diagrams and KaTeX
  // math hide their source; an extension may claim any language; everything
  // unclaimed is a syntax-highlighted code block.
  if (block) {
    if (renderer) {
      let rendered: ReactNode;
      try {
        rendered = renderer.render({
          language: block.lang,
          source: block.source,
          info: fenced?.info ?? block.lang,
        });
      } catch (err) {
        // A renderer that throws synchronously must not blank the transcript.
        console.error("[markdown] code-block renderer crashed:", err);
        rendered = <CodeBlock code={block.source} lang={block.lang || undefined} />;
      }
      return (
        <FenceClosedContext.Provider value={fenced?.closed ?? true}>
          <BlockBoundary source={block.source}>{rendered}</BlockBoundary>
        </FenceClosedContext.Provider>
      );
    }
    return (
      <BlockBoundary source={block.source}>
        <CodeBlock code={block.source} lang={block.lang || undefined} />
      </BlockBoundary>
    );
  }
  return (
    <pre {...rest} className={PRE_CLS}>
      {children}
    </pre>
  );
}

/** Inline and fenced code. Fenced code arrives with a `language-*` class. */
function Code({ className, children, node, ...rest }: ComponentPropsWithoutRef<"code"> & { node?: unknown }) {
  const isBlock = typeof className === "string" && className.includes("language-");
  if (isBlock) {
    return (
      <code {...rest} className={className}>
        {children}
      </code>
    );
  }
  return (
    <code {...rest} className={`${INLINE_CODE_CLS} ${className ?? ""}`}>
      {children}
    </code>
  );
}

/**
 * A markdown `<a>`: shelf links become a chip; everything else stays a normal
 * link. Anchor behaviour is preserved so extension hooks and copy affordances
 * keep finding an `<a>`.
 */
function ShelfLink({ href, children, node, ...rest }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const { machine } = useContext(MarkdownRenderContext);
  if (typeof href === "string" && href.startsWith("/api/shelf/file/")) {
    return (
      <ShelfChip href={href} machine={machine}>
        {children}
      </ShelfChip>
    );
  }
  return (
    <a {...rest} href={href}>
      {children}
    </a>
  );
}
