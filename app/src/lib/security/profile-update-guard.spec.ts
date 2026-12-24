/** @jest-environment node */
const mockGetSession = jest.fn();
jest.mock("better-auth/api", () => ({
  getSessionFromCtx: (...a: unknown[]) => mockGetSession(...a),
  APIError: class extends Error {
    constructor(readonly status: string, body: { message: string }) {
      super(body.message);
    }
  },
}));

import { guardProfileUpdate } from "./profile-update-guard";
import type { AuthHookContext } from "./login-lockout-hooks";

const ownAvatar = `/api/users/u1/avatar?v=${"a".repeat(32)}.png`;
const update = (body: Record<string, unknown>, path = "/update-user") =>
  guardProfileUpdate({ path, body } as unknown as AuthHookContext);
const session = (overrides: { impersonatedBy?: string; image?: string | null } = {}) =>
  mockGetSession.mockResolvedValue({
    user: { id: "u1", image: overrides.image ?? "https://lh3.googleusercontent.com/a/x" },
    session: { impersonatedBy: overrides.impersonatedBy ?? null },
  });

describe("guardProfileUpdate", () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    session();
  });

  it("ignores other endpoints and updates that touch neither name nor image", async () => {
    await expect(update({ image: "https://evil.example/t.png" }, "/sign-in/email")).resolves.toBeUndefined();
    await expect(update({ theme: "dark" })).resolves.toBeUndefined();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("leaves unauthenticated requests to the endpoint", async () => {
    mockGetSession.mockResolvedValue(null);
    await expect(update({ name: "x" })).resolves.toBeUndefined();
  });

  it("rejects name and image changes while impersonating", async () => {
    session({ impersonatedBy: "admin-1" });
    await expect(update({ name: "Mallory" })).rejects.toMatchObject({ status: "FORBIDDEN" });
    await expect(update({ image: null })).rejects.toMatchObject({ status: "FORBIDDEN" });
  });

  it("allows clearing, keeping, or setting the user's own uploaded avatar", async () => {
    await expect(update({ name: "Ada", image: null })).resolves.toBeUndefined();
    await expect(update({ image: "https://lh3.googleusercontent.com/a/x" })).resolves.toBeUndefined();
    await expect(update({ image: ownAvatar })).resolves.toBeUndefined();
  });

  it("allows a preset avatar but not an unknown preset path", async () => {
    await expect(update({ image: "/avatars/notionists-01.svg" })).resolves.toBeUndefined();
    await expect(update({ image: "/avatars/notionists-99.svg" })).rejects.toMatchObject({ status: "BAD_REQUEST" });
  });

  it("rejects any other image URL, including another user's avatar route", async () => {
    await expect(update({ image: "https://evil.example/t.png" })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    await expect(update({ image: ownAvatar.replace("u1", "u2") })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    await expect(update({ image: 42 })).rejects.toMatchObject({ status: "BAD_REQUEST" });
  });

  it("rejects an image on email sign-up but allows sign-up without one", async () => {
    await expect(update({ email: "a@b.co", image: "https://evil.example/t.png" }, "/sign-up/email")).rejects.toMatchObject({ status: "BAD_REQUEST" });
    await expect(update({ email: "a@b.co" }, "/sign-up/email")).resolves.toBeUndefined();
    await expect(update({ email: "a@b.co", image: null }, "/sign-up/email")).resolves.toBeUndefined();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  describe("name and password rules", () => {
    const signUp = (body: Record<string, unknown>) => update({ email: "a@b.co", name: "Ada", password: "Passw0rdX", ...body }, "/sign-up/email");

    it.each(["   ", "a".repeat(3000), "Ada <b>x</b>"])("refuses the name %p on sign-up and profile update", async (name) => {
      await expect(signUp({ name })).rejects.toMatchObject({ status: "BAD_REQUEST", message: expect.stringMatching(/^Name /) });
      await expect(update({ name })).rejects.toMatchObject({ status: "BAD_REQUEST", message: expect.stringMatching(/^Name /) });
    });

    it.each([null, 42, ""])("refuses %p as a new profile name", async (name) => {
      await expect(update({ name })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    });

    it("accepts names with letters of any language", async () => {
      await expect(signUp({ name: "José Müller" })).resolves.toBeUndefined();
      await expect(update({ name: "李小龍" })).resolves.toBeUndefined();
    });

    it("lets a name that came from Google or GitHub stay as it is", async () => {
      mockGetSession.mockResolvedValue({ user: { id: "u1", name: "octo_cat99 ", image: null }, session: { impersonatedBy: null } });
      await expect(update({ name: "octo_cat99", image: null })).resolves.toBeUndefined();
      await expect(update({ name: "octo_cat100" })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    });

    it.each(["short1A", "alllowercase1", "ALLUPPERCASE1", "NoDigitsHere", `Aa1${"x".repeat(126)}`])("refuses the new password %p wherever one is set", async (password) => {
      const refusal = { status: "BAD_REQUEST", message: expect.stringMatching(/^Password must/) };
      await expect(signUp({ password })).rejects.toMatchObject(refusal);
      await expect(update({ newPassword: password, token: "t" }, "/reset-password")).rejects.toMatchObject(refusal);
      await expect(update({ newPassword: password, currentPassword: "x" }, "/change-password")).rejects.toMatchObject(refusal);
    });

    it("accepts a good new password, and never checks the password someone signs in with", async () => {
      await expect(signUp({})).resolves.toBeUndefined();
      await expect(update({ newPassword: "Passw0rdX", token: "t" }, "/reset-password")).resolves.toBeUndefined();
      await expect(update({ newPassword: "Passw0rdX", currentPassword: "old" }, "/change-password")).resolves.toBeUndefined();
      await expect(update({ email: "a@b.co", password: "old" }, "/sign-in/email")).resolves.toBeUndefined();
    });
  });

  it("treats an undefined image as not changing it", async () => {
    await expect(update({ name: "Ada", image: undefined })).resolves.toBeUndefined();
  });
});
