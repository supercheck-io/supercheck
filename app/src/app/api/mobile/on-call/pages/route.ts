import { onCallRoute } from "@/app/api/on-call/route-handler";
import { recentPages } from "@/lib/on-call/manage";

/** Who was paged lately in the project on screen, how, and whether the incident was acknowledged. */
export const GET = onCallRoute("view", (actor) => recentPages(actor));
