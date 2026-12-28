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
