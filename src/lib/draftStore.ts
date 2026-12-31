/**
 * Per-session composer draft ownership (review round 3, finding A).
 *
 * The Composer renders FROM this store; send confirmation is written here
 * from wherever it lands (the direct send, the later unconfirmed-delivery
 * check, or a prepared-draft commit), even when no Composer is mounted.
 * Text and collapsed paste blocks stay persisted in the existing
 * `webui.drafts` / `webui.pasteBlocks` localStorage stores; picked files,
 * uploads and attachments are staged in memory per session and follow the
 * same cleanup. Memory is the source of truth: storage is only a copy, so a
 * quota/private-mode failure never drops or corrupts staged text.
 */
import { useCallback, useSyncExternalStore } from "react";
import type { PendingAttachment } from "./attachments";
import type { UploadEntry } from "./uploads";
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
  uploads: UploadEntry[];
}

const states = new Map<string, StagedDraft>();
const listeners = new Map<string, Set<() => void>>();
const textRevisions = new Map<string, number>();

function emptyDraft(): StagedDraft {
  return { text: "", pasteBlocks: [], pickedFiles: [], attachments: [], uploads: [] };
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
  const next: StagedDraft = {
    ...persistedDraft(sessionID),
    pickedFiles: [],
    attachments: [],
    uploads: [],
  };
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
    prev.attachments === next.attachments &&
    prev.uploads === next.uploads
  ) {
    return;
  }
  if (prev.text !== next.text) {
    textRevisions.set(sessionID, (textRevisions.get(sessionID) ?? 0) + 1);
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
  const setUploads = useCallback(
    (value: Setter<UploadEntry[]>) => updateField(sessionID, "uploads", value),
    [sessionID],
  );
  return {
    text: draft.text,
    pasteBlocks: draft.pasteBlocks,
    pickedFiles: draft.pickedFiles,
    attachments: draft.attachments,
    uploads: draft.uploads,
    setText,
    setPickedFiles,
    setAttachments,
    setPasteBlocks,
    setUploads,
  };
}

/** Store-facing draft text setter (prepared-draft bookkeeping, direct sends). */
export function setDraftText(sessionID: string, text: string): void {
  updateField(sessionID, "text", text);
}

export function setDraftTextFor(sessionID: string, value: Setter<string>): void {
  updateField(sessionID, "text", value);
}

export function setDraftPickedFilesFor(sessionID: string, value: Setter<PickedDraftFile[]>): void {
  updateField(sessionID, "pickedFiles", value);
}

export function setDraftUploadsFor(sessionID: string, value: Setter<UploadEntry[]>): void {
  updateField(sessionID, "uploads", value);
}

/** Find which session draft currently owns an upload entry (survives draft move). */
export function findUploadSession(uploadID: string): string | null {
  for (const [sessionID, draft] of states) {
    if (draft.uploads.some((u) => u.id === uploadID)) return sessionID;
  }
  return null;
}

/** Move remaining staged state from the draft key to the real session id. */
export function moveDraftSession(fromSessionID: string, toSessionID: string): void {
  if (fromSessionID === toSessionID) return;
  const from = getDraft(fromSessionID);
  const to = getDraft(toSessionID);
  const next: StagedDraft = {
    text: from.text || to.text,
    pasteBlocks: [...to.pasteBlocks, ...from.pasteBlocks],
    pickedFiles: [...to.pickedFiles, ...from.pickedFiles],
    attachments: [...to.attachments, ...from.attachments],
    uploads: [...to.uploads, ...from.uploads],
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
  /** Draft text revision when the send snapshot was taken (detects retypes). */
  textRevision?: number;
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
    textRevision: textRevisions.get(sessionID) ?? 0,
    pasteBlocks: snapshot.pasteBlocks.map((b) => ({ id: b.id, placeholder: pasteLabel(b) })),
    attachmentIDs: snapshot.attachments.map((a) => a.id),
    pickedPaths: snapshot.pickedFiles.map((f) => f.path),
    confirmed: false,
  };
  pendingRecords.set(record.id, record);
  return record;
}

/** Record only the typed buffer a shell/engine command consumes. */
export function recordSentText(sessionID: string, text: string): SentDraftRecord {
  return recordSentDraft(sessionID, {
    text,
    pasteBlocks: [],
    attachments: [],
    pickedFiles: [],
  });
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

/**
 * Remove the sent buffer from `current` while preserving everything the user
 * typed or edited during the flight. Only exact extensions, contained copies,
 * or pure insertions/deletions inside the sent text are trimmed; an unrelated
 * replacement/edit is left untouched so user-typed characters are never
 * eaten. If the draft was edited back to the identical sent text, keep it.
 */
function removeSentText(current: string, sent: string, edited: boolean): string {
  if (!sent) return current;
  if (current === sent) return edited ? current : "";
  if (current.startsWith(sent)) return current.slice(sent.length);
  if (current.endsWith(sent)) return current.slice(0, current.length - sent.length);
  const direct = current.indexOf(sent);
  if (direct !== -1) return current.slice(0, direct) + current.slice(direct + sent.length);

  const m = sent.length;
  const n = current.length;
  let prefix = 0;
  while (prefix < m && prefix < n && sent[prefix] === current[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    sent[m - 1 - suffix] === current[n - 1 - suffix]
  ) {
    suffix++;
  }
  const sentMiddle = sent.slice(prefix, m - suffix);
  const currentMiddle = current.slice(prefix, n - suffix);
  // Pure insertion inside the sent text: keep exactly the inserted text.
  if (sentMiddle.length === 0) return currentMiddle;
  // Pure deletion from the sent text: nothing user-typed remains.
  if (currentMiddle.length === 0) return "";
  // Substitution / unrelated edit: preserve the user's current buffer.
  return current;
}

function cleanupText(current: string, record: SentDraftRecord, remainingPastes: PasteBlock[]): string {
  void remainingPastes;
  if (!current) return "";
  const baseRevision = textRevisions.get(record.sessionID) ?? 0;
  const edited = record.textRevision !== undefined && baseRevision !== record.textRevision;
  return removeSentText(current, record.text, edited);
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
 * without a mounted Composer and is idempotent. Memory is the truth here;
 * localStorage is only updated as a side effect by writeDraft.
 */
export function confirmSentDraft(record: SentDraftRecord | null | undefined): void {
  if (!record || record.confirmed) return;
  record.confirmed = true;
  pendingRecords.delete(record.id);
  const sessionID = record.sessionID;
  const base = getDraft(sessionID);
  const sentPasteIDs = new Set(record.pasteBlocks.map((p) => p.id));
  const sentAttachmentIDs = new Set(record.attachmentIDs);
  const remainingPastes = base.pasteBlocks.filter((b) => !sentPasteIDs.has(b.id));
  const next: StagedDraft = {
    text: cleanupText(base.text, record, remainingPastes),
    pasteBlocks: remainingPastes,
    pickedFiles: removePickedFiles(base.pickedFiles, record.pickedPaths),
    attachments: base.attachments.filter((a) => !sentAttachmentIDs.has(a.id)),
    uploads: base.uploads,
  };
  writeDraft(sessionID, next);
}

/** Drop in-memory staged items for a closed session (persisted text/pastes stay). */
export function releaseDraftMemory(sessionID: string): void {
  const draft = states.get(sessionID);
  if (!draft) return;
  if (draft.attachments.length === 0 && draft.pickedFiles.length === 0) return;
  writeDraft(sessionID, { ...draft, pickedFiles: [], attachments: [] });
}

/** Forget a deleted/retired session's draft completely. */
export function forgetDraftSession(sessionID: string): void {
  const existing = states.get(sessionID);
  states.delete(sessionID);
  try {
    clearDraft(sessionID);
  } catch {
    /* storage unavailable */
  }
  try {
    clearPasteBlocks(sessionID);
  } catch {
    /* storage unavailable */
  }
  if (existing) emit(sessionID);
}

// Another tab writing the persisted draft/paste keys updates in-memory state
// so a stale copy never lingers in this tab.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== "webui.drafts" && event.key !== "webui.pasteBlocks") return;
    for (const [sessionID, draft] of [...states]) {
      const persisted = persistedDraft(sessionID);
      const samePastes =
        draft.pasteBlocks.length === persisted.pasteBlocks.length &&
        draft.pasteBlocks.every(
          (block, i) =>
            block.id === persisted.pasteBlocks[i]!.id &&
            block.text === persisted.pasteBlocks[i]!.text &&
            block.lines === persisted.pasteBlocks[i]!.lines &&
            block.ordinal === persisted.pasteBlocks[i]!.ordinal &&
            block.name === persisted.pasteBlocks[i]!.name,
        );
      if (draft.text === persisted.text && samePastes) continue;
      states.set(sessionID, {
        ...draft,
        text: persisted.text,
        pasteBlocks: persisted.pasteBlocks,
      });
      emit(sessionID);
    }
  });
}
