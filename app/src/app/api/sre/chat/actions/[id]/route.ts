import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSreSameOriginRequest, requireSreSubscription, sreAuthErrorResponse } from "@/app/api/sre/_auth";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext, getImpersonationState } from "@/lib/rbac/middleware";
import { CopilotActionError, decideCopilotAction, getCopilotAction } from "@/lib/sre/copilot-actions";
import { isSreEnabled } from "@/sre/lib/feature-gates";
import { readJsonBody } from "@/lib/http/read-capped-json";

const idSchema = z.string().guid();
const bodySchema = z.object({ decision: z.enum(["confirm", "cancel"]) }).strict();
const STATUS: Record<CopilotActionError["code"], number> = { forbidden: 403, not_found: 404, invalid: 400, too_many: 429, conflict: 409 };

/** The same gates as the Copilot chat: only someone who may use Copilot in this project reads or decides its actions. */
type Gate = { error: Response } | { context: Awaited<ReturnType<typeof requireProjectContext>>; id: string };

async function gate(request: NextRequest, params: Promise<{ id: string }>): Promise<Gate> {
  const sameOriginError = requireSreSameOriginRequest(request);
  if (sameOriginError) return { error: sameOriginError };
  let context: Awaited<ReturnType<typeof requireProjectContext>>;
  try {
    context = await requireProjectContext();
  } catch (error) {
    return { error: sreAuthErrorResponse(error, "Unable to authorize Copilot") };
  }
  if (!isSreEnabled()) return { error: NextResponse.json({ error: "Copilot is disabled", code: "feature_disabled" }, { status: 503 }) };
  if (!checkPermissionWithContext("sre_investigation", "investigate", context)) {
    return { error: await permissionDeniedResponse(context.organizationId, "Insufficient permissions to use Copilot") };
  }
  const subscriptionError = await requireSreSubscription(context.organizationId, { allowTrial: false });
  if (subscriptionError) return { error: subscriptionError };
  const id = idSchema.safeParse((await params).id);
  if (!id.success) return { error: NextResponse.json({ error: "Action not found" }, { status: 404 }) };
  return { context, id: id.data };
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const result = await gate(request, params);
  if ("error" in result) return result.error;
  const action = await getCopilotAction(result.context, result.id);
  if (!action) return NextResponse.json({ error: "Action not found" }, { status: 404 });
  return NextResponse.json({ action }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const result = await gate(request, params);
  if ("error" in result) return result.error;
  // JSON only: a cross-site form post cannot send this content type without a preflight.
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "Send JSON" }, { status: 415 });
  }
  const read = await readJsonBody(request);
  if (read instanceof NextResponse) return read;
  const body = bodySchema.safeParse(read.body);
  if (!body.success) return NextResponse.json({ error: "Send decision confirm or cancel" }, { status: 400 });
  if (body.data.decision === "confirm") {
    // An impersonating admin must not act as the user; refuse when the state cannot be read too.
    const impersonation = await getImpersonationState();
    if (impersonation !== "none") {
      return NextResponse.json(
        { error: impersonation === "unknown" ? "Could not verify your session. Try again." : "Copilot actions are not available while impersonating a user." },
        { status: impersonation === "unknown" ? 503 : 403 },
      );
    }
  }
  try {
    const action = await decideCopilotAction(result.context, result.id, body.data.decision);
    return NextResponse.json({ action });
  } catch (error) {
    if (error instanceof CopilotActionError) return NextResponse.json({ error: error.message, code: error.code }, { status: STATUS[error.code] });
    console.error("Copilot action decision failed", error instanceof Error ? error.name : "error");
    return NextResponse.json({ error: "The action could not be completed." }, { status: 500 });
  }
}
