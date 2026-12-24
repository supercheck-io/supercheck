/** Plain-text sentence describing which projects an invitee will be assigned to (the email template escapes it). */
export function buildInvitationProjectInfo(role: string, projectNames: string[]): string {
  const roleRequiresProjectAssignments = role === "project_admin" || role === "project_editor";
  const permission = role === "project_admin" ? "project admin" : "editor";
  let projectInfo = "";
  if (projectNames.length === 1) {
    projectInfo = `You'll have ${permission} permissions in the ${projectNames[0]} project.`;
  } else if (projectNames.length > 1) {
    projectInfo = `You'll have ${permission} permissions in the following projects: ${projectNames.join(", ")}.`;
  }
  if (roleRequiresProjectAssignments) {
    projectInfo += " Other projects in the organization stay hidden.";
  }
  return projectInfo;
}

/** The project ids an invitation was made for. Older invitations hold the list as JSON text. */
export function invitedProjectIds(selectedProjects: unknown): string[] {
  let ids = selectedProjects;
  if (typeof ids === "string") {
    try {
      ids = JSON.parse(ids);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((id): id is string => typeof id === "string").map((id) => id.trim()).filter(Boolean))];
}

/** 'expired' is never stored; derive it from expiresAt. (Re-inviting an address marks its stale pending invitation 'cancelled'.) */
export function withEffectiveStatus<T extends { status: string; expiresAt: Date }>(invite: T): T {
  return invite.status === "pending" && invite.expiresAt.getTime() < Date.now() ? { ...invite, status: "expired" } : invite;
}
