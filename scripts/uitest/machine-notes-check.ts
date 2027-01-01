#!/usr/bin/env bun
/**
 * Focused machine-notes check: two isolated loopback proxies (own HOME/XDG
 * dirs, no real engine traffic). Covers fixed guidance, encrypted-only notes,
 * origin recording, conflicts, secrets, restore, offline copy, hint, and the
 * unpaired hint hook.
 *
 *   bun run scripts/uitest/machine-notes-check.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { MACHINE_ENGINE_PLUGIN_SOURCE } from "../../server/machineEnginePlugin";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = mkdtempSync(join(tmpdir(), "webui-machine-notes-check-"));
let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) { passed++; console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`); }
  else { failed++; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function pollUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 12_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(100);
  }
  return false;
}
function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = s.port; s.stop(true);
  if (typeof port !== "number") throw new Error("no free port");
  return port;
}
async function j(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, body };
}
const json = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method, headers: { "content-type": "application/json", accept: "application/json", ...headers }, body: JSON.stringify(body),
});
interface Proxy { name: string; port: number; base: string; dir: string; stateFile: string; proc: Bun.Subprocess<"ignore", "ignore", "ignore">; }
const proxies = new Map<string, Proxy>();
const dirs = new Map<string, { dir: string; stateFile: string; port: number }>();

function stopProc(p: Proxy): void {
  try { p.proc.kill("SIGTERM"); } catch { /* gone */ }
}
async function startProxy(name: string, port: number, encrypted: boolean): Promise<Proxy> {
  const dir = join(SCRATCH, name);
  const home = join(dir, "home");
  for (const d of [home, join(dir, "state"), join(dir, "config"), join(dir, "ext")]) mkdirSync(d, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("WEBUI_") && !k.startsWith("XDG_") && k !== "HOME") env[k] = v;
  }
  Object.assign(env, {
    HOME: home, XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"),
    WEBUI_SANDBOX: "1", WEBUI_NO_SETUP: "1", WEBUI_HOST: "127.0.0.1", WEBUI_PROXY_PORT: String(port),
    WEBUI_ENGINE_URL: "http://127.0.0.1:1", WEBUI_ENGINE_PASSWORD: "", WEBUI_EXTENSION_DIR: join(dir, "ext"),
    WEBUI_TELEMETRY: "false",
  });
  if (encrypted) env.WEBUI_MACHINES_TEST_LOOPBACK_ENCRYPTED = "1";
  const proc = Bun.spawn(["bun", "run", "server/index.ts"], { cwd: ROOT, stdio: ["ignore", "ignore", "ignore"], env });
  const stateFile = join(dir, "state", "opencode-webui", `machines.sandbox-${port}.json`);
  const handle: Proxy = { name, port, base: `http://127.0.0.1:${port}`, dir, stateFile, proc };
  proxies.set(name, handle);
  dirs.set(name, { dir, stateFile, port });
  const ready = await pollUntil(async () => {
    try { const r = await fetch(`${handle.base}/api/webui/config`, { signal: AbortSignal.timeout(1000) }); await r.text(); return r.ok; } catch { return false; }
  }, 30_000);
  if (!ready) throw new Error(`proxy ${name} not ready`);
  return handle;
}
async function stopProxy(name: string): Promise<void> {
  const p = proxies.get(name);
  if (!p) return;
  proxies.delete(name);
  stopProc(p);
  await Promise.race([p.proc.exited.catch(() => undefined), sleep(1500)]);
}
async function restartProxy(name: string, encrypted: boolean): Promise<Proxy> {
  await stopProxy(name);
  const info = dirs.get(name)!;
  return startProxy(name, info.port, encrypted);
}
async function machines(p: Proxy): Promise<{ self: any; machines: any[] }> {
  return (await j(`${p.base}/api/webui/machines`)).body;
}
async function pair(a: Proxy, b: Proxy, encrypted: boolean): Promise<{ idA: string; idB: string; nameA: string; nameB: string }> {
  await j(`${a.base}/api/webui/machines/self`, json("PATCH", { name: "alpha" }));
  await j(`${b.base}/api/webui/machines/self`, json("PATCH", { name: "beta" }));
  const inv = await j(`${a.base}/api/webui/machines/invite`, { method: "POST" });
  if (inv.status !== 200) throw new Error(`invite ${inv.status}`);
  const joined = await j(`${b.base}/api/webui/machines/join`, json("POST", { invite: inv.body.invite }));
  if (joined.status !== 200) throw new Error(`join ${joined.status} ${JSON.stringify(joined.body)}`);
  const ok = await pollUntil(async () => {
    const ma = await machines(a); const mb = await machines(b);
    const pa = ma.machines.find((m) => m.id === mb.self.id);
    const pb = mb.machines.find((m) => m.id === ma.self.id);
    return pa?.online === true && pb?.online === true && pa.encrypted === encrypted && pb.encrypted === encrypted;
  });
  if (!ok) throw new Error("pair link not ready");
  const ma = await machines(a); const mb = await machines(b);
  return { idA: ma.self.id, idB: mb.self.id, nameA: ma.self.name, nameB: mb.self.name };
}

const A = await startProxy("a", freePort(), true);
const B = await startProxy("b", freePort(), true);
let pluginCleanup: any = null;
const savedBridgeEnv = process.env.WEBUI_MOVE_AGENT_BRIDGE;
function bridgeAuth(p: Proxy): { authorization: string } {
  const info = JSON.parse(readFileSync(join(p.dir, "state/opencode-webui", `move-agent.sandbox-${p.port}.json`), "utf8"));
  return { authorization: `Bearer ${info.token}` };
}
try {
  await j(`${A.base}/api/webui/machines/self`, json("PATCH", { name: "alpha" }));
  await j(`${B.base}/api/webui/machines/self`, json("PATCH", { name: "beta" }));
  const idA = (await machines(A)).self.id;
  let authA = bridgeAuth(A);
  let authB = bridgeAuth(B);
  const start = await j(`${A.base}/api/webui/machines/notes/${idA}`);
  check("starting note: facts + five empty headings", start.status === 200 && start.body.exists === false && Object.keys(start.body.sections).length === 5 && start.body.facts?.tools?.length >= 0, `tools=${start.body.facts?.tools?.join(",")}`);
  check("fixed guidance path only", start.body.guidance.length === 1 && start.body.guidance[0].path === "/etc/t3os/AGENTS.md", JSON.stringify(start.body.guidance.map((g: any) => g.path)));

  const longGood = "fast builds " + "x".repeat(150);
  const sections = { "What it is": "Alpha box", "Available here": "bun, git", "Good for": longGood, "Do not": "no heavy browsers", "Notes": "first" };
  let r = await j(`${A.base}/api/webui/machines/notes/${idA}`, json("PUT", { sections, baseVersion: 0, guidanceFiles: ["/etc/passwd"] }));
  check("write self note; free guidanceFiles ignored", r.status === 200 && r.body.note.version === 1 && r.body.view.guidance.every((g: any) => g.path === "/etc/t3os/AGENTS.md"), String(r.status));
  const notesFile = join(A.dir, "state/opencode-webui", `machines.sandbox-${A.port}.notes.json`);
  check("notes file mode 0600 and no free guidance field", (statSync(notesFile).mode & 0o777) === 0o600 && !readFileSync(notesFile, "utf8").includes("guidanceFiles") && !readFileSync(notesFile, "utf8").includes("/etc/passwd"));
  r = await j(`${A.base}/api/webui/machines/notes/${idA}`, json("PUT", { section: "guidance files", text: "/etc/passwd", baseVersion: 1 }));
  check("free guidance section refused", r.status === 400);

  await j(`${B.base}/api/webui/machines/notes/${(await machines(B)).self.id}`, json("PUT", { sections: { "What it is": "Beta box", "Available here": "node", "Good for": "renders", "Do not": "no prod edits", "Notes": "" }, baseVersion: 0 }));

  const unpairedHint = await j(`${A.base}/api/webui/move/agent/notes/hint`, { headers: authA });
  const uhLines = String(unpairedHint.body.output ?? "").split("\n").filter(Boolean);
  check("unpaired hint: <=2 lines, Do not only", uhLines.length <= 2 && uhLines.some((l) => l.includes("Do not (this machine): no heavy browsers")) && uhLines.every((l) => !l.includes("Other connected")), String(uhLines.length));

  // Plugin context hook injects the hint even without a paired machine.
  const pluginPath = join(SCRATCH, "plugin.cjs");
  writeFileSync(pluginPath, MACHINE_ENGINE_PLUGIN_SOURCE);
  process.env.WEBUI_MOVE_AGENT_BRIDGE = join(A.dir, "state/opencode-webui", `move-agent.sandbox-${A.port}.json`);
  const req = createRequire(import.meta.url);
  delete req.cache[req.resolve(pluginPath)];
  const plugin = req(pluginPath);
  let contextHook: ((m: any) => void) | null = null;
  pluginCleanup = await plugin.setup({
    tool: { transform: async () => ({ dispose: async () => {} }) },
    session: { hook: async (name: string, fn: any) => { if (name === "context") contextHook = fn; return { dispose: async () => {} }; } },
  });
  const sys = { system: [] as any[] };
  (contextHook as ((m: any) => void) | null)?.(sys);
  check("plugin hint hook works unpaired", typeof contextHook === "function" && sys.system.length === 1 && String(sys.system[0].text).includes("Do not (this machine): no heavy browsers"));
  if (pluginCleanup) await pluginCleanup();
  pluginCleanup = null;
  delete process.env.WEBUI_MOVE_AGENT_BRIDGE;

  await pair(A, B, true);
  authA = bridgeAuth(A);
  authB = bridgeAuth(B);
  const hintB = await j(`${B.base}/api/webui/move/agent/notes/hint`, { headers: authB });
  const hintLines = String(hintB.body.output ?? "").split("\n");
  const otherLine = hintLines.find((l) => l.includes("Other connected machines —")) ?? "";
  check("paired hint <=5 lines, remote Good for noted there and capped", hintLines.length <= 5 && otherLine.includes("alpha") && otherLine.includes("noted there:") && otherLine.includes("…") && !otherLine.includes("x".repeat(120)) && hintLines.some((l) => l.includes("Do not (this machine): no prod edits")), `${hintLines.length} lines`);

  let bView = await j(`${B.base}/api/webui/machines/notes/${idA}`);
  check("B reads A over encrypted link", bView.status === 200 && bView.body.encrypted === true && bView.body.version === 1 && bView.body.sections["Good for"] === longGood && bView.body.facts?.os, String(bView.status));

  r = await j(`${B.base}/api/webui/machines/notes/${idA}`, json("PUT", { section: "Good for", text: "fast builds from beta", baseVersion: 1 }));
  let aView = await j(`${A.base}/api/webui/machines/notes/${idA}`);
  check("remote browser edit recorded as 'you on beta'", r.status === 200 && r.body.note.version === 2 && aView.body.version === 2 && aView.body.sections["Good for"] === "fast builds from beta" && aView.body.updatedBy === "you on beta", String(aView.body.updatedBy));

  r = await j(`${B.base}/api/webui/machines/notes/${idA}`, json("PUT", { section: "Notes", text: "stale", baseVersion: 1 }));
  check("conflict 409 with current Markdown", r.status === 409 && r.body.conflict === true && String(r.body.currentMarkdown).includes("fast builds from beta") && r.body.current?.version === 2);
  r = await j(`${A.base}/api/webui/machines/notes/${idA}`, json("PUT", { section: "Notes", text: "api_key = superSecret123456", baseVersion: 2 }));
  check("secret refused 400", r.status === 400 && /looks like a key, token or password/.test(String(r.body.error)));

  r = await j(`${B.base}/api/webui/move/agent/notes`, { method: "POST", headers: { "content-type": "application/json", ...authB }, body: JSON.stringify({ action: "write", machine: idA, section: "Notes", text: "agent learned", baseVersion: 2, sessionID: "ses_check1234" }) });
  aView = await j(`${A.base}/api/webui/machines/notes/${idA}`);
  check("remote agent edit recorded as 'session on beta'", r.status === 200 && r.body.note.version === 3 && aView.body.updatedBy === "ses_check1234 on beta" && aView.body.sections.Notes === "agent learned", String(aView.body.updatedBy));
  r = await j(`${B.base}/api/webui/move/agent/notes`, { method: "POST", headers: { "content-type": "application/json", ...authB }, body: JSON.stringify({ action: "write", machine: idA, section: "Notes", text: "merge", baseVersion: 2, sessionID: "ses_check1234" }) });
  check("agent conflict carries current text", r.status === 409 && String(r.body.error).includes("Current note text") && String(r.body.error).includes("agent learned"));

  // Peer route forged by a link claiming plain "you".
  r = await j(`${B.base}/api/webui/m/${idA}/api/webui/move/notes/owner`, json("POST", { op: "update", section: "Notes", text: "forged via link", baseVersion: 3, by: "you" }));
  aView = await j(`${A.base}/api/webui/machines/notes/${idA}`);
  check("page 'you' cannot be faked over a link", r.status === 200 && aView.body.version === 4 && aView.body.updatedBy === "you on beta", `${r.status} ${aView.body.updatedBy}`);

  r = await j(`${A.base}/api/webui/machines/notes/${idA}/restore`, json("POST", { version: 1, baseVersion: 4 }));
  check("restore keeps history", r.status === 200 && r.body.note.version === 5 && r.body.view.restoredFrom === 1 && r.body.view.history.length >= 1);

  await stopProxy("a");
  const offline = await pollUntil(async () => (await machines(B)).machines.find((m) => m.id === idA)?.online === false);
  bView = await j(`${B.base}/api/webui/machines/notes/${idA}`);
  check("offline copy marked with age", offline && bView.status === 200 && bView.body.stale === true && typeof bView.body.ageMs === "number" && bView.body.version === 5 && bView.body.encrypted === true, `ageMs=${bView.body.ageMs}`);
  r = await j(`${B.base}/api/webui/machines/notes/${idA}`, json("PUT", { section: "Notes", text: "offline", baseVersion: 5 }));
  check("offline edit refused", r.status === 503 && r.body.offline === true);

  // Restart pair unencrypted: notes/facts/guidance must not travel or show.
  await stopProxy("b");
  await restartProxy("a", false);
  await restartProxy("b", false);
  const onlinePlain = await pollUntil(async () => {
    const ma = await machines(A); const mb = await machines(B);
    return ma.machines.find((m) => m.id === mb.self.id)?.online === true && mb.machines.find((m) => m.id === ma.self.id)?.online === true;
  });
  authA = bridgeAuth(A);
  authB = bridgeAuth(B);
  const plainView = await j(`${B.base}/api/webui/machines/notes/${idA}`);
  check("unencrypted link: connect encrypted to see notes", onlinePlain && plainView.status === 200 && plainView.body.encrypted === false && plainView.body.unavailable === "connect encrypted to see notes" && plainView.body.facts === null && plainView.body.sections["Good for"] === "", JSON.stringify({ enc: plainView.body.encrypted, msg: plainView.body.unavailable }));
  r = await j(`${B.base}/api/webui/machines/notes/${idA}`, json("PUT", { section: "Notes", text: "plain edit", baseVersion: 5 }));
  check("unencrypted edit refused", r.status === 403 && r.body.error === "connect encrypted to see notes");
  const agentPlain = await j(`${B.base}/api/webui/move/agent/notes?machine=${encodeURIComponent(idA)}`, { headers: authB });
  check("unencrypted agent read says connect encrypted", agentPlain.status === 200 && String(agentPlain.body.output).includes("connect encrypted to see notes") && !String(agentPlain.body.output).includes("Alpha box"));
  const listPlain = await j(`${B.base}/api/webui/move/agent/machines`, { headers: authB });
  check("unencrypted machines_list hides note summary", listPlain.status === 200 && !String(listPlain.body.output).includes("fast builds") && String(listPlain.body.output).includes("connect encrypted to see notes"));
  const hintPlain = await j(`${B.base}/api/webui/move/agent/notes/hint`, { headers: authB });
  check("unencrypted hint says connect encrypted", String(hintPlain.body.output).includes("connect encrypted to see notes") && !String(hintPlain.body.output).includes("fast builds"));
  const peerPlain = await j(`${B.base}/api/webui/m/${idA}/api/webui/move/notes/owner`);
  check("unencrypted peer owner route refused", peerPlain.status === 403 && peerPlain.body.error === "connect encrypted to see notes");
} finally {
  if (pluginCleanup) { try { await Promise.resolve(pluginCleanup()); } catch { /* ignore */ } }
  if (savedBridgeEnv === undefined) delete process.env.WEBUI_MOVE_AGENT_BRIDGE;
  else process.env.WEBUI_MOVE_AGENT_BRIDGE = savedBridgeEnv;
  await stopProxy("a");
  await stopProxy("b");
  for (const p of proxies.values()) stopProc(p);
  rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(`RESULT: ${passed} pass · ${failed} fail`);
process.exit(failed > 0 ? 1 : 0);
