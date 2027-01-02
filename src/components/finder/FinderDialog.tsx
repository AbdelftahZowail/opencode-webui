import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Search, X } from "lucide-react";
import { Dialog, DialogContent, DialogPortal, DialogTitle } from "../ui/dialog";
import { cn } from "@/lib/utils";

/**
 * Shared shell for the two finders (folder picker + chat finder).
 *
 * One centred dialog, width min(40rem, 100vw - 1.5rem), fixed height ~32rem
 * (phone: full-height sheet), one large search field on top with autofocus,
 * a scrollable list in the middle and a quiet footer hint line (hidden on
 * touch). Presentational only: callers own the query, keyboard selection and
 * the list contents.
 */
export interface FinderDialogProps {
  open: boolean;
  onClose: () => void;
  /** Row above the search field (e.g. a dialog title or mode switcher). */
  title: string;
  placeholder: string;
  query: string;
  onQueryChange: (value: string) => void;
  onInputKeyDown?: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  /** Optional row between the search field and the list (tabs, scope, breadcrumb). */
  top?: ReactNode;
  /** Fixed action area below the list (e.g. "Start here: …"). */
  bottom?: ReactNode;
  /** Up to 4 short key hints; hidden on touch. */
  hints?: string[];
  children: ReactNode;
  /** data-oc-* anchor, e.g. "folder-picker" → data-oc-folder-picker. */
  anchor?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  /** Accessible label for the search input when the placeholder is not enough. */
  inputLabel?: string;
}

export function FinderDialog({
  open,
  onClose,
  title,
  placeholder,
  query,
  onQueryChange,
  onInputKeyDown,
  onKeyDown,
  top,
  bottom,
  hints,
  children,
  anchor,
  inputRef,
  inputLabel,
}: FinderDialogProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? ownRef;

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => ref.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open, ref]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogPortal>
        <DialogContent
          showCloseButton={false}
          onKeyDown={onKeyDown}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            ref.current?.focus();
          }}
          className={cn(
            "fixed inset-0 top-0 left-0 z-50 flex h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-[var(--surface-float-base)] p-0 text-sm text-popover-foreground outline-none",
            "sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-[32rem] sm:max-h-[calc(100dvh-2rem)] sm:w-[min(40rem,calc(100vw-1.5rem))] sm:max-w-none sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:border sm:border-[var(--border-weak-base)] sm:shadow-xl",
          )}
          {...(anchor ? { [`data-oc-${anchor}`]: "" } : {})}
        >
          <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1 sm:pt-3.5">
            <DialogTitle className="min-w-0 truncate text-sm font-medium text-[var(--text-strong)]">
              {title}
            </DialogTitle>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              title="Close (esc)"
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="px-3 pb-2">
            <div className="flex h-10 items-center gap-2 rounded-lg border border-[var(--border-base)] bg-[var(--input-base)] px-2.5 focus-within:border-[var(--border-selected)]">
              <Search className="size-4 shrink-0 text-[var(--text-weaker)]" />
              <input
                ref={ref}
                data-oc-finder-search
                value={query}
                onChange={(e) => onQueryChange(e.target.value)}
                onKeyDown={onInputKeyDown}
                placeholder={placeholder}
                aria-label={inputLabel ?? placeholder}
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-strong)] outline-none placeholder:text-[var(--text-weaker)]"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  title="Clear"
                  onClick={() => onQueryChange("")}
                  className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>

          {top ? <div className="px-3 pb-2">{top}</div> : null}

          <div
            data-oc-finder-body
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2"
          >
            {children}
          </div>

          {bottom ? <div className="border-t border-[var(--border-weak-base)] px-3 py-2.5">{bottom}</div> : null}

          {hints && hints.length > 0 ? (
            <div className="hidden items-center gap-3 border-t border-[var(--border-weak-base)] px-3 py-1.5 text-[10px] text-[var(--text-weaker)] [@media(hover:hover)]:flex">
              {hints.slice(0, 4).map((hint, i) => (
                <span key={i}>{hint}</span>
              ))}
            </div>
          ) : null}
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
