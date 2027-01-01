"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { permissionDeniedResult } from "@/lib/deletion/org-state";
import { PROJECT_MISMATCH_MESSAGE, requireProjectContext } from "@/lib/project-context";
import { requirePermissions } from "@/lib/rbac/middleware";
import { getOrCreateFirstStatusPage, type FirstStatusPage } from "@/lib/status-pages/service";

type Result = ({ success: true } & FirstStatusPage) | { success: false; message: string; field?: "address" };

/** The draft status page of the setup step, made on the first call. `review`: not for publishing without a look. */
export async function firstStatusPage(monitorId: string, expectedProjectId: string, address?: string): Promise<Result> {
  try {
    const { userId, project, organizationId } = await requireProjectContext();
    if (expectedProjectId !== project.id) return { success: false, message: PROJECT_MISMATCH_MESSAGE };
    try {
      await requirePermissions({ status_page: ["create", "update"] }, { organizationId, projectId: project.id });
    } catch {
      const { message } = await permissionDeniedResult(organizationId, "Insufficient permissions to create status pages");
      return { success: false, message };
    }
    if (!z.string().guid().safeParse(monitorId).success || !z.string().max(255).optional().safeParse(address).success) return { success: false, message: "Invalid data provided" };

    const result = await getOrCreateFirstStatusPage({ userId, organizationId, projectId: project.id, projectName: project.name }, monitorId, address);
    if (!result.ok) return { success: false, message: result.message, field: result.field };
    revalidatePath("/status-pages");
    return { success: true, ...result.data };
  } catch (error) {
    console.error("Error preparing the first status page:", error);
    return { success: false, message: "Could not create the status page. Try again." };
  }
}
