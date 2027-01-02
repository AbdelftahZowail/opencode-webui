import { useEffect, useSyncExternalStore } from "react";
import { subscribeEvents } from "../../lib/eventBus";

export type ApprovalMode = "ask" | "full";

export interface ApprovalPending {
  id: string;
  kind: string;
  kindLabel: string;
  summary: string;
  detail?: string;
  command?: string;
  workdir?: string;
  paths?: string[];
  destination?: string;
  instruction?: string;
  requesterMachineId: string;
  requesterMachineName: string;
  decidingMachineId: string;
  decidingMachineName: string;
  sessionID: string;
  chatTitle: string;
  chatMachineId: string;
  chatMachineName: string;
  status: "pending" | "approved" | "denied" | "expired" | "unclear";
  executing?: boolean;
  ok?: boolean;
  error?: string;
  output?: string;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
}

export interface ApprovalRuleInfo {
  id: string;
  kind: string;
  machineId: string;
  machineName: string;
  createdAt: number;
  decidingMachineId?: string;
  decidingMachineName?: string;
}

export interface ApprovalsData {
  self: { id: string; name: string };
  mode: ApprovalMode;
  pending: ApprovalPending[];
  recent: ApprovalPending[];
  rules: ApprovalRuleInfo[];
}

export const APPROVAL_KIND_LABELS: Record<string, string> = {
  machine_invite: "Create a pairing invite",
  machine_join: "Join a machine",
  machine_rename: "Rename this machine",
  machine_unpair: "Unpair a machine",
  machine_introduce: "Connect two machines directly",
  shell: "Run a command",
  fetch_files: "Fetch files",
  move_chat: "Move a chat",
};

export function approvalKindLabel(kind: string, fallback?: string): string {
  return fallback || APPROVAL_KIND_LABELS[kind] || kind.replace(/_/g, " ");
}

interface Snapshot {
  data: ApprovalsData | null;
  loading: boolean;
  error: string | null;
}

let snapshot: Snapshot = { data: null, loading: false, error: null };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
let synced = false;

function emit(): void {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot(): Snapshot {
  return snapshot;
}

async function readJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    const raw: unknown = text ? JSON.parse(text) : {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) body = raw as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!res.ok) {
    const message = typeof body.error === "string" && body.error ? body.error : text.slice(0, 200) || "HTTP " + res.status;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return body as T;
}

export function refreshApprovals(): Promise<void> {
  if (inflight) return inflight;
  snapshot = { ...snapshot, loading: true, error: null };
  emit();
  inflight = (async () => {
    try {
      const res = await fetch("/api/webui/approvals", { cache: "no-store" });
      const data = await readJson<ApprovalsData>(res);
      snapshot = {
        data: {
          self: data.self,
          mode: data.mode === "full" ? "full" : "ask",
          pending: Array.isArray(data.pending) ? data.pending : [],
          recent: Array.isArray(data.recent) ? data.recent : [],
          rules: Array.isArray(data.rules) ? data.rules : [],
        },
        loading: false,
        error: null,
      };
    } catch (err) {
      snapshot = {
        ...snapshot,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      inflight = null;
      emit();
    }
  })();
  return inflight;
}

export function ensureApprovalsSync(): void {
  if (synced) return;
  synced = true;
  subscribeEvents("webui.approval.changed", () => {
    void refreshApprovals();
  });
  subscribeEvents("webui.machines.changed", () => {
    void refreshApprovals();
  });
}

export function useApprovals(): Snapshot {
  ensureApprovalsSync();
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    ensureApprovalsSync();
    if (!snapshot.data && !snapshot.loading) void refreshApprovals();
  }, []);
  return snap;
}

export async function setApprovalMode(mode: ApprovalMode): Promise<string | null> {
  try {
    const res = await fetch("/api/webui/approvals/mode", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    await readJson(res);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  await refreshApprovals();
  return null;
}

export async function decideApproval(
  req: ApprovalPending,
  decision: "approve" | "deny" | "always",
): Promise<string | null> {
  try {
    const res = await fetch(`/api/webui/approvals/${encodeURIComponent(req.id)}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision, machineId: req.decidingMachineId }),
    });
    await readJson(res);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  await refreshApprovals();
  return null;
}

export async function removeApprovalRule(rule: ApprovalRuleInfo): Promise<string | null> {
  try {
    const machine = rule.decidingMachineId ? `?machineId=${encodeURIComponent(rule.decidingMachineId)}` : "";
    const res = await fetch(`/api/webui/approvals/rules/${encodeURIComponent(rule.id)}${machine}`, {
      method: "DELETE",
    });
    await readJson(res);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  await refreshApprovals();
  return null;
}
