# Usage limits — continue at reset, pause before the limit, snooze

One server-side feature (`server/limits.ts`, `server/limitsUsage.ts`,
`server/limitsError.ts`) replaces the old `claude-pause` plugin and works for
every provider whose usage is known (OpenCode Go, Claude) and for any provider
that reports a usage-limit error.

## What it does

- **Stopped by a limit:** a chat stopped by a provider usage limit shows a
  notice with the reset time (from the provider's usage data or the error /
  `Retry-After`; never guessed — an unknown reset asks the user to pick a time).
  Actions: **Continue at reset**, **Continue now**, **Snooze until reset**.
  A continuation runs once at the reset; if still limited it waits for the next
  known reset, at most 3 attempts, then says so (`exhausted`). Stop, a new
  message, settling or deleting the chat cancels it. It never continues a chat
  waiting for a permission or answer (`blocked`), and it offers/continues when
  the user switches to an account or model with room. It never switches
  accounts on its own.
- **Near retries are left to run:** a `session.retry.scheduled` that starts
  within 60 s is not interrupted, recorded or shown as a limit (and its snooze
  is untouched); if the turn then succeeds nothing is left behind. Only a retry
  due later than 60 s (or without an `at`) is taken over immediately. If the
  same limit keeps coming back on the same model with short retries, the 4th
  consecutive retry is taken over; the count resets on success, a model change
  and a new execution. A model switch since the step started means it was
  already handled, so no record/notice/interrupt is made; the same check is
  repeated right before interrupting.
- **Pause before the limit:** for marked chats (plus their subagents and linked
  brother agents), the proxy holds prompts and refuses retries while a known
  provider is past the 5-hour stop threshold or ahead of the weekly pace line.
  Includes override, switch model, resume, and takes over the old plugin's
  settings and paused list on first start.
- **Snooze any chat:** absolute local times (`1h`, `this evening`, `tomorrow
  morning`, own time, or until reset). A snoozed chat leaves the active list
  into a folded "Snoozed" group, keeps working, and comes back at the time or
  earlier when it asks something, fails, or receives a user message. Shared
  across browsers and survives restarts.
- **Agent tool:** always available to agents (below).

Timers and state live in the proxy, so they survive proxy and engine restarts
and work with no browser open.

## States

Per-chat continuation record (`continuations[sessionID]`):

| Status | Meaning |
| --- | --- |
| `limited` | Stopped by a limit, notice shown, no automatic continue armed. |
| `scheduled` | Will continue automatically once at `resetAt` (`scheduled: true`). |
| `continuing` | A continue prompt was sent; waiting for the result. |
| `exhausted` | Still limited after 3 resets; the notice stays until dismissed or a new message. |
| `blocked` | The reset was reached but the chat is waiting for a permission or answer. |

Other state: the pause **gate** (active/inactive with a per-provider reason and
clear-at time, derived from usage), **marked** chats, **paused** chats, and per
session **snoozed** timestamps. The UI also hides the aborted error row from our
own limit interrupt, so only the limit notice shows (a real abort, other failure
or user Stop still shows its row).

## Where state lives

- `<state>/opencode-webui/limits.json` (sandbox:
  `limits.sandbox-<port>.json`): settings, pause override, marked chats, paused
  chats, continuation records, legacy-migration flag, and the assistant message
  ids whose limit-interrupt error row is hidden. `<state>` is the XDG state dir
  (`XDG_STATE_HOME`, default the user's `.local/state`).
- `<state>/opencode-webui/session-flags.json` (sandbox variant): snoozed times
  through the shared per-session flags.
- `<state>/opencode-webui/limits-agent.json` (sandbox variant, mode `0600`): the
  loopback proxy URL + bearer token the engine plugin uses for the `limits` tool.
- Legacy migration reads `<config>/opencode/claude-pause.json` (override with
  `OPENCODE_CLAUDE_PAUSE_CONFIG`) and `<state>/opencode/claude-pause-paused.json`
  once.

## Settings and defaults

In Settings › Limits, or the agent tool's `settings` action:

| Setting | Default | Meaning |
| --- | --- | --- |
| `alwaysContinueAtReset` | `false` | arm "Continue at reset" automatically when a limit stop has a known reset |
| `pauseEnabled` | `true` | pause marked chats before the limit |
| `fiveHourStopAt` | `80` | stop at this percentage of the 5-hour window |
| `weeklyPace` | `true` | also gate when ahead of the weekly pace line |

## Agent tool

The managed engine plugin `opencode-webui-limits` (`server/limitsEnginePlugin.ts`)
registers one tool, `limits` (and a matching `/limits` slash command), over the
loopback bridge. Actions: `status`, `list`, `continue_at_reset`, `continue_now`,
`snooze`, `unsnooze`, `mark`, `unmark`, `override`, `switch`, `resume`,
`refresh_usage`, `help`. The session defaults to the current chat and accepts a
`ses` id or a title; no confirmation is required. `switch` resolves a model
against the engine's own model list: exact `provider/id`, exact id, then a
unique partial match on id or name; several matches return the list. The plugin's
pre-call hooks hold marked-chat prompts while paused, and its retry hook refuses
retries while paused without overwriting another plugin's retry decision unless
the chat is really paused.

## Beside the old `claude-pause` plugin

If the engine still reports an active plugin with id `claude-pause` (or a path
containing `claude-pause`), pause-before-the-limit stays **inactive** and says
so in the limits state/status, so a chat is never handled twice; remove the old
plugin to let this feature take over pausing. Limit-stop continue and snooze
still work. The old plugin's config and paused list are migrated once on first
start; the migration is marked done in `limits.json`.
