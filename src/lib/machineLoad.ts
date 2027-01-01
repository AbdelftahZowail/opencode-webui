/**
 * Machine load lines for Settings › Machines. Polled only while the section
 * is open (the section owns the poller); no store or global timer is added.
 */

export interface MachineLoadLine {
  id: string;
  name: string;
  online: boolean;
  line: string;
  stale: boolean;
  unknown: boolean;
  ageMs: number | null;
  reservationCount: number;
}

export interface MachineLoadReport {
  self: MachineLoadLine | null;
  machines: MachineLoadLine[];
  at: number | null;
}

function toLine(raw: unknown): MachineLoadLine | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.line !== "string") return null;
  return {
    id: r.id,
    name: typeof r.name === "string" ? r.name : r.id,
    online: r.online === true,
    line: r.line,
    stale: r.stale === true,
    unknown: r.unknown === true,
    ageMs: typeof r.ageMs === "number" ? r.ageMs : null,
    reservationCount: typeof r.reservationCount === "number" ? r.reservationCount : 0,
  };
}

export async function fetchMachineLoads(): Promise<MachineLoadReport | null> {
  try {
    const res = await fetch("/api/webui/machines/load", { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const body = raw as Record<string, unknown>;
    const self = toLine(body.self);
    const machines = Array.isArray(body.machines)
      ? body.machines.map(toLine).filter((m): m is MachineLoadLine => m !== null)
      : [];
    return { self, machines, at: typeof body.at === "number" ? body.at : null };
  } catch {
    return null;
  }
}
