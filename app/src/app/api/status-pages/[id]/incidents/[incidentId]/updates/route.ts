import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { createRateLimitHeaders } from "@/lib/api-key-rate-limiter";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { httpStatusForIncidentFailure, updateStatusPageIncident } from "@/lib/status-page-incident-core";

const uuidSchema = z.string().guid();

type RouteContext = { params: Promise<{ id: string; incidentId: string }> };

// Public REST contract: posting status "resolved" resolves the incident.
const bodySchema = z
  .object({
    status: z.enum(["investigating", "identified", "monitoring", "resolved"]),
    message: z.string().min(1, "Update message is required").max(10000, "Update message too long"),
    notifySubscribers: z.boolean().default(false),
    // Default: components are restored when this update first resolves the incident, never on a follow-up note.
    restoreComponentStatus: z.boolean().optional(),
  })
  .strict();

// What the caller saw the incident at. In the address, since a server that does not know it refuses extra body fields.
const expectedStatusSchema = z.enum(["investigating", "identified", "monitoring", "resolved", "scheduled"]).optional();

/** POST /api/status-pages/[id]/incidents/[incidentId]/updates - posts an update (same core as the dashboard). */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id, incidentId } = await context.params;
    if (!uuidSchema.safeParse(id).success || !uuidSchema.safeParse(incidentId).success) {
      return NextResponse.json({ error: "Invalid ID format" }, { status: 400 });
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;

    const expected = expectedStatusSchema.safeParse(request.nextUrl.searchParams.get("expectedStatus") ?? undefined);
    if (!expected.success) return NextResponse.json({ error: "Invalid expectedStatus" }, { status: 400 });

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const parsed = bodySchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request body" }, { status: 400 });
    }
    const { status, message, notifySubscribers, restoreComponentStatus } = parsed.data;

    const result = await updateStatusPageIncident(authCtx, {
      incidentId,
      statusPageId: id,
      status,
      body: message,
      deliverNotifications: notifySubscribers,
      restoreComponentStatus: restoreComponentStatus ?? false,
    }, { restoreWhenOpen: status === "resolved" && restoreComponentStatus === undefined, expectedStatus: expected.data });
    if (!result.success) {
      if (result.forbidden) return await permissionDeniedResponse(authCtx.organizationId, result.message);
      return NextResponse.json({ error: result.message }, { status: httpStatusForIncidentFailure(result), headers: result.limit ? createRateLimitHeaders(result.limit) : undefined });
    }
    const { incident } = result;
    return NextResponse.json(
      { incident: { id: incident.id, statusPageId: incident.statusPageId, name: incident.name, status: incident.status, resolvedAt: incident.resolvedAt }, ...(result.reopened ? { reopened: true } : {}) },
      { status: 201 },
    );
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) },
      );
    }
    console.error("Error posting status page incident update:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
