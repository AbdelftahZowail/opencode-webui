import { Filter } from "lucide-react";
import { isMachineUsable, useMachines } from "../../lib/machines";
import { effectiveMachineFilter, setMachineFilter, useMachineFilter } from "./machineFilter";

/** Quiet machine filter for the session list (only shown once paired). */
export function MachineFilterBar() {
  const { self, machines, paired } = useMachines();
  const filter = useMachineFilter();
  if (!paired) return null;
  const ids = [self?.id, ...machines.map((m) => m.id)].filter((x): x is string => !!x);
  const value = effectiveMachineFilter(filter, ids);
  return (
    <label
      data-oc-machine-filter
      className="flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-base)]"
      title="Filter sessions by machine"
    >
      <Filter className="size-3 shrink-0 text-[var(--text-weaker)]" aria-hidden />
      <span className="sr-only">Machine filter</span>
      <select
        data-oc-machine-filter-select
        value={value}
        onChange={(e) => setMachineFilter(e.target.value)}
        className="min-w-0 flex-1 cursor-pointer bg-transparent text-[11px] text-[var(--text-strong)] outline-none"
      >
        <option data-oc-machine-filter-option="all" value="all">
          All machines
        </option>
        {self && (
          <option data-oc-machine-filter-option={self.id} value={self.id}>
            {self.name} (this machine)
          </option>
        )}
        {machines.map((m) => (
          <option key={m.id} data-oc-machine-filter-option={m.id} value={m.id}>
            {m.name}
            {isMachineUsable(m) ? "" : " (offline)"}
          </option>
        ))}
      </select>
    </label>
  );
}
