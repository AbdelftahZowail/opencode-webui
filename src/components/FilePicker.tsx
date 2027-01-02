import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Bot, BookMarked, Cpu, File, Folder, Laptop, MessageSquare, Monitor, Plug, Sparkles } from "lucide-react";
import { api } from "../api/client";
import type { FsEntry, McpResource, ReferenceInfo } from "../api/client";
import type { AgentInfo, ModelInfo, SkillInfo } from "../api/types";
import { frecencyScore } from "../lib/frecency";
import { useCatalog } from "../lib/catalog";
import {
  agentsCatalog,
  mcpResourcesCatalog,
  modelsCatalog,
  referencesCatalog,
  skillsCatalog,
} from "../lib/catalogs";
import { loadFrecency, recordFileUsage } from "../lib/frecencyStore";
import { useMachines, type Machine } from "../lib/machines";
import { machineMentionToken } from "../lib/machineMentions";
import {
  chatDisplayTitle,
  chatMentionToken,
  chatTargetForSession,
  type ChatMentionTarget,
} from "../lib/chatMentions";
import { findHome, workspaceName } from "../lib/workspaces";
import { useStore } from "../store";
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";

/** The kinds an `@` reference can resolve to (parity R8, plus machines/models). */
export type MentionKind = "file" | "agent" | "skill" | "mcp" | "reference" | "machine" | "model" | "chat";

/** What the composer receives when a mention row is picked. */
export interface MentionPick {
  kind: MentionKind;
  /** The token inserted into the composer, including the leading `@`. */
  mention: string;
  entry?: FsEntry;
  agent?: AgentInfo;
  skill?: SkillInfo;
  resource?: McpResource;
  reference?: ReferenceInfo;
  machine?: Machine;
  model?: ModelInfo;
  chat?: ChatMentionTarget;
}

interface FilePickerProps {
  open: boolean;
  query: string;
  location?: string;
  /** Owning machine of the focused session/draft (null = local). */
  machine?: string | null;
  /** Current chat, left out of the Chats group. */
  currentSessionID?: string;
  onOpenChange: (open: boolean) => void;
  onPick: (pick: MentionPick) => void;
  children: ReactNode;
}

/** v2 caps the `@` autocomplete at ten rows (`autocomplete.tsx:501-520`). */
const MENTION_LIMIT = 10;

const KIND_LABEL: Record<MentionKind, string> = {
  chat: "chat",
  machine: "machine",
  model: "model",
  file: "file",
  agent: "agent",
  skill: "skill",
  mcp: "mcp",
  reference: "ref",
};

const GROUP_LABEL: Record<MentionKind, string> = {
  chat: "Chats",
  machine: "Machines",
  model: "Models",
  file: "Files",
  agent: "Agents",
  skill: "Skills",
  mcp: "MCP resources",
  reference: "References",
};

// ---- catalogs (shared stale-while-revalidate cache) -----------------------
//
// Agents / skills / MCP resources / reference aliases / models are the "beyond
// files" `@` targets. They share one cache with the composer; opening the `@`
// menu refreshes stale entries (at most every 5 s) while cached rows render at
// once. Machines come from the paired-machine snapshot already in memory.

const EMPTY_AGENTS: AgentInfo[] = [];
const EMPTY_SKILLS: SkillInfo[] = [];
const EMPTY_MODELS: ModelInfo[] = [];
const EMPTY_RESOURCES: McpResource[] = [];
const EMPTY_REFERENCES: ReferenceInfo[] = [];

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i === needle.length) return true;
  }
  return i === needle.length;
}

/**
 * Dependency-free fuzzy score over one or more target strings. Mirrors the
 * composer's slash matcher (prefix > substring > subsequence) and returns 0 on
 * no match so frecency only ever reorders real matches.
 */
function fuzzyScore(query: string, ...targets: string[]): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  let best = 0;
  for (const target of targets) {
    const t = target.toLowerCase();
    if (!t) continue;
    const base = t.split("/").pop() ?? t;
    if (t === q || base === q) best = Math.max(best, 1000);
    else if (t.startsWith(q) || base.startsWith(q)) best = Math.max(best, 700);
    else if (t.includes(q)) best = Math.max(best, 300);
    else if (isSubsequence(q, t)) best = Math.max(best, 100);
  }
  return best;
}

interface MentionItem {
  key: string;
  kind: MentionKind;
  label: string;
  search: string;
  mention: string;
  /** Right-side hint (provider for models, online state for machines, kind otherwise). */
  hint: string;
  icon: ReactNode;
  entry?: FsEntry;
  agent?: AgentInfo;
  skill?: SkillInfo;
  resource?: McpResource;
  reference?: ReferenceInfo;
  machine?: Machine;
  model?: ModelInfo;
  chat?: ChatMentionTarget;
}

function toPick(item: MentionItem): MentionPick {
  return {
    kind: item.kind,
    mention: item.mention,
    entry: item.entry,
    agent: item.agent,
    skill: item.skill,
    resource: item.resource,
    reference: item.reference,
    machine: item.machine,
    model: item.model,
    chat: item.chat,
  };
}

/**
 * @-mention autocomplete (parity R8): files, paired machines, recent chats,
 * enabled models, agents, skills, MCP resources and reference aliases in ONE
 * fuzzy + frecency-ranked list, capped at ten and rendered under small group
 * labels.
 * The popover hosts a <Command> instance whose selection is driven
 * IMPERATIVELY from the wrapped textarea's onKeyDown (Composer routes
 * ArrowUp/Down to commandMove and Enter/Tab to commandSelectActive) — no
 * document-level keys.
 */
export function FilePicker({ open, query, location, machine, currentSessionID, onOpenChange, onPick, children }: FilePickerProps) {
  const [files, setFiles] = useState<FsEntry[]>([]);
  const [resolvedLocation, setResolvedLocation] = useState<string | undefined>(location);
  const { self, machines, paired } = useMachines();
  const sessions = useStore((s) => s.sessions);
  const agentsCat = useMemo(() => agentsCatalog(machine), [machine]);
  const skillsCat = useMemo(() => skillsCatalog(machine), [machine]);
  const referencesCat = useMemo(() => referencesCatalog(machine), [machine]);
  const modelsCat = useMemo(() => modelsCatalog(machine), [machine]);
  const agents = useCatalog(agentsCat, EMPTY_AGENTS, { active: open });
  const skills = useCatalog(skillsCat, EMPTY_SKILLS, { active: open });
  const references = useCatalog(referencesCat, EMPTY_REFERENCES, { active: open });
  // Model mentions follow T3: at least two typed characters, so one letter
  // never fills the `@` menu with models and pushes files out. The catalog
  // itself is the composer's eager in-memory one (no extra load).
  const modelQueryActive = open && query.trim().length >= 2;
  const models = useCatalog(modelsCat, EMPTY_MODELS, { active: modelQueryActive });
  const resourcesCatalog = useMemo(() => mcpResourcesCatalog(resolvedLocation, machine), [resolvedLocation, machine]);
  const resources = useCatalog(resourcesCatalog, EMPTY_RESOURCES, { active: open });
  const cat = useMemo(
    () => ({ agents, skills, resources, references, models }),
    [agents, skills, resources, references, models],
  );

  // Session location can arrive after the picker mounts (session list/hydration);
  // keep the workspace in sync so relative file picks resolve in that session.
  useEffect(() => {
    if (location !== undefined) setResolvedLocation(location);
  }, [location]);

  useEffect(() => {
    if (open && !location && !resolvedLocation) {
      void api
        .location(machine)
        .then((loc) => setResolvedLocation(loc.directory))
        .catch(() => undefined);
    }
  }, [open, location, resolvedLocation, machine]);

  useEffect(() => {
    if (!open) {
      setFiles([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .fsFind(query, { location: resolvedLocation, limit: 20, machine })
        .then((res) => {
          if (!cancelled) setFiles(res.data);
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, resolvedLocation, machine]);

  const fileFrecency = useMemo(() => loadFrecency(resolvedLocation), [resolvedLocation]);
  const globalFrecency = useMemo(() => loadFrecency(undefined), []);

  const items = useMemo<MentionItem[]>(() => {
    const q = query.trim();
    const machineItems: MentionItem[] = paired
      ? [self, ...machines]
          .filter((m): m is Machine => !!m)
          .map((m) => ({
            key: `machine:${m.id}`,
            kind: "machine" as const,
            label: m.name,
            search: `${m.name} ${m.id} ${m.self ? "this machine" : ""}`,
            mention: machineMentionToken(m),
            hint: m.self ? "this machine" : m.online ? "machine" : "offline",
            icon: m.self ? (
              <Monitor className="text-[color:var(--text-weak)]" />
            ) : (
              <Laptop className="text-[color:var(--text-weak)]" />
            ),
            machine: m,
          }))
      : [];
    const chatCandidates = sessions
      .filter((s) => s.id !== currentSessionID)
      .filter((s) => !s.parentID && !s.time?.archived)
      .filter((s) => {
        if (!s.machine) return true;
        if (self && s.machine === self.id) return true;
        const owner = machines.find((m) => m.id === s.machine);
        return !!owner && owner.online;
      })
      .slice()
      .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
    const chatHome = findHome(sessions.map((s) => s.location?.directory));
    const chatRanked = chatCandidates
      .map((s) => ({ session: s, target: chatTargetForSession(s, self, machines) }))
      .map(({ session, target }, index) => ({
        session,
        target,
        index,
        score: fuzzyScore(q, target.title),
      }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, 5);
    const chatItems: MentionItem[] = chatRanked.map(({ session, target }) => {
      const project = workspaceName(session.location?.directory, chatHome);
      const machineLabel = target.machineId && target.machineId !== self?.id ? target.machineName : "this machine";
      return {
        key: `chat:${target.id}`,
        kind: "chat" as const,
        label: chatDisplayTitle(session.title),
        search: target.title,
        mention: chatMentionToken(target),
        hint: `${project} · ${machineLabel}`,
        icon: <MessageSquare className="text-[color:var(--text-interaction-base)]" />,
        chat: target,
      };
    });
    const modelItems: MentionItem[] =
      q.length >= 2
        ? cat.models
            .filter((m) => m.enabled)
            .map((m) => ({
              key: `model:${m.providerID}/${m.modelID}`,
              kind: "model" as const,
              label: m.name,
              search: `${m.name} ${m.modelID} ${m.providerID} ${m.id}`,
              mention: `@${m.name}`,
              hint: m.providerID,
              icon: <Cpu className="text-[color:var(--text-interactive-base)]" />,
              model: m,
            }))
        : [];
    const all: MentionItem[] = [
      ...machineItems,
      ...chatItems,
      ...modelItems,
      ...files.map((entry) => ({
        key: entry.path,
        kind: "file" as const,
        label: entry.path,
        search: entry.path,
        mention: `@${entry.path}`,
        hint: KIND_LABEL.file,
        icon:
          entry.type === "directory" ? (
            <Folder className="text-[color:var(--text-weak)]" />
          ) : (
            <File className="text-[color:var(--text-weak)]" />
          ),
        entry,
      })),
      ...cat.agents.map((agent) => ({
        key: `agent:${agent.id}`,
        kind: "agent" as const,
        label: agent.name,
        search: `${agent.name} ${agent.id}`,
        mention: `@${agent.name}`,
        hint: KIND_LABEL.agent,
        icon: <Bot className="text-[color:var(--text-interactive-base)]" />,
        agent,
      })),
      ...cat.skills.map((skill) => ({
        key: `skill:${skill.id}`,
        kind: "skill" as const,
        label: skill.name,
        search: `${skill.name} ${skill.id}`,
        mention: `@${skill.name}`,
        hint: KIND_LABEL.skill,
        icon: <Sparkles className="text-[color:var(--text-interactive-base)]" />,
        skill,
      })),
      ...cat.resources.map((resource) => ({
        key: `mcp:${resource.server}:${resource.uri}`,
        kind: "mcp" as const,
        label: resource.name,
        search: `${resource.name} ${resource.uri} ${resource.server}`,
        mention: `@${resource.uri}`,
        hint: KIND_LABEL.mcp,
        icon: <Plug className="text-[color:var(--text-weak)]" />,
        resource,
      })),
      ...cat.references.map((reference) => ({
        key: `ref:${reference.name}`,
        kind: "reference" as const,
        label: reference.name,
        search: `${reference.name} ${reference.path}`,
        mention: `@${reference.name}`,
        hint: KIND_LABEL.reference,
        icon: <BookMarked className="text-[color:var(--text-weak)]" />,
        reference,
      })),
    ];
    const ranked = all
      .map((item, index) => ({
        item,
        index,
        score:
          fuzzyScore(query, item.search, item.label) *
          (1 + frecencyScore((item.kind === "file" ? fileFrecency : globalFrecency)[item.key])),
      }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, MENTION_LIMIT)
      .map((row) => row.item);
    return ranked;
  }, [files, cat, query, fileFrecency, globalFrecency, paired, self, machines, sessions, currentSessionID]);

  // Group the top rows by kind, best-ranked group first; each group keeps its
  // ranked order inside the section.
  const groups = useMemo(() => {
    const byKind = new Map<MentionKind, MentionItem[]>();
    for (const item of items) {
      const list = byKind.get(item.kind);
      if (list) list.push(item);
      else byKind.set(item.kind, [item]);
    }
    return [...byKind.entries()];
  }, [items]);

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent side="top" align="start" sideOffset={8} className="w-[min(26rem,calc(100vw-2rem))] p-0">
        <Command>
          <CommandList>
            {items.length > 0 ? (
              groups.map(([kind, rows]) => (
                <CommandGroup
                  key={kind}
                  data-oc-mention-group={kind}
                  heading={GROUP_LABEL[kind]}
                >
                  {rows.map((item) => (
                    <CommandItem
                      key={item.key}
                      value={item.key}
                      data-oc-mention-kind={item.kind}
                      onSelect={() => {
                        // Record the pick where it is observed — the same moment
                        // v2's autocomplete records frecency. Files are scoped to
                        // the project; global kinds share the no-directory bucket.
                        recordFileUsage(item.kind === "file" ? resolvedLocation : undefined, item.key);
                        onPick(toPick(item));
                      }}
                    >
                      {item.icon}
                      <span className="min-w-0 truncate font-mono text-[color:var(--text-strong)]">
                        {item.label}
                      </span>
                      <span
                        title={item.hint}
                        className="ml-auto min-w-0 max-w-[65%] truncate pl-2 text-[10px] text-[color:var(--text-weaker)]"
                      >
                        {item.hint}
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))
            ) : (
              // Own empty state: <CommandEmpty> keys off the internal query,
              // which this picker never uses (the filter is done above).
              <div className="py-6 text-center text-sm text-[color:var(--text-weaker)]">
                No matching references
              </div>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
