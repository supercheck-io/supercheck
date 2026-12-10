export const AGENT_WORKERS_PENDING_MESSAGE =
  "Agent tests need updated workers, and some workers still run an older version. Try again after the worker update finishes.";

export type ExecutionQueueErrorCode =
  | "capacity_exceeded"
  | "capacity_unavailable"
  | "queue_unavailable"
  | "agent_workers_pending";

/**
 * Typed execution admission failure. Internal causes stay server-side while
 * API routes can map the stable code to an accurate, retryable response.
 */
export class ExecutionQueueError extends Error {
  constructor(
    public readonly code: ExecutionQueueErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ExecutionQueueError";
  }
}

export function isExecutionQueueError(
  error: unknown,
): error is ExecutionQueueError {
  return error instanceof ExecutionQueueError;
}

export function getExecutionQueueRunError(error: ExecutionQueueError): string {
  switch (error.code) {
    case "capacity_exceeded":
      return "Execution queue capacity reached";
    case "capacity_unavailable":
      return "Execution capacity service temporarily unavailable";
    case "queue_unavailable":
      return "Execution queue temporarily unavailable";
    case "agent_workers_pending":
      return AGENT_WORKERS_PENDING_MESSAGE;
  }
}

/** Run errors the queue-capacity code writes when it discards a queued run it can no longer read. */
export const QUEUED_RUN_LOST_MESSAGE = "The queued run payload was lost and the run was discarded";
export const QUEUED_RUN_UNREADABLE_MESSAGE = "The queued run could not be read and was discarded";
/** Stored when execution cannot be queued for a reason that is not an ExecutionQueueError. */
export const QUEUE_FAILED_MESSAGE = "Failed to queue execution";
/** Stored when a run waited too long on a queue no worker serves, and was removed before it started. */
export const UNSERVED_QUEUE_RUN_MESSAGE = "No worker was available to run this execution; the run was not started";
