import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import {
  applySharedEngineItem, formatSharedValue, parseEngineItemId, scanSharedEngine, setSharedLocalOnly,
  useSharedEngine, useSharedEngineStatus, useSharedItem, useSharedSettings,
  type SharedItemView, type SharedKnownView,
} from "../../lib/sharedSettings";

export function engineItemLabel(id: string): string {
  const p = parseEngineItemId(id);
  if (!p) return id;
  if (p.kind === "model") return "Model";
  if (p.kind === "small_model") return "Small model";
  if (p.kind === "permission") return "Permission rules";
  if (p.kind === "agent-permission") return `Agent permissions ${p.name ?? ""}`;
  return `${p.kind === "mcp" ? "MCP server" : p.kind === "plugin" ? "Plugin" : "Agent"} ${p.name ?? ""}`;
}
function differsFromKnown(item: SharedItemView | undefined, known: SharedKnownView): boolean {
  const localHas = !!item && !item.deleted;
  if (known.deleted) return localHas;
  if (!localHas) return true;
  try { return JSON.stringify(item?.value) !== JSON.stringify(known.value); } catch { return true; }
}
/** One quiet line per OpenCode engine item: origin, differs, local-only, key/unavailable/restart notes. */
export function EngineItemLine({ itemId, showToggle = true }: { itemId: string; showToggle?: boolean }) {
  const snap = useSharedSettings();
  const item = useSharedItem(itemId);
  const status = useSharedEngineStatus(itemId);
  const [busy, setBusy] = useState(false);
  if (!item && !status) return null;
  const localOnly = item?.localOnly ?? status?.localOnly ?? false;
  const origin = item?.origin ?? null;
  const from = status?.originName ?? (origin ? (origin === snap.selfId ? "this machine" : snap.peers.find((p) => p.id === origin)?.name ?? origin) : null);
  const machine = snap.engine?.machineName ?? "this machine";
  const peerDiffs = !localOnly && item
    ? snap.peers.filter((p) => p.id !== snap.selfId && item.known[p.id] && differsFromKnown(item, item.known[p.id]!)) : [];
  const takeover = (status?.manualApply ?? false) && !!item && !item.deleted && item.origin !== snap.selfId && (status?.differs ?? false);
  return (
    <div data-oc-shared-engine-line={itemId}
      data-oc-shared-engine-state={localOnly ? "only-this-machine" : status?.differs ? "differs" : "shared"}
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-0.5 text-[10px] text-[var(--text-weaker)]">
      <span className="text-[var(--text-base)]">{engineItemLabel(itemId)}</span>
      <span data-oc-shared-engine-value className="max-w-[22rem] truncate font-mono text-[var(--text-weak)]">
        {item && !item.deleted ? formatSharedValue(itemId, item.value) : "Not set here"}
      </span>
      {localOnly && <span data-oc-shared-engine-localonly>Only this machine</span>}
      {from && <span data-oc-shared-engine-origin={origin ?? ""}>from {from}</span>}
      {!localOnly && status?.differs && <span data-oc-shared-engine-differs>differs here</span>}
      {peerDiffs.map((p) => <span key={p.id} data-oc-shared-engine-diff={p.id}>differs on {p.name}</span>)}
      {status?.needsKey && <span data-oc-shared-engine-needs-key>needs its own key on {machine}</span>}
      {status?.notAvailableModel && <span data-oc-shared-engine-unavailable className="text-[var(--surface-warning-strong)]">not available here: {status.notAvailableModel}</span>}
      {status?.localReasons && status.localReasons.length > 0 && <span data-oc-shared-engine-reasons title={status.localReasons.join(", ")}>local: {status.localReasons.join(", ")}</span>}
      {status?.restartNeeded && <span data-oc-shared-engine-restart>restart OpenCode to apply</span>}
      {status?.error && <span data-oc-shared-engine-error className="text-[var(--surface-warning-strong)]">{status.error}</span>}
      {takeover && (
        <Button data-oc-shared-engine-takeover={itemId} size="xs" variant="ghost" disabled={busy}
          onClick={() => { setBusy(true); void applySharedEngineItem(itemId).finally(() => setBusy(false)); }}>
          {busy ? "Applying…" : "Take over here"}
        </Button>
      )}
      {showToggle && item && (
        <label className="ml-auto inline-flex shrink-0 items-center gap-1">
          <span>Only this machine</span>
          <Switch size="sm" data-oc-shared-engine-toggle={itemId} checked={localOnly}
            title={`Only this machine: ${engineItemLabel(itemId)}`} aria-label={`Only this machine: ${engineItemLabel(itemId)}`}
            onCheckedChange={(checked) => void setSharedLocalOnly(itemId, checked)} />
        </label>
      )}
    </div>
  );
}
/** Settings › Shell / Machines › Shared settings: shared OpenCode config items with scan. */
export function SharedEngineSettings({ className = "" }: { className?: string }) {
  const snap = useSharedSettings();
  const engine = useSharedEngine();
  const [scanBusy, setScanBusy] = useState(false);
  if (!engine && !Object.keys(snap.items).some((id) => parseEngineItemId(id))) return null;
  const list = [...new Set([...Object.keys(engine?.entries ?? {}), ...Object.keys(snap.items)])].filter((id) => parseEngineItemId(id)).sort();
  return (
    <section data-oc-shared-engine className={`space-y-1.5 ${className}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-[12px] font-medium text-[var(--text-strong)]">OpenCode settings</h4>
        {engine?.file && <code data-oc-shared-engine-file className="truncate font-mono text-[9px] text-[var(--text-weaker)]">{engine.file}</code>}
        <Button data-oc-shared-engine-scan size="xs" variant="ghost" className="ml-auto" disabled={scanBusy}
          onClick={() => { setScanBusy(true); void scanSharedEngine().finally(() => setScanBusy(false)); }}>
          <RefreshCw className={scanBusy ? "animate-spin" : ""} />
          {scanBusy ? "Scanning…" : "Scan config"}
        </Button>
      </div>
      {engine?.error && <div data-oc-shared-engine-file-error className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2 text-[11px] text-[var(--surface-warning-strong)]">{engine.error}</div>}
      {list.length === 0 ? (
        <p className="text-[11px] text-[var(--text-weaker)]">No model, agent, MCP server or plugin settings in the OpenCode config yet.</p>
      ) : (
        <div className="space-y-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-1.5">
          {list.map((id) => <EngineItemLine key={id} itemId={id} />)}
        </div>
      )}
    </section>
  );
}
