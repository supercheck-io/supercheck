import type { CreateCapabilities } from "@/lib/create-actions";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

type PermissionContext = Parameters<typeof checkPermissionWithContext>[2];

/** What the Create menu and the command palette may offer: one place, so every layout gates the same way. */
export type ShellCapabilities = CreateCapabilities & { canInvestigateSre: boolean; canConfigureSre: boolean };

export const NO_SHELL_CAPABILITIES: ShellCapabilities = {
  canInvestigateSre: false,
  canConfigureSre: false,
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
};

export function shellCapabilities(context: PermissionContext): ShellCapabilities {
  const can = (resource: Parameters<typeof checkPermissionWithContext>[0], action: string) =>
    checkPermissionWithContext(resource, action, context);
  return {
    canInvestigateSre: can("sre_investigation", "investigate"),
    canConfigureSre: can("sre_connector", "configure"),
    canCreateProjects: can("project", "create"),
    canInviteMembers: can("member", "create"),
    canCreateCliTokens: can("apiKey", "create"),
    canCreateSreServices: can("sre_service", "create"),
    canConfigureSreConnectors: can("sre_connector", "configure"),
    canDeclareIncidents: can("sre_incident", "create"),
    canScheduleMaintenance: can("monitor", "update"),
    canCreateTests: can("test", "create"),
    canCreateJobs: can("job", "create"),
    canCreateMonitors: can("monitor", "create"),
    canCreateStatusPages: can("status_page", "create"),
    canCreateVariables: can("variable", "create"),
    canCreateNotifications: can("notification", "create"),
  };
}
