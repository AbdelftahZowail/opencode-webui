# Setup reference — first-run install (command + managed plugins)

Moved out of `AGENTS.md`. `server/setup.ts` makes the webui self-install once, so
users don't pay for `bunx` on every start and the webui comes up with OpenCode.
`server/index.ts` calls `ensureSetup()` after the port binds.

- **Global command**: a `~/.local/bin/opencode-webui` wrapper (overridable via
  `WEBUI_BIN_DIR`, falling back to `~/.bun/bin`) that execs the installed entry
  with bun directly — no bunx resolution, no network. Re-rendered when the
  resolved argv changes, so an upgrade self-heals. A bunx entry lives in a temp
  dir the OS wipes, so it is mirrored first into `<state>/entry/<version>/`
  (hardlinks — no disk, no network) and the wrapper + `launch.json` point at the
  mirror; that is what keeps `bunx opencode-webui` and the lifecycle plugin
  working across reboots.
- **Managed engine plugins**: first-run setup writes the five built-in engine
  plugins (lifecycle, shelf, preview, machines, limits) and every shipped
  extension's `engine/` payload, each in its own marker-gated directory under
  `<config>/opencode/plugins/`, which the engine auto-discovers globally. One
  list derived from the shipped folders drives the whole install/refresh/remove
  path (no second mechanism):
  - `opencode-webui/` — the lifecycle plugin (`server/lifecyclePlugin.ts`,
    embedded CommonJS `{ id, setup }`). Activation is LAZY on the engine's side
    (verified with `check:setup:engine`): the first `/api/plugin` read — i.e.
    first use — loads the location's plugins, and `setup()` then starts the
    proxy detached (fire-and-forget) if the port isn't already answering.
  - `opencode-webui-shelf/` — the shelf tools plugin
    (`server/shelfEnginePlugin.ts`): the `shelf_share` / `shelf_list` /
    `shelf_remove` tools + the shelf system hint.
  - `opencode-webui-preview/` — the inline-preview hint plugin
    (`server/previewEnginePlugin.ts`): a hint-only payload (no tools) that
    teaches the model the `~~~` tilde-fence convention the webui renders live
    (`~~~html` / `~~~svg` / `~~~pdf` / `~~~image`; `backtick` fences stay code) —
    the renderer is core (which also accepts the `live-*` aliases), the hint is
    what makes it used.
  - `opencode-webui-machines/` — the machine tools plugin
    (`server/machineEnginePlugin.ts`): `machines_list`, `session_move`,
    `machine_get_files` and `machine_notes` over the move agent bridge, plus
    the machine-notes system hint (pushed only while machines are paired). It
    is always installed and reads only
    `<state>/opencode-webui/move-agent.json`; that bridge names the state file
    of the same proxy (normally `machines.json`; a sandbox writes
    `move-agent.sandbox-<port>.json` naming `machines.sandbox-<port>.json` and
    never touches the normal bridge). It registers its four tools when at
    least one machine is paired in that one state file and unregisters them
    when the last pair is removed, live without an engine restart. A missing or
    broken bridge or state file counts as unpaired (no tools); a broken file
    logs one warning line. The plugin-only test hook
    `WEBUI_MOVE_AGENT_BRIDGE` (absolute path) points a test engine at a
    sandbox bridge; it is never set by normal installs.
    Installing or updating the plugin file itself is discovered by the engine
    when it loads plugin locations, so an engine already running with the old
    file needs a restart to pick up the new plugin version (never done
    automatically).
  - `opencode-webui-limits/` — the usage-limits plugin
    (`server/limitsEnginePlugin.ts`): the `limits` tool plus the pre-call pause
    hooks over the limits agent bridge.
  - `opencode-webui-ext-<id>/` — the `engine/` payload of every shipped
    extension folder (`webui-extensions/<name>/engine/` when present; currently
    `opencode-webui-ext-ask-user/` with `ask_user` + `user_progress` and
    `opencode-webui-ext-status/` with `status_update`). The payload files are
    copied as real files, so the installed plugin never depends on a versioned
    app path an update may remove. A shipped extension that is off — manifest
    `disabled: true`, turned off in Settings (which writes a user shadow), or
    shadowed by a user/project folder with the same id — has its managed plugin
    removed, and gets it back when turned on; the engine picks up added/removed
    folders in `plugins/` without a restart (seen on OpenCode 2.7.0). If the
    user's global `opencode.jsonc` already lists that shipped `engine/` folder
    in `plugin`/`plugins`, setup does not install a second copy.
  An existing managed folder that is empty or holds only our marker (for
  example after a config sync removed its files) counts as ours and is refilled
  on boot and `internal:setup`; a folder with foreign files is left untouched.
  This is the documented exception to "the webui never installs engine plugins"
  (see `engine-payload-convention.md` §2). Downgrading to 3.4.2 leaves the new
  folders behind: remove them with
  `rm -rf ~/.config/opencode/plugins/opencode-webui-machines` (and the
  `opencode-webui-ext-*` dirs).
- **Handoff**: each boot writes `launch.json` in the state dir (argv + port +
  version) — the stable thing the plugin and `restart` read; plus `webui.pid`
  so `stop`/`restart`/`update` can find the server (verified pid before signal).
  A processed command is recognised as this webui only when it is the compiled
  binary named exactly `opencode-webui`, `opencode-webui.exe`, or one of the
  exact release asset names built by `scripts/build-binary.sh`
  (`opencode-webui-<target>[.exe]`); no other prefix or suffix matches.
- **One gate, user-owned**: `uninstall` removes the wrapper + ALL managed plugin
  dirs (built-in and shipped-extension engine payloads) + handoff + the stale
  pidfile and writes a declined marker so the next boot won't resurrect it;
  `opencode-webui setup` re-enables. `WEBUI_NO_SETUP=1` skips a run,
  `WEBUI_NO_PLUGIN=1` installs the command but none of the managed plugins,
  `WEBUI_SETUP=1` forces a dev checkout. Sandbox never installs (and never
  touches the managed plugin dirs).
- **Compiled binary**: the same setup runs with the executable as the launch
  command. The binary embeds `dist/`, the agent skills **and** the shipped
  `webui-extensions/` folders (materialized into a private temp directory on
  first lookup), so the frontend, the extension manifest, and the shipped
  extensions work with no app directory beside the executable — `ask-user`
  and `status` have proxy and engine strata, while `report` is
  browser/manifest only. Setup copies the embedded `engine/` payloads into the
  managed plugin dirs just like a checkout install. The binary also embeds
  `package.json` so its version is the real one. Setup, pairing, remote
  sessions, a session move, the machines engine plugin, the shipped extension
  tools and uninstall are verified by running the binary in an isolated
  HOME/XDG tree.
- **Foreign files are never clobbered**: the wrapper and each plugin dir are only
  overwritten when they carry our marker (or are an empty / marker-only managed
  folder to refill).
- **Update**: `opencode-webui update` runs `bun x opencode-webui@latest
  internal:setup` (which installs the NEW version's artifacts), then stops and
  respawns the server. Compiled binaries print the releases URL instead.
- The engine is ensured **eagerly** at boot with a 6s bound (a cold spawn can't
  hold the banner); a manual run on an occupied port probes `/login` for the
  webui fingerprint and exits 0 instead of dying on EADDRINUSE.
