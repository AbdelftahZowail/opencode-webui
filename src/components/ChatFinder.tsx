import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  FolderOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  SquareSplitHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import type { SessionInfo } from "../api/types";
import {
  addSplitPane,
  clearSessionSearch,
  deleteSession,
  isDraftSession,
  openFolderPicker,
  renameSession,
  searchSessions,
  selectSession,
  setHighlightMessage,
  toggleSessionPin,
  useSessionPinRefs,
  useStore,
} from "../store";
import { machineOfSession, useMachines } from "../lib/machines";
import { searchContent, type ContentHits, type MessageHit } from "../lib/searchIndex";
import { isSessionUnseen, useActivityVersion } from "../lib/sessionActivity";
import { withinDirectory } from "../lib/sessionSearch";
import { findHome, workspaceName } from "../lib/workspaces";
import { folderLabel } from "./sidebar/sidebarModel";
import { useSidebarPrefs } from "./sidebar/sidebarPrefs";
import { isSessionSettled, isSessionSnoozed, useSessionFlags } from "./sidebar/sessionFlags";
import { timeAgo } from "./ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { FinderDialog } from "./finder/FinderDialog";
import {
  FinderIconButton,
  FinderMessage,
  FinderRow,
  FinderSection,
  FinderSkeleton,
  Highlight,
} from "./finder/FinderRow";
import { matchScore } from "./finder/match";

export type ChatFinderScope = "all" | "folder" | "chat";

export interface ChatFinderProps {
  open: boolean;
  onClose: () => void;
  mode?: "switch" | "split";
  /** Session ids already visible in panes (split mode leaves them out). */
  excludeSessionIDs?: string[];
  /** Optional secondary action (split view: start a new chat in a split). */
  onStartNew?: () => void;
}

interface SessionState {
  live: boolean;
  waiting: boolean;
  settled: boolean;
  snoozed: boolean;
  unread: boolean;
}

type ViewRow = {
  session: SessionInfo;
  quickSlot?: number;
  /** Present for "In messages" rows. */
  hits?: MessageHit[];
};

type ViewSection = {
  key: string;
  label: string;
  kind: "sessions" | "messages";
  rows: ViewRow[];
  /** Present on the "Chats" section when more title matches are folded away. */
  showAllTitles?: number;
};

type NavEntry =
  | { key: string; kind: "session"; session: SessionInfo }
  | { key: string; kind: "hit"; session: SessionInfo; hit: MessageHit }
  | { key: string; kind: "showAll" };

const HITS_PER_SESSION = 20;
const HITS_STEP = 20;
const TITLE_PREVIEW = 8;
const SEARCH_MIN = 2;

function emptyHits(): ContentHits {
  const m = new Map<string, MessageHit[]>() as ContentHits;
  m.truncated = new Set();
  return m;
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function groupLabel(ts: number): string {
  const now = new Date();
  if (dayKey(ts) === dayKey(now.getTime())) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(ts) === dayKey(yesterday.getTime())) return "Yesterday";
  return new Date(ts).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function folderNameOf(session: SessionInfo, home?: string): string {
  const dir = session.location?.directory;
  if (!dir) return "No folder";
  if (home && dir.replace(/\/+$/, "") === home.replace(/\/+$/, "")) return "~";
  return folderLabel(session) ?? workspaceName(dir, home);
}

function hitKey(sessionID: string, hit: MessageHit): string {
  return `hit:${sessionID}:${hit.messageID}`;
}

function sessionKey(sessionID: string): string {
  return `session:${sessionID}`;
}

function messageSessionKey(sessionID: string): string {
  return `msg-session:${sessionID}`;
}

/**
 * The one chat finder: replaces the old session list and search panel.
 * Default view browses pinned, running/waiting and recent chats by day;
 * typing puts title/folder matches first and message hits below them.
 */
export function ChatFinder({
  open,
  onClose,
  mode = "switch",
  excludeSessionIDs,
  onStartNew,
}: ChatFinderProps) {
  const sessions = useStore((s) => s.sessions);
  const current = useStore((s) => s.currentSessionID);
  const running = useStore((s) => s.running);
  const queued = useStore((s) => s.queued);
  const activeIDs = useStore((s) => s.activeIDs);
  const permissions = useStore((s) => s.permissions);
  const questions = useStore((s) => s.questions);
  const forms = useStore((s) => s.forms);
  const currentDir = useStore((s) => {
    if (!s.currentSessionID || isDraftSession(s.currentSessionID)) return null;
    return (
      s.sessionDetails[s.currentSessionID]?.location?.directory ??
      s.sessions.find((x) => x.id === s.currentSessionID)?.location?.directory ??
      null
    );
  });
  const serverQuery = useStore((s) => s.sessionSearch.query);
  const serverResults = useStore((s) => s.sessionSearch.results);
  const pins = useSessionPinRefs();
  const flags = useSessionFlags();
  const activityVersion = useActivityVersion();
  const prefs = useSidebarPrefs();
  const { self, machines, paired } = useMachines();

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ChatFinderScope>("all");
  const [hi, setHi] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [contentHits, setContentHits] = useState<ContentHits>(() => emptyHits());
  const [contentTruncated, setContentTruncated] = useState<Set<string>>(() => new Set());
  const [contentSearching, setContentSearching] = useState(false);
  const [hitsKey, setHitsKey] = useState("");
  const [hitLimits, setHitLimits] = useState<Record<string, number>>({});
  const [showAllTitles, setShowAllTitles] = useState(false);
  const [extraDirs, setExtraDirs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const messageOrderRef = useRef<{ key: string; ids: string[] }>({ key: "", ids: [] });

  const trimmed = query.trim();
  const normalizedQuery = trimmed.toLowerCase();
  const excluded = useMemo(() => new Set(excludeSessionIDs ?? []), [excludeSessionIDs]);
  const currentIsReal = !!current && !isDraftSession(current);
  const canScopeChat = currentIsReal && !excluded.has(current);
  const canScopeFolder = !!currentDir && currentIsReal;

  // Fresh per open: scope always starts at All and no query/transient state leaks.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setScope("all");
    setHi(0);
    setRenaming(null);
    setPendingDelete(null);
    setHitLimits({});
    setShowAllTitles(false);
    setError(null);
    setContentHits(emptyHits());
    setContentTruncated(new Set());
    setContentSearching(false);
    setHitsKey("");
    clearSessionSearch();
    return () => clearSessionSearch();
  }, [open]);

  useEffect(() => {
    if (!canScopeFolder && scope === "folder") setScope("all");
    if (!canScopeChat && scope === "chat") setScope("all");
  }, [canScopeFolder, canScopeChat, scope]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const targets: Array<string | null> = [null];
    for (const m of machines) if (m.online && m.id !== self?.id) targets.push(m.id);
    void Promise.allSettled(targets.map((m) => api.projectList(m))).then((settled) => {
      if (cancelled) return;
      const dirs = new Set<string>();
      for (const res of settled) {
        if (res.status !== "fulfilled" || !Array.isArray(res.value)) continue;
        for (const p of res.value) if (p.directory) dirs.add(p.directory);
      }
      setExtraDirs([...dirs]);
    });
    return () => {
      cancelled = true;
    };
  }, [open, machines, self?.id]);

  const home = useMemo(() => findHome(sessions.map((s) => s.location?.directory)), [sessions]);

  const contentKey = `${trimmed}\u0000${scope}\u0000${current ?? ""}`;
  const activeContentHits = useMemo(
    () => (hitsKey === contentKey ? contentHits : emptyHits()),
    [hitsKey, contentKey, contentHits],
  );
  const activeTruncated = useMemo(
    () => (hitsKey === contentKey ? contentTruncated : new Set<string>()),
    [hitsKey, contentKey, contentTruncated],
  );

  const ownerKey = (sessionID: string) => machineOfSession(sessionID) ?? self?.id ?? null;
  const currentOwner = currentIsReal ? ownerKey(current) : null;

  const pinById = useMemo(() => new Map(pins.map((p) => [p.sessionID, p])), [pins]);
  const quickSlotOf = (sessionID: string): number | undefined => {
    const p = pinById.get(sessionID);
    return p && p.slot <= 9 ? p.slot : undefined;
  };

  // Sessions in the current scope (and not already visible in a split pane).
  const scopePool = useMemo(() => {
    let list = sessions.filter((s) => !excluded.has(s.id));
    if (scope === "chat" && currentIsReal) {
      list = list.filter((s) => s.id === current);
    } else if (scope === "folder" && currentDir && currentIsReal) {
      list = list.filter(
        (s) =>
          (machineOfSession(s.id) ?? self?.id ?? null) === currentOwner &&
          withinDirectory(s.location?.directory, currentDir),
      );
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ownerKey closes over self.id
  }, [sessions, excluded, scope, currentIsReal, current, currentDir, currentOwner, self?.id]);

  const scopeByID = useMemo(() => new Map(scopePool.map((s) => [s.id, s])), [scopePool]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string, SessionInfo[]>();
    for (const s of sessions) {
      if (!s.parentID) continue;
      const list = map.get(s.parentID) ?? [];
      list.push(s);
      map.set(s.parentID, list);
    }
    return map;
  }, [sessions]);

  const pendingIDs = useMemo(
    () =>
      new Set([
        ...permissions.map((p) => p.sessionID),
        ...questions.map((q) => q.sessionID),
        ...forms.map((f) => f.sessionID),
      ]),
    [permissions, questions, forms],
  );

  const stateByID = useMemo(() => {
    const out = new Map<string, SessionState>();
    const now = Date.now();
    const liveIDs = new Set<string>();
    for (const s of sessions) {
      if (running[s.id] || queued[s.id] || activeIDs.includes(s.id)) liveIDs.add(s.id);
    }
    for (const s of sessions) {
      const kids = childrenByParent.get(s.id) ?? [];
      const live = liveIDs.has(s.id) || kids.some((c) => liveIDs.has(c.id));
      const waiting = pendingIDs.has(s.id) || kids.some((c) => pendingIDs.has(c.id));
      const snoozed = isSessionSnoozed(flags[s.id], { now, blocked: waiting });
      const settled =
        !s.parentID &&
        !snoozed &&
        isSessionSettled(s, flags[s.id], {
          autoSettleDays: prefs.autoSettleDays,
          now,
          blocked: live || waiting,
        });
      const unread =
        !s.parentID &&
        !live &&
        !waiting &&
        s.id !== current &&
        isSessionUnseen(s.id, s.time.updated);
      out.set(s.id, { live, waiting, settled, snoozed, unread });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- activityVersion bumps unread state
  }, [
    sessions,
    childrenByParent,
    running,
    queued,
    activeIDs,
    pendingIDs,
    flags,
    prefs.autoSettleDays,
    current,
    activityVersion,
  ]);

  // Resolve machine label (only rendered when paired).
  const machineNameOf = (session: SessionInfo): string | null => {
    if (!paired) return null;
    const mid = machineOfSession(session.id);
    if (mid === null) return self?.name ?? "this machine";
    if (mid === undefined) return "unknown machine";
    return machines.find((m) => m.id === mid)?.name ?? mid;
  };

  // Debounced server-side title search across all online paired machines.
  useEffect(() => {
    if (!open) return;
    if (trimmed.length < SEARCH_MIN) {
      clearSessionSearch();
      return;
    }
    const t = setTimeout(() => {
      void searchSessions(trimmed, true);
    }, 250);
    return () => clearTimeout(t);
  }, [open, trimmed]);

  // Debounced message-content search over the scoped chats.
  useEffect(() => {
    if (!open) return;
    if (trimmed.length < SEARCH_MIN) {
      setContentHits(emptyHits());
      setContentTruncated(new Set());
      setContentSearching(false);
      setHitsKey(contentKey);
      return;
    }
    let cancelled = false;
    setContentSearching(true);
    const timer = setTimeout(() => {
      searchContent(
        trimmed,
        scopePool,
        (partial) => {
          if (cancelled) return;
          setContentHits(partial);
          setContentTruncated(new Set(partial.truncated ?? []));
          setHitsKey(contentKey);
        },
        scope === "chat" && current ? { sessionID: current } : undefined,
      )
        .catch(() => emptyHits())
        .then((matches) => {
          if (cancelled) return;
          setContentHits(matches);
          setContentTruncated(new Set(matches.truncated ?? []));
          setHitsKey(contentKey);
          setContentSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- contentKey mirrors session/scope above
  }, [open, trimmed, contentKey, scopePool, scope, current]);

  useEffect(() => {
    setHitLimits({});
    setShowAllTitles(false);
  }, [trimmed, scope]);

  useEffect(() => {
    setHi(0);
  }, [trimmed, scope]);

  // ---- title/folder matches ------------------------------------------------
  const localTitleMatches = useMemo(() => {
    if (!trimmed) return [] as Array<{ session: SessionInfo; exact: boolean; score: number }>;
    const scored: Array<{ session: SessionInfo; exact: boolean; score: number }> = [];
    for (const s of scopePool) {
      const title = s.title ?? "Untitled session";
      const folder = folderLabel(s) ?? "";
      const dir = s.location?.directory ?? "";
      const score = matchScore(trimmed, title, `${folder} ${dir}`);
      if (score <= 0) continue;
      scored.push({ session: s, exact: title.trim().toLowerCase() === normalizedQuery, score });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.session.time.updated - a.session.time.updated ||
        a.session.id.localeCompare(b.session.id),
    );
    return scored;
  }, [scopePool, trimmed, normalizedQuery]);

  const serverTitleMatches = useMemo(() => {
    if (!trimmed || serverQuery !== trimmed || !serverResults) return [] as SessionInfo[];
    const seen = new Set<string>();
    const out: SessionInfo[] = [];
    for (const raw of serverResults) {
      const s = scopeByID.get(raw.id) ?? raw;
      if (seen.has(s.id) || excluded.has(s.id)) continue;
      if (scope === "chat" && s.id !== current) continue;
      if (scope === "folder" && currentDir) {
        if ((machineOfSession(s.id) ?? self?.id ?? null) !== currentOwner) continue;
        if (!withinDirectory(s.location?.directory, currentDir)) continue;
      }
      const title = s.title ?? "Untitled session";
      const folder = folderLabel(s) ?? "";
      const dir = s.location?.directory ?? "";
      if (matchScore(trimmed, title, `${folder} ${dir}`) <= 0) continue;
      seen.add(s.id);
      out.push(s);
    }
    return out;
  }, [
    trimmed,
    serverQuery,
    serverResults,
    scopeByID,
    excluded,
    scope,
    current,
    currentDir,
    currentOwner,
    self?.id,
  ]);

  const nonSubTitle = useMemo(() => {
    const out: SessionInfo[] = [];
    const seen = new Set<string>();
    for (const m of localTitleMatches) {
      if (m.session.parentID || seen.has(m.session.id)) continue;
      seen.add(m.session.id);
      out.push(m.session);
    }
    for (const s of serverTitleMatches) {
      if (s.parentID || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push(s);
    }
    return out;
  }, [localTitleMatches, serverTitleMatches]);

  const exactSubTitle = useMemo(() => {
    const out: SessionInfo[] = [];
    const seen = new Set<string>();
    for (const m of localTitleMatches) {
      if (!m.session.parentID || !m.exact || seen.has(m.session.id)) continue;
      seen.add(m.session.id);
      out.push(m.session);
    }
    for (const s of serverTitleMatches) {
      if (!s.parentID || seen.has(s.id)) continue;
      if ((s.title ?? "").trim().toLowerCase() !== normalizedQuery) continue;
      seen.add(s.id);
      out.push(s);
    }
    return out;
  }, [localTitleMatches, serverTitleMatches, normalizedQuery]);

  const otherSubTitle = useMemo(() => {
    const out: SessionInfo[] = [];
    const seen = new Set([...nonSubTitle, ...exactSubTitle].map((s) => s.id));
    for (const m of localTitleMatches) {
      if (!m.session.parentID || m.exact || seen.has(m.session.id)) continue;
      seen.add(m.session.id);
      out.push(m.session);
    }
    return out;
  }, [localTitleMatches, nonSubTitle, exactSubTitle]);

  // ---- message results -----------------------------------------------------
  const contentSessions = useMemo(() => {
    const byID = new Map(sessions.map((s) => [s.id, s]));
    const all: Array<{ session: SessionInfo; hits: MessageHit[] }> = [];
    for (const [id, hits] of activeContentHits) {
      if (!hits || hits.length === 0) continue;
      if (!scopeByID.has(id)) continue;
      const session = byID.get(id) ?? scopeByID.get(id);
      if (!session) continue;
      all.push({ session, hits });
    }
    // Keep rows already shown stable for the same query/scope; append new ones.
    const orderKey = `${trimmed}\u0000${scope}\u0000${current ?? ""}`;
    if (messageOrderRef.current.key !== orderKey) {
      messageOrderRef.current = { key: orderKey, ids: [] };
    }
    const prevOrder = messageOrderRef.current.ids;
    const present = new Map(all.map((x) => [x.session.id, x]));
    const nextIDs: string[] = [];
    for (const id of prevOrder) if (present.has(id)) nextIDs.push(id);
    const fresh = all
      .filter((x) => !nextIDs.includes(x.session.id))
      .sort((a, b) => b.session.time.updated - a.session.time.updated || a.session.id.localeCompare(b.session.id));
    for (const x of fresh) nextIDs.push(x.session.id);
    messageOrderRef.current.ids = nextIDs;
    return nextIDs.map((id) => present.get(id)!).filter(Boolean);
  }, [activeContentHits, sessions, scopeByID, trimmed, scope, current]);

  const contentNonSub = useMemo(
    () => contentSessions.filter((x) => !x.session.parentID),
    [contentSessions],
  );
  const contentSub = useMemo(() => contentSessions.filter((x) => x.session.parentID), [contentSessions]);

  // Subagent chats only when nothing else matches or their title matches exactly.
  const hasOtherMatches =
    nonSubTitle.length > 0 || exactSubTitle.length > 0 || contentNonSub.length > 0;
  const includeSubagentFallback = !hasOtherMatches && !contentSearching;
  const titleRows = includeSubagentFallback
    ? [...nonSubTitle, ...exactSubTitle, ...otherSubTitle]
    : [...nonSubTitle, ...exactSubTitle];
  // Title-matched chats stay in "In messages" too when their messages match,
  // so their hits can still be opened/jumped to from there.
  const messageRows = includeSubagentFallback ? [...contentNonSub, ...contentSub] : contentNonSub;

  // ---- view sections -------------------------------------------------------
  const viewSections = useMemo<ViewSection[]>(() => {
    if (trimmed) {
      const out: ViewSection[] = [];
      if (titleRows.length > 0) {
        const folded = titleRows.length > TITLE_PREVIEW && !showAllTitles;
        const shown = folded ? titleRows.slice(0, TITLE_PREVIEW) : titleRows;
        out.push({
          key: "titles",
          label: "Chats",
          kind: "sessions",
          rows: shown.map((session) => ({ session, quickSlot: quickSlotOf(session.id) })),
          ...(folded ? { showAllTitles: titleRows.length } : {}),
        });
      }
      if (messageRows.length > 0) {
        out.push({
          key: "messages",
          label: "In messages",
          kind: "messages",
          rows: messageRows.map(({ session, hits }) => ({
            session,
            quickSlot: quickSlotOf(session.id),
            hits,
          })),
        });
      }
      return out;
    }

    const pool = scopePool.filter((s) => !s.parentID);
    const byID = new Map(pool.map((s) => [s.id, s]));
    const used = new Set<string>();
    const out: ViewSection[] = [];

    const pinnedRows: ViewRow[] = [];
    for (const p of pins) {
      if (excluded.has(p.sessionID)) continue;
      const s = byID.get(p.sessionID);
      if (!s || used.has(s.id)) continue;
      used.add(s.id);
      pinnedRows.push({ session: s, quickSlot: p.slot <= 9 ? p.slot : undefined });
    }
    if (pinnedRows.length > 0) {
      out.push({ key: "pinned", label: "Pinned", kind: "sessions", rows: pinnedRows });
    }

    const runningRows: ViewRow[] = [];
    for (const s of pool) {
      if (used.has(s.id)) continue;
      const st = stateByID.get(s.id);
      if (st && (st.live || st.waiting)) {
        runningRows.push({ session: s, quickSlot: quickSlotOf(s.id) });
        used.add(s.id);
      }
    }
    runningRows.sort((a, b) => {
      const aw = stateByID.get(a.session.id)?.waiting ? 1 : 0;
      const bw = stateByID.get(b.session.id)?.waiting ? 1 : 0;
      if (aw !== bw) return bw - aw;
      return b.session.time.updated - a.session.time.updated;
    });
    if (runningRows.length > 0) {
      out.push({
        key: "running",
        label: "Running and waiting for you",
        kind: "sessions",
        rows: runningRows,
      });
    }

    const rest = pool
      .filter((s) => !used.has(s.id))
      .sort((a, b) => b.time.updated - a.time.updated || a.id.localeCompare(b.id));
    const buckets = new Map<string, ViewRow[]>();
    const settledRows: ViewRow[] = [];
    const snoozedRows: ViewRow[] = [];
    for (const s of rest) {
      const st = stateByID.get(s.id);
      if (st?.snoozed) {
        snoozedRows.push({ session: s, quickSlot: quickSlotOf(s.id) });
        continue;
      }
      if (st?.settled) {
        settledRows.push({ session: s, quickSlot: quickSlotOf(s.id) });
        continue;
      }
      const label = groupLabel(s.time.updated);
      const list = buckets.get(label) ?? [];
      list.push({ session: s, quickSlot: quickSlotOf(s.id) });
      buckets.set(label, list);
    }
    for (const [label, rows] of buckets) {
      out.push({ key: `day:${label}`, label, kind: "sessions", rows });
    }
    if (settledRows.length > 0) {
      out.push({ key: "settled", label: "Settled", kind: "sessions", rows: settledRows });
    }
    if (snoozedRows.length > 0) {
      out.push({ key: "snoozed", label: "Snoozed", kind: "sessions", rows: snoozedRows });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- quickSlotOf reads pinById
  }, [trimmed, titleRows, messageRows, scopePool, pins, excluded, stateByID, pinById, showAllTitles]);

  const flat = useMemo<NavEntry[]>(() => {
    const out: NavEntry[] = [];
    for (const section of viewSections) {
      for (const row of section.rows) {
        out.push({
          key: section.kind === "messages" ? messageSessionKey(row.session.id) : sessionKey(row.session.id),
          kind: "session",
          session: row.session,
        });
        if (section.kind === "messages" && row.hits) {
          const limit = hitLimits[row.session.id] ?? HITS_PER_SESSION;
          for (const hit of row.hits.slice(0, limit)) {
            out.push({ key: hitKey(row.session.id, hit), kind: "hit", session: row.session, hit });
          }
        }
      }
      if (section.showAllTitles) out.push({ key: "show-all-titles", kind: "showAll" });
    }
    return out;
  }, [viewSections, hitLimits]);

  const indexByKey = useMemo(() => {
    const map = new Map<string, number>();
    flat.forEach((entry, i) => map.set(entry.key, i));
    return map;
  }, [flat]);

  const sel = Math.min(hi, Math.max(0, flat.length - 1));
  const selectedKey = flat[sel]?.key ?? null;

  // ---- nothing found: offer a new session in a matching known folder ------
  const folderMatch = useMemo(() => {
    if (!trimmed || viewSections.length > 0 || contentSearching) return null;
    const dirs = new Map<string, string>();
    for (const s of sessions) {
      const dir = s.location?.directory;
      if (dir) dirs.set(`${ownerKey(s.id) ?? ""}\u0000${dir}`, dir);
    }
    for (const dir of extraDirs) dirs.set(`\u0000${dir}`, dir);
    let best: { directory: string; score: number } | null = null;
    for (const dir of dirs.values()) {
      const name = dir.replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? dir;
      const score = matchScore(trimmed, name, dir);
      if (score <= 0) continue;
      if (!best || score > best.score) best = { directory: dir, score };
    }
    return best?.directory ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ownerKey closes over self.id
  }, [trimmed, viewSections, contentSearching, sessions, extraDirs, self?.id]);

  // Keep the highlighted row in view when keyboard nav moves it.
  useLayoutEffect(() => {
    if (!selectedKey) return;
    const el = document.querySelector(`[data-oc-nav-key="${CSS.escape(selectedKey)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  // ---- actions -------------------------------------------------------------
  const chooseSession = (session: SessionInfo) => {
    setError(null);
    if (mode === "split") {
      void addSplitPane(session.id).then((ok) => {
        if (ok) onClose();
        else setError("Already open in a pane, or no free slots");
      });
      return;
    }
    void selectSession(session.id);
    onClose();
  };

  const chooseHit = (session: SessionInfo, hit: MessageHit) => {
    setError(null);
    if (mode === "split") {
      void addSplitPane(session.id).then((ok) => {
        if (ok) {
          setHighlightMessage(session.id, hit.messageID, trimmed);
          onClose();
        } else {
          setError("Already open in a pane, or no free slots");
        }
      });
      return;
    }
    setHighlightMessage(session.id, hit.messageID, trimmed);
    void selectSession(session.id);
    onClose();
  };

  const startRename = (session: SessionInfo) => {
    setRenaming(session.id);
    setRenameText(session.title ?? "");
    setPendingDelete(null);
  };

  const commitRename = () => {
    if (renaming && renameText.trim()) void renameSession(renaming, renameText.trim());
    setRenaming(null);
  };

  const requestDelete = (session: SessionInfo) => {
    if (pendingDelete === session.id) {
      void deleteSession(session.id);
      setPendingDelete(null);
      return;
    }
    setPendingDelete(session.id);
  };

  // ---- keyboard ------------------------------------------------------------
  const onKeyDown = (e: ReactKeyboardEvent) => {
    const target = e.target as HTMLElement;
    const typing =
      target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
    const onControl = !!target.closest("button, a, [role='button']");

    if (renaming) {
      if (e.key === "Enter") {
        e.preventDefault();
        commitRename();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRenaming(null);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (pendingDelete) setPendingDelete(null);
      else onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHi(Math.min(sel + 1, Math.max(0, flat.length - 1)));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setHi(Math.max(sel - 1, 0));
      return;
    }
    if (e.key === "Enter") {
      if (onControl) return;
      e.preventDefault();
      const item = flat[sel];
      if (item) {
        if (item.kind === "session") chooseSession(item.session);
        else if (item.kind === "hit") chooseHit(item.session, item.hit);
        else setShowAllTitles(true);
      }
      return;
    }
    const item = flat[sel];
    // Real shortcuts that work while the search field owns focus.
    if (!onControl && e.altKey && !e.ctrlKey && !e.metaKey && item && item.kind !== "showAll") {
      if (e.code === "KeyP") {
        e.preventDefault();
        toggleSessionPin(item.session.id);
        return;
      }
      if (e.code === "KeyR") {
        e.preventDefault();
        startRename(item.session);
        return;
      }
      if (e.key === "Delete" || e.code === "Delete") {
        e.preventDefault();
        requestDelete(item.session);
        return;
      }
    }
    if (typing || onControl) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (!item || item.kind === "showAll") return;
    const session = item.session;
    if (e.key >= "1" && e.key <= "9") {
      const quick = flat.find(
        (x) => x.kind === "session" && quickSlotOf(x.session.id) === Number(e.key),
      );
      if (quick && quick.kind === "session") {
        e.preventDefault();
        chooseSession(quick.session);
      }
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "p") {
      e.preventDefault();
      toggleSessionPin(session.id);
    } else if (key === "r") {
      e.preventDefault();
      startRename(session);
    } else if (e.key === "Delete" || key === "d") {
      e.preventDefault();
      requestDelete(session);
    }
  };

  // ---- row rendering -------------------------------------------------------
  const stateDotNode = (session: SessionInfo): ReactNode => {
    const st = stateByID.get(session.id);
    if (!st) return null;
    if (st.waiting) {
      return (
        <span
          data-oc-chat-state="waiting"
          className="size-2 shrink-0 rounded-full bg-[var(--surface-warning-strong)]"
          title="Waiting for you"
          aria-label="Waiting for you"
        />
      );
    }
    if (st.live) {
      return (
        <span
          data-oc-chat-state="running"
          className="size-2 shrink-0 rounded-full bg-[var(--surface-success-strong)]"
          title="Running"
          aria-label="Running"
        />
      );
    }
    if (st.unread) {
      return (
        <span
          data-oc-chat-state="unread"
          className="size-2 shrink-0 rounded-full bg-[var(--surface-brand-base)]"
          title="Unread output"
          aria-label="Unread output"
        />
      );
    }
    return null;
  };

  const stateWordNode = (session: SessionInfo): ReactNode => {
    const st = stateByID.get(session.id);
    if (!st) return null;
    if (st.snoozed) {
      return (
        <span className="shrink-0 text-[11px]" title="Snoozed">
          snoozed
        </span>
      );
    }
    if (st.settled) {
      return (
        <span className="shrink-0 text-[11px]" title="Settled">
          settled
        </span>
      );
    }
    return null;
  };

  const subtitleNode = (session: SessionInfo): ReactNode => {
    const folder = folderNameOf(session, home);
    const machine = machineNameOf(session);
    return (
      <>
        <Highlight text={folder} query={trimmed} />
        {machine ? ` · ${machine}` : ""} · {timeAgo(session.time.updated)}
      </>
    );
  };

  const renderActions = (session: SessionInfo, pinned: boolean, confirming: boolean) => {
    if (confirming) {
      return (
        <span className="flex items-center gap-0.5">
          <button
            type="button"
            data-oc-chatfinder-confirm-delete
            onClick={() => requestDelete(session)}
            className="inline-flex h-7 cursor-pointer items-center rounded-md px-1.5 text-[11px] text-[var(--surface-critical-strong)] transition-colors hover:bg-[var(--surface-base-hover)] max-sm:min-h-10 max-sm:px-2.5"
          >
            Delete?
          </button>
          <FinderIconButton label="Cancel delete" onClick={() => setPendingDelete(null)}>
            <X className="size-3.5" />
          </FinderIconButton>
        </span>
      );
    }
    return (
      <span className="flex items-center gap-0.5">
        <span className="hidden items-center gap-0.5 sm:flex">
          <FinderIconButton
            label={pinned ? "Unpin chat" : "Pin chat"}
            dataOc="chat-pin"
            onClick={() => toggleSessionPin(session.id)}
          >
            {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
          </FinderIconButton>
          <FinderIconButton label="Rename chat" dataOc="chat-rename" onClick={() => startRename(session)}>
            <Pencil className="size-3.5" />
          </FinderIconButton>
          <FinderIconButton label="Delete chat" dataOc="chat-delete" onClick={() => requestDelete(session)}>
            <Trash2 className="size-3.5" />
          </FinderIconButton>
        </span>
        <span className="sm:hidden">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Chat actions"
                title="Actions"
                className="flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] max-sm:size-10"
              >
                <MoreHorizontal className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuItem onSelect={() => toggleSessionPin(session.id)}>
                {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                <span>{pinned ? "Unpin" : "Pin"}</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => startRename(session)}>
                <Pencil className="size-3.5" />
                <span>Rename</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => requestDelete(session)}>
                <Trash2 className="size-3.5" />
                <span>Delete</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </span>
    );
  };

  const renderSessionRow = (row: ViewRow, navKey = sessionKey(row.session.id)) => {
    const s = row.session;
    const pinned = pinById.has(s.id);
    const isRenaming = renaming === s.id;
    const key = navKey;
    const index = indexByKey.get(key) ?? -1;
    const highlighted = index >= 0 && index === sel;
    const confirming = pendingDelete === s.id;
    return (
      <div key={key} className="contents">
        <FinderRow
          dataOc={s.id}
          titleAttr={s.location?.directory ?? s.title ?? undefined}
          selected={highlighted}
          onHover={index >= 0 ? () => setHi(index) : undefined}
          onSelect={isRenaming ? undefined : () => chooseSession(s)}
          icon={stateDotNode(s) ?? <span className="size-2" aria-hidden />}
          title={
            isRenaming ? (
              <input
                value={renameText}
                autoFocus
                aria-label="Rename chat"
                onChange={(e) => setRenameText(e.target.value)}
                onBlur={commitRename}
                onClick={(e) => e.stopPropagation()}
                className="w-full rounded border border-[var(--border-selected)] bg-[var(--input-base)] px-1.5 py-0.5 text-xs text-[var(--text-strong)] outline-none"
              />
            ) : (
              <Highlight text={s.title || "Untitled session"} query={trimmed} />
            )
          }
          subtitle={subtitleNode(s)}
          trailing={
            row.quickSlot !== undefined || stateWordNode(s) ? (
              <>
                {row.quickSlot !== undefined ? (
                  <span
                    data-oc-chat-quick-slot={row.quickSlot}
                    className="font-mono text-[10px] text-[var(--text-weak)]"
                    title={`Quick slot ${row.quickSlot}`}
                  >
                    {row.quickSlot}
                  </span>
                ) : null}
                {stateWordNode(s)}
              </>
            ) : undefined
          }
          actions={
            isRenaming
              ? undefined
              : renderActions(s, pinned, confirming)
          }
        />
      </div>
    );
  };

  const renderShowAllRow = (count: number) => {
    const key = "show-all-titles";
    const index = indexByKey.get(key) ?? -1;
    const highlighted = index >= 0 && index === sel;
    return (
      <FinderRow
        key={key}
        dataOc="chat-show-all"
        selected={highlighted}
        onHover={index >= 0 ? () => setHi(index) : undefined}
        onSelect={() => setShowAllTitles(true)}
        icon={<span className="size-2" aria-hidden />}
        title={
          <span className="text-[var(--text-weak)]">Show all {count} chats</span>
        }
      />
    );
  };

  const renderMessageRow = (row: ViewRow) => {
    const s = row.session;
    const hits = row.hits ?? [];
    const limit = hitLimits[s.id] ?? HITS_PER_SESSION;
    const shown = hits.slice(0, limit);
    return (
      <div key={`msg:${s.id}`} data-oc-search-session={s.id}>
        {renderSessionRow(row, messageSessionKey(s.id))}
        <div className="mb-1 ml-5 border-l border-[var(--border-weak-base)] pl-2">
          {shown.map((hit) => {
            const key = hitKey(s.id, hit);
            const index = indexByKey.get(key) ?? -1;
            const highlighted = index >= 0 && index === sel;
            return (
              <button
                key={hit.messageID}
                type="button"
                data-oc-nav-key={key}
                data-oc-search-hit
                data-selected={highlighted ? "true" : undefined}
                onMouseMove={index >= 0 ? () => setHi(index) : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  chooseHit(s, hit);
                }}
                title="Open chat at this message"
                className={`block w-full min-w-0 cursor-pointer rounded-md px-2 py-1 text-left text-xs leading-relaxed transition-colors max-sm:min-h-10 ${
                  highlighted
                    ? "bg-[var(--surface-raised-base-active)] text-[var(--text-strong)]"
                    : "text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
                }`}
              >
                <span className="line-clamp-2">
                  <Highlight text={hit.snippet} query={trimmed} />
                </span>
              </button>
            );
          })}
          {hits.length > limit && (
            <button
              type="button"
              data-oc-search-more
              onClick={(e) => {
                e.stopPropagation();
                setHitLimits((prev) => ({
                  ...prev,
                  [s.id]: (prev[s.id] ?? HITS_PER_SESSION) + HITS_STEP,
                }));
              }}
              className="w-fit cursor-pointer rounded-md px-2 py-1 text-[11px] text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
            >
              Show more (+{Math.min(HITS_STEP, hits.length - limit)})
            </button>
          )}
          {activeTruncated.has(s.id) && (
            <p data-oc-search-truncated className="px-2 text-[10px] text-[var(--surface-warning-strong)]">
              Older messages were not searched in this chat.
            </p>
          )}
        </div>
      </div>
    );
  };

  const hasResults = viewSections.length > 0;
  const showSkeleton = !!trimmed && trimmed.length >= SEARCH_MIN && !hasResults && contentSearching;
  const title = mode === "split" ? "Open beside this chat" : "Find a chat";
  const placeholder = mode === "split" ? "Search chats and messages to open beside this chat" : "Find a chat";

  const scopes: Array<{ id: ChatFinderScope; label: string; disabled: boolean; title?: string }> = [
    { id: "all", label: "All", disabled: false, title: "All projects and paired machines" },
    {
      id: "folder",
      label: "This folder",
      disabled: !canScopeFolder,
      title: canScopeFolder ? currentDir ?? undefined : "No folder in the current chat",
    },
    {
      id: "chat",
      label: "This chat",
      disabled: !canScopeChat,
      title: canScopeChat ? "Search only inside this chat" : "No open chat to search",
    },
  ];

  return (
    <FinderDialog
      open={open}
      onClose={onClose}
      title={title}
      placeholder={placeholder}
      query={query}
      onQueryChange={setQuery}
      onKeyDown={onKeyDown}
      inputRef={inputRef}
      anchor="chat-finder"
      hints={
        mode === "split"
          ? ["↑↓ move", "↵ open beside", "Alt+P pin · Alt+R rename · Alt+Delete delete", "esc close"]
          : ["↑↓ move", "↵ open", "Alt+P pin · Alt+R rename · Alt+Delete delete", "esc close"]
      }
      top={
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div
            data-oc-chat-finder-scope
            role="group"
            aria-label="Search in"
            className="flex min-w-0 items-center gap-0.5 rounded-md bg-[var(--surface-base)] p-0.5"
          >
            {scopes.map((item) => {
              const active = scope === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-oc-chat-scope={item.id}
                  {...(item.id === "chat" ? { "data-oc-search-this-session": "" } : {})}
                  aria-pressed={active}
                  disabled={item.disabled}
                  title={item.title}
                  onClick={() => setScope(item.id)}
                  className={`cursor-pointer rounded px-2 py-1 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40 max-sm:min-h-10 ${
                    active
                      ? "bg-[var(--surface-raised-base)] text-[var(--text-strong)]"
                      : "text-[var(--text-weak)] hover:text-[var(--text-strong)]"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          {mode === "split" && (
            <span className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-weaker)]">
              <SquareSplitHorizontal className="size-3.5" />
              open beside this chat
            </span>
          )}
        </div>
      }
      bottom={
        folderMatch || error || onStartNew ? (
          <div className="flex flex-col gap-1">
            {folderMatch ? (
              <button
                type="button"
                data-oc-chatfinder-start-folder
                onClick={() => {
                  openFolderPicker({ query: trimmed });
                  onClose();
                }}
                className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text-strong)] transition-colors hover:bg-[var(--surface-base-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-sm:min-h-11"
              >
                <FolderOpen className="size-3.5 shrink-0 text-[var(--text-weaker)]" />
                <span className="min-w-0 flex-1 truncate">
                  Start a new session in {workspaceName(folderMatch, home)}
                </span>
              </button>
            ) : null}
            {onStartNew ? (
              <button
                type="button"
                data-oc-split-start-new
                onClick={onStartNew}
                className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text-weak)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-sm:min-h-11"
              >
                <SquareSplitHorizontal className="size-3.5 shrink-0 text-[var(--text-weaker)]" />
                <span className="min-w-0 flex-1 truncate">Start a new session beside this chat…</span>
              </button>
            ) : null}
            {error ? <p className="px-2 text-xs text-[var(--surface-critical-strong)]">{error}</p> : null}
          </div>
        ) : undefined
      }
    >
      <div data-oc-session-list-dialog className="contents">
        {activeTruncated.size > 0 && scope !== "chat" && (
          <p
            data-oc-search-truncated-global
            className="px-2.5 pb-1 text-[10px] text-[var(--surface-warning-strong)]"
          >
            Older messages in {activeTruncated.size}{" "}
            {activeTruncated.size === 1 ? "chat was" : "chats were"} not searched.
          </p>
        )}

        {showSkeleton ? (
          <FinderSkeleton rows={4} />
        ) : hasResults ? (
          viewSections.map((section) => (
            <FinderSection key={section.key} label={section.label}>
              {section.kind === "messages" ? (
                section.rows.map(renderMessageRow)
              ) : (
                <>
                  {section.rows.map((row) => renderSessionRow(row))}
                  {section.showAllTitles ? renderShowAllRow(section.showAllTitles) : null}
                </>
              )}
            </FinderSection>
          ))
        ) : trimmed ? (
          <FinderMessage>
            No chats or messages match “{trimmed}”.
            {!folderMatch ? " Try another word." : ""}
          </FinderMessage>
        ) : (
          <FinderMessage>No chats yet.</FinderMessage>
        )}
      </div>
    </FinderDialog>
  );
}
