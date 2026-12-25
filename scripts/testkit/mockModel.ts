/**
 * Scripted mock model for the testkit — a loopback OpenAI-compatible
 * streaming `/chat/completions` server.
 *
 * Each entry of `turns` is the script for ONE chat-completion request: a list
 * of steps (reasoning, text, a tool call) with optional pauses, streamed in
 * small configurable chunks. A multi-step agentic turn is therefore two
 * entries: the first ends in a tool call, the second answers after the tool
 * result arrives. If the engine makes more requests than there are turns, the
 * last turn repeats.
 *
 * `start({ mockModel: script })` installs a custom provider pointing here in
 * the isolated engine's config (see `providerConfig`).
 *
 * Test-only module: writes nothing into src/ or server/.
 */

export interface MockToolStep {
  /** Tool name, e.g. "bash" / "shell". */
  name: string;
  /** Arguments object streamed as JSON text. */
  args: Record<string, unknown>;
  /** Optional explicit call id (default `call_<request>_<index>`). */
  id?: string;
  delay?: number;
  chunkSize?: number;
  chunkDelayMs?: number;
}

export interface MockStep {
  reasoning?: string;
  text?: string;
  tool?: MockToolStep;
  /** Pause before emitting this step (ms). */
  delay?: number;
  /** Characters per streamed delta (default script-level chunkSize or 8). */
  chunkSize?: number;
  /** Delay between streamed deltas (default script-level chunkDelayMs or 12). */
  chunkDelayMs?: number;
}

export type MockTurn = MockStep[];

export interface MockModelScript {
  turns: MockTurn[];
  /** Default characters per delta. */
  chunkSize?: number;
  /** Default pause between deltas (ms). */
  chunkDelayMs?: number;
  /** Default pause before each step (ms). */
  stepDelayMs?: number;
  /** Reply to non-agent auxiliary requests (e.g. session title generation). */
  title?: string;
  /** Custom provider id (default "mock"). */
  providerID?: string;
  /** Custom model id (default "scripted"). */
  modelID?: string;
}

export interface MockModelRequestRecord {
  model: string;
  messages: unknown[];
  tools: string[];
  stream: boolean;
  /** A tools-less call (title generation etc.) — does not consume a script turn. */
  auxiliary: boolean;
}

export interface MockModelServer {
  /** Base URL of the OpenAI-compatible API, e.g. http://127.0.0.1:1234/v1 */
  url: string;
  port: number;
  providerID: string;
  modelID: string;
  /** providerID/modelID, the engine config `model` string. */
  model: string;
  /** Config fragment (`provider: { <id>: {...} }`) for the isolated engine. */
  providerConfig(): Record<string, unknown>;
  /** Requests seen so far, in order (claims/assertions only). */
  requests(): MockModelRequestRecord[];
  stop(): void;
}

const DEFAULT_CHUNK_SIZE = 8;
const DEFAULT_CHUNK_DELAY_MS = 12;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function splitChunks(text: string, size: number): string[] {
  const n = Math.max(1, Math.floor(size) || 1);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
}

const encoder = new TextEncoder();

/**
 * Config helper: a custom OpenAI-compatible provider pointing at `baseURL`
 * (`provider: { <id>: { npm, options: { baseURL, apiKey }, models } }`).
 */
export function mockProviderConfig(
  baseURL: string,
  providerID = "mock",
  modelID = "scripted",
): Record<string, unknown> {
  return {
    provider: {
      [providerID]: {
        name: "Testkit Mock Model",
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: baseURL.replace(/\/+$/, ""),
          apiKey: "testkit-mock-key",
        },
        models: {
          [modelID]: {
            name: "Scripted Mock Model",
            reasoning: true,
            tool_call: true,
            interleaved: { field: "reasoning_content" },
            limit: { context: 128_000, output: 8_192 },
            options: {},
          },
        },
      },
    },
  };
}

export function startMockModel(
  script: MockModelScript,
  opts: { port?: number } = {},
): MockModelServer {
  const providerID = script.providerID ?? "mock";
  const modelID = script.modelID ?? "scripted";
  const requests: MockModelRequestRecord[] = [];
  const turns = script.turns ?? [];
  const defaultChunkSize = script.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const defaultChunkDelayMs = script.chunkDelayMs ?? DEFAULT_CHUNK_DELAY_MS;
  const defaultStepDelayMs = script.stepDelayMs ?? 0;
  const title = script.title ?? "Scripted mock session";
  let turnIndex = 0;

  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = "";

  async function handleChatCompletion(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as {
      model?: unknown;
      messages?: unknown;
      tools?: unknown;
      stream?: unknown;
    };
    const requestIndex = requests.length;
    const model = typeof body.model === "string" ? body.model : `${providerID}/${modelID}`;
    const toolNames = Array.isArray(body.tools)
      ? body.tools
          .map((t) => {
            const fn = (t as { function?: { name?: unknown }; name?: unknown }).function;
            const n = fn?.name ?? (t as { name?: unknown }).name;
            return typeof n === "string" ? n : "";
          })
          .filter(Boolean)
      : [];
    // The engine also calls the model for side jobs (session titles) with no
    // tools advertised; those must not consume a scripted agent turn.
    const auxiliary = toolNames.length === 0;
    requests.push({
      model,
      messages: Array.isArray(body.messages) ? body.messages : [],
      tools: toolNames,
      stream: body.stream === true,
      auxiliary,
    });

    const turn = auxiliary
      ? [{ text: title, chunkSize: 64, chunkDelayMs: 0 }]
      : turns.length > 0
        ? turns[Math.min(turnIndex++, turns.length - 1)]!
        : [];
    const id = `chatcmpl-mock-${requestIndex + 1}`;
    const created = Math.floor(Date.now() / 1000);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const signal = req.signal;
        const onAbort = () => {
          closed = true;
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const send = (payload: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            closed = true;
          }
        };
        const delta = (d: Record<string, unknown>, finish: string | null = null) => {
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: d, finish_reason: finish }],
          });
        };

        try {
          delta({ role: "assistant", content: "" });
          let toolIndex = 0;
          let hasToolCall = false;
          let completionText = "";
          let completionReasoning = "";

          for (const step of turn) {
            if (closed) return;
            const stepDelay = step.delay ?? defaultStepDelayMs;
            await abortableSleep(stepDelay, signal);
            if (closed) return;

            if (step.reasoning) {
              const chunks = splitChunks(step.reasoning, step.chunkSize ?? defaultChunkSize);
              for (const chunk of chunks) {
                if (closed) return;
                completionReasoning += chunk;
                delta({ reasoning_content: chunk, reasoning: chunk });
                await abortableSleep(step.chunkDelayMs ?? defaultChunkDelayMs, signal);
              }
            }

            if (step.text) {
              const chunks = splitChunks(step.text, step.chunkSize ?? defaultChunkSize);
              for (const chunk of chunks) {
                if (closed) return;
                completionText += chunk;
                delta({ content: chunk });
                await abortableSleep(step.chunkDelayMs ?? defaultChunkDelayMs, signal);
              }
            }

            if (step.tool) {
              hasToolCall = true;
              const index = toolIndex++;
              const callID = step.tool.id ?? `call_${requestIndex}_${index}`;
              const argsText = JSON.stringify(step.tool.args ?? {});
              delta({
                tool_calls: [
                  {
                    index,
                    id: callID,
                    type: "function",
                    function: { name: step.tool.name, arguments: "" },
                  },
                ],
              });
              const chunks = splitChunks(argsText, step.tool.chunkSize ?? defaultChunkSize);
              for (const chunk of chunks) {
                if (closed) return;
                delta({ tool_calls: [{ index, function: { arguments: chunk } }] });
                await abortableSleep(step.tool.chunkDelayMs ?? defaultChunkDelayMs, signal);
              }
            }
          }

          if (closed) return;
          const finish = hasToolCall ? "tool_calls" : "stop";
          const promptTokens = 100;
          const completionTokens = Math.max(
            1,
            Math.ceil((completionText.length + completionReasoning.length) / 4),
          );
          send({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: finish }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          });
          if (!closed) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch (err) {
          if (!closed) {
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { content: `mock model error: ${err instanceof Error ? err.message : String(err)}` },
                  finish_reason: "stop",
                },
              ],
            });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
        } finally {
          signal?.removeEventListener("abort", onAbort);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }

  server = Bun.serve({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        return handleChatCompletion(req);
      }
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        return Response.json({
          object: "list",
          data: [{ id: `${providerID}/${modelID}`, object: "model", owned_by: providerID }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const port = server.port;
  if (typeof port !== "number" || port <= 0) {
    server.stop(true);
    throw new Error("[mock-model] server did not bind a loopback port");
  }
  baseUrl = `http://127.0.0.1:${port}/v1`;

  return {
    url: baseUrl,
    port,
    providerID,
    modelID,
    model: `${providerID}/${modelID}`,
    providerConfig: () => mockProviderConfig(baseUrl, providerID, modelID),
    requests: () => [...requests],
    stop: () => server.stop(true),
  };
}
