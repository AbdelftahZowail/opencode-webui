---
name: webui
description: opencode-webui — the browser frontend for the OpenCode engine. Load when the user mentions the webui/web frontend, asks about webui extensions, wants to BUILD, ADD, CHANGE, DEBUG, or TEST a webui extension, or wants to report a webui bug (/report does it).
---

# OpenCode webui (opencode-webui)

The browser frontend for the OpenCode engine — same engine, same sessions as
the `opencode` TUI, with a Bun proxy in front so the browser never holds
service credentials. One port for UI + `/api/*`: http://localhost:4097
(`WEBUI_PROXY_PORT`).

On first boot the webui self-installs a global `opencode-webui` command and
four OpenCode plugins under `~/.config/opencode/plugins/`: a lifecycle plugin
(`opencode-webui/`) that starts it as soon as you use OpenCode — so an instance
is usually already running at that port — a shelf tools plugin
(`opencode-webui-shelf/`) exposing the `shelf_share`/`shelf_list`/`shelf_remove`
tools, a preview hint plugin (`opencode-webui-preview/`) that teaches the
model the `~~~` live-fence syntax, and a machines plugin
(`opencode-webui-machines/`) for moving work and shared notes between paired machines (silent
until a machine is paired). Check before starting another (a second run reports "already running" and
exits 0). Manage it with `opencode-webui update|status|stop|restart|uninstall`;
`WEBUI_NO_SETUP=1` skips setup for a one-off run.

Serve/security settings (host, port, auth, allowed hosts, trust proxy, autostart)
persist in `~/.config/opencode/webui/config.json` — environment variables
override the file — and are edited with `opencode-webui config get|set|unset` or
in **Settings › Access**; changes apply after a restart. Authentication is
optional (`auth: none`) for private networks/proxies, but reachable-without-a-
password changes need explicit confirmation.

- **Repo**: https://github.com/AbdelftahZowail/opencode-webui
- **This skill's version**: 3.6.0 (matches the `v3.6.0` git tag —
  the file links below are pinned to it, so they always describe the code
  this skill was generated with)
- **A running instance exposes its version** at `GET /api/webui/config` →
  `{ version, reportRepo }`, and on the page as `window.__opencodeUI.version`.

## Source catalog (fetch, don't read local checkouts)

Everything needed to author extensions is below; when a table isn't enough,
fetch the exact file at the pinned tag instead of reading a local clone:

| File | Purpose |
| --- | --- |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/webui-extensions/README.md | Full authoring guide — the source of truth for strata/kinds/hooks/anchors |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/extensions/registry.tsx | The extension registry — exact register() shapes per kind |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/extensions/context.ts | Activation context — the `activate(ctx)` entry, disposal, and the full `ctx` surface |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/extensions/slots.tsx | Slot ids (placement contract) + the Slot renderer |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/extensions/manifest.ts | Manifest contract — settings schema + requires parsing/checks |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/extensions/hooks.ts | Shared fireHooks runner — how open hook events fire |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/lib/domKit.ts | DOM-stratum kit (foreign/watch/styles) + the data-oc-* anchor table |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/lib/storeFacade.ts | Curated store surface extensions get as `store` (raw module = `advanced.store`) |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/lib/eventBus.ts | Event bus — raw engine events + derived lifecycle, frame-batched |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/lib/extSettings.ts | Per-extension declared settings — schema, resolve, persist, subscribe |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/lib/extBus.ts | Extension-to-extension peer bus (publish/subscribe) |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/server/ext/types.ts | Proxy-stratum types — server.ts routes/middleware/onEvent/pollers shapes |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/docs/reference/extension-system-spec.md | The v2 decision record — strata, precedence, deletions, acceptance checks |
| https://raw.githubusercontent.com/AbdelftahZowail/opencode-webui/v3.6.0/src/store.ts | The raw store module (reachable as `advanced.store`; prefer the facade) |

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `WEBUI_PASSWORD` | generated on first boot, printed once | Shared login passphrase. |
| `WEBUI_HOST` | `127.0.0.1` | Bind address — a wildcard is refused without a password. |
| `WEBUI_PROXY_PORT` | `4097` | Port for the UI and `/api/*`. |
| `WEBUI_NO_SETUP` | unset | `1` — skip first-run setup (global command + engine plugins) for this run. |
| `WEBUI_NO_PLUGIN` | unset | `1` — install the global command but not the OpenCode engine plugins (lifecycle + shelf tools + preview hint + machine tools). |
| `WEBUI_EXTENSION_DIR` | the global + project dirs | Replace both with ONE directory (the sandbox does this to keep WIP isolated). |
| `WEBUI_ENGINE_URL` | `service.json` discovery | Aim the proxy at a chosen engine — skips `Service.ensure()`, so a stale pid can never spawn a rogue serve. Explicit env wins. |
| `WEBUI_ENGINE_PASSWORD` | `service.json` password | Engine password for the override above (no file fallback when the URL is overridden — a chosen engine has its own credential). |
| `WEBUI_SANDBOX_NOVITE` | unset | `1` — sandbox boots the proxy only, no Vite (`--no-vite` flag does the same). |
| `WEBUI_CRASH_LOG` | `$XDG_STATE_HOME/opencode-webui/proxy-crash.log` | File fatal proxy errors (`uncaughtException`/`unhandledRejection`) are appended to; the last entry prints on next boot. |
| `WEBUI_DEBUG` | unset | `1` — server/proxy debug logs to stdout. |
| `WEBUI_DEBUG_LOG` | `/tmp/webui-debug.log` | File the frontend log sink (`POST /api/debug`) appends to. |

### Parallel sandboxes (one per extension under test)

Yes — run as many sandboxes at once as you need. `bun run sandbox` stacks
with no flags: the first instance takes the fixed defaults (`:4099`/`:5175`
+ shared scratch dir); every further instance detects the busy ports and
auto-isolates onto free ports + a fresh mkdtemp extension dir, printing what
it picked. Explicit env (`WEBUI_PROXY_PORT` / `WEBUI_VITE_PORT` /
`WEBUI_EXTENSION_DIR`) always wins per knob. The engine stays shared
(same sessions everywhere, by design) — only ports + extension dirs are
isolated. Rules: one sandbox per extension, never two writers to one ext
dir, never reuse a port.

## What you can do for the user

- **File a webui bug** — the composer ships a built-in `/report` command that
  bundles diagnostics (build version, user agent, enabled extension ids, error
  ring) into a prefilled GitHub issue for AbdelftahZowail/opencode-webui (see
  Reporting bugs below).
- **Explain the extension system** from the tables below — they are extracted
  verbatim from the authoring guide (`webui-extensions/README.md`), which is the
  source of truth.
- **Author an extension folder** for the user — one folder, no build step, no
  restart. Pick the stratum that matches the job (React tree → browser,
  portals/canvas/post-render → dom.ts, headless/always-on → server.ts,
  model tools → engine/).

## The model in one minute

One extension = **one folder**: `manifest.json` (id, version, description,
`disabled`?, `settings`?, `requires`?) + `index.tsx` (browser stratum) +
`dom.ts` (DOM stratum) + `server.ts` (proxy stratum) + `engine/` (opencode
plugin payload).
Presence = installed; `disabled: true` = paused; delete the folder =
uninstalled. Precedence, highest wins: `~/.config/opencode/webui-extensions/`
(user) → `<project>/.opencode/webui-extensions/` (project) → shipped
`webui-extensions/` (ours). Dropping a folder in the extension dir is an
act of trust — extension code is not sandboxed.

### Add / pause / remove

| Action | How |
| --- | --- |
| Add | Create `webui-extensions/<name>/` with `manifest.json` + `index.tsx` calling `register({ kind, ... })`. Loads without rebuild/refresh/restart (manifest SSE push, same-id swap). |
| Pause | Set `"disabled": true` in its `manifest.json` — gone on the next manifest push. |
| Remove | Delete/move the folder — the id vanishes from the manifest. |
| Shadow | Same id at higher precedence wins; core updates still flow everywhere else. |

Authoring rules (kinds, hook events) are identical in every source — the
tables below apply to each. Full hot-reload guarantees and the timestamp
worked example are in the authoring guide.

### Minimal extension (wrap — the default path for edits)

```tsx
// ~/.config/opencode/webui-extensions/my-time/{manifest.json,index.tsx}
import { register } from "opencode-webui/extensions"; // shipped dirs import from src; external dirs use the extension API surface

register({
  kind: "wrap",
  id: "my-time",
  target: "Timestamp",
  render: (props, next) => <span className="tabular-nums">{next()}</span>,
});
```

### Activation context (browser stratum)

Prefer `export function activate(ctx)` over module-scope `register()` — the
context owns lifecycle + disposal. On it: `ctx.register(entry)` (the five
kinds); `ctx.poll({ name, minInterval, run })` and `ctx.after(ms, fn)` (the
shared tier-aware scheduler, auto-stopped); `ctx.on(name, fn)` (event bus —
a raw engine type or a derived name: `run.started`, `run.ended`,
`tool.called`, `tool.completed`, `message.appended`; `"*"` = all);
`ctx.subscribe(selector, fn)` (derived store read); `ctx.store` (curated
store facade — selectors + actions); `ctx.settings` (declared settings);
`ctx.collections` / `ctx.bus` (peer composition); `ctx.onDispose(fn)` or
returning a teardown. Everything a context creates is disposed on hot-swap,
`disabled`, and delete. Module-scope `register()` still works but is being
deprecated.

Manifest `settings` declares options core renders in Settings › Extensions;
`requires` (`api`/`targets`/`slots`/`services`) is checked on every
sync and an unmet reference is a visible warning, not a silent blank spot.

## Five kinds, one job each (the contract)

| Kind | Job | Staleness |
| --- | --- | --- |
| `wrap` | Flow-through tweak of any registered target: `render(props, next)` — transform output, and/or call `next(overrides)` to merge changed/extra props into the rest of the chain, delegating to live core by default | **Stale-proof by construction.** Core updates always render *through* it. The default path for edits. |
| `replace` | Take ownership of one registered target: `render(props, core)` wins outright at its priority; return `null` to fall through to the next candidate / core | **Frozen snapshot.** You opt out of core updates for that target — the marked escape hatch. Still receives `core` so you *can* compose. |
| `contribute` | Add an item to a named collection (`collection` + `item`, `order` sorts, lower first) | Data, not code — core owns the list, you own your row. |
| `hook` | Interception at instrumented boundaries: `{ event, handler(ctx, next) }` — `event` is an open string | New seams are new event names, never a registry change. |
| `service` | Provide named logic: `{ service, value, precedence }` — consume via `getService(id)`; highest precedence wins | **Value overrides.** Core consults services for pluggable values (e.g. the timestamp formatter), so tiny logic tweaks never touch markup. |

Contribute collections (registry-owned lists — data, not new kinds):
`palette`, `slash` (UI-only; engine commands win name clashes),
`pages` (routed at `/ext/{id}`), `settings`,
`markdown.codeBlock` (fenced-code renderers keyed by info-string — `markdown.registerCodeBlockRenderer` on the bridge; see the authoring guide),
`contextMenu.message` / `contextMenu.session` / `contextMenu.file`, and
`slot:<id>` (named placement points — `conversation.header.actions`,
`conversation.empty`, `composer.above`, `composer.actions`,
`sidebar.header.actions`).

A `contextMenu.*` item's `run(ctx)` receives `{ sessionID?, messageID?, file? }`:
`file` is the path and is populated only for `contextMenu.file` (consumed by
the FileExplorer's file rows on right-click); `messageID` only for
`contextMenu.message`; `sessionID` for the session and file menus.

### Hook catalog

| Event | `ctx` shape | When |
| --- | --- | --- |
| `api.pre` | `{ name, args }` — MUTATE `ctx.args` (unknown[] spread into the endpoint) | Before every api client call; `await`ed so mutations apply |
| `api.post` | `{ name, args, result }` — observe | After every successful api call |
| `api.error` | `{ name, args, error }` — observe; the original error is rethrown | After every failed api call |
| `store.dispatch` | `{ patch, state }` — observe | Store middleware, every action (sync site — `void fireHooks`) |
| `session.prompt` | `{ text, sessionID }` — mutate `ctx.text` to transform; `await`ed | Composer submit before `POST /api/session/{id}/prompt` |
| `session.adopted` | `{ sessionID }` | Session becomes the focused session |
| `pane.focused` | `{ paneID, sessionID }` | Split-view focus moves to a pane |
| `extension.loaded` | `{ id, url }` | A browser extension bundle finished loading |
| `message.render` | `{ message, sessionID? }` — mutate `ctx.message` (shallow clone) before render | `MessageItem` before the message renderer |

Browser hooks affect only their own browser — transforms affecting *all*
clients go in proxy `server.ts` middleware. Proxy mounts (`server/ext/`):
`routes` at `/api/webui/ext/<id>/…`, `middleware` over `/api/*`,
`onEvent` tap (works with all tabs closed), `pollers`, per-extension KV.

## DOM anchors (the free layer)

`dom.ts` + the kit (`foreign`/`watch`/`styles`, mount/dispose) covers
what the React tree cannot: mid-component DOM, portals, canvas/xterm,
iframes. Stable anchors below are contract — renaming one is a version bump
+ migration note. DOM is the marked last resort ("outside the contract; you
own the fragility").

| Anchor | Site |
| --- | --- |
| `data-oc-transcript` | MessageScroller content |
| `data-oc-message` + `data-oc-message-id` + `data-oc-message-type` | MessageItem root per type branch |
| `data-oc-composer` + `data-oc-composer-input` + `data-oc-composer-send` + `data-oc-composer-usage` | Composer card, textarea, send button, session usage bar |
| `data-oc-composer-attach` + `data-oc-composer-attach-input` + `data-oc-composer-attachments` | Composer paperclip button + hidden file input, staged attachment strip |
| `data-oc-composer-pastes` + `data-oc-composer-paste` + `data-oc-composer-paste-preview` | Collapsed paste chips strip, one chip per paste block, its preview snippet |
| `data-oc-composer-picked` + `data-oc-composer-picked-item` | Staged picked-file mention chips and one item each |
| `data-oc-mention-group` (`= kind`) + `data-oc-mention-kind` (`= kind`) | Composer `@` mention menu groups (Machines / Chats / Models / Files / Agents / Skills / MCP resources / References) and one row each |
| `data-oc-chat-mention` (`= chat id`) | A clickable `@chat` mention in a user message; activates that chat |
| `data-oc-selection-menu` + `data-oc-selection-action` (`= reply \| ask-aside \| copy`) | Message text-selection bar and its action buttons |
| `data-oc-composer-uploads` + `data-oc-composer-upload` + `data-oc-upload-name` + `data-oc-upload-retry` + `data-oc-upload-remove` + `data-oc-upload-progress` + `data-oc-upload-percent` + `data-oc-upload-error` + `data-oc-upload-path` | Staged upload chips container, one per upload (`data-status="uploading\|done\|error"`), its name, retry/remove controls, progress bar/percent, error text, landed path |
| `data-oc-composer-skills` + `data-oc-composer-skill` + `data-oc-slash-text` | Slash skill menu, one per skill (`data-oc-composer-skill` = skill id), the `[text]` argument marker on slash rows |
| `data-oc-btw-card` + `data-oc-btw-copy` + `data-oc-btw-close` + `data-oc-btw-input` + `data-oc-btw-ask` + `data-oc-btw-error` + `data-oc-btw-answer` | `/btw` side-question card, copy/dismiss buttons, inline ask form/input/submit, error text, markdown answer |
| `data-oc-collapsible-message` (+ `data-expanded`) + `data-oc-message-full-text` + `data-oc-message-preview` + `data-oc-message-collapse-toggle` | Collapsed long user message root (expanded state), the single full-text node (also carries the preview marker while CSS-clamped — never a duplicate copy), Show more/less toggle |
| `data-oc-tool-card` + `data-oc-tool-name` | ToolCard root + tool call name |
| `data-oc-session-header` | Conversation header bar |
| `data-oc-sidebar` | Sidebar root |
| `data-oc-session-unseen` | The unread marker on one session row — the `new` pill in the full sidebar, the dot on the collapsed-rail avatar. At most one per row, and only in the layout that is actually rendered |
| `data-oc-queue-strip` | QueueStrip (steer/queue rows) |
| `data-oc-subagent-strip` | SubagentStrip |
| `data-oc-runs-panel` | RunsPanel |
| `data-oc-stash-panel` | StashPanel (prompt stash — replaces the composer) |
| `data-oc-diff-viewer` + `data-oc-diff-source` + `data-oc-diff-file` + `data-oc-diff-open` | The turn-scoped DiffViewer root, its source switcher buttons, its file-tree rows, and the FileExplorer "Review" trigger |
| `data-oc-worktree-panel` + `data-oc-worktree-row` + `data-oc-worktree-confirm` | WorktreePanel root, one per worktree, the inline remove confirm |
| `data-oc-workspace-worktrees` | The WorkspacePicker dropdown section that hosts `worktree.panel` |
| `data-oc-machine-badge` (`= machineID`) + `data-oc-machine-name` + `data-oc-machine-offline` / `data-oc-machines-section` + `data-oc-machine-self` + `data-oc-machine-self-name` + `data-oc-machine-self-id` + `data-oc-machine-self-save` + `data-oc-machine-list` + `data-oc-machines-empty` + `data-oc-machine-row` (`= id`) + `data-oc-machine-load` (`= id`) + `data-oc-machine-status` + `data-oc-machine-online` + `data-oc-machine-via` + `data-oc-machine-encrypted` + `data-oc-machine-lastseen` + `data-oc-machine-unpair` + `data-oc-machine-unpair-confirm` + `data-oc-machine-unpair-cancel` + `data-oc-machine-unpair-notice` + `data-oc-machine-add` + `data-oc-create-invite` + `data-oc-invite` + `data-oc-invite-qr` + `data-oc-invite-text` + `data-oc-invite-expiry` + `data-oc-copy-invite` + `data-oc-invite-input` + `data-oc-join-machine` + `data-oc-join-error` + `data-oc-join-success` + `data-oc-machine-note` (`= id`) + `data-oc-machine-note-locked` (`= id`) + `data-oc-machine-note-stale` (`= id`) + `data-oc-machine-note-guidance-list` + `data-oc-machine-note-guidance` (`= path`) + `data-oc-machine-note-guidance-stale` + `data-oc-machine-note-body` + `data-oc-machine-note-empty` + `data-oc-machine-note-write` (`= id`) + `data-oc-machine-note-take-agents-md` + `data-oc-machine-note-edit` (`= id`) + `data-oc-machine-note-version` + `data-oc-machine-note-editor` (`= id`) + `data-oc-machine-note-markdown` + `data-oc-machine-note-save` (`= id`) + `data-oc-machine-note-cancel` + `data-oc-machine-note-saved` + `data-oc-machine-note-conflict` + `data-oc-machine-note-facts` + `data-oc-machine-note-history` + `data-oc-machine-note-history-row` (`= version`) + `data-oc-machine-note-restore` (`= version`) | Machine badge label/name/offline marker, and Settings › Machines section, self identity, paired list, invite and join controls, and the per-machine note reading/editor block (facts, fixed guidance, folded history/restore) |
| `data-oc-machine-filter` + `data-oc-machine-filter-select` + `data-oc-machine-filter-option` (`= id`) + `data-oc-session-machine` (`= id`) + `data-oc-session-offline` + `data-oc-new-session-menu` + `data-oc-new-session-workspace-trigger` + `data-oc-new-session-folder-label` (`= path`) + `data-oc-new-session-folder-name` + `data-oc-new-session-machine-name` + `data-oc-workspace-machine` (`= id`) | Sidebar machine filter and options, per-session machine/offline markers, new-session split button (folder/machine label + picker trigger), workspace machine marker |
| `data-oc-machine-offline` + `data-oc-machine-offline-line` + `data-oc-composer-input[disabled]` + `data-oc-composer-send[disabled]` | Offline-session composer container/line and disabled input/send controls |
| `data-oc-move-menu` + `data-oc-move-to` (`= target machine id`) + `data-oc-move-dialog` + `data-oc-move-target` + `data-oc-move-continue` + `data-oc-move-instruction` + `data-oc-move-start` + `data-oc-move-error` + `data-oc-move-notices` + `data-oc-move-card` + `data-oc-move-progress` (`= moveID`) + `data-oc-move-step` + `data-oc-move-phase` + `data-oc-move-cancel` (`= moveID`) + `data-oc-move-summary` + `data-oc-move-show-list` + `data-oc-move-collapse` + `data-oc-move-dismiss-all` + `data-oc-move-outcome` (`= moveID`) + `data-oc-move-outcome-step` + `data-oc-move-outcome-title` + `data-oc-move-outcome-error` + `data-oc-move-details` + `data-oc-move-try-again` (`= moveID`) + `data-oc-move-outcome-stayed` + `data-oc-move-outcome-older-copy` + `data-oc-move-older-copy` (`= older copy session id`) + `data-oc-move-agent-notice` (`= moveID`) + `data-oc-move-notice-dismiss` (`= moveID`) + `data-oc-move-notice-open` (`= moveID`) + `data-oc-move-phone-line` + `data-oc-move-sheet` + `data-oc-move-live` + `data-oc-moved-banner` + `data-oc-moved-from-banner` + `data-oc-moved-warning` + `data-oc-move-open-there` + `data-oc-move-take-back` | Session move menu/dialog, move progress and result card/phone sheet, moved-away/from banner and its open/take-back controls |
| `data-oc-plugins-section` + `data-oc-plugin` | Settings › Plugins section; `data-oc-plugin` is one per plugin (keyed by source) |
| `data-oc-permission-rules-editor` + `data-oc-permission-rule-row` + `data-oc-permission-rule-effect` | PermissionRulesEditor root, one per rule row, one per effect button |
| `data-oc-mcp-server` + `data-oc-mcp-add` | McpIndicator: one per server row, and the add-server form |
| `data-oc-slot` | Slot wrapper (`slot:<id>` — one per known slot id) |
| `data-oc-code-block` / `data-oc-mermaid` / `data-oc-latex` / `data-oc-block-fallback` | Markdown code/mermaid/latex renderers and their plain fallback (R1/R2/R14 — an extension-rendered fence owns its own markup) |
| `data-oc-stats` / `data-oc-stats-calendar` / `data-oc-stats-day` | StatsPanel root, calendar grid, one per day cell (R6) |
| `data-oc-timeline` / `data-oc-timeline-row` / `data-oc-timeline-action` | TimelineDialog root, one per user-message row, per action (R4) |
| `data-oc-session-tabs` / `data-oc-tab` / `data-oc-tab-id` / `data-oc-tab-status` / `data-oc-tab-indicator` | Tab rail root, one per tab, per-tab status/indicator (R3) |
| `data-oc-session-pins` / `data-oc-pin` / `data-oc-pin-slot` / `data-oc-pin-id` | Pins rail root, one per pinned session, its quick-slot number (R3) |
| `data-oc-reasoning-group` / `data-oc-explore-group` / `data-oc-turn-tokens` / `data-oc-turn-tokens-panel` / `data-oc-jump-latest` / `data-oc-revert-detail` | Transcript grouping, per-turn token chip, the token-details panel, jump-to-latest, revert detail (R9) |
| `data-oc-update-notice` / `data-oc-update-state` / `data-oc-update-security` / `data-oc-update-whats-new` / `data-oc-update-details` | The `update.notice` card, its state, the security-update marker, the release-notes disclosure, the Details → Settings › About affordance |
| `data-oc-announcement` / `data-oc-announcement-level` / `data-oc-announcement-dismiss` / `data-oc-announcement-details` | A hub announcement on the notice surface, its level (`info`/`warning`/`security`), its dismiss control, the Details → Settings › About affordance |
| `data-oc-about` + `data-oc-about-version` + `data-oc-about-updates` + `data-oc-about-whats-new` + `data-oc-about-announcements` + `data-oc-about-usage` / `data-oc-about-release` (+ `data-oc-about-release-name`) / `data-oc-about-announcement` (+ `data-oc-about-announcement-level`) | Settings › About: the page, its version block, updates block, What's New disclosure, announcements block, and usage-data block; then one per release-note row (name exposed) and one per announcement row (level exposed) |
| `data-oc-telemetry-section` + `data-oc-telemetry-toggle` | The Settings › About "Usage data" block — the relocated anonymous-usage opt-out |
| `data-oc-tool-patch` / `data-oc-tool-question` / `data-oc-question-row` / `data-oc-tool-skill` / `data-oc-tool-diagnostics` / `data-oc-tool-denied` / `data-oc-tool-badge` | Tool-card patch/question/skill bodies, diagnostics, denied marker, badge (R10) |
| `data-oc-diff-image` / `data-oc-diff-base` / `data-oc-diff-help` / `data-oc-diff-wrap` | Diff viewer image pane, base picker, shortcut help, wrap toggle (R7/R12) |
| `data-oc-attention-section` / `data-oc-shell-section` / `data-oc-appearance-section` / `data-oc-appearance-session-tabs` | Settings › Notifications / Shell / Appearance sections; the Appearance tabs-vs-pins toggle (R5/R12) |
| `data-oc-permission-reject` | Permission reject dialog (R8) |
| `data-oc-form-review` | Form Review tab (R13) |
| `data-oc-session-list-dialog` / `data-oc-session-list-row` | R11a session-list dialog (mounted by `SessionListHost`; now the chat finder body) |
| `data-oc-chat-finder` / `data-oc-chat-finder-scope` / `data-oc-chat-scope` / `data-oc-chatfinder-start-folder` / `data-oc-chat-quick-slot` / `data-oc-chat-state` | The one chat finder (scope row, folder-start offer, quick slot, row state dot; mounted by `SessionListHost` / `SplitPicker`) |
| `data-oc-folder-picker` / `data-oc-finder-search` / `data-oc-finder-body` / `data-oc-finder-row` / `data-oc-finder-mark` + `data-oc-folder-machines` / `data-oc-folder-machine` (`= id`) / `data-oc-folder-browse` / `data-oc-folder-path` / `data-oc-folder-recent` / `data-oc-folder-project` / `data-oc-folder-worktree` / `data-oc-folder-worktree-more` / `data-oc-folder-disk` / `data-oc-folder-other-machine` / `data-oc-folder-browse-here` / `data-oc-folder-breadcrumb` / `data-oc-folder-crumb` / `data-oc-folder-child` / `data-oc-folder-start` / `data-oc-folder-hidden-toggle` / `data-oc-folder-back` / `data-oc-folder-up` | Wave 6 one folder picker (mounted by `FolderPickerHost`): dialog root, search/body/rows/highlights, machine tabs, fixed Browse button, path/recent/project/worktree/disk/other-machine rows, per-row browse button, breadcrumb + parts, browse child rows, fixed start button, hidden switch, back/up controls |
| `data-oc-permission-fullscreen` / `data-oc-permission-fullscreen-toggle` / `data-oc-permission-settings` | R12 full-screen permission prompt, its per-request toggle, and the Settings › Security toggle |

## Sandbox (iterate without touching the user's webui)

A second, private instance for authoring/testing extensions — no repo
needed. Start it the same way the package runs, plus `sandbox`:
`bunx opencode-webui sandbox` (or `./opencode-webui-<target> sandbox`).
It binds `127.0.0.1:4099` — loopback-only, NO password (a non-loopback
sandbox is refused) — and loads extensions from an ISOLATED scratch dir
(`~/.local/state/opencode-webui/sandbox-extensions/<name>/`), so WIP
is invisible to the user's main instance. Same engine, same sessions as the
main instance. Workflow: write the extension folder in the scratch dir →
watch it load in the sandbox via the manifest push (sub-second) → fix until
right → then copy the folder into `~/.config/opencode/webui-extensions/<name>/`
to ship it to the user (or `<project>/.opencode/webui-extensions/<name>/`
for one project). Do not write user extensions directly into the real dirs
while iterating — that exposes WIP to the user's browser immediately.

## Reporting bugs

`/report` in the composer files a prefilled GitHub issue against
AbdelftahZowail/opencode-webui with a diagnostics bundle (build version, user
agent, enabled extension ids, window error ring). `--agent` hands the same
bundle to the session agent instead: when the user asks you to file it and
`gh` is authenticated, create the issue yourself from the bundle — the webui
never holds GitHub credentials. The engine's built-in `/report` skill is a
different thing (different repo, different diagnostics).
