import { useEffect, useMemo, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ChevronRight, ExternalLink, Loader2, Search, XIcon } from "lucide-react";
import type { IntegrationInfo, IntegrationMethod } from "../../api/client";
import { api } from "../../api/client";
import { Badge } from "../ui";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Dialog, DialogClose, DialogFooter, DialogHeader, DialogOverlay, DialogPortal, DialogTitle } from "../ui/dialog";
import { CopyButton, Empty, ErrorNote, SectionHeader, inputCls, useAsync } from "./shared";
import { registerPoller } from "../../lib/scheduler";
import { notify } from "../../lib/notify";
import {
  accountDisplayLabel,
  activateAccount,
  connectAccountKey,
  providerDisplayName,
  refreshAccountsEngine,
  relabelAccount,
  rememberIntegrationNames,
  removeAccount,
  requestAccountKey,
  setAccountLocalOnly,
  setSwitchLocalOnly,
  useAccounts,
  useProviderNamesRevision,
  type AccountView,
} from "../../lib/accounts";
import { AccountsSigninWarnings, AccountsSwitchNotices } from "./SharedAccountsSection";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const dialogCls =
  "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-4 text-sm text-popover-foreground duration-100 outline-none sm:max-w-md data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95";

interface AttemptTarget {
  integrationID: string;
  methodID: string;
}

type AttemptState =
  | { kind: "idle" }
  | { kind: "starting"; error?: string }
  | {
      kind: "active";
      attemptID: string;
      url?: string;
      instructions?: string;
      status: "pending" | "complete" | "failed" | "expired";
      message?: string;
    };

function useAttempt(
  target: AttemptTarget | null,
  start: (t: AttemptTarget) => Promise<{ attemptID: string; url?: string; instructions?: string }>,
  poll: (t: AttemptTarget, attemptID: string) => Promise<{ status: "pending" | "complete" | "failed" | "expired"; message?: string }>,
  onDone: () => void,
) {
  const [state, setState] = useState<AttemptState>({ kind: "idle" });
  const activeAttemptID = state.kind === "active" ? state.attemptID : null;
  const activeStatus = state.kind === "active" ? state.status : null;

  useEffect(() => {
    if (!target) {
      setState({ kind: "idle" });
      return;
    }
    let stopped = false;
    setState({ kind: "starting" });
    start(target)
      .then((a) => {
        if (stopped) return;
        setState({
          kind: "active",
          attemptID: a.attemptID,
          url: a.url,
          instructions: a.instructions,
          status: "pending",
        });
      })
      .catch((e: unknown) =>
        setState({ kind: "starting", error: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      stopped = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.integrationID, target?.methodID]);

  useEffect(() => {
    if (!target || !activeAttemptID || activeStatus !== "pending") return;
    let stopped = false;
    const tick = async () => {
      try {
        const s = await poll(target, activeAttemptID);
        if (stopped) return;
        setState((prev) =>
          prev.kind === "active" ? { ...prev, status: s.status, message: s.message } : prev,
        );
        if (s.status === "complete") onDone();
      } catch {
        /* keep polling */
      }
    };
    // OAuth attempt status: short-lived (only while an attempt pends) and
    // genuinely wants its snappy 2s cadence — still scheduler-owned.
    return registerPoller({
      name: "integration-attempt",
      minInterval: 2_000,
      run: () => tick(),
    });
  }, [target?.integrationID, target?.methodID, activeAttemptID, activeStatus]);

  return state;
}

function AttemptPanel({
  state,
  onCancel,
  label,
}: {
  state: AttemptState;
  onCancel: () => void;
  label: string;
}) {
  if (state.kind === "idle") return null;
  if (state.kind === "starting")
    return (
      <div className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2.5">
        {state.error ? (
          <ErrorNote message={state.error} />
        ) : (
          <div className="flex items-center gap-2 text-xs text-[var(--text-base)]">
            <Loader2 className="size-3.5 animate-spin" /> starting {label}…
          </div>
        )}
        <Button variant="ghost" size="xs" onClick={onCancel}>
          cancel
        </Button>
      </div>
    );
  return (
    <div className="space-y-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[var(--text-base)]">{label} attempt</span>
        <Badge tone={state.status === "complete" ? "green" : state.status === "pending" ? "amber" : "red"}>
          {state.status}
        </Badge>
      </div>
      {state.url && (
        <div className="flex items-center gap-2">
          <a
            className="min-w-0 truncate text-xs text-[var(--text-interactive-base)] underline underline-offset-2"
            href={state.url}
            target="_blank"
            rel="noreferrer"
          >
            {state.url}
          </a>
          <ExternalLink className="size-3 shrink-0 text-[var(--text-weaker)]" />
          <CopyButton text={state.url} />
        </div>
      )}
      {state.instructions && <p className="text-xs text-[var(--text-weak)]">{state.instructions}</p>}
      {state.message && <p className="text-xs text-[var(--text-weak)]">{state.message}</p>}
      {state.status === "pending" && (
        <Button variant="ghost" size="xs" onClick={onCancel}>
          cancel
        </Button>
      )}
    </div>
  );
}

function KeyDialog({
  integration,
  method,
  open,
  onClose,
  onDone,
}: {
  integration: IntegrationInfo;
  method: Extract<IntegrationMethod, { type: "key" }>;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogPortal>
        <DialogOverlay className="bg-black/60" />
        <DialogPrimitive.Content data-slot="dialog-content" className={dialogCls}>
          <DialogHeader>
            <DialogTitle>
              {integration.name} · API key
            </DialogTitle>
            <p className="text-xs text-[var(--text-weaker)]">
              {method.label ?? `Connect with an API key for ${integration.id}`}
            </p>
          </DialogHeader>
          <div className="space-y-2">
            <input
              className={inputCls}
              placeholder="API key"
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <input
              className={inputCls}
              placeholder="Label (optional)"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            {error && <ErrorNote message={error} />}
          </div>
          <DialogFooter className="rounded-b-lg">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button
              disabled={key.trim().length === 0 || busy}
              onClick={() => {
                setBusy(true);
                setError(null);
                connectAccountKey(integration.id, {
                  key: key.trim(),
                  label: label.trim() || null,
                })
                  .then(() => {
                    setKey("");
                    setLabel("");
                    onClose();
                    onDone();
                  })
                  .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "Connecting…" : "Connect"}
            </Button>
          </DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" className="absolute top-2 right-2">
              <XIcon />
              <span className="sr-only">Close</span>
            </Button>
          </DialogClose>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}

export function IntegrationsSection() {
  const { data, error, loading, refresh } = useAsync(() =>
    api.integrationList().then((r) => r.data),
  );
  const accountsSnap = useAccounts();
  useProviderNamesRevision();
  const refreshAll = () => {
    refresh();
  };
  const [open, setOpen] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // Model counts per provider come from two one-shot catalogs; a failure is
  // not an integration-list failure, so it degrades to "no counts shown".
  const models = useAsync(() => api.models());
  const providers = useAsync(() => api.providerList().then((r) => r.data));
  useEffect(() => {
    // Settings › Providers is the one surface allowed to ask the engine when
    // no machines are paired (app boot stays inert).
    void refreshAccountsEngine();
  }, []);
  useEffect(() => {
    if (data) rememberIntegrationNames(data);
    if (providers.data) rememberIntegrationNames(providers.data);
  }, [data, providers.data]);
  const [keyDialog, setKeyDialog] = useState<{
    integration: IntegrationInfo;
    method: Extract<IntegrationMethod, { type: "key" }>;
  } | null>(null);
  const [oauthTarget, setOauthTarget] = useState<AttemptTarget | null>(null);
  const [commandTarget, setCommandTarget] = useState<AttemptTarget | null>(null);

  const oauthState = useAttempt(
    oauthTarget,
    (t) =>
      api.integrationConnectOauth(t.integrationID, { methodID: t.methodID }).then((r) => ({
        attemptID: r.data.attemptID,
        url: r.data.url,
        instructions: r.data.instructions,
      })),
    (t, attemptID) => api.integrationOauthAttempt(t.integrationID, attemptID).then((r) => r.data),
    refreshAll,
  );

  const commandState = useAttempt(
    commandTarget,
    (t) =>
      api.integrationConnectCommand(t.integrationID, { methodID: t.methodID }).then((r) => ({
        attemptID: r.data.attemptID,
      })),
    (t, attemptID) => api.integrationCommandAttempt(t.integrationID, attemptID).then((r) => r.data),
    refreshAll,
  );

  // integration → provider(s) via ProviderInfo.integrationID; models per
  // integration = models whose providerID belongs to those providers.
  const modelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!models.data || !providers.data) return counts;
    const byIntegration = new Map<string, Set<string>>();
    for (const p of providers.data) {
      if (!p.integrationID) continue;
      const set = byIntegration.get(p.integrationID) ?? new Set<string>();
      set.add(p.id);
      byIntegration.set(p.integrationID, set);
    }
    for (const m of models.data) {
      for (const [integrationID, providerIDs] of byIntegration) {
        if (providerIDs.has(m.providerID))
          counts.set(integrationID, (counts.get(integrationID) ?? 0) + 1);
      }
    }
    return counts;
  }, [models.data, providers.data]);

  // Connected first, then alphabetical — stable within each group.
  const integrations = useMemo(() => {
    if (!data) return [];
    return [...data].sort((a, b) => {
      const ac = a.connections.length > 0 ? 1 : 0;
      const bc = b.connections.length > 0 ? 1 : 0;
      if (ac !== bc) return bc - ac;
      return (a.name || a.id).localeCompare(b.name || b.id);
    });
  }, [data]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? integrations.filter(
            (it) => it.name.toLowerCase().includes(q) || it.id.toLowerCase().includes(q),
          )
        : integrations,
    [integrations, q],
  );

  return (
    <div>
      <SectionHeader
        title="Providers"
        note="API keys · OAuth · CLI commands"
        onRefresh={refreshAll}
        loading={loading}
      />
      <AccountsSwitchNotices className="mb-2" />
      <AccountsSigninWarnings className="mb-2" />
      <p className="-mt-1 mb-2 text-xs text-[var(--text-weaker)]">
        An integration is how the engine authenticates to a model provider. Connect one to enable its models.
      </p>
      <div className="relative mb-2">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          className={`${inputCls} h-7 pl-7`}
          placeholder="Search integrations"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {q && (
        <p className="mb-1 px-1 text-[11px] text-[var(--text-weaker)]" aria-live="polite">
          {filtered.length} of {integrations.length}
        </p>
      )}
      {error && <ErrorNote message={error} />}
      {!error && data && data.length === 0 && <Empty>No integrations available.</Empty>}
      {!error && data && data.length > 0 && filtered.length === 0 && (
        <Empty>No integrations match “{query.trim()}”.</Empty>
      )}
      <div className="space-y-1">
        {filtered.map((it) => {
          const accountsUsable =
            accountsSnap.loaded &&
            !accountsSnap.error &&
            !accountsSnap.checking &&
            accountsSnap.engineReady;
          const keyAccounts = accountsUsable ? accountsSnap.accounts.filter((a) => a.integrationID === it.id) : [];
          const keyLabels = new Set(keyAccounts.map((a) => a.label));
          const otherConnections = it.connections.filter((c) => {
            if (c.type !== "credential") return true;
            const method = (c as { method?: unknown }).method;
            if (!accountsUsable) return true;
            if (method === "key") return false;
            return !keyLabels.has(c.label);
          });
          const sw = accountsSnap.switches[it.id];
          const hasPeers = accountsSnap.peers.length > 0;
          return (
          <div key={it.id}>
            <button
              type="button"
              className="flex w-full items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--surface-raised-base-hover)]"
              onClick={() => setOpen(open === it.id ? null : it.id)}
            >
              <div className="flex min-w-0 items-center gap-2">
                <ChevronRight
                  className={`size-3.5 shrink-0 text-[var(--text-weaker)] transition-transform ${open === it.id ? "rotate-90" : ""}`}
                />
                <span className="truncate text-[13px] text-[var(--text-strong)]">{it.name}</span>
                <span className="shrink-0 font-mono text-[11px] text-[var(--text-weaker)]">
                  {it.id}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {(modelCounts.get(it.id) ?? 0) > 0 && (
                  <span className="text-[11px] text-[var(--text-weaker)]">
                    · {modelCounts.get(it.id)} models
                  </span>
                )}
                {it.connections.length > 0 ? (
                  <Badge tone="green">
                    connected{it.connections.length > 1 ? ` · ${it.connections.length}` : ""}
                  </Badge>
                ) : (
                  <Badge>not connected</Badge>
                )}
                {it.connections.map((c, i) => (
                  <Badge key={i} tone="blue">
                    {c.type === "credential" ? c.label : c.name}
                  </Badge>
                ))}
              </div>
            </button>
            {open === it.id && (
              <div className="mt-1 ml-4 space-y-1.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-2.5">
                {keyAccounts.length > 0 && (
                  <div data-oc-accounts-integration={it.id} className="space-y-1">
                    {keyAccounts.map((account) => {
                      const foreignSource =
                        account.origin && account.origin !== accountsSnap.selfId && account.originName
                          ? { id: account.origin, name: account.originName }
                          : null;
                      const peer =
                        accountsSnap.peers.find((p) => p.localConsent && p.peerConsent && p.online) ??
                        accountsSnap.peers[0];
                      const keySource =
                        foreignSource ?? (peer ? { id: peer.id, name: peer.name } : null);
                      return (
                        <SharedAccountRow
                          key={account.uid}
                          account={account}
                          duplicate={accountsSnap.accounts.filter((a) => a.label === account.label).length > 1}
                          selfId={accountsSnap.selfId}
                          keySource={keySource}
                          onChanged={refreshAll}
                        />
                      );
                    })}
                  </div>
                )}
                {otherConnections.length === 0 && keyAccounts.length === 0 && (
                  <p className="text-xs text-[var(--text-weaker)]">No connections yet.</p>
                )}
                {otherConnections.length > 0 && (
                  <div className="space-y-1">
                    {otherConnections.map((c, i) => (
                      <div key={i} className="flex items-center gap-2 text-xs">
                        <Badge tone={c.type === "credential" ? "blue" : "neutral"}>
                          {c.type === "credential" ? "credential" : "env"}
                        </Badge>
                        <span className="font-mono text-[var(--text-base)]">
                          {c.type === "credential" ? c.label : c.name}
                        </span>
                        {c.type === "credential" && (
                          <span className="font-mono text-[10px] text-[var(--text-weaker)]">
                            {c.id}
                          </span>
                        )}
                        {c.type === "credential" && (
                          <CredentialActions credentialID={c.id} label={c.label} onChanged={refreshAll} />
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {hasPeers && (
                  <div
                    data-oc-accounts-switch-line={it.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2 py-1.5 text-[11px] text-[var(--text-base)]"
                  >
                    <span className="min-w-0">
                      Active account switches apply on paired machines by default.
                      {sw?.missing && (
                        <span data-oc-accounts-missing-switch={it.id} className="ml-1 text-[var(--surface-warning-strong)]">
                          Another machine switched to {sw.targetLabel ?? "an account"} —{" "}
                          {sw.keyMissing
                            ? "key missing on this machine; keeping this machine's active account and trying again when the key is back."
                            : "not on this machine; keeping this machine's active account."}
                        </span>
                      )}
                      {!sw?.missing && sw?.targetLabel && (
                        <span className="ml-1 text-[var(--text-weaker)]">
                          shared active: {sw.targetLabel}
                          {sw.targetSuffix ? ` ••••${sw.targetSuffix}` : ""}
                        </span>
                      )}
                    </span>
                    <label className="flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--text-weaker)]">
                      <span>Only this machine</span>
                      <Switch
                        size="sm"
                        data-oc-accounts-switch-localonly={it.id}
                        checked={sw?.localOnly ?? false}
                        onCheckedChange={(checked) => void setSwitchLocalOnly(it.id, checked)}
                      />
                    </label>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {it.methods.map((m, i) => (
                    <MethodButton
                      key={i}
                      method={m}
                      onKey={() =>
                        setKeyDialog({
                          integration: it,
                          method: m as Extract<IntegrationMethod, { type: "key" }>,
                        })
                      }
                      onOauth={() =>
                        setOauthTarget({
                          integrationID: it.id,
                          methodID: (m as Extract<IntegrationMethod, { type: "oauth" }>).id,
                        })
                      }
                      onCommand={() =>
                        setCommandTarget({
                          integrationID: it.id,
                          methodID: (m as Extract<IntegrationMethod, { type: "command" }>).id,
                        })
                      }
                    />
                  ))}
                </div>
                {oauthTarget?.integrationID === it.id && (
                  <AttemptPanel
                    state={oauthState}
                    onCancel={() => setOauthTarget(null)}
                    label="OAuth"
                  />
                )}
                {commandTarget?.integrationID === it.id && (
                  <AttemptPanel
                    state={commandState}
                    onCancel={() => setCommandTarget(null)}
                    label="Command"
                  />
                )}
              </div>
            )}
          </div>
          );
        })}
      </div>
      {keyDialog && (
        <KeyDialog
          integration={keyDialog.integration}
          method={keyDialog.method}
          open
          onClose={() => setKeyDialog(null)}
          onDone={refresh}
        />
      )}
    </div>
  );
}

function SharedAccountRow({
  account,
  duplicate,
  selfId,
  keySource,
  onChanged,
}: {
  account: AccountView;
  duplicate: boolean;
  selfId: string | null;
  keySource: { id: string; name: string } | null;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(account.label);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const label = accountDisplayLabel(account.label, account.suffix);

  const run = (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    void action()
      .then(() => {
        onChanged();
      })
      .catch((e: unknown) => notify({ title: failure, description: errMsg(e), variant: "destructive" }))
      .finally(() => setBusy(false));
  };

  if (renaming) {
    const save = () => {
      const next = draft.trim();
      if (!next || next === account.label) {
        setRenaming(false);
        setDraft(account.label);
        return;
      }
      setRenaming(false);
      run(() => relabelAccount(account.uid, next), "Rename failed");
    };
    return (
      <div data-oc-account-row={account.uid} className="flex items-center gap-2 text-xs">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") {
              setRenaming(false);
              setDraft(account.label);
            }
          }}
          autoFocus
          className={`${inputCls} h-6 w-36 px-1.5 py-0 text-[11px]`}
        />
        <button
          type="button"
          disabled={busy}
          className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] hover:text-[var(--text-strong)] disabled:opacity-50"
          onClick={save}
        >
          save
        </button>
      </div>
    );
  }

  return (
    <div data-oc-account-row={account.uid} className="flex flex-wrap items-center gap-1.5 text-xs">
      <Badge tone={account.active ? "green" : "blue"}>{account.active ? "active" : "key"}</Badge>
      <span data-oc-account-label className="font-mono text-[var(--text-base)]">
        {label}
      </span>
      <span className="text-[10px] text-[var(--text-weaker)]">{providerDisplayName(account.integrationID)}</span>
      {account.keyMissing && (
        <>
          <span data-oc-account-key-missing={account.uid} className="text-[10px] text-[var(--surface-warning-strong)]">
            key missing on this machine
          </span>
          {keySource ? (
            <button
              type="button"
              data-oc-account-get-key={account.uid}
              disabled={busy}
              className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-base)] transition-colors hover:bg-[var(--surface-raised-base-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
              onClick={() => run(() => requestAccountKey(account.uid, keySource.id), "Get key failed")}
            >
              Get it from {keySource.name}
            </button>
          ) : null}
          <button
            type="button"
            data-oc-account-key-remove={account.uid}
            disabled={busy}
            className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:text-[var(--text-strong)] disabled:opacity-50"
            onClick={() => run(() => removeAccount(account.uid, "here"), "Remove failed")}
          >
            Remove
          </button>
        </>
      )}
      {(account.origin !== selfId || duplicate) && (
        <span data-oc-account-origin={account.uid} className="text-[10px] text-[var(--text-weaker)]">
          {account.origin !== selfId ? `added on ${account.originName ?? "another machine"}` : "this machine"}
        </span>
      )}
      <button
        type="button"
        data-oc-account-activate={account.uid}
        disabled={busy || account.active || !!account.keyMissing}
        title={account.keyMissing ? "key missing on this machine" : "Switch active account (applies on all paired machines)"}
        className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:bg-[var(--surface-raised-base-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
        onClick={() => run(() => activateAccount(account.uid), "Activate failed")}
      >
        {busy ? "…" : "activate"}
      </button>
      <button
        type="button"
        disabled={busy}
        className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:bg-[var(--surface-raised-base-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
        onClick={() => {
          setDraft(account.label);
          setRenaming(true);
        }}
      >
        rename
      </button>
      <label className="flex items-center gap-1 text-[10px] text-[var(--text-weaker)]">
        <span>Only this machine</span>
        <Switch
          size="sm"
          data-oc-account-localonly={account.uid}
          checked={account.localOnly}
          onCheckedChange={(checked) => run(() => setAccountLocalOnly(account.uid, checked), "Share toggle failed")}
        />
      </label>
      {confirmRemove ? (
        <span className="flex items-center gap-1" data-oc-account-remove-confirm={account.uid}>
          <button
            type="button"
            data-oc-account-remove-here={account.uid}
            disabled={busy}
            className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] hover:text-[var(--text-strong)] disabled:opacity-50"
            onClick={() => run(() => removeAccount(account.uid, "here"), "Remove failed")}
          >
            Remove here
          </button>
          <button
            type="button"
            data-oc-account-remove-everywhere={account.uid}
            disabled={busy}
            className="rounded border border-[var(--surface-critical-base)] px-1.5 py-0.5 text-[10px] text-[var(--surface-critical-strong)] disabled:opacity-50"
            onClick={() => run(() => removeAccount(account.uid, "everywhere"), "Remove failed")}
          >
            Remove everywhere
          </button>
          <button
            type="button"
            disabled={busy}
            className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] disabled:opacity-50"
            onClick={() => setConfirmRemove(false)}
          >
            Cancel
          </button>
        </span>
      ) : (
        <button
          type="button"
          data-oc-account-remove={account.uid}
          disabled={busy}
          title="Remove this credential"
          className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:text-[var(--surface-critical-strong)] disabled:opacity-50"
          onClick={() => setConfirmRemove(true)}
        >
          remove
        </button>
      )}
    </div>
  );
}

/**
 * A stored credential's actions: activate, relabel, remove. Local busy state
 * (the section's list is refreshed on success) keeps it independent of the
 * surrounding integration row.
 */
function CredentialActions({
  credentialID,
  label,
  onChanged,
}: {
  credentialID: string;
  label: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(label);

  const run = (action: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    void action()
      .then(onChanged)
      .catch((e: unknown) => notify({ title: failure, description: errMsg(e), variant: "destructive" }))
      .finally(() => setBusy(false));
  };

  if (renaming) {
    const save = () => {
      const next = draft.trim();
      if (!next || next === label) {
        setRenaming(false);
        setDraft(label);
        return;
      }
      setRenaming(false);
      run(() => api.credentialPatch(credentialID, next), "Rename failed");
    };
    return (
      <span className="flex items-center gap-1">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") {
              setRenaming(false);
              setDraft(label);
            }
          }}
          autoFocus
          className={`${inputCls} h-6 w-36 px-1.5 py-0 text-[11px]`}
        />
        <button
          type="button"
          disabled={busy}
          className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:text-[var(--text-strong)] disabled:opacity-50"
          onClick={save}
        >
          save
        </button>
      </span>
    );
  }

  return (
    <span className="flex items-center gap-1">
      <button
        type="button"
        disabled={busy}
        className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:bg-[var(--surface-raised-base-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
        onClick={() => run(() => api.credentialActivate(credentialID), "Activate failed")}
      >
        {busy ? "…" : "activate"}
      </button>
      <button
        type="button"
        disabled={busy}
        className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:bg-[var(--surface-raised-base-hover)] hover:text-[var(--text-strong)] disabled:opacity-50"
        onClick={() => {
          setDraft(label);
          setRenaming(true);
        }}
      >
        rename
      </button>
      <button
        type="button"
        disabled={busy}
        title="Remove this credential"
        className="rounded border border-[var(--border-weak-base)] px-1.5 py-0.5 text-[10px] text-[var(--text-weak)] transition-colors hover:text-[var(--surface-critical-strong)] disabled:opacity-50"
        onClick={() => run(() => api.credentialDelete(credentialID), "Delete failed")}
      >
        remove
      </button>
    </span>
  );
}

function MethodButton({
  method,
  onKey,
  onOauth,
  onCommand,
}: {
  method: IntegrationMethod;
  onKey: () => void;
  onOauth: () => void;
  onCommand: () => void;
}) {
  const label =
    method.type === "env" ? `env: ${method.names.join(", ")}` : method.label ?? method.type;
  if (method.type === "env") {
    return (
      <Button size="xs" variant="outline" disabled title="Configured via environment variables">
        {label}
      </Button>
    );
  }
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={method.type === "key" ? onKey : method.type === "oauth" ? onOauth : onCommand}
    >
      {label}
    </Button>
  );
}
