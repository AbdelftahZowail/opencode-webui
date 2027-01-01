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
  var dir = path.join(stateBase(), "opencode-webui");
  var normal = path.join(dir, "move-agent.json");
  try {
    if (fs.existsSync(normal)) return normal;
    var names = fs.readdirSync(dir);
    var best = "";
    var bestTime = -1;
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      if (!/^move-agent\\.sandbox-\\d+\\.json$/.test(name)) continue;
      var candidate = path.join(dir, name);
      try {
        var stat = fs.statSync(candidate);
        if (stat.mtimeMs > bestTime) {
          bestTime = stat.mtimeMs;
          best = candidate;
        }
      } catch (statErr) {}
    }
    if (best) return best;
  } catch (err) {}
  return normal;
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

function hasBridge() {
  try {
    return !!readBridge();
  } catch (err) {
    return false;
  }
}

var CONFIG_PERMISSION_ACTIONS = ["machine_invite", "machine_join", "machine_rename", "machine_unpair"];

async function askConfigPermission(api, context, action, resources, metadata) {
  if (!api || !api.permission || typeof api.permission.assert !== "function") {
    throw new Error("permission checks are unavailable");
  }
  var input = {
    action: action,
    resources: resources,
    metadata: metadata || {},
  };
  if (context && context.sessionID) input.sessionID = context.sessionID;
  if (context && typeof context.agent === "string" && context.agent) input.agent = context.agent;
  await api.permission.assert(input);
}

function inviteTarget(invite) {
  try {
    var parts = String(invite).split(".");
    var parsed = JSON.parse(Buffer.from(parts[1] || "", "base64url").toString("utf8"));
    var name = parsed && parsed.name ? String(parsed.name) : "a machine";
    var id = parsed && parsed.id ? " (" + String(parsed.id) + ")" : "";
    return name + id;
  } catch (err) {
    return "the machine in the invite";
  }
}

function addConfigTools(tools, api) {
  tools.add({
    name: "machine_invite",
    description:
      "Create a one-time pairing invite for this machine so another paired-machine setup can join it. Requires the user's visible approval through the permission question. Never changes the webui password or security settings.",
    input: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: OUTPUT_SCHEMA,
    execute: async function (args, context) {
      try {
        await askConfigPermission(
          api,
          context,
          "machine_invite",
          ["create a pairing invite for this machine"],
          { summary: "Create a one-time pairing invite for this webui machine" },
        );
        var data = await call("POST", "/api/webui/remote-agent/agent/config/invite", {}, context && context.signal);
        var expires = data && typeof data.expiresAt === "number" ? new Date(data.expiresAt).toISOString() : "in 10 minutes";
        return { output: "Pairing invite created. Give this invite code to the other machine: " + String(data.invite) + " (expires " + expires + ")." };
      } catch (err) {
        return { output: "Error: " + String(err && err.message ? err.message : err) };
      }
    },
  });

  tools.add({
    name: "machine_join",
    description:
      "Join another paired machine using its pairing invite code. Requires the user's visible approval through the permission question. Never changes the webui password or security settings.",
    input: {
      type: "object",
      properties: {
        invite: { type: "string", description: "Invite code from the other machine's machine_invite tool." },
      },
      required: ["invite"],
      additionalProperties: false,
    },
    output: OUTPUT_SCHEMA,
    execute: async function (args, context) {
      try {
        var invite = args && typeof args.invite === "string" ? args.invite.trim() : "";
        if (!invite) return { output: "Error: invite is required" };
        var target = inviteTarget(invite);
        await askConfigPermission(
          api,
          context,
          "machine_join",
          ["join " + target],
          { summary: "Pair this machine with " + target + " using the given invite" },
        );
        var data = await call("POST", "/api/webui/remote-agent/agent/config/join", { invite: invite }, context && context.signal);
        var joined = data && data.machine && data.machine.name ? String(data.machine.name) : target;
        return { output: "Joined " + joined + ". This machine and " + joined + " are now paired." };
      } catch (err) {
        return { output: "Error: " + String(err && err.message ? err.message : err) };
      }
    },
  });

  tools.add({
    name: "machine_rename",
    description:
      "Rename this machine in the paired-machines list. Requires the user's visible approval through the permission question. Never changes the webui password or security settings.",
    input: {
      type: "object",
      properties: {
        name: { type: "string", description: "New machine name (1-100 characters)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    output: OUTPUT_SCHEMA,
    execute: async function (args, context) {
      try {
        var name = args && typeof args.name === "string" ? args.name.trim() : "";
        if (!name) return { output: "Error: name is required" };
        await askConfigPermission(
          api,
          context,
          "machine_rename",
          ["rename this machine to \\"" + name + "\\""],
          { summary: "Rename this machine to " + name },
        );
        var data = await call("POST", "/api/webui/remote-agent/agent/config/rename", { name: name }, context && context.signal);
        var renamed = data && data.self && data.self.name ? String(data.self.name) : name;
        return { output: "Machine renamed to " + renamed + "." };
      } catch (err) {
        return { output: "Error: " + String(err && err.message ? err.message : err) };
      }
    },
  });

  tools.add({
    name: "machine_unpair",
    description:
      "Unpair a paired machine by id or name. Requires the user's visible approval through the permission question. Never changes the webui password or security settings.",
    input: {
      type: "object",
      properties: {
        machine: { type: "string", description: "Machine id or name to unpair." },
      },
      required: ["machine"],
      additionalProperties: false,
    },
    output: OUTPUT_SCHEMA,
    execute: async function (args, context) {
      try {
        var machine = args && typeof args.machine === "string" ? args.machine.trim() : "";
        if (!machine) return { output: "Error: machine is required" };
        await askConfigPermission(
          api,
          context,
          "machine_unpair",
          ["unpair machine " + machine],
          { summary: "Unpair " + machine + " from this machine" },
        );
        var data = await call("POST", "/api/webui/remote-agent/agent/config/unpair", { machine: machine }, context && context.signal);
        var note = data && data.notified === true ? " The other side confirmed the unpair." : " Local access is removed; the other side will be told when reachable.";
        return { output: "Unpaired " + machine + "." + note };
      } catch (err) {
        return { output: "Error: " + String(err && err.message ? err.message : err) };
      }
    },
  });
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
        "\\n\\nRemote helper: set machine (paired machine id, name or \\"auto\\") to run this subagent on that machine in a folder of the same project, using that machine's model, login and permissions. Use directory only when no matching project exists there; otherwise send the project first with session_move or machine_get_files. The model must exist and be logged in there or the start is refused. Follow up with the returned sessionID and do not start another copy while a machine is offline.";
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
        var exactCall = context && (context.toolCallID || context.callID || context.id) ? String(context.toolCallID || context.callID || context.id) : "";
        var fallbackCall = context && (context.messageID || context.assistantMessageID) ? String(context.messageID || context.assistantMessageID) : "call";
        if (!exactCall) fallbackCall += "-" + Math.random().toString(36).slice(2);
        var requestId = contextSession + ":" + (exactCall || fallbackCall);
        var remoteFollow = false;
        if (raw.sessionID && hasPairedMachines()) {
          try {
            var look = await call("GET", "/api/webui/remote-agent/agent/lookup?sessionID=" + encodeURIComponent(String(raw.sessionID)), undefined, context && context.signal);
            remoteFollow = !!(look && look.found);
          } catch (lookErr) {
            remoteFollow = false;
          }
        }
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
            return {
              output: {
                sessionID: raw.sessionID,
                status: "running",
                output: followText,
              },
              content: followText,
              metadata: {
                sessionID: raw.sessionID,
                status: "running",
                remote: true,
              },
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
          var startText = data && typeof data.output === "string" ? data.output : "Remote helper started on " + String(data.machineName) + ".";
          return {
            output: {
              sessionID: data.sessionID,
              status: "running",
              output: startText,
            },
            content: startText,
            metadata: {
              sessionID: data.sessionID,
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

async function installAskRules(api) {
  if (!api || !api.agent || typeof api.agent.transform !== "function") return null;
  try {
    return await api.agent.transform(function (agents) {
      var list = agents.list();
      var ids = [];
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].id) ids.push(list[i].id);
      for (var j = 0; j < ids.length; j++) {
        var id = ids[j];
        var current = agents.get(id);
        if (!current) continue;
        var perms = Array.isArray(current.permissions) ? current.permissions : [];
        var need = [];
        for (var a = 0; a < CONFIG_PERMISSION_ACTIONS.length; a++) {
          var action = CONFIG_PERMISSION_ACTIONS[a];
          var found = false;
          for (var p = 0; p < perms.length; p++) {
            var rule = perms[p];
            if (rule && rule.action === action && rule.resource === "*" && rule.effect === "ask") {
              found = true;
              break;
            }
          }
          if (!found) need.push({ action: action, resource: "*", effect: "ask" });
        }
        if (need.length === 0) continue;
        (function (agentId, additions) {
          agents.update(agentId, function (agent) {
            var next = Array.isArray(agent.permissions) ? agent.permissions.slice() : [];
            for (var n = 0; n < additions.length; n++) {
              var add = additions[n];
              var exists = false;
              for (var q = 0; q < next.length; q++) {
                if (next[q] && next[q].action === add.action && next[q].resource === add.resource && next[q].effect === add.effect) {
                  exists = true;
                  break;
                }
              }
              if (!exists) next.push(add);
            }
            agent.permissions = next;
          });
        })(id, need);
      }
    });
  } catch (err) {
    return null;
  }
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
  var agentPermissionRegistration = null;
  var active = false;
  var lastSignature = "";
  var applying = false;
  var pending = false;
  var notesHintCleanup = await installNotesHint(api);

  async function applyPairing(force) {
    if (stopped) return;
    if (applying) { pending = true; return; }
    applying = true;
    try {
      var bridge = hasBridge();
      var paired = hasPairedMachines();
      var signature = (bridge ? "b" : "-") + (paired ? "p" : "-");
      if (!force && signature === lastSignature && active === bridge) return;
      lastSignature = signature;
      var old = registration;
      registration = null;
      active = false;
      if (old) {
        try { await old.dispose(); } catch (err) {}
      }
      if (bridge && !stopped) {
        var reg = await api.tool.transform(function (tools) {
          if (stopped || !hasBridge()) return;
          addConfigTools(tools, api);
          if (hasPairedMachines()) {
            addTools(tools);
            addSubagentMachine(tools);
          }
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

  agentPermissionRegistration = await installAskRules(api);
  await applyPairing(true);
  await refreshNotesHint();
  // One timer for pairing and the dynamic notes hint (reuse the existing one).
  var timer = setInterval(function () {
    applyPairing(false).catch(function () {});
    if (stopped) return;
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
    var perm = agentPermissionRegistration;
    agentPermissionRegistration = null;
    if (perm && typeof perm.dispose === "function") {
      try { await perm.dispose(); } catch (err) {}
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
