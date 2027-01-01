import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { timeAgo } from "../ui";
import { ErrorNote, SectionHeader } from "./shared";
import {
  accountDisplayLabel,
  agreeAccounts,
  providerDisplayName,
  setAccountLocalOnly,
  useAccountProviderNames,
  useAccounts,
} from "../../lib/accounts";
import {
  deleteSharedItem,
  formatSharedValue,
  hasPairedSharedPeer,
  isEngineItemId,
  isOpaqueSharedItem,
  isSecretSharedItem,
  isSharedItemId,
  parseExtEnabledItemId,
  parseExtFileItemId,
  parseExtKvItemId,
  parseExtSharedItemId,
  restoreSharedBackup,
  reviewSharedSettings,
  setSharedItem,
  setSharedLocalOnly,
  syncSharedSettingsNow,
  useSharedCompat,
  useSharedItem,
  useSharedKnownValue,
  useSharedSettings,
  type SharedApplyStatus,
  type SharedItemView,
  type SharedKnownView,
  type SharedPeerView,
  type SharedPendingReviewItem,
  type SharedSettingsSnapshot,
} from "../../lib/sharedSettings";
import { SharedFilesSettings } from "./SharedFileItems";
import { SharedEngineSettings, engineItemLabel } from "./SharedEngineItems";

const ITEM_LABELS: Record<string, string> = {
  "pref.showReasoning": "Show thinking",
  "pref.showToolDetails": "Show tool details",
  "pref.showTimestamps": "Show timestamps",
  "pref.streamMode": "Response streaming",
  "pref.autoAcceptPermissions": "Auto-accept permissions",
  "pref.permissionFullscreen": "Permission prompts full-screen",
  "pref.diffWrap": "Wrap diff lines",
  "pref.attention.enabled": "Enable attention",
  "pref.attention.notifications": "OS notifications",
  "pref.attention.sound": "Sound",
  "pref.attention.volume": "Volume",
  "theme.id": "Theme",
  "theme.mode": "Theme mode",
  "sidebar.layout": "Sidebar layout",
  "sidebar.autoSettleDays": "Auto-settle after",
};

const FILE_KIND_LABELS: Record<string, string> = {
  extension: "Extension",
  skill: "Skill",
  plugin: "Plugin",
  command: "Command",
  theme: "Theme",
};

function itemLabel(id: string): string {
  const label = ITEM_LABELS[id];
  if (label) return label;
  const ext = parseExtSharedItemId(id);
  if (ext) return `${ext.extId} · ${ext.key}`;
  const file = parseExtFileItemId(id);
  if (file) return `${FILE_KIND_LABELS[file.kind] ?? file.kind}: ${file.name}`;
  const enabled = parseExtEnabledItemId(id);
  if (enabled) return `Extension on/off: ${enabled.extId}`;
  const kv = parseExtKvItemId(id);
  if (kv) return `${kv.extId} · ${kv.key}`;
  if (isEngineItemId(id)) return engineItemLabel(id);
  return id;
}

function isAccountItemId(id: string): boolean {
  return id.startsWith("account.") || id.startsWith("accountactive.");
}

function reviewItemLabel(id: string): string {
  if (id.startsWith("accountactive.")) return id.slice("accountactive.".length) + " active account";
  if (id.startsWith("account.")) return "Key account";
  return itemLabel(id);
}

function compatText(status: SharedApplyStatus | null): string | null {
  if (status === "missing-theme") return "theme not installed here";
  if (status === "missing-extension") return "extension not installed here";
  if (status === "incompatible") return "incompatible value — not applied here";
  if (status === "newer-version") return "from a newer app version — not applied here";
  return null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function statusLabel(peer: SharedPeerView): string {
  if (peer.status === "ok") return "synced";
  if (peer.status === "offline") return "offline";
  if (peer.status === "unencrypted") return `Not sharing with ${peer.name} — the link is not encrypted`;
  if (peer.status === "unsupported") return "This machine's web UI does not support settings sharing";
  if (peer.status === "needs review") return "needs review";
  if (peer.status.startsWith("clock wrong on ")) return peer.status;
  return peer.status;
}

function knownDiffers(item: SharedItemView | undefined, known: SharedKnownView): boolean {
  const localHas = !!item && !item.deleted;
  if (known.deleted) return localHas;
  if (!localHas) return true;
  if (known.opaque) return known.valueSame === false;
  return !deepEqual(item?.value, known.value);
}

function pendingDiffers(item: SharedItemView | undefined, remote: SharedPendingReviewItem): boolean {
  const localHas = !!item && !item.deleted;
  if (remote.deleted) return localHas;
  if (!localHas) return true;
  if (remote.opaque) return remote.valueSame === false;
  return !deepEqual(item?.value, remote.value);
}

function peerKnownDiffs(
  item: SharedItemView | undefined,
  snap: SharedSettingsSnapshot,
): Array<{ peer: SharedPeerView; known: SharedKnownView }> {
  const out: Array<{ peer: SharedPeerView; known: SharedKnownView }> = [];
  for (const peer of snap.peers) {
    if (peer.id === snap.selfId) continue;
    const known = item?.known[peer.id];
    if (!known) continue;
    if (!knownDiffers(item, known)) continue;
    out.push({ peer, known });
  }
  return out;
}

function peerPendingDiffs(
  id: string,
  item: SharedItemView | undefined,
  snap: SharedSettingsSnapshot,
): Array<{ peer: SharedPeerView; remote: SharedPendingReviewItem }> {
  const out: Array<{ peer: SharedPeerView; remote: SharedPendingReviewItem }> = [];
  for (const peer of snap.peers) {
    if (peer.reviewed || !peer.pendingReview) continue;
    for (const remote of peer.pendingReview.items) {
      if (remote.id !== id) continue;
      if (item?.localOnly) continue;
      if (!pendingDiffers(item, remote)) continue;
      out.push({ peer, remote });
    }
  }
  return out;
}

/**
 * Compact controls under one shared setting row: "Only this machine" switch,
 * difference lines from paired machines, and a missing/incompatible note.
 * Renders nothing until at least one direct peer is paired.
 */
export function SharedItemControls({
  itemId,
  className = "",
}: {
  itemId: string;
  className?: string;
}) {
  const snap = useSharedSettings();
  const item = useSharedItem(itemId);
  const compat = useSharedCompat(itemId);
  if (!hasPairedSharedPeer(snap)) return null;
  const localOnly = item?.localOnly ?? false;
  const knownDiffs = localOnly ? [] : peerKnownDiffs(item, snap);
  const pendingDiffs = localOnly ? [] : peerPendingDiffs(itemId, item, snap);
  const compatNote = compatText(compat);
  const label = itemLabel(itemId);

  const useKnown = (known: SharedKnownView, peerId: string) => {
    if (known.deleted) void deleteSharedItem(itemId);
    else if (isOpaqueSharedItem(itemId)) void useSharedKnownValue(itemId, peerId);
    else void setSharedItem(itemId, known.value);
  };

  return (
    <div data-oc-shared-controls={itemId} className={`mt-1.5 space-y-1 ${className}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-[var(--text-weaker)]">
        <span>Only this machine</span>
        <Switch
          size="sm"
          data-oc-shared-toggle={itemId}
          checked={localOnly}
          title={`Only this machine: ${label}`}
          aria-label={`Only this machine: ${label}`}
          onCheckedChange={(checked) => void setSharedLocalOnly(itemId, checked)}
        />
        {localOnly && (
          <span
            data-oc-shared-localonly={itemId}
            className="rounded-sm bg-[var(--surface-raised-strong)] px-1 py-px text-[10px] text-[var(--text-weak)]"
          >
            Only this machine
          </span>
        )}
      </div>
      {!localOnly &&
        knownDiffs.map(({ peer, known }) => (
          <div
            key={peer.id}
            data-oc-shared-diff={itemId}
            data-oc-shared-diff-peer={peer.id}
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--text-weak)]"
          >
            <span>
              Differs on {peer.name}
              {!peer.online && known.updatedAt > 0 ? ` (last seen ${timeAgo(known.updatedAt)})` : ""}:{" "}
              <span className="text-[var(--text-base)]">
                {formatSharedValue(
                  itemId,
                  known.value,
                  known.deleted,
                  { value: item?.value, deleted: item?.deleted ?? true },
                  known,
                )}
              </span>
            </span>
            <button
              type="button"
              data-oc-shared-use-remote={itemId}
              data-oc-shared-use-peer={peer.id}
              onClick={() => useKnown(known, peer.id)}
              className="cursor-pointer rounded-sm border border-[var(--border-weak-base)] px-1.5 py-px text-[10px] text-[var(--text-base)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-strong)]"
            >
              Use {peer.name}'s value
            </button>
          </div>
        ))}
      {!localOnly &&
        pendingDiffs.map(({ peer, remote }) => (
          <div
            key={peer.id}
            data-oc-shared-diff={itemId}
            data-oc-shared-pending={peer.id}
            className="text-[10px] text-[var(--text-weak)]"
          >
            Review pending with {peer.name}:{" "}
            <span className="text-[var(--text-base)]">
              {formatSharedValue(
                itemId,
                remote.value,
                remote.deleted,
                { value: item?.value, deleted: item?.deleted ?? true },
                remote,
              )}
            </span>{" "}
            — review in Settings › Machines
          </div>
        ))}
      {compatNote && (
        <div
          data-oc-shared-compat={itemId}
          className="rounded-sm border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-1.5 py-px text-[10px] text-[var(--surface-warning-strong)]"
        >
          {compatNote}
        </div>
      )}
    </div>
  );
}

type GlobalChoice = "local" | "remote" | "local-only" | "newest";

/**
 * Settings › Machines › Shared settings: peer status, first-pairing review,
 * backups and the fallback table of every shared item.
 */
export function SharedSettingsSection({ embedded = false }: { embedded?: boolean } = {}) {
  const snap = useSharedSettings();
  const accountsSnap = useAccounts();
  useAccountProviderNames();
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [reviewChoice, setReviewChoice] = useState<Record<string, GlobalChoice>>({});
  const [reviewExpanded, setReviewExpanded] = useState<Record<string, boolean>>({});
  const [restoreBusy, setRestoreBusy] = useState<string | null>(null);

  const selfName = "this machine";
  const nameOf = (id: string): string => {
    if (id === snap.selfId) return selfName;
    const peer = snap.peers.find((p) => p.id === id);
    if (peer) return peer.name;
    return id.length > 14 ? `${id.slice(0, 12)}…` : id;
  };

  const pendingPeers = snap.peers.filter(
    (p) => !p.reviewed && p.pendingReview,
  );

  const ids = [
    ...Object.keys(ITEM_LABELS),
    ...Object.keys(snap.items)
      .filter((id) => !ITEM_LABELS[id] && !isAccountItemId(id))
      .sort(),
  ];
  const backupItems = Object.entries(snap.items).filter(
    ([id, item]) => item.backups.length > 0 && !isAccountItemId(id),
  );

  async function doSync(peerId: string): Promise<void> {
    setSyncBusy(peerId);
    try {
      await syncSharedSettingsNow(peerId);
    } finally {
      setSyncBusy(null);
    }
  }

  async function applyReview(peer: SharedPeerView): Promise<void> {
    const choice = reviewChoice[peer.id] ?? "newest";
    setReviewBusy(peer.id);
    try {
      const ok = await reviewSharedSettings(peer.id, [], choice);
      if (ok) {
        await agreeAccounts(peer.id).catch(() => undefined);
        setReviewExpanded((prev) => ({ ...prev, [peer.id]: false }));
      }
    } finally {
      setReviewBusy(null);
    }
  }

  async function restore(id: string, index: number): Promise<void> {
    const key = `${id}:${index}`;
    setRestoreBusy(key);
    try {
      await restoreSharedBackup(id, index);
    } finally {
      setRestoreBusy(null);
    }
  }

  return (
    <section data-oc-shared-settings className="space-y-3">
      {!embedded && (
        <SectionHeader
          title="Shared settings"
          note="appearance, notifications, permissions, sidebar and extension settings"
        />
      )}
      {snap.error && <ErrorNote message={snap.error} />}
      {snap.notice && (
        <div
          data-oc-shared-notice
          className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2 text-[11px] text-[var(--surface-warning-strong)]"
        >
          {snap.notice}
        </div>
      )}
      {snap.loaded && <SharedFilesSettings />}
      {snap.loaded && <SharedEngineSettings />}
      {!snap.loaded ? (
        <p className="text-xs text-[var(--text-weaker)]">Loading shared settings…</p>
      ) : snap.peers.length === 0 ? (
        <p
          data-oc-shared-no-peers
          className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2 text-[11px] text-[var(--text-base)]"
        >
          Pair a machine to share settings
        </p>
      ) : (
        <>
          <section data-oc-shared-peers className="space-y-1.5">
            {snap.peers.map((peer) => (
              <div
                key={peer.id}
                data-oc-shared-peer={peer.id}
                data-oc-shared-status={peer.status}
                className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-[13px] font-medium text-[var(--text-strong)]">{peer.name}</span>
                  <span
                    className={`rounded-sm px-1 py-px text-[10px] ${
                      peer.status === "ok"
                        ? "bg-[var(--surface-success-weak)] text-[var(--surface-success-strong)]"
                        : peer.status === "offline" || peer.status === "unencrypted" || peer.status.startsWith("clock wrong") || peer.status === "the clocks differ"
                          ? "bg-[var(--surface-warning-weak)] text-[var(--surface-warning-strong)]"
                          : "bg-[var(--surface-base)] text-[var(--text-weak)]"
                    }`}
                  >
                    {statusLabel(peer)}
                  </span>
                  {peer.encrypted && (
                    <span className="text-[10px] text-[var(--text-weaker)]">encrypted</span>
                  )}
                  {peer.lastSyncAt && (
                    <span
                      data-oc-shared-last-sync
                      className="text-[10px] text-[var(--text-weaker)]"
                    >
                      last sync {timeAgo(peer.lastSyncAt)}
                    </span>
                  )}
                  <Button
                    data-oc-shared-sync-now={peer.id}
                    size="xs"
                    variant="ghost"
                    className="ml-auto"
                    disabled={!peer.online || syncBusy === peer.id}
                    onClick={() => void doSync(peer.id)}
                  >
                    <RefreshCw className={syncBusy === peer.id ? "animate-spin" : ""} />
                    {syncBusy === peer.id ? "Syncing…" : "Sync now"}
                  </Button>
                </div>
              </div>
            ))}
          </section>

          {pendingPeers.map((peer) => {
            const pending = peer.pendingReview!;
            const choice = reviewChoice[peer.id] ?? "newest";
            const expanded = reviewExpanded[peer.id] === true;
            const remoteById = new Map<string, SharedPendingReviewItem>();
            for (const it of pending.items) remoteById.set(it.id, it);
            const listed = [...remoteById.keys()]
              .filter((id) => snap.items[id]?.localOnly !== true)
              .sort();
            const settingsIds = listed.filter((id) => !isAccountItemId(id) && !id.startsWith("ext."));
            const accountIds = listed.filter((id) => isAccountItemId(id));
            const extIds = listed.filter((id) => id.startsWith("ext."));
            return (
              <section
                key={peer.id}
                data-oc-shared-review={peer.id}
                className="space-y-2 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-2"
              >
                <div className="text-[12px] font-medium text-[var(--text-strong)]">
                  Review sharing with {peer.name}
                </div>
                <p className="text-[11px] text-[var(--text-base)]">
                  One OK covers settings and API keys. Nothing is applied until you press Apply; old values are
                  kept in backups. Keys are copied to {peer.name}'s own engine only over the encrypted link after
                  both machines apply.
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { value: "local" as const, label: "Use this machine's" },
                      { value: "remote" as const, label: `Use ${peer.name}'s` },
                      { value: "newest" as const, label: "Newest" },
                    ]
                  ).map((opt) => (
                    <Button
                      key={opt.value}
                      data-oc-shared-review-choice={opt.value}
                      data-oc-shared-review-for={peer.id}
                      size="xs"
                      variant={choice === opt.value ? "secondary" : "ghost"}
                      aria-pressed={choice === opt.value}
                      onClick={() =>
                        setReviewChoice((prev) => ({ ...prev, [peer.id]: opt.value }))
                      }
                    >
                      {opt.label}
                    </Button>
                  ))}
                  <Button
                    data-oc-shared-review-apply={peer.id}
                    size="xs"
                    disabled={reviewBusy === peer.id}
                    onClick={() => void applyReview(peer)}
                  >
                    {reviewBusy === peer.id ? "Applying…" : "Apply"}
                  </Button>
                  <Button
                    data-oc-shared-review-list={peer.id}
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setReviewExpanded((prev) => ({ ...prev, [peer.id]: !expanded }))
                    }
                  >
                    {expanded ? "Hide items" : `Show items (${pending.items.length})`}
                  </Button>
                </div>

                <div
                  data-oc-review-section="accounts"
                  className="space-y-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2 py-1.5"
                >
                  <div className="text-[11px] font-medium text-[var(--text-strong)]">Accounts</div>
                  <p className="text-[10px] text-[var(--text-weak)]">
                    API keys on this machine: each can stay only here. The key itself is sent over the
                    encrypted link after both machines press Apply.
                  </p>
                  {accountsSnap.accounts.length === 0 ? (
                    <p className="text-[10px] text-[var(--text-weaker)]">No key accounts on this machine yet.</p>
                  ) : (
                    accountsSnap.accounts.map((account) => (
                      <div
                        key={account.uid}
                        data-oc-review-account={account.uid}
                        className="flex items-center justify-between gap-2 text-[11px]"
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
                            data-oc-review-account-local-only={account.uid}
                            checked={account.localOnly}
                            onCheckedChange={(checked) => void setAccountLocalOnly(account.uid, checked)}
                          />
                        </label>
                      </div>
                    ))
                  )}
                  {accountsSnap.removedAccounts.map((r) => (
                    <div key={r.uid} data-oc-review-account-removed={r.uid} className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="min-w-0 truncate text-[var(--text-weak)]">
                        {accountDisplayLabel(r.label, r.suffix)}
                        <span className="ml-1 text-[10px] text-[var(--text-weaker)]">
                          removed here on {new Date(r.removedAt).toLocaleDateString()}
                        </span>
                      </span>
                      <Switch size="sm" checked={false} disabled aria-label="Removed account stays off" />
                    </div>
                  ))}
                </div>

                {expanded && (
                  <div data-oc-shared-review-items={peer.id} className="space-y-2 border-t border-[var(--border-weak-base)] pt-1.5">
                    {[
                      { key: "settings", title: "Settings", ids: settingsIds },
                      { key: "accounts", title: "Accounts from " + peer.name, ids: accountIds },
                      { key: "extensions", title: "Extensions", ids: extIds },
                    ].map((section) => (
                      <div key={section.key} data-oc-review-section={section.key} className="space-y-1">
                        <div className="text-[10px] font-medium text-[var(--text-weak)]">{section.title}</div>
                        {section.ids.length === 0 ? (
                          <div className="text-[10px] text-[var(--text-weaker)]">No items</div>
                        ) : (
                          section.ids.map((id) => {
                            const local = snap.items[id];
                            const remote = remoteById.get(id);
                            const secret = isSecretSharedItem(id);
                            const remoteMeta = remote && typeof remote.value === "object" && remote.value
                              ? (remote.value as Record<string, unknown>)
                              : null;
                            const remoteLabel =
                              !secret && typeof remoteMeta?.label === "string"
                                ? `${remoteMeta.label}${typeof remoteMeta.suffix === "string" && remoteMeta.suffix ? ` ••••${remoteMeta.suffix}` : ""}`
                                : !secret && remote && typeof remote.value === "string"
                                  ? remote.value
                                  : null;
                            const sameFlag = typeof remote?.valueSame === "boolean" ? remote.valueSame : undefined;
                            const localCompare = remote
                              ? { value: remote.value, deleted: remote.deleted, ...(sameFlag !== undefined ? { same: sameFlag } : {}) }
                              : { deleted: true };
                            const remoteCompare = local && !local.localOnly
                              ? { value: local.value, deleted: local.deleted, ...(sameFlag !== undefined ? { same: sameFlag } : {}) }
                              : { deleted: true };
                            return (
                              <div
                                key={id}
                                data-oc-shared-review-item={id}
                                className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2 text-[10px]"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-[var(--text-strong)]">{reviewItemLabel(id)}</div>
                                  <div className="truncate text-[var(--text-base)]">
                                    {selfName}:{" "}
                                    {local && !local.localOnly
                                      ? formatSharedValue(id, local.value, local.deleted, localCompare, local)
                                      : "Not set here"}
                                  </div>
                                </div>
                                <div className="min-w-0">
                                  <div className="truncate text-[var(--text-base)]">
                                    {peer.name}:{" "}
                                    {remote
                                      ? remoteLabel ?? formatSharedValue(id, remote.value, remote.deleted, remoteCompare, remote)
                                      : "Not set"}
                                  </div>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}

          {backupItems.length > 0 && (
            <section data-oc-shared-backups className="space-y-1.5">
              <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Backups</h4>
              {backupItems.map(([id, item]) => (
                <div
                  key={id}
                  data-oc-shared-backups-item={id}
                  className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
                >
                  <div className="text-[12px] font-medium text-[var(--text-strong)]">{itemLabel(id)}</div>
                  <div className="mt-1 space-y-1">
                    {item.backups.map((backup, index) => {
                      const key = `${id}:${index}`;
                      const label = formatSharedValue(id, backup.value, backup.deleted, {
                        value: item?.value,
                        deleted: item?.deleted ?? true,
                        ...(typeof backup.valueSame === "boolean" ? { same: backup.valueSame } : {}),
                      }, backup);
                      return (
                        <div key={index} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--text-base)]">
                          <span>
                            Restore {label} · {backup.updatedAt > 0 ? new Date(backup.updatedAt).toLocaleString() : "unknown date"} ·{" "}
                            {nameOf(backup.origin)}
                          </span>
                          <Button
                            data-oc-shared-restore={id}
                            data-oc-shared-restore-index={index}
                            size="xs"
                            variant="ghost"
                            disabled={restoreBusy === key}
                            onClick={() => void restore(id, index)}
                          >
                            {restoreBusy === key ? "Restoring…" : "Restore"}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </section>
          )}

          <section data-oc-shared-table className="space-y-1.5">
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">All shared settings</h4>
            {ids.map((id) => {
              const item = snap.items[id];
              const localOnly = item?.localOnly ?? false;
              const compat = snap.compat[id] ?? null;
              const note = compatText(compat);
              const unknown = !isSharedItemId(id);
              return (
                <div
                  key={id}
                  data-oc-shared-row={id}
                  className="flex items-start justify-between gap-3 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12px] text-[var(--text-strong)]">{itemLabel(id)}</span>
                      <code className="font-mono text-[9px] text-[var(--text-weaker)]">{id}</code>
                      {localOnly && (
                        <span
                          data-oc-shared-localonly={id}
                          className="rounded-sm bg-[var(--surface-raised-strong)] px-1 py-px text-[10px] text-[var(--text-weak)]"
                        >
                          Only this machine
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--text-base)]">
                      {item && !item.deleted
                        ? formatSharedValue(id, item.value, false, undefined, item)
                        : "Not set (local default)"}
                    </div>
                    {item && item.origin && (
                      <div data-oc-shared-origin={id} className="mt-0.5 text-[10px] text-[var(--text-weaker)]">
                        {item.deleted ? "Deleted" : "From"} {nameOf(item.origin)}
                      </div>
                    )}
                    {note && (
                      <div
                        data-oc-shared-compat={id}
                        className="mt-1 text-[10px] text-[var(--surface-warning-strong)]"
                      >
                        {note}
                      </div>
                    )}
                    {id === "pref.autoAcceptPermissions" && item && !item.deleted && item.value === true && (
                      <div
                        data-oc-shared-auto-accept-warning
                        className="mt-1 rounded-sm border border-[var(--surface-critical-base)] bg-[var(--surface-critical-weak)] px-1.5 py-0.5 text-[10px] text-[var(--surface-critical-strong)]"
                      >
                        {item.localOnly
                          ? "On only on this machine."
                          : "On and shared — paired machines show auto-accept as on and accept permission requests too."}
                      </div>
                    )}
                  </div>
                  {unknown ? (
                    <Button
                      data-oc-shared-remove={id}
                      size="xs"
                      variant="ghost"
                      onClick={() => void deleteSharedItem(id)}
                    >
                      Remove
                    </Button>
                  ) : (
                    <label className="flex shrink-0 items-center gap-1.5 text-[10px] text-[var(--text-weaker)]">
                      <span>Only this machine</span>
                      <Switch
                        size="sm"
                        data-oc-shared-toggle={id}
                        data-oc-shared-table-toggle={id}
                        checked={localOnly}
                        title={`Only this machine: ${itemLabel(id)}`}
                        aria-label={`Only this machine: ${itemLabel(id)}`}
                        onCheckedChange={(checked) => void setSharedLocalOnly(id, checked)}
                      />
                    </label>
                  )}
                </div>
              );
            })}
          </section>
        </>
      )}
    </section>
  );
}
