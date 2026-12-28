import { RefreshCw, WifiOff } from "lucide-react";
import { autoRegister } from "../extensions/registry";
import { Spinner } from "./ui";

/**
 * R11 — Reconnecting strip (v2 `component/reconnecting.tsx`).
 *
 * One non-blocking line at the top while the SSE stream and/or the service
 * endpoint is known down. Purely presentational: the store owns
 * `connected`/`serviceOK`/`streamFailed`; the caller passes them (plus an
 * optional retry). Renders nothing while healthy, so it costs one comparison
 * at rest.
 *
 * Targets: `reconnect.overlay`.
 */

export interface ReconnectOverlayProps {
  /** The live SSE stream is attached. */
  connected: boolean;
  /** The proxy can reach the service (`/api/webui/status` ok). */
  serviceOK: boolean;
  /** A reconnect attempt itself failed (evidence beyond a transient drop). */
  streamFailed?: boolean;
  /** Optional manual re-probe + immediate stream retry. */
  onRetry?: () => void;
}

export function ReconnectOverlay({ connected, serviceOK, streamFailed, onRetry }: ReconnectOverlayProps) {
  // `connected` stays part of the target contract; visibility is driven by
  // the last real check/attempt so a transient drop that heals shows nothing.
  void connected;
  if (serviceOK && !streamFailed) return null;

  const serviceDown = !serviceOK;

  return (
    <div
      role="status"
      aria-live="polite"
      data-oc-reconnect
      data-oc-reconnect-state={serviceDown ? "service" : "stream"}
      className="pointer-events-none fixed inset-x-0 top-0 z-[60] flex justify-center pt-[env(safe-area-inset-top)]"
    >
      <div className="pointer-events-none flex max-w-[calc(100vw-1rem)] items-center gap-2 rounded-b-md border border-t-0 border-[var(--border-weak-base)] bg-[var(--surface-float-base)] px-3 py-1 text-xs text-[var(--text-weak)] shadow-sm">
        {serviceDown ? (
          <WifiOff aria-hidden className="size-3.5 shrink-0 text-[var(--surface-critical-strong)]" />
        ) : (
          <Spinner className="size-3.5 shrink-0" />
        )}
        <span className="truncate text-[var(--text-strong)]">
          {serviceDown ? "Cannot reach the opencode service" : "Reconnecting to the event stream…"}
        </span>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="pointer-events-auto flex shrink-0 cursor-pointer items-center gap-1 rounded border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[11px] text-[var(--text-weak)] transition-colors hover:border-[var(--border-selected)] hover:text-[var(--text-strong)]"
          >
            <RefreshCw aria-hidden className="size-3" />
            Retry now
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-registration (spec §5.3)
// ---------------------------------------------------------------------------

autoRegister({
  "reconnect.overlay": (p) => <ReconnectOverlay {...(p as unknown as ReconnectOverlayProps)} />,
});
