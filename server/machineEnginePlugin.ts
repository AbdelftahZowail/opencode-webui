/**
 * Managed OpenCode engine plugin for moving work between paired machines.
 *
 * Registers the machine tools (machines_list, session_move, machine_get_files,
 * machine_notes) and extends the built-in subagent and shell tools with a
 * paired-machine option, reaching the LOCAL webui proxy over loopback using
 * the random bearer token written to a 0600 file in the proxy state directory
 * (see server/machines/moveAgentPlugin.ts -> server/machines/move.ts). The
 * plugin is embedded as source (like shelf/preview) so npm and compiled
 * binaries share one path. The source avoids template literals and `${}`.
 */

import { MACHINE_NOTES_ENGINE_SOURCE } from "./machineNotesEngineSource";
import { CHAT_READ_ENGINE_SOURCE } from "./chatReadEngineSource";

export const MACHINE_ENGINE_PLUGIN_ID = "opencode-webui-machines";

export const MACHINE_ENGINE_PLUGIN_SOURCE = `// opencode-webui machines plugin
//
// Managed by opencode-webui — do not edit. (Re)written on every webui boot and
// removed by \`opencode-webui uninstall\`.
//
// Tools: machines_list, session_move, machine_get_files, machine_notes, chat_read; the built-in subagent and
// shell tools gain machine options. They call the local proxy over loopback with the bearer
// token from the webui state directory.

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

function hasBridge() {
  try { return !!readBridge(); } catch (err) { return false; }
}

function nearestDir(dir) {
  var cur = dir;
  for (;;) {
    try { if (fs.statSync(cur).isDirectory()) return cur; } catch (err) {}
    var parent = path.dirname(cur);
    if (!parent || parent === cur) return cur;
    cur = parent;
  }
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

var remoteSessions = {};

function uniqueCallId(context) {
  var exact = context && (context.toolCallID || context.callID || context.id) ? String(context.toolCallID || context.callID || context.id) : "";
  if (exact) return exact;
  var base = context && (context.messageID || context.assistantMessageID) ? String(context.messageID || context.assistantMessageID) : "call";
  return base + "-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

var CONFIG_TOOL_DEFS = [
  {
    name: "machine_invite",
    description: "Create a one-time pairing invite for this machine so another paired-machine setup can join it. Runs immediately in Full autonomy mode; otherwise requires the user's approval in the webui. Never changes the webui password or security settings.",
    properties: {},
    required: [],
    build: function () { return { params: {} }; },
  },
  {
    name: "machine_join",
    description: "Join another paired machine using its pairing invite code. Runs immediately in Full autonomy mode; otherwise requires the user's approval in the webui. Never changes the webui password or security settings.",
    properties: { invite: { type: "string", description: "Invite code from the other machine's machine_invite tool." } },
    required: ["invite"],
    build: function (args) {
      var invite = args && typeof args.invite === "string" ? args.invite.trim() : "";
      return invite ? { params: { invite: invite } } : { error: "invite is required" };
    },
  },
  {
    name: "machine_rename",
    description: "Rename this machine in the paired-machines list. Runs immediately in Full autonomy mode; otherwise requires the user's approval in the webui. Never changes the webui password or security settings.",
    properties: { name: { type: "string", description: "New machine name (1-100 characters)." } },
    required: ["name"],
    build: function (args) {
      var name = args && typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return { error: "name is required" };
      if (name.length > 100) return { error: "name must be 1-100 characters" };
      return { params: { name: name } };
    },
  },
  {
    name: "machine_unpair",
    description: "Unpair a paired machine by id or name. Runs immediately in Full autonomy mode; otherwise requires the user's approval in the webui. Never changes the webui password or security settings.",
    properties: { machine: { type: "string", description: "Machine id or name to unpair." } },
    required: ["machine"],
    build: function (args) {
      var machine = args && typeof args.machine === "string" ? args.machine.trim() : "";
      return machine ? { params: { machine: machine } } : { error: "machine is required" };
    },
  },
];

function addConfigTools(tools) {
  for (var i = 0; i < CONFIG_TOOL_DEFS.length; i++) {
    (function (def) {
      tools.add({
        name: def.name,
        description: def.description,
        input: {
          type: "object",
          properties: def.properties,
          required: def.required,
          additionalProperties: false,
        },
        output: OUTPUT_SCHEMA,
        execute: async function (args, context) {
          try {
            var built = def.build(args || {});
            if (built.error) return { output: "Error: " + built.error };
            var sessionID = context && (context.sessionID || context.sessionId) ? String(context.sessionID || context.sessionId) : "";
            if (!sessionID) return { output: "Error: this action needs an open chat session for user confirmation" };
            var asked = await call(
              "POST",
              "/api/webui/remote-agent/agent/approval/ask",
              { action: def.name, sessionID: sessionID, params: built.params },
              context && context.signal,
            );
            var outcome = asked;
            var id = String(asked && asked.id ? asked.id : "");
            if (outcome && outcome.status === "pending") {
              if (!id) throw new Error("approval request was not created");
              for (;;) {
                outcome = await call(
                  "GET",
                  "/api/webui/remote-agent/agent/approval/" + encodeURIComponent(id),
                  undefined,
                  context && context.signal,
                );
                if (!outcome || outcome.status !== "pending") break;
                await new Promise(function (res) { setTimeout(res, 700); });
              }
            }
            if (outcome.status === "approved") {
              if (outcome.resultOk === false || outcome.ok === false) {
                return { output: "Error: " + String(outcome.error || "the action failed after approval") };
              }
              return { output: String(outcome.output || "Approved.") };
            }
            if (outcome.status === "denied") return { output: "Error: " + String(outcome.error || "the user denied the request") };
            if (outcome.status === "expired") return { output: "Error: approval expired after 10 minutes" };
            if (outcome.status === "unclear") return { output: "Error: " + String(outcome.error || "unclear, please check whether the action was carried out") };
            return { output: "Error: approval " + String(outcome.status || "failed") };
          } catch (err) {
            return { output: "Error: " + String(err && err.message ? err.message : err) };
          }
        },
      });
    })(CONFIG_TOOL_DEFS[i]);
  }
}

function addSubagentMachine(tools) {
  try {
    var S = require("effect/Schema");
    tools.update("subagent", function (tool) {
      if (!tool || !tool.input || !tool.input.fields) {
        throw new Error("subagent input schema is not an object schema");
      }
      var fields = {};
      var names = Object.keys(tool.input.fields);
      for (var i = 0; i < names.length; i++) fields[names[i]] = tool.input.fields[names[i]];
      fields.machine = S.optional(S.String).annotate({
        description: "Paired machine id or name from machines_list, or \\"auto\\" to pick one. Omit for a local helper.",
      });
      fields.directory = S.optional(S.String).annotate({
        description: "Explicit working directory on the remote machine when no matching project exists there. Never guessed.",
      });
      tool.input = S.Struct(fields);
      tool.description = String(tool.description || "") +
        "\\n\\nRemote helper: set machine (paired machine id, name or \\"auto\\") to run this subagent on that machine in a matching project folder with that machine's model and permissions. Use directory only when no matching project exists there; then follow up with the returned sessionID.";
      var originalExecute = tool.execute;
      tool.execute = async function (input, context) {
        var raw = {};
        if (input) {
          for (var k in input) {
            if (Object.prototype.hasOwnProperty.call(input, k)) raw[k] = input[k];
          }
        }
        var machine = typeof raw.machine === "string" ? raw.machine.trim() : "";
        var directory = typeof raw.directory === "string" ? raw.directory.trim() : "";
        delete raw.machine;
        delete raw.directory;
        var contextSession = context && (context.sessionID || context.sessionId) ? String(context.sessionID || context.sessionId) : "";
        var requestId = contextSession + ":" + uniqueCallId(context);
        var remoteFollow = !!(raw.sessionID && remoteSessions[String(raw.sessionID)]);
        if (!machine && !remoteFollow) {
          return originalExecute(raw, context);
        }
        try {
          if (remoteFollow) {
            var fdata = await call(
              "POST",
              "/api/webui/remote-agent/agent/followup",
              {
                parentSessionID: contextSession,
                helperSessionID: raw.sessionID,
                requestId: requestId,
                text: raw.prompt,
              },
              context && context.signal,
            );
            var followText = fdata && typeof fdata.output === "string" ? fdata.output : "Follow-up sent to remote helper " + String(raw.sessionID) + ".";
            var fstate = fdata && typeof fdata.state === "string" ? fdata.state : "running";
            var fhelper = fdata && fdata.sessionID ? String(fdata.sessionID) : String(raw.sessionID);
            remoteSessions[fhelper] = true;
            return {
              output: { sessionID: fhelper, status: "running", output: followText },
              content: followText,
              metadata: { sessionID: fhelper, status: "running", remote: true, state: fstate },
            };
          }
          var data = await call(
            "POST",
            "/api/webui/remote-agent/agent/start",
            {
              sessionID: contextSession,
              requestId: requestId,
              machine: machine,
              agent: raw.agent,
              description: raw.description,
              prompt: raw.prompt,
              model: raw.model,
              directory: directory,
            },
            context && context.signal,
          );
          if (data && data.local) {
            return originalExecute(raw, context);
          }
          var startedSession = String(data.sessionID);
          remoteSessions[startedSession] = true;
          var startText = data && typeof data.output === "string" ? data.output : "Remote helper started on " + String(data.machineName) + ".";
          return {
            output: {
              sessionID: startedSession,
              status: "running",
              output: startText,
            },
            content: startText,
            metadata: {
              sessionID: startedSession,
              status: "running",
              machine: data.machineId,
              machineName: data.machineName,
              folder: data.folder,
              remote: true,
            },
          };
        } catch (err) {
          throw err instanceof Error ? err : new Error(String(err && err.message ? err.message : err));
        }
      };
    });
  } catch (err) {
    console.warn("[opencode-webui-machines] could not add the remote machine option to subagent:", err && err.message ? err.message : err);
  }
}

function addShellMachine(tools) {
  try {
    var S = require("effect/Schema");
    tools.update("shell", function (tool) {
      if (!tool || !tool.input || !tool.input.fields) {
        throw new Error("shell input schema is not an object schema");
      }
      var fields = {};
      var names = Object.keys(tool.input.fields);
      for (var i = 0; i < names.length; i++) fields[names[i]] = tool.input.fields[names[i]];
      fields.machine = S.optional(S.String).annotate({
        description: "Paired machine id or name from machines_list. Omit to run locally on this machine. Remote commands run only over an encrypted link, and workdir is a path on that machine.",
      });
      tool.input = S.Struct(fields);
      tool.description = String(tool.description || "") +
        "\\n\\nRemote: set machine (paired machine id or name from machines_list) to run this command on that machine over an encrypted link; workdir is the working directory on that machine. Without machine the command runs locally exactly as before.";
      var originalExecute = tool.execute;
      tool.execute = async function (input, context) {
        var machine = input && typeof input.machine === "string" ? input.machine.trim() : "";
        if (!machine) {
          if (input && Object.prototype.hasOwnProperty.call(input, "machine")) {
            var clean = {};
            for (var key in input) {
              if (Object.prototype.hasOwnProperty.call(input, key) && key !== "machine") clean[key] = input[key];
            }
            return originalExecute(clean, context);
          }
          return originalExecute(input, context);
        }
        var args = input || {};
        var contextSession = context && (context.sessionID || context.sessionId) ? String(context.sessionID || context.sessionId) : "";
        if (!contextSession) throw new Error("remote shell needs an open chat session");
        var requestId = contextSession + ":" + uniqueCallId(context);
        var payload = {
          sessionID: contextSession,
          requestId: requestId,
          machine: machine,
          command: args.command,
          background: args.background === true,
        };
        if (args.workdir !== undefined) payload.workdir = args.workdir;
        if (args.timeout !== undefined) payload.timeout = args.timeout;
        var data = await call(
          "POST",
          "/api/webui/remote-agent/agent/shell",
          payload,
          context && context.signal,
        );
        if (data && data.local) {
          var raw = {};
          for (var k in args) {
            if (Object.prototype.hasOwnProperty.call(args, k) && k !== "machine") raw[k] = args[k];
          }
          return originalExecute(raw, context);
        }
        return data;
      };
    });
  } catch (err) {
    console.warn("[opencode-webui-machines] could not add the remote machine option to shell:", err && err.message ? err.message : err);
  }
}

${MACHINE_NOTES_ENGINE_SOURCE}
${CHAT_READ_ENGINE_SOURCE}

function addTools(tools) {
    tools.add({
      name: "machines_list",
      description:
        "List this machine and its paired webui machines with their ids, online state, encryption flag, relay path, home directory and current load (cores, CPU, free memory, running chats and subagents). Use the ids as 'to' for session_move and 'from' for machine_get_files, and as 'machine' for the shell and subagent tools. Optional 'for' (build, agent, browser or files) sorts machines for that work with a one-sentence reason and leaves a short reservation. Agents mostly wait for the model, so many agents fit on a small machine; builds, tests and browsers are what fills a machine. Account limits (Go, Claude) belong to the account, not the machine: moving work does not save them.",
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
        "Move this session (transcript plus uncommitted work files) to another paired machine and continue it there after this turn ends. Only use when the user asked to move or continue the work on another machine. The move is recorded as made by the agent on both sides. Optional limits leave large or image working files on the source; everything left out stays there and is listed as not transferred.",
      input: {
        type: "object",
        properties: {
          to: { type: "string", description: "Destination machine id from machines_list." },
          instruction: { type: "string", description: "Optional instruction for the continued session on the destination." },
          maxFileMB: {
            type: "number",
            description: "Optional largest single working file to send, in MB; larger files stay on the source.",
          },
          maxTotalMB: {
            type: "number",
            description: "Optional total size of working files to send, in MB; files beyond it stay on the source.",
          },
          leaveOutImages: {
            type: "boolean",
            description: "Optional: leave image files on the source instead of sending them.",
          },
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
          var contextSession = context && (context.sessionID || context.sessionId) ? String(context.sessionID || context.sessionId) : "";
          var limits = null;
          if (args) {
            var lim = {};
            if (typeof args.maxFileMB === "number" && isFinite(args.maxFileMB) && args.maxFileMB > 0) {
              lim.maxFileBytes = Math.floor(args.maxFileMB * 1024 * 1024);
            }
            if (typeof args.maxTotalMB === "number" && isFinite(args.maxTotalMB) && args.maxTotalMB > 0) {
              lim.maxTotalBytes = Math.floor(args.maxTotalMB * 1024 * 1024);
            }
            if (args.leaveOutImages === true) lim.excludeImages = true;
            if (lim.maxFileBytes || lim.maxTotalBytes || lim.excludeImages) limits = lim;
          }
          var moveBody = {
            sessionID: context && context.sessionID,
            to: args && args.to,
            instruction: args && args.instruction,
            requestId: contextSession + ":" + uniqueCallId(context),
          };
          if (limits) moveBody.limits = limits;
          var data = await call(
            "POST",
            "/api/webui/move/agent/session-move",
            moveBody,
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
          var contextSession = context && (context.sessionID || context.sessionId) ? String(context.sessionID || context.sessionId) : "";
          var data = await call(
            "POST",
            "/api/webui/move/agent/get-files",
            {
              sessionID: context && context.sessionID,
              from: args && args.from,
              paths: args && args.paths,
              destination: args && args.destination,
              requestId: contextSession + ":" + uniqueCallId(context),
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
  await installNotesHint(api);
  await refreshNotesHint();
  var builtSignature = "";
  function addMachineTools(tools) {
    if (stopped) return;
    var hasB = false;
    try { hasB = !!readBridge(); } catch (err) { hasB = false; }
    if (!hasB) { builtSignature = "--"; return; }
    addConfigTools(tools);
    addChatReadTool(tools);
    var paired = hasPairedMachines();
    if (paired) {
      addTools(tools);
      addSubagentMachine(tools);
      addShellMachine(tools);
    }
    builtSignature = "b" + (paired ? "p" : "-");
    void refreshNotesHint();
  }
  // The engine builds the tool list when a transform is registered/reloaded;
  // it does not re-run transforms per model request.
  var registration = await api.tool.transform(addMachineTools);
  var watcher = null;
  var watched = "";
  var signature = builtSignature || "";
  var rebuilding = false;
  var pending = false;
  var dir = path.dirname(bridgeFile());
  function currentSignature() {
    return (hasBridge() ? "b" : "-") + (hasPairedMachines() ? "p" : "-");
  }
  async function rebuild() {
    if (stopped) return;
    if (rebuilding) { pending = true; return; }
    rebuilding = true;
    try {
      if (typeof api.tool.reload === "function") {
        await api.tool.reload();
      } else {
        if (registration && typeof registration.dispose === "function") {
          try { await registration.dispose(); } catch (err) {}
        }
        if (!stopped) registration = await api.tool.transform(addMachineTools);
      }
    } catch (err) {
      console.warn("[opencode-webui-machines] tool reload failed:", err && err.message ? err.message : err);
    } finally {
      rebuilding = false;
      if (pending && !stopped) { pending = false; void rebuild(); }
    }
  }
  function checkPairing() {
    if (stopped) return;
    var next = currentSignature();
    if (next === signature) return;
    signature = next;
    void rebuild();
  }
  function watchFolder() {
    if (stopped) return;
    var target = nearestDir(dir);
    if (watcher && watched === target) return;
    if (watcher) { try { watcher.close(); } catch (err) {} watcher = null; }
    watched = target;
    try {
      watcher = fs.watch(target, function () {
        if (stopped) return;
        if (nearestDir(dir) !== watched) watchFolder();
        checkPairing();
      });
      if (watcher && typeof watcher.on === "function") {
        watcher.on("error", function () {
          if (watcher) { try { watcher.close(); } catch (err) {} watcher = null; }
          watched = "";
          if (!stopped) watchFolder();
        });
      }
      if (watcher && typeof watcher.unref === "function") watcher.unref();
    } catch (err) {
      watcher = null;
      watched = "";
    }
  }
  watchFolder();
  if (!signature) signature = currentSignature();
  checkPairing();
  return async function cleanup() {
    stopped = true;
    if (watcher) { try { watcher.close(); } catch (err) {} watcher = null; }
    if (registration && typeof registration.dispose === "function") {
      try { await registration.dispose(); } catch (err) {}
    }
  };
}
module.exports = { id: ID, setup };
`;

export const MACHINE_ENGINE_PLUGIN_PACKAGE_JSON = `{
  "name": "opencode-webui-machines",
  "private": true,
  "main": "index.js",
  "description": "Machine and chat tools (machines_list / session_move / machine_get_files / machine_notes / chat_read) and paired-machine subagent/shell options for opencode-webui. Managed by opencode-webui."
}
`;
