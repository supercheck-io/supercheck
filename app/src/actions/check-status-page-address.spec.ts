/** @jest-environment node */
const checkAddress = jest.fn(async (..._args: unknown[]) => ({ free: true }));
const limit = jest.fn(async (..._args: unknown[]) => ({ allowed: true }));
jest.mock("@/lib/status-pages/address-claim", () => ({ checkAddress: (...a: unknown[]) => checkAddress(...a) }));
jest.mock("@/lib/session-security", () => ({ checkStatusPageAddressCheckRateLimit: (...a: unknown[]) => limit(...a) }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "Project changed in another tab",
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1", name: "P" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ hasPermission: jest.fn(async () => true) }));
import { hasPermission } from "@/lib/rbac/middleware";
import { checkStatusPageAddress } from "./check-status-page-address";

const PAGE_ID = "018f0000-0000-7000-8000-000000000001";
beforeEach(() => jest.clearAllMocks());

it("asks within the caller's organization, with the right for what they are doing", async () => {
  expect(await checkStatusPageAddress({ address: "acme" }, "p1")).toEqual({ success: true, free: true });
  expect(hasPermission).toHaveBeenLastCalledWith("status_page", "create", { organizationId: "o1", projectId: "p1" });
  await checkStatusPageAddress({ address: "acme", statusPageId: PAGE_ID }, "p1");
  expect(hasPermission).toHaveBeenLastCalledWith("status_page", "update", { organizationId: "o1", projectId: "p1" });
  expect(checkAddress).toHaveBeenLastCalledWith("acme", "o1", { projectId: "p1", statusPageId: PAGE_ID });
  expect(limit).toHaveBeenLastCalledWith("u1");
});

it("answers nothing to another project, a viewer, bad input or after too many checks", async () => {
  expect(await checkStatusPageAddress({ address: "acme" }, "p2")).toEqual({ success: false, message: "Project changed in another tab" });
  jest.mocked(hasPermission).mockResolvedValueOnce(false);
  expect(await checkStatusPageAddress({ address: "acme" })).toMatchObject({ success: false });
  expect(await checkStatusPageAddress({ address: "a".repeat(256) })).toMatchObject({ success: false });
  limit.mockResolvedValueOnce({ allowed: false });
  expect(await checkStatusPageAddress({ address: "acme" })).toMatchObject({ success: false });
  expect(checkAddress).not.toHaveBeenCalled();
});
