/**
 * Markdown core — the transcript's markdown renderer and its parts.
 *
 * `Markdown` is the one entry point; the rest are the pieces it composes
 * (tables, live tilde-fence previews, shelf chips, the preview pause control).
 */
export { Markdown, prewarmMarkdown } from "./Markdown";
export { Table, Th, Td } from "./Table";
export { ShelfChip } from "./ShelfChip";
export { PreviewBlock, PreviewPausedBlock } from "./PreviewBlock";
export { CodeBlock } from "./CodeBlock";
export { MermaidBlock } from "./MermaidBlock";
export { LatexBlock } from "./LatexBlock";
export { BlockBoundary, FenceFallback } from "./BlockBoundary";
export { getLiveFence, getFencedBlock, getCodeBlockInfo, type LiveFenceInfo, type LiveKind, type FencedBlockInfo, type CodeBlockInfo } from "./fence";
export {
  isMarkdownRenderingEnabled,
  setMarkdownRendering,
  subscribeMarkdownRendering,
  useMarkdownRendering,
} from "./controls";
