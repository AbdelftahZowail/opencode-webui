/** Shared HTTP/cancel errors for the move modules. */
export class MoveHttpError extends Error {
  status: number;
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export class MoveCancelledError extends Error {
  constructor() {
    super("move cancelled");
  }
}

/** A deliberate refusal before/during transfer (shown as refused, not an error). */
export class MoveRefusalError extends Error {}

/** Best-effort classification for failure messages from a peer/destination handler. */
export function isMoveRefusalMessage(message: string): boolean {
  return /cannot carry|refus|already has|already exists|already planned|does not match|escapes|unsafe|invalid|protocol version mismatch|not enough disk space|changed during|no longer|is not marked|unsupported|required|not allowed/i.test(
    message,
  );
}
