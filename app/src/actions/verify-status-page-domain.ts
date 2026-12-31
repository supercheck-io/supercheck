"use server";

import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { requireProjectContext } from "@/lib/project-context";
import { permissionDeniedResult } from "@/lib/deletion/org-state";
import { hasPermission } from "@/lib/rbac/middleware";
import { checkFeatureAvailability } from "@/lib/middleware/plan-enforcement";
import { revalidatePath } from "next/cache";
import { resolve4, resolve6, resolveCname, resolveTxt } from "node:dns/promises";
import { z } from "zod";
import { logAuditEvent } from "@/lib/audit-logger";
import {
  getStatusPageCustomDomainConfigError,
  getEffectiveStatusPageCnameTarget,
  getEffectiveStatusPageDomain,
  getStatusPageDomainVerificationTargets,
  isReservedStatusPageHostname,
} from "@/lib/status-page-domain";
import { getStatusPageCustomDomainTargetResolutionError, getStatusPageDomainOwnershipRecord } from "@/lib/status-page-domain-guidance";
import { isCloudHosted } from "@/lib/feature-flags";
import { certificateState, ensureCustomHostname, isCloudflareSaasEnabled, removeCustomHostnameQuietly } from "@/lib/cloudflare-custom-hostnames";

// UUID validation schema
const uuidSchema = z.string().guid("Invalid status page ID");

export async function verifyStatusPageDomain(statusPageId: string) {
  try {
    // Validate UUID format first
    const parseResult = uuidSchema.safeParse(statusPageId);
    if (!parseResult.success) {
      return {
        success: false,
        message: "Invalid status page ID format",
      };
    }

    const { userId, organizationId, project } = await requireProjectContext();
    if (!(await hasPermission("status_page", "update", { organizationId, projectId: project.id }))) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to verify status page domains");
    }

    const availability = await checkFeatureAvailability(organizationId, "customDomains");
    if (!availability.available) {
      return { success: false, message: availability.error ?? "Custom domains are not available on your plan." };
    }

    // SECURITY: Get status page with ownership verification
    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, statusPageId),
        eq(statusPages.organizationId, organizationId),
        eq(statusPages.projectId, project.id)
      ),
    });

    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to verify domain for status page ${statusPageId} without ownership`
      );
      return {
        success: false,
        message: "Status page not found or access denied",
      };
    }

    if (!statusPage.customDomain) {
      return {
        success: false,
        message: "No custom domain configured",
      };
    }

    const customDomainConfigError = getStatusPageCustomDomainConfigError();
    if (customDomainConfigError) {
      return {
        success: false,
        message: customDomainConfigError,
      };
    }

    const baseDomain = getEffectiveStatusPageDomain();
    const customDomainCnameTarget = getEffectiveStatusPageCnameTarget();
    if (isReservedStatusPageHostname(statusPage.customDomain, baseDomain)) {
      return {
        success: false,
        message: `Custom domain cannot use ${baseDomain} or its subdomains. Use a separate hostname and point its CNAME to ${customDomainCnameTarget}.`,
      };
    }

    // Verify DNS
    let cnameLookupDone = false;
    try {
      const cnames = await resolveCname(statusPage.customDomain);
      cnameLookupDone = true;
      const validTargets = getStatusPageDomainVerificationTargets();

      // SECURITY: Use exact canonical hostname matching (case-insensitive, trailing-dot normalized)
      // DNS CNAME records may include a trailing dot (e.g., "supercheck.io.")
      const normalizeDnsName = (name: string) =>
        name.toLowerCase().replace(/\.$/, "");

      const matchedTargets = cnames.filter((cname) =>
        validTargets.some(
          (target) => normalizeDnsName(cname) === normalizeDnsName(target)
        )
      );

      const targetHasAddress = async (hostname: string): Promise<boolean> => {
        const normalizedHostname = normalizeDnsName(hostname);
        const [aRecordResult, aaaaRecordResult] = await Promise.allSettled([
          resolve4(normalizedHostname),
          resolve6(normalizedHostname),
        ]);

        const hasIpv4 =
          aRecordResult.status === "fulfilled" && aRecordResult.value.length > 0;
        const hasIpv6 =
          aaaaRecordResult.status === "fulfilled" &&
          aaaaRecordResult.value.length > 0;

        return hasIpv4 || hasIpv6;
      };

      if (matchedTargets.length > 0) {
        const targetResolutionChecks = await Promise.all(
          matchedTargets.map((target) => targetHasAddress(target))
        );
        const hasReachableTarget = targetResolutionChecks.some(Boolean);

        if (!hasReachableTarget) {
          return {
            success: false,
            message: getStatusPageCustomDomainTargetResolutionError(
              matchedTargets
            ),
          };
        }

        const ownership = getStatusPageDomainOwnershipRecord(statusPage.customDomain, statusPage.id);
        let txtRecords: string[][] = [];
        try { txtRecords = await resolveTxt(ownership.name); } catch { /* missing proof is rejected below */ }
        if (!txtRecords.some((record) => record.join("") === ownership.value)) {
          return { success: false, message: `Add a TXT record at ${ownership.name} with value ${ownership.value}, then verify again.` };
        }

        // Cloud serves custom domains through Cloudflare for SaaS: register the hostname so
        // Cloudflare issues its certificate. Without that the domain would verify but never load.
        let certificatePending = false;
        if (isCloudHosted()) {
          if (!isCloudflareSaasEnabled()) {
            console.error("Custom domain verification blocked: CLOUDFLARE_SAAS_API_TOKEN is not set");
            return { success: false, message: "Custom domains are temporarily unavailable. Try again later." };
          }
          try {
            const edge = await ensureCustomHostname(statusPage.customDomain);
            certificatePending = certificateState(edge) !== "active";
          } catch (edgeError) {
            console.error("Cloudflare custom hostname registration failed", {
              statusPageId,
              error: edgeError instanceof Error ? edgeError.message : String(edgeError),
            });
            return { success: false, message: "DNS records are correct, but HTTPS setup could not start. Verify again in a minute." };
          }
        }

        // DNS ownership proof belongs to this page and this exact hostname.
        const verified = await db
          .update(statusPages)
          .set({
            customDomainVerified: true,
            customDomainLastCheckedAt: new Date(),
            customDomainMissingProofChecks: 0,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(statusPages.id, statusPageId),
              eq(statusPages.organizationId, organizationId),
              eq(statusPages.projectId, project.id),
              eq(statusPages.customDomain, statusPage.customDomain)
            )
          ).returning({ id: statusPages.id });
        if (!verified.length) {
          // The domain changed while we registered it; drop the registration unless a page still holds it.
          await removeCustomHostnameQuietly(statusPage.customDomain);
          return { success: false, message: "Domain configuration changed. Verify again." };
        }

        // Log audit event
        await logAuditEvent({
          userId,
          action: "status_page_domain_verified",
          resource: "status_page",
          resourceId: statusPageId,
          metadata: {
            organizationId,
            projectId: project.id,
            domain: statusPage.customDomain,
          },
          success: true,
        });

        revalidatePath(`/status-pages/${statusPageId}`);

        return {
          success: true,
          message: certificatePending
            ? "Domain verified. The HTTPS certificate is being issued; the page loads once it is active, usually within a few minutes."
            : "Domain verified successfully!",
        };
      } else {
        return {
          success: false,
          message: `CNAME record found but points to ${cnames.join(", ")}. It should point to ${customDomainCnameTarget}`,
        };
      }
    } catch (cnameError) {
      // Only a failed CNAME lookup is a DNS problem; a later DB or audit failure is an unexpected error.
      if (cnameLookupDone) throw cnameError;
      // CNAME resolution failed — this commonly happens when a CDN or DNS
      // provider (e.g. Cloudflare with proxy enabled) flattens the CNAME
      // into A/AAAA records. Detect this case and give the user a specific,
      // actionable error message instead of the generic "not propagated" one.
      try {
        const [aResult, aaaaResult] = await Promise.allSettled([
          resolve4(statusPage.customDomain),
          resolve6(statusPage.customDomain),
        ]);

        const hasAddressRecords =
          (aResult.status === "fulfilled" && aResult.value.length > 0) ||
          (aaaaResult.status === "fulfilled" && aaaaResult.value.length > 0);

        if (hasAddressRecords) {
          return {
            success: false,
            // Cloud serves HTTPS itself and needs the CNAME visible; self-hosted may proxy again once verified.
            message:
              `No CNAME found: ${statusPage.customDomain} has A or AAAA records instead. Replace them with a CNAME to ${customDomainCnameTarget}; a root domain such as example.com cannot have one, so use a subdomain. ` +
              (isCloudHosted()
                ? `If a proxy such as Cloudflare hides the CNAME, set it to "DNS only" (grey cloud) and keep it that way.`
                : `If a proxy such as Cloudflare hides the CNAME, set it to "DNS only" (grey cloud) to verify, then you can turn the proxy back on.`),
          };
        }
      } catch {
        // A/AAAA lookup also failed — fall through to generic message
      }

      console.error("DNS resolution error:", cnameError);
      return {
        success: false,
        message: `No CNAME record found for ${statusPage.customDomain}. Add a CNAME to ${customDomainCnameTarget}, wait for DNS to update, then verify again.`,
      };
    }
  } catch (error) {
    console.error("Error verifying status page domain:", error);
    return {
      success: false,
      message: "An unexpected error occurred during verification",
    };
  }
}
