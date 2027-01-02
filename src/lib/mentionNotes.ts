/**
 * Hidden trailing notes appended on send for `@machine` and `@chat` mentions.
 * One exact paragraph carries every note; display, edit, undo and copy strip
 * only that exact form and a re-send adds it again.
 */
import type { Machine } from "./machines";
import { machineMentionNote, mentionedMachines, MACHINE_NOTE_CORE } from "./machineMentions";
import {
  CHAT_NOTE_CORE,
  chatMentionNote,
  mentionedChats,
  type ChatMentionTarget,
} from "./chatMentions";

const NOTE_CORE = `(?:${MACHINE_NOTE_CORE}|${CHAT_NOTE_CORE})`;
const TRAILING_NOTES = new RegExp(`\\n\\n(?:${NOTE_CORE})(?: ${NOTE_CORE})*\\s*$`);

/** Append the hidden note(s) for every mentioned machine/chat not already noted. */
export function withMentionNotes(
  text: string,
  machines: readonly Machine[],
  chats: readonly ChatMentionTarget[],
): string {
  const notes = [
    ...mentionedMachines(text, machines).map(machineMentionNote),
    ...mentionedChats(text, chats).map(chatMentionNote),
  ].filter((note) => !text.includes(note));
  if (notes.length === 0) return text;
  const base = text.replace(/[ \t\n]+$/, "");
  if (!base) return text;
  return `${base}\n\n${notes.join(" ")}`;
}

/** Hide our own trailing mention-note paragraph from displayed user text. */
export function stripMentionNotes(text: string): string {
  if (!text.includes("The user means the machine ") && !text.includes("The user mentioned the chat ")) {
    return text;
  }
  return text.replace(TRAILING_NOTES, "");
}
