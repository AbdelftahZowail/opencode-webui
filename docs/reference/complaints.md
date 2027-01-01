# Complaints — agent-reported friction, reviewed in the webui

The shipped `webui-extensions/complaints` extension lets agents record what
got in their way while they keep working; the user reviews the list on the
**Complaints** page (`/ext/complaints`), fixes entries later, and can hand one
to `/report` on purpose. It is one folder with three strata:

| Stratum | File | Job |
| --- | --- | --- |
| engine | `engine/index.js` | the model-callable `complain` tool and a three-line system hint |
| proxy | `server.ts` | per-machine durable store, occurrence enrichment, loopback bridge, browser routes |
| browser | `index.tsx` | the Complaints page, sidebar badge, filters and actions |

The engine half is not installed by the webui: put the extension's `engine`
folder in the `plugin` list of the OpenCode config (`opencode.jsonc`) and
restart OpenCode, as with `ask-user` and `status`.

## Agent side

### Hint (at most three lines)

> Use the complain tool when a tool, command, skill, doc or the webui is broken,
> behaves differently than described, or you had to work around it.
> Keep working after recording it; do not complain about your own mistakes or
> a normal failing test of the user's project, and record each problem only
> once.
> Use the complain tool with action:"list" (optional `where`) to read known
> open problems and their workarounds before retrying.

### Tool `complain`

`action` defaults to `"add"`.

| Field | For | Meaning |
| --- | --- | --- |
| `action` | both | `"add"` (default) or `"list"` |
| `what` | add | one sentence describing the problem |
| `where` | add / list filter | tool, command, page, file or project (list filters open entries by `where` substring) |
| `kind` | add | `broken` \| `unexpected` \| `hard` |
| `workaround` | add, optional | what the agent did instead; blank when none found |
| `detail` | add, optional | extra context, capped at 2 KB |
| `call` | add, optional | id or tool name of a failed call this complaint is about |

- Returns immediately as `{ output }` and never fails or blocks the agent's
  work, never asks the user, never throws when the proxy/bridge is down (the
  output says it was not recorded).
- `action:"list"` reads only this machine's local store (never asks other
  machines) and returns open complaints (id, kind, where, what, workaround,
  count, last seen, models, sessions) so an agent can see a known problem and
  its workaround before retrying.
- `workaround` is optional: "none found" is a valid complaint and the worst
  problems have none. The page shows `None found.` for a blank workaround.

## What is recorded automatically

The agent never types these; the proxy fills them from the tool context and
the engine session:

- **session**: id and title (title blanked for secrets), project (directory and
  project id), **machine** id/name, and **time**.
- **model**: provider id / model id / variant, plus agent name, from the
  assistant message carrying the complain call.
- **message id** and **the complain call's own tool-call id** — taken from the
  tool context (`messageID`, `id`); if the engine does not hand them to the
  tool they are looked up in the session's messages (matching the exact
  `complain` call input). Missing values stay empty and are never guessed.
- **failed call**: the last failed tool call before the complaint in the same
  session — id, tool name and one short error line. An optional `call` lets the
  agent point at another call by id or tool name. Missing = empty.

Each occurrence keeps that whole set. A repeated problem keeps the last 20
occurrences (newest last) plus every distinct session in `sessions`, so the
page can show which models and chats stumbled over it.

### Dedupe, limit, blanking

- **Same problem again** = same `kind`, same normalized `where`, and a similar
  `what` sentence (normalized Jaccard similarity). Normalization lowercases
  and keeps Unicode letters and numbers (`\p{L}`, `\p{N}`), not only a-z. It
  increments `count`,
  updates `lastSeenAt`, appends the occurrence and adds/updates the session;
  it does not create a second entry.
- **Came back**: if a `fixed` entry matches again, it reopens (`status:
  "open"`) with `cameBackAt` set; the page shows **came back**. `wontfix`
  matches increment but do not reopen.
- **Limit**: at most 20 complaint submissions per session per hour; beyond that
  the tool reports the limit in its output and records nothing.
- **Secrets are blanked before storage** (`[blanked]`): key-value pairs
  (`password=…`, `token: …`, `api_key=…`, `Authorization: …`), bearer/basic
  tokens, CLI secret flags, URL credentials, PEM blocks and common key shapes
  (`sk-…`, `ghp_…`, `AKIA…`, JWTs, …). The same blanking applies to the error
  line, session title and user note.
- All text is data: stored as-is (after blanking) and rendered as plain text
  on the page — never interpreted as HTML, markdown, commands or links.

## Storage and routes

Each machine keeps its own store under:

```
$XDG_STATE_HOME/opencode-webui/complaints/state.json   # 0600, atomic writes
$XDG_STATE_HOME/opencode-webui/complaints/bridge.json  # loopback URL + token, 0600
```

Sandbox instances use `bridge.sandbox.json` and the sandbox machine/moved
state files, matching the other shipped extensions and machines. The engine
half talks only to the loopback bridge with a random bearer token. The
bridge, atomic 0600 writes, JSON body reading and secret blanking are shared
with `ask-user` and `status` in `webui-extensions/_shared/serverShared.ts`.

Browser routes (auth-gated, local; remote machines are reached through the
existing `/api/webui/m/<id>/...` proxy route):

- `GET /api/webui/ext/complaints/health` → `{ ok, id }`
- `GET /api/webui/ext/complaints/list` → local machine name, all records
  (open first by count), local moved marks for referenced sessions, and whether
  the engine half has called the bridge recently
- `POST /api/webui/ext/complaints/update` → `{ id, action:
  "note"|"status"|"delete", ... }` (`status`: `open` | `fixed` | `wontfix`)

## Page

Contributed through the existing `pages` collection as **Complaints**
(`/ext/complaints`), with an optional quiet `badge` count on its sidebar More
menu entry (open complaints from connected machines; no pop-up). The page is a
quick list first:

- each collapsed entry is at most two lines: the sentence (`came back` stays
  inline when a fixed entry reopened), then
  `where · model(s) · machine · ×count · 2 h ago` with the exact time on
  hover. At least 8 entries fit on a desktop screen and 5 on a phone. Arrow
  keys move the selected entry and Enter opens it; only the one open entry
  shows the rest;
- the open entry shows workaround (`None found.` when blank), detail, the last
  failed call with its error line, then one merged occurrence/chat list (chat,
  model, time, **Open chat**, and one small **Copy ids** that copies the
  session/message/call ids). There is no separate Chats list, no nested
  frames, no uppercase labels and no "Open" badge;
- the main buttons are **Fix this** (new chat draft via
  `store.prepareNewChat`, never sent) and **Mark fixed** (or **Reopen** on a
  closed entry); **Won't fix**, **Report** and **Delete** (confirm inline)
  live in a small menu. Report hands to the existing `/report` slash command
  only when clicked, so nothing is ever sent automatically. The note input
  appears only after **Add note**;
- a simple status switch defaults to **Open**, with **Fixed** and **Won't fix**
  beside it. Machine, project and kind filters appear only when there is more
  than one of that kind; there is no Refresh button — the page refreshes
  through the scheduler while open;
- it reads the local machine and every paired machine through
  `/api/webui/m/<id>/api/webui/ext/complaints/list`; there is no copying or
  second sync. Offline/unreachable machines are named in a
  **Could not reach:** line and their records are not fetched;
- **Open chat** selects the chat and highlights/scrolls to that occurrence's
  message id. If the machine's moved mark points to another paired machine, the
  link follows it when that machine is online, otherwise the page says so;
- status, note and delete updates go to the owning machine's store through the
  same update route.

## Choices

- Store lives per machine under XDG state (no central DB, no sync): the
  machines page route is the only aggregation.
- Similarity uses token-set Jaccard ≥ 0.6 on normalized sentences (Unicode
  letters/numbers); exact normalized match always dedupes.
- The page counts open entries from connected machines for the sidebar badge;
  offline machines are visible but their counts are not guessed.
