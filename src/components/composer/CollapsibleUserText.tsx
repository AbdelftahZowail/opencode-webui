import { useState } from "react";
import { autoRegister } from "../../extensions/registry";
import { shouldCollapsePaste } from "../../lib/paste";

export interface CollapsibleUserTextProps {
  text: string;
}

/** Collapsed long user messages: two-line preview plus Show more/less, with
 *  the full text always present in the DOM model. */
export function CollapsibleUserText({ text }: CollapsibleUserTextProps) {
  const long = shouldCollapsePaste(text);
  const [expanded, setExpanded] = useState(false);
  if (!long) {
    return (
      <div className="mt-1 text-sm leading-relaxed text-[var(--text-strong)] whitespace-pre-wrap break-words">
        {text}
      </div>
    );
  }
  const preview = text.split("\n").slice(0, 2).join("\n");
  return (
    <div
      data-oc-collapsible-message
      data-expanded={expanded ? "true" : "false"}
      className="mt-1 text-sm leading-relaxed text-[var(--text-strong)] whitespace-pre-wrap break-words"
    >
      {expanded ? (
        <div data-oc-message-full-text>{text}</div>
      ) : (
        <>
          <div data-oc-message-preview className="max-h-12 overflow-hidden">
            {preview}
          </div>
          <span className="sr-only" data-oc-message-full-text>
            {text}
          </span>
        </>
      )}
      <button
        type="button"
        data-oc-message-collapse-toggle
        onClick={() => setExpanded((v) => !v)}
        className="mt-1 cursor-pointer text-xs font-medium text-[color:var(--text-interactive-base)] underline underline-offset-2"
      >
        {expanded ? "Show less" : "Show more"}
      </button>
    </div>
  );
}

autoRegister({
  "message.userText": (p) => (
    <CollapsibleUserText text={(p as unknown as { text: string }).text ?? ""} />
  ),
});
