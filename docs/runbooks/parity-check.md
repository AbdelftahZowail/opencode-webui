# Parity check — webui vs TUI

A repeatable checklist for the behaviours where the webui and the real TUI
must agree: **session sync, compaction, indicators, timestamps, commands,
search**, plus the multi-machine "one webui" smoke. Run it after store,
transcript, composer, timeline, search, or session-list changes.

Everything runs against an **isolated testkit instance** (own engine, proxy,
ports and `XDG_*` dirs). Never point this at the live `:4097` proxy, the live
engine, or the real session database.

## Automated check

Prerequisites: `tmux`, the v2 engine binary (`opencode2`), and a browser if you
want the real-browser checks (without one they `SKIP` cleanly). The check needs
about 2.5 GB free RAM; run it alone under the heavy lock:

```sh
free -m | awk 'NR==2{print "avail_mb="$7}'   # must be >= 2500
flock -s /tmp/opencode/webui-heavy.lock timeout 900 bun run scripts/uitest/parity-check.ts
```

Expected: `9 pass · 0 fail · 0 skip` (or one `SKIP` with the browser reason).
Evidence is written to `/tmp/opencode/evidence/ext/parity/`:

- `01-shared-webui.png`, `01-shared-tui.txt` — the same session open in both clients
- `02-streaming-*`, `03-turn-done-*` — streaming indicators, completion, timestamps
- `03b-sync-*` — a prompt typed in the TUI showing up in the webui
- `04-compaction-*` — `/compact` summary rendered in both
- `05-timeline-*` — timeline time footers; TUI timeline filter
- `06-search-*` — webui content/compaction/title search and TUI session-list search
- `07-commands-*` — slash suggestions and command palettes in both
- `08-permission-*`, `09-permission-done-*` — pending permission indicator and resolution
- `known-gaps.json` — the gaps observed by this run (see below)

The script boots one shared session with the scripted mock model
(`scripts/testkit/mockModel.ts`). Its turns are consumed in order:
0 slow webui prompt, 1 TUI prompt, 2 compaction summary, 3 shell tool call,
4 final answer after permission. Insert or reorder prompts/tools in the test
and update the script turns together.

## What the script checks

| # | Behaviour | Webui assertion | TUI assertion |
| --- | --- | --- | --- |
| 1 | Shared session | session title + composer rendered | same session and mock model rendered |
| 2 | Streaming indicators | `working` badge, `Agent is working…`, `Working…` hint, then cleared | tab spinner/`esc interrupt`, then cleared |
| 3 | Turn result + timing | reply text; message clock when `/timestamps` is on; session `tok/s` | reply text; message footer `duration · tok/s` |
| 4 | Cross-client sync | TUI prompt and reply arrive without reload | prompt sent in TUI reaches both |
| 5 | Compaction | `/compact` shows "Conversation compacted" + summary | "Compaction" header + same summary |
| 6 | Timelines | rows for both prompts + relative time footer; no filter input (recorded gap) | rows + clock footer; search filters rows and shows "No results found" |
| 7 | Search | message-content hit, compaction-summary hit, title hit; click jumps to the session | session-list title search filters rows |
| 8 | Commands | `/comp` suggests "Compact session"; `Ctrl+P` palette opens | `/comp` suggests Compact session; `Ctrl+P` palette opens and filters |
| 9 | Permission indicator | "Permission required" block, command, tab `!` indicator; approving clears both | "△ Permission required" prompt; TUI updates after webui approval |

## Manual checklist (repeat for every parity pass)

Open one session in the webui and the TUI (separate windows/devices) and walk
each row. Check both directions where applicable.

### Session sync / multiple machines

- [ ] Same session visible on both clients; title, model, and transcript match.
- [ ] Prompt from webui appears in TUI and vice versa; streaming text updates live.
- [ ] Compaction, revert/fork, rename, and delete events reflect in the other client.
- [ ] Pending permission/question/form appears on both; resolving on one clears the other.
- [ ] When paired across machines, the same checks hold over the link; the shared read
      marker advances on both (`scripts/uitest/machines-check.ts` covers the link layer).
- [ ] Refresh/reconnect restores the transcript without duplicates or losing the live turn.

### Compaction

- [ ] `/compact` from webui and from TUI both produce a completed compaction entry.
- [ ] Webui shows "Conversation compacted" with summary + recent context + token counts;
      TUI shows "Compaction · N in · M out" with the same summary.
- [ ] Failed compaction shows the error in both; cancelled compaction is labelled cancelled.
- [ ] Webui global search finds text inside the compaction summary.
- [ ] Compaction queued/running shows a pending indicator; the conversation is not blanked.

### Indicators

- [ ] While a turn streams: webui shows the header `working` badge, composer working hint,
      and ActivityStrip; TUI shows the spinning tab title and `esc interrupt` hint.
- [ ] Indicators clear when the turn ends or is interrupted.
- [ ] Pending permission: webui shows the "Permission required" block and tab `!`; TUI shows
      "△ Permission required" with Allow once / Always allow / Reject.
- [ ] Pending question/form shows on both; answering on one clears the other.
- [ ] Queued/inbox messages show a waiting indicator; unread/completion pulse shows on the
      session tab; subagent runs show their strip/indicator.
- [ ] Error state is visible in both and clears on retry/new turn.

### Timestamps

- [ ] Webui `/timestamps` toggles message clock times on/off and persists across reload;
      default is off.
- [ ] TUI timeline shows clock-time footers; webui timeline shows relative-time footers
      (`just now`, `Nm ago` — the R4 behaviour, not a gap).
- [ ] TUI assistant messages show elapsed duration + `tok/s`; webui shows session `tok/s` in
      the usage bar (per-message duration is a known gap, below).
- [ ] Session activity/elapsed times and `ActivityStrip` ages advance while a turn runs and
      stop on completion.

### Commands

- [ ] Typing `/` opens suggestions in both; `/comp` filters to `/compact` in both.
- [ ] `/compact`, `/timeline`, `/rename`, `/fork`, `/undo`, `/redo`, `/copy`, `/export`
      do the same thing in both (or state the web equivalent for terminal-only actions).
- [ ] `Ctrl+P` opens the command palette in both; typing filters results; Enter runs the
      highlighted command. Compare the available actions (known gap, below).
- [ ] Slash commands that open UI dialogs leave the composer clean; arguments work (`/cd <dir>`,
      `/rename <title>`).

### Search

- [ ] Webui `Ctrl+F`/`⌘F` opens search; matches titles, workspaces, message content, and
      compaction summaries; clicking a content hit opens the session and scrolls/highlights
      the message.
- [ ] Webui search has no hits state and keeps partial results while indexing.
- [ ] TUI session list (`Ctrl+X` then `l`) searches session titles and filters live; `Ctrl+A`
      toggles all projects.
- [ ] TUI timeline (`/timeline`, then type) filters user messages; no-match shows
      "No results found".
- [ ] Esc closes each search surface without sending a prompt or interrupting the turn.

## Known gaps (reported, not fixed here)

These are webui gaps found by the checklist; `src/` is outside this task's file
ownership, so each is recorded with the exact place to change.

1. **Timeline has no search/filter in the webui.**
   `src/components/TimelineDialog.tsx:64` (rows rendered at `:237`) has arrow
   selection and Enter actions but no query input; the TUI timeline starts with
   a "Search timeline" field and filters rows live. Fix: add a controlled filter
   input in the timeline header/list, match on preview text, preserve the
   newest-first selection, and show a "No messages match" empty state. Keep the
   existing arrow/Enter action flow and `data-oc-timeline-row` anchors.
2. **`Ctrl+P` palette omits session actions in the webui.**
   `src/components/CommandPalette.tsx:111` lists New session, Session list,
   Open picker, pref toggles, Connect, Sessions, Theme, and extension commands.
   The TUI palette also lists Rename session, Jump to message, Fork session,
   Compact session, Undo previous message, Queue prompt, and Settings. The
   webui equivalents already exist as slash actions
   (`src/components/Composer.tsx:577`). Fix: add a Session actions group that
   reuses those handlers (or registry `palette` contributions) so the palette
   matches the TUI.
3. **Slash aliases for chrome surfaces are missing in the webui.**
   `src/components/Composer.tsx:577` has no `/open`, `/settings`, `/status`,
   `/mcps`, `/pair`, or `/debug`, while the TUI exposes them as slash commands.
   Every web surface exists in chrome (Open picker, Settings, Stats, MCP
   indicator, Pair dialog, Debug dialog), so this is discoverability parity:
   add thin aliases that invoke the existing `signalUI`/route actions, or note
   the difference in `docs/reference/frontend.md`.
4. **Per-message duration/tok/s is absent in the webui.**
   `src/components/MessageItem.tsx:887` renders model, optional clock, cost,
   tokens, and finish — not `time.completed - time.created` or per-turn `tok/s`.
   The TUI assistant footer shows e.g. `1.9s · 11.0 tok/s`. The webui usage bar
   (`src/components/ComposerUsageBar.tsx:92`) shows only session-level `tok/s`.
   Fix: compute the turn duration/speed in the assistant metadata row (or via
   `format.timestamp`-style service) so the header carries the same numbers.
5. **Webui search results have no keyboard navigation.**
   `src/components/SearchPanel.tsx:296` input handles only `onChange`; result
   rows are buttons reached by click/Tab. TUI dialogs (`DialogSelect`) support
   arrow keys and Enter. Fix: track an active row index, handle
   ArrowUp/ArrowDown/Enter in the input keydown, and keep the existing click
   and highlight behaviour.

Deliberate differences (not gaps): webui timeline uses relative times (R4);
webui has global message-content search and per-session activity/split view
that the TUI lacks; terminal-only commands (`/exit`, `/editor`) have no web
equivalent; the TUI session list searches titles server-side, while webui
search adds content and compaction-summary hits.
