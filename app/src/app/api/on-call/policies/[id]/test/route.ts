import { sendTestPage } from "@/lib/on-call/manage";

import { onCallRoute } from "../../../route-handler";

export const POST = onCallRoute("configure", (actor, { id }) => sendTestPage(actor, id!), { status: 202 });
