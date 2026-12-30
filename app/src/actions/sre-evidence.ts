"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { generateEvidenceBrief } from "@/lib/sre/evidence-brief-generator";
import { runSreEvidenceBriefGeneration } from "@/lib/sre/evidence-brief-orchestrator";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { checkSreEvidenceBriefRateLimit } from "@/lib/sre/sre-rate-limiter";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
import { isSreEnabled } from "@/sre/lib/feature-gates";

import { permissionDeniedResult } from "@/lib/deletion/org-state";
const generateBriefSchema = z.object({
  incidentId: z.string().guid(),
});

export type GenerateSreEvidenceBriefResult =
  | {
      success: true;
      message: string;
      brief: {
        suspectedFailureDomain: string;
        summary: string;
        confidenceScore: number | null;
        citedEvidenceIds: string[];
        provider: "ai" | "fallback";
      };
      evidenceCount: number;
    }
  | { success: false; error: string };

export async function generateSreEvidenceBrief(input: {
  incidentId: string;
}): Promise<GenerateSreEvidenceBriefResult> {
  try {
    const parsed = generateBriefSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid incident ID" };
    }

    if (!isSreEnabled()) return { success: false, error: "Copilot is disabled" };

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canInvestigate = checkPermissionWithContext(
      "sre_incident",
      "investigate",
      {
        userId,
        organizationId,
        orgPendingDeletion,
        project,
      },
    );

    if (!canInvestigate) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to investigate this incident");
    }

    await subscriptionService.blockUntilSubscribed(organizationId, { allowTrial: false });
    await subscriptionService.requireValidPolarCustomer(organizationId, { allowTrial: false });

    const rateLimit = await checkSreEvidenceBriefRateLimit(
      userId,
      parsed.data.incidentId,
    );
    if (!rateLimit.allowed) {
      if (rateLimit.unavailable) {
        return {
          success: false,
          error:
            "Evidence brief rate limiter is temporarily unavailable. Try again shortly.",
        };
      }

      return {
        success: false,
        error:
          "Evidence brief generation rate limit reached. Wait a moment and try again.",
      };
    }

    const result = await runSreEvidenceBriefGeneration({
      userId,
      organizationId,
      projectId: project.id,
      incidentId: parsed.data.incidentId,
      generateBrief: generateEvidenceBrief,
    });

    if (!result.success) {
      return result;
    }

    revalidatePath("/incidents");
    revalidatePath(`/incidents/${parsed.data.incidentId}`);

    return {
      success: true,
      message: result.message,
      brief: {
        suspectedFailureDomain: result.brief.suspectedFailureDomain,
        summary: result.brief.summary,
        confidenceScore: result.brief.confidenceScore,
        citedEvidenceIds: result.brief.citedEvidenceIds,
        provider: result.brief.provider,
      },
      evidenceCount: result.evidenceCount,
    };
  } catch (error) {
    if (error instanceof SubscriptionAccessDeniedError) {
      return { success: false, error: error.message };
    }
    console.error("Error generating SRE evidence brief:", error);
    return {
      success: false,
      error: "Failed to generate native evidence brief",
    };
  }
}
