import { createSchedule, listSchedules } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

// The list shows 14 days: one more, so that its last day stays covered while the page is open.
export const GET = onCallRoute("view", (actor) => listSchedules(actor, { days: 15 }));
export const POST = onCallRoute("configure", (actor, _params, body) => createSchedule(actor, body), { body: true, status: 201 });
