import { scheduleCalendar } from "@/lib/on-call/manage";

import { onCallRoute } from "../../../route-handler";

export const GET = onCallRoute("view", (actor, { id }, _body, request) => {
  const query = request.nextUrl.searchParams;
  // Left out is invalid, not the year 1970 that a null would become.
  return scheduleCalendar(actor, id!, { from: query.get("from") ?? undefined, to: query.get("to") ?? undefined });
});
