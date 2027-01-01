import { useState } from "react";
import { autoRegister } from "../../extensions/registry";
import { shouldCollapsePaste } from "../../lib/paste";

export interface CollapsibleUserTextProps {
  text: string;
}

/** Collapsed long user messages: a two-line CSS clamp plus Show more/less.
 *  The full text lives in the DOM exactly once (selection, find and screen
 *  readers never see a duplicate copy); the copy button reads the message. */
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
  return (
    <div
      data-oc-collapsible-message
      data-expanded={expanded ? "true" : "false"}
      className="mt-1 text-sm leading-relaxed text-[var(--text-strong)] whitespace-pre-wrap break-words"
    >
      <div
        data-oc-message-full-text
        data-oc-message-preview={expanded ? undefined : "true"}
        style={
          expanded
            ? undefined
            : {
                display: "-webkit-box",
                WebkitBoxOrient: "vertical",
                WebkitLineClamp: 2,
                overflow: "hidden",
              }
        }
        className="whitespace-pre-wrap break-words"
      >
        {text}
      </div>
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
