import { callSetup } from "@/lib/on-call/manage";

import { onCallRoute } from "../../route-handler";

export const GET = onCallRoute("view", (actor) => callSetup(actor), { browserOnly: true });
