/** The provider failed or filtered the answer: any text it wrote is cut off, not finished. */
export const endedEarly = (finishReason: string | undefined) => finishReason === "error" || finishReason === "content-filter";

/**
 * Whether a regenerated reply has nothing to show in place of the earlier one, so the earlier one stays. The chat route
 * uses it to decide what to store and the thread to keep naming the stored reply, so both must agree.
 */
export function regenerationIsEmpty(reply: { text: string; actionCount: number; /** Stopped, or failed. */ ended: boolean; finishReason?: string }) {
  if (reply.text) return false;
  // A provider can report an error or a filtered answer only through the finish reason, on a stream that otherwise completed.
  if (reply.ended || endedEarly(reply.finishReason)) return true;
  // The length and tool-call limits store their own explanation.
  return reply.actionCount === 0 && reply.finishReason !== "length" && reply.finishReason !== "tool-calls";
}
