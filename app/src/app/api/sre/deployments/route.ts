import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";
import { requireSreApiPermissions, requireSreSameOriginRequest } from "../_auth";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { createLogger } from "@/lib/logger/index";
import { safeErrorFields } from "@/lib/log-safe-error";
import { logAuditEvent } from "@/lib/audit-logger";
import { checkSreDeploymentRateLimit } from "@/lib/sre/sre-rate-limiter";
import { listDeployments, listDeploymentsSchema, recordDeployment, recordDeploymentSchema } from "@/lib/sre/deployments";

const MAX_BODY_BYTES = 16 * 1024;
/** 400 body naming unknown keys and other whole-object errors (formErrors) as well as per-field ones. */
function invalid(label: string, error: z.ZodError) {
  const { formErrors, fieldErrors } = error.flatten();
  return NextResponse.json({ error: formErrors.length ? `${label}: ${formErrors.join("; ")}` : label, formErrors, fieldErrors }, { status: 400 });
}

const logger = createLogger({ module: "sre-deployments-api" }) as { error: (data: unknown, message?: string) => void };

/** GET /api/sre/deployments: deploys in the caller's project, newest first. */
export async function GET(request: NextRequest) {
  const auth = await requireSreApiPermissions([{ resource: "sre_service", action: "view" }]);
  if (!auth.success) return auth.response;
  const parsed = listDeploymentsSchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) {
    return invalid("Invalid deployment filters", parsed.error);
  }
  try {
    const result = await listDeployments({ organizationId: auth.context.organizationId, projectId: auth.context.project.id }, parsed.data);
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    logger.error({ error: safeErrorFields(error) }, "Error listing deployments");
    return NextResponse.json({ error: "Failed to list deployments" }, { status: 500 });
  }
}

/** POST /api/sre/deployments: record a deploy of a service (CI, the CLI or the API). */
export async function POST(request: NextRequest) {
  const originError = requireSreSameOriginRequest(request);
  if (originError) return originError;
  const auth = await requireSreApiPermissions([{ resource: "sre_service", action: "update" }]);
  if (!auth.success) return auth.response;

  const limit = await checkSreDeploymentRateLimit(auth.context.cliTokenId ?? auth.context.userId);
  if (!limit.allowed) {
    const retryAfter = limit.resetTime ? Math.max(1, Math.ceil((limit.resetTime - Date.now()) / 1000)) : 60;
    return NextResponse.json({ error: "Too many deployments recorded. Try again shortly." }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
  }

  const read = await readJsonBody(request, MAX_BODY_BYTES, { rejectNul: true });
  if (read instanceof NextResponse) return read;
  const parsed = recordDeploymentSchema.safeParse(read.body);
  if (!parsed.success) {
    return invalid("Invalid deployment", parsed.error);
  }

  try {
    const scope = { organizationId: auth.context.organizationId, projectId: auth.context.project.id };
    const result = await recordDeployment(scope, parsed.data);
    if (!result.ok) return NextResponse.json({ error: result.error, code: result.code }, { status: 404 });
    await logAuditEvent({
      userId: auth.context.userId,
      organizationId: auth.context.organizationId,
      action: result.created ? "sre_deployment_recorded" : "sre_deployment_updated",
      resource: "sre_service",
      resourceId: result.deployment.serviceId,
      success: true,
      metadata: {
        deploymentId: result.deployment.id,
        status: result.deployment.status,
        // Audit detail only: the CLI identifies itself in its User-Agent.
        via: request.headers.get("user-agent")?.startsWith("supercheck-cli/") ? "cli" : "api",
      },
    });
    return NextResponse.json({ success: true, created: result.created, deployment: result.deployment }, { status: result.created ? 201 : 200 });
  } catch (error) {
    // Never the error object: a query error carries its parameters, which hold CI text.
    logger.error({ error: safeErrorFields(error) }, "Error recording deployment");
    return NextResponse.json({ error: "Failed to record deployment" }, { status: 500 });
  }
}
