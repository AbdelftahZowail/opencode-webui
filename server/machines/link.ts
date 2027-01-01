/**
 * Multiplexed link protocol: JSON text frames are control messages and binary
 * frames are [uint32 stream id][payload <= 64 KB]. Each side opens streams on
 * its own id parity (dialer odd, acceptor even). HTTP and WebSocket streams
 * share one link; per-stream credit (1 MB window) bounds buffering.
 */

import {
  DEAD_AFTER_MS,
  MAX_BINARY_PAYLOAD,
  MAX_CONTROL_BYTES,
  MAX_STREAMS,
  MAX_STREAM_QUEUE_CHUNKS,
  MAX_WS_MESSAGE_BYTES,
  MAX_WS_QUEUE_BYTES,
  MAX_WS_QUEUE_EVENTS,
  MAX_WS_TEXT_BYTES,
  PING_INTERVAL_MS,
  STREAM_RESERVE,
  STREAM_WINDOW,
} from "./constants";

export interface LinkSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface WsHandlers {
  onText: (text: string) => void;
  onBinary: (data: Uint8Array) => void;
  onClose: (code: number, reason: string) => void;
}

export interface WsConn {
  sendText: (text: string) => void;
  sendBinary: (data: Uint8Array) => void;
  close: (code?: number, reason?: string) => void;
}

export interface OpenWsResult extends WsConn {}

export interface IncomingWsRequest {
  path: string;
  headers: Record<string, string>;
  target?: string;
  /** Machine id authenticated by this link for the incoming stream. */
  peerId: string;
  /** Explicit marker that this stream was relayed. */
  relayed?: boolean;
  /** Original sender stated by a relay, if this stream was relayed. */
  relayedFrom?: string;
  accept: (handlers: WsHandlers) => WsConn;
  reject: (status: number, error: string) => void;
}

export interface OpenHttpOptions {
  target?: string;
  /** Explicit relay marker; set automatically when relayedFrom is present. */
  relayed?: boolean;
  /** Original sender id to state when relaying this request to a direct peer. */
  relayedFrom?: string;
  /** Relay assertion that every hop of this relayed request is encrypted. */
  everyHopEncrypted?: boolean;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
}

export interface OpenHttpResult {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: ReadableStream<Uint8Array>;
  cancel: () => void;
}

export interface IncomingHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  target?: string;
  /** Machine id authenticated by this link for the incoming request. */
  peerId: string;
  /** Explicit marker that this request was relayed. */
  relayed?: boolean;
  /** Original sender stated by a relay, if this request was relayed. */
  relayedFrom?: string;
  /** Relay assertion that every hop of this relayed request is encrypted. */
  everyHopEncrypted?: boolean;
  body: ReadableStream<Uint8Array>;
  signal: AbortSignal;
  respond: (status: number, statusText: string, headers: Array<[string, string]>, body?: ReadableStream<Uint8Array> | null) => void;
  respondJson: (status: number, data: unknown) => void;
}

export interface LinkHandlers {
  onClosed: (link: Link) => void;
  onHttpRequest: (link: Link, req: IncomingHttpRequest) => void;
  onWsOpen: (link: Link, req: IncomingWsRequest) => void;
  onControl: (link: Link, msg: Record<string, unknown>) => void;
}

export interface LinkOptions {
  /** client = dialing side (odd stream ids), server = accepting side (even). */
  role: "client" | "server";
  peerId: string;
  socket: LinkSocket;
  handlers: LinkHandlers;
  /** Authenticated transport classification stored on this connection. */
  encrypted?: boolean;
  /** Shared-secret generation this link authenticated with. */
  secretTag?: string;
}

class FlowReceiver {
  readonly stream: ReadableStream<Uint8Array>;
  private chunks: Uint8Array[] = [];
  private buffered = 0;
  private ended = false;
  private error: Error | null = null;
  private closed = false;
  private wakePull: (() => void) | null = null;

  constructor(
    private readonly sendCredit: (bytes: number) => void,
    private readonly onCancel: () => void,
  ) {
    this.stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          if (this.closed) return;
          const chunk = this.chunks.shift();
          if (chunk) {
            this.buffered -= chunk.byteLength;
            controller.enqueue(chunk);
            this.sendCredit(chunk.byteLength);
            return;
          }
          if (this.error) {
            controller.error(this.error);
            return;
          }
          if (this.ended) {
            controller.close();
            return;
          }
          await new Promise<void>((resolve) => {
            this.wakePull = resolve;
          });
        }
      },
      cancel: () => {
        if (this.closed) return;
        this.closed = true;
        this.wake();
        this.onCancel();
      },
    });
  }

  /** Buffer one chunk; false when it would exceed the advertised window. */
  push(chunk: Uint8Array): boolean {
    if (this.closed || this.ended) return true;
    if (this.chunks.length >= MAX_STREAM_QUEUE_CHUNKS || this.buffered + chunk.byteLength > STREAM_WINDOW) {
      this.chunks = [];
      this.buffered = 0;
      this.end();
      return false;
    }
    this.chunks.push(chunk);
    this.buffered += chunk.byteLength;
    this.wake();
    return true;
  }

  end(): void {
    if (this.closed || this.ended) return;
    this.ended = true;
    this.wake();
  }

  fail(err: Error): void {
    if (this.closed) return;
    this.error = err;
    this.wake();
  }

  cancelLocal(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const wake = this.wakePull;
    this.wakePull = null;
    wake?.();
  }
}

interface HttpStream {
  kind: "http";
  sid: number;
  role: "requester" | "responder";
  recv: FlowReceiver;
  recvEnded: boolean;
  sendCredit: number;
  sendWaiters: Array<(granted: boolean) => void>;
  sendCanceled: boolean;
  sendDone: boolean;
  abort: AbortController;
  responseSettled: boolean;
  responseResolve?: (res: OpenHttpResult) => void;
  responseReject?: (err: Error) => void;
  sendReader?: ReadableStreamDefaultReader<Uint8Array>;
  signalCleanup?: () => void;
  removed: boolean;
}

interface WsStream {
  kind: "ws";
  sid: number;
  role: "requester" | "responder";
  path: string;
  headers: Record<string, string>;
  target?: string;
  handlers?: WsHandlers;
  accepted: boolean;
  opened: boolean;
  queued: Array<{ kind: "text"; text: string } | { kind: "binary"; bytes: Uint8Array } | { kind: "close"; code: number; reason: string }>;
  queuedBytes: number;
  pendingBin: { expected: number; chunks: Uint8Array[]; received: number } | null;
  openResolve?: () => void;
  openReject?: (err: Error) => void;
  removed: boolean;
}

type StreamState = HttpStream | WsStream;

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export class Link {
  readonly peerId: string;
  readonly role: "client" | "server";
  /** Transport classification authenticated for this specific link. */
  readonly encrypted: boolean;
  /** Shared-secret generation authenticated for this specific link. */
  readonly secretTag: string;
  private readonly socket: LinkSocket;
  private readonly handlers: LinkHandlers;
  private readonly streams = new Map<number, StreamState>();
  private nextSid: number;
  private opened = false;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private lastRxAt = Date.now();
  private lastPingAt = Date.now();
  private pingSentAt = 0;
  private rttMs: number | null = null;
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;

  constructor(opts: LinkOptions) {
    this.role = opts.role;
    this.peerId = opts.peerId;
    this.encrypted = opts.encrypted === true;
    this.secretTag = opts.secretTag ?? "";
    this.socket = opts.socket;
    this.handlers = opts.handlers;
    this.nextSid = opts.role === "client" ? 1 : 2;
    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  whenClosed(): Promise<void> {
    return this.closedPromise;
  }

  get isOpen(): boolean {
    return this.opened;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  /** Latest ping round-trip estimate, null until the first pong arrives. */
  get latencyMs(): number | null {
    return this.rttMs;
  }

  start(): void {
    if (this.opened) return;
    this.opened = true;
    this.lastRxAt = Date.now();
    this.lastPingAt = this.lastRxAt;
    this.pingSentAt = this.lastPingAt;
    this.sendControl({ t: "ping" });
    this.keepalive = setInterval(() => {
      if (!this.opened) return;
      const now = Date.now();
      if (now - this.lastRxAt > DEAD_AFTER_MS) {
        this.shutdown(4000, "link timeout");
        this.safeClose(4000, "link timeout");
        return;
      }
      if (now - this.lastPingAt >= PING_INTERVAL_MS) {
        this.lastPingAt = now;
        this.pingSentAt = now;
        this.sendControl({ t: "ping" });
      }
    }, 5_000);
    this.keepalive.unref?.();
  }

  sendControl(msg: Record<string, unknown>): void {
    if (!this.opened) return;
    let text: string;
    try {
      text = JSON.stringify(msg);
    } catch {
      return;
    }
    if (Buffer.byteLength(text, "utf8") > MAX_CONTROL_BYTES) {
      this.failLink("control frame too large");
      return;
    }
    this.sendRaw(text);
  }

  private sendRaw(data: string | Uint8Array): void {
    if (!this.opened) return;
    try {
      this.socket.send(data);
    } catch {
      /* socket already closed; shutdown arrives via close event */
    }
  }

  private sendBinaryFrame(sid: number, payload: Uint8Array): void {
    if (payload.byteLength > MAX_BINARY_PAYLOAD) {
      this.failLink("binary frame exceeds 64 KB");
      return;
    }
    const frame = new Uint8Array(4 + payload.byteLength);
    new DataView(frame.buffer).setUint32(0, sid, false);
    frame.set(payload, 4);
    this.sendRaw(frame);
  }

  private failLink(reason: string): void {
    this.shutdown(1009, reason);
    this.safeClose(1009, reason);
  }

  private safeClose(code?: number, reason?: string): void {
    try {
      this.socket.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  close(code = 1000, reason = ""): void {
    if (!this.opened) return;
    this.shutdown(code, reason);
    this.safeClose(code, reason);
  }

  /** Called by the transport when the underlying socket closes. */
  handleSocketClose(): void {
    if (!this.opened) return;
    this.shutdown(1006, "socket closed");
  }

  private shutdown(code: number, reason: string): void {
    if (!this.opened) return;
    this.opened = false;
    if (this.keepalive) {
      clearInterval(this.keepalive);
      this.keepalive = null;
    }
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of streams) {
      stream.removed = true;
      if (stream.kind === "http") {
        this.abortHttpStream(stream, code === 1006 ? new Error("machine link closed") : new Error(reason || "canceled"));
      } else {
        this.abortWsStream(stream, code === 1006 ? 1006 : 1001, reason || "link closed");
      }
    }
    this.resolveClosed();
    this.handlers.onClosed(this);
  }

  handleMessage(data: unknown): void {
    if (!this.opened) return;
    this.lastRxAt = Date.now();
    if (typeof data === "string") {
      if (Buffer.byteLength(data, "utf8") > MAX_CONTROL_BYTES) {
        this.failLink("control frame too large");
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
      this.handleControl(msg as Record<string, unknown>);
      return;
    }
    const bytes = toBytes(data);
    if (!bytes) return;
    if (bytes.byteLength < 4) {
      this.failLink("truncated binary frame");
      return;
    }
    const sid = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
    const payloadLen = bytes.byteLength - 4;
    if (payloadLen > MAX_BINARY_PAYLOAD) {
      this.failLink("binary frame exceeds 64 KB");
      return;
    }
    const payload = bytes.slice(4);
    const stream = this.streams.get(sid);
    if (!stream) return;
    if (stream.kind === "http") {
      if (!stream.recv.push(payload)) {
        stream.recv.fail(new Error("flow window exceeded"));
        queueMicrotask(() => {
          if (!stream.removed) this.cancelHttpStream(stream, true, "flow window exceeded");
        });
      }
    } else {
      this.handleWsBinary(stream, payload);
    }
  }

  private handleControl(msg: Record<string, unknown>): void {
    const t = msg.t;
    if (typeof t !== "string") return;
    if (t === "ping") {
      this.sendControl({ t: "pong" });
      return;
    }
    if (t === "pong") {
      if (this.pingSentAt > 0) {
        const sample = Math.max(0, Date.now() - this.pingSentAt);
        this.rttMs = this.rttMs === null ? sample : Math.round(this.rttMs * 0.7 + sample * 0.3);
        this.pingSentAt = 0;
      }
      return;
    }
    if (t === "flow") {
      const bytes = msg.bytes;
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0) return;
      const stream = this.streamBySid(msg.sid);
      if (!stream || stream.kind !== "http") return;
      stream.sendCredit = Math.min(STREAM_WINDOW * 2, stream.sendCredit + bytes);
      if (stream.sendCredit > 0) this.wakeSendWaiters(stream, true);
      return;
    }
    if (t === "http.req") {
      this.onIncomingHttp(msg);
      return;
    }
    if (t === "http.res") {
      this.onIncomingHttpResponse(msg);
      return;
    }
    if (t === "http.end") {
      this.onHttpEnd(msg);
      return;
    }
    if (t === "http.cancel") {
      this.onRemoteHttpCancel(msg);
      return;
    }
    if (t === "ws.open") {
      this.onIncomingWsOpen(msg);
      return;
    }
    if (t === "ws.open.ok") {
      this.onWsOpenOk(msg);
      return;
    }
    if (t === "ws.open.err") {
      this.onWsOpenErr(msg);
      return;
    }
    if (t === "ws.text") {
      this.onWsText(msg);
      return;
    }
    if (t === "ws.bin") {
      this.onWsBinHeader(msg);
      return;
    }
    if (t === "ws.close") {
      this.onWsRemoteClose(msg);
      return;
    }
    this.handlers.onControl(this, msg);
  }

  private ownParity(): number {
    return this.role === "client" ? 1 : 0;
  }

  private isPeerSid(sid: unknown): sid is number {
    return (
      typeof sid === "number" &&
      Number.isInteger(sid) &&
      sid > 0 &&
      sid <= 0xffffffff &&
      (sid & 1) !== this.ownParity()
    );
  }

  private streamBySid(sid: unknown): StreamState | undefined {
    if (typeof sid !== "number" || !Number.isInteger(sid) || sid <= 0 || sid > 0xffffffff) return undefined;
    return this.streams.get(sid);
  }

  private hasStreamCapacity(origin: "local" | "peer"): boolean {
    if (this.streams.size >= MAX_STREAMS) return false;
    const parity = origin === "local" ? this.ownParity() : 1 - this.ownParity();
    let count = 0;
    for (const stream of this.streams.values()) {
      if ((stream.sid & 1) === parity) count++;
    }
    return count < MAX_STREAMS - STREAM_RESERVE;
  }

  private allocSid(): number | null {
    if (!this.hasStreamCapacity("local")) return null;
    for (let tries = 0; tries < MAX_STREAMS; tries++) {
      const sid = this.nextSid & 0xffffffff;
      this.nextSid = (this.nextSid + 2) & 0xffffffff;
      if (this.nextSid === 0) this.nextSid = this.role === "client" ? 1 : 2;
      if (sid > 0 && !this.streams.has(sid)) return sid;
    }
    return null;
  }

  private makeHttpStream(sid: number, role: "requester" | "responder"): HttpStream {
    let stream!: HttpStream;
    const recv = new FlowReceiver(
      (bytes) => {
        if (!stream.removed && this.opened) this.sendControl({ t: "flow", sid, bytes });
      },
      () => {
        if (!stream.removed) this.cancelHttpStream(stream, true);
      },
    );
    stream = {
      kind: "http",
      sid,
      role,
      recv,
      recvEnded: false,
      sendCredit: STREAM_WINDOW,
      sendWaiters: [],
      sendCanceled: false,
      sendDone: false,
      abort: new AbortController(),
      responseSettled: false,
      removed: false,
    };
    return stream;
  }

  private wakeSendWaiters(stream: HttpStream, granted: boolean): void {
    const waiters = stream.sendWaiters;
    stream.sendWaiters = [];
    for (const w of waiters) w(granted);
  }

  private waitForCredit(stream: HttpStream): Promise<boolean> {
    if (stream.sendCanceled || stream.removed || !this.opened) return Promise.resolve(false);
    if (stream.sendCredit > 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      stream.sendWaiters.push((granted) => {
        resolve(granted && stream.sendCredit > 0 && !stream.sendCanceled && !stream.removed && this.opened);
      });
    });
  }

  private maybeCleanupHttp(stream: HttpStream): void {
    if (stream.removed) return;
    if (stream.sendDone && stream.recvEnded) {
      stream.removed = true;
      stream.signalCleanup?.();
      this.streams.delete(stream.sid);
    }
  }

  private sendHttpEnd(stream: HttpStream): void {
    if (stream.removed || stream.sendDone) return;
    this.sendControl({ t: "http.end", sid: stream.sid });
    stream.sendDone = true;
    this.maybeCleanupHttp(stream);
  }

  private startHttpBody(stream: HttpStream, body: ReadableStream<Uint8Array> | null | undefined): void {
    if (!body) {
      this.sendHttpEnd(stream);
      return;
    }
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      reader = body.getReader();
    } catch {
      this.sendHttpEnd(stream);
      return;
    }
    stream.sendReader = reader;
    void (async () => {
      try {
        for (;;) {
          if (stream.sendCanceled || stream.removed || !this.opened) {
            await reader.cancel().catch(() => undefined);
            return;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          let offset = 0;
          while (offset < value.byteLength) {
            if (stream.sendCanceled || stream.removed || !this.opened) {
              await reader.cancel().catch(() => undefined);
              return;
            }
            const granted = await this.waitForCredit(stream);
            if (!granted) {
              await reader.cancel().catch(() => undefined);
              return;
            }
            const n = Math.min(stream.sendCredit, MAX_BINARY_PAYLOAD, value.byteLength - offset);
            this.sendBinaryFrame(stream.sid, value.subarray(offset, offset + n));
            stream.sendCredit -= n;
            offset += n;
          }
        }
        if (!stream.sendCanceled && !stream.removed) this.sendHttpEnd(stream);
      } catch {
        if (!stream.removed && !stream.sendCanceled) this.cancelHttpStream(stream, true);
      }
    })();
  }

  private abortHttpStream(stream: HttpStream, err: Error): void {
    stream.signalCleanup?.();
    if (!stream.sendCanceled) {
      stream.sendCanceled = true;
      this.wakeSendWaiters(stream, false);
      stream.sendReader?.cancel().catch(() => undefined);
    }
    if (!stream.abort.signal.aborted) stream.abort.abort();
    stream.recv.fail(err);
    if (stream.role === "requester" && !stream.responseSettled) {
      stream.responseSettled = true;
      stream.responseReject?.(err);
    }
  }

  private cancelHttpStream(stream: HttpStream, sendCancel: boolean, reason = "canceled"): void {
    if (stream.removed) return;
    stream.removed = true;
    if (sendCancel && this.opened) this.sendControl({ t: "http.cancel", sid: stream.sid });
    this.streams.delete(stream.sid);
    stream.signalCleanup?.();
    if (!stream.sendCanceled) {
      stream.sendCanceled = true;
      this.wakeSendWaiters(stream, false);
      stream.sendReader?.cancel().catch(() => undefined);
    }
    if (!stream.abort.signal.aborted) stream.abort.abort();
    stream.recv.fail(new Error(reason));
    if (stream.role === "requester" && !stream.responseSettled) {
      stream.responseSettled = true;
      stream.responseReject?.(new Error(reason));
    }
  }

  private onIncomingHttp(msg: Record<string, unknown>): void {
    const sid = msg.sid;
    const method = msg.method;
    const path = msg.path;
    if (typeof method !== "string" || typeof path !== "string") return;
    if (!this.isPeerSid(sid) || this.streams.has(sid)) {
      this.failLink("invalid stream id");
      return;
    }
    const headers = sanitizeHeaderRecord(msg.headers);
    const target = typeof msg.target === "string" && msg.target.length > 0 ? msg.target : undefined;
    const relayed = msg.relayed === true;
    const relayedFrom =
      relayed && typeof msg.from === "string" && msg.from.length > 0 && msg.from.length <= 64
        ? msg.from
        : undefined;
    const everyHopEncrypted = relayed && msg.everyHopEncrypted === true;
    if (!this.hasStreamCapacity("peer")) {
      this.sendImmediateError(sid, 503, "stream limit reached");
      return;
    }
    const stream = this.makeHttpStream(sid, "responder");
    this.streams.set(sid, stream);
    const req: IncomingHttpRequest = {
      method,
      path,
      headers,
      target,
      peerId: this.peerId,
      ...(relayed ? { relayed: true } : {}),
      ...(relayedFrom ? { relayedFrom } : {}),
      ...(everyHopEncrypted ? { everyHopEncrypted: true } : {}),
      body: stream.recv.stream,
      signal: stream.abort.signal,
      respond: (status, statusText, responseHeaders, body) => {
        if (stream.removed) return;
        this.sendControl({
          t: "http.res",
          sid: stream.sid,
          status,
          statusText,
          headers: responseHeaders.map(([k, v]) => [k, String(v)]),
        });
        this.startHttpBody(stream, body ?? null);
      },
      respondJson: (status, data) => {
        if (stream.removed) return;
        const bytes = new TextEncoder().encode(JSON.stringify(data));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
        this.sendControl({
          t: "http.res",
          sid: stream.sid,
          status,
          statusText: "",
          headers: [["content-type", "application/json"]],
        });
        this.startHttpBody(stream, body);
      },
    };
    this.handlers.onHttpRequest(this, req);
  }

  private sendImmediateError(sid: number, status: number, message: string): void {
    const bytes = new TextEncoder().encode(JSON.stringify({ error: message }));
    this.sendControl({ t: "http.res", sid, status, statusText: "", headers: [["content-type", "application/json"]] });
    this.sendBinaryFrame(sid, bytes);
    this.sendControl({ t: "http.end", sid });
  }

  private onIncomingHttpResponse(msg: Record<string, unknown>): void {
    const sid = msg.sid;
    if (typeof sid !== "number") return;
    const stream = this.streams.get(sid);
    if (!stream || stream.kind !== "http" || stream.role !== "requester") return;
    if (stream.responseSettled) return;
    const status = typeof msg.status === "number" ? msg.status : 502;
    const statusText = typeof msg.statusText === "string" ? msg.statusText : "";
    const headers = sanitizeHeaderEntries(msg.headers);
    stream.responseSettled = true;
    stream.responseResolve?.({
      status,
      statusText,
      headers,
      body: stream.recv.stream,
      cancel: () => this.cancelHttpStream(stream, true),
    });
  }

  private onHttpEnd(msg: Record<string, unknown>): void {
    const sid = msg.sid;
    if (typeof sid !== "number") return;
    const stream = this.streams.get(sid);
    if (!stream || stream.kind !== "http") return;
    stream.recvEnded = true;
    stream.recv.end();
    if (stream.role === "requester" && !stream.sendDone && !stream.sendCanceled) {
      // Responder finished before consuming the whole request body: stop
      // uploading and release the sender.
      stream.sendCanceled = true;
      this.wakeSendWaiters(stream, false);
      stream.sendReader?.cancel().catch(() => undefined);
      if (!stream.abort.signal.aborted) stream.abort.abort();
      if (this.opened && !stream.removed) this.sendControl({ t: "http.cancel", sid });
      stream.sendDone = true;
    }
    this.maybeCleanupHttp(stream);
  }

  private onRemoteHttpCancel(msg: Record<string, unknown>): void {
    const sid = msg.sid;
    if (typeof sid !== "number") return;
    const stream = this.streams.get(sid);
    if (!stream || stream.kind !== "http") return;
    const err = new Error("canceled by peer");
    stream.removed = true;
    this.streams.delete(sid);
    stream.signalCleanup?.();
    this.abortHttpStream(stream, err);
  }

  openHttp(opts: OpenHttpOptions): Promise<OpenHttpResult> {
    if (!this.opened) return Promise.reject(new Error("machine link is closed"));
    const sid = this.allocSid();
    if (sid === null) return Promise.reject(new Error("machine link stream limit reached"));
    const stream = this.makeHttpStream(sid, "requester");
    this.streams.set(sid, stream);
    return new Promise<OpenHttpResult>((resolve, reject) => {
      stream.responseResolve = resolve;
      stream.responseReject = reject;
      const relayed = opts.relayed === true || (typeof opts.relayedFrom === "string" && opts.relayedFrom.length > 0);
      this.sendControl({
        t: "http.req",
        sid,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
        ...(opts.target ? { target: opts.target } : {}),
        ...(relayed ? { relayed: true } : {}),
        ...(relayed && opts.relayedFrom ? { from: opts.relayedFrom } : {}),
        ...(relayed && opts.everyHopEncrypted === true ? { everyHopEncrypted: true } : {}),
      });
      if (opts.signal) {
        const onAbort = () => this.cancelHttpStream(stream, true, "aborted");
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
        stream.signalCleanup = () => opts.signal!.removeEventListener("abort", onAbort);
      }
      this.startHttpBody(stream, opts.body ?? null);
    });
  }

  // ---- WebSocket streams ---------------------------------------------------

  private makeWsStream(sid: number, role: "requester" | "responder", path: string, headers: Record<string, string>, target?: string): WsStream {
    return {
      kind: "ws",
      sid,
      role,
      path,
      headers,
      target,
      accepted: false,
      opened: false,
      queued: [],
      queuedBytes: 0,
      pendingBin: null,
      removed: false,
    };
  }

  private queueWsEvent(
    stream: WsStream,
    event: { kind: "text"; text: string } | { kind: "binary"; bytes: Uint8Array } | { kind: "close"; code: number; reason: string },
  ): void {
    const size =
      event.kind === "text"
        ? Buffer.byteLength(event.text, "utf8")
        : event.kind === "binary"
          ? event.bytes.byteLength
          : 0;
    if (stream.queued.length >= MAX_WS_QUEUE_EVENTS || stream.queuedBytes + size > MAX_WS_QUEUE_BYTES) {
      this.wsCloseLocal(stream, 1009, "queue limit exceeded");
      return;
    }
    stream.queued.push(event);
    stream.queuedBytes += size;
  }

  private dispatchWs(stream: WsStream, event: { kind: "text"; text: string } | { kind: "binary"; bytes: Uint8Array } | { kind: "close"; code: number; reason: string }): void {
    if (!stream.handlers) {
      this.queueWsEvent(stream, event);
      return;
    }
    if (event.kind === "text") stream.handlers.onText(event.text);
    else if (event.kind === "binary") stream.handlers.onBinary(event.bytes);
    else stream.handlers.onClose(event.code, event.reason);
  }

  private wsSendText(stream: WsStream, text: string): void {
    if (stream.removed || !this.opened) return;
    if (Buffer.byteLength(text, "utf8") > MAX_WS_TEXT_BYTES) {
      this.wsCloseLocal(stream, 1009, "message too large");
      return;
    }
    this.sendControl({ t: "ws.text", sid: stream.sid, data: text });
  }

  private wsSendBinary(stream: WsStream, data: Uint8Array): void {
    if (stream.removed || !this.opened) return;
    if (data.byteLength > MAX_WS_MESSAGE_BYTES) {
      this.wsCloseLocal(stream, 1009, "message too large");
      return;
    }
    this.sendControl({ t: "ws.bin", sid: stream.sid, len: data.byteLength });
    for (let off = 0; off < data.byteLength; off += MAX_BINARY_PAYLOAD) {
      this.sendBinaryFrame(stream.sid, data.subarray(off, Math.min(data.byteLength, off + MAX_BINARY_PAYLOAD)));
    }
  }

  private wsCloseLocal(stream: WsStream, code = 1000, reason = ""): void {
    if (stream.removed) return;
    stream.removed = true;
    stream.queued = [];
    stream.queuedBytes = 0;
    this.streams.delete(stream.sid);
    if (this.opened) this.sendControl({ t: "ws.close", sid: stream.sid, code, reason });
  }

  openWs(
    target: string | undefined,
    path: string,
    headers: Record<string, string>,
    handlers: WsHandlers,
    opts?: { relayed?: boolean; relayedFrom?: string },
  ): Promise<OpenWsResult> {
    if (!this.opened) return Promise.reject(new Error("machine link is closed"));
    const sid = this.allocSid();
    if (sid === null) return Promise.reject(new Error("machine link stream limit reached"));
    const stream = this.makeWsStream(sid, "requester", path, headers, target);
    stream.handlers = handlers;
    this.streams.set(sid, stream);
    const relayed = opts?.relayed === true || (typeof opts?.relayedFrom === "string" && opts.relayedFrom.length > 0);
    return new Promise<OpenWsResult>((resolve, reject) => {
      stream.openResolve = () => {
        stream.opened = true;
        resolve({
          sendText: (text) => this.wsSendText(stream, text),
          sendBinary: (data) => this.wsSendBinary(stream, data),
          close: (code, reason) => this.wsCloseLocal(stream, code, reason),
        });
      };
      stream.openReject = (err) => reject(err);
      this.sendControl({
        t: "ws.open",
        sid,
        path,
        headers,
        ...(target ? { target } : {}),
        ...(relayed ? { relayed: true } : {}),
        ...(relayed && opts?.relayedFrom ? { from: opts.relayedFrom } : {}),
      });
    });
  }

  private onIncomingWsOpen(msg: Record<string, unknown>): void {
    const sid = msg.sid;
    const path = msg.path;
    if (typeof path !== "string") return;
    if (!this.isPeerSid(sid) || this.streams.has(sid)) {
      this.failLink("invalid stream id");
      return;
    }
    if (!this.hasStreamCapacity("peer")) {
      this.sendControl({ t: "ws.open.err", sid, status: 503, error: "stream limit reached" });
      return;
    }
    const headers = sanitizeHeaderRecord(msg.headers);
    const target = typeof msg.target === "string" && msg.target.length > 0 ? msg.target : undefined;
    const relayed = msg.relayed === true;
    const relayedFrom =
      relayed && typeof msg.from === "string" && msg.from.length > 0 && msg.from.length <= 64
        ? msg.from
        : undefined;
    const stream = this.makeWsStream(sid, "responder", path, headers, target);
    this.streams.set(sid, stream);
    const req: IncomingWsRequest = {
      path,
      headers,
      target,
      peerId: this.peerId,
      ...(relayed ? { relayed: true } : {}),
      ...(relayedFrom ? { relayedFrom } : {}),
      accept: (handlers) => {
        stream.handlers = handlers;
        stream.accepted = true;
        this.sendControl({ t: "ws.open.ok", sid });
        const queued = stream.queued.splice(0, stream.queued.length);
        stream.queuedBytes = 0;
        for (const ev of queued) this.dispatchWs(stream, ev);
        return {
          sendText: (text) => this.wsSendText(stream, text),
          sendBinary: (data) => this.wsSendBinary(stream, data),
          close: (code, reason) => this.wsCloseLocal(stream, code, reason),
        };
      },
      reject: (status, error) => {
        if (stream.removed) return;
        stream.removed = true;
        this.streams.delete(sid);
        this.sendControl({ t: "ws.open.err", sid, status, error });
      },
    };
    this.handlers.onWsOpen(this, req);
  }

  private onWsOpenOk(msg: Record<string, unknown>): void {
    const stream = this.streamBySid(msg.sid);
    if (!stream || stream.kind !== "ws" || stream.role !== "requester") return;
    stream.openResolve?.();
  }

  private onWsOpenErr(msg: Record<string, unknown>): void {
    const stream = this.streamBySid(msg.sid);
    if (!stream || stream.kind !== "ws" || stream.role !== "requester") return;
    stream.removed = true;
    this.streams.delete(stream.sid);
    const status = typeof msg.status === "number" ? msg.status : 502;
    const error = typeof msg.error === "string" ? msg.error : "websocket rejected";
    stream.openReject?.(new Error(`${status} ${error}`));
  }

  private onWsText(msg: Record<string, unknown>): void {
    const stream = this.streamBySid(msg.sid);
    if (!stream || stream.kind !== "ws") return;
    const text = typeof msg.data === "string" ? msg.data : "";
    if (Buffer.byteLength(text, "utf8") > MAX_WS_TEXT_BYTES) {
      this.wsCloseLocal(stream, 1009, "message too large");
      return;
    }
    if ((stream.opened || stream.role === "responder") && stream.handlers) {
      stream.handlers.onText(text);
    } else {
      this.queueWsEvent(stream, { kind: "text", text });
    }
  }

  private onWsBinHeader(msg: Record<string, unknown>): void {
    const stream = this.streamBySid(msg.sid);
    if (!stream || stream.kind !== "ws") return;
    const len = msg.len;
    if (typeof len !== "number" || !Number.isInteger(len) || len < 0 || len > MAX_WS_MESSAGE_BYTES) {
      this.wsCloseLocal(stream, 1009, "invalid binary message");
      return;
    }
    stream.pendingBin = { expected: len, chunks: [], received: 0 };
    if (len === 0) {
      stream.pendingBin = null;
      const bytes = new Uint8Array(0);
      if (stream.handlers) stream.handlers.onBinary(bytes);
      else this.queueWsEvent(stream, { kind: "binary", bytes });
    }
  }

  private handleWsBinary(stream: WsStream, payload: Uint8Array): void {
    const pending = stream.pendingBin;
    if (!pending) return;
    if (pending.chunks.length >= MAX_STREAM_QUEUE_CHUNKS) {
      stream.pendingBin = null;
      this.wsCloseLocal(stream, 1009, "binary message too fragmented");
      return;
    }
    pending.chunks.push(payload);
    pending.received += payload.byteLength;
    if (pending.received > pending.expected) {
      stream.pendingBin = null;
      this.wsCloseLocal(stream, 1009, "binary message overflow");
      return;
    }
    if (pending.received < pending.expected) return;
    const full = new Uint8Array(pending.received);
    let off = 0;
    for (const c of pending.chunks) {
      full.set(c, off);
      off += c.byteLength;
    }
    stream.pendingBin = null;
    const bytes = full.slice(0, pending.expected);
    if (stream.handlers) stream.handlers.onBinary(bytes);
    else this.queueWsEvent(stream, { kind: "binary", bytes });
  }

  private onWsRemoteClose(msg: Record<string, unknown>): void {
    const stream = this.streamBySid(msg.sid);
    if (!stream || stream.kind !== "ws") return;
    stream.removed = true;
    this.streams.delete(stream.sid);
    const code = typeof msg.code === "number" ? msg.code : 1000;
    const reason = typeof msg.reason === "string" ? msg.reason : "";
    if (stream.role === "requester" && !stream.opened) {
      stream.openReject?.(new Error(`websocket closed before open (${code})`));
      return;
    }
    if (stream.handlers) stream.handlers.onClose(code, reason);
    else this.queueWsEvent(stream, { kind: "close", code, reason });
  }

  private abortWsStream(stream: WsStream, code: number, reason: string): void {
    if (stream.role === "requester" && !stream.opened) {
      stream.openReject?.(new Error("machine link closed"));
      return;
    }
    stream.handlers?.onClose(code, reason);
  }
}

function sanitizeHeaderRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k.toLowerCase()] = v;
    else if (typeof v === "number") out[k.toLowerCase()] = String(v);
  }
  return out;
}

function sanitizeHeaderEntries(raw: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (Array.isArray(item) && item.length >= 2 && typeof item[0] === "string") {
      out.push([item[0], String(item[1])]);
    }
  }
  return out;
}

export type { HttpStream, WsStream };
