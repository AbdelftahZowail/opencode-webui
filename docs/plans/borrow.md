# Borrow notes — T3 Code, Codex, Claude Code vs this webui

Status: **proposal only — nothing here is adopted.** Sources are the public docs
as read on 2026-12-27. "We have" means this branch (3.4.2 + the shipped
`ask-user` and `status` extensions).

## What we already have (baseline)

- Four-stratum extensions (browser / DOM / proxy / engine), five registry
  kinds, hot reload, declared settings and `requires` diagnostics, thin slots,
  DOM anchors, proxy routes/pollers/event tap, engine tools + system hints.
- `ask-user`: pending requests above the composer and on an extension page,
  info/action/secret kinds, secret values written to 0600 files outside repos
  with path-only tool results, 24-hour/session-end cleanup, Forget, `wait:false`
  message delivery, optional webhook (title/kind/session title/link only).
- `status`: milestone strip above the composer with expandable details,
  programmatic file/command probes parsed for a percentage, periodic synthetic
  check-ins, pending permission/question suppression, 15-minute backoff after
  three unchanged checks, stop on end-of-work or a real user message.
- Sessions: streaming, tool cards, permissions/forms/questions, subagents,
  split panes, tabs/pins, timeline/revert/fork, diff viewer, search, worktrees,
  file shelf, live-preview fences, mobile PWA + live activity tile, pairing
  links between machines with shared read state.

## T3 Code

Source set: [user docs README](https://github.com/pingdotgg/t3code/blob/main/docs/user/README.md).

**Better than us**

- **Multi-agent control plane, one host, desktop/web/mobile clients.** T3
  drives Claude Code, Codex, OpenCode, Kiro, Pi and ACP agents over one server;
  provider/model can switch mid-thread and one agent can delegate to another
  ([README](https://github.com/pingdotgg/t3code/blob/main/docs/user/README.md)).
- **Background service lifecycle + host health.** `t3 service install|status|
  restart|uninstall`, `service.env`, Linux lingering detection/fix, OOM/disk/
  load notices with per-agent memory/CPU lists, and `t3 doctor` repair
  ([background-service](https://github.com/pingdotgg/t3code/blob/main/docs/user/background-service.md)).
- **Thread organization and lifecycle.** Pinned / Active / Settled / Snoozed /
  Archived, automatic settlement rules, per-thread overrides, Working section,
  thread groups, scratch threads without a project, pop-out windows and side
  chats ([thread-sidebar](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md)).
- **Composer depth.** 120k-character messages, large pastes turned into file
  attachments, live Markdown composer, up to 100 attachments, offline mobile
  queue, edit-an-earlier-prompt with revert checkpoints, prompt stash, quote/Cite,
  `/goal`, `$`/`:skill` invocation and context chips (`#` PR, `@` thread/project/
  model) ([composer](https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md)).
- **Permission modes per thread** (Supervised / Auto-accept edits / Auto / Full
  access), remembered project tool approvals, and push-hook prompts below Full
  access ([permission-modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md)).
- **Secret workflow beyond ours.** In-thread secret cards for tool calls or a
  temporary ~24h command-readable file, 1Password references, and paste-time
  API-key detection with chips + "Secure key/all" ([secrets](https://github.com/pingdotgg/t3code/blob/main/docs/user/secrets.md)).
- **Delegation across models/worktrees/machines.** `delegate_task` with another
  provider/model, isolated worktree or linked machine; provider-native
  subagents surface approval requests in the parent ([subagents](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md)).
- **Remote access product surface.** T3 Connect relay, multi-route failover
  (LAN/Tailscale/VPN/SSH/public), load balancing new threads across machines,
  scoped pairing tokens, revoke/approve devices, and "continue a thread on
  another machine" including code and uncommitted edits ([remote-access](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md)).
- **Durable workflows.** TypeScript workflows with checkpointed steps, retries,
  schedules, webhooks, issue/PR triggers, typed `ask()` approvals, concurrency
  pools and a Needs-you queue ([workflows](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md)).

**What we already match or have a seam for**

- Multi-client + phone access: PWA, mobile layout, live tile and machine
  pairing already exist; T3's relay/productization goes further.
- Secret cards and file-backed secrets: shipped `ask-user` covers the core
  (card, private 0600 file, path-only result, ~24h expiry, Forget); we lack
  1Password references and paste-time key detection.
- Milestone progress and long-task check-ins: shipped `status` extension is
  distinct from T3's thread Workspace overview.

## Codex

Sources: [Codex CLI](https://developers.openai.com/codex/cli.md),
[Skills & Plugins](https://developers.openai.com/codex/skills-and-plugins.md).

**Better than us**

- **Terminal-first loop + scripted mode.** `codex`, `codex resume`, `codex exec`
  for CI, stdout/JSON scripting, shell completions, image input (`--image`),
  live web search (`--search`), MCP management, and a dedicated code-review
  command for uncommitted/commit/base-branch diffs ([Codex CLI](https://developers.openai.com/codex/cli.md)).
- **One plugin/skill model shared across surfaces.** Skills package
  instructions/resources and are invoked by model or `$`; plugins bundle
  skills + MCP servers + runtime lifecycle hooks from one universal directory
  ([Skills & Plugins](https://developers.openai.com/codex/skills-and-plugins.md)).
- **Deep product distribution.** Same plugin directory powers ChatGPT and
  Codex across terminal, IDE, desktop, web, mobile and cloud ([Codex CLI](https://developers.openai.com/codex/cli.md), [overview](https://developers.openai.com/codex/)).

**What we already have**

- Engine tools/hints via `engine/` payloads and skills through the engine;
  proxy routes and webhooks; subagent strip; image input in the composer;
  dedicated diff viewer. We do not have a single installable skill+plugin
  bundle directory of our own or a headless CLI/structured-output mode.

## Claude Code

Sources: [subagents](https://code.claude.com/docs/en/sub-agents.md),
[skills](https://code.claude.com/docs/en/skills.md),
[hooks](https://code.claude.com/docs/en/hooks-guide.md),
[checkpointing](https://code.claude.com/docs/en/checkpointing.md),
[headless](https://code.claude.com/docs/en/headless.md),
[memory](https://code.claude.com/docs/en/memory.md).

**Better than us**

- **Subagent definitions as files with scopes, tool limits, model, hooks,
  memory and isolation.** Project/user/CLI/plugin/managed scopes, fork mode
  (full conversation snapshot), resume-by-ID, background subagents and agent
  teams, all visible in a panel ([subagents](https://code.claude.com/docs/en/sub-agents.md)).
- **Skills as an open standard with progressive loading and evaluation.**
  `SKILL.md` folders in enterprise/personal/project/nested/plugin scopes,
  on-demand loading, dynamic `!` context injection, forked skill execution,
  per-skill tool allowlists, and a skill-creator eval/benchmark loop ([skills](https://code.claude.com/docs/en/skills.md)).
- **Mature lifecycle hooks.** Command, HTTP, prompt-model and agent hooks across
  SessionStart/UserPromptSubmit/PreToolUse/PermissionRequest/PostToolUse/Stop/
  SessionEnd etc., with deny that holds in every permission mode, async hooks,
  and hooks-as-plugins; includes a Notification hook recipe ([hooks](https://code.claude.com/docs/en/hooks-guide.md)).
- **Checkpointing + rewind.** Per-prompt file snapshots retained for 100
  checkpoints, `/rewind` to restore code+conversation or summarize from/to a
  point, plus documented limits (Bash-only edits, subagent edits, external
  changes) ([checkpointing](https://code.claude.com/docs/en/checkpointing.md)).
- **Headless + SDK contract.** `claude -p` with text/json/stream-json,
  `--json-schema` structured output, `--allowedTools`, permission modes,
  `--continue/--resume`, background-work waiting rules and Python/TypeScript
  Agent SDK ([headless](https://code.claude.com/docs/en/headless.md)).
- **Layered memory.** `CLAUDE.md`/`AGENTS.md` hierarchy + `@` imports +
  path-scoped `.claude/rules/` + automatic per-project memory (`MEMORY.md` index
  with capped startup load and topic files) ([memory](https://code.claude.com/docs/en/memory.md)).

**What we already have**

- Session timeline with revert/fork and turn diff viewer; event hooks in the
  extension registry; engine system hints; permission questions; subagent
  visibility. We lack file-snapshot rewind, a declarative hook config/UI, and
  auto-memory.

## Ranked proposed wins (effort S/M/L)

| # | Proposal | Why / source | Effort |
|---|---|---|---|
| 1 | **Service lifecycle + health**: `service install/status/doctor`, linger check/fix, service env file, disk/load/OOM notices | Fixes the gap noted in our background-start docs; T3 [background-service](https://github.com/pingdotgg/t3code/blob/main/docs/user/background-service.md) | M |
| 2 | **Thread lifecycle**: settle/snooze/archive + auto-settle rules + Working section + groups | Biggest daily UX gap; T3 [thread-sidebar](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md) | M–L |
| 3 | **Secret/paste hardening**: detect pasted keys -> save to 0600 file, 1Password reference provider, expiry countdown + "decline" on cards | Builds directly on shipped `ask-user`; T3 [secrets](https://github.com/pingdotgg/t3code/blob/main/docs/user/secrets.md) | M |
| 4 | **Permission modes per session** (Supervised/Accept edits/Auto/Full) + remembered project approvals + push-hook prompt | We have rules/editor and prompts, not modes; T3 [permission-modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md), Claude [hooks](https://code.claude.com/docs/en/hooks-guide.md) | M |
| 5 | **Declarative hooks config + UI** wired into the existing hook bus (shell/http; pre/post tool, prompt, stop, notification) | Extension hooks already exist in code; T3/Claude productize config; Claude [hooks](https://code.claude.com/docs/en/hooks-guide.md) | M |
| 6 | **SKILL.md manager**: discover project/user skills, invoke in composer, show context cost/usage, fork into subagent | Claude [skills](https://code.claude.com/docs/en/skills.md), Codex [Skills & Plugins](https://developers.openai.com/codex/skills-and-plugins.md) | M–L |
| 7 | **File-snapshot rewind** for a session turn (restore code, or code+conversation) with limits documented | Complements timeline/revert; Claude [checkpointing](https://code.claude.com/docs/en/checkpointing.md) | M–L |
| 8 | **Headless CLI / structured output** over the proxy API (`session create/prompt/wait`, JSON + stream-JSON, tool allowlist) | Scripting/CI parity; Codex [CLI](https://developers.openai.com/codex/cli.md), Claude [headless](https://code.claude.com/docs/en/headless.md) | M |
| 9 | **Thread move between machines + cross-machine delegation + route failover/load balancing** | We have pairing + shared read markers; T3 [remote-access](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md), [subagents](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md) | L |
| 10 | **Durable workflows / scheduled tasks** with typed approvals and webhook triggers | T3 [workflows](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md) | L |
| 11 | **Auto memory + layered instructions** (project/user rules, path-scoped rules, agent-written memory with size caps) | Claude [memory](https://code.claude.com/docs/en/memory.md) | M–L |
| 12 | **Composer polish**: rich Markdown live styling, large-paste-to-file, quote/Cite chips, `/goal` loop, inline model/PR references | We have stash/queue/attachments; T3 [composer](https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md) | M–L |
