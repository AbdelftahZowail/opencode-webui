/**
 * Prompt submission with PromptInput.SkillAttachment entries. The REST client
 * does not expose the `skills` field on its prompt wrappers yet; skills added
 * from the composer still ride the same `/api/session/{id}/prompt` contract.
 */
import type { InboxInfo } from "../api/types";
import type { PromptFile } from "../api/client";

export interface PromptSkillAttachment {
  id: string;
  mention?: { start: number; end: number; text: string };
}

export async function promptWithSkills(
  sessionID: string,
  text: string,
  opts: {
    files?: PromptFile[];
    skills: PromptSkillAttachment[];
    delivery?: "steer" | "queue";
  },
): Promise<InboxInfo> {
  const body: Record<string, unknown> = { text, skills: opts.skills };
  if (opts.files && opts.files.length > 0) body.files = opts.files;
  if (opts.delivery) body.delivery = opts.delivery;
  const res = await fetch(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const parsed = (await res.json()) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      /* plain error body */
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  const parsed = (await res.json()) as { data?: InboxInfo } | InboxInfo;
  return (parsed as { data?: InboxInfo }).data ?? (parsed as InboxInfo);
}
