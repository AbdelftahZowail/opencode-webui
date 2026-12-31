/** Composer file uploads: classification, progress XHR, and deletion. */
import { machineUrl } from "./machines";

export interface UploadResult {
  path: string;
  name: string;
  size: number;
}

export interface UploadEntry {
  id: string;
  /** Original display name. */
  name: string;
  size: number;
  status: "uploading" | "done" | "error";
  /** 0..1 while uploading. */
  progress: number;
  /** Absolute stored path once landed. */
  path?: string;
  /** Collision-safe stored basename. */
  storedName?: string;
  error?: string;
  /** Kept while an upload can be retried; released once it lands. */
  file?: File;
}

export interface UploadHandle {
  promise: Promise<UploadResult>;
  abort: () => void;
}

export const TEXT_FILE_MAX_BYTES = 50 * 1024;

const TEXT_EXTENSIONS = new Set([
  "txt", "text", "md", "markdown", "mdx", "json", "jsonc", "json5", "csv", "tsv",
  "log", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "html", "htm",
  "css", "scss", "sass", "less", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts",
  "tsx", "py", "rb", "go", "rs", "java", "kt", "kts", "c", "h", "cpp", "cc",
  "cxx", "hpp", "cs", "php", "sh", "bash", "zsh", "fish", "bat", "ps1", "sql",
  "graphql", "gql", "env", "properties", "gitignore", "dockerfile", "makefile",
]);

export function isTextFile(file: File): boolean {
  const type = (file.type || "").toLowerCase();
  if (type.startsWith("image/") || type.startsWith("audio/") || type.startsWith("video/")) {
    return false;
  }
  if (type.startsWith("text/")) return true;
  if (
    type === "application/json" ||
    type === "application/xml" ||
    type === "application/javascript" ||
    type === "application/x-javascript" ||
    type === "application/x-sh" ||
    type === "application/x-yaml" ||
    type === "application/yaml" ||
    type === "application/toml" ||
    type === "application/x-ndjson" ||
    type === "application/sql"
  ) {
    return true;
  }
  const name = (file.name || "").toLowerCase();
  const base = name.split("/").pop() ?? name;
  if (base === "dockerfile" || base === "makefile" || base.startsWith(".env")) return true;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  return TEXT_EXTENSIONS.has(ext);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Session that owns each landed upload path, so DELETE can name it. */
const uploadSessions = new Map<string, string>();
const uploadMachines = new Map<string, string | null>();

function ownerSession(sessionID: string | undefined): string {
  const trimmed = (sessionID ?? "").trim();
  if (!trimmed || trimmed === "__draft__") return "new";
  return trimmed;
}

/** Recover the owning session folder from a landed upload path (either separator). */
function sessionFromUploadPath(path: string): string | undefined {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (cut <= 0) return undefined;
  const dir = path.slice(0, cut);
  const parentCut = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"));
  const session = dir.slice(parentCut + 1).trim();
  return session || undefined;
}

export function startUpload(
  file: File,
  sessionID: string | undefined,
  onProgress?: (loaded: number, total: number) => void,
  machine?: string | null,
): UploadHandle {
  // An explicit-but-unknown owner must never fall through to local disk.
  const target = arguments.length >= 4 ? machine : null;
  if (target === undefined) {
    return {
      promise: Promise.reject(new Error("Session owner is unknown; cannot upload.")),
      abort: () => {},
    };
  }
  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadResult>((resolve, reject) => {
    const params = new URLSearchParams();
    params.set("name", file.name || "file");
    if (sessionID) params.set("session", sessionID);
    xhr.open("POST", machineUrl(`/api/webui/uploads?${params.toString()}`, target));
    xhr.withCredentials = true;
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress?.(ev.loaded, ev.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText) as UploadResult;
          if (!data || typeof data.path !== "string") throw new Error("invalid upload response");
          uploadSessions.set(data.path, ownerSession(sessionID));
          uploadMachines.set(data.path, target);
          onProgress?.(file.size, file.size);
          resolve(data);
        } catch (err) {
          reject(err instanceof Error ? err : new Error("invalid upload response"));
        }
        return;
      }
      let message = `${xhr.status} ${xhr.statusText}`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string; message?: string };
        if (parsed.error) message = parsed.error;
        else if (parsed.message) message = parsed.message;
      } catch {
        /* plain error body */
      }
      reject(Object.assign(new Error(message), { status: xhr.status }));
    };
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.onabort = () => reject(Object.assign(new Error("upload cancelled"), { name: "AbortError" }));
    onProgress?.(0, file.size);
    xhr.send(file);
  });
  return {
    promise,
    abort: () => {
      try {
        xhr.abort();
      } catch {
        /* already finished */
      }
    },
  };
}

export async function deleteUpload(
  path: string,
  sessionID?: string,
  machine?: string | null,
): Promise<void> {
  const session = sessionID ?? uploadSessions.get(path) ?? sessionFromUploadPath(path);
  if (!session) throw new Error("upload session is unknown");
  const target = arguments.length >= 3 ? machine : (uploadMachines.get(path) ?? null);
  if (target === undefined) throw new Error("Session owner is unknown; cannot delete upload.");
  const params = new URLSearchParams({ path, session });
  const res = await fetch(machineUrl(`/api/webui/uploads?${params.toString()}`, target), {
    method: "DELETE",
  });
  if (res.ok || res.status === 404) {
    uploadSessions.delete(path);
    uploadMachines.delete(path);
    return;
  }
  let message = `${res.status} ${res.statusText}`;
  try {
    const body = (await res.json()) as { error?: string; message?: string };
    if (body.error) message = body.error;
    else if (body.message) message = body.message;
  } catch {
    /* plain body */
  }
  throw new Error(message);
}
