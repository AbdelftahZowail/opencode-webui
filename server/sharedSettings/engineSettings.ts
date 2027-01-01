/**
 * OpenCode engine settings (step 4 round 2): clean default/small model and
 * public remote MCP servers apply automatically; agents, npm plugins and
 * permissions are only OFFERED and written after a local click (content hash
 * in local meta). Scanning never writes; an applied item changes only its one
 * value through jsonc-parser and share2's config-write guard.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ENGINE_BUILTIN_AGENTS, engineItemId, engineItemSummary, isEngineOfferedKind, parseEngineItemId,
  type EngineItemStatus, type EngineItemValue, type EnginePermissionRule, type EngineSettingsStatus,
} from "./contract";
import { canonicalValue, discover, errText, hashValue, isObj, localSameNameInfo, parseModelRef, planWrites, sameNameError, validRules, validateStored, type EngineParts } from "./engineItems";
import { configConflict, configFile, modifyConfig, parseConfig, writeAtomicChecked } from "./engineJsonc";
import type { SharedItem } from "./store";

export interface EngineSettingsConfig {
  configDir: string;
  scanIntervalMs?: number;
  autoStart?: boolean;
  hasPairedPeer?: () => boolean;
  guardConfigWrite?: () => Promise<{ ok: true } | { ok: false; error: string }>;
  peerName?: (peerId: string) => string;
  isModelAvailable?: (ref: { providerID: string; modelID: string }) => boolean | "unknown" | null | undefined | Promise<boolean | "unknown" | null | undefined>;
}
export interface EngineSettingsDeps extends EngineSettingsConfig {
  stateFile: string;
  selfId: () => string;
  selfName?: () => string;
  getItems: () => Record<string, SharedItem>;
  putItem: (id: string, value: unknown, opts?: { localOnly?: boolean }) => SharedItem;
  deleteItem: (id: string) => SharedItem;
  setLocalOnly?: (id: string, localOnly: boolean) => SharedItem;
  notifyRefresh: () => void;
  applyScan?: (ops: EngineScanOp[]) => { errors: Record<string, string> };
}
export interface EngineScanOp {
  id: string;
  action: "put" | "localOnly";
  value?: unknown;
  localOnly?: boolean;
}
export interface EngineSettingsManager {
  onItemsChanged: (keys: string[], senderId?: string) => void;
  getStatusPayload: () => EngineSettingsStatus;
  scanNow: () => Promise<EngineSettingsStatus>;
  applyNow: (id: string) => Promise<{ ok: boolean; error?: string }>;
  refresh: () => void;
}
interface Meta {
  v: 2;
  local: Record<string, { present: boolean; hash: string | null }>;
  accepted: Record<string, string>;
  applied: Record<string, string>;
  from: Record<string, string>;
  kept: Record<string, string[]>;
  unavailable: Record<string, string>;
  restart: Record<string, boolean>;
  errors: Record<string, string>;
  localSame: Record<string, { replaceable: boolean; fields?: Record<string, string> }>;
  error?: string;
}

function formatFieldNames(names: string[]): string {
  const uniq = [...new Set(names)];
  if (uniq.length <= 1) return uniq[0] ?? "";
  if (uniq.length === 2) return `${uniq[0]} and ${uniq[1]}`;
  return `${uniq.slice(0, -1).join(", ")} and ${uniq[uniq.length - 1]}`;
}
function replaceNote(p: EngineParts, config: unknown, fields?: Record<string, string>): string {
  const removed: string[] = [];
  const changed: string[] = [];
  const localFields = fields ?? {};
  if (p.kind === "agent") {
    const incoming = isObj(config) ? config : {};
    for (const [field, hash] of Object.entries(localFields)) {
      if (!Object.prototype.hasOwnProperty.call(incoming, field)) removed.push(field);
      else if (hashValue(incoming[field]) !== hash) changed.push(field);
    }
  } else if (p.kind === "plugin") {
    const incoming = isObj(config) ? config : {};
    if (localFields.options !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(incoming, "options")) removed.push("options");
      else if (hashValue(incoming.options) !== localFields.options) changed.push("options");
    }
  } else if (p.kind === "permission" || p.kind === "agent-permission") {
    if (localFields.permissions !== undefined && hashValue(config) !== localFields.permissions) changed.push("permissions");
  }
  const be = (names: string[]): string =>
    names.length > 1 || names[0] === "options" || names[0] === "permissions" ? "are" : "is";
  const parts: string[] = [];
  if (removed.length > 0) parts.push(`your ${formatFieldNames(removed)} ${be(removed)} removed`);
  if (changed.length > 0) parts.push(`your ${formatFieldNames(changed)} ${be(changed)} replaced`);
  const lead = parts.length > 0 ? parts.join(" and ") : "your entry is replaced";
  return `${lead}; a backup is kept`;
}

export function createEngineSettings(deps: EngineSettingsDeps): EngineSettingsManager {
  const metaPath = join(dirname(deps.stateFile), `${basename(deps.stateFile).replace(/\.json$/i, "")}.engine.json`);
  let meta: Meta | null = null;
  const getMeta = (): Meta => {
    if (meta) return meta;
    const base: Meta = { v: 2, local: {}, accepted: {}, applied: {}, from: {}, kept: {}, unavailable: {}, restart: {}, errors: {}, localSame: {} };
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<Meta>;
      if (raw && raw.v === 2) {
        for (const k of ["local", "accepted", "applied", "from", "kept", "unavailable", "restart", "errors", "localSame"] as const) {
          if (raw[k] && typeof raw[k] === "object" && !Array.isArray(raw[k])) (base as unknown as Record<string, unknown>)[k] = raw[k];
        }
        if (typeof raw.error === "string") base.error = raw.error;
      }
    } catch { /* fresh */ }
    meta = base;
    return base;
  };
  const saveMeta = (): void => {
    const m = meta;
    if (!m) return;
    try {
      mkdirSync(dirname(metaPath), { recursive: true, mode: 0o700 });
      const tmp = `${metaPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, metaPath);
    } catch { /* best effort */ }
  };
  const selfName = (): string => deps.selfName?.() || "this machine";
  const paired = (): boolean => (deps.hasPairedPeer ? deps.hasPairedPeer() : true);
  let scanning = false, scanPromise: Promise<EngineSettingsStatus> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;
  const notify = (): void => { saveMeta(); deps.notifyRefresh(); };
  const rawConfig = (value: unknown): unknown => (value && isObj(value) ? value.config : undefined);
  const fromName = (id: string, item?: SharedItem): string | null => {
    const m = getMeta();
    if (m.from[id]) return m.from[id]!;
    if (!item) return null;
    if (item.origin === deps.selfId()) return selfName();
    return deps.peerName?.(item.origin) ?? item.origin;
  };

  function status(): EngineSettingsStatus {
    if (!paired()) return { file: null, entries: {}, machineName: selfName() };
    const m = getMeta(), items = deps.getItems();
    const conflict = configConflict(deps.configDir);
    const entries: Record<string, EngineItemStatus> = {};
    for (const id of Object.keys(items)) {
      const p = parseEngineItemId(id);
      if (!p) continue;
      const item = items[id]!;
      const raw = rawConfig(item.value);
      const v = validateStored(p, raw);
      const builtin = (p.kind === "agent" || p.kind === "agent-permission") && !!p.name && (ENGINE_BUILTIN_AGENTS as readonly string[]).includes(p.name);
      const hash = v.canonical ? hashValue(v.canonical) : null;
      const lh = m.local[id]?.present ? m.local[id]!.hash : null;
      const offered = isEngineOfferedKind(p.kind), localOnly = item.localOnly === true;
      const differs = !item.deleted && hash !== null && hash !== lh;
      const localSame = m.localSame[id];
      const sameDiff = offered && !item.deleted && !localOnly && !builtin && v.ok && hash !== null && differs && !!localSame;
      const replacesLocal = sameDiff && localSame!.replaceable;
      const blockedSame = sameDiff && !localSame!.replaceable;
      const replacesNote = replacesLocal && v.canonical
        ? replaceNote(p, v.canonical.config, localSame!.fields) : undefined;
      const conflictError = blockedSame ? sameNameError(p) : undefined;
      const error = m.errors[id] ?? (v.ok ? (builtin ? "built-in agent — not changed" : undefined) : `not supported: ${v.reasons.join(", ")}`) ?? conflictError;
      entries[id] = {
        id, kind: p.kind, name: p.name ?? null, offered, localOnly, kept: false, fromName: fromName(id, item),
        summary: v.ok ? engineItemSummary(p.kind, v.config) : engineItemSummary(p.kind, raw),
        differs,
        offerPending: offered && !item.deleted && !localOnly && !builtin && v.ok && hash !== null && hash !== lh && m.accepted[id] !== hash,
        ...(replacesLocal ? { replacesLocal: true, ...(replacesNote ? { replacesNote } : {}) } : {}),
        ...(blockedSame ? { cannotAdd: true } : {}),
        ...(m.unavailable[id] ? { notAvailableModel: m.unavailable[id] } : {}),
        localReasons: [], restartNeeded: m.restart[id] === true, ...(error ? { error } : {}),
      };
      const permId = p.kind === "agent" ? engineItemId("agent-permission", p.name!) : "";
      if (p.kind === "agent" && v.permission && !items[permId] && !entries[permId]) {
        const permP = parseEngineItemId(permId)!;
        let permRules: EnginePermissionRule[] | null = null;
        let permError = v.permission.error ? `not supported: ${v.permission.error}` : undefined;
        if (!permError) {
          const pv = validRules(v.permission.rules);
          if (pv.ok) permRules = pv.value; else permError = `not supported: ${pv.reasons.join(", ")}`;
        }
        const permCanonical = permRules ? canonicalValue(permP, permRules) : null;
        const permHash = permCanonical ? hashValue(permCanonical) : null;
        const plh = m.local[permId]?.present ? m.local[permId]!.hash : null;
        const permDiffers = permHash !== null && permHash !== plh;
        const permLocalSame = m.localSame[permId];
        const permSameDiff = !localOnly && !builtin && permRules !== null && permHash !== null && permDiffers && !!permLocalSame;
        const permReplaces = permSameDiff && permLocalSame!.replaceable;
        const permBlocked = permSameDiff && !permLocalSame!.replaceable;
        const permReplacesNote = permReplaces && permRules ? replaceNote(permP, permRules, permLocalSame!.fields) : undefined;
        const permConflict = permBlocked ? sameNameError(permP) : undefined;
        const permErr = m.errors[permId] ?? (permError ?? (builtin ? "built-in agent — not changed" : undefined) ?? permConflict);
        entries[permId] = {
          id: permId, kind: "agent-permission", name: p.name ?? null, offered: true, localOnly, kept: false, fromName: fromName(id, item),
          summary: permRules ? engineItemSummary("agent-permission", permRules) : "permission rules (not supported)",
          differs: permDiffers,
          offerPending: !localOnly && !builtin && permRules !== null && permHash !== null && permDiffers && m.accepted[permId] !== permHash,
          ...(permReplaces ? { replacesLocal: true, ...(permReplacesNote ? { replacesNote: permReplacesNote } : {}) } : {}),
          ...(permBlocked ? { cannotAdd: true } : {}),
          localReasons: [], restartNeeded: m.restart[permId] === true, ...(permErr ? { error: permErr } : {}),
        };
      }
    }
    for (const [id, reasons] of Object.entries(m.kept)) {
      if (entries[id]) continue;
      const p = parseEngineItemId(id);
      if (p) entries[id] = {
        id, kind: p.kind, name: p.name ?? null, offered: isEngineOfferedKind(p.kind), localOnly: true, kept: true,
        fromName: null, summary: "kept on this machine", differs: false, offerPending: false, localReasons: reasons, restartNeeded: false,
      };
    }
    for (const [id, err] of Object.entries(m.errors)) {
      if (entries[id]) continue;
      const p = parseEngineItemId(id);
      if (!p) continue;
      entries[id] = {
        id, kind: p.kind, name: p.name ?? null, offered: isEngineOfferedKind(p.kind), localOnly: false, kept: false,
        fromName: null, summary: "not shared", differs: false, offerPending: false, localReasons: [], restartNeeded: false, error: err,
      };
    }
    const error = conflict ?? m.error;
    return {
      file: configFile(deps.configDir), ...(error ? { error } : {}), machineName: selfName(),
      entries: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))),
    };
  }

  async function doScan(): Promise<EngineSettingsStatus> {
    if (!paired()) return status();
    const m = getMeta();
    const conflict = configConflict(deps.configDir);
    if (conflict) { m.error = conflict; notify(); return status(); }
    const file = configFile(deps.configDir);
    if (!existsSync(file)) {
      scanning = true;
      try {
        for (const id of Object.keys(m.kept)) delete m.kept[id];
        for (const id of Object.keys(m.local)) if (parseEngineItemId(id)) m.local[id] = { present: false, hash: null };
        m.localSame = {};
        m.error = undefined;
        for (const k of Object.keys(m.applied)) if (parseEngineItemId(k)) delete m.applied[k];
      } finally { scanning = false; }
      saveMeta(); deps.notifyRefresh();
      return status();
    }
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { m.error = "opencode config is unreadable — doing nothing"; notify(); return status(); }
    const parsed = parseConfig(text);
    if (!parsed.ok) { m.error = parsed.error; m.localSame = {}; notify(); return status(); }
    m.error = undefined;
    const found = discover(parsed.value), self = deps.selfId();
    const cleanIds = new Set(found.items.map((x) => x.id));
    const localSame: Meta["localSame"] = {};
    for (const id of [...cleanIds, ...Object.keys(found.kept)]) {
      const p = parseEngineItemId(id);
      if (!p) continue;
      const info = localSameNameInfo(p, parsed.value);
      if (info.exists) localSame[id] = { replaceable: info.replaceable, ...(info.fields ? { fields: info.fields } : {}) };
    }
    const ops: EngineScanOp[] = [];
    const items = deps.getItems();
    scanning = true;
    try {
      for (const d of found.items) {
        const hash = hashValue(d.value);
        m.local[d.id] = { present: true, hash };
        delete m.kept[d.id];
        const existing = items[d.id];
        if (existing && existing.origin !== self && !existing.deleted) {
          const rh = hashValue(existing.value);
          if (rh === hash) { m.applied[d.id] = rh; continue; }
          const p = parseEngineItemId(d.id)!;
          if (isEngineOfferedKind(p.kind) || m.unavailable[d.id] || m.applied[d.id] !== rh) continue;
        }
        if (!existing) { ops.push({ id: d.id, action: "put", value: d.value, localOnly: false }); m.applied[d.id] = hash; }
        else if (existing.deleted || hashValue(existing.value) !== hash) {
          ops.push({ id: d.id, action: "put", value: d.value }); m.applied[d.id] = hash;
          delete m.from[d.id];
        }
      }
      for (const id of Object.keys(m.kept)) if (!found.kept[id] && parseEngineItemId(id)) delete m.kept[id];
      for (const [id, reasons] of Object.entries(found.kept)) {
        m.kept[id] = reasons;
        delete m.local[id];
        const existing = items[id];
        if (existing && existing.origin === self && !existing.localOnly) ops.push({ id, action: "localOnly", localOnly: true });
      }
      for (const id of Object.keys(m.local)) if (parseEngineItemId(id) && !cleanIds.has(id)) m.local[id] = { present: false, hash: null };
      for (const id of Object.keys(m.unavailable)) if (!cleanIds.has(id) && parseEngineItemId(id)) delete m.unavailable[id];
      m.localSame = localSame;
      if (ops.length > 0) {
        if (deps.applyScan) {
          try {
            const result = deps.applyScan(ops);
            for (const [id, error] of Object.entries(result.errors)) m.errors[id] = error;
          } catch {
            m.error = "could not save shared settings — nothing changed";
          }
        } else {
          for (const op of ops) {
            try {
              if (op.action === "put") deps.putItem(op.id, op.value, op.localOnly !== undefined ? { localOnly: op.localOnly } : {});
              else deps.setLocalOnly?.(op.id, op.localOnly === true);
            } catch (err) { m.errors[op.id] = errText(err); }
          }
        }
      }
    } finally { scanning = false; }
    saveMeta(); deps.notifyRefresh();
    return status();
  }
  function scanNow(): Promise<EngineSettingsStatus> {
    if (!paired()) return Promise.resolve(status());
    if (scanPromise) return scanPromise;
    scanPromise = doScan().finally(() => { scanPromise = null; });
    return scanPromise;
  }

  async function applyCanonical(id: string, p: EngineParts, value: EngineItemValue): Promise<{ ok: boolean; error?: string }> {
    if (!paired()) return { ok: false, error: "no paired encrypted machine" };
    const m = getMeta();
    const failWrite = (error: string): { ok: false; error: string } => { m.errors[id] = error; notify(); return { ok: false, error }; };
    if (deps.guardConfigWrite) {
      const guard = await deps.guardConfigWrite();
      if (!guard.ok) return failWrite(guard.error);
    }
    const conflict = configConflict(deps.configDir);
    if (conflict) return failWrite(conflict);
    const model = p.kind === "model" || p.kind === "small_model" ? value.config
      : p.kind === "agent" && isObj(value.config) ? value.config.model : undefined;
    if (model !== undefined && deps.isModelAvailable) {
      const ref = parseModelRef(model);
      if (ref) {
        let answer: unknown = "unknown";
        try { answer = await deps.isModelAvailable(ref); } catch { answer = "unknown"; }
        if (answer === false) {
          const label = typeof model === "string" ? model : `${ref.providerID}/${ref.modelID}`;
          m.unavailable[id] = label; delete m.errors[id]; notify();
          return { ok: false, error: `not available here: ${label}` };
        }
        if (answer !== true) {
          delete m.unavailable[id];
          const error = "model availability unknown — will try again at the next sync";
          m.errors[id] = error; notify();
          return { ok: false, error };
        }
      }
    }
    const file = configFile(deps.configDir);
    let existed = false, text = "{\n}\n", beforeMtime: number | null = null;
    try {
      existed = existsSync(file);
      if (existed) { beforeMtime = statSync(file).mtimeMs; text = readFileSync(file, "utf8"); }
    } catch { return failWrite("opencode config is unreadable — doing nothing"); }
    const parsed = parseConfig(text);
    if (!parsed.ok) return failWrite(parsed.error);
    const plan = planWrites(p, parsed.value, value.config);
    if (!plan.ok) return failWrite(plan.error);
    const modified = modifyConfig(text, parsed.value, plan.changes);
    if (!modified.ok) return failWrite(modified.error);
    const hash = hashValue(value);
    if (modified.next === text) {
      delete m.errors[id]; delete m.unavailable[id];
      m.local[id] = { present: true, hash }; m.applied[id] = hash;
      notify(); return { ok: true };
    }
    try {
      writeAtomicChecked(file, existed ? text : null, existed ? beforeMtime : null, modified.next);
    } catch (err) {
      const msg = errText(err);
      if (/link to a file that is missing/.test(msg)) return failWrite(msg);
      const changed = /changed on disk/.test(msg);
      return failWrite(changed ? "opencode config changed on disk meanwhile — will read again" : "could not write opencode config — doing nothing");
    }
    delete m.errors[id]; delete m.unavailable[id]; delete m.kept[id];
    m.local[id] = { present: true, hash }; m.applied[id] = hash; m.restart[id] = true;
    notify();
    return { ok: true };
  }
  function enqueue(id: string): void {
    chain = chain.catch(() => undefined).then(async () => {
      if (!paired()) return;
      const p = parseEngineItemId(id);
      if (!p) return;
      const item = deps.getItems()[id];
      if (!item || item.deleted || item.localOnly) return;
      const v = validateStored(p, rawConfig(item.value));
      if (!v.ok || !v.canonical) {
        getMeta().errors[id] = `not supported: ${v.reasons.join(", ")}`; notify(); return;
      }
      await applyCanonical(id, p, v.canonical);
    });
  }
  function onItemsChanged(keys: string[], senderId?: string): void {
    if (!paired()) return;
    const m = getMeta();
    let dirty = false;
    for (const id of keys) {
      const p = parseEngineItemId(id);
      if (!p) continue;
      if (senderId) {
        const name = deps.peerName?.(senderId) ?? senderId;
        if (m.from[id] !== name) { m.from[id] = name; dirty = true; }
      }
      if (!scanning && !isEngineOfferedKind(p.kind)) {
        const item = deps.getItems()[id];
        if (item && !item.deleted && !item.localOnly) enqueue(id);
      }
    }
    if (dirty) saveMeta();
  }
  async function applyNow(id: string): Promise<{ ok: boolean; error?: string }> {
    const p = parseEngineItemId(id);
    if (!p) return { ok: false, error: "unknown engine item" };
    if (!paired()) return { ok: false, error: "no paired encrypted machine" };
    const m = getMeta();
    let value: EngineItemValue;
    if (p.kind === "agent-permission" && !deps.getItems()[id]) {
      const source = deps.getItems()[engineItemId("agent", p.name!)];
      if (!source || source.deleted) return { ok: false, error: "no such shared item" };
      const ex = validateStored(parseEngineItemId(engineItemId("agent", p.name!))!, rawConfig(source.value));
      if (!ex.permission || ex.permission.error) return { ok: false, error: `not supported: ${ex.permission?.error ?? "no permissions"}` };
      const rv = validRules(ex.permission.rules);
      if (!rv.ok) return { ok: false, error: `not supported: ${rv.reasons.join(", ")}` };
      value = canonicalValue(p, rv.value);
    } else {
      const item = deps.getItems()[id];
      if (!item || item.deleted) return { ok: false, error: "not set" };
      if (item.localOnly) return { ok: false, error: "only this machine" };
      const v = validateStored(p, rawConfig(item.value));
      if (!v.ok || !v.canonical) {
        const error = `not supported: ${v.reasons.join(", ")}`;
        m.errors[id] = error; notify(); return { ok: false, error };
      }
      value = v.canonical;
    }
    const res = await applyCanonical(id, p, value);
    if (res.ok && isEngineOfferedKind(p.kind)) {
      const hash = hashValue(value);
      m.accepted[id] = hash; m.local[id] = { present: true, hash };
      saveMeta(); deps.notifyRefresh();
    }
    return res;
  }
  function refresh(): void {
    if (!paired()) {
      if (timer) { clearInterval(timer); timer = null; }
      return;
    }
    const ms = deps.scanIntervalMs ?? 10_000;
    if (!timer && ms > 0) {
      timer = setInterval(() => { if (!paired()) { clearInterval(timer!); timer = null; return; } void scanNow().catch(() => undefined); }, ms);
      timer.unref?.();
    }
    void scanNow().then(() => {
      if (!paired()) return;
      const m = getMeta();
      for (const [id, item] of Object.entries(deps.getItems())) {
        const p = parseEngineItemId(id);
        if (!p || isEngineOfferedKind(p.kind) || !item || item.deleted || item.localOnly) continue;
        const v = validateStored(p, rawConfig(item.value));
        if (!v.ok || !v.canonical) continue;
        const hash = hashValue(v.canonical);
        if (m.local[id]?.present && m.local[id]?.hash === hash) continue;
        enqueue(id);
      }
    }).catch(() => undefined);
  }
  if (deps.autoStart !== false) refresh();
  return { onItemsChanged, getStatusPayload: status, scanNow, applyNow, refresh };
}
