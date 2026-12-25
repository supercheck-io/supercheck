import { pageLog } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

export const GET = onCallRoute("view", (actor, _params, _body, request) => pageLog(actor, Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "", 10) || undefined));
