#!/usr/bin/env bun
/**
 * Exact message-fingerprint repaint check — the real `MessageItem` in real Chrome.
 *
 *   bun run scripts/uitest/fingerprint-check.ts
 *
 * Mounts the real memoized MessageItem, expands a completed shell tool card,
 * then replaces the message object with changes that keep part counts and text
 * lengths identical (or grow only a tool's content text, with the same array
 * length). An exact fingerprint must repaint each change; length/count
 * fingerprinting drops the update and the DOM stays stale.
 *
 * Test-only file: writes a scratch fixture inside the repo and touches neither
 * src/ nor server/.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildEntryBundle, sleep, withDomPage, type DomSession } from "./dom-harness";

const REPO = join(import.meta.dir, "..", "..");
const scratch = mkdtempSync(join(REPO, ".uitest-fingerprint-"));

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const entryPath = join(scratch, "entry.tsx");
await Bun.write(
  entryPath,
  `
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { MessageItem } from ${JSON.stringify(join(REPO, "src/components/MessageItem.tsx"))};
import ${JSON.stringify(join(REPO, "src/components/ToolCard.tsx"))};

type Msg = Parameters<typeof MessageItem>[0]["message"];

function makeMessage(text: string, output: string): Msg {
  return {
    id: "msg_fingerprint_fixture",
    type: "assistant",
    time: { created: 1, completed: 2 },
    finish: "stop",
    agent: "assistant",
    content: [
      { type: "text", text },
      {
        type: "tool",
        id: "tool_fingerprint_fixture",
        name: "shell",
        executed: true,
        state: {
          status: "completed",
          input: { command: "printf fixture" },
          content: [{ type: "text", text: output }],
          metadata: { exit: 0 },
        },
        time: { created: 1, completed: 2 },
      },
    ],
  };
}

let setMessage: ((next: Msg) => void) | null = null;
function App() {
  const [message, apply] = useState<Msg>(() => makeMessage("ASSISTANT_ALPHA", "TOOL_OUTPUT_ALPHA"));
  setMessage = apply;
  return <MessageItem message={message} sessionID="ses_fingerprint_fixture" isTail />;
}

createRoot(document.getElementById("root")!).render(<App />);
(window as unknown as Record<string, unknown>).__renderFixture = (text: string, output: string) => {
  setMessage?.(makeMessage(text, output));
};
window.__ready = true;
`,
);
await Bun.write(
  join(scratch, "index.html"),
  `<!doctype html><html><head><meta charset="utf-8"><title>fingerprint repaint</title></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>`,
);
await buildEntryBundle(entryPath, join(scratch, "entry.js"));

try {
  await withDomPage(scratch, async ({ cdp, baseUrl }: DomSession) => {
    await cdp.call("Runtime.enable");
    await cdp.goto(baseUrl);

    const ready = await cdp.waitFor("window.__ready === true", { timeoutMs: 15_000 });
    check("fixture booted", ready.ok === true, String((ready as { last?: unknown }).last));

    const rendered = await cdp.waitFor(`document.querySelector('[data-oc-message]')?.innerText.includes('ASSISTANT_ALPHA') === true`, {
      timeoutMs: 10_000,
    });
    check("initial assistant text renders", rendered.ok === true);

    // Expand the completed shell tool card (collapsed by default).
    await cdp.evaluate(
      `(() => { const b = document.querySelector('[data-oc-message] button'); b?.click(); return !!b; })()`,
    );
    const outputReady = await cdp.waitFor(
      `document.querySelector('[data-oc-message] pre')?.textContent === 'TOOL_OUTPUT_ALPHA'`,
      { timeoutMs: 5_000 },
    );
    check("expanded shell output renders", outputReady.ok === true, String((outputReady as { last?: unknown }).last));

    // Re-render with the SAME number of content parts but a longer shell output.
    await cdp.evaluate(
      `(() => { window.__renderFixture('ASSISTANT_ALPHA', 'TOOL_OUTPUT_GROWN_LONGER'); return true; })()`,
    );
    await sleep(120);
    const grown = (await cdp.evaluate(
      `document.querySelector('[data-oc-message] pre')?.textContent ?? ""`,
    )) as string;
    check(
      "growing a single tool content entry repaints its output",
      grown === "TOOL_OUTPUT_GROWN_LONGER",
      JSON.stringify(grown),
    );

    // Equal-length output replacement (length/count fingerprinting sees no change).
    await cdp.evaluate(
      `(() => { window.__renderFixture('ASSISTANT_ALPHA', 'TOOL_OUTPUT_BETA_REPLACED'); return true; })()`,
    );
    await sleep(120);
    const replaced = (await cdp.evaluate(
      `document.querySelector('[data-oc-message] pre')?.textContent ?? ""`,
    )) as string;
    check(
      "equal-length tool content replacement repaints its output",
      replaced === "TOOL_OUTPUT_BETA_REPLACED",
      JSON.stringify(replaced),
    );

    // Equal-length assistant text replacement.
    await cdp.evaluate(
      `(() => { window.__renderFixture('ASSISTANT_BRAVO', 'TOOL_OUTPUT_BETA_REPLACED'); return true; })()`,
    );
    await sleep(120);
    const text = (await cdp.evaluate(
      `document.querySelector('[data-oc-message]')?.innerText ?? ""`,
    )) as string;
    check(
      "equal-length assistant text replacement repaints markdown",
      text.includes("ASSISTANT_BRAVO") && !text.includes("ASSISTANT_ALPHA"),
      JSON.stringify(text.slice(0, 180)),
    );
    check(
      "shell card stays expanded across repaints",
      text.includes("TOOL_OUTPUT_BETA_REPLACED"),
      JSON.stringify(text.slice(0, 180)),
    );
    check("no console errors", cdp.consoleLines.length === 0, cdp.consoleTail(3));
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nRESULT: ${passed} pass · ${failed} fail`);
process.exit(failed > 0 ? 1 : 0);
