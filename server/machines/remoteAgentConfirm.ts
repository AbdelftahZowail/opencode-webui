/**
 * Proxy-held confirmations for remote-agent config tools
 * (machine_invite / join / rename / unpair). The agent's bridge token can only
 * ask and read the outcome; only a logged-in browser can approve or deny.
 * Auto-accept and autopilot never see these (not engine permissions).
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./moveState";

export const CONFIRM_TTL_MS = 10 * 60 * 1000;
export const CONFIG_ACTIONS = ["machine_invite", "machine_join", "machine_rename", "machine_unpair"] as const;
export type ConfigAction = (typeof CONFIG_ACTIONS)[number];

export interface ConfirmationRecord {
  id: string;
  action: ConfigAction;
  params: Record<string, string>;
  summary: string;
  machineId: string;
  machineName: string;
  sessionID: string;
  chatTitle: string;
  status: "pending" | "approved" | "denied" | "expired";
  executing?: boolean;
  ok?: boolean;
  output?: string;
  error?: string;
  data?: unknown;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
}

export interface ConfirmationPublic {
  id: string;
  action: ConfigAction;
  summary: string;
  machineId: string;
  machineName: string;
  sessionID: string;
  chatTitle: string;
  status: "pending";
  createdAt: number;
  expiresAt: number;
}

export type ConfirmOutcome = { ok: true; output: string; data?: unknown } | { ok: false; error: string };

export interface Confirmations {
  ask: (input: Omit<ConfirmationRecord, "id" | "status" | "createdAt" | "expiresAt">) => ConfirmationRecord;
  get: (id: string) => ConfirmationRecord | null;
  listPending: () => ConfirmationPublic[];
  decide: (
    id: string,
    decision: "approve" | "deny",
    execute: (rec: ConfirmationRecord) => Promise<ConfirmOutcome>,
  ) => Promise<{ ok: true; record: ConfirmationRecord } | { ok: false; status: number; error: string }>;
  prune: () => void;
}

function confirmPathFor(stateFile: string): string {
  const base = stateFile.split("/").pop() || "machines.json";
  return join(dirname(stateFile), base.replace(/^machines/, "remote-agent-confirmations"));
}

function loadRecords(path: string): Record<string, ConfirmationRecord> {
  let parsed: unknown = null;
  try {
    if (existsSync(path)) parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    /* corrupt — start fresh */
  }
  const root = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  const recs = root.records && typeof root.records === "object" && !Array.isArray(root.records)
    ? (root.records as Record<string, unknown>)
    : {};
  const out: Record<string, ConfirmationRecord> = {};
  for (const raw of Object.values(recs)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || !(CONFIG_ACTIONS as readonly string[]).includes(String(r.action))) continue;
    const status = r.status === "approved" || r.status === "denied" || r.status === "expired" ? r.status : "pending";
    out[r.id] = {
      id: r.id,
      action: r.action as ConfigAction,
      params: r.params && typeof r.params === "object" && !Array.isArray(r.params)
        ? Object.fromEntries(Object.entries(r.params as Record<string, unknown>).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v)]))
        : {},
      summary: typeof r.summary === "string" ? r.summary : "",
      machineId: typeof r.machineId === "string" ? r.machineId : "",
      machineName: typeof r.machineName === "string" ? r.machineName : "",
      sessionID: typeof r.sessionID === "string" ? r.sessionID : "",
      chatTitle: typeof r.chatTitle === "string" ? r.chatTitle : "",
      status,
      ...(r.executing === true ? { executing: true } : {}),
      ...(typeof r.ok === "boolean" ? { ok: r.ok } : {}),
      ...(typeof r.output === "string" ? { output: r.output } : {}),
      ...(typeof r.error === "string" ? { error: r.error } : {}),
      ...(r.data !== undefined ? { data: r.data } : {}),
      createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
      expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : Date.now() + CONFIRM_TTL_MS,
      ...(typeof r.decidedAt === "number" ? { decidedAt: r.decidedAt } : {}),
    };
  }
  return out;
}

export function createConfirmations(stateFile: string, emit?: (event: { type: string; data?: unknown }) => void): Confirmations {
  const path = confirmPathFor(stateFile);
  const records = loadRecords(path);
  const MAX_KEPT = 300;

  function save(): void {
    writeJsonAtomic(path, { version: 1, records });
  }

  function expireDue(): boolean {
    const now = Date.now();
    let changed = false;
    for (const rec of Object.values(records)) {
      if (rec.status === "pending" && rec.expiresAt <= now) {
        rec.status = "expired";
        rec.decidedAt = now;
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function prune(): void {
    expireDue();
    const all = Object.values(records);
    if (all.length <= MAX_KEPT) return;
    const removable = all
      .filter((r) => r.status !== "pending" && !r.executing)
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const r of removable.slice(0, all.length - MAX_KEPT)) delete records[r.id];
    save();
  }

  function publicOf(rec: ConfirmationRecord): ConfirmationPublic {
    return {
      id: rec.id,
      action: rec.action,
      summary: rec.summary,
      machineId: rec.machineId,
      machineName: rec.machineName,
      sessionID: rec.sessionID,
      chatTitle: rec.chatTitle,
      status: "pending",
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
    };
  }

  function ask(input: Omit<ConfirmationRecord, "id" | "status" | "createdAt" | "expiresAt">): ConfirmationRecord {
    expireDue();
    const now = Date.now();
    const rec: ConfirmationRecord = {
      ...input,
      id: "rcf_" + randomBytes(12).toString("base64url"),
      status: "pending",
      createdAt: now,
      expiresAt: now + CONFIRM_TTL_MS,
    };
    records[rec.id] = rec;
    prune();
    save();
    emit?.({ type: "remote.confirmation", data: { id: rec.id, status: "pending" } });
    return rec;
  }

  function get(id: string): ConfirmationRecord | null {
    if (!id || !records[id]) return null;
    expireDue();
    return records[id] ?? null;
  }

  function listPending(): ConfirmationPublic[] {
    expireDue();
    return Object.values(records)
      .filter((r) => r.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(publicOf);
  }

  async function decide(
    id: string,
    decision: "approve" | "deny",
    execute: (rec: ConfirmationRecord) => Promise<ConfirmOutcome>,
  ): Promise<{ ok: true; record: ConfirmationRecord } | { ok: false; status: number; error: string }> {
    const rec = get(id);
    if (!rec) return { ok: false, status: 404, error: "unknown confirmation" };
    if (rec.status === "expired") return { ok: false, status: 410, error: "confirmation expired after 10 minutes" };
    if (rec.status !== "pending") return { ok: true, record: rec };
    const now = Date.now();
    if (decision === "deny") {
      rec.status = "denied";
      rec.decidedAt = now;
      save();
      emit?.({ type: "remote.confirmation", data: { id: rec.id, status: "denied" } });
      return { ok: true, record: rec };
    }
    rec.status = "approved";
    rec.executing = true;
    rec.decidedAt = now;
    save();
    let outcome: ConfirmOutcome;
    try {
      outcome = await execute(rec);
    } catch (err) {
      outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    delete rec.executing;
    rec.ok = outcome.ok;
    if (outcome.ok) {
      rec.output = outcome.output;
      if (outcome.data !== undefined) rec.data = outcome.data;
    } else {
      rec.error = outcome.error;
    }
    save();
    emit?.({ type: "remote.confirmation", data: { id: rec.id, status: rec.status, ok: rec.ok } });
    return { ok: true, record: rec };
  }

  prune();
  return { ask, get, listPending, decide, prune };
}
