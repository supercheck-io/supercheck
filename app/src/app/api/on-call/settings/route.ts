import { getSettings, saveSettings } from "@/lib/on-call/manage";

import { onCallRoute } from "../route-handler";

export const GET = onCallRoute("view", (actor) => getSettings(actor));
export const PUT = onCallRoute("configure", (actor, _params, body) => saveSettings(actor, body), { body: true });
