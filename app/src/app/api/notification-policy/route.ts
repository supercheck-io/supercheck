import { NextRequest, NextResponse } from "next/server";

import { authErrorStatus, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { getNotificationPolicy, saveNotificationPolicy } from "@/lib/sre/notification-policy";
import { expectedUpdatedAtSchema } from "@/lib/sre/postmortem-format";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";

const MAX_BODY_BYTES = 8_192;

/** The current project's incident policy (CLI and API callers; the UI uses the server action). */
export async function GET() {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("project", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const { autoInvestigateEnabledAt, updatedAt, ...policy } = await getNotificationPolicy(context.project.id);
    // Beside the policy, not in it: older clients send the whole policy back, and an unknown field is refused.
    return NextResponse.json({
      policy: { ...policy, autoInvestigateEnabledAt: autoInvestigateEnabledAt?.toISOString() ?? null },
      updatedAt: updatedAt?.toISOString() ?? null,
    });
  } catch (error) {
    if (isAuthError(error)) return NextResponse.json({ error: (error as Error).message }, { status: authErrorStatus(error) });
    return NextResponse.json({ error: "Failed to load the notification policy" }, { status: 500 });
  }
}

/** Replaces the current project's incident policy. Same validation as the settings dialog. With `expectedUpdatedAt` (from GET), a policy saved since is kept (409). */
export async function PUT(req: NextRequest) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(req, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("project", "update", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to update the notification policy");
    }
    const read = await readJsonBody(req, MAX_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    // A read-modify-write sends back what GET returned; the stamp is server-owned, so drop it rather than reject.
    const { autoInvestigateEnabledAt: _ignored, expectedUpdatedAt, ...body } = read.body as Record<string, unknown>;
    const expected = expectedUpdatedAtSchema.safeParse(expectedUpdatedAt);
    if (!expected.success) return NextResponse.json({ error: "expectedUpdatedAt must be an ISO timestamp or null" }, { status: 400 });
    const result = await saveNotificationPolicy(
      { organizationId: context.organizationId, projectId: context.project.id, userId: context.userId },
      body,
      expected.data,
    );
    if (!result.success) return NextResponse.json({ error: result.error }, { status: result.conflict ? 409 : 400 });
    return GET();
  } catch (error) {
    if (isAuthError(error)) return NextResponse.json({ error: (error as Error).message }, { status: authErrorStatus(error) });
    return NextResponse.json({ error: "Failed to save the notification policy" }, { status: 500 });
  }
}
