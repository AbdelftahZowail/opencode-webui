#!/usr/bin/env bun
/**
 * Usage-limits hotfix check (3.6.1) against the real opencode binary + a
 * scripted loopback mock provider, isolated under /tmp/opencode:
 *   (a) free model 429 -> test plugin switches model + retry delay 0 ->
 *       turn completes on the second model; no interrupt, no record/notice.
 *   (b) same 429 without the plugin -> stopped, "limited" with reset time.
 *   (c) short 429 (Retry-After 2 s), then success -> completes, no record.
 *   (d) endless short 429 -> taken over at the 4th consecutive retry.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, start, type TestkitHandle } from "../testkit/harness";

const SCRATCH = `/tmp/opencode/webui-limits-check-${process.pid}`;
const ROOT_DIR = join(SCRATCH, "root");
const ARTIFACTS = join(SCRATCH, "artifacts");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    const line = `FAIL ${name}${detail ? ` — ${detail}` : ""}`;
    failures.push(line);
    console.log(line);
  }
}
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs: number, stepMs = 150): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* retry */
    }
    await sleep(stepMs);
  }
  return false;
}

interface Json {
  [key: string]: unknown;
}
async function getJson(url: string): Promise<Json> {
  const res = await fetch(url);
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : {};
  } catch {
    return {};
  }
}
async function postJson(url: string, body: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Json;
  } catch {
    /* non-json */
  }
  return { status: res.status, body: parsed };
}

// ---- scripted loopback provider -------------------------------------------
const counts: Record<string, number> = {};
const requests: string[] = [];
let serverAt = 0;
const encoder = new TextEncoder();
function streamText(text: string, model: string, delayMs = 0): Response {
  const id = `chatcmpl-limits-${++serverAt}`;
  const created = Math.floor(Date.now() / 1000);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (delayMs > 0) await sleep(delayMs);
      const send = (obj: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      send({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      });
      send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}
function limit429(message: string, retryAfterSec: number): Response {
  return Response.json(
    { error: { message, type: "rate_limit_error" } },
    { status: 429, headers: { "retry-after": String(retryAfterSec), "x-should-retry": "true" } },
  );
}
const provider = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "mock/a_free", object: "model" }] });
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return new Response("not found", { status: 404 });
    }
    const body = (await req.json().catch(() => ({}))) as { model?: unknown; tools?: unknown[] };
    const model = String(body.model ?? "mock/a_free").replace(/^mock\//, "");
    const auxiliary = !Array.isArray(body.tools) || body.tools.length === 0;
    requests.push(model);
    if (auxiliary) return streamText("Scripted limits session", model);
    counts[model] = (counts[model] ?? 0) + 1;
    const n = counts[model];
    if (model === "a_free") {
      return limit429("Rate limit reached. Retry-After: 4000s", 4000);
    }
    if (model === "b_free") {
      return limit429("Rate limit reached. Retry-After: 4000s", 4000);
    }
    if (model === "c_short") {
      if (n === 1) return limit429("Rate limit reached.", 2);
      return streamText("SHORT_OK", model);
    }
    if (model === "d_loop") {
      return limit429("Rate limit reached.", 1);
    }
    if (model === "paid") return streamText("PAID_OK", model, 700);
    return streamText(`OK_${model}`, model);
  },
});
const baseURL = `http://127.0.0.1:${provider.port}/v1`;

// ---- test engine plugin: switch model on a_free and retry immediately -----
const pluginDir = join(ROOT_DIR, "plugin-switch");
const hookLog = join(SCRATCH, "plugin-hook.log");
mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
writeFileSync(
  join(pluginDir, "index.js"),
  `const fs = require("node:fs");
module.exports = {
  id: "limits-check-switch",
  async setup(api) {
    await api.session.hook("retry", async function (event) {
      fs.appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify({
        sid: event.sessionID,
        model: event.model,
        type: event.error && event.error.type,
        attempt: event.attempt,
      }) + "\\n");
      if (event.model && event.model.providerID === "mock" && event.model.id === "a_free") {
        await api.session.switchModel({ sessionID: event.sessionID, model: { providerID: "mock", id: "paid" } });
        event.decision = { retry: true, delay: 0 };
      }
    });
  },
};
`,
);
const modelDef = { name: "Limits mock", reasoning: false, tool_call: false, limit: { context: 128000, output: 8192 }, options: {} };
const modelIDs = ["a_free", "b_free", "c_short", "d_loop", "paid"];
function writeConfig(h: TestkitHandle, withPlugin: boolean): void {
  writeFileSync(
    join(h.paths.config, "opencode", "opencode.jsonc"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugin: withPlugin ? [pluginDir] : [],
        model: "mock/b_free",
        provider: {
          mock: {
            name: "Limits check mock",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL, apiKey: "limits-check-key" },
            models: Object.fromEntries(modelIDs.map((id) => [id, modelDef])),
          },
        },
      },
      null,
      2,
    ),
  );
}

async function startIsolated(): Promise<TestkitHandle> {
  mkdirSync(ROOT_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(ARTIFACTS, { recursive: true, mode: 0o700 });
  const prevHome = process.env.HOME;
  process.env.HOME = ROOT_DIR;
  try {
    return await start({
      root: ROOT_DIR,
      artifactsDir: ARTIFACTS,
      env: { HOME: ROOT_DIR },
      model: "mock/b_free",
      timeouts: { engineMs: 90_000, proxyMs: 60_000 },
    });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}
function countLog(h: TestkitHandle, needle: string): number {
  return h.proxyLog().split(needle).length - 1;
}
async function waitProxyLive(h: TestkitHandle, beforeLog: number, beforeConnect: number): Promise<boolean> {
  const logOk = await pollUntil(() => countLog(h, "event recorder connected") > beforeLog, 20_000, 100);
  const connOk = await pollUntil(
    () => h.client.events.ofType("server.connected").length > beforeConnect,
    10_000,
    100,
  );
  await sleep(250);
  return logOk && connOk;
}

let h!: TestkitHandle;
try {
  h = await startIsolated();
  // Let the initial proxy recorder + event stream settle.
  await pollUntil(() => countLog(h!, "event recorder connected") >= 1, 10_000, 100);
  await pollUntil(() => h!.client.events.ofType("server.connected").length >= 1, 10_000, 100);

  // (b) no plugin: a far retry is taken over -> stopped + limited + reset time.
  writeConfig(h, false);
  {
    const beforeLog = countLog(h, "event recorder connected");
    const beforeConn = h.client.events.ofType("server.connected").length;
    await h.restartEngine();
    await waitProxyLive(h, beforeLog, beforeConn);
  }
  {
    const sid = String(
      (await h.client.createSession({
        model: { providerID: "mock", id: "b_free" },
        title: "b-stop",
        location: { directory: h.paths.cwd },
      })).id,
    );
    const t0 = Date.now();
    const prompt = await postJson(`${h.proxy.url}/api/session/${sid}/prompt`, { text: "work under a long limit" });
    const recorded = await pollUntil(async () => {
      const st = await getJson(`${h.proxy.url}/api/webui/limits/state`);
      const rec = ((st.state as Json | undefined)?.continuations as Json | undefined)?.[sid];
      return !!rec;
    }, 15_000, 100);
    const idle = await pollUntil(async () => {
      const active = await getJson(`${h.proxy.url}/api/session/active`);
      return !(active.data && typeof active.data === "object" && sid in (active.data as Json));
    }, 10_000, 150);
    const st = await getJson(`${h.proxy.url}/api/webui/limits/state`);
    const rec = (((st.state as Json).continuations as Json)[sid] ?? null) as Json | null;
    const resetAt = typeof rec?.resetAt === "number" ? rec.resetAt : 0;
    const expected = t0 + 4_000_000;
    const evs = h.client.events.all().filter((e) => (e.data as Json | undefined)?.sessionID === sid);
    const types = evs.map((e) => e.type);
    check(
      "b: far 429 retry (4000 s) without switch plugin is stopped and recorded limited with the 4000 s reset",
      prompt.status === 200 &&
        recorded &&
        idle &&
        rec?.status === "limited" &&
        Math.abs(resetAt - expected) < 15_000 &&
        !types.includes("session.execution.succeeded") &&
        types.includes("session.retry.scheduled"),
      `status=${rec?.status} resetIn=${resetAt ? Math.round((resetAt - Date.now()) / 1000) : "null"}s modelRequests=${counts.b_free ?? 0} events=${types.join(",")}`,
    );
    console.log(`  event order (b): ${types.join(" > ")}`);
  }

  // Add the switch-model retry plugin for (a), (c), (d).
  writeConfig(h, true);
  {
    const beforeLog = countLog(h, "event recorder connected");
    const beforeConn = h.client.events.ofType("server.connected").length;
    await h.restartEngine();
    await waitProxyLive(h, beforeLog, beforeConn);
    const pluginActive = await pollUntil(async () => {
      const plugins = (await h!.client.plugins()) as Array<{ id?: string; state?: { status?: string } }>;
      return plugins.some((p) => p.id === "limits-check-switch" && p.state?.status === "active");
    }, 20_000, 200);
    if (!pluginActive) console.log("WARN: switch plugin not reported active yet");
  }

  // (a) 429 -> plugin switches model + retry delay 0 -> completes on paid.
  {
    const sid = String(
      (await h.client.createSession({
        model: { providerID: "mock", id: "a_free" },
        title: "a-switch",
        location: { directory: h.paths.cwd },
      })).id,
    );
    const prompt = await postJson(`${h.proxy.url}/api/session/${sid}/prompt`, { text: "work with model switch" });
    const done = await pollUntil(async () => {
      const msgs = await getJson(`${h.proxy.url}/api/session/${sid}/message?limit=20&order=desc`);
      const arr = Array.isArray(msgs.data) ? (msgs.data as Array<Record<string, unknown>>) : [];
      return arr.some(
        (m) =>
          m.type === "assistant" &&
          Array.isArray(m.content) &&
          m.content.some((c) => c && typeof c === "object" && (c as Json).text === "PAID_OK"),
      );
    }, 15_000, 150);
    const idle = await pollUntil(async () => {
      const active = await getJson(`${h.proxy.url}/api/session/active`);
      return !(active.data && typeof active.data === "object" && sid in (active.data as Json));
    }, 10_000, 150);
    await sleep(500);
    const st = await getJson(`${h.proxy.url}/api/webui/limits/state`);
    const stateObj = st.state as Json;
    const rec = (stateObj.continuations as Json)[sid] ?? null;
    const suppressed = ((stateObj.suppressedAborts as Json)[sid] as unknown[] | undefined) ?? [];
    const info = await h.client.getSession(sid);
    const model = info.model as Json | undefined;
    const evs = h.client.events.all().filter((e) => (e.data as Json | undefined)?.sessionID === sid);
    const types = evs.map((e) => e.type);
    const interrupted = types.includes("session.execution.interrupted");
    const abortedError = evs.some(
      (e) =>
        e.type === "session.step.failed" &&
        typeof (e.data as Json | undefined)?.error === "object" &&
        /interrupt/i.test(String(((e.data as Json).error as Json).message ?? "")),
    );
    check(
      "a: model-switch plugin (retry delay 0) completes on paid model — no interrupt, no continuation record, no suppressed abort",
      prompt.status === 200 &&
        done &&
        idle &&
        (counts.paid ?? 0) >= 1 &&
        rec === null &&
        suppressed.length === 0 &&
        model?.providerID === "mock" &&
        model?.id === "paid" &&
        !interrupted &&
        !abortedError,
      `paid=${counts.paid ?? 0} record=${JSON.stringify(rec)} suppressed=${suppressed.length} model=${String(model?.providerID)}/${String(model?.id)} interrupted=${interrupted} events=${types.join(",")}`,
    );
    console.log(`  event order (a): ${types.join(" > ")}`);
  }

  // (c) short 429 (Retry-After 2 s), then success -> completes, no record.
  {
    const sid = String(
      (await h.client.createSession({
        model: { providerID: "mock", id: "c_short" },
        title: "c-short",
        location: { directory: h.paths.cwd },
      })).id,
    );
    const prompt = await postJson(`${h.proxy.url}/api/session/${sid}/prompt`, { text: "work through a short limit" });
    const done = await pollUntil(async () => {
      const msgs = await getJson(`${h.proxy.url}/api/session/${sid}/message?limit=20&order=desc`);
      const arr = Array.isArray(msgs.data) ? (msgs.data as Array<Record<string, unknown>>) : [];
      return arr.some(
        (m) =>
          m.type === "assistant" &&
          Array.isArray(m.content) &&
          m.content.some((c) => c && typeof c === "object" && (c as Json).text === "SHORT_OK"),
      );
    }, 20_000, 200);
    const idle = await pollUntil(async () => {
      const active = await getJson(`${h.proxy.url}/api/session/active`);
      return !(active.data && typeof active.data === "object" && sid in (active.data as Json));
    }, 10_000, 150);
    await sleep(400);
    const st = await getJson(`${h.proxy.url}/api/webui/limits/state`);
    const stateObj = st.state as Json;
    const rec = (stateObj.continuations as Json)[sid] ?? null;
    const suppressed = ((stateObj.suppressedAborts as Json)[sid] as unknown[] | undefined) ?? [];
    const evs = h.client.events.all().filter((e) => (e.data as Json | undefined)?.sessionID === sid);
    const types = evs.map((e) => e.type);
    const retryEv = evs.find((e) => e.type === "session.retry.scheduled");
    const retryAt = Number((retryEv?.data as Json | undefined)?.at ?? 0);
    const near = retryEv ? retryAt - Number(retryEv.created ?? retryAt) <= 60_000 : false;
    check(
      "c: short 429 (2 s) is left to run and the retry succeeds with no continuation record or interrupt",
      prompt.status === 200 &&
        done &&
        idle &&
        (counts.c_short ?? 0) >= 2 &&
        near &&
        rec === null &&
        suppressed.length === 0 &&
        !types.includes("session.execution.interrupted") &&
        types.includes("session.retry.scheduled") &&
        types.includes("session.execution.succeeded"),
      `requests=${counts.c_short ?? 0} record=${JSON.stringify(rec)} suppressed=${suppressed.length} near=${near} events=${types.join(",")}`,
    );
    console.log(`  event order (c): ${types.join(" > ")}`);
  }

  // (d) endless short 429 -> taken over at the 4th consecutive near retry.
  {
    const sid = String(
      (await h.client.createSession({
        model: { providerID: "mock", id: "d_loop" },
        title: "d-loop",
        location: { directory: h.paths.cwd },
      })).id,
    );
    const prompt = await postJson(`${h.proxy.url}/api/session/${sid}/prompt`, { text: "work against an exhausted account" });
    const recorded = await pollUntil(async () => {
      const st = await getJson(`${h.proxy.url}/api/webui/limits/state`);
      return !!((st.state as Json).continuations as Json)[sid];
    }, 25_000, 150);
    const idle = await pollUntil(async () => {
      const active = await getJson(`${h.proxy.url}/api/session/active`);
      return !(active.data && typeof active.data === "object" && sid in (active.data as Json));
    }, 10_000, 150);
    await sleep(400);
    const st = await getJson(`${h.proxy.url}/api/webui/limits/state`);
    const rec = (((st.state as Json).continuations as Json)[sid] ?? null) as Json | null;
    const evs = h.client.events.all().filter((e) => (e.data as Json | undefined)?.sessionID === sid);
    const retryCount = evs.filter((e) => e.type === "session.retry.scheduled").length;
    const types = evs.map((e) => e.type);
    check(
      "d: endless short 429 is taken over on the 4th consecutive near retry (limited record, stopped)",
      prompt.status === 200 &&
        recorded &&
        idle &&
        rec?.status === "limited" &&
        retryCount === 4 &&
        (counts.d_loop ?? 0) === 4 &&
        !types.includes("session.execution.succeeded"),
      `retries=${retryCount} requests=${counts.d_loop ?? 0} record=${rec?.status} events=${types.join(",")}`,
    );
    console.log(`  event order (d): ${types.join(" > ")}`);
  }
} catch (err) {
  failed++;
  const msg = `FAIL setup/fatal — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
  failures.push(msg);
  console.log(msg);
} finally {
  try {
    if (h) await h.dumpArtifacts();
  } catch {
    /* best effort */
  }
  try {
    await h?.stop();
  } catch {
    /* ignore */
  }
  try {
    provider.stop(true);
  } catch {
    /* ignore */
  }
  try {
    rmSync(SCRATCH, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
console.log(`limits-check: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
void ROOT;
