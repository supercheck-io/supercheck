"use server";

import { revalidatePath } from "next/cache";
import { PROJECT_MISMATCH_MESSAGE, requireProjectContext } from "@/lib/project-context";
import { requirePermissions } from "@/lib/rbac/middleware";
import {
  createStatusPage as createStatusPageService,
  type CreateStatusPageInput,
} from "@/lib/status-pages/service";

import { permissionDeniedResult } from "@/lib/deletion/org-state";
export type CreateStatusPageData = CreateStatusPageInput;

export async function createStatusPage(data: CreateStatusPageData, expectedProjectId?: string) {
  try {
    // Get current project context (includes auth verification)
    const { userId, project, organizationId } = await requireProjectContext();
    if (expectedProjectId && expectedProjectId !== project.id) return { success: false, message: PROJECT_MISMATCH_MESSAGE };

    // Check status page creation permission using Better Auth
    try {
      await requirePermissions(
        {
          status_page: ["create"],
        },
        {
          organizationId,
          projectId: project.id,
        }
      );
    } catch (error) {
      console.warn(
        `User ${userId} attempted to create status page without permission:`,
        error
      );
      return await permissionDeniedResult(organizationId, "Insufficient permissions to create status pages");
    }

    const result = await createStatusPageService(
      { userId, organizationId, projectId: project.id, projectName: project.name },
      data
    );

    if (!result.ok) {
      return { success: false, message: result.message, ...(result.field && { field: result.field }) };
    }
    const statusPage = result.data.statusPage;

    // Revalidate the status pages page
    revalidatePath("/status-pages");

    return {
      success: true,
      message: "Status page created successfully",
      statusPage: {
        id: statusPage.id,
        name: statusPage.name,
        headline: statusPage.headline,
        pageDescription: statusPage.pageDescription,
        subdomain: statusPage.subdomain,
        address: statusPage.address,
        status: statusPage.status,
        createdAt: statusPage.createdAt,
        updatedAt: statusPage.updatedAt,
        createdByUserId: userId,
      },
    };
  } catch (error) {
    console.error("Error creating status page:", error);
    return {
      success: false,
      message: "Invalid data provided",
      error,
    };
  }
}
