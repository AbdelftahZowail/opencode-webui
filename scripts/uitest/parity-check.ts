#!/usr/bin/env bun
/**
 * Cross-client parity check — one shared session, the REAL webui in Chromium
 * and the REAL TUI in tmux, both driven against the testkit's scripted mock
 * model.
 *
 * Covers the checklist in docs/runbooks/parity-check.md: compaction,
 * indicators, timestamps, commands, search, and cross-client session sync.
 * Evidence (screenshots + terminal grids + known-gaps.json) is written to
 * /tmp/opencode/evidence/ext/parity.
 *
 *   flock -s /tmp/opencode/webui-heavy.lock timeout 900 bun run scripts/uitest/parity-check.ts
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, putSharedSetting, sleep, start, type TestkitHandle } from "../testkit/harness";
import { createTui, type TuiDriver } from "../testkit/tui";
import type { MockModelScript } from "../testkit/mockModel";

const EVIDENCE = "/tmp/opencode/evidence/ext/parity";
rmSync(EVIDENCE, { recursive: true, force: true });
mkdirSync(EVIDENCE, { recursive: true, mode: 0o700 });

const SUMMARY_MARKER = "COMPACT_SUMMARY_OK";
const SUMMARY = `## Objective
- Verify that compaction summaries render and stay searchable across clients.

## Important Details
- Mock model summary marker ${SUMMARY_MARKER}.

## Work State
### Completed
- (none)

### Active
- (none)

### Blocked
- (none)

## Next Move
1. (none)

## Relevant Files
- (none)`;

const SLOW_TEXT = "STREAM_START " + "0123456789".repeat(40) + " SLOW_REPLY_DONE";

const script: MockModelScript = {
  title: "MOCK_TITLE",
  chunkSize: 4,
  chunkDelayMs: 90,
  turns: [
    // 0 — webui streaming turn (indicators + timestamps)
    [{ text: SLOW_TEXT }],
    // 1 — TUI-originated prompt (cross-client sync)
    [{ text: "TUI_REPLY_OK" }],
    // 2 — /compact summary
    [{ text: SUMMARY, chunkDelayMs: 5 }],
    // 3 — shell tool call that asks for permission
    [{ tool: { name: "shell", args: { command: "echo PERMISSION_TOOL_OK" }, chunkDelayMs: 5 } }],
    // 4 — final answer after the permission is granted
    [{ text: "PERMISSION_DONE", chunkDelayMs: 5 }],
    // 5 — spare if an auxiliary turn is consumed
    [{ text: "EXTRA_TURN", chunkDelayMs: 5 }],
  ],
};

interface KnownGap {
  id: string;
  where: string;
  detail: string;
  observed?: boolean;
}

const knownGaps: KnownGap[] = [
  {
    id: "webui-timeline-no-filter",
    where: "src/components/TimelineDialog.tsx:229",
    detail: "TUI's timeline dialog has a search filter; the webui timeline only supports arrow selection.",
  },
  {
    id: "webui-palette-missing-session-actions",
    where: "src/components/CommandPalette.tsx:88",
    detail: "TUI ctrl+p palette lists session actions (Compact, Rename, Fork, Jump to message, Undo); webui's ctrl+p palette does not.",
  },
  {
    id: "webui-no-per-message-duration",
    where: "src/components/MessageItem.tsx:887",
    detail: "TUI assistant message footers show duration and tok/s per turn; webui shows tok/s only at session level in ComposerUsageBar.",
  },
  {
    id: "webui-slash-lacks-chrome-commands",
    where: "src/components/Composer.tsx:577",
    detail: "TUI also accepts /open, /settings, /status, /mcps, /pair, /debug; webui exposes those surfaces via chrome (palette/sidebar/header/settings) but not as slash aliases.",
  },
  {
    id: "webui-search-no-keyboard-navigation",
    where: "src/components/SearchPanel.tsx:293",
    detail: "TUI session-list search is a DialogSelect (arrow + enter); webui search results are click-only.",
  },
];

const rep = new Reporter();
let h: TestkitHandle | null = null;
let tui: TuiDriver | null = null;

function writeKnownGaps(): void {
  writeFileSync(join(EVIDENCE, "known-gaps.json"), JSON.stringify({ gaps: knownGaps }, null, 2));
}

try {
  h = await start({ mockModel: script, artifactsDir: EVIDENCE });
  rep.onFailure(() => {
    writeKnownGaps();
    void h?.dumpArtifacts();
  });

  if (!h.browser.available) {
    rep.skip("webui + TUI parity", `${h.browser.reason ?? "no browser available"}`);
  } else {
    const alpha = await h.client.createSession({
      title: "Alpha Session",
      model: { providerID: "mock", id: "scripted" },
      location: { directory: h.paths.cwd },
    });
    const beta = await h.client.createSession({
      title: "Beta Search Session",
      model: { providerID: "mock", id: "scripted" },
      location: { directory: h.paths.cwd },
    });
    const alphaID = String(alpha.id);
    const betaID = String(beta.id);
    if (!alphaID || !betaID) throw new Error("createSession returned no id");

    tui = createTui({
      root: h.paths.cwd,
      env: {
        XDG_CONFIG_HOME: h.paths.config,
        XDG_STATE_HOME: h.paths.state,
        XDG_DATA_HOME: h.paths.data,
        HOME: h.paths.root,
        TERM: "xterm-256color",
      },
      artifactsDir: EVIDENCE,
      browser: h.browser,
      command: ["opencode", "--session", alphaID],
    });
    await tui.start();
    await tui.waitForText("Alpha Session", { timeoutMs: 20_000 });
    await sleep(700);

    await h.ui.goto("/");
    // Timestamps are opt-in in the webui; enable them through shared settings
    // for this check and keep every other pref at its default (notably
    // autoAcceptPermissions: false).
    await putSharedSetting(h!.proxy.url, "pref.showTimestamps", true);
    await h.ui.goto(`/session/${alphaID}`);
    await h.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 25_000 });
    await h.ui.waitFor(`document.body.innerText.includes("Alpha Session")`);
    await h.ui.waitFor(
      `(async () => (await import("/src/prefs.ts")).getPrefs().showTimestamps === true)()`,
      { timeoutMs: 10_000 },
    );
    await sleep(700);

    await rep.check("webui and TUI open the same shared session", async () => {
      const web = await h!.ui.bodyText();
      expect(web, "webui shows the session title").toContain("Alpha Session");
      const screen = await tui!.screen();
      expect(screen, "TUI shows the session title").toContain("Alpha Session");
      expect(screen, "TUI uses the scripted mock model").toContain("Scripted Mock Model");
      await h!.ui.screenshot(join(EVIDENCE, "01-shared-webui.png"));
      await tui!.saveScreen("01-shared-tui.txt");
    });

    await rep.check("both clients show a working indicator while streaming, then the result and timing/timestamps", async () => {
      await h!.ui.fill("[data-oc-composer-input]", "slow prompt");
      await h!.ui.press("[data-oc-composer-input]", "Enter");
      await h!.ui.waitFor(`document.body.innerText.includes("slow prompt")`, { timeoutMs: 10_000 });
      await h!.ui.waitFor(`document.body.innerText.includes("Agent is working") || document.body.innerText.includes("Working…")`, {
        timeoutMs: 10_000,
      });
      const midTui = await tui!.waitForScreen((s) => s.includes("esc interrupt"), {
        timeoutMs: 10_000,
        label: "TUI running indicator",
      });
      const midWeb = await h!.ui.bodyText();
      expect(midWeb, "webui working label").toContain("working");
      expect(midWeb, "webui working hint").toContain("Working…");
      expect(midWeb.includes("SLOW_REPLY_DONE"), "webui observed mid-stream").toBe(false);
      expect(midTui, "TUI running hint").toContain("esc interrupt");
      expect(midTui.includes("SLOW_REPLY_DONE"), "TUI observed mid-stream").toBe(false);
      await h!.ui.screenshot(join(EVIDENCE, "02-streaming-webui.png"));
      await tui!.saveScreen("02-streaming-tui.txt");

      await h!.ui.waitFor(`document.body.innerText.includes("SLOW_REPLY_DONE")`, { timeoutMs: 30_000 });
      await tui!.waitForText("SLOW_REPLY_DONE", { timeoutMs: 15_000 });
      await sleep(500);
      const doneWeb = await h!.ui.bodyText();
      expect(doneWeb, "webui shows final reply").toContain("SLOW_REPLY_DONE");
      expect(doneWeb.includes("Agent is working"), "webui working label cleared").toBe(false);
      expect(doneWeb.includes("Working… · esc to interrupt"), "webui working hint cleared").toBe(false);
      const doneTui = await tui!.screen();
      expect(doneTui, "TUI shows final reply").toContain("SLOW_REPLY_DONE");
      expect(doneTui.includes("esc interrupt"), "TUI running hint cleared").toBe(false);

      expect(/\d{1,2}:\d{2}\s?(?:AM|PM)?/.test(doneWeb), "webui shows message timestamps when enabled").toBe(true);
      expect(doneWeb, "webui usage bar shows session tok/s").toContain("tok/s");
      expect(doneTui, "TUI message footer shows duration and tok/s").toMatch(/\d+(?:\.\d+)?(?:ms|s) · \d+(?:\.\d+)? tok\/s/);
      await h!.ui.screenshot(join(EVIDENCE, "03-turn-done-webui.png"));
      await tui!.saveScreen("03-turn-done-tui.txt");
    });

    await rep.check("a prompt sent from the TUI appears in the webui and both show the reply", async () => {
      await tui!.send("tui prompt");
      await tui!.waitForText("TUI_REPLY_OK", { timeoutMs: 30_000 });
      await h!.ui.waitFor(
        `document.body.innerText.includes("tui prompt") && document.body.innerText.includes("TUI_REPLY_OK")`,
        { timeoutMs: 15_000 },
      );
      await h!.ui.screenshot(join(EVIDENCE, "03b-sync-webui.png"));
      await tui!.saveScreen("03b-sync-tui.txt");
      const web = await h!.ui.bodyText();
      expect(web, "webui received the TUI prompt").toContain("tui prompt");
      expect(web, "webui received the TUI reply").toContain("TUI_REPLY_OK");
    });

    await rep.check("compaction triggered in the webui renders the same summary in both clients", async () => {
      await h!.ui.fill("[data-oc-composer-input]", "/compact");
      await sleep(350);
      await h!.ui.press("[data-oc-composer-input]", "Enter");
      await h!.ui.waitFor(
        `document.body.innerText.includes("Conversation compacted") && document.body.innerText.includes(${JSON.stringify(SUMMARY_MARKER)})`,
        { timeoutMs: 25_000 },
      );
      await tui!.waitForScreen((s) => s.includes("Compaction") && s.includes(SUMMARY_MARKER), {
        timeoutMs: 20_000,
        label: "TUI compaction screen",
      });
      const web = await h!.ui.bodyText();
      expect(web, "webui shows compaction header").toContain("Conversation compacted");
      expect(web, "webui shows compaction summary marker").toContain(SUMMARY_MARKER);
      const screen = await tui!.screen();
      expect(screen, "TUI shows compaction header").toContain("Compaction");
      expect(screen, "TUI shows compaction summary marker").toContain(SUMMARY_MARKER);
      await h!.ui.screenshot(join(EVIDENCE, "04-compaction-webui.png"));
      await tui!.saveScreen("04-compaction-tui.txt");
    });

    await rep.check("both timelines list user messages with time footers; TUI timeline has a working search filter", async () => {
      await h!.ui.fill("[data-oc-composer-input]", "/timeline");
      await sleep(300);
      await h!.ui.press("[data-oc-composer-input]", "Enter");
      await h!.ui.waitForSelector("[data-oc-timeline]", { timeoutMs: 10_000 });
      await sleep(300);
      const webTimeline = (await h!.ui.text("[data-oc-timeline]")) ?? "";
      writeFileSync(join(EVIDENCE, "05-timeline-webui.txt"), webTimeline);
      await h!.ui.screenshot(join(EVIDENCE, "05-timeline-webui.png"));
      expect(webTimeline, "webui timeline lists the first prompt").toContain("slow prompt");
      expect(webTimeline, "webui timeline lists the second prompt").toContain("tui prompt");
      expect(/just now|\d+\s*[smhd]\s*ago/.test(webTimeline), "webui timeline has a relative time footer").toBe(true);
      const webFilterInputs = await h!.ui.count("[data-oc-timeline] input");
      knownGaps.find((g) => g.id === "webui-timeline-no-filter")!.observed = webFilterInputs === 0;
      await h!.ui.click('[data-oc-timeline] button[aria-label="Close timeline"]');
      await sleep(300);

      await tui!.type("/timeline");
      await sleep(450);
      await tui!.key("Enter");
      await tui!.waitForScreen((s) => s.includes("Search timeline") && s.includes("slow prompt"), {
        timeoutMs: 10_000,
        label: "TUI timeline",
      });
      const tuiTimeline = await tui!.screen();
      expect(/(slow prompt|tui prompt)[^\n]*\d{1,2}:\d{2}/.test(tuiTimeline), "TUI timeline shows clock time footers").toBe(true);
      await tui!.saveScreen("05-timeline-tui.txt");
      await tui!.type("zzz-no-match");
      await sleep(700);
      const filtered = await tui!.screen();
      expect(filtered.includes("zzz-no-match"), "TUI timeline search query rendered").toBe(true);
      expect(/(slow prompt|tui prompt)[^\n]*\d{1,2}:\d{2}/.test(filtered), "TUI timeline filter hides non-matching rows").toBe(false);
      await tui!.saveScreen("05-timeline-filtered-tui.txt");
      await tui!.key("Escape");
      await sleep(300);
    });

    await rep.check("webui global search finds message content, compaction summaries and titles, and jumps to the hit", async () => {
      await h!.ui.goto(`/session/${betaID}`);
      await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 20_000 });
      await sleep(400);

      await h!.ui.press("[data-oc-composer-input]", "Control+f");
      await h!.ui.waitForSelector("#session-search", { timeoutMs: 8_000 });
      await h!.ui.fill("#session-search", SUMMARY_MARKER);
      await h!.ui.waitFor(`document.body.innerText.includes(${JSON.stringify(SUMMARY_MARKER)}) && document.body.innerText.includes("Alpha Session")`, {
        timeoutMs: 10_000,
      });
      const compactHit = await h!.ui.bodyText();
      expect(compactHit, "compaction summary is searchable").toContain(SUMMARY_MARKER);
      expect(compactHit, "compaction hit belongs to the Alpha session").toContain("Alpha Session");
      await h!.ui.screenshot(join(EVIDENCE, "06-search-compaction-webui.png"));
      await h!.ui.fill("#session-search", "SLOW_REPLY_DONE");
      await h!.ui.waitFor(
        `document.body.innerText.includes("SLOW_REPLY_DONE") && document.querySelector('button[title="Open session and scroll to message"]') !== null`,
        { timeoutMs: 10_000 },
      );
      const contentHit = await h!.ui.bodyText();
      expect(contentHit, "message content search shows the snippet").toContain("SLOW_REPLY_DONE");
      await h!.ui.screenshot(join(EVIDENCE, "06-search-content-webui.png"));
      await h!.ui.click('button[title="Open session and scroll to message"]');
      await h!.ui.waitFor(`location.pathname.includes(${JSON.stringify(`/session/${alphaID}`)})`, { timeoutMs: 10_000 });
      await h!.ui.waitFor(`document.body.innerText.includes("SLOW_REPLY_DONE")`, { timeoutMs: 10_000 });

      await h!.ui.press("[data-oc-composer-input]", "Control+f");
      await h!.ui.waitForSelector("#session-search", { timeoutMs: 8_000 });
      await h!.ui.fill("#session-search", "Beta Search");
      await h!.ui.waitFor(`document.body.innerText.includes("Beta Search Session")`, { timeoutMs: 10_000 });
      await h!.ui.screenshot(join(EVIDENCE, "06-search-title-webui.png"));
      await h!.ui.click('[aria-label="Close search"]');
      await sleep(300);
    });

    await rep.check("TUI session list searches by title and filters the list", async () => {
      await tui!.key("C-x");
      await tui!.key("l");
      await tui!.waitForScreen((s) => s.includes("Search sessions") && s.includes("Beta Search Session"), {
        timeoutMs: 10_000,
        label: "TUI session list",
      });
      const initial = await tui!.screen();
      expect(initial, "TUI session list shows Alpha").toContain("Alpha Session");
      expect(initial, "TUI session list shows Beta").toContain("Beta Search Session");
      await tui!.saveScreen("06-search-tui-list.txt");
      await tui!.type("Beta");
      await tui!.waitForScreen((s) => s.includes("┃   Beta Search Session") || s.includes("Beta Search Session"), {
        timeoutMs: 5_000,
      });
      await sleep(500);
      const filtered = await tui!.screen();
      expect(filtered, "TUI session search keeps Beta").toContain("Beta Search Session");
      expect(filtered.includes("▪ Alpha Session"), "TUI session search filters out Alpha").toBe(false);
      await tui!.saveScreen("06-search-tui-filtered.txt");
      await tui!.key("Escape");
      await sleep(300);
    });

    await rep.check("commands: slash suggestions match in both clients; both command palettes open", async () => {
      await h!.ui.goto(`/session/${alphaID}`);
      await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 20_000 });
      await sleep(400);
      await h!.ui.fill("[data-oc-composer-input]", "/comp");
      await h!.ui.waitFor(`document.body.innerText.includes("Compact session")`, { timeoutMs: 8_000 });
      await h!.ui.screenshot(join(EVIDENCE, "07-commands-slash-webui.png"));
      await h!.ui.fill("[data-oc-composer-input]", "");

      await h!.ui.press("[data-oc-composer-input]", "Control+p");
      await h!.ui.waitForSelector('[data-slot="command-input"]', { timeoutMs: 8_000 });
      const webPalette = await h!.ui.bodyText();
      expect(webPalette, "webui palette lists New session").toContain("New session");
      expect(webPalette, "webui palette lists Session list").toContain("Session list");
      knownGaps.find((g) => g.id === "webui-palette-missing-session-actions")!.observed = !webPalette.includes("Compact session");
      await h!.ui.screenshot(join(EVIDENCE, "07-commands-palette-webui.png"));
      await h!.ui.press('[data-slot="command-input"]', "Escape");
      await h!.ui.waitFor(`document.querySelector('[data-slot="command-input"]') === null`, { timeoutMs: 8_000 });

      await tui!.type("/comp");
      await sleep(600);
      const tuiSlash = await tui!.screen();
      expect(tuiSlash, "TUI slash menu offers /compact").toContain("/compact");
      expect(tuiSlash, "TUI slash menu describes Compact session").toContain("Compact session");
      await tui!.saveScreen("07-commands-slash-tui.txt");
      await tui!.key("C-u");
      await tui!.key("Escape");
      await sleep(400);

      await tui!.key("C-p");
      await tui!.waitForScreen((s) => s.includes("Search commands") && s.includes("Compact session"), {
        timeoutMs: 10_000,
        label: "TUI command palette",
      });
      await tui!.saveScreen("07-commands-palette-tui.txt");
      await tui!.type("compact");
      await sleep(600);
      expect(await tui!.screen(), "TUI palette filters to Compact session").toContain("Compact session");
      await tui!.key("Escape");
      await sleep(400);
    });

    await rep.check("pending permission shows the indicator in both clients and approving in the webui releases both", async () => {
      const patch = await h!.client.request(`/api/session/${alphaID}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ permissions: [{ action: "shell", resource: "*", effect: "ask" }] }),
      });
      expect([200, 204].includes(patch.status), "session permission rule set").toBe(true);
      await h!.ui.fill("[data-oc-composer-input]", "run tool prompt");
      await h!.ui.press("[data-oc-composer-input]", "Enter");
      await h!.ui.waitFor(`document.body.innerText.includes("Permission required")`, { timeoutMs: 20_000 });
      await tui!.waitForScreen((s) => s.includes("Permission required") && s.includes("echo PERMISSION_TOOL_OK"), {
        timeoutMs: 15_000,
        label: "TUI permission prompt",
      });
      const pendingWeb = await h!.ui.bodyText();
      expect(pendingWeb, "webui pending permission block").toContain("Permission required");
      expect(pendingWeb, "webui permission resource").toContain("echo PERMISSION_TOOL_OK");
      const tabIndicators = await h!.ui.count('[data-oc-tab-indicator="permission"]');
      expect(tabIndicators > 0, "webui tab shows the permission indicator").toBe(true);
      const pendingTui = await tui!.screen();
      expect(pendingTui, "TUI permission title").toContain("Permission required");
      expect(pendingTui, "TUI permission resource").toContain("echo PERMISSION_TOOL_OK");
      await h!.ui.screenshot(join(EVIDENCE, "08-permission-webui.png"));
      await tui!.saveScreen("08-permission-tui.txt");

      await h!.ui.clickText("Once");
      await h!.ui.waitFor(`document.body.innerText.includes("PERMISSION_DONE")`, { timeoutMs: 20_000 });
      await tui!.waitForText("PERMISSION_DONE", { timeoutMs: 15_000 });
      await sleep(500);
      const doneWeb = await h!.ui.bodyText();
      expect(doneWeb.includes("Permission required"), "webui permission block cleared").toBe(false);
      expect(doneWeb, "webui shows the post-approval reply").toContain("PERMISSION_DONE");
      expect(await h!.ui.count('[data-oc-tab-indicator="permission"]'), "webui permission tab indicator cleared").toBe(0);
      const doneTui = await tui!.screen();
      expect(doneTui.includes("Permission required"), "TUI permission prompt cleared").toBe(false);
      expect(doneTui, "TUI shows the post-approval reply").toContain("PERMISSION_DONE");
      await h!.ui.screenshot(join(EVIDENCE, "09-permission-done-webui.png"));
      await tui!.saveScreen("09-permission-done-tui.txt");
    });
  }
} catch (err) {
  rep.rows.push({
    label: "SETUP/teardown (fatal)",
    status: "FAIL",
    detail: (err instanceof Error ? (err.stack ?? err.message) : String(err)).slice(0, 2_000),
  });
  await h?.dumpArtifacts().catch(() => {});
} finally {
  writeKnownGaps();
  if (tui) await tui.close().catch(() => {});
  await h?.stop();
}

console.log(`[evidence] screenshots, screens and known-gaps.json: ${EVIDENCE}`);
process.exit(rep.print("parity check"));
