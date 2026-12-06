jest.mock("@/lib/auth/hard-navigate", () => ({ hardNavigate: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ clearProjectsCache: jest.fn() }));
jest.mock("@/lib/project-navigation", () => ({ announceProjectChange: jest.fn(), reloadProjectContext: jest.fn() }));
import { hardNavigate } from "@/lib/auth/hard-navigate";
import { reloadProjectContext } from "@/lib/project-navigation";
import { continueAfterSignIn } from "./after-sign-in";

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

it("leaves the SPA router for an OAuth resume and otherwise opens next or home", async () => {
  await continueAfterSignIn({ inviteToken: null, nextPath: "/api/auth/oauth2/authorize?client_id=a", push });
  expect(hardNavigate).toHaveBeenCalledWith("/api/auth/oauth2/authorize?client_id=a");
  await continueAfterSignIn({ inviteToken: null, nextPath: "/device", push });
  await continueAfterSignIn({ inviteToken: null, nextPath: null, push });
  expect(push.mock.calls).toEqual([["/device"], ["/"]]);
});
