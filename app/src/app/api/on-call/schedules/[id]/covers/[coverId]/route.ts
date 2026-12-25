import { removeCover } from "@/lib/on-call/manage";

import { onCallRoute } from "../../../../route-handler";

export const DELETE = onCallRoute("update", (actor, { id, coverId }) => removeCover(actor, id!, coverId!));
