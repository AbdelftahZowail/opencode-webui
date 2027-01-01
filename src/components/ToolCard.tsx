import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check, ChevronRight, Copy } from "lucide-react";
import type { MessageInfo, ToolPart, ToolState } from "../api/types";
import {
  Target,
  autoRegister,
  getTargetChain,
  renderTarget,
  subscribeRegistry,
} from "../extensions/registry";
import { selectSession, useStore } from "../store";
import { getPrefs, subscribePrefs } from "../prefs";
import { api } from "../api/client";
import { looksLikeImagePath, mimeFromName } from "../lib/attachments";
import { errorDiagnostics, extractDiagnostics, type ToolDiagnostic } from "../lib/diagnostics";
import { subscribeEvents } from "../lib/eventBus";
import {
  acquireShellOutput,
  collapseText,
  COLLAPSE_CHAR_BUDGET,
  EXECUTE_COLLAPSE_LINES,
  extractShellRef,
  getShellOutput,
  subscribeShellOutput,
  type ShellOutputState,
} from "../lib/toolOutput";
import { DiffView } from "./DiffView";
import { openImage } from "./ImageViewer";
import { CodeBlock as HighlightedCodeBlock } from "./markdown";
import { copyText } from "./markdown/clipboard";
import { Spinner } from "./ui";
// Side-effect imports: the new bodies self-register `tool.patch`,
// `tool.question`, and `tool.skill` (parity R10). ToolCard only routes to
// them via <Target>, so the imports are what run their autoRegister.
import "./ToolPatchBody";
import "./ToolQuestionBody";
import "./ToolSkillBody";

const toolDisclosureState = new Map<string, boolean>();

function rememberToolDisclosure(key: string, value: boolean) {
  toolDisclosureState.delete(key);
  toolDisclosureState.set(key, value);
  while (toolDisclosureState.size > 2_000) {
    const oldest = toolDisclosureState.keys().next().value;
    if (!oldest) break;
    toolDisclosureState.delete(oldest);
  }
}

/**
 * Tool rendering in the v2 TUI's style (packages/tui/src/routes/session):
 * most tools are ONE inline row — icon + short label, muted once complete,
 * spinner while running, red + expandable message on failure. Tools with
 * rich results get a titled block: edit/patch show the actual code diff,
 * write shows the written file, shell shows command + output.
 */
export const ToolCard = memo(function ToolCard({
  part,
  stateKey,
}: {
  part: ToolPart;
  stateKey?: string;
}) {
  const [showDetails, setShowDetails] = useState(getPrefs().showToolDetails);
  useEffect(() => subscribePrefs(() => setShowDetails(getPrefs().showToolDetails)), []);
  // Repaint trigger for `replace`/`wrap` registrations on `tool:<name>` —
  // the chain is re-read every render.
  const [, setRegistryVersion] = useState(0);
  useEffect(() => subscribeRegistry(() => setRegistryVersion((v) => v + 1)), []);

  // `replace` on `tool:<name>` takes over the card; first non-null wins,
  // `null` falls through to the built-in views below.
  const toolChain = getTargetChain(`tool:${part.name}`);
  if (toolChain.replaces.length > 0 || toolChain.wraps.length > 0) {
    const node = renderTarget(`tool:${part.name}`, { part });
    if (node !== null && node !== undefined) return <>{node}</>;
  }

  if (!part.state) return null;
  const state = part.state;

  const hasImageContent =
    state.status === "completed" &&
    state.content?.some((c) => c.type === "file" && isImageMime((c as { mime?: string }).mime));
  // TUI parity: with tool details off, finished successful tools disappear.
  if (!showDetails && state.status === "completed" && !hasImageContent) return null;

  const input = state.status === "streaming" ? {} : state.input ?? {};
  const meta = state.status === "streaming" ? {} : ("metadata" in state ? state.metadata ?? {} : {});
  const output =
    state.status === "completed"
      ? textOf(state.content)
      : state.status === "error"
        ? textOf(state.content)
        : undefined;
  const error = state.status === "error" ? state.error : undefined;
  const streamingText = state.status === "streaming" ? state.input : undefined;

  const denied = isToolDenied(state, meta);
  const props: ToolProps = { part, state, stateKey, input, meta, output, error, streamingText, denied };

  const core = (() => {
  switch (part.name) {
    case "edit":
      return <Target id="tool.edit" {...props} />;
    case "write":
      return <Target id="tool.write" {...props} />;
    case "apply_patch":
    case "patch":
      return <Target id="tool.patch" {...props} />;
    case "question":
      return <Target id="tool.question" {...props} />;
    case "skill":
      return <Target id="tool.skill" {...props} />;
    case "shell":
    case "bash":
      return <Target id="tool.shell" {...props} />;
    case "subagent":
    case "task":
      return <Target id="tool.subagent" {...props} />;
    case "execute":
      return <Target id="tool.execute" {...props} />;
    case "read":
      return <Target id="tool.read" {...props} />;
    case "grep":
      return (
        <InlineTool
          {...props}
          icon="✱"
          pending="Searching content…"
          detail={toolDetailFor(props)}
          label={
            <>
              Grep "{input.pattern}" <Path value={input.path} prefix="in " />
              {meta.matches !== undefined && (
                <span className="text-[var(--text-weaker)]"> ({String(meta.matches)} matches)</span>
              )}
            </>
          }
        />
      );
    case "glob":
      return (
        <InlineTool
          {...props}
          icon="✱"
          pending="Finding files…"
          detail={toolDetailFor(props)}
          label={
            <>
              Glob "{input.pattern}" <Path value={input.path} prefix="in " />
              {meta.count !== undefined && <span className="text-[var(--text-weaker)]"> ({String(meta.count)})</span>}
            </>
          }
        />
      );
    case "webfetch":
      return (
        <InlineTool
          {...props}
          icon="%"
          pending="Fetching from the web…"
          detail={toolDetailFor(props)}
          label={<>{part.name} {input.url}</>}
        />
      );
    case "websearch":
      return (
        <InlineTool
          {...props}
          icon="◈"
          pending="Searching web…"
          detail={toolDetailFor(props)}
          label={<>Search "{input.query}"</>}
        />
      );
    default:
      return <Target id="tool.generic" {...props} name={part.name} />;
  }
  })();
  return (
    <div
      data-oc-tool-card
      data-oc-tool-name={part.name}
      data-oc-tool-denied={denied || undefined}
      className={denied ? "line-through" : undefined}
    >
      {core}
      {/* Universal image strip: any tool can return `file`-type image content
          (read, webfetch, custom MCP tools…), so images render at the card
          level instead of per-renderer. Null-safe when content has none. */}
      <ToolImages
        content={
          state.status === "completed" || state.status === "error" ? state.content : undefined
        }
      />
    </div>
  );
});

interface ToolProps {
  part: ToolPart;
  state: ToolState;
  stateKey?: string;
  input: Record<string, unknown>;
  meta: Record<string, unknown>;
  output?: string;
  error?: { type: string; message: string };
  streamingText?: string;
  /** Permission-denied tools render struck through (parity R10). */
  denied?: boolean;
}

// ---- shared building blocks ----------------------------------------------

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function textOf(content: { type: string; text?: string }[] | undefined): string | undefined {
  const text = (content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n")
    .trim();
  return text || undefined;
}

/**
 * A permission-denied tool (parity R10). The engine surfaces a rejection as a
 * tool error; the marker text isn't pinned, so we accept an explicit
 * `metadata.denied` flag OR the rejection wording the engine uses. Kept
 * deliberately narrow: only an unambiguous denial strikes the row.
 */
function isToolDenied(state: ToolState, meta: Record<string, unknown>): boolean {
  if (meta.denied === true || meta.denied === "denied" || meta.denied === "rejected") return true;
  if (state.status !== "error") return false;
  const type = state.error.type.toLowerCase();
  const message = state.error.message.toLowerCase();
  if (type.includes("denied") || type.includes("reject")) return true;
  return /\b(denied|rejected)\b/.test(message) || /permission.{0,20}reject/.test(message);
}

/** Up to 3 error-level diagnostics under a completed write/edit (parity R10). */
function ToolDiagnostics({ diagnostics }: { diagnostics: ToolDiagnostic[] }) {
  if (diagnostics.length === 0) return null;
  return (
    <div data-oc-tool-diagnostics className="ml-5 mt-1 space-y-0.5 font-mono text-[10px]">
      {diagnostics.map((d, i) => {
        const location = d.file
          ? `${d.file}${d.line != null ? `:${d.line}${d.column != null ? `:${d.column}` : ""}` : ""}`
          : d.source ?? "diagnostic";
        return (
          <div key={i} className="truncate text-[var(--text-weak)]">
            <span className="text-[color:var(--surface-critical-strong)]">{location}</span> {d.message}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Shared shell output hook: the registry state lives in `lib/toolOutput` and
 * the scheduler owns the polling; this only re-renders on change and releases
 * the poller when the shell stops running / unmounts. `location` is the
 * session's directory — the shell store is resolved per location.
 */
function useShellOutput(
  id: string | undefined,
  running: boolean,
  location?: string,
): ShellOutputState | undefined {
  const [, force] = useState(0);
  const ranId = useRef<string | undefined>(undefined);
  // Stay subscribed while the id is shown so the one final read after the
  // shell stops repaints the card with the last output.
  useEffect(() => {
    if (!id) return;
    return subscribeShellOutput(id, () => force((v) => v + 1));
  }, [id]);
  useEffect(() => {
    if (!id) {
      ranId.current = undefined;
      return;
    }
    if (running) {
      ranId.current = id;
      return acquireShellOutput(id, location);
    }
    if (ranId.current !== id) return;
    ranId.current = undefined;
    // Shell just stopped: one last fetch of the remaining output, then stop.
    let release: (() => void) | undefined;
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      unsubscribe?.();
      release?.();
    };
    unsubscribe = subscribeShellOutput(id, stop);
    release = acquireShellOutput(id, location);
    return stop;
  }, [id, running, location]);
  return id ? getShellOutput(id) : undefined;
}

function useToolDisclosure(key: string | undefined, fallback = false): [boolean, () => void] {
  const [open, setOpen] = useState(() => (key ? toolDisclosureState.get(key) ?? fallback : fallback));
  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (key) rememberToolDisclosure(key, next);
      return next;
    });
  };
  return [open, toggle];
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const total = Math.round(ms / 1_000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

function toolDurationMs(part: ToolPart): number | undefined {
  const t = part.time;
  if (!t || typeof t.completed !== "number") return undefined;
  const start = typeof t.ran === "number" ? t.ran : typeof t.created === "number" ? t.created : undefined;
  if (start === undefined || t.completed < start) return undefined;
  return t.completed - start;
}

function durationText(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return formatDuration(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

function parseMcpName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const sep = rest.indexOf("__");
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  const server = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  return server && tool ? { server, tool } : null;
}

function toolTitleInfo(name: string): { server?: string; tool: string; full: string } {
  const mcp = parseMcpName(name);
  return mcp
    ? { server: mcp.server, tool: mcp.tool, full: `${mcp.server} › ${mcp.tool}` }
    : { tool: name, full: name };
}

function requestPayload(props: Pick<ToolProps, "input" | "streamingText">): unknown {
  const input = props.input;
  if (input && Object.keys(input).length > 0) return input;
  if (props.streamingText && props.streamingText.trim()) return props.streamingText;
  return input;
}

type DetailError = { type?: string; message?: string } | string;

function errorTextOf(error: DetailError | undefined): string | undefined {
  if (error == null) return undefined;
  if (typeof error === "string") return error.trim() || undefined;
  const message = typeof error.message === "string" ? error.message.trim() : "";
  const type = typeof error.type === "string" ? error.type.trim() : "";
  if (!message && !type) return undefined;
  return type && message ? `${type}: ${message}` : message || type;
}

interface FormattedPayload {
  text: string;
  json: boolean;
}

function formatPayload(value: unknown): FormattedPayload | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    if (!value.trim()) return undefined;
    if (!value.includes("\n")) {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object") {
            const pretty = JSON.stringify(parsed, null, 2);
            if (pretty) return { text: pretty, json: true };
          }
        } catch {
          /* plain text that happens to start with a bracket */
        }
      }
    }
    return { text: value, json: false };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { text: String(value), json: false };
  }
  if (typeof value === "object") {
    try {
      const pretty = JSON.stringify(value, null, 2);
      if (pretty) return { text: pretty, json: true };
    } catch {
      /* cyclic / BigInt */
    }
  }
  return { text: String(value), json: false };
}

function DetailCopyButton({ text, kind }: { text: string; kind: string }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  return (
    <button
      type="button"
      data-oc-tool-copy={kind}
      title={`Copy ${kind}`}
      aria-label={`Copy ${kind}`}
      onClick={(event) => {
        event.stopPropagation();
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1_200);
        });
      }}
      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[var(--text-strong)]"
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
    </button>
  );
}

function ClampedText({
  formatted,
  errorText,
  variant,
  defaultExpanded = false,
  emptyText,
  tone = "default",
}: {
  formatted?: FormattedPayload;
  errorText?: string;
  variant: "result" | "request";
  defaultExpanded?: boolean;
  emptyText?: string;
  tone?: "default" | "error";
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [overflow, setOverflow] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const previousDefault = useRef(defaultExpanded);
  useEffect(() => {
    if (previousDefault.current === defaultExpanded) return;
    previousDefault.current = defaultExpanded;
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);
  useLayoutEffect(() => {
    if (expanded) return;
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [formatted?.text, errorText, expanded, variant]);
  if (!formatted && !errorText) {
    return (
      <div data-oc-tool-empty className="text-xs text-[var(--text-weaker)]">
        {emptyText ?? "(no result)"}
      </div>
    );
  }
  const collapsedClass =
    variant === "request" ? "max-h-14 overflow-hidden" : "max-h-64 overflow-hidden";
  return (
    <div data-oc-tool-payload={variant}>
      <div
        ref={ref}
        className={
          expanded ? "max-h-[60vh] overflow-auto" : collapsedClass
        }
      >
        {errorText && (
          <pre
            data-oc-tool-result-error
            className="m-0 whitespace-pre-wrap break-words rounded-md border border-[color-mix(in_oklch,var(--surface-critical-strong)_30%,transparent)] bg-[var(--surface-critical-weak)] p-2 font-mono text-[11px] leading-relaxed text-[color:var(--surface-critical-strong)]"
          >
            {errorText}
          </pre>
        )}
        {formatted &&
          (formatted.json ? (
            <HighlightedCodeBlock code={formatted.text} lang="json" />
          ) : (
            <pre
              className={`m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed ${
                tone === "error"
                  ? "text-[color:var(--surface-critical-strong)]"
                  : "text-[var(--text-base)]"
              }`}
            >
              {formatted.text}
            </pre>
          ))}
      </div>
      {overflow && (
        <button
          type="button"
          data-oc-tool-show-all
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 cursor-pointer rounded px-1 text-[11px] font-medium text-[var(--text-interactive-base)] hover:underline"
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function DetailSection({
  label,
  copyText: text,
  dataOc,
  children,
}: {
  label: string;
  copyText?: string;
  dataOc?: string;
  children: ReactNode;
}) {
  return (
    <section
      data-oc-tool-section={dataOc ?? label.toLowerCase()}
      className="border-t border-[var(--border-weak-base)] px-2.5 py-2"
    >
      <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-weak)]">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {text ? <DetailCopyButton text={text} kind={label.toLowerCase()} /> : null}
      </div>
      {children}
    </section>
  );
}

function ToolDetailHeader({
  server,
  tool,
  status,
  running,
  duration,
}: {
  server?: string;
  tool: string;
  status?: string;
  running: boolean;
  duration?: string;
}) {
  const shownStatus = running ? "running" : status ?? "completed";
  const statusClass =
    shownStatus === "error"
      ? "text-[color:var(--surface-critical-strong)]"
      : shownStatus === "running"
        ? "text-[var(--text-base)]"
        : "text-[var(--text-weaker)]";
  return (
    <div
      data-oc-tool-detail-header
      className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-[11px] text-[var(--text-weak)]"
    >
      <span className="min-w-0 flex-1 truncate font-mono">
        {server ? (
          <>
            <span className="text-[var(--text-base)]">{server}</span>
            <span className="text-[var(--text-weaker)]"> › </span>
            <span>{tool}</span>
          </>
        ) : (
          tool
        )}
      </span>
      {running && <Spinner className="size-3 shrink-0 motion-reduce:animate-none" />}
      <span className={`shrink-0 font-mono ${statusClass}`}>{shownStatus}</span>
      {duration && (
        <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">
          {duration}
        </span>
      )}
    </div>
  );
}

interface ToolDetailProps {
  server?: string;
  tool: string;
  status?: string;
  duration?: string;
  running?: boolean;
  result?: unknown;
  error?: DetailError;
  request?: unknown;
  showRequest?: boolean;
  emptyResultText?: string;
  code?: string;
  codeLang?: string;
  /** Optional content placed after the code and before the Result section. */
  middle?: ReactNode;
}

/** One shared detail view: Result first, then Request; execute adds Code + calls + Result. */
const ToolDetail = memo(function ToolDetail({
  server,
  tool,
  status,
  duration,
  running = false,
  result,
  error,
  request,
  showRequest = true,
  emptyResultText,
  code,
  codeLang,
  middle,
}: ToolDetailProps) {
  const formattedResult = useMemo(
    () => (running ? undefined : formatPayload(result)),
    [running, result],
  );
  const formattedRequest = useMemo(() => formatPayload(request), [request]);
  const errorString = errorTextOf(error);
  const resultCopyText = running
    ? ""
    : [errorString, formattedResult?.text].filter(Boolean).join("\n\n");
  const requestCopyText = formattedRequest?.text ?? "";
  const resultTone = status === "error" || errorString ? "error" : "default";
  const hasCode = typeof code === "string" && code.length > 0;
  return (
    <div
      data-oc-tool-detail
      className="my-1 overflow-hidden rounded-lg border border-[var(--border-weak-base)] bg-[var(--background-strong)]"
    >
      <ToolDetailHeader server={server} tool={tool} status={status} running={running} duration={duration} />
      {hasCode && (
        <section data-oc-tool-code className="border-t border-[var(--border-weak-base)]">
          <div className="flex items-center gap-1.5 px-2.5 pt-2 pb-1 text-[11px] font-medium text-[var(--text-weak)]">
            <span className="min-w-0 flex-1 truncate">Code</span>
            <DetailCopyButton text={code} kind="code" />
          </div>
          <div className="px-2.5 pb-2">
            <HighlightedCodeBlock code={code} lang={codeLang ?? "javascript"} />
          </div>
        </section>
      )}
      {middle}
      <DetailSection label="Result" copyText={resultCopyText} dataOc="result">
        {running ? (
          <div
            data-oc-tool-result-running
            className="flex items-center gap-2 text-xs text-[var(--text-weak)]"
          >
            <Spinner className="size-3 motion-reduce:animate-none" />
            <span>Still running…</span>
          </div>
        ) : (
          <ClampedText
            formatted={formattedResult}
            errorText={errorString}
            variant="result"
            tone={resultTone}
            emptyText={emptyResultText ?? "(no result)"}
          />
        )}
      </DetailSection>
      {showRequest && (
        <DetailSection label="Request" copyText={requestCopyText} dataOc="request">
          <ClampedText
            formatted={formattedRequest}
            variant="request"
            defaultExpanded={running}
            emptyText="(no arguments)"
          />
        </DetailSection>
      )}
    </div>
  );
});

const ToolCallRow = memo(function ToolCallRow({
  call,
  index,
  parentKey,
}: {
  call: ExecuteCall;
  index: number;
  parentKey?: string;
}) {
  const key = parentKey ? `${parentKey}:call:${index}` : undefined;
  const [open, setOpen] = useState(() => (key ? toolDisclosureState.get(key) ?? false : false));
  const toggle = () =>
    setOpen((prev) => {
      const next = !prev;
      if (key) rememberToolDisclosure(key, next);
      return next;
    });
  const toolName = str(call.tool) ?? "tool";
  const mcp = parseMcpName(toolName);
  const toolLabel = mcp ? mcp.tool : toolName;
  const server = mcp?.server;
  const status = str(call.status);
  const duration = executeCallDuration(call);
  const running = status === "running" || status === "streaming";
  const preview = executeArgPreview(call.input);
  const statusClass =
    status === "error"
      ? "text-[color:var(--surface-critical-strong)]"
      : "text-[var(--text-weaker)]";
  return (
    <div data-oc-tool-call-row className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 rounded px-2.5 py-0.5 pl-5 text-left transition-colors hover:bg-[color:var(--surface-base-hover)]"
      >
        <ChevronRight
          className={`size-3 shrink-0 text-[var(--text-weaker)] transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1 truncate text-[var(--text-base)]">
          <span className="text-[var(--text-weaker)]">↳ </span>
          {server ? (
            <>
              <span className="font-medium">{server}</span>
              <span className="text-[var(--text-weaker)]"> › </span>
              <span>{toolLabel}</span>
            </>
          ) : (
            <span>{toolLabel}</span>
          )}
          {preview && <span className="font-mono text-[var(--text-weaker)]">{preview}</span>}
        </span>
        {duration && (
          <span className="shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">
            {duration}
          </span>
        )}
        {status && (
          <span className={`shrink-0 font-mono text-[10px] ${statusClass}`}>
            {status === "error" ? "(failed)" : status}
          </span>
        )}
      </button>
      {open && (
        <div className="ml-4">
          <ToolDetail
            server={server}
            tool={toolLabel}
            status={status}
            duration={duration}
            running={running}
            result={executeValue(call.output ?? call.result)}
            error={executeCallError(call.error)}
            request={call.input}
            showRequest
            emptyResultText="not recorded"
          />
        </div>
      )}
    </div>
  );
});

function toolDetailFor(props: ToolProps, opts?: { server?: string; tool?: string }): ReactNode {
  const running = props.state.status === "running" || props.state.status === "streaming";
  return (
    <ToolDetail
      server={opts?.server}
      tool={opts?.tool ?? props.part.name}
      status={props.state.status}
      duration={durationText(toolDurationMs(props.part))}
      running={running}
      result={props.output}
      error={props.error}
      request={requestPayload(props)}
      showRequest
      emptyResultText="(no result)"
    />
  );
}

function BackgroundBadge() {
  return (
    <span
      data-oc-tool-badge="background"
      className="shrink-0 rounded-sm border border-[var(--border-weak-base)] px-1 py-px font-mono text-[10px] text-[var(--text-weak)]"
    >
      Background
    </span>
  );
}

// ---- shared shell runtime status ------------------------------------------
//
// Tool shells backgrounded by the engine stay in the shell store after the
// tool call itself completes. The store's status is learned from the once-
// per-location shell list plus the engine's shell lifecycle events — never a
// poller per card.

const shellRuntimeStatus = new Map<string, string>();
const shellStatusListeners = new Set<() => void>();
const shellStatusLoadedLocations = new Set<string>();
const shellStatusLoads = new Map<string, Promise<void>>();
const shellStatusLocationById = new Map<string, string>();
const shellStatusLocationsInUse = new Map<string, number>();
let shellEventBridgeReady = false;

function notifyShellStatus(): void {
  for (const listener of [...shellStatusListeners]) listener();
}

function setShellRuntimeStatus(id: string, status: string): void {
  if (!id || shellRuntimeStatus.get(id) === status) return;
  shellRuntimeStatus.set(id, status);
  notifyShellStatus();
}

function retainShellLocation(location: string): () => void {
  shellStatusLocationsInUse.set(location, (shellStatusLocationsInUse.get(location) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (shellStatusLocationsInUse.get(location) ?? 1) - 1;
    if (remaining <= 0) shellStatusLocationsInUse.delete(location);
    else shellStatusLocationsInUse.set(location, remaining);
  };
}

function ensureShellEventBridge(): void {
  if (shellEventBridgeReady || typeof window === "undefined") return;
  shellEventBridgeReady = true;
  const onEvent = (name: string, payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const p = payload as Record<string, unknown>;
    const shell =
      p.shell && typeof p.shell === "object" ? (p.shell as Record<string, unknown>) : undefined;
    const info =
      p.info && typeof p.info === "object" ? (p.info as Record<string, unknown>) : undefined;
    const id = str(p.id) ?? str(shell?.id) ?? str(info?.id);
    const status = str(p.status) ?? str(shell?.status) ?? str(info?.status);
    if (!id) return;
    const fallback =
      name === "shell.created" || name === "session.shell.started" ? "running" : "exited";
    setShellRuntimeStatus(id, status ?? fallback);
  };
  for (const name of [
    "shell.created",
    "shell.exited",
    "shell.deleted",
    "session.shell.started",
    "session.shell.ended",
  ]) {
    subscribeEvents(name, (event) => onEvent(name, event.payload));
  }
}

function loadShellStatuses(location: string): void {
  ensureShellEventBridge();
  if (shellStatusLoads.has(location)) return;
  const request = api
    .shellList({ directory: location })
    .then((res) => {
      const seen = new Set<string>();
      for (const shell of res.data ?? []) {
        if (shell && typeof shell.id === "string" && typeof shell.status === "string") {
          seen.add(shell.id);
          shellRuntimeStatus.set(shell.id, shell.status);
          shellStatusLocationById.set(shell.id, location);
        }
      }
      for (const [id, loc] of shellStatusLocationById) {
        if (loc === location && !seen.has(id)) shellRuntimeStatus.set(id, "exited");
      }
      shellStatusLoadedLocations.add(location);
    })
    .catch(() => {
      /* keep optimistic running state when the list is unavailable; retry next mount/reconnect */
    })
    .finally(() => {
      shellStatusLoads.delete(location);
      notifyShellStatus();
    });
  shellStatusLoads.set(location, request);
}

function refreshShellStatusesInUse(): void {
  ensureShellEventBridge();
  for (const location of shellStatusLocationsInUse.keys()) {
    shellStatusLoadedLocations.delete(location);
    loadShellStatuses(location);
  }
}

function useShellRuntimeStatus(
  id: string | undefined,
  active: boolean,
  location: string | undefined,
): { status?: string; known: boolean } {
  const [, force] = useState(0);
  const connected = useStore((s) => s.connected);
  const wasConnected = useRef(connected);
  useEffect(() => {
    const was = wasConnected.current;
    wasConnected.current = connected;
    if (was || !connected) return;
    refreshShellStatusesInUse();
  }, [connected]);
  useEffect(() => {
    if (!active || !id) return;
    ensureShellEventBridge();
    const listener = () => force((value) => value + 1);
    shellStatusListeners.add(listener);
    let releaseLocation: (() => void) | undefined;
    if (location) {
      shellStatusLocationById.set(id, location);
      releaseLocation = retainShellLocation(location);
      if (!shellStatusLoadedLocations.has(location)) loadShellStatuses(location);
    }
    return () => {
      shellStatusListeners.delete(listener);
      releaseLocation?.();
    };
  }, [active, id, location]);
  const status = id ? shellRuntimeStatus.get(id) : undefined;
  const known =
    !!id && (status !== undefined || (!!location && shellStatusLoadedLocations.has(location)));
  return { status, known };
}


/** Workspace-relative path display, like the TUI's pathFormatter. */
function Path({ value, prefix }: { value: unknown; prefix?: string }) {
  const path = str(value);
  if (!path) return null;
  const display = path.startsWith("/") ? path.replace(/^\/home\/[^/]+/, "~") : path;
  return (
    <span className="font-mono">
      {prefix}
      {display}
    </span>
  );
}

/**
 * One-line tool row: icon + label. Running = spinner + bright text,
 * complete = muted, failed = red with a click-to-expand error.
 */
function InlineTool({
  icon,
  label,
  pending,
  streamingText,
  error,
  output,
  complete = true,
  onClick,
  children,
  state,
  runningLabel,
  runningIcon,
  input,
  part,
  detail,
  stateKey,
}: ToolProps & {
  icon: string;
  label?: ReactNode;
  pending: string;
  complete?: boolean;
  onClick?: () => void;
  children?: ReactNode;
  /**
   * In-flight body override (status "running"/"streaming"): lets a row show
   * a LIVE label (subagent: what the child session is doing) instead of the
   * generic spinner+"pending…" line — the caller moves the spinner to the
   * gutter via runningIcon so it sits where the ✓ lands on completion.
   */
  runningLabel?: ReactNode;
  /** In-flight gutter replacement — e.g. a Spinner in place of the "│". */
  runningIcon?: ReactNode;
  /** Opens the shared detail view inline under the row when provided. */
  detail?: ReactNode;
}) {
  const [showError, setShowError] = useState(false);
  const [showStreaming, setShowStreaming] = useState(false);
  const [detailOpen, toggleDetail] = useToolDisclosure(stateKey, false);
  const hasDetail = detail !== undefined;
  const failed = !!error;
  const running = state.status === "running";
  const inFlight = running || state.status === "streaming";
  const streamingPreview = inFlight
    ? (() => {
        const entries = Object.entries((input ?? {}) as Record<string, unknown>).filter(
          ([, v]) => v !== undefined && v !== null && v !== "",
        );
        if (entries.length > 0) {
          const pairs: string[] = [];
          for (const [k, v] of entries) {
            if (pairs.length >= 3) break;
            const raw =
              typeof v === "string"
                ? v
                : (() => {
                    try {
                      return JSON.stringify(v) ?? String(v);
                    } catch {
                      return String(v);
                    }
                  })();
            if (!raw || raw === "{}" || raw === "[]") continue;
            pairs.push(`[${k}=${oneLine(raw, 40)}]`);
          }
          if (pairs.length > 0) return pairs.join(" ");
        }
        if (streamingText && streamingText.trim()) return oneLine(streamingText, 80);
        return undefined;
      })()
    : undefined;
  const body =
    inFlight && runningLabel !== undefined ? (
      <span className="text-[var(--text-base)]">{runningLabel}</span>
    ) : inFlight ? (
      <span className="flex items-center gap-2 text-[var(--text-base)]">
        <Spinner className="size-3 shrink-0 motion-reduce:animate-none" />
        <span className="font-medium">{part.name}</span>
        {streamingPreview ? (
          <span className="truncate font-mono text-[var(--text-weaker)]">{streamingPreview}</span>
        ) : (
          <span className="text-[var(--text-weaker)]">{pending}</span>
        )}
      </span>
    ) : (
      <span className={failed ? "" : complete ? "text-[var(--text-weak)]" : "text-[var(--text-base)]"}>
        {label ?? children}
      </span>
    );
  const expandableStreaming =
    !hasDetail && !failed && !onClick && streamingText !== undefined && streamingText.trim().length > 0;
  const clickable = !!(hasDetail || onClick || failed || expandableStreaming);
  const activate = () => {
    if (hasDetail) toggleDetail();
    else if (failed) setShowError((v) => !v);
    else if (expandableStreaming) setShowStreaming((v) => !v);
    else onClick?.();
  };
  const rowClassName = `flex min-w-0 items-center gap-2 text-left ${
    clickable ? "w-full cursor-pointer rounded px-1 -mx-1 hover:bg-[color:var(--surface-base-hover)]" : ""
  } ${failed ? "text-[color:var(--surface-critical-strong)]" : ""}`;
  const rowContent = (
    <>
      <span
        className={`w-3 shrink-0 text-center font-mono ${
          failed ? "text-[color:var(--surface-critical-strong)]" : "text-[var(--text-weaker)]"
        }`}
      >
        {inFlight && runningIcon !== undefined ? runningIcon : icon}
      </span>
      <span className="min-w-0 flex-1 truncate">{body}</span>
      {(hasDetail || expandableStreaming) && (
        <ChevronRight
          className={`size-3 shrink-0 text-[var(--text-weaker)] transition-transform ${
            (hasDetail ? detailOpen : showStreaming) ? "rotate-90" : ""
          }`}
        />
      )}
    </>
  );

  return (
    <div className="py-0.5 pl-1 text-xs">
      {clickable ? (
        <button
          type="button"
          aria-expanded={hasDetail ? detailOpen : undefined}
          onClick={activate}
          className={rowClassName}
        >
          {rowContent}
        </button>
      ) : (
        <div className={rowClassName}>{rowContent}</div>
      )}
      {!hasDetail && failed && showError && (
        <pre className="ml-5 mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-[color-mix(in_oklch,var(--surface-critical-strong)_30%,transparent)] bg-[var(--surface-critical-weak)] p-2 font-mono text-[10px] text-[color:var(--surface-critical-strong)]">
          {error!.type}: {error!.message}
        </pre>
      )}
      {/* Failed tools often carry partial output before dying — the TUI keeps
           it visible (capped) instead of dropping the lines entirely. */}
      {!hasDetail && failed && !showError && output && <FailedOutput output={output} />}
      {expandableStreaming && showStreaming && (
        <pre className="ml-5 mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-[color-mix(in_oklch,var(--border-selected)_20%,transparent)] bg-[var(--background-strong)] p-2 font-mono text-[10px] leading-relaxed text-[var(--text-weak)]">
          {streamingText}
        </pre>
      )}
      {hasDetail && detailOpen && (
        <div className="ml-5" data-oc-tool-detail-wrap>
          {detail}
        </div>
      )}
    </div>
  );
}

/** Capped partial-output block for failed tools (same cap as shell blocks). */
function FailedOutput({ output }: { output: string }) {
  const lines = output.split("\n");
  const capped = lines.slice(0, 10).join("\n") + (lines.length > 10 ? "\n…" : "");
  return (
    <pre className="ml-5 mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-[color-mix(in_oklch,var(--border-selected)_20%,transparent)] bg-[var(--background-strong)] p-2 font-mono text-[10px] leading-relaxed text-[var(--text-weak)]">
      {capped}
    </pre>
  );
}

/** Titled result block (diffs, written files, command output). */
function BlockTool({
  title,
  children,
  collapsible,
  collapsedByDefault,
  stateKey,
}: {
  title: ReactNode;
  children: ReactNode;
  collapsible?: boolean;
  collapsedByDefault?: boolean;
  stateKey?: string;
}) {
  const [open, setOpen] = useState(() =>
    collapsible ? (stateKey ? toolDisclosureState.get(stateKey) ?? !collapsedByDefault : !collapsedByDefault) : true,
  );
  if (!collapsible) return <BlockFrame title={title}>{children}</BlockFrame>;
  return (
    <BlockFrame
      title={
        <button
          type="button"
          onClick={() => {
            setOpen(!open);
            if (stateKey) rememberToolDisclosure(stateKey, !open);
          }}
          className="flex w-full cursor-pointer items-center gap-1 text-left"
        >
          <ChevronRight className={`size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          <span className="min-w-0 flex-1 truncate">{title}</span>
        </button>
      }
    >
      {open && children}
    </BlockFrame>
  );
}

function BlockFrame({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="my-1 overflow-hidden rounded-lg border border-[var(--border-weak-base)] bg-[var(--background-strong)]">
      <div className="flex items-center gap-1.5 border-b border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-weak)]">
        {title}
      </div>
      {children}
    </div>
  );
}

function oneLine(text: string, max = 120): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max) + "…" : line;
}

function isImageMime(mime: string | undefined): boolean {
  return !!mime && mime.startsWith("image/");
}

function toolImageParts(content: import("../api/types").ToolContent[] | undefined) {
  if (!content) return [];
  return content.filter(
    (c): c is Extract<import("../api/types").ToolContent, { type: "file" }> =>
      c.type === "file" && isImageMime((c as { mime?: string }).mime),
  );
}

function toolImageSrc(part: Extract<import("../api/types").ToolContent, { type: "file" }>): string | undefined {
  if (part.uri) return part.uri;
  if (part.data) return `data:${part.mime};base64,${part.data}`;
  return undefined;
}

function ToolImages({ content }: { content: import("../api/types").ToolContent[] | undefined }) {
  const images = toolImageParts(content);
  if (images.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-2 pl-1">
      {images.map((part, i) => {
        const src = toolImageSrc(part);
        if (!src) return null;
        return <ToolImageView key={i} src={src} name={part.name} />;
      })}
    </div>
  );
}

function ToolImageView({ src, name }: { src: string; name?: string }) {
  return (
    <button
      type="button"
      onClick={() => openImage(src, name, name)}
      title={`${name ?? "image"} — click to view`}
      className="block cursor-zoom-in"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={name ?? "image"}
        draggable={false}
        className="max-h-48 max-w-[16rem] rounded-md border border-[color:var(--border-weak-base)] bg-[var(--surface-inset-base)] object-contain"
      />
    </button>
  );
}

// ---- per-tool renderers ---------------------------------------------------

/**
 * Read: the one-line row plus a workspace-fetch fallback for image paths.
 * Engine image bytes render via the card-level ToolImages strip; when the
 * content carries no image bytes (older engines, truncated payloads) but the
 * path is an image, fall back to a workspace byte fetch so
 * `Read docs/shots/week.png` still shows the shot.
 */
function ReadTool(props: ToolProps) {
  const path = str(props.input.path);
  const content =
    props.state.status === "completed" || props.state.status === "error"
      ? props.state.content
      : undefined;
  const hasEngineImages = toolImageParts(content).length > 0;
  return (
    <div>
      <InlineTool
        {...props}
        icon="→"
        pending="Reading file…"
        detail={toolDetailFor(props)}
        label={
          <>
            Read <Path value={props.input.path} />
            {props.input.offset !== undefined && (
              <span className="text-[var(--text-weaker)]"> from {String(props.input.offset)}</span>
            )}
          </>
        }
      />
      {!hasEngineImages && looksLikeImagePath(path) && <ReadPathImage filePath={path!} />}
    </div>
  );
}

/**
 * Workspace byte fetch for an image path (mirrors MessageItem's PathImage):
 * absolute paths need no workspace; relative paths resolve against the
 * current session's workspace. Renders nothing until bytes load; any failure
 * stays silent so text reads are unaffected.
 */
function ReadPathImage({ filePath }: { filePath: string }) {
  const location = useStore(
    (s) => s.sessions.find((x) => x.id === s.currentSessionID)?.location?.directory,
  );
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    const load = async () => {
      for (const base of [undefined, location]) {
        if (cancelled) return;
        try {
          const buf = await api.fsReadBytes(filePath, base);
          if (cancelled) return;
          const mime = mimeFromName(filePath) ?? "image/png";
          created = URL.createObjectURL(new Blob([buf], { type: mime }));
          setSrc(created);
          return;
        } catch {
          /* try the next base */
        }
      }
      // No setFailed — silent null keeps text reads pixel-identical.
    };
    void load();
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [filePath, location]);
  if (!src) return null;
  return (
    <div className="mt-1.5 pl-1">
      <ToolImageView src={src} name={filePath.split("/").pop() ?? filePath} />
    </div>
  );
}

function EditTool(props: ToolProps) {
  const files = Array.isArray(props.meta.files)
    ? (props.meta.files as { file?: string; patch?: string; additions?: number; deletions?: number; status?: string }[])
    : [];
  const path = str(props.input.path);

  if (files.length > 0) {
    return (
      <>
        {files.map((f, i) => (
          <BlockTool
            key={f.file ?? i}
            title={
              <>
                <span className="font-mono">←</span>
                {"Edit "}
                <span className="font-mono text-[var(--text-base)]">{f.file ?? path}</span>
                {f.additions !== undefined && f.deletions !== undefined && (
                  <span className="ml-auto shrink-0 font-mono text-[10px]">
                    <span className="text-[color:var(--text-diff-add-base)]">+{f.additions}</span>{" "}
                    <span className="text-[color:var(--text-diff-delete-base)]">−{f.deletions}</span>
                  </span>
                )}
              </>
            }
          >
            {f.patch ? (
              <DiffView diff={f.patch} className="max-h-80 overflow-y-auto py-1" />
            ) : (
              <p className="px-2.5 py-2 text-xs text-[var(--text-weaker)]">
                {f.status === "deleted" ? "File deleted" : "(no diff)"}
              </p>
            )}
          </BlockTool>
        ))}
        <ToolDiagnostics diagnostics={errorDiagnostics(extractDiagnostics(props.meta, props.output))} />
      </>
    );
  }

  return (
    <div>
      <InlineTool
        {...props}
        icon="←"
        pending="Preparing edit…"
        label={
          <>
            Edit <Path value={props.input.path} />
            {props.input.replaceAll != null && props.input.replaceAll !== false && (
              <span className="text-[var(--text-weaker)]"> (replace all)</span>
            )}
          </>
        }
      />
      <ToolDiagnostics diagnostics={errorDiagnostics(extractDiagnostics(props.meta, props.output))} />
    </div>
  );
}

function WriteTool(props: ToolProps) {
  const content = str(props.input.content);
  const path = str(props.input.path);

  if (props.state.status === "completed" && content !== undefined) {
    return (
      <>
        <BlockTool
          title={
            <>
              <span className="font-mono">#</span>
              {"Wrote "}
              <span className="font-mono text-[var(--text-base)]">{path}</span>
              <span className="ml-auto shrink-0 font-mono text-[10px] text-[var(--text-weaker)]">
                {content.split("\n").length} lines
              </span>
            </>
          }
          collapsible
          stateKey={props.stateKey}
        >
          <CodeBlock code={content} />
        </BlockTool>
        <ToolDiagnostics diagnostics={errorDiagnostics(extractDiagnostics(props.meta, props.output))} />
      </>
    );
  }

  return (
    <div>
      <InlineTool
        {...props}
        icon="←"
        pending="Preparing write…"
        label={
          <>
            Write <Path value={props.input.path} />
          </>
        }
      />
      <ToolDiagnostics diagnostics={errorDiagnostics(extractDiagnostics(props.meta, props.output))} />
    </div>
  );
}

/**
 * Shell: ONE frame for every state — foreground running, backgrounded, and
 * finished. The header renders the command after a `$` with an in-flight
 * spinner, the Background badge, and a non-zero exit code; the body is
 * collapsed by default in EVERY state (the card reads as a single
 * `$ <command>` line, like the old one-line row), and expanding it reveals the
 * full command plus the output.
 *
 * Live output: the engine's SSE stream does NOT carry tool output, but every
 * shell it runs — foreground included — is registered in the shell store, and
 * `session.tool.progress` hands the tool call its `shellID` the moment the
 * shell starts. So `GET /api/shell/{id}/output` is polled (byte cursor,
 * through the shared scheduler) for ANY shell with an id while the call is in
 * flight; the terminal `session.tool.success` (state.content) supersedes the
 * accumulated buffer once the call lands. A failed run may carry partial
 * content, shown under the error.
 */
function ShellTool(props: ToolProps) {
  const command = str(props.input.command);
  const exit = props.meta.exit;
  const shellRef = extractShellRef(props.input, props.meta);
  const inFlight = props.state.status === "running" || props.state.status === "streaming";
  const background = shellRef.background;
  // The shell store is per-location: query it with THIS session's directory
  // (never the proxy's cwd) or a shell outside it answers ShellNotFoundError.
  const location = useStore(
    (s) => s.sessions.find((x) => x.id === s.currentSessionID)?.location?.directory,
  );
  // A backgrounded tool call completes while its shell keeps running: the
  // engine leaves `metadata.status: "running"` and a shell id. Its live/
  // finished state comes from the shell store (one list load per location)
  // and shell lifecycle events — never from a new poller per card.
  const backgroundCandidate =
    !inFlight && props.state.status === "completed" && props.meta.status === "running";
  const runtime = useShellRuntimeStatus(
    backgroundCandidate ? shellRef.id : undefined,
    backgroundCandidate,
    location,
  );
  const backgroundRunning =
    backgroundCandidate && (!runtime.known || runtime.status === "running");
  const running = inFlight || backgroundRunning;
  const liveId = inFlight || backgroundCandidate ? shellRef.id : undefined;
  // Poll the shell store for live output while the call runs. The engine emits
  // the `shellID` from `session.tool.progress` for EVERY shell it runs, so a
  // foreground call is pollable too — not just a backgrounded one. The final
  // `state.content` supersedes the buffer once the call lands. A background
  // shell keeps its id after exit so the last accumulated output stays shown.
  const shellState = useShellOutput(liveId, !!running, location);
  const liveOutput = shellState?.output;
  const output = liveOutput && liveOutput.length > 0 ? liveOutput : props.output;
  const error = props.state.status === "error" ? props.state.error : undefined;
  // While args are still streaming the engine sends raw input text, not a
  // parsed `command` — fall back to it so the header shows progress instead
  // of a bare `$`.
  const commandText = command ?? (props.streamingText ? oneLine(props.streamingText, 200) : undefined);

  return (
    <ShellCard
      command={commandText}
      running={running}
      background={background}
      exit={typeof exit === "number" ? exit : undefined}
      error={error}
      output={output}
      stateKey={props.stateKey}
    />
  );
}

/**
 * The shared shell frame — running and finished are visually identical (same
 * bordered block, same `$ <command>` header). Collapsed to a single line in
 * every state by default; expanding reveals the full command and the output.
 * The user's toggle is remembered per tool part and is never auto-changed
 * when the call settles (running → completed no longer flips the disclosure).
 */
function ShellCard({
  command,
  running,
  background,
  exit,
  error,
  output,
  stateKey,
}: {
  command?: string;
  running: boolean;
  background: boolean;
  exit?: number;
  error?: { type: string; message: string };
  output?: string;
  stateKey?: string;
}) {
  const [open, setOpen] = useState(() =>
    stateKey ? toolDisclosureState.get(stateKey) ?? false : false,
  );
  // A failed shell reads red.
  const accent = error ? "text-[color:var(--surface-critical-strong)]" : "text-[var(--text-base)]";

  return (
    <div className="my-1 overflow-hidden rounded-lg border border-[var(--border-weak-base)] bg-[var(--background-strong)]">
      <button
        type="button"
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            if (stateKey) rememberToolDisclosure(stateKey, next);
            return next;
          });
        }}
        className="flex w-full cursor-pointer items-start gap-1.5 border-b border-[var(--border-weak-base)] bg-[var(--surface-base)] px-2.5 py-1.5 text-left text-xs text-[var(--text-weak)]"
      >
        <ChevronRight
          className={`mt-0.5 size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
        />
        {/* Collapsed = one truncated line; expanded = the whole command. */}
        <span
          className={`min-w-0 flex-1 font-mono ${accent} ${
            open ? "whitespace-pre-wrap break-words" : "truncate"
          }`}
        >
          <span className={`font-mono ${accent}`}>$ </span>
          {command ?? "…"}
        </span>
        {running && (
          <span
            data-oc-tool-running
            className="mt-0.5 flex shrink-0 items-center gap-1 font-mono text-[10px] text-[var(--text-weak)]"
          >
            <Spinner className="size-3 shrink-0 motion-reduce:animate-none" />
            <span>Running</span>
          </span>
        )}
        {background && <BackgroundBadge />}
        {exit !== undefined && exit !== 0 && (
          <span className="shrink-0 font-mono text-[10px] text-[color:var(--surface-critical-strong)]">
            exit {exit}
          </span>
        )}
      </button>
      {open && (
        <div>
          {error && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap border-b border-[color-mix(in_oklch,var(--surface-critical-strong)_30%,transparent)] bg-[var(--surface-critical-weak)] px-2.5 py-2 font-mono text-[10px] text-[color:var(--surface-critical-strong)]">
              {error.type}: {error.message}
            </pre>
          )}
          {output ? (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap px-2.5 py-2 font-mono text-xs leading-relaxed text-[var(--text-base)]">
              {output}
            </pre>
          ) : (
            !error && (
              <p className="px-2.5 py-2 text-xs text-[var(--text-weaker)]">
                {running ? (background ? "(running in the background…)" : "(running…)") : "(no output)"}
              </p>
            )
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Newest meaningful text from a session's stored messages — the same "what
 * is this run doing" cue the RunsPanel rows show, derived read-only from
 * the store. Newest-first, so live assistant progress beats the opening
 * task prompt once the child starts talking.
 */
function latestMessageSnippet(messages: MessageInfo[] | undefined): string | undefined {
  const list = messages ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (!message) continue;
    if (message.type === "user") {
      if (message.text.trim()) return message.text;
    } else if (message.type === "assistant") {
      const text = message.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join(" ")
        .trim();
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * Subagent delegation row. While the child session runs, the label goes
 * live: agent + the child's current title (or its latest message text,
 * mirroring how RunsPanel names subagent rows), with a gutter spinner where
 * the ✓ lands on completion. Clicking still opens the child session.
 */
function SubagentTool(props: ToolProps) {
  const agent = str(props.input.agent) ?? "subagent";
  const description = str(props.input.description);
  const sessionID = str(props.meta.sessionID) ?? str(props.input.sessionID);

  // Resolve the child session like RunsPanel does (read-only): the polled
  // session list first, then the authoritative details cache.
  const child = useStore((s) =>
    sessionID ? s.sessions.find((x) => x.id === sessionID) ?? s.sessionDetails[sessionID] : undefined,
  );
  const childMessages = useStore((s) => (sessionID ? s.messages[sessionID] : undefined));

  const inFlight = props.state.status === "running" || props.state.status === "streaming";
  const liveText = str(child?.title) ?? latestMessageSnippet(childMessages);
  // Live title/snippet wins; description is the parsed-input fallback.
  const detail = liveText ?? description;

  const rowLabel = (detailText: string | undefined) => (
    <>
      <span className="font-medium">{agent}</span>
      {detailText && <span> — {detailText}</span>}
      {sessionID && <span className="ml-1 text-[10px] text-[var(--text-weaker)]">↗ open</span>}
    </>
  );

  return (
    <InlineTool
      {...props}
      icon={props.state.status === "completed" ? "✓" : "│"}
      runningIcon={inFlight ? <Spinner className="size-3" /> : undefined}
      pending="Delegating…"
      onClick={
        sessionID
          ? () => {
              void selectSession(sessionID);
            }
          : undefined
      }
      label={rowLabel(description)}
      runningLabel={inFlight ? (detail ? rowLabel(detail) : <>Delegating…</>) : undefined}
    />
  );
}

// ---- execute (multi-tool runner) -------------------------------------------

/**
 * Nested tool-call entry inside an execute run. The engine currently records
 * tool/status/input (plus tool metadata); output/result/error/duration are
 * accepted defensively for engines that add them later.
 */
type ExecuteCall = {
  tool?: string;
  status?: string;
  input?: unknown;
  output?: unknown;
  result?: unknown;
  error?: unknown;
  duration?: unknown;
  durationMs?: unknown;
  time?: unknown;
  metadata?: unknown;
};

function executeValue(value: unknown): unknown {
  if (value == null) return undefined;
  if (Array.isArray(value)) {
    const text = value
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          const t = (part as { text?: unknown }).text;
          if (typeof t === "string") return t;
        }
        try {
          return JSON.stringify(part) ?? String(part);
        } catch {
          return String(part);
        }
      })
      .join("\n")
      .trim();
    return text || undefined;
  }
  if (typeof value === "string") return value.trim() || undefined;
  return value;
}

function executeCallError(value: unknown): string | undefined {
  if (value == null || value === false) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "object") {
    const e = value as { type?: unknown; message?: unknown; text?: unknown };
    const message = str(e.message) ?? str(e.text);
    if (message) {
      const type = str(e.type);
      return type ? `${type}: ${message}` : message;
    }
    const nested = executeValue(value);
    return typeof nested === "string" ? nested : undefined;
  }
  return String(value);
}

function executeCallDuration(call: ExecuteCall): string | undefined {
  for (const candidate of [call.durationMs, call.duration]) {
    const text = durationText(candidate);
    if (text) return text;
  }
  const time = call.time;
  if (time && typeof time === "object") {
    const t = time as { started?: unknown; start?: unknown; completed?: unknown; end?: unknown };
    const start = typeof t.started === "number" ? t.started : typeof t.start === "number" ? t.start : undefined;
    const end = typeof t.completed === "number" ? t.completed : typeof t.end === "number" ? t.end : undefined;
    if (start !== undefined && end !== undefined && end >= start) return formatDuration(end - start);
  }
  return undefined;
}

/** Cheap ` [k=short(v)]…` argument preview (max 3 values, never pretty-printed). */
function executeArgPreview(input: unknown): string {
  if (input == null) return "";
  const entries: [string, unknown][] =
    typeof input === "object" && !Array.isArray(input)
      ? Object.entries(input as Record<string, unknown>)
      : [["input", input]];
  const pairs: string[] = [];
  for (const [key, value] of entries) {
    if (pairs.length >= 3) break;
    if (value === undefined || value === null || value === "") continue;
    const raw =
      typeof value === "string"
        ? value
        : (() => {
            try {
              return JSON.stringify(value) ?? String(value);
            } catch {
              return String(value);
            }
          })();
    if (!raw || raw === "{}" || raw === "[]") continue;
    pairs.push(`[${key}=${oneLine(raw, 80)}]`);
  }
  return pairs.length > 0 ? ` ${pairs.join(" ")}` : "";
}

function ExecuteTool(props: ToolProps) {
  const [open, toggleOpen] = useToolDisclosure(props.stateKey, false);
  // metadata.error arrives as a boolean flag OR an object ({type,message})
  // depending on which layer produced the failure — handle both.
  const metaError =
    typeof props.meta.error === "object" && props.meta.error !== null
      ? (props.meta.error as { type?: string; message?: string })
      : undefined;
  const hasError = props.meta.error === true || !!metaError?.message || !!props.error;
  const running = props.state.status === "running" || props.state.status === "streaming";
  const errorDetail = props.error
    ? errorTextOf(props.error)
    : metaError?.message
      ? metaError.type
        ? `${metaError.type}: ${metaError.message}`
        : metaError.message
      : undefined;
  const rawCalls = Array.isArray(props.meta.toolCalls)
    ? (props.meta.toolCalls as ExecuteCall[])
    : [];
  const rows = rawCalls.map((call, index) => (
    <ToolCallRow key={index} call={call} index={index} parentKey={props.stateKey} />
  ));
  const collapsedOutput =
    !open && hasError && props.output
      ? collapseText(props.output, {
          maxLines: EXECUTE_COLLAPSE_LINES,
          maxChars: COLLAPSE_CHAR_BUDGET,
        })
      : undefined;
  const code =
    str(props.input.code) ??
    (props.state.status === "streaming" ? str(props.streamingText) : undefined);
  const detail = (
    <ToolDetail
      tool="execute"
      status={hasError ? "error" : props.state.status}
      duration={durationText(toolDurationMs(props.part))}
      running={running}
      code={code}
      codeLang="javascript"
      middle={rows}
      result={props.output}
      error={errorDetail}
      showRequest={false}
      emptyResultText="(no result)"
    />
  );
  return (
    <div className="py-0.5 pl-1 text-xs" data-oc-tool-execute>
      <button
        type="button"
        aria-expanded={open}
        onClick={toggleOpen}
        className="-mx-1 flex w-[calc(100%+0.5rem)] min-w-0 cursor-pointer items-center gap-2 rounded px-1 text-left hover:bg-[color:var(--surface-base-hover)]"
      >
        <span
          className={`w-3 shrink-0 text-center font-mono ${
            hasError ? "text-[color:var(--surface-critical-strong)]" : "text-[var(--text-weaker)]"
          }`}
        >
          {hasError ? "✗" : props.state.status === "completed" ? "✓" : "│"}
        </span>
        {running ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-[var(--text-base)]">
            <Spinner className="size-3 shrink-0 motion-reduce:animate-none" /> execute
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[var(--text-weak)]">execute</span>
        )}
        <ChevronRight
          className={`size-3 shrink-0 text-[var(--text-weaker)] transition-transform ${open ? "rotate-90" : ""}`}
        />
      </button>
      {!open && rows}
      {!open && errorDetail && (
        <pre className="ml-5 mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-[color:var(--surface-critical-strong)]">
          {errorDetail}
        </pre>
      )}
      {!open && collapsedOutput && errorDetail === undefined && (
        <pre className="ml-5 mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-[color:var(--surface-critical-strong)]">
          {collapsedOutput.text}
          {collapsedOutput.collapsed ? "\n…" : ""}
        </pre>
      )}
      {open && <div className="ml-5">{detail}</div>}
    </div>
  );
}

const GenericTool = memo(function GenericTool(props: ToolProps & { name: string }) {
  const info = toolTitleInfo(props.name);
  const summary = useMemo(
    () =>
      Object.entries(props.input)
        .filter(([, v]) => typeof v === "string" || typeof v === "number")
        .slice(0, 2)
        .map(([k, v]) => `${k}: ${oneLine(String(v), 40)}`)
        .join("  "),
    [props.input],
  );
  const running = props.state.status === "running" || props.state.status === "streaming";
  const titleNode = info.server ? (
    <>
      <span className="font-medium">{info.server}</span>
      <span className="text-[var(--text-weaker)]"> › </span>
      <span className="font-medium">{info.tool}</span>
    </>
  ) : (
    <span className="font-medium">{info.tool}</span>
  );
  const pending = `${info.full}…`;
  const detail = (
    <ToolDetail
      server={info.server}
      tool={info.tool}
      status={props.state.status}
      duration={durationText(toolDurationMs(props.part))}
      running={running}
      result={props.output}
      error={props.error}
      request={requestPayload(props)}
      showRequest
      emptyResultText="(no result)"
    />
  );
  return (
    <InlineTool
      {...props}
      icon="⚙"
      pending={pending}
      runningIcon={<Spinner className="size-3 motion-reduce:animate-none" />}
      runningLabel={<span className="font-medium">{info.full}</span>}
      label={
        <>
          {titleNode}
          {summary && <span className="font-mono text-[var(--text-weaker)]"> {summary}</span>}
        </>
      }
      detail={detail}
    />
  );
});

function CodeBlock({ code }: { code: string }) {
  const lines = code.split("\n");
  return (
    <div className="max-h-64 overflow-auto font-mono text-xs leading-relaxed">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((line, i) => (
            <tr key={i}>
              <td className="w-10 shrink-0 select-none border-r border-[var(--border-weak-base)] pr-2 text-right align-top text-[var(--text-weaker)]">
                {i + 1}
              </td>
              <td className="whitespace-pre-wrap break-all pl-2.5 text-[var(--text-base)]">{line || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-registration (spec §5.3): the card plus every rich per-tool view is
// its own registered unit. `tool:<name>` (replace, with fall-through) owns
// whole-card takeovers; `tool.edit` etc. own one tool's view.
// ---------------------------------------------------------------------------
autoRegister({
  "tool.card": (p) => <ToolCard {...(p as unknown as { part: ToolPart; stateKey?: string })} />,
  "tool.edit": (p) => <EditTool {...(p as unknown as ToolProps)} />,
  "tool.write": (p) => <WriteTool {...(p as unknown as ToolProps)} />,
  "tool.shell": (p) => <ShellTool {...(p as unknown as ToolProps)} />,
  "tool.subagent": (p) => <SubagentTool {...(p as unknown as ToolProps)} />,
  "tool.execute": (p) => <ExecuteTool {...(p as unknown as ToolProps)} />,
  "tool.read": (p) => <ReadTool {...(p as unknown as ToolProps)} />,
  "tool.generic": (p) => <GenericTool {...(p as unknown as ToolProps & { name: string })} />,
});
