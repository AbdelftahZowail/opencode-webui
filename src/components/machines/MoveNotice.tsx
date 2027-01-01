import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { MessageInfo } from "../../api/types";
import { autoRegister } from "../../extensions/registry";
import { moveNoticeLine, readMoveNotice } from "../../lib/moveNotice";
import { Marker, MarkerContent } from "../ui/marker";

/**
 * Quiet in-chat divider for a completed move (one short line; the not-sent
 * list opens on click). The synthetic message also carries the short context
 * sentence the agent sees. Targets: `message.moveNotice`.
 */
export function MoveNotice({ message }: { message: MessageInfo }) {
  const notice = readMoveNotice(message);
  const [open, setOpen] = useState(false);
  if (!notice) return null;
  const line = moveNoticeLine(notice);
  const hasList =
    notice.leftBehind.length > 0 || !!notice.leftBehindPath || notice.leftBehindCount > 0;
  return (
    <div className="mb-3.5 flex w-full justify-center" data-oc-move-notice={notice.role}>
      <Marker variant="separator" className="text-xs">
        <MarkerContent className="text-xs text-[var(--text-weak)]">
          {hasList ? (
            <button
              type="button"
              data-oc-move-notice-toggle
              aria-expanded={open}
              title={notice.directory ? `Folder: ${notice.directory}` : undefined}
              onClick={() => setOpen((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm hover:text-[var(--text-base)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
            >
              <span>{line}</span>
              <ChevronRight
                className={`size-3 transition-transform ${open ? "rotate-90" : ""}`}
                aria-hidden
              />
            </button>
          ) : (
            <span title={notice.directory ? `Folder: ${notice.directory}` : undefined}>{line}</span>
          )}
          {open && hasList && (
            <span className="mt-1 block text-start" data-oc-move-notice-list>
              {notice.leftBehind.length > 0 ? (
                notice.leftBehind.map((entry, i) => (
                  <span key={i} className="block">
                    {entry}
                  </span>
                ))
              ) : (
                <span className="block">{notice.leftBehindCount} path(s) not sent</span>
              )}
              {notice.leftBehindPath && (
                <span className="mt-0.5 block break-all text-[10px] text-[var(--text-weaker)]">
                  Full list: {notice.leftBehindPath}
                </span>
              )}
            </span>
          )}
        </MarkerContent>
      </Marker>
    </div>
  );
}

autoRegister({
  "message.moveNotice": (p) => <MoveNotice message={p.message as MessageInfo} />,
});
