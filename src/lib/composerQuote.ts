/**
 * Quote helpers for the message-selection bar: "Reply" appends the selected
 * text as a Markdown blockquote to that chat's draft (several quotes stack,
 * caret lands below the newest one); "Ask aside" hands the quote to the
 * existing `/btw` flow through `ASK_ASIDE_EVENT`.
 */
import { setDraftTextFor } from "./draftStore";

/** Selected text as `> ` blockquote lines without a trailing blank line. */
export function quoteLines(text: string): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/^\s+|\s+$/g, "");
  if (!clean) return "";
  return clean
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function appendQuoteToDraft(sessionID: string, text: string): boolean {
  const quoted = quoteLines(text);
  if (!quoted) return false;
  setDraftTextFor(sessionID, (prev) => {
    const base = prev.replace(/[ \t\n]+$/, "");
    return base ? `${base}\n\n${quoted}\n\n` : `${quoted}\n\n`;
  });
  return true;
}

/** Focus the composer in the pane that owns `rowEl` with the caret at the end. */
export function focusComposerForRow(rowEl: Element | null): void {
  const pane = rowEl?.closest(".pane-surface") ?? null;
  const target =
    (pane?.querySelector('textarea[data-oc-composer-input]:not([disabled])') as HTMLTextAreaElement | null) ??
    (document.querySelector('textarea[data-oc-composer-input]:not([disabled])') as HTMLTextAreaElement | null);
  if (!target) return;
  requestAnimationFrame(() => {
    if (!target.isConnected) return;
    target.focus({ preventScroll: true });
    const end = target.value.length;
    target.setSelectionRange(end, end);
  });
}
