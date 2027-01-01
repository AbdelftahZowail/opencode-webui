import { useEffect, useState } from "react";
import { Switch } from "../ui/switch";
import { SectionHeader } from "./shared";
import { getPrefs, setPref, subscribePrefs } from "../../prefs";
import { parseEngineItemId, useSharedItem, useSharedSettings } from "../../lib/sharedSettings";
import { SharedItemControls } from "./SharedSettingsSection";
import { EngineItemLine } from "./SharedEngineItems";

/**
 * Settings › Security — how agent permission requests are shown (parity R12).
 *
 * One pref-backed toggle: render a permission prompt as a full-viewport
 * overlay instead of the docked composer slot. Bound to the persisted
 * `permissionFullscreen` pref (see `src/prefs.ts`) and re-synced live, so
 * flipping it here repaints an open `PendingRequestsPanel` immediately. The
 * per-request `ctrl/⌘+f` binding in that panel overrides this default without
 * changing it.
 *
 * Kept as its own file/section (not folded into `AccessSection`) so it stays
 * visible even when the serve-config API is unavailable — `AccessSection`
 * early-returns on load error.
 */
export function PermissionSection() {
  const [fullscreen, setFullscreen] = useState(() => getPrefs().permissionFullscreen);
  const [autoAccept, setAutoAccept] = useState(() => getPrefs().autoAcceptPermissions);
  const autoAcceptItem = useSharedItem("pref.autoAcceptPermissions");
  useEffect(
    () =>
      subscribePrefs(() => {
        setFullscreen(getPrefs().permissionFullscreen);
        setAutoAccept(getPrefs().autoAcceptPermissions);
      }),
    [],
  );
  const autoAcceptShared = autoAcceptItem?.localOnly === false;
  const snap = useSharedSettings();
  const enginePermIds = Object.keys(snap.engine?.entries ?? {}).filter((id) => {
    const k = parseEngineItemId(id)?.kind;
    return k === "permission" || k === "agent-permission";
  }).sort();

  return (
    <div data-oc-permission-settings className="space-y-4">
      <SectionHeader title="Permission prompts" note="how agent permission requests are shown" />
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] text-[var(--text-strong)]">Permission prompts full-screen</div>
          <p className="mt-0.5 text-[11px] text-[var(--text-weaker)]">
            Show permission requests in a full-screen overlay by default (ctrl+f on a request toggles it).
          </p>
          <SharedItemControls itemId="pref.permissionFullscreen" />
        </div>
        <Switch
          checked={fullscreen}
          title="Permission prompts full-screen"
          onCheckedChange={(checked) => setPref("permissionFullscreen", checked)}
        />
      </div>
      {enginePermIds.length > 0 && (
        <div data-oc-engine-permissions className="space-y-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
          <div className="text-[12px] font-medium text-[var(--text-strong)]">OpenCode permission rules</div>
          <p className="text-[10px] text-[var(--text-weaker)]">Never applied automatically on another machine — review and take over only by click.</p>
          {enginePermIds.map((id) => <EngineItemLine key={id} itemId={id} />)}
        </div>
      )}
      {autoAccept && (
        <div
          data-oc-auto-accept-on
          data-oc-auto-accept-shared={autoAcceptShared ? "true" : "false"}
          className={`space-y-1 rounded-md border px-2.5 py-2 text-[11px] ${
            autoAcceptShared
              ? "border-[var(--surface-critical-base)] bg-[var(--surface-critical-weak)] text-[var(--surface-critical-strong)]"
              : "border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] text-[var(--surface-warning-strong)]"
          }`}
        >
          <div className="text-[12px] font-medium">Auto-accept permissions is ON</div>
          <p>
            {autoAcceptShared
              ? "Shared with paired machines — they visibly show auto-accept as on and accept permission requests too."
              : "Only this machine — paired machines do not auto-accept permissions."}
          </p>
          <SharedItemControls itemId="pref.autoAcceptPermissions" />
        </div>
      )}
    </div>
  );
}
