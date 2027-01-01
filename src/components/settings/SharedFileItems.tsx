import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SectionHeader } from "./shared";
import {
  installSharedFileDependencies,
  parseExtFileItemId,
  resolveSharedGoneFiles,
  scanSharedFiles,
  setSharedFilesReplaceGit,
  setSharedLocalOnly,
  useSharedFileStatus,
  useSharedFiles,
  useSharedItem,
  useSharedSettings,
  type SharedItemView,
  type SharedKnownView,
  type SharedPeerView,
  type SharedSettingsSnapshot,
} from "../../lib/sharedSettings";

function kindLabel(kind: string): string {
  if (kind === "extension") return "Extension";
  if (kind === "skill") return "Skill";
  if (kind === "plugin") return "Plugin";
  if (kind === "command") return "Command";
  if (kind === "theme") return "Theme";
  return kind;
}

function valuesDiffer(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return false;
  try {
    return JSON.stringify(a) !== JSON.stringify(b);
  } catch {
    return true;
  }
}

function knownDiffers(item: SharedItemView | undefined, known: SharedKnownView): boolean {
  const localHas = !!item && !item.deleted;
  if (known.deleted) return localHas;
  if (!localHas) return true;
  return valuesDiffer(item?.value, known.value);
}

function originLabel(snap: SharedSettingsSnapshot, origin: string | null | undefined): string | null {
  if (!origin) return null;
  if (origin === snap.selfId) return "this machine";
  return snap.peers.find((p) => p.id === origin)?.name ?? origin;
}

function diffsFor(
  snap: SharedSettingsSnapshot,
  item: SharedItemView | undefined,
  itemId: string,
): SharedPeerView[] {
  const out: SharedPeerView[] = [];
  for (const peer of snap.peers) {
    if (peer.id === snap.selfId) continue;
    const known = item?.known[peer.id];
    if (known && knownDiffers(item, known)) {
      out.push(peer);
      continue;
    }
    if (!peer.reviewed && peer.pendingReview) {
      const pending = peer.pendingReview.items.find((x) => x.id === itemId);
      if (pending) out.push(peer);
    }
  }
  return out;
}

/**
 * One quiet line per shared file item: where it came from, only-this-machine,
 * differences on other machines, not-sent list, missing requirement, needs
 * bun install (click only) and restart-needed note.
 */
export function SharedFileItemLine({
  itemId,
  className = "",
}: {
  itemId: string;
  className?: string;
}) {
  const snap = useSharedSettings();
  const item = useSharedItem(itemId);
  const status = useSharedFileStatus(itemId);
  const [installBusy, setInstallBusy] = useState(false);
  if (!item && !status) return null;
  const parsed = parseExtFileItemId(itemId);
  const kind = parsed?.kind ?? status?.kind ?? "extension";
  const name = parsed?.name ?? status?.name ?? itemId;
  const localOnly = item?.localOnly ?? status?.localOnly ?? false;
  const origin = item?.origin ?? status?.origin ?? null;
  const from = status?.originName ?? originLabel(snap, origin);
  const diffs = localOnly ? [] : diffsFor(snap, item, itemId);
  const missing = status?.missingRequirements ?? [];
  const skipped = status?.skipped ?? [];
  const error = status?.error;
  const showError =
    error &&
    !error.startsWith("tracked by Git (compare mode)") &&
    !error.startsWith("missing here:");
  const state = status?.state;
  const stateText =
    localOnly
      ? "Only this machine"
      : state === "synced"
        ? "shared"
        : state === "differs"
          ? "differs"
          : state === "missing-here"
            ? "missing here"
            : state === "deleted-remote"
              ? "deleted on the other machine"
              : state === "compare-blocked"
                ? "differs — tracked by Git (compare mode)"
                : state === "deleted-here"
                ? "gone here — waiting for your choice"
                : state === "only-this-machine"
                  ? "Only this machine"
                  : "";
  const skippedTitle = skipped.map((s) => `${s.path} (${s.reason})`).join(", ");

  async function install(): Promise<void> {
    setInstallBusy(true);
    try {
      await installSharedFileDependencies(itemId);
    } finally {
      setInstallBusy(false);
    }
  }

  return (
    <div
      data-oc-shared-file-line={itemId}
      data-oc-shared-file-state={state ?? (localOnly ? "only-this-machine" : "")}
      className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--text-weaker)] ${className}`}
    >
      <span data-oc-shared-file-name className="text-[var(--text-base)]">
        {kindLabel(kind)} {name}
      </span>
      {stateText && (
        <span data-oc-shared-file-state-label className="text-[var(--text-weak)]">
          {stateText}
        </span>
      )}
      {from && (
        <span data-oc-shared-file-origin={origin ?? ""}>from {from}</span>
      )}
      {diffs.map((peer) => (
        <span key={peer.id} data-oc-shared-file-diff={peer.id}>
          differs on {peer.name}
        </span>
      ))}
      {skipped.length > 0 && (
        <span data-oc-shared-file-skipped title={skippedTitle}>
          not sent: {skipped.length}
        </span>
      )}
      {status?.needsBunInstall && (
        <span className="inline-flex items-center gap-1">
          <span data-oc-shared-file-install-note>needs: bun install</span>
          <Button
            data-oc-shared-file-install={itemId}
            size="xs"
            variant="ghost"
            disabled={installBusy}
            onClick={() => void install()}
          >
            {installBusy ? "Installing…" : "Install"}
          </Button>
        </span>
      )}
      {missing.length > 0 && (
        <span data-oc-shared-file-missing className="text-[var(--surface-warning-strong)]">
          {kind === "plugin"
            ? `needs ${missing.join(", ")} — not placed in plugins/ yet`
            : `missing here: ${missing.join(", ")} — switched off`}
        </span>
      )}
      {status?.restartNeeded && kind === "plugin" && (
        <span data-oc-shared-file-restart>active after the next restart of OpenCode</span>
      )}
      {error && !missing.length && state === "compare-blocked" && (
        <span data-oc-shared-file-compare-note>tracked by Git — nothing written</span>
      )}
      {showError && (
        <span data-oc-shared-file-error className="text-[var(--surface-warning-strong)]">
          {error}
        </span>
      )}
      {item && (
        <label className="ml-auto inline-flex shrink-0 items-center gap-1">
          <span>Only this machine</span>
          <Switch
            size="sm"
            data-oc-shared-file-toggle={itemId}
            checked={localOnly}
            title={`Only this machine: ${kindLabel(kind)} ${name}`}
            aria-label={`Only this machine: ${kindLabel(kind)} ${name}`}
            onCheckedChange={(checked) => void setSharedLocalOnly(itemId, checked)}
          />
        </label>
      )}
    </div>
  );
}

/**
 * Settings > Machines > Shared settings control block: the one switch
 * "Share through the WebUI instead of Git", compare-mode notice, file scan
 * action and the list of shared file items.
 */
export function SharedFilesSettings() {
  const files = useSharedFiles();
  const [scanBusy, setScanBusy] = useState(false);
  const [configBusy, setConfigBusy] = useState(false);
  const [goneBusy, setGoneBusy] = useState(false);
  if (!files) return null;
  const entries = Object.values(files.entries).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    return a.name.localeCompare(b.name);
  });

  async function scan(): Promise<void> {
    setScanBusy(true);
    try {
      await scanSharedFiles();
    } finally {
      setScanBusy(false);
    }
  }

  async function answerGone(removeEverywhere: boolean): Promise<void> {
    setGoneBusy(true);
    try {
      await resolveSharedGoneFiles(removeEverywhere);
    } finally {
      setGoneBusy(false);
    }
  }

  async function toggleReplaceGit(checked: boolean): Promise<void> {
    setConfigBusy(true);
    try {
      await setSharedFilesReplaceGit(checked);
    } finally {
      setConfigBusy(false);
    }
  }

  return (
    <section data-oc-shared-files className="space-y-2">
      <SectionHeader
        title="Shared files"
        note="extensions, plugins, skills, commands and custom themes"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
        <label className="flex min-w-0 items-center gap-2 text-[11px] text-[var(--text-base)]">
          <Switch
            size="sm"
            data-oc-shared-files-replace-git
            checked={files.replaceGit}
            disabled={configBusy}
            title="Share through the WebUI instead of Git"
            aria-label="Share through the WebUI instead of Git"
            onCheckedChange={(checked) => void toggleReplaceGit(checked)}
          />
          <span>Share through the WebUI instead of Git</span>
        </label>
        <Button
          data-oc-shared-files-scan
          size="xs"
          variant="ghost"
          className="ml-auto"
          disabled={scanBusy}
          onClick={() => void scan()}
        >
          <RefreshCw className={scanBusy ? "animate-spin" : ""} />
          {scanBusy ? "Checking…" : "Check files"}
        </Button>
      </div>
      {files.gone.length > 0 && (
        <p
          data-oc-shared-files-gone
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-[11px] text-[var(--surface-warning-strong)]"
        >
          <span>
            {files.gone.length} {files.gone.length === 1 ? "item is" : "items are"} gone here:{" "}
            {files.gone.map((id) => parseExtFileItemId(id)?.name ?? id).join(", ")}. Remove everywhere,
            or only here (stays on your other machines)?
          </span>
          <Button
            data-oc-shared-files-gone-here
            size="xs"
            variant="secondary"
            disabled={goneBusy}
            onClick={() => void answerGone(false)}
          >
            Only here
          </Button>
          <Button
            data-oc-shared-files-gone-all
            size="xs"
            variant="ghost"
            disabled={goneBusy}
            onClick={() => void answerGone(true)}
          >
            Remove everywhere
          </Button>
        </p>
      )}
      {files.compareMode && !files.replaceGit && (
        <p
          data-oc-shared-files-compare
          className="rounded-md border border-[var(--surface-warning-base)] bg-[var(--surface-warning-weak)] px-2.5 py-1.5 text-[11px] text-[var(--surface-warning-strong)]"
        >
          Compare mode — Git owns tracked paths here. Changes from another machine are held back for
          tracked paths until you switch to the WebUI above; your own switches in Settings › Extensions
          keep working here as before.
        </p>
      )}
      {files.gitRepo && !files.replaceGit && (
        <p data-oc-shared-files-git className="text-[10px] text-[var(--text-weaker)]">
          Git checkout {files.gitRemote ? "with a remote" : "without a remote"} — tracked paths compare only.
          Host-only items stay only-this-machine unless you share them.
        </p>
      )}
      {entries.length === 0 ? (
        <p data-oc-shared-files-empty className="text-[11px] text-[var(--text-weaker)]">
          No shared file items yet — add an extension, plugin, skill, command or theme.
        </p>
      ) : (
        <div data-oc-shared-files-list className="space-y-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-2.5 py-2">
          {entries.map((entry) => (
            <SharedFileItemLine key={entry.id} itemId={entry.id} />
          ))}
        </div>
      )}
    </section>
  );
}
