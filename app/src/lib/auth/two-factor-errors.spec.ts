import { challengeError } from "./two-factor-errors";

it.each([
  ["INVALID_TWO_FACTOR_COOKIE", "timed out"],
  ["TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "Too many wrong codes"],
  ["ACCOUNT_TEMPORARILY_LOCKED", "15 minutes"],
])("%s ends the challenge", (code, text) => {
  const result = challengeError(code, false);
  expect(result.restart).toBe(true);
  expect(result.message).toContain(text);
});

it("a wrong code keeps the challenge and names the right kind of code", () => {
  expect(challengeError("INVALID_CODE", false)).toEqual({ message: expect.stringContaining("authenticator app") });
  expect(challengeError("INVALID_BACKUP_CODE", true).message).toContain("backup code");
});
