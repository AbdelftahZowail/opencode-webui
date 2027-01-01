/**
 * Usage — DOM stratum (one merged widget: OpenCode Go + Claude per machine).
 *
 * A single rail widget under the split-view button:
 *   3 Go bars (rolling 5h / weekly / monthly) + a divider + 2 local Claude bars.
 * Hover/click opens one card:
 *   - OpenCode Go: active account label + suffix, windows, pace, reset stamps.
 *   - Claude: one section per paired machine (Claude sign-in is per machine,
 *     never shared), each with its windows and reset credits.
 *
 * The proxy stratum reads the engine's ACTIVE credential on the server side;
 * the key / OAuth token never reach the page. Go polls a light cached route
 * every 2s so a switch (WebUI, terminal, script, another machine) is followed
 * at once; the proxy drops its cache on the engine's credential events.
 */

const EXT = "usage";
const BASE = `/api/webui/ext/${EXT}`;
const GO_POLL_MS = 2000;
const CLAUDE_REFRESH_MS = 60_000;
const ACTIVITY_MS = 30_000;

const GO_WINDOWS = [
  { id: "rolling", label: "Rolling 5h", ms: 5 * 60 * 60 * 1000 },
  { id: "weekly", label: "Weekly", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "monthly", label: "Monthly", ms: 30 * 24 * 60 * 60 * 1000 },
] as const;

const CLAUDE_MAIN = ["five_hour", "seven_day"] as const;

interface GoWindow {
  status: string;
  percent: number;
  resetsAt: string | null;
}

type GoUsage = Record<(typeof GO_WINDOWS)[number]["id"], GoWindow>;

interface ClaudeWindow {
  id: string;
  label: string;
  kind: "session" | "weekly";
  windowDurationMins: number;
  usedPercent: number;
  resetsAt: string | null;
}

interface ResetCreditOption {
  creditId: string;
  label: string;
  description: string;
  availableCount: number;
  expiresAt?: string;
}

interface ResetCredits {
  availableCount: number;
  nextExpiresAt?: string;
  options: ResetCreditOption[];
}

interface ErrorInfo {
  code: string;
  message: string;
}

interface GoPayload {
  ok: boolean;
  usage?: GoUsage;
  account?: { label: string; suffix: string };
  error?: ErrorInfo;
  fetchedAt?: number;
}

interface ClaudePayload {
  ok: boolean;
  windows?: ClaudeWindow[];
  resetCredits?: ResetCredits | null;
  plan?: string;
  error?: ErrorInfo;
  fetchedAt?: number;
}

interface MachineInfo {
  id: string;
  name: string;
  self: boolean;
  online: boolean;
}

interface Kit {
  foreign: (
    anchor: Element,
    nodes: Node | Node[],
    opts?: { position?: "before" | "after"; onRemove?: () => void },
  ) => () => void;
  watch: (selectors: string[], cb: (matched: HTMLElement[], record: MutationRecord) => void) => () => void;
  styles: (css: string) => () => void;
}

// ---------------------------------------------------------------------------
// Members / routes
// ---------------------------------------------------------------------------

let selfId = "";
let selfName = "This machine";
let peers: MachineInfo[] = [];

function allMachines(): MachineInfo[] {
  return [
    { id: "", name: selfName || "This machine", self: true, online: true },
    ...peers.filter((p) => p.id !== selfId),
  ];
}

function routeFor(machineId: string, path: string): string {
  if (!machineId) return `${BASE}/${path}`;
  return `/api/webui/m/${encodeURIComponent(machineId)}${BASE}/${path}`;
}

async function loadMachines(): Promise<void> {
  try {
    const res = await fetch("/api/webui/machines", {
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    if (!res.ok) return;
    const body = (await res.json()) as {
      self?: { id?: unknown; name?: unknown };
      machines?: Array<{ id?: unknown; name?: unknown; online?: unknown }>;
    } | null;
    if (body?.self && typeof body.self.id === "string") {
      selfId = body.self.id;
      selfName = typeof body.self.name === "string" && body.self.name.trim() ? body.self.name.trim() : "This machine";
    }
    if (Array.isArray(body?.machines)) {
      peers = body.machines
        .filter((m): m is { id: string; name?: unknown; online?: unknown } => !!m && typeof m.id === "string")
        .filter((m) => m.id !== selfId)
        .map((m) => ({
          id: m.id,
          name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id,
          self: false,
          online: m.online === true,
        }));
    }
  } catch {
    /* machine list unavailable: keep local-only view */
  }
}

// ---------------------------------------------------------------------------
// Formatting + pace / heat (shared by Go and Claude)
// ---------------------------------------------------------------------------

interface Pace {
  elapsed: number;
  expected: number;
  ratio: number;
}

function paceFor(durationMs: number, resetsAt: string | null, percent: number): Pace | null {
  if (!resetsAt) return null;
  const end = Date.parse(resetsAt);
  if (!Number.isFinite(end) || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const into = 1 - (end - Date.now()) / durationMs;
  const elapsed = Math.min(1, Math.max(0, into));
  const expected = elapsed * 100;
  if (expected < 1) return { elapsed, expected, ratio: 0 };
  return { elapsed, expected, ratio: percent / expected };
}

function paceLabel(pace: Pace, percent: number): string {
  const delta = Math.round(percent - pace.expected);
  if (Math.abs(delta) < 3) return "on pace";
  return delta > 0 ? `${delta}% over pace` : `${-delta}% under pace`;
}

function untilReset(iso: string | null | undefined): string {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const delta = at - Date.now();
  if (delta <= 0) return "now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function clockLabel(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fmtPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// Colour ramp (theme tokens, OKLab interpolation)
// ---------------------------------------------------------------------------

type RGB = [number, number, number];
type Lab = [number, number, number];

const colorCanvas = document.createElement("canvas");
const colorCtx = colorCanvas.getContext("2d");

function parseColor(value: string): RGB | null {
  if (!colorCtx) return null;
  const sentinel = "#010203";
  colorCtx.fillStyle = sentinel;
  colorCtx.fillStyle = value;
  const out = String(colorCtx.fillStyle);
  if (out === sentinel) return null;
  const hex = /^#([0-9a-f]{6})$/i.exec(out);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const nums = out.match(/[\d.]+/g);
  if (!nums || nums.length < 3) return null;
  return [Number(nums[0]), Number(nums[1]), Number(nums[2])];
}

let colorProbe: HTMLElement | null = null;

function tokenColor(name: string): RGB | null {
  if (!colorProbe) {
    colorProbe = document.createElement("span");
    colorProbe.setAttribute("aria-hidden", "true");
    colorProbe.style.cssText =
      "position:absolute;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;pointer-events:none;";
    document.documentElement.append(colorProbe);
  }
  colorProbe.style.color = `var(${name})`;
  return parseColor(getComputedStyle(colorProbe).color);
}

function disposeColorProbe(): void {
  colorProbe?.remove();
  colorProbe = null;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function rgbToLab([r, g, b]: RGB): Lab {
  const R = toLinear(r / 255);
  const G = toLinear(g / 255);
  const B = toLinear(b / 255);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function labToRgb([L, a, b]: Lab): RGB {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const channels = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return channels.map((c) => Math.round(Math.min(1, Math.max(0, toGamma(c))) * 255)) as RGB;
}

function rotateHue(lab: Lab, degrees: number): Lab {
  const chroma = Math.hypot(lab[1], lab[2]);
  const hue = (Math.atan2(lab[2], lab[1]) * 180) / Math.PI + degrees;
  const rad = (hue * Math.PI) / 180;
  return [lab[0], Math.cos(rad) * chroma, Math.sin(rad) * chroma];
}

function mixLab(a: Lab, b: Lab, t: number): Lab {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function cssColor(lab: Lab): string {
  const [r, g, b] = labToRgb(lab);
  return `rgb(${r} ${g} ${b})`;
}

function ramp(x: number, table: ReadonlyArray<readonly [number, number]>): number {
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i += 1) {
    const [x1, y1] = table[i];
    if (x <= x1) {
      const [x0, y0] = table[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0 || 1);
    }
  }
  return table[table.length - 1][1];
}

interface HeatStop {
  at: number;
  lab: Lab;
}

function polar(lab: Lab): [number, number, number] {
  return [lab[0], Math.hypot(lab[1], lab[2]), (Math.atan2(lab[2], lab[1]) * 180) / Math.PI];
}

function fromPolar([L, C, H]: [number, number, number]): Lab {
  const rad = (H * Math.PI) / 180;
  return [L, Math.cos(rad) * C, Math.sin(rad) * C];
}

function warmStop(a: Lab, b: Lab): Lab {
  const [La, Ca, Ha] = polar(a);
  const [Lb, Cb, Hb] = polar(b);
  const delta = ((Hb - Ha + 540) % 360) - 180;
  return fromPolar([(La + Lb) / 2 + 0.03, Math.max(Ca, Cb) * 1.15, Ha + delta / 2]);
}

function heatStops(): HeatStop[] {
  const green = tokenColor("--surface-success-strong");
  const amber = tokenColor("--surface-warning-strong");
  const red = tokenColor("--surface-critical-strong");
  if (!green || !amber || !red) return [];
  const greenLab = rgbToLab(green);
  const amberLab = rgbToLab(amber);
  return [
    { at: 0, lab: rotateHue(greenLab, 78) },
    { at: 0.35, lab: greenLab },
    { at: 0.5, lab: warmStop(greenLab, amberLab) },
    { at: 0.68, lab: amberLab },
    { at: 1, lab: rgbToLab(red) },
  ];
}

function heatColor(stops: HeatStop[], heat: number): Lab {
  const h = Math.min(1, Math.max(0, heat));
  for (let i = 1; i < stops.length; i += 1) {
    if (h <= stops[i].at) {
      const a = stops[i - 1];
      const b = stops[i];
      return mixLab(a.lab, b.lab, (h - a.at) / (b.at - a.at || 1));
    }
  }
  return stops[stops.length - 1].lab;
}

const PACE_HEAT: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0],
  [1, 0.35],
  [1.25, 0.65],
  [1.55, 0.82],
  [1.9, 1],
];

function heatForPace(pace: Pace | null, percent: number): number {
  if (!pace) return percent >= 85 ? 0.85 : percent >= 60 ? 0.65 : 0.35;
  const ceiling = percent < 3 ? 0.35 : percent < 10 ? 0.65 : 1;
  return Math.min(ramp(pace.ratio, PACE_HEAT), ceiling);
}

// ---------------------------------------------------------------------------
// Styles + skeleton
// ---------------------------------------------------------------------------

const CSS = `
[data-oc-usage-widget]{
  position:relative;display:flex;align-items:center;justify-content:center;margin-top:6px;
  font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
}
[data-oc-usage-widget] .ouv-trigger{
  display:flex;flex-direction:column;align-items:center;gap:2px;padding:2px 3px;border:0;border-radius:6px;
  background:transparent;cursor:pointer;color:var(--text-weaker);transition:background-color .15s ease,color .15s ease;
}
[data-oc-usage-widget] .ouv-trigger:hover,
[data-oc-usage-widget] .ouv-trigger[aria-expanded="true"]{background:var(--surface-base-hover);color:var(--text-strong);}
[data-oc-usage-widget] .ouv-gauge{display:flex;align-items:flex-end;gap:3px;height:20px;}
[data-oc-usage-widget] .ouv-sep{width:1px;height:14px;align-self:center;background:var(--border-base);margin:0 1px;}
[data-oc-usage-widget] .ouv-col{
  position:relative;display:block;width:5px;height:20px;border-radius:2px;overflow:hidden;
  background:var(--surface-base-hover);
}
[data-oc-usage-widget] .ouv-col > i{
  position:absolute;left:0;right:0;bottom:0;height:0;border-radius:2px;
  background:var(--surface-brand-base);transition:height .35s ease,background-color .35s ease;
}
[data-oc-usage-widget] .ouv-alert{font-size:10px;font-weight:700;line-height:1;color:var(--surface-critical-strong);}
[data-oc-usage-widget] .ouv-card{
  position:absolute;right:calc(100% + 10px);top:-2px;z-index:60;width:288px;max-height:72vh;overflow:auto;
  padding:9px 11px 8px;border:1px solid var(--border-base);border-radius:8px;
  background:var(--surface-float-base);box-shadow:0 10px 28px rgba(0,0,0,.28);
  color:var(--text-base);font-size:11px;line-height:1.4;
}
[data-oc-usage-widget] .ouv-card::after{
  content:"";position:absolute;top:0;bottom:0;right:-10px;width:10px;
}
[data-oc-usage-widget] .ouv-card[hidden]{display:none;}
[data-oc-usage-widget] .ouv-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;}
[data-oc-usage-widget] .ouv-title{font-weight:600;color:var(--text-strong);}
[data-oc-usage-widget] .ouv-icon-btn{
  display:flex;align-items:center;justify-content:center;width:18px;height:18px;border:0;border-radius:4px;
  background:transparent;color:var(--text-weaker);cursor:pointer;font-size:12px;line-height:1;
}
[data-oc-usage-widget] .ouv-icon-btn:hover{background:var(--surface-base-hover);color:var(--text-strong);}
[data-oc-usage-widget] .ouv-section + .ouv-section{margin-top:8px;padding-top:7px;border-top:1px solid var(--border-weak-base);}
[data-oc-usage-widget] .ouv-section-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:4px;}
[data-oc-usage-widget] .ouv-section-title{font-weight:600;color:var(--text-strong);}
[data-oc-usage-widget] .ouv-account{color:var(--text-weak);font-size:10px;text-align:right;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-oc-usage-widget] .ouv-machine{margin-bottom:6px;}
[data-oc-usage-widget] .ouv-machine:last-child{margin-bottom:0;}
[data-oc-usage-widget] .ouv-machine-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:3px;color:var(--text-weak);font-size:10px;}
[data-oc-usage-widget] .ouv-machine-name{font-weight:600;color:var(--text-base);}
[data-oc-usage-widget] .ouv-row{display:grid;grid-template-columns:1fr auto;gap:2px 8px;margin-bottom:6px;}
[data-oc-usage-widget] .ouv-row:last-child{margin-bottom:0;}
[data-oc-usage-widget] .ouv-row-label{color:var(--text-weak);}
[data-oc-usage-widget] .ouv-row-pct{font-weight:600;text-align:right;}
[data-oc-usage-widget] .ouv-track{
  position:relative;grid-column:1 / -1;display:block;height:3px;border-radius:2px;overflow:hidden;background:var(--surface-base-hover);
}
[data-oc-usage-widget] .ouv-fill{display:block;height:100%;border-radius:2px;}
[data-oc-usage-widget] .ouv-pace{
  position:absolute;top:0;bottom:0;width:1px;margin-left:-.5px;background:var(--text-weak);opacity:.7;pointer-events:none;
}
[data-oc-usage-widget] .ouv-reset{grid-column:1 / -1;color:var(--text-weaker);font-size:10px;}
[data-oc-usage-widget] .ouv-note{
  padding:4px 6px;border-radius:5px;background:var(--surface-critical-weak);color:var(--text-on-critical-strong);
  font-size:10px;line-height:1.35;word-break:break-word;
}
[data-oc-usage-widget] .ouv-muted{color:var(--text-weaker);font-size:10px;}
[data-oc-usage-widget] .ouv-credits{margin-top:5px;padding-top:5px;border-top:1px solid var(--border-weak-base);}
[data-oc-usage-widget] .ouv-credits[hidden]{display:none;}
[data-oc-usage-widget] .ouv-credits-title{font-weight:600;color:var(--text-strong);margin-bottom:4px;}
[data-oc-usage-widget] .ouv-credit{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:5px;}
[data-oc-usage-widget] .ouv-credit:last-child{margin-bottom:0;}
[data-oc-usage-widget] .ouv-credit-main{display:flex;flex-direction:column;min-width:0;}
[data-oc-usage-widget] .ouv-credit-label{color:var(--text-base);font-weight:600;}
[data-oc-usage-widget] .ouv-credit-sub{color:var(--text-weaker);font-size:10px;line-height:1.35;}
[data-oc-usage-widget] .ouv-mini-btn{
  flex:none;padding:2px 7px;border:1px solid var(--border-base);border-radius:5px;background:var(--surface-base);
  color:var(--text-base);font-size:10px;line-height:1.5;cursor:pointer;white-space:nowrap;
}
[data-oc-usage-widget] .ouv-mini-btn:hover{background:var(--surface-base-hover);color:var(--text-strong);}
[data-oc-usage-widget] .ouv-mini-btn[data-confirm="1"]{border-color:var(--surface-warning-strong);color:var(--surface-warning-strong);}
[data-oc-usage-widget] .ouv-mini-btn:disabled{opacity:.55;cursor:default;}
[data-oc-usage-widget] .ouv-credit-status{color:var(--text-weak);font-size:10px;margin-top:4px;}
[data-oc-usage-widget] .ouv-credit-status:empty{display:none;}
[data-oc-usage-widget] .ouv-foot{
  display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:6px;
  border-top:1px solid var(--border-weak-base);color:var(--text-weaker);font-size:10px;
}
[data-oc-usage-widget] .ouv-links{display:flex;gap:8px;}
[data-oc-usage-widget] .ouv-link{color:var(--text-interactive-base);text-decoration:none;}
[data-oc-usage-widget] .ouv-link:hover{text-decoration:underline;}
`;

const SKELETON = `
<button type="button" class="ouv-trigger" data-oc-usage-trigger
        aria-label="Account usage" aria-expanded="false">
  <span class="ouv-gauge">
    ${GO_WINDOWS.map((w) => `<span class="ouv-col" data-oc-usage-window="go-${w.id}"><i></i></span>`).join("")}
    <span class="ouv-sep"></span>
    ${CLAUDE_MAIN.map((w) => `<span class="ouv-col" data-oc-usage-window="claude-${w}"><i></i></span>`).join("")}
  </span>
  <span class="ouv-alert" data-oc-usage-alert hidden>!</span>
</button>
<div class="ouv-card" data-oc-usage-card role="group" aria-label="Account usage details" hidden>
  <div class="ouv-head">
    <span class="ouv-title">Usage</span>
    <button type="button" class="ouv-icon-btn" data-oc-usage-refresh title="Refresh usage" aria-label="Refresh usage">↻</button>
  </div>
  <div class="ouv-section" data-oc-usage-go-section>
    <div class="ouv-section-head">
      <span class="ouv-section-title">OpenCode Go</span>
      <span class="ouv-account" data-oc-usage-go-account>—</span>
    </div>
    <div data-oc-usage-go-rows></div>
  </div>
  <div class="ouv-section" data-oc-usage-claude-section>
    <div class="ouv-section-head">
      <span class="ouv-section-title">Claude</span>
      <span class="ouv-muted">per machine</span>
    </div>
    <div data-oc-usage-claude-machines></div>
  </div>
  <div class="ouv-foot">
    <span data-oc-usage-stamp>—</span>
    <span class="ouv-links">
      <a class="ouv-link" href="https://opencode.ai/console" target="_blank" rel="noreferrer noopener">Console ↗</a>
      <a class="ouv-link" href="https://claude.ai/settings/usage" target="_blank" rel="noreferrer noopener">Claude ↗</a>
    </span>
  </div>
</div>
`;

// ---------------------------------------------------------------------------
// Widget
// ---------------------------------------------------------------------------

interface ClaudeState {
  payload: ClaudePayload | null;
  error: ErrorInfo | null;
  fetchedAt: number;
  sig: string;
}

export default {
  mount(kit: Kit) {
    kit.styles(CSS);

    const root = document.createElement("div");
    root.setAttribute("data-oc-usage-widget", "");
    root.innerHTML = SKELETON;
    const must = <T extends Element>(selector: string): T => {
      const node = root.querySelector<T>(selector);
      if (!node) throw new Error(`usage: missing ${selector}`);
      return node;
    };
    const trigger = must<HTMLButtonElement>("[data-oc-usage-trigger]");
    const card = must<HTMLElement>("[data-oc-usage-card]");
    const alertEl = must<HTMLElement>("[data-oc-usage-alert]");
    const goAccountEl = must<HTMLElement>("[data-oc-usage-go-account]");
    const goRowsEl = must<HTMLElement>("[data-oc-usage-go-rows]");
    const claudeMachinesEl = must<HTMLElement>("[data-oc-usage-claude-machines]");
    const stampEl = must<HTMLElement>("[data-oc-usage-stamp]");
    const refreshBtn = must<HTMLButtonElement>("[data-oc-usage-refresh]");
    const columns = new Map<string, HTMLElement>();
    for (const node of Array.from(root.querySelectorAll<HTMLElement>("[data-oc-usage-window]"))) {
      const key = node.getAttribute("data-oc-usage-window");
      if (key) columns.set(key, node);
    }

    let goUsage: GoUsage | null = null;
    let goAccount: { label: string; suffix: string } | null = null;
    let goError: ErrorInfo | null = null;
    let goFetchedAt = 0;
    let goSig = "";
    let goInFlight = false;
    let goLoading = false;

    const claudeStates = new Map<string, ClaudeState>();
    function stateFor(id: string): ClaudeState {
      let st = claudeStates.get(id);
      if (!st) {
        st = { payload: null, error: null, fetchedAt: 0, sig: "" };
        claudeStates.set(id, st);
      }
      return st;
    }

    let pinned = false;
    let open = false;
    let disposed = false;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingRequestIds = new Map<string, string>();
    const confirmTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
    const creditStatus = new Map<string, string>();
    const creditButtonsBusy = new Set<string>();

    const clientId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `tab-${Math.random().toString(36).slice(2)}`;

    const setOpen = (next: boolean) => {
      if (open === next) return;
      open = next;
      card.hidden = !next;
      trigger.setAttribute("aria-expanded", next ? "true" : "false");
      if (next) {
        if (Date.now() - goFetchedAt > 20_000) void refreshGo(false);
        void refreshAllClaude(false);
      }
    };

    const close = (unpin = true) => {
      if (unpin) pinned = false;
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      setOpen(false);
    };

    // -- rendering ---------------------------------------------------------

    function addWindowRow(
      parent: HTMLElement,
      id: string,
      label: string,
      percent: number,
      resetsAt: string | null,
      durationMs: number,
      stops: HeatStop[],
      hasData: boolean,
    ) {
      const row = el("div", "ouv-row");
      row.setAttribute("data-oc-usage-row", id);
      row.append(el("span", "ouv-row-label", label), el("span", "ouv-row-pct", hasData ? fmtPercent(percent) : "—"));
      const track = el("span", "ouv-track");
      const fill = el("span", "ouv-fill");
      fill.style.width = `${hasData ? Math.max(0, Math.min(100, percent)) : 0}%`;
      const pace = hasData ? paceFor(durationMs, resetsAt, percent) : null;
      if (stops.length && hasData) {
        fill.style.background = cssColor(heatColor(stops, heatForPace(pace, percent)));
      }
      track.append(fill);
      if (pace && pace.expected < 100) {
        const tick = el("i", "ouv-pace");
        tick.style.left = `${Math.min(99, Math.max(1, pace.expected))}%`;
        tick.title = `on-pace line: about ${Math.round(pace.expected)}% by now`;
        track.append(tick);
      }
      row.append(track);
      if (hasData) {
        const bits: string[] = [];
        const reset = untilReset(resetsAt);
        if (reset) bits.push(`resets in ${reset}`);
        if (pace) bits.push(paceLabel(pace, percent));
        if (bits.length) row.append(el("span", "ouv-reset", bits.join(" · ")));
      }
      parent.append(row);
    }

    function renderWindowRow(
      parent: HTMLElement,
      key: string,
      label: string,
      percent: number,
      resetsAt: string | null,
      durationMs: number,
      stops: HeatStop[],
    ) {
      addWindowRow(parent, key, label, percent, resetsAt, durationMs, stops, true);
    }

    function renderGoRows(stops: HeatStop[]) {
      goRowsEl.replaceChildren();
      goAccountEl.textContent = goAccount
        ? `${goAccount.label}${goAccount.suffix ? ` ••••${goAccount.suffix}` : ""}`
        : "—";
      if (goError) {
        const note = el("div", "ouv-note", goError.message);
        note.setAttribute("data-oc-usage-error", goError.code);
        goRowsEl.append(note);
      }
      for (const w of GO_WINDOWS) {
        const win = goUsage?.[w.id];
        addWindowRow(
          goRowsEl,
          `go-${w.id}`,
          w.label,
          win?.percent ?? 0,
          win?.resetsAt ?? null,
          w.ms,
          stops,
          !!win,
        );
      }
    }

    function renderCredits(
      parent: HTMLElement,
      machineId: string,
      credits: ResetCredits | null,
      stops: HeatStop[],
    ) {
      if (!credits || credits.options.length === 0) return;
      const box = el("div", "ouv-credits");
      box.append(el("div", "ouv-credits-title", "Reset credits"));
      for (const option of credits.options) {
        const key = `${machineId || "local"}:${option.creditId}`;
        const row = el("div", "ouv-credit");
        row.setAttribute("data-oc-usage-credit", option.creditId);
        const main = el("div", "ouv-credit-main");
        const count = option.availableCount > 1 ? ` ×${option.availableCount}` : "";
        main.append(el("span", "ouv-credit-label", `${option.label}${count}`));
        const exp = untilReset(option.expiresAt ?? null);
        const subBits = [option.description];
        if (exp) subBits.push(`expires in ${exp}`);
        main.append(el("span", "ouv-credit-sub", subBits.join(" · ")));
        const btn = el("button", "ouv-mini-btn", creditButtonsBusy.has(key) ? "Using…" : "Use");
        btn.type = "button";
        btn.setAttribute("data-oc-usage-credit-btn", option.creditId);
        btn.disabled = creditButtonsBusy.has(key);
        btn.addEventListener("click", async (event) => {
          event.preventDefault();
          if (btn.disabled) return;
          if (btn.dataset.confirm !== "1") {
            btn.dataset.confirm = "1";
            btn.textContent = "Confirm use";
            const old = confirmTimers.get(btn);
            if (old) clearTimeout(old);
            confirmTimers.set(
              btn,
              setTimeout(() => {
                if (!btn.isConnected) return;
                btn.dataset.confirm = "0";
                btn.textContent = "Use";
              }, 4000),
            );
            return;
          }
          const timer = confirmTimers.get(btn);
          if (timer) clearTimeout(timer);
          confirmTimers.delete(btn);
          creditButtonsBusy.add(key);
          btn.disabled = true;
          btn.dataset.confirm = "0";
          btn.textContent = "Using…";
          creditStatus.set(key, "");
          const requestId =
            pendingRequestIds.get(key) ??
            (typeof crypto !== "undefined" && "randomUUID" in crypto
              ? crypto.randomUUID()
              : `req_${Date.now()}_${Math.random().toString(36).slice(2)}`);
          pendingRequestIds.set(key, requestId);
          try {
            const res = await fetch(routeFor(machineId, "redeem"), {
              method: "POST",
              headers: { "content-type": "application/json", accept: "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({ creditId: option.creditId, requestId }),
            });
            const body = (await res.json()) as { ok?: boolean; outcome?: string; message?: string };
            creditStatus.set(key, body.message ?? "Claude could not redeem the reset.");
            if (body.outcome !== "requestFailed" && body.outcome !== "unconfirmed") {
              pendingRequestIds.delete(key);
            }
            creditButtonsBusy.delete(key);
            if (body.ok) {
              void refreshClaudeMachine(machineId, true);
            } else {
              render();
            }
          } catch (err) {
            creditStatus.set(key, (err as Error)?.message ?? "Claude could not redeem the reset.");
            creditButtonsBusy.delete(key);
            render();
          }
        });
        row.append(main, btn);
        box.append(row);
        const status = creditStatus.get(key);
        if (status) {
          const statusEl = el("div", "ouv-credit-status", status);
          statusEl.setAttribute("data-oc-usage-credit-status", option.creditId);
          box.append(statusEl);
        }
      }
      parent.append(box);
    }

    function renderClaude(stops: HeatStop[]) {
      claudeMachinesEl.replaceChildren();
      for (const m of allMachines()) {
        const block = el("div", "ouv-machine");
        block.setAttribute("data-oc-usage-machine", m.id || "this");
        const head = el("div", "ouv-machine-head");
        head.append(el("span", "ouv-machine-name", m.self ? `${m.name} (this machine)` : m.name));
        const st = stateFor(m.id);
        const plan = st.payload?.ok ? st.payload.plan : "";
        if (plan) head.append(el("span", "ouv-muted", plan));
        block.append(head);
        if (!m.online) {
          block.append(el("div", "ouv-muted", "offline — Claude stays on that machine"));
          claudeMachinesEl.append(block);
          continue;
        }
        if (st.error) {
          const note = el("div", "ouv-note", st.error.message);
          note.setAttribute("data-oc-usage-claude-error", st.error.code);
          block.append(note);
        }
        const windows = st.payload?.ok ? (st.payload.windows ?? []) : null;
        if (windows) {
          if (windows.length === 0) {
            block.append(el("div", "ouv-muted", "No Claude limits reported."));
          }
          for (const win of windows) {
            renderWindowRow(
              block,
              `claude-${win.id}`,
              win.label,
              win.usedPercent,
              win.resetsAt,
              win.windowDurationMins * 60_000,
              stops,
            );
          }
          renderCredits(block, m.id, st.payload?.resetCredits ?? null, stops);
        } else if (!st.error) {
          block.append(el("div", "ouv-muted", "Loading…"));
        }
        claudeMachinesEl.append(block);
      }
    }

    function render() {
      const stops = heatStops();
      // Go bars
      for (const w of GO_WINDOWS) {
        const col = columns.get(`go-${w.id}`);
        const fill = col?.firstElementChild as HTMLElement | null;
        const win = goUsage?.[w.id];
        const percent = win?.percent ?? 0;
        if (fill) {
          fill.style.height = goUsage ? `${Math.max(2, Math.min(100, percent))}%` : "0%";
          if (stops.length && goUsage) {
            const pace = paceFor(w.ms, win?.resetsAt ?? null, percent);
            const heat = heatForPace(pace, percent);
            fill.style.background = `linear-gradient(to top, ${cssColor(heatColor(stops, heat - 0.2))}, ${cssColor(
              heatColor(stops, heat),
            )})`;
          }
        }
      }
      // Local Claude bars
      const localState = stateFor("");
      const localWindows = localState.payload?.ok ? (localState.payload.windows ?? []) : null;
      for (const id of CLAUDE_MAIN) {
        const col = columns.get(`claude-${id}`);
        const fill = col?.firstElementChild as HTMLElement | null;
        const win = localWindows?.find((w) => w.id === id);
        const percent = win?.usedPercent ?? 0;
        if (fill) {
          fill.style.height = localWindows && win ? `${Math.max(2, Math.min(100, percent))}%` : "0%";
          if (stops.length && localWindows && win) {
            const pace = paceFor(win.windowDurationMins * 60_000, win.resetsAt, percent);
            const heat = heatForPace(pace, percent);
            fill.style.background = `linear-gradient(to top, ${cssColor(heatColor(stops, heat - 0.2))}, ${cssColor(
              heatColor(stops, heat),
            )})`;
          }
        }
      }
      const localError = localState.error;
      const anyError = !!goError || !!localError;
      alertEl.hidden = !anyError;
      trigger.setAttribute(
        "aria-label",
        anyError
          ? `Account usage — ${(goError ?? localError)?.message ?? "error"}`
          : "Account usage",
      );
      renderGoRows(stops);
      renderClaude(stops);
      const stamps = [goFetchedAt, localState.fetchedAt].filter((n) => n > 0);
      const anyLoading =
        goLoading || Array.from(claudeStates.values()).some((s) => s.payload === null && !s.error);
      stampEl.textContent = anyLoading
        ? "refreshing…"
        : stamps.length
          ? `updated ${clockLabel(Math.max(...stamps))}`
          : "—";
      refreshBtn.disabled = goLoading;
    }

    // -- data --------------------------------------------------------------

    async function refreshGo(force = false) {
      if (goInFlight || disposed) return;
      goInFlight = true;
      if (force) {
        goLoading = true;
        render();
      }
      try {
        const res = await fetch(`${BASE}/go${force ? "?force=1" : ""}`, {
          headers: { accept: "application/json" },
          credentials: "same-origin",
        });
        const body = (await res.json()) as GoPayload;
        const sig = JSON.stringify(body);
        if (sig !== goSig) {
          goSig = sig;
          if (body.ok && body.usage) {
            goUsage = body.usage;
            goAccount = body.account ?? goAccount;
            goError = null;
            goFetchedAt = body.fetchedAt ?? Date.now();
          } else {
            goUsage = null;
            if (body.account) goAccount = body.account;
            goError = body.error ?? { code: `http_${res.status}`, message: `Usage request failed (${res.status})` };
            goFetchedAt = body.fetchedAt ?? Date.now();
          }
          if (!disposed) render();
        }
      } catch (err) {
        const sig = JSON.stringify({ error: String(err) });
        if (sig !== goSig) {
          goSig = sig;
          goError = { code: "network_error", message: (err as Error)?.message ?? "Usage request failed" };
          goFetchedAt = Date.now();
          if (!disposed) render();
        }
      } finally {
        goInFlight = false;
        if (force && !disposed) {
          goLoading = false;
          render();
        }
      }
    }

    async function refreshClaudeMachine(machineId: string, force = false) {
      const st = stateFor(machineId);
      if (disposed) return;
      try {
        const res = await fetch(routeFor(machineId, `claude${force ? "?force=1" : ""}`), {
          headers: { accept: "application/json" },
          credentials: "same-origin",
        });
        const body = (await res.json()) as ClaudePayload;
        const sig = JSON.stringify(body);
        if (sig !== st.sig) {
          st.sig = sig;
          if (body.ok) {
            st.payload = body;
            st.error = null;
            st.fetchedAt = body.fetchedAt ?? Date.now();
          } else {
            st.payload = null;
            st.error = body.error ?? { code: `http_${res.status}`, message: `Usage request failed (${res.status})` };
            st.fetchedAt = body.fetchedAt ?? Date.now();
          }
          if (!disposed) render();
        }
      } catch (err) {
        const sig = JSON.stringify({ error: String(err) });
        if (sig !== st.sig) {
          st.sig = sig;
          st.payload = null;
          st.error = { code: "network_error", message: (err as Error)?.message ?? "Usage request failed" };
          st.fetchedAt = Date.now();
          if (!disposed) render();
        }
      }
    }

    async function refreshAllClaude(force = false) {
      await loadMachines();
      const list = allMachines();
      const activeIds = new Set(list.map((m) => m.id));
      for (const id of Array.from(claudeStates.keys())) {
        if (!activeIds.has(id)) claudeStates.delete(id);
      }
      await Promise.all(
        list
          .filter((m) => m.self || m.online)
          .map((m) => refreshClaudeMachine(m.id, force)),
      );
      if (!disposed) render();
    }

    function reportActivity() {
      if (disposed || document.hidden) return Promise.resolve();
      return refreshMachinesAndLease();
    }

    async function refreshMachinesAndLease() {
      await loadMachines();
      const list = allMachines();
      const posts: Promise<unknown>[] = [];
      for (const m of list) {
        if (!m.self && !m.online) continue;
        posts.push(
          fetch(routeFor(m.id, "activity"), {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ clientId: m.self ? clientId : `${clientId}:${m.id}` }),
          }).catch(() => undefined),
        );
      }
      await Promise.all(posts);
    }

    // -- interaction -------------------------------------------------------

    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      pinned = !pinned;
      setOpen(pinned);
    });
    refreshBtn.addEventListener("click", (event) => {
      event.preventDefault();
      void refreshGo(true);
      void refreshAllClaude(true);
    });
    const cancelClose = () => {
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    };
    const scheduleClose = () => {
      if (pinned) return;
      cancelClose();
      closeTimer = setTimeout(() => {
        closeTimer = null;
        if (!pinned) setOpen(false);
      }, 220);
    };
    root.addEventListener("pointerenter", () => {
      cancelClose();
      setOpen(true);
    });
    root.addEventListener("pointerleave", scheduleClose);
    const onPointerDown = (event: PointerEvent) => {
      if (!open) return;
      const target = event.target;
      if (target instanceof Node && root.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && open) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);

    // -- timers ------------------------------------------------------------

    const goTimer = setInterval(() => {
      if (!document.hidden) void refreshGo(false);
    }, GO_POLL_MS);
    const claudeTimer = setInterval(() => {
      if (!document.hidden) void refreshAllClaude(false);
    }, CLAUDE_REFRESH_MS);
    const activityTimer = setInterval(() => void reportActivity(), ACTIVITY_MS);
    const onVisibility = () => {
      if (document.hidden) return;
      void reportActivity().then(() => {
        if (Date.now() - goFetchedAt > 10_000) void refreshGo(false);
        if (Date.now() - stateFor("").fetchedAt > 30_000) void refreshAllClaude(false);
      });
    };
    document.addEventListener("visibilitychange", onVisibility);

    // -- injection ---------------------------------------------------------

    let currentAnchor: HTMLElement | null = null;
    let disposeForeign: (() => void) | null = null;

    function findSplitButton(): HTMLElement | null {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>("button[title]"));
      const byTitle = buttons.find((button) => (button.title ?? "").trim().toLowerCase().startsWith("split view"));
      if (byTitle) return byTitle;
      const icon = document.querySelector("svg.lucide-columns-2, svg.lucide-columns2");
      const fallback = icon?.closest("button");
      return fallback instanceof HTMLElement ? fallback : null;
    }

    function inject() {
      if (disposed) return;
      const anchor = findSplitButton();
      if (!anchor) return;
      if (root.isConnected && currentAnchor === anchor) return;
      if (disposeForeign) {
        try {
          disposeForeign();
        } catch {
          // ignore
        }
        disposeForeign = null;
      }
      currentAnchor = anchor;
      disposeForeign = kit.foreign(anchor, root, {
        position: "after",
        onRemove: () => {
          if (currentAnchor === anchor) {
            currentAnchor = null;
            disposeForeign = null;
          }
        },
      });
    }

    inject();
    const stopWatch = kit.watch(["button[title]"], inject);

    render();
    void reportActivity().then(() => Promise.all([refreshGo(false), refreshAllClaude(false)]));

    return () => {
      disposed = true;
      clearInterval(goTimer);
      clearInterval(claudeTimer);
      clearInterval(activityTimer);
      if (closeTimer !== null) clearTimeout(closeTimer);
      for (const t of confirmTimers.values()) clearTimeout(t);
      confirmTimers.clear();
      disposeColorProbe();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibility);
      stopWatch();
      disposeForeign?.();
      disposeForeign = null;
      root.remove();
    };
  },
};
