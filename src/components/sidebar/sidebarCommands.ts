import { childSessionsOf, getState } from "../../store";
import { register, type PaletteContribution } from "../../extensions/registry";
import { getSidebarPrefs } from "./sidebarPrefs";
import { getSessionFlags, isSessionSettled } from "./sessionFlags";
import { toggleSessionSettled } from "./sidebarActions";

let registered = false;

export function ensureSidebarCommands(): void {
  if (registered) return;
  registered = true;
  register({
    kind: "contribute",
    id: "core.sidebar.settle",
    collection: "palette",
    order: 50,
    item: {
      title: "Settle / un-settle current session",
      run: ({ sessionID }: { sessionID?: string }) => {
        if (!sessionID) return;
        const state = getState();
        const session = state.sessions.find((s) => s.id === sessionID) ?? state.sessionDetails[sessionID];
        if (!session) return;
        const pending = (id: string) =>
          state.permissions.some((p) => p.sessionID === id) ||
          state.questions.some((q) => q.sessionID === id) ||
          state.forms.some((f) => f.sessionID === id);
        const children = childSessionsOf(state.sessions, session.id);
        const blocked =
          !!state.running[session.id] ||
          !!state.queued[session.id] ||
          state.activeIDs.includes(session.id) ||
          pending(session.id) ||
          children.some((c) => !!state.running[c.id] || !!state.queued[c.id] || state.activeIDs.includes(c.id) || pending(c.id));
        const settled = isSessionSettled(session, getSessionFlags()[session.id], {
          autoSettleDays: getSidebarPrefs().autoSettleDays,
          blocked,
        });
        toggleSessionSettled(session.id, session.title ?? "Untitled session", settled);
      },
    } satisfies PaletteContribution,
  });
}
