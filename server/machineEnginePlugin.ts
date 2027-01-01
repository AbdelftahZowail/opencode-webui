/**
 * Managed OpenCode engine plugin for moving work between paired machines.
 *
 * Registers the machine tools (machines_list, session_move, machine_get_files,
 * machine_notes) that reach the LOCAL webui proxy over loopback using
 * the random bearer token written to a 0600 file in the proxy state directory
 * (see server/machines/moveAgentPlugin.ts -> server/machines/move.ts). The
 * plugin is embedded as source (like shelf/preview) so npm and compiled
 * binaries share one path. The source avoids template literals and `${}`.
 */

import { MACHINE_NOTES_ENGINE_SOURCE } from "./machineNotesEngineSource";

export const MACHINE_ENGINE_PLUGIN_ID = "opencode-webui-machines";

export const MACHINE_ENGINE_PLUGIN_SOURCE = `// opencode-webui machines plugin
//
// Managed by opencode-webui — do not edit. (Re)written on every webui boot and
// removed by \`opencode-webui uninstall\`.
//
// Tools: machines_list, session_move, machine_get_files, machine_notes. They call the local
// proxy over loopback with the bearer token from the webui state directory.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ID = "opencode-webui-machines";
const OUTPUT_SCHEMA = { type: "object", properties: { output: { type: "string" } }, additionalProperties: true };

function stateBase() {
  var raw = process.env.XDG_STATE_HOME;
  if (typeof raw === "string" && raw.length > 0 && path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), ".local", "state");
}

function bridgeFile() {
  var override = process.env.WEBUI_MOVE_AGENT_BRIDGE;
  if (typeof override === "string" && override.length > 0 && path.isAbsolute(override)) {
    return override;
  }
  return path.join(stateBase(), "opencode-webui", "move-agent.json");
}

function readBridge() {
  var raw = fs.readFileSync(bridgeFile(), "utf8");
  var info = JSON.parse(raw);
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  if (typeof info.url !== "string" || typeof info.token !== "string") return null;
  return info;
}

function agentInfo() {
  var info = readBridge();
  if (!info) throw new Error("machine agent bridge is not ready");
  return info;
}

// Silent until at least one machine is paired: registering machine tools on a
// standalone install only adds noise to the model's tool list. A missing bridge
// or state file means unpaired (no tools, no log); a broken one also means no
// tools and logs one warning line.
var warnedBrokenState = false;

function warnBrokenState() {
  if (warnedBrokenState) return;
  warnedBrokenState = true;
  console.warn("[opencode-webui-machines] ignoring broken machine state file");
}

function stateFileForBridge(info) {
  var name = info && typeof info.stateFile === "string" ? info.stateFile : "";
  if (!name || path.basename(name) !== name) name = "machines.json";
  return path.join(path.dirname(bridgeFile()), name);
}

function hasPairedMachines() {
  var info;
  try {
    info = readBridge();
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    warnBrokenState();
    return false;
  }
  if (!info) return false;
  var raw;
  try {
    raw = fs.readFileSync(stateFileForBridge(info), "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    warnBrokenState();
    return false;
  }
  var parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warnBrokenState();
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnBrokenState();
    return false;
  }
  var peers = parsed.peers;
  if (!peers || typeof peers !== "object" || Array.isArray(peers)) {
    warnBrokenState();
    return false;
  }
  return Object.keys(peers).length > 0;
}

async function call(method, route, body, signal) {
  var info = agentInfo();
  var res = await fetch(info.url + route, {
    method: method,
    headers: { authorization: "Bearer " + info.token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal,
  });
  var text = await res.text();
  var data = null;
  try { data = JSON.parse(text); } catch (err) { data = { error: text }; }
  if (!res.ok) {
    var msg = data && data.error ? data.error : "HTTP " + res.status;
    throw new Error(msg);
  }
  return data;
}

function outputOf(data) {
  if (data && typeof data.output === "string") return data.output;
  return JSON.stringify(data);
}

${MACHINE_NOTES_ENGINE_SOURCE}

function addTools(tools) {
    tools.add({
      name: "machines_list",
      description:
        "List this machine and its paired webui machines with their ids, online state, encryption flag, relay path, home directory and current load (cores, CPU, free memory, running chats and subagents). Use the ids as 'to' for session_move and 'from' for machine_get_files. Optional 'for' (build, agent, browser or files) sorts machines for that work with a one-sentence reason and leaves a short reservation. Agents mostly wait for the model, so many agents fit on a small machine; builds, tests and browsers are what fills a machine. Account limits (Go, Claude) belong to the account, not the machine: moving work does not save them.",
      input: {
        type: "object",
        properties: {
          for: {
            type: "string",
            enum: ["build", "agent", "browser", "files"],
            description: "Sort for this kind of work and leave a 3-minute reservation on the pick.",
          },
        },
        required: [],
        additionalProperties: false,
      },
      output: OUTPUT_SCHEMA,
      execute: async function (args, context) {
        try {
          var query = "";
          if (args && args.for) {
            query += "?for=" + encodeURIComponent(String(args.for));
          }
          if (context && context.sessionID) {
            query += (query ? "&" : "?") + "session=" + encodeURIComponent(String(context.sessionID));
          }
          var data = await call("GET", "/api/webui/move/agent/machines" + query, undefined, context && context.signal);
          return { output: outputOf(data) };
        } catch (err) {
          return { output: "Error: " + String(err && err.message ? err.message : err) };
        }
      },
    });

    tools.add({
      name: "session_move",
      description:
        "Move this session (transcript plus uncommitted work files) to another paired machine and continue it there after this turn ends. Only use when the user asked to move or continue the work on another machine. The move is recorded as made by the agent on both sides.",
      input: {
        type: "object",
        properties: {
          to: { type: "string", description: "Destination machine id from machines_list." },
          instruction: { type: "string", description: "Optional instruction for the continued session on the destination." },
        },
        required: ["to"],
        additionalProperties: false,
      },
      output: OUTPUT_SCHEMA,
      execute: async function (args, context) {
        try {
          if (context && context.sessionID) {
            try {
              await call(
                "POST",
                "/api/webui/move/agent/reservations/release",
                { sessionID: String(context.sessionID) },
                context && context.signal,
              );
            } catch (releaseErr) {}
          }
          var data = await call(
            "POST",
            "/api/webui/move/agent/session-move",
            { sessionID: context && context.sessionID, to: args && args.to, instruction: args && args.instruction },
            context && context.signal,
          );
          return { output: outputOf(data) };
        } catch (err) {
          return { output: "Error: " + String(err && err.message ? err.message : err) };
        }
      },
    });

    tools.add({
      name: "machine_get_files",
      description:
        "Fetch files or directories from a paired machine into a NEW path under this session's directory. Paths are absolute on that machine or relative to its home. Ignored files such as .env travel only when the link to that machine is encrypted. Existing destination paths are never overwritten.",
      input: {
        type: "object",
        properties: {
          from: { type: "string", description: "Source machine id from machines_list." },
          paths: { type: "array", items: { type: "string" }, description: "Files or directories on the source machine." },
          destination: { type: "string", description: "New path relative to this session's directory." },
        },
        required: ["from", "paths", "destination"],
        additionalProperties: false,
      },
      output: OUTPUT_SCHEMA,
      execute: async function (args, context) {
        try {
          var data = await call(
            "POST",
            "/api/webui/move/agent/get-files",
            {
              sessionID: context && context.sessionID,
              from: args && args.from,
              paths: args && args.paths,
              destination: args && args.destination,
            },
            context && context.signal,
          );
          return { output: outputOf(data) };
        } catch (err) {
          return { output: "Error: " + String(err && err.message ? err.message : err) };
        }
      },
    });
    addNotesTool(tools);
}

async function setup(api) {
  if (!api || !api.tool || typeof api.tool.transform !== "function") return undefined;
  var stopped = false;
  var registration = null;
  var active = false;
  var lastPaired = false;
  var applying = false;
  var pending = false;
  var notesHintCleanup = await installNotesHint(api);

  async function applyPairing(force) {
    if (stopped) return;
    if (applying) { pending = true; return; }
    applying = true;
    try {
      var paired = hasPairedMachines();
      if (!force && paired === lastPaired && active === paired) return;
      lastPaired = paired;
      var old = registration;
      registration = null;
      active = false;
      if (old) {
        try { await old.dispose(); } catch (err) {}
      }
      if (paired && !stopped) {
        var reg = await api.tool.transform(function (tools) {
          if (!stopped && hasPairedMachines()) addTools(tools);
        });
        if (stopped) {
          if (reg && typeof reg.dispose === "function") {
            try { await reg.dispose(); } catch (err) {}
          }
          return;
        }
        // Cleanup may have claimed another registration while we awaited.
        if (registration && registration !== reg) {
          try { await registration.dispose(); } catch (err) {}
        }
        registration = reg;
        active = true;
      }
    } catch (err) {
      active = false;
    } finally {
      applying = false;
      if (pending) { pending = false; applyPairing(false).catch(function () {}); }
    }
  }

  await applyPairing(true);
  await refreshNotesHint();
  // One timer for pairing and the dynamic notes hint (reuse the existing one).
  var timer = setInterval(function () {
    applyPairing(false).catch(function () {});
    if (stopped) return;
    if (!hasPairedMachines()) { NOTES_HINT = ""; return; }
    void refreshNotesHint();
  }, 750);
  if (timer && typeof timer.unref === "function") timer.unref();
  return async function cleanup() {
    stopped = true;
    if (notesHintCleanup) notesHintCleanup();
    if (timer) clearInterval(timer);
    var old = registration;
    registration = null;
    active = false;
    if (old) {
      try { await old.dispose(); } catch (err) {}
    }
  };
}
module.exports = { id: ID, setup };
`;

export const MACHINE_ENGINE_PLUGIN_PACKAGE_JSON = `{
  "name": "opencode-webui-machines",
  "private": true,
  "main": "index.js",
  "description": "Machine tools (machines_list / session_move / machine_get_files / machine_notes) for opencode-webui. Managed by opencode-webui."
}
`;
