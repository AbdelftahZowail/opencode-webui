/**
 * HTTP entrypoints for shared settings: cookie-only browser routes and the
 * encrypted-link peer routes. Browser routes are also denied over links in
 * machines/index.ts; peer routes require a verified encrypted link identity.
 */

import { readBodyLimited } from "../machines/transport";
import type { PeerIdentity } from "../machines/index";
import {
  MAX_SHARED_PEER_BODY_BYTES,
  isSharedIdShape,
  isSharedItemId,
} from "./contract";
import { SharedItemValidationError } from "./merge";
import type { SharedItem } from "./store";

export interface SharedSettingsRoutesTarget {
  getSnapshotPayload: () => unknown;
  seed: (items: Record<string, unknown>, hints: string[]) => unknown | Promise<unknown>;
  syncNow: (peerId?: string) => Promise<unknown>;
  review: (peerId: string, decisions: unknown, defaultChoice?: unknown) => unknown | Promise<unknown>;
  putItem: (id: string, value: unknown, opts: { localOnly?: boolean }) => SharedItem;
  deleteItem: (id: string, opts?: { localOnly?: boolean }) => SharedItem;
  setLocalOnly: (id: string, localOnly: boolean) => SharedItem;
  restoreBackup: (id: string, backupIndex: number) => SharedItem;
  itemView: (item: SharedItem, id?: string) => Record<string, unknown>;
  useKnownValue?: (id: string, peerId: string) => SharedItem;
  handlePeerSync: (senderId: string, body: unknown) => Response | Promise<Response>;
  handlePeerItems: (senderId: string, body: unknown) => Response | Promise<Response>;
  handlePeerFile?: (senderId: string, url: URL) => Response | Promise<Response>;
  getFilesStatus?: () => unknown;
  scanFiles?: () => unknown | Promise<unknown>;
  setFileConfig?: (replaceGit: boolean) => unknown | Promise<unknown>;
  installFileDeps?: (id: string) => unknown | Promise<unknown>;
  applyFileItem?: (id: string) => unknown | Promise<unknown>;
  getEngineStatus?: () => unknown;
  scanEngine?: () => unknown | Promise<unknown>;
  applyEngineItem?: (id: string) => unknown | Promise<unknown>;
  resolveGoneFiles?: (removeEverywhere: boolean) => unknown | Promise<unknown>;
}

export interface SharedSettingsRoutes {
  handleRequest: (
    req: Request,
    url: URL,
    opts: { trusted: boolean; peer?: PeerIdentity },
  ) => Promise<Response | null>;
}

export async function readJsonLimited(
  req: Request,
  max: number,
  allowEmpty = false,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const body = await readBodyLimited(req, max);
  if (!body.ok) {
    return {
      ok: false,
      response: Response.json(
        { error: body.tooLarge ? "request body too large" : "invalid request body" },
        { status: body.tooLarge ? 413 : 400 },
      ),
    };
  }
  if (allowEmpty && body.text.trim() === "") return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return { ok: false, response: Response.json({ error: "invalid JSON body" }, { status: 400 }) };
  }
}

function errorResponse(err: unknown): Response {
  if (err instanceof SharedItemValidationError) {
    return Response.json({ error: err.message }, { status: err.status });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/too large/i.test(msg)) {
    return Response.json({ error: "shared settings store too large" }, { status: 413 });
  }
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 600) {
    return Response.json({ error: msg }, { status });
  }
  return Response.json({ error: "shared settings error" }, { status: 500 });
}

export function createSharedSettingsRoutes(target: SharedSettingsRoutesTarget): SharedSettingsRoutes {
  async function handleRequest(
    req: Request,
    url: URL,
    opts: { trusted: boolean; peer?: PeerIdentity },
  ): Promise<Response | null> {
    const path = url.pathname;
    if (!path.startsWith("/api/webui/shared-settings")) return null;
    const method = req.method.toUpperCase();
    const peer = opts.peer;

    if (path.startsWith("/api/webui/shared-settings/peer/")) {
      // Identity and encryption come from the live link connection, never a
      // stored pairing flag. Browser cookie calls have no peer identity.
      if (!peer || peer.encrypted !== true || opts.trusted !== true) {
        return Response.json({ error: "encrypted link required" }, { status: 403 });
      }
      if (path === "/api/webui/shared-settings/peer/file") {
        if (method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
        if (!target.handlePeerFile) return Response.json({ error: "not found" }, { status: 404 });
        try {
          return await target.handlePeerFile(peer.id, url);
        } catch (err) {
          return errorResponse(err);
        }
      }
      if (method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
      const body = await readJsonLimited(req, MAX_SHARED_PEER_BODY_BYTES);
      if (!body.ok) return body.response;
      try {
        if (path === "/api/webui/shared-settings/peer/sync") return await target.handlePeerSync(peer.id, body.value);
        if (path === "/api/webui/shared-settings/peer/items") return await target.handlePeerItems(peer.id, body.value);
        return Response.json({ error: "not found" }, { status: 404 });
      } catch (err) {
        return errorResponse(err);
      }
    }

    // Browser-facing routes are local only.
    if (opts.trusted || peer) return Response.json({ error: "forbidden" }, { status: 403 });

    try {
      if (path === "/api/webui/shared-settings" && method === "GET") {
        return Response.json(target.getSnapshotPayload());
      }
      if (path === "/api/webui/shared-settings/files" && method === "GET") {
        if (!target.getFilesStatus) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json(target.getFilesStatus());
      }
      if (path === "/api/webui/shared-settings/engine" && method === "GET") {
        return target.getEngineStatus ? Response.json(target.getEngineStatus()) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (path === "/api/webui/shared-settings/engine/scan" && method === "POST") {
        return target.scanEngine ? Response.json({ ok: true, engine: await target.scanEngine() }) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (path === "/api/webui/shared-settings/engine/apply" && method === "POST") {
        if (!target.applyEngineItem) return Response.json({ error: "not found" }, { status: 404 });
        const body = await readJsonLimited(req, 16 * 1024);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        return b && typeof b.id === "string" ? Response.json(await target.applyEngineItem(b.id)) : Response.json({ error: "id required" }, { status: 400 });
      }
      if (path === "/api/webui/shared-settings/files/scan" && method === "POST") {
        if (!target.scanFiles) return Response.json({ error: "not found" }, { status: 404 });
        const files = await target.scanFiles();
        return Response.json({ ok: true, files });
      }
      if (path === "/api/webui/shared-settings/files/config" && method === "POST") {
        if (!target.setFileConfig) return Response.json({ error: "not found" }, { status: 404 });
        const body = await readJsonLimited(req, 16 * 1024);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        if (!b || typeof b.replaceGit !== "boolean") {
          return Response.json({ error: "replaceGit boolean required" }, { status: 400 });
        }
        const files = await target.setFileConfig(b.replaceGit);
        return Response.json({ ok: true, files });
      }
      if (path === "/api/webui/shared-settings/files/install" && method === "POST") {
        if (!target.installFileDeps) return Response.json({ error: "not found" }, { status: 404 });
        const body = await readJsonLimited(req, 16 * 1024);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        if (!b || typeof b.id !== "string") return Response.json({ error: "id required" }, { status: 400 });
        return Response.json(await target.installFileDeps(b.id));
      }
      if (path === "/api/webui/shared-settings/files/apply" && method === "POST") {
        if (!target.applyFileItem) return Response.json({ error: "not found" }, { status: 404 });
        const body = await readJsonLimited(req, 16 * 1024);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        if (!b || typeof b.id !== "string") return Response.json({ error: "id required" }, { status: 400 });
        await target.applyFileItem(b.id);
        return Response.json({ ok: true });
      }
      if (path === "/api/webui/shared-settings/files/gone" && method === "POST") {
        if (!target.resolveGoneFiles) return Response.json({ error: "not found" }, { status: 404 });
        const body = await readJsonLimited(req, 16 * 1024);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        if (!b || typeof b.removeEverywhere !== "boolean") {
          return Response.json({ error: "removeEverywhere boolean required" }, { status: 400 });
        }
        const files = await target.resolveGoneFiles(b.removeEverywhere);
        return Response.json({ ok: true, files });
      }
      if (path === "/api/webui/shared-settings/seed" && method === "POST") {
        const body = await readJsonLimited(req, MAX_SHARED_PEER_BODY_BYTES);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        const items =
          b?.items && typeof b.items === "object" && !Array.isArray(b.items)
            ? (b.items as Record<string, unknown>)
            : null;
        if (!items) return Response.json({ error: "items object required" }, { status: 400 });
        const hints = Array.isArray(b?.localOnly)
          ? b.localOnly.filter((x): x is string => typeof x === "string")
          : [];
        return Response.json(await target.seed(items, hints));
      }
      if (path === "/api/webui/shared-settings/sync" && method === "POST") {
        const body = await readJsonLimited(req, 16 * 1024, true);
        if (!body.ok) return body.response;
        const peerId =
          body.value &&
          typeof body.value === "object" &&
          typeof (body.value as Record<string, unknown>).peerId === "string"
            ? ((body.value as Record<string, unknown>).peerId as string)
            : undefined;
        return Response.json(await target.syncNow(peerId));
      }
      if (path === "/api/webui/shared-settings/review" && method === "POST") {
        const body = await readJsonLimited(req, 256 * 1024);
        if (!body.ok) return body.response;
        const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
        if (!b || typeof b.peerId !== "string") return Response.json({ error: "peerId required" }, { status: 400 });
        return Response.json(await target.review(b.peerId, b.decisions, b.defaultChoice));
      }
      const itemMatch = /^\/api\/webui\/shared-settings\/item\/([^/]+)(?:\/(local-only|restore|use-known))?$/.exec(path);
      if (itemMatch) {
        let id: string;
        try {
          id = decodeURIComponent(itemMatch[1]!);
        } catch {
          return Response.json({ error: "invalid item id" }, { status: 400 });
        }
        if (!isSharedIdShape(id)) return Response.json({ error: "invalid item id" }, { status: 400 });
        const action = itemMatch[2];
        if (!isSharedItemId(id) && !(!action && method === "DELETE")) {
          return Response.json({ error: "unknown shared setting id" }, { status: 400 });
        }
        const accountOwned = id.startsWith("account.") || id.startsWith("accountactive.");
        if (accountOwned && (method === "PUT" || (action === "restore" && method === "POST"))) {
          return Response.json({ error: "account items are managed by shared accounts" }, { status: 400 });
        }
        if (!action && method === "PUT") {
          const body = await readJsonLimited(req, MAX_SHARED_PEER_BODY_BYTES);
          if (!body.ok) return body.response;
          const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
          if (!b || !Object.prototype.hasOwnProperty.call(b, "value")) {
            return Response.json({ error: "value required" }, { status: 400 });
          }
          const localOnly = typeof b.localOnly === "boolean" ? b.localOnly : undefined;
          const item = target.putItem(id, b.value, localOnly !== undefined ? { localOnly } : {});
          return Response.json({ ok: true, item: target.itemView(item, id) });
        }
        if (!action && method === "DELETE") {
          const item = target.deleteItem(id);
          return Response.json({ ok: true, item: target.itemView(item, id) });
        }
        if (action === "local-only" && method === "PUT") {
          const body = await readJsonLimited(req, 16 * 1024);
          if (!body.ok) return body.response;
          const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
          if (!b || typeof b.localOnly !== "boolean") {
            return Response.json({ error: "localOnly boolean required" }, { status: 400 });
          }
          const item = target.setLocalOnly(id, b.localOnly);
          return Response.json({ ok: true, item: target.itemView(item, id) });
        }
        if (action === "use-known" && method === "POST") {
          if (!target.useKnownValue) return Response.json({ error: "not found" }, { status: 404 });
          const body = await readJsonLimited(req, 16 * 1024);
          if (!body.ok) return body.response;
          const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
          if (!b || typeof b.peerId !== "string") {
            return Response.json({ error: "peerId required" }, { status: 400 });
          }
          const item = target.useKnownValue(id, b.peerId);
          return Response.json({ ok: true, item: target.itemView(item, id) });
        }
        if (action === "restore" && method === "POST") {
          const body = await readJsonLimited(req, 16 * 1024);
          if (!body.ok) return body.response;
          const b = body.value && typeof body.value === "object" ? (body.value as Record<string, unknown>) : null;
          if (!b || typeof b.backupIndex !== "number") {
            return Response.json({ error: "backupIndex number required" }, { status: 400 });
          }
          const item = target.restoreBackup(id, b.backupIndex);
          return Response.json({ ok: true, item: target.itemView(item, id) });
        }
        return Response.json({ error: "method not allowed" }, { status: 405 });
      }
      if (path.startsWith("/api/webui/shared-settings")) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
    } catch (err) {
      return errorResponse(err);
    }
    return null;
  }

  return { handleRequest };
}
