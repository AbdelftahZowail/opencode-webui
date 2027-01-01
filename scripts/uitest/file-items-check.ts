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
  enabledCalls: Array<{ extId: string; enabled: boolean }>;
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
      enabledCalls: [],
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
        quietMs: 0,
        autoStart: false,
        applyExtensionEnabled: (extId, enabled) => {
          node.enabledCalls.push({ extId, enabled });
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

    // gone here: nothing is deleted until the user answers "remove everywhere"
    rmSync(aSkill, { recursive: true, force: true });
    await scan(a);
    const goneSnap = await snapshot(a);
    const goneUnanswered = goneSnap.items[id]?.deleted !== true &&
      (goneSnap.files?.gone ?? []).includes(id) &&
      statusOf(goneSnap, id)?.state === "deleted-here";
    const goneRes = await localJson(a, "POST", "/api/webui/shared-settings/files/gone", {
      removeEverywhere: true,
    });
    check(
      "gone here: a disappeared folder is listed for a choice, nothing tombstoned before it",
      goneUnanswered && goneRes.status === 200 && goneRes.body?.files?.gone?.length === 0,
      `goneUnanswered=${goneUnanswered} gone=${JSON.stringify(goneSnap.files?.gone)}`,
    );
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
    await sleep(20);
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
      wireItem(skillId("guard-trav"), manifestForSkill("guard-trav", "new\n"), Date.now() + 5000, "mch_EVIL"),
      wireItem(skillId("guard-link"), manifestForSkill("guard-link", "new\n"), Date.now() + 5001, "mch_EVIL"),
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
      items: [wireItem(skillId("cut"), manifest, Date.now() + 6000, "mch_EVIL2")],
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

  // ---- 9. first-pairing "this machine's" for an absent item = only there ---
  {
    const net = makeNet();
    const a = net.add("mch_P1A", { name: "A", peers: scopedAct([{ id: "mch_P1B", name: "B" }]) });
    const b = net.add("mch_P1B", { name: "B", peers: scopedAct([{ id: "mch_P1A", name: "A" }]) });
    const aSkill = join(a.configDir, "skills", "demo");
    writeUnitFile(aSkill, "SKILL.md", "from A\n");
    await scan(a);
    await syncFrom(a, "mch_P1B");
    const reviewed = await pollUntil(async () => !!(await snapshot(b)).peers?.[0]?.pendingReview);
    const reviewRes = await localJson(b, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_P1A",
      defaultChoice: "local",
      decisions: [],
    });
    const bSnap = await snapshot(b);
    const item = bSnap.items[skillId("demo")];
    const markerOnlyThere = reviewRes.status === 200 && item?.localOnly === true &&
      item?.deleted === true && item?.rev?.n === 0;
    await syncFrom(b, "mch_P1A");
    await syncFrom(a, "mch_P1B");
    await sleep(150);
    const aSnap = await snapshot(a);
    check(
      "first pairing local on an absent item means only there: no tombstone, peer keeps the skill",
      reviewed && markerOnlyThere && aSnap.items[skillId("demo")]?.deleted === false &&
        existsSync(join(aSkill, "SKILL.md")) && !existsSync(join(b.configDir, "skills", "demo")),
      `res=${reviewRes.status} reviewed=${reviewed} item=${JSON.stringify(item)} aDeleted=${aSnap.items?.[skillId("demo")]?.deleted}`,
    );
  }

  // ---- 10. unreadable manifest: the folder is left alone, not shared -------
  {
    const net = makeNet();
    const a = net.add("mch_U1A", { peers: scopedAct([{ id: "mch_U1B" }]), reviewedPeers: [{ id: "mch_U1B" }] });
    const ext = join(a.extDir, "half");
    writeUnitFile(ext, "index.tsx", "export function activate() {}\n");
    writeUnitFile(ext, "manifest.json", "{ not json");
    await scan(a);
    const s1 = await snapshot(a);
    const id = "extfile.extension.half";
    const refused = !s1.items[id] && statusOf(s1, id)?.error?.includes("manifest unreadable");
    writeUnitFile(ext, "manifest.json", JSON.stringify({ id: "half", name: "Half" }));
    await scan(a);
    const s2 = await snapshot(a);
    check(
      "unreadable manifest: left alone this time, shared once it is readable",
      refused && !!s2.items[id] && statusOf(s2, id)?.state === "synced",
      `s1err=${statusOf(s1, id)?.error} s2state=${statusOf(s2, id)?.state}`,
    );
  }

  // ---- 11. compare mode: local switch works, peer-driven change held back -
  {
    const net = makeNet();
    const bConfig = join(SCRATCH, "mch_GIT_EXT-config");
    mkdirSync(bConfig, { recursive: true });
    runGit(bConfig, ["init", "-q", "-b", "main"]);
    runGit(bConfig, ["config", "user.name", "File Items Check"]);
    runGit(bConfig, ["config", "user.email", "check@example.test"]);
    const ext = join(bConfig, "webui-extensions", "tracked");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "manifest.json"), JSON.stringify({ id: "tracked", name: "Tracked" }, null, 2) + "\n");
    writeUnitFile(ext, "index.tsx", "export function activate() {}\n");
    runGit(bConfig, ["add", "-A"]);
    runGit(bConfig, ["commit", "-q", "-m", "base"]);
    const b = net.add("mch_GIT_EXT", {
      configDir: bConfig,
      peers: scopedAct([{ id: "mch_GIT_PEER" }]),
      reviewedPeers: [{ id: "mch_GIT_PEER" }],
    });
    const a = net.add("mch_GIT_PEER", {
      peers: scopedAct([{ id: "mch_GIT_EXT" }]),
      reviewedPeers: [{ id: "mch_GIT_EXT" }],
    });
    const aExt = join(a.extDir, "tracked");
    writeUnitFile(aExt, "manifest.json", JSON.stringify({ id: "tracked", name: "Tracked" }, null, 2) + "\n");
    writeUnitFile(aExt, "index.tsx", "export function activate() {}\n");
    await scan(a);
    await scan(b);
    // The user's own switch on this machine works in compare mode as on master.
    b.manager.recordExtensionEnabled("tracked", false);
    await sleep(150);
    const localOff = JSON.parse(readText(join(ext, "manifest.json")));
    b.manager.recordExtensionEnabled("tracked", true);
    await sleep(150);
    const localOn = JSON.parse(readText(join(ext, "manifest.json")));
    const bytesAfterLocal = readText(join(ext, "manifest.json"));
    const callsAfterLocal = b.enabledCalls.length;
    check(
      "compare mode: the user's own switch on this machine writes its manifest as on master",
      localOff.disabled === true && localOn.disabled === undefined && callsAfterLocal === 2 &&
        (await snapshot(b)).files?.compareMode === true,
      `off=${JSON.stringify(localOff)} on=${JSON.stringify(localOn)} calls=${callsAfterLocal}`,
    );
    // A switch made on the other machine changes nothing in B's config folder.
    await sleep(20);
    a.manager.recordExtensionEnabled("tracked", false);
    await syncFrom(a, "mch_GIT_EXT");
    await sleep(300);
    const bSnap = await snapshot(b);
    check(
      "compare mode: a switch made on another machine changes nothing in the config folder here",
      readText(join(ext, "manifest.json")) === bytesAfterLocal &&
        b.enabledCalls.length === callsAfterLocal &&
        bSnap.items["ext.enabled.tracked"]?.value === false &&
        statusOf(bSnap, "extfile.extension.tracked")?.compareBlocked === true,
      `sameBytes=${readText(join(ext, "manifest.json")) === bytesAfterLocal} calls=${b.enabledCalls.length} enabled=${bSnap.items["ext.enabled.tracked"]?.value}`,
    );
  }

  // ---- 12. empty-file manifest still refuses extra files -------------------
  {
    const net = makeNet();
    const b = net.add("mch_EMPTY", {
      peers: scopedAct([{ id: "mch_EVIL3" }]),
      reviewedPeers: [{ id: "mch_EVIL3" }],
    });
    const tarDir = join(SCRATCH, "empty-tar");
    mkdirSync(tarDir, { recursive: true });
    const payload = join(tarDir, "payload.txt");
    writeFileSync(payload, "unlisted\n");
    const tarPath = join(tarDir, "empty.tar");
    await writeTarFile(tarPath, [{ abs: payload, name: "payload.txt" }]);
    const bytes = readFileSync(tarPath);
    const emptyDir = join(tarDir, "evil");
    mkdirSync(emptyDir, { recursive: true });
    const dirTar = join(tarDir, "dir.tar");
    await writeTarFile(dirTar, [{ abs: emptyDir, name: "evil" }]);
    const dirBytes = readFileSync(dirTar);
    b.peerFetch = async (_p, method, path) => {
      if (method !== "GET" || !path.includes("/peer/file")) return null;
      if (path.includes(encodeURIComponent(skillId("emptydir")))) {
        return new Response(dirBytes, { status: 200, headers: { "content-type": "application/x-tar" } });
      }
      return new Response(bytes, { status: 200, headers: { "content-type": "application/x-tar" } });
    };
    const emptyValue = (name: string) => ({
      format: 1,
      kind: "skill",
      name,
      hash: sha256(JSON.stringify({ format: 1, kind: "skill", name, files: [] })),
      size: 0,
      files: [],
      skipped: [],
    });
    await peerPost(b, "mch_EVIL3", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [
        wireItem(skillId("empty"), emptyValue("empty"), Date.now() + 7000, "mch_EVIL3"),
        wireItem(skillId("emptydir"), emptyValue("emptydir"), Date.now() + 7001, "mch_EVIL3"),
      ],
    });
    await sleep(500);
    const snap = await snapshot(b);
    check(
      "empty-file manifest: archives with unlisted files or an unlisted empty directory are refused",
      !existsSync(join(b.configDir, "skills", "empty")) &&
        !existsSync(join(b.configDir, "skills", "emptydir")) &&
        !!statusOf(snap, skillId("empty"))?.error &&
        !!statusOf(snap, skillId("emptydir"))?.error,
      `fileErr=${statusOf(snap, skillId("empty"))?.error} dirErr=${statusOf(snap, skillId("emptydir"))?.error}`,
    );
    b.peerFetch = undefined;
  }

  // ---- 13. no pairing: nothing scanned, no state file written --------------
  {
    const net = makeNet();
    const a = net.add("mch_ALONE");
    writeUnitFile(join(a.configDir, "skills", "local"), "SKILL.md", "alone\n");
    const res = await scan(a);
    const snap = await snapshot(a);
    const stateDir = SCRATCH;
    const meta = existsSync(join(stateDir, "mch_ALONE.files.json"));
    // A live unencrypted link never counts, even with a stale encrypted record.
    const stale = net.add("mch_STALE", {
      peers: [{ id: "mch_PEER", online: true, encrypted: false }],
      reviewedPeers: [{ id: "mch_PEER", encrypted: true }],
    });
    writeUnitFile(join(stale.configDir, "skills", "local"), "SKILL.md", "alone\n");
    const staleScan = await scan(stale);
    // An offline peer whose last link was encrypted still counts.
    const offline = net.add("mch_OFFLINE", {
      peers: [{ id: "mch_PEER", online: false, encrypted: false }],
      reviewedPeers: [{ id: "mch_PEER", encrypted: true }],
    });
    writeUnitFile(join(offline.configDir, "skills", "local"), "SKILL.md", "alone\n");
    const offlineScan = await scan(offline);
    check(
      "no paired encrypted machine: no scan result, no timer, no files state written; stale record does not count",
      res?.entries && Object.keys(res.entries).length === 0 &&
        !Object.keys(snap.items).some((k) => k.startsWith("extfile.")) && !meta &&
        Object.keys(staleScan?.entries ?? {}).length === 0 && !existsSync(join(stateDir, "mch_STALE.files.json")) &&
        Object.keys(offlineScan?.entries ?? {}).length === 1,
      `entries=${Object.keys(res?.entries ?? {}).length} meta=${meta} stale=${Object.keys(staleScan?.entries ?? {}).length} offline=${Object.keys(offlineScan?.entries ?? {}).length}`,
    );
  }

  // ---- 14. file content only after the first choice on both sides ----------
  {
    // A (holder) reviews first; B has not chosen yet -> B gets no bytes.
    const net = makeNet();
    const a = net.add("mch_F1A", { peers: scopedAct([{ id: "mch_F1B" }]) });
    const b = net.add("mch_F1B", { peers: scopedAct([{ id: "mch_F1A" }]) });
    writeUnitFile(join(a.configDir, "skills", "demo"), "SKILL.md", "file bytes\n");
    await scan(a);
    await syncFrom(a, "mch_F1B");
    await pollUntil(async () => !!(await snapshot(b)).peers?.[0]?.pendingReview);
    const item = (await snapshot(a)).items[skillId("demo")];
    const fetchAs = async (node: Node, peerId: string, reviewed: boolean) => {
      const p =
        `/api/webui/shared-settings/peer/file?id=${encodeURIComponent(skillId("demo"))}` +
        `&hash=${encodeURIComponent(item.value.hash)}${reviewed ? "&reviewed=1" : ""}`;
      const res = await node.manager.handleRequest(
        new Request("http://localhost" + p),
        new URL("http://localhost" + p),
        { trusted: true, peer: { id: peerId, encrypted: true } },
      );
      return res?.status ?? 0;
    };
    const neither = await fetchAs(a, "mch_F1B", false);
    await localJson(a, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_F1B",
      defaultChoice: "newest",
      decisions: [],
    });
    const onlyServingReviewed = await fetchAs(a, "mch_F1B", false);
    check(
      "file bytes: serving side reviewed but requester not -> refused",
      neither === 403 && onlyServingReviewed === 403,
      `neither=${neither} servingReviewed=${onlyServingReviewed}`,
    );
    // B makes its first choice; its first fetch states reviewed=1 and works
    // before B's updated snapshot reaches A.
    await localJson(b, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_F1A",
      defaultChoice: "remote",
      decisions: [],
    });
    const gotAfterOwnChoice = await pollUntil(async () => {
      const p = join(b.configDir, "skills", "demo", "SKILL.md");
      return existsSync(p) && readText(p) === "file bytes\n";
    });
    const statedOnly = await fetchAs(a, "mch_F1B", true);
    check(
      "file bytes: requester's first fetch after its choice succeeds through the stated reviewed flag",
      gotAfterOwnChoice && statedOnly === 200,
      `applied=${gotAfterOwnChoice} stated=${statedOnly}`,
    );

    // Reverse: requester B reviews first; A (holder) has not -> refused,
    // quietly retried (no error shown), then applied once A chooses.
    const net2 = makeNet();
    const a2 = net2.add("mch_F2A", { peers: scopedAct([{ id: "mch_F2B" }]) });
    const b2 = net2.add("mch_F2B", { peers: scopedAct([{ id: "mch_F2A" }]) });
    writeUnitFile(join(a2.configDir, "skills", "demo"), "SKILL.md", "reverse bytes\n");
    await scan(a2);
    await syncFrom(a2, "mch_F2B");
    await pollUntil(async () => !!(await snapshot(b2)).peers?.[0]?.pendingReview);
    await localJson(b2, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_F2A",
      defaultChoice: "remote",
      decisions: [],
    });
    await sleep(300);
    const b2Before = await snapshot(b2);
    const refusedQuietly =
      !existsSync(join(b2.configDir, "skills", "demo")) &&
      !statusOf(b2Before, skillId("demo"))?.error &&
      (await fetchAs(a2, "mch_F2B", true)) === 403;
    await localJson(a2, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_F2B",
      defaultChoice: "newest",
      decisions: [],
    });
    const gotAfterBoth = await pollUntil(async () => {
      const p = join(b2.configDir, "skills", "demo", "SKILL.md");
      return existsSync(p) && readText(p) === "reverse bytes\n";
    }, 3000);
    const b2After = await snapshot(b2);
    check(
      "file bytes: requester reviewed first is refused without an error, applied after the holder's choice",
      refusedQuietly && gotAfterBoth && !statusOf(b2After, skillId("demo"))?.error,
      `quiet=${refusedQuietly} applied=${gotAfterBoth} err=${statusOf(b2After, skillId("demo"))?.error}`,
    );
  }

  // ---- 15. a plugin with missing requirements waits, not placed in plugins/ -
  {
    const net = makeNet();
    const a = net.add("mch_P1A", { peers: scopedAct([{ id: "mch_P1B" }]), reviewedPeers: [{ id: "mch_P1B" }] });
    const b = net.add("mch_P1B", { peers: scopedAct([{ id: "mch_P1A" }]), reviewedPeers: [{ id: "mch_P1A" }] });
    const plug = join(a.configDir, "plugins", "needs-prog");
    writeUnitFile(plug, "index.js", "// plugin\n");
    writeUnitFile(plug, "package.json", JSON.stringify({
      name: "needs-prog",
      requirements: { programs: ["definitely-missing-program-xyz"] },
    }));
    await scan(a);
    await syncFrom(a, "mch_P1B");
    const errored = await pollUntil(async () => !!statusOf(await snapshot(b), "extfile.plugin.needs-prog")?.error);
    const bSnap = await snapshot(b);
    const st = statusOf(bSnap, "extfile.plugin.needs-prog");
    check(
      "plugin with a missing program is not placed in plugins/ and says what it needs",
      errored && !existsSync(join(b.configDir, "plugins", "needs-prog")) &&
        st?.error?.startsWith("needs program definitely-missing-program-xyz") &&
        st?.missingRequirements?.length === 1,
      `err=${st?.error} placed=${existsSync(join(b.configDir, "plugins", "needs-prog"))}`,
    );
  }

  // ---- 16. restore of a backup whose manifest has "disabled" ----------------
  {
    const net = makeNet();
    const b = net.add("mch_EXT_R", {
      peers: scopedAct([{ id: "mch_EXT_P" }]),
      reviewedPeers: [{ id: "mch_EXT_P" }],
    });
    const ext = join(b.extDir, "ext");
    writeUnitFile(ext, "index.tsx", "// v1\n");
    writeUnitFile(ext, "manifest.json", '{\n  "id": "ext",\n  "name": "Ext",\n  "disabled": true\n}\n');
    await scan(b);
    const id = "extfile.extension.ext";
    const v1 = (await snapshot(b)).items[id];
    const v2Index = "// v2\n";
    const v2Files = [
      { path: "index.tsx", sha256: sha256(v2Index), size: Buffer.byteLength(v2Index), mode: 0o644 },
      {
        path: "manifest.json",
        sha256: sha256('{\n  "id": "ext",\n  "name": "Ext"\n}\n'),
        size: Buffer.byteLength('{\n  "id": "ext",\n  "name": "Ext"\n}\n'),
        mode: 0o644,
      },
    ];
    const v2Manifest = '{\n  "id": "ext",\n  "name": "Ext"\n}\n';
    v2Files[1]!.sha256 = sha256(v2Manifest);
    v2Files[1]!.size = Buffer.byteLength(v2Manifest);
    const v2 = {
      format: 1,
      kind: "extension",
      name: "ext",
      hash: sha256(JSON.stringify({ format: 1, kind: "extension", name: "ext", files: v2Files })),
      size: v2Files.reduce((n, f) => n + f.size, 0),
      files: v2Files,
      skipped: [],
    };
    const v2TarDir = join(SCRATCH, "ext-restore-tar");
    mkdirSync(v2TarDir, { recursive: true });
    writeFileSync(join(v2TarDir, "index.tsx"), v2Index);
    writeFileSync(join(v2TarDir, "manifest.json"), v2Manifest);
    const v2Tar = join(v2TarDir, "v2.tar");
    await writeTarFile(v2Tar, [
      { abs: join(v2TarDir, "index.tsx"), name: "index.tsx" },
      { abs: join(v2TarDir, "manifest.json"), name: "manifest.json" },
    ]);
    const v2Bytes = readFileSync(v2Tar);
    b.peerFetch = async (_p, method, path) => {
      if (method !== "GET" || !path.includes("/peer/file")) return null;
      return new Response(v2Bytes, { status: 200, headers: { "content-type": "application/x-tar" } });
    };
    await peerPost(b, "mch_EXT_P", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wireItem(id, v2, Date.now() + 50, "mch_EXT_P")],
    });
    const appliedV2 = await pollUntil(async () => readText(join(ext, "index.tsx")) === v2Index);
    const snapV2 = await snapshot(b);
    const index = snapV2.items[id]?.backups?.findIndex((bk: any) => bk.value?.hash === v1.value.hash);
    const restoreRes = index >= 0
      ? await localJson(b, "POST", `/api/webui/shared-settings/item/${encodeURIComponent(id)}/restore`, { backupIndex: index })
      : { status: 0 };
    const restored = await pollUntil(async () => readText(join(ext, "index.tsx")) === "// v1\n");
    const after = await snapshot(b);
    check(
      "restore of a backup whose manifest has disabled and non-canonical bytes works",
      appliedV2 && restoreRes.status === 200 && restored && !statusOf(after, id)?.error,
      `applied=${appliedV2} restore=${restoreRes.status} restored=${restored} err=${statusOf(after, id)?.error}`,
    );
  }

  // ---- 17. an update keeps the receiver's own config.json/.env/node_modules -
  {
    const net = makeNet();
    const a = net.add("mch_A", { peers: scopedAct([{ id: "mch_B" }]), reviewedPeers: [{ id: "mch_B" }] });
    const b = net.add("mch_B", { peers: scopedAct([{ id: "mch_A" }]), reviewedPeers: [{ id: "mch_A" }] });
    const aExt = join(a.extDir, "keep");
    writeUnitFile(aExt, "manifest.json", JSON.stringify({ id: "keep", name: "Keep" }));
    writeUnitFile(aExt, "index.tsx", "// v1\n");
    const bExt = join(b.extDir, "keep");
    writeUnitFile(bExt, "manifest.json", JSON.stringify({ id: "keep", name: "Keep" }));
    writeUnitFile(bExt, "index.tsx", "// v1\n");
    writeUnitFile(bExt, "config.json", '{"apiKey":"mine"}\n');
    writeUnitFile(bExt, ".env", "SECRET=1\n");
    writeUnitFile(bExt, "node_modules/pkg/index.js", "module.exports = 1;\n");
    await scan(a);
    await scan(b);
    await syncFrom(a, "mch_B");
    await sleep(250);
    writeUnitFile(aExt, "index.tsx", "// v2\n");
    await scan(a);
    await syncFrom(a, "mch_B");
    const updated = await pollUntil(async () => existsSync(join(bExt, "index.tsx")) && readText(join(bExt, "index.tsx")) === "// v2\n");
    check(
      "an update keeps the receiver's own config.json, .env and node_modules, and leaves no temp beside it",
      updated && readText(join(bExt, "config.json")) === '{"apiKey":"mine"}\n' &&
        readText(join(bExt, ".env")) === "SECRET=1\n" &&
        readText(join(bExt, "node_modules/pkg/index.js")) === "module.exports = 1;\n" &&
        !existsSync(join(b.extDir, ".webui-shared-swap")) &&
        !readdirSync(b.extDir).some((n) => n.startsWith(".webui-shared")),
      `updated=${updated} files=${readdirSync(bExt).sort().join(",")}`,
    );
  }

  // ---- 18. bun install (node_modules appearing) never starts a republish loop
  {
    const net = makeNet();
    const a = net.add("mch_A", { peers: scopedAct([{ id: "mch_B" }]), reviewedPeers: [{ id: "mch_B" }] });
    const b = net.add("mch_B", { peers: scopedAct([{ id: "mch_A" }]), reviewedPeers: [{ id: "mch_A" }] });
    const id = skillId("deps");
    const aSkill = join(a.configDir, "skills", "deps");
    writeUnitFile(aSkill, "SKILL.md", "deps\n");
    writeUnitFile(aSkill, "package.json", JSON.stringify({ name: "deps", dependencies: { x: "1.0.0" } }));
    await scan(a);
    await syncFrom(a, "mch_B");
    await pollUntil(async () => statusOf(await snapshot(b), id)?.state === "synced");
    const bSkill = join(b.configDir, "skills", "deps");
    const revBefore = (await snapshot(a)).items[id]?.rev;
    writeUnitFile(bSkill, "node_modules/x/index.js", "installed\n");
    await scan(b);
    await syncFrom(b, "mch_A");
    await sleep(200);
    await scan(a);
    const aRev = (await snapshot(a)).items[id]?.rev;
    const bRev = (await snapshot(b)).items[id]?.rev;
    check(
      "node_modules appearing after bun install is not published and does not republish the folder",
      aRev?.n === revBefore?.n && bRev?.n === revBefore?.n && statusOf(await snapshot(b), id)?.state === "synced",
      `before=${JSON.stringify(revBefore)} a=${JSON.stringify(aRev)} b=${JSON.stringify(bRev)}`,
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
