import { NextRequest, NextResponse } from "next/server";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorResponse } from "@/lib/auth-context";
import { isUuid } from "@/lib/uuid";
import {
  deleteRequirementRecord,
  getRequirementDto,
  restUpdateRequirementSchema,
  toServiceContext,
  updateRequirementWithRelations,
} from "@/lib/requirements/service";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
type RouteParams = { params: Promise<{ id: string }> };

const notFound = () =>
  NextResponse.json({ error: "Requirement not found" }, { status: 404 });

export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("requirement", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const requirement = await getRequirementDto(toServiceContext(context), id);
    if (!requirement) return notFound();
    return NextResponse.json({ requirement });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error fetching requirement:", error);
    return NextResponse.json({ error: "Failed to fetch requirement" }, { status: 500 });
  }
}

export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("requirement", "update", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to update requirements");
    }

    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body: unknown = read.body;
    const parsed = restUpdateRequirementSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const serviceCtx = toServiceContext(context);
    const result = await updateRequirementWithRelations(serviceCtx, id, parsed.data);
    if (!result.success) {
      if (result.code === "not_found") return notFound();
      if (result.code === "busy") {
        return NextResponse.json({ error: result.error }, { status: 503, headers: { "Retry-After": "2" } });
      }
      return NextResponse.json(
        { error: result.error ?? "Failed to update requirement" },
        { status: 400 }
      );
    }

    const requirement = await getRequirementDto(serviceCtx, id);
    if (!requirement) return notFound();
    return NextResponse.json({ requirement });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error updating requirement:", error);
    return NextResponse.json({ error: "Failed to update requirement" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("requirement", "delete", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to delete requirements");
    }

    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const result = await deleteRequirementRecord(toServiceContext(context), id);
    if (!result.success) {
      if (result.code === "not_found") return notFound();
      return NextResponse.json(
        { error: result.error ?? "Failed to delete requirement" },
        { status: 400 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error deleting requirement:", error);
    return NextResponse.json({ error: "Failed to delete requirement" }, { status: 500 });
  }
}
