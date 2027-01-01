/** OpenCode engine item rules: strict per-kind checks, old/new form reading and valid 2.7 apply planning. */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { JSONPath } from "jsonc-parser";
import {
  ENGINE_BUILTIN_AGENTS, decodePunycodeHost, engineItemId, parseEngineItemId,
  type EngineItemValue, type EnginePermissionRule,
} from "./contract";

export type EngineParts = NonNullable<ReturnType<typeof parseEngineItemId>>;
export interface EngineChange { path: JSONPath; value: unknown; insert?: boolean }
export type Valid<T> = { ok: true; value: T } | { ok: false; reasons: string[] };
export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const has = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const unique = (xs: string[]): string[] => [...new Set(xs)].sort();
export const hashValue = (v: unknown): string => createHash("sha256").update(stable(v)).digest("hex");
export const deepEqual = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const NPM_PKG_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EFFECTS = new Set(["allow", "ask", "deny"]);
const AGENT_FIELDS = new Set(["model", "system", "description", "mode", "hidden", "color", "steps", "disabled"]);
const SECRET_KEY_RE = /(?:secret|token|password|passwd|credential|apikey|api_key|apiKey|privatekey|private_key|authorization|cookie)/i;
const SECRET_WORDS = new Set(["secret", "secrets", "token", "tokens", "password", "passwd", "credential", "credentials", "apikey", "privatekey"]);
const LOCAL_FIELDS: Record<string, string> = {
  command: "local command", cwd: "local path", directory: "local path", path: "local path", paths: "local path",
  file: "local path", files: "local path", workspace: "local path", environment: "environment", env: "environment",
  headers: "headers",
};
const fail = (...reasons: string[]): Valid<never> => ({ ok: false, reasons: unique(reasons) });

function isSecretKey(k: string): boolean {
  return SECRET_KEY_RE.test(k) || k.toLowerCase().split(/[^a-z0-9]+/).some((t) => SECRET_WORDS.has(t));
}
function looksLikeKey(v: string): boolean {
  const s = v.trim();
  if (/\s/.test(s)) return /^Bearer\s+\S+|^Basic\s+\S+/i.test(s);
  if (s.length < 8) return false;
  if (/^(sk[-_]|pk[-_]|oc_sk_|ghp_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}|-----BEGIN)/.test(s)) return true;
  return s.length >= 28 && /^[A-Za-z0-9_\-./+=]+$/.test(s) && /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}
function isLocalPathLike(input: string, depth = 0): boolean {
  const s = input.trim();
  if (!s) return false;
  if (isAbsolute(s) || /^[\\/]/.test(s) || /^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith("~") || s.startsWith("./") || s.startsWith("../")) return true;
  if (/^file:/i.test(s) || /\{\s*(?:file|env|path)\s*:/i.test(s)) return true;
  if (/%2f|%5c|%7e|%3a%5c/i.test(s)) {
    try {
      const decoded = decodeURIComponent(s);
      if (decoded !== s && depth < 2 && isLocalPathLike(decoded, depth + 1)) return true;
    } catch { /* not percent-encoded */ }
  }
  return false;
}
function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const out = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return out.every((n) => n >= 0 && n <= 255) ? out : null;
}
function isGlobalIPv4(o: number[]): boolean {
  const [a, b, c, d] = o as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 52 && c === 193) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  void d;
  return true;
}
function parseIPv6(raw: string): number[] | null {
  let s = raw.toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  let tail4: number[] | null = null;
  if (s.includes(".")) {
    const idx = s.lastIndexOf(":");
    if (idx < 0) return null;
    const v4 = parseIPv4(s.slice(idx + 1));
    if (!v4) return null;
    tail4 = v4;
    s = s.slice(0, idx);
  }
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const out: number[] = [];
    for (const part of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };
  let groups: number[];
  if (s.includes("::")) {
    if (s.indexOf("::") !== s.lastIndexOf("::")) return null;
    const [l, r] = s.split("::");
    const left = parseSide(l ?? ""), right = parseSide(r ?? "");
    if (!left || !right) return null;
    const fill = 8 - left.length - right.length - (tail4 ? 2 : 0);
    if (fill < 1) return null;
    groups = [...left, ...Array(fill).fill(0), ...right];
  } else {
    const parsed = parseSide(s);
    if (!parsed) return null;
    groups = parsed;
  }
  if (tail4) groups.push((tail4[0]! << 8) | tail4[1]!, (tail4[2]! << 8) | tail4[3]!);
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => [(g >> 8) & 255, g & 255]);
}
function isGlobalIPv6(bytes: number[]): boolean {
  const b0 = bytes[0]!, b1 = bytes[1]!, b2 = bytes[2]!, b3 = bytes[3]!;
  // ::/96 (unspecified, loopback, IPv4-compatible) and ::ffff:0:0/96 (IPv4-mapped).
  if (bytes.slice(0, 10).every((x) => x === 0) &&
    ((bytes[10] === 0xff && bytes[11] === 0xff) || bytes.slice(10, 12).every((x) => x === 0))) return false;
  if (b0 === 0x00 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b) return false; // NAT64
  if (b0 === 0x01 && b1 === 0x00 && bytes.slice(2, 8).every((x) => x === 0)) return false; // 100::/64
  if ((b0 & 0xe0) !== 0x20) return false; // only global unicast 2000::/3
  if (b0 === 0x20 && b1 === 0x01) {
    if (b2 === 0x0d && b3 === 0xb8) return false; // 2001:db8::/32 documentation
    if (b2 === 0x00 && b3 === 0x00) return false; // 2001::/32 Teredo
    if (b2 === 0x00 && b3 === 0x02) return false; // 2001:2::/48 benchmarking
    if (b2 === 0x00 && ((b3 & 0xf0) === 0x10 || (b3 & 0xf0) === 0x20)) return false; // ORCHID
  }
  if (b0 === 0x20 && b1 === 0x02) {
    const embedded = [bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!];
    if (!isGlobalIPv4(embedded)) return false; // 6to4 embedded IPv4
  }
  if (b0 === 0x3f && b1 === 0xff && (b2 & 0xf0) === 0x00) return false; // 3fff::/20 documentation
  return true;
}
const WILDCARD_HOSTS = [
  "nip.io", "sslip.io", "xip.io", "lvh.me", "localtest.me",
  "localhost.direct", "local.gd",
];
const RESERVED_BARE_NAMES = new Set([
  "localhost", "localhost.localdomain", "local", "internal", "localdomain",
  "home.arpa", "in-addr.arpa", "ip6.arpa", "arpa",
]);
function hostReasons(hostname: string): string[] {
  const raw = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!raw) return ["local/private address"];
  const decoded = decodePunycodeHost(raw).toLowerCase();
  const bad = (name: string): boolean => {
    if (!name || name.endsWith(".")) return true;
    if (RESERVED_BARE_NAMES.has(name)) return true;
    if (name.endsWith(".localhost") || name.endsWith(".localhost.localdomain")) return true;
    if (name.endsWith(".local") || name.endsWith(".internal") || name.endsWith(".localdomain")) return true;
    if (name.endsWith(".home.arpa") || name.endsWith(".in-addr.arpa") || name.endsWith(".ip6.arpa")) return true;
    for (const d of WILDCARD_HOSTS) if (name === d || name.endsWith(`.${d}`)) return true;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) {
      const v4 = parseIPv4(name);
      return !v4 || !isGlobalIPv4(v4);
    }
    if (name.includes(":")) {
      const v6 = parseIPv6(name);
      return !v6 || !isGlobalIPv6(v6);
    }
    if (!name.includes(".")) return true;
    return false;
  };
  return bad(raw) || bad(decoded) ? ["local/private address"] : [];
}
function urlReasons(raw: string, requireHttps: boolean): string[] {
  const s = raw.trim();
  if (isLocalPathLike(s)) return ["local path"];
  let u: URL;
  try { u = new URL(s); } catch { return ["not supported: url"]; }
  const out: string[] = [];
  if (u.protocol === "file:") return ["local path"];
  if (requireHttps ? u.protocol !== "https:" : !/^https?:$/.test(u.protocol)) out.push("not supported: url");
  if (u.username || u.password) out.push("credentials");
  if (u.search || s.includes("?")) out.push("query");
  if (u.hash || s.includes("#")) out.push("query");
  out.push(...hostReasons(u.hostname));
  if (looksLikeKey(u.pathname)) out.push("key material");
  return unique(out);
}
function textReasons(s: string, opts: { path?: boolean; url?: boolean; secret?: boolean }): string[] {
  const out: string[] = [];
  if (isLocalPathLike(s)) out.push("local path");
  if (opts.url && /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) out.push(...(/^file:/i.test(s) ? ["local path"] : urlReasons(s, false)));
  if (opts.secret && looksLikeKey(s)) out.push("key material");
  return out;
}
const HOME_PATH_RE = /(?:^|[^A-Za-z0-9_])(?:~[\\/]|\/(?:home|Users|root)\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[^\\\s]+|\$HOME[\\/])/;
const INLINE_SECRET_RE = /(?:^|[^A-Za-z0-9])(?:sk[-_]|pk[-_]|oc_sk_|ghp_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}|-----BEGIN)/;
const INLINE_AUTH_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i;
function containsSecretText(s: string): boolean {
  if (INLINE_SECRET_RE.test(s) || INLINE_AUTH_RE.test(s)) return true;
  const candidates = s.match(/[A-Za-z0-9_\-./+=]{28,}/g) ?? [];
  return candidates.some((c) => looksLikeKey(c));
}
function agentTextReasons(s: string): string[] {
  const out = textReasons(s, { path: true, url: true });
  if (HOME_PATH_RE.test(s)) out.push("home path");
  if (containsSecretText(s)) out.push("key material");
  return unique(out);
}
function optionReasons(v: unknown, depth = 0): string[] {
  if (depth > 8) return ["not supported: options"];
  if (typeof v === "string") return textReasons(v, { path: true, url: true, secret: true });
  if (Array.isArray(v)) return unique(v.flatMap((x) => optionReasons(x, depth + 1)));
  if (!isObj(v)) return [];
  const out: string[] = [];
  for (const [k, val] of Object.entries(v)) {
    if (isSecretKey(k)) out.push("key material");
    const lk = k.toLowerCase();
    if (LOCAL_FIELDS[lk]) out.push(LOCAL_FIELDS[lk]!);
    out.push(...optionReasons(val, depth + 1));
  }
  return unique(out);
}

const BAD_MODEL_CHARS = /[\s\u0000-\u001f\u007f]/;
export function validModel(v: unknown): Valid<unknown> {
  if (typeof v === "string") {
    return !BAD_MODEL_CHARS.test(v) && /^[^/#]+\/[^#]+(?:#[^#]+)?$/.test(v)
      ? { ok: true, value: v } : fail("not supported: model");
  }
  if (!isObj(v)) return fail("not supported: model");
  const reasons: string[] = [];
  for (const k of Object.keys(v)) if (!["providerID", "model", "variant"].includes(k)) reasons.push(`not supported: ${k}`);
  if (typeof v.providerID !== "string" || !v.providerID || BAD_MODEL_CHARS.test(v.providerID) || /[/#]/.test(v.providerID)) reasons.push("not supported: model");
  if (typeof v.model !== "string" || !v.model || BAD_MODEL_CHARS.test(v.model) || v.model.includes("#")) reasons.push("not supported: model");
  if (v.variant !== undefined && (typeof v.variant !== "string" || !v.variant || BAD_MODEL_CHARS.test(v.variant) || v.variant.includes("#"))) reasons.push("not supported: model");
  if (reasons.length) return fail(...reasons);
  return { ok: true, value: { providerID: v.providerID, model: v.model, ...(v.variant !== undefined ? { variant: v.variant } : {}) } };
}
function validMcp(raw: unknown): Valid<Record<string, unknown>> {
  if (!isObj(raw)) return fail("not supported: mcp server");
  const reasons: string[] = [];
  if (raw.type !== "remote") reasons.push(raw.type === "local" ? "local command" : "not supported: type");
  for (const [k, v] of Object.entries(raw)) {
    if (k === "type") continue;
    if (k === "url") {
      if (typeof v !== "string") reasons.push("not supported: url");
      else reasons.push(...urlReasons(v, true));
    } else if (k === "disabled") {
      if (typeof v !== "boolean") reasons.push("not supported: disabled");
    } else if (k === "timeout") {
      if (!isObj(v)) reasons.push("not supported: timeout");
      else for (const [tk, tv] of Object.entries(v)) {
        if (!["startup", "catalog", "execution"].includes(tk) || typeof tv !== "number" || !Number.isInteger(tv) || tv <= 0) reasons.push("not supported: timeout");
      }
    } else if (k === "headers") reasons.push("headers");
    else if (k === "environment" || k === "env") reasons.push("environment");
    else if (k === "command") reasons.push("local command");
    else if (k === "cwd") reasons.push("local path");
    else if (k === "oauth") reasons.push("key material");
    else reasons.push(`not supported: ${k}`);
  }
  if (typeof raw.url !== "string" || !raw.url) reasons.push("not supported: url");
  if (reasons.length) return fail(...reasons);
  const out: Record<string, unknown> = { type: "remote", url: raw.url };
  if (typeof raw.disabled === "boolean") out.disabled = raw.disabled;
  if (isObj(raw.timeout)) out.timeout = Object.fromEntries(Object.entries(raw.timeout));
  return { ok: true, value: out };
}
function validPackage(pkg: unknown): Valid<string> {
  if (typeof pkg !== "string" || !pkg) return fail("not supported: package");
  if (isLocalPathLike(pkg) || pkg.includes(":") || pkg.includes("\\") || pkg.includes("%") || /(?:^|\/)\.\.?(?:\/|$)/.test(pkg)) return fail("local path");
  return NPM_PKG_RE.test(pkg) ? { ok: true, value: pkg } : fail("not supported: package");
}
function validPluginConfig(raw: unknown): Valid<{ package: string; options?: Record<string, unknown> }> {
  if (!isObj(raw)) return fail("not supported: plugin");
  const reasons: string[] = [];
  for (const k of Object.keys(raw)) if (k !== "package" && k !== "options") reasons.push(`not supported: ${k}`);
  const p = validPackage(raw.package);
  if (!p.ok) reasons.push(...p.reasons);
  if (raw.options !== undefined) {
    if (!isObj(raw.options)) reasons.push("not supported: options");
    else reasons.push(...optionReasons(raw.options));
  }
  if (reasons.length || !p.ok) return fail(...reasons);
  const out: { package: string; options?: Record<string, unknown> } = { package: p.value };
  if (raw.options !== undefined) out.options = raw.options as Record<string, unknown>;
  return { ok: true, value: out };
}
export function validRules(raw: unknown): Valid<EnginePermissionRule[]> {
  if (!Array.isArray(raw)) return fail("not supported: permissions");
  const out: EnginePermissionRule[] = [];
  const reasons: string[] = [];
  for (const item of raw) {
    if (!isObj(item)) { reasons.push("not supported: rule"); continue; }
    for (const k of Object.keys(item)) if (!["action", "resource", "effect"].includes(k)) reasons.push(`not supported: ${k}`);
    const { action, resource, effect } = item;
    if (typeof action !== "string" || !action) reasons.push("not supported: action");
    if (typeof resource !== "string" || !resource) reasons.push("not supported: resource");
    if (typeof effect !== "string" || !EFFECTS.has(effect)) reasons.push("not supported: effect");
    if (typeof action === "string") reasons.push(...textReasons(action, { path: true, url: true }));
    if (typeof resource === "string") reasons.push(...textReasons(resource, { path: true, url: true }));
    if (typeof action === "string" && typeof resource === "string" && typeof effect === "string" && EFFECTS.has(effect)) {
      out.push({ action, resource, effect: effect as EnginePermissionRule["effect"] });
    }
  }
  return reasons.length ? fail(...reasons) : { ok: true, value: out };
}
function validAgentConfig(raw: unknown): Valid<Record<string, unknown>> {
  if (!isObj(raw)) return fail("not supported: agent");
  const reasons: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!AGENT_FIELDS.has(k)) { reasons.push(`not supported: ${k}`); continue; }
    if (k === "model") {
      const m = validModel(v);
      if (!m.ok) reasons.push(...m.reasons); else out.model = m.value;
    } else if (k === "system" || k === "description") {
      if (typeof v !== "string") reasons.push(`not supported: ${k}`);
      else { reasons.push(...agentTextReasons(v)); out[k] = v; }
    } else if (k === "mode") {
      if (v !== "subagent" && v !== "primary" && v !== "all") reasons.push("not supported: mode"); else out.mode = v;
    } else if (k === "hidden" || k === "disabled") {
      if (typeof v !== "boolean") reasons.push(`not supported: ${k}`); else out[k] = v;
    } else if (k === "color") {
      if (typeof v !== "string" || !/^#[0-9a-fA-F]{6}$/.test(v)) reasons.push("not supported: color"); else out.color = v;
    } else if (k === "steps") {
      if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) reasons.push("not supported: steps"); else out.steps = v;
    }
  }
  return reasons.length ? fail(...reasons) : { ok: true, value: out };
}
function flattenPermissionMap(v: unknown): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (!isObj(v)) return null;
  const out: unknown[] = [];
  for (const [action, val] of Object.entries(v)) {
    if (typeof val === "string" && EFFECTS.has(val)) out.push({ action, resource: "*", effect: val });
    else if (isObj(val)) {
      for (const [resource, eff] of Object.entries(val)) {
        if (typeof eff !== "string" || !EFFECTS.has(eff)) return null;
        out.push({ action, resource, effect: eff });
      }
    } else return null;
  }
  return out;
}
function flattenToolsMap(v: unknown): unknown[] | null {
  if (!isObj(v)) return null;
  const out: unknown[] = [];
  for (const [tool, val] of Object.entries(v)) {
    if (typeof val === "boolean") out.push({ action: tool, resource: "*", effect: val ? "allow" : "deny" });
    else if (typeof val === "string" && EFFECTS.has(val)) out.push({ action: tool, resource: "*", effect: val });
    else return null;
  }
  return out;
}
export function extractAgent(raw: unknown): { body: Record<string, unknown>; rules?: unknown[]; splitError?: string } {
  if (!isObj(raw)) return { body: {}, splitError: "not supported: agent" };
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (k !== "permission" && k !== "permissions" && k !== "tools") body[k] = v;
  if (!has(raw, "permission") && !has(raw, "permissions") && !has(raw, "tools")) return { body };
  const rules: unknown[] = [];
  if (has(raw, "permission")) {
    const r = flattenPermissionMap(raw.permission);
    if (!r) return { body, splitError: "not supported: permission" };
    rules.push(...r);
  }
  if (has(raw, "tools")) {
    const r = flattenToolsMap(raw.tools);
    if (!r) return { body, splitError: "not supported: tools" };
    rules.push(...r);
  }
  if (has(raw, "permissions")) {
    if (!Array.isArray(raw.permissions)) return { body, splitError: "not supported: permissions" };
    rules.push(...raw.permissions);
  }
  return { body, rules };
}
export function strictConfig(p: EngineParts, raw: unknown): Valid<unknown> {
  if (p.kind === "model" || p.kind === "small_model") return validModel(raw);
  if (p.kind === "mcp") return validMcp(raw);
  if (p.kind === "plugin") return validPluginConfig(raw);
  if (p.kind === "permission" || p.kind === "agent-permission") return validRules(raw);
  if (p.kind === "agent") return validAgentConfig(raw);
  return fail("not supported: kind");
}
export function canonicalValue(p: EngineParts, config: unknown): EngineItemValue {
  if (p.kind === "agent" || p.kind === "mcp" || p.kind === "agent-permission") return { kind: p.kind, name: p.name, config };
  if (p.kind === "plugin") return { kind: p.kind, package: p.name, config };
  return { kind: p.kind, config };
}
export function validateStored(p: EngineParts, rawConfig: unknown): {
  ok: boolean; config?: unknown; canonical?: EngineItemValue; reasons: string[];
  permission?: { rules?: unknown[]; error?: string };
} {
  if (p.kind !== "agent") {
    const v = strictConfig(p, rawConfig);
    return v.ok ? { ok: true, config: v.value, canonical: canonicalValue(p, v.value), reasons: [] } : { ok: false, reasons: v.reasons };
  }
  const ex = extractAgent(rawConfig);
  const reasons: string[] = [];
  let config: Record<string, unknown> | undefined;
  if (Object.keys(ex.body).length === 0) reasons.push("not supported: no agent fields");
  else {
    const v = validAgentConfig(ex.body);
    if (v.ok) config = v.value; else reasons.push(...v.reasons);
  }
  const permission = ex.rules !== undefined || ex.splitError
    ? { ...(ex.rules !== undefined ? { rules: ex.rules } : {}), ...(ex.splitError ? { error: ex.splitError } : {}) } : undefined;
  return {
    ok: reasons.length === 0 && !!config, ...(config ? { config } : {}),
    ...(config ? { canonical: canonicalValue(p, config) } : {}), reasons: unique(reasons), ...(permission ? { permission } : {}),
  };
}

export interface Discovered { items: Array<{ id: string; value: EngineItemValue }>; kept: Record<string, string[]> }
export function discover(cfg: Record<string, unknown>): Discovered {
  const out: Discovered = { items: [], kept: {} };
  const add = (id: string, p: EngineParts, rawConfig: unknown): void => {
    const v = strictConfig(p, rawConfig);
    if (v.ok) out.items.push({ id, value: canonicalValue(p, v.value) }); else out.kept[id] = v.reasons;
  };
  if (has(cfg, "model")) add("engine.model", { kind: "model" }, cfg.model);
  const title = isObj(cfg.agents) && isObj(cfg.agents.title) ? cfg.agents.title : null;
  if (title && has(title, "model")) add("engine.small_model", { kind: "small_model" }, title.model);
  else if (has(cfg, "small_model")) add("engine.small_model", { kind: "small_model" }, cfg.small_model);
  if (isObj(cfg.mcp)) {
    const servers: Record<string, unknown> = isObj(cfg.mcp.servers) ? { ...cfg.mcp.servers } : {};
    for (const [k, v] of Object.entries(cfg.mcp)) if (k !== "servers" && k !== "timeout" && !has(servers, k)) servers[k] = v;
    for (const [name, raw] of Object.entries(servers)) {
      if (NAME_RE.test(name) && isObj(raw)) add(engineItemId("mcp", name), { kind: "mcp", name }, raw);
    }
  }
  const seenPkg = new Set<string>();
  for (const list of [Array.isArray(cfg.plugins) ? cfg.plugins : null, Array.isArray(cfg.plugin) ? cfg.plugin : null]) {
    for (const entry of list ?? []) {
      const raw = typeof entry === "string" ? { package: entry } : entry;
      if (!isObj(raw) || typeof raw.package !== "string" || !raw.package || seenPkg.has(raw.package)) continue;
      seenPkg.add(raw.package);
      add(engineItemId("plugin", raw.package), { kind: "plugin", name: raw.package }, raw);
    }
  }
  if (has(cfg, "permission") || has(cfg, "tools") || has(cfg, "permissions")) {
    const rules: unknown[] = [];
    let bad = false;
    if (has(cfg, "permission")) { const r = flattenPermissionMap(cfg.permission); if (r) rules.push(...r); else bad = true; }
    if (has(cfg, "tools")) { const r = flattenToolsMap(cfg.tools); if (r) rules.push(...r); else bad = true; }
    if (has(cfg, "permissions")) {
      if (Array.isArray(cfg.permissions)) rules.push(...cfg.permissions); else bad = true;
    }
    const v = bad ? fail("not supported: permissions") : validRules(rules);
    if (v.ok) out.items.push({ id: "engine.permission", value: canonicalValue({ kind: "permission" }, v.value) });
    else out.kept["engine.permission"] = v.reasons;
  }
  const agents: Record<string, unknown> = {};
  if (isObj(cfg.agent)) Object.assign(agents, cfg.agent);
  if (isObj(cfg.agents)) Object.assign(agents, cfg.agents);
  for (const [name, raw] of Object.entries(agents)) {
    if (!NAME_RE.test(name) || !isObj(raw)) continue;
    const agentId = engineItemId("agent", name), permId = engineItemId("agent-permission", name);
    if ((ENGINE_BUILTIN_AGENTS as readonly string[]).includes(name)) { out.kept[agentId] = ["built-in agent"]; continue; }
    const ex = extractAgent(raw);
    if (ex.rules !== undefined || ex.splitError) {
      if (ex.splitError) out.kept[permId] = [ex.splitError];
      else {
        const pv = validRules(ex.rules);
        if (pv.ok) out.items.push({ id: permId, value: canonicalValue({ kind: "agent-permission", name }, pv.value) });
        else out.kept[permId] = pv.reasons;
      }
    }
    if (Object.keys(ex.body).length > 0) {
      const av = validAgentConfig(ex.body);
      if (av.ok) out.items.push({ id: agentId, value: canonicalValue({ kind: "agent", name }, av.value) });
      else out.kept[agentId] = av.reasons;
    }
  }
  return out;
}

export interface LocalSameName { exists: boolean; replaceable: boolean; fields?: Record<string, string> }
/** Does the local config already have this name, and can a click safely replace it? */
export function localSameNameInfo(p: EngineParts, cfg: Record<string, unknown>): LocalSameName {
  const name = p.name ?? "";
  if (p.kind === "permission") {
    if (has(cfg, "permissions") && Array.isArray(cfg.permissions)) {
      const replaceable = !has(cfg, "permission") && !has(cfg, "tools");
      return { exists: true, replaceable, fields: replaceable ? { permissions: hashValue(cfg.permissions) } : undefined };
    }
    if (has(cfg, "permission") || has(cfg, "tools")) return { exists: true, replaceable: false };
    return { exists: false, replaceable: false };
  }
  if (p.kind === "mcp") {
    const mcp = isObj(cfg.mcp) ? cfg.mcp : null;
    const servers = mcp && isObj(mcp.servers) ? mcp.servers : null;
    const exists = !!((servers && has(servers, name)) || (mcp && name !== "timeout" && has(mcp, name)));
    return { exists, replaceable: false };
  }
  if (p.kind === "agent" || p.kind === "agent-permission") {
    const newAgents = isObj(cfg.agents) ? cfg.agents : null;
    const oldAgents = isObj(cfg.agent) ? cfg.agent : null;
    if (oldAgents && has(oldAgents, name) && !(newAgents && has(newAgents, name))) return { exists: true, replaceable: false };
    if (!newAgents || !has(newAgents, name)) return { exists: false, replaceable: false };
    const raw = newAgents[name];
    if (!isObj(raw)) return { exists: true, replaceable: false };
    if (p.kind === "agent") {
      const knownOnly = Object.keys(raw).every((k) =>
        AGENT_FIELDS.has(k) || (k === "permissions" && Array.isArray(raw.permissions)));
      const fields: Record<string, string> = {};
      if (knownOnly) for (const [k, v] of Object.entries(raw)) if (k !== "permissions") fields[k] = hashValue(v);
      return { exists: true, replaceable: knownOnly, ...(knownOnly ? { fields } : {}) };
    }
    if (has(raw, "permission") || has(raw, "tools") || (has(raw, "permissions") && !Array.isArray(raw.permissions))) {
      return { exists: true, replaceable: false };
    }
    const allowed = new Set([...AGENT_FIELDS, "permissions"]);
    const replaceable = Object.keys(raw).every((k) => allowed.has(k));
    return {
      exists: true, replaceable,
      ...(replaceable && Array.isArray(raw.permissions) ? { fields: { permissions: hashValue(raw.permissions) } } : {}),
    };
  }
  if (p.kind === "plugin") {
    const plugins = Array.isArray(cfg.plugins) ? cfg.plugins : null;
    const legacy = Array.isArray(cfg.plugin) ? cfg.plugin : null;
    const pkgOf = (e: unknown): string => typeof e === "string" ? e : isObj(e) && typeof e.package === "string" ? e.package : "";
    const idx = plugins ? plugins.findIndex((e) => pkgOf(e) === name) : -1;
    if (idx < 0) {
      const inLegacy = !!legacy && legacy.some((e) => pkgOf(e) === name);
      return { exists: inLegacy, replaceable: false };
    }
    const existing = plugins![idx];
    const known = typeof existing === "string" ||
      (isObj(existing) && Object.keys(existing).every((k) => k === "package" || k === "options"));
    const fields: Record<string, string> = {};
    if (known && isObj(existing) && has(existing, "options")) fields.options = hashValue(existing.options);
    return { exists: true, replaceable: known, ...(known ? { fields } : {}) };
  }
  return { exists: false, replaceable: false };
}
export function sameNameError(p: EngineParts): string {
  const name = p.name ?? "";
  if (p.kind === "mcp") return `You already have a server called ${name} here`;
  if (p.kind === "agent") return `You already have an agent called ${name} here with other settings — not addable`;
  if (p.kind === "agent-permission") return `You already have permissions for agent ${name} here with other settings — not addable`;
  if (p.kind === "plugin") return `You already have a plugin called ${name} here with other settings — not addable`;
  return `You already have a ${p.kind} called ${name} here`;
}
function oldForm(what: string): { ok: false; error: string } {
  return { ok: false, error: `This machine uses the old form of ${what}; not changed` };
}
export function planWrites(p: EngineParts, cfg: Record<string, unknown>, config: unknown):
  { ok: true; changes: EngineChange[] } | { ok: false; error: string } {
  const name = p.name ?? "";
  if (p.kind === "model") return { ok: true, changes: [{ path: ["model"], value: config }] };
  if (p.kind === "small_model") {
    if (has(cfg, "small_model")) return oldForm("small_model");
    if (has(cfg, "agents") && !isObj(cfg.agents)) return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
    return { ok: true, changes: [{ path: ["agents", "title", "model"], value: config }] };
  }
  if (p.kind === "mcp") {
    if (has(cfg, "mcp") && !isObj(cfg.mcp)) return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
    const mcp = isObj(cfg.mcp) ? cfg.mcp : null;
    if (mcp && has(mcp, "servers") && !isObj(mcp.servers)) return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
    const servers = mcp && isObj(mcp.servers) ? mcp.servers : null;
    const existing: unknown[] = [];
    if (servers && has(servers, name)) existing.push(servers[name]);
    if (mcp && name !== "timeout" && has(mcp, name)) existing.push(mcp[name]);
    if (existing.length > 0) {
      if (existing.every((value) => isObj(value) && deepEqual(value, config))) return { ok: true, changes: [] };
      return { ok: false, error: sameNameError(p) };
    }
    return { ok: true, changes: [{ path: ["mcp", "servers", name], value: config }] };
  }
  if (p.kind === "permission") {
    if (has(cfg, "permission") || has(cfg, "tools") || (has(cfg, "permissions") && !Array.isArray(cfg.permissions))) return oldForm("permissions");
    if (has(cfg, "permissions") && deepEqual(cfg.permissions, config)) return { ok: true, changes: [] };
    return { ok: true, changes: [{ path: ["permissions"], value: config }] };
  }
  if ((p.kind === "agent" || p.kind === "agent-permission") && (ENGINE_BUILTIN_AGENTS as readonly string[]).includes(name)) {
    return { ok: false, error: "built-in agent — not changed" };
  }
  if ((p.kind === "agent" || p.kind === "agent-permission") && ((has(cfg, "agents") && !isObj(cfg.agents)) || (has(cfg, "agent") && !isObj(cfg.agent)))) {
    return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
  }
  const newAgents = isObj(cfg.agents) ? cfg.agents : null, oldAgents = isObj(cfg.agent) ? cfg.agent : null;
  if (p.kind === "agent") {
    if (oldAgents && has(oldAgents, name) && !(newAgents && has(newAgents, name))) return oldForm(`agent ${name}`);
    const desired = config as Record<string, unknown>;
    if (Object.keys(desired).length === 0) return { ok: false, error: "not supported: no agent fields" };
    const existing = newAgents && has(newAgents, name) ? newAgents[name] : undefined;
    if (existing !== undefined) {
      const knownOnly = isObj(existing) && Object.keys(existing).every((k) =>
        AGENT_FIELDS.has(k) || (k === "permissions" && Array.isArray(existing.permissions)));
      if (!knownOnly || !isObj(existing)) return { ok: false, error: sameNameError(p) };
      const nextAgent = { ...desired, ...(has(existing, "permissions") ? { permissions: existing.permissions } : {}) };
      if (deepEqual(existing, nextAgent)) return { ok: true, changes: [] };
      return { ok: true, changes: [{ path: ["agents", name], value: nextAgent }] };
    }
    return { ok: true, changes: [{ path: ["agents", name], value: desired }] };
  }
  if (p.kind === "agent-permission") {
    if (oldAgents && has(oldAgents, name) && !(newAgents && has(newAgents, name))) return oldForm(`agent ${name}`);
    const agent = newAgents && has(newAgents, name) ? newAgents[name] : undefined;
    if (agent !== undefined && !isObj(agent)) return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
    if (isObj(agent)) {
      if (has(agent, "permission") || has(agent, "tools") || (has(agent, "permissions") && !Array.isArray(agent.permissions))) {
        return oldForm(`agent ${name} permissions`);
      }
      const allowed = new Set([...AGENT_FIELDS, "permissions"]);
      if (Object.keys(agent).some((k) => !allowed.has(k))) return { ok: false, error: sameNameError(p) };
      if (has(agent, "permissions") && deepEqual(agent.permissions, config)) return { ok: true, changes: [] };
    }
    return { ok: true, changes: [{ path: ["agents", name, "permissions"], value: config }] };
  }
  if (p.kind === "plugin") {
    if ((has(cfg, "plugins") && !Array.isArray(cfg.plugins)) || (has(cfg, "plugin") && !Array.isArray(cfg.plugin))) {
      return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
    }
    const plugins = Array.isArray(cfg.plugins) ? cfg.plugins : null;
    const legacy = Array.isArray(cfg.plugin) ? cfg.plugin : null;
    const pkgOf = (e: unknown): string => typeof e === "string" ? e : isObj(e) && typeof e.package === "string" ? e.package : "";
    const idx = plugins ? plugins.findIndex((e) => pkgOf(e) === name) : -1;
    const legacyIdx = legacy ? legacy.findIndex((e) => pkgOf(e) === name) : -1;
    if (idx < 0 && legacyIdx >= 0) return oldForm(`plugin ${name}`);
    const cfgVal = config as { package: string; options?: Record<string, unknown> };
    const writeVal: unknown = cfgVal.options !== undefined ? { package: name, options: cfgVal.options } : name;
    if (idx >= 0) {
      const existing = plugins![idx];
      if (typeof existing !== "string" && !isObj(existing)) return { ok: false, error: sameNameError(p) };
      if (isObj(existing) && Object.keys(existing).some((k) => k !== "package" && k !== "options")) {
        return { ok: false, error: sameNameError(p) };
      }
      const normalized: Record<string, unknown> = typeof existing === "string"
        ? { package: existing }
        : { package: existing.package, ...(has(existing, "options") ? { options: existing.options } : {}) };
      if (deepEqual(normalized, cfgVal)) return { ok: true, changes: [] };
      return { ok: true, changes: [{ path: ["plugins", idx], value: writeVal }] };
    }
    return { ok: true, changes: [{ path: ["plugins", plugins ? plugins.length : 0], value: writeVal, insert: true }] };
  }
  return { ok: false, error: "not supported: kind" };
}
export function parseModelRef(model: unknown): { providerID: string; modelID: string } | null {
  if (typeof model === "string") {
    const m = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(model);
    return m ? { providerID: m[1]!, modelID: m[2]! } : null;
  }
  return isObj(model) && typeof model.providerID === "string" && typeof model.model === "string"
    ? { providerID: model.providerID, modelID: model.model } : null;
}
