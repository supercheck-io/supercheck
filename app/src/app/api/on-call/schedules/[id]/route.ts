import { deleteSchedule, getSchedule, updateSchedule } from "@/lib/on-call/manage";

import { onCallRoute } from "../../route-handler";

export const GET = onCallRoute("view", (actor, { id }) => getSchedule(actor, id!));
export const PATCH = onCallRoute("configure", (actor, { id }, body) => updateSchedule(actor, id!, body), { body: true });
export const DELETE = onCallRoute("configure", (actor, { id }) => deleteSchedule(actor, id!));
