/** @jest-environment node */
const limit = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) } }));
jest.mock("@/db/schema", () => ({ invitation: { id: "id", email: "email", status: "status", expiresAt: "expiresAt" } }));
jest.mock("drizzle-orm", () => ({
  and: jest.fn((...c) => ({ and: c })),
  eq: jest.fn((col, v) => ({ eq: [col, v] })),
  gt: jest.fn((col, v) => ({ gt: [col, v] })),
  sql: jest.fn(() => "lower-email"),
}));
import { and, eq, gt } from "drizzle-orm";

import { assertNewUserAllowed, assertNewUserAllowedForCreate } from "./signup-gate";

const ENV = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.SIGNUP_ENABLED;
  delete process.env.ALLOWED_EMAIL_DOMAINS;
  limit.mockResolvedValue([]);
});
afterAll(() => {
  process.env = ENV;
});

const refusal = (code: string) => expect.objectContaining({ body: expect.objectContaining({ code }) });

it("allows any new user by default (Cloud and open self-hosted)", async () => {
  await expect(assertNewUserAllowed("new@anywhere.io")).resolves.toBeUndefined();
  expect(limit).not.toHaveBeenCalled();
});

it("refuses a new user when sign-up is disabled and there is no invitation", async () => {
  process.env.SIGNUP_ENABLED = "false";
  await expect(assertNewUserAllowed("new@acme.com")).rejects.toEqual(refusal("SIGNUP_DISABLED"));
});

it("refuses when sign-up is disabled and the email is missing", async () => {
  process.env.SIGNUP_ENABLED = "false";
  await expect(assertNewUserAllowed(undefined)).rejects.toEqual(refusal("SIGNUP_DISABLED"));
  expect(limit).not.toHaveBeenCalled();
});

it("allows a new user with a pending invitation when sign-up is disabled", async () => {
  process.env.SIGNUP_ENABLED = "false";
  limit.mockResolvedValue([{ id: "inv" }]);
  await expect(assertNewUserAllowed("Invited@Acme.com ")).resolves.toBeUndefined();
});

it("refuses an email outside ALLOWED_EMAIL_DOMAINS", async () => {
  process.env.ALLOWED_EMAIL_DOMAINS = "acme.com";
  await expect(assertNewUserAllowed("x@other.com")).rejects.toEqual(refusal("EMAIL_DOMAIN_NOT_ALLOWED"));
  await expect(assertNewUserAllowed("x@acme.com")).resolves.toBeUndefined();
});

it("applies the domain list to invited users too, like the email route", async () => {
  process.env.SIGNUP_ENABLED = "false";
  process.env.ALLOWED_EMAIL_DOMAINS = "acme.com";
  limit.mockResolvedValue([{ id: "inv" }]);
  await expect(assertNewUserAllowed("x@other.com")).rejects.toEqual(refusal("EMAIL_DOMAIN_NOT_ALLOWED"));
});

it("refuses an unverified provider email only while a registration control is active", async () => {
  await expect(assertNewUserAllowed("x@a.io", { emailVerified: false })).resolves.toBeUndefined();
  process.env.SIGNUP_ENABLED = "false";
  limit.mockResolvedValue([{ id: "inv" }]);
  await expect(assertNewUserAllowed("x@a.io", { emailVerified: false })).rejects.toEqual(refusal("EMAIL_NOT_VERIFIED"));
  await expect(assertNewUserAllowed("x@a.io", { emailVerified: true })).resolves.toBeUndefined();
  delete process.env.SIGNUP_ENABLED;
  process.env.ALLOWED_EMAIL_DOMAINS = "a.io";
  await expect(assertNewUserAllowed("x@a.io", { emailVerified: false })).rejects.toEqual(refusal("EMAIL_NOT_VERIFIED"));
});

it("looks only for a pending, unexpired invitation", async () => {
  process.env.SIGNUP_ENABLED = "false";
  limit.mockResolvedValue([{ id: "inv" }]);
  await assertNewUserAllowed("a@b.co");
  expect(eq).toHaveBeenCalledWith("status", "pending");
  expect(gt).toHaveBeenCalledWith("expiresAt", expect.any(Date));
  expect(and).toHaveBeenCalledWith("lower-email", { eq: ["status", "pending"] }, { gt: ["expiresAt", expect.any(Date)] });
});

describe("user.create.before hook", () => {
  beforeEach(() => {
    process.env.SIGNUP_ENABLED = "false";
  });
  const user = { email: "x@a.io", emailVerified: false };

  it.each(["/callback/:id", "/sign-in/social", "/oauth2/callback/:providerId", "/some/future/path"])("checks verification and gate on %s", async (path) => {
    await expect(assertNewUserAllowedForCreate(user, { path })).rejects.toEqual(refusal("EMAIL_NOT_VERIFIED"));
    await expect(assertNewUserAllowedForCreate({ ...user, emailVerified: true }, { path })).rejects.toEqual(
      refusal("SIGNUP_DISABLED"),
    );
  });

  it("applies the sign-up gate but not the provider check on the email sign-up path", async () => {
    await expect(assertNewUserAllowedForCreate(user, { path: "/sign-up/email" })).rejects.toEqual(refusal("SIGNUP_DISABLED"));
    await expect(assertNewUserAllowedForCreate(user, undefined)).rejects.toEqual(refusal("SIGNUP_DISABLED"));
  });

  it("exempts admin-created users", async () => {
    await expect(assertNewUserAllowedForCreate(user, { path: "/admin/create-user" })).resolves.toBeUndefined();
    expect(limit).not.toHaveBeenCalled();
  });
});
