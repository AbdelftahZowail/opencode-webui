/**
 * Git repository helpers for moving work: identity matching, snapshotting the
 * working tree without touching the source repo, bundle creation, and
 * destination restore primitives (fast-forward or worktree).
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, copyFileSync, rmSync, statSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  MAX_IGNORED_FILE_BYTES,
  MAX_IGNORED_TOTAL_BYTES,
  SKIP_DIRS,
  isEnvName,
  isInside,
  walkDirectoryForArchive,
  type ArchiveEntry,
  type SkippedItem,
} from "./moveFiles";
import type { CheckoutFingerprint, DepartureRecord, SentFileRecord } from "./moveState";

export interface GitRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string | Uint8Array;
  timeoutMs?: number;
  allowFail?: boolean;
}

export interface GitRunResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

const GIT_BASE_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "0",
};

export async function gitRun(args: string[], opts: GitRunOptions = {}): Promise<GitRunResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, GIT_BASE_ENV, opts.env ?? {});
  const proc = Bun.spawn(
    ["git", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd: opts.cwd,
      env,
      stdin: opts.input !== undefined ? (typeof opts.input === "string" ? new TextEncoder().encode(opts.input) : opts.input) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }, opts.timeoutMs)
    : null;
  timer?.unref?.();
  const [outBuf, errBuf, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);
  const stderr = new TextDecoder().decode(errBuf);
  const result: GitRunResult = { code, stdout: new Uint8Array(outBuf), stderr };
  if (code !== 0 && !opts.allowFail) {
    const cmd = args.slice(0, 3).join(" ");
    throw new Error(timedOut ? `git ${cmd} timed out` : `git ${cmd} failed (${code}): ${stderr.trim().slice(0, 300)}`);
  }
  return result;
}

function text(r: GitRunResult): string {
  return new TextDecoder().decode(r.stdout);
}

function trimText(r: GitRunResult): string {
  return text(r).trim();
}

export async function gitRepoRoot(dir: string): Promise<string | null> {
  const r = await gitRun(["rev-parse", "--show-toplevel"], { cwd: dir, allowFail: true });
  if (r.code !== 0) return null;
  const root = trimText(r);
  return root === "" ? null : resolve(root);
}

export async function gitBranch(repo: string): Promise<string | null> {
  const r = await gitRun(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const b = trimText(r);
  return b === "" ? null : b;
}

export async function gitHead(repo: string): Promise<string | null> {
  const r = await gitRun(["rev-parse", "--verify", "HEAD"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const h = trimText(r);
  return /^[0-9a-f]{40,64}$/i.test(h) ? h : null;
}

export async function gitRootCommit(repo: string): Promise<string | null> {
  const r = await gitRun(["rev-list", "--max-parents=0", "HEAD"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return null;
  const lines = trimText(r)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f]{40,64}$/i.test(l))
    .sort();
  return lines[0] ?? null;
}

export function normalizeRemoteUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim();
  if (s === "") return null;
  let host = "";
  let path = "";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(s);
  if (scheme) {
    const proto = scheme[1]!.toLowerCase();
    if (proto === "file") {
      path = s.slice(scheme[0].length).replace(/^\/+/, "/");
      const norm = normalizePath(path);
      return `file://${norm}`;
    }
    try {
      const u = new URL(s);
      host = u.hostname.toLowerCase();
      path = u.pathname;
      if (u.port) host += `:${u.port}`;
    } catch {
      return normalizeRawFallback(s);
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(s);
    if (scp) {
      host = scp[1]!.toLowerCase();
      path = scp[2]!;
    } else {
      return normalizePath(s);
    }
  }
  path = normalizePath(path.replace(/^\/+/, ""));
  return `${host}/${path}`;
}

function normalizePath(p: string): string {
  let out = p.replace(/\\/g, "/").replace(/\/+/g, "/");
  out = out.replace(/\/+$/, "");
  out = out.replace(/\.git$/i, "");
  out = out.replace(/\/+$/, "");
  return out;
}

function normalizeRawFallback(s: string): string {
  return normalizePath(s);
}

export async function gitCanonicalRemote(repo: string): Promise<string | null> {
  const namesResult = await gitRun(["remote"], { cwd: repo, allowFail: true });
  if (namesResult.code !== 0) return null;
  const names = trimText(namesResult)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  const ordered = names.includes("origin") ? ["origin", ...names.filter((n) => n !== "origin")] : names.slice().sort();
  for (const name of ordered) {
    const r = await gitRun(["remote", "get-url", name], { cwd: repo, allowFail: true });
    if (r.code !== 0) continue;
    const norm = normalizeRemoteUrl(trimText(r));
    if (norm) return norm;
  }
  return null;
}

export async function gitHasSubmodules(repo: string): Promise<boolean> {
  if (existsSync(join(repo, ".gitmodules"))) return true;
  const r = await gitRun(["ls-files", "--stage"], { cwd: repo, allowFail: true });
  if (r.code !== 0) return false;
  return /^160000 [0-9a-f]+ \d+\t/m.test(text(r));
}

export async function gitHasLfs(repo: string): Promise<boolean> {
  if (existsSync(join(repo, ".lfsconfig"))) return true;
  const attrs = join(repo, ".gitattributes");
  try {
    if (existsSync(attrs) && /filter\s*=\s*lfs/i.test(readFileSync(attrs, "utf8"))) return true;
  } catch {
    /* ignore */
  }
  const r = await gitRun(["ls-files", "-z", "--", ".gitattributes", "**/.gitattributes"], { cwd: repo, allowFail: true });
  if (r.code === 0) {
    for (const rel of text(r).split("\0")) {
      if (!rel) continue;
      try {
        if (/filter\s*=\s*lfs/i.test(readFileSync(join(repo, rel), "utf8"))) return true;
      } catch {
        /* ignore */
      }
    }
  }
  return false;
}

export async function gitIsTracked(repo: string, relPath: string): Promise<boolean> {
  const r = await gitRun(["ls-files", "--error-unmatch", "--", relPath], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitCheckIgnored(repo: string, relPath: string): Promise<boolean> {
  const r = await gitRun(["check-ignore", "-q", "--", relPath], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitHeadExists(repo: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) return false;
  const r = await gitRun(["cat-file", "-e", `${sha}^{commit}`], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitIsAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  const r = await gitRun(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function gitIndexPath(repo: string): Promise<string> {
  const r = await gitRun(["rev-parse", "--git-path", "index"], { cwd: repo });
  const raw = trimText(r);
  return resolve(repo, raw);
}

export async function gitObjectsPath(repo: string): Promise<string> {
  const r = await gitRun(["rev-parse", "--git-path", "objects"], { cwd: repo });
  return resolve(repo, trimText(r));
}

export interface GitSourceInfo {
  repoRoot: string;
  repoRelHome: string | null;
  sessionRelInRepo: string;
  rootCommit: string | null;
  remote: string | null;
  branch: string | null;
  head: string;
  hasSubmodules: boolean;
  hasLfs: boolean;
}

export async function inspectSourceGit(sessionDir: string, home: string): Promise<GitSourceInfo | null> {
  const repoRoot = await gitRepoRoot(sessionDir);
  if (!repoRoot) return null;
  const head = await gitHead(repoRoot);
  if (!head) return null;
  const rootCommit = await gitRootCommit(repoRoot);
  const remote = await gitCanonicalRemote(repoRoot);
  const branch = await gitBranch(repoRoot);
  const repoHome = homeRelativePath(repoRoot, home);
  const sessionRel = sessionDir === repoRoot ? "" : relativePosix(repoRoot, sessionDir);
  return {
    repoRoot,
    repoRelHome: repoHome,
    sessionRelInRepo: sessionRel,
    rootCommit,
    remote,
    branch,
    head,
    hasSubmodules: await gitHasSubmodules(repoRoot),
    hasLfs: await gitHasLfs(repoRoot),
  };
}

export function homeRelativePath(absPath: string, home: string): string | null {
  const homeR = resolve(home);
  const target = resolve(absPath);
  if (target === homeR) return "";
  if (!target.startsWith(homeR + "/")) return null;
  return target.slice(homeR.length + 1);
}

export function relativePosix(base: string, target: string): string {
  const b = resolve(base);
  const t = resolve(target);
  if (t === b) return "";
  if (!isInside(b, t)) throw new Error("path is outside the repository");
  return t.slice(b.length + 1).split(/[\\/]/).join("/");
}

export interface GitSnapshot {
  sourceHead: string;
  sourceBranch: string | null;
  rootCommit: string | null;
  remote: string | null;
  hasSubmodules: boolean;
  hasLfs: boolean;
  workTree: string;
  workCommit: string;
  stagedTree: string;
  stagedCommit: string;
  workModes: Record<string, number>;
  bundlePath: string;
  bundleBytes: number;
}

function moveEnv(tempObjects: string, sourceObjects: string): Record<string, string> {
  return {
    GIT_OBJECT_DIRECTORY: tempObjects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: sourceObjects,
  };
}

/**
 * Snapshot working tree and index into synthetic commits inside a temp object
 * store, then create a bundle with everything the destination needs. The
 * source repo's index, HEAD, refs, stash, and object store stay untouched.
 */
export async function buildGitSnapshot(
  repoRoot: string,
  tempDir: string,
  destinationKnownShas: string[],
): Promise<GitSnapshot> {
  const sourceHead = await gitHead(repoRoot);
  if (!sourceHead) throw new Error("repository has no commits to move");
  const sourceBranch = await gitBranch(repoRoot);
  const rootCommit = await gitRootCommit(repoRoot);
  const remote = await gitCanonicalRemote(repoRoot);
  const hasSubmodules = await gitHasSubmodules(repoRoot);
  const hasLfs = await gitHasLfs(repoRoot);

  const tempObjects = join(tempDir, "objects");
  mkdirSync(tempObjects, { recursive: true, mode: 0o700 });
  const sourceObjects = await gitObjectsPath(repoRoot);
  const baseEnv = moveEnv(tempObjects, sourceObjects);

  // Staged tree from a copy of the source's real index.
  const stagedIndex = join(tempDir, "staged.index");
  const srcIndex = await gitIndexPath(repoRoot);
  if (existsSync(srcIndex)) copyFileSync(srcIndex, stagedIndex);
  else await gitRun(["read-tree", "HEAD"], { cwd: repoRoot, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } });
  const stagedTree = trimText(await gitRun(["write-tree"], { cwd: repoRoot, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } }));

  // Working-tree tree from a fresh temp index initialized from HEAD.
  const workIndex = join(tempDir, "work.index");
  const gitBaseEnv = { ...baseEnv, GIT_INDEX_FILE: workIndex };
  await gitRun(["read-tree", "HEAD"], { cwd: repoRoot, env: gitBaseEnv });
  await gitRun(["add", "-A"], { cwd: repoRoot, env: gitBaseEnv, timeoutMs: 120_000 });

  // Submodules are reported as not moved: pin their gitlinks back to HEAD in
  // both snapshots so missing submodule contents are never referenced.
  const headTree = await gitRun(["ls-tree", "-r", "-z", "HEAD"], { cwd: repoRoot });
  const submodulePaths: Array<{ path: string; sha: string }> = [];
  for (const rec of text(headTree).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    if (meta[0] === "160000" && meta[2]) submodulePaths.push({ path: rec.slice(tab + 1), sha: meta[2] });
  }
  if (submodulePaths.length > 0) {
    for (const sm of submodulePaths) {
      for (const idxPath of [stagedIndex, workIndex]) {
        await gitRun(
          ["update-index", "--add", "--cacheinfo", `160000,${sm.sha},${sm.path}`],
          { cwd: repoRoot, env: { ...baseEnv, GIT_INDEX_FILE: idxPath } },
        );
      }
    }
  }

  const workTree = trimText(await gitRun(["write-tree"], { cwd: repoRoot, env: gitBaseEnv }));

  const identityEnv = {
    ...baseEnv,
    GIT_AUTHOR_NAME: "opencode-webui move",
    GIT_AUTHOR_EMAIL: "move@localhost",
    GIT_COMMITTER_NAME: "opencode-webui move",
    GIT_COMMITTER_EMAIL: "move@localhost",
    GIT_AUTHOR_DATE: new Date().toISOString(),
    GIT_COMMITTER_DATE: new Date().toISOString(),
  };
  const workCommit = trimText(
    await gitRun(["commit-tree", workTree, "-p", sourceHead, "-m", "webui move working snapshot"], {
      cwd: repoRoot,
      env: identityEnv,
    }),
  );
  const stagedCommit = trimText(
    await gitRun(["commit-tree", stagedTree, "-p", workCommit, "-m", "webui move staged snapshot"], {
      cwd: repoRoot,
      env: identityEnv,
    }),
  );

  const prereqs: string[] = [];
  for (const sha of destinationKnownShas) {
    // Never exclude HEAD itself: a bundle with no advertised ref is refused by
    // git even when it only needs to carry the synthetic snapshot commits.
    if (sha === sourceHead) continue;
    if (/^[0-9a-f]{40,64}$/i.test(sha) && (await gitHeadExists(repoRoot, sha))) prereqs.push(sha);
  }
  const modesResult = await gitRun(
    ["diff-tree", "-r", "--no-renames", "--name-only", "-z", sourceHead, workCommit],
    { cwd: repoRoot, env: baseEnv },
  );
  const workModes: Record<string, number> = {};
  for (const clean of text(modesResult).split("\0")) {
    if (!clean) continue;
    const abs = resolve(repoRoot, clean);
    if (!isInside(repoRoot, abs)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isFile()) workModes[clean] = st.mode & 0o777;
    } catch {
      /* deleted */
    }
  }
  // Advertise the snapshot chain from a throwaway bare repo so the bundle has
  // a real ref reaching the synthetic commits; the source repo's refs/objects
  // are never touched.
  const bundleRepo = join(tempDir, "bundle-repo");
  await gitRun(["init", "--bare", "-q", bundleRepo], { cwd: tempDir });
  const bundleEnv = { ...baseEnv, GIT_DIR: bundleRepo };
  const tipRef = "refs/heads/opencode-webui-move-bundle";
  await gitRun(["update-ref", tipRef, stagedCommit], { cwd: tempDir, env: bundleEnv });
  await gitRun(["symbolic-ref", "HEAD", tipRef], { cwd: tempDir, env: bundleEnv });
  const revs: string[] = ["HEAD"];
  if (prereqs.length > 0) revs.push("--not", ...prereqs);
  const bundlePath = join(tempDir, "repo.bundle");
  await gitRun(["bundle", "create", bundlePath, ...revs], {
    cwd: tempDir,
    env: bundleEnv,
    timeoutMs: 180_000,
  });
  const bundleBytes = statSync(bundlePath).size;
  return {
    sourceHead,
    sourceBranch,
    rootCommit,
    remote,
    hasSubmodules,
    hasLfs,
    workTree,
    workCommit,
    stagedTree,
    stagedCommit,
    workModes,
    bundlePath,
    bundleBytes,
  };
}

export interface IgnoredCollection {
  entries: ArchiveEntry[];
  sentPaths: string[];
  skipped: SkippedItem[];
  totalBytes: number;
}

function hasSkippedSegment(rel: string): string | null {
  for (const seg of rel.split("/")) {
    if (SKIP_DIRS.has(seg)) return seg;
  }
  return null;
}

export async function collectIgnoredFiles(
  repoRoot: string,
  encrypted: boolean,
): Promise<IgnoredCollection> {
  const r = await gitRun(
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    { cwd: repoRoot },
  );
  const rawList = text(r).split("\0").filter(Boolean);
  const entries: ArchiveEntry[] = [];
  const sentPaths: string[] = [];
  const skipped: SkippedItem[] = [];
  let totalBytes = 0;
  const skippedDepSeen = new Set<string>();

  const noteSkipped = (path: string, reason: string): void => {
    if (skipped.length >= 500) return;
    skipped.push({ path, reason });
  };

  const considerFile = (abs: string, rel: string): void => {
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      noteSkipped(rel, "unreadable");
      return;
    }
    if (!st.isFile()) {
      noteSkipped(rel, "not a regular file");
      return;
    }
    if (!encrypted) {
      noteSkipped(rel, "needs an encrypted link");
      return;
    }
    if (st.size > MAX_IGNORED_FILE_BYTES) {
      noteSkipped(rel, "larger than 1 MB");
      return;
    }
    if (totalBytes + st.size > MAX_IGNORED_TOTAL_BYTES) {
      noteSkipped(rel, "over the 20 MB total limit");
      return;
    }
    entries.push({ abs, name: rel });
    sentPaths.push(rel);
    totalBytes += st.size;
  };

  for (const raw of rawList) {
    let rel = raw.replace(/\\/g, "/");
    const isDirEntry = rel.endsWith("/");
    if (isDirEntry) rel = rel.slice(0, -1);
    if (!rel) continue;
    const skippedSeg = hasSkippedSegment(rel);
    if (skippedSeg) {
      const label = `${skippedSeg}/`;
      if (!skippedDepSeen.has(label)) {
        skippedDepSeen.add(label);
        noteSkipped(label, "dependency/build/cache directory");
      }
      continue;
    }
    const abs = join(repoRoot, rel);
    if (isDirEntry) {
      const walked = walkDirectoryForArchive({
        root: abs,
        includeEnv: encrypted,
        skipDirs: SKIP_DIRS,
      });
      for (const item of walked.skipped) {
        noteSkipped(`${rel}/${item.path}`, item.reason);
      }
      for (const entry of walked.entries) {
        const st = lstatSync(entry.abs);
        if (st.isDirectory()) continue;
        const entryRel = `${rel}/${entry.name}`;
        if (!encrypted && isEnvName(basename(entryRel))) {
          noteSkipped(entryRel, "needs an encrypted link");
          continue;
        }
        if (st.isFile()) {
          if (!encrypted) {
            noteSkipped(entryRel, "needs an encrypted link");
            continue;
          }
          if (st.size > MAX_IGNORED_FILE_BYTES) {
            noteSkipped(entryRel, "larger than 1 MB");
            continue;
          }
          if (totalBytes + st.size > MAX_IGNORED_TOTAL_BYTES) {
            noteSkipped(entryRel, "over the 20 MB total limit");
            continue;
          }
          entries.push({ abs: entry.abs, name: entryRel });
          sentPaths.push(entryRel);
          totalBytes += st.size;
        } else if (st.isSymbolicLink()) {
          noteSkipped(entryRel, "not a regular file");
        }
      }
      continue;
    }
    considerFile(abs, rel);
  }
  return { entries, sentPaths, skipped, totalBytes };
}

/**
 * Fingerprint the checkout a session leaves behind: HEAD, branch, index tree,
 * working-tree tree and exact filesystem modes for tracked/untracked files.
 * Uses a temporary object store/index so the repository's own index, refs and
 * objects are not touched.
 */
export async function fingerprintCheckout(
  repoRoot: string,
  known?: { head: string; branch: string | null; stagedTree: string; workTree: string },
): Promise<CheckoutFingerprint> {
  const root = resolve(repoRoot);
  const head = known?.head ?? (await gitHead(root));
  if (!head) throw new Error("repository has no HEAD");
  const branch = known ? known.branch : await gitBranch(root);
  let stagedTree = known?.stagedTree;
  let workTree = known?.workTree;
  if (stagedTree === undefined || workTree === undefined) {
    const tempDir = mkdtempSync(join(tmpdir(), "webui-move-fp-"));
    try {
      const tempObjects = join(tempDir, "objects");
      mkdirSync(tempObjects, { recursive: true, mode: 0o700 });
      const sourceObjects = await gitObjectsPath(root);
      const baseEnv = moveEnv(tempObjects, sourceObjects);
      if (stagedTree === undefined) {
        const stagedIndex = join(tempDir, "staged.index");
        const srcIndex = await gitIndexPath(root);
        if (existsSync(srcIndex)) copyFileSync(srcIndex, stagedIndex);
        else await gitRun(["read-tree", "HEAD"], { cwd: root, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } });
        stagedTree = trimText(await gitRun(["write-tree"], { cwd: root, env: { ...baseEnv, GIT_INDEX_FILE: stagedIndex } }));
      }
      if (workTree === undefined) {
        const workIndex = join(tempDir, "work.index");
        const workEnv = { ...baseEnv, GIT_INDEX_FILE: workIndex };
        await gitRun(["read-tree", "HEAD"], { cwd: root, env: workEnv });
        await gitRun(["add", "-A"], { cwd: root, env: workEnv, timeoutMs: 120_000 });
        workTree = trimText(await gitRun(["write-tree"], { cwd: root, env: workEnv }));
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
  const modes: Record<string, number> = {};
  const listed = await gitRun(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root });
  for (const rel of text(listed).split("\0")) {
    if (!rel) continue;
    const abs = resolve(root, rel);
    if (!isInside(root, abs)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isFile() || st.isSymbolicLink()) modes[rel] = st.mode & 0o7777;
    } catch {
      /* deleted or unreadable */
    }
  }
  return { head, branch, stagedTree: stagedTree!, workTree: workTree!, modes };
}

function sha256File(abs: string): string {
  return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

function sentRecordForPath(abs: string, relPath: string, ignored: boolean): SentFileRecord | null {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return null;
  }
  const mode = st.mode & 0o7777;
  if (st.isFile()) {
    return { path: relPath, kind: "file", mode, size: st.size, sha256: sha256File(abs), ignored };
  }
  if (st.isSymbolicLink()) {
    return { path: relPath, kind: "symlink", mode, link: readlinkSync(abs), ignored };
  }
  return null;
}

export async function buildDepartureRecord(
  repoRoot: string,
  sessionID: string,
  sessionRelInRepo: string,
  known: { head: string; branch: string | null; stagedTree: string; workTree: string },
  ignoredSentEntries: ArchiveEntry[],
): Promise<DepartureRecord> {
  const root = resolve(repoRoot);
  const fp = await fingerprintCheckout(root, known);
  const byPath = new Map<string, SentFileRecord>();
  for (const rel of Object.keys(fp.modes)) {
    const abs = resolve(root, rel);
    if (!isInside(root, abs) || rel === ".git" || rel.startsWith(".git/")) continue;
    const rec = sentRecordForPath(abs, rel, false);
    if (rec) byPath.set(rec.path, rec);
  }
  for (const entry of ignoredSentEntries) {
    const rel = entry.name.replace(/\\/g, "/");
    if (!rel || rel === ".git" || rel.startsWith(".git/")) continue;
    const abs = resolve(root, rel);
    if (!isInside(root, abs)) continue;
    const rec = sentRecordForPath(abs, rel, true);
    if (rec) byPath.set(rec.path, rec);
  }
  return {
    version: 1,
    sessionID,
    repoRoot: root,
    sessionRelInRepo,
    createdAt: Date.now(),
    ...fp,
    sentFiles: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export function checkoutFingerprintsEqual(a: CheckoutFingerprint, b: CheckoutFingerprint): boolean {
  if (a.head !== b.head || a.branch !== b.branch || a.stagedTree !== b.stagedTree || a.workTree !== b.workTree) {
    return false;
  }
  const am = Object.keys(a.modes).sort();
  const bm = Object.keys(b.modes).sort();
  if (am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i++) {
    if (am[i] !== bm[i] || a.modes[am[i]!] !== b.modes[bm[i]!]) return false;
  }
  return true;
}

export function verifySentFileRecord(repoRoot: string, rec: SentFileRecord): boolean {
  const root = resolve(repoRoot);
  const abs = resolve(root, rec.path);
  if (!isInside(root, abs) || abs === root) return false;
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return false;
  }
  if ((st.mode & 0o7777) !== rec.mode) return false;
  if (rec.kind === "file") {
    if (!st.isFile()) return false;
    if (typeof rec.size !== "number" || st.size !== rec.size) return false;
    if (typeof rec.sha256 !== "string") return false;
    try {
      return sha256File(abs) === rec.sha256;
    } catch {
      return false;
    }
  }
  if (!st.isSymbolicLink()) return false;
  try {
    return readlinkSync(abs) === rec.link;
  } catch {
    return false;
  }
}

export async function checkoutMatchesDeparture(
  repoRoot: string,
  departure: DepartureRecord,
): Promise<boolean> {
  if (resolve(departure.repoRoot) !== resolve(repoRoot)) return false;
  try {
    const fp = await fingerprintCheckout(repoRoot);
    if (!checkoutFingerprintsEqual(fp, departure)) return false;
    for (const rec of departure.sentFiles) {
      if (!verifySentFileRecord(repoRoot, rec)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** True when the checkout has submodules or any nested git repository. */
export async function hasUnsupportedReuseCheckout(repoRoot: string): Promise<boolean> {
  const root = resolve(repoRoot);
  if (await gitHasSubmodules(root)) return true;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of list) {
      if (dir === root && ent.name === ".git") continue;
      const abs = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (ent.name === ".git" && (st.isDirectory() || st.isFile())) return true;
      if (st.isDirectory()) stack.push(abs);
    }
  }
  return false;
}

export interface GitTreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

export async function gitListTreeEntries(repoRoot: string, treeish: string): Promise<GitTreeEntry[]> {
  const r = await gitRun(["ls-tree", "-r", "-z", treeish], { cwd: repoRoot });
  const out: GitTreeEntry[] = [];
  for (const rec of text(r).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    out.push({
      mode: meta[0] ?? "",
      type: meta[1] ?? "",
      sha: meta[2] ?? "",
      path: rec.slice(tab + 1),
    });
  }
  return out;
}

export async function gitReadBlob(repoRoot: string, sha: string): Promise<Uint8Array> {
  const r = await gitRun(["cat-file", "blob", sha], { cwd: repoRoot });
  return r.stdout;
}

export interface RepoInspection {
  repoRoot: string;
  rootCommit: string | null;
  remote: string | null;
  branch: string | null;
  head: string | null;
  clean: boolean;
}

export async function inspectDestinationRepo(repoRoot: string): Promise<RepoInspection | null> {
  try {
    const realRoot = await gitRepoRoot(repoRoot);
    if (!realRoot) return null;
    const head = await gitHead(realRoot);
    if (!head) return null;
    const status = await gitRun(
      ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"],
      { cwd: realRoot, allowFail: true },
    );
    const clean = status.code === 0 && trimText(status) === "";
    return {
      repoRoot: realRoot,
      rootCommit: await gitRootCommit(realRoot),
      remote: await gitCanonicalRemote(realRoot),
      branch: await gitBranch(realRoot),
      head,
      clean,
    };
  } catch {
    return null;
  }
}

export interface BranchRefInfo {
  exists: boolean;
  head: string | null;
  checkedOut: boolean;
}

export async function inspectBranchRef(repo: string, branch: string | null): Promise<BranchRefInfo> {
  if (!branch) return { exists: false, head: null, checkedOut: false };
  const ref = `refs/heads/${branch}`;
  const existsR = await gitRun(["show-ref", "--verify", "--quiet", ref], { cwd: repo, allowFail: true });
  const headR = await gitRun(["rev-parse", "--verify", ref], { cwd: repo, allowFail: true });
  const head = existsR.code === 0 && headR.code === 0 ? trimText(headR) : null;
  let checkedOut = (await gitBranch(repo)) === branch;
  if (!checkedOut) {
    const wl = await gitRun(["worktree", "list", "--porcelain"], { cwd: repo, allowFail: true });
    if (wl.code === 0) {
      checkedOut = text(wl)
        .split("\n")
        .some((line) => line.startsWith("branch ") && line.slice("branch ".length).trim() === ref);
    }
  }
  return { exists: existsR.code === 0, head, checkedOut };
}

export function sanitizePathPart(s: string): string {
  const out = s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return out.length > 0 ? out : "detached";
}

export function shortMoveId(moveID: string): string {
  const clean = moveID.replace(/[^A-Za-z0-9]/g, "");
  return (clean.slice(-8) || "move").toLowerCase();
}

export async function chooseWorktreePath(repoRoot: string, branch: string | null, moveID: string): Promise<string> {
  const parent = dirname(repoRoot);
  const repoName = basename(repoRoot);
  const branchPart = sanitizePathPart(branch ?? "detached");
  const shortId = shortMoveId(moveID);
  let candidate = join(parent, `${repoName}-${branchPart}-${shortId}`);
  for (let i = 2; existsSync(candidate); i++) {
    candidate = join(parent, `${repoName}-${branchPart}-${shortId}-${i}`);
  }
  return candidate;
}

export async function chooseNewBranchName(repoRoot: string, sourceBranch: string, moveID: string): Promise<string> {
  const shortId = shortMoveId(moveID);
  let name = `${sourceBranch}-move-${shortId}`;
  for (let i = 2; ; i++) {
    const r = await gitRun(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], { cwd: repoRoot, allowFail: true });
    if (r.code !== 0) return name;
    name = `${sourceBranch}-move-${shortId}-${i}`;
  }
}

/** Fetch a source bundle into a temporary ref in the destination repo. */
export async function fetchBundleToTempRef(
  repoRoot: string,
  bundlePath: string,
  moveID: string,
): Promise<string> {
  const tempRef = `refs/opencode-webui-move/${moveID}`;
  await gitRun(
    ["fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `+HEAD:${tempRef}`],
    { cwd: repoRoot },
  );
  return tempRef;
}

export async function deleteTempRef(repoRoot: string, tempRef: string): Promise<void> {
  await gitRun(["update-ref", "-d", tempRef], { cwd: repoRoot, allowFail: true });
}

export async function gitObjectExists(repo: string, sha: string): Promise<boolean> {
  const r = await gitRun(["cat-file", "-e", sha], { cwd: repo, allowFail: true });
  return r.code === 0;
}

export async function generateUncommittedPatch(
  repoCwd: string,
  baseHead: string,
  workCommit: string,
  outPath: string,
): Promise<number> {
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "diff",
      "--binary",
      "--no-renames",
      "--full-index",
      baseHead,
      workCommit,
    ],
    {
      cwd: repoCwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = await open(outPath, "w", 0o600);
  let total = 0;
  try {
    const reader = proc.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await out.write(value);
        total += value.byteLength;
      }
    }
  } finally {
    await out.close();
  }
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) {
    await rm(outPath, { force: true }).catch(() => undefined);
    throw new Error(`git diff failed (${code}): ${err.trim().slice(0, 300)}`);
  }
  return total;
}

export async function applyPatchToWorktree(worktreeDir: string, patchPath: string): Promise<void> {
  const patchStat = await import("node:fs").then((m) => m.statSync(patchPath));
  if (patchStat.size === 0) return;
  await gitRun(["apply", "--binary", "--whitespace=nowarn", patchPath], { cwd: worktreeDir, timeoutMs: 120_000 });
}

export async function initRepoFromBundle(
  targetRepoRoot: string,
  bundlePath: string,
  sourceHead: string,
  sourceBranch: string | null,
): Promise<{ branch: string; preexistedEmpty: boolean }> {
  let preexistedEmpty = false;
  if (existsSync(targetRepoRoot)) {
    const list = readdirSync(targetRepoRoot);
    if (list.length > 0) throw new Error(`target repository path is not empty: ${targetRepoRoot}`);
    preexistedEmpty = true;
  } else {
    mkdirSync(targetRepoRoot, { recursive: true, mode: 0o755 });
  }
  await gitRun(["init", "-q"], { cwd: targetRepoRoot });
  const branch = sourceBranch || "move";
  await gitRun(["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: targetRepoRoot });
  await gitRun(["fetch", "--no-tags", "--no-write-fetch-head", bundlePath, "HEAD"], { cwd: targetRepoRoot });
  if (!(await gitHeadExists(targetRepoRoot, sourceHead))) {
    throw new Error("bundle did not provide the source HEAD commit");
  }
  await gitRun(["reset", "--hard", sourceHead], { cwd: targetRepoRoot });
  return { branch, preexistedEmpty };
}

export async function listKnownProjectDirs(engineGet: (path: string) => Promise<unknown>): Promise<string[]> {
  let raw: unknown;
  try {
    raw = await engineGet("/api/project");
  } catch {
    return [];
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
      ? ((raw as { data: unknown[] }).data)
      : [];
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.canonical === "string" && rec.canonical.length > 0) out.push(rec.canonical);
    if (typeof rec.directory === "string" && rec.directory.length > 0) out.push(rec.directory);
  }
  return [...new Set(out)];
}
