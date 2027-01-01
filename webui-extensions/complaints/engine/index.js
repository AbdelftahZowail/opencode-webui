// complaints — engine stratum: the `complain` tool and its short system hint.
//
// The tool never stores anything itself and never blocks the agent's work on
// failure: it sends the complaint to the proxy half over the extension's
// loopback bridge (same contract as ask-user/status) and always resolves
// `{ output }` immediately. Missing/broken bridge is reported in the output,
// never thrown.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TOOL_NAME = "complain";
const RESULT_SCHEMA = { type: "object", properties: {}, additionalProperties: true };

const SYSTEM_HINT = [
  "Use the complain tool when a tool, command, skill, doc or the webui is broken, behaves differently than described, or you had to work around it.",
  "Keep working after recording it; do not complain about your own mistakes or a normal failing test of the user's project, and record each problem only once.",
  'Use the complain tool with action:"list" (optional `where`) to read known open problems and their workarounds before retrying.',
].join("\n");

function stateBase() {
  const raw = process.env.XDG_STATE_HOME;
  if (typeof raw === "string" && raw.length > 0 && path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), ".local", "state");
}

function stateDir() {
  return path.join(stateBase(), "opencode-webui", "complaints");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readBridge() {
  for (const name of ["bridge.json", "bridge.sandbox.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(stateDir(), name), "utf8"));
      if (!parsed || typeof parsed.url !== "string" || typeof parsed.token !== "string") continue;
      if (typeof parsed.pid === "number" && parsed.pid > 0 && !pidAlive(parsed.pid)) continue;
      return { url: parsed.url.replace(/\/+$/, ""), token: parsed.token };
    } catch {
      /* missing/invalid or proxy half stopped */
    }
  }
  return null;
}

async function bridgeFetch(pathname, init = {}) {
  const bridge = readBridge();
  if (!bridge) throw new Error("complaints proxy half is not running (bridge file missing)");
  const headers = new Headers(init.headers);
  headers.set("authorization", "Bearer " + bridge.token);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(bridge.url + pathname, {
    ...init,
    headers,
    signal: AbortSignal.timeout(3000),
  });
  const text = await res.text().catch(() => "");
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  if (!res.ok) {
    const detail = body && typeof body.error === "string" ? body.error : text;
    throw new Error("complaints bridge HTTP " + res.status + (detail ? ": " + detail.slice(0, 160) : ""));
  }
  return body;
}

function output(text) {
  return { output: String(text) };
}

function trimText(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function formatList(records, where) {
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0) {
    return where ? `No open complaints found for where ~ "${where}".` : "No open complaints recorded.";
  }
  const lines = [`Open complaints (${list.length}${where ? ` matching where ~ "${where}"` : ""}):`];
  for (const r of list.slice(0, 40)) {
    lines.push(`- [${r.kind || "?"}] ${r.where || "?"}: ${r.what || "?"}`);
    if (r.workaround) lines.push(`  workaround: ${r.workaround}`);
    const bits = [];
    if (typeof r.count === "number" && r.count > 1) bits.push(`seen ${r.count}x`);
    if (r.lastSeenAt) bits.push(`last ${new Date(r.lastSeenAt).toISOString()}`);
    const models = Array.isArray(r.models) ? r.models.filter(Boolean) : [];
    if (models.length > 0) bits.push(`models: ${models.join(", ")}`);
    if (bits.length > 0) lines.push(`  ${bits.join(" · ")}`);
  }
  if (list.length > 40) lines.push(`… and ${list.length - 40} more; open the Complaints page to see all.`);
  return lines.join("\n");
}

async function runComplain(args, context) {
  const action = args && args.action === "list" ? "list" : "add";
  const ctxSession = context && typeof context.sessionID === "string" ? context.sessionID : "";

  if (action === "list") {
    const where = trimText(args && args.where, 300);
    try {
      const res = await bridgeFetch("/list", {
        method: "POST",
        body: JSON.stringify({ where: where || undefined }),
      });
      if (res && res.ok === false) return output(res.message || "complain: list unavailable.");
      return output(formatList(res && res.records, where));
    } catch (err) {
      return output("complain: could not reach the app proxy: " + (err && err.message ? err.message : String(err)));
    }
  }

  if (!ctxSession) return output("complain: no session id in this tool context; not recorded.");

  const what = trimText(args && args.what, 2000);
  const where = trimText(args && args.where, 600);
  const kind = trimText(args && args.kind, 20).toLowerCase();
  const workaround = trimText(args && args.workaround, 4000);
  const detail = typeof (args && args.detail) === "string" ? args.detail.trim().slice(0, 8192) : "";
  const call = trimText(args && args.call, 200);

  if (!what || !where) {
    return output("complain: add needs `what`, `where` and `kind`; not recorded.");
  }
  if (kind !== "broken" && kind !== "unexpected" && kind !== "hard") {
    return output("complain: `kind` must be broken, unexpected or hard; not recorded.");
  }

  try {
    const res = await bridgeFetch("/add", {
      method: "POST",
      body: JSON.stringify({
        sessionID: ctxSession,
        messageID: context && typeof context.messageID === "string" ? context.messageID : "",
        callID: context && typeof context.id === "string" ? context.id : "",
        agent: context && typeof context.agent === "string" ? context.agent : "",
        what,
        where,
        kind,
        workaround,
        detail: detail || undefined,
        call: call || undefined,
      }),
    });
    if (res && res.ok === false) return output(res.message || "complain: not recorded.");
    return output(res && typeof res.message === "string" ? res.message : "Complaint recorded.");
  } catch (err) {
    return output("complain: could not reach the app proxy; not recorded (" + (err && err.message ? err.message : String(err)) + ").");
  }
}

async function setup(api) {
  try {
    await api.session.hook("context", (m) => {
      try {
        if (m && Array.isArray(m.system)) m.system.push({ type: "text", text: SYSTEM_HINT });
      } catch {
        /* hint is best-effort */
      }
    });
  } catch {
    /* older engines without session.hook: the tool still works */
  }

  await api.tool.transform((tools) => {
    tools.add({
      name: TOOL_NAME,
      description:
        "Note something that got in your way: a tool, command, skill, doc or the webui that was broken, behaved differently than described, or needed a workaround. " +
        "action:\"add\" (default) needs what (one sentence), where (tool, command, page, file or project) and kind (broken|unexpected|hard); workaround (what you did instead, blank when none found), detail (up to 2 KB) and call (a failed call id or tool name) are optional. " +
        "Context (session, project, machine, model, agent, message id, tool-call ids and the last failed call) is added automatically. " +
        "action:\"list\" returns open complaints (optional where filter) so you can see known problems and workarounds first. " +
        "Returns at once; never blocks, never asks the user, never fails your work.",
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add", "list"], description: "add (default) records a complaint; list reads open complaints." },
          what: { type: "string", description: "One sentence describing the problem." },
          where: { type: "string", description: "Tool, command, page, file or project where it happened (also the list filter)." },
          kind: { type: "string", enum: ["broken", "unexpected", "hard"], description: "What kind of problem it was." },
          workaround: { type: "string", description: "Optional: what you did instead; leave out when none found." },
          detail: { type: "string", description: "Optional details, up to 2 KB." },
          call: { type: "string", description: "Optional id or tool name of the failed call this is about." },
        },
        required: [],
        additionalProperties: false,
      },
      output: RESULT_SCHEMA,
      execute: async (args, context) => runComplain(args || {}, context),
    });
  });

  return undefined;
}

module.exports = { id: "complaints", setup };
