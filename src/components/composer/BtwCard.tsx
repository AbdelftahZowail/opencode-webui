import { useEffect, useRef, useState } from "react";
import { Copy, Sparkles, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import { Markdown } from "../markdown/Markdown";
import { copyText } from "../markdown/clipboard";
import { notify } from "../../lib/notify";
import { Button } from "../ui/button";
import { Spinner } from "../ui";

export interface BtwState {
  question: string;
  answer: string;
  loading: boolean;
  error: string | null;
  asking: boolean;
}

export interface BtwCardProps {
  btw: BtwState | null;
  onAsk: (question: string) => void;
  onDismiss: () => void;
}

export function BtwCard({ btw, onAsk, onDismiss }: BtwCardProps) {
  const [input, setInput] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (btw?.asking) {
      setInput("");
      inputRef.current?.focus();
    }
  }, [btw?.asking]);
  if (!btw) return null;
  return (
    <div
      data-oc-btw-card
      className="mb-2 rounded-lg border border-[color:var(--border-weak-base)] bg-[color:var(--surface-float-base)] px-3 py-2 shadow-sm"
    >
      <div className="flex items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-[color:var(--text-weak)]">
          <Sparkles className="size-3.5 shrink-0 text-[color:var(--text-interactive-base)]" />
          <span className="truncate">Side question{btw.question ? `: ${btw.question}` : ""}</span>
        </span>
        {btw.answer && !btw.loading && (
          <button
            type="button"
            data-oc-btw-copy
            title="Copy answer"
            onClick={() =>
              void copyText(btw.answer).then((ok) => {
                if (!ok) notify({ title: "Copy failed", variant: "destructive" });
              })
            }
            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-[color:var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-strong)]"
          >
            <Copy className="size-3" />
          </button>
        )}
        <button
          type="button"
          data-oc-btw-close
          title="Dismiss"
          onClick={onDismiss}
          className="flex size-6 cursor-pointer items-center justify-center rounded-md text-[color:var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-strong)]"
        >
          <X className="size-3" />
        </button>
      </div>
      {btw.asking ? (
        <form
          className="mt-2 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const q = input.trim();
            if (q) onAsk(q);
          }}
        >
          <input
            ref={inputRef}
            data-oc-btw-input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask a side question…"
            className="h-8 min-w-0 flex-1 rounded-md border border-[color:var(--border-weak-base)] bg-[color:var(--input-base)] px-2 text-sm text-[color:var(--text-strong)] outline-none placeholder:text-[color:var(--text-weaker)] focus:border-[color:var(--border-selected)]"
          />
          <Button type="submit" size="xs" data-oc-btw-ask disabled={!input.trim()}>
            Ask
          </Button>
        </form>
      ) : btw.loading ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-[color:var(--text-weak)]">
          <Spinner className="size-3" /> Thinking…
        </div>
      ) : btw.error ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-[color:var(--surface-critical-strong)]">
          <span data-oc-btw-error className="min-w-0 flex-1 break-words">
            {btw.error}
          </span>
          {btw.question && (
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2"
              onClick={() => onAsk(btw.question)}
            >
              Retry
            </button>
          )}
        </div>
      ) : (
        <div data-oc-btw-answer className="mt-1 max-h-72 overflow-y-auto">
          <Markdown text={btw.answer} />
        </div>
      )}
    </div>
  );
}

autoRegister({
  "composer.btwCard": (p) => (
    <BtwCard
      btw={(p as unknown as { btw: BtwState | null }).btw}
      onAsk={(p as unknown as { onAsk: (q: string) => void }).onAsk}
      onDismiss={(p as unknown as { onDismiss: () => void }).onDismiss}
    />
  ),
});
