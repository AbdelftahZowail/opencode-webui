# Frontend reference — how the chat UI works

Moved out of `AGENTS.md` (it is reference detail, not law). Every claim here is
about the shipped frontend and its streaming model.

## Chat UI

- History comes from `GET /api/session/{id}/message` (desc, reversed).
- Live output comes from the SSE stream (`/api/event`). The store's
  `handleEvent` reducer builds a "live assistant message" from
  `session.text.*`, `session.reasoning.*`, `session.tool.*`,
  `session.step.*` and `session.execution.*` events, keyed by
  `assistantMessageID`. Tool input arrives as streaming JSON
  (`session.tool.input.delta`) until `input.ended` parses it.
- Permission requests arrive as `permission.asked` events and are answered
  via `POST /api/session/{id}/permission/{requestID}/reply` (`once` | `always`
  | `reject`). The reply **body key** moved upstream (`{reply}` → `{decision}`);
  `replyPermission` sends the current key first and falls back on a 400/422.
- **Pending requests** (`PendingRequestsPanel` + corner chip): permissions,
  questions and forms share ONE FIFO queue in the store. The focused
  session's head request REPLACES the composer slot (RunsPanel idiom, not a
  dialog) until answered; requests from other sessions pop the amber corner
  chip. Queues re-fetch on the poll cadence so a missed SSE event can never
  leave an agent blocked. Mid-task questions arrive as `form.created`
  events with `metadata.kind === "question"`; reply/reject route through
  the form endpoints (multi-select answers as arrays, singles as strings).
  Question options render their description as visible muted text under the
  label; when any option has one, options become stacked full-width rows.
- Forms arrive via the global listing (`/api/form` on the current engine;
  `/api/form/request` is the legacy path, tried on 404) and are answered with
  `POST /api/session/{id}/form/{formID}/reply`.
- **Sending while busy**: prompts are fire-and-forget; the events drive
  everything rendered. While the session is BUSY a send becomes a durable
  engine inbox entry rendered by `QueueStrip` — ⚡ steer (next LLM-call
  boundary, Enter) vs ⏳ queue (parked until turn end, Ctrl/Cmd+Enter).
  Rows can be flipped, deleted, or sent now.
- **Model pinning**: `resolveDefaultModel()` resolves a new session's model
  through the model-memory cascade: a user **pin** → **last used** → the
  engine's own default (`GET /api/model/default` — configured `model` when
  available, else newest supported) → the first enabled catalog model. New
  sessions are created WITH that model (`POST /session`); legacy unpinned
  sessions get pinned on first send (`ensureSessionModel`). A committed send
  records the model as last-used/recents, and the pickers expose the pin footer
  + a Recent section (`Pickers.tsx`, `src/lib/modelMemory.ts`); each model row
  shows the model name with the provider small and muted underneath. The
  pickers read the authoritative `GET /api/session/{id}` from the
  `sessionDetails` slice.
- **Esc** interrupts the active run site-wide in TWO steps
  (`requestInterrupt`): first press arms (yellow hint, self-reverts after
  2.5s), second press aborts. Esc yields to the focused composer and to
  open overlays.
- **Phone keyboard**: on a coarse-pointer device without a fine pointer, Enter
  inserts a newline (`enterkeyhint="enter"`) and the Send button submits; an
  attached physical keyboard (real `event.code`) restores Enter-to-send, and
  Ctrl/Cmd+Enter always sends/queues. Slash and `@` menus keep Enter for row
  selection.
- **Long pastes and sent messages**: pasted text at/over 8 lines or 800
  characters collapses to a `[Pasted ~N lines]` placeholder (unique `#N`
  suffix for subsequent blocks, chip preview of the first lines); pasting the
  same text again expands the existing block. Slash arguments and prompt
  payloads always expand every block. Long user messages in the transcript
  render collapsed with a preview and Show more/Show less, with the full text
  kept in the DOM and copy payload.
- **Composer uploads**: paste, drop and the paperclip accept any file. Engine
  images stay inline attachments; text files up to 50 KB become collapsed
  paste blocks named after the file; everything else uploads to
  `<webui state>/uploads/<session or "new">/` through the cookie-authenticated
  `POST /api/webui/uploads` (default 200 MB cap, `WEBUI_UPLOAD_MAX_BYTES`;
  0600 files, collision-safe sanitised names) and is mentioned by absolute
  path automatically with the same file/mention payload as `@file`. The chip
  above the input shows name, size, progress, error + Retry, remove (which
  also `DELETE`s the stored file) and the landed path; sending waits for
  running uploads and uploads stay staged until removed.
- **Composer drafts** (`src/lib/draftStore.ts`, persisted keys in
  `src/lib/drafts.ts`/`paste.ts`): unsent text, paste blocks, picked files,
  uploads and attachments live per session in memory, with localStorage only
  a copy. Send cleanup is owned by the draft store (in-flight edits and
  retypes survive; storage failures never lose typed text), shell/engine
  command success clears the typed buffer while failure keeps it, and closing
  or deleting a session releases its in-memory attachments. Shared
  catalogs (`src/lib/catalog.ts`: commands, skills, agents, models, MCP
  resources, references) are stale-while-revalidate: cached rows render at
  once, and a stale entry refetches when its menu opens (at most every 5 s), on
  window focus, or on the engine's catalog/config change events. The large
  skill catalog stays lazy until the slash menu or skills picker first needs
  it.
- **Split view** (`panes` in the store): the routed main surface plus up to
  3 pinned sessions, each a fully interactive Conversation+Composer.
  Exactly ONE pane is focused and owns the global single-session machinery;
  focusing a pane repoints `currentSessionID` without touching
  history/drafts. Open via `ctrl+\` (`SplitPicker`); layout persists in
  localStorage. Subagents are excluded from the agent picker and
  SplitPicker.
- **Session navigation**: session rows are native `/session/{id}` anchors
  (in-place `pushState` switches, `popstate` back/forward, modified clicks
  stay native). The New session route creates a session and replaces
  itself with the new session's canonical URL; new sessions inherit the
  open session's workspace (`startDraftSession`).
- **Sidebar**: the default layout is Sessions — Pinned (existing pins),
  Active (newest user activity first, stable while a run streams) and
  Settled (collapsed by default, 20 rows then Show more). Rows show title,
  folder, relative time, unread badge and run state; running subagents sit
  indented under their parent and finished ones expand from a count. Settle
  is available on hover, the context menu and the command palette, with a
  5s Undo toast. Explicit settle/keep flags are shared through
  `GET/POST /api/webui/session-flags` (pushed as `webui.sessionFlags`);
  settlement is derived client-side (`settledAt >= session.time.updated`,
  or idle for the auto-settle window unless kept), never while running,
  queued or waiting on a permission/question. Settings › Appearance switches
  back to the Workspaces layout and picks the 7/14/30-day or Never
  auto-settle window. New session keeps the current folder and has a menu
  for known folders or the directory picker. The footer shows Settings,
  Files and Shelf plus a More menu (Stats, Debug, Pair, version, extension
  pages, update dot). Header actions wrap so every button stays visible on
  narrow, collapsed and phone widths. Collapsed rail shows Active sessions.
  Subagent sessions (parentID set) are also managed inside their parent
  conversation (SubagentStrip).

- **Search**: `SearchPanel` shows every matching session progressively and
  20 message hits per session with Show more (+20). A while-open "This
  session" toggle searches only the focused session and reads its whole
  transcript. `lib/searchIndex.ts` invalidates a cached transcript when the
  session's `time.updated` changes and reports when older messages were not
  indexed past `MAX_MESSAGE_PAGES`.
- **Settings › Extensions**: a compact index (name, one-line description,
  origin, switch, chevron) opens a separate page per extension with back
  button, details, contract info and settings; paused and settings-less
  extensions keep a page. Esc on a page returns to the index first;
  `openSettings("extensions", id)` (or `extensions:<id>`) deep-links to a
  page.

## Live streaming (robustness model)

The service emits one assistant message per step and often no
`session.execution.*` events, so the store treats step events as the run
lifecycle and keeps an ordered live projection:

- **Proxy-side event recorder + stream combination rule** (`server/index.ts`,
  `src/store.ts`):
  - **What each source provides.** The proxy keeps one always-on engine
    subscription and a bounded per-session ring (last 400 events / 512 KB).
    The engine does not replay a fresh `/api/event` subscription, but its
    stored assistant message (`GET /api/session/{id}/message`) contains each
    streaming part's persisted content as an authoritative text prefix that
    grows during the run (a stored snapshot may be ahead of or behind the
    live/replayed event stream). Event `id`s are unique and delivered in
    stream order (replay may overlap live or start in the middle); event
    `created` timestamps are engine-clock diagnostics, never used to decide
    containment — the snapshot's position is its character prefix length from
    offset 0. What the engine actually exposes while a part runs (verified
    against the engine): a stored message contains the running **text**
    part's partial prefix, while streaming reasoning/tool-input text appears
    in the stored message only when its `*.ended` arrives; `*.started` /
    `*.ended` events are durable and carry `durable.seq`, but delta events
    are ephemeral with no offset/sequence, and
    `GET /api/experimental/session/{id}/log` only returns the head marker
    (`log.synced`, no backlog/follow stream on this build). `*.ended` carries
    the authoritative full text for text, reasoning and tool input. So a
    recorder that joined a part late cannot prove where captured deltas sit
    inside the stored prefix without content matching (forbidden).
  - **Exact offsets.** The recorder tracks each part's cumulative character
    length from its `*.started` event (text/reasoning keyed by assistant id +
    ordinal, tool input by assistant id + tool id) and annotates every delta
    with `streamOffset`: the delta's character offset in that part's full
    text stream, on both the live SSE fan-out and
    `GET /api/webui/replay?sessionID=X` (`fetchReplay`, on session adopt +
    SSE reconnect). Offsets stay exact after older ring entries are dropped,
    so a truncated replay still carries true positions. A recorder that
    attached mid-part (no `started` seen) omits `streamOffset`; when its
    upstream subscription drops it forgets every in-flight part's offset
    (missed deltas would make the old number wrong), so the next delta for
    that part is unanchored too. Only a fresh `*.started` re-establishes
    offset 0.
  - **Per-part lane rules** (never text-overlap guessing, which corrupted
    repeated characters like "hel"+"lo" or "1"+"1"):
    1. Skip a delta only when its event id was already applied, or when its
       offset interval `[streamOffset, streamOffset+len)` is fully inside the
       current known prefix and the bytes at that interval match — it is
       then known contained.
    2. A delta straddling the known prefix appends only the suffix after the
       prefix (exact bytes, no double). A contiguous delta at the prefix end
       appends immediately.
    3. A delta starting beyond the prefix end is a recognised **gap**: queue
       it as pending (never append across a hole, never treat it as duplicate
       text) and request a stored snapshot (one request in flight per
       session, fetch newest page only, backoff from 500 ms toward 5 s while
       nothing improves, not reset by new deltas). The next snapshot merges
       by prefix relation: a longer snapshot fills/extends the prefix, a
       shorter one is ignored, conflicting prefixes keep a completed snapshot
       else the longer prefix (never concatenate). Pending deltas are then
       drained by the same offset rules — contained skipped, straddling
       suffix appended, still-beyond left pending. This fills a truncated-ring
       or reconnect gap without freezing new contiguous text.
    4. Authoritative `*.ended` payloads replace the part text and freeze its
       lane; stray deltas cannot alter it.
    5. A delta **without** `streamOffset` (old proxy, proxy restart, or a
       recorder that joined mid-part) has no provable position and is never
       appended or content-matched. Its lane enters **safe mode**: the client
       ignores its deltas, keeps the existing exact prefix (never shrinks),
       shows stored snapshots refreshed about once a second and the
       authoritative `*.ended` full text. A recorder that joins late does not
       guess a base offset; the engine gives no exact anchor mid-part, so no
       offset is handed out until the next `*.started`.
  - Per-part provenance (applied ids + pending gaps + safe-mode flag) is
    persisted with the reload snapshot and survives `seenEventIDs` clears on
    session switch/commit, so live text stays an exact prefix and equals the
    final text across random splits, replay overlap, reload, session switch,
    two panes, reasoning/tool lanes, proxy restart/start mid-answer and old
    no-offset proxies. `bun run check:swap`
    tracks whether the engine's durable per-session log can replace the
    recorder. Browsers never open their own engine `/api/event` passthrough:
    every tab attaches to the recorder's single engine subscription (N tabs →
    1 engine subscriber), served with 15s comment heartbeats; when the
    recorder reconnects, attached clients are released so each reconnects
    and pulls replay (id-deduped) for the gap.
- **`store.queued`**: set optimistically on send and
  `session.inbox.enqueued`; cleared on the first live event. Covers the
  provider cold-start gap and messages queued behind an active run.
- **Ordered live parts**: each live assistant keeps text/reasoning parts by
  event ordinal and tools by call ID, in event order.
- **Frame-batched events**: SSE events are reduced in 16ms batches so a
  token burst produces one React update.
- **SSE watchdog** (`events.ts`): no bytes for 20s → reconnect; byte-age
  (`sseStale()`) feeds the scheduler's tier decision. Proxy sockets set
  `idleTimeout: 0` in `Bun.serve` — liveness is owned by heartbeats
  (~15s), the browser fuse, and `req.signal` aborts.
- **Fetch scheduler** (`src/lib/scheduler.ts`): the ONLY owner of recurring
  timers. One 1s loop picks a tier — LIVE ~2s, IDLE ~12s, HIDDEN ~60s —
  and runs registered pollers with jitter and in-flight guards.
  Components never own `setInterval`.
- **Connection state** (`ReconnectOverlay` + store): starts optimistic
  (`connected: true`, `serviceOK: true`), so a healthy page never flashes an
  overlay. SSE closes, errors and stalls are reported through `onClose`;
  `onOpen` restores the stream state and always refreshes sessions, queues
  and replay (events landing between a resume's replay read and the new
  stream opening are recovered even when the open is within 2s of resume).
  A connection that lived at least 5s reconnects immediately after a drop;
  one that opens-and-closes at once, or fails to open, backs off 1s → 2s →
  4s → 5s instead of hot-looping. Automatic nudges (health poller, resume)
  only end a backoff wait and never abort an in-progress attempt younger
  than 15s, so a slow proxy (~8s to answer `/api/event`) still connects. A
  failed health probe (`/api/webui/status`, verified against the engine with
  `/api/session/active`) or a failed reconnect attempt shows a thin fixed
  top strip (`role="status"`, `aria-live="polite"`, `Retry now`,
  `data-oc-reconnect-state="service" | "stream"`) that covers no control and
  does not shift layout. While down, the scheduler rechecks roughly every 5s
  (also immediately on `online`, visible tab and stream drop); a successful
  probe or stream open clears it without a page refresh. No periodic health
  traffic runs while healthy.
- **Failed sends**: the optimistic `msg_local_` turn is removed, the compact
  composer text, collapsed pastes and attachments stay staged, and
  `SendErrorStrip` reports the outcome; nothing is retried automatically.
  Only a 4xx engine answer or a failed session creation is a definite
  `Not sent — …`. Transport failures, 5xx (including 502/503/504/524) and a
  down health flag are unconfirmed: the strip says "Checking whether this
  message was delivered…" and rechecks transcript, inbox and active state
  every second for at least 10 s before deciding. Delivery matches only new
  transcript ids by content (prompt text, shell `type:"shell"` command, or
  exact slash command / expanded-command ambiguity); older same-text rows,
  another client's rows and inbox items are never matched by clock
  comparison. Undecidable cases say "Could not confirm whether this was sent.
  Check the conversation before sending again." A draft-created session is
  deleted only after two successful reads at least 5 s apart both show no
  messages, no inbox items and not active (never on a failed/partial read),
  and pending cleanups are rechecked on reconnect. While a prepared draft is
  unconfirmed it does not block other new sessions; a late confirmation only
  switches back if the user is still on that unchanged draft (otherwise just
  refreshes the list), and composer text edited in flight is never cleared.
- **Return / resume**: `visibilitychange` (visible), `pageshow` (persisted,
  bfcache) and `online` are deduplicated within 1s and refetch, in parallel,
  every mounted pane's messages, the session list, the queues and the replay.
  A still-open stream that received bytes in the last 16s is left alone (not
  torn down); a closed stream or one silent for 16s+ reconnects or wakes its
  backoff wait. No waiting for the poll cadence or the stall watchdog.
  Content already on screen stays while the update merges in one step; a
  scrolled-up reader keeps their position. Per-session request sequences
  discard older responses so a slow earlier load never overwrites a newer
  one.
- **Fresh open / reload loading**: until the current messages arrive the
  transcript area shows a loading state (including the composer, whose
  draft stays editable and persisted); a restored local live snapshot is
  never presented as current history. The loading gate stays up until the
  full history load reports `loaded` even if a live poll wrote newer rows
  meanwhile, and a restored live snapshot whose id is absent from the loaded
  history for an inactive session is retired. A failed load shows the error and a
  Retry button instead of old content. The newest message page publishes
  first (leaving the loading state as soon as it lands); older cursor pages
  merge in add-only, with the mounted transcript window shifted and its
  anchor preserved so a scrolled reader doesn't move. The scroll anchor is
  captured only while an older-page backfill is pending (plus scroll updates
  during that window) and the layout correction runs only for an actual
  prepend — steady-state renders and scrolling do no anchor layout reads.
  Concurrent polls update the newest rows without cancelling the older-page
  backfill. Derived `message.appended` events for the loaded history flush
  once per message in chronological order when the load settles (matching the
  old one-batch apply), so backfilled old rows are never re-emitted or
  duplicated.
- **Request coalescing**: simultaneous session-list/active-map, queue and
  replay reads share one in-flight request (later-event callers still get a
  fetch started after their event); full message loads and session-detail
  loads keep one in-flight promise per session, with event/mutation callers
  requesting a fresh load.
- **Poll fallback** (`store.pollOnce`): on the LIVE tier, WATCHED sessions'
  messages (mounted panes + focused session) are fetched and reconciled;
  background sessions rebuild on adopt (`loadMessages` + `fetchReplay`) so a
  tab never polls another tab's work; optimistic
  `msg_local_` copies are dropped once the real message exists; sessions
  whose fetches keep failing are retired so a deleted session can't 404
  forever.
- **`session.wait` long-poll** (`ensureSessionWait`): one loop per running
  session THIS tab shows (`isWatched`); 204 with a still-set running flag means
  the terminal event was missed (dead SSE) — clear the flag, settle history.
- **`settleLiveMessages` / `adoptPendingAssistant`**: on run end, reload
  history (retry once if not yet persisted); `step.started` re-keys the
  "pending" placeholder to the real assistant id.

## Rendering (live vs history)

- `Conversation` renders live assistants BELOW the entire persisted
  transcript; each live assistant is its OWN `MessageScrollerItem<MessageItem>`
  row with the same key (`assistant.id`) and component tree as its persisted
  message (a synthetic `AssistantMessage` built from the live parts via
  `liveToolPart`), so stream end reconciles the live row into history in place.
  Live entries whose id already exists in `messages` are dropped defensively.
- **Stable markdown**: `Markdown` keeps one module-level react-markdown
  component map; raw text, rendering-enabled and the registry version travel
  through context, so streaming deltas update in place instead of remounting
  fences/tables/previews. A fence still unclosed in the source is flagged;
  mermaid keeps its last good render (or plain source before the first) and
  never flips to an error while incomplete. A closed `~~~` preview iframe is
  not reloaded by text appended after its fence.
- **Reasoning disclosure**: reasoning groups are keyed by their first part's
  key (same live and finished); an open/closed override is remembered across
  re-renders and the live→history settle. Only an actual change of the
  `showReasoning` preference resets it (other preference changes do not).
- **Render cost**: transcript fingerprints cache a per-message fingerprint in a
  `WeakMap` keyed by the message object (the store replaces objects, never
  mutates them), with nested per-part/array canonical caches and exact tokens
  for very large strings, so a live delta around an unchanged multi-megabyte
  tool output does not reserialize it. `MessageItem` is memoized on that
  fingerprint plus its other props, so finished rows do not re-render while a
  live row streams. The mounted row window includes a newly persisted row in
  the same commit that retires its live entry.
- **Transcript scroll window**: `MessageScrollerItem` has no
  `content-visibility`; `Conversation` mounts a bounded window around the
  visible rows (one lead row each side, at most 32 rows and weight 1200, with a
  bounded 16-row tail lead) positioned by fixed-height spacers backed by a
  per-session/per-width height cache (`src/lib/rowHeights.ts`). Small
  transcripts (up to 80 rows and weight 5000) mount whole. Realized rows update
  the cache and compensate above-centre height changes; the window slides one
  row at a time, persists and live rows share one keyed `TranscriptRow` so a
  live answer reconciles into history in place, and programmatic scroll jumps /
  far rail or search reveals shift the window in the same turn. Older-page
  backfill shifts window indexes and preserves the reader anchor. Opened
  reasoning/tool disclosure stays open across row unmount/remount.
- **Scroll smoothness** (`scripts/uitest/scroll-smoothness.ts`,
  `scripts/uitest/stream-stability.ts`; 390x844, 4x CPU throttle, production
  build, uncapped, a=100 tool-heavy / b=400 mixed / c=400 short):
  | Fixture | 90 Hz figure before → after | p99 ms before → after | >33 ms frames before → after | jumps >2 px before → after | mounted rows / transcript elements before → after |
  | --- | --- | --- | --- | --- | --- |
  | a | 80.5 → 81.1 | 22.5 → 17.8 | 22 → 57 | 37 → 1* | 100 / 10538 → 16 / 1348 |
  | b | 62.6 → 82.4 | 39.4 → 17.9 | 263 → 21 | 246 → 0 | 40 / 1426 → 16 / 603 |
  | c | 59.1 → 81.1 | 40.3 → 18.7 | 240 → 15 | 283 → 0 | 40 / 921 → 16 / 370 |

  `*` one probe-sampled 202 px shift from asynchronous diagram sizing,
  compensated in `ResizeObserver` before paint. Light-probe runs (frame
  timestamps only) give 81.2 / 82.8 / 82.0 on the 90 Hz figure and p99
  17.7 / 17.8 / 18.1 ms, so probes are not the remaining cost. The headless
  rAF loop falls back to 60 Hz while idle between gestures (`rafprobe`: blank
  page p50 17.4 ms), capping the 90 Hz figure at 86.5 / 86.7 / 86.5 and making
  p99 <= 11.1 ms unreachable in this harness even with all moving-frame misses
  removed. The residual moving-frame cost is the synchronous mount of one row
  inside the fixed scroller commit (~8.7 ms at 4x, mostly `MessageItem` /
  markdown chrome), plus the first `MermaidBlock` render in a (~300 ms burst,
  outside the scroll code).
- **Ghost live GC**: a live assistant that never persisted and whose
  session is idle is retired after ~30s.
- Consecutive assistant messages render compact (header only on the first
  of a group); empty text parts are skipped.
- **`liveToolPart`** builds the exact `ToolPart`/`ToolState` shape so
  `ToolCard` never crashes on a missing state.
- **Staged-revert view**: with `session.revert.messageID` set, the
  transcript is cut at that message (`applyRevertView`); `/redo` steps
  forward or clears.

## Tool cards (v2 TUI style)

Tools render as ONE inline row (icon + label, muted when done, spinner
while running, red + expandable on failure). Rich results get a titled
block: `edit` shows per-file diffs via DiffView, `write` shows the file
with line numbers, `shell` shows command + output (collapsed past 10
lines), `subagent` links to the child session, `execute` lists its tool
calls. With tool details OFF, completed tools hide entirely (TUI parity).
Extension renderers win via `getToolRenderer`.

## Arrow keys & prompt history (v2 TUI bindings)

- Composer focused: ↑/↓ walk prompt history only from buffer start/end
  (`src/lib/promptHistory.ts`); ↓ at the end (or on empty input) opens the
  RunsPanel. Left/right always move the caret.
- Composer unfocused: ↑ parent session, ←/→ cycle subagent siblings (wrap),
  ↓ opens the RunsPanel.
- **RunsPanel** (`src/components/RunsPanel.tsx`): the bottom
  subagents/shells strip that REPLACES the composer while open
  (`store.runsPanelOpen`; not a modal). Tabs switch Subagents ↔ Shell,
  ↓/↑ move the selection, Enter opens, ↑ at the top or Esc closes and
  returns focus to the composer.
- **Subagent pages open read-only** (`store.subagentComposerOpen`): the
  composer is replaced by a sibling-chip strip; Enter reveals the composer,
  Backspace (empty buffer) returns to the parent.
- **Type-anywhere → composer** (`src/lib/composerHandoff.ts`): a printable
  key pressed on a non-editable surface focuses the composer and lands the
  character. Skipped while overlays are up and for ctrl/meta/alt combos.
- Modifier-free combos never fire while typing (`useHotkeys` skips
  editable targets). The tab title mirrors the open session with a `●`
  prefix while it runs.

## Debug logging

The frontend logs (`[boot] [sse] [evt] [run] [session] [send] [poll]`)
POST to the proxy's `/api/debug` sink, which appends to `$WEBUI_DEBUG_LOG`
(default `/tmp/webui-debug.log`). Server/proxy logs go to stdout when
`WEBUI_DEBUG=1`. Console mirror: set `localStorage.webui.debug = "1"` and
reload.
