#!/usr/bin/env bun
/**
 * Focused credential/config redaction check: one isolated engine + proxy.
 * Made-up keys only; asserts browser-facing responses never carry secret
 * values, writes/renames/activates/deletes still work, PATCH cannot write a
 * redacted value back, path tricks and machine-link paths classify safely.
 *
 *   bun run scripts/uitest/credential-redaction-check.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyEnginePath, redactCredentialValue, redactJsonForKind } from "../../server/credentialRedaction";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = mkdtempSync(join(tmpdir(), "webui-cred-redact-"));
const KEY_SECRET = "MADEUP_KEY_ALPHA_1234567890ABCD";
const KEY2_SECRET = "MADEUP_KEY_BETA_0987654321WXYZ";
const OAUTH_ACCESS = "MADEUP_OAUTH_ACCESS_1122334455";
const OAUTH_REFRESH = "MADEUP_OAUTH_REFRESH_6677889900";
const CFG_HEADER = "Bearer MADEUP_CFG_HEADER_1234567890";
const CFG_BODY_KEY = "MADEUP_CFG_BODY_1234567890";
const CFG_MODEL_HEADER = "MADEUP_CFG_MODEL_1234567890";
const CFG_MCP_ENV = "MADEUP_MCP_ENV_1234567890";
const CFG_MCP_HEADER = "Bearer MADEUP_MCP_HEADER_1234567890";
const CFG_AGENT_HEADER = "MADEUP_AGENT_HEADER_1234567890";
const SECRETS = [KEY_SECRET, KEY2_SECRET, OAUTH_ACCESS, OAUTH_REFRESH, CFG_HEADER, CFG_BODY_KEY, CFG_MODEL_HEADER, CFG_MCP_ENV, CFG_MCP_HEADER, CFG_AGENT_HEADER];

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`); }
  else { failed++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(120);
  }
  return false;
}
function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = s.port; s.stop(true);
  if (typeof port !== "number") throw new Error("no free port");
  return port;
}
function containsSecret(text: string): boolean {
  return SECRETS.some((secret) => text.includes(secret));
}

const dirs = {
  home: join(SCRATCH, "home"),
  config: join(SCRATCH, "config"),
  state: join(SCRATCH, "state"),
  data: join(SCRATCH, "data"),
  cache: join(SCRATCH, "cache"),
  tmp: join(SCRATCH, "tmp"),
  cwd: join(SCRATCH, "cwd"),
  ext: join(SCRATCH, "ext"),
};
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
mkdirSync(join(dirs.config, "opencode"), { recursive: true, mode: 0o700 });
const configFile = join(dirs.config, "opencode", "opencode.jsonc");
const initialConfig = {
  $schema: "https://opencode.ai/config.json",
  providers: {
    probe: {
      name: "Probe Provider",
      headers: { Authorization: CFG_HEADER, "x-other": "plain-header" },
      body: { apiKey: CFG_BODY_KEY, model: "m" },
      models: { m: { modelID: "probe/model-long-id-not-a-key", name: "M", headers: { "x-model-secret": CFG_MODEL_HEADER } } },
    },
  },
  mcp: {
    servers: {
      localp: { type: "local", command: ["echo"], environment: { TOKEN: CFG_MCP_ENV, PLAIN: "x" } },
      remotep: { type: "remote", url: "https://example.test/mcp", headers: { Authorization: CFG_MCP_HEADER } },
    },
  },
  agents: {
    helper: { description: "h", mode: "subagent", request: { headers: { "x-agent-secret": CFG_AGENT_HEADER } } },
  },
};
writeFileSync(configFile, JSON.stringify(initialConfig, null, 2) + "\n");

const childEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined) continue;
  if (k === "HOME" || k.startsWith("XDG_") || k.startsWith("WEBUI_")) continue;
  childEnv[k] = v;
}
Object.assign(childEnv, {
  HOME: dirs.home,
  XDG_CONFIG_HOME: dirs.config,
  XDG_STATE_HOME: dirs.state,
  XDG_DATA_HOME: dirs.data,
  XDG_CACHE_HOME: dirs.cache,
  TMPDIR: dirs.tmp,
});

const enginePort = freePort();
const proxyPort = freePort();
const proxyBase = `http://127.0.0.1:${proxyPort}`;
const engineBin = process.env.OPENCODE_ENGINE_BIN ?? Bun.which("opencode2");
if (!engineBin || !existsSync(engineBin)) {
  console.log("SKIP credential-redaction-check: no opencode2 engine binary");
  rmSync(SCRATCH, { recursive: true, force: true });
  process.exit(0);
}
const engineProc = Bun.spawn(
  [engineBin, "serve", "--hostname", "127.0.0.1", "--port", String(enginePort), "--service"],
  { cwd: dirs.cwd, env: childEnv, stdio: ["ignore", "ignore", "ignore"] },
);
let proxyProc: ReturnType<typeof Bun.spawn> | null = null;
let service: { url: string; password?: string } | null = null;

async function directEngine(method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  if (!service) throw new Error("no engine");
  const auth: Record<string, string> = service.password
    ? { authorization: "Basic " + Buffer.from("opencode:" + service.password).toString("base64") }
    : {};
  const res = await fetch(service.url + path, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, text, json };
}

async function proxy(method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any; contentType: string }> {
  const res = await fetch(proxyBase + path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, text, json, contentType: res.headers.get("content-type") ?? "" };
}

try {
  const serviceFile = join(dirs.state, "opencode", "service.json");
  const ready = await pollUntil(() => {
    try {
      const parsed = JSON.parse(readFileSync(serviceFile, "utf8")) as { url?: string; password?: string; pid?: number };
      if (parsed.url && parsed.pid === engineProc.pid) { service = { url: parsed.url, password: parsed.password }; return true; }
    } catch { /* wait */ }
    return false;
  }, 45_000);
  if (!ready) throw new Error("isolated engine did not register service.json");
  proxyProc = Bun.spawn([process.execPath, "run", join(ROOT, "server", "index.ts")], {
    cwd: ROOT,
    env: {
      ...childEnv,
      NODE_ENV: "production",
      WEBUI_SANDBOX: "1",
      WEBUI_HOST: "127.0.0.1",
      WEBUI_PROXY_PORT: String(proxyPort),
      WEBUI_NO_SETUP: "1",
      WEBUI_EXTENSION_DIR: dirs.ext,
      WEBUI_ENGINE_URL: service!.url,
      WEBUI_ENGINE_PASSWORD: service!.password ?? "",
      WEBUI_TELEMETRY: "0",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const proxyReady = await pollUntil(async () => {
    try { const r = await fetch(proxyBase + "/api/webui/config", { signal: AbortSignal.timeout(1000) }); return r.ok; } catch { return false; }
  }, 30_000);
  if (!proxyReady) throw new Error("isolated proxy did not come up");

  // Path tricks and machine-link prefixes classify as the same sensitive route.
  const tricky = [
    "/api/credential", "/api/credential/", "//api/credential", "/api//credential", "/api/credential//",
    "/api/%63redential", "/API/Credential", "/api/credential?x=1", "/api/credential/../credential",
    "/api/webui/m/mch_test/api/credential", "/api/webui/m/mch_test//api/%63redential/",
    "/api/v2/credential", "/v2/api/credential", "/api/experimental/credential",
  ];
  check("path tricks and machine-link paths classify as credential", tricky.every((p) => classifyEnginePath(p) === "credential"), tricky.filter((p) => classifyEnginePath(p) !== "credential").join(","));
  check("config/provider/mcp classify; unrelated routes do not",
    classifyEnginePath("/api/config/") === "config" && classifyEnginePath("/api/provider/x") === "provider" &&
      classifyEnginePath("/api/mcp") === "mcp" && classifyEnginePath("/api/session") === null && classifyEnginePath("/api/event") === null,
    "");

  // Credential value allow-list unit cases.
  const unitKey = redactCredentialValue({ type: "key", key: KEY_SECRET, extra: "MADEUP_EXTRA_DROP", metadata: { token: OAUTH_ACCESS, keep: 1 } }) as Record<string, any>;
  const unitOauth = redactCredentialValue({ type: "oauth", methodID: "m", access: OAUTH_ACCESS, refresh: OAUTH_REFRESH, expires: 123, unknown: "DROP", metadata: { ok: true } }) as Record<string, any>;
  check("credential value allow-list: key blank+suffix, oauth drops access/refresh, unknown dropped",
    unitKey.key === "" && unitKey.suffix === "ABCD" && !("extra" in unitKey) && unitKey.metadata?.token === "" && unitKey.metadata?.keep === 1 &&
      !("access" in unitOauth) && !("refresh" in unitOauth) && !("unknown" in unitOauth) && unitOauth.expires === 123,
    JSON.stringify({ key: unitKey.key, suffix: unitKey.suffix, oauthKeys: Object.keys(unitOauth) }));

  // Config GET through proxy: secrets blanked, non-secret values/shape kept.
  const cfgProxy = await proxy("GET", "/api/config");
  const cfgText = cfgProxy.text;
  check("GET /api/config through proxy redacts secret-like fields and headers/environment",
    cfgProxy.status === 200 && !containsSecret(cfgText) &&
      cfgProxy.json?.[0]?.info?.providers?.probe?.name === "Probe Provider" &&
      cfgProxy.json?.[0]?.info?.providers?.probe?.models?.m?.modelID === "probe/model-long-id-not-a-key" &&
      cfgProxy.json?.[0]?.info?.providers?.probe?.headers?.Authorization === "" &&
      cfgProxy.json?.[0]?.info?.providers?.probe?.body?.apiKey === "" &&
      cfgProxy.json?.[0]?.info?.mcp?.servers?.localp?.environment?.TOKEN === "" &&
      cfgProxy.json?.[0]?.info?.mcp?.servers?.remotep?.headers?.Authorization === "" &&
      cfgProxy.json?.[0]?.info?.agents?.helper?.request?.headers?.["x-agent-secret"] === "",
    `status=${cfgProxy.status} secret=${containsSecret(cfgText)}`);
  const cfgDirect = await directEngine("GET", "/api/config");
  check("direct engine config still has real secrets (proxy redaction only)", cfgDirect.status === 200 && containsSecret(cfgDirect.text), `status=${cfgDirect.status}`);

  // Provider response redactor covers headers/body even if the engine returns them.
  const providerSample = redactJsonForKind("provider", { data: [{ id: "p", name: "P", headers: { Authorization: CFG_HEADER }, body: { apiKey: CFG_BODY_KEY, model: "m" } }] }) as any;
  check("provider response redactor blanks headers and secret body fields", providerSample.data[0].headers.Authorization === "" && providerSample.data[0].body.apiKey === "" && providerSample.data[0].body.model === "m", "");

  // Create credential through proxy: response redacted, engine stores real key.
  const created = await proxy("POST", "/api/credential", {
    integrationID: "openai",
    label: "probe key",
    value: { type: "key", key: KEY_SECRET, metadata: { note: "n" }, unknown: "MADEUP_UNKNOWN_CREATE" },
  });
  const createdEntry = created.json?.data;
  check("POST /api/credential response is redacted", created.status === 200 && createdEntry?.value?.key === "" && createdEntry?.value?.suffix === "ABCD" && !created.text.includes(KEY_SECRET) && !created.text.includes("MADEUP_UNKNOWN_CREATE"), `status=${created.status}`);
  const credID = String(createdEntry?.id ?? "");
  const directList = await directEngine("GET", "/api/credential");
  check("engine stores the real created key", !!credID && directList.text.includes(KEY_SECRET), `id=${credID}`);

  const listed = await proxy("GET", "/api/credential");
  check("GET /api/credential through proxy is redacted", listed.status === 200 && listed.json?.data?.[0]?.value?.key === "" && listed.json?.data?.[0]?.value?.suffix === "ABCD" && !listed.text.includes(KEY_SECRET), `status=${listed.status}`);

  // Path tricks through the proxy all stay redacted.
  let tricksOk = true;
  const trickDetails: string[] = [];
  for (const p of ["/api/credential/", "/api//credential", "/api/%63redential", "/api/credential//", "/api/credential?x=1"]) {
    const r = await proxy("GET", p);
    const ok = r.status === 200 && !r.text.includes(KEY_SECRET) && r.json?.data?.[0]?.value?.key === "";
    if (!ok) tricksOk = false;
    trickDetails.push(`${p}:${r.status}:${r.text.includes(KEY_SECRET) ? "LEAK" : "ok"}`);
  }
  check("path tricks through the proxy never leak", tricksOk, trickDetails.join(" "));

  // Rename with a redacted value echoed back must not overwrite the real key.
  const redactedValue = listed.json.data[0].value;
  const patched = await proxy("PATCH", `/api/credential/${encodeURIComponent(credID)}`, { label: "renamed key", value: redactedValue });
  const afterPatchDirect = await directEngine("GET", "/api/credential");
  const afterPatchProxy = await proxy("GET", "/api/credential");
  check("PATCH rename with redacted value keeps the real key",
    patched.status === 204 && afterPatchDirect.text.includes(KEY_SECRET) &&
      afterPatchDirect.json?.data?.[0]?.label === "renamed key" &&
      afterPatchProxy.json?.data?.[0]?.label === "renamed key" &&
      afterPatchProxy.json?.data?.[0]?.value?.key === "" && afterPatchProxy.json?.data?.[0]?.value?.suffix === "ABCD" && !afterPatchProxy.text.includes(KEY_SECRET),
    `patch=${patched.status} directKey=${afterPatchDirect.text.includes(KEY_SECRET)} label=${afterPatchDirect.json?.data?.[0]?.label}`);

  // OAuth credential redaction through real engine.
  const oauth = await proxy("POST", "/api/credential", {
    integrationID: "openai",
    label: "probe oauth",
    activate: false,
    value: { type: "oauth", methodID: "oauth-method", access: OAUTH_ACCESS, refresh: OAUTH_REFRESH, expires: 1893456000000, metadata: { ok: true } },
  });
  const oauthEntry = oauth.json?.data;
  check("OAuth credential drops access/refresh, keeps shape fields",
    oauth.status === 200 && oauthEntry?.value?.type === "oauth" && oauthEntry?.value?.methodID === "oauth-method" &&
      oauthEntry?.value?.expires === 1893456000000 && !("access" in (oauthEntry?.value ?? {})) && !("refresh" in (oauthEntry?.value ?? {})) &&
      oauthEntry?.value?.metadata?.ok === true && !oauth.text.includes(OAUTH_ACCESS) && !oauth.text.includes(OAUTH_REFRESH),
    `status=${oauth.status} keys=${Object.keys(oauthEntry?.value ?? {}).join(",")}`);

  // Activate + delete keep working.
  const activated = await proxy("POST", `/api/credential/${encodeURIComponent(credID)}/activate`);
  const deleted = await proxy("DELETE", `/api/credential/${encodeURIComponent(credID)}`);
  const finalDirect = await directEngine("GET", "/api/credential");
  check("activate and remove still work", activated.status === 204 && deleted.status === 204 && !finalDirect.json?.data?.some((e: any) => e.id === credID), `activate=${activated.status} delete=${deleted.status}`);

  // Config write after redacted read keeps the real secrets in the config file.
  const shellPatch = await proxy("PATCH", "/api/experimental/config", { shell: "/bin/sh" });
  const onDisk = JSON.parse(readFileSync(configFile, "utf8"));
  const cfgAfter = await proxy("GET", "/api/config");
  check("config PATCH after redacted read does not write redacted text back",
    shellPatch.status === 204 && onDisk?.providers?.probe?.headers?.Authorization === CFG_HEADER &&
      onDisk?.providers?.probe?.body?.apiKey === CFG_BODY_KEY && onDisk?.mcp?.servers?.localp?.environment?.TOKEN === CFG_MCP_ENV &&
      onDisk?.shell === "/bin/sh" && !containsSecret(cfgAfter.text),
    `patch=${shellPatch.status} shell=${String(onDisk?.shell)}`);
} catch (err) {
  check("credential-redaction exception", false, err instanceof Error ? err.message : String(err));
} finally {
  if (proxyProc) {
    try { proxyProc.kill("SIGTERM"); } catch { /* gone */ }
    await Promise.race([proxyProc.exited.catch(() => undefined), sleep(1500)]);
    try { proxyProc.kill("SIGKILL"); } catch { /* gone */ }
  }
  try { engineProc.kill("SIGTERM"); } catch { /* gone */ }
  await Promise.race([engineProc.exited.catch(() => undefined), sleep(2000)]);
  try { engineProc.kill("SIGKILL"); } catch { /* gone */ }
  rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(`RESULT: ${passed} pass · ${failed} fail`);
process.exit(failed > 0 ? 1 : 0);
