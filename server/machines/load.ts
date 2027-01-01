/**
 * Machine load — a cheap, privacy-safe snapshot of how busy this machine is,
 * plus the one ranking rule agents and the Settings page share.
 *
 * Linux reads /proc and /sys directly (no child processes); macOS/Windows use
 * node:os where it has a value and leave the rest null (never guessed).
 * Sampling is pull-driven with ONE unref'd timer on the server: it runs only
 * while a machine is paired or a route was recently asked, at most every 10 s.
 */

import { readdirSync, readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, homedir, loadavg, totalmem } from "node:os";
import { isAbsolute, join } from "node:path";
import { MACHINE_ID_RE } from "./state";

export type LoadPurpose = "build" | "agent" | "browser" | "files";
export const LOAD_PURPOSES: readonly LoadPurpose[] = ["build", "agent", "browser", "files"];

export function parseLoadPurpose(raw: unknown): LoadPurpose | null {
  return typeof raw === "string" && (LOAD_PURPOSES as readonly string[]).includes(raw) ? (raw as LoadPurpose) : null;
}

export interface PressureSample {
  some: number | null;
  full: number | null;
}

export interface MachineLoadSnapshot {
  /** Sampler-local time of this reading (ms since epoch). */
  at: number;
  platform: string;
  cores: number | null;
  /** CPU use over roughly the last 15 s (percent, 0..100). */
  cpuPct: number | null;
  loadAvg: [number, number, number] | null;
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
  swapTotalBytes: number | null;
  swapUsedBytes: number | null;
  pressure: {
    cpu: PressureSample | null;
    memory: PressureSample | null;
    io: PressureSample | null;
  };
  homeFreeBytes: number | null;
  homeTotalBytes: number | null;
  chatsRunning: number | null;
  subagentsRunning: number | null;
  /** true = running on battery, false = plugged in/charging, null = no battery/unknown. */
  onBattery: boolean | null;
  batteryPct: number | null;
}

export interface LoadEnvelope {
  load: MachineLoadSnapshot | null;
  ageMs: number | null;
  stale: boolean;
  unknown: boolean;
}

export interface LoadReservation {
  id: string;
  machine: string;
  /** Who asked (a session id or "agent"), never a title. */
  by: string;
  purpose: LoadPurpose;
  createdAt: number;
  expiresAt: number;
}

export const LOAD_SAMPLE_INTERVAL_MS = 10_000;
export const LOAD_STALE_MS = 30_000;
export const LOAD_UNKNOWN_MS = 120_000;
export const RESERVATION_TTL_MS = 3 * 60_000;
export const MIN_AVAILABLE_MEMORY_BYTES = 1.5 * 1024 * 1024 * 1024;
export const LOW_BATTERY_PCT = 30;
export const MEMORY_PRESSURE_SOME_PCT = 10;
export const MEMORY_PRESSURE_FULL_PCT = 1;
/**
 * Memory reserved per active agent helper, measured from the engine:
 * 8 concurrent streaming mock-model turns on engine v2.7.0 added 220 MB RSS
 * (27.5 MB per active turn), so 28 MB is used and the 1.5 GB free-memory
 * floor is kept as headroom.
 */
export const AGENT_MEMORY_COST_BYTES = 28 * 1024 * 1024;
export const AGENT_CPU_BUSY_PCT = 90;

export interface LoadSamplerOptions {
  procRoot?: string;
  sysRoot?: string;
  home?: string;
  platform?: string;
  activeChats?: () => Promise<{ chats: number; subagents: number } | null> | { chats: number; subagents: number } | null;
  isPaired?: () => boolean;
  now?: () => number;
  minSampleIntervalMs?: number;
  autoTimer?: boolean;
  onSample?: (snapshot: MachineLoadSnapshot) => void;
}

export interface LoadSampler {
  /** Cached reading, or a new one if older than the minimum interval (or none yet). */
  getLocalLoad: (demand?: boolean) => Promise<MachineLoadSnapshot>;
  cached: () => MachineLoadSnapshot | null;
  touch: () => void;
  dispose: () => void;
}

function envRoot(name: string, fallback: string): string {
  const raw = process.env[name];
  return typeof raw === "string" && raw.length > 0 && isAbsolute(raw) ? raw : fallback;
}

function finiteNonNegative(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function parseCpuLine(text: string): { total: number; idle: number } | null {
  const line = text.split(/\r?\n/).find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map((x) => Number(x));
  if (fields.length < 4 || fields.some((n) => !Number.isFinite(n))) return null;
  const idle = fields[3]! + (fields.length > 4 ? fields[4]! : 0);
  const total = fields.slice(0, 8).reduce((sum, n) => sum + n, 0);
  if (!(total > 0) || idle > total) return null;
  return { total, idle };
}

function osCpuTimes(): { total: number; idle: number } | null {
  try {
    const list = cpus();
    if (list.length === 0) return null;
    let total = 0;
    let idle = 0;
    for (const cpu of list) {
      const t = cpu.times;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
      idle += t.idle;
    }
    return total > 0 ? { total, idle } : null;
  } catch {
    return null;
  }
}

function readCpuTimes(platform: string, procRoot: string): { total: number; idle: number } | null {
  if (platform === "linux") {
    try {
      const parsed = parseCpuLine(readFileSync(join(procRoot, "stat"), "utf8"));
      if (parsed) return parsed;
    } catch {
      /* fall through to node:os */
    }
  }
  return osCpuTimes();
}

function readLoadAvg(platform: string, procRoot: string): [number, number, number] | null {
  if (platform === "win32") return null;
  if (platform === "linux") {
    try {
      const parts = readFileSync(join(procRoot, "loadavg"), "utf8").trim().split(/\s+/).slice(0, 3).map(Number);
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) return [parts[0]!, parts[1]!, parts[2]!];
    } catch {
      /* fall through */
    }
  }
  try {
    const avg = loadavg();
    const a = avg[0];
    const b = avg[1];
    const c = avg[2];
    if (a !== undefined && b !== undefined && c !== undefined && Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
      return [a, b, c];
    }
  } catch {
    /* missing */
  }
  return null;
}

function readMeminfo(procRoot: string): Record<string, number> | null {
  try {
    const out: Record<string, number> = {};
    const text = readFileSync(join(procRoot, "meminfo"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/i.exec(line);
      if (!m) continue;
      out[m[1]!] = Number(m[2]) * 1024;
    }
    return out;
  } catch {
    return null;
  }
}

function readPressureFile(procRoot: string, kind: "cpu" | "memory" | "io"): PressureSample | null {
  try {
    const text = readFileSync(join(procRoot, "pressure", kind), "utf8");
    let some: number | null = null;
    let full: number | null = null;
    for (const line of text.split(/\r?\n/)) {
      const m = /^(some|full)\s+avg10=([0-9.]+)/.exec(line.trim());
      if (!m) continue;
      const v = Number(m[2]);
      if (!Number.isFinite(v)) continue;
      if (m[1] === "some") some = v;
      else full = v;
    }
    return some === null && full === null ? null : { some, full };
  } catch {
    return null;
  }
}

function readBattery(sysRoot: string): { onBattery: boolean | null; batteryPct: number | null } {
  try {
    const base = join(sysRoot, "class", "power_supply");
    const entries = readdirSync(base, { withFileTypes: true });
    const statuses: string[] = [];
    const capacities: number[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(base, entry.name);
      let type = "";
      try {
        type = readFileSync(join(dir, "type"), "utf8").trim();
      } catch {
        continue;
      }
      if (type.toLowerCase() !== "battery") continue;
      try {
        statuses.push(readFileSync(join(dir, "status"), "utf8").trim().toLowerCase());
      } catch {
        /* status unknown */
      }
      try {
        const cap = Number(readFileSync(join(dir, "capacity"), "utf8").trim());
        if (Number.isFinite(cap) && cap >= 0 && cap <= 100) capacities.push(cap);
      } catch {
        /* capacity unknown */
      }
    }
    if (statuses.length === 0 && capacities.length === 0) return { onBattery: null, batteryPct: null };
    let onBattery: boolean | null = null;
    if (statuses.includes("discharging")) onBattery = true;
    else if (statuses.length > 0 && statuses.every((s) => s === "charging" || s === "full" || s === "not charging")) {
      onBattery = false;
    }
    const batteryPct =
      capacities.length > 0 ? Math.round(capacities.reduce((sum, n) => sum + n, 0) / capacities.length) : null;
    return { onBattery, batteryPct };
  } catch {
    return { onBattery: null, batteryPct: null };
  }
}

function readHomeSpace(home: string): { freeBytes: number | null; totalBytes: number | null } {
  try {
    const st = statfsSync(home);
    const bsize = Number(st.bsize);
    const free = Number(st.bavail) * bsize;
    const total = Number(st.blocks) * bsize;
    return {
      freeBytes: Number.isFinite(free) && free >= 0 ? free : null,
      totalBytes: Number.isFinite(total) && total >= 0 ? total : null,
    };
  } catch {
    return { freeBytes: null, totalBytes: null };
  }
}

function pickCpuBaseline(
  history: Array<{ at: number; total: number; idle: number }>,
  at: number,
): { at: number; total: number; idle: number } | null {
  let best: { at: number; total: number; idle: number } | null = null;
  let bestDiff = Infinity;
  for (const h of history) {
    const age = at - h.at;
    if (age < 1_000) continue;
    const diff = Math.abs(age - 15_000);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = h;
    }
  }
  return best;
}

export function createLoadSampler(options: LoadSamplerOptions = {}): LoadSampler {
  const nowFn = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const procRoot = options.procRoot ?? envRoot("WEBUI_LOAD_PROC_ROOT", "/proc");
  const sysRoot = options.sysRoot ?? envRoot("WEBUI_LOAD_SYS_ROOT", "/sys");
  const home = options.home ?? homedir();
  const minInterval = Math.max(0, options.minSampleIntervalMs ?? LOAD_SAMPLE_INTERVAL_MS);
  const cpuHistory: Array<{ at: number; total: number; idle: number }> = [];
  let lastSnapshot: MachineLoadSnapshot | null = null;
  let lastSampleAt = 0;
  let inflight: Promise<MachineLoadSnapshot> | null = null;
  let demandUntil = 0;

  async function sampleNow(): Promise<MachineLoadSnapshot> {
    const at = nowFn();
    const cpu = readCpuTimes(platform, procRoot);
    let cpuPct: number | null = null;
    if (cpu) {
      const base = pickCpuBaseline(cpuHistory, at);
      if (base) {
        const totalDelta = cpu.total - base.total;
        const idleDelta = cpu.idle - base.idle;
        if (totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta) {
          const pct = (1 - idleDelta / totalDelta) * 100;
          cpuPct = Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
        }
      }
      cpuHistory.push({ at, total: cpu.total, idle: cpu.idle });
      while (cpuHistory.length > 6 || (cpuHistory.length > 1 && at - cpuHistory[0]!.at > 120_000)) {
        cpuHistory.shift();
      }
    }

    let cores: number | null = null;
    try {
      const n = cpus().length;
      cores = n > 0 ? n : null;
    } catch {
      cores = null;
    }

    let memTotalBytes: number | null = null;
    let memAvailableBytes: number | null = null;
    let swapTotalBytes: number | null = null;
    let swapUsedBytes: number | null = null;
    let pressure: MachineLoadSnapshot["pressure"] = { cpu: null, memory: null, io: null };
    if (platform === "linux") {
      const mi = readMeminfo(procRoot);
      if (mi) {
        memTotalBytes = finiteNonNegative(mi.MemTotal);
        memAvailableBytes = finiteNonNegative(mi.MemAvailable);
        swapTotalBytes = finiteNonNegative(mi.SwapTotal);
        const swapFree = finiteNonNegative(mi.SwapFree);
        if (swapTotalBytes !== null && swapFree !== null) {
          swapUsedBytes = Math.max(0, swapTotalBytes - swapFree);
        }
      }
      pressure = {
        cpu: readPressureFile(procRoot, "cpu"),
        memory: readPressureFile(procRoot, "memory"),
        io: readPressureFile(procRoot, "io"),
      };
    } else {
      try {
        memTotalBytes = totalmem();
        memAvailableBytes = freemem();
      } catch {
        /* missing */
      }
    }

    const disk = readHomeSpace(home);
    const battery = platform === "linux" ? readBattery(sysRoot) : { onBattery: null, batteryPct: null };

    let chatsRunning: number | null = null;
    let subagentsRunning: number | null = null;
    if (options.activeChats) {
      try {
        const chats = await options.activeChats();
        if (
          chats &&
          Number.isInteger(chats.chats) &&
          chats.chats >= 0 &&
          Number.isInteger(chats.subagents) &&
          chats.subagents >= 0
        ) {
          chatsRunning = chats.chats;
          subagentsRunning = chats.subagents;
        }
      } catch {
        /* engine unavailable — fields stay null */
      }
    }

    const snapshot: MachineLoadSnapshot = {
      at,
      platform,
      cores,
      cpuPct,
      loadAvg: readLoadAvg(platform, procRoot),
      memTotalBytes,
      memAvailableBytes,
      swapTotalBytes,
      swapUsedBytes,
      pressure,
      homeFreeBytes: disk.freeBytes,
      homeTotalBytes: disk.totalBytes,
      chatsRunning,
      subagentsRunning,
      onBattery: battery.onBattery,
      batteryPct: battery.batteryPct,
    };
    lastSnapshot = snapshot;
    lastSampleAt = at;
    try {
      options.onSample?.(snapshot);
    } catch {
      /* observer must not break sampling */
    }
    return snapshot;
  }

  function getLocalLoad(demand = true): Promise<MachineLoadSnapshot> {
    const now = nowFn();
    if (demand) demandUntil = now + 20_000;
    if (lastSnapshot && now - lastSampleAt < minInterval) return Promise.resolve(lastSnapshot);
    if (inflight) return inflight;
    inflight = sampleNow().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  if (options.autoTimer !== false) {
    timer = setInterval(() => {
      const now = nowFn();
      if (options.isPaired?.() !== true && now >= demandUntil) return;
      if (lastSnapshot && now - lastSampleAt < minInterval) return;
      if (inflight) return;
      void getLocalLoad(false).catch(() => {});
    }, 1_000);
    timer.unref?.();
  }

  return {
    getLocalLoad,
    cached: () => lastSnapshot,
    touch: () => {
      demandUntil = nowFn() + 20_000;
    },
    dispose: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function nonNegIntOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function pressureOrNull(v: unknown): PressureSample | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const p = v as Record<string, unknown>;
  const some = numberOrNull(p.some);
  const full = numberOrNull(p.full);
  return some === null && full === null ? null : { some, full };
}

/** Rebuild a clean snapshot from the wire (drops unknown keys; bounds values). */
export function sanitizeLoadSnapshot(raw: unknown): MachineLoadSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const at = typeof r.at === "number" && Number.isFinite(r.at) && r.at > 0 ? r.at : null;
  const platform = typeof r.platform === "string" && r.platform.length > 0 ? r.platform.slice(0, 64) : null;
  if (at === null || platform === null) return null;
  const cores = typeof r.cores === "number" && Number.isInteger(r.cores) && r.cores > 0 && r.cores <= 4096 ? r.cores : null;
  const cpuRaw = numberOrNull(r.cpuPct);
  const cpuPct = cpuRaw === null ? null : Math.min(100, cpuRaw);
  let loadAvg: [number, number, number] | null = null;
  if (Array.isArray(r.loadAvg) && r.loadAvg.length === 3 && r.loadAvg.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) {
    loadAvg = [r.loadAvg[0] as number, r.loadAvg[1] as number, r.loadAvg[2] as number];
  }
  const pressureRaw = r.pressure && typeof r.pressure === "object" && !Array.isArray(r.pressure)
    ? (r.pressure as Record<string, unknown>)
    : {};
  const onBattery = typeof r.onBattery === "boolean" ? r.onBattery : null;
  const batteryRaw = numberOrNull(r.batteryPct);
  return {
    at,
    platform,
    cores,
    cpuPct,
    loadAvg,
    memTotalBytes: numberOrNull(r.memTotalBytes),
    memAvailableBytes: numberOrNull(r.memAvailableBytes),
    swapTotalBytes: numberOrNull(r.swapTotalBytes),
    swapUsedBytes: numberOrNull(r.swapUsedBytes),
    pressure: {
      cpu: pressureOrNull(pressureRaw.cpu),
      memory: pressureOrNull(pressureRaw.memory),
      io: pressureOrNull(pressureRaw.io),
    },
    homeFreeBytes: numberOrNull(r.homeFreeBytes),
    homeTotalBytes: numberOrNull(r.homeTotalBytes),
    chatsRunning: nonNegIntOrNull(r.chatsRunning),
    subagentsRunning: nonNegIntOrNull(r.subagentsRunning),
    onBattery,
    batteryPct: batteryRaw === null ? null : Math.min(100, batteryRaw),
  };
}

export function cachedLoadEnvelope(
  cached: { load: MachineLoadSnapshot; receivedAt: number } | null,
  online: boolean,
  now = Date.now(),
): LoadEnvelope {
  if (!cached) return { load: null, ageMs: null, stale: true, unknown: true };
  const ageMs = Math.max(0, now - cached.receivedAt);
  if (ageMs >= LOAD_UNKNOWN_MS) return { load: null, ageMs, stale: true, unknown: true };
  return { load: cached.load, ageMs, stale: !online || ageMs > LOAD_STALE_MS, unknown: false };
}

export function sanitizeReservations(raw: unknown, now = Date.now()): LoadReservation[] {
  if (!Array.isArray(raw)) return [];
  const out: LoadReservation[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 120 || seen.has(r.id)) continue;
    if (typeof r.machine !== "string" || !MACHINE_ID_RE.test(r.machine)) continue;
    if (typeof r.by !== "string" || r.by.length === 0 || r.by.length > 160) continue;
    const purpose = parseLoadPurpose(r.purpose);
    if (!purpose) continue;
    if (typeof r.expiresAt !== "number" || !Number.isFinite(r.expiresAt) || r.expiresAt <= now) continue;
    const createdRaw = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : now;
    seen.add(r.id);
    out.push({
      id: r.id,
      machine: r.machine,
      by: r.by,
      purpose,
      createdAt: createdRaw,
      expiresAt: r.expiresAt,
    });
  }
  return out;
}

function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

function pressureText(load: MachineLoadSnapshot): string | null {
  const p = load.pressure;
  if (!p.cpu && !p.memory && !p.io) return null;
  const vals = [p.cpu?.some ?? null, p.memory?.some ?? null, p.io?.some ?? null];
  if (vals.every((v) => v === null || v < 1)) return null;
  return `pressure cpu/mem/io ${vals.map((v) => (v === null ? "?" : String(Math.round(v)))).join("/")} %`;
}

export interface MachineLineInput {
  id: string;
  name: string;
  online: boolean;
  self?: boolean;
  encrypted?: boolean;
  load: MachineLoadSnapshot | null;
  ageMs: number | null;
  stale: boolean;
  unknown: boolean;
  reservationCount?: number;
}

/** One readable line per machine, used by both the agent tool and Settings. */
export function formatMachineLine(m: MachineLineInput): string {
  const parts: string[] = [];
  const l = m.load;
  if (m.unknown || !l) {
    parts.push(m.online ? "load unknown" : "offline, load unknown");
  } else {
    if (m.stale) parts.push(m.online ? "stale" : "offline, stale");
    if (l.cores !== null) parts.push(`${l.cores} cores`);
    if (l.cpuPct !== null) parts.push(`CPU ${Math.round(l.cpuPct)} %`);
    if (l.memAvailableBytes !== null && l.memTotalBytes !== null) {
      parts.push(`${gb(l.memAvailableBytes)} of ${gb(l.memTotalBytes)} GB free`);
    } else if (l.memAvailableBytes !== null) {
      parts.push(`${gb(l.memAvailableBytes)} GB free`);
    }
    if (l.swapTotalBytes !== null && l.swapUsedBytes !== null) {
      parts.push(`swap ${gb(l.swapUsedBytes)} of ${gb(l.swapTotalBytes)} GB`);
    }
    const pr = pressureText(l);
    if (pr) parts.push(pr);
    if (l.homeFreeBytes !== null) parts.push(`disk ${gb(l.homeFreeBytes)} GB free`);
    if (l.chatsRunning !== null) {
      const sub = l.subagentsRunning !== null && l.subagentsRunning > 0 ? ` (${l.subagentsRunning} subagents)` : "";
      parts.push(`${l.chatsRunning} chats running${sub}`);
    }
    if (l.onBattery === true) parts.push(`on battery${l.batteryPct !== null ? ` ${l.batteryPct} %` : ""}`);
    else if (l.onBattery === false) parts.push(`plugged in${l.batteryPct !== null ? ` ${l.batteryPct} %` : ""}`);
    if (l.cpuPct !== null || l.memAvailableBytes !== null) {
      parts.push(machineMemoryLow(l) || (l.cpuPct !== null && l.cpuPct >= 70) ? "busy" : "idle");
    }
  }
  const res = m.reservationCount && m.reservationCount > 0 ? `, ${m.reservationCount} reserved` : "";
  const age =
    m.ageMs !== null && (m.stale || !m.online) ? `, last reading ${Math.max(0, Math.round(m.ageMs / 1000))} s ago` : "";
  const enc = m.encrypted === false ? " encrypted=false" : m.encrypted === true ? " encrypted=true" : "";
  const label = `${m.name}${m.self ? " (this machine)" : ""} [${m.id}] online=${m.online ? "true" : "false"}${enc}`;
  return `${label}: ${parts.join(", ")}${res}${age}`;
}

export function machineMemoryLow(load: MachineLoadSnapshot | null): boolean {
  if (!load) return false;
  if (load.memAvailableBytes !== null && load.memAvailableBytes < MIN_AVAILABLE_MEMORY_BYTES) return true;
  const p = load.pressure.memory;
  if (!p) return false;
  if (p.some !== null && p.some >= MEMORY_PRESSURE_SOME_PCT) return true;
  if (p.full !== null && p.full >= MEMORY_PRESSURE_FULL_PCT) return true;
  return false;
}

export function machineFreeCores(load: MachineLoadSnapshot | null): number | null {
  if (!load || load.cores === null) return null;
  if (load.loadAvg) return Math.max(0, load.cores - load.loadAvg[0]);
  if (load.cpuPct !== null) return Math.max(0, load.cores * (1 - load.cpuPct / 100));
  return null;
}

/** How many agent helpers fit in the memory this machine still has free. */
export function agentCapacity(load: MachineLoadSnapshot | null): number | null {
  if (!load || load.memAvailableBytes === null) return null;
  const usable = Math.max(0, load.memAvailableBytes - MIN_AVAILABLE_MEMORY_BYTES);
  return Math.floor(usable / AGENT_MEMORY_COST_BYTES);
}

export function machineIsBusy(
  load: MachineLoadSnapshot | null,
  reservationCount = 0,
  purpose?: LoadPurpose | null,
): boolean {
  if (purpose === "agent") {
    // Many agents mostly wait on the model: a reservation alone is not busy.
    if (!load) return true;
    if (machineMemoryLow(load)) return true;
    if (load.cpuPct !== null && load.cpuPct >= AGENT_CPU_BUSY_PCT) return true;
    const capacity = agentCapacity(load);
    if (capacity !== null) {
      const countsKnown = load.chatsRunning !== null && load.subagentsRunning !== null;
      const active = countsKnown
        ? load.chatsRunning! + load.subagentsRunning! + reservationCount
        : reservationCount;
      if (active > capacity) return true;
    }
    return false;
  }
  if (reservationCount > 0) return true;
  if (!load) return true;
  if (machineMemoryLow(load)) return true;
  if (load.cpuPct !== null && load.cpuPct >= 70) return true;
  if (load.loadAvg && load.cores !== null && load.loadAvg[0] > load.cores * 0.9) return true;
  return false;
}

export interface RankCandidate extends MachineLineInput {
  hasProject?: boolean;
  linkSlow?: boolean;
}

export interface RankedMachine extends RankCandidate {
  line: string;
  reason: string;
}

export interface RankResult {
  ordered: RankedMachine[];
  recommended: string | null;
  summary: string | null;
}

/**
 * THE ranking rule for a `for` purpose (and the sorted list shown by the tool):
 *
 * 1. Memory first: a machine with under 1.5 GB available or high memory
 *    pressure is never first; offline/unknown-load machines are not chosen.
 * 2. A laptop below 30 % on battery goes last.
 * 3. The machine that already has the project wins unless it is busy
 *    (reserved, low memory, high CPU/load). For "agent" many helpers fit:
 *    reservations do not make it busy, busy is memory-low, CPU >= 90 %, or
 *    chats+subagents+reservations over agentCapacity() (28 MB each measured
 *    from the engine, after keeping the 1.5 GB memory floor).
 * 4. Active reservations count next, so several picks spread out.
 * 5. Then free cores; for "files" a slow/relayed link loses first.
 */
export function rankMachines(candidates: RankCandidate[], opts: { for?: LoadPurpose | null } = {}): RankResult {
  const purpose = opts.for ?? null;
  const rows = candidates.map((c) => {
    const load = c.unknown ? null : c.load;
    const memoryLow = c.online && !!load && machineMemoryLow(load);
    const lowBattery =
      c.online &&
      !!load &&
      load.onBattery === true &&
      load.batteryPct !== null &&
      load.batteryPct < LOW_BATTERY_PCT;
    const offlineOrUnknown = !c.online || c.unknown || !load;
    const reservations = c.reservationCount ?? 0;
    const agent = purpose === "agent";
    const busy = machineIsBusy(load, reservations, purpose);
    const projectWin =
      c.hasProject === true &&
      !offlineOrUnknown &&
      !memoryLow &&
      !busy &&
      (agent || !lowBattery);
    const free = machineFreeCores(load);
    const slowForFiles = purpose === "files" && c.linkSlow === true;

    let reason: string;
    if (!c.online) reason = "offline, so it is not chosen and its last reading is stale";
    else if (c.unknown || !load) reason = "load is unknown, so it is not chosen";
    else if (memoryLow) {
      if (load.memAvailableBytes !== null && load.memAvailableBytes < MIN_AVAILABLE_MEMORY_BYTES) {
        reason = `only ${gb(load.memAvailableBytes)} GB memory available (under 1.5 GB), so it is never first`;
      } else reason = "memory pressure is high, so it is never first";
    } else if (lowBattery) reason = `battery is ${load.batteryPct} % on battery (under 30 %), so it goes last`;
    else if (c.hasProject === true && projectWin) reason = "already has the project and is not busy";
    else if (c.hasProject === true && busy) reason = "has the project but is busy right now";
    else if (reservations > 0) reason = `has ${reservations} active reservation${reservations === 1 ? "" : "s"}`;
    else if (slowForFiles) reason = "slow link makes it a poor choice for files";
    else if (free !== null) reason = `has enough memory and ${free.toFixed(1)} free cores`;
    else reason = "has enough memory";

    return {
      ...c,
      load,
      memoryLow,
      lowBattery,
      offlineOrUnknown,
      projectWin,
      reservations,
      free,
      slowForFiles,
      reason,
    };
  });

  rows.sort((a, b) => {
    const key = (r: typeof a): [number, number, number, number, number, number, number, number, string] => {
      const head = [
        r.offlineOrUnknown ? 1 : 0,
        r.memoryLow ? 1 : 0,
      ];
      const projectRank = r.projectWin ? 0 : r.hasProject ? 2 : 1;
      const middle =
        purpose === "agent"
          ? [projectRank, r.lowBattery ? 1 : 0]
          : [r.lowBattery ? 1 : 0, projectRank];
      return [
        ...(head as [number, number]),
        ...(middle as [number, number]),
        r.reservations,
        r.slowForFiles ? 1 : 0,
        r.free === null ? 1 : 0,
        r.free === null ? 0 : -r.free,
        r.id,
      ];
    };
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      const x = ka[i]!;
      const y = kb[i]!;
      if (x < y) return -1;
      if (x > y) return 1;
    }
    // Final deterministic tiebreak on CPU then available memory.
    const ca = a.load?.cpuPct ?? 101;
    const cb = b.load?.cpuPct ?? 101;
    if (ca !== cb) return ca - cb;
    const ma = a.load?.memAvailableBytes ?? -1;
    const mb = b.load?.memAvailableBytes ?? -1;
    if (ma !== mb) return mb - ma;
    return a.name.localeCompare(b.name);
  });

  const ordered: RankedMachine[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    online: r.online,
    self: r.self,
    encrypted: r.encrypted,
    load: r.load,
    ageMs: r.ageMs,
    stale: r.stale,
    unknown: r.unknown,
    reservationCount: r.reservations,
    hasProject: r.hasProject,
    linkSlow: r.linkSlow,
    line: formatMachineLine({ ...r, reservationCount: r.reservations }),
    reason: r.reason,
  }));
  const first = rows[0];
  const pickable = first && !first.offlineOrUnknown && !first.memoryLow &&
    !(purpose !== null && first.lowBattery && rows.some((r) => !r.lowBattery && !r.offlineOrUnknown && !r.memoryLow))
    ? first
    : null;
  const recommended = pickable ? pickable.id : null;
  const summary = purpose
    ? recommended
      ? `Recommended for ${purpose}: ${pickable!.name} (${recommended}) — ${pickable!.reason}.`
      : `No machine is a safe first pick for ${purpose}: ${first ? first.reason : "no machines"}.`
    : null;
  return { ordered, recommended, summary };
}
