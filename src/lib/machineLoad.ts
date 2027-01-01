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

// ---- Machine notes (Settings › Machines) --------------------------------

export interface MachineFactsView {
  at: number;
  os: string;
  platform: string;
  arch: string;
  cores: number | null;
  memTotalBytes: number | null;
  memFreeBytes: number | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  tools: string[];
}

export interface GuidanceFileView {
  path: string;
  readFirst: string;
  exists: boolean;
  content?: string;
  size?: number;
  mtime?: number;
  truncated?: boolean;
  fixed?: boolean;
}

export interface NoteHistoryView {
  version: number;
  sections: Record<string, string>;
  guidanceFiles: string[];
  changedAt: number;
  changedBy: string;
  restoredFrom?: number;
}

export interface MachineNoteView {
  machine: string;
  name: string;
  owner: boolean;
  online: boolean;
  stale: boolean;
  ageMs: number | null;
  receivedAt: number | null;
  exists: boolean;
  version: number;
  sections: Record<string, string>;
  guidanceFiles: string[];
  markdown: string;
  updatedAt: number | null;
  updatedBy: string | null;
  restoredFrom?: number;
  history: NoteHistoryView[];
  facts: MachineFactsView | null;
  factsAt: number | null;
  factsAgeMs: number | null;
  factsStale: boolean;
  factsRefreshMinutes: number;
  guidance: GuidanceFileView[];
  guidanceFresh: boolean;
  guidanceAgeMs?: number | null;
  guidanceSavedAt?: number | null;
  guidanceError?: string;
  agentsMdBlock?: string | null;
}

export async function fetchMachineNote(machineId: string): Promise<MachineNoteView> {
  const res = await fetch(`/api/webui/machines/notes/${encodeURIComponent(machineId)}`, {
    headers: { accept: "application/json" },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
  return body as unknown as MachineNoteView;
}

export interface NoteSavePayload {
  sections?: Record<string, string>;
  guidanceFiles?: string[];
  baseVersion: number;
}

export interface NoteMutationResponse {
  status: number;
  body: Record<string, unknown>;
}

export async function saveMachineNote(machineId: string, payload: NoteSavePayload): Promise<NoteMutationResponse> {
  const res = await fetch(`/api/webui/machines/notes/${encodeURIComponent(machineId)}`, {
    method: "PUT",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, unknown>;
  return { status: res.status, body };
}

export async function restoreMachineNote(
  machineId: string,
  version: number,
  baseVersion: number,
): Promise<NoteMutationResponse> {
  const res = await fetch(`/api/webui/machines/notes/${encodeURIComponent(machineId)}/restore`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ version, baseVersion }),
  });
  const body = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as Record<string, unknown>;
  return { status: res.status, body };
}
