"use server";

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { requireProjectContext } from "@/lib/project-context";
import { requirePermissions } from "@/lib/rbac/middleware";
import { certificateState, getCustomHostnameStatus, isCloudflareSaasEnabled } from "@/lib/cloudflare-custom-hostnames";

// Cloudflare's API budget is shared by every tenant: answer repeated polls for an active certificate from a short per-process cache.
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { at: number; status: StatusPageCertificateStatus }>();

export type StatusPageCertificateStatus = "active" | "pending" | "missing" | "unavailable";

/** HTTPS certificate state of a verified Cloud custom domain, for the Settings tab. */
export async function getStatusPageCertificateStatus(
  statusPageId: string
): Promise<{ status: StatusPageCertificateStatus | null }> {
  if (!z.string().guid().safeParse(statusPageId).success) return { status: null };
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

  const cached = cache.get(page.customDomain);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return { status: cached.status };
  try {
    const edge = await getCustomHostnameStatus(page.customDomain);
    const status: StatusPageCertificateStatus = certificateState(edge);
    if (cache.size > 1000) cache.clear(); // shortcut: crude bound, fine for one zone's hostnames
    if (status === "active") cache.set(page.customDomain, { at: Date.now(), status }); // other states change soon
    return { status };
  } catch (error) {
    console.error("Cloudflare certificate status lookup failed", {
      statusPageId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "unavailable" };
  }
}
