import { NextResponse } from "next/server";

import { isOnFreePlan } from "@/lib/billing/free-plan";
import { deviceForApp, requireMobileDevice } from "@/lib/mobile/device";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { getSelectableOrganizations, getSelectableProjects } from "@/lib/session";
import { lapsedWriteBlock } from "@/lib/sre/lapsed-org-gate";
import { isSreInvestigationAgentEnabled } from "@/sre/lib/feature-gates";

type AppContext = Parameters<typeof checkPermissionWithContext>[2];

/** The actions the app offers. The server checks each one again when it is used. */
function allowedActions(context: AppContext, lapsed: boolean, onFreePlan: boolean) {
  return {
    createIncidents: !lapsed && checkPermissionWithContext("sre_incident", "create", context),
    updateIncidents: checkPermissionWithContext("sre_incident", "update", context),
    investigate:
      isSreInvestigationAgentEnabled() &&
      checkPermissionWithContext("sre_incident", "investigate", context) &&
      checkPermissionWithContext("sre_investigation", "investigate", context),
    updateMonitors: checkPermissionWithContext("monitor", "update", context),
    // The Free plan runs no check on request.
    checkMonitors: !onFreePlan && checkPermissionWithContext("monitor", "update", context),
    runJobs: checkPermissionWithContext("job", "trigger", context),
    cancelRuns: checkPermissionWithContext("run", "cancel", context),
    postStatus: checkPermissionWithContext("status_page", "update", context),
  };
}

/** Who is signed in on this phone, their projects, and the phone's settings. */
export async function GET() {
  try {
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    const userId = current.user.id;
    const [projects, organizations] = await Promise.all([getSelectableProjects(userId), getSelectableOrganizations(userId)]);
    const pendingDeletion = new Set(organizations.filter((org) => org.deletionRequestedAt).map((org) => org.id));
    const lapsed = new Set<string>();
    await Promise.all([...new Set(projects.map((project) => project.organizationId))].map(async (id) => {
      // An unknown answer keeps the button: the report route checks again.
      if (await lapsedWriteBlock(id).catch(() => null)) lapsed.add(id);
    }));
    const free = new Set((await Promise.all(organizations.map(async (org) => ((await isOnFreePlan(org.id)) ? org.id : null)))).filter(Boolean));
    return NextResponse.json(
      {
        user: current.user,
        device: deviceForApp(current.device),
        projects: projects.map((project) => ({
          id: project.id,
          name: project.name,
          organizationName: project.organizationName,
          isDefault: project.isDefault,
          can: allowedActions({
            userId,
            organizationId: project.organizationId,
            orgPendingDeletion: pendingDeletion.has(project.organizationId),
            project: { id: project.id, userRole: project.role ?? "" },
          }, lapsed.has(project.organizationId), free.has(project.organizationId)),
        })),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("Mobile profile error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load your account" }, { status: 500 });
  }
}
