import { deletePolicy, getPolicy, updatePolicy } from "@/lib/on-call/manage";

import { onCallRoute } from "../../route-handler";

export const GET = onCallRoute("view", (actor, { id }) => getPolicy(actor, id!));
export const PATCH = onCallRoute("configure", (actor, { id }, body) => updatePolicy(actor, id!, body), { body: true });
export const DELETE = onCallRoute("configure", (actor, { id }) => deletePolicy(actor, id!));
