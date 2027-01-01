import { api } from "../api/client";
import type { MessageInfo, SessionInfo } from "../api/types";
import { machineOfSession } from "./machines";

/**
 * Sidebar content-search index (layer C of session search).
 *
 * Per-session cache of searchable message prose. Entries are invalidated when
 * the session's engine `time.updated` changes. Normal searches read the newest
 * bounded pages; current-session search reads the whole transcript. Entries
 * that stopped at MAX_MESSAGE_PAGES are flagged truncated so the UI can say
 * older messages were not indexed.
 */

export interface MessageHit {
  messageID: string;
  snippet: string;
  matchStart: number;
  matchEnd: number;
}

export type ContentHits = Map<string, MessageHit[]> & { truncated?: Set<string> };

/** Parallel message fetches while building the cache. */
const FETCH_CONCURRENCY = 4;

/**
 * Page size / page cap when reading a session's history. The engine caps a
 * page at 200 messages, and this mirrors the store's display window
 * (`loadMessages`) so every content hit is reachable in the transcript.
 */
const MESSAGES_PER_PAGE = 200;
const MAX_MESSAGE_PAGES = 5;

/** Chars of context on each side of the match (~80 total). */
const SNIPPET_CONTEXT = 40;

type IndexedMessage = { id: string; text: string; lower: string };
type IndexedEntry = {
  sessionID: string;
  machine: string;
  messages: IndexedMessage[];
  combinedLower: string;
  updated: number;
  truncated: boolean;
  full: boolean;
};

function searchKey(session: SessionInfo): string {
  return `${machineOfSession(session.id) ?? ""}\u0000${session.id}`;
}

const index = new Map<string, IndexedEntry>();

/** Drop every cached transcript (e.g. after bulk session deletion). */
export function clearSearchIndex(): void {
  index.clear();
}

/** Extract the searchable prose of one message; unions guard optional fields. */
function messageText(m: MessageInfo): string {
  switch (m.type) {
    case "user":
    case "system":
    case "synthetic":
    case "skill":
      return m.text ?? "";
    case "shell":
      return m.command ?? "";
    case "compaction":
      return m.summary ?? "";
    case "assistant": {
      let out = "";
      for (const part of m.content ?? []) {
        if (part?.type === "text") out += part.text + "\n";
      }
      return out;
    }
    default:
      // agent-switched / model-switched / location-switched carry no prose.
      return "";
  }
}

function buildSnippet(text: string, qLower: string, qLen: number): { snippet: string; matchStart: number; matchEnd: number } | null {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx === -1) return null;
  const start = Math.max(0, idx - SNIPPET_CONTEXT);
  const end = Math.min(text.length, idx + qLen + SNIPPET_CONTEXT);
  let snippet = text.slice(start, end).replace(/\s+/g, " ");
  const snippetLower = snippet.toLowerCase();
  const sIdx = snippetLower.indexOf(qLower);
  let matchStart = sIdx !== -1 ? sIdx : idx - start;
  let matchEnd = matchStart + qLen;
  if (matchStart < 0) matchStart = 0;
  if (matchEnd > snippet.length) matchEnd = snippet.length;
  const prefix = start > 0 ? "… " : "";
  const suffix = end < text.length ? " …" : "";
  if (prefix) {
    snippet = prefix + snippet;
    matchStart += prefix.length;
    matchEnd += prefix.length;
  }
  if (suffix) snippet = snippet + suffix;
  return { snippet, matchStart, matchEnd };
}

async function indexSession(session: SessionInfo, opts: { full?: boolean } = {}): Promise<void> {
  const id = session.id;
  const key = searchKey(session);
  const machine = machineOfSession(session.id);
  const fullRequested = opts.full === true;
  const maxPages = fullRequested ? Number.POSITIVE_INFINITY : MAX_MESSAGE_PAGES;
  const all: MessageInfo[] = [];
  let truncated = false;
  try {
    let cursor: string | null | undefined;
    let pages = 0;
    for (;;) {
      const res = cursor
        ? await api.messagesWithCursor(id, MESSAGES_PER_PAGE, cursor, undefined, machine)
        : await api.messages(id, MESSAGES_PER_PAGE, undefined, undefined, machine);
      all.push(...res.data);
      cursor = res.cursor?.next ?? null;
      pages++;
      if (res.data.length < MESSAGES_PER_PAGE) break;
      if (!cursor) break;
      if (pages >= maxPages) {
        truncated = true;
        break;
      }
    }
  } catch {
    // First-page failure (unreachable/deleted session): cache an empty doc so
    // it is not retried until the session updates. A later-page failure keeps
    // the pages already read.
    if (all.length === 0) {
      index.set(key, {
        sessionID: session.id,
        machine: machine ?? "",
        messages: [],
        combinedLower: "",
        updated: session.time.updated,
        truncated: false,
        full: true,
      });
      return;
    }
  }
  const msgs = all
    .map((m) => {
      const t = messageText(m);
      return t ? { id: m.id, text: t, lower: t.toLowerCase() } : null;
    })
    .filter((x): x is IndexedMessage => !!x);
  const combinedLower = msgs.map((m) => m.lower).join("\n");
  index.set(key, {
    sessionID: session.id,
    machine: machine ?? "",
    messages: msgs,
    combinedLower,
    updated: session.time.updated,
    truncated,
    full: !truncated,
  });
}

function scan(qLower: string, allowed?: Set<string>): ContentHits {
  const hits = new Map<string, MessageHit[]>() as ContentHits;
  const truncated = new Set<string>();
  const qLen = qLower.length;
  for (const [, entry] of index) {
    const id = entry.sessionID;
    if (allowed && !allowed.has(id)) continue;
    if (entry.truncated) truncated.add(id);
    if (!entry.combinedLower.includes(qLower)) continue;
    const perMsg: MessageHit[] = [];
    for (const m of entry.messages) {
      if (!m.lower.includes(qLower)) continue;
      const sn = buildSnippet(m.text, qLower, qLen);
      if (!sn) continue;
      perMsg.push({ messageID: m.id, snippet: sn.snippet, matchStart: sn.matchStart, matchEnd: sn.matchEnd });
    }
    if (perMsg.length > 0) hits.set(id, perMsg);
  }
  hits.truncated = truncated;
  return hits;
}

export interface SearchContentOptions {
  /** Restrict to one session and read its whole transcript. */
  sessionID?: string;
}

/**
 * Return per-session per-message hits whose MESSAGES contain `query`.
 *
 * `sessions` is the caller's known session list. Entries whose engine-updated
 * timestamp changed are discarded and re-indexed. With `opts.sessionID` only
 * that session is searched and its transcript is read to the end (no page
 * cap). `onProgress` fires after each fetch batch with partial hits.
 */
export function searchContent(
  query: string,
  sessions: SessionInfo[],
  onProgress?: (matches: ContentHits) => void,
  opts: SearchContentOptions = {},
): Promise<ContentHits> {
  const q = query.trim().toLowerCase();
  if (!q) {
    const empty = new Map<string, MessageHit[]>() as ContentHits;
    empty.truncated = new Set();
    return Promise.resolve(empty);
  }

  const sessionByKey = new Map(sessions.map((s) => [searchKey(s), s]));
  // Invalidate cached transcripts whose session changed since they were read.
  for (const [key, entry] of [...index.entries()]) {
    const session = sessionByKey.get(key);
    if (session && entry.updated !== session.time.updated) index.delete(key);
  }

  const scopeID = opts.sessionID ?? null;
  const eligible = scopeID
    ? sessions.filter((s) => s.id === scopeID)
    : [...sessions].sort((a, b) => b.time.updated - a.time.updated);
  const full = scopeID !== null;
  const allowed = scopeID ? new Set([scopeID]) : undefined;

  const targets = eligible.filter((s) => {
    const entry = index.get(searchKey(s));
    if (!entry) return true;
    if (entry.updated !== s.time.updated) return true;
    return full && !entry.full;
  });

  const run = async (): Promise<ContentHits> => {
    if (targets.length === 0) return scan(q, allowed);
    for (let i = 0; i < targets.length; i += FETCH_CONCURRENCY) {
      const batch = targets.slice(i, i + FETCH_CONCURRENCY);
      await Promise.all(batch.map((s) => indexSession(s, full ? { full: true } : undefined)));
      onProgress?.(scan(q, allowed));
    }
    return scan(q, allowed);
  };
  return run();
}

/** Legacy helper: session IDs only (derived from ContentHits). */
export function contentHitIDs(hits: ContentHits): Set<string> {
  return new Set(hits.keys());
}
