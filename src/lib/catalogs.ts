/** App-wide catalog instances (one shared cache per data source and machine). */
import { api } from "../api/client";
import type { AgentInfo, CommandInfo, ModelInfo, SkillInfo } from "../api/types";
import type { McpResource, ReferenceInfo } from "../api/client";
import { catalogFor, type Catalog } from "./catalog";
import { getFocusedMachine, remoteMachineId } from "./machines";

/** Resolve the machine key: explicit null = local, undefined = focused machine. */
function machineKey(machine?: string | null): string {
  if (machine === undefined) return getFocusedMachine() ?? "";
  return remoteMachineId(machine) ?? "";
}

function targetFor(key: string): string | null {
  return key === "" ? null : key;
}

const shared = new Map<string, Catalog<unknown>>();
function keyed<T>(
  name: string,
  machine: string | null | undefined,
  build: (target: string | null) => Promise<T>,
  opts: { events?: string[]; location?: string },
): Catalog<T> {
  const key = machineKey(machine);
  const cacheKey = `${name}:${key}${opts.location !== undefined ? `\u0000${opts.location}` : ""}`;
  let catalog = shared.get(cacheKey) as Catalog<T> | undefined;
  if (!catalog) {
    catalog = catalogFor(cacheKey, () => build(targetFor(key)), { events: opts.events });
    shared.set(cacheKey, catalog as Catalog<unknown>);
  }
  return catalog;
}

export function commandsCatalog(machine?: string | null): Catalog<CommandInfo[]> {
  return keyed("commands", machine, (target) => api.commands(target).catch(() => [] as CommandInfo[]), {
    events: ["command.updated", "config.updated"],
  });
}

export function skillsCatalog(machine?: string | null): Catalog<SkillInfo[]> {
  return keyed("skills", machine, (target) => api.skills(target).catch(() => [] as SkillInfo[]), {
    events: ["skill.updated", "mcp.skills.changed", "config.updated"],
  });
}

export function agentsCatalog(machine?: string | null): Catalog<AgentInfo[]> {
  return keyed("agents", machine, (target) => api.agents(target).catch(() => [] as AgentInfo[]), {
    events: ["agent.updated", "config.updated"],
  });
}

export function modelsCatalog(machine?: string | null): Catalog<ModelInfo[]> {
  // No catch: a failed load surfaces as `error` (so the model picker can
  // offer Retry and a later call retries) and leaves any cached rows intact.
  return keyed("models", machine, (target) => api.models(target), {
    events: ["model.updated", "provider.updated", "config.updated"],
  });
}

export function referencesCatalog(machine?: string | null): Catalog<ReferenceInfo[]> {
  return keyed(
    "references",
    machine,
    (target) => api.referenceList(target).then((r) => r.data).catch(() => [] as ReferenceInfo[]),
    { events: ["reference.updated", "config.updated"] },
  );
}

export function mcpResourcesCatalog(location?: string, machine?: string | null): Catalog<McpResource[]> {
  return keyed(
    "mcpResources",
    machine,
    (target) =>
      api
        .mcpResource({
          ...(location ? { directory: location } : {}),
          machine: target,
        })
        .then((r) => r.data.resources)
        .catch(() => [] as McpResource[]),
    {
      location: location ?? "",
      events: [
        "mcp.resources.changed",
        "mcp.status.changed",
        "mcp.prompts.changed",
        "mcp.tools.changed",
        "config.updated",
      ],
    },
  );
}

/**
 * Make sure the lazy skills catalog has loaded (the submit path needs it to
 * tell a typed `/skill text` from a literal message). Resolves with the
 * cached list when already loaded; shares the single in-flight fetch.
 */
export function ensureSkillsLoaded(machine?: string | null): Promise<SkillInfo[]> {
  return skillsCatalog(machine).ensure().then((list) => list ?? []);
}
