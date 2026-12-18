import { Role } from "./permissions-client";
import { resolveEffectiveProjectRole } from "./effective-project-role";

describe("resolveEffectiveProjectRole", () => {
  it.each([Role.ORG_OWNER, Role.ORG_ADMIN, Role.SUPER_ADMIN])("keeps %s org-wide without a membership row", (role) => {
    expect(resolveEffectiveProjectRole(role, null)).toBe(role);
  });

  it.each([Role.PROJECT_EDITOR, Role.PROJECT_ADMIN])("gives project-limited %s no access without a membership row", (role) => {
    expect(resolveEffectiveProjectRole(role, null)).toBeNull();
    expect(resolveEffectiveProjectRole(role, undefined)).toBeNull();
  });

  it("keeps the org-wide read-only viewer as viewer without a membership row", () => {
    expect(resolveEffectiveProjectRole(Role.PROJECT_VIEWER, null)).toBe(Role.PROJECT_VIEWER);
  });

  it("takes the lower of the org role and the membership role", () => {
    expect(resolveEffectiveProjectRole(Role.PROJECT_ADMIN, "project_viewer")).toBe(Role.PROJECT_VIEWER);
    expect(resolveEffectiveProjectRole(Role.PROJECT_EDITOR, "project_admin")).toBe(Role.PROJECT_EDITOR);
  });

  it("returns null without an org role", () => {
    expect(resolveEffectiveProjectRole(null, "project_admin")).toBeNull();
  });
});
