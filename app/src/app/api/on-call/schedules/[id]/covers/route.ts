import { addCover } from "@/lib/on-call/manage";

import { onCallRoute } from "../../../route-handler";

export const POST = onCallRoute("update", (actor, { id }, body, request) => addCover(actor, id!, body, Object.fromEntries(request.nextUrl.searchParams)), { body: true, status: 201 });
