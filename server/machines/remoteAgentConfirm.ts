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
export const MAX_OPEN_PER_CHAT = 10;
export const MAX_OPEN_TOTAL = 30;
export const UNCLEAR_ERROR = "unclear, please check whether the action was carried out";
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
  status: "pending" | "approved" | "denied" | "expired" | "unclear";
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

export class ConfirmationLimitError extends Error {
  readonly status = 429;
  readonly code = "confirmation_limit";
}

export interface Confirmations {
  ask: (input: Omit<ConfirmationRecord, "id" | "status" | "createdAt" | "expiresAt">) => ConfirmationRecord;
  get: (id: string) => ConfirmationRecord | null;
  listPending: () => ConfirmationPublic[];
  listUnclear: () => ConfirmationRecord[];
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

function loadRecords(path: string): { records: Record<string, ConfirmationRecord>; changed: boolean } {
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
  const rs = (v: unknown) => (typeof v === "string" ? v : "");
  let changed = false;
  for (const raw of Object.values(recs)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== "string" || !(CONFIG_ACTIONS as readonly string[]).includes(String(r.action))) continue;
    let status: ConfirmationRecord["status"] =
      r.status === "approved" || r.status === "denied" || r.status === "expired" || r.status === "unclear" ? r.status : "pending";
    if (status === "approved" && r.executing === true) { status = "unclear"; changed = true; }
    const error = status === "unclear" ? UNCLEAR_ERROR : rs(r.error);
    out[r.id] = {
      id: r.id,
      action: r.action as ConfigAction,
      params: r.params && typeof r.params === "object" && !Array.isArray(r.params)
        ? Object.fromEntries(Object.entries(r.params as Record<string, unknown>).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v)]))
        : {},
      summary: rs(r.summary), machineId: rs(r.machineId), machineName: rs(r.machineName),
      sessionID: rs(r.sessionID), chatTitle: rs(r.chatTitle),
      status,
      ...(status !== "unclear" && r.executing === true ? { executing: true } : {}),
      ...(typeof r.ok === "boolean" ? { ok: r.ok } : {}),
      ...(typeof r.output === "string" ? { output: r.output } : {}),
      ...(error ? { error } : {}),
      ...(r.data !== undefined ? { data: r.data } : {}),
      createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
      expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : Date.now() + CONFIRM_TTL_MS,
      ...(typeof r.decidedAt === "number" ? { decidedAt: r.decidedAt } : {}),
    };
  }
  return { records: out, changed };
}

export function createConfirmations(stateFile: string, emit?: (event: { type: string; data?: unknown }) => void): Confirmations {
  const path = confirmPathFor(stateFile);
  const loaded = loadRecords(path);
  const records = loaded.records;
  const MAX_KEPT = 300;

  function save(): void {
    writeJsonAtomic(path, { version: 1, records });
  }

  if (loaded.changed) save();

  function isOpen(rec: ConfirmationRecord): boolean {
    return rec.status === "pending" || (rec.status === "approved" && rec.executing === true);
  }

  function sameRequest(rec: ConfirmationRecord, input: Omit<ConfirmationRecord, "id" | "status" | "createdAt" | "expiresAt">): boolean {
    const keys = Object.keys(input.params);
    return rec.sessionID === input.sessionID && rec.action === input.action &&
      keys.length === Object.keys(rec.params).length && keys.every((k) => rec.params[k] === input.params[k]);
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
    const removable = all.filter((r) => r.status !== "pending" && !r.executing).sort((a, b) => a.createdAt - b.createdAt);
    for (const r of removable.slice(0, all.length - MAX_KEPT)) delete records[r.id];
    save();
  }

  function publicOf(rec: ConfirmationRecord): ConfirmationPublic {
    const { id, action, summary, machineId, machineName, sessionID, chatTitle, createdAt, expiresAt } = rec;
    return { id, action, summary, machineId, machineName, sessionID, chatTitle, status: "pending", createdAt, expiresAt };
  }

  function ask(input: Omit<ConfirmationRecord, "id" | "status" | "createdAt" | "expiresAt">): ConfirmationRecord {
    expireDue();
    const existing = Object.values(records).find((r) => r.status === "pending" && sameRequest(r, input));
    if (existing) return existing;
    const open = Object.values(records).filter(isOpen);
    if (open.filter((r) => r.sessionID === input.sessionID).length >= MAX_OPEN_PER_CHAT) {
      throw new ConfirmationLimitError("too many open confirmations for this chat (max " + MAX_OPEN_PER_CHAT + "); resolve or deny existing requests first");
    }
    if (open.length >= MAX_OPEN_TOTAL) {
      throw new ConfirmationLimitError("too many open confirmations (max " + MAX_OPEN_TOTAL + " in total); resolve or deny existing requests first");
    }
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
    return Object.values(records).filter((r) => r.status === "pending").sort((a, b) => a.createdAt - b.createdAt).map(publicOf);
  }

  function listUnclear(): ConfirmationRecord[] {
    return Object.values(records).filter((r) => r.status === "unclear");
  }

  async function decide(
    id: string,
    decision: "approve" | "deny",
    execute: (rec: ConfirmationRecord) => Promise<ConfirmOutcome>,
  ): Promise<{ ok: true; record: ConfirmationRecord } | { ok: false; status: number; error: string }> {
    const rec = get(id);
    if (!rec) return { ok: false, status: 404, error: "unknown confirmation" };
    if (rec.status === "unclear") return { ok: false, status: 409, error: UNCLEAR_ERROR };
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
  return { ask, get, listPending, listUnclear, decide, prune };
}
