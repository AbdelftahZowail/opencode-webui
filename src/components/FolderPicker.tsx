import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ArrowLeft,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderOpen,
  GitBranch,
  History,
  Laptop,
  Monitor,
} from "lucide-react";
import { api, type FsEntry, type ProjectInfo, type WorktreeDirectory } from "../api/client";
import type { SessionInfo } from "../api/types";
import { autoRegister } from "../extensions/registry";
import {
  contractHome,
  expandHome,
  isDirectoryQuery,
  lastSegment,
  normalizePath,
  resolveDirectory,
} from "../lib/dirRecents";
import {
  formatSince,
  isMachineUsable,
  machineOfSession,
  machineOfflineInfo,
  newSessionMachine,
  setNewSessionMachine,
  useMachines,
  type Machine,
} from "../lib/machines";
import { findHome } from "../lib/workspaces";
import { useStore } from "../store";
import { Button } from "./ui/button";
import { timeAgo } from "./ui";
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

export type FolderPickerMode = "new" | "move" | "split";

export interface FolderPickerProps {
  open: boolean;
  /** "new" (default), "move" (/cd, /move), or "split" (new chat in a split). */
  mode?: FolderPickerMode;
  /** Initial search text (a pasted path, filter, or chatfind's folder name). */
  query?: string;
  /** Starting folder (browse start + relative path base). */
  directory?: string | null;
  /** Explicit starting machine (null = this machine; absent = remembered). */
  machine?: string | null;
  /** Session being moved (move mode). */
  sessionID?: string | null;
  onPick: (directory: string, machine: string | null) => void | Promise<void>;
  onClose: () => void;
}

interface Tab {
  id: string | null;
  name: string;
  machine: Machine | null;
  usable: boolean;
  offlineText: string;
  home: string | undefined;
}

interface FolderStat {
  directory: string;
  count: number;
  lastUsed: number;
}

interface ProjectEntry {
  status: "loading" | "ready" | "error";
  list: ProjectInfo[];
  error?: string;
}

interface WorktreeEntry {
  status: "loading" | "ready";
  list: WorktreeDirectory[];
}

interface BrowseState {
  status: "idle" | "loading" | "ready" | "error";
  entries: FsEntry[];
  error?: string;
  isGit?: boolean;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function withTimeout<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("request timed out"));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function mkey(id: string | null | undefined): string {
  return id ?? "";
}

function looksLikePath(query: string): boolean {
  const raw = query.trim();
  if (!raw) return false;
  if (isDirectoryQuery(raw)) return true;
  return /[/\\]/.test(raw) && !/\s/.test(raw);
}

function resolveEntryPath(raw: string, base?: string): string {
  const p = (raw ?? "").trim();
  if (!p) return "";
  if (p.startsWith("/")) return normalizePath(p);
  if (p.startsWith("~")) return normalizePath(expandHome(p, base));
  if (base) return normalizePath(`${base.replace(/\/+$/, "")}/${p}`);
  return normalizePath(p);
}

function parentPath(dir: string): string {
  const n = normalizePath(dir);
  if (n === "/" || !n) return "/";
  const idx = n.lastIndexOf("/");
  if (idx <= 0) return "/";
  return n.slice(0, idx);
}

/** Row label for a folder: the home folder is always shown as "Home". */
function folderTitle(dir: string, home?: string): string {
  const norm = normalizePath(dir);
  if (home && norm === normalizePath(home)) return "Home";
  return lastSegment(norm) || norm;
}

function breadcrumbParts(dir: string, home?: string): { label: string; path: string }[] {
  const norm = normalizePath(dir);
  const h = home ? normalizePath(home) : "";
  if (h && (norm === h || norm.startsWith(`${h}/`))) {
    const parts = [{ label: "~", path: h }];
    if (norm !== h) {
      let acc = h;
      for (const seg of norm.slice(h.length + 1).split("/").filter(Boolean)) {
        acc = `${acc}/${seg}`;
        parts.push({ label: seg, path: acc });
      }
    }
    return parts;
  }
  const parts = [{ label: "/", path: "/" }];
  let acc = "";
  for (const seg of norm.split("/").filter(Boolean)) {
    acc = `${acc}/${seg}`;
    parts.push({ label: seg, path: acc });
  }
  return parts;
}

/**
 * Wave 6 — the ONE folder picker: new chat, /cd //move, split, /open /project.
 *
 * Two views in one dialog with one search field:
 *   a) Folders: recent folders (from chats), projects without chats + their
 *      worktrees (folded over 3), live disk search after ~200ms, pasted paths
 *      first, matches on other paired machines last, and a Browse row/button.
 *   b) Browse: breadcrumb + up, one click/Enter enters a folder, typing filters
 *      it, Backspace-on-empty / Alt+Up goes up, hidden toggle, fixed "Start
 *      here: <folder>" button (Ctrl/Cmd+Enter).
 *
 * Target: `folder.picker` (mounted by FolderPickerHost in App.tsx).
 */
export function FolderPicker({
  open,
  mode = "new",
  query: initialQuery,
  directory,
  machine,
  onPick,
  onClose,
}: FolderPickerProps) {
  const { self, machines, paired } = useMachines();
  const sessions = useStore((s) => s.sessions);

  const normalizeMachine = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    if (self && raw === self.id) return null;
    return raw;
  };

  const [selectedMachine, setSelectedMachine] = useState<string | null>(() => {
    const raw =
      machine !== undefined
        ? machine
        : mode === "new" || mode === "split"
          ? newSessionMachine()
          : null;
    return normalizeMachine(raw);
  });
  const initialMachineRef = useRef<string | null>(selectedMachine);
  const [query, setQuery] = useState(initialQuery ?? "");
  const [view, setView] = useState<"folders" | "browse">("folders");
  const [browseDir, setBrowseDir] = useState<string | null>(() =>
    directory ? normalizePath(directory) : null,
  );
  const [browseState, setBrowseState] = useState<BrowseState>({ status: "idle", entries: [] });
  const [showHidden, setShowHidden] = useState(false);
  const [expandedWorktrees, setExpandedWorktrees] = useState<Set<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pathCheck, setPathCheck] = useState<{
    path: string;
    status: "checking" | "valid" | "error";
    error?: string;
  } | null>(null);
  const [diskState, setDiskState] = useState<{
    status: "idle" | "loading" | "ready" | "error";
    entries: FsEntry[];
    error?: string;
  }>({ status: "idle", entries: [] });

  const [projectsVersion, setProjectsVersion] = useState(0);
  const [worktreesVersion, setWorktreesVersion] = useState(0);
  const projectsRef = useRef<Record<string, ProjectEntry>>({});
  const worktreesRef = useRef<Record<string, WorktreeEntry>>({});
  const aliveRef = useRef(true);
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Keep the selected machine valid as pairing/self arrives or changes.
  useEffect(() => {
    if (!paired) {
      if (selectedMachine !== null) setSelectedMachine(null);
      return;
    }
    if (
      selectedMachine &&
      (selectedMachine === self?.id || !machines.some((m) => m.id === selectedMachine))
    ) {
      setSelectedMachine(null);
    }
  }, [paired, self?.id, machines, selectedMachine]);

  const tabs = useMemo<Tab[]>(() => {
    const local: Tab = {
      id: null,
      name: self?.name ?? "This machine",
      machine: self ?? null,
      usable: true,
      offlineText: "",
      home: self?.home ? normalizePath(self.home) : undefined,
    };
    if (!paired) return [local];
    const out: Tab[] = [local];
    for (const m of machines) {
      const usable = isMachineUsable(m);
      const info = machineOfflineInfo(m);
      const reason = info
        ? `${info.text}${info.since ? ` · last seen ${formatSince(info.since)}` : ""}`
        : usable
          ? ""
          : "machine not reachable";
      out.push({
        id: m.id,
        name: m.name,
        machine: m,
        usable,
        offlineText: reason,
        home: m.home ? normalizePath(m.home) : undefined,
      });
    }
    return out;
  }, [paired, self, machines]);

  const selectedTab = tabs.find((t) => t.id === selectedMachine) ?? tabs[0]!;
  const targetMachine = selectedTab.id;
  const machineUsable = selectedTab.usable;
  const machineLocked = mode === "move";
  const lockedMachine = normalizeMachine(machine);

  const ownerOf = (session: SessionInfo): string | null => {
    const owner = machineOfSession(session.id);
    if (owner !== undefined) return owner;
    if (session.machine && (!self || session.machine !== self.id)) return session.machine;
    return null;
  };

  const machineSessions = useMemo(() => {
    if (!paired) return sessions.filter((s) => !s.machine || s.machine === self?.id);
    return sessions.filter((s) => ownerOf(s) === targetMachine);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ownerOf closes over self.id
  }, [sessions, paired, targetMachine, self?.id]);

  const selectedChats = useMemo(
    () => machineSessions.filter((s) => !s.parentID && !!s.location?.directory),
    [machineSessions],
  );

  const home = useMemo(() => {
    const machineHome = selectedTab.home;
    const dirs = machineSessions.map((s) => s.location?.directory);
    const sessionHome = findHome(dirs);
    const underMachineHome =
      !!machineHome &&
      dirs.some((d) => !!d && (d === machineHome || d.startsWith(`${machineHome}/`)));
    if (machineHome && (underMachineHome || !sessionHome)) return normalizePath(machineHome);
    if (sessionHome) return normalizePath(sessionHome);
    return machineHome ? normalizePath(machineHome) : findHome(sessions.map((s) => s.location?.directory));
  }, [selectedTab.home, machineSessions, sessions]);

  const homeForMachine = (id: string | null): string | undefined => {
    const tab = tabs.find((t) => t.id === id);
    if (tab?.home) return normalizePath(tab.home);
    const found = findHome(
      sessions
        .filter((s) => !paired || ownerOf(s) === id)
        .map((s) => s.location?.directory),
    );
    return found ? normalizePath(found) : undefined;
  };

  const recentFolders = useMemo<FolderStat[]>(() => {
    const map = new Map<string, FolderStat>();
    for (const s of selectedChats) {
      const raw = s.location?.directory;
      if (!raw) continue;
      const dir = normalizePath(raw);
      if (!dir) continue;
      const cur = map.get(dir) ?? { directory: dir, count: 0, lastUsed: 0 };
      cur.count += 1;
      cur.lastUsed = Math.max(cur.lastUsed, s.time?.updated ?? 0);
      map.set(dir, cur);
    }
    return [...map.values()].sort((a, b) => b.lastUsed - a.lastUsed);
  }, [selectedChats]);

  const recentSet = useMemo(
    () => new Set(recentFolders.map((f) => normalizePath(f.directory))),
    [recentFolders],
  );

  const chatDirs = useMemo(() => {
    const set = new Set<string>();
    for (const s of selectedChats) {
      const d = s.location?.directory;
      if (d) set.add(normalizePath(d));
    }
    return set;
  }, [selectedChats]);

  const pKey = mkey(targetMachine);

  // Projects for the selected machine — cached per machine for this dialog.
  useEffect(() => {
    if (!open || !machineUsable) return;
    if (projectsRef.current[pKey]) return;
    projectsRef.current[pKey] = { status: "loading", list: [] };
    setProjectsVersion((v) => v + 1);
    void withTimeout(api.projectList(targetMachine))
      .then((list) => {
        const clean = (Array.isArray(list) ? list : []).filter((p) => !!p.directory);
        projectsRef.current[pKey] = { status: "ready", list: clean };
        if (aliveRef.current) setProjectsVersion((v) => v + 1);
      })
      .catch((err) => {
        projectsRef.current[pKey] = { status: "error", list: [], error: errText(err) };
        if (aliveRef.current) setProjectsVersion((v) => v + 1);
      });
  }, [open, machineUsable, pKey, targetMachine]);

  const projectEntry = projectsRef.current[pKey];

  // Worktrees per displayed project (cached; failures quietly mean none).
  useEffect(() => {
    if (!open || !machineUsable) return;
    const pe = projectsRef.current[pKey];
    if (!pe || pe.status !== "ready") return;
    for (const p of pe.list) {
      if (!p.directory) continue;
      const dir = normalizePath(p.directory);
      const wkey = `${pKey}\u0000${dir}`;
      if (worktreesRef.current[wkey]) continue;
      worktreesRef.current[wkey] = { status: "loading", list: [] };
      void withTimeout(api.worktreeList({ directory: dir, machine: targetMachine }))
        .then((list) => {
          worktreesRef.current[wkey] = {
            status: "ready",
            list: (Array.isArray(list) ? list : []).filter((w) => w.directory),
          };
          if (aliveRef.current) setWorktreesVersion((v) => v + 1);
        })
        .catch(() => {
          worktreesRef.current[wkey] = { status: "ready", list: [] };
          if (aliveRef.current) setWorktreesVersion((v) => v + 1);
        });
    }
  }, [open, machineUsable, targetMachine, pKey, projectsVersion]);

  // The request's starting folder only belongs to its own machine; another
  // machine tab starts from that machine's home instead.
  const startDirectory =
    targetMachine === initialMachineRef.current && directory ? normalizePath(directory) : null;

  // Pasted path candidate: shown as the first row and validated quietly.
  const rawQuery = query.trim();
  const pathLike = looksLikePath(rawQuery);
  const resolvedPath = useMemo(
    () =>
      pathLike
        ? resolveDirectory(rawQuery, { home, base: startDirectory ?? home })
        : "",
    [pathLike, rawQuery, home, startDirectory],
  );

  useEffect(() => {
    if (!open || !pathLike || !resolvedPath || !resolvedPath.startsWith("/") || !machineUsable) {
      setPathCheck(null);
      return;
    }
    setPathCheck({ path: resolvedPath, status: "checking" });
    let cancelled = false;
    const timer = setTimeout(() => {
      void withTimeout(api.fsList({ location: resolvedPath, machine: targetMachine }))
        .then(() => {
          if (!cancelled) setPathCheck({ path: resolvedPath, status: "valid" });
        })
        .catch((err) => {
          if (cancelled) return;
          const msg = errText(err);
          const missing = /ENOENT|not found|no such|404/i.test(msg);
          setPathCheck({
            path: resolvedPath,
            status: "error",
            error: missing ? "This folder does not exist." : `Cannot open this folder: ${msg}`,
          });
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, pathLike, resolvedPath, machineUsable, targetMachine]);

  // Disk search from the home folder after ~200ms (folders view only).
  useEffect(() => {
    if (!open || view !== "folders" || !machineUsable) {
      setDiskState({ status: "idle", entries: [] });
      return;
    }
    const q = query.trim();
    if (!q || pathLike) {
      setDiskState({ status: "idle", entries: [] });
      return;
    }
    setDiskState({ status: "idle", entries: [] });
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      setDiskState({ status: "loading", entries: [] });
      void withTimeout(
        api.fsFind(q, {
          type: "directory",
          location: home || undefined,
          limit: 24,
          machine: targetMachine,
        }),
      )
        .then((res) => {
          if (cancelled) return;
          const entries = (res.data ?? []).filter((e) => e.type === "directory");
          setDiskState({ status: "ready", entries });
        })
        .catch((err) => {
          if (cancelled) return;
          setDiskState({ status: "error", entries: [], error: errText(err) });
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, view, query, pathLike, home, machineUsable, targetMachine]);

  // Browse listing for the current folder.
  useEffect(() => {
    if (!open || view !== "browse" || !machineUsable || !browseDir) {
      setBrowseState({ status: "idle", entries: [] });
      return;
    }
    let cancelled = false;
    setBrowseState({ status: "loading", entries: [] });
    const dir = browseDir;
    void withTimeout(api.fsList({ location: dir, machine: targetMachine }))
      .then((res) => {
        if (cancelled) return;
        const raw = res.data ?? [];
        const isGit = raw.some((e) => lastSegment(e.path) === ".git");
        const entries = raw
          .filter((e) => e.type === "directory")
          .map((e) => ({ ...e, path: resolveEntryPath(e.path, dir) }))
          .filter((e) => !!e.path);
        setBrowseState({ status: "ready", entries, isGit });
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = errText(err);
        const missing = /ENOENT|not found|no such|404/i.test(msg);
        setBrowseState({
          status: "error",
          entries: [],
          error: missing ? "This folder does not exist." : `Cannot open this folder: ${msg}`,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [open, view, browseDir, machineUsable, targetMachine]);

  // Reset selection when the view/machine/query changes, and clear transient errors.
  useEffect(() => {
    setActiveId(null);
    setActionError(null);
  }, [view, targetMachine, query]);

  useEffect(() => {
    if (!open) return;
    const el = document.querySelector("[data-oc-folder-picker] [data-oc-finder-body]");
    if (el) el.scrollTop = 0;
  }, [open, view, browseDir]);

  // Phone: keep the current folder (the end of the breadcrumb) in view.
  useEffect(() => {
    if (view !== "browse") return;
    const el = breadcrumbRef.current;
    if (!el) return;
    const keepEnd = () => {
      el.scrollLeft = el.scrollWidth;
    };
    const raf = requestAnimationFrame(keepEnd);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(keepEnd) : null;
    ro?.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [view, browseDir, targetMachine]);

  // --- derived: folders view ------------------------------------------------

  const pathError =
    pathCheck && pathCheck.path === resolvedPath && pathCheck.status === "error"
      ? pathCheck.error
      : null;
  const pathRow =
    pathLike && resolvedPath && resolvedPath.startsWith("/") && !pathError
      ? {
          id: `path:${resolvedPath}`,
          dir: resolvedPath,
          name: folderTitle(resolvedPath, home),
          subtitle: contractHome(resolvedPath, home),
        }
      : null;
  const browseStartDir = pathRow?.dir ?? startDirectory ?? home ?? undefined;

  const recentRows = useMemo(() => {
    const rows = recentFolders
      .map((f) => {
        const name = folderTitle(f.directory, home);
        const score = rawQuery ? matchScore(rawQuery, name, f.directory) : 1;
        return { ...f, id: `recent:${f.directory}`, name, score };
      })
      .filter((r) => r.score > 0);
    if (rawQuery) rows.sort((a, b) => b.score - a.score || b.lastUsed - a.lastUsed);
    return rows;
  }, [recentFolders, rawQuery, home]);

  const projects = useMemo(
    () =>
      projectEntry?.status === "ready"
        ? projectEntry.list.filter((p): p is ProjectInfo & { directory: string } => !!p.directory)
        : [],
    [projectEntry, projectsVersion],
  );

  const projectRows = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{
      id: string;
      project: ProjectInfo;
      dir: string;
      name: string;
      score: number;
      worktrees: Array<{ id: string; directory: string; name: string; strategy?: string; score: number }>;
      hiddenWorktrees: number;
      expanded: boolean;
    }> = [];
    for (const p of projects) {
      const dir = normalizePath(p.directory);
      if (!dir || seen.has(dir) || recentSet.has(dir)) continue;
      seen.add(dir);
      const name = folderTitle(dir, home) || p.id;
      const score = rawQuery ? matchScore(rawQuery, name, dir) : 1;
      if (score <= 0) continue;
      const wkey = `${pKey}\u0000${dir}`;
      const wentry = worktreesRef.current[wkey];
      const allWt =
        wentry?.status === "ready"
          ? (wentry.list ?? [])
              .filter((w) => !!w.directory)
              .map((w) => {
                const wd = normalizePath(w.directory);
                const wname = folderTitle(wd, home);
                return {
                  id: `worktree:${wd}`,
                  directory: wd,
                  name: wname,
                  strategy: w.strategy,
                  score: rawQuery ? matchScore(rawQuery, wname, wd) : 1,
                };
              })
              .filter((w) => w.score > 0)
          : [];
      const expanded = expandedWorktrees.has(dir);
      const visible = rawQuery ? allWt : expanded ? allWt : allWt.slice(0, 3);
      const hiddenWorktrees = rawQuery ? 0 : Math.max(0, allWt.length - visible.length);
      out.push({
        id: `project:${dir}`,
        project: p,
        dir,
        name,
        score,
        worktrees: visible,
        hiddenWorktrees,
        expanded,
      });
    }
    if (rawQuery) out.sort((a, b) => b.score - a.score);
    return out;
    // worktreesVersion + expandedWorktrees trigger recompute from the ref caches
  }, [projects, recentSet, rawQuery, pKey, worktreesVersion, expandedWorktrees, home]);

  const diskRows = useMemo(() => {
    if (!rawQuery || diskState.status !== "ready") return [];
    const seen = new Set<string>(recentSet);
    for (const p of projects) {
      const dir = normalizePath(p.directory);
      if (dir) seen.add(dir);
    }
    const out: Array<{ id: string; dir: string; name: string; score: number }> = [];
    for (const e of diskState.entries) {
      const dir = resolveEntryPath(e.path, home);
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      const name = folderTitle(dir, home);
      const score = matchScore(rawQuery, name, dir);
      if (score <= 0) continue;
      out.push({ id: `disk:${dir}`, dir, name, score });
    }
    out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return out.slice(0, 20);
  }, [rawQuery, diskState, recentSet, projects, home, worktreesVersion]);

  const otherMachineRows = useMemo(() => {
    if (!rawQuery || !paired) return [];
    const out: Array<{
      id: string;
      dir: string;
      name: string;
      machine: string;
      machineName: string;
      otherHome?: string;
      count: number;
      lastUsed: number;
      score: number;
    }> = [];
    for (const tab of tabs) {
      if (tab.id === targetMachine || !tab.usable) continue;
      const map = new Map<string, FolderStat>();
      for (const s of sessions) {
        if (s.parentID || !s.location?.directory) continue;
        if (ownerOf(s) !== tab.id) continue;
        const dir = normalizePath(s.location.directory);
        if (!dir) continue;
        const cur = map.get(dir) ?? { directory: dir, count: 0, lastUsed: 0 };
        cur.count += 1;
        cur.lastUsed = Math.max(cur.lastUsed, s.time?.updated ?? 0);
        map.set(dir, cur);
      }
      const otherHome = homeForMachine(tab.id);
      for (const f of map.values()) {
        const name = folderTitle(f.directory, otherHome);
        const score = matchScore(rawQuery, name, f.directory);
        if (score <= 0) continue;
        out.push({
          id: `other:${tab.id}:${f.directory}`,
          dir: f.directory,
          name,
          machine: tab.id!,
          machineName: tab.name,
          otherHome,
          count: f.count,
          lastUsed: f.lastUsed,
          score,
        });
      }
    }
    out.sort((a, b) => b.score - a.score || b.lastUsed - a.lastUsed);
    return out.slice(0, 12);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ownerOf closes over self.id
  }, [rawQuery, paired, tabs, targetMachine, sessions, self?.id]);

  // Browse entries (hidden filtered; typed query filters in place).
  const browseChildren = useMemo(() => {
    if (browseState.status !== "ready") return [];
    const items = browseState.entries
      .map((entry) => {
        const rawName = lastSegment(entry.path) || entry.path;
        return {
          entry,
          rawName,
          name: showHidden || !rawName.startsWith(".") ? folderTitle(entry.path, home) : rawName,
        };
      })
      .filter(({ rawName }) => showHidden || !rawName.startsWith("."))
      .map(({ entry, name, rawName }) => ({
        entry,
        rawName,
        name,
        score: rawQuery ? matchScore(rawQuery, name, entry.path) : 1,
      }))
      .filter((r) => r.score > 0);
    if (rawQuery) items.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    else items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return items;
  }, [browseState, showHidden, rawQuery, home]);

  // Known git folders (projects + worktrees cached for this machine) for marks.
  const knownGitDirs = useMemo(() => {
    const set = new Set<string>();
    for (const p of projects) {
      const dir = normalizePath(p.directory);
      if (dir) set.add(dir);
      const wentry = worktreesRef.current[`${pKey}\u0000${dir}`];
      if (wentry?.status === "ready") {
        for (const w of wentry.list ?? []) if (w.directory) set.add(normalizePath(w.directory));
      }
    }
    return set;
  }, [projects, pKey, worktreesVersion]);

  // --- actions --------------------------------------------------------------

  async function choose(dir: string, machineId: string | null) {
    if (busy || !dir) return;
    setBusy(true);
    setActionError(null);
    try {
      await onPick(dir, machineId);
      onClose();
    } catch (err) {
      setActionError(errText(err));
      setBusy(false);
    }
  }

  function changeMachine(id: string | null) {
    if (machineLocked && id !== lockedMachine) return;
    setSelectedMachine(id);
    setActiveId(null);
    setActionError(null);
    if (mode === "new") setNewSessionMachine(id);
    if (view === "browse") {
      const h = homeForMachine(id);
      setBrowseDir(h ?? null);
      setQuery("");
    }
  }

  function startBrowse(dir: string | null | undefined, machineId: string | null) {
    const target = dir ? normalizePath(dir) : homeForMachine(machineId);
    if (targetMachine !== machineId) changeMachine(machineId);
    setView("browse");
    setQuery("");
    setShowHidden(false);
    setActiveId(null);
    setActionError(null);
    setBrowseDir(target ? normalizePath(target) : null);
  }

  function goUp() {
    if (!browseDir || browseDir === "/") return;
    setBrowseDir(parentPath(browseDir));
    setActiveId(null);
    setQuery("");
  }

  function goToDir(dir: string) {
    setBrowseDir(normalizePath(dir));
    setActiveId(null);
    setQuery("");
  }

  function enterFolder(path: string) {
    setBrowseDir(normalizePath(path));
    setActiveId(null);
    setQuery("");
  }

  function toggleWorktrees(dir: string) {
    setExpandedWorktrees((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });
  }

  async function confirmBrowse() {
    if (!browseDir || !machineUsable) return;
    await choose(browseDir, targetMachine);
  }

  // --- keyboard -------------------------------------------------------------

  type NavRow = { id: string; run: () => void };
  const navRows: NavRow[] = [];
  if (machineUsable) {
    if (pathRow) {
      const { id, dir } = pathRow;
      navRows.push({ id, run: () => void choose(dir, targetMachine) });
    }
    for (const r of recentRows) {
      navRows.push({ id: r.id, run: () => void choose(r.directory, targetMachine) });
    }
    for (const p of projectRows) {
      navRows.push({ id: p.id, run: () => void choose(p.dir, targetMachine) });
      for (const w of p.worktrees) {
        navRows.push({ id: w.id, run: () => void choose(w.directory, targetMachine) });
      }
      if (p.hiddenWorktrees > 0 || (p.expanded && p.worktrees.length > 3 && !rawQuery)) {
        navRows.push({
          id: `more:${p.dir}`,
          run: () => toggleWorktrees(p.dir),
        });
      }
    }
    for (const r of diskRows) {
      navRows.push({ id: r.id, run: () => void choose(r.dir, targetMachine) });
    }
    for (const r of otherMachineRows) {
      navRows.push({ id: r.id, run: () => void choose(r.dir, r.machine) });
    }
    // The fixed Browse button at the bottom is reachable past the last row.
    navRows.push({
      id: "browse",
      run: () => startBrowse(browseStartDir, targetMachine),
    });
  }
  const firstResultId = pathRow
    ? pathRow.id
    : recentRows[0]
      ? recentRows[0].id
      : projectRows[0]
        ? projectRows[0].id
        : diskRows[0]
          ? diskRows[0].id
          : otherMachineRows[0]
            ? otherMachineRows[0].id
            : "browse";
  const defaultFolderRow = navRows.some((r) => r.id === firstResultId)
    ? firstResultId
    : navRows[0]?.id ?? null;
  const activeFolderRow = navRows.some((r) => r.id === activeId)
    ? activeId
    : defaultFolderRow;
  const activeBrowse =
    browseChildren.find((c) => `child:${c.entry.path}` === activeId) ?? browseChildren[0] ?? null;

  function moveFolderActive(delta: 1 | -1) {
    if (navRows.length === 0) return;
    const idx = navRows.findIndex((r) => r.id === activeFolderRow);
    const next = idx < 0 ? 0 : (idx + delta + navRows.length) % navRows.length;
    setActiveId(navRows[next]!.id);
  }

  function moveBrowseActive(delta: 1 | -1) {
    if (browseChildren.length === 0) return;
    const idx = browseChildren.findIndex(
      (c) => `child:${c.entry.path}` === (activeBrowse ? `child:${activeBrowse.entry.path}` : ""),
    );
    const next = idx < 0 ? 0 : (idx + delta + browseChildren.length) % browseChildren.length;
    setActiveId(`child:${browseChildren[next]!.entry.path}`);
  }

  function onInputKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (view === "folders") {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        e.stopPropagation();
        startBrowse(browseStartDir, targetMachine);
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveFolderActive(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        moveFolderActive(-1);
      } else if (e.key === "Enter") {
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
        e.preventDefault();
        const row = navRows.find((r) => r.id === activeFolderRow) ?? navRows[0];
        row?.run();
      }
      return;
    }
    // Browse view
    if (
      e.key === "Backspace" &&
      query === "" &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey
    ) {
      e.preventDefault();
      goUp();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveBrowseActive(1);
      return;
    }
    if (e.key === "ArrowUp" && !e.altKey) {
      e.preventDefault();
      moveBrowseActive(-1);
      return;
    }
    if (e.key === "Enter") {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        void confirmBrowse();
        return;
      }
      if (e.altKey || e.shiftKey) return;
      e.preventDefault();
      if (activeBrowse) enterFolder(activeBrowse.entry.path);
    }
  }

  function onDialogKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented) return;
    if (
      view === "folders" &&
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      e.key.toLowerCase() === "b"
    ) {
      e.preventDefault();
      startBrowse(browseStartDir, targetMachine);
      return;
    }
    if (view === "browse" && e.altKey && e.key === "ArrowUp") {
      e.preventDefault();
      goUp();
      return;
    }
    if (view === "browse" && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void confirmBrowse();
    }
  }

  if (!open) return null;

  const title =
    mode === "move"
      ? "Move this chat to…"
      : mode === "split"
        ? "New chat in a split"
        : "Where should the new chat open?";

  const nameFor = (dir: string | null | undefined, h?: string) => {
    if (!dir) return "";
    return folderTitle(dir, h);
  };

  const offlineReason = selectedTab.offlineText || "machine not reachable";
  const browseParts = browseDir ? breadcrumbParts(browseDir, home) : [];

  const machineTabs = paired ? (
    <div data-oc-folder-machines className="flex flex-wrap items-center gap-1">
      {tabs.map((tab) => {
        const active = tab.id === targetMachine;
        const lockedOut = machineLocked && tab.id !== lockedMachine;
        const disabled = lockedOut || (machineLocked && !tab.usable && tab.id !== lockedMachine);
        const reason = lockedOut
          ? "Move chats between machines from the session menu"
          : !tab.usable
            ? `Offline: ${tab.offlineText || "machine not reachable"}`
            : "";
        return (
          <button
            key={tab.id ?? "self"}
            type="button"
            data-oc-folder-machine={tab.id ?? "self"}
            data-selected={active ? "true" : undefined}
            disabled={disabled && !active}
            title={lockedOut ? `${tab.name} — ${reason}` : tab.usable ? tab.name : `${tab.name} — ${reason}`}
            onClick={() => changeMachine(tab.id)}
            className={`flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition-colors max-sm:min-h-10 ${
              active
                ? "border-[var(--border-selected)] bg-[var(--surface-raised-base-active)] text-[var(--text-strong)]"
                : "border-transparent bg-[var(--surface-base)] text-[var(--text-weak)] hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
            } ${!tab.usable || lockedOut ? "opacity-50" : ""} ${
              disabled && !active ? "cursor-not-allowed" : ""
            }`}
          >
            {tab.id === null ? (
              <Monitor className="size-3 shrink-0" />
            ) : (
              <Laptop className="size-3 shrink-0" />
            )}
            <span className="truncate">{tab.name}</span>
            {!tab.usable && (
              <span className="shrink-0 text-[10px] text-[var(--text-weaker)]">offline</span>
            )}
          </button>
        );
      })}
    </div>
  ) : null;

  const top =
    view === "browse" ? (
      <div className="flex flex-col gap-2">
        {machineTabs}
        <div className="flex items-center gap-1">
          <FinderIconButton
            label="Back to folder suggestions"
            title="Back to folders"
            onClick={() => {
              setView("folders");
              setQuery("");
              setActionError(null);
            }}
            dataOc="folder-back"
          >
            <ArrowLeft className="size-4" />
          </FinderIconButton>
          <FinderIconButton
            label="Up one folder"
            title="Up one folder (Alt+↑)"
            onClick={goUp}
            disabled={!browseDir || browseDir === "/"}
            dataOc="folder-up"
          >
            <ArrowUp className="size-4" />
          </FinderIconButton>
          <div
            ref={breadcrumbRef}
            data-oc-folder-breadcrumb
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto whitespace-nowrap [scrollbar-width:none]"
          >
            {browseParts.map((part, i) => (
              <span key={part.path} className="flex shrink-0 items-center">
                {i > 0 && <ChevronRight className="size-3 shrink-0 text-[var(--text-weaker)]" />}
                <button
                  type="button"
                  data-oc-folder-crumb
                  title={part.path}
                  onClick={() => goToDir(part.path)}
                  className={`max-w-40 truncate rounded px-1 py-0.5 text-[11px] transition-colors hover:bg-[var(--surface-base-hover)] ${
                    i === browseParts.length - 1
                      ? "font-medium text-[var(--text-strong)]"
                      : "text-[var(--text-weak)]"
                  }`}
                >
                  {part.label}
                </button>
              </span>
            ))}
            {browseState.isGit && (
              <span title="Git repository" className="ml-1 flex shrink-0 items-center">
                <GitBranch className="size-3 text-[var(--text-weaker)]" />
              </span>
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={showHidden}
            aria-label="Show hidden folders"
            title="Show hidden folders"
            data-oc-folder-hidden-toggle
            onClick={() => setShowHidden((v) => !v)}
            className="flex min-h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1 text-[11px] text-[var(--text-weaker)] transition-colors hover:text-[var(--text-strong)] max-sm:min-h-10"
          >
            <span
              className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors ${
                showHidden
                  ? "border-transparent bg-[var(--surface-brand-base)]"
                  : "border-[var(--border-base)] bg-[var(--surface-weak)]"
              }`}
            >
              <span
                className={`block size-3 rounded-full transition-transform ${
                  showHidden
                    ? "translate-x-[12px] bg-[var(--background-strong)]"
                    : "translate-x-0.5 bg-[var(--text-weak)]"
                }`}
              />
            </span>
            <span>Hidden</span>
          </button>
        </div>
      </div>
    ) : (
      machineTabs
    );

  const hints =
    view === "browse"
      ? ["↑↓ move", "↵ open", "⌫ up", "esc close"]
      : ["↑↓ move", "↵ choose", "⌃B browse", "esc close"];

  const bottom =
    view === "browse" && browseDir ? (
      <Button
        type="button"
        data-oc-folder-start
        disabled={busy || !machineUsable}
        onClick={() => void confirmBrowse()}
        className="h-9 w-full justify-between gap-2 max-sm:h-11"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Folder className="size-3.5 shrink-0" />
          <span className="truncate">
            {mode === "move" ? "Move here" : "Start here"}: {nameFor(browseDir, home)}
          </span>
        </span>
        <span className="hidden shrink-0 font-mono text-[10px] opacity-70 [@media(hover:hover)]:inline">
          Ctrl/Cmd+↵
        </span>
      </Button>
    ) : view === "folders" && machineUsable ? (
      <Button
        type="button"
        variant="outline"
        data-oc-folder-browse
        onMouseMove={() => setActiveId("browse")}
        onClick={() => startBrowse(browseStartDir, targetMachine)}
        className={`h-9 w-full justify-between gap-2 max-sm:h-11 ${
          activeFolderRow === "browse"
            ? "border-[var(--border-selected)] bg-[var(--surface-raised-base-active)] text-[var(--text-strong)]"
            : ""
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <FolderOpen className="size-3.5 shrink-0" />
          <span className="truncate">Browse folders</span>
        </span>
        <span className="hidden shrink-0 font-mono text-[10px] opacity-60 [@media(hover:hover)]:inline">
          Ctrl/Cmd+B
        </span>
      </Button>
    ) : undefined;

  const browseHereButton = (dir: string, machineId: string | null, name: string) => (
    <FinderIconButton
      label={`Browse folders in ${name}`}
      title="Browse here"
      onClick={() => startBrowse(dir, machineId)}
      dataOc="folder-browse-here"
    >
      <FolderOpen className="size-3.5" />
    </FinderIconButton>
  );

  return (
    <FinderDialog
      open={open}
      onClose={onClose}
      title={title}
      anchor="folder-picker"
      placeholder={
        view === "browse"
          ? `Filter folders in ${nameFor(browseDir, home) || "this folder"}`
          : "Search folders or paste a path…"
      }
      query={query}
      onQueryChange={(value) => {
        setQuery(value);
        setActionError(null);
      }}
      onInputKeyDown={onInputKeyDown}
      onKeyDown={onDialogKeyDown}
      top={top}
      bottom={bottom}
      hints={hints}
    >
      {actionError ? (
        <FinderMessage>
          <span className="text-[var(--surface-critical-strong)]">{actionError}</span>
        </FinderMessage>
      ) : null}

      {!machineUsable ? (
        <FinderMessage>
          {selectedTab.name} is offline — {offlineReason}
        </FinderMessage>
      ) : view === "folders" ? (
        <>
          {pathError && resolvedPath ? (
            <FinderMessage>
              No folder at {contractHome(resolvedPath, home)} — {pathError}
            </FinderMessage>
          ) : null}

          {pathRow ? (
            <FinderRow
              dataOc="folder-path"
              selected={activeFolderRow === pathRow.id}
              onHover={() => setActiveId(pathRow.id)}
              onSelect={() => void choose(pathRow.dir, targetMachine)}
              icon={<Folder className="size-4" />}
              title={<Highlight text={pathRow.name} query={query} />}
              subtitle={<Highlight text={pathRow.subtitle} query={query} />}
              titleAttr={pathRow.dir}
              trailing={<span className="text-[10px]">path</span>}
              actions={browseHereButton(pathRow.dir, targetMachine, pathRow.name)}
            />
          ) : null}

          {recentRows.length > 0 ? (
            <FinderSection label="Recent">
              {recentRows.map((r) => (
                <FinderRow
                  key={r.id}
                  dataOc="folder-recent"
                  selected={activeFolderRow === r.id}
                  onHover={() => setActiveId(r.id)}
                  onSelect={() => void choose(r.directory, targetMachine)}
                  icon={<History className="size-3.5" />}
                  title={<Highlight text={r.name} query={query} />}
                  subtitle={<Highlight text={contractHome(r.directory, home)} query={query} />}
                  titleAttr={r.directory}
                  trailing={
                    <span className="whitespace-nowrap">
                      {r.count} {r.count === 1 ? "chat" : "chats"}
                      {r.lastUsed ? ` · ${timeAgo(r.lastUsed)}` : ""}
                    </span>
                  }
                  actions={browseHereButton(r.directory, targetMachine, r.name)}
                />
              ))}
            </FinderSection>
          ) : null}

          {projectEntry?.status === "loading" ? (
            <FinderSection label="Projects">
              <FinderSkeleton rows={3} />
            </FinderSection>
          ) : projectEntry?.status === "error" ? (
            <FinderSection label="Projects">
              <FinderMessage>Could not load projects: {projectEntry.error}</FinderMessage>
            </FinderSection>
          ) : projectRows.length > 0 ? (
            <FinderSection label="Projects">
              {projectRows.map((p) => (
                <div key={p.id}>
                  <FinderRow
                    dataOc="folder-project"
                    selected={activeFolderRow === p.id}
                    onHover={() => setActiveId(p.id)}
                    onSelect={() => void choose(p.dir, targetMachine)}
                    icon={<Folder className="size-4" />}
                    title={<Highlight text={p.name} query={query} />}
                    subtitle={<Highlight text={contractHome(p.dir, home)} query={query} />}
                    titleAttr={p.dir}
                    trailing={
                      p.project.vcs ? (
                        <span className="text-[10px]">{p.project.vcs}</span>
                      ) : undefined
                    }
                    actions={browseHereButton(p.dir, targetMachine, p.name)}
                  />
                  {p.worktrees.map((w) => (
                    <FinderRow
                      key={w.id}
                      dataOc="folder-worktree"
                      indent
                      selected={activeFolderRow === w.id}
                      onHover={() => setActiveId(w.id)}
                      onSelect={() => void choose(w.directory, targetMachine)}
                      icon={<GitBranch className="size-3.5" />}
                      title={<Highlight text={w.name} query={query} />}
                      subtitle={
                        <Highlight text={contractHome(w.directory, home)} query={query} />
                      }
                      titleAttr={w.directory}
                      trailing={
                        w.strategy ? (
                          <span className="text-[10px]">{w.strategy}</span>
                        ) : undefined
                      }
                      actions={browseHereButton(w.directory, targetMachine, w.name)}
                    />
                  ))}
                  {(p.hiddenWorktrees > 0 || (p.expanded && p.worktrees.length > 3 && !rawQuery)) && (
                    <button
                      type="button"
                      data-oc-folder-worktree-more
                      onClick={() => toggleWorktrees(p.dir)}
                      onMouseMove={() => setActiveId(`more:${p.dir}`)}
                      className={`ml-7 flex min-h-7 w-[calc(100%-1.75rem)] cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-left text-[11px] text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] ${
                        activeFolderRow === `more:${p.dir}`
                          ? "bg-[var(--surface-raised-base-active)] text-[var(--text-strong)]"
                          : ""
                      }`}
                    >
                      <GitBranch className="size-3" />
                      {p.hiddenWorktrees > 0
                        ? `Show ${p.hiddenWorktrees} more ${p.hiddenWorktrees === 1 ? "worktree" : "worktrees"}`
                        : "Show fewer worktrees"}
                    </button>
                  )}
                </div>
              ))}
            </FinderSection>
          ) : null}

          {rawQuery && !pathLike ? (
            <>
              {diskState.status === "loading" ? (
                <FinderSection label="On this machine">
                  <FinderSkeleton rows={2} />
                </FinderSection>
              ) : diskState.status === "error" ? (
                <FinderSection label="On this machine">
                  <FinderMessage>Search failed: {diskState.error}</FinderMessage>
                </FinderSection>
              ) : diskRows.length > 0 ? (
                <FinderSection label="On this machine">
                  {diskRows.map((r) => (
                    <FinderRow
                      key={r.id}
                      dataOc="folder-disk"
                      selected={activeFolderRow === r.id}
                      onHover={() => setActiveId(r.id)}
                      onSelect={() => void choose(r.dir, targetMachine)}
                      icon={<Folder className="size-4" />}
                      title={<Highlight text={r.name} query={query} />}
                      subtitle={<Highlight text={contractHome(r.dir, home)} query={query} />}
                      titleAttr={r.dir}
                      actions={browseHereButton(r.dir, targetMachine, r.name)}
                    />
                  ))}
                </FinderSection>
              ) : null}

              {otherMachineRows.length > 0 ? (
                <FinderSection label="On other machines">
                  {otherMachineRows.map((r) => (
                    <FinderRow
                      key={r.id}
                      dataOc="folder-other-machine"
                      selected={activeFolderRow === r.id}
                      onHover={() => setActiveId(r.id)}
                      onSelect={() => void choose(r.dir, r.machine)}
                      icon={<Laptop className="size-3.5" />}
                      title={<Highlight text={r.name} query={query} />}
                      subtitle={
                        <span>
                          <Highlight
                            text={contractHome(r.dir, r.otherHome)}
                            query={query}
                          />
                          {" · "}
                          {r.machineName}
                        </span>
                      }
                      titleAttr={r.dir}
                      trailing={
                        <span className="whitespace-nowrap">
                          {r.count} {r.count === 1 ? "chat" : "chats"}
                          {r.lastUsed ? ` · ${timeAgo(r.lastUsed)}` : ""}
                        </span>
                      }
                      actions={browseHereButton(r.dir, r.machine, r.name)}
                    />
                  ))}
                </FinderSection>
              ) : null}

              {pathError === null &&
              diskState.status !== "loading" &&
              diskRows.length === 0 &&
              otherMachineRows.length === 0 &&
              recentRows.length === 0 &&
              projectRows.length === 0 &&
              projectEntry?.status !== "loading" &&
              !pathRow ? (
                <FinderMessage>
                  No matching folders on {selectedTab.name}. Try fewer words, a folder name, or
                  browse.
                </FinderMessage>
              ) : null}
            </>
          ) : null}

          {!rawQuery && recentFolders.length === 0 && projectRows.length === 0 &&
          projectEntry?.status !== "loading" && projectEntry?.status !== "error" ? (
            <FinderMessage>
              No folders with chats yet. Browse folders or type to search the disk.
            </FinderMessage>
          ) : null}
        </>
      ) : (
        // --- browse view ----------------------------------------------------
        <>
          {!browseDir ? (
            <FinderMessage>
              No folder to browse. Type a path in the search field or switch to the folder list.
            </FinderMessage>
          ) : browseState.status === "loading" || browseState.status === "idle" ? (
            <FinderSkeleton rows={5} />
          ) : browseState.status === "error" ? (
            <FinderMessage>{browseState.error}</FinderMessage>
          ) : browseChildren.length === 0 ? (
            <FinderMessage>
              {rawQuery
                ? `No folders match “${rawQuery}” here.`
                : browseState.entries.some((e) => lastSegment(e.path).startsWith(".")) && !showHidden
                  ? "No folders here (hidden folders are off)."
                  : "No folders here."}
            </FinderMessage>
          ) : (
            browseChildren.map((c) => {
              const id = `child:${c.entry.path}`;
              const isGit = knownGitDirs.has(normalizePath(c.entry.path));
              const chats = chatDirs.has(normalizePath(c.entry.path));
              return (
                <FinderRow
                  key={id}
                  dataOc="folder-child"
                  align="center"
                  className="py-1 max-sm:py-1.5"
                  selected={activeBrowse?.entry.path === c.entry.path}
                  onHover={() => setActiveId(id)}
                  onSelect={() => enterFolder(c.entry.path)}
                  icon={
                    isGit ? <GitBranch className="size-3.5" /> : <Folder className="size-4" />
                  }
                  title={<Highlight text={c.name} query={query} />}
                  titleAttr={c.entry.path}
                  trailing={
                    <span className="flex items-center gap-1.5">
                      {isGit ? (
                        <span title="Git repository" className="text-[10px]">
                          git
                        </span>
                      ) : null}
                      {chats ? (
                        <span title="Has chats" className="text-[10px]">
                          chats
                        </span>
                      ) : null}
                    </span>
                  }
                />
              );
            })
          )}
        </>
      )}
    </FinderDialog>
  );
}

// ---------------------------------------------------------------------------
// Self-registration (spec §5.3)
// ---------------------------------------------------------------------------

autoRegister({
  "folder.picker": (p) => <FolderPicker {...(p as unknown as FolderPickerProps)} />,
});
