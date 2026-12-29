jest.mock("@/lib/auth/hard-navigate", () => ({ hardNavigate: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ clearProjectsCache: jest.fn() }));
jest.mock("@/lib/project-navigation", () => ({ announceProjectChange: jest.fn(), reloadProjectContext: jest.fn() }));
import { hardNavigate } from "@/lib/auth/hard-navigate";
import { reloadProjectContext } from "@/lib/project-navigation";
import { continueAfterSignIn } from "./after-sign-in";
import { rememberInviteAccepted, takeInviteAccepted } from "./invite-accepted";

const push = jest.fn();
const respond = (ok: boolean, success: boolean) =>
  (global.fetch = jest.fn(async () => ({ ok, json: async () => ({ success }) })) as unknown as typeof fetch);

beforeEach(() => jest.clearAllMocks());

it("accepts the invitation and opens the persona question", async () => {
  respond(true, true);
  await continueAfterSignIn({ inviteToken: "tok", nextPath: "/device", push });
  expect(global.fetch).toHaveBeenCalledWith("/api/invite/tok", { method: "POST" });
  expect(reloadProjectContext).toHaveBeenCalledWith(expect.any(Function), "/setup/welcome");
  expect(push).not.toHaveBeenCalled();
});

it("falls back to the invitation page when accepting fails", async () => {
  respond(false, false);
  await continueAfterSignIn({ inviteToken: "tok", nextPath: null, push });
  expect(push).toHaveBeenCalledWith("/invite/tok");
});

it("loads next or home in full, so nothing remembered from before the sign-in is left", async () => {
  await continueAfterSignIn({ inviteToken: null, nextPath: "/api/auth/oauth2/authorize?client_id=a", push });
  await continueAfterSignIn({ inviteToken: null, nextPath: "/device", push });
  await continueAfterSignIn({ inviteToken: null, nextPath: null, push });
  expect((hardNavigate as jest.Mock).mock.calls).toEqual([["/api/auth/oauth2/authorize?client_id=a"], ["/device"], ["/"]]);
  expect(push).not.toHaveBeenCalled();
});

it("leaves no accept behind, so the invitation page does not send a refused one again", async () => {
  rememberInviteAccepted("tok");
  respond(false, false);
  await continueAfterSignIn({ inviteToken: "tok", nextPath: null, push });
  expect(takeInviteAccepted("tok")).toBe(false);
});
