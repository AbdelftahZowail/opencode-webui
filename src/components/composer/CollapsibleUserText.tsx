import { useMemo, useState, type ReactNode } from "react";
import { autoRegister } from "../../extensions/registry";
import { shouldCollapsePaste } from "../../lib/paste";
import { chatDisplayTitle, findChatMentions } from "../../lib/chatMentions";
import { selectSession, useStore } from "../../store";

export interface CollapsibleUserTextProps {
  text: string;
}

/** Render the user's text, turning known `@chat` mentions into links. */
function renderUserText(text: string, sessions: Array<{ id: string; title: string }>): ReactNode {
  const hits = findChatMentions(text, sessions);
  if (hits.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start > cursor) parts.push(text.slice(cursor, hit.start));
    const label = text.slice(hit.start, hit.end);
    const chatID = hit.chat.id;
    parts.push(
      <button
        key={`${hit.start}:${chatID}`}
        type="button"
        data-oc-chat-mention
        data-oc-chat-id={chatID}
        title={`Open chat: ${chatDisplayTitle(hit.chat.title)}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void selectSession(chatID);
        }}
        className="inline cursor-pointer rounded-sm bg-transparent p-0 align-baseline font-medium text-[color:var(--text-interactive-base)] underline decoration-[color:var(--text-interactive-base)]/40 underline-offset-2 hover:decoration-[color:var(--text-interactive-base)]"
      >
        {label}
      </button>,
    );
    cursor = hit.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/** Collapsed long user messages: a two-line CSS clamp plus Show more/less.
 *  The full text lives in the DOM exactly once (selection, find and screen
 *  readers never see a duplicate copy); the copy button reads the message. */
export function CollapsibleUserText({ text }: CollapsibleUserTextProps) {
  const long = shouldCollapsePaste(text);
  const [expanded, setExpanded] = useState(false);
  const sessions = useStore((s) => s.sessions);
  const chats = useMemo(
    () => sessions.map((s) => ({ id: s.id, title: chatDisplayTitle(s.title) })),
    [sessions],
  );
  const body = renderUserText(text, chats);
  if (!long) {
    return (
      <div className="mt-1 text-sm leading-relaxed text-[var(--text-strong)] whitespace-pre-wrap break-words">
        {body}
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
        {body}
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
