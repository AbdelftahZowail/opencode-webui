import { createElement } from "react";

export const id = "machine-badge-ext";

type Api = {
  register: (ext: Record<string, unknown>) => void;
};

const api = (globalThis as unknown as { __opencodeUI?: Api }).__opencodeUI;

if (api && typeof api.register === "function") {
  api.register({
    kind: "replace",
    id: "machine-badge-ext.badge",
    target: "machine.badge",
    priority: 10,
    render: (props: Record<string, unknown>) =>
      createElement(
        "span",
        {
          "data-oc-test-machine-badge": String(props.machineID ?? ""),
          className: "shrink-0 font-mono text-[9px] text-[var(--text-weaker)]",
        },
        String(props.machineID ?? ""),
      ),
  });
}
