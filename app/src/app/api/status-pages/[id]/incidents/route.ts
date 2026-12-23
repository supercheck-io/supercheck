import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { createRateLimitHeaders } from "@/lib/api-key-rate-limiter";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import {
  createIncidentSchema,
  createStatusPageIncident,
  httpStatusForIncidentFailure,
  isoInstant,
} from "@/lib/status-page-incident-core";

const uuidSchema = z.string().guid("Invalid status page ID format");

type RouteContext = { params: Promise<{ id: string }> };

const COMPONENT_STATUS_FOR_IMPACT = {
  minor: "degraded_performance",
  major: "partial_outage",
  critical: "major_outage",
} as const;

// Public REST contract. startedAt and resolvedAt together post an incident that already ended.
const bodySchema = z
  .object({
    name: createIncidentSchema.shape.name,
    status: z.enum(["investigating", "identified", "monitoring", "resolved"]).optional(),
    impact: createIncidentSchema.shape.impact,
    message: createIncidentSchema.shape.body,
    componentIds: createIncidentSchema.shape.affectedComponentIds,
    componentStatus: z.enum(["operational", "degraded_performance", "partial_outage", "major_outage"]).optional(),
    notifySubscribers: z.boolean().default(false),
    startedAt: isoInstant.optional(),
    resolvedAt: isoInstant.optional(),
    sreIncidentId: createIncidentSchema.shape.sreIncidentId,
  })
  .strict();

/** POST /api/status-pages/[id]/incidents - posts a public incident (same core as the dashboard). */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) {
      return NextResponse.json({ error: "Invalid status page ID format" }, { status: 400 });
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;

    const read = await readJsonBody(request, undefined, { rejectNul: true });
    if (read instanceof NextResponse) return read;
    const parsed = bodySchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request body" }, { status: 400 });
    }
    const { componentIds, message, notifySubscribers, ...rest } = parsed.data;
    const retrospective = Boolean(rest.startedAt || rest.resolvedAt);
    // "none" has no component status of its own; guessing Operational would hide a real outage on the page.
    if (rest.impact === "none" && !rest.componentStatus) {
      return NextResponse.json({ error: "componentStatus is required when impact is none" }, { status: 400 });
    }

    const result = await createStatusPageIncident(authCtx, {
      ...rest,
      status: rest.status ?? (retrospective ? "resolved" : "investigating"),
      statusPageId: id,
      body: message,
      affectedComponentIds: componentIds,
      componentStatus: rest.componentStatus ?? COMPONENT_STATUS_FOR_IMPACT[rest.impact as "minor" | "major" | "critical"],
      deliverNotifications: notifySubscribers,
    });
    if (!result.success) {
      if (result.forbidden) return await permissionDeniedResponse(authCtx.organizationId, result.message);
      return NextResponse.json({ error: result.message }, { status: httpStatusForIncidentFailure(result), headers: result.limit ? createRateLimitHeaders(result.limit) : undefined });
    }
    const { incident } = result;
    return NextResponse.json(
      {
        incident: {
          id: incident.id,
          statusPageId: incident.statusPageId,
          name: incident.name,
          status: incident.status,
          impact: incident.impact,
          createdAt: incident.createdAt,
          resolvedAt: incident.resolvedAt,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) },
      );
    }
    console.error("Error creating status page incident:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
