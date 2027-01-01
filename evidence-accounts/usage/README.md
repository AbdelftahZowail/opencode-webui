# Usage (merged proposal — ready to install, NOT installed)

One extension replacing both `account-usage` and `claude-usage`, so there is one
rail widget and one card instead of two extensions doing similar things.

```
 rail
 ┌────┐
 │ ▣  │  split view (core)
 │ ▮▮▮│  OpenCode Go — rolling 5h · weekly · monthly
 │ │▮▮│  Claude — 5h session · weekly (this machine)
 └────┘
```

Hover or click-to-pin opens one card:

- **OpenCode Go** — active account label + last 4 characters, the three
  windows, pace line, reset countdowns.
- **Claude — per machine** — one block for this machine and one for every
  online paired machine (fetched through `/api/webui/m/<id>/api/webui/ext/usage/…`).
  Each block has its own 5-hour / weekly windows and banked reset credits. Claude
  sign-in accounts are never shared, so this stays per machine.

## OpenCode Go: active credential, server side only

The proxy stratum (`server.ts`) asks this machine's engine for its credential
list through `ctx.engine.fetch("/api/credential")` and uses the credential with
`integrationID: "opencode-go"` and `active: true`. The key:

- stays in the proxy process (never sent to the page, never logged),
- is never read from `config.json`, environment variables or `auth.json` — the
  engine's active credential is the single source (no override, no stale key),
- is cache-keyed by scope: `GET /api/webui/ext/usage/go` returns the cached
  payload for 60s (15s on failure),
- is invalidated immediately on the engine events `credential.switched`,
  `credential.updated`, `integration.updated`, so a switch made in the WebUI,
  a script, the terminal, or another machine takes effect at once;
- the DOM polls the cached `go` route every 2 seconds while visible, so every
  machine's widget follows the switch and shows the same active account and
  the same upstream numbers.

If there is no active Go account the card says so (`no_active_account`) without
showing any secret. Upstream error text is scrubbed of the key.

The DOM layer cannot call extension server code directly, but `ctx.engine`
exists in the proxy stratum (`server/ext/types.ts`); this extension uses it and
only node builtins otherwise, so it is self-contained.

## Claude: unchanged behavior, merged

`GET /api/webui/ext/usage/claude` reads Claude Code's own
`~/.claude/.credentials.json` on that machine (5 minute cache, 30s failure
cache, 429 backoff, visible-tab lease) and refreshes near-expiry tokens through
Claude Code's public OAuth flow. Reset credits and the two-step redeem action
keep the same protocol and endpoint mapping. `POST activity` and
`POST redeem` are kept per machine; the DOM leases every online paired machine
while its tab is visible.

## Routes

| Route | Purpose |
| ----- | ------- |
| `GET /api/webui/ext/usage/go[?force=1]` | OpenCode Go active-account usage |
| `GET /api/webui/ext/usage/claude[?force=1]` | Claude usage for this machine |
| `POST /api/webui/ext/usage/activity` | Visible-tab lease for Claude polling |
| `POST /api/webui/ext/usage/redeem` | Redeem a Claude reset credit |

All are also reachable per paired machine at
`/api/webui/m/<machine-id>/api/webui/ext/usage/…`.

## Install (not done here)

Copy this folder to `~/.config/opencode/webui-extensions/usage`, then disable
or remove the old `account-usage` and `claude-usage` folders so only this one
runs. The live `~/.config/opencode/webui-extensions/account-usage` and
`claude-usage` were only read while preparing this proposal.
