import { lazy, StrictMode, Suspense, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { TooltipProvider } from "./components/ui/tooltip";
import "./styles.css";
import { startStore } from "./store";
import "../webui-extensions";
// First-screen targets execute before <Target> renders (autoRegister lives in
// the component modules; App references them by target id). Secondary targets
// register a lazy renderer here at boot and load the implementation chunk on
// demand (or on idle prefetch), so registration always exists at boot.
import "./components/Sidebar";
import "./components/Conversation";
import "./components/Composer";
import "./components/MessageItem";
import "./components/ToolCard";
import "./components/SessionTabs";
import "./components/SessionPins";
import "./components/ReconnectOverlay";
import { autoRegister } from "./extensions/registry";
import { log } from "./lib/log";
import { hasCoarsePointer } from "./lib/platform";
import { registerServiceWorker, startLiveTile } from "./lib/pwa";
import { ensureMcpStatus } from "./lib/mcpStatus";
import { installExtensionBridge } from "./lib/extensionApi";
import { startRuntimeExtensions } from "./lib/runtimeExtensions";
import { loadCustomThemes } from "./lib/themeFiles";
import { startAttention } from "./lib/attention";
import { startSharedSettings } from "./lib/sharedSettings";
import { startAccounts } from "./lib/accounts";

type AnyProps = Record<string, unknown>;

/**
 * Registered renderer that loads the implementation chunk lazily. Dialogs gate
 * on their open prop so "closed" never pulls the chunk at boot.
 */
function lazyCore(
  loader: () => Promise<Record<string, unknown>>,
  name: string,
  gate?: (props: AnyProps) => boolean,
) {
  const Lazy = lazy(async () => {
    const mod = await loader();
    return { default: mod[name] as ComponentType<AnyProps> };
  });
  return function LazyTarget(props: AnyProps) {
    if (gate && !gate(props)) return null;
    return (
      <Suspense fallback={null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}

autoRegister({
  "diff.viewer": lazyCore(() => import("./components/DiffViewer"), "DiffViewer"),
  "worktree.panel": lazyCore(() => import("./components/WorktreePanel"), "WorktreePanel"),
  "stash.panel": lazyCore(() => import("./components/StashPanel"), "StashPanel"),
  "stats.panel": lazyCore(() => import("./components/StatsPanel"), "StatsPanel"),
  "timeline.dialog": lazyCore(() => import("./components/TimelineDialog"), "TimelineDialog"),
  "debug.dialog": lazyCore(() => import("./components/DebugDialog"), "DebugDialog", (p) => p.open === true),
  "pair.dialog": lazyCore(() => import("./components/PairDialog"), "PairDialog", (p) => p.open === true),
  "errorDetails.dialog": lazyCore(
    () => import("./components/ErrorDetailsDialog"),
    "ErrorDetailsDialog",
    (p) => p.open === true,
  ),
  "sessionList.dialog": lazyCore(
    () => import("./components/SessionListDialog"),
    "SessionListDialog",
    (p) => p.open === true,
  ),
  "folder.picker": lazyCore(
    () => import("./components/FolderPicker"),
    "FolderPicker",
    (p) => p.open === true,
  ),
  "update.notice": lazyCore(() => import("./components/UpdateNotice"), "UpdateNotice"),
});

const DEBUG_CONSOLE = typeof localStorage !== "undefined" && localStorage.getItem("webui.debug") === "1";
(window as unknown as { __WEBUI_DEBUG_CONSOLE__?: boolean }).__WEBUI_DEBUG_CONSOLE__ = DEBUG_CONSOLE;

// A slow boot (module evaluation took >800ms) or a metered/2g connection:
// skip idle prefetch so the transcript downloads first, and load optional
// chunks on demand instead.
const conn = (
  navigator as unknown as { connection?: { effectiveType?: string; saveData?: boolean } }
).connection;
const SLOW_BOOT =
  (typeof performance !== "undefined" && performance.now() > 800) ||
  conn?.saveData === true ||
  conn?.effectiveType === "slow-2g" ||
  conn?.effectiveType === "2g";
function whenIdle(fn: () => void, timeout = 1500): void {
  const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
    .requestIdleCallback;
  if (idle) idle(fn, { timeout });
  else setTimeout(fn, 800);
}

// Runtime extension bridge: the ONE extension API surface (spec §10 —
// register, react, api, store, prefs, notify, services, dom kit, kv),
// shared identically by external bundles (via window.__opencodeUI) and our
// shipped extensions (via getExtensionApi()). Installed before the loader
// starts so the object always exists when a bundle executes.
installExtensionBridge();
// Settings sharing bridge first: it seeds from localStorage and subscribes to
// proxy changes; extension schemas that arrive later trigger their own seed.
startSharedSettings();
startAccounts();
startRuntimeExtensions();

startStore();
startAttention();
registerServiceWorker();
startLiveTile();
log("boot", `app render (console mirror: ${DEBUG_CONSOLE ? "on" : "off"})`);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {/* One provider for the whole tree: session rows render in the sidebar
          AND in the search overlay, so the provider cannot live in either. */}
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </ErrorBoundary>
  </StrictMode>,
);

// Deferred boot requests: neither is needed for the first transcript render.
whenIdle(
  () => {
    // Custom themes (`<config>/themes/*.json`) discovered once the page is
    // idle so they appear in the picker/appearance settings without a reload.
    void loadCustomThemes();
    // MCP status is global (one poller, one cache) — warms the header indicator.
    ensureMcpStatus();
  },
  SLOW_BOOT ? 8000 : 1500,
);

// Idle prefetch of the lazy UI chunks (plus the desktop xterm/shiki warm) so
// later opens are instant. Waits until the transcript is on screen so these
// optional chunks never compete with the critical API/font transfer; skipped
// on a slow boot (the lazy renderer still fetches on demand).
if (!SLOW_BOOT) {
  const preload = () => {
    if (!hasCoarsePointer()) {
      void import("./components/TerminalView");
      // Warm the shiki engine + Oniguruma wasm on desktop idle so the first
      // code block highlights without a plain→highlight swap (R1).
      void import("./lib/markdown/shiki").then((m) => m.warmHighlighter());
    }
    for (const load of [
      () => import("./components/CommandPalette"),
      () => import("./components/HelpDialog"),
      () => import("./components/SearchPanel"),
      () => import("./components/ShellPanel"),
      () => import("./components/SplitPicker"),
      () => import("./components/ActivityStrip"),
      () => import("./components/CommandKeybinds"),
      () => import("./components/Toasts"),
      () => import("./components/shelf/ShelfPage"),
      () => import("./components/DiffViewer"),
      () => import("./components/WorktreePanel"),
      () => import("./components/StashPanel"),
      () => import("./components/StatsPanel"),
      () => import("./components/TimelineDialog"),
      () => import("./components/DebugDialog"),
      () => import("./components/PairDialog"),
      () => import("./components/ErrorDetailsDialog"),
      () => import("./components/UpdateNotice"),
      () => import("./components/SessionListDialog"),
      () => import("./components/FolderPicker"),
    ]) {
      void load().catch(() => {});
    }
  };
  let warmed = false;
  const afterTranscript = () => {
    if (warmed) return;
    const hasTranscript = !!document.querySelector("[data-oc-transcript] [data-message-id]");
    const noSessionRoute = !window.location.pathname.startsWith("/session/");
    if (hasTranscript || noSessionRoute) {
      warmed = true;
      whenIdle(preload);
    } else if (performance.now() > 6000) {
      warmed = true;
    } else {
      setTimeout(afterTranscript, 150);
    }
  };
  whenIdle(afterTranscript);
}
