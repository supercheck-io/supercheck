import { addCover } from "@/lib/on-call/manage";

import { onCallRoute } from "../../../route-handler";

export const POST = onCallRoute("update", (actor, { id }, body) => addCover(actor, id!, body), { body: true, status: 201 });
