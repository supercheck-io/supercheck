import { isSreEnabled } from "@/sre/lib/feature-gates";
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { streamEvidenceBrief } from "@/lib/sre/evidence-brief-generator";
import { runSreEvidenceBriefGeneration } from "@/lib/sre/evidence-brief-orchestrator";
import { requireAuthContext } from "@/lib/auth-context";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { createLogger } from "@/lib/logger/index";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { checkSreEvidenceBriefRateLimit } from "@/lib/sre/sre-rate-limiter";
import { startSseKeepalive } from "@/sre/lib/sse-stream";
import { requireSreSameOriginRequest, requireSreSubscription, sreAuthErrorResponse } from "../../_auth";

const MAX_BODY_BYTES = 4 * 1024;

const requestSchema = z.object({
  incidentId: z.string().guid(),
});

const streamLogger = createLogger({ module: "sre-evidence-brief-stream" }) as {
  error: (data: unknown, msg?: string) => void;
};

const encoder = new TextEncoder();

function encodeData(data: unknown) {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
}

export async function POST(request: NextRequest) {
  const sameOriginError = requireSreSameOriginRequest(request);
  if (sameOriginError) {
    return sameOriginError;
  }

  let context: Awaited<ReturnType<typeof requireAuthContext>>;
  try {
    context = await requireAuthContext();
  } catch (error) {
    return sreAuthErrorResponse(error, "Unable to authorize this evidence brief");
  }
  const { userId, organizationId, orgPendingDeletion, project } = context;
  // Authenticate before reading the body, so an anonymous caller cannot make us buffer one.
  const read = await readJsonBody(request, MAX_BODY_BYTES);
  if (read instanceof NextResponse) return read;
  const parsedBody = requestSchema.safeParse(read.body);
  if (!parsedBody.success) {
    return NextResponse.json(
      { success: false, error: "Invalid incident ID" },
      { status: 400 },
    );
  }
  const parsed = parsedBody.data;
  if (!isSreEnabled()) {
    return NextResponse.json(
      { error: "Copilot is disabled", code: "feature_disabled", enabledBy: "SRE_ENABLED" },
      { status: 503 },
    );
  }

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
  const canRunInvestigation = checkPermissionWithContext(
    "sre_investigation",
    "investigate",
    {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    },
  );

  if (!canInvestigate || !canRunInvestigation) {
    return permissionDeniedResponse(organizationId, "Insufficient permissions to investigate this incident");
  }

  const subscriptionError = await requireSreSubscription(context.organizationId, { allowTrial: false });
  if (subscriptionError) return subscriptionError;

  const rateLimit = await checkSreEvidenceBriefRateLimit(
    userId,
    parsed.incidentId,
  );
  if (!rateLimit.allowed) {
    const retryAfter = rateLimit.unavailable || !rateLimit.resetTime
      ? 60
      : Math.max(1, Math.ceil((rateLimit.resetTime - Date.now()) / 1000));
    return NextResponse.json(
      {
        success: false,
        error: rateLimit.unavailable
          ? "Evidence brief rate limiter is temporarily unavailable. Try again shortly."
          : "Evidence brief generation rate limit reached. Wait a moment and try again.",
      },
      { status: rateLimit.unavailable ? 503 : 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  let cancelled = false;
  const cancellation = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (data: unknown) => {
        if (!cancelled && !request.signal.aborted) controller.enqueue(encodeData(data));
      };
      const stopKeepalive = startSseKeepalive(controller);

      try {
        const result = await runSreEvidenceBriefGeneration({
          userId,
          organizationId,
          projectId: project.id,
          incidentId: parsed.incidentId,
          generateBrief: (input) =>
            streamEvidenceBrief(input, (chunk) => {
              send({ type: "content", content: chunk });
            }, AbortSignal.any([request.signal, cancellation.signal])),
        });

        if (!result.success) {
          send({ type: "error", error: result.error });
          return;
        }

        revalidatePath("/incidents");
        revalidatePath(`/incidents/${parsed.incidentId}`);

        send({
          type: "done",
          message: result.message,
          evidenceCount: result.evidenceCount,
          connectorEvidenceCount: result.connectorEvidenceCount,
          investigationRunId: result.investigationRunId,
          brief: {
            suspectedFailureDomain: result.brief.suspectedFailureDomain,
            summary: result.brief.summary,
            confidenceScore: result.brief.confidenceScore,
            citedEvidenceIds: result.brief.citedEvidenceIds,
            provider: result.brief.provider,
          },
        });
      } catch (error) {
        streamLogger.error(
          { err: error },
          "Error streaming SRE evidence brief",
        );
        send({
          type: "error",
          error: "Failed to generate evidence brief",
        });
      } finally {
        stopKeepalive();
        if (!cancelled) controller.close();
      }
    },
    cancel() { cancelled = true; cancellation.abort(); },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
