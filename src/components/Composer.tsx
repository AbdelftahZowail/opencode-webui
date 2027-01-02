import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ClipboardPaste, ListTree, Paperclip, Pencil, Send, Square, Terminal, X } from "lucide-react";
import { api } from "../api/client";
import { getMachines, getSelf, machineOfSession, newSessionMachine, setNewSessionMachine, type Machine } from "../lib/machines";
import { machineMentionToken } from "../lib/machineMentions";
import { withMentionNotes } from "../lib/mentionNotes";
import { chatTargetsFromSessions } from "../lib/chatMentions";
import { quoteLines } from "../lib/composerQuote";
import type { PromptFile, PtyInfo, ShellInfo } from "../api/client";
import type { AgentInfo, CommandInfo, FileAttachment, ModelInfo, SkillInfo, UserMessage } from "../api/types";
import {
  attachmentPromptFile,
  collectImageAttachments,
  engineImageMimeFromName,
  fileToAttachment,
  isEngineImageFile,
  isEngineImageMime,
  normalizeImageMime,
  type PendingAttachment,
} from "../lib/attachments";
import {
  backgroundSubagents,
  childSessionsOf,
  closeStashPanel,
  compactSession,
  consumeRevertPrompt,
  consumeStashPrompt,
  forkSession,
  focusedPaneKey,
  interrupt,
  isDraftSession,
  loadSessionDetail,
  moveSessionToDirectory,
  newSession,
  prepareDraftSend,
  commitPreparedDraft,
  preparedDraftSendFailed,
  closeRunsPanel,
  openDebug,
  openDiffViewer,
  openMcpServers,
  openOpenPicker,
  openPair,
  openRunsPanel,
  openSessionList,
  openStashPanel,
  openTimeline,
  redoSession,
  refreshStash,
  refreshSessions,
  renameSession,
  requestInterrupt,
  requestShellPanel,
  selectSession,
  sendCommand,
  sendPromptTo,
  sendShell,
  signalUI,
  startDraftSession,
  stashPopEntry,
  stashPromptText,
  switchAgent,
  switchModel,
  undoSession,
  useStore,
  getState,
  type SendPromptOptions,
} from "../store";
import { registerPoller } from "../lib/scheduler";
import { recordModelUsed, resolveNewSessionModel } from "../lib/modelMemory";
import { notify } from "../lib/notify";
import { copyText } from "./markdown/clipboard";
import { lastAssistantResponseText } from "../lib/grouping";
import { ASK_ASIDE_EVENT, OPEN_SEARCH_EVENT, type AskAsideDetail } from "../lib/uiEvents";
import { reloadEngineConfig } from "../lib/engineActions";
import { openSettings } from "./settings/SettingsDialog";
import { hasCoarsePointer } from "../lib/platform";
import { isHardwareKeyEvent, isSoftKeyboardDevice } from "../lib/composerKeyboard";
import {
  deleteUpload,
  isTextFile,
  startUpload,
  TEXT_FILE_MAX_BYTES,
  type UploadEntry,
  type UploadResult,
} from "../lib/uploads";
import { findHome } from "../lib/workspaces";
import { contractHome, resolveDirectory } from "../lib/dirRecents";
import {
  expandAllPastes,
  findBlockPlaceholders,
  findPlaceholder,
  makePasteBlock,
  pasteLabel,
  pastePreview,
  shouldCollapsePaste,
  type PasteBlock,
} from "../lib/paste";
import {
  bindPreparedSentDraft,
  confirmSentDraft,
  findUploadSession,
  forgetSentDraft,
  getDraft,
  recordSentDraft,
  recordSentText,
  setDraftPickedFilesFor,
  setDraftTextFor,
  setDraftUploadsFor,
  useComposerDraft,
} from "../lib/draftStore";
import { STREAM_MODE_SHORT, getPrefs, nextStreamMode, setPref, subscribePrefs, type Prefs } from "../prefs";
import { Target, autoRegister, getContributions, subscribeRegistry, type SlashContribution } from "../extensions/registry";
import { Slot } from "../extensions/slots";
import { openConnect } from "./ConnectDialog";
import { AgentPicker, ModelPicker, VariantPicker } from "./Pickers";
import { FilePicker, type MentionPick } from "./FilePicker";
// Side-effect import: registers the `directory.picker` target rendered via
// <Target> below (autoRegister runs on module load).
import "./DirectoryPicker";
// Side-effect import: registers the `composer.usageBar` core default (defined
// in its own file) rendered via <Target> below.
import "./ComposerUsageBar";
// Side-effect import: registers the `composer.btwCard` target rendered below.
import "./composer/BtwCard";
import type { BtwState } from "./composer/BtwCard";
// Side-effect import: registers the `composer.uploads` target rendered below.
import "./composer/UploadChips";
import { downloadTranscript } from "./SessionMenu";
import { Spinner } from "./ui";
import { Button } from "@/components/ui/button";
import {
  commandMove,
  commandSelectActive,
  Command,
  CommandEmpty,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { useKeyboardOpen } from "../hooks/useKeyboardOpen";
import { useCatalog } from "../lib/catalog";
import {
  readClipboardPayload,
  registerComposerPasteHandler,
  type ComposerPastePayload,
} from "../lib/composerPaste";
import {
  agentsCatalog,
  commandsCatalog,
  modelsCatalog,
  skillsCatalog,
} from "../lib/catalogs";

function composerMachine(sessionID: string): string | null | undefined {
  return isDraftSession(sessionID) ? newSessionMachine() : machineOfSession(sessionID);
}

const EMPTY_COMMANDS: CommandInfo[] = [];
const EMPTY_SKILLS: SkillInfo[] = [];
const EMPTY_MODELS: ModelInfo[] = [];
const EMPTY_AGENTS: AgentInfo[] = [];

type PasteUndoEntry =
  | { kind: "insert"; blockId: string; label: string }
  | {
      kind: "remove";
      blockId: string;
      block: PasteBlock;
      blockIndex: number;
      start: number;
      removedText: string;
    };

// ---- slash menu (v2 TUI autocomplete parity) -----------------------------
//
// Upstream (packages/tui/src/component/prompt/autocomplete.tsx) shows ONE
// flat list for "/" mode: built-in palette actions that have a slashName and
// server commands, sorted alphabetically by display, capped at 10 items,
// fuzzy-filtered over [name, description, aliases]. Built-ins without
// arguments execute immediately on select; argument-taking built-ins, server
// commands and skills insert "/<name> " into the input (insert-with-args) and
// show a muted [text] marker. Rows show the display text plus a muted trailing
// description — no icons, no group headings.

const SLASH_MENU_LIMIT = 10;

/**
 * Cap staged attachments so one paste/drop can't build an unbounded request.
 * The engine accepts several images per prompt; this is a UI sanity limit.
 */
const MAX_ATTACHMENTS = 8;

interface SlashEntry {
  key: string;
  display: string;
  /** Primary name first, then aliases — matched without the leading "/". */
  names: string[];
  description?: string;
  /** Accepts trailing text after the command token. */
  takesText?: boolean;
  onSelect: () => void;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i === needle.length) return true;
  }
  return i === needle.length;
}

/**
 * Approximation of the TUI's fuzzysort.go over keys [display/value,
 * description, aliases] with threshold 0 and the ×2 boost for targets that
 * start with the typed query: prefix > alias-prefix > substring >
 * subsequence > description. Deterministic and dependency-free.
 */
function filterSlashEntries(entries: SlashEntry[], query: string): SlashEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries.slice(0, SLASH_MENU_LIMIT);
  const hits: { entry: SlashEntry; score: number }[] = [];
  for (const entry of entries) {
    let score = 0;
    const primary = `/${entry.names[0]}`;
    if (primary.startsWith(`/${q}`)) {
      score = 1000;
    } else if (primary.includes(q)) {
      score = 600;
    } else if (isSubsequence(q, primary)) {
      score = 200;
    } else {
      for (const alias of entry.names.slice(1)) {
        const target = `/${alias}`;
        if (target.startsWith(`/${q}`)) {
          score = Math.max(score, 800);
        } else if (target.includes(q)) {
          score = Math.max(score, 400);
        }
      }
    }
    // Description matching mirrors upstream's slash-only description key.
    if (score < 100 && entry.description?.toLowerCase().includes(q)) score = 100;
    if (score > 0) hits.push({ entry, score });
  }
  hits.sort((a, b) => b.score - a.score || a.entry.display.localeCompare(b.entry.display));
  return hits.slice(0, SLASH_MENU_LIMIT).map((hit) => hit.entry);
}

/** A built-in slash action wired to a UI capability (TUI palette parity). */
interface SlashAction {
  name: string;
  aliases?: string[];
  description?: string;
  /** Selecting inserts "/name " and waits for a second Enter with arguments. */
  takesText?: boolean;
  /** Executes when selected (no args) or submitted as "/name args". */
  run: (args: string) => void;
}

function usePrefs(): Prefs {
  const [prefs, setPrefs] = useState<Prefs>(getPrefs);
  useEffect(() => subscribePrefs(() => setPrefs(getPrefs())), []);
  return prefs;
}

/**
 * Live shells (backgrounded or currently-running commands) and PTYs for the
 * session's workspace, feeding the runs chips. Polling is owned by the
 * scheduler: ~5s while anything is live, ~15s in a quiet visible tab,
 * nothing while the tab is hidden (the old own-setInterval + hidden check).
 */
function useRunningRuns(location: string | undefined, machine: string | null | undefined): { shells: ShellInfo[]; ptys: PtyInfo[] } {
  const [runs, setRuns] = useState<{ shells: ShellInfo[]; ptys: PtyInfo[] }>({ shells: [], ptys: [] });
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const loc = { ...(location ? { directory: location } : {}), machine };
        const [shells, ptys] = await Promise.all([api.shellList(loc), api.ptyList(loc)]);
        if (cancelled) return;
        setRuns({ shells: shells.data, ptys: ptys.data });
      } catch {
        /* transient; keep last lists */
      }
    }
    void load();
    return registerPoller({
      name: "composer-runs",
      minInterval: 5_000,
      intervals: { live: 5_000, idle: 15_000 },
      run: () => load(),
    });
  }, [location, machine]);
  return runs;
}

/** Close-on-outside-click ref for the meta-row dropdowns. */
function useDismiss(active: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [active, onClose]);
  return ref;
}

/** Caret to the very end of a textarea — for programmatic-focus paths. */
function placeCaretEnd(el: HTMLTextAreaElement) {
  const len = el.value.length;
  el.setSelectionRange(len, len);
}

// Upload runs survive composer remounts (draft -> real session commit) so a
// file started during the first send still lands in the committed session.
const activeUploadRuns = new Map<string, Promise<UploadResult | null>>();
const activeUploadAborts = new Map<string, () => void>();

export interface ComposerProps {
  sessionID: string;
  /** DOM id suffix — every split pane mounts its own composer. */
  paneKey?: string;
  /** In-pane navigation (fork, /sessions, agents menu, Backspace-to-parent). */
  onNavigate?: (sessionID: string | null) => void;
}

export function Composer({
  sessionID,
  paneKey = "main",
  onNavigate,
}: ComposerProps) {
  const machine = composerMachine(sessionID);
  const modelsCat = useMemo(() => modelsCatalog(machine), [machine]);
  const agentsCat = useMemo(() => agentsCatalog(machine), [machine]);
  const commandsCat = useMemo(() => commandsCatalog(machine), [machine]);
  const skillsCat = useMemo(() => skillsCatalog(machine), [machine]);
  // Navigation inside a split must swap THAT pane, not the whole app.
  const go = (sid: string | null) => (onNavigate ? onNavigate(sid) : void selectSession(sid));
  // The unsent message + staged items live in the session draft store; the
  // mounted Composer renders from it and follows external send cleanup.
  const {
    text,
    pickedFiles,
    attachments,
    pasteBlocks,
    uploads,
    setText,
    setPickedFiles,
    setAttachments,
    setPasteBlocks,
  } = useComposerDraft(sessionID);
  const [busy, setBusy] = useState(false);
  // Mobile keyboard: while a text entry owns focus (keyboard open) only the
  // typing box rides above it — the meta-row (runs/shell/pickers) and hint
  // line collapse on <sm. Shared hook so strips/activity/chip gate on the
  // same value. Desktop keeps everything visible.
  const inputFocused = useKeyboardOpen();
  const prefs = usePrefs();
  const softKeyboard = useMemo(() => isSoftKeyboardDevice(), []);
  const hardwareKeyboardRef = useRef(false);
  // The active-region string present when the menu was last dismissed; the
  // menu stays closed for exactly that region (upstream closes on select and
  // reopens on typing). Keyed on the caret-anchored region rather than the
  // whole buffer so dismissal still lands while trailing text exists.
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [dragDepth, setDragDepth] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [shellMode, setShellMode] = useState(false);
  const applyPasteRef = useRef<((payload: ComposerPastePayload) => boolean) | null>(null);
  const pasteUndoRef = useRef<PasteUndoEntry[]>([]);
  const [btw, setBtw] = useState<BtwState | null>(null);
  const btwSeqRef = useRef(0);
  const askBtwRef = useRef<(question: string) => void>(() => {});
  const models = useCatalog(modelsCat, EMPTY_MODELS, { eager: true });
  const agents = useCatalog(agentsCat, EMPTY_AGENTS, { eager: true });
  const running = useStore((s) => s.running[sessionID] ?? false);
  const queued = useStore((s) => !!s.queued[sessionID]);
  const interruptArmed = useStore((s) => s.interruptArmed);
  const messages = useStore((s) => s.messages[sessionID]);
  const detail = useStore((s) => s.sessionDetails[sessionID]);
  // Subagent pages: Backspace-on-empty returns to the parent session.
  const parentID = useStore(
    (s) => s.sessions.find((x) => x.id === sessionID)?.parentID ?? s.sessionDetails[sessionID]?.parentID,
  );
  const [registryVersion, setRegistryVersion] = useState(0);
  useEffect(() => subscribeRegistry(() => setRegistryVersion((v) => v + 1)), []);
  const slashExtensions = useMemo(() => getContributions<SlashContribution>("slash"), [registryVersion]);
  const sessionLocation = useStore((s) => s.sessions.find((x) => x.id === sessionID)?.location?.directory);
  const sessions = useStore((s) => s.sessions);
  // Home directory for `~` expansion (derived from known workspaces, the same
  // helper the sidebar uses). R8 directory completion + `/cd`.
  const home = useMemo(() => findHome(sessions.map((s) => s.location?.directory)), [sessions]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** Hidden `<input type=file>` behind the attachment (paperclip) button. */
  const fileInputRef = useRef<HTMLInputElement>(null);
  /**
   * Caret offset in the textarea. The slash menu anchors on the text BEFORE
   * the caret, so caret movement alone (arrows, click) must reach the render.
   */
  const [caret, setCaret] = useState(0);
  /** Pull the live caret into state — wired to change/select/click/keyup. */
  function syncCaret(el: HTMLTextAreaElement) {
    setCaret(el.selectionStart ?? el.value.length);
  }

  // Per-session prompt history, TUI-style: derived from THIS session's real
  // persisted user messages (newest first), replacing the old global
  // localStorage history. Optimistic copies (msg_local_) are skipped — the
  // poll reconciler swaps them for real messages, which land here naturally.
  const historyTexts = useMemo(
    () =>
      (messages ?? [])
        .filter((m): m is UserMessage => m.type === "user" && !m.id.startsWith("msg_local_"))
        .map((m) => m.text)
        .filter((t) => t && !t.startsWith("/"))
        .reverse(),
    [messages],
  );
  /** Position in historyTexts while walking; null = not navigating. */
  const [histIdx, setHistIdx] = useState<number | null>(null);
  /** Buffer captured when the walk started, restored when walking past the end. */
  const histDraftRef = useRef("");

  useEffect(() => {
    setHistIdx(null);
    pasteUndoRef.current = [];
    btwSeqRef.current += 1;
    setBtw(null);
  }, [sessionID]);

  // Meta-row run indicators: child/subagent sessions of this session plus
  // live shells (backgrounded / currently-running commands) and PTYs.
  const children = useStore((s) => childSessionsOf(s.sessions, sessionID));
  const runningMap = useStore((s) => s.running);
  const activeIDs = useStore((s) => s.activeIDs);
  const runs = useRunningRuns(sessionLocation, machine);
  const isChildRunning = (id: string) => runningMap[id] || activeIDs.includes(id);
  const runningChildrenCount = children.filter((c) => isChildRunning(c.id)).length;
  const runningShellCount =
    runs.shells.filter((s) => s.status === "running").length + runs.ptys.filter((p) => p.status === "running").length;
  // One chip for both run kinds, opening the shared RunsPanel (same as ↓).
  const shellTotal = runs.shells.length + runs.ptys.length;
  const agentsLabel =
    children.length > 0
      ? runningChildrenCount > 0
        ? `${runningChildrenCount}/${children.length} agents`
        : `${children.length} agents`
      : null;
  const shellsLabel =
    shellTotal > 0
      ? runningShellCount > 0
        ? `${runningShellCount}/${shellTotal} shells`
        : `${shellTotal} shells`
      : null;
  const agentsRunning = runningChildrenCount > 0;
  const shellsRunning = runningShellCount > 0;
  const runsPanelOpen = useStore((s) => s.runsPanelOpen);
  const [skillsMenu, setSkillsMenu] = useState(false);
  const skillsMenuRef = useDismiss(skillsMenu, () => setSkillsMenu(false));
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const pendingEdit = useStore((s) => s.pendingEdit);
  const isEditingThisSession = pendingEdit?.sessionID === sessionID;

  /** Programmatic refocus: focus plus caret at the buffer's end. */
  function refocusComposer() {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    placeCaretEnd(el);
    setCaret(el.value.length);
  }

  /**
   * Extension seam for voice input extensions: space-join `insert` onto the
   * current draft and hand focus back to the textarea. Passed as rich props on
   * the `composer.sendActions` leaf target — extensions must prefer this over
   * writing `webui.drafts` in localStorage (the composer's `text` state would
   * not pick an external write up, and the next keystroke would clobber it).
   */
  function appendDraft(insert: string) {
    const clean = insert.trim();
    if (!clean) return;
    setHistIdx(null);
    setText((prev) => {
      const base = prev.replace(/\s+$/, "");
      return base === "" ? clean : `${base} ${clean}`;
    });
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      placeCaretEnd(el);
      setCaret(el.value.length);
    });
  }

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    placeCaretEnd(el);
    // Mobile: don't steal focus on mount / session switch — no user gesture has
    // happened yet, so it would yank up the on-screen keyboard. Desktop keeps
    // the TUI-style "ready to type" focus. Caret state stays honest either way.
    if (!hasCoarsePointer()) el.focus();
    // Keep the caret STATE honest too — a restored draft ending in "/" must
    // not flash the slash menu from a stale offset-0 region.
    setCaret(el.value.length);
  }, [sessionID]);

  /** Re-stage a restored message's files (edit / undo): images as removable
   *  attachments, other files as picked-file mention chips. */
  function restoreMessageFiles(files: FileAttachment[]) {
    if (files.length === 0) return;
    const restoredAtts: PendingAttachment[] = [];
    const restoredPicked: { path: string; content?: string }[] = [];
    for (const file of files) {
      const mime =
        engineImageMimeFromName(file.name) ??
        (isEngineImageMime(file.mime) ? normalizeImageMime(file.mime) : undefined);
      if (mime) {
        let uri = "";
        if (file.data) uri = `data:${mime};base64,${file.data}`;
        else if (file.source?.type === "uri") uri = file.source.uri;
        if (!uri) continue;
        const name = file.name || "image";
        restoredAtts.push({
          id: `att_restored_${Date.now().toString(36)}_${restoredAtts.length}_${Math.random().toString(36).slice(2, 6)}`,
          name,
          mime,
          uri,
        });
        continue;
      }
      let path = file.name ?? "";
      if (!path && file.source?.type === "uri") {
        const uri = file.source.uri;
        if (uri.startsWith("file://")) {
          try {
            path = decodeURIComponent(new URL(uri).pathname);
          } catch {
            /* no display name either */
          }
        } else if (uri.startsWith("/")) {
          path = uri;
        }
      }
      if (path) restoredPicked.push({ path });
    }
    if (restoredAtts.length > 0) {
      setAttachments((prev) => {
        const have = new Set(prev.map((a) => `${a.name}|${a.uri}`));
        return [...prev, ...restoredAtts.filter((a) => !have.has(`${a.name}|${a.uri}`))];
      });
    }
    if (restoredPicked.length > 0) {
      setPickedFiles((prev) => {
        const have = new Set(prev.map((f) => f.path));
        return [...prev, ...restoredPicked.filter((f) => !have.has(f.path))];
      });
    }
  }

  // /undo and message edit hand the reverted message's text and files back to
  // the composer so they can be edited and re-sent.
  const revertPrompt = useStore((s) => s.revertPrompt);
  const revertFiles = useStore((s) => s.revertFiles);
  useEffect(() => {
    if (revertPrompt === null) return;
    setText(revertPrompt);
    restoreMessageFiles(revertFiles);
    consumeRevertPrompt();
    // Land the caret at the END so an Edit/undo puts the text in the
    // composer ready to continue typing, not with the cursor at offset 0.
    setCaret(revertPrompt.length);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      // Only the focused pane's composer takes focus — a split view mounts
      // one per pane and the global revertPrompt reaches all of them.
      if (focusedPaneKey() === paneKey) el.focus();
      placeCaretEnd(el);
    });
  }, [revertPrompt, revertFiles]);

  // P6 stash: popping an entry hands its text to the composer (same one-shot
  // channel as /undo). The panel owns the list; the composer owns the buffer.
  const stashPrompt = useStore((s) => s.stashPrompt);
  useEffect(() => {
    if (stashPrompt === null) return;
    setText(stashPrompt);
    consumeStashPrompt();
    setCaret(stashPrompt.length);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      if (focusedPaneKey() === paneKey) el.focus();
      placeCaretEnd(el);
    });
  }, [stashPrompt]);

  // The stash panel replaces the composer in its slot (RunsPanel idiom), so
  // typing/pasting anywhere must dismiss it the same way it dismisses the
  // runs panel — see composerHandoff.ts.
  const stashOpen = useStore((s) => s.stashPanelOpen);
  const stashCount = useStore((s) => s.stashEntries.length);
  const stashEntries = useStore((s) => s.stashEntries);

  // The slash menu keys off the ACTIVE REGION — the buffer from index 0 up to
  // the caret. Typing "/" at position 0 of a longer buffer ("/" into "explain
  // this") opens it exactly like a bare "/expl…" would; text after the caret
  // is invisible to the trigger and to the filter query. With the caret at
  // the end the region IS the whole buffer, so the classic rule is unchanged.
  const caretPos = Math.min(caret, text.length);
  const slashRegion = text.slice(0, caretPos);
  const isSlash =
    !shellMode &&
    slashRegion.startsWith("/") &&
    // Upstream hides once a command word is followed by argument text
    // ("/init extra"); a lone trailing space stays open with an empty filter.
    // Both tests read the region only, so "/init" stays open even when the
    // full buffer carries arguments beyond the caret.
    !/^\S+\s+\S/.test(slashRegion) &&
    dismissedAt !== slashRegion;
  const slashQuery = slashRegion.slice(1);
  // Cached rows show immediately; opening the slash menu refreshes commands
  // (eager-loaded at mount) and the large skill catalog (lazy until needed),
  // throttled to once per 5 s by the shared catalog cache.
  const commands = useCatalog(commandsCat, EMPTY_COMMANDS, { eager: true, active: isSlash });
  const skills = useCatalog(skillsCat, EMPTY_SKILLS, { active: isSlash || skillsMenu });

  /**
   * R8 `session.cd`: resolve a typed directory (`~`, `~/`, `../`, absolute are
   * all handled by `resolveDirectory`) and move the session there — or, for a
   * draft, set the home workspace new sessions open in. With no argument,
   * open the directory picker. `/move` shares this exactly.
   */
  function applyDirectory(dir: string) {
    if (isDraftSession(sessionID)) {
      startDraftSession(dir);
      notify({ title: `New sessions open in ${contractHome(dir, home)}` });
      return;
    }
    void moveSessionToDirectory(sessionID, dir)
      .then(() => notify({ title: `Moved to ${contractHome(dir, home)}` }))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        notify({ title: `Move failed: ${msg}`, variant: "destructive" });
      });
  }

  function runDirectory(args: string) {
    const dir = resolveDirectory(args.trim(), { home, base: sessionLocation });
    if (!dir) {
      setDirPickerOpen(true);
      return;
    }
    applyDirectory(dir);
  }

  const BTW_INSTRUCTION =
    "The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions.";

  function askBtw(question: string) {
    const q = question.trim();
    // Reopening the question form (or asking again) supersedes any in-flight
    // answer so a late response can never overwrite the open input.
    const seq = ++btwSeqRef.current;
    if (!q) {
      setBtw({ question: "", answer: "", loading: false, error: null, asking: true });
      return;
    }
    if (isDraftSession(sessionID)) {
      setBtw({ question: q, answer: "", loading: false, error: "Open a session first", asking: false });
      return;
    }
    setBtw({ question: q, answer: "", loading: true, error: null, asking: false });
    void api
      .sessionGenerate(sessionID, `${BTW_INSTRUCTION}\n${q}`)
      .then((res) => {
        if (seq !== btwSeqRef.current) return;
        setBtw({
          question: q,
          answer: res.data.text?.trim() ?? "",
          loading: false,
          error: null,
          asking: false,
        });
      })
      .catch((err: unknown) => {
        if (seq !== btwSeqRef.current) return;
        setBtw({
          question: q,
          answer: "",
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          asking: false,
        });
      });
  }

  function dismissBtw() {
    btwSeqRef.current += 1;
    setBtw(null);
  }

  askBtwRef.current = askBtw;
  useEffect(() => {
    const onAskAside = (event: Event) => {
      const detail = (event as CustomEvent<AskAsideDetail>).detail;
      if (!detail || detail.sessionID !== sessionID || !detail.text || !detail.question) return;
      const quoted = quoteLines(detail.text);
      const question = detail.question.trim();
      if (quoted && question) askBtwRef.current(`${question}\n\n${quoted}`);
    };
    window.addEventListener(ASK_ASIDE_EVENT, onAskAside);
    return () => window.removeEventListener(ASK_ASIDE_EVENT, onAskAside);
  }, [sessionID]);

  function openStats() {
    window.history.pushState({}, "", "/stats");
    window.dispatchEvent(new Event("webui:navigate"));
  }

  const slashActions = useMemo<SlashAction[]>(
    () => [
      {
        name: "new",
        aliases: ["clear"],
        description: "New session",
        run: () => void newSession(),
      },
      {
        name: "sessions",
        aliases: ["resume", "continue"],
        description: "Find a chat",
        run: () => openSessionList(),
      },
      {
        name: "cd",
        aliases: ["chdir"],
        description: "Change this session's directory",
        takesText: true,
        run: (args) => runDirectory(args),
      },
      {
        name: "move",
        aliases: ["workspace"],
        description: "Move session to another workspace",
        takesText: true,
        run: (args) => runDirectory(args),
      },
      {
        name: "undo",
        description: "Undo previous message",
        run: () => void undoSession(sessionID),
      },
      {
        name: "redo",
        description: "Redo",
        run: () => void redoSession(sessionID),
      },
      {
        name: "thinking",
        aliases: ["toggle-thinking"],
        description: prefs.showReasoning ? "Collapse all thinking" : "Expand all thinking",
        run: () => setPref("showReasoning", !getPrefs().showReasoning),
      },
      {
        name: "timestamps",
        aliases: ["toggle-timestamps"],
        description: prefs.showTimestamps ? "Hide timestamps" : "Show timestamps",
        run: () => setPref("showTimestamps", !getPrefs().showTimestamps),
      },
      {
        name: "streaming",
        aliases: ["toggle-streaming", "stream"],
        description: `Response streaming: ${STREAM_MODE_SHORT[prefs.streamMode]}`,
        run: () => setPref("streamMode", nextStreamMode(getPrefs().streamMode)),
      },
      {
        name: "rename",
        description: "Rename session",
        takesText: true,
        run: (args) => {
          const title = args.trim();
          if (title) void renameSession(sessionID, title);
        },
      },
      {
        name: "fork",
        description: "Fork session",
        run: () => void forkSession(sessionID, { type: "through" }).then((id) => go(id)),
      },
      {
        name: "export",
        description: "Export session transcript",
        run: () => void downloadTranscript(sessionID),
      },
      {
        name: "copy",
        description: "Copy last assistant message",
        run: () => {
          const response = lastAssistantResponseText(getState().messages[sessionID] ?? []);
          if (!response) {
            notify({ title: "No assistant message to copy" });
            return;
          }
          void copyText(response).then((ok) => {
            if (!ok) notify({ title: "Copy failed", variant: "destructive" });
          });
        },
      },
      {
        name: "compact",
        aliases: ["summarize"],
        description: "Compact session",
        run: () => void compactSession(sessionID, "steer"),
      },
      {
        name: "connect",
        aliases: ["login", "auth"],
        description: "Connect model providers",
        run: () => openConnect(),
      },
      {
        name: "models",
        aliases: ["mo"],
        description: "Switch model",
        run: () => signalUI("models"),
      },
      {
        name: "variants",
        aliases: ["effort"],
        description: "Switch model variant",
        run: () => signalUI("variants"),
      },
      {
        name: "agents",
        description: "Switch agent",
        run: () => signalUI("agents"),
      },
      {
        name: "themes",
        description: "Switch theme",
        run: () => signalUI("themes"),
      },
      {
        name: "skills",
        description: "Browse skills",
        run: () => setSkillsMenu(true),
      },
      {
        name: "diff",
        description: "Open diff viewer",
        run: () => openDiffViewer(sessionID),
      },
      {
        name: "timeline",
        aliases: ["messages"],
        description: "Jump to a message",
        run: () => openTimeline(sessionID),
      },
      {
        name: "btw",
        description: "Ask a side question",
        takesText: true,
        run: (args) => askBtw(args),
      },
      {
        name: "find",
        description: "Find in session",
        run: () => window.dispatchEvent(new Event(OPEN_SEARCH_EVENT)),
      },
      {
        name: "open",
        aliases: ["projects", "project"],
        description: "Open session or project",
        run: () => openOpenPicker(),
      },
      {
        name: "worktrees",
        description: "Manage workspaces",
        run: () => openOpenPicker(),
      },
      {
        name: "terminal",
        description: "New terminal",
        run: () => requestShellPanel(machine),
      },
      {
        name: "usage",
        description: "View usage",
        run: () => openStats(),
      },
      {
        name: "stats",
        description: "Open stats",
        run: () => openStats(),
      },
      {
        name: "mcps",
        description: "MCP servers",
        run: () => openMcpServers(),
      },
      {
        name: "settings",
        description: "Open settings",
        run: () => openSettings(),
      },
      {
        name: "status",
        description: "View status",
        run: () => openDebug(),
      },
      {
        name: "update",
        description: "Update OpenCode",
        run: () => openSettings("about"),
      },
      {
        name: "pair",
        aliases: ["web"],
        description: "Pair device",
        run: () => openPair(),
      },
      {
        name: "reload",
        description: "Reload configuration",
        run: () => {
          void reloadEngineConfig()
            .then(() => {
              void Promise.all([
                commandsCatalog(machine).refresh(true),
                skillsCatalog(machine).refresh(true),
                agentsCatalog(machine).refresh(true),
                modelsCatalog(machine).refresh(true),
              ]);
              notify({ title: "Configuration reloaded" });
            })
            .catch((err: unknown) =>
              notify({
                title: "Reload failed",
                description: err instanceof Error ? err.message : String(err),
                variant: "destructive",
              }),
            );
        },
      },
      {
        name: "debug",
        description: "View debug info",
        run: () => openDebug(),
      },
      {
        name: "plugins",
        description: "Plugins",
        run: () => openSettings("plugins"),
      },
      {
        name: "help",
        description: "Help",
        run: () => signalUI("help"),
      },
    ],
    [sessionID, home, sessionLocation, prefs.showReasoning, prefs.showTimestamps, prefs.streamMode],
  );

  const commandNames = useMemo(() => new Set(commands.map((c) => c.name)), [commands]);

  /** TUI parity: every skill fills its slash token and runs on the next Enter. */
  function pickSkill(skill: SkillInfo) {
    const token = `/${skill.name} `;
    setText(token);
    setDismissedAt(token);
    refocusComposer();
  }

  // TUI parity: /variants only exists while the current model has variants.
  const currentModel = detail?.model;
  const modelHasVariants = useMemo(() => {
    if (!currentModel) return false;
    return (
      (models.find(
        (m) => m.enabled && m.modelID === currentModel.id && m.providerID === currentModel.providerID,
      )?.variants?.length ?? 0) > 0
    );
  }, [models, currentModel]);

  const slashEntries = useMemo<SlashEntry[]>(() => {
    const entries: SlashEntry[] = [];
    for (const action of slashActions) {
      if (action.name === "variants" && !modelHasVariants) continue;
      entries.push({
        key: `action:${action.name}`,
        display: `/${action.name}`,
        names: [action.name, ...(action.aliases ?? [])],
        description: action.description,
        takesText: action.takesText,
        onSelect: () => {
          if (action.takesText) {
            const token = `/${action.name} `;
            setText(token);
            setDismissedAt(token);
            refocusComposer();
            return;
          }
          // Client-side slash commands are UI operations. The token that
          // invoked one is consumed, so clear it: a real draft can't both
          // start with "/" and be a message, and leaving "/connect" behind
          // after the Connect surface opens reads as "nothing happened".
          setText("");
          setDismissedAt(null);
          action.run("");
        },
      });
    }
    for (const ext of slashExtensions) {
      entries.push({
        key: `slash:${ext.id}`,
        display: `/${ext.item.name}`,
        names: [ext.item.name, ...(ext.item.aliases ?? [])],
        description: ext.item.description,
        onSelect: () => {
          // Extension slash items are UI-only too (README: "local run") —
          // leave the composer untouched.
          void ext.item.run("", { sessionID });
        },
      });
    }
    for (const command of commands) {
      entries.push({
        key: `command:${command.name}`,
        display: `/${command.name}`,
        names: [command.name],
        description: command.description,
        takesText: true,
        onSelect: () => {
          setText(`/${command.name} `);
          setDismissedAt(`/${command.name} `);
          refocusComposer();
        },
      });
    }
    for (const skill of skills) {
      entries.push({
        key: `skill:${skill.id}`,
        display: `/${skill.name}`,
        names: [skill.name],
        description: skill.description,
        takesText: true,
        onSelect: () => pickSkill(skill),
      });
    }
    return entries.sort((a, b) => a.display.localeCompare(b.display));
  }, [slashActions, slashExtensions, commands, skills, commandNames, modelHasVariants, sessionID]);

  const filteredSlash = useMemo(
    () => filterSlashEntries(slashEntries, slashQuery),
    [slashEntries, slashQuery],
  );

  const mentionQuery = useMemo(() => {
    const idx = text.lastIndexOf("@");
    if (idx === -1) return undefined;
    const before = idx === 0 ? "" : text[idx - 1]!;
    const after = text.slice(idx + 1);
    if ((idx === 0 || /\s/.test(before)) && !/\s/.test(after)) return after;
    return undefined;
  }, [text]);

  useEffect(() => {
    setMentionDismissed(false);
  }, [text]);

  // Context occupancy + session usage moved to the `composer.usageBar` render
  // below (`ComposerUsageBar`): one row with the ACTIVE model, session in /
  // cached / out / total / cache-hit / cost, and the CURRENT context share (the
  // last assistant message's total over the model's context window) — so the
  // composer no longer repeats a second, drifting "N% ctx" readout.

  const currentAgent = detail?.agent;
  function cycleAgent(dir: 1 | -1) {
    const primaries = agents.filter((a) => a.mode === "primary" && !a.hidden);
    if (primaries.length === 0) return;
    const idx = primaries.findIndex((a) => a.id === currentAgent);
    const next = primaries[(((idx === -1 ? 0 : idx) + dir) % primaries.length + primaries.length) % primaries.length]!;
    void switchAgent(sessionID, next.id).then(() => void loadSessionDetail(sessionID, { fresh: true }));
  }

  /**
   * Merge staged attachments, enforcing the count cap. Kept out of the state
   * updater so the toast side effect never runs twice under StrictMode.
   */
  function addAttachments(next: PendingAttachment[]) {
    if (next.length === 0) return;
    const room = Math.max(0, MAX_ATTACHMENTS - attachments.length);
    if (room === 0) {
      notify({ title: `Up to ${MAX_ATTACHMENTS} attachments`, variant: "destructive" });
      return;
    }
    const taken = next.slice(0, room);
    if (taken.length < next.length) {
      notify({ title: `Up to ${MAX_ATTACHMENTS} attachments`, variant: "destructive" });
    }
    setAttachments((prev) => [...prev, ...taken]);
  }

  function startUploadEntry(file: File, existingId?: string): string {
    const id =
      existingId ?? `upload_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const entry: UploadEntry = {
      id,
      name: file.name || "file",
      size: file.size,
      status: "uploading",
      progress: 0,
      file,
    };
    const current = getDraft(sessionID).uploads;
    setDraftUploadsFor(
      sessionID,
      current.some((u) => u.id === id)
        ? current.map((u) => (u.id === id ? entry : u))
        : [...current, entry],
    );
    const handle = startUpload(
      file,
      isDraftSession(sessionID) ? undefined : sessionID,
      (loaded, total) => {
        const progress = total > 0 ? Math.min(1, loaded / total) : 0;
        const target = findUploadSession(id) ?? sessionID;
        setDraftUploadsFor(target, (prev) =>
          prev.map((u) => (u.id === id ? { ...u, progress } : u)),
        );
      },
      machine,
    );
    activeUploadAborts.set(id, handle.abort);
    let run: Promise<UploadResult | null> = Promise.resolve(null);
    run = handle.promise
      .then((res): UploadResult | null => {
        const target = findUploadSession(id) ?? sessionID;
        setDraftUploadsFor(target, (prev) =>
          prev.map((u) =>
            u.id === id
              ? {
                  ...u,
                  status: "done",
                  progress: 1,
                  path: res.path,
                  storedName: res.name,
                  size: res.size,
                  // The File object was only needed to send; release it.
                  file: undefined,
                }
              : u,
          ),
        );
        insertUploadMention(res.path, id, target);
        return res;
      })
      .catch((err: unknown): null => {
        if ((err as { name?: string } | null)?.name === "AbortError") return null;
        const target = findUploadSession(id) ?? sessionID;
        setDraftUploadsFor(target, (prev) =>
          prev.map((u) =>
            u.id === id
              ? {
                  ...u,
                  status: "error",
                  error: err instanceof Error ? err.message : String(err),
                }
              : u,
          ),
        );
        return null;
      })
      .finally(() => {
        if (activeUploadRuns.get(id) === run) activeUploadRuns.delete(id);
        if (activeUploadAborts.get(id) === handle.abort) activeUploadAborts.delete(id);
      });
    activeUploadRuns.set(id, run);
    void run;
    return id;
  }

  function retryUpload(id: string) {
    const entry = getDraft(sessionID).uploads.find((u) => u.id === id);
    if (!entry || entry.status === "uploading" || !entry.file) return;
    startUploadEntry(entry.file, id);
  }

  /** Remove a staged upload: abort it in flight, delete any landed file. */
  function removeUpload(id: string) {
    const entry = getDraft(sessionID).uploads.find((u) => u.id === id);
    if (!entry) return;
    const abort = activeUploadAborts.get(id);
    activeUploadAborts.delete(id);
    abort?.();
    setDraftUploadsFor(sessionID, (prev) => prev.filter((u) => u.id !== id));
    if (entry.path) {
      void deleteUpload(entry.path, undefined, machine).catch((err) =>
        notify({
          title: "Could not delete upload",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        }),
      );
      forgetUploadMention(entry.path);
    }
  }

  /** Drop the stage mention/pick for a path whose upload was removed. */
  function forgetUploadMention(path: string) {
    setPickedFiles((prev) =>
      prev.some((f) => f.path === path) ? prev.filter((f) => f.path !== path) : prev,
    );
    const token = `@${path}`;
    setText((prev) =>
      prev.includes(token)
        ? prev.split(token).join("").replace(/[ \t]+\n/g, "\n").replace(/[ \t]+$/, "")
        : prev,
    );
  }

  function insertUploadMention(path: string, uploadID?: string, knownTarget?: string) {
    const target = knownTarget ?? (uploadID ? findUploadSession(uploadID) : null) ?? sessionID;
    const token = `@${path}`;
    setDraftTextFor(target, (prev) => {
      if (prev.includes(token)) return prev;
      const base = prev.replace(/[ \t]+$/, "");
      const sep = !base ? "" : base.endsWith("\n") ? "" : " ";
      return `${base}${sep}${token} `;
    });
    setDraftPickedFilesFor(target, (prev) =>
      prev.some((f) => f.path === path) ? prev : [...prev, { path }],
    );
    if (target !== sessionID) return;
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      setCaret(el.value.length);
      if (document.activeElement === el) el.setSelectionRange(el.value.length, el.value.length);
    });
  }

  /**
   * Stage any user-provided files: engine images become inline attachments,
   * small text files become collapsed paste blocks named after the file, and
   * everything else uploads to the webui state dir and is mentioned by path.
   */
  async function stageFiles(files: Iterable<File>) {
    const list = Array.from(files);
    if (list.length === 0) return;
    const imageFiles: File[] = [];
    const textFiles: File[] = [];
    const uploadFiles: File[] = [];
    for (const file of list) {
      if (isEngineImageFile(file)) imageFiles.push(file);
      else if (isTextFile(file) && file.size > 0 && file.size <= TEXT_FILE_MAX_BYTES) textFiles.push(file);
      else uploadFiles.push(file);
    }
    if (imageFiles.length > 0) {
      const { attachments: staged, errors } = await collectImageAttachments(imageFiles);
      addAttachments(staged);
      for (const error of errors) {
        notify({ title: "Attachment failed", description: error, variant: "destructive" });
      }
    }
    for (const file of textFiles) {
      try {
        const content = await file.text();
        if (!content) {
          // An empty text file has no paste content to collapse — upload it
          // like any other file so its chip and mention still appear.
          startUploadEntry(file);
          continue;
        }
        insertPasteBlock(content, {
          name: file.name || "file",
          force: true,
          atEnd: true,
        });
      } catch (err) {
        notify({
          title: "Could not read file",
          description: `${file.name}: ${err instanceof Error ? err.message : "unreadable"}`,
          variant: "destructive",
        });
      }
    }
    for (const file of uploadFiles) startUploadEntry(file);
  }

  /** Stage an image attachment from raw workspace-file bytes. */
  function attachImageBytes(path: string, buf: ArrayBuffer) {
    const name = path.split("/").pop() || path;
    const mime = engineImageMimeFromName(path);
    if (!mime) {
      notify({
        title: "Unsupported image",
        description: `${name} — the engine only accepts PNG, JPEG, GIF and WebP.`,
        variant: "destructive",
      });
      return;
    }
    void fileToAttachment(new File([buf], name, { type: mime }))
      .then((att) => addAttachments([att]))
      .catch((err) =>
        notify({
          title: "Attachment failed",
          description: `${name}: ${err instanceof Error ? err.message : "could not read"}`,
          variant: "destructive",
        }),
      );
  }

  /**
   * `@`-mention pick (R8). Files keep their two existing flows (engine images
   * become attachments; everything else stages file content). Agents, skills,
   * MCP resources and reference aliases insert their mention token — the same
   * contract the TUI's autocomplete uses for non-file references.
   */
  function handleMentionPick(pick: MentionPick) {
    const idx = text.lastIndexOf("@");
    if (idx === -1) return;
    const queryLen = mentionQuery?.length ?? 0;
    const tail = text.slice(idx + 1 + queryLen);
    const stripMentionToken = () => {
      const head = text.slice(0, idx);
      if (!tail) return head.replace(/[ \t]+$/, "");
      if (!head) return tail.replace(/^[ \t]+/, "");
      if (/[ \t]$/.test(head) && /^[ \t]/.test(tail)) return head + tail.slice(1);
      return head + tail;
    };
    if (pick.kind === "model" && pick.model) {
      // Same action as the model picker button; the typed `@query` goes away.
      void switchModel(sessionID, { id: pick.model.modelID, providerID: pick.model.providerID }).then(
        refreshSessions,
      );
      setText(stripMentionToken());
      refocusComposer();
      return;
    }
    if (pick.kind === "machine" && pick.machine) {
      const chosen = pick.machine;
      if (isDraftSession(sessionID)) {
        // New chat: same action as the sidebar's machine choice.
        setNewSessionMachine(chosen.id === getSelf()?.id ? null : chosen.id);
        setText(stripMentionToken());
        refocusComposer();
        return;
      }
      // Existing chat: insert a text mention like `@file`; submit expands it
      // with the exact machine name+id for the agent.
      setText(text.slice(0, idx) + `${machineMentionToken(chosen)} ` + tail);
      refocusComposer();
      return;
    }
    if (pick.kind === "file" && pick.entry) {
      const entry = pick.entry;
      const imageMime = entry.type === "file" ? engineImageMimeFromName(entry.path) : undefined;
      if (imageMime) {
        // Engine-supported images can't ride the @file text-content flow —
        // attach them as real image attachments and remove the "@query" token
        // from the buffer. Unsupported "image" files (svg/avif/bmp/…) fall
        // through to the normal @-file path so we never stage something the
        // engine would silently drop.
        setText(text.slice(0, idx) + tail);
        refocusComposer();
        api
          .fsReadBytes(entry.path, sessionLocation)
          .then((buf) => attachImageBytes(entry.path, buf))
          .catch(() => notify({ title: "Could not read image", description: entry.path, variant: "destructive" }));
        return;
      }
      const token = `@${entry.path}`;
      setText(text.slice(0, idx) + token + " " + tail);
      setPickedFiles((prev) => [...prev, { path: entry.path }]);
      if (sessionLocation) {
        void api
          .fsRead(entry.path, sessionLocation)
          .then((content) =>
            setPickedFiles((prev) => prev.map((f) => (f.path === entry.path ? { path: f.path, content } : f))),
          )
          .catch(() => undefined);
      }
      refocusComposer();
      return;
    }
    // Agent / skill / MCP resource / reference alias: insert the mention token.
    setText(text.slice(0, idx) + `${pick.mention} ` + tail);
    refocusComposer();
  }

  function forgetPasteUndo(blockId: string) {
    pasteUndoRef.current = pasteUndoRef.current.filter((entry) => entry.blockId !== blockId);
  }

  function pushPasteUndo(entry: PasteUndoEntry) {
    pasteUndoRef.current = [
      ...pasteUndoRef.current.filter((existing) => existing.blockId !== entry.blockId),
      entry,
    ].slice(-50);
  }

  /** Ctrl/Cmd+Z over the paste undo stack: inserted pastes are removed,
   *  unit-deleted labels are put back with their block and chip. */
  function undoPasteChange(): boolean {
    const stack = pasteUndoRef.current;
    while (stack.length > 0) {
      const entry = stack[stack.length - 1]!;
      const fresh = getDraft(sessionID);
      if (entry.kind === "insert") {
        if (!fresh.pasteBlocks.some((b) => b.id === entry.blockId)) {
          stack.pop();
          continue;
        }
        const reserved = fresh.pasteBlocks.filter((b) => b.id !== entry.blockId).map((b) => pasteLabel(b));
        const range = findPlaceholder(fresh.text, entry.label, { reserved });
        if (!range) return false;
        stack.pop();
        const next = fresh.text.slice(0, range.start) + fresh.text.slice(range.end);
        setText(next);
        setCaret(range.start);
        setPasteBlocks((prev) => prev.filter((b) => b.id !== entry.blockId));
        requestAnimationFrame(() => {
          const t = textareaRef.current;
          if (!t) return;
          t.focus();
          t.setSelectionRange(range.start, range.start);
        });
        return true;
      }
      if (fresh.pasteBlocks.some((b) => b.id === entry.blockId)) {
        stack.pop();
        continue;
      }
      stack.pop();
      const pos = Math.max(0, Math.min(entry.start, fresh.text.length));
      const next = fresh.text.slice(0, pos) + entry.removedText + fresh.text.slice(pos);
      const caretNext = pos + entry.removedText.length;
      setText(next);
      setCaret(caretNext);
      setPasteBlocks((prev) => {
        if (prev.some((b) => b.id === entry.blockId)) return prev;
        const copy = [...prev];
        const index = Math.max(0, Math.min(entry.blockIndex, copy.length));
        copy.splice(index, 0, entry.block);
        return copy;
      });
      requestAnimationFrame(() => {
        const t = textareaRef.current;
        if (!t) return;
        t.focus();
        t.setSelectionRange(caretNext, caretNext);
      });
      return true;
    }
    return false;
  }

  /** Backspace/Delete at or inside a label removes it with its block as one unit. */
  function deletePasteLabelAtCaret(el: HTMLTextAreaElement, backspace: boolean): boolean {
    if (el.selectionStart !== el.selectionEnd) return false;
    const caretAt = el.selectionStart ?? 0;
    const fresh = getDraft(sessionID);
    if (fresh.pasteBlocks.length === 0) return false;
    const match = findBlockPlaceholders(fresh.text, fresh.pasteBlocks).find(({ range }) =>
      backspace ? caretAt > range.start && caretAt <= range.end : caretAt >= range.start && caretAt < range.end,
    );
    if (!match) return false;
    const block = fresh.pasteBlocks[match.index]!;
    const removedText = fresh.text.slice(match.range.start, match.range.end);
    const next = fresh.text.slice(0, match.range.start) + fresh.text.slice(match.range.end);
    setHistIdx(null);
    setText(next);
    setCaret(match.range.start);
    setPasteBlocks((prev) => prev.filter((b) => b.id !== block.id));
    pushPasteUndo({
      kind: "remove",
      blockId: block.id,
      block,
      blockIndex: match.index,
      start: match.range.start,
      removedText,
    });
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(match.range.start, match.range.start);
    });
    return true;
  }

  /** After a real user edit, drop blocks whose label is gone or unrecognisable
   *  so the chip and the buffer always agree. Only called from onChange —
   *  programmatic restores/loads never trigger it. */
  function reconcilePasteLabelsAfterEdit(nextText: string) {
    const fresh = getDraft(sessionID);
    const blocks = fresh.pasteBlocks;
    if (blocks.length === 0) return;
    const matches = findBlockPlaceholders(nextText, blocks);
    if (matches.length === blocks.length) return;
    const alive = new Set(matches.map((m) => m.index));
    const dropped = new Set(blocks.filter((_, i) => !alive.has(i)).map((b) => b.id));
    setPasteBlocks((prev) => prev.filter((b) => !dropped.has(b.id)));
    pasteUndoRef.current = pasteUndoRef.current.filter((entry) => !dropped.has(entry.blockId));
  }

  /** R8: expand a collapsed `[Pasted ~N lines]` block back into the buffer. */
  function expandPaste(block: PasteBlock) {
    const fresh = getDraft(sessionID);
    const reserved = fresh.pasteBlocks.filter((b) => b.id !== block.id).map((b) => pasteLabel(b));
    const range = findPlaceholder(fresh.text, pasteLabel(block), { reserved });
    // A chip whose label was deleted entirely still keeps its text: append it
    // rather than dropping the pasted bytes.
    const next = range
      ? fresh.text.slice(0, range.start) + block.text + fresh.text.slice(range.end)
      : fresh.text + block.text;
    setText(next);
    setCaret(next.length);
    setPasteBlocks((prev) => prev.filter((b) => b.id !== block.id));
    forgetPasteUndo(block.id);
    requestAnimationFrame(() => refocusComposer());
  }

  /** Drop a collapsed block and its placeholder without expanding it. */
  function removePaste(block: PasteBlock) {
    const fresh = getDraft(sessionID);
    const reserved = fresh.pasteBlocks.filter((b) => b.id !== block.id).map((b) => pasteLabel(b));
    const range = findPlaceholder(fresh.text, pasteLabel(block), { reserved });
    setText(range ? fresh.text.slice(0, range.start) + fresh.text.slice(range.end) : fresh.text);
    setPasteBlocks((prev) => prev.filter((b) => b.id !== block.id));
    forgetPasteUndo(block.id);
  }

  function nextPasteOrdinal(blocks: PasteBlock[]): number {
    if (blocks.length === 0) return 1;
    return blocks.reduce((max, block) => Math.max(max, block.ordinal ?? 1), 0) + 1;
  }

  /**
   * Collapse a large text block at the caret (shared by direct paste, file
   * content, drop and the paste-anywhere handoff). Pasting the same text again
   * while its block is collapsed expands that block instead of adding another.
   */
  function insertPasteBlock(
    pasted: string,
    opts: {
      name?: string;
      force?: boolean;
      textarea?: HTMLTextAreaElement | null;
      atEnd?: boolean;
    } = {},
  ): boolean {
    if (!pasted) return false;
    const el = opts.textarea ?? textareaRef.current;
    const fresh = getDraft(sessionID);
    const freshBlocks = fresh.pasteBlocks;
    const atEnd = opts.atEnd === true;
    // Sequential file drops/pastes await each read; read the live draft rather
    // than the render closure so the second block sees the first one's label.
    const current = atEnd ? fresh.text : el ? el.value : fresh.text;
    const start = !atEnd && el ? (el.selectionStart ?? current.length) : current.length;
    const end = !atEnd && el ? (el.selectionEnd ?? start) : current.length;
    const existing = freshBlocks.find((b) => b.text === pasted);
    if (existing) {
      const placeholder = pasteLabel(existing);
      const reserved = freshBlocks.filter((b) => b.id !== existing.id).map((b) => pasteLabel(b));
      const range = findPlaceholder(current, placeholder, { reserved });
      if (range) {
        const next = current.slice(0, range.start) + existing.text + current.slice(range.end);
        const caretNext = range.start + existing.text.length;
        setText(next);
        setCaret(caretNext);
        setPasteBlocks((prev) => prev.filter((b) => b.id !== existing.id));
        forgetPasteUndo(existing.id);
        requestAnimationFrame(() => {
          const t = textareaRef.current;
          if (!t) return;
          t.focus();
          t.setSelectionRange(caretNext, caretNext);
        });
        return true;
      }
    }
    if (!opts.force && !shouldCollapsePaste(pasted)) return false;
    const usedLabels = new Set(freshBlocks.map((b) => pasteLabel(b)));
    let ordinal = nextPasteOrdinal(freshBlocks);
    let block = makePasteBlock(pasted, {
      ...(opts.name ? { name: opts.name } : {}),
      ordinal,
    });
    while (usedLabels.has(pasteLabel(block))) {
      ordinal += 1;
      block = makePasteBlock(pasted, {
        ...(opts.name ? { name: opts.name } : {}),
        ordinal,
      });
    }
    const placeholder = pasteLabel(block);
    setPasteBlocks((prev) => [...prev, block]);
    pushPasteUndo({ kind: "insert", blockId: block.id, label: placeholder });
    const next = current.slice(0, start) + placeholder + current.slice(end);
    setText(next);
    const caretNext = start + placeholder.length;
    setCaret(caretNext);
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(caretNext, caretNext);
    });
    return true;
  }

  function insertNewlineAtCaret() {
    const el = textareaRef.current;
    const current = el ? el.value : text;
    const start = el ? (el.selectionStart ?? current.length) : current.length;
    const end = el ? (el.selectionEnd ?? start) : current.length;
    const next = current.slice(0, start) + "\n" + current.slice(end);
    const caretNext = start + 1;
    setText(next);
    setCaret(caretNext);
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(caretNext, caretNext);
    });
  }

  /**
   * The one paste executor: direct textarea paste and the paste-anywhere
   * handoff both route here (see lib/composerPaste.ts).
   */
  function applyPaste(payload: ComposerPastePayload): boolean {
    if (payload.files.length > 0) {
      void stageFiles(payload.files);
      return true;
    }
    const pasted = payload.text;
    if (!pasted) return false;
    const el = textareaRef.current;
    const current = el ? el.value : text;
    const start = el ? (el.selectionStart ?? current.length) : current.length;
    const end = el ? (el.selectionEnd ?? start) : current.length;
    if (insertPasteBlock(pasted)) return true;
    const next = current.slice(0, start) + pasted + current.slice(end);
    const caretNext = start + pasted.length;
    setText(next);
    setCaret(caretNext);
    requestAnimationFrame(() => {
      const t = textareaRef.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(caretNext, caretNext);
    });
    return true;
  }
  applyPasteRef.current = applyPaste;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    return registerComposerPasteHandler(el, (payload) => applyPasteRef.current?.(payload) ?? false);
  }, []);

  /**
   * Every send kind routes through here so the draft session is materialized
   * exactly once per submission: sends against "__draft__" would otherwise
   * hit api.prompt("__draft__") and fail. Returns the real target id, or
   * null when there is nothing to send to / another submit is already
   * materializing the draft ("draft already materializing" — double-Enter
   * guard; drop silently, same contract as the busy flag).
   */
  async function resolveSendTarget(draftText: string): Promise<string | null> {
    if (isDraftSession(sessionID)) {
      try {
        return await prepareDraftSend(draftText);
      } catch {
        return null; // error is already recorded on the draft for SendErrorStrip
      }
    }
    return sessionID || null;
  }

  async function submit(opts?: SendPromptOptions) {
    if (busy) return;
    // Sending waits for in-flight uploads so their landed paths are mentioned
    // in the snapshot below (and carried in the prompt's files list).
    const waiting = [...activeUploadRuns.entries()]
      .filter(([id]) => (findUploadSession(id) ?? sessionID) === sessionID)
      .map(([, p]) => p);
    if (waiting.length > 0) {
      setBusy(true);
      try {
        await Promise.all(waiting);
      } finally {
        setBusy(false);
      }
    }
    // Memory draft state is updated synchronously by upload completion, so
    // read it fresh after the wait rather than from the render closure.
    const fresh = getDraft(sessionID);
    const submittedRaw = fresh.text;
    const value = submittedRaw.trim();
    const pickedFiles = fresh.pickedFiles;
    const attachments = fresh.attachments;
    const pasteBlocks = fresh.pasteBlocks;
    // Image-only sends (empty text) are allowed — the engine takes {text,
    // files} and a bare attachment prompt is meaningful.
    if ((!value && attachments.length === 0) || busy) return;
    // R8: expand collapsed pastes back to their full text before anything goes
    // out. Expand the RAW draft (not `value`) so collapsed and directly typed
    // pastes send identical bytes, including outer whitespace. Classification
    // uses the trimmed form; the wire payload uses the raw expanded text.
    const outgoing = expandAllPastes(submittedRaw, pasteBlocks);
    const outgoingTrimmed = outgoing.trim();
    const expandMentions = (text: string) => {
      const self = getSelf();
      const machines = [...(self ? [self] : []), ...getMachines()] as Machine[];
      const chats = chatTargetsFromSessions(getState().sessions, self, getMachines());
      return withMentionNotes(text, machines, chats);
    };
    const isShellPath = shellMode || outgoingTrimmed.startsWith("!");
    setBusy(true);
    setHistIdx(null);
    let preparedSid: string | null = null;
    let stagedSend: ReturnType<typeof recordSentDraft> | null = null;
    let stagedHandedOff = false;
    try {
      // The skills catalog is lazy; a directly typed `/skill text` must wait
      // for it (or reuse the already-loaded list) before being classified.
      let loadedSkills = skills;
      if (outgoingTrimmed.startsWith("/") && !shellMode) {
        loadedSkills = skillsCat.hasValue()
          ? (skillsCat.get() ?? [])
          : ((await skillsCat.refresh(false)) ?? []);
      }
      // Classify a leading slash ONCE. A "/" only reaches the engine as a
      // slash command when its first token is an actual command in the loaded
      // catalog — otherwise the whole buffer is a normal message ("/tmp/foo",
      // "/r/some-url", a lone "/"). That keeps "Missing key"/"Command not
      // found" errors scoped to commands the user really invoked instead of
      // erroring on any text that happens to start with a slash.
      const slashParts = outgoingTrimmed.startsWith("/") ? outgoingTrimmed.slice(1).split(" ") : null;
      const slashName = slashParts?.[0] ?? "";
      const slashArgs = slashParts ? slashParts.slice(1).join(" ") : "";
      const matchedSkill =
        slashParts !== null && !shellMode
          ? loadedSkills.find(
              (s) =>
                s.name.toLowerCase() === slashName.toLowerCase() ||
                s.id.toLowerCase() === slashName.toLowerCase(),
            )
          : undefined;
      const isSkillCommand = !!matchedSkill && !commandNames.has(slashName);
      const isEngineCommand =
        slashParts !== null && !isSkillCommand && (commandNames.size === 0 || commandNames.has(slashName));
      // Built-in slash actions are pure UI operations — they must run WITHOUT
      // materializing the draft ("/new" on a draft would otherwise create an
      // orphan session before opening the next one).
      if (!shellMode && slashParts) {
        const action = slashActions.find((a) => a.name === slashName || a.aliases?.includes(slashName));
        if (action) {
          // UI action, not a message: the consumed token is cleared so the
          // composer doesn't keep showing the command it just ran.
          setText("");
          setDismissedAt(null);
          action.run(slashArgs);
          return;
        }
        const slashExt = slashExtensions.find(
          (s) => s.item.name === slashName || s.item.aliases?.includes(slashName),
        );
        if (slashExt) {
          await slashExt.item.run(slashArgs, { sessionID });
          return;
        }
      }
      // Shell/engine commands clear only the typed buffer on success; prompt
      // sends consume the full staged snapshot (picked files, attachments,
      // collapsed pastes) through the draft store.
      const commandOnly = isShellPath || isEngineCommand;
      stagedSend = commandOnly
        ? recordSentText(sessionID, submittedRaw)
        : recordSentDraft(sessionID, {
            text: submittedRaw,
            pasteBlocks,
            attachments,
            pickedFiles,
          });
      // Resolve the target FIRST: a draft must become a real session before
      // any of the send kinds below may run.
      const sid = await resolveSendTarget(submittedRaw);
      if (!sid) {
        forgetSentDraft(stagedSend);
        return;
      }
      if (isDraftSession(sessionID)) {
        preparedSid = sid;
        bindPreparedSentDraft(sid, stagedSend);
      }
      // Staged edit: commit the revert only when the user actually sends (accident-free).
      const pending = getState().pendingEdit;
      if (pending && pending.sessionID === sid) {
        const { commitPendingEdit } = await import("../store");
        await commitPendingEdit(sid);
      }
      // Model memory: a session with no model of its own (a fresh draft, or a
      // legacy unpinned session) gets the remembered cascade pinned through the
      // normal per-session pending-pick path — `ensureSessionModel` commits it
      // before the prompt goes out. An explicit pick (including one carried off
      // a draft by `materializeDraft`) always wins, and shell sends never
      // consume a model.
      const isShellSend = isShellPath;
      if (!isShellSend) {
        const st = getState();
        const sessionModel = st.sessionDetails[sid]?.model ?? st.sessions.find((s) => s.id === sid)?.model;
        if (!st.pendingModels[sid] && !sessionModel) {
          const remembered = await resolveNewSessionModel();
          if (remembered) switchModel(sid, remembered);
        }
      }
      // The model this send commits (for lastUsed/recents), captured before
      // the send so it is not lost to the post-commit clear.
      const stBefore = getState();
      const intendedModel =
        stBefore.pendingModels[sid] ??
        stBefore.sessionDetails[sid]?.model ??
        stBefore.sessions.find((s) => s.id === sid)?.model;
      if (shellMode) {
        await sendShell(outgoingTrimmed.startsWith("!") ? outgoingTrimmed.slice(1) : outgoingTrimmed, sid);
        stagedHandedOff = true;
        confirmSentDraft(stagedSend);
      } else if (outgoingTrimmed.startsWith("!")) {
        await sendShell(outgoingTrimmed.slice(1), sid);
        stagedHandedOff = true;
        confirmSentDraft(stagedSend);
      } else if (isEngineCommand) {
        await sendCommand(slashName, slashArgs || undefined, sid);
        stagedHandedOff = true;
        confirmSentDraft(stagedSend);
      } else if (matchedSkill) {
        stagedHandedOff = true;
        await sendPromptTo(sid, expandMentions(slashArgs), {
          ...opts,
          skills: [{ id: matchedSkill.id }],
          stagedSend,
        });
        confirmSentDraft(stagedSend);
      } else {
        let sendOpts: SendPromptOptions = { ...opts, stagedSend };
        if (pickedFiles.length > 0 || attachments.length > 0) {
          // A draft has no server-side location yet — its workspace only lives
          // in the store, so fall back to it for @file URI resolution.
          const draftWorkspace = getState().draftWorkspace;
          const fileBase = sessionLocation ?? draftWorkspace ?? undefined;
          const files: PromptFile[] = [];
          for (const picked of pickedFiles) {
            if (!fileBase && !picked.path.startsWith("/")) continue;
            const token = `@${picked.path}`;
            const idx = outgoing.indexOf(token);
            const fullPath = picked.path.startsWith("/")
              ? picked.path
              : `${(fileBase ?? "").replace(/\/+$/, "")}/${picked.path}`;
            files.push({
              uri: `file://${encodeURI(fullPath)}`,
              name: picked.path,
              mention: idx !== -1 ? { start: idx, end: idx + token.length, text: token } : undefined,
            });
          }
          // Pasted/dropped images go out as data: URIs in the same uri-only
          // files field — the engine resolves data: URLs like the TUI's pastes.
          for (const att of attachments) {
            files.push(attachmentPromptFile(att));
          }
          if (files.length > 0) sendOpts = { ...sendOpts, files };
        }
        stagedHandedOff = true;
        await sendPromptTo(sid, expandMentions(outgoing), sendOpts);
        confirmSentDraft(stagedSend);
      }
      pasteUndoRef.current = [];
      if (preparedSid) {
        commitPreparedDraft(preparedSid);
        preparedSid = null;
      }
      // lastUsed/recents: only a COMMITTED send counts (a dirty pick switched
      // back never reaches here), and subagents are excluded — the engine owns
      // their model.
      if (!parentID && intendedModel) recordModelUsed(intendedModel);
    } catch {
      if (preparedSid) preparedDraftSendFailed(preparedSid);
      if (stagedSend && !stagedHandedOff) forgetSentDraft(stagedSend);
    } finally {
      setBusy(false);
      refocusComposer();
    }
  }

  const placeholder = shellMode
    ? "bash — esc to exit"
    : running
      ? "Agent is working… — ↵ steers · ctrl+↵ queues"
      : queued
        ? "Waiting for the agent… — ↵ steers · ctrl+↵ queues"
        : "Message the agent…";

  const hint = shellMode ? (
    <p>
      <span className="font-medium text-[color:var(--surface-brand-base)]">Shell</span> · esc to exit
    </p>
  ) : running && interruptArmed ? (
    // First Esc armed the abort — ask for confirmation until it times out.
    <p className="font-medium text-[color:var(--surface-warning-strong)]">
      Press esc again to interrupt
    </p>
  ) : running || queued ? (
    <p className="flex items-center gap-1.5">
      <Spinner className="size-3" />
      {running ? "Working… · esc to interrupt" : "Waiting…"}
      {text.trim() ? " · ↵ steer · ctrl+↵ queue" : ""}
    </p>
  ) : (
    <p>
      <span className="font-medium text-[color:var(--text-weak)]">Tab</span> agent,{" "}
      <span className="font-medium text-[color:var(--text-weak)]">/</span> commands,{" "}
      <span className="font-medium text-[color:var(--text-weak)]">@</span> files,{" "}
      <span className="font-medium text-[color:var(--text-weak)]">!</span> bash
    </p>
  );

  const cwd = sessionLocation?.split("/").filter(Boolean).pop();

  return (
    <div className="shrink-0 border-t border-[color:var(--border-weak-base)] bg-[var(--background-base)] px-2 pt-2 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:px-3">
      <div className="mx-auto max-w-3xl">
        <Target id="composer.btwCard" btw={btw} onAsk={askBtw} onDismiss={dismissBtw} />
        <div className="relative">
          {skillsMenu && (
            <div
              ref={skillsMenuRef}
              data-oc-composer-skills
              className="absolute bottom-full left-0 z-40 mb-2 max-h-80 w-[min(26rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-[color:var(--border-weak-base)] bg-[color:var(--surface-float-base)] p-1 shadow-xl"
            >
              {skills.length === 0 && (
                <p className="px-2.5 py-1.5 text-xs text-[color:var(--text-weaker)]">No skills available</p>
              )}
              {skills.map((skill) => (
                <button
                  key={skill.id}
                  type="button"
                  data-oc-composer-skill={skill.id}
                  onClick={() => {
                    setSkillsMenu(false);
                    pickSkill(skill);
                  }}
                  className="flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[color:var(--surface-base-hover)]"
                >
                  <span className="shrink-0 font-mono text-xs text-[color:var(--text-strong)]">
                    /{skill.name}
                  </span>
                  {skill.description && (
                    <span className="min-w-0 flex-1 truncate text-xs text-[color:var(--text-weaker)]">
                      {skill.description}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        {/* `composer.above` used to render HERE, inside the Composer — but this
            component is what PendingRequestsPanel / RunsPanel / StashPanel
            REPLACE, so any contribution vanished at exactly the moment it
            mattered (a permission countdown disappearing when a permission
            arrives). It now renders one level up, in Conversation, above the
            swap. Do not move it back. */}
        <Popover open={isSlash}>
          <PopoverAnchor asChild>
            <div
              data-oc-composer
              onDragEnter={(e) => {
                if (Array.from(e.dataTransfer.types).includes("Files")) setDragDepth((d) => d + 1);
              }}
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
              }}
              onDragLeave={() => setDragDepth((d) => Math.max(0, d - 1))}
              onDrop={(e) => {
                setDragDepth(0);
                if (e.dataTransfer.files.length === 0) return;
                e.preventDefault();
                void stageFiles(e.dataTransfer.files);
              }}
              className={`rounded-lg border bg-[color:var(--input-base)] p-2 transition-colors focus-within:border-[color:var(--border-selected)] ${
                dragDepth > 0 || shellMode
                  ? "border-[color:var(--surface-brand-base)]"
                  : "border-[color:var(--border-base)]"
              }`}
            >
              {isEditingThisSession && pendingEdit && (
                <div className="mb-2 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
                    <Pencil className="size-3" /> Editing
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-weaker)]" title={pendingEdit.originalText}>
                    {pendingEdit.originalText.slice(0, 80).replace(/\s+/g, " ") || "(empty)"}
                  </span>
                  <span className="hidden text-[10px] text-[var(--text-weaker)] sm:inline">will revert on send</span>
                  <button type="button" onClick={() => { void import("../store").then(m => m.clearPendingEdit()); }} title="Dismiss edit — next send is a normal message" className="ml-auto flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-black/10 dark:hover:bg-white/10">
                    <X className="size-3" />
                  </button>
                </div>
              )}
              {pasteBlocks.length > 0 && (
                <div
                  data-oc-composer-pastes
                  className="mb-1.5 flex flex-wrap items-center gap-2 border-b border-[color:var(--border-weak-base)] pb-1.5"
                >
                  {pasteBlocks.map((block) => (
                    <span
                      key={block.id}
                      data-oc-composer-paste
                      className="inline-flex items-center gap-1 rounded-md border border-[color:var(--border-weak-base)] bg-[color:var(--surface-inset-base)] px-1.5 py-0.5 text-[11px] text-[color:var(--text-weak)]"
                    >
                      <ClipboardPaste className="size-3" />
                      <button
                        type="button"
                        onClick={() => expandPaste(block)}
                        title="Click to expand into the composer"
                        className="cursor-pointer font-mono transition-colors hover:text-[color:var(--text-strong)]"
                      >
                        {pasteLabel(block)}
                      </button>
                      {pastePreview(block) && (
                        <span
                          data-oc-composer-paste-preview
                          className="max-w-44 truncate text-[10px] text-[color:var(--text-weaker)]"
                        >
                          {pastePreview(block)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => removePaste(block)}
                        title="Remove pasted text"
                        className="flex cursor-pointer items-center justify-center rounded transition-colors hover:text-[color:var(--text-strong)]"
                      >
                        <X className="size-2.5" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {attachments.length > 0 && (
                <div
                  data-oc-composer-attachments
                  className="mb-1.5 flex flex-wrap items-start gap-2 border-b border-[color:var(--border-weak-base)] pb-1.5"
                >
                  {attachments.map((att) => (
                    <span key={att.id} className="relative inline-block" title={`${att.name} (${att.mime})`}>
                      <img
                        src={att.uri}
                        alt={att.name}
                        draggable={false}
                        className="size-12 rounded-md border border-[color:var(--border-weak-base)] object-cover"
                      />
                      <button
                        type="button"
                        onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                        title="Remove attachment"
                        className="absolute -right-1.5 -top-1.5 flex size-4 cursor-pointer items-center justify-center rounded-full border border-[color:var(--border-weak-base)] bg-[color:var(--surface-float-base)] text-[color:var(--text-weak)] transition-colors hover:text-[color:var(--text-strong)]"
                      >
                        <X className="size-2.5" />
                      </button>
                    </span>
                  ))}
                  <span className="self-center text-[11px] text-[color:var(--text-weaker)]">
                    image{attachments.length === 1 ? "" : "s"} attached
                  </span>
                </div>
              )}
              {pickedFiles.length > 0 && (
                <div
                  data-oc-composer-picked
                  className="mb-1.5 flex flex-wrap items-center gap-2 border-b border-[color:var(--border-weak-base)] pb-1.5"
                >
                  {pickedFiles.map((picked) => (
                    <span
                      key={picked.path}
                      data-oc-composer-picked-item
                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-[color:var(--border-weak-base)] bg-[color:var(--surface-inset-base)] px-1.5 py-0.5 text-[11px] text-[color:var(--text-weak)]"
                    >
                      <Paperclip className="size-3 shrink-0" />
                      <span className="min-w-0 truncate font-mono">@{picked.path}</span>
                      <button
                        type="button"
                        title="Remove file"
                        onClick={() =>
                          setPickedFiles((prev) => prev.filter((p) => p.path !== picked.path))
                        }
                        className="flex cursor-pointer items-center justify-center rounded transition-colors hover:text-[color:var(--text-strong)]"
                      >
                        <X className="size-2.5" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <Target
                id="composer.uploads"
                uploads={uploads}
                onRetry={retryUpload}
                onRemove={removeUpload}
              />
              <FilePicker
                // One autocomplete at a time: anchoring "/" at index 0 lets a
                // leading slash region and a later @-query coexist in the
                // buffer, and the slash menu owns the keys while it is open.
                open={mentionQuery !== undefined && !mentionDismissed && !isSlash}
                query={mentionQuery ?? ""}
                currentSessionID={sessionID}
                location={sessionLocation}
                machine={machine}
                onOpenChange={setMentionDismissed}
                onPick={handleMentionPick}
              >
                <div className="flex items-end gap-2">
                  <Textarea
                    id={`composer-input-${paneKey}`}
                    data-oc-composer-input
                    enterKeyHint={softKeyboard ? "enter" : undefined}
                    ref={textareaRef}
                    value={text}
                    placeholder={placeholder}
                    className={`max-h-40 min-h-0 flex-1 resize-none border-0 bg-transparent px-1.5 py-1 text-sm placeholder:text-[color:var(--text-weaker)] focus-visible:ring-0 ${shellMode ? "font-mono" : ""}`}
                    onChange={(e) => {
                      setHistIdx(null);
                      reconcilePasteLabelsAfterEdit(e.target.value);
                      setText(e.target.value);
                      syncCaret(e.currentTarget);
                    }}
                    onSelect={(e) => syncCaret(e.currentTarget)}
                    onClick={(e) => syncCaret(e.currentTarget)}
                    onKeyUp={(e) => syncCaret(e.currentTarget)}
                    onPaste={(e) => {
                      const payload = readClipboardPayload(e.clipboardData);
                      if (payload.files.length === 0 && !payload.text) return;
                      if (applyPasteRef.current?.(payload)) e.preventDefault();
                    }}
                    onKeyDown={(e) => {
                      // IME composition owns every key (including Enter/Tab
                      // picks and submit): confirming a candidate must never
                      // run a menu action or send the half-composed buffer.
                      if (
                        e.nativeEvent.isComposing ||
                        e.nativeEvent.keyCode === 229 ||
                        e.keyCode === 229
                      ) {
                        return;
                      }
                      if (softKeyboard && isHardwareKeyEvent(e)) hardwareKeyboardRef.current = true;
                      if (
                        (e.ctrlKey || e.metaKey) &&
                        !e.shiftKey &&
                        !e.altKey &&
                        e.key.toLowerCase() === "z" &&
                        undoPasteChange()
                      ) {
                        e.preventDefault();
                        return;
                      }
                      if (
                        (e.key === "Backspace" || e.key === "Delete") &&
                        !e.ctrlKey &&
                        !e.metaKey &&
                        !e.altKey &&
                        deletePasteLabelAtCaret(e.currentTarget, e.key === "Backspace")
                      ) {
                        e.preventDefault();
                        return;
                      }
                      if (isSlash) {
                        // While the slash menu is visible the TUI routes
                        // Enter/Tab/Esc to the autocomplete, never to submit.
                        if (e.key === "Escape") {
                          e.preventDefault();
                          // Upstream hide(): wipe the partial "/query" unless
                          // it ends with a space. Text AFTER the caret is the
                          // user's own words — never wiped; there the
                          // dismissal just pins to the active region so
                          // editing the token again reopens the menu.
                          if (caretPos === text.length && !text.endsWith(" ")) {
                            setText("");
                          } else {
                            setDismissedAt(slashRegion);
                          }
                          return;
                        }
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          commandMove(1);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          commandMove(-1);
                          return;
                        }
                        if (e.key === "Enter") {
                          // Any Enter flavor belongs to the menu while it is
                          // visible — never a newline, never a submit.
                          e.preventDefault();
                          commandSelectActive();
                          return;
                        }
                        if (e.key === "Tab") {
                          e.preventDefault();
                          commandSelectActive();
                          return;
                        }
                      }
                      if (mentionQuery !== undefined && !mentionDismissed && !isSlash) {
                        // The @-file menu hosts its own Command instance;
                        // route its keys from the textarea so arrows navigate,
                        // Enter/Tab pick, and no newline is ever inserted.
                        // With ZERO matching rows (e.g. an email address after
                        // "@") the menu is inert — fall through so Enter still
                        // submits the literal text.
                        const hasRows = !!document.querySelector('[data-slot="command-item"]');
                        if (hasRows) {
                          if (e.key === "ArrowDown") {
                            e.preventDefault();
                            commandMove(1);
                            return;
                          }
                          if (e.key === "ArrowUp") {
                            e.preventDefault();
                            commandMove(-1);
                            return;
                          }
                          if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                            e.preventDefault();
                            commandSelectActive();
                            return;
                          }
                        }
                      }
                      if (skillsMenu && e.key === "Escape") {
                        e.preventDefault();
                        setSkillsMenu(false);
                        return;
                      }
                      if (!isSlash && mentionQuery === undefined && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                        // TUI prompt-history bindings against THIS session's
                        // real messages: up navigates history only from the
                        // very start of the buffer, down only from the very
                        // end; otherwise the caret moves natively.
                        if (e.key === "ArrowUp") {
                          const el = e.currentTarget;
                          if (el.selectionStart === 0 && el.selectionEnd === 0 && historyTexts.length > 0) {
                            e.preventDefault();
                            if (histIdx === null) histDraftRef.current = text;
                            const next = histIdx === null ? 0 : Math.min(histIdx + 1, historyTexts.length - 1);
                            setHistIdx(next);
                            const entry = historyTexts[next] ?? "";
                            setText(entry);
                            setCaret(0);
                            requestAnimationFrame(() => el.setSelectionRange(0, 0));
                          }
                          return;
                        }
                        if (e.key === "ArrowDown") {
                          const el = e.currentTarget;
                          if (el.selectionStart === text.length && el.selectionEnd === text.length) {
                            if (histIdx === null) {
                              e.preventDefault();
                              openRunsPanel();
                            } else if (histIdx <= 0) {
                              // Past the newest entry: restore the draft that
                              // was captured when the walk began.
                              e.preventDefault();
                              setHistIdx(null);
                              setText(histDraftRef.current);
                              setCaret(histDraftRef.current.length);
                              requestAnimationFrame(() =>
                                el.setSelectionRange(histDraftRef.current.length, histDraftRef.current.length),
                              );
                            } else {
                              e.preventDefault();
                              const next = Math.min(histIdx - 1, historyTexts.length - 1);
                              setHistIdx(next);
                              const entry = historyTexts[Math.max(next, 0)] ?? "";
                              setText(entry);
                              setCaret(entry.length);
                              requestAnimationFrame(() => el.setSelectionRange(entry.length, entry.length));
                            }
                          }
                          return;
                        }
                      }
                      if (e.key.toLowerCase() === "s" && e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey) {
                        // R8: `prompt.stash.pop` — a DISTINCT binding that
                        // pops the newest stashed prompt straight into the
                        // composer (no panel). Ctrl+S pushes, Ctrl+Shift+S pops.
                        if (!isSlash) {
                          e.preventDefault();
                          const newest = stashEntries[stashEntries.length - 1];
                          if (newest) stashPopEntry(newest);
                          else notify({ title: "Stash is empty" });
                        }
                        return;
                      }
                      if (e.key.toLowerCase() === "s" && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                        // P6: Ctrl+S stashes the current prompt (v2's
                        // prompt.stash bind) and empties the buffer. Live
                        // slash/mention menus must not swallow it.
                        if (!isSlash) {
                          e.preventDefault(); // shadow the browser's Save
                          stashPromptText(text);
                          setText("");
                          notify({ title: "Prompt stashed" });
                        }
                        return;
                      }
                      if (e.key.toLowerCase() === "b" && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                        // TUI parity: ctrl+b = session.background — background
                        // this session's synchronous (task-tool) subagents so
                        // they keep running after the parent step ends. Only
                        // meaningful while a run is active; the TUI enables
                        // the bind only with foreground tasks present.
                        if (!isSlash) {
                          e.preventDefault();
                          if (running || queued) void backgroundSubagents(sessionID);
                        }
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        if (shellMode) {
                          setShellMode(false);
                          return;
                        }
                        if (running) {
                          requestInterrupt();
                          return;
                        }
                        return;
                      }
                      if (e.key === "Tab") {
                        e.preventDefault();
                        cycleAgent(e.shiftKey ? -1 : 1);
                        return;
                      }
                      // Subagent page: Backspace on an empty buffer goes back
                      // to the parent — the site-wide binding can't fire while
                      // this textarea owns focus, so it is mirrored here.
                      if (e.key === "Backspace" && !text && parentID) {
                        e.preventDefault();
                        go(parentID);
                        return;
                      }
                      if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        !e.altKey &&
                        (e.ctrlKey || e.metaKey) &&
                        !isSlash &&
                        mentionQuery === undefined
                      ) {
                        // Explicit QUEUE: park after the current turn instead of
                        // steering into the next LLM call. Shell mode keeps its
                        // own meaning for Enter — ctrl+↵ there stays a plain run.
                        e.preventDefault();
                        void submit(shellMode ? undefined : { delivery: "queue" });
                        return;
                      }
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (softKeyboard && !hardwareKeyboardRef.current) {
                          insertNewlineAtCaret();
                          return;
                        }
                        void submit();
                      }
                    }}
                  />
                  {/*
                    Attachment (paperclip): opens the OS picker filtered to
                    the image mimes the engine actually turns into media. The
                    input stays hidden; the picker can still surface other
                    types on some platforms, so validation + error reporting
                    live in stageImageFiles (never a silent drop).
                  */}
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    data-oc-composer-attach-input
                    className="hidden"
                    onChange={(e) => {
                      const picked = e.currentTarget.files;
                      if (picked && picked.length > 0) void stageFiles(picked);
                      // Reset so re-picking the same file fires change again.
                      e.currentTarget.value = "";
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    data-oc-composer-attach
                    aria-label="Attach files"
                    title="Attach files"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Paperclip />
                  </Button>
                  {/*
                    Extension slot: voice input etc. Core default is null —
                    wraps receive { sessionID, appendDraft } and render their
                    controls to the LEFT of Send. Added for voice-input
                    extensions; additive, no visual
                    change when no extension wraps it. Outside the busy
                    ternary on purpose: dictating the next message must work
                    while a run is active (steer/queue).
                  */}
                  <Target
                    id="composer.sendActions"
                    sessionID={sessionID}
                    appendDraft={appendDraft}
                  />
                  <Slot id="composer.actions" sessionID={sessionID} />
                  {busy ? (
                    <Spinner className="mb-1.5 mr-2" />
                  ) : !text.trim() && attachments.length === 0 ? (
                    // Empty composer: while a run is active (or queued) the
                    // action is Stop; otherwise a disabled Send — never a dead
                    // Stop button on an idle, empty composer.
                    running || queued ? (
                      <Button
                        variant="outline"
                        size="sm"
                        data-oc-composer-send
                        onClick={() => void interrupt(sessionID)}
                        title="Stop the run"
                      >
                        <Square className="fill-current" />
                        Stop
                      </Button>
                    ) : (
                      <Button
                        variant="default"
                        size="sm"
                        data-oc-composer-send
                        disabled
                        title="Type a message to send"
                      >
                        <Send />
                        Send
                      </Button>
                    )
                  ) : (
                    <Button
                      variant="default"
                      size="sm"
                      data-oc-composer-send
                      onClick={() => void submit()}
                      title={running ? "Send (↵ steer · ctrl+↵ queue)" : "Send (Enter)"}
                    >
                      <Send />
                      Send
                    </Button>
                  )}
                </div>
              </FilePicker>
              <div className="no-scrollbar mt-1 flex flex-nowrap items-center gap-1 overflow-x-auto border-t border-[color:var(--border-weak-base)] px-1 pt-1 [&>*]:shrink-0">
                {/* On phones the meta row collapses while a text entry owns
                    focus (keyboard open); the composer usage bar below stays
                    visible — it is the live session signal. */}
                <div className={`flex-nowrap items-center gap-1 [&>*]:shrink-0 ${inputFocused ? "hidden sm:flex" : "flex"}`}>
                  <button
                    type="button"
                    data-runs-panel-trigger
                    onClick={() => (runsPanelOpen ? closeRunsPanel() : openRunsPanel())}
                    title={runsPanelOpen ? "Close subagents & shells (↓)" : "Subagents & shells — opens the runs panel (↓)"}
                    className="flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 font-mono text-[11px] text-[color:var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-weak)]"
                  >
                    <ListTree className="size-3" />
                    {agentsLabel || shellsLabel ? (
                      <>
                        {agentsLabel && (
                          <span
                            data-oc-runs-agents
                            data-active={agentsRunning ? "true" : "false"}
                            className={agentsRunning ? "text-[color:var(--surface-brand-base)]" : undefined}
                          >
                            {agentsLabel}
                          </span>
                        )}
                        {agentsLabel && shellsLabel && <span aria-hidden>·</span>}
                        {shellsLabel && (
                          <span
                            data-oc-runs-shells
                            data-active={shellsRunning ? "true" : "false"}
                            className={shellsRunning ? "text-[color:var(--surface-brand-base)]" : undefined}
                          >
                            {shellsLabel}
                          </span>
                        )}
                      </>
                    ) : (
                      "runs"
                    )}
                  </button>
                  <button
                    type="button"
                    data-stash-panel-trigger
                    onClick={() => (stashOpen ? closeStashPanel() : (refreshStash(), openStashPanel()))}
                    title={stashOpen ? "Close prompt stash (Esc)" : "Prompt stash — saved prompts (Ctrl+S to stash this one)"}
                    className={`flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 font-mono text-[11px] transition-colors ${
                      stashOpen
                        ? "bg-[color:var(--surface-brand-weak)] text-[color:var(--surface-brand-strong)]"
                        : "text-[color:var(--text-weaker)] hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-weak)]"
                    }`}
                  >
                    <Archive className="size-3" />
                    stash{stashCount > 0 ? ` ${stashCount}` : ""}
                  </button>
                  <button
                    type="button"
                    title="Shell mode (! command)"
                    onClick={() => setShellMode((v) => !v)}
                    className={`flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors ${
                      shellMode
                        ? "bg-[color:var(--surface-brand-weak)] text-[color:var(--surface-brand-strong)]"
                        : "text-[color:var(--text-weaker)] hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-weak)]"
                    }`}
                  >
                    <Terminal className="size-3.5" />
                  </button>
                  <AgentPicker sessionID={sessionID} openUp align="left" />
                  <ModelPicker sessionID={sessionID} openUp align="left" />
                  <VariantPicker sessionID={sessionID} openUp align="left" />
                </div>
              </div>
            </div>
          </PopoverAnchor>
          <PopoverContent
            side="top"
            align="start"
            sideOffset={8}
            className="w-[min(26rem,calc(100vw-2rem))] p-0"
            onOpenAutoFocus={(e) => e.preventDefault()}
          >
            <Command>
              <CommandList>
                {filteredSlash.map((entry) => (
                  <CommandItem key={entry.key} value={entry.key} onSelect={entry.onSelect}>
                    <span className="font-mono text-[color:var(--text-base)]">{entry.display}</span>
                    {entry.takesText && (
                      <span
                        data-oc-slash-text
                        className="ml-2 shrink-0 font-mono text-[10px] text-[color:var(--text-weaker)]"
                      >
                        [text]
                      </span>
                    )}
                    {entry.description && (
                      <span className="ml-auto max-w-[55%] truncate pl-3 text-xs text-[color:var(--text-weaker)]">
                        {entry.description}
                      </span>
                    )}
                  </CommandItem>
                ))}
                {filteredSlash.length === 0 && <CommandEmpty>No matching items</CommandEmpty>}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        <div className={`mt-1.5 items-center justify-between px-1 text-[11px] text-[color:var(--text-weaker)] ${inputFocused ? "hidden sm:flex" : "flex"}`}>
          {hint}
          {cwd && <p className="hidden truncate font-mono sm:block">{cwd}</p>}
        </div>
        <Target id="composer.usageBar" messages={messages} model={currentModel} fallbackCost={detail?.cost} machine={machine} />
      </div>
      {dirPickerOpen && (
        <Target
          id="directory.picker"
          location={sessionLocation}
          home={home}
          project={sessionLocation}
          machine={machine}
          currentDirectory={sessionLocation}
          onPick={(dir: string) => {
            setDirPickerOpen(false);
            applyDirectory(dir);
          }}
          onClose={() => setDirPickerOpen(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-registration (spec §5.3)
// ---------------------------------------------------------------------------

autoRegister({
  composer: (p) => <Composer {...(p as unknown as ComposerProps)} />,
  /**
   * Extension slot left of the Send button (`composer.sendActions`, null by
   * default). Wrap props: `{ sessionID: string, appendDraft: (text: string)
   * => void }`. Target id + prop shapes are contract (registry §5.3):
   * renaming either is a version bump + migration note, never silent.
   */
  "composer.sendActions": () => null,
});
