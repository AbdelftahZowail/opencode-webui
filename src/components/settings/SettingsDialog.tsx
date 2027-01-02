import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ArrowLeft, Blocks, Bell, ChevronLeft, ChevronRight, Clock, Info, Network, Palette, Puzzle, ShieldCheck, Smartphone, Terminal, XIcon } from "lucide-react";
import { api } from "../../api/client";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogHeader, DialogOverlay, DialogPortal, DialogTitle } from "../ui/dialog";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { Spinner } from "../ui";
import { registerPoller } from "../../lib/scheduler";
import { useIsPhone } from "../../hooks/useIsPhone";
import { getContributions, subscribeRegistry, Target, type SettingsContribution } from "../../extensions/registry";
import { parseManifestContract, type SettingField } from "../../extensions/manifest";
import {
  registerExtensionSchema,
  resolvedExtensionSettings,
  setExtensionSetting,
  subscribeExtensionSettings,
} from "../../lib/extSettings";
import { extFileItemId, extSharedItemId } from "../../lib/sharedSettings";
import { SharedItemControls } from "./SharedSettingsSection";
import { SharedFileItemLine } from "./SharedFileItems";
import {
  getExtensionDiagnostics,
  subscribeExtensionDiagnostics,
} from "../../lib/extensionDiagnostics";
import { AccessSection } from "./AccessSection";
import { ApprovalsNotifier, ApprovalsSection } from "./ApprovalsSection";
import { AppSection } from "./AppSection";
import { AppearanceSidebarSection } from "./AppearanceSidebarSection";
import { NotificationsSection } from "./NotificationsSection";
import { LimitsSection } from "./LimitsSection";
import { PermissionSection } from "./PermissionSection";
// Side-effect imports: these sections self-register `settings.plugins`,
// `settings.shell` and `settings.appearance` (rendered through <Target>
// below), so their modules must evaluate here.
import "./PluginsSection";
import "./ShellSection";
import "./TelemetrySection";
import "./AboutSection";
import "../../theme/AppearanceSection";
// Side-effect: self-registers `settings.machines` (Settings › Machines).
import "../machines/MachinesSection";
import { Empty, SectionHeader, inputCls } from "./shared";
import { checkPlugins, loadPlugins, updatePlugins, useStore } from "../../store";

let openRequest: ((section?: string, target?: string) => void) | null = null;

export function openSettings(section?: string, target?: string) {
  let nextSection = section;
  let nextTarget = target;
  if (nextSection?.startsWith("extensions:") || nextSection?.startsWith("extensions/")) {
    nextTarget = nextSection.slice("extensions".length + 1) || undefined;
    nextSection = "extensions";
  }
  openRequest?.(nextSection, nextTarget);
}

const contentCls =
  "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 grid-rows-[auto_minmax(0,1fr)] gap-3 rounded-lg border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] p-4 text-sm text-popover-foreground duration-100 outline-none sm:max-w-3xl h-[min(84vh,660px)] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95";

/**
 * Single-row tab strip: swipe-scroll on touch, edge chevrons on desktop.
 * Chevrons render only while there is overflow in that direction.
 */
function TabRail({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const update = () => {
    const el = ref.current;
    if (!el) return;
    setMore({
      left: el.scrollLeft > 4,
      right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4,
    });
  };
  useEffect(() => {
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const nudge = (dir: 1 | -1) => ref.current?.scrollBy({ left: dir * 180, behavior: "smooth" });
  const chevCls =
    "absolute top-1/2 z-10 hidden size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-[var(--border-weak-base)] bg-[var(--surface-float-base)] text-[var(--text-weak)] shadow-sm hover:text-[var(--text-strong)] md:inline-flex";
  return (
    <div className="relative mb-2 min-w-0">
      {more.left && (
        <button
          type="button"
          aria-label="Scroll tabs left"
          onClick={() => nudge(-1)}
          className={`${chevCls} left-0.5`}
        >
          <ChevronLeft className="size-3.5" />
        </button>
      )}
      <div
        ref={ref}
        onScroll={update}
        className="no-scrollbar flex overflow-x-auto rounded-md bg-[var(--surface-base)] p-1"
      >
        <TabsList className="w-max gap-1 bg-transparent p-0 [&>*]:shrink-0">{children}</TabsList>
      </div>
      {more.right && (
        <button
          type="button"
          aria-label="Scroll tabs right"
          onClick={() => nudge(1)}
          className={`${chevCls} right-0.5`}
        >
          <ChevronRight className="size-3.5" />
        </button>
      )}
    </div>
  );
}

export function SettingsDialog() {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<string>("extensions");
  const [extensionTarget, setExtensionTarget] = useState<string | null>(null);
  // “app only shows on phone”: the App tab is phone-only — install/tile
  // controls are meaningless on a desktop browser.
  const phone = useIsPhone();
  const tabs = useMemo(
    () => [
      { id: "extensions", label: "Extensions", icon: Blocks },
      { id: "plugins", label: "Plugins", icon: Puzzle },
      { id: "notifications", label: "Notifications", icon: Bell },
      { id: "limits", label: "Limits", icon: Clock },
      { id: "security", label: "Security", icon: ShieldCheck },
      { id: "machines", label: "Machines", icon: Network },
      { id: "about", label: "About", icon: Info },
      { id: "appearance", label: "Appearance", icon: Palette },
      { id: "shell", label: "Shell", icon: Terminal },
      ...(phone ? [{ id: "app", label: "App", icon: Smartphone }] : []),
    ],
    [phone],
  );
  const valid = useMemo(() => new Set(tabs.map((t) => t.id)), [tabs]);

  useEffect(() => {
    openRequest = (section, target) => {
      setTab(section && valid.has(section) ? section : "extensions");
      setExtensionTarget(target ?? null);
      setOpen(true);
    };
    return () => {
      openRequest = null;
    };
  }, [valid]);

  // A device that switches to desktop while the phone-only tab is open must
  // not be left on a tab with no trigger.
  useEffect(() => {
    if (!valid.has(tab)) setTab("extensions");
  }, [valid, tab]);

  const openApprovals = useCallback(() => {
    setTab("security");
    setOpen(true);
  }, []);

  return (
    <>
      <ApprovalsNotifier onOpenApprovals={openApprovals} />
      <Dialog
        open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) {
          setTab("extensions");
          setExtensionTarget(null);
        }
      }}
    >
      <DialogPortal>
        <DialogOverlay className="bg-black/60" />
        <DialogPrimitive.Content data-slot="dialog-content" className={contentCls}>
          <DialogHeader className="pr-8">
            <DialogTitle>Settings</DialogTitle>
            <p className="text-xs text-[var(--text-base)]">
              Extensions · plugins · notifications · limits · security · machines · about · appearance · shell{phone ? " · app" : ""}
            </p>
          </DialogHeader>

          <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 min-w-0 flex-col">
            <TabRail>
              {tabs.map((t) => (
                <TabsTrigger key={t.id} value={t.id} className="h-7 gap-1.5 rounded px-2 text-xs">
                  <t.icon className="size-3.5" />
                  {t.label}
                </TabsTrigger>
              ))}
            </TabRail>
            <ScrollArea className="min-h-0 flex-1 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] p-3">
              <TabsContent value="extensions">
                <ExtensionsSection openExtensionID={extensionTarget} />
              </TabsContent>
              <TabsContent value="plugins">
                <PluginsTab />
              </TabsContent>
              <TabsContent value="notifications">
                <NotificationsSection />
              </TabsContent>
              <TabsContent value="limits">
                <LimitsSection />
              </TabsContent>
              <TabsContent value="security">
                <div className="space-y-4">
                  <ApprovalsSection />
                  <PermissionSection />
                  <AccessSection />
                </div>
              </TabsContent>
              <TabsContent value="machines">
                <Target id="settings.machines" />
              </TabsContent>
              <TabsContent value="about">
                <Target id="settings.about" />
              </TabsContent>
              <TabsContent value="appearance">
                <div className="space-y-4">
                  <Target id="settings.appearance" />
                  <AppearanceSidebarSection />
                </div>
              </TabsContent>
              <TabsContent value="shell">
                <Target id="settings.shell" />
              </TabsContent>
              {phone && (
                <TabsContent value="app">
                  <AppSection />
                </TabsContent>
              )}
            </ScrollArea>
          </Tabs>

          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" className="absolute top-2 right-2">
              <XIcon />
              <span className="sr-only">Close</span>
            </Button>
          </DialogClose>
        </DialogPrimitive.Content>
      </DialogPortal>
      </Dialog>
    </>
  );
}

/** One runtime (folder) extension as served by GET /api/webui/extensions. */
interface RuntimeExtensionInfo {
  id: string;
  url?: string;
  domUrl?: string;
  source?: string;
  origin?: "user" | "project" | "shipped";
  /** manifest.json display fields. */
  name?: string;
  description?: string;
  /** manifest.json `settings` — the declared schema (roadmap 5). */
  settings?: unknown;
  /** manifest.json `requires` — the checkable contract (roadmap 8). */
  requires?: unknown;
  /** manifest.json `capabilities` — declared metadata (roadmap 8). */
  capabilities?: unknown;
  /** manifest.json `disabled: true` — paused, never bundled or imported. */
  disabled?: boolean;
}

/**
 * Freshness for late/hot-swapped extension registrations — same local-counter
 * pattern as MessageItem's useRegistryVersion: the registry has no exported
 * version snapshot to read via useSyncExternalStore.
 */
function useRegistryVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribeRegistry(() => setVersion((v) => v + 1)), []);
  return version;
}

/** One control for a manifest-declared setting, bound to the per-id store. */
function SettingFieldControl({
  id,
  field,
  value,
}: {
  id: string;
  field: SettingField;
  value: unknown;
}) {
  if (field.type === "boolean") {
    return (
      <Switch
        checked={value === true}
        onCheckedChange={(checked) => setExtensionSetting(id, field.key, checked)}
      />
    );
  }
  if (field.type === "enum") {
    return (
      <select
        className={inputCls}
        value={typeof value === "string" ? value : ""}
        onChange={(e) => setExtensionSetting(id, field.key, e.target.value)}
      >
        {field.options?.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    );
  }
  if (field.type === "number") {
    return (
      <div className="w-28">
        <input
          type="number"
          className={inputCls}
          value={typeof value === "number" ? value : ""}
          min={field.min}
          max={field.max}
          step={field.step}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n)) setExtensionSetting(id, field.key, n);
          }}
        />
      </div>
    );
  }
  return (
    <input
      className={inputCls}
      value={typeof value === "string" ? value : ""}
      placeholder={field.placeholder}
      onChange={(e) => setExtensionSetting(id, field.key, e.target.value)}
    />
  );
}

/**
 * Manifest-declared settings for one extension (roadmap 5): core renders the
 * declared schema — the extension ships no settings component or storage.
 * Re-renders on value changes; writes go through the per-id settings store.
 */
function DeclaredSettingsFields({ id, rawSchema }: { id: string; rawSchema: unknown }) {
  const schema = useMemo(
    () => parseManifestContract(rawSchema, undefined).settings ?? [],
    [rawSchema],
  );
  const [, force] = useState(0);
  useEffect(() => {
    // Mirror the schema into the registry the extension reads, so ctx.settings
    // resolves the same defaults even before the browser loader syncs it.
    if (schema.length > 0) registerExtensionSchema(id, schema);
  }, [id, schema]);
  useEffect(() => subscribeExtensionSettings(id, () => force((v) => v + 1)), [id]);
  if (schema.length === 0) return null;
  const values = resolvedExtensionSettings(id);
  return (
    <div className="space-y-2">
      {schema.map((field) => (
        <div
          key={field.key}
          data-oc-ext-setting={field.key}
          className="flex items-start justify-between gap-3"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-strong)]">
              {field.title}
              {field.secret && (
                <span
                  data-oc-ext-secret
                  className="rounded-sm bg-[var(--surface-raised-strong)] px-1 py-px text-[10px] text-[var(--text-weak)]"
                >
                  secret
                </span>
              )}
            </div>
            {field.description && (
              <p className="mt-0.5 text-[11px] text-[var(--text-base)]">{field.description}</p>
            )}
            <SharedItemControls itemId={extSharedItemId(id, field.key)} />
          </div>
          <div className="shrink-0">
            <SettingFieldControl id={id} field={field} value={values[field.key]} />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Declared `requires` + live diagnostics for one extension (roadmap 8): a
 * reference that can't be satisfied is a visible, actionable line instead of a
 * silently blank spot.
 */
function ExtensionContract({ info }: { info: RuntimeExtensionInfo }) {
  const [, force] = useState(0);
  useEffect(() => subscribeExtensionDiagnostics(() => force((v) => v + 1)), []);
  const diagnostics = getExtensionDiagnostics(info.id);
  const requires = useMemo(
    () => parseManifestContract(undefined, info.requires).requires,
    [info.requires],
  );
  const bits: string[] = [];
  if (requires?.api !== undefined) bits.push(`api v${requires.api}`);
  if (requires?.targets?.length) bits.push(`targets: ${requires.targets.join(", ")}`);
  if (requires?.slots?.length) bits.push(`slots: ${requires.slots.join(", ")}`);
  if (requires?.services?.length) bits.push(`services: ${requires.services.join(", ")}`);
  if (bits.length === 0 && diagnostics.length === 0) {
    return <p className="text-[11px] text-[var(--text-base)]">No declared requirements.</p>;
  }
  return (
    <div className="space-y-1">
      {bits.length > 0 && (
        <p className="font-mono text-[10px] text-[var(--text-base)]">requires {bits.join(" · ")}</p>
      )}
      {diagnostics.map((d, i) => (
        <p key={i} className="text-[11px] text-[var(--surface-warning-strong)]">
          ⚠ {d.message}
        </p>
      ))}
    </div>
  );
}

/**
 * Settings › Plugins. Thin store-connected host so the section itself stays
 * presentational: the catalog + action state live in the store (the plugin
 * actions are side effects and belong there), and the section just renders.
 */
function PluginsTab() {
  const plugins = useStore((s) => s.plugins);
  const busy = useStore((s) => s.pluginsBusy);
  const error = useStore((s) => s.pluginsError);
  useEffect(() => {
    void loadPlugins();
  }, []);
  return (
    <Target
      id="settings.plugins"
      plugins={plugins ?? []}
      busy={busy}
      error={error}
      onCheck={(target: string | null | undefined) => void checkPlugins(target)}
      onUpdate={(targets: string[]) => void updatePlugins(targets)}
    />
  );
}

/**
 * Settings › Extensions: a quiet index (name, one-line description, origin,
 * on/off switch, chevron) with a separate detail page per extension — details,
 * contract info and its settings. Paused and settings-less extensions still get
 * a page. Deep-linkable through openSettings("extensions", id).
 */
function ExtensionsSection({ openExtensionID }: { openExtensionID?: string | null }) {
  const registryVersion = useRegistryVersion();
  const [runtime, setRuntime] = useState<RuntimeExtensionInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedID, setSelectedID] = useState<string | null>(null);

  useEffect(() => {
    if (openExtensionID) setSelectedID(openExtensionID);
  }, [openExtensionID]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch("/api/webui/extensions");
        if (!res.ok) throw new Error(String(res.status));
        const json = (await res.json()) as { data?: RuntimeExtensionInfo[] };
        if (!cancelled) setRuntime(json.data ?? []);
      } catch {
        if (!cancelled) setRuntime([]);
      }
    };
    void load();
    return registerPoller({
      name: "extensions-runtime-list",
      minInterval: 10_000,
      run: () => load(),
    });
  }, []);

  const extSettings = useMemo(() => getContributions<SettingsContribution>("settings"), [registryVersion]);

  const items = useMemo<RuntimeExtensionInfo[]>(() => {
    const list = runtime ?? [];
    const known = new Set(list.map((i) => i.id));
    const extras: RuntimeExtensionInfo[] = [];
    for (const s of extSettings) {
      if (known.has(s.id)) continue;
      known.add(s.id);
      extras.push({ id: s.id, name: s.item.title, description: s.item.description });
    }
    return [...list, ...extras];
  }, [runtime, extSettings]);

  const toggle = async (item: RuntimeExtensionInfo, enabled: boolean) => {
    setBusy(item.id);
    setActionError(null);
    try {
      const result = await api.webuiExtensionState(item.id, !enabled);
      const res = await fetch("/api/webui/extensions");
      if (res.ok) {
        const json = (await res.json()) as { data?: RuntimeExtensionInfo[] };
        setRuntime(json.data ?? []);
      }
      if (result.reload) setTimeout(() => window.location.reload(), 250);
    } catch (e: unknown) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const selectedItem = selectedID ? items.find((i) => i.id === selectedID) : undefined;

  return (
    <div className="space-y-4" data-oc-extensions>
      {actionError && (
        <p className="rounded-md border border-[var(--surface-critical-base)] bg-[var(--surface-critical-weak)] px-2.5 py-1.5 text-xs text-[var(--surface-critical-strong)]">
          {actionError}
        </p>
      )}

      {selectedID ? (
        <ExtensionDetail
          id={selectedID}
          item={selectedItem}
          loading={runtime === null}
          registryVersion={registryVersion}
          sections={extSettings.filter((s) => s.id === selectedID)}
          busy={busy === selectedID}
          onToggle={selectedItem ? (enabled) => void toggle(selectedItem, enabled) : undefined}
          canToggle={!!selectedItem?.source?.startsWith("webui-extensions:")}
          onBack={() => setSelectedID(null)}
        />
      ) : (
        <>
          <SectionHeader
            title="Extensions"
            note="one folder per extension — switch to pause, delete to uninstall"
          />
          {runtime === null ? (
            <p className="py-3 text-center text-xs text-[var(--text-base)]">Loading…</p>
          ) : items.length === 0 ? (
            <Empty>No extensions installed.</Empty>
          ) : (
            <div data-oc-ext-index className="space-y-1.5">
              {items.map((item) => {
                const canToggle = !!item.source?.startsWith("webui-extensions:");
                return (
                  <div
                    key={item.id}
                    data-oc-ext-index-row
                    data-oc-ext-id={item.id}
                    className="group relative rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] transition-colors hover:border-[var(--border-hover)] hover:bg-[var(--surface-raised-base-hover)]"
                  >
                    <div className="flex items-center gap-5 pr-3">
                    <button
                      type="button"
                      data-oc-ext-open
                      onClick={() => setSelectedID(item.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 pl-3 text-left outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            data-oc-ext-name
                            className="truncate text-[13px] font-medium text-[var(--text-strong)]"
                          >
                            {item.name ?? item.id}
                          </span>
                          {(item.origin || item.source) && (
                            <span
                              data-oc-ext-origin
                              className="shrink-0 font-mono text-[10px] text-[var(--text-base)]"
                            >
                              {item.origin ?? item.source}
                            </span>
                          )}
                          {item.disabled && (
                            <span
                              data-oc-ext-paused
                              className="shrink-0 rounded-sm bg-[var(--surface-warning-weak)] px-1 py-px text-[10px] text-[var(--surface-warning-strong)]"
                            >
                              paused
                            </span>
                          )}
                        </span>
                        <span
                          data-oc-ext-desc
                          className="mt-0.5 block truncate text-[11px] text-[var(--text-base)]"
                        >
                          {item.description ?? item.id}
                        </span>
                      </span>
                      <ChevronRight
                        data-oc-ext-chevron
                        className="size-4 shrink-0 text-[var(--text-weak)] transition-transform group-hover:translate-x-0.5"
                      />
                    </button>
                    <div className="relative z-10 flex shrink-0 items-center gap-1.5 py-2">
                      {busy === item.id && <Spinner className="size-3.5" />}
                      <Switch
                        checked={!item.disabled}
                        disabled={busy !== null || !canToggle}
                        title={canToggle ? (item.disabled ? "Enable" : "Pause") : "Not a folder extension"}
                        onCheckedChange={(checked) => void toggle(item, checked)}
                      />
                    </div>
                    </div>
                    {canToggle && (
                      <SharedFileItemLine
                        itemId={extFileItemId("extension", item.id)}
                        className="border-t border-[var(--border-weak-base)] px-3 py-1.5"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ExtensionDetail({
  id,
  item,
  loading,
  registryVersion,
  sections,
  busy,
  onToggle,
  canToggle,
  onBack,
}: {
  id: string;
  item?: RuntimeExtensionInfo;
  loading: boolean;
  registryVersion: number;
  sections: { id: string; item: SettingsContribution }[];
  busy: boolean;
  onToggle?: (enabled: boolean) => void;
  canToggle: boolean;
  onBack: () => void;
}) {
  // Esc on a detail page goes back to the index before closing the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      onBack();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onBack]);

  const parsed = useMemo(
    () => parseManifestContract(item?.settings, item?.requires),
    [item?.settings, item?.requires],
  );
  const declaredFields = parsed.settings ?? [];
  const hasSettings = declaredFields.length > 0 || sections.length > 0;

  return (
    <div data-oc-ext-page data-oc-ext-id={id} className="space-y-4">
      <button
        type="button"
        data-oc-ext-back
        onClick={onBack}
        className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-xs text-[var(--text-weak)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)]"
      >
        <ArrowLeft className="size-3.5" />
        Extensions
      </button>

      {loading && !item ? (
        <p className="py-6 text-center text-xs text-[var(--text-base)]">Loading…</p>
      ) : !item ? (
        <div className="space-y-2">
          <p className="text-xs text-[var(--text-weak)]">Extension “{id}” is not installed.</p>
          <button
            type="button"
            data-oc-ext-back
            onClick={onBack}
            className="cursor-pointer rounded-md border border-[var(--border-weak-base)] px-2 py-1 text-xs text-[var(--text-weak)] hover:text-[var(--text-strong)]"
          >
            Back to extensions
          </button>
        </div>
      ) : (
        <>
          <div data-oc-ext-details className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span data-oc-ext-name className="truncate text-[14px] font-medium text-[var(--text-strong)]">
                    {item.name ?? item.id}
                  </span>
                  <span className="truncate font-mono text-[10px] text-[var(--text-base)]">{item.id}</span>
                  {(item.origin || item.source) && (
                    <span data-oc-ext-origin className="font-mono text-[10px] text-[var(--text-base)]">
                      {item.origin ?? item.source}
                    </span>
                  )}
                  {item.disabled && (
                    <span
                      data-oc-ext-paused
                      className="rounded-sm bg-[var(--surface-warning-weak)] px-1 py-px text-[10px] text-[var(--surface-warning-strong)]"
                    >
                      paused
                    </span>
                  )}
                </div>
                {item.description && (
                  <p data-oc-ext-desc className="mt-1 text-[12px] text-[var(--text-base)]">
                    {item.description}
                  </p>
                )}
              </div>
              {onToggle && (
                <div className="flex shrink-0 items-center gap-1.5">
                  {busy && <Spinner className="size-3.5" />}
                  <Switch
                    checked={!item.disabled}
                    disabled={busy || !canToggle}
                    title={canToggle ? (item.disabled ? "Enable" : "Pause") : "Not a folder extension"}
                    onCheckedChange={onToggle}
                  />
                </div>
              )}
            </div>
          </div>

          {item.source?.startsWith("webui-extensions:") && (
            <div className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] px-3 py-2">
              <SharedFileItemLine itemId={extFileItemId("extension", item.id)} />
            </div>
          )}

          <section data-oc-ext-contract className="space-y-1.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Contract</h4>
            <ExtensionContract info={item} />
            {parsed.problems.length > 0 && (
              <div className="space-y-1">
                {parsed.problems.map((problem, i) => (
                  <p key={i} className="text-[11px] text-[var(--surface-warning-strong)]">
                    ⚠ {problem}
                  </p>
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-1.5 pt-1">
              <span className="rounded-sm border border-[var(--border-weak-base)] px-1.5 py-px font-mono text-[10px] text-[var(--text-base)]">
                {item.url ? "browser bundle" : "no browser bundle"}
              </span>
              {item.domUrl && (
                <span className="rounded-sm border border-[var(--border-weak-base)] px-1.5 py-px font-mono text-[10px] text-[var(--text-base)]">
                  DOM layer
                </span>
              )}
              {Array.isArray(item.capabilities) && item.capabilities.length > 0 && (
                <span className="rounded-sm border border-[var(--border-weak-base)] px-1.5 py-px font-mono text-[10px] text-[var(--text-base)]">
                  {item.capabilities.filter((c): c is string => typeof c === "string").join(" · ")}
                </span>
              )}
            </div>
          </section>

          <section data-oc-ext-settings className="space-y-2.5 rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-raised-base)] p-3">
            <h4 className="text-[12px] font-medium text-[var(--text-strong)]">Settings</h4>
            {hasSettings ? (
              <>
                <DeclaredSettingsFields id={item.id} rawSchema={item.settings} />
                {sections.map((section) => (
                  <SettingsSectionBoundary key={`${registryVersion}:${section.id}`} id={section.id}>
                    <div>
                      <h5 className="text-[12px] font-medium text-[var(--text-strong)]">
                        {section.item.title}
                      </h5>
                      {section.item.description && (
                        <p className="mt-0.5 text-[11px] text-[var(--text-base)]">
                          {section.item.description}
                        </p>
                      )}
                      <div className="mt-2">{section.item.render()}</div>
                    </div>
                  </SettingsSectionBoundary>
                ))}
              </>
            ) : (
              <p data-oc-ext-no-settings className="text-[11px] text-[var(--text-base)]">
                No settings for this extension.
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}

/**
 * Crash isolation per extension card's settings — one broken extension must
 * not blank the whole Extensions tab (mirrors registry TargetErrorBoundary).
 */
class SettingsSectionBoundary extends Component<
  { id: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(err: unknown) {
    console.error(`[extensions] settings section "${this.props.id}" crashed:`, err);
  }
  render() {
    if (this.state.failed) {
      return (
        <p className="rounded-md border border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2.5 py-2 text-xs text-[var(--text-weaker)]">
          This extension's settings crashed.
        </p>
      );
    }
    return this.props.children;
  }
}
