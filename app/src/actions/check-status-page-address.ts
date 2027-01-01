"use server";

import { z } from "zod";
import { PROJECT_MISMATCH_MESSAGE, requireProjectContext } from "@/lib/project-context";
import { hasPermission } from "@/lib/rbac/middleware";
import { checkStatusPageAddressCheckRateLimit } from "@/lib/session-security";
import { checkAddress, type AddressCheck } from "@/lib/status-pages/address-claim";

const inputSchema = z.object({ address: z.string().min(1).max(255), statusPageId: z.string().guid().optional() });

/** Whether an address is free, for the field that asks while typing. Saving checks again. */
export async function checkStatusPageAddress(
  input: z.input<typeof inputSchema>,
  expectedProjectId?: string,
): Promise<({ success: true } & AddressCheck) | { success: false; message: string }> {
  try {
    const { userId, organizationId, project } = await requireProjectContext();
    if (expectedProjectId && expectedProjectId !== project.id) return { success: false, message: PROJECT_MISMATCH_MESSAGE };
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return { success: false, message: "Invalid data provided" };
    const { address, statusPageId } = parsed.data;
    if (!(await hasPermission("status_page", statusPageId ? "update" : "create", { organizationId, projectId: project.id }))) {
      return { success: false, message: "Insufficient permissions" };
    }
    if (!(await checkStatusPageAddressCheckRateLimit(userId)).allowed) return { success: false, message: "Too many checks" };
    return { success: true, ...(await checkAddress(address, organizationId, statusPageId ? { projectId: project.id, statusPageId } : undefined)) };
  } catch (error) {
    console.error("Error checking a status page address:", error);
    return { success: false, message: "Could not check the address" };
  }
}
