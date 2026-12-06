jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("better-auth/cookies", () => ({ deleteSessionCookie: jest.fn(), expireCookie: jest.fn() }));

import { gateSocialSignIn } from "./two-factor-gate";

function fakeCtx(deleteSession: jest.Mock) {
  const redirect = (url: string) => ({ redirectTo: url });
  return {
    redirect,
    getSignedCookie: jest.fn().mockResolvedValue(null),
    setSignedCookie: jest.fn(),
    context: {
      baseURL: "http://localhost:3000",
      secret: "s",
      newSession: { user: { id: "u1", twoFactorEnabled: true }, session: { token: "t" } },
      setNewSession: jest.fn(),
      logger: { error: jest.fn() },
      createAuthCookie: (name: string) => ({ name, attributes: {} }),
      internalAdapter: { deleteSession, createVerificationValue: jest.fn() },
    },
  } as never;
}

describe("gateSocialSignIn", () => {
  it("fails closed with an error redirect when the session cannot be deleted", async () => {
    const deleteSession = jest.fn().mockRejectedValue(new Error("db down"));
    await expect(gateSocialSignIn(fakeCtx(deleteSession))).rejects.toEqual({ redirectTo: "http://localhost:3000/sign-in?error=two_factor" });
    expect(deleteSession).toHaveBeenCalledTimes(3);
  });

  it("retries a transient delete failure and still starts the challenge", async () => {
    const deleteSession = jest.fn().mockRejectedValueOnce(new Error("blip")).mockResolvedValue(undefined);
    await expect(gateSocialSignIn(fakeCtx(deleteSession))).rejects.toEqual({ redirectTo: "http://localhost:3000/sign-in/two-factor" });
    expect(deleteSession).toHaveBeenCalledTimes(2);
  });
});
