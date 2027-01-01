// ask-user — engine stratum: tools.ask_user and tools.user_progress.
//
// The engine half never stores requests. It talks to the extension's proxy
// half over a loopback listener whose URL and random token are written to a
// 0600 file under the shared state dir. Secret values never cross this path:
// the browser writes them to the proxy half, and the tool receives only the
// 0600 file path plus a no-print read instruction.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TOOL_ASK = "ask_user";
const TOOL_PROGRESS = "user_progress";
const DEFAULT_TIMEOUT_MIN = 30;

const SYSTEM_HINT =
  "The `tools.ask_user` tool asks the user for information, a secret, or an action while you keep working. " +
  "Use it instead of plain chat text when you are blocked on the user: kind info (text or choices in fields; never a password type), " +
  "kind secret (the value is saved to a 0600 file; use the returned path with $(cat '<path>') without printing it), " +
  "or kind action (Done / Can't do it plus an optional note). wait:false returns at once and the answer arrives later as a message. " +
  "Use `tools.user_progress` for a short progress readout the app can show while a long step runs.";

const RESULT_SCHEMA = { type: "object", properties: {}, additionalProperties: true };

function stateBase() {
  const raw = process.env.XDG_STATE_HOME;
  if (typeof raw === "string" && raw.length > 0 && path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), ".local", "state");
}

function stateDir() {
  return path.join(stateBase(), "opencode-webui", "ask-user");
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
  if (!bridge) throw new Error("ask-user proxy half is not running (bridge file missing)");
  const headers = new Headers(init.headers);
  headers.set("authorization", "Bearer " + bridge.token);
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(bridge.url + pathname, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("ask-user bridge HTTP " + res.status + (text ? ": " + text.slice(0, 160) : ""));
  }
  return res.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function output(text) {
  return { output: String(text) };
}

function cleanField(f) {
  if (!f || typeof f !== "object") return null;
  const key = typeof f.key === "string" && f.key.trim() ? f.key.trim() : "";
  if (!key) return null;
  const out = { key };
  if (typeof f.label === "string" && f.label.trim()) out.label = f.label.trim();
  if (typeof f.type === "string" && ["text", "textarea", "choice", "select", "boolean"].includes(f.type)) {
    out.type = f.type === "select" ? "choice" : f.type;
  }
  if (Array.isArray(f.options)) {
    out.options = f.options.filter((o) => typeof o === "string" && o.trim()).map((o) => o.trim());
  }
  if (typeof f.placeholder === "string" && f.placeholder) out.placeholder = f.placeholder;
  if (f.required === true) out.required = true;
  return out;
}

async function runAsk(args, context) {
  const sessionID = context && typeof context.sessionID === "string" ? context.sessionID : "";
  if (!sessionID) return output("ask_user: no session id in this tool context.");

  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (!title) return output("ask_user: `title` is required.");
  const rawFields = Array.isArray(args.fields) ? args.fields : [];
  if (rawFields.some((f) => f && typeof f === "object" && typeof f.type === "string" && f.type.toLowerCase() === "password")) {
    return output(
      'ask_user: info fields cannot have type "password"; their values are shown to the user in chat/transcript. Use kind:"secret" instead (the value is saved to a 0600 file and never appears in chat).',
    );
  }
  const kind = ["info", "secret", "action"].includes(args.kind) ? args.kind : "info";
  const fields = Array.isArray(args.fields) ? args.fields.map(cleanField).filter(Boolean) : undefined;
  const timeoutMinutes =
    typeof args.timeoutMinutes === "number" && Number.isFinite(args.timeoutMinutes) && args.timeoutMinutes > 0
      ? Math.min(args.timeoutMinutes, 1440)
      : DEFAULT_TIMEOUT_MIN;
  const wait = args.wait !== false;

  let created;
  try {
    created = await bridgeFetch("/request", {
      method: "POST",
      body: JSON.stringify({
        sessionID,
        title,
        details: typeof args.details === "string" ? args.details : undefined,
        kind,
        fields: fields && fields.length > 0 ? fields : undefined,
        urgent: args.urgent === true,
        wait,
        timeoutMinutes,
      }),
    });
  } catch (err) {
    return output("ask_user: could not reach the extension's proxy half: " + (err && err.message ? err.message : String(err)));
  }

  const id = created && typeof created.id === "string" ? created.id : "";
  if (!id) return output("ask_user: proxy half returned no request id.");
  const expiresAt = typeof created.expiresAt === "number" ? created.expiresAt : Date.now() + timeoutMinutes * 60_000;

  if (!wait) {
    return output(
      "Request sent to the user (id " +
        id +
        "). Continue working; the answer will be delivered to this session later as a message" +
        (kind === "secret" ? " with the 0600 file path, never the secret value." : "."),
    );
  }

  let progressSent = false;
  try {
    if (context && typeof context.progress === "function" && !progressSent) {
      progressSent = true;
      await context.progress({ waiting_for_user: true, request: id, kind });
    }
  } catch {
    /* progress metadata is advisory */
  }

  const deadline = expiresAt + 2_000;
  while (Date.now() < deadline) {
    if (context && context.signal && context.signal.aborted) {
      void bridgeFetch("/cancel", { method: "POST", body: JSON.stringify({ id }) }).catch(() => undefined);
      return output("Cancelled while waiting for the user.");
    }
    let state;
    try {
      state = await bridgeFetch("/status?id=" + encodeURIComponent(id) + "&waitMs=20000", {
        method: "GET",
        signal: AbortSignal.timeout(28_000),
      });
    } catch (err) {
      if (context && context.signal && context.signal.aborted) {
        return output("Cancelled while waiting for the user.");
      }
      await sleep(500);
      continue;
    }
    if (!state || state.status === "open") continue;
    if (state.status === "answered") {
      const result = state.result || {};
      if (kind === "secret") {
        const file = typeof result.file === "string" ? result.file : "";
        const instruction =
          typeof result.instruction === "string"
            ? result.instruction
            : "Read it without printing its contents.";
        return output("Secret saved to 0600 file: " + file + "\n" + instruction);
      }
      const summary = typeof result.summary === "string" ? result.summary : "Answered.";
      return output("User answered: " + summary);
    }
    if (state.status === "forgotten") return output("The user forgot or declined the request.");
    if (state.status === "timed_out") return output("Timed out waiting for the user.");
    return output("The request was cancelled.");
  }
  return output("Timed out waiting for the user.");
}

async function runProgress(args, context) {
  const sessionID = context && typeof context.sessionID === "string" ? context.sessionID : "";
  if (!sessionID) return output("user_progress: no session id in this tool context.");
  const label = typeof args.label === "string" ? args.label.trim() : "";
  if (!label) return output("user_progress: `label` is required.");
  const percent =
    typeof args.percent === "number" && Number.isFinite(args.percent)
      ? Math.max(0, Math.min(100, args.percent))
      : undefined;
  try {
    await bridgeFetch("/progress", {
      method: "POST",
      body: JSON.stringify({
        sessionID,
        label,
        percent,
        note: typeof args.note === "string" ? args.note : undefined,
        done: args.done === true,
      }),
    });
  } catch (err) {
    return output("user_progress: proxy half unavailable: " + (err && err.message ? err.message : String(err)));
  }
  return output(args.done === true ? "Progress cleared." : "Progress updated.");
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
      name: TOOL_ASK,
      description:
        "Ask the user for information (info), a secret (secret), or an action (action) while this session runs. " +
        "Blocks until answered or timed out when wait is true (default); wait:false returns at once and the answer arrives later as a message. " +
        "Secrets are written by the app to a 0600 file outside repositories; the result contains only the file path and how to read it without printing it.",
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short request title shown on the card." },
          details: { type: "string", description: "Optional longer explanation for the user." },
          kind: { type: "string", enum: ["info", "secret", "action"], description: "What is needed from the user." },
          fields: {
            type: "array",
            description: "Optional input fields for info requests (text, textarea, choice with options, boolean). Password fields are not supported; use kind secret for secrets.",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                label: { type: "string" },
                type: { type: "string", enum: ["text", "textarea", "choice", "boolean"] },
                options: { type: "array", items: { type: "string" } },
                placeholder: { type: "string" },
                required: { type: "boolean" },
              },
              required: ["key"],
              additionalProperties: true,
            },
          },
          urgent: { type: "boolean", description: "Highlight the request as urgent." },
          wait: { type: "boolean", description: "Block until answered (default true); false returns immediately." },
          timeoutMinutes: { type: "number", description: "How long the request stays open (default 30)." },
        },
        required: ["title"],
        additionalProperties: false,
      },
      output: RESULT_SCHEMA,
      execute: async (args, context) => runAsk(args || {}, context),
    });

    tools.add({
      name: TOOL_PROGRESS,
      description:
        "Report a short progress line (label, optional percent and note) shown in the app for this session. Set done:true to clear it.",
      input: {
        type: "object",
        properties: {
          label: { type: "string" },
          percent: { type: "number" },
          note: { type: "string" },
          done: { type: "boolean" },
        },
        required: ["label"],
        additionalProperties: false,
      },
      output: RESULT_SCHEMA,
      execute: async (args, context) => runProgress(args || {}, context),
    });
  });

  return undefined;
}

module.exports = { id: "ask-user", setup };
