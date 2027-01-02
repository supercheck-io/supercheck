import { shellCapabilities } from "./create-capabilities";

const ctx = (userRole: string) => ({ userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", userRole } });

describe("shellCapabilities", () => {
  it("offers org-admin destinations only to org owners and admins", () => {
    for (const role of ["org_owner", "org_admin"]) {
      const caps = shellCapabilities(ctx(role));
      expect([caps.canConfigureSreConnectors, caps.canCreateCliTokens, caps.canInviteMembers]).toEqual([true, true, true]);
    }
    const projectAdmin = shellCapabilities(ctx("project_admin"));
    expect([projectAdmin.canConfigureSreConnectors, projectAdmin.canCreateCliTokens, projectAdmin.canInviteMembers, projectAdmin.canCreateProjects]).toEqual([false, false, false, false]);
    expect(projectAdmin.canCreateMonitors).toBe(true);
  });

  it("offers a new on-call schedule to organization owners and admins only", () => {
    expect(["org_owner", "org_admin", "project_admin", "project_editor", "project_viewer"].map((role) => shellCapabilities(ctx(role)).canCreateOnCallSchedules))
      .toEqual([true, true, false, false, false]);
  });
});
