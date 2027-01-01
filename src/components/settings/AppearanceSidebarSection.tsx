import {
  AUTO_SETTLE_OPTIONS,
  setAutoSettleDays,
  setSidebarLayout,
  useSidebarPrefs,
} from "../sidebar/sidebarPrefs";
import { SharedItemControls } from "./SharedSettingsSection";

export function AppearanceSidebarSection() {
  const prefs = useSidebarPrefs();
  return (
    <section
      data-oc-appearance-sidebar
      className="space-y-3 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[13px] text-[var(--text-strong)]">Sidebar layout</p>
          <p className="text-[11px] text-[var(--text-weaker)]">
            {prefs.layout === "workspaces"
              ? "Workspaces — grouped by folder (the previous layout)"
              : "Sessions — pinned, active and settled"}
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label="Sidebar layout"
          className="flex shrink-0 rounded-md border border-[var(--border-weak-base)] p-0.5"
        >
          {(
            [
              { value: "sessions", label: "Sessions" },
              { value: "workspaces", label: "Workspaces" },
            ] as const
          ).map((option) => {
            const on = prefs.layout === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={on}
                data-oc-sidebar-layout-option={option.value}
                onClick={() => setSidebarLayout(option.value)}
                className={`cursor-pointer rounded px-2 py-0.5 text-[11px] transition-colors ${
                  on
                    ? "bg-[var(--surface-raised-strong)] text-[var(--text-strong)]"
                    : "text-[var(--text-weak)] hover:text-[var(--text-strong)]"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
      <SharedItemControls itemId="sidebar.layout" />
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[13px] text-[var(--text-strong)]">Auto-settle after</p>
          <p className="text-[11px] text-[var(--text-weaker)]">
            Idle conversations move to Settled; a new message brings them back.
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label="Auto-settle after"
          className="flex shrink-0 rounded-md border border-[var(--border-weak-base)] p-0.5"
        >
          {AUTO_SETTLE_OPTIONS.map((option) => {
            const on = prefs.autoSettleDays === option.value;
            return (
              <button
                key={option.label}
                type="button"
                role="radio"
                aria-checked={on}
                data-oc-auto-settle-option={option.value === null ? "never" : String(option.value)}
                onClick={() => setAutoSettleDays(option.value)}
                className={`cursor-pointer rounded px-2 py-0.5 text-[11px] transition-colors ${
                  on
                    ? "bg-[var(--surface-raised-strong)] text-[var(--text-strong)]"
                    : "text-[var(--text-weak)] hover:text-[var(--text-strong)]"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
      <SharedItemControls itemId="sidebar.autoSettleDays" />
    </section>
  );
}
