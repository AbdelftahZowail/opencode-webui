import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, MessagesSquare, Quote } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import { copyText } from "../markdown/clipboard";
import { notify } from "../../lib/notify";
import { ASK_ASIDE_EVENT, type AskAsideDetail } from "../../lib/uiEvents";
import { appendQuoteToDraft, focusComposerForRow } from "../../lib/composerQuote";

interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface SelectionState {
  rowEl: Element;
  sessionID: string;
  text: string;
  rect: SelectionRect;
}

let current: SelectionState | null = null;
const listeners = new Set<() => void>();
const rowSessions = new Map<Element, string>();
let installed = false;
let raf = 0;

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function sameSelection(a: SelectionState | null, b: SelectionState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.rowEl === b.rowEl &&
    a.sessionID === b.sessionID &&
    a.text === b.text &&
    Math.abs(a.rect.left - b.rect.left) < 0.5 &&
    Math.abs(a.rect.top - b.rect.top) < 0.5 &&
    Math.abs(a.rect.width - b.rect.width) < 0.5 &&
    Math.abs(a.rect.height - b.rect.height) < 0.5
  );
}

function setCurrent(next: SelectionState | null): void {
  if (sameSelection(current, next)) return;
  current = next;
  emit();
}

function selectionRect(range: Range): SelectionRect | null {
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  const raw = rects[rects.length - 1] ?? range.getBoundingClientRect();
  if (raw.width <= 0 && raw.height <= 0) return null;
  return {
    left: raw.left,
    top: raw.top,
    right: raw.right,
    bottom: raw.bottom,
    width: raw.width,
    height: raw.height,
  };
}

function readSelection(): SelectionState | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const text = sel.toString();
  if (!text.trim()) return null;
  const node = range.commonAncestorContainer;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!el) return null;
  if (el.closest("textarea, input, [contenteditable='true'], [data-oc-composer]")) return null;
  const row = el.closest("[data-oc-message]");
  if (!row) return null;
  const sessionID = rowSessions.get(row);
  if (!sessionID) return null;
  const rect = selectionRect(range);
  if (!rect) return null;
  if (
    rect.bottom < 0 ||
    rect.top > window.innerHeight ||
    rect.right < 0 ||
    rect.left > window.innerWidth
  ) {
    return null;
  }
  return { rowEl: row, sessionID, text, rect };
}

function scheduleUpdate(): void {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    const active = document.activeElement;
    if (current && active && document.querySelector("[data-oc-selection-menu]")?.contains(active)) return;
    setCurrent(readSelection());
  });
}

function onPointerDown(event: PointerEvent): void {
  if (!current) return;
  const target = event.target as Element | null;
  const toolbar = document.querySelector("[data-oc-selection-menu]");
  if (target && toolbar && toolbar.contains(target)) return;
  setCurrent(null);
}

function onKeyDown(event: KeyboardEvent): void {
  if (!current || event.isComposing) return;
  const toolbar = document.querySelector("[data-oc-selection-menu]");
  if (event.target instanceof Node && toolbar?.contains(event.target)) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    setCurrent(null);
    return;
  }
  if (
    event.key === "Tab" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  ) {
    const first = toolbar?.querySelector<HTMLButtonElement>("button:not([disabled])");
    if (first) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }
}

function install(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("selectionchange", scheduleUpdate);
  document.addEventListener("scroll", scheduleUpdate, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", scheduleUpdate);
}

function uninstall(): void {
  if (!installed || typeof document === "undefined") return;
  installed = false;
  document.removeEventListener("selectionchange", scheduleUpdate);
  document.removeEventListener("scroll", scheduleUpdate, true);
  document.removeEventListener("pointerdown", onPointerDown, true);
  document.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("resize", scheduleUpdate);
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

function subscribeSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSelectionSnapshot(): SelectionState | null {
  return current;
}

function registerSelectionRow(row: Element, sessionID: string): () => void {
  rowSessions.set(row, sessionID);
  install();
  return () => {
    if (rowSessions.get(row) === sessionID) rowSessions.delete(row);
    if (rowSessions.size === 0) {
      uninstall();
      setCurrent(null);
    }
  };
}

function clearNativeSelection(): void {
  window.getSelection()?.removeAllRanges();
}

function SelectionToolbar({
  selection,
  onDismiss,
}: {
  selection: SelectionState;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState("");
  const copyTimer = useRef<number | null>(null);
  const { rect, text, sessionID, rowEl } = selection;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const margin = 8;
      const vv = window.visualViewport;
      const left = vv?.offsetLeft ?? 0;
      const top = vv?.offsetTop ?? 0;
      const vw = vv?.width ?? window.innerWidth;
      const vh = vv?.height ?? window.innerHeight;
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      let x = rect.left + rect.width / 2 - width / 2;
      x = Math.max(left + margin, Math.min(left + vw - width - margin, x));
      let y = rect.top - height - margin;
      if (y < top + margin) y = rect.bottom + margin;
      y = Math.max(top + margin, Math.min(top + vh - height - margin, y));
      el.style.left = `${Math.round(x)}px`;
      el.style.top = `${Math.round(y)}px`;
    };
    place();
    const vv = window.visualViewport;
    window.addEventListener("resize", place);
    vv?.addEventListener("resize", place);
    vv?.addEventListener("scroll", place);
    return () => {
      window.removeEventListener("resize", place);
      vv?.removeEventListener("resize", place);
      vv?.removeEventListener("scroll", place);
    };
  }, [rect.left, rect.top, rect.bottom, rect.width, rect.height, sessionID, text, asking]);

  useEffect(() => {
    setCopied(false);
    setAsking(false);
    setQuestion("");
    return () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
    };
  }, [text, sessionID]);

  useEffect(() => {
    if (asking) inputRef.current?.focus({ preventScroll: true });
  }, [asking]);

  const reply = () => {
    appendQuoteToDraft(sessionID, text);
    focusComposerForRow(rowEl);
    clearNativeSelection();
    onDismiss();
  };

  const sendAside = () => {
    const q = question.trim();
    if (!q) {
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    window.dispatchEvent(
      new CustomEvent<AskAsideDetail>(ASK_ASIDE_EVENT, {
        detail: { sessionID, text, question: q },
      }),
    );
    clearNativeSelection();
    onDismiss();
  };

  const backFromAsk = () => {
    setAsking(false);
    requestAnimationFrame(() => {
      ref.current
        ?.querySelector<HTMLButtonElement>('[data-oc-selection-action="ask-aside"]')
        ?.focus({ preventScroll: true });
    });
  };

  const copy = () => {
    void copyText(text).then((ok) => {
      if (!ok) {
        notify({ title: "Copy failed", variant: "destructive" });
        return;
      }
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
        onDismiss();
      }, 900);
    });
  };

  const buttonClass =
    "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-[color:var(--text-weak)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-strong)]";

  return createPortal(
    <div
      ref={ref}
      data-oc-selection-menu
      role="toolbar"
      aria-label="Selection actions"
      tabIndex={-1}
      onPointerDown={(event) => {
        const target = event.target as Element | null;
        if (target?.closest("input, textarea")) return;
        event.preventDefault();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (asking) backFromAsk();
          else onDismiss();
        }
      }}
      style={{ position: "fixed", left: 0, top: 0, zIndex: 50 }}
      className="flex max-w-[calc(100vw-1rem)] flex-wrap items-center gap-0.5 rounded-lg border border-[color:var(--border-weak-base)] bg-[color:var(--surface-float-base)] p-1 text-[color:var(--text-base)] shadow-lg"
    >
      {asking ? (
        <input
          ref={inputRef}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              backFromAsk();
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              sendAside();
            }
          }}
          placeholder="Ask about this…"
          aria-label="Ask about this"
          autoComplete="off"
          spellCheck={false}
          className="h-8 w-[min(16rem,calc(100vw-2rem))] min-w-0 bg-transparent px-2 text-base text-[color:var(--text-strong)] outline-none placeholder:text-[color:var(--text-weaker)]"
        />
      ) : (
        <>
          <button
            type="button"
            data-oc-selection-action="reply"
            title="Put the selection as a quote in the message box"
            onClick={reply}
            className={buttonClass}
          >
            <Quote className="size-3.5" aria-hidden="true" />
            Reply
          </button>
          <button
            type="button"
            data-oc-selection-action="ask-aside"
            title="Ask a side question about the selection"
            onClick={() => {
              setQuestion("");
              setAsking(true);
            }}
            className={buttonClass}
          >
            <MessagesSquare className="size-3.5" aria-hidden="true" />
            Ask aside
          </button>
          <button
            type="button"
            data-oc-selection-action="copy"
            title="Copy the selection"
            onClick={copy}
            className={buttonClass}
          >
            {copied ? (
              <Check className="size-3.5 text-[color:var(--text-on-success-base)]" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
            {copied ? "Copied" : "Copy"}
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}

export interface MessageSelectionMenuProps {
  sessionID?: string;
  messageID?: string;
}

function MessageSelectionMenu({ sessionID, messageID }: MessageSelectionMenuProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const row = anchorRef.current?.closest("[data-oc-message]") ?? null;
    if (!row || !sessionID) return;
    return registerSelectionRow(row, sessionID);
  }, [sessionID]);

  const selection = useSyncExternalStore(subscribeSelection, getSelectionSnapshot, getSelectionSnapshot);
  const row = anchorRef.current?.closest("[data-oc-message]") ?? null;
  const dismiss = useCallback(() => setCurrent(null), []);

  return (
    <>
      <span ref={anchorRef} hidden data-oc-selection-menu-anchor data-message-id={messageID} />
      {selection && row && selection.rowEl === row && (
        <SelectionToolbar selection={selection} onDismiss={dismiss} />
      )}
    </>
  );
}

autoRegister({
  "message.selectionMenu": (p) => (
    <MessageSelectionMenu
      sessionID={p.sessionID as string | undefined}
      messageID={p.messageID as string | undefined}
    />
  ),
});
