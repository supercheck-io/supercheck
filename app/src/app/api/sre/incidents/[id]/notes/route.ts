import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { readJsonBody } from "@/lib/http/read-capped-json";
import { createLogger } from "@/lib/logger/index";
import { addIncidentUpdate, MAX_INCIDENT_UPDATE_LENGTH } from "@/lib/sre/incident-lifecycle";
import { requireSreApiPermissions, requireSreIncidentUpdateRateLimit, requireSreSameOriginRequest } from "../../../_auth";

const logger = createLogger({ module: "sre-incident-notes-api" }) as { error: (data: unknown, message?: string) => void };

const bodySchema = z.object({
  /** Chosen by the caller, so sending the same note again never adds a second one. */
  requestId: z.string().guid().transform((id) => id.toLowerCase()).optional(),
  text: z.string().trim().min(1, "A note is required").max(MAX_INCIDENT_UPDATE_LENGTH, `The note must be ${MAX_INCIDENT_UPDATE_LENGTH} characters or fewer`),
});

/** POST { text, requestId? }: add a note to the incident timeline. It never posts to a public status page. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = requireSreSameOriginRequest(request);
  if (originError) return originError;
  const auth = await requireSreApiPermissions([{ resource: "sre_incident", action: "update" }]);
  if (!auth.success) return auth.response;
  try {
    const parsedId = z.string().guid().transform((id) => id.toLowerCase()).safeParse((await params).id);
    if (!parsedId.success) return NextResponse.json({ error: "Invalid incident ID" }, { status: 400 });
    const read = await readJsonBody(request, 64 * 1024);
    if (read instanceof NextResponse) return read;
    const parsedBody = bodySchema.safeParse(read.body);
    if (!parsedBody.success) return NextResponse.json({ error: parsedBody.error.issues[0]?.message ?? "A note is required" }, { status: 400 });
    const limited = await requireSreIncidentUpdateRateLimit(auth.context.userId, parsedId.data);
    if (limited) return limited;

    const result = await addIncidentUpdate(
      { organizationId: auth.context.organizationId, projectId: auth.context.project.id, userId: auth.context.userId },
      parsedId.data,
      parsedBody.data.text,
      parsedBody.data.requestId,
    );
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.code === "not_found" ? 404 : 400 });
    }
    return NextResponse.json({ success: true, incident: result.incident, message: `Note added to incident #${result.incident.incidentNumber}` });
  } catch (error) {
    logger.error({ error }, "Error adding SRE incident note");
    return NextResponse.json({ error: "Failed to add note" }, { status: 500 });
  }
}
