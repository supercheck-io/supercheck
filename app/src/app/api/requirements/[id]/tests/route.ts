import { NextRequest, NextResponse } from "next/server";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorResponse } from "@/lib/auth-context";
import { isUuid } from "@/lib/uuid";
import {
  getRequirementDto,
  linkTestsRecord,
  listLinkedTestsRecord,
  restTestIdsSchema,
  toServiceContext,
  unlinkTestsRecord,
  type RequirementServiceContext,
} from "@/lib/requirements/service";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
type RouteParams = { params: Promise<{ id: string }> };

const notFound = () =>
  NextResponse.json({ error: "Requirement not found" }, { status: 404 });

async function respondWithRequirement(
  ctx: RequirementServiceContext,
  id: string,
  result: { success: boolean; error?: string; code?: string }
) {
  if (!result.success) {
    if (result.code === "not_found") {
      return NextResponse.json(
        { error: result.error ?? "Requirement or tests not found" },
        { status: 404 }
      );
    }
    return NextResponse.json({ error: result.error ?? "Request failed" }, { status: 400 });
  }
  const requirement = await getRequirementDto(ctx, id);
  if (!requirement) return notFound();
  return NextResponse.json({ requirement });
}

export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("requirement", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const linked = await listLinkedTestsRecord(toServiceContext(context), id);
    if (!linked) return notFound();
    return NextResponse.json({ tests: linked });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error fetching linked tests:", error);
    return NextResponse.json({ error: "Failed to fetch linked tests" }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("requirement", "update", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to link tests");
    }
    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const parsed = restTestIdsSchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const ctx = toServiceContext(context);
    const result = await linkTestsRecord(ctx, id, Array.from(new Set(parsed.data.testIds)));
    return respondWithRequirement(ctx, id, result);
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error linking tests:", error);
    return NextResponse.json({ error: "Failed to link tests" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("requirement", "update", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to unlink tests");
    }
    const { id } = await params;
    if (!isUuid(id)) return notFound();

    const queryTestId = new URL(request.url).searchParams.get("testId");
    let candidate: unknown = { testIds: [queryTestId] };
    if (!queryTestId) {
      const read = await readJsonBody(request);
      if (read instanceof NextResponse) return read;
      candidate = read.body;
    }
    const parsed = restTestIdsSchema.safeParse(candidate);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const ctx = toServiceContext(context);
    const result = await unlinkTestsRecord(ctx, id, Array.from(new Set(parsed.data.testIds)));
    return respondWithRequirement(ctx, id, result);
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error unlinking tests:", error);
    return NextResponse.json({ error: "Failed to unlink tests" }, { status: 500 });
  }
}
