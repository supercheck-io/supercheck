import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import {
  deleteComponent,
  httpStatusForServiceError,
  toComponentDto,
  updateComponent,
  updateComponentFieldsSchema,
} from "@/lib/status-pages/service";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
const idsSchema = z.object({
  id: z.string().guid("Invalid status page ID format"),
  componentId: z.string().guid("Invalid component ID format"),
});

type RouteContext = { params: Promise<{ id: string; componentId: string }> };

const updateBodySchema = updateComponentFieldsSchema.strict();

/** PUT /api/status-pages/[id]/components/[componentId] - updates a component. */
export async function PUT(request: NextRequest, context: RouteContext) {
  try {
    const ids = idsSchema.safeParse(await context.params);
    if (!ids.success) {
      return NextResponse.json(
        { error: ids.error.issues[0]?.message || "Invalid ID format" },
        { status: 400 }
      );
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("status_page", "update", authCtx)) {
      return await permissionDeniedResponse(authCtx.organizationId, "Insufficient permissions to update components");
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body: unknown = read.body;

    const parsed = updateBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid request body" },
        { status: 400 }
      );
    }

    const result = await updateComponent(
      {
        userId: authCtx.userId,
        organizationId: authCtx.organizationId,
        projectId: authCtx.project.id,
        projectName: authCtx.project.name,
      },
      ids.data.id,
      ids.data.componentId,
      parsed.data
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message },
        { status: httpStatusForServiceError(result.code) }
      );
    }

    return NextResponse.json({
      component: toComponentDto(result.data.component, result.data.monitorIds),
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error updating component:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** DELETE /api/status-pages/[id]/components/[componentId] - deletes a component. */
export async function DELETE(request: NextRequest, context: RouteContext) {
  try {
    const ids = idsSchema.safeParse(await context.params);
    if (!ids.success) {
      return NextResponse.json(
        { error: ids.error.issues[0]?.message || "Invalid ID format" },
        { status: 400 }
      );
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;
    // Mirrors the dashboard action, which requires the delete permission.
    if (!checkPermissionWithContext("status_page", "delete", authCtx)) {
      return await permissionDeniedResponse(authCtx.organizationId, "Insufficient permissions to delete components");
    }

    const result = await deleteComponent(
      {
        userId: authCtx.userId,
        organizationId: authCtx.organizationId,
        projectId: authCtx.project.id,
        projectName: authCtx.project.name,
      },
      ids.data.id,
      ids.data.componentId
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message },
        { status: httpStatusForServiceError(result.code) }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error deleting component:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
