import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { storedRootCause } from "@/lib/sre/evidence-brief-summary";
import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { sreIncidents, sreServices } from "@/db/schema";
import { db } from "@/utils/db";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { createLogger } from "@/lib/logger/index";
import { editIncident, INCIDENT_EDIT_STATUSES, INCIDENT_SEVERITIES } from "@/lib/sre/incident-edit";
import { requireSreApiPermissions, requireSreIncidentUpdateRateLimit, requireSreSameOriginRequest } from "../../_auth";

const logger = createLogger({ module: "sre-incident-edit-api" }) as { error: (data: unknown, message?: string) => void };

const idSchema = z.string().guid();
// Fields left out keep their stored value; resolving goes through POST .../resolve, which takes a summary.
const patchSchema = z
  .object({
    status: z.enum(INCIDENT_EDIT_STATUSES).optional(),
    title: z.string().trim().min(1, "Incident title is required").max(500, "Incident title is too long").optional(),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
    primaryServiceId: z.string().guid().transform((id) => id.toLowerCase()).nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "Pass at least one field to change" });

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSreApiPermissions([{ resource: "sre_incident", action: "view" }]);
  if (!auth.success) return auth.response;

  const parsedId = idSchema.safeParse((await params).id);
  if (!parsedId.success) return NextResponse.json({ error: "Invalid incident ID" }, { status: 400 });

  const [incident] = await db
    .select({
      id: sreIncidents.id,
      incidentNumber: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      severity: sreIncidents.severity,
      status: sreIncidents.status,
      alertCount: sreIncidents.alertCount,
      lastAlertAt: sreIncidents.lastAlertAt,
      primaryServiceId: sreIncidents.primaryServiceId,
      primaryServiceName: sreServices.name,
      assigneeUserId: sreIncidents.assigneeUserId,
      acknowledgedAt: sreIncidents.acknowledgedAt,
      acknowledgedByUserId: sreIncidents.acknowledgedByUserId,
      commanderUserId: sreIncidents.commanderUserId,
      mitigatedAt: sreIncidents.mitigatedAt,
      resolutionSummary: sreIncidents.resolutionSummary,
      rootCauseSummary: sreIncidents.rootCauseSummary,
      confidenceScore: sreIncidents.confidenceScore,
      resolvedAt: sreIncidents.resolvedAt,
      verifiedAt: sreIncidents.verifiedAt,
      createdAt: sreIncidents.createdAt,
      reopenedAt: sreIncidents.reopenedAt,
      updatedAt: sreIncidents.updatedAt,
    })
    .from(sreIncidents)
    .leftJoin(sreServices, eq(sreIncidents.primaryServiceId, sreServices.id))
    .where(and(
      eq(sreIncidents.id, parsedId.data),
      eq(sreIncidents.organizationId, auth.context.organizationId),
      eq(sreIncidents.projectId, auth.context.project.id),
    ))
    .limit(1);

  if (!incident) return NextResponse.json({ error: "Incident not found" }, { status: 404 });
  // statusLabel is the user-facing status (six values); status stays the stored value.
  return NextResponse.json({ success: true, incident: { ...incident, confidenceScore: incident.confidenceScore == null ? null : Number(incident.confidenceScore), rootCauseSummary: storedRootCause(incident.rootCauseSummary), statusLabel: getDisplayStatus(incident.status, incident.acknowledgedAt).label } });
}

/** PATCH { status?, title?, severity?, primaryServiceId? }: change an incident's status or details. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = requireSreSameOriginRequest(request);
  if (originError) return originError;
  const auth = await requireSreApiPermissions([{ resource: "sre_incident", action: "update" }]);
  if (!auth.success) return auth.response;
  try {
    const parsedId = idSchema.transform((id) => id.toLowerCase()).safeParse((await params).id);
    if (!parsedId.success) return NextResponse.json({ error: "Invalid incident ID" }, { status: 400 });
    const read = await readJsonBody(request, 64 * 1024);
    if (read instanceof NextResponse) return read;
    const parsedBody = patchSchema.safeParse(read.body);
    if (!parsedBody.success) return NextResponse.json({ error: parsedBody.error.issues[0]?.message ?? "Invalid incident details" }, { status: 400 });
    const limited = await requireSreIncidentUpdateRateLimit(auth.context.userId, parsedId.data);
    if (limited) return limited;

    const result = await editIncident(
      { organizationId: auth.context.organizationId, projectId: auth.context.project.id, userId: auth.context.userId },
      { id: parsedId.data, ...parsedBody.data },
    );
    if (!result.success) {
      const status = result.stale || result.conflict ? 409 : result.notFound ? 404 : 400;
      return NextResponse.json({ error: result.error, ...(result.fieldErrors ? { fieldErrors: result.fieldErrors } : {}) }, { status });
    }
    return NextResponse.json({ success: true, incident: result.incident, changed: result.changed !== false, message: result.message });
  } catch (error) {
    logger.error({ error }, "Error updating SRE incident");
    return NextResponse.json({ error: "Failed to update incident" }, { status: 500 });
  }
}
