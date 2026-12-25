import { NextResponse, type NextRequest } from "next/server";

import { windowResponse } from "@/app/api/maintenance-windows/respond";
import { requireSreApiPermissions, requireSreSameOriginRequest } from "@/app/api/sre/_auth";
import { readJsonBody } from "@/lib/http/read-capped-json";
import type { OnCallActor, OnCallResult } from "@/lib/on-call/manage";
import { isUuid } from "@/lib/uuid";

type Params = Record<string, string>;
type Work = (actor: OnCallActor, params: Params, body: unknown, request: NextRequest) => Promise<OnCallResult<object>>;

/** One on-call route: origin, permission, path ids and body are checked here, the rules live in lib/on-call/manage. */
export function onCallRoute(action: "view" | "update" | "configure", work: Work, options: { body?: boolean; status?: number } = {}) {
  return async (request: NextRequest, context?: { params: Promise<unknown> }) => {
    const originError = request.method === "GET" ? null : requireSreSameOriginRequest(request);
    if (originError) return originError;
    const auth = await requireSreApiPermissions([{ resource: "sre_incident", action }]);
    if (!auth.success) return auth.response;
    const params = Object.fromEntries(Object.entries(((await context?.params) ?? {}) as Params).map(([key, value]) => [key, value.toLowerCase()]));
    if (!Object.values(params).every(isUuid)) return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    let body: unknown;
    if (options.body) {
      const read = await readJsonBody(request, 64 * 1024);
      if (read instanceof NextResponse) return read;
      body = read.body;
    }
    return windowResponse(auth.context.organizationId, await work(auth.context, params, body, request), options.status);
  };
}
