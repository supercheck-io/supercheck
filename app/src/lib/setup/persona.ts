/** Steps a saved setup draft can name. */
export const SETUP_STEP_KEYS = [
  "developer",
  "invite",
  "app",
  "alerts",
  "monitors",
  "statusPage",
  "tests",
  "aiSre",
  "review",
] as const;
export type SetupStepKey = (typeof SETUP_STEP_KEYS)[number];
