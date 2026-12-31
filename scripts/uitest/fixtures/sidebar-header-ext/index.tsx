import { createElement } from "react";

export const id = "sidebar-header-ext";

type Api = {
  register: (ext: Record<string, unknown>) => void;
};

const api = (globalThis as unknown as { __opencodeUI?: Api }).__opencodeUI;

if (api && typeof api.register === "function") {
  const button = (label: string) =>
    createElement(
      "button",
      {
        type: "button",
        "data-oc-ext-header": label,
        title: `Extension action ${label}`,
        className:
          "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-[var(--text-base)] hover:bg-[var(--surface-base-hover)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:size-10",
      },
      label,
    );
  api.register({
    kind: "contribute",
    id: "sidebar-header-ext.a",
    collection: "slot:sidebar.header.actions",
    item: { render: () => button("A") },
  });
  api.register({
    kind: "contribute",
    id: "sidebar-header-ext.b",
    collection: "slot:sidebar.header.actions",
    item: { render: () => button("B") },
  });
  api.register({
    kind: "contribute",
    id: "sidebar-header-ext",
    collection: "settings",
    item: {
      title: "Fixture settings",
      description: "A settings section contributed by the header extension fixture.",
      render: () => createElement("div", { "data-oc-fixture-settings": "true" }, "Fixture settings body"),
    },
  });
  api.register({
    kind: "contribute",
    id: "sidebar-header-ext.page",
    collection: "pages",
    item: {
      title: "Fixture page",
      description: "A test page from the header extension fixture.",
      render: () => createElement("div", { "data-oc-fixture-page": "true" }, "Fixture page"),
    },
  });
}
