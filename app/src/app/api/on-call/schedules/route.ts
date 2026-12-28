import { createSchedule, listSchedules } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

export const GET = onCallRoute("view", (actor) => listSchedules(actor));
export const POST = onCallRoute("configure", (actor, _params, body) => createSchedule(actor, body), { body: true, status: 201 });
