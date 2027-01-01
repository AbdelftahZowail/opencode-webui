// status — engine stratum: tools.status_update.
//
// The tool sends milestones + an optional long_task declaration to the proxy
// half over a loopback+tokens bridge. The proxy stores it, renders it in every
// browser, and (for declared long work) runs a programmatic probe or asks the
// agent for a one-line check-in on its own schedule.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TOOL_NAME = "status_update";

const SYSTEM_HINT =
  "Use `tools.status_update` for multi-step work: declare the milestones (title, percent, current step, state) so the user sees progress. " +
  "If long-running work is going to run, declare `long_task` too (label, and preferably a `probe`: a `file:` path or a `cmd:` command that prints a percentage) so the UI can show progress and check it about every 5 minutes. " +
  "A `cmd:` probe runs only after the user approves that exact command in the status strip; a file probe reads a regular file up to 1 MB. " +
  "Call status_update with an omitted long_task (or mark every milestone done) when the work ends.";

const RESULT_SCHEMA = { type: "object", properties: {}, additionalProperties: true };

function stateBase() {
  const raw = process.env.XDG_STATE_HOME;
  if (typeof raw === "string" && raw.length > 0 && path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), ".local", "state");
}

function stateDir() {
  return path.join(stateBase(), "opencode-webui", "status");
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
  // Main instance owns bridge.json; sandbox instances use bridge.sandbox.json.
  // Prefer the main bridge, fall back to the sandbox one, and skip a file whose
  // owner process is gone.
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
  if (!bridge) throw new Error("status proxy half is not running (bridge file missing)");
  const headers = new Headers(init.headers);
  headers.set("authorization", "Bearer " + bridge.token);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(bridge.url + pathname, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("status bridge HTTP " + res.status + (text ? ": " + text.slice(0, 160) : ""));
  }
  return res.json();
}

function output(text) {
  return { output: String(text) };
}

async function runStatus(args, context) {
  const sessionID = context && typeof context.sessionID === "string" ? context.sessionID : "";
  if (!sessionID) return output("status_update: no session id in this tool context.");
  const rawMilestones = Array.isArray(args.milestones) ? args.milestones : [];
  const milestones = rawMilestones
    .filter((m) => m && typeof m === "object" && typeof m.title === "string" && m.title.trim())
    .map((m) => ({
      title: m.title.trim().slice(0, 500),
      percent: typeof m.percent === "number" && Number.isFinite(m.percent) ? Math.max(0, Math.min(100, m.percent)) : 0,
      current: typeof m.current === "string" && m.current.trim() ? m.current.trim().slice(0, 500) : undefined,
      state: typeof m.state === "string" && m.state.trim() ? m.state.trim().toLowerCase().slice(0, 30) : undefined,
    }));
  let longTask = null;
  if (args.long_task && typeof args.long_task === "object" && typeof args.long_task.label === "string" && args.long_task.label.trim()) {
    longTask = { label: args.long_task.label.trim().slice(0, 300) };
    if (typeof args.long_task.probe === "string" && args.long_task.probe.trim()) {
      longTask.probe = args.long_task.probe.trim().slice(0, 1000);
    }
  }
  try {
    const res = await bridgeFetch("/update", {
      method: "POST",
      body: JSON.stringify({ sessionID, milestones, long_task: longTask }),
    });
    const cleared = res && res.cleared ? " Long task cleared." : "";
    const rawProbe = longTask && typeof longTask.probe === "string" ? longTask.probe.trim() : "";
    const bareFileNote =
      rawProbe && !rawProbe.startsWith("file:") && !rawProbe.startsWith("cmd:")
        ? " Probe without a prefix was treated as a file path (never executed); use file: or cmd:."
        : "";
    return output("Status updated: " + milestones.length + " milestone(s)" + (longTask ? ", long task declared." : ".") + bareFileNote + cleared);
  } catch (err) {
    return output("status_update: proxy half unavailable: " + (err && err.message ? err.message : String(err)));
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
    /* older engines without session.hook */
  }

  await api.tool.transform((tools) => {
    tools.add({
      name: TOOL_NAME,
      description:
        "Report task progress: milestones with title, percent (0-100), current step and state, plus an optional long_task {label, probe} for long-running work. " +
        "probe may be a regular file path prefixed with file: (up to 1 MB), a bare path (always treated as a file, never executed), or a shell command prefixed with cmd:, whose output contains a percentage. " +
        "A cmd: probe runs only after the user approves that exact command in the status strip; until then periodic check-ins are used. Without a probe the app asks you to check in periodically. " +
        "Omit long_task (or mark every milestone done) when the long work ends.",
      input: {
        type: "object",
        properties: {
          milestones: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                percent: { type: "number" },
                current: { type: "string" },
                state: { type: "string" },
              },
              required: ["title"],
              additionalProperties: false,
            },
          },
          long_task: {
            type: "object",
            properties: {
              label: { type: "string" },
              probe: { type: "string" },
            },
            required: ["label"],
            additionalProperties: false,
          },
        },
        required: ["milestones"],
        additionalProperties: false,
      },
      output: RESULT_SCHEMA,
      execute: async (args, context) => runStatus(args || {}, context),
    });
  });

  return undefined;
}

module.exports = { id: "status", setup };
