import { useEffect, useMemo, useState } from "react";
import { BookOpen, Check, ChevronDown, ChevronRight, Copy, QrCode as QrIcon, RefreshCw, Save, ShieldCheck, Undo2, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import {
  createInvite,
  joinMachine,
  renameSelf,
  unpairMachine,
  useMachines,
} from "../../lib/machines";
import { encodeQr, qrPath, type QrMatrix } from "../../lib/qr";
import {
  fetchMachineLoads,
  fetchMachineNote,
  restoreMachineNote,
  saveMachineNote,
  type MachineNoteView,
  type NoteHistoryView,
} from "../../lib/machineLoad";
import { registerPoller } from "../../lib/scheduler";
import { timeAgo } from "../ui";
import { Button } from "../ui/button";
import { ErrorNote, SectionHeader, inputCls } from "../settings/shared";

/**
 * Settings › Machines — pair this webui with other webui proxies.
 * Targets: `settings.machines`.
 */

export function MachinesSection() {
  const { self, machines, paired } = useMachines();
  const [name, setName] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameSaved, setNameSaved] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState<string | null>(null);
  const [unpairBusy, setUnpairBusy] = useState<string | null>(null);
  const [unpairError, setUnpairError] = useState<string | null>(null);
  const [unpairNotice, setUnpairNotice] = useState<{ name: string; notified: boolean } | null>(null);

  const [invite, setInvite] = useState<{ invite: string; expiresAt: number } | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const [joinText, setJoinText] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joined, setJoined] = useState<{ id: string; name: string } | null>(null);
  const [loadLines, setLoadLines] = useState<Record<string, string>>({});
  const [expandedNote, setExpandedNote] = useState<string | null>(null);

  useEffect(() => {
    if (self?.name !== undefined) setName(self.name);
  }, [self?.name]);

  const remainingMs = invite ? Math.max(0, invite.expiresAt - now) : 0;
  const expired = !!invite && remainingMs <= 0;

  // Load lines refresh only while this section is open (no global state).
  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      const report = await fetchMachineLoads();
      if (cancelled || !report) return;
      const next: Record<string, string> = {};
      if (report.self) next[report.self.id] = report.self.line;
      for (const m of report.machines) next[m.id] = m.line;
      setLoadLines(next);
    }
    void refresh();
    const stop = registerPoller({
      name: "machines-load",
      minInterval: 10_000,
      intervals: { live: 10_000, idle: 10_000 },
      run: refresh,
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  // Countdown tick through the one scheduler (never a component setInterval).
  useEffect(() => {
    if (!invite) return;
    setNow(Date.now());
    const stop = registerPoller({
      name: "machines-invite-countdown",
      minInterval: 1000,
      intervals: { live: 1000, idle: 1000, hidden: 60_000 },
      run: () => setNow(Date.now()),
    });
    return stop;
  }, [invite]);

  const qr = useMemo<QrMatrix | null>(() => {
    if (!invite || expired) return null;
    try {
      return encodeQr(invite.invite, "M");
    } catch {
      return null;
    }
  }, [invite, expired]);

  const machineName = useMemo(() => {
    const map = new Map<string, string>();
    if (self) map.set(self.id, `${self.name} (this machine)`);
    for (const m of machines) map.set(m.id, m.name);
    return map;
  }, [self, machines]);

  async function saveName() {
    const trimmed = name.trim();
    if (!trimmed || !self || trimmed === self.name || nameBusy) return;
    setNameBusy(true);
    setNameError(null);
    setNameSaved(false);
    try {
      await renameSelf(trimmed);
      setNameSaved(true);
      setTimeout(() => setNameSaved(false), 1800);
    } catch (err) {
      setNameError(err instanceof Error ? err.message : String(err));
    } finally {
      setNameBusy(false);
    }
  }

  async function unpair(id: string, name: string) {
    setUnpairBusy(id);
    setUnpairError(null);
    setUnpairNotice(null);
    try {
      const result = await unpairMachine(id);
      setConfirmUnpair(null);
      setUnpairNotice({ name, notified: result.notified });
    } catch (err) {
      setUnpairError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnpairBusy(null);
    }
  }

  async function makeInvite() {
    setInviteBusy(true);
    setInviteError(null);
    setCopied(false);
    try {
      const next = await createInvite();
      setInvite(next);
      setNow(Date.now());
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : String(err));
    } finally {
      setInviteBusy(false);
    }
  }

  async function copyInvite() {
    if (!invite || expired) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(invite.invite);
      } else {
        const area = document.createElement("textarea");
        area.value = invite.invite;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        document.body.removeChild(area);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard unavailable — the text is selectable in the box */
    }
  }

  async function join() {
    const text = joinText.trim();
    if (!text || joinBusy) return;
    setJoinBusy(true);
    setJoinError(null);
    setJoined(null);
    try {
      const result = await joinMachine(text);
      setJoined(result);
      setJoinText("");
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : String(err));
    } finally {
      setJoinBusy(false);
    }
  }

  if (!self) {
    return (
      <div data-oc-machines-section className="space-y-4">
        <SectionHeader title="Machines" note="pair this webui with your other machines" />
        <p className="py-6 text-center text-xs text-[var(--text-weaker)]">Loading…</p>
      </div>
    );
  }

  return (
    <div data-oc-machines-section className="space-y-5">
      <SectionHeader title="Machines" note="pair this webui with your other machines" />

      <div className="flex items-start gap-2 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2 text-[11px] text-[var(--surface-warning-strong)]">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
        <span>
          Pairing is a trust decision between machines. A paired machine can control this webui: open and run
          sessions, use shells and terminals, and read or edit your files. Only pair machines you control.
        </span>
      </div>

      <section data-oc-machine-self className="space-y-2">
        <h4 className="text-[12px] font-medium text-[var(--text-strong)]">This machine</h4>
        <div className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              data-oc-machine-self-name
              className={`${inputCls} max-w-64`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveName();
              }}
              spellCheck={false}
              aria-label="This machine's name"
            />
            <Button
              data-oc-machine-self-save
              size="sm"
              disabled={nameBusy || !name.trim() || name.trim() === self.name}
              onClick={() => void saveName()}
            >
              {nameBusy ? <RefreshCw className="animate-spin" /> : nameSaved ? <Check /> : null}
              {nameSaved ? "Saved" : "Save name"}
            </Button>
          </div>
          {nameError && <div className="mt-2"><ErrorNote message={nameError} /></div>}
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-weaker)]">
            <span data-oc-machine-self-id>{self.id}</span>
            {self.version && <span>v{self.version}</span>}
            {self.platform && <span>{self.platform}</span>}
          </p>
          {self.home && (
            <p className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-weaker)]" title={self.home}>
              {self.home}
            </p>
          )}
          {loadLines[self.id] && (
            <p
              data-oc-machine-load={self.id}
              className="mt-1 font-mono text-[10px] leading-relaxed text-[var(--text-weaker)]"
            >
              {loadLines[self.id]}
            </p>
          )}
          <div className="mt-1.5">
            <Button
              data-oc-machine-note-toggle={self.id}
              variant="ghost"
              size="xs"
              aria-expanded={expandedNote === self.id}
              onClick={() => setExpandedNote(expandedNote === self.id ? null : self.id)}
            >
              {expandedNote === self.id ? <ChevronDown /> : <ChevronRight />}
              <BookOpen />
              Note
            </Button>
          </div>
          {expandedNote === self.id && <MachineNotePanel machineId={self.id} />}
        </div>
      </section>

      <section data-oc-machine-list className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Paired machines</h4>
          <span className="font-mono text-[10px] text-[var(--text-weaker)]">{machines.length}</span>
        </div>
        {unpairError && <ErrorNote message={unpairError} />}
        {unpairNotice && (
          <p
            data-oc-machine-unpair-notice={unpairNotice.notified ? "notified" : "pending"}
            role="status"
            className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-1.5 text-[11px] text-[var(--text-base)]"
          >
            {unpairNotice.notified
              ? `Unpaired from ${unpairNotice.name}; it has been told.`
              : `Unpaired from ${unpairNotice.name}. It has not confirmed yet; it will be told as soon as it is reachable.`}
          </p>
        )}
        {machines.length === 0 ? (
          <p
            data-oc-machines-empty
            className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-3 text-xs text-[var(--text-base)]"
          >
            No paired machines yet. Add one below to see and control its sessions here.
          </p>
        ) : (
          <div className="space-y-1.5">
            {machines.map((m) => {
              const viaName = m.via ? (machineName.get(m.via) ?? m.via.slice(0, 10)) : null;
              const confirming = confirmUnpair === m.id;
              return (
                <div
                  key={m.id}
                  data-oc-machine-row={m.id}
                  data-oc-machine-online={m.online ? "true" : "false"}
                  className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span
                      aria-hidden
                      className={`size-2 shrink-0 rounded-full ${
                        m.online ? "bg-[var(--surface-success-strong)]" : "bg-[var(--text-weaker)]"
                      }`}
                    />
                    <span className="min-w-0 truncate text-[13px] font-medium text-[var(--text-strong)]" data-oc-machine-name={m.name}>
                      {m.name}
                    </span>
                    <span
                      data-oc-machine-status={m.online ? "online" : "offline"}
                      className={`rounded-sm px-1 py-px font-mono text-[9px] uppercase tracking-wide ${
                        m.online
                          ? "bg-[var(--surface-success-weak)] text-[var(--surface-success-strong)]"
                          : "bg-[var(--surface-base)] text-[var(--text-weaker)]"
                      }`}
                    >
                      {m.online ? "online" : "offline"}
                    </span>
                    {viaName ? (
                      <span className="text-[11px] text-[var(--text-weak)]" data-oc-machine-via>
                        via {viaName}
                      </span>
                    ) : (
                      <span className="text-[11px] text-[var(--text-weaker)]" data-oc-machine-via>
                        direct
                      </span>
                    )}
                    <span
                      data-oc-machine-encrypted={m.encrypted ? "true" : "false"}
                      className={`text-[11px] ${
                        m.encrypted ? "text-[var(--text-weak)]" : "text-[var(--surface-warning-strong)]"
                      }`}
                    >
                      {m.encrypted ? "encrypted" : "not encrypted"}
                    </span>
                    <span className="ml-auto whitespace-nowrap text-[10px] text-[var(--text-weaker)]" data-oc-machine-lastseen>
                      {m.lastSeen ? `last seen ${timeAgo(m.lastSeen)}` : "never seen"}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] text-[var(--text-weaker)]">
                    <span>{m.id}</span>
                    {m.version && <span>v{m.version}</span>}
                    {m.platform && <span>{m.platform}</span>}
                    {m.home && (
                      <span className="min-w-0 truncate" title={m.home}>
                        {m.home}
                      </span>
                    )}
                  </div>
                  {loadLines[m.id] && (
                    <p
                      data-oc-machine-load={m.id}
                      className="mt-1 font-mono text-[10px] leading-relaxed text-[var(--text-weaker)]"
                    >
                      {loadLines[m.id]}
                    </p>
                  )}
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <Button
                      data-oc-machine-note-toggle={m.id}
                      variant="ghost"
                      size="xs"
                      aria-expanded={expandedNote === m.id}
                      onClick={() => setExpandedNote(expandedNote === m.id ? null : m.id)}
                    >
                      {expandedNote === m.id ? <ChevronDown /> : <ChevronRight />}
                      <BookOpen />
                      Note
                    </Button>
                    {m.via ? (
                      <span className="text-[10px] text-[var(--text-weaker)]">
                        Relayed machine — unpair it at the machine it is directly paired with.
                      </span>
                    ) : confirming ? (
                      <>
                        <span className="text-[11px] text-[var(--text-weak)]">
                          Unpair {m.name}? It loses access here and you lose access to it.
                        </span>
                        <Button
                          data-oc-machine-unpair-confirm={m.id}
                          variant="destructive"
                          size="xs"
                          disabled={unpairBusy === m.id}
                          onClick={() => void unpair(m.id, m.name)}
                        >
                          {unpairBusy === m.id ? "Unpairing…" : "Unpair"}
                        </Button>
                        <Button
                          data-oc-machine-unpair-cancel={m.id}
                          variant="ghost"
                          size="xs"
                          disabled={unpairBusy === m.id}
                          onClick={() => setConfirmUnpair(null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        data-oc-machine-unpair={m.id}
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setUnpairError(null);
                          setConfirmUnpair(m.id);
                        }}
                      >
                        <X /> Unpair…
                      </Button>
                    )}
                  </div>
                  {expandedNote === m.id && <MachineNotePanel machineId={m.id} />}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section data-oc-machine-add className="space-y-3">
        <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Add a machine</h4>

        <div className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[12px] font-medium text-[var(--text-strong)]">Create an invite</p>
              <p className="text-[11px] text-[var(--text-weaker)]">
                On the other machine, open Settings › Machines and paste this invite. Single use, valid for 10 minutes.
              </p>
            </div>
            <Button data-oc-create-invite size="sm" disabled={inviteBusy} onClick={() => void makeInvite()}>
              {inviteBusy ? <RefreshCw className="animate-spin" /> : <QrIcon />}
              {invite ? "New invite" : "Create invite"}
            </Button>
          </div>
          {inviteError && <div className="mt-2"><ErrorNote message={inviteError} /></div>}
          {invite && (
            <div className="mt-3 space-y-2" data-oc-invite>
              <div className="flex flex-wrap items-start gap-3">
                <div className="shrink-0 rounded-lg bg-white p-2" data-oc-invite-qr>
                  {qr ? (
                    <QrSvg matrix={qr} />
                  ) : (
                    <div className="flex size-36 flex-col items-center justify-center gap-1 p-2 text-center text-[10px] text-black/70">
                      {expired ? "Invite expired" : "Invite is too long for a QR — copy the text instead."}
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-oc-invite-expiry
                      className={`font-mono text-[11px] ${
                        expired ? "text-[var(--surface-critical-strong)]" : "text-[var(--text-weak)]"
                      }`}
                    >
                      {expired ? "expired" : `expires in ${formatCountdown(remainingMs)}`}
                    </span>
                    <Button data-oc-copy-invite size="xs" variant="outline" disabled={expired} onClick={() => void copyInvite()}>
                      {copied ? <Check /> : <Copy />}
                      {copied ? "Copied" : "Copy invite"}
                    </Button>
                  </div>
                  <textarea
                    data-oc-invite-text
                    readOnly
                    value={invite.invite}
                    rows={4}
                    className="w-full resize-none rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-2 font-mono text-[10px] leading-relaxed break-all text-[var(--text-base)] outline-none"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <p className="text-[10px] text-[var(--text-weaker)]">
                    {paired ? "A new pairing adds to your paired machines." : "The invite text is also the QR content."}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-2.5">
          <p className="text-[12px] font-medium text-[var(--text-strong)]">Join with an invite</p>
          <p className="text-[11px] text-[var(--text-weaker)]">
            Paste an invite created on the other machine.
          </p>
          <div className="mt-2 flex flex-col gap-1.5 sm:flex-row">
            <input
              data-oc-invite-input
              className={`${inputCls} min-w-0 flex-1 font-mono text-[11px]`}
              value={joinText}
              onChange={(e) => setJoinText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void join();
              }}
              placeholder="ocm1.…"
              spellCheck={false}
              autoComplete="off"
            />
            <Button
              data-oc-join-machine
              size="sm"
              disabled={joinBusy || !joinText.trim()}
              onClick={() => void join()}
            >
              {joinBusy ? <RefreshCw className="animate-spin" /> : null}
              {joinBusy ? "Pairing…" : "Join"}
            </Button>
          </div>
          {joinError && <div className="mt-2" data-oc-join-error><ErrorNote message={joinError} /></div>}
          {joined && (
            <p data-oc-join-success className="mt-2 text-[11px] text-[var(--surface-success-strong)]">
              Paired with {joined.name}.
            </p>
          )}
        </div>
      </section>
    </div>
  );
}


const NOTE_HEADINGS = ["What it is", "Available here", "Good for", "Do not", "Notes"] as const;

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Math.max(0, bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function draftFromView(view: MachineNoteView): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of NOTE_HEADINGS) out[h] = view.sections?.[h] ?? "";
  return out;
}

function mergeAgentsMdBlock(block: string, draft: Record<string, string>): Record<string, string> {
  const out = { ...draft };
  let current: string | null = null;
  const raw: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) {
      const title = m[1]!.trim().toLowerCase();
      const match = NOTE_HEADINGS.find((h) => h.toLowerCase() === title);
      if (match) {
        current = match;
        raw[current] = raw[current] ?? "";
        continue;
      }
    }
    const target = current ?? "Notes";
    raw[target] = (raw[target] ? raw[target] + "\n" : "") + line;
  }
  for (const [key, val] of Object.entries(raw)) {
    const text = val.trim();
    if (!text) continue;
    out[key] = [out[key]?.trim(), text].filter(Boolean).join("\n\n");
  }
  return out;
}

function MachineNotePanel({ machineId }: { machineId: string }) {
  const [view, setView] = useState<MachineNoteView | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [guidanceDraft, setGuidanceDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ message: string; currentMarkdown?: string } | null>(null);
  const [history, setHistory] = useState<NoteHistoryView[]>([]);

  function applyView(next: MachineNoteView, keepDraft = false) {
    setView(next);
    setHistory(next.history ?? []);
    if (!keepDraft) {
      setDraft(draftFromView(next));
      setGuidanceDraft((next.guidanceFiles ?? []).join("\n"));
    }
  }

  async function load(initial = false) {
    if (initial) setLoading(true);
    else setRefreshing(true);
    setError(null);
    try {
      const next = await fetchMachineNote(machineId);
      applyView(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- machineId is the panel identity
  }, [machineId]);

  async function save() {
    if (!view || saving) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    setConflict(null);
    try {
      const files = guidanceDraft
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const res = await saveMachineNote(machineId, {
        sections: draft,
        guidanceFiles: files,
        baseVersion: view.version,
      });
      if (res.status === 200) {
        const nextView = res.body.view as MachineNoteView | undefined;
        if (nextView) applyView(nextView);
        else await load();
        setSavedMsg("Saved");
      } else {
        const msg = typeof res.body.error === "string" ? res.body.error : `HTTP ${res.status}`;
        if (res.status === 409) {
          const currentMarkdown =
            typeof res.body.currentMarkdown === "string" ? res.body.currentMarkdown : undefined;
          const current = res.body.current as Partial<MachineNoteView> | undefined;
          if (current && view) {
            const merged: MachineNoteView = {
              ...view,
              version: typeof current.version === "number" ? current.version : view.version,
              sections: current.sections ?? view.sections,
              guidanceFiles: current.guidanceFiles ?? view.guidanceFiles,
              markdown: typeof currentMarkdown === "string" ? currentMarkdown : view.markdown,
              updatedAt: current.updatedAt ?? view.updatedAt,
              updatedBy: current.updatedBy ?? view.updatedBy,
              history: current.history ?? view.history,
              exists: current.exists ?? view.exists,
              restoredFrom: current.restoredFrom ?? view.restoredFrom,
            };
            setView(merged);
            setHistory(merged.history ?? []);
          }
          setConflict({ message: msg, currentMarkdown });
        } else {
          setError(msg);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function restore(version: number) {
    if (!view || saving) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    setConflict(null);
    try {
      const res = await restoreMachineNote(machineId, version, view.version);
      if (res.status === 200) {
        const nextView = res.body.view as MachineNoteView | undefined;
        if (nextView) applyView(nextView);
        else await load();
        setSavedMsg(`Restored version ${version}`);
      } else {
        const msg = typeof res.body.error === "string" ? res.body.error : `HTTP ${res.status}`;
        if (res.status === 409) {
          setConflict({
            message: msg,
            currentMarkdown:
              typeof res.body.currentMarkdown === "string" ? res.body.currentMarkdown : undefined,
          });
          void load();
        } else {
          setError(msg);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function takeOverAgentsMd() {
    if (!view?.agentsMdBlock) return;
    setDraft((prev) => mergeAgentsMdBlock(view.agentsMdBlock ?? "", prev));
    setSavedMsg("AGENTS.md text placed in the editor; save to keep one copy. The original file was read only.");
  }

  if (loading && !view) {
    return (
      <div data-oc-machine-note={machineId} className="mt-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-2.5 text-[11px] text-[var(--text-weaker)]">
        Loading note…
      </div>
    );
  }
  if (!view) {
    return (
      <div data-oc-machine-note={machineId} className="mt-2">
        {error ? <ErrorNote message={error} /> : <p className="text-[11px] text-[var(--text-weaker)]">No note data.</p>}
      </div>
    );
  }

  const presentGuidance = view.guidance.filter((g) => g.exists);
  const facts = view.facts;

  return (
    <div
      data-oc-machine-note={machineId}
      className="mt-2 min-w-0 space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-inset-base)] p-2.5 text-[11px]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] font-medium text-[var(--text-strong)]">Note</span>
        <span data-oc-machine-note-version={view.version} className="font-mono text-[10px] text-[var(--text-weaker)]">
          v{view.version} · {view.updatedBy ? `changed by ${view.updatedBy}` : "no changes yet"}
          {view.restoredFrom !== undefined ? ` · restored from v${view.restoredFrom}` : ""}
          {view.updatedAt ? ` · ${timeAgo(view.updatedAt)}` : ""}
        </span>
        <Button
          data-oc-machine-note-refresh={machineId}
          variant="ghost"
          size="xs"
          className="ml-auto"
          disabled={refreshing}
          onClick={() => void load()}
        >
          <RefreshCw className={refreshing ? "animate-spin" : ""} />
          Reload
        </Button>
      </div>

      {view.stale && (
        <p
          data-oc-machine-note-stale={machineId}
          className="rounded border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2 py-1 text-[10px] text-[var(--surface-warning-strong)]"
        >
          {view.ageMs === null
            ? "No saved copy yet — this machine is offline or did not answer."
            : `Saved copy from ${Math.max(0, Math.round(view.ageMs / 1000))} s ago${view.online ? " (owner not refreshed)" : " (machine offline)"}.`}
        </p>
      )}

      <div data-oc-machine-note-facts className="rounded border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1.5 text-[10px] text-[var(--text-weak)]">
        <span className="font-medium text-[var(--text-strong)]">Facts</span>{" "}
        <span className="text-[var(--text-weaker)]">
          (gathered, refreshed at most every {view.factsRefreshMinutes} min; never part of the note text)
        </span>
        <div className="mt-0.5 break-words">
          {facts ? (
            <>
              <span>{facts.os || facts.platform}</span>
              {facts.cores !== null && <span> · {facts.cores} cores</span>}
              {facts.memTotalBytes !== null && (
                <span> · {formatBytes(facts.memFreeBytes)} of {formatBytes(facts.memTotalBytes)} memory free</span>
              )}
              {facts.diskFreeBytes !== null && (
                <span> · {formatBytes(facts.diskFreeBytes)} of {formatBytes(facts.diskTotalBytes)} disk free</span>
              )}
              <div className="mt-0.5">Tools: {facts.tools.length > 0 ? facts.tools.join(", ") : "none found in PATH"}</div>
              <div className="text-[var(--text-weaker)]">
                gathered {new Date(facts.at).toISOString()}{view.factsStale ? " (stale)" : ""}
              </div>
            </>
          ) : (
            <span>Not available yet.</span>
          )}
        </div>
      </div>

      {!view.guidanceFresh && (
        <p
          data-oc-machine-note-guidance-stale
          className="rounded border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1 text-[10px] text-[var(--text-weak)]"
        >
          {view.guidanceAgeMs !== null && view.guidanceAgeMs !== undefined
            ? `Saved copy from ${Math.max(0, Math.round(view.guidanceAgeMs / 1000))} s ago; guidance files are read fresh from the owner when it answers.`
            : view.guidanceError ?? "Guidance files are read fresh from the owner when it answers."}
        </p>
      )}
      {presentGuidance.length > 0 ? (
        <div data-oc-machine-note-guidance-list className="space-y-1">
          <div className="font-medium text-[var(--text-strong)]">
            Guidance files — read this first on this machine
            {!view.guidanceFresh && (
              <span className="ml-1 font-normal text-[var(--text-weaker)]">(saved copy)</span>
            )}
          </div>
          {presentGuidance.map((g) => (
            <details
              key={g.path}
              data-oc-machine-note-guidance={g.path}
              className="rounded border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1"
            >
              <summary className="cursor-pointer font-mono text-[10px] text-[var(--text-weak)]">
                {g.path} — read this first on this machine
              </summary>
              <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-[var(--text-base)]">
                {g.content ?? ""}
              </pre>
            </details>
          ))}
        </div>
      ) : (
        <p data-oc-machine-note-guidance-none className="text-[10px] text-[var(--text-weaker)]">
          {view.guidanceFresh ? "No guidance files present on this machine." : "No saved guidance copy yet."}
        </p>
      )}

      {view.owner && view.agentsMdBlock && !view.exists && (
        <div
          data-oc-machine-note-offer-agents-md
          className="flex flex-wrap items-center gap-2 rounded border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1.5"
        >
          <span className="min-w-0 flex-1 text-[10px] text-[var(--text-weak)]">
            No note yet. Take over the MACHINES_START..MACHINES_END text from ~/.config/opencode/AGENTS.md
            (read only; the original is not changed).
          </span>
          <Button data-oc-machine-note-take-agents-md size="xs" variant="outline" onClick={takeOverAgentsMd}>
            Take over text
          </Button>
        </div>
      )}

      {conflict && (
        <div
          data-oc-machine-note-conflict
          role="alert"
          className="space-y-1 rounded border border-[var(--surface-critical-base)] bg-[var(--surface-critical-weak)] px-2 py-1.5 text-[10px] text-[var(--surface-critical-strong)]"
        >
          <div>{conflict.message}</div>
          {conflict.currentMarkdown && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--surface-raised-base)] p-1.5 font-mono text-[10px] text-[var(--text-base)]">
              {conflict.currentMarkdown}
            </pre>
          )}
          <div>Merge your text with the current version above, then Save again.</div>
        </div>
      )}

      <div className="space-y-2">
        {NOTE_HEADINGS.map((heading) => (
          <label key={heading} className="block space-y-0.5">
            <span className="font-mono text-[10px] text-[var(--text-weak)]">{heading}</span>
            <textarea
              data-oc-machine-note-section={heading}
              value={draft[heading] ?? ""}
              onChange={(e) => setDraft((prev) => ({ ...prev, [heading]: e.target.value }))}
              rows={2}
              className="w-full resize-y rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1 font-mono text-[11px] text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]"
            />
          </label>
        ))}
        <label className="block space-y-0.5">
          <span className="font-mono text-[10px] text-[var(--text-weak)]">guidance files (one path per line)</span>
          <textarea
            data-oc-machine-note-guidance-files
            value={guidanceDraft}
            onChange={(e) => setGuidanceDraft(e.target.value)}
            rows={2}
            spellCheck={false}
            placeholder="~/.config/opencode/AGENTS.md"
            className="w-full resize-y rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1 font-mono text-[11px] text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button data-oc-machine-note-save={machineId} size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? <RefreshCw className="animate-spin" /> : <Save />}
          {saving ? "Saving…" : "Save note"}
        </Button>
        {savedMsg && (
          <span data-oc-machine-note-saved role="status" className="text-[10px] text-[var(--surface-success-strong)]">
            {savedMsg}
          </span>
        )}
        {error && <span className="min-w-0 text-[10px] text-[var(--surface-critical-strong)]">{error}</span>}
        <span className="ml-auto font-mono text-[10px] text-[var(--text-weaker)]">max 8 KB</span>
      </div>

      <div data-oc-machine-note-history className="space-y-1">
        <div className="font-medium text-[var(--text-strong)]">History (last 10 versions)</div>
        {history.length === 0 ? (
          <p data-oc-machine-note-history-empty className="text-[10px] text-[var(--text-weaker)]">
            No earlier versions yet.
          </p>
        ) : (
          history.map((entry) => (
            <div
              key={entry.version}
              data-oc-machine-note-history-row={entry.version}
              className="rounded border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[10px] text-[var(--text-weak)]">
                  v{entry.version} · {entry.changedBy} · {timeAgo(entry.changedAt)}
                  {entry.restoredFrom !== undefined ? ` · restored from v${entry.restoredFrom}` : ""}
                </span>
                <Button
                  data-oc-machine-note-restore={entry.version}
                  variant="ghost"
                  size="xs"
                  className="ml-auto"
                  disabled={saving}
                  onClick={() => void restore(entry.version)}
                >
                  <Undo2 />
                  Restore
                </Button>
              </div>
              <details className="mt-0.5">
                <summary className="cursor-pointer text-[10px] text-[var(--text-weaker)]">show text</summary>
                <pre className="mt-0.5 max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-[var(--text-weak)]">
                  {NOTE_HEADINGS.map((h) => `## ${h}\n${entry.sections?.[h] ?? ""}`).join("\n\n")}
                </pre>
              </details>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function QrSvg({ matrix }: { matrix: QrMatrix }) {
  const quiet = 4;
  const side = matrix.size + quiet * 2;
  return (
    <svg
      role="img"
      aria-label="Machine invite QR code"
      viewBox={`0 0 ${side} ${side}`}
      className="size-36 fill-black"
      shapeRendering="crispEdges"
    >
      <rect x="0" y="0" width={side} height={side} className="fill-white" />
      <g transform={`translate(${quiet} ${quiet})`}>
        <path d={qrPath(matrix)} />
      </g>
    </svg>
  );
}

autoRegister({
  "settings.machines": () => <MachinesSection />,
});
