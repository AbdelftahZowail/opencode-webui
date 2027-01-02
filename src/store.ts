/**
 * Central store: sessions, messages, live assistant state, permission and
 * form queues. Driven by the /api/event stream plus REST fetches.
 */

import { useMemo, useRef, useSyncExternalStore } from "react";
import {
  api,
  type CompactDelivery,
  type FileDiffInfo,
  type ForkBoundary,
  type PluginCheckResult,
  type PluginInfo,
  type PromptDelivery,
  type PromptFile,
  type RemoteConfirmationInfo,
  type VcsBase,
  type WebuiNotices,
  type WebuiUpdateCheck,
  type WorktreeCreateInput,
  type WorktreeDirectory,
  type WorktreeRemoveInput,
} from "./api/client";
import { connectEvents, reconnectEventsNow, sseByteAgeMs, sseStale, type V2Event } from "./api/events";
import { fireHooks } from "./extensions/hooks";
import {
  engineImageMimeFromName,
  isEngineImageMime,
  normalizeImageMime,
  promptFilesToHistory,
} from "./lib/attachments";
import { BoundedMap } from "./lib/boundedMap";
import { stripMentionNotes } from "./lib/mentionNotes";
import {
  confirmSentDraft,
  findPreparedSentDraft,
  forgetDraftSession,
  forgetSentDraft,
  getDraft,
  moveDraftSession,
  releaseDraftMemory,
  releasePreparedSentDraft,
  setDraftPickedFilesFor,
  setDraftText,
  setDraftTextFor,
  setDraftUploadsFor,
  type PickedDraftFile,
  type SentDraftRecord,
} from "./lib/draftStore";
import { log } from "./lib/log";
import { savePasteBlocks } from "./lib/paste";
import { VCS_DIFF_CONTEXT_LINES, type DiffSource } from "./lib/sessionDiff";
import { getDismissedUpdateVersion } from "./lib/updateNotice";
import { listStash, pushStash, removeStash, type StashEntry } from "./lib/stash";
import { recordModelUsed, resolveNewSessionModel } from "./lib/modelMemory";
import { applyServerReadState, isSessionUnseen } from "./lib/sessionActivity";
import {
  buildPinRefs,
  buildTabRefs,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  emptyTabSlice,
  moveTab,
  nextTab,
  nextUnreadTab,
  numberedSwitchTarget,
  openTab,
  pinnedSessionAt,
  previousTab,
  previousUnreadTab,
  pruneTabSlice,
  reopenTab,
  sanitizeTabSlice,
  tabAt,
  togglePin,
  unpin,
  type PinRef,
  type TabRef,
  type TabSignals,
  type TabSlice,
} from "./lib/sessionTabs";
import { publishEvent } from "./lib/eventBus";
import { getLimitsState, subscribeLimitsState } from "./lib/limits";
import { promptWithSkills, type PromptSkillAttachment } from "./lib/promptSkills";
import type { SessionStatsInfo } from "./lib/stats";
import { registerPoller, startScheduler } from "./lib/scheduler";
import { getPrefs } from "./prefs";
import {
  confirmSessionMachine,
  ensureMachines,
  getFocusedMachine,
  getMachinesSnapshot,
  getMovedMarks,
  handleMachineEvent,
  hasAuthoritativeSessionOwner,
  machineOfSession,
  newSessionMachine as rememberedNewSessionMachine,
  noteSessionMachine,
  notifyFocusedMachineChanged,
  refreshMoved,
  refreshMoves,
  setFocusedMachineProvider,
  setSessionMachineMap,
  setUnpairHook,
  subscribeMachines,
  subscribeMoved,
} from "./lib/machines";
import type {
  AssistantMessage,
  FileAttachment,
  InboxInfo,
  MessageInfo,
  ModelRef,
  PermissionRequest,
  PermissionRuleset,
  PermissionSavedInfo,
  QuestionAnswer,
  QuestionInfo,
  QuestionRequest,
  SessionInfo,
  StructuredError,
  ToolContent,
  ToolPart,
  ToolState,
  FormInfo,
} from "./api/types";

// ---- pending request queue (permissions / forms / questions) ------------
//
// All three "the agent needs a human decision" surfaces share ONE popup,
// shown in arrival order no matter which session raised them. Entries are
// stamped with a client-side sequence number at insertion time — the engine
// gives no ordering across kinds, and refreshQueues() replaces whole arrays
// on boot/reconnect, so stamps are reused for known ids to keep order stable.

export interface QueuedPermission extends PermissionRequest {
  seq: number;
}
export interface QueuedForm extends FormInfo {
  seq: number;
}
/**
 * Native questions come from `question.asked` events (newer engines). On the
 * current engine they arrive as FORMS with metadata.kind === "question" —
 * those are projected into this shape by pendingRequests() with
 * channel:"form", so reply/reject route through the form endpoints.
 */
export interface QueuedQuestion extends QuestionRequest {
  seq: number;
  channel?: "native" | "form";
}
export interface QueuedConfirmation extends RemoteConfirmationInfo {
  seq: number;
}

export type PendingRequest =
  | { kind: "permission"; req: QueuedPermission }
  | { kind: "form"; req: QueuedForm }
  | { kind: "question"; req: QueuedQuestion }
  | { kind: "confirmation"; req: QueuedConfirmation };

let requestSeq = 0;
const nextRequestSeq = () => ++requestSeq;

/**
 * When each form id was first seen — protects NEWBORN requests from the
 * create-race: the engine broadcasts `form.created` before its REST state
 * commits, so an immediate GET …/form/{id}/state can 404 transiently.
 * Treating that 404 as "resolved" killed freshly created panels within one
 * frame (seen live: show/hide in the same millisecond).
 */
const formFirstSeen = new Map<string, number>();
const NEWBORN_GRACE_MS = 60_000;

function noteFormSeen(ids: Iterable<string>) {
  const now = Date.now();
  for (const id of ids) if (!formFirstSeen.has(id)) formFirstSeen.set(id, now);
  // prune: only live ids matter
  if (formFirstSeen.size > 500) {
    for (const [id, t] of formFirstSeen) if (now - t > 10 * NEWBORN_GRACE_MS) formFirstSeen.delete(id);
  }
}

/**
 * When each PERMISSION id was first seen — the create-race guard for the
 * evidence-based removal in `refreshQueues`. Permission listings lag on both
 * sides right after a request is asked, so absence from them is only trusted
 * as "settled" once the request has had NEWBORN_GRACE_MS to appear; otherwise a
 * freshly asked permission would be dropped (and tombstoned), hiding a blocked
 * agent.
 */
const permissionFirstSeen = new Map<string, number>();

function notePermissionSeen(ids: Iterable<string>) {
  const now = Date.now();
  for (const id of ids) if (!permissionFirstSeen.has(id)) permissionFirstSeen.set(id, now);
  if (permissionFirstSeen.size > 500) {
    for (const [id, t] of permissionFirstSeen) if (now - t > 10 * NEWBORN_GRACE_MS) permissionFirstSeen.delete(id);
  }
}

/**
 * Forms confirmed settled (answered/cancelled/reaped), with timestamps — a
 * tombstone so the engine's laggy global listing can't resurrect them (and
 * re-trigger a /state check every sweep) before the listing itself catches
 * up. Kept for NEWBORN_GRACE_MS, which comfortably exceeds the listing lag.
 */
const settledRecently = new Map<string, number>();

/** Stamp incoming requests, reusing the seq — and the exact OBJECT — of ids
 * we already track. Engine payloads for a pending id are immutable, so
 * identity reuse keeps pendingCache valid (no per-tick invalidation churn). */
function stampSeq<T extends { id: string }>(current: { id: string; seq: number }[], incoming: T[]): (T & { seq: number })[] {
  const known = new Map(current.map((r) => [r.id, r]));
  return incoming.map((r) => {
    const prev = known.get(r.id);
    return prev ? (prev as T & { seq: number }) : { ...r, seq: nextRequestSeq() };
  });
}

/** Engine encoding of one mid-task question, when delivered as a form. */
function isQuestionForm(form: FormInfo): boolean {
  return (form.metadata as { kind?: string } | undefined)?.kind === "question";
}

/**
 * R12 read of the auto-accept-permissions preference. Typed against a loose
 * shape so the store compiles whether or not the `Prefs` field has landed yet;
 * the preference is owned by the permissions workstream (`prefs.ts`).
 */
function autoAcceptPermissions(): boolean {
  return (getPrefs() as { autoAcceptPermissions?: boolean }).autoAcceptPermissions === true;
}

function questionFromForm(form: QueuedForm): QueuedQuestion {
  const meta = form.metadata as { tool?: QuestionRequest["tool"] } | undefined;
  return {
    id: form.id,
    sessionID: form.sessionID,
    seq: form.seq,
    channel: "form",
    tool: meta?.tool,
    questions: form.fields.map((f) => {
      const extra = f as { custom?: boolean };
      return {
        header: ("title" in f ? f.title : undefined) ?? f.key,
        question: ("description" in f ? f.description : undefined) ?? "",
        options: ("options" in f ? (f.options ?? []) : []).map((o) => ({
          label: o.label,
          value: o.value,
          description: o.description ?? "",
        })),
        // The engine encodes multiplicity as the FIELD TYPE (verified:
        // multi-choice questions are `multiselect` fields, single-choice and
        // free-text are `string`) — there is no `multiple` flag.
        multiple: "type" in f && f.type === "multiselect",
        custom: extra.custom === true,
      };
    }),
  };
}

/** Every unanswered permission/form/question across ALL sessions, FIFO. */
// Snapshot-stable: useStore selectors must not return fresh object graphs
// per call, or useSyncExternalStore re-render-loops (and the panel/chip
// die silently). Cached on the three source array identities — any change
// to any queue invalidates once.
let pendingCache: {
  permissions: QueuedPermission[];
  forms: QueuedForm[];
  questions: QueuedQuestion[];
  confirmations: QueuedConfirmation[];
  out: PendingRequest[];
} | null = null;

export function pendingRequests(s: State): PendingRequest[] {
  if (
    pendingCache &&
    pendingCache.permissions === s.permissions &&
    pendingCache.forms === s.forms &&
    pendingCache.questions === s.questions &&
    pendingCache.confirmations === s.confirmations
  ) {
    return pendingCache.out;
  }
  const all: PendingRequest[] = [];
  for (const req of s.permissions) all.push({ kind: "permission", req });
  for (const req of s.questions) all.push({ kind: "question", req });
  for (const req of s.confirmations) all.push({ kind: "confirmation", req });
  for (const req of s.forms) {
    if (isQuestionForm(req)) all.push({ kind: "question", req: questionFromForm(req) });
    else all.push({ kind: "form", req });
  }
  const out = all.sort((a, b) => a.req.seq - b.req.seq);
  pendingCache = { permissions: s.permissions, forms: s.forms, questions: s.questions, confirmations: s.confirmations, out };
  return out;
}

/** Best human-readable name for any session (sidebar list or detail cache). */
export function sessionLabel(s: State, sessionID: string): string {
  if (isDraftSession(sessionID)) return "New session";
  return (
    s.sessions.find((x) => x.id === sessionID)?.title ??
    s.sessionDetails[sessionID]?.title ??
    `session ${sessionID.slice(0, 8)}…`
  );
}

// ---- live message model -------------------------------------------------

export interface LiveTool {
  id: string;
  name: string;
  inputText: string;
  input?: unknown;
  status: "streaming" | "running" | "completed" | "error";
  content?: ToolContent[];
  metadata?: Record<string, unknown>;
  error?: StructuredError;
  executed?: boolean;
  created?: number;
  ran?: number;
  completed?: number;
}

export type LiveContentPart =
  | { type: "text"; ordinal: number; text: string }
  | { type: "reasoning"; ordinal: number; text: string }
  | { type: "tool"; tool: LiveTool };

/**
 * Per-part stream provenance for exact delta replay de-duplication.
 * `seen` holds recent delta event ids applied or proven contained;
 * `pending` holds offset-known deltas stranded after a gap until the next
 * stored snapshot fills it; `safe` means the recorder never proved this
 * part's position (it missed the part's `*.started` or an old proxy sent no
 * `streamOffset`), so the client never appends its deltas and only follows
 * stored snapshots plus the authoritative `.ended` payload; `ended` marks
 * that authoritative payload.
 */
export interface PendingStreamDelta {
  offset: number;
  delta: string;
  id: string;
}

export interface LiveStreamLane {
  seen: string[];
  ended?: boolean;
  pending?: PendingStreamDelta[];
  safe?: boolean;
}

export interface LiveAssistant {
  /** Which session's pane owns this entry — every helper scopes by it. */
  sessionID: string;
  id: string;
  agent?: string;
  model?: ModelRef;
  content: LiveContentPart[];
  text: string;
  reasoning: string;
  tools: Map<string, LiveTool>;
  /** Per content-part delta provenance (keyed by livePartKey). */
  streams?: Record<string, LiveStreamLane>;
  finish?: string;
  cost?: number;
  error?: StructuredError;
  /** Engine event timestamp (engine clock) for ordering against persisted messages. */
  started: number;
  /** Client wall-clock ms when this projection was created (for local ghost-age checks). */
  startedWall?: number;
  /** Restored from localStorage on this page before any history/event confirmed it. */
  restored?: boolean;
  completed?: number;
}

export type RunNoticeKind = "retry" | "error" | "interrupted" | "failed";

/** One transient run-problem row above the composer. */
export interface RunNotice {
  id: string;
  kind: RunNoticeKind;
  text: string;
  /** Epoch ms when the underlying event fired. */
  at: number;
}

/**
 * One message sent while its session was BUSY: admitted engine-side as a
 * durable inbox item but not yet delivered — shown in the QueueStrip above
 * the composer, never optimistically in the transcript. Rows resolve when
 * the engine delivers/cancels them (event + poll reconciliation below).
 */
export interface PendingSend {
  key: string;
  text: string;
  /** "sending" = POST in flight; "tracked" = admitted, inboxID known. */
  state: "sending" | "tracked";
  /** Engine inbox item id (`^msg_`) once admitted. */
  inboxID?: string;
  /** steer = joins the active run at the next step; queue = after this turn. */
  delivery?: PromptDelivery;
  /** Client epoch ms when the row was admitted — UI ordering only. */
  admittedAt?: number;
  /** Transcript message ids present when this send was admitted (same-clock delivery baseline). */
  beforeMessageIDs?: string[];
}

/**
 * Split-view pane identity. Pane id "main" is the routed surface (its
 * session follows selectSession / the URL); every other pane pins ONE
 * session and stays interactive regardless of focus.
 */
export const MAIN_PANE = "main";
export const MAX_SPLITS = 3;

export interface SplitPane {
  id: string;
  sessionID: string | null;
}

// ---- P2 diff viewer model ------------------------------------------------
//
// The viewer has three sources, matching v2's diff plugin:
//   "working" — HEAD vs the working copy
//   "branch"  — the inferred base merge-base vs the working copy
//   "turn"    — the newest idle-to-idle turn (steered prompts fold into it)
// Everything the viewer renders is derived from this slice; the component is
// presentational and emits store actions. The source type + labels live in
// `lib/sessionDiff.ts` so the pure lib and the store share one definition.

export type { DiffSource } from "./lib/sessionDiff";

export interface SessionDiffState {
  source: DiffSource;
  files: FileDiffInfo[];
  loading: boolean;
  error: string | null;
  /** Local-only "reviewed" markers (file paths). Never persisted. */
  reviewed: string[];
  /** The file whose patch the detail pane shows; null until one is picked. */
  selectedFile: string | null;
  /** Resolved base for the "branch" source, when the engine reported one. */
  base: VcsBase | null;
  /** R7 base picker: branch names for this location (empty until loaded). */
  branches: string[];
  /** R7 base picker: the user's remembered base override, or null for the default. */
  baseRef: string | null;
  /** Bumped on every successful load — lets consumers reset scroll/selection. */
  tick: number;
}

export function emptyDiffState(): SessionDiffState {
  return {
    source: "turn",
    files: [],
    loading: false,
    error: null,
    reviewed: [],
    selectedFile: null,
    base: null,
    branches: [],
    baseRef: null,
    tick: 0,
  };
}

export interface State {
  connected: boolean;
  serviceOK: boolean;
  /** A reconnect attempt actually failed (the strip's stream-state evidence). */
  streamFailed: boolean;
  sessions: SessionInfo[];
  sessionsCursor: string | null;
  activeIDs: string[];
  messages: Record<string, MessageInfo[]>;
  /** Per-session initial-load status for the loading/error gate. */
  messageLoad: Record<string, { status: "loading" | "ready" | "error"; loaded: boolean; error?: string }>;
  /**
   * Sessions whose older history pages are still being fetched (value = the
   * load request id owning the backfill). The transcript captures its scroll
   * anchor only while this is set, then clears it when backfill finishes.
   */
  backfillPending: Record<string, number>;
  sessionDetails: Record<string, SessionInfo>;
  /**
   * Live streaming projections — one entry-set PER mounted session (each
   * carries `sessionID`). Every pane renders only its own entries; entries
   * for unmounted sessions are pruned/ignored.
   */
  live: LiveAssistant[];
  running: Record<string, boolean>;
  queued: Record<string, boolean>;
  permissions: QueuedPermission[];
  forms: QueuedForm[];
  questions: QueuedQuestion[];
  confirmations: QueuedConfirmation[];
  currentSessionID: string | null;
  /**
   * Split view: panes[0] is ALWAYS the routed main surface; entries 1..n are
   * sessions pinned beside it (VS Code "split editor"). Every pane renders a
   * fully interactive Conversation+Composer; sends and SSE are per-session,
   * so background panes keep running.
   */
  panes: SplitPane[];
  /** Which pane owns global chrome (Esc interrupt, type-anywhere, runs panel). */
  focusedPane: string;
  /** The "pick a session for a new split" dialog. */
  splitPickerOpen: boolean;
  /**
   * R3 session tabs + pins (§5): the open-tab window, reopen stack, and
   * quick-slot pins. Pure model lives in `lib/sessionTabs.ts`; persisted under
   * `webui.tabs`. Orthogonal to split panes (which pin sessions side-by-side).
   */
  tabs: TabSlice;
  /**
   * Incremented whenever any surface asks to open/focus the shell panel;
   * lets distant components (e.g. composer chips) trigger it without
   * prop plumbing. Additive signal only — never read for logic.
   */
  shellPanelTick: number;
  shellPanelMachine: string | null | undefined;
  /**
   * One-shot open requests for surfaces whose open state lives elsewhere
   * (pickers, file explorer, runs dialog, help). Components subscribe to
   * their counter and open themselves when it increments.
   */
  uiSignals: UiSignals;
  /** Text restored by /undo — the composer consumes it once and clears it. */
  revertPrompt: string | null;
  /** Files of the restored /undo (or edit) message — consumed with revertPrompt. */
  revertFiles: FileAttachment[];
  runsPanelOpen: boolean;
  /**
   * Mobile navigation drawer: open while the sidebar drawer is visible on
   * small screens (<md). Desktop ignores it (sidebar is always docked).
   * Closed on session select, navigation, and Esc.
   */
  mobileSidebarOpen: boolean;
  /**
   * Last RunsPanel cursor (tab + highlighted rows) — written through by the
   * panel on every change and restored on reopen when it still points at
   * reality (subagent exists / index within bounds). Null until first open.
   */
  runsSelection: RunsSelection | null;
  /**
   * Subagent pages open read-only: the composer stays hidden behind an
   * "Enter to message" hint until Enter reveals it. Reset on every session
   * switch, so arriving on a subagent page is always gated first.
   */
  subagentComposerOpen: boolean;
  /**
   * Client-only draft session (id === DRAFT_SESSION_ID). Nothing exists
   * server-side until the first message is sent — clicking New again simply
   * re-binds the draft to another workspace, navigating away discards it.
   */
  draftWorkspace: string | null;
  /**
   * Dirty agent selection for the CURRENT session: applied locally
   * immediately, committed to the engine only when the next message is sent
   * (and silently dropped if switched back first). Never persists an
   * "Agent switched …" note for a change that never ran.
   */
  pendingAgent: string | null;
  /**
   * Dirty model picks keyed by session id — one slot per session, so a pick in
   * split pane A never shows up in (or commits to) pane B. Committed on that
   * session's next send and dropped if switched back first.
   */
  pendingModels: Record<string, ModelRef>;
  /** Last send failure per session — rendered above the composer. */
  sendErrors: Record<string, StructuredError>;
  /**
   * Undelivered busy-sends per session (STEER vs QUEUE strip). Entries are
   * admitted engine-side inbox items awaiting delivery; reconciled by the
   * session.inbox.* events and the poll fallback.
   */
  pending: Record<string, PendingSend[]>;
  /**
   * Transient run-problem notes per session (provider retries, failures,
   * interrupts), newest last, capped — rendered above the composer.
   */
  runNotices: Record<string, RunNotice[]>;
  /** Workspace targeted by the sidebar for the NEXT new session (highlight). */
  pendingWorkspace: string | null;
  /** Sidebar search: scroll to this message after selecting its session. */
  highlightMessageID: string | null;
  highlightSessionID: string | null;
  /** The case-insensitive substring that was matched in the highlighted message. */
  highlightQuery: string | null;
  /** Incremented on each highlight navigation so re-clicks on the same message re-fire. */
  highlightTick: number;
  /** Pending edit — staged on click, committed only when the user sends. */
  pendingEdit: {
    sessionID: string;
    messageID: string;
    originalText: string;
    files: FileAttachment[];
  } | null;
  /**
   * Revert (undo/edit) view cut per session: messageID = transcript is cut
   * AT that message (exclusive); null = known-cleared; absent = unknown —
   * only then may a session-detail fetch adopt the engine's staged state.
   * Owned by `session.revert.*` events and local mirrors, NEVER by refetch
   * races (a late staged-state fetch must not resurrect a cut we cleared).
   */
  revertMarkers: Record<string, string | null>;
  /**
   * Two-step interrupt arming: the first Esc sets this (the composer swaps
   * its status line for a yellow confirm hint); a second Esc inside the
   * window aborts, and the flag self-clears on timeout.
   */
  interruptArmed: boolean;
  // ---- TUI-parity surfaces (docs/plans/parity.md §3.4) --------------------
  // Shared state for the parity units. The units are presentational; every
  // side effect lives in the actions at the bottom of this file (AGENTS rule 2).
  /** P2 — turn-scoped diff viewer state per session (see SessionDiffState). */
  diffs: Record<string, SessionDiffState>;
  /** P2 — the session whose diff viewer is OPEN; null = closed. */
  diffViewerSessionID: string | null;
  /** R6 — the session whose timeline overlay is OPEN; null = closed. */
  timelineSessionID: string | null;
  /** P6 — the prompt-stash panel replaces the composer while open. */
  stashPanelOpen: boolean;
  /** P6 — text the stash hands to the composer once (revertPrompt idiom). */
  stashPrompt: string | null;
  /** P6 — the persisted stash, oldest→newest (see lib/stash.ts). */
  stashEntries: StashEntry[];
  /** P3 — managed worktrees for `worktreesDirectory`. */
  worktrees: WorktreeDirectory[];
  worktreesDirectory: string | null;
  worktreesBusy: boolean;
  worktreesError: string | null;
  /** P4 — plugin catalog; null = not loaded yet. */
  plugins: PluginInfo[] | null;
  /** P4 — the id of the in-flight plugin action ("load" / "check" / "update"). */
  pluginsBusy: string | null;
  pluginsError: string | null;
  /** R6 — year-to-date stats payload; null = not loaded yet. */
  statsData: SessionStatsInfo | null;
  statsLoading: boolean;
  statsError: string | null;
  /** R11 — the error whose details dialog is open; null = closed. */
  errorDetails: { message: string; source?: string; reference?: string; detail?: string } | null;
  /** R11 — the app-update notice state machine; null = nothing to show. */
  updateNotice: {
    state: "checking" | "available" | "installing" | "installed" | "current" | "unavailable" | "failed";
    version?: string;
    currentVersion?: string;
    error?: string;
    /** Install channel from the probe — the CLI `update` no-ops on dev/binary. */
    channel?: "dev" | "binary" | "published";
  } | null;
  /**
   * R11b — the raw result of the last update probe (current/latest/channel/
   * updateAvailable), kept independently of the `updateNotice` state machine so
   * a surface that is NOT the notice card (Settings › About) can show the
   * running version, channel and update status at any time — including when the
   * card is silent. Populated by `checkForUpdate`; null until the first probe.
   */
  updateCheck: WebuiUpdateCheck | null;
  /**
   * Product notices from the hub (announcements + release notes), proxied by
   * the proxy. `null` = not fetched yet; an unreachable hub yields
   * `{ announcements: [], versions: [], unavailable: true }`, never an error.
   */
  notices: WebuiNotices | null;
  /**
   * R11a — server-side session-search state for the session-list dialog. The
   * engine's search is GLOBAL, so `allProjects` only picks whether the DISPLAY
   * is scoped to the focused session's project subtree client-side.
   */
  sessionSearch: SessionSearchState;
  /** Wave 6 — the one folder picker request; null = closed. */
  folderPicker: FolderPickerRequest | null;
}

/** Wave 6 — the one folder picker's open request (new chat / move / split). */
export interface FolderPickerRequest {
  /** Monotonic tick so reopening with the same options remounts fresh state. */
  tick: number;
  /** What happens with the chosen folder (default "new"). */
  mode?: "new" | "move" | "split";
  /** Initial search text (e.g. chatfind's "Start a new session in <folder>"). */
  query?: string;
  /** Starting folder for browse / path resolution. */
  directory?: string | null;
  /** Session being moved (move mode). */
  sessionID?: string | null;
  /** Explicit starting machine (null = this machine). */
  machine?: string | null;
}

/** R11a — the session-list dialog's server-search slice (see State.sessionSearch). */
export interface SessionSearchState {
  /** The last (trimmed) query sent to the engine; "" = no search. */
  query: string;
  /** false = scope results to the focused project; true = all projects. */
  allProjects: boolean;
  /** Server results for `query`; null until a search has run / after a clear. */
  results: SessionInfo[] | null;
  /** A search request is in flight. */
  searching: boolean;
}

/**
 * Sentinel id for the optimistic not-yet-created session. It NEVER hits the
 * wire: every api.* call site must materialize the draft into a real session
 * first (see materializeDraft).
 */
export const DRAFT_SESSION_ID = "__draft__";

export function isDraftSession(id: string | null | undefined): boolean {
  return id === DRAFT_SESSION_ID;
}

export interface UiSignals {
  models: number;
  agents: number;
  themes: number;
  explorer: number;
  runsDialog: number;
  help: number;
  variants: number;
  mcp: number;
  debug: number;
  pair: number;
  /** R11a one-shot open requests for the session-list dialog / open picker. */
  sessionList: number;
  openPicker: number;
}

// ---- R3 session-tab persistence ------------------------------------------
// Mirrors the split idiom (saveSplits/loadSplits): one localStorage key holds
// the whole tab slice, validated through `sanitizeTabSlice` on load so corrupt
// or hand-edited data degrades to the empty slice instead of crashing boot.
const TABS_KEY = "webui.tabs";

function loadTabs(): TabSlice {
  try {
    if (typeof localStorage === "undefined") return emptyTabSlice();
    const raw = localStorage.getItem(TABS_KEY);
    return raw ? sanitizeTabSlice(JSON.parse(raw)) : emptyTabSlice();
  } catch {
    return emptyTabSlice();
  }
}

function saveTabs() {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(state.tabs));
  } catch {
    /* private mode */
  }
}

const initialState: State = {
  // Optimistic until a check or reconnect attempt really fails; one failed
  // probe at the wrong moment must never blank a working UI.
  connected: true,
  serviceOK: true,
  streamFailed: false,
  sessions: [],
  sessionsCursor: null,
  activeIDs: [],
  messages: {},
  messageLoad: {},
  backfillPending: {},
  sessionDetails: {},
  live: [],
  running: {},
  queued: {},
  permissions: [],
  forms: [],
  questions: [],
  confirmations: [],
  currentSessionID: null,
  panes: [{ id: MAIN_PANE, sessionID: null }],
  focusedPane: MAIN_PANE,
  splitPickerOpen: false,
  tabs: loadTabs(),
  shellPanelTick: 0,
  shellPanelMachine: null,
  uiSignals: { models: 0, agents: 0, themes: 0, explorer: 0, runsDialog: 0, help: 0, variants: 0, mcp: 0, debug: 0, pair: 0, sessionList: 0, openPicker: 0 },
  revertPrompt: null,
  revertFiles: [],
  runsPanelOpen: false,
  mobileSidebarOpen: false,
  runsSelection: null,
  subagentComposerOpen: false,
  draftWorkspace: null,
  pendingAgent: null,
  pendingModels: {},
  sendErrors: {},
  pending: {},
  runNotices: {},
  pendingWorkspace: null,
  interruptArmed: false,
  highlightMessageID: null,
  highlightSessionID: null,
  highlightQuery: null,
  highlightTick: 0,
  pendingEdit: null,
  revertMarkers: {},
  diffs: {},
  diffViewerSessionID: null,
  timelineSessionID: null,
  stashPanelOpen: false,
  stashPrompt: null,
  stashEntries: [],
  worktrees: [],
  worktreesDirectory: null,
  worktreesBusy: false,
  worktreesError: null,
  plugins: null,
  pluginsBusy: null,
  pluginsError: null,
  statsData: null,
  statsLoading: false,
  statsError: null,
  errorDetails: null,
  updateNotice: null,
  updateCheck: null,
  notices: null,
  sessionSearch: { query: "", allProjects: false, results: null, searching: false },
  folderPicker: null,
};

let state: State = initialState;
const listeners = new Set<() => void>();
let stateBatchDepth = 0;
let stateBatchPending = false;

// Location-less API calls (models, files, shells, projects, …) follow the
// focused session, or the draft/new-session machine when a draft is open.
setFocusedMachineProvider(() => {
  const sid = state.currentSessionID;
  if (sid && !isDraftSession(sid)) return machineOfSession(sid);
  if (sid === DRAFT_SESSION_ID || state.draftWorkspace !== null) {
    return rememberedNewSessionMachine();
  }
  return null;
});

/**
 * Run lifecycle reason for the derived `run.ended` event. The terminal engine
 * case (execution.succeeded/failed/interrupted, status/session idle) records
 * the reason just before the state update that clears `running`; the
 * transition watcher below consumes it (falling back to "idle").
 */
const runEndReasons = new BoundedMap<string, string>(256, "runEndReasons", sessionInUse);

/** Publish derived run.started / run.ended on `running` slice transitions. */
function emitRunTransitions(prev: State, next: State) {
  const ids = new Set([...Object.keys(prev.running), ...Object.keys(next.running)]);
  for (const sessionID of ids) {
    const was = !!prev.running[sessionID];
    const is = !!next.running[sessionID];
    if (was === is) continue;
    if (is) {
      runEndReasons.delete(sessionID);
      publishEvent("run.started", { sessionID, payload: { sessionID } });
    } else {
      const reason = runEndReasons.get(sessionID) ?? "idle";
      runEndReasons.delete(sessionID);
      publishEvent("run.ended", { sessionID, payload: { sessionID, reason } });
    }
  }
}

function setState(patch: Partial<State>) {
  const prev = state;
  state = { ...state, ...patch };
  if (prev.currentSessionID !== state.currentSessionID) notifyFocusedMachineChanged();
  emitRunTransitions(prev, state);
  // Store middleware (spec §5.1 + §11 step 2): every action flows through
  // here, so `store.dispatch` hooks observe every mutation. Fire-and-forget —
  // setState stays synchronous; handlers are crash-isolated in fireHooks.
  void fireHooks("store.dispatch", { patch, state });
  if (stateBatchDepth > 0) {
    stateBatchPending = true;
    return;
  }
  emit();
}
function emit() {
  for (const fn of listeners) fn();
}

/**
 * Run `fn` inside one notification window. `silent` skips the React notify at
 * the end: used for batches that only advanced in-flight streaming (see
 * QUIET_EVENT_TYPES) while the user has streaming turned off — state is still
 * mutated and correct, the transcript just repaints at part boundaries.
 */
function batchState(fn: () => void, silent = false) {
  stateBatchDepth += 1;
  try {
    fn();
  } finally {
    stateBatchDepth -= 1;
    if (stateBatchDepth === 0 && stateBatchPending) {
      stateBatchPending = false;
      if (!silent) emit();
    }
  }
}

/**
 * useSyncExternalStore requires getSnapshot to return a referentially
 * stable value; derived selectors (e.g. `s.messages[id] ?? []`) would
 * otherwise produce a new reference every call and trigger an infinite
 * re-render loop. We cache the last selected value per hook instance and
 * return it when the new value is shallow-equal.
 */
function isShallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  for (const key of ka) {
    if (!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

export function useStore<T>(select: (s: State) => T): T {
  const cached = useRef<{ value: T } | null>(null);
  const getSnapshot = (): T => {
    const value = select(state);
    if (cached.current && isShallowEqual(cached.current.value, value)) return cached.current.value;
    cached.current = { value };
    return value;
  };
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot,
  );
}

export function getState(): State {
  return state;
}

/**
 * Non-React store subscription: called on every notification (including
 * frame-batched streaming updates). Returns an unsubscribe. The supported
 * imperative seam for extensions (see `src/lib/storeFacade.ts`); components
 * use `useStore`.
 */
export function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const NEW_SESSION_HREF = "/new-session";

export function sessionHref(sessionID: string): string {
  return `/session/${encodeURIComponent(sessionID)}`;
}

/**
 * New-session URL that carries its target workspace. The draft stays
 * client-only, but encoding the workspace means a refresh — or a
 * middle-click "open in new tab" on the New session button — reopens the
 * draft bound to the SAME directory instead of falling back to default.
 */
export function newSessionHref(workspace?: string | null): string {
  if (!workspace) return NEW_SESSION_HREF;
  return `${NEW_SESSION_HREF}?workspace=${encodeURIComponent(workspace)}`;
}

/** Workspace encoded in the current /new-session URL, if any. */
export function newSessionWorkspaceFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  if (window.location.pathname !== NEW_SESSION_HREF) return null;
  const raw = new URLSearchParams(window.location.search).get("workspace");
  return raw && raw.trim() ? raw : null;
}

function sessionIDFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const match = window.location.pathname.match(/^\/session\/([^/]+)\/?$/);
  if (!match) return null;
  const encoded = match[1];
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

function isNewSessionRoute(): boolean {
  return typeof window !== "undefined" && window.location.pathname === NEW_SESSION_HREF;
}

function updateSessionHistory(sessionID: string | null, mode: "push" | "replace") {
  if (typeof window === "undefined") return;
  // The draft session lives at /new-session — it IS the new-session route,
  // carrying its target workspace so a refresh/middle-click remembers it.
  const next =
    sessionID === DRAFT_SESSION_ID
      ? newSessionHref(state.draftWorkspace)
      : sessionID
        ? sessionHref(sessionID)
        : "/";
  if (window.location.pathname + window.location.search === next && !window.location.hash) return;
  window.history[mode === "replace" ? "replaceState" : "pushState"]({}, "", next);
  // history.pushState/replaceState fire no event, so a route change OUT of a
  // non-session surface (/shelf, /ext/{id}) would leave App's pathname listener
  // stale and the old page rendered. Ping it here (mirrors EXT_NAVIGATE_EVENT in
  // App.tsx / Sidebar.tsx); session routes re-render from store state anyway.
  window.dispatchEvent(new Event("webui:navigate"));
}

// ---- refresh helpers ----------------------------------------------------

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshDueAfter = 0;
function debouncedRefreshSessions() {
  refreshDueAfter = nowTick();
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshSessions({ after: refreshDueAfter });
  }, 400);
}

const SESSION_PAGE = 100;

// ---- engine "active" lag guards ------------------------------------------
//
// The engine's GET /session/active map and inbox listings LAG reality by tens
// of seconds (verified against the live service: a finished session stays
// "active", a delivered inbox item stays listed). Trusting the map blindly
// resurrects cleared `running` flags — the stuck "Working…" after a run
// ends — and keeps dead sessions in the ActivityStrip. Two guards:
//
// - `lastRunEnd`: when WE just ended a run (event/interrupt), never let the
//   laggy map re-add the flag for a grace period.
// - `lastLiveSignal`: when the map says INACTIVE and no live event has
//   arrived for a while, clear the flag — the event that would have cleared
//   it was missed (this is the "stuck running until refresh" bug).

const ACTIVE_READD_SUPPRESS_MS = 30_000;
const RUNNING_WATCHDOG_MS = 15_000;
const QUEUED_WATCHDOG_MS = 45_000;

const lastRunEnd = new BoundedMap<string, number>(256, "lastRunEnd", sessionInUse);
const lastLiveSignal = new BoundedMap<string, number>(256, "lastLiveSignal", sessionInUse);

function noteRunEnd(sessionID: string) {
  if (sessionID) lastRunEnd.set(sessionID, Date.now());
}

/** Last time an SSE live event (step/text/tool/execution) hit this session. */
export function lastLiveSignalAt(sessionID: string): number {
  return lastLiveSignal.get(sessionID) ?? 0;
}

function nowTick(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Coalesce an in-flight read: concurrent callers share one request, while a
 * caller that passes `after` (a later event's timestamp) waits for a fetch
 * that starts after that event instead of joining a stale flight.
 */
class CoalescedRead {
  private inflight: { promise: Promise<void>; startedAt: number } | null = null;
  private queued: Promise<void> | null = null;
  private queuedAfter = 0;
  constructor(private readonly run: () => Promise<void>) {}

  /** True while a read (or queued follow-up) is in flight — entry is in use. */
  get busy(): boolean {
    return this.inflight !== null || this.queued !== null;
  }

  call(after = 0): Promise<void> {
    if (this.inflight && this.inflight.startedAt >= after) return this.inflight.promise;
    if (this.inflight) {
      this.queuedAfter = Math.max(this.queuedAfter, after);
      if (!this.queued) {
        const base = this.inflight.promise;
        this.queued = base
          .catch(() => undefined)
          .then(() => {
            const nextAfter = this.queuedAfter;
            this.queued = null;
            this.queuedAfter = 0;
            return this.call(nextAfter);
          });
      }
      return this.queued;
    }
    const startedAt = nowTick();
    const promise = this.run()
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight?.promise === promise) this.inflight = null;
      });
    this.inflight = { promise, startedAt };
    return promise;
  }
}

const refreshSessionsRead = new CoalescedRead(() => doRefreshSessions());

export function refreshSessions(opts?: { after?: number } | void): Promise<void> {
  return refreshSessionsRead.call((opts as { after?: number } | undefined)?.after ?? 0);
}

// ---- multi-machine session lists ----------------------------------------
//
// Each machine's first page is fetched independently (parallel, never one
// blocking another). Per-machine rows are cached so an offline machine keeps
// its last known rows greyed instead of disappearing. Cursors are per machine
// too; Load more advances each machine that still has a next page.

const sessionsByMachine = new Map<string, SessionInfo[]>();
const sessionCursorsByMachine = new Map<string, string | null>();
const activeByMachine = new Map<string, Set<string>>();
let sessionsBootComplete = false;
const sessionFetchSeq = new Map<string, number>();
const machineRefreshInFlight = new Map<string, Promise<void>>();

function sessionTargetFor(key: string): string | null {
  return key === "" ? null : key;
}

function decorateSession(session: SessionInfo, key: string): SessionInfo {
  // Keep the engine/session payload's own `machine` field intact for the local
  // list too (the badge target and extensions receive it as `row.machine`);
  // ownership routing reads the authoritative session→machine map, not this.
  if (key === "") return session;
  return session.machine === key ? session : { ...session, machine: key };
}

function pruneMachineSessionCaches(): boolean {
  const allowed = new Set<string>([""]);
  const snap = getMachinesSnapshot();
  if (snap.self) allowed.add(snap.self.id);
  for (const m of snap.machines) allowed.add(m.id);
  let removed = false;
  for (const key of [...sessionsByMachine.keys()]) {
    if (!allowed.has(key)) {
      sessionsByMachine.delete(key);
      removed = true;
    }
  }
  for (const key of [...sessionCursorsByMachine.keys()]) {
    if (!allowed.has(key)) sessionCursorsByMachine.delete(key);
  }
  for (const key of [...activeByMachine.keys()]) {
    if (!allowed.has(key)) activeByMachine.delete(key);
  }
  return removed;
}

function pickSessionRow(id: string, entries: Array<{ key: string; row: SessionInfo }>): { key: string; row: SessionInfo } {
  const local = entries.find((e) => e.key === "");
  const mark = getMovedMarks()[id];
  if (local && mark?.movedTo) {
    // This machine's copy is marked moved away → prefer the destination copy.
    const destination = entries.find((e) => e.key === mark.movedTo);
    if (destination) return destination;
    const other = entries.find((e) => e.key !== "");
    if (other) return other;
  }
  if (local && mark?.movedFrom) return local;
  if (local && !mark) return local;
  if (!local && mark?.movedTo) {
    const destination = entries.find((e) => e.key === mark.movedTo);
    if (destination) return destination;
  }
  let best = entries[0]!;
  for (const e of entries) {
    if (e.row.time.updated > best.row.time.updated) best = e;
  }
  return best;
}

const SESSION_CACHE_KEY = "webui.machines.sessionCache";

function saveMachineSessionCache(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const rows: Record<string, SessionInfo[]> = {};
    for (const [key, list] of sessionsByMachine) if (key) rows[key] = list;
    const cursors: Record<string, string | null> = {};
    for (const [key, cur] of sessionCursorsByMachine) if (key) cursors[key] = cur;
    localStorage.setItem(SESSION_CACHE_KEY, JSON.stringify({ rows, cursors }));
  } catch {
    /* private mode / quota */
  }
}

function loadMachineSessionCache(): void {
  try {
    if (typeof localStorage === "undefined") return;
    const raw = localStorage.getItem(SESSION_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as {
      rows?: Record<string, SessionInfo[]>;
      cursors?: Record<string, string | null>;
    };
    const allowed = new Set(getMachinesSnapshot().machines.map((m) => m.id));
    for (const [key, list] of Object.entries(parsed.rows ?? {})) {
      if (!allowed.has(key) || !Array.isArray(list)) continue;
      if (!sessionsByMachine.has(key)) sessionsByMachine.set(key, list);
    }
    for (const [key, cur] of Object.entries(parsed.cursors ?? {})) {
      if (!allowed.has(key)) continue;
      if (!sessionCursorsByMachine.has(key)) sessionCursorsByMachine.set(key, cur);
    }
  } catch {
    /* corrupt/unavailable cache */
  }
}

function mergedCursor(): string | null {
  const local = sessionCursorsByMachine.get("");
  if (local) return local;
  for (const cursor of sessionCursorsByMachine.values()) if (cursor) return cursor;
  return null;
}

function applyMergedSessions(): void {
  const grouped = new Map<string, Array<{ key: string; row: SessionInfo }>>();
  for (const [key, rows] of sessionsByMachine) {
    for (const session of rows) {
      const decorated = decorateSession(session, key);
      const list = grouped.get(decorated.id);
      if (list) list.push({ key, row: decorated });
      else grouped.set(decorated.id, [{ key, row: decorated }]);
    }
  }
  const chosen: SessionInfo[] = [];
  const machineEntries: Array<[string, string | null]> = [];
  for (const [id, entries] of grouped) {
    const winner = pickSessionRow(id, entries);
    chosen.push(winner.row);
    machineEntries.push([id, winner.key === "" ? null : winner.key]);
  }
  // A remote helper lives on another engine and cannot carry a foreign
  // parentID there; its metadata names the parent chat. Show it under that
  // parent when the parent is in this merged list (otherwise keep it a root
  // on the helper's own machine).
  for (let i = 0; i < chosen.length; i++) {
    const row = chosen[i]!;
    if (row.parentID) continue;
    const meta = row.metadata as Record<string, unknown> | undefined;
    const ra =
      meta && typeof meta === "object" && !Array.isArray(meta)
        ? (meta.webuiRemoteAgent as Record<string, unknown> | undefined)
        : undefined;
    const parentSessionID =
      ra && typeof ra === "object" && !Array.isArray(ra) && typeof ra.parentSessionID === "string"
        ? ra.parentSessionID
        : "";
    const selfId = getMachinesSnapshot().self?.id ?? "";
    const callerId = ra && typeof ra === "object" && !Array.isArray(ra) && typeof ra.callerId === "string" ? ra.callerId : "";
    // Only a helper started BY THIS MACHINE may be nested under its parent
    // chat; a paired peer cannot forge metadata to reparent a session here.
    if (!selfId || callerId !== selfId) continue;
    if (!parentSessionID || parentSessionID === row.id || !grouped.has(parentSessionID)) continue;
    chosen[i] = { ...row, parentID: parentSessionID };
  }
  const prevCurrentMachine = state.currentSessionID ? machineOfSession(state.currentSessionID) : null;
  setSessionMachineMap(machineEntries);
  const sessions = chosen.sort((a, b) => b.time.updated - a.time.updated);
  const cursor = mergedCursor();
  const sessionsChanged =
    state.sessions.length !== sessions.length ||
    state.sessions.some((s, i) => {
      const n = sessions[i];
      if (!n) return true;
      return (
        n.id !== s.id ||
        n.time.updated !== s.time.updated ||
        n.title !== s.title ||
        n.machine !== s.machine ||
        n.location?.directory !== s.location?.directory ||
        n.parentID !== s.parentID
      );
    });
  const cursorChanged = state.sessionsCursor !== cursor;
  // Never prune tabs against a partial first load: the tab may belong to a
  // remote machine whose session list is still arriving.
  const tabsPruned = sessionsBootComplete
    ? pruneTabSlice(
        state.tabs,
        (id) => sessions.some((x) => x.id === id) || !!state.sessionDetails[id],
      )
    : state.tabs;
  const tabsChanged = tabsPruned !== state.tabs;
  const nextCurrentMachine = state.currentSessionID ? machineOfSession(state.currentSessionID) : null;
  const machineChanged = prevCurrentMachine !== nextCurrentMachine;
  if (!sessionsChanged && !cursorChanged && !tabsChanged && !machineChanged) return;
  if (sessionsChanged || cursorChanged || tabsChanged) {
    setState({
      ...(sessionsChanged ? { sessions } : {}),
      ...(cursorChanged ? { sessionsCursor: cursor } : {}),
      ...(tabsChanged ? { tabs: tabsPruned } : {}),
    });
    if (tabsChanged) saveTabs();
  }
  if (machineChanged) notifyFocusedMachineChanged();
  if (
    machineChanged &&
    state.currentSessionID &&
    !isDraftSession(state.currentSessionID)
  ) {
    // A move (or stale learned mapping) switched the owning machine for the
    // open session: re-read it from that machine instead of showing the old
    // copy's transcript/location.
    const sid = state.currentSessionID;
    seenEventIDs.clear();
    void loadSessionDetail(sid, { after: nowTick(), fresh: true });
    void loadMessages(sid, { after: nowTick() });
    void fetchReplay(sid);
  }
}

function recomputeActiveState(): void {
  const activeKeys = new Set<string>();
  for (const set of activeByMachine.values()) for (const id of set) activeKeys.add(id);
  const now = Date.now();
  const running = { ...state.running };
  const newlyActive: string[] = [];
  for (const id of activeKeys) {
    if (running[id]) continue;
    if (now - (lastRunEnd.get(id) ?? 0) < ACTIVE_READD_SUPPRESS_MS) continue;
    running[id] = true;
    newlyActive.push(id);
  }
  for (const id of newlyActive) if (isWatched(id)) ensureSessionWait(id);
  for (const [sid, on] of Object.entries(running)) {
    if (!on || activeKeys.has(sid)) continue;
    if (now - lastLiveSignalAt(sid) < RUNNING_WATCHDOG_MS) continue;
    delete running[sid];
  }
  const queued = { ...state.queued };
  for (const [sid, on] of Object.entries(queued)) {
    if (!on || activeKeys.has(sid) || running[sid]) continue;
    if (now - lastLiveSignalAt(sid) < QUEUED_WATCHDOG_MS) continue;
    delete queued[sid];
  }
  const activeIDs = [...activeKeys];
  const activeChanged =
    state.activeIDs.length !== activeIDs.length ||
    state.activeIDs.some((id, i) => id !== activeIDs[i]);
  const flagsEqual = (a: Record<string, boolean>, b: Record<string, boolean>) => {
    const ka = Object.keys(a).filter((k) => a[k]);
    const kb = Object.keys(b).filter((k) => b[k]);
    return ka.length === kb.length && ka.every((k) => b[k]);
  };
  const runningChanged = !flagsEqual(state.running, running);
  const queuedChanged = !flagsEqual(state.queued, queued);
  if (!activeChanged && !runningChanged && !queuedChanged) return;
  setState({
    ...(activeChanged ? { activeIDs } : {}),
    ...(runningChanged ? { running } : {}),
    ...(queuedChanged ? { queued } : {}),
  });
}

function withTimeout<T>(promise: Promise<T>, ms = 15_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("machine request timed out"));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function refreshMachineSessions(key: string): Promise<void> {
  const seq = (sessionFetchSeq.get(key) ?? 0) + 1;
  sessionFetchSeq.set(key, seq);
  const prior = sessionsByMachine.get(key) ?? [];
  const limit = Math.max(SESSION_PAGE, prior.length + 1);
  const target = sessionTargetFor(key);
  const [list, active] = await Promise.allSettled([
    withTimeout(api.listSessions({ limit, machine: target })),
    withTimeout(api.activeSessions(target)),
  ]);
  if (sessionFetchSeq.get(key) !== seq) return;
  let gotList = false;
  let gotActive = false;
  if (list.status === "fulfilled") {
    sessionsByMachine.set(
      key,
      (list.value.data ?? []).map((s) => decorateSession(s, key)),
    );
    sessionCursorsByMachine.set(key, list.value.cursor?.next ?? null);
    gotList = true;
  } else {
    console.warn(`refreshSessions(${key || "local"}) list failed:`, list.reason);
  }
  if (active.status === "fulfilled") {
    activeByMachine.set(key, new Set(Object.keys(active.value?.data ?? {})));
    gotActive = true;
  } else {
    console.warn(`refreshSessions(${key || "local"}) active failed:`, active.reason);
  }
  if (gotList) saveMachineSessionCache();
  if (!gotList && !gotActive) return;
  batchState(() => {
    if (gotList) applyMergedSessions();
    if (gotActive) recomputeActiveState();
  });
}

function refreshMachineSessionsGuarded(key: string): Promise<void> {
  const existing = machineRefreshInFlight.get(key);
  if (existing) return existing;
  const p = refreshMachineSessions(key).finally(() => {
    if (machineRefreshInFlight.get(key) === p) machineRefreshInFlight.delete(key);
  });
  machineRefreshInFlight.set(key, p);
  return p;
}

function onlineRemoteMachineIds(): string[] {
  const snap = getMachinesSnapshot();
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const m of snap.machines) {
    if (!m.online) continue;
    if (m.id === snap.self?.id) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    ids.push(m.id);
  }
  return ids;
}

async function doRefreshSessions() {
  try {
    await ensureMachines();
    const pruned = pruneMachineSessionCaches();
    if (pruned) applyMergedSessions();
    // Local list + active are awaited (the old refresh contract); each online
    // machine starts in parallel and applies when it answers, so a slow or
    // unreachable peer never holds up local rows or the next poll.
    await refreshMachineSessionsGuarded("");
    for (const key of onlineRemoteMachineIds()) void refreshMachineSessionsGuarded(key);
  } catch (err) {
    console.warn("refreshSessions failed:", err);
  }
}

export async function loadMoreSessions() {
  await ensureMachines();
  const entries = [...sessionCursorsByMachine.entries()].filter(([, cursor]) => !!cursor);
  if (entries.length === 0) return;
  await Promise.allSettled(
    entries.map(async ([key, cursor]) => {
      const target = sessionTargetFor(key);
      try {
        const res = await api.listSessions({ limit: SESSION_PAGE, cursor: cursor!, machine: target });
        const prev = sessionsByMachine.get(key) ?? [];
        const merged = new Map<string, SessionInfo>();
        for (const s of prev) merged.set(s.id, s);
        for (const s of res.data ?? []) merged.set(s.id, decorateSession(s, key));
        sessionsByMachine.set(key, [...merged.values()]);
        sessionCursorsByMachine.set(key, res.cursor?.next ?? null);
        saveMachineSessionCache();
        applyMergedSessions();
      } catch (err) {
        console.warn(`loadMoreSessions(${key || "local"}) failed:`, err);
      }
    }),
  );
}

// Unpairing removes the machine's cached rows, queues and details promptly.
setUnpairHook((id, affectedSessionIDs) => {
  const dropped = new Set(affectedSessionIDs);
  for (const row of sessionsByMachine.get(id) ?? []) dropped.add(row.id);
  sessionsByMachine.delete(id);
  sessionCursorsByMachine.delete(id);
  activeByMachine.delete(id);
  machineRefreshInFlight.delete(id);
  saveMachineSessionCache();
  if (dropped.size > 0) {
    const details = { ...state.sessionDetails };
    let detailsChanged = false;
    for (const sid of dropped) {
      if (sid in details) {
        delete details[sid];
        detailsChanged = true;
      }
    }
    const permissions = state.permissions.filter((r) => !dropped.has(r.sessionID));
    const questions = state.questions.filter((r) => !dropped.has(r.sessionID));
    const forms = state.forms.filter((r) => !dropped.has(r.sessionID));
    const tabsChanged = state.tabs.open.some((sid) => dropped.has(sid));
    const nextTabs = tabsChanged
      ? pruneTabSlice(
          state.tabs,
          (sid) => !dropped.has(sid),
        )
      : state.tabs;
    setState({
      ...(detailsChanged ? { sessionDetails: details } : {}),
      ...(permissions.length !== state.permissions.length ? { permissions } : {}),
      ...(questions.length !== state.questions.length ? { questions } : {}),
      ...(forms.length !== state.forms.length ? { forms } : {}),
      ...(tabsChanged ? { tabs: nextTabs } : {}),
    });
    if (tabsChanged) saveTabs();
  }
  applyMergedSessions();
  recomputeActiveState();
});

// Machine list changes (pair/join/rename/online) refresh the rows and marks.
let lastMachineSignature = "";
let bootReady = false;
function machineListSignature(): string {
  const snap = getMachinesSnapshot();
  return (
    `${snap.self?.id ?? ""}|${snap.self?.name ?? ""}|` +
    snap.machines
      .map((m) => `${m.id}:${m.online ? 1 : 0}:${m.name}`)
      .sort()
      .join(",")
  );
}
subscribeMachines(() => {
  const snap = getMachinesSnapshot();
  const signature = machineListSignature();
  if (!started || !bootReady) {
    lastMachineSignature = signature;
    return;
  }
  if (signature === lastMachineSignature) return;
  lastMachineSignature = signature;
  const pruned = pruneMachineSessionCaches();
  if (pruned) applyMergedSessions();
  void refreshSessions();
  if (snap.paired) {
    void refreshMoved();
    void refreshMoves();
  }
});
// Moved marks can resolve duplicate ids differently (source vs destination).
subscribeMoved(() => {
  if (sessionsByMachine.size > 0) applyMergedSessions();
});

const refreshQueuesRead = new CoalescedRead(() => doRefreshQueues());
// Approval notifications are event driven: the page only asks the proxy for
// the list after a webui.approval.changed event and stops once the list is empty.
let remoteConfirmationsWanted = false;
let remoteConfirmationsGen = 0;

function mergeQueueRows<T extends { id: string }>(
  current: (T & { seq: number })[],
  listed: T[],
): (T & { seq: number })[] {
  const merged = new Map(stampSeq(current, listed).map((r) => [r.id, r]));
  for (const r of current) if (!merged.has(r.id)) merged.set(r.id, r);
  return [...merged.values()];
}

/** Remote machines' queues are fetched independently and never delay local ones. */
async function refreshRemoteQueues(): Promise<void> {
  const snap = getMachinesSnapshot();
  if (!snap.paired) return;
  await Promise.allSettled(
    onlineRemoteMachineIds().map(async (id) => {
      const [perms, forms] = await Promise.allSettled([
        withTimeout(api.pendingPermissions(id), 5_000),
        withTimeout(api.pendingForms(id), 5_000),
      ]);
      let permsList: PermissionRequest[] | null = null;
      if (perms.status === "fulfilled") {
        permsList = perms.value.data ?? [];
        for (const row of permsList) if (row.sessionID) noteSessionMachine(row.sessionID, id);
      }
      let formsList: FormInfo[] | null = null;
      if (forms.status === "fulfilled") {
        formsList = forms.value.data ?? [];
        for (const row of formsList) if (row.sessionID) noteSessionMachine(row.sessionID, id);
      }
      if (!permsList && !formsList) return;
      setState({
        ...(permsList ? { permissions: mergeQueueRows(state.permissions, permsList) } : {}),
        ...(formsList ? { forms: mergeQueueRows(state.forms, formsList) } : {}),
      });
    }),
  );
}

function refreshQueues(opts: { after?: number } = {}): Promise<void> {
  if (getMachinesSnapshot().paired) void refreshRemoteQueues();
  return refreshQueuesRead.call(opts.after ?? 0);
}

async function doRefreshQueues() {
  // Independent fetches: one failing endpoint must never blank the others
  // (a single rejected Promise.all here used to silently kill ALL queue
  // loads — the "request popup never shows" bug). Every online machine is
  // asked in parallel; only its own listings feed the shared queue.
  const mounted = new Set(
    state.panes.map((p) => p.sessionID).filter((sid): sid is string => !!sid),
  );
  await ensureMachines();
  const targets: Array<{ key: string; machine: string | null }> = [{ key: "", machine: null }];
  const wantConfirmations = remoteConfirmationsWanted || state.confirmations.length > 0;
  const confirmationsGen = remoteConfirmationsGen;
  const [permsByTarget, formsByTarget, confirmationsSettled, ...perSession] = await Promise.allSettled([
    Promise.allSettled(
      targets.map(async (t) => ({
        target: t,
        res: await withTimeout(api.pendingPermissions(t.machine), 10_000),
      })),
    ),
    Promise.allSettled(
      targets.map(async (t) => ({
        target: t,
        res: await withTimeout(api.pendingForms(t.machine), 10_000),
      })),
    ),
    wantConfirmations
      ? withTimeout(api.remoteConfirmations(), 10_000)
      : Promise.resolve({ confirmations: [] as RemoteConfirmationInfo[] }),
    ...[...mounted].map((sid) => withTimeout(api.sessionForms(sid), 10_000)),
  ]);

  function collectMachineListings<T extends { sessionID?: string }>(
    settled: PromiseSettledResult<
      PromiseSettledResult<{ target: { key: string; machine: string | null }; res: { data: T[] } }>[]
    >,
    label: string,
  ): T[] | null {
    if (settled.status !== "fulfilled") {
      console.warn(`refreshQueues ${label} failed:`, settled.reason);
      return null;
    }
    const out: T[] = [];
    let anyOk = false;
    for (const item of settled.value) {
      if (item.status === "fulfilled") {
        anyOk = true;
        for (const row of item.value.res.data ?? []) {
          if (row.sessionID) noteSessionMachine(row.sessionID, item.value.target.machine);
          out.push(row);
        }
      } else {
        console.warn(
          `refreshQueues ${label} failed for one machine:`,
          item.reason instanceof Error ? item.reason.message : String(item.reason),
        );
      }
    }
    return anyOk ? out : null;
  }

  const listedPermissions = collectMachineListings<PermissionRequest>(permsByTarget, "permissions");
  const listedForms = collectMachineListings<FormInfo>(formsByTarget, "forms");

  /**
   * Merge a listing into a queue WITHOUT clobbering concurrent event writes.
   * refreshQueues awaits the network; `form.created` can land mid-flight.
   * Building the next array from a pre-await snapshot and setState-ing it
   * later ERASED those events — a freshly created panel mounted and unmounted
   * within one frame (seen live: show/hide in the same millisecond). So the
   * merge runs at APPLY time against live state, and only two facts cross
   * the async gap: raw listing data + settled ids. No awaits may sit between
   * reading `state` and calling setState inside here.
   */
  function unionById<T extends { id: string }>(current: (T & { seq: number })[], listed: T[]): (T & { seq: number })[] {
    const merged = new Map(stampSeq(current, listed).map((r) => [r.id, r]));
    for (const r of current) if (!merged.has(r.id)) merged.set(r.id, r);
    return [...merged.values()];
  }

  if (listedPermissions !== null) {
    // Removal needs EVIDENCE, not just absence.
    //
    // The union below can only ever ADD (listings lag on both sides), so a
    // permission that is settled without this tab seeing `permission.replied` —
    // another client answered it, an agent replied through the API, a plugin
    // settled it, or this tab was asleep when the event fired — would sit in
    // `state.permissions` FOREVER. That is the "waiting in another session"
    // chip you cannot click away: the request is long gone and the badge is
    // not. So absence is treated as a CLAIM and confirmed against the
    // per-session listing, which is the authoritative scope for that session.
    const listed = listedPermissions;
    const listedIds = new Set(listed.map((r) => r.id));
    const unconfirmed = state.permissions.filter((r) => !listedIds.has(r.id));

    // Record first-seen for the create-race guard (see the settle gate below).
    notePermissionSeen([...state.permissions.map((r) => r.id), ...listedIds]);

    // One fetch per session that still has an unconfirmed request, not one per
    // request. `state.permissions` is usually 0-3 entries.
    const sessions = [...new Set(unconfirmed.map((r) => r.sessionID))];
    const verified = await Promise.all(
      sessions.map(async (sid) => {
        try {
          const res = await api.sessionPermissions(sid);
          return new Set(res.data.map((r) => r.id));
        } catch (err) {
          // Cannot verify -> keep believing it is pending. A chip that lags is
          // recoverable; a chip that hides a blocked agent is not.
          console.warn("refreshQueues session permissions failed:", err);
          return null;
        }
      }),
    );
    const now = Date.now();
    const settled = new Set<string>();
    for (const r of unconfirmed) {
      const ids = verified[sessions.indexOf(r.sessionID)];
      if (ids === null || ids === undefined) continue;
      // Absence from BOTH listings is only evidence once the request has had
      // time to show up in them — the same newborn grace the form path uses. A
      // brand-new permission can lag; dropping it then (and tombstoning it for
      // NEWBORN_GRACE_MS) would hide a blocked agent, the exact failure this
      // evidence path exists to prevent.
      const first = permissionFirstSeen.get(r.id) ?? now;
      if (!ids.has(r.id) && now - first > NEWBORN_GRACE_MS) settled.add(r.id);
    }

    for (const id of settled) {
      settledRecently.set(id, now);
      permissionFirstSeen.delete(id);
    }
    if (settledRecently.size > 500) {
      for (const [id, at] of settledRecently) if (now - at > NEWBORN_GRACE_MS) settledRecently.delete(id);
    }

    const fresh = listed.filter((r) => {
      const at = settledRecently.get(r.id);
      return at === undefined || now - at > NEWBORN_GRACE_MS;
    });
    // R12 auto-accept: a listed-but-untracked permission is one we answered with
    // `always` and never surfaced; the listing lags that reply, so do NOT
    // re-add it as a chip. Already-tracked rows still reconcile as usual.
    const admittable = autoAcceptPermissions()
      ? fresh.filter((r) => state.permissions.some((p) => p.id === r.id) || machineOfSession(r.sessionID) !== null)
      : fresh;
    log("queue", `refresh perms tracked=${state.permissions.length} listed=${listed.length} settled=${settled.size}`);
    setState({
      permissions: unionById(state.permissions, admittable).filter((r) => !settled.has(r.id)),
    });
  } else console.warn("refreshQueues permissions failed");

  if (listedForms !== null) {
    // The GLOBAL form listing is an unreliable hint for question-kind forms:
    // it can omit a pending one indefinitely under load (measured: absent for
    // 45s straight while the panel was on screen). Per-session listings are
    // fresh — so every MOUNTED session is also polled directly and the views
    // are unioned by id. Global still covers unmounted sessions' chips.
    const byId = new Map<string, FormInfo>();
    const push = (f: FormInfo) => {
      if (!byId.has(f.id)) byId.set(f.id, f);
    };
    listedForms.forEach(push);
    for (const r of perSession) {
      if (r.status === "fulfilled") r.value.data.forEach(push);
      else console.warn("refreshQueues session forms failed:", r.reason);
    }
    const listed = [...byId.values()];

    // The listing(s) are only hints — /state is authoritative per form. Settle
    // verdicts cross the await gap as an id set and are applied synchronously
    // below (no awaits between reading state and setState).
    const current = state.forms;
    noteFormSeen([...current.map((f) => f.id), ...listed.map((f) => f.id)]);
    // §8.3: /state-check ONLY forms we already track (the displayed set).
    // Checking current ∪ listed re-verified every form the listing returns
    // every sweep — an N+1 that also fed itself: a laggy listing keeps
    // returning an ANSWERED form for tens of seconds, the union re-added it
    // after the check removed it, and the loop never converged. Newly listed
    // forms skip this sweep's check (they enter state.forms and are checked
    // next sweep; NEWBORN_GRACE_MS already tolerates their create-race 404).
    const checkIds = new Set(current.map((f) => f.id));
    const settled = new Set<string>();
    await Promise.all(
      [...checkIds].map(async (id) => {
        const f =
          state.forms.find((x) => x.id === id) ?? byId.get(id);
        if (!f) return;
        try {
          const st = await api.formState(f.sessionID, id);
          // Affirmative answered/cancelled → gone, regardless of age.
          if ((st.data?.status ?? "pending") !== "pending") settled.add(id);
        } catch (err) {
          // 404 usually means resolved-and-reaped server-side — but right
          // after creation it can also be the engine's commit lag. Only trust
          // it once the request has been around a while. Read the status off
          // the error: an engine JSON 404's `message` does NOT contain "404"
          // ("Form not found: …"), so a message sniff silently missed those.
          const status = (err as { status?: number } | null)?.status;
          const gone = status === 404 || (err instanceof Error && err.message.includes("404"));
          const first = formFirstSeen.get(id) ?? Date.now();
          if (gone && Date.now() - first > NEWBORN_GRACE_MS) settled.add(id);
        }
      }),
    );
    // Tombstone what we just settled so the laggy listing can't resurrect it
    // (and re-trigger checks) until the listing itself catches up.
    const now = Date.now();
    for (const id of settled) settledRecently.set(id, now);
    if (settledRecently.size > 500) {
      for (const [id, at] of settledRecently) if (now - at > NEWBORN_GRACE_MS) settledRecently.delete(id);
    }
    const stillListed = listed.filter((f) => {
      const at = settledRecently.get(f.id);
      return at === undefined || Date.now() - at > NEWBORN_GRACE_MS;
    });
    log("queue", `refresh forms=${current.length} listed=${listed.length} settled=${settled.size}`);
    setState({
      forms: unionById(state.forms, stillListed).filter((f) => !settled.has(f.id)),
    });
  } else console.warn("refreshQueues forms failed");
  if (confirmationsSettled.status === "fulfilled") {
    const listed = confirmationsSettled.value.confirmations ?? [];
    if (wantConfirmations && confirmationsGen === remoteConfirmationsGen) remoteConfirmationsWanted = listed.length > 0;
    if (listed.length > 0 || state.confirmations.length > 0) {
      setState({ confirmations: stampSeq(state.confirmations, listed) });
    }
  }
  // NOTE: questions are NOT fetched here — this engine version exposes no
  // question REST routes; they arrive as `form.created` events whose
  // metadata.kind is "question" (projected in pendingRequests() below), and
  // native `question.asked` events feed state.questions directly.
}

interface InflightRead {
  promise: Promise<void>;
  startedAt: number;
}

const messageLoads = new Map<string, InflightRead>();

/**
 * One in-flight history load per session: simultaneous callers (boot's
 * selectSession + Conversation mount + prefetch) share it. A caller whose
 * `after` tick is newer than the flight's start (an event, a send, a resume)
 * starts a fresh load instead of joining stale data — the existing sequence
 * guard discards the older response.
 */
export function loadMessages(sessionID: string, opts: { after?: number } = {}): Promise<void> {
  if (isDraftSession(sessionID)) return Promise.resolve(); // nothing exists server-side yet
  const existing = messageLoads.get(sessionID);
  if (existing && existing.startedAt >= (opts.after ?? 0)) return existing.promise;
  const entry: InflightRead = { promise: Promise.resolve(), startedAt: nowTick() };
  // Register in-flight before the async load runs its synchronous prefix so
  // protected BoundedMaps see this session as in use from its first write.
  messageLoads.set(sessionID, entry);
  const promise = runLoadMessages(sessionID).finally(() => {
    if (messageLoads.get(sessionID) === entry) messageLoads.delete(sessionID);
  });
  entry.promise = promise;
  return promise;
}

function markBackfillPending(sessionID: string, request: number | null): void {
  const current = state.backfillPending[sessionID];
  if (request === null) {
    if (current === undefined) return;
    const next = { ...state.backfillPending };
    delete next[sessionID];
    setState({ backfillPending: next });
    return;
  }
  if (current === request) return;
  setState({ backfillPending: { ...state.backfillPending, [sessionID]: request } });
}

function clearBackfillPending(sessionID: string, request: number): void {
  if (state.backfillPending[sessionID] !== request) return;
  const next = { ...state.backfillPending };
  delete next[sessionID];
  setState({ backfillPending: next });
}

async function runLoadMessages(sessionID: string) {
  const request = beginLoadRequest(sessionID);
  const prior = state.messageLoad[sessionID];
  const loadedBefore = prior?.loaded === true;
  if (!loadedBefore && prior?.status !== "loading") {
    setState({ messageLoad: { ...state.messageLoad, [sessionID]: { status: "loading", loaded: false } } });
  }
  // Fetch up to 200 per page and follow cursor to get full history (up to ~500)
  // so the rail / search see all user messages. Page 1 is the NEWEST page:
  // publish it (and leave the loading gate) as soon as it lands, then backfill
  // older pages into the transcript without replacing what is already shown.
  let published = loadedBefore;
  let cursor: string | null | undefined = undefined;
  let pages = 0;
  let total = 0;
  // message.appended is emitted once per added message after the load
  // settles, in chronological order — the same total/order master produced
  // when it applied the full history in one batch (progressive pages still
  // merge into state immediately for the UI).
  const addedThisLoad: MessageInfo[] = [];
  const onAdded = (m: MessageInfo) => {
    addedThisLoad.push(m);
  };
  try {
    try {
      const first: { data: MessageInfo[]; cursor?: { next?: string | null; previous?: string | null } } =
        await api.messages(sessionID, 200);
      if (!loadIsCurrent(sessionID, request)) return;
      const firstChunk = first.data as MessageInfo[];
      pages = 1;
      total += firstChunk.length;
      cursor = first.cursor?.next;
      log("load", `messages ${sessionID}: newest page ${firstChunk.length}`);
      // api.messages returns desc order; reverse the page to ascending. If a
      // poll (a newer, smaller 50-message read) raced us, don't overwrite its
      // fresher rows — add only what the transcript is missing.
      if (messageRequests.get(sessionID) === request) {
        applyFetchedMessages(sessionID, [...firstChunk].reverse(), { onAdded, fullHistory: true });
      } else {
        applyBackfilledMessages(sessionID, [...firstChunk].reverse(), { onAdded });
        retireRestoredLiveOrphans(sessionID, firstChunk as MessageInfo[]);
      }
      if (!loadIsCurrent(sessionID, request)) return;
      published = true;
      setState({
        messageLoad: { ...state.messageLoad, [sessionID]: { status: "ready", loaded: true } },
      });
      if (cursor && pages < 5 && firstChunk.length === 200) {
        markBackfillPending(sessionID, request);
        try {
          while (cursor && pages < 5 && firstChunk.length === 200) {
            const res: { data: MessageInfo[]; cursor?: { next?: string | null; previous?: string | null } } =
              await api.messagesWithCursor(sessionID, 200, cursor);
            if (!loadIsCurrent(sessionID, request)) return;
            const chunk = res.data as MessageInfo[];
            pages++;
            if (chunk.length === 0) break;
            total += chunk.length;
            cursor = res.cursor?.next;
            // Older pages only ever fill in missing rows; never overwrite newer state.
            applyBackfilledMessages(sessionID, [...chunk].reverse(), { onAdded });
            if (!loadIsCurrent(sessionID, request)) return;
            if (chunk.length < 200) break;
          }
        } finally {
          clearBackfillPending(sessionID, request);
        }
      }
    } catch (err) {
      if (!loadIsCurrent(sessionID, request)) return;
      if (!published) {
        console.warn("loadMessages failed:", err);
        setState({
          messageLoad: {
            ...state.messageLoad,
            [sessionID]: { status: "error", loaded: false, error: err instanceof Error ? err.message : String(err) },
          },
        });
      } else {
        console.warn("loadMessages refresh failed:", err);
      }
      return;
    }
    if (!loadIsCurrent(sessionID, request)) return;
    log("load", `messages ${sessionID}: ${total} (${pages} pages)`);
  } finally {
    if (addedThisLoad.length > 0) {
      addedThisLoad.sort(compareMessageTime);
      for (const m of addedThisLoad) publishMessageAppended(sessionID, m);
    }
  }
}

/** Retry a failed initial message load (shown by Conversation's error state). */
export function retryMessages(sessionID: string): void {
  if (isDraftSession(sessionID)) return;
  setState({ messageLoad: { ...state.messageLoad, [sessionID]: { status: "loading", loaded: false } } });
  void loadMessages(sessionID, { after: nowTick() });
}

// ---- live message helpers ----------------------------------------------

const messageRequests = new BoundedMap<string, number>(256, "messageRequests", (sid) => sessionInUse(sid) || messageLoads.has(sid));
const loadRequests = new BoundedMap<string, number>(256, "loadRequests", (sid) => sessionInUse(sid) || messageLoads.has(sid));

function beginMessageRequest(sessionID: string): number {
  const request = (messageRequests.get(sessionID) ?? 0) + 1;
  messageRequests.set(sessionID, request);
  return request;
}

/**
 * Full-history loads have their own latest-wins sequence. A poll still bumps
 * the shared `messageRequests` sequence (it is a newer read of the newest
 * rows), but it must not cancel a full load's backfill of older pages —
 * only a newer loadMessages does that.
 */
function beginLoadRequest(sessionID: string): number {
  const request = beginMessageRequest(sessionID);
  loadRequests.set(sessionID, request);
  return request;
}

function loadIsCurrent(sessionID: string, request: number): boolean {
  return loadRequests.get(sessionID) === request;
}

function isUnfinishedAssistant(message: MessageInfo | undefined): boolean {
  return message?.type === "assistant" && message.time.completed === undefined;
}

function publishMessageAppended(sessionID: string, m: MessageInfo) {
  publishEvent("message.appended", {
    sessionID,
    payload: { sessionID, messageID: m.id, type: m.type },
  });
}

function compareMessageTime(a: MessageInfo, b: MessageInfo): number {
  return a.time.created - b.time.created || a.id.localeCompare(b.id);
}

// ---- per-pane live scoping ----------------------------------------------
//
// Live projections are PER SESSION: every session mounted in a pane (main
// plus splits) streams simultaneously and renders ONLY its own entries.
// Helpers below filter `state.live` by LiveAssistant.sessionID; events for
// unmounted sessions are ignored outright (bounded memory).

/** Is this session mounted in ANY pane (main included)? */
function isPaneSession(sid: string): boolean {
  return state.panes.some((p) => p.sessionID === sid);
}

/** This session's live projection entries. */
function liveForSession(sessionID: string): LiveAssistant[] {
  return state.live.filter((a) => a.sessionID === sessionID);
}

/**
 * A session this tab actually DISPLAYS (mounted in a pane, or the globally
 * focused one). Everything expensive — localStorage persistence, transcript
 * polling, the `session.wait` long-poll — is scoped to watched sessions so a
 * tab only pays for what it shows.
 */
function isWatched(sid: string): boolean {
  if (!sid) return false;
  return isPaneSession(sid) || sid === state.currentSessionID;
}

/**
 * Sessions whose lazy-map entries are live state: mounted in a pane/focused,
 * running/queued/engine-active, projecting live content, holding pending
 * sends, or with an in-flight request. Bounded maps must never evict these.
 */
function sessionInUse(sid: string): boolean {
  if (!sid) return false;
  if (sid === state.currentSessionID || isPaneSession(sid)) return true;
  if (state.running[sid] || state.queued[sid] || state.activeIDs.includes(sid)) return true;
  if (liveForSession(sid).length > 0) return true;
  if ((state.pending[sid]?.length ?? 0) > 0) return true;
  return false;
}

/** Unique session ids this tab currently shows (panes + focused session). */
function watchedSessionIDs(): string[] {
  const ids = new Set<string>();
  for (const p of state.panes) if (p.sessionID) ids.add(p.sessionID);
  if (state.currentSessionID) ids.add(state.currentSessionID);
  return [...ids];
}

/**
 * Whether to track live-stream events for this session.
 *
 * Scoped to what this tab shows (pane membership / current session) plus
 * sessions this tab has ALREADY projected and that are still in flight — those
 * keep their in-memory projection so navigating back renders exactly what was
 * streamed, with no replay gap. Sessions RUNNING ELSEWHERE (another tab,
 * engine-side) are deliberately NOT tracked: the engine's global active map
 * puts every running session into `state.running`, and keying live tracking off
 * it made every tab reduce, persist and reconcile every other session's token
 * stream. For a session this tab never mounted, the proxy recorder + `fetchReplay`
 * on adopt rebuild the in-flight projection (the same path a mid-run page load
 * already uses).
 *
 * Pane membership alone is not enough on initial load: state.panes[0] is
 * {id:"main",sessionID:null} until selectSession's sync setState runs, and SSE
 * may connect in the same microtask window — so currentSessionID counts too.
 */
function shouldTrackLive(sid: string): boolean {
  if (!sid) return false;
  if (isPaneSession(sid)) return true;
  if (sid === state.currentSessionID) return true;
  if (liveForSession(sid).length > 0) return true;
  return false;
}

/**
 * Drop live entries whose session is not in the GIVEN pane layout. Callers
 * rebind panes in the same setState that prunes — compute against the NEXT
 * layout, never the current one, or the outgoing main session's stream
 * would survive as a ghost.
 */
function pruneLiveForPanes(panes: SplitPane[]): LiveAssistant[] {
  const mounted = new Set(panes.map((p) => p.sessionID));
  return state.live.filter(
    (a) => mounted.has(a.sessionID) || !!state.running[a.sessionID] || !!state.queued[a.sessionID] || state.activeIDs.includes(a.sessionID),
  );
}

// ---- live persistence across reloads ------------------------------------
//
// History's assistant.text stays "" for the entire stream (verified: 0 until
// execution.succeeded), so a hard refresh mid-stream loses the first half.
// SSE is volatile with no replay. The only fix is client-side persistence:
// every live mutation snapshots the session's projection to localStorage, and
// a reload restores it (with per-part delta provenance) before history
// seeding. Subsequent deltas append exactly — duplicate event ids are
// skipped, never guessed from text overlap.

const LIVE_STORAGE_PREFIX = "webui.live.";
/** Recent delta event ids retained per lane (covers the proxy recorder ring). */
const STREAM_SEEN_MAX = 600;

function liveStorageKey(sessionID: string): string {
  return `${LIVE_STORAGE_PREFIX}${sessionID}`;
}

const STREAM_PENDING_MAX = 256;

function cloneLane(lane: LiveStreamLane): LiveStreamLane {
  return {
    ...lane,
    seen: [...lane.seen],
    ...(lane.pending ? { pending: lane.pending.map((p) => ({ ...p })) } : {}),
  };
}

/** A part seeded from a stored snapshot (history/localStorage/old format). */
function laneFromSnapshot(_text: string, ended = false): LiveStreamLane {
  return { seen: [], ...(ended ? { ended: true } : {}) };
}

function markLaneSeen(lane: LiveStreamLane, eventId: string | undefined): void {
  if (!eventId || lane.seen.includes(eventId)) return;
  lane.seen.push(eventId);
  if (lane.seen.length > STREAM_SEEN_MAX) lane.seen.splice(0, lane.seen.length - STREAM_SEEN_MAX);
}

function queuePendingDelta(lane: LiveStreamLane, offset: number, delta: string, eventId: string): void {
  lane.pending ??= [];
  if (eventId && lane.pending.some((p) => p.id === eventId)) return;
  lane.pending.push({ offset, delta, id: eventId });
  lane.pending.sort((a, b) => a.offset - b.offset || a.id.localeCompare(b.id));
  if (lane.pending.length > STREAM_PENDING_MAX) {
    lane.pending = lane.pending.slice(-STREAM_PENDING_MAX);
  }
}

// ---- stored-snapshot scheduler ------------------------------------------
//
// A missing position (offset gap) or an unanchored part (safe mode) is
// repaired from the engine's stored message snapshot. One request in flight
// per session; the next may start only after the previous finished and its
// backoff elapsed. Backoff starts at 500 ms for offset gaps / 1 s for safe
// mode, grows to 5 s while a refresh does not improve the live text, and is
// never reset by new deltas. Only the newest page is fetched (the current
// assistant message lives at the tail), never a full history walk.

type LiveSnapshotNeed = "gap" | "safe";

interface SnapshotFocus {
  assistantID: string;
  key: string;
  textLen: number;
  pendingIds: string[];
}

interface LiveSnapshotState {
  inFlight: boolean;
  controller: AbortController | null;
  timer: ReturnType<typeof setTimeout> | null;
  delayMs: number;
  noImprove: number;
  nextDueAt: number;
  stopped: boolean;
}

const liveSnapshotStates = new Map<string, LiveSnapshotState>();
const LIVE_SNAPSHOT_GAP_MS = 500;
const LIVE_SNAPSHOT_SAFE_MS = 1000;
const LIVE_SNAPSHOT_MAX_MS = 5000;
const LIVE_SNAPSHOT_TIMEOUT_MS = 10_000;

function sessionSnapshotRunning(sessionID: string): boolean {
  return !!state.running[sessionID] || !!state.queued[sessionID] || state.activeIDs.includes(sessionID);
}

function laneTextFor(assistant: LiveAssistant, key: string): string {
  if (key.startsWith("tool:")) return assistant.tools.get(key.slice("tool:".length))?.inputText ?? "";
  const sep = key.indexOf(":");
  if (sep < 0) return "";
  const kind = key.slice(0, sep) as "text" | "reasoning";
  const ordinal = Number(key.slice(sep + 1));
  const part = assistant.content.find((p) => p.type === kind && p.ordinal === ordinal);
  return part && part.type === kind ? part.text : "";
}

function sessionSnapshotNeeds(sessionID: string): { gap: boolean; safe: boolean } {
  let gap = false;
  let safe = false;
  for (const assistant of state.live) {
    if (assistant.sessionID !== sessionID) continue;
    for (const lane of Object.values(assistant.streams ?? {})) {
      if (lane.ended) continue;
      if (lane.pending && lane.pending.length > 0) gap = true;
      if (lane.safe) safe = true;
    }
  }
  return { gap, safe };
}

function snapshotFocus(sessionID: string): SnapshotFocus[] {
  const out: SnapshotFocus[] = [];
  for (const assistant of state.live) {
    if (assistant.sessionID !== sessionID) continue;
    for (const [key, lane] of Object.entries(assistant.streams ?? {})) {
      if (lane.ended) continue;
      if (!(lane.pending && lane.pending.length > 0) && !lane.safe) continue;
      out.push({
        assistantID: assistant.id,
        key,
        textLen: laneTextFor(assistant, key).length,
        pendingIds: (lane.pending ?? []).map((p) => p.id),
      });
    }
  }
  return out;
}

function snapshotImproved(focus: SnapshotFocus[]): boolean {
  for (const before of focus) {
    const assistant = state.live.find((a) => a.id === before.assistantID);
    if (!assistant) continue;
    const lane = assistant.streams?.[before.key];
    if (!lane) continue;
    if (laneTextFor(assistant, before.key).length !== before.textLen) return true;
    if (before.pendingIds.length > 0) {
      const nowPending = new Set((lane.pending ?? []).map((p) => p.id));
      if (before.pendingIds.some((id) => !nowPending.has(id))) return true;
    }
  }
  return false;
}

function clearLiveSnapshotState(sessionID: string, expected?: LiveSnapshotState): void {
  const st = liveSnapshotStates.get(sessionID);
  if (!st || (expected && st !== expected)) return;
  if (st.timer) clearTimeout(st.timer);
  st.timer = null;
  if (st.controller) {
    try {
      st.controller.abort();
    } catch {
      /* ignore */
    }
    st.controller = null;
  }
  liveSnapshotStates.delete(sessionID);
}

async function fetchNewestStoredSnapshot(sessionID: string, signal?: AbortSignal): Promise<void> {
  try {
    // Newest page only: the live assistant message is the newest row.
    const res = await api.messages(sessionID, 200, undefined, signal);
    const page = [...(res.data as MessageInfo[])].reverse();
    applyFetchedMessages(sessionID, page);
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
    if (name !== "AbortError") console.warn("live snapshot refresh failed:", err);
  }
}

function pumpLiveSnapshot(sessionID: string): void {
  const needs = sessionSnapshotNeeds(sessionID);
  if (!needs.gap && !needs.safe) {
    clearLiveSnapshotState(sessionID);
    return;
  }
  let st = liveSnapshotStates.get(sessionID);
  if (!st) {
    st = {
      inFlight: false,
      controller: null,
      timer: null,
      delayMs: 0,
      noImprove: 0,
      nextDueAt: 0,
      stopped: false,
    };
    liveSnapshotStates.set(sessionID, st);
  }
  if (st.stopped) {
    if (!sessionSnapshotRunning(sessionID)) return;
    st.stopped = false;
  }
  const baseMs = needs.gap ? LIVE_SNAPSHOT_GAP_MS : LIVE_SNAPSHOT_SAFE_MS;
  if (st.delayMs <= 0) st.delayMs = baseMs;
  if (st.inFlight || st.timer) return;
  const now = Date.now();
  const due = st.nextDueAt === 0 ? now : st.nextDueAt;
  const wait = Math.max(0, due - now);
  if (wait > 0) {
    const state = st;
    state.timer = setTimeout(() => {
      state.timer = null;
      pumpLiveSnapshot(sessionID);
    }, wait);
    return;
  }
  const state = st;
  state.inFlight = true;
  const controller = new AbortController();
  state.controller = controller;
  const focus = snapshotFocus(sessionID);
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error("live snapshot timeout"));
    }, LIVE_SNAPSHOT_TIMEOUT_MS);
  });
  void Promise.race([fetchNewestStoredSnapshot(sessionID, controller.signal), timeout])
    .catch(() => undefined)
    .finally(() => {
      if (timeoutId) clearTimeout(timeoutId);
      if (state.controller === controller) state.controller = null;
      state.inFlight = false;
      // Session was cleared/aborted (ended, deleted, retired) while in flight.
      if (liveSnapshotStates.get(sessionID) !== state) return;
      const after = sessionSnapshotNeeds(sessionID);
      const remaining = after.gap || after.safe;
      const baseAfter = after.gap ? LIVE_SNAPSHOT_GAP_MS : LIVE_SNAPSHOT_SAFE_MS;
      const improved = remaining ? snapshotImproved(focus) : false;
      if (improved) {
        state.noImprove = 0;
        state.delayMs = baseAfter;
      } else if (remaining) {
        state.noImprove += 1;
        state.delayMs =
          state.noImprove <= 1
            ? baseAfter
            : Math.min(baseAfter * 2 ** Math.min(state.noImprove - 1, 6), LIVE_SNAPSHOT_MAX_MS);
      }
      // Safe mode without .ended: once the run is over and two snapshots
      // brought nothing new, stop refreshing this stalled lane.
      const stalledSafe =
        remaining &&
        !after.gap &&
        after.safe &&
        !sessionSnapshotRunning(sessionID) &&
        state.noImprove >= 2;
      if (stalledSafe) {
        state.stopped = true;
        state.nextDueAt = 0;
        state.timer = null;
        return;
      }
      state.nextDueAt = Date.now() + state.delayMs;
      if (remaining) pumpLiveSnapshot(sessionID);
      else clearLiveSnapshotState(sessionID, state);
    });
}

/** Ask for a stored-snapshot refresh (single flight, throttled, backoff). */
function requestLiveSnapshot(sessionID: string, need: LiveSnapshotNeed = "gap"): void {
  if (!sessionID || isDraftSession(sessionID)) return;
  // The need itself comes from the live lanes (pending gap or safe mode);
  // `need` only hints which base interval applies when no state exists yet.
  const existing = liveSnapshotStates.get(sessionID);
  if (existing) {
    // New deltas only mark that a refresh is still needed; they never reset
    // the in-flight guard, the next-due time or the backoff growth.
    pumpLiveSnapshot(sessionID);
    return;
  }
  liveSnapshotStates.set(sessionID, {
    inFlight: false,
    controller: null,
    timer: null,
    delayMs: need === "gap" ? LIVE_SNAPSHOT_GAP_MS : LIVE_SNAPSHOT_SAFE_MS,
    noImprove: 0,
    nextDueAt: 0,
    stopped: false,
  });
  pumpLiveSnapshot(sessionID);
}

/** Drain queued offset-known deltas against authoritative text. */
function drainPendingDeltas(
  text: string,
  lane: LiveStreamLane,
): { text: string; lane: LiveStreamLane; needSnapshot: boolean } {
  if (!lane.pending?.length) {
    delete lane.pending;
    return { text, lane, needSnapshot: false };
  }
  let next = text;
  let needSnapshot = false;
  const remaining: PendingStreamDelta[] = [];
  for (const p of lane.pending) {
    if (!p.id || !lane.seen.includes(p.id)) {
      if (p.delta.length === 0) {
        markLaneSeen(lane, p.id);
        continue;
      }
      const start = p.offset;
      const end = start + p.delta.length;
      const len = next.length;
      if (end <= len) {
        if (next.slice(start, end) === p.delta) {
          markLaneSeen(lane, p.id);
        } else {
          // The snapshot disagrees at this offset; discard the event and
          // ask for another stored snapshot rather than concatenating.
          markLaneSeen(lane, p.id);
          needSnapshot = true;
        }
      } else if (start <= len) {
        const overlap = len - start;
        if (overlap > 0 && next.slice(start) !== p.delta.slice(0, overlap)) {
          markLaneSeen(lane, p.id);
          needSnapshot = true;
        } else {
          next += p.delta.slice(overlap);
          markLaneSeen(lane, p.id);
        }
      } else {
        remaining.push(p);
      }
    }
  }
  if (remaining.length > 0) lane.pending = remaining;
  else delete lane.pending;
  if (remaining.some((p) => p.offset > next.length)) needSnapshot = true;
  return { text: next, lane, needSnapshot };
}

/**
 * Apply one delta to a part's text using exact provenance.
 *
 * Only a delta carrying a finite `streamOffset` may change the text: the
 * position is compared by character offset and bytes, contained replays are
 * skipped, straddling overlap appends only the new suffix, gaps queue as
 * pending until a stored snapshot fills them. A delta WITHOUT `streamOffset`
 * has no provable position (old proxy, or recorder missed the part start):
 * it is never appended; the lane enters safe mode and waits for stored
 * snapshots plus the authoritative `.ended` text. No content matching and
 * no cursor guessing exist.
 */
function applyLaneDeltaToText(
  text: string,
  baseLane: LiveStreamLane,
  delta: string,
  eventId: string | undefined,
  streamOffset: number | undefined,
): { text: string; lane: LiveStreamLane; needSnapshot: LiveSnapshotNeed | null } {
  const lane = cloneLane(baseLane);
  const id = eventId ?? "";
  if (lane.ended) {
    markLaneSeen(lane, id);
    return { text, lane, needSnapshot: null };
  }
  if (id && lane.seen.includes(id)) return { text, lane, needSnapshot: null };
  if (!delta) {
    markLaneSeen(lane, id);
    return { text, lane, needSnapshot: null };
  }
  if (typeof streamOffset === "number" && Number.isFinite(streamOffset)) {
    const start = Math.max(0, Math.floor(streamOffset));
    const end = start + delta.length;
    const len = text.length;
    if (end <= len) {
      if (text.slice(start, end) === delta) {
        markLaneSeen(lane, id);
        return { text, lane, needSnapshot: null };
      }
      markLaneSeen(lane, id);
      return { text, lane, needSnapshot: "gap" };
    }
    if (start > len) {
      queuePendingDelta(lane, start, delta, id);
      return { text, lane, needSnapshot: "gap" };
    }
    const overlap = len - start;
    if (overlap > 0 && text.slice(start) !== delta.slice(0, overlap)) {
      markLaneSeen(lane, id);
      return { text, lane, needSnapshot: "gap" };
    }
    const next = text + delta.slice(overlap);
    markLaneSeen(lane, id);
    const drained = drainPendingDeltas(next, lane);
    return { text: drained.text, lane: drained.lane, needSnapshot: drained.needSnapshot ? "gap" : null };
  }
  // No exact position: safe mode. Never append/guess; stored snapshots will
  // advance the part and `.ended` supplies the authoritative full text.
  lane.safe = true;
  markLaneSeen(lane, id);
  return { text, lane, needSnapshot: "safe" };
}

function persistLiveForSession(sessionID: string) {
  if (!sessionID || isDraftSession(sessionID)) return;
  // Reload snapshots exist only for sessions this tab is showing. Persisting a
  // background projection serialized the whole in-flight message to
  // localStorage (synchronous, every 500ms) for every session streaming
  // anywhere — the cross-session write storm this scoping removes.
  if (!isWatched(sessionID)) return;
  try {
    if (typeof localStorage === "undefined") return;
    const entries = liveForSession(sessionID);
    if (entries.length === 0) {
      localStorage.removeItem(liveStorageKey(sessionID));
      return;
    }
    const serialized = entries.map((a) => ({
      id: a.id,
      sessionID: a.sessionID,
      agent: a.agent,
      model: a.model,
      started: a.started,
      startedWall: a.startedWall,
      completed: a.completed,
      finish: a.finish,
      cost: a.cost,
      error: a.error,
      content: a.content.map((p) =>
        p.type === "tool"
          ? {
              type: "tool" as const,
              tool: {
                id: p.tool.id,
                name: p.tool.name,
                inputText: p.tool.inputText,
                input: p.tool.input,
                status: p.tool.status,
                content: p.tool.content,
                metadata: p.tool.metadata,
                error: p.tool.error,
                executed: p.tool.executed,
                created: p.tool.created,
                ran: p.tool.ran,
                completed: p.tool.completed,
              },
            }
          : { type: p.type as "text" | "reasoning", ordinal: p.ordinal, text: p.text },
      ),
      streams: Object.fromEntries(
        Object.entries(a.streams ?? {})
          .filter(([key]) => a.content.some((p) => livePartKey(p) === key))
          .map(([key, lane]) => {
            const persistedLane = cloneLane(lane);
            delete persistedLane.pending;
            return [key, persistedLane];
          }),
      ),
    }));
    localStorage.setItem(liveStorageKey(sessionID), JSON.stringify(serialized));
  } catch {
    /* private mode / quota */
  }
}

function clearPersistedLive(sessionID: string) {
  cancelScheduledPersist(sessionID);
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(liveStorageKey(sessionID));
  } catch {
    /* ignore */
  }
}

/**
 * Coalesce reload-restore snapshots. `persistLiveForSession` serializes the
 * whole in-flight message and writes localStorage; doing that on every 16ms
 * delta batch (ensureLiveAssistant + patchLiveAssistant both call it) is
 * main-thread jank on slow devices. Writes now trail by PERSIST_THROTTLE_MS —
 * the in-memory state is always current, only the reload snapshot lags a
 * little, and the proxy event replay covers any gap after a reload.
 */
const PERSIST_THROTTLE_MS = 500;
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelScheduledPersist(sessionID: string) {
  const timer = persistTimers.get(sessionID);
  if (timer) {
    clearTimeout(timer);
    persistTimers.delete(sessionID);
  }
}

function schedulePersistLive(sessionID: string) {
  if (!sessionID || isDraftSession(sessionID)) return;
  // Only shown sessions need a reload snapshot (re-checked at fire time, so a
  // session unmounted inside the throttle window still skips the write).
  if (!isWatched(sessionID)) return;
  if (persistTimers.has(sessionID)) return;
  persistTimers.set(
    sessionID,
    setTimeout(() => {
      persistTimers.delete(sessionID);
      persistLiveForSession(sessionID);
    }, PERSIST_THROTTLE_MS),
  );
}

function tryRestoreLiveFromStorage(sessionID: string): boolean {
  if (!sessionID || isDraftSession(sessionID)) return false;
  if (liveForSession(sessionID).length > 0) return false;
  try {
    if (typeof localStorage === "undefined") return false;
    const raw = localStorage.getItem(liveStorageKey(sessionID));
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown[];
    if (!Array.isArray(parsed) || parsed.length === 0) return false;
    const restored: LiveAssistant[] = [];
    for (const entry of parsed as Record<string, unknown>[]) {
      if (!entry || typeof entry.id !== "string" || typeof entry.sessionID !== "string") continue;
      if (entry.sessionID !== sessionID) continue;
      const rawContent = Array.isArray(entry.content) ? (entry.content as unknown[]) : [];
      const content: LiveContentPart[] = [];
      const tools = new Map<string, LiveTool>();
      for (const p of rawContent as Record<string, unknown>[]) {
        if (!p || typeof p.type !== "string") continue;
        if (p.type === "tool" && p.tool && typeof (p.tool as Record<string, unknown>).id === "string") {
          const t = p.tool as Record<string, unknown>;
          const tool: LiveTool = {
            id: t.id as string,
            name: (t.name as string) ?? "tool",
            inputText: (t.inputText as string) ?? "",
            input: t.input,
            status: (t.status as LiveTool["status"]) ?? "streaming",
            content: t.content as ToolContent[] | undefined,
            metadata: t.metadata as Record<string, unknown> | undefined,
            error: t.error as StructuredError | undefined,
            executed: t.executed as boolean | undefined,
            created: t.created as number | undefined,
            ran: t.ran as number | undefined,
            completed: t.completed as number | undefined,
          };
          tools.set(tool.id, tool);
          content.push({ type: "tool", tool });
        } else if (
          (p.type === "text" || p.type === "reasoning") &&
          typeof p.ordinal === "number" &&
          typeof p.text === "string"
        ) {
          content.push({ type: p.type as "text" | "reasoning", ordinal: p.ordinal as number, text: p.text as string });
        }
      }
      const streams: Record<string, LiveStreamLane> = {};
      const rawStreams =
        entry.streams && typeof entry.streams === "object"
          ? (entry.streams as Record<string, unknown>)
          : null;
      if (rawStreams) {
        for (const [key, value] of Object.entries(rawStreams)) {
          if (!value || typeof value !== "object") continue;
          const v = value as Record<string, unknown>;
          const seen = Array.isArray(v.seen)
            ? (v.seen as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          streams[key] = {
            seen: seen.slice(-STREAM_SEEN_MAX),
            ...(v.ended === true ? { ended: true } : {}),
            ...(v.safe === true && v.ended !== true ? { safe: true } : {}),
          };
        }
      }
      // Old snapshots without tracking metadata: treat their text as a seeded
      // prefix; exact-offset replay is merged by position, never by guessing.
      // A no-offset lane enters safe mode on its first offset-less delta.
      for (const part of content) {
        const key = livePartKey(part);
        if (streams[key]) continue;
        if (part.type === "tool") {
          streams[key] = laneFromSnapshot(part.tool.inputText, part.tool.status !== "streaming");
        } else {
          streams[key] = laneFromSnapshot(part.text);
        }
      }
      const base: LiveAssistant = {
        sessionID: entry.sessionID as string,
        id: entry.id as string,
        agent: entry.agent as string | undefined,
        model: entry.model as ModelRef | undefined,
        content,
        text: "",
        reasoning: "",
        tools,
        streams,
        finish: entry.finish as string | undefined,
        cost: entry.cost as number | undefined,
        error: entry.error as StructuredError | undefined,
        started: typeof entry.started === "number" ? (entry.started as number) : Date.now(),
        ...(typeof entry.startedWall === "number" && Number.isFinite(entry.startedWall)
          ? { startedWall: entry.startedWall as number }
          : {}),
        restored: true,
        completed: entry.completed as number | undefined,
      };
      restored.push(withLiveContent(base, content));
    }
    if (restored.length === 0) return false;
    setState({ live: [...state.live, ...restored] });
    log("load", `restored ${restored.length} live assistant(s) for ${sessionID} from localStorage`);
    for (const a of restored) {
      if (Object.values(a.streams ?? {}).some((lane) => lane.safe && !lane.ended)) {
        requestLiveSnapshot(sessionID, "safe");
        break;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function liveContentSummary(content: LiveContentPart[]) {
  return {
    text: content
      .filter((part): part is Extract<LiveContentPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join(""),
    reasoning: content
      .filter((part): part is Extract<LiveContentPart, { type: "reasoning" }> => part.type === "reasoning")
      .map((part) => part.text)
      .join(""),
    tools: new Map(
      content
        .filter((part): part is Extract<LiveContentPart, { type: "tool" }> => part.type === "tool")
        .map((part) => [part.tool.id, part.tool]),
    ),
  };
}

function withLiveContent(assistant: LiveAssistant, content: LiveContentPart[]): LiveAssistant {
  return { ...assistant, content, ...liveContentSummary(content) };
}

function persistedToolToLive(tool: ToolPart): LiveTool {
  const toolState = tool.state;
  const inputText =
    toolState.status === "streaming" ? toolState.input : JSON.stringify(toolState.input);
  return {
    id: tool.id,
    name: tool.name,
    inputText,
    input: toolState.status === "streaming" ? undefined : toolState.input,
    status: toolState.status,
    content: "content" in toolState ? toolState.content : undefined,
    metadata: "metadata" in toolState ? toolState.metadata : undefined,
    error: toolState.status === "error" ? toolState.error : undefined,
    executed: tool.executed,
    created: tool.time.created,
    ran: tool.time.ran,
    completed: tool.time.completed,
  };
}

function liveAssistantFromPersisted(sessionID: string, message: AssistantMessage): LiveAssistant {
  const ordinal = { text: 0, reasoning: 0 };
  const streams: Record<string, LiveStreamLane> = {};
  const content = message.content.map((part): LiveContentPart => {
    if (part.type === "tool") {
      const tool = persistedToolToLive(part);
      streams[`tool:${tool.id}`] = laneFromSnapshot(tool.inputText, tool.status !== "streaming");
      return { type: "tool", tool };
    }
    const currentOrdinal = ordinal[part.type]++;
    const livePart: LiveContentPart = { type: part.type, ordinal: currentOrdinal, text: part.text };
    streams[livePartKey(livePart)] = laneFromSnapshot(part.text);
    return livePart;
  });
  const suppressed = isSuppressedLimitMessage(sessionID, message.id);
  const assistant: LiveAssistant = {
    sessionID,
    id: message.id,
    agent: message.agent,
    model: message.model,
    content: [],
    text: "",
    reasoning: "",
    tools: new Map(),
    streams,
    finish: suppressed ? undefined : message.finish,
    cost: message.cost,
    error: suppressed ? undefined : message.error,
    started: message.time.created,
    startedWall: Date.now(),
    completed: message.time.completed,
  };
  return withLiveContent(assistant, content);
}

function livePartKey(part: LiveContentPart): string {
  return part.type === "tool" ? `tool:${part.tool.id}` : `${part.type}:${part.ordinal}`;
}

/**
 * Merge a stored snapshot part with its live twin WITHOUT text guessing.
 * Both are prefixes of the same stream: a longer snapshot extends/fills the
 * gap, a shorter one is ignored, and pending offset-known deltas are drained
 * against the chosen prefix (contained skipped / straddling suffix appended /
 * still-behind left pending for the next snapshot).
 */
function mergePersistedText(
  persistedText: string,
  currentText: string,
  currentLane: LiveStreamLane,
  ended: boolean,
): { text: string; lane: LiveStreamLane; needSnapshot: LiveSnapshotNeed | null } {
  const lane = cloneLane(currentLane);
  if (lane.ended) {
    delete lane.pending;
    delete lane.safe;
    return { text: currentText, lane, needSnapshot: null };
  }
  if (ended) lane.ended = true;
  let text: string;
  let needSnapshot: LiveSnapshotNeed | null = null;
  if (currentText === persistedText || currentText.startsWith(persistedText)) {
    text = currentText;
  } else if (persistedText.startsWith(currentText)) {
    text = persistedText;
  } else {
    // Conflicting prefixes: a completed snapshot is authoritative; otherwise
    // keep the longer exact prefix (never concatenate) and ask for another
    // stored snapshot in case the first one raced a stream reset.
    text = ended || persistedText.length >= currentText.length ? persistedText : currentText;
    if (!ended) needSnapshot = "gap";
  }
  if (ended) {
    delete lane.pending;
    delete lane.safe;
    return { text, lane, needSnapshot: null };
  }
  const drained = drainPendingDeltas(text, lane);
  return {
    text: drained.text,
    lane: drained.lane,
    needSnapshot: drained.needSnapshot ? "gap" : needSnapshot,
  };
}

function mergePersistedIntoLive(live: LiveAssistant, message: AssistantMessage): LiveAssistant {
  const persisted = liveAssistantFromPersisted(live.sessionID, message);
  if (live.content.length === 0) {
    return {
      ...persisted,
      id: live.id,
      started: live.started,
      startedWall: live.startedWall ?? persisted.startedWall,
      sessionID: live.sessionID,
      streams: { ...(live.streams ?? {}), ...(persisted.streams ?? {}) },
    };
  }

  let needSnapshot: LiveSnapshotNeed | null = null;
  const mergePart = (
    persistedText: string,
    currentText: string,
    lane: LiveStreamLane,
    ended: boolean,
  ) => {
    const merged = mergePersistedText(persistedText, currentText, lane, ended);
    if (merged.needSnapshot) {
      needSnapshot = merged.needSnapshot === "gap" ? "gap" : (needSnapshot ?? "safe");
    }
    return merged;
  };
  const liveStreams = live.streams ?? {};
  const persistedStreams = persisted.streams ?? {};
  const streams: Record<string, LiveStreamLane> = {};
  const currentByKey = new Map(live.content.map((part) => [livePartKey(part), part]));
  const content = persisted.content.map((part) => {
    const key = livePartKey(part);
    const current = currentByKey.get(key);
    if (!current) {
      const lane = persistedStreams[key];
      if (lane) streams[key] = cloneLane(lane);
      return part;
    }
    if (part.type === "tool" && current.type === "tool") {
      const persistedTool = part.tool;
      const currentTool = current.tool;
      const mergedStatus =
        currentTool.status === "streaming" && persistedTool.status !== "streaming"
          ? persistedTool.status
          : currentTool.status;
      const merged = mergePart(
        persistedTool.inputText,
        currentTool.inputText,
        liveStreams[key] ?? laneFromSnapshot(currentTool.inputText),
        mergedStatus !== "streaming",
      );
      streams[key] = merged.lane;
      return {
        type: "tool" as const,
        tool: {
          ...persistedTool,
          ...currentTool,
          inputText: merged.text,
          input: currentTool.input ?? persistedTool.input,
          status: mergedStatus,
          content: currentTool.content ?? persistedTool.content,
          metadata: currentTool.metadata ?? persistedTool.metadata,
          error: currentTool.error ?? persistedTool.error,
          executed: currentTool.executed ?? persistedTool.executed,
          created: persistedTool.created ?? currentTool.created,
          ran: persistedTool.ran ?? currentTool.ran,
          completed: persistedTool.completed ?? currentTool.completed,
        },
      };
    }
    if (part.type !== "tool" && current.type !== "tool") {
      const merged = mergePart(
        part.text,
        current.text,
        liveStreams[key] ?? laneFromSnapshot(current.text),
        false,
      );
      streams[key] = merged.lane;
      return { ...part, text: merged.text };
    }
    const lane = liveStreams[key] ?? persistedStreams[key];
    if (lane) streams[key] = cloneLane(lane);
    return part;
  });
  const persistedKeys = new Set(content.map(livePartKey));
  for (const part of live.content) {
    const key = livePartKey(part);
    if (persistedKeys.has(key)) continue;
    content.push(part);
    const lane = liveStreams[key];
    if (lane) streams[key] = cloneLane(lane);
  }
  if (!needSnapshot && Object.values(streams).some((lane) => lane.safe && !lane.ended)) {
    needSnapshot = "safe";
  }
  if (needSnapshot) requestLiveSnapshot(live.sessionID, needSnapshot);
  return withLiveContent(
    {
      ...live,
      agent: live.agent ?? persisted.agent,
      model: live.model ?? persisted.model,
      finish: live.finish ?? persisted.finish,
      cost: live.cost ?? persisted.cost,
      error: live.error ?? persisted.error,
      completed: live.completed ?? persisted.completed,
      streams,
    },
    content,
  );
}

/**
 * Reconcile this session's live projections with fetched history — and,
 * crucially, SEED them from it. History mid-run includes the trailing
 * assistant message(s) still being written (time.completed unset, content
 * persisted incrementally), so a page load / pane mount / navigation while a
 * run is in flight can reconstruct the stream FROM ITS BEGINNING instead of
 * showing an empty live block that only grows from the next arriving delta.
 *
 * Seeding is gated on live signals (running/queued/engine-active, or the
 * session already projecting): an idle session's unfinished rows are a dead
 * run's debris, not a stream to resurrect. Existing entries merge with their
 * persisted twins by id (mergePersistedIntoLive); missing ones are created.
 */
function hydrateLiveFromHistory(sessionID: string, history: MessageInfo[]) {
  // CLIENT-SIDE persistence: if we have a buffered live stream from before a
  // hard refresh, restore it immediately — history's assistant.text stays ""
  // until execution.succeeded so seeding from history is useless for text.
  // Do this before any gating so a mid-stream refresh rebuilds from the start.
  if (liveForSession(sessionID).length === 0) {
    tryRestoreLiveFromStorage(sessionID);
  }
  // Use shouldTrackLive (pane + currentSession + already-live) instead of
  // isPaneSession alone: on initial load panes[0] is {id:"main",sessionID:null}
  // until selectSession runs, and early SSE deltas would otherwise be dropped.
  if (!shouldTrackLive(sessionID) && !isPaneSession(sessionID)) return;
  const hasRestoredLive = liveForSession(sessionID).length > 0;
  const isCurrent = sessionID === state.currentSessionID;
  const runInFlight =
    !!state.running[sessionID] ||
    !!state.queued[sessionID] ||
    state.activeIDs.includes(sessionID) ||
    hasRestoredLive;
  // With localStorage restore we can rebuild even if the engine hasn't flagged
  // the session active yet (refreshSessions is async). History seeding alone
  // would still yield empty text, but the restored buffer gives us the start.
  if (!runInFlight && !(isCurrent && hasRestoredLive)) return;

  const persisted = new Map(
    history
      .filter((message): message is AssistantMessage => message.type === "assistant" && isUnfinishedAssistant(message))
      .map((message) => [message.id, message]),
  );
  const knownIDs = new Set(liveForSession(sessionID).map((a) => a.id));
  // Seed in history order so multiple reconstructed steps keep their
  // transcript order inside the live block.
  const seeded: LiveAssistant[] = [];
  for (const message of history) {
    if (message.type !== "assistant" || !isUnfinishedAssistant(message) || knownIDs.has(message.id)) continue;
    knownIDs.add(message.id);
    seeded.push(liveAssistantFromPersisted(sessionID, message));
  }

  let changed = false;
  let live = state.live.map((assistant) => {
    if (assistant.sessionID !== sessionID) return assistant;
    const message = persisted.get(assistant.id);
    if (!message) return assistant;
    const next = mergePersistedIntoLive(assistant, message);
    changed ||= next !== assistant;
    return next;
  });
  if (seeded.length > 0) {
    log("load", `seeded ${seeded.length} in-flight assistant(s) for ${sessionID}`);
    live = [...live, ...seeded];
    changed = true;
  }
  if (changed) setState({ live });
}

function liveOverlayIDs(sessionID: string, history: MessageInfo[]): Set<string> {
  const fetched = new Map(history.map((message) => [message.id, message]));
  return new Set(
    liveForSession(sessionID)
      .filter((live) => {
        const persisted = fetched.get(live.id);
        return live.id !== "pending" && (!persisted || isUnfinishedAssistant(persisted));
      })
      .map((live) => live.id),
  );
}

function mergeFetchedMessages(sessionID: string, history: MessageInfo[]): MessageInfo[] {
  const existing = state.messages[sessionID] ?? [];
  const overlayIDs = liveOverlayIDs(sessionID, history);
  const existingUserCounts = new Map<string, number>();
  const fetchedUserCounts = new Map<string, number>();
  for (const message of existing) {
    if (message.type === "user" && !message.id.startsWith("msg_local_")) {
      existingUserCounts.set(message.text, (existingUserCounts.get(message.text) ?? 0) + 1);
    }
  }
  for (const message of history) {
    if (message.type === "user") {
      fetchedUserCounts.set(message.text, (fetchedUserCounts.get(message.text) ?? 0) + 1);
    }
  }
  const optimisticRemoval = new Map<string, number>();
  for (const [text, count] of fetchedUserCounts) {
    const extra = count - (existingUserCounts.get(text) ?? 0);
    if (extra > 0) optimisticRemoval.set(text, extra);
  }
  const merged = new Map<string, MessageInfo>();

  for (const message of existing) {
    if (overlayIDs.has(message.id)) continue;
    if (message.id.startsWith("msg_local_") && message.type === "user") {
      const remaining = optimisticRemoval.get(message.text) ?? 0;
      if (remaining > 0) {
        optimisticRemoval.set(message.text, remaining - 1);
        continue;
      }
    }
    merged.set(message.id, message);
  }
  for (const message of history) {
    if (!overlayIDs.has(message.id)) merged.set(message.id, message);
  }

  return [...merged.values()].sort(
    (a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id),
  );
}

/** A restored local snapshot is only a reload buffer; once a full history
 *  page proves the live id is absent while the session is inactive, retire it. */
function retireRestoredLiveOrphans(sessionID: string, history: MessageInfo[]) {
  const fetchedIDs = new Set(history.map((m) => m.id));
  const idle = !state.running[sessionID] && !state.queued[sessionID];
  if (!idle || state.activeIDs.includes(sessionID) || history.length === 0) return;
  const own = liveForSession(sessionID);
  const retired = new Set(
    own
      .filter((live) => live.restored === true && live.id !== "pending" && !fetchedIDs.has(live.id))
      .map((live) => live.id),
  );
  if (retired.size === 0) return;
  const nextLive = state.live.filter(
    (live) => !(live.sessionID === sessionID && retired.has(live.id)),
  );
  setState({ live: nextLive });
  if (!nextLive.some((live) => live.sessionID === sessionID)) clearPersistedLive(sessionID);
}

interface LimitsSuppressedAbortsState {
  suppressedAborts?: Record<string, string[] | undefined>;
}

/** True for the assistant message our own limit interrupt aborted. */
function isSuppressedLimitMessage(sessionID: string | undefined, messageID: string | undefined): boolean {
  if (!sessionID || !messageID) return false;
  const limits = getLimitsState() as unknown as LimitsSuppressedAbortsState | null;
  const ids = limits?.suppressedAborts?.[sessionID];
  return Array.isArray(ids) && ids.includes(messageID);
}

/** User-facing copy of an engine message: hide our own trailing mention notes,
 *  and the aborted error row from our own usage-limit interrupt (the notice is
 *  the whole story there; a real abort, failure or user Stop still shows). */
function displayMessage(sessionID: string, message: MessageInfo): MessageInfo {
  let next = message;
  if (next.type === "assistant" && isSuppressedLimitMessage(sessionID, next.id)) {
    next = { ...next, error: undefined, finish: undefined };
  }
  if (next.type === "user") {
    const visible = stripMentionNotes(next.text ?? "");
    if (visible !== next.text) next = { ...next, text: visible };
  }
  return next;
}

/** Limits state loads asynchronously (and can update live): strip the hidden
 *  error from messages/live entries that arrived before it did. */
function reconcileSuppressedLimitErrors(): void {
  let nextMessages: State["messages"] | null = null;
  for (const [sessionID, list] of Object.entries(state.messages)) {
    let changed = false;
    const cleaned = list.map((m) => {
      if (m.type !== "assistant" || !isSuppressedLimitMessage(sessionID, m.id)) return m;
      if (m.error === undefined && m.finish === undefined) return m;
      changed = true;
      return { ...m, error: undefined, finish: undefined };
    });
    if (changed) {
      nextMessages ??= { ...state.messages };
      nextMessages[sessionID] = cleaned;
    }
  }
  let liveChanged = false;
  const nextLive = state.live.map((assistant) => {
    if (!isSuppressedLimitMessage(assistant.sessionID, assistant.id)) return assistant;
    if (assistant.error === undefined && assistant.finish === undefined) return assistant;
    liveChanged = true;
    return { ...assistant, error: undefined, finish: undefined };
  });
  if (!nextMessages && !liveChanged) return;
  setState({
    ...(nextMessages ? { messages: nextMessages } : {}),
    ...(liveChanged ? { live: nextLive } : {}),
  });
}

function applyFetchedMessages(
  sessionID: string,
  rawHistory: MessageInfo[],
  opts: { onAdded?: (m: MessageInfo) => void; fullHistory?: boolean } = {},
) {
  const history = rawHistory.map((m) => displayMessage(sessionID, m));
  hydrateLiveFromHistory(sessionID, history);
  const fullHistoryLoaded = opts.fullHistory === true || state.messageLoad[sessionID]?.loaded === true;
  const prevIDs = new Set((state.messages[sessionID] ?? []).map((m) => m.id));
  const merged = mergeFetchedMessages(sessionID, history);
  // Derived lifecycle (roadmap 3): every message that first becomes visible in
  // this session's transcript. Fires for a batch on session adopt (correct —
  // those messages did get appended) and once per new turn thereafter.
  for (const m of merged) {
    if (prevIDs.has(m.id)) continue;
    if (opts.onAdded) opts.onAdded(m);
    else publishMessageAppended(sessionID, m);
  }
  if (!isPaneSession(sessionID)) {
    // Background (unmounted) session: merge the transcript AND retire its
    // live entries — settled ones (persisted completed) and ghosts (never
    // persisted, session idle, past the grace window). Without this a
    // finished background run kept its live entry forever and haunted the
    // ActivityStrip ("active" while actually stopped).
    const fetchedByID = new Map(history.map((message) => [message.id, message]));
    const idle = !state.running[sessionID] && !state.queued[sessionID];
    const inactive = idle && !state.activeIDs.includes(sessionID);
    const own = liveForSession(sessionID);
    const retired = new Set(
      own
        .filter((live) => {
          if (live.id === "pending") return false;
          if (
            live.restored &&
            fullHistoryLoaded &&
            inactive &&
            history.length > 0 &&
            !fetchedByID.has(live.id)
          ) {
            return true;
          }
          if (idle && !fetchedByID.has(live.id) && Date.now() - (live.startedWall ?? live.started) > 30_000) return true;
          const persisted = fetchedByID.get(live.id);
          return persisted?.type === "assistant" && persisted.time.completed !== undefined;
        })
        .map((live) => live.id),
    );
    const nextLive =
      retired.size > 0
        ? state.live.filter((live) => !(live.sessionID === sessionID && retired.has(live.id)))
        : state.live;
    setState({
      messages: { ...state.messages, [sessionID]: merged },
      ...(nextLive !== state.live ? { live: nextLive } : {}),
    });
    if (own.length > 0 && retired.size === own.length) clearPersistedLive(sessionID);
    return;
  }

  const fetchedByID = new Map(history.map((message) => [message.id, message]));
  // Strictly THIS session's live entries — another pane's pending placeholder
  // or ghost must never be settled/collected by this session's fetch.
  const own = liveForSession(sessionID);
  const pending = own.find((live) => live.id === "pending");
  const pendingSettled = !!pending && history.some(
    (message) =>
      message.type === "assistant" &&
      message.time.completed !== undefined &&
      message.time.created >= pending.started - 5_000,
  );
  const settled = new Set(
    own
      .filter((live) => {
        const persisted = fetchedByID.get(live.id);
        return persisted?.type === "assistant" && persisted.time.completed !== undefined;
      })
      .map((live) => live.id),
  );
  // Ghost GC: a live assistant whose run is over but which never persisted
  // (aborted step, lost execution events) would linger in `state.live`
  // forever. Its old `started` timestamp then drags the transcript's live
  // insert point above newer turns — the "response renders above my message"
  // bug. Once the session is idle and the entry had a fair chance (~30s) to
  // show up in history, retire it.
  const idle = !state.running[sessionID] && !state.queued[sessionID];
  const inactive = idle && !state.activeIDs.includes(sessionID);
  const ghosts = new Set(
    own
      .filter((live) => {
        if (live.id === "pending" || fetchedByID.has(live.id)) return false;
        if (live.restored && fullHistoryLoaded && inactive && history.length > 0) return true;
        return idle && Date.now() - (live.startedWall ?? live.started) > 30_000;
      })
      .map((live) => live.id),
  );
  const running = { ...state.running };
  if (pendingSettled) {
    delete running[sessionID];
    seenExecution.delete(sessionID);
  }
  const nextLive = state.live.filter(
    (live) =>
      live.sessionID !== sessionID ||
      (live.id === "pending" ? !pendingSettled : !(settled.has(live.id) || ghosts.has(live.id))),
  );
  const hadLive = state.live.some((a) => a.sessionID === sessionID);
  const hasLive = nextLive.some((a) => a.sessionID === sessionID);
  setState({
    messages: { ...state.messages, [sessionID]: merged },
    live: nextLive,
    running,
  });
  // Clear client-side persistence once the session's live projection is fully
  // retired (completed in history or ghost-collected). Without this a later
  // refresh would resurrect stale deltas on top of completed history.
  if (hadLive && !hasLive && (settled.size > 0 || ghosts.size > 0 || pendingSettled)) {
    clearPersistedLive(sessionID);
  } else if (hadLive && !hasLive) {
    // Also clear if history now contains a completed assistant for this
    // session (covers localStorage ids that just completed).
    const hasCompleted = history.some(
      (m) => m.type === "assistant" && (m as AssistantMessage).time.completed !== undefined,
    );
    if (hasCompleted) clearPersistedLive(sessionID);
  }
}

/**
 * Merge older history pages (fetched after the newest page was published).
 * Unlike applyFetchedMessages this NEVER touches live projections or retires
 * anything: it only adds unseen older rows at the front, keeping the existing
 * transcript (and what the reader sees) intact.
 */
function applyBackfilledMessages(
  sessionID: string,
  rawOlder: MessageInfo[],
  opts: { onAdded?: (m: MessageInfo) => void } = {},
) {
  if (rawOlder.length === 0) return;
  const older = rawOlder.map((m) => displayMessage(sessionID, m));
  const existing = state.messages[sessionID] ?? [];
  const byID = new Map(existing.map((m) => [m.id, m]));
  const added: MessageInfo[] = [];
  for (const m of older) {
    if (byID.has(m.id)) continue;
    byID.set(m.id, m);
    added.push(m);
  }
  if (added.length === 0) return;
  const next = [...byID.values()].sort(compareMessageTime);
  setState({ messages: { ...state.messages, [sessionID]: next } });
  for (const m of added) {
    if (opts.onAdded) opts.onAdded(m);
    else publishMessageAppended(sessionID, m);
  }
}

function ensureLiveAssistant(
  sessionID: string,
  id: string,
  started = Date.now(),
  startedWall = Date.now(),
): LiveAssistant {
  // Match session too: "pending" placeholders exist one PER session while two
  // panes stream simultaneously; real message ids are globally unique anyway.
  const existing = state.live.find((m) => m.sessionID === sessionID && m.id === id);
  if (existing) return existing;
  const currentMessages = state.messages[sessionID];
  const persisted = currentMessages?.find(
    (message): message is AssistantMessage =>
      message.id === id && message.type === "assistant" && isUnfinishedAssistant(message),
  );
  const fresh = persisted
    ? liveAssistantFromPersisted(sessionID, persisted)
    : {
        sessionID,
        id,
        content: [],
        text: "",
        reasoning: "",
        tools: new Map<string, LiveTool>(),
        streams: {},
        started,
        startedWall,
      };
  setState({
    live: [...state.live, fresh],
    ...(persisted
      ? {
          messages: {
            ...state.messages,
            [sessionID]: currentMessages!.filter((message) => message.id !== id),
          },
        }
      : {}),
  });
  if (fresh.id !== "pending") persistLiveForSession(sessionID);
  return fresh;
}

function hideUnfinishedHistory(sessionID: string, id: string) {
  const messages = state.messages[sessionID];
  if (!messages?.some((message) => message.id === id && isUnfinishedAssistant(message))) return;
  setState({
    messages: {
      ...state.messages,
      [sessionID]: messages.filter((message) => message.id !== id),
    },
  });
}

function patchLiveAssistant(id: string, patch: Partial<LiveAssistant>) {
  const sid = state.live.find((m) => m.id === id)?.sessionID;
  setState({
    live: state.live.map((m) => {
      if (m.id !== id) return m;
      const next = { ...m, ...patch, tools: new Map(m.tools) };
      return patch.content ? withLiveContent(next, patch.content) : next;
    }),
  });
  // Throttled: this runs for every streaming delta, and serializing + writing
  // the whole message to localStorage each time is jank on slow devices.
  if (sid) schedulePersistLive(sid);
}

function ensureLiveContentPart(
  sessionID: string,
  assistantID: string,
  type: "text" | "reasoning",
  ordinal: number,
  started?: number,
): LiveContentPart | undefined {
  const assistant = ensureLiveAssistant(sessionID, assistantID, started);
  const existing = assistant.content.find((part) => part.type === type && part.ordinal === ordinal);
  if (existing) return existing;
  const part: LiveContentPart = { type, ordinal, text: "" };
  const key = `${type}:${ordinal}`;
  const streams = assistant.streams?.[key]
    ? assistant.streams
    : { ...(assistant.streams ?? {}), [key]: laneFromSnapshot("") };
  patchLiveAssistant(assistantID, { content: [...assistant.content, part], streams });
  return part;
}

/** Append one text/reasoning delta using exact event-id/offset provenance. */
function appendLiveContentDelta(
  assistantID: string,
  type: "text" | "reasoning",
  ordinal: number,
  delta: string,
  eventId: string | undefined,
  streamOffset?: number,
) {
  const assistant = state.live.find((m) => m.id === assistantID);
  if (!assistant) return;
  if (!delta) return;
  const key = `${type}:${ordinal}`;
  let currentText = "";
  let found = false;
  const currentContent = assistant.content.map((part) => {
    if (part.type !== type || part.ordinal !== ordinal) return part;
    found = true;
    currentText = part.text;
    return part;
  });
  const baseLane = assistant.streams?.[key] ?? laneFromSnapshot(currentText);
  const applied = applyLaneDeltaToText(currentText, baseLane, delta, eventId, streamOffset);
  const content: LiveContentPart[] = found
    ? currentContent.map((part) =>
        part.type === type && part.ordinal === ordinal ? { ...part, text: applied.text } : part,
      )
    : [...assistant.content, { type, ordinal, text: applied.text }];
  patchLiveAssistant(assistantID, {
    content,
    streams: { ...(assistant.streams ?? {}), [key]: applied.lane },
  });
  if (applied.needSnapshot) requestLiveSnapshot(assistant.sessionID, applied.needSnapshot);
}

/** Authoritative `.ended` payload replaces the text and freezes further deltas. */
function endLiveContentPart(
  assistantID: string,
  type: "text" | "reasoning",
  ordinal: number,
  text: string,
) {
  const assistant = state.live.find((m) => m.id === assistantID);
  if (!assistant) return;
  const key = `${type}:${ordinal}`;
  const base = assistant.streams?.[key];
  const lane: LiveStreamLane = {
    seen: base ? [...base.seen] : [],
    ended: true,
  };
  const content = assistant.content.map((part) =>
    part.type === type && part.ordinal === ordinal ? { ...part, text } : part,
  );
  patchLiveAssistant(assistantID, {
    content,
    streams: { ...(assistant.streams ?? {}), [key]: lane },
  });
  pumpLiveSnapshot(assistant.sessionID);
}

function ensureLiveTool(
  sessionID: string,
  assistantID: string,
  toolID: string,
  name?: string,
  started?: number,
): LiveTool {
  const assistant = ensureLiveAssistant(sessionID, assistantID, started);
  const existing = assistant.tools.get(toolID);
  if (existing) return existing;
  const tool: LiveTool = {
    id: toolID,
    name: name ?? "tool",
    inputText: "",
    status: "streaming",
    created: Date.now(),
  };
  const key = `tool:${toolID}`;
  const streams = assistant.streams?.[key]
    ? assistant.streams
    : { ...(assistant.streams ?? {}), [key]: laneFromSnapshot("") };
  patchLiveAssistant(assistantID, {
    content: [...assistant.content, { type: "tool", tool }],
    streams,
  });
  return tool;
}

function patchLiveTool(
  assistantID: string,
  toolID: string,
  patch: Partial<LiveTool>,
  extra: Partial<LiveAssistant> = {},
) {
  const assistant = state.live.find((m) => m.id === assistantID);
  if (!assistant) return;
  const tool = assistant.tools.get(toolID);
  if (!tool) return;
  // Undefined patch keys must NOT erase existing values: terminal events
  // (success/failed) often omit content/metadata, and spreading them would
  // wipe what the streaming events had already accumulated.
  const applied = Object.fromEntries(
    Object.entries(patch).filter(([, v]) => v !== undefined),
  ) as Partial<LiveTool>;
  const updated = { ...tool, ...applied };
  patchLiveAssistant(assistantID, {
    ...extra,
    content: assistant.content.map((part) =>
      part.type === "tool" && part.tool.id === toolID ? { type: "tool", tool: updated } : part,
    ),
  });
}

/** Append one tool-input delta with the same exact lane tracking as text. */
function appendLiveToolDelta(
  assistantID: string,
  toolID: string,
  delta: string,
  eventId: string | undefined,
  streamOffset?: number,
) {
  const assistant = state.live.find((m) => m.id === assistantID);
  if (!assistant || !delta) return;
  const tool = assistant.tools.get(toolID);
  if (!tool) return;
  const key = `tool:${toolID}`;
  const baseLane = assistant.streams?.[key] ?? laneFromSnapshot(tool.inputText);
  const applied = applyLaneDeltaToText(tool.inputText, baseLane, delta, eventId, streamOffset);
  patchLiveTool(
    assistantID,
    toolID,
    { inputText: applied.text },
    { streams: { ...(assistant.streams ?? {}), [key]: applied.lane } },
  );
  if (applied.needSnapshot) requestLiveSnapshot(assistant.sessionID, applied.needSnapshot);
}

/** Authoritative `tool.input.ended`: replace input text, parse, freeze lane. */
function endLiveToolInput(assistantID: string, toolID: string, text: string, parsed: unknown) {
  const assistant = state.live.find((m) => m.id === assistantID);
  if (!assistant) return;
  const tool = assistant.tools.get(toolID);
  if (!tool) return;
  const key = `tool:${toolID}`;
  const base = assistant.streams?.[key];
  const lane: LiveStreamLane = {
    seen: base ? [...base.seen] : [],
    ended: true,
  };
  patchLiveTool(
    assistantID,
    toolID,
    {
      input: parsed,
      inputText: text,
      status: tool.status === "streaming" ? "running" : tool.status,
    },
    { streams: { ...(assistant.streams ?? {}), [key]: lane } },
  );
}

/** `tool.called` carrying the complete parsed input: authoritative, freeze lane. */
function setLiveToolCalledInput(assistantID: string, toolID: string, input: unknown, inputText: string, extraPatch: Partial<LiveTool> = {}) {
  const assistant = state.live.find((m) => m.id === assistantID);
  if (!assistant) return;
  const key = `tool:${toolID}`;
  const base = assistant.streams?.[key];
  const lane: LiveStreamLane = {
    seen: base ? [...base.seen] : [],
    ended: true,
  };
  patchLiveTool(
    assistantID,
    toolID,
    { input, inputText, ...extraPatch },
    { streams: { ...(assistant.streams ?? {}), [key]: lane } },
  );
}

/**
 * Build a renderable ToolPart from a live tool. The live model keeps
 * `inputText` (raw streaming JSON) plus `input` (parsed) separately from
 * status, so we assemble the exact `ToolState` shape the ToolCard expects.
 */
export function liveToolPart(t: LiveTool): ToolPart {
  const input: unknown =
    t.status === "streaming" ? t.inputText : t.input !== undefined ? t.input : {};
  const state: ToolState =
    t.status === "error"
      ? {
          status: "error",
          input: input as Record<string, unknown>,
          error: t.error ?? { type: "error", message: "tool failed" },
          content: t.content,
        }
      : t.status === "completed"
        ? {
            status: "completed",
            input: input as Record<string, unknown>,
            content: t.content ?? [],
            metadata: t.metadata,
          }
        : t.status === "running"
          ? { status: "running", input: input as Record<string, unknown>, metadata: t.metadata }
          : { status: "streaming", input: t.inputText };
  return {
    type: "tool",
    id: t.id,
    name: t.name,
    executed: t.executed,
    state,
    time: { created: t.created ?? Date.now(), ran: t.ran, completed: t.completed },
  };
}

/**
 * `session.execution.started` has no assistantMessageID, so the store creates
 * a "pending" placeholder (one PER session — the sessionID field scopes it).
 * Once the first `session.step.started` reveals the real assistant message
 * id, re-key that session's placeholder to it so we never render a duplicated
 * "thinking…" block plus the real stream.
 */
function adoptPendingAssistant(
  sessionID: string,
  id: string,
  patch: Pick<LiveAssistant, "agent" | "model">,
  started?: number,
) {
  const pending = state.live.find(
    (m) =>
      m.sessionID === sessionID && m.id === "pending" && m.text === "" && m.reasoning === "" && m.tools.size === 0,
  );
  if (!pending) {
    ensureLiveAssistant(sessionID, id, started);
    patchLiveAssistant(id, patch);
    return;
  }
  // A live entry with the real id may ALREADY exist and carry content —
  // seeded from persisted history after a mid-run page load. The empty
  // placeholder must then simply go away: re-keying it over the seeded
  // entry would erase the reconstructed stream.
  const existing = state.live.find((m) => m.sessionID === sessionID && m.id === id);
  if (existing && (existing.content.length > 0 || existing.tools.size > 0)) {
    setState({
      live: state.live
        .filter((m) => m !== pending)
        .map((m) =>
          m === existing ? { ...m, ...patch, tools: new Map(m.tools) } : m,
        ),
    });
    persistLiveForSession(sessionID);
    return;
  }
  setState({
    live: state.live
      .map((m) =>
        m === pending ? { ...m, ...patch, id } : m.sessionID === sessionID && m.id === id ? null : m,
      )
      .filter((m): m is LiveAssistant => m !== null),
  });
  if (id !== "pending") persistLiveForSession(sessionID);
}

// ---- authoritative session detail & model pinning -----------------------

const detailRequests = new BoundedMap<string, number>(256, "detailRequests", (sid) => sessionInUse(sid) || detailLoads.has(sid));

const detailLoads = new Map<string, InflightRead>();

/** One in-flight detail fetch per session; `after` asks for a post-event refresh. */
export function loadSessionDetail(
  sessionID: string,
  opts: { after?: number; fresh?: boolean } = {},
): Promise<void> {
  // The draft has no server-side session; fetching would just 404-log.
  if (isDraftSession(sessionID)) return Promise.resolve();
  const existing = detailLoads.get(sessionID);
  if (!opts.fresh && existing && existing.startedAt >= (opts.after ?? 0)) return existing.promise;
  const entry: InflightRead = { promise: Promise.resolve(), startedAt: nowTick() };
  detailLoads.set(sessionID, entry);
  const promise = runLoadSessionDetail(sessionID).finally(() => {
    if (detailLoads.get(sessionID) === entry) detailLoads.delete(sessionID);
  });
  entry.promise = promise;
  return promise;
}

async function runLoadSessionDetail(sessionID: string) {
  const request = (detailRequests.get(sessionID) ?? 0) + 1;
  detailRequests.set(sessionID, request);
  const ownerBefore = machineOfSession(sessionID);
  try {
    const res = await api.getSession(sessionID);
    if (detailRequests.get(sessionID) !== request) return;
    // A successful local read of a copy not marked moved away is direct
    // evidence for local — it may replace a stale learned remote owner.
    const localMovedAway = !!getMovedMarks()[sessionID]?.movedTo;
    if ((ownerBefore === null || ownerBefore === undefined) && !localMovedAway) {
      confirmSessionMachine(sessionID, null);
    }
    const detailMachine = machineOfSession(sessionID);
    const detail = detailMachine ? { ...res.data, machine: detailMachine } : res.data;
    // First-sight adoption only: if a revert event or local action already
    // set/cleared the marker, a fetched detail (whose snapshot may predate
    // the commit) must not resurrect or contradict it.
    let markers = state.revertMarkers;
    if (markers[sessionID] === undefined) {
      const staged = (detail as { revert?: { messageID?: string } }).revert?.messageID;
      if (staged) markers = { ...markers, [sessionID]: staged };
    }
    setState({
      sessionDetails: { ...state.sessionDetails, [sessionID]: detail },
      ...(markers !== state.revertMarkers ? { revertMarkers: markers } : {}),
    });
  } catch (err) {
    if (detailRequests.get(sessionID) !== request) return;
    console.warn("loadSessionDetail failed:", err);
  }
}

/**
 * The model a NEW session should open on. Delegates to the model-memory
 * cascade (`lib/modelMemory`): explicit pin → last used → engine default →
 * first enabled catalog model, validating remembered refs against the live
 * enabled catalog (and publishing a one-time notice when a remembered ref is
 * gone). Deliberately NOT memoized — a pin/last-used change must be visible on
 * the very next resolution; the old page-lifetime `defaultModelPromise` is the
 * exact staleness this replaces.
 */
export function resolveDefaultModel(machine?: string | null): Promise<ModelRef | undefined> {
  return resolveNewSessionModel(undefined, machine);
}

/** Copy a per-session map without one key (never mutates the shared state). */
function withoutSession<T>(map: Record<string, T>, sessionID: string | null): Record<string, T> {
  if (!sessionID || !(sessionID in map)) return map;
  const next = { ...map };
  delete next[sessionID];
  return next;
}

/**
 * Commit any uncommitted agent/model picks right before a message goes out.
 * A pick switched back before any send simply evaporates — nothing was ever
 * written engine-side.
 */
async function commitPendingSelections(sessionID: string) {
  if (state.pendingAgent && !isDraftSession(sessionID)) {
    const agent = state.pendingAgent;
    try {
      await api.switchAgent(sessionID, agent);
      log("model", `committed agent ${agent} on send`);
    } catch (err) {
      console.warn("switchAgent on send failed:", err);
    }
    setState({ pendingAgent: null });
  }
  const pendingModel = state.pendingModels[sessionID];
  if (pendingModel && !isDraftSession(sessionID)) {
    const model = pendingModel;
    try {
      await api.switchModel(sessionID, model);
      log("model", `committed model ${model.providerID}/${model.id} on send`);
      // lastUsed/recents: only a COMMITTED send counts; subagents are excluded
      // (the engine owns their model).
      if (!state.sessions.find((s) => s.id === sessionID)?.parentID) {
        recordModelUsed(model, machineOfSession(sessionID));
      }
    } catch (err) {
      console.warn("switchModel on send failed:", err);
    }
    // Clear only if no newer pick replaced this one during the await.
    if (state.pendingModels[sessionID] === model) {
      setState({ pendingModels: withoutSession(state.pendingModels, sessionID) });
    }
  }
}

async function ensureSessionModel(sessionID: string) {
  if (isDraftSession(sessionID)) return; // draft pins its model at creation
  // A pending (uncommitted) pick satisfies the "session must have a model"
  // invariant — it will be committed right below before the prompt goes out.
  if (state.sessions.find((s) => s.id === sessionID)?.model || state.pendingModels[sessionID]) {
    await commitPendingSelections(sessionID);
    return;
  }
  const m = await resolveDefaultModel(machineOfSession(sessionID));
  if (m) {
    try {
      await api.switchModel(sessionID, m);
      log("model", `pinned ${sessionID} -> ${m.providerID}/${m.id}`);
    } catch (err) {
      console.warn("ensureSessionModel failed:", err);
    }
  }
}

// ---- settle live messages after execution finishes ----------------------

async function settleLiveMessages(sessionID: string) {
  await loadMessages(sessionID, { after: nowTick() });
  const liveIDs = liveForSession(sessionID)
    .filter((m) => m.id !== "pending")
    .map((m) => m.id);
  if (liveIDs.length === 0) return;
  const history = state.messages[sessionID] ?? [];
  const missing = liveIDs.filter((id) => !history.some((h) => h.id === id));
  if (missing.length > 0) {
    // The write may have lagged the finish event; retry once shortly after.
    setTimeout(() => void loadMessages(sessionID, { after: nowTick() }), 1500);
  }
}

// ---- run notices ---------------------------------------------------------

const RUN_NOTICES_MAX = 3;
/** SSE reconnects replay recent events; an identical note inside this window is a replay, not a fresh incident. */
const RUN_NOTICE_DEDUPE_MS = 15_000;

let runNoticeSeq = 0;

function setRunNotices(sessionID: string, list: RunNotice[] | null) {
  const next = { ...state.runNotices };
  if (list && list.length > 0) next[sessionID] = list;
  else delete next[sessionID];
  setState({ runNotices: next });
}

function clearRunNotices(sessionID: string) {
  if (state.runNotices[sessionID]) setRunNotices(sessionID, null);
}

/** Retries are moot once their run has ended one way or another. */
function expireRetryNotices(sessionID: string) {
  const list = state.runNotices[sessionID];
  if (!list?.some((n) => n.kind === "retry")) return;
  setRunNotices(sessionID, list.filter((n) => n.kind !== "retry"));
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { type?: string; message?: string };
  const t = (e.type ?? "").toLowerCase();
  const m = (e.message ?? "").toLowerCase();
  return t === "aborted" || t === "abort" || m.includes("aborted") || m.includes("step interrupted") || m.includes("run interrupted") || m.includes("interrupted");
}

function pushRunNotice(sessionID: string, kind: RunNoticeKind, text: string, at = Date.now()) {
  if (!sessionID || isDraftSession(sessionID)) return;
  // User-initiated interrupts are not errors: Esc aborts the step which
  // surfaces as "aborted: Step interrupted" via step.failed + execution.interrupted.
  // Showing two red/amber notices for an intentional cancel is noise.
  if (kind === "interrupted") return;
  if (kind === "failed" && /aborted|step interrupted|run interrupted/i.test(text)) return;
  const list = state.runNotices[sessionID] ?? [];
  const last = list[list.length - 1];
  if (last && last.kind === kind && last.text === text && at - last.at < RUN_NOTICE_DEDUPE_MS) return;
  const notice: RunNotice = { id: `rn_${++runNoticeSeq}`, kind, text, at };
  setRunNotices(sessionID, [...list, notice].slice(-RUN_NOTICES_MAX));
}

/** Dismiss one rendered run notice. */
export function dismissRunNotice(sessionID: string, id: string) {
  const list = state.runNotices[sessionID];
  if (!list?.some((n) => n.id === id)) return;
  setRunNotices(
    sessionID,
    list.filter((n) => n.id !== id),
  );
}

// ---- event handling -----------------------------------------------------

// In some deployments the service emits session.execution.* events; in others
// it folds queued messages into the active run without one. `seenExecution`
// remembers which sessions gave us a real execution.started so we can fall
// back to step-level signals without double-clearing the running flag.
const seenExecution = new Set<string>();
const seenEventIDs = new Set<string>();
const LIVE_TYPES = new Set([
  "session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.step.started", "session.step.ended", "session.step.failed",
  "session.text.started", "session.text.delta", "session.text.ended",
  "session.reasoning.started", "session.reasoning.delta", "session.reasoning.ended",
  "session.tool.called", "session.tool.input.started", "session.tool.input.delta",
  "session.tool.input.ended", "session.tool.progress", "session.tool.success", "session.tool.failed",
  "session.retry.scheduled",
]);

function lastLiveAssistant(sessionID: string): LiveAssistant | undefined {
  return [...state.live]
    .reverse()
    .find((assistant) => assistant.sessionID === sessionID && assistant.id !== "pending");
}

/**
 * A tracked session is streaming — make the run state say so. step.started
 * already re-arms the flag; this covers streams whose step/execution events
 * were missed but whose deltas still arrive (tracked via running/activeIDs/
 * pane membership): without it the composer showed "idle" over a live
 * stream. Deltas only reach handlers for tracked sessions (forLive gate),
 * so promoting here can never mark an unrelated session running.
 */
function promoteRunning(sessionID: string) {
  if (!sessionID || state.running[sessionID]) return;
  log("run", `live via stream delta ${sessionID}`);
  setState({
    running: { ...state.running, [sessionID]: true },
    queued: { ...state.queued, [sessionID]: false },
  });
}

function settleRun(sessionID: string) {
  expireRetryNotices(sessionID);
  const running = { ...state.running };
  delete running[sessionID];
  seenExecution.delete(sessionID);
  noteRunEnd(sessionID);
  setState({ running, queued: { ...state.queued, [sessionID]: false } });
  if (state.live.some((assistant) => assistant.sessionID === sessionID && assistant.id === "pending")) {
    setState({
      live: state.live.filter(
        (assistant) => !(assistant.sessionID === sessionID && assistant.id === "pending"),
      ),
    });
  }
  void settleLiveMessages(sessionID);
  scheduleQueueDrain(sessionID);
  debouncedRefreshSessions();
}

function finishRun(sessionID: string, type: string, error?: StructuredError) {
  const running = { ...state.running };
  delete running[sessionID];
  seenExecution.delete(sessionID);
  noteRunEnd(sessionID);
  setState({ running, queued: { ...state.queued, [sessionID]: false } });

  if (state.live.some((assistant) => assistant.sessionID === sessionID && assistant.id === "pending")) {
    setState({
      live: state.live.filter(
        (assistant) => !(assistant.sessionID === sessionID && assistant.id === "pending"),
      ),
    });
  }
  const active = lastLiveAssistant(sessionID);
  if (active) {
    const suppressed = isSuppressedLimitMessage(sessionID, active.id);
    patchLiveAssistant(active.id, {
      finish: suppressed
        ? undefined
        : type === "session.execution.succeeded"
          ? "stop"
          : type === "session.execution.failed"
            ? "error"
            : "interrupted",
      error: suppressed
        ? undefined
        : (error ?? (type === "session.execution.succeeded" ? undefined : active.error)),
    });
  }
  void settleLiveMessages(sessionID);
  // Live persistence is cleared in applyFetchedMessages when the completed
  // history arrives; do not clear here or mid-stream deltas would be lost
  // before the poll reconciles.
  scheduleQueueDrain(sessionID);
  debouncedRefreshSessions();
}

function eventSessionIDOf(type: string, data: unknown): string | undefined {
  const d = (data ?? {}) as Record<string, unknown>;
  if (typeof d.sessionID === "string" && d.sessionID) return d.sessionID;
  if (type.startsWith("form.") && d.form && typeof d.form === "object") {
    const sid = (d.form as { sessionID?: unknown }).sessionID;
    if (typeof sid === "string" && sid) return sid;
  }
  return undefined;
}

/** Remote events are applied only when they belong to a session; global
 * catalog/project/MCP events from another machine never touch local caches. */
function isRemoteSessionScoped(type: string, sessionID: string | undefined): boolean {
  if (type.startsWith("permission.") || type.startsWith("question.") || type.startsWith("form.")) {
    return true;
  }
  return !!sessionID && type.startsWith("session.");
}

export function handleEvent(event: V2Event) {
  const { type, data } = event;
  // Machines layer sees every event first (machines.changed / move progress).
  handleMachineEvent({ type, data, machine: event.machine ?? null });
  if (type === "webui.approval.changed") {
    const status = (data as { status?: unknown } | undefined)?.status;
    if (status === "pending" || status === undefined || state.confirmations.length > 0) {
      remoteConfirmationsWanted = true;
      remoteConfirmationsGen++;
    }
    if (remoteConfirmationsWanted) void refreshQueues({ after: nowTick() });
    return;
  }
  if (type === "webui.move") {
    const step = (data as { step?: string }).step;
    if (
      step === "mark" ||
      step === "done" ||
      step === "failed" ||
      step === "cancelled"
    ) {
      void refreshMoved();
      debouncedRefreshSessions();
    }
  }
  const dataOffset = (data as { streamOffset?: unknown }).streamOffset;
  const streamOffset =
    typeof event.streamOffset === "number" && Number.isFinite(event.streamOffset)
      ? event.streamOffset
      : typeof dataOffset === "number" && Number.isFinite(dataOffset)
        ? dataOffset
        : undefined;
  const eventSessionID = eventSessionIDOf(type, data);
  const remoteMachine = event.machine ? event.machine : null;
  if (eventSessionID) noteSessionMachine(eventSessionID, remoteMachine);
  if (remoteMachine) {
    if (!isRemoteSessionScoped(type, eventSessionID)) return;
  }
  if (eventSessionID && (LIVE_TYPES.has(type) || type === "session.status")) {
    // Freshest possible liveness signal — the active-map watchdog compares
    // its age against engine-reported inactivity.
    lastLiveSignal.set(eventSessionID, Date.now());
  }
  // Replay protection covers EVERY session we track live for (pane + current +
  // already-live) — two sessions interleave on one SSE stream, so a reconnect
  // replay must not double-append either pane's text deltas.
  const shouldTrackForReplay = eventSessionID ? shouldTrackLive(eventSessionID) || isPaneSession(eventSessionID) : false;
  // Stream deltas are deduped by their per-part lane (exact event ids +
  // seeded-position), not dropped globally: a lane re-seeded from a stored
  // snapshot still needs every delta to keep its character position aligned
  // even when the event id was globally seen before the seed.
  const isStreamDelta =
    type === "session.text.delta" ||
    type === "session.reasoning.delta" ||
    type === "session.tool.input.delta";
  if (event.id && eventSessionID && shouldTrackForReplay && seenEventIDs.has(event.id) && !isStreamDelta) return;
  if (event.id && eventSessionID && shouldTrackForReplay) {
    // Bounded: replay protection only matters for RECENT events; a long-lived
    // tab must not grow this set without limit. Cleared wholesale (reconnect
    // replays arrive within seconds) and on session switches.
    if (seenEventIDs.size > 20_000) seenEventIDs.clear();
    seenEventIDs.add(event.id);
  }

  const forPane = (sid?: string) => !!sid && isPaneSession(sid);
  const forLive = (sid?: string) => !!sid && shouldTrackLive(sid);

  log("evt", type, `sid=${(data as { sessionID?: string }).sessionID ?? "-"}`,
    `current=${state.currentSessionID ?? "-"}`, `mid=${(data as { assistantMessageID?: string }).assistantMessageID ?? "-"}`);

  if (eventSessionID && LIVE_TYPES.has(type) && !isPaneSession(eventSessionID) && !shouldTrackLive(eventSessionID)) {
    log("gate", `${type} for non-pane session ${eventSessionID} — skipped`);
  } else if (eventSessionID && LIVE_TYPES.has(type) && !isPaneSession(eventSessionID)) {
    log("gate", `${type} for non-pane session ${eventSessionID} — tracked via shouldTrackLive`);
  }

  // Event bus (roadmap 3): every deduped engine event is observable under its
  // own type. Raw consumers subscribe by exact type (or "*"); derived
  // lifecycle events are published where core already knows them.
  publishEvent(type, {
    sessionID: eventSessionID,
    payload: data,
    created: event.created,
    ...(remoteMachine ? { machine: remoteMachine } : {}),
  });

  switch (type) {
    case "webui.readState": {
      applyServerReadState((data as unknown as { markers?: unknown }).markers);
      break;
    }

    case "session.created":
    case "session.renamed":
    case "session.deleted":
    case "session.moved":
    case "session.forked":
    case "session.usage.updated":
      debouncedRefreshSessions();
      if (eventSessionID && (state.messages[eventSessionID]?.length ?? 0) > 0) {
        void loadMessages(eventSessionID, { after: nowTick() });
      }
      if (type !== "session.usage.updated") void loadSessionDetail(data.sessionID, { after: nowTick() });
      break;

    case "session.revert.staged": {
      // The engine cut its view at this message — mirror it locally so the
      // transcript hides the undone tail the instant the event lands,
      // regardless of detail-fetch timing.
      const staged = (data as { revert?: { messageID?: string } }).revert?.messageID;
      if (eventSessionID && staged) setRevertMarker(eventSessionID, staged);
      debouncedRefreshSessions();
      if (eventSessionID && (state.messages[eventSessionID]?.length ?? 0) > 0) {
        void loadMessages(eventSessionID, { after: nowTick() });
      }
      if (eventSessionID) void loadSessionDetail(data.sessionID, { after: nowTick() });
      break;
    }

    case "session.revert.committed": {
      // Commit deletes the staged message AND everything after it
      // (probe-verified: history shrank to exactly the post-revert turns).
      // Apply the cut locally — client-local optimistic messages belong to
      // the NEW turn and survive. Clearing the marker also immunizes against
      // a late detail fetch still carrying the staged snapshot.
      const to = (data as { to?: string }).to;
      if (eventSessionID && to) {
        const messages = state.messages[eventSessionID] ?? [];
        const idx = messages.findIndex((m) => m.id === to);
        if (idx !== -1) {
          const cut = [
            ...messages.slice(0, idx),
            ...messages.slice(idx).filter((m) => m.id.startsWith("msg_local_")),
          ];
          setState({
            messages: { ...state.messages, [eventSessionID]: cut },
            revertMarkers: { ...state.revertMarkers, [eventSessionID]: null },
          });
        } else {
          setRevertMarker(eventSessionID, null);
        }
        undoRestores.delete(eventSessionID);
      }
      debouncedRefreshSessions();
      if (eventSessionID) {
        void loadMessages(eventSessionID, { after: nowTick() });
        void loadSessionDetail(eventSessionID, { after: nowTick() });
      }
      break;
    }

    case "session.revert.cleared":
      if (eventSessionID) setRevertMarker(eventSessionID, null);
      debouncedRefreshSessions();
      if (eventSessionID && (state.messages[eventSessionID]?.length ?? 0) > 0) {
        void loadMessages(eventSessionID, { after: nowTick() });
      }
      if (eventSessionID) void loadSessionDetail(data.sessionID, { after: nowTick() });
      break;

    case "session.agent.selected":
    case "session.model.selected":
      debouncedRefreshSessions();
      void loadSessionDetail(data.sessionID, { after: nowTick() });
      break;

    case "session.inbox.enqueued": {
      // Hydrate a tracked row straight from the event when its shape allows
      // (defensive parse — the payload isn't in the spec). This is what makes
      // items admitted from InboxPanel/another tab visible even in sessions
      // no poll would otherwise reach.
      const ev = data as {
        id?: unknown;
        inboxID?: unknown;
        sessionID?: string;
        payload?: { text?: unknown };
        delivery?: PromptDelivery;
      };
      const evInboxID =
        typeof ev.id === "string" && ev.id
          ? ev.id
          : typeof ev.inboxID === "string" && ev.inboxID
            ? ev.inboxID
            : undefined;
      if (
        ev.sessionID &&
        !isDraftSession(ev.sessionID) &&
        evInboxID &&
        typeof ev.payload?.text === "string"
      ) {
        hydrateServerInboxItem(ev.sessionID, {
          id: evInboxID,
          text: ev.payload.text,
          delivery: ev.delivery,
        });
      }
      // A new user message is new activity: bump the session's updated time
      // locally so the list (and Active ordering) lifts it to the top right
      // away, instead of waiting for the 10s sweep or the run-end refresh.
      if (ev.sessionID && !isDraftSession(ev.sessionID)) {
        const at = typeof event.created === "number" ? event.created : Date.now();
        const idx = state.sessions.findIndex((s) => s.id === ev.sessionID && s.time.updated < at);
        if (idx !== -1) {
          const sessions = state.sessions.map((s, i) =>
            i === idx ? { ...s, time: { ...s.time, updated: at } } : s,
          );
          sessions.sort((a, b) => b.time.updated - a.time.updated);
          setState({ sessions });
        }
      }
      if (forPane(data.sessionID)) {
        log("run", `queued ${data.sessionID}`);
        setState({ queued: { ...state.queued, [data.sessionID]: true } });
      }
      break;
    }

    case "session.inbox.delivered": {
      // The item left the inbox: resolve its strip row. Payload shape isn't in
      // the spec — parse defensively; anything unmatched falls through to the
      // poll reconciler, which drops rows whose id vanished.
      const d = data as { id?: unknown; inboxID?: unknown };
      const deliveredID =
        typeof d.id === "string" && d.id
          ? d.id
          : typeof d.inboxID === "string" && d.inboxID
            ? d.inboxID
            : undefined;
      if (deliveredID) dropPendingByInboxID(deliveredID);
      break;
    }

    case "session.error":
      // Run-level failure the step/execution events don't carry (e.g.
      // provider auth errors). Surface it inline; clear any waiting state —
      // the run is over even if no terminal execution event follows.
      // Abort/interrupted errors are intentional cancels, not failures.
      if (data.sessionID) {
        const err = (data as { error?: StructuredError }).error;
        if (err && !isAbortLikeError(err)) {
          setState({
            sendErrors: {
              ...state.sendErrors,
              [data.sessionID]: { type: err.type ?? "error", message: err.message, status: err.status },
            },
          });
          pushRunNotice(data.sessionID, "error", `${err.type}: ${err.message}`, event.created);
        } else if (err && isAbortLikeError(err)) {
          // Still clear waiting state but don't surface noise.
        }
        clearPending(data.sessionID);
      }
      break;

    case "session.execution.started":
      seenExecution.add(data.sessionID);
      log("run", `started ${data.sessionID}`);
      setState({
        running: { ...state.running, [data.sessionID]: true },
        queued: { ...state.queued, [data.sessionID]: false },
      });
      // Same scoping as refreshSessions: the idle long-poll is display work,
      // armed only for a session this tab shows.
      if (isWatched(data.sessionID)) ensureSessionWait(data.sessionID);
      if (forLive(data.sessionID)) ensureLiveAssistant(data.sessionID, data.assistantMessageID ?? "pending", event.created);
      break;

    case "session.retry.scheduled": {
      if (data.sessionID && data.error) {
        const attempt = (data as { attempt?: number }).attempt;
        pushRunNotice(
          data.sessionID,
          "retry",
          `Retry attempt ${attempt ?? "?"} scheduled — ${data.error.message}`,
          event.created,
        );
      }
      if (forLive(data.sessionID) && data.assistantMessageID && data.error) {
        patchLiveAssistant(data.assistantMessageID, {
          error: isSuppressedLimitMessage(data.sessionID, data.assistantMessageID)
            ? undefined
            : {
                type: data.error.type,
                message: `Retrying${data.at ? ` at ${new Date(data.at).toLocaleTimeString()}` : ""} — ${data.error.message}`,
                status: data.error.status,
              },
        });
      }
      break;
    }

    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted": {
      log("run", `finished ${data.sessionID} (${type})`);
      runEndReasons.set(data.sessionID, type);
      if (type === "session.execution.succeeded") {
        clearRunNotices(data.sessionID);
      } else {
        expireRetryNotices(data.sessionID);
        if (type === "session.execution.failed") {
          const err = data.error;
          if (err && !isAbortLikeError(err)) {
            pushRunNotice(
              data.sessionID,
              "failed",
              `${err.type}: ${err.message}`,
              event.created,
            );
          } else if (!err) {
            pushRunNotice(data.sessionID, "failed", "Run failed", event.created);
          }
        }
        // interrupted: intentional (Esc) — not an error to surface; filter in pushRunNotice
      }
      finishRun(data.sessionID, type, data.error);
      break;
    }

    case "session.step.started":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        adoptPendingAssistant(
          data.sessionID,
          data.assistantMessageID,
          { agent: data.agent, model: data.model },
          event.created,
        );
        ensureLiveAssistant(data.sessionID, data.assistantMessageID, event.created);
        hideUnfinishedHistory(data.sessionID, data.assistantMessageID);
        patchLiveAssistant(data.assistantMessageID, {
          agent: data.agent,
          model: data.model,
          finish: undefined,
          error: undefined,
          completed: undefined,
        });
        // A step IS running — re-arm the flag unconditionally. The
        // active-map watchdog may have cleared it during a silent stretch
        // (long tool call); the next step event is the fresher truth.
        if (!state.running[data.sessionID]) {
          log("run", `live via step.started ${data.sessionID}`);
          setState({
            running: { ...state.running, [data.sessionID]: true },
            queued: { ...state.queued, [data.sessionID]: false },
          });
          // Same watch scoping as every other wait arm: the long-poll is
          // display work. A tracked-but-unmounted stream settles via its end
          // event (or the poll/watchdog), not a socket.
          if (isWatched(data.sessionID)) ensureSessionWait(data.sessionID);
        }
      }
      break;

    case "session.step.ended":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        patchLiveAssistant(data.assistantMessageID, {
          finish: data.finish,
          cost: data.cost,
          completed: event.created,
        });
        if (!seenExecution.has(data.sessionID) && data.finish === "stop") {
          const running = { ...state.running };
          delete running[data.sessionID];
          setState({ running });
        }
      }
      break;

    case "session.step.failed":
      if (
        data.sessionID &&
        data.error &&
        !isAbortLikeError(data.error) &&
        !isSuppressedLimitMessage(data.sessionID, data.assistantMessageID)
      ) {
        pushRunNotice(data.sessionID, "failed", `${data.error.type}: ${data.error.message}`, event.created);
      }
      if (forLive(data.sessionID) && data.assistantMessageID) {
        const suppressed = isSuppressedLimitMessage(data.sessionID, data.assistantMessageID);
        patchLiveAssistant(data.assistantMessageID, {
          finish: suppressed ? undefined : "error",
          error: suppressed ? undefined : data.error,
          cost: data.cost,
          completed: event.created,
        });
        if (!seenExecution.has(data.sessionID)) {
          const running = { ...state.running };
          delete running[data.sessionID];
          setState({ running });
        }
      }
      break;

    case "session.text.started":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        promoteRunning(data.sessionID);
        ensureLiveContentPart(data.sessionID, data.assistantMessageID, "text", data.ordinal ?? 0, event.created);
        if (state.queued[data.sessionID]) setState({ queued: { ...state.queued, [data.sessionID]: false } });
      }
      break;
    case "session.text.delta":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        ensureLiveContentPart(data.sessionID, data.assistantMessageID, "text", data.ordinal ?? 0, event.created);
        appendLiveContentDelta(data.assistantMessageID, "text", data.ordinal ?? 0, data.delta ?? "", event.id, streamOffset);
      }
      break;
    case "session.text.ended":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        ensureLiveContentPart(data.sessionID, data.assistantMessageID, "text", data.ordinal ?? 0, event.created);
        endLiveContentPart(data.assistantMessageID, "text", data.ordinal ?? 0, data.text ?? "");
      }
      break;

    case "session.reasoning.started":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        promoteRunning(data.sessionID);
        ensureLiveContentPart(data.sessionID, data.assistantMessageID, "reasoning", data.ordinal ?? 0, event.created);
      }
      break;
    case "session.reasoning.delta":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        ensureLiveContentPart(data.sessionID, data.assistantMessageID, "reasoning", data.ordinal ?? 0, event.created);
        appendLiveContentDelta(data.assistantMessageID, "reasoning", data.ordinal ?? 0, data.delta ?? "", event.id, streamOffset);
      }
      break;
    case "session.reasoning.ended":
      if (forLive(data.sessionID) && data.assistantMessageID) {
        ensureLiveContentPart(data.sessionID, data.assistantMessageID, "reasoning", data.ordinal ?? 0, event.created);
        endLiveContentPart(data.assistantMessageID, "reasoning", data.ordinal ?? 0, data.text ?? "");
      }
      break;

    case "session.tool.input.started":
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        promoteRunning(data.sessionID);
        ensureLiveTool(data.sessionID, data.assistantMessageID, data.id, data.name, event.created);
      }
      break;
    case "session.tool.input.delta":
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        ensureLiveTool(data.sessionID, data.assistantMessageID, data.id, undefined, event.created);
        appendLiveToolDelta(data.assistantMessageID, data.id, data.delta ?? "", event.id, streamOffset);
      }
      break;
    case "session.tool.input.ended":
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        ensureLiveTool(data.sessionID, data.assistantMessageID, data.id, undefined, event.created);
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.text ?? "");
        } catch {
          parsed = data.text;
        }
        endLiveToolInput(data.assistantMessageID, data.id, data.text ?? "", parsed);
      }
      break;
    case "session.tool.called":
      publishEvent("tool.called", {
        sessionID: data.sessionID,
        created: event.created,
        payload: {
          sessionID: data.sessionID,
          assistantMessageID: data.assistantMessageID,
          id: data.id,
          name: data.name,
          input: data.input,
        },
      });
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        const tool = ensureLiveTool(data.sessionID, data.assistantMessageID, data.id, undefined, event.created);
        const extraPatch: Partial<LiveTool> = {
          status: tool.status === "streaming" ? "running" : tool.status,
          executed: data.executed,
          ran: event.created,
        };
        if (data.input !== undefined) {
          setLiveToolCalledInput(
            data.assistantMessageID,
            data.id,
            data.input,
            JSON.stringify(data.input),
            extraPatch,
          );
        } else {
          patchLiveTool(data.assistantMessageID, data.id, {
            ...extraPatch,
            inputText: tool.inputText,
          });
        }
      }
      break;
    case "session.tool.progress":
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        ensureLiveTool(data.sessionID, data.assistantMessageID, data.id, undefined, event.created);
        patchLiveTool(data.assistantMessageID, data.id, { metadata: data.metadata });
      }
      break;
    case "session.tool.success":
      publishEvent("tool.completed", {
        sessionID: data.sessionID,
        created: event.created,
        payload: {
          sessionID: data.sessionID,
          assistantMessageID: data.assistantMessageID,
          id: data.id,
          name: data.name,
          ok: true,
        },
      });
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        promoteRunning(data.sessionID);
        patchLiveTool(data.assistantMessageID, data.id, {
          ...(typeof data.name === "string" ? { name: data.name } : {}),
          status: "completed",
          content: (data.content as ToolContent[]) ?? undefined,
          metadata: data.metadata,
          executed: data.executed,
          completed: event.created,
        });
      }
      break;
    case "session.tool.failed":
      publishEvent("tool.completed", {
        sessionID: data.sessionID,
        created: event.created,
        payload: {
          sessionID: data.sessionID,
          assistantMessageID: data.assistantMessageID,
          id: data.id,
          name: data.name,
          ok: false,
        },
      });
      if (forLive(data.sessionID) && data.assistantMessageID && data.id) {
        patchLiveTool(data.assistantMessageID, data.id, {
          ...(typeof data.name === "string" ? { name: data.name } : {}),
          status: "error",
          error: data.error,
          content: (data.content as ToolContent[]) ?? undefined,
          metadata: data.metadata,
          executed: data.executed,
          completed: event.created,
        });
      }
      break;

    case "session.status": {
      const status = (data as { status?: { type?: string } }).status?.type;
      if (status === "busy") {
        setState({ running: { ...state.running, [data.sessionID]: true }, queued: { ...state.queued, [data.sessionID]: false } });
      } else if (status === "idle") {
        runEndReasons.set(data.sessionID, "idle");
        settleRun(data.sessionID);
      }
      break;
    }
    case "session.idle":
      runEndReasons.set(data.sessionID, "idle");
      settleRun(data.sessionID);
      break;

    case "permission.asked":
      // R12 auto-accept: answer immediately (`always`) and never surface the
      // prompt. Fire-and-forget — the per-session listing reconciles a rare
      // failure, and a genuinely pending request then shows as usual.
      if (autoAcceptPermissions() && data.id && !remoteMachine) {
        void api.replyPermission(data.sessionID, data.id, "always").catch((err) => {
          log("panel", `auto-accept permission FAILED ${data.id}:`, err instanceof Error ? err.message : String(err));
        });
        break;
      }
      if (!state.permissions.some((p) => p.id === data.id)) {
        setState({
          permissions: [
            ...state.permissions,
            {
              id: data.id!,
              sessionID: data.sessionID,
              action: data.action ?? "",
              resources: (data.resources as string[]) ?? [],
              seq: nextRequestSeq(),
            },
          ],
        });
      }
      break;

    // Questions-as-forms (this engine's mid-task questions) must appear the
    // instant the event lands — don't wait for the refreshQueues round-trip.
    case "form.created": {
      const form = (data as { form?: FormInfo }).form;
      if (form?.id && !state.forms.some((f) => f.id === form.id)) {
        setState({ forms: [...state.forms, { ...form, seq: nextRequestSeq() }] });
      }
      break;
    }
    case "form.replied":
    case "form.cancelled":
    case "form.deleted":
      setState({ forms: state.forms.filter((f) => f.id !== (data as { id?: string }).id) });
      break;
    case "permission.replied":
      setState({ permissions: state.permissions.filter((p) => p.id !== data.id) });
      break;

    case "question.asked":
      if (!state.questions.some((q) => q.id === data.id)) {
        const payload = data as { questions?: QuestionInfo[]; tool?: QuestionRequest["tool"] };
        setState({
          questions: [
            ...state.questions,
            {
              id: data.id!,
              sessionID: data.sessionID,
              questions: payload.questions ?? [],
              tool: payload.tool,
              seq: nextRequestSeq(),
            },
          ],
        });
      }
      break;
    case "question.replied":
    case "question.rejected":
      setState({ questions: state.questions.filter((q) => q.id !== (data as { requestID?: string }).requestID) });
      break;

    // Session shell + compaction: no true SSE streaming for output, but the
    // messages themselves update via REST polling. Nudge an immediate fetch
    // so the running block appears instantly and output "streams" via poll.
    case "session.shell.started":
    case "session.shell.ended":
      if (eventSessionID) void loadMessages(eventSessionID, { after: nowTick() });
      break;
    case "session.compaction.started":
    case "session.compaction.ended":
    case "session.compaction.failed":
      if (eventSessionID) {
        void loadMessages(eventSessionID, { after: nowTick() });
        void loadSessionDetail(eventSessionID, { after: nowTick() });
      }
      break;

    default:
      if (type.startsWith("form.") || type.startsWith("question.") || type === "session.skill.activated") {
        void refreshQueues({ after: nowTick() });
      }
      break;
  }
}

// ---- SSE-replay catch-up ---------------------------------------------------
//
// The engine does not replay history for a FRESH /api/event subscription, so
// a browser that attached, reloaded or reconnected mid-run missed everything
// before that moment (the "stream starts seconds late" bug). The proxy
// records session events for us; pull the ones we have not seen and feed them
// through the normal event path: seenEventIDs drops already-processed
// non-delta events; delta events carry the recorder's exact per-part
// `streamOffset`, combined with the stored snapshot's prefix position so
// overlap is a no-op, gaps wait for the next snapshot, and repeated
// characters cannot be mistaken for duplicates.

const lastReplayID = new BoundedMap<string, string>(256, "lastReplayID", sessionInUse);
let replayReads!: BoundedMap<string, CoalescedRead>;
replayReads = new BoundedMap<string, CoalescedRead>(256, "replayReads", (sid) => sessionInUse(sid) || replayReads.get(sid)?.busy === true);

export function fetchReplay(sessionID: string, opts: { after?: number } = {}): Promise<void> {
  if (!sessionID || isDraftSession(sessionID)) return Promise.resolve();
  let reader = replayReads.get(sessionID);
  if (!reader) {
    reader = new CoalescedRead(() => doFetchReplay(sessionID));
    replayReads.set(sessionID, reader);
  }
  return reader.call(opts.after ?? 0);
}

async function doFetchReplay(sessionID: string) {
  noteLogHead(sessionID); // dormant v2 cursor tracking — see note at the map
  try {
    const res = await api.webuiReplay(sessionID, lastReplayID.get(sessionID));
    const events = res.data ?? [];
    for (const evt of events) {
      if (evt.id) lastReplayID.set(sessionID, evt.id);
      // Same pipeline as SSE events; dedupe is id-based downstream.
      const replayMachine = machineOfSession(sessionID);
      const v2: V2Event = {
        id: evt.id,
        created: evt.created,
        type: evt.type,
        data: evt.data as V2Event["data"],
        ...(typeof evt.streamOffset === "number" && Number.isFinite(evt.streamOffset)
          ? { streamOffset: evt.streamOffset }
          : {}),
        ...(replayMachine ? { machine: replayMachine } : {}),
      };
      enqueueEvent(v2);
    }
    if (events.length > 0) log("sse", `replay ${sessionID}: ${events.length} event(s)`);
  } catch {
    /* older proxy without the recorder — SSE/poll still cover it */
  }
}

/** Which sessions need a catch-up pull right now. */
function replayTargets(): string[] {
  // Shown sessions only — replay rebuilds the in-flight projection for what
  // this tab displays. A session running elsewhere is pulled by
  // selectSession/adoptFocusedSession (which call fetchReplay) when opened,
  // so replaying it now would only inflate this tab's reducer work.
  return watchedSessionIDs().filter((sid) => !isDraftSession(sid));
}

// ---- session.wait long-poll (engine-native idle signal) -------------------
//
// POST /api/session/{id}/wait resolves 204 the moment the engine's agent
// loop goes idle — a push-shaped primitive that replaces SAMPLING for run
// end (spike-verified against beta-18684: resolves at completion, resolves
// instantly when already idle, resolves on failed runs too — no hang path).
// One loop per running session:
//   - 204 → engine idle. If we still hold a running flag we missed the
//     terminal event (dead SSE) — clear it and settle history. `queued` is
//     deliberately NOT cleared here: parked inbox items resolve through
//     reconcileInbox (transcript-id drop), and wait-204 also fires while a
//     queued send sits in the engine's cold-start gap.
//   - 404 → session deleted: retire everything (pollOnce §8.1 machinery).
//   - anything else (network error, 5xx, timeout) → NOT idle truth; re-arm
//     with a small backoff while the store still considers it live.
const waitLoops = new Set<string>();
const WAIT_REARM_MS = 1_000;
const WAIT_SSE_GATE_MS = 2_000; // re-check cadence while the SSE stream is healthy
const WAIT_ABORT_MS = 5 * 60_000; // client cap; a dropped wait is re-armed, never trusted as idle

/** Arms (or no-ops) the per-session wait loop. Idempotent. */
export function ensureSessionWait(sessionID: string) {
  if (!sessionID || isDraftSession(sessionID)) return;
  if (waitLoops.has(sessionID)) return;
  waitLoops.add(sessionID);
  void sessionWaitLoop(sessionID).finally(() => waitLoops.delete(sessionID));
}

async function sessionWaitLoop(sessionID: string) {
  for (;;) {
    if (!state.running[sessionID] && !state.queued[sessionID]) return;
    // Connection budget: a `sessionWait` long-poll is a second live socket
    // per running watched session per tab. The browser's per-origin HTTP/1.1
    // pool is small (6); with the event stream held too, two or three tabs
    // saturate it and sends / new tabs can never get a socket. While the SSE
    // stream is healthy it is the authoritative run-end signal — hold the
    // long-poll only when the stream is actually stale (its fallback role).
    if (!sseStale()) {
      await new Promise((r) => setTimeout(r, WAIT_SSE_GATE_MS));
      continue;
    }
    const status = await api
      .sessionWait(sessionID, AbortSignal.timeout(WAIT_ABORT_MS))
      .catch(() => -1);
    if (status === 204) {
      if (state.running[sessionID]) {
        log("run", `wait: engine idle ${sessionID}`);
        noteRunEnd(sessionID);
        const running = { ...state.running };
        delete running[sessionID];
        seenExecution.delete(sessionID);
        setState({ running });
        void settleLiveMessages(sessionID);
        scheduleQueueDrain(sessionID);
      }
      if (!state.running[sessionID] && !state.queued[sessionID]) return;
      // A new run started between resolution and now (or a queued send is in
      // the cold-start gap) — back off gently, then re-arm. An instant-204
      // while queued-only must not become a hot loop.
      await new Promise((r) => setTimeout(r, WAIT_REARM_MS));
      continue;
    }
    if (status === 404) {
      // A 404 is ambiguous: "session deleted" OR "this engine build does not
      // expose the wait endpoint" (its route moved — e.g. a dev server pointed
      // at a newer engine). Retiring on the second case dropped a LIVE
      // session's running flag, live projection and pending rows on every
      // re-arm — the churn behind flaky prompts/queues on a drifted engine.
      // Only retire when the session is genuinely absent; otherwise stop the
      // loop and let the transcript poll + active-map watchdog own run-end.
      // A transient failure fetching the session (or a third endpoint that
      // drifted) is UNCONFIRMED, never "vanished" — retiring on it would drop
      // a live session's running flag/projection on a blip.
      const verdict = await api
        .getSession(sessionID)
        .then(() => "exists" as const)
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          return /\b404\b|not found/i.test(msg) ? ("missing" as const) : ("unknown" as const);
        });
      if (verdict === "missing") {
        retireVanishedSession(sessionID, "wait 404");
      } else {
        log(
          "run",
          `wait unavailable for ${sessionID} (${verdict === "exists" ? "engine drift" : "unconfirmed"}) — poll/watchdog take over`,
        );
      }
      return;
    }
    if (!state.running[sessionID] && !state.queued[sessionID]) return;
    await new Promise((r) => setTimeout(r, WAIT_REARM_MS));
  }
}

// ---- v2 session-log cursor (dormant plumbing) -----------------------------
//
// The engine keeps a DURABLE per-session event log
// (GET /api/experimental/session/{id}/log) with an aggregate-seq cursor.
// On this build the head cursor works but `follow=true` streams nothing, so
// the recorder still owns catch-up — we only TRACK the head (cheap, on
// adopt/reconnect) so swapping to cursor-based catch-up later is a channel
// change, not a redesign.
const logHeadSeq = new BoundedMap<string, number>(256, "logHeadSeq", sessionInUse);

function noteLogHead(sessionID: string) {
  if (!sessionID || isDraftSession(sessionID)) return;
  void api
    .sessionLogHead(sessionID)
    .then((seq) => {
      if (seq === null || logHeadSeq.get(sessionID) === seq) return;
      logHeadSeq.set(sessionID, seq);
      log("sse", `log head ${sessionID}: ${seq}`);
    })
    .catch(() => undefined);
}

// ---- lifecycle ----------------------------------------------------------

let started = false;
const pendingEvents: V2Event[] = [];
let eventFlushTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Event types that only advance an in-flight stream. With streaming turned
 * down (see `streamMode`) a batch made purely of these is applied to state but
 * NOT emitted to React — no transcript repaint, no markdown re-parse, no scroll
 * churn. The text still arrives whole on `*.ended` (and via the run-end history
 * settle), so this trades token-by-token animation for a calmer render.
 */
const QUIET_EVENT_TYPES = new Set<string>([
  "session.text.delta",
  "session.reasoning.delta",
  "session.tool.input.delta",
]);

function isQuietBatch(events: V2Event[]): boolean {
  return events.length > 0 && events.every((e) => QUIET_EVENT_TYPES.has(e.type));
}

/**
 * Relaxed mode: coalesce quiet batches into one commit every RELAXED_NOTIFY_MS
 * instead of 16ms, so text still advances visibly without a render per token.
 */
const RELAXED_NOTIFY_MS = 200;
let relaxedNotifyTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRelaxedNotify() {
  if (relaxedNotifyTimer) return;
  relaxedNotifyTimer = setTimeout(() => {
    relaxedNotifyTimer = null;
    emit();
  }, RELAXED_NOTIFY_MS);
}

function cancelRelaxedNotify() {
  if (relaxedNotifyTimer) {
    clearTimeout(relaxedNotifyTimer);
    relaxedNotifyTimer = null;
  }
}

function enqueueEvent(event: V2Event) {
  pendingEvents.push(event);
  if (eventFlushTimer) return;
  eventFlushTimer = setTimeout(() => {
    eventFlushTimer = null;
    const events = pendingEvents.splice(0, pendingEvents.length);
    const quiet = isQuietBatch(events);
    const mode = getPrefs().streamMode;
    // `full` notifies every batch; `relaxed`/`off` hold quiet batches back
    // (relaxed flushes on a slower timer, off waits for a part boundary).
    const silent = quiet && mode !== "full";
    if (quiet && mode === "relaxed") scheduleRelaxedNotify();
    else if (!quiet) cancelRelaxedNotify();
    batchState(() => {
      for (const item of events) {
        // One poisoned event (malformed payload, engine surprise) must not
        // kill the REST of the batch — the stream would silently lose every
        // event after it until the next 16ms window.
        try {
          handleEvent(item);
        } catch (err) {
          console.warn("event handler failed:", item.type, err);
        }
      }
    }, silent);
  }, 16);
}

const HEALTH_RECHECK_MS = 5_000;
let healthProbeSeq = 0;
let connectionListenersInstalled = false;
let lastResumeAt = 0;

/**
 * Page return (visible tab, bfcache restore, online): reconnect the stream
 * and refetch every mounted pane, the session list, the queues and replay at
 * once in parallel; repeated return signals inside 1s collapse into one.
 */
export function resumeConnection(): void {
  const now = Date.now();
  if (now - lastResumeAt < 1_000) return;
  lastResumeAt = now;
  // Do not tear down a still-open stream that received bytes in the last
  // 16 s; a closed/dead socket (or one silent for >=16 s / never connected)
  // reconnects (or wakes the backoff wait) as before.
  if (!state.connected || !(sseByteAgeMs() < 16_000)) reconnectEventsNow();
  void verifyUnconfirmedSends();
  void refreshSessions();
  void refreshQueues();
  const paneSessions = new Set<string>();
  for (const pane of state.panes) {
    if (pane.sessionID && !isDraftSession(pane.sessionID)) paneSessions.add(pane.sessionID);
  }
  if (state.currentSessionID && !isDraftSession(state.currentSessionID)) paneSessions.add(state.currentSessionID);
  for (const sid of paneSessions) void loadMessages(sid, { after: nowTick() });
  for (const sid of replayTargets()) void fetchReplay(sid);
}

function connectionDown(): boolean {
  return !state.serviceOK || !state.connected || state.streamFailed;
}

/**
 * One health probe. Results are latest-wins: a probe started before a stream
 * opened (or before a newer probe) must not resurrect stale failure state.
 */
async function probeService(): Promise<boolean> {
  const seq = ++healthProbeSeq;
  try {
    const h = await api.health();
    if (seq !== healthProbeSeq) return h.ok;
    if (h.ok) {
      const wasDown = !state.serviceOK;
      setState({ serviceOK: true });
      if (wasDown) {
        void refreshSessions();
        void refreshQueues();
        for (const sid of watchedSessionIDs()) {
          if (isDraftSession(sid)) continue;
          void loadSessionDetail(sid, { after: nowTick() });
          void loadMessages(sid, { after: nowTick() });
          void fetchReplay(sid);
        }
      }
      if (!state.connected) reconnectEventsNow();
    } else {
      setState({ serviceOK: false });
    }
    return h.ok;
  } catch {
    if (seq === healthProbeSeq) setState({ serviceOK: false });
    return false;
  }
}

/** Manual retry from the reconnect strip (and programmatic nudge). */
export function retryConnection(): void {
  void probeService();
  void verifyUnconfirmedSends();
  reconnectEventsNow({ force: true });
}

function installConnectionListeners(): void {
  if (connectionListenersInstalled || typeof window === "undefined") return;
  connectionListenersInstalled = true;
  const wake = () => {
    if (!connectionDown()) return;
    void probeService();
  };
  window.addEventListener("online", () => {
    if (document.hidden) return;
    resumeConnection();
    wake();
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      resumeConnection();
      wake();
    });
  }
  window.addEventListener("pageshow", (event) => {
    if (!(event as PageTransitionEvent).persisted || document.hidden) return;
    resumeConnection();
    wake();
  });
}

export function startStore() {
  if (started) return;
  started = true;
  log("boot", "start");
  subscribeLimitsState(() => reconcileSuppressedLimitErrors());
  reconcileSuppressedLimitErrors();
  restoreDraftCleanups();
  log("boot", `build pending-panel-v6`);
  if (typeof window !== "undefined") {
    const syncLocation = () => {
      const sessionID = sessionIDFromLocation();
      if (sessionID) {
        void selectSession(sessionID, { history: "none" });
      } else if (isNewSessionRoute()) {
        // /new-session is the free draft — nothing is created until the first
        // message is sent (materializeDraft). A ?workspace= on the URL (from a
        // refresh or a middle-click new tab) binds the draft to that directory.
        startDraftSession(newSessionWorkspaceFromLocation());
        void reopenLastSession().catch(() => undefined); // no-op while draft holds
      } else {
        void selectSession(null, { history: "none" });
        void reopenLastSession();
      }
    };
    window.addEventListener("popstate", syncLocation);
    // Restore pinned splits immediately (validated after sessions load).
    const restored = loadSplits();
    if (restored.length > 0) setState({ panes: [{ id: MAIN_PANE, sessionID: null }, ...restored] });
    // Load the machine list, moved marks and every online machine's sessions
    // before syncing a deep link, so /session/<id> resolves to the owning
    // machine on the first attempt. Unpaired: one machine-list request plus
    // the exact same local session refresh as before.
    void (async () => {
      await ensureMachines();
      loadMachineSessionCache();
      pruneMachineSessionCaches();
      applyMergedSessions();
      if (getMachinesSnapshot().paired) await refreshMoved();
      // Await only the local list; each online machine refreshes in the
      // background so a slow peer never holds up opening a deep link.
      await refreshMachineSessionsGuarded("");
      for (const key of onlineRemoteMachineIds()) void refreshMachineSessionsGuarded(key);
      sessionsBootComplete = true;
      applyMergedSessions();
      bootReady = true;
      lastMachineSignature = machineListSignature();
      pruneSplits();
      syncLocation();
    })().catch((err) => {
      sessionsBootComplete = true;
      bootReady = true;
      console.warn("machine boot failed:", err);
      syncLocation();
    });
  } else {
    sessionsBootComplete = true;
    void refreshSessions().then(pruneSplits).catch(() => undefined);
  }
  void refreshQueues();
  // R11b: best-effort update probe at boot — non-blocking, never throws, and
  // SILENT unless a real update is offered (no recurring toast on reload).
  void checkForUpdate({ silent: true });
  // Product notices (announcements + release notes) from the hub, once at boot.
  // Fail-open and silent: nothing renders when the hub is unreachable.
  void checkNotices();
  installConnectionListeners();
  void probeService();
  void connectEvents((env) => enqueueEvent(env.data), {
    onOpen: () => {
      setState({ connected: true, streamFailed: false });
      // The SSE route is served by the proxy even while the engine is down:
      // an open stream proves the stream recovered, not the service. If the
      // service is marked down, confirm with a probe (success clears it).
      if (!state.serviceOK) void probeService();
      void verifyUnconfirmedSends();
      // Retry pending draft-session cleanups through the same verified
      // two-read rule (never an unchecked delete on reconnect).
      for (const sid of draftCleanups.keys()) void checkDraftSessionCleanup(sid);
      void refreshSessions();
      void refreshQueues();
      // Always pull replay after open: events can land between a resume's
      // replay read and the new stream actually opening, and skipping here
      // (the old 2 s resume rule) lost everything in that window until the
      // poll. `since=<lastReplayID>` trims each pull to genuinely unseen
      // events, so this costs one near-empty request per target on reconnect.
      for (const sid of replayTargets()) void fetchReplay(sid);
    },
    onClose: () => {
      const wasConnected = state.connected;
      setState({ connected: false });
      if (wasConnected) {
        // Drop seen while up: a probe + immediate reconnect decide whether
        // this is a real outage; a drop that heals shows nothing.
        void probeService();
      } else {
        // A reconnect attempt failed while already down: confirmed failure.
        setState({ streamFailed: true });
        void probeService();
      }
    },
  }).catch(() => setState({ connected: false, streamFailed: true }));
  startPolling();
}

// ---- scheduled poll fallback --------------------------------------------
//
// The SSE stream is the primary channel and streams character deltas. As a
// safety net (the push channel has proven flaky over the dev proxy in some
// runs), a light poll reconciles the transcript with the service while a
// session is running or has live content, so a finished answer can NEVER be
// lost behind a silent SSE hiccup.
//
// All cadences live in the scheduler (src/lib/scheduler.ts) — LIVE ~2s while
// anything is streaming/queued/pending or the SSE looks stale, IDLE ~12s in
// a visible but quiet tab, HIDDEN ~60s. The old unconditional 2s interval +
// 10s sweeps are gone; the invariants (a missed permission/form event can
// never block an agent unnoticed, a finished answer can never be lost) are
// preserved by the LIVE tier, which is exactly what "SSE dead or busy"
// computes.

function startPolling() {
  startScheduler({
    isBusy: () => {
      const s = state;
      for (const on of Object.values(s.running)) if (on) return true;
      for (const on of Object.values(s.queued)) if (on) return true;
      for (const rows of Object.values(s.pending)) if (rows.length > 0) return true;
      return s.live.length > 0;
    },
    isSseStale: sseStale,
  });
  // Transcript reconcile: no-op for free in IDLE (its target set is empty —
  // sessions with nothing live/queued/pending never fetch).
  registerPoller({
    name: "messages",
    minInterval: 2_000,
    intervals: { live: 2_000, idle: 12_000, hidden: 60_000 },
    run: () => pollOnce(),
  });
  // Permission/form queues: a missed `permission.asked`/`form.created` must
  // never leave an agent blocked unnoticed. With the SSE channel stale this
  // stays at the invariant's ~10s worst case; while healthy it may stretch.
  registerPoller({
    name: "queues",
    minInterval: 10_000,
    intervals: { live: 10_000, idle: 12_000, hidden: 60_000 },
    run: () => refreshQueues(),
  });
  // Session/active sweep: the run-state watchdog that clears stuck
  // running/queued flags lives inside refreshSessions, so it keeps a 10s
  // cadence in LIVE; deep idle stretches it (the sweep fetches the whole
  // session list — its cost is why IDLE must not run it at 10s).
  registerPoller({
    name: "sessions",
    minInterval: 10_000,
    intervals: { live: 10_000, idle: 20_000, hidden: 60_000 },
    run: () => refreshSessions(),
  });
  // Connection recheck: only probes while service/stream is actually down;
  // a healthy connection costs one boolean check, no request.
  registerPoller({
    name: "health",
    minInterval: HEALTH_RECHECK_MS,
    intervals: { live: HEALTH_RECHECK_MS, idle: HEALTH_RECHECK_MS, hidden: HEALTH_RECHECK_MS },
    whenHidden: true,
    run: () => (connectionDown() ? probeService() : undefined),
  });
}

async function reconcileSession(sid: string, historyAsc: MessageInfo[]) {
  // Reconcile every MOUNTED pane (main + splits) — each pane's live projection
  // settles through its own fetch; unmounted sessions are skipped.
  if (!state.panes.some((p) => p.sessionID === sid)) return;
  applyFetchedMessages(sid, historyAsc);
}

let pollInFlight = false;

async function pollOnce() {
  if (pollInFlight) return;
  const sids = new Set<string>();
  // Sessions with undelivered busy-sends reconcile too — attach/drop/hydrate
  // their QueueStrip rows even when nothing else marks them live. These are
  // shown by QueueStrip / the ambient chip, so they stay in scope.
  for (const sid of Object.keys(state.pending)) {
    if ((state.pending[sid]?.length ?? 0) > 0 && !isDraftSession(sid)) sids.add(sid);
  }
  // Sessions this tab SHOWS: mounted panes + the focused session, when they
  // are running (cold-start gap), have live content, or hold a queued flag.
  // Deliberately NOT the engine's whole running set: a session running in
  // another tab used to pull 50 messages into every tab every ~2s — against a
  // busy engine, from every client. Its transcript is reconciled on adopt
  // (loadMessages + fetchReplay), which is exactly when this tab needs it.
  for (const sid of watchedSessionIDs()) {
    if (isDraftSession(sid)) continue;
    if (state.running[sid] || state.queued[sid] || liveForSession(sid).length > 0) sids.add(sid);
  }
  if (sids.size === 0) return;

  pollInFlight = true;
  try {
    for (const sid of sids) {
      const request = beginMessageRequest(sid);
      try {
        const res = await api.messages(sid, 50);
        if (messageRequests.get(sid) !== request) continue;
        pollFailures.delete(sid);
        const before = state.messages[sid]?.length ?? 0;
        const history = [...res.data].reverse();
        await reconcileSession(sid, history);
        const after = state.messages[sid]?.length ?? 0;
        if (after !== before) log("poll", `reconcile ${sid}: ${before} -> ${after} messages`);
        // Inbox reconciliation rides the same tick as the transcript fetch:
        // attach ids to "sending" rows, drop delivered/cancelled ones, and
        // hydrate items queued from elsewhere. The queued flag also covers
        // sessions that only have the header badge so far.
        if ((state.pending[sid]?.length ?? 0) > 0 || state.queued[sid]) {
          await reconcileInbox(sid, history);
        }
      } catch (err) {
        // §8.1: a fetch that keeps failing must not churn forever. A deleted
        // session 404s on every tick while its running flag / live entries /
        // pending rows pin it into the target set (seen live: a probe session
        // deleted mid-run produced a 2s 404 loop that never ended, because
        // retirement only ran on SUCCESSFUL fetches). 404 ⇒ the session is
        // gone — retire immediately; other errors ⇒ retire after three
        // consecutive failures so a dead service can't pin state either.
        const msg = err instanceof Error ? err.message : String(err);
        const f = pollFailures.get(sid) ?? { count: 0 };
        f.count += 1;
        pollFailures.set(sid, f);
        if (msg.includes("404") || f.count >= 3) {
          retireVanishedSession(sid, msg);
          pollFailures.delete(sid);
        }
      }
    }
  } finally {
    pollInFlight = false;
  }
}

/** Consecutive message-fetch failures per session (see pollOnce). */
const pollFailures = new BoundedMap<string, { count: number }>(256, "pollFailures", sessionInUse);

/**
 * A session the engine no longer serves (deleted, or the service lost it):
 * drop every client-side pin — running/queued flags, live projection,
 * pending inbox rows, replay cursor — so the poll target set actually
 * shrinks instead of looping on 404s forever.
 */
function retireVanishedSession(sessionID: string, reason: string) {
  log("poll", `retiring vanished session ${sessionID} (${reason})`);
  const running = { ...state.running };
  delete running[sessionID];
  const queued = { ...state.queued };
  delete queued[sessionID];
  const pending = { ...state.pending };
  delete pending[sessionID];
  seenExecution.delete(sessionID);
  lastRunEnd.delete(sessionID);
  lastLiveSignal.delete(sessionID);
  lastReplayID.delete(sessionID);
  const drainTimer = queueDrainTimers.get(sessionID);
  if (drainTimer) {
    clearTimeout(drainTimer);
    queueDrainTimers.delete(sessionID);
  }
  setState({
    running,
    queued,
    pending,
    live: state.live.filter((a) => a.sessionID !== sessionID),
  });
  clearPersistedLive(sessionID);
  pollFailures.delete(sessionID);
  clearLiveSnapshotState(sessionID);
  forgetDraftSession(sessionID);
  undoRestores.delete(sessionID);
}

// ---- actions ------------------------------------------------------------

/** Ask any mounted ShellPanel to open/focus (see State.shellPanelTick). */
export function requestShellPanel(machine?: string | null | undefined) {
  setState({
    shellPanelTick: state.shellPanelTick + 1,
    shellPanelMachine: machine === undefined ? getFocusedMachine() : machine,
  });
}

/** Fire a one-shot UI open request (see State.uiSignals). */
export function signalUI(key: keyof UiSignals) {
  if (key === "runsDialog") {
    setState({ runsPanelOpen: true, uiSignals: { ...state.uiSignals, [key]: state.uiSignals[key] + 1 } });
    return;
  }
  setState({ uiSignals: { ...state.uiSignals, [key]: state.uiSignals[key] + 1 } });
}

export function openRunsPanel() {
  setState({ runsPanelOpen: true, uiSignals: { ...state.uiSignals, runsDialog: state.uiSignals.runsDialog + 1 } });
}

export function closeRunsPanel() {
  if (!state.runsPanelOpen) return;
  setState({ runsPanelOpen: false });
}

/** Ask the MCP servers surface to open (see State.uiSignals). */
export function openMcpServers() { signalUI("mcp"); }

/** Ask the debug/diagnostics panel to open (see State.uiSignals). */
export function openDebug() { signalUI("debug"); }

/** Ask the device-pairing dialog to open (see State.uiSignals). */
export function openPair() { signalUI("pair"); }

/** Ask the R11 session-list dialog to open (see State.uiSignals). */
export function openSessionList() { signalUI("sessionList"); }

/** Ask the R11 open / recents picker to open (see State.uiSignals). */
export function openOpenPicker() { signalUI("openPicker"); }

/** Wave 6 — open the one folder picker (new chat / move / split). */
export function openFolderPicker(opts: Omit<FolderPickerRequest, "tick"> = {}) {
  const tick = (state.folderPicker?.tick ?? 0) + 1;
  setState({ folderPicker: { ...opts, tick } });
}

/** Close the folder picker (no-op when already closed). */
export function closeFolderPicker() {
  if (!state.folderPicker) return;
  setState({ folderPicker: null });
}

// ---- R11 error details + update notice ------------------------------------
//
// Presentational surfaces whose open state the store owns (AGENTS rule 2).
// `setUpdateNotice` is the raw setter; `checkForUpdate`/`installUpdate`/
// `restartUpdate` drive the update machine through its states.

/** Open the error-details dialog for one error. */
export function openErrorDetails(info: NonNullable<State["errorDetails"]>) {
  setState({ errorDetails: info });
}

export function closeErrorDetails() {
  if (state.errorDetails === null) return;
  setState({ errorDetails: null });
}

/** Drive the app-update notice state machine (null clears it). */
export function setUpdateNotice(info: State["updateNotice"]) {
  setState({ updateNotice: info });
}

// ---- R11b update check / install ------------------------------------------
//
// The engine has no update route; these call the proxy (which probes the npm
// registry and spawns the detached `update` CLI). `checkForUpdate` runs once at
// boot (best-effort) and on Retry; `installUpdate` walks installing → installed;
// `restartUpdate` reuses the existing settings-restart route to apply it.

/**
 * Probe for a newer published version. Sets `checking`, then resolves to one of
 * available / current / unavailable / failed. An offered version the user
 * already skipped (persisted) is suppressed rather than re-shown.
 */
export async function checkForUpdate(opts: { silent?: boolean } = {}) {
  const silent = opts.silent === true;
  setState({ updateNotice: { state: "checking" } });
  try {
    const res = await api.checkWebuiUpdate();
    // Record the raw probe for surfaces that are not the notice card
    // (Settings › About): one machine, one source of truth. It survives the
    // `silent` null-out below because it is a separate slice.
    setState({ updateCheck: res });
    if (res.unavailable) {
      // A failed probe is normal behind a firewall; at boot keep it SILENT so
      // an unreachable registry never raises a toast on every reload.
      setState({
        updateNotice: silent
          ? null
          : { state: "unavailable", currentVersion: res.current, channel: res.channel, error: res.error },
      });
      return;
    }
    if (res.updateAvailable && res.latest) {
      if (getDismissedUpdateVersion() === res.latest) {
        setState({ updateNotice: null });
        return;
      }
      setState({
        updateNotice: {
          state: "available",
          version: res.latest,
          currentVersion: res.current,
          channel: res.channel,
        },
      });
      return;
    }
    setState({
      updateNotice: silent ? null : { state: "current", currentVersion: res.current, channel: res.channel },
    });
  } catch (err) {
    setState({
      updateCheck: null,
      updateNotice: silent ? null : { state: "failed", error: parityError(err) },
    });
  }
}

/** Install the offered version (detached CLI), then prompt for a restart. */
export async function installUpdate() {
  // Prefer the notice's own values; fall back to the last raw probe so a
  // surface that is NOT the card (Settings › About) can offer Update after the
  // card was dismissed or the boot probe was silent.
  const check = state.updateCheck;
  const version = state.updateNotice?.version ?? check?.latest ?? undefined;
  const currentVersion = state.updateNotice?.currentVersion ?? check?.current;
  const channel = state.updateNotice?.channel ?? check?.channel;
  // The detached CLI `update` only applies on a PUBLISHED install; a dev
  // checkout / compiled binary logs and exits without changing the running
  // version. Say so instead of claiming an install that did not happen.
  if (channel && channel !== "published") {
    setState({
      updateNotice: {
        state: "failed",
        version,
        currentVersion,
        channel,
        error: `self-update applies only to a published install — this is a ${channel} build; update it manually`,
      },
    });
    return;
  }
  setState({ updateNotice: { state: "installing", version, currentVersion, channel } });
  try {
    await api.installWebuiUpdate();
    setState({ updateNotice: { state: "installed", version, currentVersion, channel } });
  } catch (err) {
    setState({ updateNotice: { state: "failed", version, channel, error: parityError(err) } });
  }
}

/** Restart to apply an installed update (reuses the settings-restart route). */
export async function restartUpdate() {
  try {
    await api.webuiRestart();
  } catch {
    /* the socket drops during a restart — a dropped response is the expected result */
  }
}

// ---- Product notices (announcements + release notes) ----------------------
//
// One best-effort fetch at boot of the proxy's cached hub read (announcements +
// the product's release notes). Fail-open: an unreachable hub leaves an empty,
// `unavailable` slice; a notice is a nicety, never a dependency, so nothing here
// ever throws or surfaces an error.

/** Refresh the product-notices slice. Never throws. */
export async function checkNotices() {
  try {
    setState({ notices: await api.webuiNotices() });
  } catch {
    setState({ notices: { announcements: [], versions: [], unavailable: true } });
  }
}

// ---- R11a session search --------------------------------------------------
//
// The engine's session search is GLOBAL (no project/directory scope param), so
// `allProjects` only selects whether the DISPLAY is scoped client-side. The
// dialog debounces and calls `searchSessions`; below 2 chars it clears.

/** Server-side session search for the session-list dialog. */
export async function searchSessions(query: string, allProjects: boolean) {
  const q = query.trim();
  if (q.length < 2) {
    setState({ sessionSearch: { query: "", allProjects, results: null, searching: false } });
    return;
  }
  setState({ sessionSearch: { query: q, allProjects, results: null, searching: true } });
  try {
    await ensureMachines();
    const targets: Array<{ key: string; machine: string | null }> = [
      { key: "", machine: null },
      ...onlineRemoteMachineIds().map((id) => ({ key: id, machine: id })),
    ];
    const settled = await Promise.allSettled(
      targets.map(async (t) => ({
        target: t,
        res: await api.listSessions({ search: q, limit: 100, machine: t.machine }),
      })),
    );
    // A newer search superseded this one — drop the stale response.
    if (state.sessionSearch.query !== q || state.sessionSearch.allProjects !== allProjects) return;
    let anyOk = false;
    const grouped = new Map<string, Array<{ key: string; row: SessionInfo }>>();
    for (const item of settled) {
      if (item.status !== "fulfilled") {
        console.warn("searchSessions machine failed:", item.reason);
        continue;
      }
      anyOk = true;
      const { target, res } = item.value;
      for (const raw of res.data ?? []) {
        const row = decorateSession(raw, target.key);
        const list = grouped.get(row.id);
        if (list) list.push({ key: target.key, row });
        else grouped.set(row.id, [{ key: target.key, row }]);
      }
    }
    if (!anyOk) throw new Error("all machines failed");
    const results = [...grouped.entries()]
      .map(([id, entries]) => {
        const picked = pickSessionRow(id, entries);
        // Learned search owner: the winning row's machine (null = local).
        noteSessionMachine(id, picked.key === "" ? null : picked.key);
        return picked.row;
      })
      .sort((a, b) => b.time.updated - a.time.updated);
    setState({ sessionSearch: { ...state.sessionSearch, results, searching: false } });
  } catch (err) {
    console.warn("searchSessions failed:", err);
    if (state.sessionSearch.query !== q) return;
    setState({ sessionSearch: { ...state.sessionSearch, results: null, searching: false } });
  }
}

/** Flip the session-list search scope between this project and all projects. */
export function toggleSessionSearchAllProjects() {
  setState({ sessionSearch: { ...state.sessionSearch, allProjects: !state.sessionSearch.allProjects } });
}

/** Clear the session-search slice (on dialog close / explicit clear). */
export function clearSessionSearch() {
  const s = state.sessionSearch;
  if (s.query === "" && s.results === null && !s.searching) return;
  setState({ sessionSearch: { ...s, query: "", results: null, searching: false } });
}

/**
 * R11a — delete a session: drop it, close its tab, leave it if focused, refresh.
 * (The sidebar row action calls the api directly; this is the shared action the
 * session-list dialog uses so pin/tab state stays consistent.)
 */
export async function deleteSession(sessionID: string) {
  try {
    await api.deleteSession(sessionID);
    clearLiveSnapshotState(sessionID);
    forgetDraftSession(sessionID);
    removeSessionTab(sessionID);
    if (state.currentSessionID === sessionID) void selectSession(null);
    await refreshSessions();
  } catch (err) {
    console.warn("deleteSession failed:", err);
  }
}

// ---- parity surfaces ------------------------------------------------------
// P2 diff viewer, P6 prompt stash, P3 worktrees, P4 plugins. Each surface is
// presentational; these actions own every side effect (AGENTS rule 2) so the
// units stay wrappable and testable.

function parityError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The diff slice for a session (never undefined — an empty default is fine). */
export function diffStateFor(sessionID: string | null | undefined): SessionDiffState {
  if (!sessionID) return emptyDiffState();
  return state.diffs[sessionID] ?? emptyDiffState();
}

function patchDiff(sessionID: string, patch: Partial<SessionDiffState>) {
  const prev = state.diffs[sessionID] ?? emptyDiffState();
  setState({ diffs: { ...state.diffs, [sessionID]: { ...prev, ...patch } } });
}

/** The directory a session runs in — what the location-scoped routes take (and
 * where the worktree calls resolve the owning project from). */
export function sessionDirectory(sessionID: string | null | undefined): string | null {
  if (!sessionID) return null;
  return (
    state.sessionDetails[sessionID]?.location?.directory ??
    state.sessions.find((s) => s.id === sessionID)?.location?.directory ??
    null
  );
}

export function openDiffViewer(sessionID: string) {
  const slice = state.diffs[sessionID];
  setState({ diffViewerSessionID: sessionID });
  void loadSessionDiff(sessionID, slice?.source ?? "turn");
  void loadDiffBranches(sessionID);
}

export function closeDiffViewer() {
  if (state.diffViewerSessionID === null) return;
  const sessionID = state.diffViewerSessionID;
  setState({ diffViewerSessionID: null });
  // Clear the remembered base override on close; reopen defaults to the engine's.
  if (state.diffs[sessionID]) patchDiff(sessionID, { baseRef: null });
}

export function setDiffSource(sessionID: string, source: DiffSource) {
  if ((state.diffs[sessionID]?.source ?? "turn") === source) return;
  patchDiff(sessionID, { source });
  void loadSessionDiff(sessionID, source);
}

export function setDiffSelectedFile(sessionID: string, file: string | null) {
  if ((state.diffs[sessionID]?.selectedFile ?? null) === file) return;
  patchDiff(sessionID, { selectedFile: file });
}

/** Local-only review marker — the list is never sent to the engine. */
export function setDiffReviewed(sessionID: string, file: string, reviewed: boolean) {
  const prev = state.diffs[sessionID] ?? emptyDiffState();
  if (prev.reviewed.includes(file) === reviewed) return;
  patchDiff(sessionID, {
    reviewed: reviewed
      ? [...prev.reviewed, file]
      : prev.reviewed.filter((f) => f !== file),
  });
}

/** R7 — pick the base branch the "branch" diff compares against. */
export function setDiffBase(sessionID: string, branch: string | null) {
  if ((state.diffs[sessionID]?.baseRef ?? null) === branch) return;
  patchDiff(sessionID, { baseRef: branch });
  void loadSessionDiff(sessionID);
}

/** R7 — branch names for the base picker (empty on any failure). */
export async function loadDiffBranches(sessionID: string) {
  if (isDraftSession(sessionID)) return;
  const location = sessionDirectory(sessionID);
  const machine = machineOfSession(sessionID);
  try {
    const res = await api.vcsBranches({
      location: location ? { directory: location, machine } : { machine },
    });
    patchDiff(sessionID, { branches: res.data });
  } catch { patchDiff(sessionID, { branches: [] }); }
}

/** R6 — open the session timeline overlay. */
export function openTimeline(sessionID: string) { setState({ timelineSessionID: sessionID }); }
export function closeTimeline() { if (state.timelineSessionID === null) return; setState({ timelineSessionID: null }); }

/**
 * Load one diff source for a session. "turn" is the engine's own turn scoping
 * (idle marker to idle marker, so steered prompts belong to one turn);
 * "working"/"branch" go through the location-scoped vcs diff.
 */
export async function loadSessionDiff(sessionID: string, source?: DiffSource) {
  if (isDraftSession(sessionID)) return;
  const prev = state.diffs[sessionID] ?? emptyDiffState();
  const mode = source ?? prev.source;
  const location = sessionDirectory(sessionID);
  const diffMachine = machineOfSession(sessionID);
  patchDiff(sessionID, { source: mode, loading: true, error: null });
  try {
    let files: FileDiffInfo[];
    let base: VcsBase | null = null;
    if (mode === "turn") {
      // Ask for the same bounded context as the vcs sources: the engine's
      // default here is a FULL-FILE patch (192 KB for a 4.5k-line file).
      const res = await api.sessionDiff(sessionID, {
        context: String(VCS_DIFF_CONTEXT_LINES),
      });
      files = res.data;
    } else {
      if (mode === "branch") {
        base =
          (await api
            .vcsBase(location ? { directory: location, machine: diffMachine } : { machine: diffMachine })
            .then((r) => r.data)
            .catch(() => null)) ?? null;
      }
      const chosenBase = state.diffs[sessionID]?.baseRef ?? null;
      const res = await api.vcsDiff(
        mode,
        location ? { directory: location, machine: diffMachine } : { machine: diffMachine },
        VCS_DIFF_CONTEXT_LINES,
        chosenBase ?? base?.ref ?? null,
      );
      files = res.data;
    }
    const current = state.diffs[sessionID] ?? emptyDiffState();
    // Keep the selection when it still exists; otherwise jump to the first file.
    const selected =
      current.selectedFile && files.some((f) => f.file === current.selectedFile)
        ? current.selectedFile
        : (files[0]?.file ?? null);
    patchDiff(sessionID, {
      files,
      base,
      loading: false,
      error: null,
      selectedFile: selected,
      tick: current.tick + 1,
    });
  } catch (err) {
    patchDiff(sessionID, { loading: false, error: parityError(err) });
  }
}

/** P6 — the prompt stash replaces the composer while open. */
export function openStashPanel() {
  if (state.stashPanelOpen) return;
  setState({ stashPanelOpen: true });
}

export function closeStashPanel() {
  if (!state.stashPanelOpen) return;
  setState({ stashPanelOpen: false });
}

/**
 * Hand stashed text to the composer. The composer owns its buffer, so the
 * store is the only cross-component channel — the same one-shot pattern as
 * `revertPrompt` (`store.ts` field, consumed by the Composer effect).
 */
export function requestStashPrompt(text: string) {
  setState({ stashPrompt: text, stashPanelOpen: false });
}

/** Consume the one-shot stash text; returns null when there is nothing. */
export function consumeStashPrompt(): string | null {
  const text = state.stashPrompt;
  if (text === null) return null;
  setState({ stashPrompt: null });
  return text;
}

/** Re-read the persisted stash (cheap; the store is the only cache). */
export function refreshStash() {
  setState({ stashEntries: listStash() });
}

/** Stash the composer's current text (empty text is a no-op). */
export function stashPromptText(text: string) {
  if (!text.trim()) return;
  setState({ stashEntries: pushStash(text) });
}

/** Identify a stash entry within the list (identity, else value+timestamp). */
function stashIndexOf(entries: StashEntry[], entry: StashEntry): number {
  const byIdentity = entries.indexOf(entry);
  if (byIdentity !== -1) return byIdentity;
  return entries.findIndex(
    (e) => e.timestamp === entry.timestamp && e.text === entry.text,
  );
}

/** Pop a specific entry (not necessarily the newest) back into the composer. */
export function stashPopEntry(entry: StashEntry) {
  const index = stashIndexOf(state.stashEntries, entry);
  const next = index === -1 ? listStash() : removeStash(index);
  setState({ stashEntries: next, stashPrompt: entry.text, stashPanelOpen: false });
}

export function stashDeleteEntry(entry: StashEntry) {
  const index = stashIndexOf(state.stashEntries, entry);
  setState({ stashEntries: index === -1 ? listStash() : removeStash(index) });
}

/** Machine for a location-less action on the current session or draft. */
function currentActionMachine(): string | null | undefined {
  const sid = state.currentSessionID;
  if (!sid) return null;
  return isDraftSession(sid) ? rememberedNewSessionMachine() : machineOfSession(sid);
}

const UNKNOWN_OWNER_MESSAGE = "Session owner is unknown; cannot run this action.";

/** Reject an unknown owner instead of silently falling back to this machine. */
function requireActionMachine(machine: string | null | undefined): string | null {
  if (machine === undefined) throw new Error(UNKNOWN_OWNER_MESSAGE);
  return machine;
}

/** P3 — the directory worktree actions target (explicit, else the focused session). */
function worktreeDirectory(): string | null {
  return state.worktreesDirectory ?? sessionDirectory(state.currentSessionID);
}

export async function loadWorktrees(directory?: string | null, explicitMachine?: string | null) {
  const dir = directory ?? worktreeDirectory();
  setState({
    worktreesBusy: true,
    worktreesError: null,
    worktreesDirectory: dir,
  });
  try {
    // A provided-but-undefined second argument means an explicitly unknown
    // owner (e.g. a pane with no resolved owner); omit arguments to focus.
    const machine = requireActionMachine(
      arguments.length >= 2 ? explicitMachine : currentActionMachine(),
    );
    const res = await api.worktreeList(
      dir ? { directory: dir, machine } : { machine },
    );
    // `Worktree.List` is a bare array, but guard anyway: a shape change must
    // degrade to "no worktrees", never crash the panel that renders it.
    setState({ worktrees: Array.isArray(res) ? res : [], worktreesBusy: false });
  } catch (err) {
    setState({ worktreesBusy: false, worktreesError: parityError(err) });
  }
}

/**
 * R6 — load year-to-date aggregate stats for the stats surface. `tools: "none"`
 * keeps the payload small; the range and timezone match the engine's calendar.
 */
export async function loadStats() {
  const now = new Date();
  const from = new Date(now.getFullYear(), 0, 1);
  setState({ statsLoading: true, statsError: null });
  try {
    // The engine wants integer epoch-MILLISECONDS as strings (ISO-8601 → 500;
    // epoch-seconds → a silently zeroed response). Verified live.
    const data = await api.sessionStats({ from: String(from.getTime()), to: String(now.getTime()), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, tools: "none" });
    setState({ statsData: data, statsLoading: false });
  } catch (err) { setState({ statsLoading: false, statsError: parityError(err) }); }
}

/**
 * Create a worktree. This runs the project's setup script, which can take
 * minutes — the caller shows progress and must not block on it.
 */
export async function createWorktree(
  input: WorktreeCreateInput,
  explicitDirectory?: string | null,
  explicitMachine?: string | null,
) {
  const dir = explicitDirectory ?? worktreeDirectory();
  setState({ worktreesBusy: true, worktreesError: null });
  try {
    const machine = requireActionMachine(
      arguments.length >= 3 ? explicitMachine : currentActionMachine(),
    );
    await api.worktreeCreate(input, dir ? { directory: dir, machine } : { machine });
    setState({ worktreesBusy: false });
    await loadWorktrees(dir, machine);
    // The managed inventory changed — realign the sidebar's workspace groups.
    void refreshSessions();
  } catch (err) {
    setState({ worktreesBusy: false, worktreesError: parityError(err) });
  }
}

/**
 * R11a — inline worktree creation for the open picker (v2 `ctrl+n`). The engine
 * fills defaults from the location's strategy; the caller passes the drilled
 * project directory explicitly.
 */
export async function createWorktreeForDirectory(directory: string, explicitMachine?: string | null) {
  setState({ worktreesDirectory: directory, worktreesBusy: true, worktreesError: null });
  try {
    const machine = requireActionMachine(
      arguments.length >= 2 ? explicitMachine : currentActionMachine(),
    );
    await api.worktreeCreate({}, { directory, machine });
    setState({ worktreesBusy: false });
    await loadWorktrees(directory, machine);
    void refreshSessions();
  } catch (err) {
    setState({ worktreesBusy: false, worktreesError: parityError(err) });
  }
}

export async function removeWorktree(
  input: WorktreeRemoveInput,
  explicitDirectory?: string | null,
  explicitMachine?: string | null,
) {
  const dir = explicitDirectory ?? worktreeDirectory();
  setState({ worktreesBusy: true, worktreesError: null });
  try {
    const machine = requireActionMachine(
      arguments.length >= 3 ? explicitMachine : currentActionMachine(),
    );
    await api.worktreeRemove(input, dir ? { directory: dir, machine } : { machine });
    setState({ worktreesBusy: false });
    await loadWorktrees(dir, machine);
    void refreshSessions();
  } catch (err) {
    setState({ worktreesBusy: false, worktreesError: parityError(err) });
  }
}

/** Rediscover worktrees and reconcile the shared project inventory. */
export async function refreshWorktrees(explicitDirectory?: string | null, explicitMachine?: string | null) {
  const dir = explicitDirectory ?? worktreeDirectory();
  setState({ worktreesBusy: true, worktreesError: null });
  try {
    const machine = requireActionMachine(
      arguments.length >= 2 ? explicitMachine : currentActionMachine(),
    );
    await api.worktreeRefresh(dir ? { directory: dir, machine } : { machine });
    setState({ worktreesBusy: false });
    await loadWorktrees(dir, machine);
    void refreshSessions();
  } catch (err) {
    setState({ worktreesBusy: false, worktreesError: parityError(err) });
  }
}

/**
 * Move a session into a directory. Promoted out of the composer's MovePicker
 * so every "which directory is this session in" surface shares one action.
 */
export async function moveSessionToDirectory(sessionID: string, directory: string) {
  await api.moveSession(sessionID, directory);
  await loadSessionDetail(sessionID, { after: nowTick() });
  await refreshSessions();
}

// ---- P4 plugins ----------------------------------------------------------

export async function loadPlugins() {
  const dir = sessionDirectory(state.currentSessionID);
  setState({ pluginsBusy: "load", pluginsError: null });
  try {
    const machine = requireActionMachine(currentActionMachine());
    const res = await api.pluginList(dir ? { directory: dir, machine } : { machine });
    setState({ plugins: res.data, pluginsBusy: null });
  } catch (err) {
    setState({ pluginsBusy: null, pluginsError: parityError(err) });
  }
}

/** Check one package (by target) or every package plugin for updates. */
export async function checkPlugins(target?: string | null) {
  const dir = sessionDirectory(state.currentSessionID);
  // Encode the target in the busy key so the row that started the action owns
  // the spinner (``check:<target>``); a whole-catalog check stays bare.
  setState({ pluginsBusy: target ? `check:${target}` : "check", pluginsError: null });
  try {
    const machine = requireActionMachine(currentActionMachine());
    const res: PluginCheckResult = await api.pluginCheck(
      target ?? null,
      dir ? { directory: dir, machine } : { machine },
    );
    setState({ plugins: res.data, pluginsBusy: null });
  } catch (err) {
    setState({ pluginsBusy: null, pluginsError: parityError(err) });
  }
}

/**
 * Update the given package targets, wait for activation to settle, then
 * re-read the catalog (activation completion does NOT mean success — the
 * list's `state` is the authority).
 */
export async function updatePlugins(targets: string[]) {
  // A single target names its row; a batch is a whole-catalog action.
  setState({
    pluginsBusy: targets.length === 1 ? `update:${targets[0]}` : "update",
    pluginsError: null,
  });
  try {
    const dir = sessionDirectory(state.currentSessionID);
    const machine = requireActionMachine(currentActionMachine());
    const location = dir ? { directory: dir, machine } : { machine };
    await api.pluginUpdate(targets, location);
    await api.pluginAwaitActivation(location).catch(() => undefined);
    const res = await api.pluginList(location);
    setState({ plugins: res.data, pluginsBusy: null });
  } catch (err) {
    setState({ pluginsBusy: null, pluginsError: parityError(err) });
  }
}

// ---- P4 permission rules -------------------------------------------------

/**
 * Replace a session's permission ruleset (replace semantics, not a merge) and
 * re-read the session so the editor shows the engine's authoritative order.
 */
export async function updateSessionPermissionRules(
  sessionID: string,
  permissions: PermissionRuleset,
) {
  await api.sessionPermissionRules(sessionID, permissions);
  await loadSessionDetail(sessionID, { after: nowTick() });
}

/** P4 — the project's saved ("always allow") permissions. */
export async function listSavedPermissions(
  projectID?: string,
): Promise<PermissionSavedInfo[]> {
  const res = await api.permissionSavedList(projectID);
  return res.data;
}

export async function deleteSavedPermission(id: string) {
  await api.permissionSavedDelete(id);
}

/** Mobile sidebar drawer — open/close/toggle (no-op on desktop). */
export function setMobileSidebarOpen(open: boolean) {
  if (state.mobileSidebarOpen === open) return;
  setState({ mobileSidebarOpen: open });
}

export function openMobileSidebar() {
  setMobileSidebarOpen(true);
}

export function closeMobileSidebar() {
  setMobileSidebarOpen(false);
}

/** Persisted RunsPanel cursor — see State.runsSelection. */
export interface RunsSelection {
  section: "subagents" | "shells";
  /** Highlighted subagent, tracked by ID (indexes shift with sort order). */
  subID: string | null;
  /** Highlighted shell/PTY row. */
  shellIndex: number;
}

/** RunsPanel writes its cursor through on every selection change. */
export function setRunsSelection(sel: RunsSelection) {
  setState({ runsSelection: sel });
}

/** Subagent pages gate the composer behind an "Enter to message" hint. */
export function revealSubagentComposer() {
  if (state.subagentComposerOpen) return;
  setState({ subagentComposerOpen: true });
}

/** Composer takes ownership of /undo's restored text. */
export function consumeRevertPrompt(): string | null {
  const value = state.revertPrompt;
  if (state.revertPrompt !== null || state.revertFiles.length > 0) {
    setState({ revertPrompt: null, revertFiles: [] });
  }
  return value;
}

/** Child/subagent sessions of the given parent, oldest first (id breaks ties). */
export function childSessionsOf(sessions: SessionInfo[], parentID: string): SessionInfo[] {
  return sessions
    .filter((s) => s.parentID === parentID)
    .sort((a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id));
}

/**
 * Tab-title liveness (mirrors Sidebar's subagent pulse and the "live =
 * running OR queued" idiom everywhere else): true when the session itself
 * OR any of its child/subagent sessions is running or queued. Deliberately
 * a cheap scan over the session list + two record lookups per child — safe
 * to run from a selector on every store change.
 */
export function sessionOrSubagentsLive(s: State, id: string | null | undefined): boolean {
  if (!id) return false;
  if (s.running[id] || s.queued[id]) return true;
  for (const child of s.sessions) {
    if (child.parentID === id && (s.running[child.id] || s.queued[child.id])) return true;
  }
  return false;
}

/**
 * TUI messagesBeforeRevert: with a staged revert the transcript is cut at
 * the revert message (exclusive) — the service still returns full history.
 */
export function applyRevertView<T extends { id: string }>(messages: T[], revertMessageID?: string): T[] {
  if (!revertMessageID) return messages;
  const index = messages.findIndex((m) => m.id === revertMessageID);
  return index === -1 ? messages : messages.slice(0, index);
}

/**
 * The authoritative revert view cut per session (see State.revertMarkers).
 * Undefined (never touched) → fall back to the fetched session detail so a
 * page load mid-staged-undo still cuts; any event or local action owns it
 * from then on.
 */
export function revertMarkerFor(s: State, sessionID: string, detail?: SessionInfo): string | undefined {
  const marker = s.revertMarkers[sessionID];
  if (marker !== undefined) return marker ?? undefined;
  const d = detail ?? s.sessionDetails[sessionID];
  return (d as { revert?: { messageID?: string } } | undefined)?.revert?.messageID;
}

function setRevertMarker(sessionID: string, messageID: string | null) {
  if (state.revertMarkers[sessionID] === messageID) return;
  setState({ revertMarkers: { ...state.revertMarkers, [sessionID]: messageID } });
}

/**
 * A prompt commit-consumes a staged revert engine-side (verified: sending a
 * prompt with a staged revert fires `session.revert.committed` and shrinks
 * history). Apply the local cut BEFORE the prompt goes out so the send never
 * races the async detail refresh (the stale-detail race that made an edited
 * message show twice, old and new). The marker itself stays SET until the
 * engine's `session.revert.committed` event lands — it remains a correct
 * view cut the whole time, and clearing it early would let a pre-commit
 * refetch flash the old turns back in.
 */
function commitRevertOptimistically(sessionID: string) {
  const revertID = revertMarkerFor(state, sessionID);
  if (!revertID) return;
  const truncated = applyRevertView(state.messages[sessionID] ?? [], revertID);
  setState({ messages: { ...state.messages, [sessionID]: truncated } });
}

/**
 * Find which machine owns a session id (deep link). Ask this machine first —
 * its copy wins unless marked moved away; only then ask online paired
 * machines (the moved-away destination first). Returns undefined for none.
 */
async function probeSessionOwner(sessionID: string): Promise<string | null | undefined> {
  const snap = getMachinesSnapshot();
  if (!snap.paired) return undefined;
  const mark = getMovedMarks()[sessionID];
  const localMovedAway = !!mark?.movedTo;
  if (!localMovedAway) {
    try {
      const res = await withTimeout(api.getSession(sessionID, null), 4_000);
      if (res?.data?.id === sessionID) return null;
    } catch {
      /* no local copy */
    }
  }
  const remotes = [...snap.machines].sort(
    (a, b) => Number(b.id === mark?.movedTo) - Number(a.id === mark?.movedTo),
  );
  for (const m of remotes) {
    if (!m.online) continue;
    try {
      const res = await withTimeout(api.getSession(sessionID, m.id), 4_000);
      if (res?.data?.id === sessionID) return m.id;
    } catch {
      /* not on this machine or unreachable */
    }
  }
  return undefined;
}

export async function selectSession(
  sessionID: string | null,
  options: { history?: "push" | "replace" | "none" } = {},
) {
  log("session", "select", sessionID ?? "null");
  if (options.history !== "none") updateSessionHistory(sessionID, options.history ?? "push");
  // A reconnect can replay events that were already handled before navigation;
  // the newly selected session must be allowed to hydrate from that replay.
  seenEventIDs.clear();
  if (sessionID === DRAFT_SESSION_ID) {
    const nextPanes = withMainPaneSession(DRAFT_SESSION_ID);
    setState({
      currentSessionID: DRAFT_SESSION_ID,
      // Keep streams of sessions still mounted in other panes; drop the rest.
      live: pruneLiveForPanes(nextPanes),
      subagentComposerOpen: false,
      mobileSidebarOpen: false,
      panes: nextPanes,
      focusedPane: MAIN_PANE,
    });
    return;
  }
  const nextPanes = withMainPaneSession(sessionID);
  setState({
    currentSessionID: sessionID,
    // Prune instead of clearing: split panes' live streams survive focus
    // switches; only unmounted sessions' entries go.
    live: pruneLiveForPanes(nextPanes),
    subagentComposerOpen: false,
    // A session pick on mobile dismisses the navigation drawer.
    mobileSidebarOpen: false,
    // Explicit navigation always lands on the routed surface and re-points
    // the main pane — splits keep their pinned sessions untouched.
    panes: nextPanes,
    focusedPane: MAIN_PANE,
    // Stale-hygiene only, and pane-isolated by construction: a session lives
    // in exactly ONE pane, so this touches the incoming session's own flag
    // alone (a genuinely queued run re-sets it from the next engine event).
    queued: sessionID ? { ...state.queued, [sessionID]: false } : state.queued,
  });
  if (sessionID) {
    rememberLastSession(sessionID);
    // R3: selecting a real session opens its tab (idempotent). Split-pane
    // adoption goes through adoptFocusedSession and deliberately opens no tab.
    if (state.tabs.enabled) {
      const tabs = openTab(state.tabs, sessionID);
      if (tabs !== state.tabs) {
        setState({ tabs });
        saveTabs();
      }
    }
    // Restore any buffered live stream from before a hard refresh
    // before the history fetch returns, so the transcript appears
    // immediately from the start rather than after the next delta.
    tryRestoreLiveFromStorage(sessionID);
    // Catch up on anything streamed before we attached (mid-run join):
    // the recorder holds the deltas the engine will never re-serve.
    void fetchReplay(sessionID);
    // Navigating to a real session discards the pending draft — the draft
    // only exists while it IS the current surface.
    if (state.draftWorkspace !== null) setState({ draftWorkspace: null });
    const knownLocally =
      state.sessions.some((s) => s.id === sessionID) || !!state.sessionDetails[sessionID];
    if (!knownLocally) {
      // No authoritative list entry: ask local first (then remotes) so a local
      // copy replaces a stale learned remote owner. Authoritative rows trust
      // the list winner.
      if (getMachinesSnapshot().paired && !hasAuthoritativeSessionOwner(sessionID)) {
        const found = await probeSessionOwner(sessionID);
        if (found !== undefined) confirmSessionMachine(sessionID, found);
      }
      void loadSessionDetail(sessionID);
    }
    await loadMessages(sessionID);
    // Surface undelivered busy-sends immediately (items queued from
    // InboxPanel/another tab) instead of waiting for the next poll tick.
    void reconcileInbox(sessionID).catch(() => undefined);
    // Lifecycle hook (spec §5.1): the session is now adopted by the routed
    // surface — history loaded, replay pulled.
    void fireHooks("session.adopted", { sessionID });
  } else if (state.draftWorkspace !== null) {
    setState({ draftWorkspace: null });
  }
}

// ---- R3 session tabs + pins ----------------------------------------------
//
// The pure model is `lib/sessionTabs.ts`; these actions are the ONLY place it
// mutates store state and persists (AGENTS rule 2). Each action runs the pure
// transform, writes `state.tabs`, and saves `webui.tabs` — the tab rail and the
// quick-slot numbers read the slice straight from the store.

/** Engine `time.updated` for a session, from the list or the detail cache. */
function sessionUpdatedAt(s: State, sessionID: string): number {
  return (
    s.sessions.find((x) => x.id === sessionID)?.time.updated ??
    s.sessionDetails[sessionID]?.time.updated ??
    0
  );
}

/** Unread = output the user has not seen since last opening it (R5 memory). */
function sessionUnread(s: State, sessionID: string): boolean {
  return sessionID !== s.currentSessionID && isSessionUnseen(sessionID, sessionUpdatedAt(s, sessionID));
}

/** Per-tab status flags for the rail (see lib/sessionTabs.ts TabSignals). */
export function tabSignalsFor(s: State, sessionID: string): TabSignals {
  return {
    running: sessionOrSubagentsLive(s, sessionID),
    queued: !!s.queued[sessionID],
    permission: s.permissions.some((r) => r.sessionID === sessionID),
    question:
      s.questions.some((r) => r.sessionID === sessionID) ||
      s.forms.some((f) => f.sessionID === sessionID && isQuestionForm(f)),
    form: s.forms.some((f) => f.sessionID === sessionID && !isQuestionForm(f)),
    error: (s.runNotices[sessionID] ?? []).some((n) => n.kind === "error" || n.kind === "failed"),
    unread: sessionUnread(s, sessionID),
  };
}

function setTabs(slice: TabSlice) {
  setState({ tabs: slice });
  saveTabs();
}

/** Adopt a tab/quick-slot target as the focused session, when there is one. */
function selectIfPresent(sessionID: string | null): void {
  if (sessionID) void selectSession(sessionID);
}

export function openSessionTab(sessionID: string) {
  const next = openTab(state.tabs, sessionID);
  if (next !== state.tabs) setTabs(next);
}

export function closeSessionTab(sessionID: string) {
  const idx = state.tabs.open.indexOf(sessionID); // 0-based; -1 when absent
  if (idx === -1) return;
  const wasCurrent = state.currentSessionID === sessionID;
  const next = closeTab(state.tabs, sessionID);
  if (next !== state.tabs) releaseDraftMemory(sessionID);
  setTabs(next);
  // Closing the focused tab moves focus to its neighbour: the tab that shifted
  // into the closed slot (its right neighbour), else the one before it.
  if (wasCurrent) selectIfPresent(tabAt(next, idx + 1) ?? tabAt(next, idx) ?? null);
}

export function closeOtherSessionTabs(sessionID: string) {
  const before = state.tabs.open;
  const next = closeOtherTabs(state.tabs, sessionID);
  if (next !== state.tabs) {
    for (const id of before) if (!next.open.includes(id)) releaseDraftMemory(id);
    setTabs(next);
  }
}

export function closeAllSessionTabs() {
  const before = state.tabs.open;
  const next = closeAllTabs(state.tabs);
  if (next !== state.tabs) {
    for (const id of before) if (!next.open.includes(id)) releaseDraftMemory(id);
    setTabs(next);
  }
}

export function reopenClosedTab() {
  const { slice, sessionID } = reopenTab(state.tabs);
  if (slice === state.tabs) return;
  setTabs(slice);
  selectIfPresent(sessionID);
}

export function moveSessionTab(from: number, to: number) {
  const next = moveTab(state.tabs, from, to);
  if (next !== state.tabs) setTabs(next);
}

/** Drop a session's tab WITHOUT neighbour selection — used when deleting. */
export function removeSessionTab(sessionID: string) {
  const next = closeTab(state.tabs, sessionID);
  forgetDraftSession(sessionID);
  undoRestores.delete(sessionID);
  if (next !== state.tabs) setTabs(next);
}

export function selectTabNumber(n: number) {
  selectIfPresent(tabAt(state.tabs, n));
}

export function selectNextTab() {
  selectIfPresent(nextTab(state.tabs, state.currentSessionID));
}

export function selectPreviousTab() {
  selectIfPresent(previousTab(state.tabs, state.currentSessionID));
}

export function selectNextUnreadTab() {
  selectIfPresent(nextUnreadTab(state.tabs, state.currentSessionID, (id) => sessionUnread(state, id)));
}

export function selectPreviousUnreadTab() {
  selectIfPresent(previousUnreadTab(state.tabs, state.currentSessionID, (id) => sessionUnread(state, id)));
}

export function toggleSessionPin(sessionID: string) {
  const next = togglePin(state.tabs, sessionID);
  if (next !== state.tabs) setTabs(next);
}

export function unpinSession(sessionID: string) {
  const next = unpin(state.tabs, sessionID);
  if (next !== state.tabs) setTabs(next);
}

/** `session.quick_switch.N` — open the pinned id in quick slot N (1..9). */
export function selectQuickSlot(n: number) {
  selectIfPresent(pinnedSessionAt(state.tabs, n));
}

export function setTabsEnabled(enabled: boolean) {
  if (state.tabs.enabled === enabled) return;
  setTabs({ ...state.tabs, enabled });
}

/**
 * `session.tab.select.N` / `session.quick_switch.N` share one dispatcher
 * (§9.2): N is a tab slot while tabs are enabled, else a quick slot.
 */
export function selectNumberedTab(n: number) {
  selectIfPresent(numberedSwitchTarget(state.tabs, n));
}

/**
 * The rail view model, memoized on the slices it resolves from. The selectors
 * return slice references (never fresh objects), so `useStore`'s shallow
 * compare stays meaningful; the resolvers read live state inside the memo.
 */
export function useSessionTabRefs(): TabRef[] {
  const tabs = useStore((s) => s.tabs);
  const current = useStore((s) => s.currentSessionID);
  const sessions = useStore((s) => s.sessions);
  const sessionDetails = useStore((s) => s.sessionDetails);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const permissions = useStore((s) => s.permissions);
  const questions = useStore((s) => s.questions);
  const forms = useStore((s) => s.forms);
  const runNotices = useStore((s) => s.runNotices);
  return useMemo(
    () =>
      buildTabRefs({
        slice: tabs,
        current,
        titleOf: (id) => sessionLabel(getState(), id),
        signalsOf: (id) => tabSignalsFor(getState(), id),
      }),
    [tabs, current, sessions, sessionDetails, running, queued, permissions, questions, forms, runNotices],
  );
}

/** The sidebar pins view model, memoized the same way as the tab refs. */
export function useSessionPinRefs(): PinRef[] {
  const tabs = useStore((s) => s.tabs);
  const current = useStore((s) => s.currentSessionID);
  const sessions = useStore((s) => s.sessions);
  const sessionDetails = useStore((s) => s.sessionDetails);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const permissions = useStore((s) => s.permissions);
  const questions = useStore((s) => s.questions);
  const forms = useStore((s) => s.forms);
  const runNotices = useStore((s) => s.runNotices);
  return useMemo(
    () =>
      buildPinRefs({
        slice: tabs,
        current,
        titleOf: (id) => sessionLabel(getState(), id),
        signalsOf: (id) => tabSignalsFor(getState(), id),
      }),
    [tabs, current, sessions, sessionDetails, running, queued, permissions, questions, forms, runNotices],
  );
}

// ---- split view -----------------------------------------------------------
//
// VS Code-style panes. The main pane stays bound to routing/history
// (selectSession writes it); additional panes pin OTHER sessions beside it
// and stay fully interactive — sends are fire-and-forget per session and
// the SSE stream is global, so a background pane keeps running.
//
// Focus model: exactly one pane owns the global single-session machinery
// (Esc interrupt, dirty agent/model picks, runs panel, type-anywhere). The
// live streaming projection is PER PANE — every mounted session streams and
// renders its own entries regardless of focus, so NOTHING happening in one
// pane (stream start, deltas, step ends, run end, queue changes) can render
// in or gate another: event handlers scope by the event's sessionID, every
// component selects by its own sessionID prop, and a session can never sit
// in two panes at once. Focusing a pane points currentSessionID at its
// session WITHOUT touching history, drafts or pane bindings — cached
// transcripts paint instantly and the refresh only reconciles.

const SPLITS_KEY = "webui.splits";
let paneSeq = 0;

function withMainPaneSession(sessionID: string | null): SplitPane[] {
  const panes = state.panes.length > 0 ? state.panes.slice() : [{ id: MAIN_PANE, sessionID: null as string | null }];
  panes[0] = { id: MAIN_PANE, sessionID };
  return panes;
}

function saveSplits() {
  try {
    localStorage.setItem(SPLITS_KEY, JSON.stringify(state.panes.slice(1)));
  } catch {
    /* private mode */
  }
}

function loadSplits(): SplitPane[] {
  try {
    const raw = localStorage.getItem(SPLITS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SplitPane[];
    return Array.isArray(parsed)
      ? parsed.filter(
          (p): p is SplitPane =>
            !!p && typeof p.id === "string" && typeof p.sessionID === "string" && p.id !== MAIN_PANE,
        )
      : [];
  } catch {
    return [];
  }
}

/** Drop restored panes whose session no longer exists (boot-time prune). */
function pruneSplits() {
  const known = (sid: string) => state.sessions.some((s) => s.id === sid) || !!state.sessionDetails[sid];
  const kept = state.panes.filter((p, i) => i === 0 || known(p.sessionID!));
  if (kept.length !== state.panes.length) {
    const focusedGone = !kept.some((p) => p.id === state.focusedPane);
    setState({
      panes: kept,
      ...(focusedGone ? { focusedPane: MAIN_PANE } : {}),
    });
  }
}

/**
 * Point the global single-session machinery at a session, minus every side
 * effect of real navigation: no history push, no draft discard, no pane
 * re-binding. This is what makes pane focus feel instant.
 */
async function adoptFocusedSession(sessionID: string | null) {
  if (state.currentSessionID === sessionID) return;
  const leaving = state.currentSessionID;
  setState({
    currentSessionID: sessionID,
    // Focus switches must NOT drop other panes' streams — prune only entries
    // whose session is no longer mounted anywhere.
    live: pruneLiveForPanes(state.panes),
    subagentComposerOpen: false,
    // Uncommitted agent/model picks belong to the pane being left — they were
    // never sent anywhere, so drop them. Model picks are keyed per session, so
    // only the LEFT session's slot is cleared (a pick in another pane stays).
    pendingAgent: null,
    pendingModels: withoutSession(state.pendingModels, leaving),
    // Same stale-hygiene as selectSession, same isolation argument: the
    // flag belongs to the newly focused session's single pane only. Live
    // projections and other panes' run state are untouched.
    ...(sessionID ? { queued: { ...state.queued, [sessionID]: false } } : {}),
  });
  if (sessionID && !isDraftSession(sessionID)) {
    tryRestoreLiveFromStorage(sessionID);
    // Same catch-up as selectSession — pane focus counts as attaching.
    void fetchReplay(sessionID);
    await loadMessages(sessionID);
    void reconcileInbox(sessionID).catch(() => undefined);
  }
  // Lifecycle hook (spec §5.1): pane focus re-pointed the global machinery
  // at this session without touching history/drafts/pane bindings.
  void fireHooks("session.adopted", { sessionID });
}

/** Move focus to a pane; its session becomes the globally-active one. */
export async function focusPane(paneID: string) {
  const pane = state.panes.find((p) => p.id === paneID);
  if (!pane) return;
  if (state.focusedPane === paneID) return;
  log("pane", `focus ${paneID}`);
  setState({ focusedPane: paneID });
  // Lifecycle hook (spec §5.1): pane focus — fired before the session adopt
  // below so observers see focus first, adopt second.
  void fireHooks("pane.focused", { paneID, sessionID: pane.sessionID });
  await adoptFocusedSession(pane.sessionID);
}

export function openSplitPicker() {
  setState({ splitPickerOpen: true });
}

export function closeSplitPicker() {
  if (state.splitPickerOpen) setState({ splitPickerOpen: false });
}

export async function addSplitPane(sessionID: string): Promise<boolean> {
  if (!sessionID || isDraftSession(sessionID)) return false;
  if (state.panes.length - 1 >= MAX_SPLITS) return false;
  if (state.panes.some((p) => p.sessionID === sessionID)) return false;
  const pane: SplitPane = { id: `${MAIN_PANE}-${Date.now().toString(36)}-${++paneSeq}`, sessionID };
  log("pane", `split open ${sessionID} (${pane.id})`);
  setState({
    panes: [...state.panes, pane],
    focusedPane: pane.id,
    splitPickerOpen: false,
  });
  saveSplits();
  if (!state.sessions.some((s) => s.id === sessionID) && !state.sessionDetails[sessionID]) {
    void loadSessionDetail(sessionID);
  }
  await adoptFocusedSession(sessionID);
  return true;
}

export async function removeSplitPane(paneID: string) {
  if (paneID === MAIN_PANE) return;
  const panes = state.panes.filter((p) => p.id !== paneID);
  if (panes.length === state.panes.length) return;
  log("pane", `close ${paneID}`);
  const focusedGone = state.focusedPane === paneID;
  setState({ panes, ...(focusedGone ? { focusedPane: MAIN_PANE } : {}) });
  saveSplits();
  if (focusedGone) {
    await adoptFocusedSession(state.panes[0]!.sessionID);
  }
}

/** Swap which session a pinned pane shows (subagent navigation inside it). */
export async function setPaneSession(paneID: string, sessionID: string | null) {
  const idx = state.panes.findIndex((p) => p.id === paneID);
  if (idx <= 0 || !sessionID || isDraftSession(sessionID)) return;
  const panes = state.panes.slice();
  panes[idx] = { ...panes[idx]!, sessionID };
  setState({ panes });
  saveSplits();
  if (state.focusedPane === paneID) await adoptFocusedSession(sessionID);
  else void loadMessages(sessionID);
}

/**
 * Navigate the FOCUSED pane to a session: main pane → real navigation
 * (URL/history), a split pane → swap that pane's content in place.
 * All in-pane chrome (parent buttons, subagent chips, arrows) uses this.
 */
export async function navigateFocused(sessionID: string | null) {
  if (state.focusedPane === MAIN_PANE || state.panes.length <= 1) {
    await selectSession(sessionID);
    return;
  }
  await setPaneSession(state.focusedPane, sessionID);
}

/** Which pane currently owns global chrome ("main" | pane id). */
export function focusedPaneKey(s: State = getState()): string {
  return s.focusedPane;
}

/** Warm the transcript cache without touching any UI state (hover prefetch). */
export function prefetchSession(sessionID: string) {
  if (isDraftSession(sessionID)) return;
  if ((state.messages[sessionID]?.length ?? 0) > 0) return; // cached already
  void loadMessages(sessionID);
}

// ---- last-open session persistence ---------------------------------------

const LAST_SESSION_KEY = "webui.last-session";

function rememberLastSession(sessionID: string) {
  try {
    localStorage.setItem(LAST_SESSION_KEY, sessionID);
  } catch {
    /* private mode */
  }
}

/** Reopen the last active session on startup (TUI resume feel). */
async function reopenLastSession() {
  // Deep links into non-session surfaces (/ext/…, /shelf) are deliberate
  // destinations — never hijack them back into the last-open session.
  if (window.location.pathname === "/shelf" || /^\/ext\//.test(window.location.pathname)) return;
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_SESSION_KEY);
  } catch {
    return;
  }
  if (!last || state.currentSessionID) return;
  await refreshSessions();
  if (state.currentSessionID || !last) return;
  if (state.sessions.some((s) => s.id === last)) {
    log("session", `reopen last session ${last}`);
    await selectSession(last, { history: "replace" });
  }
}

export async function sendPrompt(text: string) {
  const sid = state.currentSessionID;
  if (!sid) return;
  await sendPromptTo(sid, text);
}

export interface SendPromptOptions {
  /**
   * Delivery for BUSY sessions only: omitted/"steer" joins the active run at
   * the next LLM-call boundary (engine default), "queue" parks the message
   * until the current turn ends. Idle sessions ignore it — the prompt starts
   * a run immediately, exactly as before this option existed.
   */
  delivery?: PromptDelivery;
  /**
   * Attachments to deliver with the prompt (PromptInput.FileAttachment
   * uri-only shape: pasted images as data: URIs, @-picked files as file:
   * URIs). Rides both the idle send and the busy steer/queue admission.
   */
  files?: PromptFile[];
  /** Skill attachments delivered with the prompt (`/skill args`). */
  skills?: PromptSkillAttachment[];
  /** Draft-store send record, so the later delivery check can clean its items. */
  stagedSend?: SentDraftRecord;
}

/**
 * Send a prompt to an explicit session — child/subagent sessions included.
 * Sessions are uniform, so messaging a child is a normal prompt against its
 * id; optimistic copies and the pending flag are keyed by that id.
 *
 * Busy sessions take the STEER vs QUEUE path instead: no optimistic
 * transcript turn — the message becomes a durable inbox item tracked in the
 * QueueStrip (see admitWhileBusy + reconcileInbox).
 */
export async function sendPromptTo(
  sessionID: string,
  text: string,
  opts?: SendPromptOptions,
) {
  log(
    "send",
    `prompt ${sessionID}: ${text.slice(0, 80)}${opts?.files?.length ? ` (+${opts.files.length} files)` : ""}${opts?.delivery ? ` (${opts.delivery})` : ""}`,
  );
  // Interception hook (spec §5.1): `session.prompt` handlers may rewrite
  // ctx.text / ctx.delivery before the prompt goes out. Awaited — the send
  // below reads the (possibly mutated) ctx.
  const promptCtx: Record<string, unknown> = {
    sessionID,
    text,
    ...(opts?.delivery ? { delivery: opts.delivery } : {}),
    ...(opts?.files?.length ? { files: opts.files } : {}),
    ...(opts?.skills?.length ? { skills: opts.skills } : {}),
  };
  await fireHooks("session.prompt", promptCtx);
  text = typeof promptCtx.text === "string" ? promptCtx.text : text;
  const delivery =
    promptCtx.delivery === "steer" || promptCtx.delivery === "queue"
      ? promptCtx.delivery
      : opts?.delivery;
  const files = Array.isArray(promptCtx.files) ? (promptCtx.files as PromptFile[]) : opts?.files;
  const skills = Array.isArray(promptCtx.skills)
    ? (promptCtx.skills as PromptSkillAttachment[])
    : opts?.skills;
  await ensureSessionModel(sessionID);
  if (!isDraftSession(sessionID) && sessionBusy(sessionID)) {
    commitRevertOptimistically(sessionID);
    await admitWhileBusy(sessionID, text, delivery, files, skills, opts?.stagedSend);
    return;
  }
  commitRevertOptimistically(sessionID);
  const beforeIDs = new Set((state.messages[sessionID] ?? []).map((m) => m.id));
  const sendInboxBaseline = knownInboxBaseline(sessionID);
  const optimisticID = appendOptimisticUserMessage(sessionID, text, files);
  markPending(sessionID);
  try {
    if (skills && skills.length > 0) {
      await promptWithSkills(sessionID, text, { files, skills, delivery });
    } else if (files && files.length > 0) await api.promptWithFiles(sessionID, text, files, delivery);
    else await api.prompt(sessionID, text, delivery);
    // Arm the engine-native idle wait even though events normally drive the
    // run lifecycle: if the SSE channel is dead at send time, wait-204 is
    // the signal that settles the transcript (the §7 staircase's floor).
    // Scoped to shown sessions like every other wait arm — an unshown target
    // relies on the active-map watchdog instead of pinning a socket.
    if (isWatched(sessionID)) ensureSessionWait(sessionID);
    // A prepared draft commit owns the draft entry: it compares the text the
    // user typed while this send was in flight and carries it to the new
    // session. Clearing it here would erase that edit before the compare.
    if (
      !preparedDrafts.has(sessionID) &&
      (sessionID === DRAFT_SESSION_ID || materializedDraftSessions.has(sessionID))
    ) {
      setDraftText(DRAFT_SESSION_ID, "");
    }
    materializedDraftSessions.delete(sessionID);
  } catch (err) {
    clearPending(sessionID);
    removeOptimisticUserMessage(sessionID, optimisticID);
    recordSendFailure(sessionID, text, err, {
      beforeIDs,
      beforeInboxIDs: sendInboxBaseline,
      kind: "prompt",
      stagedSend: opts?.stagedSend,
    });
    throw err;
  }
}

/**
 * A session is "busy" when it is streaming (running), waiting to start
 * (queued — provider cold-start gap or messages parked behind an active
 * step), the engine reports it active, or a live projection exists for it.
 * Every mounted pane session carries its own live projection; unmounted
 * sessions rely on running/queued/activeIDs. Mirrors how Conversation
 * derives its badges.
 */
function sessionBusy(sessionID: string): boolean {
  if (state.running[sessionID] || state.queued[sessionID]) return true;
  if (state.activeIDs.includes(sessionID)) return true;
  return isPaneSession(sessionID) && liveForSession(sessionID).length > 0;
}

// ---- busy-send steering/queueing (QueueStrip) -----------------------------
//
// Sending while busy never fakes a transcript turn: the prompt is admitted as
// an engine-side inbox item and rendered in the QueueStrip until delivered.
// Lifecycle: sending (POST in flight) → tracked (inboxID known) → dropped
// when the item leaves the inbox (delivered or cancelled). The SSE events
// give instant signals; reconcileInbox on the 2s poll is the source of truth.

let pendingSendSeq = 0;

function setPending(sessionID: string, list: PendingSend[] | null) {
  const next = { ...state.pending };
  if (list && list.length > 0) next[sessionID] = list;
  else delete next[sessionID];
  setState({ pending: next });
}

function pushPendingSend(sessionID: string, entry: PendingSend) {
  setPending(sessionID, [...(state.pending[sessionID] ?? []), entry]);
}

function patchPendingSend(
  sessionID: string,
  key: string,
  patch: (entry: PendingSend) => PendingSend,
) {
  const list = state.pending[sessionID];
  if (!list?.some((p) => p.key === key)) return;
  let changed = false;
  const next = list.map((p) => {
    if (p.key !== key) return p;
    const patched = patch(p);
    if (patched !== p) changed = true;
    return patched;
  });
  // Compare-before-set: poll reconciliation runs every 2s and must not churn
  // subscribers with identical lists.
  if (!changed) return;
  setPending(sessionID, next);
}

/** Admit a busy-send: track it locally, POST it, stamp the returned item. */
async function admitWhileBusy(
  sessionID: string,
  text: string,
  delivery?: PromptDelivery,
  files?: PromptFile[],
  skills?: PromptSkillAttachment[],
  stagedSend?: SentDraftRecord,
) {
  const key = `pend_${Date.now().toString(36)}_${++pendingSendSeq}`;
  const beforeIDs = new Set((state.messages[sessionID] ?? []).map((m) => m.id));
  const sendInboxBaseline = knownInboxBaseline(sessionID);
  pushPendingSend(sessionID, {
    key,
    text,
    state: "sending",
    admittedAt: Date.now(),
    beforeMessageIDs: [...beforeIDs],
    ...(delivery ? { delivery } : {}),
  });
  try {
    // Omitted delivery ⇒ engine default (busy ⇒ steer at next LLM call).
    // The response is the standard {data} envelope — the item lives in
    // `.data`. (Reading `info.id` off the envelope left every row "sending"
    // forever: no id to drop it by once the engine delivered the item.)
    const res =
      skills && skills.length > 0
        ? await promptWithSkills(sessionID, text, { files, skills, delivery })
        : files && files.length > 0
          ? await api.promptWithFiles(sessionID, text, files, delivery)
          : await api.prompt(sessionID, text, delivery);
    // The engine loop is running (or about to be): the wait loop may not be
    // armed if this busy state arose outside this tab — arm it; idempotent.
    // Shown sessions only (see shouldTrackLive): an unshown target is settled
    // by the poll/watchdog rather than a pinned socket in every tab.
    if (isWatched(sessionID)) ensureSessionWait(sessionID);
    const info = (res as { data?: InboxInfo } | undefined)?.data ?? (res as unknown as InboxInfo | undefined);
    if (info?.id) {
      patchPendingSend(sessionID, key, (p) => ({
        ...p,
        state: "tracked",
        inboxID: info.id,
        delivery: info.delivery ?? delivery,
      }));
    }
    // No id in the response: stay "sending" — reconcileInbox pairs the row
    // with the admitted item by text on the next poll tick.
  } catch (err) {
    removePendingSend(sessionID, key);
    recordSendFailure(sessionID, text, err, {
      beforeIDs,
      beforeInboxIDs: sendInboxBaseline,
      kind: "prompt",
      stagedSend,
    });
    throw err;
  }
}

function removePendingSend(sessionID: string, key: string) {
  const list = state.pending[sessionID];
  if (!list?.some((p) => p.key === key)) return;
  setPending(sessionID, list.filter((p) => p.key !== key));
}

function inboxItemText(item: InboxInfo): string {
  const payload = item.payload as { text?: unknown } | undefined;
  return typeof payload?.text === "string" ? payload.text : "";
}

/**
 * True when an inbox item mirrors an optimistic IDLE send of ours: the
 * transcript already shows it as a msg_local_ turn and the engine delivers it
 * immediately — such admissions must NOT be duplicated into the strip.
 */
function isOwnIdleAdmission(sessionID: string, text: string): boolean {
  if (text === "" || sessionBusy(sessionID)) return false;
  return (state.messages[sessionID] ?? []).some(
    (m) =>
      m.type === "user" &&
      m.id.startsWith("msg_local_") &&
      stripMentionNotes(m.text) === stripMentionNotes(text),
  );
}

function samePendingList(a: PendingSend[], b: PendingSend[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((p, i) => {
    const q = b[i]!;
    return (
      p.key === q.key &&
      p.text === q.text &&
      p.state === q.state &&
      p.inboxID === q.inboxID &&
      p.delivery === q.delivery
    );
  });
}

/**
 * Reconcile the strip against GET /api/session/{id}/inbox:
 * 1. attach inboxIDs to still-"sending" rows by matching the admitted item's
 *    text (newest match wins, one-to-one — tracked rows claim theirs first);
 * 2. drop tracked rows whose id left the inbox (delivered or cancelled);
 * 3. hydrate rows for items this client didn't create (InboxPanel, another
 *    tab). Compare-before-set keeps repeat polls from churning state.
 *
 * `history` (ascending transcript, when the caller just fetched it) adds a
 * lag-proof delivery signal: the engine's inbox LISTING keeps a delivered
 * item for tens of seconds, but the delivered turn persists with the SAME id
 * as the inbox item — any row whose id (or, for never-tracked rows, whose
 * text past the admit time) shows up as a persisted user message was
 * delivered, full stop.
 */
// Exported for scripts/uitest/* regression harnesses (store-replay style).
export async function reconcileInbox(sessionID: string, history?: MessageInfo[]) {
  const res = await api.inboxList(sessionID);
  lastInboxIDs.set(sessionID, inboxIDsOf(res.data));
  const server = res.data.filter((i) => i.type === "user");
  const serverIDs = new Set(server.map((i) => i.id));
  const before = state.pending[sessionID] ?? [];
  let list = [...before];

  // Delivered-detection from the transcript (see docblock above).
  let persistedUserIDs: Set<string> | null = null;
  let deliveredByTranscript = new Set<string>();
  if (history) {
    persistedUserIDs = new Set(
      history.filter((m) => m.type === "user" && !m.id.startsWith("msg_local_")).map((m) => m.id),
    );
    for (const p of before) {
      if (p.inboxID && persistedUserIDs.has(p.inboxID)) deliveredByTranscript.add(p.key);
      else if (!p.inboxID) {
        // A row that never got its id (hung POST): match by content against
        // user messages NEW since admission (no client-vs-engine clock compare).
        const baseline = new Set(p.beforeMessageIDs ?? []);
        const hit = history.some(
          (m) =>
            m.type === "user" &&
            !m.id.startsWith("msg_local_") &&
            !baseline.has(m.id) &&
            m.text === p.text,
        );
        if (hit) deliveredByTranscript.add(p.key);
      }
    }
  }

  const claimed = new Set(list.filter((p) => p.inboxID).map((p) => p.inboxID!));
  list = list.map((p) => {
    if (p.state !== "sending") return p;
    const candidates = server.filter((i) => !claimed.has(i.id) && inboxItemText(i) === p.text);
    if (candidates.length === 0) return p;
    const match = candidates.reduce((a, b) => (b.timeCreated >= a.timeCreated ? b : a));
    claimed.add(match.id);
    return { ...p, state: "tracked" as const, inboxID: match.id, delivery: match.delivery };
  });

  list = list.filter(
    (p) =>
      !deliveredByTranscript.has(p.key) &&
      !(p.state === "tracked" && p.inboxID && !serverIDs.has(p.inboxID)),
  );

  for (const item of [...server].sort((a, b) => a.timeCreated - b.timeCreated)) {
    if (list.some((p) => p.inboxID === item.id)) continue;
    // Already delivered (its turn is in the transcript) but the laggy listing
    // still returns it — hydrating it here would resurrect a dropped row.
    if (persistedUserIDs?.has(item.id)) continue;
    const text = inboxItemText(item);
    if (isOwnIdleAdmission(sessionID, text)) continue;
    list.push({
      key: `inbox_${item.id}`,
      text,
      state: "tracked",
      inboxID: item.id,
      delivery: item.delivery,
      admittedAt: Date.now(),
    });
  }

  // Merge in rows that appeared while the fetch was in flight (a fresh
  // admitWhileBusy push) — the stale snapshot must never erase them. But
  // NEVER resurrect rows this reconciliation just deliberately dropped
  // (delivered via transcript, or gone from the inbox): the merge used to
  // re-add them from live state, which made the poll unable to finish a
  // drop — only the SSE delivered-event could, so a missed event stuck the
  // strip row forever.
  const droppedKeys = new Set(deliveredByTranscript);
  for (const p of before) {
    if (p.state === "tracked" && p.inboxID && !serverIDs.has(p.inboxID)) droppedKeys.add(p.key);
  }
  const knownKeys = new Set(list.map((p) => p.key));
  for (const row of state.pending[sessionID] ?? []) {
    if (!knownKeys.has(row.key) && !droppedKeys.has(row.key)) list.push(row);
  }

  if (samePendingList(before, list)) return;
  setPending(sessionID, list);
}

/**
 * Insert an engine-known inbox item as a tracked row (event hydration).
 * Skipped when we already track the id, or when a "sending" row with the same
 * text exists — that's our own POST in flight whose response will pair up.
 */
function hydrateServerInboxItem(
  sessionID: string,
  item: { id: string; text: string; delivery?: PromptDelivery },
) {
  const list = state.pending[sessionID];
  if (list?.some((p) => p.inboxID === item.id)) return;
  if (list?.some((p) => p.state === "sending" && p.text === item.text)) return;
  if (isOwnIdleAdmission(sessionID, item.text)) return;
  pushPendingSend(sessionID, {
    key: `inbox_${item.id}`,
    text: item.text,
    state: "tracked",
    inboxID: item.id,
    delivery: item.delivery ?? "steer",
    admittedAt: Date.now(),
  });
}

/** Remove whichever pending row carries an inbox id (delivery/cancel event). */
function dropPendingByInboxID(inboxID: string) {
  let changed = false;
  const next = { ...state.pending };
  for (const [sid, list] of Object.entries(next)) {
    if (!list.some((p) => p.inboxID === inboxID)) continue;
    const filtered = list.filter((p) => p.inboxID !== inboxID);
    changed = true;
    if (filtered.length > 0) next[sid] = filtered;
    else delete next[sid];
  }
  if (changed) setState({ pending: next });
}

/**
 * The composer materializes the draft itself (resolveSendTarget) and then
 * sends to the REAL id — but sendCommand/sendShell/sendPromptWithFiles read
 * currentSessionID directly, so a draft id slipping through would hit the
 * API with "__draft__". These guards make that a loud no-op instead of a
 * bogus request; the composer's catch restores the typed text.
 */
function assertRealTarget(sid: string | null | undefined): sid is string {
  if (!sid || isDraftSession(sid)) throw new Error("send before materialize");
  return true;
}

export async function sendCommand(name: string, args?: string, targetSessionID?: string) {
  const sid = targetSessionID ?? state.currentSessionID;
  if (!sid) return;
  assertRealTarget(sid);
  log("send", `command ${sid}: /${name} ${args ?? ""}`.trim());
  await ensureSessionModel(sid);
  commitRevertOptimistically(sid);
  const sentText = args ? `/${name} ${args}` : `/${name}`;
  const beforeIDs = new Set((state.messages[sid] ?? []).map((m) => m.id));
  const sendInboxBaseline = knownInboxBaseline(sid);
  const optimisticID = appendOptimisticUserMessage(sid, sentText);
  markPending(sid);
  try {
    await api.runCommand(sid, name, args);
  } catch (err) {
    clearPending(sid);
    removeOptimisticUserMessage(sid, optimisticID);
    recordSendFailure(sid, sentText, err, {
      beforeIDs,
      beforeInboxIDs: sendInboxBaseline,
      kind: "command",
      commandName: name,
      commandArgs: args ?? "",
    });
    throw err;
  }
}

export async function sendShell(command: string, targetSessionID?: string) {
  const sid = targetSessionID ?? state.currentSessionID;
  if (!sid) return;
  assertRealTarget(sid);
  log("send", `shell ${sid}: !${command.slice(0, 60)}`);
  await ensureSessionModel(sid);
  commitRevertOptimistically(sid);
  const sentText = `!${command}`;
  const beforeIDs = new Set((state.messages[sid] ?? []).map((m) => m.id));
  const sendInboxBaseline = knownInboxBaseline(sid);
  const optimisticID = appendOptimisticUserMessage(sid, sentText);
  markPending(sid);
  try {
    await api.sessionShell(sid, command);
  } catch (err) {
    clearPending(sid);
    removeOptimisticUserMessage(sid, optimisticID);
    recordSendFailure(sid, sentText, err, {
      beforeIDs,
      beforeInboxIDs: sendInboxBaseline,
      kind: "shell",
      shellCommand: command,
    });
    throw err;
  }
}

/**
 * Send a prompt carrying attachments. Thin wrapper over `sendPromptTo` so the
 * busy steer/queue path, hooks, model pinning and optimistic transcript turn
 * are identical to a plain send — only the wire body differs (`files`).
 */
export async function sendPromptWithFiles(
  text: string,
  files: PromptFile[],
  opts?: SendPromptOptions,
) {
  const sid = state.currentSessionID;
  if (!sid) return;
  assertRealTarget(sid);
  await sendPromptTo(sid, text, { ...opts, files });
}

/** Dismiss a rendered send failure. */
export function clearSendError(sessionID: string) {
  if (!state.sendErrors[sessionID]) return;
  const next = { ...state.sendErrors };
  delete next[sessionID];
  setState({ sendErrors: next });
}

// ---- QueueStrip row management --------------------------------------------

/** Remove a pending busy-send row; cancels the engine-side item if tracked. */
export function pendingDelete(sessionID: string, key: string) {
  const entry = state.pending[sessionID]?.find((p) => p.key === key);
  if (!entry) return;
  removePendingSend(sessionID, key);
  if (entry.state === "tracked" && entry.inboxID) {
    void api.inboxDelete(sessionID, entry.inboxID).catch((err) => {
      recordSendError(sessionID, err);
      // Cancel failed (e.g. delivered meanwhile) — put the row back so it
      // can't silently vanish; the poll drops it once it leaves the inbox.
      pushPendingSend(sessionID, entry);
    });
  }
}

/**
 * Flip a pending row between steer and queue. Optimistic locally, then
 * engine-side (steer wakes execution); reverted on error.
 */
export function pendingSetDelivery(sessionID: string, key: string, delivery: PromptDelivery) {
  const entry = state.pending[sessionID]?.find((p) => p.key === key);
  if (!entry || (entry.delivery ?? "steer") === delivery) return;
  const previous = entry.delivery ?? "steer";
  patchPendingSend(sessionID, key, (p) => ({ ...p, delivery }));
  const applied =
    entry.state === "tracked" && entry.inboxID
      ? delivery === "steer"
        ? api.inboxSteer(sessionID, entry.inboxID)
        : api.inboxQueue(sessionID, entry.inboxID)
      : Promise.resolve(); // still sending — nothing engine-side to flip yet
  void applied.catch((err) => {
    patchPendingSend(sessionID, key, (p) => ({ ...p, delivery: previous }));
    recordSendError(sessionID, err);
  });
}

/** "Send now": a parked queue row joins the run immediately via steer. */
export function pendingSendNow(sessionID: string, key: string) {
  const entry = state.pending[sessionID]?.find((p) => p.key === key);
  if (!entry || entry.state !== "tracked") return; // sending → nothing to wake yet
  if ((entry.delivery ?? "steer") === "queue") pendingSetDelivery(sessionID, key, "steer");
}

/**
 * Interrupt the current step AND resume with pending steering input while
 * queued prompts stay parked (`interrupt?continue=true`). The QueueStrip's
 * steer-group control — flushes steered rows without losing parked ones.
 */
export async function flushSteersNow(sessionID: string) {
  if (!sessionID || isDraftSession(sessionID)) return;
  disarmInterrupt();
  await api.interrupt(sessionID, true);
  // Reflect the stop immediately; events/poll reconciliation confirms after
  // (mirrors interrupt()).
  noteRunEnd(sessionID);
  setState({
    running: { ...state.running, [sessionID]: false },
    queued: { ...state.queued, [sessionID]: false },
  });
}

// ---- queue progression failsafe -------------------------------------------
//
// Queued items should be delivered at the next turn boundary, but some paths
// leave them parked across interrupts/idle without ever waking execution.
// When a turn TRULY ends (finishRun/settleRun), re-check after a short
// debounce and flip the FIRST still-present queue item to steer — steering
// wakes the session, the engine delivers it, and later items advance the same
// way on their own turn ends.

const QUEUE_DRAIN_DEBOUNCE_MS = 1800;
const queueDrainTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleQueueDrain(sessionID: string) {
  if (isDraftSession(sessionID)) return;
  const existing = queueDrainTimers.get(sessionID);
  if (existing) clearTimeout(existing); // rapid end/start flapping re-arms only
  const timer = setTimeout(() => {
    queueDrainTimers.delete(sessionID);
    void drainQueuedPending(sessionID);
  }, QUEUE_DRAIN_DEBOUNCE_MS);
  queueDrainTimers.set(sessionID, timer);
}

async function drainQueuedPending(sessionID: string) {
  const first = (state.pending[sessionID] ?? []).find(
    (p) => p.delivery === "queue" && p.state === "tracked" && !!p.inboxID,
  );
  if (!first?.inboxID) return;
  // Guard: a new run already started (another steer woke it) — the engine is
  // delivering on its own schedule again, don't fight it.
  if (state.running[sessionID] || state.queued[sessionID]) return;
  try {
    const res = await api.inboxList(sessionID);
    if (!res.data.some((i) => i.id === first.inboxID)) return; // gone: delivered/cancelled
    if (state.running[sessionID] || state.queued[sessionID]) return;
    log("run", `drain ${sessionID}: steering parked queue item ${first.inboxID}`);
    patchPendingSend(sessionID, first.key, (p) => ({ ...p, delivery: "steer" }));
    await api.inboxSteer(sessionID, first.inboxID);
  } catch (err) {
    console.warn("queue drain failed:", err); // retried on the next turn end
  }
}

function appendOptimisticUserMessage(sid: string, text: string, files?: PromptFile[]): string {
  const id = `msg_local_${Date.now()}`;
  const optimistic: MessageInfo = {
    id,
    type: "user",
    text: stripMentionNotes(text),
    time: { created: Date.now() },
    ...(files && files.length > 0 ? { files: promptFilesToHistory(files) } : {}),
  };
  setState({
    messages: { ...state.messages, [sid]: [...(state.messages[sid] ?? []), optimistic] },
  });
  return id;
}

function removeOptimisticUserMessage(sid: string, id: string) {
  const list = state.messages[sid];
  if (!list?.some((m) => m.id === id)) return;
  setState({
    messages: { ...state.messages, [sid]: list.filter((m) => m.id !== id) },
  });
}

/** Mark a session as awaiting its run start (covers provider cold-start gaps). */
function markPending(sid: string) {
  log("run", `pending ${sid} (awaiting run start)`);
  // A fresh prompt supersedes whatever went wrong in the previous run.
  clearRunNotices(sid);
  setState({ queued: { ...state.queued, [sid]: true } });
}

/**
 * The send failed before the engine ever queued the run — drop the waiting
 * state immediately so the UI can never stick in "Waiting…" until refresh
 * (the stuck-queued bug), and surface the failure inline.
 */
function clearPending(sid: string) {
  setState({ queued: { ...state.queued, [sid]: false } });
}

function structuredSendError(err: unknown): StructuredError {
  const message = err instanceof Error ? err.message : String(err);
  let detail: unknown;
  if (err && typeof err === "object" && "payload" in (err as Record<string, unknown>)) {
    detail = (err as { payload?: unknown }).payload;
  }
  return detail && typeof detail === "object" && "message" in (detail as Record<string, unknown>)
    ? {
        type: String((detail as { name?: unknown }).name ?? "error"),
        message: String((detail as { message?: unknown }).message ?? message),
      }
    : { type: "request-failed", message };
}

function recordSendError(sessionID: string, err: unknown) {
  const error = structuredSendError(err);
  console.warn("send failed:", error.type, error.message);
  setState({
    sendErrors: { ...state.sendErrors, [sessionID]: error },
  });
}

type SendCheckKind = "prompt" | "shell" | "command";

interface UnconfirmedSend {
  sessionID: string;
  uiSessionID: string;
  kind: SendCheckKind;
  text: string;
  /** Unprefixed command for shell sends. */
  shellCommand?: string;
  /** Engine command name/args for expanded-command matching. */
  commandName?: string;
  commandArgs?: string;
  beforeIDs: Set<string>;
  beforeInboxIDs: Set<string>;
  failedAt: number;
  baseType: string;
  baseMessage: string;
  /** Draft-store record of exactly what this prompt consumed, if any. */
  stagedSend?: SentDraftRecord;
}

const SEND_RECHECK_MS = 10_000;
const SEND_RECHECK_INTERVAL_MS = 1_000;
const DRAFT_DELETE_RECHECK_MS = 5_000;

const unconfirmedSends: UnconfirmedSend[] = [];
let verifyUnconfirmedInFlight = false;
let verifyTimer: ReturnType<typeof setTimeout> | null = null;
/** Last known inbox item ids per session (baseline for "new inbox item" matches). */
const lastInboxIDs = new BoundedMap<string, Set<string>>(256, "lastInboxIDs", (sid) => sessionInUse(sid) || unconfirmedSends.some((c) => c.sessionID === sid));

interface SessionProbe {
  ok: boolean;
  gone?: boolean;
  messages: MessageInfo[];
  inbox: InboxInfo[];
  active: boolean;
}

/**
 * A successful read after a failure: transcript page, inbox, and whether the
 * engine reports the session active. Any failed leg makes the whole read
 * inconclusive (we never delete on a partial/error read).
 */
async function probeSessionState(sessionID: string): Promise<SessionProbe> {
  try {
    const [msgs, inbox, active] = await Promise.all([
      api.messages(sessionID, 100),
      api.inboxList(sessionID),
      api.activeSessions(machineOfSession(sessionID)),
    ]);
    const activeMap = (active as { data?: Record<string, unknown> } | undefined)?.data ?? {};
    return {
      ok: true,
      messages: msgs.data ?? [],
      inbox: inbox.data ?? [],
      active: Object.prototype.hasOwnProperty.call(activeMap, sessionID),
    };
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    return { ok: false, gone: status === 404, messages: [], inbox: [], active: false };
  }
}

function inboxIDsOf(items: InboxInfo[]): Set<string> {
  return new Set(items.map((i) => i.id).filter(Boolean));
}

function knownInboxBaseline(sessionID: string): Set<string> {
  const ids = new Set(lastInboxIDs.get(sessionID) ?? []);
  for (const row of state.pending[sessionID] ?? []) {
    if (row.inboxID) ids.add(row.inboxID);
  }
  // A delivered inbox item keeps the same id as its transcript message, so
  // already-loaded messages are also an exact baseline even if the bounded
  // lastInboxIDs map evicted this session while it was idle.
  for (const m of state.messages[sessionID] ?? []) {
    if (m.type === "user" && !m.id.startsWith("msg_local_")) ids.add(m.id);
  }
  return ids;
}

function matchesSendDelivery(check: UnconfirmedSend, probe: SessionProbe): "yes" | "ambiguous" | "no" {
  const newMessages = probe.messages.filter(
    (m) => !check.beforeIDs.has(m.id) && !m.id.startsWith("msg_local_"),
  );
  if (check.kind === "shell") {
    const cmd = check.shellCommand ?? check.text.replace(/^!/, "");
    const hit = newMessages.some(
      (m) =>
        m.type === "shell" &&
        (m.command === cmd || m.command === check.text || `!${m.command}` === check.text),
    );
    return hit ? "yes" : "no";
  }
  const newUserMessages = newMessages.filter((m) => m.type === "user");
  if (check.kind === "command") {
    const args = (check.commandArgs ?? "").trim();
    const exact = newUserMessages.some(
      (m) =>
        m.text === check.text ||
        (args.length > 0 && m.text === `${check.commandName ?? ""} ${args}`.trim()) ||
        (!args && check.commandName !== undefined && m.text === `/${check.commandName}`),
    );
    if (exact) return "yes";
    // Engine commands expand into a template the client doesn't know. A new
    // user message may be that expansion (or another client's prompt): never
    // report it delivered, and never claim "not sent" in that case.
    if (newUserMessages.length > 0) return "ambiguous";
    return "no";
  }
  // Prompt (idle or busy admission): exact content match on new transcript
  // rows (id not in beforeIDs) or new inbox items. No clock comparisons.
  if (newUserMessages.some((m) => m.text === check.text)) return "yes";
  const inboxHit = probe.inbox.some(
    (i) =>
      i.type === "user" &&
      inboxItemText(i) === check.text &&
      !check.beforeInboxIDs.has(i.id) &&
      !check.beforeIDs.has(i.id),
  );
  if (inboxHit) return "yes";
  return "no";
}

function setSendErrorForCheck(check: UnconfirmedSend, error: StructuredError): void {
  setState({ sendErrors: { ...state.sendErrors, [check.uiSessionID]: error } });
}

function clearUnconfirmedError(check: UnconfirmedSend): void {
  if (state.sendErrors[check.uiSessionID]?.type === "send-unconfirmed") clearSendError(check.uiSessionID);
}

function cancelDraftCleanup(sid: string): void {
  const entry = draftCleanups.get(sid);
  if (entry?.timer) clearTimeout(entry.timer);
  draftCleanups.delete(sid);
  persistDraftCleanups();
}

function finishUnconfirmed(check: UnconfirmedSend, outcome: "delivered" | "not-sent" | "cannot-confirm"): void {
  const idx = unconfirmedSends.indexOf(check);
  if (idx !== -1) unconfirmedSends.splice(idx, 1);
  const prepared = preparedDrafts.has(check.sessionID);
  if (outcome === "delivered") {
    cancelDraftCleanup(check.sessionID);
    clearUnconfirmedError(check);
    if (prepared) commitPreparedDraft(check.sessionID, { late: true });
    if (check.stagedSend && !check.stagedSend.confirmed) confirmSentDraft(check.stagedSend);
    void loadMessages(check.sessionID, { after: nowTick() });
    void refreshSessions();
    return;
  }
  forgetSentDraft(check.stagedSend);
  if (outcome === "not-sent") {
    setSendErrorForCheck(check, {
      type: check.baseType,
      message: `Not sent — ${check.baseMessage}`,
    });
    if (prepared) abandonPreparedDraft(check.sessionID, { notBefore: check.failedAt + SEND_RECHECK_MS });
    return;
  }
  setSendErrorForCheck(check, {
    type: "send-unconfirmed",
    message: "Could not confirm whether this was sent. Check the conversation before sending again.",
  });
  if (prepared) {
    // Keep the session in doubt; show it in the list rather than deleting it.
    detachPreparedDraft(check.sessionID);
    void refreshSessions();
  }
}

function scheduleVerifyTimer(delay: number): void {
  if (verifyTimer) return;
  verifyTimer = setTimeout(() => {
    verifyTimer = null;
    void verifyUnconfirmedSends();
  }, Math.max(0, delay));
}

/**
 * A send without a definite not-delivered answer may have reached the engine:
 * re-read transcript/inbox/active for at least 10 s (also on reconnect) before
 * reporting anything. Event ids + content match only; no browser-clock vs
 * engine-clock comparisons.
 */
async function verifyUnconfirmedSends(): Promise<void> {
  if (verifyUnconfirmedInFlight || unconfirmedSends.length === 0) return;
  verifyUnconfirmedInFlight = true;
  try {
    for (const check of [...unconfirmedSends]) {
      if (!unconfirmedSends.includes(check)) continue;
      const probe = await probeSessionState(check.sessionID);
      if (!unconfirmedSends.includes(check)) continue;
      if (probe.gone) {
        finishUnconfirmed(check, "not-sent");
        continue;
      }
      if (!probe.ok) {
        if (Date.now() - check.failedAt >= SEND_RECHECK_MS) finishUnconfirmed(check, "cannot-confirm");
        continue;
      }
      lastInboxIDs.set(check.sessionID, inboxIDsOf(probe.inbox));
      const match = matchesSendDelivery(check, probe);
      if (match === "yes") {
        finishUnconfirmed(check, "delivered");
        continue;
      }
      if (Date.now() - check.failedAt < SEND_RECHECK_MS) continue;
      // At/past the 10 s recheck window: decide only when evidence is clean.
      const activeOrAmbiguous = probe.active || match === "ambiguous";
      if (activeOrAmbiguous) finishUnconfirmed(check, "cannot-confirm");
      else finishUnconfirmed(check, "not-sent");
    }
  } finally {
    verifyUnconfirmedInFlight = false;
    if (unconfirmedSends.length > 0) {
      const due = Math.min(...unconfirmedSends.map((c) => c.failedAt + SEND_RECHECK_MS));
      const wait = Math.max(0, Math.min(SEND_RECHECK_INTERVAL_MS, due - Date.now()));
      scheduleVerifyTimer(wait);
    }
  }
}

// ---- safe deletion of a draft-created empty session ----------------------
//
// A prepared/orphan draft session may only be deleted after a successful read
// taken after the failure shows no messages, no inbox items and not active,
// AND a second successful read at least 5 s later shows the same. Any doubt
// keeps the session.

interface DraftCleanup {
  firstEmptyAt: number | null;
  notBefore: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
}

const draftCleanups = new Map<string, DraftCleanup>();
const DRAFT_CLEANUPS_KEY = "webui.draftCleanups";
const DRAFT_CLEANUPS_MAX = 64;

/** Persist pending safe-delete bookkeeping so a reload cannot orphan it. */
function persistDraftCleanups(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const out: Record<string, { notBefore: number; firstEmptyAt: number | null }> = {};
    for (const [sid, entry] of draftCleanups) {
      out[sid] = { notBefore: entry.notBefore, firstEmptyAt: entry.firstEmptyAt };
    }
    if (Object.keys(out).length === 0) localStorage.removeItem(DRAFT_CLEANUPS_KEY);
    else localStorage.setItem(DRAFT_CLEANUPS_KEY, JSON.stringify(out));
  } catch {
    /* private mode / quota */
  }
}

let draftCleanupsRestored = false;
function restoreDraftCleanups(): void {
  if (draftCleanupsRestored || typeof localStorage === "undefined") return;
  draftCleanupsRestored = true;
  try {
    const raw = localStorage.getItem(DRAFT_CLEANUPS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const now = Date.now();
    const entries = Object.entries(parsed as Record<string, unknown>).slice(0, DRAFT_CLEANUPS_MAX);
    for (const [sid, value] of entries) {
      if (!sid || isDraftSession(sid) || !value || typeof value !== "object") continue;
      const v = value as { notBefore?: unknown; firstEmptyAt?: unknown };
      const notBefore =
        typeof v.notBefore === "number" && Number.isFinite(v.notBefore) ? v.notBefore : 0;
      const firstEmptyAt =
        typeof v.firstEmptyAt === "number" &&
        Number.isFinite(v.firstEmptyAt) &&
        v.firstEmptyAt > 0 &&
        v.firstEmptyAt <= now + 60_000
          ? v.firstEmptyAt
          : null;
      draftCleanups.set(sid, { firstEmptyAt, notBefore, timer: null, inFlight: false });
    }
    persistDraftCleanups();
    for (const sid of [...draftCleanups.keys()]) void checkDraftSessionCleanup(sid);
  } catch {
    /* ignore malformed bookkeeping */
  }
}

function scheduleDraftCleanup(sid: string, delay: number): void {
  const entry = draftCleanups.get(sid);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void checkDraftSessionCleanup(sid);
  }, Math.max(0, delay));
}

async function checkDraftSessionCleanup(sid: string): Promise<void> {
  const entry = draftCleanups.get(sid);
  if (!entry || entry.inFlight) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.inFlight = true;
  try {
    const probe = await probeSessionState(sid);
    if (!draftCleanups.has(sid)) return;
    if (!probe.ok) {
      if (probe.gone) {
        draftCleanups.delete(sid);
        persistDraftCleanups();
        return;
      }
      scheduleDraftCleanup(sid, 1_000); // inconclusive: keep, retry
      return;
    }
    lastInboxIDs.set(sid, inboxIDsOf(probe.inbox));
    const empty = probe.messages.length === 0 && probe.inbox.length === 0 && !probe.active;
    if (!empty) {
      draftCleanups.delete(sid);
      persistDraftCleanups();
      void refreshSessions(); // kept: user may have a delivered message here
      return;
    }
    const now = Date.now();
    if (entry.firstEmptyAt === null) {
      entry.firstEmptyAt = now;
      persistDraftCleanups();
    }
    const secondReadAt = Math.max(entry.firstEmptyAt + DRAFT_DELETE_RECHECK_MS, entry.notBefore);
    if (now < secondReadAt) {
      scheduleDraftCleanup(sid, secondReadAt - now);
      return;
    }
    try {
      await api.deleteSession(sid);
      draftCleanups.delete(sid);
      persistDraftCleanups();
      void refreshSessions();
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 404) {
        draftCleanups.delete(sid);
        persistDraftCleanups();
        return;
      }
      // Deletion failed (e.g. proxy/network blip): keep verifying before any retry.
      scheduleDraftCleanup(sid, 1_000);
    }
  } finally {
    entry.inFlight = false;
  }
}

function requestDraftSessionCleanup(sid: string, opts: { notBefore?: number } = {}): void {
  if (!sid || isDraftSession(sid)) return;
  const existing = draftCleanups.get(sid);
  if (existing) {
    if (opts.notBefore !== undefined) existing.notBefore = Math.max(existing.notBefore, opts.notBefore);
    persistDraftCleanups();
    if (!existing.inFlight && !existing.timer) scheduleDraftCleanup(sid, 0);
    return;
  }
  if (draftCleanups.size >= DRAFT_CLEANUPS_MAX) {
    // Bounded: drop the oldest pending notification rather than growing
    // localStorage/memory without limit (the session itself stays intact).
    const oldest = draftCleanups.keys().next().value;
    if (oldest) {
      const old = draftCleanups.get(oldest);
      if (old?.timer) clearTimeout(old.timer);
      draftCleanups.delete(oldest);
    }
  }
  draftCleanups.set(sid, {
    firstEmptyAt: null,
    notBefore: opts.notBefore ?? 0,
    timer: null,
    inFlight: false,
  });
  persistDraftCleanups();
  void checkDraftSessionCleanup(sid);
}

function recordSendFailure(
  sessionID: string,
  text: string,
  err: unknown,
  ctx: {
    beforeIDs?: Set<string>;
    beforeInboxIDs?: Set<string>;
    definite?: boolean;
    kind?: SendCheckKind;
    shellCommand?: string;
    commandName?: string;
    commandArgs?: string;
    stagedSend?: SentDraftRecord;
  } = {},
) {
  const base = structuredSendError(err);
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== "number" || status >= 500) void probeService();
  // Only a 4xx engine answer or a failed session creation (ctx.definite) is
  // definite. Network errors, timeouts, 5xx (502/503/504/524) and a dead
  // serviceOK flag may all have admitted the prompt engine-side.
  const definite =
    ctx.definite === true ||
    (typeof status === "number" && status >= 400 && status < 500);
  const uiSessionID = preparedDrafts.has(sessionID) ? DRAFT_SESSION_ID : sessionID;
  if (definite) {
    forgetSentDraft(ctx.stagedSend);
    const error: StructuredError = { type: base.type, message: `Not sent — ${base.message}` };
    console.warn("send failed:", error.type, error.message);
    setState({ sendErrors: { ...state.sendErrors, [uiSessionID]: error } });
    return;
  }
  setState({
    sendErrors: {
      ...state.sendErrors,
      [uiSessionID]: { type: "send-unconfirmed", message: "Checking whether this message was delivered…" },
    },
  });
  const failedAt = Date.now();
  if (preparedDrafts.has(sessionID)) {
    // Safe-delete verification starts observing right away, but never deletes
    // before the send recheck window has passed.
    requestDraftSessionCleanup(sessionID, { notBefore: failedAt + SEND_RECHECK_MS });
  }
  unconfirmedSends.push({
    sessionID,
    uiSessionID,
    kind: ctx.kind ?? "prompt",
    text,
    shellCommand: ctx.shellCommand,
    commandName: ctx.commandName,
    commandArgs: ctx.commandArgs,
    beforeIDs: ctx.beforeIDs ?? new Set(),
    beforeInboxIDs: ctx.beforeInboxIDs ?? knownInboxBaseline(sessionID),
    failedAt,
    baseType: base.type,
    baseMessage: base.message,
    stagedSend: ctx.stagedSend,
  });
  void verifyUnconfirmedSends();
}

export async function activateSkill(id: string) {
  const sid = state.currentSessionID;
  if (!sid || isDraftSession(sid)) return;
  await api.activateSkill(sid, id);
  void refreshQueues();
}

export async function interrupt(sessionID?: string) {
  const sid = sessionID ?? state.currentSessionID;
  if (!sid || isDraftSession(sid)) return;
  disarmInterrupt();
  // The response says whether an active execution was ACTUALLY interrupted.
  // Claiming a stop we did not make leaves the UI lying about a run that is
  // still going, so only the confirmed case clears optimistically.
  let interrupted: boolean | undefined;
  try {
    const res = await api.interrupt(sid);
    interrupted = res?.interrupted;
  } catch (err) {
    // A failed abort must not read as a successful stop.
    pushRunNotice(sid, "failed", err instanceof Error ? err.message : String(err));
    return;
  }
  if (interrupted === false) {
    // Nothing was interrupted (already settling, or owned elsewhere). Leave
    // the flags to the events/poll reconciliation: `running` keeps the tier
    // LIVE, so the transcript reconcile settles it within a tick.
    return;
  }
  // Reflect the confirmed stop immediately; events/poll confirm after.
  noteRunEnd(sid);
  setState({
    running: { ...state.running, [sid]: false },
    queued: { ...state.queued, [sid]: false },
  });
}

/** How long the armed interrupt confirmation stays live before resetting. */
const INTERRUPT_ARM_MS = 2500;
let interruptArmTimer: ReturnType<typeof setTimeout> | null = null;

function disarmInterrupt() {
  if (interruptArmTimer) {
    clearTimeout(interruptArmTimer);
    interruptArmTimer = null;
  }
  if (state.interruptArmed) setState({ interruptArmed: false });
}

/**
 * The Esc handler behind "esc to interrupt": the first press only ARMS the
 * abort (the composer swaps its status line for a yellow confirm hint); a
 * second press inside INTERRUPT_ARM_MS actually interrupts. Left
 * unconfirmed, the hint self-reverts and the next Esc re-arms.
 */
export function requestInterrupt() {
  const sid = state.currentSessionID;
  if (!sid || !state.running[sid]) return;
  if (!state.interruptArmed) {
    if (interruptArmTimer) clearTimeout(interruptArmTimer);
    setState({ interruptArmed: true });
    interruptArmTimer = setTimeout(() => {
      interruptArmTimer = null;
      setState({ interruptArmed: false });
    }, INTERRUPT_ARM_MS);
    return;
  }
  void interrupt();
}

/**
 * TUI parity for the `ctrl+b` / `session.background` keybind: move this
 * session's synchronous (task-tool) subagents to background runs so they
 * keep working when the parent step ends.
 */
export async function backgroundSubagents(sessionID: string) {
  try {
    await api.sessionBackground(sessionID);
    debouncedRefreshSessions();
  } catch (err) {
    console.warn("backgroundSubagents failed:", err);
  }
}

/**
 * Answer one permission request.
 *
 * Only remove it from the queue once the engine has ACCEPTED the reply. The
 * old version removed it in a `finally`, so a failed POST (a body rejection on
 * an engine whose reply field differs, a 404, a dropped request) made the panel
 * vanish while the agent stayed blocked on the request — and then a plugin
 * countdown approved it for you a few seconds later. That read as "I clicked
 * allow and nothing happened". Keeping it pending lets the user retry, and the
 * per-session listing reconciles it away once it really lands.
 */
export async function replyPermission(
  requestID: string,
  reply: "once" | "always" | "reject",
  message?: string,
): Promise<boolean> {
  const req = state.permissions.find((p) => p.id === requestID);
  if (!req) return false;
  try {
    await api.replyPermission(req.sessionID, requestID, reply, message);
  } catch (err) {
    log("panel", `permission reply FAILED ${requestID}:`, err instanceof Error ? err.message : String(err));
    return false; // keep pending so the user can retry
  }
  setState({ permissions: state.permissions.filter((p) => p.id !== requestID) });
  return true;
}

export async function replyForm(
  formID: string,
  answer: Record<string, string | number | boolean | string[]>,
): Promise<boolean> {
  const form = state.forms.find((f) => f.id === formID);
  if (!form) return false;
  try {
    await api.replyForm(form.sessionID, formID, answer);
  } catch (err) {
    log("panel", `form reply FAILED ${formID}:`, err instanceof Error ? err.message : String(err));
    return false;
  }
  setState({ forms: state.forms.filter((f) => f.id !== formID) });
  return true;
}

export async function cancelForm(formID: string): Promise<boolean> {
  const form = state.forms.find((f) => f.id === formID);
  if (!form) return false;
  try {
    await api.cancelForm(form.sessionID, formID);
  } catch (err) {
    log("panel", `form cancel FAILED ${formID}:`, err instanceof Error ? err.message : String(err));
    return false;
  }
  setState({ forms: state.forms.filter((f) => f.id !== formID) });
  return true;
}

export async function replyQuestion(requestID: string, answers: QuestionAnswer[]): Promise<boolean> {
  // Native question request (newer engines) …
  const req = state.questions.find((q) => q.id === requestID);
  if (req) {
    try {
      await api.sessionQuestionReply(req.sessionID, requestID, answers);
    } catch (err) {
      log("panel", `question reply FAILED ${requestID}:`, err instanceof Error ? err.message : String(err));
      return false; // keep pending so the user can retry
    }
    setState({ questions: state.questions.filter((q) => q.id !== requestID) });
    return true;
  }
  // … or a question delivered as a form: answers map back to {"q0": value}.
  const form = state.forms.find((f) => f.id === requestID && isQuestionForm(f));
  if (!form) return false;
  const answer: Record<string, string | string[]> = {};
  form.fields.forEach((field, i) => {
    const picked = answers[i] ?? [];
    // The FIELD TYPE decides the wire shape (verified against the engine):
    // multiselect fields demand an ARRAY of option values (+ custom strings),
    // string fields demand ONE string. A wrong shape is rejected with
    // FormInvalidAnswerError and the request stays pending.
    const multi = field.type === "multiselect";
    answer[field.key] = multi ? picked : (picked[0] ?? "");
  });
  try {
    await api.replyForm(form.sessionID, form.id, answer);
  } catch (err) {
    // Keep the form pending so the user can retry — removing it here made a
    // failed submit look like a silent no-op (and hid the request forever).
    log("panel", `question reply FAILED ${form.id}:`, err instanceof Error ? err.message : String(err));
    return false;
  }
  setState({ forms: state.forms.filter((f) => f.id !== form.id) });
  return true;
}

export async function rejectQuestion(requestID: string) {
  const req = state.questions.find((q) => q.id === requestID);
  if (req) {
    try {
      await api.sessionQuestionReject(req.sessionID, requestID);
    } catch (err) {
      log("panel", `question reject FAILED ${requestID}:`, err instanceof Error ? err.message : String(err));
      return;
    }
    setState({ questions: state.questions.filter((q) => q.id !== requestID) });
    return;
  }
  const form = state.forms.find((f) => f.id === requestID && isQuestionForm(f));
  if (!form) return;
  await cancelForm(form.id);
}

/**
 * Esc / overlay-click / ✕ on the pending-request popup: cancel whichever
 * kind is on top. Permissions and questions are rejected, forms cancelled —
 * each is the "make it stop" reply for its surface.
 */
export function cancelPendingRequest(item: PendingRequest) {
  if (item.kind === "permission") void replyPermission(item.req.id, "reject");
  else if (item.kind === "question") void rejectQuestion(item.req.id);
  else if (item.kind === "confirmation") return;
  else void cancelForm(item.req.id);
}

// ---- optimistic draft session --------------------------------------------
//
// "New session" never creates anything server-side up front: it opens a
// client-only draft bound to a workspace. The real POST /api/session happens
// only when the first message is sent. Clicking New again while a draft is
// open re-binds it (never duplicates); opening a real session discards it.

/**
 * Open (or retarget) the draft. Idempotent by design: pressing New twice —
 * even in different workspaces — leaves exactly one draft, pointed at the
 * last requested workspace.
 */
export function startDraftSession(directory?: string | null) {
  // No explicit pick: inherit the workspace of the session being viewed, so
  // "New session" keeps you in place. Subagents may not carry a location of
  // their own — fall back to their parent's.
  const dirOf = (sid?: string | null): string | undefined => {
    if (!sid || isDraftSession(sid)) return undefined;
    const s = state.sessions.find((x) => x.id === sid) ?? state.sessionDetails[sid];
    return s?.location?.directory;
  };
  const current = state.currentSessionID && !isDraftSession(state.currentSessionID)
    ? state.sessions.find((x) => x.id === state.currentSessionID) ?? state.sessionDetails[state.currentSessionID]
    : undefined;
  const inherited =
    dirOf(state.currentSessionID) ?? (current?.parentID ? dirOf(current.parentID) : undefined);
  const workspace = directory ?? state.pendingWorkspace ?? state.draftWorkspace ?? inherited ?? null;
  const retarget = isDraftSession(state.currentSessionID);
  const leaving = state.currentSessionID;
  log("session", `draft ${retarget ? "retarget" : "open"} (workspace=${workspace ?? "default"})`);
  const nextPanes = withMainPaneSession(DRAFT_SESSION_ID);
  setState({
    currentSessionID: DRAFT_SESSION_ID,
    panes: nextPanes,
    focusedPane: MAIN_PANE,
    draftWorkspace: workspace,
    pendingWorkspace: null,
    // The previous main session just unmounted — keep only still-mounted streams.
    live: pruneLiveForPanes(nextPanes),
    // A fresh surface must not inherit uncommitted picks from the previous
    // session — they were never sent anywhere. Model picks are keyed per
    // session, so drop the LEFT session's slot and any stale draft slot (a
    // re-targeted draft keeps its own pick).
    ...(retarget
      ? {}
      : {
          pendingAgent: null,
          pendingModels: withoutSession(withoutSession(state.pendingModels, leaving), DRAFT_SESSION_ID),
        }),
  });
  if (typeof window !== "undefined") updateSessionHistory(DRAFT_SESSION_ID, "push");
}

/** Sidebar highlight: mark a workspace as the next new session's target. */
export function setPendingWorkspace(directory: string | null) {
  setState({ pendingWorkspace: directory });
}

export function setHighlightMessage(sessionID: string, messageID: string, query?: string) {
  const normalized = (query ?? "").trim();
  // Re-navigating to the same message/query still bumps the tick so the
  // consumer can re-highlight (re-click on an already-selected hit).
  const same =
    state.highlightMessageID === messageID &&
    state.highlightSessionID === sessionID &&
    (state.highlightQuery ?? "") === normalized;
  setState({
    highlightSessionID: sessionID,
    highlightMessageID: messageID,
    highlightQuery: normalized || null,
    highlightTick: same ? state.highlightTick + 1 : state.highlightTick + 1,
  });
}

export function clearHighlightMessage() {
  setState({ highlightSessionID: null, highlightMessageID: null, highlightQuery: null });
}

/**
 * Turn the draft into a real session and deliver its first message.
 * Returns the created session id. Safe against double-invocation via the
 * materializing flag (the composer awaits this before its send).
 */
let materializing = false;

/**
 * Create a REAL server-side session bound to a workspace (model-pinned via
 * the resolved default). Shared by draft materialization and the split
 * picker's "start a new session" flow.
 */
export async function createRealSession(
  directory: string | null,
  machine?: string | null,
): Promise<string> {
  const targetMachine = machine === undefined ? rememberedNewSessionMachine() : machine;
  const model = await resolveDefaultModel(targetMachine);
  const res = await api.createSession(
    {
      title: null,
      agent: null,
      model: model ?? null,
      location: directory ? { directory } : null,
    },
    { machine: targetMachine },
  );
  const sid = res.data.id;
  noteSessionMachine(sid, targetMachine);
  if (model) log("model", `new session ${sid} -> ${model.providerID}/${model.id}`);
  await refreshSessions();
  await loadSessionDetail(sid);
  return sid;
}

/** Sessions created by the legacy materializeDraft path that still own the draft entry. */
const materializedDraftSessions = new Set<string>();

export async function materializeDraft(text: string): Promise<string> {
  if (!isDraftSession(state.currentSessionID) && state.draftWorkspace === null) {
    throw new Error("no draft session");
  }
  if (materializing) throw new Error("draft already materializing");
  materializing = true;
  try {
    const directory = state.draftWorkspace;
    log("session", `draft -> create (workspace=${directory ?? "default"})`);
    let sid: string;
    try {
      sid = await createRealSession(directory);
    } catch (err) {
      recordSendFailure(DRAFT_SESSION_ID, text, err, { definite: true });
      throw err;
    }
    materializedDraftSessions.add(sid);
    // Carry any optimistic user copy across so the transcript never blanks
    // between the draft surface and the real session.
    const draftMessages = state.messages[DRAFT_SESSION_ID] ?? [];
    seenEventIDs.clear();
    const nextPanes = withMainPaneSession(sid);
    // Carry a draft-era model pick over to the real session key so
    // `ensureSessionModel(sid)` commits it on this very send; drop the draft
    // slot regardless (it no longer exists after this).
    const draftPick = state.pendingModels[DRAFT_SESSION_ID];
    let pendingModels = withoutSession(state.pendingModels, DRAFT_SESSION_ID);
    if (draftPick && !pendingModels[sid]) pendingModels = { ...pendingModels, [sid]: draftPick };
    setState({
      currentSessionID: sid,
      panes: nextPanes,
      focusedPane: MAIN_PANE,
      draftWorkspace: null,
      live: pruneLiveForPanes(nextPanes),
      messages: { ...state.messages, [sid]: draftMessages, [DRAFT_SESSION_ID]: [] },
      pendingModels,
    });
    rememberLastSession(sid);
    // /new-session replaces itself with the canonical URL — no extra history entry.
    if (typeof window !== "undefined") updateSessionHistory(sid, "replace");
    return sid;
  } finally {
    materializing = false;
  }
}

interface PreparedDraft {
  sid: string;
  workspace: string | null;
  draftMessages: MessageInfo[];
  draftPick: ModelRef | undefined;
  /** Raw draft text that was sent, so a late commit only clears it when unchanged. */
  draftText: string;
}

const preparedDrafts = new Map<string, PreparedDraft>();
let latestPreparedSid: string | null = null;

function draftTextMatches(d: PreparedDraft): boolean {
  return getDraft(DRAFT_SESSION_ID).text === d.draftText;
}

function clearDraftIfUnchanged(d: PreparedDraft): void {
  if (getDraft(DRAFT_SESSION_ID).text === d.draftText) setDraftText(DRAFT_SESSION_ID, "");
}

/**
 * Composer draft send: create the real session without leaving the draft
 * surface yet, so a failed first send can keep the typed text/attachments/
 * pastes exactly where they were and clean up an empty session safely later.
 */
export async function prepareDraftSend(text: string): Promise<string> {
  if (!isDraftSession(state.currentSessionID) && state.draftWorkspace === null) {
    throw new Error("no draft session");
  }
  if (materializing) throw new Error("draft already materializing");
  materializing = true;
  try {
    const directory = state.draftWorkspace;
    log("session", `draft -> prepare (workspace=${directory ?? "default"})`);
    let sid: string;
    try {
      const targetMachine = rememberedNewSessionMachine();
      const model = await resolveDefaultModel(targetMachine);
      const res = await api.createSession(
        {
          title: null,
          agent: null,
          model: model ?? null,
          location: directory ? { directory } : null,
        },
        { machine: targetMachine },
      );
      sid = res.data.id;
      noteSessionMachine(sid, targetMachine);
      if (model) log("model", `new session ${sid} -> ${model.providerID}/${model.id}`);
    } catch (err) {
      recordSendFailure(DRAFT_SESSION_ID, text, err, { definite: true });
      throw err;
    }
    const draftPick = state.pendingModels[DRAFT_SESSION_ID];
    preparedDrafts.set(sid, {
      sid,
      workspace: directory,
      draftMessages: state.messages[DRAFT_SESSION_ID] ?? [],
      draftPick,
      draftText: text,
    });
    latestPreparedSid = sid;
    if (draftPick) setState({ pendingModels: { ...state.pendingModels, [sid]: draftPick } });
    return sid;
  } finally {
    // Session creation is done; other new sessions are never blocked while
    // this send (or its late confirmation) is in flight.
    materializing = false;
  }
}

/** Remove a prepared draft's local bookkeeping without switching or deleting. */
function detachPreparedDraft(sid: string): PreparedDraft | undefined {
  const d = preparedDrafts.get(sid);
  if (!d) return undefined;
  preparedDrafts.delete(sid);
  if (latestPreparedSid === sid) latestPreparedSid = null;
  const messages = { ...state.messages };
  delete messages[sid];
  setState({
    pendingModels: withoutSession(state.pendingModels, sid),
    messages,
  });
  return d;
}

function abandonPreparedDraft(sid: string, opts: { notBefore?: number } = {}): void {
  const d = detachPreparedDraft(sid);
  if (!d) return;
  // Deletion is never done straight away: requestDraftSessionCleanup requires
  // two successful empty + inactive reads at least 5 s apart (and after
  // notBefore). If in doubt the session is kept.
  requestDraftSessionCleanup(sid, opts);
}

/**
 * Commit a successfully prepared draft: switch the surface to the real session.
 * `late` is used when an unconfirmed send is confirmed after the fact: only
 * switch if the user is still on that exact draft with unchanged text; never
 * clear text that changed meanwhile.
 */
export function commitPreparedDraft(sid: string, opts: { late?: boolean } = {}): boolean {
  const d = preparedDrafts.get(sid);
  if (!d) return false;
  const stagedSend = findPreparedSentDraft(sid);
  const stillOnDraft =
    state.currentSessionID === DRAFT_SESSION_ID &&
    state.draftWorkspace === d.workspace &&
    latestPreparedSid === sid;
  const sameDraft = stillOnDraft && draftTextMatches(d);
  // A late confirmation only switches back while the user is still on this
  // exact unchanged draft. A normal successful send switches when still on
  // the same draft (carrying text edited in flight), but never yanks the user
  // away from a conversation they navigated to while the prompt was in flight.
  if (!stillOnDraft || (opts.late && !sameDraft)) {
    const otherDraftActive =
      state.currentSessionID === DRAFT_SESSION_ID &&
      latestPreparedSid !== null &&
      latestPreparedSid !== sid;
    preparedDrafts.delete(sid);
    if (latestPreparedSid === sid) latestPreparedSid = null;
    // Confirmation still consumes exactly the sent items from the draft key,
    // while preserving anything edited or staged meanwhile.
    confirmSentDraft(stagedSend);
    releasePreparedSentDraft(sid, stagedSend);
    if (!otherDraftActive) clearDraftIfUnchanged(d);
    if (!opts.late) void loadSessionDetail(sid);
    void refreshSessions();
    return false;
  }
  // If the user edited the draft while this send was in flight, carry that
  // buffer onto the target session so the composer's session-change restore
  // keeps it (never cleared, never stranded under the draft key).
  const draftNow = getDraft(DRAFT_SESSION_ID).text;
  const draftChanged = draftNow !== d.draftText;
  // Confirm the sent items before moving what is left to the real session.
  confirmSentDraft(stagedSend);
  preparedDrafts.delete(sid);
  if (latestPreparedSid === sid) latestPreparedSid = null;
  seenEventIDs.clear();
  const nextPanes = withMainPaneSession(sid);
  const draftMessages = state.messages[DRAFT_SESSION_ID] ?? d.draftMessages;
  const sidMessages = state.messages[sid] ?? [];
  const combined = [...draftMessages, ...sidMessages].sort(
    (a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id),
  );
  let pendingModels = withoutSession(state.pendingModels, DRAFT_SESSION_ID);
  if (d.draftPick && !pendingModels[sid]) pendingModels = { ...pendingModels, [sid]: d.draftPick };
  setState({
    currentSessionID: sid,
    panes: nextPanes,
    focusedPane: MAIN_PANE,
    draftWorkspace: null,
    live: pruneLiveForPanes(nextPanes),
    messages: { ...state.messages, [sid]: combined, [DRAFT_SESSION_ID]: [] },
    pendingModels,
  });
  rememberLastSession(sid);
  if (typeof window !== "undefined") updateSessionHistory(sid, "replace");
  if (stagedSend) {
    moveDraftSession(DRAFT_SESSION_ID, sid);
    releasePreparedSentDraft(sid, stagedSend);
  } else if (draftChanged) {
    moveDraftSession(DRAFT_SESSION_ID, sid);
  } else {
    clearDraftIfUnchanged(d);
  }
  void refreshSessions();
  void loadSessionDetail(sid);
  void fetchReplay(sid);
  ensureSessionWait(sid);
  return true;
}

/** Composer catch for a failed first send: safe cleanup unless unconfirmed check owns it. */
export function preparedDraftSendFailed(sid: string): void {
  if (!preparedDrafts.has(sid)) return;
  if (unconfirmedSends.some((c) => c.sessionID === sid)) return;
  abandonPreparedDraft(sid, { notBefore: Date.now() });
}

export async function newSession(options: { history?: "push" | "replace" } = {}) {
  // Legacy entry point (palette, ctrl+n): now opens the free draft instead
  // of creating a server-side session immediately.
  void options;
  startDraftSession(null);
}

export async function switchAgent(sessionID: string, agent: string) {
  // Dirty-detector switching: record locally, commit at send time. Switching
  // back before sending means nothing was ever persisted — no "Agent
  // switched to …" note, no engine round-trip.
  setState({ pendingAgent: agent });
  void sessionID;
}

export async function switchModel(sessionID: string, model: ModelRef) {
  // Same dirty-detector contract as switchAgent: local until the next send,
  // but keyed per session so a pick in one split pane can neither show up in
  // nor commit to another.
  setState({ pendingModels: { ...state.pendingModels, [sessionID]: model } });
}

export async function renameSession(sessionID: string, title: string) {
  await api.renameSession(sessionID, title);
  await refreshSessions();
}

export async function forkSession(sessionID: string, boundary: ForkBoundary) {
  const res = await api.forkSession(sessionID, boundary);
  await refreshSessions();
  return res.data.id;
}

export async function exportSession(sessionID: string) {
  const res = await api.exportSession(sessionID);
  return res.data;
}

export async function compactSession(sessionID: string, delivery: CompactDelivery = "steer") {
  await api.compactSession(sessionID, delivery);
  await refreshSessions();
}

interface UndoRestoreRecord {
  restoredText: string;
  baselineText: string;
  baselinePicked: PickedDraftFile[];
  baselineAttachments: ReturnType<typeof getDraft>["attachments"];
  baselinePasteBlocks: ReturnType<typeof getDraft>["pasteBlocks"];
  baselineUploads: ReturnType<typeof getDraft>["uploads"];
  expectedText: string;
  expectedPickedPaths: string[];
  expectedAttachmentKeys: string[];
  expectedPasteBlockIDs: string[];
  expectedUploadIDs: string[];
}

/** Per-session record of what /undo staged, so /redo can clear an untouched restore. */
const undoRestores = new Map<string, UndoRestoreRecord>();

function attachmentKey(a: { name?: string; uri: string }): string {
  return `${a.name ?? ""}|${a.uri}`;
}

function undoFileShape(files: FileAttachment[]): {
  pickedPaths: string[];
  attachmentKeys: string[];
} {
  const pickedPaths: string[] = [];
  const attachmentKeys: string[] = [];
  for (const file of files) {
    const mime =
      engineImageMimeFromName(file.name) ??
      (isEngineImageMime(file.mime) ? normalizeImageMime(file.mime) : undefined);
    if (mime) {
      let uri = "";
      if (file.data) uri = `data:${mime};base64,${file.data}`;
      else if (file.source?.type === "uri") uri = file.source.uri;
      if (!uri) continue;
      attachmentKeys.push(attachmentKey({ name: file.name || "image", uri }));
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
    if (path) pickedPaths.push(path);
  }
  return { pickedPaths, attachmentKeys };
}

function matchesUndoExpectation(
  record: UndoRestoreRecord,
  draft: ReturnType<typeof getDraft>,
  allowEmptyText: boolean,
): boolean {
  // The /redo slash action clears the typed command from the box before
  // calling redoSession; an empty box there is not an edited restore.
  const sameText = draft.text === record.expectedText || (allowEmptyText && draft.text === "");
  if (!sameText) return false;
  if (draft.pickedFiles.length !== record.expectedPickedPaths.length) return false;
  if (!draft.pickedFiles.every((f, i) => f.path === record.expectedPickedPaths[i])) return false;
  if (draft.attachments.length !== record.expectedAttachmentKeys.length) return false;
  if (!draft.attachments.every((a, i) => attachmentKey(a) === record.expectedAttachmentKeys[i])) return false;
  if (draft.pasteBlocks.length !== record.expectedPasteBlockIDs.length) return false;
  if (!draft.pasteBlocks.every((b, i) => b.id === record.expectedPasteBlockIDs[i])) return false;
  if (draft.uploads.length !== record.expectedUploadIDs.length) return false;
  if (!draft.uploads.every((u, i) => u.id === record.expectedUploadIDs[i])) return false;
  return true;
}

function rememberUndoRestore(sessionID: string, text: string, files: FileAttachment[]): void {
  const draft = getDraft(sessionID);
  const prev = undoRestores.get(sessionID);
  // Consecutive undos belong to the same chain: keep the draft that existed
  // before the first undo as the baseline to restore on redo.
  const base = prev && matchesUndoExpectation(prev, draft, false) ? prev : undefined;
  const restored = undoFileShape(files);
  const currentPickedPaths = draft.pickedFiles.map((f) => f.path);
  const expectedPickedPaths = [
    ...currentPickedPaths,
    ...restored.pickedPaths.filter((p) => !currentPickedPaths.includes(p)),
  ];
  const currentAttachmentKeys = draft.attachments.map(attachmentKey);
  const expectedAttachmentKeys = [
    ...currentAttachmentKeys,
    ...restored.attachmentKeys.filter((k) => !currentAttachmentKeys.includes(k)),
  ];
  undoRestores.set(sessionID, {
    restoredText: text,
    baselineText: base ? base.baselineText : draft.text,
    baselinePicked: base
      ? base.baselinePicked.map((f) => ({ ...f }))
      : draft.pickedFiles.map((f) => ({ ...f })),
    baselineAttachments: base
      ? base.baselineAttachments.map((a) => ({ ...a }))
      : draft.attachments.map((a) => ({ ...a })),
    baselinePasteBlocks: base ? [...base.baselinePasteBlocks] : [...draft.pasteBlocks],
    baselineUploads: base ? [...base.baselineUploads] : [...draft.uploads],
    expectedText: text,
    expectedPickedPaths,
    expectedAttachmentKeys,
    expectedPasteBlockIDs: draft.pasteBlocks.map((b) => b.id),
    expectedUploadIDs: draft.uploads.map((u) => u.id),
  });
}

/** /redo clears the composer content its /undo restored, unless the user changed it. */
function clearUndoRestore(sessionID: string): void {
  const record = undoRestores.get(sessionID);
  if (!record) return;
  undoRestores.delete(sessionID);
  // Redo before the composer consumed the one-shot restore: drop it so it
  // cannot land in the box after the redone message.
  if (state.revertPrompt === record.restoredText) {
    setState({ revertPrompt: null, revertFiles: [] });
  }
  const draft = getDraft(sessionID);
  if (!matchesUndoExpectation(record, draft, true)) return;
  const baselineAttachmentKeys = new Set(record.baselineAttachments.map(attachmentKey));
  const restoredAnAttachment = record.expectedAttachmentKeys.some(
    (k) => !baselineAttachmentKeys.has(k),
  );
  if (!restoredAnAttachment) {
    // Only text (and plain picked files) were restored: clear those, keep the rest.
    setDraftTextFor(sessionID, record.baselineText);
    setDraftPickedFilesFor(sessionID, record.baselinePicked);
    return;
  }
  // Restored images live in the draft store and only the full-reset path can
  // remove them; replay the pre-undo draft afterwards.
  forgetDraftSession(sessionID);
  if (record.baselinePasteBlocks.length > 0) savePasteBlocks(sessionID, record.baselinePasteBlocks);
  setDraftTextFor(sessionID, record.baselineText);
  setDraftPickedFilesFor(sessionID, record.baselinePicked);
  setDraftUploadsFor(sessionID, record.baselineUploads);
  if (record.baselineAttachments.length > 0) {
    // Re-stage pre-existing images through the composer's restore channel.
    setState({
      revertPrompt: record.baselineText,
      revertFiles: record.baselineAttachments.map((a) => ({
        data: "",
        mime: a.mime,
        source: { type: "uri" as const, uri: a.uri },
        name: a.name,
      })),
    });
  }
}

/**
 * TUI session.undo: abort a running engine run, stage a revert at the last
 * user message, and hand its text back to the composer (via `revertPrompt`).
 */
export async function undoSession(sessionID: string) {
  if (state.running[sessionID]) await interrupt(sessionID);
  const detail =
    state.sessionDetails[sessionID] ??
    (await api.getSession(sessionID).then((r) => r.data).catch(() => undefined));
  const revertMessageID = revertMarkerFor(state, sessionID, detail ?? undefined);
  // Consecutive undos walk backwards: start from the already-reverted view.
  const visible = applyRevertView(state.messages[sessionID] ?? [], revertMessageID);
  const lastUser = [...visible].reverse().find((m) => m.type === "user");
  if (!lastUser || lastUser.id.startsWith("msg_local_")) return;
  try {
    await api.revertStage(sessionID, lastUser.id);
    // Mirror the staged cut immediately — the SSE event confirms later.
    setRevertMarker(sessionID, lastUser.id);
  } finally {
    void loadSessionDetail(sessionID, { after: nowTick() });
    void loadMessages(sessionID, { after: nowTick() });
    debouncedRefreshSessions();
  }
  const files =
    lastUser.type === "user" ? (lastUser as { files?: FileAttachment[] }).files ?? [] : [];
  rememberUndoRestore(sessionID, lastUser.text ?? "", files);
  setState({ revertPrompt: lastUser.text ?? null, revertFiles: files });
}

/** TUI session.redo: revert forward to the next user message, or clear. */
export async function redoSession(sessionID: string) {
  const detail =
    state.sessionDetails[sessionID] ??
    (await api.getSession(sessionID).then((r) => r.data).catch(() => undefined));
  const revertMessageID = revertMarkerFor(state, sessionID, detail ?? undefined);
  if (!revertMessageID) return;
  try {
    // Full array, NOT the reverted view: redo steps FORWARD past the cut.
    const messages = state.messages[sessionID] ?? [];
    const nextUser = messages.find((m) => m.type === "user" && m.id > revertMessageID);
    if (!nextUser) {
      await api.revertClear(sessionID);
      setRevertMarker(sessionID, null);
    } else {
      await api.revertStage(sessionID, nextUser.id);
      setRevertMarker(sessionID, nextUser.id);
    }
    clearUndoRestore(sessionID);
  } finally {
    void loadSessionDetail(sessionID, { after: nowTick() });
    void loadMessages(sessionID, { after: nowTick() });
    debouncedRefreshSessions();
  }
}

export function startEditAtMessage(sessionID: string, messageID: string, text: string) {
  // Staged — not committed until the user actually sends. Accident-free: no history is truncated on click.
  const message = (state.messages[sessionID] ?? []).find((m) => m.id === messageID);
  const files =
    message && message.type === "user" ? (message as { files?: FileAttachment[] }).files ?? [] : [];
  setState({
    pendingEdit: { sessionID, messageID, originalText: text ?? "", files },
    revertPrompt: text ?? null,
    revertFiles: files,
  });
}

export function clearPendingEdit() {
  setState({ pendingEdit: null });
  // keep revertPrompt as-is if already consumed; otherwise clear it if it matches the pending edit
}

export async function commitPendingEdit(sessionID: string) {
  const pending = state.pendingEdit;
  if (!pending || pending.sessionID !== sessionID) return;
  if (state.running[sessionID]) await interrupt(sessionID);
  try {
    await api.revertStage(sessionID, pending.messageID);
  } finally {
    void loadSessionDetail(sessionID, { after: nowTick() });
    void loadMessages(sessionID, { after: nowTick() });
    debouncedRefreshSessions();
  }
  // The engine auto-commits a staged revert when the NEXT prompt arrives
  // (verified: `session.revert.committed` fires as the prompt is processed
  // and history shrinks to the post-revert turns). Model that locally RIGHT
  // NOW — cut the transcript at the edited message and point the marker at
  // it — so the imminent send can never race the async detail refresh.
  // This is the fix for the "old and new message both visible" / "where did
  // my response go" edit bug: commitRevertOptimistically (at send time) used
  // to read a STALE pre-stage detail, cut nothing, and a lagging staged
  // detail could then hide the new turn behind a view cut.
  const messages = state.messages[sessionID] ?? [];
  const idx = messages.findIndex((m) => m.id === pending.messageID);
  const truncated = idx === -1 ? messages : messages.slice(0, idx);
  setState({
    messages: { ...state.messages, [sessionID]: truncated },
    revertMarkers: { ...state.revertMarkers, [sessionID]: pending.messageID },
    pendingEdit: null,
  });
}

export async function editAtMessage(sessionID: string, messageID: string, text: string) {
  // Legacy immediate path (kept for compat) — now just stages.
  startEditAtMessage(sessionID, messageID, text);
}

export async function forkAtMessage(sessionID: string, messageID: string) {
  const res = await api.forkSession(sessionID, { type: "before", messageID });
  const newID = res.data.id;
  if (newID) await selectSession(newID);
  return newID;
}

export function toolStateFor(part: { state?: ToolState }): ToolState | undefined {
  return part.state;
}
