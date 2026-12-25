#!/usr/bin/env bun
/**
 * Scripted mock-model proof: a prompt sent from the REAL browser page streams
 * (1) reasoning, (2) text, (3) a shell tool call, (4) final text after the
 * tool result, all from `scripts/testkit/mockModel.ts` with no provider creds.
 *
 *   bun run scripts/testkit/mock-model.test.ts
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Reporter, expect, start, type TestkitHandle } from "./harness";
import type { MockModelScript } from "./mockModel";

const EVIDENCE = "/tmp/opencode/evidence/transcript/mock-model";
mkdirSync(EVIDENCE, { recursive: true });

const script: MockModelScript = {
  chunkSize: 4,
  chunkDelayMs: 18,
  turns: [
    [
      { reasoning: "Inspecting the workspace before answering.", delay: 80 },
      { text: "I will run a quick shell command.", delay: 60 },
      {
        tool: {
          name: "shell",
          args: { command: "echo MOCK_SHELL_OK", description: "Echo the mock marker" },
        },
        delay: 80,
      },
    ],
    [{ text: "Final answer: MOCK_FINAL_OK", delay: 60 }],
  ],
};

const rep = new Reporter();
let h: TestkitHandle | null = null;

try {
  h = await start({ mockModel: script, artifactsDir: EVIDENCE });
  rep.onFailure(() => {
    void h?.dumpArtifacts();
  });

  if (!h.browser.available || !h.mockModel) {
    rep.skip("mock model streamed turn", `${h.browser.reason ?? "no mock model"}`);
  } else {
    await rep.check("mock model streams reasoning, text, shell tool, final text in the real browser", async () => {
      await h!.ui.goto("/");
      // Auto-accept tool permissions so the shell step completes unattended.
      await h!.ui.evaluate(
        `localStorage.setItem("webui.prefs", JSON.stringify({ ...(JSON.parse(localStorage.getItem("webui.prefs") || "{}")), autoAcceptPermissions: true }))`,
      );
      await h!.ui.goto("/");
      await h!.ui.clickText("New session");
      await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 25_000 });
      const prompt = `MOCK_PROMPT_${Date.now().toString(36)}`;
      await h!.ui.fill("[data-oc-composer-input]", prompt);
      await h!.ui.press("[data-oc-composer-input]", "Enter");

      await h!.ui.waitFor(`document.body.innerText.includes(${JSON.stringify(prompt)})`, {
        timeoutMs: 20_000,
      });
      await h!.ui.waitFor(
        `document.body.innerText.includes("Inspecting the workspace before answering.")`,
        { timeoutMs: 30_000 },
      );
      await h!.ui.screenshot(join(EVIDENCE, "1-reasoning.png"));
      await h!.ui.waitFor(`document.body.innerText.includes("I will run a quick shell command.")`, {
        timeoutMs: 30_000,
      });
      await h!.ui.screenshot(join(EVIDENCE, "2-text.png"));
      await h!.ui.waitFor(`document.body.innerText.includes("MOCK_SHELL_OK")`, {
        timeoutMs: 30_000,
      });
      await h!.ui.screenshot(join(EVIDENCE, "3-tool.png"));
      await h!.ui.waitFor(`document.body.innerText.includes("Final answer: MOCK_FINAL_OK")`, {
        timeoutMs: 30_000,
      });
      await h!.ui.screenshot(join(EVIDENCE, "4-final.png"));

      const requests = h!.mockModel!.requests();
      const agentRequests = requests.filter((r) => !r.auxiliary);
      expect(agentRequests.length, "mock model received at least two agent requests").toBeGreaterThan(1);
      const first = agentRequests[0]!;
      expect(first.model, "engine used the mock model").toContain("scripted");
      expect(first.stream, "engine asked for streaming").toBe(true);
      expect(
        first.tools.includes("bash") || first.tools.includes("shell"),
        `engine advertised a shell tool (saw: ${first.tools.join(",")})`,
      ).toBe(true);
      expect(
        requests.some((r) => r.auxiliary),
        "auxiliary title request was tagged and did not consume a turn",
      ).toBe(true);

      const body = await h!.ui.bodyText();
      for (const needle of [
        "Inspecting the workspace before answering.",
        "I will run a quick shell command.",
        "MOCK_SHELL_OK",
        "Final answer: MOCK_FINAL_OK",
      ]) {
        expect(body, `rendered body contains ${needle}`).toContain(needle);
      }
      const events = h!.client.events.all().map((e) => e.type);
      expect(events.includes("session.reasoning.delta"), "engine emitted reasoning deltas").toBe(true);
      expect(events.includes("session.text.delta"), "engine emitted text deltas").toBe(true);
      expect(events.includes("session.tool.success") || events.includes("session.tool.failed"),
        "engine emitted a tool terminal event",
      ).toBe(true);
      console.log(`[evidence] screenshots: ${EVIDENCE}`);
    });
  }
} catch (err) {
  rep.rows.push({
    label: "SETUP/teardown (fatal)",
    status: "FAIL",
    detail: (err instanceof Error ? (err.stack ?? err.message) : String(err)).slice(0, 2_000),
  });
  if (h) await h.dumpArtifacts().catch(() => {});
} finally {
  await h?.stop();
}

process.exit(rep.print("mock model proof"));
