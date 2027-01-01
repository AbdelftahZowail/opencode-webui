/** OpenCode engine item rules: strict per-kind checks, old/new form reading and valid 2.7 apply planning. */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { JSONPath } from "jsonc-parser";
import {
  ENGINE_BUILTIN_AGENTS, engineItemId, parseEngineItemId,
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
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h === "::1" || /^(fc|fd)[0-9a-f:]*$/i.test(h) || /^fe80:/i.test(h)) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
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
  if (isPrivateHost(u.hostname)) out.push("local/private address");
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

export function validModel(v: unknown): Valid<unknown> {
  if (typeof v === "string") return /^[^/#]+\/[^#]+(?:#[^#]+)?$/.test(v) ? { ok: true, value: v } : fail("not supported: model");
  if (!isObj(v)) return fail("not supported: model");
  const reasons: string[] = [];
  for (const k of Object.keys(v)) if (!["providerID", "model", "variant"].includes(k)) reasons.push(`not supported: ${k}`);
  if (typeof v.providerID !== "string" || !v.providerID || /[/#]/.test(v.providerID)) reasons.push("not supported: model");
  if (typeof v.model !== "string" || !v.model || v.model.includes("#")) reasons.push("not supported: model");
  if (v.variant !== undefined && (typeof v.variant !== "string" || !v.variant || v.variant.includes("#"))) reasons.push("not supported: model");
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
      else { reasons.push(...textReasons(v, { path: true, url: true })); out[k] = v; }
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
    if (servers && has(servers, name)) {
      const current = servers[name];
      if (!isObj(current)) return { ok: true, changes: [{ path: ["mcp", "servers", name], value: config }] };
      return { ok: true, changes: Object.entries(config as Record<string, unknown>).map(([k, v]) => ({ path: ["mcp", "servers", name, k], value: v })) };
    }
    if (mcp && has(mcp, name) && name !== "timeout") return oldForm(`MCP ${name}`);
    return { ok: true, changes: [{ path: ["mcp", "servers", name], value: config }] };
  }
  if (p.kind === "permission") {
    if (has(cfg, "permission") || has(cfg, "tools") || (has(cfg, "permissions") && !Array.isArray(cfg.permissions))) return oldForm("permissions");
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
    return { ok: true, changes: Object.entries(desired).map(([k, v]) => ({ path: ["agents", name, k], value: v })) };
  }
  if (p.kind === "agent-permission") {
    if (oldAgents && has(oldAgents, name) && !(newAgents && has(newAgents, name))) return oldForm(`agent ${name}`);
    const agent = newAgents && has(newAgents, name) ? newAgents[name] : undefined;
    if (agent !== undefined && !isObj(agent)) return { ok: false, error: "opencode config is unreadable or invalid JSONC — doing nothing" };
    if (isObj(agent) && (has(agent, "permission") || has(agent, "tools") || (has(agent, "permissions") && !Array.isArray(agent.permissions)))) {
      return oldForm(`agent ${name} permissions`);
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
      if (isObj(existing)) {
        if (cfgVal.options !== undefined) {
          return has(existing, "options")
            ? { ok: true, changes: [{ path: ["plugins", idx, "options"], value: cfgVal.options }] }
            : { ok: true, changes: [{ path: ["plugins", idx], value: writeVal }] };
        }
        return has(existing, "options")
          ? { ok: true, changes: [{ path: ["plugins", idx, "options"], value: undefined }] }
          : { ok: true, changes: [] };
      }
      return { ok: true, changes: [{ path: ["plugins", idx], value: writeVal }] };
    }
    return { ok: true, changes: [{ path: ["plugins", 0], value: writeVal, insert: true }] };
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
