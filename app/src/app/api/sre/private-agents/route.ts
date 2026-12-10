import { NextResponse } from "next/server";

import { getPrivateAgents } from "@/lib/server-actions/private-agents";
import { requireSreApiPermissions } from "../_auth";

export async function GET() {
  const auth = await requireSreApiPermissions([
    { resource: "sre_connector", action: "view" },
  ]);

  if (!auth.success) {
    return auth.response;
  }

  const result = await getPrivateAgents(auth.context);

  // Only the permission refusal is a 403; a database failure is a server error, not "insufficient permissions".
  const status = result.success ? 200 : result.error.startsWith("Insufficient permissions") ? 403 : 500;
  return NextResponse.json(result, { status });
}
