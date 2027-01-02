import { autoRegister } from "../extensions/registry";
import { ChatFinder, type ChatFinderProps } from "./ChatFinder";

/**
 * Target wrapper for the one chat finder (formerly the session list dialog).
 * Split view mounts ChatFinder directly with its own mode/exclusion props.
 */
export function SessionListDialog(props: ChatFinderProps) {
  return <ChatFinder {...props} />;
}

autoRegister({
  "sessionList.dialog": (p) => (
    <SessionListDialog {...(p as unknown as ChatFinderProps)} />
  ),
});
