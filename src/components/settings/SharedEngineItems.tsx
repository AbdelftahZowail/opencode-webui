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
/** One engine item: offered rows ("On <machine>: <name>", plain words, Add here) or a quiet shared/kept line. */
export function EngineItemLine({ itemId, showToggle = true }: { itemId: string; showToggle?: boolean }) {
  const snap = useSharedSettings();
  const item = useSharedItem(itemId);
  const status = useSharedEngineStatus(itemId);
  const [busy, setBusy] = useState(false);
  if (!item && !status) return null;
  const localOnly = item?.localOnly ?? status?.localOnly ?? false;
  const kept = status?.kept === true;
  const offeredPending = status?.offerPending === true;
  const origin = item?.origin ?? null;
  const from = status?.fromName ?? (origin ? (origin === snap.selfId ? "this machine" : snap.peers.find((p) => p.id === origin)?.name ?? origin) : null);
  const machine = snap.engine?.machineName ?? "this machine";
  const summary = status?.summary ?? (item && !item.deleted ? formatSharedValue(itemId, item.value) : "Not set here");
  const peerDiffs = !localOnly && item
    ? snap.peers.filter((p) => p.id !== snap.selfId && item.known[p.id] && differsFromKnown(item, item.known[p.id]!)) : [];
  const state = kept ? "kept" : offeredPending ? "offered" : localOnly ? "only-this-machine" : status?.differs ? "differs" : "shared";
  return (
    <div data-oc-shared-engine-line={itemId} data-oc-shared-engine-state={state}
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-0.5 text-[10px] text-[var(--text-weaker)]">
      {offeredPending ? (
        <span data-oc-shared-engine-offer-from className="text-[var(--text-base)]">
          On {from ?? machine}: {engineItemLabel(itemId)}
        </span>
      ) : (
        <span className="text-[var(--text-base)]">{engineItemLabel(itemId)}</span>
      )}
      <span data-oc-shared-engine-value data-oc-shared-engine-summary className="max-w-[26rem] text-[var(--text-weak)]">
        {summary}
      </span>
      {kept && <span data-oc-shared-engine-kept>kept on this machine</span>}
      {localOnly && !kept && <span data-oc-shared-engine-localonly>Only this machine</span>}
      {!offeredPending && from && <span data-oc-shared-engine-origin={origin ?? ""}>from {from}</span>}
      {!offeredPending && !kept && status?.differs && <span data-oc-shared-engine-differs>differs here</span>}
      {peerDiffs.map((p) => <span key={p.id} data-oc-shared-engine-diff={p.id}>differs on {p.name}</span>)}
      {status?.notAvailableModel && <span data-oc-shared-engine-unavailable className="text-[var(--surface-warning-strong)]">not available here: {status.notAvailableModel}</span>}
      {status?.localReasons && status.localReasons.length > 0 && (
        <span data-oc-shared-engine-reasons title={status.localReasons.join(", ")}>kept: {status.localReasons.join(", ")}</span>
      )}
      {status?.restartNeeded && <span data-oc-shared-engine-restart>restart OpenCode to apply</span>}
      {status?.error && <span data-oc-shared-engine-error className="text-[var(--surface-warning-strong)]">{status.error}</span>}
      {offeredPending && (
        <Button data-oc-shared-engine-takeover={itemId} size="xs" variant="secondary" disabled={busy}
          onClick={() => { setBusy(true); void applySharedEngineItem(itemId).finally(() => setBusy(false)); }}>
          {busy ? "Adding…" : "Add here"}
        </Button>
      )}
      {showToggle && item && !kept && (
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
/** Settings › Shell / Machines › Shared settings: offered OpenCode items and shared/kept config items. */
export function SharedEngineSettings({ className = "" }: { className?: string }) {
  const snap = useSharedSettings();
  const engine = useSharedEngine();
  const [scanBusy, setScanBusy] = useState(false);
  const itemIds = Object.keys(snap.items).filter((id) => parseEngineItemId(id));
  if (!engine && itemIds.length === 0) return null;
  const list = [...new Set([...Object.keys(engine?.entries ?? {}), ...itemIds])].sort();
  if (engine && !engine.file && list.length === 0 && !engine.error) return null;
  const offered = list.filter((id) => engine?.entries[id]?.offerPending === true);
  const rest = list.filter((id) => engine?.entries[id]?.offerPending !== true);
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
      {offered.length > 0 && (
        <div data-oc-shared-engine-offered className="space-y-1 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5">
          <div className="text-[11px] font-medium text-[var(--text-strong)]">Offered — add here only if you click</div>
          {offered.map((id) => <EngineItemLine key={id} itemId={id} />)}
        </div>
      )}
      {rest.length > 0 && (
        <div data-oc-shared-engine-list className="space-y-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-1.5">
          {rest.map((id) => <EngineItemLine key={id} itemId={id} />)}
        </div>
      )}
      {list.length === 0 && (
        <p className="text-[11px] text-[var(--text-weaker)]">No model, agent, MCP server or plugin settings in the OpenCode config yet.</p>
      )}
    </section>
  );
}
