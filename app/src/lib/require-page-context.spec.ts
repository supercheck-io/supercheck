const context = jest.fn();
jest.mock("@/lib/project-context", () => ({ requireProjectContext: () => context() }));
jest.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect ${path}`); } }));

import { requirePageContext } from "./require-page-context";

describe("requirePageContext", () => {
  it("returns the project of a signed-in person", async () => {
    context.mockResolvedValue({ userId: "u1" });
    await expect(requirePageContext("/create")).resolves.toEqual({ userId: "u1" });
  });

  it.each([
    ["/on-call", "/sign-in?next=%2Fon-call"],
    ["/create", "/sign-in"],
  ])("sends an ended session on %s to sign-in", async (path, target) => {
    context.mockRejectedValue(new Error("Authentication required"));
    await expect(requirePageContext(path)).rejects.toThrow(`redirect ${target}`);
  });

  it("leaves every other failure to the error page", async () => {
    context.mockRejectedValue(new Error("Access denied: You no longer have access to this project."));
    await expect(requirePageContext("/on-call")).rejects.toThrow("Access denied");
  });
});
