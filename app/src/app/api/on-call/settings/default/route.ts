import { saveDefaultSettings } from "@/lib/on-call/manage";

import { onCallRoute } from "../../route-handler";

export const PUT = onCallRoute("configure", (actor, _params, body) => saveDefaultSettings(actor, body), { body: true, browserOnly: true });
