import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { timeAgo } from "../ui";
import { ErrorNote, SectionHeader } from "./shared";
import { useAccounts, consentKeySharing, setAccountLocalOnly, setSwitchLocalOnly, syncAccountsNow } from "../../lib/accounts";

function accountName(label: string, suffix: string): string {
  return suffix ? `${label} ••••${suffix}` : label;
}

function peerStatusText(peer: {
  name: string;
  status: string;
  localConsent: boolean;
  peerConsent: boolean;
  online: boolean;
}): string {
  if (peer.status === "ok") return "switch + key sharing active";
  if (peer.status === "offline") return "offline — changes follow when it returns";
  if (peer.status === "unencrypted") return `Not sharing accounts with ${peer.name} — the link is not encrypted`;
  if (peer.status === "unsupported") return `${peer.name}'s web UI does not support account sharing`;
  if (peer.status === "consent") return "sharing API keys needs your OK below";
  if (peer.status === "waiting") return `waiting for ${peer.name} to OK key sharing`;
  if (peer.status.startsWith("clock wrong on ")) return peer.status;
  if (!peer.localConsent && !peer.peerConsent) return "sharing API keys needs your OK below";
  return peer.status;
}

/**
 * First-pairing key-sharing prompt: plainly lists the local key accounts and
 * asks before anything (including keys) is sent to that peer.
 */
export function AccountsConsentPanel({ className = "" }: { className?: string }) {
  const snap = useAccounts();
  const [busy, setBusy] = useState<string | null>(null);
  const pending = snap.peers.filter(
    (p) => !p.localConsent && p.status !== "unencrypted" && p.status !== "unsupported",
  );
  if (pending.length === 0) return null;

  const share = async (peerId: string) => {
    setBusy(peerId);
    try {
      await consentKeySharing(peerId);
    } catch {
      /* snapshot.error shows the message */
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-oc-accounts-consent-panel className={`space-y-2 ${className}`}>
      {pending.map((peer) => (
        <section
          key={peer.id}
          data-oc-accounts-consent={peer.id}
          className="space-y-2 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2"
        >
          <div className="text-[12px] font-medium text-[var(--text-strong)]">
            Share API keys with {peer.name}?
          </div>
          <p className="text-[11px] text-[var(--text-base)]">
            API keys are copied to {peer.name}'s own engine and sent only over the encrypted machine link.
            Each key can be kept on this machine only. Nothing is sent until you press Share.
          </p>
          {snap.accounts.length === 0 ? (
            <p className="text-[11px] text-[var(--text-weak)]">No key accounts on this machine yet.</p>
          ) : (
            <div className="space-y-1">
              {snap.accounts.map((account) => (
                <div
                  key={account.uid}
                  data-oc-accounts-consent-row={account.uid}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="min-w-0 truncate text-[var(--text-strong)]">
                    {accountName(account.label, account.suffix)}
                    <span className="ml-1 font-mono text-[10px] text-[var(--text-weaker)]">
                      {account.integrationID}
                    </span>
                  </span>
                  <label className="flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--text-weak)]">
                    <span>Only this machine</span>
                    <Switch
                      size="sm"
                      data-oc-accounts-consent-localonly={account.uid}
                      checked={account.localOnly}
                      onCheckedChange={(checked) => void setAccountLocalOnly(account.uid, checked)}
                    />
                  </label>
                </div>
              ))}
            </div>
          )}
          <Button
            data-oc-accounts-consent-share={peer.id}
            size="xs"
            disabled={busy === peer.id}
            onClick={() => void share(peer.id)}
          >
            {busy === peer.id ? "Sharing…" : `Share keys with ${peer.name}`}
          </Button>
        </section>
      ))}
    </div>
  );
}

/** Missing sign-in notices: sign-in/OAuth accounts never leave their machine. */
export function AccountsSigninWarnings({ className = "" }: { className?: string }) {
  const snap = useAccounts();
  const lines: string[] = [];
  for (const peer of snap.peers) {
    if (!peer.signins) continue;
    for (const local of snap.signins) {
      const remote = peer.signins.find((s) => s.integrationID === local.integrationID);
      if (!remote) continue;
      if (local.signedIn && !remote.signedIn) {
        lines.push(`${local.name} not signed in on ${peer.name}`);
      } else if (!local.signedIn && remote.signedIn) {
        lines.push(`${local.name} not signed in on this machine`);
      }
    }
  }
  if (lines.length === 0) return null;
  return (
    <div data-oc-accounts-signin-warnings className={`space-y-1 ${className}`}>
      {lines.map((line) => (
        <p
          key={line}
          data-oc-accounts-missing-signin
          className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-1.5 text-[11px] text-[var(--text-base)]"
        >
          {line} — sign-in accounts are not copied.
        </p>
      ))}
    </div>
  );
}

/**
 * Settings › Machines › key accounts: peer status, consent prompt, sharing
 * toggles and "account not on this machine" notices.
 */
export function SharedAccountsSection() {
  const snap = useAccounts();
  const [busyPeer, setBusyPeer] = useState<string | null>(null);
  const missingSwitches = Object.values(snap.switches).filter((sw) => sw.missing);

  const sync = async (peerId: string) => {
    setBusyPeer(peerId);
    try {
      await syncAccountsNow(peerId);
    } catch {
      /* snapshot.error */
    } finally {
      setBusyPeer(null);
    }
  };

  return (
    <section data-oc-shared-accounts className="space-y-3">
      <SectionHeader title="Key accounts" note="API keys, account switching and sign-in status" />
      {snap.error && <ErrorNote message={snap.error} />}
      {!snap.loaded ? (
        <p className="text-xs text-[var(--text-weaker)]">Loading accounts…</p>
      ) : (
        <>
          <AccountsConsentPanel />
          {snap.peers.length === 0 ? (
            <p
              data-oc-accounts-no-peers
              className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 text-[11px] text-[var(--text-base)]"
            >
              Pair a machine to share key accounts and account switches.
            </p>
          ) : (
            <section data-oc-accounts-peers className="space-y-1.5">
              {snap.peers.map((peer) => (
                <div
                  key={peer.id}
                  data-oc-accounts-peer={peer.id}
                  data-oc-accounts-peer-status={peer.status}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
                >
                  <span className="text-[13px] font-medium text-[var(--text-strong)]">{peer.name}</span>
                  <span
                    className={`rounded-sm px-1 py-px text-[10px] ${
                      peer.status === "ok"
                        ? "bg-[var(--surface-success-weak)] text-[var(--surface-success-strong)]"
                        : peer.status === "offline"
                          ? "bg-[var(--surface-base)] text-[var(--text-weaker)]"
                          : "bg-[var(--surface-warning-weak)] text-[var(--surface-warning-strong)]"
                    }`}
                  >
                    {peerStatusText(peer)}
                  </span>
                  {peer.encrypted && <span className="text-[10px] text-[var(--text-weaker)]">encrypted</span>}
                  {peer.lastSyncAt && (
                    <span className="text-[10px] text-[var(--text-weaker)]">last sync {timeAgo(peer.lastSyncAt)}</span>
                  )}
                  <Button
                    data-oc-accounts-sync-now={peer.id}
                    size="xs"
                    variant="ghost"
                    className="ml-auto"
                    disabled={!peer.online || busyPeer === peer.id}
                    onClick={() => void sync(peer.id)}
                  >
                    <RefreshCw className={busyPeer === peer.id ? "animate-spin" : ""} />
                    {busyPeer === peer.id ? "Syncing…" : "Sync now"}
                  </Button>
                </div>
              ))}
            </section>
          )}

          <AccountsSigninWarnings />

          {missingSwitches.map((sw) => {
            const originName =
              sw.origin === snap.selfId
                ? "This machine"
                : (snap.peers.find((p) => p.id === sw.origin)?.name ?? "Another machine");
            return (
              <p
                key={sw.integrationID}
                data-oc-accounts-missing-switch={sw.integrationID}
                className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-[11px] text-[var(--surface-warning-strong)]"
              >
                {originName} switched {sw.integrationID} to{" "}
                {sw.targetLabel ? accountName(sw.targetLabel, sw.targetSuffix ?? "") : "an account"} — not on this
                machine; keeping this machine's own active account.
              </p>
            );
          })}

          {snap.peers.length > 0 && (
            <>
              <section data-oc-accounts-list className="space-y-1.5">
                <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Key accounts on this machine</h4>
                {snap.accounts.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-weaker)]">No key accounts connected here yet.</p>
                ) : (
                  snap.accounts.map((account) => (
                    <div
                      key={account.uid}
                      data-oc-accounts-row={account.uid}
                      className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[12px] text-[var(--text-strong)]">
                            {accountName(account.label, account.suffix)}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--text-weaker)]">
                            {account.integrationID}
                          </span>
                          {account.active && (
                            <span className="rounded-sm bg-[var(--surface-success-weak)] px-1 py-px text-[10px] text-[var(--surface-success-strong)]">
                              active
                            </span>
                          )}
                          {account.localOnly && (
                            <span
                              data-oc-accounts-localonly-chip={account.uid}
                              className="rounded-sm bg-[var(--surface-raised-strong)] px-1 py-px text-[10px] text-[var(--text-weak)]"
                            >
                              Only this machine
                            </span>
                          )}
                        </div>
                      </div>
                      <label className="flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--text-weaker)]">
                        <span>Only this machine</span>
                        <Switch
                          size="sm"
                          data-oc-accounts-localonly={account.uid}
                          checked={account.localOnly}
                          onCheckedChange={(checked) => void setAccountLocalOnly(account.uid, checked)}
                        />
                      </label>
                    </div>
                  ))
                )}
              </section>

              {Object.keys(snap.switches).length > 0 && (
                <section data-oc-accounts-switches className="space-y-1.5">
                  <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Account switching</h4>
                  {Object.values(snap.switches).map((sw) => (
                    <div
                      key={sw.integrationID}
                      data-oc-accounts-switch={sw.integrationID}
                      className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 text-[11px]"
                    >
                      <span className="min-w-0">
                        <span className="font-mono text-[10px] text-[var(--text-weaker)]">{sw.integrationID}</span>{" "}
                        <span className="text-[var(--text-base)]">
                          {sw.targetLabel ? accountName(sw.targetLabel, sw.targetSuffix ?? "") : "no active account"}
                        </span>
                        <span className="ml-1 text-[var(--text-weaker)]">
                          (switches apply on all paired machines by default)
                        </span>
                      </span>
                      <label className="flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--text-weaker)]">
                        <span>Only this machine</span>
                        <Switch
                          size="sm"
                          data-oc-accounts-switch-localonly={sw.integrationID}
                          checked={sw.localOnly}
                          onCheckedChange={(checked) => void setSwitchLocalOnly(sw.integrationID, checked)}
                        />
                      </label>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
