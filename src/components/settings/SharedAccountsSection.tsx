import { Switch } from "../ui/switch";
import { ErrorNote, SectionHeader } from "./shared";
import { setAccountLocalOnly, setSwitchLocalOnly, useAccounts } from "../../lib/accounts";

function accountName(label: string, suffix: string): string {
  return suffix ? `${label} ••••${suffix}` : label;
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
 * Settings › Machines › Accounts (folded): key accounts, only-this-machine,
 * active switch, missing-account/sign-in notices. Consent lives in the one
 * first-pairing review screen alongside settings.
 */
export function SharedAccountsSection({ embedded = false }: { embedded?: boolean } = {}) {
  const snap = useAccounts();
  const missingSwitches = Object.values(snap.switches).filter((sw) => sw.missing && !sw.deleted);

  return (
    <section data-oc-shared-accounts className="space-y-3">
      {!embedded && <SectionHeader title="Accounts" note="API keys, account switching and sign-in status" />}
      {snap.error && <ErrorNote message={snap.error} />}
      {!snap.loaded ? (
        <p className="text-xs text-[var(--text-weaker)]">Loading accounts…</p>
      ) : (
        <>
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

          <section data-oc-accounts-list className="space-y-1.5">
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Key accounts</h4>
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
    </section>
  );
}
