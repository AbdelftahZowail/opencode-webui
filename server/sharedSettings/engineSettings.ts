/** OpenCode engine config items (step 4): model, small model, agents, MCP, npm plugins and permissions, one
 * shared item each. Patches only the user-level opencode.jsonc/json byte-preservingly; backup + temp + rename,
 * re-read on disk change, unreadable never written, local/secret start only-this-machine, permissions by click. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  engineItemId, parseEngineItemId, validateEngineItemValue,
  type EngineItemKind, type EngineItemStatus, type EngineItemValue, type EngineSettingsStatus,
} from "./contract";
import type { SharedItem } from "./store";

export interface EngineSettingsConfig {
  configDir: string; scanIntervalMs?: number; autoStart?: boolean; hasPairedPeer?: () => boolean;
  isModelAvailable?: (ref: { providerID: string; modelID: string }) => boolean | Promise<boolean>;
}
export interface EngineSettingsDeps extends EngineSettingsConfig {
  stateFile: string; selfId: () => string; selfName?: () => string;
  getItems: () => Record<string, SharedItem>;
  putItem: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem;
  deleteItem: (id: string) => SharedItem;
  notifyRefresh: () => void;
}
export interface EngineSettingsManager {
  onItemsChanged: (keys: string[], senderId?: string) => void;
  getStatusPayload: () => EngineSettingsStatus;
  scanNow: () => Promise<EngineSettingsStatus>;
  applyNow: (id: string) => Promise<{ ok: boolean; error?: string }>;
  start: () => void;
}
interface Meta {
  v: 1; local: Record<string, { present: boolean; hash: string | null }>; applied: Record<string, string>;
  reasons: Record<string, string[]>; unavailable: Record<string, string>; restart: Record<string, boolean>;
  errors: Record<string, string>; error?: string;
}
interface JNode { s: number; e: number; t: "object" | "array" | "string" | "number" | "boolean" | "null"; raw?: string; props?: Array<{ k: string; ks: number; v: JNode }>; items?: JNode[] }
interface Discovered { id: string; value: EngineItemValue; localOnly: boolean; reasons: string[] }

const SECRET_RE = /(?:secret|token|password|passwd|credential|apikey|api_key|privatekey|private_key|authorization|cookie)/i;
const LOCAL_KEYS: Record<string, string> = { command: "local command", cwd: "local path", directory: "local path", path: "local path", paths: "local path", file: "local path", files: "local path", workspace: "local path", environment: "environment", env: "environment", headers: "headers" };
const MODEL_KEYS = new Set(["model", "small_model", "modelid", "providerid", "variant"]);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const hashValue = (v: unknown): string => createHash("sha256").update(stable(v)).digest("hex");
const deepEqual = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
function looksLikeKey(v: string): boolean {
  const s = v.trim();
  if (/\s/.test(s)) return s.startsWith("Bearer ") || s.startsWith("Basic ");
  if (s.length < 8) return false;
  if (/^(sk[-_]|pk[-_]|oc_sk_|ghp_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}|-----BEGIN)/.test(s)) return true;
  return s.length >= 28 && /^[A-Za-z0-9_\-./+=]+$/.test(s) && /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}
function isLocalAddress(v: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false;
  let h = "";
  try { h = new URL(v).hostname.toLowerCase(); } catch { return false; }
  if (h === "localhost" || h.endsWith(".local") || h === "::1" || h === "[::1]" || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true;
  const m = /^172\.(\d+)\./.exec(h); if (m && +m[1]! >= 16 && +m[1]! <= 31) return true;
  const t = /^100\.(\d+)\./.exec(h); return (!!t && +t[1]! >= 64 && +t[1]! <= 127) || h.startsWith("fc") || h.startsWith("fd");
}
const isLocalPath = (v: string): boolean => isAbsolute(v) || v.startsWith("~/") || v.startsWith("./") || v.startsWith("../") || /^[A-Za-z]:[\\/]/.test(v);
function sanitize(value: unknown, isMcp = false): { config: Record<string, unknown>; reasons: string[]; needsKey: boolean } {
  const reasons = new Set<string>();
  let needsKey = false;
  const walk = (v: unknown, keyName = ""): unknown => {
    if (typeof v === "string") {
      if (!MODEL_KEYS.has(keyName.toLowerCase())) {
        if (looksLikeKey(v)) { needsKey = true; reasons.add("key material"); return undefined; }
        if (isLocalAddress(v)) { reasons.add("local/private address"); return undefined; }
        if (isLocalPath(v)) { reasons.add("local path"); return undefined; }
      }
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x)).filter((x) => x !== undefined);
    if (!isObj(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, raw] of Object.entries(v)) {
      const lower = k.toLowerCase();
      if (SECRET_RE.test(k)) { needsKey = true; reasons.add("key material"); continue; }
      if (LOCAL_KEYS[lower]) {
        reasons.add(LOCAL_KEYS[lower]!);
        if (lower === "headers" || lower === "environment" || lower === "env") needsKey = true;
        continue;
      }
      if (isMcp && lower === "type" && raw === "local") reasons.add("local command");
      const next = walk(raw, k);
      if (next !== undefined) out[k] = next;
    }
    return out;
  };
  const config = walk(value);
  const out = [...reasons].sort();
  if (isMcp && isObj(value) && value.type === "local" && !out.includes("local command")) out.push("local command");
  return { config: isObj(config) ? config : {}, reasons: out, needsKey };
}

// ---- minimal JSONC scanner/patcher -----------------------------------------
function skipTrivia(t: string, p: number): number {
  for (;;) {
    while (p < t.length && /\s/.test(t[p]!)) p++;
    if (t[p] === "/" && t[p + 1] === "/") { while (p < t.length && t[p] !== "\n") p++; continue; }
    if (t[p] === "/" && t[p + 1] === "*") { const e = t.indexOf("*/", p + 2); if (e < 0) throw new Error("unclosed comment"); p = e + 2; continue; }
    return p;
  }
}
function parseNode(t: string, p: number): { node: JNode; p: number } {
  p = skipTrivia(t, p);
  const c = t[p];
  if (c === "{" || c === "[") {
    const obj = c === "{", s = p++;
    const props: Array<{ k: string; ks: number; v: JNode }> = [];
    const items: JNode[] = [];
    const mk = (e: number): { node: JNode; p: number } => ({ node: { s, e, t: obj ? "object" : "array", ...(obj ? { props } : { items }) }, p: e });
    for (;;) {
      p = skipTrivia(t, p);
      if (t[p] === (obj ? "}" : "]")) return mk(p + 1);
      if (!obj) { const v = parseNode(t, p); items.push(v.node); p = v.p; }
      else {
        if (t[p] !== '"') throw new Error("expected property name");
        const ks = p, kp = parseNode(t, p), k = JSON.parse(kp.node.raw ?? '""') as string;
        p = skipTrivia(t, kp.p);
        if (t[p] !== ":") throw new Error("expected colon");
        const v = parseNode(t, p + 1);
        props.push({ k, ks, v: v.node }); p = v.p;
      }
      p = skipTrivia(t, p);
      if (t[p] === ",") { p++; continue; }
      if (t[p] === (obj ? "}" : "]")) return mk(p + 1);
      throw new Error("expected comma or close");
    }
  }
  if (c === '"') {
    let esc = false;
    for (let i = p + 1; i < t.length; i++) {
      const ch = t[i]!;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') return { node: { s: p, e: i + 1, t: "string", raw: t.slice(p, i + 1) }, p: i + 1 };
      else if (ch === "\n") break;
    }
    throw new Error("unterminated string");
  }
  const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(t.slice(p));
  if (num) return { node: { s: p, e: p + num[0]!.length, t: "number", raw: num[0]! }, p: p + num[0]!.length };
  for (const lit of ["true", "false", "null"] as const) if (t.startsWith(lit, p)) return { node: { s: p, e: p + lit.length, t: lit === "null" ? "null" : "boolean", raw: lit }, p: p + lit.length };
  throw new Error(`unexpected token at ${p}`);
}
function evalNode(n: JNode): unknown {
  if (n.t === "object") { const o: Record<string, unknown> = {}; for (const p of n.props ?? []) o[p.k] = evalNode(p.v); return o; }
  if (n.t === "array") return (n.items ?? []).map(evalNode);
  if (n.t === "string") return JSON.parse(n.raw ?? '""');
  return n.t === "number" ? Number(n.raw) : n.t === "boolean" ? n.raw === "true" : null;
}
function parseJsonc(t: string): { root: JNode; value: Record<string, unknown> } {
  const { node, p } = parseNode(t, 0);
  if (skipTrivia(t, p) < t.length) throw new Error("trailing content");
  if (node.t !== "object") throw new Error("root must be an object");
  return { root: node, value: evalNode(node) as Record<string, unknown> };
}
const indentAt = (t: string, pos: number): string => /^[ \t]*/.exec(t.slice(t.lastIndexOf("\n", pos - 1) + 1, pos))?.[0] ?? "";
function fmt(v: unknown, ind: string): string {
  const raw = JSON.stringify(v, null, 2);
  if (raw === undefined) return "null";
  return raw.includes("\n") ? raw.split("\n").map((l, i) => (i === 0 ? l : ind + l)).join("\n") : raw;
}
function nodeAt(root: JNode, path: string[]): JNode | null {
  let cur: JNode | undefined = root;
  for (const k of path) { if (!cur || cur.t !== "object") return null; cur = cur.props?.find((p) => p.k === k)?.v; }
  return cur ?? null;
}
function commaPos(t: string, from: number, end: number): number {
  const i = skipTrivia(t.slice(0, end), from);
  return i < end && t[i] === "," ? i : -1;
}
function insertLine(next: string, closePos: number, text: string): string {
  const lineStart = next.lastIndexOf("\n", closePos - 1) + 1;
  const at = next.slice(lineStart, closePos).trim() === "" ? lineStart : closePos;
  return next.slice(0, at) + text + next.slice(at);
}
function insertProp(t: string, obj: JNode, key: string, value: unknown): string {
  const kJson = JSON.stringify(key), oInd = indentAt(t, obj.s), props = obj.props ?? [], close = obj.e - 1;
  if (props.length === 0) {
    const inner = `${oInd}  ${kJson}: ${fmt(value, `${oInd}  `)}`;
    if (!t.slice(obj.s, obj.e).includes("\n")) return t.slice(0, obj.s) + `{\n${inner}\n${oInd}}` + t.slice(obj.e);
    const at = t.lastIndexOf("\n", close - 1) + 1;
    return t.slice(0, at) + inner + "\n" + t.slice(at);
  }
  const last = props[props.length - 1]!, kInd = indentAt(t, last.ks), hasComma = commaPos(t, last.v.e, close) >= 0;
  const next = hasComma ? t : t.slice(0, last.v.e) + "," + t.slice(last.v.e);
  return insertLine(next, close + (hasComma ? 0 : 1), `${kInd}${kJson}: ${fmt(value, kInd)}\n`);
}
function setPath(t: string, path: string[], value: unknown): string {
  const { root } = parseJsonc(t), existing = nodeAt(root, path);
  if (existing) return t.slice(0, existing.s) + fmt(value, indentAt(t, existing.s)) + t.slice(existing.e);
  let depth = path.length - 1;
  while (depth > 0) { const p = nodeAt(root, path.slice(0, depth)); if (p && p.t === "object") break; depth--; }
  const parent = nodeAt(root, path.slice(0, depth));
  if (!parent || parent.t !== "object") throw new Error("parent is not an object");
  let nested: unknown = value;
  for (let i = path.length - 1; i > depth; i--) nested = { [path[i]!]: nested };
  return insertProp(t, parent, path[depth]!, nested);
}
function removePath(t: string, path: string[]): string {
  const { root } = parseJsonc(t), parent = nodeAt(root, path.slice(0, -1));
  if (!parent || parent.t !== "object") return t;
  const prop = parent.props?.find((p) => p.k === path[path.length - 1]);
  if (!prop) return t;
  let s = prop.ks, e = prop.v.e;
  while (s > 0 && /[ \t]/.test(t[s - 1]!)) s--;
  if (s > 0 && t[s - 1] === "\n") s--;
  const comma = commaPos(t, e, t.length);
  if (comma >= 0 && t.slice(e, comma).trim() === "") e = comma + 1;
  else { let b = s; while (b > 0 && /\s/.test(t[b - 1]!)) b--; if (t[b - 1] === ",") s = b - 1; }
  const next = t.slice(0, s) + t.slice(e);
  return /\{\s*,/.test(next) ? next.replace(/\{\s*,/, "{") : next;
}
function applyFragment(t: string, path: string[], desired: unknown): string {
  const cur = nodeAt(parseJsonc(t).root, path), existing = cur ? evalNode(cur) : undefined;
  if (isObj(desired) && isObj(existing)) {
    let out = t;
    for (const [k, v] of Object.entries(desired)) out = applyFragment(out, [...path, k], v);
    return out;
  }
  return deepEqual(existing, desired) ? t : setPath(t, path, desired);
}

// ---- discovery --------------------------------------------------------------
function parseModelRef(model: unknown): { providerID: string; modelID: string } | null {
  if (typeof model === "string") {
    const m = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(model);
    return m ? { providerID: m[1]!, modelID: m[2]! } : null;
  }
  return isObj(model) && typeof model.providerID === "string" && typeof model.model === "string"
    ? { providerID: model.providerID, modelID: model.model } : null;
}
function discover(cfg: Record<string, unknown>): Discovered[] {
  const out: Discovered[] = [];
  const add = (id: string, value: EngineItemValue, reasons: string[] = [], localOnly = reasons.length > 0): void => {
    out.push({ id, value, localOnly, reasons });
  };
  if (Object.prototype.hasOwnProperty.call(cfg, "model")) {
    const v = cfg.model;
    const s = typeof v === "string" ? sanitize(v) : { reasons: [] as string[], needsKey: false };
    add("engine.model", { kind: "model", config: v, ...(s.needsKey ? { needsKey: true } : {}) }, s.reasons);
  }
  const titleAgent = isObj(cfg.agents) && isObj(cfg.agents.title) ? cfg.agents.title : null;
  const legacySmall = cfg.small_model !== undefined ? cfg.small_model : titleAgent?.model;
  if (legacySmall !== undefined) add("engine.small_model", { kind: "small_model", config: legacySmall });
  const agentRoot = isObj(cfg.agents) ? cfg.agents : isObj(cfg.agent) ? cfg.agent : null;
  for (const [name, raw] of Object.entries(agentRoot ?? {})) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || !isObj(raw)) continue;
    if (name === "title" && titleAgent === raw && Object.keys(raw).every((k) => k === "model")) continue;
    const body: Record<string, unknown> = {};
    let perm: unknown, hasPerm = false;
    for (const [k, v] of Object.entries(raw)) {
      if (k === "permission" || k === "permissions") { perm = v; hasPerm = true; } else body[k] = v;
    }
    const san = sanitize(body);
    if (Object.keys(body).length > 0) add(engineItemId("agent", name), { kind: "agent", name, config: san.config, ...(san.needsKey ? { needsKey: true } : {}) }, san.reasons);
    if (hasPerm) add(engineItemId("agent-permission", name), { kind: "agent-permission", name, config: perm });
  }
  if (isObj(cfg.mcp)) {
    const servers: Record<string, unknown> = {};
    if (isObj(cfg.mcp.servers)) Object.assign(servers, cfg.mcp.servers);
    for (const [k, v] of Object.entries(cfg.mcp)) if (k !== "servers" && k !== "timeout" && !(k in servers)) servers[k] = v;
    for (const [name, raw] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || !isObj(raw)) continue;
      const san = sanitize(raw, true);
      add(engineItemId("mcp", name), { kind: "mcp", name, config: san.config, ...(san.needsKey ? { needsKey: true } : {}) }, san.reasons);
    }
  }
  const lists = [Array.isArray(cfg.plugins) ? cfg.plugins : null, Array.isArray(cfg.plugin) ? cfg.plugin : null];
  const seenPkgs = new Set<string>();
  for (const entry of lists.flatMap((l) => l ?? [])) {
    const pkg = typeof entry === "string" ? entry : isObj(entry) && typeof entry.package === "string" ? entry.package : "";
    if (!pkg || seenPkgs.has(pkg)) continue;
    seenPkgs.add(pkg);
    const s = isObj(entry) && isObj(entry.options) ? sanitize(entry.options) : null;
    const config = { package: pkg, ...(s && Object.keys(s.config).length ? { options: s.config } : {}) };
    add(engineItemId("plugin", pkg), { kind: "plugin", package: pkg, config, ...(s?.needsKey ? { needsKey: true } : {}) }, s?.reasons ?? []);
  }
  const perm = cfg.permissions !== undefined ? cfg.permissions : cfg.permission;
  if (perm !== undefined) add("engine.permission", { kind: "permission", config: perm });
  return out;
}
function resolvePath(cfg: Record<string, unknown>, id: string): string[] | null {
  const p = parseEngineItemId(id);
  if (!p) return null;
  if (p.kind === "model") return ["model"];
  if (p.kind === "small_model") return Object.prototype.hasOwnProperty.call(cfg, "small_model") ? ["small_model"] : ["agents", "title", "model"];
  if (p.kind === "permission") {
    return Object.prototype.hasOwnProperty.call(cfg, "permissions") ? ["permissions"]
      : Object.prototype.hasOwnProperty.call(cfg, "permission") ? ["permission"] : ["permissions"];
  }
  const name = p.name ?? "";
  if (p.kind === "agent" || p.kind === "agent-permission") {
    const rootKey = isObj(cfg.agents) ? "agents" : isObj(cfg.agent) ? "agent" : "agents";
    if (p.kind === "agent") return [rootKey, name];
    const agent = isObj((cfg[rootKey] as Record<string, unknown>)?.[name]) ? (cfg[rootKey] as Record<string, Record<string, unknown>>)[name]! : null;
    const old = agent && Object.prototype.hasOwnProperty.call(agent, "permission") && !Object.prototype.hasOwnProperty.call(agent, "permissions");
    return [rootKey, name, old ? "permission" : "permissions"];
  }
  if (p.kind === "mcp") {
    const m = isObj(cfg.mcp) ? cfg.mcp : null;
    if (m && isObj(m.servers) && Object.prototype.hasOwnProperty.call(m.servers, name)) return ["mcp", "servers", name];
    if (m && Object.prototype.hasOwnProperty.call(m, name) && name !== "timeout") return ["mcp", name];
    return ["mcp", "servers", name];
  }
  return null;
}
function patchPlugins(t: string, cfg: Record<string, unknown>, pkg: string, desired: Record<string, unknown> | null): string {
  const key = Array.isArray(cfg.plugins) ? "plugins" : Array.isArray(cfg.plugin) ? "plugin" : "plugins";
  if (!Array.isArray(cfg[key])) return setPath(t, [key], desired ? [desired] : []);
  const arr = nodeAt(parseJsonc(t).root, [key])!, items = arr.items ?? [];
  let idx = -1, existing: unknown;
  for (let i = 0; i < items.length; i++) {
    const v = evalNode(items[i]!);
    const p = typeof v === "string" ? v : isObj(v) && typeof v.package === "string" ? v.package : "";
    if (p === pkg) { idx = i; existing = v; break; }
  }
  if (!desired) {
    if (idx < 0) return t;
    const node = items[idx]!;
    let s = node.s, e = node.e;
    if (idx === items.length - 1) { let b = s; while (b > 0 && /\s/.test(t[b - 1]!)) b--; if (t[b - 1] === ",") s = b - 1; }
    else if (commaPos(t, e, arr.e - 1) >= 0) e = t.indexOf(",", e) + 1;
    return t.slice(0, s) + t.slice(e);
  }
  const exObj = isObj(existing) ? existing : null, dOpts = isObj(desired.options) ? desired.options : undefined;
  const merged: Record<string, unknown> = {
    ...(exObj ?? {}), ...desired,
    ...(exObj && isObj(exObj.options) && dOpts ? { options: { ...exObj.options, ...dOpts } } : {}),
  };
  if (!merged.options || (isObj(merged.options) && Object.keys(merged.options).length === 0)) delete merged.options;
  const writeVal: unknown = exObj || merged.options ? merged : pkg;
  if (idx >= 0) {
    const node = items[idx]!;
    return t.slice(0, node.s) + fmt(writeVal, indentAt(t, node.s)) + t.slice(node.e);
  }
  const close = arr.e - 1, last = items[items.length - 1];
  if (!last) {
    const ind = `${indentAt(t, arr.s)}  `, inner = `${ind}${fmt(writeVal, ind)}`;
    if (!t.slice(arr.s, arr.e).includes("\n")) return t.slice(0, arr.s) + `[\n${inner}\n${indentAt(t, arr.s)}]` + t.slice(arr.e);
    const at = t.lastIndexOf("\n", close - 1) + 1;
    return t.slice(0, at) + inner + "\n" + t.slice(at);
  }
  const hasComma = commaPos(t, last.e, close) >= 0;
  const next = hasComma ? t : t.slice(0, last.e) + "," + t.slice(last.e);
  const ind = indentAt(t, last.s);
  return insertLine(next, close + (hasComma ? 0 : 1), `${ind}${fmt(writeVal, ind)}\n`);
}
function configFile(dir: string): string {
  const jsonc = join(dir, "opencode.jsonc"), json = join(dir, "opencode.json");
  return existsSync(jsonc) ? jsonc : existsSync(json) ? json : jsonc;
}
function backupConfig(file: string, text: string): void {
  try {
    const base = basename(file);
    writeFileSync(`${file}.bak.shared-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`, text, { mode: 0o600 });
    const ours = readdirSync(dirname(file)).filter((n) => n.startsWith(`${base}.bak.shared-`)).sort();
    while (ours.length > 5) { const drop = ours.shift(); if (drop) unlinkSync(join(dirname(file), drop)); }
  } catch { /* best effort */ }
}
function writeAtomic(file: string, prev: string, next: string): void {
  backupConfig(file, prev);
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(tmp, next, { mode: 0o600 }); renameSync(tmp, file);
}

export function createEngineSettings(deps: EngineSettingsDeps): EngineSettingsManager {
  const metaPath = join(dirname(deps.stateFile), `${basename(deps.stateFile).replace(/\.json$/i, "")}.engine.json`);
  const meta = ((): Meta => {
    const base: Meta = { v: 1, local: {}, applied: {}, reasons: {}, unavailable: {}, restart: {}, errors: {} };
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<Meta>;
      if (!raw || raw.v !== 1) return base;
      for (const k of ["local", "applied", "reasons", "unavailable", "restart", "errors"] as const) if (raw[k] && typeof raw[k] === "object") (base as unknown as Record<string, unknown>)[k] = raw[k];
      if (typeof raw.error === "string") base.error = raw.error;
    } catch { /* fresh */ }
    return base;
  })();
  const selfName = (): string => deps.selfName?.() || "this machine";
  const isManual = (kind: EngineItemKind): boolean => kind === "permission" || kind === "agent-permission";
  const paired = (): boolean => (deps.hasPairedPeer ? deps.hasPairedPeer() : true);
  let scanPromise: Promise<EngineSettingsStatus> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let started = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const saveMeta = (): void => {
    try {
      mkdirSync(dirname(metaPath), { recursive: true, mode: 0o700 });
      const tmp = `${metaPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, metaPath);
    } catch { /* best effort */ }
  };
  const notify = (): void => { saveMeta(); deps.notifyRefresh(); };

  function status(): EngineSettingsStatus {
    const items = deps.getItems();
    const ids = new Set<string>();
    for (const id of [...Object.keys(items), ...Object.keys(meta.local)]) if (parseEngineItemId(id)) ids.add(id);
    const entries: Record<string, EngineItemStatus> = {};
    for (const id of [...ids].sort()) {
      const p = parseEngineItemId(id)!;
      const item = items[id];
      const local = meta.local[id];
      const lp = local?.present === true;
      const lh = lp ? local?.hash ?? null : null;
      const ih = item && !item.deleted ? hashValue(item.value) : null;
      const value = item && !item.deleted && validateEngineItemValue(id, item.value) ? item.value : undefined;
      entries[id] = {
        id, kind: p.kind, name: p.name ?? null, localOnly: item?.localOnly === true,
        originName: item ? (item.origin === deps.selfId() ? selfName() : item.origin) : null,
        differs: item ? (item.deleted ? lp : !lp || lh !== ih) : lp,
        ...(meta.unavailable[id] ? { notAvailableModel: meta.unavailable[id] } : {}),
        needsKey: value?.needsKey === true, localReasons: meta.reasons[id] ?? [],
        restartNeeded: meta.restart[id] === true, manualApply: isManual(p.kind), ...(meta.errors[id] ? { error: meta.errors[id] } : {}),
      };
    }
    return { file: configFile(deps.configDir), ...(meta.error ? { error: meta.error } : {}), entries, machineName: selfName() };
  }
  function discoverDisk(): { ok: true; items: Discovered[]; text: string } | { ok: false; error: string } {
    const file = configFile(deps.configDir);
    if (!existsSync(file)) return { ok: true, items: [], text: "" };
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { return { ok: false, error: "opencode config is unreadable — doing nothing" }; }
    try { return { ok: true, items: discover(parseJsonc(text).value), text }; }
    catch { return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" }; }
  }
  async function doScan(): Promise<EngineSettingsStatus> {
    if (!paired()) return status();
    const disk = discoverDisk();
    if (!disk.ok) { meta.error = disk.error; notify(); return status(); }
    meta.error = undefined;
    const self = deps.selfId();
    const seen = new Set<string>();
    for (const d of disk.items) {
      seen.add(d.id);
      const hash = hashValue(d.value);
      const prev = meta.local[d.id];
      meta.local[d.id] = { present: true, hash };
      meta.reasons[d.id] = d.reasons;
      const existing = deps.getItems()[d.id];
      const remote = existing && existing.origin !== self && !existing.deleted ? existing : null;
      if (remote) {
        const rh = hashValue(remote.value);
        if (rh === hash) { meta.applied[d.id] = hash; delete meta.unavailable[d.id]; continue; }
        if (isManual(parseEngineItemId(d.id)!.kind) || meta.unavailable[d.id] || meta.applied[d.id] !== rh) continue;
      }
      if (!existing) { deps.putItem(d.id, d.value, { localOnly: d.localOnly }); meta.applied[d.id] = hash; }
      else if (!deepEqual(existing.value, d.value) || existing.deleted) { deps.putItem(d.id, d.value); meta.applied[d.id] = hash; }
      else if (existing.origin !== self) meta.applied[d.id] = hash;
      if (prev && !prev.present && meta.unavailable[d.id]) delete meta.unavailable[d.id];
    }
    for (const id of Object.keys(deps.getItems())) if (parseEngineItemId(id) && !seen.has(id) && meta.local[id]?.present) meta.local[id] = { present: false, hash: null }; // never deduce deletion from absence
    saveMeta();
    for (const [id, item] of Object.entries(deps.getItems())) {
      if (!parseEngineItemId(id) || (item.localOnly && !item.deleted)) continue;
      const lh = meta.local[id]?.present ? meta.local[id]?.hash ?? null : null;
      const ih = item.deleted ? null : hashValue(item.value);
      if (item.deleted) { enqueue(id, false); continue; }
      if (lh === null && (item.origin === self || meta.applied[id] === ih)) continue;
      if (lh !== ih) enqueue(id, false);
    }
    await chain.catch(() => undefined);
    notify();
    return status();
  }
  function scanNow(): Promise<EngineSettingsStatus> {
    if (scanPromise) return scanPromise;
    scanPromise = doScan().finally(() => { scanPromise = null; });
    return scanPromise;
  }
  async function applyOne(id: string, force: boolean): Promise<void> {
    if (!paired()) return;
    const p = parseEngineItemId(id);
    const item = p ? deps.getItems()[id] : undefined;
    if (!p || !item) return;
    const manual = isManual(p.kind);
    if (!item.deleted && item.localOnly) return;
    if (manual && !force && item.origin !== deps.selfId()) return;
    if (!item.deleted && !validateEngineItemValue(id, item.value)) { meta.errors[id] = "invalid engine item"; notify(); return; }
    const file = configFile(deps.configDir);
    if (item.deleted) {
      if (!existsSync(file)) { meta.local[id] = { present: false, hash: null }; return; }
      try {
        const text = readFileSync(file, "utf8");
        const cfg = parseJsonc(text).value;
        const path = p.kind === "plugin" ? null : resolvePath(cfg, id);
        const next = p.kind === "plugin" ? patchPlugins(text, cfg, p.name ?? "", null) : path ? removePath(text, path) : text;
        if (next !== text) { writeAtomic(file, text, next); meta.restart[id] = true; }
        meta.local[id] = { present: false, hash: null }; meta.applied[id] = ""; delete meta.errors[id]; notify();
      } catch { meta.errors[id] = "opencode config is unreadable — doing nothing"; notify(); }
      return;
    }
    const value = item.value as EngineItemValue;
    const model = p.kind === "model" || p.kind === "small_model" ? value.config
      : p.kind === "agent" && isObj(value.config) ? value.config.model : undefined;
    if (model !== undefined && deps.isModelAvailable) {
      const ref = parseModelRef(model);
      if (ref) {
        let ok = true;
        try { ok = await deps.isModelAvailable(ref); } catch { ok = true; }
        if (!ok) {
          meta.unavailable[id] = typeof model === "string" ? model : `${ref.providerID}/${ref.modelID}`;
          delete meta.errors[id]; notify(); return;
        }
      }
    }
    const patch = (base: string): string | null => {
      try {
        const cfg = parseJsonc(base).value;
        if (p.kind === "plugin") {
          const desired = isObj(value.config) ? value.config : { package: p.name ?? "" };
          return patchPlugins(base, cfg, p.name ?? `${desired.package ?? ""}`, desired);
        }
        const path = resolvePath(cfg, id);
        return path ? (manual ? setPath(base, path, value.config) : applyFragment(base, path, value.config)) : null;
      } catch { return null; }
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      let text: string;
      try {
        const exists = existsSync(file);
        text = exists ? readFileSync(file, "utf8") : "{\n}\n";
        if (!exists) mkdirSync(dirname(file), { recursive: true });
      } catch { meta.errors[id] = "opencode config is unreadable — doing nothing"; notify(); return; }
      const next = patch(text);
      if (next === null) { meta.errors[id] = "opencode config is unreadable or invalid JSONC — doing nothing"; notify(); return; }
      const hash = hashValue(value);
      if (next === text) {
        delete meta.errors[id]; delete meta.unavailable[id];
        meta.local[id] = { present: true, hash }; meta.applied[id] = hash; notify(); return;
      }
      let current = "";
      try { current = existsSync(file) ? readFileSync(file, "utf8") : ""; } catch { current = ""; }
      if (existsSync(file) && current !== text) continue;
      try { writeAtomic(file, existsSync(file) ? text : "", next); }
      catch { meta.errors[id] = "could not write opencode config — doing nothing"; notify(); return; }
      delete meta.errors[id]; delete meta.unavailable[id];
      meta.local[id] = { present: true, hash }; meta.applied[id] = hash; meta.restart[id] = true; notify(); return;
    }
    meta.errors[id] = "opencode config changed on disk meanwhile — will read again"; notify();
  }
  function enqueue(id: string, force: boolean): void {
    chain = chain.catch(() => undefined).then(async () => {
      try { await applyOne(id, force); }
      catch (e) { meta.errors[id] = e instanceof Error ? e.message : String(e); notify(); }
    });
  }
  function onItemsChanged(keys: string[]): void {
    if (paired()) for (const id of keys) if (parseEngineItemId(id)) enqueue(id, false);
  }
  async function applyNow(id: string): Promise<{ ok: boolean; error?: string }> {
    const p = parseEngineItemId(id);
    if (!p) return { ok: false, error: "unknown engine item" };
    if (!paired()) return { ok: false, error: "no paired encrypted machine" };
    await applyOne(id, isManual(p.kind));
    return meta.errors[id] ? { ok: false, error: meta.errors[id] } : { ok: true };
  }
  function start(): void {
    if (started) return;
    started = true;
    void scanNow().catch(() => undefined);
    const ms = deps.scanIntervalMs ?? 10_000;
    if (ms > 0) { timer = setInterval(() => void scanNow().catch(() => undefined), ms); timer.unref?.(); }
  }
  if (deps.autoStart !== false) start();
  return { onItemsChanged, getStatusPayload: status, scanNow, applyNow, start };
}
