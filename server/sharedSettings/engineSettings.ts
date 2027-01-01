/**
 * OpenCode engine config items (step 4): model, small model, agents, MCP
 * servers, npm plugins and permission blocks, item by item in the shared
 * store. Reads and patches only the user-level opencode.jsonc/opencode.json
 * with a byte-preserving JSONC span patcher: comments, order and unknown
 * parts stay; writes are backup + atomic temp + rename; unreadable files are
 * left untouched; local paths/env/headers/secrets are stripped and start
 * only-this-machine; permission blocks are never applied without a click.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  engineItemId,
  parseEngineItemId,
  validateEngineItemValue,
  type EngineItemKind,
  type EngineItemStatus,
  type EngineItemValue,
  type EngineSettingsStatus,
} from "./contract";
import type { SharedItem } from "./store";

const SECRET_KEY_RE = /(?:secret|token|password|passwd|credential|apikey|api_key|privatekey|private_key|authorization|cookie)/i;
const SECRET_WORDS = new Set([
  "secret",
  "secrets",
  "token",
  "tokens",
  "password",
  "passwd",
  "credential",
  "credentials",
  "apikey",
  "api_key",
  "privatekey",
  "private_key",
  "authorization",
  "cookie",
]);
const LOCAL_DROP_KEYS: Record<string, string> = {
  command: "local command",
  cwd: "local path",
  directory: "local path",
  path: "local path",
  paths: "local path",
  file: "local path",
  files: "local path",
  workspace: "local path",
  environment: "environment",
  env: "environment",
  headers: "headers",
};

export interface EngineSettingsConfig {
  configDir: string;
  scanIntervalMs?: number;
  autoStart?: boolean;
  selfName?: () => string;
  isModelAvailable?: (ref: { providerID: string; modelID: string; variant?: string }) => boolean | Promise<boolean>;
}

export interface EngineSettingsDeps extends EngineSettingsConfig {
  stateFile: string;
  selfId: () => string;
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

interface EngineMeta {
  v: 1;
  local: Record<string, { present: boolean; hash: string | null }>;
  appliedHash: Record<string, string>;
  localReasons: Record<string, string[]>;
  notAvailable: Record<string, string>;
  restartNeeded: Record<string, boolean>;
  errors: Record<string, string>;
  error?: string;
}

interface JNode {
  start: number;
  end: number;
  type: "object" | "array" | "string" | "number" | "boolean" | "null";
  raw?: string;
  props?: Array<{ key: string; keyStart: number; value: JNode }>;
  items?: JNode[];
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashValue(value: unknown): string {
  return createHash("sha256").update(stable(value)).digest("hex");
}

function looksLikeKeyValue(value: string): boolean {
  const s = value.trim();
  if (s.length < 8 || /\s/.test(s)) return s.startsWith("Bearer ") || s.startsWith("Basic ");
  if (/^(sk[-_]|pk[-_]|oc_sk_|ghp_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}|-----BEGIN)/.test(s)) {
    return true;
  }
  return s.length >= 28 && /^[A-Za-z0-9_\-./+=]+$/.test(s) && /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}

function isLocalAddress(value: string): boolean {
  let host = "";
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) host = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".local") || host === "::1" || host === "[::1]") return true;
  if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.")) return true;
  const m = /^172\.(\d+)\./.exec(host);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  const t = /^100\.(\d+)\./.exec(host);
  if (t && Number(t[1]) >= 64 && Number(t[1]) <= 127) return true;
  return host.startsWith("fc") || host.startsWith("fd");
}

function localPathReason(value: string): boolean {
  return isAbsolute(value) || value.startsWith("~/") || value.startsWith("./") || value.startsWith("../") || /^[A-Za-z]:[\\/]/.test(value);
}

interface Sanitized {
  config: unknown;
  dropped: boolean;
  needsKey: boolean;
  reasons: Set<string>;
  hadKey: boolean;
}

function sanitizeValue(value: unknown, opts: { isMcp?: boolean } = {}): Sanitized {
  const reasons = new Set<string>();
  let dropped = false;
  let needsKey = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (looksLikeKeyValue(v)) {
        needsKey = true;
        dropped = true;
        reasons.add("key material");
        return undefined;
      }
      if (isLocalAddress(v)) {
        dropped = true;
        reasons.add("local/private address");
        return undefined;
      }
      if (localPathReason(v)) {
        dropped = true;
        reasons.add("local path");
        return undefined;
      }
      return v;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const item of v) {
        const next = walk(item);
        if (next !== undefined) out.push(next);
      }
      return out;
    }
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, raw] of Object.entries(obj)) {
        const lower = k.toLowerCase();
        if (SECRET_KEY_RE.test(k) || SECRET_WORDS.has(lower)) {
          dropped = true;
          needsKey = true;
          reasons.add("key material");
          continue;
        }
        if (LOCAL_DROP_KEYS[lower]) {
          dropped = true;
          reasons.add(LOCAL_DROP_KEYS[lower]!);
          if (lower === "headers" || lower === "environment" || lower === "env") needsKey = true;
          continue;
        }
        if (opts.isMcp && lower === "type" && raw === "local") reasons.add("local command");
        const next = walk(raw);
        if (next !== undefined) out[k] = next;
      }
      return out;
    }
    return v;
  };
  const config = walk(value);
  const hadKey = needsKey;
  return { config, dropped, needsKey: hadKey, reasons, hadKey };
}

function sanitizeObject(value: Record<string, unknown>, isMcp = false): {
  config: Record<string, unknown>;
  reasons: string[];
  needsKey: boolean;
} {
  const s = sanitizeValue(value, { isMcp });
  const reasons = [...s.reasons].sort();
  if (isMcp && value.type === "local" && !reasons.includes("local command")) reasons.push("local command");
  return {
    config: s.config && typeof s.config === "object" && !Array.isArray(s.config) ? (s.config as Record<string, unknown>) : {},
    reasons,
    needsKey: s.needsKey,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

// ---- minimal JSONC scanner/parser -----------------------------------------

function skipTrivia(text: string, pos: number): number {
  for (;;) {
    while (pos < text.length && /\s/.test(text[pos]!)) pos++;
    if (text[pos] === "/" && text[pos + 1] === "/") {
      pos += 2;
      while (pos < text.length && text[pos] !== "\n") pos++;
      continue;
    }
    if (text[pos] === "/" && text[pos + 1] === "*") {
      pos += 2;
      const end = text.indexOf("*/", pos);
      if (end < 0) throw new Error("unclosed comment");
      pos = end + 2;
      continue;
    }
    return pos;
  }
}

function parseNode(text: string, pos: number): { node: JNode; pos: number } {
  pos = skipTrivia(text, pos);
  const c = text[pos];
  if (c === "{") {
    const start = pos++;
    const props: Array<{ key: string; keyStart: number; value: JNode }> = [];
    for (;;) {
      pos = skipTrivia(text, pos);
      if (text[pos] === "}") return { node: { start, end: pos + 1, type: "object", props }, pos: pos + 1 };
      if (text[pos] !== '"') throw new Error("expected property name");
      const keyStart = pos;
      const keyParsed = parseNode(text, pos);
      const key = String(evalNode(keyParsed.node));
      pos = skipTrivia(text, keyParsed.pos);
      if (text[pos] !== ":") throw new Error("expected colon");
      pos++;
      const val = parseNode(text, pos);
      props.push({ key, keyStart, value: val.node });
      pos = skipTrivia(text, val.pos);
      if (text[pos] === ",") {
        pos++;
        continue;
      }
      if (text[pos] === "}") return { node: { start, end: pos + 1, type: "object", props }, pos: pos + 1 };
      throw new Error("expected comma or closing brace");
    }
  }
  if (c === "[") {
    const start = pos++;
    const items: JNode[] = [];
    for (;;) {
      pos = skipTrivia(text, pos);
      if (text[pos] === "]") return { node: { start, end: pos + 1, type: "array", items }, pos: pos + 1 };
      const val = parseNode(text, pos);
      items.push(val.node);
      pos = skipTrivia(text, val.pos);
      if (text[pos] === ",") {
        pos++;
        continue;
      }
      if (text[pos] === "]") return { node: { start, end: pos + 1, type: "array", items }, pos: pos + 1 };
      throw new Error("expected comma or closing bracket");
    }
  }
  if (c === '"') {
    let i = pos + 1;
    let esc = false;
    while (i < text.length) {
      const ch = text[i]!;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') {
        const raw = text.slice(pos, i + 1);
        return { node: { start: pos, end: i + 1, type: "string", raw }, pos: i + 1 };
      } else if (ch === "\n") break;
      i++;
    }
    throw new Error("unterminated string");
  }
  const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
  if (num) {
    const raw = num[0]!;
    return { node: { start: pos, end: pos + raw.length, type: "number", raw }, pos: pos + raw.length };
  }
  for (const lit of ["true", "false", "null"] as const) {
    if (text.startsWith(lit, pos)) {
      return {
        node: { start: pos, end: pos + lit.length, type: lit === "null" ? "null" : "boolean", raw: lit },
        pos: pos + lit.length,
      };
    }
  }
  throw new Error(`unexpected token at ${pos}`);
}

function evalNode(node: JNode): unknown {
  if (node.type === "object") {
    const out: Record<string, unknown> = {};
    for (const prop of node.props ?? []) out[prop.key] = evalNode(prop.value);
    return out;
  }
  if (node.type === "array") return (node.items ?? []).map(evalNode);
  if (node.type === "string") return JSON.parse(node.raw ?? '""');
  if (node.type === "number") return Number(node.raw);
  if (node.type === "boolean") return node.raw === "true";
  return null;
}

function parseJsonc(text: string): { root: JNode; value: Record<string, unknown> } {
  const { node, pos } = parseNode(text, 0);
  const end = skipTrivia(text, pos);
  if (end < text.length) throw new Error("trailing content");
  if (node.type !== "object") throw new Error("root must be an object");
  return { root: node, value: evalNode(node) as Record<string, unknown> };
}

function lineIndent(text: string, pos: number): string {
  const start = text.lastIndexOf("\n", pos - 1) + 1;
  const line = text.slice(start, pos);
  const m = /^[ \t]*/.exec(line);
  return m?.[0] ?? "";
}

function formatJson(value: unknown, indent: string): string {
  const raw = JSON.stringify(value, null, 2);
  if (raw === undefined) return "null";
  if (!raw.includes("\n")) return raw;
  return raw.split("\n").map((line, i) => (i === 0 ? line : indent + line)).join("\n");
}

function nodeAt(root: JNode, path: string[]): JNode | null {
  let cur: JNode | undefined = root;
  for (const key of path) {
    if (!cur || cur.type !== "object") return null;
    cur = cur.props?.find((p) => p.key === key)?.value;
  }
  return cur ?? null;
}

function valueAt(root: JNode, path: string[]): unknown {
  const node = nodeAt(root, path);
  return node ? evalNode(node) : undefined;
}

function insertProp(text: string, obj: JNode, key: string, value: unknown): string {
  const keyJson = JSON.stringify(key);
  const objIndent = lineIndent(text, obj.start);
  const props = obj.props ?? [];
  const closePos = obj.end - 1;
  if (props.length === 0) {
    const innerIndent = `${objIndent}  `;
    const inner = `${innerIndent}${keyJson}: ${formatJson(value, innerIndent)}`;
    if (text.slice(obj.start, obj.end).includes("\n")) {
      const insertPos = text.lastIndexOf("\n", closePos - 1) + 1;
      return text.slice(0, insertPos) + inner + "\n" + text.slice(insertPos);
    }
    return text.slice(0, obj.start) + `{\n${inner}\n${objIndent}}` + text.slice(obj.end);
  }
  const last = props[props.length - 1]!;
  const keyIndent = lineIndent(text, last.keyStart);
  const tail = text.slice(last.value.end, closePos);
  const hasComma = /(?:^|[\s\S]*?)\s*,\s*(?:$|\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.test(tail);
  let next = text;
  if (!hasComma) next = next.slice(0, last.value.end) + "," + next.slice(last.value.end);
  const adjustedClose = closePos + (hasComma ? 0 : 1);
  const closeLineStart = next.lastIndexOf("\n", adjustedClose - 1) + 1;
  const insertPos = next.slice(closeLineStart, adjustedClose).trim() === "" ? closeLineStart : adjustedClose;
  const propText = `${keyIndent}${keyJson}: ${formatJson(value, keyIndent)}\n`;
  return next.slice(0, insertPos) + propText + next.slice(insertPos);
}

function setPath(text: string, path: string[], value: unknown): string {
  const { root } = parseJsonc(text);
  const existing = nodeAt(root, path);
  if (existing) {
    const indent = lineIndent(text, existing.start);
    return text.slice(0, existing.start) + formatJson(value, indent) + text.slice(existing.end);
  }
  let depth = path.length - 1;
  while (depth > 0) {
    const parent = nodeAt(root, path.slice(0, depth));
    if (parent && parent.type === "object") break;
    depth--;
  }
  const parent = nodeAt(root, path.slice(0, depth));
  if (!parent || parent.type !== "object") throw new Error("parent is not an object");
  let nested: unknown = value;
  for (let i = path.length - 1; i > depth; i--) nested = { [path[i]!]: nested };
  return insertProp(text, parent, path[depth]!, nested);
}

function removePath(text: string, path: string[]): string {
  const { root } = parseJsonc(text);
  if (path.length === 0) throw new Error("empty path");
  const parent = nodeAt(root, path.slice(0, -1));
  if (!parent || parent.type !== "object") return text;
  const key = path[path.length - 1]!;
  const prop = parent.props?.find((p) => p.key === key);
  if (!prop) return text;
  let start = prop.keyStart;
  while (start > 0 && /[ \t]/.test(text[start - 1]!)) start--;
  if (start > 0 && text[start - 1] === "\n") start--;
  let end = prop.value.end;
  const after = text.slice(end);
  const comma = /^\s*,/.exec(after);
  if (comma) end += comma[0].length;
  else {
    let before = start;
    while (before > 0 && /\s/.test(text[before - 1]!)) before--;
    if (text[before - 1] === ",") start = before - 1;
  }
  let next = text.slice(0, start) + text.slice(end);
  if (/\{\s*,/.test(next)) next = next.replace(/\{\s*,/, "{");
  return next;
}

function applyFragment(text: string, path: string[], desired: unknown): string {
  const { root } = parseJsonc(text);
  const current = valueAt(root, path);
  if (isPlainObject(desired) && isPlainObject(current)) {
    let out = text;
    for (const [k, v] of Object.entries(desired)) out = applyFragment(out, [...path, k], v);
    return out;
  }
  if (deepEqual(current, desired)) return text;
  return setPath(text, path, desired);
}

// ---- engine item discovery -----------------------------------------------

interface Discovered {
  id: string;
  value: EngineItemValue;
  localOnly: boolean;
  reasons: string[];
  manualApply: boolean;
}

function parseModelRef(model: unknown): { providerID: string; modelID: string; variant?: string } | null {
  if (typeof model === "string") {
    const m = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(model);
    if (!m) return null;
    return { providerID: m[1]!, modelID: m[2]!, ...(m[3] ? { variant: m[3] } : {}) };
  }
  if (isPlainObject(model) && typeof model.providerID === "string" && typeof model.model === "string") {
    return {
      providerID: model.providerID,
      modelID: model.model,
      ...(typeof model.variant === "string" ? { variant: model.variant } : {}),
    };
  }
  return null;
}

function discoverEngineItems(cfg: Record<string, unknown>): Discovered[] {
  const out: Discovered[] = [];
  const add = (id: string, value: EngineItemValue, localOnly: boolean, reasons: string[], manualApply = false): void => {
    out.push({ id, value, localOnly, reasons, manualApply });
  };
  if (Object.prototype.hasOwnProperty.call(cfg, "model")) {
    const v = cfg.model;
    // Model refs never carry local paths; reject obviously local/secret refs into local-only.
    const s = typeof v === "string" ? sanitizeValue(v) : { config: v, reasons: new Set<string>(), needsKey: false };
    add("engine.model", { kind: "model", config: s.config, ...(s.needsKey ? { needsKey: true } : {}) }, s.reasons.size > 0 || s.needsKey, [...s.reasons]);
  }
  const legacySmall = cfg.small_model;
  const titleModel = isPlainObject(cfg.agents) && isPlainObject(cfg.agents.title) ? cfg.agents.title.model : undefined;
  if (legacySmall !== undefined || titleModel !== undefined) {
    const chosen = legacySmall !== undefined ? legacySmall : titleModel;
    add(
      "engine.small_model",
      { kind: "small_model", config: chosen },
      false,
      [],
    );
  }
  const agentRoot = isPlainObject(cfg.agents) ? cfg.agents : isPlainObject(cfg.agent) ? cfg.agent : null;
  if (agentRoot) {
    for (const [name, raw] of Object.entries(agentRoot)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || !isPlainObject(raw)) continue;
      const cfgObj: Record<string, unknown> = {};
      let permValue: unknown;
      let hasPerm = false;
      for (const [k, v] of Object.entries(raw)) {
        if (k === "permission" || k === "permissions") {
          permValue = v;
          hasPerm = true;
          continue;
        }
        cfgObj[k] = v;
      }
      const san = sanitizeObject(cfgObj);
      add(
        engineItemId("agent", name),
        { kind: "agent", name, config: san.config, ...(san.needsKey ? { needsKey: true } : {}) },
        san.reasons.length > 0,
        san.reasons,
      );
      if (hasPerm) {
        add(
          engineItemId("agent-permission", name),
          { kind: "agent-permission", name, config: permValue },
          false,
          [],
          true,
        );
      }
    }
  }
  const mcpRoot = isPlainObject(cfg.mcp) ? cfg.mcp : null;
  if (mcpRoot) {
    const servers: Record<string, unknown> = {};
    if (isPlainObject(mcpRoot.servers)) Object.assign(servers, mcpRoot.servers);
    for (const [k, v] of Object.entries(mcpRoot)) {
      if (k === "servers" || k === "timeout") continue;
      if (!Object.prototype.hasOwnProperty.call(servers, k)) servers[k] = v;
    }
    for (const [name, raw] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || !isPlainObject(raw)) continue;
      const san = sanitizeObject(raw, true);
      add(
        engineItemId("mcp", name),
        { kind: "mcp", name, config: san.config, ...(san.needsKey ? { needsKey: true } : {}) },
        san.reasons.length > 0,
        san.reasons,
      );
    }
  }
  const pluginLists: unknown[] = [];
  if (Array.isArray(cfg.plugins)) pluginLists.push(cfg.plugins);
  if (Array.isArray(cfg.plugin)) pluginLists.push(cfg.plugin);
  const pluginNames = new Set<string>();
  for (const list of pluginLists) {
    for (const entry of list as unknown[]) {
      let pkg = "";
      let entryObj: Record<string, unknown> | null = null;
      if (typeof entry === "string") pkg = entry;
      else if (isPlainObject(entry) && typeof entry.package === "string") {
        pkg = entry.package;
        entryObj = entry;
      }
      if (!pkg || pluginNames.has(pkg)) continue;
      pluginNames.add(pkg);
      let options: Record<string, unknown> | undefined;
      let reasons: string[] = [];
      let needsKey = false;
      if (entryObj && isPlainObject(entryObj.options)) {
        const sanOpts = sanitizeObject(entryObj.options);
        options = sanOpts.config;
        reasons = sanOpts.reasons;
        needsKey = sanOpts.needsKey;
      }
      const itemValue: EngineItemValue = {
        kind: "plugin",
        package: pkg,
        config: { package: pkg, ...(options && Object.keys(options).length > 0 ? { options } : {}) },
        ...(needsKey ? { needsKey: true } : {}),
      };
      add(engineItemId("plugin", pkg), itemValue, reasons.length > 0, reasons);
    }
  }
  const perm = cfg.permissions !== undefined ? cfg.permissions : cfg.permission;
  if (perm !== undefined) {
    add("engine.permission", { kind: "permission", config: perm }, false, [], true);
  }
  return out;
}

function resolveConfigPath(cfg: Record<string, unknown>, id: string): string[] | null {
  const parsed = parseEngineItemId(id);
  if (!parsed) return null;
  if (parsed.kind === "model") return ["model"];
  if (parsed.kind === "small_model") {
    if (Object.prototype.hasOwnProperty.call(cfg, "small_model")) return ["small_model"];
    return ["agents", "title", "model"];
  }
  if (parsed.kind === "permission") {
    if (Object.prototype.hasOwnProperty.call(cfg, "permissions")) return ["permissions"];
    if (Object.prototype.hasOwnProperty.call(cfg, "permission")) return ["permission"];
    return ["permissions"];
  }
  const name = parsed.name ?? "";
  if (parsed.kind === "agent" || parsed.kind === "agent-permission") {
    const agentsRoot = isPlainObject(cfg.agents) ? cfg.agents : null;
    const legacyRoot = isPlainObject(cfg.agent) ? cfg.agent : null;
    const inNew = agentsRoot && Object.prototype.hasOwnProperty.call(agentsRoot, name);
    const inOld = legacyRoot && Object.prototype.hasOwnProperty.call(legacyRoot, name);
    const rootKey = inNew || !!agentsRoot ? "agents" : inOld || !legacyRoot ? "agents" : "agent";
    if (parsed.kind === "agent") return [rootKey, name];
    const agentObj = isPlainObject((cfg[rootKey] as Record<string, unknown>)?.[name])
      ? ((cfg[rootKey] as Record<string, Record<string, unknown>>)[name]!)
      : null;
    const field = agentObj && Object.prototype.hasOwnProperty.call(agentObj, "permission") && !Object.prototype.hasOwnProperty.call(agentObj, "permissions")
      ? "permission"
      : "permissions";
    return [rootKey, name, field];
  }
  if (parsed.kind === "mcp") {
    const mcp = isPlainObject(cfg.mcp) ? cfg.mcp : null;
    const servers = mcp && isPlainObject(mcp.servers) ? mcp.servers : null;
    if (servers && Object.prototype.hasOwnProperty.call(servers, name)) return ["mcp", "servers", name];
    if (mcp && Object.prototype.hasOwnProperty.call(mcp, name) && name !== "timeout") return ["mcp", name];
    return ["mcp", "servers", name];
  }
  return null;
}

function patchPluginArray(text: string, cfg: Record<string, unknown>, pkg: string, desired: Record<string, unknown> | null): string {
  const rootKey = Array.isArray(cfg.plugins) ? "plugins" : Array.isArray(cfg.plugin) ? "plugin" : "plugins";
  let work = text;
  let { root, value } = parseJsonc(work);
  if (!Array.isArray(value[rootKey])) {
    work = setPath(work, [rootKey], desired ? [desired] : []);
    return work;
  }
  let arrNode = nodeAt(root, [rootKey])!;
  const items = arrNode.items ?? [];
  let foundIndex = -1;
  let existing: unknown;
  for (let i = 0; i < items.length; i++) {
    const v = evalNode(items[i]!);
    const p = typeof v === "string" ? v : isPlainObject(v) && typeof v.package === "string" ? v.package : "";
    if (p === pkg) {
      foundIndex = i;
      existing = v;
      break;
    }
  }
  if (!desired) {
    if (foundIndex < 0) return text;
    const node = items[foundIndex]!;
    const itemList = arrNode.items ?? [];
    let start = node.start;
    while (start > 0 && /\s/.test(text[start - 1]!)) start--;
    if (start > 0 && text[start - 1] === ",") start--;
    let end = node.end;
    if (foundIndex === itemList.length - 1) {
      let before = start;
      while (before > 0 && /\s/.test(text[before - 1]!)) before--;
      if (text[before - 1] === ",") start = before - 1;
    } else {
      const comma = /^\s*,/.exec(text.slice(end));
      if (comma) end += comma[0].length;
    }
    return text.slice(0, start) + text.slice(end);
  }
  const desiredOptions = isPlainObject(desired.options) ? desired.options : undefined;
  const existingObj = isPlainObject(existing) ? existing : null;
  const merged: Record<string, unknown> = {
    ...(existingObj ?? {}),
    ...desired,
    ...(existingObj && isPlainObject(existingObj.options) && desiredOptions
      ? { options: { ...existingObj.options, ...desiredOptions } }
      : {}),
  };
  if (!merged.options || (isPlainObject(merged.options) && Object.keys(merged.options).length === 0)) delete merged.options;
  const writeValue = existingObj || merged.options ? merged : pkg;
  if (foundIndex >= 0) {
    const node = items[foundIndex]!;
    const indent = lineIndent(text, node.start);
    return text.slice(0, node.start) + formatJson(writeValue, indent) + text.slice(node.end);
  }
  // append
  const closePos = arrNode.end - 1;
  const last = items[items.length - 1];
  if (!last) {
    const indent = `${lineIndent(text, arrNode.start)}  `;
    const inner = `${indent}${formatJson(writeValue, indent)}`;
    if (text.slice(arrNode.start, arrNode.end).includes("\n")) {
      const insertPos = text.lastIndexOf("\n", closePos - 1) + 1;
      return text.slice(0, insertPos) + inner + "\n" + text.slice(insertPos);
    }
    return text.slice(0, arrNode.start) + `[\n${inner}\n${lineIndent(text, arrNode.start)}]` + text.slice(arrNode.end);
  }
  let next = text;
  const tail = next.slice(last.end, closePos);
  const hasComma = /^\s*,/.test(tail) || /\s*,\s*(?:$|\/\/[^\n]*)/.test(tail);
  if (!hasComma) next = next.slice(0, last.end) + "," + next.slice(last.end);
  const adjustedClose = closePos + (hasComma ? 0 : 1);
  const indent = lineIndent(text, last.start);
  const closeLineStart = next.lastIndexOf("\n", adjustedClose - 1) + 1;
  const insertPos = next.slice(closeLineStart, adjustedClose).trim() === "" ? closeLineStart : adjustedClose;
  const itemText = `${indent}${formatJson(writeValue, indent)}\n`;
  return next.slice(0, insertPos) + itemText + next.slice(insertPos);
}

function resolveConfigFile(configDir: string): string {
  const jsonc = join(configDir, "opencode.jsonc");
  if (existsSync(jsonc)) return jsonc;
  const json = join(configDir, "opencode.json");
  if (existsSync(json)) return json;
  return jsonc;
}

function backupConfig(file: string, text: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const base = basename(file);
    const stamp = Date.now();
    const dest = `${file}.bak.shared-${stamp}`;
    writeFileSync(dest, text, { mode: 0o600 });
    const ours = readdirSync(dirname(file))
      .filter((n) => n.startsWith(`${base}.bak.shared-`))
      .sort();
    while (ours.length > 5) {
      const drop = ours.shift();
      if (drop) unlinkSync(join(dirname(file), drop));
    }
  } catch {
    /* best effort; the item backup still holds the previous value */
  }
}

export function createEngineSettings(deps: EngineSettingsDeps): EngineSettingsManager {
  const metaPath = join(dirname(deps.stateFile), `${deps.stateFile.split("/").pop()!.replace(/\.json$/i, "")}.engine.json`);
  let meta: EngineMeta = loadMeta();
  let scanPromise: Promise<EngineSettingsStatus> | null = null;
  let applyChain: Promise<void> = Promise.resolve();
  let started = false;
  let interval: ReturnType<typeof setInterval> | null = null;
  const pendingRetry = new Map<string, ReturnType<typeof setTimeout>>();

  function loadMeta(): EngineMeta {
    const base: EngineMeta = {
      v: 1,
      local: {},
      appliedHash: {},
      localReasons: {},
      notAvailable: {},
      restartNeeded: {},
      errors: {},
    };
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<EngineMeta>;
      if (!raw || raw.v !== 1) return base;
      for (const k of ["local", "appliedHash", "localReasons", "notAvailable", "restartNeeded", "errors"] as const) {
        if (raw[k] && typeof raw[k] === "object") (base as unknown as Record<string, unknown>)[k] = raw[k];
      }
      if (typeof raw.error === "string") base.error = raw.error;
    } catch {
      /* fresh */
    }
    return base;
  }

  function saveMeta(): void {
    try {
      mkdirSync(dirname(metaPath), { recursive: true, mode: 0o700 });
      const tmp = `${metaPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, metaPath);
    } catch {
      /* best effort */
    }
  }

  function selfName(): string {
    return deps.selfName?.() || "this machine";
  }

  function originName(id: string): string {
    if (id === deps.selfId()) return selfName();
    return id;
  }

  function notify(): void {
    saveMeta();
    deps.notifyRefresh();
  }

  function hashItemValue(value: unknown): string {
    return hashValue(value);
  }

  function configFile(): string {
    return resolveConfigFile(deps.configDir);
  }

  function discoverFromDisk(): { ok: true; items: Discovered[]; file: string; text: string } | { ok: false; error: string; file: string } {
    const file = configFile();
    let text = "";
    if (existsSync(file)) {
      try {
        text = readFileSync(file, "utf8");
      } catch {
        return { ok: false, error: "opencode config is unreadable — doing nothing", file };
      }
      try {
        const parsed = parseJsonc(text);
        return { ok: true, items: discoverEngineItems(parsed.value), file, text };
      } catch {
        return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing", file };
      }
    }
    return { ok: true, items: [], file, text: "" };
  }

  function pushLocalItem(item: Discovered): void {
    const items = deps.getItems();
    const existing = items[item.id];
    const hash = hashItemValue(item.value);
    meta.local[item.id] = { present: true, hash };
    meta.localReasons[item.id] = item.reasons;
    const pendingRemote = existing && existing.origin !== deps.selfId() && meta.appliedHash[item.id] === hash;
    if (pendingRemote) return;
    if (!existing) {
      deps.putItem(item.id, item.value, { localOnly: item.localOnly });
      meta.appliedHash[item.id] = hash;
      return;
    }
    if (!deepEqual(existing.value, item.value) || existing.deleted) {
      deps.putItem(item.id, item.value);
      meta.appliedHash[item.id] = hash;
    }
  }

  async function doScan(): Promise<EngineSettingsStatus> {
    const disk = discoverFromDisk();
    if (!disk.ok) {
      meta.error = disk.error;
      saveMeta();
      deps.notifyRefresh();
      return getStatusPayload();
    }
    meta.error = undefined;
    const seen = new Set<string>();
    for (const item of disk.items) {
      seen.add(item.id);
      pushLocalItem(item);
    }
    const items = deps.getItems();
    for (const [id, item] of Object.entries(items)) {
      if (!parseEngineItemId(id) || seen.has(id)) continue;
      const local = meta.local[id];
      if (!local?.present) continue;
      meta.local[id] = { present: false, hash: null };
      if (item.deleted) continue;
      deps.deleteItem(id);
    }
    saveMeta();
    for (const [id, item] of Object.entries(items)) {
      const parsed = parseEngineItemId(id);
      if (!parsed || item.localOnly) continue;
      const local = meta.local[id];
      const itemHash = item.deleted ? null : hashItemValue(item.value);
      if (item.deleted || local?.hash !== itemHash) enqueueApply(id, false);
    }
    deps.notifyRefresh();
    return getStatusPayload();
  }

  function scanNow(): Promise<EngineSettingsStatus> {
    if (scanPromise) return scanPromise;
    scanPromise = doScan().finally(() => {
      scanPromise = null;
    });
    return scanPromise;
  }

  function getStatusPayload(): EngineSettingsStatus {
    const items = deps.getItems();
    const ids = new Set<string>();
    for (const id of Object.keys(items)) if (parseEngineItemId(id)) ids.add(id);
    for (const id of Object.keys(meta.local)) if (parseEngineItemId(id)) ids.add(id);
    const entries: Record<string, EngineItemStatus> = {};
    for (const id of [...ids].sort()) {
      const parsed = parseEngineItemId(id)!;
      const item = items[id];
      const local = meta.local[id];
      const localPresent = local?.present === true;
      const localHash = localPresent ? local.hash ?? null : null;
      const itemHash = item && !item.deleted ? hashItemValue(item.value) : null;
      const value = item && !item.deleted && validateEngineItemValue(id, item.value) ? item.value : undefined;
      const differs = item ? (item.deleted ? localPresent : !localPresent || localHash !== itemHash) : localPresent;
      const manualApply = parsed.kind === "permission" || parsed.kind === "agent-permission";
      entries[id] = {
        id,
        kind: parsed.kind,
        name: parsed.name ?? null,
        localOnly: item?.localOnly === true,
        originName: item ? originName(item.origin) : null,
        differs,
        ...(meta.notAvailable[id] ? { notAvailableModel: meta.notAvailable[id] } : {}),
        needsKey: value?.needsKey === true,
        localReasons: meta.localReasons[id] ?? [],
        restartNeeded: meta.restartNeeded[id] === true,
        manualApply,
        ...(meta.errors[id] ? { error: meta.errors[id] } : {}),
      };
    }
    return {
      file: configFile(),
      ...(meta.error ? { error: meta.error } : {}),
      entries,
      machineName: selfName(),
    };
  }

  function modelRefOf(parsedKind: EngineItemKind, config: unknown): { model: unknown; kind: EngineItemKind } | null {
    if (parsedKind === "model" || parsedKind === "small_model") return { model: config, kind: parsedKind };
    if (parsedKind === "agent" && isPlainObject(config) && config.model !== undefined) {
      return { model: config.model, kind: parsedKind };
    }
    return null;
  }

  async function applyOne(id: string, force: boolean): Promise<void> {
    const parsed = parseEngineItemId(id);
    if (!parsed) return;
    const item = deps.getItems()[id];
    if (!item) return;
    const manualApply = parsed.kind === "permission" || parsed.kind === "agent-permission";
    if (item.localOnly) return;
    if (manualApply && item.origin !== deps.selfId() && !force) return;
    if (!item.deleted && !validateEngineItemValue(id, item.value)) {
      meta.errors[id] = "invalid engine item";
      notify();
      return;
    }
    if (item.deleted) {
      if (manualApply && !force && item.origin !== deps.selfId()) return;
      const file = configFile();
      if (!existsSync(file)) return;
      try {
        const text = readFileSync(file, "utf8");
        const { value: cfg } = parseJsonc(text);
        let next = text;
        if (parsed.kind === "plugin") {
          next = patchPluginArray(text, cfg, parsed.name ?? "", null);
        } else {
          const path = resolveConfigPath(cfg, id);
          if (path) next = removePath(text, path);
        }
        if (next !== text) {
          backupConfig(file, text);
          const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
          writeFileSync(tmp, next, { mode: 0o600 });
          renameSync(tmp, file);
          meta.restartNeeded[id] = true;
        }
        meta.local[id] = { present: false, hash: null };
        meta.appliedHash[id] = "";
        delete meta.errors[id];
        notify();
      } catch {
        meta.errors[id] = "opencode config is unreadable — doing nothing";
        notify();
      }
      return;
    }
    const value = item.value as EngineItemValue;
    const modelInfo = modelRefOf(parsed.kind, value.config);
    if (modelInfo) {
      const ref = parseModelRef(modelInfo.model);
      if (ref && deps.isModelAvailable) {
        let available: boolean;
        try {
          available = await deps.isModelAvailable(ref);
        } catch {
          available = true;
        }
        if (!available) {
          meta.notAvailable[id] = typeof modelInfo.model === "string"
            ? modelInfo.model
            : `${ref.providerID}/${ref.modelID}${ref.variant ? `#${ref.variant}` : ""}`;
          delete meta.errors[id];
          notify();
          return;
        }
      }
    }
    const file = configFile();
    const applyText = (baseText: string): { next: string; ok: boolean } => {
      let cfg: Record<string, unknown>;
      try {
        cfg = parseJsonc(baseText).value;
      } catch {
        return { next: baseText, ok: false };
      }
      if (parsed.kind === "plugin") {
        const desired = isPlainObject(value.config) ? value.config : { package: parsed.name ?? "" };
        return { next: patchPluginArray(baseText, cfg, parsed.name ?? desired.package as string ?? "", desired), ok: true };
      }
      const path = resolveConfigPath(cfg, id);
      if (!path) return { next: baseText, ok: false };
      if (manualApply) {
        return { next: setPath(baseText, path, value.config), ok: true };
      }
      return { next: applyFragment(baseText, path, value.config), ok: true };
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      let text = "";
      try {
        text = existsSync(file) ? readFileSync(file, "utf8") : "{\n}\n";
        if (!existsSync(file)) mkdirSync(dirname(file), { recursive: true });
      } catch {
        meta.errors[id] = "opencode config is unreadable — doing nothing";
        notify();
        return;
      }
      const result = applyText(text);
      if (!result.ok) {
        meta.errors[id] = "opencode config is unreadable or invalid JSONC — doing nothing";
        notify();
        return;
      }
      if (result.next === text) {
        delete meta.errors[id];
        delete meta.notAvailable[id];
        meta.local[id] = { present: true, hash: hashItemValue(value) };
        meta.appliedHash[id] = hashItemValue(value);
        notify();
        return;
      }
      // Re-read immediately before writing: a concurrent disk edit is never overwritten.
      let current = "";
      try {
        current = existsSync(file) ? readFileSync(file, "utf8") : "";
      } catch {
        current = "";
      }
      if (existsSync(file) && current !== text) continue;
      try {
        if (existsSync(file)) backupConfig(file, text);
        const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
        writeFileSync(tmp, result.next, { mode: 0o600 });
        renameSync(tmp, file);
      } catch {
        meta.errors[id] = "could not write opencode config — doing nothing";
        notify();
        return;
      }
      delete meta.errors[id];
      delete meta.notAvailable[id];
      meta.local[id] = { present: true, hash: hashItemValue(value) };
      meta.appliedHash[id] = hashItemValue(value);
      meta.restartNeeded[id] = true;
      notify();
      return;
    }
    meta.errors[id] = "opencode config changed on disk meanwhile — will read again";
    notify();
  }

  function enqueueApply(id: string, force: boolean): void {
    if (!force) {
      const old = pendingRetry.get(id);
      if (old) clearTimeout(old);
      pendingRetry.delete(id);
    }
    applyChain = applyChain
      .catch(() => undefined)
      .then(async () => {
        try {
          await applyOne(id, force);
        } catch (err) {
          meta.errors[id] = err instanceof Error ? err.message : String(err);
          notify();
        }
      });
  }

  function onItemsChanged(keys: string[]): void {
    for (const id of keys) {
      if (parseEngineItemId(id)) enqueueApply(id, false);
    }
  }

  async function applyNow(id: string): Promise<{ ok: boolean; error?: string }> {
    const parsed = parseEngineItemId(id);
    if (!parsed) return { ok: false, error: "unknown engine item" };
    const manual = parsed.kind === "permission" || parsed.kind === "agent-permission";
    await applyOne(id, manual);
    const err = meta.errors[id];
    return err ? { ok: false, error: err } : { ok: true };
  }

  function start(): void {
    if (started) return;
    started = true;
    void scanNow().catch(() => undefined);
    const ms = deps.scanIntervalMs ?? 10_000;
    if (ms > 0) {
      interval = setInterval(() => void scanNow().catch(() => undefined), ms);
      interval.unref?.();
    }
  }

  if (deps.autoStart !== false) start();

  return {
    onItemsChanged,
    getStatusPayload,
    scanNow,
    applyNow,
    start,
  };
}
