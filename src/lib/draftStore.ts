/**
 * Per-session composer draft ownership (review round 3, finding A).
 *
 * The Composer renders FROM this store; send confirmation is written here
 * from wherever it lands (the direct send, the later unconfirmed-delivery
 * check, or a prepared-draft commit), even when no Composer is mounted.
 * Text and collapsed paste blocks stay persisted in the existing
 * `webui.drafts` / `webui.pasteBlocks` localStorage stores; picked files and
 * attachments are staged in memory per session and follow the same cleanup.
 */
import { useCallback, useSyncExternalStore } from "react";
import type { PendingAttachment } from "./attachments";
import { clearDraft, loadDraft, saveDraft } from "./drafts";
import {
  clearPasteBlocks,
  loadPasteBlocks,
  pasteLabel,
  savePasteBlocks,
  type PasteBlock,
} from "./paste";

export interface PickedDraftFile {
  path: string;
  content?: string;
}

export interface StagedDraft {
  text: string;
  pasteBlocks: PasteBlock[];
  pickedFiles: PickedDraftFile[];
  attachments: PendingAttachment[];
}

const states = new Map<string, StagedDraft>();
const listeners = new Map<string, Set<() => void>>();

function emptyDraft(): StagedDraft {
  return { text: "", pasteBlocks: [], pickedFiles: [], attachments: [] };
}

function persistedDraft(sessionID: string): { text: string; pasteBlocks: PasteBlock[] } {
  try {
    return { text: loadDraft(sessionID), pasteBlocks: loadPasteBlocks(sessionID) };
  } catch {
    return { text: "", pasteBlocks: [] };
  }
}

export function getDraft(sessionID: string): StagedDraft {
  const existing = states.get(sessionID);
  if (existing) return existing;
  const next: StagedDraft = { ...persistedDraft(sessionID), pickedFiles: [], attachments: [] };
  states.set(sessionID, next);
  return next;
}

function emit(sessionID: string): void {
  const set = listeners.get(sessionID);
  if (!set) return;
  for (const listener of [...set]) listener();
}

function persist(sessionID: string, draft: StagedDraft): void {
  try {
    saveDraft(sessionID, draft.text);
  } catch {
    /* storage unavailable */
  }
  try {
    savePasteBlocks(sessionID, draft.pasteBlocks);
  } catch {
    /* storage unavailable */
  }
}

function writeDraft(sessionID: string, next: StagedDraft): void {
  const prev = getDraft(sessionID);
  if (
    prev.text === next.text &&
    prev.pasteBlocks === next.pasteBlocks &&
    prev.pickedFiles === next.pickedFiles &&
    prev.attachments === next.attachments
  ) {
    return;
  }
  states.set(sessionID, next);
  persist(sessionID, next);
  emit(sessionID);
}

function updateField<K extends keyof StagedDraft>(
  sessionID: string,
  field: K,
  value: StagedDraft[K] | ((prev: StagedDraft[K]) => StagedDraft[K]),
): void {
  const prev = getDraft(sessionID);
  const resolved =
    typeof value === "function"
      ? (value as (p: StagedDraft[K]) => StagedDraft[K])(prev[field])
      : value;
  if (resolved === prev[field]) return;
  writeDraft(sessionID, { ...prev, [field]: resolved });
}

export function subscribeDraft(sessionID: string, listener: () => void): () => void {
  let set = listeners.get(sessionID);
  if (!set) {
    set = new Set();
    listeners.set(sessionID, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) listeners.delete(sessionID);
  };
}

type Setter<T> = T | ((prev: T) => T);

export function useComposerDraft(sessionID: string) {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeDraft(sessionID, onStoreChange),
    [sessionID],
  );
  const getSnapshot = useCallback(() => getDraft(sessionID), [sessionID]);
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setText = useCallback((value: Setter<string>) => updateField(sessionID, "text", value), [sessionID]);
  const setPickedFiles = useCallback(
    (value: Setter<PickedDraftFile[]>) => updateField(sessionID, "pickedFiles", value),
    [sessionID],
  );
  const setAttachments = useCallback(
    (value: Setter<PendingAttachment[]>) => updateField(sessionID, "attachments", value),
    [sessionID],
  );
  const setPasteBlocks = useCallback(
    (value: Setter<PasteBlock[]>) => updateField(sessionID, "pasteBlocks", value),
    [sessionID],
  );
  return {
    text: draft.text,
    pasteBlocks: draft.pasteBlocks,
    pickedFiles: draft.pickedFiles,
    attachments: draft.attachments,
    setText,
    setPickedFiles,
    setAttachments,
    setPasteBlocks,
  };
}

/** Move remaining staged state from the draft key to the real session id. */
export function moveDraftSession(fromSessionID: string, toSessionID: string): void {
  const from = getDraft(fromSessionID);
  const to = getDraft(toSessionID);
  const next: StagedDraft = {
    text: from.text || to.text,
    pasteBlocks: [...to.pasteBlocks, ...from.pasteBlocks],
    pickedFiles: [...to.pickedFiles, ...from.pickedFiles],
    attachments: [...to.attachments, ...from.attachments],
  };
  writeDraft(toSessionID, next);
  const cleared = emptyDraft();
  states.set(fromSessionID, cleared);
  try {
    clearDraft(fromSessionID);
  } catch {
    /* storage unavailable */
  }
  try {
    clearPasteBlocks(fromSessionID);
  } catch {
    /* storage unavailable */
  }
  emit(fromSessionID);
}

export interface SentPasteToken {
  id: string;
  placeholder: string;
}

export interface SentDraftRecord {
  id: string;
  /** Draft/staged key at send time (a real session id or `__draft__`). */
  sessionID: string;
  /** Prepared real session id for a first-send draft commit. */
  targetSessionID?: string;
  /** Raw stored draft text that was sent (placeholders included). */
  text: string;
  pasteBlocks: SentPasteToken[];
  attachmentIDs: string[];
  pickedPaths: string[];
  confirmed: boolean;
}

let recordSeq = 0;
const pendingRecords = new Map<string, SentDraftRecord>();
const preparedRecords = new Map<string, SentDraftRecord>();

export function recordSentDraft(
  sessionID: string,
  snapshot: {
    text: string;
    pasteBlocks: PasteBlock[];
    attachments: PendingAttachment[];
    pickedFiles: PickedDraftFile[];
  },
): SentDraftRecord {
  const record: SentDraftRecord = {
    id: `sent_${Date.now().toString(36)}_${++recordSeq}`,
    sessionID,
    text: snapshot.text,
    pasteBlocks: snapshot.pasteBlocks.map((b) => ({ id: b.id, placeholder: pasteLabel(b.lines) })),
    attachmentIDs: snapshot.attachments.map((a) => a.id),
    pickedPaths: snapshot.pickedFiles.map((f) => f.path),
    confirmed: false,
  };
  pendingRecords.set(record.id, record);
  return record;
}

export function bindPreparedSentDraft(targetSessionID: string, record: SentDraftRecord): void {
  record.targetSessionID = targetSessionID;
  preparedRecords.set(targetSessionID, record);
}

export function findPreparedSentDraft(targetSessionID: string): SentDraftRecord | null {
  return preparedRecords.get(targetSessionID) ?? null;
}

export function releasePreparedSentDraft(
  targetSessionID: string,
  record?: SentDraftRecord | null,
): void {
  const current = preparedRecords.get(targetSessionID);
  if (!current || (record && current !== record)) return;
  preparedRecords.delete(targetSessionID);
}

/** Drop bookkeeping without cleaning anything (definite failure or unconfirmed end). */
export function forgetSentDraft(record: SentDraftRecord | null | undefined): void {
  if (!record) return;
  pendingRecords.delete(record.id);
  if (record.targetSessionID) releasePreparedSentDraft(record.targetSessionID, record);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

function removeFirstOccurrence(haystack: string, needle: string): string {
  if (!needle) return haystack;
  const index = haystack.indexOf(needle);
  if (index === -1) return haystack;
  return haystack.slice(0, index) + haystack.slice(index + needle.length);
}

function cleanupText(current: string, record: SentDraftRecord, remainingPastes: PasteBlock[]): string {
  if (!current) return "";
  const sent = record.text;
  if (sent && current === sent) return "";
  if (sent && current.startsWith(sent)) return current.slice(sent.length);
  let next = current;
  if (sent && next.includes(sent)) next = next.replace(sent, "");
  // Never leave a sent block's literal placeholder behind while keeping any
  // placeholder still owned by a staged (e.g. in-flight) block.
  const labels = [...new Set(record.pasteBlocks.map((p) => p.placeholder))];
  for (const label of labels) {
    const remainingCount = remainingPastes.filter((b) => pasteLabel(b.lines) === label).length;
    const sentCount = record.pasteBlocks.filter((p) => p.placeholder === label).length;
    const excess = Math.min(sentCount, Math.max(0, countOccurrences(next, label) - remainingCount));
    for (let i = 0; i < excess; i++) next = removeFirstOccurrence(next, label);
  }
  return next;
}

function removePickedFiles(
  current: PickedDraftFile[],
  sentPaths: string[],
): PickedDraftFile[] {
  if (sentPaths.length === 0) return current;
  const remaining = [...current];
  for (const path of sentPaths) {
    const index = remaining.findIndex((file) => file.path === path);
    if (index !== -1) remaining.splice(index, 1);
  }
  return remaining;
}

/**
 * The ONE cleanup function: remove exactly the items recorded for this send
 * from the stored draft, paste store and staged items of its session. Works
 * without a mounted Composer and is idempotent.
 */
export function confirmSentDraft(record: SentDraftRecord | null | undefined): void {
  if (!record || record.confirmed) return;
  record.confirmed = true;
  pendingRecords.delete(record.id);
  const sessionID = record.sessionID;
  const base = getDraft(sessionID);
  const persisted = persistedDraft(sessionID);
  const sentPasteIDs = new Set(record.pasteBlocks.map((p) => p.id));
  const sentAttachmentIDs = new Set(record.attachmentIDs);
  const remainingPastes = persisted.pasteBlocks.filter((b) => !sentPasteIDs.has(b.id));
  const next: StagedDraft = {
    text: cleanupText(persisted.text, record, remainingPastes),
    pasteBlocks: remainingPastes,
    pickedFiles: removePickedFiles(base.pickedFiles, record.pickedPaths),
    attachments: base.attachments.filter((a) => !sentAttachmentIDs.has(a.id)),
  };
  writeDraft(sessionID, next);
}
