/** @jest-environment node */

jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/utils/db", () => ({
  db: {
    query: {
      projects: {
        findFirst: jest.fn(),
      },
    },
    select: jest.fn(),
    transaction: jest.fn(),
  },
}));

jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(),
}));

jest.mock("@/lib/rbac/middleware", () => ({
  hasPermission: jest.fn(),
}));

jest.mock("@/lib/location-registry", () => ({
  getVisibleProjectRestrictions: jest.fn((rows) => rows),
  invalidateLocationCache: jest.fn(),
}));

import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";
import { requireProjectContext } from "@/lib/project-context";
import { hasPermission } from "@/lib/rbac/middleware";
import {
  getProjectLocationRestrictions,
  setProjectLocationRestrictions,
} from "./project-locations";

const mockDb = db as jest.Mocked<typeof db>;
const mockRequireProjectContext = requireProjectContext as jest.Mock;
const mockHasPermission = hasPermission as jest.Mock;

describe("project-locations actions", () => {
  const activeProjectId = "11111111-1111-1111-1111-111111111111";
  const targetProjectId = "22222222-2222-2222-2222-222222222222";

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireProjectContext.mockResolvedValue({
      userId: "user-1",
      organizationId: "org-1",
      project: {
        id: activeProjectId,
        name: "Active Project",
        userRole: "project_admin",
      },
    });
    (mockDb.query.projects.findFirst as jest.Mock).mockResolvedValue({ id: targetProjectId });
    mockHasPermission.mockResolvedValue(true);
  });

  it("never returns the database's own error text", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    (mockDb.query.projects.findFirst as jest.Mock).mockRejectedValue(new Error('Failed query: select "id" from "projects"'));
    expect(await getProjectLocationRestrictions("nope")).toEqual({ success: false, error: "Failed to get location restrictions" });
    expect(await setProjectLocationRestrictions("nope", [])).toEqual({ success: false, error: "Failed to save location restrictions" });
    mockRequireProjectContext.mockRejectedValue(new Error("Authentication required"));
    expect(await getProjectLocationRestrictions("nope")).toEqual({ success: false, error: "Authentication required" });
  });

  it("authorizes restriction reads against the target project, not the active project", async () => {
    mockHasPermission.mockResolvedValue(false);

    const result = await getProjectLocationRestrictions(targetProjectId);

    expect(result).toEqual({
      success: false,
      error: "Insufficient permissions",
    });
    expect(mockHasPermission).toHaveBeenCalledWith("project", "view", {
      organizationId: "org-1",
      projectId: targetProjectId,
    });
  });

  it("deduplicates location IDs before validating and saving restrictions", async () => {
    const mockSelectChain = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockResolvedValue([
        { id: "loc-1", code: "us-east" },
        { id: "loc-2", code: "eu-central" },
      ]),
    };
    (mockDb.select as jest.Mock).mockReturnValue(mockSelectChain);

    const stored = [{ locationId: "loc-1" }];
    const deleteWhere = jest.fn(() => ({ returning: async () => stored }));
    const deleteChain = {
      where: deleteWhere,
    };

    const insertedValues: Array<{ projectId: string; locationId: string }> = [];
    const insertValues = jest.fn().mockImplementation((values) => {
      insertedValues.push(...values);
      return Promise.resolve();
    });
    const insertChain = {
      values: insertValues,
    };

    (mockDb.transaction as jest.Mock).mockImplementation(async (callback) =>
      callback({
        delete: jest.fn().mockReturnValue(deleteChain),
        insert: jest.fn().mockReturnValue(insertChain),
      })
    );

    const result = await setProjectLocationRestrictions(targetProjectId, [
      "loc-1",
      "loc-1",
      "loc-2",
    ]);

    expect(result).toEqual({ success: true });
    expect(mockHasPermission).toHaveBeenCalledWith("project", "update", {
      organizationId: "org-1",
      projectId: targetProjectId,
    });
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertedValues).toEqual([
      { projectId: targetProjectId, locationId: "loc-1" },
      { projectId: targetProjectId, locationId: "loc-2" },
    ]);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "project_locations_updated", resourceId: targetProjectId, metadata: { locationCodes: ["us-east", "eu-central"] } }));

    // Saving the same choice again changes nothing, so it is not logged.
    jest.mocked(logAuditEvent).mockClear();
    stored.push({ locationId: "loc-2" });
    expect(await setProjectLocationRestrictions(targetProjectId, ["loc-2", "loc-1"])).toEqual({ success: true });
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});
