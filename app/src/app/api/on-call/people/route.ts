import { listOnCallPeople } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

export const GET = onCallRoute("view", (actor) => listOnCallPeople(actor));
