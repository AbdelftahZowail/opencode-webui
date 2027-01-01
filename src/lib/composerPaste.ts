/**
 * One paste path for the composer: direct textarea paste and the paste-anywhere
 * handoff both extract the clipboard payload through these helpers and run the
 * composer's single registered paste handler.
 */
export interface ComposerPastePayload {
  text: string;
  files: File[];
}

export function readClipboardPayload(dt: DataTransfer | null): ComposerPastePayload {
  if (!dt) return { text: "", files: [] };
  const files: File[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0 && dt.files) {
    for (const file of Array.from(dt.files)) files.push(file);
  }
  let text = "";
  try {
    text = dt.getData("text/plain") || "";
  } catch {
    text = "";
  }
  return { text, files };
}

export type ComposerPasteHandler = (payload: ComposerPastePayload) => boolean;

const handlers = new WeakMap<HTMLTextAreaElement, ComposerPasteHandler>();

export function registerComposerPasteHandler(
  el: HTMLTextAreaElement,
  handler: ComposerPasteHandler,
): () => void {
  handlers.set(el, handler);
  return () => {
    if (handlers.get(el) === handler) handlers.delete(el);
  };
}

export function applyComposerPaste(el: HTMLTextAreaElement, payload: ComposerPastePayload): boolean {
  const handler = handlers.get(el);
  return handler ? handler(payload) : false;
}
