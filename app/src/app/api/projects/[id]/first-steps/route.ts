import { NextRequest, NextResponse } from "next/server";
import { getFirstSteps } from "@/lib/first-run/first-steps";
import { guardProject } from "@/lib/setup/route-guard";
import { checkSetupReadRateLimit } from "@/lib/sre/sre-rate-limiter";

/** The next steps on the dashboard of a new project. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const guard = await guardProject(request, (await params).id, { resource: "project", action: "view" }, checkSetupReadRateLimit);
    if (guard instanceof NextResponse) return guard;
    return NextResponse.json(await getFirstSteps(guard.ctx));
  } catch (error) {
    console.error("Error reading the first steps:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
