import type { ProjectSetupStatus, UserPersona } from "@/db/schema/project-setup";
import type { SetupDraft } from "./draft-schema";
import type { SetupStepKey } from "./persona";

/** API contract shared by the setup routes and the client (one place, so both sides agree). */

export interface SetupLockInfo {
  userId: string;
  userName: string | null;
  lockedAt: string;
  /** True when the lock belongs to the caller's user, whichever tab holds it. */
  sameUser?: boolean;
  /** True when the caller holds the lock. */
  mine: boolean;
}

export interface SetupStateDto {
  status: ProjectSetupStatus;
  currentStep: SetupStepKey | null;
  draft: SetupDraft;
  skipped: SetupStepKey[];
  statusPageOptOut: boolean;
  lock: SetupLockInfo | null;
  lastAiRunAt: string | null;
  scanResult: Record<string, unknown> | null;
  completedAt: string | null;
  dismissedAt: string | null;
  /** null until the first write; pass back as expectedUpdatedAt. */
  updatedAt: string | null;
}

export interface SetupPermissions {
  /** monitor:create: run setup, save the draft, take the lock. */
  canEdit: boolean;
  /** project:update: take the setup lock over from someone else. */
  canUpdateProject: boolean;
}

/** GET /api/projects/[id]/setup */
export interface SetupResponse {
  projectId: string;
  projectName: string;
  state: SetupStateDto;
  permissions: SetupPermissions;
  /** Monitors the org can still add; null = no cap (self-hosted / unlimited). */
  monitorsRemaining: number | null;
  /** Shortest check interval (minutes) the org's plan allows; 1 when there is no trial restriction. */
  minIntervalMinutes: number;
  /** False on the Free plan, which runs no check on request. */
  canCheckNow: boolean;
  /** No monitors, tests, jobs or status pages yet. */
  projectEmpty: boolean;
}

/** PUT /api/projects/[id]/setup body. 409 { error: "conflict", state } on a stale expectedUpdatedAt. */
export interface SetupUpdateRequest {
  expectedUpdatedAt?: string | null;
  /** Per-tab token sent on the lock claim; a write from another tab of the same user gets 423. */
  lockToken?: string;
  status?: ProjectSetupStatus;
  currentStep?: SetupStepKey | null;
  draft?: SetupDraft;
  skipped?: SetupStepKey[];
  statusPageOptOut?: boolean;
}

/** POST|DELETE /api/projects/[id]/setup/lock body: { lockToken?: uuid, takeover?: boolean }. POST → 200 { lock } | 423 { error: "locked", lock }. DELETE → 204. */
export interface SetupLockResponse {
  lock: SetupLockInfo;
}

/** GET|PUT /api/me/preferences. `seen` = the first setup page was answered or skipped. */
export interface UserPreferencesDto {
  persona: UserPersona | null;
  seen: boolean;
}
