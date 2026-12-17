export const FEEDBACK_DRAFT_PREFIX = "feedback-note-";

/** Drops every unsaved note; called on sign-out so the next user on this browser never sees it. */
export function clearFeedbackDrafts() {
  try {
    Object.keys(sessionStorage)
      .filter((k) => k.startsWith(FEEDBACK_DRAFT_PREFIX))
      .forEach((k) => sessionStorage.removeItem(k));
  } catch {}
}
