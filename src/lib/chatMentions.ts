/**
 * `@chat` mentions: another chat is referenced by its title in the composer.
 * The agent receives one short hidden note with the title, exact session id
 * and machine; it reads the chat on demand through the chat_read tool. The
 * transcript shows the user's own `@title` token, which opens that chat.
 */
import type { SessionInfo } from "../api/types";
import type { Machine } from "./machines";
import { tokenBounds } from "./machineMentions";

export interface ChatMentionTarget {
  id: string;
  title: string;
  machineId: string;
  machineName: string;
  updated: number;
}

/** Title shown in the picker and inserted into the message (single line). */
export function chatDisplayTitle(title: string | null | undefined): string {
  const clean = (title ?? "").replace(/\s+/g, " ").trim();
  return clean || "Untitled chat";
}

export function chatMentionToken(chat: { title: string }): string {
  return `@${chatDisplayTitle(chat.title)}`;
}

export function chatMentionNote(chat: ChatMentionTarget): string {
  const machineId = chat.machineId || "local";
  return `The user mentioned the chat ${JSON.stringify(chatDisplayTitle(chat.title))} (id: ${chat.id}, machine: ${JSON.stringify(chat.machineName)} (${machineId})); use chat_read to read it on demand if you need its content.`;
}

// Exact recognisable form of our trailing hidden note (mirrors the client-side
// sentence above; also stripped server-side before quoting another chat).
export const CHAT_NOTE_CORE =
  'The user mentioned the chat "(?:[^"\\\\]|\\\\.)*" \\(id: ses[_-]?[A-Za-z0-9_-]{4,}, machine: "(?:[^"\\\\]|\\\\.)*" \\((?:mch_[A-Z2-7]{26}|local)\\)\\); use chat_read to read it on demand if you need its content\\.';

export function chatTargetForSession(
  session: SessionInfo,
  self: Machine | null,
  machines: readonly Machine[],
): ChatMentionTarget {
  const ownerId = session.machine && session.machine !== self?.id ? session.machine : null;
  const owner = ownerId ? machines.find((m) => m.id === ownerId) ?? null : null;
  return {
    id: session.id,
    title: chatDisplayTitle(session.title),
    machineId: ownerId ?? self?.id ?? "",
    machineName: ownerId ? owner?.name ?? ownerId : self?.name ?? "this machine",
    updated: session.time?.updated ?? 0,
  };
}

export function chatTargetsFromSessions(
  sessions: readonly SessionInfo[],
  self: Machine | null,
  machines: readonly Machine[],
): ChatMentionTarget[] {
  return sessions.map((session) => chatTargetForSession(session, self, machines));
}

export interface ChatMentionOccurrence<T extends { id: string; title: string }> {
  start: number;
  end: number;
  chat: T;
}

/**
 * All `@title` occurrences that resolve to a known chat. Longer titles are
 * claimed first so `@Foo bar` is one mention, never `@Foo` + `bar`, and the
 * caller's order (recent first) breaks duplicate-title ties.
 */
export function findChatMentions<T extends { id: string; title: string }>(
  text: string,
  chats: readonly T[],
): ChatMentionOccurrence<T>[] {
  if (!text.includes("@") || chats.length === 0) return [];
  const ordered = chats
    .map((chat, index) => ({ chat, title: chatDisplayTitle(chat.title) || chat.title, index }))
    .filter((entry) => !!entry.title)
    .sort((a, b) => b.title.length - a.title.length || a.index - b.index);
  const taken: Array<{ start: number; end: number }> = [];
  const hits: ChatMentionOccurrence<T>[] = [];
  for (const entry of ordered) {
    const token = `@${entry.title}`;
    let from = 0;
    for (;;) {
      const index = text.indexOf(token, from);
      if (index === -1) break;
      from = index + token.length;
      if (!tokenBounds(text, index, token)) continue;
      const end = index + token.length;
      if (taken.some((range) => !(end <= range.start || index >= range.end))) continue;
      taken.push({ start: index, end });
      hits.push({ start: index, end, chat: entry.chat });
    }
  }
  hits.sort((a, b) => a.start - b.start);
  return hits;
}

/** Known chats explicitly mentioned by an `@title` token in `text`. */
export function mentionedChats<T extends { id: string; title: string }>(
  text: string,
  chats: readonly T[],
): T[] {
  const seen = new Set<string>();
  const found: T[] = [];
  for (const hit of findChatMentions(text, chats)) {
    if (seen.has(hit.chat.id)) continue;
    seen.add(hit.chat.id);
    found.push(hit.chat);
  }
  return found;
}
