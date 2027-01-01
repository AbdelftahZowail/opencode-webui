#!/usr/bin/env bun
/**
 * Shared file items check (sharing step 2).
 *
 *   bun run scripts/uitest/file-items-check.ts
 *
 * Pure in-process managers over throwaway config directories. Covers new /
 * changed / deleted units, both-changed newest-wins with backup, a three
 * machine chain, unencrypted refusal, Git compare mode, traversal/symlink
 * refusal, interrupted downloads, missing requirements, dependency clicks,
 * generated/npm exclusions and separate enabled state. No live service,
 * engine or user config is touched.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings } from "../../server/sharedSettings/sync";
import { emptySharedState, saveSharedState } from "../../server/sharedSettings/store";
import { writeTarFile } from "../../server/machines/moveFiles";

const SCRATCH = mkdtempSync(join(tmpdir(), "webui-file-items-check-"));
let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    const line = `FAIL ${name}${detail ? ` — ${detail}` : ""}`;
    failures.push(line);
    console.log(line);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(50);
  }
  return false;
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeUnitFile(root: string, rel: string, content: string, mode = 0o644): void {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content);
  chmodSync(p, mode);
}

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

function runGit(cwd: string, args: string[]): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "File Items Check",
    GIT_AUTHOR_EMAIL: "check@example.test",
    GIT_COMMITTER_NAME: "File Items Check",
    GIT_COMMITTER_EMAIL: "check@example.test",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const proc = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(proc.stderr).slice(0, 300)}`);
  }
}

interface PeerLink {
  id: string;
  name: string;
  online: boolean;
  encrypted: boolean;
}
interface Node {
  id: string;
  name: string;
  file: string;
  configDir: string;
  extDir: string;
  manager: ReturnType<typeof createSharedSettings>;
  peers: PeerLink[];
  peerFetch?: (peerId: string, method: string, path: string, body?: string) => Promise<Response | null>;
}

function makeNet() {
  const nodes = new Map<string, Node>();
  function add(
    id: string,
    opts: {
      name?: string;
      peers?: Array<Partial<PeerLink> & { id: string }>;
      reviewedPeers?: Array<{ id: string; encrypted?: boolean; online?: boolean }>;
      configDir?: string;
    } = {},
  ): Node {
    const configDir = opts.configDir ?? join(SCRATCH, `${id}-config`);
    const extDir = join(configDir, "webui-extensions");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(extDir, { recursive: true });
    const file = join(SCRATCH, `${id}.json`);
    const state = emptySharedState();
    for (const p of opts.reviewedPeers ?? []) {
      state.peers[p.id] = {
        reviewed: true,
        lastSyncAt: null,
        status: "ok",
        dirty: false,
        encrypted: p.encrypted ?? true,
      };
    }
    saveSharedState(file, state);
    const node: Node = {
      id,
      name: opts.name ?? id,
      file,
      configDir,
      extDir,
      manager: null as unknown as Node["manager"],
      peers: (opts.peers ?? []).map((p) => ({
        id: p.id,
        name: p.name ?? p.id,
        online: p.online ?? true,
        encrypted: p.encrypted ?? true,
      })),
    };
    const manager = createSharedSettings({
      stateFile: file,
      selfId: () => id,
      selfName: () => node.name,
      listDirectPeers: () =>
        node.peers.map((p) => ({
          id: p.id,
          name: p.name,
          online: p.online,
          encrypted: p.online ? p.encrypted : false,
        })),
      getPeerLinkInfo: (peerId) => {
        const p = node.peers.find((x) => x.id === peerId);
        if (!p) return { known: false, online: false, encrypted: false, name: "" };
        return { known: true, online: p.online, encrypted: p.online ? p.encrypted : false, name: p.name };
      },
      peerRequest: async (peerId, method, path, body) => {
        const intercepted = node.peerFetch ? await node.peerFetch(peerId, method, path, body) : null;
        if (intercepted) return intercepted;
        const target = nodes.get(peerId);
        if (!target) return Response.json({ error: "unknown machine" }, { status: 404 });
        const req = new Request("http://localhost" + path, {
          method,
          headers: body !== undefined ? { "content-type": "application/json" } : undefined,
          body,
        });
        const handled = await target.manager.handleRequest(req, new URL("http://localhost" + path), {
          trusted: true,
          peer: { id, encrypted: true },
        });
        return handled ?? Response.json({ error: "not found" }, { status: 404 });
      },
      emitEvent: () => undefined,
      fileConfig: {
        configDir,
        extensionDir: extDir,
        scanIntervalMs: 0,
        autoStart: false,
        applyExtensionEnabled: (extId, enabled) => {
          const manifestPath = join(extDir, extId, "manifest.json");
          if (!existsSync(manifestPath)) return;
          let raw: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
            if (parsed && typeof parsed === "object") raw = parsed as Record<string, unknown>;
          } catch {
            raw = {};
          }
          if (enabled) delete raw.disabled;
          else raw.disabled = true;
          writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
        },
      },
    });
    node.manager = manager;
    nodes.set(id, node);
    return node;
  }
  return { add, nodes };
}

async function localJson(
  node: Node,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const req = new Request("http://localhost" + path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await node.manager.handleRequest(req, new URL("http://localhost" + path), { trusted: false });
  const text = res ? await res.text() : "";
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res?.status ?? 0, body: parsed, text };
}

async function peerPost(
  node: Node,
  senderId: string,
  path: string,
  body: unknown,
  encrypted = true,
): Promise<{ status: number; body: any; text: string }> {
  const req = new Request("http://localhost" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await node.manager.handleRequest(req, new URL("http://localhost" + path), {
    trusted: true,
    peer: { id: senderId, encrypted },
  });
  const text = res ? await res.text() : "";
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res?.status ?? 0, body: parsed, text };
}

async function snapshot(node: Node): Promise<any> {
  return (await localJson(node, "GET", "/api/webui/shared-settings")).body;
}

async function scan(node: Node): Promise<any> {
  const res = await localJson(node, "POST", "/api/webui/shared-settings/files/scan", {});
  return res.body?.files;
}

async function syncFrom(node: Node, peerId?: string): Promise<void> {
  await localJson(node, "POST", "/api/webui/shared-settings/sync", peerId ? { peerId } : {});
}

function statusOf(snap: any, id: string): any {
  return snap?.files?.entries?.[id];
}

function scopedAct(peers: Array<Partial<PeerLink> & { id: string }>) {
  return peers.map((p) => ({
    id: p.id,
    name: p.name ?? p.id,
    online: p.online ?? true,
    encrypted: p.encrypted ?? true,
  }));
}

function skillId(name: string): string {
  return `extfile.skill.${name}`;
}

function manifestForSkill(name: string, content: string): any {
  const files = [
    {
      path: "SKILL.md",
      sha256: sha256(content),
      size: Buffer.byteLength(content),
      mode: 0o644,
    },
  ];
  const hash = sha256(
    JSON.stringify({
      format: 1,
      kind: "skill",
      name,
      files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, mode: f.mode })),
    }),
  );
  return {
    format: 1,
    kind: "skill",
    name,
    hash,
    size: Buffer.byteLength(content),
    files,
    skipped: [],
  };
}

function wireItem(id: string, value: unknown, n: number, by: string): Record<string, unknown> {
  return {
    id,
    v: 1,
    rev: { n, by },
    origin: by,
    updatedAt: n,
    deleted: false,
    value,
  };
}

async function main(): Promise<void> {
  const now = Date.now();

  // ---- 1. new, changed, deleted with exclusions and backup restore --------
  {
    const net = makeNet();
    const a = net.add("mch_A", {
      name: "Laptop",
      peers: scopedAct([{ id: "mch_B", name: "VPS" }]),
      reviewedPeers: [{ id: "mch_B" }],
    });
    const b = net.add("mch_B", {
      name: "VPS",
      peers: scopedAct([{ id: "mch_A", name: "Laptop" }]),
      reviewedPeers: [{ id: "mch_A" }],
    });
    const aSkill = join(a.configDir, "skills", "demo");
    writeUnitFile(aSkill, "SKILL.md", "v1\n");
    writeUnitFile(aSkill, "scripts/run.sh", "#!/bin/sh\necho hi\n", 0o755);
    writeUnitFile(aSkill, "node_modules/pkg/index.js", "never sent\n");
    writeUnitFile(aSkill, ".env", "SECRET=1\n");
    writeFileSync(join(aSkill, "big.bin"), "");
    truncateSync(join(aSkill, "big.bin"), 20 * 1024 * 1024 + 1);
    symlinkSync("SKILL.md", join(aSkill, "link"));
    await scan(a);
    const id = skillId("demo");
    const aStatus = statusOf(await snapshot(a), id);
    check(
      "new: local folder becomes a shared file item; node_modules/env/symlink are not sent",
      aStatus?.state === "synced" &&
        aStatus?.skipped?.some((s: any) => s.path === "node_modules/" && s.reason === "node_modules") &&
        aStatus?.skipped?.some((s: any) => s.path === "link" && s.reason === "symlink") &&
        aStatus?.skipped?.some((s: any) => s.path === ".env" && s.reason === "env file") &&
        aStatus?.skipped?.some((s: any) => s.path === "big.bin" && s.reason === "over 20 MB"),
      `state=${aStatus?.state} skipped=${JSON.stringify(aStatus?.skipped)}`,
    );
    await syncFrom(a, "mch_B");
    const bApplied = await pollUntil(async () => {
      const s = await snapshot(b);
      return statusOf(s, id)?.state === "synced";
    });
    const bSnap = await snapshot(b);
    const bSkill = join(b.configDir, "skills", "demo");
    const bVersion = await snapshot(b);
    const version = bVersion.items[id]?.value;
    check(
      "new: peer gets the whole folder, mode preserved, excluded files absent, origin shown",
      bApplied &&
        readText(join(bSkill, "SKILL.md")) === "v1\n" &&
        (lstatSync(join(bSkill, "scripts/run.sh")).mode & 0o777) === 0o755 &&
        !existsSync(join(bSkill, "node_modules")) &&
        !existsSync(join(bSkill, ".env")) &&
        (() => {
          try {
            lstatSync(join(bSkill, "link"));
            return false;
          } catch {
            return true;
          }
        })() &&
        bSnap.items[id]?.origin === "mch_A" &&
        statusOf(bSnap, id)?.originName === "Laptop",
      `applied=${bApplied} origin=${bSnap.items[id]?.origin} files=${version?.files?.map((f: any) => f.path).join(",")}`,
    );
    const v1Hash = version?.hash;

    // changed
    writeUnitFile(aSkill, "SKILL.md", "v2\n");
    await scan(a);
    await syncFrom(a, "mch_B");
    const changedApplied = await pollUntil(async () => {
      const p = join(bSkill, "SKILL.md");
      return existsSync(p) && readText(p) === "v2\n";
    });
    const bAfterChange = await snapshot(b);
    const backedHashes = (() => {
      try {
        return readdirSync(join(SCRATCH, "shared-settings-file-backups", id));
      } catch {
        return [] as string[];
      }
    })();
    check(
      "changed: peer replaces the folder and keeps the old folder in backups",
      changedApplied &&
        bAfterChange.items[id]?.value?.hash !== v1Hash &&
        bAfterChange.items[id]?.backups?.length >= 1 &&
        backedHashes.includes(v1Hash) &&
        readText(join(SCRATCH, "shared-settings-file-backups", id, v1Hash, "unit", "SKILL.md")) === "v1\n",
      `backups=${bAfterChange.items[id]?.backups?.length} dirs=${backedHashes.join(",")}`,
    );

    // deleted (tombstone travels; local removed; backup kept)
    rmSync(aSkill, { recursive: true, force: true });
    await scan(a);
    await syncFrom(a, "mch_B");
    const deletedApplied = await pollUntil(async () => {
      const s = await snapshot(b);
      return s.items[id]?.deleted === true && !existsSync(bSkill);
    });
    const afterDelete = await snapshot(b);
    const v2Hash = bAfterChange.items[id]?.value?.hash;
    const restoreIndex = afterDelete.items[id]?.backups?.findIndex(
      (bk: any) => bk.value?.hash === v2Hash,
    );
    const restoreRes =
      restoreIndex >= 0
        ? await localJson(b, "POST", `/api/webui/shared-settings/item/${encodeURIComponent(id)}/restore`, {
            backupIndex: restoreIndex,
          })
        : { status: 0 };
    const restored = await pollUntil(async () => {
      const p = join(bSkill, "SKILL.md");
      return existsSync(p) && readText(p) === "v2\n";
    });
    check(
      "deleted: tombstone removes the folder on the peer, backup kept and restorable",
      deletedApplied && afterDelete.items[id]?.deleted === true && restoreRes.status === 200 && restored,
      `deleted=${deletedApplied} backups=${afterDelete.items[id]?.backups?.length} restoreIndex=${restoreIndex} restored=${restored}`,
    );
  }

  // ---- 2. both changed: newest wins, old local kept in backup ------------
  {
    const net = makeNet();
    const a = net.add("mch_A", { peers: scopedAct([{ id: "mch_B" }]), reviewedPeers: [{ id: "mch_B" }] });
    const b = net.add("mch_B", { peers: scopedAct([{ id: "mch_A" }]), reviewedPeers: [{ id: "mch_A" }] });
    const id = skillId("both");
    const aSkill = join(a.configDir, "skills", "both");
    writeUnitFile(aSkill, "SKILL.md", "base\n");
    await scan(a);
    await syncFrom(a, "mch_B");
    await pollUntil(async () => statusOf(await snapshot(b), id)?.state === "synced");
    writeUnitFile(aSkill, "SKILL.md", "from A\n");
    await scan(a);
    await sleep(25);
    const bSkill = join(b.configDir, "skills", "both");
    writeUnitFile(bSkill, "SKILL.md", "from B\n");
    await scan(b);
    const bSnapBefore = await snapshot(b);
    const bNewHash = bSnapBefore.items[id]?.value?.hash;
    await syncFrom(b, "mch_A");
    const aApplied = await pollUntil(async () => {
      const p = join(aSkill, "SKILL.md");
      return existsSync(p) && readText(p) === "from B\n";
    });
    const aSnap = await snapshot(a);
    const aOldHash = aSnap.items[id]?.backups?.find((bk: any) => bk.value?.files?.[0]?.sha256 === sha256("from A\n"))
      ?.value?.hash;
    const aBackupContent =
      aOldHash && existsSync(join(SCRATCH, "shared-settings-file-backups", id, aOldHash, "unit", "SKILL.md"))
        ? readText(join(SCRATCH, "shared-settings-file-backups", id, aOldHash, "unit", "SKILL.md"))
        : "";
    check(
      "both changed: newer B wins on A, old A content kept in backup",
      aApplied &&
        aSnap.items[id]?.value?.hash === bNewHash &&
        aSnap.items[id]?.origin === "mch_B" &&
        !!aOldHash &&
        aBackupContent === "from A\n",
      `value=${readText(join(aSkill, "SKILL.md")).trim()} origin=${aSnap.items[id]?.origin} oldHash=${!!aOldHash} backup=${JSON.stringify(aBackupContent)}`,
    );
  }

  // ---- 3. three machines: A-B-C chain converges both ways -----------------
  {
    const net = makeNet();
    const a = net.add("mch_A", { peers: scopedAct([{ id: "mch_B" }]), reviewedPeers: [{ id: "mch_B" }] });
    const b = net.add("mch_B", {
      peers: scopedAct([{ id: "mch_A" }, { id: "mch_C" }]),
      reviewedPeers: [{ id: "mch_A" }, { id: "mch_C" }],
    });
    const c = net.add("mch_C", { peers: scopedAct([{ id: "mch_B" }]), reviewedPeers: [{ id: "mch_B" }] });
    const id = skillId("chain");
    const aSkill = join(a.configDir, "skills", "chain");
    const cSkill = join(c.configDir, "skills", "chain");
    writeUnitFile(aSkill, "SKILL.md", "chain v1\n");
    await scan(a);
    const aRev = (await snapshot(a)).items[id]?.rev;
    await syncFrom(a, "mch_B");
    await pollUntil(async () => statusOf(await snapshot(b), id)?.state === "synced");
    // No manual sync on B: the accepted item is passed on to the third machine.
    const cApplied = await pollUntil(async () => statusOf(await snapshot(c), id)?.state === "synced", 8000);
    const cSnap = await snapshot(c);
    check(
      "three machines: A -> B -> C content transfers and keeps the original revision",
      cApplied &&
        readText(join(cSkill, "SKILL.md")) === "chain v1\n" &&
        cSnap.items[id]?.origin === "mch_A" &&
        cSnap.items[id]?.rev?.by === aRev?.by &&
        cSnap.items[id]?.rev?.n === aRev?.n,
      `applied=${cApplied} origin=${cSnap.items[id]?.origin} rev=${JSON.stringify(cSnap.items[id]?.rev)}`,
    );
    writeUnitFile(cSkill, "SKILL.md", "chain from C\n");
    await scan(c);
    await syncFrom(c, "mch_B");
    const bBack = await pollUntil(async () => {
      const p = join(b.configDir, "skills", "chain", "SKILL.md");
      return existsSync(p) && readText(p) === "chain from C\n";
    });
    await syncFrom(b, "mch_A");
    const aBack = await pollUntil(async () => {
      const p = join(aSkill, "SKILL.md");
      return existsSync(p) && readText(p) === "chain from C\n";
    });
    check("three machines: C -> B -> A converges back", bBack && aBack, `B=${bBack} A=${aBack}`);
  }

  // ---- 4. unencrypted link: nothing sent, peer route refused --------------
  {
    const net = makeNet();
    const a = net.add("mch_A", {
      peers: scopedAct([{ id: "mch_D", encrypted: false }]),
      reviewedPeers: [{ id: "mch_D", encrypted: false }],
    });
    const d = net.add("mch_D", {
      peers: scopedAct([{ id: "mch_A", encrypted: false }]),
      reviewedPeers: [{ id: "mch_A", encrypted: false }],
    });
    const id = skillId("secret-skill");
    const aSkill = join(a.configDir, "skills", "secret-skill");
    writeUnitFile(aSkill, "SKILL.md", "not over plain http\n");
    await scan(a);
    await syncFrom(a, "mch_D");
    await sleep(250);
    const dSnap = await snapshot(d);
    const browserGet = await localJson(
      d,
      "GET",
      `/api/webui/shared-settings/peer/file?id=${encodeURIComponent(id)}&hash=x`,
    );
    const peerGetReq = new Request(
      `http://localhost/api/webui/shared-settings/peer/file?id=${encodeURIComponent(id)}&hash=x`,
      { method: "GET" },
    );
    const peerGetRes = await d.manager.handleRequest(
      peerGetReq,
      new URL("http://localhost/api/webui/shared-settings/peer/file?id=x"),
      { trusted: true, peer: { id: "mch_A", encrypted: false } },
    );
    check(
      "unencrypted: no file item and no file content crosses the link; peer route is 403",
      !dSnap.items[id] &&
        !existsSync(join(d.configDir, "skills", "secret-skill")) &&
        browserGet.status === 403 &&
        peerGetRes?.status === 403,
      `item=${JSON.stringify(dSnap.items[id])} browser=${browserGet.status} peer=${peerGetRes?.status} status=${dSnap.peers?.[0]?.status}`,
    );
  }

  // ---- 5. tracked by Git: compare mode writes nothing; switch writes ------
  {
    const net = makeNet();
    const bConfig = join(SCRATCH, "mch_GIT_B-config");
    mkdirSync(bConfig, { recursive: true });
    runGit(bConfig, ["init", "-q", "-b", "main"]);
    runGit(bConfig, ["config", "user.name", "File Items Check"]);
    runGit(bConfig, ["config", "user.email", "check@example.test"]);
    runGit(bConfig, ["remote", "add", "origin", "https://example.test/org/config.git"]);
    writeUnitFile(join(bConfig, "skills", "tracked-skill"), "SKILL.md", "tracked old\n");
    writeUnitFile(join(bConfig, "skills", "host-only"), "SKILL.md", "host only\n");
    writeFileSync(join(bConfig, ".git", "info", "exclude"), "skills/host-only/\n");
    runGit(bConfig, ["add", "-A"]);
    runGit(bConfig, ["commit", "-q", "-m", "base"]);
    const b = net.add("mch_GIT_B", {
      configDir: bConfig,
      peers: scopedAct([{ id: "mch_GIT_A" }]),
      reviewedPeers: [{ id: "mch_GIT_A" }],
    });
    const a = net.add("mch_GIT_A", {
      peers: scopedAct([{ id: "mch_GIT_B" }]),
      reviewedPeers: [{ id: "mch_GIT_B" }],
    });
    await scan(b);
    const bInit = await snapshot(b);
    const trackedId = skillId("tracked-skill");
    const hostId = skillId("host-only");
    check(
      "git: tracked item starts shared in compare mode; excluded host-only item starts only-this-machine",
      bInit.items[trackedId]?.localOnly === false &&
        statusOf(bInit, trackedId)?.tracked === true &&
        statusOf(bInit, trackedId)?.compareBlocked === true &&
        bInit.files?.compareMode === true &&
        bInit.items[hostId]?.localOnly === true &&
        statusOf(bInit, hostId)?.tracked === false,
      `trackedLocalOnly=${bInit.items[trackedId]?.localOnly} hostLocalOnly=${bInit.items[hostId]?.localOnly} compare=${bInit.files?.compareMode}`,
    );
    writeUnitFile(join(a.configDir, "skills", "tracked-skill"), "SKILL.md", "new from A\n");
    await scan(a);
    await syncFrom(a, "mch_GIT_B");
    await sleep(250);
    const afterRemote = await snapshot(b);
    const trackedPath = join(bConfig, "skills", "tracked-skill", "SKILL.md");
    check(
      "git: tracked path in compare mode receives the item but writes nothing to disk",
      readText(trackedPath) === "tracked old\n" &&
        afterRemote.items[trackedId]?.value?.files?.[0]?.sha256 === sha256("new from A\n") &&
        statusOf(afterRemote, trackedId)?.compareBlocked === true,
      `content=${JSON.stringify(readText(trackedPath))} state=${statusOf(afterRemote, trackedId)?.state}`,
    );
    const cfg = await localJson(b, "POST", "/api/webui/shared-settings/files/config", { replaceGit: true });
    const switched = await pollUntil(async () => readText(trackedPath) === "new from A\n");
    const afterSwitch = await snapshot(b);
    const oldHash = afterRemote.items[trackedId]?.backups?.[0]?.value?.hash;
    const oldBackup =
      oldHash && existsSync(join(SCRATCH, "shared-settings-file-backups", trackedId, oldHash, "unit", "SKILL.md"))
        ? readText(join(SCRATCH, "shared-settings-file-backups", trackedId, oldHash, "unit", "SKILL.md"))
        : "";
    check(
      "git: 'Share through the WebUI instead of Git' writes the tracked path and backs it up",
      cfg.status === 200 &&
        cfg.body?.files?.replaceGit === true &&
        switched &&
        afterSwitch.files?.replaceGit === true &&
        oldBackup === "tracked old\n",
      `cfg=${cfg.status} replace=${afterSwitch.files?.replaceGit} content=${JSON.stringify(readText(trackedPath))} backup=${JSON.stringify(oldBackup)}`,
    );
  }

  // ---- 6. traversal and symlink archives are refused, old folder intact ---
  {
    const net = makeNet();
    const b = net.add("mch_GUARD", {
      peers: scopedAct([{ id: "mch_EVIL" }]),
      reviewedPeers: [{ id: "mch_EVIL" }],
    });
    const travSkill = join(b.configDir, "skills", "guard-trav");
    const linkSkill = join(b.configDir, "skills", "guard-link");
    writeUnitFile(travSkill, "SKILL.md", "safe old\n");
    writeUnitFile(linkSkill, "SKILL.md", "safe old 2\n");
    await scan(b);
    const tarDir = join(SCRATCH, "evil-tars");
    mkdirSync(tarDir, { recursive: true });
    const evilFile = join(tarDir, "evil.txt");
    writeFileSync(evilFile, "new\n");
    const travTar = join(tarDir, "trav.tar");
    await writeTarFile(travTar, [
      { abs: evilFile, name: "SKILL.md" },
      { abs: evilFile, name: "../escape.txt" },
    ]);
    const tarBytes = readFileSync(travTar);
    const symlinkPath = join(tarDir, "safe-link");
    try {
      symlinkSync("SKILL.md", symlinkPath);
    } catch {
      /* already */
    }
    const linkTar = join(tarDir, "link.tar");
    await writeTarFile(linkTar, [
      { abs: evilFile, name: "SKILL.md" },
      { abs: symlinkPath, name: "link" },
    ]);
    const linkBytes = readFileSync(linkTar);
    b.peerFetch = async (_peerId, method, path) => {
      if (method !== "GET" || !path.includes("/peer/file")) return null;
      if (path.includes(encodeURIComponent(skillId("guard-trav")))) {
        return new Response(tarBytes, { status: 200, headers: { "content-type": "application/x-tar" } });
      }
      if (path.includes(encodeURIComponent(skillId("guard-link")))) {
        return new Response(linkBytes, { status: 200, headers: { "content-type": "application/x-tar" } });
      }
      return null;
    };
    const items = [
      wireItem(skillId("guard-trav"), manifestForSkill("guard-trav", "new\n"), now + 5000, "mch_EVIL"),
      wireItem(skillId("guard-link"), manifestForSkill("guard-link", "new\n"), now + 5001, "mch_EVIL"),
    ];
    const res = await peerPost(b, "mch_EVIL", "/api/webui/shared-settings/peer/items", { v: 1, items });
    await sleep(500);
    const snap = await snapshot(b);
    const escapePath = join(b.configDir, "skills", "escape.txt");
    let linkPathExists = true;
    try {
      lstatSync(join(linkSkill, "link"));
    } catch {
      linkPathExists = false;
    }
    check(
      "traversal and symlink archives are refused; old folders stay intact",
      res.status === 200 &&
        readText(join(travSkill, "SKILL.md")) === "safe old\n" &&
        readText(join(linkSkill, "SKILL.md")) === "safe old 2\n" &&
        !existsSync(escapePath) &&
        !linkPathExists &&
        !!statusOf(snap, skillId("guard-trav"))?.error &&
        !!statusOf(snap, skillId("guard-link"))?.error,
      `travErr=${statusOf(snap, skillId("guard-trav"))?.error} linkErr=${statusOf(snap, skillId("guard-link"))?.error} escape=${existsSync(escapePath)} link=${linkPathExists}`,
    );
    b.peerFetch = undefined;
  }

  // ---- 7. cut in the middle: old folder intact, temp cleaned --------------
  {
    const net = makeNet();
    const b = net.add("mch_CUT", {
      peers: scopedAct([{ id: "mch_EVIL2" }]),
      reviewedPeers: [{ id: "mch_EVIL2" }],
    });
    const skill = join(b.configDir, "skills", "cut");
    writeUnitFile(skill, "SKILL.md", "old intact\n");
    await scan(b);
    const manifest = manifestForSkill("cut", "incoming never completes\n");
    const validTarDir = join(SCRATCH, "cut-tar");
    mkdirSync(validTarDir, { recursive: true });
    const newFile = join(validTarDir, "SKILL.md");
    writeFileSync(newFile, "incoming never completes\n");
    const tarPath = join(validTarDir, "valid.tar");
    await writeTarFile(tarPath, [{ abs: newFile, name: "SKILL.md" }]);
    const bytes = readFileSync(tarPath);
    b.peerFetch = async (_peerId, method, path) => {
      if (method !== "GET" || !path.includes("/peer/file")) return null;
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 3))));
            return;
          }
          controller.error(new Error("connection cut"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/x-tar" } });
    };
    await peerPost(b, "mch_EVIL2", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wireItem(skillId("cut"), manifest, now + 6000, "mch_EVIL2")],
    });
    await sleep(500);
    const snap = await snapshot(b);
    const leftovers = readdirSync(join(b.configDir, "skills")).filter((n) => n.startsWith(".webui-shared-files-"));
    check(
      "cut in the middle: old folder stays intact and no temp files remain",
      readText(join(skill, "SKILL.md")) === "old intact\n" &&
        leftovers.length === 0 &&
        !!statusOf(snap, skillId("cut"))?.error,
      `content=${JSON.stringify(readText(join(skill, "SKILL.md")))} leftovers=${leftovers.join(",")} err=${statusOf(snap, skillId("cut"))?.error}`,
    );
    b.peerFetch = undefined;
  }

  // ---- 8. requirements, deps click, generated/npm exclusion, enabled state -
  {
    const net = makeNet();
    const a = net.add("mch_EXT_A", {
      name: "A",
      peers: scopedAct([{ id: "mch_EXT_B" }]),
      reviewedPeers: [{ id: "mch_EXT_B" }],
    });
    const b = net.add("mch_EXT_B", {
      name: "B",
      peers: scopedAct([{ id: "mch_EXT_A" }]),
      reviewedPeers: [{ id: "mch_EXT_A" }],
    });
    const extA = join(a.extDir, "reqext");
    writeUnitFile(extA, "manifest.json", JSON.stringify({
      id: "reqext",
      name: "Requirement extension",
      requires: { platforms: ["plan9"], programs: ["definitely-missing-program-xyz"] },
    }));
    writeUnitFile(extA, "index.tsx", "export function activate() {}\n");
    writeUnitFile(extA, "package.json", JSON.stringify({ name: "reqext", dependencies: { "left-pad": "1.0.0" } }));
    writeUnitFile(extA, "config.json", JSON.stringify({ apiKey: "local only" }));
    writeUnitFile(extA, "state.json", JSON.stringify({ cursor: 2 }));
    const offA = join(a.extDir, "offext");
    writeUnitFile(offA, "manifest.json", JSON.stringify({ id: "offext", name: "Off extension" }));
    writeUnitFile(offA, "index.tsx", "export function activate() {}\n");
    // generated + npm plugins on A must never become shared file items
    writeUnitFile(join(a.configDir, "plugins", "opencode-webui-extra"), "index.js", "// generated\n");
    writeUnitFile(join(a.configDir, "plugins", "npm-plugin"), "package.json", JSON.stringify({ name: "npm-plugin" }));
    writeUnitFile(
      join(a.configDir, "plugins", "npm-plugin"),
      "index.js",
      "// npm\n",
    );
    writeUnitFile(join(a.configDir, "plugins", "opencode-media"), ".opencode-webui.json", JSON.stringify({ managed: true }));
    writeUnitFile(join(a.configDir, "plugins", "opencode-media"), "index.js", "// managed\n");
    writeUnitFile(join(a.configDir, "plugins"), "package.json", JSON.stringify({ dependencies: { "npm-plugin": "1.0.0" } }));
    await scan(a);
    const aSnap = await snapshot(a);
    const extId = "extfile.extension.reqext";
    const offId = "extfile.extension.offext";
    check(
      "generated opencode-webui* / managed / npm plugins are never shared as files",
      !Object.keys(aSnap.items).some((k) => k.startsWith("extfile.plugin.")),
      Object.keys(aSnap.items).filter((k) => k.startsWith("extfile.plugin.")).join(","),
    );
    await syncFrom(a, "mch_EXT_B");
    const firstWave = await pollUntil(async () => {
      const s = await snapshot(b);
      return statusOf(s, extId)?.state === "synced" && statusOf(s, offId)?.state === "synced";
    });
    const bSnap1 = await snapshot(b);
    const reqStatus = statusOf(bSnap1, extId);
    const reqManifest = JSON.parse(readText(join(b.extDir, "reqext", "manifest.json"))) as Record<string, unknown>;
    const offHashBefore = await (async () => {
      const s = await snapshot(a);
      return s.items[offId]?.value?.hash;
    })();
    check(
      "missing platform/program is shown and the extension stays switched off; bun install is only offered",
      firstWave &&
        reqStatus?.missingRequirements?.some((m: string) => m.includes("plan9")) &&
        reqStatus?.missingRequirements?.some((m: string) => m.includes("definitely-missing-program-xyz")) &&
        reqManifest.disabled === true &&
        reqStatus?.needsBunInstall === true &&
        !existsSync(join(b.extDir, "reqext", "node_modules")) &&
        !existsSync(join(b.extDir, "reqext", "config.json")) &&
        !existsSync(join(b.extDir, "reqext", "state.json")) &&
        reqStatus?.skipped?.some((sk: any) => sk.path === "config.json" && sk.reason === "extension config/state") &&
        reqStatus?.skipped?.some((sk: any) => sk.path === "state.json" && sk.reason === "extension config/state"),
      `state=${reqStatus?.state} disabled=${String(reqManifest.disabled)} needsInstall=${reqStatus?.needsBunInstall} missing=${JSON.stringify(reqStatus?.missingRequirements)}`,
    );
    // Turn off/on separately from the files: file hash stays unchanged.
    a.manager.recordExtensionEnabled("offext", false);
    await syncFrom(a, "mch_EXT_B");
    const turnedOff = await pollUntil(async () => {
      const s = await snapshot(b);
      return s.items["ext.enabled.offext"]?.value === false &&
        JSON.parse(readText(join(b.extDir, "offext", "manifest.json"))).disabled === true;
    });
    const aSnap2 = await snapshot(a);
    check(
      "turned on/off is shared separately from the folder files (file hash unchanged)",
      turnedOff &&
        aSnap2.items[offId]?.value?.hash === offHashBefore &&
        JSON.parse(readText(join(b.extDir, "offext", "manifest.json"))).disabled === true,
      `turnedOff=${turnedOff} hashSame=${aSnap2.items[offId]?.value?.hash === offHashBefore}`,
    );
    await syncFrom(a, "mch_EXT_B");
    await syncFrom(b, "mch_EXT_A");
    const offHashAfter = (await snapshot(a)).items[offId]?.value?.hash;
    check(
      "toggling enabled does not change the folder manifest hash",
      offHashAfter === offHashBefore,
      `before=${offHashBefore?.slice(0, 8)} after=${offHashAfter?.slice(0, 8)}`,
    );
  }
}

try {
  await main();
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(`\nfile-items-check: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
