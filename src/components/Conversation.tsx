import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { ArrowUp, Check, Copy, Menu, X } from "lucide-react";
import {
  applyRevertView,
  childSessionsOf,
  clearHighlightMessage,
  closeStashPanel,
  isDraftSession,
  liveToolPart,
  loadMessages,
  retryMessages,
  openMobileSidebar,
  pendingRequests,
  revertMarkerFor,
  revealSubagentComposer,
  selectSession,
  stashDeleteEntry,
  stashPopEntry,
  useStore,
  type LiveAssistant,
} from "../store";
import type { AssistantMessage, MessageInfo } from "../api/types";
import { Target, autoRegister, getContributions, getHooks, getTargetChain } from "../extensions/registry";
import { Slot } from "../extensions/slots";
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
  useMessageScrollerScrollable,
} from "./ui/message-scroller";
import { Badge } from "./ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useKeyboardOpen } from "../hooks/useKeyboardOpen";
import { McpIndicator } from "./McpIndicator";
import { MessageItem } from "./MessageItem";
import "./TurnTokens";
import { PendingRequestsPanel } from "./PendingRequestsPanel";
import { QueueStrip } from "./QueueStrip";
import { RunsPanel } from "./RunsPanel";
import { SendErrorStrip } from "./SendErrorStrip";
import { Spinner } from "./ui";
import { SessionMenu } from "./SessionMenu";
import { SubagentStrip } from "./SubagentStrip";
import { ThemePicker } from "./ThemePicker";
import { WorkspacePicker } from "./WorkspacePicker";
import { copyText } from "./markdown/clipboard";
import {
  addRowMeasurer,
  createScrollActivity,
  ScrollActivityContext,
} from "./markdown/scrollIdle";
import { renderMermaidCached, warmMermaidChunk } from "./markdown/mermaidRuntime";
import { highlightCached, warmShikiChunk } from "./markdown/shikiCache";
import { prewarmMarkdown } from "./markdown";
import { notify } from "../lib/notify";
import { formatSince, machineOfSession, newSessionMachine, sessionOfflineInfo, useMachines } from "../lib/machines";
// Side-effect: self-register the machine badge + moved banner targets.
import "./machines/MachineBadge";
import "./machines/MoveBanner";
import {
  collectRevertDetail,
  lastAssistantResponseText,
  messageFingerprint,
  turnSteps,
  type RevertDetail,
  type TurnTokenStep,
} from "../lib/grouping";
import {
  estimateMessageHeight,
  getRowHeight,
  messageWeight,
  setRowHeight,
  type HeightMessage,
} from "../lib/rowHeights";

/** In-pane navigation: goes through the focused pane's surface. */
type NavigateFn = (sessionID: string | null) => void;

/**
 * Scroll `viewport` until `element` sits at the requested alignment.
 *
 * A single `scrollTo`/`scrollIntoView` is unreliable in this transcript: the
 * mounted window positions rows with measured/estimated heights, so a far
 * element's offset can drift as its neighbourhood mounts and resolves — the
 * "click once, wait, click again" miss. Nudging by the measured delta forces
 * the neighbourhood to mount and settle, so it lands within a frame or two.
 * Returns a cancel function; a real user scroll (wheel/touch) cancels it.
 */
function convergeScroll(
  viewport: HTMLElement,
  element: HTMLElement,
  {
    align = "start",
    margin = 0,
    deadlineMs = 2500,
  }: { align?: "start" | "center"; margin?: number; deadlineMs?: number } = {},
): () => void {
  const deadline = performance.now() + deadlineMs;
  let raf = 0;
  let stable = 0;
  const cancel = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    viewport.removeEventListener("wheel", cancel);
    viewport.removeEventListener("touchstart", cancel);
  };
  const tick = () => {
    raf = 0;
    if (!element.isConnected) return cancel();
    const vr = viewport.getBoundingClientRect();
    const er = element.getBoundingClientRect();
    const delta =
      align === "center"
        ? er.top - (vr.top + (vr.height - er.height) / 2)
        : er.top - vr.top - margin;
    if (Math.abs(delta) <= 2) {
      // A single zero is not enough: aligning to an estimated row height can
      // read as aligned, then shift by thousands of px when rows above mount.
      // Only finish once the position HOLDS.
      if (++stable >= 15) return cancel();
      raf = requestAnimationFrame(tick);
      return;
    }
    stable = 0;
    if (performance.now() > deadline) return cancel();
    const before = viewport.scrollTop;
    viewport.scrollTop = before + delta;
    // Clamped (top of transcript / end of spacer) and can't get closer.
    if (Math.abs(viewport.scrollTop - before) < 1) return cancel();
    raf = requestAnimationFrame(tick);
  };
  viewport.addEventListener("wheel", cancel, { passive: true });
  viewport.addEventListener("touchstart", cancel, { passive: true });
  raf = requestAnimationFrame(tick);
  return cancel;
}

export interface ConversationProps {
  sessionID: string;
  /** Which split pane this instance renders — namespaces its DOM ids. */
  paneKey?: string;
  /** Only the focused pane owns global chrome (runs panel, gate swap). */
  focused?: boolean;
  /** Present only in split panes — renders the ✕ close affordance. */
  onClose?: () => void;
  /** In-pane navigation; defaults to global selectSession for safety. */
  onNavigate?: NavigateFn;
}

export function Conversation({
  sessionID,
  paneKey = "main",
  focused = true,
  onClose,
  onNavigate,
}: ConversationProps) {
  // Every in-pane navigation routes through onNavigate when provided so a
  // split pane swaps ITS content instead of yanking the whole app.
  const go: NavigateFn = (sid) => (onNavigate ? onNavigate(sid) : void selectSession(sid));
  // Subscribe to the machine list so offline state flips live.
  useMachines();
  const offlineState = sessionOfflineInfo(sessionID);
  const offline = offlineState.offline;
  // Pane root: scopes DOM lookups so split panes (which can hold the same
  // session) never resolve each other's elements.
  const rootRef = useRef<HTMLDivElement>(null);
  // Cancels the in-flight highlight scroll convergence.
  const cancelHighlight = useRef<() => void>(() => {});
  const session = useStore((s) => s.sessions.find((x) => x.id === sessionID) ?? s.sessionDetails[sessionID]);
  const allMessages = useStore((s) => s.messages[sessionID] ?? []);
  const messageLoad = useStore((s) => s.messageLoad[sessionID]);
  const initialMessagesLoading =
    !isDraftSession(sessionID) &&
    !messageLoad?.loaded &&
    (messageLoad?.status === "loading" ||
      messageLoad?.status === "error" ||
      allMessages.length === 0);
  // Per-pane isolation: this pane renders ONLY its own session's live
  // projection, never another pane's streaming entries.
  const live = useStore((s) => s.live.filter((a) => a.sessionID === sessionID));
  const running = useStore((s) => s.running[sessionID] ?? false);
  const queued = useStore((s) => !!s.queued[sessionID]);
  const isPanelOpen = useStore((s) => s.runsPanelOpen);
  const isStashOpen = useStore((s) => s.stashPanelOpen);
  const stashEntries = useStore((s) => s.stashEntries);
  const composerOpen = useStore((s) => s.subagentComposerOpen);
  // A pending permission/question/form for THIS session takes the composer
  // slot over (focused pane only — background panes keep their composer).
  const ownPending = useStore((s) =>
    focused ? pendingRequests(s).some((r) => r.req.sessionID === sessionID) : false,
  );
  // A staged revert rewrites the visible transcript (service keeps full
  // history). The marker is event/local-owned (see State.revertMarkers) —
  // reading the detail's field directly here would resurrect a cleared cut.
  const revertMarker = useStore((s) => revertMarkerFor(s, sessionID));
  // Mobile keyboard open = only the input box stays above it; the strips
  // below gate on this (hidden <sm while typing).
  const kbOpen = useKeyboardOpen();
  const messages = useMemo(
    () => applyRevertView(allMessages, revertMarker),
    [allMessages, revertMarker],
  );
  // R9 — staged-revert detail: how many messages the cut drops and which
  // files they touched (derived from the FULL history, not the cut view).
  const revertDetail = useMemo(
    () => collectRevertDetail(allMessages, revertMarker),
    [allMessages, revertMarker],
  );

  useEffect(() => {
    void loadMessages(sessionID);
  }, [sessionID]);

  // Scroll + text-level highlight when Sidebar search navigates to a specific message.
  const highlightID = useStore((s) => s.highlightMessageID);
  const highlightSID = useStore((s) => s.highlightSessionID);
  const highlightQuery = useStore((s) => s.highlightQuery);
  const highlightTick = useStore((s) => s.highlightTick);
  useEffect(() => {
    if (!highlightID || highlightSID !== sessionID) return;

    let cancelled = false;

    const clearPrevious = () => {
      const scope: ParentNode = rootRef.current ?? document;
      scope.querySelectorAll('[data-search-highlight="true"]').forEach((el) => {
        const parent = el.parentNode;
        if (!parent) return;
        // Unwrap: replace the highlight span with its text content.
        const text = document.createTextNode(el.textContent ?? "");
        parent.replaceChild(text, el);
        // Merge adjacent text nodes to keep DOM tidy.
        (parent as Element).normalize?.();
      });
    };

    const highlightIn = (root: HTMLElement, query: string): HTMLElement | null => {
      const qLower = query.toLowerCase();
      if (!qLower) return null;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Text | null;
      // Collect text nodes first so we can mutate safely.
      const nodes: Text[] = [];
      while ((node = walker.nextNode() as Text | null)) {
        // Skip already-highlighted or hidden source nodes.
        if ((node.parentElement as HTMLElement | null)?.closest('[data-search-highlight="true"]')) continue;
        if (!node.nodeValue || node.nodeValue.trim() === "") continue;
        nodes.push(node);
      }
      for (const textNode of nodes) {
        const text = textNode.nodeValue ?? "";
        const idx = text.toLowerCase().indexOf(qLower);
        if (idx === -1) continue;
        const before = text.slice(0, idx);
        const match = text.slice(idx, idx + query.length);
        const after = text.slice(idx + query.length);
        const frag = document.createDocumentFragment();
        if (before) frag.appendChild(document.createTextNode(before));
        const mark = document.createElement("span");
        mark.setAttribute("data-search-highlight", "true");
        mark.textContent = match;
        frag.appendChild(mark);
        if (after) frag.appendChild(document.createTextNode(after));
        textNode.parentNode?.replaceChild(frag, textNode);
        return mark;
      }
      return null;
    };

    const tryScroll = (): boolean => {
      const pane = rootRef.current;
      if (!pane) return false;
      // Scoped to THIS pane (split panes can show the same session, so a
      // document-wide id lookup could grab the other pane's node).
      const container =
        pane.querySelector<HTMLElement>(`#${CSS.escape(`msg-${highlightID}`)}`) ??
        pane.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(highlightID)}"]`);
      if (!container) return false;
      const viewport = container.closest<HTMLElement>('[data-slot="message-scroller-viewport"]');
      clearPrevious();
      cancelHighlight.current();
      // If we have a query, highlight the matched substring and scroll to it;
      // otherwise fall back to scrolling the message block itself. Either way we
      // CONVERGE (see convergeScroll) so a height estimate can't leave the hit
      // off screen — the search-click twin of the rail's jump.
      if (highlightQuery) {
        const mark = highlightIn(container, highlightQuery);
        if (mark) {
          if (viewport) cancelHighlight.current = convergeScroll(viewport, mark, { align: "center" });
          // Fade out then unwrap so the DOM returns to its original state.
          setTimeout(() => {
            const parent = mark.parentNode;
            if (parent) {
              const text = document.createTextNode(mark.textContent ?? "");
              parent.replaceChild(text, mark);
              (parent as Element).normalize?.();
            }
          }, 2800);
          // Consume the request: without this the `messages` dependency re-runs
          // the effect on every poll (and after each send) and keeps yanking the
          // view back up to the same hit. The DOM highlight fades on its own.
          clearHighlightMessage();
          return true;
        }
      }
      // Fallback: scroll to the message and apply a subtle whole-message ring
      // as a secondary cue when text-level match was not found.
      if (viewport) cancelHighlight.current = convergeScroll(viewport, container, { align: "center" });
      container.classList.add("ring-1", "ring-[var(--surface-warning-strong)]", "rounded-lg");
      setTimeout(() => container.classList.remove("ring-1", "ring-[var(--surface-warning-strong)]", "rounded-lg"), 1800);
      // Same consume-once rule as the text-match branch above.
      clearHighlightMessage();
      return true;
    };

    // RAF-scheduled retry loop: waits for React to mount the transcript
    // (and for loadMessages to resolve) without the 150ms jitter of setInterval.
    let raf = 0;
    let tries = 0;
    const maxTries = 60; // ~1s at 60fps; loadMessages may take longer
    const tick = () => {
      if (cancelled) return;
      if (tryScroll()) return;
      if (++tries >= maxTries) return;
      raf = requestAnimationFrame(tick);
    };
    // First try on next frame so the DOM from the messages dependency has painted.
    raf = requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      // Do not clearPrevious on unmount — let the highlight's own timer finish
      // so the user sees the fade even if the component re-renders.
    };
    // messages ensures we re-attempt if the transcript was still loading;
    // tick ensures re-click on the same hit (same ID, same query) re-fires.
  }, [sessionID, highlightID, highlightSID, highlightQuery, highlightTick, messages]);

  // Cancel an in-flight highlight scroll only on unmount — the effect above
  // re-runs on every poll, and cancelling there would abort the convergence
  // the moment `clearHighlightMessage()` cleared the id.
  useEffect(() => () => cancelHighlight.current(), []);

  return (
    <div ref={rootRef} className="pane-surface flex min-h-0 min-w-0 flex-1 flex-col">
      <Target
        id="conversation.header"
        title={session?.title}
        sessionID={sessionID}
        running={running}
        queued={queued}
        parentID={session?.parentID}
        go={go}
        onClose={onClose}
      />
      <Target id="session.moveBanner" sessionID={sessionID} />
      {!isDraftSession(sessionID) && <SubagentStrip sessionID={sessionID} onNavigate={onNavigate} />}

      {initialMessagesLoading ? (
        messageLoad?.status === "error" ? (
          <div
            data-oc-messages-error
            role="alert"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-sm text-[var(--text-weak)]"
          >
            <p>Could not load messages{messageLoad.error ? `: ${messageLoad.error}` : ""}</p>
            <button
              type="button"
              data-oc-messages-retry
              onClick={() => retryMessages(sessionID)}
              className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-3 py-1.5 text-xs text-[var(--text-weak)] transition-colors hover:border-[var(--border-selected)] hover:text-[var(--text-strong)]"
            >
              Retry
            </button>
          </div>
        ) : (
          <div
            data-oc-messages-loading
            role="status"
            aria-live="polite"
            className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-[var(--text-weak)]"
          >
            <Spinner className="size-4" />
            Loading messages…
          </div>
        )
      ) : (
        <MessageScrollerProvider defaultScrollPosition="end" autoScroll>
          <TranscriptScroller
            sessionID={sessionID}
            messages={messages}
            live={live}
            running={running}
            revertDetail={revertDetail}
          />
        </MessageScrollerProvider>
      )}

      {/* Mobile keyboard: every strip above the input box docks away while
          typing — only the input field rides above the keyboard. Wrappers
          stay mounted (state-safe), hidden <sm only; desktop unaffected. */}
      <div className={kbOpen ? "hidden sm:block" : ""}>
        <SendErrorStrip sessionID={sessionID} />
      </div>
      {/* Pending busy-sends (steer/queue) — above the whole composer slot so
          it also shows while RunsPanel/gate replace the composer. */}
      <div className={kbOpen ? "hidden sm:block" : ""}>
        <QueueStrip sessionID={sessionID} />
      </div>
      {/* Move progress/results live in normal flow above the composer (never
          over it). Focused pane only; hidden while the mobile keyboard is up
          like the other strips above the input. */}
      {focused && (
        <div className={kbOpen ? "hidden sm:block" : ""}>
          <Target id="move.notices" />
        </div>
      )}
      {/* Extension contributions above the composer. Deliberately OUTSIDE the
          composer swap below: the Composer is REPLACED by the pending-request
          panel, RunsPanel and the StashPanel, so a contribution rendered
          inside it (where this slot used to live) disappears precisely when it
          is needed — a permission countdown unmounting the instant a
          permission arrives. Placement is the slot id's whole meaning. */}
      {focused && (
        <div className={kbOpen ? "hidden sm:block" : ""}>
          <Slot id="composer.above" sessionID={sessionID} />
        </div>
      )}
      {offline ? (
        <div
          data-oc-machine-offline
          className="shrink-0 border-t border-[var(--border-weak-base)] bg-[var(--background-base)] px-3 py-2.5"
        >
          <div className="mx-auto max-w-3xl">
            <p
              data-oc-machine-offline-line
              className="mb-1.5 flex items-center gap-1.5 text-[11px] text-[var(--surface-warning-strong)]"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-[var(--surface-warning-strong)]" aria-hidden />
              Machine is offline — {offlineState.text}
              {offlineState.since ? ` since ${formatSince(offlineState.since)}` : ""}. This session cannot be reached right now.
            </p>
            <div className="flex items-end gap-2 rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2 opacity-60">
              <textarea
                data-oc-composer-input
                disabled
                rows={1}
                placeholder="Machine is offline"
                aria-label="Message (machine offline)"
                className="min-h-9 flex-1 resize-none bg-transparent px-1.5 py-1 text-sm text-[var(--text-weak)] outline-none placeholder:text-[var(--text-weaker)]"
              />
              <button
                type="button"
                disabled
                data-oc-composer-send
                aria-label="Send disabled while the machine is offline"
                className="inline-flex size-7 items-center justify-center rounded-md bg-[var(--button-primary-base)] text-[var(--background-base)] opacity-50"
              >
                <ArrowUp className="size-4" />
              </button>
            </div>
          </div>
        </div>
      ) : !focused ? (
        // Unfocused panes stream their own live projection but carry none of
        // the focused pane's global chrome — always the plain composer,
        // never the runs-panel/gate swaps.
        <Target id="composer" sessionID={sessionID} paneKey={paneKey} />
      ) : ownPending ? (
        // This session's pending permission/question/form REPLACES the
        // composer until resolved — the agent is blocked on it (panel owns
        // Esc). RunsPanel state survives underneath and returns after.
        <PendingRequestsPanel sessionID={sessionID} />
      ) : isPanelOpen ? (
        <RunsPanel sessionID={sessionID} paneKey={paneKey} machine={machineOfSession(sessionID)} />
      ) : isStashOpen ? (
        // P6: the prompt stash also replaces the composer, and owns Esc while
        // it is up. Only the focused pane renders it (same rule as RunsPanel).
        <Target
          id="stash.panel"
          entries={stashEntries}
          onPop={stashPopEntry}
          onDelete={stashDeleteEntry}
          onClose={closeStashPanel}
        />
      ) : session?.parentID && !composerOpen ? (
        // Subagent pages open read-only — Enter reveals the composer
        // (site-wide binding in App), Backspace/↑ return to the parent.
        <SubagentGate sessionID={sessionID} parentID={session.parentID} go={go} />
      ) : (
        <Target id="composer" sessionID={sessionID} paneKey={paneKey} />
      )}
    </div>
  );
}

/**
 * Sends must land at the bottom: autoScroll only pins the viewport while it
 * is ALREADY near the end, so a message sent while scrolled up into history
 * stayed up there. Lives inside MessageScrollerProvider (useMessageScroller
 * is context-scoped) and renders nothing. The scroller's own "jump to end"
 * button scrolls smooth — same idiom here; scrollToEnd also flips the mode
 * back to following-bottom, re-arming stick for the streaming answer.
 *
 * Poll safety: mergeFetchedMessages swaps the messages array every 2s even
 * when identical, so this effect re-runs on every poll — but it only acts
 * when the LAST message id actually changed to a user message, otherwise it
 * early-returns without touching DOM or scroller state (same contract as the
 * TranscriptList memo guard above). First observation of a session (mount /
 * session switch / initial history load) is skipped: placement then belongs
 * to defaultScrollPosition="end". A fresh session's very first send still
 * fires — its previous last id was null.
 */
function ScrollToEndOnUserSend({
  sessionID,
  messages,
}: {
  sessionID: string;
  messages: MessageInfo[];
}) {
  const { scrollToEnd } = useMessageScroller();
  const lastSeenRef = useRef<{ sessionID: string; id: string | null } | null>(null);
  useEffect(() => {
    const last = messages[messages.length - 1];
    const id = last?.id ?? null;
    const prev = lastSeenRef.current;
    lastSeenRef.current = { sessionID, id };
    if (!prev || prev.sessionID !== sessionID || prev.id === id) return;
    if (last?.type === "user") scrollToEnd({ behavior: "smooth" });
  }, [sessionID, messages, scrollToEnd]);
  return null;
}

// ---------------------------------------------------------------------------
// R9 — bounded window + per-session scroll anchor
// ---------------------------------------------------------------------------

/** Matches MessageScrollerContent's `gap-6` (1.5rem). */
const GAP = 24;

/**
 * Hidden-row prefetch must never execute extension render paths or media for
 * a row nobody asked to see. Skip component measurement when a message-render
 * hook or wrap/replace target in the row is registered, when extension
 * decoration/part contributions exist, or when the row carries fenced
 * code/preview renderers, images, attachments, iframes or embedded media;
 * those rows only prewarm their markdown tree and use the normal estimate.
 */
function textHasPrefetchMedia(text: string): boolean {
  if (!text) return false;
  if (text.includes("```") || text.includes("~~~")) return true;
  if (/!\[[^\]]*\]\(/.test(text)) return true;
  if (/<(?:img|iframe|svg|video|picture|canvas|object|embed)\b/i.test(text)) return true;
  if (/data:image\//i.test(text)) return true;
  return false;
}

function messageHasPrefetchMedia(message: MessageInfo): boolean {
  if (message.type === "user") {
    if (Array.isArray(message.files) && message.files.length > 0) return true;
    return textHasPrefetchMedia(message.text ?? "");
  }
  if (message.type === "assistant") {
    const content = message.content;
    if (!Array.isArray(content)) return false;
    for (const part of content) {
      if (!part) continue;
      const p = part as { type?: string; text?: string; state?: { content?: unknown } };
      if ((p.type === "text" || p.type === "reasoning") && textHasPrefetchMedia(String(p.text ?? ""))) {
        return true;
      }
      if (p.type === "tool") {
        const items = p.state?.content;
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          const c = item as { type?: string; mime?: string; url?: string };
          if (c.type === "file" && typeof c.mime === "string" && c.mime.startsWith("image/")) return true;
          if (typeof c.url === "string" && (c.url.startsWith("data:image/") || /\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(c.url))) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function messagePrefetchUnsafe(message: MessageInfo): boolean {
  if (getHooks("message.render").length > 0) return true;
  if (
    getContributions("message.decoration").length > 0 ||
    getContributions("message.part").length > 0 ||
    getContributions("contextMenu.message").length > 0
  ) {
    return true;
  }
  const ids = new Set<string>([
    `message:${message.type}`,
    "message:*",
    "message.markdown",
    "message.timestamp",
    "message.tokens",
    "message.cost",
    "message.copyButton",
    "turn.tokens",
    "tool.card",
    "tool.edit",
    "tool.write",
    "tool.patch",
    "tool.question",
    "tool.skill",
    "tool.shell",
    "tool.subagent",
    "tool.execute",
    "tool.read",
    "tool.generic",
  ]);
  if (message.type === "assistant" && Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part && (part as { type?: string }).type === "tool") {
        const name = (part as { name?: string }).name;
        if (name) ids.add(`tool:${name}`);
      }
    }
  }
  for (const id of ids) {
    const chain = getTargetChain(id);
    if (chain.wraps.length > 0 || chain.replaces.length > 0) return true;
  }
  return messageHasPrefetchMedia(message);
}

function prewarmMessageMarkdown(message: MessageInfo): void {
  if (message.type === "user") {
    prewarmMarkdown(message.text ?? "");
  } else if (message.type === "assistant") {
    const content = message.content;
    if (!Array.isArray(content)) return;
    for (const p of content) {
      if (p && p.type === "text" && typeof p.text === "string") prewarmMarkdown(p.text);
    }
  }
}

/** Extract mermaid diagrams + a bounded set of code blocks from loaded chat. */
function scanChatAssets(messages: MessageInfo[]): {
  diagrams: string[];
  codes: Array<{ code: string; lang: string }>;
} {
  const diagrams = new Set<string>();
  const codes = new Map<string, { code: string; lang: string }>();
  let codeChars = 0;
  const scanText = (text: string) => {
    if (!text || !text.includes("```")) return;
    let pos = 0;
    while (diagrams.size < 4 && pos < text.length) {
      const open = text.indexOf("```", pos);
      if (open < 0) break;
      const lineEnd = text.indexOf("\n", open + 3);
      if (lineEnd < 0) break;
      const info = text.slice(open + 3, lineEnd).trim();
      const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();
      const close = text.indexOf("\n```", lineEnd);
      const bodyEnd = close < 0 ? text.length : close;
      const body = text.slice(lineEnd + 1, bodyEnd);
      if (lang === "mermaid" || lang === "mmd") {
        if (body.trim()) diagrams.add(body);
      } else if (lang && codes.size < 6 && codeChars + body.length <= 16_000) {
        const key = `${lang}\u0000${body}`;
        if (!codes.has(key)) {
          codes.set(key, { code: body, lang });
          codeChars += body.length;
        }
      }
      if (close < 0) break;
      pos = close + 4;
    }
  };
  // Walk recent messages first: the viewport opens at the tail, so warm the
  // diagrams/code the reader is most likely to see first.
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const m = messages[mi]!;
    if (m.type === "user") scanText((m as { text?: string }).text ?? "");
    else if (m.type === "assistant") {
      const content = (m as AssistantMessage).content;
      if (!Array.isArray(content)) continue;
      for (const p of content) {
        if (p && p.type === "text" && typeof p.text === "string") scanText(p.text);
      }
    }
  }
  return { diagrams: [...diagrams], codes: [...codes.values()] };
}

/** Per-messages-array id→index map; rebuilt only when the array identity changes. */
const messageIndexCache = new WeakMap<MessageInfo[], Map<string, number>>();
function messageIndexMap(list: MessageInfo[]): Map<string, number> {
  let map = messageIndexCache.get(list);
  if (!map) {
    map = new Map();
    for (let i = 0; i < list.length; i++) map.set(list[i]!.id, i);
    messageIndexCache.set(list, map);
  }
  return map;
}
/** Small transcripts mount every row; long or heavy ones stay windowed. */
const FULL_MOUNT_ROWS = 80;
const FULL_MOUNT_WEIGHT = 5000;

function mountAllRows(model: RowModel): boolean {
  return model.total <= FULL_MOUNT_ROWS && model.weightPrefix[model.total]! <= FULL_MOUNT_WEIGHT;
}
/** Rows kept mounted beyond the visible range on each side. */
const WINDOW_BUFFER_ROWS = 1;
/** Estimated mounted-element budget for the window (one message can hold many tool cards). */
const WINDOW_WEIGHT_BUDGET = 1200;
/** Hard cap on mounted persisted rows, independent of estimates. */
const WINDOW_MAX_ROWS = 32;
/** Rows mounted at the tail (bounded) so the awaiting page reads as a page. */
const TAIL_MIN_ROWS = 16;

interface ScrollWin {
  start: number;
  end: number;
}

interface RowModel {
  total: number;
  heights: number[];
  weights: number[];
  prefix: number[];
  weightPrefix: number[];
}

/** Topmost-visible row + at-end flag per session (the scroll anchor). */
const anchorMemory = new Map<string, { topId: string | null; atEnd: boolean }>();


function estimateViewportHeight(): number {
  if (typeof window === "undefined") return 600;
  return Math.max(320, window.innerHeight * 0.68);
}

function layoutModel(
  messages: MessageInfo[],
  sessionID: string,
  width: number,
  prev?: { messages: MessageInfo[]; model: RowModel },
): RowModel {
  const n = messages.length;
  const heights = new Array<number>(n);
  const weights = new Array<number>(n);
  const prefix = new Array<number>(n + 1);
  const weightPrefix = new Array<number>(n + 1);
  prefix[0] = 0;
  weightPrefix[0] = 0;
  for (let i = 0; i < n; i++) {
    const message = messages[i]!;
    const reused =
      prev && i < prev.messages.length && prev.messages[i] === message
        ? prev.model.heights[i]
        : undefined;
    const h =
      getRowHeight(sessionID, width, message.id) ??
      reused ??
      estimateMessageHeight(message as HeightMessage, width);
    const w = messageWeight(message as HeightMessage);
    heights[i] = h;
    weights[i] = w;
    prefix[i + 1] = prefix[i]! + h + GAP;
    weightPrefix[i + 1] = weightPrefix[i]! + w;
  }
  return { total: n, heights, weights, prefix, weightPrefix };
}

/**
 * The mounted window for a visible row range: the visible rows plus up to
 * WINDOW_BUFFER_ROWS rows on each side, bounded by the row/weight budget. As
 * scrolling crosses a row boundary the window slides by one row (mount one /
 * unmount one) instead of replacing the whole buffer at once.
 */
function windowAround(model: RowModel, visStart: number, visEnd: number, n: number): ScrollWin {
  let s = visStart;
  let e = visEnd + 1;
  let accW = model.weightPrefix[e]! - model.weightPrefix[s]!;
  const budget = Math.max(WINDOW_WEIGHT_BUDGET, accW);
  for (let k = 0; k < WINDOW_BUFFER_ROWS && s > 0 && e - s < WINDOW_MAX_ROWS; k++) {
    const w = model.weights[s - 1]!;
    if (accW + w > budget) break;
    s--;
    accW += w;
  }
  for (let k = 0; k < WINDOW_BUFFER_ROWS && e < n && e - s < WINDOW_MAX_ROWS; k++) {
    const w = model.weights[e]!;
    if (accW + w > budget) break;
    e++;
    accW += w;
  }
  return { start: s, end: e };
}

function tailWindowFor(
  messages: MessageInfo[],
  sessionID: string,
  width: number,
  viewportH: number,
): ScrollWin {
  const total = messages.length;
  if (total === 0) return { start: 0, end: 0 };
  const model = layoutModel(messages, sessionID, width);
  if (mountAllRows(model)) return { start: 0, end: total };
  // Rows needed to fill the viewport at the tail, plus the buffer above.
  let s = total;
  let accH = 0;
  while (s > 0 && accH < Math.max(320, viewportH)) {
    s--;
    accH += model.heights[s]! + GAP;
  }
  const win = windowAround(model, s, total - 1, total);
  let start = win.start;
  let accW = model.weightPrefix[win.end]! - model.weightPrefix[start]!;
  while (
    start > 0 &&
    win.end - start < TAIL_MIN_ROWS &&
    win.end - start < WINDOW_MAX_ROWS &&
    accW + model.weights[start - 1]! <= WINDOW_WEIGHT_BUDGET
  ) {
    start--;
    accW += model.weights[start]!;
  }
  return { start, end: win.end };
}

function initialWindow(
  sessionID: string,
  messages: MessageInfo[],
  width: number,
  viewportH: number,
): ScrollWin {
  return tailWindowFor(messages, sessionID, width, viewportH);
}

/**
 * Owns the transcript scroller: the bounded mounted-row window (weight/height
 * budget + fixed-height spacers), height memory + scroll compensation for
 * realized rows, the per-session scroll anchor and the jump-to-latest control.
 * Sits INSIDE `MessageScrollerProvider` so it can use the scroller hooks.
 */
function TranscriptScroller({
  sessionID,
  messages,
  live,
  running,
  revertDetail,
}: {
  sessionID: string;
  messages: MessageInfo[];
  live: LiveAssistant[];
  running: boolean;
  revertDetail: RevertDetail | null;
}) {
  const total = messages.length;
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const scrollable = useMessageScrollerScrollable();
  const [layoutWidth, setLayoutWidth] = useState(() =>
    typeof window !== "undefined" ? Math.round(window.innerWidth) : 800,
  );
  const width = layoutWidth || 800;
  const [win, setWin] = useState<ScrollWin>(() =>
    initialWindow(sessionID, messages, width, estimateViewportHeight()),
  );
  const wrapperRef = useRef<HTMLDivElement>(null);
  const scrollActivityRef = useRef<ReturnType<typeof createScrollActivity> | null>(null);
  if (!scrollActivityRef.current) scrollActivityRef.current = createScrollActivity();
  const scrollActivity = scrollActivityRef.current;
  const vpElRef = useRef<HTMLElement | null>(null);
  const contentElRef = useRef<HTMLElement | null>(null);
  const winTargetRef = useRef<ScrollWin>(win);
  const observedRef = useRef(new Map<Element, string>());
  const rowRORef = useRef<ResizeObserver | null>(null);
  const padTopRef = useRef(16);
  const viewportHRef = useRef(estimateViewportHeight());
  const railUpdateRef = useRef<((topId: string | null) => void) | null>(null);
  const backfillPending = useStore((s) => !!s.backfillPending[sessionID]);

  // Latest values for the stable handlers/effects below.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const widthRef = useRef(width);
  widthRef.current = width;
  const sessionRef = useRef(sessionID);
  sessionRef.current = sessionID;
  const liveRef = useRef(live);
  liveRef.current = live;
  const runningRef = useRef(running);
  runningRef.current = running;
  const totalRef = useRef(total);
  totalRef.current = total;
  const anchorRef = useRef<{ id: string; offset: number } | null>(null);
  const pendingPrependRef = useRef<{ id: string; offset: number } | null>(null);
  const prependRafRef = useRef(0);
  const backfillPendingRef = useRef(backfillPending);
  backfillPendingRef.current = backfillPending;
  const suppressScrollSyncRef = useRef(false);
  const [prefetchSpec, setPrefetchSpec] = useState<PrefetchRowSpec | null>(null);
  const prefetchSpecRef = useRef<PrefetchRowSpec | null>(null);
  prefetchSpecRef.current = prefetchSpec;
  const prefetchedHeightsRef = useRef<
    Map<string, { height: number; message: MessageInfo }>
  >(new Map());
  const prefetchAttemptedRef = useRef<Set<string>>(new Set());
  const prefetchMetaRef = useRef<{ session: string; width: number }>({ session: "", width: 0 });
  const prefetchBusyRef = useRef(false);
  const prefetchAbortRef = useRef(false);
  const prefetchContinueRef = useRef<(() => void) | null>(null);
  const prefetchIdleCancelRef = useRef<(() => void) | null>(null);
  const adjustWindowRef = useRef<() => void>(() => {});
  const captureAnchor = useCallback((vp: HTMLElement) => {
    const host = wrapperRef.current;
    if (!host) return;
    const vr = vp.getBoundingClientRect();
    const record = (row: HTMLElement) => {
      const rr = row.getBoundingClientRect();
      if (rr.bottom <= vr.top || rr.top >= vr.bottom) return false;
      anchorRef.current = { id: row.getAttribute("data-message-id")!, offset: rr.top - vr.top };
      return true;
    };
    for (const row of host.querySelectorAll<HTMLElement>("[data-oc-transcript] [data-message-id]")) {
      if (record(row)) return;
    }
    anchorRef.current = null;
  }, []);

  // Capture the scroll anchor once the newest page is visible and older
  // history pages are still fetching — right before they are prepended.
  // Steady-state renders and scrolling never force a layout read.
  useLayoutEffect(() => {
    if (!backfillPending) return;
    const host = wrapperRef.current;
    const vp = host?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (vp) captureAnchor(vp);
  }, [backfillPending, sessionID, captureAnchor]);

  const modelCacheRef = useRef<{ messages: MessageInfo[]; sessionID: string; width: number; model: RowModel } | null>(null);
  const modelRef = useRef<RowModel | null>(null);
  let model: RowModel;
  {
    const cached = modelCacheRef.current;
    if (cached && cached.messages === messages && cached.sessionID === sessionID && cached.width === width) {
      model = cached.model;
    } else {
      model = layoutModel(
        messages,
        sessionID,
        width,
        cached && cached.sessionID === sessionID && cached.width === width
          ? { messages: cached.messages, model: cached.model }
          : undefined,
      );
      modelCacheRef.current = { messages, sessionID, width, model };
    }
    modelRef.current = model;
  }

  const requestWin = useCallback((updater: (prev: ScrollWin) => ScrollWin) => {
    const prev = winTargetRef.current;
    const next = updater(prev);
    if (next.start === prev.start && next.end === prev.end) return;
    winTargetRef.current = next;
    flushSync(() => {
      setWin((q) => (q.start === next.start && q.end === next.end ? q : next));
    });
  }, []);

  const getViewport = useCallback((): HTMLElement | null => {
    const cached = vpElRef.current;
    if (cached && cached.isConnected) return cached;
    const vp = wrapperRef.current?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]') ?? null;
    vpElRef.current = vp;
    return vp;
  }, []);

  // Observe row sizes; remember realized heights and compensate when a row
  // above the viewport changes height. Only entries that actually resized are
  // measured, so this runs off the scroll path (ResizeObserver, pre-paint).
  const syncHeights = useCallback(
    (elements?: Iterable<Element>, hints?: Map<string, { height: number; message: MessageInfo }>) => {
    const wrap = wrapperRef.current;
    if (!wrap) return;
    const content =
      contentElRef.current && contentElRef.current.isConnected
        ? contentElRef.current
        : wrap.querySelector<HTMLElement>("[data-oc-transcript]");
    if (!content) return;
    const session = sessionRef.current;
    const wBucket = widthRef.current;
    const list = messagesRef.current;
    const idToIndex = messageIndexMap(list);
    let liveById: Map<string, LiveAssistant> | null = null;
    let targets: Set<Element> | null = null;
    if (elements) {
      targets = new Set();
      for (const el of elements) targets.add(el);
    }
    const rows = content.querySelectorAll<HTMLElement>("[data-oc-transcript-rows] > [data-message-id]");
    interface Measured {
      id: string;
      idx: number | undefined;
      h: number;
      prevH: number;
      delta: number;
      rectTop: number;
      /** rectTop is model content coordinates (idle-prefetched height), not DOM viewport. */
      modelTop: boolean;
    }
    const items: Measured[] = [];
    for (const el of rows) {
      if (targets && !targets.has(el)) continue;
      const id = el.getAttribute("data-message-id");
      if (!id) continue;
      const idx = idToIndex.get(id);
      const hint = targets && hints && idx !== undefined ? hints.get(id) : undefined;
      if (hint !== undefined && idx !== undefined) {
        // One-shot hint from idle measurement, only for the exact message it
        // measured; content updates fall back to the normal DOM measurement.
        hints!.delete(id);
        if (hint.message === list[idx]) {
          // Height was measured off-flow during idle: no forced layout read.
          const prevH =
            modelRef.current?.heights[idx] ?? estimateMessageHeight(list[idx] as HeightMessage, wBucket);
          const modelTop = modelRef.current?.prefix[idx];
          if (modelTop === undefined) continue;
          items.push({ id, idx, h: hint.height, prevH, delta: hint.height - prevH, rectTop: modelTop, modelTop: true });
          continue;
        }
      }
      const r = el.getBoundingClientRect();
      const h = r.height;
      const cached = getRowHeight(session, wBucket, id);
      let prevH: number | undefined = cached;
      if (idx !== undefined) {
        prevH = cached ?? modelRef.current?.heights[idx] ?? estimateMessageHeight(list[idx] as HeightMessage, wBucket);
      } else if (prevH === undefined) {
        liveById ??= new Map(liveRef.current.map((a) => [a.id, a]));
        const live = liveById.get(id);
        if (live) prevH = estimateMessageHeight(liveAssistantMessage(live) as HeightMessage, wBucket);
      }
      if (prevH === undefined) continue;
      items.push({ id, idx, h, prevH, delta: h - prevH, rectTop: r.top, modelTop: false });
    }
    if (items.length === 0) return;
    // Anchor to the reading position: height changes in rows wholly above
    // the viewport centre must not move the visible content. Only the rows
    // passed in (newly mounted or resized) need measuring — unchanged rows
    // keep their already-realized geometry.
    const vp =
      vpElRef.current && vpElRef.current.isConnected
        ? vpElRef.current
        : wrap.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (!vp) return;
    const vpRect = vp.getBoundingClientRect();
    const centerY = vpRect.top + vpRect.height / 2;
    const centerContent = vp.scrollTop - padTopRef.current + viewportHRef.current / 2;
    let runningDelta = 0;
    let deltaAbove = 0;
    const measured: Array<{ idx: number; h: number }> = [];
    for (const it of items) {
      // Hinted rows carry old-model coordinates; DOM rows carry current layout
      // positions (already shifted by earlier changed rows in this pass).
      const oldTop = it.modelTop ? it.rectTop : it.rectTop - runningDelta;
      const oldBottom = oldTop + it.prevH;
      if (Math.abs(it.delta) > 0.25) {
        if (oldBottom <= (it.modelTop ? centerContent : centerY)) deltaAbove += it.delta;
        setRowHeight(session, wBucket, it.id, it.h);
        if (it.idx !== undefined) measured.push({ idx: it.idx, h: it.h });
        runningDelta += it.delta;
      }
    }
    if (Math.abs(deltaAbove) > 0.5) {
      suppressScrollSyncRef.current = true;
      try {
        vp.scrollTop += deltaAbove;
      } finally {
        suppressScrollSyncRef.current = false;
      }
    }
    if (measured.length > 0) {
      const m = modelRef.current;
      if (m && m.total === list.length) {
        let minIdx = list.length;
        for (const { idx, h } of measured) {
          m.heights[idx] = h;
          if (idx < minIdx) minIdx = idx;
        }
        let p = m.prefix[minIdx]!;
        let wp = m.weightPrefix[minIdx]!;
        for (let i = minIdx; i < list.length; i++) {
          p += m.heights[i]! + GAP;
          wp += m.weights[i]!;
          m.prefix[i + 1] = p;
          m.weightPrefix[i + 1] = wp;
        }
      }
    }
  }, []);
  const syncHeightsRef = useRef(syncHeights);
  syncHeightsRef.current = syncHeights;

  // Let an in-row async renderer (Mermaid/CodeBlock) re-measure its row
  // synchronously before paint when it changes height.
  useLayoutEffect(() => addRowMeasurer((el) => syncHeightsRef.current([el])), []);

  // Warm heavy assets (mermaid chunk + diagrams, shiki chunk + code blocks)
  // during idle after the chat loads, so scrolling never pays a first-render
  // burst. Re-armed only when the session/shape of the loaded history changes.
  const prewarmKey = `${sessionID}|${messages.length}|${messages[0]?.id ?? ""}|${messages[messages.length - 1]?.id ?? ""}`;
  useEffect(() => {
    if (running) return;
    const { diagrams, codes } = scanChatAssets(messagesRef.current);
    if (diagrams.length === 0 && codes.length === 0) return;
    let cancelled = false;
    const cancelIdle = scrollActivity.whenScrollIdle(() => {
      if (cancelled) return;
      if (diagrams.length > 0) void warmMermaidChunk();
      if (codes.length > 0) warmShikiChunk();
      let di = 0;
      const nextDiagram = () => {
        if (cancelled || di >= diagrams.length) {
          let ci = 0;
          const nextCode = () => {
            if (cancelled || ci >= codes.length) return;
            const item = codes[ci++]!;
            void highlightCached(item.code, item.lang).then(() => {
              if (!cancelled) scrollActivity.whenScrollIdle(nextCode, 400);
            });
          };
          if (codes.length > 0) scrollActivity.whenScrollIdle(nextCode, 400);
          return;
        }
        const source = diagrams[di++]!;
        void renderMermaidCached(source)
          .catch(() => {})
          .then(() => {
            if (!cancelled) scrollActivity.whenScrollIdle(nextDiagram, 400);
          });
      };
      if (diagrams.length > 0) nextDiagram();
      else if (codes.length > 0) {
        let ci = 0;
        const nextCode = () => {
          if (cancelled || ci >= codes.length) return;
          const item = codes[ci++]!;
          void highlightCached(item.code, item.lang).then(() => {
            if (!cancelled) scrollActivity.whenScrollIdle(nextCode, 400);
          });
        };
        scrollActivity.whenScrollIdle(nextCode, 400);
      }
    }, 150);
    return () => {
      cancelled = true;
      cancelIdle();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prewarmKey, running]);

  // Scroll anchor: the unscrolled topmost row + at-end flag, updated from the
  // scroll position/model (no visibility-store subscription: its React updates
  // on every row crossing made scrolling render far too often).
  const recordAnchorFromViewport = useCallback(() => {
    const vp = getViewport();
    const list = messagesRef.current;
    if (!vp || list.length === 0) return;
    const n = list.length;
    let m = modelRef.current;
    if (!m || m.total !== n) {
      m = layoutModel(list, sessionRef.current, widthRef.current);
      modelRef.current = m;
    }
    const scrollTop = vp.scrollTop;
    const yTop = scrollTop - padTopRef.current;
    const persistedBottom = m.prefix[n]! - GAP;
    let topId: string | null;
    if (yTop >= persistedBottom) {
      topId = list[n - 1]!.id;
    } else {
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (m.prefix[mid + 1]! - GAP > yTop) hi = mid;
        else lo = mid + 1;
      }
      topId = list[lo]!.id;
    }
    // Derive content height from the model + cached viewport height instead
    // of reading scrollHeight/clientHeight (which would force layout right
    // after a window slide commit).
    const ch = viewportHRef.current;
    const contentHeight = padTopRef.current + persistedBottom + padTopRef.current;
    const atEnd = contentHeight - scrollTop - ch <= 8 && winTargetRef.current.end >= n;
    anchorMemory.set(sessionRef.current, { topId, atEnd });
    railUpdateRef.current?.(topId);
  }, [getViewport]);


  // Track viewport width (rotate/resize changes wrap widths and therefore heights).
  useEffect(() => {
    const wrap = wrapperRef.current;
    const vp = wrap?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (!vp) return;
    const update = () => {
      const w = Math.round(vp.clientWidth);
      if (w > 0 && Math.abs(w - widthRef.current) > 1) setLayoutWidth(w);
      const h = Math.round(vp.clientHeight);
      if (h > 0) viewportHRef.current = h;
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [sessionID]);

  // Capture the stable viewport/content nodes and their layout-derived
  // metrics only when the session/width changes — never on every window slide
  // (reading clientWidth/getComputedStyle after a DOM mutation would force a
  // synchronous style/layout before the row measurement we actually need).
  useLayoutEffect(() => {
    const wrap = wrapperRef.current;
    if (!wrap) return;
    const vp = wrap.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    const content = wrap.querySelector<HTMLElement>("[data-oc-transcript]");
    if (!vp || !content) return;
    vpElRef.current = vp;
    contentElRef.current = content;
    const pm = prefetchMetaRef.current;
    if (pm.session !== sessionID || pm.width !== width) {
      prefetchMetaRef.current = { session: sessionID, width };
      prefetchedHeightsRef.current.clear();
      prefetchAttemptedRef.current.clear();
      prefetchBusyRef.current = false;
      prefetchSpecRef.current = null;
      prefetchCancelRef.current?.();
      prefetchCancelRef.current = null;
      prefetchIdleCancelRef.current?.();
      prefetchIdleCancelRef.current = null;
      setPrefetchSpec((prev) => (prev ? null : prev));
    }
    const ch = Math.round(vp.clientHeight);
    if (ch > 0) viewportHRef.current = ch;
    padTopRef.current = parseFloat(getComputedStyle(content).paddingTop) || 0;
  }, [sessionID, width]);

  // Observe mounted rows (including live ones) for size changes.
  const layoutDeps = `${sessionID}|${win.start}|${win.end}`;
  useLayoutEffect(() => {
    const wrap = wrapperRef.current;
    if (!wrap) return;
    const content =
      contentElRef.current && contentElRef.current.isConnected
        ? contentElRef.current
        : wrap.querySelector<HTMLElement>("[data-oc-transcript]");
    if (!content) return;
    if (!rowRORef.current && typeof ResizeObserver !== "undefined") {
      rowRORef.current = new ResizeObserver((entries) => {
        syncHeightsRef.current(entries.map((e) => e.target));
      });
    }
    const ro = rowRORef.current;
    const rows = Array.from(content.querySelectorAll<HTMLElement>("[data-oc-transcript-rows] > [data-message-id]"));
    const current = new Set<Element>(rows);
    const added: Element[] = [];
    if (ro) {
      for (const el of [...observedRef.current.keys()]) {
        if (!current.has(el)) {
          ro.unobserve(el);
          observedRef.current.delete(el);
        }
      }
      for (const el of rows) {
        if (!observedRef.current.has(el)) {
          observedRef.current.set(el, el.getAttribute("data-message-id") ?? "");
          ro.observe(el);
          added.push(el);
        }
      }
    }
    // Measure only the newly mounted rows (one on a window slide) whose
    // height is not already remembered from an earlier mount/prefetch, so
    // their measured height (and any above-centre compensation) lands before
    // paint without re-laying-out rows whose exact height is already cached.
    if (added.length > 0) {
      const session = sessionRef.current;
      const wBucket = widthRef.current;
      const hints = prefetchedHeightsRef.current;
      const needMeasure = added.filter((el) => {
        const id = el.getAttribute("data-message-id");
        if (id && getRowHeight(session, wBucket, id) !== undefined) {
          hints.delete(id);
          return false;
        }
        return true;
      });
      if (needMeasure.length > 0) syncHeightsRef.current(needMeasure, hints);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutDeps, total, live.length, width]);

  useEffect(() => {
    recordAnchorFromViewport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordAnchorFromViewport, total, width, sessionID]);

  useEffect(
    () => () => {
      rowRORef.current?.disconnect();
      rowRORef.current = null;
      observedRef.current.clear();
    },
    [],
  );

  // Per-pane scroll-idle state must not leak past this transcript (a finger
  // down during unmount must not block deferred rendering in the next pane).
  useEffect(() => () => scrollActivity.reset(), [scrollActivity]);

  // A live entry retiring into history must not leave a frame without its
  // persisted row when the window reaches the tail: extend the window when it
  // already ended at the previous total; otherwise the new persisted row lives
  // in the bottom spacer (its height is already cached from the live row).
  const liveIds = new Set(live.map((a) => a.id));
  const prevLiveIdsRef = useRef<Set<string>>(new Set());
  const retiredLiveIds = [...prevLiveIdsRef.current].filter((id) => !liveIds.has(id));
  useEffect(() => {
    prevLiveIdsRef.current = liveIds;
  });
  void retiredLiveIds;

  // Load the saved window on a session switch; keep following the tail while
  // the window already reaches it, leave history rows alone otherwise.
  const winSessionRef = useRef(sessionID);
  const prevTotalRef = useRef(total);
  const prevFirstIdRef = useRef<string | null>(messages[0]?.id ?? null);
  const prevLastIdRef = useRef<string | null>(messages[messages.length - 1]?.id ?? null);
  const sessionSwitchedThisRender = winSessionRef.current !== sessionID;
  const totalChangedThisRender = !sessionSwitchedThisRender && prevTotalRef.current !== total;
  let effectiveWin = win;
  if (sessionSwitchedThisRender) {
    effectiveWin = initialWindow(sessionID, messages, width, estimateViewportHeight());
  } else if (totalChangedThisRender) {
    const prevTotal = prevTotalRef.current;
    let prepended = 0;
    if (total > prevTotal && prevFirstIdRef.current) {
      const idx = messages.findIndex((m) => m.id === prevFirstIdRef.current);
      if (
        idx > 0 &&
        idx <= total - prevTotal &&
        messages[idx + prevTotal - 1]?.id === prevLastIdRef.current
      ) {
        prepended = idx;
      }
    }
    if (prepended > 0) {
      // Older history was prepended: shift the mounted window by the same
      // delta so the same rows stay mounted and the reader's position holds.
      pendingPrependRef.current = anchorRef.current;
      if (mountAllRows(model)) {
        effectiveWin = { start: 0, end: total };
      } else {
        const appended = total - (prevTotal + prepended);
        let s = win.start + prepended;
        let e = win.end + prepended + (win.end >= prevTotal ? appended : 0);
        if (win.end >= prevTotal && e - s > WINDOW_MAX_ROWS) s = e - WINDOW_MAX_ROWS;
        s = Math.max(0, Math.min(s, total));
        e = Math.max(s, Math.min(e, total));
        effectiveWin = { start: s, end: e };
      }
    } else if (mountAllRows(model)) {
      effectiveWin = { start: 0, end: total };
    } else if (prevTotal === 0 && win.start === 0 && win.end === 0) {
      effectiveWin = initialWindow(sessionID, messages, width, estimateViewportHeight());
    } else {
      let s = Math.min(win.start, total);
      let e = Math.min(win.end, total);
      if (win.end >= prevTotal) e = total;
      if (e < s) e = s;
      // Keep a following-tail window bounded as messages stream in.
      if (win.end >= prevTotal && e - s > WINDOW_MAX_ROWS) s = e - WINDOW_MAX_ROWS;
      effectiveWin = { start: s, end: e };
    }
  }

  useLayoutEffect(() => {
    winSessionRef.current = sessionID;
    prevTotalRef.current = total;
    if (sessionSwitchedThisRender || totalChangedThisRender) {
      winTargetRef.current = effectiveWin;
      setWin(effectiveWin);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionID, total, effectiveWin.start, effectiveWin.end]);

  // Keep the row the reader was looking at fixed when older rows are mounted
  // above it (the headless scroller's own prepend restore is not reliable
  // when the visible window grows at the same time).
  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    if (!pending) return;
    pendingPrependRef.current = null;
    const host = wrapperRef.current;
    const vp = host?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (!host || !vp) return;
    if (prependRafRef.current) cancelAnimationFrame(prependRafRef.current);
    const fix = () => {
      const row = host.querySelector<HTMLElement>(
        `[data-oc-transcript] [data-message-id="${CSS.escape(pending.id)}"]`,
      );
      if (!row) return;
      const offset = row.getBoundingClientRect().top - vp.getBoundingClientRect().top;
      const delta = offset - pending.offset;
      if (Math.abs(delta) > 0.5) vp.scrollTop += delta;
    };
    let frames = 0;
    fix();
    const settle = () => {
      fix();
      frames++;
      if (frames < 8) {
        prependRafRef.current = requestAnimationFrame(settle);
      } else {
        prependRafRef.current = 0;
      }
    };
    prependRafRef.current = requestAnimationFrame(settle);
  });

  useEffect(() => {
    const host = wrapperRef.current;
    if (!host) return;
    const cancelPrepend = () => {
      if (prependRafRef.current) {
        cancelAnimationFrame(prependRafRef.current);
        prependRafRef.current = 0;
      }
    };
    const onTouchStart = () => scrollActivity.setTouchActive(true);
    const onTouchEnd = () => scrollActivity.setTouchActive(false);
    host.addEventListener("wheel", cancelPrepend, { passive: true });
    host.addEventListener("touchmove", cancelPrepend, { passive: true });
    host.addEventListener("keydown", cancelPrepend);
    host.addEventListener("touchstart", onTouchStart, { passive: true });
    host.addEventListener("touchend", onTouchEnd, { passive: true });
    host.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      cancelPrepend();
      host.removeEventListener("wheel", cancelPrepend);
      host.removeEventListener("touchmove", cancelPrepend);
      host.removeEventListener("keydown", cancelPrepend);
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchend", onTouchEnd);
      host.removeEventListener("touchcancel", onTouchEnd);
    };
  }, []);

  useEffect(() => {
    prevFirstIdRef.current = messages[0]?.id ?? null;
    prevLastIdRef.current = messages[messages.length - 1]?.id ?? null;
  }, [messages]);

  const prefetchCancelRef = useRef<(() => void) | null>(null);
  const warmMarkdownAhead = useCallback(() => {
    const list = messagesRef.current;
    const m = modelRef.current;
    if (!m || m.total !== list.length) return;
    const dir = scrollActivity.scrollDirection();
    if (dir === 0) return;
    const prev = winTargetRef.current;
    const indexes = dir < 0 ? [prev.start - 1, prev.start - 2] : [prev.end, prev.end + 1];
    for (const idx of indexes) {
      const msg = list[idx];
      if (msg) prewarmMessageMarkdown(msg);
    }
  }, []);
  const prefetchNext = useCallback((): boolean => {
    if (runningRef.current || backfillPendingRef.current || prefetchBusyRef.current || prefetchSpecRef.current) {
      return false;
    }
    const list = messagesRef.current;
    const m = modelRef.current;
    const n = list.length;
    if (!m || m.total !== n || n === 0 || mountAllRows(m)) return false;
    const dir = scrollActivity.scrollDirection();
    if (dir === 0) return false;
    const win = winTargetRef.current;
    const candidates =
      dir < 0
        ? [win.start - 1, win.start - 2, win.start - 3]
        : [win.end, win.end + 1, win.end + 2];
    for (const idx of candidates) {
      if (idx < 0 || idx >= n) continue;
      const message = list[idx]!;
      const key = `${sessionRef.current}|${widthRef.current}|${message.id}`;
      if (prefetchAttemptedRef.current.has(key)) continue;
      prefetchAttemptedRef.current.add(key);
      const isAssistant = message.type === "assistant";
      const prevMessage = idx > 0 ? list[idx - 1] : undefined;
      const compact = isAssistant && prevMessage?.type === "assistant";
      const next = list[idx + 1];
      const isTail = isAssistant && next?.type !== "assistant";
      const weight = messageWeight(message as HeightMessage);
      if (weight > 150 || messagePrefetchUnsafe(message)) {
        // Heavy tool rows, extension-rendered rows and rows with media are too
        // expensive/unsafe to mount twice in an idle gap; only parse their
        // markdown ahead and let the normal mount measure them.
        prewarmMessageMarkdown(message);
        continue;
      }
      const collected = collectRowTail(isTail, list, idx);
      const spec: PrefetchRowSpec = {
        sessionID: sessionRef.current,
        width: widthRef.current,
        id: message.id,
        message,
        compact,
        isTail,
        responseText: collected.responseText,
        turnTokens: collected.turnTokens,
      };
      prefetchBusyRef.current = true;
      prefetchSpecRef.current = spec;
      setPrefetchSpec(spec);
      return true;
    }
    return false;
  }, []);
  const onPrefetched = useCallback((id: string, height: number) => {
    const spec = prefetchSpecRef.current;
    if (spec && spec.id === id && spec.sessionID === sessionRef.current && spec.width === widthRef.current && height > 0) {
      prefetchedHeightsRef.current.set(id, { height, message: spec.message });
    }
    prefetchBusyRef.current = false;
    prefetchSpecRef.current = null;
    setPrefetchSpec((prev) => (prev && prev.id === id ? null : prev));
    if (!prefetchAbortRef.current) prefetchContinueRef.current?.();
  }, []);
  const startPrefetchBurst = useCallback(() => {
    prefetchAbortRef.current = false;
    const burstStart = performance.now();
    const step = () => {
      prefetchCancelRef.current = null;
      if (prefetchAbortRef.current || !scrollActivity.isScrollIdle(90)) return;
      if (performance.now() - burstStart > 70) return;
      if (prefetchBusyRef.current || prefetchSpecRef.current) return;
      if (!prefetchNext()) {
        if (!runningRef.current && !backfillPendingRef.current) warmMarkdownAhead();
        return;
      }
    };
    const queueStep = () => {
      if (prefetchAbortRef.current || performance.now() - burstStart > 70) return;
      if (prefetchCancelRef.current || prefetchBusyRef.current || prefetchSpecRef.current) return;
      const timer = window.setTimeout(step, 0);
      prefetchCancelRef.current = () => window.clearTimeout(timer);
    };
    prefetchContinueRef.current = queueStep;
    queueStep();
  }, [prefetchNext, warmMarkdownAhead]);

  // Arm one idle waiter; it fires only after 90 ms with no scroll activity, so
  // an active gesture (or momentum) never sees hidden prefetch mounts.
  const scheduleIdlePrefetch = useCallback(() => {
    if (prefetchIdleCancelRef.current || prefetchCancelRef.current || prefetchBusyRef.current) return;
    if (runningRef.current || backfillPendingRef.current) return;
    prefetchIdleCancelRef.current = scrollActivity.whenScrollIdle(() => {
      prefetchIdleCancelRef.current = null;
      if (!scrollActivity.isScrollIdle(90)) return;
      startPrefetchBurst();
    }, 90);
  }, [startPrefetchBurst]);

  useEffect(
    () => () => {
      prefetchCancelRef.current?.();
      prefetchCancelRef.current = null;
      prefetchIdleCancelRef.current?.();
      prefetchIdleCancelRef.current = null;
    },
    [],
  );

  const adjustWindow = useCallback(() => {
    const wrap = wrapperRef.current;
    if (!wrap) return;
    const vp = wrap.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (!vp) return;
    const list = messagesRef.current;
    const n = list.length;
    if (n === 0) return;
    // Update the rail/anchor from the pre-mutation scroll position; doing it
    // after the window-slide commit would force a layout on the dirty tree.
    recordAnchorFromViewport();
    let m = modelRef.current;
    if (!m || m.total !== n) {
      m = layoutModel(list, sessionRef.current, widthRef.current);
      modelRef.current = m;
    }
    if (mountAllRows(m)) {
      requestWin(() => ({ start: 0, end: n }));
      return;
    }
    const clientH = vp.clientHeight;
    if (!(clientH > 0)) return;
    const yTop = vp.scrollTop - padTopRef.current;
    const yBottom = yTop + clientH;
    const persistedBottom = m.prefix[n]! - GAP;
    let visStart: number;
    let visEnd: number;
    if (yTop >= persistedBottom) {
      visStart = n - 1;
      visEnd = n - 1;
    } else {
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (m.prefix[mid + 1]! - GAP > yTop) hi = mid;
        else lo = mid + 1;
      }
      visStart = lo;
      lo = visStart;
      hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (m.prefix[mid]! < yBottom) lo = mid;
        else hi = mid - 1;
      }
      visEnd = Math.max(visStart, lo);
    }
    requestWin((prev) => {
      const topBuf = visStart - prev.start;
      const botBuf = prev.end - (visEnd + 1);
      if (topBuf >= 1 && botBuf >= 1) return prev;
      // Keep the bounded tail lead intact while reading the end of the
      // transcript; it collapses naturally once the reader scrolls past it.
      if (visEnd === n - 1 && prev.end === n && topBuf >= 1) return prev;
      return windowAround(m, visStart, visEnd, n);
    });
  }, [requestWin, recordAnchorFromViewport]);

  adjustWindowRef.current = adjustWindow;

  const onScroll = useCallback(
    (vp: HTMLElement) => {
      scrollActivity.noteScrollActivity(vp.scrollTop);
      // Scrolling started: abort any idle prefetch burst so it can never mount
      // hidden rows inside a gesture; re-arm the quiet waiter for after it.
      prefetchAbortRef.current = true;
      prefetchCancelRef.current?.();
      prefetchCancelRef.current = null;
      scheduleIdlePrefetch();
      // Only a pending older-history backfill needs the anchor kept fresh;
      // ordinary scrolling must not force layout work on every scroll event.
      if (backfillPendingRef.current) captureAnchor(vp);
      adjustWindow();
    },
    [adjustWindow, captureAnchor, scheduleIdlePrefetch],
  );

  // A programmatic scrollTop jump (saved position, jump, direct caller) moves
  // the mounted window in the same turn instead of waiting for the async
  // scroll event, and marks the scroller as no longer following the bottom so
  // the content change cannot yank it back. Compensating writes inside
  // syncHeights are suppressed.
  useLayoutEffect(() => {
    const vp = wrapperRef.current?.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    );
    if (!vp) return;
    const descriptor = () => Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    Object.defineProperty(vp, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return descriptor()!.get!.call(this) as number;
      },
      set(this: HTMLElement, value: number) {
        const before = descriptor()!.get!.call(this) as number;
        descriptor()!.set!.call(this, value);
        const after = descriptor()!.get!.call(this) as number;
        if (!suppressScrollSyncRef.current && Math.abs(after - before) > 1) {
          this.dispatchEvent(new Event("touchmove", { bubbles: true, cancelable: false }));
          adjustWindowRef.current();
        }
      },
    });
    return () => {
      delete (vp as unknown as { scrollTop?: number }).scrollTop;
    };
  }, [sessionID]);

  // Expand the mounted window to include one message (rail jumps, search hits).
  const reveal = useCallback(
    (id: string) => {
      const list = messagesRef.current;
      const idx = list.findIndex((m) => m.id === id);
      if (idx < 0) return;
      const cur = winTargetRef.current;
      if (idx >= cur.start && idx < cur.end) return;
      const m = layoutModel(list, sessionRef.current, widthRef.current);
      modelRef.current = m;
      const vp = getViewport();
      // Revealing a far row mutates the content; detach follow-bottom first so
      // the scroller cannot yank the viewport back to the end before the jump.
      vp?.dispatchEvent(new Event("touchmove", { bubbles: true, cancelable: false }));
      const clientH = vp?.clientHeight || viewportHRef.current;
      // Include the target, enough rows below to fill the viewport when the
      // target is aligned to the top, and a small buffer on both sides.
      let s = idx;
      let e = idx + 1;
      let accH = m.heights[idx]! + GAP;
      while (e < list.length && accH < clientH) {
        accH += m.heights[e]! + GAP;
        e++;
      }
      const visibleW = m.weightPrefix[e]! - m.weightPrefix[s]!;
      const budget = Math.max(WINDOW_WEIGHT_BUDGET, visibleW);
      let accW = visibleW;
      for (let k = 0; k < WINDOW_BUFFER_ROWS && s > 0 && e - s < WINDOW_MAX_ROWS; k++) {
        const w = m.weights[s - 1]!;
        if (accW + w > budget) break;
        s--;
        accW += w;
      }
      for (let k = 0; k < WINDOW_BUFFER_ROWS && e < list.length && e - s < WINDOW_MAX_ROWS; k++) {
        const w = m.weights[e]!;
        if (accW + w > budget) break;
        e++;
        accW += w;
      }
      // Move to the target's estimated offset in the same turn so a scroll
      // event at the old position cannot pull the window back before the
      // caller's next-frame exact alignment runs.
      if (vp) {
        const top = Math.max(0, Math.round(padTopRef.current + m.prefix[idx]!));
        if (Math.abs(vp.scrollTop - top) > 1) {
          suppressScrollSyncRef.current = true;
          try {
            vp.scrollTop = top;
          } finally {
            suppressScrollSyncRef.current = false;
          }
        }
      }
      requestWin(() => ({ start: s, end: e }));
    },
    [getViewport, requestWin],
  );

  // Search navigation (Sidebar/SearchPanel → store) must find its target even
  // when it sits outside the mounted window — reveal before the retry loop runs.
  const highlightID = useStore((s) => s.highlightMessageID);
  const highlightSID = useStore((s) => s.highlightSessionID);
  useEffect(() => {
    if (!highlightID || highlightSID !== sessionID) return;
    reveal(highlightID);
  }, [highlightID, highlightSID, sessionID, total, reveal]);

  // Restore a saved mid-history anchor when the session changes (an at-end
  // anchor needs nothing — the scroller's defaultScrollPosition handles it).
  const restoreSessionRef = useRef(sessionID);
  const pendingRestoreRef = useRef<{ topId: string | null; atEnd: boolean } | null>(null);
  if (restoreSessionRef.current !== sessionID) {
    restoreSessionRef.current = sessionID;
    pendingRestoreRef.current = anchorMemory.get(sessionID) ?? null;
  }
  const effectiveWinRef = useRef(effectiveWin);
  effectiveWinRef.current = effectiveWin;
  useEffect(() => {
    const saved = pendingRestoreRef.current;
    pendingRestoreRef.current = null;
    if (!saved) return;
    let raf = 0;
    let tries = 0;
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      const list = messagesRef.current;
      if (list.length === 0) {
        if (++tries >= 180) return;
        raf = requestAnimationFrame(tick);
        return;
      }
      if (saved.atEnd) {
        // Restore "pinned to the bottom": mount the tail + land at the end.
        const vp = getViewport();
        const target = tailWindowFor(
          list,
          sessionRef.current,
          widthRef.current,
          vp?.clientHeight ?? viewportHRef.current,
        );
        requestWin(() => target);
        raf = requestAnimationFrame(() => {
          if (!cancelled) scrollToEnd({ behavior: "auto" });
        });
        return;
      }
      if (!saved.topId) return;
      if (list.some((m) => m.id === saved.topId)) {
        reveal(saved.topId);
        raf = requestAnimationFrame(() => {
          if (!cancelled) scrollToMessage(saved.topId!, { align: "start" });
        });
        return;
      }
      if (++tries >= 180) return;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionID]);

  const atTail = effectiveWin.end >= total;
  // `scrollable.end` is the scroller's own "there is content below the fold"
  // signal (see its `data-scrollable="end"`). Show the control when that is
  // true (scrolled up), or when the mounted window stops short of the tail.
  const showJump = scrollable.end || !atTail;
  const jumpToLatest = () => {
    const vp = getViewport();
    const target = tailWindowFor(
      messagesRef.current,
      sessionRef.current,
      widthRef.current,
      vp?.clientHeight ?? viewportHRef.current,
    );
    requestWin(() => target);
    scrollToEnd({ behavior: "smooth" });
  };

  return (
    <ScrollActivityContext.Provider value={scrollActivity}>
    <div ref={wrapperRef} className="relative flex flex-1 flex-col overflow-hidden">
      <MessageScroller className="flex-1">
        <MessageScrollerViewport
          preserveScrollOnPrepend={false}
          onScroll={(e) => onScroll(e.currentTarget)}
        >
          {/* The 2s poll (mergeFetchedMessages) replaces the messages array
              even when content is identical; without the TranscriptList memo
              guard every poll re-renders the whole transcript, re-runs the
              scroller's stick logic and toggles its data-autoscrolling
              attribute — the flicker the user sees as data-autoscroll
              appearing/disappearing. */}
          <TranscriptList
            sessionID={sessionID}
            messages={messages}
            live={live}
            running={running}
            win={effectiveWin}
            model={model}
            width={width}
            revertDetail={revertDetail}
            prefetch={prefetchSpec}
            onPrefetched={onPrefetched}
          />
        </MessageScrollerViewport>
        <ScrollToEndOnUserSend sessionID={sessionID} messages={messages} />
        {showJump && (
          <button
            type="button"
            data-oc-jump-latest
            onClick={(e) => {
              // Blur like the library's own scroll button: a focused control
              // swallows keyboard scroll and re-fires on Enter/Space, which read
              // as "I click once and then can't scroll up".
              e.currentTarget.blur();
              jumpToLatest();
            }}
            className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 cursor-pointer rounded-full border border-[var(--border-base)] bg-[var(--background-base)] px-3 py-1 text-xs text-[var(--text-weak)] shadow-md transition-colors hover:text-[var(--text-strong)]"
          >
            Jump to latest ↓
          </button>
        )}
      </MessageScroller>
      <UserMessageRail messages={messages} onReveal={reveal} activeRef={railUpdateRef} />
    </div>
    </ScrollActivityContext.Provider>
  );
}

/** R9 — the staged-revert detail banner: a message count + affected files. */
function RevertDetailBanner({ detail }: { detail: RevertDetail }) {
  const shown = detail.files.slice(0, 12);
  const extra = detail.files.length - shown.length;
  return (
    <div
      data-oc-revert-detail
      data-oc-revert-count={detail.count}
      className="w-full rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-warning-weak)] px-3 py-2 text-xs text-[var(--text-weak)]"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-medium text-[var(--text-strong)]">
          Reverting {detail.count} message{detail.count === 1 ? "" : "s"}
        </span>
        {detail.files.length > 0 && (
          <span className="text-[var(--text-weaker)]">
            · {detail.files.length} file{detail.files.length === 1 ? "" : "s"} affected
          </span>
        )}
      </div>
      {shown.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-weaker)]">
          {shown.map((file) => (
            <li key={file} className="max-w-full truncate">
              {file}
            </li>
          ))}
          {extra > 0 && <li>+{extra} more</li>}
        </ul>
      )}
    </div>
  );
}

/**
 * The gated composer surface for subagent pages: deliberately minimal —
 * NOT the runs-panel box. One thin horizontal line of sibling chips (id
 * order, the same order ←/→ cycles through; the open session's chip is
 * highlighted) over the "enter to message this subagent · back to parent"
 * actions. Clicking a chip opens it; typing anywhere hands off to the
 * composer (lib/composerHandoff.ts).
 */
function SubagentGate({
  sessionID,
  parentID,
  go,
}: {
  sessionID: string;
  parentID: string;
  go: (sessionID: string | null) => void;
}) {
  const sessions = useStore((s) => s.sessions);
  const runningMap = useStore((s) => s.running);
  const activeIDs = useStore((s) => s.activeIDs);
  const parentTitle = useStore(
    (s) => s.sessions.find((x) => x.id === parentID)?.title ?? s.sessionDetails[parentID]?.title,
  );

  const isRunning = (id: string) => runningMap[id] || activeIDs.includes(id);
  // Same order as App.cycleChild, so the highlight walks the strip with the arrows.
  const siblings = childSessionsOf(sessions, parentID);

  return (
    <div className="border-t border-[var(--border-base)] px-2.5 py-1.5 sm:px-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
          {siblings.map((c) => (
            <GateChip
              key={c.id}
              id={c.id}
              label={c.title || c.agent || c.id}
              current={c.id === sessionID}
              running={isRunning(c.id)}
              go={go}
            />
          ))}
        </div>
        <div className="flex items-center justify-center gap-2 text-xs text-[var(--text-weaker)]">
          <button
            type="button"
            onClick={() => revealSubagentComposer()}
            className="cursor-pointer rounded-md border border-dashed border-[var(--border-weak-base)] px-1.5 py-0.5 font-mono transition-colors hover:border-[var(--border-selected)] hover:text-[var(--text-strong)]"
            title="Show the message composer"
          >
            enter
          </button>
          <span>to message this subagent</span>
          <span aria-hidden>·</span>
          <button
            type="button"
            onClick={() => go(parentID)}
            title={`Back to parent${parentTitle ? `: ${parentTitle}` : ""}`}
            className="flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-weak-base)] px-1.5 py-0.5 transition-colors hover:border-[var(--border-selected)] hover:text-[var(--text-strong)]"
          >
            <ArrowUp className="size-3" />
            back to parent
          </button>
          <span aria-hidden>·</span>
          <span className="font-mono text-[10px]">←/→ switch</span>
        </div>
      </div>
    </div>
  );
}

function GateChip({
  id,
  label,
  current,
  running,
  go,
}: {
  id: string;
  label: string;
  current: boolean;
  running: boolean;
  go: (sessionID: string | null) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  // With many siblings the strip wraps — keep "you are here" on screen.
  useEffect(() => {
    if (current) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);

  return (
    <button
      ref={ref}
      type="button"
      onClick={() => go(id)}
      title={current ? "Currently open — ←/→ to switch" : label}
      className={`flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
        current
          ? "bg-[color:var(--surface-raised-base-active)] font-medium text-[color:var(--text-strong)]"
          : "text-[color:var(--text-weaker)] hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-weak)]"
      }`}
    >
      <span
        className={`size-1.5 shrink-0 rounded-full ${
          running ? "animate-pulse bg-emerald-500" : "bg-[color:var(--border-base)]"
        }`}
      />
      <span className="max-w-44 truncate">{label}</span>
    </button>
  );
}

/** The persisted-message shape for a live assistant row. */
function liveAssistantMessage(assistant: LiveAssistant): AssistantMessage {
  return {
    id: assistant.id,
    type: "assistant",
    agent: assistant.agent,
    model: assistant.model,
    content: assistant.content.map((part) =>
      part.type === "tool" ? liveToolPart(part.tool) : { type: part.type, text: part.text },
    ),
    finish: assistant.finish as AssistantMessage["finish"] | undefined,
    cost: assistant.cost,
    error: assistant.error,
    time: {
      created: assistant.started,
      completed: assistant.completed,
    },
  };
}

/** Live entries whose persisted twin is already in the transcript are retired. */
function liveNotPersisted(messages: MessageInfo[], live: LiveAssistant[]): LiveAssistant[] {
  if (live.length === 0 || messages.length === 0) return live;
  const persisted = new Set(messages.map((m) => m.id));
  return live.filter((a) => !persisted.has(a.id));
}

const liveFingerprintCache = new WeakMap<LiveAssistant, string>();

function liveAssistantFingerprint(assistant: LiveAssistant): string {
  const cached = liveFingerprintCache.get(assistant);
  if (cached !== undefined) return cached;
  const fp = `live:${messageFingerprint(liveAssistantMessage(assistant))}`;
  liveFingerprintCache.set(assistant, fp);
  return fp;
}

/** Cheap content identity for a transcript: ids + per-part lengths. */
function transcriptFingerprint(messages: MessageInfo[], live: LiveAssistant[]): string {
  const parts: string[] = [];
  for (const m of messages) parts.push(messageFingerprint(m));
  for (const a of live) parts.push(liveAssistantFingerprint(a));
  return parts.join("|");
}

interface PrefetchRowSpec {
  sessionID: string;
  width: number;
  id: string;
  message: MessageInfo;
  compact: boolean;
  isTail: boolean;
  responseText?: string;
  turnTokens?: TurnTokenStep[];
}

interface TranscriptProps {
  sessionID: string;
  messages: MessageInfo[];
  live: LiveAssistant[];
  running: boolean;
  /** Mounted-row window + spacer heights (R9 bounded window). */
  win: ScrollWin;
  model: RowModel;
  /** Layout width bucket for cached row heights. */
  width: number;
  /** Staged-revert detail banner data, or null. */
  revertDetail: RevertDetail | null;
  /** One upcoming row measured off-flow in idle (parse + height ahead). */
  prefetch?: PrefetchRowSpec | null;
  onPrefetched?: (id: string, height: number) => void;
}

/** Value identity for the revert banner (avoids re-render on a new object). */
function revertKey(detail: RevertDetail | null): string {
  if (!detail) return "";
  return `${detail.count}:${detail.files.join(",")}`;
}

function areTranscriptsEqual(a: TranscriptProps, b: TranscriptProps): boolean {
  if (
    a.sessionID !== b.sessionID ||
    a.running !== b.running ||
    a.width !== b.width ||
    a.win.start !== b.win.start ||
    a.win.end !== b.win.end ||
    (a.prefetch?.id ?? "") !== (b.prefetch?.id ?? "") ||
    (a.prefetch?.width ?? 0) !== (b.prefetch?.width ?? 0) ||
    revertKey(a.revertDetail) !== revertKey(b.revertDetail)
  ) {
    return false;
  }
  if (a.messages === b.messages && a.live === b.live) return true;
  return (
    transcriptFingerprint(a.messages, liveNotPersisted(a.messages, a.live)) ===
    transcriptFingerprint(b.messages, liveNotPersisted(b.messages, b.live))
  );
}

/** Tail-row aggregation (copy text + turn token line) for one assistant row. */
function collectRowTail(
  isTail: boolean,
  messages?: MessageInfo[],
  index?: number,
): { responseText: string | undefined; turnTokens: TurnTokenStep[] | undefined } {
  if (!isTail || !messages || index === undefined) {
    return { responseText: undefined, turnTokens: undefined };
  }
  const parts: string[] = [];
  const block: AssistantMessage[] = [];
  for (let j = index; j >= 0; j--) {
    const m = messages[j] as MessageInfo;
    if (m.type !== "assistant") break;
    block.unshift(m);
    const textParts = (m as { content?: { type: string; text?: string }[] }).content
      ?.filter((p) => p.type === "text" && p.text?.trim())
      .map((p) => p.text!.trim());
    if (textParts && textParts.length > 0) parts.unshift(textParts.join("\n\n"));
  }
  const combined = parts.join("\n\n");
  const steps = turnSteps(block);
  return {
    responseText: combined || undefined,
    turnTokens: steps.length > 0 ? steps : undefined,
  };
}

/**
 * One mounted row. Memoized on stable props (messages array + index) so a
 * window slide only renders the newly mounted row instead of every row.
 * Persisted and live rows share this component type so a live assistant that
 * settles into history reconciles in place (same key, DOM nodes preserved).
 */
const TranscriptRow = React.memo(function TranscriptRow({
  message,
  sessionID,
  compact,
  isTail,
  messages,
  index,
}: {
  message: MessageInfo;
  sessionID: string;
  compact: boolean;
  isTail: boolean;
  messages?: MessageInfo[];
  index?: number;
}) {
  const collected = useMemo(
    () => collectRowTail(isTail, messages, index),
    [messages, index, isTail],
  );
  return (
    <MessageScrollerItem messageId={message.id} id={`msg-${message.id}`}>
      <MessageItem
        message={message}
        compact={compact}
        sessionID={sessionID}
        isTail={isTail}
        responseText={collected.responseText}
        turnTokens={collected.turnTokens}
      />
    </MessageScrollerItem>
  );
});

/**
 * Renders one upcoming row off-flow at the transcript width, measures its
 * exact height, and reports it so the row mounts during scrolling with its
 * markdown already parsed and its height known (no forced layout probe).
 */
function PrefetchMeasure({
  spec,
  onMeasured,
}: {
  spec: PrefetchRowSpec;
  onMeasured?: (id: string, height: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const height = el ? el.getBoundingClientRect().height : 0;
    onMeasured?.(spec.id, height);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec]);
  return (
    <div ref={ref} className="min-w-0 shrink-0">
      <MessageItem
        message={spec.message}
        compact={spec.compact}
        sessionID={spec.sessionID}
        isTail={spec.isTail}
        responseText={spec.responseText}
        turnTokens={spec.turnTokens}
      />
    </div>
  );
}

/**
 * Memoized on CONTENT (fingerprint), not array identity: identical-content
 * polls must not touch the DOM at all, so the scroller's MutationObserver
 * never fires and its autoscroll/stick cycle stays quiescent.
 */
const TranscriptList = React.memo(function TranscriptList({ sessionID, messages, live, running, win, model, revertDetail, prefetch, onPrefetched }: TranscriptProps) {
  const total = messages.length;
  const start = Math.max(0, Math.min(win.start, total));
  const end = Math.max(start, Math.min(win.end, total));
  const liveAssistants = liveNotPersisted(messages, live);
  const topSpacerHeight = total > 0 ? model.prefix[start]! : 0;
  const bottomSpacerHeight =
    total > 0 && end < total ? model.prefix[total]! - model.prefix[end]! - GAP : 0;
  const rows: ReactNode[] = [];
  if (total > 0) {
    let prevAssistant = start > 0 && messages[start - 1]?.type === "assistant";
    // Model-switched notes render like their agent/location
    // siblings (muted one-liner in MessageItem); dropping them
    // hid real history events.
    for (let i = start; i < end; i++) {
      const message = messages[i]!;
      const isAssistant = message.type === "assistant";
      const compact = isAssistant && prevAssistant;
      prevAssistant = isAssistant;
      const next = messages[i + 1] as MessageInfo | undefined;
      const isTail = isAssistant && next?.type !== "assistant";
      rows.push(
        <TranscriptRow
          key={message.id}
          message={message}
          messages={messages}
          index={i}
          sessionID={sessionID}
          compact={compact}
          isTail={isTail}
        />,
      );
    }
  }

  // The staged-revert detail sits at the cut (end of all persisted messages).
  const revertNode = revertDetail ? (
    <MessageScrollerItem key="revert-detail">
      <RevertDetailBanner detail={revertDetail} />
    </MessageScrollerItem>
  ) : null;

  // The live projection ALWAYS renders below the entire persisted
  // transcript. Anything fully persisted is history; whatever is
  // still streaming is "now". Anchor placements that compared
  // message timestamps against live[].started mixed client/server
  // clocks and let stale live entries float the block ABOVE fresh
  // messages — the "response renders above my message" bug. Each live
  // assistant renders as its own row with the same key / component tree
  // as its persisted twin, so the transition reconciles in place.
  const liveNodes: ReactNode[] = [];
  if (liveAssistants.length > 0) {
    const renderable = liveAssistants.filter((a) => a.content.length > 0 || a.error);
    let prevLiveAssistant = messages[messages.length - 1]?.type === "assistant";
    for (let k = 0; k < renderable.length; k++) {
      const assistant = renderable[k]!;
      const compact = prevLiveAssistant;
      prevLiveAssistant = true;
      const isTail = k === renderable.length - 1;
      const liveMessage = liveAssistantMessage(assistant);
      liveNodes.push(
        <TranscriptRow
          key={assistant.id}
          message={liveMessage}
          sessionID={sessionID}
          compact={compact}
          isTail={isTail}
        />,
      );
    }
    const hasParts = liveAssistants.some((a) => a.content.length > 0);
    const hasError = liveAssistants.some((a) => a.error);
    if (!hasParts && running && !hasError) {
      liveNodes.push(
        <MessageScrollerItem key="live-thinking">
          <div className="flex items-center gap-2 py-1 text-[var(--font-size-base)] text-[var(--text-weak)] animate-pulse">
            thinking…
          </div>
        </MessageScrollerItem>,
      );
    }
  }

  const children: ReactNode[] = [];
  if (messages.length === 0 && liveAssistants.length === 0 && !running) {
    children.push(
      <MessageScrollerItem key="empty-target">
        <Target id="conversation.empty" sessionID={sessionID} />
      </MessageScrollerItem>,
      <Slot key="empty-slot" id="conversation.empty" sessionID={sessionID} />,
    );
  }
  if (total > 0) {
    if (start > 0) {
      children.push(
        <div
          key="window-spacer-top"
          aria-hidden
          data-oc-window-spacer="top"
          style={{ height: topSpacerHeight, marginBottom: -GAP, flexShrink: 0 }}
        />,
      );
    }
    children.push(...rows);
    if (end < total) {
      children.push(
        <div
          key="window-spacer-bottom"
          aria-hidden
          data-oc-window-spacer="bottom"
          style={{ height: bottomSpacerHeight, flexShrink: 0 }}
        />,
      );
    }
  }
  if (revertNode) children.push(revertNode);
  children.push(...liveNodes);
  return (
    <MessageScrollerContent className="mx-auto w-full max-w-3xl px-3 py-4 sm:px-4 sm:py-6" data-oc-transcript>
      {/* One stable direct child: the scroller library observes the content
          element's direct childList and runs anchor/geometry work on every
          mutation. Keeping all rows inside this wrapper means window slides
          (row add/remove) happen below the observed node instead of firing
          the library's MutationObserver on every slide. */}
      <div data-oc-transcript-rows className="relative flex flex-col gap-6">
        {children}
        {prefetch && (
          <div
            key="prefetch-measure"
            aria-hidden
            data-oc-prefetch-row
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              height: 0,
              overflow: "hidden",
              visibility: "hidden",
              pointerEvents: "none",
              display: "flex",
              flexDirection: "column",
              contain: "layout paint",
            }}
          >
            <PrefetchMeasure spec={prefetch} onMeasured={onPrefetched} />
          </div>
        )}
      </div>
    </MessageScrollerContent>
  );
}, areTranscriptsEqual);

function EmptyHint() {
  return (
    <div className="flex justify-center px-2 pt-10 sm:pt-16">
      <div className="flex w-full max-w-md flex-col items-center gap-1.5 rounded-lg border border-[var(--border-weak-base)] bg-[var(--background-weak)] px-5 py-8 text-center sm:px-8 sm:py-10">
        <h1 className="text-[var(--font-size-large)] font-medium text-[var(--text-base)]">
          Start a conversation
        </h1>
        <p className="text-[var(--font-size-base)] text-[var(--text-weaker)]">
          The agent can read, edit, and run commands in the session workspace.
        </p>
      </div>
    </div>
  );
}

/** Sidebar-style workspace label: collapse /home/<user> to "~", else full path. */
function workspaceLabel(directory: string): string {
  return directory.replace(/\/+$/, "").replace(/^\/(home|Users)\/[^/]+/, "~");
}
export interface HeaderProps {
  title?: string;
  sessionID: string;
  running: boolean;
  queued: boolean;
  parentID?: string;
  go: (sessionID: string | null) => void;
  onClose?: () => void;
}

function Header({
  title,
  sessionID,
  running,
  queued,
  parentID,
  go,
  onClose,
}: HeaderProps) {
  const parentTitle = useStore((s) => s.sessionDetails[parentID ?? ""]?.title);
  // The draft has no server-side session yet — show its target workspace
  // instead of a title/id pair.
  const isDraft = isDraftSession(sessionID);
  const draftWorkspace = useStore((s) => s.draftWorkspace);
  const { self } = useMachines();
  const machineID = isDraft
    ? (newSessionMachine() ?? self?.id ?? null)
    : (machineOfSession(sessionID) ?? self?.id ?? null);
  // R9 copy variants: the last assistant response's prose + the session id.
  const sessionMessages = useStore((s) => s.messages[sessionID] ?? []);
  const lastResponse = useMemo(
    () => lastAssistantResponseText(sessionMessages),
    [sessionMessages],
  );
  return (
    <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-base)] bg-[var(--background-base)] px-2.5 py-2 sm:px-4 sm:py-2.5" data-oc-session-header>
      <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
        {/* Mobile navigation: opens the sessions drawer (sidebar is off-canvas <md). */}
        <button
          type="button"
          onClick={openMobileSidebar}
          title="Open sessions"
          aria-label="Open sessions"
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-weak)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[var(--text-strong)] md:hidden"
        >
          <Menu className="size-4" />
        </button>
        {parentID && (
          <button
            type="button"
            onClick={() => go(parentID)}
            title={`Back to parent session${parentTitle ? `: ${parentTitle}` : ""}`}
            className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-1.5 py-0.5 text-xs text-[var(--text-weak)] transition-colors hover:border-[var(--border-selected)] hover:text-[var(--text-strong)]"
          >
            ↑ Parent
          </button>
        )}
        <button
          type="button"
          className="mr-1 cursor-pointer text-[var(--text-weaker)] transition-colors hover:text-[var(--text-strong)] lg:hidden"
          // In a split pane the mobile back arrow closes the pane instead
          // of navigating away from its pinned session.
          onClick={() => (onClose ? onClose() : go(null))}
        >
          ←
        </button>
        <span className="truncate text-[var(--font-size-base)] font-medium text-[var(--text-strong)]">
          {isDraft ? "New session" : (title ?? "Untitled session")}
        </span>
        {machineID && <Target id="machine.badge" machineID={machineID} />}
        {isDraft ? (
          // Sidebar groups by workspace with the same "~" collapse; mirror it
          // so the draft's target reads exactly like the sidebar entry.
          <span className="hidden truncate font-mono text-xs text-[var(--text-weaker)] lg:inline">
            {draftWorkspace ? workspaceLabel(draftWorkspace) : "default workspace"}
          </span>
        ) : (
          <CopySessionID id={sessionID} />
        )}
        {queued && !running && (
          <Badge
            className="border-transparent bg-[var(--surface-warning-weak)] text-[var(--surface-warning-strong)]"
            title="Message sent — waiting for the agent to start responding"
          >
            waiting
          </Badge>
        )}
        {running && (
          <Badge className="border-transparent bg-[var(--surface-interactive-weak)] text-[var(--text-interactive-base)]">
            working
          </Badge>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            title="Close split"
            className="flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[var(--text-strong)]"
          >
            <X className="size-3.5" />
          </button>
        )}
        <McpIndicator />
        <WorkspacePicker sessionID={sessionID} />
        <ThemePicker />
        {lastResponse.trim() !== "" && <CopyLastResponse text={lastResponse} />}
        <SessionMenu sessionID={sessionID} />
        <Slot id="conversation.header.actions" sessionID={sessionID} />
      </div>
    </div>
  );
}

/** Shared copy-with-feedback hook for the header's two copy variants (R9). */
function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const copy = useCallback((text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) {
        notify({ title: "Copy failed", variant: "destructive" });
        return;
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  }, []);
  return [copied, copy];
}

/** R9 — copy the session id (the header's id label becomes the affordance). */
function CopySessionID({ id }: { id: string }) {
  const [copied, copy] = useCopy();
  return (
    <button
      type="button"
      data-oc-copy-session-id
      onClick={() => copy(id)}
      title={copied ? "Session ID copied" : `Copy session ID: ${id}`}
      className="hidden cursor-pointer font-mono text-xs text-[var(--text-weaker)] transition-colors hover:text-[var(--text-strong)] lg:inline"
    >
      {copied ? "copied" : id.slice(0, 12)}
    </button>
  );
}

/** R9 — copy the last assistant response's prose. */
function CopyLastResponse({ text }: { text: string }) {
  const [copied, copy] = useCopy();
  return (
    <button
      type="button"
      data-oc-copy-last-response
      onClick={() => copy(text)}
      title={copied ? "Copied" : "Copy last response"}
      aria-label="Copy last response"
      className="flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[var(--text-strong)]"
    >
      {copied ? <Check className="size-3.5 text-[var(--text-on-success-base)]" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/**
 * Vertical message rail — one dot per user turn, pinned to the right edge of
 * the transcript.
 *
 * ARCHITECTURE (why it stays fast AND reliable):
 * - It is a pure projection of the message MODEL (`messages`), never of the
 *   DOM. `loadMessages` fetches the whole history up front precisely so the
 *   rail and search see every user turn — so the rail knows about turns the
 *   browser has not painted, and it can't be broken by ids that don't exist
 *   yet or by duplicate `msg-` ids across split panes.
 * - "Which turn am I on" comes from the scroller's own visibility store (one
 *   IntersectionObserver rooted at the viewport → O(visible)), mapped back
 *   through the model. No per-message measurement, no scroll listeners.
 * - Render cost is decoupled from the number of turns: the transcript mounts
 *   a bounded window of rows, and the rail is a pure model projection.
 * - Navigation uses `scrollToMessage`, which owns the target's geometry (and
 *   the end spacer, so even the last turn can reach the top). A target that is
 *   not mounted still navigates via a proportional fallback, and the exact
 *   placement is re-asserted once the layout settles.
 */
const UserMessageRail = React.memo(function UserMessageRail({
  messages,
  onReveal,
  activeRef,
}: {
  messages: MessageInfo[];
  onReveal?: (id: string) => void;
  activeRef?: React.MutableRefObject<((topId: string | null) => void) | null>;
}) {
  const userMsgs = useMemo(() => messages.filter((m) => m.type === "user"), [messages]);
  // A single turn is not navigation — one dot is noise. Two or more is where
  // the rail starts earning its space.
  useEffect(() => {
    if (userMsgs.length >= 2 || !activeRef) return;
    activeRef.current = null;
    return () => {
      activeRef.current = null;
    };
  }, [userMsgs.length, activeRef]);
  if (userMsgs.length < 2) return null;
  return <MessageRail messages={messages} userMsgs={userMsgs} onReveal={onReveal} activeRef={activeRef} />;
});

interface RailDotProps {
  id: string;
  index: number;
  total: number;
  active: boolean;
  text: string;
  onJump: (id: string) => void;
}

/**
 * One dot. Memoized so a poll (the store swaps the message array every ~2s
 * even when identical) or a visibility tick only renders the dots whose props
 * actually moved — never the whole rail. Its preview is a portal'd tooltip, so
 * a long message can't be clipped by the transcript's `overflow-hidden` and
 * Radix keeps it inside the viewport.
 */
const RailDot = React.memo(function RailDot({ id, index, total, active, text, onJump }: RailDotProps) {
  // Collapse whitespace for a tidy preview. Done here (inside the memoized
  // dot) rather than in the rail, so the store's ~2s array swaps only re-run it
  // for the dots whose text actually changed.
  const preview = text.replace(/\s+/g, " ").trim();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-rail-id={id}
          data-active={active ? "true" : "false"}
          onClick={() => onJump(id)}
          aria-label={`Go to your message ${index + 1} of ${total}`}
          aria-current={active ? "true" : undefined}
          className="group flex size-4 shrink-0 cursor-pointer items-center justify-center"
        >
          <span
            className="size-2 rounded-full bg-[var(--text-weaker)] ring-1 ring-[var(--border-weak-base)] transition-all group-hover:size-2.5 group-hover:bg-[var(--text-strong)] group-data-[active=true]:size-3! group-data-[active=true]:bg-[var(--surface-brand-base)]! group-data-[active=true]:ring-[var(--surface-brand-base)]! group-data-[active=true]:shadow-sm!"
          />
        </button>
      </TooltipTrigger>
      <TooltipContent
        side="left"
        sideOffset={12}
        className="block max-w-[26rem] rounded-xl border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] px-4 py-3 text-left text-sm leading-relaxed text-[var(--text-weak)] shadow-xl [&>svg]:hidden"
      >
        <div className="mb-1 text-[10px] font-medium tracking-wide text-[var(--text-weaker)] uppercase">
          Your message {index + 1} of {total}
        </div>
        <div className="line-clamp-[8] break-words whitespace-pre-wrap">{preview || "(empty message)"}</div>
      </TooltipContent>
    </Tooltip>
  );
});

const MessageRail = React.memo(function MessageRail({
  messages,
  userMsgs,
  onReveal,
  activeRef,
}: {
  messages: MessageInfo[];
  userMsgs: MessageInfo[];
  onReveal?: (id: string) => void;
  activeRef?: React.MutableRefObject<((topId: string | null) => void) | null>;
}) {
  const { scrollToMessage } = useMessageScroller();
  const railRef = useRef<HTMLDivElement>(null);
  const cancelJump = useRef<() => void>(() => {});
  const activeIdRef = useRef<string | null>(null);
  const lastTopIdRef = useRef<string | null | undefined>(undefined);
  const railScrollRaf = useRef(0);

  // Model lookup: a message id → its index in the transcript.
  const order = useMemo(() => {
    const map = new Map<string, number>();
    messages.forEach((m, i) => map.set(m.id, i));
    return map;
  }, [messages]);

  // User turns in transcript order for O(log n) active-dot lookup.
  const userTurns = useMemo(() => {
    const out: Array<{ idx: number; id: string }> = [];
    for (const m of userMsgs) {
      const idx = order.get(m.id);
      if (idx !== undefined) out.push({ idx, id: m.id });
    }
    return out;
  }, [userMsgs, order]);

  // Latest values for the stable click handler (below), so dot props stay
  // referentially stable and memoization holds.
  const latest = useRef({ messages, order, scrollToMessage, onReveal });
  latest.current = { messages, order, scrollToMessage, onReveal };

  // The transcript pushes the topmost visible message id here (imperative,
  // off the React render path). Only an actual turn change touches the DOM.
  useEffect(() => {
    if (!activeRef) return;
    const update = (topId: string | null) => {
      if (lastTopIdRef.current === topId) return;
      lastTopIdRef.current = topId;
      let pivot: number | undefined = topId ? order.get(topId) : undefined;
      if (pivot == null) {
        // The transcript bottom spacer / live tail can be the pivot.
        pivot = Number.POSITIVE_INFINITY;
      }
      // Last user turn at/before the pivot (userTurns is ascending).
      let lo = 0;
      let hi = userTurns.length - 1;
      let pos = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (userTurns[mid]!.idx <= pivot) {
          pos = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      const active: string | null = pos >= 0 ? userTurns[pos]!.id : null;
      if (activeIdRef.current === active) return;
      const prevActive = activeIdRef.current;
      activeIdRef.current = active;
      const rail = railRef.current;
      if (!rail) return;
      if (prevActive) {
        const old = rail.querySelector<HTMLElement>(`[data-rail-id="${CSS.escape(prevActive)}"]`);
        if (old) {
          old.dataset.active = "false";
          old.removeAttribute("aria-current");
        }
      }
      if (active) {
        const el = rail.querySelector<HTMLElement>(`[data-rail-id="${CSS.escape(active)}"]`);
        if (el) {
          el.dataset.active = "true";
          el.setAttribute("aria-current", "true");
        }
      }
      if (railScrollRaf.current) cancelAnimationFrame(railScrollRaf.current);
      railScrollRaf.current = requestAnimationFrame(() => {
        railScrollRaf.current = 0;
        if (!active) return;
        const dot = rail.querySelector<HTMLElement>('[data-active="true"]');
        if (!dot) return;
        const railBox = rail.getBoundingClientRect();
        const dotBox = dot.getBoundingClientRect();
        if (dotBox.top < railBox.top) rail.scrollBy({ top: dotBox.top - railBox.top, behavior: "smooth" });
        else if (dotBox.bottom > railBox.bottom)
          rail.scrollBy({ top: dotBox.bottom - railBox.bottom, behavior: "smooth" });
      });
    };
    activeRef.current = update;
    return () => {
      if (activeRef.current === update) activeRef.current = null;
      if (railScrollRaf.current) cancelAnimationFrame(railScrollRaf.current);
    };
  }, [activeRef, order, userMsgs, userTurns]);
  useEffect(() => {
    lastTopIdRef.current = undefined;
  }, [messages]);

  const activeId = activeIdRef.current;

  useEffect(() => () => cancelJump.current(), []);

  const jumpTo = useCallback((id: string) => {
    cancelJump.current();
    // R9: the transcript may be windowed — ask it to mount the target first,
    // then scroll on the next frame (the reveal is a React state update).
    latest.current.onReveal?.(id);
    const raf = requestAnimationFrame(() => {
      const { messages: list, order: idxOf, scrollToMessage: scroll } = latest.current;
      const pane = railRef.current?.closest(".pane-surface") as HTMLElement | null;
      const viewport =
        pane?.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]') ?? null;
      const selector = `[data-message-id="${CSS.escape(id)}"]`;

      if (pane?.querySelector(selector)) {
        // Mounted: let the scroller own the landing — it also grows the end
        // spacer so even the last turn can reach the top.
        scroll(id, { align: "start", behavior: "smooth" });
      } else {
        // Still not mounted: land proportionally so the click still moves,
        // then converge below once the item mounts.
        const idx = idxOf.get(id);
        if (viewport && idx != null && list.length > 1) {
          const max = viewport.scrollHeight - viewport.clientHeight;
          if (max > 0) viewport.scrollTo({ top: (idx / (list.length - 1)) * max, behavior: "smooth" });
        }
      }

      // Converge onto the exact position: a far target's offset is only an
      // estimate until its row mounts and measures, so one jump can miss (the
      // "click once, wait, click again" bug). Starting immediately takes over
      // from the scroller's smooth animation and holds the target through the
      // window settling.
      if (!viewport) {
        cancelJump.current = () => cancelAnimationFrame(raf);
        return;
      }
      const el = pane?.querySelector<HTMLElement>(selector) ?? null;
      const cancelConverge = el ? convergeScroll(viewport, el, { align: "start" }) : null;
      cancelJump.current = () => {
        cancelAnimationFrame(raf);
        cancelConverge?.();
      };
    });
    cancelJump.current = () => cancelAnimationFrame(raf);
  }, []);

  return (
    // `inset-y-3` (not top-1/2/translate) gives this box a DEFINITE height —
    // the transcript area minus its margins — so `max-h-full` on the pill can
    // resolve against it. That keeps the whole rail inside the pane even when
    // the bottom activity strip squeezes the transcript short; a 70vh cap did
    // not, and let the top dots clip under the header.
    <div className="pointer-events-none absolute inset-y-3 right-3 hidden flex-col items-center justify-center md:flex">
      <div className="pointer-events-auto relative flex max-h-full min-h-0 flex-col items-center rounded-full border border-[var(--border-weak-base)] bg-[var(--background-base)]/95 px-2 py-3 shadow-md backdrop-blur">
        <div aria-hidden className="pointer-events-none absolute inset-y-3 left-1/2 w-px -translate-x-1/2 bg-[var(--border-weak-base)]" />
        <div
          ref={railRef}
          className="flex min-h-0 flex-col items-center gap-2 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {userMsgs.map((m, i) => (
            <RailDot
              key={m.id}
              id={m.id}
              index={i}
              total={userMsgs.length}
              active={m.id === activeId}
              text={(m as { text?: string }).text ?? ""}
              onJump={jumpTo}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Self-registration (spec §5.3)
// ---------------------------------------------------------------------------

autoRegister({
  conversation: (p) => <Conversation {...(p as unknown as ConversationProps)} />,
  "conversation.header": (p) => <Header {...(p as unknown as HeaderProps)} />,
  "conversation.empty": (p) => <EmptyHint {...(p as unknown as Record<string, never>)} />,
});
