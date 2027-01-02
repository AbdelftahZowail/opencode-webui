#!/usr/bin/env bun
/**
 * First-run setup contract check — the global command, the OpenCode lifecycle
 * plugin, the launch handoff, and the `update`/`uninstall` CLI. No real install:
 * every write is redirected to a throwaway HOME/XDG tree, and only the hidden
 * `internal:setup` handoff is exercised (never `update`, which would hit the
 * network).
 *
 *   bun run check:setup
 *
 * Exit 0 = all checks pass; 1 = at least one FAIL.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ensureSetup,
  readLaunchConfig,
  reconcileShippedEnginePlugins,
  renderWrapper,
  resolveLaunchCommand,
  runSetupCli,
  setupStatus,
  spawnDetached,
  stabilizeEntryUrl,
  uninstallSetup,
} from "../../server/setup";
import {
  LIFECYCLE_PLUGIN_PACKAGE_JSON,
  LIFECYCLE_PLUGIN_SOURCE,
} from "../../server/lifecyclePlugin";
import {
  MACHINE_ENGINE_PLUGIN_ID,
  MACHINE_ENGINE_PLUGIN_PACKAGE_JSON,
  MACHINE_ENGINE_PLUGIN_SOURCE,
} from "../../server/machineEnginePlugin";
import {
  PREVIEW_ENGINE_PLUGIN_ID,
  PREVIEW_ENGINE_PLUGIN_PACKAGE_JSON,
  PREVIEW_ENGINE_PLUGIN_SOURCE,
} from "../../server/previewEnginePlugin";
import {
  SHELF_ENGINE_PLUGIN_ID,
  SHELF_ENGINE_PLUGIN_SOURCE,
} from "../../server/shelfEnginePlugin";
import { xdgPath } from "../../server/xdg";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REAL_HOME = resolve(homedir());

function assertIsolatedSetupEnv(env: Record<string, string | undefined>, what: string): void {
  const config = xdgPath(env.XDG_CONFIG_HOME, join(REAL_HOME, ".config"));
  const state = xdgPath(env.XDG_STATE_HOME, join(REAL_HOME, ".local", "state"));
  const bin = xdgPath(env.WEBUI_BIN_DIR, join(REAL_HOME, ".local", "bin"));
  const underReal = (p: string): boolean => {
    const r = resolve(p);
    return r === REAL_HOME || r.startsWith(REAL_HOME + sep);
  };
  if (!isAbsolute(config) || !isAbsolute(state) || !isAbsolute(bin) || underReal(config) || underReal(state) || underReal(bin)) {
    throw new Error(
      `refusing ${what}: resolved setup dirs are inside the real home (${REAL_HOME}): config=${config} state=${state} bin=${bin}`,
    );
  }
}

function assertIsolatedCurrentEnv(what: string): void {
  assertIsolatedSetupEnv(process.env as Record<string, string | undefined>, what);
}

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

type EnvOverrides = Record<string, string | undefined>;
async function withEnv(overrides: EnvOverrides, fn: () => void | Promise<void>): Promise<void> {
  const keys = Object.keys(overrides);
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) {
      const value = overrides[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fn();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// resolveLaunchCommand — compiled binary vs bun/bunx
// ---------------------------------------------------------------------------
{
  const compiled = resolveLaunchCommand("file:///$bunfs/root/opencode-webui-linux-x64");
  check("compiled: launches process.execPath only", compiled.cmd.length === 1 && compiled.cmd[0] === process.execPath, compiled.cmd.join(" "));
  const plain = resolveLaunchCommand("file:///opt/app/server/index.ts");
  check("bun: execPath + absolute script", plain.cmd[0] === process.execPath && plain.cmd[1] === "/opt/app/server/index.ts", plain.cmd.join(" "));
  const spacey = resolveLaunchCommand("file:///opt/my%20app/server/index.ts");
  check("url with spaces is decoded", spacey.cmd[1] === "/opt/my app/server/index.ts", spacey.cmd[1] ?? "(none)");
}

// ---------------------------------------------------------------------------
// spawnDetached — CLI restart/update children must survive terminal hangup
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-detach-check-"));
  const pidFile = join(tmp, "child.pid");
  let childPid: number | null = null;
  try {
    const started = spawnDetached({
      cmd: ["/bin/sh", "-c", `echo $$ > '${pidFile}'; exec sleep 10`],
      display: "sleep 10",
    });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !existsSync(pidFile)) Bun.sleepSync(20);
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
    if (Number.isInteger(pid) && pid > 0) childPid = pid;
    const sidOf = (p: number) => {
      const out = Bun.spawnSync(["ps", "-o", "sid=", "-p", String(p)]).stdout.toString().trim();
      const n = Number(out);
      return Number.isFinite(n) ? n : 0;
    };
    const childSid = pid > 0 ? sidOf(pid) : 0;
    const parentSid = sidOf(process.pid);
    check(
      "spawnDetached starts a new session (setsid) so a closed terminal cannot kill restart/update",
      started && pid > 0 && childSid > 0 && parentSid > 0 && childSid === pid && childSid !== parentSid,
      `pid=${pid} childSession=${childSid} parentSession=${parentSid}`,
    );
  } finally {
    if (childPid) {
      try { process.kill(childPid, "SIGTERM"); } catch { /* already gone */ }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// bunx installs are mirrored to a stable entry
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-bunx-mirror-"));
  const state = join(tmp, "state");
  const install = join(tmp, "bunx-1000-opencode-webui@9.9.9");
  const entry = join(install, "node_modules", "opencode-webui", "server", "index.ts");
  const dep = join(install, "node_modules", "@opencode", "client", "index.js");
  const bin = join(install, "node_modules", ".bin", "opencode-webui");
  mkdirSync(dirname(entry), { recursive: true });
  mkdirSync(dirname(dep), { recursive: true });
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(entry, "// entry\n");
  writeFileSync(dep, "// dep\n");
  symlinkSync(join("..", "opencode-webui", "server", "index.ts"), bin);

  const mirrored = join(state, "opencode-webui", "entry", "9.9.9", "node_modules");
  await withEnv({ XDG_STATE_HOME: state, HOME: tmp }, () => {
    const outside = join(tmp, "app", "server", "index.ts");
    const untouched = stabilizeEntryUrl(pathToFileURL(outside).href, "9.9.9", tmp);
    check("stable entry: a non-bunx path is left alone", untouched.url === pathToFileURL(outside).href && !untouched.detail);

    const stable = stabilizeEntryUrl(pathToFileURL(entry).href, "9.9.9", tmp);
    const expected = join(mirrored, "opencode-webui", "server", "index.ts");
    check("stable entry: bunx install mirrored under the state dir", stable.url === pathToFileURL(expected).href, stable.url);
    check("stable entry: mirrored file carries the entry", existsSync(expected) && readFileSync(expected, "utf8") === "// entry\n");
    check("stable entry: dependencies are mirrored too", existsSync(join(mirrored, "@opencode", "client", "index.js")));
    check("stable entry: symlinks stay symlinks", readlinkSync(join(mirrored, ".bin", "opencode-webui")) === join("..", "opencode-webui", "server", "index.ts"));
    check("stable entry: launch command uses the mirror", resolveLaunchCommand(stable.url).cmd[1] === expected);

    // The whole point: the temp install can vanish and launches still work.
    rmSync(install, { recursive: true, force: true });
    const again = stabilizeEntryUrl(pathToFileURL(entry).href, "9.9.9", tmp);
    check("stable entry: survives the temp install being wiped", again.url === pathToFileURL(expected).href && existsSync(expected));
  });
  rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// wrapper rendering
// ---------------------------------------------------------------------------
{
  const w = renderWrapper(["/usr/bin/bun", "/a b/index.ts"], false);
  check("posix wrapper: shebang", w.startsWith("#!/bin/sh\n"));
  check("posix wrapper: managed marker", w.includes("managed by opencode-webui"));
  check("posix wrapper: exec with quoted args", w.includes("exec '/usr/bin/bun' '/a b/index.ts' \"$@\""));
  check("posix wrapper: ends with newline", w.endsWith("\n"));

  const win = renderWrapper(["C:\\bun.exe", "C:\\a b\\index.ts"], true);
  check("windows wrapper: CRLF", win.includes("\r\n"));
  check("windows wrapper: forwards %*", win.includes("%*"));
  check("windows wrapper: quoted program", win.includes('"C:\\bun.exe" "C:\\a b\\index.ts"'));
}

// ---------------------------------------------------------------------------
// lifecycle plugin source
// ---------------------------------------------------------------------------
{
  let parses = true;
  try {
    // Parse only — never run (it requires engine-provided globals).
    new Function("module", "exports", "require", "__dirname", LIFECYCLE_PLUGIN_SOURCE);
  } catch {
    parses = false;
  }
  check("plugin: source parses as a CJS module", parses);
  check("plugin: exports { id, setup }", LIFECYCLE_PLUGIN_SOURCE.includes("id: SERVICE") && LIFECYCLE_PLUGIN_SOURCE.includes("async setup()"));
  check("plugin: detaches the child", LIFECYCLE_PLUGIN_SOURCE.includes("detached: true") && LIFECYCLE_PLUGIN_SOURCE.includes("child.unref()"));
  check("plugin: reads the launch handoff", LIFECYCLE_PLUGIN_SOURCE.includes("launch.json"));
  check("plugin: no `${` leaked from the TS template", !LIFECYCLE_PLUGIN_SOURCE.includes("${"));
  check("plugin: package.json is valid JSON", (() => {
    try {
      JSON.parse(LIFECYCLE_PLUGIN_PACKAGE_JSON);
      return true;
    } catch {
      return false;
    }
  })());
}

// ---------------------------------------------------------------------------
// preview plugin source — the hint-only payload that teaches the ~~~ convention
// ---------------------------------------------------------------------------
{
  let parses = true;
  try {
    new Function("module", "exports", "require", "__dirname", PREVIEW_ENGINE_PLUGIN_SOURCE);
  } catch {
    parses = false;
  }
  check("preview: source parses as a CJS module", parses);
  check("preview: no `${` leaked from the TS template", !PREVIEW_ENGINE_PLUGIN_SOURCE.includes("${"));
  check("preview: package.json is valid JSON", (() => {
    try {
      JSON.parse(PREVIEW_ENGINE_PLUGIN_PACKAGE_JSON);
      return true;
    } catch {
      return false;
    }
  })());

  const mod: { exports: { id?: string; setup?: (ctx: unknown) => Promise<void> } } = { exports: {} };
  if (parses) {
    new Function("module", "exports", "require", "__dirname", PREVIEW_ENGINE_PLUGIN_SOURCE)(
      mod,
      mod.exports,
      () => {
        throw new Error("the preview payload requires nothing");
      },
    );
  }
  check(
    "preview: exports { id, setup }",
    mod.exports.id === PREVIEW_ENGINE_PLUGIN_ID && typeof mod.exports.setup === "function",
    String(mod.exports.id),
  );

  // Run setup against a stub engine ctx: the hint must land as ONE `{ type:
  // "text" }` part (a bare string fails the session drain on the live engine).
  const pushed: { type?: string; text?: string }[] = [];
  let hooks = 0;
  await mod.exports.setup?.({
    session: {
      hook: async (name: string, cb: (m: unknown) => void) => {
        if (name === "context") hooks++;
        cb({ system: pushed });
      },
    },
  });
  check("preview: registers the context hook", hooks === 1, String(hooks));
  check(
    'preview: pushes one { type: "text", text } part that teaches ~~~',
    pushed.length === 1 && pushed[0]?.type === "text" && /~~~html/.test(pushed[0]?.text ?? ""),
    JSON.stringify(pushed[0])?.slice(0, 60),
  );

  // An engine with no session.hook must be a quiet no-op, never a throw.
  let threw = false;
  try {
    await mod.exports.setup?.({});
  } catch {
    threw = true;
  }
  check("preview: an engine with no session.hook is a no-op", !threw);
}

// ---------------------------------------------------------------------------
// machines plugin source — connection tools with the bridge, paired tools once paired
// ---------------------------------------------------------------------------
{
  let parses = true;
  try {
    new Function("module", "exports", "require", "__dirname", MACHINE_ENGINE_PLUGIN_SOURCE);
  } catch {
    parses = false;
  }
  check("machines: source parses as a CJS module", parses);
  check("machines: no `${` leaked from the TS template", !MACHINE_ENGINE_PLUGIN_SOURCE.includes("${"));
  check("machines: package.json is valid JSON", (() => {
    try {
      JSON.parse(MACHINE_ENGINE_PLUGIN_PACKAGE_JSON);
      return true;
    } catch {
      return false;
    }
  })());

  const tmp = mkdtempSync(join(tmpdir(), "webui-machines-plugin-check-"));
  const state = join(tmp, "state");
  const stateFile = join(state, "opencode-webui", "machines.json");
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(
    join(dirname(stateFile), "move-agent.json"),
    JSON.stringify({ url: "http://127.0.0.1:1", token: "test", stateFile: "machines.json" }),
  );
  const load = () => {
    const mod: { exports: { id?: string; setup?: (api: unknown) => Promise<void> } } = { exports: {} };
    if (parses) {
      new Function("module", "exports", "require", "__dirname", MACHINE_ENGINE_PLUGIN_SOURCE)(
        mod,
        mod.exports,
        createRequire(import.meta.url),
        tmp,
      );
    }
    return mod.exports;
  };
  const runSetup = async (mod: { setup?: (api: unknown) => Promise<void> }) => {
    const tools: Array<{ name: string }> = [];
    await mod.setup?.({
      tool: {
        transform: async (fn: (api: { add: (tool: unknown) => void }) => void) =>
          fn({ add: (tool: unknown) => tools.push(tool as { name: string }) }),
      },
    });
    return tools;
  };

  await withEnv({ XDG_STATE_HOME: state, HOME: tmp }, async () => {
    const mod = load();
    check(
      "machines: exports { id, setup }",
      mod.id === MACHINE_ENGINE_PLUGIN_ID && typeof mod.setup === "function",
      String(mod.id),
    );

    writeFileSync(stateFile, JSON.stringify({ self: { id: "mch_AAAAAAAAAAAAAAAAAAAAAAAAAA", name: "self" }, peers: {} }));
    const unpaired = await runSetup(mod);
    const unpairedNames = unpaired.map((t) => t.name).sort().join(",");
    check(
      "machines: exposes the connection and chat-read tools but no paired-only tools when nothing is paired",
      unpairedNames === "chat_read,machine_invite,machine_join,machine_rename,machine_unpair",
      unpairedNames || "(none)",
    );

    writeFileSync(
      stateFile,
      JSON.stringify({
        self: { id: "mch_AAAAAAAAAAAAAAAAAAAAAAAAAA", name: "self" },
        peers: { mch_BBBBBBBBBBBBBBBBBBBBBBBBBB: { id: "mch_BBBBBBBBBBBBBBBBBBBBBBBBBB", name: "peer" } },
      }),
    );
    const paired = await runSetup(load());
    const names = paired.map((t) => t.name).sort().join(",");
    check(
      "machines: registers the four tools once a machine is paired",
      names === "chat_read,machine_get_files,machine_invite,machine_join,machine_notes,machine_rename,machine_unpair,machines_list,session_move",
      names || "(none)",
    );
  });

  // B3: only literal move-agent.json or WEBUI_MOVE_AGENT_BRIDGE; never scan
  // sandbox bridge files left beside it.
  await withEnv({ XDG_STATE_HOME: state, HOME: tmp }, async () => {
    const normalBridge = join(dirname(stateFile), "move-agent.json");
    const sandboxBridge = join(dirname(stateFile), "move-agent.sandbox-9999.json");
    rmSync(normalBridge, { force: true });
    writeFileSync(
      sandboxBridge,
      JSON.stringify({ url: "http://127.0.0.1:1", token: "test", stateFile: "machines.json" }),
    );
    writeFileSync(
      stateFile,
      JSON.stringify({
        self: { id: "mch_AAAAAAAAAAAAAAAAAAAAAAAAAA", name: "self" },
        peers: { mch_BBBBBBBBBBBBBBBBBBBBBBBBBB: { id: "mch_BBBBBBBBBBBBBBBBBBBBBBBBBB", name: "peer" } },
      }),
    );
    const ignored = await runSetup(load());
    const ignoredNames = ignored.map((t) => t.name).sort().join(",");
    check(
      "machines: ignores sandbox bridge files when move-agent.json is absent",
      ignoredNames === "",
      ignoredNames || "(none)",
    );
    await withEnv({ WEBUI_MOVE_AGENT_BRIDGE: sandboxBridge }, async () => {
      const viaEnv = await runSetup(load());
      const envNames = viaEnv.map((t) => t.name).sort().join(",");
      check(
        "machines: WEBUI_MOVE_AGENT_BRIDGE selects the bridge explicitly",
        envNames === "chat_read,machine_get_files,machine_invite,machine_join,machine_notes,machine_rename,machine_unpair,machines_list,session_move",
        envNames || "(none)",
      );
    });
  });
  rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// the plugin actually runs: setup() spawns the launch command detached
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-plugin-run-"));
  const state = join(tmp, "state");
  mkdirSync(join(state, "opencode-webui"), { recursive: true });
  const spawned = join(tmp, "spawned.txt");
  writeFileSync(
    join(state, "opencode-webui", "launch.json"),
    JSON.stringify({ cmd: ["/bin/sh", "-c", `printf spawned > '${spawned}'`], port: 0 }),
  );
  const savedState = process.env.XDG_STATE_HOME;
  const savedHome = process.env.HOME;
  const savedNoPlugin = process.env.WEBUI_NO_PLUGIN;
  process.env.XDG_STATE_HOME = state;
  process.env.HOME = tmp;
  delete process.env.WEBUI_NO_PLUGIN;
  try {
    const requireShim = createRequire(import.meta.url);
    const mod: { exports: { id?: string; setup?: () => Promise<void> } } = { exports: {} };
    new Function("module", "exports", "require", "__dirname", LIFECYCLE_PLUGIN_SOURCE)(
      mod,
      mod.exports,
      requireShim,
      tmp,
    );
    check("plugin: evaluates to { id, setup }", mod.exports.id === "opencode-webui" && typeof mod.exports.setup === "function");
    await mod.exports.setup?.();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !existsSync(spawned)) Bun.sleepSync(50);
    check("plugin: setup spawns the launch command detached", existsSync(spawned), spawned);
  } finally {
    if (savedState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = savedState;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedNoPlugin === undefined) delete process.env.WEBUI_NO_PLUGIN;
    else process.env.WEBUI_NO_PLUGIN = savedNoPlugin;
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// install / idempotency / uninstall — isolated in-process
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-setup-check-"));
  const config = join(tmp, "config");
  const state = join(tmp, "state");
  const bin = join(tmp, "bin");
  const bunx = mkdtempSync(join(tmpdir(), "bunx-uitest-"));
  const bunxEntry = join(bunx, "node_modules", "opencode-webui", "server", "index.ts");
  mkdirSync(config, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(dirname(bunxEntry), { recursive: true });
  writeFileSync(bunxEntry, "// entry\n");
  try {
    await withEnv(
      {
        XDG_CONFIG_HOME: config,
        XDG_STATE_HOME: state,
        HOME: tmp,
        WEBUI_BIN_DIR: bin,
        WEBUI_NO_SETUP: undefined,
        WEBUI_NO_PLUGIN: undefined,
        WEBUI_SANDBOX: undefined,
      },
      async () => {
        const wrapper = join(bin, "opencode-webui");
        const pluginIndex = join(config, "opencode", "plugins", "opencode-webui", "index.js");
        const askExtName = "opencode-webui-ext-ask-user";
        const statusExtName = "opencode-webui-ext-status";
        const askEngineDir = join(config, "opencode", "plugins", askExtName);
        const statusEngineDir = join(config, "opencode", "plugins", statusExtName);
        const askEngineIndex = join(askEngineDir, "index.js");
        const statusEngineIndex = join(statusEngineDir, "index.js");
        const launch = join(state, "opencode-webui", "launch.json");

        assertIsolatedCurrentEnv("ensureSetup");
        const res = ensureSetup({ entryUrl: "file:///opt/app/server/index.ts", port: 4097, version: "9.9.9", force: true, quiet: true });
        check("install: first run installed", res.status === "installed", res.status);
        check("install: wrapper written", existsSync(wrapper), wrapper);
        check("install: wrapper execs the entry", readFileSync(wrapper, "utf8").includes("/opt/app/server/index.ts"));
        check("install: plugin written verbatim", existsSync(pluginIndex) && readFileSync(pluginIndex, "utf8") === LIFECYCLE_PLUGIN_SOURCE);
        const shelfIndex = join(config, "opencode", "plugins", SHELF_ENGINE_PLUGIN_ID, "index.js");
        const previewIndex = join(config, "opencode", "plugins", PREVIEW_ENGINE_PLUGIN_ID, "index.js");
        const machineIndex = join(config, "opencode", "plugins", MACHINE_ENGINE_PLUGIN_ID, "index.js");
        check("install: shelf plugin written verbatim", existsSync(shelfIndex) && readFileSync(shelfIndex, "utf8") === SHELF_ENGINE_PLUGIN_SOURCE);
        check(
          "install: preview plugin written verbatim",
          existsSync(previewIndex) && readFileSync(previewIndex, "utf8") === PREVIEW_ENGINE_PLUGIN_SOURCE,
        );
        check(
          "install: machines plugin written verbatim",
          existsSync(machineIndex) && readFileSync(machineIndex, "utf8") === MACHINE_ENGINE_PLUGIN_SOURCE,
        );
        check(
          "install: every managed plugin carries the marker",
          [pluginIndex, shelfIndex, previewIndex, machineIndex, askEngineIndex, statusEngineIndex].every((p) =>
            existsSync(join(dirname(p), ".opencode-webui.json")),
          ),
        );
        check(
          "install: shipped ask-user/status engine payloads written as real copies",
          [join(ROOT, "webui-extensions", "ask-user", "engine"), askEngineDir].every((p) => existsSync(p)) &&
            readFileSync(askEngineIndex).equals(readFileSync(join(ROOT, "webui-extensions", "ask-user", "engine", "index.js"))) &&
            readFileSync(statusEngineIndex).equals(readFileSync(join(ROOT, "webui-extensions", "status", "engine", "index.js"))) &&
            readFileSync(join(askEngineDir, "package.json")).equals(
              readFileSync(join(ROOT, "webui-extensions", "ask-user", "engine", "package.json")),
            ) &&
            readFileSync(join(statusEngineDir, "package.json")).equals(
              readFileSync(join(ROOT, "webui-extensions", "status", "engine", "package.json")),
            ),
        );
        check("install: launch handoff written", readLaunchConfig()?.version === "9.9.9" && readLaunchConfig()?.port === 4097);
        check("install: status reports present", setupStatus().wrapperPresent && setupStatus().pluginPresent);

        assertIsolatedCurrentEnv("ensureSetup (idempotent)");
        const again = ensureSetup({ entryUrl: "file:///opt/app/server/index.ts", port: 4097, version: "9.9.9", force: true, quiet: true });
        check("idempotent: second run is a no-op", again.status === "present", again.status);

        // A bunx install must never be baked into the wrapper / launch handoff.
        assertIsolatedCurrentEnv("ensureSetup (bunx)");
        ensureSetup({ entryUrl: pathToFileURL(bunxEntry).href, port: 4097, version: "9.9.9", force: true, quiet: true });
        const mirrorEntry = join(state, "opencode-webui", "entry", "9.9.9", "node_modules", "opencode-webui", "server", "index.ts");
        check("bunx: setup launches the stable mirror, not the temp path", readLaunchConfig()?.cmd[1] === mirrorEntry && readFileSync(wrapper, "utf8").includes(mirrorEntry), readLaunchConfig()?.cmd.join(" ") ?? "(none)");

        // The hidden `internal:setup` — the payload `opencode-webui update`
        // respawns the server from — resolves its launch command from its OWN
        // (bunx) entry URL, so it has to stabilize too. Resolving the raw URL
        // left the live server running out of the temp dir while the mirror sat
        // there telling every later boot to use the stable copy.
        {
          const captured: string[] = [];
          const original = console.log;
          console.log = (...args: unknown[]) => {
            const text = args.map(String).join(" ");
            if (text.startsWith("WEBUI_LAUNCH_JSON=")) captured.push(text);
            else original(...args);
          };
          let code = -1;
          try {
            assertIsolatedCurrentEnv("internal:setup");
            code = await runSetupCli("internal:setup", pathToFileURL(bunxEntry).href);
          } finally {
            console.log = original;
          }
          const payload = captured[0]?.slice("WEBUI_LAUNCH_JSON=".length);
          const emitted = payload ? ((JSON.parse(payload) as { cmd: string[] }).cmd[1] ?? "") : "";
          check(
            "internal:setup: emits the stable mirror for update to respawn",
            code === 0 && !emitted.startsWith(bunx) && emitted.startsWith(join(state, "opencode-webui", "entry")) && existsSync(emitted),
            emitted || "(no payload)",
          );
        }

        rmSync(bunx, { recursive: true, force: true });
        check("bunx: mirror survives the temp dir being wiped", existsSync(mirrorEntry));

        assertIsolatedCurrentEnv("uninstallSetup");
        const un = uninstallSetup();
        check(
          "uninstall: removed wrapper + every managed plugin dir",
          un.removed.includes(wrapper) &&
            un.removed.includes(join(config, "opencode", "plugins", "opencode-webui")) &&
            un.removed.includes(join(config, "opencode", "plugins", SHELF_ENGINE_PLUGIN_ID)) &&
            un.removed.includes(join(config, "opencode", "plugins", PREVIEW_ENGINE_PLUGIN_ID)) &&
            un.removed.includes(join(config, "opencode", "plugins", MACHINE_ENGINE_PLUGIN_ID)) &&
            un.removed.includes(askEngineDir) &&
            un.removed.includes(statusEngineDir),
        );
        check(
          "uninstall: files gone",
          !existsSync(wrapper) &&
            !existsSync(pluginIndex) &&
            !existsSync(shelfIndex) &&
            !existsSync(previewIndex) &&
            !existsSync(machineIndex) &&
            !existsSync(askEngineIndex) &&
            !existsSync(statusEngineIndex) &&
            !existsSync(launch),
        );
        check("uninstall: mirror gone", !existsSync(join(state, "opencode-webui", "entry")));
        check("uninstall: decline recorded", setupStatus().declined);

        assertIsolatedCurrentEnv("runSetupCli setup");
        await runSetupCli("setup", "file:///opt/app/server/index.ts");
        check("setup: re-enables after uninstall", existsSync(wrapper) && existsSync(pluginIndex) && existsSync(previewIndex) && existsSync(machineIndex) && !setupStatus().declined);
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(bunx, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// foreign files are never clobbered
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-setup-foreign-"));
  const config = join(tmp, "config");
  const state = join(tmp, "state");
  const bin = join(tmp, "bin");
  mkdirSync(join(config, "opencode", "plugins", "opencode-webui"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(bin, { recursive: true });
  try {
    const foreign = join(bin, "opencode-webui");
    Bun.write(foreign, "#!/bin/sh\necho not ours\n");
    Bun.write(join(config, "opencode", "plugins", "opencode-webui", "index.js"), "// someone else\n");
    await withEnv(
      { XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, HOME: tmp, WEBUI_BIN_DIR: bin },
      () => {
        assertIsolatedCurrentEnv("ensureSetup (foreign)");
        ensureSetup({ entryUrl: "file:///opt/app/server/index.ts", port: 4097, version: "9.9.9", force: true, quiet: true });
        check("foreign: wrapper untouched", readFileSync(foreign, "utf8").includes("not ours"));
        check("foreign: plugin untouched", readFileSync(join(config, "opencode", "plugins", "opencode-webui", "index.js"), "utf8").includes("someone else"));
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// shipped extension engine plugins — refill, on/off, shadow, explicit config
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-setup-shipped-"));
  const config = join(tmp, "config");
  const state = join(tmp, "state");
  const bin = join(tmp, "bin");
  const plugins = join(config, "opencode", "plugins");
  const askDir = join(plugins, "opencode-webui-ext-ask-user");
  const statusDir = join(plugins, "opencode-webui-ext-status");
  mkdirSync(join(plugins, SHELF_ENGINE_PLUGIN_ID), { recursive: true });
  mkdirSync(join(plugins, PREVIEW_ENGINE_PLUGIN_ID), { recursive: true });
  writeFileSync(
    join(plugins, PREVIEW_ENGINE_PLUGIN_ID, ".opencode-webui.json"),
    JSON.stringify({ managed: true, managedBy: "opencode-webui", version: "0.0.0" }),
  );
  mkdirSync(join(plugins, "opencode-webui"), { recursive: true });
  writeFileSync(
    join(plugins, "opencode-webui", ".opencode-webui.json"),
    JSON.stringify({ managed: true, version: "3.4.2" }),
  );
  try {
    await withEnv(
      {
        XDG_CONFIG_HOME: config,
        XDG_STATE_HOME: state,
        HOME: tmp,
        WEBUI_BIN_DIR: bin,
        WEBUI_NO_SETUP: undefined,
        WEBUI_NO_PLUGIN: undefined,
        WEBUI_SANDBOX: undefined,
        WEBUI_SETUP: "1",
      },
      () => {
        assertIsolatedCurrentEnv("ensureSetup (shipped refill)");
        ensureSetup({ entryUrl: "file:///opt/app/server/index.ts", port: 4097, version: "9.9.9", force: true, quiet: true });
        check(
          "refill: an empty managed plugin dir is ours and gets the plugin",
          existsSync(join(plugins, SHELF_ENGINE_PLUGIN_ID, "index.js")),
        );
        check(
          "refill: marker-only managed dirs (current and legacy marker) get their plugins",
          existsSync(join(plugins, PREVIEW_ENGINE_PLUGIN_ID, "index.js")) &&
            existsSync(join(plugins, "opencode-webui", "index.js")),
        );
        check(
          "shipped: setup installs the engine payloads of enabled shipped extensions",
          existsSync(join(askDir, "index.js")) && existsSync(join(statusDir, "index.js")),
        );

        // Settings off writes a pure user shadow with disabled:true.
        const shadowRoot = join(config, "opencode", "webui-extensions");
        const askShadow = join(shadowRoot, "ask-user");
        mkdirSync(askShadow, { recursive: true });
        writeFileSync(
          join(askShadow, "manifest.json"),
          JSON.stringify({ id: "ask-user", name: "Ask user", disabled: true }, null, 2) + "\n",
        );
        assertIsolatedCurrentEnv("reconcile shipped off");
        const off = reconcileShippedEnginePlugins("9.9.9");
        check(
          "shipped: off (Settings/disabled shadow) removes its managed plugin live",
          off?.changed === true && !existsSync(askDir),
        );
        check("shipped: an enabled sibling keeps its plugin", existsSync(join(statusDir, "index.js")));

        rmSync(askShadow, { recursive: true, force: true });
        const on = reconcileShippedEnginePlugins("9.9.9");
        check(
          "shipped: turning it back on restores its managed plugin live",
          on?.changed === true && existsSync(join(askDir, "index.js")),
        );

        // A user folder under another name still shadows by manifest id.
        const statusShadow = join(shadowRoot, "my-status");
        mkdirSync(statusShadow, { recursive: true });
        writeFileSync(
          join(statusShadow, "manifest.json"),
          JSON.stringify({ id: "status", name: "My status" }, null, 2) + "\n",
        );
        writeFileSync(join(statusShadow, "index.tsx"), "export const id = \"status\";\n");
        reconcileShippedEnginePlugins("9.9.9");
        check("shipped: a user folder with the same id removes the shipped plugin", !existsSync(statusDir));
        rmSync(statusShadow, { recursive: true, force: true });
        reconcileShippedEnginePlugins("9.9.9");
        check("shipped: unshadowing restores the shipped plugin", existsSync(join(statusDir, "index.js")));

        // An explicit plugin entry for the shipped engine/ folder wins: no copy.
        const engineSource = join(ROOT, "webui-extensions", "ask-user", "engine");
        const cfgDir = join(config, "opencode");
        writeFileSync(
          join(cfgDir, "opencode.jsonc"),
          `{\n  // user already points the engine at this shipped payload\n  "plugin": [${JSON.stringify(engineSource)},],\n}\n`,
        );
        ensureSetup({ entryUrl: "file:///opt/app/server/index.ts", port: 4097, version: "9.9.9", force: true, quiet: true });
        check(
          "shipped: an engine folder already listed in opencode.jsonc is not loaded twice",
          !existsSync(askDir) && existsSync(join(statusDir, "index.js")),
        );
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// CLI — hidden handoff, status, help (children, isolated env)
// ---------------------------------------------------------------------------
{
  const tmp = mkdtempSync(join(tmpdir(), "webui-setup-cli-"));
  const config = join(tmp, "config");
  const state = join(tmp, "state");
  const bin = join(tmp, "bin");
  mkdirSync(config, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const childEnv = {
    ...process.env,
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: state,
    HOME: tmp,
    WEBUI_BIN_DIR: bin,
  } as Record<string, string>;
  const run = (action: string) =>
    Bun.spawnSync(["bun", "server/index.ts", action], { cwd: ROOT, env: childEnv, stdout: "pipe", stderr: "pipe" });
  try {
    assertIsolatedSetupEnv(childEnv, "cli internal:setup");
    const internal = run("internal:setup");
    const out = internal.stdout.toString();
    const line = out.split(/\r?\n/).find((l) => l.startsWith("WEBUI_LAUNCH_JSON="));
    let parsed: { version?: string; cmd?: string[] } | null = null;
    try {
      parsed = line ? (JSON.parse(line.slice("WEBUI_LAUNCH_JSON=".length)) as { version?: string; cmd?: string[] }) : null;
    } catch {
      /* leave null */
    }
    check("cli: internal:setup exits 0", internal.exitCode === 0, out.slice(0, 120));
    check("cli: internal:setup reports a version + argv", typeof parsed?.version === "string" && Array.isArray(parsed?.cmd) && (parsed?.cmd?.length ?? 0) > 0, line ?? "(no line)");
    check("cli: internal:setup wrote the wrapper + plugin", existsSync(join(bin, "opencode-webui")) && existsSync(join(config, "opencode", "plugins", "opencode-webui", "index.js")));

    const status = run("status");
    check("cli: status exits 0", status.exitCode === 0);
    check("cli: status names the command", status.stdout.toString().includes("command:"));

    const help = run("help");
    check("cli: help exits 0 and lists update", help.exitCode === 0 && help.stdout.toString().includes("update"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// update guardrails (no network): unknown action, dev checkout, help
// ---------------------------------------------------------------------------
{
  check("cli: unknown command exits 1", (await runSetupCli("definitely-not-a-command", "file:///opt/app/server/index.ts")) === 1);
  check("cli: update on a dev checkout exits 1 (no network)", (await runSetupCli("update", import.meta.url)) === 1);
  check("cli: compiled binary update refuses", (await runSetupCli("update", "file:///$bunfs/root/x")) === 1);
}

console.log(`\nRESULT: ${passed} pass · ${failed} fail → exit ${failed > 0 ? 1 : 0}`);
process.exit(failed > 0 ? 1 : 0);
