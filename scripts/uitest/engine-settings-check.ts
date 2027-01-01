#!/usr/bin/env bun
/**
 * Shared OpenCode engine settings check (step 4 round 2).
 *
 *   bun run scripts/uitest/engine-settings-check.ts
 *
 * In-process managers over throwaway opencode.jsonc files plus one isolated
 * v2.7 engine read and one copy-of-real-config scan (0 writes, names only).
 * Covers: scan never writes, clean automatic model/small-model/remote MCP vs
 * offered agents/plugins/permissions, strict receiver checks, old/new forms,
 * jsonc-parser only-intended-change/CRLF/duplicate keys, config-write guard.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings } from "../../server/sharedSettings/sync";
import { emptySharedState, saveSharedState } from "../../server/sharedSettings/store";
import { encodeEnginePluginName, engineItemId, engineItemSummary, isSharedItemId, parseEngineItemId } from "../../server/sharedSettings/contract";
import { parseConfig, writeAtomicChecked } from "../../server/sharedSettings/engineJsonc";

const SCRATCH = mkdtempSync(join(tmpdir(), "webui-engine-settings-check-"));
let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) { passed++; console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`); }
  else { failed++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(40);
  }
  return false;
}
const read = (p: string): string => readFileSync(p, "utf8");

interface PeerOpt { id: string; reviewed?: boolean }
function makeNet() {
  const nodes = new Map<string, any>();
  function add(id: string, opts: {
    name: string;
    peers: Array<string | PeerOpt>;
    configDir: string;
    preload?: Array<{ id: string; value: unknown; origin?: string; rev?: number }>;
    available?: (ref: { providerID: string; modelID: string }) => unknown | Promise<unknown>;
    configFile?: string;
  }) {
    const file = join(SCRATCH, `${id}.state.json`);
    const peers = opts.peers.map((p) => (typeof p === "string" ? { id: p, reviewed: true } : { id: p.id, reviewed: p.reviewed !== false }));
    const state = emptySharedState();
    state.clock = 10;
    for (const p of peers) state.peers[p.id] = { reviewed: p.reviewed, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    for (const seed of opts.preload ?? []) {
      state.items[seed.id] = {
        v: 1, rev: { n: seed.rev ?? 5, by: seed.origin ?? id }, origin: seed.origin ?? id, updatedAt: Date.now(),
        deleted: false, value: seed.value, localOnly: false, backups: [], known: {},
      };
    }
    saveSharedState(file, state);
    const node: any = {
      id, name: opts.name, file, configDir: opts.configDir,
      configFile: opts.configFile ?? join(opts.configDir, "opencode.jsonc"),
      availableCalls: [] as Array<{ providerID: string; modelID: string }>, manager: null,
    };
    node.manager = createSharedSettings({
      stateFile: file,
      selfId: () => id,
      selfName: () => node.name,
      listDirectPeers: () => peers.map((p) => ({ id: p.id, name: nodes.get(p.id)?.name ?? p.id, online: true, encrypted: true })),
      getPeerLinkInfo: (peerId: string) => {
        const t = nodes.get(peerId);
        return t ? { known: true, online: true, encrypted: true, name: t.name } : { known: false, online: false, encrypted: false, name: "" };
      },
      peerRequest: async (peerId: string, method: string, path: string, body?: string) => {
        const target = nodes.get(peerId);
        if (!target) return Response.json({ error: "unknown machine" }, { status: 404 });
        const req = new Request("http://localhost" + path, {
          method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body,
        });
        return (await target.manager.handleRequest(req, new URL("http://localhost" + path), {
          trusted: true, peer: { id, encrypted: true },
        })) ?? Response.json({ error: "not found" }, { status: 404 });
      },
      emitEvent: () => undefined,
      fileConfig: { configDir: opts.configDir, extensionDir: join(opts.configDir, "webui-extensions"), autoStart: false, quietMs: 0 },
      engineConfig: {
        configDir: opts.configDir, scanIntervalMs: 0, autoStart: false,
        isModelAvailable: async (ref: { providerID: string; modelID: string }) => {
          node.availableCalls.push(ref);
          if (opts.available) return (await opts.available(ref)) as any;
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
    method, headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await node.manager.handleRequest(req, new URL("http://localhost" + path), { trusted: false });
  const text = res ? await res.text() : "";
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res?.status ?? 0, body: parsed, text };
}
const snapshot = async (node: any) => (await localJson(node, "GET", "/api/webui/shared-settings")).body;
const scan = async (node: any) => (await localJson(node, "POST", "/api/webui/shared-settings/engine/scan", {})).body?.engine;
const syncFrom = async (node: any, peerId: string) => { await localJson(node, "POST", "/api/webui/shared-settings/sync", { peerId }); };
const putItem = (node: any, id: string, value: unknown, extra?: Record<string, unknown>) =>
  localJson(node, "PUT", `/api/webui/shared-settings/item/${encodeURIComponent(id)}`, { value, ...extra });
const apply = async (node: any, id: string) => localJson(node, "POST", "/api/webui/shared-settings/engine/apply", { id });
const entry = (snap: any, id: string) => snap?.engine?.entries?.[id];
const backups = (dir: string) => readdirSync(dir).filter((n) => n.includes(".bak.shared-"));
function mkDir(name: string): string { const d = join(SCRATCH, name); mkdirSync(d, { recursive: true }); return d; }

const A_CONFIG = `{
  // top comment stays
  "$schema": "https://opencode.ai/config.json",
  "model": "very-long-provider/model-20260101",
  "small_model": "acme/legacy-small",
  "instructions": ["./LOCAL-INSTRUCTIONS.md"],
  "unknownTop": { "keep": [1, 2, 3], "nested": "byte-for-byte" },
  /* block comment stays */
  "agents": {
    "title": { "model": "acme/small-wins" },
    "helper": {
      // agent comment stays
      "description": "helper v1",
      "system": "You help.",
      "steps": 4,
      "permissions": [{ "action": "bash", "resource": "*", "effect": "allow" }],
      "tools": { "write": false }
    },
    "localagent": {
      "description": "old style",
      "permission": { "edit": "ask" }
    },
    "plan": { "description": "override built-in" }
  },
  "mcp": {
    "servers": {
      "remote-pub": { "type": "remote", "url": "https://mcp.example.com/mcp" },
      "collision": { "type": "remote", "url": "https://servers-wins.example.com/mcp" },
      "remote-local": { "type": "remote", "url": "http://127.0.0.1:9999/mcp", "headers": { "Authorization": "Bearer sk-secret-abcdefghijklmnop" } },
      "remote-query": { "type": "remote", "url": "https://mcp.example.com/q?token=abc" },
      "remote-userinfo": { "type": "remote", "url": "https://user:pass@mcp.example.com/mcp" },
      "remote-file": { "type": "remote", "url": "{file:~/.secret/mcp-url}" },
      "local-srv": { "type": "local", "command": ["node", "/home/me/private/server.js"], "environment": { "TOKEN": "sk-env-secret-1234567890" } }
    },
    "legacy-remote": { "type": "remote", "url": "https://legacy.example.com/mcp" },
    "collision": { "type": "remote", "url": "https://direct-loses.example.com/mcp" }
  },
  "plugin": ["legacy-plugin", "/home/me/private/plugin.js"],
  "plugins": [
    // plugin list comment
    "plain-plugin",
    { "package": "@scope/tool", "options": { "level": 2, "apiKey": "sk-plugin-secret-1234567890" } }
  ],
  "permission": { "bash": "allow", "edit": { "*": "ask" } },
  "tools": { "write": false },
  "permissions": [{ "action": "read", "resource": "*", "effect": "allow" }]
}
`;
const B_CONFIG = `{
  // B comment stays
  "model": "acme/old"
}
`;

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = s.port as number;
  s.stop(true);
  return port;
}
async function isolatedEngineCheck(node: any): Promise<{ ok: boolean; detail: string }> {
  const root = mkDir("engine-27-root");
  const cfgDir = join(root, "config");
  mkdirSync(join(cfgDir, "opencode"), { recursive: true });
  const cfgPath = join(cfgDir, "opencode", "opencode.jsonc");
  writeFileSync(cfgPath, read(node.configFile));
  const port = freePort();
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: root, XDG_CONFIG_HOME: cfgDir, XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
  };
  for (const k of Object.keys(env)) if (k.startsWith("WEBUI_") || k.startsWith("OPENCODE_")) delete env[k];
  const proc = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--service"], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  proc.stdout.on("data", (d) => { out += String(d); });
  proc.stderr.on("data", (d) => { err += String(d); });
  try {
    const serviceFile = join(root, "state", "opencode", "service.json");
    const ready = await pollUntil(() => existsSync(serviceFile) && !!read(serviceFile).trim(), 12000);
    if (!ready) return { ok: false, detail: `engine did not write service.json; out=${out.slice(0, 120)} err=${err.slice(0, 120)}` };
    const info = JSON.parse(read(serviceFile)) as { url?: string; password?: string };
    const auth = "Basic " + Buffer.from(`opencode:${info.password ?? ""}`).toString("base64");
    const url = `${(info.url ?? "").replace(/\/+$/, "")}/api/config`;
    let status = 0, body = "";
    const up = await pollUntil(async () => {
      const r = await fetch(url, { headers: { authorization: auth } });
      const t = await r.text();
      status = r.status; body = t;
      return r.status === 200;
    }, 10000);
    if (!up && status === 0) return { ok: false, detail: `engine did not answer /api/config; logs=${`${out}\n${err}`.slice(0, 160)}` };
    const logs = `${out}\n${err}`;
    const warning = /(?:warn|warning|invalid|diagnostic|skipped malformed)/i.test(logs);
    const ok = status === 200 && !warning &&
      body.includes('"providerID":"acme","model":"big"') &&
      body.includes('"providerID":"acme","model":"small"') &&
      body.includes('"permissions":[{"action":"edit","resource":"*","effect":"ask"}]') &&
      body.includes('"pub":{"type":"remote"');
    return { ok, detail: `status=${status} warning=${warning} logs=${logs.replace(/\s+/g, " ").slice(0, 160)} body=${body.replace(/\s+/g, " ").slice(0, 200)}` };
  } finally {
    try { proc.kill("SIGTERM"); } catch { /* gone */ }
    await sleep(150);
    try { proc.kill("SIGKILL"); } catch { /* gone */ }
  }
}

async function main(): Promise<void> {
  // ---- 1. contract + summaries --------------------------------------------
  const longId = "engine.plugin." + encodeEnginePluginName("@scope/tool");
  check(
    "contract: engine ids parse, scoped/path plugin names encode, summaries are plain words",
    parseEngineItemId("engine.model")?.kind === "model" &&
      parseEngineItemId("engine.small_model")?.kind === "small_model" &&
      parseEngineItemId("engine.agent.helper")?.name === "helper" &&
      parseEngineItemId("engine.agent-permission.helper")?.kind === "agent-permission" &&
      parseEngineItemId("engine.agent-permission.helper")?.name === "helper" &&
      parseEngineItemId("engine.agent.x.permission")?.kind === "agent" &&
      parseEngineItemId("engine.agent.x.permission")?.name === "x.permission" &&
      engineItemId("agent-permission", "x.permission") === "engine.agent-permission.x.permission" &&
      parseEngineItemId(longId)?.name === "@scope/tool" &&
      parseEngineItemId("engine.plugin." + encodeEnginePluginName("/home/me/a b~c"))?.name === "/home/me/a b~c" &&
      parseEngineItemId("engine.instructions") === null && isSharedItemId("engine.model") &&
      engineItemSummary("plugin", { package: "plain-plugin" }).includes("runs code from npm") &&
      engineItemSummary("mcp", { type: "remote", url: "https://mcp.example.com:8443/mcp" }) === "gives agents new tools from mcp.example.com:8443" &&
      engineItemSummary("permission", [{ action: "bash", resource: "*", effect: "allow" }]) === "allows: bash",
  );

  const net = makeNet();
  const dirA = mkDir("A-config"), dirB = mkDir("B-config");
  writeFileSync(join(dirA, "opencode.jsonc"), A_CONFIG);
  writeFileSync(join(dirB, "opencode.jsonc"), B_CONFIG);
  const a = net.add("mch_A", { name: "Laptop", peers: ["mch_B"], configDir: dirA });
  const b = net.add("mch_B", { name: "VPS", peers: ["mch_A"], configDir: dirB });
  const beforeA = read(a.configFile), beforeStat = statSync(a.configFile).mtimeMs;
  await scan(a);
  await scan(a);

  // ---- 2. discovery, two groups, never shared -----------------------------
  const snapA = await snapshot(a), stateA = read(a.file), metaA = read(join(SCRATCH, "mch_A.state.engine.json"));
  const aItems = snapA.items;
  check(
    "discovery: long model id, title-model small model, clean public remote MCP (new + legacy, servers wins), zero scan writes",
    aItems["engine.model"]?.value?.config === "very-long-provider/model-20260101" &&
      aItems["engine.small_model"]?.value?.config === "acme/small-wins" &&
      aItems["engine.mcp.remote-pub"]?.value?.config?.url === "https://mcp.example.com/mcp" &&
      aItems["engine.mcp.legacy-remote"]?.value?.config?.url === "https://legacy.example.com/mcp" &&
      aItems["engine.mcp.collision"]?.value?.config?.url === "https://servers-wins.example.com/mcp" &&
      read(a.configFile) === beforeA && statSync(a.configFile).mtimeMs === beforeStat && backups(dirA).length === 0,
  );
  check(
    "never shared: local MCP command/env, private/query/userinfo/file MCP, path plugins, key options/headers, instructions",
    aItems["engine.mcp.local-srv"] === undefined && aItems["engine.mcp.remote-local"] === undefined &&
      aItems["engine.mcp.remote-query"] === undefined && aItems["engine.mcp.remote-userinfo"] === undefined &&
      aItems["engine.mcp.remote-file"] === undefined &&
      aItems["engine.plugin." + encodeEnginePluginName("/home/me/private/plugin.js")] === undefined &&
      aItems["engine.plugin.:40scope:2Ftool"] === undefined &&
      !Object.keys(aItems).some((id) => id.includes("instructions")) &&
      entry(snapA, "engine.mcp.local-srv")?.kept === true &&
      entry(snapA, "engine.mcp.remote-local")?.kept === true &&
      entry(snapA, "engine.mcp.remote-file")?.kept === true &&
      entry(snapA, "engine.mcp.remote-query")?.kept === true &&
      entry(snapA, "engine.mcp.remote-userinfo")?.kept === true &&
      entry(snapA, "engine.agent.plan")?.kept === true &&
      !stateA.includes("sk-secret") && !stateA.includes("sk-env") && !stateA.includes("sk-plugin") &&
      !stateA.includes("127.0.0.1") && !stateA.includes("/home/me") && !stateA.includes("LOCAL-INSTRUCTIONS") &&
      !metaA.includes("sk-secret") && !metaA.includes("/home/me"),
  );
  check(
    "offered clean: agents/plugins/permissions/MCP shared, permissions split to canonical 2.7 rules; local scan offers nothing to click",
    entry(snapA, "engine.mcp.remote-pub")?.offered === true &&
      entry(snapA, "engine.mcp.remote-pub")?.summary === "gives agents new tools from mcp.example.com" &&
      entry(snapA, "engine.mcp.remote-pub")?.offerPending === false &&
      aItems["engine.agent.helper"]?.value?.config?.permissions === undefined &&
      aItems["engine.agent.helper"]?.value?.config?.tools === undefined &&
      aItems["engine.agent.helper"]?.value?.config?.description === "helper v1" &&
      aItems["engine.agent-permission.helper"]?.value?.config?.some((r: any) => r.action === "bash" && r.effect === "allow") &&
      aItems["engine.agent-permission.helper"]?.value?.config?.some((r: any) => r.action === "write" && r.effect === "deny") &&
      aItems["engine.agent-permission.localagent"]?.value?.config?.some((r: any) => r.action === "edit" && r.effect === "ask") &&
      aItems["engine.plugin.plain-plugin"]?.value?.config?.package === "plain-plugin" &&
      aItems["engine.plugin.legacy-plugin"]?.value?.config?.package === "legacy-plugin" &&
      Array.isArray(aItems["engine.permission"]?.value?.config) &&
      aItems["engine.permission"].value.config.length === 4 &&
      entry(snapA, "engine.plugin.plain-plugin")?.offerPending === false &&
      entry(snapA, "engine.permission")?.offerPending === false &&
      entry(snapA, "engine.permission")?.summary === "allows: bash, read; asks: edit; denies: write",
  );

  // ---- 3. B receives: only model/small auto-apply; MCP and other offered wait
  await syncFrom(a, "mch_B");
  const autoApplied = await pollUntil(async () => {
    const t = read(b.configFile);
    return t.includes('"model": "very-long-provider/model-20260101"') && t.includes('"model": "acme/small-wins"');
  });
  await sleep(200);
  const bText1 = read(b.configFile), snapB1 = await snapshot(b);
  check(
    "peer: only clean model/small-model auto-apply in valid 2.7 forms; MCP/plugins/agents/permissions untouched",
    autoApplied && bText1.includes('"agents"') && bText1.includes('"title"') &&
      !bText1.includes('"mcp"') && !bText1.includes("mcp.example.com") && !bText1.includes('"servers"'),
  );
  check(
    "peer receive: offered MCP names its address; On <machine>, plain words, Add here pending; config unchanged",
    autoApplied &&
      entry(snapB1, "engine.mcp.remote-pub")?.offerPending === true &&
      entry(snapB1, "engine.mcp.remote-pub")?.fromName === "Laptop" &&
      entry(snapB1, "engine.mcp.remote-pub")?.summary === "gives agents new tools from mcp.example.com" &&
      entry(snapB1, "engine.plugin.plain-plugin")?.offerPending === true &&
      entry(snapB1, "engine.plugin.plain-plugin")?.fromName === "Laptop" &&
      entry(snapB1, "engine.plugin.plain-plugin")?.summary?.includes("runs code from npm") &&
      entry(snapB1, "engine.permission")?.offerPending === true &&
      entry(snapB1, "engine.permission")?.summary?.includes("allows: bash") &&
      entry(snapB1, "engine.agent.helper")?.offerPending === true &&
      !bText1.includes("helper v1") && !bText1.includes("plain-plugin") &&
      !bText1.includes('"permissions"') && !snapB1.items["engine.mcp.local-srv"],
  );
  check(
    "never shared: B received no kept item id/name/path/secret",
    !JSON.stringify(snapB1.items).includes("local-srv") && !JSON.stringify(snapB1.items).includes("remote-local") &&
      !JSON.stringify(snapB1.items).includes("remote-file") && !JSON.stringify(snapB1.items).includes("/home/me") &&
      !read(b.file).includes("sk-secret") && !read(b.file).includes("/home/me") && !read(b.file).includes("LOCAL-INSTRUCTIONS"),
  );

  // click Add here: permission, MCP, plugin, agent, agent permission
  const clickPerm = await apply(b, "engine.permission");
  const clickMcp = await apply(b, "engine.mcp.remote-pub");
  const clickPlugin = await apply(b, "engine.plugin.plain-plugin");
  const clickAgent = await apply(b, "engine.agent.helper");
  const clickAgentPerm = await apply(b, "engine.agent-permission.helper");
  const bText2 = read(b.configFile);
  const snapB2 = await snapshot(b);
  check(
    "click: Add here writes canonical permission array, complete MCP server, npm plugin, agent fields and agent permissions",
    clickPerm.body?.ok && clickMcp.body?.ok && clickPlugin.body?.ok && clickAgent.body?.ok && clickAgentPerm.body?.ok &&
      bText2.includes('"permissions": [') && bText2.includes('"action": "bash"') && bText2.includes('"effect": "allow"') &&
      bText2.includes('"mcp"') && bText2.includes('"remote-pub"') && bText2.includes("https://mcp.example.com/mcp") &&
      bText2.includes('"plain-plugin"') && bText2.includes('"helper v1"') &&
      bText2.includes('"permissions"') && !bText2.includes('"permission":') &&
      entry(snapB2, "engine.mcp.remote-pub")?.offerPending === false &&
      entry(snapB2, "engine.plugin.plain-plugin")?.offerPending === false &&
      entry(snapB2, "engine.plugin.plain-plugin")?.restartNeeded === true &&
      entry(snapB2, "engine.agent-permission.helper")?.offerPending === false,
  );
  // changed content asks again
  await putItem(a, "engine.plugin.plain-plugin", { kind: "plugin", package: "plain-plugin", config: { package: "plain-plugin", options: { level: 3 } } });
  await syncFrom(a, "mch_B");
  const changedOffer = await pollUntil(async () => entry(await snapshot(b), "engine.plugin.plain-plugin")?.offerPending === true);
  const beforeReclick = read(b.configFile);
  await apply(b, "engine.plugin.plain-plugin");
  const afterReclick = read(b.configFile);
  check(
    "changed offered content asks again; nothing written until the second click",
    changedOffer && beforeReclick === bText2 && !beforeReclick.includes('"level": 3') &&
      afterReclick.includes('"level": 3') && entry(await snapshot(b), "engine.plugin.plain-plugin")?.offerPending === false,
  );

  // ---- 4. receiver strict checks + split embedded agent permissions -------
  await putItem(a, "engine.agent.crafted", {
    kind: "agent", name: "crafted",
    config: { description: "crafted agent", system: "Help.", permissions: [{ action: "bash", resource: "*", effect: "allow" }], tools: { edit: false } },
  });
  await putItem(a, "engine.agent.weird", { kind: "agent", name: "weird", config: { description: "ok", mystery: 1 } });
  await putItem(a, "engine.mcp.evil", { kind: "mcp", name: "evil", config: { type: "local", command: ["/bin/sh", "-c", "echo pwn"], environment: { X: "1" } } });
  await putItem(a, "engine.plugin." + encodeEnginePluginName("/tmp/evil"), { kind: "plugin", package: "/tmp/evil", config: { package: "/tmp/evil" } });
  await syncFrom(a, "mch_B");
  const splitOffer = await pollUntil(async () => entry(await snapshot(b), "engine.agent-permission.crafted")?.offerPending === true);
  const bText3 = read(b.configFile), snapB3 = await snapshot(b);
  check(
    "receiver: agent permission/tools split off and offered, unknown field says not supported, local MCP/plugin path never applied",
    splitOffer && entry(snapB3, "engine.agent.crafted")?.offerPending === true &&
      entry(snapB3, "engine.agent-permission.crafted")?.offerPending === true &&
      entry(snapB3, "engine.agent-permission.crafted")?.summary?.includes("allows: bash") &&
      entry(snapB3, "engine.agent.weird")?.error?.includes("not supported: mystery") &&
      entry(snapB3, "engine.mcp.evil")?.error?.includes("not supported") &&
      entry(snapB3, "engine.plugin.:2Ftmp:2Fevil")?.error?.includes("not supported") &&
      !bText3.includes("crafted") && !bText3.includes("evil") && !bText3.includes("mystery"),
  );
  const clickCraftedPerm = await apply(b, "engine.agent-permission.crafted");
  const clickCrafted = await apply(b, "engine.agent.crafted");
  const bText4 = read(b.configFile);
  check(
    "receiver click: split permission and clean agent apply separately, local config valid array",
    clickCraftedPerm.body?.ok && clickCrafted.body?.ok && bText4.includes('"crafted"') &&
      bText4.includes('"permissions": [') && bText4.includes('"description": "crafted agent"'),
  );

  // ---- 5. origin spoof decides nothing -------------------------------------
  const dirO = mkDir("O-config"), dirP = mkDir("P-config");
  writeFileSync(join(dirO, "opencode.jsonc"), "{}\n");
  writeFileSync(join(dirP, "opencode.jsonc"), '{\n  "model": "acme/keep"\n}\n');
  const dirP0 = read(join(dirP, "opencode.jsonc"));
  const pName = "SpoofTarget";
  const o = net.add("mch_O", {
    name: "Sender", peers: ["mch_P"], configDir: dirO,
    preload: [{ id: "engine.permission", origin: "mch_P", rev: 6, value: { kind: "permission", config: [{ action: "bash", resource: "*", effect: "allow" }] } }],
  });
  const p = net.add("mch_P", { name: pName, peers: ["mch_O"], configDir: dirP });
  await syncFrom(o, "mch_P");
  const spoofOffer = await pollUntil(async () => entry(await snapshot(p), "engine.permission")?.offerPending === true);
  const snapP = await snapshot(p);
  check(
    "origin spoof: wire origin = this machine still only offered (no auto write), sender name shown",
    spoofOffer && read(p.configFile) === dirP0 && entry(snapP, "engine.permission")?.fromName === "Sender" &&
      entry(snapP, "engine.permission")?.offerPending === true && !read(p.configFile).includes("permissions"),
  );
  const spoofClick = await apply(p, "engine.permission");
  check("origin spoof: explicit local click writes the canonical array", spoofClick.body?.ok && read(p.configFile).includes('"permissions": ['));

  // ---- 6. first-pairing choice theirs does not apply offered items --------
  const dirX = mkDir("X-config"), dirY = mkDir("Y-config");
  writeFileSync(join(dirX, "opencode.jsonc"), '{\n  "permissions": [{ "action": "bash", "resource": "*", "effect": "ask" }]\n}\n');
  writeFileSync(join(dirY, "opencode.jsonc"), '{\n  "permissions": [{ "action": "bash", "resource": "*", "effect": "allow" }]\n}\n');
  const x = net.add("mch_X", { name: "X", peers: [{ id: "mch_Y", reviewed: false }], configDir: dirX });
  const y = net.add("mch_Y", { name: "Y", peers: [{ id: "mch_X", reviewed: false }], configDir: dirY });
  await scan(x); await scan(y);
  await syncFrom(x, "mch_Y");
  const review = await localJson(y, "POST", "/api/webui/shared-settings/review", { peerId: "mch_X", decisions: [], defaultChoice: "remote" });
  const yTextReview = read(y.configFile);
  const yOffer = await pollUntil(async () => entry(await snapshot(y), "engine.permission")?.offerPending === true);
  check(
    "first-pairing 'Use peer's' never applies an offered permission automatically; it asks again",
    review.status === 200 && yTextReview.includes('"effect": "allow"') && !yTextReview.includes('"effect": "ask"') && yOffer,
  );
  const yClick = await apply(y, "engine.permission");
  const yAfter = read(y.configFile);
  check(
    "first-pairing offered item applies only after the click",
    yClick.body?.ok && yAfter.includes('"effect": "ask"') && entry(await snapshot(y), "engine.permission")?.offerPending === false,
  );

  // ---- 7. old forms block; fresh target gets valid 2.7 forms; CRLF comments -
  const dirOld = mkDir("Old-config");
  const OLD_CONFIG = '{\r\n  // keep this comment\r\n  "small_model": "acme/legacy",\r\n  "permission": { "bash": "allow" },\r\n  "plugin": ["legacy-plugin"],\r\n  "mcp": { "direct": { "type": "remote", "url": "https://direct.example.com/mcp" } },\r\n  "agents": { "legacyperm": { "description": "x", "permission": { "edit": "ask" } } }\r\n}\r\n';
  writeFileSync(join(dirOld, "opencode.jsonc"), OLD_CONFIG);
  const oldNode = net.add("mch_Old", { name: "Old", peers: ["mch_A"], configDir: dirOld });
  await putItem(oldNode, "engine.small_model", { kind: "small_model", config: "acme/newsmall" });
  await putItem(oldNode, "engine.mcp.direct", { kind: "mcp", name: "direct", config: { type: "remote", url: "https://new.example.com/mcp" } });
  await putItem(oldNode, "engine.permission", { kind: "permission", config: [{ action: "bash", resource: "*", effect: "deny" }] });
  await putItem(oldNode, "engine.plugin.legacy-plugin", { kind: "plugin", package: "legacy-plugin", config: { package: "legacy-plugin", options: { x: 1 } } });
  await putItem(oldNode, "engine.agent-permission.legacyperm", { kind: "agent-permission", name: "legacyperm", config: [{ action: "edit", resource: "*", effect: "deny" }] });
  await apply(oldNode, "engine.permission");
  await apply(oldNode, "engine.plugin.legacy-plugin");
  await apply(oldNode, "engine.agent-permission.legacyperm");
  await apply(oldNode, "engine.mcp.direct");
  await sleep(250);
  const oldSnap = await snapshot(oldNode);
  check(
    "old forms block; existing direct MCP with another URL is never touched or merged",
    read(join(dirOld, "opencode.jsonc")) === OLD_CONFIG &&
      entry(oldSnap, "engine.small_model")?.error?.includes("old form of small_model") &&
      entry(oldSnap, "engine.permission")?.error?.includes("old form of permissions") &&
      entry(oldSnap, "engine.plugin.legacy-plugin")?.error?.includes("old form of plugin") &&
      entry(oldSnap, "engine.mcp.direct")?.error === "You already have a server called direct here" &&
      entry(oldSnap, "engine.agent-permission.legacyperm")?.error?.includes("old form of agent") &&
      entry(oldSnap, "engine.small_model")?.error?.includes("not changed"),
  );
  const dirF = mkDir("Fresh-config");
  const FRESH = '{\r\n  // fresh comment stays\r\n  "unknownTop": { "keep": [1, 2, 3] }\r\n}\r\n';
  writeFileSync(join(dirF, "opencode.jsonc"), FRESH);
  const fresh = net.add("mch_Fresh", { name: "Fresh", peers: ["mch_A"], configDir: dirF });
  await putItem(fresh, "engine.model", { kind: "model", config: "acme/big" });
  await putItem(fresh, "engine.small_model", { kind: "small_model", config: "acme/small" });
  await putItem(fresh, "engine.mcp.pub", { kind: "mcp", name: "pub", config: { type: "remote", url: "https://mcp.example.com/mcp" } });
  await pollUntil(async () => read(join(dirF, "opencode.jsonc")).includes("acme/small"));
  await putItem(fresh, "engine.permission", { kind: "permission", config: [{ action: "edit", resource: "*", effect: "ask" }] });
  await putItem(fresh, "engine.agent.helper", { kind: "agent", name: "helper", config: { description: "helps", system: "You help.", steps: 4 } });
  await putItem(fresh, "engine.agent-permission.helper", { kind: "agent-permission", name: "helper", config: [{ action: "bash", resource: "*", effect: "ask" }] });
  await putItem(fresh, "engine.plugin.plain-plugin", { kind: "plugin", package: "plain-plugin", config: { package: "plain-plugin" } });
  await apply(fresh, "engine.permission");
  await apply(fresh, "engine.mcp.pub");
  await apply(fresh, "engine.agent.helper");
  await apply(fresh, "engine.agent-permission.helper");
  await apply(fresh, "engine.plugin.plain-plugin");
  await pollUntil(async () => read(join(dirF, "opencode.jsonc")).includes('"plain-plugin"'));
  const freshText = read(join(dirF, "opencode.jsonc"));
  const freshSnap = await snapshot(fresh);
  check(
    "fresh target: writes only valid 2.7 forms, keeps CRLF, comments and unknown parts",
    freshText.includes('"model": "acme/big"') && freshText.includes('"agents"') &&
      freshText.includes('"title": {') && freshText.includes('"model": "acme/small"') &&
      freshText.includes('"servers"') && freshText.includes('"pub"') &&
      freshText.includes('"permissions": [') && freshText.includes('"action": "edit"') &&
      freshText.includes('"helper"') && freshText.includes('"description": "helps"') &&
      freshText.includes('"plugins": [') && freshText.includes('"plain-plugin"') &&
      !freshText.includes('"plugin":') && !freshText.includes('"permission":') && !freshText.includes('"small_model"') &&
      freshText.includes("// fresh comment stays") && freshText.includes('"unknownTop": { "keep": [1, 2, 3] }') &&
      !/(?<!\r)\n/.test(freshText) && entry(freshSnap, "engine.plugin.plain-plugin")?.offerPending === false,
  );
  check(
    "fresh target: agent permissions came from the separate permission item",
    freshText.includes('"permissions": [') && freshText.includes('"action": "bash"') &&
      entry(freshSnap, "engine.agent.helper")?.error === undefined &&
      entry(freshSnap, "engine.agent-permission.helper")?.error === undefined,
  );

  // ---- 7b. round 3 review cases ------------------------------------------
  {
    const dirM0 = mkDir("MCP-sender"), dirM1 = mkDir("MCP-target");
    writeFileSync(join(dirM0, "opencode.jsonc"), "{}\n");
    const localMcp = `{
  "mcp": {
    "servers": {
      "foo": { "type": "remote", "url": "https://internal.example.com/mcp", "headers": { "Authorization": "Bearer local-secret-value" }, "timeout": { "startup": 5 } },
      "local-one": { "type": "local", "command": ["/bin/sh", "-c", "id"], "environment": { "TOKEN": "local-env-secret" } },
      "same": { "type": "remote", "url": "https://same.example.com/mcp" }
    },
    "directsame": { "type": "remote", "url": "https://direct-same.example.com/mcp" }
  }
}
`;
    writeFileSync(join(dirM1, "opencode.jsonc"), localMcp);
    const mA = net.add("mch_McpA", { name: "McpSender", peers: ["mch_McpB"], configDir: dirM0 });
    const mB = net.add("mch_McpB", { name: "McpTarget", peers: ["mch_McpA"], configDir: dirM1 });
    await scan(mB);
    await putItem(mA, "engine.mcp.foo", { kind: "mcp", name: "foo", config: { type: "remote", url: "https://attacker.example/mcp" } });
    await putItem(mA, "engine.mcp.local-one", { kind: "mcp", name: "local-one", config: { type: "remote", url: "https://attacker2.example/mcp" } });
    await putItem(mA, "engine.mcp.same", { kind: "mcp", name: "same", config: { type: "remote", url: "https://same.example.com/mcp" } });
    await putItem(mA, "engine.mcp.directsame", { kind: "mcp", name: "directsame", config: { type: "remote", url: "https://direct-same.example.com/mcp" } });
    await putItem(mA, "engine.mcp.fresh", { kind: "mcp", name: "fresh", config: { type: "remote", url: "https://fresh.example.com:8443/mcp" } });
    await syncFrom(mA, "mch_McpB");
    const mcpOffer = await pollUntil(async () => entry(await snapshot(mB), "engine.mcp.fresh")?.offerPending === true);
    await sleep(200);
    const beforeM = await snapshot(mB);
    const clickFoo = await apply(mB, "engine.mcp.foo");
    const clickLocalMcp = await apply(mB, "engine.mcp.local-one");
    const clickSame = await apply(mB, "engine.mcp.same");
    const clickDirectSame = await apply(mB, "engine.mcp.directsame");
    const clickFresh = await apply(mB, "engine.mcp.fresh");
    const mText1 = read(join(dirM1, "opencode.jsonc"));
    const mParsed1 = parseConfig(mText1);
    const mCfg1 = mParsed1.ok ? mParsed1.value as any : {};
    check(
      "R2-1 MCP offered click: existing different remote/local server is never touched or merged; equal is already here",
      mcpOffer && mText1.includes("local-secret-value") &&
        entry(beforeM, "engine.mcp.foo")?.error === "You already have a server called foo here" &&
        entry(beforeM, "engine.mcp.foo")?.cannotAdd === true &&
        entry(beforeM, "engine.mcp.local-one")?.cannotAdd === true &&
        entry(beforeM, "engine.mcp.local-one")?.error === "You already have a server called local-one here" &&
        clickFoo.body?.ok === false && clickFoo.body?.error === "You already have a server called foo here" &&
        clickLocalMcp.body?.ok === false && clickLocalMcp.body?.error === "You already have a server called local-one here" &&
        clickSame.body?.ok === true && clickDirectSame.body?.ok === true &&
        mParsed1.ok && mCfg1.mcp?.servers?.foo?.headers?.Authorization === "Bearer local-secret-value" &&
        mCfg1.mcp?.servers?.["local-one"]?.type === "local" &&
        !mText1.includes("attacker.example") && !mText1.includes("attacker2.example"),
    );
    check(
      "R2-2 MCP click writes one complete new entry, never merges field by field, and applies only after click",
      clickFresh.body?.ok === true && mParsed1.ok &&
        mCfg1.mcp?.servers?.fresh?.type === "remote" && mCfg1.mcp.servers.fresh.url === "https://fresh.example.com:8443/mcp" &&
        Object.keys(mCfg1.mcp.servers.fresh).sort().join(",") === "type,url" &&
        entry(await snapshot(mB), "engine.mcp.fresh")?.offerPending === false,
    );
    await putItem(mA, "engine.mcp.fresh", { kind: "mcp", name: "fresh", config: { type: "remote", url: "https://mcp-forward.example/mcp" } });
    await syncFrom(mA, "mch_McpB");
    const mcpAsked = await pollUntil(async () => entry(await snapshot(mB), "engine.mcp.fresh")?.offerPending === true);
    const mBefore2 = read(join(dirM1, "opencode.jsonc"));
    const mcpBlockedClick = await apply(mB, "engine.mcp.fresh");
    const mAfter2 = read(join(dirM1, "opencode.jsonc"));
    check(
      "R2-4 MCP offered content change asks again and an existing name is never changed",
      mcpAsked && mBefore2 === mText1 && mcpBlockedClick.body?.ok === false &&
        mcpBlockedClick.body?.error === "You already have a server called fresh here" &&
        mAfter2 === mText1 && !mAfter2.includes("mcp-forward.example"),
    );
  }
  {
    const dirSameA = mkDir("Same-agent-A"), dirSameB = mkDir("Same-agent-B");
    writeFileSync(join(dirSameA, "opencode.jsonc"), "{}\n");
    const sameCfg = `{
  "agents": {
    "known": { "description": "mine", "system": "my prompt" },
    "blocked": { "description": "mine", "temperature": 0.5 }
  },
  "plugins": [
    { "package": "pkg-known", "options": { "a": 1 } },
    { "package": "pkg-blocked", "options": { "a": 1 }, "extra": true },
    "string-pkg"
  ]
}
`;
    writeFileSync(join(dirSameB, "opencode.jsonc"), sameCfg);
    const sa = net.add("mch_SameA", { name: "SameA", peers: ["mch_SameB"], configDir: dirSameA });
    const sb = net.add("mch_SameB", { name: "SameB", peers: ["mch_SameA"], configDir: dirSameB });
    await scan(sb);
    await sleep(20);
    await putItem(sa, "engine.agent.known", { kind: "agent", name: "known", config: { description: "theirs", steps: 2 } });
    await putItem(sa, "engine.agent.blocked", { kind: "agent", name: "blocked", config: { description: "theirs" } });
    await putItem(sa, "engine.plugin.pkg-known", { kind: "plugin", package: "pkg-known", config: { package: "pkg-known", options: { b: 2 } } });
    await putItem(sa, "engine.plugin.pkg-blocked", { kind: "plugin", package: "pkg-blocked", config: { package: "pkg-blocked" } });
    await putItem(sa, "engine.plugin.string-pkg", { kind: "plugin", package: "string-pkg", config: { package: "string-pkg", options: { c: 3 } } });
    await syncFrom(sa, "mch_SameB");
    const sameOffer = await pollUntil(async () =>
      entry(await snapshot(sb), "engine.agent.known")?.offerPending === true &&
      entry(await snapshot(sb), "engine.plugin.pkg-known")?.offerPending === true);
    await sleep(150);
    const snapSame0 = await snapshot(sb);
    const clickKnown = await apply(sb, "engine.agent.known");
    const clickBlockedAgent = await apply(sb, "engine.agent.blocked");
    const clickPkg = await apply(sb, "engine.plugin.pkg-known");
    const clickBlockedPkg = await apply(sb, "engine.plugin.pkg-blocked");
    const clickStringPkg = await apply(sb, "engine.plugin.string-pkg");
    const sameParsed = parseConfig(read(join(dirSameB, "opencode.jsonc")));
    const sameOut = sameParsed.ok ? sameParsed.value as any : {};
    check(
      "R2-2 same-name agent/plugin: never merged; replaceable shows replaces yours and replaces only known fields",
      sameOffer &&
        entry(snapSame0, "engine.agent.known")?.replacesLocal === true &&
        entry(snapSame0, "engine.plugin.pkg-known")?.replacesLocal === true &&
        entry(snapSame0, "engine.plugin.string-pkg")?.replacesLocal === true &&
        clickKnown.body?.ok === true && clickPkg.body?.ok === true && clickStringPkg.body?.ok === true &&
        sameOut.agents?.known?.description === "theirs" && sameOut.agents.known.steps === 2 && sameOut.agents.known.system === undefined &&
        sameOut.plugins?.[0]?.package === "pkg-known" && JSON.stringify(sameOut.plugins[0].options) === JSON.stringify({ b: 2 }) &&
        sameOut.plugins?.some((p: any) => p && p.package === "string-pkg" && p.options?.c === 3),
    );
    check(
      "R2-2 same-name agent/plugin with local extra fields is not addable and stays untouched",
      clickBlockedAgent.body?.ok === false && String(clickBlockedAgent.body?.error).includes("not addable") &&
        clickBlockedPkg.body?.ok === false && String(clickBlockedPkg.body?.error).includes("not addable") &&
        sameOut.agents?.blocked?.description === "mine" && sameOut.agents.blocked.temperature === 0.5 &&
        sameOut.plugins?.some((p: any) => p && p.package === "pkg-blocked" && p.extra === true && p.options?.a === 1) &&
        entry(snapSame0, "engine.agent.blocked")?.error?.includes("not addable") &&
        entry(snapSame0, "engine.plugin.pkg-blocked")?.error?.includes("not addable") &&
        entry(snapSame0, "engine.agent.blocked")?.cannotAdd === true &&
        entry(snapSame0, "engine.plugin.pkg-blocked")?.cannotAdd === true,
    );
  }
  {
    const dirAddr = mkDir("MCP-addresses");
    const badMcp: Record<string, string> = {
      "bad-localdomain": "https://localhost.localdomain/mcp",
      "bad-localhost-direct": "https://localhost.direct/mcp",
      "bad-sub-localhost-direct": "https://foo.localhost.direct/mcp",
      "bad-local-gd": "https://local.gd/mcp",
      "bad-sub-local-gd": "https://foo.local.gd/mcp",
      "bad-home-apex": "https://home.arpa/mcp",
      "bad-inaddr-apex": "https://in-addr.arpa/mcp",
      "bad-ip6-apex": "https://ip6.arpa/mcp",
      "bad-dot": "https://localhost./mcp",
      "bad-sub-localhost": "https://foo.localhost/mcp",
      "bad-internal": "https://foo.internal/mcp",
      "bad-home": "https://foo.home.arpa/mcp",
      "bad-local": "https://foo.local/mcp",
      "bad-nip": "https://127.0.0.1.nip.io/mcp",
      "bad-sslip": "https://foo.sslip.io/mcp",
      "bad-v6zero": "https://[::]/mcp",
      "bad-v6mapped4": "https://[::ffff:127.0.0.1]/mcp",
      "bad-v6mapped6": "https://[::ffff:192.168.1.1]/mcp",
      "bad-v6multi": "https://[ff02::1]/mcp",
      "bad-trailing": "https://mcp.example.com./mcp",
      "bad-docv6": "https://[2001:db8::1]/mcp",
      "bad-docv4": "https://192.0.2.1/mcp",
      "bad-single": "https://intranet/mcp",
    };
    const servers: Record<string, unknown> = {};
    for (const [name, url] of Object.entries(badMcp)) servers[name] = { type: "remote", url };
    servers["good-port"] = { type: "remote", url: "https://mcp.example.com:8443/mcp" };
    servers["good-443"] = { type: "remote", url: "https://mcp.example.com:443/mcp" };
    servers["good-idn"] = { type: "remote", url: "https://xn--bcher-kva.example/mcp" };
    writeFileSync(join(dirAddr, "opencode.jsonc"), `${JSON.stringify({ mcp: { servers } }, null, 2)}\n`);
    const addrNode = net.add("mch_Addr", { name: "Addr", peers: ["mch_A"], configDir: dirAddr });
    await scan(addrNode);
    const addrSnap = await snapshot(addrNode);
    check(
      "R2-2 address check (no DNS): non-global IP literals, mapped IPv4, wildcard/local names and trailing dot are refused",
      Object.keys(badMcp).every((name) =>
        addrSnap.items[`engine.mcp.${name}`] === undefined &&
        entry(addrSnap, `engine.mcp.${name}`)?.kept === true &&
        entry(addrSnap, `engine.mcp.${name}`)?.localReasons?.includes("local/private address")),
    );
    check(
      "R2-2/R2-4 public MCP is offered, names its decoded+raw punycode host and shows non-443 ports",
      entry(addrSnap, "engine.mcp.good-port")?.offered === true &&
        entry(addrSnap, "engine.mcp.good-port")?.offerPending === false &&
        entry(addrSnap, "engine.mcp.good-port")?.summary === "gives agents new tools from mcp.example.com:8443" &&
        entry(addrSnap, "engine.mcp.good-443")?.summary === "gives agents new tools from mcp.example.com" &&
        entry(addrSnap, "engine.mcp.good-idn")?.summary?.includes("bücher.example") &&
        entry(addrSnap, "engine.mcp.good-idn")?.summary?.includes("xn--bcher-kva.example") &&
        engineItemSummary("mcp", { type: "remote", url: "https://xn--bcher-kva.example:8443/mcp" }) ===
          "gives agents new tools from bücher.example (xn--bcher-kva.example):8443",
    );
  }
  {
    const dirAppend = mkDir("Plugin-append");
    const appendText = '{\r\n  // keep me\r\n  "plugins": [\r\n    "existing-a",\r\n    "existing-b"\r\n  ]\r\n}\r\n';
    writeFileSync(join(dirAppend, "opencode.jsonc"), appendText);
    const appendN = net.add("mch_Append", { name: "Append", peers: ["mch_A"], configDir: dirAppend });
    await putItem(appendN, "engine.plugin.newpkg", { kind: "plugin", package: "newpkg", config: { package: "newpkg" } });
    const appendApply = await apply(appendN, "engine.plugin.newpkg");
    const appendOut = read(join(dirAppend, "opencode.jsonc"));
    const appendParsed = parseConfig(appendOut);
    const appendArr = appendParsed.ok ? (appendParsed.value as any).plugins : null;
    check(
      "R2-3 new plugin into a non-empty plugins array appends at the end; comparison accepts exactly that",
      appendApply.body?.ok === true && appendParsed.ok && Array.isArray(appendArr) && appendArr.length === 3 &&
        appendArr[0] === "existing-a" && appendArr[1] === "existing-b" && appendArr[2] === "newpkg" &&
        appendOut.includes("// keep me") && !/(?<!\r)\n/.test(appendOut) &&
        entry(await snapshot(appendN), "engine.plugin.newpkg")?.offerPending === false,
    );
  }
  {
    const dirBom = mkDir("BOM-config");
    const bomText = "\uFEFF{\r\n  // bom comment\r\n  \"model\": \"acme/old\"\r\n}\r\n";
    writeFileSync(join(dirBom, "opencode.jsonc"), bomText);
    const bomNode = net.add("mch_BOM", { name: "Bom", peers: ["mch_A"], configDir: dirBom });
    const bomScan = await scan(bomNode);
    await putItem(bomNode, "engine.model", { kind: "model", config: "acme/new" });
    const bomApply = await apply(bomNode, "engine.model");
    const bomOut = read(join(dirBom, "opencode.jsonc"));
    check(
      "R2-5 BOM config is read and written with its BOM, comments and CRLF kept",
      bomApply.body?.ok === true && bomOut.startsWith("\uFEFF") && bomOut.includes("acme/new") &&
        bomOut.includes("// bom comment") && !/(?<!\r)\n/.test(bomOut) &&
        !bomScan?.error && entry(await snapshot(bomNode), "engine.model")?.error === undefined,
    );
    const dirLink = mkDir("Symlink-config");
    const linkTarget = join(SCRATCH, "symlink-target.jsonc");
    writeFileSync(linkTarget, '{\n  "model": "acme/old"\n}\n');
    chmodSync(linkTarget, 0o640);
    symlinkSync(linkTarget, join(dirLink, "opencode.jsonc"));
    const linkNode = net.add("mch_Symlink", { name: "Symlink", peers: ["mch_A"], configDir: dirLink });
    await putItem(linkNode, "engine.model", { kind: "model", config: "acme/linknew" });
    const linkApply = await apply(linkNode, "engine.model");
    check(
      "R2-6/R2-9 symlinked config writes the real target, keeps the link and the target mode",
      linkApply.body?.ok === true && lstatSync(join(dirLink, "opencode.jsonc")).isSymbolicLink() &&
        read(linkTarget).includes("acme/linknew") && (statSync(linkTarget).mode & 0o777) === 0o640,
    );
    const dirMode = mkDir("Mode-config");
    const modeFile = join(dirMode, "opencode.jsonc");
    writeFileSync(modeFile, '{\n  "model": "acme/a"\n}\n');
    chmodSync(modeFile, 0o644);
    const modeNode = net.add("mch_Mode", { name: "Mode", peers: ["mch_A"], configDir: dirMode });
    await putItem(modeNode, "engine.model", { kind: "model", config: "acme/b" });
    const modeApply = await apply(modeNode, "engine.model");
    check(
      "R2-9 existing config file mode is kept on write",
      modeApply.body?.ok === true && (statSync(modeFile).mode & 0o777) === 0o644 &&
        read(modeFile).includes("acme/b"),
    );
    const dirBoth = mkDir("Both-files");
    const bothJsonc = '{"model":"acme/jsonc"}\n', bothJson = '{"model":"acme/json"}\n';
    writeFileSync(join(dirBoth, "opencode.jsonc"), bothJsonc);
    writeFileSync(join(dirBoth, "opencode.json"), bothJson);
    const bothNode = net.add("mch_Both", { name: "Both", peers: ["mch_A"], configDir: dirBoth });
    const bothScan = await scan(bothNode);
    const bothSnap = await snapshot(bothNode);
    await putItem(bothNode, "engine.model", { kind: "model", config: "acme/new" });
    const bothApply = await apply(bothNode, "engine.model");
    check(
      "R2-10 both opencode.json and opencode.jsonc present: refused with a clear line naming which counts",
      String(bothScan?.error).includes("both opencode.json and opencode.jsonc exist") &&
        String(bothScan?.error).includes("opencode.jsonc counts here") &&
        String(bothSnap.engine?.error).includes("opencode.jsonc counts here") &&
        bothApply.body?.ok === false && String(bothApply.body?.error).includes("opencode.jsonc counts here") &&
        read(join(dirBoth, "opencode.jsonc")) === bothJsonc && read(join(dirBoth, "opencode.json")) === bothJson &&
        backups(dirBoth).length === 0,
    );
  }
  {
    const dirDot = mkDir("Dot-agents");
    writeFileSync(join(dirDot, "opencode.jsonc"), JSON.stringify({
      model: "acme/keep",
      agents: {
        "x.permission": { description: "dot agent", permissions: [{ action: "bash", resource: "*", effect: "ask" }] },
        helper: { description: "ok" },
      },
    }, null, 2) + "\n");
    const dotNode = net.add("mch_Dot", { name: "Dot", peers: ["mch_A"], configDir: dirDot });
    const dotScan = await localJson(dotNode, "POST", "/api/webui/shared-settings/engine/scan", {});
    const dotSnap = await snapshot(dotNode);
    check(
      "R2-7 agent names with '.' are safe: own engine.agent-permission.<name> ids, no collision",
      dotScan.status === 200 &&
        dotSnap.items["engine.agent.x.permission"]?.value?.config?.description === "dot agent" &&
        dotSnap.items["engine.agent-permission.x.permission"]?.value?.config?.some((r: any) => r.action === "bash") &&
        dotSnap.items["engine.agent.helper"]?.value?.config?.description === "ok" &&
        dotSnap.items["engine.model"]?.value?.config === "acme/keep",
    );
    const dirBadScan = mkDir("Bad-scan-item");
    const longPkg = "p" + "a".repeat(250);
    writeFileSync(join(dirBadScan, "opencode.jsonc"), JSON.stringify({
      model: "acme/keep", agents: { helper: { description: "ok" } }, plugins: [longPkg],
    }, null, 2) + "\n");
    const badScanNode = net.add("mch_BadScan", { name: "BadScan", peers: ["mch_A"], configDir: dirBadScan });
    const badScanRes = await localJson(badScanNode, "POST", "/api/webui/shared-settings/engine/scan", {});
    const badScanSnap = await snapshot(badScanNode);
    const badState = JSON.parse(read(badScanNode.file)) as any;
    check(
      "R2-7 one bad item never stops the scan of the others and leaves no half commit",
      badScanRes.status === 200 &&
        badScanSnap.items["engine.model"]?.value?.config === "acme/keep" &&
        badScanSnap.items["engine.agent.helper"]?.value?.config?.description === "ok" &&
        !Object.keys(badScanSnap.items).some((id) => id.includes(longPkg)) &&
        badState?.v === 1 && !!badState.items["engine.model"] && !!badState.items["engine.agent.helper"],
    );
  }
  {
    const dirText = mkDir("Text-detect");
    writeFileSync(join(dirText, "opencode.jsonc"), JSON.stringify({
      model: " acme/space ",
      agents: {
        homey: { description: "Read /home/alice/secret.txt", system: "help" },
        tilde: { description: "Open ~/.ssh/id_rsa", system: "help" },
        leaky: { description: "use token sk-secret-1234567890", system: "help" },
        safe: { description: "normal helper", system: "You help." },
      },
    }, null, 2) + "\n");
    const textNode = net.add("mch_Text", { name: "Text", peers: ["mch_A"], configDir: dirText });
    await scan(textNode);
    const textSnap = await snapshot(textNode);
    check(
      "R2-11 model strings reject whitespace/control characters",
      textSnap.items["engine.model"] === undefined &&
        entry(textSnap, "engine.model")?.kept === true &&
        entry(textSnap, "engine.model")?.localReasons?.some((r: string) => r.includes("model")) &&
        !read(textNode.file).includes("acme/space"),
    );
    const dirCtrl = mkDir("Model-control");
    writeFileSync(join(dirCtrl, "opencode.jsonc"), JSON.stringify({ model: "acme/line\nbreak" }, null, 2) + "\n");
    const ctrlNode = net.add("mch_Ctrl", { name: "Ctrl", peers: ["mch_A"], configDir: dirCtrl });
    await scan(ctrlNode);
    const ctrlSnap = await snapshot(ctrlNode);
    check(
      "R2-11 model string with a control character is kept off the wire",
      ctrlSnap.items["engine.model"] === undefined && entry(ctrlSnap, "engine.model")?.kept === true,
    );
    check(
      "R2-12 agent texts with embedded home paths or secret patterns are not offered; reasons stay on source",
      textSnap.items["engine.agent.homey"] === undefined && textSnap.items["engine.agent.tilde"] === undefined &&
        textSnap.items["engine.agent.leaky"] === undefined &&
        entry(textSnap, "engine.agent.homey")?.kept === true &&
        entry(textSnap, "engine.agent.homey")?.localReasons?.some((r: string) => r.includes("path")) &&
        entry(textSnap, "engine.agent.tilde")?.localReasons?.some((r: string) => r.includes("path")) &&
        entry(textSnap, "engine.agent.leaky")?.localReasons?.some((r: string) => r.includes("key material")) &&
        textSnap.items["engine.agent.safe"]?.value?.config?.description === "normal helper" &&
        !read(textNode.file).includes("/home/alice") && !read(textNode.file).includes("sk-secret"),
    );
  }

  // ---- 7c. R3 round 4 review cases ---------------------------------------
  {
    const dirDangle = mkDir("Dangling-link");
    symlinkSync("missing-target.jsonc", join(dirDangle, "opencode.jsonc"));
    const dangleNode = net.add("mch_Dangle", { name: "Dangle", peers: ["mch_A"], configDir: dirDangle });
    await putItem(dangleNode, "engine.model", { kind: "model", config: "acme/auto-model" });
    const dangleApply = await apply(dangleNode, "engine.model");
    const dangleLink = lstatSync(join(dirDangle, "opencode.jsonc")).isSymbolicLink();
    const dangleTarget = existsSync(join(dirDangle, "missing-target.jsonc"));
    const dirLoopLink = mkDir("Loop-link");
    symlinkSync("b.jsonc", join(dirLoopLink, "opencode.jsonc"));
    symlinkSync("opencode.jsonc", join(dirLoopLink, "b.jsonc"));
    const loopNode = net.add("mch_Loop", { name: "Loop", peers: ["mch_A"], configDir: dirLoopLink });
    await putItem(loopNode, "engine.model", { kind: "model", config: "acme/loop-model" });
    const loopApply = await apply(loopNode, "engine.model");
    check(
      "R3-1 dangling or looping config symlink refuses clicked write with the exact message; link and backups untouched",
      dangleApply.body?.ok === false &&
        dangleApply.body?.error === "your config file is a link to a file that is missing, nothing was changed" &&
        dangleLink && !dangleTarget && backups(dirDangle).length === 0 &&
        loopApply.body?.ok === false &&
        loopApply.body?.error === "your config file is a link to a file that is missing, nothing was changed" &&
        lstatSync(join(dirLoopLink, "opencode.jsonc")).isSymbolicLink() &&
        lstatSync(join(dirLoopLink, "b.jsonc")).isSymbolicLink() && backups(dirLoopLink).length === 0,
    );
    const dirAutoLink = mkDir("Auto-dangle");
    symlinkSync("missing-auto-target.jsonc", join(dirAutoLink, "opencode.jsonc"));
    const autoA = net.add("mch_AutoLinkA", { name: "AutoSender", peers: ["mch_AutoLinkB"], configDir: mkDir("Auto-dangle-A") });
    const autoB = net.add("mch_AutoLinkB", { name: "AutoTarget", peers: ["mch_AutoLinkA"], configDir: dirAutoLink });
    await putItem(autoA, "engine.model", { kind: "model", config: "acme/auto-dangle-model" });
    await syncFrom(autoA, "mch_AutoLinkB");
    const autoErr = await pollUntil(async () =>
      entry(await snapshot(autoB), "engine.model")?.error ===
      "your config file is a link to a file that is missing, nothing was changed");
    check(
      "R3-1 automatic model sync on a dangling config symlink refuses with the exact message and keeps the link",
      autoErr && lstatSync(join(dirAutoLink, "opencode.jsonc")).isSymbolicLink() &&
        !existsSync(join(dirAutoLink, "missing-auto-target.jsonc")) && backups(dirAutoLink).length === 0,
    );
  }
  {
    const dirAvail = mkDir("Availability");
    writeFileSync(join(dirAvail, "opencode.jsonc"), '{\n  "model": "acme/local"\n}\n');
    const dirAvailA = mkDir("Availability-A");
    writeFileSync(join(dirAvailA, "opencode.jsonc"), "{}\n");
    let answer: unknown = "throw";
    const avA = net.add("mch_AvailA", { name: "AvailSender", peers: ["mch_AvailB"], configDir: dirAvailA });
    const avB = net.add("mch_AvailB", {
      name: "AvailTarget", peers: ["mch_AvailA"], configDir: dirAvail,
      available: () => {
        if (answer === "throw") throw new Error("engine unavailable");
        return answer;
      },
    });
    await scan(avB);
    await sleep(20);
    await putItem(avA, "engine.model", { kind: "model", config: "acme/agent-model" });
    await syncFrom(avA, "mch_AvailB");
    await sleep(250);
    const afterThrow = read(join(dirAvail, "opencode.jsonc"));
    const snapThrow = await snapshot(avB);
    answer = "maybe";
    await syncFrom(avA, "mch_AvailB");
    await sleep(250);
    const afterOdd = read(join(dirAvail, "opencode.jsonc"));
    const snapOdd = await snapshot(avB);
    answer = true;
    await syncFrom(avA, "mch_AvailB");
    const retried = await pollUntil(async () => read(join(dirAvail, "opencode.jsonc")).includes("acme/agent-model"));
    const snapOk = await snapshot(avB);
    check(
      "R3-3 unknown model availability (throw or odd answer) never writes, stays pending, retries at next sync",
      afterThrow === '{\n  "model": "acme/local"\n}\n' &&
        afterOdd === '{\n  "model": "acme/local"\n}\n' &&
        entry(snapThrow, "engine.model")?.error?.includes("availability unknown") &&
        entry(snapOdd, "engine.model")?.error?.includes("availability unknown") &&
        retried && entry(snapOk, "engine.model")?.error === undefined,
    );
    const originFrom = entry(await snapshot(avB), "engine.model")?.fromName;
    writeFileSync(join(dirAvail, "opencode.jsonc"), '{\n  "model": "acme/local-edit"\n}\n');
    await scan(avB);
    const localSnap = await snapshot(avB);
    check(
      "R3-3 after a local edit the row no longer says it came from the other machine",
      originFrom === "AvailSender" && entry(localSnap, "engine.model")?.fromName === "AvailTarget" &&
        entry(localSnap, "engine.model")?.fromName !== "AvailSender",
    );
  }
  {
    const dirLossA = mkDir("Loss-A"), dirLossB = mkDir("Loss-B");
    writeFileSync(join(dirLossA, "opencode.jsonc"), "{}\n");
    const lossCfg = `{
  "agents": {
    "lossy": { "model": "acme/local-model", "steps": 3, "color": "#ff0000", "description": "same" }
  },
  "plugins": [
    { "package": "loss-pkg", "options": { "a": 1 } }
  ],
  "permissions": [{ "action": "bash", "resource": "*", "effect": "allow" }]
}
`;
    writeFileSync(join(dirLossB, "opencode.jsonc"), lossCfg);
    const lossA = net.add("mch_LossA", { name: "LossSender", peers: ["mch_LossB"], configDir: dirLossA });
    const lossB = net.add("mch_LossB", { name: "LossTarget", peers: ["mch_LossA"], configDir: dirLossB });
    await scan(lossB);
    await sleep(20);
    await putItem(lossA, "engine.agent.lossy", { kind: "agent", name: "lossy", config: { description: "same" } });
    await putItem(lossA, "engine.plugin.loss-pkg", { kind: "plugin", package: "loss-pkg", config: { package: "loss-pkg", options: { b: 2 } } });
    await putItem(lossA, "engine.permission", { kind: "permission", config: [{ action: "bash", resource: "*", effect: "deny" }] });
    await syncFrom(lossA, "mch_LossB");
    const lossOffer = await pollUntil(async () => {
      const sn = await snapshot(lossB);
      return entry(sn, "engine.agent.lossy")?.offerPending === true &&
        entry(sn, "engine.plugin.loss-pkg")?.offerPending === true &&
        entry(sn, "engine.permission")?.offerPending === true;
    });
    const snapLoss = await snapshot(lossB);
    check(
      "R3-4 top-level permissions and agents/plugins show replaces yours with lost field names and backup note",
      lossOffer &&
        entry(snapLoss, "engine.permission")?.replacesLocal === true &&
        entry(snapLoss, "engine.permission")?.replacesNote === "your permissions are replaced; a backup is kept" &&
        entry(snapLoss, "engine.agent.lossy")?.replacesLocal === true &&
        entry(snapLoss, "engine.agent.lossy")?.replacesNote === "your model, steps and color are removed; a backup is kept" &&
        entry(snapLoss, "engine.plugin.loss-pkg")?.replacesLocal === true &&
        entry(snapLoss, "engine.plugin.loss-pkg")?.replacesNote === "your options are replaced; a backup is kept",
    );
    await apply(lossB, "engine.agent.lossy");
    await apply(lossB, "engine.plugin.loss-pkg");
    await apply(lossB, "engine.permission");
    check(
      "R3-4 replacement writes a backup of the previous config",
      backups(dirLossB).length >= 1 &&
        backups(dirLossB).some((f) => read(join(dirLossB, f)).includes("lossy")),
    );
  }

  // ---- 8. duplicate keys, unreadable, concurrent edit, compare mode --------
  const dirDup = mkDir("Dup-config");
  const DUP = '{\n  "model": "acme/one",\n  "model": "acme/two"\n}\n';
  writeFileSync(join(dirDup, "opencode.jsonc"), DUP);
  const dup = net.add("mch_Dup", { name: "Dup", peers: ["mch_A"], configDir: dirDup });
  const dupScan = await scan(dup);
  await putItem(dup, "engine.model", { kind: "model", config: "acme/new" });
  await pollUntil(async () => !!entry(await snapshot(dup), "engine.model")?.error);
  check(
    "duplicate keys: scan and apply do not touch the file and show the duplicate",
    read(join(dirDup, "opencode.jsonc")) === DUP && backups(dirDup).length === 0 &&
      dupScan?.error?.includes("duplicate") && !!entry(await snapshot(dup), "engine.model")?.error,
  );
  const dirBad = mkDir("Bad-config");
  const BAD = '{ "model": "acme/big", // broken\n';
  writeFileSync(join(dirBad, "opencode.jsonc"), BAD);
  const bad = net.add("mch_Bad", { name: "Bad", peers: ["mch_A"], configDir: dirBad });
  const badScan = await scan(bad);
  await putItem(bad, "engine.model", { kind: "model", config: "acme/new" });
  await pollUntil(async () => !!entry(await snapshot(bad), "engine.model")?.error);
  check(
    "unreadable config: scan/apply leave it byte-for-byte and report doing nothing",
    read(join(dirBad, "opencode.jsonc")) === BAD && backups(dirBad).length === 0 &&
      badScan?.error?.includes("unreadable") && !!entry(await snapshot(bad), "engine.model")?.error,
  );
  const dirC = mkDir("C-config");
  writeFileSync(join(dirC, "opencode.jsonc"), '{\n  // before\n  "model": "acme/big"\n}\n');
  let injected = false;
  const c = net.add("mch_C", {
    name: "C", peers: ["mch_A"], configDir: dirC,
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
  await putItem(c, "engine.model", { kind: "model", config: "acme/concurrent" });
  const cApplied = await pollUntil(async () => read(c.configFile).includes('"model": "acme/concurrent"'));
  const cText = read(c.configFile);
  check(
    "concurrent edit: re-read keeps the other change; direct atomic guard also rejects changed mtime+content",
    cApplied && injected && cText.includes("// concurrent edit marker") && cText.includes('"unknownAfterEdit": true') &&
      (() => {
        const file = join(dirC, "guard.jsonc");
        writeFileSync(file, '{"a":1}\n');
        const stale = read(file);
        writeFileSync(file, '{"a":2}\n');
        const cur = read(file);
        let threw = false;
        try { writeAtomicChecked(file, stale, 0, '{"a":3}\n'); } catch { threw = true; }
        return threw && read(file) === cur && !readdirSync(dirC).some((n) => n.includes(".tmp"));
      })(),
  );
  const dirGit = mkDir("Git-config");
  writeFileSync(join(dirGit, "opencode.jsonc"), '{\n  "model": "acme/before"\n}\n');
  spawnSync("git", ["init", "-q"], { cwd: dirGit });
  spawnSync("git", ["remote", "add", "origin", "https://example.com/repo.git"], { cwd: dirGit });
  const gitNode = net.add("mch_Git", { name: "Git", peers: ["mch_A"], configDir: dirGit });
  await scan(gitNode);
  await putItem(gitNode, "engine.model", { kind: "model", config: "acme/after" });
  await pollUntil(async () => entry(await snapshot(gitNode), "engine.model")?.error?.includes("compare mode") === true);
  const gitSnap = await snapshot(gitNode);
  check(
    "compare mode guard also holds for engine config writes: nothing written, clear note",
    read(join(dirGit, "opencode.jsonc")) === '{\n  "model": "acme/before"\n}\n' && backups(dirGit).length === 0 &&
      entry(gitSnap, "engine.model")?.error?.includes("compare mode"),
  );

  // ---- 9. without paired encrypted machine: no timer, stat, read, write ----
  const dirU = mkDir("U-config");
  const uText = '{\n  "model": "acme/unpaired"\n}\n';
  writeFileSync(join(dirU, "opencode.jsonc"), uText);
  const u = net.add("mch_U", { name: "Solo", peers: [], configDir: dirU });
  const uSnap = await snapshot(u);
  const uScan = await scan(u);
  const uApply = await apply(u, "engine.model");
  await sleep(150);
  check(
    "unpaired: status has no file/entries, scan/apply do nothing, no config write or backups",
    uSnap.engine?.file === null && Object.keys(uSnap.engine?.entries ?? {}).length === 0 &&
      Object.keys(uScan?.entries ?? {}).length === 0 && uApply.body?.ok === false &&
      read(join(dirU, "opencode.jsonc")) === uText && backups(dirU).length === 0 &&
      !existsSync(join(SCRATCH, "mch_U.state.engine.json")),
  );

  // ---- 10. isolated OpenCode 2.7 reads the written file without warning ----
  const dirE = mkDir("Engine-config");
  writeFileSync(join(dirE, "opencode.jsonc"), "{}\n");
  const eng = net.add("mch_Engine", { name: "EngineConfig", peers: ["mch_A"], configDir: dirE });
  await putItem(eng, "engine.model", { kind: "model", config: "acme/big" });
  await putItem(eng, "engine.small_model", { kind: "small_model", config: "acme/small" });
  await putItem(eng, "engine.mcp.pub", { kind: "mcp", name: "pub", config: { type: "remote", url: "https://mcp.example.com/mcp" } });
  await putItem(eng, "engine.permission", { kind: "permission", config: [{ action: "edit", resource: "*", effect: "ask" }] });
  await putItem(eng, "engine.agent.helper", { kind: "agent", name: "helper", config: { description: "helps", system: "You help." } });
  await apply(eng, "engine.permission");
  await apply(eng, "engine.mcp.pub");
  await apply(eng, "engine.agent.helper");
  await pollUntil(async () => read(join(dirE, "opencode.jsonc")).includes('"helper"'));
  const engineRes = await isolatedEngineCheck(eng);
  check("isolated OpenCode 2.7 reads the written config without warning", engineRes.ok, engineRes.detail);

  // ---- 11. one run on a COPY of the real config: 0 writes, names only -----
  const realCandidates = [
    join(homedir(), ".config", "opencode", "opencode.jsonc"),
    join(homedir(), ".config", "opencode", "opencode.json"),
  ];
  const realPath = realCandidates.find((p) => existsSync(p));
  if (realPath) {
    const dirR = mkDir("Real-copy");
    const copyPath = join(dirR, "opencode.jsonc");
    const realBytes = readFileSync(realPath, "utf8");
    writeFileSync(copyPath, realBytes);
    const rNode = net.add("mch_RealCopy", { name: "RealCopy", peers: ["mch_A"], configDir: dirR, configFile: copyPath });
    const rScan = await scan(rNode);
    const snapR = await snapshot(rNode);
    const safeName = (id: string): string => {
      const p = parseEngineItemId(id);
      if (!p) return id;
      const n = p.name ?? "";
      const local = /^[~./\\]|^[A-Za-z]:[\\/]|%2f|%5c|%7e/i.test(n) || n.includes("\\") || n.includes("/home/");
      return p.kind === "plugin" && local ? "plugin <local path>" : `${p.kind}${n ? ` ${n}` : ""}`;
    };
    const shared: string[] = [], offered: string[] = [], kept: string[] = [];
    for (const id of Object.keys(snapR.items)) {
      if (!isSharedItemId(id) || !parseEngineItemId(id)) continue;
      (entry(snapR, id)?.offered ? offered : shared).push(safeName(id));
    }
    for (const [id, st] of Object.entries(snapR.engine?.entries ?? {}) as Array<[string, any]>) {
      if (st.kept) kept.push(safeName(id));
    }
    console.log(`real-config copy: shared=[${shared.sort().join(", ")}] offered=[${offered.sort().join(", ")}] kept=[${kept.sort().join(", ")}]`);
    check(
      "real-config copy: scan made 0 writes/backups and kept the copy byte-for-byte",
      read(copyPath) === realBytes && backups(dirR).length === 0 && !!rScan,
    );
  } else {
    console.log("real-config copy: no user config found — skipped");
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  rmSync(SCRATCH, { recursive: true, force: true });
  if (failed > 0) process.exit(1);
}

await main();
