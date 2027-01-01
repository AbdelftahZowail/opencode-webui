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
  if (p.kind === "agent-permission") return `Permissions of agent ${p.name ?? ""}`.trim();
  return `${p.kind === "mcp" ? "MCP server" : p.kind === "plugin" ? "Plugin" : "Agent"} ${p.name ?? ""}`;
}
function differsFromKnown(item: SharedItemView | undefined, known: SharedKnownView): boolean {
  const localHas = !!item && !item.deleted;
  if (known.deleted) return localHas;
  if (!localHas) return true;
  try { return JSON.stringify(item?.value) !== JSON.stringify(known.value); } catch { return true; }
}
function plainSummary(itemId: string, item: SharedItemView | undefined, fallback: string): string {
  const p = parseEngineItemId(itemId);
  if (!p || p.kind !== "agent" || !item || item.deleted) return fallback;
  const value = item.value && typeof item.value === "object" && !Array.isArray(item.value)
    ? item.value as { config?: unknown } : null;
  const cfg = value?.config && typeof value.config === "object" && !Array.isArray(value.config)
    ? value.config as Record<string, unknown> : null;
  if (!cfg) return fallback;
  const parts: string[] = [];
  if (typeof cfg.system === "string" && cfg.system.trim()) parts.push("own instructions");
  if (typeof cfg.steps === "number") parts.push(`at most ${cfg.steps} steps`);
  if (parts.length === 0 && typeof cfg.description === "string" && cfg.description.trim()) parts.push("own description");
  if (parts.length === 0 && cfg.model !== undefined) parts.push("own model");
  if (parts.length === 0 && typeof cfg.mode === "string") parts.push(`mode ${cfg.mode}`);
  if (parts.length === 0 && cfg.hidden === true) parts.push("hidden");
  if (parts.length === 0 && cfg.disabled === true) parts.push("disabled");
  if (parts.length > 0) return `changes how this agent works (${parts.join(", ")})`;
  return fallback === "empty agent" ? "changes how this agent works (no extra settings)" : fallback;
}
/** One engine item row: name (13px), description (12px), metadata, then action and switch columns. */
export function EngineItemLine({ itemId, showToggle = true }: { itemId: string; showToggle?: boolean }) {
  const snap = useSharedSettings();
  const item = useSharedItem(itemId);
  const status = useSharedEngineStatus(itemId);
  const [busy, setBusy] = useState(false);
  if (!item && !status) return null;
  const localOnly = item?.localOnly ?? status?.localOnly ?? false;
  const kept = status?.kept === true;
  const offeredPending = status?.offerPending === true;
  const canAdd = offeredPending && status?.cannotAdd !== true;
  const ignored = status?.offered === true && localOnly && !kept;
  const origin = item?.origin ?? null;
  const from = status?.fromName ?? (origin ? (origin === snap.selfId ? "this machine" : snap.peers.find((p) => p.id === origin)?.name ?? origin) : null);
  const fallbackSummary = status?.summary ?? (item && !item.deleted ? formatSharedValue(itemId, item.value) : "Not set here");
  const summary = plainSummary(itemId, item, fallbackSummary);
  const peerDiffs = !localOnly && item
    ? snap.peers.filter((p) => p.id !== snap.selfId && item.known[p.id] && differsFromKnown(item, item.known[p.id]!)) : [];
  const state = kept ? "kept" : offeredPending ? "offered" : localOnly ? "only-this-machine" : status?.differs ? "differs" : "shared";
  const hasSwitch = showToggle && !!item && !kept && status?.cannotAdd !== true;
  const hasControls = canAdd || hasSwitch;
  const switchLabel = offeredPending || ignored ? "Ignore" : "Only this machine";
  const hasMeta = kept || (localOnly && !kept) || (!offeredPending && !!from && !kept) ||
    (!offeredPending && !kept && !!status?.differs) || status?.replacesLocal === true || peerDiffs.length > 0 ||
    !!status?.notAvailableModel || (status?.localReasons?.length ?? 0) > 0 ||
    !!status?.restartNeeded || !!status?.error;
  return (
    <div data-oc-shared-engine-line={itemId} data-oc-shared-engine-state={state}
      className="grid grid-cols-1 gap-x-3 gap-y-1.5 sm:grid-cols-[minmax(0,1fr)_7rem_10rem] sm:items-center">
      <div className="min-w-0">
        <div className="truncate text-[13px] leading-snug text-[var(--text-base)]">{engineItemLabel(itemId)}</div>
        <div data-oc-shared-engine-value data-oc-shared-engine-summary
          className="mt-0.5 text-[12px] leading-snug text-[var(--text-weak)]">
          {summary}
        </div>
        {hasMeta && (
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-snug text-[var(--text-weaker)]">
            {kept && <span data-oc-shared-engine-kept>kept on this machine</span>}
            {localOnly && !kept && (
              <span data-oc-shared-engine-localonly>{ignored ? "Ignored here" : "Only this machine"}</span>
            )}
            {!offeredPending && from && !kept && (
              <span data-oc-shared-engine-origin={origin ?? ""}>from {from}</span>
            )}
            {!offeredPending && !kept && status?.differs && <span data-oc-shared-engine-differs>differs here</span>}
            {status?.replacesLocal && (
              <span data-oc-shared-engine-replaces className="text-[var(--surface-warning-strong)]">
                replaces yours{status.replacesNote ? ` — ${status.replacesNote}` : ""}
              </span>
            )}
            {peerDiffs.map((p) => <span key={p.id} data-oc-shared-engine-diff={p.id}>differs on {p.name}</span>)}
            {status?.notAvailableModel && (
              <span data-oc-shared-engine-unavailable className="text-[var(--surface-warning-strong)]">
                not available here: {status.notAvailableModel}
              </span>
            )}
            {status?.localReasons && status.localReasons.length > 0 && (
              <span data-oc-shared-engine-reasons title={status.localReasons.join(", ")}>
                kept: {status.localReasons.join(", ")}
              </span>
            )}
            {status?.restartNeeded && <span data-oc-shared-engine-restart>restart OpenCode to apply</span>}
            {status?.error && (
              <span data-oc-shared-engine-error className="text-[var(--surface-warning-strong)]">{status.error}</span>
            )}
          </div>
        )}
      </div>
      {hasControls && (
        <div className="flex items-center justify-between gap-3 sm:contents">
          {canAdd && (
            <div className="flex sm:col-start-2 sm:justify-start">
              <Button data-oc-shared-engine-takeover={itemId} size="xs" variant="secondary" disabled={busy}
                className="min-w-[5.5rem]"
                onClick={() => { setBusy(true); void applySharedEngineItem(itemId).finally(() => setBusy(false)); }}>
                {busy ? "Adding…" : "Add here"}
              </Button>
            </div>
          )}
          {hasSwitch && (
            <label className={`inline-flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--text-weak)] sm:col-start-3 sm:justify-self-end ${offeredPending ? "" : "ml-auto sm:ml-0"}`}>
              <span>{switchLabel}</span>
              <Switch size="sm" data-oc-shared-engine-toggle={itemId} checked={localOnly}
                title={`${switchLabel}: ${engineItemLabel(itemId)}`} aria-label={`${switchLabel}: ${engineItemLabel(itemId)}`}
                onCheckedChange={(checked) => void setSharedLocalOnly(itemId, checked)} />
            </label>
          )}
        </div>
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
  const groups: Array<{ key: string; name: string; ids: string[] }> = [];
  for (const id of offered) {
    const st = engine?.entries[id];
    const item = snap.items[id];
    const origin = item?.origin ?? "";
    const name = st?.fromName ??
      (origin ? (origin === snap.selfId ? "this machine" : snap.peers.find((p) => p.id === origin)?.name ?? origin) : snap.engine?.machineName ?? "this machine");
    const key = origin || name;
    const group = groups.find((g) => g.key === key);
    if (group) group.ids.push(id);
    else groups.push({ key, name, ids: [id] });
  }
  return (
    <section data-oc-shared-engine className={`space-y-2 ${className}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="shrink-0 text-[13px] font-medium text-[var(--text-strong)]">OpenCode settings</h3>
          {engine?.file && (
            <code data-oc-shared-engine-file className="truncate font-mono text-[10px] text-[var(--text-weaker)]">
              {engine.file}
            </code>
          )}
        </div>
        <Button data-oc-shared-engine-scan size="xs" variant="ghost" className="ml-auto" disabled={scanBusy}
          onClick={() => { setScanBusy(true); void scanSharedEngine().finally(() => setScanBusy(false)); }}>
          <RefreshCw className={scanBusy ? "animate-spin" : ""} />
          {scanBusy ? "Scanning…" : "Scan config"}
        </Button>
      </div>
      {engine?.error && (
        <div data-oc-shared-engine-file-error className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2 text-[11px] text-[var(--surface-warning-strong)]">
          {engine.error}
        </div>
      )}
      {groups.length > 0 && (
        <div data-oc-shared-engine-offered className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
          <div>
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Not added here yet</h4>
            <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-weak)]">
              These settings are on another machine and stay off this one until you click Add here.
            </p>
          </div>
          {groups.map((group) => (
            <div key={group.key} className="space-y-1">
              <div data-oc-shared-engine-offer-from={group.key} className="text-[11px] font-medium text-[var(--text-weak)]">
                From {group.name}
              </div>
              <div className="space-y-1.5">
                {group.ids.map((id) => <EngineItemLine key={id} itemId={id} />)}
              </div>
            </div>
          ))}
        </div>
      )}
      {rest.length > 0 && (
        <div data-oc-shared-engine-list className="space-y-1.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
          {rest.map((id) => <EngineItemLine key={id} itemId={id} />)}
        </div>
      )}
      {list.length === 0 && (
        <p className="text-[11px] text-[var(--text-weaker)]">No model, agent, MCP server or plugin settings in the OpenCode config yet.</p>
      )}
    </section>
  );
}
