export const PROTOCOL_VERSION = 1;

export const MAX_BINARY_PAYLOAD = 64 * 1024;
export const MAX_CONTROL_BYTES = 1024 * 1024;
export const STREAM_WINDOW = 4 * 1024 * 1024;
export const MAX_STREAMS = 256;
/** Slots that stay available to each direction on a link. */
export const STREAM_RESERVE = 64;

export const PING_INTERVAL_MS = 25_000;
export const DEAD_AFTER_MS = 60_000;

export const MAX_WS_MESSAGE_BYTES = 1024 * 1024;
export const MAX_WS_TEXT_BYTES = 512 * 1024;
export const MAX_WS_QUEUE_BYTES = 1024 * 1024;
export const MAX_WS_QUEUE_EVENTS = 1024;
export const MAX_STREAM_QUEUE_CHUNKS = 8192;

export const INVITE_TTL_MS = 10 * 60_000;

export const REVOCATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
