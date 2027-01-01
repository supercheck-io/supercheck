/** Key in the setup draft's `created` map that holds the monitor made by the first setup form. */
export const FIRST_MONITOR_KEY = "first-run";
/** The same for the status page made by the next steps. */
export const FIRST_STATUS_PAGE_KEY = "first-status-page";

export interface FirstMonitor {
  id: string;
  name: string;
  target: string;
  /** The stored monitor status (up, down, pending, ...). */
  status: string;
  responseTimeMs: number | null;
  /** When the next check is due; null before the first one or while paused. */
  nextCheckAt: string | null;
  /** Up or down per recent check, oldest first. */
  recent: boolean[];
}

/** GET /api/projects/[id]/first-steps. A step the caller may not do is left out, with its data. */
export interface FirstSteps {
  /** False for a project that finished or skipped setup before these steps existed, or that never needed them. */
  visible: boolean;
  /** The caller can still use the first setup form in this project. */
  canStart: boolean;
  monitor: FirstMonitor | null;
  alert?: { done: boolean; channelId: string | null; address: string | null };
  team?: { done: boolean; used: number; /** null = no limit */ limit: number | null };
  onCall?: { done: boolean; /** Schedules are for organization owners and admins. */ canSetUp: boolean };
  statusPage?: { done: boolean; /** Suggested for the page that is still to be made. Left out when there is one, or no domain for addresses. */ newAddress?: string };
}

export type FirstScreenRole = "org_admin" | "project_admin" | "project_editor" | "project_viewer";

/** What someone who just joined sees once. Holds only projects they can open. */
export interface MemberFirstScreen {
  organizationName: string;
  userName: string;
  role: FirstScreenRole;
  /** The projects the role holds in. Empty for roles that cover the whole organization. */
  projects: string[];
  /** The project that is open now. */
  projectName: string;
  /** Who invited them, for "ask … for another role". */
  invitedBy: string | null;
  canBeOnCall: boolean;
}
