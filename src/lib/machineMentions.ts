/**
 * `@machine` mentions: the composer inserts the same `@name` text token a file
 * mention uses; on send the agent gets the exact paired machine name and id
 * plus one short sentence saying the user means that machine (so the machine
 * tools for shell, subagent and move can use it). The note is idempotent so
 * editing and re-sending an already-expanded message never duplicates it.
 */
import type { Machine } from "./machines";

export function machineMentionToken(machine: Machine): string {
  return `@${machine.name}`;
}

export function machineMentionNote(machine: Machine): string {
  return `The user means the machine ${JSON.stringify(machine.name)} (id: ${machine.id}); use it wherever a tool takes a machine.`;
}

export function tokenBounds(text: string, index: number, token: string): boolean {
  const before = index === 0 ? "" : text[index - 1]!;
  const after = text[index + token.length] ?? "";
  const beforeOk = !before || /[\s(\[{>"'“‘,;:]/.test(before);
  const afterOk = !after || /[\s.,;:!?)\]}'"”’]/.test(after);
  return beforeOk && afterOk;
}

/** Paired machines explicitly mentioned by `@name` token in `text`. */
export function mentionedMachines(text: string, machines: readonly Machine[]): Machine[] {
  if (!text.includes("@")) return [];
  const seen = new Set<string>();
  const found: Machine[] = [];
  const ordered = [...machines].filter((m) => !!m.name).sort((a, b) => b.name.length - a.name.length);
  for (const machine of ordered) {
    const token = machineMentionToken(machine);
    let from = 0;
    for (;;) {
      const index = text.indexOf(token, from);
      if (index === -1) break;
      from = index + token.length;
      if (tokenBounds(text, index, token) && !seen.has(machine.id)) {
        seen.add(machine.id);
        found.push(machine);
        break;
      }
    }
  }
  return found;
}

/** Append the machine note(s) for every mentioned machine not already noted. */
export function withMachineMentions(text: string, machines: readonly Machine[]): string {
  const mentioned = mentionedMachines(text, machines);
  if (mentioned.length === 0) return text;
  const notes = mentioned.map(machineMentionNote).filter((note) => !text.includes(note));
  if (notes.length === 0) return text;
  const base = text.replace(/[ \t\n]+$/, "");
  if (!base) return text;
  return `${base}\n\n${notes.join(" ")}`;
}

// One exact recognisable form: the trailing paragraph we append, with a JSON
// quoted machine name and a real `mch_` + 26 base32 id. Only this exact form
// (never a user's own sentence) is hidden from the user-facing transcript.
export const MACHINE_NOTE_CORE =
  'The user means the machine "(?:[^"\\\\]|\\\\.)*" \\(id: mch_[A-Z2-7]{26}\\); use it wherever a tool takes a machine\\.';
const TRAILING_MACHINE_NOTES = new RegExp(
  `\\n\\n(?:${MACHINE_NOTE_CORE})(?: ${MACHINE_NOTE_CORE})*\\s*$`,
);

/** Hide our own trailing machine-note paragraph from displayed user text. */
export function stripMachineMentionNotes(text: string): string {
  if (!text.includes("The user means the machine ")) return text;
  return text.replace(TRAILING_MACHINE_NOTES, "");
}
