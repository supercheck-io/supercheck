/** @jest-environment node */
// A status page form sends the project it opened in; a switch in another tab refuses the write.
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockFirst = jest.fn();

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResult: async (_org: unknown, message: string) => ({ success: false, message }) }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "Project changed in another tab",
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1", name: "P" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn(async () => undefined), hasPermission: jest.fn(async () => true) }));
jest.mock("@/lib/status-pages/service", () => ({
  statusPageSettingsFieldsSchema: jest.requireActual("zod").z.object({}),
  createStatusPage: (...a: unknown[]) => mockCreate(...a),
  updateStatusPageSettings: (...a: unknown[]) => mockUpdate(...a),
  getOrCreateFirstStatusPage: (...a: unknown[]) => mockFirst(...a),
}));

import { requirePermissions } from "@/lib/rbac/middleware";
import { createStatusPage } from "./create-status-page";
import { firstStatusPage } from "./first-status-page";
import { updateStatusPageSettings } from "./update-status-page-settings";

const PAGE_ID = "018f0000-0000-7000-8000-000000000001";

describe("status page writes and the expected project", () => {
  beforeEach(() => jest.clearAllMocks());

  it("refuses to create a status page when another tab switched the project", async () => {
    expect(await createStatusPage({ name: "Status" }, "p2")).toEqual({ success: false, message: "Project changed in another tab" });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("creates the status page when the expected project is active", async () => {
    mockCreate.mockResolvedValue({ ok: true, data: { statusPage: { id: PAGE_ID, name: "Status" } } });
    expect(await createStatusPage({ name: "Status" }, "p1")).toMatchObject({ success: true });
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1" }), { name: "Status" });
  });

  it("refuses to save settings when another tab switched the project", async () => {
    expect(await updateStatusPageSettings({ statusPageId: PAGE_ID }, "p2")).toEqual({ success: false, message: "Project changed in another tab" });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("saves settings when the expected project is active", async () => {
    mockUpdate.mockResolvedValue({ ok: true });
    expect(await updateStatusPageSettings({ statusPageId: PAGE_ID }, "p1")).toEqual({ success: true, message: "Settings updated successfully" });
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1" }), PAGE_ID, {});
  });

  it("prepares the first status page only in the expected project and with both rights", async () => {
    mockFirst.mockResolvedValue({ ok: true, data: { id: PAGE_ID, review: true } });
    expect(await firstStatusPage(PAGE_ID, "p2")).toEqual({ success: false, message: "Project changed in another tab" });
    jest.mocked(requirePermissions).mockRejectedValueOnce(new Error("no"));
    expect(await firstStatusPage(PAGE_ID, "p1")).toEqual({ success: false, message: "Insufficient permissions to create status pages" });
    expect(mockFirst).not.toHaveBeenCalled();

    expect(await firstStatusPage(PAGE_ID, "p1", "harbor-goods")).toEqual({ success: true, id: PAGE_ID, review: true });
    expect(requirePermissions).toHaveBeenLastCalledWith({ status_page: ["create", "update"] }, { organizationId: "o1", projectId: "p1" });
    expect(mockFirst).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "o1", projectId: "p1" }), PAGE_ID, "harbor-goods");
  });
});
