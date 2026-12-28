import type { FirstScreenRole } from "./types";

const SHOWN = 3;
/** "A", "A and B", "A, B and 4 more projects". */
export function listProjects(names: string[]): string {
  if (names.length > SHOWN) return `${names.slice(0, SHOWN - 1).join(", ")} and ${names.length - SHOWN + 1} more projects`;
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const LABELS: Record<FirstScreenRole, { label: string; title: string }> = {
  org_admin: { label: "Organization admin", title: "You are an organization admin" },
  project_admin: { label: "Project admin", title: "You are a project admin" },
  project_editor: { label: "Editor", title: "You are an editor" },
  project_viewer: { label: "Viewer", title: "You are a viewer" },
};

export const isFirstScreenRole = (role: string): role is FirstScreenRole => Object.hasOwn(LABELS, role);

/** What a role can do, in the same words on the invitation page and on a teammate's first screen. `projects` is null when they may not be named. */
export function roleWords(role: FirstScreenRole, projects: string[] | null) {
  const where = projects?.length ? listProjects(projects) : "the projects you are invited to";
  const can = {
    org_admin: "manage every project, all members and the settings",
    project_admin: `create, edit and delete in ${where}, and manage settings and members there`,
    project_editor: `create and edit in ${where}`,
    project_viewer: "open every project, but not change anything",
  }[role];
  return { ...LABELS[role], can };
}
