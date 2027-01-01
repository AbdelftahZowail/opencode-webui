import { useState } from "react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ErrorNote, SectionHeader } from "./shared";
import { notify } from "../../lib/notify";
import {
  accountDisplayLabel,
  addBackAccount,
  agreeAccounts,
  deleteHereAccount,
  providerDisplayName,
  removeAccount,
  requestAccountKey,
  setAccountLocalOnly,
  setSwitchLocalOnly,
  switchNoticeText,
  undoSwitch,
  useAccountProviderNames,
  useAccounts,
  useProviderNamesRevision,
  type AccountPeerView,
  type AccountView,
  type AccountsSnapshot,
  type RemovedAccountView,
} from "../../lib/accounts";

function keySource(
  snap: AccountsSnapshot,
  account: AccountView,
): { id: string; name: string } | null {
  const ready = (p: AccountsSnapshot["peers"][number]) => p.localConsent && p.peerConsent && p.online;
  const origin = account.origin && account.origin !== snap.selfId ? snap.peers.find((p) => p.id === account.origin && ready(p)) : undefined;
  const peer = origin ?? snap.peers.find(ready);
  return peer ? { id: peer.id, name: peer.name } : null;
}
function RemovedAccountRow({ removed }: { removed: RemovedAccountView }) {
  return (
    <div data-oc-accounts-consent-removed={removed.uid} className="flex items-center justify-between gap-2">
      <span className="min-w-0 truncate text-[var(--text-weak)]">
        {accountDisplayLabel(removed.label, removed.suffix)}
        <span className="ml-1 text-[10px] text-[var(--text-weaker)]">
          removed here on {new Date(removed.removedAt).toLocaleDateString()}
        </span>
      </span>
      <Switch size="sm" checked={false} disabled aria-label="Removed account stays off" />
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
      if (local.signedIn && !remote.signedIn) lines.push(`${local.name} not signed in on ${peer.name}`);
      else if (!local.signedIn && remote.signedIn) lines.push(`${local.name} not signed in on this machine`);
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

export function AccountsSwitchNotices({ className = "" }: { className?: string }) {
  const snap = useAccounts();
  useProviderNamesRevision();
  if (snap.switchNotices.length === 0) return null;
  return (
    <div data-oc-switch-notices className={`space-y-1 ${className}`}>
      {snap.switchNotices.map((notice) => (
        <div
          key={notice.id}
          data-oc-switch-notice={notice.id}
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-1.5 text-[11px] text-[var(--text-base)]"
        >
          <span className="min-w-0">{switchNoticeText(notice)}</span>
          {notice.previousUid && (
            <button
              type="button"
              data-oc-switch-undo={notice.id}
              onClick={() => void undoSwitch(notice.id)}
              className="shrink-0 cursor-pointer rounded-sm border border-[var(--border-weak-base)] px-1.5 py-px text-[10px] text-[var(--text-base)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-strong)]"
            >
              Undo
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function AccountsConsentRow({
  peer,
  accounts,
  removed,
  onNotNow,
}: {
  peer: AccountPeerView;
  accounts: AccountView[];
  removed: RemovedAccountView[];
  onNotNow: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apply = () => {
    setBusy(true);
    setError(null);
    void agreeAccounts(peer.id)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div
      data-oc-accounts-consent={peer.id}
      className="space-y-1.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 text-[11px]"
    >
      <div className="font-medium text-[var(--text-strong)]">
        Share your accounts with {peer.name}?
      </div>
      <p className="text-[10px] text-[var(--text-weak)]">
        Keys go only to {peer.name}&apos;s own engine over the encrypted link after both machines press Apply.
      </p>
      <div data-oc-accounts-consent-list className="space-y-1">
        {accounts.length === 0 ? (
          <p className="text-[10px] text-[var(--text-weaker)]">No key accounts on this machine yet.</p>
        ) : (
          accounts.map((account) => (
            <div
              key={account.uid}
              data-oc-accounts-consent-account={account.uid}
              className="flex items-center justify-between gap-2"
            >
              <span className="min-w-0 truncate text-[var(--text-strong)]">
                {accountDisplayLabel(account.label, account.suffix)}
                <span className="ml-1 text-[10px] text-[var(--text-weaker)]">
                  {providerDisplayName(account.integrationID)}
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
          ))
        )}
        {removed.map((r) => <RemovedAccountRow key={r.uid} removed={r} />)}
      </div>
      {error && <ErrorNote message={error} />}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button data-oc-accounts-consent-apply={peer.id} size="xs" disabled={busy} onClick={apply}>
          {busy ? "Applying…" : "Apply"}
        </Button>
        <Button data-oc-accounts-consent-not-now={peer.id} size="xs" variant="ghost" disabled={busy} onClick={onNotNow}>
          Not now
        </Button>
      </div>
    </div>
  );
}

/**
 * Settings › Machines › Accounts (folded): key accounts, consent question for
 * pairs without a review screen, origin/added-on labels, only-this-machine,
 * active switch, missing-account/sign-in notices and quiet switch notices.
 */
export function SharedAccountsSection({ embedded = false }: { embedded?: boolean } = {}) {
  const snap = useAccounts();
  useAccountProviderNames();
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const missingSwitches = Object.values(snap.switches).filter((sw) => sw.missing && !sw.deleted);
  const labelCounts = new Map<string, number>();
  for (const account of snap.accounts) labelCounts.set(account.label, (labelCounts.get(account.label) ?? 0) + 1);

  return (
    <section data-oc-shared-accounts className="space-y-3">
      {!embedded && <SectionHeader title="Accounts" note="API keys, account switching and sign-in status" />}
      {snap.error && <ErrorNote message={snap.error} />}
      {!snap.loaded ? (
        <p className="text-xs text-[var(--text-weaker)]">Loading accounts…</p>
      ) : (
        <>
          {snap.checking && (
            <p data-oc-accounts-checking className="text-[10px] text-[var(--text-weaker)]">
              Checking the engine…
            </p>
          )}
          {snap.warnings.map((warning) => (
            <p
              key={warning}
              data-oc-accounts-warning
              className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-[11px] text-[var(--surface-warning-strong)]"
            >
              {warning}
            </p>
          ))}
          <AccountsSwitchNotices />
          {snap.peers.map((peer) => {
            if (peer.settingsReviewPending) return null;
            if (!peer.localConsent && !dismissed[peer.id]) {
              return (
                <AccountsConsentRow
                  key={peer.id}
                  peer={peer}
                  accounts={snap.accounts}
                  removed={snap.removedAccounts}
                  onNotNow={() => setDismissed((prev) => ({ ...prev, [peer.id]: true }))}
                />
              );
            }
            if (peer.localConsent && !peer.peerConsent) {
              return (
                <p
                  key={peer.id}
                  data-oc-accounts-consent-waiting={peer.id}
                  className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-1.5 text-[11px] text-[var(--text-base)]"
                >
                  Waiting for {peer.name} to agree to share accounts.
                </p>
              );
            }
            return null;
          })}
          <AccountsSigninWarnings />

          {missingSwitches.map((sw) => {
            const originName =
              sw.origin === snap.selfId
                ? "This machine"
                : (sw.originName ?? snap.peers.find((p) => p.id === sw.origin)?.name ?? "Another machine");
            return (
              <p
                key={sw.integrationID}
                data-oc-accounts-missing-switch={sw.integrationID}
                className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-[11px] text-[var(--surface-warning-strong)]"
              >
                {originName} switched {providerDisplayName(sw.integrationID)} to{" "}
                {sw.targetLabel ? accountDisplayLabel(sw.targetLabel, sw.targetSuffix) : "an account"} —{" "}
                {sw.keyMissing
                  ? "key missing on this machine; keeping this machine's own active account and trying again when the key is back."
                  : "not on this machine; keeping this machine's own active account."}
              </p>
            );
          })}

          <section data-oc-accounts-list className="space-y-1.5">
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Key accounts</h4>
            {(snap.leftoverKeys ?? []).map((row) => (
              <div
                key={row.uid}
                data-oc-account-leftover={row.uid}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2 text-[11px] text-[var(--surface-warning-strong)]"
              >
                <span className="min-w-0">
                  {accountDisplayLabel(row.label, row.suffix)} was removed on{" "}
                  {new Date(row.removedAt).toLocaleDateString()}, but {row.machine} still has the key.
                </span>
                <span className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    data-oc-account-add-back={row.uid}
                    onClick={() => void addBackAccount(row.uid).catch((e: unknown) => notify({ title: "Add back failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" }))}
                  >
                    Add back
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    data-oc-account-delete-here={row.uid}
                    onClick={() => void deleteHereAccount(row.uid).catch((e: unknown) => notify({ title: "Delete here failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" }))}
                  >
                    Delete here
                  </Button>
                </span>
              </div>
            ))}
            {snap.accounts.length === 0 && (snap.leftoverKeys ?? []).length === 0 ? (
              <p className="text-[11px] text-[var(--text-weaker)]">No key accounts connected here yet.</p>
            ) : (
              snap.accounts.map((account) => {
                const foreign = account.origin !== snap.selfId;
                const duplicate = (labelCounts.get(account.label) ?? 0) > 1;
                const originLabel = foreign
                  ? `added on ${account.originName ?? "another machine"}`
                  : "this machine";
                return (
                  <div
                    key={account.uid}
                    data-oc-accounts-row={account.uid}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[12px] text-[var(--text-strong)]">
                          {accountDisplayLabel(account.label, account.suffix)}
                        </span>
                        <span className="text-[10px] text-[var(--text-weaker)]">
                          {providerDisplayName(account.integrationID)}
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
                      {(foreign || duplicate) && (
                        <div
                          data-oc-account-origin={account.uid}
                          className="mt-0.5 text-[10px] text-[var(--text-weaker)]"
                        >
                          {originLabel}
                        </div>
                      )}
                      {account.keyMissing && (
                        <div data-oc-account-key-missing={account.uid} className="mt-0.5 space-y-1">
                          <div className="text-[10px] text-[var(--surface-warning-strong)]">
                            key missing on this machine
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {(() => {
                              const source = keySource(snap, account);
                              return source ? (
                                <Button
                                  size="xs"
                                  variant="outline"
                                  data-oc-account-get-key={account.uid}
                                  onClick={() => void requestAccountKey(account.uid, source.id).catch((e: unknown) => notify({ title: "Get key failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" }))}
                                >
                                  Get it from {source.name}
                                </Button>
                              ) : null;
                            })()}
                            <Button
                              size="xs"
                              variant="ghost"
                              data-oc-account-key-remove={account.uid}
                              onClick={() => void removeAccount(account.uid, "here").catch(() => undefined)}
                            >
                              Remove
                            </Button>
                          </div>
                        </div>
                      )}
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
                );
              })
            )}
          </section>

          {Object.keys(snap.switches).length > 0 && (
            <section data-oc-accounts-switches className="space-y-1.5">
              <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Account switching</h4>
              {Object.values(snap.switches).map((sw) => {
                const account = sw.targetLabel
                  ? accountDisplayLabel(sw.targetLabel, sw.targetSuffix)
                  : "no active account";
                const scope = sw.localOnly ? "only on this machine" : "on all your machines";
                return (
                <div
                  key={sw.integrationID}
                  data-oc-accounts-switch={sw.integrationID}
                  className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 text-[11px]"
                >
                  <span className="min-w-0 text-[var(--text-base)]">
                    {providerDisplayName(sw.integrationID)} uses {account} {scope}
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
                );
              })}
            </section>
          )}
        </>
      )}
    </section>
  );
}
