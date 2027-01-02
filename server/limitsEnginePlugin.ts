/**
 * Managed OpenCode engine plugin for usage limits.
 *
 * Embeds one model-callable tool (`limits`) that reaches the local webui proxy
 * over loopback with the bearer token written to a 0600 bridge file, plus the
 * pre-model-call gate hooks that hold prompts in marked chats while their
 * provider is paused before the limit. The plugin is embedded as source (like
 * shelf/preview/machines) so npm and compiled binaries share one path. The
 * source deliberately avoids backticks and template interpolation.
 */

export const LIMITS_ENGINE_PLUGIN_ID = "opencode-webui-limits";

export const LIMITS_ENGINE_PLUGIN_SOURCE = `// opencode-webui limits plugin
//
// Managed by opencode-webui - do not edit. (Re)written on every webui boot and
// removed by opencode-webui uninstall.
//
// One tool, "limits": status, continue at reset, continue now, snooze/unsnooze,
// pause marks, override, switch model - for this or another chat, no confirmation.
// Hooks wait before model calls while a marked chat's provider is paused before
// the limit; retries are refused while paused.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ID = "opencode-webui-limits";
const OUTPUT_SCHEMA = { type: "object", properties: { output: { type: "string" } }, additionalProperties: true };

function stateBase() {
  var raw = process.env.XDG_STATE_HOME;
  if (typeof raw === "string" && raw.length > 0 && path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), ".local", "state");
}

function bridgeFile() {
  var override = process.env.WEBUI_LIMITS_AGENT_BRIDGE;
  if (typeof override === "string" && override.length > 0 && path.isAbsolute(override)) return override;
  return path.join(stateBase(), "opencode-webui", "limits-agent.json");
}

function readBridge() {
  var raw = fs.readFileSync(bridgeFile(), "utf8");
  var info = JSON.parse(raw);
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  if (typeof info.url !== "string" || typeof info.token !== "string") return null;
  return info;
}

async function call(method, route, body, signal) {
  var info = readBridge();
  if (!info) throw new Error("limits bridge is not ready");
  var res = await fetch(info.url + route, {
    method: method,
    headers: { authorization: "Bearer " + info.token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal,
  });
  var text = await res.text();
  var data = null;
  try { data = JSON.parse(text); } catch (err) { data = { error: text }; }
  if (!res.ok && (!data || data.ok !== false)) {
    throw new Error(data && data.error ? data.error : "HTTP " + res.status);
  }
  return data;
}

function sleep(ms, signal) {
  return new Promise(function (resolve) {
    if (signal && signal.aborted) return resolve();
    var timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      if (signal && signal.removeEventListener) signal.removeEventListener("abort", done);
      resolve();
    }
    if (signal && signal.addEventListener) signal.addEventListener("abort", done, { once: true });
  });
}

async function gateWait(sessionID, signal) {
  if (!sessionID) return;
  for (var i = 0; i < 30; i += 1) {
    var res = null;
    try {
      res = await call("POST", "/api/webui/limits/agent/gate", { sessionID: sessionID }, signal);
    } catch (err) {
      return; // proxy unavailable: never block the model on a best-effort pause
    }
    if (!res || !res.wait) return;
    await sleep(500, signal);
    if (signal && signal.aborted) return;
  }
  // Long pauses keep polling in chunks without holding one request open.
  for (;;) {
    var again = null;
    try {
      again = await call("POST", "/api/webui/limits/agent/gate", { sessionID: sessionID }, signal);
    } catch (err) {
      return;
    }
    if (!again || !again.wait) return;
    await sleep(1000, signal);
    if (signal && signal.aborted) return;
  }
}

async function setup(api) {
  var stopped = false;

  if (api && api.session && typeof api.session.hook === "function") {
    try {
      await api.session.hook("experimental.step", async function (event) {
        if (!event || !event.sessionID) return;
        await gateWait(String(event.sessionID), event.signal);
      });
    } catch (err) { /* older engine: other hooks still help */ }
    var names = ["context", "compaction", "generate", "title"];
    for (var i = 0; i < names.length; i += 1) {
      (function (hookName) {
        try {
          var reg = api.session.hook(hookName, async function (event) {
            if (!event || !event.sessionID) return;
            await gateWait(String(event.sessionID), event.signal);
          });
          if (reg && typeof reg.catch === "function") reg.catch(function () {});
        } catch (err) {}
      })(names[i]);
    }
    try {
      await api.session.hook("retry", async function (event) {
        if (!event || !event.sessionID) return;
        var res = null;
        try {
          res = await call("POST", "/api/webui/limits/agent/gate", { sessionID: String(event.sessionID) }, event.signal);
        } catch (err) { return; }
        // Never overwrite another plugin's retry decision unless the chat is really paused.
        if (res && res.wait === true) event.decision = { retry: false };
      });
    } catch (err) {}
  }

  if (api && api.tool && typeof api.tool.transform === "function") {
    try {
      await api.tool.transform(function (tools) {
        if (stopped) return;
        tools.add({
          name: "limits",
          description:
            "Usage limits control for this or another chat. Actions: status (limits, reset times, pause gate, usage, marked and snoozed chats), " +
            "list (same overview), continue_at_reset (continue automatically once at the known reset, or pass when/at with an absolute local time " +
            "when the reset is unknown), continue_now, snooze (when/until: reset, 1h, this evening, tomorrow morning, or an absolute local time), " +
            "unsnooze, mark/unmark (pause this chat, its subagents and linked brother agents before the limit), override (duration like 30m/2h or off), " +
            "switch <model> [session] (switch gated or one chat to another model and continue), resume, refresh_usage. " +
            "Session defaults to this chat and accepts a ses id or a title. No confirmation is needed.",
          input: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: [
                  "status",
                  "list",
                  "continue_at_reset",
                  "continue_now",
                  "snooze",
                  "unsnooze",
                  "mark",
                  "unmark",
                  "override",
                  "switch",
                  "resume",
                  "refresh_usage",
                  "help",
                ],
                description: "Defaults to status.",
              },
              session: { type: "string", description: "Optional chat: ses id or title. Defaults to this chat." },
              when: { type: "string", description: "For snooze/continue_at_reset: reset, 1h, this evening, tomorrow morning, or a local date/time." },
              until: { type: "string", description: "Alias for when on snooze." },
              at: { type: "string", description: "For continue_at_reset: absolute local date/time to continue at." },
              duration: { type: "string", description: "For override: 30m, 2h, 1d, or off." },
              model: { type: "string", description: "For switch: provider/model, or a model id or name from the engine's model list." },
            },
            required: [],
            additionalProperties: false,
          },
          output: OUTPUT_SCHEMA,
          execute: async function (args, context) {
            try {
              var a = args || {};
              var contextSession = context && (context.sessionID || context.sessionId) ? String(context.sessionID || context.sessionId) : "";
              var body = {
                action: a.action || "status",
                session: a.session,
                currentSessionID: contextSession,
                when: a.when,
                until: a.until,
                at: a.at,
                duration: a.duration,
                model: a.model,
              };
              var data = await call("POST", "/api/webui/limits/agent/action", body, context && context.signal);
              if (data && data.ok === false) return { output: "Error: " + String(data.error || "the action failed") };
              return { output: data && typeof data.output === "string" ? data.output : JSON.stringify(data) };
            } catch (err) {
              return { output: "Error: " + String(err && err.message ? err.message : err) };
            }
          },
        });
      });
    } catch (err) {
      console.warn("[opencode-webui-limits] could not register the limits tool:", err && err.message ? err.message : err);
    }
  }

  if (api && api.command && typeof api.command.transform === "function") {
    try {
      await api.command.transform(function (editor) {
        if (stopped) return;
        editor.add({
          name: "limits",
          description: "Usage limits: status, continue at reset, snooze, pause marks, override, switch model",
          execute: async function (invocation) {
            var text = String((invocation && invocation.prompt && invocation.prompt.text) || "").trim();
            var tokens = text ? text.split(/\\s+/) : [];
            var action = (tokens[0] || "status").toLowerCase();
            var sessionID = invocation && invocation.sessionID;
            var body = { action: action, currentSessionID: sessionID || "" };
            if (action === "override") body.duration = tokens.slice(1).join(" ");
            else if (action === "switch" || action === "model") {
              body.model = tokens[1] || "";
              body.session = tokens.slice(2).join(" ");
            } else if (action === "snooze") body.when = tokens.slice(1).join(" ");
            else if (action === "continue_at_reset") body.at = tokens.slice(1).join(" ");
            else if (tokens.length > 1) body.session = tokens.slice(1).join(" ");
            var output = "";
            try {
              var data = await call("POST", "/api/webui/limits/agent/action", body, invocation && invocation.signal);
              output = data && data.ok === false ? "Error: " + String(data.error || "failed") : String(data.output || "");
            } catch (err) {
              output = "Error: " + String(err && err.message ? err.message : err);
            }
            try {
              await api.session.synthetic({ sessionID: sessionID, text: output, description: "limits" });
            } catch (err) {}
          },
        });
      });
    } catch (err) {}
  }

  return function dispose() {
    stopped = true;
  };
}

module.exports = { id: ID, setup };
`;

export const LIMITS_ENGINE_PLUGIN_PACKAGE_JSON = `{
  "name": "opencode-webui-limits",
  "private": true,
  "main": "index.js",
  "description": "Usage limits tool and pause hooks for opencode-webui. Managed by opencode-webui."
}
`;
