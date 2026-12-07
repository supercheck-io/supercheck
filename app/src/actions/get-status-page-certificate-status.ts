"use server";

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { requireProjectContext } from "@/lib/project-context";
import { requirePermissions } from "@/lib/rbac/middleware";
import { getCustomHostnameStatus, isCloudflareSaasEnabled } from "@/lib/cloudflare-custom-hostnames";

export type StatusPageCertificateStatus = "active" | "pending" | "missing" | "unavailable";

/** HTTPS certificate state of a verified Cloud custom domain, for the Settings tab. */
export async function getStatusPageCertificateStatus(
  statusPageId: string
): Promise<{ status: StatusPageCertificateStatus | null }> {
  if (!z.string().uuid().safeParse(statusPageId).success) return { status: null };
  const { organizationId, project } = await requireProjectContext();
  await requirePermissions({ status_page: ["view"] }, { organizationId, projectId: project.id });

  const page = await db.query.statusPages.findFirst({
    where: and(
      eq(statusPages.id, statusPageId),
      eq(statusPages.organizationId, organizationId),
      eq(statusPages.projectId, project.id)
    ),
    columns: { customDomain: true, customDomainVerified: true },
  });
  // Self-hosted installs and unverified domains have no Cloudflare certificate to report.
  if (!page?.customDomain || !page.customDomainVerified || !isCloudflareSaasEnabled()) return { status: null };

  try {
    const edge = await getCustomHostnameStatus(page.customDomain);
    if (!edge) return { status: "missing" };
    return { status: edge.status === "active" && edge.sslStatus === "active" ? "active" : "pending" };
  } catch (error) {
    console.error("Cloudflare certificate status lookup failed", {
      statusPageId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "unavailable" };
  }
}
