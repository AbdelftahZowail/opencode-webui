/** App-wide catalog instances (one shared cache per data source). */
import { api } from "../api/client";
import type { AgentInfo, CommandInfo, ModelInfo, SkillInfo } from "../api/types";
import type { McpResource, ReferenceInfo } from "../api/client";
import { catalogFor } from "./catalog";

export const commandsCatalog = catalogFor<CommandInfo[]>(
  "commands",
  () => api.commands().catch(() => [] as CommandInfo[]),
  { events: ["command.updated", "config.updated"] },
);

export const skillsCatalog = catalogFor<SkillInfo[]>(
  "skills",
  () => api.skills().catch(() => [] as SkillInfo[]),
  { events: ["skill.updated", "mcp.skills.changed", "config.updated"] },
);

export const agentsCatalog = catalogFor<AgentInfo[]>(
  "agents",
  () => api.agents().catch(() => [] as AgentInfo[]),
  { events: ["agent.updated", "config.updated"] },
);

export const modelsCatalog = catalogFor<ModelInfo[]>(
  "models",
  () => api.models().catch(() => [] as ModelInfo[]),
  { events: ["model.updated", "provider.updated", "config.updated"] },
);

export const referencesCatalog = catalogFor<ReferenceInfo[]>(
  "references",
  () => api.referenceList().then((r) => r.data).catch(() => [] as ReferenceInfo[]),
  { events: ["reference.updated", "config.updated"] },
);

export function mcpResourcesCatalog(location?: string) {
  return catalogFor<McpResource[]>(
    `mcpResources:${location ?? ""}`,
    () =>
      api
        .mcpResource(location ? { directory: location } : undefined)
        .then((r) => r.data.resources)
        .catch(() => [] as McpResource[]),
    {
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
