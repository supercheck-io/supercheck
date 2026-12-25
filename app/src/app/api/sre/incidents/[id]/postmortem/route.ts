import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { sreIncidents } from "@/db/schema";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { createLogger } from "@/lib/logger/index";
import { expectedUpdatedAtSchema, postmortemSaveSectionsSchema, postmortemToMarkdown } from "@/lib/sre/postmortem-format";
import { savePostmortem } from "@/lib/sre/postmortem-save";
import { db } from "@/utils/db";
import { requireSreApiPermissions, requireSreIncidentUpdateRateLimit, requireSreSameOriginRequest } from "../../../_auth";

const logger = createLogger({ module: "sre-incident-postmortem-api" }) as { error: (data: unknown, message?: string) => void };

const idSchema = z.string().guid();
const putSchema = z.object({ sections: postmortemSaveSectionsSchema, expectedUpdatedAt: expectedUpdatedAtSchema });

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSreApiPermissions([{ resource: "sre_incident", action: "view" }]);
  if (!auth.success) return auth.response;

  const parsedId = idSchema.safeParse((await params).id);
  if (!parsedId.success) return NextResponse.json({ error: "Invalid incident ID" }, { status: 400 });

  const [incident] = await db
    .select({ incidentNumber: sreIncidents.incidentNumber, title: sreIncidents.title, postmortem: sreIncidents.postmortem })
    .from(sreIncidents)
    .where(and(
      eq(sreIncidents.id, parsedId.data),
      eq(sreIncidents.organizationId, auth.context.organizationId),
      eq(sreIncidents.projectId, auth.context.project.id),
    ))
    .limit(1);

  if (!incident) return NextResponse.json({ error: "Incident not found" }, { status: 404 });
  const { postmortem } = incident;
  return NextResponse.json({
    success: true,
    postmortem: postmortem ? { sections: postmortem.sections, generatedAt: postmortem.generatedAt ?? null, updatedAt: postmortem.updatedAt ?? null } : null,
    markdown: postmortem ? postmortemToMarkdown({ incidentNumber: incident.incidentNumber, title: incident.title, sections: postmortem.sections }) : null,
  });
}

/** PUT { sections, expectedUpdatedAt? }: save the post-mortem sections of a resolved incident. A section left out is saved empty. With expectedUpdatedAt (from GET), a post-mortem changed since answers 409. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = requireSreSameOriginRequest(request);
  if (originError) return originError;
  const auth = await requireSreApiPermissions([{ resource: "sre_incident", action: "update" }]);
  if (!auth.success) return auth.response;
  try {
    const parsedId = idSchema.transform((id) => id.toLowerCase()).safeParse((await params).id);
    if (!parsedId.success) return NextResponse.json({ error: "Invalid incident ID" }, { status: 400 });
    // Six sections of 4000 characters: up to 72 KB of UTF-8, more when the client escapes them.
    const read = await readJsonBody(request, 256 * 1024);
    if (read instanceof NextResponse) return read;
    const parsedBody = putSchema.safeParse(read.body);
    if (!parsedBody.success) return NextResponse.json({ error: "Sections are required. Sections must use the known section names, each 4000 characters or fewer, and expectedUpdatedAt must be an ISO timestamp or null" }, { status: 400 });
    const limited = await requireSreIncidentUpdateRateLimit(auth.context.userId, parsedId.data);
    if (limited) return limited;

    const result = await savePostmortem(
      { organizationId: auth.context.organizationId, projectId: auth.context.project.id, userId: auth.context.userId },
      parsedId.data,
      parsedBody.data.sections,
      parsedBody.data.expectedUpdatedAt,
    );
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.code === "not_found" ? 404 : 409 });
    return NextResponse.json({ success: true, postmortem: result.postmortem });
  } catch (error) {
    logger.error({ error }, "Error saving SRE post-mortem");
    return NextResponse.json({ error: "Failed to save post-mortem" }, { status: 500 });
  }
}
