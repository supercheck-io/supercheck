/**
 * errorDetails value that marks a run as cancelled by a user. Dependency-free so query code can use it
 * without loading the queue module. Keep identical to the worker's copy (asserted by cancellation-marker.spec.ts).
 */
export const RUN_CANCELLATION_MARKER = "Cancellation requested by user";

/**
 * True for the marker and for the worker's own "Execution cancelled …" texts. Only the start counts: a failure
 * text can hold a test's name, such as "Cancelled order".
 */
export const isCancellationError = (details: string | null | undefined): boolean =>
  /^(cancellation requested|execution cancelled)/i.test(details ?? "");
