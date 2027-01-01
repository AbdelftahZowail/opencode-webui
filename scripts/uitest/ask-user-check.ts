#!/usr/bin/env bun
/**
 * ask-user extension end-to-end check.
 *
 * Boots the isolated testkit instance with webui-extensions/ask-user installed
 * (browser, proxy and engine strata), drives the real Chromium UI, and uses
 * the engine tool module itself (stubbed plugin API) as the engine half so the
 * full tool -> loopback bridge -> proxy state -> browser -> tool-result path
 * runs for real. Secret values are checked against every response, event,
 * log, webhook payload, state file and stored engine message.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Reporter, expect, start, type TestkitHandle } from "../testkit/harness";

const ROOT = join(import.meta.dir, "..", "..");
const EXT_DIR = join(ROOT, "webui-extensions", "ask-user");
const EVIDENCE = "/tmp/opencode/evidence/ext/ask-user";
const require = createRequire(import.meta.url);

const rep = new Reporter();
let h: TestkitHandle | null = null;

interface ToolDef {
  name: string;
  execute: (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<{ output: string }>;
}
const tools = new Map<string, ToolDef>();
const hintTexts: string[] = [];

async function loadEngineTools(): Promise<void> {
  const mod = require(join(EXT_DIR, "engine", "index.js")) as {
    id?: string;
    setup: (api: unknown) => Promise<unknown>;
  };
  expect(mod.id).toBe("ask-user");
  const api = {
    tool: {
      transform: async (cb: (editor: { add: (t: ToolDef) => void }) => void) => {
        cb({ add: (t) => tools.set(t.name, t) });
        return { dispose: async () => undefined };
      },
    },
    session: {
      hook: async (name: string, cb: (m: { system: Array<{ type?: string; text?: string }> }) => void) => {
        if (name === "context") {
          const m = { system: [] as Array<{ type?: string; text?: string }> };
          cb(m);
          for (const s of m.system) if (typeof s.text === "string") hintTexts.push(s.text);
        }
        return { dispose: async () => undefined };
      },
    },
  };
  await mod.setup(api);
}

function toolContext(sessionID: string): Record<string, unknown> {
  return {
    sessionID,
    signal: new AbortController().signal,
    progress: async () => undefined,
  };
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  sessionID: string,
  timeoutMs = 20_000,
): Promise<string> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  const result = await Promise.race([
    tool.execute(args, toolContext(sessionID)),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`tool ${name} timed out`)), timeoutMs)),
  ]);
  return typeof result.output === "string" ? result.output : JSON.stringify(result);
}

function startTool(
  name: string,
  args: Record<string, unknown>,
  sessionID: string,
): Promise<string> {
  const tool = tools.get(name);
  if (!tool) return Promise.reject(new Error(`tool ${name} not registered`));
  return tool.execute(args, toolContext(sessionID)).then((r) => r.output);
}

async function proxyJSON<T = unknown>(path: string, init?: RequestInit): Promise<{ status: number; text: string; json: T }> {
  const res = await fetch(`${h!.proxy.url}${path}`, init);
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    /* non-json */
  }
  return { status: res.status, text, json: json as T };
}

async function createSession(title: string): Promise<string> {
  const created = (await h!.client.createSession({
    title,
    location: { directory: h!.paths.cwd },
  })) as { id?: string };
  if (!created?.id) throw new Error(`createSession(${title}) returned no id`);
  return created.id;
}

async function bridgeFile(): Promise<{ url: string; token: string; pid?: number }> {
  const dir = join(h!.paths.state, "opencode-webui", "ask-user");
  const file = ["bridge.sandbox.json", "bridge.json"]
    .map((name) => join(dir, name))
    .find((candidate) => existsSync(candidate));
  if (!file) throw new Error("ask-user bridge file not found");
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { url: string; token: string; pid?: number };
  const mode = statSync(file).mode & 0o777;
  expect(mode).toBe(0o600);
  return parsed;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function findDeadPid(start = 9_000_000): number {
  let pid = start;
  while (pid < 9_100_000 && pidAlive(pid)) pid += 1;
  return pid;
}

async function bridgeCall(path: string, body?: unknown): Promise<unknown> {
  const b = await bridgeFile();
  const res = await fetch(`${b.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${b.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

/** Collect text every place a secret must never appear. */
async function grepEvidence(secret: string, sessions: string[]): Promise<string[]> {
  const hits: string[] = [];
  const check = (label: string, value: string): void => {
    if (value.includes(secret)) hits.push(label);
  };
  const stateDir = join(h!.paths.state, "opencode-webui", "ask-user");
  const stateFile = join(stateDir, "state.json");
  const stateMode = statSync(stateFile).mode & 0o777;
  if (stateMode !== 0o600) hits.push(`state.json mode ${stateMode.toString(8)}`);

  const requests = await proxyJSON<{ data?: unknown }>("/api/webui/ext/ask-user/requests");
  check("GET requests response", requests.text);
  check("state.json", readFileSync(stateFile, "utf8"));
  for (const name of ["bridge.json", "bridge.sandbox.json"]) {
    const p = join(stateDir, name);
    if (existsSync(p)) check(name, readFileSync(p, "utf8"));
  }
  check("proxy log", h!.proxyLog());
  check("engine log", h!.engineLog());
  const events = h!.client.events.all();
  check("events buffer", JSON.stringify(events));
  if (existsSync(join(h!.paths.state, "opencode-webui", "ext-kv.json"))) {
    check("ext-kv.json", readFileSync(join(h!.paths.state, "opencode-webui", "ext-kv.json"), "utf8"));
  }
  for (const sid of sessions) {
    const msgs = await h!.client.messages(sid, { limit: 100 });
    check(`stored messages ${sid}`, JSON.stringify(msgs));
    check(`stored transcript ${sid}`, await h!.client.transcript(sid));
  }
  // The browser DOM must not retain the value either (password field is cleared).
  if (h!.ui.started) {
    check("rendered DOM body text", await h!.ui.bodyText());
    check("page HTML", await h!.ui.html());
  }
  return hits;
}

try {
  h = await start({ extensions: [EXT_DIR], artifactsDir: EVIDENCE });
  process.env.XDG_STATE_HOME = h.paths.state;
  rep.onFailure(() => {
    void h!.dumpArtifacts();
  });
  await loadEngineTools();

  const sessionsUsed: string[] = [];

  await rep.check("install — manifest, bundle, proxy route, engine plugin active + tools/hint", async () => {
    const manifest = await h!.client.extensionManifest();
    const entry = manifest.find((e) => e.id === "ask-user") as { url?: string } | undefined;
    expect(Boolean(entry?.url), "ask-user browser bundle url").toBe(true);
    const plugins = await h!.client.plugins();
    const plugin = plugins.find((p) => (p as { id?: string }).id === "ask-user") as
      | { state?: { status?: string } }
      | undefined;
    expect(plugin?.state?.status).toBe("active");
    const requests = await proxyJSON("/api/webui/ext/ask-user/requests");
    expect(requests.status).toBe(200);
    expect(tools.has("ask_user"), "ask_user tool registered").toBe(true);
    expect(tools.has("user_progress"), "user_progress tool registered").toBe(true);
    expect(hintTexts.join("\n")).toContain("tools.ask_user");
    await bridgeFile();
  });

  await rep.check("package ships the proxy/engine folder and browser hides without proxy health", async () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files?: string[] };
    expect(pkg.files?.includes("webui-extensions/ask-user"), "package.json files ships ask-user").toBe(true);
    const health = await proxyJSON<{ ok?: boolean; id?: string }>("/api/webui/ext/ask-user/health");
    expect(health.status, `health HTTP ${health.status}`).toBe(200);
    expect(health.json.ok).toBe(true);
    expect(health.json.id).toBe("ask-user");

    const mod = (await import(`${join(EXT_DIR, "index.tsx")}?health-gate=${Date.now()}`)) as {
      activate: (ctx: unknown) => Promise<void>;
    };
    const registered: unknown[] = [];
    const polled: unknown[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      await mod.activate({
        register: (entry: unknown) => registered.push(entry),
        poll: (opts: unknown) => {
          polled.push(opts);
          return () => undefined;
        },
        settings: { get: () => ({}), subscribe: () => () => undefined },
        onDispose: () => undefined,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(registered.length, "browser registers nothing when proxy health is missing").toBe(0);
    expect(polled.length, "browser starts no polling when proxy health is missing").toBe(0);
  });

  await rep.check("settings shows agent tool connection (bridge calls) and how to add it", async () => {
    const initialCfg = await proxyJSON<{ data?: { engine?: { connected?: boolean; lastCallAt?: number | null } } }>(
      "/api/webui/ext/ask-user/config",
    );
    expect(initialCfg.status).toBe(200);
    expect(initialCfg.json.data?.engine?.connected, "no bridge call yet").toBe(false);

    await h!.ui.goto("/");
    await h!.ui.clickText("Settings", { timeoutMs: 15_000 }).catch(async () => {
      await h!.ui.evaluate(`document.querySelector('button[title="Settings"]')?.click()`);
    });
    await h!.ui.waitForSelector(
      '[data-oc-ext-index-row][data-oc-ext-id="ask-user"] [data-oc-ext-open]',
      { timeoutMs: 15_000 },
    );
    await h!.ui.click('[data-oc-ext-index-row][data-oc-ext-id="ask-user"] [data-oc-ext-open]');
    await h!.ui.waitFor(`document.body.innerText.includes("Ask user webhook & agent tool")`, { timeoutMs: 15_000 });
    await h!.ui.waitForSelector("[data-ask-user-engine]", { timeoutMs: 10_000 });
    await h!.ui.waitFor(
      `document.querySelector("[data-ask-user-engine]")?.getAttribute("data-ask-user-engine-connected") === "false"`,
      { timeoutMs: 10_000 },
    );
    const disconnected = await h!.ui.text("[data-ask-user-engine]");
    expect(disconnected, "shows not connected").toContain("Agent tool not connected");
    expect(disconnected, "explains how to add the engine plugin").toContain("opencode.jsonc");
    expect(disconnected).toContain("plugin");
    expect(disconnected).toContain("restart");

    const sid = await createSession("Ask user engine connection session");
    sessionsUsed.push(sid);
    const toolOut = await runTool("user_progress", { label: "connection probe", done: true }, sid);
    expect(toolOut).toContain("Progress cleared");
    await h!.ui.waitFor(
      `document.querySelector("[data-ask-user-engine]")?.getAttribute("data-ask-user-engine-connected") === "true"`,
      { timeoutMs: 10_000 },
    );
    const connected = await h!.ui.text("[data-ask-user-engine]");
    expect(connected, "shows connected after bridge call").toContain("Agent tool connected");
    expect(connected).toContain("engine half has called");
    const cfg = await proxyJSON<{ data?: { engine?: { connected?: boolean; lastCallAt?: number | null } } }>(
      "/api/webui/ext/ask-user/config",
    );
    expect(cfg.json.data?.engine?.connected).toBe(true);
    expect((cfg.json.data?.engine?.lastCallAt ?? 0) > 0, "last bridge call timestamp recorded").toBe(true);
  });

  await rep.check("info request — card above composer, answer round-trip, no secret", async () => {
    const sid = await createSession("Ask user info session");
    sessionsUsed.push(sid);
    await h!.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 30_000 });

    const pending = startTool(
      "ask_user",
      {
        title: "Which environment?",
        details: "Pick the deployment target.",
        kind: "info",
        fields: [{ key: "env", label: "Environment", type: "choice", options: ["staging", "prod"], required: true }],
        wait: true,
        timeoutMinutes: 1,
      },
      sid,
    );
    await h!.ui.waitForSelector("[data-ask-user-card]", { timeoutMs: 20_000 });
    const text = await h!.ui.text("[data-ask-user-card]");
    expect(text ?? "").toContain("Which environment?");
    expect(text ?? "").toContain("Pick the deployment target.");
    const aboveComposer = await h!.ui.evaluate<boolean>(`(() => {
      const card = document.querySelector("[data-ask-user-card]");
      const composer = document.querySelector("[data-oc-composer]");
      const slot = document.querySelector('[data-oc-slot="composer.above"]');
      if (!card || !composer || !slot) return false;
      return card.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top + 1;
    })()`);
    expect(aboveComposer, "card renders above the composer in the composer.above slot").toBe(true);
    const shot = await h!.ui.screenshot(join(EVIDENCE, "card-info.png"));
    console.log(`[evidence] ${shot}`);

    await h!.ui.evaluate(`(() => {
      const el = document.querySelector('[data-ask-user-field="env"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(el, "staging");
      el.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await h!.ui.click("[data-ask-user-submit]");
    const output = await pending;
    expect(output).toContain("Environment: staging");
    await h!.ui.waitFor(`!document.querySelector("[data-ask-user-card]")`, { timeoutMs: 10_000 });
  });

  await rep.check("password field type is rejected — secret value never reaches messages/events/logs/API/state", async () => {
    const sid = await createSession("Ask user password field session");
    sessionsUsed.push(sid);
    await h!.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 30_000 });
    const sentinel = `WEBUI_PASSWORD_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;

    // The engine tool rejects a password field with an explanation to use secret.
    const toolOut = await runTool(
      "ask_user",
      {
        title: "Password rejected",
        kind: "info",
        fields: [{ key: "pw", label: "Password", type: "password", placeholder: sentinel }],
        wait: true,
        timeoutMinutes: 1,
      },
      sid,
    );
    expect(toolOut).toContain('cannot have type "password"');
    expect(toolOut).toContain('kind:"secret"');
    expect(toolOut.includes(sentinel), "rejection never echoes the field placeholder").toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    const afterTool = await proxyJSON("/api/webui/ext/ask-user/requests");
    expect(afterTool.text.includes("Password rejected"), "no request is created for a password field").toBe(false);
    expect(
      await h!.ui.evaluate<boolean>(`!document.querySelector("[data-ask-user-card]")`),
      "no browser card is rendered for a rejected password field",
    ).toBe(true);

    // Direct bridge requests with a password field are rejected too.
    const b = await bridgeFile();
    const directReq = await fetch(`${b.url}/request`, {
      method: "POST",
      headers: { authorization: `Bearer ${b.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        sessionID: sid,
        title: "Password bypass",
        kind: "info",
        fields: [{ key: "pw", label: "Password", type: "password", placeholder: sentinel }],
      }),
    });
    const directText = await directReq.text();
    const directBody = JSON.parse(directText) as { error?: string };
    expect(directReq.status, `bridge password field HTTP ${directReq.status}`).toBe(400);
    expect(directBody.error ?? "").toContain('kind "secret"');
    expect(directText.includes(sentinel), "bridge rejection never echoes the placeholder").toBe(false);
    const afterDirect = await proxyJSON("/api/webui/ext/ask-user/requests");
    expect(afterDirect.text.includes("Password bypass")).toBe(false);

    // Defense in depth: a legacy persisted password field cannot accept a value.
    const stateFile = join(h!.paths.state, "opencode-webui", "ask-user", "state.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      requests: Array<Record<string, unknown>>;
    };
    const legacyId = `legacy${Date.now().toString(36)}`;
    state.requests.push({
      id: legacyId,
      sessionID: sid,
      sessionTitle: "Legacy password session",
      kind: "info",
      title: "Legacy password",
      fields: [{ key: "pw", label: "Password", type: "password", required: true }],
      urgent: false,
      wait: true,
      timeoutMinutes: 30,
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 60_000,
      status: "open",
      secretFile: null,
    });
    writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
    chmodSync(stateFile, 0o600);
    const answer = await proxyJSON("/api/webui/ext/ask-user/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: legacyId, fields: { pw: sentinel }, text: sentinel }),
    });
    expect(answer.status, `legacy password answer HTTP ${answer.status}`).toBe(400);
    expect((answer.json as { error?: string })?.error ?? "").toContain('kind "secret"');
    expect(answer.text.includes(sentinel), "rejection response never echoes the submitted value").toBe(false);
    const cleaned = JSON.parse(readFileSync(stateFile, "utf8")) as {
      requests: Array<{ id: string }>;
    };
    cleaned.requests = cleaned.requests.filter((r) => r.id !== legacyId);
    writeFileSync(stateFile, JSON.stringify(cleaned), { mode: 0o600 });
    chmodSync(stateFile, 0o600);

    const hits = await grepEvidence(sentinel, sessionsUsed);
    expect(hits.join(", "), "password-field value never reaches messages/events/logs/API/state/DOM").toBe("");
  });

  await rep.check("action request — Done / Can't do it + note, extension page lists all sessions", async () => {
    const sid = await createSession("Ask user action session");
    sessionsUsed.push(sid);
    await h!.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 30_000 });
    const pending = startTool(
      "ask_user",
      { title: "Plug in the cable", details: "Then confirm.", kind: "action", wait: true, timeoutMinutes: 1 },
      sid,
    );
    await h!.ui.waitForSelector("[data-ask-user-card]", { timeoutMs: 20_000 });
    await h!.ui.fill("[data-ask-user-note]", "plugged in");
    await h!.ui.click("[data-ask-user-done]");
    expect(await pending).toContain("Done — plugged in");

    const sid2 = await createSession("Ask user second session");
    sessionsUsed.push(sid2);
    const pending2 = startTool(
      "ask_user",
      { title: "Grant access", kind: "action", wait: true, timeoutMinutes: 1 },
      sid2,
    );
    await h!.ui.goto("/ext/ask-user-page");
    await h!.ui.waitForSelector("[data-ask-user-page]", { timeoutMs: 20_000 });
    await h!.ui.waitFor(
      `document.body.innerText.includes("Grant access") && document.body.innerText.includes("Ask user second session")`,
      { timeoutMs: 20_000 },
    );
    const shot = await h!.ui.screenshot(join(EVIDENCE, "page-open-requests.png"));
    console.log(`[evidence] ${shot}`);
    await h!.ui.clickText("Can't do it");
    expect(await pending2).toContain("Can't do it");
  });

  let secretValue = "";
  let secretPath = "";

  await rep.check("secret request — 0600 file outside repo, path-only result, Forget deletes it, grep all surfaces", async () => {
    secretValue = `WEBUI_SECRET_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    const sid = await createSession("Ask user secret session");
    sessionsUsed.push(sid);

    // Configure a loopback webhook receiver first, and verify payload allowlist.
    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    let receiverStatus = 200;
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        received.push({ path: url.pathname, body });
        return new Response("ok", { status: receiverStatus });
      },
    });
    try {
      const bad = await proxyJSON("/api/webui/ext/ask-user/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ webhookUrl: "http://example.invalid/hook" }),
      });
      expect(bad.status).toBe(400);
      const set = await proxyJSON("/api/webui/ext/ask-user/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ webhookUrl: `http://127.0.0.1:${receiver.port}/hook` }),
      });
      expect(set.status).toBe(200);
      const test = await proxyJSON<{ ok?: boolean }>("/api/webui/ext/ask-user/webhook/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(test.status).toBe(200);
      expect(test.json.ok).toBe(true);
      expect(received.length).toBeGreaterThan(0);
      expect(Object.keys(received[0]!.body).sort().join(",")).toBe("kind,link,sessionTitle,title");

      receiverStatus = 500;
      const failed = await proxyJSON<{ ok?: boolean }>("/api/webui/ext/ask-user/webhook/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(failed.status).toBe(200);
      expect(failed.json.ok).toBe(false);
      const cfg = await proxyJSON<{ data?: { last?: { ok?: boolean; status?: number } } }>("/api/webui/ext/ask-user/config");
      expect(cfg.json.data?.last?.ok).toBe(false);
      expect(cfg.json.data?.last?.status).toBe(500);
      receiverStatus = 200;

      await h!.ui.goto(`/session/${encodeURIComponent(sid)}`);
      await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 30_000 });
      const pending = startTool(
        "ask_user",
        {
          title: "API token",
          details: "DETAILS_SENTINEL never leaves the card",
          kind: "secret",
          urgent: true,
          wait: true,
          timeoutMinutes: 1,
        },
        sid,
      );
      await h!.ui.waitForSelector("[data-ask-user-secret]", { timeoutMs: 20_000 });
      expect(await h!.ui.text("[data-ask-user-urgent]")).toContain("Urgent");
      await h!.ui.fill("[data-ask-user-secret]", secretValue);
      await h!.ui.click("[data-ask-user-save-secret]");
      const output = await pending;
      const match = output.match(/Secret saved to 0600 file: (\/[^\n]+)/);
      expect(Boolean(match?.[1]), `tool output carries a file path: ${output}`).toBe(true);
      secretPath = match![1]!.trim();
      expect(output).toContain("$(cat");
      expect(output.includes(secretValue), "tool output never includes the secret").toBe(false);

      expect(existsSync(secretPath), "secret file exists").toBe(true);
      expect(statSync(secretPath).mode & 0o777).toBe(0o600);
      expect(statSync(join(secretPath, "..")).mode & 0o777).toBe(0o700);
      expect(readFileSync(secretPath, "utf8")).toBe(secretValue);
      expect(secretPath.startsWith(ROOT + "/"), "secret file is outside the repository").toBe(false);
      expect(secretPath.startsWith(process.cwd() + "/"), "secret file is outside the working tree").toBe(false);

      await h!.ui.goto("/ext/ask-user-page");
      await h!.ui.waitFor(`!!document.querySelector("[data-ask-user-forget]")`, { timeoutMs: 20_000 });
      const shot = await h!.ui.screenshot(join(EVIDENCE, "page-secret-forget.png"));
      console.log(`[evidence] ${shot}`);
      const pageText = await h!.ui.bodyText();
      expect(pageText.includes(secretValue), "page never shows the secret").toBe(false);

      // Webhook payload from the secret request must not carry details or value.
      await new Promise((r) => setTimeout(r, 500));
      const hookText = JSON.stringify(received);
      expect(hookText.includes(secretValue), "webhook payloads never include the secret").toBe(false);
      expect(hookText.includes("DETAILS_SENTINEL"), "webhook payloads never include details").toBe(false);

      // Probe the bridge status response directly for the same request id.
      const state = JSON.parse(readFileSync(join(h!.paths.state, "opencode-webui", "ask-user", "state.json"), "utf8")) as {
        requests: Array<{ id: string; secretFile?: string; title?: string }>;
      };
      const rec = state.requests.find((r) => r.secretFile === secretPath);
      expect(Boolean(rec?.id), "state tracks the secret file path").toBe(true);
      const bridgeStatus = await bridgeCall(`/status?id=${encodeURIComponent(rec!.id!)}&waitMs=1`);
      const bridgeText = JSON.stringify(bridgeStatus);
      expect(bridgeText.includes(secretValue)).toBe(false);
      expect(bridgeText).toContain("file");

      const hits = await grepEvidence(secretValue, sessionsUsed);
      expect(hits.join(", "), "secret never appears in responses/events/logs/messages/state").toBe("");

      await h!.ui.click("[data-ask-user-forget]");
      await h!.ui.waitFor(`!document.querySelector("[data-ask-user-forget]")`, { timeoutMs: 10_000 });
      expect(existsSync(secretPath), "Forget deletes the secret file").toBe(false);
    } finally {
      receiver.stop(true);
    }
  });

  await rep.check("secret wait:false + auto-delete after 24h and on session end + timeout", async () => {
    // wait:false returns immediately; answer arrives later as a message with path only.
    const lateValue = `WEBUI_LATE_SECRET_${Date.now().toString(36)}`;
    const sidLate = await createSession("Ask user late session");
    sessionsUsed.push(sidLate);
    const immediate = await runTool(
      "ask_user",
      { title: "Late secret", kind: "secret", wait: false, timeoutMinutes: 1 },
      sidLate,
    );
    expect(immediate).toContain("Continue working");
    const open = await proxyJSON<{ data?: { requests?: Array<{ id: string; title: string; sessionID: string }> } }>(
      "/api/webui/ext/ask-user/requests",
    );
    const rec = open.json.data?.requests?.find((r) => r.title === "Late secret" && r.sessionID === sidLate);
    expect(Boolean(rec?.id), "wait:false request is open for the user").toBe(true);
    const answerRes = await proxyJSON("/api/webui/ext/ask-user/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: rec!.id, value: lateValue }),
    });
    expect(answerRes.status).toBe(200);
    expect(answerRes.text.includes(lateValue), "answer response never echoes the value").toBe(false);
    const stateFile = join(h!.paths.state, "opencode-webui", "ask-user", "state.json");
    let file = "";
    await h!.waitFor(async () => {
      const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
        requests: Array<{ id: string; secretFile?: string; deliveredAt?: number }>;
      };
      const row = state.requests.find((r) => r.id === rec!.id);
      file = row?.secretFile ?? "";
      return Boolean(file && row?.deliveredAt);
    }, { timeoutMs: 15_000, label: "wait:false secret delivered" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const messagesText = JSON.stringify(await h!.client.messages(sidLate, { limit: 50 }));
    expect(messagesText).toContain(file.replace(/\\/g, "\\\\").replace(/'/g, "\\'")) ;
    expect(messagesText.includes(lateValue), "delivered message never contains the secret value").toBe(false);

    // Session end deletes its secret files.
    const sidDelete = await createSession("Ask user delete session");
    sessionsUsed.push(sidDelete);
    const pendingDelete = startTool(
      "ask_user",
      { title: "Session-scoped secret", kind: "secret", wait: true, timeoutMinutes: 1 },
      sidDelete,
    );
    const openBefore = await h!.waitFor(async () => {
      const data = await proxyJSON<{ data?: { requests?: Array<{ id: string; title: string; sessionID: string }> } }>(
        "/api/webui/ext/ask-user/requests",
      );
      return data.json.data?.requests?.find((r) => r.sessionID === sidDelete && r.title === "Session-scoped secret");
    }, { timeoutMs: 10_000, label: "session-scoped secret request" });
    await proxyJSON("/api/webui/ext/ask-user/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: openBefore.id, value: "delete-me-secret" }),
    });
    const outDelete = await pendingDelete;
    const deletePath = outDelete.match(/file: (\/[^\n]+)/)?.[1]?.trim() ?? "";
    expect(existsSync(deletePath), "delete-rule secret file created").toBe(true);
    await h!.client.deleteSession(sidDelete);
    await h!.waitFor(() => !existsSync(deletePath), { timeoutMs: 15_000, label: "secret deleted on session end" });

    // 24h automatic expiry: age the metadata then trigger cleanup through a read.
    const sidAge = await createSession("Ask user age session");
    sessionsUsed.push(sidAge);
    const pendingAge = startTool(
      "ask_user",
      { title: "Aging secret", kind: "secret", wait: true, timeoutMinutes: 1 },
      sidAge,
    );
    const openAge = await h!.waitFor(async () => {
      const data = await proxyJSON<{ data?: { requests?: Array<{ id: string; title: string; sessionID: string }> } }>(
        "/api/webui/ext/ask-user/requests",
      );
      return data.json.data?.requests?.find((r) => r.sessionID === sidAge && r.title === "Aging secret");
    }, { timeoutMs: 10_000, label: "aging secret request" });
    await proxyJSON("/api/webui/ext/ask-user/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: openAge.id, value: "age-me-secret" }),
    });
    const outAge = await pendingAge;
    const agePath = outAge.match(/file: (\/[^\n]+)/)?.[1]?.trim() ?? "";
    const aged = JSON.parse(readFileSync(stateFile, "utf8")) as {
      requests: Array<{ id: string; secretExpiresAt?: number }>;
    };
    const rowAge = aged.requests.find((r) => r.id === openAge.id);
    rowAge!.secretExpiresAt = Date.now() - 1;
    writeFileSync(stateFile, JSON.stringify(aged), { mode: 0o600 });
    chmodSync(stateFile, 0o600);
    await proxyJSON("/api/webui/ext/ask-user/requests");
    expect(existsSync(agePath), "secret auto-deleted after its 24h expiry").toBe(false);

    // Timeout: tiny timeoutMinutes returns timed_out and removes the open card.
    const t0 = Date.now();
    const timedOut = await runTool(
      "ask_user",
      { title: "Nobody answers", kind: "info", wait: true, timeoutMinutes: 0.01 },
      sidAge,
      15_000,
    );
    expect(timedOut).toContain("Timed out");
    expect(Date.now() - t0 < 15_000, "timeout resolves promptly").toBe(true);
  });

  await rep.check("lost updates: POST /request and webhook/test reload state after awaits", async () => {
    const tmpRoot = `/tmp/opencode/ask-user-race-${process.pid}-${Date.now()}`;
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const savedEnv = {
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      WEBUI_ENGINE_URL: process.env.WEBUI_ENGINE_URL,
      WEBUI_ENGINE_PASSWORD: process.env.WEBUI_ENGINE_PASSWORD,
      WEBUI_SANDBOX: process.env.WEBUI_SANDBOX,
    };
    let slowTitleStarted!: () => void;
    const slowTitlePromise = new Promise<void>((resolve) => {
      slowTitleStarted = resolve;
    });
    let testWebhookStarted!: () => void;
    const testWebhookPromise = new Promise<void>((resolve) => {
      testWebhookStarted = resolve;
    });
    let requestWebhookStarted!: () => void;
    const requestWebhookPromise = new Promise<void>((resolve) => {
      requestWebhookStarted = resolve;
    });
    const engineAuthHeaders: Array<string | null> = [];
    const fakeEngine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        engineAuthHeaders.push(req.headers.get("authorization"));
        const u = new URL(req.url);
        if (u.pathname === "/api/session/slow-title") {
          slowTitleStarted();
          await new Promise((r) => setTimeout(r, 800));
          return Response.json({ data: { title: "Slow title" } });
        }
        if (u.pathname.startsWith("/api/session/")) {
          return Response.json({ data: { title: "Fast title" } });
        }
        return Response.json({ data: {} });
      },
    });
    const webhook = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const payload = (await req.json().catch(() => ({}))) as { title?: string };
        if (u.pathname === "/hook" && payload.title === "Test notification") {
          testWebhookStarted();
          await new Promise((r) => setTimeout(r, 700));
        } else if (u.pathname === "/slow-request" && payload.title === "Request D") {
          requestWebhookStarted();
          await new Promise((r) => setTimeout(r, 700));
        }
        return new Response("ok");
      },
    });
    let disposeFn: (() => void) | undefined;
    try {
      mkdirSync(join(tmpRoot, "opencode"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(tmpRoot, "opencode", "service.json"),
        JSON.stringify({ url: "http://127.0.0.1:1", password: "REGISTERED_ENGINE_SECRET" }),
        { mode: 0o600 },
      );
      process.env.XDG_STATE_HOME = tmpRoot;
      process.env.WEBUI_ENGINE_URL = `http://127.0.0.1:${Number(fakeEngine.port)}`;
      delete process.env.WEBUI_ENGINE_PASSWORD;
      delete process.env.WEBUI_SANDBOX;
      const imported = (await import(join(EXT_DIR, "server.ts"))) as {
        default: {
          routes: Array<{
            method: string;
            path: string;
            handler: (req: Request, ctx: { url: URL }) => Response | Promise<Response>;
          }>;
          dispose?: () => void;
        };
      };
      const server = imported.default;
      disposeFn = server.dispose;
      const stateFile = join(tmpRoot, "opencode-webui", "ask-user", "state.json");
      const bridge = (): { url: string; token: string } =>
        JSON.parse(readFileSync(join(tmpRoot, "opencode-webui", "ask-user", "bridge.json"), "utf8")) as {
          url: string;
          token: string;
        };
      const postBridge = async (path: string, body: unknown): Promise<Response> => {
        const b = bridge();
        return fetch(`${b.url}${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${b.token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      };
      const callRoute = async (method: string, path: string, body?: unknown): Promise<Response> => {
        const route = server.routes.find((r) => r.method === method && r.path === path);
        if (!route) throw new Error(`route ${method} ${path} not found`);
        const url = new URL(`http://127.0.0.1/api/webui/ext/ask-user/${path}`);
        const init: RequestInit = { method };
        if (body !== undefined) {
          init.headers = { "content-type": "application/json" };
          init.body = JSON.stringify(body);
        }
        return route.handler(new Request(url, init), { url });
      };
      const readState = (): {
        requests: Array<{ id: string; title: string; status: string; answer?: { summary?: string } }>;
        webhook: { url?: string; last?: unknown };
      } => JSON.parse(readFileSync(stateFile, "utf8"));

      // 1. /request awaits sessionTitle() before touching state.
      const reqA = await postBridge("/request", { sessionID: "fast-a", title: "Request A", kind: "info" });
      expect(reqA.status).toBe(200);
      expect(
        engineAuthHeaders.length > 0 && engineAuthHeaders.every((h) => h === null),
        "WEBUI_ENGINE_URL never receives the registered engine password",
      ).toBe(true);
      const idA = ((await reqA.json()) as { id: string }).id;
      const slowReqPromise = postBridge("/request", { sessionID: "slow-title", title: "Request B", kind: "info" });
      await slowTitlePromise;
      const answerA = await callRoute("POST", "answer", { id: idA, text: "answered during slow title" });
      expect(answerA.status, `answer A during slow title HTTP ${answerA.status}`).toBe(200);
      const slowRes = await slowReqPromise;
      expect(slowRes.status).toBe(200);
      const idB = ((await slowRes.json()) as { id: string }).id;
      const listAfterSlow = await callRoute("GET", "requests");
      const listJson = (await listAfterSlow.json()) as { data: { requests: Array<{ id: string; title: string }> } };
      expect(listJson.data.requests.some((r) => r.id === idB && r.title === "Request B"), "slow request saved").toBe(true);
      expect(listJson.data.requests.some((r) => r.id === idA), "answer to A was not erased by slow request").toBe(false);
      const stateAfterSlow = readState();
      const recA = stateAfterSlow.requests.find((r) => r.id === idA);
      expect(recA?.status, "A remains answered after B saved").toBe("answered");
      expect(recA?.answer?.summary ?? "", "A answer preserved").toContain("answered during slow title");
      const bNow = bridge();
      const statusA = await fetch(`${bNow.url}/status?id=${encodeURIComponent(idA)}&waitMs=1`, {
        headers: { authorization: `Bearer ${bNow.token}` },
      });
      expect(((await statusA.json()) as { status?: string }).status, "bridge status sees A answered").toBe("answered");

      // 2. webhook/test re-loads state after postWebhook() instead of saving old state.
      const cfg = await callRoute("POST", "config", { webhookUrl: `http://127.0.0.1:${Number(webhook.port)}/hook` });
      expect(cfg.status).toBe(200);
      const testPromise = callRoute("POST", "webhook/test", {});
      await testWebhookPromise;
      const reqC = await postBridge("/request", { sessionID: "fast-c", title: "Request C", kind: "info" });
      expect(reqC.status).toBe(200);
      const idC = ((await reqC.json()) as { id: string }).id;
      const testRes = await testPromise;
      expect(testRes.status).toBe(200);
      expect(((await testRes.json()) as { ok?: boolean }).ok).toBe(true);
      const stateAfterTest = readState();
      expect(stateAfterTest.requests.some((r) => r.id === idC), "request created during webhook/test survives").toBe(true);
      expect((stateAfterTest.webhook.last as { ok?: boolean } | null)?.ok, "webhook/test result saved").toBe(true);

      // 3. A request webhook finishing late must not overwrite a newer webhook URL.
      const cfg2 = await callRoute("POST", "config", {
        webhookUrl: `http://127.0.0.1:${Number(webhook.port)}/slow-request`,
      });
      expect(cfg2.status).toBe(200);
      const reqD = await postBridge("/request", { sessionID: "fast-d", title: "Request D", kind: "info" });
      expect(reqD.status).toBe(200);
      const idD = ((await reqD.json()) as { id: string }).id;
      await requestWebhookPromise;
      const cfgNew = await callRoute("POST", "config", {
        webhookUrl: `http://127.0.0.1:${Number(webhook.port)}/new`,
      });
      expect(cfgNew.status).toBe(200);
      await new Promise((r) => setTimeout(r, 900));
      const finalState = readState();
      expect(finalState.requests.some((r) => r.id === idD), "request D retained").toBe(true);
      expect(
        finalState.webhook.url,
        "late request webhook did not clobber the newer configured URL",
      ).toBe(`http://127.0.0.1:${Number(webhook.port)}/new`);
    } finally {
      try {
        disposeFn?.();
      } catch {
        /* already stopped */
      }
      fakeEngine.stop(true);
      webhook.stop(true);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await rep.check("bridge recovery: sandbox owns bridge.sandbox.json, rewrites missing/dead, keeps main sentinel", async () => {
    const stateDir = join(h!.paths.state, "opencode-webui", "ask-user");
    const sandboxFile = join(stateDir, "bridge.sandbox.json");
    const mainFile = join(stateDir, "bridge.json");
    const original = JSON.parse(readFileSync(sandboxFile, "utf8")) as { url: string; token: string; pid: number };
    expect(pidAlive(original.pid), "sandbox bridge owner pid is alive").toBe(true);

    const sid = await createSession("Ask user bridge recovery session");
    sessionsUsed.push(sid);
    const mainSentinel = JSON.stringify({
      url: "http://127.0.0.1:1",
      token: "main-owner-sentinel",
      pid: findDeadPid(),
    });
    writeFileSync(mainFile, mainSentinel, { mode: 0o600 });
    chmodSync(mainFile, 0o600);
    try {
      // The sandbox file works and a dead-pid main bridge file is skipped.
      const first = await runTool("user_progress", { label: "bridge sentinel", done: true }, sid);
      expect(first, "engine tool reaches sandbox bridge while main sentinel is dead").toContain("Progress cleared");
      await new Promise((r) => setTimeout(r, 1_200));
      expect(readFileSync(mainFile, "utf8"), "sandbox never rewrites main bridge.json").toBe(mainSentinel);
      expect(existsSync(sandboxFile), "sandbox bridge file exists").toBe(true);

      // Deleting the sandbox file: the running instance rewrites it.
      unlinkSync(sandboxFile);
      await h!.waitFor(() => existsSync(sandboxFile), { timeoutMs: 5_000, label: "sandbox bridge rewritten after delete" });
      const rewritten = JSON.parse(readFileSync(sandboxFile, "utf8")) as { url: string; token: string; pid: number };
      expect(rewritten.pid, "rewritten by the same proxy process").toBe(original.pid);
      expect(rewritten.token, "rewritten with the same live token").toBe(original.token);
      const afterDelete = await runTool("user_progress", { label: "bridge deleted", done: true }, sid);
      expect(afterDelete, "engine tool works after bridge file was deleted").toContain("Progress cleared");

      // Overwriting it with a dead owner pid: the running instance rewrites it.
      const deadPid = findDeadPid();
      writeFileSync(
        sandboxFile,
        JSON.stringify({ url: "http://127.0.0.1:1", token: "dead-owner-token", pid: deadPid }),
        { mode: 0o600 },
      );
      chmodSync(sandboxFile, 0o600);
      await h!.waitFor(() => {
        try {
          const now = JSON.parse(readFileSync(sandboxFile, "utf8")) as { token?: string; pid?: number };
          return now.token === original.token && now.pid === original.pid && pidAlive(Number(now.pid));
        } catch {
          return false;
        }
      }, { timeoutMs: 5_000, label: "sandbox bridge rewritten after dead owner" });
      const afterDead = await runTool("user_progress", { label: "bridge dead owner", done: true }, sid);
      expect(afterDead, "engine tool works after dead-pid bridge overwrite").toContain("Progress cleared");
      expect(readFileSync(mainFile, "utf8"), "main bridge.json sentinel survives recovery").toBe(mainSentinel);
    } finally {
      if (existsSync(mainFile)) unlinkSync(mainFile);
    }

    // An isolated sandbox start/stop writes and deletes its own file only.
    const tempRoot = `/tmp/opencode/ask-user-bridge-${process.pid}-${Date.now()}`;
    const tempDir = join(tempRoot, "opencode-webui", "ask-user");
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const tempMain = join(tempDir, "bridge.json");
    const tempSandbox = join(tempDir, "bridge.sandbox.json");
    const tempSentinel = JSON.stringify({
      url: "http://127.0.0.1:1",
      token: "temp-main-owner",
      pid: findDeadPid(),
    });
    writeFileSync(tempMain, tempSentinel, { mode: 0o600 });
    chmodSync(tempMain, 0o600);
    const savedEnv = {
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      WEBUI_SANDBOX: process.env.WEBUI_SANDBOX,
      WEBUI_ENGINE_URL: process.env.WEBUI_ENGINE_URL,
      WEBUI_ENGINE_PASSWORD: process.env.WEBUI_ENGINE_PASSWORD,
    };
    let sandboxModule: { default: { dispose?: () => void } } | undefined;
    try {
      process.env.XDG_STATE_HOME = tempRoot;
      process.env.WEBUI_SANDBOX = "1";
      delete process.env.WEBUI_ENGINE_URL;
      delete process.env.WEBUI_ENGINE_PASSWORD;
      sandboxModule = (await import(`${join(EXT_DIR, "server.ts")}?sandbox-bridge=${Date.now()}`)) as typeof sandboxModule;
      expect(existsSync(tempSandbox), "sandbox start writes bridge.sandbox.json").toBe(true);
      const tempBridge = JSON.parse(readFileSync(tempSandbox, "utf8")) as { token?: string; pid?: number };
      expect(tempBridge.pid, "sandbox bridge points at this process").toBe(process.pid);
      expect(tempBridge.token === "temp-main-owner", "sandbox bridge has its own token").toBe(false);
      expect(readFileSync(tempMain, "utf8"), "sandbox start leaves main bridge.json alone").toBe(tempSentinel);
      sandboxModule?.default.dispose?.();
      sandboxModule = undefined;
      expect(existsSync(tempSandbox), "sandbox stop deletes its own bridge file").toBe(false);
      expect(readFileSync(tempMain, "utf8"), "sandbox stop leaves main bridge.json alone").toBe(tempSentinel);
    } finally {
      try {
        sandboxModule?.default.dispose?.();
      } catch {
        /* already stopped */
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  await rep.check("user_progress tool + settings webhook card", async () => {
    const sid = await createSession("Ask user progress session");
    sessionsUsed.push(sid);
    await h!.ui.goto(`/session/${encodeURIComponent(sid)}`);
    await h!.ui.waitForSelector("[data-oc-composer-input]", { timeoutMs: 30_000 });
    const out = await runTool("user_progress", { label: "Indexing files", percent: 42, note: "step 2" }, sid);
    expect(out).toContain("Progress updated");
    await h!.ui.waitForSelector("[data-ask-user-progress]", { timeoutMs: 15_000 });
    expect(await h!.ui.text("[data-ask-user-progress]")).toContain("Indexing files");
    const shot = await h!.ui.screenshot(join(EVIDENCE, "progress.png"));
    console.log(`[evidence] ${shot}`);
    await runTool("user_progress", { label: "Indexing files", done: true }, sid);
    await h!.ui.waitFor(`!document.querySelector("[data-ask-user-progress]")`, { timeoutMs: 10_000 });

    // Settings › Extensions renders the webhook status/test contribution.
    await h!.ui.goto("/");
    await h!.ui.clickText("Settings", { timeoutMs: 15_000 }).catch(async () => {
      await h!.ui.evaluate(`document.querySelector('button[title="Settings"]')?.click()`);
    });
    await h!.ui.waitForSelector(
      '[data-oc-ext-index-row][data-oc-ext-id="ask-user"] [data-oc-ext-open]',
      { timeoutMs: 15_000 },
    );
    await h!.ui.click('[data-oc-ext-index-row][data-oc-ext-id="ask-user"] [data-oc-ext-open]');
    await h!.ui.waitFor(`document.body.innerText.includes("Ask user webhook")`, { timeoutMs: 15_000 });
    await h!.ui.waitForSelector("[data-ask-user-webhook-test]", { timeoutMs: 10_000 });
    const settingsShot = await h!.ui.screenshot(join(EVIDENCE, "settings-webhook.png"));
    console.log(`[evidence] ${settingsShot}`);
  });

  await rep.check("artifacts saved", async () => {
    const { dir, files } = await h!.dumpArtifacts();
    console.log(`[artifacts] ${dir}\n  ${files.join("\n  ")}`);
  });
} catch (err) {
  rep.rows.push({
    label: "SETUP/teardown (fatal)",
    status: "FAIL",
    detail: (err instanceof Error ? (err.stack ?? err.message) : String(err)).slice(0, 3_000),
  });
  if (h) await h.dumpArtifacts().catch(() => undefined);
} finally {
  await h?.stop();
}

process.exit(rep.print("ask-user check"));
