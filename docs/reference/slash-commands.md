# Slash commands — TUI vs webui

Source of truth for the TUI list: every `slash` registration in the TUI
command registry (checked against the running TUI palette) and the parity
notes in `docs/plans/parity.md`. The webui composer keeps its own browser-native
actions and maps the rest to the equivalent surface.

| Command | TUI | webui | Status |
| --- | --- | --- | --- |
| `/cd` (`chdir`) | Change working directory (takes args) | Directory change action (takes args) | same |
| `/editor` | Open external editor | — | non-goal (recorded; stays as is) |
| `/skills` | Skills dialog | Skills menu; picking fills `/name ` | same behaviour, webui uses `/name ` text token |
| `/worktrees` | Manage workspaces | Opens the project/worktree picker | added |
| `/rename` | Rename session (takes args) | Renames session (takes args) | same |
| `/timeline` | Jump to message | Timeline dialog | same |
| `/find` | Find in session | Opens global session/message search | added |
| `/fork` | Fork session | Fork session and navigate | same |
| `/compact` | Compact session | Compact session (steer) | same |
| `/undo` | Undo previous message | Undo previous message; restores text + files | same |
| `/redo` | Redo | Redo | same |
| `/copy` | Copy last assistant message | Copies last assistant message | fixed (previously copied the transcript) |
| `/export` | Export session transcript | Downloads transcript | same |
| `/terminal` | New terminal | Opens shells/terminal panel | added (opens panel instead of a TUI tab) |
| `/sessions` (`resume`, `continue`) | Switch session | Session list | same |
| `/new` | New session | New session | same |
| `/clear` | Clear session | Alias of `/new` | same |
| `/open` (`projects`, `project`) | Open session or project | Opens the project/session picker | added |
| `/models` | Switch model | Model picker | same |
| `/agents` | Switch agent | Agent picker | same |
| `/usage` | View usage | Opens the stats page | added (mapped to stats) |
| `/mcps` | MCP servers | MCP servers popover | added |
| `/variants` (`thinking`, `effort`) | Switch model variant | Variant picker (alias `effort`); webui also has its own `/thinking` reasoning toggle | same, plus webui `/thinking` |
| `/connect` (`login`, `auth`) | Connect an integration | Connect dialog | same (+`auth` alias) |
| `/highlights` | Show release highlights | — | not ported (no release-highlights surface) |
| `/settings` | Open settings | Opens Settings | added |
| `/status` | View status | Opens status/debug info | added |
| `/update` | Update OpenCode | Opens Settings › About | added |
| `/pair` (`web`) | Pair device | Pairing dialog | added |
| `/restart` | Restart service | — | not ported (browser cannot restart the host service) |
| `/reload` | Reload configuration | `POST /api/location/reload` + catalog refresh | added |
| `/debug` | View debug info | Debug dialog | added |
| `/themes` | Switch theme | Theme picker | same |
| `/help` | Help | Help dialog | same |
| `/exit` (`quit`, `q`) | Exit the app | — | not ported (browser cannot exit the host app) |
| `/btw` | Ask a side question (one-shot answer from session context) | Dismissible answer card above the composer; never enters the transcript | added |
| `/diff` | Open diff viewer | Diff viewer | same |
| `/plugins` | Plugins dialog | Settings › Plugins | added |
| `/stats` | Usage statistics | Stats page | same |

Webui-only slash actions kept because they map to browser UI preferences:
`/timestamps` (`toggle-timestamps`), `/streaming` (`toggle-streaming`,
`stream`), `/thinking` (`toggle-thinking`), `/summarize` (alias of
`/compact`), `/move` (`workspace`), `/messages` (alias of `/timeline`), and
`/mo` (alias of `/models`).
