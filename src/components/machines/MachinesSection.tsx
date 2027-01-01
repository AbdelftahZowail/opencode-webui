import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Pencil, QrCode as QrIcon, RefreshCw, Save, ShieldCheck, Undo2, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import {
  createInvite,
  joinMachine,
  previewNetworkMode,
  renameSelf,
  setNetworkMode,
  startMachineTunnel,
  stopMachineTunnel,
  unpairMachine,
  useMachines,
  type MachineNetworkMode,
  type NetworkCutPeer,
} from "../../lib/machines";
import { encodeQr, qrPath, type QrMatrix } from "../../lib/qr";
import {
  fetchMachineLoads,
  fetchMachineNote,
  restoreMachineNote,
  saveMachineNote,
  type MachineNoteView,
} from "../../lib/machineLoad";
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

const NETWORK_MODES: Array<{ value: MachineNetworkMode; label: string; hint: string }> = [
  { value: "all", label: "All", hint: "Any address (default)" },
  { value: "tailscale", label: "Tailscale only", hint: "Loopback and Tailscale addresses" },
  { value: "local", label: "This network only", hint: "Loopback and private LAN addresses" },
];

function networkModeLabel(mode: MachineNetworkMode): string {
  return NETWORK_MODES.find((m) => m.value === mode)?.label ?? "All";
}

export function MachinesSection() {
  const { self, machines, paired, tunnel } = useMachines();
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

  const [networkBusy, setNetworkBusy] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [networkNotice, setNetworkNotice] = useState<{ mode: MachineNetworkMode; text: string } | null>(null);
  const [pendingNetwork, setPendingNetwork] = useState<{
    mode: MachineNetworkMode;
    cut: NetworkCutPeer[];
  } | null>(null);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelError, setTunnelError] = useState<string | null>(null);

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
      if (report.self) next[report.self.id] = quietLoadLine(report.self.line);
      for (const m of report.machines) next[m.id] = quietLoadLine(m.line);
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

  async function applyNetworkChoice(mode: MachineNetworkMode) {
    setNetworkBusy(true);
    setNetworkError(null);
    setNetworkNotice(null);
    try {
      const result = await setNetworkMode(mode);
      setPendingNetwork(null);
      const names = result.dropped.map((p) => `${p.name}${p.relayed ? " (relayed)" : ""}`);
      setNetworkNotice({
        mode: result.mode,
        text:
          names.length > 0
            ? `Network mode is ${networkModeLabel(result.mode)}; disconnected: ${names.join(", ")}.`
            : `Network mode is ${networkModeLabel(result.mode)}.`,
      });
    } catch (err) {
      setNetworkError(err instanceof Error ? err.message : String(err));
    } finally {
      setNetworkBusy(false);
    }
  }

  async function chooseNetworkMode(mode: MachineNetworkMode) {
    if (networkBusy || mode === (self?.networkMode ?? "all")) return;
    setNetworkError(null);
    setNetworkNotice(null);
    setNetworkBusy(true);
    try {
      const preview = await previewNetworkMode(mode);
      if (preview.cut.length > 0) {
        setPendingNetwork({ mode, cut: preview.cut });
        return;
      }
      await applyNetworkChoice(mode);
    } catch (err) {
      setNetworkError(err instanceof Error ? err.message : String(err));
    } finally {
      setNetworkBusy(false);
    }
  }

  async function startTunnel() {
    if (tunnelBusy) return;
    setTunnelBusy(true);
    setTunnelError(null);
    try {
      await startMachineTunnel();
    } catch (err) {
      setTunnelError(err instanceof Error ? err.message : String(err));
    } finally {
      setTunnelBusy(false);
    }
  }

  async function stopTunnel() {
    if (tunnelBusy) return;
    setTunnelBusy(true);
    setTunnelError(null);
    try {
      await stopMachineTunnel();
    } catch (err) {
      setTunnelError(err instanceof Error ? err.message : String(err));
    } finally {
      setTunnelBusy(false);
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
          <span data-oc-machine-self-id className="sr-only">{self.id}</span>
          {loadLines[self.id] && (
            <p data-oc-machine-load={self.id} className="mt-1.5 text-[13px] leading-relaxed text-[var(--text-weak)]">
              {loadLines[self.id]}
            </p>
          )}
          <MachineNoteBlock machineId={self.id} />
        </div>
      </section>

      <section data-oc-machine-network className="space-y-2">
        <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Machine connections</h4>
        <div className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-2.5">
          <p className="text-[11px] leading-relaxed text-[var(--text-weaker)]">
            Which addresses may pair with this machine, open a link, and make machine-to-machine requests. Loopback
            always works. This applies to this machine only and never changes the WebUI login or its port.
          </p>
          <div
            role="radiogroup"
            aria-label="Machine connection network mode"
            className="mt-2 flex flex-wrap gap-1.5"
            data-oc-machine-network-modes
          >
            {NETWORK_MODES.map((opt) => {
              const active = (self.networkMode ?? "all") === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-oc-machine-network-mode={opt.value}
                  data-oc-machine-network-active={active ? "true" : "false"}
                  disabled={networkBusy}
                  onClick={() => void chooseNetworkMode(opt.value)}
                  title={opt.hint}
                  className={`rounded-md border px-2 py-1 text-left text-[11px] transition-colors disabled:opacity-60 ${
                    active
                      ? "border-[var(--border-selected)] bg-[var(--surface-selected-weak)] text-[var(--text-strong)]"
                      : "border-[var(--border-weak-base)] bg-[var(--surface-base)] text-[var(--text-weak)] hover:text-[var(--text-strong)]"
                  }`}
                >
                  <span className="block font-medium">{opt.label}</span>
                  <span className="block text-[10px] text-[var(--text-weaker)]">{opt.hint}</span>
                </button>
              );
            })}
          </div>
          {pendingNetwork && (
            <div
              data-oc-machine-network-confirm
              className="mt-2 space-y-1.5 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2 py-1.5 text-[11px] text-[var(--surface-warning-strong)]"
            >
              <p>
                Changing to {networkModeLabel(pendingNetwork.mode)} will cut the connection to{" "}
                {pendingNetwork.cut.map((p) => `${p.name}${p.relayed ? " (relayed)" : ""}`).join(", ")}.
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  data-oc-machine-network-apply
                  size="xs"
                  variant="destructive"
                  disabled={networkBusy}
                  onClick={() => void applyNetworkChoice(pendingNetwork.mode)}
                >
                  {networkBusy ? <RefreshCw className="animate-spin" /> : null}
                  Apply anyway
                </Button>
                <Button
                  data-oc-machine-network-cancel
                  size="xs"
                  variant="ghost"
                  disabled={networkBusy}
                  onClick={() => setPendingNetwork(null)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {networkError && (
            <div className="mt-2" data-oc-machine-network-error>
              <ErrorNote message={networkError} />
            </div>
          )}
          {networkNotice && networkNotice.mode === (self.networkMode ?? "all") && (
            <p
              data-oc-machine-network-notice
              role="status"
              className="mt-2 text-[11px] text-[var(--text-base)]"
            >
              {networkNotice.text}
            </p>
          )}
        </div>
      </section>

      <section data-oc-machine-tunnel className="space-y-2">
        <h4 className="text-[12px] font-medium text-[var(--text-strong)]">OpenTunnel fallback</h4>
        <div className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-2.5">
          <p className="text-[11px] leading-relaxed text-[var(--text-weaker)]">
            For a machine without Tailscale or a reachable address. Off by default and started only by clicking
            below. Only the machine pair and link routes are reachable through it — never the WebUI login or pages.
            The OpenTunnel relay carries the traffic, so links made through it count as not encrypted for .env files,
            keys and accounts. Its address is added to invites only as the last fallback, used when no better address
            works.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {tunnel.state === "on" && tunnel.url ? (
              <>
                <span className="text-[11px] text-[var(--text-weak)]">Address</span>
                <code
                  data-oc-tunnel-url
                  className="min-w-0 break-all rounded-sm bg-[var(--surface-inset-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-strong)]"
                >
                  {tunnel.url}
                </code>
                <Button
                  data-oc-tunnel-stop
                  size="xs"
                  variant="outline"
                  disabled={tunnelBusy}
                  onClick={() => void stopTunnel()}
                >
                  {tunnelBusy ? <RefreshCw className="animate-spin" /> : null}
                  Stop
                </Button>
              </>
            ) : tunnel.allowed === false || (self.networkMode ?? "all") !== "all" ? (
              <p data-oc-tunnel-refused className="text-[11px] text-[var(--surface-warning-strong)]">
                OpenTunnel is refused with {networkModeLabel(self.networkMode ?? "all")}. Choose All to use it.
              </p>
            ) : tunnel.state === "starting" ? (
              <>
                <span data-oc-tunnel-status="starting" className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-weak)]">
                  <RefreshCw className="size-3 animate-spin" />
                  Starting OpenTunnel… {tunnel.stage ?? ""}
                </span>
                <Button
                  data-oc-tunnel-stop
                  size="xs"
                  variant="outline"
                  disabled={tunnelBusy}
                  onClick={() => void stopTunnel()}
                >
                  Stop
                </Button>
              </>
            ) : (
              <Button
                data-oc-tunnel-start
                size="sm"
                disabled={tunnelBusy}
                onClick={() => void startTunnel()}
              >
                {tunnelBusy ? <RefreshCw className="animate-spin" /> : null}
                Connect through OpenTunnel
              </Button>
            )}
          </div>
          {tunnel.state === "error" && tunnel.error && (
            <div className="mt-2" data-oc-tunnel-error>
              <ErrorNote message={tunnel.error} />
            </div>
          )}
          {tunnelError && (
            <div className="mt-2" data-oc-tunnel-error>
              <ErrorNote message={tunnelError} />
            </div>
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
                    <span className="min-w-0 truncate text-sm font-medium text-[var(--text-strong)]" data-oc-machine-name={m.name}>
                      {m.name}
                    </span>
                    <span
                      data-oc-machine-status={m.online ? "online" : "offline"}
                      className={`rounded-sm px-1 py-px font-mono text-[10px] uppercase tracking-wide ${
                        m.online
                          ? "bg-[var(--surface-success-weak)] text-[var(--surface-success-strong)]"
                          : "bg-[var(--surface-base)] text-[var(--text-weaker)]"
                      }`}
                    >
                      {m.online ? "online" : "offline"}
                    </span>
                    {viaName ? (
                      <span className="text-xs text-[var(--text-weak)]" data-oc-machine-via>
                        via {viaName}
                      </span>
                    ) : (
                      <span className="text-xs text-[var(--text-weaker)]" data-oc-machine-via>
                        direct
                      </span>
                    )}
                    <span
                      data-oc-machine-encrypted={m.encrypted ? "true" : "false"}
                      className={`text-xs ${
                        m.encrypted ? "text-[var(--text-weak)]" : "text-[var(--surface-warning-strong)]"
                      }`}
                    >
                      {m.encrypted ? "encrypted" : "not encrypted"}
                    </span>
                    <span className="ml-auto whitespace-nowrap text-xs text-[var(--text-weaker)]" data-oc-machine-lastseen>
                      {m.lastSeen ? `last seen ${timeAgo(m.lastSeen)}` : "never seen"}
                    </span>
                  </div>

                  {loadLines[m.id] && (
                    <p
                      data-oc-machine-load={m.id}
                      className="mt-1.5 text-[13px] leading-relaxed text-[var(--text-weak)]"
                    >
                      {loadLines[m.id]}
                    </p>
                  )}
                  <MachineNoteBlock machineId={m.id} />
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {m.via ? (
                      <span className="text-xs text-[var(--text-weaker)]">
                        Relayed machine — unpair it at the machine it is directly paired with.
                      </span>
                    ) : confirming ? (
                      <>
                        <span className="text-[13px] text-[var(--text-weak)]">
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


const NOTE_HEADINGS = ["What it is", "Available here", "Good for", "Do not", "Notes"] as const;

function quietLoadLine(line: string): string {
  const idx = line.indexOf(": ");
  return idx >= 0 ? line.slice(idx + 2) : line;
}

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

function factsLine(view: MachineNoteView): string {
  const f = view.facts;
  if (!f) return "Facts: not available yet.";
  const parts: string[] = [];
  if (f.os || f.platform) parts.push(f.os || f.platform);
  if (f.cores !== null) parts.push(`${f.cores} cores`);
  if (f.memTotalBytes !== null) {
    parts.push(`${formatBytes(f.memFreeBytes)} of ${formatBytes(f.memTotalBytes)} memory free`);
  }
  if (f.diskFreeBytes !== null) {
    parts.push(`${formatBytes(f.diskFreeBytes)} of ${formatBytes(f.diskTotalBytes)} disk free`);
  }
  parts.push(`tools: ${f.tools.length > 0 ? f.tools.join(", ") : "none found in PATH"}`);
  return `Facts: ${parts.join(" · ")}${view.factsStale ? " (saved)" : ""}`;
}

function markdownFromSections(sections: Record<string, string>): string {
  return NOTE_HEADINGS.map((h) => `## ${h}\n${(sections[h] ?? "").trim()}`).join("\n\n") + "\n";
}

function parseNoteMarkdown(md: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of NOTE_HEADINGS) out[h] = "";
  let current: string | null = null;
  const pending: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) {
      const title = m[1]!.trim().toLowerCase();
      const match = NOTE_HEADINGS.find((h) => h.toLowerCase() === title);
      if (match) {
        current = match;
        continue;
      }
    }
    if (current) out[current] = out[current] ? out[current] + "\n" + line : line;
    else pending.push(line);
  }
  const loose = pending.join("\n").trim();
  if (loose) out.Notes = [(out.Notes ?? "").trim(), loose].filter(Boolean).join("\n\n");
  for (const h of NOTE_HEADINGS) out[h] = (out[h] ?? "").trim();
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

function NoteConflict({ conflict }: { conflict: { message: string; currentMarkdown?: string } }) {
  return (
    <div
      data-oc-machine-note-conflict
      role="alert"
      className="space-y-1 border-l-2 border-[var(--surface-critical-base)] pl-2 text-[13px] text-[var(--surface-critical-strong)]"
    >
      <div>{conflict.message}</div>
      {conflict.currentMarkdown && (
        <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--text-base)]">
          {conflict.currentMarkdown}
        </pre>
      )}
      <div>Merge your text with the current version above, then Save again.</div>
    </div>
  );
}

function MachineNoteBlock({ machineId }: { machineId: string }) {
  const [view, setView] = useState<MachineNoteView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ message: string; currentMarkdown?: string } | null>(null);

  async function refreshView() {
    const next = await fetchMachineNote(machineId);
    setView(next);
    return next;
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchMachineNote(machineId)
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [machineId]);

  function startEdit(takeOver: boolean) {
    if (!view) return;
    setError(null);
    setSavedMsg(null);
    setConflict(null);
    if (takeOver && view.agentsMdBlock) {
      const merged = mergeAgentsMdBlock(view.agentsMdBlock, view.sections);
      setDraft(markdownFromSections(merged));
      setSavedMsg("AGENTS.md text placed in the editor; save to keep one copy. The original file was read only.");
    } else {
      setDraft(view.markdown || markdownFromSections(view.sections));
    }
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setConflict(null);
    setError(null);
    setSavedMsg(null);
  }

  async function save() {
    if (!view || saving) return;
    setSaving(true);
    setError(null);
    setSavedMsg(null);
    setConflict(null);
    try {
      const res = await saveMachineNote(machineId, {
        sections: parseNoteMarkdown(draft),
        baseVersion: view.version,
      });
      if (res.status === 200) {
        const nextView = res.body.view as MachineNoteView | undefined;
        if (nextView) setView(nextView);
        else await refreshView();
        setEditing(false);
        setSavedMsg("Saved");
      } else {
        const msg = typeof res.body.error === "string" ? res.body.error : `HTTP ${res.status}`;
        if (res.status === 409) {
          const currentMarkdown =
            typeof res.body.currentMarkdown === "string" ? res.body.currentMarkdown : undefined;
          const current = res.body.current as Partial<MachineNoteView> | undefined;
          if (current && view) {
            setView({
              ...view,
              version: typeof current.version === "number" ? current.version : view.version,
              sections: current.sections ?? view.sections,
              markdown: typeof currentMarkdown === "string" ? currentMarkdown : view.markdown,
              updatedAt: current.updatedAt ?? view.updatedAt,
              updatedBy: current.updatedBy ?? view.updatedBy,
              history: current.history ?? view.history,
              exists: current.exists ?? view.exists,
            });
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
        if (nextView) setView(nextView);
        else await refreshView();
        setSavedMsg(`Restored version ${version}`);
      } else {
        const msg = typeof res.body.error === "string" ? res.body.error : `HTTP ${res.status}`;
        if (res.status === 409) {
          setConflict({
            message: msg,
            currentMarkdown:
              typeof res.body.currentMarkdown === "string" ? res.body.currentMarkdown : undefined,
          });
          void refreshView().catch(() => {});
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

  if (loading && !view) {
    return (
      <p data-oc-machine-note={machineId} className="mt-3 text-[13px] text-[var(--text-weaker)]">
        Loading note…
      </p>
    );
  }
  if (!view) {
    return (
      <div data-oc-machine-note={machineId} className="mt-3">
        {error ? <ErrorNote message={error} /> : <p className="text-sm text-[var(--text-weaker)]">No note data.</p>}
      </div>
    );
  }
  if (!view.encrypted && !view.everyHopEncrypted) {
    return (
      <p data-oc-machine-note={machineId} data-oc-machine-note-locked={machineId} className="mt-3 text-sm text-[var(--text-weak)]">
        {view.unavailable ?? "connect encrypted to see notes"}
      </p>
    );
  }
  const relayed = !view.encrypted && view.everyHopEncrypted === true && !!view.via;

  const presentGuidance = view.guidance.filter((g) => g.exists);
  const headings = NOTE_HEADINGS.filter((h) => (view.sections[h] ?? "").trim().length > 0);
  const hasContent = view.exists && headings.length > 0;

  return (
    <div data-oc-machine-note={machineId} className="mt-3 min-w-0 space-y-2 text-sm text-[var(--text-base)]">
      {relayed && view.via && (
        <p data-oc-machine-note-via={view.via.id} className="text-xs text-[var(--text-weak)]">
          via {view.via.name}: relayed over an encrypted chain; read-only here (edits over a relay are refused).
        </p>
      )}
      {view.stale && (
        <p data-oc-machine-note-stale={machineId} className="text-xs text-[var(--surface-warning-strong)]">
          {view.ageMs === null
            ? "No saved copy yet — the machine is offline."
            : `Saved copy from ${Math.max(0, Math.round(view.ageMs / 1000))} s ago${view.online ? " (not refreshed)" : " (machine offline)"}.`}
        </p>
      )}

      {presentGuidance.length > 0 && (
        <div data-oc-machine-note-guidance-list>
          {presentGuidance.map((g) => (
            <details key={g.path} data-oc-machine-note-guidance={g.path}>
              <summary className="cursor-pointer text-[13px] font-medium text-[var(--text-strong)]">
                Read {g.path} first on this machine
                {!view.guidanceFresh && (
                  <span data-oc-machine-note-guidance-stale className="ml-1 font-normal text-[var(--text-weak)]">
                    (saved copy
                    {view.guidanceAgeMs !== null && view.guidanceAgeMs !== undefined
                      ? `, ${Math.max(0, Math.round(view.guidanceAgeMs / 1000))} s old`
                      : ""}
                    )
                  </span>
                )}
              </summary>
              <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-[var(--text-base)]">
                {g.content ?? ""}
              </pre>
            </details>
          ))}
        </div>
      )}

      {editing ? (
        <div data-oc-machine-note-editor={machineId} className="space-y-2">
          <textarea
            data-oc-machine-note-markdown
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={14}
            spellCheck={false}
            aria-label="Machine note Markdown"
            className="w-full resize-y rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 font-mono text-[13px] leading-relaxed text-[var(--text-strong)] outline-none focus:border-[var(--border-selected)]"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button data-oc-machine-note-save={machineId} size="sm" disabled={saving} onClick={() => void save()}>
              {saving ? <RefreshCw className="animate-spin" /> : <Save />}
              {saving ? "Saving…" : "Save"}
            </Button>
            <Button data-oc-machine-note-cancel size="sm" variant="ghost" disabled={saving} onClick={cancelEdit}>
              Cancel
            </Button>
            {savedMsg && (
              <span data-oc-machine-note-saved role="status" className="text-xs text-[var(--surface-success-strong)]">
                {savedMsg}
              </span>
            )}
            {error && <span className="min-w-0 text-xs text-[var(--surface-critical-strong)]">{error}</span>}
            <span className="ml-auto text-xs text-[var(--text-weaker)]">Fixed headings · max 8 KB</span>
          </div>
          {conflict && <NoteConflict conflict={conflict} />}
        </div>
      ) : hasContent ? (
        <>
          <div data-oc-machine-note-body className="space-y-2">
            {headings.map((heading) => (
              <section key={heading}>
                <h5 className="text-[13px] font-medium text-[var(--text-strong)]">{heading}</h5>
                <p className="whitespace-pre-wrap text-sm leading-relaxed text-[var(--text-base)]">
                  {view.sections[heading]}
                </p>
              </section>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!relayed && (
              <Button
                data-oc-machine-note-edit={machineId}
                size="sm"
                variant="outline"
                onClick={() => startEdit(false)}
              >
                <Pencil /> Edit
              </Button>
            )}
            {view.updatedBy && (
              <span data-oc-machine-note-version={view.version} className="text-xs text-[var(--text-weak)]">
                changed by {view.updatedBy}
                {view.restoredFrom !== undefined ? ` · restored from v${view.restoredFrom}` : ""}
                {view.updatedAt ? ` · ${timeAgo(view.updatedAt)}` : ""}
              </span>
            )}
            {savedMsg && (
              <span data-oc-machine-note-saved role="status" className="text-xs text-[var(--surface-success-strong)]">
                {savedMsg}
              </span>
            )}
            {error && <span className="min-w-0 text-xs text-[var(--surface-critical-strong)]">{error}</span>}
          </div>
          {conflict && <NoteConflict conflict={conflict} />}
        </>
      ) : (
        <>
          <div data-oc-machine-note-empty className="space-y-1.5">
            <p className="text-sm text-[var(--text-base)]">No note yet — write what this machine is for and what not to do.</p>
            <div className="flex flex-wrap items-center gap-2">
              {!relayed && (
                <Button data-oc-machine-note-write={machineId} size="sm" onClick={() => startEdit(false)}>
                  <Pencil /> Write a note
                </Button>
              )}
              {view.owner && view.agentsMdBlock && (
                <Button
                  data-oc-machine-note-take-agents-md
                  size="sm"
                  variant="outline"
                  onClick={() => startEdit(true)}
                >
                  Take over AGENTS.md text
                </Button>
              )}
            </div>
            {savedMsg && (
              <span data-oc-machine-note-saved role="status" className="text-xs text-[var(--surface-success-strong)]">
                {savedMsg}
              </span>
            )}
            {error && <span className="min-w-0 text-xs text-[var(--surface-critical-strong)]">{error}</span>}
          </div>
          {conflict && <NoteConflict conflict={conflict} />}
        </>
      )}

      <p data-oc-machine-note-facts className="text-[13px] leading-relaxed text-[var(--text-weak)]">
        {factsLine(view)}
      </p>

      {view.history.length > 0 && !editing && (
        <details data-oc-machine-note-history className="text-[13px]">
          <summary className="cursor-pointer text-[var(--text-weak)]">History ({view.history.length})</summary>
          <div className="mt-1 space-y-1">
            {view.history.map((entry) => (
              <div
                key={entry.version}
                data-oc-machine-note-history-row={entry.version}
                className="flex flex-wrap items-center gap-x-2 gap-y-1"
              >
                <span className="text-[13px] text-[var(--text-weak)]">
                  v{entry.version} · {entry.changedBy} · {timeAgo(entry.changedAt)}
                  {entry.restoredFrom !== undefined ? ` · restored from v${entry.restoredFrom}` : ""}
                </span>
                <Button
                  data-oc-machine-note-restore={entry.version}
                  variant="ghost"
                  size="xs"
                  disabled={saving || relayed}
                  onClick={() => void restore(entry.version)}
                >
                  <Undo2 /> Restore
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}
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
