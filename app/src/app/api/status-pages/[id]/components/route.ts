import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import {
  createComponent,
  createComponentFieldsSchema,
  httpStatusForServiceError,
  listComponents,
  toComponentDto,
} from "@/lib/status-pages/service";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
const uuidSchema = z.string().uuid("Invalid status page ID format");

type RouteContext = { params: Promise<{ id: string }> };

// Public REST contract: name, description, monitorIds, position (plus the
// optional component settings the dashboard also exposes).
const createBodySchema = createComponentFieldsSchema.strict();

/** GET /api/status-pages/[id]/components - components ordered by position. */
export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) {
      return NextResponse.json({ error: "Invalid status page ID format" }, { status: 400 });
    }

    const authCtx = await requireAuthContext();
    if (!checkPermissionWithContext("status_page", "view", authCtx)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const result = await listComponents(
      {
        userId: authCtx.userId,
        organizationId: authCtx.organizationId,
        projectId: authCtx.project.id,
        projectName: authCtx.project.name,
      },
      id
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message },
        { status: httpStatusForServiceError(result.code) }
      );
    }
    return NextResponse.json({ components: result.data.components });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error listing components:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** POST /api/status-pages/[id]/components - creates a component. */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) {
      return NextResponse.json({ error: "Invalid status page ID format" }, { status: 400 });
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("status_page", "update", authCtx)) {
      return await permissionDeniedResponse(authCtx.organizationId, "Insufficient permissions to create components");
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body: unknown = read.body;

    const parsed = createBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid request body" },
        { status: 400 }
      );
    }

    // Pass the raw body so "status was not provided" is detected like the dashboard action does.
    const result = await createComponent(
      {
        userId: authCtx.userId,
        organizationId: authCtx.organizationId,
        projectId: authCtx.project.id,
        projectName: authCtx.project.name,
      },
      id,
      body as z.input<typeof createComponentFieldsSchema>
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message },
        { status: httpStatusForServiceError(result.code) }
      );
    }

    return NextResponse.json(
      { component: toComponentDto(result.data.component, result.data.monitorIds) },
      { status: 201 }
    );
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error creating component:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
