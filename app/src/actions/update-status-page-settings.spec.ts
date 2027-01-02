/** @jest-environment node */
const findFirst = jest.fn();
const where = jest.fn(async () => undefined);
jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: (...a: unknown[]) => findFirst(...a) } }, update: () => ({ set: () => ({ where }) }) } }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "mismatch",
  requireProjectContext: jest.fn(async () => ({ userId: "u", organizationId: "o", project: { id: "pr", name: "P" } })),
}));
const hasPermission = jest.fn(async () => true);
jest.mock("@/lib/rbac/middleware", () => ({ hasPermission: () => hasPermission() }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResult: async (_org: string, message: string) => ({ success: false, error: message, message }) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/status-pages/service", () => ({ statusPageSettingsFieldsSchema: { extend: () => ({}) } }));
const deleteImages = jest.fn();
const pruneLogos = jest.fn();
jest.mock("@/lib/status-page-assets", () => ({ deleteStatusPageImagesQuietly: (...a: unknown[]) => deleteImages(...a), pruneStatusPageLogosQuietly: (...a: unknown[]) => pruneLogos(...a) }));
import { resetBrandingToDefaults, updateStatusPageSettings } from "./update-status-page-settings";

const id = "00000000-0000-4000-8000-000000000001";
beforeEach(() => jest.clearAllMocks());

it("deletes the favicon and cover it read before the reset, never the logo directly (the age rule decides)", async () => {
  findFirst.mockResolvedValue({ id, faviconLogo: "b/status-pages/x/favicon/a.png", transactionalLogo: "b/status-pages/x/logo/l.png", heroCover: "b/status-pages/x/cover/c.png" });
  expect((await resetBrandingToDefaults(id)).success).toBe(true);
  expect(deleteImages).toHaveBeenCalledWith(id, ["b/status-pages/x/favicon/a.png", "b/status-pages/x/cover/c.png"]);
  expect(pruneLogos).toHaveBeenCalledWith(id, { removed: "b/status-pages/x/logo/l.png" });
});

it("deletes nothing when the ownership check fails", async () => {
  findFirst.mockResolvedValue(undefined);
  expect((await resetBrandingToDefaults(id)).success).toBe(false);
  expect(where).not.toHaveBeenCalled();
  expect(deleteImages).not.toHaveBeenCalled();
});

it("tells a viewer that the role is the reason, before anything is read", async () => {
  hasPermission.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  expect(await resetBrandingToDefaults(id)).toMatchObject({ success: false, message: "Insufficient permissions to change status page settings" });
  expect(await updateStatusPageSettings({ statusPageId: id })).toMatchObject({ success: false, message: "Insufficient permissions to change status page settings" });
  expect(findFirst).not.toHaveBeenCalled();
});
