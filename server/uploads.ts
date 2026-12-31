/**
 * Composer file uploads — core proxy-local storage.
 *
 *   POST   /api/webui/uploads?name=<file>&session=<id>   raw request body
 *          -> 200 { path, name, size }
 *   DELETE /api/webui/uploads?path=<absolute stored path>&session=<id>
 *          -> 200 { ok: true }   (the path must live in that session's dir)
 *
 * Files live under <webui state>/uploads/<session or "new">/, outside every
 * repository, and are kept until explicitly deleted. Auth is the same cookie
 * gate as every other /api route (server/index.ts runs it before this hook).
 */

import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { stateBaseDir } from "./auth";

export const UPLOADS_PATH = "/api/webui/uploads";
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;

function uploadsRoot(): string {
  return join(stateBaseDir(), "opencode-webui", "uploads");
}

function maxUploadBytes(): number {
  const raw = process.env.WEBUI_UPLOAD_MAX_BYTES;
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_MAX_BYTES;
}

function maxLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  if (bytes >= 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${bytes} bytes`;
}

function safeSession(raw: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "__draft__") return "new";
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return cleaned || "new";
}

function safeFileName(raw: string | null): string {
  let name = (raw ?? "").replace(/\\/g, "/").split("/").pop() ?? "file";
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  name = name.replace(/^\.+/, "");
  if (!name) name = "file";
  if (name.length > 180) name = name.slice(0, 180);
  return name;
}

function openUnique(dir: string, base: string): { fd: number; full: string; name: string } {
  const dot = base.lastIndexOf(".");
  const hasExt = dot > 0;
  const stem = hasExt ? base.slice(0, dot) : base;
  const ext = hasExt ? base.slice(dot) : "";
  for (let i = 0; i < 10_000; i++) {
    const name = i === 0 ? base : `${stem}-${i}${ext}`;
    const full = join(dir, name);
    try {
      const fd = openSync(full, "wx", 0o600);
      try {
        chmodSync(full, 0o600);
      } catch {
        /* best effort */
      }
      return { fd, full, name };
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error("could not allocate a unique upload name");
}

async function postUpload(req: Request, url: URL): Promise<Response> {
  const cap = maxUploadBytes();
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > cap) {
    return Response.json(
      { error: `file too large (max ${maxLabel(cap)})` },
      { status: 413 },
    );
  }
  const session = safeSession(url.searchParams.get("session"));
  const requested = safeFileName(url.searchParams.get("name"));
  const root = resolve(uploadsRoot());
  const dir = join(root, session);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return Response.json({ error: "could not create upload directory" }, { status: 500 });
  }
  let opened: { fd: number; full: string; name: string };
  try {
    opened = openUnique(dir, requested);
  } catch {
    return Response.json({ error: "could not create upload file" }, { status: 500 });
  }
  let size = 0;
  let closed = false;
  const cleanup = () => {
    if (!closed) {
      try {
        closeSync(opened.fd);
      } catch {
        /* already closed */
      }
      closed = true;
    }
    try {
      unlinkSync(opened.full);
    } catch {
      /* never created or already removed */
    }
  };
  try {
    const reader = req.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        size += value.byteLength;
        if (size > cap) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          cleanup();
          return Response.json(
            { error: `file too large (max ${maxLabel(cap)})` },
            { status: 413 },
          );
        }
        let offset = 0;
        while (offset < value.byteLength) {
          const written = writeSync(opened.fd, value, offset, value.byteLength - offset);
          if (written <= 0) throw new Error("short write");
          offset += written;
        }
      }
    }
    closeSync(opened.fd);
    closed = true;
  } catch (err) {
    cleanup();
    return Response.json(
      { error: err instanceof Error ? err.message : "upload failed" },
      { status: 500 },
    );
  }
  return Response.json({ path: opened.full, name: opened.name, size });
}

function deleteUpload(url: URL): Response {
  const raw = url.searchParams.get("path") ?? "";
  if (!raw) return Response.json({ error: "path is required" }, { status: 400 });
  const rawSession = (url.searchParams.get("session") ?? "").trim();
  if (!rawSession) return Response.json({ error: "session is required" }, { status: 400 });
  const session = safeSession(rawSession);
  let rootReal: string;
  try {
    rootReal = realpathSync(uploadsRoot());
  } catch {
    return Response.json({ error: "upload not found" }, { status: 404 });
  }
  let sessionDir: string;
  try {
    sessionDir = realpathSync(join(rootReal, session));
  } catch {
    return Response.json({ error: "upload not found" }, { status: 404 });
  }
  if (!sessionDir.startsWith(rootReal + sep)) {
    return Response.json({ error: "session directory is outside the uploads directory" }, { status: 403 });
  }
  const candidate = resolve(raw);
  let targetReal: string;
  try {
    targetReal = realpathSync(candidate);
  } catch {
    return Response.json({ error: "upload not found" }, { status: 404 });
  }
  if (!targetReal.startsWith(rootReal + sep)) {
    return Response.json({ error: "path is outside the uploads directory" }, { status: 403 });
  }
  if (!targetReal.startsWith(sessionDir + sep)) {
    return Response.json({ error: "upload does not belong to this session" }, { status: 403 });
  }
  try {
    if (!statSync(targetReal).isFile()) {
      return Response.json({ error: "not a file" }, { status: 400 });
    }
    unlinkSync(targetReal);
  } catch {
    return Response.json({ error: "upload not found" }, { status: 404 });
  }
  return Response.json({ ok: true });
}

export async function handleUploadRequest(req: Request, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== UPLOADS_PATH && !path.startsWith(`${UPLOADS_PATH}/`)) return null;
  if (path !== UPLOADS_PATH) return Response.json({ error: "not found" }, { status: 404 });
  if (req.method === "POST") return postUpload(req, url);
  if (req.method === "DELETE") return deleteUpload(url);
  return Response.json(
    { error: "method not allowed" },
    { status: 405, headers: { allow: "POST, DELETE" } },
  );
}
