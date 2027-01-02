import { NextResponse, type NextRequest } from "next/server";

import { windowResponse } from "@/app/api/maintenance-windows/respond";
import { requireSreApiPermissions, requireSreSameOriginRequest } from "@/app/api/sre/_auth";
import { readJsonBody } from "@/lib/http/read-capped-json";
import type { OnCallActor, OnCallResult } from "@/lib/on-call/manage";
import { addPictures } from "@/lib/on-call/pictures";
import { PICTURES_HEADER } from "@/lib/project-header";
import { isUuid } from "@/lib/uuid";

type Params = Record<string, string>;
type Work = (actor: OnCallActor, params: Params, body: unknown, request: NextRequest) => Promise<OnCallResult<object>>;

/** One on-call route: origin, permission, path ids and body are checked here, the rules live in lib/on-call/manage. */
export function onCallRoute(action: "view" | "update" | "configure", work: Work, options: { body?: boolean; status?: number; /** Refuses CLI tokens, which belong to one project. */ browserOnly?: boolean } = {}) {
  return async (request: NextRequest, context: { params: Promise<unknown> }) => {
    const originError = request.method === "GET" ? null : requireSreSameOriginRequest(request);
    if (originError) return originError;
    const auth = await requireSreApiPermissions([{ resource: "sre_incident", action }]);
    if (!auth.success) return auth.response;
    if (options.browserOnly && auth.context.isCliAuth) return NextResponse.json({ error: "Change organization settings in the browser; CLI tokens are project-scoped" }, { status: 403 });
    const params = Object.fromEntries(Object.entries(((await context.params) ?? {}) as Params).map(([key, value]) => [key, value.toLowerCase()]));
    if (!Object.values(params).every(isUuid)) return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
    let body: unknown;
    if (options.body) {
      const read = await readJsonBody(request, 64 * 1024);
      if (read instanceof NextResponse) return read;
      body = read.body;
    }
    const result = await work(auth.context, params, body, request);
    if (result.ok && !auth.context.isCliAuth && request.headers.has(PICTURES_HEADER)) await addPictures(auth.context.organizationId, result);
    return windowResponse(auth.context.organizationId, result, options.status);
  };
}
