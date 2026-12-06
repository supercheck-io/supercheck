import { challengeError } from "./two-factor-errors";

it.each([
  ["INVALID_TWO_FACTOR_COOKIE", "timed out"],
  ["TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", "Too many wrong codes"],
])("%s ends the challenge", (code, text) => {
  const result = challengeError(code, false);
  expect(result.restart).toBe(true);
  expect(result.message).toContain(text);
});

it("a locked account says to wait instead of offering a sign-in that would hit the same lock", () => {
  const result = challengeError("ACCOUNT_TEMPORARILY_LOCKED", false, 429);
  expect(result.restart).toBeUndefined();
  expect(result.message).toContain("15 minutes");
});

it("a request limit is not reported as a wrong code", () => {
  expect(challengeError(undefined, false, 429)).toEqual({ message: "Too many attempts. Wait a few seconds and try again." });
});

it("a wrong code keeps the challenge and names the right kind of code", () => {
  expect(challengeError("INVALID_CODE", false)).toEqual({ message: expect.stringContaining("authenticator app") });
  expect(challengeError("INVALID_BACKUP_CODE", true).message).toContain("backup code");
});
