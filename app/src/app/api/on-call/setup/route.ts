import { setUpOnCall } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

export const POST = onCallRoute("configure", (actor, _params, body) => setUpOnCall(actor, body), { body: true, status: 201 });
