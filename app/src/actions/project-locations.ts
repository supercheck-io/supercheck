"use server";

import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";
import { projectLocations, locations } from "@/db/schema/locations";
import { projects } from "@/db/schema/organization";
import { eq, and, inArray, asc } from "drizzle-orm";
import { isAuthError } from "@/lib/auth-context";
import { requireProjectContext } from "@/lib/project-context";
import { hasPermission } from "@/lib/rbac/middleware";
import {
  getVisibleProjectRestrictions,
  invalidateLocationCache,
} from "@/lib/location-registry";

import { permissionDeniedResult } from "@/lib/deletion/org-state";
type ActionResult<T = undefined> = {
  success: boolean;
  error?: string;
  data?: T;
};

type ProjectLocationEntry = {
  locationId: string;
  code: string;
  name: string;
};

/**
 * Verify the target project belongs to the caller's organization.
 * Org-level roles (org_owner/org_admin) can manage any project in their org,
 * not just the one set as their active project.
 */
async function verifyProjectOrgMembership(
  targetProjectId: string,
  organizationId: string
): Promise<boolean> {
  const project = await db.query.projects.findFirst({
    where: and(
      eq(projects.id, targetProjectId),
      eq(projects.organizationId, organizationId)
    ),
    columns: { id: true },
  });
  return !!project;
}

/**
 * Get the location restrictions for a project.
 * Returns empty array if no restrictions (all locations available).
 * Org-level admins can view restrictions for any project in their organization.
 */
export async function getProjectLocationRestrictions(
  projectId: string
): Promise<ActionResult<ProjectLocationEntry[]>> {
  try {
    const context = await requireProjectContext();

    // Verify the target project belongs to the caller's organization
    const isSameOrg = await verifyProjectOrgMembership(
      projectId,
      context.organizationId
    );
    if (!isSameOrg) {
      return { success: false, error: "Access denied" };
    }

    const canView = await hasPermission("project", "view", {
      organizationId: context.organizationId,
      projectId,
    });
    if (!canView) {
      return { success: false, error: "Insufficient permissions" };
    }

    const rows = await db
      .select({
        locationId: projectLocations.locationId,
        code: locations.code,
        name: locations.name,
      })
      .from(projectLocations)
      .innerJoin(locations, eq(projectLocations.locationId, locations.id))
      .where(eq(projectLocations.projectId, projectId))
      .orderBy(asc(locations.sortOrder));

    return { success: true, data: getVisibleProjectRestrictions(rows) };
  } catch (error) {
    console.error("Project location restrictions failed:", error);
    return {
      success: false,
      error: isAuthError(error) ? (error as Error).message : "Failed to get location restrictions",
    };
  }
}

/**
 * Set location restrictions for a project. Replaces existing restrictions.
 * Pass empty array to remove all restrictions (project gets all enabled locations).
 * Org-level admins can set restrictions for any project in their organization.
 */
export async function setProjectLocationRestrictions(
  projectId: string,
  locationIds: string[]
): Promise<ActionResult> {
  try {
    const context = await requireProjectContext();

    // Verify the target project belongs to the caller's organization
    const isSameOrg = await verifyProjectOrgMembership(
      projectId,
      context.organizationId
    );
    if (!isSameOrg) {
      return { success: false, error: "Access denied" };
    }

    const canUpdate = await hasPermission("project", "update", {
      organizationId: context.organizationId,
      projectId,
    });
    if (!canUpdate) {
      return await permissionDeniedResult(context.organizationId, "Insufficient permissions to update project settings");
    }

    const uniqueLocationIds = Array.from(new Set(locationIds));
    let locationCodes: string[] = [];

    // Validate all locations exist and are enabled
    if (uniqueLocationIds.length > 0) {
      const validLocations = await db
        .select({ id: locations.id, code: locations.code })
        .from(locations)
        .where(
          and(
            inArray(locations.id, uniqueLocationIds),
            eq(locations.isEnabled, true)
          )
        );

      const visibleValidLocations = getVisibleProjectRestrictions(validLocations);
      locationCodes = visibleValidLocations.map((location) => location.code);

      if (visibleValidLocations.length !== uniqueLocationIds.length) {
        return {
          success: false,
          error: "Some locations are invalid, disabled, or unavailable in this hosting mode",
        };
      }
    }

    // Replace restrictions in a transaction
    const changed = await db.transaction(async (tx) => {
      const previous = await tx
        .delete(projectLocations)
        .where(eq(projectLocations.projectId, projectId))
        .returning({ locationId: projectLocations.locationId });

      if (uniqueLocationIds.length > 0) {
        await tx.insert(projectLocations).values(
          uniqueLocationIds.map((locationId) => ({
            projectId,
            locationId,
          }))
        );
      }
      return previous.length !== uniqueLocationIds.length || previous.some((row) => !uniqueLocationIds.includes(row.locationId));
    });

    invalidateLocationCache();
    if (changed) {
      await logAuditEvent({
        userId: context.userId,
        organizationId: context.organizationId,
        action: "project_locations_updated",
        resource: "project",
        resourceId: projectId,
        metadata: { locationCodes },
        success: true,
      });
    }
    return { success: true };
  } catch (error) {
    console.error("Project location restrictions failed:", error);
    return {
      success: false,
      error: isAuthError(error) ? (error as Error).message : "Failed to save location restrictions",
    };
  }
}
