import type { CreateCapabilities } from "@/lib/create-actions";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

type PermissionContext = Parameters<typeof checkPermissionWithContext>[2];

/** What the Create menu and the command palette may offer: one place, so every layout gates the same way. */
export type ShellCapabilities = CreateCapabilities & { canInvestigateSre: boolean };

export const NO_SHELL_CAPABILITIES: ShellCapabilities = {
  canInvestigateSre: false,
  canCreateProjects: false,
  canInviteMembers: false,
  canCreateCliTokens: false,
  canCreateSreServices: false,
  canConfigureSreConnectors: false,
  canDeclareIncidents: false,
  canScheduleMaintenance: false,
  canCreateTests: false,
  canCreateJobs: false,
  canCreateMonitors: false,
  canCreateStatusPages: false,
  canCreateVariables: false,
  canCreateNotifications: false,
  canCreateOnCallSchedules: false,
};

export function shellCapabilities(context: PermissionContext): ShellCapabilities {
  const can = (resource: Parameters<typeof checkPermissionWithContext>[0], action: string) =>
    checkPermissionWithContext(resource, action, context);
  // These destinations live in /org-admin, which only org owners and admins can open; a project admin would be redirected.
  const role = context.project.userRole;
  const orgAdmin = role === "org_owner" || role === "org_admin";
  return {
    canInvestigateSre: can("sre_investigation", "investigate"),
    canCreateProjects: orgAdmin && can("project", "create"),
    canInviteMembers: orgAdmin && can("member", "create"),
    canCreateCliTokens: orgAdmin && can("apiKey", "create"),
    canCreateSreServices: can("sre_service", "create"),
    canConfigureSreConnectors: orgAdmin && can("sre_connector", "configure"),
    canDeclareIncidents: can("sre_incident", "create"),
    canScheduleMaintenance: can("monitor", "update"),
    canCreateTests: can("test", "create"),
    canCreateJobs: can("job", "create"),
    canCreateMonitors: can("monitor", "create"),
    canCreateStatusPages: can("status_page", "create"),
    canCreateVariables: can("variable", "create"),
    canCreateNotifications: can("notification", "create"),
    // Same rule as canManageSchedules (lib/on-call/manage), which is too heavy to import into the layouts.
    canCreateOnCallSchedules: can("sre_incident", "configure") && can("organization", "update"),
  };
}
