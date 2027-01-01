#!/usr/bin/env bun
/**
 * Shared OpenCode engine settings check (sharing step 4).
 *
 *   bun run scripts/uitest/engine-settings-check.ts
 *
 * Two in-process managers over throwaway opencode.jsonc files: comments and
 * unknown parts stay byte-for-byte, model + agent description sync item by
 * item, local paths/secrets stay local and are never sent, permissions are
 * never applied automatically (take over by click), concurrent disk edits and
 * unreadable files are preserved, unavailable models stay unapplied, plugins
 * patch, and a backup restores the previous value. No live engine/config.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings } from "../../server/sharedSettings/sync";
import { emptySharedState, saveSharedState } from "../../server/sharedSettings/store";
import { isSharedItemId, parseEngineItemId } from "../../server/sharedSettings/contract";

const SCRATCH = mkdtempSync(join(tmpdir(), "webui-engine-settings-check-"));
let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(40);
  }
  return false;
}
const read = (p: string): string => readFileSync(p, "utf8");

function makeNet() {
  const nodes = new Map<string, any>();
  function add(
    id: string,
    opts: {
      name: string;
      peers: string[];
      configDir: string;
      available?: (ref: { providerID: string; modelID: string }) => boolean | Promise<boolean>;
      onChangeFile?: (file: string) => void;
    },
  ) {
    const file = join(SCRATCH, `${id}.state.json`);
    const state = emptySharedState();
    for (const pid of opts.peers) {
      state.peers[pid] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    }
    saveSharedState(file, state);
    const node: any = {
      id,
      name: opts.name,
      file,
      configDir: opts.configDir,
      configFile: join(opts.configDir, "opencode.jsonc"),
      availableCalls: [] as Array<{ providerID: string; modelID: string }>,
      manager: null,
    };
    node.manager = createSharedSettings({
      stateFile: file,
      selfId: () => id,
      selfName: () => node.name,
      listDirectPeers: () => opts.peers.map((pid) => ({ id: pid, name: nodes.get(pid)?.name ?? pid, online: true, encrypted: true })),
      getPeerLinkInfo: (peerId: string) => {
        const t = nodes.get(peerId);
        return t
          ? { known: true, online: true, encrypted: true, name: t.name }
          : { known: false, online: false, encrypted: false, name: "" };
      },
      peerRequest: async (peerId: string, method: string, path: string, body?: string) => {
        const target = nodes.get(peerId);
        if (!target) return Response.json({ error: "unknown machine" }, { status: 404 });
        const req = new Request("http://localhost" + path, {
          method,
          headers: body !== undefined ? { "content-type": "application/json" } : undefined,
          body,
        });
        return (
          (await target.manager.handleRequest(req, new URL("http://localhost" + path), {
            trusted: true,
            peer: { id, encrypted: true },
          })) ?? Response.json({ error: "not found" }, { status: 404 })
        );
      },
      emitEvent: () => undefined,
      engineConfig: {
        configDir: opts.configDir,
        scanIntervalMs: 0,
        autoStart: false,
        isModelAvailable: async (ref: { providerID: string; modelID: string }) => {
          node.availableCalls.push(ref);
          if (opts.available) return opts.available(ref);
          return !ref.modelID.includes("missing");
        },
      },
    });
    nodes.set(id, node);
    return node;
  }
  return { add };
}

async function localJson(node: any, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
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
const snapshot = async (node: any) => (await localJson(node, "GET", "/api/webui/shared-settings")).body;
const scan = async (node: any) => (await localJson(node, "POST", "/api/webui/shared-settings/engine/scan", {})).body?.engine;
const syncFrom = async (node: any, peerId: string) => {
  await localJson(node, "POST", "/api/webui/shared-settings/sync", { peerId });
};
const putItem = (node: any, id: string, value: unknown, extra?: Record<string, unknown>) =>
  localJson(node, "PUT", `/api/webui/shared-settings/item/${encodeURIComponent(id)}`, { value, ...extra });
const entry = (snap: any, id: string) => snap?.engine?.entries?.[id];

const A_CONFIG = `{
  // top comment stays
  "$schema": "https://opencode.ai/config.json",
  "model": "acme/big",
  "instructions": ["./LOCAL-INSTRUCTIONS.md"],
  "unknownTop": { "keep": [1, 2, 3], "nested": "byte-for-byte" },
  /* block comment stays */
  "agents": {
    "helper": {
      // agent comment
      "description": "helper v1",
      "system": "You help.",
      "steps": 4,
      "permissions": { "bash": "ask" }
    }
  },
  "mcp": {
    "servers": {
      "remote-pub": { "type": "remote", "url": "https://mcp.example.com/mcp" },
      "remote-local": {
        "type": "remote",
        "url": "http://127.0.0.1:9999/mcp",
        "headers": { "Authorization": "Bearer sk-secret-abcdefghijklmnop" }
      },
      "remote-key": {
        "type": "remote",
        "url": "https://mcp.example.com/keyed",
        "headers": { "Authorization": "Bearer sk-header-secret-1234567890" }
      },
      "local-srv": {
        "type": "local",
        "command": ["node", "/home/me/private/server.js"],
        "environment": { "TOKEN": "sk-env-secret-1234567890" },
        "enabled": true
      }
    }
  },
  "plugins": [
    // plugin list comment
    "plain-plugin",
    { "package": "@scope/tool", "options": { "level": 2, "apiKey": "sk-plugin-secret-1234567890" } }
  ],
  "permissions": { "edit": "ask" }
}
`;
const B_CONFIG = `{
  // B comment stays
  "model": "acme/big",
  "agents": {
    "helper": {
      "description": "helper B",
      "permissions": { "bash": "allow" }
    }
  },
  "permissions": { "edit": "allow" }
}
`;

async function main(): Promise<void> {
  // ---- 1. contract ids -----------------------------------------------------
  check(
    "contract: engine ids parse, scoped plugins encode, instructions are not items",
    parseEngineItemId("engine.model")?.kind === "model" &&
      parseEngineItemId("engine.small_model")?.kind === "small_model" &&
      parseEngineItemId("engine.agent.helper")?.name === "helper" &&
      parseEngineItemId("engine.agent.helper.permission")?.kind === "agent-permission" &&
      parseEngineItemId("engine.plugin.:40scope:2Ftool")?.name === "@scope/tool" &&
      parseEngineItemId("engine.instructions") === null &&
      isSharedItemId("engine.model") &&
      isSharedItemId("engine.mcp.remote-pub"),
  );

  const dirA = join(SCRATCH, "A-config");
  const dirB = join(SCRATCH, "B-config");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeFileSync(join(dirA, "opencode.jsonc"), A_CONFIG);
  writeFileSync(join(dirB, "opencode.jsonc"), B_CONFIG);

  const net = makeNet();
  const a = net.add("mch_A", { name: "Laptop", peers: ["mch_B"], configDir: dirA });
  const b = net.add("mch_B", { name: "VPS", peers: ["mch_A"], configDir: dirB });
  await scan(a);

  // ---- 2. discovery, local-only, secrets never stored/sent -----------------
  const snapA = await snapshot(a);
  const stateA = read(a.file);
  const metaA = read(join(SCRATCH, "mch_A.state.engine.json"));
  check(
    "discovery: model, agent (without permissions), MCP and npm plugins become items; instructions never",
    snapA.items["engine.model"]?.value?.config === "acme/big" &&
      snapA.items["engine.agent.helper"]?.value?.kind === "agent" &&
      snapA.items["engine.agent.helper"]?.value?.config?.description === "helper v1" &&
      snapA.items["engine.agent.helper"]?.value?.config?.permissions === undefined &&
      snapA.items["engine.mcp.remote-pub"]?.localOnly === false &&
      snapA.items["engine.plugin.plain-plugin"]?.value?.package === "plain-plugin" &&
      snapA.items["engine.plugin.:40scope:2Ftool"]?.value?.config?.options?.level === 2 &&
      snapA.items["engine.instructions"] === undefined &&
      !Object.keys(snapA.items).some((id) => id.includes("instructions")),
  );
  check(
    "local-only: local MCP command/path/env, private URL/headers/key and plugin key start only-this-machine",
    snapA.items["engine.mcp.local-srv"]?.localOnly === true &&
      snapA.items["engine.mcp.remote-local"]?.localOnly === true &&
      snapA.items["engine.mcp.remote-key"]?.localOnly === true &&
      snapA.items["engine.mcp.remote-key"]?.value?.needsKey === true &&
      snapA.items["engine.mcp.remote-key"]?.value?.config?.url === "https://mcp.example.com/keyed" &&
      snapA.items["engine.mcp.remote-pub"]?.localOnly === false &&
      snapA.items["engine.plugin.:40scope:2Ftool"]?.localOnly === true &&
      entry(snapA, "engine.mcp.local-srv")?.localReasons?.includes("local command") &&
      entry(snapA, "engine.mcp.local-srv")?.localReasons?.includes("environment") &&
      entry(snapA, "engine.plugin.:40scope:2Ftool")?.needsKey === true,
  );
  check(
    "secrets/paths are never in the shared store or its meta or sent to a peer",
    !stateA.includes("sk-secret") &&
      !stateA.includes("sk-env") &&
      !stateA.includes("sk-plugin") &&
      !stateA.includes("127.0.0.1") &&
      !stateA.includes("/home/me") &&
      !stateA.includes("LOCAL-INSTRUCTIONS") &&
      !metaA.includes("sk-secret") &&
      !metaA.includes("/home/me") &&
      snapA.items["engine.mcp.remote-local"]?.value?.config?.headers === undefined &&
      snapA.items["engine.plugin.:40scope:2Ftool"]?.value?.config?.options?.apiKey === undefined,
  );
  await syncFrom(a, "mch_B");
  await sleep(100);
  const stateB = read(b.file);
  const snapB1 = await snapshot(b);
  check(
    "local-only items and secrets are not sent; B has no local MCP/private URL/plugin key",
    !stateB.includes("sk-secret") &&
      !stateB.includes("sk-header") &&
      !stateB.includes("sk-plugin") &&
      !stateB.includes("127.0.0.1") &&
      !stateB.includes("/home/me") &&
      snapB1.items["engine.mcp.local-srv"] === undefined &&
      snapB1.items["engine.mcp.remote-local"] === undefined &&
      snapB1.items["engine.mcp.remote-key"] === undefined &&
      snapB1.items["engine.plugin.:40scope:2Ftool"] === undefined &&
      !read(b.configFile).includes("remote-local") &&
      !read(b.configFile).includes("local-srv"),
  );

  // ---- 3. permissions: shown differs, only applied by click ----------------
  await syncFrom(a, "mch_B");
  const bPermAppliedEarly = await pollUntil(async () => {
    const t = read(b.configFile);
    return t.includes('"edit": "ask"') || t.includes('"bash": "ask"');
  }, 300);
  check(
    "permissions: never applied automatically; shown as differs with manualApply",
    !bPermAppliedEarly &&
      read(b.configFile).includes('"edit": "allow"') &&
      read(b.configFile).includes('"bash": "allow"') &&
      (await snapshot(b)).items["engine.permission"]?.origin === "mch_A" &&
      entry(await snapshot(b), "engine.permission")?.differs === true &&
      entry(await snapshot(b), "engine.permission")?.manualApply === true &&
      entry(await snapshot(b), "engine.agent.helper.permission")?.differs === true,
    `config=${read(b.configFile).replace(/\s+/g, " ").slice(0, 180)} origin=${(await snapshot(b)).items["engine.permission"]?.origin} early=${bPermAppliedEarly} differs=${entry(await snapshot(b), "engine.permission")?.differs} manual=${entry(await snapshot(b), "engine.permission")?.manualApply} agentDiffers=${entry(await snapshot(b), "engine.agent.helper.permission")?.differs}`,
  );
  const takeGlobal = await localJson(b, "POST", "/api/webui/shared-settings/engine/apply", { id: "engine.permission" });
  const takeAgent = await localJson(b, "POST", "/api/webui/shared-settings/engine/apply", { id: "engine.agent.helper.permission" });
  check(
    "permissions: a click takes over the shared rule on this machine, restart needed says so",
    takeGlobal.status === 200 &&
      takeGlobal.body?.ok === true &&
      takeAgent.status === 200 &&
      takeAgent.body?.ok === true &&
      read(b.configFile).includes('"edit": "ask"') &&
      read(b.configFile).includes('"bash": "ask"') &&
      read(b.configFile).includes("// B comment stays") &&
      entry(await snapshot(b), "engine.permission")?.restartNeeded === true,
    `global=${JSON.stringify(takeGlobal.body)} agent=${JSON.stringify(takeAgent.body)}`,
  );

  // ---- 4. model sync, comments/unknown survive, backup + restore -----------
  await scan(b);
  const modelRes = await putItem(a, "engine.model", { kind: "model", config: "acme/big2" });
  const aModelApplied = await pollUntil(async () => read(a.configFile).includes('"model": "acme/big2"'));
  const aTextAfter = read(a.configFile);
  const backupsA = readdirSync(dirA).filter((n) => n.startsWith("opencode.jsonc.bak.shared-"));
  check(
    "model: changed item patches only its value; comments, order and unknown parts stay byte-for-byte; backup written",
    modelRes.status === 200 &&
      aModelApplied &&
      aTextAfter.includes("// top comment stays") &&
      aTextAfter.includes("/* block comment stays */") &&
      aTextAfter.includes("// agent comment") &&
      aTextAfter.includes("// plugin list comment") &&
      aTextAfter.includes('"unknownTop": { "keep": [1, 2, 3], "nested": "byte-for-byte" }') &&
      aTextAfter.includes('"instructions": ["./LOCAL-INSTRUCTIONS.md"]') &&
      aTextAfter.indexOf('"$schema"') < aTextAfter.indexOf('"model"') &&
      aTextAfter.indexOf('"model"') < aTextAfter.indexOf('"unknownTop"') &&
      backupsA.length >= 1 &&
      read(join(dirA, backupsA[0]!)).includes('"model": "acme/big"') &&
      entry(await snapshot(a), "engine.model")?.restartNeeded === true,
    `applied=${aModelApplied} backups=${backupsA.length}`,
  );
  await syncFrom(a, "mch_B");
  const bModelApplied = await pollUntil(async () => read(b.configFile).includes('"model": "acme/big2"'));
  const bTextAfter = read(b.configFile);
  check(
    "model: peer applies the new value item by item, preserving its own comments and unknown parts",
    bModelApplied &&
      bTextAfter.includes("// B comment stays") &&
      bTextAfter.includes('"bash": "ask"') &&
      bTextAfter.includes('"edit": "ask"'),
    `B=${bTextAfter.replace(/\s+/g, " ").slice(0, 180)}`,
  );

  // agent description syncs alone (permissions and local extra fields stay)
  await putItem(a, "engine.agent.helper", {
    kind: "agent",
    name: "helper",
    config: { description: "helper v2", system: "You help.", steps: 4 },
  });
  await pollUntil(async () => read(a.configFile).includes('"description": "helper v2"'));
  await syncFrom(a, "mch_B");
  const bAgentApplied = await pollUntil(async () => read(b.configFile).includes('"description": "helper v2"'));
  const bAgentText = read(b.configFile);
  check(
    "agent: description syncs item by item; local-only/extra fields and permissions are not clobbered",
    bAgentApplied &&
      bAgentText.includes('"system": "You help."') &&
      bAgentText.includes('"steps": 4') &&
      bAgentText.includes('"bash": "ask"') &&
      !/helpers? v1/.test(bAgentText),
    `B=${bAgentText.replace(/\s+/g, " ").slice(0, 220)}`,
  );

  // restore shared backup -> previous model comes back in config
  const snapA2 = await snapshot(a);
  const restoreIdx = snapA2.items["engine.model"]?.backups?.findIndex((bk: any) => bk.value?.config === "acme/big") ?? -1;
  const restoreRes = await localJson(a, "POST", `/api/webui/shared-settings/item/${encodeURIComponent("engine.model")}/restore`, {
    backupIndex: restoreIdx,
  });
  const restored = await pollUntil(async () => read(a.configFile).includes('"model": "acme/big"'));
  check(
    "backup: restoring the item backup puts the previous model back in the file",
    restoreIdx >= 0 && restoreRes.status === 200 && restored,
    `idx=${restoreIdx} status=${restoreRes.status}`,
  );
  // put A and B back on big2 for later unavailable test
  await putItem(a, "engine.model", { kind: "model", config: "acme/big2" });
  await pollUntil(async () => read(a.configFile).includes('"model": "acme/big2"'));
  await syncFrom(a, "mch_B");
  await pollUntil(async () => read(b.configFile).includes('"model": "acme/big2"'));

  // ---- 5. model not available here ----------------------------------------
  await putItem(a, "engine.model", { kind: "model", config: "acme/missing-model" });
  await pollUntil(async () => read(a.configFile).includes("acme/missing-model"));
  await syncFrom(a, "mch_B");
  const unavailable = await pollUntil(async () => entry(await snapshot(b), "engine.model")?.notAvailableModel === "acme/missing-model");
  const snapBUnavail = await snapshot(b);
  check(
    "unavailable model: value kept and marked not available here, target engine setting stays",
    unavailable &&
      snapBUnavail.items["engine.model"]?.value?.config === "acme/missing-model" &&
      read(b.configFile).includes('"model": "acme/big2"') &&
      !read(b.configFile).includes("missing-model") &&
      entry(snapBUnavail, "engine.model")?.notAvailableModel === "acme/missing-model",
    `unavail=${JSON.stringify(entry(snapBUnavail, "engine.model"))} model=${read(b.configFile).match(/"model": "[^"]+"/)?.[0]}`,
  );

  // ---- 6. plugin patch, unknown parts and comments survive ----------------
  await scan(a);
  const pluginsRes = await putItem(a, "engine.plugin.plain-plugin", {
    kind: "plugin",
    package: "plain-plugin",
    config: { package: "plain-plugin", options: { foo: "bar" } },
  });
  const pluginApplied = await pollUntil(async () => read(a.configFile).includes('"foo": "bar"'));
  const aTextPlugin = read(a.configFile);
  check(
    "plugins: patching one npm plugin keeps the other plugin, comments and unknown array entries",
    pluginsRes.status === 200 &&
      pluginApplied &&
      aTextPlugin.includes("// plugin list comment") &&
      aTextPlugin.includes('"foo": "bar"') &&
      aTextPlugin.includes('"package": "@scope/tool"') &&
      aTextPlugin.includes('"level": 2') &&
      aTextPlugin.includes('"unknownTop"'),
    `pluginsRes=${pluginsRes.status} applied=${pluginApplied}`,
  );

  // ---- 7. concurrent disk edit is re-read, never overwritten --------------
  let injected = false;
  const dirC = join(SCRATCH, "C-config");
  mkdirSync(dirC, { recursive: true });
  writeFileSync(join(dirC, "opencode.jsonc"), '{\n  // before\n  "model": "acme/big"\n}\n');
  const c = net.add("mch_C", {
    name: "Big",
    peers: ["mch_A"],
    configDir: dirC,
    available: () => {
      if (!injected) {
        injected = true;
        const f = join(dirC, "opencode.jsonc");
        writeFileSync(f, read(f).replace('  "model": "acme/big"', '  // concurrent edit marker\n  "unknownAfterEdit": true,\n  "model": "acme/big"'));
      }
      return true;
    },
  });
  await scan(c);
  await putItem(c, "engine.agent.solo", { kind: "agent", name: "solo", config: { description: "solo agent", mode: "subagent" } });
  // solve the model gate too: agent has no model => isModelAvailable not called; use a model item instead
  await putItem(c, "engine.model", { kind: "model", config: "acme/concurrent" });
  const cApplied = await pollUntil(async () => read(c.configFile).includes('"model": "acme/concurrent"'));
  const cText = read(c.configFile);
  check(
    "concurrent edit on disk: the file is re-read and the other change is never overwritten",
    cApplied &&
      injected &&
      cText.includes("// concurrent edit marker") &&
      cText.includes('"unknownAfterEdit": true') &&
      cText.includes("// before") &&
      cText.includes('"description": "solo agent"'),
    `C=${cText.replace(/\s+/g, " ").slice(0, 200)}`,
  );

  // ---- 8. unreadable config does nothing and says so -----------------------
  const dirD = join(SCRATCH, "D-config");
  mkdirSync(dirD, { recursive: true });
  const broken = '{ "model": "acme/big", // broken\n';
  writeFileSync(join(dirD, "opencode.jsonc"), broken);
  const d = net.add("mch_D", { name: "Broken", peers: ["mch_A"], configDir: dirD });
  const dScan = await scan(d);
  check(
    "unreadable config: scan does nothing to the file and reports the error",
    typeof dScan?.error === "string" &&
      dScan.error.includes("unreadable") &&
      read(join(dirD, "opencode.jsonc")) === broken &&
      !readdirSync(dirD).some((n) => n.includes(".bak.shared-")),
    `error=${dScan?.error}`,
  );
  await localJson(d, "PUT", `/api/webui/shared-settings/item/${encodeURIComponent("engine.model")}`, {
    value: { kind: "model", config: "acme/new" },
  });
  await sleep(150);
  check(
    "unreadable config: an item change does not write the file and reports doing nothing",
    read(join(dirD, "opencode.jsonc")) === broken &&
      (entry(await snapshot(d), "engine.model")?.error?.includes("unreadable") ||
        entry(await snapshot(d), "engine.model")?.error?.includes("doing nothing") ||
        read(join(SCRATCH, "mch_D.state.engine.json")).includes("unreadable")),
    `itemError=${entry(await snapshot(d), "engine.model")?.error}`,
  );

  // ---- 9. local-only turned shared strips secrets, says needs key ----------
  const unlock = await localJson(a, "PUT", `/api/webui/shared-settings/item/${encodeURIComponent("engine.mcp.remote-key")}/local-only`, {
    localOnly: false,
  });
  await syncFrom(a, "mch_B");
  const gotRemote = await pollUntil(async () => !!(await snapshot(b)).items["engine.mcp.remote-key"]);
  const snapBRemote = await snapshot(b);
  const stateB2 = read(b.file);
  check(
    "sharing a stripped item never sends its secret; the target says it needs its own key",
    unlock.status === 200 &&
      gotRemote &&
      !stateB2.includes("sk-secret") &&
      !stateB2.includes("sk-header") &&
      snapBRemote.items["engine.mcp.remote-key"]?.value?.config?.headers === undefined &&
      snapBRemote.items["engine.mcp.remote-key"]?.value?.config?.url === "https://mcp.example.com/keyed" &&
      entry(snapBRemote, "engine.mcp.remote-key")?.needsKey === true &&
      !stateB2.includes("Bearer"),
    `item=${JSON.stringify(snapBRemote.items["engine.mcp.remote-key"]?.value)} status=${JSON.stringify(entry(snapBRemote, "engine.mcp.remote-key"))}`,
  );

  // ---- 10. no paired encrypted machine: nothing scanned or written --------
  const dirU = join(SCRATCH, "U-config");
  mkdirSync(dirU, { recursive: true });
  const uText = '{\n  "model": "acme/unpaired"\n}\n';
  writeFileSync(join(dirU, "opencode.jsonc"), uText);
  const u = net.add("mch_U", { name: "Solo", peers: [], configDir: dirU });
  const uScan = await scan(u);
  const uApply = await localJson(u, "POST", "/api/webui/shared-settings/engine/apply", { id: "engine.model" });
  const uSnap = await snapshot(u);
  check(
    "unpaired: nothing is scanned or written without a paired encrypted machine",
    Object.keys(uScan?.entries ?? {}).length === 0 &&
      Object.keys(uSnap.items).length === 0 &&
      !Object.keys(uSnap.engine?.entries ?? {}).some((id) => id.startsWith("engine.")) &&
      read(join(dirU, "opencode.jsonc")) === uText &&
      !readdirSync(dirU).some((n) => n.includes(".bak.shared-")) &&
      uApply.status === 200 &&
      uApply.body?.ok === false,
    `entries=${Object.keys(uScan?.entries ?? {}).length} apply=${JSON.stringify(uApply.body)}`,
  );

  // ---- 11. absence never deduces a deletion; unchanged value writes nothing -
  const dirG = join(SCRATCH, "G-config");
  const dirH = join(SCRATCH, "H-config");
  mkdirSync(dirG, { recursive: true });
  mkdirSync(dirH, { recursive: true });
  writeFileSync(join(dirG, "opencode.jsonc"), '{\n  "model": "acme/keep"\n}\n');
  writeFileSync(join(dirH, "opencode.jsonc"), '{\n  "model": "acme/keep"\n}\n');
  const g = net.add("mch_G", { name: "G", peers: ["mch_H"], configDir: dirG });
  const h = net.add("mch_H", { name: "H", peers: ["mch_G"], configDir: dirH });
  await scan(g);
  await syncFrom(g, "mch_H");
  await pollUntil(async () => !!((await snapshot(h)).items["engine.model"]));
  const gWithout = '{\n  // model removed locally\n}\n';
  writeFileSync(join(dirG, "opencode.jsonc"), gWithout);
  await scan(g);
  await syncFrom(g, "mch_H");
  const gSnap = await snapshot(g);
  const hSnap = await snapshot(h);
  check(
    "absence: removing the model locally never deduces a shared deletion or tombstone",
    gSnap.items["engine.model"] !== undefined &&
      gSnap.items["engine.model"]?.deleted !== true &&
      hSnap.items["engine.model"] !== undefined &&
      hSnap.items["engine.model"]?.deleted !== true &&
      read(join(dirG, "opencode.jsonc")) === gWithout,
    `G=${JSON.stringify(gSnap.items["engine.model"]?.value)} Gtext=${JSON.stringify(read(join(dirG, "opencode.jsonc")))}`,
  );
  // same-value apply writes nothing (no backup, no mtime change)
  await putItem(g, "engine.plugin.same", { kind: "plugin", package: "same", config: { package: "same" } });
  await pollUntil(async () => read(join(dirG, "opencode.jsonc")).includes('"same"'));
  const gTextBefore = read(join(dirG, "opencode.jsonc"));
  const backupsBefore = readdirSync(dirG).filter((n) => n.includes(".bak.shared-")).length;
  await localJson(g, "POST", "/api/webui/shared-settings/engine/apply", { id: "engine.plugin.same" });
  const sameRes = await localJson(g, "POST", "/api/webui/shared-settings/engine/apply", { id: "engine.plugin.same" });
  check(
    "write only when the value really changes: re-applying the same value writes nothing",
    sameRes.status === 200 &&
      sameRes.body?.ok === true &&
      read(join(dirG, "opencode.jsonc")) === gTextBefore &&
      readdirSync(dirG).filter((n) => n.includes(".bak.shared-")).length === backupsBefore,
    `backups=${backupsBefore}->${readdirSync(dirG).filter((n) => n.includes(".bak.shared-")).length}`,
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  rmSync(SCRATCH, { recursive: true, force: true });
  if (failed > 0) process.exit(1);
}

await main();
