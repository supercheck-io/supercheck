import { createPolicy, listPolicies } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

export const GET = onCallRoute("view", (actor) => listPolicies(actor));
export const POST = onCallRoute("configure", (actor, _params, body) => createPolicy(actor, body), { body: true, status: 201 });
