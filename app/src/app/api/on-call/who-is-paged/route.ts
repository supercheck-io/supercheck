import { onCallRoute } from "@/app/api/on-call/route-handler";
import { whoIsPagedFor } from "@/lib/on-call/manage";

export const GET = onCallRoute("view", (actor, _params, _body, request) => whoIsPagedFor(actor, Object.fromEntries(request.nextUrl.searchParams)));
