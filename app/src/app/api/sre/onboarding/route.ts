import { NextResponse } from "next/server";

import { getSreOnboardingStatus } from "@/lib/server-actions/sre-onboarding";
import { requireSreApiPermissions } from "../_auth";

export async function GET() {
  const auth = await requireSreApiPermissions([
    { resource: "sre_service", action: "view" },
    { resource: "sre_connector", action: "view" },
  ]);
  if (!auth.success) return auth.response;

  // Permissions were checked above, so a failure here is ours.
  const result = await getSreOnboardingStatus(auth.context);
  return NextResponse.json(result, { status: result.success ? 200 : 500 });
}
