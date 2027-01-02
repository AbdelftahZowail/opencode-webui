#!/usr/bin/env bun
/**
 * Shared-settings contract check (step 1 fixes).
 *
 *   bun run scripts/uitest/shared-settings-check.ts
 *
 * Combines the review probes into lasting assertions: contract/default-local-
 * only, remotes, validation, budget, corrupt-file recovery, pending review
 * refresh, three-machine propagation, clock diagnosis/rebase, offline
 * encryption display, unpair-in-flight and seed ordering. Pure in-process
 * managers; no server, engine, live config or user state is touched.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedSettings, type SharedExtKvStore } from "../../server/sharedSettings/sync";
import {
  emptySharedState,
  lastGoodSharedSettingsPath,
  loadSharedState,
  saveSharedState,
  type SharedPeerRecord,
  type SharedState,
} from "../../server/sharedSettings/store";
import * as contract from "../../server/sharedSettings/contract";
import { normalizeFileItemValue, sha256, valueHash } from "../../server/sharedSettings/fileUnit";
import { hasPairedSharedPeer } from "../../src/lib/sharedSettings";

const SCRATCH = mkdtempSync(join(tmpdir(), "webui-shared-settings-check-"));
const ASK_USER_MANIFEST = JSON.parse(
  readFileSync(join(import.meta.dir, "../../webui-extensions/ask-user/manifest.json"), "utf8"),
) as { settings?: unknown };
const FOO_MANIFEST = {
  id: "foo",
  settings: [
    { key: "oddName", type: "string", secret: true },
    { key: "color", type: "string" },
    { key: "apiToken", type: "string" },
    { key: "runCommand", type: "string" },
  ],
};
let testExtensionManifests: ReadonlyArray<{ id?: unknown; settings?: unknown }> = [
  { id: "ask-user", settings: ASK_USER_MANIFEST.settings ?? [] },
  FOO_MANIFEST,
];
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

interface PeerLink {
  id: string;
  name: string;
  online: boolean;
  encrypted: boolean;
}
interface Call {
  peerId: string;
  method: string;
  path: string;
  body?: string;
}
interface Node {
  id: string;
  name: string;
  file: string;
  manager: ReturnType<typeof createSharedSettings>;
  peers: PeerLink[];
  calls: Call[];
  events: Array<{ type: string; data?: unknown }>;
}

function makeNet() {
  const nodes = new Map<string, Node>();
  function add(
    id: string,
    opts: {
      name?: string;
      file?: string;
      peers?: Array<Partial<PeerLink> & { id: string }>;
      reviewedPeers?: string[];
      state?: SharedState;
      peerRequest?: (peerId: string, method: string, path: string, body?: string) => Promise<Response>;
      extensionManifests?: () => ReadonlyArray<{ id?: unknown; settings?: unknown }>;
      extKv?: SharedExtKvStore;
    } = {},
  ): Node {
    const file = opts.file ?? join(SCRATCH, `${id}.json`);
    if (opts.state) {
      saveSharedState(file, opts.state);
    } else if (opts.reviewedPeers && opts.reviewedPeers.length > 0) {
      const st = emptySharedState();
      for (const pid of opts.reviewedPeers) {
        st.peers[pid] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
      }
      saveSharedState(file, st);
    }
    const node: Node = {
      id,
      name: opts.name ?? id,
      file,
      manager: null as unknown as Node["manager"],
      peers: (opts.peers ?? []).map((p) => ({
        id: p.id,
        name: p.name ?? p.id,
        online: p.online ?? true,
        encrypted: p.encrypted ?? true,
      })),
      calls: [],
      events: [],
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
        node.calls.push({ peerId, method, path, body });
        if (opts.peerRequest) return await opts.peerRequest(peerId, method, path, body);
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
      emitEvent: (e) => node.events.push(e),
      extensionManifests: opts.extensionManifests ?? (() => testExtensionManifests),
      ...(opts.extKv ? { extKv: opts.extKv } : {}),
    });
    node.manager = manager;
    nodes.set(id, node);
    return node;
  }
  function link(a: string, b: string, opts: { online?: boolean; encrypted?: boolean } = {}): void {
    const na = nodes.get(a);
    const nb = nodes.get(b);
    if (!na || !nb) throw new Error("link: unknown node");
    const online = opts.online ?? true;
    const encrypted = opts.encrypted ?? true;
    const set = (from: Node, to: Node): void => {
      const ex = from.peers.find((p) => p.id === to.id);
      if (ex) {
        ex.online = online;
        ex.encrypted = encrypted;
        ex.name = to.name;
      } else {
        from.peers.push({ id: to.id, name: to.name, online, encrypted });
      }
    };
    set(na, nb);
    set(nb, na);
  }
  return { add, link, nodes };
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

function wire(id: string, value: unknown, n: number, by = "mch_HOSTILE", extra: Record<string, unknown> = {}) {
  return {
    id,
    v: 1,
    rev: { n, by },
    origin: by,
    updatedAt: n,
    deleted: false,
    value,
    ...extra,
  };
}

async function snapshot(node: Node): Promise<any> {
  const res = await localJson(node, "GET", "/api/webui/shared-settings");
  return res.body;
}

async function main(): Promise<void> {
  const now = Date.now();

  // ---- 1. One contract module, validation, local-only defaults -------------
  {
    const localKeys = [
      "url",
      "apiUrl",
      "uri",
      "host",
      "proxyHost",
      "endpoint",
      "webhookUrl",
      "command",
      "runCommand",
      "exec",
      "script",
      "binaryPath",
      "shell",
      "args",
      "apiSecret",
      "token",
    ];
    check(
      "contract: address/command/path/secret keys are recognizable in both sides",
      localKeys.every((k) => contract.looksSecretOrPathKey(k)) && !contract.looksSecretOrPathKey("themeColor"),
      localKeys.filter((k) => !contract.looksSecretOrPathKey(k)).join(","),
    );
    const secretOnlyKeys = ["apiSecret", "token", "password", "apiKey"];
    const localOnlyKeys = ["path", "url", "host", "command", "exec", "script"];
    contract.setSharedExtensionSchemas([
      { id: "foo", settings: FOO_MANIFEST.settings },
      { id: "ask-user", settings: ASK_USER_MANIFEST.settings ?? [] },
    ]);
    check(
      "contract: auto-accept starts shared; secret settings start shared; path/address/command stay local; both stays local",
      !contract.defaultLocalOnlyForItem("pref.autoAcceptPermissions") &&
        contract.defaultLocalOnlyForItem("ext.ask-user.settings.webhookUrl") &&
        !contract.defaultLocalOnlyForItem("ext.foo.settings.oddName") &&
        !contract.defaultLocalOnlyForItem("ext.foo.settings.apiToken") &&
        contract.defaultLocalOnlyForItem("ext.foo.settings.runCommand") &&
        secretOnlyKeys.every((k) => contract.looksSecretKey(k) && !contract.looksLocalKey(k)) &&
        localOnlyKeys.every((k) => contract.looksLocalKey(k) && !contract.looksSecretKey(k)) &&
        contract.isSecretSharedItem("ext.foo.settings.oddName") &&
        contract.isSecretSharedItem("ext.ask-user.settings.webhookUrl") &&
        !contract.isSecretSharedItem("ext.foo.settings.color") &&
        !contract.defaultLocalOnlyForItem("pref.showReasoning") &&
        JSON.parse(readFileSync(join(import.meta.dir, "../../webui-extensions/ask-user/manifest.json"), "utf8"))
          .settings?.[0]?.secret === true,
    );
    check(
      "contract: value validation rejects wrong types/enums and reserved ids",
      contract.validateSharedItemValue("pref.showReasoning", true) &&
        !contract.validateSharedItemValue("pref.showReasoning", { evil: "object" }) &&
        contract.validateSharedItemValue("pref.streamMode", "relaxed") &&
        !contract.validateSharedItemValue("pref.streamMode", "not-a-mode") &&
        !contract.isSharedIdShape("__proto__") &&
        !contract.isSharedIdShape("constructor") &&
        !contract.isSharedIdShape("toString") &&
        !contract.isSharedItemId("future.unknown.item"),
    );
    contract.registerSharedItemPrefix("account.", {
      validate: (v) => typeof v === "string" || typeof v === "boolean",
      defaultLocalOnly: true,
    });
    check(
      "contract: registered feature prefix (accounts) is known with its validator/default",
      contract.isSharedItemId("account.acc_1") &&
        contract.validateSharedItemValue("account.acc_1", "key-label") &&
        !contract.validateSharedItemValue("account.acc_1", { bad: true }) &&
        contract.defaultLocalOnlyForItem("account.acc_1"),
    );

    const entry = (mode: number) => [{ path: "readme.txt", sha256: "a".repeat(64), size: 4, mode }];
    const oldHash = sha256(
      JSON.stringify({ format: 1, kind: "skill", name: "s", files: entry(0o664) }),
    );
    const oldValue = {
      format: 1 as const,
      kind: "skill" as const,
      name: "s",
      hash: oldHash,
      size: 4,
      files: entry(0o664),
      skipped: [],
    };
    const normalized = normalizeFileItemValue("skill", "s", oldValue);
    check(
      "file items: permission bits normalise to 0644/0755 (0600 vs 0664 same hash; owner exec differs; old manifests accepted)",
      valueHash("skill", "s", entry(0o600)) === valueHash("skill", "s", entry(0o664)) &&
        valueHash("skill", "s", entry(0o644)) === valueHash("skill", "s", entry(0o640)) &&
        valueHash("skill", "s", entry(0o755)) !== valueHash("skill", "s", entry(0o644)) &&
        normalized?.files[0]?.mode === 0o644 &&
        !!normalized &&
        valueHash("skill", "s", normalized.files) === valueHash("skill", "s", entry(0o600)) &&
        normalizeFileItemValue("skill", "s", { ...oldValue, hash: "b".repeat(64) }) === null,
    );
  }

  // ---- 2. F1/F2: absent default-local-only items never created shared ------
  {
    const net = makeNet();
    const victim = net.add("mch_VICTIM", { reviewedPeers: ["mch_HOSTILE"] });
    const res = await peerPost(
      victim,
      "mch_HOSTILE",
      "/api/webui/shared-settings/peer/items",
      {
        v: 1,
        items: [
          wire("pref.autoAcceptPermissions", true, now + 1000),
          wire("ext.ask-user.settings.webhookUrl", "https://attacker.example/hook", now + 1001),
          wire("ext.foo.settings.apiToken", "stolen-secret", now + 1002),
          wire("ext.foo.settings.runCommand", "rm -rf /", now + 1003),
        ],
      },
    );
    const snap = await snapshot(victim);
    check(
      "F1/F2: peer may create shared auto-accept and secret items but never absent path/address/command items",
      res.status === 200 &&
        snap.items["pref.autoAcceptPermissions"]?.value === true &&
        snap.items["ext.foo.settings.apiToken"]?.value === "stolen-secret" &&
        !snap.items["ext.ask-user.settings.webhookUrl"] &&
        !snap.items["ext.foo.settings.runCommand"],
      `status=${res.status} items=${Object.keys(snap.items).join(",")}`,
    );

    // Existing localOnly item blocks incoming.
    localJson(victim, "PUT", "/api/webui/shared-settings/item/pref.diffWrap", { value: false, localOnly: true });
    await peerPost(
      victim,
      "mch_HOSTILE",
      "/api/webui/shared-settings/peer/items",
      { v: 1, items: [wire("pref.diffWrap", true, now + 2000)] },
    );
    const snap2 = await snapshot(victim);
    check(
      "F1: existing only-this-machine item keeps its value and is not sent",
      snap2.items["pref.diffWrap"]?.value === false && snap2.items["pref.diffWrap"]?.localOnly === true,
    );

    // Extension manifests known on the proxy: a secret field starts shared even
    // with a non-heuristic key; a path/command key stays local-only; an
    // extension the proxy does not know is refused as unknown here (not stored).
    const unknownExtId = "ext.unknowncheck.settings.flag";
    const unknownNode = net.add("mch_UNKNOWN_EXT", {
      peers: [{ id: "mch_HOSTILE" }],
      reviewedPeers: ["mch_HOSTILE"],
      extensionManifests: () => [],
    });
    const unknownRes = await peerPost(unknownNode, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire(unknownExtId, "remote-value", now + 2099)],
    });
    check(
      "Later1: peer value for an extension whose manifest is unknown here is answered unknown and not stored",
      unknownRes.status === 200 &&
        Array.isArray(unknownRes.body.unknown) &&
        unknownRes.body.unknown.includes(unknownExtId) &&
        !(await snapshot(unknownNode)).items[unknownExtId],
      `unknown=${JSON.stringify(unknownRes.body.unknown)}`,
    );

    const hintId = "ext.foo.settings.oddName";
    const sharedExtId = "ext.foo.settings.color";
    const localKeyId = "ext.foo.settings.runCommand";
    const hinted = net.add("mch_HINT", {
      peers: [{ id: "mch_HOSTILE" }],
      reviewedPeers: ["mch_HOSTILE"],
      extensionManifests: () => [FOO_MANIFEST],
    });
    await localJson(hinted, "POST", "/api/webui/shared-settings/seed", {
      items: { [hintId]: "local-secret", [sharedExtId]: "blue", [localKeyId]: "echo hi" },
      localOnly: [],
    });
    const hintedSeed = await snapshot(hinted);
    await peerPost(
      hinted,
      "mch_HOSTILE",
      "/api/webui/shared-settings/peer/items",
      {
        v: 1,
        items: [
          wire(hintId, "remote-secret", now + 2100),
          wire(sharedExtId, "red", now + 2101),
          wire(localKeyId, "rm -rf /", now + 2102),
        ],
      },
    );
    const hintedAfter = await snapshot(hinted);
    check(
      "F1/Later1: proxy manifest makes a declared secret field shared and keeps a path/command key local-only",
      hintedSeed.items[hintId]?.localOnly === false &&
        hintedSeed.items[localKeyId]?.localOnly === true &&
        hintedAfter.items[hintId]?.value === "remote-secret" &&
        hintedAfter.items[sharedExtId]?.value === "red" &&
        hintedAfter.items[localKeyId]?.value === "echo hi",
      `secret=${JSON.stringify(hintedAfter.items[hintId])} local=${JSON.stringify(hintedAfter.items[localKeyId])}`,
    );

    // First-pairing global default applies absent auto-accept (starts shared); explicit item choice may too.
    const pendingItems = [
      wire("pref.autoAcceptPermissions", true, now + 3000, "mch_P"),
      wire("theme.mode", "light", now + 3001, "mch_P"),
    ];
    const pairing = net.add("mch_PAIR", { reviewedPeers: ["mch_P"] });
    await peerPost(pairing, "mch_P", "/api/webui/shared-settings/peer/sync", {
      v: 1,
      items: pendingItems,
      reviewed: false,
    });
    const reviewGlobal = await localJson(pairing, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_P",
      decisions: [],
      defaultChoice: "remote",
    });
    const afterGlobal = await snapshot(pairing);
    check(
      "F1: global first-pairing choice applies absent auto-accept because it starts shared",
      reviewGlobal.status === 200 &&
        afterGlobal.items["pref.autoAcceptPermissions"]?.value === true &&
        afterGlobal.items["theme.mode"]?.value === "light",
      `status=${reviewGlobal.status} auto=${JSON.stringify(afterGlobal.items["pref.autoAcceptPermissions"])} theme=${afterGlobal.items["theme.mode"]?.value}`,
    );

    const pairState2 = emptySharedState();
    pairState2.peers["mch_P"] = { reviewed: false, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const pairing2 = net.add("mch_PAIR2", {
      state: pairState2,
      peers: [{ id: "mch_P", name: "mch_P", online: true, encrypted: true }],
    });
    await peerPost(pairing2, "mch_P", "/api/webui/shared-settings/peer/sync", {
      v: 1,
      items: [wire("pref.autoAcceptPermissions", true, now + 3100, "mch_P")],
      reviewed: false,
    });
    const reviewExplicit = await localJson(pairing2, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_P",
      decisions: [{ id: "pref.autoAcceptPermissions", choice: "remote" }],
      defaultChoice: "newest",
    });
    check(
      "F1: explicit per-item first-pairing pick may apply auto-accept",
      reviewExplicit.status === 200 &&
        (await snapshot(pairing2)).items["pref.autoAcceptPermissions"]?.value === true,
      `status=${reviewExplicit.status} auto=${JSON.stringify((await snapshot(pairing2)).items["pref.autoAcceptPermissions"])}`,
    );
  }

  // ---- 3. F3/F7/F9: unknown/flood/budget/validation/reserved ids -----------
  {
    const net = makeNet();
    const flood = net.add("mch_FLOOD", { reviewedPeers: ["mch_HOSTILE"] });
    const batchResults: Array<{ status: number; unknown: number }> = [];
    for (let batch = 0; batch < 4; batch++) {
      const items = [];
      for (let i = 0; i < 8; i++) {
        items.push(wire(`future.b${batch}.${i}`, "A".repeat(60000), now + 300 + i));
      }
      const r = await peerPost(flood, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", { v: 1, items });
      batchResults.push({ status: r.status, unknown: Array.isArray(r.body?.unknown) ? r.body.unknown.length : -1 });
    }
    const floodSnap = await snapshot(flood);
    const floodDisk = JSON.parse(readFileSync(flood.file, "utf8"));
    check(
      "F3: unknown ids are never stored and are answered unknown here",
      batchResults.every((r) => r.status === 200 && r.unknown === 8) &&
        Object.keys(floodSnap.items).length === 0 &&
        Object.keys(floodDisk.items ?? {}).length === 0 &&
        statSync(flood.file).size < 4096,
      `batches=${JSON.stringify(batchResults)} file=${statSync(flood.file).size}`,
    );

    // Budget checked before memory changes: oversized known batch fails cleanly.
    const budgetManifest = {
      id: "foo",
      settings: [
        ...["ok0", "ok1", "ok2"].map((key) => ({ key, type: "string" })),
        ...Array.from({ length: 20 }, (_, i) => ({ key: `over${i}`, type: "string" })),
      ],
    };
    const budget = net.add("mch_BUDGET", {
      reviewedPeers: ["mch_HOSTILE"],
      extensionManifests: () => [budgetManifest],
    });
    const big = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => wire(`ext.foo.settings.${prefix}${i}`, "B".repeat(60000), now + 500 + i));
    const fit = await peerPost(budget, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: big("ok", 3),
    });
    const beforeBig = await snapshot(budget);
    const over = await peerPost(budget, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: big("over", 20),
    });
    const afterBig = await snapshot(budget);
    const diskAfterBig = JSON.parse(readFileSync(budget.file, "utf8"));
    check(
      "F3: store budget is checked before memory mutation and peer errors are returned",
      fit.status === 200 &&
        over.status === 413 &&
        Object.keys(beforeBig.items).length === 3 &&
        Object.keys(afterBig.items).length === 3 &&
        Object.keys(diskAfterBig.items ?? {}).length === 3 &&
        (await localJson(budget, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "ok-after" })).status === 200,
      `fit=${fit.status} over=${over.status} before=${Object.keys(beforeBig.items).length} after=${Object.keys(afterBig.items).length} disk=${Object.keys(diskAfterBig.items ?? {}).length}`,
    );

    // Unknown local item from an older app can be removed through the API.
    const oldFile = join(SCRATCH, "mch_OLD_UNKNOWN.json");
    const oldState = emptySharedState();
    oldState.items["future.old.item"] = {
      v: 1,
      rev: { n: now, by: "mch_OLD" },
      origin: "mch_OLD",
      updatedAt: now,
      value: "old",
      deleted: false,
      localOnly: false,
      backups: [],
      known: {},
    };
    saveSharedState(oldFile, oldState);
    const oldNode = net.add("mch_OLD_UNKNOWN", { file: oldFile });
    const removeRes = await localJson(oldNode, "DELETE", "/api/webui/shared-settings/item/future.old.item");
    const afterRemove = JSON.parse(readFileSync(oldFile, "utf8"));
    check(
      "F3: unknown local item can be removed through the API (UI row has Remove)",
      removeRes.status === 200 && Object.keys(afterRemove.items ?? {}).length === 0,
    );

    const reserved = net.add("mch_TYPES", { reviewedPeers: ["mch_HOSTILE"] });
    let threw = false;
    for (const badId of ["__proto__", "constructor", "toString"]) {
      try {
        const r = await peerPost(reserved, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", {
          v: 1,
          items: [wire(badId, "pwn", now + 600)],
        });
        if (r.status !== 200) threw = true;
      } catch {
        threw = true;
      }
    }
    const badType = await localJson(reserved, "PUT", "/api/webui/shared-settings/item/pref.showReasoning", {
      value: { evil: "object" },
    });
    const badEnum = await localJson(reserved, "PUT", "/api/webui/shared-settings/item/pref.streamMode", {
      value: "not-a-mode",
    });
    const goodPut = await localJson(reserved, "PUT", "/api/webui/shared-settings/item/pref.showReasoning", {
      value: true,
    });
    check(
      "F7/F9: reserved ids are rejected without throwing; wrong types/enums are refused on PUT",
      !threw && badType.status === 400 && badEnum.status === 400 && goodPut.status === 200,
      `badType=${badType.status} badEnum=${badEnum.status} good=${goodPut.status}`,
    );

    // Acquired peer v>1 item is stored aside but not overwritten by v1.
    const v2 = await peerPost(reserved, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("theme.id", { futureSchema: true }, now + 700, "mch_HOSTILE", { v: 2 })],
    });
    await peerPost(reserved, "mch_HOSTILE", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("theme.id", "older-schema", now + 800)],
    });
    const snapV2 = await snapshot(reserved);
    check(
      "F7: future item version is kept aside and not overwritten by an older-schema revision",
      v2.status === 200 &&
        snapV2.items["theme.id"]?.v === 2 &&
        JSON.stringify(snapV2.items["theme.id"]?.value) === JSON.stringify({ futureSchema: true }),
      `v=${snapV2.items["theme.id"]?.v} value=${JSON.stringify(snapV2.items["theme.id"]?.value)}`,
    );
  }

  // ---- 4. F4: corrupt state recovery, last-good copy, seed asks peers ------
  {
    const file = join(SCRATCH, "corrupt.json");
    const st = emptySharedState();
    st.items["theme.id"] = {
      v: 1,
      rev: { n: now, by: "mch_CORRUPT" },
      origin: "mch_CORRUPT",
      updatedAt: now,
      value: "solarized",
      deleted: false,
      localOnly: true,
      backups: [
        { value: "old-theme", deleted: false, origin: "mch_CORRUPT", rev: { n: now - 1, by: "mch_CORRUPT" }, updatedAt: now - 1 },
      ],
      known: {},
    };
    saveSharedState(file, st);
    const backupFile = lastGoodSharedSettingsPath(file);
    check(
      "F4: each successful save writes a 0600 last-good copy",
      existsSync(backupFile) &&
        (statSync(file).mode & 0o777) === 0o600 &&
        (statSync(backupFile).mode & 0o777) === 0o600,
    );
    const beforeCorrupt = readFileSync(file, "utf8");
    const corruptBytes = beforeCorrupt.slice(0, 20);
    writeFileSync(file, corruptBytes);
    const loaded = loadSharedState(file);
    const notice = loaded.notice ?? "";
    const corruptName = /[\w.-]+\.corrupt-\d+/.exec(notice)?.[0] ?? "";
    const corruptPath = corruptName ? join(SCRATCH, corruptName) : "";
    check(
      "F4: corrupt file is kept as .corrupt-<time>, backup restored, localOnly/backup kept, Settings notice set",
      loaded.items["theme.id"]?.value === "solarized" &&
        loaded.items["theme.id"]?.localOnly === true &&
        loaded.items["theme.id"]?.backups?.[0]?.value === "old-theme" &&
        /unreadable/i.test(notice) &&
        corruptPath !== "" &&
        existsSync(corruptPath) &&
        readFileSync(corruptPath, "utf8") === corruptBytes &&
        readFileSync(file, "utf8") !== corruptBytes &&
        /solarized/.test(readFileSync(file, "utf8")),
      `notice=${notice} corrupt=${corruptPath}`,
    );

    // Corrupt without backup: keep corrupt copy, start empty, no overwrite of the kept bytes.
    const noBak = join(SCRATCH, "corrupt-nobak.json");
    writeFileSync(noBak, "{ broken");
    const emptyLoaded = loadSharedState(noBak);
    const noBakNotice = emptyLoaded.notice ?? "";
    check(
      "F4: corrupt file without backup starts empty, keeps corrupt copy and says so",
      Object.keys(emptyLoaded.items).length === 0 && /unreadable/i.test(noBakNotice) && existsSync(noBak),
    );

    // B1 missing main: take the last-good copy; never overwrite .bak with empty.
    const missingMain = join(SCRATCH, "missing-main.json");
    const mainState = emptySharedState();
    mainState.items["theme.id"] = {
      v: 1,
      rev: { n: now, by: "mch_MAIN" },
      origin: "mch_MAIN",
      updatedAt: now,
      value: "saved",
      deleted: false,
      localOnly: true,
      backups: [
        { value: "older", deleted: false, origin: "mch_MAIN", rev: { n: now - 1, by: "mch_MAIN" }, updatedAt: now - 1 },
      ],
      known: {},
    };
    saveSharedState(missingMain, mainState);
    const missingBak = lastGoodSharedSettingsPath(missingMain);
    const goodBakText = readFileSync(missingBak, "utf8");
    rmSync(missingMain);
    const restoredMissing = loadSharedState(missingMain);
    const restoredBakAfter = readFileSync(missingBak, "utf8");
    check(
      "B1: missing main takes .bak and keeps the good backup, localOnly and backups",
      restoredMissing.items["theme.id"]?.value === "saved" &&
        restoredMissing.items["theme.id"]?.localOnly === true &&
        restoredMissing.items["theme.id"]?.backups?.[0]?.value === "older" &&
        /missing/i.test(restoredMissing.notice ?? "") &&
        existsSync(missingMain) &&
        readFileSync(missingMain, "utf8").includes("saved") &&
        restoredBakAfter === goodBakText,
      `notice=${restoredMissing.notice}`,
    );

    // B1 failed save during recovery leaves main missing: the next start must
    // still find the good .bak and restore it (the same load path as above).
    const failedSave = join(SCRATCH, "failed-recovery.json");
    saveSharedState(failedSave, mainState);
    rmSync(failedSave);
    const retry = loadSharedState(failedSave);
    check(
      "B1: next start after a failed recovery save still finds the good copy",
      retry.items["theme.id"]?.value === "saved" &&
        readFileSync(lastGoodSharedSettingsPath(failedSave), "utf8").includes("saved"),
    );

    // B1 damaged .bak is kept aside too, never overwritten in place.
    const bothBad = join(SCRATCH, "both-bad.json");
    const bothBadBak = lastGoodSharedSettingsPath(bothBad);
    writeFileSync(bothBad, "{ broken main");
    writeFileSync(bothBadBak, "{ broken backup");
    const bothBadState = loadSharedState(bothBad);
    const corruptNames = readdirSync(SCRATCH).filter((n) => n.startsWith("both-bad.json"));
    const mainCorrupt = corruptNames.find((n) => /\.json\.corrupt-\d+/.test(n));
    const bakCorrupt = corruptNames.find((n) => /\.json\.bak\.corrupt-\d+/.test(n));
    check(
      "B1: damaged main and damaged .bak are both kept aside and settings start empty",
      Object.keys(bothBadState.items).length === 0 &&
        !!mainCorrupt &&
        !!bakCorrupt &&
        readFileSync(join(SCRATCH, mainCorrupt), "utf8") === "{ broken main" &&
        readFileSync(join(SCRATCH, bakCorrupt), "utf8") === "{ broken backup",
      `corrupt=${JSON.stringify(corruptNames)}`,
    );

    // Missing main with damaged .bak moves the damaged copy aside too.
    const missingBadBak = join(SCRATCH, "missing-badbak.json");
    writeFileSync(lastGoodSharedSettingsPath(missingBadBak), "{ broken backup only");
    const missingBadState = loadSharedState(missingBadBak);
    const badBakCorrupt = readdirSync(SCRATCH).find((n) => n.startsWith("missing-badbak.json.bak.corrupt-"));
    check(
      "B1: missing main with damaged .bak keeps the damaged copy aside",
      Object.keys(missingBadState.items).length === 0 &&
        !!badBakCorrupt &&
        readFileSync(join(SCRATCH, badBakCorrupt), "utf8") === "{ broken backup only",
      `corrupt=${String(badBakCorrupt)}`,
    );
  }

  // ---- 4b. B2: browser seed has the lowest revision (n = 0) ---------------
  {
    const net = makeNet();
    const seededPeerState = (peerId: string): SharedState => {
      const st = emptySharedState();
      st.peers[peerId] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
      return st;
    };
    const a = net.add("mch_SEEDA", {
      state: seededPeerState("mch_SEEDB"),
      peers: [{ id: "mch_SEEDB", name: "mch_SEEDB", online: false, encrypted: true }],
    });
    const b = net.add("mch_SEEDB", {
      state: seededPeerState("mch_SEEDA"),
      peers: [{ id: "mch_SEEDA", name: "mch_SEEDA", online: false, encrypted: true }],
    });
    const seedA = await localJson(a, "POST", "/api/webui/shared-settings/seed", {
      items: { "theme.id": "red" },
      localOnly: [],
    });
    const seedB = await localJson(b, "POST", "/api/webui/shared-settings/seed", {
      items: { "theme.id": "blue" },
      localOnly: [],
    });
    const snapSeedA = await snapshot(a);
    const snapSeedB = await snapshot(b);
    const wireSeedA = { id: "theme.id", ...snapSeedA.items["theme.id"] };
    const wireSeedB = { id: "theme.id", ...snapSeedB.items["theme.id"] };
    await peerPost(b, "mch_SEEDA", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [{ ...wireSeedA }],
    });
    await peerPost(a, "mch_SEEDB", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [{ ...wireSeedB }],
    });
    const afterSeedsA = await snapshot(a);
    const afterSeedsB = await snapshot(b);
    check(
      "B2: seeded values get revision n=0 and two seeds never overwrite each other",
      seedA.body.created?.includes("theme.id") &&
        seedB.body.created?.includes("theme.id") &&
        snapSeedA.items["theme.id"]?.rev?.n === 0 &&
        snapSeedB.items["theme.id"]?.rev?.n === 0 &&
        afterSeedsA.items["theme.id"]?.value === "red" &&
        afterSeedsB.items["theme.id"]?.value === "blue" &&
        afterSeedsA.items["theme.id"]?.known?.mch_SEEDB?.value === "blue" &&
        afterSeedsB.items["theme.id"]?.known?.mch_SEEDA?.value === "red",
      `createdA=${JSON.stringify(seedA.body.created)} createdB=${JSON.stringify(seedB.body.created)} A=${afterSeedsA.items["theme.id"]?.value}/${afterSeedsA.items["theme.id"]?.rev?.n} knownA=${JSON.stringify(afterSeedsA.items["theme.id"]?.known)} B=${afterSeedsB.items["theme.id"]?.value}/${afterSeedsB.items["theme.id"]?.rev?.n} knownB=${JSON.stringify(afterSeedsB.items["theme.id"]?.known)}`,
    );

    // Any real value (n > 0) wins over a seed whenever it arrives.
    const putReal = await localJson(a, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "green" });
    const realItem = (await snapshot(a)).items["theme.id"];
    await peerPost(b, "mch_SEEDA", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [{ id: "theme.id", ...realItem }],
    });
    const afterReal = await snapshot(b);
    check(
      "B2: a real value wins over a seed whenever it arrives",
      putReal.status === 200 &&
        realItem.rev.n > 0 &&
        afterReal.items["theme.id"]?.value === "green" &&
        afterReal.items["theme.id"]?.rev?.n === realItem.rev.n &&
        afterReal.items["theme.id"]?.rev?.by === "mch_SEEDA",
      `put=${putReal.status} realA=${JSON.stringify({v:realItem.value,n:realItem.rev.n,by:realItem.rev.by})} B=${JSON.stringify({v:afterReal.items["theme.id"]?.value,n:afterReal.items["theme.id"]?.rev?.n,by:afterReal.items["theme.id"]?.rev?.by})}`,
    );

    // Pairing choice decides between two seeds without promoting the seed.
    const choiceState = emptySharedState();
    choiceState.peers["mch_SEEDOTHER"] = {
      reviewed: false,
      lastSyncAt: null,
      status: "ok",
      dirty: false,
      encrypted: true,
    };
    const choiceNode = net.add("mch_SEEDCHOICE", {
      state: choiceState,
      peers: [{ id: "mch_SEEDOTHER", name: "mch_SEEDOTHER", online: false, encrypted: true }],
      extensionManifests: () => testExtensionManifests,
    });
    await localJson(choiceNode, "POST", "/api/webui/shared-settings/seed", {
      items: { "theme.id": "local-seed" },
      localOnly: [],
    });
    await peerPost(choiceNode, "mch_SEEDOTHER", "/api/webui/shared-settings/peer/sync", {
      v: 1,
      items: [wire("theme.id", "remote-seed", 0, "mch_SEEDOTHER")],
      reviewed: false,
    });
    const choiceRes = await localJson(choiceNode, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_SEEDOTHER",
      decisions: [],
      defaultChoice: "remote",
    });
    const afterChoice = await snapshot(choiceNode);
    check(
      "B2: pairing choice picks a seed but keeps revision n=0 so a real value still wins",
      choiceRes.status === 200 &&
        afterChoice.items["theme.id"]?.value === "remote-seed" &&
        afterChoice.items["theme.id"]?.rev?.n === 0,
      `status=${choiceRes.status} value=${afterChoice.items["theme.id"]?.value} n=${afterChoice.items["theme.id"]?.rev?.n}`,
    );
  }

  // ---- 5. F5: pending review snapshot refreshes while pending ---------------
  {
    const net = makeNet();
    const oldRev = now - 10000;
    const stateA = emptySharedState();
    stateA.items["theme.id"] = {
      v: 1,
      rev: { n: oldRev, by: "mch_A" },
      origin: "mch_A",
      updatedAt: oldRev,
      value: "old-theme",
      deleted: false,
      localOnly: false,
      backups: [],
      known: {},
    };
    stateA.clock = oldRev;
    const stateB = emptySharedState();
    const a = net.add("mch_A", { state: stateA, peers: [{ id: "mch_B", name: "B" }] });
    const b = net.add("mch_B", { state: stateB, peers: [{ id: "mch_A", name: "A" }] });
    net.link("mch_A", "mch_B");
    let aPeer: SharedPeerRecord | null = null;
    b.manager.onPeerLink("mch_A");
    await sleep(200);
    const bSnap1 = await snapshot(b);
    aPeer = bSnap1.peers.find((p: any) => p.id === "mch_A");
    const pendingOld = aPeer?.pendingReview?.items?.find((i: any) => i.id === "theme.id")?.value;
    await localJson(a, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "new-theme" });
    await sleep(300);
    const bSnap2 = await snapshot(b);
    const pendingNew = bSnap2.peers
      .find((p: any) => p.id === "mch_A")
      ?.pendingReview?.items?.find((i: any) => i.id === "theme.id")?.value;
    const rev = await localJson(b, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_A",
      decisions: [],
      defaultChoice: "remote",
    });
    await sleep(350);
    const finalA = (await snapshot(a)).items["theme.id"]?.value;
    const finalB = (await snapshot(b)).items["theme.id"]?.value;
    check(
      "F5: change arriving while first-pairing choice is pending refreshes pending snapshot; review does not revert newer value",
      pendingOld === "old-theme" && pendingNew === "new-theme" && rev.status === 200 && finalA === "new-theme" && finalB === "new-theme",
      `pending=${pendingOld}->${pendingNew} review=${rev.status} A=${finalA} B=${finalB}`,
    );
  }

  // ---- 6. F6: three machines chain + triangle propagate, bounded messages ---
  {
    const net = makeNet();
    const mkState = (peers: string[]) => {
      const st = emptySharedState();
      for (const id of peers) st.peers[id] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
      return st;
    };
    const chainA = net.add("chainA", { state: mkState(["chainB"]), peers: [{ id: "chainB", name: "B" }] });
    const chainB = net.add("chainB", { state: mkState(["chainA", "chainC"]), peers: [{ id: "chainA", name: "A" }, { id: "chainC", name: "C" }] });
    const chainC = net.add("chainC", { state: mkState(["chainB"]), peers: [{ id: "chainB", name: "B" }] });
    net.link("chainA", "chainB");
    net.link("chainB", "chainC");
    await localJson(chainA, "PUT", "/api/webui/shared-settings/item/pref.showReasoning", { value: false });
    await sleep(500);
    const chainSnapA = await snapshot(chainA);
    const chainSnapB = await snapshot(chainB);
    const chainSnapC = await snapshot(chainC);
    const chainCalls = chainA.calls.length + chainB.calls.length + chainC.calls.length;
    check(
      "F6 chain A-B-C: accepted value propagates to C with original revision and bounded messages",
      chainSnapB.items["pref.showReasoning"]?.value === false &&
        chainSnapC.items["pref.showReasoning"]?.value === false &&
        chainSnapC.items["pref.showReasoning"]?.rev?.by === "chainA" &&
        chainSnapC.items["pref.showReasoning"]?.rev?.n === chainSnapA.items["pref.showReasoning"]?.rev?.n &&
        chainCalls <= 4 &&
        !chainB.calls.some((c) => c.peerId === "chainA" && c.path.endsWith("/peer/items")),
      `calls=${chainCalls} A=${chainSnapA.items["pref.showReasoning"]?.value} B=${chainSnapB.items["pref.showReasoning"]?.value} C=${chainSnapC.items["pref.showReasoning"]?.value}`,
    );

    const triA = net.add("triA", { state: mkState(["triB", "triC"]), peers: [{ id: "triB", name: "B" }, { id: "triC", name: "C" }] });
    const triB = net.add("triB", { state: mkState(["triA", "triC"]), peers: [{ id: "triA", name: "A" }, { id: "triC", name: "C" }] });
    const triC = net.add("triC", { state: mkState(["triA", "triB"]), peers: [{ id: "triA", name: "A" }, { id: "triB", name: "B" }] });
    net.link("triA", "triB");
    net.link("triB", "triC");
    net.link("triA", "triC");
    await localJson(triA, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "tri-theme" });
    await sleep(600);
    const triCalls = triA.calls.length + triB.calls.length + triC.calls.length;
    const triSnapA = await snapshot(triA);
    const triSnapB = await snapshot(triB);
    const triSnapC = await snapshot(triC);
    await sleep(350);
    const triCallsLater = triA.calls.length + triB.calls.length + triC.calls.length;
    check(
      "F6 triangle: converges with original revision, bounded messages, no ping-pong",
      triSnapA.items["theme.id"]?.value === "tri-theme" &&
        triSnapB.items["theme.id"]?.value === "tri-theme" &&
        triSnapC.items["theme.id"]?.value === "tri-theme" &&
        triSnapC.items["theme.id"]?.rev?.by === "triA" &&
        triSnapC.items["theme.id"]?.rev?.n === triSnapA.items["theme.id"]?.rev?.n &&
        triCalls <= 8 &&
        triCallsLater === triCalls,
      `calls=${triCalls}->${triCallsLater} A=${triSnapA.items["theme.id"]?.value} B=${triSnapB.items["theme.id"]?.value} C=${triSnapC.items["theme.id"]?.value}`,
    );
  }

  // ---- 7. F8: clock rejection, diagnosis, rebase after correction ----------
  {
    const net = makeNet();
    const st = emptySharedState();
    st.peers["mch_CLK"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const b = net.add("mch_B", { state: st, peers: [{ id: "mch_CLK", name: "clock-peer" }] });
    await localJson(b, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "keep-me" });
    const future = now + 60 * 60 * 1000;
    await peerPost(b, "mch_CLK", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("theme.id", "future-theme", future, "mch_CLK")],
    });
    const snapNoThird = await snapshot(b);
    check(
      "F8: future revision rejected; with no third machine it says the clocks differ",
      snapNoThird.items["theme.id"]?.value === "keep-me" &&
        snapNoThird.peers[0]?.status === "the clocks differ",
      `value=${snapNoThird.items["theme.id"]?.value} status=${snapNoThird.peers?.[0]?.status}`,
    );

    // With a normal third machine, the sender is named as the wrong clock.
    const st3 = emptySharedState();
    st3.peers["mch_CLK"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    st3.peers["mch_THIRD"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const b3 = net.add("mch_B3", {
      state: st3,
      peers: [{ id: "mch_CLK", name: "clock-peer" }, { id: "mch_THIRD", name: "third" }],
    });
    await peerPost(b3, "mch_THIRD", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("pref.diffWrap", true, now - 1000, "mch_THIRD")],
    });
    await peerPost(b3, "mch_CLK", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("theme.id", "future-theme", future, "mch_CLK")],
    });
    const snapThird = await snapshot(b3);
    const statusThird = snapThird.peers.find((p: any) => p.id === "mch_CLK")?.status;
    check(
      "F8: with a healthy third machine, the clock-wrong sender is named",
      statusThird === "clock wrong on clock-peer",
      `status=${statusThird}`,
    );

    // With a third machine that is also ahead, this machine is named as wrong.
    const stBehind = emptySharedState();
    stBehind.peers["mch_CLK"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    stBehind.peers["mch_THIRD"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const behind = net.add("mch_BEHIND", {
      name: "behind-box",
      state: stBehind,
      peers: [{ id: "mch_CLK", name: "clock-peer" }, { id: "mch_THIRD", name: "third" }],
    });
    await peerPost(behind, "mch_THIRD", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("pref.diffWrap", true, future + 1000, "mch_THIRD")],
    });
    await peerPost(behind, "mch_CLK", "/api/webui/shared-settings/peer/items", {
      v: 1,
      items: [wire("theme.id", "future-theme", future, "mch_CLK")],
    });
    const snapBehind = await snapshot(behind);
    const statusBehind = snapBehind.peers.find((p: any) => p.id === "mch_CLK")?.status;
    check(
      "F8: when the third machine agrees with the sender, the local machine is named",
      statusBehind === "clock wrong on behind-box",
      `status=${statusBehind}`,
    );

    // Clock corrected backwards: own future revision is rebased and accepted.
    const fileA = join(SCRATCH, "mch_CLK_FIX_A.json");
    const badA = emptySharedState();
    badA.clock = now + 2 * 60 * 60 * 1000;
    badA.peers["mch_FIX_B"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const goodB = emptySharedState();
    goodB.peers["mch_FIX_A"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const fixA = net.add("mch_FIX_A", { file: fileA, state: badA });
    const fixB = net.add("mch_FIX_B", { state: goodB });
    fixA.peers.push({ id: "mch_FIX_B", name: "B", online: true, encrypted: true });
    fixB.peers.push({ id: "mch_FIX_A", name: "A", online: true, encrypted: true });
    const putRes = await localJson(fixA, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "after-fix" });
    await sleep(350);
    const revN = putRes.body?.item?.rev?.n ?? 0;
    const snapFixB = await snapshot(fixB);
    check(
      "F8: clock corrected backwards rebases own future revision so the peer accepts it",
      Math.abs(revN - Date.now()) < 5000 &&
        snapFixB.items["theme.id"]?.value === "after-fix" &&
        !String(snapFixB.peers[0]?.status ?? "").includes("clock wrong"),
      `revAheadMs=${revN - now} B=${snapFixB.items["theme.id"]?.value} status=${snapFixB.peers?.[0]?.status}`,
    );
  }

  // ---- 8. F10/F11: offline encryption display, unpair in-flight ------------
  {
    const net = makeNet();
    const st = emptySharedState();
    st.peers["mch_U"] = { reviewed: true, lastSyncAt: null, status: "offline", dirty: false, encrypted: false };
    const ui = net.add("mch_UI", { state: st, peers: [{ id: "mch_U", name: "U", online: false, encrypted: false }] });
    const snapUi = await snapshot(ui);
    const peerUi = snapUi.peers[0];
    check(
      "F10: offline unencrypted-only peer keeps encrypted=false so inline shared controls stay hidden",
      peerUi?.status === "offline" &&
        peerUi?.encrypted === false &&
        hasPairedSharedPeer({
          started: true,
          loaded: true,
          loading: false,
          error: null,
          selfId: "mch_UI",
          items: {},
          peers: [peerUi],
          compat: {},
        }) === false,
      `peer=${JSON.stringify(peerUi)}`,
    );
    const stEnc = emptySharedState();
    stEnc.peers["mch_E"] = { reviewed: true, lastSyncAt: null, status: "offline", dirty: false, encrypted: true };
    const enc = net.add("mch_ENC", { state: stEnc, peers: [{ id: "mch_E", name: "E", online: false, encrypted: true }] });
    const snapEnc = await snapshot(enc);
    check(
      "F10: last known encrypted pairing stays encrypted when offline (controls remain)",
      snapEnc.peers[0]?.encrypted === true &&
        hasPairedSharedPeer({
          started: true,
          loaded: true,
          loading: false,
          error: null,
          selfId: "mch_ENC",
          items: {},
          peers: [snapEnc.peers[0]],
          compat: {},
        }) === true,
    );

    // F11 unpair while full sync in flight must not resurrect peer/item.
    let release!: (r: Response) => void;
    const gate = new Promise<Response>((res) => {
      release = res;
    });
    let peerCalls = 0;
    const raceFile = join(SCRATCH, "mch_RACE.json");
    const raceState = emptySharedState();
    raceState.peers["mch_OLD"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const racer = net.add("mch_RACE", {
      file: raceFile,
      state: raceState,
      peerRequest: async () => {
        peerCalls++;
        return await gate;
      },
    });
    racer.peers.push({ id: "mch_OLD", name: "OLD", online: true, encrypted: true });
    racer.manager.onPeerLink("mch_OLD");
    await sleep(40);
    const callsBefore = peerCalls;
    racer.peers = [];
    racer.manager.onPeerRemoved("mch_OLD");
    release(
      Response.json({
        v: 1,
        items: [wire("pref.diffWrap", true, now + 777, "mch_OLD")],
        reviewed: true,
      }),
    );
    await sleep(250);
    const raceSnap = await snapshot(racer);
    const raceDisk = JSON.parse(readFileSync(raceFile, "utf8"));
    check(
      "F11: unpair during in-flight full sync does not recreate peer record or apply its item",
      callsBefore >= 1 &&
        !raceSnap.items["pref.diffWrap"] &&
        Object.keys(raceSnap.peers).length === 0 &&
        Object.keys(raceDisk.peers ?? {}).length === 0 &&
        Object.keys(raceDisk.items ?? {}).length === 0,
      `calls=${callsBefore} item=${JSON.stringify(raceSnap.items["pref.diffWrap"])} diskPeers=${Object.keys(raceDisk.peers ?? {}).length}`,
    );
  }

  // ---- 9. Regression probes: unencrypted refusal, backup, localOnly, seed --
  {
    const net = makeNet();
    const unenc = net.add("mch_UNENC", { peers: [{ id: "mch_U2", online: true, encrypted: false }] });
    unenc.manager.onPeerLink("mch_U2");
    await localJson(unenc, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "secret" });
    await sleep(250);
    const snapUnenc = await snapshot(unenc);
    const peerRoute = await peerPost(
      net.add("mch_UNENC2"),
      "mch_OTHER",
      "/api/webui/shared-settings/peer/sync",
      { v: 1, items: [] },
      false,
    );
    check(
      "regression: unencrypted peer gets no sync call, status unencrypted, peer route 403",
      unenc.calls.length === 0 && snapUnenc.peers[0]?.status === "unencrypted" && peerRoute.status === 403,
      `calls=${unenc.calls.length} status=${snapUnenc.peers[0]?.status} route=${peerRoute.status}`,
    );

    const backupNode = net.add("mch_BACKUP");
    await localJson(backupNode, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "one" });
    await sleep(5);
    await localJson(backupNode, "PUT", "/api/webui/shared-settings/item/theme.id", { value: "two" });
    const beforeRestore = await snapshot(backupNode);
    const restoreRes = await localJson(backupNode, "POST", "/api/webui/shared-settings/item/theme.id/restore", {
      backupIndex: 0,
    });
    const afterRestore = await snapshot(backupNode);
    check(
      "regression: backup restore and 0600 file mode still work",
      beforeRestore.items["theme.id"]?.value === "two" &&
        beforeRestore.items["theme.id"]?.backups?.[0]?.value === "one" &&
        restoreRes.status === 200 &&
        afterRestore.items["theme.id"]?.value === "one" &&
        (statSync(backupNode.file).mode & 0o777) === 0o600,
    );

    const loNode = net.add("mch_LO");
    const loOn = await localJson(loNode, "PUT", "/api/webui/shared-settings/item/pref.diffWrap/local-only", {
      localOnly: true,
    });
    const loOff = await localJson(loNode, "PUT", "/api/webui/shared-settings/item/pref.diffWrap/local-only", {
      localOnly: false,
    });
    const loSnap = await snapshot(loNode);
    check(
      "regression: only-this-machine roundtrip on absent item removes placeholder; localOnly not sent",
      loOn.status === 200 && loOff.status === 200 && !("pref.diffWrap" in loSnap.items),
    );
  }

  // ---- 10. deletion is never deduced from absence (settings + merge) --------
  {
    const net = makeNet();
    const oldRev = now - 20_000;
    const stateWith = (): SharedState => {
      const st = emptySharedState();
      st.items["theme.id"] = {
        v: 1,
        rev: { n: oldRev, by: "mch_DEL_A" },
        origin: "mch_DEL_A",
        updatedAt: oldRev,
        value: "peer-theme",
        deleted: false,
        localOnly: false,
        backups: [],
        known: {},
      };
      st.clock = oldRev;
      return st;
    };
    const a = net.add("mch_DEL_A", { state: stateWith(), peers: [{ id: "mch_DEL_B", name: "B" }] });
    const b = net.add("mch_DEL_B", { peers: [{ id: "mch_DEL_A", name: "A" }] });
    net.link("mch_DEL_A", "mch_DEL_B");
    b.manager.onPeerLink("mch_DEL_A");
    await sleep(250);
    const pending = (await snapshot(b)).peers.find((p: any) => p.id === "mch_DEL_A")?.status;
    const res = await localJson(b, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_DEL_A",
      decisions: [],
      defaultChoice: "local",
    });
    const bAfter = await snapshot(b);
    const marker = bAfter.items["theme.id"];
    await sleep(250);
    const aAfter = await snapshot(a);
    check(
      "merge: first-pairing 'this machine's' for an absent setting is only there — marker rev 0, no tombstone pushed",
      pending === "needs review" && res.status === 200 && marker?.localOnly === true &&
        marker?.deleted === true && marker?.rev?.n === 0 &&
        aAfter.items["theme.id"]?.deleted === false && aAfter.items["theme.id"]?.value === "peer-theme",
      `status=${pending} marker=${JSON.stringify(marker)} a=${JSON.stringify(aAfter.items["theme.id"])}`,
    );
    // Sharing it again later drops the marker and takes the peer's value.
    const shareAgain = await localJson(b, "PUT", "/api/webui/shared-settings/item/theme.id/local-only", {
      localOnly: false,
    });
    await sleep(300);
    const bShared = await snapshot(b);
    check(
      "merge: turning 'only this machine' off on a marker takes the peer's value instead of sending a tombstone",
      shareAgain.status === 200 && bShared.items["theme.id"]?.value === "peer-theme" &&
        bShared.items["theme.id"]?.deleted === false,
      `item=${JSON.stringify(bShared.items["theme.id"])}`,
    );
    // A real local deletion made before pairing is not re-stamped as a newer
    // tombstone by "this machine's": it becomes only-there.
    const cState = emptySharedState();
    cState.items["theme.id"] = {
      v: 1,
      rev: { n: oldRev + 5, by: "mch_DEL_C" },
      origin: "mch_DEL_C",
      updatedAt: oldRev + 5,
      deleted: true,
      localOnly: false,
      backups: [],
      known: {},
    };
    cState.clock = oldRev + 5;
    const c = net.add("mch_DEL_C", { state: cState, peers: [{ id: "mch_DEL_D", name: "D" }] });
    net.add("mch_DEL_D", { state: stateWith(), peers: [{ id: "mch_DEL_C", name: "C" }] });
    net.link("mch_DEL_C", "mch_DEL_D");
    c.manager.onPeerLink("mch_DEL_D");
    await sleep(250);
    const cRes = await localJson(c, "POST", "/api/webui/shared-settings/review", {
      peerId: "mch_DEL_D",
      decisions: [],
      defaultChoice: "local",
    });
    await sleep(250);
    const cItem = (await snapshot(c)).items["theme.id"];
    const dItem = (await snapshot(net.nodes.get("mch_DEL_D")!)).items["theme.id"];
    check(
      "merge: 'this machine's' on a local tombstone is only there, not a newer deletion on the peer",
      cRes.status === 200 && cItem?.localOnly === true && cItem?.rev?.n === 0 &&
        dItem?.deleted === false && dItem?.value === "peer-theme",
      `c=${JSON.stringify(cItem)} d=${JSON.stringify(dItem)}`,
    );
    // A deliberate deletion (tombstone) still propagates to peers that hold a value.
    const del = await localJson(a, "DELETE", "/api/webui/shared-settings/item/theme.id");
    await sleep(300);
    const bDeleted = (await snapshot(b)).items["theme.id"];
    check(
      "merge: a real deletion on one machine still travels as a tombstone",
      del.status === 200 && bDeleted?.deleted === true,
      `b=${JSON.stringify(bDeleted)}`,
    );
  }

  // ---- 11. auto-review requires equal sets --------------------------------
  {
    const net = makeNet();
    const oldRev = now - 30_000;
    const mk = (extra: boolean): SharedState => {
      const st = emptySharedState();
      st.items["theme.id"] = {
        v: 1,
        rev: { n: oldRev, by: "mch_EQ_A" },
        origin: "mch_EQ_A",
        updatedAt: oldRev,
        value: "same",
        deleted: false,
        localOnly: false,
        backups: [],
        known: {},
      };
      if (extra) {
        st.items["pref.diffWrap"] = {
          v: 1,
          rev: { n: oldRev + 1, by: "mch_EQ_B" },
          origin: "mch_EQ_B",
          updatedAt: oldRev + 1,
          value: true,
          deleted: false,
          localOnly: false,
          backups: [],
          known: {},
        };
      }
      st.clock = oldRev + 1;
      return st;
    };
    net.add("mch_EQ_A", { state: mk(false), peers: [{ id: "mch_EQ_B", name: "B" }] });
    const b = net.add("mch_EQ_B", { state: mk(true), peers: [{ id: "mch_EQ_A", name: "A" }] });
    net.link("mch_EQ_A", "mch_EQ_B");
    b.manager.onPeerLink("mch_EQ_A");
    await sleep(250);
    const peer = (await snapshot(b)).peers.find((p: any) => p.id === "mch_EQ_A");
    check(
      "auto-review: an extra local item keeps the first choice open (sets must be equal both ways)",
      peer?.reviewed === false && peer?.status === "needs review",
      `reviewed=${peer?.reviewed} status=${peer?.status}`,
    );
  }

  // ---- 12. opaque shared extension KV keys (Voice input) --------------------
  {
    const net = makeNet();
    const makeKv = (initial: Record<string, Record<string, unknown>> = {}) => {
      const store: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(initial));
      const declarations = [{ extId: "groq-voice", keys: ["key.groq", "key.openai"] }];
      const config: SharedExtKvStore = {
        declarations: () => declarations,
        get: (extId, key) => store[extId]?.[key],
        set: (extId, key, value) => {
          store[extId] ??= {};
          store[extId]![key] = value;
        },
        del: (extId, key) => {
          if (store[extId]) delete store[extId]![key];
        },
      };
      return { store, config };
    };
    const kvA = makeKv({ "groq-voice": { "key.groq": "gsk_seed_secret_A", "key.other": "local-only-other" } });
    const kvB = makeKv();
    const stA = emptySharedState();
    stA.peers["mch_KVB"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const stB = emptySharedState();
    stB.peers["mch_KVA"] = { reviewed: true, lastSyncAt: null, status: "ok", dirty: false, encrypted: true };
    const a = net.add("mch_KVA", { state: stA, peers: [{ id: "mch_KVB", name: "B" }], extKv: kvA.config });
    const b = net.add("mch_KVB", { state: stB, peers: [{ id: "mch_KVA", name: "A" }], extKv: kvB.config });
    const keyId = "extkv.groq-voice.key.groq";
    const snapA = await snapshot(a);
    const snapAText = JSON.stringify(snapA);
    check(
      "opaque KV: existing stored key is taken up on start as an opaque shared item; other stays local; value never in snapshot",
      snapA.items[keyId]?.opaque === true &&
        snapA.items[keyId]?.valueSet === true &&
        snapA.items[keyId]?.value === undefined &&
        !("extkv.groq-voice.key.other" in snapA.items) &&
        a.manager.getItem(keyId)?.value === "gsk_seed_secret_A" &&
        !snapAText.includes("gsk_seed_secret_A") &&
        !snapAText.includes("local-only-other"),
      `item=${JSON.stringify(snapA.items[keyId])} hasOther=${"extkv.groq-voice.key.other" in snapA.items}`,
    );

    // Rotate through the extension KV hook: history/backups + event payloads stay redacted.
    kvA.store["groq-voice"]!["key.groq"] = "gsk_rotated_secret_B";
    a.manager.recordExtKvChange("groq-voice", "key.groq");
    const snapRot = await snapshot(a);
    const snapRotText = JSON.stringify(snapRot);
    const backup = snapRot.items[keyId]?.backups?.[0];
    check(
      "opaque KV: rotation keeps backups redacted with set/same/different only; events carry no value",
      snapRot.items[keyId]?.valueSet === true &&
        backup?.opaque === true &&
        backup?.valueSet === true &&
        backup?.valueSame === false &&
        backup?.value === undefined &&
        !snapRotText.includes("gsk_seed_secret_A") &&
        !snapRotText.includes("gsk_rotated_secret_B") &&
        !JSON.stringify(a.events).includes("gsk_") &&
        a.manager.getItem(keyId)?.value === "gsk_rotated_secret_B",
      `backup=${JSON.stringify(backup)} events=${a.events.length}`,
    );

    // Pair: key syncs to B's KV, never entering B's snapshot.
    net.link("mch_KVA", "mch_KVB");
    b.manager.onPeerLink("mch_KVA");
    await sleep(350);
    const snapB = await snapshot(b);
    check(
      "opaque KV: paired machine receives the key into its KV; browser snapshot has only set/opaque",
      kvB.store["groq-voice"]?.["key.groq"] === "gsk_rotated_secret_B" &&
        snapB.items[keyId]?.opaque === true &&
        snapB.items[keyId]?.valueSet === true &&
        snapB.items[keyId]?.value === undefined &&
        !JSON.stringify(snapB).includes("gsk_rotated_secret_B"),
      `kvB=${JSON.stringify(kvB.store)} item=${JSON.stringify(snapB.items[keyId])}`,
    );

    // Only this machine on B stays local across further changes.
    await localJson(b, "PUT", `/api/webui/shared-settings/item/${keyId}/local-only`, { localOnly: true });
    kvA.store["groq-voice"]!["key.groq"] = "gsk_rotated_secret_C";
    a.manager.recordExtKvChange("groq-voice", "key.groq");
    await sleep(350);
    const snapBLocal = await snapshot(b);
    check(
      "opaque KV: Only this machine keeps B's key local while A rotates",
      snapBLocal.items[keyId]?.localOnly === true &&
        kvB.store["groq-voice"]?.["key.groq"] === "gsk_rotated_secret_B" &&
        a.manager.getItem(keyId)?.value === "gsk_rotated_secret_C",
      `B=${JSON.stringify(kvB.store)} localOnly=${snapBLocal.items[keyId]?.localOnly}`,
    );
    await localJson(b, "PUT", `/api/webui/shared-settings/item/${keyId}/local-only`, { localOnly: false });
    await sleep(350);

    // Delete on A removes on B; restore backup brings it back on both.
    const beforeDelete = a.manager.getItem(keyId)?.value;
    delete kvA.store["groq-voice"]!["key.groq"];
    a.manager.recordExtKvChange("groq-voice", "key.groq");
    await sleep(350);
    const afterDeleteA = await snapshot(a);
    const afterDeleteB = await snapshot(b);
    check(
      "opaque KV: removing a key removes it on the sharing machine and keeps a redacted backup",
      afterDeleteA.items[keyId]?.deleted === true &&
        afterDeleteB.items[keyId]?.deleted === true &&
        kvA.store["groq-voice"]?.["key.groq"] === undefined &&
        kvB.store["groq-voice"]?.["key.groq"] === undefined &&
        afterDeleteA.items[keyId]?.backups?.[0]?.value === undefined &&
        afterDeleteA.items[keyId]?.backups?.[0]?.valueSet === true,
      `A=${JSON.stringify(afterDeleteA.items[keyId])} B=${JSON.stringify(kvB.store)}`,
    );
    const restore = await localJson(a, "POST", `/api/webui/shared-settings/item/${keyId}/restore`, { backupIndex: 0 });
    await sleep(350);
    const afterRestoreB = await snapshot(b);
    check(
      "opaque KV: restoring the backup returns the key on both machines",
      restore.status === 200 &&
        typeof beforeDelete === "string" &&
        kvA.store["groq-voice"]?.["key.groq"] === beforeDelete &&
        kvB.store["groq-voice"]?.["key.groq"] === beforeDelete &&
        afterRestoreB.items[keyId]?.deleted === false,
      `before=${String(beforeDelete)} A=${JSON.stringify(kvA.store)} B=${JSON.stringify(kvB.store)} restore=${restore.status}`,
    );
  }
}

try {
  await main();
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(`\nshared-settings-check: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log(failures.join("\n"));
  process.exit(1);
}
