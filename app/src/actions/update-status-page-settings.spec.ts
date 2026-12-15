/** @jest-environment node */
const findFirst = jest.fn();
const where = jest.fn(async () => undefined);
jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: (...a: unknown[]) => findFirst(...a) } }, update: () => ({ set: () => ({ where }) }) } }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "mismatch",
  requireProjectContext: jest.fn(async () => ({ userId: "u", organizationId: "o", project: { id: "pr", name: "P" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn() }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/status-pages/service", () => ({ statusPageSettingsFieldsSchema: { extend: () => ({}) } }));
const deleteImages = jest.fn();
jest.mock("@/lib/status-page-assets", () => ({ deleteStatusPageImagesQuietly: (...a: unknown[]) => deleteImages(...a) }));
import { resetBrandingToDefaults } from "./update-status-page-settings";

const id = "00000000-0000-4000-8000-000000000001";
beforeEach(() => jest.clearAllMocks());

it("deletes only the images it read before the reset", async () => {
  findFirst.mockResolvedValue({ id, faviconLogo: "b/status-pages/x/favicon/a.png", transactionalLogo: null, heroCover: "b/status-pages/x/cover/c.png" });
  expect((await resetBrandingToDefaults(id)).success).toBe(true);
  expect(deleteImages).toHaveBeenCalledWith(id, ["b/status-pages/x/favicon/a.png", null, "b/status-pages/x/cover/c.png"]);
});

it("deletes nothing when the ownership check fails", async () => {
  findFirst.mockResolvedValue(undefined);
  expect((await resetBrandingToDefaults(id)).success).toBe(false);
  expect(where).not.toHaveBeenCalled();
  expect(deleteImages).not.toHaveBeenCalled();
});
