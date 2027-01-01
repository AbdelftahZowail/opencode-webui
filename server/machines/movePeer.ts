/**
 * Peer-to-peer file fetch for the machine_get_files tool: the source side
 * collects requested paths into a validated tar (refusing .env and other
 * ignored files on unencrypted links), and the destination side places it
 * exclusively into a new path under the session directory.
 */

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { lstat as lstatAsync, open, readdir as readdirAsync, readlink as readlinkAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { MoveHttpError } from "./moveErrors";
import {
  copyFileStreaming,
  expandHomePath,
  extractTarSafely,
  isKeyLikePath,
  isSensitivePath,
  isInside,
  isSafeSymlinkTarget,
  pathExists,
  realInside,
  removeCreated,
  safeRelativePath,
  writeTarFile,
  yieldEventLoop,
  type ArchiveEntry,
  type SkippedItem,
} from "./moveFiles";
import { gitCheckIgnored, gitIsTracked, gitRepoRoot } from "./moveGit";

export interface PeerFilesDeps {
  self: () => { id: string; name: string; home: string };
  machineList: () => { machines: Array<Record<string, unknown>> };
  peerFetch: (machineId: string, path: string, init?: RequestInit) => Promise<Response>;
  sessionDirectory: (sessionID: string) => Promise<string>;
}

export interface PeerRequester {
  id: string;
  encrypted: boolean;
}

export interface PeerFilesApi {
  handlePeerFilesInfo: (body: Record<string, unknown>, peer: PeerRequester) => Promise<Response>;
  handlePeerFilesArchive: (body: Record<string, unknown>, peer: PeerRequester) => Promise<Response>;
  agentGetFiles: (body: Record<string, unknown>) => Promise<{ output: string }>;
}

export function createPeerFiles(deps: PeerFilesDeps): PeerFilesApi {
  interface CollectPlan {
    mode: "file" | "dir" | "multi";
    files: number;
    totalBytes: number;
    skipped: SkippedItem[];
    archiveRelPaths: Array<{ rel: string; abs: string; kind: "file" | "dir" | "symlink" }>;
  }

  async function prepareCollectFiles(body: Record<string, unknown>, peer: PeerRequester): Promise<CollectPlan> {
    const requesterId = typeof body.requesterId === "string" ? body.requesterId : "";
    const self = deps.self();
    if (!peer || typeof peer.id !== "string" || peer.id.length === 0 || peer.id === self.id) {
      throw new MoveHttpError(403, "peer identity is required");
    }
    if (requesterId !== peer.id) {
      throw new MoveHttpError(403, "requester does not match the authenticated peer");
    }
    const list = deps.machineList();
    const requester = list.machines.find((m) => m.id === requesterId);
    if (!requester) throw new MoveHttpError(404, "unknown requester machine");
    const encrypted = peer.encrypted === true;
    const rawPaths = Array.isArray(body.paths) ? body.paths : null;
    if (!rawPaths || rawPaths.length === 0 || !rawPaths.every((p) => typeof p === "string" && p.length > 0)) {
      throw new MoveHttpError(400, "paths must be a non-empty array of strings");
    }
    const sourceHome = self.home;
    const expanded: string[] = [];
    for (const raw of rawPaths as string[]) {
      const abs = expandHomePath(raw, sourceHome);
      if (!pathExists(abs)) throw new MoveHttpError(404, `path not found on source machine: ${raw}`);
      expanded.push(abs);
    }
    const mode: CollectPlan["mode"] =
      expanded.length > 1 ? "multi" : (() => {
        try {
          return lstatSync(expanded[0]!).isDirectory() ? "dir" : "file";
        } catch {
          return "file";
        }
      })();
    const skipped: SkippedItem[] = [];
    const archiveEntries: Array<{ rel: string; abs: string; kind: "file" | "dir" | "symlink" }> = [];
    let files = 0;
    let totalBytes = 0;
    const repoCache = new Map<string, string | null>();

    const isIgnoredFile = async (abs: string): Promise<boolean> => {
      if (isSensitivePath(abs)) return true;
      let dir = dirname(abs);
      let root: string | null = null;
      if (repoCache.has(dir)) root = repoCache.get(dir)!;
      else {
        while (true) {
          const found = await gitRepoRoot(dir);
          if (found) {
            root = found;
            break;
          }
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
        repoCache.set(dirname(abs), root);
      }
      if (!root || !isInside(root, abs)) return isKeyLikePath(abs);
      const rel = abs.slice(root.length + 1).split(sep).join("/");
      const tracked = await gitIsTracked(root, rel);
      if (tracked) return false;
      if (isKeyLikePath(rel)) return true;
      return await gitCheckIgnored(root, rel);
    };

    const considerFile = async (abs: string, relOut: string): Promise<void> => {
      const st = await lstatAsync(abs);
      if (st.isSymbolicLink()) {
        let target = "";
        try {
          target = await readlinkAsync(abs);
        } catch {
          skipped.push({ path: relOut, reason: "unreadable symlink" });
          return;
        }
        if (!isSafeSymlinkTarget(sourceHome, abs, target)) {
          skipped.push({ path: relOut, reason: "symlink escapes the source home" });
          return;
        }
        if (!encrypted && (await isIgnoredFile(abs) || isKeyLikePath(relOut))) {
          skipped.push({ path: relOut, reason: "needs an encrypted link" });
          return;
        }
        archiveEntries.push({ rel: relOut, abs, kind: "symlink" });
        return;
      }
      if (!st.isFile()) {
        skipped.push({ path: relOut, reason: "not a regular file" });
        return;
      }
      if (!encrypted && ((await isIgnoredFile(abs)) || isKeyLikePath(relOut))) {
        skipped.push({ path: relOut, reason: "needs an encrypted link" });
        return;
      }
      files++;
      totalBytes += st.size;
      archiveEntries.push({ rel: relOut, abs, kind: "file" });
    };

    let walked = 0;
    const walk = async (dir: string, relPrefix: string): Promise<void> => {
      let list;
      try {
        list = await readdirAsync(dir, { withFileTypes: true });
      } catch {
        skipped.push({ path: relPrefix || ".", reason: "unreadable directory" });
        return;
      }
      list.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of list) {
        if (++walked % 64 === 0) await yieldEventLoop();
        const abs = join(dir, ent.name);
        const rel = relPrefix === "" ? ent.name : `${relPrefix}/${ent.name}`;
        let st;
        try {
          st = await lstatAsync(abs);
        } catch {
          skipped.push({ path: rel, reason: "unreadable entry" });
          continue;
        }
        if (st.isSymbolicLink()) {
          await considerFile(abs, rel);
          continue;
        }
        if (st.isDirectory()) {
          archiveEntries.push({ rel, abs, kind: "dir" });
          await walk(abs, rel);
          continue;
        }
        await considerFile(abs, rel);
      }
    };

    if (mode === "multi") {
      const seenNames = new Set<string>();
      for (const abs of expanded) {
        const baseName = basename(abs);
        if (seenNames.has(baseName)) throw new MoveHttpError(400, `duplicate destination name: ${baseName}`);
        seenNames.add(baseName);
        const st = await lstatAsync(abs);
        if (st.isSymbolicLink()) {
          await considerFile(abs, baseName);
          continue;
        }
        if (st.isDirectory()) {
          archiveEntries.push({ rel: baseName, abs, kind: "dir" });
          await walk(abs, baseName);
        } else {
          await considerFile(abs, baseName);
        }
      }
    } else if (mode === "dir") {
      const abs = expanded[0]!;
      await walk(abs, "");
    } else {
      await considerFile(expanded[0]!, basename(expanded[0]!));
    }
    if (archiveEntries.filter((e) => e.kind === "file").length === 0 && mode !== "dir") {
      throw new MoveHttpError(400, "no files could be transferred (ignored files require an encrypted link)");
    }
    return { mode, files, totalBytes, skipped, archiveRelPaths: archiveEntries };
  }

  async function handlePeerFilesInfo(body: Record<string, unknown>, peer: PeerRequester): Promise<Response> {
    const plan = await prepareCollectFiles(body, peer);
    return Response.json({
      ok: true,
      mode: plan.mode,
      files: plan.files,
      totalBytes: plan.totalBytes,
      skipped: plan.skipped,
    });
  }

  async function handlePeerFilesArchive(body: Record<string, unknown>, peer: PeerRequester): Promise<Response> {
    const plan = await prepareCollectFiles(body, peer);
    const tempDir = mkdtempSync(join(tmpdir(), "webui-move-getfiles-"));
    const tarPath = join(tempDir, "files.tar");
    try {
      const entries: ArchiveEntry[] = [];
      for (const e of plan.archiveRelPaths) {
        if (e.kind === "file" || e.kind === "dir" || e.kind === "symlink") entries.push({ abs: e.abs, name: e.rel });
      }
      await writeTarFile(tarPath, entries);
    } catch (err) {
      rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
    const file = Bun.file(tarPath);
    const stream = file.stream();
    const reader = stream.getReader();
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            try {
              rmSync(tempDir, { recursive: true, force: true });
            } catch {
              /* ignore */
            }
            controller.close();
            return;
          }
          if (value) controller.enqueue(value);
        } catch (err) {
          try {
            rmSync(tempDir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
          controller.error(err);
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      },
    });
    return new Response(wrapped, {
      headers: {
        "content-type": "application/x-tar",
        "x-move-mode": plan.mode,
        "x-move-files": String(plan.files),
      },
    });
  }

  // ---- Agent get-files orchestration --------------------------------------

  async function agentGetFiles(body: Record<string, unknown>): Promise<{ output: string }> {
    const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
    const fromId = typeof body.from === "string" ? body.from : "";
    const destinationRaw = typeof body.destination === "string" ? body.destination : "";
    const paths = Array.isArray(body.paths) ? body.paths : null;
    if (!/^ses/.test(sessionID)) throw new MoveHttpError(400, "sessionID is required");
    if (!fromId) throw new MoveHttpError(400, "from is required");
    if (!paths || paths.length === 0 || !paths.every((p) => typeof p === "string" && p.length > 0)) {
      throw new MoveHttpError(400, "paths must be a non-empty array of strings");
    }
    const self = deps.self();
    if (fromId === self.id) throw new MoveHttpError(400, "from must be another paired machine");
    const list = deps.machineList();
    const srcMachine = list.machines.find((m) => m.id === fromId);
    if (!srcMachine) throw new MoveHttpError(404, `unknown machine: ${fromId}`);
    if (srcMachine.online !== true) throw new MoveHttpError(503, `machine ${srcMachine.name ?? fromId} is offline`);
    const sessDir = await deps.sessionDirectory(sessionID);
    const destAbs = realInside(sessDir, destinationRaw);
    if (!destAbs) throw new MoveHttpError(400, "destination must be a new relative path under the session directory");
    if (pathExists(destAbs.abs)) throw new MoveHttpError(409, `destination already exists: ${destinationRaw}`);
    // Validate no ancestor symlink escapes; realInside did that.
    const destRel = safeRelativePath(destinationRaw);
    if (!destRel) throw new MoveHttpError(400, "invalid destination path");

    const infoRes = await deps.peerFetch(fromId, "/api/webui/move/peer/files-info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requesterId: self.id, paths }),
    });
    const infoText = await infoRes.text();
    let infoJson: Record<string, unknown> = {};
    try {
      infoJson = infoText ? (JSON.parse(infoText) as Record<string, unknown>) : {};
    } catch {
      infoJson = { error: infoText.slice(0, 200) };
    }
    if (!infoRes.ok) {
      const msg = typeof infoJson.error === "string" ? infoJson.error : `source refused request (HTTP ${infoRes.status})`;
      throw new MoveHttpError(infoRes.status >= 400 && infoRes.status < 500 ? infoRes.status : 502, msg);
    }
    const mode = infoJson.mode === "dir" || infoJson.mode === "multi" ? infoJson.mode : "file";

    const archiveRes = await deps.peerFetch(fromId, "/api/webui/move/peer/files-archive", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requesterId: self.id, paths }),
    });
    if (!archiveRes.ok || !archiveRes.body) {
      const t = await archiveRes.text().catch(() => "");
      let msg = `source archive failed (HTTP ${archiveRes.status})`;
      try {
        const j = JSON.parse(t) as Record<string, unknown>;
        if (typeof j.error === "string") msg = j.error;
      } catch {
        /* ignore */
      }
      throw new MoveHttpError(502, msg);
    }
    // The skipped list travels only in the files-info response body (never in
    // an HTTP response header, which the link layer bounds at 1 MB).
    const skipped: SkippedItem[] = Array.isArray(infoJson.skipped)
      ? (infoJson.skipped as Array<Record<string, unknown>>).map((s) => ({ path: String(s.path ?? ""), reason: String(s.reason ?? "") }))
      : [];
    const tmpDir = mkdtempSync(join(tmpdir(), "webui-move-gotfiles-"));
    const created: string[] = [];
    try {
      const tarPath = join(tmpDir, "incoming.tar");
      const fh = await open(tarPath, "w", 0o600);
      const reader = archiveRes.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) await fh.write(value);
        }
      } finally {
        await fh.close();
      }
      const extracted = join(tmpDir, "extract");
      mkdirSync(extracted, { mode: 0o700 });
      await extractTarSafely(tarPath, extracted);
      // Create parent directories inside the session directory, tracking only new ones.
      const destParent = dirname(destAbs.abs);
      const missingParents: string[] = [];
      let walkUp = destParent;
      while (!pathExists(walkUp) && isInside(destAbs.realBase, walkUp)) {
        missingParents.unshift(walkUp);
        const p = dirname(walkUp);
        if (p === walkUp) break;
        walkUp = p;
      }
      for (const p of missingParents) {
        mkdirSync(p, { mode: 0o755 });
        created.push(p);
      }
      const entries = readdirSync(extracted).filter((n) => n !== "." && n !== "..");
      if (mode === "file") {
        const srcFile = entries.length === 1 ? join(extracted, entries[0]!) : null;
        if (!srcFile) throw new Error("source archive did not contain one entry");
        const st = lstatSync(srcFile);
        if (st.isSymbolicLink()) {
          symlinkSync(readlinkSync(srcFile), destAbs.abs);
        } else if (st.isFile()) {
          await copyFileStreaming(srcFile, destAbs.abs, { mode: st.mode & 0o7777 });
        } else {
          throw new Error("source archive did not contain one file");
        }
        created.push(destAbs.abs);
      } else {
        mkdirSync(destAbs.abs, { mode: 0o755 });
        created.push(destAbs.abs);
        for (const name of entries) {
          await copyTreeEntry(join(extracted, name), join(destAbs.abs, name), created, destAbs.abs);
        }
      }
      const skippedText = skipped.length > 0 ? ` Skipped: ${skipped.map((s) => `${s.path} (${s.reason})`).join(", ")}.` : "";
      return {
        output: `Copied ${String(infoJson.files ?? 0)} file(s) from ${String(srcMachine.name ?? fromId)} into ${destRel} under the session directory.${skippedText}`,
      };
    } catch (err) {
      removeCreated(created);
      throw new MoveHttpError(400, err instanceof Error ? err.message : String(err));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async function copyTreeEntry(src: string, dest: string, created: string[], base: string): Promise<void> {
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(src);
      if (!isSafeSymlinkTarget(base, dest, target)) return;
      symlinkSync(target, dest);
      created.push(dest);
      return;
    }
    if (st.isDirectory()) {
      mkdirSync(dest, { mode: st.mode & 0o777 });
      chmodSync(dest, st.mode & 0o7777);
      created.push(dest);
      for (const name of readdirSync(src).sort()) {
        await copyTreeEntry(join(src, name), join(dest, name), created, base);
      }
      return;
    }
    if (!st.isFile()) return;
    await copyFileStreaming(src, dest, { mode: st.mode & 0o7777 });
    created.push(dest);
  }
  return { handlePeerFilesInfo, handlePeerFilesArchive, agentGetFiles };
}
