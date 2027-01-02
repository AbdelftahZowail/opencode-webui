import { autoRegister } from "../../extensions/registry";
import { formatSince, isMachineUsable, machineOfflineInfo, useMachines } from "../../lib/machines";

/**
 * Quiet per-machine label (target `machine.badge`, prop `machineID`).
 * Only visible when at least one machine is paired; a stable colour derived
 * from the machine id picks from the existing chart tokens.
 */

const COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];

function colorFor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length]!;
}

export function MachineBadge({ machineID }: { machineID?: string | null }) {
  const { self, machines, paired } = useMachines();
  if (!paired || !machineID) return null;
  const machine = machineID === self?.id ? self : machines.find((m) => m.id === machineID);
  const name = machine?.name ?? machineID.slice(0, 10);
  const offline = machine ? !isMachineUsable(machine) : false;
  const offlineInfo = machine ? machineOfflineInfo(machine) : null;
  const color = colorFor(machineID);
  const title = `${name}${
    offlineInfo
      ? ` — offline: ${offlineInfo.text}${offlineInfo.since ? ` since ${formatSince(offlineInfo.since)}` : ""}`
      : ""
  }${machine?.via ? ` — through ${machine.viaName ?? "relay"}` : ""}`;
  return (
    <span
      data-oc-machine-badge={machineID}
      data-oc-machine-name={name}
      data-oc-machine-offline={offline ? "true" : "false"}
      title={title}
      className="inline-flex max-w-[7.5rem] shrink-0 items-center gap-1 text-[10px] leading-none text-[var(--text-weak)]"
    >
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: color, opacity: offline ? 0.45 : 1 }}
      />
      <span className="truncate">{name}</span>
    </span>
  );
}

autoRegister({
  "machine.badge": (p) => <MachineBadge machineID={p.machineID as string | undefined} />,
});
