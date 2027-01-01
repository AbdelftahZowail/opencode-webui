import { useEffect, useMemo, useState } from "react";
import { Check, Copy, QrCode as QrIcon, RefreshCw, ShieldCheck, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import {
  createInvite,
  joinMachine,
  renameSelf,
  unpairMachine,
  useMachines,
} from "../../lib/machines";
import { encodeQr, qrPath, type QrMatrix } from "../../lib/qr";
import { fetchMachineLoads } from "../../lib/machineLoad";
import { registerPoller } from "../../lib/scheduler";
import { timeAgo } from "../ui";
import { Button } from "../ui/button";
import { ErrorNote, SectionHeader, inputCls } from "../settings/shared";
import { SharedSettingsSection } from "../settings/SharedSettingsSection";
import { SharedAccountsSection } from "../settings/SharedAccountsSection";
import { useSharedSettings } from "../../lib/sharedSettings";
import { useAccounts } from "../../lib/accounts";

/**
 * Settings › Machines — pair this webui with other webui proxies.
 * Targets: `settings.machines`.
 */

export function MachinesSection() {
  const { self, machines, paired } = useMachines();
  const sharedSnap = useSharedSettings();
  const accountsSnap = useAccounts();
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

  const sharedItemCount = Object.keys(sharedSnap.items).filter(
    (id) => !id.startsWith("account.") && !id.startsWith("accountactive."),
  ).length;
  const pendingReviews = sharedSnap.peers.filter((p) => !p.reviewed && p.pendingReview).length;
  const sharedSummary =
    sharedSnap.peers.length === 0
      ? "pair a machine to share settings"
      : pendingReviews > 0
        ? `needs review with ${pendingReviews} machine${pendingReviews === 1 ? "" : "s"}`
        : `${sharedItemCount} shared item${sharedItemCount === 1 ? "" : "s"} · ${sharedSnap.peers.length} machine${sharedSnap.peers.length === 1 ? "" : "s"}`;
  const missingSwitches = Object.values(accountsSnap.switches).filter((sw) => sw.missing && !sw.deleted).length;
  const accountsSummary =
    accountsSnap.accounts.length === 0
      ? "no key accounts on this machine"
      : `${accountsSnap.accounts.length} key account${accountsSnap.accounts.length === 1 ? "" : "s"}${
          missingSwitches > 0 ? ` · ${missingSwitches} switch not here` : ""
        }`;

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
            {self.version && <span>v{self.version}</span>}
            {self.platform && <span>{self.platform}</span>}
          </p>
          {loadLines[self.id] && (
            <p
              data-oc-machine-load={self.id}
              className="mt-1 font-mono text-[10px] leading-relaxed text-[var(--text-weaker)]"
            >
              {loadLines[self.id]}
            </p>
          )}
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
              const viaName = m.via ? (machineName.get(m.via) ?? "another machine") : null;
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
                    {m.version && <span>v{m.version}</span>}
                    {m.platform && <span>{m.platform}</span>}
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
                </div>
              );
            })}
          </div>
        )}
      </section>

      <details data-oc-machine-fold="shared-settings" className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
        <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[12px] font-medium text-[var(--text-strong)]">
          <span>Shared settings</span>
          <span data-oc-shared-summary className="text-[10px] font-normal text-[var(--text-weaker)]">
            {sharedSummary}
          </span>
        </summary>
        <div className="mt-2">
          <SharedSettingsSection embedded />
        </div>
      </details>

      <details data-oc-machine-fold="accounts" className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
        <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[12px] font-medium text-[var(--text-strong)]">
          <span>Accounts</span>
          <span data-oc-accounts-summary className="text-[10px] font-normal text-[var(--text-weaker)]">
            {accountsSummary}
          </span>
        </summary>
        <div className="mt-2">
          <SharedAccountsSection embedded />
        </div>
      </details>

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
