/**
 * Shared file item bytes over the encrypted machine link: stream a unit as a
 * tar whose every file the receiver verifies, and download such a tar with a
 * size cap. Nothing here touches the config folder.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { normalizeRequirementsField, type FileItemValue } from "./contract";
import { FOLDER_KINDS } from "./fileUnit";
import { writeTarFile, type ArchiveEntry } from "../machines/moveFiles";
import { canonicalExtensionManifest, readExtensionManifest } from "../userExtensions";

export async function downloadArchive(
  peerRequest: (peerId: string, method: string, path: string, body?: string) => Promise<Response>,
  peerId: string,
  id: string,
  value: FileItemValue,
  tarPath: string,
  selfReviewed: boolean,
): Promise<void> {
  const path =
    `/api/webui/shared-settings/peer/file?id=${encodeURIComponent(id)}&hash=${encodeURIComponent(value.hash)}` +
    (selfReviewed ? "&reviewed=1" : "");
  const res = await peerRequest(peerId, "GET", path);
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const err = new Error(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  const maxBytes = value.size + value.files.length * 4096 + 64 * 1024;
  const file = await open(tarPath, "w", 0o600);
  let total = 0;
  try {
    for await (const chunk of res.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error("archive too large");
      await file.write(chunk);
    }
  } finally {
    await file.close().catch(() => undefined);
  }
}

/** The tar of a unit whose hash was just checked; the receiver verifies every file. */
export async function streamUnitArchive(
  unitAbs: string,
  tmpRoot: string,
  value: FileItemValue,
): Promise<Response> {
  const { kind } = value;
  mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(tmpRoot, "send-"));
  const cleanup = (): void => rmSync(tmp, { recursive: true, force: true });
  try {
    const entries: ArchiveEntry[] = value.files.map((file) => ({
      abs: FOLDER_KINDS.has(kind) ? join(unitAbs, file.path) : unitAbs,
      name: file.path,
    }));
    const manifest = kind === "extension" ? entries.find((e) => e.name === "manifest.json") : undefined;
    if (manifest) {
      const read = readExtensionManifest(unitAbs);
      if (read.status !== "ok") throw new Error("source manifest changed");
      manifest.abs = join(tmp, "manifest.json");
      writeFileSync(manifest.abs, canonicalExtensionManifest(read.manifest));
      chmodSync(manifest.abs, value.files.find((f) => f.path === "manifest.json")!.mode);
    }
    const tar = join(tmp, "files.tar");
    await writeTarFile(tar, entries);
    const reader = Bun.file(tar).stream().getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.value) controller.enqueue(next.value);
          if (next.done) {
            cleanup();
            controller.close();
          }
        } catch (err) {
          cleanup();
          controller.error(err);
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
        cleanup();
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-tar" } });
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Platform/program requirements this machine does not meet. */
export function unmetRequirements(
  value: FileItemValue | null,
  platform: string,
  hasProgram: (name: string) => boolean,
): string[] {
  const req = value ? normalizeRequirementsField(value.requirements) : undefined;
  const out: string[] = [];
  const here = normalizePlatform(platform);
  if (req?.platforms?.length && !req.platforms.map(normalizePlatform).includes(here)) {
    out.push(`platform ${req.platforms.join("/")}`);
  }
  for (const program of req?.programs ?? []) if (!hasProgram(program)) out.push(`program ${program}`);
  return out;
}

export function normalizePlatform(raw: string): string {
  const p = raw.trim().toLowerCase();
  if (p === "macos" || p === "osx" || p === "mac") return "darwin";
  if (p === "windows" || p === "win") return "win32";
  return p;
}
